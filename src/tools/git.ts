import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { stat } from 'node:fs/promises';
import { errorResponse, jsonResponse, textResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import { runOptions, type ToolContext } from '../context.js';
import { createSecretRedactor, formatCommandOutput } from '../output-shaping.js';

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^~-]+$/;

export interface BlameLine {
  line: number;
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  summary: string;
  content: string;
}

export function parseBlamePorcelain(stdout: string, maxLines: number): { lines: BlameLine[]; truncated: boolean } {
  const result: BlameLine[] = [];
  const metaByHash = new Map<string, { author: string; date: string; summary: string }>();
  const rawLines = stdout.split(/\r?\n/);

  let currentHash = '';
  let currentLineNum = 0;
  let author = '';
  let authorTime = 0;
  let summary = '';
  let truncated = false;

  for (const raw of rawLines) {
    if (!raw) continue;
    if (raw.startsWith('\t')) {
      if (result.length >= maxLines) {
        truncated = true;
        break;
      }
      const cached = metaByHash.get(currentHash);
      const finalAuthor = author || cached?.author || '';
      const finalDate = authorTime ? new Date(authorTime * 1000).toISOString() : (cached?.date ?? '');
      const finalSummary = summary || cached?.summary || '';
      if (currentHash && !cached && finalAuthor) {
        metaByHash.set(currentHash, { author: finalAuthor, date: finalDate, summary: finalSummary });
      }
      result.push({
        line: currentLineNum,
        hash: currentHash,
        shortHash: currentHash.slice(0, 8),
        author: finalAuthor,
        date: finalDate,
        summary: finalSummary,
        content: raw.slice(1),
      });
      author = '';
      authorTime = 0;
      summary = '';
      continue;
    }

    const headerMatch = /^([0-9a-f]{40})\s+\d+\s+(\d+)/.exec(raw);
    if (headerMatch) {
      currentHash = headerMatch[1]!;
      currentLineNum = Number(headerMatch[2]);
      continue;
    }
    if (raw.startsWith('author ')) author = raw.slice('author '.length);
    else if (raw.startsWith('author-time ')) authorTime = Number(raw.slice('author-time '.length)) || 0;
    else if (raw.startsWith('summary ')) summary = raw.slice('summary '.length);
  }

  return { lines: result, truncated };
}

function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || !SAFE_GIT_REF_RE.test(trimmed) || trimmed.includes('..') && trimmed.includes('...')) {
    throw new ToolError('INVALID_ARGUMENT', `Invalid git ref: '${ref}'`);
  }
  return trimmed;
}

function parsePorcelainV2Status(stdout: string) {
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const staged: Array<{ status: string; path: string }> = [];
  const modified: Array<{ status: string; path: string }> = [];
  const untracked: string[] = [];
  const conflicted: string[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.head ')) {
      branch = line.slice('# branch.head '.length).trim();
    } else if (line.startsWith('# branch.upstream ')) {
      upstream = line.slice('# branch.upstream '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (line.startsWith('? ')) {
      untracked.push(line.slice(2));
    } else if (line.startsWith('u ')) {
      const parts = line.split(' ');
      conflicted.push(parts.slice(10).join(' '));
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const xy = line.slice(2, 4);
      const isRename = line.startsWith('2 ');
      // porcelain v2 ordinary: 9 space-separated fields; rename: 10 fields then tab-separated paths
      const parts = line.split(' ');
      const pathField = isRename ? parts.slice(9).join(' ').replace('\t', ' -> ') : parts.slice(8).join(' ');
      if (xy[0] && xy[0] !== '.') staged.push({ status: xy[0], path: pathField });
      if (xy[1] && xy[1] !== '.') modified.push({ status: xy[1], path: pathField });
    }
  }

  return {
    branch,
    upstream,
    ahead,
    behind,
    clean: staged.length === 0 && modified.length === 0 && untracked.length === 0 && conflicted.length === 0,
    staged,
    modified,
    untracked,
    conflicted,
  };
}

export function registerGitTools(server: McpServer, ctx: ToolContext): void {
  const { resolveExistingPath } = ctx.sandbox;

  server.tool(
    'git',
    'Read-only Git inspector returning compact structured status, diff, log, tags, show (commit details + patch), or blame (line-level authorship) for a repository inside allowed roots. Works in --read-only mode.',
    {
      path: z.string().describe('Absolute path to a directory inside a Git repository'),
      op: z.enum(['status', 'diff', 'log', 'tags', 'show', 'blame']).describe('Read-only Git operation to perform'),
      staged: z.boolean().optional().default(false).describe('For op="diff": inspect staged changes (--cached)'),
      file: z.string().optional().describe('Relative or absolute file path within the repo (required for op="blame"; optional for diff/log/show)'),
      ref: z.string().optional().describe('Optional commit/branch/range ref (for diff/log/show/blame; defaults to HEAD for show)'),
      limit: z.number().int().min(1).max(500).optional().default(20).describe('Maximum entries to return for log/tags/blame (default 20)'),
      line_start: z.number().int().min(1).optional().describe('For op="blame": start line number (1-indexed, inclusive)'),
      line_end: z.number().int().min(1).optional().describe('For op="blame": end line number (1-indexed, inclusive)'),
    },
    {
      title: 'Git Inspect (Read-Only)',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: repoPath, op, staged, file, ref, limit, line_start, line_end }) => {
      try {
        const resolvedDir = await resolveExistingPath(repoPath);
        const dirStat = await stat(resolvedDir);
        const cwd = dirStat.isDirectory() ? resolvedDir : ctx.adapter.path.dirname(resolvedDir);

        const gitBin = ctx.adapter.findExecutable('git');
        if (!gitBin) {
          throw new ToolError('DEPENDENCY_MISSING', 'git executable was not found on PATH.', {
            platform: ctx.adapter.kind,
          });
        }

        let scopedFile: string | undefined;
        if (file) {
          const target = ctx.adapter.path.isAbsolute(ctx.adapter.normalizeInputPath(file))
            ? file
            : ctx.adapter.path.join(cwd, file);
          const resolvedFile = await resolveExistingPath(target);
          scopedFile = ctx.adapter.path.relative(cwd, resolvedFile);
        }

        const safeRef = ref ? assertSafeGitRef(ref) : undefined;
        const args: string[] = ['-c', 'core.safecrlf=false'];

        if (op === 'status') {
          args.push('status', '--porcelain=v2', '--branch');
        } else if (op === 'diff') {
          args.push('diff', '--no-color', '--no-ext-diff');
          if (staged) args.push('--cached');
          if (safeRef) args.push(safeRef);
          if (scopedFile) args.push('--', scopedFile);
        } else if (op === 'log') {
          args.push(
            'log',
            `--max-count=${limit + 1}`,
            '--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e'
          );
          if (safeRef) args.push(safeRef);
          if (scopedFile) args.push('--', scopedFile);
        } else if (op === 'tags') {
          args.push('tag', '--sort=-creatordate');
        } else if (op === 'show') {
          args.push('show', '--no-color', '--no-ext-diff', '--stat', '--patch', safeRef ?? 'HEAD');
          if (scopedFile) args.push('--', scopedFile);
        } else if (op === 'blame') {
          if (!scopedFile) {
            throw new ToolError('INVALID_ARGUMENT', 'op="blame" requires the `file` parameter.');
          }
          if (line_start !== undefined && line_end !== undefined && line_start > line_end) {
            throw new ToolError('INVALID_ARGUMENT', `line_start (${line_start}) must be <= line_end (${line_end})`);
          }
          args.push('blame', '--line-porcelain');
          if (line_start !== undefined || line_end !== undefined) {
            args.push('-L', `${line_start ?? 1},${line_end ?? ''}`);
          }
          if (safeRef) args.push(safeRef);
          args.push('--', scopedFile);
        }

        const result = await ctx.adapter.run({ file: gitBin, args, cwd }, runOptions(ctx));
        if (result.exitCode !== 0) {
          const msg = (result.stderr || result.stdout || `git exited with code ${result.exitCode}`).trim();
          throw new ToolError('COMMAND_FAILED', `git ${op} failed: ${msg}`, {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
          });
        }

        const redactor =
          ctx.redactor ??
          createSecretRedactor({
            enabled: ctx.config.redactSecrets ?? true,
            explicitSecrets: [ctx.config.apiKey, ctx.config.urlApiKey],
          });

        if (op === 'status') {
          return jsonResponse({
            path: cwd,
            ...parsePorcelainV2Status(result.stdout),
          });
        }

        if (op === 'log') {
          const records = result.stdout
            .split('\x1e')
            .map((r) => r.trim())
            .filter(Boolean);
          const truncated = records.length > limit;
          const commits = records.slice(0, limit).map((rec) => {
            const [hash = '', shortHash = '', author = '', date = '', subject = ''] = rec.split('\x1f');
            return { hash, shortHash, author, date, subject: redactor.redact(subject) };
          });
          return jsonResponse({ path: cwd, count: commits.length, truncated, commits });
        }

        if (op === 'tags') {
          const allTags = result.stdout
            .split(/\r?\n/)
            .map((t) => t.trim())
            .filter(Boolean);
          return jsonResponse({
            path: cwd,
            total: allTags.length,
            truncated: allTags.length > limit,
            tags: allTags.slice(0, limit),
          });
        }

        if (op === 'blame') {
          const maxLines = line_start !== undefined && line_end !== undefined ? line_end - line_start + 1 : Math.max(limit, 200);
          const parsed = parseBlamePorcelain(result.stdout, Math.min(maxLines, 500));
          return jsonResponse({
            path: cwd,
            file: scopedFile,
            count: parsed.lines.length,
            truncated: parsed.truncated,
            lines: parsed.lines.map((l) => ({
              ...l,
              summary: redactor.redact(l.summary),
              content: redactor.redact(l.content),
            })),
          });
        }

        // op === 'diff' or op === 'show'
        const shaped = formatCommandOutput(result.stdout || `(no ${op} output)`, {
          shapeEnabled: ctx.config.shapeOutput ?? true,
          redactor,
          spillDir: ctx.config.spillDir,
        });
        return textResponse(shaped.text);
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );
}
