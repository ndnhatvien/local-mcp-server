import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createToolContext, type ToolContext, type ToolContextOptions } from './context.js';
import { SERVER_NAME, SERVER_VERSION } from './version.js';
import { registerDirectoryTools } from './tools/directory.js';
import { registerFileReadTools } from './tools/file-read.js';
import { registerFileWriteTools } from './tools/file-write.js';
import { registerFileOpsTools } from './tools/file-ops.js';
import { registerSearchTools } from './tools/search.js';
import { registerPermissionsTools } from './tools/permissions.js';
import { registerArchiveTools } from './tools/archive.js';
import { registerSystemTools } from './tools/system.js';
import { registerShellTools } from './tools/shell.js';
import { registerProcessTools } from './tools/process.js';
import { registerPlatformTools } from './tools/platform.js';
import { registerGitTools } from './tools/git.js';
import { registerNetworkTools } from './tools/network.js';
import { registerSqliteTools } from './tools/sqlite.js';
import { registerResourcesAndPrompts } from './primitives.js';
import { log } from './logger.js';
import type { ToolGroup } from './config.js';

export interface CompiledToolPattern {
  raw: string;
  regex: RegExp;
  matched: boolean;
}

/**
 * Compile `--disable-tools` entries into anchored case-sensitive matchers.
 * Supports exact names (`delete`) and `*` wildcards (`write_*`, `*_process`, `file_*`).
 */
export function compileToolFilter(patterns: string[]): CompiledToolPattern[] {
  return patterns
    .map((p) => p.trim())
    .filter(Boolean)
    .map((raw) => {
      const escaped = raw.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      return { raw, regex: new RegExp(`^${escaped}$`), matched: false };
    });
}

export function matchesToolFilter(toolName: string, compiled: CompiledToolPattern[]): boolean {
  let matched = false;
  for (const entry of compiled) {
    if (entry.regex.test(toolName)) {
      entry.matched = true;
      matched = true;
    }
  }
  return matched;
}

/** Server instructions sent in the initialize result, describing the host. */
export function buildInstructions(ctx: ToolContext): string {
  const { info } = ctx.adapter;
  const pathHints: Record<string, string> = {
    macos: 'POSIX paths (/Users/...). "~" expands to the home directory.',
    linux: 'POSIX paths (/home/...). "~" expands to the home directory.',
    wsl: `POSIX paths; Windows paths like C:\\Users\\me are accepted and mapped to ${info.wsl?.mountRoot ?? '/mnt/'}c/Users/me. "~" expands to the Linux home directory.`,
    windows: 'Windows paths (C:\\Users\\...); forward slashes and /c/... or /mnt/c/... style drive paths are accepted. Paths are case-insensitive. "~" expands to the user profile.',
  };
  return [
    `This server exposes the local filesystem, shell and system tools of the machine it runs on.`,
    `Host platform: ${info.kind} — ${info.label}.`,
    `Paths: ${pathHints[info.kind]} Path separator: "${info.pathSeparator}".`,
    `Allowed roots (all paths must be inside one): ${ctx.config.allowedRoots.join(', ')}.`,
    ...(ctx.config.readOnly
      ? ['Server is running in READ-ONLY mode (--read-only): write, delete, archive-write, permission, shell, and process tools are omitted and writes are blocked.']
      : []),
    (ctx.config.secretDenylistEnabled ?? true)
      ? 'Built-in sensitive-file denylist is active (.env, keys, credentials are blocked unless unblocked with --allow).'
      : 'Built-in sensitive-file denylist is disabled.',
    ctx.config.shellEnabled
      ? ctx.config.shellMode === 'whitelist'
        ? 'run_command is in whitelist mode (only allowlisted commands run directly without a shell).'
        : `run_command default shell: ${info.defaultShell}.`
      : 'run_command is disabled on this server.',
    `The tool list is identical on every platform; operations the host cannot perform fail with a structured error code (e.g. UNSUPPORTED_ON_PLATFORM, DEPENDENCY_MISSING). Call get_platform_info for full details.`,
  ].join('\n');
}

function extractAnnotations(args: unknown[]): { readOnlyHint?: boolean } | undefined {
  // 5-arg overload: (name, description, paramsSchema, annotations, cb)
  if (args.length >= 5 && typeof args[3] === 'object' && args[3] !== null) {
    return args[3] as { readOnlyHint?: boolean };
  }
  return undefined;
}

/**
 * Create and configure a new MCP server with all tools, resources, and prompts registered.
 * Pass `adapter` / `config` to override platform detection or configuration.
 */
export function createMcpServer(options: ToolContextOptions | ToolContext = {}): McpServer {
  const ctx: ToolContext =
    'sandbox' in options && options.sandbox ? (options as ToolContext) : createToolContext(options);

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: buildInstructions(ctx) }
  );

  const disabledPatterns = compileToolFilter(ctx.config.disabledTools ?? []);
  const readOnly = Boolean(ctx.config.readOnly);
  const redactor = ctx.redactor?.enabled ? ctx.redactor : undefined;
  const auditLogger = ctx.auditLogger;

  // Wrap server.tool for --read-only filtering, --disable-tools (exact + wildcards), error redaction, and audit logging.
  if (readOnly || disabledPatterns.length > 0 || redactor || auditLogger) {
    const origTool = server.tool.bind(server);
    server.tool = ((...args: unknown[]) => {
      const toolName = typeof args[0] === 'string' ? args[0] : '';
      const annotations = extractAnnotations(args);

      if (readOnly && annotations?.readOnlyHint !== true) {
        // Still mark matching disabled patterns so --read-only + --disable-tools doesn't false-warn
        if (toolName && disabledPatterns.length > 0) matchesToolFilter(toolName, disabledPatterns);
        return undefined;
      }

      if (toolName && disabledPatterns.length > 0 && matchesToolFilter(toolName, disabledPatterns)) {
        return undefined;
      }

      const cb = args[args.length - 1];
      if ((redactor || auditLogger) && typeof cb === 'function') {
        args[args.length - 1] = async (...cbArgs: unknown[]) => {
          const startedAt = Date.now();
          let res: any;
          try {
            res = await (cb as (...a: unknown[]) => Promise<any>)(...cbArgs);
          } catch (err) {
            auditLogger?.recordToolCall({
              tool: toolName || 'unknown',
              transport: ctx.config.transport,
              ok: false,
              errorCode: 'INTERNAL_ERROR',
              durationMs: Date.now() - startedAt,
            });
            throw err;
          }
          if (redactor && res?.isError && Array.isArray(res.content)) {
            res.content = res.content.map((item: any) =>
              item?.type === 'text' && typeof item.text === 'string'
                ? { ...item, text: redactor.redact(item.text) }
                : item
            );
            if (res.structuredContent?.error && typeof res.structuredContent.error.message === 'string') {
              res.structuredContent.error.message = redactor.redact(res.structuredContent.error.message);
            }
          }
          if (auditLogger) {
            const isErr = Boolean(res?.isError);
            const errorCode =
              isErr && typeof res?.structuredContent?.error?.code === 'string'
                ? res.structuredContent.error.code
                : isErr
                  ? 'ERROR'
                  : undefined;
            auditLogger.recordToolCall({
              tool: toolName || 'unknown',
              transport: ctx.config.transport,
              ok: !isErr,
              errorCode,
              durationMs: Date.now() - startedAt,
            });
          }
          return res;
        };
      }
      return (origTool as (...a: unknown[]) => unknown)(...args);
    }) as typeof server.tool;
  }

  // Register selected tool groups (default: all groups, identical on every platform)
  const enabledGroups = ctx.config.toolGroups?.length ? new Set<ToolGroup>(ctx.config.toolGroups) : null;
  const groupRegistrars: Array<[ToolGroup, (s: McpServer, c: ToolContext) => void]> = [
    ['directory', registerDirectoryTools],
    ['file-read', registerFileReadTools],
    ['file-write', registerFileWriteTools],
    ['file-ops', registerFileOpsTools],
    ['search', registerSearchTools],
    ['permissions', registerPermissionsTools],
    ['archive', registerArchiveTools],
    ['system', registerSystemTools],
    ['shell', registerShellTools],
    ['process', registerProcessTools],
    ['platform', registerPlatformTools],
    ['git', registerGitTools],
    ['network', registerNetworkTools],
    ['sqlite', registerSqliteTools],
  ];

  for (const [group, register] of groupRegistrars) {
    if (readOnly && (group === 'shell' || group === 'process')) continue;
    if (!enabledGroups || enabledGroups.has(group)) {
      register(server, ctx);
    }
  }

  // Warn about any --disable-tools patterns that matched zero registered tools (catches typos)
  if (disabledPatterns.length > 0) {
    const unmatched = disabledPatterns.filter((p) => !p.matched).map((p) => p.raw);
    if (unmatched.length > 0) {
      log(`⚠️  --disable-tools / MCP_DISABLE_TOOLS pattern(s) matched no tools: ${unmatched.join(', ')}`);
    }
  }

  // Register MCP resources and prompts
  registerResourcesAndPrompts(server, ctx);

  return server;
}
