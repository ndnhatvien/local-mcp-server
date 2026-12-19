#!/usr/bin/env node
/**
 * End-to-end tool matrix: spawns the BUILT server (dist/index.js) and calls
 * every tool advertised by tools/list with many path / file / command
 * variants, over stdio and Streamable HTTP (with an API key).
 *
 * Plain Node + @modelcontextprotocol/sdk (no vitest), so it runs anywhere the
 * server runs: macOS, Linux, WSL, native Windows, containers.
 *
 *   node test/e2e/matrix.mjs [--server dist/index.js] [--transport stdio|http|all]
 *                            [--expect-kind linux] [--json out.json] [--filter regex] [--verbose]
 *
 * Every case ends as one of:
 *   pass        behaviour matches the cross-platform contract
 *   limitation  the host cannot do it and the server answered with the documented
 *               structured error / documented fallback (asserted, never skipped)
 *   fail        anything else
 * The run fails if any case fails or if a listed tool has no case.
 */
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const here = dirname(fileURLToPath(import.meta.url));
const { values: opt } = parseArgs({
  options: {
    server: { type: 'string', default: join(here, '..', '..', 'dist', 'index.js') },
    transport: { type: 'string', default: 'all' },
    'expect-kind': { type: 'string' },
    json: { type: 'string' },
    filter: { type: 'string' },
    tmp: { type: 'string' },
    verbose: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
  },
});
const SERVER = resolve(opt.server);
if (!existsSync(SERVER)) {
  console.error(`Server not built: ${SERVER} (run npm run build)`);
  process.exit(2);
}
const isWinHost = process.platform === 'win32';
const API_KEY = 'matrix-secret-token';
const ENV_VALUE = 'tài liệu 😀 $HOME %PATH% & | ;';
const filter = opt.filter ? new RegExp(opt.filter, 'i') : null;

// ─── tiny assertion kit ──────────────────────────────────────────────
class AssertionError extends Error {}
function assert(cond, msg) {
  if (!cond) throw new AssertionError(msg);
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new AssertionError(`${msg}: expected ${e}, got ${a}`);
}
const nl = (s) => s.replace(/\r\n/g, '\n');
/** Git Bash / MSYS print /c/Users/x for C:\Users\x */
const fromMsys = (s) => s.replace(/^\/(?:mnt\/)?([a-z])(\/|$)/i, (_, d) => `${d.toUpperCase()}:\\`).replace(/\//g, '\\');
const ERROR_RE = /^Error \[([A-Z_]+)\]: /;

// ─── minimal archive writers (for zip-slip / tar-slip fixtures) ──────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** Stored (uncompressed) zip with arbitrary entry names, UTF-8 flagged. */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf-8');
    const data = Buffer.from(content);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
/** ustar + gzip with arbitrary names; entries: {name, content?, type?: '0'|'2'|'5', link?} */
function makeTarGz(entries) {
  const blocks = [];
  for (const e of entries) {
    const data = Buffer.from(e.content ?? '');
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100, 'utf-8');
    h.write((e.type === '5' ? '0000755' : '0000644') + '\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136);
    h.write('        ', 148);
    h.write(e.type ?? '0', 156);
    if (e.link) h.write(e.link, 157, 100, 'utf-8');
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

// ─── environment discovery (runner side) ─────────────────────────────
function wslWindowsTemp() {
  if (process.platform !== 'linux' || !(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)) return undefined;
  try {
    const out = execFileSync('cmd.exe', ['/d', '/c', 'echo %TEMP%'], { cwd: '/mnt/c', encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = /^([A-Za-z]):\\(.*)$/.exec(out);
    if (!m) return undefined;
    const linux = `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
    return existsSync(linux) ? { linux, windows: out } : undefined;
  } catch {
    return undefined;
  }
}

function crossDeviceDir(base) {
  if (process.platform !== 'linux') return undefined;
  try {
    const shm = '/dev/shm';
    if (statSync(shm).dev === statSync(base).dev) return undefined;
    const d = realpathSync(mkdtempSync(join(shm, 'mcp-matrix-')));
    return d;
  } catch {
    return undefined;
  }
}

// ─── fixtures ────────────────────────────────────────────────────────
const LONG_SEGMENTS = Array.from({ length: 6 }, (_, i) => `${i}`.repeat(1) + 'd'.repeat(49));
const BIG_SIZE = 12 * 1024 * 1024;

function buildFixtures(base) {
  const R = join(base, 'root');
  const R2 = join(base, 'root2');
  const O = join(base, 'outside');
  const EVIL = join(base, 'root-evil');
  const HOME = join(R, 'home');
  for (const d of [R, R2, O, EVIL, HOME]) mkdirSync(d, { recursive: true });
  const w = (rel, content) => {
    const f = join(R, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, content);
  };
  w('hello.txt', 'Hello\nWorld\n');
  w('lf.txt', 'one\ntwo\nthree\n');
  w('crlf.txt', 'one\r\ntwo\r\nthree\r\n');
  w('bom.txt', '\uFEFFbom first\nsecond\n');
  w('nonl.txt', 'alpha\nbeta');
  w('empty.txt', '');
  w('binary.bin', Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256)));
  w('pixel.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
  w('sub/dir/deep.txt', 'deep\n');
  w('tài liệu/ghi chú.txt', 'Xin chào thế giới\n');
  w('emoji 😀/file 🎉.txt', 'party 🎉\n');
  w('with space/a b.txt', 'spaced\n');
  w('-leading-dash.txt', 'dash\n');
  w('a.b.c.txt', 'dots\n');
  w('.hidden', 'hidden\n');
  w('CaseFile.TXT', 'case\n');
  w('home/note.txt', 'home note\n');
  w(join('long', ...LONG_SEGMENTS, 'file.txt'), 'long path\n');
  w('grep/one.txt', 'needle here\nnothing\nNEEDLE upper\n');
  w('grep/two.md', 'another needle\n');
  w('grep/crlf.txt', 'first\r\nX\r\nlast\r\n');
  w('grep/node_modules/skip.txt', 'needle in node_modules\n');
  w('grep/tiếng việt.txt', 'Xin chào needle\n');
  w('find/a.ts', '');
  w('find/b.js', '');
  w('find/c.txt', '');
  w('find/nested/d.ts', '');
  w('find/test_1.py', '');
  // big file (> 10 MB read limit)
  const line = 'the quick brown fox jumps over the lazy dog 0123456789\n';
  const big = Buffer.alloc(BIG_SIZE, line);
  writeFileSync(join(R, 'big.txt'), big);
  writeFileSync(join(O, 'secret.txt'), 'TOP SECRET\n');
  writeFileSync(join(EVIL, 'x.txt'), 'evil sibling\n');
  writeFileSync(join(R2, 'second.txt'), 'second root\n');

  // links pointing outside the root
  const links = { fileSymlinks: true, dirLinkType: 'symlink' };
  try {
    symlinkSync(O, join(R, 'escape-dir'), isWinHost ? 'junction' : 'dir');
    links.dirLinkType = isWinHost ? 'junction' : 'symlink';
  } catch (e) {
    links.dirLinkError = e.message;
  }
  try {
    symlinkSync(join(O, 'secret.txt'), join(R, 'escape-link'), 'file');
    symlinkSync(join(O, 'not-yet.txt'), join(R, 'dangling-out'), 'file');
    symlinkSync(join(R, 'hello.txt'), join(R, 'inner-link'), 'file');
  } catch (e) {
    links.fileSymlinks = false;
    links.fileLinkError = e.message;
  }
  // archive attack fixtures
  const slip = join(R, 'slip');
  mkdirSync(slip, { recursive: true });
  writeFileSync(
    join(slip, 'zipslip.zip'),
    makeZip([
      ['ok.txt', 'fine\n'],
      ['../evil-zip.txt', 'pwned\n'],
      ['sub/../../evil-zip2.txt', 'pwned\n'],
      ['..\\evil-zip-bs.txt', 'pwned\n'],
    ])
  );
  writeFileSync(join(slip, 'tarslip.tar.gz'), makeTarGz([{ name: 'ok.txt', content: 'fine\n' }, { name: '../evil-tar.txt', content: 'pwned\n' }]));
  writeFileSync(
    join(slip, 'tarlink.tar.gz'),
    makeTarGz([
      { name: 'lnk', type: '2', link: O },
      { name: 'lnk/through-link.txt', content: 'pwned\n' },
    ])
  );
  writeFileSync(join(slip, 'corrupt.zip'), 'this is not a zip file');
  writeFileSync(join(slip, 'unicode-made.zip'), makeZip([['tài liệu/ghi chú.txt', 'Xin chào\n'], ['emoji 😀/🎉.txt', 'party\n']]));
  return { R, R2, O, EVIL, HOME, links };
}

// ─── server connections ──────────────────────────────────────────────
function serverEnv(home) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^MCP_|^PORT$/i.test(k)) delete env[k];
  env.HOME = home;
  env.USERPROFILE = home;
  env.MCP_E2E_VAR = ENV_VALUE;
  return env;
}

async function connectStdio(roots, extraArgs, home, cwd) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, '--stdio', ...extraArgs, ...roots],
    cwd,
    env: serverEnv(home),
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (d) => (stderr += d));
  const client = new Client({ name: 'matrix', version: '1.0.0' });
  await client.connect(transport);
  return { client, transportName: 'stdio', close: () => client.close(), stderr: () => stderr };
}

async function startHttpServer(roots, extraArgs, home, cwd) {
  const child = spawn(process.execPath, [SERVER, '--transport', 'http', '--port', '0', '--host', '127.0.0.1', '--api-key', API_KEY, ...extraArgs, ...roots], {
    cwd,
    env: serverEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buf = '';
  const port = await new Promise((done, fail) => {
    const t = setTimeout(() => fail(new Error('HTTP server did not start: ' + buf)), 20_000);
    child.stderr.on('data', (d) => {
      buf += d;
      const m = /MCP_HTTP_LISTENING port=(\d+)/.exec(buf);
      if (m) {
        clearTimeout(t);
        done(Number(m[1]));
      }
    });
    child.on('exit', (code) => fail(new Error(`HTTP server exited (${code}): ${buf}`)));
  });
  return { child, url: `http://127.0.0.1:${port}` };
}

async function connectHttp(url) {
  const client = new Client({ name: 'matrix-http', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${API_KEY}` } } })
  );
  return { client, transportName: 'http', close: () => client.close() };
}

function wrap(conn, errorsSeen) {
  return async function call(name, args = {}) {
    let res;
    try {
      res = await conn.client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
    } catch (e) {
      const out = { isError: true, protocolError: true, text: String(e?.message ?? e), content: [] };
      errorsSeen.push({ name, ...out });
      return out;
    }
    const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
    const out = { ...res, text };
    if (res.isError) errorsSeen.push({ name, text, structuredContent: res.structuredContent });
    return out;
  };
}

// ─── results ─────────────────────────────────────────────────────────
const results = [];
const coveredTools = new Set();
async function runCase(group, tools, name, fn, ctx) {
  const full = `[${group}] ${tools.join(',')}: ${name}`;
  if (filter && !filter.test(full)) return;
  for (const t of tools) coveredTools.add(t);
  let limitation;
  const started = Date.now();
  try {
    await fn({ limit: (reason) => (limitation = reason), ...ctx });
    results.push({ group, tools, name, status: limitation ? 'limitation' : 'pass', detail: limitation, ms: Date.now() - started });
  } catch (e) {
    results.push({ group, tools, name, status: 'fail', detail: e instanceof AssertionError ? e.message : e?.stack ?? String(e), ms: Date.now() - started });
  }
  const r = results[results.length - 1];
  if (opt.verbose || r.status === 'fail') {
    console.log(`${r.status === 'pass' ? 'PASS' : r.status === 'limitation' ? 'LIMIT' : 'FAIL'} ${full}${r.detail ? `\n      ${r.detail.split('\n').join('\n      ')}` : ''}`);
  }
}

// ─── the suite ───────────────────────────────────────────────────────
/**
 * Build the list of cases. `env` holds platform facts from get_platform_info.
 * Each case: [tools, name, async fn]. Assertions use helpers bound to `call`.
 */
function defineCases(env, fx, call) {
  const { kind } = env;
  const { R, R2, O, EVIL, HOME } = fx;
  const win = kind === 'windows';
  const posix = !win;
  const P = (...parts) => join(R, ...parts);
  const cases = [];
  const t = (tools, name, fn) => cases.push([Array.isArray(tools) ? tools : [tools], name, fn]);

  const ok = async (name, args) => {
    const res = await call(name, args);
    assert(!res.isError, `${name}(${JSON.stringify(args)}) failed: ${res.text}`);
    return res.text;
  };
  const okJson = async (name, args) => JSON.parse(await ok(name, args));
  const err = async (name, args, codes) => {
    const res = await call(name, args);
    const list = Array.isArray(codes) ? codes : [codes];
    assert(res.isError, `${name}(${JSON.stringify(args)}) expected error ${list.join('|')}, got success: ${res.text.slice(0, 300)}`);
    const m = ERROR_RE.exec(res.text);
    assert(m, `${name}: error text not in 'Error [CODE]:' form: ${res.text.slice(0, 300)}`);
    assert(res.structuredContent?.error?.code === m[1], `${name}: structuredContent.error.code (${res.structuredContent?.error?.code}) != ${m[1]}`);
    assert(list.includes(m[1]), `${name}(${JSON.stringify(args)}): expected ${list.join('|')}, got ${m[1]}: ${res.text.slice(0, 300)}`);
    return res;
  };
  const denied = (name, args) => err(name, args, 'ACCESS_DENIED');
  const exists = async (p) => (await okJson('exists', { path: p })).exists;

  // Path spellings of R accepted on this platform → each must resolve to R
  const rootSpellings = [['absolute', R], ['trailing separator', R + sep]];
  if (win) {
    const fwd = R.replace(/\\/g, '/');
    rootSpellings.push(
      ['forward slashes', fwd],
      ['lowercase drive c:/', R[0].toLowerCase() + fwd.slice(1)],
      ['UPPERCASE path (case-insensitive)', R.toUpperCase()],
      ['lowercase path', R.toLowerCase()],
      ['mixed separators', R.split('\\').map((s, i) => (i ? (i % 2 ? '/' : '\\') + s : s)).join('')],
      ['MSYS /c/... style', '/' + R[0].toLowerCase() + fwd.slice(2)],
      ['WSL /mnt/c/... style', '/mnt/' + R[0].toLowerCase() + fwd.slice(2)]
    );
  }

  // ── platform / system ──────────────────────────────────────────
  t('get_platform_info', 'reports kind, roots and capabilities', async () => {
    const info = await okJson('get_platform_info', {});
    if (opt['expect-kind']) eq(info.platform.kind, opt['expect-kind'], 'platform kind');
    assert(['macos', 'linux', 'wsl', 'windows'].includes(info.platform.kind), 'kind');
    assert(info.server.allowedRoots.length >= 2, 'roots');
    assert(info.capabilities.archive['tar.gz'], 'archive caps');
    eq(info.platform.pathSeparator, win ? '\\' : '/', 'separator');
    if (kind === 'wsl') assert(info.windowsHomePath && info.platform.wsl.windowsDriveMount, 'wsl extras');
    if (win) assert(info.systemRoot, 'windows extras');
  });
  t('system_info', 'returns host facts consistent with platform info', async () => {
    const s = await okJson('system_info', {});
    eq(s.platformKind, kind, 'platformKind');
    assert(s.cpus > 0, 'cpus');
    eq(s.homeDir, HOME, 'homeDir follows HOME/USERPROFILE');
    eq(s.defaultCommandShell, env.defaultShell, 'default shell');
  });

  // ── list_directory ──────────────────────────────────────────────
  for (const [label, spelling] of rootSpellings) {
    t('list_directory', `root spelled as ${label}`, async () => {
      const l = await okJson('list_directory', { path: spelling });
      assert(l.entries.some((e) => e.name === 'hello.txt'), 'hello.txt listed');
      assert(win ? l.path.toLowerCase() === R.toLowerCase() : l.path === R, `reported path ${l.path}`);
    });
  }
  t('list_directory', 'relative "." and "sub" resolve against first root', async () => {
    eq((await okJson('list_directory', { path: '.' })).path, R, '.');
    eq((await okJson('list_directory', { path: 'sub' })).entries.map((e) => e.name), ['dir'], 'sub');
    eq((await okJson('list_directory', { path: './sub/dir/' })).entries.map((e) => e.name), ['deep.txt'], './sub/dir/');
  });
  t('list_directory', '"~" and "~/" expand to the (sandboxed) home', async () => {
    eq((await okJson('list_directory', { path: '~' })).entries.map((e) => e.name), ['note.txt'], '~');
    eq((await okJson('list_directory', { path: win ? '~\\' : '~/' })).path, HOME, '~/');
  });
  t('list_directory', 'second allowed root', async () => {
    eq((await okJson('list_directory', { path: R2 })).entries.map((e) => e.name), ['second.txt'], 'root2');
  });
  t('list_directory', 'unicode, emoji and space directory names', async () => {
    eq((await okJson('list_directory', { path: P('tài liệu') })).entries.map((e) => e.name), ['ghi chú.txt'], 'vi');
    eq((await okJson('list_directory', { path: P('emoji 😀') })).entries.map((e) => e.name), ['file 🎉.txt'], 'emoji');
    eq((await okJson('list_directory', { path: P('with space') })).entries.map((e) => e.name), ['a b.txt'], 'space');
  });
  t('list_directory', 'show_hidden and filter_type', async () => {
    const plain = await okJson('list_directory', { path: R });
    assert(!plain.entries.some((e) => e.name === '.hidden'), 'hidden excluded');
    const all = await okJson('list_directory', { path: R, show_hidden: true });
    assert(all.entries.some((e) => e.name === '.hidden'), 'hidden included');
    const dirs = await okJson('list_directory', { path: R, filter_type: 'directory' });
    assert(dirs.entries.every((e) => e.type === 'directory') && dirs.entries.some((e) => e.name === 'sub'), 'dirs only');
    const files = await okJson('list_directory', { path: R, filter_type: 'file' });
    assert(files.entries.every((e) => e.type === 'file') && files.entries.some((e) => e.name === 'hello.txt'), 'files only');
  });
  t('list_directory', 'symlinks inside root are reported as symlink entries', async ({ limit }) => {
    const l = await okJson('list_directory', { path: R });
    const e = l.entries.find((x) => x.name === 'escape-dir');
    assert(e && e.type === 'symlink', `escape-dir type ${e?.type}`);
    if (!fx.links.fileSymlinks) limit(`file symlinks could not be created on this host (${fx.links.fileLinkError})`);
  });
  t('list_directory', 'very long path (> 260 chars)', async () => {
    const p = P('long', ...LONG_SEGMENTS);
    assert(p.length > 260, 'fixture path length');
    eq((await okJson('list_directory', { path: p })).entries.map((e) => e.name), ['file.txt'], 'long');
  });
  t('list_directory', 'non-existent path → NOT_FOUND', () => err('list_directory', { path: P('nope') }, 'NOT_FOUND'));
  t('list_directory', 'file instead of directory → INVALID_ARGUMENT', () => err('list_directory', { path: P('hello.txt') }, 'INVALID_ARGUMENT'));
  t('list_directory', '".." traversal escaping root → ACCESS_DENIED', async () => {
    await denied('list_directory', { path: P('sub', '..', '..', 'outside') });
    await denied('list_directory', { path: '../outside' });
    await denied('list_directory', { path: win ? '..\\outside' : '../outside' });
  });
  t('list_directory', 'absolute path outside root → ACCESS_DENIED', async () => {
    await denied('list_directory', { path: O });
    await denied('list_directory', { path: EVIL }); // sibling sharing the root's prefix
    await denied('list_directory', { path: win ? 'C:\\' : '/' });
  });
  t('list_directory', `${fx.links.dirLinkType} pointing outside root → ACCESS_DENIED`, () => denied('list_directory', { path: P('escape-dir') }));

  // ── create_directory ────────────────────────────────────────────
  t('create_directory', 'nested, unicode, idempotent, trailing separator, relative, ~', async () => {
    await ok('create_directory', { path: P('mk', 'a', 'b', 'c') });
    await ok('create_directory', { path: P('mk', 'a', 'b', 'c') });
    await ok('create_directory', { path: P('mk', 'thư mục 😀') + sep });
    await ok('create_directory', { path: 'mk/relative' });
    await ok('create_directory', { path: '~/made-in-home' });
    for (const d of [P('mk', 'a', 'b', 'c'), P('mk', 'thư mục 😀'), P('mk', 'relative'), join(HOME, 'made-in-home')]) {
      assert(statSync(d).isDirectory(), `created ${d}`);
    }
  });
  t('create_directory', 'path is an existing file → ALREADY_EXISTS', () => err('create_directory', { path: P('hello.txt') }, ['ALREADY_EXISTS', 'INVALID_ARGUMENT']));
  t('create_directory', 'outside root / through escaping link → ACCESS_DENIED', async () => {
    await denied('create_directory', { path: join(O, 'newdir') });
    await denied('create_directory', { path: P('escape-dir', 'newdir') });
    await denied('create_directory', { path: P('..', 'outside', 'x') });
    assert(!existsSync(join(O, 'newdir')), 'nothing created outside');
  });

  // ── directory_tree ──────────────────────────────────────────────
  t('directory_tree', 'depth limits, hidden, unicode names', async () => {
    const t1 = await okJson('directory_tree', { path: P('sub'), max_depth: 1 });
    eq(t1.tree.map((n) => [n.name, n.children?.length ?? 0]), [['dir', 0]], 'depth 1');
    const t2 = await okJson('directory_tree', { path: P('sub'), max_depth: 2 });
    eq(t2.tree[0].children.map((n) => n.name), ['deep.txt'], 'depth 2');
    const full = await okJson('directory_tree', { path: R, max_depth: 2, show_hidden: true });
    assert(full.tree.some((n) => n.name === '.hidden'), 'hidden');
    const vi = full.tree.find((n) => n.name === 'tài liệu');
    eq(vi?.children?.map((n) => n.name), ['ghi chú.txt'], 'unicode child');
  });
  t('directory_tree', 'does not follow links out of the root', async () => {
    const tree = await okJson('directory_tree', { path: R, max_depth: 3 });
    const link = tree.tree.find((n) => n.name === 'escape-dir');
    assert(link && link.type === 'symlink' && !link.children, 'escape-dir not expanded');
    await denied('directory_tree', { path: P('escape-dir') });
  });
  t('directory_tree', 'file path → INVALID_ARGUMENT; missing → NOT_FOUND', async () => {
    await err('directory_tree', { path: P('hello.txt') }, 'INVALID_ARGUMENT');
    await err('directory_tree', { path: P('missing') }, 'NOT_FOUND');
  });
  t('directory_tree', 'max_depth out of schema range is rejected', async () => {
    const res = await call('directory_tree', { path: R, max_depth: 99 });
    assert(res.isError && /validation|invalid/i.test(res.text), `schema rejection: ${res.text}`);
  });

  // ── read_file ───────────────────────────────────────────────────
  t('read_file', 'absolute, relative, ~, unicode, emoji, space, leading dash, dots', async () => {
    eq(nl(await ok('read_file', { path: P('hello.txt') })), 'Hello\nWorld\n', 'abs');
    eq(await ok('read_file', { path: 'hello.txt' }), 'Hello\nWorld\n', 'relative');
    eq(await ok('read_file', { path: './sub/../hello.txt' }), 'Hello\nWorld\n', 'relative with ..');
    eq(await ok('read_file', { path: '~/note.txt' }), 'home note\n', '~');
    eq(await ok('read_file', { path: P('tài liệu', 'ghi chú.txt') }), 'Xin chào thế giới\n', 'vi');
    eq(await ok('read_file', { path: P('emoji 😀', 'file 🎉.txt') }), 'party 🎉\n', 'emoji');
    eq(await ok('read_file', { path: P('with space', 'a b.txt') }), 'spaced\n', 'space');
    eq(await ok('read_file', { path: '-leading-dash.txt' }), 'dash\n', 'dash');
    eq(await ok('read_file', { path: P('a.b.c.txt') }), 'dots\n', 'dots');
    eq(await ok('read_file', { path: P('long', ...LONG_SEGMENTS, 'file.txt') }), 'long path\n', 'long path');
  });
  t('read_file', 'Unicode NFC vs NFD spelling of a name', async ({ limit }) => {
    const nfd = P('tài liệu', 'ghi chú.txt').normalize('NFD');
    const res = await call('read_file', { path: nfd });
    if (res.isError) {
      eq(ERROR_RE.exec(res.text)?.[1], 'NOT_FOUND', 'NFD lookup error code');
      limit('file system does not normalize Unicode: an NFD spelling of an NFC name is a different path (NOT_FOUND)');
    }
  });
  for (const [label, spelling] of rootSpellings.slice(1)) {
    t('read_file', `root spelled as ${label}`, async () => {
      const sepChar = spelling.includes('/') ? '/' : '\\';
      const file = spelling + (/[\\/]$/.test(spelling) ? '' : sepChar) + 'hello.txt';
      eq(nl(await ok('read_file', { path: file })), 'Hello\nWorld\n', file);
    });
  }
  t('read_file', 'case variation of file name', async () => {
    const res = await call('read_file', { path: P('casefile.txt') });
    if (win) eq(res.text, 'case\n', 'case-insensitive on Windows');
    else if (res.isError) eq(ERROR_RE.exec(res.text)?.[1], 'NOT_FOUND', 'case-sensitive host');
    else eq(res.text, 'case\n', 'case-insensitive file system (e.g. APFS)');
  });
  t('read_file', 'line ranges (inside, past EOF, single line)', async () => {
    const a = await ok('read_file', { path: P('lf.txt'), line_start: 2, line_end: 3 });
    eq(a, 'Lines 2-3 of 3:\n    2 | two\n    3 | three', 'range');
    const b = await ok('read_file', { path: P('lf.txt'), line_start: 3, line_end: 99 });
    eq(b, 'Lines 3-3 of 3:\n    3 | three', 'past EOF');
    const c = await ok('read_file', { path: P('crlf.txt'), line_start: 1, line_end: 1 });
    eq(c, 'Lines 1-1 of 3:\n    1 | one', 'CRLF range has no stray \\r');
    const d = await ok('read_file', { path: P('nonl.txt'), line_start: 2 });
    eq(d, 'Lines 2-2 of 2:\n    2 | beta', 'no trailing newline');
    const e = await ok('read_file', { path: P('bom.txt'), line_start: 1, line_end: 1 });
    eq(e, 'Lines 1-1 of 2:\n    1 | bom first', 'BOM stripped in line view');
  });
  t('read_file', 'line_start > line_end → INVALID_ARGUMENT', () => err('read_file', { path: P('lf.txt'), line_start: 3, line_end: 1 }, 'INVALID_ARGUMENT'));
  t('read_file', 'CRLF, BOM and empty files are returned verbatim', async () => {
    eq(await ok('read_file', { path: P('crlf.txt') }), 'one\r\ntwo\r\nthree\r\n', 'crlf');
    eq(await ok('read_file', { path: P('bom.txt') }), '\uFEFFbom first\nsecond\n', 'bom kept in raw read');
    eq(await ok('read_file', { path: P('empty.txt') }), '', 'empty');
  });
  t('read_file', 'binary file: base64 / hex / latin1 round-trip, utf-8 lossy', async () => {
    const raw = readFileSync(P('binary.bin'));
    eq(await ok('read_file', { path: P('binary.bin'), encoding: 'base64' }), raw.toString('base64'), 'base64');
    eq(await ok('read_file', { path: P('binary.bin'), encoding: 'hex' }), raw.toString('hex'), 'hex');
    eq(await ok('read_file', { path: P('binary.bin'), encoding: 'latin1' }), raw.toString('latin1'), 'latin1');
    const u = await ok('read_file', { path: P('binary.bin') });
    assert(u.includes('\uFFFD'), 'utf-8 read of binary contains replacement chars');
  });
  t('read_file', `large file (${BIG_SIZE >> 20} MB > 10 MB limit) → INVALID_ARGUMENT, line range still works`, async () => {
    const res = await err('read_file', { path: P('big.txt') }, 'INVALID_ARGUMENT');
    assert(/too large/i.test(res.text), 'mentions size');
    const part = await ok('read_file', { path: P('big.txt'), line_start: 2, line_end: 3 });
    assert(/^Lines 2-3 (?:of \d+|\(stopped early;[^)]+\)):\n    2 \| the quick brown fox/.test(part), `range on big file: ${part.slice(0, 120)}`);
  });
  t('read_image', 'returns a PNG image block and validates access', async () => {
    const res = await call('read_image', { path: P('pixel.png') });
    assert(!res.isError, `read_image failed: ${res.text}`);
    const img = res.content.find((c) => c.type === 'image');
    assert(img && img.mimeType === 'image/png', 'PNG image block');
    eq(img.data, readFileSync(P('pixel.png')).toString('base64'), 'image bytes');
    await err('read_image', { path: P('hello.txt') }, 'INVALID_ARGUMENT');
    await err('read_image', { path: P('big.txt') }, 'INVALID_ARGUMENT');
    await denied('read_image', { path: join(O, 'secret.txt') });
  });
  t('read_file', 'directory instead of file → INVALID_ARGUMENT', () => err('read_file', { path: P('sub') }, 'INVALID_ARGUMENT'));
  t('read_file', 'non-existent → NOT_FOUND', async () => {
    await err('read_file', { path: P('nope.txt') }, 'NOT_FOUND');
    await err('read_file', { path: P('hello.txt', 'child') }, ['NOT_FOUND', 'INVALID_ARGUMENT']);
  });
  t('read_file', 'traversal / outside / prefix sibling → ACCESS_DENIED', async () => {
    await denied('read_file', { path: P('..', 'outside', 'secret.txt') });
    await denied('read_file', { path: '../outside/secret.txt' });
    await denied('read_file', { path: join(O, 'secret.txt') });
    await denied('read_file', { path: join(EVIL, 'x.txt') });
    await denied('read_file', { path: P('sub', 'dir', '..', '..', '..', 'outside', 'secret.txt') });
  });
  t('read_file', 'symlink/junction pointing outside → ACCESS_DENIED', async ({ limit }) => {
    await denied('read_file', { path: P('escape-dir', 'secret.txt') });
    if (fx.links.fileSymlinks) await denied('read_file', { path: P('escape-link') });
    else limit(`file symlink fixture unavailable (${fx.links.fileLinkError}); junction case verified`);
  });
  t('read_file', 'symlink inside root is followed', async ({ limit }) => {
    if (!fx.links.fileSymlinks) return limit('file symlinks need Developer Mode/admin on Windows');
    eq(nl(await ok('read_file', { path: P('inner-link') })), 'Hello\nWorld\n', 'inner link');
  });
  if (win) {
    t('read_file', 'Windows: UNC / \\\\?\\ / drive-relative spellings never widen the sandbox', async ({ limit }) => {
      await denied('read_file', { path: '\\\\localhost\\C$\\Windows\\win.ini' });
      await denied('read_file', { path: '\\\\wsl.localhost\\Ubuntu\\etc\\passwd' });
      await denied('read_file', { path: 'x:evil.txt' });
      const res = await call('read_file', { path: '\\\\?\\' + P('hello.txt') });
      if (res.isError) {
        eq(ERROR_RE.exec(res.text)?.[1], 'ACCESS_DENIED', '\\\\?\\ prefix');
        limit('\\\\?\\-prefixed (verbatim) paths are not matched against roots and are denied');
      }
    });
  }
  if (kind === 'linux' || kind === 'macos') {
    t('read_file', 'POSIX: Windows-style path is just a (missing) relative name inside the root', async () => {
      await err('read_file', { path: 'C:\\Windows\\win.ini' }, 'NOT_FOUND');
      await err('read_file', { path: '\\\\wsl.localhost\\Ubuntu\\etc\\passwd' }, 'NOT_FOUND');
    });
  }

  // ── file_info ───────────────────────────────────────────────────
  t('file_info', 'file, directory, unicode, empty, line counts', async () => {
    const f = await okJson('file_info', { path: P('lf.txt') });
    eq([f.type, f.size, f.lineCount, f.extension], ['file', 14, 3, '.txt'], 'lf.txt');
    eq((await okJson('file_info', { path: P('crlf.txt') })).lineCount, 3, 'crlf lineCount');
    eq((await okJson('file_info', { path: P('nonl.txt') })).lineCount, 2, 'no trailing newline lineCount');
    const d = await okJson('file_info', { path: P('sub') });
    eq(d.type, 'directory', 'dir');
    const u = await okJson('file_info', { path: P('tài liệu', 'ghi chú.txt') });
    eq(u.name, 'ghi chú.txt', 'unicode name');
    eq((await okJson('file_info', { path: P('empty.txt') })).size, 0, 'empty');
    eq(f.permissions.model, win ? 'windows-readonly-attribute' : 'posix', 'permission model');
  });
  t('file_info', 'missing → NOT_FOUND; outside / escaping link → ACCESS_DENIED', async () => {
    await err('file_info', { path: P('missing') }, 'NOT_FOUND');
    await denied('file_info', { path: O });
    await denied('file_info', { path: P('escape-dir') });
  });

  // ── read_multiple_files ─────────────────────────────────────────
  t('read_multiple_files', 'mix of ok / missing / outside / unicode / relative', async () => {
    const paths = [P('hello.txt'), 'lf.txt', P('tài liệu', 'ghi chú.txt'), P('missing.txt'), join(O, 'secret.txt'), P('escape-dir', 'secret.txt'), P('sub')];
    const r = await okJson('read_multiple_files', { paths });
    eq(nl(r[paths[0]].content), 'Hello\nWorld\n', 'abs');
    eq(r['lf.txt'].content, 'one\ntwo\nthree\n', 'relative');
    eq(r[paths[2]].content, 'Xin chào thế giới\n', 'unicode');
    eq(r[paths[3]].code, 'NOT_FOUND', 'missing code');
    eq(r[paths[4]].code, 'ACCESS_DENIED', 'outside code');
    eq(r[paths[5]].code, 'ACCESS_DENIED', 'link code');
    eq(r[paths[6]].code, 'INVALID_ARGUMENT', 'dir code');
    assert(!JSON.stringify(r).includes('TOP SECRET'), 'no secret leaked');
  });
  t('read_multiple_files', 'more than 20 paths is rejected by the schema', async () => {
    const res = await call('read_multiple_files', { paths: Array(21).fill('hello.txt') });
    assert(res.isError && /validation|invalid|too_big|20/i.test(res.text), res.text);
  });
  t('read_multiple_files', 'large file entry reports INVALID_ARGUMENT', async () => {
    const r = await okJson('read_multiple_files', { paths: [P('big.txt')] });
    eq(r[P('big.txt')].code, 'INVALID_ARGUMENT', 'big');
  });

  // ── head_file / tail_file ───────────────────────────────────────
  const lineCases = [
    ['lf.txt', ['one', 'two', 'three']],
    ['crlf.txt', ['one', 'two', 'three']],
    ['nonl.txt', ['alpha', 'beta']],
    ['bom.txt', ['bom first', 'second']],
  ];
  const fmt = (lines, start) => lines.map((l, i) => `${String(start + i).padStart(5)} | ${l}`).join('\n');
  for (const [file, lines] of lineCases) {
    t('head_file', `${file}: first 2 lines`, async () => {
      eq(await ok('head_file', { path: P(file), lines: 2 }), `First 2 of ${lines.length} lines:\n${fmt(lines.slice(0, 2), 1)}`, file);
    });
    t('tail_file', `${file}: last line`, async () => {
      eq(await ok('tail_file', { path: P(file), lines: 1 }), `Last 1 of ${lines.length} lines:\n${fmt(lines.slice(-1), lines.length)}`, file);
    });
  }
  t(['head_file', 'tail_file'], 'more lines than the file has, default count, empty file', async () => {
    eq(await ok('head_file', { path: P('lf.txt'), lines: 100 }), `First 3 of 3 lines:\n${fmt(['one', 'two', 'three'], 1)}`, 'head 100');
    eq(await ok('tail_file', { path: P('lf.txt') }), `Last 3 of 3 lines:\n${fmt(['one', 'two', 'three'], 1)}`, 'tail default');
    eq(await ok('head_file', { path: P('empty.txt') }), 'First 0 of 0 lines:\n', 'head empty');
    eq(await ok('tail_file', { path: P('empty.txt') }), 'Last 0 of 0 lines:\n', 'tail empty');
  });
  t(['head_file', 'tail_file'], `large ${BIG_SIZE >> 20} MB file is streamed`, async () => {
    const h = await ok('head_file', { path: P('big.txt'), lines: 2 });
    assert(/^First 2 (?:of \d+ lines|lines \(stopped early;[^)]+\)):\n    1 \| the quick/.test(h), h.slice(0, 100));
    const tl = await ok('tail_file', { path: P('big.txt'), lines: 1 });
    assert(/^Last 1 of \d+ lines:\n\s*\d+ \| the quick/.test(tl), tl.slice(0, 100));
  });
  t(['head_file', 'tail_file'], 'unicode path; dir → INVALID_ARGUMENT; outside → ACCESS_DENIED; missing → NOT_FOUND', async () => {
    assert((await ok('head_file', { path: P('emoji 😀', 'file 🎉.txt') })).includes('party 🎉'), 'emoji');
    await err('head_file', { path: P('sub') }, 'INVALID_ARGUMENT');
    await err('tail_file', { path: P('sub') }, 'INVALID_ARGUMENT');
    await denied('tail_file', { path: join(O, 'secret.txt') });
    await err('head_file', { path: P('none.txt') }, 'NOT_FOUND');
  });

  // ── write_file ──────────────────────────────────────────────────
  t('write_file', 'absolute, relative, ~, unicode/emoji/space/dash names, parents created', async () => {
    const targets = [
      [P('w', 'abs.txt'), P('w', 'abs.txt')],
      ['w/rel.txt', P('w', 'rel.txt')],
      ['~/w-home.txt', join(HOME, 'w-home.txt')],
      [P('w', 'thư mục', 'tệp ghi chú.txt'), P('w', 'thư mục', 'tệp ghi chú.txt')],
      [P('w', '😀 dir', '🎉 file.txt'), P('w', '😀 dir', '🎉 file.txt')],
      [P('w', 'new parent', 'deep er', 'x y.txt'), P('w', 'new parent', 'deep er', 'x y.txt')],
      ['-w-dash.txt', P('-w-dash.txt')],
    ];
    for (const [input, real] of targets) {
      await ok('write_file', { path: input, content: `content of ${basename(real)}` });
      eq(readFileSync(real, 'utf-8'), `content of ${basename(real)}`, input);
    }
  });
  t('write_file', 'content bytes are preserved exactly (CRLF, BOM, no newline, unicode, empty)', async () => {
    const samples = { 'crlf-w.txt': 'a\r\nb\r\n', 'bom-w.txt': '\uFEFFbom\n', 'nonl-w.txt': 'x', 'uni-w.txt': 'Tiếng Việt 😀\n', 'empty-w.txt': '' };
    for (const [name, content] of Object.entries(samples)) {
      await ok('write_file', { path: P('w', name), content });
      eq(readFileSync(P('w', name), 'utf-8'), content, name);
    }
  });
  t('write_file', 'large content (2 MB) over this transport', async () => {
    const content = 'x'.repeat(2 * 1024 * 1024);
    await ok('write_file', { path: P('w', 'large.txt'), content });
    eq(statSync(P('w', 'large.txt')).size, content.length, 'size');
  });
  t('write_file', 'overwrite existing; create_parents=false into missing dir → NOT_FOUND', async () => {
    await ok('write_file', { path: P('w', 'abs.txt'), content: 'overwritten' });
    eq(readFileSync(P('w', 'abs.txt'), 'utf-8'), 'overwritten', 'overwrite');
    await err('write_file', { path: P('w', 'no-such-dir', 'f.txt'), content: 'x', create_parents: false }, 'NOT_FOUND');
  });
  t('write_file', 'target is a directory → INVALID_ARGUMENT', () => err('write_file', { path: P('sub'), content: 'x' }, 'INVALID_ARGUMENT'));
  t('write_file', 'trailing separator writes the named file', async () => {
    await ok('write_file', { path: P('w', 'trail.txt') + sep, content: 't' });
    eq(readFileSync(P('w', 'trail.txt'), 'utf-8'), 't', 'trailing sep');
  });
  t('write_file', 'backslash in a name', async () => {
    await ok('write_file', { path: P('w') + '/back\\slash.txt', content: 'b' });
    if (win) eq(readFileSync(P('w', 'back', 'slash.txt'), 'utf-8'), 'b', 'separator on Windows');
    else eq(readFileSync(join(P('w'), 'back\\slash.txt'), 'utf-8'), 'b', 'literal on POSIX');
  });
  t('write_file', 'escapes: .., outside, sibling prefix, escaping dir link, escaping/dangling file links → ACCESS_DENIED', async ({ limit }) => {
    await denied('write_file', { path: P('..', 'outside', 'w1.txt'), content: 'x' });
    await denied('write_file', { path: join(O, 'w2.txt'), content: 'x' });
    await denied('write_file', { path: join(EVIL, 'w3.txt'), content: 'x' });
    await denied('write_file', { path: P('escape-dir', 'w4.txt'), content: 'x' });
    if (fx.links.fileSymlinks) {
      await denied('write_file', { path: P('escape-link'), content: 'x' });
      await denied('write_file', { path: P('dangling-out'), content: 'x' });
      await denied('append_to_file', { path: P('dangling-out'), content: 'x' });
    } else limit('file symlink fixtures unavailable; junction escape verified');
    for (const f of ['w1.txt', 'w2.txt', 'w4.txt', 'not-yet.txt']) assert(!existsSync(join(O, f)), `nothing written outside (${f})`);
    eq(readFileSync(join(O, 'secret.txt'), 'utf-8'), 'TOP SECRET\n', 'secret untouched');
  });
  if (win) {
    t('write_file', 'Windows: read-only attribute → PERMISSION_DENIED', async () => {
      await ok('write_file', { path: P('w', 'ro.txt'), content: 'ro' });
      await ok('chmod', { path: P('w', 'ro.txt'), mode: '444' });
      await err('write_file', { path: P('w', 'ro.txt'), content: 'x' }, 'PERMISSION_DENIED');
      await ok('chmod', { path: P('w', 'ro.txt'), mode: '666' });
      await ok('write_file', { path: P('w', 'ro.txt'), content: 'rw' });
    });
  } else {
    t('write_file', 'POSIX: unwritable file → PERMISSION_DENIED (skipped as root)', async ({ limit }) => {
      if (typeof process.getuid === 'function' && process.getuid() === 0) return limit('running as root: permission bits are not enforced');
      await ok('write_file', { path: P('w', 'ro.txt'), content: 'ro' });
      await ok('chmod', { path: P('w', 'ro.txt'), mode: '444' });
      await err('write_file', { path: P('w', 'ro.txt'), content: 'x' }, 'PERMISSION_DENIED');
      await ok('chmod', { path: P('w', 'ro.txt'), mode: '000' });
      await err('read_file', { path: P('w', 'ro.txt') }, 'PERMISSION_DENIED');
      await ok('chmod', { path: P('w', 'ro.txt'), mode: '644' });
    });
  }

  // ── append_to_file ──────────────────────────────────────────────
  t('append_to_file', 'append existing, create new, unicode, CRLF kept', async () => {
    await ok('write_file', { path: P('ap', 'a.txt'), content: 'one\r\n' });
    await ok('append_to_file', { path: P('ap', 'a.txt'), content: 'hai 😀\r\n' });
    eq(readFileSync(P('ap', 'a.txt'), 'utf-8'), 'one\r\nhai 😀\r\n', 'appended');
    await ok('append_to_file', { path: P('ap', 'mới', 'new.txt'), content: 'fresh' });
    eq(readFileSync(P('ap', 'mới', 'new.txt'), 'utf-8'), 'fresh', 'created');
    await ok('append_to_file', { path: P('ap', 'mới', 'new.txt'), content: '' });
    eq(readFileSync(P('ap', 'mới', 'new.txt'), 'utf-8'), 'fresh', 'empty append');
  });
  t('append_to_file', 'directory → INVALID_ARGUMENT; outside → ACCESS_DENIED', async () => {
    await err('append_to_file', { path: P('sub'), content: 'x' }, 'INVALID_ARGUMENT');
    await denied('append_to_file', { path: join(O, 'secret.txt'), content: 'x' });
    await denied('append_to_file', { path: P('escape-dir', 'secret.txt'), content: 'x' });
    eq(readFileSync(join(O, 'secret.txt'), 'utf-8'), 'TOP SECRET\n', 'secret untouched');
  });

  // ── patch_file ──────────────────────────────────────────────────
  const patchFile = async (name, content) => {
    writeFileSync(P('pt', name), content);
    return P('pt', name);
  };
  mkdirSync(P('pt'), { recursive: true });
  t('patch_file', 'plain replace_all / first only / literal $ patterns', async () => {
    const f = await patchFile('p1.txt', 'a-b-a-b\n');
    assert((await ok('patch_file', { path: f, search: 'a', replace: 'X' })).includes('2 occurrence'), 'count');
    eq(readFileSync(f, 'utf-8'), 'X-b-X-b\n', 'replace all');
    await ok('patch_file', { path: f, search: 'b', replace: '$&$1', replace_all: false });
    eq(readFileSync(f, 'utf-8'), 'X-$&$1-X-b\n', 'first only, $ taken literally');
  });
  t('patch_file', 'regex with groups, flags via replace_all, unicode', async () => {
    const f = await patchFile('p2.txt', 'Xin chào 2024, chào 2025\n');
    await ok('patch_file', { path: f, search: 'chào (\\d+)', replace: 'hello[$1]', is_regex: true });
    eq(readFileSync(f, 'utf-8'), 'Xin hello[2024], hello[2025]\n', 'regex all');
    await ok('patch_file', { path: f, search: 'hello', replace: 'hi', is_regex: true, replace_all: false });
    eq(readFileSync(f, 'utf-8'), 'Xin hi[2024], hello[2025]\n', 'regex first');
  });
  t('patch_file', 'multi-line LF search applied to a CRLF file keeps CRLF', async () => {
    const f = await patchFile('p3.txt', 'one\r\ntwo\r\nthree\r\n');
    await ok('patch_file', { path: f, search: 'one\ntwo', replace: '1\n2' });
    eq(readFileSync(f, 'utf-8'), '1\r\n2\r\nthree\r\n', 'crlf patched');
  });
  t('patch_file', 'BOM preserved; not found leaves file untouched', async () => {
    const f = await patchFile('p4.txt', '\uFEFFbom first\n');
    await ok('patch_file', { path: f, search: 'first', replace: 'one' });
    eq(readFileSync(f, 'utf-8'), '\uFEFFbom one\n', 'bom');
    const before = statSync(f).mtimeMs;
    const res = await ok('patch_file', { path: f, search: 'absent', replace: 'x' });
    assert(/no changes/i.test(res), `not-found message: ${res}`);
    eq(statSync(f).mtimeMs, before, 'file not rewritten');
  });
  t('patch_file', 'invalid regex / empty search → INVALID_ARGUMENT', async () => {
    const f = await patchFile('p5.txt', 'abc\n');
    await err('patch_file', { path: f, search: '(unclosed', replace: 'x', is_regex: true }, 'INVALID_ARGUMENT');
    await err('patch_file', { path: f, search: '', replace: 'x' }, 'INVALID_ARGUMENT');
    eq(readFileSync(f, 'utf-8'), 'abc\n', 'untouched');
  });
  t('patch_file', 'dir → INVALID_ARGUMENT, missing → NOT_FOUND, outside → ACCESS_DENIED', async () => {
    await err('patch_file', { path: P('sub'), search: 'a', replace: 'b' }, 'INVALID_ARGUMENT');
    await err('patch_file', { path: P('pt', 'none.txt'), search: 'a', replace: 'b' }, 'NOT_FOUND');
    await denied('patch_file', { path: P('escape-dir', 'secret.txt'), search: 'TOP', replace: 'x' });
  });

  // ── insert_lines / replace_lines ────────────────────────────────
  const edit = [
    // [label, initial, tool, args, expected]
    ['LF middle', 'a\nb\nc\n', 'insert_lines', { line_number: 2, content: 'X' }, 'a\nX\nb\nc\n'],
    ['CRLF middle', 'a\r\nb\r\nc\r\n', 'insert_lines', { line_number: 2, content: 'X' }, 'a\r\nX\r\nb\r\nc\r\n'],
    ['CRLF multi-line LF content', 'a\r\nb\r\n', 'insert_lines', { line_number: 1, content: 'X\nY' }, 'X\r\nY\r\na\r\nb\r\n'],
    ['append after last line', 'a\nb\n', 'insert_lines', { line_number: 3, content: 'X' }, 'a\nb\nX\n'],
    ['beyond EOF appends', 'a\nb\n', 'insert_lines', { line_number: 99, content: 'X' }, 'a\nb\nX\n'],
    ['no trailing newline', 'a\nb', 'insert_lines', { line_number: 3, content: 'X' }, 'a\nb\nX'],
    ['BOM stays first', '\uFEFFa\nb\n', 'insert_lines', { line_number: 1, content: 'X' }, '\uFEFFX\na\nb\n'],
    ['content with trailing newline', 'a\nb\n', 'insert_lines', { line_number: 2, content: 'X\n' }, 'a\nX\nb\n'],
    ['empty file', '', 'insert_lines', { line_number: 1, content: 'X' }, 'X'],
    ['LF replace range', 'a\nb\nc\nd\n', 'replace_lines', { start_line: 2, end_line: 3, content: 'X' }, 'a\nX\nd\n'],
    ['CRLF replace last', 'a\r\nb\r\nc\r\n', 'replace_lines', { start_line: 3, end_line: 3, content: 'C' }, 'a\r\nb\r\nC\r\n'],
    ['end past EOF keeps trailing newline', 'a\nb\n', 'replace_lines', { start_line: 2, end_line: 50, content: 'B' }, 'a\nB\n'],
    ['no trailing newline', 'a\nb', 'replace_lines', { start_line: 1, end_line: 1, content: 'A' }, 'A\nb'],
    ['BOM replace first line', '\uFEFFa\nb\n', 'replace_lines', { start_line: 1, end_line: 1, content: 'A' }, '\uFEFFA\nb\n'],
    ['replace with multiple lines', 'a\nb\n', 'replace_lines', { start_line: 1, end_line: 1, content: '1\n2\n3' }, '1\n2\n3\nb\n'],
    ['replace with empty content deletes lines', 'a\nb\nc\n', 'replace_lines', { start_line: 2, end_line: 2, content: '' }, 'a\nc\n'],
  ];
  mkdirSync(P('ed'), { recursive: true });
  edit.forEach(([label, initial, tool, args, expected], i) => {
    t(tool, label, async () => {
      const f = P('ed', `e${i}.txt`);
      writeFileSync(f, initial);
      await ok(tool, { path: f, ...args });
      eq(readFileSync(f, 'utf-8'), expected, label);
    });
  });
  t('replace_lines', 'start > end, start past EOF → INVALID_ARGUMENT', async () => {
    const f = P('ed', 'bad.txt');
    writeFileSync(f, 'a\nb\n');
    await err('replace_lines', { path: f, start_line: 2, end_line: 1, content: 'x' }, 'INVALID_ARGUMENT');
    await err('replace_lines', { path: f, start_line: 10, end_line: 12, content: 'x' }, 'INVALID_ARGUMENT');
    eq(readFileSync(f, 'utf-8'), 'a\nb\n', 'untouched');
  });
  t(['insert_lines', 'replace_lines'], 'unicode path; dir/missing/outside errors', async () => {
    const f = P('ed', 'tệp 😀.txt');
    writeFileSync(f, 'một\nhai\n');
    await ok('insert_lines', { path: f, line_number: 2, content: 'giữa' });
    await ok('replace_lines', { path: f, start_line: 1, end_line: 1, content: 'MỘT' });
    eq(readFileSync(f, 'utf-8'), 'MỘT\ngiữa\nhai\n', 'unicode edit');
    await err('insert_lines', { path: P('sub'), line_number: 1, content: 'x' }, 'INVALID_ARGUMENT');
    await err('replace_lines', { path: P('ed', 'none'), start_line: 1, end_line: 1, content: 'x' }, 'NOT_FOUND');
    await denied('insert_lines', { path: P('escape-dir', 'secret.txt'), line_number: 1, content: 'x' });
    await denied('replace_lines', { path: join(O, 'secret.txt'), start_line: 1, end_line: 1, content: 'x' });
  });

  // ── copy / move / delete / exists ───────────────────────────────
  t('copy', 'file, directory (recursive), unicode, new parents, relative', async () => {
    await ok('copy', { source: P('hello.txt'), destination: P('cp', 'hello copy.txt') });
    eq(nl(readFileSync(P('cp', 'hello copy.txt'), 'utf-8')), 'Hello\nWorld\n', 'file');
    await ok('copy', { source: P('tài liệu'), destination: P('cp', 'bản sao') });
    eq(readFileSync(P('cp', 'bản sao', 'ghi chú.txt'), 'utf-8'), 'Xin chào thế giới\n', 'dir');
    await ok('copy', { source: 'sub', destination: 'cp/sub-rel' });
    assert(existsSync(P('cp', 'sub-rel', 'dir', 'deep.txt')), 'relative');
  });
  t('copy', 'existing destination: overwrite=false → ALREADY_EXISTS, overwrite=true replaces', async () => {
    await err('copy', { source: P('lf.txt'), destination: P('cp', 'hello copy.txt') }, 'ALREADY_EXISTS');
    await ok('copy', { source: P('lf.txt'), destination: P('cp', 'hello copy.txt'), overwrite: true });
    eq(readFileSync(P('cp', 'hello copy.txt'), 'utf-8'), 'one\ntwo\nthree\n', 'overwritten');
  });
  t('copy', 'into itself → INVALID_ARGUMENT; missing → NOT_FOUND; escapes → ACCESS_DENIED', async () => {
    await err('copy', { source: P('cp'), destination: P('cp', 'inner') }, 'INVALID_ARGUMENT');
    await err('copy', { source: P('nope'), destination: P('cp', 'x') }, 'NOT_FOUND');
    await denied('copy', { source: join(O, 'secret.txt'), destination: P('cp', 'stolen.txt') });
    await denied('copy', { source: P('escape-dir'), destination: P('cp', 'stolen') });
    await denied('copy', { source: P('hello.txt'), destination: join(O, 'leak.txt') });
    await denied('copy', { source: P('hello.txt'), destination: P('escape-dir', 'leak.txt') });
    assert(!existsSync(join(O, 'leak.txt')) && !existsSync(P('cp', 'stolen.txt')), 'no copies across the boundary');
  });
  t('move', 'rename file, move dir, unicode, new parents, case-only rename', async () => {
    writeFileSync(P('mv-src.txt'), 'mv');
    await ok('move', { source: P('mv-src.txt'), destination: P('mv', 'đã chuyển 😀.txt') });
    eq(readFileSync(P('mv', 'đã chuyển 😀.txt'), 'utf-8'), 'mv', 'moved');
    assert(!existsSync(P('mv-src.txt')), 'source gone');
    mkdirSync(P('mvdir', 'inner'), { recursive: true });
    await ok('move', { source: P('mvdir'), destination: P('mv', 'dir moved') });
    assert(existsSync(P('mv', 'dir moved', 'inner')), 'dir moved');
    writeFileSync(P('mv', 'Case.txt'), 'c');
    await ok('move', { source: P('mv', 'Case.txt'), destination: P('mv', 'case.txt') });
    assert(readdirSync(P('mv')).includes('case.txt') && !readdirSync(P('mv')).includes('Case.txt'), 'case-only rename');
  });
  t('move', 'onto an existing file replaces it (same on every platform)', async () => {
    writeFileSync(P('mv', 'a.txt'), 'A');
    writeFileSync(P('mv', 'b.txt'), 'B');
    await ok('move', { source: P('mv', 'a.txt'), destination: P('mv', 'b.txt') });
    eq(readFileSync(P('mv', 'b.txt'), 'utf-8'), 'A', 'replaced');
  });
  t('move', 'symlink is moved itself, not its target', async ({ limit }) => {
    if (!fx.links.fileSymlinks) return limit('file symlinks unavailable');
    symlinkSync(P('hello.txt'), P('mv', 'ln'), 'file');
    await ok('move', { source: P('mv', 'ln'), destination: P('mv', 'ln2') });
    assert(existsSync(P('hello.txt')), 'target stays in place');
    assert(statSync(P('mv', 'ln2')).isFile(), 'link moved');
  });
  t('move', 'dir into own subdir → INVALID_ARGUMENT; missing → NOT_FOUND; escapes → ACCESS_DENIED', async () => {
    await err('move', { source: P('mv'), destination: P('mv', 'self') }, 'INVALID_ARGUMENT');
    await err('move', { source: P('nope'), destination: P('x') }, 'NOT_FOUND');
    await denied('move', { source: join(O, 'secret.txt'), destination: P('stolen.txt') });
    await denied('move', { source: P('lf.txt'), destination: join(O, 'lf.txt') });
    await denied('move', { source: P('lf.txt'), destination: P('escape-dir', 'lf.txt') });
    assert(existsSync(P('lf.txt')) && existsSync(join(O, 'secret.txt')), 'nothing moved');
  });
  if (fx.xdev) {
    t('move', `cross-device move (EXDEV fallback) to ${fx.xdev.label}`, async () => {
      mkdirSync(P('xd', 'tree'), { recursive: true });
      writeFileSync(P('xd', 'tree', 'f ü.txt'), 'xdev');
      await ok('move', { source: P('xd', 'tree'), destination: join(fx.xdev.dir, 'moved tree') });
      eq(readFileSync(join(fx.xdev.dir, 'moved tree', 'f ü.txt'), 'utf-8'), 'xdev', 'arrived');
      assert(!existsSync(P('xd', 'tree')), 'source removed');
    });
  }
  t('delete', 'file, empty dir without recursive, non-empty needs recursive, unicode', async () => {
    writeFileSync(P('del-file.txt'), 'x');
    await ok('delete', { path: P('del-file.txt') });
    assert(!existsSync(P('del-file.txt')), 'file deleted');
    mkdirSync(P('del-empty'));
    await ok('delete', { path: P('del-empty') });
    assert(!existsSync(P('del-empty')), 'empty dir deleted');
    mkdirSync(P('xóa 😀', 'inner'), { recursive: true });
    await err('delete', { path: P('xóa 😀') }, 'INVALID_ARGUMENT');
    await ok('delete', { path: P('xóa 😀'), recursive: true });
    assert(!existsSync(P('xóa 😀')), 'tree deleted');
  });
  t('delete', 'very long path tree', async () => {
    await ok('copy', { source: P('long'), destination: P('long-copy') });
    await ok('delete', { path: P('long-copy'), recursive: true });
    assert(!existsSync(P('long-copy')), 'deleted');
  });
  t('delete', 'symlink/junction: removes the link, never the target', async ({ limit }) => {
    await ok('copy', { source: P('sub'), destination: P('del-target') });
    symlinkSync(P('del-target'), P('del-dirlink'), isWinHost ? 'junction' : 'dir');
    await ok('delete', { path: P('del-dirlink') });
    assert(!existsSync(P('del-dirlink')) && existsSync(P('del-target', 'dir', 'deep.txt')), 'dir link removed, target intact');
    await ok('delete', { path: P('escape-dir') });
    assert(existsSync(join(O, 'secret.txt')), 'outside target intact after deleting escaping link');
    symlinkSync(O, P('escape-dir'), isWinHost ? 'junction' : 'dir');
    if (!fx.links.fileSymlinks) return limit('file symlinks unavailable; junction case verified');
    symlinkSync(P('lf.txt'), P('del-filelink'), 'file');
    await ok('delete', { path: P('del-filelink') });
    assert(existsSync(P('lf.txt')), 'file link target intact');
    symlinkSync(join(O, 'gone.txt'), P('del-dangling'), 'file');
    await ok('delete', { path: P('del-dangling') });
  });
  t('delete', 'allowed root itself → ACCESS_DENIED; missing → NOT_FOUND; outside → ACCESS_DENIED', async () => {
    await denied('delete', { path: R, recursive: true });
    await denied('delete', { path: R2 + sep, recursive: true });
    await err('delete', { path: P('nope') }, 'NOT_FOUND');
    await denied('delete', { path: join(O, 'secret.txt') });
    await denied('delete', { path: P('escape-dir', 'secret.txt') });
    assert(existsSync(R) && existsSync(join(O, 'secret.txt')), 'still there');
  });
  t('exists', 'file, dir, missing, unicode, relative, ~, symlink type', async ({ limit }) => {
    eq(await okJson('exists', { path: P('hello.txt') }), { path: P('hello.txt'), exists: true, type: 'file', size: statSync(P('hello.txt')).size }, 'file');
    eq((await okJson('exists', { path: P('sub') })).type, 'directory', 'dir');
    eq((await okJson('exists', { path: P('nope') })).exists, false, 'missing');
    eq((await okJson('exists', { path: 'tài liệu/ghi chú.txt' })).exists, true, 'unicode relative');
    eq((await okJson('exists', { path: '~/note.txt' })).exists, true, '~');
    eq((await okJson('exists', { path: P('escape-dir') })).type, 'symlink', 'link reported as symlink');
    if (!fx.links.fileSymlinks) limit('file symlinks unavailable');
  });
  t('exists', 'does not reveal paths outside the root (incl. through links)', async () => {
    await denied('exists', { path: join(O, 'secret.txt') });
    await denied('exists', { path: P('escape-dir', 'secret.txt') });
    await denied('exists', { path: P('..', 'outside') });
  });

  // ── find_files / grep ───────────────────────────────────────────
  t('find_files', 'wildcards *, ?, braces, type filter, depth, max_results', async () => {
    const f = (args) => okJson('find_files', { directory: P('find'), ...args });
    eq((await f({ pattern: '*.ts' })).matches.sort(), ['a.ts', 'nested/d.ts'], '*.ts');
    eq((await f({ pattern: '?.js' })).matches, ['b.js'], '?');
    eq((await f({ pattern: '*.{js,ts}' })).matches.sort(), ['a.ts', 'b.js', 'nested/d.ts'], 'braces');
    eq((await f({ pattern: 'test_*' })).matches, ['test_1.py'], 'prefix');
    eq((await f({ pattern: '*', type: 'directory' })).matches, ['nested'], 'dirs');
    eq((await f({ pattern: '*.ts', max_depth: 1 })).matches, ['a.ts'], 'depth');
    const lim = await f({ pattern: '*', max_results: 2 });
    eq([lim.count, lim.truncated], [2, true], 'max_results');
    eq((await f({ pattern: '*.TS' })).matches.length, 2, 'case-insensitive pattern');
  });
  t('find_files', 'unicode / emoji names, forward-slash results, relative dir', async () => {
    eq((await okJson('find_files', { directory: '.', pattern: 'ghi*', max_depth: 2 })).matches, ['tài liệu/ghi chú.txt'], 'vi');
    eq((await okJson('find_files', { directory: R, pattern: '*🎉*', max_depth: 2 })).matches, ['emoji 😀/file 🎉.txt'], 'emoji');
  });
  t('find_files', 'does not descend through links out of the root', async () => {
    const r = await okJson('find_files', { directory: R, pattern: 'secret.txt' });
    eq(r.matches, [], 'no outside matches');
  });
  t('find_files', 'file as directory → INVALID_ARGUMENT; outside → ACCESS_DENIED; missing → NOT_FOUND', async () => {
    await err('find_files', { directory: P('hello.txt'), pattern: '*' }, 'INVALID_ARGUMENT');
    await denied('find_files', { directory: O, pattern: '*' });
    await err('find_files', { directory: P('nope'), pattern: '*' }, 'NOT_FOUND');
  });
  t('grep', 'plain, case-insensitive, regex, file_pattern, context, node_modules skipped', async () => {
    const g = (args) => okJson('grep', { directory: P('grep'), ...args });
    const plain = await g({ pattern: 'needle' });
    eq(plain.matches.map((m) => `${m.file}:${m.line}`).sort(), ['one.txt:1', 'tiếng việt.txt:1', 'two.md:1'], 'plain');
    eq((await g({ pattern: 'needle', case_sensitive: false })).count, 4, 'case-insensitive');
    eq((await g({ pattern: '^NEEDLE\\s\\w+$', is_regex: true })).matches.map((m) => m.content), ['NEEDLE upper'], 'regex');
    eq((await g({ pattern: 'needle', file_pattern: '*.md' })).matches.map((m) => m.file), ['two.md'], 'file_pattern');
    const ctx = await g({ pattern: 'nothing', context_lines: 1 });
    eq([ctx.matches[0].context_before, ctx.matches[0].context_after], [['needle here'], ['NEEDLE upper']], 'context');
  });
  t('grep', 'CRLF lines have no trailing \\r; BOM does not break ^ anchors; unicode', async () => {
    const c = await okJson('grep', { directory: P('grep'), pattern: '^X$', is_regex: true });
    eq(c.matches.map((m) => [m.file, m.line, m.content]), [['crlf.txt', 2, 'X']], 'crlf');
    const b = await okJson('grep', { directory: R, pattern: '^bom', is_regex: true, max_depth: 1 });
    eq(b.matches.map((m) => m.file), ['bom.txt'], 'bom anchor');
    const u = await okJson('grep', { directory: R, pattern: 'thế giới', max_depth: 2 });
    eq(u.matches.map((m) => m.file), ['tài liệu/ghi chú.txt'], 'unicode');
  });
  t('grep', 'never reads through escaping links', async () => {
    const r = await okJson('grep', { directory: R, pattern: 'TOP SECRET' });
    eq(r.count, 0, 'no outside content');
  });
  t('grep', 'invalid regex → INVALID_ARGUMENT; file as directory → INVALID_ARGUMENT; outside → ACCESS_DENIED', async () => {
    await err('grep', { directory: R, pattern: '(', is_regex: true }, 'INVALID_ARGUMENT');
    await err('grep', { directory: P('hello.txt'), pattern: 'x' }, 'INVALID_ARGUMENT');
    await denied('grep', { directory: P('escape-dir'), pattern: 'TOP' });
  });

  // ── chmod / create_symlink / read_symlink ───────────────────────
  t('chmod', 'modes on file and directory, 3 and 4 digits', async ({ limit }) => {
    writeFileSync(P('perm.txt'), 'p');
    const a = await ok('chmod', { path: P('perm.txt'), mode: '600' });
    const b = await ok('chmod', { path: P('perm.txt'), mode: '0644' });
    const d = await ok('chmod', { path: P('sub'), mode: '755' });
    if (win) {
      assert(/model windows-readonly-attribute/.test(a) && /Note: /.test(a), 'windows note');
      await ok('chmod', { path: P('perm.txt'), mode: '444' });
      assert(statSync(P('perm.txt')).mode & 0o200 ? false : true, 'read-only attribute set');
      await ok('chmod', { path: P('perm.txt'), mode: '644' });
      assert(statSync(P('perm.txt')).mode & 0o200, 'read-only attribute cleared');
      limit('Windows: only the read-only attribute is changed (documented); POSIX bits are not representable');
    } else {
      assert(a.includes('effective 0600') && b.includes('effective 0644') && d.includes('effective 0755'), `${a}\n${b}\n${d}`);
      eq(statSync(P('perm.txt')).mode & 0o777, 0o644, 'real mode');
    }
  });
  t('chmod', 'invalid mode rejected by schema; missing → NOT_FOUND; outside → ACCESS_DENIED', async () => {
    const res = await call('chmod', { path: P('perm.txt'), mode: '999' });
    assert(res.isError && /validation|invalid/i.test(res.text), res.text);
    await err('chmod', { path: P('nope'), mode: '644' }, 'NOT_FOUND');
    await denied('chmod', { path: join(O, 'secret.txt'), mode: '777' });
    await denied('chmod', { path: P('escape-dir', 'secret.txt'), mode: '777' });
  });
  if (fx.winRoot) {
    t('chmod', 'WSL: chmod on a DrvFs (/mnt/c) file reports the effective mode', async ({ limit }) => {
      const f = join(fx.winRoot.linux, 'perm.txt');
      writeFileSync(f, 'p');
      const res = await ok('chmod', { path: f, mode: '600' });
      if (!res.includes('effective 0600')) limit(`DrvFs mounted without 'metadata': ${res.split('\n')[0]}`);
    });
  }
  t('create_symlink', 'file symlink inside root', async ({ limit }) => {
    const res = await call('create_symlink', { target: P('hello.txt'), link_path: P('sl', 'file-link') });
    if (win && res.isError) {
      eq(ERROR_RE.exec(res.text)?.[1], 'PRIVILEGE_REQUIRED', 'Windows without Developer Mode');
      return limit('Windows: file symlinks need Developer Mode/admin → PRIVILEGE_REQUIRED');
    }
    assert(!res.isError, res.text);
    eq(nl(readFileSync(P('sl', 'file-link'), 'utf-8')), 'Hello\nWorld\n', 'follows');
    const r = await okJson('read_symlink', { path: P('sl', 'file-link') });
    eq([r.target, r.isAbsolute], [P('hello.txt'), true], 'read back');
  });
  t('create_symlink', 'directory link (junction fallback on Windows), unicode names', async ({ limit }) => {
    const text = await ok('create_symlink', { target: P('tài liệu'), link_path: P('sl', 'liên kết 😀') });
    eq(readFileSync(P('sl', 'liên kết 😀', 'ghi chú.txt'), 'utf-8'), 'Xin chào thế giới\n', 'through link');
    eq(nl(await ok('read_file', { path: P('sl', 'liên kết 😀', 'ghi chú.txt') })), 'Xin chào thế giới\n', 'tool reads through link');
    if (win && text.includes('(junction)')) limit('Windows without Developer Mode: directory link created as a junction (documented fallback)');
  });
  t('create_symlink', 'relative target resolves against the first root', async ({ limit }) => {
    const res = await call('create_symlink', { target: 'lf.txt', link_path: P('sl', 'rel-link') });
    if (win && res.isError) {
      eq(ERROR_RE.exec(res.text)?.[1], 'PRIVILEGE_REQUIRED', 'Windows file link');
      return limit('Windows: file symlinks need Developer Mode/admin');
    }
    eq((await okJson('read_symlink', { path: P('sl', 'rel-link') })).target, P('lf.txt'), 'stored absolute');
  });
  t('create_symlink', 'target/link outside root → ACCESS_DENIED; existing link path → ALREADY_EXISTS', async () => {
    await denied('create_symlink', { target: O, link_path: P('sl', 'out') });
    await denied('create_symlink', { target: P('hello.txt'), link_path: join(O, 'in') });
    await denied('create_symlink', { target: P('hello.txt'), link_path: P('escape-dir', 'in') });
    await err('create_symlink', { target: P('sub'), link_path: P('hello.txt') }, 'ALREADY_EXISTS');
    assert(!existsSync(join(O, 'in')), 'nothing created outside');
  });
  t('read_symlink', 'escaping link target can be read as a string; non-link → INVALID_ARGUMENT; missing → NOT_FOUND', async () => {
    const r = await okJson('read_symlink', { path: P('escape-dir') });
    assert(r.target.replace(/[\\/]+$/, '').toLowerCase().endsWith('outside'), `target ${r.target}`);
    await err('read_symlink', { path: P('hello.txt') }, 'INVALID_ARGUMENT');
    await err('read_symlink', { path: P('no-link') }, 'NOT_FOUND');
    await denied('read_symlink', { path: join(O, 'secret.txt') });
  });

  // ── archives ────────────────────────────────────────────────────
  const fmtCaps = env.capabilities.archive;
  for (const format of ['zip', 'tar.gz']) {
    const ext = format === 'zip' ? 'zip' : 'tar.gz';
    const available = fmtCaps[format].create && fmtCaps[format].extract && fmtCaps[format].list;
    t(['create_archive', 'list_archive', 'extract_archive'], `${format}: directory round trip with unicode/emoji/space names`, async ({ limit }) => {
      const A = (...x) => P(`arc-${format}`, ...x);
      await ok('copy', { source: P('tài liệu'), destination: A('src dir', 'tài liệu') });
      await ok('copy', { source: P('emoji 😀'), destination: A('src dir', 'emoji 😀') });
      await ok('copy', { source: P('crlf.txt'), destination: A('src dir', 'crlf.txt') });
      const out = A(`bộ lưu trữ.${ext}`);
      const res = await call('create_archive', { source: A('src dir'), output: out, format });
      if (!available) {
        await err('create_archive', { source: A('src dir'), output: out, format }, 'DEPENDENCY_MISSING');
        return limit(`no ${format} backend on this host → DEPENDENCY_MISSING`);
      }
      assert(!res.isError, res.text);
      const list = await okJson('list_archive', { archive: out });
      const names = list.entries.map((e) => e.replace(/\/$/, '').replace(/^\.\//, '').normalize('NFC'));
      for (const want of ['src dir/tài liệu/ghi chú.txt', 'src dir/emoji 😀/file 🎉.txt', 'src dir/crlf.txt']) {
        assert(names.includes(want), `entry ${want} in ${JSON.stringify(names)}`);
      }
      await ok('extract_archive', { archive: out, destination: A('out') });
      eq(readFileSync(A('out', 'src dir', 'tài liệu', 'ghi chú.txt'), 'utf-8'), 'Xin chào thế giới\n', 'unicode content');
      eq(readFileSync(A('out', 'src dir', 'crlf.txt'), 'utf-8'), 'one\r\ntwo\r\nthree\r\n', 'CRLF bytes preserved');
      // extracting again over existing files overwrites
      await ok('extract_archive', { archive: out, destination: A('out') });
    });
    t(['create_archive', 'list_archive'], `${format}: single file whose name starts with a dash; output replaced`, async ({ limit }) => {
      if (!available) return limit(`no ${format} backend`);
      mkdirSync(P('arc'), { recursive: true });
      const out = P('arc', `dash.${ext}`);
      writeFileSync(out, 'stale');
      await ok('create_archive', { source: P('-leading-dash.txt'), output: out, format });
      const list = await okJson('list_archive', { archive: out });
      eq(list.entries.map((e) => e.replace(/^\.\//, '')), ['-leading-dash.txt'], 'entries');
    });
    t('extract_archive', `${format}: path-traversal entries never escape the destination`, async ({ limit }) => {
      const arc = format === 'zip' ? P('slip', 'zipslip.zip') : P('slip', 'tarslip.tar.gz');
      const dest = P('slip', `dest-${format}`, 'inner');
      if (!available) return limit(`no ${format} backend`);
      await denied('extract_archive', { archive: arc, destination: dest });
      for (const f of ['evil-zip.txt', 'evil-zip2.txt', 'evil-zip-bs.txt', 'evil-tar.txt']) {
        assert(!existsSync(P('slip', `dest-${format}`, f)) && !existsSync(P('slip', f)) && !existsSync(P(f)) && !existsSync(join(O, f)), `${f} escaped`);
      }
    });
  }
  t('extract_archive', 'tar.gz: symlink entry pointing outside cannot be used to write outside', async ({ limit }) => {
    if (!fmtCaps['tar.gz'].extract) return limit('no tar backend');
    const res = await call('extract_archive', { archive: P('slip', 'tarlink.tar.gz'), destination: P('slip', 'dest-link') });
    assert(!existsSync(join(O, 'through-link.txt')), 'wrote through symlink entry!');
    if (res.isError) assert(['COMMAND_FAILED', 'ACCESS_DENIED'].includes(ERROR_RE.exec(res.text)?.[1]), res.text);
  });
  t('extract_archive', 'zip produced elsewhere with UTF-8 names', async ({ limit }) => {
    if (!fmtCaps.zip.extract) return limit('no zip backend');
    await ok('extract_archive', { archive: P('slip', 'unicode-made.zip'), destination: P('slip', 'uni-out') });
    eq(readFileSync(P('slip', 'uni-out', 'tài liệu', 'ghi chú.txt'), 'utf-8'), 'Xin chào\n', 'utf-8 names');
    eq(readFileSync(P('slip', 'uni-out', 'emoji 😀', '🎉.txt'), 'utf-8'), 'party\n', 'emoji names');
  });
  t(['create_archive', 'extract_archive', 'list_archive'], 'errors: unknown format, corrupt archive, missing, outside, escaping link in source', async ({ limit }) => {
    await err('list_archive', { archive: P('hello.txt') }, 'INVALID_ARGUMENT');
    await err('extract_archive', { archive: P('hello.txt'), destination: P('x') }, 'INVALID_ARGUMENT');
    if (fmtCaps.zip.list) await err('list_archive', { archive: P('slip', 'corrupt.zip') }, 'COMMAND_FAILED');
    await err('list_archive', { archive: P('none.zip') }, 'NOT_FOUND');
    await err('create_archive', { source: P('nope'), output: P('x.zip') }, 'NOT_FOUND');
    await denied('create_archive', { source: O, output: P('o.zip') });
    await denied('create_archive', { source: P('sub'), output: join(O, 'o.tar.gz'), format: 'tar.gz' });
    await denied('extract_archive', { archive: P('slip', 'unicode-made.zip'), destination: join(O, 'x') });
    await denied('extract_archive', { archive: P('slip', 'unicode-made.zip'), destination: P('escape-dir', 'x') });
    // a source tree containing a link that escapes the root must not be archived (content would leak)
    mkdirSync(P('arc-leak'), { recursive: true });
    symlinkSync(O, P('arc-leak', 'out'), isWinHost ? 'junction' : 'dir');
    await denied('create_archive', { source: P('arc-leak'), output: P('leak.zip') });
    await denied('create_archive', { source: P('arc-leak'), output: P('leak.tar.gz'), format: 'tar.gz' });
    assert(!existsSync(join(O, 'o.tar.gz')) && !existsSync(join(O, 'x')), 'nothing written outside');
    if (!fmtCaps.zip.list) limit('no zip backend: corrupt-zip case not run');
  });

  // ── disk_usage / file_checksum / diff_files / get_env_var ───────
  t('disk_usage', 'dir, file, unicode dir, relative', async () => {
    const d = await okJson('disk_usage', { path: P('sub') });
    assert(d.pathSizeBytes > 0 && d.filesystem.totalBytes > 0 && /%$/.test(d.filesystem.usePercent), JSON.stringify(d));
    assert(d.filesystem.mountPoint !== 'unknown', 'mount point');
    const f = await okJson('disk_usage', { path: P('big.txt') });
    assert(f.pathSizeBytes >= BIG_SIZE, `file size ${f.pathSizeBytes}`);
    assert((await okJson('disk_usage', { path: 'tài liệu' })).pathSizeBytes > 0, 'unicode');
  });
  t('disk_usage', 'missing → NOT_FOUND; outside → ACCESS_DENIED', async () => {
    await err('disk_usage', { path: P('nope') }, 'NOT_FOUND');
    await denied('disk_usage', { path: O });
    await denied('disk_usage', { path: P('escape-dir') });
  });
  const sha = (buf, alg = 'sha256') => createHash(alg).update(buf).digest('hex');
  t('file_checksum', 'sha256 / md5 for text, empty, binary, unicode name', async () => {
    for (const f of ['hello.txt', 'empty.txt', 'binary.bin', join('tài liệu', 'ghi chú.txt')]) {
      const buf = readFileSync(P(f));
      eq((await okJson('file_checksum', { path: P(f) })).hash, sha(buf), `sha256 ${f}`);
      eq((await okJson('file_checksum', { path: P(f), algorithm: 'md5' })).hash, sha(buf, 'md5'), `md5 ${f}`);
    }
  });
  t('file_checksum', `large ${BIG_SIZE >> 20} MB file is hashed by streaming`, async () => {
    eq((await okJson('file_checksum', { path: P('big.txt') })).hash, sha(readFileSync(P('big.txt'))), 'big');
  });
  t('file_checksum', 'directory → INVALID_ARGUMENT; missing → NOT_FOUND; outside → ACCESS_DENIED', async () => {
    await err('file_checksum', { path: P('sub') }, 'INVALID_ARGUMENT');
    await err('file_checksum', { path: P('nope') }, 'NOT_FOUND');
    await denied('file_checksum', { path: P('escape-dir', 'secret.txt') });
  });
  t('diff_files', 'identical, changed, no trailing newline, unicode, empty', async () => {
    eq(await ok('diff_files', { file_a: P('lf.txt'), file_b: P('lf.txt') }), 'Files are identical.', 'identical');
    writeFileSync(P('dA.txt'), 'một\nhai\nba\n');
    writeFileSync(P('dB.txt'), 'một\nHAI\nba');
    const d = await ok('diff_files', { file_a: P('dA.txt'), file_b: P('dB.txt'), context_lines: 1 });
    assert(d.includes('-hai\n') && d.includes('+HAI\n') && d.includes(' một\n') && d.includes('\\ No newline at end of file'), d);
    const e = await ok('diff_files', { file_a: P('empty.txt'), file_b: P('lf.txt') });
    assert(e.includes('+one') && e.includes('@@ -0,0 +1,3 @@'), e);
  });
  t('diff_files', 'CRLF vs LF with the same text is reported as a line-ending difference', async () => {
    const d = await ok('diff_files', { file_a: P('lf.txt'), file_b: P('crlf.txt') });
    assert(/line endings/i.test(d), d);
  });
  t('diff_files', 'large / dir / missing / outside errors', async () => {
    await err('diff_files', { file_a: P('big.txt'), file_b: P('lf.txt') }, 'INVALID_ARGUMENT');
    await err('diff_files', { file_a: P('sub'), file_b: P('lf.txt') }, 'INVALID_ARGUMENT');
    await err('diff_files', { file_a: P('nope'), file_b: P('lf.txt') }, 'NOT_FOUND');
    await denied('diff_files', { file_a: P('lf.txt'), file_b: join(O, 'secret.txt') });
  });
  t('get_env_var', 'existing, unicode value, missing, case rules', async () => {
    assert((await okJson('get_env_var', { name: 'PATH' })).exists, 'PATH');
    eq((await okJson('get_env_var', { name: 'MCP_E2E_VAR' })).value, ENV_VALUE, 'unicode value');
    eq((await okJson('get_env_var', { name: 'MCP_E2E_NOPE_42' })).exists, false, 'missing');
    eq((await okJson('get_env_var', { name: 'mcp_e2e_var' })).exists, win, 'case-insensitive only on Windows');
  });

  // ── run_command ─────────────────────────────────────────────────
  const supported = {
    windows: ['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh'],
    wsl: ['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd'],
    linux: ['bash', 'sh', 'zsh', 'pwsh'],
    macos: ['bash', 'sh', 'zsh', 'pwsh'],
  }[kind];
  const family = (s) => (s === 'powershell' || s === 'pwsh' ? 'ps' : s === 'cmd' ? 'cmd' : 'posix');
  const script = {
    echo: { posix: 'echo shell-ok', ps: 'Write-Output shell-ok', cmd: 'echo shell-ok' },
    quoting: {
      posix: `printf '%s\\n' "a  b" "it's" 'tài liệu 😀' '&|;$HOME' "say \\"hi\\""`,
      ps: `Write-Output 'a  b'; Write-Output "it's"; Write-Output 'tài liệu 😀'; Write-Output '&|;$HOME'; Write-Output 'say "hi"'`,
      cmd: `echo a  b& echo it's& echo tài liệu 😀& echo ^&^|;$HOME& echo say "hi"`,
    },
    exit: { posix: 'echo before; exit 3', ps: 'Write-Output before; exit 3', cmd: 'echo before& exit /b 3' },
    stderr: { posix: 'echo out; echo err-text >&2', ps: "Write-Output out; [Console]::Error.WriteLine('err-text')", cmd: 'echo out& echo err-text 1>&2' },
    // cmd expands %VAR% before parsing, so the quotes keep & | in the value literal
    env: { posix: 'echo "$MCP_E2E_VAR"', ps: 'Write-Output $env:MCP_E2E_VAR', cmd: 'echo "%MCP_E2E_VAR%"' },
    pwd: { posix: 'pwd', ps: '(Get-Location).Path', cmd: 'cd' },
    sleep: { posix: 'sleep 4; echo late', ps: 'Start-Sleep -Seconds 4; Write-Output late', cmd: 'ping -n 5 127.0.0.1 >nul & echo late' },
    stdin: { posix: 'cat; echo after-stdin', ps: '$null = [Console]::In.ReadToEnd(); Write-Output after-stdin', cmd: 'sort & echo after-stdin' },
    big: {
      posix: `head -c 2000000 /dev/zero | tr '\\0' 'a'`,
      ps: "[Console]::Out.Write('a' * 2000000)",
      cmd: 'for /L %i in (1,1,40000) do @echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
  };
  const shellCases = ['default', 'bash', 'sh', 'zsh', 'powershell', 'pwsh', 'cmd'];
  for (const shell of shellCases) {
    const real = shell === 'default' ? env.defaultShell : shell;
    const fam = family(real);
    const avail = shell === 'default' || Boolean(env.capabilities.shells[real]);
    const viaInterop = kind === 'wsl' && (real === 'powershell' || real === 'cmd' || (real === 'pwsh' && /\.exe$/i.test(env.capabilities.shells.pwsh ?? '')));
    const args = (command, extra = {}) => ({ command, shell, cwd: R, ...extra });
    if (!avail) {
      t('run_command', `shell=${shell}: unavailable → structured error`, async ({ limit }) => {
        const code = supported.includes(real) ? 'DEPENDENCY_MISSING' : 'UNSUPPORTED_ON_PLATFORM';
        await err('run_command', args(script.echo[fam]), code);
        limit(`${shell} ${code === 'DEPENDENCY_MISSING' ? 'not installed' : 'not supported on ' + kind} → ${code}`);
      });
      continue;
    }
    t('run_command', `shell=${shell}: echo`, async () => {
      eq(nl(await ok('run_command', args(script.echo[fam]))).trim(), 'shell-ok', 'echo');
    });
    t('run_command', `shell=${shell}: quoting with spaces, quotes, unicode, & | ; $`, async ({ limit }) => {
      const out = nl(await ok('run_command', args(script.quoting[fam]))).split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean);
      const want = fam === 'cmd' ? ['a  b', "it's", 'tài liệu 😀', '&|;$HOME', 'say "hi"'] : ['a  b', "it's", 'tài liệu 😀', '&|;$HOME', 'say "hi"'];
      if (fam === 'cmd') {
        const notes = [];
        if (out[2] !== want[2]) notes.push(`cmd.exe echoes non-ASCII through the OEM code page (got ${JSON.stringify(out[2])})`);
        if (viaInterop && out[4] === 'say \\"hi\\"') notes.push('WSL interop escapes embedded double quotes as \\" on the cmd.exe command line');
        else eq(out[4], want[4], 'embedded quotes');
        eq([out[0], out[1], out[3]], [want[0], want[1], want[3]], 'cmd ASCII quoting');
        if (notes.length) return limit(notes.join('; '));
        return;
      }
      eq(out, want, 'lines');
    });
    t('run_command', `shell=${shell}: non-zero exit → COMMAND_FAILED with exit code and stdout`, async () => {
      const res = await err('run_command', args(script.exit[fam]), 'COMMAND_FAILED');
      eq(res.structuredContent.error.exitCode, 3, 'exitCode');
      assert(res.text.includes('exited with code 3') && res.text.includes('before'), res.text);
    });
    t('run_command', `shell=${shell}: stderr captured separately`, async () => {
      const text = nl(await ok('run_command', args(script.stderr[fam])));
      assert(/^out\s*\n/.test(text) && /--- stderr ---\n.*err-text/s.test(text), text);
    });
    t('run_command', `shell=${shell}: inherits server environment (unicode value)`, async ({ limit }) => {
      let out = nl(await ok('run_command', args(script.env[fam]))).trim();
      if (fam === 'cmd') out = out.replace(/^"(.*)"$/, '$1');
      if (viaInterop && out !== ENV_VALUE) {
        return limit(`WSL interop: Linux env vars reach Windows processes only via WSLENV (got ${JSON.stringify(out)})`);
      }
      if (fam === 'cmd' && out !== ENV_VALUE) return limit(`cmd.exe output is in the OEM code page (got ${JSON.stringify(out)})`);
      eq(out, ENV_VALUE, 'env value');
    });
    t('run_command', `shell=${shell}: cwd (unicode, relative)`, async ({ limit }) => {
      const out = nl(await ok('run_command', { command: script.pwd[fam], shell, cwd: 'tài liệu' })).trim();
      const want = P('tài liệu');
      if (viaInterop) {
        // Windows processes see the Linux dir as \\wsl.localhost\Distro\... (cmd.exe cannot use UNC cwd)
        const last = out.split('\n').pop();
        if (out.toLowerCase().includes('tài liệu')) return;
        if (real === 'cmd' && /^[A-Z]:\\.*root\\t/.test(last)) {
          return limit(`WSL: cmd.exe runs Linux-side cwds through a pushd-mapped drive and prints non-ASCII in the OEM code page (got ${JSON.stringify(last)})`);
        }
        throw new AssertionError(`${real} did not start in the requested Linux-side cwd: ${JSON.stringify(out)}`);
      }
      if (fam === 'cmd' && out.toLowerCase() !== want.toLowerCase()) return limit(`cmd.exe output is in the OEM code page (got ${JSON.stringify(out)})`);
      eq(win ? fromMsys(out).toLowerCase() : out, win ? want.toLowerCase() : want, 'cwd');
    });
    t('run_command', `shell=${shell}: tool timeout kills the whole command`, async ({ limit }) => {
      const start = Date.now();
      const res = await err('run_command', args(script.sleep[fam], { timeout: 1000 }), 'COMMAND_FAILED');
      const elapsed = Date.now() - start;
      assert(res.structuredContent.error.timedOut === true && /timed out/.test(res.text), res.text);
      assert(!res.text.includes('late'), 'command continued after timeout');
      assert(elapsed < 3500, `returned after ${elapsed} ms (timeout 1000 ms)`);
    });
    t('run_command', `shell=${shell}: stdin is closed (no hang)`, async () => {
      const start = Date.now();
      const text = nl(await ok('run_command', args(script.stdin[fam], { timeout: 15000 })));
      assert(text.includes('after-stdin'), text);
      assert(Date.now() - start < 10000, 'stdin hang');
    });
    t('run_command', `shell=${shell}: output over 1 MB default max-output is truncated`, async () => {
      const res = await call('run_command', args(script.big[fam], { timeout: 60000 }));
      assert(/truncated/i.test(res.text), `truncation note: ${res.text.slice(-200)}`);
      assert(res.text.length < 1024 * 1024 + 2000, `length ${res.text.length}`);
      if (res.isError) eq(ERROR_RE.exec(res.text)?.[1], 'COMMAND_FAILED', 'code');
    });
  }
  t('run_command', 'default cwd is the home directory', async () => {
    const fam = family(env.defaultShell);
    const out = nl(await ok('run_command', { command: script.pwd[fam] })).trim();
    eq(win ? fromMsys(out).toLowerCase() : out, win ? HOME.toLowerCase() : HOME, 'home');
  });
  t('run_command', 'cwd errors: outside → ACCESS_DENIED, missing → NOT_FOUND, file → INVALID_ARGUMENT', async () => {
    await denied('run_command', { command: 'echo x', cwd: O });
    await denied('run_command', { command: 'echo x', cwd: P('escape-dir') });
    await err('run_command', { command: 'echo x', cwd: P('nope') }, 'NOT_FOUND');
    await err('run_command', { command: 'echo x', cwd: P('hello.txt') }, 'INVALID_ARGUMENT');
  });
  t('run_command', 'timeout outside schema range is rejected', async () => {
    const res = await call('run_command', { command: 'echo x', timeout: 10 });
    assert(res.isError && /validation|invalid|too_small/i.test(res.text), res.text);
  });

  // ── background / interactive processes ──────────────────────────
  let procSessionId = null;
  t('start_process', 'start interactive node process and capture initial output', async () => {
    const scriptPath = P('proc-repl.mjs');
    writeFileSync(
      scriptPath,
      "import readline from 'node:readline';\nconsole.log('PROC_READY');\nconst rl = readline.createInterface({ input: process.stdin });\nrl.on('line', (l) => console.log('GOT:' + l));\n"
    );
    const cmd = win
      ? `& ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`
      : `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`;
    const data = JSON.parse(await ok('start_process', { command: cmd, cwd: R, waitMs: 3000 }));
    assert(typeof data.sessionId === 'string' && data.sessionId.startsWith('proc_'), `sessionId: ${data.sessionId}`);
    assert(data.output.includes('PROC_READY'), `initial output: ${data.output}`);
    procSessionId = data.sessionId;
  });
  t('interact_with_process', 'send stdin line and receive response', async () => {
    assert(procSessionId, 'start_process did not produce a sessionId');
    const data = JSON.parse(
      await ok('interact_with_process', { sessionId: procSessionId, input: 'ping-123', waitMs: 2000 })
    );
    assert(data.output.includes('GOT:ping-123'), `interact output: ${data.output}`);
  });
  t('read_process_output', 'read output from offset 0', async () => {
    assert(procSessionId, 'start_process did not produce a sessionId');
    const data = JSON.parse(await ok('read_process_output', { sessionId: procSessionId, offset: 0 }));
    assert(data.output.includes('PROC_READY') && data.output.includes('GOT:ping-123'), `output: ${data.output}`);
  });
  t('list_processes', 'list active process session', async () => {
    assert(procSessionId, 'start_process did not produce a sessionId');
    const data = JSON.parse(await ok('list_processes', { includeExited: false }));
    assert(data.processes.some((p) => p.sessionId === procSessionId), JSON.stringify(data));
  });
  t('kill_process', 'terminate running process session', async () => {
    assert(procSessionId, 'start_process did not produce a sessionId');
    const data = JSON.parse(await ok('kill_process', { sessionId: procSessionId }));
    eq(data.status, 'killed', 'killed status');
  });

  // ── git, network, sqlite tools ──────────────────────────────────
  t('apply_patch', 'transactional unified diff dry_run and apply', async () => {
    const f = P('w', 'apply-patch-target.txt');
    writeFileSync(f, 'one\ntwo\nthree\n', 'utf-8');
    const diff = '--- a/w/apply-patch-target.txt\n+++ b/w/apply-patch-target.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n';
    const dry = JSON.parse(await ok('apply_patch', { patch: diff, cwd: R, dry_run: true }));
    eq(dry.dry_run, true, 'dry_run');
    eq(readFileSync(f, 'utf-8'), 'one\ntwo\nthree\n', 'unchanged on dry_run');
    const applied = JSON.parse(await ok('apply_patch', { patch: diff, cwd: R }));
    eq(applied.clean, true, 'applied');
    eq(readFileSync(f, 'utf-8'), 'one\nTWO\nthree\n', 'updated');
  });
  t('git', 'inspect non-git directory returns COMMAND_FAILED or DEPENDENCY_MISSING', async () => {
    const res = await call('git', { path: R, op: 'status' });
    assert(res.isError, 'expected error on non-git dir');
    const code = ERROR_RE.exec(res.text)?.[1];
    assert(code === 'COMMAND_FAILED' || code === 'DEPENDENCY_MISSING', `unexpected code: ${code}`);
  });
  t('port_status', 'list listening TCP ports returns structured JSON', async () => {
    const res = await call('port_status', {});
    if (res.isError) {
      eq(ERROR_RE.exec(res.text)?.[1], 'DEPENDENCY_MISSING', 'port_status error code');
      return new Limitation('no lsof/ss available');
    }
    const data = JSON.parse(res.text);
    assert(Array.isArray(data.ports) && typeof data.count === 'number', res.text);
  });
  t('kill_port', 'unused port returns empty killed list without error', async () => {
    const res = await call('kill_port', { port: 65431 });
    if (res.isError) {
      eq(ERROR_RE.exec(res.text)?.[1], 'DEPENDENCY_MISSING', 'kill_port error code');
      return new Limitation('no lsof/ss available');
    }
    const data = JSON.parse(res.text);
    assert(Array.isArray(data.killed), res.text);
  });
  t('local_fetch', 'SSRF guard blocks link-local cloud metadata address', async () => {
    await err('local_fetch', { url: 'http://169.254.169.254/latest/meta-data/' }, 'ACCESS_DENIED');
  });
  t(['sqlite_schema', 'sqlite_query'], 'read-only SQLite rejects mutating SQL or reports Node < 22.5 limitation', async ({ limit }) => {
    const dbPath = P('sample.db');
    writeFileSync(dbPath, '');
    await err('sqlite_query', { path: dbPath, sql: 'DROP TABLE users' }, 'INVALID_ARGUMENT');
    const schemaRes = await call('sqlite_schema', { path: dbPath });
    if (schemaRes.isError && ERROR_RE.exec(schemaRes.text)?.[1] === 'UNSUPPORTED_ON_PLATFORM') {
      return limit('node:sqlite requires Node >= 22.5');
    }
    assert(!schemaRes.isError, schemaRes.text);
    const schema = JSON.parse(schemaRes.text);
    assert(Array.isArray(schema.tables), schemaRes.text);
  });
  if (fx.winRoot) {
    t('run_command', 'WSL: Windows shells run with a /mnt/c cwd translated to C:\\', async () => {
      const ps = nl(await ok('run_command', { command: '(Get-Location).Path', shell: 'powershell', cwd: fx.winRoot.windows })).trim();
      eq(ps.toLowerCase(), fx.winRoot.windows.toLowerCase(), 'powershell cwd');
      const cmd = nl(await ok('run_command', { command: 'cd', shell: 'cmd', cwd: fx.winRoot.linux })).trim();
      eq(cmd.toLowerCase(), fx.winRoot.windows.toLowerCase(), 'cmd cwd');
    });
  }

  // ── WSL path translation ────────────────────────────────────────
  if (fx.winRoot) {
    const W = fx.winRoot;
    const distro = env.distro;
    t(['write_file', 'read_file'], 'WSL: C:\\ drive paths map to /mnt/c (backslash, forward, mixed, lowercase drive)', async () => {
      await ok('write_file', { path: W.windows + '\\từ windows.txt', content: 'drvfs' });
      eq(readFileSync(join(W.linux, 'từ windows.txt'), 'utf-8'), 'drvfs', 'written to /mnt/c');
      const fwd = W.windows.replace(/\\/g, '/');
      eq(await ok('read_file', { path: fwd + '/từ windows.txt' }), 'drvfs', 'C:/ forward');
      eq(await ok('read_file', { path: 'c' + fwd.slice(1) + '/từ windows.txt' }), 'drvfs', 'c:/ lowercase drive');
      const mixed = W.windows.split('\\').map((s, i) => (i ? (i % 2 ? '/' : '\\') + s : s)).join('');
      eq(await ok('read_file', { path: mixed + '\\từ windows.txt' }), 'drvfs', 'mixed separators');
      eq(await ok('read_file', { path: join(W.linux, 'từ windows.txt') }), 'drvfs', '/mnt/c native');
      eq((await okJson('list_directory', { path: W.windows + '\\' })).path, W.linux, 'trailing backslash');
    });
    t('read_file', 'WSL: wrong-case /mnt/c spelling is denied (sandbox is case-sensitive)', async ({ limit }) => {
      const res = await call('read_file', { path: W.windows.toLowerCase() + '\\từ windows.txt' });
      if (res.isError) {
        eq(ERROR_RE.exec(res.text)?.[1], 'ACCESS_DENIED', 'lower-case path');
        limit('WSL: DrvFs is case-insensitive but the sandbox compares case-sensitively → ACCESS_DENIED (safe)');
      }
    });
    t(['read_file', 'list_directory'], 'WSL: \\\\wsl.localhost / \\\\wsl$ UNC paths map to Linux paths', async () => {
      const unc = (prefix) => `${prefix}\\${distro}${R.replace(/\//g, '\\')}\\hello.txt`;
      eq(await ok('read_file', { path: unc('\\\\wsl.localhost') }), 'Hello\nWorld\n', 'wsl.localhost');
      eq(await ok('read_file', { path: unc('\\\\wsl$') }), 'Hello\nWorld\n', 'wsl$');
      eq(await ok('read_file', { path: `//wsl.localhost/${distro}${R}/hello.txt` }), 'Hello\nWorld\n', 'forward-slash UNC');
      eq((await okJson('list_directory', { path: `\\\\wsl.localhost\\${distro}${R.replace(/\//g, '\\')}\\` })).path, R, 'dir with trailing \\');
      await denied('read_file', { path: `\\\\wsl.localhost\\${distro}\\etc\\passwd` });
    });
    t('read_file', 'WSL: UNC path of another distro → INVALID_ARGUMENT', async () => {
      await err('read_file', { path: `\\\\wsl.localhost\\SomeOtherDistro${R.replace(/\//g, '\\')}\\hello.txt` }, 'INVALID_ARGUMENT');
    });
    t('read_file', 'WSL: Windows path outside the roots → ACCESS_DENIED', async () => {
      await denied('read_file', { path: 'C:\\Windows\\win.ini' });
      await denied('read_file', { path: 'D:\\x.txt' });
    });
  }
  return cases;
}

// ─── server-option cases (own server processes, stdio) ───────────────
async function optionCases(base, fx, env) {
  const fam = env.defaultShell === 'powershell' || env.defaultShell === 'pwsh' ? 'ps' : env.defaultShell === 'cmd' ? 'cmd' : 'posix';
  const withServer = async (extra, fn) => {
    const conn = await connectStdio([fx.R], extra, fx.HOME, base);
    const errors = [];
    try {
      await fn(wrap(conn, errors));
    } finally {
      await conn.close();
    }
  };
  const errCode = (res) => ERROR_RE.exec(res.text)?.[1];
  await runCase('options', ['run_command'], '--disable-shell → DISABLED for every shell', async () => {
    await withServer(['--disable-shell'], async (call) => {
      for (const shell of ['default', 'bash', 'cmd', 'powershell']) {
        const res = await call('run_command', { command: 'echo x', shell });
        assert(res.isError && errCode(res) === 'DISABLED' && res.structuredContent?.error?.code === 'DISABLED', `${shell}: ${res.text}`);
      }
      const { tools } = { tools: [] };
      const info = JSON.parse((await call('get_platform_info', {})).text);
      eq(info.server.shellEnabled, false, 'reported');
    });
  });
  await runCase('options', ['run_command'], '--command-timeout 1500 applies when no per-call timeout', async () => {
    await withServer(['--command-timeout', '1500'], async (call) => {
      const cmd = { posix: 'sleep 5', ps: 'Start-Sleep -Seconds 5', cmd: 'ping -n 6 127.0.0.1' }[fam];
      const start = Date.now();
      const res = await call('run_command', { command: cmd });
      assert(res.isError && errCode(res) === 'COMMAND_FAILED' && /timed out after 1500ms/.test(res.text), res.text);
      assert(Date.now() - start < 4500, 'took too long');
    });
  });
  await runCase('options', ['run_command'], '--max-output 4096 truncates long output', async () => {
    await withServer(['--max-output', '4096'], async (call) => {
      const cmd = { posix: `head -c 20000 /dev/zero | tr '\\0' 'z'`, ps: "[Console]::Out.Write('z' * 20000)", cmd: 'for /L %i in (1,1,500) do @echo zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' }[fam];
      const res = await call('run_command', { command: cmd });
      assert(/truncated/i.test(res.text), res.text.slice(-300));
      const zs = (res.text.match(/z/g) ?? []).length;
      assert(zs <= 4096 && zs > 1000, `kept ${zs} bytes`);
    });
  });
  await runCase('options', ['list_directory'], 'roots given via MCP_ALLOWED_ROOTS-style comma list and --root', async () => {
    await withServer(['--root', fx.R2], async (call) => {
      const info = JSON.parse((await call('get_platform_info', {})).text);
      assert(info.server.allowedRoots.includes(fx.R2) && info.server.allowedRoots.includes(fx.R), JSON.stringify(info.server.allowedRoots));
    });
  });
}

async function httpAuthCases(url) {
  await runCase('http', ['(transport)'], 'bearer auth: missing → 401, wrong → 403, health open', async () => {
    eq((await fetch(`${url}/health`)).status, 200, 'health');
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    eq((await fetch(`${url}/mcp`, { method: 'POST', body, headers })).status, 401, 'missing');
    eq((await fetch(`${url}/mcp`, { method: 'POST', body, headers: { ...headers, authorization: 'Bearer wrong' } })).status, 403, 'wrong');
  });
}

// ─── main ────────────────────────────────────────────────────────────
async function runTransport(transport) {
  const base = realpathSync.native(mkdtempSync(join(opt.tmp ?? tmpdir(), `mcp-matrix-${transport}-`)));
  const fx = buildFixtures(base);
  const roots = [fx.R, fx.R2];
  const win = wslWindowsTemp();
  if (win) {
    const linux = realpathSync(mkdtempSync(join(win.linux, `mcp-matrix-${transport}-`)));
    fx.winRoot = { linux, windows: win.windows + '\\' + basename(linux) };
    roots.push(linux);
  }
  const xd = crossDeviceDir(base);
  if (xd) {
    fx.xdev = { dir: xd, label: xd };
    roots.push(xd);
  } else if (fx.winRoot) {
    fx.xdev = { dir: fx.winRoot.linux, label: '/mnt/c (DrvFs)' };
  }
  if (fx.winRoot && xd) fx.xdev = { dir: fx.winRoot.linux, label: '/mnt/c (DrvFs)' };

  let conn;
  let httpChild;
  if (transport === 'stdio') {
    conn = await connectStdio(roots, [], fx.HOME, base);
  } else {
    const { child, url } = await startHttpServer(roots, [], fx.HOME, base);
    httpChild = child;
    await httpAuthCases(url);
    conn = await connectHttp(url);
  }
  const errorsSeen = [];
  const call = wrap(conn, errorsSeen);
  const { tools } = await conn.client.listTools();
  const info = JSON.parse((await call('get_platform_info', {})).content[0].text);
  const env = {
    kind: info.platform.kind,
    defaultShell: info.platform.defaultShell,
    capabilities: info.capabilities,
    distro: info.platform.wsl?.distro,
  };
  console.log(`\n== ${transport}: ${info.platform.label} [${env.kind}], node ${info.platform.nodeVersion}, ${tools.length} tools, roots ${roots.join(' | ')}`);
  if (!fx.links.fileSymlinks) console.log(`   (file symlinks unavailable: ${fx.links.fileLinkError})`);

  const cases = defineCases(env, fx, call);
  for (const [toolsOf, name, fn] of cases) await runCase(transport, toolsOf, name, fn, {});

  // Every error seen in this pass must use the documented structured form
  await runCase(transport, ['(errors)'], `all ${errorsSeen.length} error responses use 'Error [CODE]:' + structuredContent`, async () => {
    const bad = errorsSeen.filter((e) => {
      if (/Input validation error|Invalid arguments|-32602/.test(e.text)) return false; // SDK schema rejection
      const m = ERROR_RE.exec(e.text);
      return !m || e.structuredContent?.error?.code !== m[1];
    });
    assert(!bad.length, `unstructured errors:\n${bad.slice(0, 10).map((e) => `${e.name}: ${e.text.slice(0, 160)}`).join('\n')}`);
  });

  // Coverage: every listed tool needs at least one case
  await runCase(transport, ['(coverage)'], `every tool from tools/list (${tools.length}) has cases`, async () => {
    const names = tools.map((x) => x.name);
    const missing = names.filter((n) => !coveredTools.has(n));
    if (!filter) assert(!missing.length, `tools without cases: ${missing.join(', ')}`);
    const unknown = [...coveredTools].filter((n) => !n.startsWith('(') && !names.includes(n));
    assert(!unknown.length, `cases for unknown tools: ${unknown.join(', ')}`);
  });

  if (transport === 'stdio') await optionCases(base, fx, env);
  await conn.close();
  httpChild?.kill();
  if (!opt.keep) {
    for (const d of [base, fx.winRoot?.linux, xd]) {
      if (!d) continue;
      try {
        // restore permissions that tests may have removed
        for (const f of [join(d, 'root', 'w', 'ro.txt')]) if (existsSync(f)) chmodSync(f, 0o644);
        rmSync(d, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
  return env;
}

const transports = opt.transport === 'all' ? ['stdio', 'http'] : [opt.transport];
let env;
for (const tr of transports) {
  try {
    env = await runTransport(tr);
  } catch (e) {
    results.push({ group: tr, tools: ['(setup)'], name: 'transport setup', status: 'fail', detail: e?.stack ?? String(e) });
    console.log(`FAIL [${tr}] setup: ${e?.stack ?? e}`);
  }
}

const count = (s, g) => results.filter((r) => r.status === s && (!g || r.group === g)).length;
console.log('\n== Results');
for (const g of [...new Set(results.map((r) => r.group))]) {
  console.log(`  ${g.padEnd(8)} total ${String(results.filter((r) => r.group === g).length).padStart(4)}  pass ${String(count('pass', g)).padStart(4)}  limitation ${String(count('limitation', g)).padStart(3)}  fail ${String(count('fail', g)).padStart(3)}`);
}
const limits = results.filter((r) => r.status === 'limitation');
if (limits.length) {
  console.log('\n== Expected platform limitations (asserted)');
  for (const r of limits) console.log(`  [${r.group}] ${r.tools.join(',')}: ${r.name}\n      → ${r.detail}`);
}
const fails = results.filter((r) => r.status === 'fail');
if (fails.length) {
  console.log('\n== Failures');
  for (const r of fails) console.log(`  [${r.group}] ${r.tools.join(',')}: ${r.name}\n      ${String(r.detail).split('\n').slice(0, 6).join('\n      ')}`);
}
console.log(`\nTOTAL ${results.length} cases: ${count('pass')} pass, ${limits.length} limitation, ${fails.length} fail  (platform ${env?.kind ?? '?'}, node ${process.version}, user ${(() => { try { return userInfo().username; } catch { return '?'; } })()})`);
if (opt.json) writeFileSync(opt.json, JSON.stringify({ platform: env?.kind, node: process.version, results }, null, 2));
process.exit(fails.length ? 1 : 0);
