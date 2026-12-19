import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT, loadConfig, parseCliArgs, resolveTransport } from '../src/config.js';
import { fakeAdapter } from './helpers.js';

const linux = fakeAdapter('linux');
const load = (argv: string[], env: Record<string, string> = {}, adapter = linux) =>
  loadConfig(parseCliArgs(argv), env, adapter);

describe('configuration', () => {
  it('uses sensible defaults', () => {
    const c = load([]);
    expect(c).toMatchObject({
      transport: 'http',
      port: DEFAULT_PORT,
      allowedRoots: ['/home/alice'],
      shellEnabled: true,
      commandTimeout: 30_000,
      maxOutput: 1024 * 1024,
    });
    expect(c.apiKey).toBeUndefined();
    expect(c.host).toBe('127.0.0.1');
  });

  it('reads environment variables', () => {
    const c = load([], {
      MCP_TRANSPORT: 'stdio',
      PORT: '9000',
      MCP_HOST: '127.0.0.1',
      MCP_API_KEY: 'k',
      MCP_ALLOWED_ROOTS: '/srv/a, ~/b;/srv/c',
      MCP_ENABLE_SHELL: 'false',
      MCP_COMMAND_TIMEOUT: '5000',
      MCP_MAX_OUTPUT: '2048',
    });
    expect(c).toMatchObject({
      transport: 'stdio',
      port: 9000,
      host: '127.0.0.1',
      apiKey: 'k',
      allowedRoots: ['/srv/a', '/home/alice/b', '/srv/c'],
      shellEnabled: false,
      commandTimeout: 5000,
      maxOutput: 2048,
    });
  });

  it('lets CLI flags override the environment', () => {
    const c = load(['--stdio', '--port', '1234', '--api-key', 'cli', '--enable-shell', '--root', '/x', '/y'], {
      MCP_TRANSPORT: 'http',
      PORT: '9000',
      MCP_API_KEY: 'env',
      MCP_ENABLE_SHELL: 'false',
      MCP_ALLOWED_ROOTS: '/ignored',
    });
    expect(c).toMatchObject({ transport: 'stdio', port: 1234, apiKey: 'cli', shellEnabled: true, allowedRoots: ['/x', '/y'] });
  });

  it('normalizes roots through the platform adapter', () => {
    expect(load(['C:\\Users\\alice\\proj'], {}, fakeAdapter('wsl')).allowedRoots).toEqual(['/mnt/c/Users/alice/proj']);
    expect(load(['--allowed-roots', 'c:/data,/d/x'], {}, fakeAdapter('windows')).allowedRoots).toEqual(['c:\\data', 'D:\\x']);
    expect(load([], {}, fakeAdapter('windows')).allowedRoots).toEqual(['C:\\Users\\alice']);
  });

  it('validates input', () => {
    expect(() => load(['--transport', 'carrier-pigeon'])).toThrow(/Invalid transport/);
    expect(() => load(['--port', 'abc'])).toThrow(/Invalid port/);
    expect(() => load(['--stdio', '--http'])).toThrow(/mutually exclusive/);
    expect(() => load(['--tls-cert', 'c.pem'])).toThrow(/tls-key/);
    expect(() => parseCliArgs(['--nope'])).toThrow();
  });

  it('accepts transport aliases', () => {
    expect(resolveTransport(parseCliArgs(['-t', 'streamable-http']), {})).toBe('http');
    expect(resolveTransport(parseCliArgs(['--http']), { MCP_TRANSPORT: 'stdio' })).toBe('http');
  });
});
