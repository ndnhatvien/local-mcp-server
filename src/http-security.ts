import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { log } from './logger.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '::', '']);
const DEFAULT_ORIGIN_PATTERNS = [
  'http://localhost',
  'http://localhost:*',
  'http://127.0.0.1',
  'http://127.0.0.1:*',
  'http://[::1]',
  'http://[::1]:*',
  'https://localhost',
  'https://localhost:*',
  'https://127.0.0.1',
  'https://127.0.0.1:*',
  'https://[::1]',
  'https://[::1]:*',
] as const;

const ORIGIN_PATTERN_SHAPE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#\s]+$/;
const HOST_WILDCARD_PREFIX = '*.';

/**
 * Normalize a Host header or hostname entry to a bare, lowercase hostname.
 * Strips port and IPv6 brackets:
 *   `127.0.0.1:8123` -> `127.0.0.1`
 *   `[::1]:8123`     -> `::1`
 *   `Localhost:80`   -> `localhost`
 */
export function extractHostname(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return '';

  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']');
    if (closing !== -1) {
      return trimmed.slice(1, closing);
    }
  }

  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) {
    return trimmed.slice(0, firstColon);
  }

  return trimmed;
}

/** Validate an origin allowlist pattern (`scheme://host[:port]` with optional `*` wildcards, or literal `*`). */
export function assertOriginPatternShape(pattern: string): void {
  const trimmed = pattern.trim();
  if (trimmed === '*') return;
  if (!ORIGIN_PATTERN_SHAPE.test(trimmed)) {
    throw new Error(
      `Invalid allowed origin ${JSON.stringify(pattern)}: expected an origin like https://example.com, http://localhost:*, chrome-extension://*, or * (no path or trailing slash).`
    );
  }
}

/** Compile an origin allowlist entry into an anchored RegExp where `*` matches a single host/port segment. */
export function compileOriginPattern(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\*/g, '[^./:]+');
  return new RegExp(`^${escaped}$`, 'i');
}

function compileHostWildcard(pattern: string): RegExp {
  const suffix = pattern.slice(HOST_WILDCARD_PREFIX.length);
  const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^[^.:/\\s]+\\.${escaped}$`, 'i');
}

export function extractRefererOrigin(referer: string): string | null {
  try {
    const parsed = new URL(referer);
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

export interface HostValidator {
  readonly allowAny: boolean;
  readonly shouldWarnLoopbackOnly: boolean;
  isAllowed(hostHeader: string | undefined): boolean;
}

export function createHostValidator(options: {
  bindHost: string;
  allowedHosts?: string[];
  publicOrigin?: string;
}): HostValidator {
  let allowAny = false;
  const exactHosts = new Set<string>(LOOPBACK_HOSTS);
  const wildcardHosts: RegExp[] = [];
  let hasExtraHosts = false;

  const normalizedBind = extractHostname(options.bindHost);
  if (normalizedBind && !WILDCARD_BIND_HOSTS.has(normalizedBind) && !LOOPBACK_HOSTS.has(normalizedBind)) {
    exactHosts.add(normalizedBind);
    hasExtraHosts = true;
  }

  if (options.publicOrigin) {
    try {
      const host = extractHostname(new URL(options.publicOrigin).host);
      if (host) {
        exactHosts.add(host);
        if (!LOOPBACK_HOSTS.has(host)) hasExtraHosts = true;
      }
    } catch {
      // publicOrigin is already validated in config.ts
    }
  }

  for (const raw of options.allowedHosts ?? []) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') {
      allowAny = true;
      hasExtraHosts = true;
      continue;
    }
    if (entry.startsWith(HOST_WILDCARD_PREFIX) && entry.length > HOST_WILDCARD_PREFIX.length) {
      wildcardHosts.push(compileHostWildcard(entry));
      hasExtraHosts = true;
      continue;
    }
    const hostname = extractHostname(entry);
    if (hostname) {
      exactHosts.add(hostname);
      if (!LOOPBACK_HOSTS.has(hostname)) hasExtraHosts = true;
    }
  }

  const isWildcardBind = WILDCARD_BIND_HOSTS.has(options.bindHost.trim().toLowerCase());

  return {
    allowAny,
    shouldWarnLoopbackOnly: isWildcardBind && !hasExtraHosts,
    isAllowed(hostHeader: string | undefined): boolean {
      if (allowAny) return true;
      if (!hostHeader || !hostHeader.trim()) return false;
      const hostname = extractHostname(hostHeader);
      if (!hostname) return false;
      if (exactHosts.has(hostname)) return true;
      return wildcardHosts.some((re) => re.test(hostname));
    },
  };
}

export interface OriginValidator {
  readonly allowAny: boolean;
  isAllowed(origin: string): boolean;
}

export function createOriginValidator(options: {
  allowedOrigins?: string[];
  publicOrigin?: string;
}): OriginValidator {
  let allowAny = false;
  const patterns: RegExp[] = DEFAULT_ORIGIN_PATTERNS.map(compileOriginPattern);

  if (options.publicOrigin) {
    try {
      const parsedOrigin = new URL(options.publicOrigin).origin;
      if (parsedOrigin && parsedOrigin !== 'null') {
        patterns.push(compileOriginPattern(parsedOrigin));
      }
    } catch {
      // validated in config.ts
    }
  }

  for (const raw of options.allowedOrigins ?? []) {
    const entry = raw.trim();
    if (!entry) continue;
    assertOriginPatternShape(entry);
    if (entry === '*') {
      allowAny = true;
      continue;
    }
    patterns.push(compileOriginPattern(entry));
  }

  return {
    allowAny,
    isAllowed(origin: string): boolean {
      if (allowAny) return true;
      return patterns.some((re) => re.test(origin));
    },
  };
}

function isOAuthProtocolPath(pathname: string): boolean {
  return (
    pathname.startsWith('/.well-known/') ||
    pathname === '/authorize' ||
    pathname === '/register' ||
    pathname === '/token' ||
    pathname === '/revoke'
  );
}

function isOAuthNavigationPath(pathname: string): boolean {
  return isOAuthProtocolPath(pathname) || pathname === '/health';
}

export interface HttpSecurityOptions {
  bindHost: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  publicOrigin?: string;
}

/**
 * Combined DNS-rebinding protection (Host + Origin/Referer validation) and safe CORS middleware.
 * Follows the MCP Streamable HTTP transport security requirements.
 */
export function createHttpSecurityMiddleware(options: HttpSecurityOptions): {
  middleware: RequestHandler;
  hostValidator: HostValidator;
  originValidator: OriginValidator;
} {
  const hostValidator = createHostValidator(options);
  const originValidator = createOriginValidator(options);

  const middleware: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
    // 1. Validate Host header (browser-forbidden header; closes DNS rebinding)
    const hostHeader = req.headers.host;
    if (!hostValidator.isAllowed(hostHeader)) {
      log(
        `🛡️  Rejected request with disallowed Host header: ${JSON.stringify(hostHeader ?? '')}. ` +
          `Allowed hosts default to loopback; set --allowed-hosts / MCP_ALLOWED_HOSTS to permit additional hosts.`
      );
      res.status(403).json({
        error: 'Forbidden: disallowed Host header',
        hint: 'Set --allowed-hosts / MCP_ALLOWED_HOSTS when exposing this server beyond localhost.',
      });
      return;
    }

    // 2. Validate Origin (and Referer on MCP endpoints when Origin is absent)
    // OAuth 2.1 discovery and handshake endpoints (/.well-known/*, /register, /authorize,
    // /token, /revoke) are intentionally cross-origin for web AI clients (Gemini, Claude,
    // ChatGPT, Grok, etc.) and carry their own protocol defenses (allowlisted callbacks,
    // passphrase, PKCE S256, client_secret, rate limiting). Host validation above still runs.
    const originHeader = req.headers.origin;
    const refererHeader = req.headers.referer;
    const oauthPath = isOAuthProtocolPath(req.path);

    if (oauthPath) {
      if (typeof originHeader === 'string' && originHeader.length > 0 && req.path !== '/authorize') {
        res.header('Access-Control-Allow-Origin', '*');
      }
    } else if (typeof originHeader === 'string' && originHeader.length > 0) {
      if (!originValidator.isAllowed(originHeader)) {
        log(
          `🛡️  Rejected request from disallowed Origin: ${JSON.stringify(originHeader)}. ` +
            `Set --allowed-origins / MCP_ALLOWED_ORIGINS to permit this browser origin.`
        );
        res.status(403).json({
          error: 'Forbidden: disallowed Origin header',
          hint: 'Set --allowed-origins / MCP_ALLOWED_ORIGINS to allow this origin.',
        });
        return;
      }
      res.header('Access-Control-Allow-Origin', originValidator.allowAny ? '*' : originHeader);
      if (!originValidator.allowAny) {
        res.header('Vary', 'Origin');
      }
    } else if (
      typeof refererHeader === 'string' &&
      refererHeader.length > 0 &&
      !isOAuthNavigationPath(req.path)
    ) {
      const refOrigin = extractRefererOrigin(refererHeader);
      if (!refOrigin || !originValidator.isAllowed(refOrigin)) {
        log(
          `🛡️  Rejected request from disallowed Referer: ${JSON.stringify(refererHeader)}. ` +
            `Set --allowed-origins / MCP_ALLOWED_ORIGINS to permit this browser origin.`
        );
        res.status(403).json({
          error: 'Forbidden: disallowed Referer header',
          hint: 'Set --allowed-origins / MCP_ALLOWED_ORIGINS to allow this origin.',
        });
        return;
      }
    } else if (originValidator.allowAny) {
      res.header('Access-Control-Allow-Origin', '*');
    }

    res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS, HEAD');
    res.header(
      'Access-Control-Allow-Headers',
      'Origin, X-Requested-With, Content-Type, Accept, Authorization, mcp-session-id, mcp-protocol-version'
    );
    res.header('Access-Control-Expose-Headers', 'mcp-session-id, WWW-Authenticate');

    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }

    next();
  };

  return { middleware, hostValidator, originValidator };
}
