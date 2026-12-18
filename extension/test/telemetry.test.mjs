import test from "node:test";
import assert from "node:assert/strict";
import { TelemetryRingBuffer, parseClaudeUsagePayload } from "../dist/lib/telemetry.mjs";

test("TelemetryRingBuffer caps at limit and filters by level", () => {
  const buf = new TelemetryRingBuffer(12);
  for (let i = 0; i < 20; i++) {
    buf.push(i % 2 === 0 ? "error" : "info", "bg", `msg-${i}`);
  }
  assert.equal(buf.size(), 12);
  const errs = buf.tail("error", 50);
  assert.equal(errs.length, 6);
  assert.equal(errs[errs.length - 1].message, "msg-18");
});

test("parseClaudeUsagePayload converts utilization to remaining percent", () => {
  const parsed = parseClaudeUsagePayload({
    five_hour: { utilization: 32.4, resets_at: "2026-12-19T12:00:00Z" },
    seven_day: { utilization: 58.0, resets_at: "2026-12-25T00:00:00Z" },
  });
  assert.ok(parsed);
  assert.equal(parsed.session_remaining_percent, 67.6);
  assert.equal(parsed.weekly_remaining_percent, 42);
  assert.equal(parsed.source, "claude_usage_api");
  assert.equal(parseClaudeUsagePayload({}), null);
});
