import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { unifiedDiff } from '../src/diff.js';
import { findExecutableOnPath } from '../src/platform/exec.js';

/** Apply a unified diff to `a` (test oracle). */
function applyPatch(a: string, patch: string): string {
  const src = a === '' ? [] : a.split('\n');
  const aHadEol = a.endsWith('\n');
  if (aHadEol) src.pop();
  const lines = patch.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const out: string[] = [];
  let pos = 0;
  let outNoEol = false;
  for (let i = 2; i < lines.length; i++) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@$/.exec(lines[i]);
    if (h) {
      const len = h[2] === undefined ? 1 : Number(h[2]);
      const start = len === 0 ? Number(h[1]) : Number(h[1]) - 1;
      while (pos < start) out.push(src[pos++]);
      continue;
    }
    const l = lines[i];
    if (l.startsWith('\\')) {
      if (lines[i - 1].startsWith('+') || lines[i - 1].startsWith(' ')) outNoEol = true;
      continue;
    }
    if (l[0] === ' ') {
      out.push(src[pos++]);
      outNoEol = false;
    } else if (l[0] === '-') {
      pos++;
    } else if (l[0] === '+') {
      out.push(l.slice(1));
      outNoEol = false;
    }
  }
  while (pos < src.length) {
    out.push(src[pos++]);
    outNoEol = !aHadEol && pos === src.length;
  }
  if (!out.length) return '';
  return out.join('\n') + (outNoEol ? '' : '\n');
}

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

function randomText(r: () => number): string {
  const n = Math.floor(r() * 12);
  const lines = Array.from({ length: n }, () => 'abcde'[Math.floor(r() * 5)]);
  return lines.join('\n') + (n && r() < 0.8 ? '\n' : '');
}

describe('unifiedDiff', () => {
  it('returns null for identical input', () => {
    expect(unifiedDiff('a\nb\n', 'a\nb\n', 'x', 'y')).toBeNull();
  });

  it('formats a simple change like diff -u', () => {
    expect(unifiedDiff('a\nb\nc\n', 'a\nB\nc\n', 'A', 'B')).toBe('--- A\n+++ B\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n');
  });

  it('marks a missing trailing newline', () => {
    expect(unifiedDiff('a\n', 'a', 'A', 'B')).toBe('--- A\n+++ B\n@@ -1 +1 @@\n-a\n+a\n\\ No newline at end of file\n');
  });

  it('handles empty files', () => {
    expect(unifiedDiff('', 'x\n', 'A', 'B')).toBe('--- A\n+++ B\n@@ -0,0 +1 @@\n+x\n');
    expect(unifiedDiff('x\n', '', 'A', 'B')).toBe('--- A\n+++ B\n@@ -1 +0,0 @@\n-x\n');
  });

  it('produces patches that reconstruct the target (randomized)', () => {
    const r = rng(42);
    for (let i = 0; i < 500; i++) {
      const a = randomText(r);
      const b = randomText(r);
      for (const ctx of [0, 1, 3]) {
        const d = unifiedDiff(a, b, 'a', 'b', ctx);
        if (a === b) {
          expect(d).toBeNull();
        } else {
          expect(applyPatch(a, d!), JSON.stringify({ a, b, ctx, d })).toBe(b);
        }
      }
    }
  });

  const gnuDiff = findExecutableOnPath('diff', { env: process.env, windows: process.platform === 'win32' });
  describe.skipIf(!gnuDiff || process.platform === 'win32')('matches system diff -u', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-diff-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const cases: Array<[string, string]> = [
      ['a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n', 'a\nb\nX\nd\ne\nf\ng\nh\nY\nj\n'],
      ['one\ntwo\nthree\n', 'zero\none\ntwo\nthree\nfour\n'],
      ['1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n', '1\n2\n3\n4\n5\nsix\n7\n8\n9\n10\n11\n12\n13\n14\nfifteen\n'],
      ['x\n', 'x'],
    ];
    it.each(cases)('case %#', (a, b) => {
      const fa = join(dir, 'a.txt');
      const fb = join(dir, 'b.txt');
      writeFileSync(fa, a);
      writeFileSync(fb, b);
      let expected = '';
      try {
        execFileSync(gnuDiff!, ['-u', '--label', 'A', '--label', 'B', fa, fb], { encoding: 'utf-8' });
      } catch (err: any) {
        expected = err.stdout;
      }
      expect(unifiedDiff(a, b, 'A', 'B')).toBe(expected);
    });
  });
});
