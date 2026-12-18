#pragma once
/*
 * tpv_db_postproc.hpp
 * Fast C++20 DBNet probability-map box extraction, 6-channel SubNet patch builder,
 * 8-d geometry feature extractor, RGB SAD/SSIM, and Win32 WIC PNG/JPEG encoder.
 */

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <wincodec.h>
#include <objbase.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <queue>
#include <string>
#include <vector>

namespace tpv_ocr {

struct RgbImage {
    int w = 0;
    int h = 0;
    std::vector<uint8_t> data; // w * h * 3, RGB24

    bool empty() const { return w <= 0 || h <= 0 || data.empty(); }
    const uint8_t* row(int y) const { return data.data() + static_cast<size_t>(y) * w * 3; }
    uint8_t* row(int y) { return data.data() + static_cast<size_t>(y) * w * 3; }
};

struct Yuv420Frame {
    int w = 0;
    int h = 0;
    std::vector<uint8_t> data; // Y (w*h) + U ((w+1)/2 * (h+1)/2) + V ((w+1)/2 * (h+1)/2)

    bool empty() const { return w <= 0 || h <= 0 || data.empty(); }
    int uv_w() const { return (w + 1) / 2; }
    int uv_h() const { return (h + 1) / 2; }
    size_t y_size() const { return static_cast<size_t>(w) * h; }
    size_t uv_size() const { return static_cast<size_t>(uv_w()) * uv_h(); }
    const uint8_t* y_row(int y) const { return data.data() + static_cast<size_t>(y) * w; }
    uint8_t* y_row(int y) { return data.data() + static_cast<size_t>(y) * w; }
    const uint8_t* u_plane() const { return data.data() + y_size(); }
    uint8_t* u_plane() { return data.data() + y_size(); }
    const uint8_t* v_plane() const { return data.data() + y_size() + uv_size(); }
    uint8_t* v_plane() { return data.data() + y_size() + uv_size(); }
};

struct DetBox {
    float x1 = 0, y1 = 0, x2 = 0, y2 = 0; // ROI pixel coords
    float poly[4][2] = {};                // 4 corners clockwise
    float score = 0.0f;
    float angle_rad = 0.0f;
    float rectangularity = 1.0f;
    // SubNet outputs (populated when SubNet.onnx is loaded)
    float prob_sub = 1.0f;
    float prob_scene = 0.0f;
    float prob_wm = 0.0f;
    int pred_class = 0; // 0=TRUE_SUB, 1=SCENE_TEXT, 2=WATERMARK_NOISE
    bool has_emb = false;
    std::array<float, 128> emb{};
};

struct SubNetPatch {
    static constexpr int kH = 48;
    static constexpr int kW = 256;
    std::vector<float> tensor_6ch; // [6 * 48 * 256] CHW float32 [0..1]
    std::array<float, 10> meta{};  // 10-d geometry + cx_dist + contrast meta (V3 uses [0..7], V5 uses [0..9])
    RgbImage rgb_patch;            // 256x48 RGB for dataset dump
    RgbImage aux_patch;            // 256x48 [SobelEdge, DeltaPrev, DeltaNext] for dataset dump
};

// Fast grayscale luminance
inline uint8_t rgb_to_y(uint8_t r, uint8_t g, uint8_t b) {
    return static_cast<uint8_t>((77 * r + 150 * g + 29 * b) >> 8);
}

// Fast normalized SAD/correlation similarity on center band [0..1] (1.0 = identical)
inline float compute_frame_similarity(const RgbImage& a, const RgbImage& b, float x_start_ratio = 0.15f, float x_end_ratio = 0.85f) {
    if (a.w != b.w || a.h != b.h || a.empty()) return 0.0f;
    int x0 = std::clamp(static_cast<int>(a.w * x_start_ratio), 0, a.w - 1);
    int x1 = std::clamp(static_cast<int>(a.w * x_end_ratio), x0 + 1, a.w);
    double sum_a = 0, sum_b = 0, sum_a2 = 0, sum_b2 = 0, sum_ab = 0;
    int count = 0;
    for (int y = 0; y < a.h; y += 2) {
        const uint8_t* ra = a.row(y);
        const uint8_t* rb = b.row(y);
        for (int x = x0; x < x1; x += 2) {
            int ya = rgb_to_y(ra[x * 3], ra[x * 3 + 1], ra[x * 3 + 2]);
            int yb = rgb_to_y(rb[x * 3], rb[x * 3 + 1], rb[x * 3 + 2]);
            sum_a += ya;
            sum_b += yb;
            sum_a2 += ya * ya;
            sum_b2 += yb * yb;
            sum_ab += ya * yb;
            count++;
        }
    }
    if (count == 0) return 1.0f;
    double mean_a = sum_a / count;
    double mean_b = sum_b / count;
    double var_a = std::max(0.0, sum_a2 / count - mean_a * mean_a);
    double var_b = std::max(0.0, sum_b2 / count - mean_b * mean_b);
    double cov = sum_ab / count - mean_a * mean_b;
    const double c1 = 6.5025;
    const double c2 = 58.5225;
    double ssim = ((2.0 * mean_a * mean_b + c1) * (2.0 * cov + c2)) /
                  ((mean_a * mean_a + mean_b * mean_b + c1) * (var_a + var_b + c2));
    return static_cast<float>(std::clamp(ssim, 0.0, 1.0));
}

// Direct Y-plane SSIM on YUV420p frames (zero RGB conversion needed for skipped frames)
inline float compute_frame_similarity_y(const Yuv420Frame& a, const Yuv420Frame& b, float x_start_ratio = 0.15f, float x_end_ratio = 0.85f) {
    if (a.w != b.w || a.h != b.h || a.empty() || b.empty()) return 0.0f;
    int x0 = std::clamp(static_cast<int>(a.w * x_start_ratio), 0, a.w - 1);
    int x1 = std::clamp(static_cast<int>(a.w * x_end_ratio), x0 + 1, a.w);
    uint64_t sum_a = 0, sum_b = 0, sum_a2 = 0, sum_b2 = 0, sum_ab = 0;
    int count = 0;
    for (int y = 0; y < a.h; y += 2) {
        const uint8_t* ra = a.y_row(y);
        const uint8_t* rb = b.y_row(y);
        for (int x = x0; x < x1; x += 2) {
            uint64_t ya = ra[x];
            uint64_t yb = rb[x];
            sum_a += ya;
            sum_b += yb;
            sum_a2 += ya * ya;
            sum_b2 += yb * yb;
            sum_ab += ya * yb;
            count++;
        }
    }
    if (count == 0) return 1.0f;
    double inv_c = 1.0 / count;
    double mean_a = sum_a * inv_c;
    double mean_b = sum_b * inv_c;
    double var_a = std::max(0.0, sum_a2 * inv_c - mean_a * mean_a);
    double var_b = std::max(0.0, sum_b2 * inv_c - mean_b * mean_b);
    double cov = sum_ab * inv_c - mean_a * mean_b;
    const double c1 = 6.5025;
    const double c2 = 58.5225;
    double ssim = ((2.0 * mean_a * mean_b + c1) * (2.0 * cov + c2)) /
                  ((mean_a * mean_a + mean_b * mean_b + c1) * (var_a + var_b + c2));
    return static_cast<float>(std::clamp(ssim, 0.0, 1.0));
}

// Whole-ROI SSIM can hide a one-character change on a static background.
inline bool has_local_change(const RgbImage& a, const RgbImage& b) {
    for (int y = 0; y < a.h; y += 24) {
        for (int x = 0; x < a.w; x += 24) {
            int changed = 0;
            for (int yy = y; yy < std::min(y + 24, a.h); yy += 3) {
                for (int xx = x; xx < std::min(x + 24, a.w); xx += 3) {
                    auto p = a.row(yy) + 3 * xx;
                    auto q = b.row(yy) + 3 * xx;
                    if (std::max({std::abs(p[0]-q[0]), std::abs(p[1]-q[1]), std::abs(p[2]-q[2])}) > 32 && ++changed >= 4) return true;
                }
            }
        }
    }
    return false;
}

inline bool has_local_change_y(const Yuv420Frame& a, const Yuv420Frame& b) {
    if (a.w != b.w || a.h != b.h || a.empty() || b.empty()) return true;
    const int uvw = a.uv_w();
    const uint8_t* ua = a.u_plane();
    const uint8_t* ub = b.u_plane();
    const uint8_t* va = a.v_plane();
    const uint8_t* vb = b.v_plane();
    for (int y = 0; y < a.h; y += 24) {
        const int y_lim = std::min(y + 24, a.h);
        for (int x = 0; x < a.w; x += 24) {
            const int x_lim = std::min(x + 24, a.w);
            int changed = 0;
            for (int yy = y; yy < y_lim; yy += 3) {
                const uint8_t* ya = a.y_row(yy);
                const uint8_t* yb = b.y_row(yy);
                const size_t uv_row = static_cast<size_t>(yy >> 1) * uvw;
                for (int xx = x; xx < x_lim; xx += 3) {
                    int dy = std::abs(static_cast<int>(ya[xx]) - static_cast<int>(yb[xx]));
                    if (dy > 28) {
                        if (++changed >= 4) return true;
                        continue;
                    }
                    size_t uv_idx = uv_row + static_cast<size_t>(xx >> 1);
                    int du = std::abs(static_cast<int>(ua[uv_idx]) - static_cast<int>(ub[uv_idx]));
                    int dv = std::abs(static_cast<int>(va[uv_idx]) - static_cast<int>(vb[uv_idx]));
                    if ((du > 24 || dv > 24) && ++changed >= 4) return true;
                }
            }
        }
    }
    return false;
}

// Fast BT.601 limited-range YUV420p -> RGB24 conversion via precomputed integer LUTs (matches FFmpeg rawvideo rgb24)
inline RgbImage yuv420_to_rgb(const Yuv420Frame& yuv) {
    RgbImage out;
    if (yuv.empty()) return out;
    out.w = yuv.w;
    out.h = yuv.h;
    out.data.resize(static_cast<size_t>(yuv.w) * yuv.h * 3);

    static const struct YuvLut {
        int y_tab[256];
        int v_r[256];
        int u_g[256];
        int v_g[256];
        int u_b[256];
        uint8_t clip[1024];
        YuvLut() {
            for (int i = 0; i < 256; ++i) {
                y_tab[i] = 298 * (i - 16) + 128;
                v_r[i] = 409 * (i - 128);
                u_g[i] = -100 * (i - 128);
                v_g[i] = -208 * (i - 128);
                u_b[i] = 516 * (i - 128);
            }
            for (int i = 0; i < 1024; ++i) {
                int v = i - 384;
                clip[i] = static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
            }
        }
    } kYuv;

    const int w = yuv.w;
    const int h = yuv.h;
    const int uvw = yuv.uv_w();
    const uint8_t* up = yuv.u_plane();
    const uint8_t* vp = yuv.v_plane();

    for (int y = 0; y < h; y += 2) {
        const uint8_t* yr0 = yuv.y_row(y);
        const bool has_y1 = (y + 1 < h);
        const uint8_t* yr1 = has_y1 ? yuv.y_row(y + 1) : nullptr;
        uint8_t* dr0 = out.row(y);
        uint8_t* dr1 = has_y1 ? out.row(y + 1) : nullptr;
        const size_t uv_off = static_cast<size_t>(y >> 1) * uvw;
        const uint8_t* ur = up + uv_off;
        const uint8_t* vr = vp + uv_off;

        int x = 0;
        for (; x + 1 < w; x += 2) {
            const int u = ur[x >> 1];
            const int v = vr[x >> 1];
            const int cr = kYuv.v_r[v];
            const int cg = kYuv.u_g[u] + kYuv.v_g[v];
            const int cb = kYuv.u_b[u];

            int y00 = kYuv.y_tab[yr0[x]];
            dr0[x * 3 + 0] = kYuv.clip[((y00 + cr) >> 8) + 384];
            dr0[x * 3 + 1] = kYuv.clip[((y00 + cg) >> 8) + 384];
            dr0[x * 3 + 2] = kYuv.clip[((y00 + cb) >> 8) + 384];

            int y01 = kYuv.y_tab[yr0[x + 1]];
            dr0[(x + 1) * 3 + 0] = kYuv.clip[((y01 + cr) >> 8) + 384];
            dr0[(x + 1) * 3 + 1] = kYuv.clip[((y01 + cg) >> 8) + 384];
            dr0[(x + 1) * 3 + 2] = kYuv.clip[((y01 + cb) >> 8) + 384];

            if (has_y1) {
                int y10 = kYuv.y_tab[yr1[x]];
                dr1[x * 3 + 0] = kYuv.clip[((y10 + cr) >> 8) + 384];
                dr1[x * 3 + 1] = kYuv.clip[((y10 + cg) >> 8) + 384];
                dr1[x * 3 + 2] = kYuv.clip[((y10 + cb) >> 8) + 384];

                int y11 = kYuv.y_tab[yr1[x + 1]];
                dr1[(x + 1) * 3 + 0] = kYuv.clip[((y11 + cr) >> 8) + 384];
                dr1[(x + 1) * 3 + 1] = kYuv.clip[((y11 + cg) >> 8) + 384];
                dr1[(x + 1) * 3 + 2] = kYuv.clip[((y11 + cb) >> 8) + 384];
            }
        }
        if (x < w) {
            const int u = ur[x >> 1];
            const int v = vr[x >> 1];
            const int cr = kYuv.v_r[v];
            const int cg = kYuv.u_g[u] + kYuv.v_g[v];
            const int cb = kYuv.u_b[u];
            int y00 = kYuv.y_tab[yr0[x]];
            dr0[x * 3 + 0] = kYuv.clip[((y00 + cr) >> 8) + 384];
            dr0[x * 3 + 1] = kYuv.clip[((y00 + cg) >> 8) + 384];
            dr0[x * 3 + 2] = kYuv.clip[((y00 + cb) >> 8) + 384];
            if (has_y1) {
                int y10 = kYuv.y_tab[yr1[x]];
                dr1[x * 3 + 0] = kYuv.clip[((y10 + cr) >> 8) + 384];
                dr1[x * 3 + 1] = kYuv.clip[((y10 + cg) >> 8) + 384];
                dr1[x * 3 + 2] = kYuv.clip[((y10 + cb) >> 8) + 384];
            }
        }
    }
    return out;
}

// Background-invariant Sobel edge correlation between two tight subtitle crops [0..1]
inline float compute_edge_similarity(const RgbImage& a, const RgbImage& b) {
    if (a.w != b.w || a.h != b.h || a.w < 4 || a.h < 4) return 0.0f;
    const int w = a.w;
    const int h = a.h;
    const size_t n = static_cast<size_t>(w) * h;
    thread_local std::vector<uint8_t> ya_buf, yb_buf;
    if (ya_buf.size() < n) ya_buf.resize(n);
    if (yb_buf.size() < n) yb_buf.resize(n);
    const uint8_t* pa = a.data.data();
    const uint8_t* pb = b.data.data();
    for (size_t i = 0; i < n; ++i, pa += 3, pb += 3) {
        ya_buf[i] = rgb_to_y(pa[0], pa[1], pa[2]);
        yb_buf[i] = rgb_to_y(pb[0], pb[1], pb[2]);
    }
    double dot = 0, na = 0, nb = 0;
    for (int y = 1; y + 1 < h; ++y) {
        const uint8_t* am = ya_buf.data() + static_cast<size_t>(y - 1) * w;
        const uint8_t* a0 = ya_buf.data() + static_cast<size_t>(y) * w;
        const uint8_t* ap = ya_buf.data() + static_cast<size_t>(y + 1) * w;
        const uint8_t* bm = yb_buf.data() + static_cast<size_t>(y - 1) * w;
        const uint8_t* b0 = yb_buf.data() + static_cast<size_t>(y) * w;
        const uint8_t* bp = yb_buf.data() + static_cast<size_t>(y + 1) * w;
        for (int x = 1; x + 1 < w; ++x) {
            int gxa = -am[x - 1] + am[x + 1] - 2 * a0[x - 1] + 2 * a0[x + 1] - ap[x - 1] + ap[x + 1];
            int gya = -am[x - 1] - 2 * am[x] - am[x + 1] + ap[x - 1] + 2 * ap[x] + ap[x + 1];
            int maga = std::abs(gxa) + std::abs(gya);
            float ea = (maga > 90) ? static_cast<float>(maga) : 0.0f;

            int gxb = -bm[x - 1] + bm[x + 1] - 2 * b0[x - 1] + 2 * b0[x + 1] - bp[x - 1] + bp[x + 1];
            int gyb = -bm[x - 1] - 2 * bm[x] - bm[x + 1] + bp[x - 1] + 2 * bp[x] + bp[x + 1];
            int magb = std::abs(gxb) + std::abs(gyb);
            float eb = (magb > 90) ? static_cast<float>(magb) : 0.0f;

            dot += ea * eb;
            na += ea * ea;
            nb += eb * eb;
        }
    }
    if (na < 1e-3 || nb < 1e-3) return 0.0f;
    return static_cast<float>(dot / (std::sqrt(na) * std::sqrt(nb)));
}

inline RgbImage crop_rgb(const RgbImage& src, int x1, int y1, int x2, int y2) {
    RgbImage out;
    x1 = std::clamp(x1, 0, src.w);
    y1 = std::clamp(y1, 0, src.h);
    x2 = std::clamp(x2, x1, src.w);
    y2 = std::clamp(y2, y1, src.h);
    out.w = x2 - x1;
    out.h = y2 - y1;
    if (out.w <= 0 || out.h <= 0) return out;
    out.data.resize(static_cast<size_t>(out.w) * out.h * 3);
    for (int y = 0; y < out.h; ++y) {
        std::memcpy(out.row(y), src.row(y1 + y) + static_cast<size_t>(x1) * 3, static_cast<size_t>(out.w) * 3);
    }
    return out;
}

inline RgbImage resize_rgb_bilinear(const RgbImage& src, int dst_w, int dst_h) {
    RgbImage dst;
    dst.w = dst_w;
    dst.h = dst_h;
    dst.data.resize(static_cast<size_t>(dst_w) * dst_h * 3, 0);
    if (src.empty() || dst_w <= 0 || dst_h <= 0) return dst;

    const float sx = static_cast<float>(src.w) / dst_w;
    const float sy = static_cast<float>(src.h) / dst_h;
    for (int y = 0; y < dst_h; ++y) {
        float fy = (y + 0.5f) * sy - 0.5f;
        int y0 = std::clamp(static_cast<int>(std::floor(fy)), 0, src.h - 1);
        int y1 = std::min(y0 + 1, src.h - 1);
        float wy = std::clamp(fy - y0, 0.0f, 1.0f);
        const uint8_t* r0 = src.row(y0);
        const uint8_t* r1 = src.row(y1);
        uint8_t* dr = dst.row(y);
        for (int x = 0; x < dst_w; ++x) {
            float fx = (x + 0.5f) * sx - 0.5f;
            int x0 = std::clamp(static_cast<int>(std::floor(fx)), 0, src.w - 1);
            int x1 = std::min(x0 + 1, src.w - 1);
            float wx = std::clamp(fx - x0, 0.0f, 1.0f);
            for (int c = 0; c < 3; ++c) {
                float v00 = r0[x0 * 3 + c];
                float v01 = r0[x1 * 3 + c];
                float v10 = r1[x0 * 3 + c];
                float v11 = r1[x1 * 3 + c];
                float v0 = v00 + (v01 - v00) * wx;
                float v1 = v10 + (v11 - v10) * wx;
                dr[x * 3 + c] = static_cast<uint8_t>(std::clamp(v0 + (v1 - v0) * wy + 0.5f, 0.0f, 255.0f));
            }
        }
    }
    return dst;
}

// Measure tight actual vertical stroke bounds [out_y1, out_y2] inside a DBNet box
// so dynamic subtitle masks hug real glyphs tightly without DBNet unclip vertical bloat.
inline void refine_vertical_stroke_bounds(
    const RgbImage& img,
    float x1, float y1, float x2, float y2,
    float& out_y1, float& out_y2
) {
    out_y1 = y1;
    out_y2 = y2;
    if (img.empty() || img.w < 4 || img.h < 4) return;
    int ix1 = std::clamp(static_cast<int>(std::floor(x1)), 1, img.w - 2);
    int iy1 = std::clamp(static_cast<int>(std::floor(y1)), 1, img.h - 2);
    int ix2 = std::clamp(static_cast<int>(std::ceil(x2)), ix1 + 1, img.w - 1);
    int iy2 = std::clamp(static_cast<int>(std::ceil(y2)), iy1 + 1, img.h - 1);
    int nh = iy2 - iy1;
    if (nh < 6) return;

    std::vector<int> row_edges(static_cast<size_t>(nh), 0);
    int max_row_edge = 0;
    for (int y = iy1; y < iy2; ++y) {
        const uint8_t* rm = img.row(y - 1);
        const uint8_t* r0 = img.row(y);
        const uint8_t* rp = img.row(y + 1);
        int cnt = 0;
        for (int x = ix1; x < ix2; ++x) {
            int yl = rgb_to_y(r0[(x - 1) * 3], r0[(x - 1) * 3 + 1], r0[(x - 1) * 3 + 2]);
            int yr = rgb_to_y(r0[(x + 1) * 3], r0[(x + 1) * 3 + 1], r0[(x + 1) * 3 + 2]);
            int yt = rgb_to_y(rm[x * 3], rm[x * 3 + 1], rm[x * 3 + 2]);
            int yb = rgb_to_y(rp[x * 3], rp[x * 3 + 1], rp[x * 3 + 2]);
            if (std::abs(yr - yl) + std::abs(yb - yt) >= 52) cnt++;
        }
        row_edges[static_cast<size_t>(y - iy1)] = cnt;
        if (cnt > max_row_edge) max_row_edge = cnt;
    }
    if (max_row_edge < 4) return;
    int thr = std::max(2, static_cast<int>(std::round(max_row_edge * 0.06f)));
    int first_r = -1, last_r = -1;
    for (int i = 0; i < nh; ++i) {
        if (row_edges[static_cast<size_t>(i)] >= thr) {
            if (first_r < 0) first_r = i;
            last_r = i;
        }
    }
    if (first_r >= 0 && last_r >= first_r) {
        out_y1 = std::max(y1, static_cast<float>(iy1 + first_r - 3));
        out_y2 = std::min(y2, static_cast<float>(iy1 + last_r + 4));
    }
}

// Connected-component DBNet post-processing on probability map [map_h x map_w]
inline std::vector<DetBox> extract_db_boxes(
    const float* prob_map,
    int map_w,
    int map_h,
    int orig_w,
    int orig_h,
    float thresh = 0.30f,
    float box_thresh = 0.55f,
    float unclip_ratio = 1.6f,
    int min_size_px = 6
) {
    std::vector<DetBox> out;
    if (!prob_map || map_w <= 0 || map_h <= 0) return out;

    const size_t total = static_cast<size_t>(map_w) * map_h;
    std::vector<uint8_t> visited(total, 0);
    std::vector<int> q;
    q.reserve(1024);

    const float scale_x = static_cast<float>(orig_w) / map_w;
    const float scale_y = static_cast<float>(orig_h) / map_h;

    for (int y = 0; y < map_h; ++y) {
        for (int x = 0; x < map_w; ++x) {
            size_t idx = static_cast<size_t>(y) * map_w + x;
            if (visited[idx] || prob_map[idx] < thresh) continue;

            q.clear();
            q.push_back(static_cast<int>(idx));
            visited[idx] = 1;

            int min_x = x, max_x = x, min_y = y, max_y = y;
            double score_sum = 0.0;
            double sum_x = 0.0, sum_y = 0.0, sum_xx = 0.0, sum_yy = 0.0, sum_xy = 0.0;
            int area = 0;

            size_t head = 0;
            while (head < q.size()) {
                int cur = q[head++];
                int cy = cur / map_w;
                int cx = cur % map_w;
                float p = prob_map[cur];
                score_sum += p;
                area++;
                sum_x += cx;
                sum_y += cy;
                sum_xx += static_cast<double>(cx) * cx;
                sum_yy += static_cast<double>(cy) * cy;
                sum_xy += static_cast<double>(cx) * cy;

                if (cx < min_x) min_x = cx;
                if (cx > max_x) max_x = cx;
                if (cy < min_y) min_y = cy;
                if (cy > max_y) max_y = cy;

                const int dx[4] = {1, -1, 0, 0};
                const int dy[4] = {0, 0, 1, -1};
                for (int d = 0; d < 4; ++d) {
                    int nx = cx + dx[d];
                    int ny = cy + dy[d];
                    if (nx < 0 || nx >= map_w || ny < 0 || ny >= map_h) continue;
                    size_t nidx = static_cast<size_t>(ny) * map_w + nx;
                    if (!visited[nidx] && prob_map[nidx] >= thresh) {
                        visited[nidx] = 1;
                        q.push_back(static_cast<int>(nidx));
                    }
                }
            }

            float bw = static_cast<float>(max_x - min_x + 1);
            float bh = static_cast<float>(max_y - min_y + 1);
            bool flat_cjk_one = (bw >= 4.0f && bh >= 1.0f && bh <= 4.5f && bw >= bh * 2.2f && area >= 4);
            if (area < (flat_cjk_one ? 4 : 9)) continue;
            // PaddleOCR-standard box_score_fast: average probability over the ENTIRE bounding box
            // (not just >= thresh pixels), eliminating cloth folds / thin anime lines that only have a few hot pixels!
            double full_box_sum = 0.0;
            const int box_area = (max_x - min_x + 1) * (max_y - min_y + 1);
            for (int by = min_y; by <= max_y; ++by) {
                const float* prow = prob_map + static_cast<size_t>(by) * map_w;
                for (int bx = min_x; bx <= max_x; ++bx) {
                    full_box_sum += prow[bx];
                }
            }
            float mean_score = static_cast<float>(full_box_sum / std::max(1, box_area));
            bool small_char_frag = (bw <= bh * 1.45f && area >= 6);
            float req_box_thresh = flat_cjk_one ? std::min(box_thresh, 0.40f)
                                 : (small_char_frag ? std::min(box_thresh, 0.46f) : box_thresh);
            if (mean_score < req_box_thresh) continue;

            if (!flat_cjk_one && (bw < 2.5f || bh < 2.5f)) continue;

            // DBNet unclip expansion proportional to area/perimeter (wider horizontally so mobile det never clips trailing chars)
            float perim = 2.0f * (bw + bh);
            float dist = (bw * bh * unclip_ratio) / std::max(perim, 1.0f);
            float h_expand = dist * 0.85f;
            float v_expand = dist * 0.55f;
            float ux1 = std::max(0.0f, (min_x - h_expand) * scale_x);
            float uy1 = std::max(0.0f, (min_y - v_expand) * scale_y);
            float ux2 = std::min(static_cast<float>(orig_w), (max_x + 1 + h_expand) * scale_x);
            float uy2 = std::min(static_cast<float>(orig_h), (max_y + 1 + v_expand) * scale_y);

            float min_h_req = flat_cjk_one ? 4.0f : static_cast<float>(min_size_px);
            if ((ux2 - ux1) < min_size_px || (uy2 - uy1) < min_h_req) continue;

            // Estimate principal axis orientation via 2nd central moments
            double mx = sum_x / area;
            double my = sum_y / area;
            double mu20 = sum_xx / area - mx * mx;
            double mu02 = sum_yy / area - my * my;
            double mu11 = sum_xy / area - mx * my;
            float angle = 0.5f * static_cast<float>(std::atan2(2.0 * mu11, mu20 - mu02));
            if (angle > 1.5707963f) angle -= 3.1415926f;
            if (angle < -1.5707963f) angle += 3.1415926f;

            DetBox b;
            b.x1 = ux1;
            b.y1 = uy1;
            b.x2 = ux2;
            b.y2 = uy2;
            b.poly[0][0] = ux1; b.poly[0][1] = uy1;
            b.poly[1][0] = ux2; b.poly[1][1] = uy1;
            b.poly[2][0] = ux2; b.poly[2][1] = uy2;
            b.poly[3][0] = ux1; b.poly[3][1] = uy2;
            b.score = mean_score;
            b.angle_rad = angle;
            b.rectangularity = std::clamp(static_cast<float>(area) / std::max(bw * bh, 1.0f), 0.0f, 1.0f);
            out.push_back(b);
        }
    }

    // Merge horizontally overlapping/adjacent fragments on the same text line
    std::sort(out.begin(), out.end(), [](const DetBox& a, const DetBox& b) {
        if (std::abs(a.y1 - b.y1) > 8.0f) return a.y1 < b.y1;
        return a.x1 < b.x1;
    });
    return out;
}

// Build 6-channel [6, 48, 256] patch + 8-d geometry meta for SubNetV1 / dataset export
// need_aux=false skips materializing RGB/aux image copies (only the 6-ch tensor + meta are needed for inference).
inline SubNetPatch build_subnet_patch(
    const RgbImage& cur_roi,
    const RgbImage* prev_roi,
    const RgbImage* next_roi,
    const DetBox& box,
    int full_video_w,
    int full_video_h,
    int roi_x,
    int roi_y,
    bool need_aux = true
) {
    SubNetPatch res;
    const int kH = SubNetPatch::kH;
    const int kW = SubNetPatch::kW;
    const size_t plane = static_cast<size_t>(kH) * kW;
    res.tensor_6ch.assign(static_cast<size_t>(6) * plane, 0.0f);
    if (need_aux) {
        res.rgb_patch.w = kW;
        res.rgb_patch.h = kH;
        res.rgb_patch.data.assign(static_cast<size_t>(kW) * kH * 3, 0);
        res.aux_patch.w = kW;
        res.aux_patch.h = kH;
        res.aux_patch.data.assign(static_cast<size_t>(kW) * kH * 3, 0);
    }

    float bw = std::max(1.0f, box.x2 - box.x1);
    float bh = std::max(1.0f, box.y2 - box.y1);
    int mx = std::max(4, static_cast<int>(bh * 0.20f));
    int my = std::max(4, static_cast<int>(bh * 0.25f));

    int cx1 = std::clamp(static_cast<int>(std::floor(box.x1)) - mx, 0, cur_roi.w - 1);
    int cy1 = std::clamp(static_cast<int>(std::floor(box.y1)) - my, 0, cur_roi.h - 1);
    int cx2 = std::clamp(static_cast<int>(std::ceil(box.x2)) + mx, cx1 + 1, cur_roi.w);
    int cy2 = std::clamp(static_cast<int>(std::ceil(box.y2)) + my, cy1 + 1, cur_roi.h);

    RgbImage c_cur = crop_rgb(cur_roi, cx1, cy1, cx2, cy2);
    if (c_cur.empty()) return res;

    // Aspect-preserving letterbox resize into [kW x kH]
    float scale = std::min(static_cast<float>(kW) / c_cur.w, static_cast<float>(kH) / c_cur.h);
    int rw = std::clamp(static_cast<int>(std::round(c_cur.w * scale)), 1, kW);
    int rh = std::clamp(static_cast<int>(std::round(c_cur.h * scale)), 1, kH);
    int ox = (kW - rw) / 2;
    int oy = (kH - rh) / 2;

    RgbImage r_cur = resize_rgb_bilinear(c_cur, rw, rh);
    RgbImage r_prev, r_next;
    if (prev_roi && prev_roi->w == cur_roi.w && prev_roi->h == cur_roi.h) {
        r_prev = resize_rgb_bilinear(crop_rgb(*prev_roi, cx1, cy1, cx2, cy2), rw, rh);
    }
    if (next_roi && next_roi->w == cur_roi.w && next_roi->h == cur_roi.h) {
        r_next = resize_rgb_bilinear(crop_rgb(*next_roi, cx1, cy1, cx2, cy2), rw, rh);
    }

    const float inv255 = 1.0f / 255.0f;
    std::vector<uint8_t> y_cur(plane, 0);
    float* t_rgb = res.tensor_6ch.data();
    float* t_edge = t_rgb + 3 * plane;
    float* t_dp = t_rgb + 4 * plane;
    float* t_dn = t_rgb + 5 * plane;
    const bool has_prev = !r_prev.empty();
    const bool has_next = !r_next.empty();
    for (int y = 0; y < rh; ++y) {
        const uint8_t* sr = r_cur.row(y);
        int dy = oy + y;
        if (need_aux) {
            uint8_t* dr = res.rgb_patch.row(dy) + static_cast<size_t>(ox) * 3;
            std::memcpy(dr, sr, static_cast<size_t>(rw) * 3);
        }
        const size_t row_off = static_cast<size_t>(dy) * kW + static_cast<size_t>(ox);
        uint8_t* yrow = y_cur.data() + row_off;
        float* r0 = t_rgb + row_off;
        float* r1 = t_rgb + plane + row_off;
        float* r2 = t_rgb + 2 * plane + row_off;
        const uint8_t* pr = has_prev ? r_prev.row(y) : nullptr;
        const uint8_t* nr = has_next ? r_next.row(y) : nullptr;
        float* pd = t_dp + row_off;
        float* nd = t_dn + row_off;
        for (int x = 0; x < rw; ++x) {
            uint8_t R = sr[x * 3 + 0];
            uint8_t G = sr[x * 3 + 1];
            uint8_t B = sr[x * 3 + 2];
            int yc = (77 * R + 150 * G + 29 * B) >> 8;
            yrow[x] = static_cast<uint8_t>(yc);
            r0[x] = R * inv255;
            r1[x] = G * inv255;
            r2[x] = B * inv255;
            if (has_prev) {
                int yp = (77 * pr[x * 3] + 150 * pr[x * 3 + 1] + 29 * pr[x * 3 + 2]) >> 8;
                uint8_t dp = static_cast<uint8_t>(std::abs(yc - yp));
                pd[x] = dp * inv255;
                if (need_aux) {
                    uint8_t* ar = res.aux_patch.row(dy) + static_cast<size_t>(ox + x) * 3;
                    ar[1] = dp;
                }
            }
            if (has_next) {
                int yn = (77 * nr[x * 3] + 150 * nr[x * 3 + 1] + 29 * nr[x * 3 + 2]) >> 8;
                uint8_t dn = static_cast<uint8_t>(std::abs(yn - yc));
                nd[x] = dn * inv255;
                if (need_aux) {
                    uint8_t* ar = res.aux_patch.row(dy) + static_cast<size_t>(ox + x) * 3;
                    ar[2] = dn;
                }
            }
        }
    }

    for (int y = 1; y + 1 < kH; ++y) {
        const uint8_t* ym = y_cur.data() + static_cast<size_t>(y - 1) * kW;
        const uint8_t* y0 = y_cur.data() + static_cast<size_t>(y) * kW;
        const uint8_t* yp = y_cur.data() + static_cast<size_t>(y + 1) * kW;
        float* te = t_edge + static_cast<size_t>(y) * kW;
        uint8_t* ar = need_aux ? (res.aux_patch.row(y)) : nullptr;
        for (int x = 1; x + 1 < kW; ++x) {
            int gx = -ym[x - 1] + ym[x + 1]
                     - 2 * y0[x - 1] + 2 * y0[x + 1]
                     - yp[x - 1] + yp[x + 1];
            int gy = -ym[x - 1] - 2 * ym[x] - ym[x + 1]
                     + yp[x - 1] + 2 * yp[x] + yp[x + 1];
            uint8_t edge = static_cast<uint8_t>(std::min(255, (std::abs(gx) + std::abs(gy)) >> 2));
            te[x] = edge * inv255;
            if (need_aux) ar[x * 3 + 0] = edge;
        }
    }

    float vw = static_cast<float>(std::max(1, full_video_w));
    float vh = static_cast<float>(std::max(1, full_video_h));
    float full_cy = (roi_y + 0.5f * (box.y1 + box.y2)) / vh;
    float cx_norm = (0.5f * (box.x1 + box.x2)) / std::max(1.0f, static_cast<float>(cur_roi.w));
    // Fast exact 5th-95th percentile luminance contrast on active resized patch (matches Python patch_contrast_norm)
    int hist[256] = {};
    int total_p = rw * rh;
    for (int y = 0; y < rh; ++y) {
        const uint8_t* cr = r_cur.row(y);
        for (int x = 0; x < rw; ++x) {
            hist[rgb_to_y(cr[x * 3], cr[x * 3 + 1], cr[x * 3 + 2])]++;
        }
    }
    int p5 = 0, p95 = 255, acc = 0;
    int t5 = std::max(1, total_p / 20), t95 = std::max(1, (total_p * 19) / 20);
    bool got5 = false;
    for (int v = 0; v < 256; ++v) {
        acc += hist[v];
        if (!got5 && acc >= t5) { p5 = v; got5 = true; }
        if (acc >= t95) { p95 = v; break; }
    }
    res.meta[0] = bh / vh;
    res.meta[1] = bw / vw;
    res.meta[2] = std::clamp(std::log(bw / std::max(bh, 1.0f)) / 4.0f, -1.0f, 1.0f);
    res.meta[3] = std::sin(box.angle_rad);
    res.meta[4] = std::cos(box.angle_rad);
    res.meta[5] = box.rectangularity;
    res.meta[6] = box.score;
    res.meta[7] = full_cy;
    res.meta[8] = std::clamp(std::abs(cx_norm - 0.5f) * 2.0f, 0.0f, 1.0f);
    res.meta[9] = std::clamp((p95 - p5) / 255.0f, 0.0f, 1.0f);
    return res;
}

// Win32 WIC encoder: encodes RGB24 image into PNG or JPEG bytes in memory
inline bool encode_rgb_wic(const RgbImage& img, bool as_jpeg, int jpeg_quality, std::vector<uint8_t>& out_bytes) {
    out_bytes.clear();
    if (img.empty()) return false;

    IWICImagingFactory* factory = nullptr;
    HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
    if (FAILED(hr) || !factory) return false;

    IStream* stream = nullptr;
    hr = CreateStreamOnHGlobal(nullptr, TRUE, &stream);
    if (FAILED(hr) || !stream) {
        factory->Release();
        return false;
    }

    IWICBitmapEncoder* encoder = nullptr;
    hr = factory->CreateEncoder(as_jpeg ? GUID_ContainerFormatJpeg : GUID_ContainerFormatPng, nullptr, &encoder);
    if (SUCCEEDED(hr) && encoder) {
        hr = encoder->Initialize(stream, WICBitmapEncoderNoCache);
        IWICBitmapFrameEncode* frame = nullptr;
        IPropertyBag2* props = nullptr;
        if (SUCCEEDED(hr)) hr = encoder->CreateNewFrame(&frame, &props);
        if (SUCCEEDED(hr) && frame) {
            if (as_jpeg && props) {
                PROPBAG2 opt{};
                opt.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
                VARIANT var;
                VariantInit(&var);
                var.vt = VT_R4;
                var.fltVal = std::clamp(jpeg_quality / 100.0f, 0.1f, 1.0f);
                props->Write(1, &opt, &var);
            }
            hr = frame->Initialize(props);
            if (SUCCEEDED(hr)) hr = frame->SetSize(static_cast<UINT>(img.w), static_cast<UINT>(img.h));
            WICPixelFormatGUID fmt = GUID_WICPixelFormat24bppBGR;
            if (SUCCEEDED(hr)) hr = frame->SetPixelFormat(&fmt);

            // Convert RGB -> BGR buffer for WIC 24bppBGR
            std::vector<uint8_t> bgr(img.data.size());
            for (size_t i = 0; i + 2 < img.data.size(); i += 3) {
                bgr[i + 0] = img.data[i + 2];
                bgr[i + 1] = img.data[i + 1];
                bgr[i + 2] = img.data[i + 0];
            }
            if (SUCCEEDED(hr)) {
                hr = frame->WritePixels(static_cast<UINT>(img.h), static_cast<UINT>(img.w * 3), static_cast<UINT>(bgr.size()), bgr.data());
            }
            if (SUCCEEDED(hr)) hr = frame->Commit();
            frame->Release();
        }
        if (props) props->Release();
        if (SUCCEEDED(hr)) hr = encoder->Commit();
        encoder->Release();
    }

    if (SUCCEEDED(hr)) {
        HGLOBAL hmem = nullptr;
        if (SUCCEEDED(GetHGlobalFromStream(stream, &hmem)) && hmem) {
            SIZE_T sz = GlobalSize(hmem);
            void* ptr = GlobalLock(hmem);
            if (ptr && sz > 0) {
                out_bytes.resize(sz);
                std::memcpy(out_bytes.data(), ptr, sz);
                GlobalUnlock(hmem);
            }
        }
    }

    stream->Release();
    factory->Release();
    return !out_bytes.empty();
}

inline bool save_rgb_png(const RgbImage& img, const std::string& path) {
    std::vector<uint8_t> bytes;
    if (!encode_rgb_wic(img, false, 100, bytes)) return false;
    FILE* f = nullptr;
    if (fopen_s(&f, path.c_str(), "wb") != 0 || !f) return false;
    size_t w = std::fwrite(bytes.data(), 1, bytes.size(), f);
    std::fclose(f);
    return w == bytes.size();
}

} // namespace tpv_ocr
