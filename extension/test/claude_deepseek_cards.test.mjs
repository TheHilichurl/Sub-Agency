import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { DefaultDomAdapter, extractCatalogFromMenuItems } from "../dist/lib/domAdapter.mjs";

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
