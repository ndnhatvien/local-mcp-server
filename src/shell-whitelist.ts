import { readFileSync } from 'node:fs';
import { ToolError } from './errors.js';
import type { CommandSpec, PlatformKind } from './platform/types.js';
import type { Sandbox } from './safety.js';

/** `null` permits any subcommand; an array restricts `args[0]` to those names. */
export type WhitelistMap = Record<string, readonly string[] | null>;

type AllowEntry = string | readonly [string, ...string[]];

const COMMON_DEFAULT: readonly AllowEntry[] = [
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'diff',
  'stat',
  'file',
  'basename',
  'dirname',
  'realpath',
  'which',
  'pwd',
  'whoami',
  'uname',
  'date',
  'jq',
  'uniq',
  'cut',
  'strings',
  'uptime',
  'pgrep',
  ['node', '-v', '--version'],
  ['npm', 'list', 'ls', 'outdated', 'test', 'run'],
  ['npx', 'vitest'],
  ['pip', 'list', 'freeze'],
  [
    'git',
    'status',
    'log',
    'diff',
    'show',
    'branch',
    'remote',
    'blame',
    'check-ignore',
    'ls-files',
    'rev-parse',
    'tag',
    'ls-remote',
    'describe',
    'shortlog',
    'merge-base',
  ],
];

const PLATFORM_EXTRAS: Record<PlatformKind, readonly AllowEntry[]> = {
  macos: ['ps', 'df', 'du', 'vm_stat', 'sw_vers', 'ifconfig', 'lsof', ['diskutil', 'list', 'info'], ['sysctl', '-n'], ['netstat', '-an']],
  linux: ['ps', 'df', 'du', 'free', 'nproc', 'lsblk', 'lsof', ['ip', 'addr'], ['ss', '-tuln']],
  wsl: ['ps', 'df', 'du', 'free', 'nproc', 'lsblk', 'lsof', ['ip', 'addr'], ['ss', '-tuln']],
  windows: ['where', 'findstr', 'tasklist', 'hostname', 'systeminfo'],
};

function toWhitelistMap(entries: readonly AllowEntry[]): WhitelistMap {
  const map: WhitelistMap = {};
  for (const e of entries) {
    if (typeof e === 'string') {
      map[e] = null;
    } else {
      map[e[0]] = e.slice(1);
    }
  }
  return map;
}

/** Parse `--shell-allow` entries such as `"docker"` or `"docker:ps|images"`. */
export function parseShellAllowEntry(raw: string): [string, readonly string[] | null] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) return [trimmed, null];
  const bin = trimmed.slice(0, colonIdx).trim();
  const subs = trimmed
    .slice(colonIdx + 1)
    .split(/[|+]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!bin) return null;
  return [bin, subs.length ? subs : null];
}

export function loadShellAllowFile(filePath: string): WhitelistMap {
  const raw = readFileSync(filePath, 'utf-8');
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid shell allowlist file '${filePath}': expected a JSON object mapping binary names to null or string[]`);
  }
  const map: WhitelistMap = {};
  for (const [bin, subs] of Object.entries(parsed as Record<string, unknown>)) {
    if (subs === null) {
      map[bin] = null;
    } else if (Array.isArray(subs) && subs.every((s) => typeof s === 'string')) {
      map[bin] = subs;
    } else {
      throw new Error(`Invalid allowlist entry for '${bin}' in '${filePath}': expected null or string[]`);
    }
  }
  return map;
}

export function buildShellWhitelist(
  kind: PlatformKind,
  extraEntries: readonly string[] = [],
  allowFile?: string
): WhitelistMap {
  const map: WhitelistMap = {
    ...toWhitelistMap(COMMON_DEFAULT),
    ...toWhitelistMap(PLATFORM_EXTRAS[kind]),
  };
  if (allowFile) {
    Object.assign(map, loadShellAllowFile(allowFile));
  }
  for (const raw of extraEntries) {
    const parsed = parseShellAllowEntry(raw);
    if (!parsed) continue;
    const [bin, subs] = parsed;
    const existing = map[bin];
    if (subs === null || existing === null) {
      map[bin] = subs === null ? null : existing;
    } else if (Array.isArray(existing)) {
      map[bin] = Array.from(new Set([...existing, ...subs]));
    } else {
      map[bin] = subs;
    }
  }
  return map;
}

const UNQUOTED_DANGEROUS_CHARS = /[;&|`$<>\n]/;

function unquotedView(command: string): string {
  let out = '';
  let quote: string | null = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Parse a command string into `[bin, ...args]` without invoking a shell.
 * Rejects unquoted chaining/redirection metacharacters and unterminated quotes.
 */
export function parseWhitelistCommand(command: string): { bin: string; args: string[] } {
  if (typeof command !== 'string' || !command.trim()) {
    throw new ToolError('INVALID_ARGUMENT', 'Command must not be empty');
  }
  if (UNQUOTED_DANGEROUS_CHARS.test(unquotedView(command))) {
    throw new ToolError(
      'ACCESS_DENIED',
      'Command chaining, piping, subshells, and redirection are not allowed in whitelist mode'
    );
  }
  const tokens: string[] = [];
  let current = '';
  let started = false;
  let quote: string | null = null;
  for (const ch of command.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) tokens.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote) {
    throw new ToolError('INVALID_ARGUMENT', 'Unterminated quote in command');
  }
  if (started) tokens.push(current);
  const [bin, ...args] = tokens;
  if (!bin) throw new ToolError('INVALID_ARGUMENT', 'Command must not be empty');
  return { bin, args };
}

const GIT_READ_FORMS: Record<string, (args: string[]) => boolean> = {
  branch: (a) =>
    a.every((x) =>
      ['-a', '-r', '-v', '-vv', '-l', '--list', '--all', '--remotes', '--verbose', '--show-current'].includes(x)
    ),
  tag: (a) => {
    const isList = (x: string) => x === '-l' || x === '--list';
    return a.every(
      (x, i) =>
        ['-l', '--list', '-n'].includes(x) ||
        x.startsWith('--sort=') ||
        (!x.startsWith('-') && a.slice(0, i).some(isList))
    );
  },
  remote: (a) =>
    a.length === 0 ||
    (a.length === 1 && a[0] === '-v') ||
    (['show', 'get-url'].includes(a[0] ?? '') && a.length === 2 && !(a[1] ?? '').startsWith('-')),
};

/** Verify that `bin` and `args` are permitted by `whitelist`. */
export function assertWhitelistedCommand(bin: string, args: string[], whitelist: WhitelistMap): void {
  if (bin.includes('/') || bin.includes('\\')) {
    throw new ToolError(
      'ACCESS_DENIED',
      `Direct path execution ('${bin}') is not allowed in shell whitelist mode; use a bare allowlisted command name.`
    );
  }
  if (!Object.hasOwn(whitelist, bin)) {
    throw new ToolError(
      'ACCESS_DENIED',
      `Command '${bin}' is not in the shell whitelist. Add it via --shell-allow or --shell-allow-file.`
    );
  }
  const allowedSubcommands = whitelist[bin];
  if (Array.isArray(allowedSubcommands)) {
    const sub = args[0];
    if (!sub || !allowedSubcommands.includes(sub)) {
      throw new ToolError(
        'ACCESS_DENIED',
        `Command '${bin}${sub ? ` ${sub}` : ''}' is not allowed in whitelist mode. Allowed subcommands: ${allowedSubcommands.join(', ')}`
      );
    }
    if (bin === 'git') {
      if (sub === 'ls-remote' && args.length > 1) {
        throw new ToolError(
          'ACCESS_DENIED',
          "'git ls-remote' is only allowed with no extra arguments in whitelist mode (prevents ext:: transport smuggling)."
        );
      }
      if (
        args.some((a) => a.startsWith('--output')) ||
        (Object.hasOwn(GIT_READ_FORMS, sub) && !GIT_READ_FORMS[sub]!(args.slice(1)))
      ) {
        throw new ToolError(
          'ACCESS_DENIED',
          `Only read-only forms of 'git ${sub}' are permitted in whitelist mode.`
        );
      }
    }
  }
}

/**
 * Reject command arguments that point to sensitive or explicitly denied files
 * so allowlisted tools like `cat` or `grep` cannot bypass the secret denylist.
 */
export function assertArgsNotSensitive(args: string[], cwd: string, sandbox: Sandbox, pathApi: { resolve: (...p: string[]) => string }): void {
  for (const rawArg of args) {
    const candidates = [rawArg];
    if (rawArg.startsWith('-') && rawArg.includes('=')) {
      const value = rawArg.slice(rawArg.indexOf('=') + 1);
      if (value) candidates.push(value);
    }
    for (const candidate of candidates) {
      if (!candidate || candidate.startsWith('-')) continue;
      const abs = pathApi.resolve(cwd, candidate);
      if (sandbox.isDenied(abs)) {
        throw new ToolError('ACCESS_DENIED', `Access denied: argument '${candidate}' targets a blocked path`);
      }
      if (sandbox.isSensitive(abs)) {
        throw new ToolError('ACCESS_DENIED', `Access denied: argument '${candidate}' targets a sensitive file`);
      }
    }
  }
}

export function buildWhitelistCommandSpec(
  bin: string,
  args: string[],
  resolveExe: (name: string) => string | undefined,
  cwd: string
): CommandSpec {
  const exe = resolveExe(bin);
  if (!exe) {
    throw new ToolError('DEPENDENCY_MISSING', `Whitelisted command '${bin}' was not found on PATH.`);
  }
  return { file: exe, args, cwd };
}
