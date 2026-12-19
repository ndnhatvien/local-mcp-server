import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { OAuthServer } from './oauth.js';
import type { TempTokenPublic, TempTokenStore } from './temp-tokens.js';
import { getCallerKey } from './rate-limit.js';

export interface AuthenticatedRequest extends Request {
  tempToken?: TempTokenPublic;
  rawBearerToken?: string;
}

const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Documented / weak placeholder secrets that must never be accepted as real API keys. */
export const PLACEHOLDER_API_KEYS = new Set([
  '',
  'change-me',
  'changeme',
  'your-api-key',
  'your_api_key',
  'your-secret-key',
  'your_secret_key',
  'paste_random_key_here',
  'paste-random-key-here',
  'replace-me',
  'placeholder',
  'secret',
  'password',
  'token',
  'example',
]);

export function isLoopbackBindHost(host: string): boolean {
  return LOOPBACK_BIND_HOSTS.has(host.trim().toLowerCase());
}

export function isUsableApiKey(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return !PLACEHOLDER_API_KEYS.has(normalized);
}

export function assertUsableApiKey(value: string, label: string): string {
  const trimmed = value.trim();
  if (!isUsableApiKey(trimmed)) {
    throw new Error(
      `Refusing to use placeholder or weak value for ${label}. ` +
        `Generate a real secret with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
    );
  }
  return trimmed;
}

/**
 * Fail-closed guard for HTTP mode: binding to a non-loopback interface without
 * authentication (API key, URL key, or OAuth) is refused unless --no-auth is set explicitly.
 */
export function assertHttpAuthSafety(config: {
  host: string;
  noAuth?: boolean;
  apiKey?: string;
  urlApiKey?: string;
  oauthEnabled?: boolean;
}): void {
  if (isLoopbackBindHost(config.host)) return;
  if (config.noAuth || config.apiKey || config.urlApiKey || config.oauthEnabled) return;
  throw new Error(
    `Refusing to start HTTP server on non-loopback address '${config.host}' without authentication. ` +
      `Configure --api-key / MCP_API_KEY, MCP_URL_API_KEY, or --oauth (or pass --no-auth for testing only).`
  );
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Express middleware. Accepts:
 *  - `Authorization: Bearer <apiKey>` (static key or OAuth 2.1 access token), or
 *  - `?key=<urlKey>` in the query string (for clients such as Gemini web that only take a URL).
 * If neither key nor OAuth is configured, all requests are allowed (open mode).
 */
export function createAuthMiddleware(
  apiKey: string | undefined,
  urlKey?: string,
  oauth?: OAuthServer,
  tempTokens?: TempTokenStore
): RequestHandler {
  const expected = apiKey ? digest(apiKey) : undefined;
  const expectedUrl = urlKey ? digest(urlKey) : undefined;

  return (req: Request, res: Response, next: NextFunction): void => {
    const hasTempTokens = Boolean(tempTokens?.hasAnyLive());
    if (!expected && !expectedUrl && !oauth && !hasTempTokens) {
      next();
      return;
    }

    const authHeader = req.headers.authorization;
    const queryKey = req.query.key;

    let bearerToken: string | undefined;
    if (typeof authHeader === 'string') {
      const [scheme, token] = authHeader.split(' ');
      if (scheme === 'Bearer' && token) bearerToken = token;
    }

    const staticHeaderOk = Boolean(bearerToken && expected && timingSafeEqual(digest(bearerToken), expected));
    const queryOk = Boolean(
      expectedUrl && typeof queryKey === 'string' && timingSafeEqual(digest(queryKey), expectedUrl)
    );
    const oauthStatus = bearerToken && oauth ? oauth.verifyBearerToken(bearerToken) : 'unknown';
    const tempResult = bearerToken && tempTokens ? tempTokens.verifyBearer(bearerToken) : { status: 'unknown' as const };

    if (tempResult.status === 'valid') {
      const authed = req as AuthenticatedRequest;
      authed.tempToken = tempResult.record;
      authed.rawBearerToken = bearerToken;
      next();
      return;
    }

    if (staticHeaderOk || queryOk || oauthStatus === 'valid') {
      next();
      return;
    }

    if (oauth) {
      const caller = getCallerKey(req);
      const wait = oauth.failureLimiter.retryAfterSeconds(caller);
      if (wait) {
        res
          .status(429)
          .setHeader('Retry-After', String(wait))
          .json({ error: 'too_many_requests', retry_after: wait });
        return;
      }

      const origin = oauth.resolveOrigin(req);
      const metaParam = `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
      const hasPresentedToken = Boolean(authHeader || queryKey !== undefined);

      if (hasPresentedToken) {
        if (oauthStatus !== 'retired' && tempResult.status !== 'retired') {
          oauth.failureLimiter.record(caller);
        }
        res.setHeader('WWW-Authenticate', `Bearer error="invalid_token", ${metaParam}`);
        res.status(401).json({ error: 'Invalid or expired access token' });
        return;
      }

      res.setHeader('WWW-Authenticate', `Bearer ${metaParam}`);
      res.status(401).json({ error: 'Missing Authorization header' });
      return;
    }

    if (authHeader || queryKey !== undefined) {
      res.status(tempResult.status === 'retired' ? 401 : 403).json({
        error: tempResult.status === 'retired' ? 'Temporary token expired or revoked' : 'Invalid API key',
      });
      return;
    }

    res.status(401).json({ error: 'Missing Authorization header or key parameter' });
  };
}
