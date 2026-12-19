import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from './errors.js';

export const DEFAULT_SHOWN_HEAD = 14_000;
export const DEFAULT_SHOWN_TAIL = 6_000;
export const DEFAULT_MAX_SHOWN = DEFAULT_SHOWN_HEAD + DEFAULT_SHOWN_TAIL;
const KEEP_SPILL_FILES = 20;
const SPILL_MAX_BYTES = 8 * 1024 * 1024;
const MIN_REPEAT_RUN = 3;

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const SENSITIVE_ENV_NAME_RE =
  /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|AUTH_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|SIGNING_KEY)(?:$|_)/i;

/** Whether an environment variable name is likely to hold a secret. */
export function isSensitiveEnvVarName(name: string): boolean {
  return SENSITIVE_ENV_NAME_RE.test(name);
}

export interface SecretRedactorOptions {
  enabled?: boolean;
  explicitSecrets?:
    | readonly (string | undefined)[]
    | (() => readonly (string | undefined)[]);
}

export interface SecretRedactor {
  readonly enabled: boolean;
  redact(text: string): string;
}

const TOKEN_PATTERNS: readonly { pattern: RegExp; replace: (...args: string[]) => string }[] = [
  // PEM private key blocks
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[REDACTED PRIVATE KEY]',
  },
  // Authorization Bearer headers
  {
    pattern: /(Authorization\s*:\s*Bearer\s+)[^\s"',;]+/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED]`,
  },
  // Explicit API key / token headers or assignments
  {
    pattern: /((?:x-api-key|x-auth-token)\s*[:=]\s*)[^\s"',;]+/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED]`,
  },
  // GitHub classic & fine-grained PATs
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replace: () => '[REDACTED]',
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: () => '[REDACTED]',
  },
  // AWS access key IDs
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: () => '[REDACTED]',
  },
  // OpenAI / Anthropic / Stripe style sk- keys
  {
    pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[REDACTED]',
  },
  // Sensitive KEY=value lines (skips $VAR references)
  {
    pattern: /^([ \t]*(?:export[ \t]+)?[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|AUTH_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|SIGNING_KEY|PASSPHRASE)[A-Za-z0-9_]*[ \t]*=[ \t]*)(?!\$)([^\s#\r\n]+)/gim,
    replace: (_m, prefix) => `${prefix}[REDACTED]`,
  },
];

const REDACTED_MARKER_RE = /\[REDACTED(?: PRIVATE KEY)?\]/;

/**
 * Guard against accidentally clobbering real secrets with literal `[REDACTED]`
 * placeholders copied from redacted tool output.
 */
export function assertNoRedactedClobber(
  existingContent: string,
  nextContent: string,
  redactor?: SecretRedactor
): void {
  if (!redactor?.enabled) return;
  if (!REDACTED_MARKER_RE.test(nextContent)) return;
  if (REDACTED_MARKER_RE.test(existingContent)) return;
  if (redactor.redact(existingContent) !== existingContent) {
    throw new ToolError(
      'INVALID_ARGUMENT',
      'Refusing to write literal "[REDACTED]" into a file that contains sensitive values; this prevents overwriting real secrets with redacted output.'
    );
  }
}

export function createSecretRedactor(options: SecretRedactorOptions = {}): SecretRedactor {
  const enabled = options.enabled ?? true;
  if (!enabled) {
    return { enabled: false, redact: (text) => text };
  }

  const resolveLiterals = (): string[] => {
    const raw =
      typeof options.explicitSecrets === 'function'
        ? options.explicitSecrets()
        : (options.explicitSecrets ?? []);
    return Array.from(
      new Set(
        raw
          .map((s) => s?.trim())
          .filter((s): s is string => typeof s === 'string' && s.length >= 6)
      )
    ).sort((a, b) => b.length - a.length);
  };

  return {
    enabled: true,
    redact(text: string): string {
      if (!text) return text;
      let out = text;
      for (const secret of resolveLiterals()) {
        if (out.includes(secret)) {
          out = out.split(secret).join('[REDACTED]');
        }
      }
      for (const { pattern, replace } of TOKEN_PATTERNS) {
        pattern.lastIndex = 0;
        out = out.replace(pattern, replace);
      }
      return out;
    },
  };
}

function collapseRepeatedLines(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    out.push(lines[i]!);
    if (j - i >= MIN_REPEAT_RUN) {
      out.push(`[previous line repeated ${j - i} times in total]`);
    } else {
      for (let k = i + 1; k < j; k++) out.push(lines[k]!);
    }
    i = j;
  }
  return out;
}

/** Clean ANSI escape sequences and normalize CRLF. */
export function cleanCommandOutput(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '').replace(/\r\n/g, '\n');
}

function cutHead(text: string, max: number): string {
  const win = text.slice(0, max);
  const nl = win.lastIndexOf('\n');
  if (nl > max / 2) return win.slice(0, nl);
  return /[\uD800-\uDBFF]$/.test(win) ? win.slice(0, -1) : win;
}

function cutTail(text: string, max: number): string {
  const win = text.slice(-max);
  const nl = win.indexOf('\n');
  if (nl !== -1 && nl < max / 2) return win.slice(nl + 1);
  return /^[\uDC00-\uDFFF]/.test(win) ? win.slice(1) : win;
}

function saveSpillFile(spillDir: string, content: string): { file: string; stored: number } | null {
  try {
    mkdirSync(spillDir, { recursive: true, mode: 0o700 });
    const file = join(spillDir, `${Date.now()}-${randomBytes(3).toString('hex')}.txt`);
    const payload = content.length > SPILL_MAX_BYTES ? content.slice(0, SPILL_MAX_BYTES) : content;
    writeFileSync(file, payload, { encoding: 'utf-8', mode: 0o600 });
    const old = readdirSync(spillDir)
      .filter((name) => name.endsWith('.txt'))
      .sort()
      .slice(0, -KEEP_SPILL_FILES);
    for (const name of old) {
      rmSync(join(spillDir, name), { force: true });
    }
    return { file, stored: payload.length };
  } catch {
    return null;
  }
}

export interface ShapeOutputOptions {
  shapeEnabled: boolean;
  redactor: SecretRedactor;
  spillDir?: string;
  headChars?: number;
  tailChars?: number;
}

/**
 * Redact secrets first, then optionally strip ANSI/collapse repeats/truncate
 * oversized output with a head+tail preview and spill-to-disk backup.
 */
export function formatCommandOutput(raw: string, opts: ShapeOutputOptions): { text: string; spillFile?: string } {
  const redactedRaw = opts.redactor.redact(raw);
  if (!opts.shapeEnabled) {
    return { text: redactedRaw };
  }

  const stripped = cleanCommandOutput(redactedRaw);
  const headMax = opts.headChars ?? DEFAULT_SHOWN_HEAD;
  const tailMax = opts.tailChars ?? DEFAULT_SHOWN_TAIL;
  const maxShown = headMax + tailMax;

  if (stripped.length <= maxShown) {
    return { text: stripped };
  }

  const cleaned = collapseRepeatedLines(stripped.split('\n')).join('\n');
  if (cleaned.length <= maxShown) {
    return { text: cleaned };
  }

  const head = cutHead(cleaned, headMax);
  const tail = cutTail(cleaned, tailMax);
  const omittedLines = cleaned.slice(head.length, cleaned.length - tail.length).split('\n').length;
  const saved = opts.spillDir ? saveSpillFile(opts.spillDir, stripped) : null;
  const spillNote = saved
    ? `Full output${saved.stored < stripped.length ? ` (first ${saved.stored} of ${stripped.length} chars)` : ''} saved to ${saved.file} — use read_file or grep to inspect.`
    : 'Full output could not be saved to disk.';

  return {
    text: `[output shaped: ${cleaned.length} chars, showing first ${head.length} and last ${tail.length}. ${spillNote}]\n${head}\n[... ${omittedLines} lines omitted ...]\n${tail}`,
    spillFile: saved?.file,
  };
}
