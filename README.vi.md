# OrbitAgents

> **Ngôn ngữ / Language:** [English](README.md) · **Tiếng Việt**

**Hệ thống Điều phối Multi-Agent Cục Bộ & Chia Tải Quota Đa Tài Khoản cho VS Code và Antigravity IDE**

- **Trang giới thiệu & Hướng dẫn trực quan (GitHub Pages):** https://thehilichurl.github.io/Sub-Agency/
- **Tải trực tiếp (Windows x64 Portable `.exe`):** [OrbitAgents_v3.3.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.3.0.exe) (`10.25 MB` · `SHA-256: FEDE876D63ED52557793F1AD78387B9056B391845E6B62CCB1BE7668650ACB7B`)
- **Bản đầy đủ (`App + OrbitOCR` qua Git Clone):** `git clone https://github.com/TheHilichurl/Sub-Agency.git` — bao gồm sẵn `dist/OrbitAgents_v3.3.0.exe` và thư mục `OCR/` (`OrbitOCR 1.0.0` + model ONNX), tự đồng bộ ở lần chạy đầu!

![Giao diện OrbitAgents Desktop](docs/assets/desktop-app.png)

---

## Điểm mới ở phiên bản `v3.3.0`

- **Khóa đúng Model & Provider theo từng lượt chat (`Helium` không còn bị nhảy sang `Neon`):**
  - Lưu bền chế độ `single`/`orchestrator` khi reload VS Code Webview và truyền trực tiếp `model` + `provider` vào từng `sendPrompt` / `spawn_agents` (`alias = "model_override"`), loại bỏ tình trạng rơi nhầm về `orchestrator_model` (`Neon`). Nâng cấp `selectModelDetailed` trên Chrome MV3 với click đầy đủ pointer sequence và poll kiểm tra tier sau click trước khi báo `base_matched`.
- **Sửa triệt để DeepSeek React `<textarea>` + `<div role="button">` Submit & đọc `.ds-markdown`:**
  - Cập nhật `injector.ts` dùng native `HTMLTextAreaElement.prototype.value` setter + reset `_valueTracker.setValue("")` để React bật nút gửi; nâng cấp `domAdapter.ts` (`findComposerContainer`, `getSubmitButton`, `isStreaming`) tự dò nút `<div role="button">` SVG trong wrapper React; đồng bộ `extension/selectors.json` + `config/selectors.json` và giới hạn `netTap` / `60s` silent-drop riêng cho Gemini vs Claude/DeepSeek.
- **Khắc phục Claude `.ProseMirror` & Tách bạch Effort từng hãng AI:**
  - Dùng `ClipboardEvent("paste")` + `<p>` `beforeinput` cho `.ProseMirror` của Claude kèm selector menu Radix (`[data-radix-popper-content-wrapper]`), và tách rạch ròi quy tắc Effort giữa **Google Gemini** (`Low/Med/High`), **Anthropic Claude** (`Low/Med/High/Max/Extended`, trừ Haiku) và **DeepSeek Chat** (chỉ bật/tắt `DeepThink R1` + `Search`, tự dọn key effort rác của `deepseek*`).

---

## Kiến trúc & Tính năng cốt lõi (`v2.0.0` – `v3.3.0`)

- **Đóng gói duy nhất 1 file `.exe` (`10.25 MB`, `WINDOWS_GUI`):** Nhúng sẵn Rust Local Daemon + giao diện Desktop `egui`, Unpacked Chrome Extension MV3 (thuần **Zero-CDP**, giao tiếp qua Chrome Native Messaging) và VS Code Sidebar Extension — người dùng cuối không cần cài Python hay Node.js.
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

1. **Tải lẻ file `.exe`:** Tải **[OrbitAgents_v3.3.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.3.0.exe)** — **hoặc** `git clone https://github.com/TheHilichurl/Sub-Agency.git` để lấy trọn bộ cả `dist\OrbitAgents_v3.3.0.exe` lẫn thư mục `OCR\` (`OrbitOCR 1.0.0` + model PP-OCRv6 / ZaloRec).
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

# 1. Chạy toàn bộ unit & integration test Rust (51 unit + 31 integration = 82 tests)
cargo test --manifest-path daemon\Cargo.toml

# 2. Kiểm tra VS Code Webview DOM suite (13 assertions)
node scripts\test_webview_dom.mjs

# 3. Kiểm tra typecheck, build & test Extension MV3 (65 tests) + xuất dist\OrbitAgents_v3.3.0.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` tự động chạy `npm ci` trong `extension/` khi mới clone, chạy typecheck + `65` test Extension MV3, kiểm tra cú pháp VS Code Extension & inline Webview, biên dịch binary `WINDOWS_GUI`, nhúng icon + cả 2 extension và tạo `dist\OrbitAgents_v3.3.0.exe`.

---

## Cấu trúc Dự án

```text
Sub-Agency/
├── dist/                 # File thực thi di động sẵn dùng (OrbitAgents_v3.3.0.exe)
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
