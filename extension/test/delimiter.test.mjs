import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkerPrompt,
  parseWorkerResponse,
  computeSha256Hex,
} from "../dist/lib/delimiter.mjs";

test("buildWorkerPrompt embeds contract, job_id, nonce, and instruction body", () => {
  const prompt = buildWorkerPrompt("job_123", "bbx_deadbeef", "Analyze src/app.ts");
  assert.ok(prompt.includes("[SYSTEM EXECUTION CONTRACT — BLINDBOX WORKER]"));
  assert.ok(prompt.includes('<blindbox_out job_id="job_123" nonce="bbx_deadbeef">'));
  assert.ok(prompt.includes('<blindbox_summary nonce="bbx_deadbeef">'));
  assert.ok(prompt.includes('<blindbox_error job_id="job_123" nonce="bbx_deadbeef" code="MISSING_CONTEXT">'));
  assert.ok(prompt.endsWith("[TASK INSTRUCTION]\nAnalyze src/app.ts"));
});

test("parseWorkerResponse extracts valid output + summary and rejects mismatched nonce/job_id", () => {
  const raw = `Preamble ignored
<blindbox_out job_id="job_123" nonce="bbx_11223344">
export const ok = true;
</blindbox_out>
<blindbox_summary nonce="bbx_11223344">
- Added ok flag
</blindbox_summary>`;

  const parsed = parseWorkerResponse(raw, "job_123", "bbx_11223344");
  assert.equal(parsed.kind, "success");
  assert.equal(parsed.artifact, "export const ok = true;");
  assert.equal(parsed.summary, "- Added ok flag");

  const wrongNonce = parseWorkerResponse(raw, "job_123", "bbx_99999999");
  assert.equal(wrongNonce.kind, "incomplete");

  const wrongJob = parseWorkerResponse(raw, "job_other", "bbx_11223344");
  assert.equal(wrongJob.kind, "incomplete");
});

test("parseWorkerResponse handles blindbox_error MISSING_CONTEXT", () => {
  const raw = `<blindbox_error job_id="job_456" nonce="bbx_aabbccdd" code="MISSING_CONTEXT">
Missing src/types.ts
</blindbox_error>`;

  const parsed = parseWorkerResponse(raw, "job_456", "bbx_aabbccdd");
  assert.equal(parsed.kind, "error");
  assert.equal(parsed.code, "MISSING_CONTEXT");
  assert.equal(parsed.detail, "Missing src/types.ts");
});

test("computeSha256Hex matches standard SHA-256 vector", async () => {
  const hash = await computeSha256Hex("hello world");
  assert.equal(
    hash,
    "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
  );
});
