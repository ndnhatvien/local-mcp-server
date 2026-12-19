import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { PlatformAdapter } from './platform/types.js';
import { log } from './logger.js';

export interface RootsFileData {
  allowedRoots: string[];
  deniedPaths: string[];
}

export interface RootsWatcher {
  readonly filePath: string;
  /** Manually reload the roots file and apply updates. Returns true if valid rules were applied. */
  reload(): boolean;
  /** Stop watching the file. */
  close(): void;
}

function parseStringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new Error(`'${field}' must be an array of strings`);
  }
  return value.map((v) => v.trim()).filter(Boolean);
}

/**
 * Parse and normalize a roots config JSON file:
 * `{ "allowedRoots": ["D:/Projects", "D:/MCP"], "deniedPaths": ["D:/Projects/private"] }`.
 */
export function loadRootsFile(filePath: string, adapter: PlatformAdapter): RootsFileData {
  const raw = readFileSync(filePath, 'utf-8');
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('roots file must contain a JSON object');
  }

  const rawRoots = parseStringList(parsed.allowedRoots, 'allowedRoots');
  const rawDenied = parseStringList(parsed.deniedPaths, 'deniedPaths');

  const allowedRoots = [...new Set(rawRoots.map((r) => adapter.path.resolve(adapter.normalizeInputPath(r))))];
  const deniedPaths = [...new Set(rawDenied.map((d) => adapter.path.resolve(adapter.normalizeInputPath(d))))];

  return { allowedRoots, deniedPaths };
}

export interface CreateRootsWatcherOptions {
  filePath: string;
  adapter: PlatformAdapter;
  /** Explicit roots from CLI/env that remain active alongside the file (empty if none were passed). */
  baseRoots: string[];
  /** Explicit denied paths from CLI/env/OAuth/rootsFile itself that are always enforced. */
  baseDeniedPaths: string[];
  /** Fallback root used only when both baseRoots and file roots are empty. */
  fallbackRoot: string;
  debounceMs?: number;
  onUpdate: (roots: string[], deniedPaths: string[]) => void;
}

/**
 * Watch a JSON roots config file and hot-reload allowedRoots / deniedPaths whenever
 * the user edits or replaces the file (supports atomic save via parent directory watch).
 * Invalid JSON or temporary write errors keep the previous valid rules intact.
 */
export function createRootsWatcher(options: CreateRootsWatcherOptions): RootsWatcher {
  const { filePath, adapter, baseRoots, baseDeniedPaths, fallbackRoot, onUpdate } = options;
  const debounceMs = options.debounceMs ?? 150;
  const targetDir = dirname(filePath);
  const targetName = basename(filePath);
  const targetKey = adapter.pathKey(targetName);

  function applyCurrent(): boolean {
    if (!existsSync(filePath)) {
      log(`⚠️  Roots file not found (${filePath}); keeping current roots.`);
      return false;
    }
    try {
      const data = loadRootsFile(filePath, adapter);
      const mergedRoots = [...new Set([...baseRoots, ...data.allowedRoots])];
      const effectiveRoots = mergedRoots.length ? mergedRoots : [fallbackRoot];
      const effectiveDenied = [...new Set([...baseDeniedPaths, filePath, ...data.deniedPaths])];
      onUpdate(effectiveRoots, effectiveDenied);
      return true;
    } catch (err) {
      log(
        `⚠️  Failed to reload roots file (${filePath}): ${err instanceof Error ? err.message : String(err)}. Keeping previous rules.`
      );
      return false;
    }
  }

  let timer: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;

  try {
    if (existsSync(targetDir)) {
      watcher = watch(targetDir, (_eventType, filename) => {
        if (filename && adapter.pathKey(String(filename)) !== targetKey) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          if (applyCurrent()) {
            log(`🔄 Reloaded roots config from ${filePath}`);
          }
        }, debounceMs);
        timer.unref();
      });
      watcher.on('error', (err) => {
        log(`⚠️  Roots watcher error (${filePath}): ${err.message}`);
      });
      watcher.unref();
    }
  } catch (err) {
    log(`⚠️  Could not watch roots file (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    filePath,
    reload: applyCurrent,
    close() {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      watcher?.close();
      watcher = undefined;
    },
  };
}
