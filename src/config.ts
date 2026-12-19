import { parseArgs } from 'node:util';
import type { PlatformAdapter } from './platform/types.js';
import { splitPatternList } from './sensitive.js';
import { assertOriginPatternShape } from './http-security.js';
import { assertUsableApiKey } from './auth.js';

export type TransportKind = 'stdio' | 'http';
export type ShellMode = 'full' | 'whitelist';

export const TOOL_GROUPS = [
  'platform',
  'directory',
  'file-read',
  'file-write',
  'file-ops',
  'search',
  'permissions',
  'archive',
  'system',
  'shell',
  'process',
  'git',
  'network',
  'sqlite',
] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

export interface ServerConfig {
  transport: TransportKind;
  /** HTTP only */
  port: number;
  /** HTTP only; defaults to loopback. Use 0.0.0.0 / :: to listen on all interfaces. */
  host: string;
  /** HTTP only; additional allowed Host headers beyond loopback (DNS-rebinding protection). */
  allowedHosts?: string[];
  /** HTTP only; additional allowed browser Origin/Referer patterns beyond loopback. */
  allowedOrigins?: string[];
  /** HTTP only; Bearer token. undefined = auth disabled */
  apiKey?: string;
  /** HTTP only; key accepted as `?key=` query param (MCP_URL_API_KEY). undefined = not accepted */
  urlApiKey?: string;
  /** HTTP only; explicitly disable all auth (for testing/development) */
  noAuth?: boolean;
  /** HTTP only; serve HTTPS directly when both are set */
  tlsCert?: string;
  tlsKey?: string;
  allowedRoots: string[];
  /** Explicit CLI/env roots before home-dir fallback (used when merging --roots-file). */
  explicitAllowedRoots?: string[];
  /** JSON file watched for hot-reloading allowedRoots and deniedPaths without restart. */
  rootsFile?: string;
  /** Paths that are explicitly denied/blocked even if within allowed roots */
  deniedPaths: string[];
  /** Optional allowlist of tool groups to register (undefined = all groups). */
  toolGroups?: ToolGroup[];
  /** Optional list of individual tool names or wildcard patterns (e.g. `write_*`) to omit from registration. */
  disabledTools?: string[];
  /** Run in read-only mode: expose only read-only inspection tools, disable writes and shell execution. */
  readOnly?: boolean;
  /** Enable built-in sensitive-file denylist (default: true). */
  secretDenylistEnabled?: boolean;
  /** Patterns unblocked from the built-in secret denylist (--allow). */
  allowedSensitivePatterns?: string[];
  shellEnabled: boolean;
  /** 'full' runs commands in a shell; 'whitelist' runs allowlisted binaries via execFile without a shell. */
  shellMode?: ShellMode;
  /** Additional shell allowlist entries (`bin` or `bin:sub1|sub2`). */
  shellAllowEntries?: string[];
  /** Path to a JSON file defining additional shell allowlist entries. */
  shellAllowFile?: string;
  /** Shape long command outputs (strip ANSI, collapse repeats, head+tail with spill file). */
  shapeOutput?: boolean;
  /** Redact known secrets and tokens from command outputs, sensitive env vars, and errors. */
  redactSecrets?: boolean;
  /** Directory where full raw outputs of shaped commands are saved for read_file inspection. */
  spillDir?: string;
  /** Optional JSONL file path for privacy-preserving tool-call audit logs (never logs arguments). */
  auditLogFile?: string;
  /** Maximum size in MB of the audit log before rotating to `.1` (default 16). */
  auditLogMaxMb?: number;
  /** File storing SHA-256 hashes of short-lived temporary HTTP tokens (default ~/.local-mcp-server/temp-tokens.json). */
  tempTokensFile?: string;
  /** HTTP only; enable OAuth 2.1 + RFC 7591 Dynamic Client Registration (MCP_OAUTH=true). */
  oauthEnabled?: boolean;
  /** HTTP only; external HTTPS origin advertised in OAuth metadata (MCP_PUBLIC_ORIGIN / PUBLIC_ORIGIN). */
  publicOrigin?: string;
  /** Directory storing OAuth state files (passphrase, tokens, DCR clients). */
  oauthDataDir?: string;
  /** Optional explicit passphrase for /authorize consent page (auto-generated if omitted). */
  oauthPassphrase?: string;
  /** Additional allowed OAuth redirect callback rules (`exact:https://...` or `prefix:https://...`). */
  oauthCallbacks?: string[];
  /** Rotate OAuth access token on server startup. */
  oauthRotateToken?: boolean;
  /** Rotate OAuth consent passphrase on server startup. */
  oauthRotatePassphrase?: boolean;
  commandTimeout: number;
  maxOutput: number;
}

export const DEFAULT_PORT = 8123;
export const DEFAULT_COMMAND_TIMEOUT = 30_000;
export const DEFAULT_MAX_OUTPUT = 1024 * 1024;

export const HELP_TEXT = `local-mcp-server — local filesystem / shell / system MCP server

Usage:
  local-mcp-server [options] [allowed-root ...]
  local-mcp-server temp-token <mint|list|extend|revoke> [options]

Transport:
  --transport <stdio|http>   Transport to serve (env MCP_TRANSPORT, default: http)
  --stdio                    Shorthand for --transport stdio (Claude Desktop, Cursor, Gemini CLI...)
  --http                     Shorthand for --transport http (ChatGPT connectors, remote clients)

HTTP options:
  --port <n>                 Port (env PORT or MCP_PORT, default ${DEFAULT_PORT}; 0 = random)
  --host <addr>              Bind address (env MCP_HOST, default: 127.0.0.1)
  --allowed-hosts <h1,h2>    Extra Host headers allowed beyond loopback (repeatable, env MCP_ALLOWED_HOSTS)
  --allowed-origins <o1,o2>  Extra browser Origin patterns allowed beyond loopback (repeatable, env MCP_ALLOWED_ORIGINS)
  --api-key <token>          Require "Authorization: Bearer <token>" (env MCP_API_KEY)
                             MCP_URL_API_KEY additionally accepts "?key=<token>" in the URL (for Gemini web)
  --no-auth                  Disable all authentication (env MCP_NO_AUTH=true, for testing only)
  --tls-cert <file>          Serve HTTPS with this PEM certificate (env MCP_TLS_CERT)
  --tls-key <file>           PEM private key for --tls-cert (env MCP_TLS_KEY)
  --oauth                    Enable OAuth 2.1 + DCR auth server for web connectors (env MCP_OAUTH=true)
  --public-origin <url>      Public HTTPS origin for OAuth metadata (env MCP_PUBLIC_ORIGIN / PUBLIC_ORIGIN)
  --oauth-data-dir <dir>     OAuth state directory (env MCP_OAUTH_DATA_DIR, default ~/.local-mcp-server/oauth)
  --oauth-passphrase <str>   Explicit OAuth /authorize passphrase (env MCP_OAUTH_PASSPHRASE)
  --oauth-callback <rule>    Allow extra OAuth callback (repeatable, env MCP_OAUTH_CALLBACKS)
  --oauth-rotate-token       Rotate persisted OAuth access token on start
  --oauth-rotate-passphrase  Rotate persisted OAuth passphrase on start
  --temp-tokens-file <file>  Temporary HTTP tokens file (env MCP_TEMP_TOKENS_FILE, default ~/.local-mcp-server/temp-tokens.json)

Sandbox & limits:
  --allowed-roots <a,b>      Comma/semicolon separated allowed roots (env MCP_ALLOWED_ROOTS, default: home dir)
  --root <dir>               Add an allowed root (repeatable). Positional args are roots too.
  --roots-file <file>        JSON file with { allowedRoots, deniedPaths }, hot-reloaded on change (env MCP_ROOTS_FILE)
  --deny <dir>               Explicitly deny/block a path (repeatable, env MCP_DENY_PATHS)
  --tool-groups <g1,g2>      Only register selected tool groups (env MCP_TOOL_GROUPS)
                             Valid: ${TOOL_GROUPS.join(', ')}
  --disable-tools <t1,t2>    Omit specific tools by name or wildcard (e.g. write_*, repeatable, env MCP_DISABLE_TOOLS)
  --read-only                Read-only mode: omit write/delete/shell/process tools and block writes (env MCP_READ_ONLY=true)
  --allow <pattern>          Unblock a built-in sensitive pattern (repeatable, env MCP_ALLOW_SENSITIVE)
  --no-secret-denylist       Disable built-in sensitive-file denylist (env MCP_SECRET_DENYLIST=false)
  --enable-shell             Enable run_command (env MCP_ENABLE_SHELL=true, default)
  --disable-shell            Disable run_command (env MCP_ENABLE_SHELL=false)
  --shell-mode <mode>        full (default) or whitelist (execFile allowlist, env MCP_SHELL_MODE)
  --shell-allow <entry>      Allow command in whitelist mode: bin or bin:sub1|sub2 (repeatable, env MCP_SHELL_ALLOW)
  --shell-allow-file <file>  JSON file mapping binary names to null or subcommand arrays (env MCP_SHELL_ALLOW_FILE)
  --no-shape-output          Disable command output shaping (env MCP_SHAPE_OUTPUT=false)
  --no-redact-secrets        Disable secret redaction in outputs/errors (env MCP_REDACT_SECRETS=false)
  --spill-dir <dir>          Directory for spilled long command outputs (env MCP_SPILL_DIR)
  --audit-log <file>         Write JSONL tool-call audit log without arguments (env MCP_AUDIT_LOG)
  --audit-log-max-mb <n>     Rotate audit log after N MB (env MCP_AUDIT_LOG_MAX_MB, default 16)
  --command-timeout <ms>     Command timeout (env MCP_COMMAND_TIMEOUT, default ${DEFAULT_COMMAND_TIMEOUT})
  --max-output <bytes>       Max command output (env MCP_MAX_OUTPUT, default ${DEFAULT_MAX_OUTPUT})

Other:
  --env-file <file>          Load environment variables from a file (HTTP mode also auto-loads ./.env)
  -h, --help                 Show this help
  -v, --version              Show version
`;

export interface CliArgs {
  values: {
    transport?: string;
    stdio?: boolean;
    http?: boolean;
    port?: string;
    host?: string;
    'allowed-hosts'?: string[];
    'allowed-origins'?: string[];
    'api-key'?: string;
    'no-auth'?: boolean;
    'tls-cert'?: string;
    'tls-key'?: string;
    oauth?: boolean;
    'public-origin'?: string;
    'oauth-data-dir'?: string;
    'oauth-passphrase'?: string;
    'oauth-callback'?: string[];
    'oauth-rotate-token'?: boolean;
    'oauth-rotate-passphrase'?: boolean;
    'allowed-roots'?: string;
    root?: string[];
    'roots-file'?: string;
    deny?: string[];
    'tool-groups'?: string[];
    'disable-tools'?: string[];
    'read-only'?: boolean;
    allow?: string[];
    'no-secret-denylist'?: boolean;
    'enable-shell'?: boolean;
    'disable-shell'?: boolean;
    'shell-mode'?: string;
    'shell-allow'?: string[];
    'shell-allow-file'?: string;
    'no-shape-output'?: boolean;
    'no-redact-secrets'?: boolean;
    'spill-dir'?: string;
    'audit-log'?: string;
    'audit-log-max-mb'?: string;
    'temp-tokens-file'?: string;
    'command-timeout'?: string;
    'max-output'?: string;
    'env-file'?: string;
    help?: boolean;
    version?: boolean;
  };
  positionals: string[];
}

export function parseCliArgs(argv: string[]): CliArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      transport: { type: 'string', short: 't' },
      stdio: { type: 'boolean' },
      http: { type: 'boolean' },
      port: { type: 'string', short: 'p' },
      host: { type: 'string' },
      'allowed-hosts': { type: 'string', multiple: true },
      'allowed-origins': { type: 'string', multiple: true },
      'api-key': { type: 'string' },
      'no-auth': { type: 'boolean' },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      oauth: { type: 'boolean' },
      'public-origin': { type: 'string' },
      'oauth-data-dir': { type: 'string' },
      'oauth-passphrase': { type: 'string' },
      'oauth-callback': { type: 'string', multiple: true },
      'oauth-rotate-token': { type: 'boolean' },
      'oauth-rotate-passphrase': { type: 'boolean' },
      'allowed-roots': { type: 'string' },
      root: { type: 'string', multiple: true },
      'roots-file': { type: 'string' },
      deny: { type: 'string', multiple: true },
      'tool-groups': { type: 'string', multiple: true },
      'disable-tools': { type: 'string', multiple: true },
      'read-only': { type: 'boolean' },
      allow: { type: 'string', multiple: true },
      'no-secret-denylist': { type: 'boolean' },
      'enable-shell': { type: 'boolean' },
      'disable-shell': { type: 'boolean' },
      'shell-mode': { type: 'string' },
      'shell-allow': { type: 'string', multiple: true },
      'shell-allow-file': { type: 'string' },
      'no-shape-output': { type: 'boolean' },
      'no-redact-secrets': { type: 'boolean' },
      'spill-dir': { type: 'string' },
      'audit-log': { type: 'string' },
      'audit-log-max-mb': { type: 'string' },
      'temp-tokens-file': { type: 'string' },
      'command-timeout': { type: 'string' },
      'max-output': { type: 'string' },
      'env-file': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  return { values: values as CliArgs['values'], positionals };
}

function parseIntStrict(value: string, name: string, min: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Invalid ${name}: '${value}' (expected an integer >= ${min})`);
  }
  return n;
}

function parseBool(value: string | undefined): boolean | undefined {
  if (value === undefined || value === '') return undefined;
  return !['false', '0', 'no', 'off'].includes(value.trim().toLowerCase());
}

/** Resolve which transport to use from CLI args + env (before any .env loading). */
export function resolveTransport(args: CliArgs, env: Record<string, string | undefined>): TransportKind {
  if (args.values.stdio && args.values.http) throw new Error('--stdio and --http are mutually exclusive');
  const raw = args.values.stdio
    ? 'stdio'
    : args.values.http
      ? 'http'
      : (args.values.transport ?? env.MCP_TRANSPORT ?? 'http');
  const t = raw.trim().toLowerCase();
  if (t === 'stdio') return 'stdio';
  if (t === 'http' || t === 'sse' || t === 'streamable-http') return 'http';
  throw new Error(`Invalid transport '${raw}' (expected stdio or http)`);
}

/**
 * Build the server configuration. Precedence: CLI flags > environment > defaults.
 */
export function loadConfig(
  args: CliArgs,
  env: Record<string, string | undefined>,
  adapter: PlatformAdapter
): ServerConfig {
  const v = args.values;
  const transport = resolveTransport(args, env);

  const portRaw = v.port ?? env.MCP_PORT ?? env.PORT;
  const port = portRaw ? parseIntStrict(portRaw, 'port', 0) : DEFAULT_PORT;

  const rootInputs: string[] = [...(v.root ?? []), ...args.positionals];
  const rootsList = v['allowed-roots'] ?? (rootInputs.length ? undefined : env.MCP_ALLOWED_ROOTS);
  if (rootsList) rootInputs.unshift(...rootsList.split(/[,;]/));
  const cleaned = rootInputs.map((r) => r.trim()).filter(Boolean);
  const explicitAllowedRoots = [...new Set(cleaned.map((r) => adapter.path.resolve(adapter.normalizeInputPath(r))))];
  const allowedRoots = explicitAllowedRoots.length
    ? explicitAllowedRoots
    : [adapter.path.resolve(adapter.normalizeInputPath(adapter.info.homeDir))];

  const rootsFileRaw = v['roots-file'] ?? (env.MCP_ROOTS_FILE || undefined);
  const rootsFile = rootsFileRaw
    ? adapter.path.resolve(adapter.normalizeInputPath(rootsFileRaw))
    : undefined;

  const toolGroupInputs: string[] = [];
  if (v['tool-groups']?.length) {
    for (const item of v['tool-groups']) toolGroupInputs.push(...item.split(/[,;]/));
  } else if (env.MCP_TOOL_GROUPS) {
    toolGroupInputs.push(...env.MCP_TOOL_GROUPS.split(/[,;]/));
  }
  const cleanedGroups = [...new Set(toolGroupInputs.map((g) => g.trim().toLowerCase()).filter(Boolean))];
  let toolGroups: ToolGroup[] | undefined;
  if (cleanedGroups.length) {
    const valid = new Set<string>(TOOL_GROUPS);
    const invalid = cleanedGroups.filter((g) => !valid.has(g));
    if (invalid.length) {
      throw new Error(`Invalid tool group(s): ${invalid.join(', ')} (valid: ${TOOL_GROUPS.join(', ')})`);
    }
    toolGroups = cleanedGroups as ToolGroup[];
  }

  const disableToolInputs: string[] = [];
  if (env.MCP_DISABLE_TOOLS) disableToolInputs.push(...env.MCP_DISABLE_TOOLS.split(/[,;]/));
  if (v['disable-tools']?.length) {
    for (const item of v['disable-tools']) disableToolInputs.push(...item.split(/[,;]/));
  }
  const disabledTools = [...new Set(disableToolInputs.map((t) => t.trim()).filter(Boolean))];

  const readOnly = v['read-only'] ?? (parseBool(env.MCP_READ_ONLY) ?? false);

  const allowedHostInputs: string[] = [];
  if (env.MCP_ALLOWED_HOSTS) allowedHostInputs.push(...env.MCP_ALLOWED_HOSTS.split(/[,;]/));
  if (v['allowed-hosts']?.length) {
    for (const item of v['allowed-hosts']) allowedHostInputs.push(...item.split(/[,;]/));
  }
  const allowedHosts = [...new Set(allowedHostInputs.map((h) => h.trim()).filter(Boolean))];

  const allowedOriginInputs: string[] = [];
  if (env.MCP_ALLOWED_ORIGINS) allowedOriginInputs.push(...env.MCP_ALLOWED_ORIGINS.split(/[,;]/));
  if (v['allowed-origins']?.length) {
    for (const item of v['allowed-origins']) allowedOriginInputs.push(...item.split(/[,;]/));
  }
  const allowedOrigins = [...new Set(allowedOriginInputs.map((o) => o.trim()).filter(Boolean))];
  for (const origin of allowedOrigins) assertOriginPatternShape(origin);

  if (v['enable-shell'] && v['disable-shell']) {
    throw new Error('--enable-shell and --disable-shell are mutually exclusive');
  }
  const shellEnabled = readOnly
    ? false
    : v['disable-shell']
      ? false
      : v['enable-shell']
        ? true
        : (parseBool(env.MCP_ENABLE_SHELL) ?? true);

  const timeoutRaw = v['command-timeout'] ?? env.MCP_COMMAND_TIMEOUT;
  const maxOutputRaw = v['max-output'] ?? env.MCP_MAX_OUTPUT;

  const tlsCert = v['tls-cert'] ?? (env.MCP_TLS_CERT || undefined);
  const tlsKey = v['tls-key'] ?? (env.MCP_TLS_KEY || undefined);
  if (Boolean(tlsCert) !== Boolean(tlsKey)) {
    throw new Error('Both --tls-cert and --tls-key (MCP_TLS_CERT / MCP_TLS_KEY) must be set for HTTPS');
  }

  const noAuth = v['no-auth'] ?? (parseBool(env.MCP_NO_AUTH) ?? false);

  // Parse denied paths from CLI and env
  const denyInputs: string[] = [...(v.deny ?? [])];
  const denyListEnv = env.MCP_DENY_PATHS;
  if (denyListEnv) denyInputs.unshift(...denyListEnv.split(/[,;]/));
  const deniedPaths = denyInputs.map((d) => d.trim()).filter(Boolean).map((d) =>
    adapter.path.resolve(adapter.normalizeInputPath(d))
  );

  const secretDenylistEnabled = v['no-secret-denylist']
    ? false
    : (parseBool(env.MCP_SECRET_DENYLIST) ?? true);

  const allowInputs: string[] = [...(v.allow ?? [])];
  if (env.MCP_ALLOW_SENSITIVE) allowInputs.unshift(...splitPatternList(env.MCP_ALLOW_SENSITIVE));
  const allowedSensitivePatterns = [...new Set(allowInputs.map((s) => s.trim()).filter(Boolean))];

  const rawShellMode = (v['shell-mode'] ?? env.MCP_SHELL_MODE ?? 'full').trim().toLowerCase();
  if (rawShellMode !== 'full' && rawShellMode !== 'whitelist') {
    throw new Error(`Invalid shell mode '${rawShellMode}' (expected full or whitelist)`);
  }
  const shellMode: ShellMode = rawShellMode;

  const shellAllowInputs: string[] = [...(v['shell-allow'] ?? [])];
  if (env.MCP_SHELL_ALLOW) shellAllowInputs.unshift(...env.MCP_SHELL_ALLOW.split(/[,;]/));
  const shellAllowEntries = [...new Set(shellAllowInputs.map((s) => s.trim()).filter(Boolean))];
  const shellAllowFileRaw = v['shell-allow-file'] ?? (env.MCP_SHELL_ALLOW_FILE || undefined);
  const shellAllowFile = shellAllowFileRaw
    ? adapter.path.resolve(adapter.normalizeInputPath(shellAllowFileRaw))
    : undefined;

  const shapeOutput = v['no-shape-output'] ? false : (parseBool(env.MCP_SHAPE_OUTPUT) ?? true);
  const redactSecrets = v['no-redact-secrets'] ? false : (parseBool(env.MCP_REDACT_SECRETS) ?? true);
  const spillDirRaw = v['spill-dir'] ?? (env.MCP_SPILL_DIR || undefined);
  const spillDir = spillDirRaw
    ? adapter.path.resolve(adapter.normalizeInputPath(spillDirRaw))
    : adapter.path.join(adapter.info.tmpDir, 'local-mcp-out');

  const auditLogRaw = v['audit-log'] ?? (env.MCP_AUDIT_LOG || undefined);
  const auditLogFile = auditLogRaw
    ? adapter.path.resolve(adapter.normalizeInputPath(auditLogRaw))
    : undefined;
  const auditLogMaxMbRaw = v['audit-log-max-mb'] ?? env.MCP_AUDIT_LOG_MAX_MB;
  const auditLogMaxMb = auditLogMaxMbRaw ? parseIntStrict(auditLogMaxMbRaw, 'audit log max MB', 1) : 16;

  const tempTokensFileRaw = v['temp-tokens-file'] ?? (env.MCP_TEMP_TOKENS_FILE || undefined);
  const tempTokensFile = tempTokensFileRaw
    ? adapter.path.resolve(adapter.normalizeInputPath(tempTokensFileRaw))
    : undefined;

  const oauthEnabled = v.oauth ?? (parseBool(env.MCP_OAUTH) ?? false);
  const rawOrigin = v['public-origin'] ?? (env.MCP_PUBLIC_ORIGIN || env.PUBLIC_ORIGIN || undefined);
  let publicOrigin: string | undefined;
  if (rawOrigin) {
    let parsed: URL;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      throw new Error(`Invalid public origin '${rawOrigin}' (expected http:// or https:// URL)`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Invalid public origin '${rawOrigin}' (expected http:// or https:// URL)`);
    }
    publicOrigin = rawOrigin.replace(/\/+$/, '');
  }
  const oauthDataDirRaw = v['oauth-data-dir'] ?? (env.MCP_OAUTH_DATA_DIR || undefined);
  const oauthDataDir = oauthDataDirRaw
    ? adapter.path.resolve(adapter.normalizeInputPath(oauthDataDirRaw))
    : adapter.path.join(adapter.info.homeDir, '.local-mcp-server', 'oauth');
  const oauthPassphrase = v['oauth-passphrase'] ?? (env.MCP_OAUTH_PASSPHRASE || undefined);
  const oauthCallbackInputs: string[] = [...(v['oauth-callback'] ?? [])];
  if (env.MCP_OAUTH_CALLBACKS) oauthCallbackInputs.unshift(...env.MCP_OAUTH_CALLBACKS.split(/[,;]/));
  const oauthCallbacks = [...new Set(oauthCallbackInputs.map((s) => s.trim()).filter(Boolean))];

  const rawApiKey = noAuth ? undefined : (v['api-key'] ?? (env.MCP_API_KEY || undefined));
  const rawUrlApiKey = noAuth ? undefined : (env.MCP_URL_API_KEY || undefined);
  const apiKey = rawApiKey !== undefined ? assertUsableApiKey(rawApiKey, '--api-key / MCP_API_KEY') : undefined;
  const urlApiKey = rawUrlApiKey !== undefined ? assertUsableApiKey(rawUrlApiKey, 'MCP_URL_API_KEY') : undefined;

  return {
    transport,
    port,
    host: v.host ?? (env.MCP_HOST || '127.0.0.1'),
    allowedHosts,
    allowedOrigins,
    apiKey,
    urlApiKey,
    noAuth,
    tlsCert,
    tlsKey,
    allowedRoots: [...new Set(allowedRoots)],
    explicitAllowedRoots,
    rootsFile,
    deniedPaths: [...new Set(deniedPaths)],
    toolGroups,
    disabledTools,
    readOnly,
    secretDenylistEnabled,
    allowedSensitivePatterns,
    shellEnabled,
    shellMode,
    shellAllowEntries,
    shellAllowFile,
    shapeOutput,
    redactSecrets,
    spillDir,
    auditLogFile,
    auditLogMaxMb,
    tempTokensFile,
    oauthEnabled,
    publicOrigin,
    oauthDataDir,
    oauthPassphrase,
    oauthCallbacks,
    oauthRotateToken: v['oauth-rotate-token'] ?? false,
    oauthRotatePassphrase: v['oauth-rotate-passphrase'] ?? false,
    commandTimeout: timeoutRaw ? parseIntStrict(timeoutRaw, 'command timeout', 1) : DEFAULT_COMMAND_TIMEOUT,
    maxOutput: maxOutputRaw ? parseIntStrict(maxOutputRaw, 'max output', 1) : DEFAULT_MAX_OUTPUT,
  };
}
