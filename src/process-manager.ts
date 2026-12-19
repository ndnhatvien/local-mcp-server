import { spawn, type ChildProcess } from 'node:child_process';
import { killTree } from './platform/exec.js';
import type { CommandSpec } from './platform/types.js';
import { ToolError } from './errors.js';

export type ProcessStatus = 'running' | 'exited' | 'killed' | 'error';

export interface ProcessSummary {
  sessionId: string;
  pid: number | null;
  command: string;
  shell: string;
  cwd: string;
  status: ProcessStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  endedAt: string | null;
  outputLength: number;
  droppedChars: number;
}

export interface ProcessReadResult {
  sessionId: string;
  status: ProcessStatus;
  exitCode: number | null;
  signal: string | null;
  output: string;
  offset: number;
  nextOffset: number;
  totalLength: number;
  droppedChars: number;
  hasMore: boolean;
}

interface ManagedSession {
  id: string;
  command: string;
  shell: string;
  cwd: string;
  startedAt: string;
  endedAt: string | null;
  status: ProcessStatus;
  exitCode: number | null;
  signal: string | null;
  error?: string;
  child: ChildProcess;
  /** Rolling output buffer (capped at maxBufferChars). */
  buffer: string;
  /** Number of characters evicted from the front when buffer exceeded maxBufferChars. */
  droppedChars: number;
  /** Logical offset of the last read (for incremental reads when offset is omitted). */
  readCursor: number;
  /** Listeners woken when new output arrives or the process closes. */
  waiters: Set<() => void>;
}

export interface ProcessManagerOptions {
  maxConcurrent?: number;
  maxHistory?: number;
  maxBufferChars?: number;
}

export interface ProcessManager {
  start(
    spec: CommandSpec,
    meta: { command: string; shell: string; cwd: string },
    waitMs?: number
  ): Promise<ProcessReadResult & { pid: number | null }>;
  interact(
    sessionId: string,
    input: string,
    options?: { appendNewline?: boolean; waitMs?: number; closeStdin?: boolean }
  ): Promise<ProcessReadResult>;
  readOutput(
    sessionId: string,
    options?: { offset?: number; length?: number; waitMs?: number }
  ): Promise<ProcessReadResult>;
  list(includeExited?: boolean): ProcessSummary[];
  kill(sessionId: string, force?: boolean): Promise<ProcessSummary>;
  dispose(): void;
}

const DEFAULT_MAX_CONCURRENT = 16;
const DEFAULT_MAX_HISTORY = 50;
const DEFAULT_MAX_BUFFER_CHARS = 512 * 1024;
const DEFAULT_READ_LENGTH = 32 * 1024;

export function createProcessManager(options: ProcessManagerOptions = {}): ProcessManager {
  const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const maxHistory = options.maxHistory ?? DEFAULT_MAX_HISTORY;
  const maxBufferChars = options.maxBufferChars ?? DEFAULT_MAX_BUFFER_CHARS;

  const sessions = new Map<string, ManagedSession>();
  let nextId = 1;

  function notify(session: ManagedSession): void {
    for (const fn of session.waiters) fn();
  }

  function appendOutput(session: ManagedSession, chunk: string): void {
    if (!chunk) return;
    session.buffer += chunk;
    if (session.buffer.length > maxBufferChars) {
      const overflow = session.buffer.length - maxBufferChars;
      session.buffer = session.buffer.slice(overflow);
      session.droppedChars += overflow;
      if (session.readCursor < session.droppedChars) {
        session.readCursor = session.droppedChars;
      }
    }
    notify(session);
  }

  function pruneHistory(): void {
    if (sessions.size <= maxHistory) return;
    for (const [id, s] of sessions) {
      if (sessions.size <= maxHistory) break;
      if (s.status !== 'running') sessions.delete(id);
    }
  }

  function getSession(sessionId: string): ManagedSession {
    const s = sessions.get(sessionId);
    if (!s) {
      throw new ToolError('NOT_FOUND', `Process session not found: '${sessionId}'`);
    }
    return s;
  }

  function toSummary(s: ManagedSession): ProcessSummary {
    return {
      sessionId: s.id,
      pid: s.child.pid ?? null,
      command: s.command,
      shell: s.shell,
      cwd: s.cwd,
      status: s.status,
      exitCode: s.exitCode,
      signal: s.signal,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      outputLength: s.droppedChars + s.buffer.length,
      droppedChars: s.droppedChars,
    };
  }

  function waitForActivity(session: ManagedSession, waitMs: number, waitUntilExit = false): Promise<void> {
    if (waitMs <= 0 || session.status !== 'running') return Promise.resolve();
    const startLen = session.droppedChars + session.buffer.length;
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.waiters.delete(onEvent);
        resolve();
      };
      const onEvent = () => {
        if (session.status !== 'running') {
          done();
          return;
        }
        if (!waitUntilExit && session.droppedChars + session.buffer.length > startLen) {
          // Small settle window (50ms) so multi-chunk responses arrive together
          setTimeout(done, 50).unref();
        }
      };
      const timer = setTimeout(done, waitMs);
      timer.unref();
      session.waiters.add(onEvent);
    });
  }

  function sliceOutput(session: ManagedSession, offset?: number, length = DEFAULT_READ_LENGTH): ProcessReadResult {
    const totalLength = session.droppedChars + session.buffer.length;
    const requestedOffset = offset ?? session.readCursor;
    const effectiveOffset = Math.max(session.droppedChars, Math.min(requestedOffset, totalLength));
    const startIdx = effectiveOffset - session.droppedChars;
    const output = session.buffer.slice(startIdx, startIdx + length);
    const nextOffset = effectiveOffset + output.length;
    if (offset === undefined || nextOffset > session.readCursor) {
      session.readCursor = nextOffset;
    }
    return {
      sessionId: session.id,
      status: session.status,
      exitCode: session.exitCode,
      signal: session.signal,
      output,
      offset: effectiveOffset,
      nextOffset,
      totalLength,
      droppedChars: session.droppedChars,
      hasMore: nextOffset < totalLength,
    };
  }

  async function start(
    spec: CommandSpec,
    meta: { command: string; shell: string; cwd: string },
    waitMs = 1000
  ): Promise<ProcessReadResult & { pid: number | null }> {
    const runningCount = [...sessions.values()].filter((s) => s.status === 'running').length;
    if (runningCount >= maxConcurrent) {
      throw new ToolError(
        'INVALID_ARGUMENT',
        `Maximum concurrent process limit (${maxConcurrent}) reached. Kill an existing session first.`
      );
    }

    let child: ChildProcess;
    try {
      child = spawn(spec.file, spec.args, {
        cwd: spec.cwd ?? meta.cwd,
        env: spec.env ? { ...process.env, ...spec.env } : process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      throw new ToolError('COMMAND_FAILED', `Failed to start process: ${(err as Error).message}`);
    }

    const id = `proc_${nextId++}`;
    const session: ManagedSession = {
      id,
      command: meta.command,
      shell: meta.shell,
      cwd: meta.cwd,
      startedAt: new Date().toISOString(),
      endedAt: null,
      status: 'running',
      exitCode: null,
      signal: null,
      child,
      buffer: '',
      droppedChars: 0,
      readCursor: 0,
      waiters: new Set(),
    };
    sessions.set(id, session);
    pruneHistory();

    child.stdout?.on('data', (chunk: Buffer) => appendOutput(session, chunk.toString('utf-8')));
    child.stderr?.on('data', (chunk: Buffer) => appendOutput(session, chunk.toString('utf-8')));
    child.stdin?.on('error', () => {
      // Ignore EPIPE when writing to an already-exited child
    });

    child.on('error', (err) => {
      session.error = err.message;
      if (session.status === 'running') {
        session.status = 'error';
        session.endedAt = new Date().toISOString();
      }
      appendOutput(session, `\n[process error: ${err.message}]\n`);
      notify(session);
    });

    child.on('close', (code, signal) => {
      if (session.status === 'running') {
        session.status = 'exited';
      }
      session.exitCode = code;
      session.signal = signal ?? null;
      session.endedAt = session.endedAt ?? new Date().toISOString();
      notify(session);
    });

    if (waitMs > 0) {
      await waitForActivity(session, waitMs, false);
    }

    return {
      ...sliceOutput(session, 0, DEFAULT_READ_LENGTH),
      pid: child.pid ?? null,
    };
  }

  async function interact(
    sessionId: string,
    input: string,
    opts: { appendNewline?: boolean; waitMs?: number; closeStdin?: boolean } = {}
  ): Promise<ProcessReadResult> {
    const session = getSession(sessionId);
    if (session.status !== 'running') {
      throw new ToolError('INVALID_ARGUMENT', `Process '${sessionId}' is not running (status: ${session.status})`);
    }
    if (!session.child.stdin || session.child.stdin.destroyed || session.child.stdin.writableEnded) {
      throw new ToolError('INVALID_ARGUMENT', `Process '${sessionId}' stdin is closed`);
    }

    const payload = opts.appendNewline === false ? input : `${input}\n`;
    await new Promise<void>((resolve, reject) => {
      session.child.stdin!.write(payload, 'utf-8', (err) => {
        if (err) reject(new ToolError('IO_ERROR', `Failed to write to process stdin: ${err.message}`));
        else resolve();
      });
    });

    if (opts.closeStdin) {
      session.child.stdin.end();
    }

    const waitMs = opts.waitMs ?? 500;
    if (waitMs > 0) {
      await waitForActivity(session, waitMs, false);
    }

    return sliceOutput(session, undefined, DEFAULT_READ_LENGTH);
  }

  async function readOutput(
    sessionId: string,
    opts: { offset?: number; length?: number; waitMs?: number } = {}
  ): Promise<ProcessReadResult> {
    const session = getSession(sessionId);
    const waitMs = opts.waitMs ?? 0;
    if (waitMs > 0 && session.status === 'running') {
      const total = session.droppedChars + session.buffer.length;
      const startOffset = opts.offset ?? session.readCursor;
      if (startOffset >= total) {
        await waitForActivity(session, waitMs, false);
      }
    }
    return sliceOutput(session, opts.offset, opts.length ?? DEFAULT_READ_LENGTH);
  }

  function list(includeExited = true): ProcessSummary[] {
    const result: ProcessSummary[] = [];
    for (const s of sessions.values()) {
      if (!includeExited && s.status !== 'running') continue;
      result.push(toSummary(s));
    }
    return result;
  }

  async function kill(sessionId: string, force = true): Promise<ProcessSummary> {
    const session = getSession(sessionId);
    if (session.status === 'running') {
      const exitedPromise =
        session.child.exitCode !== null || session.child.signalCode !== null
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const done = () => {
                clearTimeout(timer);
                resolve();
              };
              const timer = setTimeout(done, 2500);
              timer.unref();
              session.child.once('exit', done);
              session.child.once('close', done);
            });
      session.status = 'killed';
      session.endedAt = new Date().toISOString();
      if (force) {
        killTree(session.child);
      } else {
        try {
          session.child.kill('SIGTERM');
        } catch {
          killTree(session.child);
        }
      }
      await exitedPromise;
      session.child.stdin?.destroy();
      session.child.stdout?.destroy();
      session.child.stderr?.destroy();
    }
    return toSummary(session);
  }

  function dispose(): void {
    for (const session of sessions.values()) {
      if (session.status === 'running') {
        session.status = 'killed';
        session.endedAt = new Date().toISOString();
        killTree(session.child);
        session.child.stdin?.destroy();
        session.child.stdout?.destroy();
        session.child.stderr?.destroy();
      }
    }
    sessions.clear();
  }

  return { start, interact, readOutput, list, kill, dispose };
}
