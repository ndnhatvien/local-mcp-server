import { RE2 } from '@adguard/re2-wasm';
import { ToolError } from './errors.js';

export type SafeRegex = RE2;

/** Release the fixed 16 MiB WASM heap memory owned by a compiled RE2 instance. */
export function freeSafeRegex(regex: SafeRegex | undefined): void {
  const handle = (regex as unknown as { wrapper?: { delete?: () => void } } | undefined)?.wrapper;
  try {
    handle?.delete?.();
  } catch {
    // Already deleted or unavailable
  }
}

/**
 * Compile a linear-time RE2 regex (immune to ReDoS).
 * Lookahead, lookbehind, and backreferences are rejected with `INVALID_ARGUMENT`.
 */
export function compileSafeRegex(pattern: string, flags = ''): SafeRegex {
  const uniqueFlags = Array.from(new Set((flags + 'u').split(''))).join('');
  try {
    return new RE2(pattern, uniqueFlags);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ToolError(
      'INVALID_ARGUMENT',
      `Invalid or unsupported RE2 regex '${pattern}': ${msg}. Lookahead, lookbehind, and backreferences are not supported.`,
      { hint: 'Use RE2-compatible regex syntax without lookaround or backreferences.' }
    );
  }
}

/** Compile an RE2 instance, run `fn`, and deterministically free its WASM wrapper. */
export function withSafeRegex<T>(pattern: string, flags: string, fn: (re: SafeRegex) => T): T {
  const re = compileSafeRegex(pattern, flags);
  try {
    return fn(re);
  } finally {
    freeSafeRegex(re);
  }
}

/**
 * Replace occurrences using RE2 while converting RE2 code-point offsets into
 * JS UTF-16 code-unit indices so astral characters (emoji, etc.) are never split.
 */
export function replaceWithRE2(
  input: string,
  pattern: string,
  replacement: string,
  replaceAll: boolean
): { content: string; count: number } {
  return withSafeRegex(pattern, 'g', (re) => {
    re.lastIndex = 0;
    const chunks: string[] = [];
    let cursorCp = 0;
    let cursorU16 = 0;
    let lastEmitU16 = 0;
    let count = 0;

    const advanceToCp = (targetCp: number): number => {
      while (cursorCp < targetCp && cursorU16 < input.length) {
        const hi = input.charCodeAt(cursorU16);
        const lo = input.charCodeAt(cursorU16 + 1);
        const isPair = (hi & 0xfc00) === 0xd800 && (lo & 0xfc00) === 0xdc00;
        cursorU16 += isPair ? 2 : 1;
        cursorCp++;
      }
      return cursorU16;
    };

    const codePointLen = (s: string): number => [...s].length;

    let fromCp = 0;
    while (true) {
      re.lastIndex = fromCp;
      const match = re.exec(input);
      if (!match) break;

      const startU16 = advanceToCp(match.index);
      const matchedText = match[0] ?? '';
      const endU16 = startU16 + matchedText.length;

      chunks.push(input.slice(lastEmitU16, startU16));
      chunks.push(applyReplacement(replacement, matchedText, match, input, startU16));
      lastEmitU16 = endU16;
      count++;

      if (!replaceAll) break;

      const matchCpLen = codePointLen(matchedText);
      const endCp = match.index + matchCpLen;
      cursorCp = endCp;
      cursorU16 = endU16;

      if (matchCpLen === 0) {
        if (endU16 >= input.length) break;
        fromCp = endCp + 1;
      } else {
        fromCp = endCp;
      }
    }

    if (count === 0) return { content: input, count: 0 };
    chunks.push(input.slice(lastEmitU16));
    return { content: chunks.join(''), count };
  });
}

function applyReplacement(
  template: string,
  matched: string,
  match: RegExpExecArray | (Array<string | undefined> & { groups?: Record<string, string> }),
  input: string,
  startU16: number
): string {
  let out = '';
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (ch !== '$' || i + 1 >= template.length) {
      out += ch;
      continue;
    }
    const next = template[i + 1];
    if (next === '$') {
      out += '$';
      i++;
    } else if (next === '&') {
      out += matched;
      i++;
    } else if (next === '`') {
      out += input.slice(0, startU16);
      i++;
    } else if (next === "'") {
      out += input.slice(startU16 + matched.length);
      i++;
    } else if (next >= '0' && next <= '9') {
      const twoDigit = template[i + 2] && template[i + 2] >= '0' && template[i + 2] <= '9'
        ? Number(template.slice(i + 1, i + 3))
        : NaN;
      if (!Number.isNaN(twoDigit) && twoDigit > 0 && twoDigit < match.length) {
        out += match[twoDigit] ?? '';
        i += 2;
      } else {
        const oneDigit = Number(next);
        if (oneDigit > 0 && oneDigit < match.length) {
          out += match[oneDigit] ?? '';
          i++;
        } else {
          out += '$';
        }
      }
    } else {
      out += '$';
    }
  }
  return out;
}
