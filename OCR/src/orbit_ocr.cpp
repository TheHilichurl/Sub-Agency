// OrbitOCR - single-file hybrid screen capture + OCR engine (Windows x64, AVX2 CPU / optional DirectML GPU).
// Reuses the PP-OCRv6 detector + ZaloRec vi/en recognizer from tpv_ocr_studio (dev build, no release gate).
// Outputs UTF-8 JSON on stdout. Also runs as a persistent line-JSON worker with --serve.

#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <wincodec.h>
#include <dwmapi.h>
#include <objbase.h>
#include <shellapi.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <filesystem>
#include <iostream>
#include <memory>
#include <sstream>
#include <string>
#include <vector>

#include "tpv_recognizer.hpp"

namespace fs = std::filesystem;
using tpv_ocr::RgbImage;
using tpv_ocr::DetBox;
using tpv_ocr::OrtRuntime;
using tpv_ocr::PPOCRDetRunner;
using tpv_ocr::LineRecognizer;
using tpv_ocr::Reading;
using tpv_ocr::crop_rgb;
using tpv_ocr::resize_rgb_bilinear;
using tpv_ocr::save_rgb_png;

static const char* kEngineVersion = "1.0.0";
static const int kResOrtDll = 101;
static const int kResDet = 102;
static const int kResRecVi = 103;
static const int kResProvShared = 104;

// ---------------------------------------------------------------- utilities

static std::string wide_to_utf8(const std::wstring& ws) {
    if (ws.empty()) return {};
    int n = WideCharToMultiByte(CP_UTF8, 0, ws.data(), (int)ws.size(), nullptr, 0, nullptr, nullptr);
    if (n <= 0) return {};
    std::string s((size_t)n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws.data(), (int)ws.size(), s.data(), n, nullptr, nullptr);
    return s;
}

static std::wstring utf8_to_wide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    if (n <= 0) return {};
    std::wstring w((size_t)n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), w.data(), n);
    return w;
}

static std::wstring lower_wide(std::wstring s) {
    for (auto& c : s) if (c >= L'A' && c <= L'Z') c = (wchar_t)(c - L'A' + L'a');
    return s;
}

static std::wstring wide_lower_nls(const std::wstring& in) {
    if (in.empty()) return {};
    int n = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, in.data(), (int)in.size(), nullptr, 0, nullptr, nullptr, 0);
    if (n <= 0) return in;
    std::wstring out((size_t)n, L'\0');
    LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, in.data(), (int)in.size(), out.data(), n, nullptr, nullptr, 0);
    return out;
}

// ASCII-fold lowercase for diacritic-insensitive --find fallback:
// "dang nhap" matches "Đăng nhập", "huy ngay" matches "Hủy ngay".
static wchar_t fold_latin1_lower(wchar_t c) {
    if (c >= 0x00C0 && c <= 0x00C5) return L'a';
    if (c >= 0x00E0 && c <= 0x00E5) return L'a';
    if (c == 0x00C7 || c == 0x00E7) return L'c';
    if ((c >= 0x00C8 && c <= 0x00CB) || (c >= 0x00E8 && c <= 0x00EB)) return L'e';
    if ((c >= 0x00CC && c <= 0x00CF) || (c >= 0x00EC && c <= 0x00EF)) return L'i';
    if (c == 0x00D0 || c == 0x00F0) return L'd';
    if (c == 0x00D1 || c == 0x00F1) return L'n';
    if ((c >= 0x00D2 && c <= 0x00D6) || (c >= 0x00F2 && c <= 0x00F6) || c == 0x00D8 || c == 0x00F8) return L'o';
    if ((c >= 0x00D9 && c <= 0x00DC) || (c >= 0x00F9 && c <= 0x00FC)) return L'u';
    if (c == 0x00DD || c == 0x00FD || c == 0x00FF) return L'y';
    if (c == 0x00DF) return L's';
    switch (c) {
        case 0x0102: case 0x0103: return L'a';
        case 0x0110: case 0x0111: return L'd';
        case 0x01A0: case 0x01A1: return L'o';
        case 0x01AF: case 0x01B0: return L'u';
        default: break;
    }
    if (c >= 0x1EA0 && c <= 0x1EB7) return L'a';
    if (c >= 0x1EB8 && c <= 0x1EC7) return L'e';
    if (c >= 0x1EC8 && c <= 0x1ECB) return L'i';
    if (c >= 0x1ECC && c <= 0x1EE3) return L'o';
    if (c >= 0x1EE4 && c <= 0x1EF1) return L'u';
    if (c >= 0x1EF2 && c <= 0x1EF9) return L'y';
    return c;
}

static std::wstring fold_ascii_lower(const std::wstring& in) {
    std::wstring low = wide_lower_nls(in);
    std::wstring out;
    out.reserve(low.size());
    for (wchar_t c : low) {
        if ((c >= 0x0300 && c <= 0x036F)) continue; // combining marks
        out.push_back(fold_latin1_lower(c));
    }
    return out;
}

static std::string lower_ascii(std::string s) {
    for (auto& c : s) if (c >= 'A' && c <= 'Z') c = (char)(c - 'A' + 'a');
    return s;
}

static std::string json_escape(const std::string& s) {
    std::string o;
    o.reserve(s.size() + 16);
    for (unsigned char c : s) {
        switch (c) {
            case '"': o += "\\\""; break;
            case '\\': o += "\\\\"; break;
            case '\b': o += "\\b"; break;
            case '\f': o += "\\f"; break;
            case '\n': o += "\\n"; break;
            case '\r': o += "\\r"; break;
            case '\t': o += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    snprintf(buf, sizeof(buf), "\\u%04x", c);
                    o += buf;
                } else {
                    o.push_back((char)c);
                }
        }
    }
    return o;
}

static std::string jstr(const std::string& s) { return "\"" + json_escape(s) + "\""; }

static std::string jstr_w(const std::wstring& s) { return jstr(wide_to_utf8(s)); }

static double now_ms() {
    LARGE_INTEGER f, t;
    QueryPerformanceFrequency(&f);
    QueryPerformanceCounter(&t);
    return (double)t.QuadPart * 1000.0 / (double)f.QuadPart;
}

static std::wstring env_wide(const wchar_t* name) {
    wchar_t buf[4096] = {};
    DWORD n = GetEnvironmentVariableW(name, buf, 4096);
    if (n == 0 || n >= 4096) return {};
    return std::wstring(buf, n);
}

static std::string trim_ascii(const std::string& s) {
    size_t a = 0, b = s.size();
    while (a < b && (unsigned char)s[a] <= ' ') ++a;
    while (b > a && (unsigned char)s[b - 1] <= ' ') --b;
    return s.substr(a, b - a);
}

static bool parse_region(const std::string& s, int& x, int& y, int& w, int& h) {
    if (trim_ascii(s).empty()) return false;
    long a = 0, b = 0, c = 0, d = 0;
    if (sscanf(s.c_str(), "%ld , %ld , %ld , %ld", &a, &b, &c, &d) != 4) return false;
    x = (int)a; y = (int)b; w = (int)c; h = (int)d;
    return w > 0 && h > 0;
}

// ---------------------------------------------------------------- WIC image decode

static bool load_image_file(const std::wstring& path, RgbImage& out, std::string& err) {
    IWICImagingFactory* factory = nullptr;
    HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
    if (FAILED(hr) || !factory) { err = "WIC factory failed"; return false; }
    IWICBitmapDecoder* decoder = nullptr;
    hr = factory->CreateDecoderFromFilename(path.c_str(), nullptr, GENERIC_READ, WICDecodeMetadataCacheOnLoad, &decoder);
    if (FAILED(hr) || !decoder) { factory->Release(); err = "cannot decode image file"; return false; }
    IWICBitmapFrameDecode* frame = nullptr;
    hr = decoder->GetFrame(0, &frame);
    if (FAILED(hr) || !frame) { decoder->Release(); factory->Release(); err = "cannot read image frame"; return false; }
    UINT w = 0, h = 0;
    frame->GetSize(&w, &h);
    IWICFormatConverter* conv = nullptr;
    hr = factory->CreateFormatConverter(&conv);
    bool ok = false;
    if (SUCCEEDED(hr) && conv) {
        hr = conv->Initialize(frame, GUID_WICPixelFormat24bppBGR, WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom);
        if (SUCCEEDED(hr) && w > 0 && h > 0) {
            out.w = (int)w;
            out.h = (int)h;
            out.data.resize((size_t)w * h * 3);
            hr = conv->CopyPixels(nullptr, w * 3, (UINT)out.data.size(), out.data.data());
            if (SUCCEEDED(hr)) {
                for (size_t i = 0; i + 2 < out.data.size(); i += 3) std::swap(out.data[i], out.data[i + 2]);
                ok = true;
            }
        }
    }
    if (conv) conv->Release();
    frame->Release();
    decoder->Release();
    factory->Release();
    if (!ok) { err = "WIC pixel conversion failed"; out = {}; }
    return ok;
}

// ---------------------------------------------------------------- screen capture

struct WindowHit {
    HWND hwnd = nullptr;
    std::wstring title;
    std::wstring process;
    RECT rect{};
    bool iconic = false;
};

struct EnumCtx {
    std::wstring needle;
    std::vector<WindowHit> hits;
};

static std::wstring process_basename(DWORD pid) {
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) return {};
    wchar_t buf[2048] = {};
    DWORD n = 2048;
    std::wstring full;
    if (QueryFullProcessImageNameW(h, 0, buf, &n)) full.assign(buf, n);
    CloseHandle(h);
    size_t pos = full.find_last_of(L"\\/");
    return pos == std::wstring::npos ? full : full.substr(pos + 1);
}

static BOOL CALLBACK enum_windows_proc(HWND hwnd, LPARAM lp) {
    auto* ctx = reinterpret_cast<EnumCtx*>(lp);
    if (!IsWindowVisible(hwnd)) return TRUE;
    wchar_t title[512] = {};
    int tl = GetWindowTextW(hwnd, title, 512);
    if (tl <= 0) return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    std::wstring proc = process_basename(pid);
    std::wstring t(title, (size_t)tl);
    if (!ctx->needle.empty()) {
        if (lower_wide(t).find(ctx->needle) == std::wstring::npos &&
            lower_wide(proc).find(ctx->needle) == std::wstring::npos) return TRUE;
    }
    WindowHit hit;
    hit.hwnd = hwnd;
    hit.title = t;
    hit.process = proc;
    hit.iconic = IsIconic(hwnd) != FALSE;
    RECT r{};
    if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r)))) {
        GetWindowRect(hwnd, &r);
    }
    hit.rect = r;
    ctx->hits.push_back(hit);
    return TRUE;
}

static bool find_window(const std::wstring& filter, WindowHit& out, std::string& err) {
    EnumCtx ctx;
    ctx.needle = lower_wide(filter);
    EnumWindows(enum_windows_proc, reinterpret_cast<LPARAM>(&ctx));
    if (ctx.hits.empty()) { err = "window not found: " + wide_to_utf8(filter); return false; }
    HWND fg = GetForegroundWindow();
    size_t idx = 0;
    for (size_t i = 0; i < ctx.hits.size(); ++i) if (ctx.hits[i].hwnd == fg) { idx = i; break; }
    out = ctx.hits[idx];
    if (out.iconic) {
        ShowWindow(out.hwnd, SW_RESTORE);
        Sleep(180);
        RECT r{};
        if (FAILED(DwmGetWindowAttribute(out.hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r)))) GetWindowRect(out.hwnd, &r);
        out.rect = r;
        out.iconic = false;
    }
    return true;
}

static bool capture_screen_rect(int x, int y, int w, int h, RgbImage& out, std::string& err) {
    if (w <= 0 || h <= 0) { err = "empty capture rect"; return false; }
    HDC screen = GetDC(nullptr);
    if (!screen) { err = "GetDC failed"; return false; }
    HDC mem = CreateCompatibleDC(screen);
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    HBITMAP bmp = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    bool ok = false;
    if (bmp && bits) {
        HGDIOBJ old = SelectObject(mem, bmp);
        if (BitBlt(mem, 0, 0, w, h, screen, x, y, SRCCOPY | CAPTUREBLT)) {
            out.w = w; out.h = h;
            out.data.resize((size_t)w * h * 3);
            const uint8_t* src = reinterpret_cast<const uint8_t*>(bits);
            uint8_t* dst = out.data.data();
            for (int yy = 0; yy < h; ++yy) {
                const uint8_t* sp = src + (size_t)yy * w * 4;
                uint8_t* dp = dst + (size_t)yy * w * 3;
                for (int xx = 0; xx < w; ++xx) {
                    dp[xx * 3 + 0] = sp[xx * 4 + 2];
                    dp[xx * 3 + 1] = sp[xx * 4 + 1];
                    dp[xx * 3 + 2] = sp[xx * 4 + 0];
                }
            }
            ok = true;
        } else {
            err = "BitBlt failed";
        }
        SelectObject(mem, old);
        DeleteObject(bmp);
    } else {
        err = "CreateDIBSection failed";
    }
    DeleteDC(mem);
    ReleaseDC(nullptr, screen);
    return ok;
}

static void bgrx_to_rgb(const uint8_t* src, int w, int h, RgbImage& out) {
    out.w = w; out.h = h;
    out.data.resize((size_t)w * h * 3);
    uint8_t* dst = out.data.data();
    for (int yy = 0; yy < h; ++yy) {
        const uint8_t* sp = src + (size_t)yy * w * 4;
        uint8_t* dp = dst + (size_t)yy * w * 3;
        for (int xx = 0; xx < w; ++xx) {
            dp[xx * 3 + 0] = sp[xx * 4 + 2];
            dp[xx * 3 + 1] = sp[xx * 4 + 1];
            dp[xx * 3 + 2] = sp[xx * 4 + 0];
        }
    }
}

// Capture a single window even when overlapped, using PrintWindow (PW_RENDERFULLCONTENT).
// Falls back to a screen BitBlt when the window cannot render itself.
static bool capture_window_image(HWND hwnd, int x, int y, int w, int h, RgbImage& out, std::string& err) {
    if (w <= 0 || h <= 0) { err = "empty capture rect"; return false; }
    HDC screen = GetDC(nullptr);
    if (!screen) { err = "GetDC failed"; return false; }
    HDC mem = CreateCompatibleDC(screen);
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    HBITMAP bmp = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    bool ok = false;
    if (bmp && bits) {
        HGDIOBJ old = SelectObject(mem, bmp);
        // Clear to black first so untouched pixels can be detected.
        RECT all{0, 0, w, h};
        HBRUSH black = CreateSolidBrush(RGB(0, 0, 0));
        FillRect(mem, &all, black);
        DeleteObject(black);
        BOOL pw = PrintWindow(hwnd, mem, 2 /* PW_RENDERFULLCONTENT */);
        if (pw || BitBlt(mem, 0, 0, w, h, screen, x, y, SRCCOPY | CAPTUREBLT)) {
            RgbImage tmp;
            bgrx_to_rgb(reinterpret_cast<const uint8_t*>(bits), w, h, tmp);
            // Reject all-black frames (PrintWindow unsupported for this window / minimized).
            size_t nonblack = 0;
            const size_t total = (size_t)w * h;
            for (size_t i = 0; i < tmp.data.size(); i += 3) {
                if ((int)tmp.data[i] + tmp.data[i + 1] + tmp.data[i + 2] > 24) ++nonblack;
            }
            if (!pw || nonblack * 200 >= total) {
                out = std::move(tmp);
                ok = true;
            } else if (BitBlt(mem, 0, 0, w, h, screen, x, y, SRCCOPY | CAPTUREBLT)) {
                bgrx_to_rgb(reinterpret_cast<const uint8_t*>(bits), w, h, out);
                ok = true;
            } else {
                err = "BitBlt failed";
            }
        } else {
            err = "BitBlt failed";
        }
        SelectObject(mem, old);
        DeleteObject(bmp);
    } else {
        err = "CreateDIBSection failed";
    }
    DeleteDC(mem);
    ReleaseDC(nullptr, screen);
    return ok;
}

// ---------------------------------------------------------------- resources / models

static std::wstring cache_root() {
    std::wstring base = env_wide(L"LOCALAPPDATA");
    if (base.empty()) base = env_wide(L"TEMP");
    if (base.empty()) base = L".";
    std::wstring dir = base + L"\\OrbitOCR\\cache\\" + utf8_to_wide(kEngineVersion);
    std::error_code ec;
    fs::create_directories(fs::path(dir), ec);
    return dir;
}

static bool extract_embedded(int res_id, const std::wstring& dest, std::string& err) {
    HMODULE self = GetModuleHandleW(nullptr);
    HRSRC hres = FindResourceW(self, MAKEINTRESOURCEW(res_id), MAKEINTRESOURCEW(10));
    if (!hres) return false;
    DWORD sz = SizeofResource(self, hres);
    HGLOBAL hg = LoadResource(self, hres);
    const void* data = hg ? LockResource(hg) : nullptr;
    if (!data || sz == 0) return false;
    std::error_code ec;
    if (fs::is_regular_file(fs::path(dest), ec) && fs::file_size(fs::path(dest), ec) == sz) return true;
    fs::create_directories(fs::path(dest).parent_path(), ec);
    std::wstring tmp = dest + L".tmp" + std::to_wstring((unsigned long)GetCurrentProcessId());
    FILE* f = nullptr;
    if (_wfopen_s(&f, tmp.c_str(), L"wb") != 0 || !f) { err = "cannot write cache file"; return false; }
    size_t wrote = fwrite(data, 1, sz, f);
    fclose(f);
    if (wrote != sz) { DeleteFileW(tmp.c_str()); err = "short write extracting resource"; return false; }
    if (!MoveFileExW(tmp.c_str(), dest.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DeleteFileW(tmp.c_str());
        err = "cannot move extracted resource into place";
        return false;
    }
    return true;
}

// Asset lookup order: ORBIT_OCR_DEV_DIR -> sidecar files next to OrbitOCR.exe
// (exe dir, models\, runtime\, bin\) -> embedded resource (extracted to cache, single-exe build).
static std::wstring resolve_embedded(int res_id, const wchar_t* dev_name, std::string& err) {
    std::error_code ec;
    std::wstring dev_dir = env_wide(L"ORBIT_OCR_DEV_DIR");
    if (!dev_dir.empty()) {
        fs::path p = fs::path(dev_dir) / dev_name;
        if (fs::is_regular_file(p, ec)) return p.wstring();
    }
    wchar_t exe_buf[4096] = {};
    DWORD n = GetModuleFileNameW(nullptr, exe_buf, 4096);
    if (n > 0) {
        fs::path exe_dir = fs::path(std::wstring(exe_buf, n)).parent_path();
        const std::vector<fs::path> cands = {
            exe_dir / dev_name,
            exe_dir / L"models" / dev_name,
            exe_dir / L"runtime" / dev_name,
            exe_dir / L"bin" / dev_name,
        };
        for (const auto& p : cands) {
            if (fs::is_regular_file(p, ec)) return p.wstring();
        }
    }
    std::wstring dest = cache_root() + L"\\" + dev_name;
    HMODULE self = GetModuleHandleW(nullptr);
    if (FindResourceW(self, MAKEINTRESOURCEW(res_id), MAKEINTRESOURCEW(10))) {
        std::string ex_err;
        if (!extract_embedded(res_id, dest, ex_err)) {
            err = "extract " + wide_to_utf8(dev_name) + ": " + ex_err;
            return {};
        }
        return dest;
    }
    err = std::string("missing asset: ") + wide_to_utf8(dev_name) +
          " (place it next to OrbitOCR.exe or in models\\ / runtime\\)";
    return {};
}

static std::wstring find_medium_rec(std::string& err) {
    std::wstring env = env_wide(L"ORBIT_OCR_MEDIUM_REC");
    std::error_code ec;
    if (!env.empty() && fs::is_regular_file(fs::path(env), ec)) return env;
    std::vector<fs::path> cands;
    wchar_t exe_buf[4096] = {};
    DWORD n = GetModuleFileNameW(nullptr, exe_buf, 4096);
    if (n > 0) {
        fs::path exe_dir = fs::path(std::wstring(exe_buf, n)).parent_path();
        cands.push_back(exe_dir / L"ppocrv6_medium_rec.onnx");
        cands.push_back(exe_dir / L"models" / L"ppocrv6_medium_rec.onnx");
    }
    cands.push_back(fs::path(cache_root()) / L"models" / L"ppocrv6_medium_rec.onnx");
    std::wstring dev_dir = env_wide(L"ORBIT_OCR_DEV_DIR");
    if (!dev_dir.empty()) {
        cands.push_back(fs::path(dev_dir) / L"ppocrv6_medium_rec.onnx");
    }
    for (const auto& p : cands) {
        if (fs::is_regular_file(p, ec)) return p.wstring();
    }
    err = "ppocrv6_medium_rec.onnx not found (place it next to OrbitOCR.exe or in %LOCALAPPDATA%\\OrbitOCR\\cache\\models\\)";
    return {};
}

// ---------------------------------------------------------------- request / engine

struct Request {
    std::string mode = "both";
    std::string window;
    std::string region;
    std::string lang = "vie+eng";
    std::string format = "plain";
    std::string find;
    std::string out_image;
    std::string image_path;
    double scale = 0.0;
    bool gpu = false;
    int det_max_side = 1600;
    int threads = 8;
    double det_thresh = 0.25;
    double box_thresh = 0.50;
    double min_conf = 0.0;
    bool pretty = false;
};

static bool lang_uses_medium(const std::string& lang) {
    std::string l = lower_ascii(lang);
    return l.find("zh") != std::string::npos || l.find("chi") != std::string::npos ||
           l.find("ja") != std::string::npos || l.find("jpn") != std::string::npos;
}

struct OcrEngine {
    OrtRuntime rt;
    std::unique_ptr<PPOCRDetRunner> det;
    std::unique_ptr<LineRecognizer> rec;
    bool ready = false;
    bool gpu = false;
    std::string backend_det, backend_rec, rec_id, rec_key;
    std::string err;

    bool init(const Request& rq) {
        std::string want_id = lang_uses_medium(rq.lang) ? "ppocrv6_medium_rec" : "zalo_vi_rec";
        if (ready && gpu == rq.gpu && want_id == rec_id) return true;
        ready = false;
        err.clear();
        std::string e;
        std::wstring ort_dll = resolve_embedded(kResOrtDll, L"onnxruntime.dll", e);
        if (ort_dll.empty()) { err = e; return false; }
        resolve_embedded(kResProvShared, L"onnxruntime_providers_shared.dll", e);
        if (!rt.init(ort_dll)) { err = "onnxruntime init failed: " + wide_to_utf8(ort_dll); return false; }
        if (!rt.api()) { err = "onnxruntime API v17 unavailable"; return false; }

        std::wstring det_path = resolve_embedded(kResDet, L"det.onnx", e);
        if (det_path.empty()) { err = e; return false; }
        auto ndet = std::make_unique<PPOCRDetRunner>();
        if (!ndet->load(rt, wide_to_utf8(det_path), rq.gpu, 0, std::clamp(rq.threads, 1, 16))) { err = "detector load failed"; return false; }
        backend_det = ndet->backend();

        std::wstring rec_path;
        if (want_id == "ppocrv6_medium_rec") {
            rec_path = find_medium_rec(e);
            if (rec_path.empty()) { err = e; return false; }
        } else {
            rec_path = resolve_embedded(kResRecVi, L"zalo_vi_rec.onnx", e);
            if (rec_path.empty()) { err = e; return false; }
        }
        auto nrec = std::make_unique<LineRecognizer>(rt);
        std::string lerr;
        if (!nrec->load_model(fs::path(rec_path), want_id, rq.gpu, 0, lerr, std::clamp(rq.threads, 1, 16))) {
            err = "recognizer load failed: " + lerr;
            return false;
        }
        det = std::move(ndet);
        rec = std::move(nrec);
        rec_id = want_id;
        rec_key = want_id + (rq.gpu ? "|gpu" : "|cpu");
        gpu = rq.gpu;
        backend_rec = rec->backend();
        ready = true;
        return true;
    }
};

static OcrEngine g_engine;

struct OcrBlock {
    std::string text;
    float x1 = 0, y1 = 0, x2 = 0, y2 = 0;
    float quad[4][2] = {};
    float det_conf = 0;
    float rec_conf = 0;
    int row = 0;
};

struct OcrOutput {
    std::string text;
    std::vector<OcrBlock> blocks;
    double ocr_ms = 0;
    double det_ms = 0;
    double rec_ms = 0;
    int raw_boxes = 0;
    std::string find_query;
    std::vector<OcrBlock> find_matches;
    int find_best = -1; // index into find_matches
    bool find_folded = false; // true when exact (diacritic-sensitive) match found nothing
};

static OcrOutput run_ocr(const RgbImage& img, const Request& rq, std::string& err) {
    OcrOutput out;
    auto t0 = now_ms();
    if (!g_engine.init(rq)) { err = g_engine.err; return out; }
    auto boxes = g_engine.det->detect(img, std::clamp(rq.det_max_side, 320, 4096), (float)rq.det_thresh, (float)rq.box_thresh);
    double t1 = now_ms();
    out.det_ms = t1 - t0;
    out.raw_boxes = (int)boxes.size();

    std::vector<RgbImage> crops;
    std::vector<DetBox> kept;
    crops.reserve(boxes.size());
    kept.reserve(boxes.size());
    for (const auto& b : boxes) {
        int x1 = std::clamp((int)std::floor(b.x1) - 1, 0, img.w);
        int y1 = std::clamp((int)std::floor(b.y1) - 1, 0, img.h);
        int x2 = std::clamp((int)std::ceil(b.x2) + 1, 0, img.w);
        int y2 = std::clamp((int)std::ceil(b.y2) + 1, 0, img.h);
        if (x2 - x1 < 4 || y2 - y1 < 4) continue;
        if (x2 - x1 > 4000) x2 = x1 + 4000;
        RgbImage c = crop_rgb(img, x1, y1, x2, y2);
        if (c.empty()) continue;
        crops.push_back(std::move(c));
        kept.push_back(b);
    }
    // Batch by similar widths (<=16 per run) so one wide box doesn't pad a whole screen's crops.
    std::vector<Reading> readings(crops.size());
    if (!crops.empty()) {
        std::vector<size_t> ord(crops.size());
        for (size_t i = 0; i < ord.size(); ++i) ord[i] = i;
        auto padded_w = [&](size_t i) {
            int w = std::clamp((int)std::ceil((double)crops[i].w * 48.0 / std::max(1, crops[i].h)), 1, 1536);
            return ((w + 159) / 160) * 160;
        };
        std::stable_sort(ord.begin(), ord.end(), [&](size_t a, size_t b) { return padded_w(a) < padded_w(b); });
        // Group crops of identical padded width into batches of up to 16 (no wasted padding).
        const size_t kChunk = 16;
        size_t s = 0;
        while (s < ord.size()) {
            size_t e = s + 1;
            int w0 = padded_w(ord[s]);
            while (e < ord.size() && (e - s) < kChunk && padded_w(ord[e]) == w0) ++e;
            std::vector<RgbImage> sub;
            sub.reserve(e - s);
            for (size_t k = s; k < e; ++k) sub.push_back(crops[ord[k]]);
            auto sub_res = g_engine.rec->read_batch(sub);
            for (size_t k = s; k < e && (k - s) < sub_res.size(); ++k) readings[ord[k]] = std::move(sub_res[k - s]);
            s = e;
        }
    }
    double t2 = now_ms();
    out.rec_ms = t2 - t1;

    for (size_t i = 0; i < kept.size() && i < readings.size(); ++i) {
        std::string txt = trim_ascii(readings[i].text);
        if (txt.empty()) continue;
        if ((double)readings[i].confidence < rq.min_conf) continue;
        const DetBox& b = kept[i];
        OcrBlock blk;
        blk.text = txt;
        blk.x1 = b.x1; blk.y1 = b.y1; blk.x2 = b.x2; blk.y2 = b.y2;
        blk.det_conf = b.score;
        blk.rec_conf = readings[i].confidence;
        bool poly_ok = true;
        float area = 0;
        for (int k = 0; k < 4; ++k) {
            int k2 = (k + 1) % 4;
            area += b.poly[k][0] * b.poly[k2][1] - b.poly[k2][0] * b.poly[k][1];
        }
        if (std::fabs(area) < 1.0f) poly_ok = false;
        if (poly_ok) {
            for (int k = 0; k < 4; ++k) { blk.quad[k][0] = b.poly[k][0]; blk.quad[k][1] = b.poly[k][1]; }
        } else {
            blk.quad[0][0] = b.x1; blk.quad[0][1] = b.y1;
            blk.quad[1][0] = b.x2; blk.quad[1][1] = b.y1;
            blk.quad[2][0] = b.x2; blk.quad[2][1] = b.y2;
            blk.quad[3][0] = b.x1; blk.quad[3][1] = b.y2;
        }
        out.blocks.push_back(std::move(blk));
    }

    // Reading order: group blocks into visual rows by vertical overlap, then sort each row by x.
    const size_t n = out.blocks.size();
    std::vector<size_t> order(n);
    for (size_t i = 0; i < n; ++i) order[i] = i;
    auto cy_of = [&](size_t i) { return 0.5f * (out.blocks[i].y1 + out.blocks[i].y2); };
    auto h_of = [&](size_t i) { return std::max(1.0f, out.blocks[i].y2 - out.blocks[i].y1); };
    std::sort(order.begin(), order.end(), [&](size_t a, size_t b) {
        float ca = cy_of(a), cb = cy_of(b);
        if (std::fabs(ca - cb) > 0.01f) return ca < cb;
        return out.blocks[a].x1 < out.blocks[b].x1;
    });
    struct Row { std::vector<size_t> idx; float y1, y2, cy, h; };
    std::vector<Row> rows;
    for (size_t i : order) {
        float y1 = out.blocks[i].y1, y2 = out.blocks[i].y2;
        bool placed = false;
        for (auto& row : rows) {
            float overlap = std::min(y2, row.y2) - std::max(y1, row.y1);
            float minh = std::min(h_of(i), row.h);
            if (overlap > 0.55f * minh) {
                row.idx.push_back(i);
                row.y1 = std::min(row.y1, y1); row.y2 = std::max(row.y2, y2);
                row.cy = 0.5f * (row.y1 + row.y2);
                row.h = row.y2 - row.y1;
                placed = true;
                break;
            }
        }
        if (!placed) {
            Row row; row.idx = {i}; row.y1 = y1; row.y2 = y2; row.cy = 0.5f * (y1 + y2); row.h = h_of(i);
            rows.push_back(row);
        }
    }
    std::sort(rows.begin(), rows.end(), [](const Row& a, const Row& b) { return a.cy < b.cy; });
    std::vector<OcrBlock> ordered;
    ordered.reserve(n);
    std::string full_text;
    for (size_t r = 0; r < rows.size(); ++r) {
        auto& row = rows[r];
        std::sort(row.idx.begin(), row.idx.end(), [&](size_t a, size_t b) { return out.blocks[a].x1 < out.blocks[b].x1; });
        std::string line;
        for (size_t k = 0; k < row.idx.size(); ++k) {
            OcrBlock& blk = out.blocks[row.idx[k]];
            blk.row = (int)r;
            if (!line.empty()) line += " ";
            line += blk.text;
            ordered.push_back(blk);
        }
        if (!full_text.empty()) full_text += "\n";
        full_text += line;
    }
    if (!rq.find.empty()) {
        out.find_query = rq.find;
        auto collect = [&](bool folded) {
            out.find_matches.clear();
            std::wstring needle = folded ? fold_ascii_lower(utf8_to_wide(rq.find))
                                         : wide_lower_nls(utf8_to_wide(rq.find));
            if (needle.empty()) return;
            for (const auto& blk : ordered) {
                std::wstring hay = folded ? fold_ascii_lower(utf8_to_wide(blk.text))
                                          : wide_lower_nls(utf8_to_wide(blk.text));
                if (hay.find(needle) != std::wstring::npos) {
                    out.find_matches.push_back(blk);
                }
            }
        };
        collect(false);
        if (out.find_matches.empty()) {
            collect(true);
            if (!out.find_matches.empty()) out.find_folded = true;
        }
        out.find_best = -1;
        // Best = most specific (shortest non-empty text), then highest rec confidence.
        for (size_t i = 0; i < out.find_matches.size(); ++i) {
            if (out.find_best < 0) { out.find_best = (int)i; continue; }
            const auto& cur = out.find_matches[i];
            const auto& best = out.find_matches[(size_t)out.find_best];
            if (cur.text.size() < best.text.size() ||
                (cur.text.size() == best.text.size() && cur.rec_conf > best.rec_conf)) {
                out.find_best = (int)i;
            }
        }
    }
    out.blocks = std::move(ordered);
    out.text = full_text;
    out.ocr_ms = now_ms() - t0;
    return out;
}

// ---------------------------------------------------------------- response

static void append_block_json(std::ostream& os, const OcrBlock& b, int origin_x, int origin_y) {
    float bx = b.x1 + (float)origin_x, by = b.y1 + (float)origin_y;
    float bw = b.x2 - b.x1, bh = b.y2 - b.y1;
    float cx = bx + bw * 0.5f, cy = by + bh * 0.5f;
    char buf[512];
    os << "{\"text\":" << jstr(b.text) << ",\"row\":" << b.row << ",\"bbox\":[";
    snprintf(buf, sizeof(buf), "%.1f,%.1f,%.1f,%.1f", bx, by, bw, bh); os << buf << "]";
    os << ",\"click\":[";
    snprintf(buf, sizeof(buf), "%.1f,%.1f", cx, cy); os << buf << "]";
    os << ",\"quad\":[";
    for (int k = 0; k < 4; ++k) {
        if (k) os << ",";
        snprintf(buf, sizeof(buf), "[%.1f,%.1f]", b.quad[k][0] + (float)origin_x, b.quad[k][1] + (float)origin_y);
        os << buf;
    }
    os << "],\"conf\":";
    snprintf(buf, sizeof(buf), "%.3f,\"det_conf\":%.3f", b.rec_conf, b.det_conf); os << buf;
    os << "}";
}

static std::string process_request(const Request& rq) {
    std::ostringstream os;
    auto fail = [&](const std::string& msg) {
        std::ostringstream e;
        e << "{\"ok\":false,\"error\":" << jstr(msg) << "}\n";
        return e.str();
    };
    std::string mode = lower_ascii(trim_ascii(rq.mode));
    if (mode == "text") mode = "ocr";
    if (mode != "image" && mode != "ocr" && mode != "both") return fail("invalid mode (use image|ocr|both)");
    std::string format = lower_ascii(trim_ascii(rq.format));
    if (format.empty()) format = "plain";
    if (format != "plain" && format != "blocks") return fail("invalid format (use plain|blocks)");

    RgbImage img;
    int origin_x = 0, origin_y = 0;
    int target_x = 0, target_y = 0, target_w = 0, target_h = 0;
    std::wstring win_title, win_proc;
    bool from_image_file = false;
    std::string err;

    if (!rq.image_path.empty()) {
        from_image_file = true;
        if (!load_image_file(utf8_to_wide(rq.image_path), img, err)) return fail(err);
        target_w = img.w; target_h = img.h;
    } else {
        RECT tr{};
        HWND target_hwnd = nullptr;
        if (!rq.window.empty()) {
            WindowHit hit;
            if (!find_window(utf8_to_wide(rq.window), hit, err)) return fail(err);
            tr = hit.rect;
            target_hwnd = hit.hwnd;
            win_title = hit.title;
            win_proc = hit.process;
        } else {
            tr.left = 0; tr.top = 0;
            tr.right = GetSystemMetrics(SM_CXSCREEN);
            tr.bottom = GetSystemMetrics(SM_CYSCREEN);
            win_title = L"PrimaryScreen";
        }
        target_x = tr.left; target_y = tr.top;
        target_w = std::max(1, (int)(tr.right - tr.left));
        target_h = std::max(1, (int)(tr.bottom - tr.top));
        int rx = 0, ry = 0, rw = target_w, rh = target_h;
        bool has_region = !trim_ascii(rq.region).empty();
        if (has_region) {
            if (!parse_region(rq.region, rx, ry, rw, rh)) return fail("invalid region (expected x,y,w,h)");
        }
        // Clamp region to target bounds.
        if (rx < 0) { rw += rx; rx = 0; }
        if (ry < 0) { rh += ry; ry = 0; }
        if (rx + rw > target_w) rw = target_w - rx;
        if (ry + rh > target_h) rh = target_h - ry;
        if (rw <= 0 || rh <= 0) return fail("region outside target bounds");
        origin_x = target_x + rx;
        origin_y = target_y + ry;
        if (target_hwnd) {
            RgbImage full;
            if (!capture_window_image(target_hwnd, target_x, target_y, target_w, target_h, full, err)) return fail(err);
            img = has_region ? crop_rgb(full, rx, ry, rx + rw, ry + rh) : std::move(full);
        } else {
            if (!capture_screen_rect(origin_x, origin_y, rw, rh, img, err)) return fail(err);
        }
    }

    // Cropping for image-file input when region supplied.
    if (from_image_file && !trim_ascii(rq.region).empty()) {
        int rx = 0, ry = 0, rw = 0, rh = 0;
        if (!parse_region(rq.region, rx, ry, rw, rh)) return fail("invalid region (expected x,y,w,h)");
        int x1 = std::clamp(rx, 0, img.w), y1 = std::clamp(ry, 0, img.h);
        int x2 = std::clamp(rx + rw, 0, img.w), y2 = std::clamp(ry + rh, 0, img.h);
        if (x2 - x1 < 2 || y2 - y1 < 2) return fail("region outside image bounds");
        img = crop_rgb(img, x1, y1, x2, y2);
        origin_x = x1; origin_y = y1;
        target_x = 0; target_y = 0; target_w = img.w; target_h = img.h;
    }

    OcrOutput ocr;
    bool do_ocr = (mode == "ocr" || mode == "both");
    if (do_ocr) {
        ocr = run_ocr(img, rq, err);
        if (!err.empty()) return fail(err);
    }

    // Save output image when requested (image/both) - scaled copy only; OCR used the native image.
    bool do_image = (mode == "image" || mode == "both");
    std::string saved_path;
    int saved_w = 0, saved_h = 0;
    double saved_scale = 1.0;
    if (do_image) {
        double scale = rq.scale > 0 ? rq.scale : std::min(1.0, 1600.0 / (double)img.w);
        if (scale <= 0) scale = 1.0;
        RgbImage outimg;
        saved_w = std::max(1, (int)std::lround(img.w * scale));
        saved_h = std::max(1, (int)std::lround(img.h * scale));
        saved_scale = (double)saved_w / (double)img.w;
        if (saved_w == img.w && saved_h == img.h) {
            outimg = img;
        } else {
            outimg = resize_rgb_bilinear(img, saved_w, saved_h);
        }
        if (rq.out_image.empty()) {
            wchar_t tmpdir[MAX_PATH] = {};
            GetTempPathW(MAX_PATH, tmpdir);
            static int seq = 0;
            char name[96];
            snprintf(name, sizeof(name), "orbitocr_%lu_%d_%d.png", (unsigned long)GetCurrentProcessId(), (int)(now_ms() * 10) % 1000000, seq++);
            saved_path = wide_to_utf8(std::wstring(tmpdir) + utf8_to_wide(name));
        } else {
            saved_path = rq.out_image;
        }
        std::wstring wpath = utf8_to_wide(saved_path);
        std::error_code ec;
        fs::create_directories(fs::path(wpath).parent_path(), ec);
        if (!save_rgb_png(outimg, wide_to_utf8(wpath))) return fail("cannot save output image: " + saved_path);
    }

    os << "{";
    os << "\"ok\":true";
    os << ",\"engine\":\"OrbitOCR " << kEngineVersion << "\"";
    os << ",\"mode\":" << jstr(mode);
    if (do_ocr) {
        os << ",\"backend\":" << jstr(g_engine.gpu ? (g_engine.backend_rec + " / " + g_engine.backend_det) : std::string("CPU"));
        os << ",\"rec_model\":" << jstr(g_engine.rec_id);
    }
    os << ",\"coord\":" << jstr(from_image_file ? "image" : "screen");
    os << ",\"window\":{\"title\":" << jstr_w(win_title) << ",\"process\":" << jstr_w(win_proc)
       << ",\"rect\":[" << target_x << "," << target_y << "," << target_w << "," << target_h << "]}";
    os << ",\"capture\":{\"rect\":[" << origin_x << "," << origin_y << "," << img.w << "," << img.h << "]"
       << ",\"width\":" << img.w << ",\"height\":" << img.h << "}";
    if (do_image) {
        os << ",\"image\":{\"path\":" << jstr(saved_path) << ",\"width\":" << saved_w << ",\"height\":" << saved_h
           << ",\"scale\":" << saved_scale << "}";
    }
    if (do_ocr) {
        os << ",\"ocr\":{\"lang\":" << jstr(rq.lang) << ",\"format\":" << jstr(format)
           << ",\"duration_ms\":" << (int)std::lround(ocr.ocr_ms)
           << ",\"det_ms\":" << (int)std::lround(ocr.det_ms)
           << ",\"rec_ms\":" << (int)std::lround(ocr.rec_ms)
           << ",\"boxes\":" << ocr.raw_boxes << ",\"count\":" << ocr.blocks.size()
           << ",\"text\":" << jstr(ocr.text);
        if (format == "blocks") {
            os << ",\"blocks\":[";
            for (size_t i = 0; i < ocr.blocks.size(); ++i) {
                if (i) os << ",";
                append_block_json(os, ocr.blocks[i], origin_x, origin_y);
            }
            os << "]";
        }
        if (!ocr.find_query.empty()) {
            os << ",\"find\":{\"query\":" << jstr(ocr.find_query)
               << ",\"folded\":" << (ocr.find_folded ? "true" : "false")
               << ",\"count\":" << ocr.find_matches.size() << ",\"best\":";
            if (ocr.find_best >= 0) append_block_json(os, ocr.find_matches[(size_t)ocr.find_best], origin_x, origin_y);
            else os << "null";
            os << ",\"matches\":[";
            for (size_t i = 0; i < ocr.find_matches.size(); ++i) {
                if (i) os << ",";
                append_block_json(os, ocr.find_matches[i], origin_x, origin_y);
            }
            os << "]}";
        }
        os << "}";
    }
    os << "}\n";
    return os.str();
}

// ---------------------------------------------------------------- minimal JSON arg reader (serve mode)

struct JsonReader {
    const std::string& s;
    explicit JsonReader(const std::string& src) : s(src) {}

    size_t find_key(const std::string& key) const {
        std::string pat = "\"" + key + "\"";
        size_t pos = 0;
        while ((pos = s.find(pat, pos)) != std::string::npos) {
            size_t i = pos + pat.size();
            while (i < s.size() && ((unsigned char)s[i] <= ' ')) ++i;
            if (i < s.size() && s[i] == ':') { i++; while (i < s.size() && (unsigned char)s[i] <= ' ') ++i; return i; }
            pos += pat.size();
        }
        return std::string::npos;
    }

    static bool parse_json_string(const std::string& s, size_t& i, std::string& out) {
        if (i >= s.size() || s[i] != '"') return false;
        ++i;
        out.clear();
        while (i < s.size()) {
            char c = s[i++];
            if (c == '"') return true;
            if (c == '\\') {
                if (i >= s.size()) return false;
                char e = s[i++];
                switch (e) {
                    case '"': out.push_back('"'); break;
                    case '\\': out.push_back('\\'); break;
                    case '/': out.push_back('/'); break;
                    case 'b': out.push_back('\b'); break;
                    case 'f': out.push_back('\f'); break;
                    case 'n': out.push_back('\n'); break;
                    case 'r': out.push_back('\r'); break;
                    case 't': out.push_back('\t'); break;
                    case 'u': {
                        if (i + 4 > s.size()) return false;
                        unsigned cp = 0;
                        for (int k = 0; k < 4; ++k) {
                            char h = s[i++];
                            cp <<= 4;
                            if (h >= '0' && h <= '9') cp |= (unsigned)(h - '0');
                            else if (h >= 'a' && h <= 'f') cp |= (unsigned)(h - 'a' + 10);
                            else if (h >= 'A' && h <= 'F') cp |= (unsigned)(h - 'A' + 10);
                            else return false;
                        }
                        if (cp < 0x80) out.push_back((char)cp);
                        else if (cp < 0x800) { out.push_back((char)(0xC0 | (cp >> 6))); out.push_back((char)(0x80 | (cp & 0x3F))); }
                        else { out.push_back((char)(0xE0 | (cp >> 12))); out.push_back((char)(0x80 | ((cp >> 6) & 0x3F))); out.push_back((char)(0x80 | (cp & 0x3F))); }
                        break;
                    }
                    default: return false;
                }
            } else {
                out.push_back(c);
            }
        }
        return false;
    }

    bool get_string(const std::string& key, std::string& out) const {
        size_t i = find_key(key);
        if (i == std::string::npos) return false;
        return parse_json_string(s, i, out);
    }

    bool get_double(const std::string& key, double& out) const {
        size_t i = find_key(key);
        if (i == std::string::npos) return false;
        size_t j = i;
        while (j < s.size() && (std::isdigit((unsigned char)s[j]) || s[j] == '-' || s[j] == '+' || s[j] == '.' || s[j] == 'e' || s[j] == 'E')) ++j;
        if (j == i) return false;
        try { out = std::stod(s.substr(i, j - i)); } catch (...) { return false; }
        return true;
    }

    bool get_bool(const std::string& key, bool& out) const {
        size_t i = find_key(key);
        if (i == std::string::npos) return false;
        if (s.compare(i, 4, "true") == 0) { out = true; return true; }
        if (s.compare(i, 5, "false") == 0) { out = false; return true; }
        if (s.compare(i, 1, "1") == 0) { out = true; return true; }
        if (s.compare(i, 1, "0") == 0) { out = false; return true; }
        return false;
    }
};

static Request parse_request_json(const std::string& line, bool& ok) {
    Request rq;
    ok = false;
    std::string t = trim_ascii(line);
    if (t.size() < 2 || t.front() != '{' || t.back() != '}') return rq;
    JsonReader jr(t);
    ok = true;
    std::string sv; double dv; bool bv;
    if (jr.get_string("mode", sv)) rq.mode = sv;
    if (jr.get_string("window", sv)) rq.window = sv;
    if (jr.get_string("region", sv)) rq.region = sv;
    if (jr.get_string("lang", sv)) rq.lang = sv;
    if (jr.get_string("format", sv)) rq.format = sv;
    if (jr.get_string("find", sv)) rq.find = sv;
    if (jr.get_string("out_image", sv)) rq.out_image = sv;
    if (jr.get_string("image", sv)) rq.image_path = sv;
    if (jr.get_double("scale", dv)) rq.scale = dv;
    if (jr.get_double("det_thresh", dv)) rq.det_thresh = dv;
    if (jr.get_double("box_thresh", dv)) rq.box_thresh = dv;
    if (jr.get_double("min_conf", dv)) rq.min_conf = dv;
    if (jr.get_double("det_max_side", dv)) rq.det_max_side = (int)dv;
    if (jr.get_double("threads", dv)) rq.threads = (int)dv;
    if (jr.get_bool("gpu", bv)) rq.gpu = bv;
    if (jr.get_bool("pretty", bv)) rq.pretty = bv;
    return rq;
}

// ---------------------------------------------------------------- CLI

static void print_usage() {
    std::cout
        << "OrbitOCR " << kEngineVersion << " - Hybrid screen capture + OCR (PP-OCRv6 det + ZaloRec vi/en)\n"
        << "Usage:\n"
        << "  OrbitOCR.exe --serve                 Persistent worker: one JSON request per stdin line -> one JSON response per stdout line\n"
        << "  OrbitOCR.exe [options]               Single capture/OCR request\n\n"
        << "Options:\n"
        << "  --mode image|ocr|both   Output mode (default: both)\n"
        << "  --window <substr>       Capture one window by title/process substring (default: primary screen)\n"
        << "  --region x,y,w,h        Crop region relative to window/screen/image\n"
        << "  --scale <f>             Output image scale (default auto: <=1600px wide; OCR always uses native pixels)\n"
        << "  --image <path>          OCR an existing image file instead of capturing the screen\n"
        << "  --lang vie+eng|zh|ja    Recognizer language (default vie+eng -> ZaloRec; zh/ja -> ppocrv6_medium_rec)\n"
        << "  --format plain|blocks   OCR text format (blocks adds bbox/quad/click/conf)\n"
        << "  --find <text>           Case-insensitive text search; adds ocr.find {count,best,matches} with click point\n"
        << "  --out-image <path.png>  Where to save the image for image/both mode\n"
        << "  --gpu                   Try DirectML GPU (default CPU AVX2)\n"
        << "  --det-max-side <n>      Detector max side (default 1600)\n"
        << "  --threads <n>           CPU inference threads (default 8)\n"
        << "  --det-thresh <f>        Detector pixel threshold (default 0.25)\n"
        << "  --box-thresh <f>        Detector box threshold (default 0.50)\n"
        << "  --min-conf <f>          Drop OCR blocks below recognition confidence (default 0)\n"
        << "  --pretty                Accepted for compatibility (JSON is compact)\n";
}

int main(int, char**) {
    SetConsoleOutputCP(CP_UTF8);
    SetConsoleCP(CP_UTF8);
    HRESULT co = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    // Per-monitor v2 DPI awareness so captured pixels and gui_action coordinates match physical pixels.
    {
        HMODULE user32 = GetModuleHandleW(L"user32.dll");
        using PfnSetDpiCtx = BOOL(WINAPI*)(HANDLE);
        auto p = user32 ? reinterpret_cast<PfnSetDpiCtx>(GetProcAddress(user32, "SetProcessDpiAwarenessContext")) : nullptr;
        if (!p || !p((HANDLE)-4)) SetProcessDPIAware();
    }

    int wargc = 0;
    LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    std::vector<std::string> args;
    if (wargv) {
        for (int i = 0; i < wargc; ++i) args.push_back(wide_to_utf8(wargv[i]));
        LocalFree(wargv);
    }
    if (args.size() > 1 && (args[1] == "--version" || args[1] == "-V")) {
        std::cout << "OrbitOCR " << kEngineVersion << "\n";
        if (co == S_OK || co == S_FALSE) CoUninitialize();
        return 0;
    }
    if (args.size() > 1 && (args[1] == "--help" || args[1] == "-h" || args[1] == "/?")) {
        print_usage();
        if (co == S_OK || co == S_FALSE) CoUninitialize();
        return 0;
    }

    bool serve = false;
    for (size_t i = 1; i < args.size(); ++i) if (args[i] == "--serve") serve = true;

    if (serve) {
        std::string line;
        while (std::getline(std::cin, line)) {
            line = trim_ascii(line);
            if (line.empty()) continue;
            bool ok = false;
            Request rq = parse_request_json(line, ok);
            std::string resp;
            if (!ok) resp = "{\"ok\":false,\"error\":\"invalid JSON request\"}\n";
            else resp = process_request(rq);
            fwrite(resp.data(), 1, resp.size(), stdout);
            fflush(stdout);
        }
        if (co == S_OK || co == S_FALSE) CoUninitialize();
        return 0;
    }

    Request rq;
    std::string err;
    for (size_t i = 1; i < args.size(); ++i) {
        std::string a = args[i];
        auto next = [&]() -> std::string { return (i + 1 < args.size()) ? args[++i] : std::string(); };
        if (a == "--mode") rq.mode = next();
        else if (a == "--window" || a == "--title") rq.window = next();
        else if (a == "--region") rq.region = next();
        else if (a == "--scale") { std::string v = next(); try { rq.scale = std::stod(v); } catch (...) { rq.scale = 0; } }
        else if (a == "--image") rq.image_path = next();
        else if (a == "--lang") rq.lang = next();
        else if (a == "--format") rq.format = next();
        else if (a == "--find" || a == "--query") rq.find = next();
        else if (a == "--out-image") rq.out_image = next();
        else if (a == "--det-max-side") { std::string v = next(); try { rq.det_max_side = std::stoi(v); } catch (...) {} }
        else if (a == "--threads") { std::string v = next(); try { rq.threads = std::stoi(v); } catch (...) {} }
        else if (a == "--det-thresh") { std::string v = next(); try { rq.det_thresh = std::stod(v); } catch (...) {} }
        else if (a == "--box-thresh") { std::string v = next(); try { rq.box_thresh = std::stod(v); } catch (...) {} }
        else if (a == "--min-conf") { std::string v = next(); try { rq.min_conf = std::stod(v); } catch (...) {} }
        else if (a == "--gpu") rq.gpu = true;
        else if (a == "--cpu") rq.gpu = false;
        else if (a == "--pretty") rq.pretty = true;
        else if (a == "--serve") {}
        else { err = "unknown argument: " + a; break; }
    }
    if (!err.empty()) {
        std::cout << "{\"ok\":false,\"error\":" << jstr(err) << "}\n";
        if (co == S_OK || co == S_FALSE) CoUninitialize();
        return 2;
    }
    std::string resp = process_request(rq);
    fwrite(resp.data(), 1, resp.size(), stdout);
    fflush(stdout);
    bool ok = resp.find("\"ok\":true") != std::string::npos;
    if (co == S_OK || co == S_FALSE) CoUninitialize();
    return ok ? 0 : 1;
}
