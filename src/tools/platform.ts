import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { errorResponse, jsonResponse } from '../safety.js';
import { SERVER_NAME, SERVER_VERSION } from '../version.js';
import { TOOL_GROUPS } from '../config.js';
import type { ToolContext } from '../context.js';

export function buildPlatformInfoPayload(ctx: ToolContext) {
  const { adapter, config } = ctx;
  return {
    platform: adapter.info,
    capabilities: adapter.capabilities(),
    ...adapter.extraInfo(),
    server: {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      transport: config.transport,
      readOnly: config.readOnly ?? false,
      allowedRoots: ctx.sandbox.roots,
      deniedPaths: ctx.sandbox.deniedPaths,
      rootsFile: config.rootsFile ?? null,
      toolGroups: config.toolGroups ?? [...TOOL_GROUPS],
      disabledTools: config.disabledTools ?? [],
      secretDenylistEnabled: config.secretDenylistEnabled ?? true,
      shellEnabled: config.shellEnabled,
      shellMode: config.shellMode ?? 'full',
      shapeOutput: config.shapeOutput ?? true,
      redactSecrets: config.redactSecrets ?? true,
      commandTimeoutMs: config.commandTimeout,
      maxOutputBytes: config.maxOutput,
    },
  };
}

export function registerPlatformTools(server: McpServer, ctx: ToolContext): void {
  // ─── get_platform_info ───────────────────────────────────
  server.tool(
    'get_platform_info',
    'Describe the environment this server runs on: platform kind (macos | linux | wsl | windows), OS/distro version, architecture, path conventions, default shell, available shells and archive tools, permission model, allowed roots and server settings. Call this first when OS-specific behaviour matters (paths, shell syntax).',
    {},
    {
      title: 'Get Platform Info',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async () => {
      try {
        return jsonResponse(buildPlatformInfoPayload(ctx));
      } catch (err) {
        return errorResponse(err);
      }
    }
  );
}
