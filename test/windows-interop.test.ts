import { describe, expect, it } from 'vitest';
import { createPlatformAdapter } from '../src/platform/index.js';
import { findExecutableOnPath } from '../src/platform/exec.js';
import type { CommandSpec } from '../src/platform/types.js';
import { platformInfo } from './helpers.js';

/**
 * Optional smoke test: on WSL (or native Windows) actually execute the command
 * lines the WindowsAdapter builds, to validate PowerShell -EncodedCommand and
 * cmd.exe quoting against real Windows binaries. Skipped elsewhere.
 */
const windowsHost = process.platform === 'win32';
const find = (name: string) =>
  findExecutableOnPath(windowsHost ? name : `${name}.exe`, { env: process.env, windows: windowsHost });
const powershell = find('powershell');
const cmd = find('cmd');

/** On WSL, swap the Windows-side executable path for the interop one. */
function viaInterop(spec: CommandSpec, exe: string): CommandSpec {
  return windowsHost ? spec : { ...spec, file: exe };
}

describe.skipIf(!powershell)('WindowsAdapter commands against real Windows binaries', () => {
  const adapter = createPlatformAdapter(platformInfo('windows'), {
    env: { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
    findExecutable: (n) => n, // pretend everything exists; we swap in real paths
  });

  it('runs PowerShell via -EncodedCommand with quotes and unicode intact', async () => {
    const spec = viaInterop(adapter.buildShellCommand(`Write-Output "it's ""quoted"" — ünïcode"; exit 0`), powershell!);
    const res = await adapter.run(spec, { timeout: 30_000, cwd: windowsHost ? undefined : '/mnt/c' });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe(`it's "quoted" — ünïcode`);
  });

  it('propagates PowerShell failure exit codes', async () => {
    const spec = viaInterop(adapter.buildShellCommand('cmd.exe /c exit 7'), powershell!);
    const res = await adapter.run(spec, { timeout: 30_000, cwd: windowsHost ? undefined : '/mnt/c' });
    expect(res.exitCode).toBe(7);
  });

  it.skipIf(!cmd || !windowsHost)('runs cmd.exe with verbatim arguments', async () => {
    const res = await adapter.run(adapter.buildShellCommand('echo "a b" & echo c', 'cmd'), { timeout: 30_000 });
    expect(res.stdout).toContain('"a b"');
  });
});
