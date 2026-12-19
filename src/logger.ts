import { format } from 'node:util';

/**
 * All server logging goes to stderr. stdout is reserved for the JSON-RPC
 * stream in stdio mode, and HTTP mode logs the same way for consistency.
 */
export function log(...args: unknown[]): void {
  process.stderr.write(format(...args) + '\n');
}

/** Route stray console.log/info/debug output to stderr (stdio mode safety net). */
export function redirectConsoleToStderr(): void {
  console.log = log;
  console.info = log;
  console.debug = log;
  console.warn = log;
}
