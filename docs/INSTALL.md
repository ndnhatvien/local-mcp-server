# Hướng dẫn cài đặt và kết nối client

Tài liệu này hướng dẫn cài `local-mcp-server` trên macOS, Linux, WSL và Windows, chọn transport (stdio hay HTTP) và cấu hình cho từng MCP client phổ biến.

> **Đọc phần [Bảo mật](#6-bảo-mật) trước khi mở server ra Internet.** Server này cho AI **đọc/ghi/xoá file** trong các thư mục được phép và **chạy lệnh shell** (`run_command`) với quyền của user đang chạy nó.

Thông tin về client được tổng hợp vào 2026-10-21. Các client thay đổi giao diện và gói cước khá thường xuyên; chỗ nào đánh dấu **(chưa xác minh)** thì hãy kiểm tra lại tài liệu chính thức được dẫn link.

---

## 1. Cài đặt

### Yêu cầu

- **Node.js 20+** (`engines: >=20`). Muốn dùng `--env-file` thì cần **Node 20.12+** (dùng `process.loadEnvFile`).
- npm đi kèm Node.
- Tuỳ chọn: `zip`/`unzip` hoặc `python3` cho công cụ archive (không bắt buộc: server có sẵn bộ nén zip/tar.gz viết bằng Node.js; Windows dùng bộ này trước, rồi `tar.exe`/PowerShell).

Kiểm tra: `node -v`.

### Cách A: build từ source

```bash
git clone <repo-url> local-mcp-server
cd local-mcp-server
npm install        # script "prepare" tự chạy build
npm run build      # build lại khi cần; output ở dist/
node dist/index.js --help
```

File chạy chính là `dist/index.js`. Client nào cũng có thể trỏ thẳng vào đường dẫn tuyệt đối của file này.

### Cách B: đóng gói tarball, cài global

Package **chưa được publish lên npm registry** (`npm view local-mcp-server` trả về 404). Vì vậy hãy dùng tarball tự build:

```bash
npm pack                                   # tạo local-mcp-server-1.0.0.tgz
npm install -g ./local-mcp-server-1.0.0.tgz
local-mcp-server --version                 # 1.0.0
```

- Tarball đã chứa sẵn `dist/`, nên nếu npm 11 cảnh báo `allow-scripts ... (prepare: npm run build)` thì có thể bỏ qua.
- Không muốn cài vào prefix hệ thống thì dùng `npm install -g --prefix ~/.local ./local-mcp-server-1.0.0.tgz` (binary nằm ở `~/.local/bin/local-mcp-server`).

### Cách C: `npx`

```bash
npx -y --package=/abs/path/local-mcp-server-1.0.0.tgz local-mcp-server --stdio ~/projects
```

> Lưu ý: **không** chạy `npx -y local-mcp-server` (không kèm `--package`): lệnh này sẽ tải package **cùng tên từ npm registry**. Hiện package này chưa tồn tại trên registry, nên lệnh sẽ lỗi. Nếu sau này có người khác đăng ký tên đó, lệnh sẽ chạy **code của họ**. Khi chưa tự publish thì hãy dùng đường dẫn tarball hoặc `node /abs/path/dist/index.js`.

### Ghi chú theo hệ điều hành

| OS | Ghi chú |
|---|---|
| **macOS** | Cài Node bằng `brew install node` hoặc nvm. App GUI (Claude Desktop, Cursor...) **không đọc `PATH` của shell**, nên nếu cài bằng nvm hãy dùng đường dẫn tuyệt đối tới `node` (`which node`). |
| **Ubuntu/Linux** | Bản `nodejs` trong apt thường cũ, nên dùng NodeSource hoặc nvm. Có thể cần `sudo apt install zip unzip`. |
| **WSL** | Cài Node **bên trong** WSL (không dùng Node của Windows qua `/mnt/c`). Đường dẫn Windows như `C:\Users\me` được chấp nhận ở `--root` (tự map sang `/mnt/c/Users/me`). Xem [mục 5](#5-wsl--client-trên-windows). |
| **Windows (PowerShell)** | Cài Node bằng `winget install OpenJS.NodeJS.LTS`. Trong file cấu hình JSON phải escape backslash (`"C:\\Users\\me\\projects"`) hoặc dùng `/`. Nếu client không tìm thấy `npx` thì dùng `"command": "npx.cmd"` hoặc `cmd /c npx ...`. Shell mặc định của `run_command` là PowerShell 5. |

Ví dụ trên Windows PowerShell:

```powershell
cd C:\src\local-mcp-server
npm install
node dist\index.js --stdio C:\Users\me\projects
# HTTP, chỉ nghe localhost:
$env:MCP_API_KEY = "doi-thanh-chuoi-ngau-nhien"
node dist\index.js --http --host 127.0.0.1 --root C:\Users\me\projects
```

### Tham số CLI / biến môi trường

Thứ tự ưu tiên: **CLI flag > biến môi trường > mặc định**. Ở chế độ HTTP, server tự nạp `./.env` từ thư mục hiện tại. Ở chế độ stdio thì không; muốn nạp thì dùng `--env-file <file>`.

| Flag | Env | Mặc định | Ý nghĩa |
|---|---|---|---|
| `--transport stdio\|http` (`-t`), `--stdio`, `--http` | `MCP_TRANSPORT` | `http` | Transport (`sse`, `streamable-http` là alias của `http`) |
| `--port <n>` (`-p`) | `MCP_PORT`, `PORT` | `8123` | Cổng HTTP (`0` = cổng ngẫu nhiên) |
| `--host <addr>` | `MCP_HOST` | `127.0.0.1` | Địa chỉ bind (`0.0.0.0` = mọi interface) |
| `--api-key <token>` | `MCP_API_KEY` | (tắt) | Bắt buộc header `Authorization: Bearer <token>` |
| `--tls-cert <f>` + `--tls-key <f>` | `MCP_TLS_CERT`, `MCP_TLS_KEY` | (tắt) | Phục vụ HTTPS trực tiếp (phải có cả hai) |
| `--allowed-roots a,b`, `--root <dir>` (lặp được), đối số vị trí | `MCP_ALLOWED_ROOTS` | thư mục home | Các thư mục được phép truy cập (ngăn bằng `,` hoặc `;`) |
| `--enable-shell` / `--disable-shell` | `MCP_ENABLE_SHELL` | bật | Bật/tắt `run_command` |
| `--command-timeout <ms>` | `MCP_COMMAND_TIMEOUT` | `30000` | Timeout cho lệnh |
| `--max-output <bytes>` | `MCP_MAX_OUTPUT` | `1048576` | Giới hạn output |
| `--env-file <file>` | | | Nạp file env (Node 20.12+) |

Lưu ý: nếu đã truyền `--root` hoặc đối số vị trí thì `MCP_ALLOWED_ROOTS` bị **bỏ qua** (còn `--allowed-roots` thì được gộp chung với chúng).

### Endpoint HTTP

| Đường dẫn | Mục đích |
|---|---|
| `POST/GET/DELETE /mcp` | **Streamable HTTP** (dùng cái này). `GET /mcp` không có `mcp-session-id` sẽ được xử lý như SSE legacy. |
| `GET /sse` + `POST /messages?sessionId=...` | SSE legacy (HTTP+SSE, spec 2024-11-05) |
| `POST /` | Cũng nhận Streamable HTTP. `GET /` trả về thông tin server, hoặc SSE nếu `Accept: text/event-stream`. |
| `GET /health` | Health check, **không yêu cầu auth**. Chỉ trả về `status`, `server`, `version` (không lộ cấu hình). |

---

## 2. Chọn transport

- **stdio**: client tự khởi chạy server như một tiến trình con trên cùng máy. Không mở cổng, không cần auth. Nên dùng cho mọi client desktop/IDE chạy local.
- **HTTP (Streamable HTTP)**: server chạy riêng, client kết nối qua URL. Dùng khi client chạy trên **cloud của vendor** (ChatGPT, Gemini app, Perplexity web, Claude custom connector), khi client ở máy khác, hoặc khi client trên Windows cần nối tới server trong WSL.

| Client | stdio | HTTP `/mcp` | Cần HTTPS public? | Auth với server này |
|---|---|---|---|---|
| Claude Desktop (file config) | Có | Qua `mcp-remote` | Không | Không cần (stdio) |
| Claude custom connector (claude.ai/Desktop/mobile) | Không | Có | **Có** | Fixed header (Bearer) hoặc no-auth |
| Claude Code | Có | Có | Không | `--header` Bearer |
| Cursor | Có | Có | Không | `headers` |
| VS Code Copilot | Có | Có | Không | `headers` + `inputs` |
| Windsurf / Devin Desktop | Có | Có (`serverUrl`) | Không | `headers` |
| Gemini CLI / Antigravity CLI | Có | Có | Không | `headers` |
| Gemini app (gemini.google.com) | Không | Có | **Có** | Chỉ OAuth/no-auth (**không gửi được API key tĩnh**) |
| ChatGPT (Developer mode) | Không | Có | **Có** | Chỉ OAuth/no-auth (**không gửi được API key tĩnh**) |
| Perplexity Mac app | Có (cần PerplexityXPC) | | Không | Không cần |
| Perplexity web (remote connector) | Không | Có | **Có** | API Key / None / OAuth |
| LM Studio | Có | Có | Không | `headers` |

Server này chỉ hỗ trợ **Bearer token tĩnh** (`--api-key`), không có OAuth. Với ChatGPT và Gemini app, như vậy chỉ còn chế độ **no-auth**, nên phải áp dụng các biện pháp ở [mục 6](#6-bảo-mật).

Trong các ví dụ dưới đây, `/abs/path/local-mcp-server` là thư mục checkout, `/Users/me/projects` là thư mục cho phép truy cập. Hãy thay bằng đường dẫn của bạn.

---

## 3. Cấu hình từng client

### 3.1 Claude Desktop

File `claude_desktop_config.json` (Settings → Developer → Edit Config). Sau khi sửa, **thoát hẳn app rồi mở lại**.

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json` **(chưa xác minh**, không có trong trang chính thức)
- Log: macOS `~/Library/Logs/Claude/mcp*.log`, Windows `%APPDATA%\Claude\logs\mcp*.log`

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

Windows native:

```json
{
  "mcpServers": {
    "local-filesystem": {
      "command": "node",
      "args": ["C:\\src\\local-mcp-server\\dist\\index.js", "--stdio", "C:\\Users\\me\\projects"]
    }
  }
}
```

Muốn nối file config này tới một server HTTP thì dùng shim (**chưa xác minh** file này có nhận trực tiếp `url` hay không):
`"command": "npx", "args": ["-y", "mcp-remote", "http://localhost:8123/mcp", "--header", "Authorization: Bearer ${MCP_API_KEY}"]`.

**Custom connector** (claude.ai web/Desktop/mobile): Pro/Max vào Customize → Connectors → + → Add custom connector. Team/Enterprise thì Owner thêm trong Organization settings → Connectors. Gói Free được tối đa 1 connector. Anthropic kết nối **từ cloud của họ**, nên cần URL HTTPS public (xem [mục 4](#4-mở-https-cho-client-cloud)). Connector hỗ trợ "fixed request headers", nên có thể đặt `Authorization: Bearer <MCP_API_KEY>`.

Nguồn: <https://modelcontextprotocol.io/docs/develop/connect-local-servers>, <https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp>

### 3.2 Claude Code

```bash
# stdio (các option đứng trước tên, mọi thứ sau -- là lệnh chạy server)
claude mcp add --transport stdio local-fs --scope user -- \
  node /abs/path/local-mcp-server/dist/index.js --stdio /Users/me/projects

# HTTP
claude mcp add --transport http local-fs http://localhost:8123/mcp \
  --header "Authorization: Bearer $MCP_API_KEY"

claude mcp list      # kiểm tra; trong phiên làm việc dùng /mcp
```

Scope: `local` (mặc định, lưu trong `~/.claude.json` theo project), `project` (`.mcp.json` ở root repo, dùng chung cho cả team), `user` (`~/.claude.json`). Trên Windows native, server dạng npx chạy qua `cmd /c npx ...` **(chưa xác minh)**.
Nguồn: <https://code.claude.com/docs/en/mcp>

### 3.3 Cursor

Global: `~/.cursor/mcp.json` (Windows `%USERPROFILE%\.cursor\mcp.json`). Theo project: `.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "local-fs": {
      "type": "stdio",
      "command": "node",
      "args": ["/abs/path/local-mcp-server/dist/index.js", "--stdio", "${workspaceFolder}"]
    },
    "local-fs-http": {
      "url": "http://localhost:8123/mcp",
      "headers": { "Authorization": "Bearer ${env:MCP_API_KEY}" }
    }
  }
}
```

Nguồn: <https://cursor.com/docs/context/mcp>

### 3.4 VS Code + GitHub Copilot

Workspace: `.vscode/mcp.json` (key là **`servers`**, không phải `mcpServers`). User: lệnh "MCP: Open User Configuration". Đường dẫn file user (**chưa xác minh**): macOS `~/Library/Application Support/Code/User/mcp.json`, Windows `%APPDATA%\Code\User\mcp.json`, Linux `~/.config/Code/User/mcp.json`.

```json
{
  "inputs": [
    { "type": "promptString", "id": "mcp-key", "description": "MCP API key", "password": true }
  ],
  "servers": {
    "local-fs": {
      "type": "stdio",
      "command": "node",
      "args": ["/abs/path/local-mcp-server/dist/index.js", "--stdio", "${workspaceFolder}"]
    },
    "local-fs-http": {
      "type": "http",
      "url": "http://localhost:8123/mcp",
      "headers": { "Authorization": "Bearer ${input:mcp-key}" }
    }
  }
}
```

Với Copilot Business/Enterprise, tổ chức phải bật policy **"MCP servers in Copilot"**. Khi mở VS Code ở cửa sổ **WSL remote**, server stdio chạy luôn trong WSL, không cần wrapper.
Nguồn: <https://code.visualstudio.com/docs/copilot/customization/mcp-servers>, <https://code.visualstudio.com/docs/agents/reference/mcp-configuration>, <https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-mcp-usage/configure-mcp-server-access>

### 3.5 Windsurf (nay là Devin Desktop)

Theo tài liệu hiện tại: macOS/Linux `~/.config/devin/mcp_config.json`, Windows `%APPDATA%\devin\mcp_config.json`. Bản cũ dùng `~/.codeium/windsurf/mcp_config.json` (Windows `%USERPROFILE%\.codeium\windsurf\mcp_config.json`). **Chưa xác minh** được bản cài của bạn đọc file nào. Agent mới "Devin Local" có thể dùng file cấu hình của Devin CLI.

```json
{
  "mcpServers": {
    "local-fs": {
      "command": "node",
      "args": ["/abs/path/local-mcp-server/dist/index.js", "--stdio", "/Users/me/projects"]
    },
    "local-fs-http": {
      "serverUrl": "http://localhost:8123/mcp",
      "headers": { "Authorization": "Bearer ${env:MCP_API_KEY}" }
    }
  }
}
```

Tổng số tool tối đa là 100 (server này có 33). Team admin có thể giới hạn bằng allowlist.
Nguồn: <https://docs.devin.ai/desktop/cascade/mcp>, <https://docs.devin.ai/desktop/devin-desktop-faq>

### 3.6 Gemini CLI / Antigravity CLI

Gemini CLI đã được thay bằng Antigravity CLI cho tài khoản miễn phí/Google One (từ 18/06/2026).

**Gemini CLI**: `~/.gemini/settings.json` (Windows `%USERPROFILE%\.gemini\settings.json`), hoặc `.gemini/settings.json` theo project.

```json
{
  "mcpServers": {
    "local-fs": {
      "command": "node",
      "args": ["/abs/path/local-mcp-server/dist/index.js", "--stdio", "/Users/me/projects"]
    },
    "local-fs-http": {
      "httpUrl": "http://localhost:8123/mcp",
      "headers": { "Authorization": "Bearer YOUR_KEY" }
    }
  }
}
```

Hoặc thêm bằng lệnh: `gemini mcp add -s user -t http -H "Authorization: Bearer YOUR_KEY" local-fs http://localhost:8123/mcp`.
Với Gemini CLI, `httpUrl` là Streamable HTTP còn `url` là SSE.

**Antigravity CLI/IDE**: global `~/.gemini/config/mcp_config.json`, workspace `.agents/mcp_config.json`. Chỉ nhận **`serverUrl`** (không nhận `url`/`httpUrl`):

```json
{
  "mcpServers": {
    "local-fs": { "command": "node", "args": ["/abs/path/local-mcp-server/dist/index.js", "--stdio", "/Users/me/projects"] },
    "local-fs-http": { "serverUrl": "http://localhost:8123/mcp", "headers": { "Authorization": "Bearer YOUR_KEY" } }
  }
}
```

Nguồn: <https://geminicli.com/docs/tools/mcp-server/>, <https://antigravity.google/docs/mcp?tab=cli>

### 3.7 Gemini app (gemini.google.com): custom app

Điều kiện: **18+, ở Mỹ, tài khoản Google cá nhân** (không dùng được tài khoản công ty/trường học), **bật Keep Activity** (nếu tắt, custom app sẽ âm thầm không hoạt động), chỉ hỗ trợ tiếng Anh, thao tác trên web desktop.

Các bước: Settings → **Connected Apps** → Custom apps → **Add a custom app** → nhập `https://<public-host>/mcp`. Server này không có Dynamic Client Registration (không có OAuth), nên dùng no-auth. Sau khi thêm thì gọi bằng `@` trong chat (cả trên app mobile). Gemini yêu cầu xác nhận thủ công cho các thao tác ghi.

- Bắt buộc dùng HTTPS public. Gemini không gửi được Bearer tĩnh, **nên phải xem [mục 6](#6-bảo-mật)**.
- Transport (có hỗ trợ SSE không) **chưa xác minh**, nên dùng `/mcp`. App Gemini cho Mac chưa có cách thêm MCP được ghi trong tài liệu **(chưa xác minh)**.
- Gemini Enterprise Business: chỉ hỗ trợ Streamable HTTP (không SSE), cần chứng chỉ TLS từ CA công khai.

Nguồn: <https://support.google.com/gemini/answer/17209137>, <https://docs.cloud.google.com/gemini/enterprise/docs/connectors/custom-mcp-server/set-up-custom-mcp-server>

### 3.8 ChatGPT (Developer mode)

1. Chạy server HTTP và mở tunnel HTTPS ([mục 4](#4-mở-https-cho-client-cloud)).
2. ChatGPT web: Settings → **Apps** → Advanced settings → bật **Developer mode** → **Create app**, điền tên và MCP server URL `https://<public-host>/mcp` (Streamable HTTP), chọn auth.
3. Trong từng cuộc chat, bật app ở menu **+** (hoặc `@mention`). Chỉ bật trong Settings là chưa đủ.

Có thêm luồng mới qua chatgpt.com/plugins → Add custom MCP server (public endpoint hoặc OpenAI Secure MCP Tunnel). Luồng này được cho là dành cho Business/Enterprise/Edu **(chưa xác minh)**.

**Giới hạn auth:** ChatGPT chỉ hỗ trợ **OAuth 2.1** (CIMD/DCR, PKCE S256) hoặc **no-auth**, và **không gửi được API key/Bearer tĩnh**. Vài blog có nhắc tới tuỳ chọn "Token" nhưng thông tin này mâu thuẫn **(chưa xác minh)**. Server này không có OAuth, nên với ChatGPT bạn phải chạy **không `--api-key`**. Khi đó **bắt buộc** áp dụng các biện pháp ở [mục 6](#6-bảo-mật).

Gói cước: Developer mode có trên web cho Plus/Pro/Business/Enterprise/Edu, không có cho Free. Plus/Pro có được thao tác ghi hay chỉ đọc thì **chưa xác minh**. Ứng dụng desktop **chưa xác minh**.
Nguồn: <https://developers.openai.com/apps-sdk/deploy/connect-chatgpt>, <https://developers.openai.com/apps-sdk/build/auth>, <https://help.openai.com/en/articles/12584461>

### 3.9 Perplexity

**Mac app (stdio):** dùng bản trên Mac App Store và cài helper **PerplexityXPC** (app chạy trong sandbox nên không tự spawn tiến trình được), rồi khởi động lại app. Vào Settings → Connectors → Add Connector → tab *Simple*: nhập tên và lệnh đầy đủ

```text
/opt/homebrew/bin/node /abs/path/local-mcp-server/dist/index.js --stdio /Users/me/projects
```

Chờ trạng thái "Running", rồi bật connector ở mục *Sources* trên màn hình chính. App Windows/Linux chưa thấy hỗ trợ MCP local **(chưa xác minh)**.

**Remote connector (web):** Plugins/Customize → Connectors → Add custom → Add MCP connector → **Remote**: nhập URL **HTTPS** `https://<public-host>/mcp`, transport Streamable HTTP, auth **API Key** (giá trị là `MCP_API_KEY`; cách Perplexity gửi header **chưa xác minh**, nếu bị 401/403 thì xem log server). Có thể thêm header Cloudflare Access (`CF-Access-Client-Id`/`CF-Access-Client-Secret`). Với Enterprise, admin phải bật "Allow members to add custom connectors". Gói cước (Pro/Max/Enterprise) **chưa xác minh**.
Nguồn: <https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors>, <https://9to5mac.com/2025/07/25/perplexity-for-mac-now-supports-mcp-and-you-should-check-it-out/>

### 3.10 LM Studio (>= 0.3.17)

File `~/.lmstudio/mcp.json` (Windows `%USERPROFILE%\.lmstudio\mcp.json`). Có thể sửa trong app: sidebar phải → Program → Install → Edit mcp.json.

```json
{
  "mcpServers": {
    "local-fs": {
      "command": "node",
      "args": ["/abs/path/local-mcp-server/dist/index.js", "--stdio", "/Users/me/projects"]
    },
    "local-fs-http": {
      "url": "http://localhost:8123/mcp",
      "headers": { "Authorization": "Bearer YOUR_KEY" }
    }
  }
}
```

Danh sách transport và OAuth chưa được ghi rõ trong tài liệu **(chưa xác minh)**.
Nguồn: <https://lmstudio.ai/docs/app/mcp>

---

## 4. Mở HTTPS cho client cloud

Dùng cho ChatGPT, Gemini app, Perplexity web và Claude custom connector. Chạy server **chỉ nghe localhost**, rồi để tunnel đứng phía trước:

```bash
local-mcp-server --http --host 127.0.0.1 --port 8123 \
  --disable-shell --root ~/projects/chi-thu-muc-can-thiet
```

URL đưa cho client là `https://<public-host>/mcp`.

**Cloudflare quick tunnel** (không cần tài khoản; URL đổi sau mỗi lần chạy; **không hỗ trợ SSE**, nên dùng `/mcp`):

```bash
cloudflared tunnel --url http://localhost:8123
```

Nếu cần URL cố định và kiểm soát truy cập bằng Cloudflare Access, dùng named tunnel:

```bash
cloudflared tunnel login
cloudflared tunnel create mcp
cloudflared tunnel route dns mcp mcp.example.com
cloudflared tunnel run --url http://localhost:8123 mcp
```

**ngrok:**

```bash
ngrok config add-authtoken <TOKEN>
ngrok http 8123
ngrok http 8123 --url=<ten-ban>.ngrok-free.app   # domain tĩnh miễn phí
```

**Tailscale Funnel** (client >= 1.52; tailnet policy cần cấp `funnel` nodeAttr):

```bash
tailscale funnel --bg 8123     # https://<may>.<tailnet>.ts.net
tailscale funnel status
tailscale funnel reset         # tắt
```

Nếu chỉ cần truy cập từ các máy trong tailnet (không public) thì dùng `tailscale serve --bg 8123`. Cách này an toàn hơn Funnel.

**HTTPS trực tiếp** (khi bạn có domain và chứng chỉ riêng): `--tls-cert fullchain.pem --tls-key privkey.pem`.

Nếu dùng WSL2: `localhost` được forward sang Windows, nên tunnel chạy trong WSL hay trên Windows đều được.

Nguồn: <https://tailscale.com/kb/1311/funnel>, <https://developers.openai.com/apps-sdk/deploy/connect-chatgpt>

---

## 5. WSL ↔ client trên Windows

App Windows (Claude Desktop, Cursor, Windsurf, LM Studio, VS Code ở cửa sổ thường) khởi chạy `command` theo kiểu Windows. Lệnh `node` khi đó là Node của Windows, còn các đường dẫn `/home/...` không tồn tại phía Windows. Có hai cách xử lý.

**Cách 1: gọi qua `wsl.exe`** (đã thử trên máy này với `cmd.exe /c wsl.exe ...` và nhận được phản hồi initialize):

```json
{
  "mcpServers": {
    "local-fs-wsl": {
      "command": "wsl.exe",
      "args": [
        "-d", "Ubuntu", "-e",
        "/usr/bin/node",
        "/home/<user>/local-mcp-server/dist/index.js",
        "--stdio", "/home/<user>/projects"
      ]
    }
  }
}
```

- `-e` chạy binary trực tiếp, không qua shell, nên **phải dùng đường dẫn tuyệt đối tới node** (lấy bằng `which node` trong WSL). Tên distro xem bằng `wsl -l -v`.
- **nvm**: node không có trong `PATH` khi không phải login shell. Dùng đường dẫn đầy đủ `/home/<user>/.nvm/versions/node/vXX.Y.Z/bin/node`, hoặc
  `"args": ["-d", "Ubuntu", "--", "bash", "-lc", "node /home/<user>/local-mcp-server/dist/index.js --stdio"]`.
  Cách `bash -lc` sẽ chạy `.profile`/`.bashrc`. File nào **in ra stdout** (banner, echo) sẽ làm hỏng luồng JSON-RPC, nên ưu tiên `-e`.
- **Biến môi trường**: biến trong khối `env` của client **không tự truyền vào WSL**. Muốn truyền thì khai báo thêm `WSLENV`:
  `"env": { "MCP_COMMAND_TIMEOUT": "60000", "WSLENV": "MCP_COMMAND_TIMEOUT/u" }`. Mỗi client xử lý việc này có thể khác nhau **(chưa xác minh)**. Đơn giản hơn là truyền bằng flag (`--command-timeout 60000`).
- Lần đầu khởi động VM WSL có thể chậm và vượt timeout của client ("server disconnected"). Thử mở lại client.

**Cách 2: HTTP qua localhost.** Chạy server trong WSL, rồi trỏ client Windows tới `http://localhost:8123/mcp` (WSL2 tự forward localhost; đã thử `Invoke-WebRequest http://localhost:<port>/health` từ PowerShell và nhận 200):

```bash
# trong WSL
MCP_API_KEY=... local-mcp-server --http --host 127.0.0.1 --root ~/projects
```

Mặc định server đã bind `127.0.0.1`. Nếu Windows không truy cập được (tuỳ cấu hình mạng WSL), dùng chế độ mirrored networking, hoặc bind `0.0.0.0` **kèm `--api-key`**.

VS Code/Cursor mở ở **cửa sổ WSL remote** thì chạy stdio trực tiếp trong WSL, không cần cả hai cách trên.

---

## 6. Bảo mật

Server này cho phép **ghi/xoá file, đổi quyền, giải nén archive và chạy lệnh tuỳ ý** (`run_command`) với quyền của user đang chạy nó. Ai truy cập được endpoint là có quyền tương đương một shell trên máy bạn, trong phạm vi các thư mục được phép. Prompt injection (từ file hoặc trang web mà AI đọc được) cũng có thể lợi dụng các quyền này.

Những điểm cần lưu ý ở cấu hình mặc định:

- `--host` mặc định là `127.0.0.1` (chỉ máy local). Nếu đổi sang `0.0.0.0` mà không có `--api-key`, server chỉ in cảnh báo rồi vẫn chạy.
- Shell **bật** sẵn. Allowed roots mặc định là **toàn bộ thư mục home** (gồm cả `~/.ssh`, token cloud, cấu hình trình duyệt...).
- `/health` không yêu cầu auth nhưng chỉ trả về status/version.

Khuyến nghị:

1. **Dùng stdio** bất cứ khi nào client hỗ trợ, để không phải mở cổng nào.
2. Với HTTP, luôn chạy **`--host 127.0.0.1`**, và bật **`--api-key`** với chuỗi ngẫu nhiên dài:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
3. **Thu hẹp `--allowed-roots`/`--root`** về đúng thư mục dự án cần dùng, không để mặc định là home.
4. Khi mở qua tunnel **không có auth** (ChatGPT, Gemini app không gửi được key tĩnh), **bắt buộc**:
   - `--disable-shell` (khi đó `run_command` trả lỗi `DISABLED`);
   - chỉ một thư mục root nhỏ, không chứa bí mật; nếu được thì dùng một bản sao riêng;
   - `--host 127.0.0.1` phía sau tunnel;
   - kiểm soát truy cập **ở tầng tunnel**: Cloudflare Access (Perplexity gửi được header service token), `tailscale serve` thay cho Funnel, hoặc OpenAI Secure MCP Tunnel;
   - URL tunnel không phải là bí mật: quick tunnel và URL ngrok có thể bị quét hoặc lộ qua log.
5. **Tắt server và tunnel khi không dùng** (`Ctrl+C`, `npm run stop`, `tailscale funnel reset`). Đừng để chạy nền lâu dài.
6. Không commit file `.env` chứa `MCP_API_KEY`. Đổi key ngay khi nghi bị lộ.
7. Thường xuyên xem log request: server log mọi request (method, path, status) ra stderr.

Ví dụ cấu hình "an toàn tối thiểu" cho ChatGPT:

```bash
local-mcp-server --http --host 127.0.0.1 --port 8123 \
  --disable-shell --root ~/mcp-sandbox
cloudflared tunnel --url http://localhost:8123
# xong việc: Ctrl+C cả hai
```

---

## 7. Kiểm tra và xử lý sự cố

### Kiểm tra nhanh

```bash
local-mcp-server --version
curl http://localhost:8123/health                       # luôn mở, chỉ trả về status/version
curl -i -X POST http://localhost:8123/mcp -H 'Content-Type: application/json' -d '{}'
# có --api-key: không header -> 401 "Missing Authorization header"; sai key -> 403 "Invalid API key"
```

Gửi initialize bằng curl, có Bearer:

```bash
curl -s -D - -X POST http://localhost:8123/mcp \
  -H "Authorization: Bearer $MCP_API_KEY" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
# lấy header mcp-session-id rồi gửi tiếp notifications/initialized, tools/list... kèm header đó
```

Kiểm tra stdio:

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' \
  | node dist/index.js --stdio ~/projects
```

**MCP Inspector:**

```bash
npm run inspector                                        # stdio, từ thư mục source
npx @modelcontextprotocol/inspector node dist/index.js --stdio ~/projects
npx @modelcontextprotocol/inspector                     # rồi nhập URL http://localhost:8123/mcp + header Authorization
```

Sau khi kết nối, gọi tool **`get_platform_info`** để biết server nhận diện nền tảng là gì (`macos`/`linux`/`wsl`/`windows`), shell nào có sẵn, allowed roots và trạng thái shell.

### Lỗi thường gặp

| Triệu chứng | Nguyên nhân / cách xử lý |
|---|---|
| Client stdio báo lỗi parse JSON hoặc "server disconnected" ngay lúc khởi động | **Stdout bị ô nhiễm**. Server chỉ ghi log ra stderr, nhưng wrapper (`bash -lc` với `.bashrc` có echo, banner nvm, `npx` hỏi cài đặt) có thể in ra stdout. Hãy dùng `node` với đường dẫn tuyệt đối, `npx -y`, hoặc `wsl.exe -e`. |
| `spawn node ENOENT` / không tìm thấy `npx` | App GUI không dùng `PATH` của shell. Ghi đường dẫn tuyệt đối tới `node`. Trên Windows dùng `npx.cmd`. |
| `npx -y local-mcp-server` báo 404 | Package chưa có trên npm. Dùng tarball hoặc `node dist/index.js` ([mục 1](#cách-c-npx)). |
| `EADDRINUSE` | Cổng 8123 đang bị chiếm. Đổi bằng `--port`, hoặc chạy `npm run status`/`npm run stop` nếu đang chạy nền bằng `npm run start:bg`. |
| 401 / 403 | Thiếu header hoặc sai token. Header phải đúng dạng `Authorization: Bearer <token>`. |
| `400 No active session` | Gửi `GET /mcp` kèm `mcp-session-id` cũ sau khi server đã restart. Client cần initialize lại. |
| `ACCESS_DENIED` khi đọc/ghi file | Đường dẫn nằm ngoài allowed roots (hoặc symlink trỏ ra ngoài). Thêm `--root`. Đường dẫn tương đối được tính theo root đầu tiên. |
| `run_command` trả `DISABLED` | Đang chạy với `--disable-shell` hoặc `MCP_ENABLE_SHELL=false`. |
| Biến trong `.env` không có tác dụng ở stdio | `.env` chỉ được tự nạp ở chế độ HTTP (và theo thư mục hiện tại). Với stdio, dùng `--env-file /abs/.env` hoặc khối `env` của client. |
| `Invalid transport` / `Both --tls-cert and --tls-key ...` | Kiểm tra lại flag. TLS cần đủ cả cert và key. |
| ChatGPT/Gemini không kết nối được | URL phải là HTTPS public và có đuôi `/mcp`. Server không được bật `--api-key` (các client này không gửi được key tĩnh). Kiểm tra log server xem request có tới không. |
| Cloudflare quick tunnel với `/sse` bị treo | Quick tunnel không hỗ trợ SSE. Dùng `/mcp`. |
