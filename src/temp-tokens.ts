import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_TEMP_TTL_MINUTES = 240; // 4 hours
export const DEFAULT_TEMP_EXTEND_MINUTES = 30;
export const MAX_TEMP_HORIZON_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const MAX_LIVE_TEMP_TOKENS = 64;
const MAX_STORED_TEMP_TOKENS = 256;
const MAX_NAME_LENGTH = 48;

interface StoredTempToken {
  id: string;
  name?: string;
  hashHex: string;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
  noSelfRevoke: boolean;
}

export interface TempTokenPublic {
  id: string;
  name?: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  status: 'active' | 'expired' | 'revoked';
  noSelfRevoke: boolean;
}

export type TempTokenVerifyResult =
  | { status: 'valid'; record: TempTokenPublic }
  | { status: 'retired' }
  | { status: 'unknown' };

export interface TempTokenStore {
  readonly filePath: string;
  hasAnyLive(): boolean;
  mint(options?: { name?: string; ttlMinutes?: number; noSelfRevoke?: boolean }): {
    token: string;
    record: TempTokenPublic;
  };
  list(): TempTokenPublic[];
  extend(selector: string, minutes?: number): TempTokenPublic;
  revoke(selector: string): TempTokenPublic;
  revokeAll(): number;
  verifyBearer(token: string): TempTokenVerifyResult;
  revokeByToken(token: string): 'revoked' | 'disabled' | 'not_found';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sanitizeName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.normalize('NFC').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return undefined;
  if (cleaned.length > MAX_NAME_LENGTH) {
    throw new Error(`Temporary token name exceeds ${MAX_NAME_LENGTH} characters`);
  }
  return cleaned;
}

function toPublic(entry: StoredTempToken, nowMs: number): TempTokenPublic {
  const status: TempTokenPublic['status'] = entry.revokedAt
    ? 'revoked'
    : entry.expiresAt <= nowMs
      ? 'expired'
      : 'active';
  return {
    id: entry.id,
    ...(entry.name ? { name: entry.name } : {}),
    createdAt: new Date(entry.createdAt).toISOString(),
    expiresAt: new Date(entry.expiresAt).toISOString(),
    ...(entry.revokedAt ? { revokedAt: new Date(entry.revokedAt).toISOString() } : {}),
    status,
    noSelfRevoke: entry.noSelfRevoke,
  };
}

/**
 * Persistent store for short-lived scoped HTTP Bearer tokens (`0600`, SHA-256 hashed only).
 * Automatically reloads when the backing file changes on disk so CLI mint/revoke commands
 * apply immediately to a running HTTP server without restart.
 */
export function createTempTokenStore(options: { filePath: string; now?: () => number }): TempTokenStore {
  const filePath = options.filePath;
  const now = options.now ?? (() => Date.now());

  let cacheMtimeMs = -1;
  let cached: StoredTempToken[] = [];

  function loadFresh(): StoredTempToken[] {
    if (!existsSync(filePath)) {
      cacheMtimeMs = -1;
      cached = [];
      return cached;
    }
    try {
      const info = statSync(filePath);
      if (info.mtimeMs === cacheMtimeMs) return cached;
      const raw = JSON.parse(readFileSync(filePath, 'utf-8'));
      const list = Array.isArray(raw?.tokens) ? raw.tokens : [];
      cached = list.filter(
        (item: any): item is StoredTempToken =>
          item &&
          typeof item.id === 'string' &&
          typeof item.hashHex === 'string' &&
          typeof item.createdAt === 'number' &&
          typeof item.expiresAt === 'number'
      );
      cacheMtimeMs = info.mtimeMs;
      return cached;
    } catch {
      return cached;
    }
  }

  function save(tokens: StoredTempToken[]): void {
    const t = now();
    // Prune very old revoked/expired entries beyond cap
    const trimmed =
      tokens.length > MAX_STORED_TEMP_TOKENS
        ? tokens.filter((item) => !item.revokedAt && item.expiresAt > t).concat(
            tokens
              .filter((item) => Boolean(item.revokedAt) || item.expiresAt <= t)
              .slice(-Math.max(16, MAX_STORED_TEMP_TOKENS - MAX_LIVE_TEMP_TOKENS))
          )
        : tokens;

    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, tokens: trimmed }, null, 2) + '\n', {
      encoding: 'utf-8',
      mode: 0o600,
    });
    renameSync(tmp, filePath);
    if (process.platform !== 'win32') {
      try {
        chmodSync(filePath, 0o600);
      } catch {
        // best effort
      }
    }
    cached = trimmed;
    try {
      cacheMtimeMs = statSync(filePath).mtimeMs;
    } catch {
      cacheMtimeMs = -1;
    }
  }

  function findBySelector(tokens: StoredTempToken[], selector: string): StoredTempToken {
    const q = selector.trim();
    if (!q) throw new Error('Token selector (id or name) is required');
    const qLower = q.toLowerCase();
    const matches = tokens.filter(
      (item) =>
        item.id === q ||
        (q.length >= 8 && item.id.startsWith(q)) ||
        (item.name && item.name.toLowerCase() === qLower)
    );
    if (matches.length === 0) throw new Error(`Temporary token not found: '${selector}'`);
    if (matches.length > 1) throw new Error(`Ambiguous temporary token selector: '${selector}'`);
    return matches[0]!;
  }

  return {
    filePath,

    hasAnyLive(): boolean {
      const t = now();
      return loadFresh().some((item) => !item.revokedAt && item.expiresAt > t);
    },

    mint(opts = {}) {
      const t = now();
      const tokens = [...loadFresh()];
      const live = tokens.filter((item) => !item.revokedAt && item.expiresAt > t);
      if (live.length >= MAX_LIVE_TEMP_TOKENS) {
        throw new Error(`Maximum of ${MAX_LIVE_TEMP_TOKENS} active temporary tokens reached; revoke one first.`);
      }
      const name = sanitizeName(opts.name);
      if (name && live.some((item) => item.name?.toLowerCase() === name.toLowerCase())) {
        throw new Error(`An active temporary token named '${name}' already exists.`);
      }
      const ttlMinutes = opts.ttlMinutes ?? DEFAULT_TEMP_TTL_MINUTES;
      if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
        throw new Error(`Invalid TTL minutes: ${ttlMinutes}`);
      }
      const ttlMs = Math.round(ttlMinutes * 60 * 1000);
      if (ttlMs > MAX_TEMP_HORIZON_MS) {
        throw new Error(`TTL cannot exceed ${MAX_TEMP_HORIZON_MS / (24 * 3600 * 1000)} days`);
      }

      const token = `lmcp_tmp_${randomBytes(32).toString('base64url')}`;
      const hashHex = sha256Hex(token);
      const entry: StoredTempToken = {
        id: hashHex.slice(0, 16),
        ...(name ? { name } : {}),
        hashHex,
        createdAt: t,
        expiresAt: t + ttlMs,
        noSelfRevoke: Boolean(opts.noSelfRevoke),
      };
      tokens.push(entry);
      save(tokens);
      return { token, record: toPublic(entry, t) };
    },

    list(): TempTokenPublic[] {
      const t = now();
      return loadFresh().map((item) => toPublic(item, t));
    },

    extend(selector: string, minutes = DEFAULT_TEMP_EXTEND_MINUTES): TempTokenPublic {
      const t = now();
      if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new Error(`Invalid extension minutes: ${minutes}`);
      }
      const tokens = [...loadFresh()];
      const entry = findBySelector(tokens, selector);
      if (entry.revokedAt || entry.expiresAt <= t) {
        throw new Error(`Cannot extend an expired or revoked temporary token ('${selector}')`);
      }
      const nextExpiry = entry.expiresAt + Math.round(minutes * 60 * 1000);
      if (nextExpiry > t + MAX_TEMP_HORIZON_MS) {
        throw new Error(`Extended expiry cannot exceed 7 days from now`);
      }
      entry.expiresAt = nextExpiry;
      save(tokens);
      return toPublic(entry, t);
    },

    revoke(selector: string): TempTokenPublic {
      const t = now();
      const tokens = [...loadFresh()];
      const entry = findBySelector(tokens, selector);
      if (!entry.revokedAt) {
        entry.revokedAt = t;
        save(tokens);
      }
      return toPublic(entry, t);
    },

    revokeAll(): number {
      const t = now();
      const tokens = [...loadFresh()];
      let count = 0;
      for (const entry of tokens) {
        if (!entry.revokedAt && entry.expiresAt > t) {
          entry.revokedAt = t;
          count++;
        }
      }
      if (count > 0) save(tokens);
      return count;
    },

    verifyBearer(token: string): TempTokenVerifyResult {
      if (!token) return { status: 'unknown' };
      const t = now();
      const candidateBuf = Buffer.from(sha256Hex(token), 'hex');
      for (const entry of loadFresh()) {
        const storedBuf = Buffer.from(entry.hashHex, 'hex');
        if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
          if (entry.revokedAt || entry.expiresAt <= t) {
            return { status: 'retired' };
          }
          return { status: 'valid', record: toPublic(entry, t) };
        }
      }
      return { status: 'unknown' };
    },

    revokeByToken(token: string): 'revoked' | 'disabled' | 'not_found' {
      const t = now();
      const tokens = [...loadFresh()];
      const candidateBuf = Buffer.from(sha256Hex(token), 'hex');
      for (const entry of tokens) {
        const storedBuf = Buffer.from(entry.hashHex, 'hex');
        if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
          if (entry.revokedAt || entry.expiresAt <= t) return 'not_found';
          if (entry.noSelfRevoke) return 'disabled';
          entry.revokedAt = t;
          save(tokens);
          return 'revoked';
        }
      }
      return 'not_found';
    },
  };
}
