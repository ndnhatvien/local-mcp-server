import type { PlatformPath } from 'node:path';

/** The four host environments the server distinguishes between. */
export type PlatformKind = 'macos' | 'linux' | 'wsl' | 'windows';

export const PLATFORM_KINDS: readonly PlatformKind[] = ['macos', 'linux', 'wsl', 'windows'];

/** Shells `run_command` can target. Availability depends on the host. */
export const SHELL_KINDS = ['default', 'bash', 'sh', 'zsh', 'powershell', 'pwsh', 'cmd'] as const;
export type ShellChoice = (typeof SHELL_KINDS)[number];
export type ShellKind = Exclude<ShellChoice, 'default'>;

export const ARCHIVE_FORMATS = ['zip', 'tar.gz'] as const;
export type ArchiveFormat = (typeof ARCHIVE_FORMATS)[number];

export interface DistroInfo {
  id?: string;
  name?: string;
  version?: string;
  prettyName?: string;
}

export interface WslInfo {
  /** WSL distribution name (WSL_DISTRO_NAME), e.g. "Ubuntu". */
  distro?: string;
  /** 1 or 2, derived from the kernel release string. */
  version: 1 | 2;
  /** Automount root from /etc/wsl.conf, default "/mnt/". */
  mountRoot: string;
  /** Where the Windows system drive is mounted, e.g. "/mnt/c". */
  windowsDriveMount: string;
  /** Whether Windows executables can be launched (binfmt WSLInterop or WSL_INTEROP). */
  interop: boolean;
}

export interface PlatformInfo {
  kind: PlatformKind;
  /** Human readable summary, e.g. "Ubuntu 24.04 LTS on WSL2". */
  label: string;
  /** Raw Node.js `process.platform`. */
  os: NodeJS.Platform;
  arch: string;
  /** Kernel / OS release (`os.release()`). */
  release: string;
  /** OS version string (macOS product version, Windows `os.version()`, distro version). */
  osVersion?: string;
  distro?: DistroInfo;
  wsl?: WslInfo;
  hostname: string;
  homeDir: string;
  tmpDir: string;
  pathSeparator: '/' | '\\';
  pathDelimiter: ':' | ';';
  eol: '\n' | '\r\n';
  caseSensitivePaths: boolean;
  /** Shell kind `run_command` uses when shell="default". */
  defaultShell: ShellKind;
  /** The user's login shell if known ($SHELL / %ComSpec%). */
  userShell?: string;
  nodeVersion: string;
}

/** A fully-specified process invocation (no shell interpolation). */
export interface CommandSpec {
  file: string;
  args: string[];
  cwd?: string;
  /** Windows only: pass args to the process verbatim (needed for cmd.exe /s /c). */
  windowsVerbatimArguments?: boolean;
  /** Extra environment variables for this process (merged over the inherited env). */
  env?: Record<string, string>;
}

export interface RunOptions {
  cwd?: string;
  timeout?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  /** null when the process failed to start or was killed. */
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** Output exceeded maxBuffer: the process was stopped and output cut at the limit. */
  truncated?: boolean;
  /** Spawn / buffer errors (e.g. ENOENT, maxBuffer exceeded). */
  error?: string;
}

export type CommandRunner = (spec: CommandSpec, options?: RunOptions) => Promise<RunResult>;
export type ExecutableResolver = (name: string) => string | undefined;

export interface ArchiveCreateRequest {
  source: string;
  output: string;
  format: ArchiveFormat;
}

export interface ArchiveExtractRequest {
  archive: string;
  destination: string;
  format: ArchiveFormat;
}

export interface ArchiveListRequest {
  archive: string;
  format: ArchiveFormat;
}

export type ArchiveOperation = 'create' | 'extract' | 'list';

/** A planned archive command plus how to interpret its output. */
export interface ArchivePlan {
  backend: string;
  spec: CommandSpec;
}

export interface DiskUsage {
  path: string;
  pathSize: string;
  pathSizeBytes: number | null;
  filesystem: {
    device: string;
    total: string;
    used: string;
    available: string;
    usePercent: string;
    mountPoint: string;
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
  };
}

export type PermissionModel = 'posix' | 'windows-readonly-attribute';

export interface PermissionResult {
  path: string;
  requestedMode: string;
  /** Mode actually observed after the change (octal string). */
  effectiveMode: string;
  model: PermissionModel;
  note?: string;
}

export interface PlatformCapabilities {
  shells: Partial<Record<ShellKind, string>>;
  archive: Record<ArchiveFormat, Record<ArchiveOperation, string | null>>;
  symlinks: 'supported' | 'requires-privilege';
  permissionModel: PermissionModel;
}

/**
 * Everything the tools need from the host OS. Tools call through this
 * interface and never branch on the platform themselves.
 */
export interface PlatformAdapter {
  readonly kind: PlatformKind;
  readonly info: PlatformInfo;
  /** `path.posix` or `path.win32` depending on the host. */
  readonly path: PlatformPath;
  readonly permissionModel: PermissionModel;

  /** Expand `~`, convert foreign path styles (e.g. C:\ on WSL) to native ones. Does not resolve. */
  normalizeInputPath(input: string): string;
  /** Compare-key for a path (case-folded on case-insensitive hosts). */
  pathKey(p: string): string;

  /** Resolve an executable on PATH (honours PATHEXT on Windows). */
  findExecutable(name: string): string | undefined;
  /**
   * Build a process spec for running `command` in `shell`, to be started in `cwd`
   * (some shells need it to translate the directory). Throws ToolError if unsupported.
   */
  buildShellCommand(command: string, shell?: ShellChoice, cwd?: string): CommandSpec;
  /** Run a command spec. */
  run: CommandRunner;

  planArchive(op: ArchiveOperation, format: ArchiveFormat, params: ArchivePlanParams): ArchivePlan;
  createArchive(req: ArchiveCreateRequest, runOptions?: RunOptions): Promise<{ backend: string }>;
  extractArchive(req: ArchiveExtractRequest, runOptions?: RunOptions): Promise<{ backend: string }>;
  listArchive(req: ArchiveListRequest, runOptions?: RunOptions): Promise<{ backend: string; entries: string[] }>;
  /** Entry names exactly as stored in the archive (used to validate extraction targets). */
  archiveEntryNames(req: ArchiveListRequest, runOptions?: RunOptions): Promise<string[]>;

  setPermissions(path: string, mode: string): Promise<PermissionResult>;
  createSymlink(target: string, linkPath: string): Promise<{ type: string }>;
  diskUsage(path: string, runOptions?: RunOptions): Promise<DiskUsage>;

  capabilities(): PlatformCapabilities;
  /** Platform-specific extras for get_platform_info (e.g. WSL Windows paths). */
  extraInfo(): Record<string, unknown>;
}

export interface ArchivePlanParams {
  /** create: absolute source path */
  source?: string;
  /** create: absolute output path; extract/list: absolute archive path */
  archive?: string;
  /** extract: absolute destination directory */
  destination?: string;
}

export interface AdapterOptions {
  /** Override PATH lookups (tests). */
  findExecutable?: ExecutableResolver;
  /** Override process execution (tests). */
  run?: CommandRunner;
  /** Environment used for PATH / SystemRoot lookups (defaults to process.env). */
  env?: Record<string, string | undefined>;
}
