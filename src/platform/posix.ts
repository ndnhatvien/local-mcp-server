import { posix } from 'node:path';
import { BaseAdapter, walkSize, type ArchiveBackend } from './base.js';
import type {
  AdapterOptions,
  ArchiveFormat,
  ArchiveOperation,
  ArchivePlan,
  ArchivePlanParams,
  PermissionModel,
  PlatformInfo,
  RunOptions,
  ShellKind,
} from './types.js';

const PY_ZIP_LIST = 'import sys, zipfile\nfor n in zipfile.ZipFile(sys.argv[1]).namelist(): print(n)';
/** Like `python3 -m zipfile -e`, but also restores Unix permission bits (e.g. +x). */
const PY_ZIP_EXTRACT = [
  'import os, sys, zipfile',
  'with zipfile.ZipFile(sys.argv[1]) as z:',
  '    for i in z.infolist():',
  '        p = z.extract(i, sys.argv[2])',
  '        m = (i.external_attr >> 16) & 0o7777',
  '        if m and not i.is_dir(): os.chmod(p, m)',
].join('\n');

/** Parse `df -kP <path>` output into device + mount point. */
export function parseDfOutput(stdout: string): { device: string; mountPoint: string } | undefined {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return undefined;
  const parts = lines[lines.length - 1].trim().split(/\s+/);
  if (parts.length < 6) return undefined;
  return { device: parts[0], mountPoint: parts.slice(5).join(' ') };
}

/** Parse `du -sk <path>` output into bytes. */
export function parseDuOutput(stdout: string): number | undefined {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return undefined;
  const kb = parseInt(lines[lines.length - 1].trim().split(/\s+/)[0], 10);
  return Number.isFinite(kb) ? kb * 1024 : undefined;
}

/**
 * Behaviour shared by macOS, Linux and WSL: POSIX shells, tar/zip tooling,
 * df/du for disk usage and real POSIX permission bits.
 */
export abstract class PosixAdapter extends BaseAdapter {
  readonly permissionModel: PermissionModel = 'posix';

  constructor(info: PlatformInfo, options: AdapterOptions = {}) {
    super(info, posix, options);
  }

  protected supportedShellKinds(): ShellKind[] {
    return ['bash', 'sh', 'zsh', 'pwsh'];
  }

  protected shellExecutable(kind: ShellKind): string | undefined {
    if (kind === 'bash' || kind === 'sh' || kind === 'zsh') {
      return this.findExecutable(`/bin/${kind}`) ?? this.findExecutable(kind);
    }
    if (kind === 'pwsh') return this.findExecutable('pwsh');
    return undefined;
  }

  // ─── Archive backends ─────────────────────────────────────

  /** A UTF-8 locale that exists on this OS (used when the server runs under C/POSIX). */
  protected utf8Locale = 'C.UTF-8';

  /**
   * tar escapes and unzip mangles non-ASCII member names under the C/POSIX
   * locale (common for services and containers), so archive tools always run
   * with a UTF-8 locale.
   */
  planArchive(op: ArchiveOperation, format: ArchiveFormat, params: ArchivePlanParams): ArchivePlan {
    const plan = super.planArchive(op, format, params);
    const locale = this.env.LC_ALL || this.env.LC_CTYPE || this.env.LANG || '';
    if (/utf-?8/i.test(locale)) return plan;
    return { ...plan, spec: { ...plan.spec, env: { ...plan.spec.env, LC_ALL: this.utf8Locale } } };
  }

  protected tarBackend(): ArchiveBackend {
    return {
      name: 'tar',
      plan: (op, p) => {
        const tar = this.findExecutable('tar');
        if (!tar) return null;
        switch (op) {
          case 'create':
            // `--` so member names starting with "-" are not read as options
            return { file: tar, args: ['-czf', p.archive, '-C', posix.dirname(p.source), '--', posix.basename(p.source)] };
          case 'extract':
            return { file: tar, args: ['-xzf', p.archive, '-C', p.destination] };
          case 'list':
            return { file: tar, args: ['-tzf', p.archive] };
        }
      },
    };
  }

  protected zipUnzipBackend(): ArchiveBackend {
    return {
      name: 'zip/unzip',
      plan: (op, p) => {
        if (op === 'create') {
          const zip = this.findExecutable('zip');
          return zip
            ? { file: zip, args: ['-r', '-q', p.archive, './' + posix.basename(p.source)], cwd: posix.dirname(p.source) }
            : null;
        }
        const unzip = this.findExecutable('unzip');
        if (!unzip) return null;
        return op === 'extract'
          ? { file: unzip, args: ['-o', '-q', p.archive, '-d', p.destination] }
          : { file: unzip, args: ['-Z1', p.archive] };
      },
    };
  }

  protected pythonZipBackend(): ArchiveBackend {
    return {
      name: 'python3 zipfile',
      plan: (op, p) => {
        const py = this.findExecutable('python3');
        if (!py) return null;
        switch (op) {
          case 'create':
            // "./" prefix: argparse would read a leading "-" as an option (no `--` support)
            return { file: py, args: ['-m', 'zipfile', '-c', p.archive, './' + posix.basename(p.source)], cwd: posix.dirname(p.source) };
          case 'extract':
            return { file: py, args: ['-c', PY_ZIP_EXTRACT, p.archive, p.destination] };
          case 'list':
            return { file: py, args: ['-c', PY_ZIP_LIST, p.archive] };
        }
      },
    };
  }

  /** libarchive's bsdtar handles zip as well as tar (macOS `tar` is bsdtar). */
  protected bsdtarZipBackend(executable: string): ArchiveBackend {
    return {
      name: `${executable} (libarchive)`,
      plan: (op, p) => {
        const tar = this.findExecutable(executable);
        if (!tar) return null;
        switch (op) {
          case 'create':
            return {
              file: tar,
              args: ['--format', 'zip', '-cf', p.archive, '-C', posix.dirname(p.source), '--', posix.basename(p.source)],
            };
          case 'extract':
            return { file: tar, args: ['-xf', p.archive, '-C', p.destination] };
          case 'list':
            return { file: tar, args: ['-tf', p.archive] };
        }
      },
    };
  }

  /**
   * zip: create with zip (keeps permissions/symlinks); read with python3 zipfile,
   * libarchive or the built-in reader before unzip — Info-ZIP unzip ignores the
   * UTF-8 name flag of zips made on Windows ("fat" host) and mangles non-ASCII
   * names, and BusyBox unzip cannot list (-Z1).
   */
  protected archiveBackends(format: ArchiveFormat, op: ArchiveOperation): ArchiveBackend[] {
    if (format === 'tar.gz') return [this.tarBackend(), this.builtinArchiveBackend(format)];
    return op === 'create'
      ? [this.zipUnzipBackend(), this.pythonZipBackend(), this.bsdtarZipBackend('bsdtar'), this.builtinArchiveBackend(format)]
      : [this.pythonZipBackend(), this.bsdtarZipBackend('bsdtar'), this.builtinArchiveBackend(format), this.zipUnzipBackend()];
  }

  // ─── Disk usage ───────────────────────────────────────────

  protected async describeFilesystem(target: string, runOptions?: RunOptions) {
    const df = this.findExecutable('df');
    if (df) {
      const result = await this.run({ file: df, args: ['-kP', target] }, runOptions);
      const parsed = parseDfOutput(result.stdout);
      if (parsed) return parsed;
    }
    return { device: 'unknown', mountPoint: 'unknown' };
  }

  protected async measurePathSize(target: string, runOptions?: RunOptions): Promise<number | null> {
    const du = this.findExecutable('du');
    if (du) {
      // du exits non-zero on unreadable subdirectories but still prints a total
      const result = await this.run({ file: du, args: ['-sk', target] }, runOptions);
      const bytes = parseDuOutput(result.stdout);
      if (bytes !== undefined) return bytes;
      if (result.timedOut) return null;
    }
    return walkSize(target, Date.now() + (runOptions?.timeout ?? 30_000));
  }
}
