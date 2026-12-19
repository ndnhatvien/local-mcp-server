import type { Request } from 'express';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_KEY_LENGTH = 64;

export interface RateLimitRule {
  enabled: boolean;
  max: number;
  windowMs: number;
  blockMs: number;
}

export interface RateLimiter {
  retryAfterSeconds(key: string): number;
  /** Returns true on the hit that triggers a block. */
  record(key: string): boolean;
  release(key?: string): void;
}

export function createRateLimiter(options: {
  rule: RateLimitRule | (() => RateLimitRule);
  maxKeys?: number;
  now?: () => number;
}): RateLimiter {
  const hits = new Map<string, number[]>();
  const blocked = new Map<string, number>();
  const maxKeys = options.maxKeys ?? 10_000;
  const now = options.now ?? Date.now;
  const getRule = typeof options.rule === 'function' ? options.rule : () => options.rule as RateLimitRule;

  const cap = <V>(map: Map<string, V>) => {
    if (map.size > maxKeys) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  };

  return {
    retryAfterSeconds(key: string): number {
      const until = blocked.get(key);
      if (!until) return 0;
      const rule = getRule();
      const t = now();
      if (until <= t || !rule.enabled) {
        blocked.delete(key);
        return 0;
      }
      return Math.ceil((until - t) / 1000);
    },

    record(key: string): boolean {
      const rule = getRule();
      if (!rule.enabled) return false;
      const t = now();
      const cutoff = t - rule.windowMs;
      const list = (hits.get(key) ?? []).filter((ts) => ts > cutoff);
      list.push(t);
      if (list.length >= rule.max) {
        hits.delete(key);
        blocked.set(key, t + rule.blockMs);
        cap(blocked);
        return true;
      }
      hits.set(key, list);
      cap(hits);
      return false;
    },

    release(key?: string): void {
      if (key === undefined) {
        hits.clear();
        blocked.clear();
        return;
      }
      hits.delete(key);
      blocked.delete(key);
    },
  };
}

/**
 * Derive a caller key for rate limiting. When behind a local reverse proxy /
 * tunnel (loopback socket peer), inspect `CF-Connecting-IP` or `X-Forwarded-For`.
 */
export function getCallerKey(req: Pick<Request, 'socket' | 'headers'>): string {
  const peer = req.socket?.remoteAddress || 'unknown';
  if (!LOOPBACK.has(peer)) return peer.slice(0, MAX_KEY_LENGTH);

  let key = 'loopback';
  for (const name of ['cf-connecting-ip', 'x-forwarded-for']) {
    const val = req.headers[name];
    if (typeof val === 'string' && val.trim()) {
      key = val.split(',').pop()?.trim() || 'loopback';
      break;
    }
  }
  return key.slice(0, MAX_KEY_LENGTH) || 'loopback';
}
