import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../fs-atomic.js';
import { assertNoRedactedClobber } from '../output-shaping.js';
import { errorResponse, jsonResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import { joinText, splitText } from '../text.js';
import type { ToolContext } from '../context.js';

const MAX_PATCH_BYTES = 512 * 1024;
const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;
const FUZZ_WINDOW = 50;

interface HunkLine {
  kind: 'context' | 'add' | 'remove';
  text: string;
}

interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: HunkLine[];
  oldNoNewline: boolean;
  newNoNewline: boolean;
}

export interface ParsedFilePatch {
  path: string;
  isNewFile: boolean;
  isDeleted: boolean;
  hunks: ParsedHunk[];
}

function normalizeDiffPath(raw: string): string {
  // Strip optional trailing timestamp after tab (diff -u format)
  let p = raw.split('\t')[0]!.trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  if (p === '/dev/null') return '/dev/null';
  if (p.startsWith('a/') || p.startsWith('b/')) {
    p = p.slice(2);
  }
  return p;
}

/** Parse a unified diff (single or multi-file) into structured file patches. */
export function parseUnifiedDiff(patchText: string): ParsedFilePatch[] {
  const normalized = patchText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const files: ParsedFilePatch[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.startsWith('--- ')) {
      i++;
      continue;
    }
    const oldRaw = line.slice(4);
    const nextLine = lines[i + 1];
    if (!nextLine || !nextLine.startsWith('+++ ')) {
      throw new ToolError('INVALID_ARGUMENT', `Malformed unified diff: missing '+++' header after '${line}'.`);
    }
    const newRaw = nextLine.slice(4);
    const oldPath = normalizeDiffPath(oldRaw);
    const newPath = normalizeDiffPath(newRaw);
    const isNewFile = oldPath === '/dev/null';
    const isDeleted = newPath === '/dev/null';
    const targetPath = isDeleted ? oldPath : newPath;
    if (!targetPath || targetPath === '/dev/null') {
      throw new ToolError('INVALID_ARGUMENT', 'Malformed unified diff: both old and new paths are /dev/null.');
    }

    i += 2;
    const hunks: ParsedHunk[] = [];

    while (i < lines.length) {
      const cur = lines[i]!;
      if (cur.startsWith('diff --git ') || cur.startsWith('--- ')) break;
      if (!cur.startsWith('@@ ')) {
        i++;
        continue;
      }
      const m = HUNK_HEADER_RE.exec(cur);
      if (!m) {
        throw new ToolError('INVALID_ARGUMENT', `Malformed hunk header in patch for '${targetPath}': ${cur}`);
      }
      const hunk: ParsedHunk = {
        oldStart: Number(m[1]),
        oldCount: m[2] !== undefined ? Number(m[2]) : 1,
        newStart: Number(m[3]),
        newCount: m[4] !== undefined ? Number(m[4]) : 1,
        lines: [],
        oldNoNewline: false,
        newNoNewline: false,
      };
      i++;

      let oldSeen = 0;
      let newSeen = 0;
      let lastKind: HunkLine['kind'] | null = null;

      while (i < lines.length && (oldSeen < hunk.oldCount || newSeen < hunk.newCount)) {
        const hl = lines[i]!;
        if (hl.startsWith(' ')) {
          hunk.lines.push({ kind: 'context', text: hl.slice(1) });
          oldSeen++;
          newSeen++;
          lastKind = 'context';
          i++;
        } else if (hl.startsWith('+')) {
          hunk.lines.push({ kind: 'add', text: hl.slice(1) });
          newSeen++;
          lastKind = 'add';
          i++;
        } else if (hl.startsWith('-')) {
          hunk.lines.push({ kind: 'remove', text: hl.slice(1) });
          oldSeen++;
          lastKind = 'remove';
          i++;
        } else if (hl.startsWith('\\ No newline at end of file')) {
          if (lastKind === 'remove' || lastKind === 'context') hunk.oldNoNewline = true;
          if (lastKind === 'add' || lastKind === 'context') hunk.newNoNewline = true;
          i++;
        } else if (hl === '' && oldSeen < hunk.oldCount && newSeen < hunk.newCount) {
          // Some diff producers strip the single leading space on empty context lines
          hunk.lines.push({ kind: 'context', text: '' });
          oldSeen++;
          newSeen++;
          lastKind = 'context';
          i++;
        } else {
          break;
        }
      }

      // Check trailing "\ No newline at end of file" right after the last hunk line
      while (i < lines.length && lines[i]!.startsWith('\\ No newline at end of file')) {
        if (lastKind === 'remove' || lastKind === 'context') hunk.oldNoNewline = true;
        if (lastKind === 'add' || lastKind === 'context') hunk.newNoNewline = true;
        i++;
      }

      if (oldSeen !== hunk.oldCount || newSeen !== hunk.newCount) {
        throw new ToolError(
          'INVALID_ARGUMENT',
          `Incomplete hunk in patch for '${targetPath}': expected -${hunk.oldCount}/+${hunk.newCount} lines, got -${oldSeen}/+${newSeen}.`
        );
      }
      hunks.push(hunk);
    }

    files.push({ path: targetPath, isNewFile, isDeleted, hunks });
  }

  return files;
}

function matchesAt(fileLines: string[], pos: number, expectedOld: string[]): boolean {
  if (pos < 0 || pos + expectedOld.length > fileLines.length) return false;
  for (let i = 0; i < expectedOld.length; i++) {
    if (fileLines[pos + i] !== expectedOld[i]) return false;
  }
  return true;
}

/** Apply parsed hunks to a file's text, preserving BOM and EOL style. */
export function applyHunksToText(original: string, hunks: ParsedHunk[], fileLabel: string): string {
  const parsed = splitText(original);
  const workLines = [...parsed.lines];
  let trailingEol = original === '' ? true : parsed.trailingEol;
  let lineDelta = 0;

  for (const hunk of hunks) {
    const expectedOld = hunk.lines.filter((l) => l.kind !== 'add').map((l) => l.text);
    const replacement = hunk.lines.filter((l) => l.kind !== 'remove').map((l) => l.text);

    const idealPos = hunk.oldStart === 0 ? 0 : Math.max(0, hunk.oldStart - 1 + lineDelta);
    let matchPos = -1;

    if (matchesAt(workLines, idealPos, expectedOld)) {
      matchPos = idealPos;
    } else {
      // Search nearby lines within ±FUZZ_WINDOW; reject if ambiguous
      const candidates: number[] = [];
      for (let delta = 1; delta <= FUZZ_WINDOW; delta++) {
        if (matchesAt(workLines, idealPos - delta, expectedOld)) candidates.push(idealPos - delta);
        if (matchesAt(workLines, idealPos + delta, expectedOld)) candidates.push(idealPos + delta);
        if (candidates.length > 0) break;
      }
      if (candidates.length === 1) {
        matchPos = candidates[0]!;
      } else if (candidates.length > 1) {
        throw new ToolError(
          'INVALID_ARGUMENT',
          `Ambiguous hunk match in '${fileLabel}' near line ${hunk.oldStart}. Provide more context lines.`
        );
      }
    }

    if (matchPos === -1) {
      throw new ToolError(
        'INVALID_ARGUMENT',
        `Patch hunk failed to apply to '${fileLabel}' near line ${hunk.oldStart}: context does not match file contents.`
      );
    }

    workLines.splice(matchPos, expectedOld.length, ...replacement);
    lineDelta += replacement.length - expectedOld.length;

    if (hunk.newNoNewline) trailingEol = false;
    else if (hunk.oldNoNewline && !hunk.newNoNewline) trailingEol = true;
  }

  return joinText({
    bom: parsed.bom,
    lines: workLines,
    eol: parsed.eol,
    trailingEol,
  });
}

export function registerApplyPatchTool(server: McpServer, ctx: ToolContext): void {
  server.tool(
    'apply_patch',
    'Apply a unified diff patch across one or more files transactionally. Validates every path, sandbox rule, and hunk in memory before writing; rolls back all changes if any write fails. Supports dry_run=true for preflight checks.',
    {
      patch: z.string().describe('Unified diff patch text (standard `diff -u` / `git diff` format)'),
      cwd: z.string().optional().describe('Base directory for relative paths in the patch (defaults to first allowed root)'),
      dry_run: z.boolean().optional().default(false).describe('Validate and preview affected files without writing to disk'),
    },
    {
      title: 'Apply Unified Diff Patch',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    async ({ patch, cwd, dry_run }) => {
      try {
        if (Buffer.byteLength(patch, 'utf-8') > MAX_PATCH_BYTES) {
          throw new ToolError('INVALID_ARGUMENT', `Patch exceeds maximum size of ${MAX_PATCH_BYTES} bytes.`);
        }

        const baseDir = cwd ? await ctx.sandbox.resolveExistingPath(cwd) : ctx.sandbox.roots[0]!;
        const filePatches = parseUnifiedDiff(patch);
        if (!filePatches.length) {
          throw new ToolError('INVALID_ARGUMENT', 'No file patches found in unified diff input.');
        }

        interface StagedChange {
          resolvedPath: string;
          displayPath: string;
          operation: 'add' | 'update' | 'delete';
          nextContent: string | null;
          existed: boolean;
          originalBytes: Buffer | null;
        }

        const staged = new Map<string, StagedChange>();

        // Phase 1: Preflight validate every file and hunk completely in memory
        for (const fp of filePatches) {
          const rawTarget = ctx.adapter.path.isAbsolute(ctx.adapter.normalizeInputPath(fp.path))
            ? fp.path
            : ctx.adapter.path.join(baseDir, fp.path);

          const resolvedPath = fp.isNewFile
            ? await ctx.sandbox.resolveWritePath(rawTarget)
            : await ctx.sandbox.resolveExistingPath(rawTarget);
          ctx.sandbox.assertWritablePath(resolvedPath);

          if (fp.isDeleted && ctx.sandbox.isRoot(resolvedPath)) {
            throw new ToolError('ACCESS_DENIED', `Refusing to delete an allowed root: ${resolvedPath}`);
          }

          // Reject writing through symlinks directly
          let existed = false;
          try {
            const linfo = await lstat(resolvedPath);
            if (linfo.isSymbolicLink()) {
              throw new ToolError('ACCESS_DENIED', `apply_patch refuses to modify symlink '${resolvedPath}'.`);
            }
            if (linfo.isDirectory()) {
              throw new ToolError('INVALID_ARGUMENT', `Patch target is a directory, not a file: '${resolvedPath}'.`);
            }
            existed = true;
          } catch (err: any) {
            if (err?.name === 'ToolError') throw err;
            if (err?.code !== 'ENOENT') throw err;
          }

          const key = ctx.adapter.pathKey(resolvedPath);
          const prevStaged = staged.get(key);
          const originalBytes = prevStaged ? prevStaged.originalBytes : existed ? await readFile(resolvedPath) : null;
          const originalText = prevStaged
            ? (prevStaged.nextContent ?? '')
            : originalBytes !== null
              ? originalBytes.toString('utf-8')
              : '';

          if (fp.isDeleted) {
            if (fp.hunks.length > 0) {
              // Validate delete hunks match original content before allowing deletion
              applyHunksToText(originalText, fp.hunks, fp.path);
            }
            staged.set(key, {
              resolvedPath,
              displayPath: fp.path,
              operation: 'delete',
              nextContent: null,
              existed: prevStaged ? prevStaged.existed : existed,
              originalBytes,
            });
            continue;
          }

          if (fp.isNewFile && existed && !prevStaged) {
            throw new ToolError('ALREADY_EXISTS', `Cannot create new file '${resolvedPath}': file already exists.`);
          }

          const nextContent = applyHunksToText(originalText, fp.hunks, fp.path);
          if (originalBytes !== null) {
            assertNoRedactedClobber(originalText, nextContent, ctx.redactor);
          }

          staged.set(key, {
            resolvedPath,
            displayPath: fp.path,
            operation: prevStaged ? prevStaged.operation : existed ? 'update' : 'add',
            nextContent,
            existed: prevStaged ? prevStaged.existed : existed,
            originalBytes,
          });
        }

        const changes = [...staged.values()];
        const summary = changes.map((c) => `${c.operation === 'add' ? 'A' : c.operation === 'delete' ? 'D' : 'M'} ${c.displayPath}`);
        const affected = changes.map((c) => ({ path: c.resolvedPath, operation: c.operation }));

        if (dry_run) {
          return jsonResponse({
            dry_run: true,
            clean: true,
            summary,
            affected_files: affected,
          });
        }

        // Phase 2: Transactional commit with rollback on failure
        const committed: StagedChange[] = [];
        try {
          for (const change of changes) {
            if (change.operation === 'delete') {
              await rm(change.resolvedPath, { force: false });
            } else {
              await mkdir(dirname(change.resolvedPath), { recursive: true });
              await writeFileAtomic(change.resolvedPath, change.nextContent!);
            }
            committed.push(change);
          }
        } catch (commitErr) {
          // Best-effort rollback of already-committed files in reverse order
          for (const done of committed.reverse()) {
            try {
              if (done.existed && done.originalBytes !== null) {
                await mkdir(dirname(done.resolvedPath), { recursive: true });
                await writeFileAtomic(done.resolvedPath, done.originalBytes);
              } else {
                await rm(done.resolvedPath, { force: true });
              }
            } catch {
              // continue rolling back remaining files
            }
          }
          throw commitErr;
        }

        return jsonResponse({
          dry_run: false,
          clean: true,
          summary,
          affected_files: affected,
        });
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );
}
