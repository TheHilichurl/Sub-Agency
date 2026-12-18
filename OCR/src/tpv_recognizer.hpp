#pragma once

#include "tpv_ocr_ort.hpp"
#include "tpv_ppocrv5_keys.hpp"
#include "tpv_rec_dicts_enc.hpp"
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <immintrin.h>
#include <memory>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

namespace tpv_ocr {

inline size_t fast_argmax_avx2(const float* row, size_t C) {
    if (C == 0) return 0;
    size_t best_idx = 0;
    float best_val = row[0];
    size_t i = 0;
#if defined(__AVX2__)
    if (C >= 16) {
        const __m256i idx_step = _mm256_set1_epi32(8);
        __m256i cur_idx = _mm256_setr_epi32(0, 1, 2, 3, 4, 5, 6, 7);
        __m256i v_best_idx = cur_idx;
        __m256 v_best_val = _mm256_loadu_ps(row);
        cur_idx = _mm256_add_epi32(cur_idx, idx_step);
        i = 8;
        for (; i + 8 <= C; i += 8) {
            __m256 v = _mm256_loadu_ps(row + i);
            __m256 mask = _mm256_cmp_ps(v, v_best_val, _CMP_GT_OQ);
            v_best_val = _mm256_blendv_ps(v_best_val, v, mask);
            v_best_idx = _mm256_castps_si256(_mm256_blendv_ps(
                _mm256_castsi256_ps(v_best_idx), _mm256_castsi256_ps(cur_idx), mask));
            cur_idx = _mm256_add_epi32(cur_idx, idx_step);
        }
        float vals[8];
        int32_t idxs[8];
        _mm256_storeu_ps(vals, v_best_val);
        _mm256_storeu_si256(reinterpret_cast<__m256i*>(idxs), v_best_idx);
        best_val = vals[0];
        best_idx = static_cast<size_t>(idxs[0]);
        for (int lane = 1; lane < 8; ++lane) {
            size_t lidx = static_cast<size_t>(idxs[lane]);
            if (vals[lane] > best_val || (vals[lane] == best_val && lidx < best_idx)) {
                best_val = vals[lane];
                best_idx = lidx;
            }
        }
    }
#endif
    for (; i < C; ++i) {
        if (row[i] > best_val) {
            best_val = row[i];
            best_idx = i;
        }
    }
    return best_idx;
}

struct Reading {
    std::string text;
    float confidence = 0;
};

// Local ONNX line recognizer supporting:
//   - PP-OCRv5 server rec (legacy embedded dict, 18385 classes)
//   - PP-OCRv6 rec official (x[N,3,48,W] -> [N,T,C], dict file, 18710 classes)
//   - Zalo rec (x[N,3,48,W] + seg[N,W/8] int32 -> [N,T,222], dict file, 222 classes)
// Input RGB crop is resized to h=48, padded to multiple of 160, BGR normalized px/127.5-1.
class LineRecognizer {
    OrtRuntime& rt;
    OrtSession* session = nullptr;
    std::vector<std::string> keys{""}; // index 0 = CTC blank, last = space
    std::string provider;
    std::string model_id_;
    std::vector<std::string> input_names_;
    std::string output_name_;
    bool needs_seg_ = false;
    mutable std::vector<float> batch_buf_;

    void check(OrtStatus* status) const {
        if (!status) return;
        std::string message = rt.api()->GetErrorMessage(status);
        rt.api()->ReleaseStatus(status);
        throw std::runtime_error("Local recognition: " + message);
    }

    bool load_embedded_dict(const uint8_t* masked, size_t len, size_t expected_classes, std::string& err) {
        keys.clear();
        keys.emplace_back("");
        std::string raw(len, '\0');
        for (size_t i = 0; i < len; ++i) raw[i] = static_cast<char>(masked[i] ^ 0x5A);
        size_t pos = 0;
        while (pos < raw.size()) {
            size_t nl = raw.find('\n', pos);
            std::string line;
            if (nl == std::string::npos) { line = raw.substr(pos); pos = raw.size(); }
            else { line = raw.substr(pos, nl - pos); pos = nl + 1; }
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (line.empty() && pos >= raw.size()) break;
            keys.push_back(line);
        }
        keys.emplace_back(" ");
        if (keys.size() != expected_classes) {
            err = "embedded dict class count mismatch: got " + std::to_string(keys.size()) + " expected " + std::to_string(expected_classes);
            return false;
        }
        return true;
    }

    bool load_embedded_v5(std::string& err) {
        keys.clear();
        keys.emplace_back("");
        std::istringstream dict(std::string(reinterpret_cast<const char*>(kPpocrv5RecKeysData), kPpocrv5RecKeysSize));
        for (std::string line; std::getline(dict, line);) {
            if (!line.empty() && line.back() == '\r') line.pop_back();
            keys.push_back(line);
        }
        keys.emplace_back(" ");
        if (keys.size() != 18385) { err = "embedded v5 dict mismatch"; return false; }
        return true;
    }

public:
    explicit LineRecognizer(OrtRuntime& runtime) : rt(runtime) {}
    ~LineRecognizer() { release(); }
    void release() {
        if (session) { rt.release_session(session); }
        std::vector<float>().swap(batch_buf_);
    }
    LineRecognizer(const LineRecognizer&) = delete;
    LineRecognizer& operator=(const LineRecognizer&) = delete;

    const std::string& backend() const { return provider; }
    const std::string& id() const { return model_id_; }
    size_t class_count() const { return keys.size(); }

    // Legacy v5 loader (directory containing ppocrv5_server_rec.tpvm/.onnx)
    bool load(const std::filesystem::path& models, bool gpu, int device) {
        std::string err;
        auto model_path = models / "ppocrv5_server_rec.tpvm";
        if (!std::filesystem::is_regular_file(model_path))
            model_path = models / "ppocrv5_server_rec.onnx";
        if (!std::filesystem::is_regular_file(model_path)) return false;
        if (!load_embedded_v5(err)) return false;
        return load_session(model_path, "ppocrv5_server_rec", gpu, device, err);
    }

    bool load_model(const std::filesystem::path& model_path, const std::string& id,
                    bool gpu, int device, std::string& err, int cpu_threads = 4) {
        if (!std::filesystem::is_regular_file(model_path)) { err = "model not found: " + model_path.string(); return false; }
        if (id == "ppocrv6_medium_rec") {
            if (!load_embedded_dict(kPpocrv6RecDictMasked, kPpocrv6RecDictMasked_SIZE, 18710, err)) return false;
        } else if (id == "zalo_vi_rec") {
            if (!load_embedded_dict(kZaloViDictMasked, kZaloViDictMasked_SIZE, 222, err)) return false;
        } else {
            if (!load_embedded_v5(err)) return false;
        }
        return load_session(model_path, id, gpu, device, err, cpu_threads);
    }

    bool load_session(const std::filesystem::path& model_path, const std::string& id,
                      bool gpu, int device, std::string& err, int cpu_threads = 4) {
        if (session) { rt.release_session(session); }
        model_id_ = id;
        session = rt.create_session(model_path.wstring(), gpu, device, gpu ? 3 : cpu_threads, provider);
        if (!session) { err = "session init failed: " + model_path.string(); return false; }
        input_names_.clear();
        needs_seg_ = false;
        OrtAllocator* alloc = nullptr;
        if (OrtStatus* st = rt.api()->GetAllocatorWithDefaultOptions(&alloc); st) {
            rt.api()->ReleaseStatus(st);
            return false;
        }
        size_t in_count = 0, out_count = 0;
        check(rt.api()->SessionGetInputCount(session, &in_count));
        check(rt.api()->SessionGetOutputCount(session, &out_count));
        for (size_t i = 0; i < in_count; ++i) {
            char* nm = nullptr;
            check(rt.api()->SessionGetInputName(session, i, alloc, &nm));
            input_names_.emplace_back(nm ? nm : "");
            if (nm) alloc->Free(alloc, nm);
        }
        if (out_count > 0) {
            char* nm = nullptr;
            check(rt.api()->SessionGetOutputName(session, 0, alloc, &nm));
            output_name_ = nm ? nm : "fetch_name_0";
            if (nm) alloc->Free(alloc, nm);
        } else {
            output_name_ = "fetch_name_0";
        }
        if (input_names_.empty()) input_names_.push_back("x");
        if (input_names_.size() >= 2 && input_names_[1] == "seg") needs_seg_ = true;
        return true;
    }

    std::vector<Reading> read_batch(const std::vector<RgbImage>& crops, std::mutex* run_mtx = nullptr) const {
        std::vector<Reading> results(crops.size());
        if (!session) return results;
        std::vector<size_t> valid;
        int pad_max = 0;
        constexpr int h = 48;
        for (size_t i = 0; i < crops.size(); ++i) {
            if (crops[i].empty()) continue;
            int w = std::clamp(static_cast<int>(std::ceil(float(crops[i].w) * h / crops[i].h)), 1, 1536);
            int padded = ((w + 159) / 160) * 160;
            pad_max = std::max(pad_max, padded);
            valid.push_back(i);
        }
        if (valid.empty()) return results;
        const size_t n = valid.size();
        const size_t n_pad = (n <= 1) ? 1 : (n <= 4 ? 4 : (n <= 8 ? 8 : (n <= 16 ? 16 : n)));
        const int H = h, W = pad_max;
        const size_t need_floats = n_pad * 3 * H * W;
        thread_local std::vector<float> tl_batch_buf;
        std::vector<float>& bbuf = run_mtx ? tl_batch_buf : batch_buf_;
        if (bbuf.size() < need_floats) bbuf.resize(need_floats);
        std::fill_n(bbuf.data(), need_floats, 0.0f);

        static const struct RecNormLut {
            float val[256];
            RecNormLut() {
                for (int v = 0; v < 256; ++v) val[v] = static_cast<float>(v) / 127.5f - 1.0f;
            }
        } kRecLut;

        // Fused bilinear resize + BGR LUT norm directly into planar CHW buffer OUTSIDE run_mtx!
        thread_local std::vector<int> tx0, tx1;
        thread_local std::vector<float> twx;
        for (size_t bi = 0; bi < n; ++bi) {
            const RgbImage& crop = crops[valid[bi]];
            const int w = std::clamp(static_cast<int>(std::ceil(float(crop.w) * h / crop.h)), 1, 1536);
            float* base = bbuf.data() + bi * static_cast<size_t>(3) * H * W;
            float* ch_b = base;
            float* ch_g = base + static_cast<size_t>(H) * W;
            float* ch_r = base + static_cast<size_t>(2) * H * W;

            const float sx = static_cast<float>(crop.w) / w;
            const float sy = static_cast<float>(crop.h) / h;
            if (static_cast<int>(tx0.size()) < w) {
                tx0.resize(w); tx1.resize(w); twx.resize(w);
            }
            for (int x = 0; x < w; ++x) {
                float fx = (x + 0.5f) * sx - 0.5f;
                int x0 = std::clamp(static_cast<int>(std::floor(fx)), 0, crop.w - 1);
                tx0[x] = x0 * 3;
                tx1[x] = std::min(x0 + 1, crop.w - 1) * 3;
                twx[x] = std::clamp(fx - x0, 0.0f, 1.0f);
            }
            for (int y = 0; y < h; ++y) {
                float fy = (y + 0.5f) * sy - 0.5f;
                int y0 = std::clamp(static_cast<int>(std::floor(fy)), 0, crop.h - 1);
                int y1 = std::min(y0 + 1, crop.h - 1);
                float wy = std::clamp(fy - y0, 0.0f, 1.0f);
                const uint8_t* r0 = crop.row(y0);
                const uint8_t* r1 = crop.row(y1);
                const size_t roff = static_cast<size_t>(y) * W;
                float* ob = ch_b + roff;
                float* og = ch_g + roff;
                float* or_ = ch_r + roff;
                for (int x = 0; x < w; ++x) {
                    const int ix0 = tx0[x], ix1 = tx1[x];
                    const float wx = twx[x];
                    auto interp = [&](int c) -> uint8_t {
                        float v0 = r0[ix0 + c] + (r0[ix1 + c] - r0[ix0 + c]) * wx;
                        float v1 = r1[ix0 + c] + (r1[ix1 + c] - r1[ix0 + c]) * wx;
                        return static_cast<uint8_t>(std::clamp(v0 + (v1 - v0) * wy + 0.5f, 0.0f, 255.0f));
                    };
                    // Note: CHW channels are BGR (channel 0 = B=rgb[2], 1 = G=rgb[1], 2 = R=rgb[0])
                    or_[x] = kRecLut.val[interp(0)];
                    og[x]  = kRecLut.val[interp(1)];
                    ob[x]  = kRecLut.val[interp(2)];
                }
            }
        }

        const OrtApi* api = rt.api();
        const size_t C = keys.size();
        size_t per_item = 0;
        thread_local std::vector<float> tl_scores_copy;
        OrtValue* output = nullptr;
        float* scores = nullptr;
        {
            std::unique_lock<std::mutex> lk;
            if (run_mtx) lk = std::unique_lock<std::mutex>(*run_mtx);

            int64_t dims[] = {static_cast<int64_t>(n_pad), 3, H, W};
            OrtValue* input = nullptr;
            check(api->CreateTensorWithDataAsOrtValue(rt.mem_info(), bbuf.data(), need_floats * sizeof(float),
                  dims, 4, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &input));

            std::vector<int32_t> seg_data;
            OrtValue* seg_val = nullptr;
            if (needs_seg_) {
                size_t L = static_cast<size_t>(W / 8);
                seg_data.assign(n_pad * L, 0);
                int64_t seg_dims[] = {static_cast<int64_t>(n_pad), static_cast<int64_t>(L)};
                check(api->CreateTensorWithDataAsOrtValue(rt.mem_info(), seg_data.data(), seg_data.size() * sizeof(int32_t),
                      seg_dims, 2, ONNX_TENSOR_ELEMENT_DATA_TYPE_INT32, &seg_val));
            }

            const char* in_names[2] = {nullptr, nullptr};
            const OrtValue* in_vals[2] = {nullptr, nullptr};
            size_t input_count = 1;
            in_names[0] = input_names_[0].c_str();
            in_vals[0] = input;
            if (needs_seg_) {
                input_count = 2;
                in_names[1] = input_names_[1].c_str();
                in_vals[1] = seg_val;
            }
            const char* out_names[] = {output_name_.c_str()};
            OrtStatus* status = api->Run(session, nullptr, in_names, in_vals, input_count, out_names, 1, &output);
            api->ReleaseValue(input);
            if (seg_val) api->ReleaseValue(seg_val);
            check(status);

            OrtTensorTypeAndShapeInfo* shape = nullptr;
            OrtStatus* sh_st = api->GetTensorTypeAndShape(output, &shape);
            if (sh_st) { api->ReleaseValue(output); check(sh_st); }
            size_t count = 0;
            sh_st = api->GetTensorShapeElementCount(shape, &count);
            api->ReleaseTensorTypeAndShapeInfo(shape);
            if (sh_st) { api->ReleaseValue(output); check(sh_st); }
            if (n_pad == 0 || count % n_pad != 0) {
                api->ReleaseValue(output);
                throw std::runtime_error("CTC output batch mismatch");
            }
            per_item = count / n_pad;
            if (per_item % C) {
                api->ReleaseValue(output);
                throw std::runtime_error("CTC dictionary mismatch");
            }
            OrtStatus* data_st = api->GetTensorMutableData(output, reinterpret_cast<void**>(&scores));
            if (data_st) { api->ReleaseValue(output); check(data_st); }

            if (run_mtx) {
                const size_t copy_floats = n * per_item;
                if (tl_scores_copy.size() < copy_floats) tl_scores_copy.resize(copy_floats);
                std::memcpy(tl_scores_copy.data(), scores, copy_floats * sizeof(float));
                api->ReleaseValue(output);
                output = nullptr;
                scores = tl_scores_copy.data();
            }
        }
        // AVX2 CTC argmax runs OUTSIDE run_mtx!
        std::unique_ptr<OrtValue, decltype(api->ReleaseValue)> result(output, api->ReleaseValue);
        for (size_t bi = 0; bi < n; ++bi) {
            const float* item = scores + bi * per_item;
            Reading reading;
            size_t previous = 0, emitted = 0;
            for (size_t pos = 0; pos < per_item; pos += C) {
                const float* row = item + pos;
                size_t id = fast_argmax_avx2(row, C);
                if (id && id != previous) {
                    reading.text += keys[id];
                    reading.confidence += row[id];
                    ++emitted;
                }
                previous = id;
            }
            if (emitted) reading.confidence /= static_cast<float>(emitted);
            results[valid[bi]] = std::move(reading);
        }
        return results;
    }

    Reading read(const RgbImage& crop) const {
        if (crop.empty()) return {};
        std::vector<RgbImage> one = {crop};
        auto r = read_batch(one);
        return r.empty() ? Reading{} : r[0];
    }
};

// Lowercase helper for language routing
inline std::string rec_lower(std::string s) {
    for (char& c : s) if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    return s;
}

inline bool rec_lang_uses_zalo(const std::string& lang) {
    std::string l = rec_lower(lang);
    return l.rfind("vi", 0) == 0 || l.rfind("en", 0) == 0;
}

} // namespace tpv_ocr
