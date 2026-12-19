import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/**
 * End-to-end tests against the built CLI (dist/index.js). `npm test` builds first.
 */
const CLI = resolve(__dirname, '..', 'dist', 'index.js');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-e2e-')));
const children: ChildProcess[] = [];

afterAll(async () => {
  // Windows cannot remove a directory that is still a running process's cwd
  await Promise.all(
    children.map((c) => (c.exitCode !== null || c.signalCode ? undefined : new Promise((done) => (c.once('exit', done), c.kill()))))
  );
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe.skipIf(!existsSync(CLI))('packaged CLI', () => {
  it('has a node shebang and is executable', () => {
    expect(readFileSync(CLI, 'utf-8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf-8'));
    expect(pkg.bin['local-mcp-server']).toBe('dist/index.js');
    expect(pkg.files).toContain('dist');
    expect(pkg.engines.node).toBeTruthy();
  });

  it('prints help and version', () => {
    expect(execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf-8' })).toContain('--transport <stdio|http>');
    expect(execFileSync(process.execPath, [CLI, '--version'], { encoding: 'utf-8' }).trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('rejects unknown flags', () => {
    expect(() => execFileSync(process.execPath, [CLI, '--bogus'], { stdio: 'pipe' })).toThrow();
  });

  it('serves MCP over stdio', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, '--transport', 'stdio', root],
      cwd: root,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain('get_platform_info');
      expect(client.getInstructions()).toMatch(/Host platform: (macos|linux|wsl|windows)/);
      const res = (await client.callTool({ name: 'get_platform_info', arguments: {} })) as any;
      const info = JSON.parse(res.content[0].text);
      expect(info.server.transport).toBe('stdio');
      expect(info.server.allowedRoots).toEqual([root]);
    } finally {
      await client.close();
    }
  });

  it('writes nothing but JSON-RPC to stdout in stdio mode', async () => {
    const child = spawn(process.execPath, [CLI, '--stdio', root], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => (stdout += d));
    child.stderr!.on('data', (d) => (stderr += d));
    const send = (msg: object) => child.stdin!.write(JSON.stringify(msg) + '\n');
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'system_info', arguments: {} } });
    await new Promise<void>((done, fail) => {
      const t = setTimeout(() => fail(new Error(`timeout; stdout=${stdout} stderr=${stderr}`)), 10_000);
      child.stdout!.on('data', () => {
        if (stdout.split('\n').filter(Boolean).length >= 2) {
          clearTimeout(t);
          done();
        }
      });
    });
    child.stdin!.end();
    const lines = stdout.split('\n').filter(Boolean);
    for (const line of lines) {
      expect(JSON.parse(line).jsonrpc).toBe('2.0');
    }
    expect(stderr).toContain('ready');
  });

  async function startHttp(extraArgs: string[], env: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [CLI, '--transport', 'http', '--port', '0', '--host', '127.0.0.1', ...extraArgs], {
      cwd: root,
      env: { ...process.env, MCP_API_KEY: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    const port = await new Promise<number>((done, fail) => {
      let buf = '';
      const t = setTimeout(() => fail(new Error('server did not start: ' + buf)), 10_000);
      child.stderr!.on('data', (d) => {
        buf += d;
        const m = /MCP_HTTP_LISTENING port=(\d+)/.exec(buf);
        if (m) {
          clearTimeout(t);
          done(Number(m[1]));
        }
      });
    });
    return { child, url: `http://127.0.0.1:${port}` };
  }

  it('serves Streamable HTTP with bearer auth', async () => {
    const { child, url } = await startHttp(['--api-key', 'secret-token', root]);
    try {
      const health = await (await fetch(`${url}/health`)).json();
      expect(health).toMatchObject({ status: 'ok' });
      // Unauthenticated endpoint must not leak configuration.
      expect(health).not.toHaveProperty('allowedRoots');
      expect(health).not.toHaveProperty('shellEnabled');

      expect((await fetch(`${url}/mcp`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(401);
      expect(
        (await fetch(`${url}/mcp`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' } })).status
      ).toBe(403);

      const client = new Client({ name: 'e2e-http', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer secret-token' } },
        })
      );
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(30);
      const res = (await client.callTool({ name: 'get_platform_info', arguments: {} })) as any;
      expect(JSON.parse(res.content[0].text).server.transport).toBe('http');
      await client.close();
    } finally {
      child.kill();
    }
  });

  it('reads configuration from environment variables', async () => {
    const { child, url } = await startHttp([], { MCP_ALLOWED_ROOTS: root, MCP_ENABLE_SHELL: 'false' });
    try {
      const client = new Client({ name: 'e2e-http-env', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
      const res = (await client.callTool({ name: 'get_platform_info', arguments: {} })) as any;
      expect(JSON.parse(res.content[0].text).server).toMatchObject({ allowedRoots: [root], shellEnabled: false });
      await client.close();
    } finally {
      child.kill();
    }
  });

  it('accepts URL key authentication over Streamable HTTP without custom headers', async () => {
    const { child, url } = await startHttp([], { MCP_URL_API_KEY: 'url-secret', MCP_ALLOWED_ROOTS: root });
    try {
      expect((await fetch(`${url}/mcp`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(401);
      const client = new Client({ name: 'e2e-url-key', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp?key=url-secret`)));
      try {
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toContain('get_platform_info');
        const res = (await client.callTool({ name: 'get_platform_info', arguments: {} })) as any;
        expect(JSON.parse(res.content[0].text).server.allowedRoots).toEqual([root]);
      } finally {
        await client.close();
      }
    } finally {
      child.kill();
    }
  });
});
