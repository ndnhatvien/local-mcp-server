import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { detectPlatform, type DetectInputs } from '../src/platform/detect.js';
import { createPlatformAdapter } from '../src/platform/index.js';
import type { AdapterOptions, PlatformAdapter, PlatformInfo, PlatformKind } from '../src/platform/types.js';
import { createMcpServer } from '../src/server.js';
import { createSandbox } from '../src/safety.js';
import type { ServerConfig } from '../src/config.js';
import type { ToolContext } from '../src/context.js';

type Files = Record<string, string>;

function fakeInputs(base: Partial<DetectInputs>, files: Files = {}, existing: string[] = []): Partial<DetectInputs> {
  return {
    arch: 'x64',
    version: '',
    env: {},
    hostname: 'test-host',
    nodeVersion: 'v22.0.0',
    readFile: (p) => files[p],
    exists: (p) => existing.includes(p) || p in files,
    ...base,
  };
}

export const UBUNTU_OS_RELEASE = `PRETTY_NAME="Ubuntu 24.04.1 LTS"
NAME="Ubuntu"
VERSION_ID="24.04"
ID=ubuntu
ID_LIKE=debian
`;

/** Mocked detection inputs for each platform. */
export const DETECT_FIXTURES: Record<PlatformKind, Partial<DetectInputs>> = {
  macos: fakeInputs(
    { platform: 'darwin', arch: 'arm64', release: '24.1.0', homedir: '/Users/alice', tmpdir: '/var/folders/xy/T', env: { SHELL: '/bin/zsh' } },
    {
      '/System/Library/CoreServices/SystemVersion.plist':
        '<plist><dict><key>ProductName</key><string>macOS</string><key>ProductVersion</key><string>15.1</string></dict></plist>',
    },
    ['/bin/bash', '/bin/zsh']
  ),
  linux: fakeInputs(
    { platform: 'linux', release: '6.8.0-45-generic', homedir: '/home/alice', tmpdir: '/tmp', env: { SHELL: '/bin/bash' } },
    { '/etc/os-release': UBUNTU_OS_RELEASE, '/proc/version': 'Linux version 6.8.0-45-generic (buildd@lcy02) gcc 13' },
    ['/bin/bash']
  ),
  wsl: fakeInputs(
    {
      platform: 'linux',
      release: '5.15.153.1-microsoft-standard-WSL2',
      homedir: '/home/alice',
      tmpdir: '/tmp',
      env: { SHELL: '/bin/bash', WSL_DISTRO_NAME: 'Ubuntu', WSL_INTEROP: '/run/WSL/1_interop' },
    },
    {
      '/etc/os-release': UBUNTU_OS_RELEASE,
      '/proc/version': 'Linux version 5.15.153.1-microsoft-standard-WSL2 (root@1234) gcc 11.2.0',
    },
    ['/bin/bash']
  ),
  windows: fakeInputs({
    platform: 'win32',
    release: '10.0.22631',
    version: 'Windows 11 Pro',
    homedir: 'C:\\Users\\alice',
    tmpdir: 'C:\\Users\\alice\\AppData\\Local\\Temp',
    env: { ComSpec: 'C:\\Windows\\system32\\cmd.exe', SystemRoot: 'C:\\Windows' },
  }),
};

export function platformInfo(kind: PlatformKind): PlatformInfo {
  return detectPlatform(DETECT_FIXTURES[kind]);
}

export function fakeAdapter(kind: PlatformKind, options: AdapterOptions = {}): PlatformAdapter {
  return createPlatformAdapter(platformInfo(kind), {
    findExecutable: () => undefined,
    run: async () => ({ stdout: '', stderr: '', exitCode: 0, signal: null, timedOut: false }),
    env: {},
    ...options,
  });
}

export function testConfig(adapter: PlatformAdapter, overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    transport: 'stdio',
    port: 0,
    allowedRoots: [adapter.info.homeDir],
    shellEnabled: true,
    commandTimeout: 30_000,
    maxOutput: 1024 * 1024,
    ...overrides,
  };
}

export function makeContext(adapter: PlatformAdapter, overrides: Partial<ServerConfig> = {}): ToolContext {
  const config = testConfig(adapter, overrides);
  return { adapter, config, sandbox: createSandbox(adapter, config.allowedRoots) };
}

export async function connect(ctx: ToolContext) {
  const server = createMcpServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'vitest', version: '1.0.0' });
  await client.connect(clientTransport);
  return {
    client,
    server,
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = (await client.callTool({ name, arguments: args })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
        structuredContent?: any;
      };
      return { ...result, text: result.content.map((c) => c.text).join('\n') };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}
