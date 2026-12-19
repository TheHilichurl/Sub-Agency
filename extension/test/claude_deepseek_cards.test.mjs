import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { DefaultDomAdapter, extractCatalogFromMenuItems, compileSelectorProfile } from "../dist/lib/domAdapter.mjs";
import { injectAndSubmitPrompt } from "../dist/lib/contentPipeline.mjs";
import { readFileSync } from "node:fs";

test("v3.2.0 Claude menu sanitizer strips promo/upsell/submenu junk and extracts clean models", () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div role="menu">
        <div role="menuitemradio" aria-checked="true"><div>Sonnet 5.5 Medium</div><div>Balanced coding &amp; reasoning</div></div>
        <div role="menuitemradio"><div>Haiku 5.5</div><div>Fastest for quick answers</div></div>
        <div role="menuitem"><div>Effort</div><div>Medium</div></div>
        <div role="menuitem"><div>More models</div><div>Low · Medium · High</div></div>
        <a href="https://claude.ai/upgrade" target="_blank">(opens in new tab) Fable is included in Max and Ultra plans</a>
        <div role="menuitem"><div>Pro For complex work and everyday tasks</div><div>Upgrade Opus 5.5</div></div>
        <div role="menuitem"><div>Fable 5.2</div><div>Pro, Max, or Ultra · For your toughest challenges</div></div>
      </div>
    </body></html>`,
    { url: "https://claude.ai/new" }
  );
  const doc = dom.window.document;
  const items = Array.from(doc.querySelectorAll('[role="menuitem"], [role="menuitemradio"], a'));
  const { models, hasThinkingSubmenu } = extractCatalogFromMenuItems(items, "claude");
  assert.equal(hasThinkingSubmenu, true);
  const names = models.map((m) => m.name);
  assert.ok(names.includes("Sonnet 5.5"), `Expected Sonnet 5.5 in ${names}`);
  assert.ok(names.includes("Haiku 5.5"), `Expected Haiku 5.5 in ${names}`);
  assert.ok(!names.some((n) => /opens in new tab|more models|^effort$|for complex work/i.test(n)), `Polluted names found: ${names}`);
  const fable = models.find((m) => m.name === "Fable 5.2");
  if (fable) assert.equal(fable.locked, true);
});

test("v3.2.0 DeepSeek toggles both DeepThink (R1) and Web Search buttons", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <textarea placeholder="Message DeepSeek"></textarea>
        <button id="dt" aria-pressed="false">DeepThink</button>
        <button id="srch" aria-pressed="false">Search</button>
      </main>
    </body></html>`,
    { url: "https://chat.deepseek.com/" }
  );
  const doc = dom.window.document;
  const dt = doc.getElementById("dt");
  const srch = doc.getElementById("srch");
  dt.addEventListener("click", () => {
    dt.setAttribute("aria-pressed", dt.getAttribute("aria-pressed") === "true" ? "false" : "true");
  });
  srch.addEventListener("click", () => {
    srch.setAttribute("aria-pressed", srch.getAttribute("aria-pressed") === "true" ? "false" : "true");
  });

  const adapter = new DefaultDomAdapter(doc);
  const res = await adapter.selectModelDetailed("DeepSeek R1 (Search)");
  assert.equal(res.ok, true);
  assert.equal(dt.getAttribute("aria-pressed"), "true");
  assert.equal(srch.getAttribute("aria-pressed"), "true");
  assert.equal(res.verified_effort, "Search");
});

test("v3.3.0 DeepSeek React textarea valueTracker injection, SVG div[role=button] submit & ds-markdown extraction", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <div class="ds-markdown"><p>OK_DEEPSEEK</p></div>
        <div class="ds-wrapper">
          <textarea placeholder="Message DeepSeek"></textarea>
          <div class="ds-actions">
            <div id="dt" role="button">DeepThink</div>
            <div id="srch" role="button">Search</div>
            <div id="send" role="button" aria-disabled="true"><svg><path d="M12 4L4 12"/></svg></div>
          </div>
        </div>
      </main>
    </body></html>`,
    { url: "https://chat.deepseek.com/" }
  );
  const doc = dom.window.document;
  const ta = doc.querySelector("textarea");
  const sendBtn = doc.getElementById("send");
  let trackerCleared = false;
  ta._valueTracker = {
    setValue(v) {
      if (v === "") trackerCleared = true;
    },
  };
  let reactStateValue = "";
  ta.addEventListener("input", () => {
    reactStateValue = ta.value;
    if (trackerCleared && reactStateValue.trim().length > 0) {
      sendBtn.setAttribute("aria-disabled", "false");
    }
  });
  let submittedText = "";
  sendBtn.addEventListener("click", () => {
    if (sendBtn.getAttribute("aria-disabled") === "true") return;
    submittedText = reactStateValue;
    ta.value = "";
  });

  const cfg = JSON.parse(readFileSync(new URL("../selectors.json", import.meta.url), "utf8"));
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(cfg));
  await injectAndSubmitPrompt(adapter, "Hello DeepSeek!", dom.window);
  assert.equal(trackerCleared, true);
  assert.equal(submittedText, "Hello DeepSeek!");
  assert.match(adapter.getLatestResponseText(), /OK_DEEPSEEK/);
});

test("v3.3.0 Claude ProseMirror injection, Send button discrimination & response extraction", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <div data-testid="assistant-message" class="font-claude-response"><p>OK_CLAUDE</p></div>
        <fieldset>
          <div class="ProseMirror is-empty" contenteditable="true" data-testid="chat-input"><p><br></p></div>
          <button type="button" aria-label="Attach files">+</button>
          <button id="claude-send" type="button" aria-label="Send message" disabled>Send</button>
        </fieldset>
      </main>
    </body></html>`,
    { url: "https://claude.ai/new" }
  );
  const doc = dom.window.document;
  const editor = doc.querySelector(".ProseMirror");
  const sendBtn = doc.getElementById("claude-send");
  let clickedSend = false;
  editor.addEventListener("input", () => {
    if ((editor.textContent || "").trim().length > 0) {
      sendBtn.disabled = false;
    }
  });
  sendBtn.addEventListener("click", () => {
    clickedSend = true;
    editor.innerHTML = "<p><br></p>";
  });

  const cfg = JSON.parse(readFileSync(new URL("../selectors.json", import.meta.url), "utf8"));
  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(cfg));
  await injectAndSubmitPrompt(adapter, "Line 1\nLine 2", dom.window);
  assert.equal(clickedSend, true);
  assert.match(adapter.getLatestResponseText(), /OK_CLAUDE/);
});

test("v3.3.0 Gemini switches cleanly from Neon to Helium (High) and verifies base_matched", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div class="input-area-container">
        <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
        <button id="picker" data-test-id="bard-mode-menu-button">Neon Medium</button>
      </div>
      <div class="cdk-overlay-container"></div>
    </body></html>`,
    { url: "https://gemini.google.com/app" }
  );
  const doc = dom.window.document;
  const picker = doc.getElementById("picker");
  const overlay = doc.querySelector(".cdk-overlay-container");
  let curBase = "Neon";
  let curEff = "Medium";
  const mountMenu = () => {
    overlay.innerHTML = `
      <div role="menu">
        <button role="menuitemradio" aria-checked="${curBase === "Auto"}"><span>Auto</span><span>Adapts to your needs</span></button>
        <button id="opt-fast" role="menuitemradio" aria-checked="${curBase === "Helium"}"><span>Helium</span><span>Everyday help</span></button>
        <button id="opt-pro" role="menuitemradio" aria-checked="${curBase === "Neon"}"><span>Neon</span><span>Deeper analysis</span></button>
        <button id="opt-think" role="menuitem" aria-haspopup="menu"><span>Thinking level</span><span>${curEff}</span></button>
        <button id="eff-low" role="menuitemradio" aria-checked="${curEff === "Low"}"><span>Low</span></button>
        <button id="eff-med" role="menuitemradio" aria-checked="${curEff === "Medium"}"><span>Medium</span></button>
        <button id="eff-high" role="menuitemradio" aria-checked="${curEff === "High"}"><span>High</span></button>
      </div>
    `;
    doc.getElementById("opt-fast").onclick = () => {
      curBase = "Helium";
      picker.textContent = `${curBase} ${curEff}`;
    };
    doc.getElementById("opt-pro").onclick = () => {
      curBase = "Neon";
      picker.textContent = `${curBase} ${curEff}`;
    };
    doc.getElementById("eff-high").onclick = () => {
      curEff = "High";
      picker.textContent = `${curBase} ${curEff}`;
      overlay.innerHTML = "";
    };
  };
  picker.onclick = mountMenu;

  const adapter = new DefaultDomAdapter(doc);
  const res = await adapter.selectModelDetailed("Helium (High)");
  assert.equal(res.ok, true);
  assert.equal(res.base_matched, true);
  assert.equal(res.effort_matched, true);
  assert.equal(res.active_model, "Helium High");
});

test("v3.4.0 Claude extractor strips 'Claude responded:' & hh:mm timestamps, DeepSeek strips .ds-think-content, and Heli Cao resolves to fast tier", async () => {
  const { extractResponsePreservingCode } = await import("../dist/lib/domAdapter.mjs");
  const claudeDom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div class="font-claude-response">
        <div class="sr-only">Claude responded: Tôi là Claude!</div>
        <div class="standard-markdown"><p>Tôi là Claude, một mô hình AI do Anthropic phát triển.</p></div>
        <time>5:57 AM</time><span>6:05 AM</span>
      </div>
    </body></html>`,
    { url: "https://claude.ai/chat/123" }
  );
  const claudeRoot = claudeDom.window.document.querySelector(".font-claude-response");
  const cleanedClaude = extractResponsePreservingCode(claudeRoot);
  assert.ok(!cleanedClaude.includes("Claude responded:"), `Must strip Claude responded header: ${cleanedClaude}`);
  assert.ok(!cleanedClaude.includes("5:57 AM") && !cleanedClaude.includes("6:05 AM"), `Must strip trailing timestamps: ${cleanedClaude}`);
  assert.ok(cleanedClaude.includes("Anthropic"), `Must preserve real Claude body: ${cleanedClaude}`);

  const dsDom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div class="ds-message">
        <div class="ds-think-content"><p>Internal chain of thought...</p></div>
        <div class="ds-markdown"><p>Tôi là DeepSeek V3.</p></div>
      </div>
    </body></html>`,
    { url: "https://chat.deepseek.com/" }
  );
  const dsRoot = dsDom.window.document.querySelector(".ds-message");
  const cleanedDs = extractResponsePreservingCode(dsRoot);
  assert.ok(!cleanedDs.includes("Internal chain of thought"), `Must strip .ds-think-content: ${cleanedDs}`);
  assert.equal(cleanedDs.trim(), "Tôi là DeepSeek V3.");

  // Heli Cao (truncated Vietnamese label on Gemini Web) must match Helium (High)
  const gemDom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <button id="picker" data-test-id="bard-mode-menu-button">Heli Cao</button>
    </body></html>`,
    { url: "https://gemini.google.com/app" }
  );
  const gemAdapter = new DefaultDomAdapter(gemDom.window.document);
  const gemRes = await gemAdapter.selectModelDetailed("Helium (High)");
  assert.equal(gemRes.ok, true, "Heli Cao should match Helium (High) without menu reopen");
  assert.equal(gemRes.base_matched, true);
  assert.equal(gemRes.effort_matched, true);
});
