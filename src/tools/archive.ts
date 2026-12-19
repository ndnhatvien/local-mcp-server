import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { stat } from 'node:fs/promises';
import { errorResponse, textResponse, jsonResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import { formatBytes } from '../platform/base.js';
import type { ArchiveFormat } from '../platform/types.js';
import { runOptions, type ToolContext } from '../context.js';

/** Infer archive format from a file name. */
export function archiveFormatOf(file: string): ArchiveFormat | undefined {
  const lower = file.toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  return undefined;
}

function requireFormat(file: string): ArchiveFormat {
  const format = archiveFormatOf(file);
  if (!format) {
    throw new ToolError('INVALID_ARGUMENT', 'Unsupported archive format. Supported: .zip, .tar.gz, .tgz');
  }
  return format;
}

/** An entry that would land outside the extraction directory (zip-slip). */
export function isUnsafeArchiveEntry(entry: string): boolean {
  const name = entry.replace(/\\/g, '/');
  return name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..');
}

export function registerArchiveTools(server: McpServer, ctx: ToolContext): void {
  const { resolveExistingPath, resolveWritePath } = ctx.sandbox;

  // ─── create_archive ──────────────────────────────────────
  server.tool(
    'create_archive',
    'Create a zip or tar.gz archive from a file or directory. An existing output file is replaced.',
    {
      source: z.string().describe('Absolute path of file/directory to archive'),
      output: z.string().describe('Absolute path for the output archive file (e.g. /tmp/backup.zip)'),
      format: z.enum(['zip', 'tar.gz']).optional().default('zip').describe('Archive format'),
    },
    {
      title: 'Create Archive',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ source, output, format }) => {
      try {
        const resolvedSource = await resolveExistingPath(source);
        // Archivers may follow links: never pack content from outside the roots
        await ctx.sandbox.assertTreeWithinRoots(resolvedSource);
        const resolvedOutput = await resolveWritePath(output);

        const { backend } = await ctx.adapter.createArchive(
          { source: resolvedSource, output: resolvedOutput, format },
          runOptions(ctx)
        );

        const outputInfo = await stat(resolvedOutput);
        return textResponse(
          `Archive created: ${resolvedOutput} (${formatBytes(outputInfo.size)}, ${format} via ${backend})`
        );
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── extract_archive ─────────────────────────────────────
  server.tool(
    'extract_archive',
    'Extract a zip or tar.gz archive to a destination directory.',
    {
      archive: z.string().describe('Absolute path of the archive file'),
      destination: z.string().describe('Absolute path of directory to extract into'),
    },
    {
      title: 'Extract Archive',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ archive, destination }) => {
      try {
        const resolvedArchive = await resolveExistingPath(archive);
        const resolvedDest = await resolveWritePath(destination);
        const format = requireFormat(resolvedArchive);

        // Same zip-slip policy on every backend: refuse entries escaping the destination
        const entries = await ctx.adapter.archiveEntryNames({ archive: resolvedArchive, format }, runOptions(ctx));
        const unsafe = entries.filter(isUnsafeArchiveEntry);
        if (unsafe.length) {
          throw new ToolError(
            'ACCESS_DENIED',
            `Archive has entries that would be written outside the destination: ${unsafe.slice(0, 5).join(', ')}`,
            { entries: unsafe.slice(0, 20) }
          );
        }

        const { backend } = await ctx.adapter.extractArchive(
          { archive: resolvedArchive, destination: resolvedDest, format },
          runOptions(ctx)
        );

        return textResponse(`Archive extracted to: ${resolvedDest} (via ${backend})`);
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── list_archive ────────────────────────────────────────
  server.tool(
    'list_archive',
    'List the contents of a zip or tar.gz archive without extracting it. Returns JSON with the entry paths (forward slashes).',
    {
      archive: z.string().describe('Absolute path of the archive file'),
    },
    {
      title: 'List Archive',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ archive }) => {
      try {
        const resolvedArchive = await resolveExistingPath(archive);
        const format = requireFormat(resolvedArchive);

        const { backend, entries } = await ctx.adapter.listArchive(
          { archive: resolvedArchive, format },
          runOptions(ctx)
        );

        return jsonResponse({
          archive: resolvedArchive,
          format,
          backend,
          count: entries.length,
          entries,
        });
      } catch (err) {
        return errorResponse(err);
      }
    }
  );
}
