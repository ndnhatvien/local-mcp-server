# Hướng dẫn dùng local-mcp-server với MCP SuperAssistant G

[MCP SuperAssistant G](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G) là Chrome extension làm MCP client cho Gemini Web và Google AI Studio. Repo này là MCP server cung cấp công cụ đọc, sửa, tìm kiếm tệp và chạy lệnh. Hai chương trình chạy riêng, kết nối qua giao thức MCP.

## 1. Chọn cách kết nối

| Cách | Đường đi | Phù hợp khi |
|---|---|---|
| **A. Proxy + stdio (khuyên dùng)** | Extension → proxy SSE → server stdio | Muốn bắt đầu dễ dàng, không lưu API key trong extension |
| **B. HTTP trực tiếp** | Extension → server `/mcp` | Muốn ít tiến trình hơn và chấp nhận đặt khóa trong URL extension |

Chỉ cần làm **một** trong hai cách. Các URL `127.0.0.1` dưới đây áp dụng khi Chrome extension và server chạy trên cùng máy. Với WSL hoặc máy khác, đọc [hướng dẫn cài đặt](INSTALL.md) trước khi đổi địa chỉ.

## 2. Chuẩn bị chung

### Cài và build server

Yêu cầu Node.js **20+** và npm. Trên Windows, mở PowerShell:

```powershell
cd D:\MCP\local-mcp-main\local-mcp-server
node --version
npm ci
npm run build
node dist\index.js --version
```

Trên macOS/Linux, thay `cd` bằng đường dẫn repo của bạn và dùng `node dist/index.js --version`. `npm ci` cần mạng để tải dependency; nếu đã cài dependency, chỉ cần `npm run build`.

Chọn thư mục dự án **đã tồn tại** mà AI được phép thao tác. Trong ví dụ, thư mục đó là `D:/MCP/my-project`. Thay bằng đường dẫn tuyệt đối của bạn ở mọi bước; đừng dùng toàn bộ thư mục home nếu chỉ cần một dự án.

### Cài Chrome extension

1. Tải bản `.zip` từ [GitHub Releases](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases) và giải nén vào thư mục cố định. File `manifest.json` nằm ngay trong thư mục đã giải nén.
2. Mở `chrome://extensions/`, bật **Developer mode**, nhấn **Load unpacked** và chọn thư mục chứa `manifest.json`.
3. Nếu đang bật một bản MCP SuperAssistant khác, hãy tắt nó để tránh hai extension cùng xử lý trang.
4. Mở Gemini Web hoặc Google AI Studio; tải lại tab nếu tab đã mở trước khi cài. Tìm nút **MCP** cạnh ô nhập hoặc trong sidebar.

Xem [hướng dẫn cài extension gốc](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/blob/custom/README.en.md#install-in-chrome) nếu giao diện Chrome thay đổi.

## 3. Cách A: Proxy + stdio

Proxy mở cổng SSE cho extension và tự khởi chạy server qua stdio. Với cách này, **không cần chạy `npm start`** cho server.

### Tạo `mcp-config.json`

Tạo file `mcp-config.json` trong thư mục bạn quản lý cấu hình. Ví dụ Windows:

```json
{
  "mcpServers": {
    "local-filesystem": {
      "command": "node",
      "args": [
        "D:/MCP/local-mcp-main/local-mcp-server/dist/index.js",
        "--stdio",
        "--root",
        "D:/MCP/my-project",
        "--disable-shell"
      ]
    }
  }
}
```

Đổi hai đường dẫn thành đường dẫn thật. Trên macOS/Linux, dùng đường dẫn POSIX, ví dụ `/home/me/local-mcp-server/dist/index.js` và `/home/me/projects/my-project`. Dấu `/` trong đường dẫn Windows giúp JSON dễ đọc và không phải escape `\\`.

`--disable-shell` là cấu hình thử ban đầu: AI dùng được công cụ tệp nhưng chưa chạy được lệnh. Xem [mục 6](#6-cho-ai-chạy-lệnh-khi-cần) nếu cần build/test bằng AI.

### Chạy proxy và kết nối

Mở terminal tại thư mục chứa `mcp-config.json` và giữ terminal này mở:

```bash
npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ./mcp-config.json --outputTransport sse --port 3006
```

Lần đầu `npx` cần tải proxy từ npm. Lệnh và phiên bản proxy theo [README của extension](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/blob/custom/README.en.md#3-connect-an-mcp-server).

Trong sidebar của extension, mở **Connection**, chọn **SSE**, điền **Server URI** `http://127.0.0.1:3006/sse`, rồi nhấn **Connect**. Khi trạng thái là **Connected**, mở tab **Tools** và kiểm tra có `get_platform_info`, `list_directory`, `read_file`.

## 4. Cách B: HTTP trực tiếp

Server cung cấp Streamable HTTP ở `/mcp`. Mã transport hiện tại của extension tạo kết nối từ URL nhưng chưa truyền custom headers vào MCP SDK. Vì vậy, khi dùng trực tiếp, hãy đặt **`MCP_URL_API_KEY`** và nối `?key=` vào URL; chỉ đặt `MCP_API_KEY` sẽ khiến extension gặp `401`.

### Cấu hình và chạy server

Nếu repo đã có `.env`, **sửa file hiện có**, không ghi đè. Nếu chưa có, sao chép `.env.example` thành `.env`. Đặt ít nhất các biến sau, thay root và khóa bằng giá trị của bạn:

```dotenv
MCP_TRANSPORT=http
MCP_HOST=127.0.0.1
PORT=8123
MCP_ALLOWED_ROOTS=D:/MCP/my-project
MCP_URL_API_KEY=PASTE_RANDOM_KEY_HERE
MCP_ALLOWED_ORIGINS=chrome-extension://*
MCP_ENABLE_SHELL=false
```

Tạo khóa ngẫu nhiên bằng Node.js rồi dán kết quả vào `.env`:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Không đưa `.env` vào Git. Server chỉ tự nạp `.env` từ **thư mục làm việc hiện tại** khi chạy HTTP; hãy chạy tại thư mục repo:

```powershell
cd D:\MCP\local-mcp-main\local-mcp-server
npm start
```

Trên macOS/Linux cũng dùng `npm start` tại thư mục repo. Terminal sẽ in địa chỉ `/mcp`, kiểu xác thực và allowed roots. Mở `http://127.0.0.1:8123/health` để kiểm tra tiến trình đã chạy; endpoint health không kiểm tra khóa MCP.

### Kết nối extension

Trong sidebar, chọn **Streamable HTTP**, điền **Server URI** `http://127.0.0.1:8123/mcp?key=GIA_TRI_MCP_URL_API_KEY`, rồi nhấn **Connect**. Kiểm tra tab **Tools** có `get_platform_info`.

Khóa trong URL được lưu trong cấu hình Chrome extension, nên dùng Chrome profile bạn kiểm soát. Giữ `MCP_HOST=127.0.0.1`; khi extension chạy cùng máy, không cần tunnel hoặc mở cổng ra Internet. Luồng `?key=` đã được kiểm tra bằng MCP client qua Streamable HTTP không dùng custom header; thao tác trên giao diện extension cần kiểm tra ở máy bạn.

## 5. Kiểm tra trong Gemini hoặc AI Studio

1. Trong menu **MCP** của extension, chọn **Insert** để chèn MCP Instructions vào cuộc trò chuyện.
2. Gửi yêu cầu: “Gọi `get_platform_info` và cho biết allowed roots cùng trạng thái shell.”
3. Khi thấy thẻ gọi tool, nhấn **Run** thủ công. Kết quả phải chứa root đã cấu hình.
4. Thử “Gọi `list_directory` trên `D:/MCP/my-project`” sau khi thay bằng root thật, rồi thử đọc một file văn bản không nhạy cảm trong root.
5. Đường dẫn ngoài root phải trả `ACCESS_DENIED`. Sau khi các lời gọi thủ công chạy đúng, bạn có thể bật **Auto Execute**, **Auto Insert** và **Auto Submit** để chạy nhiều vòng tự động.

Nếu chế độ Compact hiển thị một số tool là **Deferred**, chúng vẫn được bật và có thể được tìm qua `tool_lookup`. Không gửi khóa API hoặc nội dung `.env` vào cuộc trò chuyện để thử kết nối.

## 6. Cho AI chạy lệnh khi cần

Với Cách A, bỏ `"--disable-shell"` khỏi mảng `args` **và bỏ dấu phẩy sau đường dẫn root** để JSON vẫn hợp lệ, rồi khởi động lại proxy. Với Cách B, đặt `MCP_ENABLE_SHELL=true` rồi khởi động lại server. Khi đó `run_command` chạy theo quyền của tài khoản đang chạy server.

`--root`/`MCP_ALLOWED_ROOTS` giới hạn **công cụ tệp**, nhưng không biến shell thành sandbox. Nếu chỉ cần vài lệnh, dùng `--shell-mode whitelist` cùng `--shell-allow <entry>` (Cách A), hoặc `MCP_SHELL_MODE=whitelist` cùng `MCP_SHELL_ALLOW=...` (Cách B). Ví dụ entry `git:status|diff` và `npm:test` cần được chọn theo workflow thật. Chế độ whitelist chạy chương trình trực tiếp và không hỗ trợ chuỗi lệnh shell tùy ý.

Khi bật shell, ngoài `run_command` (chạy 1 lệnh ngắn), server còn cung cấp nhóm `process` (`start_process`, `interact_with_process`, `read_process_output`, `list_processes`, `kill_process`) để chạy dev server, REPL hoặc lệnh chạy nền tương tác.

## 7. Làm việc nhiều dự án & tối ưu số lượng tool

- **Hot-reload thư mục dự án không cần restart (`--roots-file` / `MCP_ROOTS_FILE`)**:
  Tạo file `roots.json`:
  ```json
  {
    "allowedRoots": ["D:/Projects", "D:/MCP"],
    "deniedPaths": ["D:/Projects/private"]
  }
  ```
  Truyền `--roots-file D:/MCP/roots.json` (Cách A) hoặc `MCP_ROOTS_FILE=D:/MCP/roots.json` (Cách B). Mỗi khi bạn lưu thay đổi `roots.json`, server tự nạp lại danh sách dự án ngay lập tức mà không cần khởi động lại; bản thân file `roots.json` luôn bị chặn không cho AI tự sửa.
- **Tiết kiệm context token (`--tool-groups` / `--disable-tools`)**:
  Mặc định server đăng ký đủ **38 tool** (11 nhóm). Để giảm kích thước prompt trên Gemini Web / AI Studio, bạn có thể chỉ bật các nhóm cần thiết:
  - Ví dụ trong `.env`: `MCP_TOOL_GROUPS=platform,directory,file-read,file-write,search,shell`
  - Hoặc ẩn từng tool lẻ: `MCP_DISABLE_TOOLS=read_image,chmod,create_symlink`

## 8. Xử lý lỗi

| Dấu hiệu | Cách kiểm tra |
|---|---|
| `Connection refused` | Kiểm tra terminal proxy/server còn chạy, URL và port `3006` hoặc `8123` đúng với cách đã chọn. |
| Mở được `/health` nhưng `/mcp` lỗi | `health` không yêu cầu auth. Ở Cách B, kiểm tra `?key=` và chọn đúng **Streamable HTTP**. |
| `401` / `403` | Thiếu hoặc sai khóa. Sửa `.env` rồi khởi động lại server. Extension hiện chưa gửi Bearer header của `MCP_API_KEY`. |
| Proxy không chạy được server | Kiểm tra `node` trên `PATH`, file `dist/index.js`, JSON hợp lệ và root tồn tại. Nếu cần, dùng đường dẫn tuyệt đối tới `node.exe` trong `command`. |
| Thấy ít hơn 38 tool | Kiểm tra `MCP_TOOL_GROUPS`/`MCP_DISABLE_TOOLS` hoặc tab **Tools** (chế độ Compact có thể hiển thị một số tool là **Deferred**). |
| `run_command` trả `DISABLED` | Bạn đang dùng `--disable-shell` hoặc `MCP_ENABLE_SHELL=false` trong cấu hình thử ban đầu. |
| `ACCESS_DENIED` khi đọc file | File ngoài root, trùng `MCP_DENY_PATHS`, hoặc khớp danh sách chặn file nhạy cảm. Dùng `get_platform_info` để kiểm tra root. |
| Sửa `.env` không có tác dụng ở Cách A | Chế độ stdio không tự đọc `.env`; dùng `--env-file` với đường dẫn tuyệt đối hoặc cấu hình bằng CLI flags. |
| Cổng đang được sử dụng | Đổi `--port 3006` của proxy hoặc `PORT=8123` của server, rồi cập nhật URL trong extension. |

## Tài liệu tham khảo

- [MCP SuperAssistant G: cài extension và kết nối MCP](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/blob/custom/README.en.md#install-in-chrome)
- [Mã Streamable HTTP transport của extension](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/blob/custom/chrome-extension/src/mcpclient/plugins/streamable-http/StreamableHttpPlugin.ts)
- [Hướng dẫn cài local-mcp-server](INSTALL.md)
- [Cấu hình và bảo mật local-mcp-server](../README.md#configuration)
