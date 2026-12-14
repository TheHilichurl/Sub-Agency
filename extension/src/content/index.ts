// Content script skeleton for Phase 2; full DOM Adapter, Delimiter Framing & Completion Detector added in Phase 3.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "GET_HEAP_METRICS") {
    const perf = performance as Performance & {
      memory?: { usedJSHeapSize: number };
    };
    const heapMb = perf.memory
      ? Math.round((perf.memory.usedJSHeapSize / (1024 * 1024)) * 100) / 100
      : null;
    sendResponse({ heap_mb: heapMb });
    return false;
  }
  return false;
});
