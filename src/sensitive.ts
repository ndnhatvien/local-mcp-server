import { normalize } from 'node:path';

/**
 * Default sensitive-file patterns blocked by the built-in secret denylist.
 * An operator can selectively unblock entries with `--allow` / `MCP_ALLOW_SENSITIVE`.
 */
export const DEFAULT_SENSITIVE_PATTERNS = [
  '.env',
  '.env.*',
  '.envrc',
  '.htpasswd',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.pgpass',
  '.ssh/**',
  '.gnupg/**',
  '.aws/**',
  '.kube/**',
  '.vault-token',
  '.terraform.d/credentials*',
  '.cargo/credentials*',
  '.docker/config.json',
  '.dockercfg',
  '.s3cfg',
  'application_default_credentials.json',
  '.mcpregistry_*_token',
  '.git/config',
  '.git/modules/**/config',
  '.yarnrc.yml',
  '.config/gh/hosts.yml',
  '.azure/**',
  '.config/gcloud/**',
  '.claude/.credentials.json',
  '.codex/auth.json',
  '.gem/credentials',
  '.m2/settings.xml',
  '.terraformrc',
  '.pulumi/credentials.json',
  '.config/composer/auth.json',
  '.composer/auth.json',
  '.config/rclone/rclone.conf',
  '.cache/huggingface/token',
  'AppData/Roaming/gcloud/**',
  'AppData/Roaming/GitHub CLI/hosts.yml',
  'AppData/Roaming/terraform.d/credentials*',
  'AppData/Roaming/Composer/auth.json',
  'AppData/Roaming/rclone/rclone.conf',
  '*.tfstate',
  '*.tfstate.*',
  '*.tfvars',
  '*.tfvars.json',
  '.dev.vars',
  '.dev.vars.*',
  '.my.cnf',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.crt',
  '*.cer',
  '*.ppk',
  '*.jks',
  '*.keystore',
  '*.p8',
  '*id_rsa*',
  '*id_dsa*',
  '*id_ecdsa*',
  '*id_ed25519*',
] as const;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toPosixSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

function normalizeForMatch(input: string): string {
  const posix = toPosixSlashes(normalize(input));
  return posix.toLowerCase().replace(/^\/+/u, '/');
}

function foldForMatch(normalized: string): string {
  return normalized.normalize('NFC').replace(/\p{Zs}/gu, ' ').toLowerCase();
}

/**
 * Strip Windows NTFS alternate data stream suffixes (`:stream`) and trailing
 * dots/spaces per segment so `.env:secret` or `.env.` still matches `.env`.
 */
function stripWindowsArtifacts(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  const stripped = parts.map((segment, idx) => {
    if (idx === 0 && /^[A-Za-z]:$/.test(segment)) return segment;
    const colonIdx = segment.indexOf(':');
    const withoutStream = colonIdx !== -1 ? segment.slice(0, colonIdx) : segment;
    return withoutStream.replace(/[. ]+$/u, '');
  });
  return stripped.join('/');
}

function classEnd(glob: string, openIdx: number): number {
  let i = openIdx + 1;
  if (glob[i] === '!') i++;
  if (glob[i] === ']') i++;
  while (i < glob.length && glob[i] !== ']') i++;
  return i < glob.length ? i : -1;
}

function expandBraces(glob: string): string[] {
  let open = -1;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] ?? '';
    if (ch === '[') {
      const end = classEnd(glob, i);
      if (end !== -1) i = end;
    } else if (ch === '{') {
      open = i;
      break;
    }
  }
  if (open === -1) return [glob];

  let depth = 0;
  let close = -1;
  for (let i = open; i < glob.length; i++) {
    const ch = glob[i] ?? '';
    if (ch === '[') {
      const end = classEnd(glob, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [glob];

  const prefix = glob.slice(0, open);
  const suffix = glob.slice(close + 1);
  const body = glob.slice(open + 1, close);
  const parts: string[] = [];
  let start = 0;
  depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] ?? '';
    if (ch === '[') {
      const end = classEnd(body, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.flatMap((part) => expandBraces(`${prefix}${part}${suffix}`));
}

/**
 * Compile a glob pattern to a RegExp where `*` and `**` match dot-leading segments
 * (unlike Node's `path.posix.matchesGlob`, which ignores dotfiles).
 */
function globToRegExp(glob: string, fold: boolean): RegExp {
  const segments = glob.split('/');
  let source = '';
  let text = '';
  const flushText = (): void => {
    const literal = fold ? foldForMatch(text) : text;
    for (let k = 0; k < literal.length; k++) source += escapeRegExp(literal.charAt(k));
    text = '';
  };

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i] ?? '';
    const last = i === segments.length - 1;
    if (segment === '**') {
      flushText();
      source += last ? '(?:.*)?' : '(?:[^/]+/)*';
      continue;
    }
    for (let j = 0; j < segment.length; j++) {
      const ch = segment[j] ?? '';
      if (ch === '*') {
        flushText();
        while (segment[j + 1] === '*') j++;
        source += '[^/]*';
      } else if (ch === '?') {
        flushText();
        source += '[^/]';
      } else if (ch === '[') {
        const close = classEnd(segment, j);
        if (close !== -1) {
          flushText();
          let body = segment.slice(j + 1, close).replace(/\\/gu, '\\\\');
          const negated = body.startsWith('!');
          if (negated) body = body.slice(1);
          if (body.startsWith(']') || body.startsWith('^')) body = `\\${body}`;
          source += `[${negated ? '^' : ''}${body}]`;
          j = close;
        } else {
          text += ch;
        }
      } else {
        text += ch;
      }
    }
    flushText();
    if (!last) source += '/';
  }
  return new RegExp(`^/?${source}$`, 'su');
}

interface GlobSet {
  pathGlobs: readonly RegExp[];
  nameGlobs: readonly RegExp[];
}

interface CompiledPatternSet {
  raw: GlobSet;
  folded: GlobSet;
  foldInvariant: boolean;
}

function compilePatternGlobs(normalizedPattern: string): readonly string[] {
  const isRooted =
    normalizedPattern.startsWith('/') ||
    normalizedPattern.startsWith('**/') ||
    /^[a-z]:\//u.test(normalizedPattern);
  const withoutRoot = isRooted ? '' : normalizedPattern.replace(/^\/+/, '');
  return withoutRoot ? [normalizedPattern, `**/${withoutRoot}`] : [normalizedPattern];
}

function compileGlobSet(normalizedPatterns: readonly string[], fold: boolean): GlobSet {
  const pathGlobs = new Set<RegExp>();
  const nameGlobs = new Set<RegExp>();

  for (const normalized of normalizedPatterns) {
    const matchesPath = normalized.includes('/');
    const target = matchesPath ? pathGlobs : nameGlobs;
    const globs = matchesPath ? compilePatternGlobs(normalized) : [normalized];
    for (const glob of globs) {
      for (const expanded of expandBraces(glob)) {
        target.add(globToRegExp(expanded, fold));
      }
    }
  }

  return { pathGlobs: [...pathGlobs], nameGlobs: [...nameGlobs] };
}

function toPatternSet(patterns: readonly string[]): CompiledPatternSet {
  const deduped = Array.from(new Set(patterns.map((p) => p.trim()).filter((p) => p.length > 0)));
  const normalized = deduped.map(normalizeForMatch);
  const raw = compileGlobSet(normalized, false);
  const folded = compileGlobSet(normalized, true);
  const key = (set: GlobSet): string =>
    JSON.stringify([set.pathGlobs, set.nameGlobs].map((globs) => globs.map((g) => g.source)));
  return { raw, folded, foldInvariant: key(raw) === key(folded) };
}

function matchesSet(set: GlobSet, candidatePath: string, candidateName: string): boolean {
  return (
    set.nameGlobs.some((re) => re.test(candidateName)) ||
    set.pathGlobs.some((re) => re.test(candidatePath))
  );
}

/**
 * Split a comma/semicolon/newline separated pattern list while respecting `{...}` and `[...]`.
 */
export function splitPatternList(value: string): string[] {
  const patterns: string[] = [];
  let start = 0;
  let braceDepth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? '';
    if (ch === '[') {
      const end = classEnd(value, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--;
    } else if ((ch === ',' || ch === ';' || ch === '\n') && braceDepth === 0) {
      const token = value.slice(start, i).trim();
      if (token) patterns.push(token);
      start = i + 1;
    }
  }
  const tail = value.slice(start).trim();
  if (tail) patterns.push(tail);
  return patterns;
}

export interface SensitiveMatcherOptions {
  enabled?: boolean;
  allowPatterns?: readonly string[];
  extraDenyPatterns?: readonly string[];
}

export interface SensitiveMatcher {
  readonly enabled: boolean;
  isSensitive(absPath: string): boolean;
}

export function createSensitiveMatcher(options: SensitiveMatcherOptions = {}): SensitiveMatcher {
  const enabled = options.enabled ?? true;
  if (!enabled) {
    return { enabled: false, isSensitive: () => false };
  }

  const denyPatterns = [...DEFAULT_SENSITIVE_PATTERNS, ...(options.extraDenyPatterns ?? [])];
  const denySet = toPatternSet(denyPatterns);
  const allowPatterns = options.allowPatterns ?? [];
  const allowSet = allowPatterns.length ? toPatternSet(allowPatterns) : undefined;

  function matches(set: CompiledPatternSet, rawPath: string): boolean {
    const normPath = normalizeForMatch(rawPath);
    const segments = normPath.split('/').filter(Boolean);
    const baseName = segments[segments.length - 1] ?? normPath;
    if (matchesSet(set.raw, normPath, baseName)) return true;

    const foldedPath = foldForMatch(normPath);
    if (!set.foldInvariant || foldedPath !== normPath) {
      const foldedSegments = foldedPath.split('/').filter(Boolean);
      const foldedName = foldedSegments[foldedSegments.length - 1] ?? foldedPath;
      if (matchesSet(set.folded, foldedPath, foldedName)) return true;
    }
    return false;
  }

  return {
    enabled: true,
    isSensitive(absPath: string): boolean {
      const candidates = [absPath];
      const stripped = stripWindowsArtifacts(absPath);
      if (stripped !== absPath) candidates.push(stripped);

      for (const candidate of candidates) {
        if (!matches(denySet, candidate)) continue;
        if (allowSet && matches(allowSet, candidate)) continue;
        return true;
      }
      return false;
    },
  };
}
