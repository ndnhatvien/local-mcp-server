import { existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import type { DistroInfo, PlatformInfo, PlatformKind, ShellKind, WslInfo } from './types.js';

/**
 * Inputs to platform detection. Everything is injectable so detection can be
 * unit-tested for all four platforms from any host.
 */
export interface DetectInputs {
  platform: NodeJS.Platform;
  arch: string;
  release: string;
  /** `os.version()` */
  version: string;
  env: Record<string, string | undefined>;
  homedir: string;
  tmpdir: string;
  hostname: string;
  nodeVersion: string;
  /** Read a text file, returning undefined if missing/unreadable. */
  readFile: (path: string) => string | undefined;
  /** Check if a path exists. */
  exists: (path: string) => boolean;
}

function safeRead(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return undefined;
  }
}

function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export function defaultDetectInputs(): DetectInputs {
  return {
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    version: safeCall(() => os.version(), ''),
    env: process.env,
    homedir: os.homedir(),
    tmpdir: os.tmpdir(),
    hostname: safeCall(() => os.hostname(), 'unknown'),
    nodeVersion: process.version,
    readFile: safeRead,
    exists: (p) => safeCall(() => existsSync(p), false),
  };
}

/** True if the Linux host is the Windows Subsystem for Linux. */
export function isWsl(inputs: Pick<DetectInputs, 'platform' | 'release' | 'env' | 'readFile' | 'exists'>): boolean {
  if (inputs.platform !== 'linux') return false;
  if (inputs.env.WSL_DISTRO_NAME || inputs.env.WSL_INTEROP) return true;
  const kernelSaysMicrosoft =
    /microsoft/i.test(inputs.release) || /microsoft/i.test(inputs.readFile('/proc/version') ?? '');
  if (!kernelSaysMicrosoft) return false;
  // Containers running on a WSL2 kernel (e.g. Docker Desktop) share the kernel
  // string but are plain Linux environments without Windows interop.
  if (inputs.exists('/.dockerenv') || inputs.exists('/run/.containerenv')) return false;
  return true;
}

export function classifyPlatform(inputs: Pick<DetectInputs, 'platform' | 'release' | 'env' | 'readFile' | 'exists'>): PlatformKind {
  switch (inputs.platform) {
    case 'darwin':
      return 'macos';
    case 'win32':
      return 'windows';
    case 'linux':
      return isWsl(inputs) ? 'wsl' : 'linux';
    default:
      // FreeBSD, OpenBSD, SunOS, AIX... behave like a POSIX Linux host for our purposes.
      return 'linux';
  }
}

/** Parse /etc/os-release (KEY="value" lines). */
export function parseOsRelease(content: string | undefined): DistroInfo | undefined {
  if (!content) return undefined;
  const values: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    values[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }
  if (!values.ID && !values.NAME) return undefined;
  return {
    id: values.ID,
    name: values.NAME,
    version: values.VERSION_ID,
    prettyName: values.PRETTY_NAME,
  };
}

/** Read the automount root from /etc/wsl.conf ([automount] root = /mnt/). */
export function parseWslMountRoot(content: string | undefined): string {
  let root = '/mnt/';
  if (!content) return root;
  let section = '';
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/[#;].*$/, '').trim();
    if (!line) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      section = sec[1].trim().toLowerCase();
      continue;
    }
    const kv = /^([^=]+)=(.*)$/.exec(line);
    if (section === 'automount' && kv && kv[1].trim().toLowerCase() === 'root') {
      root = kv[2].trim().replace(/^"(.*)"$/, '$1');
    }
  }
  if (!root.startsWith('/')) root = '/' + root;
  if (!root.endsWith('/')) root += '/';
  return root;
}

/** Extract ProductVersion from /System/Library/CoreServices/SystemVersion.plist. */
export function parseMacProductVersion(plist: string | undefined): string | undefined {
  if (!plist) return undefined;
  const m = /<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
  return m?.[1];
}

function detectWsl(inputs: DetectInputs): WslInfo {
  const procVersion = inputs.readFile('/proc/version') ?? '';
  const kernel = `${inputs.release} ${procVersion}`;
  // WSL1 kernels report e.g. "4.4.0-19041-Microsoft"; WSL2 "5.15.x-microsoft-standard-WSL2".
  const version: 1 | 2 = /WSL2|microsoft-standard/i.test(kernel) ? 2 : 1;
  const mountRoot = parseWslMountRoot(inputs.readFile('/etc/wsl.conf'));
  const interop =
    Boolean(inputs.env.WSL_INTEROP) || inputs.exists('/proc/sys/fs/binfmt_misc/WSLInterop');
  return {
    distro: inputs.env.WSL_DISTRO_NAME,
    version,
    mountRoot,
    windowsDriveMount: `${mountRoot}c`,
    interop,
  };
}

function posixDefaultShell(inputs: DetectInputs): ShellKind {
  return inputs.exists('/bin/bash') ? 'bash' : 'sh';
}

/**
 * Detect the host platform. Pass partial inputs to override any probe (tests).
 */
export function detectPlatform(overrides: Partial<DetectInputs> = {}): PlatformInfo {
  const inputs: DetectInputs = { ...defaultDetectInputs(), ...overrides };
  const kind = classifyPlatform(inputs);
  const isWindows = kind === 'windows';

  const base = {
    kind,
    os: inputs.platform,
    arch: inputs.arch,
    release: inputs.release,
    hostname: inputs.hostname,
    homeDir: inputs.homedir,
    tmpDir: inputs.tmpdir,
    pathSeparator: (isWindows ? '\\' : '/') as '/' | '\\',
    pathDelimiter: (isWindows ? ';' : ':') as ':' | ';',
    eol: (isWindows ? '\r\n' : '\n') as '\n' | '\r\n',
    nodeVersion: inputs.nodeVersion,
  };

  switch (kind) {
    case 'macos': {
      const osVersion = parseMacProductVersion(
        inputs.readFile('/System/Library/CoreServices/SystemVersion.plist')
      );
      return {
        ...base,
        label: `macOS${osVersion ? ' ' + osVersion : ''} (${inputs.arch})`,
        osVersion,
        // APFS/HFS+ are case-insensitive by default, but we compare paths
        // case-sensitively so the sandbox never widens on case-sensitive volumes.
        caseSensitivePaths: true,
        defaultShell: posixDefaultShell(inputs),
        userShell: inputs.env.SHELL,
      };
    }
    case 'windows': {
      const osVersion = inputs.version || undefined;
      return {
        ...base,
        label: `${osVersion ?? 'Windows'} ${inputs.release} (${inputs.arch})`,
        osVersion,
        caseSensitivePaths: false,
        defaultShell: 'powershell',
        userShell: inputs.env.ComSpec ?? inputs.env.COMSPEC,
      };
    }
    case 'wsl':
    case 'linux': {
      const distro = parseOsRelease(
        inputs.readFile('/etc/os-release') ?? inputs.readFile('/usr/lib/os-release')
      );
      const distroLabel = distro?.prettyName ?? distro?.name ?? 'Linux';
      const wsl = kind === 'wsl' ? detectWsl(inputs) : undefined;
      return {
        ...base,
        label: wsl ? `${distroLabel} on WSL${wsl.version}` : `${distroLabel} (${inputs.arch})`,
        osVersion: distro?.version,
        distro,
        wsl,
        caseSensitivePaths: true,
        defaultShell: posixDefaultShell(inputs),
        userShell: inputs.env.SHELL,
      };
    }
  }
}
