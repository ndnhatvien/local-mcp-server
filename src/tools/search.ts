import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { errorResponse, jsonResponse, MAX_READ_SIZE } from '../safety.js';
import { compileSafeRegex, freeSafeRegex, type SafeRegex } from '../regex.js';
import { splitText } from '../text.js';
import { requireDirectory } from './directory.js';
import type { ToolContext } from '../context.js';

/** Heavy build/vendor/cache directories pruned by default during recursive search. */
export const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.next',
  '.nuxt',
  '.cache',
]);

export const DEFAULT_MAX_VISITED_ENTRIES = 25_000;
export const DEFAULT_MAX_GREP_FILES = 5_000;

/**
 * Glob-like name pattern → anchored, case-insensitive regex.
 * `*` any characters, `?` one character, `{a,b}` alternatives.
 */
export function globToRegExp(pattern: string): RegExp {
  let out = '';
  let depth = 0;
  for (const ch of pattern) {
    if (ch === '*') out += '.*';
    else if (ch === '?') out += '.';
    else if (ch === '{') {
      depth++;
      out += '(?:';
    } else if (ch === '}' && depth) {
      depth--;
      out += ')';
    } else if (ch === ',' && depth) out += '|';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  out += ')'.repeat(depth);
  return new RegExp(`^${out}$`, 'i');
}

export function registerSearchTools(server: McpServer, ctx: ToolContext): void {
  const { resolveExistingPath } = ctx.sandbox;

  // ─── find_files ──────────────────────────────────────────
  server.tool(
    'find_files',
    'Search for files by name pattern (glob-like). Recursively walks the directory tree with a bounded visit budget, pruning heavy build/vendor dirs (node_modules, target, dist, build, venv, __pycache__) unless include_ignored=true.',
    {
      directory: z.string().describe('Absolute path of directory to search in'),
      pattern: z.string().describe('File name pattern to match (e.g. "*.ts", "test_*", "*.{js,ts}")'),
      max_depth: z.number().int().min(1).max(20).optional().default(10).describe('Maximum recursion depth'),
      max_results: z.number().int().min(1).max(500).optional().default(100).describe('Maximum number of results'),
      type: z.enum(['all', 'file', 'directory']).optional().default('all').describe('Filter by entry type'),
      include_ignored: z
        .boolean()
        .optional()
        .default(false)
        .describe('Also descend into normally ignored build/vendor directories (node_modules, target, dist, build, etc.)'),
      max_visited: z
        .number()
        .int()
        .min(100)
        .max(100000)
        .optional()
        .default(DEFAULT_MAX_VISITED_ENTRIES)
        .describe('Safety cap on total directory entries visited before stopping (default 25000)'),
    },
    {
      title: 'Find Files',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ directory, pattern, max_depth, max_results, type, include_ignored, max_visited }) => {
      try {
        const resolved = await resolveExistingPath(directory);
        await requireDirectory(resolved);
        const results: string[] = [];
        const skippedDirs = new Set<string>();
        const regex = globToRegExp(pattern);
        let visited = 0;
        let hitVisitLimit = false;

        async function walk(dir: string, depth: number): Promise<void> {
          if (depth <= 0 || results.length >= max_results || hitVisitLimit) return;

          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }

          for (const entry of entries) {
            if (results.length >= max_results) break;
            if (++visited > max_visited) {
              hitVisitLimit = true;
              break;
            }

            const fullPath = join(dir, entry.name);
            if (ctx.sandbox.isDenied(fullPath) || ctx.sandbox.isSensitive(fullPath)) continue;
            const isDir = entry.isDirectory();

            if (isDir && !include_ignored && DEFAULT_IGNORED_DIRS.has(entry.name)) {
              skippedDirs.add(entry.name);
              continue;
            }

            if (regex.test(entry.name)) {
              if (type === 'all' || (type === 'file' && !isDir) || (type === 'directory' && isDir)) {
                results.push(fullPath);
              }
            }

            if (isDir && !entry.name.startsWith('.')) {
              await walk(fullPath, depth - 1);
            }
          }
        }

        await walk(resolved, max_depth);

        const truncated = results.length >= max_results || hitVisitLimit;
        return jsonResponse({
          directory: resolved,
          pattern,
          count: results.length,
          truncated,
          ...(hitVisitLimit ? { truncatedReason: 'visit_limit', visitedEntries: max_visited } : {}),
          ...(skippedDirs.size ? { skippedIgnoredDirs: [...skippedDirs].sort() } : {}),
          // Always report forward slashes so results look the same on every platform
          matches: results.map((p) => relative(resolved, p).split(sep).join('/')),
        });
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── grep ────────────────────────────────────────────────
  server.tool(
    'grep',
    'Search for text or regex patterns in file contents within a directory (linear-time RE2 regex). Bounded by visit/file budgets and prunes heavy build/vendor dirs unless include_ignored=true.',
    {
      directory: z.string().describe('Absolute path of directory to search in'),
      pattern: z.string().describe('Text or regex pattern to search for in file contents'),
      is_regex: z.boolean().optional().default(false).describe('Treat pattern as regex'),
      case_sensitive: z.boolean().optional().default(true).describe('Case-sensitive search'),
      file_pattern: z.string().optional().describe('Only search files matching this name pattern (e.g. "*.ts")'),
      max_results: z.number().int().min(1).max(500).optional().default(100).describe('Maximum number of matching lines to return'),
      max_depth: z.number().int().min(1).max(20).optional().default(10).describe('Maximum recursion depth'),
      context_lines: z.number().int().min(0).max(5).optional().default(0).describe('Number of context lines before/after each match'),
      include_ignored: z
        .boolean()
        .optional()
        .default(false)
        .describe('Also search normally ignored build/vendor directories (node_modules, target, dist, build, etc.)'),
      max_visited_files: z
        .number()
        .int()
        .min(50)
        .max(50000)
        .optional()
        .default(DEFAULT_MAX_GREP_FILES)
        .describe('Safety cap on total files read before stopping (default 5000)'),
    },
    {
      title: 'Search File Contents (Grep)',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({
      directory,
      pattern,
      is_regex,
      case_sensitive,
      file_pattern,
      max_results,
      max_depth,
      context_lines,
      include_ignored,
      max_visited_files,
    }) => {
      try {
        const resolved = await resolveExistingPath(directory);
        await requireDirectory(resolved);

        const searchRe: SafeRegex | undefined = is_regex
          ? compileSafeRegex(pattern, case_sensitive ? '' : 'i')
          : undefined;
        const lowerNeedle = !is_regex && !case_sensitive ? pattern.toLowerCase() : '';
        const matchesLine = (line: string): boolean => {
          if (searchRe) {
            searchRe.lastIndex = 0;
            return searchRe.test(line);
          }
          return case_sensitive ? line.includes(pattern) : line.toLowerCase().includes(lowerNeedle);
        };

        const fileRegex = file_pattern ? globToRegExp(file_pattern) : null;

        interface Match {
          file: string;
          line: number;
          content: string;
          context_before?: string[];
          context_after?: string[];
        }

        const matches: Match[] = [];
        const skippedDirs = new Set<string>();
        let visitedEntries = 0;
        let visitedFiles = 0;
        let hitVisitLimit = false;
        const maxEntries = Math.max(DEFAULT_MAX_VISITED_ENTRIES, max_visited_files * 5);

        async function walk(dir: string, depth: number): Promise<void> {
          if (depth <= 0 || matches.length >= max_results || hitVisitLimit) return;

          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }

          for (const entry of entries) {
            if (matches.length >= max_results) break;
            if (++visitedEntries > maxEntries) {
              hitVisitLimit = true;
              break;
            }
            const fullPath = join(dir, entry.name);
            if (ctx.sandbox.isDenied(fullPath) || ctx.sandbox.isSensitive(fullPath)) continue;

            if (entry.isDirectory()) {
              if (!include_ignored && DEFAULT_IGNORED_DIRS.has(entry.name)) {
                skippedDirs.add(entry.name);
                continue;
              }
              if (!entry.name.startsWith('.')) {
                await walk(fullPath, depth - 1);
              }
            } else if (entry.isFile()) {
              if (fileRegex && !fileRegex.test(entry.name)) continue;
              if (++visitedFiles > max_visited_files) {
                hitVisitLimit = true;
                break;
              }

              try {
                const info = await stat(fullPath);
                if (info.size > MAX_READ_SIZE || info.size === 0) continue;

                const content = await readFile(fullPath, 'utf-8');
                const { lines } = splitText(content);

                for (let i = 0; i < lines.length && matches.length < max_results; i++) {
                  if (matchesLine(lines[i])) {
                    const match: Match = {
                      file: relative(resolved, fullPath).split(sep).join('/'),
                      line: i + 1,
                      content: lines[i],
                    };

                    if (context_lines > 0) {
                      match.context_before = lines.slice(Math.max(0, i - context_lines), i);
                      match.context_after = lines.slice(i + 1, Math.min(lines.length, i + 1 + context_lines));
                    }

                    matches.push(match);
                  }
                }
              } catch {
                // Skip binary/unreadable files
              }
            }
          }
        }

        try {
          await walk(resolved, max_depth);
        } finally {
          freeSafeRegex(searchRe);
        }

        const truncated = matches.length >= max_results || hitVisitLimit;
        return jsonResponse({
          directory: resolved,
          pattern,
          count: matches.length,
          truncated,
          ...(hitVisitLimit ? { truncatedReason: 'visit_limit', visitedFiles: Math.min(visitedFiles, max_visited_files) } : {}),
          ...(skippedDirs.size ? { skippedIgnoredDirs: [...skippedDirs].sort() } : {}),
          matches,
        });
      } catch (err) {
        return errorResponse(err);
      }
    }
  );
}
