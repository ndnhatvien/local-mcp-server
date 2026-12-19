import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type { CommandSpec, RunOptions, RunResult } from './types.js';

const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Kill a process and everything it started. On POSIX the child leads its own
 * process group (spawned detached), so background/pipeline members die too;
 * on Windows `taskkill /T` walks the process tree.
 */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      const root = process.env.SystemRoot ?? 'C:\\Windows';
      spawn(win32.join(root, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      }).on('error', () => child.kill());
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    child.kill('SIGKILL');
  }
}

/**
 * Run a process without a shell. Never throws: failures are reported in the
 * result so tools can format them consistently. stdin is closed (commands that
 * read it see EOF instead of hanging), the whole process tree is killed on
 * timeout, and output beyond `maxBuffer` bytes per stream stops the command
 * and is reported as `truncated`.
 */
export function runCommand(spec: CommandSpec, options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
    let child: ChildProcess;
    try {
      child = spawn(spec.file, spec.args, {
        cwd: spec.cwd ?? options.cwd,
        env: spec.env ? { ...(options.env ?? process.env), ...spec.env } : options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolvePromise({ stdout: '', stderr: '', exitCode: null, signal: null, timedOut: false, error: (err as Error).message });
      return;
    }

    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    const size = { out: 0, err: 0 };
    let timedOut = false;
    let truncated = false;
    let spawnError: string | undefined;
    let settled = false;

    const collect = (chunks: Buffer[], key: 'out' | 'err') => (data: Buffer) => {
      const room = maxBuffer - size[key];
      if (room > 0) chunks.push(room >= data.length ? data : data.subarray(0, room));
      size[key] += data.length;
      if (size[key] > maxBuffer && !truncated) {
        truncated = true;
        killTree(child);
      }
    };
    child.stdout!.on('data', collect(out, 'out'));
    child.stderr!.on('data', collect(errOut, 'err'));

    const timer =
      options.timeout && options.timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree(child);
          }, options.timeout)
        : undefined;

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const killed = timedOut || truncated;
      resolvePromise({
        stdout: Buffer.concat(out).toString('utf-8'),
        stderr: Buffer.concat(errOut).toString('utf-8'),
        exitCode: spawnError || killed ? null : code,
        signal: signal ?? null,
        timedOut,
        truncated: truncated || undefined,
        error: spawnError ?? (truncated ? `output exceeded ${maxBuffer} bytes` : undefined),
      });
    };

    child.on('error', (err) => {
      spawnError = err.message;
      finish(null, null);
    });
    child.on('close', finish);
    // If a killed process leaves descendants holding the pipes open, don't wait for them
    child.on('exit', (code, signal) => {
      if (timedOut || truncated) {
        setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(code, signal);
        }, 1000).unref();
      }
    });
  });
}

export interface FindExecutableOptions {
  env: Record<string, string | undefined>;
  windows: boolean;
  isFile?: (p: string) => boolean;
}

function defaultIsFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate an executable on PATH, like `which`/`where`, without spawning anything.
 * On Windows PATHEXT extensions are tried (".exe", ".cmd", ...).
 */
export function findExecutableOnPath(name: string, opts: FindExecutableOptions): string | undefined {
  const isFile = opts.isFile ?? defaultIsFile;
  const p = opts.windows ? win32 : posix;
  const pathVar = opts.env.PATH ?? opts.env.Path ?? opts.env.path ?? '';
  const exts = opts.windows
    ? ['', ...(opts.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())]
    : [''];

  const hasExt = opts.windows && p.extname(name) !== '';
  const withExts = (base: string) => (hasExt ? [''] : exts).map((ext) => base + ext);

  if (p.isAbsolute(name)) {
    return withExts(name).find(isFile);
  }

  const candidates = (dir: string) => withExts(p.join(dir, name));

  for (const dir of pathVar.split(opts.windows ? ';' : ':')) {
    if (!dir) continue;
    const clean = dir.replace(/^"(.*)"$/, '$1');
    for (const candidate of candidates(clean)) {
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}
