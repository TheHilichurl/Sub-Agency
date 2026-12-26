# OrbitAgents

> **Ngôn ngữ / Language:** [English](README.md) · **Tiếng Việt**

**Nền tảng Điều phối Multi-Agent Tự trị & Gộp Bể Quota Cục bộ cho Antigravity IDE và VS Code**

OrbitAgents biến nhiều profile Google Chrome thương mại (Gemini, Claude, DeepSeek) thành đội ngũ Chrome sub-agent tự trị chạy song song **Zero-CDP**, kết nối thông qua 1 file chạy Rust duy nhất (`OrbitAgents.exe`), Chrome Extension Manifest V3, MCP Server cho Antigravity (`blindbox-broker`) và thanh Sidebar trực tiếp trong VS Code.

- **Trang chủ & Hướng dẫn trực quan:** https://thehilichurl.github.io/Sub-Agency/
- **Tải trực tiếp (Windows x64 Portable `.exe`):** [OrbitAgents_v4.1.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v4.1.0.exe) (`11.36 MB` · `SHA-256: A6FEFA776E0AF334C5F1EC7E356A0F800315BD8018BCEC56D1496900D57B5BF0`)
- **Bản đầy đủ (`App + OrbitOCR` qua Git Clone):** `git clone https://github.com/TheHilichurl/Sub-Agency.git` — kèm sẵn `dist/OrbitAgents_v4.1.0.exe` và thư mục `OCR/` (`OrbitOCR 1.0.0` + model ONNX), tự đồng bộ ở lần mở đầu tiên.

![OrbitAgents Desktop Control Plane](docs/assets/desktop-app.png)

---

## Điểm mới ở phiên bản `v4.1.0`

- **Ưu tiên Raw Wire (`NetTap`) & Miễn nhiễm lỗi KaTeX-`${...}` (`completionDetector.ts` + `domAdapter.ts` + `delimiter.ts`):** Luôn ưu tiên dữ liệu raw wire sạch từ tầng mạng (`netText`) thay vì text DOM đã qua bộ render Markdown/KaTeX khi trích xuất `<blindbox_ops>`, triệt tiêu hoàn toàn hiện tượng gộp dòng và đổi `||` → `\vert` trên các file JS/TS/PowerShell lớn có template literal `${...}`. Kèm nhắc bọc `<![CDATA[...]]>` và mở rộng bộ khôi phục KaTeX dự phòng.
- **Tự kiểm cú pháp JS/Python ngay sau ghi & Chống lặp sớm (`crud/mod.rs` + `broker/mod.rs`):** Tự động chạy `node --check` (+ quét `\vert`) cho `.js`/`.mjs`/`.cjs` và `python -B -m py_compile` cho `.py` ngay sau mỗi lượt `crud_apply`, trả về đúng số dòng lỗi trong `0` turn thừa. Nén `<web_fetch>` còn `2,200` ký tự/trang để nhẹ Turn 1, siết cảnh báo chống lặp sớm (`no_progress_streak >= 2`) và tự xóa `error_code` cũ khi job phục hồi thành công.
- **Định tuyến Classic EMA nhanh nhất & Khóa Effort thích ứng (`lifecycle.rs` + `broker/mod.rs`):** Xếp hạng các profile Classic nhanh đã xác thực (`<60s` EMA) lên trước slot chậm (`≥300s`) và React fallback ngay từ Turn 1 và các lượt xoay ping-pong; giữ bước hạ effort đơn điệu, khóa effort theo job khi cần cứu và chặn dừng sớm trên lượt chỉ ghi file khi `TASK PLAN` chưa xong.
- **Cổng kích hoạt tự chọn (Opt-In Gate) & Tự cấu hình 1-Prompt cho Antigravity MCP (`bootstrap/mod.rs` + `mcp/mod.rs` + `SKILL.md`):**
  - **Bật Orbit mới hỏi 1 lần · Tắt thì im lặng hoàn toàn:** Global Rule (`~/.gemini/GEMINI.md`) và Skill (`orbitagents-orchestrator`) hướng dẫn Antigravity kiểm tra ngầm `list_capabilities` — nếu Orbit tắt thì im lặng dùng tool mặc định; nếu Orbit đang chạy thì hỏi xác nhận **đúng 1 lần mỗi phiên** trước khi bung Chrome sub-agents.
  - **Tải về → Mở Orbit → 1 prompt vào Antigravity là xong:** Mở `OrbitAgents.exe` tự cài vào `C:\SubAgentsBridge\`, tự cấu hình `~/.gemini/config/mcp_config.json`, đồng bộ Global Rule + Skill và đăng ký Chrome Native Messaging.
- **Giao diện Desktop Dark Theme (Obsidian / Graphite) & Toast trung thực (`native_ui.rs` + `vscode-extension/extension.js`):** Chuyển nền tím nhợt sang Dark Mode trung tính sắc nét, làm lại bộ nút chính/xanh/đỏ tương phản cao, nâng cấp toàn bộ 4 cửa sổ popup với nền phủ tối + khung nổi + badge màu cho từng nhóm skill, sửa dứt điểm lỗi đè chữ `● LIVE` + `Stop` trên card đang chạy và lệch số Global skill; VS Code Sidebar chỉ hiện toast xanh khi hoàn tất thực sự (hiện cảnh báo vàng nếu dừng sớm hoặc bị từ chối).

---

## Cách Antigravity IDE & OrbitAgents phối hợp làm việc

| Tầng | Vai trò |
| :--- | :--- |
| **Antigravity IDE** *(Control Plane)* | Đóng vai **Nhạc trưởng mỏng (Orchestrator)**: nắm kiến trúc, quét nhanh dự án qua `scan_workspace` / `workspace_snapshot` (`<4 KB`), chia việc nhiều file thành các lát `write_files` tách biệt, gọi `spawn_agents(wait: true, is_orchestrator: false)` và duyệt biên nhận gọn. |
| **OrbitAgents Daemon** *(Local Broker)* | Đảm bảo **Pass-by-Reference**, khóa file nguyên tử chống ghi đè, chặn Path Traversal/`.git`/`.env`, tự backup trước khi ghi vào `<workspace>/agent-workspace/backups/`, tự kiểm cú pháp & chạy `verify_cmd`, xoay vòng quota và hỗ trợ `rollback_blindbox` trong 1 giây. |
| **Các Profile Chrome** *(Zero-CDP MV3)* | Chạy trên Google Chrome gốc ẩn (`1280×720`, tuyệt đối không dùng Playwright/Selenium/CDP). Các worker tự đọc file, chạy lệnh/test, ghi & tự sửa code rồi trả biên nhận ngắn để **tiết kiệm tối đa context và quota của Antigravity** trên các task dài nhiều turn. |

> **Dùng độc lập trên VS Code:** OrbitAgents tích hợp sẵn VS Code Chat Sidebar (`Ctrl+Alt+O`) hoạt động độc lập không cần Antigravity hay Copilot — hỗ trợ nhiều cửa sổ chat song song, kéo thả file/ảnh/PDF, theo dõi `TASK PLAN`, duyệt Diff 2 cột và Undo 1 click.

![OrbitAgents in VS Code](docs/assets/vscode-chat.png)

---

## Bắt đầu nhanh (Người dùng cuối)

1. **Tải về:** Tải **[OrbitAgents_v4.1.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v4.1.0.exe)** — hoặc `git clone https://github.com/TheHilichurl/Sub-Agency.git` để có sẵn bộ `OCR/` (`OrbitOCR 1.0.0`).
2. **Mở lần đầu:** Nhấp đúp `OrbitAgents_v4.1.0.exe`, chọn thư mục dữ liệu trên `C:\` (mặc định `C:\SubAgentsBridge` / `C:\OrbitAgents`). App tự giải nén Extension MV3, đăng ký Native Messaging, cài VS Code Sidebar, cấu hình `~/.gemini/config/mcp_config.json` và đồng bộ `~/.gemini/GEMINI.md` + skill `orbitagents-orchestrator`.
3. **Kết nối tài khoản Chrome:** Bấm **`+ Add Profile`** (hoặc **`Setup`**) để đăng nhập Gemini / Claude / DeepSeek, sau đó bật **Master Switch: ON**.
4. **Sử dụng ngay:**
   - **Với Antigravity IDE:** Reload MCP 1 lần (hoặc nhắn *"kiểm tra / setup OrbitAgents"*). Khi OrbitAgents đang chạy, Antigravity sẽ hỏi 1 lần đầu phiên để kích hoạt cơ chế sub-agent song song; khi tắt OrbitAgents, Antigravity hoạt động bình thường không hỏi thêm.
   - **Với VS Code:** Nhấn `Ctrl+Alt+O` để mở khung chat OrbitAgents.

---

## Pull về phát triển & Tự Build từ mã nguồn

Toàn bộ mã nguồn, cấu hình, asset và bộ test cần thiết đều nằm đầy đủ trong repo — chỉ cần clone là build và tiếp tục phát triển ngay.

### Yêu cầu môi trường
- **Windows 10/11 (x64)** kèm **PowerShell 5.1+**
- **Rust toolchain** (`rustup` / `cargo`, GNU `windres` hoặc MSVC)
- **Node.js 20+**

### Thứ tự Build & Test chuẩn trên bản clone mới

```powershell
git clone https://github.com/TheHilichurl/Sub-Agency.git
cd Sub-Agency

# 1. Tự cài npm deps (npm ci), typecheck, bundle & test Extension MV3 (123 tests),
#    kiểm tra cú pháp VS Code Webview và đóng gói dist\OrbitAgents_v4.1.0.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1

# 2. Chạy toàn bộ Rust Daemon unit tests (77 tests)
Push-Location daemon; cargo test --lib; Pop-Location

# 3. Chạy bộ kiểm thử VS Code Webview Headless DOM + Node Host (21 assertions)
node scripts\test_webview_dom.mjs
```

> **Lưu ý:** Trên bản clone mới, chạy `scripts\build_single_exe.ps1` (hoặc `npm --prefix extension ci; npm --prefix extension run build`) **trước** `cargo test`, vì crate `daemon` nhúng trực tiếp các bundle `extension/dist/*.js` bằng `include_bytes!`. Bạn cũng có thể chạy trọn gói kiểm định 1 lệnh: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify_release.ps1 -SkipLiveE2E`.

---

## Cấu trúc Dự án

```text
Sub-Agency/
├── .agents/skills/orbitagents-orchestrator/  # Skill đồng hành cho Antigravity (tự đồng bộ toàn cục khi mở app)
├── config/               # Mẫu cấu hình mặc định (system.toml, providers.toml, selectors.json, setup-guide.html)
├── daemon/               # Rust Local Daemon, Broker, MCP Server/Client Hub, CRUD Engine, Bootstrap & egui UI
├── dist/                 # File thực thi di động duy nhất (OrbitAgents_v4.1.0.exe)
├── docs/                 # Trang giới thiệu GitHub Pages & ảnh hướng dẫn (docs/index.html)
├── extension/            # Chrome Extension MV3 TypeScript (Zero-CDP Content Script + Zero-DOM Service Worker)
├── OCR/                  # Bộ OrbitOCR 1.0.0 (OrbitOCR.exe, ONNX Runtime DLLs, model PP-OCRv6/ZaloRec, mã nguồn C++)
├── scripts/              # build_single_exe.ps1, verify_release.ps1, test_webview_dom.mjs, verify_vscode_webview.mjs, e2e_orbit_suite.mjs
├── vscode-extension/     # VS Code Sidebar & Multi-Window Chat Panel Extension
├── AGENTS.md             # Đặc tả kiến trúc & các bất biến hệ thống
├── README.md             # Tài liệu Tiếng Anh
└── README.vi.md          # Tài liệu Tiếng Việt
```

---

<details>
<summary><strong>Tính năng nền tảng & Lịch sử các phiên bản trước (v2.0.0 – v4.0.6)</strong></summary>

- **1 file `.exe` duy nhất (`WINDOWS_GUI`):** Nhúng sẵn Rust daemon + giao diện desktop egui, Chrome Extension MV3 và VS Code Sidebar — người dùng cuối không cần cài Python hay Node.js.
- **73 Công cụ tự trị cục bộ & External MCP Hub:** Scoped CRUD có khóa file & auto-backup, streaming grep tới 256 MB, đọc PDF/DOCX/XLSX/PPTX, Unified DAP Debugger (`debugpy`/`js-debug`/`lldb-dap`), quản lý tiến trình nền & cổng mạng, Windows UI Automation, `OrbitOCR 1.0.0` offline, và kết nối chuẩn `mcpServers` tới các MCP server ngoài.
- **v4.0.0 – v4.0.6:** Bộ giải mã Gemini 4 `processSession` & `executeGraphqlStream` chống failover giả, bộ lọc 4 lớp chống chip rác UI/Canvas + giải cứu `hNvQHb` 0-quota, xoay phiên stateless chống quên ngữ cảnh, chọn lọc skill theo ngữ cảnh, tự thử lại khi gặp bộ lọc an toàn, ưu tiên Classic hơn React và cổng chặn dừng sớm khi kế hoạch chưa xong.
- **v3.4.0 – v3.9.0:** Quản lý đa nhà cung cấp (Gemini 5h + Weekly, Claude, DeepSeek), Adaptive Effort 2 pha, lượt tool không giới hạn (`∞`) kèm Smart Loop Breaker, thư mục nạp nhiều Skill tùy biến, định tuyến tài khoản đa chế độ (`Sticky Session` / `Drain One-by-One` / `Round-Robin`) có vùng đệm quota (`5h > 15%` & `weekly > 30%`), và lưu phiên VS Code bền vững qua restart.

</details>
