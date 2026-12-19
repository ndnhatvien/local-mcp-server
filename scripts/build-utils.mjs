#!/usr/bin/env node
/**
 * Cross-platform build helpers (no rm -rf / chmod in npm scripts).
 *   node scripts/build-utils.mjs clean      remove dist/
 *   node scripts/build-utils.mjs postbuild  ensure the CLI shebang and executable bit
 */
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const cli = join(dist, 'index.js');
const SHEBANG = '#!/usr/bin/env node';

const command = process.argv[2];

if (command === 'clean') {
  rmSync(dist, { recursive: true, force: true });
} else if (command === 'postbuild') {
  if (!existsSync(cli)) {
    console.error('dist/index.js missing — did tsc run?');
    process.exit(1);
  }
  const content = readFileSync(cli, 'utf-8');
  if (!content.startsWith('#!')) {
    writeFileSync(cli, `${SHEBANG}\n${content}`);
  }
  if (process.platform !== 'win32') {
    chmodSync(cli, 0o755);
  }
} else {
  console.error('Usage: build-utils.mjs <clean|postbuild>');
  process.exit(1);
}
