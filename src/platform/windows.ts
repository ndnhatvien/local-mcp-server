import { chmod, stat, symlink } from 'node:fs/promises';
import { win32 } from 'node:path';
import { ToolError } from '../errors.js';
import { BaseAdapter, psQuote, type ArchiveBackend } from './base.js';
import type {
  AdapterOptions,
  ArchiveFormat,
  PermissionModel,
  PermissionResult,
  PlatformCapabilities,
  PlatformInfo,
  PlatformKind,
  ShellKind,
} from './types.js';

/**
 * Native Windows. Uses win32 path semantics (case-insensitive), PowerShell as
 * the default shell, the built-in Node.js archiver (falling back to
 * System32\tar.exe, then PowerShell for zip), and maps chmod onto the
 * read-only attribute.
 */
export class WindowsAdapter extends BaseAdapter {
  readonly kind: PlatformKind = 'windows';
  readonly permissionModel: PermissionModel = 'windows-readonly-attribute';

  constructor(info: PlatformInfo, options: AdapterOptions = {}) {
    super(info, win32, options);
  }

  private get systemRoot(): string {
    return this.env.SystemRoot ?? this.env.SYSTEMROOT ?? this.env.windir ?? 'C:\\Windows';
  }

  /** Accept MSYS/Git-Bash (/c/Users) and WSL (/mnt/c/Users) style drive paths. */
  protected convertForeignPath(p: string): string {
    const m = /^\/(?:mnt\/)?([a-zA-Z])(?:\/(.*))?$/.exec(p);
    if (m) {
      return `${m[1].toUpperCase()}:\\${(m[2] ?? '').replace(/\//g, '\\')}`;
    }
    return p;
  }

  extraInfo(): Record<string, unknown> {
    return {
      systemRoot: this.systemRoot,
      pathTranslation: '/c/path and /mnt/c/path → C:\\path (POSIX-style drive paths are accepted as input)',
    };
  }

  protected supportedShellKinds(): ShellKind[] {
    return ['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh'];
  }

  protected shellExecutable(kind: ShellKind): string | undefined {
    switch (kind) {
      case 'powershell':
        return (
          this.findExecutable(win32.join(this.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')) ??
          this.findExecutable('powershell')
        );
      case 'cmd': {
        const comspec = this.env.ComSpec ?? this.env.COMSPEC;
        return (comspec && this.findExecutable(comspec)) ?? this.findExecutable(win32.join(this.systemRoot, 'System32', 'cmd.exe')) ?? this.findExecutable('cmd');
      }
      case 'bash': {
        const exe = this.findExecutable(kind);
        if (!exe) return undefined;

        // Windows ships a legacy System32\\bash.exe launcher for WSL.
        // It is not a POSIX shell and fails when no WSL distribution is installed.
        const wslLauncher = win32.join(this.systemRoot, 'System32', 'bash.exe');
        if (win32.normalize(exe).toLowerCase() === win32.normalize(wslLauncher).toLowerCase()) {
          return undefined;
        }
        return exe;
      }
      default:
        // pwsh, or sh/zsh from Git for Windows / MSYS2 / Cygwin if on PATH
        return this.findExecutable(kind);
    }
  }

  // ─── Archives ─────────────────────────────────────────────

  /**
   * Only System32\tar.exe (bsdtar) is used: GNU tar from Git for Windows
   * cannot write zip and treats "C:" as a remote host.
   */
  private bsdtar(): string | undefined {
    return this.findExecutable(win32.join(this.systemRoot, 'System32', 'tar.exe'));
  }

  private tarExeBackend(format: ArchiveFormat): ArchiveBackend {
    return {
      name: 'tar.exe (bsdtar)',
      plan: (op, p) => {
        const tar = this.bsdtar();
        if (!tar) return null;
        const zip = format === 'zip';
        switch (op) {
          case 'create':
            return {
              file: tar,
              args: [...(zip ? ['--format', 'zip', '-cf'] : ['-czf']), p.archive, '-C', win32.dirname(p.source), '--', win32.basename(p.source)],
            };
          case 'extract':
            return { file: tar, args: [zip ? '-xf' : '-xzf', p.archive, '-C', p.destination] };
          case 'list':
            return { file: tar, args: [zip ? '-tf' : '-tzf', p.archive] };
        }
      },
    };
  }

  private powershellZipBackend(): ArchiveBackend {
    return {
      name: 'PowerShell Compress-Archive',
      plan: (op, p) => {
        if (!this.shellExecutable('powershell')) return null;
        let script: string;
        switch (op) {
          case 'create':
            script = `Compress-Archive -LiteralPath ${psQuote(p.source)} -DestinationPath ${psQuote(p.archive)} -Force`;
            break;
          case 'extract':
            script = `Expand-Archive -LiteralPath ${psQuote(p.archive)} -DestinationPath ${psQuote(p.destination)} -Force`;
            break;
          case 'list':
            script =
              'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
              `$z = [System.IO.Compression.ZipFile]::OpenRead(${psQuote(p.archive)}); ` +
              'try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }';
            break;
        }
        return this.buildShellCommand(script, 'powershell');
      },
    };
  }

  /**
   * The built-in Node.js archiver comes first: System32\tar.exe passes names
   * through the ANSI code page (non-ASCII names are mangled, and creating
   * archives of such trees crashes it).
   */
  protected archiveBackends(format: ArchiveFormat): ArchiveBackend[] {
    return format === 'zip'
      ? [this.builtinArchiveBackend(format), this.tarExeBackend('zip'), this.powershellZipBackend()]
      : [this.builtinArchiveBackend(format), this.tarExeBackend('tar.gz')];
  }

  protected archiveInstallHint(format: ArchiveFormat): string {
    return format === 'zip'
      ? 'Requires %SystemRoot%\\System32\\tar.exe (Windows 10 1803+) or PowerShell'
      : 'Requires %SystemRoot%\\System32\\tar.exe (Windows 10 1803+)';
  }

  // ─── Permissions & links ──────────────────────────────────

  async setPermissions(target: string, mode: string): Promise<PermissionResult> {
    // Node maps chmod on Windows to the read-only attribute: owner write bit
    // cleared → read-only, set → writable. Other bits are ignored.
    await chmod(target, parseInt(mode, 8));
    const info = await stat(target);
    return {
      path: target,
      requestedMode: mode,
      effectiveMode: '0' + (info.mode & 0o777).toString(8),
      model: this.permissionModel,
      note: 'Windows has no POSIX permission bits; only the read-only attribute was changed (owner write bit). Use run_command with icacls for ACLs.',
    };
  }

  async createSymlink(target: string, linkPath: string): Promise<{ type: string }> {
    let isDir = false;
    try {
      isDir = (await stat(target)).isDirectory();
    } catch {
      // dangling target: create a file symlink
    }
    try {
      await symlink(target, linkPath, isDir ? 'dir' : 'file');
      return { type: isDir ? 'dir-symlink' : 'file-symlink' };
    } catch (err: any) {
      if (err?.code !== 'EPERM') throw err;
      if (isDir) {
        // Junctions need no special privilege
        await symlink(target, linkPath, 'junction');
        return { type: 'junction' };
      }
      throw new ToolError(
        'PRIVILEGE_REQUIRED',
        'Creating file symlinks on Windows requires Developer Mode or administrator rights',
        { platform: this.kind, hint: 'Enable Developer Mode (Settings → For developers) or run the server elevated' }
      );
    }
  }

  protected symlinkSupport(): PlatformCapabilities['symlinks'] {
    return 'requires-privilege';
  }

  // ─── Disk usage ───────────────────────────────────────────

  protected async describeFilesystem(target: string) {
    const root = win32.parse(target).root || target;
    return { device: root.replace(/[\\/]+$/, '') || root, mountPoint: root };
  }
}
