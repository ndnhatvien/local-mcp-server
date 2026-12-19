# Local Filesystem MCP Server

[English](README.md)

Máy chủ MCP cho phép trợ lý AI đọc, ghi, tìm kiếm và quản lý tệp trong các thư mục bạn cho phép. Chạy trên macOS, Linux, WSL và Windows qua stdio hoặc Streamable HTTP.

## Cài đặt nhanh

Yêu cầu Node.js 20 trở lên. Tại thư mục `local-mcp-server`:

```bash
npm install
npm run build
```

Kết nối ứng dụng MCP chạy trên cùng máy bằng stdio:

```json
{
  "mcpServers": {
    "local-filesystem": {
      "command": "node",
      "args": ["/duong/dan/tuyet/doi/local-mcp-server/dist/index.js", "--stdio", "/thu/muc/duoc/phep"]
    }
  }
}
```

Thay hai đường dẫn ví dụ bằng đường dẫn thật. Trên Windows, dùng dấu `/` trong đường dẫn JSON hoặc viết `\\` cho mỗi dấu `\`.

Để chạy HTTP, sao chép `.env.example` thành `.env`, đặt `MCP_ALLOWED_ROOTS` và khóa API, rồi chạy `npm start`. Máy chủ mặc định chỉ lắng nghe tại `127.0.0.1:8123`. Xem [hướng dẫn cài đặt](docs/INSTALL.md) để kết nối các ứng dụng và cấu hình HTTPS.

## Công cụ, Resource & Prompt

Máy chủ có **45 công cụ** (đầy đủ MCP annotations `readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint`): thao tác thư mục và tệp (gồm `apply_patch` đa file transactional có `dry_run` + rollback), tìm kiếm có giới hạn lượt duyệt và tự bỏ qua thư mục build/vendor, phân quyền và liên kết, nén và giải nén, thông tin hệ thống, `run_command`, 5 công cụ quản lý tiến trình nền/tương tác, `git` chỉ đọc (`status`/`diff`/`log`/`tags`/`show`/`blame`), `port_status`/`kill_port`/`local_fetch` (chống SSRF), và `sqlite_schema`/`sqlite_query` chỉ đọc. Ngoài ra có resource `local://platform-info` và 2 prompt (`inspect_workspace`, `safe_edit_workflow`). `read_image` trả ảnh PNG, JPEG, GIF hoặc WebP tối đa 5 MB cho ứng dụng hỗ trợ ảnh. Dùng `get_platform_info` để xem nền tảng và khả năng hiện có.

## Bảo vệ dữ liệu

- **Chế độ chỉ đọc (`--read-only` / `MCP_READ_ONLY=true`)**: chỉ mở 23 công cụ kiểm tra/đọc (gồm cả `git`, `port_status`, `sqlite_*`), tắt hoàn toàn ghi tệp và chạy shell.
- **Chống ghi đè `[REDACTED]` & Audit log**: chặn ghi chuỗi `[REDACTED]` đè lên file chứa secret thật; hỗ trợ `--audit-log` ghi JSONL xoay vòng không lưu tham số và `temp-token` cấp token HTTP ngắn hạn tự thu hồi.
- **Chống DNS rebinding (HTTP)**: mặc định chỉ chấp nhận `Host` và `Origin` thuộc loopback (`localhost`, `127.0.0.1`, `::1`); mở rộng qua `--allowed-hosts` / `--allowed-origins` khi dùng reverse proxy, tunnel hoặc extension trình duyệt.
- Mọi đường dẫn tệp phải nằm trong `MCP_ALLOWED_ROOTS`; `MCP_DENY_PATHS` chặn thêm các đường dẫn cụ thể.
- File nhạy cảm như `.env`, khóa và thông tin đăng nhập bị chặn theo mặc định. Có thể cho phép từng mẫu bằng `--allow` khi cần.
- `run_command` có quyền của tài khoản chạy máy chủ; có thể tắt bằng `MCP_ENABLE_SHELL=false` hoặc giới hạn bằng `MCP_SHELL_MODE=whitelist`.
- Với HTTP, dùng khóa API hoặc OAuth trước khi cho máy khác truy cập. Xem [cấu hình bảo mật đầy đủ](README.md#security).

Kiểm tra bằng `npm test`, `npm run typecheck` và `npm run test:e2e`.

Xem [cách kết nối MCP SuperAssistant G](docs/MCP-SUPERASSISTANT-G.md) để dùng server này với Gemini Web hoặc Google AI Studio qua Chrome extension.
