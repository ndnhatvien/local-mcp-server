import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { log } from './logger.js';

export const DEFAULT_AUDIT_LOG_MAX_BYTES = 16 * 1024 * 1024; // 16 MB

export interface ToolAuditEntry {
  ts: string;
  tool: string;
  transport: string;
  ok: boolean;
  errorCode?: string;
  durationMs: number;
}

export interface AuditLogger {
  readonly filePath: string;
  readonly maxBytes: number;
  recordToolCall(entry: Omit<ToolAuditEntry, 'ts'>): void;
}

/**
 * Privacy-preserving JSONL tool-call audit log.
 * Records timestamp, tool name, transport, ok/errorCode, and duration — NEVER tool arguments.
 * Rotates `<file>` -> `<file>.1` once `maxBytes` is exceeded so disk footprint stays bounded.
 */
export function createAuditLogger(options: { filePath: string; maxBytes?: number }): AuditLogger {
  const filePath = options.filePath;
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_AUDIT_LOG_MAX_BYTES);
  let warned = false;

  function maybeRotate(): void {
    try {
      if (!existsSync(filePath)) return;
      const info = statSync(filePath);
      if (info.size >= maxBytes) {
        renameSync(filePath, `${filePath}.1`);
      }
    } catch {
      // Ignore rotation race/error; append will proceed or report once.
    }
  }

  return {
    filePath,
    maxBytes,
    recordToolCall(entry): void {
      try {
        mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
        maybeRotate();
        const line: ToolAuditEntry = {
          ts: new Date().toISOString(),
          tool: entry.tool,
          transport: entry.transport,
          ok: entry.ok,
          ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
          durationMs: Math.max(0, Math.round(entry.durationMs)),
        };
        appendFileSync(filePath, JSON.stringify(line) + '\n', { encoding: 'utf-8', mode: 0o600 });
        if (process.platform !== 'win32') {
          try {
            chmodSync(filePath, 0o600);
          } catch {
            // best effort
          }
        }
      } catch (err) {
        if (!warned) {
          warned = true;
          log(`⚠️  Failed to write audit log (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
  };
}
