import { PosixAdapter } from './posix.js';
import type { PlatformKind } from './types.js';

/** Native Linux (any distro). zip support falls back to python3 or bsdtar if zip/unzip are absent. */
export class LinuxAdapter extends PosixAdapter {
  readonly kind: PlatformKind = 'linux';
}
