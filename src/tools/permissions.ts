import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readlink, lstat, mkdir } from 'node:fs/promises';
import { errorResponse, textResponse, jsonResponse } from '../safety.js';
import type { ToolContext } from '../context.js';

export function registerPermissionsTools(server: McpServer, ctx: ToolContext): void {
  const { resolveExistingPath, resolvePath, resolveWritePath, resolveLinkPath } = ctx.sandbox;

  // ─── chmod ───────────────────────────────────────────────
  server.tool(
    'chmod',
    'Change file or directory permissions using octal notation (e.g. "755", "644"). On Windows only the read-only attribute is affected (owner write bit); the response reports the effective mode.',
    {
      path: z.string().describe('Absolute path of file/directory'),
      mode: z.string().regex(/^[0-7]{3,4}$/).describe('Permission mode in octal (e.g. "755", "0644")'),
    },
    {
      title: 'Change Permissions (chmod)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: targetPath, mode }) => {
      try {
        const resolved = await resolveExistingPath(targetPath);
        ctx.sandbox.assertWritablePath(resolved);
        const result = await ctx.adapter.setPermissions(resolved, mode);
        return textResponse(
          `Permissions changed: ${resolved} → ${mode} (effective ${result.effectiveMode}, model ${result.model})` +
            (result.note ? `\nNote: ${result.note}` : '')
        );
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── create_symlink ──────────────────────────────────────
  server.tool(
    'create_symlink',
    'Create a symbolic link pointing to a target path. On Windows, directory links fall back to junctions and file links may require Developer Mode (PRIVILEGE_REQUIRED error otherwise).',
    {
      target: z.string().describe('Absolute path that the symlink should point to'),
      link_path: z.string().describe('Absolute path where the symlink will be created'),
    },
    {
      title: 'Create Symlink',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async ({ target, link_path }) => {
      try {
        const resolvedTarget = resolvePath(target);
        const resolvedLink = await resolveWritePath(link_path);
        // Like write_file/copy/move, missing parent directories are created
        await mkdir(ctx.adapter.path.dirname(resolvedLink), { recursive: true });
        const { type } = await ctx.adapter.createSymlink(resolvedTarget, resolvedLink);
        return textResponse(`Symlink created: ${resolvedLink} → ${resolvedTarget} (${type})`);
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── read_symlink ────────────────────────────────────────
  server.tool(
    'read_symlink',
    'Read the target path of a symbolic link.',
    {
      path: z.string().describe('Absolute path of the symbolic link'),
    },
    {
      title: 'Read Symlink',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: linkPath }) => {
      try {
        const resolved = await resolveLinkPath(linkPath);
        const info = await lstat(resolved);

        if (!info.isSymbolicLink()) {
          return errorResponse(`${resolved} is not a symbolic link`);
        }

        const target = await readlink(resolved);
        return jsonResponse({
          link: resolved,
          target,
          isAbsolute: ctx.adapter.path.isAbsolute(target),
        });
      } catch (err) {
        return errorResponse(err);
      }
    }
  );
}
