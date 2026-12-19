# Local Filesystem MCP Server

[Tiếng Việt](README-VI.md)

For Gemini Web or Google AI Studio in Chrome, see the [MCP SuperAssistant G connection guide](docs/MCP-SUPERASSISTANT-G.md).

A comprehensive **Model Context Protocol (MCP)** server that exposes local filesystem operations as tools for AI assistants like **ChatGPT**, **Claude**, **Cursor**, **Gemini CLI** and others.

Runs on **macOS, Linux, WSL and native Windows**, over **stdio** (desktop clients) or **Streamable HTTP / SSE** (ChatGPT connectors, remote clients).

## Features

**45 tools** organized into 14 categories (configurable via `--tool-groups`, `--disable-tools` with wildcard support, or `--read-only`), plus **1 MCP resource** (`local://platform-info`) and **2 MCP prompts** (`inspect_workspace`, `safe_edit_workflow`). Every tool declares MCP **annotations** (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) so clients can distinguish read-only vs destructive actions. The default tool list (names, descriptions, input schemas, annotations) is
**identical on every platform**; only the behaviour behind it changes. When the host cannot do
something (e.g. `shell: "cmd"` on macOS, no zip tool installed) the tool returns a structured error
instead of disappearing:

```text
Error [UNSUPPORTED_ON_PLATFORM]: Shell 'cmd' is not available on macos. ...
structuredContent: { "error": { "code": "UNSUPPORTED_ON_PLATFORM", "platform": "macos", ... } }
```

Every error, from every tool, uses this form. Codes: `UNSUPPORTED_ON_PLATFORM`, `DEPENDENCY_MISSING`,
`DISABLED`, `PRIVILEGE_REQUIRED`, `ACCESS_DENIED` (outside the allowed roots), `INVALID_ARGUMENT`
(bad input, file vs directory mix-ups, size limits), `NOT_FOUND`, `ALREADY_EXISTS`,
`PERMISSION_DENIED` (OS permissions / read-only), `IO_ERROR`, `COMMAND_FAILED` (non-zero exit or
timeout of `run_command` — `structuredContent.error` carries `exitCode` and `timedOut` — or a failing
archive tool).

### 🧭 Platform
| Tool | Description |
|------|-------------|
| `get_platform_info` | Platform kind (`macos`/`linux`/`wsl`/`windows`), distro/OS version, path conventions, shells, archive backends, permission model, server settings |

### 📁 Directory Operations
| Tool | Description |
|------|-------------|
| `list_directory` | List files/dirs with details (size, type, modified date) |
| `create_directory` | Create directories recursively (mkdir -p) |
| `directory_tree` | Recursive tree view with configurable depth |

### 📖 File Reading
| Tool | Description |
|------|-------------|
| `read_file` | Read file content (full or line range) |
| `read_image` | Return a PNG, JPEG, GIF or WebP file (up to 5 MB) as an MCP image for vision-capable clients |
| `file_info` | Detailed metadata (size, permissions, timestamps) |
| `read_multiple_files` | Read up to 20 files at once |
| `head_file` | Read first N lines |
| `tail_file` | Read last N lines |

### ✏️ File Writing
| Tool | Description |
|------|-------------|
| `write_file` | Create or overwrite a file |
| `append_to_file` | Append content to a file |
| `patch_file` | Find and replace (text or regex) |
| `apply_patch` | Transactional multi-file unified diff patch with `dry_run` preflight and rollback on error |
| `insert_lines` | Insert content at a specific line |
| `replace_lines` | Replace a range of lines |

### 🔀 File Operations
| Tool | Description |
|------|-------------|
| `copy` | Copy file or directory (recursive) |
| `move` | Move or rename |
| `delete` | Delete file or directory |
| `exists` | Check if path exists |

### 🔍 Search
| Tool | Description |
|------|-------------|
| `find_files` | Find files by name pattern (glob) |
| `grep` | Search file contents (regex, with context lines) |

### 🔐 Permissions & Links
| Tool | Description |
|------|-------------|
| `chmod` | Change file permissions |
| `create_symlink` | Create symbolic link |
| `read_symlink` | Read symlink target |

### 📦 Archives
| Tool | Description |
|------|-------------|
| `create_archive` | Create zip or tar.gz |
| `extract_archive` | Extract zip or tar.gz |
| `list_archive` | List archive contents |

### 💻 System
| Tool | Description |
|------|-------------|
| `system_info` | OS, CPU, memory, user info |
| `disk_usage` | Disk space (filesystem totals + path size) |
| `file_checksum` | MD5 or SHA-256 hash |
| `diff_files` | Compare two files (unified diff) |
| `get_env_var` | Read environment variable |
| `run_command` | Execute a command (`shell`: default, bash, sh, zsh, powershell, pwsh, cmd) |

### 🔄 Background & Interactive Processes
| Tool | Description |
|------|-------------|
| `start_process` | Start a background or interactive process (dev server, REPL, build) and return `sessionId` |
| `interact_with_process` | Send stdin input to a running session and read response output |
| `read_process_output` | Stream or paginate output from a running or exited session |
| `list_processes` | List active and recently exited process sessions |
| `kill_process` | Terminate a running process session (and its entire process tree) |

### 🌿 Git (Read-Only)
| Tool | Description |
|------|-------------|
| `git` | Compact read-only Git inspector (`status`, `diff`, `log`, `tags`, `show`, `blame`), available even in `--read-only` mode |

### 🌐 Network & Local Services
| Tool | Description |
|------|-------------|
| `port_status` | List listening TCP ports with PID, bind address, and command name |
| `kill_port` | Terminate process(es) listening on a TCP port (refuses the MCP server's own port/PID) |
| `local_fetch` | SSRF-guarded HTTP(S) client for localhost and private LAN dev services (blocks public internet, link-local/metadata, and own port across redirects) |

### 🗄️ SQLite (Read-Only)
| Tool | Description |
|------|-------------|
| `sqlite_schema` | Inspect tables, columns, views, indexes, and triggers of a local SQLite database read-only |
| `sqlite_query` | Run a single read-only SQL query (`SELECT`, `WITH`, `EXPLAIN`, `PRAGMA`, `VALUES`), capped at `max_rows` |

## Platform support

Platform detection (`src/platform/detect.ts`) classifies the host as `macos | linux | wsl | windows`
(WSL via `WSL_DISTRO_NAME`/`WSL_INTEROP` or a "microsoft" kernel string). A factory
(`createPlatformAdapter()`) returns a `MacOSAdapter`, `LinuxAdapter`, `WSLAdapter` (extends Linux) or
`WindowsAdapter`; tools only call the `PlatformAdapter` interface.

| | macOS | Linux | WSL | Windows |
|---|---|---|---|---|
| Default shell | bash (`/bin/bash`) | bash, else sh | bash; `powershell`/`cmd`/`pwsh` via interop | PowerShell 5 (`powershell.exe`) |
| Path input | POSIX, `~` | POSIX, `~` | POSIX, `~`, **`C:\x` → `/mnt/c/x`**, `\\wsl$\Distro\x` | `C:\x`, `C:/x`, `/c/x`, `/mnt/c/x`, `~`; case-insensitive |
| tar.gz | tar → built-in | tar → built-in | tar → built-in | built-in → `System32\tar.exe` |
| zip create | zip → bsdtar → python3 → built-in | zip → python3 → bsdtar → built-in | same as Linux | built-in → tar.exe → PowerShell |
| zip read | bsdtar → unzip → python3 → built-in | python3 → bsdtar → built-in → unzip | same as Linux | built-in → tar.exe → PowerShell |
| chmod | POSIX bits | POSIX bits | POSIX bits (DrvFs needs `metadata` mount option) | read-only attribute only (reported in result) |
| Symlinks | yes | yes | yes | dir → junction fallback; file links need Developer Mode (`PRIVILEGE_REQUIRED`) |
| Disk usage | statfs + df/du | statfs + df/du | statfs + df/du | statfs + JS walk |
| cmd.exe cwd | – | – | Linux dirs via `pushd` (mapped drive) | native |
| diff_files / grep / find | pure JS (same output everywhere) | | | |

"built-in" is `dist/platform/archive-cli.js`, a pure Node.js zip/tar.gz implementation (UTF-8 names,
no external tools). It comes first on Windows because `tar.exe` mangles non-ASCII names, and is the
last resort elsewhere. Archive tools run under a UTF-8 locale; `extract_archive` refuses archives with
entries that would land outside the destination (`ACCESS_DENIED`) and `create_archive` refuses sources
containing links that lead outside the roots.

`run_command`: stdin is closed (commands reading it get EOF), the whole process tree is killed on
timeout, and output beyond `--max-output` stops the command and is returned with an
`[output truncated ...]` note.

## Quick Start

> Full install & client setup guide (Vietnamese): [docs/INSTALL.md](docs/INSTALL.md) — per-OS install, Claude/Cursor/VS Code/Gemini/ChatGPT/Perplexity/LM Studio configs, HTTPS tunnels, WSL, security.

```bash
npm install          # also builds (prepare)
npm run build
npm start            # HTTP on :8123  (same as --transport http)
npm run start:stdio  # stdio
npm run dev          # tsx watch (HTTP)
```

Not published to npm yet — don't run `npx -y local-mcp-server` (it would fetch whatever package owns that name on the registry). Install from a local tarball instead:

```bash
npm pack                                    # -> local-mcp-server-1.0.0.tgz
npm install -g ./local-mcp-server-1.0.0.tgz # provides the local-mcp-server command
```

### CLI

```text
local-mcp-server [options] [allowed-root ...]
  --transport <stdio|http>  (MCP_TRANSPORT, default http)   --stdio / --http shorthands
  --port <n>                (PORT or MCP_PORT, default 8123; 0 = random)
  --host <addr>             (MCP_HOST, default 127.0.0.1; 0.0.0.0 = all interfaces)
  --allowed-hosts <h1,h2>   (MCP_ALLOWED_HOSTS)  Extra allowed Host headers beyond loopback (DNS-rebinding protection)
  --allowed-origins <o1,o2> (MCP_ALLOWED_ORIGINS) Extra allowed browser Origin patterns beyond loopback
  --api-key <token>         (MCP_API_KEY)  Bearer auth for HTTP
  --no-auth                 (MCP_NO_AUTH)  Disable all auth (testing only)
  --tls-cert/--tls-key      (MCP_TLS_CERT / MCP_TLS_KEY)  serve HTTPS directly
  --oauth                   (MCP_OAUTH=true)  Enable OAuth 2.1 + DCR server (HTTP mode)
  --public-origin <url>     (MCP_PUBLIC_ORIGIN / PUBLIC_ORIGIN)  External HTTPS origin for OAuth
  --oauth-data-dir <dir>    (MCP_OAUTH_DATA_DIR)  OAuth state directory (default ~/.local-mcp-server/oauth)
  --oauth-passphrase <str>  (MCP_OAUTH_PASSPHRASE)  Explicit /authorize passphrase
  --oauth-callback <rule>   (MCP_OAUTH_CALLBACKS)  Extra allowed HTTPS callback (repeatable)
  --oauth-rotate-token / --oauth-rotate-passphrase  Rotate OAuth token or passphrase on start
  --temp-tokens-file <file> (MCP_TEMP_TOKENS_FILE)  Temporary HTTP tokens file (managed via `local-mcp-server temp-token mint|list|extend|revoke`)
  --audit-log <file>        (MCP_AUDIT_LOG)  JSONL tool-call audit log (no arguments; rotates at `--audit-log-max-mb`, default 16 MB)
  --allowed-roots <a,b>     (MCP_ALLOWED_ROOTS, default home)  --root <dir> (repeatable)
  --roots-file <file>       (MCP_ROOTS_FILE)  Hot-reloadable JSON { allowedRoots, deniedPaths }
  --deny <dir>              (MCP_DENY_PATHS)  Explicitly deny/block paths (repeatable)
  --tool-groups <g1,g2>     (MCP_TOOL_GROUPS)  Register only selected tool groups
  --disable-tools <t1,t2>   (MCP_DISABLE_TOOLS)  Omit tools by exact name or `*` wildcard (repeatable)
  --read-only               (MCP_READ_ONLY=true)  Read-only mode: expose only read-only tools, block writes & shell
  --allow <pattern>         (MCP_ALLOW_SENSITIVE)  Unblock built-in sensitive pattern (repeatable)
  --no-secret-denylist      (MCP_SECRET_DENYLIST=false)  Disable built-in sensitive-file denylist
  --enable-shell / --disable-shell (MCP_ENABLE_SHELL)
  --shell-mode <full|whitelist>    (MCP_SHELL_MODE, default full)
  --shell-allow <entry>            (MCP_SHELL_ALLOW)  Add whitelist entry (bin or bin:sub1|sub2)
  --shell-allow-file <file>        (MCP_SHELL_ALLOW_FILE)  JSON allowlist overrides
  --no-shape-output / --no-redact-secrets  (MCP_SHAPE_OUTPUT / MCP_REDACT_SECRETS)
  --spill-dir <dir>                (MCP_SPILL_DIR)  Spill dir for long command outputs
  --command-timeout <ms>    (MCP_COMMAND_TIMEOUT)   --max-output <bytes> (MCP_MAX_OUTPUT)
  --env-file <file>         (./.env is auto-loaded in HTTP mode only)
```

In stdio mode stdout carries only JSON-RPC; all logs go to stderr.

## Connecting clients

### stdio: Claude Desktop / Cursor / Gemini CLI / Perplexity

```json
{
  "mcpServers": {
    "local-filesystem": {
      "command": "node",
      "args": ["/abs/path/local-mcp-server/dist/index.js", "--stdio", "/Users/me/projects"]
    }
  }
}
```

(Claude Desktop: `claude_desktop_config.json`; Cursor: `~/.cursor/mcp.json`; Gemini CLI:
`~/.gemini/settings.json`.) If you installed the tarball globally you can use `"command": "local-mcp-server"` instead. GUI apps often don't inherit your shell `PATH`, so prefer absolute paths to `node`.

### HTTP: ChatGPT connectors / Gemini extensions

ChatGPT needs a public **HTTPS** URL:

1. `MCP_API_KEY=... npm start` (or `npm run start:bg` for background; `npm run stop`, `status`, `logs`)
2. `cloudflared tunnel --url http://localhost:8123` (or `--tls-cert`/`--tls-key` behind your own domain)
3. Settings → Connectors → add `https://<tunnel>/mcp` (Streamable HTTP) or `/sse` (legacy SSE)

## Configuration

Copy `.env.example` to `.env` and configure:

```bash
cp .env.example .env
```

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_TRANSPORT` | `http` | `stdio` or `http` |
| `PORT` / `MCP_PORT` | `8123` | HTTP port |
| `MCP_HOST` | `127.0.0.1` | HTTP bind address (`0.0.0.0` = all interfaces) |
| `MCP_ALLOWED_HOSTS` | _(loopback)_ | Extra `Host` header hostnames/wildcards allowed beyond loopback (e.g. `*.trycloudflare.com`) |
| `MCP_ALLOWED_ORIGINS` | _(loopback)_ | Extra browser `Origin` patterns allowed beyond loopback (e.g. `chrome-extension://*`) |
| `MCP_API_KEY` | _(none)_ | Bearer token for auth |
| `MCP_URL_API_KEY` | _(none)_ | Key for `?key=` query auth (Gemini web) |
| `MCP_NO_AUTH` | `false` | Disable all auth (testing only) |
| `MCP_TLS_CERT` / `MCP_TLS_KEY` | _(none)_ | PEM files for native HTTPS |
| `MCP_ALLOWED_ROOTS` | `$HOME` | Comma/semicolon separated allowed paths |
| `MCP_ROOTS_FILE` | _(none)_ | JSON file (`{ allowedRoots, deniedPaths }`) hot-reloaded on edit without restart |
| `MCP_DENY_PATHS` | _(none)_ | Comma/semicolon separated blocked paths (blocked even within roots) |
| `MCP_TOOL_GROUPS` | _(all)_ | Only register selected tool groups (`platform`, `directory`, `file-read`, `file-write`, `file-ops`, `search`, `permissions`, `archive`, `system`, `shell`, `process`, `git`, `network`, `sqlite`) |
| `MCP_DISABLE_TOOLS` | _(none)_ | Comma/semicolon separated tool names or `*` wildcards (e.g. `write_*,*_process`) to hide |
| `MCP_READ_ONLY` | `false` | Read-only mode: expose only read-only inspection tools and block all writes & shell execution |
| `MCP_ENABLE_SHELL` | `true` | Enable/disable shell commands |
| `MCP_COMMAND_TIMEOUT` | `30000` | Command timeout (ms) |
| `MCP_MAX_OUTPUT` | `1048576` | Max output size (bytes) |

## Security

- **DNS-rebinding protection (HTTP)**: Every HTTP request validates `Host` (default loopback + configured `publicOrigin` / concrete bind host; extend via `--allowed-hosts` / `MCP_ALLOWED_HOSTS`) and validates browser `Origin`/`Referer` (default loopback + `publicOrigin`; extend via `--allowed-origins` / `MCP_ALLOWED_ORIGINS`). CORS echoes only allowed origins instead of blanket `*`.
- **Fail-closed network exposure & API key hygiene**: Binding HTTP to a non-loopback address (e.g. `0.0.0.0`) without auth is refused at startup unless `--no-auth` is explicitly passed; weak/placeholder API keys (`change-me`, `your-api-key`, `secret`, etc.) are rejected.
- **Session hardening (Streamable HTTP)**: New sessions require an `initialize` request, concurrent sessions are capped (default 100) with 30-minute idle eviction, and `GET /mcp` with an active session returns `405` (no server-push stream) to avoid `409 Conflict` errors on client reconnects.
- **Read-only mode (`--read-only`)**: Exposes only the 23 pure read-only inspection tools (including `git`, `port_status`, `sqlite_schema`, `sqlite_query`), disables shell/process execution, and blocks all sandbox write resolutions as defense-in-depth
- **Redacted-clobber guard & audit logging**: File write/patch tools refuse to overwrite files containing real secrets with literal `[REDACTED]` placeholders; `--audit-log` writes rotating JSONL call metadata without logging arguments; `temp-token` CLI issues short-lived SHA-256-hashed HTTP tokens with self-revoke (`DELETE /mcp` or `POST /temp-token/revoke-self`)
- **Path sandboxing & `.git` protection**: All file operations are restricted to the allowed roots (relative paths resolve against the first root), and direct writes/patches/moves/deletes inside `.git/**` internals are blocked so Git history stays intact for recovery
- **Bounded scans & early-stop streaming**: `find_files` and `grep` prune heavy build/vendor directories by default (`node_modules`, `target`, `dist`, `build`, `venv`, `__pycache__`, etc.; override via `include_ignored=true`) and enforce visit budgets; `head_file` and ranged `read_file` stop streaming early on files > 1 MB instead of scanning to EOF
- **Built-in secret denylist**: `.env`, `.env.*`, `*.pem`, `*.key`, `.ssh/**`, `.aws/**`, credentials and keystore files are blocked and hidden from directory listings/search by default (selectively unblock via `--allow` / `MCP_ALLOW_SENSITIVE`)
- **Explicit deny list**: Block specific paths even within allowed roots via `--deny` / `MCP_DENY_PATHS` (e.g., `--root /home/user --deny /home/user/secrets` protects `/home/user/secrets` and all subdirectories)
- **Atomic writes & RE2 regex**: File edits use temp-file + permission preservation + atomic rename (`wx` for new files), and regex search/patch runs on linear-time `@adguard/re2-wasm` (immune to ReDoS)
- **Secret redaction & output shaping**: Server API keys, common token formats, and sensitive env vars are redacted from command outputs/errors; oversized command outputs are shaped (head+tail) with raw output spilled read-only to `--spill-dir`
- **Shell whitelist mode (optional)**: `--shell-mode whitelist` runs inspection-first allowlisted commands directly via `execFile` without a shell, rejecting chaining operators and sensitive path arguments
- **Symlink protection**: Symlinks/junctions resolving outside roots are rejected for reads and writes,
  including dangling links whose target would be created; `delete`/`move` act on a link itself, never
  its target; an allowed root itself cannot be deleted or moved
- **Auth**: Optional Bearer token authentication via `MCP_API_KEY` (HTTP); `?key=` query param via `MCP_URL_API_KEY` (Gemini web)
- **OAuth 2.1 + DCR (optional)**: `--oauth` / `MCP_OAUTH=true` enables an OAuth 2.1 Authorization Server with PKCE `S256`, RFC 7591 `/register` (built-in callbacks for Claude, ChatGPT, Grok, Gemini, Notion, ClickUp + `--oauth-callback`), `/authorize` passphrase consent, `/token`, `/revoke`, failure-only rate limiting, and `0600` OAuth state isolation in `Sandbox` & `SecretRedactor`
- **Auth bypass**: `--no-auth` / `MCP_NO_AUTH=true` disables all authentication (development only)
- **Shell safety**: `MCP_ENABLE_SHELL=false` makes `run_command` return `DISABLED`
- **No shell interpolation** for internal commands (archives, df/du): arguments are passed directly
- **Timeouts / output limits** on every spawned process

## Testing

```bash
npm test          # builds, then runs vitest (unit + integration + stdio/HTTP end-to-end)
npm run test:e2e  # builds, then runs the end-to-end tool matrix (test/e2e/matrix.mjs)
npm run typecheck
```

`test/e2e/matrix.mjs` is plain Node (no vitest), so it runs wherever the server runs — copy the
package to a Windows/macOS/container host and run `node test/e2e/matrix.mjs [--expect-kind windows]
[--transport stdio|http|all] [--filter regex] [--json out.json] [--verbose]`. It spawns the built
server over stdio and over HTTP (with an API key), builds a fixture tree in a temp root (unicode,
emoji, spaces, leading dashes, CRLF/BOM/no-newline, binary, 12 MB, >260-char paths, links and
junctions pointing outside, zip-slip/tar-slip archives) and calls **every tool from `tools/list`**
with path, file and command variants — failing if a listed tool has no case. Each case ends as
`pass`, `limitation` (the host cannot do it and the documented structured error/fallback was
asserted, e.g. `zsh` not installed → `DEPENDENCY_MISSING`, file symlinks without Developer Mode →
`PRIVILEGE_REQUIRED`) or `fail`. On WSL it also exercises `C:\` / `c:/` / `\\wsl.localhost\`
paths against a Windows-side temp root, Windows shells via interop and cross-device moves.
CI (`../.github/workflows/ci.yml` at the repo root) runs build, `npm test` and the matrix on Ubuntu, macOS and
Windows with Node 20 and 22.

Tests cover detection for all four platforms with mocked inputs, the adapter factory, a snapshot
proving the tool list is identical for every adapter, Windows/WSL path and command building, the
JS diff against GNU `diff -u`, real tool runs on the host, and (on WSL/Windows) real
PowerShell execution of the Windows adapter's command lines.

```bash
curl http://localhost:8123/health   # status/version only; no config is exposed
```
#   l o c a l - m c p - s e r v e r  
 