#pragma once
/*
 * tpv_ocr_gate.hpp
 * Runtime security gate (identical posture to TieuPhamRenderCore.exe's tpv_gate.h)
 * + AES-256-GCM in-RAM encrypted model (.tpvm) loader via Windows BCrypt (zero disk plaintext).
 */

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <tlhelp32.h>
#include <bcrypt.h>
#include <intrin.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fstream>
#include <string>
#include <vector>

namespace tpv_ocr {

static constexpr uint8_t TPV_OCR_XOR_KEY = 0x5A;

// Shared HMAC key with TieuPhamRenderCore / app/core/ffmpeg_auth.py
static const volatile uint8_t TPV_OCR_MASKED_KEY[32] = {
    0x0E, 0x0A, 0x0C, 0x05, 0x09, 0x1F, 0x19, 0x0F,
    0x08, 0x1F, 0x05, 0x1B, 0x0F, 0x0E, 0x12, 0x05,
    0x11, 0x1F, 0x03, 0x05, 0x68, 0x6A, 0x68, 0x6C,
    0x05, 0x0A, 0x08, 0x15, 0x1E, 0x7B, 0x7B, 0x7B
};

// Dedicated 32-byte AES-256-GCM key for .tpvm encrypted ONNX models (XOR-masked with 0xA7)
static constexpr uint8_t TPV_MODEL_XOR_KEY = 0xA7;
static const volatile uint8_t TPV_MODEL_MASKED_KEY[32] = {
    0xF3, 0xF7, 0xF1, 0xF8, 0xEA, 0xCE, 0xD2, 0xCE,
    0x95, 0x97, 0x95, 0x91, 0xF8, 0xE6, 0xE2, 0xF4,
    0x95, 0x92, 0x91, 0xF8, 0xE0, 0xE4, 0xEA, 0xF8,
    0xEA, 0xC8, 0xC3, 0xC2, 0xCB, 0x86, 0x86, 0x86
};

static const volatile uint8_t TPV_OCR_MASKED_ENV[] = {
    0x0E, 0x0A, 0x0C, 0x05, 0x1B, 0x0F, 0x0E, 0x12,
    0x05, 0x14, 0x15, 0x14, 0x19, 0x1F
}; // "TPV_AUTH_NONCE"

static const volatile uint8_t TPV_OCR_PARENT_MAIN[] = {
    0x0E, 0x33, 0x3F, 0x2F, 0x0A, 0x32, 0x3B, 0x37,
    0x0C, 0x33, 0x3F, 0x2E, 0x29, 0x2F, 0x38, 0x74,
    0x3F, 0x22, 0x3F
}; // "TieuPhamVietsub.exe"

static const volatile uint8_t TPV_OCR_PARENT_RENDER[] = {
    0x0E, 0x33, 0x3F, 0x2F, 0x0A, 0x32, 0x3B, 0x37,
    0x08, 0x3F, 0x34, 0x3E, 0x3F, 0x28, 0x74, 0x3F,
    0x22, 0x3F
}; // "TieuPhamRender.exe"

#ifndef TPV_RELEASE_GATE
static const volatile uint8_t TPV_OCR_PARENT_PY[] = {
    0x2A, 0x23, 0x2E, 0x32, 0x35, 0x34, 0x74, 0x3F, 0x22, 0x3F
}; // "python.exe"

static const volatile uint8_t TPV_OCR_PARENT_PYW[] = {
    0x2A, 0x23, 0x2E, 0x32, 0x35, 0x34, 0x2D, 0x74, 0x3F, 0x22, 0x3F
}; // "pythonw.exe"

static const volatile uint8_t TPV_OCR_PARENT_PYTEST[] = {
    0x2A, 0x23, 0x2E, 0x3F, 0x29, 0x2E, 0x74, 0x3F, 0x22, 0x3F
}; // "pytest.exe"
#endif

static const volatile uint8_t TPV_OCR_NTDLL[] = {
    0x34, 0x2E, 0x3E, 0x36, 0x36, 0x74, 0x3E, 0x36, 0x36
}; // "ntdll.dll"

static const volatile uint8_t TPV_OCR_NTQIP[] = {
    0x14, 0x2E, 0x0B, 0x2F, 0x3F, 0x28, 0x23, 0x13,
    0x34, 0x3C, 0x35, 0x28, 0x37, 0x3B, 0x2E, 0x33,
    0x35, 0x34, 0x0A, 0x28, 0x35, 0x39, 0x3F, 0x29, 0x29
}; // "NtQueryInformationProcess"

static const volatile uint8_t TPV_OCR_NTSIT[] = {
    0x14, 0x2E, 0x09, 0x3F, 0x2E, 0x13, 0x34, 0x3C,
    0x35, 0x28, 0x37, 0x3B, 0x2E, 0x33, 0x35, 0x34,
    0x0E, 0x32, 0x28, 0x3F, 0x3B, 0x3E
}; // "NtSetInformationThread"

inline void ocr_xor_decode(const volatile uint8_t* src, size_t len, uint8_t key, char* out) {
    for (size_t i = 0; i < len; ++i) out[i] = static_cast<char>(src[i] ^ key);
    out[len] = '\0';
}

inline void ocr_gate_abort() {
    ExitProcess(1);
}

inline int ocr_ct_memcmp(const void* a, const void* b, size_t n) {
    const volatile uint8_t* pa = static_cast<const volatile uint8_t*>(a);
    const volatile uint8_t* pb = static_cast<const volatile uint8_t*>(b);
    uint8_t diff = 0;
    for (size_t i = 0; i < n; ++i) diff |= static_cast<uint8_t>(pa[i] ^ pb[i]);
    return diff;
}

inline DWORD ocr_query_parent_pid() {
    typedef struct {
        PVOID Reserved1;
        PVOID PebBaseAddress;
        PVOID Reserved2[2];
        ULONG_PTR UniqueProcessId;
        ULONG_PTR InheritedFromUniqueProcessId;
    } TPV_PBI;
    typedef LONG (NTAPI* pfnNtQIP)(HANDLE, ULONG, PVOID, ULONG, PULONG);

    char ntdll_name[16], ntqip_name[32];
    ocr_xor_decode(TPV_OCR_NTDLL, sizeof(TPV_OCR_NTDLL), TPV_OCR_XOR_KEY, ntdll_name);
    ocr_xor_decode(TPV_OCR_NTQIP, sizeof(TPV_OCR_NTQIP), TPV_OCR_XOR_KEY, ntqip_name);

    DWORD ppid = 0;
    HMODULE hNt = GetModuleHandleA(ntdll_name);
    if (hNt) {
        auto fn = reinterpret_cast<pfnNtQIP>(reinterpret_cast<void*>(GetProcAddress(hNt, ntqip_name)));
        if (fn) {
            TPV_PBI pbi{};
            ULONG ret = 0;
            if (fn(GetCurrentProcess(), 0, &pbi, sizeof(pbi), &ret) == 0) {
                ppid = static_cast<DWORD>(pbi.InheritedFromUniqueProcessId);
            }
        }
    }
    SecureZeroMemory(ntdll_name, sizeof(ntdll_name));
    SecureZeroMemory(ntqip_name, sizeof(ntqip_name));
    return ppid;
}

inline void ocr_verify_parent_image(DWORD ppid) {
    if (ppid == 0) ocr_gate_abort();
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) ocr_gate_abort();

    PROCESSENTRY32 pe{};
    pe.dwSize = sizeof(pe);
    char parent_name[MAX_PATH] = {};
    bool found = false;
    if (Process32First(snap, &pe)) {
        do {
            if (pe.th32ProcessID == ppid) {
                std::strncpy(parent_name, pe.szExeFile, MAX_PATH - 1);
                found = true;
                break;
            }
        } while (Process32Next(snap, &pe));
    }
    CloseHandle(snap);
    if (!found) ocr_gate_abort();

    char allow_main[32], allow_render[32];
    ocr_xor_decode(TPV_OCR_PARENT_MAIN, sizeof(TPV_OCR_PARENT_MAIN), TPV_OCR_XOR_KEY, allow_main);
    ocr_xor_decode(TPV_OCR_PARENT_RENDER, sizeof(TPV_OCR_PARENT_RENDER), TPV_OCR_XOR_KEY, allow_render);

    bool ok = (_stricmp(parent_name, allow_main) == 0) || (_stricmp(parent_name, allow_render) == 0);
#ifndef TPV_RELEASE_GATE
    if (!ok) {
        char p1[16], p2[16], p3[16];
        ocr_xor_decode(TPV_OCR_PARENT_PY, sizeof(TPV_OCR_PARENT_PY), TPV_OCR_XOR_KEY, p1);
        ocr_xor_decode(TPV_OCR_PARENT_PYW, sizeof(TPV_OCR_PARENT_PYW), TPV_OCR_XOR_KEY, p2);
        ocr_xor_decode(TPV_OCR_PARENT_PYTEST, sizeof(TPV_OCR_PARENT_PYTEST), TPV_OCR_XOR_KEY, p3);
        ok = (_stricmp(parent_name, p1) == 0) || (_stricmp(parent_name, p2) == 0) || (_stricmp(parent_name, p3) == 0);
        SecureZeroMemory(p1, sizeof(p1));
        SecureZeroMemory(p2, sizeof(p2));
        SecureZeroMemory(p3, sizeof(p3));
    }
#endif
    SecureZeroMemory(allow_main, sizeof(allow_main));
    SecureZeroMemory(allow_render, sizeof(allow_render));
    if (!ok) ocr_gate_abort();
}

inline bool ocr_compute_hmac_sha256(const uint8_t* key, size_t key_len, const uint8_t* data, size_t data_len, uint8_t out[32]) {
    BCRYPT_ALG_HANDLE hAlg = nullptr;
    BCRYPT_HASH_HANDLE hHash = nullptr;
    if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, nullptr, BCRYPT_ALG_HANDLE_HMAC_FLAG) != 0) {
        return false;
    }
    bool ok = false;
    if (BCryptCreateHash(hAlg, &hHash, nullptr, 0, const_cast<PUCHAR>(key), static_cast<ULONG>(key_len), 0) == 0) {
        if (BCryptHashData(hHash, const_cast<PUCHAR>(data), static_cast<ULONG>(data_len), 0) == 0 &&
            BCryptFinishHash(hHash, out, 32, 0) == 0) {
            ok = true;
        }
        BCryptDestroyHash(hHash);
    }
    BCryptCloseAlgorithmProvider(hAlg, 0);
    return ok;
}

inline void ocr_verify_nonce(DWORD ppid) {
    char env_name[32];
    ocr_xor_decode(TPV_OCR_MASKED_ENV, sizeof(TPV_OCR_MASKED_ENV), TPV_OCR_XOR_KEY, env_name);
    char nonce_buf[256] = {};
    DWORD nlen = GetEnvironmentVariableA(env_name, nonce_buf, sizeof(nonce_buf));
    SetEnvironmentVariableA(env_name, nullptr);
    SecureZeroMemory(env_name, sizeof(env_name));
    if (nlen == 0 || nlen >= sizeof(nonce_buf)) ocr_gate_abort();

    char* t1 = nonce_buf;
    char* c1 = std::strchr(t1, ':'); if (!c1) ocr_gate_abort(); *c1 = '\0';
    char* t2 = c1 + 1;
    char* c2 = std::strchr(t2, ':'); if (!c2) ocr_gate_abort(); *c2 = '\0';
    char* t3 = c2 + 1;
    char* c3 = std::strchr(t3, ':'); if (!c3) ocr_gate_abort(); *c3 = '\0';
    char* t4 = c3 + 1;

    if (!*t1 || !*t2 || !*t3 || std::strlen(t4) != 64) ocr_gate_abort();

    uint64_t ts = static_cast<uint64_t>(_strtoui64(t1, nullptr, 16));
    uint64_t now = static_cast<uint64_t>(std::time(nullptr));
    if (now + 5 < ts || (now > ts && now - ts > 30)) ocr_gate_abort();

    DWORD token_pid = static_cast<DWORD>(std::strtoul(t2, nullptr, 16));
    if (token_pid != ppid) ocr_gate_abort();

    char payload[256];
    int nPay = std::snprintf(payload, sizeof(payload), "%s:%s:%s", t1, t2, t3);
    if (nPay <= 0 || nPay >= static_cast<int>(sizeof(payload))) ocr_gate_abort();

    uint8_t secret_key[33];
    ocr_xor_decode(TPV_OCR_MASKED_KEY, sizeof(TPV_OCR_MASKED_KEY), TPV_OCR_XOR_KEY, reinterpret_cast<char*>(secret_key));
    uint8_t mac[32];
    bool ok = ocr_compute_hmac_sha256(secret_key, 32, reinterpret_cast<const uint8_t*>(payload), static_cast<size_t>(nPay), mac);
    SecureZeroMemory(secret_key, sizeof(secret_key));
    SecureZeroMemory(payload, sizeof(payload));
    if (!ok) ocr_gate_abort();

    char calc_hex[65];
    for (int k = 0; k < 32; ++k) std::snprintf(&calc_hex[k * 2], 3, "%02x", mac[k]);
    calc_hex[64] = '\0';
    if (ocr_ct_memcmp(calc_hex, t4, 64) != 0) ocr_gate_abort();
    SecureZeroMemory(nonce_buf, sizeof(nonce_buf));
}

inline void ocr_check_anti_debug() {
#if defined(_WIN64)
    uint8_t* peb = reinterpret_cast<uint8_t*>(__readgsqword(0x60));
    if (peb) {
        if (peb[2] != 0) ocr_gate_abort();
        DWORD ntGlobalFlag = *reinterpret_cast<DWORD*>(peb + 0xBC);
        if ((ntGlobalFlag & 0x70) != 0) ocr_gate_abort();
    }
#endif
    if (IsDebuggerPresent()) ocr_gate_abort();
    BOOL remote_dbg = FALSE;
    if (CheckRemoteDebuggerPresent(GetCurrentProcess(), &remote_dbg) && remote_dbg) ocr_gate_abort();

    CONTEXT ctx{};
    ctx.ContextFlags = CONTEXT_DEBUG_REGISTERS;
    if (GetThreadContext(GetCurrentThread(), &ctx)) {
        if (ctx.Dr0 || ctx.Dr1 || ctx.Dr2 || ctx.Dr3 || (ctx.Dr7 & 0xFF)) ocr_gate_abort();
    }
    // NtQueryInformationProcess: ProcessDebugPort (7), ProcessDebugObjectHandle (0x1E), ProcessDebugFlags (0x1F)
    typedef LONG (NTAPI* pfnNtQIPDbg)(HANDLE, ULONG, PVOID, ULONG, PULONG);
    char ntdll_name[16], ntqip_name[32];
    ocr_xor_decode(TPV_OCR_NTDLL, sizeof(TPV_OCR_NTDLL), TPV_OCR_XOR_KEY, ntdll_name);
    ocr_xor_decode(TPV_OCR_NTQIP, sizeof(TPV_OCR_NTQIP), TPV_OCR_XOR_KEY, ntqip_name);
    HMODULE hNt = GetModuleHandleA(ntdll_name);
    if (hNt) {
        auto fn = reinterpret_cast<pfnNtQIPDbg>(reinterpret_cast<void*>(GetProcAddress(hNt, ntqip_name)));
        if (fn) {
            ULONG_PTR debugPort = 0; ULONG ret = 0;
            if (fn(GetCurrentProcess(), 7, &debugPort, sizeof(debugPort), &ret) == 0 && debugPort != 0) ocr_gate_abort();
            HANDLE debugObj = nullptr; ret = 0;
            LONG stObj = fn(GetCurrentProcess(), 0x1E, &debugObj, sizeof(debugObj), &ret);
            if (stObj == 0 && debugObj != nullptr) ocr_gate_abort();
            ULONG debugFlags = 1; ret = 0;
            if (fn(GetCurrentProcess(), 0x1F, &debugFlags, sizeof(debugFlags), &ret) == 0 && debugFlags == 0) ocr_gate_abort();
        }
    }
    SecureZeroMemory(ntdll_name, sizeof(ntdll_name));
    SecureZeroMemory(ntqip_name, sizeof(ntqip_name));
}

inline void ocr_hide_thread_from_debugger() {
    typedef LONG (NTAPI* pfnNtSIT)(HANDLE, ULONG, PVOID, ULONG);
    char ntdll_name[16], ntsit_name[32];
    ocr_xor_decode(TPV_OCR_NTDLL, sizeof(TPV_OCR_NTDLL), TPV_OCR_XOR_KEY, ntdll_name);
    ocr_xor_decode(TPV_OCR_NTSIT, sizeof(TPV_OCR_NTSIT), TPV_OCR_XOR_KEY, ntsit_name);
    HMODULE hNt = GetModuleHandleA(ntdll_name);
    if (hNt) {
        auto fn = reinterpret_cast<pfnNtSIT>(reinterpret_cast<void*>(GetProcAddress(hNt, ntsit_name)));
        if (fn) fn(GetCurrentThread(), 0x11, nullptr, 0);
    }
    SecureZeroMemory(ntdll_name, sizeof(ntdll_name));
    SecureZeroMemory(ntsit_name, sizeof(ntsit_name));
}

// Self-integrity stamp: post-link tools/stamp_self_integrity.py writes SHA-256 of all other PE
// sections' raw bytes into the .tpvh section (and re-verifies after Authenticode signing).
extern "C" __attribute__((section(".tpvh"), used, aligned(16)))
const volatile uint8_t TPV_OCR_SELF_SHA256[32] = {
    0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,
    0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5,0xA5
};

inline void ocr_verify_self_integrity() {
    uint8_t computed[32] = {};
    bool ok = false;
    wchar_t path[MAX_PATH * 4] = {};
    DWORD plen = GetModuleFileNameW(nullptr, path, static_cast<DWORD>(sizeof(path) / sizeof(path[0])));
    if (plen > 0 && plen < static_cast<DWORD>(sizeof(path) / sizeof(path[0]))) {
        HANDLE hf = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (hf != INVALID_HANDLE_VALUE) {
            auto read_at = [&](uint64_t off, void* buf, DWORD n) -> bool {
                LARGE_INTEGER li{}; li.QuadPart = static_cast<LONGLONG>(off);
                if (!SetFilePointerEx(hf, li, nullptr, FILE_BEGIN)) return false;
                uint8_t* dst = static_cast<uint8_t*>(buf);
                DWORD total = 0;
                while (total < n) {
                    DWORD got = 0;
                    if (!ReadFile(hf, dst + total, n - total, &got, nullptr) || got == 0) return false;
                    total += got;
                }
                return true;
            };
            IMAGE_DOS_HEADER dos{};
            if (read_at(0, &dos, sizeof(dos)) && dos.e_magic == IMAGE_DOS_SIGNATURE && dos.e_lfanew > 0) {
                IMAGE_NT_HEADERS64 nt{};
                if (read_at(static_cast<uint64_t>(dos.e_lfanew), &nt, sizeof(nt)) &&
                    nt.Signature == IMAGE_NT_SIGNATURE &&
                    nt.OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR64_MAGIC) {
                    const WORD nsec = nt.FileHeader.NumberOfSections;
                    const uint64_t sec_off = static_cast<uint64_t>(dos.e_lfanew) + 4 + 20 + nt.FileHeader.SizeOfOptionalHeader;
                    BCRYPT_ALG_HANDLE hAlg = nullptr;
                    BCRYPT_HASH_HANDLE hHash = nullptr;
                    if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) == 0) {
                        if (BCryptCreateHash(hAlg, &hHash, nullptr, 0, nullptr, 0, 0) == 0) {
                            ok = true;
                            std::vector<uint8_t> buf(1 << 20);
                            for (WORD si = 0; si < nsec && ok; ++si) {
                                IMAGE_SECTION_HEADER sec{};
                                if (!read_at(sec_off + static_cast<uint64_t>(si) * sizeof(sec), &sec, sizeof(sec))) { ok = false; break; }
                                char nm[9] = {};
                                std::memcpy(nm, sec.Name, 8);
                                if (std::strcmp(nm, ".tpvh") == 0) continue;
                                uint32_t left = sec.SizeOfRawData;
                                uint64_t off = sec.PointerToRawData;
                                while (left > 0 && ok) {
                                    DWORD chunk = std::min<uint32_t>(left, static_cast<uint32_t>(buf.size()));
                                    if (!read_at(off, buf.data(), chunk)) { ok = false; break; }
                                    if (BCryptHashData(hHash, buf.data(), chunk, 0) != 0) { ok = false; break; }
                                    off += chunk; left -= chunk;
                                }
                            }
                            if (ok) ok = (BCryptFinishHash(hHash, computed, 32, 0) == 0);
                            BCryptDestroyHash(hHash);
                        }
                        BCryptCloseAlgorithmProvider(hAlg, 0);
                    }
                }
            }
            CloseHandle(hf);
        }
    }
    uint8_t diff = ok ? 0 : 1;
    for (size_t i = 0; i < 32; ++i) diff |= static_cast<uint8_t>(computed[i] ^ TPV_OCR_SELF_SHA256[i]);
#ifdef TPV_RELEASE_GATE
    if (diff != 0) ocr_gate_abort();
#else
    if (diff != 0) std::fprintf(stderr, "[WARN] self-integrity mismatch\n");
#endif
    SecureZeroMemory(computed, sizeof(computed));
}

inline void tpv_ocr_security_gate_check() {
    uint64_t t0 = __rdtsc();
    ocr_hide_thread_from_debugger();
    ocr_check_anti_debug();
    DWORD ppid = ocr_query_parent_pid();
    ocr_verify_parent_image(ppid);
    ocr_verify_nonce(ppid);
    uint64_t t1 = __rdtsc();
    if (t1 > t0 && (t1 - t0) > 150000000ULL) ocr_gate_abort();
    ocr_verify_self_integrity();
}

// Decrypt .tpvm (AES-256-GCM) directly into RAM buffer.
// Format: [0..3]="TPVM" | [4..7]=ver(1) | [8..19]=12B nonce | [20..35]=16B GCM tag | [36..]=ciphertext
inline bool load_tpvm_to_ram(const std::wstring& path, std::vector<uint8_t>& out_plain, bool& is_tpvm) {
    is_tpvm = false;
    out_plain.clear();
    HANDLE hf = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hf == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER fsz{};
    if (!GetFileSizeEx(hf, &fsz) || fsz.QuadPart < 4) {
        CloseHandle(hf);
        return false;
    }
    uint8_t hdr[36] = {};
    DWORD got = 0;
    DWORD to_read = static_cast<DWORD>(std::min<LONGLONG>(36, fsz.QuadPart));
    if (!ReadFile(hf, hdr, to_read, &got, nullptr) || got < 4) {
        CloseHandle(hf);
        return false;
    }
    if (hdr[0] != 'T' || hdr[1] != 'P' || hdr[2] != 'V' || hdr[3] != 'M') {
        CloseHandle(hf);
        return true; // plain .onnx file
    }
    is_tpvm = true;
    if (got < 36 || fsz.QuadPart <= 36) {
        CloseHandle(hf);
        return false;
    }
    uint32_t ver = *reinterpret_cast<const uint32_t*>(hdr + 4);
    if (ver != 1) {
        CloseHandle(hf);
        return false;
    }

    const size_t ct_len = static_cast<size_t>(fsz.QuadPart - 36);
    std::vector<uint8_t> ct(ct_len);
    size_t off = 0;
    while (off < ct_len) {
        DWORD chunk = static_cast<DWORD>(std::min<size_t>(16 * 1024 * 1024, ct_len - off));
        DWORD rd = 0;
        if (!ReadFile(hf, ct.data() + off, chunk, &rd, nullptr) || rd == 0) {
            CloseHandle(hf);
            return false;
        }
        off += rd;
    }
    CloseHandle(hf);

    uint8_t key[33];
    ocr_xor_decode(TPV_MODEL_MASKED_KEY, sizeof(TPV_MODEL_MASKED_KEY), TPV_MODEL_XOR_KEY, reinterpret_cast<char*>(key));

    BCRYPT_ALG_HANDLE hAlg = nullptr;
    BCRYPT_KEY_HANDLE hKey = nullptr;
    bool ok = false;
    if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_AES_ALGORITHM, nullptr, 0) == 0) {
        if (BCryptSetProperty(hAlg, BCRYPT_CHAINING_MODE,
                reinterpret_cast<PUCHAR>(const_cast<wchar_t*>(BCRYPT_CHAIN_MODE_GCM)),
                static_cast<ULONG>(sizeof(BCRYPT_CHAIN_MODE_GCM)), 0) == 0 &&
            BCryptGenerateSymmetricKey(hAlg, &hKey, nullptr, 0, key, 32, 0) == 0) {
            BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO authInfo;
            BCRYPT_INIT_AUTH_MODE_INFO(authInfo);
            authInfo.pbNonce = hdr + 8;
            authInfo.cbNonce = 12;
            authInfo.pbAuthData = hdr;
            authInfo.cbAuthData = 8; // AAD = "TPVM" + version
            authInfo.pbTag = hdr + 20;
            authInfo.cbTag = 16;

            out_plain.resize(ct_len);
            ULONG plain_len = 0;
            NTSTATUS st = BCryptDecrypt(
                hKey, ct.data(), static_cast<ULONG>(ct_len), &authInfo,
                nullptr, 0, out_plain.data(), static_cast<ULONG>(ct_len), &plain_len, 0);
            if (st == 0) {
                out_plain.resize(plain_len);
                ok = true;
            } else {
                SecureZeroMemory(out_plain.data(), out_plain.size());
                out_plain.clear();
            }
            BCryptDestroyKey(hKey);
        }
        BCryptCloseAlgorithmProvider(hAlg, 0);
    }
    SecureZeroMemory(key, sizeof(key));
    return ok;
}

} // namespace tpv_ocr
