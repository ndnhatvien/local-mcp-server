import type { Server } from 'node:http';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig, parseCliArgs } from '../src/config.js';
import { createToolContext } from '../src/context.js';
import { assertHttpAuthSafety, isUsableApiKey } from '../src/auth.js';
import {
  assertOriginPatternShape,
  createHostValidator,
  createOriginValidator,
  extractHostname,
} from '../src/http-security.js';
import { createPlatformAdapter, PLATFORM_KINDS } from '../src/platform/index.js';
import { PLATFORM_INFO_RESOURCE_URI } from '../src/primitives.js';
import { buildInstructions, compileToolFilter, matchesToolFilter } from '../src/server.js';
import { createHttpApp, startHttpServer } from '../src/transports/http.js';
import { connect, fakeAdapter, makeContext } from './helpers.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-sec-test-')));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function rawHttp(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/health',
        headers: options.headers,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('HTTP DNS-rebinding protection (Host & Origin)', () => {
  it('normalizes Host headers across IPv4, IPv6, and ports', () => {
    expect(extractHostname('localhost:8123')).toBe('localhost');
    expect(extractHostname('127.0.0.1:8123')).toBe('127.0.0.1');
    expect(extractHostname('[::1]:8123')).toBe('::1');
    expect(extractHostname('::1')).toBe('::1');
    expect(extractHostname('Example.COM:443')).toBe('example.com');
  });

  it('validates Host headers with loopback defaults, wildcards, publicOrigin, and concrete bind host', () => {
    const loopback = createHostValidator({ bindHost: '127.0.0.1' });
    expect(loopback.shouldWarnLoopbackOnly).toBe(false);
    expect(loopback.isAllowed('localhost:8123')).toBe(true);
    expect(loopback.isAllowed('127.0.0.1:8123')).toBe(true);
    expect(loopback.isAllowed('[::1]:8123')).toBe(true);
    expect(loopback.isAllowed('evil.example.com:8123')).toBe(false);
    expect(loopback.isAllowed('')).toBe(false);
    expect(loopback.isAllowed(undefined)).toBe(false);

    const wildcardBind = createHostValidator({ bindHost: '0.0.0.0' });
    expect(wildcardBind.shouldWarnLoopbackOnly).toBe(true);
    expect(wildcardBind.isAllowed('my-nas.local')).toBe(false);

    const withExtras = createHostValidator({
      bindHost: '0.0.0.0',
      allowedHosts: ['my-nas.local', '*.trycloudflare.com'],
      publicOrigin: 'https://mcp.example.org',
    });
    expect(withExtras.shouldWarnLoopbackOnly).toBe(false);
    expect(withExtras.isAllowed('my-nas.local:8123')).toBe(true);
    expect(withExtras.isAllowed('mcp.example.org')).toBe(true);
    expect(withExtras.isAllowed('abc-123.trycloudflare.com')).toBe(true);
    expect(withExtras.isAllowed('a.b.trycloudflare.com')).toBe(false);
    expect(withExtras.isAllowed('eviltrycloudflare.com')).toBe(false);

    const lanBind = createHostValidator({ bindHost: '192.168.1.25' });
    expect(lanBind.shouldWarnLoopbackOnly).toBe(false);
    expect(lanBind.isAllowed('192.168.1.25:8123')).toBe(true);
    expect(lanBind.isAllowed('attacker.com:8123')).toBe(false);
  });

  it('validates Origin patterns strictly and rejects malformed origin config', () => {
    const defaults = createOriginValidator({ publicOrigin: 'https://mcp.example.org' });
    expect(defaults.isAllowed('http://localhost:5173')).toBe(true);
    expect(defaults.isAllowed('http://127.0.0.1:8123')).toBe(true);
    expect(defaults.isAllowed('https://mcp.example.org')).toBe(true);
    expect(defaults.isAllowed('https://evil.example.com')).toBe(false);
    expect(defaults.isAllowed('chrome-extension://abcdefghijklmnop')).toBe(false);

    const custom = createOriginValidator({
      allowedOrigins: ['chrome-extension://*', 'https://*.ngrok.io'],
    });
    expect(custom.isAllowed('chrome-extension://abcdefghijklmnop')).toBe(true);
    expect(custom.isAllowed('https://demo.ngrok.io')).toBe(true);
    expect(custom.isAllowed('https://a.b.ngrok.io')).toBe(false);

    expect(() => assertOriginPatternShape('https://example.com/path')).toThrow(/Invalid allowed origin/);
    expect(() => assertOriginPatternShape('https://example.com/')).toThrow(/Invalid allowed origin/);
    expect(() => assertOriginPatternShape('not-an-origin')).toThrow(/Invalid allowed origin/);
  });

  it('enforces Host, Origin, Referer and safe CORS headers on HTTP endpoints', async () => {
    const ctx = createToolContext({
      adapter: createPlatformAdapter(),
      config: {
        transport: 'http',
        port: 0,
        host: '127.0.0.1',
        allowedRoots: [root],
        allowedHosts: ['trusted.local'],
        allowedOrigins: ['chrome-extension://*'],
      },
    });
    const app = createHttpApp(ctx);
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    try {
      // Disallowed Host (DNS rebinding) -> 403
      const badHost = await rawHttp(port, {
        path: '/health',
        headers: { Host: 'rebound.attacker.test:8123' },
      });
      expect(badHost.status).toBe(403);

      // Configured allowed Host -> 200
      const goodHost = await rawHttp(port, {
        path: '/health',
        headers: { Host: 'trusted.local:8123' },
      });
      expect(goodHost.status).toBe(200);
      expect(goodHost.headers['access-control-allow-origin']).toBeUndefined();

      // Disallowed browser Origin on preflight and POST -> 403 without ACAO
      const badOrigin = await rawHttp(port, {
        method: 'OPTIONS',
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example.com' },
      });
      expect(badOrigin.status).toBe(403);
      expect(badOrigin.headers['access-control-allow-origin']).toBeUndefined();

      // Allowed browser Origin -> echoed back with Vary: Origin
      const goodOrigin = await rawHttp(port, {
        method: 'OPTIONS',
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}`, Origin: 'chrome-extension://ext12345' },
      });
      expect(goodOrigin.status).toBe(204);
      expect(goodOrigin.headers['access-control-allow-origin']).toBe('chrome-extension://ext12345');
      expect(goodOrigin.headers['vary']).toBe('Origin');

      // Disallowed Referer on /mcp when Origin is absent -> 403
      const badReferer = await rawHttp(port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          Host: `127.0.0.1:${port}`,
          Referer: 'https://evil.example.com/attack.html',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(badReferer.status).toBe(403);
    } finally {
      server.close();
      ctx.dispose?.();
    }
  });
});

describe('tool annotations, --read-only, wildcard --disable-tools, resources and prompts', () => {
  it('parses --read-only, --allowed-hosts, and --allowed-origins from CLI and env', () => {
    const adapter = fakeAdapter('linux');
    const cli = loadConfig(
      parseCliArgs([
        '--read-only',
        '--allowed-hosts',
        'nas.local,*.trycloudflare.com',
        '--allowed-origins',
        'chrome-extension://*',
      ]),
      {},
      adapter
    );
    expect(cli.readOnly).toBe(true);
    expect(cli.shellEnabled).toBe(false);
    expect(cli.allowedHosts).toEqual(['nas.local', '*.trycloudflare.com']);
    expect(cli.allowedOrigins).toEqual(['chrome-extension://*']);

    const fromEnv = loadConfig(
      parseCliArgs([]),
      {
        MCP_READ_ONLY: 'true',
        MCP_ENABLE_SHELL: 'true',
        MCP_ALLOWED_HOSTS: 'a.example.com;b.example.com',
        MCP_ALLOWED_ORIGINS: 'https://app.example.com',
      },
      adapter
    );
    expect(fromEnv.readOnly).toBe(true);
    expect(fromEnv.shellEnabled).toBe(false);
    expect(fromEnv.allowedHosts).toEqual(['a.example.com', 'b.example.com']);
    expect(fromEnv.allowedOrigins).toEqual(['https://app.example.com']);
  });

  it('declares complete and platform-identical MCP annotations on every tool', async () => {
    const annotationMaps = await Promise.all(
      PLATFORM_KINDS.map(async (kind) => {
        const conn = await connect(makeContext(fakeAdapter(kind)));
        try {
          const { tools } = await conn.client.listTools();
          expect(tools.length).toBe(45);
          return tools
            .map((t) => ({ name: t.name, annotations: t.annotations }))
            .sort((a, b) => a.name.localeCompare(b.name));
        } finally {
          await conn.close();
        }
      })
    );

    for (let i = 1; i < annotationMaps.length; i++) {
      expect(annotationMaps[i]).toEqual(annotationMaps[0]);
    }

    for (const { name, annotations } of annotationMaps[0]) {
      expect(annotations, `missing annotations on ${name}`).toBeDefined();
      expect(typeof annotations?.title, `missing title on ${name}`).toBe('string');
      expect(annotations!.title!.length).toBeGreaterThan(0);
      expect(typeof annotations?.readOnlyHint, `missing readOnlyHint on ${name}`).toBe('boolean');
      expect(typeof annotations?.destructiveHint, `missing destructiveHint on ${name}`).toBe('boolean');
      expect(typeof annotations?.idempotentHint, `missing idempotentHint on ${name}`).toBe('boolean');
      expect(typeof annotations?.openWorldHint, `missing openWorldHint on ${name}`).toBe('boolean');
    }

    const byName = new Map(annotationMaps[0].map((t) => [t.name, t.annotations!]));
    expect(byName.get('read_file')).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(byName.get('delete')).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    expect(byName.get('run_command')).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(byName.get('create_directory')).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  });

  it('exposes only pure read-only tools and blocks sandbox writes in --read-only mode', async () => {
    const ctx = createToolContext({
      adapter: fakeAdapter('linux'),
      config: { readOnly: true, shellEnabled: true, allowedRoots: ['/'] },
    });
    expect(ctx.config.shellEnabled).toBe(false);
    expect(buildInstructions(ctx)).toContain('READ-ONLY mode');
    await expect(ctx.sandbox.resolveWritePath('/tmp/test.txt')).rejects.toThrow(/read-only mode/i);

    const conn = await connect(ctx);
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'diff_files',
        'directory_tree',
        'disk_usage',
        'exists',
        'file_checksum',
        'file_info',
        'find_files',
        'get_env_var',
        'get_platform_info',
        'git',
        'grep',
        'head_file',
        'list_archive',
        'list_directory',
        'port_status',
        'read_file',
        'read_image',
        'read_multiple_files',
        'read_symlink',
        'sqlite_query',
        'sqlite_schema',
        'system_info',
        'tail_file',
      ]);
      for (const t of tools) {
        expect(t.annotations?.readOnlyHint).toBe(true);
      }

      const info = JSON.parse((await conn.call('get_platform_info', {})).text);
      expect(info.server.readOnly).toBe(true);
      expect(info.server.shellEnabled).toBe(false);
    } finally {
      await conn.close();
      ctx.dispose?.();
    }
  });

  it('supports wildcard patterns in --disable-tools', async () => {
    const compiled = compileToolFilter(['*_process', 'write_*', 'delete']);
    expect(matchesToolFilter('start_process', compiled)).toBe(true);
    expect(matchesToolFilter('write_file', compiled)).toBe(true);
    expect(matchesToolFilter('delete', compiled)).toBe(true);
    expect(matchesToolFilter('read_file', compiled)).toBe(false);

    const conn = await connect(
      makeContext(fakeAdapter('linux'), {
        disabledTools: ['*_process', '*_archive', 'run_command'],
      })
    );
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).not.toContain('start_process');
      expect(names).not.toContain('kill_process');
      expect(names).not.toContain('create_archive');
      expect(names).not.toContain('list_archive');
      expect(names).not.toContain('run_command');
      expect(names).toContain('read_file');
      expect(names).toContain('list_directory');
    } finally {
      await conn.close();
    }
  });

  it('serves local://platform-info resource and inspect_workspace / safe_edit_workflow prompts', async () => {
    const conn = await connect(makeContext(fakeAdapter('linux'), { readOnly: true, allowedRoots: ['/workspace'] }));
    try {
      const { resources } = await conn.client.listResources();
      expect(resources.map((r) => r.uri)).toContain(PLATFORM_INFO_RESOURCE_URI);

      const resource = await conn.client.readResource({ uri: PLATFORM_INFO_RESOURCE_URI });
      const text = (resource.contents[0] as { text: string }).text;
      const payload = JSON.parse(text);
      expect(payload.platform.kind).toBe('linux');
      expect(payload.server.readOnly).toBe(true);
      expect(payload.server.allowedRoots).toEqual(['/workspace']);

      const { prompts } = await conn.client.listPrompts();
      expect(prompts.map((p) => p.name).sort()).toEqual(['inspect_workspace', 'safe_edit_workflow']);

      const inspect = await conn.client.getPrompt({ name: 'inspect_workspace', arguments: {} });
      expect((inspect.messages[0].content as { text: string }).text).toContain('/workspace');

      const edit = await conn.client.getPrompt({
        name: 'safe_edit_workflow',
        arguments: { goal: 'Fix bug in parser', path: '/workspace/src/parser.ts' },
      });
      expect((edit.messages[0].content as { text: string }).text).toContain('READ-ONLY mode');
      expect((edit.messages[0].content as { text: string }).text).toContain('Fix bug in parser');
    } finally {
      await conn.close();
    }
  });
});

describe('fail-closed HTTP auth, placeholder keys, and Streamable HTTP session hardening', () => {
  it('rejects placeholder API keys in CLI/env config', () => {
    const adapter = fakeAdapter('linux');
    expect(isUsableApiKey('change-me')).toBe(false);
    expect(isUsableApiKey('PASTE_RANDOM_KEY_HERE')).toBe(false);
    expect(isUsableApiKey('secret')).toBe(false);
    expect(isUsableApiKey('real-random-token-9f8e7d6c')).toBe(true);

    expect(() => loadConfig(parseCliArgs(['--api-key', 'change-me']), {}, adapter)).toThrow(/placeholder/i);
    expect(() => loadConfig(parseCliArgs([]), { MCP_API_KEY: 'your-api-key' }, adapter)).toThrow(/placeholder/i);
    expect(() => loadConfig(parseCliArgs([]), { MCP_URL_API_KEY: 'PASTE_RANDOM_KEY_HERE' }, adapter)).toThrow(/placeholder/i);
  });

  it('refuses non-loopback HTTP startup without auth unless --no-auth is set', () => {
    expect(() => assertHttpAuthSafety({ host: '127.0.0.1' })).not.toThrow();
    expect(() => assertHttpAuthSafety({ host: 'localhost' })).not.toThrow();
    expect(() => assertHttpAuthSafety({ host: '::1' })).not.toThrow();

    expect(() => assertHttpAuthSafety({ host: '0.0.0.0' })).toThrow(/non-loopback/i);
    expect(() => assertHttpAuthSafety({ host: '::' })).toThrow(/non-loopback/i);
    expect(() => assertHttpAuthSafety({ host: '192.168.1.50' })).toThrow(/non-loopback/i);

    expect(() => assertHttpAuthSafety({ host: '0.0.0.0', apiKey: 'real-secret-key-123' })).not.toThrow();
    expect(() => assertHttpAuthSafety({ host: '0.0.0.0', oauthEnabled: true })).not.toThrow();
    expect(() => assertHttpAuthSafety({ host: '0.0.0.0', noAuth: true })).not.toThrow();

    const unsafeCtx = createToolContext({
      adapter: createPlatformAdapter(),
      config: { transport: 'http', port: 0, host: '0.0.0.0', allowedRoots: [root], noAuth: false, apiKey: undefined, urlApiKey: undefined, oauthEnabled: false },
    });
    try {
      expect(() => startHttpServer(unsafeCtx)).toThrow(/non-loopback/i);
    } finally {
      unsafeCtx.dispose?.();
    }
  });

  it('requires initialize for new sessions, returns 405 on GET /mcp with session, enforces maxSessions and idle TTL', async () => {
    let fakeNow = 1_000_000;
    const ctx = createToolContext({
      adapter: createPlatformAdapter(),
      config: { transport: 'http', port: 0, host: '127.0.0.1', allowedRoots: [root] },
    });
    const app = createHttpApp(ctx, { maxSessions: 1, sessionIdleTtlMs: 10_000, now: () => fakeNow });
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    const initPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });

    try {
      // Non-initialize POST without session ID -> 400 (no session created)
      const nonInit = await rawHttp(port, {
        method: 'POST',
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(nonInit.status).toBe(400);

      // Valid initialize creates session #1
      const init1 = await rawHttp(port, {
        method: 'POST',
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
        body: initPayload,
      });
      expect(init1.status).toBe(200);
      const sessionId1 = init1.headers['mcp-session-id'] as string;
      expect(sessionId1).toBeTruthy();

      // GET /mcp with active session returns 405 (no server-push stream, avoids 409 Conflict on reconnect)
      const getWithSession = await rawHttp(port, {
        method: 'GET',
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}`, 'mcp-session-id': sessionId1 },
      });
      expect(getWithSession.status).toBe(405);
      expect(getWithSession.headers['allow']).toBe('POST, DELETE');

      // Second concurrent initialize hits maxSessions=1 -> 503
      const initOverflow = await rawHttp(port, {
        method: 'POST',
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
        body: initPayload,
      });
      expect(initOverflow.status).toBe(503);

      // Advance clock past idle TTL -> session #1 evicted, 404 on old session, new session succeeds
      fakeNow += 15_000;
      const expired = await rawHttp(port, {
        method: 'POST',
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'mcp-session-id': sessionId1 },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(expired.status).toBe(404);

      const init2 = await rawHttp(port, {
        method: 'POST',
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
        body: initPayload,
      });
      expect(init2.status).toBe(200);
    } finally {
      app.disposeSessions?.();
      server.close();
      ctx.dispose?.();
    }
  });
});
