# OAuth 2.1 & Dynamic Client Registration Design (Phase 2)

**Date:** 2026-12-09  
**Target:** `local-mcp-server`  
**Scope:** Add an opt-in OAuth 2.1 Authorization Server with RFC 7591 Dynamic Client Registration (DCR), PKCE `S256`, passphrase consent screen, failure-only rate limiting, and sandbox/redactor isolation on the HTTP transport.

---

## 1. Architecture & Components

| Module | Responsibility |
|---|---|
| `src/oauth-callbacks.ts` | Built-in AI provider redirect allowlist (Claude, ChatGPT, Grok, Gemini, Notion, ClickUp) + custom exact/prefix/HTTPS validation |
| `src/rate-limit.ts` | Failure-only IP/caller rate limiter (for `/authorize`, `/token`, `/mcp` unknown tokens) + `/register` cap |
| `src/oauth.ts` | Persistent OAuth 2.1 state store (`passphrase.txt`, `tokens.json`, `retired-tokens.json`, `oauth-client.json`, `oauth-dcr-clients.json`) and Express handlers (`/.well-known/*`, `/register`, `/authorize`, `/token`, `/revoke`) |
| `src/auth.ts` | Extended auth middleware supporting OAuth Bearer tokens + RFC 6750 `WWW-Authenticate` challenges alongside existing `apiKey`/`urlApiKey` |
| `src/transports/http.ts` | Mounts OAuth discovery/AS routes, rate limiting, and `urlencoded` body parser on OAuth endpoints |

---

## 2. Configuration & CLI Surface

New fields on `ServerConfig` (`src/config.ts`):

- `oauthEnabled: boolean` (default `false`; `--oauth` / `MCP_OAUTH=true`)
- `publicOrigin?: string` (`--public-origin <url>` / `MCP_PUBLIC_ORIGIN` / `PUBLIC_ORIGIN`)
- `oauthDataDir?: string` (`--oauth-data-dir <dir>` / `MCP_OAUTH_DATA_DIR`, default `<homeDir>/.local-mcp-server/oauth`)
- `oauthPassphrase?: string` (`--oauth-passphrase <secret>` / `MCP_OAUTH_PASSPHRASE`; optional override, otherwise auto-generated 10-char ~49.5-bit passphrase stored `0600`)
- `oauthCallbacks: string[]` (`--oauth-callback <rule>` repeatable / `MCP_OAUTH_CALLBACKS`; entries like `exact:https://...` or `prefix:https://...` or bare `https://...`)
- `oauthRotateToken?: boolean` (`--oauth-rotate-token`; rotates access token on startup)
- `oauthRotatePassphrase?: boolean` (`--oauth-rotate-passphrase`; rotates passphrase on startup)

---

## 3. Security & Isolation Guarantees

1. **PKCE S256 & Passphrase Consent:** `/authorize` requires `code_challenge_method=S256`, `code_challenge`, an allowlisted `redirect_uri`, and a timing-safe passphrase match on `POST /authorize`.
2. **Prototype-pollution & Input Hardening:** `/register` validates JSON object bodies, enforces non-empty HTTPS callbacks (no `#`, no userinfo, no IP literals for custom callbacks), caps client registrations (`maxClients = 500`), and looks up clients with `Object.hasOwn`.
3. **Token Lifecycle:** Access tokens (1-year TTL, shared or refreshed) and per-client refresh tokens persist atomically (`writeFileAtomic`) with `0600` permissions. Token rotation records SHA-256 hashes in `retired-tokens.json` so stale connectors get `401 invalid_token` without triggering rate-limit lockouts.
4. **Sandbox & Redactor Integration:** `oauthDataDir` is added to `Sandbox.deniedPaths` (cannot be bypassed by `--allow`) and active OAuth passphrase, access tokens, and static client secrets are registered in `SecretRedactor`.
5. **Backward Compatibility:** When `oauthEnabled` is `false` (default), HTTP auth (`--api-key`, `--url-api-key`, `--no-auth`) behaves identically to Phase 1.
