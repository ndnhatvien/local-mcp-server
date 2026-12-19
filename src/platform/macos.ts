import { PosixAdapter } from './posix.js';
import type { ArchiveBackend } from './base.js';
import type { ArchiveFormat, ArchiveOperation, PlatformKind } from './types.js';

/**
 * macOS. Ships zip/unzip and a libarchive-based `tar` (bsdtar), so zip is
 * created with zip first (`tar --format zip` as a fallback) and read with tar.
 */
export class MacOSAdapter extends PosixAdapter {
  readonly kind: PlatformKind = 'macos';
  protected utf8Locale = 'en_US.UTF-8';

  protected archiveBackends(format: ArchiveFormat, op: ArchiveOperation): ArchiveBackend[] {
    if (format === 'tar.gz') return [this.tarBackend(), this.builtinArchiveBackend(format)];
    // Reading: the system libarchive tar honours the UTF-8 name flag (unzip does not)
    return op === 'create'
      ? [this.zipUnzipBackend(), this.bsdtarZipBackend('tar'), this.pythonZipBackend(), this.builtinArchiveBackend(format)]
      : [this.bsdtarZipBackend('tar'), this.zipUnzipBackend(), this.pythonZipBackend(), this.builtinArchiveBackend(format)];
  }

  protected archiveInstallHint(format: ArchiveFormat): string {
    return format === 'zip' ? 'zip/unzip normally ship with macOS; check PATH' : 'tar normally ships with macOS; check PATH';
  }
}
