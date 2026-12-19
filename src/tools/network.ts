import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { errorResponse, jsonResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import { runOptions, type ToolContext } from '../context.js';
import { createSecretRedactor } from '../output-shaping.js';

export interface ListeningPort {
  port: number;
  pid: number;
  address: string;
  command?: string;
}

const MAX_REDIRECTS = 5;

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

function unwrapMappedIpv4(ip: string): string {
  const lower = ip.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const rest = lower.slice('::ffff:'.length);
    if (isIP(rest) === 4) return rest;
  }
  return lower;
}

export function isLoopbackIp(ip: string): boolean {
  const norm = unwrapMappedIpv4(ip);
  if (norm === '::1') return true;
  const v4 = parseIpv4(norm);
  return Boolean(v4 && v4[0] === 127);
}

/** True for loopback or RFC1918/ULA private LAN addresses; excludes 0.0.0.0, link-local/metadata (169.254.x.x, fe80::), and public IPs. */
export function isAllowedLocalOrLanIp(ip: string): boolean {
  const norm = unwrapMappedIpv4(ip);
  if (norm === '::1') return true;
  if (norm === '::' || norm === '0.0.0.0') return false;
  if (norm.startsWith('fc') || norm.startsWith('fd')) return true; // IPv6 ULA
  if (norm.startsWith('fe80:')) return false; // IPv6 link-local

  const v4 = parseIpv4(norm);
  if (!v4) return false;
  const [a, b] = v4;
  if (a === 127) return true; // loopback
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  return false;
}

export async function assertSafeLocalFetchUrl(
  rawUrl: string,
  blockedSelfPort?: number
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ToolError('INVALID_ARGUMENT', `Invalid URL: '${rawUrl}'`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolError('ACCESS_DENIED', `Unsupported URL scheme '${parsed.protocol}'; only http: and https: are allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new ToolError('INVALID_ARGUMENT', 'URL userinfo credentials are not permitted in local_fetch.');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;

  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      const resolved = await lookup(hostname, { all: true, verbatim: true });
      addresses = resolved.map((r) => r.address);
    } catch {
      throw new ToolError('NOT_FOUND', `Could not resolve hostname '${hostname}'.`);
    }
  }

  if (!addresses.length) {
    throw new ToolError('NOT_FOUND', `Hostname '${hostname}' resolved to no addresses.`);
  }

  for (const addr of addresses) {
    if (!isAllowedLocalOrLanIp(addr)) {
      throw new ToolError(
        'ACCESS_DENIED',
        `local_fetch blocked '${hostname}' (${addr}): only loopback and private LAN addresses are allowed (public internet and link-local/metadata addresses are blocked).`
      );
    }
    if (blockedSelfPort && blockedSelfPort > 0 && effectivePort === blockedSelfPort && isLoopbackIp(addr)) {
      throw new ToolError(
        'ACCESS_DENIED',
        `local_fetch refuses to target this MCP server's own loopback port (${blockedSelfPort}).`
      );
    }
  }

  return parsed;
}

/** Parse `netstat -ano -p tcp` output on Windows. */
export function parseWindowsNetstat(output: string): ListeningPort[] {
  const results: ListeningPort[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('TCP')) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 5) continue;
    const state = cols[3]?.toUpperCase();
    if (state !== 'LISTENING') continue;
    const localAddr = cols[1]!;
    const pid = Number(cols[4]);
    const lastColon = localAddr.lastIndexOf(':');
    if (lastColon === -1 || !Number.isInteger(pid)) continue;
    const address = localAddr.slice(0, lastColon);
    const port = Number(localAddr.slice(lastColon + 1));
    if (Number.isInteger(port) && port > 0) {
      results.push({ port, pid, address });
    }
  }
  return results;
}

/** Parse `lsof -nP -iTCP -sTCP:LISTEN` output on macOS/Linux/WSL. */
export function parseLsofListen(output: string): ListeningPort[] {
  const results: ListeningPort[] = [];
  const lines = output.split(/\r?\n/).slice(1);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 9) continue;
    const command = cols[0];
    const pid = Number(cols[1]);
    const nameCol = cols.find((c) => c.includes(':') && !c.startsWith('(') && c !== '(LISTEN)') ?? cols[8];
    if (!nameCol || !Number.isInteger(pid)) continue;
    const lastColon = nameCol.lastIndexOf(':');
    if (lastColon === -1) continue;
    const address = nameCol.slice(0, lastColon);
    const port = Number(nameCol.slice(lastColon + 1));
    if (Number.isInteger(port) && port > 0) {
      results.push({ port, pid, address, command });
    }
  }
  return results;
}

/** Parse `ss -tlnp` output on Linux/WSL when `lsof` is absent. */
export function parseSsListen(output: string): ListeningPort[] {
  const results: ListeningPort[] = [];
  const lines = output.split(/\r?\n/).slice(1);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 4) continue;
    const localAddr = cols[3]!;
    const lastColon = localAddr.lastIndexOf(':');
    if (lastColon === -1) continue;
    const address = localAddr.slice(0, lastColon);
    const port = Number(localAddr.slice(lastColon + 1));
    if (!Number.isInteger(port) || port <= 0) continue;
    const rest = cols.slice(5).join(' ');
    const pidMatch = /pid=(\d+)/.exec(rest);
    const cmdMatch = /\(\("([^"]+)"/.exec(rest);
    results.push({
      port,
      pid: pidMatch ? Number(pidMatch[1]) : 0,
      address,
      ...(cmdMatch ? { command: cmdMatch[1] } : {}),
    });
  }
  return results;
}

async function listListeningPorts(ctx: ToolContext): Promise<ListeningPort[]> {
  if (ctx.adapter.kind === 'windows') {
    const netstat = ctx.adapter.findExecutable('netstat') ?? 'netstat.exe';
    const res = await ctx.adapter.run({ file: netstat, args: ['-ano', '-p', 'tcp'] }, runOptions(ctx));
    if (res.exitCode !== 0) {
      throw new ToolError('COMMAND_FAILED', `netstat failed: ${res.stderr || res.stdout}`);
    }
    return parseWindowsNetstat(res.stdout);
  }

  const lsof = ctx.adapter.findExecutable('lsof');
  if (lsof) {
    const res = await ctx.adapter.run({ file: lsof, args: ['-nP', '-iTCP', '-sTCP:LISTEN'] }, runOptions(ctx));
    // lsof exits 1 when no sockets match; treat empty stdout with exit 1 as empty list
    if (res.exitCode !== 0 && res.stdout.trim() === '' && res.stderr.trim() === '') return [];
    if (res.exitCode !== 0 && res.stdout.trim() === '') {
      throw new ToolError('COMMAND_FAILED', `lsof failed: ${res.stderr}`);
    }
    return parseLsofListen(res.stdout);
  }

  const ss = ctx.adapter.findExecutable('ss');
  if (ss) {
    const res = await ctx.adapter.run({ file: ss, args: ['-tlnp'] }, runOptions(ctx));
    if (res.exitCode !== 0) {
      throw new ToolError('COMMAND_FAILED', `ss failed: ${res.stderr || res.stdout}`);
    }
    return parseSsListen(res.stdout);
  }

  throw new ToolError('DEPENDENCY_MISSING', 'Neither lsof nor ss was found on PATH to inspect listening TCP ports.', {
    platform: ctx.adapter.kind,
  });
}

export function registerNetworkTools(server: McpServer, ctx: ToolContext): void {
  // ─── port_status ─────────────────────────────────────────
  server.tool(
    'port_status',
    'List listening TCP ports on this host with PID, bind address, and command name when available. Optionally filter to a single port number.',
    {
      port: z.number().int().min(1).max(65535).optional().describe('Optional TCP port number to filter by'),
    },
    {
      title: 'Port Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ port }) => {
      try {
        const all = await listListeningPorts(ctx);
        const filtered = port ? all.filter((entry) => entry.port === port) : all;
        // Deduplicate by (port, pid, address)
        const seen = new Set<string>();
        const unique = filtered.filter((e) => {
          const k = `${e.port}:${e.pid}:${e.address}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
        unique.sort((a, b) => a.port - b.port || a.pid - b.pid);
        return jsonResponse({ count: unique.length, ports: unique });
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );

  // ─── kill_port ───────────────────────────────────────────
  server.tool(
    'kill_port',
    'Terminate the process(es) listening on a local TCP port. Refuses to terminate this MCP server itself or its own HTTP port.',
    {
      port: z.number().int().min(1).max(65535).describe('TCP port number whose listening process should be stopped'),
      force: z.boolean().optional().default(false).describe('Force kill (SIGKILL / taskkill /F) instead of graceful terminate'),
    },
    {
      title: 'Kill Process on Port',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ port, force }) => {
      try {
        if (ctx.config.readOnly) {
          throw new ToolError('DISABLED', 'kill_port is disabled in read-only mode.');
        }
        const ownPort = ctx.activeHttpPort ?? (ctx.config.transport === 'http' ? ctx.config.port : undefined);
        if (ownPort && ownPort === port) {
          throw new ToolError('ACCESS_DENIED', `Refusing to kill port ${port} because this MCP server is listening on it.`);
        }

        const matches = (await listListeningPorts(ctx)).filter((p) => p.port === port && p.pid > 0);
        const pids = [...new Set(matches.map((m) => m.pid))];
        if (!pids.length) {
          return jsonResponse({ port, killed: [], message: `No listening process found on port ${port}.` });
        }
        if (pids.includes(process.pid)) {
          throw new ToolError('ACCESS_DENIED', `Refusing to terminate the MCP server process itself (PID ${process.pid}).`);
        }

        const killed: number[] = [];
        const errors: Array<{ pid: number; error: string }> = [];

        for (const pid of pids) {
          try {
            if (ctx.adapter.kind === 'windows' && force) {
              const taskkill = ctx.adapter.findExecutable('taskkill') ?? 'taskkill.exe';
              const res = await ctx.adapter.run({ file: taskkill, args: ['/PID', String(pid), '/T', '/F'] }, runOptions(ctx));
              if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || `taskkill exited ${res.exitCode}`);
            } else {
              process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
            }
            killed.push(pid);
          } catch (killErr) {
            errors.push({ pid, error: killErr instanceof Error ? killErr.message : String(killErr) });
          }
        }

        return jsonResponse({ port, force, killed, ...(errors.length ? { errors } : {}) });
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );

  // ─── local_fetch ─────────────────────────────────────────
  server.tool(
    'local_fetch',
    'Send an HTTP(S) request to a local dev server or private LAN service. SSRF-guarded: blocks public internet hosts, cloud metadata/link-local IPs, and this MCP server own port, re-checking every redirect hop.',
    {
      url: z.string().describe('Target http:// or https:// URL on localhost or private LAN'),
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).optional().default('GET').describe('HTTP method'),
      headers: z.record(z.string(), z.string()).optional().describe('Optional request headers'),
      body: z.string().optional().describe('Optional request body (for POST/PUT/PATCH/DELETE)'),
      timeout_ms: z.number().int().min(1000).max(30000).optional().default(10000).describe('Request timeout in ms (default 10000)'),
      max_bytes: z.number().int().min(1024).max(524288).optional().default(131072).describe('Maximum response body bytes to read (default 131072)'),
    },
    {
      title: 'Local / LAN HTTP Fetch',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async ({ url, method, headers, body, timeout_ms, max_bytes }) => {
      try {
        const ownPort = ctx.activeHttpPort ?? (ctx.config.transport === 'http' ? ctx.config.port : undefined);
        let currentUrl = await assertSafeLocalFetchUrl(url, ownPort);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout_ms);

        let response: Response;
        let currentMethod = method;
        let currentBody = body;
        let hops = 0;

        try {
          while (true) {
            response = await fetch(currentUrl.toString(), {
              method: currentMethod,
              headers,
              body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
              redirect: 'manual',
              signal: controller.signal,
            });

            if (response.status >= 300 && response.status < 400) {
              const loc = response.headers.get('location');
              if (!loc) break;
              if (++hops > MAX_REDIRECTS) {
                throw new ToolError('INVALID_ARGUMENT', `Too many redirects (max ${MAX_REDIRECTS}).`);
              }
              await response.body?.cancel().catch(() => undefined);
              const nextRaw = new URL(loc, currentUrl).toString();
              currentUrl = await assertSafeLocalFetchUrl(nextRaw, ownPort);
              if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
                currentMethod = 'GET';
                currentBody = undefined;
              }
              continue;
            }
            break;
          }

          // Bounded stream read so oversized responses cannot OOM the process
          let text = '';
          let truncated = false;
          if (response.body) {
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                const remaining = max_bytes - total;
                if (value.byteLength > remaining) {
                  chunks.push(value.subarray(0, remaining));
                  total += remaining;
                  truncated = true;
                  await reader.cancel().catch(() => undefined);
                  break;
                }
                chunks.push(value);
                total += value.byteLength;
              }
            }
            text = Buffer.concat(chunks).toString('utf-8');
          }

          const redactor =
            ctx.redactor ??
            createSecretRedactor({
              enabled: ctx.config.redactSecrets ?? true,
              explicitSecrets: [ctx.config.apiKey, ctx.config.urlApiKey],
            });

          const responseHeaders: Record<string, string> = {};
          response.headers.forEach((v, k) => {
            if (k.toLowerCase() === 'set-cookie' || k.toLowerCase() === 'authorization') {
              responseHeaders[k] = '[REDACTED]';
            } else {
              responseHeaders[k] = redactor.redact(v);
            }
          });

          return jsonResponse({
            url: currentUrl.toString(),
            status: response.status,
            statusText: response.statusText,
            headers: responseHeaders,
            truncated,
            body: redactor.redact(text),
          });
        } finally {
          clearTimeout(timer);
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          return errorResponse(new ToolError('COMMAND_FAILED', `local_fetch timed out after ${timeout_ms}ms`, { timedOut: true }), ctx.redactor);
        }
        return errorResponse(err, ctx.redactor);
      }
    }
  );
}
