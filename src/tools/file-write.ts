import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../fs-atomic.js';
import { replaceWithRE2 } from '../regex.js';
import { assertNoRedactedClobber } from '../output-shaping.js';
import { errorResponse, textResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import { joinText, splitText } from '../text.js';
import type { ToolContext } from '../context.js';
import { registerApplyPatchTool } from './apply-patch.js';

/** Lines of inserted / replacement content ("" = no lines, a trailing newline adds none). */
function contentLines(content: string): string[] {
  return splitText(content).lines;
}

export function registerFileWriteTools(server: McpServer, ctx: ToolContext): void {
  const { resolveWritePath, resolveExistingPath } = ctx.sandbox;

  // ─── write_file ──────────────────────────────────────────
  server.tool(
    'write_file',
    'Create a new file or overwrite an existing file with the given content. Parent directories are created automatically.',
    {
      path: z.string().describe('Absolute file path to write'),
      content: z.string().describe('Content to write to the file'),
      create_parents: z
        .boolean()
        .optional()
        .default(true)
        .describe('Create parent directories if they do not exist'),
    },
    {
      title: 'Write File',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: filePath, content, create_parents }) => {
      try {
        const resolved = await resolveWritePath(filePath);
        if (ctx.redactor?.enabled) {
          try {
            const existing = await readFile(resolved, 'utf-8');
            assertNoRedactedClobber(existing, content, ctx.redactor);
          } catch (readErr: any) {
            if (readErr?.name === 'ToolError') throw readErr;
          }
        }
        if (create_parents) {
          await mkdir(dirname(resolved), { recursive: true });
        }
        await writeFileAtomic(resolved, content);
        return textResponse(
          `File written: ${resolved} (${Buffer.byteLength(content, 'utf-8')} bytes)`
        );
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── append_to_file ──────────────────────────────────────
  server.tool(
    'append_to_file',
    'Append content to the end of an existing file, or create a new file if it does not exist.',
    {
      path: z.string().describe('Absolute file path'),
      content: z.string().describe('Content to append'),
    },
    {
      title: 'Append to File',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async ({ path: filePath, content }) => {
      try {
        const resolved = await resolveWritePath(filePath);
        await mkdir(dirname(resolved), { recursive: true });
        await appendFile(resolved, content, 'utf-8');
        return textResponse(
          `Content appended to: ${resolved} (${Buffer.byteLength(content, 'utf-8')} bytes added)`
        );
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── patch_file ──────────────────────────────────────────
  server.tool(
    'patch_file',
    'Find and replace text in a file. Supports plain text or regex matching. Can replace all occurrences or just the first one.',
    {
      path: z.string().describe('Absolute file path to patch'),
      search: z.string().describe('Text or regex pattern to find'),
      replace: z.string().describe('Replacement text'),
      is_regex: z
        .boolean()
        .optional()
        .default(false)
        .describe('Treat search as a regex pattern'),
      replace_all: z
        .boolean()
        .optional()
        .default(true)
        .describe('Replace all occurrences (default true)'),
    },
    {
      title: 'Patch File',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    async ({ path: filePath, search, replace, is_regex, replace_all }) => {
      try {
        const resolved = await resolveExistingPath(filePath);
        ctx.sandbox.assertWritablePath(resolved);
        if (search === '') throw new ToolError('INVALID_ARGUMENT', 'search must not be empty');
        const content = await readFile(resolved, 'utf-8');

        let newContent: string;
        let count: number;
        if (is_regex) {
          ({ content: newContent, count } = replaceWithRE2(content, search, replace, replace_all));
        } else {
          // Plain text is literal (no $& / $1 replacement patterns). Multi-line
          // LF search text also matches CRLF files; the replacement then uses CRLF.
          let needle = search;
          let replacement = replace;
          if (!content.includes(needle) && needle.includes('\n') && content.includes('\r\n')) {
            needle = needle.replace(/\r?\n/g, '\r\n');
            replacement = replacement.replace(/\r?\n/g, '\r\n');
          }
          const parts = content.split(needle);
          count = replace_all ? parts.length - 1 : Math.min(parts.length - 1, 1);
          newContent = replace_all
            ? parts.join(replacement)
            : count
              ? parts[0] + replacement + parts.slice(1).join(needle)
              : content;
        }

        if (!count || newContent === content) {
          return textResponse(`No changes made: search pattern not found in ${resolved}`);
        }
        assertNoRedactedClobber(content, newContent, ctx.redactor);
        await writeFileAtomic(resolved, newContent);
        return textResponse(`Patched ${resolved}: replaced ${count} occurrence(s) of "${search}"`);
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── insert_lines ────────────────────────────────────────
  server.tool(
    'insert_lines',
    'Insert content at a specific line number in a file. Existing content is shifted down.',
    {
      path: z.string().describe('Absolute file path'),
      line_number: z
        .number()
        .int()
        .min(1)
        .describe('Line number to insert at (1-indexed). Content at this line and below is shifted down.'),
      content: z.string().describe('Content to insert'),
    },
    {
      title: 'Insert Lines',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async ({ path: filePath, line_number, content: insertContent }) => {
      try {
        const resolved = await resolveExistingPath(filePath);
        ctx.sandbox.assertWritablePath(resolved);
        const raw = await readFile(resolved, 'utf-8');
        const text = splitText(raw);
        const insertLines = insertContent === '' ? [''] : contentLines(insertContent);
        const insertAt = Math.min(line_number - 1, text.lines.length);
        // Appending to a file that ends with a newline keeps it newline-terminated
        if (insertAt === text.lines.length && text.lines.length === 0) text.trailingEol = /\r?\n$/.test(insertContent);
        text.lines.splice(insertAt, 0, ...insertLines);

        const nextContent = joinText(text);
        assertNoRedactedClobber(raw, nextContent, ctx.redactor);
        await writeFileAtomic(resolved, nextContent);
        return textResponse(
          `Inserted ${insertLines.length} line(s) at line ${insertAt + 1} in ${resolved}`
        );
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── replace_lines ───────────────────────────────────────
  server.tool(
    'replace_lines',
    'Replace a range of lines in a file with new content.',
    {
      path: z.string().describe('Absolute file path'),
      start_line: z
        .number()
        .int()
        .min(1)
        .describe('First line to replace (1-indexed, inclusive)'),
      end_line: z
        .number()
        .int()
        .min(1)
        .describe('Last line to replace (1-indexed, inclusive)'),
      content: z.string().describe('Replacement content'),
    },
    {
      title: 'Replace Lines',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    async ({ path: filePath, start_line, end_line, content: newContent }) => {
      try {
        const resolved = await resolveExistingPath(filePath);
        ctx.sandbox.assertWritablePath(resolved);
        if (start_line > end_line) {
          throw new ToolError('INVALID_ARGUMENT', `start_line (${start_line}) must be <= end_line (${end_line})`);
        }
        const raw = await readFile(resolved, 'utf-8');
        const text = splitText(raw);
        if (start_line > text.lines.length) {
          throw new ToolError(
            'INVALID_ARGUMENT',
            `start_line ${start_line} is past the end of the file (${text.lines.length} lines); use insert_lines or append_to_file to add lines`
          );
        }

        const replacementLines = contentLines(newContent);
        const start = start_line - 1;
        const end = Math.min(text.lines.length, end_line);
        const removedCount = end - start;

        text.lines.splice(start, removedCount, ...replacementLines);
        const updated = joinText(text);
        assertNoRedactedClobber(raw, updated, ctx.redactor);
        await writeFileAtomic(resolved, updated);

        return textResponse(
          `Replaced lines ${start + 1}-${end} (${removedCount} lines) with ${replacementLines.length} line(s) in ${resolved}`
        );
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  // ─── apply_patch ─────────────────────────────────────────
  registerApplyPatchTool(server, ctx);
}
