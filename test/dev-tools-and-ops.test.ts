import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createAuditLogger } from '../src/audit-log.js';
import { createToolContext } from '../src/context.js';
import { createPlatformAdapter } from '../src/platform/index.js';
import { createTempTokenStore } from '../src/temp-tokens.js';
import {
  assertSafeLocalFetchUrl,
  isAllowedLocalOrLanIp,
  parseLsofListen,
  parseSsListen,
  parseWindowsNetstat,
} from '../src/tools/network.js';
import { assertReadOnlySql } from '../src/tools/sqlite.js';
import { forEachLine } from '../src/text.js';
import { createHttpApp } from '../src/transports/http.js';
import { connect } from './helpers.js';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-dev-ops-')));
const CLI = resolve(__dirname, '..', 'dist', 'index.js');

afterAll(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('redacted-clobber guard', () => {
  it('blocks overwriting a file containing real secrets with literal [REDACTED]', async () => {
    const dir = join(base, 'redact-guard');
    const cfgFile = join(dir, 'app.conf');
    const plainFile = join(dir, 'notes.txt');
    const ctx = createToolContext({
      adapter: createPlatformAdapter(),
      config: { allowedRoots: [base], redactSecrets: true, secretDenylistEnabled: false },
    });
    const conn = await connect(ctx);
    try {
      await conn.call('write_file', {
        path: cfgFile,
        content: 'APP_NAME=demo\nAPI_KEY=sk-proj-1234567890abcdefghijklmno\n',
      });

      // Attempting to write [REDACTED] back into the file containing a real secret is refused
      const clobberWrite = await conn.call('write_file', {
        path: cfgFile,
        content: 'APP_NAME=demo\nAPI_KEY=[REDACTED]\n',
      });
      expect(clobberWrite.isError).toBe(true);
      expect(clobberWrite.structuredContent.error.code).toBe('INVALID_ARGUMENT');
      expect(readFileSync(cfgFile, 'utf-8')).toContain('sk-proj-1234567890abcdefghijklmno');

      const clobberPatch = await conn.call('patch_file', {
        path: cfgFile,
        search: 'sk-proj-1234567890abcdefghijklmno',
        replace: '[REDACTED]',
      });
      expect(clobberPatch.isError).toBe(true);
      expect(clobberPatch.structuredContent.error.code).toBe('INVALID_ARGUMENT');

      // Editing non-secret lines still succeeds
      const okPatch = await conn.call('patch_file', {
        path: cfgFile,
        search: 'APP_NAME=demo',
        replace: 'APP_NAME=prod',
      });
      expect(okPatch.isError).toBeFalsy();

      // Writing [REDACTED] into a plain file without secrets is allowed
      const plainWrite = await conn.call('write_file', {
        path: plainFile,
        content: 'Example placeholder: [REDACTED]\n',
      });
      expect(plainWrite.isError).toBeFalsy();
    } finally {
      await conn.close();
      ctx.dispose?.();
    }
  });
});

describe('privacy-preserving JSONL tool-call audit log', () => {
  it('logs call metadata without arguments and rotates once maxBytes is reached', async () => {
    const auditFile = join(base, 'audit', 'tool-calls.jsonl');
    const secretArg = 'super-sensitive-arg-value-999';
    const ctx = createToolContext({
      adapter: createPlatformAdapter(),
      config: {
        allowedRoots: [base],
        auditLogFile: auditFile,
        auditLogMaxMb: 1,
      },
    });
    const conn = await connect(ctx);
    try {
      await conn.call('exists', { path: join(base, secretArg) });
      await conn.call('read_file', { path: join(base, 'missing-file.txt') });

      // Audit log file itself is blocked from AI access
      const readAudit = await conn.call('read_file', { path: auditFile });
      expect(readAudit.isError).toBe(true);
      expect(readAudit.structuredContent.error.code).toBe('ACCESS_DENIED');

      const raw = readFileSync(auditFile, 'utf-8');
      expect(raw).not.toContain(secretArg);
      const lines = raw.trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(lines[0]).toMatchObject({ tool: 'exists', ok: true });
      expect(typeof lines[0].durationMs).toBe('number');
      expect(lines[1]).toMatchObject({ tool: 'read_file', ok: false, errorCode: 'NOT_FOUND' });
    } finally {
      await conn.close();
      ctx.dispose?.();
    }

    // Rotation test with small maxBytes
    const rotFile = join(base, 'audit', 'rot.jsonl');
    const logger = createAuditLogger({ filePath: rotFile, maxBytes: 1024 });
    for (let i = 0; i < 30; i++) {
      logger.recordToolCall({ tool: 'exists', transport: 'stdio', ok: true, durationMs: 1 });
    }
    expect(existsSync(`${rotFile}.1`)).toBe(true);
  });
});

describe('temporary scoped HTTP tokens', () => {
  it('mints, verifies, extends, revokes, enforces noSelfRevoke, and never stores plaintext tokens', async () => {
    let fakeNow = 10_000_000;
    const tokenFile = join(base, 'temp-tokens.json');
    const store = createTempTokenStore({ filePath: tokenFile, now: () => fakeNow });

    const { token: tok1, record: rec1 } = store.mint({ name: 'chat-a', ttlMinutes: 60 });
    const { token: tokShared, record: recShared } = store.mint({
      name: 'shared-worker',
      ttlMinutes: 60,
      noSelfRevoke: true,
    });
    expect(tok1.startsWith('lmcp_tmp_')).toBe(true);
    expect(readFileSync(tokenFile, 'utf-8')).not.toContain(tok1);
    expect(readFileSync(tokenFile, 'utf-8')).not.toContain(tokShared);

    expect(store.verifyBearer(tok1)).toMatchObject({ status: 'valid', record: { id: rec1.id, name: 'chat-a' } });
    expect(() => store.mint({ name: 'CHAT-A' })).toThrow(/already exists/i);

    const extended = store.extend('chat-a', 30);
    expect(new Date(extended.expiresAt).getTime()).toBe(fakeNow + 90 * 60 * 1000);
    expect(() => store.extend('chat-a', 8 * 24 * 60)).toThrow(/7 days/i);

    // HTTP integration: authenticate with temp token + self-revoke via DELETE /mcp
    const ctx = createToolContext({
      adapter: createPlatformAdapter(),
      config: { transport: 'http', port: 0, host: '127.0.0.1', allowedRoots: [base], tempTokensFile: tokenFile },
    });
    ctx.tempTokens = store;
    const app = createHttpApp(ctx);
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    try {
      // Unauthenticated -> 401
      expect((await fetch(`http://127.0.0.1:${port}/mcp`)).status).toBe(401);
      // Valid temp token -> 200
      expect(
        (await fetch(`http://127.0.0.1:${port}/mcp`, { headers: { Authorization: `Bearer ${tok1}` } })).status
      ).toBe(200);

      // Shared token cannot self-revoke -> 403
      const sharedRevoke = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokShared}` },
      });
      expect(sharedRevoke.status).toBe(403);
      expect(await sharedRevoke.json()).toMatchObject({ error: 'self_revoke_disabled' });

      // Regular temp token self-revokes via DELETE /mcp -> 200, then returns 401
      const selfRevoke = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tok1}` },
      });
      expect(selfRevoke.status).toBe(200);
      expect(
        (await fetch(`http://127.0.0.1:${port}/mcp`, { headers: { Authorization: `Bearer ${tok1}` } })).status
      ).toBe(401);

      // Revoke remaining via store
      store.revoke(recShared.id);
      expect(store.verifyBearer(tokShared)).toEqual({ status: 'retired' });
    } finally {
      app.disposeSessions?.();
      server.close();
      ctx.dispose?.();
    }
  });

  it.skipIf(!existsSync(CLI))('manages temp tokens via CLI subcommand', () => {
    const cliFile = join(base, 'cli-temp-tokens.json');
    const minted = JSON.parse(
      execFileSync(process.execPath, [CLI, 'temp-token', 'mint', '--name', 'demo', '--file', cliFile], {
        encoding: 'utf-8',
      })
    );
    expect(minted.token).toMatch(/^lmcp_tmp_/);
    expect(minted.name).toBe('demo');

    const listed = JSON.parse(
      execFileSync(process.execPath, [CLI, 'temp-token', 'list', '--file', cliFile], { encoding: 'utf-8' })
    );
    expect(listed.tokens).toHaveLength(1);
    expect(listed.tokens[0].status).toBe('active');

    const revoked = JSON.parse(
      execFileSync(process.execPath, [CLI, 'temp-token', 'revoke', 'demo', '--file', cliFile], { encoding: 'utf-8' })
    );
    expect(revoked.status).toBe('revoked');
  });
});

describe('git read-only tool', () => {
  it('returns structured status, diff, log, and tags for a real git repo', async () => {
    const adapter = createPlatformAdapter();
    if (!adapter.findExecutable('git')) return;

    const repo = join(base, 'sample-repo');
    const ctx = createToolContext({ adapter, config: { allowedRoots: [base], readOnly: true } });
    execFileSync('git', ['init', repo], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test User'], { stdio: 'pipe' });
    writeFileSync(join(repo, 'hello.txt'), 'line 1\n', 'utf-8');
    execFileSync('git', ['-C', repo, 'add', 'hello.txt'], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'Initial commit'], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'tag', 'v0.1.0'], { stdio: 'pipe' });
    writeFileSync(join(repo, 'hello.txt'), 'line 1\nline 2\n', 'utf-8');
    writeFileSync(join(repo, 'new.txt'), 'untracked\n', 'utf-8');

    const conn = await connect(ctx);
    try {
      const status = JSON.parse((await conn.call('git', { path: repo, op: 'status' })).text);
      expect(status.clean).toBe(false);
      expect(status.modified.some((m: any) => m.path === 'hello.txt')).toBe(true);
      expect(status.untracked).toContain('new.txt');

      const diff = await conn.call('git', { path: repo, op: 'diff', file: 'hello.txt' });
      expect(diff.text).toContain('+line 2');

      const logRes = JSON.parse((await conn.call('git', { path: repo, op: 'log', limit: 5 })).text);
      expect(logRes.commits[0].subject).toBe('Initial commit');

      const tagsRes = JSON.parse((await conn.call('git', { path: repo, op: 'tags' })).text);
      expect(tagsRes.tags).toContain('v0.1.0');

      const showRes = await conn.call('git', { path: repo, op: 'show', ref: 'HEAD' });
      expect(showRes.text).toContain('Initial commit');
      expect(showRes.text).toContain('+line 1');

      const blameRes = JSON.parse(
        (await conn.call('git', { path: repo, op: 'blame', file: 'hello.txt', line_start: 1, line_end: 1 })).text
      );
      expect(blameRes.count).toBe(1);
      expect(blameRes.lines[0]).toMatchObject({ line: 1, author: 'Test User', summary: 'Initial commit', content: 'line 1' });

      const badRef = await conn.call('git', { path: repo, op: 'log', ref: '--exec=evil' });
      expect(badRef.isError).toBe(true);
      expect(badRef.structuredContent.error.code).toBe('INVALID_ARGUMENT');
    } finally {
      await conn.close();
      ctx.dispose?.();
    }
  });
});

describe('network tools (port_status, kill_port, local_fetch)', () => {
  it('parses netstat, lsof, and ss listening port tables cleanly', () => {
    expect(
      parseWindowsNetstat(`
  TCP    127.0.0.1:8123         0.0.0.0:0              LISTENING       4321
  TCP    [::1]:3000             [::]:0                 LISTENING       9876
  TCP    127.0.0.1:5000         127.0.0.1:5001         ESTABLISHED     1111
`)
    ).toEqual([
      { port: 8123, pid: 4321, address: '127.0.0.1' },
      { port: 3000, pid: 9876, address: '[::1]' },
    ]);

    expect(
      parseLsofListen(`COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
node    1234 alice 20u IPv4 0x123 0t0 TCP 127.0.0.1:5173 (LISTEN)`)
    ).toEqual([{ port: 5173, pid: 1234, address: '127.0.0.1', command: 'node' }]);

    expect(
      parseSsListen(`State Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0 511 127.0.0.1:8080 0.0.0.0:* users:(("node",pid=5555,fd=21))`)
    ).toEqual([{ port: 8080, pid: 5555, address: '127.0.0.1', command: 'node' }]);
  });

  it('enforces SSRF rules, own-port protection, redirect re-checking, and bounded body reads in local_fetch', async () => {
    expect(isAllowedLocalOrLanIp('127.0.0.1')).toBe(true);
    expect(isAllowedLocalOrLanIp('::1')).toBe(true);
    expect(isAllowedLocalOrLanIp('192.168.1.10')).toBe(true);
    expect(isAllowedLocalOrLanIp('10.0.0.5')).toBe(true);
    expect(isAllowedLocalOrLanIp('172.16.5.4')).toBe(true);
    expect(isAllowedLocalOrLanIp('169.254.169.254')).toBe(false);
    expect(isAllowedLocalOrLanIp('8.8.8.8')).toBe(false);
    expect(isAllowedLocalOrLanIp('0.0.0.0')).toBe(false);

    await expect(assertSafeLocalFetchUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/blocked/i);
    await expect(assertSafeLocalFetchUrl('http://8.8.8.8/')).rejects.toThrow(/blocked/i);
    await expect(assertSafeLocalFetchUrl('http://127.0.0.1:8123/health', 8123)).rejects.toThrow(/own loopback port/i);

    const targetServer = createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=topsecret' });
        res.end(JSON.stringify({ msg: 'hello', token: 'sk-proj-1234567890abcdefghijklmno' }));
      } else if (req.url === '/redirect-evil') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
      } else if (req.url === '/big') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('A'.repeat(5000));
      }
    });
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
    const targetPort = (targetServer.address() as { port: number }).port;

    const ctx = createToolContext({
      adapter: createPlatformAdapter(),
      config: { allowedRoots: [base], redactSecrets: true },
    });
    ctx.activeHttpPort = 8123;
    const conn = await connect(ctx);
    try {
      const okRes = JSON.parse((await conn.call('local_fetch', { url: `http://127.0.0.1:${targetPort}/ok` })).text);
      expect(okRes.status).toBe(200);
      expect(okRes.headers['set-cookie']).toBe('[REDACTED]');
      expect(okRes.body).toContain('[REDACTED]');
      expect(okRes.body).not.toContain('sk-proj-1234567890abcdefghijklmno');

      const evilRedirect = await conn.call('local_fetch', { url: `http://127.0.0.1:${targetPort}/redirect-evil` });
      expect(evilRedirect.isError).toBe(true);
      expect(evilRedirect.structuredContent.error.code).toBe('ACCESS_DENIED');

      const bigRes = JSON.parse(
        (await conn.call('local_fetch', { url: `http://127.0.0.1:${targetPort}/big`, max_bytes: 1024 })).text
      );
      expect(bigRes.truncated).toBe(true);
      expect(bigRes.body.length).toBe(1024);

      // kill_port refuses own activeHttpPort
      const selfKill = await conn.call('kill_port', { port: 8123 });
      expect(selfKill.isError).toBe(true);
      expect(selfKill.structuredContent.error.code).toBe('ACCESS_DENIED');
    } finally {
      await conn.close();
      targetServer.close();
      ctx.dispose?.();
    }
  });
});

describe('sqlite read-only tools', () => {
  it('validates read-only SQL strictly', () => {
    expect(assertReadOnlySql('SELECT * FROM users;')).toBe('SELECT * FROM users');
    expect(assertReadOnlySql('-- comment\nWITH cte AS (SELECT 1) SELECT * FROM cte')).toMatch(/^WITH/);
    expect(assertReadOnlySql('/* hi */ PRAGMA table_info(users)')).toMatch(/^PRAGMA/);
    expect(() => assertReadOnlySql('DELETE FROM users')).toThrow(/read-only/i);
    expect(() => assertReadOnlySql('INSERT INTO users VALUES (1)')).toThrow(/read-only/i);
    expect(() => assertReadOnlySql('SELECT 1; DROP TABLE users')).toThrow(/single read-only/i);
    expect(() => assertReadOnlySql('PRAGMA journal_mode = WAL')).toThrow(/Mutating PRAGMA/i);
  });

  it('inspects schema and runs bounded read-only queries via node:sqlite', async () => {
    let DatabaseSync: any;
    try {
      ({ DatabaseSync } = await import('node:sqlite' as string));
    } catch {
      return; // Node < 22.5
    }

    const dbPath = join(base, 'test.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT);
      INSERT INTO items (name, note) VALUES ('alpha', 'ok'), ('beta', 'sk-proj-1234567890abcdefghijklmno'), ('gamma', 'ok');
    `);
    db.close();

    const ctx = createToolContext({
      adapter: createPlatformAdapter(),
      config: { allowedRoots: [base], readOnly: true, redactSecrets: true },
    });
    const conn = await connect(ctx);
    try {
      const schema = JSON.parse((await conn.call('sqlite_schema', { path: dbPath })).text);
      expect(schema.tables).toHaveLength(1);
      expect(schema.tables[0].name).toBe('items');
      expect(schema.tables[0].columns.map((c: any) => c.name)).toEqual(['id', 'name', 'note']);

      const query = JSON.parse(
        (await conn.call('sqlite_query', { path: dbPath, sql: 'SELECT id, name, note FROM items ORDER BY id', max_rows: 2 })).text
      );
      expect(query.count).toBe(2);
      expect(query.totalRows).toBe(3);
      expect(query.truncated).toBe(true);
      expect(query.rows[1].note).toBe('[REDACTED]');

      const blocked = await conn.call('sqlite_query', { path: dbPath, sql: 'DROP TABLE items' });
      expect(blocked.isError).toBe(true);
      expect(blocked.structuredContent.error.code).toBe('INVALID_ARGUMENT');
    } finally {
      await conn.close();
      ctx.dispose?.();
    }
  });
});

describe('early-stop streaming, bounded search, .git protection, and transactional apply_patch', () => {
  it('stops streaming large files early in forEachLine, head_file, and ranged read_file', async () => {
    const bigFile = join(base, 'big-stream.log');
    const chunkLine = 'x'.repeat(100) + '\n';
    writeFileSync(bigFile, 'first-line\nsecond-line\nthird-line\n' + chunkLine.repeat(12_000), 'utf-8');

    const res = await forEachLine(bigFile, (_line, i) => {
      if (i >= 2) return false;
    });
    expect(res).toEqual({ linesRead: 3, stoppedEarly: true });

    const ctx = createToolContext({ adapter: createPlatformAdapter(), config: { allowedRoots: [base] } });
    const conn = await connect(ctx);
    try {
      const head = await conn.call('head_file', { path: bigFile, lines: 2 });
      expect(head.text).toContain('stopped early');
      expect(head.text).toContain('first-line');
      expect(head.text).toContain('second-line');
      expect(head.text).not.toContain('third-line');

      const ranged = await conn.call('read_file', { path: bigFile, line_start: 2, line_end: 3 });
      expect(ranged.text).toContain('stopped early');
      expect(ranged.text).toContain('second-line');
      expect(ranged.text).toContain('third-line');
    } finally {
      await conn.close();
      ctx.dispose?.();
    }
  });

  it('prunes heavy build/vendor dirs and enforces visit budgets in find_files and grep', async () => {
    const searchDir = join(base, 'bounded-search');
    mkdirSync(join(searchDir, 'src'), { recursive: true });
    mkdirSync(join(searchDir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(searchDir, 'target', 'debug'), { recursive: true });
    writeFileSync(join(searchDir, 'src', 'app.ts'), 'export const NEEDLE = 1;\n', 'utf-8');
    writeFileSync(join(searchDir, 'node_modules', 'pkg', 'dep.ts'), 'export const NEEDLE = 2;\n', 'utf-8');
    writeFileSync(join(searchDir, 'target', 'debug', 'out.ts'), 'export const NEEDLE = 3;\n', 'utf-8');

    const ctx = createToolContext({ adapter: createPlatformAdapter(), config: { allowedRoots: [base] } });
    const conn = await connect(ctx);
    try {
      const foundDefault = JSON.parse((await conn.call('find_files', { directory: searchDir, pattern: '*.ts' })).text);
      expect(foundDefault.matches).toEqual(['src/app.ts']);
      expect(foundDefault.skippedIgnoredDirs).toEqual(['node_modules', 'target']);

      const foundAll = JSON.parse(
        (await conn.call('find_files', { directory: searchDir, pattern: '*.ts', include_ignored: true })).text
      );
      expect(foundAll.matches.sort()).toEqual(['node_modules/pkg/dep.ts', 'src/app.ts', 'target/debug/out.ts']);

      const grepDefault = JSON.parse((await conn.call('grep', { directory: searchDir, pattern: 'NEEDLE' })).text);
      expect(grepDefault.count).toBe(1);
      expect(grepDefault.matches[0].file).toBe('src/app.ts');
      expect(grepDefault.skippedIgnoredDirs).toEqual(['node_modules', 'target']);

      // Visit budget enforcement
      const manyDir = join(base, 'many-files');
      mkdirSync(manyDir, { recursive: true });
      for (let i = 0; i < 120; i++) {
        writeFileSync(join(manyDir, `f_${i}.txt`), 'hello\n', 'utf-8');
      }
      const cappedFind = JSON.parse(
        (await conn.call('find_files', { directory: manyDir, pattern: '*.nomatch', max_visited: 100 })).text
      );
      expect(cappedFind.truncated).toBe(true);
      expect(cappedFind.truncatedReason).toBe('visit_limit');

      const cappedGrep = JSON.parse(
        (await conn.call('grep', { directory: manyDir, pattern: 'NO_SUCH_TOKEN', max_visited_files: 50 })).text
      );
      expect(cappedGrep.truncated).toBe(true);
      expect(cappedGrep.truncatedReason).toBe('visit_limit');
    } finally {
      await conn.close();
      ctx.dispose?.();
    }
  });

  it('protects .git internals from writes, patches, moves, chmod, and deletes', async () => {
    const repoDir = join(base, 'protected-git');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    const gitHead = join(repoDir, '.git', 'HEAD');
    writeFileSync(gitHead, 'ref: refs/heads/main\n', 'utf-8');

    const ctx = createToolContext({ adapter: createPlatformAdapter(), config: { allowedRoots: [base] } });
    const conn = await connect(ctx);
    try {
      for (const callRes of [
        await conn.call('write_file', { path: gitHead, content: 'corrupted' }),
        await conn.call('patch_file', { path: gitHead, search: 'main', replace: 'evil' }),
        await conn.call('delete', { path: gitHead }),
        await conn.call('move', { source: gitHead, destination: join(repoDir, 'moved-head') }),
        await conn.call('chmod', { path: gitHead, mode: '600' }),
      ]) {
        expect(callRes.isError).toBe(true);
        expect(callRes.structuredContent.error.code).toBe('ACCESS_DENIED');
      }
      expect(readFileSync(gitHead, 'utf-8')).toBe('ref: refs/heads/main\n');
    } finally {
      await conn.close();
      ctx.dispose?.();
    }
  });

  it('applies multi-file unified diffs transactionally with dry_run and all-or-nothing preflight', async () => {
    const ws = join(base, 'patch-ws');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'keep.txt'), 'alpha\r\nbeta\r\ngamma\r\n', 'utf-8');
    writeFileSync(join(ws, 'remove.txt'), 'bye\n', 'utf-8');

    const multiPatch = [
      '--- a/keep.txt',
      '+++ b/keep.txt',
      '@@ -1,3 +1,3 @@',
      ' alpha',
      '-beta',
      '+BETA',
      ' gamma',
      '--- /dev/null',
      '+++ b/added.txt',
      '@@ -0,0 +1,2 @@',
      '+line one',
      '+line two',
      '--- a/remove.txt',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-bye',
    ].join('\n');

    const ctx = createToolContext({ adapter: createPlatformAdapter(), config: { allowedRoots: [base] } });
    const conn = await connect(ctx);
    try {
      // Dry run validates without touching disk
      const dry = JSON.parse((await conn.call('apply_patch', { patch: multiPatch, cwd: ws, dry_run: true })).text);
      expect(dry.dry_run).toBe(true);
      expect(dry.summary).toEqual(['M keep.txt', 'A added.txt', 'D remove.txt']);
      expect(readFileSync(join(ws, 'keep.txt'), 'utf-8')).toBe('alpha\r\nbeta\r\ngamma\r\n');
      expect(existsSync(join(ws, 'added.txt'))).toBe(false);
      expect(existsSync(join(ws, 'remove.txt'))).toBe(true);

      // Failing second file leaves first file untouched (transactional preflight)
      const brokenPatch = [
        '--- a/keep.txt',
        '+++ b/keep.txt',
        '@@ -1,3 +1,3 @@',
        ' alpha',
        '-beta',
        '+SHOULD_NOT_WRITE',
        ' gamma',
        '--- a/remove.txt',
        '+++ b/remove.txt',
        '@@ -1,1 +1,1 @@',
        '-WRONG_CONTEXT',
        '+oops',
      ].join('\n');
      const broken = await conn.call('apply_patch', { patch: brokenPatch, cwd: ws });
      expect(broken.isError).toBe(true);
      expect(broken.structuredContent.error.code).toBe('INVALID_ARGUMENT');
      expect(readFileSync(join(ws, 'keep.txt'), 'utf-8')).toBe('alpha\r\nbeta\r\ngamma\r\n');

      // Real apply commits all three files and preserves CRLF in keep.txt
      const applied = JSON.parse((await conn.call('apply_patch', { patch: multiPatch, cwd: ws })).text);
      expect(applied.clean).toBe(true);
      expect(readFileSync(join(ws, 'keep.txt'), 'utf-8')).toBe('alpha\r\nBETA\r\ngamma\r\n');
      expect(readFileSync(join(ws, 'added.txt'), 'utf-8')).toBe('line one\nline two\n');
      expect(existsSync(join(ws, 'remove.txt'))).toBe(false);
    } finally {
      await conn.close();
      ctx.dispose?.();
    }
  });
});
