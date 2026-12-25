import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  detectPlanTier,
  detectQuotaFromDocument,
  parseQuotaFromText,
  parseUsagePageText,
} from "../dist/lib/quotaDetector.mjs";

test("v1.4.2 parseUsagePageText & detectQuotaFromDocument parse real gemini.google.com/usage (EN & VI) without Free/Ultra false-positives", () => {
  const dom = new JSDOM(
    `<!DOCTYPE html>
    <html>
      <body>
        <aside>
          <div>Hili</div>
          <div>Pro</div>
        </aside>
        <main>
          <h1>Usage limits <span>PRO</span></h1>
          <p>Updated just now</p>
          <section>
            <div>Current usage</div>
            <div>5% used</div>
            <div>Resets at 7:38 PM</div>
          </section>
          <section>
            <div>Weekly limit</div>
            <div>5% used</div>
            <div>Resets Dec 22 at 9:38 PM</div>
          </section>
          <section>
            <div>Get 5x more usage with AI Ultra £79.99/month</div>
            <button>Upgrade</button>
          </section>
        </main>
      </body>
    </html>`,
    { url: "https://gemini.google.com/usage" }
  );

  assert.equal(detectPlanTier(dom.window.document), "Gemini Pro");
  const q = detectQuotaFromDocument(dom.window.document);
  assert.equal(q.source, "gemini_usage_page");
  assert.equal(q.plan_tier, "Gemini Pro");
  assert.equal(q.remaining_percent, 95);
  assert.equal(q.weekly_remaining_percent, 95);
  assert.equal(q.status, "OK");
  assert.equal(q.reset_at, "7:38 PM");
  assert.equal(q.weekly_reset_at, "Dec 22 at 9:38 PM");
  assert.ok(q.raw_label.includes("5h: 95% left (5% used)"), `raw_label=${q.raw_label}`);
  assert.ok(q.raw_label.includes("Wk: 95% left (5% used)"), `raw_label=${q.raw_label}`);

  // 0% current used (= 100% 5h left) + 3% weekly used (= 97% Wk left) — BOTH tracked independently!
  const qZero = parseUsagePageText(
    "Usage limits PRO\nCurrent usage\n0% used\nResets at 10:35 PM\nWeekly limit\nResets Dec 24 at 2:35 AM\n3% used"
  );
  assert.ok(qZero);
  assert.equal(qZero.plan_tier, "Gemini Pro");
  assert.equal(qZero.remaining_percent, 100);
  assert.equal(qZero.weekly_remaining_percent, 97);
  assert.equal(qZero.status, "OK");
  assert.equal(qZero.reset_at, "10:35 PM");
  assert.equal(qZero.weekly_reset_at, "Dec 24 at 2:35 AM");

  // Vietnamese UI (live Google Gemini wording: "Hạn mức sử dụng" / "Hạn mức hằng tuần")
  const qVi = parseUsagePageText(
    "Hạn mức sử dụng PRO\nMức sử dụng hiện tại\nĐặt lại lúc 19:39\nĐã sử dụng 1%\nHạn mức hằng tuần\nĐặt lại vào 22 thg 12 lúc 21:39\nĐã sử dụng 4%"
  );
  assert.ok(qVi);
  assert.equal(qVi.plan_tier, "Gemini Pro");
  assert.equal(qVi.remaining_percent, 99);
  assert.equal(qVi.weekly_remaining_percent, 96);
  assert.equal(qVi.reset_at, "19:39");
  assert.equal(qVi.weekly_reset_at, "22 thg 12 lúc 21:39");
  assert.equal(qVi.status, "OK");
  assert.ok(qVi.raw_label.includes("5h: 99% left (1% used)"), `raw_label=${qVi.raw_label}`);
  assert.ok(qVi.raw_label.includes("Wk: 96% left (4% used)"), `raw_label=${qVi.raw_label}`);
});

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

test("v2.4.0 selectModelDetailed + discoverAvailableModels handle Hydrogen->Helium rename, fast_skip, and future renames", async () => {
  const dom = new JSDOM(`<!DOCTYPE html>
    <html>
      <body>
        <bard-mode-switcher>
          <button data-test-id="bard-mode-menu-button">
            Helium High<mat-icon>keyboard_arrow_down</mat-icon>
          </button>
        </bard-mode-switcher>
        <div class="cdk-overlay-container" id="overlay"></div>
      </body>
    </html>`);
  const doc = dom.window.document;
  const picker = doc.querySelector("button[data-test-id='bard-mode-menu-button']");
  const overlay = doc.getElementById("overlay");
  let pickerClicks = 0;

  picker.addEventListener("click", () => {
    pickerClicks++;
    overlay.innerHTML = `
      <div role="menu">
        <button role="menuitem"><div>Auto</div><div>Adapts to your needs</div></button>
        <button role="menuitem" id="opt-he" aria-checked="true"><div>Everyday help</div><div>Helium</div></button>
        <button role="menuitem" id="opt-ne"><div>Deeper analysis</div><div>Neon</div></button>
        <button role="menuitem" aria-haspopup="menu"><div>Thinking level</div><div>High</div></button>
      </div>`;
  });

  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const { normalizeModelKey } = await import("../dist/lib/zeroDomClient.mjs");

  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));

  // 1) Legacy "4 Hydrogen (High)" request matches live "Helium High" button with 0ms fast_skip (0 menu clicks!)
  const fastRes = await adapter.selectModelDetailed("4 Hydrogen (High)");
  assert.equal(fastRes.ok, true);
  assert.equal(fastRes.base_matched, true);
  assert.equal(fastRes.effort_matched, true);
  assert.equal(pickerClicks, 0, "Expected 0ms fast-skip without opening menu when Helium High is active");
  assert.ok(fastRes.diag.includes("fast_skip=already_matched"));

  // 2) Full dynamic menu discovery extracts clean names, subtitles & effort support (ignoring Thinking level row)
  const catalog = await adapter.discoverAvailableModels(true);
  assert.equal(catalog.length, 3);
  assert.equal(catalog[0].name, "Auto");
  assert.equal(catalog[0].tier, "auto");
  assert.equal(catalog[1].name, "Helium");
  assert.equal(catalog[1].subtitle, "Everyday help");
  assert.equal(catalog[1].tier, "fast");
  assert.equal(catalog[1].supports_effort, true);
  assert.ok(catalog[1].aliases.includes("4 Hydrogen"));
  assert.equal(catalog[2].name, "Neon");
  assert.equal(catalog[2].subtitle, "Deeper analysis");
  assert.equal(catalog[2].tier, "pro");

  // 3) Future-proof positional tier fallback: even if Google renames Helium -> Lithium + changes subtitle completely
  picker.innerHTML = `Neon High<mat-icon>keyboard_arrow_down</mat-icon>`;
  overlay.innerHTML = "";
  picker.onclick = null;
  const dom2 = new JSDOM(`<!DOCTYPE html><html><body>
    <bard-mode-switcher><button data-test-id="bard-mode-menu-button">Neon High</button></bard-mode-switcher>
    <div class="cdk-overlay-container" id="overlay"></div>
  </body></html>`);
  const d2 = dom2.window.document;
  const p2 = d2.querySelector("button[data-test-id='bard-mode-menu-button']");
  const ov2 = d2.getElementById("overlay");
  p2.addEventListener("click", () => {
    ov2.innerHTML = `
      <div role="menu">
        <button role="menuitem"><div>Auto</div><div>Adapts to your needs</div></button>
        <button role="menuitem" id="opt-li"><div>Quick assistant</div><div>Lithium</div></button>
        <button role="menuitem" id="opt-ne"><div>Deeper analysis</div><div>Neon</div></button>
        <button role="menuitem" aria-haspopup="menu"><div>Thinking level</div><div>High</div></button>
      </div>`;
    d2.getElementById("opt-li").addEventListener("click", () => {
      p2.innerHTML = `Lithium High`;
      ov2.innerHTML = "";
    });
  });
  const ad2 = new DefaultDomAdapter(d2, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));
  const futureRes = await ad2.selectModelDetailed("4 Hydrogen (High)");
  assert.equal(futureRes.ok, true);
  assert.equal(futureRes.base_matched, true);
  assert.equal(futureRes.active_model, "Lithium High");
  assert.ok(futureRes.discovered_models?.some((m) => m.name === "Lithium" && m.tier === "fast"));

  // 4) Zero-DOM header equivalence across Hydrogen <-> Helium <-> Everyday help
  assert.equal(normalizeModelKey("4 Hydrogen (High)"), "4_hydrogen_high");
  assert.equal(normalizeModelKey("Helium High"), "4_hydrogen_high");
  assert.equal(normalizeModelKey("Helium Cao"), "4_hydrogen_high");
  assert.equal(normalizeModelKey("Everyday help (Medium)"), "4_hydrogen_medium");
});

test("v3.8.0 narrow-window responsive header picker ('Gemini Heli') skips hidden 0x0 composer pill and switches to Neon (High)", async () => {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <header>
      <button id="hdr-picker" aria-haspopup="menu">Gemini Heli</button>
    </header>
    <div class="input-area-container">
      <bard-mode-switcher><button id="hidden-composer-picker" data-test-id="bard-mode-menu-button">Heli</button></bard-mode-switcher>
    </div>
    <div class="cdk-overlay-container" id="overlay"></div>
  </body></html>`);
  const doc = dom.window.document;
  doc.body.getBoundingClientRect = () => ({ width: 640, height: 720, left: 0, top: 0, right: 640, bottom: 720 });
  const hiddenBtn = doc.getElementById("hidden-composer-picker");
  hiddenBtn.getBoundingClientRect = () => ({ width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 });
  const hdrBtn = doc.getElementById("hdr-picker");
  hdrBtn.getBoundingClientRect = () => ({ width: 120, height: 32, left: 48, top: 12, right: 168, bottom: 44 });

  const overlay = doc.getElementById("overlay");
  let hiddenClicks = 0;
  hiddenBtn.addEventListener("click", () => { hiddenClicks += 1; });
  hdrBtn.addEventListener("click", () => {
    overlay.innerHTML = `
      <div role="menu">
        <button role="menuitem" id="opt-heli"><div>Everyday help</div><div>Heli</div></button>
        <button role="menuitem" id="opt-neon"><div>Deeper analysis</div><div>Neon</div></button>
        <button role="menuitem" aria-haspopup="menu" id="opt-think"><div>Thinking level</div><div>High</div></button>
      </div>`;
    doc.getElementById("opt-neon").addEventListener("click", () => {
      hdrBtn.textContent = "Gemini Neon High";
      overlay.innerHTML = "";
    });
  });

  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));
  const res = await adapter.selectModelDetailed("Neon (High)");
  assert.equal(hiddenClicks, 0, "Must NEVER click hidden 0x0 composer pill when visible header picker exists!");
  assert.equal(res.ok, true, `Expected narrow-window switch ok, diag=${res.diag}`);
  assert.equal(res.base_matched, true);
  assert.equal(res.active_model, "Gemini Neon High");
});

test("v4.0.0 selectModelDetailed switching FROM Tự động (Auto) TO Neon (High) waits for Angular repaint instead of false-downgrading at 80ms", async () => {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <div class="input-area-container">
      <bard-mode-switcher><button id="picker" data-test-id="bard-mode-menu-button">Tự động</button></bard-mode-switcher>
    </div>
    <div class="cdk-overlay-container" id="overlay"></div>
  </body></html>`, { url: "https://gemini.google.com/app" });
  const doc = dom.window.document;
  const picker = doc.getElementById("picker");
  const overlay = doc.getElementById("overlay");

  picker.addEventListener("click", () => {
    overlay.innerHTML = `
      <div role="menu" class="mat-mdc-menu-panel">
        <button role="menuitem" id="opt-auto">Tự động Thích ứng với nhu cầu của bạn</button>
        <button role="menuitem" id="opt-neon">Phân tích sâu Neon</button>
        <button role="menuitem" id="opt-think">Cấp độ tư duy</button>
      </div>`;
    doc.getElementById("opt-neon").addEventListener("click", () => {
      // Simulate real Angular ~200ms repaint lag (picker still reads "Tự động" at 80ms!)
      setTimeout(() => {
        picker.textContent = "Neon";
        overlay.innerHTML = "";
      }, 200);
    });
    doc.getElementById("opt-think").addEventListener("click", () => {
      const sub = doc.createElement("div");
      sub.setAttribute("role", "menu");
      sub.innerHTML = `<button role="menuitemradio" id="eff-high">Cao Cực kỳ kỹ lưỡng</button>`;
      overlay.appendChild(sub);
      doc.getElementById("eff-high").addEventListener("click", () => {
        picker.textContent = "Neon Cao";
        overlay.innerHTML = "";
      });
    });
  });

  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));
  const res = await adapter.selectModelDetailed("Neon (High)");
  assert.equal(res.downgraded_to_auto, undefined, `Must NOT false-downgrade when starting on Tự động, diag=${res.diag}`);
  assert.equal(res.ok, true, `Expected Auto -> Neon (High) ok, diag=${res.diag}`);
  assert.equal(res.base_matched, true);
  assert.equal(res.effort_matched, true);
  assert.equal(res.active_model, "Neon Cao");
});
