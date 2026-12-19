import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ToolContext } from './context.js';
import { buildPlatformInfoPayload } from './tools/platform.js';

export const PLATFORM_INFO_RESOURCE_URI = 'local://platform-info';

/**
 * Register MCP resources and prompts that complement the filesystem/system tools.
 */
export function registerResourcesAndPrompts(server: McpServer, ctx: ToolContext): void {
  // ─── Resource: local://platform-info ───────────────────────
  server.registerResource(
    'platform_info',
    PLATFORM_INFO_RESOURCE_URI,
    {
      title: 'Platform & Server Info',
      description:
        'JSON snapshot of host OS/platform, path conventions, available shells/archivers, allowed roots, and server security settings.',
      mimeType: 'application/json',
    },
    async () => ({
      contents: [
        {
          uri: PLATFORM_INFO_RESOURCE_URI,
          mimeType: 'application/json',
          text: JSON.stringify(buildPlatformInfoPayload(ctx), null, 2),
        },
      ],
    })
  );

  // ─── Prompt: inspect_workspace ─────────────────────────────
  server.registerPrompt(
    'inspect_workspace',
    {
      title: 'Inspect Workspace',
      description: 'Survey a local directory safely using read-only tools before planning edits or commands.',
      argsSchema: {
        path: z.string().optional().describe('Target directory to inspect (defaults to the first allowed root)'),
      },
    },
    async ({ path }) => {
      const target = path?.trim() || ctx.sandbox.roots[0];
      return {
        description: `Read-only workspace inspection for ${target}`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Inspect the local workspace at "${target}" using read-only tools only:`,
                '1. Check host conventions with get_platform_info (or read local://platform-info).',
                `2. Map the top-level layout with directory_tree (path: "${target}", max_depth: 2).`,
                '3. Read key project manifest/README files (e.g. package.json, pyproject.toml, Cargo.toml, README.md) using read_file.',
                '4. Summarize the tech stack, directory structure, test/build commands, and any notable constraints without modifying any files.',
              ].join('\n'),
            },
          },
        ],
      };
    }
  );

  // ─── Prompt: safe_edit_workflow ────────────────────────────
  server.registerPrompt(
    'safe_edit_workflow',
    {
      title: 'Safe Edit Workflow',
      description: 'Guide for making minimal, verified edits to local files with read-before-write discipline.',
      argsSchema: {
        goal: z.string().describe('What change needs to be made'),
        path: z.string().optional().describe('Primary file or directory path for the change'),
      },
    },
    async ({ goal, path }) => {
      const targetLine = path?.trim() ? `Focus path: "${path.trim()}".` : `Allowed roots: ${ctx.sandbox.roots.join(', ')}.`;
      const modeNote = ctx.config.readOnly
        ? 'Note: this server is currently in READ-ONLY mode; propose exact edits without attempting writes.'
        : 'Prefer targeted edits (patch_file or replace_lines) over full-file rewrites, and verify changes afterwards.';
      return {
        description: `Safe edit workflow: ${goal}`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Goal: ${goal}`,
                targetLine,
                modeNote,
                '',
                'Follow this sequence:',
                '1. Locate relevant files with find_files / grep and inspect full surrounding context with read_file.',
                '2. Plan the minimal change and explain any edge cases or cross-file impact.',
                ctx.config.readOnly
                  ? '3. Present the exact proposed patch clearly (writes are disabled in read-only mode).'
                  : '3. Apply the edit cleanly using patch_file / replace_lines / write_file.',
                ctx.config.readOnly
                  ? '4. List verification steps the user can run locally.'
                  : ctx.config.shellEnabled
                    ? '4. Verify by re-reading modified sections and running relevant typecheck/tests via run_command.'
                    : '4. Verify by re-reading modified sections (shell execution is disabled on this server).',
              ].join('\n'),
            },
          },
        ],
      };
    }
  );
}
