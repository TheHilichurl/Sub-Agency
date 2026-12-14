# BLINDBOX-BROKER — REAL-WORLD INTEGRATION AUDIT REPORT

**Môi trường kiểm định:** Windows 11 (`Microsoft Windows NT 10.0.26300.0`), `blindbox-broker.exe` (release), Microsoft Edge (`PID 19528`, `HWND 0x10450`), Chrome (`C:\Program Files\Google\Chrome\Application\chrome.exe`).  
**Phương pháp:** Đọc đối chiếu toàn bộ mã nguồn theo `file:line` kết hợp chạy probe thực tế qua `scripts/live_smoke_test.ps1` và lệnh chẩn đoán `blindbox-broker.exe doctor`.

---

## 1. PHÂN BIỆT PHẠM VI ĐÃ CHẠY THỰC TẾ VS CẦN THAO TÁC THỦ CÔNG

### Đã chạy thực tế trên máy thật (Automated Live Probes)
* **Test 1A (`doctor registry`):** Kiểm tra trực tiếp HKCU Registry cho Chrome & Edge và manifest trong `config/native_host_manifest.json`.
* **Test 1B (`doctor framing`):** Spawn tiến trình thật `blindbox-broker.exe` giao tiếp 4-byte LE qua `stdin`/`stdout` (cả trường hợp có `BLINDBOX_WORKSPACE` lẫn mô phỏng Chrome launch từ `%TEMP%` không có env var).
* **Test 3 (`doctor virtual-desktop`):** Gọi Win32 COM `IVirtualDesktopManager` trực tiếp lên cửa sổ thật của `msedge.exe` (`PID 19528`, `HWND 0x10450`) đang mở trên máy và thu `HRESULT` thực.
* **Test 5 (`doctor mcp-probe`):** Spawn `blindbox-broker.exe mcp` qua `stdin`/`stdout` thật, bắn chuỗi MCP tool đầy đủ + kiểm tra rò rỉ khóa khi ngắt kết nối đột ngột.

### Chưa thể chạy tự động 100% — Cần thao tác thủ công của người dùng
* **Test 2 (Extension Handshake trên Chrome/Edge thật):** Cần người dùng mở `chrome://extensions`, bật Developer Mode, **Load unpacked** thư mục `extension/`, lấy Extension ID chạy `install-native-host <EXT_ID> --register` rồi khởi động `daemon`. *(Lưu ý: dòng log duy nhất hiện có trong `.blindbox/logs/daemon.jsonl` là từ probe `doctor framing` nội bộ, chưa phải handshake từ Chrome thật).*
* **Test 4 (Gemini Web DOM & 3-Signal Extraction thật):** Cần người dùng mở tab `https://gemini.google.com/app` đã đăng nhập trong Chrome profile thật để kiểm chứng selector, `DataTransfer` / paste tệp và đầu ra XML thực tế của mô hình.

---

## 2. BẢNG TỔNG HỢP LỖI & ĐIỂM GÃY (THEO MỨC ĐỘ)

| ID | Mức độ | Vị trí (`file:line`) | Cơ chế gây lỗi trên Windows 11 / Chrome / Gemini Web | Hướng sửa đề xuất |
| :--- | :--- | :--- | :--- | :--- |
| **B1** | **BLOCKER** | `daemon/src/main.rs:38-40, 60, 120-122`<br>`daemon/src/native_msg/mod.rs:499-502`<br>`config/native_host_manifest.json:4,7` | Chrome spawn host từ thư mục Chrome/UserData, không có `BLINDBOX_WORKSPACE` và không cho truyền CLI args trong `"path"`. Host tìm `.blindbox/ipc.json` theo `current_dir()` nên chết ngay với **`Os { code: 2, NotFound }`** (đã chứng minh ở Test 1B). Registry HKCU hiện chưa cài và manifest đang chứa placeholder. *(Điểm đạt: `main.rs:44-53` tự nhận diện `chrome-extension://` để vào `"native-host"`, không bật nhầm Tray/MCP).* | Ghi đường dẫn `ipc.json` tại vị trí chuẩn cố định theo user/app (vd `%LOCALAPPDATA%\blindbox-broker\ipc.json` hoặc suy ra từ `current_exe()` + workspace registry), bỏ phụ thuộc `current_dir()` khi chạy `"native-host"`. |
| **B2** | **BLOCKER** | `extension/manifest.json:1-39` | Thiếu trường `"key"` cố định trong `manifest.json`. Mỗi máy / mỗi lần Load Unpacked ở đường dẫn khác sẽ sinh Extension ID khác nhau, làm `allowed_origins` trong `native_host_manifest.json` sai lệch. | Sinh cặp khóa RSA cố định cho Extension, ghim public key vào `"key"` trong `extension/manifest.json` để Extension ID bất biến trên mọi máy. |
| **B3** | **BLOCKER** | `daemon/src/native_msg/mod.rs:434-468, 539-546`<br>`extension/src/background/nativeClient.ts:98-115`<br>`extension/src/background/index.ts:8-14` | (1) `DISPATCH_JOB` nhồi toàn bộ `context_payloads` base64 vào **1 frame duy nhất**, trong khi Chrome/bridge giới hạn `1 MB` (`run_native_host_bridge` đọc frame max 1 MB -> gãy nếu context > ~700 KB).<br>(2) `nativeClient.ts:101` kiểm tra `base64.length` thay vì độ dài byte UTF-8 sau `JSON.stringify` của `artifact_text` (có thể vượt 1 MB nếu chứa nhiều ký tự escape `\n`, `\uXXXX`).<br>(3) `index.ts:8-14` fallback cứng `"Profile 1"` khi chưa cấu hình `chrome.storage.local`, gây đụng độ `slot_id` khi chạy đa profile. | Hỗ trợ chunking cả chiều Daemon → Ext (hoặc đọc file context theo đường dẫn trong native host), kiểm tra kích thước trên chuỗi JSON đã serialize thực tế (trần 850 KB), và phân biệt profile qua Chrome profile identity / prompt setup page một lần cho mỗi profile. |
| **B4** | **BLOCKER** | `extension/src/content/domAdapter.ts:17-33, 85-92, 126-141` | Selector viết cứng theo kiểu ChatGPT (`button[data-testid="send-button"]`, `[data-message-author-role="assistant"]`, `aria-label*="Stop"`). Trên **Gemini Web thật**: ô nhập là `rich-textarea .ql-editor[contenteditable="true"]`, nút gửi là `button.send-button` (`aria-label` `"Send message"` hoặc Tiếng Việt `"Gửi tin nhắn"`), nút dừng dùng `"Stop response"` / `"Dừng phản hồi"`, phản hồi nằm trong `model-response` / `message-content`. Ngoài ra, `detectAlertCondition()` (`lines 126-141`) quét toàn bộ `document.body.textContent` tìm `"too many requests"` / `"cf-turnstile"` -> nếu worker trả lời phân tích code chứa chuỗi này, tab bị **cách ly oan (`QUARANTINED`)**. | Tách `GeminiDomAdapter` riêng hỗ trợ đa ngôn ngữ EN/VI (`rich-textarea`, `.ql-editor`, `model-response`, `message-content`, `mat-icon` / `aria-label` EN+VI), và chỉ tìm dấu hiệu alert trên banner/modal hệ thống thay vì quét nội dung phản hồi code. |
| **B5** | **BLOCKER** | `extension/src/content/injector.ts:56-77, 90-103`<br>`extension/src/shared/delimiter.ts:79-96`<br>`extension/src/content/completionDetector.ts:83-90` | (1) Gemini Web không mount sẵn `<input type="file">` cố định khi mở trang; `Object.defineProperty(fileInput, "files", ...)` dễ bị framework bỏ qua và thiếu fallback `ClipboardEvent("paste")`.<br>(2) Gán `input.textContent = promptText` trên `.ql-editor` (Quill) + click nút gửi ngay không đợi Angular change-detection làm nút Gửi vẫn `disabled`.<br>(3) Markdown/DOM renderer của Gemini có thể nuốt hoặc escape thẻ XML `<blindbox_out ...>` nếu mô hình không bọc đúng, hoặc `completionDetector` treo đủ **300 giây** nếu mô hình quên thẻ đóng `</blindbox_out>`.<br>(4) `parseWorkerResponse` bắt buộc thứ tự attribute cố định (`job_id` trước `nonce`) và regex non-greedy bị cắt sớm nếu code bên trong chứa chuỗi `</blindbox_out>`. | Dùng `focus()` + `InputEvent`/`beforeinput` (hoặc `execCommand("insertText")`) và chờ microtask/enabled state của nút gửi; bổ sung `ClipboardEvent("paste")` vào `.ql-editor`; hỗ trợ attribute không phụ thuộc thứ tự và fallback trích xuất từ khối markdown fenced nếu bị renderer chuẩn hóa; phát hiện sớm kết thúc stream không có thẻ để fail-fast thay vì chờ 300s. |
| **B6** | **BLOCKER** | `daemon/src/desktop/virtual_desktop.rs:244-259`<br>`daemon/src/desktop/launcher.rs:97-135` | (1) Gọi `IVirtualDesktopManager::MoveWindowToDesktop` từ `blindbox-broker.exe` lên `HWND` của `chrome.exe`/`msedge.exe` trả về **`0x80070005` (`E_ACCESSDENIED`)** trên Windows 11 (đã chứng minh thực tế ở Test 3) và `lines 255-259` nuốt lỗi im lặng.<br>(2) Chrome thương mại v137+ vô hiệu hóa cờ `--load-extension` trên bản release (`launcher.rs:101`).<br>(3) Khi chạy `launch_shared_profiles` cho slot thứ 2 trở đi (`lines 126-135`), tiến trình Chrome phụ bàn giao cửa sổ cho tiến trình đầu rồi tự thoát ngay, làm `child.id()` không khớp PID cửa sổ. | Cho Virtual Desktop: dùng Shell COM nội bộ được hỗ trợ hoặc chuyển sang desktop phụ bằng Win32 hotkey/VD API hợp lệ / cửa sổ helper, hoặc cảnh báo rõ ràng khi COM từ chối thay vì im lặng. Với Extension: cài đặt qua Enterprise policy / Unpacked thủ công (Developer Mode) hoặc Chrome for Testing cho dev; không dựa vào `--load-extension` trên Chrome Stable. |
| **B7** | **BLOCKER** | `daemon/src/main.rs:63-79, 103-118`<br>`daemon/src/lock/mod.rs:99-119`<br>`daemon/src/broker/mod.rs:611-625, 839-844` | (1) **Treo khóa vĩnh viễn khi MCP khởi động lại:** `FileLockManager` nạp lại `locks.json` từ đĩa, nhưng `BrokerState.jobs` trống rỗng -> mọi job sau gặp `LOCK_WAIT`, còn gọi `release_lock(old_job_id)` trả về **`unknown job_id`** (đã chứng minh thực tế ở Test 5).<br>(2) Chạy đồng thời `daemon` và `mcp` tạo 2 `Broker` độc lập và ghi đè `.blindbox/ipc.json` của nhau.<br>(3) Lỗi `storage.prepare_job_context` ở `broker/mod.rs:839-844` đẩy job về hàng đợi nhưng **không giải phóng slot `Busy`**, gây rò rỉ slot vĩnh viễn. | Tách kiến trúc: chạy `daemon` làm Broker duy nhất giữ `ipc.json` + MCP pipe/socket proxy (hoặc `mcp` kết nối vào daemon đang chạy); đồng thời lưu `Envelope` vào đĩa để phục hồi hoặc auto-unlock khóa mồ côi của session cũ khi khởi động lại. Giải phóng slot về `Idle` trong nhánh lỗi storage. |
| **H1** | **HIGH** | `extension/src/background/tabLifecycle.ts:73-83, 103-107, 29-48` | (1) `chrome.tabs.discard(workerTabId)` ném ngoại lệ nếu tab đang active hoặc là tab duy nhất trong cửa sổ; khối `catch` gán `this.workerTabId = null` khiến mỗi chu kỳ wake/hibernate **mở thêm tab mới vô hạn**.<br>(2) `dispatchJob` gọi `wakeTab()` làm reset state từ `BUSY` về `IDLE` và xóa `activeJobId`.<br>(3) `waitForTabComplete` kiểm tra `current.status === "complete"` ngay lập tức nên có thể trả về trước khi điều hướng mới thực sự bắt đầu. | Tạo 1 tab neo `about:blank` cố định hoặc kiểm tra `tab.active` trước khi `discard`; không xóa `workerTabId` khi `discard` bị từ chối; tách `wakeTab` khỏi reset `activeJobId` và lắng nghe URL/navigation state thay vì chỉ `status === "complete"` tức thời. |
| **H2** | **HIGH** | `extension/rules/asset_diet.json:1-9` | Luật số 1 chặn `font` trên **toàn bộ mọi tab và tên miền**. Gemini Web dùng Google Material Symbols (icon font ligature): khi chặn font, chữ ligature (`"send"`, `"stop"`, `"content_copy"`) rò thẳng vào `textContent` và làm vỡ bố cục UI. Ngoài ra rule áp dụng lên cả tab người dùng thường trên cùng profile. | Giới hạn domain Gemini/worker trong `condition.initiatorDomains` và bỏ chặn `font` (chỉ giữ chặn `media` + telemetry domains), kiểm tra không chạm các endpoint `accounts.google.com`, `play.google.com` (BotGuard/RPC). |
| **H3** | **HIGH** | `daemon/src/storage/mod.rs:103-105, 118-181, 298-308`<br>`daemon/src/broker/mod.rs:832-875` | `DriveSyncBridge::prepare` chạy tuần tự trong vòng lặp `schedule_ready_jobs` (1 job kẹt sync chặn toàn bộ batch sau), bỏ qua ghi đè nếu `dst.exists()` (dễ dùng nhầm file cũ), và `share_mode(0)` chỉ kiểm tra handle ghi cục bộ chứ không biết Google Drive for Desktop đã đẩy file lên cloud hay chưa. | Chạy `storage.prepare_job_context` song song bằng `tokio::spawn` cho từng job; luôn đối chiếu/ghi đè theo SHA-256; bổ sung cấu hình kiểm tra Drive sync status hoặc timeout/retry không chặn batch. |
| **M1** | **MEDIUM** | `extension/src/background/nativeClient.ts:192-209` | Dùng `setInterval` / `setTimeout` trong MV3 Service Worker: Chrome có thể suspend Service Worker sau ~30s không hoạt động, làm mất timer reconnect khi mất kết nối daemon. | Dùng `chrome.alarms` cho chu kỳ heartbeat/reconnect fallback và lắng nghe `chrome.alarms.onAlarm`. |

---

## 3. KẾT QUẢ CHẠY SMOKE TEST THỰC TẾ TRÊN MÁY (LOGS VERBATIM)

Lệnh đã chạy: `powershell -NoProfile -ExecutionPolicy Bypass -File c:\Users\Giang\Desktop\Sub-Agency\scripts\live_smoke_test.ps1 -Test All`

### Test 1 (LIVE): Registry & Native Host 4-byte LE Framing
```json
{
  "extension_has_pinned_key": false,
  "hkcu_entries": [
    {
      "browser": "chrome",
      "manifest_exists": false,
      "registered_manifest_path": null,
      "registry_key": "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.blindbox.broker"
    },
    {
      "browser": "edge",
      "manifest_exists": false,
      "registered_manifest_path": null,
      "registry_key": "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.blindbox.broker"
    }
  ],
  "probe": "registry"
}
```
```json
{
  "chrome_launch_without_workspace_env": {
    "cwd": "C:\\Users\\Giang\\AppData\\Local\\Temp\\",
    "exit_code": 1,
    "stderr": "Error: Os { code: 2, kind: NotFound, message: \"The system cannot find the file specified.\" }"
  },
  "probe": "framing",
  "with_workspace_env": {
    "ok": true,
    "register_ack": {
      "heartbeat_interval_sec": 10,
      "proxy_url": null,
      "role": "coder",
      "slot_id": "slot_worker_01",
      "target_url": "https://gemini.google.com/app",
      "type": "REGISTER_ACK"
    },
    "round_trip_ms": 9
  }
}
```

### Test 3 (LIVE): Win32 `IVirtualDesktopManager` trên Microsoft Edge (`PID 19528`, `HWND 0x10450`)
```json
{
  "target_pid": 19528,
  "detected_desktops": [
    "{3eb681f4-6cf5-412d-8ee4-73707afd2d1f}"
  ],
  "visible_windows_found": 1,
  "co_init_hr": "0x00000000",
  "co_create_hr": "0x00000000",
  "windows": [
    {
      "hwnd_hex": "0x10450",
      "is_on_current_hr": "0x00000000",
      "on_current_desktop": true,
      "get_desktop_id_hr": "0x00000000",
      "current_desktop_guid": "{3eb681f4-6cf5-412d-8ee4-73707afd2d1f}",
      "move_to_desktop_hr": "0x80070005",
      "target_desktop_guid": "{3eb681f4-6cf5-412d-8ee4-73707afd2d1f}"
    }
  ]
}
```
> **Kết luận thực nghiệm Test 3:** `MoveWindowToDesktop` trả về **`0x80070005` (`E_ACCESSDENIED`)** khi gọi từ tiến trình ngoài (`blindbox-broker.exe`) lên cửa sổ trình duyệt (`msedge.exe`), khẳng định chính xác **BLOCKER B6**.

### Test 5 (LIVE): Real MCP `stdio` Lifecycle & Abrupt-Disconnect Lock-Leak Probe
```json
{
  "abrupt_restart_lock_leak_probe": {
    "leaked_job_id": "job_01M9TDC4KQ2WH57FGQC82KBWYN",
    "new_job_after_restart": {
      "batch_id": "batch_01M9TDC4MJPZ5WADY7JNJ9GXA9",
      "jobs": [
        {
          "job_id": "job_01M9TDC4MJD7Z4WCFG3XV0796B",
          "status": "LOCK_WAIT"
        }
      ]
    },
    "persisted_locks_still_held": {
      "entries": {
        "src/probe.rs": {
          "readers": [],
          "writer": "job_01M9TDC4KQ2WH57FGQC82KBWYN"
        }
      }
    },
    "release_old_job_after_restart": {
      "content": [
        {
          "text": "unknown job_id: job_01M9TDC4KQ2WH57FGQC82KBWYN",
          "type": "text"
        }
      ],
      "errorCode": -32000,
      "isError": true
    }
  },
  "clean_lifecycle": {
    "exit_code": 0,
    "locks_json_after_clean_exit": {
      "entries": {}
    }
  },
  "probe": "mcp-probe"
}
```
> **Kết luận thực nghiệm Test 5:** Vòng đời chuẩn thoát sạch (`exit_code: 0`, `locks.json` rỗng). Khi MCP ngắt kết nối đột ngột trước `release_lock`, khóa `src/probe.rs` bị giữ chết trong `locks.json` và không thể mở lại qua `release_lock` sau khi khởi động lại (**BLOCKER B7**).

### Test 2 & Test 4 (Cần thao tác thủ công của người dùng)
* Chưa thực hiện kết nối với Chrome/Gemini Web sống vì cần người dùng load unpacked `extension/`, chạy `install-native-host <EXT_ID> --register` và đăng nhập tài khoản Google trên profile Chrome mục tiêu.
* Bộ script `scripts/live_smoke_test.ps1 -Test 2` và `-Test 4 [-DisableAssetDiet] [-JobId <id>]` đã sẵn sàng để kiểm chứng ngay sau khi xử lý các `BLOCKER`.

---

## 4. LỘ TRÌNH SỬA LỖI ĐỀ XUẤT (CHỜ XÁC NHẬN TRƯỚC KHI TRIỂN KHAI)
1. **Sửa cụm Native Messaging & IPC (B1, B2, B3):** Chuẩn hóa vị trí `ipc.json` cố định không phụ thuộc CWD, ghim `"key"` vào `extension/manifest.json`, thêm chunking 2 chiều và sửa cách tính byte UTF-8 JSON + nhận diện profile đa slot.
2. **Sửa cụm Gemini Web DOM & Extraction (B4, B5, H2):** Viết `GeminiDomAdapter` song ngữ EN/VI, sửa cơ chế paste/Quill injection + wait submit enabled, bỏ chặn `font` trong `asset_diet.json` và scope đúng domain Gemini, nâng cấp `parseWorkerResponse` & fail-fast detector.
3. **Sửa cụm Concurrency, Tab Lifecycle & Win32 Isolation (B6, B7, H1, H3, M1):** Tách kiến trúc single-daemon / MCP client (hoặc persist + dọn khóa mồ côi khi restart), sửa giải phóng slot khi lỗi storage, giữ tab neo trước `discard`, thay cơ chế Virtual Desktop isolation cho Windows 11, và chạy `DriveSyncBridge` song song.
