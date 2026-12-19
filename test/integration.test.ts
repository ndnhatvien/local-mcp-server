import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlatformAdapter } from '../src/platform/index.js';
import { connect, makeContext } from './helpers.js';

/**
 * Integration tests: real adapter for this host, real filesystem and processes,
 * driven through an MCP client exactly like a remote AI client would.
 */
const adapter = createPlatformAdapter();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-it-')));
const p = (...parts: string[]) => join(root, ...parts);
let conn: Awaited<ReturnType<typeof connect>>;

beforeAll(async () => {
  conn = await connect(makeContext(adapter, { allowedRoots: [root] }));
});

afterAll(async () => {
  await conn.close();
  rmSync(root, { recursive: true, force: true });
});

async function ok(name: string, args: Record<string, unknown> = {}) {
  const res = await conn.call(name, args);
  expect(res.isError, `${name}: ${res.text}`).toBeFalsy();
  return res.text;
}

describe(`tools on this host (${adapter.kind})`, () => {
  it('get_platform_info reports the detected platform', async () => {
    const info = JSON.parse(await ok('get_platform_info'));
    expect(info.platform.kind).toBe(adapter.kind);
    expect(info.server.allowedRoots).toEqual([root]);
    expect(info.capabilities.archive['tar.gz'].create).not.toBeNull();
    if (adapter.kind === 'wsl') {
      expect(info.platform.wsl.windowsDriveMount).toMatch(/\/c$/);
      expect(info.windowsHomePath).toBeTruthy();
    }
  });

  it('system_info', async () => {
    const info = JSON.parse(await ok('system_info'));
    expect(info.platformKind).toBe(adapter.kind);
    expect(info.cpus).toBeGreaterThan(0);
  });

  it('directory and file write/read tools', async () => {
    await ok('create_directory', { path: p('dir', 'nested') });
    await ok('write_file', { path: p('dir', 'hello.txt'), content: 'Hello from MCP!\nLine 2\nLine 3\nLine 4\nLine 5' });
    await ok('append_to_file', { path: p('dir', 'hello.txt'), content: '\nAppended line' });
    await ok('insert_lines', { path: p('dir', 'hello.txt'), line_number: 2, content: 'Inserted at line 2' });
    await ok('replace_lines', { path: p('dir', 'hello.txt'), start_line: 1, end_line: 1, content: 'Replaced first line' });
    await ok('patch_file', { path: p('dir', 'hello.txt'), search: 'Replaced first line', replace: 'Patched first line' });

    const text = await ok('read_file', { path: p('dir', 'hello.txt') });
    expect(text).toBe('Patched first line\nInserted at line 2\nLine 2\nLine 3\nLine 4\nLine 5\nAppended line');
    expect(await ok('head_file', { path: p('dir', 'hello.txt'), lines: 2 })).toContain('Inserted at line 2');
    expect(await ok('tail_file', { path: p('dir', 'hello.txt'), lines: 1 })).toContain('Appended line');
    expect(await ok('read_file', { path: p('dir', 'hello.txt'), line_start: 2, line_end: 3 })).toContain('Lines 2-3 of 7');

    const info = JSON.parse(await ok('file_info', { path: p('dir', 'hello.txt') }));
    expect(info.type).toBe('file');
    expect(info.lineCount).toBe(7);
    expect(info.permissions.model).toBe(adapter.permissionModel);

    const multi = JSON.parse(await ok('read_multiple_files', { paths: [p('dir', 'hello.txt'), p('missing.txt')] }));
    expect(multi[p('dir', 'hello.txt')].content).toContain('Patched');
    expect(multi[p('missing.txt')].error).toBeTruthy();

    const listing = JSON.parse(await ok('list_directory', { path: p('dir') }));
    expect(listing.entries.map((e: any) => e.name)).toEqual(['nested', 'hello.txt']);
    const tree = JSON.parse(await ok('directory_tree', { path: root, max_depth: 3 }));
    expect(tree.tree[0].name).toBe('dir');
  });

  it('preserves CRLF line endings on line edits', async () => {
    writeFileSync(p('crlf.txt'), 'a\r\nb\r\nc\r\n');
    await ok('insert_lines', { path: p('crlf.txt'), line_number: 2, content: 'X' });
    await ok('replace_lines', { path: p('crlf.txt'), start_line: 4, end_line: 4, content: 'C' });
    expect(readFileSync(p('crlf.txt'), 'utf-8')).toBe('a\r\nX\r\nb\r\nC\r\n');
    const grep = JSON.parse(await ok('grep', { directory: root, pattern: 'X$', is_regex: true, file_pattern: 'crlf.txt' }));
    expect(grep.matches[0]).toMatchObject({ file: 'crlf.txt', line: 2, content: 'X' });
  });

  it('file operations', async () => {
    await ok('copy', { source: p('dir', 'hello.txt'), destination: p('dir', 'copy.txt') });
    await ok('move', { source: p('dir', 'copy.txt'), destination: p('moved', 'moved.txt') });
    expect(JSON.parse(await ok('exists', { path: p('moved', 'moved.txt') }))).toMatchObject({ exists: true, type: 'file' });
    await ok('delete', { path: p('moved', 'moved.txt') });
    expect(JSON.parse(await ok('exists', { path: p('moved', 'moved.txt') })).exists).toBe(false);
    await ok('write_file', { path: p('moved', 'keep.txt'), content: 'x' });
    const res = await conn.call('delete', { path: p('moved') });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error.code).toBe('INVALID_ARGUMENT');
    await ok('delete', { path: p('moved'), recursive: true });
    await ok('create_directory', { path: p('empty-dir') });
    await ok('delete', { path: p('empty-dir') });
  });

  it('search tools', async () => {
    const found = JSON.parse(await ok('find_files', { directory: root, pattern: '*.txt' }));
    expect(found.matches).toContain('dir/hello.txt');
    const grep = JSON.parse(await ok('grep', { directory: root, pattern: 'patched', case_sensitive: false, context_lines: 1 }));
    expect(grep.matches[0]).toMatchObject({ file: 'dir/hello.txt', line: 1 });
    expect(grep.matches[0].context_after).toEqual(['Inserted at line 2']);
  });

  it('permissions and symlinks', async () => {
    const chmodText = await ok('chmod', { path: p('dir', 'hello.txt'), mode: '600' });
    if (adapter.permissionModel === 'posix') expect(chmodText).toContain('effective 0600');
    await ok('chmod', { path: p('dir', 'hello.txt'), mode: '644' });

    const created = await conn.call('create_symlink', { target: p('dir', 'hello.txt'), link_path: p('dir', 'link.txt') });
    if (adapter.kind === 'windows' && created.isError) {
      // File symlinks need Developer Mode / elevation on Windows
      expect(created.structuredContent.error.code).toBe('PRIVILEGE_REQUIRED');
      return;
    }
    expect(created.isError, created.text).toBeFalsy();
    const link = JSON.parse(await ok('read_symlink', { path: p('dir', 'link.txt') }));
    expect(link).toMatchObject({ target: p('dir', 'hello.txt'), isAbsolute: true });
    expect(JSON.parse(await ok('exists', { path: p('dir', 'link.txt') })).type).toBe('symlink');
  });

  it('rejects paths outside the allowed roots', async () => {
    const res = await conn.call('read_file', { path: join(root, '..', 'outside.txt') });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error.code).toBe('ACCESS_DENIED');
  });

  it('archive round trip (tar.gz and zip)', async () => {
    for (const format of ['tar.gz', 'zip'] as const) {
      const ext = format === 'zip' ? 'zip' : 'tar.gz';
      const archive = p(`archive.${ext}`);
      const created = await conn.call('create_archive', { source: p('dir'), output: archive, format });
      if (created.isError && created.structuredContent?.error?.code === 'DEPENDENCY_MISSING') {
        console.warn(`skipping ${format}: ${created.text}`);
        continue;
      }
      expect(created.isError, created.text).toBeFalsy();
      const list = JSON.parse(await ok('list_archive', { archive }));
      expect(list.entries.some((e: string) => e.replace(/\/$/, '') === 'dir/hello.txt')).toBe(true);
      await ok('extract_archive', { archive, destination: p(`out-${format}`) });
      expect(readFileSync(p(`out-${format}`, 'dir', 'hello.txt'), 'utf-8')).toContain('Patched first line');
    }
  });

  it('disk_usage', async () => {
    const du = JSON.parse(await ok('disk_usage', { path: p('dir') }));
    expect(du.pathSizeBytes).toBeGreaterThan(0);
    expect(du.filesystem.totalBytes).toBeGreaterThan(0);
    expect(du.filesystem.usePercent).toMatch(/%$/);
    expect(du.filesystem.mountPoint).not.toBe('unknown');
  });

  it('file_checksum and diff_files', async () => {
    writeFileSync(p('a.txt'), 'one\ntwo\nthree\n');
    writeFileSync(p('b.txt'), 'one\n2\nthree\n');
    const sum = JSON.parse(await ok('file_checksum', { path: p('a.txt'), algorithm: 'md5' }));
    expect(sum.hash).toBe(createHash('md5').update('one\ntwo\nthree\n').digest('hex'));
    const diff = await ok('diff_files', { file_a: p('a.txt'), file_b: p('b.txt') });
    expect(diff).toContain('-two\n+2');
    expect(await ok('diff_files', { file_a: p('a.txt'), file_b: p('a.txt') })).toBe('Files are identical.');
  });

  it('get_env_var', async () => {
    const res = JSON.parse(await ok('get_env_var', { name: 'PATH' }));
    expect(res.exists).toBe(true);
  });

  it('run_command in the default shell', async () => {
    const text = await ok('run_command', { command: 'echo "MCP shell works!"', cwd: root });
    expect(text).toContain('MCP shell works!');
    const fail = await conn.call('run_command', { command: 'exit 3' });
    expect(fail.isError).toBe(true);
    expect(fail.text).toContain('exited with code 3');
  });

  it('run_command honours timeouts', async () => {
    const cmd = adapter.kind === 'windows' ? 'Start-Sleep -Seconds 5' : 'sleep 5';
    const res = await conn.call('run_command', { command: cmd, timeout: 1000 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('timed out');
  });

  it('run_command with an explicit sh shell', async () => {
    if (adapter.kind === 'windows') return;
    expect(await ok('run_command', { command: 'echo "$0"', shell: 'sh' })).toMatch(/sh/);
  });
});

describe.runIf(adapter.kind === 'wsl')('WSL specifics', () => {
  it('accepts Windows-style paths for files on /mnt/c', async () => {
    const mount = adapter.info.wsl!.windowsDriveMount;
    const c = createPlatformAdapter().normalizeInputPath('C:\\Windows');
    expect(c).toBe(`${mount}/Windows`);
  });
});
