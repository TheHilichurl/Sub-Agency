# Tích hợp OrbitOCR vào repo agent của bạn (OrbitAgents / bản của bạn)

Tài liệu này **không gắn với phiên bản repo nào** — chỉ mô tả hợp đồng dữ liệu ổn định của `OrbitOCR.exe`
để bạn tự nối vào đúng chỗ trong bản bạn đang phát triển. Cách bền vững nhất: **spawn 1 tiến trình `OrbitOCR.exe --serve`**
khi agent khởi động, ghi JSON request theo dòng vào stdin, đọc JSON response theo dòng từ stdout.

Lý do chọn `--serve` thay vì gọi CLI mỗi lần:
- Model + ONNX session được nạp 1 lần → **~0.2 s/ảnh dialog nhỏ, ~1.7–1.8 s/full HD** thay vì ~0.6 s / ~2.3 s mỗi lần.
- Không cần lo encoding console/UTF-16: stdout luôn UTF-8 thuần, mỗi dòng đúng 1 JSON.
- Có thể gửi nhiều request liên tiếp (kể cả đổi `lang`, `mode`, `format`).

---

## 1. Hợp đồng request/response

**Request** (1 dòng JSON, các trường đều tùy chọn; mặc định `mode="both"`, `lang="vie+eng"`, `format="plain"`):

```json
{"mode":"both","window":"","region":"x,y,w,h","lang":"vie+eng","format":"plain|blocks","scale":0.75,"out_image":"D:/tmp/shot.png","image":"","find":"Đăng nhập"}
```

| Trường | Ý nghĩa |
|---|---|
| `mode` | `image` (chỉ chụp ảnh) · `ocr` (chỉ OCR) · `both` (ảnh + OCR) |
| `window` | substring tiêu đề/tên process cửa sổ; rỗng = màn hình chính |
| `region` | `"x,y,w,h"` — **tương đối** so với cửa sổ / màn hình / ảnh input; pixel vật lý |
| `lang` | `vie+eng` (ZaloRec) hoặc chuỗi chứa `zh`/`chi`/`ja`/`jpn` (PP-OCRv6 medium) |
| `format` | `plain`: `ocr.text`; `blocks`: thêm `ocr.blocks[]` có tọa độ |
| `find` | tùy chọn: thêm `ocr.find` với `click` của dòng khớp (không phân biệt hoa/thường; fallback bỏ dấu tiếng Việt) |
| `scale` | tỉ lệ ảnh lưu ra (OCR luôn chạy trên pixel native) |
| `out_image` | đường dẫn ảnh lưu; bỏ trống = `%TEMP%\orbitocr_*.png` |
| `image` | đường dẫn ảnh có sẵn thay vì chụp màn hình (`coord="image"`) |
| `threads` | số thread CPU (mặc định 8) |
| `det_max_side`/`det_thresh`/`box_thresh`/`min_conf` | tinh chỉnh tốc độ/độ nhạy (mặc định 1600 / 0.25 / 0.50 / 0) |
| `gpu` | `true` = thử DirectML (không khuyến nghị: cold start lâu) |

**Response** (1 dòng JSON):

```json
{"ok":true,"engine":"OrbitOCR 1.0.0","mode":"both","backend":"CPU","rec_model":"zalo_vi_rec","coord":"screen",
 "window":{"title":"...","process":"...","rect":[x,y,w,h]},
 "capture":{"rect":[x,y,w,h],"width":W,"height":H},
 "image":{"path":"...","width":W2,"height":H2,"scale":1},
 "ocr":{"lang":"vie+eng","format":"blocks","duration_ms":232,"det_ms":31,"rec_ms":201,"boxes":13,"count":13,
   "text":"...","blocks":[{"text":"...","row":0,"bbox":[x,y,w,h],"click":[cx,cy],"quad":[[..],[..],[..],[..]],"conf":0.97,"det_conf":0.89}],
   "find":{"query":"Đăng nhập","folded":false,"count":1,"best":{...block...},"matches":[{...}]}}}
```

- Lỗi: `{"ok":false,"error":"..."}` (vẫn đúng 1 dòng; tiến trình worker tiếp tục sống).
- `ocr` vắng mặt ở `mode="image"`; `image` vắng mặt ở `mode="ocr"`; `find` chỉ có khi request gửi `find` khác rỗng.
- **Tọa độ luôn là pixel vật lý tuyệt đối trên màn hình** khi chụp màn hình/cửa sổ (`coord="screen"`).
  `click=[cx,cy]` = tâm `bbox` → truyền thẳng làm x/y cho `gui_action`/SendInput nếu process automation cũng DPI-aware.
  Process OrbitOCR đã bật Per-Monitor-V2 nên khi màn hình scale 125%/150% vẫn khớp tọa độ vật lý.

---

## 2. Gợi ý khai báo tool cho agent của bạn

Bạn có thể giữ nguyên quy ước tag của bản bạn đang dùng; nếu muốn thêm 1 tool riêng cho OCR, gợi ý tag:

```xml
<read_screen window="" region="x,y,w,h" mode="image|ocr|both" lang="vie+eng" format="plain|blocks" scale="" find="" />
```

- Mặc định: `mode="both"`, `lang="vie+eng"`, `format="plain"`.
- Khi agent chỉ cần đọc chữ: dùng `mode="ocr" format="plain"` → trả text, không gửi ảnh (tiết kiệm token).
- Khi cần click: `mode="ocr" format="blocks"` hoặc `find="..."` → agent lấy `click` từ JSON.
- Khi cần agent tự nhìn hình (icon, biểu đồ, layout): `mode="image"` hoặc `both` → trả ảnh PNG + text.
- Giữ tool chụp cũ của bạn nguyên vẹn; `read_screen` là bổ sung.

### Prompt cho agent (ý chính)

> Với thao tác UI có chữ (đọc dialog, tìm nút, điền form): ưu tiên `<read_screen mode="ocr" format="blocks" />`
> hoặc `<read_screen mode="ocr" format="plain" find="nhãn cần tìm" />`; dùng `click` trả về cho `gui_action`.
> Chỉ dùng ảnh / AI vision khi cần hiểu icon, biểu đồ, màu sắc, hoặc OCR không tìm thấy/không chắc chắn.
> Luôn kiểm tra lại bằng 1 lần đọc sau khi click nếu thao tác quan trọng.

---

## 3. Mẫu code

### Rust (tokio) — worker bền

```rust
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::Mutex;
use std::sync::Arc;

pub struct OrbitOcr {
    _child: Child,
    stdin: Mutex<ChildStdin>,
    lines: Mutex<Lines<BufReader<tokio::process::ChildStdout>>>,
}

impl OrbitOcr {
    pub fn spawn(exe: &std::path::Path) -> std::io::Result<Arc<Self>> {
        let mut cmd = Command::new(exe);
        cmd.arg("--serve").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        let mut child = cmd.spawn()?;
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        Ok(Arc::new(Self {
            _child: child,
            stdin: Mutex::new(stdin),
            lines: Mutex::new(BufReader::new(stdout).lines()),
        }))
    }

    /// Gửi 1 request JSON, nhận 1 response JSON (đã parse). Timeout nên đặt ~30–90 s.
    pub async fn call(&self, mut req: serde_json::Value) -> Result<serde_json::Value, String> {
        // Cho phép map field snake_case → tên request chuẩn
        if let Some(o) = req.as_object_mut() {
            if let Some(v) = o.remove("out_image") { o.insert("out_image".into(), v); }
        }
        let line = format!("{}\n", req);
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await.map_err(|e| e.to_string())?;
        stdin.flush().await.map_err(|e| e.to_string())?;
        drop(stdin);
        let mut lines = self.lines.lock().await;
        let resp_line = tokio::time::timeout(std::time::Duration::from_secs(90), lines.next_line())
            .await.map_err(|_| "OrbitOCR timeout".to_string())?
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "OrbitOCR exited".to_string())?;
        serde_json::from_str(&resp_line).map_err(|e| format!("bad JSON: {e}"))
    }
}
```

Lưu ý: `Lines` giữ lock trong lúc chờ → các request tự xếp hàng tuần tự (đúng ý: 1 worker = 1 hàng đợi).
Nếu muốn song song, spawn 2 worker hoặc dùng kênh riêng cho từng request.

### TypeScript / Node (extension hoặc daemon)

```ts
import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, Interface } from 'node:readline';

export class OrbitOcrClient {
  private child: ChildProcessWithoutNullStreams;
  private rl: Interface;
  private pending: Array<{ resolve: (v: any) => void; reject: (e: Error) => void }> = [];
  private queue: string[] = [];

  constructor(exePath: string) {
    this.child = spawn(exePath, ['--serve'], { windowsHide: true });
    this.rl = createInterface({ input: this.child.stdout });
    this.rl.on('line', (line) => {
      const p = this.pending.shift();
      if (p) p.resolve(JSON.parse(line));
      else this.queue.push(line);
    });
    this.child.on('exit', (code) => {
      for (const p of this.pending.splice(0)) p.reject(new Error('OrbitOCR exited ' + code));
    });
  }

  call(req: Record<string, unknown>, timeoutMs = 90_000): Promise<any> {
    if (this.queue.length) return Promise.resolve(JSON.parse(this.queue.shift()!));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('OrbitOCR timeout')), timeoutMs);
      this.pending.push({
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.child.stdin.write(JSON.stringify(req) + '\n');
    });
  }

  close() { this.child.stdin.end(); this.child.kill(); }
}
```

Ví dụ mapping từ tag `<read_screen .../>` trong executor của bạn:

```ts
const req: any = { window: attrs.window || undefined, region: attrs.region || undefined,
  mode: attrs.mode || 'both', lang: attrs.lang || 'vie+eng', format: attrs.format || 'plain' };
if (attrs.find) req.find = attrs.find;
if (attrs.scale) req.scale = Number(attrs.scale);
const r = await ocr.call(req);
if (!r.ok) throw new Error('OrbitOCR: ' + r.error);
```

Sau đó:
- Nếu `mode` là `image`/`both`: attach file `r.image.path` (hoặc copy vào thư mục workspace của agent).
- Nếu `format === 'blocks'`: trả `JSON.stringify(r.ocr.blocks)` kèm hướng dẫn `click = tâm bbox`.
- Nếu có `find`: trả `r.ocr.find.best.click` trước, rồi mới tới text/blocks.

---

## 4. Những điểm dễ sai khi tích hợp

1. **DPI**: nếu tool click của bạn *không* DPI-aware (không gọi `SetProcessDpiAwarenessContext`), tọa độ `click` sẽ lệch khi Windows scale 125/150%. Hãy bật DPI awareness cho process automation (hoặc nhân tọa độ theo scale).
2. **Cửa sổ minimize**: `--window` tự restore trước khi chụp; nếu cửa sổ đang minimize sẽ có độ trễ nhỏ. Tránh chụp liên tục 100 lần/giây full màn hình — mỗi lần ~1.8 s CPU là đủ nóng; hãy dùng `region` hẹp hoặc `find` một lần.
3. **Ảnh full-screen gửi AI**: ảnh 1920×1080 tốn token; nếu agent chỉ cần text thì dùng `mode="ocr"` để không attach ảnh.
4. **Đường dẫn ảnh**: response trả đường dẫn tuyệt đối (UTF-8). Nếu daemon chạy khác working directory, luôn dùng đường dẫn tuyệt đối trong `out_image` (hoặc để OrbitOCR tự ghi vào `%TEMP%`).
5. **Model zh/ja**: gửi `lang:"zh"` sẽ nạp `ppocrv6_medium_rec.onnx` (76.5 MB) — nằm sẵn trong `models\`, nhưng nạp lần đầu/lần đổi ngôn ngữ mất ~1–1.5 s. Nếu chỉ dùng tiếng Việt/Anh, không cần đụng tới.
6. **Timeout**: `--serve` giữ session; nếu 1 request bị treo bất thường (không xảy ra trong test), kill worker và spawn lại. Đặt timeout phía client 60–90 s.
7. **Ký hiệu UI**: OCR có thể đọc `✕` thành `X`, gạch dài thành `-`. Luôn ưu tiên `find`/so khớp chứa thay vì so bằng tuyệt đối.

---

## 5. Vì sao OCR này bổ sung tốt cho AI vision trong repo của bạn

- AI vision giỏi *hiểu* (icon, biểu đồ, layout, ngữ cảnh, quyết định bước tiếp theo), nhưng **chậm, tốn token ảnh và tọa độ click hay lệch**.
- OrbitOCR giỏi *đọc chữ + tọa độ chính xác*: **0 token, ~0.2–1.8 s, offline, deterministic, pixel vật lý tuyệt đối**.
- Chiến lược tối ưu:
  1. Text/UI thao tác → `read_screen` (OCR-first), lấy `click` trực tiếp.
  2. Icon/biểu đồ/không có text/OCR conf thấp → AI vision trên ảnh `read_screen` trả về (chỉ khi cần).
  3. Sau click → đọc lại 1 lần để xác nhận trạng thái.
- Tiết kiệm token rõ rệt: thay vì gửi ảnh full 1920×1080 cho model mỗi bước, gửi vài dòng text + tọa độ.

---

## 6. Nếu muốn nâng cấp tiếp cho repo của bạn

Xem `docs/README.md` mục 7 (lộ trình) và `docs/MODELS.md` (kiến trúc). Gợi ý theo thứ tự giá trị:

1. **Word-level click**: hiện block theo dòng; với nút/label 1 dòng thì `click` đã đúng. Nếu cần click giữa dòng dài, cắt `region` quanh từ rồi OCR lại hoặc thêm CTC alignment.
2. **Cache/change detection**: chụp nhanh + so sánh vùng thay đổi trước khi gọi OCR toàn màn hình (tiết kiệm CPU khi agent poll).
3. **Auto retry crop + upscale 2×** khi `find` không khớp hoặc `conf` thấp (chữ nhỏ/mờ).
4. **int8 quantization** cho det/rec nếu cần giảm RAM / nhanh hơn 1.3–2× trên CPU.
5. **`--find` nâng cao**: hiện đã tự fallback bỏ dấu tiếng Việt ("dang nhap" khớp "Đăng nhập").
