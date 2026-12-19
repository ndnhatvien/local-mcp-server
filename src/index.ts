#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { HELP_TEXT, loadConfig, parseCliArgs, resolveTransport } from './config.js';
import { createToolContext } from './context.js';
import { createPlatformAdapter } from './platform/index.js';
import { createTempTokenStore } from './temp-tokens.js';
import { log } from './logger.js';
import { SERVER_VERSION } from './version.js';
import { startHttpServer } from './transports/http.js';
import { startStdioServer } from './transports/stdio.js';

function loadEnvFile(file: string): void {
  // process.loadEnvFile: Node >= 20.12. Existing variables are not overridden.
  const loader = (process as unknown as { loadEnvFile?: (path: string) => void }).loadEnvFile;
  if (!loader) {
    log(`⚠️  --env-file requires Node.js >= 20.12; ignoring ${file}`);
    return;
  }
  loader(file);
}

function runTempTokenCli(argv: string[]): void {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h') {
    process.stdout.write(
      [
        'Usage: local-mcp-server temp-token <mint|list|extend|revoke> [options]',
        '',
        'Commands:',
        '  mint    [--name <label>] [--ttl-minutes <n>] [--no-self-revoke] [--file <path>]',
        '  list    [--file <path>]',
        '  extend  <id|name> [--minutes <n>] [--file <path>]',
        '  revoke  <id|name|--all> [--file <path>]',
        '',
      ].join('\n')
    );
    return;
  }

  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    allowPositionals: true,
    strict: true,
    options: {
      name: { type: 'string' },
      'ttl-minutes': { type: 'string' },
      minutes: { type: 'string' },
      'no-self-revoke': { type: 'boolean' },
      all: { type: 'boolean' },
      file: { type: 'string' },
    },
  });

  const adapter = createPlatformAdapter();
  const rawFile = values.file ?? process.env.MCP_TEMP_TOKENS_FILE;
  const filePath = rawFile
    ? adapter.path.resolve(adapter.normalizeInputPath(rawFile))
    : adapter.path.join(adapter.info.homeDir, '.local-mcp-server', 'temp-tokens.json');
  const store = createTempTokenStore({ filePath });

  if (action === 'mint') {
    const ttlMinutes = values['ttl-minutes'] !== undefined ? Number(values['ttl-minutes']) : undefined;
    const { token, record } = store.mint({
      name: values.name,
      ttlMinutes,
      noSelfRevoke: values['no-self-revoke'],
    });
    process.stdout.write(JSON.stringify({ token, ...record }, null, 2) + '\n');
    return;
  }
  if (action === 'list') {
    process.stdout.write(JSON.stringify({ file: filePath, tokens: store.list() }, null, 2) + '\n');
    return;
  }
  if (action === 'extend') {
    const selector = positionals[0];
    if (!selector) throw new Error('temp-token extend requires <id|name>');
    const minutes = values.minutes !== undefined ? Number(values.minutes) : undefined;
    const record = store.extend(selector, minutes);
    process.stdout.write(JSON.stringify(record, null, 2) + '\n');
    return;
  }
  if (action === 'revoke') {
    if (values.all) {
      const revoked = store.revokeAll();
      process.stdout.write(JSON.stringify({ revoked }, null, 2) + '\n');
      return;
    }
    const selector = positionals[0];
    if (!selector) throw new Error('temp-token revoke requires <id|name> or --all');
    const record = store.revoke(selector);
    process.stdout.write(JSON.stringify(record, null, 2) + '\n');
    return;
  }
  throw new Error(`Unknown temp-token command '${action}' (expected mint, list, extend, or revoke)`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'temp-token') {
    runTempTokenCli(argv.slice(1));
    return;
  }

  const args = parseCliArgs(argv);

  if (args.values.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (args.values.version) {
    process.stdout.write(SERVER_VERSION + '\n');
    return;
  }

  if (args.values['env-file']) {
    loadEnvFile(resolve(args.values['env-file']));
  } else if (resolveTransport(args, process.env) === 'http' && existsSync('.env')) {
    // HTTP mode is usually started from the project directory; stdio clients
    // launch us from arbitrary directories, so ./.env is only auto-loaded here.
    loadEnvFile(resolve('.env'));
  }

  const adapter = createPlatformAdapter();
  const config = loadConfig(args, process.env, adapter);
  const ctx = createToolContext({ adapter, config });

  if (config.transport === 'stdio') {
    await startStdioServer(ctx);
  } else {
    const server = await startHttpServer(ctx);
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const forceTimer = setTimeout(() => {
        process.exit(0);
      }, 5_000);
      forceTimer.unref();
      server.close(() => {
        clearTimeout(forceTimer);
        process.exit(0);
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }

}

main().catch((err) => {
  log(`❌ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
