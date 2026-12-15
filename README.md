# Sub-Agents_Bridge (`blindbox-broker`)

Actor-based Local Broker & Native Desktop Control Plane for **Google Chrome** + **Antigravity IDE**, packaged as **a single self-configuring Windows executable (`dist/Sub-Agents_Bridge.exe`)**.

## Tính năng chính
- **Giao diện Desktop rời (`eframe`/`egui` Native Window, không Web UI):** Chạy độc lập dưới dạng ứng dụng Windows GUI (`WINDOWS_GUI`), thu xuống System Tray khi đóng cửa sổ.
- **Bố cục chuẩn Ngang 3/7 × Dọc 6/4:**
  - **Cột trái (30%):** Điều khiển (Master Switch, **Chọn Model**, chiến lược **Chia đều Round-Robin**, chu kỳ tự đo Quota, Auto Chrome, Asset Diet, IDE/Web-led) ở 60% trên; Thiết lập cầu nối Chrome HKCU + Antigravity MCP ở 40% dưới.
  - **Cột phải (70%):** Danh sách **Chrome Profiles & Thanh đo Hạn mức còn lại (Quota)** kèm nút **"+ Thêm Profile Chrome"** ở 60% trên; Giám sát phân bổ job & Nhật ký hoạt động ở 40% dưới.
- **Chia đều tự động cho mọi tài khoản (Round-Robin):** Luân phiên phân bổ task đều cho tất cả profile Chrome đang cấu hình thay vì dồn 1 tài khoản.
- **Tự động làm mới Quota định kỳ:** Tự động thăm dò DOM Gemini Web (EN/VI) và theo dõi lượt dùng theo `quota_refresh_interval_sec` (mặc định 60s) + sau mỗi job.
- **Chọn Model ngay trên UI:** Hỗ trợ chọn model chung (`Auto`, `Gemini 2.5 Pro`, `Gemini 2.5 Flash`, `Thinking`) hoặc ghi đè riêng từng profile, tự đồng bộ xuống Gemini Web trước khi gửi prompt.
- **Tự động MCP Sub-Agents (`auto_mcp_delegation` + `spawn_agents`):** Khi mở ứng dụng, Antigravity tự động nhận diện `app_active == true` và chia việc / spawn 1 hoặc nhiều sub-agent song song qua MCP (`spawn_agents` / `dispatch_blindbox`). Khi đóng ứng dụng, `--mcp-shim` nằm ở chế độ Standby (`app_active: false`), không chạy tiến trình nền ẩn.
- **Tự động Setup 1-App & Cấp thư mục ổ `C:\`:** Lần đầu chạy yêu cầu chọn 1 thư mục trên ổ `C:\` (mặc định `C:\SubAgentsBridge`, lưu tại `HKCU\Software\SubAgentsBridge\InstallRoot`), tự di chuyển cấu hình cũ từ `%LOCALAPPDATA%\Sub-Agents_Bridge`, tự giải nén Extension Chrome, đăng ký HKCU Native Messaging, vá Antigravity MCP và bật quy tắc Auto-MCP trong `~/.gemini/GEMINI.md`.
- **Chrome-Only & Zero-CDP:** Không dùng Edge, không Playwright/Puppeteer/CDP.

## Cách dùng nhanh
1. Mở [dist/Sub-Agents_Bridge.exe](dist/Sub-Agents_Bridge.exe). Lần đầu chạy, chọn thư mục trên ổ `C:\` (mặc định `C:\SubAgentsBridge`) rồi bấm **"Cấp quyền thư mục & Tự động Setup Extension"**.
2. Bấm **"+ Thêm Profile Chrome"** để thêm từng tài khoản Chrome; đường dẫn `<InstallRoot>\extension` được copy sẵn để nạp unpacked extension 1 lần và đăng nhập Gemini rồi có thể đóng Chrome.
3. Khi mở ứng dụng, Antigravity tự động ủy thác và spawn sub-agent qua MCP sang cụm Chrome Worker theo cơ chế chia đều Round-Robin.

## Build & Verify
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build_single_exe.ps1
Set-Location daemon; cargo test
```
