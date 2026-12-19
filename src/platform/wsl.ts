import { ToolError } from '../errors.js';
import { LinuxAdapter } from './linux.js';
import type { CommandSpec, PlatformKind, ShellKind } from './types.js';

/**
 * Windows Subsystem for Linux. Behaves like Linux, plus:
 *  - Windows-style input paths (C:\Users\me, C:/x, \\wsl$\Distro\home) are
 *    translated to their Linux equivalents (/mnt/c/Users/me, /home).
 *  - Windows shells (powershell.exe, cmd.exe, pwsh.exe) are reachable via interop.
 */
export class WSLAdapter extends LinuxAdapter {
  readonly kind: PlatformKind = 'wsl';

  private get mountRoot(): string {
    return this.info.wsl?.mountRoot ?? '/mnt/';
  }

  /** Pure equivalent of `wslpath -u`. */
  toLinuxPath(input: string): string {
    const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(input);
    if (drive) {
      const rest = (drive[2] ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
      return `${this.mountRoot}${drive[1].toLowerCase()}${rest ? '/' + rest : ''}`;
    }
    const unc = /^[\\/]{2}(?:wsl\$|wsl\.localhost)[\\/]([^\\/]+)(?:[\\/](.*))?$/i.exec(input);
    if (unc) {
      const distro = this.info.wsl?.distro;
      if (distro && unc[1].toLowerCase() !== distro.toLowerCase()) {
        // Another distro's file system is not reachable as a local path from here
        throw new ToolError('INVALID_ARGUMENT', `'${input}' belongs to WSL distro '${unc[1]}', this server runs in '${distro}'`, {
          platform: this.kind,
        });
      }
      return '/' + (unc[2] ?? '').replace(/\\/g, '/');
    }
    return input;
  }

  /** Pure equivalent of `wslpath -w`. */
  toWindowsPath(linuxPath: string): string {
    const root = this.mountRoot.replace(/\/$/, '');
    const m = new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([a-zA-Z])(?:/(.*))?$`).exec(linuxPath);
    if (m) {
      return `${m[1].toUpperCase()}:\\${(m[2] ?? '').replace(/\//g, '\\')}`;
    }
    const distro = this.info.wsl?.distro ?? 'Linux';
    return `\\\\wsl.localhost\\${distro}${linuxPath.replace(/\//g, '\\')}`;
  }

  extraInfo(): Record<string, unknown> {
    return {
      windowsHomePath: this.toWindowsPath(this.info.homeDir),
      pathTranslation: `C:\\path → ${this.mountRoot}c/path (Windows paths are accepted as input)`,
    };
  }

  protected convertForeignPath(p: string): string {
    return this.toLinuxPath(p);
  }

  protected supportedShellKinds(): ShellKind[] {
    return ['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd'];
  }

  protected shellExecutable(kind: ShellKind): string | undefined {
    switch (kind) {
      case 'powershell':
        return this.findExecutable('powershell.exe');
      case 'cmd':
        return this.findExecutable('cmd.exe');
      case 'pwsh':
        return this.findExecutable('pwsh') ?? this.findExecutable('pwsh.exe');
      default:
        return super.shellExecutable(kind);
    }
  }

  protected buildCmdSpec(exe: string, command: string, cwd?: string): CommandSpec {
    // WSL interop builds the Windows command line itself; verbatim args do not apply.
    const onWindowsDrive = (p: string) => p.startsWith(this.mountRoot) && /^[a-z](\/|$)/i.test(p.slice(this.mountRoot.length));
    if (!cwd || onWindowsDrive(cwd)) return { file: exe, args: ['/d', '/c', command] };
    // cmd.exe cannot start in a UNC directory (\\wsl.localhost\...): start on the
    // Windows drive and `pushd` (which maps a temporary drive letter). The path
    // travels in an environment variable because interop mangles embedded quotes.
    const winEnv = this.env.WSLENV;
    return {
      file: exe,
      args: ['/d', '/c', `pushd %MCP_CMD_CWD% || exit /b 1 & ${command}`],
      cwd: this.info.wsl?.windowsDriveMount ?? `${this.mountRoot}c`,
      env: { MCP_CMD_CWD: this.toWindowsPath(cwd), WSLENV: winEnv ? `${winEnv}:MCP_CMD_CWD` : 'MCP_CMD_CWD' },
    };
  }
}
