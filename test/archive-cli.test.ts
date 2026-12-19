import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinArchiverScript } from '../src/platform/base.js';
import { platformInfo } from './helpers.js';
import { createPlatformAdapter } from '../src/platform/index.js';

/** The pure Node.js archiver (dist/platform/archive-cli.js, built by `npm test`). */
const script = builtinArchiverScript();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-arc-')));
const run = (...args: string[]) => spawnSync(process.execPath, [script!, ...args], { encoding: 'utf-8' });

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(!script)('built-in archiver', () => {
  const src = join(root, 'tài liệu 😀');
  mkdirSync(join(src, 'sub', 'x'.repeat(120)), { recursive: true });
  writeFileSync(join(src, 'ghi chú.txt'), 'Xin chào\r\n');
  writeFileSync(join(src, 'sub', '-dash.bin'), Buffer.from([0, 1, 2, 255]));

  for (const format of ['zip', 'tar.gz']) {
    it(`${format}: round trip with unicode and long names`, () => {
      const archive = join(root, `out.${format}`);
      expect(run('create', format, archive, src).status).toBe(0);
      const list = run('list', format, archive).stdout.split('\n').filter(Boolean);
      expect(list).toContain('tài liệu 😀/ghi chú.txt');
      expect(list).toContain(`tài liệu 😀/sub/${'x'.repeat(120)}/`);
      const dest = join(root, `x-${format}`);
      expect(run('extract', format, archive, dest).status).toBe(0);
      expect(readFileSync(join(dest, 'tài liệu 😀', 'ghi chú.txt'), 'utf-8')).toBe('Xin chào\r\n');
      expect([...readFileSync(join(dest, 'tài liệu 😀', 'sub', '-dash.bin'))]).toEqual([0, 1, 2, 255]);
    });
  }

  it('refuses entries escaping the destination', () => {
    const name = Buffer.alloc(100);
    name.write('../evil.txt');
    const header = Buffer.concat([name, Buffer.alloc(412)]);
    header.write('0000644\0', 100);
    header.write('00000000005\0', 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write('0', 156);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    const tgz = gzipSync(Buffer.concat([header, Buffer.from('pwned'), Buffer.alloc(507), Buffer.alloc(1024)]));
    writeFileSync(join(root, 'slip.tar.gz'), tgz);
    const res = run('extract', 'tar.gz', join(root, 'slip.tar.gz'), join(root, 'slip', 'in'));
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/outside destination/);
    expect(existsSync(join(root, 'slip', 'evil.txt'))).toBe(false);
  });

  it('reports corrupt archives', () => {
    writeFileSync(join(root, 'bad.zip'), 'nope');
    expect(run('list', 'zip', join(root, 'bad.zip')).status).toBe(1);
  });

  it('is the first archive backend on Windows', () => {
    const win = createPlatformAdapter(platformInfo('windows'), { findExecutable: (n) => n, env: { SystemRoot: 'C:\\Windows' } });
    expect(win.planArchive('create', 'tar.gz', { source: 'C:\\a\\b', archive: 'C:\\o.tgz' })).toMatchObject({
      backend: 'node (built-in)',
      spec: { file: process.execPath, args: [script, 'create', 'tar.gz', 'C:\\o.tgz', 'C:\\a\\b'] },
    });
  });
});

