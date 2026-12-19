import { detectPlatform } from './detect.js';
import { LinuxAdapter } from './linux.js';
import { MacOSAdapter } from './macos.js';
import { WindowsAdapter } from './windows.js';
import { WSLAdapter } from './wsl.js';
import type { AdapterOptions, PlatformAdapter, PlatformInfo } from './types.js';

export * from './types.js';
export { detectPlatform, classifyPlatform, isWsl } from './detect.js';
export { LinuxAdapter, MacOSAdapter, WindowsAdapter, WSLAdapter };

/**
 * Factory: build the adapter matching the (detected or given) platform.
 * Tools only ever see the PlatformAdapter interface.
 */
export function createPlatformAdapter(
  info: PlatformInfo = detectPlatform(),
  options: AdapterOptions = {}
): PlatformAdapter {
  switch (info.kind) {
    case 'macos':
      return new MacOSAdapter(info, options);
    case 'linux':
      return new LinuxAdapter(info, options);
    case 'wsl':
      return new WSLAdapter(info, options);
    case 'windows':
      return new WindowsAdapter(info, options);
    default: {
      const exhaustive: never = info.kind;
      throw new Error(`Unknown platform kind: ${exhaustive}`);
    }
  }
}
