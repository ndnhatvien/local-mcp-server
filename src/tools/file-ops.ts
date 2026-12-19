import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { cp, rename, rm, rmdir, lstat, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { errorResponse, textResponse, jsonResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import type { ToolContext } from '../context.js';

export function registerFileOpsTools(server: McpServer, ctx: ToolContext): void {
  const { resolveExistingPath, resolveLinkPath, resolveWritePath, isRoot } = ctx.sandbox;

  /** Refuse operations that would remove or relocate an allowed root itself. */
  function protectRoot(resolved: string, action: string): void {
    if (isRoot(resolved)) {
      throw new ToolError('ACCESS_DENIED', `Refusing to ${action} an allowed root: ${resolved}`, {
        allowedRoots: ctx.sandbox.roots,
      });
    }
  }

  /**
   * Source of delete/move: a symlink is operated on itself (never its target);
   * anything else must resolve inside the roots.
   */
  async function resolveSource(input: string): Promise<{ path: string; isLink: boolean }> {
    const leaf = await resolveLinkPath(input);
    const info = await lstat(leaf);
    if (info.isSymbolicLink()) return { path: leaf, isLink: true };
    return { path: await resolveExistingPath(input), isLink: false };
  }

  // ─── copy ────────────────────────────────────────────────
  server.tool(
    'copy',
    'Copy a file or directory to a new location. Directories are copied recursively.',
    {
      source: z.string().describe('Absolute path of source file/directory'),
      destination: z.string().describe('Absolute path of destination'),
      overwrite: z
        .boolean()
        .optional()
        .default(false)
        .describe('Overwrite destination if it already exists'),
    },
    {
      title: 'Copy Path',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ source, destination, overwrite }) => {
      try {
        const src = await resolveExistingPath(source);
        const dest = await resolveWritePath(destination);

        // Ensure parent directory exists
        await mkdir(dirname(dest), { recursive: true });

        await cp(src, dest, {
          recursive: true,
          force: overwrite,
          errorOnExist: !overwrite,
        });

        return textResponse(`Copied: ${src} → ${dest}`);
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── move ────────────────────────────────────────────────
  server.tool(
    'move',
    'Move or rename a file or directory.',
    {
      source: z.string().describe('Absolute path of source'),
      destination: z.string().describe('Absolute path of destination'),
    },
    {
      title: 'Move Path',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    async ({ source, destination }) => {
      try {
        const { path: src } = await resolveSource(source);
        protectRoot(src, 'move');
        ctx.sandbox.assertWritablePath(src);
        const dest = await resolveWritePath(destination);

        // Ensure parent directory exists
        await mkdir(dirname(dest), { recursive: true });

        try {
          await rename(src, dest);
        } catch (err: any) {
          // Cross-device moves (other drive on Windows, /mnt/c ↔ ext4 on WSL) need copy + delete
          if (err?.code !== 'EXDEV') throw err;
          await cp(src, dest, { recursive: true, errorOnExist: true, force: false });
          await rm(src, { recursive: true, force: false });
        }
        return textResponse(`Moved: ${src} → ${dest}`);
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── delete ──────────────────────────────────────────────
  server.tool(
    'delete',
    'Delete a file or directory. Directories are deleted recursively. This operation is IRREVERSIBLE.',
    {
      path: z.string().describe('Absolute path of file/directory to delete'),
      recursive: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Required for deleting non-empty directories. Set to true to confirm recursive deletion.'
        ),
    },
    {
      title: 'Delete Path',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    async ({ path: targetPath, recursive }) => {
      try {
        const { path: resolved, isLink } = await resolveSource(targetPath);
        protectRoot(resolved, 'delete');
        ctx.sandbox.assertWritablePath(resolved);
        const info = await lstat(resolved);

        if (isLink || !info.isDirectory()) {
          // Removes the link itself for symlinks/junctions, never the target
          await rm(resolved, { force: false });
        } else if (recursive) {
          await rm(resolved, { recursive: true, force: false });
        } else {
          try {
            await rmdir(resolved);
          } catch (err: any) {
            if (err?.code === 'ENOTEMPTY' || err?.code === 'EEXIST') {
              throw new ToolError(
                'INVALID_ARGUMENT',
                'Cannot delete non-empty directory without recursive=true. This is a safety check.'
              );
            }
            throw err;
          }
        }
        return textResponse(
          `Deleted: ${resolved} (${isLink ? 'symlink' : info.isDirectory() ? 'directory' : 'file'})`
        );
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── exists ──────────────────────────────────────────────
  server.tool(
    'exists',
    'Check if a file or directory exists and return its type.',
    {
      path: z.string().describe('Absolute path to check'),
    },
    {
      title: 'Path Exists',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: targetPath }) => {
      try {
        const resolved = await resolveLinkPath(targetPath).catch((err) => {
          // A missing parent directory just means the path does not exist
          if (err?.code === 'ENOENT') return ctx.sandbox.resolvePath(targetPath);
          throw err;
        });

        let info;
        try {
          info = await lstat(resolved);
        } catch {
          return jsonResponse({
            path: resolved,
            exists: false,
          });
        }

        return jsonResponse({
          path: resolved,
          exists: true,
          type: info.isDirectory()
            ? 'directory'
            : info.isSymbolicLink()
              ? 'symlink'
              : 'file',
          size: info.size,
        });
      } catch (err) {
        return errorResponse(err);
      }
    }
  );
}
