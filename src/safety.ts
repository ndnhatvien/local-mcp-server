import { realpath, access, lstat, readdir, readlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { constants } from 'node:fs';
import { ToolError, isToolError, toToolError } from './errors.js';
import type { PlatformAdapter } from './platform/types.js';
import { createSensitiveMatcher, type SensitiveMatcher } from './sensitive.js';
import type { SecretRedactor } from './output-shaping.js';

/** Max file size for reading (10MB) */
export const MAX_READ_SIZE = 10 * 1024 * 1024;

/**
 * Path sandbox: every tool path goes through here. Paths are normalized by the
 * platform adapter (~ expansion, C:\ ↔ /mnt/c on WSL, /c/ → C:\ on Windows),
 * resolved, and checked against the allowed roots (case-insensitively on Windows).
 */
export interface SandboxOptions {
  sensitiveMatcher?: SensitiveMatcher;
  /** Additional directories (e.g. command output spill dir) readable via read tools, never writable. */
  readOnlyExtraDirs?: string[];
  /** Reject all write path resolutions with DISABLED (defense-in-depth for --read-only). */
  readOnly?: boolean;
}

export interface Sandbox {
  readonly roots: string[];
  readonly deniedPaths: string[];
  isWithinRoots(absPath: string): boolean;
  /** Check if a path is explicitly denied (blocked even if within roots). */
  isDenied(absPath: string): boolean;
  /** Check if a path matches the built-in sensitive-file denylist. */
  isSensitive(absPath: string): boolean;
  /** Resolve and validate; the path need not exist. */
  resolvePath(inputPath: string): string;
  /** Resolve, validate, require existence and re-check the symlink-resolved real path. */
  resolveExistingPath(inputPath: string): Promise<string>;
  /**
   * Resolve for writing: the nearest existing ancestor's real path must be inside
   * the roots, and dangling symlinks on the way must not point outside them.
   */
  resolveWritePath(inputPath: string): Promise<string>;
  /**
   * Resolve a path whose last component is operated on itself (delete, move,
   * lstat, readlink): symlinks in the parent are resolved and checked, the leaf
   * is not followed. The leaf need not exist.
   */
  resolveLinkPath(inputPath: string): Promise<string>;
  /** True if the path is one of the allowed roots itself. */
  isRoot(absPath: string): boolean;
  /** True if the path targets `.git` repository internals. */
  isProtectedGitPath(absPath: string): boolean;
  /** Reject writes/mutations when read-only or targeting protected `.git` internals. */
  assertWritablePath(absPath: string): void;
  /** Reject a directory tree containing symlinks/junctions that lead outside the roots. */
  assertTreeWithinRoots(absPath: string): Promise<void>;
  /** Replace allowed roots and denied paths at runtime (used for hot-reloading --roots-file). */
  updateRules(newRoots: string[], newDeniedPaths?: string[]): void;
}

export function createSandbox(
  adapter: PlatformAdapter,
  roots: string[],
  deniedPaths: string[] = [],
  options: SandboxOptions = {}
): Sandbox {
  const p = adapter.path;
  const sensitiveMatcher = options.sensitiveMatcher ?? createSensitiveMatcher({ enabled: true });

  let currentRoots: string[] = [];
  let rootKeys: Array<{ key: string; prefix: string }> = [];
  let currentDenied: string[] = [];
  let deniedKeys: Array<{ key: string; prefix: string }> = [];

  function buildRules(nextRoots: string[], nextDenied: string[]): void {
    if (!nextRoots.length) throw new Error('At least one allowed root is required');
    currentRoots = [...nextRoots];
    const allRoots = new Set<string>();
    for (const root of currentRoots) {
      allRoots.add(root);
      try {
        allRoots.add(realpathSync.native(root));
      } catch {
        // root may not exist (yet) or belong to another platform flavour (tests)
      }
    }
    rootKeys = [...allRoots].map((r) => {
      const key = adapter.pathKey(r);
      return { key, prefix: key.endsWith(p.sep) ? key : key + p.sep };
    });

    const allDenied = new Set<string>();
    for (const denied of nextDenied) {
      const normalized = adapter.normalizeInputPath(denied);
      const resolved = p.isAbsolute(normalized) ? p.resolve(normalized) : p.resolve(currentRoots[0], normalized);
      allDenied.add(resolved);
      try {
        allDenied.add(realpathSync.native(resolved));
      } catch {
        // denied path may not exist
      }
    }
    currentDenied = [...allDenied];
    deniedKeys = currentDenied.map((d) => {
      const key = adapter.pathKey(d);
      return { key, prefix: key.endsWith(p.sep) ? key : key + p.sep };
    });
  }

  buildRules(roots, deniedPaths);

  const allExtraReadDirs = new Set<string>();
  for (const dir of options.readOnlyExtraDirs ?? []) {
    if (!dir) continue;
    const normalized = adapter.normalizeInputPath(dir);
    const resolved = p.isAbsolute(normalized) ? p.resolve(normalized) : p.resolve(currentRoots[0], normalized);
    allExtraReadDirs.add(resolved);
    try {
      allExtraReadDirs.add(realpathSync.native(resolved));
    } catch {
      // spill directory may not exist yet
    }
  }
  const extraReadKeys = [...allExtraReadDirs].map((d) => {
    const key = adapter.pathKey(d);
    return { key, prefix: key.endsWith(p.sep) ? key : key + p.sep };
  });

  function isWithinRoots(absPath: string): boolean {
    const key = adapter.pathKey(absPath);
    return rootKeys.some((r) => key === r.key || key + p.sep === r.prefix || key.startsWith(r.prefix));
  }

  function isWithinReadOnlyExtra(absPath: string): boolean {
    if (!extraReadKeys.length) return false;
    const key = adapter.pathKey(absPath);
    return extraReadKeys.some((r) => key === r.key || key + p.sep === r.prefix || key.startsWith(r.prefix));
  }

  function isDenied(absPath: string): boolean {
    const key = adapter.pathKey(absPath);
    return deniedKeys.some((d) => key === d.key || key + p.sep === d.prefix || key.startsWith(d.prefix));
  }

  function isSensitive(absPath: string): boolean {
    return sensitiveMatcher.isSensitive(absPath);
  }

  function denied(inputPath: string, extra = ''): ToolError {
    return new ToolError(
      'ACCESS_DENIED',
      `Access denied: path '${inputPath}' is outside allowed roots [${currentRoots.join(', ')}]${extra}`,
      { allowedRoots: [...currentRoots] }
    );
  }

  function deniedBlocked(inputPath: string, extra = ''): ToolError {
    return new ToolError(
      'ACCESS_DENIED',
      `Access denied: path '${inputPath}' is explicitly blocked${extra}`,
      { allowedRoots: [...currentRoots], deniedPaths: [...currentDenied] }
    );
  }

  function deniedSensitive(inputPath: string, extra = ''): ToolError {
    return new ToolError(
      'ACCESS_DENIED',
      `Access denied: path '${inputPath}' matches the built-in sensitive-file denylist${extra}`,
      { allowedRoots: [...currentRoots], hint: 'Pass --allow <pattern> if this file should be accessible.' }
    );
  }

  function normalizeAndResolve(inputPath: string): string {
    const normalized = adapter.normalizeInputPath(inputPath);
    return p.isAbsolute(normalized) ? p.resolve(normalized) : p.resolve(currentRoots[0], normalized);
  }

  function resolvePath(inputPath: string): string {
    const resolved = normalizeAndResolve(inputPath);
    if (!isWithinRoots(resolved)) throw denied(inputPath);
    if (isDenied(resolved)) throw deniedBlocked(inputPath);
    if (isSensitive(resolved)) throw deniedSensitive(inputPath);
    return resolved;
  }

  async function resolveExistingPath(inputPath: string): Promise<string> {
    const resolved = normalizeAndResolve(inputPath);
    const inExtra = !isWithinRoots(resolved) && isWithinReadOnlyExtra(resolved);
    if (!isWithinRoots(resolved) && !inExtra) throw denied(inputPath);
    if (isDenied(resolved)) throw deniedBlocked(inputPath);
    if (isSensitive(resolved)) throw deniedSensitive(inputPath);
    await access(resolved, constants.F_OK);
    const real = await realpath(resolved);
    const realAllowed = isWithinRoots(real) || (inExtra && isWithinReadOnlyExtra(real));
    if (!realAllowed) {
      throw new ToolError(
        'ACCESS_DENIED',
        `Access denied: symlink resolves to '${real}' which is outside allowed roots`,
        { allowedRoots: [...currentRoots] }
      );
    }
    if (isDenied(real)) throw deniedBlocked(inputPath, ` (symlink resolves to blocked path '${real}')`);
    if (isSensitive(real)) throw deniedSensitive(inputPath, ` (symlink resolves to sensitive path '${real}')`);
    return real;
  }

  function isRoot(absPath: string): boolean {
    const key = adapter.pathKey(absPath);
    return rootKeys.some((r) => key === r.key || key + p.sep === r.prefix);
  }

  /** Real path a symlink points to, or the lexical target if it dangles. */
  async function linkDestination(link: string): Promise<string> {
    try {
      return await realpath(link);
    } catch {
      return p.resolve(p.dirname(link), await readlink(link));
    }
  }

  function isProtectedGitPath(absPath: string): boolean {
    const segments = absPath.split(/[\\/]+/);
    return segments.some((seg) => (adapter.info.caseSensitivePaths ? seg === '.git' : seg.toLowerCase() === '.git'));
  }

  function assertWritablePath(absPath: string): void {
    if (options.readOnly) {
      throw new ToolError(
        'DISABLED',
        'Write operations are disabled because the server is running in read-only mode (--read-only / MCP_READ_ONLY=true).'
      );
    }
    if (isProtectedGitPath(absPath)) {
      throw new ToolError(
        'ACCESS_DENIED',
        `Access denied: modifying '.git' repository internals directly ('${absPath}') is blocked to preserve Git history.`
      );
    }
  }

  async function resolveWritePath(inputPath: string): Promise<string> {
    if (options.readOnly) {
      throw new ToolError(
        'DISABLED',
        'Write operations are disabled because the server is running in read-only mode (--read-only / MCP_READ_ONLY=true).'
      );
    }
    const resolved = resolvePath(inputPath);
    if (isProtectedGitPath(resolved)) {
      throw new ToolError(
        'ACCESS_DENIED',
        `Access denied: modifying '.git' repository internals directly ('${inputPath}') is blocked to preserve Git history.`
      );
    }
    if (isDenied(resolved)) throw deniedBlocked(inputPath);
    let current = resolved;
    let hops = 0;
    while (true) {
      try {
        const real = await realpath(current);
        if (!isWithinRoots(real)) throw denied(inputPath, ` (via symlink '${real}')`);
        if (isProtectedGitPath(real)) {
          throw new ToolError(
            'ACCESS_DENIED',
            `Access denied: symlink resolves inside '.git' repository internals ('${real}').`
          );
        }
        if (isDenied(real)) throw deniedBlocked(inputPath, ` (symlink resolves to blocked path '${real}')`);
        if (isSensitive(real)) throw deniedSensitive(inputPath, ` (symlink resolves to sensitive path '${real}')`);
        return resolved;
      } catch (err) {
        if (isToolError(err)) throw err;
      }
      // `current` does not resolve: either missing, or a dangling symlink whose
      // target would be created by the write — that target must be inside too.
      let target: string | undefined;
      try {
        if ((await lstat(current)).isSymbolicLink()) target = p.resolve(p.dirname(current), await readlink(current));
      } catch {
        // missing: check the parent
      }
      if (target !== undefined) {
        if (!isWithinRoots(target)) throw denied(inputPath, ` (via dangling symlink to '${target}')`);
        if (isDenied(target)) throw deniedBlocked(inputPath, ` (dangling symlink to blocked path '${target}')`);
        if (isSensitive(target)) throw deniedSensitive(inputPath, ` (dangling symlink to sensitive path '${target}')`);
        if (++hops > 40) throw new ToolError('INVALID_ARGUMENT', `Too many levels of symbolic links: '${inputPath}'`);
        current = target;
        continue;
      }
      const parent = p.dirname(current);
      if (parent === current) return resolved;
      current = parent;
    }
  }

  async function resolveLinkPath(inputPath: string): Promise<string> {
    const resolved = resolvePath(inputPath);
    if (isRoot(resolved)) return resolved;
    if (isDenied(resolved)) throw deniedBlocked(inputPath);
    const parent = await realpath(p.dirname(resolved));
    if (!isWithinRoots(parent)) {
      throw new ToolError(
        'ACCESS_DENIED',
        `Access denied: '${inputPath}' is reached through a symlink to '${parent}' outside allowed roots`,
        { allowedRoots: [...currentRoots] }
      );
    }
    if (isDenied(parent)) throw deniedBlocked(inputPath, ` (parent directory is blocked)`);
    if (isSensitive(parent)) throw deniedSensitive(inputPath, ` (parent directory is sensitive)`);
    return p.join(parent, p.basename(resolved));
  }

  async function assertTreeWithinRoots(absPath: string): Promise<void> {
    const stack = [absPath];
    while (stack.length) {
      const current = stack.pop()!;
      if (isDenied(current)) throw deniedBlocked(current, ` (blocked path in tree)`);
      if (isSensitive(current)) throw deniedSensitive(current, ` (sensitive path in tree)`);
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        const dest = await linkDestination(current);
        if (!isWithinRoots(dest)) {
          throw new ToolError(
            'ACCESS_DENIED',
            `Access denied: '${current}' links to '${dest}' which is outside allowed roots`,
            { allowedRoots: [...currentRoots] }
          );
        }
        if (isDenied(dest)) throw deniedBlocked(current, ` (symlink points to blocked path '${dest}')`);
        if (isSensitive(dest)) throw deniedSensitive(current, ` (symlink points to sensitive path '${dest}')`);
      } else if (info.isDirectory()) {
        for (const name of await readdir(current)) stack.push(p.join(current, name));
      }
    }
  }

  return {
    get roots() {
      return [...currentRoots];
    },
    get deniedPaths() {
      return [...currentDenied];
    },
    isWithinRoots,
    isDenied,
    isSensitive,
    resolvePath,
    resolveExistingPath,
    resolveWritePath,
    resolveLinkPath,
    isRoot,
    isProtectedGitPath,
    assertWritablePath,
    assertTreeWithinRoots,
    updateRules(newRoots: string[], newDeniedPaths: string[] = []) {
      buildRules(newRoots, newDeniedPaths);
    },
  };
}

/**
 * Format an error into a consistent MCP error response: `Error [CODE]: message`
 * plus `structuredContent.error` with a stable code (Node errno codes are mapped).
 */
export function errorResponse(err: unknown, redactor?: SecretRedactor) {
  const toolError = toToolError(err);
  const hintRaw = typeof toolError.details.hint === 'string' ? `\nHint: ${toolError.details.hint}` : '';
  const message = redactor ? redactor.redact(toolError.message) : toolError.message;
  const hint = redactor ? redactor.redact(hintRaw) : hintRaw;
  const json = toolError.toJSON();
  if (redactor) {
    json.message = message;
    if (typeof json.hint === 'string') json.hint = redactor.redact(json.hint);
  }
  return {
    content: [{ type: 'text' as const, text: `Error [${toolError.code}]: ${message}${hint}` }],
    structuredContent: { error: json },
    isError: true,
  };
}

/**
 * Format a successful text response.
 */
export function textResponse(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
  };
}

/**
 * Format a successful JSON response.
 */
export function jsonResponse(data: unknown) {
  return textResponse(JSON.stringify(data, null, 2));
}
