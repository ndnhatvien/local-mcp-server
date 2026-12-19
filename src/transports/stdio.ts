import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from '../server.js';
import { log, redirectConsoleToStderr } from '../logger.js';
import type { ToolContext } from '../context.js';

/**
 * Serve MCP over stdin/stdout (Claude Desktop, Cursor, Gemini CLI, ...).
 * stdout carries only JSON-RPC; every log line goes to stderr.
 */
export async function startStdioServer(ctx: ToolContext): Promise<void> {
  redirectConsoleToStderr();

  const server = createMcpServer(ctx);
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    try {
      ctx.dispose?.();
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.stdin.on('end', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await server.connect(transport);
  log(
    `🗂️  local-mcp-server (stdio) ready on ${ctx.adapter.info.label} | roots: ${ctx.config.allowedRoots.join(', ')} | shell: ${ctx.config.shellEnabled ? 'enabled' : 'disabled'}`
  );
}
