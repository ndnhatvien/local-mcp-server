import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readdir, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { errorResponse, jsonResponse, textResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import type { ToolContext } from '../context.js';

/** Require a directory (files → INVALID_ARGUMENT instead of an empty result or raw ENOTDIR). */
export async function requireDirectory(resolved: string): Promise<void> {
  if (!(await stat(resolved)).isDirectory()) {
    throw new ToolError('INVALID_ARGUMENT', `${resolved} is not a directory`);
  }
}

export function registerDirectoryTools(server: McpServer, ctx: ToolContext): void {
  const { resolveExistingPath, resolvePath } = ctx.sandbox;

  // ─── list_directory ──────────────────────────────────────
  server.tool(
    'list_directory',
    'List files and directories at a given path with details (name, type, size, modified date). Supports filtering by type.',
    {
      path: z.string().describe('Absolute path to the directory'),
      show_hidden: z
        .boolean()
        .optional()
        .default(false)
        .describe('Include hidden files (starting with .)'),
      filter_type: z
        .enum(['all', 'file', 'directory'])
        .optional()
        .default('all')
        .describe('Filter by entry type'),
    },
    {
      title: 'List Directory',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: dirPath, show_hidden, filter_type }) => {
      try {
        const resolved = await resolveExistingPath(dirPath);
        await requireDirectory(resolved);
        const entries = await readdir(resolved, { withFileTypes: true });

        const results = [];
        for (const entry of entries) {
          if (!show_hidden && entry.name.startsWith('.')) continue;
          const entryPath = join(resolved, entry.name);
          if (ctx.sandbox.isDenied(entryPath) || ctx.sandbox.isSensitive(entryPath)) continue;

          const isDir = entry.isDirectory();
          const isFile = entry.isFile();
          const isSymlink = entry.isSymbolicLink();

          if (filter_type === 'file' && !isFile) continue;
          if (filter_type === 'directory' && !isDir) continue;

          let size: number | undefined;
          let modified: string | undefined;
          try {
            const info = await stat(join(resolved, entry.name));
            size = info.size;
            modified = info.mtime.toISOString();
          } catch {
            // Permission denied or broken symlink
          }

          results.push({
            name: entry.name,
            type: isDir ? 'directory' : isSymlink ? 'symlink' : 'file',
            size,
            modified,
          });
        }

        results.sort((a, b) => {
          if (a.type === 'directory' && b.type !== 'directory') return -1;
          if (a.type !== 'directory' && b.type === 'directory') return 1;
          return a.name.localeCompare(b.name);
        });

        return jsonResponse({
          path: resolved,
          count: results.length,
          entries: results,
        });
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── create_directory ────────────────────────────────────
  server.tool(
    'create_directory',
    'Create a directory (and any missing parent directories). Like mkdir -p.',
    {
      path: z.string().describe('Absolute path of directory to create'),
    },
    {
      title: 'Create Directory',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: dirPath }) => {
      try {
        const resolved = await ctx.sandbox.resolveWritePath(dirPath);
        await mkdir(resolved, { recursive: true });
        return textResponse(`Directory created: ${resolved}`);
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── directory_tree ──────────────────────────────────────
  server.tool(
    'directory_tree',
    'Get a recursive tree view of a directory structure. Returns a nested JSON tree with file names, types, and sizes.',
    {
      path: z.string().describe('Absolute path to the root directory'),
      max_depth: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .default(3)
        .describe('Maximum recursion depth (1-10, default 3)'),
      show_hidden: z
        .boolean()
        .optional()
        .default(false)
        .describe('Include hidden files/directories'),
    },
    {
      title: 'Directory Tree',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: dirPath, max_depth, show_hidden }) => {
      try {
        const resolved = await resolveExistingPath(dirPath);
        await requireDirectory(resolved);

        interface TreeNode {
          name: string;
          type: 'file' | 'directory' | 'symlink';
          size?: number;
          children?: TreeNode[];
        }

        async function buildTree(
          currentPath: string,
          depth: number
        ): Promise<TreeNode[]> {
          if (depth <= 0) return [];

          let entries;
          try {
            entries = await readdir(currentPath, { withFileTypes: true });
          } catch {
            return [];
          }

          const nodes: TreeNode[] = [];
          for (const entry of entries) {
            if (!show_hidden && entry.name.startsWith('.')) continue;

            const fullPath = join(currentPath, entry.name);
            if (ctx.sandbox.isDenied(fullPath) || ctx.sandbox.isSensitive(fullPath)) continue;
            const node: TreeNode = {
              name: entry.name,
              type: entry.isDirectory()
                ? 'directory'
                : entry.isSymbolicLink()
                  ? 'symlink'
                  : 'file',
            };

            if (entry.isDirectory()) {
              node.children = await buildTree(fullPath, depth - 1);
            } else {
              try {
                const info = await stat(fullPath);
                node.size = info.size;
              } catch {
                // skip
              }
            }

            nodes.push(node);
          }

          nodes.sort((a, b) => {
            if (a.type === 'directory' && b.type !== 'directory') return -1;
            if (a.type !== 'directory' && b.type === 'directory') return 1;
            return a.name.localeCompare(b.name);
          });

          return nodes;
        }

        const tree = await buildTree(resolved, max_depth);
        return jsonResponse({ path: resolved, tree });
      } catch (err) {
        return errorResponse(err);
      }
    }
  );
}
