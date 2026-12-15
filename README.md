# Sub-Agents_Bridge (`blindbox-broker`)

Actor-based Local Broker & Native Desktop Control Plane for **Google Chrome** + **Antigravity IDE**, packaged as **a single self-configuring Windows executable (`dist/Sub-Agents_Bridge.exe`)**.

## Tính năng chính
- **Giao diện Frameless Purple Onyx (`eframe`/`egui`, không thanh viền ngoài):** Tích hợp nút `—` / `□` / `×` ngay bên trong góc phải, cỡ chữ lớn dễ đọc, hiển thị tên & email tài khoản Google kèm trạng thái `[Đã xong]` / `[Chưa xong]`.
- **Bố cục chuẩn Ngang 3/7 × Dọc 6/4:**
  - **Cột trái (30%):** Điều khiển (Master Switch, **Model Gemini 4 (`Auto`, `4 Hydrogen`, `4 Neon`) + Thinking level (`Low`, `Medium`, `High`)**, chu kỳ tự đo Quota mặc định **10s**, Auto Chrome, Asset Diet, IDE/Web-led, Auto MCP) ở 60% trên; Thiết lập cầu nối Chrome & Antigravity MCP ở 40% dưới.
  - **Cột phải (70%):** Danh sách **Tài khoản Google Chrome & Thanh đo Quota** kèm nút **"+ Thêm Profile"** ở 60% trên; Giám sát chia tải & Nhật ký hoạt động ở 40% dưới.
- **Chia đều tự động (Round-Robin ưu tiên Usage cao nhất):** Luôn chia đều lượt chạy cho mọi tài khoản, ưu tiên giao việc trước cho tài khoản còn nhiều hạn mức nhất.
- **Tự động chạy ngầm & Auto-Setup thông minh:** Antigravity gọi MCP tự động khởi chạy `--background` ngay cả khi chưa mở giao diện (bật app chỉ để cấu hình hoặc theo dõi). Khi thêm/setup profile, Chrome chỉ mở đúng 1 cửa sổ Gemini và **tự động đóng** sau khi nạp Extension + đăng nhập Google xong.
- **Kho lưu trữ ẩn `agent-workspace/`:** Dữ liệu trung gian & blindbox job được cất trong thư mục ẩn `<workspace>/agent-workspace/`, giữ workspace sạch sẽ chỉ chứa kết quả bàn giao cuối cùng.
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
