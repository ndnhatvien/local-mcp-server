export interface CallbackEntry {
  name?: string;
  match: 'exact' | 'prefix' | 'host';
  value: string;
  via?: string;
}

export interface CallbackMatch {
  entry: CallbackEntry;
  builtIn: boolean;
}

const hosts = (name: string, list: readonly string[], extra: { via?: string } = {}): CallbackEntry[] =>
  list.map((value) => ({ name, match: 'host', value, ...extra }));

export const BUILTIN_OAUTH_CALLBACKS: readonly CallbackEntry[] = [
  { name: 'Claude', match: 'exact', value: 'https://claude.ai/api/mcp/auth_callback' },
  { name: 'ChatGPT', match: 'exact', value: 'https://chatgpt.com/connector_platform_oauth_redirect' },
  { name: 'ChatGPT', match: 'prefix', value: 'https://chatgpt.com/connector/oauth/' },
  { name: 'Grok', match: 'prefix', value: 'https://grok.com/connectors-oauth-exchange-code/' },
  { name: 'ClickUp', match: 'exact', value: 'https://search.clickup-prod.com/connect/mcp' },
  ...hosts('Notion', [
    'notion.so',
    'www.notion.so',
    'app.notion.so',
    'notion.com',
    'www.notion.com',
    'app.notion.com',
    'mcp.notion.com',
  ]),
  ...hosts(
    'Gemini',
    [
      'oauth-redirect.googleusercontent.com',
      'oauth-redirect-sandbox.googleusercontent.com',
      'oauth-redirect-test.googleusercontent.com',
    ],
    { via: "through Google's shared sign-in relay" }
  ),
];

const MATCHERS: Record<CallbackEntry['match'], (url: URL, value: string) => boolean> = {
  exact: (url, value) => url.href === value,
  prefix: (url, value) => {
    const base = new URL(value);
    return url.origin === base.origin && url.pathname.startsWith(base.pathname);
  },
  host: (url, value) => url.hostname === value,
};

function parseHttpsCallback(uri: string): URL | null {
  if (typeof uri !== 'string' || uri.includes('#')) return null;
  try {
    const url = new URL(uri);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

const MAX_VALUE_LENGTH = 2048;
const IP_LITERAL = /^[\d.]+$|[[:]/;

/**
 * Parse and validate a custom callback rule from CLI/env (`exact:https://...`,
 * `prefix:https://...`, or bare `https://...` treated as `exact` unless ending in `/`).
 */
export function parseCustomCallback(raw: string): { entry?: CallbackEntry; reason?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { reason: 'callback rule is empty' };

  let match: 'exact' | 'prefix';
  let value: string;
  if (trimmed.startsWith('exact:')) {
    match = 'exact';
    value = trimmed.slice('exact:'.length).trim();
  } else if (trimmed.startsWith('prefix:')) {
    match = 'prefix';
    value = trimmed.slice('prefix:'.length).trim();
  } else {
    value = trimmed;
    match = 'exact';
  }

  if (!value) return { reason: 'callback URL is missing' };
  if (value.length > MAX_VALUE_LENGTH) return { reason: `callback URL exceeds ${MAX_VALUE_LENGTH} chars` };
  if (value.includes('#')) return { reason: 'callback URL must not contain #' };

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { reason: 'callback URL must be a valid absolute URL (e.g. https://example.com/callback)' };
  }
  if (url.protocol !== 'https:') return { reason: 'callback URL must use https://' };
  if (url.username || url.password) return { reason: 'callback URL must not include userinfo' };
  if (IP_LITERAL.test(url.hostname)) return { reason: 'callback URL must use a domain name, not an IP address' };
  if (url.hostname.endsWith('.')) return { reason: 'callback domain must not end with a dot' };
  if (!url.hostname.includes('.')) return { reason: 'callback domain must include a dot' };

  if (match === 'exact') {
    return { entry: { match: 'exact', value: url.href } };
  }
  if (url.pathname.length < 2 || !url.pathname.endsWith('/')) {
    return { reason: 'prefix callback must have a path ending with / (e.g. https://example.com/oauth/)' };
  }
  return { entry: { match: 'prefix', value: url.origin + url.pathname } };
}

export function compileCustomCallbacks(rules: readonly string[]): CallbackEntry[] {
  const entries: CallbackEntry[] = [];
  for (const rule of rules) {
    const { entry, reason } = parseCustomCallback(rule);
    if (reason) {
      throw new Error(`Invalid OAuth callback '${rule}': ${reason}`);
    }
    if (entry) entries.push(entry);
  }
  return entries;
}

export function matchOAuthCallback(uri: string, customEntries: readonly CallbackEntry[] = []): CallbackMatch | null {
  const url = parseHttpsCallback(uri);
  if (!url) return null;
  const builtIn = BUILTIN_OAUTH_CALLBACKS.find((entry) => MATCHERS[entry.match](url, entry.value));
  if (builtIn) return { entry: builtIn, builtIn: true };
  const custom = customEntries.find((entry) => MATCHERS[entry.match](url, entry.value));
  return custom ? { entry: custom, builtIn: false } : null;
}
