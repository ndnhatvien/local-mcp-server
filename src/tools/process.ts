import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { stat } from 'node:fs/promises';
import { errorResponse, jsonResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import { SHELL_KINDS, type CommandSpec } from '../platform/types.js';
import type { ToolContext } from '../context.js';
import { createSecretRedactor } from '../output-shaping.js';
import { createProcessManager, type ProcessReadResult } from '../process-manager.js';
import {
  assertArgsNotSensitive,
  assertWhitelistedCommand,
  buildShellWhitelist,
  buildWhitelistCommandSpec,
  parseWhitelistCommand,
} from '../shell-whitelist.js';

function assertShellEnabled(ctx: ToolContext): void {
  if (!ctx.config.shellEnabled) {
    throw new ToolError(
      'DISABLED',
      'Shell/process execution is disabled. Set MCP_ENABLE_SHELL=true (or pass --enable-shell) to enable.',
      { platform: ctx.adapter.kind }
    );
  }
}

function getProcessManager(ctx: ToolContext) {
  if (!ctx.processManager) {
    ctx.processManager = createProcessManager();
  }
  return ctx.processManager;
}

function redactReadResult<T extends ProcessReadResult>(ctx: ToolContext, res: T): T {
  const redactor =
    ctx.redactor ??
    createSecretRedactor({
      enabled: ctx.config.redactSecrets ?? true,
      explicitSecrets: [ctx.config.apiKey, ctx.config.urlApiKey],
    });
  return {
    ...res,
    output: redactor.redact(res.output),
  };
}

function buildProcessSpec(
  ctx: ToolContext,
  command: string,
  shell: (typeof SHELL_KINDS)[number],
  workDir: string
): CommandSpec {
  if (ctx.config.shellMode === 'whitelist') {
    if (shell !== 'default') {
      throw new ToolError(
        'INVALID_ARGUMENT',
        `Shell '${shell}' cannot be selected in whitelist mode; commands execute directly without a shell.`,
        { platform: ctx.adapter.kind }
      );
    }
    const whitelist =
      ctx.shellWhitelist ??
      buildShellWhitelist(ctx.adapter.kind, ctx.config.shellAllowEntries, ctx.config.shellAllowFile);
    const { bin, args } = parseWhitelistCommand(command);
    assertWhitelistedCommand(bin, args, whitelist);
    assertArgsNotSensitive(args, workDir, ctx.sandbox, ctx.adapter.path);
    return buildWhitelistCommandSpec(bin, args, (name) => ctx.adapter.findExecutable(name), workDir);
  }
  return ctx.adapter.buildShellCommand(command, shell, workDir);
}

export function registerProcessTools(server: McpServer, ctx: ToolContext): void {
  // ─── start_process ─────────────────────────────────────────
  server.tool(
    'start_process',
    'Start a background or interactive process (e.g. dev server, REPL, long-running build) and return a sessionId with initial output. Use interact_with_process to send stdin, read_process_output to stream/paginate output, and kill_process to terminate the process tree. Returns DISABLED if shell execution is off.',
    {
      command: z.string().describe('Command line to start'),
      cwd: z.string().optional().describe('Working directory (defaults to the first allowed root)'),
      shell: z
        .enum(SHELL_KINDS)
        .optional()
        .default('default')
        .describe("Shell to use: 'default', bash, sh, zsh, powershell, pwsh, cmd"),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(30000)
        .optional()
        .default(1000)
        .describe('Time in ms to wait for initial output or fast exit before returning (default 1000)'),
    },
    {
      title: 'Start Process',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    async ({ command, cwd, shell, waitMs }) => {
      try {
        assertShellEnabled(ctx);
        const workDir = cwd ? await ctx.sandbox.resolveExistingPath(cwd) : ctx.sandbox.roots[0];
        if (cwd && !(await stat(workDir)).isDirectory()) {
          throw new ToolError('INVALID_ARGUMENT', `cwd is not a directory: ${workDir}`);
        }
        const spec = buildProcessSpec(ctx, command, shell, workDir);
        const pm = getProcessManager(ctx);
        const res = await pm.start(spec, { command, shell, cwd: workDir }, waitMs);
        return jsonResponse(redactReadResult(ctx, res));
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );

  // ─── interact_with_process ─────────────────────────────────
  server.tool(
    'interact_with_process',
    'Send input to stdin of a running process started by start_process and return new output.',
    {
      sessionId: z.string().describe('Session ID returned by start_process (e.g. proc_1)'),
      input: z.string().describe('Text to write to stdin'),
      appendNewline: z.boolean().optional().default(true).describe('Append a trailing newline (default true)'),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(30000)
        .optional()
        .default(500)
        .describe('Time in ms to wait for response output (default 500)'),
      closeStdin: z.boolean().optional().default(false).describe('Close stdin (EOF) after writing input'),
    },
    {
      title: 'Interact with Process',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    async ({ sessionId, input, appendNewline, waitMs, closeStdin }) => {
      try {
        assertShellEnabled(ctx);
        const pm = getProcessManager(ctx);
        const res = await pm.interact(sessionId, input, { appendNewline, waitMs, closeStdin });
        return jsonResponse(redactReadResult(ctx, res));
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );

  // ─── read_process_output ───────────────────────────────────
  server.tool(
    'read_process_output',
    'Read output from a running or recently exited process session. Omit offset to read unread output since the last read, or pass offset/length for paginated inspection.',
    {
      sessionId: z.string().describe('Session ID returned by start_process'),
      offset: z.number().int().min(0).optional().describe('Character offset to read from (omit for unread output)'),
      length: z
        .number()
        .int()
        .min(1)
        .max(262144)
        .optional()
        .default(32768)
        .describe('Maximum characters to return (default 32768)'),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(30000)
        .optional()
        .default(0)
        .describe('Optional wait in ms if no new output is available yet (default 0)'),
    },
    {
      title: 'Read Process Output',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async ({ sessionId, offset, length, waitMs }) => {
      try {
        assertShellEnabled(ctx);
        const pm = getProcessManager(ctx);
        const res = await pm.readOutput(sessionId, { offset, length, waitMs });
        return jsonResponse(redactReadResult(ctx, res));
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );

  // ─── list_processes ────────────────────────────────────────
  server.tool(
    'list_processes',
    'List active and recently exited process sessions managed by this server.',
    {
      includeExited: z.boolean().optional().default(true).describe('Include exited/killed sessions (default true)'),
    },
    {
      title: 'List Processes',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ includeExited }) => {
      try {
        assertShellEnabled(ctx);
        const pm = getProcessManager(ctx);
        return jsonResponse({ processes: pm.list(includeExited) });
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );

  // ─── kill_process ──────────────────────────────────────────
  server.tool(
    'kill_process',
    'Terminate a running process session (and its entire process tree when force=true).',
    {
      sessionId: z.string().describe('Session ID returned by start_process'),
      force: z.boolean().optional().default(true).describe('Kill entire process tree forcefully (default true)'),
    },
    {
      title: 'Kill Process',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ sessionId, force }) => {
      try {
        assertShellEnabled(ctx);
        const pm = getProcessManager(ctx);
        const summary = await pm.kill(sessionId, force);
        return jsonResponse(summary);
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );
}
