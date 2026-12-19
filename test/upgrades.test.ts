import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseCliArgs, TOOL_GROUPS } from '../src/config.js';
import { createToolContext, type ToolContext } from '../src/context.js';
import { createPlatformAdapter } from '../src/platform/index.js';
import { connect, fakeAdapter, makeContext } from './helpers.js';

const tempDirs: string[] = [];
const contexts: ToolContext[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (contexts.length) {
    contexts.pop()!.dispose?.();
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe('config parsing for upgrades', () => {
  it('parses --roots-file, --tool-groups and --disable-tools from CLI and env', () => {
    const adapter = fakeAdapter('linux');
    const cfg = loadConfig(
      parseCliArgs([
        '--roots-file',
        '/etc/mcp-roots.json',
        '--tool-groups',
        'file-read,search',
        '--disable-tools',
        'read_image',
        '--disable-tools',
        'head_file,tail_file',
      ]),
      {},
      adapter
    );
    expect(cfg.rootsFile).toBe('/etc/mcp-roots.json');
    expect(cfg.toolGroups).toEqual(['file-read', 'search']);
    expect(cfg.disabledTools).toEqual(['read_image', 'head_file', 'tail_file']);

    const fromEnv = loadConfig(
      parseCliArgs([]),
      {
        MCP_ROOTS_FILE: '/srv/roots.json',
        MCP_TOOL_GROUPS: 'directory;process',
        MCP_DISABLE_TOOLS: 'kill_process,list_directory',
      },
      adapter
    );
    expect(fromEnv.rootsFile).toBe('/srv/roots.json');
    expect(fromEnv.toolGroups).toEqual(['directory', 'process']);
    expect(fromEnv.disabledTools).toEqual(['kill_process', 'list_directory']);
  });

  it('rejects unknown tool groups', () => {
    const adapter = fakeAdapter('linux');
    expect(() =>
      loadConfig(parseCliArgs(['--tool-groups', 'file-read,not-a-group']), {}, adapter)
    ).toThrow(/Invalid tool group/);
  });
});

describe('tool group and individual tool filtering', () => {
  it('registers only selected tool groups and omits disabled tools', async () => {
    const conn = await connect(
      makeContext(fakeAdapter('linux'), {
        toolGroups: ['platform', 'directory', 'search'],
        disabledTools: ['directory_tree', 'grep'],
      })
    );
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(['create_directory', 'find_files', 'get_platform_info', 'list_directory']);

      const infoRes = await conn.call('get_platform_info', {});
      const info = JSON.parse(infoRes.text);
      expect(info.server.toolGroups).toEqual(['platform', 'directory', 'search']);
      expect(info.server.disabledTools).toEqual(['directory_tree', 'grep']);
    } finally {
      await conn.close();
    }
  });

  it('registers all tool groups by default', async () => {
    const conn = await connect(makeContext(fakeAdapter('linux')));
    try {
      const infoRes = await conn.call('get_platform_info', {});
      const info = JSON.parse(infoRes.text);
      expect(info.server.toolGroups).toEqual([...TOOL_GROUPS]);
      expect(info.server.disabledTools).toEqual([]);
    } finally {
      await conn.close();
    }
  });
});

describe('hot-reloadable --roots-file', () => {
  it('loads roots from file, protects the roots file itself, and hot-reloads on edit', async () => {
    const base = await makeTempDir('mcp-roots-test-');
    const projA = join(base, 'proj-a');
    const projB = join(base, 'proj-b');
    const secretDir = join(projA, 'private');
    const rootsFile = join(base, 'roots.json');

    await mkdir(secretDir, { recursive: true });
    await mkdir(projB, { recursive: true });
    await writeFile(join(projA, 'a.txt'), 'hello-a', 'utf-8');
    await writeFile(join(secretDir, 'note.txt'), 'secret-note', 'utf-8');
    await writeFile(join(projB, 'b.txt'), 'hello-b', 'utf-8');
    await writeFile(rootsFile, JSON.stringify({ allowedRoots: [projA], deniedPaths: [] }), 'utf-8');

    const adapter = createPlatformAdapter();
    const ctx = createToolContext({
      adapter,
      config: {
        allowedRoots: [projA],
        explicitAllowedRoots: [],
        rootsFile,
        deniedPaths: [],
        shellEnabled: false,
      },
    });
    contexts.push(ctx);
    const conn = await connect(ctx);

    try {
      // projA allowed, projB denied, rootsFile itself denied
      const readA = await conn.call('read_file', { path: join(projA, 'a.txt') });
      expect(readA.isError).toBeFalsy();
      expect(readA.text).toContain('hello-a');

      const readB = await conn.call('read_file', { path: join(projB, 'b.txt') });
      expect(readB.isError).toBe(true);
      expect(readB.structuredContent.error.code).toBe('ACCESS_DENIED');

      // AI cannot read or edit roots.json even if it lives inside an allowed root
      await writeFile(rootsFile, JSON.stringify({ allowedRoots: [base], deniedPaths: [] }), 'utf-8');
      expect(ctx.rootsWatcher!.reload()).toBe(true);
      const readSelf = await conn.call('read_file', { path: rootsFile });
      expect(readSelf.isError).toBe(true);
      expect(readSelf.structuredContent.error.code).toBe('ACCESS_DENIED');

      // Update rootsFile to allow projA + projB, deny projA/private, and reload
      await writeFile(
        rootsFile,
        JSON.stringify({ allowedRoots: [projA, projB], deniedPaths: [secretDir] }),
        'utf-8'
      );
      expect(ctx.rootsWatcher!.reload()).toBe(true);

      const readB2 = await conn.call('read_file', { path: join(projB, 'b.txt') });
      expect(readB2.isError).toBeFalsy();
      expect(readB2.text).toContain('hello-b');

      const readSecret = await conn.call('read_file', { path: join(secretDir, 'note.txt') });
      expect(readSecret.isError).toBe(true);
      expect(readSecret.structuredContent.error.code).toBe('ACCESS_DENIED');

      // Invalid JSON keeps previous valid rules intact
      await writeFile(rootsFile, '{ invalid json', 'utf-8');
      expect(ctx.rootsWatcher!.reload()).toBe(false);

      const readB3 = await conn.call('read_file', { path: join(projB, 'b.txt') });
      expect(readB3.isError).toBeFalsy();
      expect(readB3.text).toContain('hello-b');

      // get_platform_info reflects live roots and rootsFile
      const info = JSON.parse((await conn.call('get_platform_info', {})).text);
      expect(info.server.rootsFile).toBe(rootsFile);
      expect(info.server.allowedRoots).toContain(projB);
    } finally {
      await conn.close();
    }
  });
});

describe('background and interactive process tools', () => {
  it('supports start_process, interact_with_process, read_process_output, list_processes, and kill_process', async () => {
    const dir = await makeTempDir('mcp-proc-test-');
    const scriptPath = join(dir, 'echo-repl.mjs');
    await writeFile(
      scriptPath,
      [
        "import readline from 'node:readline';",
        "console.log('REPL_READY');",
        'const rl = readline.createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        "  if (line === 'QUIT') process.exit(0);",
        "  console.log('ECHO:' + line);",
        '});',
      ].join('\n'),
      'utf-8'
    );

    const adapter = createPlatformAdapter();
    const ctx = createToolContext({
      adapter,
      config: {
        allowedRoots: [dir],
        shellEnabled: true,
        apiKey: 'super-secret-api-token-12345',
      },
    });
    contexts.push(ctx);
    const conn = await connect(ctx);

    try {
      const nodeExe = JSON.stringify(process.execPath);
      const startCmd =
        adapter.kind === 'windows'
          ? `& ${nodeExe} ${JSON.stringify(scriptPath)}`
          : `${nodeExe} ${JSON.stringify(scriptPath)}`;

      const startRes = await conn.call('start_process', { command: startCmd, cwd: dir, waitMs: 3000 });
      expect(startRes.isError).toBeFalsy();
      const started = JSON.parse(startRes.text);
      expect(started.sessionId).toMatch(/^proc_\d+$/);
      expect(started.status).toBe('running');
      expect(started.output).toContain('REPL_READY');

      // Interact and verify secret redaction too
      const interRes = await conn.call('interact_with_process', {
        sessionId: started.sessionId,
        input: 'hello super-secret-api-token-12345',
        waitMs: 2000,
      });
      expect(interRes.isError).toBeFalsy();
      const inter = JSON.parse(interRes.text);
      expect(inter.output).toContain('ECHO:hello');
      expect(inter.output).not.toContain('super-secret-api-token-12345');

      // Read full output from offset 0
      const readRes = await conn.call('read_process_output', {
        sessionId: started.sessionId,
        offset: 0,
      });
      expect(readRes.isError).toBeFalsy();
      const readData = JSON.parse(readRes.text);
      expect(readData.output).toContain('REPL_READY');
      expect(readData.output).toContain('ECHO:hello');

      // List running processes
      const listRes = await conn.call('list_processes', { includeExited: false });
      expect(listRes.isError).toBeFalsy();
      const listed = JSON.parse(listRes.text);
      expect(listed.processes.some((p: { sessionId: string }) => p.sessionId === started.sessionId)).toBe(true);

      // Kill process
      const killRes = await conn.call('kill_process', { sessionId: started.sessionId });
      expect(killRes.isError).toBeFalsy();
      const killed = JSON.parse(killRes.text);
      expect(killed.status).toBe('killed');

      // Unknown sessionId returns NOT_FOUND
      const missingRes = await conn.call('read_process_output', { sessionId: 'proc_99999' });
      expect(missingRes.isError).toBe(true);
      expect(missingRes.structuredContent.error.code).toBe('NOT_FOUND');
    } finally {
      await conn.close();
    }
  });

  it('returns DISABLED when shell execution is off', async () => {
    const conn = await connect(makeContext(fakeAdapter('linux'), { shellEnabled: false }));
    try {
      for (const [tool, args] of [
        ['start_process', { command: 'echo hi' }],
        ['list_processes', {}],
      ] as const) {
        const res = await conn.call(tool, args);
        expect(res.isError).toBe(true);
        expect(res.structuredContent.error.code).toBe('DISABLED');
      }
    } finally {
      await conn.close();
    }
  });
});
