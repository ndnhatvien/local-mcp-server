import { win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodePowerShell, encodePowerShell, psQuote } from '../src/platform/base.js';
import { findExecutableOnPath } from '../src/platform/exec.js';
import { parseDfOutput, parseDuOutput } from '../src/platform/posix.js';
import { WSLAdapter } from '../src/platform/wsl.js';
import { createSandbox } from '../src/safety.js';
import { ToolError } from '../src/errors.js';
import { fakeAdapter } from './helpers.js';

const WIN_EXES = new Set([
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  'C:\\Windows\\system32\\cmd.exe',
  'C:\\Windows\\System32\\tar.exe',
]);

function windows(exes = WIN_EXES) {
  return fakeAdapter('windows', {
    env: { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
    findExecutable: (name) => (exes.has(name) ? name : undefined),
  });
}

function expectToolError(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe(code);
    return;
  }
  throw new Error(`expected ToolError ${code}`);
}

describe('WindowsAdapter (pure functions)', () => {
  it('normalizes input paths', () => {
    const a = windows();
    expect(a.normalizeInputPath('~')).toBe('C:\\Users\\alice');
    expect(a.normalizeInputPath('~/Documents/x.txt')).toBe('C:\\Users\\alice\\Documents\\x.txt');
    expect(a.normalizeInputPath('/c/Users/alice/x')).toBe('C:\\Users\\alice\\x');
    expect(a.normalizeInputPath('/mnt/d/data')).toBe('D:\\data');
    expect(a.normalizeInputPath('D:\\already\\native')).toBe('D:\\already\\native');
    expect(a.path.resolve(a.normalizeInputPath('C:/Users/alice/../bob'))).toBe('C:\\Users\\bob');
  });

  it('sandboxes case-insensitively with win32 semantics', () => {
    const a = windows();
    const sb = createSandbox(a, ['C:\\Users\\alice']);
    expect(sb.resolvePath('c:\\users\\ALICE\\file.txt')).toBe('c:\\users\\ALICE\\file.txt');
    expect(sb.resolvePath('C:/Users/alice/sub/dir')).toBe('C:\\Users\\alice\\sub\\dir');
    expect(sb.resolvePath('/c/Users/alice/docs')).toBe('C:\\Users\\alice\\docs');
    expect(sb.resolvePath('notes.txt')).toBe('C:\\Users\\alice\\notes.txt');
    expectToolError(() => sb.resolvePath('C:\\Users\\alice2\\x'), 'ACCESS_DENIED');
    expectToolError(() => sb.resolvePath('D:\\Users\\alice'), 'ACCESS_DENIED');
    expectToolError(() => sb.resolvePath('C:\\Users\\alice\\..\\bob'), 'ACCESS_DENIED');
  });

  it('accepts a drive root as allowed root', () => {
    const sb = createSandbox(windows(), ['D:\\']);
    expect(sb.resolvePath('d:\\x\\y')).toBe('d:\\x\\y');
    expect(sb.resolvePath('D:\\')).toBe('D:\\');
  });

  it('builds PowerShell commands with -EncodedCommand', () => {
    const spec = windows().buildShellCommand('Get-ChildItem "C:\\Program Files" | Select -First 1');
    expect(spec.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(spec.args.slice(0, 5)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']);
    expect(spec.args[5]).toBe('-EncodedCommand');
    const script = decodePowerShell(spec.args[6]);
    expect(script).toContain('Get-ChildItem "C:\\Program Files" | Select -First 1');
    expect(script).toContain('[Console]::OutputEncoding');
  });

  it('builds cmd.exe commands like Node does for shell:true', () => {
    const spec = windows().buildShellCommand('echo "a b" & dir', 'cmd');
    expect(spec).toEqual({
      file: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', '"echo "a b" & dir"'],
      windowsVerbatimArguments: true,
    });
  });

  it('reports missing shells with DEPENDENCY_MISSING', () => {
    expectToolError(() => windows().buildShellCommand('ls', 'bash'), 'DEPENDENCY_MISSING');
    expectToolError(() => windows().buildShellCommand('ls', 'pwsh'), 'DEPENDENCY_MISSING');
  });

  it('uses Git Bash when present on PATH', () => {
    const exes = new Set([...WIN_EXES, 'bash']);
    const spec = windows(exes).buildShellCommand('ls -la', 'bash');
    expect(spec).toEqual({ file: 'bash', args: ['-c', 'ls -la'] });
  });

  it('does not mistake the legacy System32 bash.exe WSL launcher for Git Bash', () => {
    const wslLauncher = 'C:\\Windows\\System32\\bash.exe';
    const adapter = fakeAdapter('windows', {
      env: { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
      findExecutable: (name) => {
        if (name === 'bash') return wslLauncher;
        if (WIN_EXES.has(name)) return name;
        return undefined;
      },
    });

    expectToolError(() => adapter.buildShellCommand('echo shell-ok', 'bash'), 'DEPENDENCY_MISSING');
    expect(adapter.capabilities().shells).not.toHaveProperty('bash');
  });

  it('plans archives with System32 tar.exe', () => {
    const a = windows();
    const create = a.planArchive('create', 'zip', { source: 'C:\\data\\proj', archive: 'C:\\out\\p.zip' });
    expect(create.backend).toBe('tar.exe (bsdtar)');
    expect(create.spec).toEqual({
      file: 'C:\\Windows\\System32\\tar.exe',
      args: ['--format', 'zip', '-cf', 'C:\\out\\p.zip', '-C', 'C:\\data', '--', 'proj'],
    });
    expect(a.planArchive('extract', 'tar.gz', { archive: 'C:\\a.tgz', destination: 'C:\\x' }).spec.args).toEqual([
      '-xzf', 'C:\\a.tgz', '-C', 'C:\\x',
    ]);
    expect(a.planArchive('list', 'zip', { archive: 'C:\\a.zip' }).spec.args).toEqual(['-tf', 'C:\\a.zip']);
  });

  it('falls back to PowerShell for zip when tar.exe is missing', () => {
    const exes = new Set(['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']);
    const a = windows(exes);
    const plan = a.planArchive('create', 'zip', { source: "C:\\it's here", archive: 'C:\\o.zip' });
    expect(plan.backend).toBe('PowerShell Compress-Archive');
    const script = decodePowerShell(plan.spec.args[plan.spec.args.indexOf('-EncodedCommand') + 1]);
    expect(script).toContain("Compress-Archive -LiteralPath 'C:\\it''s here' -DestinationPath 'C:\\o.zip' -Force");
    expectToolError(() => a.planArchive('create', 'tar.gz', { source: 'C:\\x', archive: 'C:\\x.tgz' }), 'DEPENDENCY_MISSING');
  });

  it('reports capabilities', () => {
    const caps = windows().capabilities();
    expect(caps.permissionModel).toBe('windows-readonly-attribute');
    expect(caps.symlinks).toBe('requires-privilege');
    expect(Object.keys(caps.shells).sort()).toEqual(['cmd', 'powershell']);
    expect(caps.archive.zip.create).toBe('tar.exe (bsdtar)');
  });
});

describe('WSLAdapter', () => {
  const wsl = fakeAdapter('wsl', {
    findExecutable: (n) =>
      n === '/bin/bash' ? n : ['powershell.exe', 'cmd.exe', 'tar', 'python3'].includes(n) ? `/usr/bin/${n}` : undefined,
  }) as WSLAdapter;

  it('converts Windows paths to Linux paths (wslpath -u)', () => {
    expect(wsl.normalizeInputPath('C:\\Users\\alice\\Desktop')).toBe('/mnt/c/Users/alice/Desktop');
    expect(wsl.normalizeInputPath('d:/data/x.txt')).toBe('/mnt/d/data/x.txt');
    expect(wsl.normalizeInputPath('C:\\')).toBe('/mnt/c');
    expect(wsl.normalizeInputPath('C:')).toBe('/mnt/c');
    expect(wsl.normalizeInputPath('\\\\wsl$\\Ubuntu\\home\\alice')).toBe('/home/alice');
    expect(wsl.normalizeInputPath('\\\\wsl.localhost\\Ubuntu\\etc\\hosts')).toBe('/etc/hosts');
    expect(wsl.normalizeInputPath('/home/alice/x')).toBe('/home/alice/x');
    expect(wsl.normalizeInputPath('~/proj')).toBe('/home/alice/proj');
  });

  it('converts Linux paths to Windows paths (wslpath -w)', () => {
    expect(wsl.toWindowsPath('/mnt/c/Users/alice')).toBe('C:\\Users\\alice');
    expect(wsl.toWindowsPath('/home/alice')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\alice');
  });

  it('sandboxes Windows-style input against Linux roots', () => {
    const sb = createSandbox(wsl, ['/mnt/c/Users/alice']);
    expect(sb.resolvePath('C:\\Users\\alice\\file.txt')).toBe('/mnt/c/Users/alice/file.txt');
    expectToolError(() => sb.resolvePath('C:\\Windows'), 'ACCESS_DENIED');
  });

  it('can reach Windows shells through interop', () => {
    const ps = wsl.buildShellCommand('Get-Date', 'powershell');
    expect(ps.file).toBe('/usr/bin/powershell.exe');
    expect(ps.args).toContain('-EncodedCommand');
    expect(wsl.buildShellCommand('ver', 'cmd')).toEqual({ file: '/usr/bin/cmd.exe', args: ['/d', '/c', 'ver'] });
    expect(wsl.buildShellCommand('echo hi')).toEqual({ file: '/bin/bash', args: ['-c', 'echo hi'] });
  });

  it('falls back to python3 for zip when zip/unzip are absent', () => {
    expect(wsl.planArchive('create', 'zip', { source: '/a/b', archive: '/o.zip' })).toEqual({
      backend: 'python3 zipfile',
      spec: { file: '/usr/bin/python3', args: ['-m', 'zipfile', '-c', '/o.zip', './b'], cwd: '/a', env: { LC_ALL: 'C.UTF-8' } },
    });
  });
});

describe('POSIX adapters', () => {
  it('Linux rejects Windows-only shells with UNSUPPORTED_ON_PLATFORM', () => {
    const linux = fakeAdapter('linux', { findExecutable: (n) => n });
    expectToolError(() => linux.buildShellCommand('dir', 'cmd'), 'UNSUPPORTED_ON_PLATFORM');
    expectToolError(() => linux.buildShellCommand('dir', 'powershell'), 'UNSUPPORTED_ON_PLATFORM');
    expect(linux.buildShellCommand('ls', 'zsh')).toEqual({ file: '/bin/zsh', args: ['-c', 'ls'] });
  });

  it('does not translate Windows paths on native Linux/macOS', () => {
    expect(fakeAdapter('linux').normalizeInputPath('C:\\x')).toBe('C:\\x');
    expect(fakeAdapter('macos').normalizeInputPath('~/x')).toBe('/Users/alice/x');
  });

  it('macOS prefers zip/unzip, then bsdtar', () => {
    const mac = fakeAdapter('macos', { findExecutable: (n) => (n === 'tar' ? '/usr/bin/tar' : undefined) });
    const plan = mac.planArchive('create', 'zip', { source: '/Users/alice/p', archive: '/tmp/p.zip' });
    expect(plan.backend).toBe('tar (libarchive)');
    expect(plan.spec.args).toEqual(['--format', 'zip', '-cf', '/tmp/p.zip', '-C', '/Users/alice', '--', 'p']);
  });

  it('reports DEPENDENCY_MISSING when no archive tool exists', () => {
    expectToolError(() => fakeAdapter('linux').planArchive('list', 'zip', { archive: '/a.zip' }), 'DEPENDENCY_MISSING');
  });

  it('parses df -kP and du -sk output', () => {
    const df = 'Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/sdc        1055762868 123456789 878612345      13% /\n';
    expect(parseDfOutput(df)).toEqual({ device: '/dev/sdc', mountPoint: '/' });
    expect(parseDfOutput('Filesystem 1024-blocks Used Available Capacity Mounted on\nC:\\ 100 50 50 50% /mnt/c with space\n')).toEqual({
      device: 'C:\\',
      mountPoint: '/mnt/c with space',
    });
    expect(parseDfOutput('')).toBeUndefined();
    expect(parseDuOutput('1234\t/home/x\n')).toBe(1234 * 1024);
    expect(parseDuOutput('')).toBeUndefined();
  });
});

describe('helpers', () => {
  it('round-trips PowerShell encoding and quoting', () => {
    expect(decodePowerShell(encodePowerShell('Write-Output "héllo"'))).toBe('Write-Output "héllo"');
    expect(psQuote("a'b")).toBe("'a''b'");
  });

  it('finds executables using PATHEXT on Windows', () => {
    const files = new Set(['C:\\Tools\\git.EXE'.replace('.EXE', '.exe'), '/usr/local/bin/rg']);
    const isFile = (p: string) => files.has(p);
    expect(
      findExecutableOnPath('git', { env: { Path: 'C:\\Windows;"C:\\Tools"', PATHEXT: '.COM;.EXE' }, windows: true, isFile })
    ).toBe(win32.join('C:\\Tools', 'git.exe'));
    expect(findExecutableOnPath('rg', { env: { PATH: '/usr/bin:/usr/local/bin' }, windows: false, isFile })).toBe('/usr/local/bin/rg');
    expect(findExecutableOnPath('nope', { env: { PATH: '/usr/bin' }, windows: false, isFile })).toBeUndefined();
  });
});
