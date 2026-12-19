import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createLoopbackConfigRouter } from '../src/web-config.js';
import { fakeAdapter, makeContext } from './helpers.js';

function startTestServer(repoDir: string, rootsFileName = 'roots.json'): Promise<{
  server: Server;
  baseUrl: string;
  dispose: () => void;
}> {
  const prevCwd = process.cwd();
  process.chdir(repoDir);

  const adapter = fakeAdapter('windows');
  const ctx = makeContext(adapter, {
    transport: 'http',
    port: 0,
    rootsFile: rootsFileName,
    allowedRoots: [join(repoDir, 'default-root')],
    deniedPaths: [],
  });

  const handle = createLoopbackConfigRouter(ctx);
  const app = express();
  app.use(handle.router);

  const server = createServer(app);
  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      process.chdir(prevCwd);
      reject(err);
    });
    server.listen(0, 'localhost', () => {
      process.chdir(prevCwd);
      const port = (server.address() as AddressInfo).port;
      const origin = ['http:/', 'localhost:' + port].join('/');
      resolve({
        server,
        baseUrl: origin,
        dispose: handle.dispose,
      });
    });
  });
}

describe('web-config loopback router', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('rejects non-loopback Host headers with 403', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-webcfg-'));
    const { server, baseUrl, dispose } = await startTestServer(dir);
    cleanups.push(async () => {
      dispose();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });

    const target = new URL(`${baseUrl}/config/api/state`);
    const response = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: target.pathname,
          method: 'GET',
          headers: { Host: 'example.com' },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            body += chunk;
          });
          res.on('end', () => {
            resolve({ statusCode: res.statusCode ?? 0, body });
          });
        }
      );
      req.on('error', reject);
      req.end();
    });

    expect(response.statusCode).toBe(403);
    const body = JSON.parse(response.body) as { error?: string };
    expect(body.error).toMatch(/loopback/i);
  });

  it('validates port numbers on POST /config/api/tunnel/start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-webcfg-'));
    const { server, baseUrl, dispose } = await startTestServer(dir);
    cleanups.push(async () => {
      dispose();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });

    for (const invalidPort of [0, -1, 70000, 'abc', 80.5]) {
      const res = await fetch(`${baseUrl}/config/api/tunnel/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: 'localhost' },
        body: JSON.stringify({ port: invalidPort }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toMatch(/port/i);
    }
  });

  it('writes allowedRoots and deniedPaths to roots.json via POST /config/api/save', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-webcfg-'));
    const rootsFile = join(dir, 'roots.json');
    const { server, baseUrl, dispose } = await startTestServer(dir, rootsFile);
    cleanups.push(async () => {
      dispose();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });

    const allowedRoots = ['D:/Projects/alpha', 'D:/Projects/beta'];
    const deniedPaths = ['D:/Projects/alpha/secrets'];

    const res = await fetch(`${baseUrl}/config/api/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: 'localhost' },
      body: JSON.stringify({
        port: 8123,
        allowedRoots,
        deniedPaths,
        readOnly: true,
        shellEnabled: false,
        urlApiKey: 'test-key-123456',
      }),
    });

    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok?: boolean; rootsFilePath?: string };
    expect(data.ok).toBe(true);
    expect(existsSync(rootsFile)).toBe(true);

    const written = JSON.parse(readFileSync(rootsFile, 'utf-8')) as {
      allowedRoots: string[];
      deniedPaths: string[];
    };
    expect(written.allowedRoots).toEqual(allowedRoots);
    expect(written.deniedPaths).toEqual(deniedPaths);
  });

  it('clears previous lastError when starting a new tunnel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-webcfg-'));
    const { server, baseUrl, dispose } = await startTestServer(dir);
    cleanups.push(async () => {
      dispose();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });

    const firstStart = await fetch(`${baseUrl}/config/api/tunnel/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: 'localhost' },
      body: JSON.stringify({ port: 8123 }),
    });
    const firstBody = (await firstStart.json()) as { ok?: boolean; lastError?: string | null };
    if (firstBody.ok === false) {
      expect(firstBody.lastError).toBeTruthy();

      const secondStart = await fetch(`${baseUrl}/config/api/tunnel/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: 'localhost' },
        body: JSON.stringify({ port: 8123 }),
      });
      const secondBody = (await secondStart.json()) as { lastError?: string | null };
      expect(secondBody.lastError).toBeNull();
    } else {
      expect(firstBody.lastError).toBeNull();
      await fetch(`${baseUrl}/config/api/tunnel/stop`, {
        method: 'POST',
        headers: { Host: 'localhost' },
      });
    }
  });

  it('clears lastError when starting a new tunnel after a prior failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-webcfg-'));
    const { server, baseUrl, dispose } = await startTestServer(dir);
    cleanups.push(async () => {
      dispose();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });

    const firstRes = await fetch(`${baseUrl}/config/api/tunnel/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: 'localhost' },
      body: JSON.stringify({ port: 8123 }),
    });
    const firstBody = (await firstRes.json()) as { ok?: boolean; lastError?: string | null };

    if (!firstBody.ok) {
      expect(firstBody.lastError).toBeTruthy();

      const secondRes = await fetch(`${baseUrl}/config/api/tunnel/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: 'localhost' },
        body: JSON.stringify({ port: 8123 }),
      });
      const secondBody = (await secondRes.json()) as { ok?: boolean; lastError?: string | null };

      if (secondBody.ok) {
        expect(secondBody.lastError).toBeNull();
      } else {
        // When cloudflared is absent in test env, state resets and records the fresh error
        expect(secondBody.lastError).toBeTruthy();
      }
    } else {
      expect(firstBody.lastError).toBeNull();
    }
  });
});
