# OrbitAgents

> **Ngôn ngữ / Language:** [English](README.md) · **Tiếng Việt**

**Hệ thống Điều phối Multi-Agent Cục Bộ & Chia Tải Quota Đa Tài Khoản cho VS Code và Antigravity IDE**

- **Trang giới thiệu & Hướng dẫn trực quan (GitHub Pages):** https://thehilichurl.github.io/Sub-Agency/
- **Tải trực tiếp (Windows x64 Portable `.exe`):** [OrbitAgents_v3.7.7.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.7.7.exe) (`10.61 MB` · `SHA-256: DA6F1523724F94FBFECD4104BADEC03A7C5777B99338E85DE49866A1575D3C06`)
- **Bản đầy đủ (`App + OrbitOCR` qua Git Clone):** `git clone https://github.com/TheHilichurl/Sub-Agency.git` — bao gồm sẵn `dist/OrbitAgents_v3.7.7.exe` và thư mục `OCR/` (`OrbitOCR 1.0.0` + model ONNX), tự đồng bộ ở lần chạy đầu!

![Giao diện OrbitAgents Desktop](docs/assets/desktop-app.png)

---

## Điểm mới ở phiên bản `v3.7.7`

- **Sửa triệt để hiển thị `_abs/` + `+0 -0` & Rollback đường dẫn ngoài (`crud/mod.rs` + `vscode-extension/extension.js`):** Giải mã khóa nội bộ `_abs/<Drive>/...` về đường dẫn chuẩn `C:/...` trên `applied_files`, `inspect_backup_diffs`, `rollback_backup`, `rollback_single_file`, `collectChangeStats` và nút **Review All** của VS Code — đồng thời tự khôi phục số dòng `+N -M` thật cho cả lịch sử chat đã lưu trước đó.
- **Khóa chống xung đột `SET_MODEL` vs `EXECUTE_JOB`, nạp `learned_model_headers.json` an toàn UTF-8 BOM, làm sạch Playbook & X-Ray Zero-DOM (`content/index.ts` + `background/index.ts` + `broker/mod.rs` + `zeroDomClient.ts` + `completionDetector.ts`):** Cấm đồng bộ nền `SET_MODEL` lật ngược tab `Neon` đang chạy về `Heli`, tự bỏ UTF-8 BOM khi nạp header đã học, lọc sạch nút upsell Unicode (`Nâng cấp`, `Để sau`), ngừng nhồi playbook 4 giai đoạn vào câu chat ngắn (và không cho từ `"neon"` kích hoạt nhầm luật thiết kế UI), phát lại sự kiện NetTap đã đệm và ghi X-Ray telemetry `[ZD]` vào `bridge.jsonl`.

## Điểm mới ở phiên bản `v3.7.6`

- **Bỏ hoàn toàn giới hạn cứng `900s` (Unlimited Wall-Clock Wait chuẩn Antigravity) & Xung nhịp suy luận sống (`broker` + `mcp` + `vscode-extension` + `completionDetector.ts`):** Loại bỏ giới hạn thời gian cứng `900s` tự hủy task trên VS Code Chat và `await_blindbox`/`spawn_agents` (`timeout_sec = 0` chờ thụ động đến khi hoàn tất, lỗi thật hoặc người dùng bấm Stop), nâng `job_timeout_sec` lên `900s`, bổ sung xung nhịp `Thinking… (Xs)` mỗi `10s` trên tab ẩn + cứu hộ chỉ-đọc SSR `/app/<cid>` 0-quota và nâng ngưỡng kiên nhẫn deep-thinking trên tab Chrome (`420s` quiet / `600s` tổng).
- **Khóa học Header chỉ từ `StreamGenerate`, Sửa lỗi dừng sớm ở Turn 1 & Lọc nút Upsell (`netTap.ts` + `zeroDomClient.ts` + `broker` + `domAdapter.ts`):** Chỉ thu header model từ `StreamGenerate`/`GenerateContent` và cấm RPC nền `[3, null]` ghi đè header có effort tường minh (`4_neon_high` `[3, 2]`); gỡ bỏ câu nhắc tiêu cực `"0 tool turns remaining"` gây ảo giác chạm giới hạn công cụ ở Turn 1 và mở rộng bộ tự ép chạy tiếp tiếng Việt/Anh; lọc sạch nút `"Nâng cấp"` / `"Để sau"` khỏi menu chọn model Gemini.

## Điểm mới ở phiên bản `v3.7.3`

- **Miễn nhiễm 4 lớp trước lỗi biến dạng Markdown trên Web AI (`delimiter.ts` + `domAdapter.ts` + `crud/mod.rs`):** Yêu cầu bọc `<blindbox_ops>` / `<blindbox_request>` trong khung 4 dấu backtick để bộ render Markdown của Claude, DeepSeek và tab Chrome Gemini giữ nguyên văn `__dunders__` của Python (`__file__`, `__name__`, `__main__`), dấu `\\`, thụt đầu dòng 4 dấu cách và khối ` ``` ` lồng nhau; bổ sung khóa chống chèn ` ``` ` trong `extractResponsePreservingCode` khi đang mở `<file_write>` và lưới an toàn tự khôi phục dunder Python trong `crud/mod.rs`.

## Điểm mới ở phiên bản `v3.7.2`

- **Ổn định Zero-DOM cho Deep Thinking & Làm sạch Prompt Wrapper (`zeroDomClient.ts` + `tabLifecycle.ts` + `completionDetector.ts` + `delimiter.ts`):** Gỡ bỏ ngưỡng cắt sớm 75s sau gói keepalive 60s `[{"37":[0]}]` để `Neon (High)` suy luận trọn vẹn trên prompt lớn (`timeoutMs=300s`, `firstByteCapMs=150s`, `thinkingLimitMs=240s`), nhận diện đầy đủ câu lỗi tạm thời tiếng Việt/Anh (tránh đẩy nhầm `FORMAT_ERROR` và chặn rò rỉ lên khung chat preview), loại bỏ cụm từ kích hoạt bộ lọc prompt-injection trong wrapper, và không mở tab Chrome treo `210s` trên cùng tài khoản sau 2 lỗi `GEMINI_TRANSIENT_ERROR` liên tiếp.

## Điểm mới ở phiên bản `v3.7.0`

- **Không giới hạn lượt gọi công cụ (`∞`) kiểu Antigravity + Smart Loop Breaker + Nén ngữ cảnh trượt trong Job (`config` + `broker` + `native_ui.rs`):** Chuyển mặc định `max_worker_tool_turns = 0` (`Unlimited ∞`), gỡ bỏ hoàn toàn đếm ngược 12 lượt gây ảo giác `"0 lượt gọi công cụ còn lại"`. Bảo vệ chống kẹt vòng lặp bằng Smart Loop Breaker (cảnh báo khi lặp vô ích 3 lượt, tự tổng hợp bàn giao ở lượt 5), tự nén lịch sử checkpoint cũ (giữ nguyên 4 lượt gần nhất) và thêm mục chọn `Tool Turns Limit` ngay trên Desktop App.
- **Triệt tiêu tận gốc lỗi Auto-Failover & `"I encountered an error doing what you asked"` (`zeroDomClient.ts` + `tabLifecycle.ts` + `completionDetector.ts` + `broker`):** Thêm bộ làm sạch động `x-goog-ext-525001261-jspb` cho từng request (xóa `cid` rò rỉ ở index `4`, sinh mới UUIDv4 ở index `16`, đồng bộ build label ở index `17`, chặn nhiễm chéo header giữa Helium/Neon), chặn lọt thông báo lỗi tạm thời lên khung chat preview, phát hiện sớm stall keepalive 60s + tự phục hồi nhanh trên Zero-DOM trước khi fallback tab Chrome, và tăng cooldown slot lỗi lên `120s`.

## Điểm mới ở phiên bản `v3.6.8`

- **Hiển thị gọn đúng tên Model trên Desktop App (`native_ui.rs`):** Cắt bỏ đoạn mô tả dài `[Provider] ... • ` trong ComboBox chọn model (chỉ hiện tên model ngắn gọn + `.truncate()`), xử lý dứt điểm lỗi phình cột trái đẩy cột phải tràn màn hình.
- **Loại bỏ chế độ `Task (Remote)` hay treo & Sửa trạng thái tiến trình (`native_ui.rs` + `extension.js` + `tabLifecycle.ts`):** Gỡ bỏ nút `Task (Remote)` gây treo 100s+ trên `executeGraphqlStream` của Gemini, đồng thời chuyển trạng thái sang `Thinking (...)` trước `EXECUTE_JOB` để VS Code không bị đứng mãi ở `"Loading Google Gemini page..."`.
- **Sửa lỗi đọc nhầm lượt DOM cũ khi nối tiếp hội thoại & Kỷ luật Orchestrator (`broker/mod.rs` + `delimiter.ts`):** Tắt `is_continuation` cũ khi `stateless_turn_mode` đang bật để lượt chat kế tiếp trong cùng phiên không bao giờ đọc nhầm bong bóng DOM lượt trước, và chuẩn hóa luật Orchestrator lên kế hoạch 1 lần → giao toàn bộ cho worker nhanh → chỉ kiểm tra kết quả cuối.

## Điểm mới ở phiên bản `v3.6.1`

- **Sửa lỗi tràn/cắt giao diện Desktop App (`native_ui.rs`):** Khóa `set_max_size` cho cả 4 khung bảng điều khiển, thêm `max_height` cho thanh cuộn của `CONTROLS & MODEL` và `BRIDGE SETUP` để các nút bên dưới không bị cắt, đồng thời trừ bề rộng thanh cuộn trong lưới 2 cột `CHROME ACCOUNTS` để thẻ bên phải và nút `—`/`□`/`×` luôn nằm gọn trong cửa sổ.
- **Tự neo OrbitAgents vào khung Copilot Chat (Secondary Side Bar) trong VS Code (`extension.js`):** Tự động chuyển `orbitagents.chatView` vào khung chat bên phải của Copilot (`workbench.panel.chat`) và luôn focus lại đúng khung chat này khi bấm `Ctrl+Alt+O` / Status Bar — hết cảnh lỡ đóng lại mở khung mới `#2`.
- **Giảm mạnh lỗi `DOM_ERROR` / Auto-failover trên Gemini (`broker` + `zeroDomClient` + `delimiter`):** Ngừng gửi `REFRESH_QUOTA` vào các slot đang `Busy`, bỏ mốc poll quá gắt `10s`/`30s` (mặc định `300s`), làm sạch câu chữ system prompt mặc định, ẩn dòng lỗi tạm `"I encountered an error doing what you asked"` khỏi khung live preview và tự xóa header cũ + làm mới token `SNlM0e` khi gặp lỗi tạm thời.

## Điểm mới ở phiên bản `v3.6.0`

- **Sửa triệt để lỗi quên ngữ cảnh sớm & Bổ sung Sổ cái hành động (`Daemon` + `VS Code`):**
  - Sửa công thức ngân sách ký tự lịch sử (từ 5% lên `45%` ngưỡng token: `48 KB – 240 KB` theo Claude/DeepSeek/Gemini, giữ tới 60 lượt), luôn giữ `[COMPACTED SESSION CONTEXT]` (`pending_handoff`) ngay cả khi VS Code đã gửi `[STATELESS CONVERSATION HISTORY]`, sửa lỗi tăng `est_chars` bậc hai $O(N^2)$ thành tuyến tính $O(N)$, thêm `[SESSION ACTION LEDGER]` ghi nhận file đã sửa & trạng thái verify qua từng lượt, và giữ nguyên 8 lượt gần nhất khi auto-compact.
- **Nâng cấp Terminal Windows, `bg_*` tương tác, Điều khiển Process/Port/Window & Chống từ chối PC (`Daemon` + `Extension`):**
  - Nâng cấp `<run_cmd>`: tự dịch chuỗi `&&` cho PowerShell 5.1 (`translate_ps51_chain`), ép UTF-8 (`chcp 65001`) hết lỗi font Tiếng Việt, đặt `stdin(null)` chống treo prompt tương tác, diệt trọn cây tiến trình con khi timeout, hỗ trợ `shell="powershell|cmd|pwsh"`, `cwd` ngoài workspace và mở rộng output lên `(2500, 5500)` ký tự.
  - Bổ sung `<bg_input>`, `<bg_signal>`, nâng cấp `<bg_status>` quét toàn bộ cây tiến trình con (tổng RAM + cổng TCP đang listen), thêm `<process_inspect>`, `<process_kill>` (đóng mềm trước + tự bảo vệ IDE/OrbitAgents/hệ thống), `<port_list>`, `<window_control>`, và mở rộng chống từ chối thao tác PC/terminal/process (tối đa 2 lần nudge).
- **Gói 7 Built-in Skills nhúng sẵn, `/create-skill`, Rule `globs`, Conversation Manager Pro & Two-Phase Plan → Execute:**
  - Nhúng sẵn **7 Built-in Skills** trong file `.exe` (`skill-creator`, `systematic-debugger`, `code-reviewer`, `refactor-architect`, `ui-craftsman`, `windows-ops`, `security-auditor`), hỗ trợ `<create_skill>`, đọc file phụ `references/` trong `<read_skill>`, autocomplete `/create-skill` + `/skill:<name>`, hỗ trợ frontmatter `globs:` cho `.agents/rules/*.md`, tra cứu hội thoại chéo phiên `<list_conversations>`/`<read_conversation>`, tìm kiếm/ghim/đổi tên/lưu trữ trong History Drawer, và bàn giao **Plan → Execute 2 pha** khi bấm `Proceed ✓` (tự chuyển sang `worker_model` nhanh, mặc định `Helium`).

## Điểm mới ở phiên bản `v3.5.0`

- **Sửa lỗi bắt nhầm chữ `"Hoàn thành"` / Status Chrome trong DOM (`Extension MV3`):**
  - Bổ sung `isUiStatusChromeText` trong `domAdapter.ts` để bỏ qua các chip trạng thái đứng riêng lẻ trên giao diện Việt/Anh (`Hoàn thành`, `Completed`, `Done`, `Thinking`, `Đang suy nghĩ`, `Show thinking`, `Thought for Ns`), ưu tiên chọn turn khớp `nonce` trước node DOM không có nonce, và chặn cơ chế cứu plain-text sau 4 giây trong `completionDetector.ts` không bao giờ trả `"Hoàn thành"` làm kết quả cuối.
- **Chống từ chối quyền thao tác đa lượt, Nâng cấp System Prompt & Lọc lịch sử chống nhiễm độc (`Extension` + `Daemon`):**
  - Viết lại `buildWorkerPrompt` theo mô hình **XML Host Bridge Execution Model** + kỷ luật thực thi chuẩn Antigravity để model không bao giờ hiểu nhầm là "không có quyền truy cập filesystem/IDE" sau khi đã gọi tool. Mở rộng `Anti-Refusal Auto-Nudge` cho mọi lượt gọi tool (`!meta.refusal_nudged && meta.tool_turns < max_worker_turns`), bổ sung nhận diện câu từ chối Tiếng Việt/Anh, và tự lọc bỏ các câu từ chối sai cũ khỏi ngữ cảnh ở cả daemon `SessionContextState` lẫn VS Code `_buildRecentConversationBlock`.
- **Tối ưu Global Rule Antigravity + Tự động cài Companion Skill (`orbitagents-orchestrator`):**
  - Tinh gọn rule toàn cục `~/.gemini/GEMINI.md` và tự động đồng bộ thêm Skill bổ trợ (`~/.gemini/config/skills/orbitagents-orchestrator/SKILL.md` + `.agents/skills/orbitagents-orchestrator/SKILL.md`) hướng dẫn chi tiết Pre-Flight Pool Audit, chọn model/provider/effort theo tác vụ, tách `write_files` song song không đụng khóa, duyệt biên nhận gọn và rollback.
- **Đưa kiến trúc Antigravity lên VS Code Extension & Sửa lỗi tô màu code (`Daemon` + `VS Code Extension`):**
  - Hỗ trợ nạp Rule phân cấp (`GEMINI.md` + `.agents/rules/*.md`), khám phá Skill theo nhu cầu qua `<read_skill name="..." />`, lệnh `/compact` và `/skill:<name>` ngay trong khung chat VS Code; thay bộ `highlightCode` cũ bằng tokenizer 1 lượt theo ngôn ngữ (sửa triệt để lỗi vỡ flag CLI như `npm class="tok-cmt">—prefix`).

## Điểm mới ở phiên bản `v3.4.1`

- **Giữ bền ngữ cảnh hội thoại xuyên suốt Reload & Khởi động lại App (`VS Code` + `Local Daemon`):**
  - Sửa lỗi thứ tự nạp `.context.json` trong `Broker::dispatch_blindbox_specs` (nạp lịch sử từ đĩa TRƯỚC khi gọi `.or_default()`), bổ sung `release_session_pin` (`preserve_context: true`) khi reload/đóng panel/New Chat/Stop để chỉ thao tác `Undo` mới xóa lịch sử trên đĩa; sửa `vscode-extension/extension.js` `handleUserPrompt` luôn gửi `[STATELESS CONVERSATION HISTORY]` ở mọi lượt chat mà không chèn trùng lặp, bỏ `[REPO SYMBOL MAP]` cho câu chào/hỏi lịch sử ngắn (`"chào bạn bạn xem được lịch sử chat chưa"`), đồng thời khử trùng lặp model Claude (`Sonnet 5.5` / `Haiku 5.5`) và dọn alias lẫn họ model.
- **Tự do chỉ định Model, Provider & Effort theo từng tác vụ (`Người dùng` / `Antigravity MCP` / `Lead Orchestrator`):**
  - Cho phép truyền `provider`, `model` / `model_override`, và `effort` linh hoạt qua `spawn_agents`, `dispatch_blindbox` lẫn `<spawn_worker>`, gỡ bỏ trần giới hạn `cap_subworker_model` để gọi mọi model đã mở khóa trên các Chrome slot (`Helium`, `Neon`, `Carbon`, `Claude Sonnet 5.5/Opus/Haiku`, `DeepSeek R1/V3`), ưu tiên cao hơn `manual_slot_models` + `smart_effort_routing`, và kiểm tra tính khả dụng qua `resolve_and_validate_task_model` kèm thông báo danh sách model mở khóa khi bị từ chối.
- **Ổn định Vòng lặp Tool, Chặn Lỗi Cú Pháp, Tách Ngưỡng Auto-Compact & Đồng bộ Follow-up Zero-DOM (`PLAN_01`–`PLAN_05`):**
  - Giữ mặc định `max_worker_tool_turns = 12` kèm override an toàn qua biến môi trường `ORBIT_MAX_WORKER_TOOL_TURNS` / `BLINDBOX_MAX_WORKER_TOOL_TURNS` và kiểm tra `>= 1`; bỏ cảnh báo cấm đọc tool sớm ở Turn 3 thay bằng nhắc mốc hợp lý và 1 lượt tổng hợp/handoff trước khi báo `TOOL_TURN_LIMIT_EXCEEDED`; thêm bộ đếm chặn lặp lỗi cú pháp `<blindbox_request>` (`TOOL_SYNTAX_ERROR` sau 2 lần sửa không chạy lặp 3x vô ích); chừa lượt dự phòng cho self-audit/recovery nudge; tách riêng `AUTO_COMPACT_PERCENT` (`88.0%`) theo token với `AUTO_COMPACT_MAX_TURNS` (`24`) và giữ nguyên `pinned_sessions` khi session còn job đang chờ/chạy; đồng thời khóa sở hữu Chrome Tab trong `TabLifecycleController.sendFollowupPrompt` để `turn_index === 1` không cướp luồng DOM hay làm chết fallback khi `workerTabId === null`.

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

## Kiến trúc & Tính năng cốt lõi (`v2.0.0` – `v3.7.7`)

- **Đóng gói duy nhất 1 file `.exe` (`10.58 MB`, `WINDOWS_GUI`):** Nhúng sẵn Rust Local Daemon + giao diện Desktop `egui`, Unpacked Chrome Extension MV3 (thuần **Zero-CDP**, giao tiếp qua Chrome Native Messaging) và VS Code Sidebar Extension — người dùng cuối không cần cài Python hay Node.js.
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

1. **Tải lẻ file `.exe`:** Tải **[OrbitAgents_v3.7.7.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.7.7.exe)** — **hoặc** `git clone https://github.com/TheHilichurl/Sub-Agency.git` để lấy trọn bộ cả `dist\OrbitAgents_v3.7.7.exe` lẫn thư mục `OCR\` (`OrbitOCR 1.0.0` + model PP-OCRv6 / ZaloRec).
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

# 1. Chạy toàn bộ unit & integration test Rust (52 unit + 38 integration = 90 tests)
cargo test --manifest-path daemon\Cargo.toml

# 2. Kiểm tra VS Code Webview DOM suite (15 assertions)
node scripts\test_webview_dom.mjs

# 3. Kiểm tra typecheck, build & test Extension MV3 (75 tests) + xuất dist\OrbitAgents_v3.7.7.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` tự động chạy `npm ci` trong `extension/` khi mới clone, chạy typecheck + `75` test Extension MV3, kiểm tra cú pháp VS Code Extension & inline Webview, biên dịch binary `WINDOWS_GUI`, nhúng icon + cả 2 extension và tạo `dist\OrbitAgents_v3.6.8.exe`.

---

## Cấu trúc Dự án

```text
Sub-Agency/
├── dist/                 # File thực thi di động sẵn dùng (OrbitAgents_v3.7.7.exe)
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
