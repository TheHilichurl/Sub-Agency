# OrbitOCR v1.0.0 — OCR màn hình offline cho Windows (CPU AVX2)

> Gói bàn giao cho bạn: **exe + DLL runtime + model + toàn bộ source C++ để đọc/sửa/tích hợp + hướng dẫn**.
> Không cần cài đặt, không cần mạng, không cần Zalo, không cần Python/Node runtime — chỉ cần giải nén thư mục và chạy `OrbitOCR.exe`.

OrbitOCR là engine OCR + chụp màn hình gọn nhẹ, tách ra từ stack OCR của TieuPhamVietsub, dùng để:
- chụp ảnh màn hình / một cửa sổ / một vùng (kể cả cửa sổ bị che),
- trả **text đã nhận dạng** và/hoặc **ảnh PNG**,
- trả **tọa độ pixel vật lý** của từng dòng text (bbox, quad, click) để tool automation như `gui_action` click đúng chỗ,
- tìm nhanh một chuỗi text trên màn hình bằng `--find` (không phân biệt hoa/thường, có dấu tiếng Việt).

---

## 1. Cấu trúc thư mục

```
OrbitOCR\
├─ OrbitOCR.exe                  # engine (sidecar build, ~3.6 MB)
├─ onnxruntime.dll               # ONNX Runtime (DirectML build; CPU mặc định)
├─ onnxruntime_providers_shared.dll
├─ msvcp140.dll / msvcp140_1.dll / vcruntime140.dll / vcruntime140_1.dll
├─ models\
│  ├─ det.onnx                   # PP-OCRv6 detector (9.88 MB, DBNet)
│  ├─ zalo_vi_rec.onnx           # ZaloRec vi/en, 222 lớp (12.2 MB, CTC, có seg input)
│  ├─ ppocrv6_medium_rec.onnx    # PP-OCRv6 medium rec zh/ja/en (76.5 MB, 18.710 lớp)
│  ├─ zalo_vi_dict.txt / zalo_vi_rec.json
│  └─ ppocrv6_medium_rec.dict.txt / ppocrv6_medium_rec.json
├─ src\
│  ├─ orbit_ocr.cpp              # toàn bộ engine: capture, CLI, JSON, --serve, --find, gom batch
│  ├─ tpv_ocr_ort.hpp            # loader ONNX Runtime động (DirectML → CUDA → CPU), det runner
│  ├─ tpv_db_postproc.hpp        # DBNet post-process: connected components → boxes/quads, WIC PNG/JPEG
│  ├─ tpv_recognizer.hpp         # LineRecognizer: resize 48px, pad 160, CTC greedy AVX2, batch
│  ├─ tpv_rec_dicts_enc.hpp      # từ điển nhúng (ZaloRec 222 + PP-OCRv6 18.710 ký tự)
│  ├─ tpv_ppocrv5_keys.hpp       # bảng ký tự PP-OCRv5 (tương thích cũ)
│  ├─ tpv_ocr_gate.hpp           # tầng bảo vệ model .tpvm của TPV (OrbitOCR chỉ dùng nhánh đọc .onnx thường)
│  ├─ tpv_parallel.hpp           # thread pool nhỏ cho tiền xử lý
│  ├─ ort_include\              # header C API của ONNX Runtime (v17)
│  ├─ orbit_ocr.manifest         # Per-Monitor-V2 DPI awareness
│  └─ build_src.ps1              # build lại exe từ chính source này (cần MinGW g++)
├─ examples\demo.mjs             # ví dụ gọi --serve bằng Node (JSON theo dòng)
├─ docs\MODELS.md                # giải thích model, input/output, cách decode, cách thay model
├─ docs\INTEGRATION_ORBITAGENTS.md # hướng dẫn tích hợp vào OrbitAgents (tag <read_screen>)
└─ THIRD_PARTY_NOTICES.txt
```

Yêu cầu: Windows 10/11 x64, CPU có **AVX2** (mọi CPU từ Haswell 2013 / Ryzen trở lên). Không cần quyền admin.

Chạy thử nhanh:

```powershell
cd D:\OrbitOCR

# 1) OCR toàn màn hình chính, chỉ lấy text
.\OrbitOCR.exe --mode ocr --format plain

# 2) Chụp 1 cửa sổ + OCR + lưu ảnh
.\OrbitOCR.exe --window "Notepad" --mode both --out-image D:\tmp\shot.png

# 3) OCR vùng trên màn hình (tọa độ pixel vật lý) và lấy blocks có tọa độ click
.\OrbitOCR.exe --region 0,0,1280,720 --mode ocr --format blocks

# 4) Tìm text + lấy tọa độ để click
.\OrbitOCR.exe --region 0,0,1280,720 --mode ocr --format plain --find "Đăng nhập"
```

> Lưu ý mã hóa: stdout luôn là **UTF-8**. PowerShell 5 có thể hiển thị lỗi dấu khi đọc output native → dùng
> `chcp 65001` hoặc đọc qua Node/Python/Rust, hoặc trong PowerShell: `[Console]::OutputEncoding = [Text.Encoding]::UTF8`.
> Gọi từ code (Rust/Node/Python) đọc byte stdout trực tiếp là chuẩn nhất.

---

## 2. Giao diện dòng lệnh (CLI)

| Tham số | Ý nghĩa |
|---|---|
| `--mode image\|ocr\|both` | `image`: chỉ chụp ảnh; `ocr`: chỉ OCR; `both` (mặc định): ảnh + OCR. `text` là alias của `ocr`. |
| `--window <substr>` | Chọn 1 cửa sổ theo substring trong **tiêu đề** hoặc **tên process** (không phân biệt hoa/thường). Ảnh chụp dùng `PrintWindow(PW_RENDERFULLCONTENT)` nên cửa sổ bị che vẫn chụp đúng nội dung; nếu cửa sổ trả frame đen sẽ fallback sang BitBlt toàn màn hình theo đúng rect cửa sổ. Cửa sổ minimize sẽ được restore. Không có `--window` = màn hình chính. |
| `--region x,y,w,h` | Cắt 1 vùng **tương đối** so với cửa sổ (hoặc màn hình chính, hoặc ảnh input khi dùng `--image`). Đơn vị: pixel vật lý (đã DPI-aware). Tự clamp vào biên. |
| `--scale <f>` | Tỉ lệ ảnh **lưu ra** (mặc định auto: giữ nguyên nếu rộng ≤1600, ngược lại scale = 1600/rộng). **OCR luôn chạy trên ảnh native** trước khi scale. Dùng `--mode both` để OCR nét gốc mà ảnh attach gọn nhẹ. |
| `--image <path>` | OCR ảnh có sẵn (PNG/JPG/BMP...) thay vì chụp màn hình. Khi đó `coord="image"`, tọa độ tính theo ảnh gốc (hoặc theo crop nếu có `--region`). |
| `--lang vie+eng\|zh\|ja` | Chọn recognizer. Mặc định `vie+eng` → `zalo_vi_rec.onnx` (tiếng Việt có dấu + Latin/Anh). Có `zh` (hoặc `chi`) / `ja` (hoặc `jpn`) → `ppocrv6_medium_rec.onnx` (Trung/Nhật/Anh, 18.710 lớp). Model medium đã có sẵn trong `models\`. |
| `--format plain\|blocks` | `plain`: chỉ text theo dòng. `blocks`: thêm mảng `blocks` với `bbox`, `quad`, `click`, `row`, `conf`, `det_conf`. |
| `--find <text>` (alias `--query`) | Tìm text (không phân biệt hoa/thường, dùng `LCMapStringEx` nên đúng cả tiếng Việt có dấu). Thêm object `ocr.find`: `query`, `folded`, `count`, `best`, `matches[]` — mỗi block vẫn có `click` để click luôn. `best` chọn dòng khớp ngắn nhất (cụ thể nhất), cùng độ dài thì tin cậy cao hơn. **Fallback bỏ dấu**: nếu không khớp dấu chính xác, tự thử so khớp không dấu (`folded:true`) — gõ `dang nhap` vẫn khớp `Đăng nhập`, `huy ngay` khớp `Hủy ngay lập tức` (đủ bảng chữ Latin-1 + tiếng Việt). |
| `--out-image <path.png>` | Đường dẫn ảnh lưu ra cho mode image/both. Không truyền → ghi ra `%TEMP%\orbitocr_<pid>_<t>.png`. |
| `--threads <n>` | Số thread CPU cho ONNX Runtime (mặc định 8; 4 chậm hơn ~20–30% trên máy test, >8 gần như không nhanh thêm). |
| `--gpu` | Thử DirectML. **Không khuyến nghị**: lần đầu nạp context GPU mất ~20–30s, không nhanh hơn khi warm cho ảnh nhỏ. Mặc định CPU ổn định hơn. |
| `--det-max-side <n>` | Cạnh dài lớn nhất khi resize ảnh cho detector (mặc định 1600). Giảm 960/1280 để nhanh hơn nhưng bỏ sót chữ nhỏ; tăng 1920 cho chữ rất nhỏ. |
| `--det-thresh <f>` / `--box-thresh <f>` | Ngưỡng probability map (mặc định 0.25) / ngưỡng giữ box (0.50) của DBNet. Chữ mờ/nền tối: thử `--det-thresh 0.20 --box-thresh 0.40` (bắt nhiều hơn, có thể thêm nhiễu). |
| `--min-conf <f>` | Bỏ block có confidence nhận dạng dưới ngưỡng (mặc định 0 = giữ hết). |
| `--serve` | Chế độ worker bền: đọc **mỗi dòng stdin là 1 JSON request**, ghi **mỗi dòng stdout là 1 JSON response**, giữ model/ORT session đã nạp giữa các request → ấm máy ~0.2s/ảnh nhỏ. Đây là cách tích hợp khuyến nghị. |
| `--version` / `--help` | In phiên bản / trợ giúp. |

### Thứ tự tìm asset (quan trọng khi đóng gói / debug)

1. Biến môi trường `ORBIT_OCR_DEV_DIR` (nếu bạn muốn trỏ sang thư mục asset khác).
2. Cạnh `OrbitOCR.exe`: `<exe_dir>\<file>`, `<exe_dir>\models\<file>`, `<exe_dir>\runtime\<file>`, `<exe_dir>\bin\<file>`.
3. Bản single-exe nhúng resource (chỉ có ở bản embedded nội bộ TPV, không có trong gói này).

Riêng `ppocrv6_medium_rec.onnx`: `ORBIT_OCR_MEDIUM_REC` → cạnh exe → `models\` → cache TPV cũ.

### Exit code

`0` nếu JSON trả về `"ok":true`; `1` nếu engine báo lỗi (`{"ok":false,"error":"..."}` vẫn ghi ra stdout); `2` nếu tham số CLI sai. Ở `--serve`, mỗi dòng request luôn có đúng 1 dòng response, lỗi nằm trong `ok:false`.

---

## 3. JSON response (một dòng, compact, UTF-8)

Ví dụ thực tế (trích từ ảnh dialog 763×335 của TieuPhamVietsub):

```json
{
  "ok": true,
  "engine": "OrbitOCR 1.0.0",
  "mode": "ocr",
  "backend": "CPU",
  "rec_model": "zalo_vi_rec",
  "coord": "screen",
  "window": {"title":"...","process":"...","rect":[x,y,w,h]},
  "capture": {"rect":[x,y,w,h],"width":763,"height":335},
  "image": {"path":"...","width":763,"height":335,"scale":1},
  "ocr": {
    "lang": "vie+eng",
    "format": "blocks",
    "duration_ms": 232, "det_ms": 31, "rec_ms": 201,
    "boxes": 13, "count": 13,
    "text": "1. Khởi tạo lõi 2. Dò khung & AI 3. Model Offline\n...",
    "blocks": [
      {"text":"Hủy ngay lập tức","row":5,"bbox":[566.9,276.3,151.7,19.1],
       "click":[642.8,285.8],
       "quad":[[566.9,276.3],[718.6,276.3],[718.6,295.3],[566.9,295.3]],
       "conf":0.975,"det_conf":0.791}
    ]
  }
}
```

Giải thích các trường quan trọng:

- `window.rect` = `[x,y,w,h]` của cửa sổ/màn hình mục tiêu (tọa độ tuyệt đối, vật lý). `window.title` là `"PrimaryScreen"` khi chụp toàn màn hình.
- `capture.rect` = `[x,y,w,h]` vùng thực sự chụp/OCR, **tuyệt đối trên màn hình** (kể cả khi có `region`). `capture.width/height` là kích thước pixel ảnh trước khi scale.
- `image` chỉ có khi mode `image`/`both`: ảnh đã lưu (có thể đã scale), kích thước + scale thực.
- `coord`: `"screen"` (tọa độ tuyệt đối trên màn hình, dùng trực tiếp cho chuột/`gui_action`) hoặc `"image"` (khi `--image`).
- Trong `blocks[]`:
  - `bbox` = `[x, y, w, h]` góc trên-trái của hộp chữ (pixel vật lý).
  - `click` = `[cx, cy]` tâm bbox — dùng ngay làm tọa độ click.
  - `quad` = 4 đỉnh polygon theo thứ tự vòng (cùng hệ tọa độ) cho hộp xoay/nghiêng.
  - `row` = chỉ số dòng thị giác (0-based): các block gom theo độ chồng dọc >55% chiều cao rồi sort trái→phải; `text` nối các block cùng row bằng 1 khoảng trắng, các row xuống dòng.
  - `conf` = confidence nhận dạng trung bình (trung bình softmax của các ký tự không-blank); `det_conf` = điểm box của detector.
  - `boxes` = số box thô từ detector; `count` = số block có text sau lọc.
- Khi có `--find`: `ocr.find = {"query":"...","folded":false,"count":N,"best":{...block...}|null,"matches":[{...block...}]}`. `folded:true` = khớp nhờ fallback bỏ dấu (không khớp dấu chính xác ở lần đầu).

### Request JSON cho `--serve`

Mỗi dòng ví dụ:

```json
{"mode":"both","window":"Notepad","region":"0,0,800,600","lang":"vie+eng","format":"blocks","find":"Lưu","scale":0.8,"out_image":"D:/tmp/a.png"}
{"image":"D:/shots/a.png","mode":"ocr","format":"plain"}
{"mode":"image","window":"Chrome","region":"0,0,1000,500","scale":0.5,"out_image":"D:/tmp/b.png"}
```

Khóa nhận được: `mode, window, title, region, lang, format, find, query, scale, out_image, image, gpu, threads, det_max_side, det_thresh, box_thresh, min_conf`.
Trong `--serve`, engine giữ lại session ONNX đã nạp; nếu đổi `lang` qua lại giữa vi/en và zh/ja thì session được nạp lại theo ngôn ngữ.

Ví dụ gọi `--serve` từ Node (xem `examples\demo.mjs` chạy được ngay):

```js
const { spawn } = require('child_process');
const child = spawn('OrbitOCR.exe', ['--serve'], { stdio: ['pipe','pipe','inherit'] });
const lines = require('readline').createInterface({ input: child.stdout });
function call(obj) { return new Promise(res => { lines.once('line', l => res(JSON.parse(l))); child.stdin.write(JSON.stringify(obj)+'\n'); }); }
const r = await call({ mode:'ocr', format:'plain', find:'Đăng nhập' });
console.log(r.ocr.find.best?.click);
```

---

## 4. Hiệu năng đo thực tế (i7-12700H, 14 nhân / 20 luồng, CPU AVX2, 8 thread)

| Đầu vào | Kết quả | Cold (tiến trình mới, model đã cache) | Warm (`--serve`) |
|---|---|---|---|
| Dialog TPV 763×335 | 13 block | ~0.55–0.75 s | **~223–232 ms** (det ~31–38 ms, rec ~190–200 ms) |
| Toàn màn hình 1920×1080 (resize det ≤1600) | ~111 box → 99 block | ~2.1–2.3 s | **~1.7–1.8 s** (det ~255–270 ms, rec ~1.45–1.55 s) |
| Ảnh zh/ja (medium rec 76.5 MB) | — | lần nạp đầu ~1.5 s cho 13 block nhỏ | tùy số block |

Ghi chú tối ưu đã làm (có trong source để bạn học/sửa):
- Gom crop theo **băng padded-width trùng nhau** (batch ≤16) thay vì batch cả màn hình với padding max-width: giảm rec full màn hình từ ~9.8 s xuống ~1.5 s.
- **CTC greedy argmax AVX2** trong `tpv_recognizer.hpp`, tránh cấp phát lại buffer theo batch (`batch_buf_`), batching pad chiều rộng lên bội số 160.
- `--serve` tránh nạp lại model/khởi tạo ONNX mỗi lần gọi.
- Không dùng DirectML mặc định vì cold start rất lâu (đo được ~32 s cho lần đầu trên RTX 3050 Laptop); CPU AVX2 nhanh và ổn định hơn cho ảnh UI.
- **Đo so sánh nhanh với `zocr-host.exe` (Zalo)**: cold `node zocr-cli.js` trên dialog ~0.81 s, trên ảnh full 1920 ~1.39 s; OrbitOCR ấm nhanh hơn cho ảnh nhỏ và tương đương/nhanh hơn khi đã warm, lại trả thêm block/quad/click/find và chụp được cửa sổ ẩn.

---

## 5. Độ chính xác & giới hạn đã biết

Đã kiểm trên ảnh thật (không phải ảnh tổng hợp):
- Dialog TPV (nền tối, chữ nhiều màu, tiếng Việt có dấu): **13/13 dòng** đúng nội dung; các chuỗi đúng: `Dò khung hình (4 luồng): 73% (3223 câu)`, `CPU 31% (6.1/20)`, `RAM 895 MB`, `VRAM 1.05 / 4.0 GB`, `GPU 42% - 44C`, `Hủy ngay lập tức`, ...
- Cửa sổ Antigravity IDE (Electron) bị Task Manager che: `--window` chụp đúng nội dung cửa sổ nhờ `PrintWindow`, không bị overlay.
- Màn hình desktop 1920×1080 (Zalo + cửa sổ tối + nhiều cỡ chữ): ~99 dòng, đọc tốt phần lớn nội dung; có thể sót chữ rất nhỏ hoặc icon.
- Lỗi ký hiệu hiếm: nút "✕ Hủy ngay lập tức" bị nhận thành `XHủy ngay lập tức`; gạch ngang dài `—` thành `-`; một số ký tự trang trí bị bỏ qua. Với automation, nên dùng `--find` chuỗi con hoặc khớp mờ thay vì so sánh tuyệt đối toàn dòng.
- Block là **theo dòng** (line-level), chưa tách từng từ. Với UI, mỗi label/nút thường là 1 dòng/1 box nên click tâm dòng thường đúng; nếu cần click 1 từ giữa dòng dài, dùng `quad`/`bbox` + tỉ lệ ký tự hoặc cắt `--region` quanh từ đó rồi OCR lại.
- Chữ xoay/dọc: detector trả quad nhưng recognizer là line recognizer ngang (không deskew) → chữ nghiêng nhẹ OK, chữ dọc/ngược cần xoay ảnh trước.
- Độ tương phản thấp, chữ < ~9px hoặc font quá mảnh: tăng `--det-max-side 1920` hoặc OCR vùng đó với ảnh phóng to (hiện `--image` nhận file; có thể dùng Windows Snipping/PowerShell để crop+upscale rồi đưa vào `--image`). Đây là hướng nâng cấp số 1 nếu gặp nhiều.

---

## 6. Vì sao OCR này "đáng dùng" hơn/tốt hơn khi kết hợp với AI vision trong OrbitAgents?

AI vision (Gemini) rất giỏi hiểu ngữ cảnh, icon, biểu đồ, layout, nhưng với tác vụ **đọc chữ + click** trong vòng lặp automation thì OCR local có lợi thế rõ rệt:

| Tiêu chí | OrbitOCR local | AI vision (gửi ảnh cho model) |
|---|---|---|
| Độ trễ mỗi lần đọc màn hình | **0.23 s** (dialog) – **1.8 s** (full HD) khi warm | vài giây + round-trip model, phụ thuộc mạng/quota |
| Chi phí token | **0** (chỉ token cho text rút gọn nếu cần) | mỗi ảnh full-screen tốn token ảnh đáng kể |
| Tọa độ click | **chính xác pixel vật lý**, có bbox + click + quad | model phải ước lượng tọa độ, dễ lệch vài–vài chục px, đặc biệt DPI/scale |
| Tính lặp lại / ổn định | deterministic, không bị "sáng tạo" | có thể đọc sai/khác nhau giữa các lần |
| Offline / riêng tư | màn hình không rời máy | ảnh màn hình gửi ra cloud |
| Đọc chuỗi dài, mã, log, bảng | tốt, trích nguyên văn | tốn token, dễ tóm tắt sai chữ |
| Hiểu icon, nút không chữ, biểu đồ, màu sắc | **không làm được** | tốt hơn nhiều |
| Chữ quá nhỏ/mờ/nghiêng, ký hiệu đặc biệt | cần tinh chỉnh | thường tốt hơn |

**Chiến lược hybrid nên dùng trong repo của bạn:**
1. **OCR-first cho thao tác text + tọa độ**: `<read_screen mode="both" format="blocks" />` để agent thấy ảnh (nếu cần) + text + tọa độ; hoặc `<read_screen mode="ocr" find="Đăng nhập" />` để lấy ngay `click` mà không cần gọi AI vision đọc lại ảnh.
2. Chỉ gọi AI vision khi: cần hiểu icon/biểu đồ/không tìm thấy text, OCR trả confidence thấp, hoặc cần quyết định ngữ nghĩa phức tạp.
3. Với ảnh đã có text OCR + blocks, agent có thể chọn block theo tọa độ mà **không cần gửi ảnh** cho model → tiết kiệm token, nhanh hơn, chính xác click hơn.
4. `--find` cho phép biến `read_screen` thành 1 bước "tìm và trả click point", tránh 1 vòng suy luận của model trên danh sách blocks.

---

## 7. Đề xuất nâng cấp hữu ích (theo thứ tự ưu tiên)

Đã có sẵn trong bản này:
- `--serve` worker bền giữ model ấm.
- `--find` trả `click` của dòng khớp (không phân biệt hoa/thường, đúng dấu).
- `--window` PrintWindow chụp cửa sổ bị che; `--region` cắt vùng; DPI-aware.
- `--threads`, `--det-max-side`, ngưỡng det, `--min-conf` để tinh chỉnh tốc độ/độ nhạy.
- Model zh/ja/en đi kèm (medium rec) cho đa ngôn ngữ.

Nên làm tiếp nếu dùng lâu dài (xếp theo giá trị thực dụng):
1. **Word-level boxes**: tách từng từ với bbox riêng. Cách rẻ: dùng `--region` quanh từ hoặc ước lượng tỉ lệ ký tự; cách chuẩn: thêm CTC timestamp/character position (ZaloRec chỉ trả lớp theo bước thời gian, có thể map về trục x của crop) hoặc dùng detector trả box từng từ với ảnh crop mật độ cao.
2. **Auto-retry vùng nhỏ**: khi `--find` không khớp hoặc OCR vùng nghi ngờ, tự crop + upscale 2× rồi OCR lại (tăng mạnh chữ nhỏ/mờ). Có thể bọc ngoài bằng script, hoặc thêm cờ `--retry-upscale`.
3. **Tối ưu tốc độ full-screen**: chỉ OCR vùng thay đổi giữa 2 lần chụp (so sánh hash ô vuông), hoặc tile-based OCR để bỏ vùng trống; cache kết quả theo (cửa sổ + vùng + timestamp ảnh). Hữu ích cho agent theo dõi màn hình liên tục.
4. **Tùy chọn engine**: int8 quantization cho det/rec (giảm RAM, có thể nhanh hơn 1.3–2× trên CPU), hoặc dùng GPU warm với DirectML session bền nếu chạy nhiều ảnh lớn liên tục.
5. **Hậu xử lý ký hiệu UI**: chuẩn hóa `✕/✖/×`, gạch ngang `—/–`, dấu ba chấm `…`; gom block thành phần tử UI (nút + label) theo khoảng cách hình học; loại block trùng khi 2 detection chồng nhau.
6. **Tiếng Việt**: ZaloRec đã khá tốt; nếu cần tăng độ chính xác, fine-tune hoặc ensemble với `ppocrv6_medium_rec` khi có GPU; thêm tùy chọn bỏ dấu để khớp mờ trong `--find` (ví dụ gõ không dấu vẫn tìm được).
7. **Chế độ `--watch` / clipboard**: theo dõi cửa sổ, OCR lại khi có thay đổi; hoặc đọc ảnh từ clipboard (`--clipboard`) cho tool chụp màn hình thủ công.

---

## 8. Build lại từ source trong gói

Cần MSYS2 MinGW-w64 (g++, windres) hoặc MinGW bất kỳ. Trong thư mục `src\`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\build_src.ps1
```

Script biên dịch `orbit_ocr.cpp` với `-std=c++20 -O2 -mavx2 -mfma` và nhúng manifest DPI vào `..\OrbitOCR.exe` (không nhúng model/DLL; engine tự nạp file cạnh exe). Nếu bạn có đường dẫn g++ riêng, đặt biến `TPV_GXX` hoặc thêm vào PATH.

Yêu cầu biên dịch: Windows SDK / MinGW headers (`windows.h`, `wincodec.h`, `dwmapi.h`, `winnls.h` đều có sẵn trong MinGW-w64) và `ort_include\onnxruntime_c_api.h` (đã kèm trong `src\`). Không link tĩnh ONNX Runtime: DLL được nạp động bằng `LoadLibraryExW` + `GetProcAddress("OrtGetApiBase")` (xem `tpv_ocr_ort.hpp`).

---

## 9. Giấy phép & lưu ý phân phối

- `THIRD_PARTY_NOTICES.txt`: ONNX Runtime (MIT), PP-OCRv6 (Apache-2.0), model ZaloRec (chỉ dùng nội bộ/cho bạn bè, không phát hành công khai).
- Nếu chuyển gói này cho người khác ngoài nhóm nội bộ, giữ `THIRD_PARTY_NOTICES.txt` và xem lại điều kiện model ZaloRec/PP-OCRv6.
- Source `tpv_ocr_gate.hpp` chứa mã bảo vệ model .tpvm của TieuPhamVietsub (AES/anti-debug); OrbitOCR chỉ gọi `load_tpvm_to_ram` ở nhánh đọc file `.onnx` thường và không bật `TPV_RELEASE_GATE`.
