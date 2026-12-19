import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { stat } from 'node:fs/promises';
import { errorResponse, textResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import { SHELL_KINDS } from '../platform/types.js';
import { runOptions, type ToolContext } from '../context.js';
import { createSecretRedactor, formatCommandOutput } from '../output-shaping.js';
import {
  assertArgsNotSensitive,
  assertWhitelistedCommand,
  buildShellWhitelist,
  buildWhitelistCommandSpec,
  parseWhitelistCommand,
} from '../shell-whitelist.js';

export function registerShellTools(server: McpServer, ctx: ToolContext): void {
  const { resolveExistingPath } = ctx.sandbox;

  // ─── run_command ─────────────────────────────────────────
  // Always registered with the same schema; when disabled it returns a DISABLED error.
  server.tool(
    'run_command',
    "Execute a shell command on the server host and return stdout/stderr. The default shell is bash on macOS/Linux/WSL and PowerShell on Windows (see get_platform_info); pick another with `shell`. Shells not available on the host fail with UNSUPPORTED_ON_PLATFORM or DEPENDENCY_MISSING. Commands run with the server process privileges and have a configurable timeout (default 30s). Returns a DISABLED error if the server was started with shell execution off.",
    {
      command: z.string().describe('Command line to execute in the selected shell'),
      cwd: z.string().optional().describe('Working directory (defaults to the home directory)'),
      timeout: z.number().int().min(1000).max(120000).optional().describe('Timeout in ms (default 30000, max 120000)'),
      shell: z
        .enum(SHELL_KINDS)
        .optional()
        .default('default')
        .describe("Shell to use: 'default' (bash on macOS/Linux/WSL, powershell on Windows), bash, sh, zsh, powershell, pwsh, cmd"),
    },
    {
      title: 'Run Command',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    async ({ command, cwd, timeout, shell }) => {
      try {
        if (!ctx.config.shellEnabled) {
          throw new ToolError(
            'DISABLED',
            'Shell command execution is disabled. Set MCP_ENABLE_SHELL=true (or pass --enable-shell) to enable.',
            { platform: ctx.adapter.kind }
          );
        }

        const workDir = cwd ? await resolveExistingPath(cwd) : ctx.adapter.info.homeDir;
        if (cwd && !(await stat(workDir)).isDirectory()) {
          throw new ToolError('INVALID_ARGUMENT', `cwd is not a directory: ${workDir}`);
        }

        const isWhitelist = ctx.config.shellMode === 'whitelist';
        let spec;
        if (isWhitelist) {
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
          spec = buildWhitelistCommandSpec(bin, args, (name) => ctx.adapter.findExecutable(name), workDir);
        } else {
          spec = ctx.adapter.buildShellCommand(command, shell, workDir);
        }

        const limits = runOptions(ctx, timeout);
        const result = await ctx.adapter.run(spec, { ...limits, cwd: workDir });
        const redactor =
          ctx.redactor ??
          createSecretRedactor({
            enabled: ctx.config.redactSecrets ?? true,
            explicitSecrets: [ctx.config.apiKey, ctx.config.urlApiKey],
          });
        const shapeEnabled = ctx.config.shapeOutput ?? true;
        const shapeOpts = {
          shapeEnabled,
          redactor,
          spillDir: ctx.config.spillDir,
        };
        const shapedOut = result.stdout ? formatCommandOutput(result.stdout, shapeOpts).text : '';
        const shapedErr = result.stderr ? formatCommandOutput(result.stderr, shapeOpts).text : '';

        const streams = (labelStdout: boolean) =>
          [
            shapedOut ? (labelStdout ? `\n--- stdout ---\n${shapedOut}` : shapedOut) : '',
            shapedErr ? `${shapedOut || labelStdout ? '\n' : ''}--- stderr ---\n${shapedErr}` : '',
          ].join('');

        if (result.truncated) {
          // Not a failure of the command itself: return what fits, clearly marked
          return textResponse(
            `${streams(false)}\n[output truncated: exceeded the ${limits.maxBuffer} byte limit (--max-output); the command was stopped]`
          );
        }

        if (result.exitCode === 0) {
          return textResponse(streams(false) || '(no output)');
        }

        const status = result.timedOut
          ? `Command timed out after ${limits.timeout}ms`
          : result.exitCode !== null
            ? `Command exited with code ${result.exitCode}`
            : `Command failed${result.signal ? ` (signal ${result.signal})` : ''}${result.error ? `: ${result.error}` : ''}`;
        return {
          content: [{ type: 'text' as const, text: `Error [COMMAND_FAILED]: ${status}${streams(true)}` }],
          structuredContent: {
            error: {
              code: 'COMMAND_FAILED',
              message: redactor.redact(status),
              platform: ctx.adapter.kind,
              exitCode: result.exitCode,
              signal: result.signal,
              timedOut: result.timedOut,
            },
          },
          isError: true,
        };
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );
}
