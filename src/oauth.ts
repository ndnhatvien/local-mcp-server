import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NextFunction, Request, Response, Router } from 'express';
import express from 'express';
import { log } from './logger.js';
import { compileCustomCallbacks, matchOAuthCallback, type CallbackEntry } from './oauth-callbacks.js';
import { createRateLimiter, getCallerKey, type RateLimiter } from './rate-limit.js';

const CLIENT_AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const;
type AuthMethod = (typeof CLIENT_AUTH_METHODS)[number];

const CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_CLIENT_TTL_MS = 3600_000;
const IDLE_CLIENT_TTL_MS = 30 * 24 * 3600_000;
const ACCESS_TTL_S = 365 * 24 * 3600;
const RETIRED_TOKEN_LIMIT = 16;
const MAX_CLIENTS = 500;
const RECLAIMABLE_ID = /^[0-9a-f]{32}$/;
const PASSPHRASE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const PASSPHRASE_LENGTH = 10; // ~49.5 bits of entropy without visually ambiguous 0/o/1/l/i

interface StaticClientRecord {
  clientId: string;
  clientSecret: string;
  firstSeenAt?: number;
  approvedAt?: number;
  tokenAt?: number;
}

interface DcrClientRecord {
  clientId: string;
  clientSecret: string | null;
  redirectUris: string[];
  tokenEndpointAuthMethod: AuthMethod;
  clientName: string;
  firstSeenAt: number;
  approvedAt?: number;
  tokenAt?: number;
  isStatic?: false;
}

interface ResolvedClient {
  clientId: string;
  clientSecret: string | null;
  redirectUris: string[];
  tokenEndpointAuthMethod: AuthMethod;
  clientName: string;
  isStatic: boolean;
}

interface AuthCodeEntry {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  expires: number;
}

interface TokensStore {
  access: Record<string, { expires: number }>;
  refresh: Record<string, { clientId: string; scope?: string }>;
}

export type BearerStatus = 'valid' | 'retired' | 'unknown';

export interface OAuthServerOptions {
  dataDir: string;
  publicOrigin?: string;
  passphrase?: string;
  customCallbacks?: readonly string[];
  rotateTokenOnStart?: boolean;
  rotatePassphraseOnStart?: boolean;
  maxClients?: number;
  rateLimitEnabled?: boolean;
}

export interface OAuthServer {
  readonly dataDir: string;
  readonly staticClient: StaticClientRecord;
  readonly passphrase: string;
  readonly failureLimiter: RateLimiter;
  readonly registerLimiter: RateLimiter;
  readonly trackedFiles: string[];
  router(): Router;
  resolveOrigin(req: Request): string;
  verifyBearerToken(token: string): BearerStatus;
  activeSecrets(): string[];
  getOrIssueAccessToken(): string;
  rotateAccessToken(revokeRefresh?: boolean): string;
  rotatePassphrase(): string;
}

function writeAtomic0600(filePath: string, content: string): void {
  const tmp = `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf-8', mode: 0o600 });
  renameSync(tmp, filePath);
}

function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  const ab = Buffer.from(a ?? '');
  const bb = Buffer.from(b ?? '');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function escHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cutLog(text: unknown): string {
  return String(text ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 64);
}

const PAGE_STYLE = `
:root { color-scheme: light dark; --bg:#faf9f7; --card:#fff; --line:#e5e2dc; --fg:#1a1a1a; --muted:#6b6b6b; --accent:#2563eb; }
@media (prefers-color-scheme: dark) { :root { --bg:#1a1817; --card:#232120; --line:#38352f; --fg:#ececec; --muted:#9a948c; } }
* { box-sizing: border-box; }
body { font-family: -apple-system, system-ui, sans-serif; background: var(--bg); color: var(--fg); margin: 0; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 24px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 20px; width: 100%; max-width: 380px; }
h1 { font-size: 16px; margin: 0 0 8px; }
p { color: var(--muted); font-size: 13px; margin: 0 0 14px; line-height: 1.45; }
input { width: 100%; padding: 9px 10px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; color: var(--fg); font-size: 14px; }
input:focus { outline: none; border-color: var(--accent); }
button { width: 100%; margin-top: 10px; padding: 9px; border: 1px solid var(--accent); border-radius: 8px; background: var(--accent); color: #fff; font-size: 14px; cursor: pointer; }
button[disabled] { opacity: .6; cursor: progress; }
`;

function errorPage(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escHtml(title)}</title><style>${PAGE_STYLE}</style></head><body><div class="card"><h1>${escHtml(title)}</h1><p>${escHtml(message)}</p><p>Go back and try again, or reconnect from your AI client.</p></div></body></html>`;
}

export function createOAuthServer(options: OAuthServerOptions): OAuthServer {
  const dataDir = options.dataDir;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const customCallbacks: CallbackEntry[] = compileCustomCallbacks(options.customCallbacks ?? []);
  const configuredOrigin = options.publicOrigin ? options.publicOrigin.replace(/\/+$/, '') : undefined;
  const maxClients = options.maxClients ?? MAX_CLIENTS;
  const rateLimitEnabled = options.rateLimitEnabled ?? true;

  const clientFile = join(dataDir, 'oauth-client.json');
  const dcrFile = join(dataDir, 'oauth-dcr-clients.json');
  const passphraseFile = join(dataDir, 'passphrase.txt');
  const tokensFile = join(dataDir, 'tokens.json');
  const retiredFile = join(dataDir, 'retired-tokens.json');
  const trackedFiles = [clientFile, dcrFile, passphraseFile, tokensFile, retiredFile];

  const authCodes = new Map<string, AuthCodeEntry>();
  const accessTokens = new Map<string, { expires: number }>();
  const refreshTokens = new Map<string, { clientId: string; scope?: string }>();
  let retiredTokens: string[] = [];

  try {
    const rawRetired = JSON.parse(readFileSync(retiredFile, 'utf-8'));
    if (Array.isArray(rawRetired)) {
      retiredTokens = rawRetired.filter((h): h is string => typeof h === 'string').slice(-RETIRED_TOKEN_LIMIT);
    }
  } catch {
    retiredTokens = [];
  }

  function loadOrCreateStaticClient(): StaticClientRecord {
    if (existsSync(clientFile)) {
      try {
        const parsed = JSON.parse(readFileSync(clientFile, 'utf-8')) as Partial<StaticClientRecord>;
        if (typeof parsed.clientId === 'string' && typeof parsed.clientSecret === 'string') {
          return parsed as StaticClientRecord;
        }
      } catch {
        // Regenerate if unreadable
      }
    }
    const created: StaticClientRecord = {
      clientId: randomBytes(16).toString('hex'),
      clientSecret: randomBytes(32).toString('hex'),
    };
    writeAtomic0600(clientFile, JSON.stringify(created, null, 2));
    return created;
  }

  function loadDcrClients(): Record<string, DcrClientRecord> {
    if (!existsSync(dcrFile)) return {};
    try {
      const parsed = JSON.parse(readFileSync(dcrFile, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, DcrClientRecord>;
      }
    } catch {
      // Ignore malformed file
    }
    return {};
  }

  function saveDcrClients(map: Record<string, DcrClientRecord>): void {
    writeAtomic0600(dcrFile, JSON.stringify(map, null, 2));
  }

  function saveTokens(): void {
    const body: TokensStore = {
      access: Object.fromEntries(accessTokens),
      refresh: Object.fromEntries(refreshTokens),
    };
    writeAtomic0600(tokensFile, JSON.stringify(body, null, 2));
  }

  function dropRefreshTokens(predicate: (entry: { clientId: string; scope?: string }) => boolean): boolean {
    let changed = false;
    for (const [tok, entry] of refreshTokens) {
      if (predicate(entry)) {
        refreshTokens.delete(tok);
        changed = true;
      }
    }
    return changed;
  }

  function resolveClient(clientId: string | null | undefined): ResolvedClient | null {
    if (!clientId) return null;
    const staticClient = loadOrCreateStaticClient();
    if (clientId === staticClient.clientId) {
      return {
        clientId: staticClient.clientId,
        clientSecret: staticClient.clientSecret,
        redirectUris: [],
        tokenEndpointAuthMethod: 'client_secret_post',
        clientName: 'Pre-issued client',
        isStatic: true,
      };
    }
    const dcr = loadDcrClients();
    if (!Object.hasOwn(dcr, clientId)) return null;
    const rec = dcr[clientId]!;
    return {
      clientId: rec.clientId,
      clientSecret: rec.clientSecret,
      redirectUris: rec.redirectUris,
      tokenEndpointAuthMethod: rec.tokenEndpointAuthMethod,
      clientName: rec.clientName,
      isStatic: false,
    };
  }

  function loadTokens(): void {
    if (!existsSync(tokensFile)) return;
    try {
      const saved = JSON.parse(readFileSync(tokensFile, 'utf-8')) as Partial<TokensStore>;
      for (const [token, entry] of Object.entries(saved.access ?? {})) {
        if (entry && typeof entry.expires === 'number') accessTokens.set(token, entry);
      }
      for (const [token, entry] of Object.entries(saved.refresh ?? {})) {
        if (entry && typeof entry.clientId === 'string') refreshTokens.set(token, entry);
      }
    } catch {
      return;
    }
    let dirty = dropRefreshTokens((entry) => !resolveClient(entry.clientId));
    const kept = [...accessTokens.entries()].find(([, entry]) => entry.expires >= Date.now());
    if (accessTokens.size > (kept ? 1 : 0)) dirty = true;
    accessTokens.clear();
    if (kept) accessTokens.set(kept[0], kept[1]);
    if (dirty) saveTokens();
  }

  function pruneClients(map: Record<string, DcrClientRecord>): number {
    const signedInIds = new Set([...refreshTokens.values()].map((e) => e.clientId));
    const now = Date.now();
    let removed = 0;
    for (const [id, rec] of Object.entries(map)) {
      const lastAt = Math.max(rec.tokenAt ?? 0, rec.approvedAt ?? 0, rec.firstSeenAt ?? 0);
      const idle = now - lastAt;
      const pendingExpired = Boolean(rec.firstSeenAt && !rec.approvedAt && idle > PENDING_CLIENT_TTL_MS);
      const idleExpired = !signedInIds.has(id) && idle > IDLE_CLIENT_TTL_MS;
      if (pendingExpired || idleExpired) {
        delete map[id];
        removed++;
      }
    }
    if (removed && dropRefreshTokens((entry) => !Object.hasOwn(map, entry.clientId) && entry.clientId !== loadOrCreateStaticClient().clientId)) {
      saveTokens();
    }
    return removed;
  }

  function loadOrCreatePassphrase(): string {
    if (options.passphrase) return options.passphrase;
    if (existsSync(passphraseFile)) {
      const saved = readFileSync(passphraseFile, 'utf-8').trim();
      if (saved) return saved;
    }
    const generated = Array.from(
      { length: PASSPHRASE_LENGTH },
      () => PASSPHRASE_ALPHABET[randomInt(PASSPHRASE_ALPHABET.length)]
    ).join('');
    writeAtomic0600(passphraseFile, generated);
    return generated;
  }

  function retireAccessTokens(): void {
    if (!accessTokens.size) return;
    for (const tok of accessTokens.keys()) retiredTokens.push(tokenHash(tok));
    if (retiredTokens.length > RETIRED_TOKEN_LIMIT) {
      retiredTokens = retiredTokens.slice(-RETIRED_TOKEN_LIMIT);
    }
    accessTokens.clear();
    writeAtomic0600(retiredFile, JSON.stringify(retiredTokens));
  }

  function getOrIssueAccessToken(): string {
    for (const [tok, entry] of accessTokens) {
      if (entry.expires >= Date.now()) return tok;
    }
    retireAccessTokens();
    const tok = randomBytes(32).toString('hex');
    accessTokens.set(tok, { expires: Date.now() + ACCESS_TTL_S * 1000 });
    saveTokens();
    return tok;
  }

  function rotateAccessToken(revokeRefresh = false): string {
    retireAccessTokens();
    if (revokeRefresh) refreshTokens.clear();
    return getOrIssueAccessToken();
  }

  function rotatePassphrase(): string {
    if (options.passphrase) return options.passphrase;
    rmSync(passphraseFile, { force: true });
    return loadOrCreatePassphrase();
  }

  loadTokens();
  const staticClient = loadOrCreateStaticClient();
  const initialDcr = loadDcrClients();
  if (pruneClients(initialDcr)) saveDcrClients(initialDcr);

  let currentPassphrase = options.rotatePassphraseOnStart ? rotatePassphrase() : loadOrCreatePassphrase();
  if (options.rotateTokenOnStart) {
    rotateAccessToken(false);
  }

  const failureLimiter = createRateLimiter({
    rule: { enabled: rateLimitEnabled, max: 5, windowMs: 60_000, blockMs: 15 * 60_000 },
  });
  const registerLimiter = createRateLimiter({
    rule: { enabled: rateLimitEnabled, max: 100, windowMs: 10 * 60_000, blockMs: 10 * 60_000 },
  });

  function resolveOrigin(req: Request): string {
    if (configuredOrigin) return configuredOrigin;
    const forwardedProto = req.headers['x-forwarded-proto'];
    const proto =
      typeof forwardedProto === 'string' && /^(https?)$/i.test(forwardedProto.split(',')[0]!.trim())
        ? forwardedProto.split(',')[0]!.trim().toLowerCase()
        : req.protocol || 'http';
    const host = req.headers.host || '127.0.0.1';
    return `${proto}://${host}`;
  }

  function updateClientRecord(client: ResolvedClient, fields: Partial<StaticClientRecord & DcrClientRecord>): void {
    if (client.isStatic) {
      const stored = loadOrCreateStaticClient();
      writeAtomic0600(clientFile, JSON.stringify({ ...stored, firstSeenAt: stored.firstSeenAt ?? Date.now(), ...fields }, null, 2));
      return;
    }
    const map = loadDcrClients();
    if (!Object.hasOwn(map, client.clientId)) return;
    Object.assign(map[client.clientId]!, fields);
    saveDcrClients(map);
  }

  function credentialsFrom(req: Request, body: Record<string, unknown>): { clientId?: string; clientSecret?: string } | null {
    const header = req.headers.authorization;
    if (header === undefined) {
      return {
        clientId: typeof body.client_id === 'string' ? body.client_id : undefined,
        clientSecret: typeof body.client_secret === 'string' ? body.client_secret : undefined,
      };
    }
    const match = typeof header === 'string' && header.match(/^Basic\s+([A-Za-z0-9+/]+={0,2})$/i);
    if (!match) return null;
    try {
      const bytes = Buffer.from(match[1]!, 'base64');
      if (bytes.toString('base64').replace(/=+$/, '') !== match[1]!.replace(/=+$/, '')) return null;
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const colon = decoded.indexOf(':');
      if (colon < 0) return null;
      const decodePart = (val: string) => decodeURIComponent(val.replace(/\+/g, ' '));
      return { clientId: decodePart(decoded.slice(0, colon)), clientSecret: decodePart(decoded.slice(colon + 1)) };
    } catch {
      return null;
    }
  }

  function authenticateClient(req: Request, res: Response, body: Record<string, unknown>): ResolvedClient | null {
    const creds = credentialsFrom(req, body);
    const client = creds ? resolveClient(creds.clientId) : null;
    if (
      client &&
      (client.tokenEndpointAuthMethod === 'none' ||
        (client.clientSecret && safeEqual(creds?.clientSecret, client.clientSecret)))
    ) {
      return client;
    }
    if (/^Basic(?:\s|$)/i.test(req.headers.authorization || '')) {
      res.setHeader('WWW-Authenticate', 'Basic realm="local-mcp-server"');
    }
    return null;
  }

  function checkRateLimit(limiter: RateLimiter, req: Request, res: Response): boolean {
    const key = getCallerKey(req);
    const wait = limiter.retryAfterSeconds(key);
    if (!wait) return true;
    res.status(429).setHeader('Retry-After', String(wait)).json({ error: 'too_many_requests', retry_after: wait });
    return false;
  }

  function router(): Router {
    const r = express.Router();
    const formParser = express.urlencoded({ extended: false, limit: '64kb' });
    const jsonParser = express.json({ limit: '64kb' });

    const noStore = (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    };

    r.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], noStore, (req, res) => {
      const origin = resolveOrigin(req);
      res.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    });

    r.get(
      [
        '/.well-known/oauth-authorization-server',
        '/.well-known/oauth-authorization-server/mcp',
        '/.well-known/openid-configuration',
        '/.well-known/openid-configuration/mcp',
      ],
      noStore,
      (req, res) => {
        const origin = resolveOrigin(req);
        res.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          revocation_endpoint: `${origin}/revoke`,
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: [...CLIENT_AUTH_METHODS],
          revocation_endpoint_auth_methods_supported: [...CLIENT_AUTH_METHODS],
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          authorization_response_iss_parameter_supported: true,
        });
      }
    );

    r.post('/register', noStore, jsonParser, (req, res) => {
      if (!checkRateLimit(registerLimiter, req, res)) return;
      registerLimiter.record(getCallerKey(req));

      const body = req.body as unknown;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'invalid_client_metadata' });
        return;
      }
      const meta = body as Record<string, unknown>;
      const redirectUris = meta.redirect_uris;
      if (!Array.isArray(redirectUris) || !redirectUris.length || !redirectUris.every((u) => typeof u === 'string')) {
        res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array of URLs.' });
        return;
      }
      const refused = redirectUris.filter((uri) => !matchOAuthCallback(uri, customCallbacks));
      if (refused.length) {
        log(`[oauth] register rejected callback: ${refused.map((u) => { try { return new URL(u).origin; } catch { return 'invalid'; } }).join(', ')}`);
        res.status(400).json({
          error: 'invalid_redirect_uri',
          error_description: 'redirect_uri is not on the OAuth callback allowlist. Pass --oauth-callback to allow a custom HTTPS callback.',
        });
        return;
      }

      const authMethod = (typeof meta.token_endpoint_auth_method === 'string' ? meta.token_endpoint_auth_method : 'none') as AuthMethod;
      if (!CLIENT_AUTH_METHODS.includes(authMethod)) {
        res.status(400).json({ error: 'invalid_client_metadata' });
        return;
      }

      const map = loadDcrClients();
      const pruned = pruneClients(map);
      if (Object.keys(map).length >= maxClients) {
        if (pruned) saveDcrClients(map);
        res.status(429).json({ error: 'too_many_clients' });
        return;
      }

      const nowMs = Date.now();
      const clientId = randomBytes(16).toString('hex');
      const clientSecret = authMethod === 'none' ? null : randomBytes(32).toString('hex');
      const clientName = typeof meta.client_name === 'string' && meta.client_name.trim() ? cutLog(meta.client_name.trim()) : 'MCP client';
      map[clientId] = {
        clientId,
        clientSecret,
        redirectUris,
        tokenEndpointAuthMethod: authMethod,
        clientName,
        firstSeenAt: nowMs,
      };
      saveDcrClients(map);
      log(`[oauth] register OK: client=${JSON.stringify(clientName)} (${clientId.slice(0, 8)}…) auth=${authMethod} redirects=${redirectUris.length}`);

      const resp: Record<string, unknown> = {
        client_id: clientId,
        client_id_issued_at: Math.floor(nowMs / 1000),
        client_name: clientName,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: authMethod,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      };
      if (clientSecret) {
        resp.client_secret = clientSecret;
        resp.client_secret_expires_at = 0;
      }
      res.status(201).json(resp);
    });

    const handleAuthorize = (req: Request, res: Response) => {
      if (!checkRateLimit(failureLimiter, req, res)) return;
      const q = (req.method === 'GET' ? req.query : req.body) as Record<string, unknown>;
      const str = (key: string) => {
        const val = q?.[key];
        if (typeof val === 'string') return val;
        if (Array.isArray(val) && typeof val[0] === 'string') return val[0];
        return '';
      };

      const redirectUri = str('redirect_uri');
      const clientId = str('client_id');
      const responseType = str('response_type');
      const codeChallenge = str('code_challenge');
      const codeChallengeMethod = str('code_challenge_method');
      const state = str('state');
      const scope = str('scope').trim();

      const callback = matchOAuthCallback(redirectUri, customCallbacks);
      const known = resolveClient(clientId);
      const reclaimed: ResolvedClient | null =
        !known && RECLAIMABLE_ID.test(clientId) && callback
          ? {
              clientId,
              clientSecret: null,
              redirectUris: [redirectUri],
              tokenEndpointAuthMethod: 'none',
              clientName: 'MCP client',
              isStatic: false,
            }
          : null;
      const client = known ?? reclaimed;
      const redirectOk = Boolean(client && callback && (client.isStatic || client.redirectUris.includes(redirectUri)));
      const responseTypeOk = !responseType || responseType === 'code';
      const isConfidential = Boolean(client && client.tokenEndpointAuthMethod !== 'none' && client.clientSecret);
      const pkceProvided = Boolean(codeChallenge || codeChallengeMethod);
      const pkceOk = pkceProvided
        ? codeChallengeMethod === 'S256' && Boolean(codeChallenge)
        : isConfidential;

      if (!redirectOk || !responseTypeOk || !pkceOk) {
        log(
          `[oauth] authorize REJECTED (${req.method}): client_ok=${Boolean(client)} callback_ok=${Boolean(callback)} ` +
            `redirect_ok=${redirectOk} response_type_ok=${responseTypeOk} pkce_ok=${pkceOk} ` +
            `method=${codeChallengeMethod ? cutLog(codeChallengeMethod) : 'none'} hasChallenge=${Boolean(codeChallenge)} ` +
            `auth=${client?.tokenEndpointAuthMethod ?? 'unknown'}`
        );
        res
          .status(400)
          .type('html')
          .send(errorPage('Connection request invalid', 'Missing or invalid OAuth parameters (PKCE S256 and allowlisted redirect_uri required).'));
        return;
      }

      if (req.method === 'GET') {
        const destination = new URL(redirectUri);
        const label = client!.clientName ? `An app called "${escHtml(client!.clientName)}"` : 'An MCP client';
        const via = callback!.builtIn
          ? `built in: ${escHtml([callback!.entry.name, callback!.entry.via].filter(Boolean).join(', '))}`
          : 'allowed via --oauth-callback';
        res.status(200).type('html').send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Confirm MCP connection</title><style>${PAGE_STYLE}</style></head><body>` +
            `<form class="card" method="POST" onsubmit="this.btn.disabled=true;this.btn.textContent='Confirming…'">` +
            `<h1>Confirm MCP connection</h1>` +
            `<p>${label} wants to connect to local-mcp-server.</p>` +
            `<p>After approval, sign-in redirects to <strong>${escHtml(destination.origin + destination.pathname)}</strong> (${via}).</p>` +
            `<input type="hidden" name="redirect_uri" value="${escHtml(redirectUri)}">` +
            `<input type="hidden" name="client_id" value="${escHtml(clientId)}">` +
            `<input type="hidden" name="code_challenge" value="${escHtml(codeChallenge)}">` +
            `<input type="hidden" name="code_challenge_method" value="${escHtml(codeChallengeMethod)}">` +
            `<input type="hidden" name="state" value="${escHtml(state)}">` +
            `<input type="hidden" name="scope" value="${escHtml(scope)}">` +
            `<input type="password" name="passphrase" placeholder="Passphrase" autofocus autocomplete="current-password">` +
            `<button type="submit" name="btn">Approve</button>` +
            `</form></body></html>`
        );
        return;
      }

      const provided = str('passphrase');
      currentPassphrase = options.passphrase ?? loadOrCreatePassphrase();
      if (!safeEqual(provided, currentPassphrase)) {
        failureLimiter.record(getCallerKey(req));
        log(`[oauth] wrong passphrase attempt from ${getCallerKey(req)}`);
        res.status(401).type('html').send(errorPage('Wrong passphrase', "That passphrase didn't match."));
        return;
      }

      if (reclaimed) {
        const map = loadDcrClients();
        if (!Object.hasOwn(map, reclaimed.clientId)) {
          map[reclaimed.clientId] = {
            clientId: reclaimed.clientId,
            clientSecret: null,
            redirectUris: reclaimed.redirectUris,
            tokenEndpointAuthMethod: 'none',
            clientName: reclaimed.clientName,
            firstSeenAt: Date.now(),
          };
          saveDcrClients(map);
        }
      }

      const now = Date.now();
      for (const [c, entry] of authCodes) {
        if (entry.expires < now) authCodes.delete(c);
      }
      const code = randomBytes(24).toString('hex');
      authCodes.set(code, {
        clientId: client!.clientId,
        redirectUri,
        codeChallenge,
        scope,
        expires: now + CODE_TTL_MS,
      });

      updateClientRecord(client!, { approvedAt: now });
      const redirect = new URL(redirectUri);
      log(`[oauth] authorize APPROVED: client=${JSON.stringify(client!.clientName)} (${client!.clientId.slice(0, 8)}…) redirect=${redirect.host}`);
      redirect.searchParams.set('code', code);
      redirect.searchParams.set('iss', resolveOrigin(req));
      if (state) redirect.searchParams.set('state', state);
      res.redirect(302, redirect.toString());
    };

    r.get('/authorize', noStore, handleAuthorize);
    r.post('/authorize', noStore, formParser, handleAuthorize);

    r.post('/token', noStore, formParser, (req, res) => {
      if (!checkRateLimit(failureLimiter, req, res)) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const grantType = typeof body.grant_type === 'string' ? body.grant_type : '';

      const client = authenticateClient(req, res, body);
      if (!client) {
        failureLimiter.record(getCallerKey(req));
        log(`[oauth] token REJECTED (invalid_client) grant_type=${cutLog(grantType)}`);
        res.status(401).json({ error: 'invalid_client' });
        return;
      }

      if (grantType === 'authorization_code') {
        const code = typeof body.code === 'string' ? body.code : '';
        const entry = authCodes.get(code);
        if (!entry || entry.expires < Date.now()) {
          failureLimiter.record(getCallerKey(req));
          log(`[oauth] token REJECTED (invalid_grant: code ${entry ? 'expired' : 'unknown'}) client=${client.clientId.slice(0, 8)}…`);
          res.status(400).json({ error: 'invalid_grant' });
          return;
        }
        authCodes.delete(code);
        const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
        const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
        if (entry.clientId !== client.clientId || entry.redirectUri !== redirectUri) {
          failureLimiter.record(getCallerKey(req));
          log(
            `[oauth] token REJECTED (invalid_grant: ${entry.clientId !== client.clientId ? 'client_id mismatch' : 'redirect_uri mismatch'}) ` +
              `client=${client.clientId.slice(0, 8)}…`
          );
          res.status(400).json({ error: 'invalid_grant' });
          return;
        }
        if (entry.codeChallenge) {
          const computed = createHash('sha256').update(codeVerifier).digest('base64url');
          if (computed !== entry.codeChallenge) {
            failureLimiter.record(getCallerKey(req));
            log(`[oauth] token REJECTED (invalid_grant: PKCE code_verifier mismatch) client=${client.clientId.slice(0, 8)}…`);
            res.status(400).json({ error: 'invalid_grant' });
            return;
          }
        }

        const accessToken = getOrIssueAccessToken();
        const refreshToken = randomBytes(32).toString('hex');
        refreshTokens.set(refreshToken, entry.scope ? { clientId: client.clientId, scope: entry.scope } : { clientId: client.clientId });
        saveTokens();
        updateClientRecord(client, { tokenAt: Date.now() });
        const expiresIn = Math.max(1, Math.floor((accessTokens.get(accessToken)!.expires - Date.now()) / 1000));
        log(`[oauth] token ISSUED (authorization_code) client=${JSON.stringify(client.clientName)} (${client.clientId.slice(0, 8)}…)`);
        res.json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: expiresIn,
          refresh_token: refreshToken,
          ...(entry.scope ? { scope: entry.scope } : {}),
        });
        return;
      }

      if (grantType === 'refresh_token') {
        const refTok = typeof body.refresh_token === 'string' ? body.refresh_token : '';
        const entry = refreshTokens.get(refTok);
        if (!entry || entry.clientId !== client.clientId) {
          failureLimiter.record(getCallerKey(req));
          log(`[oauth] token REJECTED (invalid_grant: unknown or mismatched refresh_token) client=${client.clientId.slice(0, 8)}…`);
          res.status(400).json({ error: 'invalid_grant' });
          return;
        }
        const storedScope = entry.scope || '';
        const askedScope = typeof body.scope === 'string' ? body.scope.trim() : storedScope;
        const held = new Set(storedScope.split(' ').filter(Boolean));
        if (askedScope.split(' ').some((part) => part && !held.has(part))) {
          log(`[oauth] token REJECTED (invalid_scope) client=${client.clientId.slice(0, 8)}…`);
          res.status(400).json({ error: 'invalid_scope' });
          return;
        }
        const accessToken = getOrIssueAccessToken();
        if (askedScope !== storedScope) {
          refreshTokens.set(refTok, askedScope ? { clientId: client.clientId, scope: askedScope } : { clientId: client.clientId });
          saveTokens();
        }
        updateClientRecord(client, { tokenAt: Date.now() });
        const expiresIn = Math.max(1, Math.floor((accessTokens.get(accessToken)!.expires - Date.now()) / 1000));
        log(`[oauth] token ISSUED (refresh_token) client=${JSON.stringify(client.clientName)} (${client.clientId.slice(0, 8)}…)`);
        res.json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: expiresIn,
          refresh_token: refTok,
          ...(askedScope ? { scope: askedScope } : {}),
        });
        return;
      }

      log(`[oauth] token REJECTED (unsupported_grant_type: ${cutLog(grantType)})`);
      res.status(400).json({ error: 'unsupported_grant_type' });
    });

    r.post('/revoke', noStore, formParser, (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const client = authenticateClient(req, res, body);
      if (!client) {
        res.status(401).json({ error: 'invalid_client' });
        return;
      }
      const token = typeof body.token === 'string' ? body.token : '';
      if (!token) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }
      const refresh = refreshTokens.get(token);
      const signsOut = refresh ? refresh.clientId === client.clientId : accessTokens.has(token);
      if (signsOut && dropRefreshTokens((entry) => entry.clientId === client.clientId && (!refresh || entry === refresh))) {
        saveTokens();
      }
      res.status(200).json({});
    });

    return r;
  }

  return {
    dataDir,
    staticClient,
    get passphrase() {
      return currentPassphrase;
    },
    failureLimiter,
    registerLimiter,
    trackedFiles,
    router,
    resolveOrigin,
    verifyBearerToken(token: string): BearerStatus {
      const entry = accessTokens.get(token);
      if (entry) {
        return entry.expires >= Date.now() ? 'valid' : 'retired';
      }
      const hash = tokenHash(token);
      return retiredTokens.includes(hash) ? 'retired' : 'unknown';
    },
    activeSecrets(): string[] {
      return [currentPassphrase, staticClient.clientSecret, ...accessTokens.keys()];
    },
    getOrIssueAccessToken,
    rotateAccessToken,
    rotatePassphrase,
  };
}
