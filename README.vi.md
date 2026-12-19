# OrbitAgents

> **Ngôn ngữ / Language:** [English](README.md) · **Tiếng Việt**

**Hệ thống Điều phối Multi-Agent Cục Bộ & Chia Tải Quota Đa Tài Khoản cho VS Code và Antigravity IDE**

- **Trang giới thiệu & Hướng dẫn trực quan (GitHub Pages):** https://thehilichurl.github.io/Sub-Agency/
- **Tải trực tiếp (Windows x64 Portable `.exe`):** [OrbitAgents_v3.4.1.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.4.1.exe) (`10.39 MB` · `SHA-256: 53EF72773063264863CFCD5239B0FBDCDFD0FE2F0B49FA3E12E7C885BFD2DB27`)
- **Bản đầy đủ (`App + OrbitOCR` qua Git Clone):** `git clone https://github.com/TheHilichurl/Sub-Agency.git` — bao gồm sẵn `dist/OrbitAgents_v3.4.1.exe` và thư mục `OCR/` (`OrbitOCR 1.0.0` + model ONNX), tự đồng bộ ở lần chạy đầu!

![Giao diện OrbitAgents Desktop](docs/assets/desktop-app.png)

---

## Điểm mới ở phiên bản `v3.4.1`

- **Giữ bền ngữ cảnh hội thoại xuyên suốt Reload & Khởi động lại App (`VS Code` + `Local Daemon`):**
  - Sửa lỗi thứ tự nạp `.context.json` trong `Broker::dispatch_blindbox_specs` (nạp lịch sử từ đĩa TRƯỚC khi gọi `.or_default()`), bổ sung `release_session_pin` (`preserve_context: true`) khi reload/đóng panel/New Chat/Stop để chỉ thao tác `Undo` mới xóa lịch sử trên đĩa; sửa `vscode-extension/extension.js` `handleUserPrompt` luôn gửi `[STATELESS CONVERSATION HISTORY]` ở mọi lượt chat mà không chèn trùng lặp, bỏ `[REPO SYMBOL MAP]` cho câu chào/hỏi lịch sử ngắn (`"chào bạn bạn xem được lịch sử chat chưa"`), đồng thời khử trùng lặp model Claude (`Sonnet 5.5` / `Haiku 5.5`) và dọn alias lẫn họ model.
- **Tự do chỉ định Model, Provider & Effort theo từng tác vụ (`Người dùng` / `Antigravity MCP` / `Lead Orchestrator`):**
  - Cho phép truyền `provider`, `model` / `model_override`, và `effort` linh hoạt qua `spawn_agents`, `dispatch_blindbox` lẫn `<spawn_worker>`, gỡ bỏ trần giới hạn `cap_subworker_model` để gọi mọi model đã mở khóa trên các Chrome slot (`Helium`, `Neon`, `Carbon`, `Claude Sonnet 5.5/Opus/Haiku`, `DeepSeek R1/V3`), ưu tiên cao hơn `manual_slot_models` + `smart_effort_routing`, và kiểm tra tính khả dụng qua `resolve_and_validate_task_model` kèm thông báo danh sách model mở khóa khi bị từ chối.

## Điểm mới ở phiên bản `v3.4.0`

- **Định tuyến đúng hãng AI & Cấm cướp lượt Follow-up (`Gemini` / `Claude` / `DeepSeek`):**
  - Bắt buộc điều hướng URL chính xác (`gemini.google.com/app`, `claude.ai/new`, `chat.deepseek.com/`) cho `WAKE_TAB`, `DISPATCH_JOB`, `auto_launch` và `FOLLOWUP_PROMPT`; khóa chặt `canZeroDomFollowup` chỉ cho Gemini để lượt 2+ của DeepSeek/Claude không bao giờ bị đẩy sang Gemini `ZeroDomClient`, và tự động ngắt `is_continuation` khi đổi hãng/model/effort trong cùng phiên chat (kèm nạp gọn ngữ cảnh rolling history).
- **Khóa Effort Single-Model (`Helium Cao` / `Heli Cao`) & Không chạm tab Chrome cá nhân:**
  - Đặt mặc định `smart_effort_routing = false` và chỉ áp dụng cho Orchestrator (`meta.is_orchestrator`) để lựa chọn Single Model (`Helium (High)`) không bao giờ tự hạ xuống `Low` khi chào hỏi ngắn (`"chào"`). Hỗ trợ nhãn cắt ngắn `\bheli\b` trên giao diện Tiếng Việt, cô lập `findGeminiTabId()` / `ensureGeminiTabSynced()` + `broadcast_selected_model` để không sửa nhầm tab Chrome cá nhân (`Hav Alk`), và bỏ qua quét workspace với câu chat thông thường.
- **Kiểm tra đăng nhập 0 Tab, Chống nhiễu chéo Catalog & Bảo vệ Quota thật:**
  - Bổ sung API probe chạy nền kèm cookie cho Claude (`/api/organizations` + `/usage`) và DeepSeek (`/api/v0/users/current`) lẫn Gemini `SNlM0e` để hiển thị chuẩn `CONNECTED` vs `Chưa đăng nhập` ngay cả khi chưa mở tab (`provider_accounts` lưu bền trong `quota_state.json`). Loại bỏ hoàn toàn lỗi dính `Neon` sang tab `DeepSeek`, bảo vệ số liệu thật `5h + Weekly` trước `dom_clean`/`zero_dom_probe`/xong job, đặt chu kỳ làm mới quota mặc định `300s`, và tự xoay vòng file log `5 MB` (`bridge.jsonl.1` / `daemon.jsonl.1`).
- **Huy hiệu Xác thực Thực thi (Verified Badge), Làm sạch DOM Claude/DeepSeek & Dọn State VS Code:**
  - Lọc sạch tiêu đề `"Claude responded:"`, dấu giờ `hh:mm AM/PM` và khối `.ds-think-content` của DeepSeek khi trích xuất; xóa khóa `workspaceState` cũ sau khi lưu lịch sử ra đĩa (diệt cảnh báo `1.3 MB` trong VS Code); đồng thời gắn huy hiệu thực thi bền vững (`✦ Gemini · Helium (High) · ⚡ Zero-DOM · Profile`) ngay cạnh `Worked for Xs`.

---

## Kiến trúc & Tính năng cốt lõi (`v2.0.0` – `v3.4.1`)

- **Đóng gói duy nhất 1 file `.exe` (`10.39 MB`, `WINDOWS_GUI`):** Nhúng sẵn Rust Local Daemon + giao diện Desktop `egui`, Unpacked Chrome Extension MV3 (thuần **Zero-CDP**, giao tiếp qua Chrome Native Messaging) và VS Code Sidebar Extension — người dùng cuối không cần cài Python hay Node.js.
- **Zero-DOM Turbo Fast Lane & Chrome Siêu Nhẹ (`mặc định: ON`):** Chạy tác vụ văn bản trực tiếp qua `fetch()` đã xác thực (~0 MB RAM Renderer), tự phục hồi câu trả lời qua `GET /app/<cid>` với **0 quota** khi rớt stream giữa chừng, tự fallback sang Native Tab ẩn (`1280×720`) khi cần upload PDF/ảnh/Office/video, và gom nhiều `--profile-directory` trong cùng một tiến trình Chrome thương mại gốc.
- **Kênh Ảnh & OCR Offline Hybrid (`<read_screen>` / `<screenshot mode="image|ocr|both">`):** Tích hợp tùy chọn OCR sidecar cục bộ (`ocr/OrbitOCR.exe --serve`, tự tắt sau `180s` nhàn rỗi) hỗ trợ xuất văn bản `plain` hoặc tọa độ click `blocks`, `lang`, cắt vùng `window`/`region` và `scale` (ở `mode="ocr"` không đính kèm ảnh để chạy Zero-DOM không tốn token ảnh), tự chuyển về chụp PowerShell gốc nếu máy không có thư mục OCR.
- **Tối ưu GPU/FPS & Thông báo hoàn thành kiểu Antigravity:** Ở chế độ `--background`, trì hoãn khởi tạo cửa sổ OpenGL/egui đến khi bấm mở từ System Tray (không nháy cửa sổ đen), cache trạng thái `HWND` đã ẩn để tránh drop FPS, tắt polling dư thừa, bật Windows Toast + âm báo khi hoàn tất job, và lưu bền trạng thái duyệt file (`Keep All` / `✓` / `Undo` / `Commit` / `Apply staged`) khi mở lại lịch sử chat VS Code.
- **73 Công cụ Local Tự Hành (`67` công cụ Đọc/Tìm kiếm/Test/Debug/Git/PC/MCP + `6` thao tác CRUD giới hạn phạm vi với `expected_mtime` & `<![CDATA[...]]>`/Base64) + External MCP Hub:**
  - **Đọc file & Dữ liệu lớn:** `<read_file>` (theo khoảng dòng, `byte_offset`, `symbol`, đính kèm Vision), `<file_outline>`, `<grep_search>` (streaming tới 256 MB), `<symbol_search>`, `<query_data>`, `<patch_preview>`, trích xuất Markdown cho PDF/DOCX/XLSX/PPTX/RTF/EPUB, và tự nén khung sườn `~16 KB` cho file mã nguồn `85 KB – 600 KB`.
  - **CRUD An Toàn & Tự Kiểm Tra:** `<file_write>`, `<file_patch>` (fuzzy 3 tầng), `<replace_lines>`, `<batch_replace>`, `<file_rename>`, `<file_delete>` bị khóa cứng trong `write_files`, chặn `.env`/`.git`, tự backup trước khi sửa vào `<workspace>/agent-workspace/backups/`, kiểm tra cú pháp `<syntax_check>`, chạy `<run_tests>`, `<lint_format>`, che secret tự động và ghi nhật ký `agent-workspace/logs/tool_audit.jsonl`.
  - **DAP Debugger & Tự động hóa Windows (Zero-CDP):** `<debug_start|breakpoint|step|inspect|eval|stop>` (`debugpy`, `js-debug`, `codelldb`/`lldb-dap`), quản lý tiến trình nền `<bg_*>`, Windows UI Automation `<ui_tree>`, `<desktop_windows>`, `<gui_wait_for>`, `<open_app>`, `<gui_action>` (tự bảo vệ PID IDE & OrbitAgents), nhóm lệnh Git, ngữ cảnh VS Code `<open_editors>`/`<get_diagnostics>`/`<lsp_*>`, và kết nối MCP ngoài (`<mcp_list|call|read_resource|health|reconnect>`).
- **Đo Quota Thật 2 Thanh (`5h Current` + `Weekly Limit`) & Thiết lập Đa Nền Tảng:** Đọc trực tiếp phần trăm đã dùng từ `gemini.google.com/usage` (EN/VI) quy đổi sang `% còn lại`, cân bằng tải LRU Round-Robin theo dải 10% kết hợp **Adaptive Effort** cùng họ model (`High` → `Low`), và mở sẵn **Gemini + Claude + DeepSeek** trong 1 cửa sổ **Setup** để người dùng đăng nhập tự do.

![OrbitAgents trong VS Code](docs/assets/vscode-chat.png)

---

## Bắt đầu nhanh (Người dùng cuối)

1. **Tải lẻ file `.exe`:** Tải **[OrbitAgents_v3.4.1.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.4.1.exe)** — **hoặc** `git clone https://github.com/TheHilichurl/Sub-Agency.git` để lấy trọn bộ cả `dist\OrbitAgents_v3.4.1.exe` lẫn thư mục `OCR\` (`OrbitOCR 1.0.0` + model PP-OCRv6 / ZaloRec).
2. Nhấp đúp để chạy và chọn thư mục dữ liệu (mặc định `C:\OrbitAgents`). Ứng dụng tự cài Chrome Extension MV3, đăng ký Native Messaging Registry, cài VS Code Sidebar Extension, cấu hình MCP cho Antigravity IDE và tự chép `OCR\` vào `<thư_mục_app>\ocr\` nếu thấy cạnh bản clone.
3. Bấm **`+ Add Profile`** (hoặc **`Setup`**) để mở hồ sơ Chrome đăng nhập tài khoản, bật **Master Switch: ON**, rồi mở **OrbitAgents** trong VS Code (`Ctrl+Alt+O`) hoặc khởi động lại **Antigravity IDE**.

Hướng dẫn trực quan đầy đủ: **https://thehilichurl.github.io/Sub-Agency/**

---

## Tự Build & Chạy Kiểm Thử Từ Mã Nguồn

### Yêu cầu môi trường
- **Windows 10/11 (x64)** kèm **PowerShell 5.1+**
- **Rust toolchain** (`rustup` / `cargo`, GNU `windres` hoặc MSVC)
- **Node.js 20+**

### Chạy test & Đóng gói 1 file `.exe`

```powershell
git clone https://github.com/TheHilichurl/Sub-Agency.git
cd Sub-Agency

# 1. Chạy toàn bộ unit & integration test Rust (51 unit + 34 integration = 85 tests)
cargo test --manifest-path daemon\Cargo.toml

# 2. Kiểm tra VS Code Webview DOM suite (14 assertions)
node scripts\test_webview_dom.mjs

# 3. Kiểm tra typecheck, build & test Extension MV3 (67 tests) + xuất dist\OrbitAgents_v3.4.1.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` tự động chạy `npm ci` trong `extension/` khi mới clone, chạy typecheck + `67` test Extension MV3, kiểm tra cú pháp VS Code Extension & inline Webview, biên dịch binary `WINDOWS_GUI`, nhúng icon + cả 2 extension và tạo `dist\OrbitAgents_v3.4.1.exe`.

---

## Cấu trúc Dự án

```text
Sub-Agency/
├── dist/                 # File thực thi di động sẵn dùng (OrbitAgents_v3.4.1.exe)
├── OCR/                  # OCR sidecar đã giải nén (OrbitOCR.exe, DLL ONNX Runtime, model PP-OCRv6/ZaloRec, mã nguồn C++ & tài liệu)
├── daemon/               # Rust Local Daemon, Broker, MCP Server/Client Hub, CRUD Engine & Native egui UI
├── extension/            # Chrome Extension MV3 viết bằng TypeScript (Zero-CDP Content Script + Zero-DOM Service Worker)
├── vscode-extension/     # VS Code Sidebar & Multi-Window Chat Panel Extension (120fps+ Turbo Streamer)
├── config/               # File cấu hình mẫu, providers.toml & setup-guide.html
├── scripts/              # Script build 1 file .exe, kiểm tra VS Code Webview DOM & đóng gói release
├── docs/                 # Trang GitHub Pages giới thiệu & hướng dẫn cài đặt (docs/index.html)
├── README.md             # Tài liệu Tiếng Anh (English)
└── README.vi.md          # Tài liệu Tiếng Việt
```
