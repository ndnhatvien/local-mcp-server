import express from 'express';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { createMcpServer } from '../server.js';
import { assertHttpAuthSafety, createAuthMiddleware, type AuthenticatedRequest } from '../auth.js';
import { createHttpSecurityMiddleware } from '../http-security.js';
import { createLoopbackConfigRouter } from '../web-config.js';
import { log } from '../logger.js';
import { SERVER_NAME, SERVER_VERSION } from '../version.js';
import type { ToolContext } from '../context.js';
export const DEFAULT_MAX_HTTP_SESSIONS = 100;
export const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;

export interface HttpAppOptions {
  /** Maximum concurrent Streamable HTTP sessions (default 100). */
  maxSessions?: number;
  /** Idle timeout before a Streamable HTTP session is evicted (default 30 min). */
  sessionIdleTtlMs?: number;
  /** Clock override for testing session expiry. */
  now?: () => number;
}

export interface ManagedHttpApp extends express.Express {
  _warnLoopbackOnly?: boolean;
  disposeSessions?: () => void;
  disposeTunnel?: () => void;
}

function isInitializeBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  if (Array.isArray(body)) {
    return body.some((item) => Boolean(item && typeof item === 'object' && (item as { method?: unknown }).method === 'initialize'));
  }
  return (body as { method?: unknown }).method === 'initialize';
}

/**
 * Build the Express app serving Streamable HTTP (/mcp) and legacy SSE (/sse)
 * transports, used by ChatGPT connectors and other remote MCP clients.
 */
export function createHttpApp(ctx: ToolContext, options: HttpAppOptions = {}): ManagedHttpApp {
  const app = express() as ManagedHttpApp;
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_HTTP_SESSIONS;
  const sessionIdleTtlMs = options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
  const now = options.now ?? (() => Date.now());

  // ─── Request Logger ──────────────────────────────────────────
  app.use((req, res, next) => {
    const start = Date.now();
    const origin = req.headers['user-agent'] || req.headers.origin || 'unknown';
    const loggedUrl = req.originalUrl.replace(/([?&]key=)[^&]*/g, '$1***');
    log(`📡 [${new Date().toLocaleTimeString()}] ${req.method} ${loggedUrl} (${origin})`);
    res.on('finish', () => {
      log(`   ↳ [${res.statusCode}] ${Date.now() - start}ms`);
    });
    next();
  });

  // ─── DNS-Rebinding Protection (Host + Origin) & Safe CORS ──
  const { middleware: httpSecurityMiddleware, hostValidator } = createHttpSecurityMiddleware({
    bindHost: ctx.config.host,
    allowedHosts: ctx.config.allowedHosts,
    allowedOrigins: ctx.config.allowedOrigins,
    publicOrigin: ctx.config.publicOrigin,
  });
  app.use(httpSecurityMiddleware);
  app._warnLoopbackOnly = hostValidator.shouldWarnLoopbackOnly;

  // ─── Accept Header Normalization ───────────────────────────
  // StreamableHTTPServerTransport strictly requires both application/json AND text/event-stream
  app.use((req, _res, next) => {
    if (req.method === 'POST') {
      const accept = req.headers['accept'] || '';
      if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
        req.headers['accept'] = 'application/json, text/event-stream';
      }
    }
    next();
  });

  // Large enough for write_file payloads (the default 100kb rejects ordinary files)
  app.use(express.json({ limit: '64mb' }));

  // ─── Root & Health check ───────────────────────────────────
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      server: SERVER_NAME,
      version: SERVER_VERSION,
    });
  });

  // ─── Session storage & idle eviction ───────────────────────
  const streamableSessions = new Map<
    string,
    { transport: StreamableHTTPServerTransport; lastActivity: number }
  >();
  const sseTransports = new Map<string, SSEServerTransport>();

  function sweepIdleSessions(): void {
    const cutoff = now() - sessionIdleTtlMs;
    for (const [sid, entry] of streamableSessions) {
      if (entry.lastActivity < cutoff) {
        streamableSessions.delete(sid);
        void entry.transport.close().catch(() => undefined);
        log(`🧹 [StreamableHTTP] Evicted idle session: ${sid}`);
      }
    }
  }

  const sweepIntervalMs = Math.min(60_000, Math.max(5_000, Math.floor(sessionIdleTtlMs / 2)));
  const sweepTimer = setInterval(sweepIdleSessions, sweepIntervalMs);
  sweepTimer.unref();

  app.disposeSessions = () => {
    clearInterval(sweepTimer);
    app.disposeTunnel?.();
    for (const [sid, entry] of streamableSessions) {
      streamableSessions.delete(sid);
      void entry.transport.close().catch(() => undefined);
    }
    for (const [sid, transport] of sseTransports) {
      sseTransports.delete(sid);
      void transport.close().catch(() => undefined);
    }
  };

  // ─── Streamable HTTP Handler (Handles /mcp, /sse, /) ───────
  async function handleStreamablePost(req: express.Request, res: express.Response) {
    try {
      // If request has query parameter sessionId, it is an SSE message
      const sseSessionId = (req.query.sessionId as string) || (req.headers['mcp-session-id'] as string);
      if (sseSessionId && sseTransports.has(sseSessionId)) {
        await sseTransports.get(sseSessionId)!.handlePostMessage(req, res, req.body);
        return;
      }

      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      if (sessionId) {
        sweepIdleSessions();
        const sessionEntry = streamableSessions.get(sessionId);
        if (sessionEntry) {
          sessionEntry.lastActivity = now();
          await sessionEntry.transport.handleRequest(req, res, req.body);
          return;
        }
        // Client supplied a session ID that is no longer active (expired or server restarted):
        // respond with 404 so the client knows to re-initialize cleanly.
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found or expired' },
          id: req.body?.id ?? null,
        });
        return;
      }

      // No session ID: only an initialize request may open a new Streamable HTTP session.
      if (!isInitializeBody(req.body)) {
        res.status(400).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Bad Request: No valid session ID provided; send an initialize request first',
          },
          id: req.body?.id ?? null,
        });
        return;
      }

      sweepIdleSessions();
      if (streamableSessions.size >= maxSessions) {
        res.status(503).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: `Server busy: maximum active MCP sessions (${maxSessions}) reached`,
          },
          id: req.body?.id ?? null,
        });
        return;
      }

      // New Streamable HTTP session
      let currentTransport: StreamableHTTPServerTransport;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => {
          const id = randomUUID();
          streamableSessions.set(id, { transport: currentTransport, lastActivity: now() });
          log(`🔌 [StreamableHTTP] Session generated & stored: ${id}`);
          return id;
        },
      });
      currentTransport = transport;

      const server = createMcpServer(ctx);
      await server.connect(transport);

      await transport.handleRequest(req, res, req.body);

      // Save session if available
      const finalSessionId = transport.sessionId;
      if (finalSessionId) {
        streamableSessions.set(finalSessionId, { transport, lastActivity: now() });
        log(`🔌 [StreamableHTTP] Session active: ${finalSessionId}`);
      }

      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid) {
          log(`🔌 [StreamableHTTP] Session closed: ${sid}`);
          streamableSessions.delete(sid);
        }
      };
    } catch (err) {
      log('Error handling Streamable POST:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
    }
  }

  // ─── SSE Connect Handler ───────────────────────────────────
  async function handleSseConnect(endpointPath: string, _req: express.Request, res: express.Response) {
    try {
      const transport = new SSEServerTransport(endpointPath, res);
      const server = createMcpServer(ctx);
      await server.connect(transport);
      sseTransports.set(transport.sessionId, transport);
      log(`🔌 [SSE via ${endpointPath}] Session started: ${transport.sessionId}`);

      transport.onclose = () => {
        log(`🔌 [SSE via ${endpointPath}] Session closed: ${transport.sessionId}`);
        sseTransports.delete(transport.sessionId);
      };
    } catch (err) {
      log(`Error starting SSE transport on ${endpointPath}:`, err);
      if (!res.headersSent) res.status(500).send('Internal Server Error');
    }
  }

  // ─── OAuth 2.1 + DCR Endpoints (mounted before auth) ───────
  if (ctx.oauth) {
    app.use(ctx.oauth.router());
  }

  const configUi = createLoopbackConfigRouter(ctx);
  app.disposeTunnel = configUi.dispose;
  app.use(configUi.router);

  // Apply auth middleware (Bearer API key, ?key=, OAuth 2.1, and temporary HTTP tokens)
  app.use(createAuthMiddleware(ctx.config.apiKey, ctx.config.urlApiKey, ctx.oauth, ctx.tempTokens));

  // Self-revoke endpoint for POST-only clients authenticated with a temporary token
  app.post('/temp-token/revoke-self', (req, res) => {
    const authed = req as AuthenticatedRequest;
    if (!authed.tempToken || !authed.rawBearerToken || !ctx.tempTokens) {
      res.status(400).json({ error: 'Not authenticated with a temporary token' });
      return;
    }
    const outcome = ctx.tempTokens.revokeByToken(authed.rawBearerToken);
    if (outcome === 'disabled') {
      res.status(403).json({
        error: 'self_revoke_disabled',
        message: 'Self-revocation is disabled for this shared temporary token.',
      });
      return;
    }
    if (outcome === 'revoked') {
      res.status(200).json({ status: 'revoked', id: authed.tempToken.id });
      return;
    }
    res.status(404).json({ error: 'Temporary token not found or already revoked' });
  });
  // Handle POST to /mcp, /sse, /messages, /
  app.post(['/mcp', '/sse', '/messages', '/'], handleStreamablePost);

  // Handle GET /sse (legacy SSE transport)
  app.get('/sse', (req, res) => handleSseConnect('/messages', req, res));

  // Handle GET /mcp
  app.get('/mcp', async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (sessionId) {
      sweepIdleSessions();
      const sessionEntry = streamableSessions.get(sessionId);
      if (!sessionEntry) {
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found or expired' },
          id: null,
        });
        return;
      }
      sessionEntry.lastActivity = now();
      // This server never pushes unsolicited server-to-client notifications on Streamable HTTP.
      // Returning 405 per MCP spec prevents duplicate-stream 409 Conflict errors when clients reconnect.
      res.setHeader('Allow', 'POST, DELETE');
      res.status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method Not Allowed: no server-initiated SSE stream on /mcp' },
        id: null,
      });
      return;
    }
    // If no session ID on GET and Accept is SSE, start legacy SSE connection
    if (req.headers.accept?.includes('text/event-stream')) {
      await handleSseConnect('/mcp', req, res);
      return;
    }
    // Otherwise return server info (like / does)
    res.json({
      status: 'ok',
      name: SERVER_NAME,
      version: SERVER_VERSION,
      platform: ctx.adapter.kind,
      description: 'MCP Local Filesystem Server',
      endpoints: {
        mcp: '/mcp',
        sse: '/sse',
        health: '/health',
      },
    });
  });

  // Handle GET /: if Accept is text/event-stream -> SSE, else server info
  app.get('/', (req, res) => {
    if (req.headers.accept?.includes('text/event-stream')) {
      return handleSseConnect('/messages', req, res);
    }
    res.json({
      status: 'ok',
      name: SERVER_NAME,
      version: SERVER_VERSION,
      platform: ctx.adapter.kind,
      description: 'MCP Local Filesystem Server',
      endpoints: {
        mcp: '/mcp',
        sse: '/sse',
        health: '/health',
      },
    });
  });

  // Handle DELETE for session termination (or temporary token self-revocation when no session ID)
  app.delete(['/mcp', '/sse'], async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId) {
      const authed = req as AuthenticatedRequest;
      if (authed.tempToken && authed.rawBearerToken && ctx.tempTokens) {
        const outcome = ctx.tempTokens.revokeByToken(authed.rawBearerToken);
        if (outcome === 'disabled') {
          res.status(403).json({
            error: 'self_revoke_disabled',
            message: 'Self-revocation is disabled for this shared temporary token.',
          });
          return;
        }
        if (outcome === 'revoked') {
          res.status(200).json({ status: 'revoked', id: authed.tempToken.id });
          return;
        }
      }
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const sessionEntry = streamableSessions.get(sessionId);
    if (sessionEntry) {
      await sessionEntry.transport.handleRequest(req, res);
      streamableSessions.delete(sessionId);
      if (!res.headersSent) {
        res.status(200).json({ status: 'closed' });
      }
    } else {
      res.status(404).json({ error: 'Session not found' });
    }
  });

  return app;
}

/**
 * Start the HTTP(S) server. Resolves once listening.
 */
export function startHttpServer(ctx: ToolContext, options?: HttpAppOptions): Promise<Server> {
  const { config } = ctx;
  assertHttpAuthSafety({
    ...config,
    apiKey: config.apiKey ?? (ctx.tempTokens?.hasAnyLive() ? '__temp_tokens__' : undefined),
  });

  const app = createHttpApp(ctx, options);
  const tls = Boolean(config.tlsCert && config.tlsKey);
  const server: Server = tls
    ? createHttpsServer({ cert: readFileSync(config.tlsCert!), key: readFileSync(config.tlsKey!) }, app)
    : createHttpServer(app);

  return new Promise((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      app.disposeSessions?.();
      app.disposeTunnel?.();
      log(`\n❌ Failed to start server on port ${config.port}:`, err.message);
      reject(err);
    });
    server.listen(config.port, config.host, () => {
      const port = (server.address() as AddressInfo).port;
      ctx.activeHttpPort = port;
      const scheme = tls ? 'https' : 'http';
      const host = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
      log('┌──────────────────────────────────────────────┐');
      log('│   🗂️  Local Filesystem MCP Server            │');
      log('├──────────────────────────────────────────────┤');
      log(`│  Platform     : ${ctx.adapter.info.kind} (${ctx.adapter.info.label})`);
      log(`│  Port         : ${port}`);
      log(`│  Bind address : ${config.host}`);
      log(`│  Streamable   : ${scheme}://${host}:${port}/mcp`);
      log(`│  SSE Endpoint : ${scheme}://${host}:${port}/sse`);
      log(`│  Health Check : ${scheme}://${host}:${port}/health`);
      const authMode = config.noAuth
        ? 'DISABLED (--no-auth)'
        : [
            ctx.oauth ? 'OAuth 2.1 + DCR' : '',
            config.apiKey ? 'Bearer' : '',
            config.urlApiKey ? '?key=' : '',
          ]
            .filter(Boolean)
            .join(' + ') || 'DISABLED (open)';
      log(`│  Auth         : ${authMode}`);
      if (ctx.oauth) {
        log(`│  OAuth Origin : ${config.publicOrigin ?? `${scheme}://${host}:${port} (dynamic)`}`);
        log(`│  Passphrase   : ${ctx.oauth.passphrase}`);
        log(`│  Static Client: ${ctx.oauth.staticClient.clientId}`);
        log(`│  OAuth Dir    : ${ctx.oauth.dataDir}`);
      }
      if (config.readOnly) {
        log(`│  Mode         : READ-ONLY (--read-only)`);
      }
      log(`│  Shell        : ${config.shellEnabled ? (config.shellMode === 'whitelist' ? 'WHITELIST' : 'ENABLED (full)') : 'DISABLED'}`);
      if (config.allowedHosts?.length) {
        log(`│  Allowed Hosts: ${config.allowedHosts.join(', ')}`);
      }
      if (config.allowedOrigins?.length) {
        log(`│  Origins      : ${config.allowedOrigins.join(', ')}`);
      }
      if (config.toolGroups?.length) {
        log(`│  Tool Groups  : ${config.toolGroups.join(', ')}`);
      }
      if (config.disabledTools?.length) {
        log(`│  Disabled     : ${config.disabledTools.join(', ')}`);
      }
      if (config.auditLogFile) {
        log(`│  Audit Log    : ${config.auditLogFile} (max ${config.auditLogMaxMb ?? 16}MB)`);
      }
      if (ctx.tempTokens?.hasAnyLive()) {
        log(`│  Temp Tokens  : enabled (${ctx.tempTokens.filePath})`);
      }
      if (config.rootsFile) {
        log(`│  Roots File   : ${config.rootsFile} (hot-reload)`);
      }
      log(`│  Allowed Roots:`);
      for (const root of config.allowedRoots) {
        log(`│    • ${root}`);
      }
      if (config.deniedPaths.length) {
        log(`│  Denied Paths:`);
        for (const denied of config.deniedPaths) {
          log(`│    ✗ ${denied}`);
        }
      }
      log('└──────────────────────────────────────────────┘');
      if (app._warnLoopbackOnly) {
        log(
          `⚠️  Listening on ${config.host} without --allowed-hosts / MCP_ALLOWED_HOSTS: only loopback Host headers (localhost, 127.0.0.1, ::1) will be accepted. Set --allowed-hosts when exposing beyond localhost.`
        );
      }
      log(`MCP_HTTP_LISTENING port=${port}`);
      server.once('close', () => {
        app.disposeSessions?.();
        app.disposeTunnel?.();
        ctx.dispose?.();
      });
      resolve(server);
    });
  });
}
