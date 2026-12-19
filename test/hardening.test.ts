import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig, parseCliArgs } from '../src/config.js';
import { createToolContext } from '../src/context.js';
import { writeFileAtomic } from '../src/fs-atomic.js';
import { createSecretRedactor, formatCommandOutput, isSensitiveEnvVarName } from '../src/output-shaping.js';
import { createPlatformAdapter } from '../src/platform/index.js';
import { replaceWithRE2, withSafeRegex } from '../src/regex.js';
import { createSandbox } from '../src/safety.js';
import { createSensitiveMatcher, splitPatternList } from '../src/sensitive.js';
import {
  assertArgsNotSensitive,
  assertWhitelistedCommand,
  buildShellWhitelist,
  parseWhitelistCommand,
} from '../src/shell-whitelist.js';
import { connect, fakeAdapter } from './helpers.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-hardening-')));
const p = (...parts: string[]) => join(root, ...parts);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('secret denylist', () => {
  it('blocks default sensitive files, dot-directories, and Windows ADS artifacts', () => {
    const matcher = createSensitiveMatcher({ enabled: true });
    expect(matcher.isSensitive('/proj/.env')).toBe(true);
    expect(matcher.isSensitive('/proj/.env.production')).toBe(true);
    expect(matcher.isSensitive('/proj/certs/server.pem')).toBe(true);
    expect(matcher.isSensitive('/proj/certs/private.key')).toBe(true);
    expect(matcher.isSensitive('/home/alice/.ssh/id_rsa')).toBe(true);
    expect(matcher.isSensitive('/home/alice/.aws/credentials')).toBe(true);
    expect(matcher.isSensitive('C:\\Users\\alice\\AppData\\Roaming\\gcloud\\application_default_credentials.json')).toBe(true);
    expect(matcher.isSensitive('C:\\proj\\.env:secret')).toBe(true);
    expect(matcher.isSensitive('C:\\proj\\.env. ')).toBe(true);
    expect(matcher.isSensitive('/proj/src/index.ts')).toBe(false);
  });

  it('supports selective --allow unblocking while respecting splitPatternList', () => {
    expect(splitPatternList('.env.example, *.{crt,cer};custom/file.txt')).toEqual([
      '.env.example',
      '*.{crt,cer}',
      'custom/file.txt',
    ]);
    const matcher = createSensitiveMatcher({
      enabled: true,
      allowPatterns: ['.env.example'],
    });
    expect(matcher.isSensitive('/proj/.env.example')).toBe(false);
    expect(matcher.isSensitive('/proj/.env')).toBe(true);
    expect(matcher.isSensitive('/proj/.env.local')).toBe(true);
  });

  it('blocks reading/writing sensitive files and hides them from listings and search', async () => {
    const dir = p('sec-test');
    const adapter = createPlatformAdapter();
    const ctx = createToolContext({
      adapter,
      config: {
        allowedRoots: [root],
        allowedSensitivePatterns: ['.env.example'],
      },
    });

    // Seed files directly on disk
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(dir, '.ssh'), { recursive: true });
    writeFileSync(join(dir, '.env'), 'SECRET_KEY=topsecret\n');
    writeFileSync(join(dir, '.env.example'), 'SECRET_KEY=changeme\n');
    writeFileSync(join(dir, 'server.pem'), 'PEMDATA\n');
    writeFileSync(join(dir, '.ssh', 'id_ed25519'), 'PRIVATE\n');
    writeFileSync(join(dir, 'visible.txt'), 'hello SECRET_KEY\n');

    const conn = await connect(ctx);
    try {
      const envRead = await conn.call('read_file', { path: join(dir, '.env') });
      expect(envRead.isError).toBe(true);
      expect(envRead.structuredContent.error.code).toBe('ACCESS_DENIED');

      const pemWrite = await conn.call('write_file', { path: join(dir, 'new.pem'), content: 'x' });
      expect(pemWrite.isError).toBe(true);
      expect(pemWrite.structuredContent.error.code).toBe('ACCESS_DENIED');

      const exRead = await conn.call('read_file', { path: join(dir, '.env.example') });
      expect(exRead.isError).toBeFalsy();
      expect(exRead.text).toContain('changeme');

      const list = JSON.parse((await conn.call('list_directory', { path: dir, show_hidden: true })).text);
      const names = list.entries.map((e: any) => e.name);
      expect(names).toContain('visible.txt');
      expect(names).toContain('.env.example');
      expect(names).not.toContain('.env');
      expect(names).not.toContain('server.pem');

      const found = JSON.parse((await conn.call('find_files', { directory: dir, pattern: '*' })).text);
      expect(found.matches).toContain('visible.txt');
      expect(found.matches).not.toContain('.env');
      expect(found.matches).not.toContain('server.pem');

      const grepped = JSON.parse((await conn.call('grep', { directory: dir, pattern: 'SECRET_KEY' })).text);
      expect(grepped.matches.map((m: any) => m.file).sort()).toEqual(['.env.example', 'visible.txt']);
    } finally {
      await conn.close();
    }
  });
});

describe('RE2 safe regex', () => {
  it('evaluates pathological backtracking patterns in linear time without hanging', () => {
    const input = 'a'.repeat(100) + 'c';
    const matched = withSafeRegex('(a+)+b', '', (re) => {
      const start = Date.now();
      const hit = re.test(input);
      expect(Date.now() - start).toBeLessThan(200);
      return hit;
    });
    expect(matched).toBe(false);
  });

  it('rejects lookaround and backreferences with INVALID_ARGUMENT', () => {
    expect(() => withSafeRegex('foo(?=bar)', '', () => true)).toThrow(/INVALID_ARGUMENT|unsupported RE2/i);
    expect(() => withSafeRegex('(a)\\1', '', () => true)).toThrow(/INVALID_ARGUMENT|unsupported RE2/i);
  });

  it('handles astral unicode / emoji offsets cleanly in replaceWithRE2', () => {
    const res = replaceWithRE2('🚀 item-1 and 🎉 item-2!', 'item-(\\d)', '[$1]', true);
    expect(res).toEqual({ content: '🚀 [1] and 🎉 [2]!', count: 2 });

    const single = replaceWithRE2('🚀 item-1 and 🎉 item-2!', 'item-(\\d)', '[$1]', false);
    expect(single).toEqual({ content: '🚀 [1] and 🎉 item-2!', count: 1 });
  });
});

describe('atomic write', () => {
  it('writes new and existing files without leaving temporary files behind', async () => {
    const file = p('atomic.txt');
    await writeFileAtomic(file, 'v1');
    expect(readFileSync(file, 'utf-8')).toBe('v1');

    if (process.platform !== 'win32') {
      chmodSync(file, 0o750);
    }
    await writeFileAtomic(file, 'v2-updated');
    expect(readFileSync(file, 'utf-8')).toBe('v2-updated');
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o750);
    }

    const leftovers = readdirSync(root).filter((n) => n.includes('.tmp'));
    expect(leftovers).toEqual([]);

    const subDir = p('existing-dir');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(subDir, { recursive: true });
    await expect(writeFileAtomic(subDir, 'nope')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('refuses overwriting a read-only file without leaving temporary files behind', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const roFile = p('atomic-ro.txt');
    await writeFileAtomic(roFile, 'original');
    chmodSync(roFile, 0o444);
    try {
      await expect(writeFileAtomic(roFile, 'overwritten')).rejects.toMatchObject({
        code: expect.stringMatching(/^EACCES|EPERM$/),
      });
      expect(readFileSync(roFile, 'utf-8')).toBe('original');
      expect(readdirSync(root).filter((n) => n.includes('.tmp'))).toEqual([]);
    } finally {
      chmodSync(roFile, 0o644);
    }
  });
});

describe('output shaping and secret redaction', () => {
  it('redacts explicit server keys and common token formats', () => {
    const redactor = createSecretRedactor({
      enabled: true,
      explicitSecrets: ['super-secret-api-key-123'],
    });
    const text = [
      'key=super-secret-api-key-123',
      'Authorization: Bearer my-bearer-secret-xyz',
      'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
      'AKIAIOSFODNN7EXAMPLE',
      'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    ].join('\n');
    const redacted = redactor.redact(text);
    expect(redacted).not.toContain('super-secret-api-key-123');
    expect(redacted).not.toContain('my-bearer-secret-xyz');
    expect(redacted).not.toContain('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
    expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(redacted).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456');
    expect(isSensitiveEnvVarName('MY_SECRET_TOKEN')).toBe(true);
    expect(isSensitiveEnvVarName('PATH')).toBe(false);
  });

  it('shapes large outputs with spill file readable via read_file', async () => {
    const spillDir = p('spill');
    const redactor = createSecretRedactor({ enabled: true, explicitSecrets: ['my-hidden-token-999'] });
    const lines = Array.from({ length: 1200 }, (_, i) => `line-${i}: \x1b[32mok\x1b[0m my-hidden-token-999`).join('\n');
    const shaped = formatCommandOutput(lines, {
      shapeEnabled: true,
      redactor,
      spillDir,
      headChars: 400,
      tailChars: 200,
    });
    expect(shaped.text).toContain('[output shaped:');
    expect(shaped.text).not.toContain('\x1b[');
    expect(shaped.text).not.toContain('my-hidden-token-999');
    expect(shaped.spillFile).toBeTruthy();
    expect(existsSync(shaped.spillFile!)).toBe(true);
    expect(readFileSync(shaped.spillFile!, 'utf-8')).not.toContain('my-hidden-token-999');

    // Verify spillDir is readable via read_file even when outside allowedRoots
    const adapter = createPlatformAdapter();
    const ctx = createToolContext({
      adapter,
      config: {
        allowedRoots: [p('empty-allowed')],
        spillDir,
      },
    });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(p('empty-allowed'), { recursive: true });
    const conn = await connect(ctx);
    try {
      const readRes = await conn.call('read_file', { path: shaped.spillFile!, line_start: 1, line_end: 3 });
      expect(readRes.isError).toBeFalsy();
      expect(readRes.text).toContain('line-0: ok [REDACTED]');

      // Writes to spillDir must still be denied
      const writeRes = await conn.call('write_file', { path: join(spillDir, 'x.txt'), content: 'bad' });
      expect(writeRes.isError).toBe(true);
      expect(writeRes.structuredContent.error.code).toBe('ACCESS_DENIED');
    } finally {
      await conn.close();
    }
  });

  it('redacts sensitive environment variables in get_env_var', async () => {
    process.env.MCP_TEST_SECRET_TOKEN = 'should-not-leak-value';
    try {
      const ctx = createToolContext({
        adapter: createPlatformAdapter(),
        config: { allowedRoots: [root], redactSecrets: true },
      });
      const conn = await connect(ctx);
      try {
        const res = JSON.parse((await conn.call('get_env_var', { name: 'MCP_TEST_SECRET_TOKEN' })).text);
        expect(res).toMatchObject({ name: 'MCP_TEST_SECRET_TOKEN', exists: true, value: '[REDACTED]', redacted: true });
      } finally {
        await conn.close();
      }
    } finally {
      delete process.env.MCP_TEST_SECRET_TOKEN;
    }
  });
});

describe('shell whitelist mode', () => {
  it('parses commands without shell and rejects dangerous chaining operators', () => {
    expect(parseWhitelistCommand('git status -s "my file.txt"')).toEqual({
      bin: 'git',
      args: ['status', '-s', 'my file.txt'],
    });
    expect(parseWhitelistCommand("grep 'a|b' file.txt")).toEqual({
      bin: 'grep',
      args: ['a|b', 'file.txt'],
    });
    expect(() => parseWhitelistCommand('ls && rm -rf /')).toThrow(/not allowed in whitelist mode/);
    expect(() => parseWhitelistCommand('cat file.txt | grep x')).toThrow(/not allowed in whitelist mode/);
    expect(() => parseWhitelistCommand('echo $(whoami)')).toThrow(/not allowed in whitelist mode/);
  });

  it('enforces binary, subcommand, git read-only forms, and sensitive arg blocks', () => {
    const whitelist = buildShellWhitelist('linux', ['customtool:info|check']);
    expect(() => assertWhitelistedCommand('git', ['status'], whitelist)).not.toThrow();
    expect(() => assertWhitelistedCommand('git', ['branch', '-a'], whitelist)).not.toThrow();
    expect(() => assertWhitelistedCommand('git', ['branch', '-D', 'main'], whitelist)).toThrow(/read-only forms/);
    expect(() => assertWhitelistedCommand('git', ['ls-remote', 'ext::sh -c id'], whitelist)).toThrow(/ls-remote/);
    expect(() => assertWhitelistedCommand('git', ['push'], whitelist)).toThrow(/not allowed in whitelist mode/);
    expect(() => assertWhitelistedCommand('rm', ['-rf', '/'], whitelist)).toThrow(/not in the shell whitelist/);
    expect(() => assertWhitelistedCommand('/bin/ls', [], whitelist)).toThrow(/Direct path execution/);
    expect(() => assertWhitelistedCommand('customtool', ['info'], whitelist)).not.toThrow();

    const adapter = fakeAdapter('linux');
    const sandbox = createSandbox(adapter, ['/proj'], ['/proj/blocked']);
    expect(() => assertArgsNotSensitive(['.env'], '/proj', sandbox, adapter.path)).toThrow(/sensitive file/);
    expect(() => assertArgsNotSensitive(['--file=/proj/blocked/x'], '/proj', sandbox, adapter.path)).toThrow(/blocked path/);
  });

  it('runs whitelisted binaries via MCP and rejects non-whitelisted ones', async () => {
    const adapter = createPlatformAdapter();
    const ctx = createToolContext({
      adapter,
      config: {
        allowedRoots: [root],
        shellMode: 'whitelist',
      },
    });
    const conn = await connect(ctx);
    try {
      const okRes = await conn.call('run_command', { command: 'node -v', cwd: root });
      expect(okRes.isError).toBeFalsy();
      expect(okRes.text.trim()).toMatch(/^v\d+\.\d+\.\d+/);

      const deniedRes = await conn.call('run_command', { command: 'whoami; ls', cwd: root });
      expect(deniedRes.isError).toBe(true);
      expect(deniedRes.structuredContent.error.code).toBe('ACCESS_DENIED');

      const shellPick = await conn.call('run_command', { command: 'node -v', shell: 'bash', cwd: root });
      expect(shellPick.isError).toBe(true);
      expect(shellPick.structuredContent.error.code).toBe('INVALID_ARGUMENT');
    } finally {
      await conn.close();
    }
  });
});

describe('phase 1 config flags and env vars', () => {
  it('parses secret denylist, shell whitelist, and output shaping flags', () => {
    const linux = fakeAdapter('linux');
    const cfg = loadConfig(
      parseCliArgs([
        '--allow',
        '.env.example',
        '--no-secret-denylist',
        '--shell-mode',
        'whitelist',
        '--shell-allow',
        'docker:ps|images',
        '--no-shape-output',
        '--no-redact-secrets',
        '--spill-dir',
        '/tmp/spills',
      ]),
      {},
      linux
    );
    expect(cfg).toMatchObject({
      secretDenylistEnabled: false,
      allowedSensitivePatterns: ['.env.example'],
      shellMode: 'whitelist',
      shellAllowEntries: ['docker:ps|images'],
      shapeOutput: false,
      redactSecrets: false,
      spillDir: '/tmp/spills',
    });

    const envCfg = loadConfig(
      parseCliArgs([]),
      {
        MCP_SECRET_DENYLIST: 'false',
        MCP_ALLOW_SENSITIVE: '.env.test, *.key',
        MCP_SHELL_MODE: 'whitelist',
        MCP_SHELL_ALLOW: 'git,npm',
        MCP_SHAPE_OUTPUT: 'false',
        MCP_REDACT_SECRETS: 'false',
        MCP_SPILL_DIR: '/var/tmp/out',
      },
      linux
    );
    expect(envCfg).toMatchObject({
      secretDenylistEnabled: false,
      allowedSensitivePatterns: ['.env.test', '*.key'],
      shellMode: 'whitelist',
      shellAllowEntries: ['git', 'npm'],
      shapeOutput: false,
      redactSecrets: false,
      spillDir: '/var/tmp/out',
    });
  });
});
