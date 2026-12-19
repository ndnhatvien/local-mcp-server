import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readFile, stat, lstat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { errorResponse, textResponse, jsonResponse, MAX_READ_SIZE } from '../safety.js';
import { formatBytes } from '../platform/base.js';
import { ToolError, toToolError } from '../errors.js';
import { forEachLine, numbered, splitText } from '../text.js';
import { IMAGE_MIME_TYPES, MAX_IMAGE_SIZE, detectImageMime } from '../image.js';
import type { ToolContext } from '../context.js';

/** Stop streaming early on files larger than 1 MB once the requested lines are collected. */
export const EARLY_STOP_FILE_SIZE = 1024 * 1024;

/** Require a regular file (directories → INVALID_ARGUMENT instead of a raw EISDIR). */
async function statFile(resolved: string) {
  const info = await stat(resolved);
  if (info.isDirectory()) throw new ToolError('INVALID_ARGUMENT', `${resolved} is a directory, not a file`);
  return info;
}

export function registerFileReadTools(server: McpServer, ctx: ToolContext): void {
  const { resolveExistingPath } = ctx.sandbox;

  // ─── read_file ───────────────────────────────────────────
  server.tool(
    'read_file',
    'Read the text content of a file. Supports reading the entire file or a specific line range. For large files, use line_start/line_end to read a portion.',
    {
      path: z.string().describe('Absolute file path to read'),
      line_start: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Start line number (1-indexed, inclusive)'),
      line_end: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('End line number (1-indexed, inclusive)'),
      encoding: z
        .enum(['utf-8', 'ascii', 'base64', 'hex', 'latin1'])
        .optional()
        .default('utf-8')
        .describe('File encoding'),
    },
    {
      title: 'Read File',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: filePath, line_start, line_end, encoding }) => {
      try {
        const resolved = await resolveExistingPath(filePath);
        const info = await statFile(resolved);
        const ranged = line_start !== undefined || line_end !== undefined;
        if (ranged && line_start !== undefined && line_end !== undefined && line_start > line_end) {
          throw new ToolError('INVALID_ARGUMENT', `line_start (${line_start}) must be <= line_end (${line_end})`);
        }

        if (ranged && encoding === 'utf-8') {
          // Streamed, so line ranges also work on files above the size limit;
          // stop early on large files instead of scanning multi-GB files to EOF.
          const start = line_start ?? 1;
          const end = line_end ?? Infinity;
          const allowEarlyStop = info.size > EARLY_STOP_FILE_SIZE && Number.isFinite(end);
          const selected: string[] = [];
          const { linesRead, stoppedEarly } = await forEachLine(resolved, (line, i) => {
            const lineNum = i + 1;
            if (lineNum >= start && lineNum <= end) selected.push(line);
            if (allowEarlyStop && lineNum >= end) return false;
          });
          if (stoppedEarly) {
            const actualEnd = start + selected.length - 1;
            return textResponse(
              `Lines ${start}-${Math.max(start, actualEnd)} (stopped early; file is ${formatBytes(info.size)}):\n` +
                numbered(selected, start)
            );
          }
          return textResponse(`Lines ${start}-${Math.min(end, linesRead)} of ${linesRead}:\n` + numbered(selected, start));
        }

        if (info.size > MAX_READ_SIZE) {
          throw new ToolError(
            'INVALID_ARGUMENT',
            `File is too large (${(info.size / 1024 / 1024).toFixed(1)}MB). Max: ${MAX_READ_SIZE / 1024 / 1024}MB. Use line_start/line_end to read a portion.`,
            { size: info.size, maxSize: MAX_READ_SIZE }
          );
        }

        const content = await readFile(resolved, encoding as BufferEncoding);

        if (ranged) {
          const { lines } = splitText(content);
          const start = line_start ?? 1;
          const end = Math.min(line_end ?? lines.length, lines.length);
          return textResponse(`Lines ${start}-${end} of ${lines.length}:\n` + numbered(lines.slice(start - 1, end), start));
        }

        return textResponse(content);
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── file_info ───────────────────────────────────────────
  server.tool(
    'read_image',
    'Read a PNG, JPEG, GIF or WebP file (max 5 MB) and return an image the model can see. The format is detected from the file contents.',
    { path: z.string().describe('Absolute path of the image file') },
    { title: 'Read Image', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ path: filePath }) => {
      try {
        const resolved = await resolveExistingPath(filePath);
        const info = await statFile(resolved);
        if (info.size > MAX_IMAGE_SIZE) {
          throw new ToolError('INVALID_ARGUMENT', `Image is too large (${formatBytes(info.size)}). Max: ${formatBytes(MAX_IMAGE_SIZE)}.`, {
            size: info.size,
            maxSize: MAX_IMAGE_SIZE,
          });
        }
        const data = await readFile(resolved);
        if (data.length > MAX_IMAGE_SIZE) {
          throw new ToolError('INVALID_ARGUMENT', `Image is too large (${formatBytes(data.length)}). Max: ${formatBytes(MAX_IMAGE_SIZE)}.`);
        }
        const mimeType = detectImageMime(data);
        if (!mimeType) {
          throw new ToolError('INVALID_ARGUMENT', `${resolved} is not a supported image (supported: ${IMAGE_MIME_TYPES.join(', ')}).`);
        }
        return {
          content: [
            { type: 'text' as const, text: `${ctx.adapter.path.basename(resolved)} (${mimeType}, ${formatBytes(data.length)})` },
            { type: 'image' as const, data: data.toString('base64'), mimeType },
          ],
        };
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  server.tool(
    'file_info',
    'Get detailed metadata about a file or directory: size, permissions, type, timestamps, MIME type, and line count.',
    {
      path: z.string().describe('Absolute path to inspect'),
    },
    {
      title: 'File Info',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: targetPath }) => {
      try {
        const resolved = await resolveExistingPath(targetPath);
        const info = await lstat(resolved).then((l) => (l.isSymbolicLink() ? stat(resolved) : l));

        const result: Record<string, unknown> = {
          path: resolved,
          name: basename(resolved),
          type: info.isDirectory()
            ? 'directory'
            : info.isSymbolicLink()
              ? 'symlink'
              : info.isFile()
                ? 'file'
                : 'other',
          size: info.size,
          sizeHuman: formatBytes(info.size),
          permissions: {
            octal: '0' + (info.mode & 0o777).toString(8),
            readable: info.mode & 0o444 ? true : false,
            writable: info.mode & 0o222 ? true : false,
            executable: info.mode & 0o111 ? true : false,
            model: ctx.adapter.permissionModel,
          },
          created: info.birthtime.toISOString(),
          modified: info.mtime.toISOString(),
          accessed: info.atime.toISOString(),
          changed: info.ctime.toISOString(),
          uid: info.uid,
          gid: info.gid,
          inode: info.ino,
        };

        if (info.isFile()) {
          result.extension = extname(resolved);
          // Try to count lines for text files
          if (info.size < MAX_READ_SIZE && info.size > 0) {
            try {
              const content = await readFile(resolved, 'utf-8');
              result.lineCount = splitText(content).lines.length;
            } catch {
              // Binary file or encoding issue
            }
          }
        }

        return jsonResponse(result);
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── read_multiple_files ─────────────────────────────────
  server.tool(
    'read_multiple_files',
    'Read the content of multiple files at once. Returns a map of file path to content (or error).',
    {
      paths: z
        .array(z.string())
        .min(1)
        .max(20)
        .describe('Array of absolute file paths to read (max 20)'),
    },
    {
      title: 'Read Multiple Files',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ paths }) => {
      try {
        const results: Record<string, { content?: string; error?: string; code?: string }> = {};

        for (const filePath of paths) {
          try {
            const resolved = await resolveExistingPath(filePath);
            const info = await statFile(resolved);
            if (info.size > MAX_READ_SIZE) {
              throw new ToolError('INVALID_ARGUMENT', `File too large: ${formatBytes(info.size)}`);
            }
            const content = await readFile(resolved, 'utf-8');
            results[filePath] = { content };
          } catch (err) {
            const toolError = toToolError(err);
            results[filePath] = { error: toolError.message, code: toolError.code };
          }
        }

        return jsonResponse(results);
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── head_file ───────────────────────────────────────────
  server.tool(
    'head_file',
    'Read the first N lines of a file (like the `head` command).',
    {
      path: z.string().describe('Absolute file path'),
      lines: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .default(20)
        .describe('Number of lines to read from the beginning (default 20)'),
    },
    {
      title: 'Head File',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: filePath, lines }) => {
      try {
        const resolved = await resolveExistingPath(filePath);
        const info = await statFile(resolved);
        const allowEarlyStop = info.size > EARLY_STOP_FILE_SIZE;
        const selected: string[] = [];
        const { linesRead, stoppedEarly } = await forEachLine(resolved, (line, i) => {
          if (i < lines) selected.push(line);
          if (allowEarlyStop && i + 1 >= lines) return false;
        });
        if (stoppedEarly) {
          return textResponse(
            `First ${selected.length} lines (stopped early; file is ${formatBytes(info.size)}):\n` +
              numbered(selected, 1)
          );
        }
        return textResponse(`First ${selected.length} of ${linesRead} lines:\n` + numbered(selected, 1));
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── tail_file ───────────────────────────────────────────
  server.tool(
    'tail_file',
    'Read the last N lines of a file (like the `tail` command).',
    {
      path: z.string().describe('Absolute file path'),
      lines: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .default(20)
        .describe('Number of lines to read from the end (default 20)'),
    },
    {
      title: 'Tail File',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: filePath, lines }) => {
      try {
        const resolved = await resolveExistingPath(filePath);
        await statFile(resolved);
        const ring: string[] = [];
        const { linesRead } = await forEachLine(resolved, (line) => {
          ring.push(line);
          if (ring.length > lines) ring.shift();
        });
        return textResponse(`Last ${ring.length} of ${linesRead} lines:\n` + numbered(ring, linesRead - ring.length + 1));
      } catch (err) {
        return errorResponse(err);
      }
    }
  );
}
