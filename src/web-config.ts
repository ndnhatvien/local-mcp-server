import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import express from 'express';
import type { ToolContext } from './context.js';
import { writeFileAtomic } from './fs-atomic.js';

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const GRACE_KILL_MS = 2_000;

export interface QuickTunnelState {
  running: boolean;
  pid: number | null;
  url: string | null;
  targetUrl: string | null;
  startedAt: string | null;
  lastError: string | null;
  recentLogs: string[];
  binaryFound?: boolean;
}

export interface LoopbackConfigHandle {
  router: express.Router;
  dispose: () => void;
}

function isLoopbackRequest(req: express.Request): boolean {
  const remote = req.socket.remoteAddress ?? '';
  const rawHost = (req.headers.host ?? '').trim().toLowerCase();
  let host = rawHost;
  if (rawHost.startsWith('[')) {
    const closingBracket = rawHost.indexOf(']');
    host = closingBracket > 0 ? rawHost.slice(1, closingBracket) : '';
  } else {
    host = rawHost.split(':', 1)[0] ?? '';
  }
  const hostOk = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  return LOOPBACK_IPS.has(remote) && hostOk;
}

function readEnvMap(envPath: string): Record<string, string> {
  if (!existsSync(envPath)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function serializeEnv(existingPath: string, updates: Record<string, string>): string {
  const lines = existsSync(existingPath)
    ? readFileSync(existingPath, 'utf-8').split(/\r?\n/)
    : [];
  const seen = new Set<string>();
  const next = lines.map((line) => {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    if (!m) return line;
    const key = m[1];
    if (!(key in updates)) return line;
    seen.add(key);
    return `${key}=${updates[key]}`;
  });
  for (const [key, val] of Object.entries(updates)) {
    if (!seen.has(key)) next.push(`${key}=${val}`);
  }
  return next.join('\n').replace(/\n*$/, '\n');
}

function findCloudflaredBinary(repoDir: string): string | null {
  const candidates = [
    join(repoDir, 'bin', 'cloudflared.exe'),
    join(repoDir, 'local-mcp-free-windows', 'bin', 'cloudflared.exe'),
    join(repoDir, 'bin', 'cloudflared'),
    'cloudflared',
  ];
  for (const p of candidates) {
    if (p === 'cloudflared' || existsSync(p)) return p;
  }
  return null;
}

function killProcessTreeWindows(pid: number): void {
  try {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.unref();
    killer.on('error', () => {
      // Ignore if taskkill is unavailable or process already exited.
    });
  } catch {
    // Ignore synchronous spawn errors.
  }
}

function createQuickTunnelController(repoDir: string) {
  let child: ChildProcessByStdio<null, Readable, Readable> | null = null;
  let forceTimer: NodeJS.Timeout | null = null;
  let state: QuickTunnelState = {
    running: false,
    pid: null,
    url: null,
    targetUrl: null,
    startedAt: null,
    lastError: null,
    recentLogs: [],
  };

  const getState = (): QuickTunnelState => ({
    ...state,
    recentLogs: [...state.recentLogs],
    binaryFound: Boolean(findCloudflaredBinary(repoDir)),
  });

  const pushLog = (line: string) => {
    const clean = line.trim();
    if (!clean) return;
    state.recentLogs = [...state.recentLogs.slice(-29), clean];
    const match = clean.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match) state.url = match[0];
  };

  const clearForceTimer = () => {
    if (forceTimer) {
      clearTimeout(forceTimer);
      forceTimer = null;
    }
  };

  const stop = (): QuickTunnelState => {
    const proc = child;
    clearForceTimer();
    child = null;

    state = {
      ...state,
      running: false,
      pid: null,
      url: null,
    };

    if (!proc || proc.pid === undefined || proc.exitCode !== null || proc.killed) {
      return getState();
    }

    const pid = proc.pid;

    try {
      proc.kill('SIGTERM');
    } catch {
      if (process.platform === 'win32') {
        killProcessTreeWindows(pid);
      } else {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
      return getState();
    }

    forceTimer = setTimeout(() => {
      forceTimer = null;
      if (proc.exitCode !== null || proc.killed) return;

      if (process.platform === 'win32') {
        killProcessTreeWindows(pid);
      } else {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    }, GRACE_KILL_MS);
    forceTimer.unref();

    return getState();
  };

  const start = (port: number) => {
    if (child && !child.killed && child.exitCode === null) {
      return { ok: true, alreadyRunning: true, ...getState() };
    }

    const bin = findCloudflaredBinary(repoDir);
    if (!bin) {
      state.lastError = 'Không tìm thấy cloudflared (kiểm tra PATH hoặc ./bin/cloudflared.exe).';
      return { ok: false, error: state.lastError, ...getState() };
    }

    const targetUrl = `http://127.0.0.1:${port}`;
    state = {
      running: true,
      pid: null,
      url: null,
      targetUrl,
      startedAt: new Date().toISOString(),
      lastError: null,
      recentLogs: [],
    };
    const proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', targetUrl], {
      cwd: repoDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = proc;
    state.pid = proc.pid ?? null;

    proc.stdout.on('data', (d: Buffer) => d.toString('utf8').split(/\r?\n/).forEach(pushLog));
    proc.stderr.on('data', (d: Buffer) => d.toString('utf8').split(/\r?\n/).forEach(pushLog));

    proc.on('error', (err) => {
      clearForceTimer();
      if (child === proc) child = null;
      state.lastError = err.message;
      state.running = false;
      state.pid = null;
    });

    proc.on('exit', (code) => {
      clearForceTimer();
      if (child === proc) child = null;
      state.running = false;
      state.pid = null;
      if (code !== 0 && code !== null && !state.url) {
        state.lastError = `cloudflared thoát với mã ${code}`;
      }
    });

    return { ok: true, ...getState() };
  };

  return { getState, start, stop };
}

export function createLoopbackConfigRouter(ctx: ToolContext): LoopbackConfigHandle {
  const router = express.Router();
  const repoDir = process.cwd();
  const envPath = resolve(repoDir, '.env');
  const rootsFilePath = resolve(repoDir, ctx.config.rootsFile ?? 'roots.json');
  const tunnel = createQuickTunnelController(repoDir);

  router.use((req, res, next) => {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ error: 'Config UI is restricted to loopback (127.0.0.1 / ::1)' });
      return;
    }
    next();
  });

  router.get('/config', (_req, res) => {
    res.type('html').send(WEB_CONFIG_HTML);
  });

  router.get('/config/api/state', (_req, res) => {
    const env = readEnvMap(envPath);
    let rootsFileData = {
      allowedRoots: ctx.config.allowedRoots,
      deniedPaths: ctx.config.deniedPaths,
    };
    if (existsSync(rootsFilePath)) {
      try {
        const parsed = JSON.parse(readFileSync(rootsFilePath, 'utf-8'));
        rootsFileData = {
          allowedRoots: Array.isArray(parsed.allowedRoots) ? parsed.allowedRoots : rootsFileData.allowedRoots,
          deniedPaths: Array.isArray(parsed.deniedPaths) ? parsed.deniedPaths : rootsFileData.deniedPaths,
        };
      } catch {
        // Fallback to active config
      }
    }
    const urlKey = env.MCP_URL_API_KEY || ctx.config.urlApiKey || '';
    res.json({
      port: ctx.activeHttpPort ?? ctx.config.port,
      rootsFilePath,
      allowedRoots: rootsFileData.allowedRoots,
      deniedPaths: rootsFileData.deniedPaths,
      readOnly: env.MCP_READ_ONLY === 'true' || Boolean(ctx.config.readOnly),
      shellEnabled: env.MCP_ENABLE_SHELL === 'true' || Boolean(ctx.config.shellEnabled),
      hasUrlApiKey: Boolean(urlKey),
      urlApiKeyPreview: urlKey ? `${urlKey.slice(0, 6)}...${urlKey.slice(-4)}` : '',
      publicOrigin: env.MCP_PUBLIC_ORIGIN || ctx.config.publicOrigin || '',
      tunnel: tunnel.getState(),
    });
  });

  router.post('/config/api/save', express.json({ limit: '256kb' }), async (req, res) => {
    try {
      const body = req.body ?? {};
      const allowedRoots = Array.isArray(body.allowedRoots)
        ? body.allowedRoots.map((s: unknown) => String(s).trim()).filter(Boolean)
        : ctx.config.allowedRoots;
      const deniedPaths = Array.isArray(body.deniedPaths)
        ? body.deniedPaths.map((s: unknown) => String(s).trim()).filter(Boolean)
        : ctx.config.deniedPaths;

      const currentEnv = readEnvMap(envPath);
      const urlApiKey =
        typeof body.urlApiKey === 'string' && body.urlApiKey.trim()
          ? body.urlApiKey.trim()
          : currentEnv.MCP_URL_API_KEY || randomBytes(24).toString('hex');

      await writeFileAtomic(
        rootsFilePath,
        JSON.stringify({ allowedRoots, deniedPaths }, null, 2) + '\n'
      );

      const envContent = serializeEnv(envPath, {
        MCP_TRANSPORT: 'http',
        MCP_HOST: '127.0.0.1',
        PORT: String(body.port || currentEnv.PORT || ctx.config.port || 8123),
        MCP_ROOTS_FILE: rootsFilePath.replace(/\\/g, '/'),
        MCP_ALLOWED_ROOTS: allowedRoots.join(','),
        MCP_URL_API_KEY: urlApiKey,
        MCP_ALLOWED_ORIGINS:
          currentEnv.MCP_ALLOWED_ORIGINS ||
          'chrome-extension://*,https://gemini.google.com,https://chatgpt.com,https://claude.ai',
        MCP_READ_ONLY: body.readOnly ? 'true' : 'false',
        MCP_ENABLE_SHELL: body.shellEnabled ? 'true' : 'false',
      });
      await writeFileAtomic(envPath, envContent);

      const port = Number(body.port || ctx.activeHttpPort || ctx.config.port || 8123);
      const tunnelUrl = tunnel.getState().url;
      const origin =
        typeof body.publicOrigin === 'string' && body.publicOrigin.trim()
          ? body.publicOrigin.trim().replace(/\/+$/, '')
          : tunnelUrl || `http://127.0.0.1:${port}`;

      res.json({
        ok: true,
        rootsFilePath,
        localMcpUrl: `http://127.0.0.1:${port}/mcp?key=${urlApiKey}`,
        tunnelMcpUrlTemplate: `${origin}/mcp?key=${urlApiKey}`,
        note: 'allowedRoots/deniedPaths đã ghi vào roots.json (hot-reload). Thay đổi PORT/KEY/SHELL cần restart.',
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get('/config/api/tunnel', (_req, res) => {
    res.json(tunnel.getState());
  });

  router.post('/config/api/tunnel/start', express.json({ limit: '16kb' }), (req, res) => {
    const rawPort = req.body?.port ?? ctx.activeHttpPort ?? ctx.config.port ?? 8123;
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      res.status(400).json({ error: 'Invalid port number (expected integer between 1 and 65535)' });
      return;
    }
    const result = tunnel.start(port);
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post('/config/api/tunnel/stop', (_req, res) => {
    res.json(tunnel.stop());
  });

  return {
    router,
    dispose: () => {
      tunnel.stop();
    },
  };
}

const WEB_CONFIG_HTML = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Local MCP Configurator (Loopback)</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 820px; margin: 2rem auto; padding: 0 1rem; background: #0f172a; color: #e2e8f0; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 1.25rem; margin-bottom: 1rem; }
    label { display: block; font-size: .9rem; margin: .6rem 0 .25rem; color: #cbd5e1; }
    input, textarea { width: 100%; box-sizing: border-box; padding: .55rem .7rem; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; }
    .row { display: flex; gap: 1rem; align-items: center; flex-wrap: wrap; }
    .row label { display: inline-flex; align-items: center; gap: .4rem; margin: 0; }
    button { padding: .6rem 1rem; border-radius: 8px; border: 0; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; }
    button.secondary { background: #334155; }
    code, pre { background: #020617; padding: .75rem; border-radius: 8px; display: block; overflow-x: auto; font-size: .85rem; }
    .muted { color: #94a3b8; font-size: .85rem; }
    .ok { color: #4ade80; }
  </style>
</head>
<body>
  <h2>Local MCP Server — Cấu hình 2 bước (Chỉ Loopback)</h2>
  <p class="muted">Không mở route này qua Cloudflare Tunnel. Lưu thư mục sẽ ghi <code>roots.json</code> (hot-reload) và đồng bộ <code>.env</code>.</p>

  <div class="card">
    <h3>Bước 1/2 — Chọn thư mục cho phép &amp; Deny mặc định</h3>
    <label>Allowed Roots (mỗi dòng 1 đường dẫn tuyệt đối)</label>
    <textarea id="roots" rows="4" placeholder="D:/MCP/my-project"></textarea>
    <label>Denied Paths (mỗi dòng 1 đường dẫn/mẫu chặn thêm)</label>
    <textarea id="denied" rows="2"></textarea>
    <p class="muted">Mặc định đã chặn <code>.env</code>, khóa SSH, credentials qua lớp safety của server.</p>
  </div>

  <div class="card">
    <h3>Bước 2/2 — Chế độ chạy, API Key, Quick Tunnel &amp; Link kết nối</h3>
    <div class="row">
      <label><input type="checkbox" id="readOnly" /> Read-only</label>
      <label><input type="checkbox" id="shellEnabled" /> Cho phép Shell (<code>run_command</code>)</label>
    </div>
    <label>MCP_URL_API_KEY (để trống nếu muốn giữ key cũ hoặc tự sinh mới)</label>
    <div class="row">
      <input id="urlKey" type="text" placeholder="Tự sinh khi lưu nếu chưa có" style="flex:1" />
      <button type="button" class="secondary" onclick="genKey()">Sinh key</button>
    </div>
    <label>Public Tunnel Origin (tuỳ chọn, tự điền khi Quick Tunnel lên)</label>
    <input id="publicOrigin" type="text" placeholder="https://your-tunnel.trycloudflare.com" />
    <div class="row" style="margin-top:.75rem">
      <button type="button" class="secondary" onclick="startTunnel()">Bật Quick Tunnel</button>
      <button type="button" class="secondary" onclick="stopTunnel()">Tắt Tunnel</button>
      <span id="tunnelStatus" class="muted">Tunnel: tắt</span>
    </div>
    <div class="row" style="margin-top:1rem">
      <button type="button" onclick="saveCfg()">Lưu &amp; Áp dụng</button>
      <span id="status" class="muted"></span>
    </div>
  </div>

  <div class="card">
    <h3>Link &amp; Snippet cho AI Client</h3>
    <pre id="out">Chưa lưu cấu hình.</pre>
  </div>

  <script>
    let activePort = 8123;
    let tunnelPoll = null;

    function renderTunnel(t) {
      const el = document.getElementById('tunnelStatus');
      if (!t || !t.running) {
        el.textContent = t && t.lastError ? ('Lỗi: ' + t.lastError) : 'Tunnel: tắt';
        return;
      }
      el.textContent = t.url ? ('Đang chạy: ' + t.url) : ('Đang khởi tạo (PID ' + t.pid + ')...');
      if (t.url) {
        document.getElementById('publicOrigin').value = t.url;
        const key = document.getElementById('urlKey').value.trim();
        document.getElementById('out').textContent =
          'Tunnel URL: ' + t.url + '/mcp' + (key ? ('?key=' + key) : '');
      }
    }

    async function refreshTunnel() {
      const r = await fetch('/config/api/tunnel');
      const t = await r.json();
      renderTunnel(t);
    }

    async function startTunnel() {
      await fetch('/config/api/tunnel/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port: activePort }),
      });
      clearInterval(tunnelPoll);
      tunnelPoll = setInterval(refreshTunnel, 1500);
      refreshTunnel();
    }

    async function stopTunnel() {
      clearInterval(tunnelPoll);
      await fetch('/config/api/tunnel/stop', { method: 'POST' });
      refreshTunnel();
    }

    async function loadState() {
      const r = await fetch('/config/api/state');
      const d = await r.json();
      activePort = d.port || 8123;
      document.getElementById('roots').value = (d.allowedRoots || []).join('\\n');
      document.getElementById('denied').value = (d.deniedPaths || []).join('\\n');
      document.getElementById('readOnly').checked = !!d.readOnly;
      document.getElementById('shellEnabled').checked = !!d.shellEnabled;
      document.getElementById('publicOrigin').value = d.publicOrigin || '';
      document.getElementById('status').textContent = d.hasUrlApiKey
        ? ('Key hiện tại: ' + d.urlApiKeyPreview)
        : 'Chưa có MCP_URL_API_KEY';
      renderTunnel(d.tunnel);
      if (d.tunnel && d.tunnel.running) {
        clearInterval(tunnelPoll);
        tunnelPoll = setInterval(refreshTunnel, 1500);
      }
    }

    function genKey() {
      const arr = new Uint8Array(24);
      crypto.getRandomValues(arr);
      document.getElementById('urlKey').value = Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
    }

    async function saveCfg() {
      const payload = {
        port: activePort,
        allowedRoots: document.getElementById('roots').value.split(/\\r?\\n/),
        deniedPaths: document.getElementById('denied').value.split(/\\r?\\n/),
        readOnly: document.getElementById('readOnly').checked,
        shellEnabled: document.getElementById('shellEnabled').checked,
        urlApiKey: document.getElementById('urlKey').value.trim(),
        publicOrigin: document.getElementById('publicOrigin').value.trim(),
      };
      const r = await fetch('/config/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!r.ok) {
        document.getElementById('status').textContent = 'Lỗi: ' + (d.error || r.status);
        return;
      }
      document.getElementById('status').innerHTML = '<span class="ok">Đã lưu!</span> ' + d.note;
      document.getElementById('out').textContent =
        'Local URL : ' + d.localMcpUrl + '\\n' +
        'Tunnel URL: ' + d.tunnelMcpUrlTemplate + '\\n' +
        'Roots file: ' + d.rootsFilePath;
    }

    loadState();
  </script>
</body>
</html>`;