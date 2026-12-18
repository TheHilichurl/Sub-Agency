// examples/demo.mjs — gọi OrbitOCR.exe ở chế độ --serve (JSON theo dòng)
// Chạy: node demo.mjs  [đường dẫn OrbitOCR.exe]
// Không cần cài package nào (chỉ Node >= 16).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const exe = process.argv[2] || path.resolve(here, '..', 'OrbitOCR.exe');

const child = spawn(exe, ['--serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
const rl = createInterface({ input: child.stdout });
const waiters = [];
let buf = [];
rl.on('line', (line) => {
  const w = waiters.shift();
  if (w) w.resolve(JSON.parse(line));
  else buf.push(line);
});
child.on('exit', (code) => {
  for (const w of waiters.splice(0)) w.reject(new Error('OrbitOCR exited ' + code));
});

function call(obj) {
  const payload = JSON.stringify(obj) + '\n';
  if (buf.length) return Promise.resolve(JSON.parse(buf.shift()));
  return new Promise((resolve, reject) => {
    waiters.push({ resolve, reject });
    child.stdin.write(payload);
  });
}

try {
  // 1) OCR toàn màn hình chính, tìm dòng chữ chứa "Đăng nhập" (không phân biệt hoa/thường;
  //    nếu không khớp dấu sẽ tự thử bỏ dấu: "dang nhap" vẫn khớp "Đăng nhập")
  const r1 = await call({ mode: 'ocr', format: 'plain', find: 'dang nhap' });
  console.log('[1] screen OCR:', r1.ocr?.count, 'blocks,', r1.ocr?.duration_ms, 'ms');
  console.log('    find:', JSON.stringify(r1.ocr?.find ?? null).slice(0, 300));

  // 2) Chụp 1 cửa sổ + OCR + lưu ảnh, trả blocks có tọa độ click
  const r2 = await call({
    mode: 'both', window: 'Notepad', region: '0,0,1200,800',
    lang: 'vie+eng', format: 'blocks', scale: 0.75,
    out_image: path.resolve(here, 'notepad.png'),
  });
  console.log('[2] window OCR:', r2.window?.title, r2.capture, r2.ocr?.duration_ms, 'ms');
  for (const b of (r2.ocr?.blocks ?? []).slice(0, 5)) {
    console.log('   ', JSON.stringify(b.text), 'click=', b.click, 'bbox=', b.bbox);
  }

  // 3) OCR ảnh có sẵn (đường dẫn phải tồn tại)
  const r3 = await call({ image: path.resolve(here, 'notepad.png'), mode: 'ocr', format: 'plain' });
  console.log('[3] image OCR:', r3.ok, r3.ocr?.count, 'blocks', r3.ocr?.rec_model);
} finally {
  child.stdin.end();
}
