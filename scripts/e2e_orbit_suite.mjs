import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const PIPE_PATH = "\\\\.\\pipe\\blindbox_bridge_mcp";
const WS_ROOT = process.cwd();

function callOrbitPipe(method, params = {}, timeoutMs = 300000, onProgress = null) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(PIPE_PATH);
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`Timeout calling ${method} after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    sock.on("connect", () => {
      sock.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "blindbox/session_init",
          params: {
            workspace_root: WS_ROOT,
            stream_progress: Boolean(onProgress),
          },
        }) + "\n"
      );
      const req = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: method,
          arguments: params,
        },
      };
      sock.write(JSON.stringify(req) + "\n");
    });

    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if ((msg.method === "blindbox/progress" || msg.method === "notifications/progress") && onProgress) {
          onProgress(msg.params || {});
          continue;
        }
        if (msg.id === 1 && !settled) {
          settled = true;
          clearTimeout(timer);
          sock.end();
          if (msg.error) {
            reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            return;
          }
          const txt = msg.result?.content?.[0]?.text;
          if (msg.result?.isError) {
            reject(new Error(String(txt || "Tool returned error")));
            return;
          }
          if (typeof txt === "string") {
            try {
              resolve(JSON.parse(txt));
            } catch {
              resolve({ raw: txt });
            }
          } else {
            resolve(msg.result);
          }
        }
      }
    });

    sock.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

function readOutput(job) {
  try {
    if (job?.output_ref && fs.existsSync(job.output_ref)) {
      return fs.readFileSync(job.output_ref, "utf8");
    }
  } catch {}
  return job?.summary_preview || "";
}

async function runSuite() {
  const report = {
    version: "1.0.0",
    timestamp: new Date().toISOString(),
    cases: [],
  };

  console.log("=== OrbitAgents v1.0.0 Tier-3 Live Chrome E2E Suite ===");
  const capsBefore = await callOrbitPipe("list_capabilities", {}, 10000);
  console.log(
    `Daemon v${capsBefore.app_version} | slots=${capsBefore.total_slots} | idle=${capsBefore.idle} | auto_verify=${capsBefore.auto_verify_edits} | safe_gate=${capsBefore.safe_cmd_gate}`
  );
  assert.equal(capsBefore.app_version, "1.0.0", `Expected daemon 1.0.0, got ${capsBefore.app_version}`);
  assert.equal(capsBefore.zero_dom_mode, true, `Expected zero_dom_mode default ON, got ${capsBefore.zero_dom_mode}`);
  assert.ok(capsBefore.total_slots >= 2, `Need >= 2 Chrome slots for E2E, found ${capsBefore.total_slots}`);

  const savedCfg = {
    orchestrator_model: capsBefore.orchestrator_model || "4 Neon",
    orchestrator_effort: capsBefore.orchestrator_effort || "High",
    worker_model: capsBefore.worker_model || "4 Hydrogen",
    worker_effort: capsBefore.worker_effort || "High",
    selected_model: "4 Neon",
    thinking_level: "High",
    auto_verify_edits: true,
    safe_cmd_gate: false,
  };

  try {
    // ------------------------------------------------------------------
    // Case 1: Single Fast Read (4 Hydrogen Low) + Zero XML Stream Leak
    // ------------------------------------------------------------------
    console.log("\n[Case 1] Single 4 Hydrogen Low: read daemon/Cargo.toml + zero XML leak check...");
    await callOrbitPipe(
      "set_runtime_config",
      {
        selected_model: "4 Hydrogen",
        thinking_level: "Low",
        orchestrator_model: "4 Neon",
        orchestrator_effort: "Low",
        worker_model: "4 Hydrogen",
        worker_effort: "Low",
        auto_verify_edits: true,
        safe_cmd_gate: false,
      },
      10000
    );
    await new Promise((r) => setTimeout(r, 350));

    let c1XmlLeaks = 0;
    let c1Activities = 0;
    const t1 = Date.now();
    const res1 = await callOrbitPipe(
      "spawn_agents",
      {
        wait: true,
        timeout_sec: 120,
        agents: [
          {
            name: "single_fast_read",
            role: "coder",
            session_key: "e2e_v090_c1_" + Date.now(),
            is_orchestrator: false,
            model_override: "4 Hydrogen (Low)",
            read_files: ["daemon/Cargo.toml"],
            write_files: [],
            task: "Đọc daemon/Cargo.toml và trả lời ngắn gọn đúng 1 câu: tên package và version hiện tại là gì?",
          },
        ],
      },
      130000,
      (ev) => {
        if (ev.stage === "stream_delta") {
          try {
            const d = JSON.parse(String(ev.detail || "{}"));
            if (/<blindbox_(?:request|ops|summary)|<read_file|<update_plan/i.test(String(d.text || ""))) {
              c1XmlLeaks++;
            }
          } catch {}
        } else if (ev.stage === "tool_activity") {
          c1Activities++;
        }
      }
    );
    const c1Sec = Number(((Date.now() - t1) / 1000).toFixed(2));
    const c1Out = readOutput(res1.completed?.[0]);
    assert.equal(res1.completed?.length, 1, `Case 1 failed: ${JSON.stringify(res1.failed)}`);
    assert.ok(c1Out.includes("1.0.0"), `Case 1 expected 1.0.0 in output, got: ${c1Out.slice(0, 200)}`);
    assert.equal(c1XmlLeaks, 0, `Case 1 detected ${c1XmlLeaks} XML stream leak(s)!`);
    console.log(`  PASS Case 1: ${c1Sec}s | 0 XML leaks | activities=${c1Activities} | out="${c1Out.trim().slice(0, 90)}"`);
    report.cases.push({ name: "Single Fast Read (4 Hydrogen Low)", status: "PASS", sec: c1Sec, xmlLeaks: c1XmlLeaks, activities: c1Activities });

    // ------------------------------------------------------------------
    // Case 2: Orchestrator Multi-Role (Lead 4 Neon Low -> 2x 4 Hydrogen Low)
    // ------------------------------------------------------------------
    console.log("\n[Case 2] Orchestrator Multi-Role (Lead + researcher + reviewer on 200KB broker/mod.rs)...");
    let c2XmlLeaks = 0;
    let c2Activities = 0;
    let c2Delegated = false;
    let c2DomErrors = 0;
    const t2 = Date.now();
    const res2 = await callOrbitPipe(
      "spawn_agents",
      {
        wait: true,
        timeout_sec: 240,
        agents: [
          {
            name: "orch_e2e_v090",
            role: "coder",
            session_key: "e2e_v090_c2_" + Date.now(),
            is_orchestrator: true,
            model_override: "4 Neon (Low)",
            read_files: ["daemon/src/broker/mod.rs", "extension/manifest.json"],
            write_files: [],
            task: "Phân công song song 2 sub-worker (researcher + reviewer, để model=\"\") phân tích nhanh: (1) researcher: tóm tắt 4 phân hệ chính của daemon/src/broker/mod.rs; (2) reviewer: kiểm tra nhanh extension/manifest.json và nêu 2 lưu ý quan trọng. Trả lời tổng hợp gọn dưới 12 dòng.",
          },
        ],
      },
      250000,
      (ev) => {
        if (ev.stage === "stream_delta") {
          try {
            const d = JSON.parse(String(ev.detail || "{}"));
            if (/<blindbox_(?:request|ops|summary)|<read_file|<update_plan|<spawn_worker/i.test(String(d.text || ""))) {
              c2XmlLeaks++;
            }
          } catch {}
        } else if (ev.stage === "tool_activity") {
          c2Activities++;
        } else if (ev.stage === "subworkers_dispatched") {
          c2Delegated = true;
          console.log(`  [${((Date.now() - t2) / 1000).toFixed(1)}s] ${ev.detail}`);
        } else if (ev.stage === "subworkers_done") {
          console.log(`  [${((Date.now() - t2) / 1000).toFixed(1)}s] ${ev.detail}`);
        } else if (String(ev.detail || "").includes("DOM_ERROR")) {
          c2DomErrors++;
        }
      }
    );
    const c2Sec = Number(((Date.now() - t2) / 1000).toFixed(2));
    const c2Out = readOutput(res2.completed?.[0]);
    assert.equal(res2.completed?.length, 1, `Case 2 failed: ${JSON.stringify(res2.failed)}`);
    assert.ok(c2Delegated, "Case 2 expected Lead Orchestrator to delegate parallel sub-workers");
    assert.equal(c2XmlLeaks, 0, `Case 2 detected ${c2XmlLeaks} XML stream leak(s)!`);
    assert.ok(c2Out.length > 80, "Case 2 output unexpectedly short");
    console.log(`  PASS Case 2: ${c2Sec}s | delegated=${c2Delegated} | activities=${c2Activities} | domErr=${c2DomErrors} | 0 XML leaks`);
    report.cases.push({ name: "Orchestrator 2-Worker (200KB Rust + MV3)", status: "PASS", sec: c2Sec, xmlLeaks: c2XmlLeaks, activities: c2Activities, domErrors: c2DomErrors });

    // ------------------------------------------------------------------
    // Case 3: Autonomous CRUD + Auto-Verify + LIFO Rollback
    // ------------------------------------------------------------------
    console.log("\n[Case 3] Autonomous CRUD + X1 Auto-Verify + LIFO Rollback...");
    const probeRel = "e2e_v090_probe.js";
    const probeAbs = path.join(WS_ROOT, probeRel);
    if (fs.existsSync(probeAbs)) fs.unlinkSync(probeAbs);

    const t3 = Date.now();
    const res3 = await callOrbitPipe(
      "spawn_agents",
      {
        wait: true,
        timeout_sec: 120,
        agents: [
          {
            name: "crud_autoverify_e2e",
            role: "coder",
            session_key: "e2e_v090_c3_" + Date.now(),
            is_orchestrator: false,
            model_override: "4 Hydrogen (Low)",
            read_files: [],
            write_files: [probeRel],
            apply_mode: "auto",
            task: `Tạo tệp ${probeRel} chứa hàm hợp lệ \`export function add(a, b) { return a + b; }\` bằng <blindbox_ops>.`,
          },
        ],
      },
      130000
    );
    const c3Sec = Number(((Date.now() - t3) / 1000).toFixed(2));
    const c3Job = res3.completed?.[0];
    assert.ok(c3Job, `Case 3 CRUD failed: ${JSON.stringify(res3.failed)}`);
    assert.ok(fs.existsSync(probeAbs), `Expected ${probeRel} to be created on disk`);
    const bid = c3Job.backup_id || (c3Job.backup_ids && c3Job.backup_ids[0]);
    assert.ok(bid, "Expected backup_id for LIFO rollback");
    assert.equal(c3Job.verify_status, "PASS", `Expected X1 auto_verify PASS, got ${c3Job.verify_status}`);

    // Now test LIFO Rollback removes the created file cleanly
    await callOrbitPipe("rollback_blindbox", { backup_ids: [bid] }, 15000);
    assert.ok(!fs.existsSync(probeAbs), `Expected rollback to remove ${probeRel}`);
    console.log(`  PASS Case 3: ${c3Sec}s | auto_verify=${c3Job.verify_status} | rollback restored cleanly`);
    report.cases.push({ name: "Autonomous CRUD + Auto-Verify + Rollback", status: "PASS", sec: c3Sec, verify: c3Job.verify_status });

    // ------------------------------------------------------------------
    // Case 4: Runtime Config Toggle Round-Trip (safe_cmd_gate + auto_verify_edits)
    // ------------------------------------------------------------------
    console.log("\n[Case 4] Runtime config round-trip (safe_cmd_gate & auto_verify_edits)...");
    await callOrbitPipe("set_runtime_config", { safe_cmd_gate: true, auto_verify_edits: false }, 10000);
    await new Promise((r) => setTimeout(r, 350));
    const capsMid = await callOrbitPipe("list_capabilities", {}, 10000);
    assert.equal(capsMid.safe_cmd_gate, true, "safe_cmd_gate did not toggle ON");
    assert.equal(capsMid.auto_verify_edits, false, "auto_verify_edits did not toggle OFF");
    console.log("  PASS Case 4: safe_cmd_gate & auto_verify_edits persisted cleanly");
    report.cases.push({ name: "Runtime Config Toggle Round-Trip", status: "PASS", sec: 0.4 });
  } finally {
    // Always restore user's original settings
    await callOrbitPipe("set_runtime_config", savedCfg, 10000).catch(() => {});
  }

  // Write Tier-4 Benchmark Report
  const benchDir = path.join(WS_ROOT, "agent-workspace", "benchmarks");
  fs.mkdirSync(benchDir, { recursive: true });
  const mdLines = [
    `# OrbitAgents v1.0.0 Automated E2E Benchmark`,
    `- **Timestamp:** ${report.timestamp}`,
    ``,
    `| Scenario | Status | Time | Notes |`,
    `| --- | --- | --- | --- |`,
    ...report.cases.map(
      (c) =>
        `| ${c.name} | ${c.status} | ${c.sec}s | ${
          c.xmlLeaks !== undefined ? `xmlLeaks=${c.xmlLeaks}, activities=${c.activities}` : c.verify || "OK"
        } |`
    ),
    ``,
  ];
  fs.writeFileSync(path.join(benchDir, "v1.0.0.md"), mdLines.join("\n"), "utf8");
  fs.writeFileSync(path.join(benchDir, "v1.0.0.json"), JSON.stringify(report, null, 2), "utf8");
  console.log(`\nALL 4 LIVE E2E CASES PASSED! Report saved to agent-workspace/benchmarks/v1.0.0.md`);
}

runSuite().catch((err) => {
  console.error("E2E SUITE FAILED:", err);
  process.exit(1);
});
