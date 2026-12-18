#pragma once
/*
 * tpv_ocr_ort.hpp
 * Zero-Link-Dependency ONNX Runtime C API loader (DirectML GPU -> CUDA -> CPU AVX2)
 * for PP-OCRv5_mobile_det.onnx and SubNetV1 (dual-head 3-class + 128-d Re-ID).
 */

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <dxgi.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "ort_include/onnxruntime_c_api.h"
#include "tpv_db_postproc.hpp"
#include "tpv_ocr_gate.hpp"
#include "tpv_parallel.hpp"

namespace tpv_ocr {

using PfnOrtGetApiBase = const OrtApiBase* (ORT_API_CALL*)(void);
using PfnOrtAppendDml  = OrtStatus* (ORT_API_CALL*)(OrtSessionOptions* options, int device_id);
using PfnOrtAppendCuda = OrtStatus* (ORT_API_CALL*)(OrtSessionOptions* options, int device_id);

inline std::wstring utf8_to_wide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring w(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), w.data(), n);
    return w;
}

inline int select_best_dml_device_id() {
    IDXGIFactory1* factory = nullptr;
    if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory))) || !factory) {
        return 0;
    }
    int best_idx = 0;
    uint64_t best_score = 0;
    IDXGIAdapter1* adapter = nullptr;
    for (UINT i = 0; factory->EnumAdapters1(i, &adapter) != DXGI_ERROR_NOT_FOUND; ++i) {
        DXGI_ADAPTER_DESC1 desc{};
        if (SUCCEEDED(adapter->GetDesc1(&desc))) {
            if ((desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) == 0) {
                uint64_t score = static_cast<uint64_t>(desc.DedicatedVideoMemory);
                // Prefer discrete NVIDIA (0x10DE) or AMD (0x1002) over integrated Intel (0x8086)
                if (desc.VendorId == 0x10DE || desc.VendorId == 0x1002) score += (1ULL << 40);
                if (score > best_score) {
                    best_score = score;
                    best_idx = static_cast<int>(i);
                }
            }
        }
        adapter->Release();
    }
    factory->Release();
    return best_idx;
}

inline uint64_t get_dml_adapter_vram_mb(int device_id) {
    if (device_id < 0) device_id = select_best_dml_device_id();
    IDXGIFactory1* factory = nullptr;
    if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory))) || !factory) {
        return 0;
    }
    uint64_t vram_mb = 0;
    IDXGIAdapter1* adapter = nullptr;
    if (SUCCEEDED(factory->EnumAdapters1(static_cast<UINT>(device_id), &adapter)) && adapter) {
        DXGI_ADAPTER_DESC1 desc{};
        if (SUCCEEDED(adapter->GetDesc1(&desc))) {
            vram_mb = static_cast<uint64_t>(desc.DedicatedVideoMemory) / (1024ULL * 1024ULL);
        }
        adapter->Release();
    }
    factory->Release();
    return vram_mb;
}

class OrtRuntime {
public:
    ~OrtRuntime() { shutdown(); }

    bool init(const std::wstring& explicit_dll = L"") {
        if (api_) return true;
        std::wstring dll = explicit_dll.empty() ? find_ort_dll() : explicit_dll;
        if (dll.empty()) {
            std::cerr << "[ORT] onnxruntime.dll not found!\n";
            return false;
        }
        h_ort_ = LoadLibraryExW(dll.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        if (!h_ort_) h_ort_ = LoadLibraryW(dll.c_str());
        if (!h_ort_) {
            std::cerr << "[ORT] Failed to LoadLibrary onnxruntime.dll\n";
            return false;
        }
        auto pGetBase = reinterpret_cast<PfnOrtGetApiBase>(GetProcAddress(h_ort_, "OrtGetApiBase"));
        if (!pGetBase) return false;
        const OrtApiBase* base = pGetBase();
        api_ = base ? base->GetApi(17) : nullptr;
        if (!api_) return false;

        OrtStatus* st = api_->CreateEnv(ORT_LOGGING_LEVEL_ERROR, "tpv_ocr_studio", &env_);
        if (st) {
            api_->ReleaseStatus(st);
            return false;
        }
        st = api_->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &mem_info_);
        if (st) {
            api_->ReleaseStatus(st);
            return false;
        }
        return true;
    }

    OrtSession* create_session(const std::wstring& model_path, bool use_gpu, int device_id, int threads, std::string& backend_out) {
        backend_out = "CPU";
        if (!api_ || !env_) return nullptr;
        OrtSessionOptions* so = nullptr;
        OrtStatus* st = api_->CreateSessionOptions(&so);
        if (st || !so) {
            if (st) api_->ReleaseStatus(st);
            return nullptr;
        }
        api_->SetSessionGraphOptimizationLevel(so, ORT_ENABLE_ALL);
        // Keep GPU intra-op threads balanced (3-4) and single inter-op thread without disabling spin.
        api_->SetIntraOpNumThreads(so, use_gpu ? std::clamp(threads, 1, 4) : std::clamp(threads, 1, 8));
        api_->SetInterOpNumThreads(so, 1);

        if (use_gpu) {
            bool attached = false;
            wchar_t pref_cuda_buf[16] = {};
            bool prefer_cuda = (GetEnvironmentVariableW(L"TPV_PREFER_CUDA", pref_cuda_buf, 16) > 0 && pref_cuda_buf[0] == L'1');

            auto try_cuda = [&]() {
                if (attached) return;
                // Official ORT C API v17+ CUDA V2 (works across ORT 1.18/1.21/1.23, CUDA 11.8 & 12.x, GTX 9xx -> RTX 50xx)
                if (api_->CreateCUDAProviderOptions && api_->SessionOptionsAppendExecutionProvider_CUDA_V2 && api_->ReleaseCUDAProviderOptions) {
                    OrtCUDAProviderOptionsV2* cuda_opts = nullptr;
                    OrtStatus* cst = api_->CreateCUDAProviderOptions(&cuda_opts);
                    if (!cst && cuda_opts) {
                        if (api_->UpdateCUDAProviderOptions) {
                            const char* keys[] = {"device_id", "cudnn_conv_algo_search", "arena_extend_strategy"};
                            const char* vals[] = {"0", "HEURISTIC", "kSameAsRequested"};
                            OrtStatus* ust = api_->UpdateCUDAProviderOptions(cuda_opts, keys, vals, 3);
                            if (ust) api_->ReleaseStatus(ust);
                        }
                        OrtStatus* ast = api_->SessionOptionsAppendExecutionProvider_CUDA_V2(so, cuda_opts);
                        api_->ReleaseCUDAProviderOptions(cuda_opts);
                        if (!ast) {
                            backend_out = "CUDA-GPU(NVIDIA)";
                            attached = true;
                            return;
                        } else {
                            std::cerr << "[ORT] CUDA_V2 EP init note: " << api_->GetErrorMessage(ast) << "\n";
                            api_->ReleaseStatus(ast);
                        }
                    } else if (cst) {
                        std::cerr << "[ORT] CreateCUDAProviderOptions failed: " << api_->GetErrorMessage(cst) << "\n";
                        api_->ReleaseStatus(cst);
                    }
                }
                // Fallback legacy symbol (uppercase CUDA)
                auto pCuda = reinterpret_cast<PfnOrtAppendCuda>(GetProcAddress(h_ort_, "OrtSessionOptionsAppendExecutionProvider_CUDA"));
                if (pCuda) {
                    OrtStatus* cst = pCuda(so, 0);
                    if (!cst) {
                        backend_out = "CUDA-GPU(NVIDIA)";
                        attached = true;
                    } else {
                        std::cerr << "[ORT] CUDA EP init note: " << api_->GetErrorMessage(cst) << "\n";
                        api_->ReleaseStatus(cst);
                    }
                }
            };

            auto try_dml = [&]() {
                if (attached) return;
                auto pDml = reinterpret_cast<PfnOrtAppendDml>(GetProcAddress(h_ort_, "OrtSessionOptionsAppendExecutionProvider_DML"));
                if (pDml) {
                    api_->DisableMemPattern(so);
                    api_->SetSessionExecutionMode(so, ORT_SEQUENTIAL);
                    int dev = (device_id < 0) ? select_best_dml_device_id() : device_id;
                    OrtStatus* dst = pDml(so, dev);
                    if (!dst) {
                        backend_out = "DirectML-GPU(d" + std::to_string(dev) + ")";
                        attached = true;
                    } else {
                        api_->ReleaseStatus(dst);
                    }
                }
            };

            if (prefer_cuda) {
                try_cuda();
                try_dml();
            } else {
                try_dml();
                try_cuda();
            }
        }

        OrtSession* sess = nullptr;
        std::vector<uint8_t> model_ram;
        bool is_tpvm = false;
        if (!load_tpvm_to_ram(model_path, model_ram, is_tpvm)) {
            api_->ReleaseSessionOptions(so);
            std::cerr << "[ORT] Failed to load/decrypt model: encrypted integrity check failed\n";
            return nullptr;
        }
#ifdef TPV_RELEASE_GATE
        if (!is_tpvm) {
            api_->ReleaseSessionOptions(so);
            std::cerr << "[ORT] Plain ONNX models are disabled in release build\n";
            return nullptr;
        }
#endif
        {
            std::lock_guard<std::mutex> lk(session_mtx_);
            if (is_tpvm) {
                st = api_->CreateSessionFromArray(env_, model_ram.data(), model_ram.size(), so, &sess);
                SecureZeroMemory(model_ram.data(), model_ram.size());
                model_ram.clear();
                model_ram.shrink_to_fit();
            } else {
                st = api_->CreateSession(env_, model_path.c_str(), so, &sess);
            }
        }
        api_->ReleaseSessionOptions(so);
        if (st || !sess) {
            if (st) {
                std::cerr << "[ORT] CreateSession (" << backend_out << ") failed: " << api_->GetErrorMessage(st) << "\n";
                api_->ReleaseStatus(st);
            }
            // Safe automatic fallback to CPU if an older GTX/iGPU driver fails DirectML/CUDA session init
            if (use_gpu && backend_out != "CPU") {
                std::cerr << "[ORT] Falling back to CPU execution provider...\n";
                return create_session(model_path, false, 0, threads, backend_out);
            }
            return nullptr;
        }
        return sess;
    }

    const OrtApi* api() const { return api_; }
    OrtMemoryInfo* mem_info() const { return mem_info_; }
    std::mutex& session_mutex() { return session_mtx_; }

    void release_session(OrtSession*& sess) {
        if (api_ && sess) {
            std::lock_guard<std::mutex> lk(session_mtx_);
            api_->ReleaseSession(sess);
            sess = nullptr;
        }
    }

    void shutdown() {
        if (api_ && mem_info_) { api_->ReleaseMemoryInfo(mem_info_); mem_info_ = nullptr; }
        if (api_ && env_) { api_->ReleaseEnv(env_); env_ = nullptr; }
        api_ = nullptr;
        if (h_ort_) { FreeLibrary(h_ort_); h_ort_ = nullptr; }
    }

private:
    static std::wstring find_ort_dll() {
        wchar_t env_dll[MAX_PATH] = {};
        if (GetEnvironmentVariableW(L"TPV_ORT_DLL", env_dll, MAX_PATH) > 0 && std::filesystem::is_regular_file(env_dll)) {
            return env_dll;
        }
        wchar_t exe_buf[MAX_PATH] = {};
        GetModuleFileNameW(nullptr, exe_buf, MAX_PATH);
        std::filesystem::path exe_dir = std::filesystem::path(exe_buf).parent_path();
        std::vector<std::filesystem::path> candidates = {
            exe_dir / L"onnxruntime.dll",
            exe_dir / L"bin" / L"onnxruntime.dll",
            exe_dir.parent_path() / L"bin" / L"onnxruntime.dll",
        };
        for (const auto& p : candidates) {
            if (std::filesystem::is_regular_file(p)) return p.wstring();
        }
        wchar_t found[MAX_PATH] = {};
        if (SearchPathW(nullptr, L"onnxruntime.dll", nullptr, MAX_PATH, found, nullptr) > 0) {
            return found;
        }
        return L"";
    }

    HMODULE h_ort_ = nullptr;
    const OrtApi* api_ = nullptr;
    OrtEnv* env_ = nullptr;
    OrtMemoryInfo* mem_info_ = nullptr;
    std::mutex session_mtx_;
};

class PPOCRDetRunner {
public:
    ~PPOCRDetRunner() { release(); }

    bool load(OrtRuntime& rt, const std::string& model_path, bool use_gpu, int device_id = 0, int threads = 4) {
        rt_ = &rt;
        sess_ = rt.create_session(utf8_to_wide(model_path), use_gpu, device_id, threads, backend_);
        if (!sess_) return false;

        OrtAllocator* alloc = nullptr;
        if (OrtStatus* st = rt.api()->GetAllocatorWithDefaultOptions(&alloc); st) {
            rt.api()->ReleaseStatus(st);
            return false;
        }
        char* in_name = nullptr;
        char* out_name = nullptr;
        rt.api()->SessionGetInputName(sess_, 0, alloc, &in_name);
        rt.api()->SessionGetOutputName(sess_, 0, alloc, &out_name);
        if (in_name) { input_name_ = in_name; alloc->Free(alloc, in_name); }
        if (out_name) { output_name_ = out_name; alloc->Free(alloc, out_name); }
        return !input_name_.empty() && !output_name_.empty();
    }

    const std::string& backend() const { return backend_; }

    std::vector<DetBox> detect(const RgbImage& roi_img, int max_side = 736, float thresh = 0.30f, float box_thresh = 0.60f) {
        std::vector<const RgbImage*> single = {&roi_img};
        auto res = detect_batch(single, max_side, thresh, box_thresh);
        return res.empty() ? std::vector<DetBox>{} : std::move(res[0]);
    }

    // True batched GPU/CPU detection: processes N same-sized ROI frames in ONE DirectML dispatch
    std::vector<std::vector<DetBox>> detect_batch(
        const std::vector<const RgbImage*>& batch_imgs,
        int max_side = 736,
        float thresh = 0.30f,
        float box_thresh = 0.60f,
        std::mutex* run_mtx = nullptr,
        bool use_pool = true
    ) {
        std::vector<std::vector<DetBox>> all_out(batch_imgs.size());
        if (!sess_ || !rt_ || batch_imgs.empty() || !batch_imgs[0] || batch_imgs[0]->empty()) return all_out;

        const int orig_w = batch_imgs[0]->w;
        const int orig_h = batch_imgs[0]->h;
        float ratio = 1.0f;
        int longest = std::max(orig_w, orig_h);
        if (longest > max_side) ratio = static_cast<float>(max_side) / longest;
        int rh = std::max(32, static_cast<int>(std::round(orig_h * ratio / 32.0f)) * 32);
        // Prevent thin ROIs (e.g. 1844x108 at max_side=736) from collapsing to 32px height and losing short subtitles
        if (orig_h >= 64 && rh < 64) rh = 64;
        int rw = std::max(32, static_cast<int>(std::round(orig_w * ratio / 32.0f)) * 32);

        const int64_t B = static_cast<int64_t>(batch_imgs.size());
        // Bucket batch dim to {1, 4, 8, 16} so DirectML compiles at most 4 shapes instead of 16 (prevents progressive RAM/VRAM bloat).
        const int64_t B_pad = (B <= 1) ? 1 : (B <= 4 ? 4 : (B <= 8 ? 8 : (B <= 16 ? 16 : B)));
        const size_t plane = static_cast<size_t>(rw) * rh;
        const size_t img_stride = 3 * plane;
        const size_t need_floats = static_cast<size_t>(B_pad) * img_stride;
        thread_local std::vector<float> tl_in_buf;
        std::vector<float>& in_buf = run_mtx ? tl_in_buf : input_buf_;
        if (in_buf.size() < need_floats) in_buf.resize(need_floats);

        // Precomputed 256-entry LUT (zero per-pixel float div/sub/mul, works on ALL GPUs & CPUs!)
        static const struct NormLut {
            float r[256], g[256], b[256];
            NormLut() {
                constexpr float mean[3] = {0.485f, 0.456f, 0.406f};
                constexpr float inv_std[3] = {1.0f / 0.229f, 1.0f / 0.224f, 1.0f / 0.225f};
                for (int v = 0; v < 256; ++v) {
                    float f = static_cast<float>(v) * (1.0f / 255.0f);
                    r[v] = (f - mean[0]) * inv_std[0];
                    g[v] = (f - mean[1]) * inv_std[1];
                    b[v] = (f - mean[2]) * inv_std[2];
                }
            }
        } kLut;

        // Fused parallel resize + LUT normalization directly into CHW float buffer (OUTSIDE run_mtx!).
        auto prep_one = [&](int idx) {
            const int64_t b = idx;
            const RgbImage& src = *batch_imgs[b];
            float* dst0 = in_buf.data() + b * img_stride;
            float* dst1 = dst0 + plane;
            float* dst2 = dst1 + plane;
            if (rw == src.w && rh == src.h) {
                const uint8_t* p = src.data.data();
                for (size_t i = 0; i < plane; ++i, p += 3) {
                    dst0[i] = kLut.r[p[0]];
                    dst1[i] = kLut.g[p[1]];
                    dst2[i] = kLut.b[p[2]];
                }
                return;
            }
            const float sx = static_cast<float>(src.w) / rw;
            const float sy = static_cast<float>(src.h) / rh;
            thread_local std::vector<int> tx0, tx1;
            thread_local std::vector<float> twx;
            if (static_cast<int>(tx0.size()) != rw) {
                tx0.resize(rw);
                tx1.resize(rw);
                twx.resize(rw);
            }
            for (int x = 0; x < rw; ++x) {
                float fx = (x + 0.5f) * sx - 0.5f;
                int x0 = std::clamp(static_cast<int>(std::floor(fx)), 0, src.w - 1);
                tx0[x] = x0 * 3;
                tx1[x] = std::min(x0 + 1, src.w - 1) * 3;
                twx[x] = std::clamp(fx - x0, 0.0f, 1.0f);
            }
            for (int y = 0; y < rh; ++y) {
                float fy = (y + 0.5f) * sy - 0.5f;
                int y0 = std::clamp(static_cast<int>(std::floor(fy)), 0, src.h - 1);
                int y1 = std::min(y0 + 1, src.h - 1);
                float wy = std::clamp(fy - y0, 0.0f, 1.0f);
                const uint8_t* r0 = src.row(y0);
                const uint8_t* r1 = src.row(y1);
                const size_t row_off = static_cast<size_t>(y) * rw;
                float* o0 = dst0 + row_off;
                float* o1 = dst1 + row_off;
                float* o2 = dst2 + row_off;
                for (int x = 0; x < rw; ++x) {
                    const int ix0 = tx0[x];
                    const int ix1 = tx1[x];
                    const float wx = twx[x];
                    auto interp_u8 = [&](int c) -> uint8_t {
                        float v0 = r0[ix0 + c] + (r0[ix1 + c] - r0[ix0 + c]) * wx;
                        float v1 = r1[ix0 + c] + (r1[ix1 + c] - r1[ix0 + c]) * wx;
                        return static_cast<uint8_t>(std::clamp(v0 + (v1 - v0) * wy + 0.5f, 0.0f, 255.0f));
                    };
                    o0[x] = kLut.r[interp_u8(0)];
                    o1[x] = kLut.g[interp_u8(1)];
                    o2[x] = kLut.b[interp_u8(2)];
                }
            }
        };
        if (B > 1 && use_pool) TinyPool::get().parallel_for(static_cast<int>(B), prep_one);
        else {
            for (int b = 0; b < static_cast<int>(B); ++b) prep_one(b);
        }
        if (B_pad > B) {
            std::fill_n(in_buf.data() + static_cast<size_t>(B) * img_stride, static_cast<size_t>(B_pad - B) * img_stride, 0.0f);
        }

        int oh = rh;
        int ow = rw;
        size_t out_stride = static_cast<size_t>(oh) * ow;
        thread_local std::vector<float> tl_prob_copy;
        OrtValue* out_tensor = nullptr;
        float* out_ptr = nullptr;
        {
            std::unique_lock<std::mutex> lk;
            if (run_mtx) lk = std::unique_lock<std::mutex>(*run_mtx);

            int64_t dims[4] = {B_pad, 3, rh, rw};
            OrtValue* in_tensor = nullptr;
            OrtStatus* st = rt_->api()->CreateTensorWithDataAsOrtValue(
                rt_->mem_info(), in_buf.data(), need_floats * sizeof(float), dims, 4,
                ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_tensor);
            if (st || !in_tensor) {
                if (st) rt_->api()->ReleaseStatus(st);
                return all_out;
            }

            const char* in_names[1] = {input_name_.c_str()};
            const char* out_names[1] = {output_name_.c_str()};
            st = rt_->api()->Run(sess_, nullptr, in_names, &in_tensor, 1, out_names, 1, &out_tensor);
            rt_->api()->ReleaseValue(in_tensor);
            if (st || !out_tensor) {
                if (st) rt_->api()->ReleaseStatus(st);
                return all_out;
            }

            rt_->api()->GetTensorMutableData(out_tensor, reinterpret_cast<void**>(&out_ptr));
            OrtTensorTypeAndShapeInfo* info = nullptr;
            rt_->api()->GetTensorTypeAndShape(out_tensor, &info);
            size_t ndims = 0;
            rt_->api()->GetDimensionsCount(info, &ndims);
            std::vector<int64_t> odims(ndims, 1);
            rt_->api()->GetDimensions(info, odims.data(), ndims);
            rt_->api()->ReleaseTensorTypeAndShapeInfo(info);

            oh = (ndims >= 4) ? static_cast<int>(odims[2]) : rh;
            ow = (ndims >= 4) ? static_cast<int>(odims[3]) : rw;
            out_stride = static_cast<size_t>(oh) * ow;

            if (run_mtx) {
                const size_t total_prob = static_cast<size_t>(B) * out_stride;
                if (tl_prob_copy.size() < total_prob) tl_prob_copy.resize(total_prob);
                std::memcpy(tl_prob_copy.data(), out_ptr, total_prob * sizeof(float));
                rt_->api()->ReleaseValue(out_tensor);
                out_tensor = nullptr;
                out_ptr = tl_prob_copy.data();
            }
        }
        // CPU DBNet connected-components & polygon extraction runs OUTSIDE run_mtx!
        for (int64_t b = 0; b < B; ++b) {
            all_out[b] = extract_db_boxes(out_ptr + b * out_stride, ow, oh, orig_w, orig_h, thresh, box_thresh);
        }
        if (out_tensor) rt_->api()->ReleaseValue(out_tensor);
        return all_out;
    }

    void release() {
        if (rt_ && sess_) {
            rt_->release_session(sess_);
        }
        std::vector<float>().swap(input_buf_);
    }

private:
    OrtRuntime* rt_ = nullptr;
    OrtSession* sess_ = nullptr;
    std::string input_name_;
    std::string output_name_;
    std::string backend_;
    std::vector<float> input_buf_;
};

class SubNetRunner {
public:
    ~SubNetRunner() { release(); }

    bool load(OrtRuntime& rt, const std::string& model_path, bool use_gpu, int device_id = 0, int threads = 4) {
        if (model_path.empty() || !std::filesystem::exists(model_path)) return false;
        rt_ = &rt;
        sess_ = rt.create_session(utf8_to_wide(model_path), use_gpu, device_id, threads, backend_);
        if (!sess_) return false;
        // Auto-detect meta input dimension (8 for V1-V4, 10 for V5: +norm_cx_dist, +contrast_norm)
        meta_dim_ = 8;
        OrtTypeInfo* tinfo = nullptr;
        if (rt_->api()->SessionGetInputTypeInfo(sess_, 1, &tinfo) == nullptr && tinfo) {
            const OrtTensorTypeAndShapeInfo* sinfo = nullptr;
            if (rt_->api()->CastTypeInfoToTensorInfo(tinfo, &sinfo) == nullptr && sinfo) {
                size_t nd = 0;
                rt_->api()->GetDimensionsCount(sinfo, &nd);
                if (nd == 2) {
                    int64_t dims[2] = {0, 8};
                    rt_->api()->GetDimensions(sinfo, dims, 2);
                    if (dims[1] == 8 || dims[1] == 10) meta_dim_ = static_cast<int>(dims[1]);
                }
            }
            rt_->api()->ReleaseTypeInfo(tinfo);
        }
        return true;
    }

    bool ready() const { return sess_ != nullptr; }
    int meta_dim() const { return meta_dim_; }
    const std::string& backend() const { return backend_; }

    // Batch inference: patches -> updates boxes[i].prob_sub/prob_scene/prob_wm/pred_class/emb
    void classify_batch(const std::vector<SubNetPatch>& patches, std::vector<DetBox>& boxes, std::mutex* run_mtx = nullptr) {
        if (!sess_ || !rt_ || patches.empty() || patches.size() != boxes.size()) return;
        const size_t total = patches.size();
        const size_t vis_per = static_cast<size_t>(6) * SubNetPatch::kH * SubNetPatch::kW;
        const size_t md = static_cast<size_t>(meta_dim_);
        thread_local std::vector<float> tl_vis_buf, tl_meta_buf;
        std::vector<float>& vbuf = run_mtx ? tl_vis_buf : vis_buf_;
        std::vector<float>& mbuf = run_mtx ? tl_meta_buf : meta_buf_;

        for (size_t base = 0; base < total; base += 8) {
            const int64_t B = static_cast<int64_t>(std::min<size_t>(8, total - base));
            // Bucket SubNet batch to {1, 2, 4, 8} so DirectML caches at most 4 shapes.
            const int64_t B_pad = (B <= 1) ? 1 : (B <= 2 ? 2 : (B <= 4 ? 4 : 8));
            const size_t need_vis = static_cast<size_t>(B_pad) * vis_per;
            const size_t need_meta = static_cast<size_t>(B_pad) * md;
            if (vbuf.size() < need_vis) vbuf.resize(need_vis);
            if (mbuf.size() < need_meta) mbuf.resize(need_meta);

            for (int64_t i = 0; i < B; ++i) {
                std::memcpy(vbuf.data() + i * vis_per, patches[base + i].tensor_6ch.data(), vis_per * sizeof(float));
                std::memcpy(mbuf.data() + i * md, patches[base + i].meta.data(), md * sizeof(float));
            }
            if (B_pad > B) {
                std::fill_n(vbuf.data() + static_cast<size_t>(B) * vis_per, static_cast<size_t>(B_pad - B) * vis_per, 0.0f);
                std::fill_n(mbuf.data() + static_cast<size_t>(B) * md, static_cast<size_t>(B_pad - B) * md, 0.0f);
            }

            OrtValue* out_vals[2] = {nullptr, nullptr};
            {
                std::unique_lock<std::mutex> lk;
                if (run_mtx) lk = std::unique_lock<std::mutex>(*run_mtx);

                int64_t vdims[4] = {B_pad, 6, SubNetPatch::kH, SubNetPatch::kW};
                int64_t mdims[2] = {B_pad, static_cast<int64_t>(md)};
                OrtValue* in_vals[2] = {nullptr, nullptr};
                rt_->api()->CreateTensorWithDataAsOrtValue(rt_->mem_info(), vbuf.data(), need_vis * sizeof(float), vdims, 4, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_vals[0]);
                rt_->api()->CreateTensorWithDataAsOrtValue(rt_->mem_info(), mbuf.data(), need_meta * sizeof(float), mdims, 2, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_vals[1]);

                const char* in_names[2] = {"visual", "meta"};
                const char* out_names[2] = {"logits", "emb"};
                OrtStatus* st = rt_->api()->Run(sess_, nullptr, in_names, in_vals, 2, out_names, 2, out_vals);
                rt_->api()->ReleaseValue(in_vals[0]);
                rt_->api()->ReleaseValue(in_vals[1]);
                if (st) {
                    rt_->api()->ReleaseStatus(st);
                    return;
                }

                float* logits = nullptr;
                float* emb = nullptr;
                rt_->api()->GetTensorMutableData(out_vals[0], reinterpret_cast<void**>(&logits));
                rt_->api()->GetTensorMutableData(out_vals[1], reinterpret_cast<void**>(&emb));

                for (int64_t i = 0; i < B; ++i) {
                    float l0 = logits[i * 3 + 0];
                    float l1 = logits[i * 3 + 1];
                    float l2 = logits[i * 3 + 2];
                    float mx = std::max({l0, l1, l2});
                    float e0 = std::exp(l0 - mx), e1 = std::exp(l1 - mx), e2 = std::exp(l2 - mx);
                    float inv = 1.0f / (e0 + e1 + e2);
                    DetBox& dst = boxes[base + i];
                    dst.prob_sub = e0 * inv;
                    dst.prob_scene = e1 * inv;
                    dst.prob_wm = e2 * inv;
                    dst.pred_class = (dst.prob_sub >= dst.prob_scene && dst.prob_sub >= dst.prob_wm) ? 0
                                        : (dst.prob_scene >= dst.prob_wm ? 1 : 2);
                    std::memcpy(dst.emb.data(), emb + i * 128, 128 * sizeof(float));
                    dst.has_emb = true;
                }
                rt_->api()->ReleaseValue(out_vals[0]);
                rt_->api()->ReleaseValue(out_vals[1]);
            }
        }
    }

    void release() {
        if (rt_ && sess_) {
            rt_->release_session(sess_);
        }
        std::vector<float>().swap(vis_buf_);
        std::vector<float>().swap(meta_buf_);
    }

private:
    OrtRuntime* rt_ = nullptr;
    OrtSession* sess_ = nullptr;
    int meta_dim_ = 8;
    std::string backend_;
    std::vector<float> vis_buf_;
    std::vector<float> meta_buf_;
};

// Stage-2 Episode-Context TrackNet Runner (< 25 KB ONNX MLP, runs on CPU in < 0.05 ms/episode)
class TrackNetRunner {
public:
    ~TrackNetRunner() { release(); }

    bool load(OrtRuntime& rt, const std::string& model_path) {
        if (model_path.empty() || !std::filesystem::exists(utf8_to_wide(model_path))) return false;
        rt_ = &rt;
        sess_ = rt.create_session(utf8_to_wide(model_path), false, 0, 2, backend_);
        return sess_ != nullptr;
    }

    bool ready() const { return sess_ != nullptr; }
    const std::string& backend() const { return backend_; }

    std::vector<float> score_batch(const std::vector<std::array<float, 14>>& feats) {
        std::vector<float> out(feats.size(), 1.0f);
        if (!sess_ || !rt_ || feats.empty()) return out;
        const int64_t B = static_cast<int64_t>(feats.size());
        std::vector<float> buf(static_cast<size_t>(B) * 14);
        for (int64_t i = 0; i < B; ++i) {
            std::memcpy(buf.data() + i * 14, feats[i].data(), 14 * sizeof(float));
        }
        int64_t dims[2] = {B, 14};
        OrtValue* in_val = nullptr;
        OrtStatus* st = rt_->api()->CreateTensorWithDataAsOrtValue(
            rt_->mem_info(), buf.data(), buf.size() * sizeof(float), dims, 2,
            ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_val);
        if (st || !in_val) {
            if (st) rt_->api()->ReleaseStatus(st);
            return out;
        }
        const char* in_names[1] = {"track_feat"};
        const char* out_names[1] = {"prob"};
        OrtValue* out_val = nullptr;
        st = rt_->api()->Run(sess_, nullptr, in_names, &in_val, 1, out_names, 1, &out_val);
        rt_->api()->ReleaseValue(in_val);
        if (st || !out_val) {
            if (st) rt_->api()->ReleaseStatus(st);
            return out;
        }
        float* ptr = nullptr;
        rt_->api()->GetTensorMutableData(out_val, reinterpret_cast<void**>(&ptr));
        for (int64_t i = 0; i < B; ++i) out[i] = ptr[i];
        rt_->api()->ReleaseValue(out_val);
        return out;
    }

    void release() {
        if (rt_ && rt_->api() && sess_) {
            rt_->api()->ReleaseSession(sess_);
            sess_ = nullptr;
        }
    }

private:
    OrtRuntime* rt_ = nullptr;
    OrtSession* sess_ = nullptr;
    std::string backend_;
};

// Stage-4 Native C++ Non-Autoregressive Chinese Visual-OCR Spelling Corrector (~14 MB INT8 ONNX)
// Runs in 1 parallel forward pass per batch on CPU AVX2 (< 0.2s per episode, ~3-5s for 10,000 lines!)
class ZhOcrCscRunner {
public:
    ~ZhOcrCscRunner() { release(); }

    bool load(OrtRuntime& rt, const std::string& onnx_path, const std::string& vocab_path) {
        if (onnx_path.empty() || vocab_path.empty()) return false;
        if (!std::filesystem::exists(utf8_to_wide(onnx_path)) || !std::filesystem::exists(utf8_to_wide(vocab_path))) return false;
        std::ifstream vf(std::filesystem::path(utf8_to_wide(vocab_path)), std::ios::binary);
        if (!vf) return false;
        id_to_tok_.clear();
        tok_to_id_.clear();
        std::string line;
        int64_t idx = 0;
        while (std::getline(vf, line)) {
            if (!line.empty() && line.back() == '\r') line.pop_back();
            id_to_tok_.push_back(line);
            tok_to_id_[line] = idx++;
        }
        if (id_to_tok_.size() < 1000) return false;
        rt_ = &rt;
        // Run INT8 quantized CSC on CPU AVX2 (8 threads): zero GPU VRAM overhead & ultra-fast on all PCs!
        sess_ = rt.create_session(utf8_to_wide(onnx_path), false, 0, 8, backend_);
        return sess_ != nullptr;
    }

    bool ready() const { return sess_ != nullptr; }
    const std::string& backend() const { return backend_; }

    static bool is_single_cjk(const std::string& s) {
        if (s.size() != 3) return false;
        uint32_t cp = ((static_cast<uint8_t>(s[0]) & 0x0F) << 12)
                    | ((static_cast<uint8_t>(s[1]) & 0x3F) << 6)
                    | (static_cast<uint8_t>(s[2]) & 0x3F);
        return (cp >= 0x4E00 && cp <= 0x9FFF) || (cp >= 0x3400 && cp <= 0x4DBF);
    }

    static std::vector<std::string> split_utf8(const std::string& s) {
        std::vector<std::string> out;
        for (size_t i = 0; i < s.size();) {
            uint8_t c = static_cast<uint8_t>(s[i]);
            size_t len = (c < 0x80) ? 1 : ((c & 0xE0) == 0xC0 ? 2 : ((c & 0xF0) == 0xE0 ? 3 : 4));
            if (i + len > s.size()) len = s.size() - i;
            out.push_back(s.substr(i, len));
            i += len;
        }
        return out;
    }

    int correct_lines(std::vector<std::string>& texts, float min_top_prob = 0.88f, float max_orig_prob = 0.10f) {
        if (!sess_ || !rt_ || texts.empty()) return 0;
        const size_t kBatch = 64;
        const size_t kMaxChars = 60;
        int total_fixed = 0;

        for (size_t base = 0; base < texts.size(); base += kBatch) {
            size_t end = std::min(texts.size(), base + kBatch);
            size_t B = end - base;
            std::vector<std::vector<std::string>> chars_batch(B);
            size_t max_len = 3;
            for (size_t b = 0; b < B; ++b) {
                chars_batch[b] = split_utf8(texts[base + b]);
                if (chars_batch[b].size() > kMaxChars) chars_batch[b].resize(kMaxChars);
                max_len = std::max(max_len, chars_batch[b].size() + 2);
            }

            std::vector<int64_t> inp_ids(B * max_len, 0);
            std::vector<int64_t> att_msk(B * max_len, 0);
            for (size_t b = 0; b < B; ++b) {
                size_t row = b * max_len;
                inp_ids[row + 0] = 101; // [CLS]
                att_msk[row + 0] = 1;
                for (size_t i = 0; i < chars_batch[b].size(); ++i) {
                    auto it = tok_to_id_.find(chars_batch[b][i]);
                    inp_ids[row + 1 + i] = (it != tok_to_id_.end()) ? it->second : 100; // [UNK]
                    att_msk[row + 1 + i] = 1;
                }
                inp_ids[row + 1 + chars_batch[b].size()] = 102; // [SEP]
                att_msk[row + 1 + chars_batch[b].size()] = 1;
            }

            int64_t dims[2] = {static_cast<int64_t>(B), static_cast<int64_t>(max_len)};
            OrtValue* in_vals[2] = {nullptr, nullptr};
            OrtStatus* st1 = rt_->api()->CreateTensorWithDataAsOrtValue(
                rt_->mem_info(), inp_ids.data(), inp_ids.size() * sizeof(int64_t), dims, 2,
                ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64, &in_vals[0]);
            OrtStatus* st2 = rt_->api()->CreateTensorWithDataAsOrtValue(
                rt_->mem_info(), att_msk.data(), att_msk.size() * sizeof(int64_t), dims, 2,
                ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64, &in_vals[1]);
            if (st1 || st2 || !in_vals[0] || !in_vals[1]) {
                if (st1) rt_->api()->ReleaseStatus(st1);
                if (st2) rt_->api()->ReleaseStatus(st2);
                if (in_vals[0]) rt_->api()->ReleaseValue(in_vals[0]);
                if (in_vals[1]) rt_->api()->ReleaseValue(in_vals[1]);
                continue;
            }

            const char* in_names[2] = {"input_ids", "attention_mask"};
            const char* out_names[3] = {"top_ids", "top_probs", "orig_probs"};
            OrtValue* out_vals[3] = {nullptr, nullptr, nullptr};
            OrtStatus* st = rt_->api()->Run(sess_, nullptr, in_names, in_vals, 2, out_names, 3, out_vals);
            rt_->api()->ReleaseValue(in_vals[0]);
            rt_->api()->ReleaseValue(in_vals[1]);
            if (st) {
                rt_->api()->ReleaseStatus(st);
                continue;
            }

            int64_t* top_ids = nullptr;
            float* top_probs = nullptr;
            float* orig_probs = nullptr;
            rt_->api()->GetTensorMutableData(out_vals[0], reinterpret_cast<void**>(&top_ids));
            rt_->api()->GetTensorMutableData(out_vals[1], reinterpret_cast<void**>(&top_probs));
            rt_->api()->GetTensorMutableData(out_vals[2], reinterpret_cast<void**>(&orig_probs));

            for (size_t b = 0; b < B; ++b) {
                if (texts[base + b].find('\n') != std::string::npos) continue; // keep multi-line untouched if split
                auto& chs = chars_batch[b];
                size_t row = b * max_len;
                bool changed = false;
                for (size_t i = 0; i < chs.size(); ++i) {
                    if (!is_single_cjk(chs[i])) continue;
                    int64_t tid = top_ids[row + 1 + i];
                    float tp = top_probs[row + 1 + i];
                    float op = orig_probs[row + 1 + i];
                    if (tid >= 0 && static_cast<size_t>(tid) < id_to_tok_.size()) {
                        const std::string& rep = id_to_tok_[static_cast<size_t>(tid)];
                        if (is_single_cjk(rep) && rep != chs[i] && tp >= min_top_prob && op <= max_orig_prob) {
                            chs[i] = rep;
                            changed = true;
                            total_fixed++;
                        }
                    }
                }
                if (changed) {
                    std::string rebuilt;
                    for (const auto& c : chs) rebuilt += c;
                    texts[base + b] = std::move(rebuilt);
                }
            }
            for (int o = 0; o < 3; ++o) rt_->api()->ReleaseValue(out_vals[o]);
        }
        return total_fixed;
    }

    void release() {
        if (rt_ && rt_->api() && sess_) {
            rt_->api()->ReleaseSession(sess_);
            sess_ = nullptr;
        }
    }

private:
    OrtRuntime* rt_ = nullptr;
    OrtSession* sess_ = nullptr;
    std::vector<std::string> id_to_tok_;
    std::unordered_map<std::string, int64_t> tok_to_id_;
    std::string backend_;
};

} // namespace tpv_ocr
