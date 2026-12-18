# Kế hoạch Nâng cấp Hệ thống Công cụ Hỗ trợ (OrbitAgents / blindbox-broker)

## 1. Bối cảnh & Mục tiêu

Bộ công cụ thực thi cốt lõi của **OrbitAgents** (đọc/ghi/vá tệp có kiểm soát, tìm kiếm, Git, test/lint, LSP, DAP debug, PC GUI kèm OCR, MCP, tiến trình nền và spawn sub-worker) hiện đã phủ tốt phần thao tác mã nguồn. Để **giảm độ trễ xử lý, cắt giảm số vòng round-trip thừa và hạn chế lỗi lặp hoặc trả lời lệch ngữ cảnh khi vận hành thực tế**, trọng tâm nâng cấp tiếp theo là tầng **quan sát trạng thái (Observability)**, **nén ngữ cảnh tự động** và **độ chính xác của bộ điều phối prompt**.

Mọi hạng mục trong kế hoạch này tuân thủ nghiêm ngặt 6 bất biến kiến trúc trong `AGENTS.md`:

- **Zero-CDP tuyệt đối:** Không sử dụng Playwright, Puppeteer, Selenium hay cờ `--remote-debugging-port`; mọi telemetry trình duyệt đi qua MV3 Extension và Chrome Native Messaging.
- **Local-First & Scoped CRUD:** Dữ liệu và bản sao lưu nằm hoàn toàn cục bộ, giữ nguyên giới hạn `write_files` và cơ chế khóa tệp nguyên tử.
- **Pass-by-Reference:** Trả về dữ liệu có cấu trúc, gọn nhẹ, tránh dump văn bản hoặc HTML thô gây phình ngữ cảnh.

## 2. Tổng quan 6 Hạng mục Ưu tiên

| Ưu tiên | Hạng mục | Công cụ / Cơ chế đề xuất | Tác động chính | Phạm vi mã nguồn dự kiến |
| --- | --- | --- | --- | --- |
| P0 | Chống nhiễm ngữ cảnh & lặp prompt | Làm sạch follow-up wrapper, phân tách rõ chế độ hỏi đáp vs sửa code | Giảm hẳn tình trạng trả lời lạc đề hoặc tự ép sửa UI khi người dùng chỉ đang hỏi | daemon/src/broker/mod.rs, daemon/src/crud/mod.rs, extension/src/background/zeroDomClient.ts |
| P0 | Quan sát Extension & Tab (Zero-CDP) | ext_state, ext_console, ext_dom_probe | Debug extension/selector trong 1 lượt thay vì chụp màn hình OCR lặp lại | extension/src/, daemon/src/native_msg/, daemon/src/broker/ |
| P0 | Snapshot Trạng thái Workspace | workspace_snapshot, last_verify_result | Gom 3–4 lệnh khám phá đầu phiên vào 1 phản hồi JSON gọn | daemon/src/crud/mod.rs, daemon/src/storage/, daemon/src/broker/ |
| P1 | Đo Hiệu năng & Truy vết Độ trễ | perf_trace, bench_cmd | Xác định chính xác nút thắt ở daemon, OCR, native messaging hay web worker | daemon/src/broker/, daemon/src/ocr/, daemon/src/storage/ |
| P1 | Kiểm tra Phụ thuộc & Xung đột | dep_inspect, dep_audit | Soi nhanh cây phụ thuộc và lỗ hổng cho cả Rust (Cargo.toml) và Node (package.json) | daemon/src/crud/mod.rs, daemon/src/mcp/ |
| P2 | Độ ổn định & Ergonomics Lõi Tooling | Lỗi có cấu trúc, auto_verify, cắt gọn thông minh, tool_health | Giảm lỗi vá file lệch dòng, tự phục hồi trong 1 lượt và chống tràn token | daemon/src/crud/, daemon/src/mcp/, daemon/tests/ |

## 3. Chi tiết Kỹ thuật từng Hạng mục

### 3.1. Chống nhiễm ngữ cảnh & Siết độ chính xác Bộ điều phối Prompt (P0)

**Vấn đề ghi nhận thực tế:**

- Ở các lượt tiếp nối (`schedule_ready_jobs`), khối hướng dẫn follow-up có thể bị chèn lặp và đính kèm cả playbook sửa giao diện ngay cả khi người dùng chỉ đặt câu hỏi.
- Khi hết ngân sách lượt đọc (Turn 3), thông điệp chuyển pha trong `handle_job_result` đang ép model xuất ngay bản nâng cấp code/UI thay vì phân biệt giữa tác vụ sửa mã với tác vụ điều tra/hỏi đáp.
- Cơ chế nhớ file gần nhất (`recent_files`) và phục hồi phiên theo `lastConversationCtx` trong `zeroDomClient.ts` nếu không kiểm tra khóa phiên chặt dễ kéo ngữ cảnh cũ sang cuộc trò chuyện mới.

**Giải pháp đề xuất:**

1. **Chống lặp wrapper follow-up:** Đảm bảo khung hướng dẫn chỉ được gắn đúng 1 lần trước khi gửi sang worker.
2. **Chuyển pha theo đúng ý định (Intent-aware Phase Transition):** Chỉ chèn lệnh thúc ghi file khi phiên được phân loại là tác vụ chỉnh sửa; với tác vụ hỏi đáp hoặc phân tích, nhắc model tổng hợp kết quả và trả lời trực tiếp.
3. **Cô lập khóa hội thoại cho Zero-DOM Recovery:** Chỉ phục hồi theo `conversationCtx` khớp đúng `job_id` / `session_key`, không rơi về biến dùng chung `lastConversationCtx` của phiên trước.
4. **Cảnh báo sớm khi trộn khối ghi file với khối trả lời:** Chuẩn hóa bộ phân tách phản hồi trong `extension/src/shared/delimiter.ts` để nếu một lượt có thao tác ghi đĩa hợp lệ thì luôn ưu tiên thực thi ghi đĩa và không làm thất lạc nội dung phản hồi.

### 3.2. Nhóm Công cụ Quan sát Extension & Tab (Zero-CDP Telemetry)

**Vấn đề hiện tại:**
Khi Chrome Extension (`extension/src/background/`, `extension/src/content/`) gặp lỗi runtime, lệch selector DOM (`config/selectors.json`) hoặc tab bị kẹt trạng thái, agent phải vòng qua log thủ công hoặc gọi `pc_gui` chụp ảnh/OCR — vừa chậm vừa dễ thiếu thông tin.

**Giải pháp kiến trúc (tuân thủ Zero-CDP):**

- Cài đặt bộ đệm vòng (ring buffer, giới hạn 200 bản ghi/slot) ngay trong `extension/src/shared/` để thu thập `console.error`, `console.warn`, `unhandledrejection` và sự kiện chuyển trạng thái worker.
- Đẩy telemetry theo nhu cầu (pull-on-demand) qua kênh **Chrome Native Messaging** hiện có (`daemon/src/native_msg/`) về bộ nhớ đệm của `daemon/src/broker/`.

**Công cụ đề xuất:**

1. `ext_state` (`slot_id` tùy chọn): Trả về trạng thái từng `WorkerSlot` gồm trạng thái tab (`ready|busy|hibernated|needs_human`), trạng thái circuit breaker, domain hiện tại, độ trễ ping native messaging và thời điểm hoạt động gần nhất.
2. `ext_console` (`slot_id`, `level="error|warn|all"`, `tail="50"`): Đọc nhanh lỗi runtime gần nhất từ service worker và content script mà không cần mở DevTools.
3. `ext_dom_probe` (`slot_id`, `selector_key` tùy chọn): Đối chiếu nhanh bộ selector trong `config/selectors.json` trên DOM hiện tại; chỉ trả về `matched`, `count` và đoạn text mẫu tối đa 120 ký tự, tuyệt đối không dump toàn bộ DOM.

**Tiêu chí hoàn thành:**

- Thời gian phản hồi dưới 200ms khi extension đang kết nối.
- Không mở thêm cổng debug hay vi phạm chính sách MV3 `ISOLATED` world.

### 3.3. Nhóm Công cụ Snapshot Ngữ cảnh & Đồng bộ Trạng thái

**Vấn đề hiện tại:**
Ở mỗi tác vụ mới hoặc sau khi chuyển nhánh công việc, agent thường phải gọi rời rạc nhiều lệnh (`git_status`, `get_diagnostics`, `bg_status`, đọc `CHECKPOINT.md`) mới nắm được bức tranh tổng thể, làm tăng số lượt gọi công cụ không cần thiết.

**Công cụ đề xuất:**

1. `workspace_snapshot` (`include="git,diag,bg,backups,pool"`): Trả về một bản chụp JSON nén (giới hạn dưới 4 KB) gồm:
  - Danh sách tệp đang sửa/chưa commit (`git status --short` + diff stat).
  - Tổng hợp lỗi biên dịch/LSP nghiêm trọng nhất (tối đa 10 lỗi đầu kèm đường dẫn và số dòng).
  - Danh sách tiến trình nền đang chạy (`bg_proc`) và trạng thái cổng.
  - Bản sao lưu CRUD gần nhất trong thư mục `agent-workspace/backups/` phục vụ rollback.
  - Tóm tắt trạng thái các worker slot.
2. `last_verify_result`: Lưu cache kết quả lệnh kiểm thử/build/lint gần nhất (exit code, timestamp, hash của các tệp liên quan và 30 dòng lỗi đầu tiên) để tránh chạy lại các bộ test nặng khi mã nguồn chưa thay đổi.

**Tiêu chí hoàn thành:**

- Thay thế được ít nhất 3 lệnh khám phá rời rạc bằng 1 lời gọi duy nhất ở đầu tác vụ.

### 3.4. Nhóm Công cụ Đo Hiệu năng & Truy vết Độ trễ

**Vấn đề hiện tại:**
Khi một tác vụ chạy chậm hoặc nghẽn, hệ thống chưa có công cụ tích hợp để phân tách thời gian tốn ở đâu (hàng đợi broker, Native Messaging, web worker, `OrbitOCR.exe`, hay thao tác đĩa).

**Công cụ đề xuất:**

1. `perf_trace` (`job_id` tùy chọn hoặc `last_n="10"`): Gắn mốc thời gian (monotonic timestamps) trong `daemon/src/broker/` và `daemon/src/ocr/` để xuất bảng phân rã độ trễ (ms) theo từng pha:
  - `queue_wait_ms`
  - `native_dispatch_ms`
  - `worker_ttft_ms` (Time To First Token / phản hồi đầu tiên)
  - `worker_total_ms`
  - `crud_apply_ms`
  - `verify_cmd_ms`
  - `ocr_infer_ms` (nếu có dùng `pc_gui`)
Kèm thống kê `p50 / p95` để theo dõi hồi quy tốc độ giữa các phiên bản.
2. `bench_cmd` (`cmd`, `runs="5"`, `warmup="1"`, `timeout_sec="60"`): Chạy đo kiểm một lệnh build/test/script lặp lại có kiểm soát, trả về `min / median / p95 / max` giúp đánh giá hiệu quả tối ưu bằng số liệu thực tế.

**Tiêu chí hoàn thành:**

- Overhead của instrumentation nhỏ hơn 1ms cho mỗi job.
- Tự động xoay vòng dữ liệu trace (giữ tối đa 100 job gần nhất) để không phình dung lượng lưu trữ.

### 3.5. Nhóm Công cụ Kiểm tra Phụ thuộc & Xung đột

**Vấn đề hiện tại:**
Workspace kết hợp nhiều stack (Rust trong `daemon/`, Node/TypeScript trong `extension/` và `vscode-extension/`, C++/ONNX Runtime trong `OCR/`). Việc kiểm tra xung đột gói, phiên bản lỗi thời hoặc lỗ hổng bảo mật hiện phải gõ lệnh shell thủ công và tự lọc đầu ra rất dài.

**Công cụ đề xuất:**

1. `dep_inspect` (`ecosystem="cargo|npm|all"`, `package=""`, `duplicates_only="false"`):
  - Phân tích `Cargo.toml`/`Cargo.lock` và `package.json`/`package-lock.json`.
  - Trả về cây phụ thuộc rút gọn, phát hiện các crate/package bị trùng nhiều phiên bản và cảnh báo lệch giữa manifest với lockfile.
2. `dep_audit` (`ecosystem="cargo|npm|all"`, `severity="high"`):
  - Chạy kiểm tra lỗ hổng (tận dụng `cargo audit` / `npm audit --json` nếu có sẵn trên máy) và chuẩn hóa đầu ra thành danh sách ngắn gọn: tên gói, phiên bản hiện tại, mức độ rủi ro và phiên bản đề xuất nâng cấp.

### 3.6. Nâng cấp Độ ổn định & Hiệu suất Lõi Tooling (Cross-cutting)

1. **Phản hồi lỗi có cấu trúc kèm ngữ cảnh tự phục hồi:** Khi thao tác vá file thất bại do lệch anchor hoặc nội dung đã đổi, trả về mã lỗi cụ thể (`PATCH_ANCHOR_MISMATCH`, `LOCK_TIMEOUT`, `SCOPE_DENIED`) cùng 5–10 dòng mã thực tế quanh vị trí gần khớp nhất để agent tự sửa ngay lượt sau.
2. **Tùy chọn `auto_verify` sau khi ghi đĩa:** Mở rộng kiểm tra cú pháp nhanh ngay trong cùng biên nhận ghi tệp để tiết kiệm 1 vòng round-trip.
3. **Cắt gọn đầu ra thông minh (Smart Output Budgeting):** Giữ nguyên dòng lỗi gốc (`error[E...]`, dòng fail của test, đường dẫn file/line) và tóm tắt phần log lặp ở giữa, tránh cắt cụt ngẫu nhiên làm mất nguyên nhân lỗi.
4. **Công cụ kiểm tra sức khỏe đồng bộ (`tool_health`):** Một lệnh duy nhất kiểm tra trạng thái sẵn sàng của Native Messaging, `OrbitOCR.exe` + model ONNX, LSP, DAP adapter và các MCP server đang cấu hình.

## 4. Lộ trình Triển khai Đề xuất

### Giai đoạn 1 — Khắc phục Lệch ngữ cảnh & Quick Wins (Tuần 1)

- Sửa lỗi lặp wrapper follow-up, chuyển pha theo ý định trong `daemon/src/broker/mod.rs` và cô lập khóa phiên recovery trong `extension/src/background/zeroDomClient.ts`.
- Triển khai `workspace_snapshot`, `last_verify_result` và Smart Output Budgeting cho đầu ra lệnh dài.

### Giai đoạn 2 — Extension Observability chuẩn Zero-CDP (Tuần 2)

- Thêm ring buffer telemetry trong `extension/src/shared/` và handler trong `extension/src/background/` + `extension/src/content/`.
- Mở rộng giao thức trong `daemon/src/native_msg/` và đăng ký bộ công cụ `ext_state`, `ext_console`, `ext_dom_probe`.

### Giai đoạn 3 — Performance Telemetry & Benchmarking (Tuần 3)

- Gắn đo thời gian từng pha vào vòng đời job trong `daemon/src/broker/` và pipeline `daemon/src/ocr/`.
- Triển khai `perf_trace` và `bench_cmd`.

### Giai đoạn 4 — Dependency Hygiene & Kiểm thử Tích hợp (Tuần 4)

- Triển khai `dep_inspect`, `dep_audit` và `tool_health`.
- Bổ sung bộ test tích hợp mới tại `daemon/tests/phase9_tooling_observability.rs` và test unit tương ứng trong `extension/test/`.

## 5. Chỉ số Đánh giá Thành công (KPIs)

- **Tỷ lệ trả lời lệch hội thoại / tự bịa sửa UI:** Giảm về **0%** nhờ tách rạch ròi chế độ hỏi đáp và cô lập ngữ cảnh phiên.
- **Số lượt gọi công cụ trung bình / tác vụ:** Giảm **30–40%** nhờ `workspace_snapshot`, `auto_verify` và lỗi vá file có ngữ cảnh tự phục hồi.
- **Thời gian khoanh vùng lỗi Extension / DOM:** Giảm xuống còn **1 lượt gọi** (`ext_state` + `ext_console` / `ext_dom_probe`) thay vì vòng qua chụp màn hình OCR.
- **Tuân thủ kiến trúc:** 0 vi phạm Zero-CDP, 0 ghi tệp ngoài phạm vi `write_files`, toàn bộ kiểm thử hiện hữu trong `daemon/tests/` và `extension/test/` tiếp tục pass 100%.