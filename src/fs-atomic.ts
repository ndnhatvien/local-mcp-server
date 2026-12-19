import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, stat, unlink, writeFile, rename } from 'node:fs/promises';
import { ToolError } from './errors.js';

/**
 * Atomically write UTF-8 text to `filePath`.
 *
 * - If `filePath` does not exist, opens with `'wx'` so a racing symlink or
 *   pre-existing file is never silently followed or overwritten.
 * - If `filePath` exists, verifies it is not a directory, writes to a
 *   randomized sibling temp file, preserves the destination's file mode, and
 *   atomically swaps via `rename`.
 */
export async function writeFileAtomic(filePath: string, content: string | Buffer): Promise<void> {
  try {
    await writeFile(filePath, content, typeof content === 'string' ? { encoding: 'utf-8', flag: 'wx' } : { flag: 'wx' });
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EEXIST') throw err;
  }

  let existingMode: number | undefined;
  try {
    const info = await stat(filePath);
    if (info.isDirectory()) {
      throw new ToolError('INVALID_ARGUMENT', `${filePath} is a directory, not a file`);
    }
    existingMode = info.mode & 0o7777;
  } catch (err) {
    if (err instanceof ToolError) throw err;
  }

  // Enforce existing file write permission before atomic temp+rename swap:
  // on POSIX, rename() only checks parent-directory writability and would
  // otherwise silently overwrite read-only (0o444) files; on Windows this also
  // fails fast with EPERM/EACCES when the read-only attribute is set.
  await access(filePath, constants.W_OK);

  const tempPath = `${filePath}.${randomBytes(16).toString('hex')}.tmp`;
  try {
    if (typeof content === 'string') {
      await writeFile(tempPath, content, 'utf-8');
    } else {
      await writeFile(tempPath, content);
    }
    if (existingMode !== undefined) {
      try {
        await chmod(tempPath, existingMode);
      } catch {
        // Best-effort mode preservation (e.g. if destination vanished or OS restricts chmod)
      }
    }
    await rename(tempPath, filePath);
  } catch (err) {
    await unlink(tempPath).catch(() => {});
    throw err;
  }
}
