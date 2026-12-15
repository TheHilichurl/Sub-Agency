# Sub-Agents_Bridge (`blindbox-broker`)

Actor-based Local Broker and Pass-by-Reference (Blindbox) Multi-Agent Orchestrator for **Google Chrome** + **Antigravity IDE**, packaged as **a single self-configuring Windows executable (`dist/Sub-Agents_Bridge.exe`)**.

## Quy trình sử dụng nhanh (Google Chrome Only)
1. Mở duy nhất tệp `dist/Sub-Agents_Bridge.exe` (`WINDOWS_GUI`, chạy nền trong Windows System Tray và tự mở **Control Dashboard**).
   - Tự giải nén MV3 Extension và cấu hình vào `%LOCALAPPDATA%\Sub-Agents_Bridge\`.
   - Tự đăng ký HKCU Native Messaging Host cho **Google Chrome** trỏ thẳng tới `Sub-Agents_Bridge.exe`.
   - Tự cập nhật `mcp_config.json` (có backup `.bak`) với `"command": "<Sub-Agents_Bridge.exe>"`, `"args": ["--mcp-shim"]`.
2. Trên **Control Dashboard**, nhấn **"+ Thêm Profile Chrome"** để cấu hình từng tài khoản một:
   - Chọn profile Chrome sẵn có hoặc nhập tên profile mới, đặt `role` (`coder`/`architect`/`debugger`/`reviewer`), `proxy_url`, `priority`.
   - Nhấn **"Lưu & Mở Chrome thiết lập"**: Chrome mở sẵn trang hướng dẫn `/bind-profile`, `chrome://extensions`, và Gemini.
   - Load unpacked `%LOCALAPPDATA%\Sub-Agents_Bridge\extension` (ID cố định `bbedopggmiinphanmhaojfgjkchhpjbn`) và đăng nhập tài khoản Gemini xong **có thể đóng Chrome**.
3. Từ đó về sau toàn bộ quy trình được tự động hóa: khi có task MCP, hệ thống tự động mở profile Chrome cần thiết, đo và hiển thị **Hạn mức còn lại (Quota)** ngay cạnh từng profile, tái chế tab, ngủ đông khi nhàn rỗi và tự động chuyển slot nếu gặp giới hạn.

## Multi-Call Modes of `Sub-Agents_Bridge.exe`
- **Default (double-click):** Starts Core Bridge + System Tray + Named Pipe IPC + opens Control Dashboard.
- **`--background`:** Starts Core Bridge silently in System Tray (used automatically by `--mcp-shim` / Native Host auto-start).
- **`--mcp-shim`:** Thin JSON-RPC 2.0 `stdio` relay for Antigravity IDE (forwards per-session `workspace_root`).
- **`chrome-extension://...` / `--native-host`:** Google Chrome Native Messaging 4-byte LE relay to `\\.\pipe\blindbox_bridge_native`.
- **`--status` / `--uninstall`:** Prints JSON status or removes HKCU Chrome Registry key, Antigravity MCP entry, and stops the running bridge.

## Build & Verify from Source
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build_single_exe.ps1
Set-Location daemon; cargo test
```
