import { describe, expect, it } from 'vitest';
import {
  classifyPlatform,
  detectPlatform,
  parseMacProductVersion,
  parseOsRelease,
  parseWslMountRoot,
} from '../src/platform/detect.js';
import { DETECT_FIXTURES, UBUNTU_OS_RELEASE, platformInfo } from './helpers.js';

describe('platform detection (mocked inputs)', () => {
  it('detects macOS', () => {
    const info = platformInfo('macos');
    expect(info.kind).toBe('macos');
    expect(info.osVersion).toBe('15.1');
    expect(info.arch).toBe('arm64');
    expect(info.pathSeparator).toBe('/');
    expect(info.defaultShell).toBe('bash');
    expect(info.userShell).toBe('/bin/zsh');
    expect(info.label).toContain('macOS 15.1');
    expect(info.wsl).toBeUndefined();
  });

  it('detects native Linux with distro details', () => {
    const info = platformInfo('linux');
    expect(info.kind).toBe('linux');
    expect(info.distro).toEqual({ id: 'ubuntu', name: 'Ubuntu', version: '24.04', prettyName: 'Ubuntu 24.04.1 LTS' });
    expect(info.wsl).toBeUndefined();
    expect(info.caseSensitivePaths).toBe(true);
    expect(info.eol).toBe('\n');
  });

  it('detects WSL2 with drive mount and interop', () => {
    const info = platformInfo('wsl');
    expect(info.kind).toBe('wsl');
    expect(info.wsl).toEqual({
      distro: 'Ubuntu',
      version: 2,
      mountRoot: '/mnt/',
      windowsDriveMount: '/mnt/c',
      interop: true,
    });
    expect(info.label).toBe('Ubuntu 24.04.1 LTS on WSL2');
  });

  it('detects WSL from the kernel string alone (no WSL env vars)', () => {
    const info = detectPlatform({ ...DETECT_FIXTURES.wsl, env: {} });
    expect(info.kind).toBe('wsl');
    expect(info.wsl?.interop).toBe(false);
  });

  it('detects WSL1 kernels', () => {
    const info = detectPlatform({
      ...DETECT_FIXTURES.wsl,
      release: '4.4.0-19041-Microsoft',
      readFile: (p) => (p === '/proc/version' ? 'Linux version 4.4.0-19041-Microsoft' : undefined),
    });
    expect(info.kind).toBe('wsl');
    expect(info.wsl?.version).toBe(1);
  });

  it('honours a custom automount root from /etc/wsl.conf', () => {
    const files: Record<string, string> = {
      '/etc/os-release': UBUNTU_OS_RELEASE,
      '/etc/wsl.conf': '[boot]\nsystemd=true\n\n[automount]\nroot = /windir/\noptions = "metadata"\n',
    };
    const info = detectPlatform({ ...DETECT_FIXTURES.wsl, readFile: (p) => files[p] });
    expect(info.wsl?.mountRoot).toBe('/windir/');
    expect(info.wsl?.windowsDriveMount).toBe('/windir/c');
  });

  it('treats a container on a WSL2 kernel as plain Linux', () => {
    const info = detectPlatform({
      ...DETECT_FIXTURES.wsl,
      env: {},
      exists: (p) => p === '/.dockerenv',
    });
    expect(info.kind).toBe('linux');
  });

  it('detects Windows', () => {
    const info = platformInfo('windows');
    expect(info.kind).toBe('windows');
    expect(info.pathSeparator).toBe('\\');
    expect(info.pathDelimiter).toBe(';');
    expect(info.eol).toBe('\r\n');
    expect(info.caseSensitivePaths).toBe(false);
    expect(info.defaultShell).toBe('powershell');
    expect(info.osVersion).toBe('Windows 11 Pro');
    expect(info.homeDir).toBe('C:\\Users\\alice');
  });

  it('falls back to sh when bash is absent', () => {
    const info = detectPlatform({ ...DETECT_FIXTURES.linux, exists: () => false });
    expect(info.defaultShell).toBe('sh');
  });

  it('classifies other unixes as linux', () => {
    const base = { release: '14.0', env: {}, readFile: () => undefined, exists: () => false };
    expect(classifyPlatform({ ...base, platform: 'freebsd' })).toBe('linux');
  });

  it('parses helper formats', () => {
    expect(parseOsRelease(undefined)).toBeUndefined();
    expect(parseOsRelease("ID='arch'\nNAME='Arch Linux'")).toMatchObject({ id: 'arch', name: 'Arch Linux' });
    expect(parseWslMountRoot('[automount]\nroot=/m')).toBe('/m/');
    expect(parseWslMountRoot(undefined)).toBe('/mnt/');
    expect(parseMacProductVersion('<key>ProductVersion</key>\n<string>14.6.1</string>')).toBe('14.6.1');
  });

  it('detects the real host without throwing', () => {
    const info = detectPlatform();
    expect(['macos', 'linux', 'wsl', 'windows']).toContain(info.kind);
    if (process.env.WSL_DISTRO_NAME) expect(info.kind).toBe('wsl');
    if (process.platform === 'darwin') expect(info.kind).toBe('macos');
    if (process.platform === 'win32') expect(info.kind).toBe('windows');
  });
});
