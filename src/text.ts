import { createReadStream } from 'node:fs';

/**
 * Line-oriented view of a text file shared by the read/edit tools, so every
 * tool agrees on what a "line" is: LF and CRLF both end a line, a trailing
 * newline terminates the last line (it does not start an empty one) and a
 * UTF-8 BOM is not part of line 1.
 */
export interface SplitText {
  bom: string;
  lines: string[];
  eol: '\r\n' | '\n';
  trailingEol: boolean;
}

export function splitText(text: string): SplitText {
  const bom = text.startsWith('﻿') ? '﻿' : '';
  const body = bom ? text.slice(1) : text;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  if (body === '') return { bom, lines: [], eol, trailingEol: false };
  const lines = body.split(/\r?\n/);
  const trailingEol = lines[lines.length - 1] === '';
  if (trailingEol) lines.pop();
  return { bom, lines, eol, trailingEol };
}

/** Inverse of splitText (line endings normalized to the file's dominant style). */
export function joinText(t: SplitText): string {
  if (!t.lines.length) return t.bom;
  return t.bom + t.lines.join(t.eol) + (t.trailingEol ? t.eol : '');
}

export interface ForEachLineResult {
  linesRead: number;
  stoppedEarly: boolean;
}

/**
 * Stream a UTF-8 file line by line (same semantics as splitText) without
 * loading it into memory. Return `false` from `onLine` to stop reading
 * immediately and destroy the underlying stream (avoids scanning multi-GB files).
 */
export async function forEachLine(
  path: string,
  onLine: (line: string, index: number) => boolean | void
): Promise<ForEachLineResult> {
  let rest = '';
  let index = 0;
  let first = true;
  let stoppedEarly = false;

  const emit = (line: string): boolean => {
    if (first) {
      first = false;
      if (line.startsWith('﻿')) line = line.slice(1);
    }
    const res = onLine(line, index++);
    if (res === false) {
      stoppedEarly = true;
      return false;
    }
    return true;
  };

  const stream = createReadStream(path, { encoding: 'utf-8' });
  try {
    for await (const chunk of stream) {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop()!;
      for (const part of parts) {
        if (!emit(part.endsWith('\r') ? part.slice(0, -1) : part)) {
          stream.destroy();
          return { linesRead: index, stoppedEarly: true };
        }
      }
    }
    if (first && rest.startsWith('﻿')) rest = rest.slice(1);
    if (rest !== '') emit(rest);
  } finally {
    if (!stream.destroyed) stream.destroy();
  }
  return { linesRead: index, stoppedEarly };
}

export function numbered(lines: string[], firstLineNumber: number): string {
  return lines.map((line, i) => `${String(firstLineNumber + i).padStart(5)} | ${line}`).join('\n');
}
