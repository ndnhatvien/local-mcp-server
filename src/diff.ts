/**
 * Pure-JS unified diff (Myers O(ND) algorithm), so `diff_files` behaves the
 * same on every platform without depending on GNU/BSD diff being installed.
 * Output matches `diff -u` formatting, including "\ No newline at end of file".
 */

type Op = { type: ' ' | '-' | '+'; line: string; aIndex: number; bIndex: number };

const NO_EOL = '\u0000<no-eol>';
/** Beyond this edit distance fall back to a single replace-everything hunk. */
const MAX_EDIT_DISTANCE = 20_000;

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  } else {
    // Mark the missing trailing newline so "x" and "x\n" compare as different
    lines[lines.length - 1] += NO_EOL;
  }
  return lines;
}

function myers(a: string[], b: string[]): Op[] | null {
  const n = a.length;
  const m = b.length;
  const trace: Int32Array[] = [];
  let prev = new Int32Array(1);
  const get = (v: Int32Array, d: number, k: number) => v[(k + d) >> 1];

  for (let d = 0; d <= n + m; d++) {
    if (d > MAX_EDIT_DISTANCE) return null;
    const cur = new Int32Array(d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (d === 0) {
        x = 0;
      } else if (k === -d || (k !== d && get(prev, d - 1, k - 1) < get(prev, d - 1, k + 1))) {
        x = get(prev, d - 1, k + 1); // move down (insertion)
      } else {
        x = get(prev, d - 1, k - 1) + 1; // move right (deletion)
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      cur[(k + d) >> 1] = x;
      if (x >= n && y >= m) {
        trace.push(cur);
        return backtrack(trace, a, b);
      }
    }
    trace.push(cur);
    prev = cur;
  }
  return null;
}

function backtrack(trace: Int32Array[], a: string[], b: string[]): Op[] {
  const ops: Op[] = [];
  let x = a.length;
  let y = b.length;
  const get = (v: Int32Array, d: number, k: number) => v[(k + d) >> 1];

  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d - 1];
    const k = x - y;
    const down = k === -d || (k !== d && get(prev, d - 1, k - 1) < get(prev, d - 1, k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = get(prev, d - 1, prevK);
    const prevY = prevX - prevK;
    const startX = down ? prevX : prevX + 1;
    const startY = down ? prevY + 1 : prevY;
    while (x > startX && y > startY) {
      x--;
      y--;
      ops.push({ type: ' ', line: a[x], aIndex: x, bIndex: y });
    }
    if (down) {
      y--;
      ops.push({ type: '+', line: b[y], aIndex: x, bIndex: y });
    } else {
      x--;
      ops.push({ type: '-', line: a[x], aIndex: x, bIndex: y });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    ops.push({ type: ' ', line: a[x], aIndex: x, bIndex: y });
  }
  return ops.reverse();
}

function fallbackOps(a: string[], b: string[]): Op[] {
  return [
    ...a.map((line, i) => ({ type: '-' as const, line, aIndex: i, bIndex: 0 })),
    ...b.map((line, i) => ({ type: '+' as const, line, aIndex: a.length, bIndex: i })),
  ];
}

/** Within each run of changes print deletions before insertions, like GNU diff. */
function normalizeRuns(ops: Op[]): Op[] {
  const result: Op[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].type === ' ') {
      result.push(ops[i++]);
      continue;
    }
    const run: Op[] = [];
    while (i < ops.length && ops[i].type !== ' ') run.push(ops[i++]);
    const startA = run.reduce((min, o) => Math.min(min, o.aIndex), Infinity);
    const startB = run.reduce((min, o) => Math.min(min, o.bIndex), Infinity);
    result.push(
      ...run.filter((o) => o.type === '-').map((o) => ({ ...o, bIndex: startB })),
      ...run.filter((o) => o.type === '+').map((o) => ({ ...o, aIndex: startA }))
    );
  }
  return result;
}

function range(start: number, len: number): string {
  // GNU diff: empty ranges are reported as "<line before>,0"
  const s = len === 0 ? start : start + 1;
  return len === 1 ? `${s}` : `${s},${len}`;
}

function renderLine(op: Op): string {
  if (op.line.endsWith(NO_EOL)) {
    return `${op.type}${op.line.slice(0, -NO_EOL.length)}\n\\ No newline at end of file`;
  }
  return op.type + op.line;
}

/**
 * Produce a unified diff, or null if the inputs are identical.
 */
export function unifiedDiff(
  textA: string,
  textB: string,
  labelA: string,
  labelB: string,
  context = 3
): string | null {
  if (textA === textB) return null;
  const a = splitLines(textA);
  const b = splitLines(textB);
  const ops = normalizeRuns(myers(a, b) ?? fallbackOps(a, b));

  const changeIdx: number[] = [];
  ops.forEach((op, i) => op.type !== ' ' && changeIdx.push(i));
  if (!changeIdx.length) return null;

  // Group changes whose context windows overlap/touch into hunks
  const groups: Array<[number, number]> = [];
  let gStart = changeIdx[0];
  let gEnd = changeIdx[0];
  for (const i of changeIdx.slice(1)) {
    if (i - gEnd - 1 <= context * 2) {
      gEnd = i;
    } else {
      groups.push([gStart, gEnd]);
      gStart = gEnd = i;
    }
  }
  groups.push([gStart, gEnd]);

  const out = [`--- ${labelA}`, `+++ ${labelB}`];
  for (const [s, e] of groups) {
    const from = Math.max(0, s - context);
    const to = Math.min(ops.length - 1, e + context);
    const hunk = ops.slice(from, to + 1);
    const aStart = hunk[0].aIndex;
    const bStart = hunk[0].bIndex;
    const aLen = hunk.filter((o) => o.type !== '+').length;
    const bLen = hunk.filter((o) => o.type !== '-').length;
    out.push(`@@ -${range(aStart, aLen)} +${range(bStart, bLen)} @@`);
    for (const op of hunk) out.push(renderLine(op));
  }
  return out.join('\n') + '\n';
}
