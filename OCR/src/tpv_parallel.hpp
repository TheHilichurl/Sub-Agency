#pragma once
// Tiny persistent CPU worker pool for intra-process parallel preprocessing (det resize/LUT).
// Worker count is intentionally small (3 workers + caller thread) to keep foreground apps responsive.

#include <algorithm>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <mutex>
#include <thread>
#include <vector>

namespace tpv_ocr {

class TinyPool {
public:
    static TinyPool& get() {
        static TinyPool pool(3);
        return pool;
    }

    int worker_count() const { return static_cast<int>(threads_.size()); }

    // Runs fn(i) for i in [0, n) using the caller thread plus up to 3 workers; blocks until all done.
    // Not reentrant: callers must not invoke parallel_for concurrently or nested.
    void parallel_for(int n, const std::function<void(int)>& fn) {
        if (n <= 0) return;
        if (n == 1 || threads_.empty()) {
            for (int i = 0; i < n; ++i) fn(i);
            return;
        }
        const int use_workers = std::min(n, static_cast<int>(threads_.size()));
        {
            std::lock_guard<std::mutex> lk(mtx_);
            job_ = &fn;
            total_ = n;
            next_ = 0;
            workers_to_run_ = use_workers;
            done_count_ = 0;
            ++gen_;
        }
        cv_.notify_all();
        run_chunk();
        {
            std::unique_lock<std::mutex> lk(mtx_);
            done_cv_.wait(lk, [&]() { return done_count_ >= workers_to_run_; });
            job_ = nullptr;
        }
    }

private:
    explicit TinyPool(int workers) {
        const int hw = static_cast<int>(std::thread::hardware_concurrency());
        int n = std::min(workers, std::max(0, hw - 2));
        threads_.reserve(static_cast<size_t>(n));
        for (int i = 0; i < n; ++i) {
            threads_.emplace_back([this, i]() { worker_main(i); });
        }
    }

    ~TinyPool() {
        {
            std::lock_guard<std::mutex> lk(mtx_);
            stop_ = true;
            ++gen_;
        }
        cv_.notify_all();
        for (auto& th : threads_) th.join();
    }

    void run_chunk() {
        for (;;) {
            int i = -1;
            {
                std::lock_guard<std::mutex> lk(mtx_);
                if (next_ < total_) i = next_++;
                else break;
            }
            (*job_)(i);
        }
    }

    void worker_main(int idx) {
        uint64_t seen_gen = 0;
        for (;;) {
            const std::function<void(int)>* job = nullptr;
            {
                std::unique_lock<std::mutex> lk(mtx_);
                cv_.wait(lk, [&]() { return stop_ || gen_ != seen_gen; });
                if (stop_) return;
                seen_gen = gen_;
                if (idx >= workers_to_run_) continue;
                job = job_;
            }
            (void)job;
            run_chunk();
            {
                std::lock_guard<std::mutex> lk(mtx_);
                ++done_count_;
            }
            done_cv_.notify_all();
        }
    }

    std::vector<std::thread> threads_;
    std::mutex mtx_;
    std::condition_variable cv_;
    std::condition_variable done_cv_;
    const std::function<void(int)>* job_ = nullptr;
    int total_ = 0;
    int next_ = 0;
    int workers_to_run_ = 0;
    int done_count_ = 0;
    uint64_t gen_ = 0;
    bool stop_ = false;
};

} // namespace tpv_ocr
