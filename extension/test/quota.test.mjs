import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  detectPlanTier,
  detectQuotaFromDocument,
  parseQuotaFromText,
} from "../dist/lib/quotaDetector.mjs";

test("parseQuotaFromText detects EN exhausted message and reset time", () => {
  const q = parseQuotaFromText(
    "You've reached your usage limit for Gemini Pro. Resets at 14:30 PM.",
    "Gemini Pro"
  );
  assert.ok(q);
  assert.equal(q.status, "EXHAUSTED");
  assert.equal(q.remaining_percent, 0);
  assert.equal(q.remaining_requests, 0);
  assert.equal(q.reset_at, "14:30 PM");
  assert.equal(q.plan_tier, "Gemini Pro");
  assert.equal(q.source, "dom_signal");
});

test("parseQuotaFromText detects VI exhausted message and reset time", () => {
  const q = parseQuotaFromText(
    "Bạn đã đạt đến giới hạn sử dụng. Đặt lại lúc 22:00 hôm nay.",
    "Gemini Free"
  );
  assert.ok(q);
  assert.equal(q.status, "EXHAUSTED");
  assert.equal(q.remaining_percent, 0);
  assert.equal(q.reset_at, "22:00 hôm nay");
});

test("parseQuotaFromText parses percentage and ratios (used vs remaining)", () => {
  const pct = parseQuotaFromText("20% remaining");
  assert.ok(pct);
  assert.equal(pct.status, "LOW");
  assert.equal(pct.remaining_percent, 20);

  const usedRatio = parseQuotaFromText("45/50 prompts used");
  assert.ok(usedRatio);
  assert.equal(usedRatio.remaining_requests, 5);
  assert.equal(usedRatio.limit_requests, 50);
  assert.equal(usedRatio.remaining_percent, 10);
  assert.equal(usedRatio.status, "LOW");

  const remRatio = parseQuotaFromText("42/50 lượt còn lại");
  assert.ok(remRatio);
  assert.equal(remRatio.remaining_requests, 42);
  assert.equal(remRatio.limit_requests, 50);
  assert.equal(remRatio.remaining_percent, 84);
  assert.equal(remRatio.status, "OK");
});

test("detectQuotaFromDocument detects banner and tier, ignoring assistant response code", () => {
  const dom = new JSDOM(`<!DOCTYPE html>
    <html>
      <body>
        <header>
          <button aria-label="Gemini Advanced tier">Gemini Advanced</button>
        </header>
        <main>
          <infinite-scroller class="chat-history">
            <model-response>
              <message-content>
                <div role="alert">You've reached your limit (inside model response — must ignore!)</div>
              </message-content>
            </model-response>
          </infinite-scroller>
        </main>
      </body>
    </html>`);

  assert.equal(detectPlanTier(dom.window.document), "Gemini Advanced");

  const cleanQuota = detectQuotaFromDocument(dom.window.document);
  assert.equal(cleanQuota.status, "OK");
  assert.equal(cleanQuota.source, "dom_clean");
  assert.equal(cleanQuota.plan_tier, "Gemini Advanced");

  // Add a real top-level quota banner outside model-response
  const banner = dom.window.document.createElement("div");
  banner.setAttribute("role", "status");
  banner.textContent = "4 prompts remaining. Resets in 2 hours.";
  dom.window.document.body.appendChild(banner);

  const detected = detectQuotaFromDocument(dom.window.document);
  assert.equal(detected.status, "LOW");
  assert.equal(detected.remaining_requests, 4);
  assert.equal(detected.reset_at, "2 hours");
  assert.equal(detected.source, "dom_signal");
});

test("selectModel switches Gemini model picker and reports active_model", async () => {
  const dom = new JSDOM(`<!DOCTYPE html>
    <html>
      <body>
        <bard-mode-switcher>
          <button data-test-id="bard-mode-menu-button">2.5 Flash</button>
        </bard-mode-switcher>
        <div role="menu">
          <div role="menuitem" id="opt-flash">2.5 Flash</div>
          <div role="menuitem" id="opt-pro">2.5 Pro</div>
        </div>
      </body>
    </html>`);
  const doc = dom.window.document;
  const picker = doc.querySelector("button[data-test-id='bard-mode-menu-button']");
  const proOpt = doc.getElementById("opt-pro");
  proOpt.addEventListener("click", () => {
    picker.textContent = "2.5 Pro";
  });

  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));
  assert.equal(adapter.getActiveModelName(), "2.5 Flash");

  const switched = await adapter.selectModel("Gemini 2.5 Pro");
  assert.equal(switched, true);
  assert.equal(adapter.getActiveModelName(), "2.5 Pro");

  const q = detectQuotaFromDocument(doc);
  assert.equal(q.active_model, "2.5 Pro");
});

test("selectModel supports Neon High, Neon Low, and Carbon tiers accurately", async () => {
  const dom = new JSDOM(`<!DOCTYPE html>
    <html>
      <body>
        <bard-mode-switcher>
          <button data-test-id="bard-mode-menu-button">Gemini 4 Neon (Low)</button>
        </bard-mode-switcher>
        <div role="menu">
          <div role="menuitem" id="opt-neon-low">Gemini 4 Neon (Low)</div>
          <div role="menuitem" id="opt-neon-high">Gemini 4 Neon (High)</div>
          <div role="menuitem" id="opt-carbon">Gemini 4 Carbon</div>
        </div>
      </body>
    </html>`);
  const doc = dom.window.document;
  const picker = doc.querySelector("button[data-test-id='bard-mode-menu-button']");
  doc.getElementById("opt-neon-high").addEventListener("click", () => {
    picker.textContent = "Gemini 4 Neon (High)";
  });
  doc.getElementById("opt-carbon").addEventListener("click", () => {
    picker.textContent = "Gemini 4 Carbon";
  });

  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));

  assert.equal(await adapter.selectModel("Neon High"), true);
  assert.equal(adapter.getActiveModelName(), "Gemini 4 Neon (High)");

  assert.equal(await adapter.selectModel("Carbon"), true);
  assert.equal(adapter.getActiveModelName(), "Gemini 4 Carbon");
});

test("selectModel supports 2-step Gemini 4 UI (Deeper analysis 4 Neon + Thinking level High)", async () => {
  const dom = new JSDOM(`<!DOCTYPE html>
    <html>
      <body>
        <bard-mode-switcher>
          <button data-test-id="bard-mode-menu-button">Auto</button>
        </bard-mode-switcher>
        <div class="cdk-overlay-container" id="overlay"></div>
      </body>
    </html>`);
  const doc = dom.window.document;
  const picker = doc.querySelector("button[data-test-id='bard-mode-menu-button']");
  const overlay = doc.getElementById("overlay");
  let selectedModelText = "Auto";
  let selectedLevel = "Low";

  function openMainMenu() {
    overlay.innerHTML = `
      <div role="menu">
        <div role="menuitem" id="m-auto">Auto Adapts to your needs</div>
        <div role="menuitem" id="m-hydro">Everyday help 4 Hydrogen</div>
        <div role="menuitem" id="m-neon">Deeper analysis New 4 Neon</div>
        <div role="menuitem" id="m-level">Thinking level ${selectedLevel}</div>
      </div>`;
    doc.getElementById("m-hydro").addEventListener("click", () => {
      selectedModelText = "4 Hydrogen";
      picker.textContent = selectedModelText;
      overlay.innerHTML = "";
    });
    doc.getElementById("m-neon").addEventListener("click", () => {
      selectedModelText = `4 Neon (${selectedLevel})`;
      picker.textContent = selectedModelText;
    });
    doc.getElementById("m-level").addEventListener("click", () => {
      overlay.innerHTML = `
        <div role="menu">
          <div role="menuitemradio" id="lvl-low">Low Fast and efficient</div>
          <div role="menuitemradio" id="lvl-med">Medium Balanced depth</div>
          <div role="menuitemradio" id="lvl-high">High Extra thorough</div>
        </div>`;
      doc.getElementById("lvl-high").addEventListener("click", () => {
        selectedLevel = "High";
        selectedModelText = "4 Neon (High)";
        picker.textContent = selectedModelText;
        overlay.innerHTML = "";
      });
    });
  }

  picker.addEventListener("click", openMainMenu);

  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));

  assert.equal(await adapter.selectModel("4 Neon (High)"), true);
  assert.equal(selectedModelText, "4 Neon (High)");
  assert.equal(selectedLevel, "High");
  assert.equal(adapter.getActiveModelName(), "4 Neon (High)");
});

test("model picker ignores header Gemini logo button and strips Material icon ligatures", async () => {
  const dom = new JSDOM(`<!DOCTYPE html>
    <html>
      <body>
        <header>
          <button aria-label="Gemini">GeminiHydrogen</button>
        </header>
        <main>
          <bard-mode-switcher>
            <button data-test-id="bard-mode-menu-button">
              <span>Neon</span>
              <mat-icon aria-hidden="true">keyboard_arrow_down</mat-icon>
            </button>
          </bard-mode-switcher>
        </main>
      </body>
    </html>`);
  const doc = dom.window.document;
  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));

  assert.equal(adapter.getActiveModelName(), "Neon");
  const quota = detectQuotaFromDocument(doc);
  assert.equal(quota.active_model, "Neon");
});

test("selectModelDetailed switches from Hydrogen (with mat-icon) to 4 Neon (High) via Thinking level submenu", async () => {
  const dom = new JSDOM(`<!DOCTYPE html>
    <html>
      <body>
        <header>
          <button aria-label="Gemini">Gemini</button>
        </header>
        <bard-mode-switcher>
          <button data-test-id="bard-mode-menu-button">
            Hydrogen<mat-icon>keyboard_arrow_down</mat-icon>
          </button>
        </bard-mode-switcher>
        <div class="cdk-overlay-container" id="overlay"></div>
      </body>
    </html>`);
  const doc = dom.window.document;
  const picker = doc.querySelector("button[data-test-id='bard-mode-menu-button']");
  const overlay = doc.getElementById("overlay");
  let selectedLevel = "Low";

  picker.addEventListener("click", () => {
    overlay.innerHTML = `
      <div role="menu">
        <button role="menuitem" id="m-hydro">Everyday help 4 Hydrogen</button>
        <button role="menuitem" id="m-neon">Deeper analysis 4 Neon</button>
        <button role="menuitem" id="m-level">Thinking level ${selectedLevel}<mat-icon>chevron_right</mat-icon></button>
      </div>`;
    doc.getElementById("m-neon").addEventListener("click", () => {
      picker.innerHTML = `4 Neon<mat-icon>keyboard_arrow_down</mat-icon>`;
    });
    doc.getElementById("m-level").addEventListener("click", () => {
      overlay.innerHTML = `
        <div role="menu">
          <div role="menuitemradio" id="lvl-low">Low Fast and efficient</div>
          <div role="menuitemradio" id="lvl-med">Medium Balanced depth</div>
          <div role="menuitemradio" id="lvl-high">High Extra thorough</div>
        </div>`;
      doc.getElementById("lvl-high").addEventListener("click", () => {
        selectedLevel = "High";
        overlay.innerHTML = "";
      });
    });
  });

  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));
  assert.equal(adapter.getActiveModelName(), "Hydrogen");

  const res = await adapter.selectModelDetailed("4 Neon (High)");
  assert.equal(res.ok, true);
  assert.equal(res.picker_found, true);
  assert.equal(res.base_matched, true);
  assert.equal(res.effort_matched, true);
  assert.equal(res.verified_effort, "High");
  assert.equal(res.active_model, "4 Neon");
  assert.equal(selectedLevel, "High");
});

test("selectModelDetailed supports Vietnamese Gemini 4 UI with pre-mounted upload menu items", async () => {
  const dom = new JSDOM(`<!DOCTYPE html>
    <html>
      <body>
        <bard-mode-switcher>
          <button data-test-id="bard-mode-menu-button">
            Hydrogen<mat-icon>keyboard_arrow_down</mat-icon>
          </button>
        </bard-mode-switcher>
        <div class="cdk-overlay-container" id="overlay">
          <div role="menu">
            <button role="menuitem">Tải tệp lên</button>
            <button role="menuitem"></button>
            <button role="menuitem">Thêm từ Drive</button>
          </div>
        </div>
      </body>
    </html>`);
  const doc = dom.window.document;
  const picker = doc.querySelector("button[data-test-id='bard-mode-menu-button']");
  const overlay = doc.getElementById("overlay");
  let selectedLevel = "Thấp";

  picker.addEventListener("click", () => {
    overlay.innerHTML = `
      <div role="menu">
        <button role="menuitem">Tải tệp lên</button>
        <button role="menuitem">Thêm từ Drive</button>
        <button role="menuitem" id="vi-hydro">Trợ giúp hằng ngày 4 Hydrogen</button>
        <button role="menuitem" id="vi-neon">Phân tích chuyên sâu 4 Neon</button>
        <button role="menuitem" id="vi-level">Mức độ tư duy ${selectedLevel}<mat-icon>chevron_right</mat-icon></button>
      </div>`;
    doc.getElementById("vi-neon").addEventListener("click", () => {
      picker.innerHTML = `4 Neon<mat-icon>keyboard_arrow_down</mat-icon>`;
    });
    doc.getElementById("vi-level").addEventListener("click", () => {
      overlay.innerHTML = `
        <div role="menu">
          <div role="menuitemradio" id="vi-low">Thấp Nhanh và hiệu quả</div>
          <div role="menuitemradio" id="vi-med">Trung bình Độ sâu cân bằng</div>
          <div role="menuitemradio" id="vi-high">Cao Kỹ lưỡng hơn</div>
        </div>`;
      doc.getElementById("vi-high").addEventListener("click", () => {
        selectedLevel = "Cao";
        picker.innerHTML = `Neon High<mat-icon>keyboard_arrow_down</mat-icon>`;
        overlay.innerHTML = "";
      });
    });
  });

  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));
  const res = await adapter.selectModelDetailed("4 Neon (High)");
  assert.equal(res.ok, true);
  assert.equal(res.base_matched, true);
  assert.equal(res.effort_matched, true);
  assert.equal(res.verified_effort, "High");
  assert.equal(res.active_model, "Neon High");
  assert.equal(selectedLevel, "Cao");
});
