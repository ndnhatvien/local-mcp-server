#!/usr/bin/env node
/**
 * Clean-installation smoke test:
 * 1. Packs the repository with `npm pack` into an isolated temp directory.
 * 2. Installs the tarball with `--omit=dev` into a fresh empty directory.
 * 3. Runs the installed CLI (`--version` and `--help`) and verifies expected output.
 * 4. Cleans up all temporary files.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function runNpm(args, cwd) {
  const res = spawnSync(npmCmd, args, {
    cwd,
    encoding: 'utf-8',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    throw new Error(`npm ${args.join(' ')} failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout.trim();
}

const workDir = mkdtempSync(join(tmpdir(), 'mcp-clean-install-'));
const packDir = join(workDir, 'pack');
const installDir = join(workDir, 'install');
mkdirSync(packDir, { recursive: true });
mkdirSync(installDir, { recursive: true });

try {
  runNpm(['pack', '--pack-destination', packDir], root);
  const tarballs = readdirSync(packDir).filter((f) => f.endsWith('.tgz'));
  if (tarballs.length !== 1) {
    throw new Error(`Expected 1 tarball in ${packDir}, found: ${tarballs.join(', ')}`);
  }
  const tgzPath = join(packDir, tarballs[0]);

  writeFileSync(join(installDir, 'package.json'), JSON.stringify({ name: 'clean-install-check', private: true }) + '\n');
  runNpm(['install', '--omit=dev', '--no-audit', '--no-fund', tgzPath], installDir);

  const cliEntry = join(installDir, 'node_modules', pkg.name, 'dist', 'index.js');
  if (!existsSync(cliEntry)) {
    throw new Error(`Installed CLI entry missing: ${cliEntry}`);
  }

  const versionOut = execFileSync(process.execPath, [cliEntry, '--version'], { encoding: 'utf-8' }).trim();
  if (!versionOut.includes(pkg.version)) {
    throw new Error(`Expected --version output to include ${pkg.version}, got: ${versionOut}`);
  }

  const helpOut = execFileSync(process.execPath, [cliEntry, '--help'], { encoding: 'utf-8' });
  for (const flag of ['--transport', '--root', '--read-only', '--api-key']) {
    if (!helpOut.includes(flag)) {
      throw new Error(`Expected --help output to include ${flag}`);
    }
  }

  console.log(`Clean install verified: ${tarballs[0]} -> ${versionOut}`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
