import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = resolve(__dirname, '..', 'src');

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const RELATIVE_IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;

function resolveRelativeTs(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base.replace(/\.js$/, '.ts'),
    `${base}.ts`,
    join(base, 'index.ts'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function buildImportGraph(): Map<string, string[]> {
  const files = listTsFiles(SRC_ROOT);
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const content = readFileSync(file, 'utf-8');
    const deps: string[] = [];
    for (const match of content.matchAll(RELATIVE_IMPORT_RE)) {
      const target = resolveRelativeTs(file, match[1]);
      if (target) deps.push(relative(SRC_ROOT, target).replace(/\\/g, '/'));
    }
    graph.set(relative(SRC_ROOT, file).replace(/\\/g, '/'), [...new Set(deps)]);
  }
  return graph;
}

describe('architecture boundaries', () => {
  const graph = buildImportGraph();

  it('contains no circular dependencies across src/', () => {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const cycles: string[] = [];

    function dfs(node: string, stack: string[]): void {
      visiting.add(node);
      for (const dep of graph.get(node) ?? []) {
        if (visiting.has(dep)) {
          const idx = stack.indexOf(dep);
          cycles.push([...stack.slice(idx), dep].join(' -> '));
        } else if (!visited.has(dep)) {
          dfs(dep, [...stack, dep]);
        }
      }
      visiting.delete(node);
      visited.add(node);
    }

    for (const node of graph.keys()) {
      if (!visited.has(node)) dfs(node, [node]);
    }
    expect(cycles).toEqual([]);
  });

  it('keeps platform adapters independent of tools, transports, server and context', () => {
    const violations: string[] = [];
    for (const [file, deps] of graph) {
      if (!file.startsWith('platform/')) continue;
      for (const dep of deps) {
        if (
          dep.startsWith('tools/') ||
          dep.startsWith('transports/') ||
          dep === 'server.ts' ||
          dep === 'context.ts' ||
          dep === 'primitives.ts' ||
          dep === 'index.ts'
        ) {
          violations.push(`${file} -> ${dep}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps core modules independent of tools and transports', () => {
    const compositionRoots = new Set(['index.ts', 'server.ts', 'context.ts', 'primitives.ts']);
    const violations: string[] = [];
    for (const [file, deps] of graph) {
      if (file.includes('/') || compositionRoots.has(file)) continue;
      for (const dep of deps) {
        if (dep.startsWith('tools/') || dep.startsWith('transports/')) {
          violations.push(`${file} -> ${dep}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps tools independent of transports and entrypoints', () => {
    const violations: string[] = [];
    for (const [file, deps] of graph) {
      if (!file.startsWith('tools/')) continue;
      for (const dep of deps) {
        if (dep.startsWith('transports/') || dep === 'server.ts' || dep === 'index.ts') {
          violations.push(`${file} -> ${dep}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
