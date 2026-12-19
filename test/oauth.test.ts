import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig, parseCliArgs } from '../src/config.js';
import { createToolContext } from '../src/context.js';
import { compileCustomCallbacks, matchOAuthCallback, parseCustomCallback } from '../src/oauth-callbacks.js';
import { createPlatformAdapter } from '../src/platform/index.js';
import { createRateLimiter, getCallerKey } from '../src/rate-limit.js';
import { createHttpApp } from '../src/transports/http.js';
import { connect, fakeAdapter } from './helpers.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-oauth-test-')));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function pkcePair(verifier = 'verifier-secret-at-least-43-characters-long-1234567890') {
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

describe('oauth callback allowlist', () => {
  it('matches built-in provider callbacks and rejects lookalikes or unsafe URLs', () => {
    expect(matchOAuthCallback('https://claude.ai/api/mcp/auth_callback')?.builtIn).toBe(true);
    expect(matchOAuthCallback('https://chatgpt.com/connector_platform_oauth_redirect')?.entry.name).toBe('ChatGPT');
    expect(matchOAuthCallback('https://chatgpt.com/connector/oauth/session-1')?.entry.name).toBe('ChatGPT');
    expect(matchOAuthCallback('https://grok.com/connectors-oauth-exchange-code/abc')?.entry.name).toBe('Grok');
    expect(matchOAuthCallback('https://search.clickup-prod.com/connect/mcp')?.entry.name).toBe('ClickUp');
    expect(matchOAuthCallback('https://app.notion.so/cb')?.entry.name).toBe('Notion');
    expect(matchOAuthCallback('https://oauth-redirect.googleusercontent.com/r/123')?.entry.name).toBe('Gemini');

    // Reject path climbing out of prefix, userinfo, hash, http, lookalike host
    expect(matchOAuthCallback('https://chatgpt.com/connector/oauth/../evil')).toBeNull();
    expect(matchOAuthCallback('http://claude.ai/api/mcp/auth_callback')).toBeNull();
    expect(matchOAuthCallback('https://user:pass@claude.ai/api/mcp/auth_callback')).toBeNull();
    expect(matchOAuthCallback('https://claude.ai/api/mcp/auth_callback#frag')).toBeNull();
    expect(matchOAuthCallback('https://evil-notion.so/cb')).toBeNull();
  });

  it('validates and compiles custom exact and prefix callbacks', () => {
    const custom = compileCustomCallbacks([
      'exact:https://ai.example.com/oauth/cb',
      'prefix:https://tenant.example.org/mcp/',
    ]);
    expect(matchOAuthCallback('https://ai.example.com/oauth/cb', custom)?.builtIn).toBe(false);
    expect(matchOAuthCallback('https://tenant.example.org/mcp/user1', custom)?.builtIn).toBe(false);
    expect(matchOAuthCallback('https://tenant.example.org/other', custom)).toBeNull();

    expect(parseCustomCallback('http://example.com/cb').reason).toMatch(/https/);
    expect(parseCustomCallback('https://127.0.0.1/cb').reason).toMatch(/IP/);
    expect(parseCustomCallback('prefix:https://example.com/no-trailing').reason).toMatch(/ending with \//);
  });
});

describe('rate limiter', () => {
  it('blocks callers after repeated failures and releases after expiry', () => {
    let now = 1000;
    const limiter = createRateLimiter({
      rule: { enabled: true, max: 3, windowMs: 10_000, blockMs: 60_000 },
      now: () => now,
    });
    expect(limiter.record('1.2.3.4')).toBe(false);
    expect(limiter.record('1.2.3.4')).toBe(false);
    expect(limiter.record('1.2.3.4')).toBe(true);
    expect(limiter.retryAfterSeconds('1.2.3.4')).toBe(60);

    now += 61_000;
    expect(limiter.retryAfterSeconds('1.2.3.4')).toBe(0);
  });

  it('reads forwarded IP only when peer is loopback', () => {
    expect(
      getCallerKey({
        socket: { remoteAddress: '127.0.0.1' } as any,
        headers: { 'cf-connecting-ip': '203.0.113.5' },
      })
    ).toBe('203.0.113.5');
    expect(
      getCallerKey({
        socket: { remoteAddress: '198.51.100.9' } as any,
        headers: { 'cf-connecting-ip': '203.0.113.5' },
      })
    ).toBe('198.51.100.9');
  });
});

describe('OAuth 2.1 DCR end-to-end', () => {
  async function startOAuthServer(extraConfig: Record<string, unknown> = {}) {
    const oauthDataDir = join(root, `oauth-${Math.random().toString(36).slice(2, 8)}`);
    const ctx = createToolContext({
      adapter: createPlatformAdapter(),
      config: {
        transport: 'http',
        port: 0,
        host: '127.0.0.1',
        allowedRoots: [root],
        oauthEnabled: true,
        oauthDataDir,
        oauthCallbacks: ['https://custom.example.com/cb'],
        ...extraConfig,
      },
    });
    const app = createHttpApp(ctx);
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    return { ctx, server, baseUrl, oauthDataDir };
  }

  it('completes discovery, DCR registration, PKCE authorize, token, MCP tool call, refresh, and revoke', async () => {
    const { ctx, server, baseUrl } = await startOAuthServer({ publicOrigin: 'https://my-box.ts.net' });
    try {
      // 1. Metadata endpoints advertise configured publicOrigin
      const prm = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`)).json();
      expect(prm).toEqual({
        resource: 'https://my-box.ts.net/mcp',
        authorization_servers: ['https://my-box.ts.net'],
      });
      const asMeta = await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json();
      expect(asMeta.registration_endpoint).toBe('https://my-box.ts.net/register');
      expect(asMeta.code_challenge_methods_supported).toEqual(['S256']);

      // 2. Missing bearer on /mcp returns 401 + WWW-Authenticate without triggering rate-limit block
      for (let i = 0; i < 6; i++) {
        const probe = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(probe.status).toBe(401);
        expect(probe.headers.get('www-authenticate')).toContain('resource_metadata="https://my-box.ts.net/.well-known/oauth-protected-resource/mcp"');
      }

      // 3. DCR rejects bad payloads / disallowed callbacks, accepts valid callback
      const badBody = await fetch(`${baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '[]',
      });
      expect(badBody.status).toBe(400);

      const badCb = await fetch(`${baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://evil.example.net/steal'] }),
      });
      expect(badCb.status).toBe(400);
      expect((await badCb.json()).error).toBe('invalid_redirect_uri');

      const regRes = await fetch(`${baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: '<script>alert(1)</script>Claude',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          token_endpoint_auth_method: 'none',
        }),
      });
      expect(regRes.status).toBe(201);
      const clientMeta = await regRes.json();
      expect(clientMeta.client_id).toMatch(/^[0-9a-f]{32}$/);

      // 4. GET /authorize escapes client_name & POST /authorize validates passphrase
      const { verifier, challenge } = pkcePair();
      const authParams = new URLSearchParams({
        client_id: clientMeta.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'xyz-state',
        scope: 'mcp:tools',
      });
      const consentHtml = await (await fetch(`${baseUrl}/authorize?${authParams}`)).text();
      expect(consentHtml).toContain('&lt;script&gt;');
      expect(consentHtml).not.toContain('<script>alert(1)</script>');

      const wrongPass = await fetch(`${baseUrl}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...Object.fromEntries(authParams), passphrase: 'wrong-passphrase' }),
      });
      expect(wrongPass.status).toBe(401);

      const approve = await fetch(`${baseUrl}/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...Object.fromEntries(authParams), passphrase: ctx.oauth!.passphrase }),
      });
      expect(approve.status).toBe(302);
      const loc = new URL(approve.headers.get('location')!);
      expect(loc.origin + loc.pathname).toBe('https://claude.ai/api/mcp/auth_callback');
      expect(loc.searchParams.get('state')).toBe('xyz-state');
      expect(loc.searchParams.get('iss')).toBe('https://my-box.ts.net');
      const authCode = loc.searchParams.get('code')!;
      expect(authCode).toBeTruthy();

      // 5. Exchange code for token (rejects wrong verifier, succeeds on right verifier)
      const badVerify = await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientMeta.client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code: authCode,
          code_verifier: 'wrong-verifier',
        }),
      });
      expect(badVerify.status).toBe(400);

      // Re-issue auth code because failed exchange consumed the one-time code
      const approve2 = await fetch(`${baseUrl}/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...Object.fromEntries(authParams), passphrase: ctx.oauth!.passphrase }),
      });
      const code2 = new URL(approve2.headers.get('location')!).searchParams.get('code')!;

      const tokRes = await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientMeta.client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code: code2,
          code_verifier: verifier,
        }),
      });
      expect(tokRes.status).toBe(200);
      const tokens = await tokRes.json();
      expect(tokens.token_type).toBe('Bearer');
      expect(tokens.access_token).toBeTruthy();
      expect(tokens.refresh_token).toBeTruthy();

      // 6. Connect real MCP client with OAuth Bearer token
      const client = new Client({ name: 'oauth-e2e', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
        })
      );
      const infoRes = (await client.callTool({ name: 'get_platform_info', arguments: {} })) as any;
      expect(JSON.parse(infoRes.content[0].text).server.name).toBe('local-filesystem');
      await client.close();

      // 7. Refresh token & non-widening scope check
      const badScope = await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientMeta.client_id,
          refresh_token: tokens.refresh_token,
          scope: 'mcp:tools admin:all',
        }),
      });
      expect(badScope.status).toBe(400);

      const refreshed = await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientMeta.client_id,
          refresh_token: tokens.refresh_token,
        }),
      });
      expect(refreshed.status).toBe(200);

      // 8. Token rotation retires old token without triggering rate-limit block
      const oldToken = tokens.access_token;
      const newToken = ctx.oauth!.rotateAccessToken(false);
      expect(newToken).not.toBe(oldToken);
      for (let i = 0; i < 6; i++) {
        const retiredRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${oldToken}` },
          body: '{}',
        });
        expect(retiredRes.status).toBe(401);
        expect(retiredRes.headers.get('www-authenticate')).toContain('error="invalid_token"');
      }

      // 9. Prototype pollution attempt on /token does not crash
      const protoRes = await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: 'constructor', refresh_token: 'x' }),
      });
      expect(protoRes.status).toBe(401);

      // 10. Revoke ends refresh grant
      const revokeRes = await fetch(`${baseUrl}/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientMeta.client_id, token: tokens.refresh_token }),
      });
      expect(revokeRes.status).toBe(200);
      const afterRevoke = await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientMeta.client_id,
          refresh_token: tokens.refresh_token,
        }),
      });
      expect(afterRevoke.status).toBe(400);
    } finally {
      server.close();
    }
  });

  it('isolates oauthDataDir inside Sandbox even if --no-secret-denylist is passed and redacts active OAuth secrets', async () => {
    const { ctx, server } = await startOAuthServer({
      secretDenylistEnabled: false,
      oauthPassphrase: 'my-oauth-passphrase-99',
    });
    try {
      if (process.platform !== 'win32') {
        expect(statSync(join(ctx.oauth!.dataDir, 'oauth-client.json')).mode & 0o777).toBe(0o600);
      }

      const token = ctx.oauth!.getOrIssueAccessToken();
      const conn = await connect(ctx);
      try {
        const readPass = await conn.call('read_file', { path: join(ctx.oauth!.dataDir, 'oauth-client.json') });
        expect(readPass.isError).toBe(true);
        expect(readPass.structuredContent.error.code).toBe('ACCESS_DENIED');

        expect(ctx.redactor!.redact(`pass=${ctx.oauth!.passphrase} tok=${token}`)).toBe(
          'pass=[REDACTED] tok=[REDACTED]'
        );
      } finally {
        await conn.close();
      }
    } finally {
      server.close();
    }
  });

  it('supports Gemini client_secret_post DCR (RFC 7591 expiry metadata, cross-origin discovery, confidential PKCE-optional authorize)', async () => {
    const { ctx, server, baseUrl } = await startOAuthServer({ publicOrigin: 'https://mcp.example.store' });
    const googleRedirects = [
      'https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-test1',
      'https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-test1',
      'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test1',
      'https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-test1',
      'https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-test1',
      'https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-test1',
    ];
    try {
      // Cross-origin OAuth metadata discovery from Gemini web succeeds
      const metaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
        headers: { Origin: 'https://gemini.google.com' },
      });
      expect(metaRes.status).toBe(200);
      expect(metaRes.headers.get('access-control-allow-origin')).toBe('*');

      // Untrusted Origin on /mcp itself is still rejected
      const mcpOriginBlocked = await fetch(`${baseUrl}/mcp`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(mcpOriginBlocked.status).toBe(403);

      // Google DCR with client_secret_post returns RFC 7591 required expiry + issued_at fields
      const regRes = await fetch(`${baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: 'https://gemini.google.com' },
        body: JSON.stringify({
          client_name: 'Google',
          redirect_uris: googleRedirects,
          token_endpoint_auth_method: 'client_secret_post',
        }),
      });
      expect(regRes.status).toBe(201);
      const client = await regRes.json();
      expect(typeof client.client_id).toBe('string');
      expect(typeof client.client_secret).toBe('string');
      expect(client.client_secret_expires_at).toBe(0);
      expect(typeof client.client_id_issued_at).toBe('number');

      // Confidential client may omit PKCE on /authorize (and cross-origin Referer / Origin: null do not 403)
      const authParams = new URLSearchParams({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: googleRedirects[2],
        state: 'google-state-123',
      });
      const getAuth = await fetch(`${baseUrl}/authorize?${authParams}`, {
        headers: { Referer: 'https://myaccount.google.com/' },
      });
      expect(getAuth.status).toBe(200);
      expect(await getAuth.text()).toContain('An app called "Google"');

      const postAuth = await fetch(`${baseUrl}/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', Origin: 'null' },
        body: new URLSearchParams({ ...Object.fromEntries(authParams), passphrase: ctx.oauth!.passphrase }),
      });
      expect(postAuth.status).toBe(302);
      const callbackUrl = new URL(postAuth.headers.get('location')!);
      expect(callbackUrl.origin + callbackUrl.pathname).toBe(googleRedirects[2]);
      expect(callbackUrl.searchParams.get('state')).toBe('google-state-123');
      const code = callbackUrl.searchParams.get('code')!;

      // Exchange code via client_secret_post (no code_verifier needed when PKCE was not sent by confidential client)
      const tokRes = await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: client.client_id,
          client_secret: client.client_secret,
          redirect_uri: googleRedirects[2],
          code,
        }),
      });
      expect(tokRes.status).toBe(200);
      const tokens = await tokRes.json();
      expect(tokens.access_token).toBeTruthy();
      expect(tokens.refresh_token).toBeTruthy();

      // Public client (token_endpoint_auth_method: 'none') STILL strictly requires PKCE S256
      const pubReg = await (
        await fetch(`${baseUrl}/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: 'PublicApp',
            redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
            token_endpoint_auth_method: 'none',
          }),
        })
      ).json();
      expect(pubReg.client_secret).toBeUndefined();
      expect(pubReg.client_secret_expires_at).toBeUndefined();

      const pubNoPkce = await fetch(
        `${baseUrl}/authorize?${new URLSearchParams({
          client_id: pubReg.client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        })}`
      );
      expect(pubNoPkce.status).toBe(400);
    } finally {
      server.close();
    }
  });
});

describe('OAuth CLI and env config', () => {
  it('parses OAuth flags and validates publicOrigin', () => {
    const linux = fakeAdapter('linux');
    const cfg = loadConfig(
      parseCliArgs([
        '--oauth',
        '--public-origin',
        'https://mcp.example.com/',
        '--oauth-data-dir',
        '/var/lib/mcp-oauth',
        '--oauth-passphrase',
        'secret1234',
        '--oauth-callback',
        'prefix:https://app.example.com/cb/',
        '--oauth-rotate-token',
        '--oauth-rotate-passphrase',
      ]),
      {},
      linux
    );
    expect(cfg).toMatchObject({
      oauthEnabled: true,
      publicOrigin: 'https://mcp.example.com',
      oauthDataDir: '/var/lib/mcp-oauth',
      oauthPassphrase: 'secret1234',
      oauthCallbacks: ['prefix:https://app.example.com/cb/'],
      oauthRotateToken: true,
      oauthRotatePassphrase: true,
    });

    expect(() => loadConfig(parseCliArgs(['--oauth', '--public-origin', 'ftp://bad.example.com']), {}, linux)).toThrow(
      /Invalid public origin/
    );
  });
});
