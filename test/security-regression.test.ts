import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createAuditLogger } from '../src/audit-log.js';
import { createToolContext } from '../src/context.js';
import { createPlatformAdapter } from '../src/platform/index.js';
import { assertSafeLocalFetchUrl } from '../src/tools/network.js';
import { assertReadOnlySql } from '../src/tools/sqlite.js';
import { connect } from './helpers.js';

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mcp-sec-reg-')));
const p = (...parts: string[]) => join(root, ...parts);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('SSRF guard regression (local_fetch)', () => {
  it('blocks cloud metadata, public IPs, wildcard bind, non-HTTP schemes, userinfo, and own port', async () => {
    await expect(assertSafeLocalFetchUrl('http://169.254.169.254/latest/meta-data/')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(assertSafeLocalFetchUrl('http://8.8.8.8/')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(assertSafeLocalFetchUrl('http://0.0.0.0:8080/')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(assertSafeLocalFetchUrl('file:///etc/passwd')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(assertSafeLocalFetchUrl('gopher://127.0.0.1:6379/')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(assertSafeLocalFetchUrl('http://user:pass@127.0.0.1:3000/')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(assertSafeLocalFetchUrl('http://127.0.0.1:8123/mcp', 8123)).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });

    const ok = await assertSafeLocalFetchUrl('http://127.0.0.1:3999/health', 8123);
    expect(ok.hostname).toBe('127.0.0.1');
  });
});

describe('SQLite read-only SQL validator regression', () => {
  it('allows read-only statements and rejects mutating or stacked SQL', () => {
    expect(() => assertReadOnlySql('SELECT 1')).not.toThrow();
    expect(() => assertReadOnlySql('WITH cte AS (SELECT 1) SELECT * FROM cte')).not.toThrow();
    expect(() => assertReadOnlySql('EXPLAIN QUERY PLAN SELECT 1')).not.toThrow();
    expect(() => assertReadOnlySql('PRAGMA table_info(users)')).not.toThrow();
    expect(() => assertReadOnlySql('VALUES (1, 2)')).not.toThrow();

    for (const bad of [
      'SELECT 1; DROP TABLE users',
      'INSERT INTO users VALUES (1)',
      'UPDATE users SET name = "x"',
      'DELETE FROM users',
      'ATTACH DATABASE "/tmp/x.db" AS x',
      'PRAGMA journal_mode = WAL',
      'VACUUM',
    ]) {
      expect(() => assertReadOnlySql(bad), bad).toThrow();
    }
  });
});

describe('audit log privacy and rotation', () => {
  it('records only metadata (never secrets or arguments) and rotates when maxBytes is reached', async () => {
    const auditFile = p('audit.jsonl');
    const logger = createAuditLogger({ filePath: auditFile, maxBytes: 1024 });

    const adapter = createPlatformAdapter();
    const secretValue = 'ghp_1234567890abcdef1234567890abcdef1234';
    const ctx = createToolContext({
      adapter,
      config: {
        allowedRoots: [root],
        auditLogFile: auditFile,
      },
    });
    const conn = await connect(ctx);
    try {
      const target = p('note.txt');
      await conn.call('write_file', { path: target, content: `token=${secretValue}\n` });
      await conn.call('read_file', { path: target });
    } finally {
      await conn.close();
    }

    const raw = readFileSync(auditFile, 'utf-8');
    expect(raw).not.toContain(secretValue);
    expect(raw).not.toContain('note.txt');
    const lines = raw.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const entry of lines) {
      expect(Object.keys(entry).sort()).toEqual(['durationMs', 'ok', 'tool', 'transport', 'ts']);
    }
    if (process.platform !== 'win32') {
      expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    }

    // Trigger rotation
    for (let i = 0; i < 20; i++) {
      logger.recordToolCall({ tool: 'read_file', transport: 'stdio', ok: true, durationMs: 1 });
    }
    expect(statSync(`${auditFile}.1`).size).toBeGreaterThanOrEqual(1024);
  });
});

describe('redacted-clobber guard over MCP', () => {
  it('redacts secrets in command output and refuses overwriting a secret-bearing file with redacted placeholders', async () => {
    const adapter = createPlatformAdapter();
    const secret = 'ghp_1234567890abcdef1234567890abcdef1234';
    const target = p('config.txt');
    writeFileSync(target, `GITHUB_TOKEN=${secret}\n`, 'utf-8');

    const ctx = createToolContext({
      adapter,
      config: {
        allowedRoots: [root],
        redactSecrets: true,
      },
    });
    const conn = await connect(ctx);
    try {
      const cmdRes = await conn.call('run_command', {
        command: `node -e "console.log(require('fs').readFileSync('config.txt', 'utf8'))"`,
        cwd: root,
      });
      expect(cmdRes.isError).toBeFalsy();
      expect(cmdRes.text).not.toContain(secret);
      expect(cmdRes.text).toContain('[REDACTED');

      const clobberRes = await conn.call('write_file', {
        path: target,
        content: 'GITHUB_TOKEN=[REDACTED]\n',
      });
      expect(clobberRes.isError).toBe(true);
      expect(readFileSync(target, 'utf-8')).toContain(secret);
    } finally {
      await conn.close();
    }
  });
});

describe('background process manager reliability', () => {
  it('starts, streams output from, and cleanly terminates a cross-platform background process', async () => {
    const adapter = createPlatformAdapter();
    const ctx = createToolContext({
      adapter,
      config: {
        allowedRoots: [root],
      },
    });
    const conn = await connect(ctx);
    try {
      const startRes = await conn.call('start_process', {
        command: 'node -e "console.log(\'READY\'); setInterval(() => {}, 1000)"',
        cwd: root,
        wait_ms: 1500,
      });
      expect(startRes.isError).toBeFalsy();
      const started = JSON.parse(startRes.text);
      expect(started.sessionId).toBeTruthy();

      const readRes = await conn.call('read_process_output', { sessionId: started.sessionId, offset: 0 });
      expect(readRes.isError).toBeFalsy();
      expect(readRes.text).toContain('READY');

      const killRes = await conn.call('kill_process', { sessionId: started.sessionId });
      expect(killRes.isError).toBeFalsy();

      const listRes = await conn.call('list_processes', { includeExited: true });
      expect(listRes.isError).toBeFalsy();
      const listed = JSON.parse(listRes.text);
      const session = listed.processes.find((s: { sessionId: string }) => s.sessionId === started.sessionId);
      expect(session).toBeTruthy();
      expect(session.status).not.toBe('running');
    } finally {
      await conn.close();
    }
  });
});
