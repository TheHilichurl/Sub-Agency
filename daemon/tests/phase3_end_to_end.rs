use blindbox_broker::blindbox::{compute_sha256_bytes, BlindboxPackager};
use blindbox_broker::broker::Broker;
use blindbox_broker::config::{ConfigManager, RuntimeConfig, SlotDefinition, SlotsConfig, SystemConfig};
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::mcp::run_mcp_stdio_loop;
use blindbox_broker::native_msg::NativeMessagingMultiplexer;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

async fn mcp_call(
    writer: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>,
    reader: &mut BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>,
    id: u64,
    method: &str,
    params: Value,
) -> Value {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params
    });
    let mut line = serde_json::to_vec(&req).unwrap();
    line.push(b'\n');
    writer.write_all(&line).await.unwrap();
    writer.flush().await.unwrap();

    let mut resp_line = String::new();
    reader.read_line(&mut resp_line).await.unwrap();
    serde_json::from_str(&resp_line).unwrap()
}

#[tokio::test]
async fn phase3_mcp_to_compiled_extension_pipeline_end_to_end() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    let source_bytes = b"export function add(a: number, b: number): number { return a + b; }\n";
    std::fs::write(root.join("src/math.ts"), source_bytes).unwrap();

    let mut sys = SystemConfig::default();
    sys.cooldown_ms = 0;
    let slots = SlotsConfig {
        slots: vec![SlotDefinition {
            slot_id: "slot_worker_01".into(),
            profile_directory: "Profile 1".into(),
            role: "coder".into(),
            provider: "gemini".into(),
            proxy_url: None,
            priority: 10,
            enabled: true,
            target_url: Some("https://worker.local/".into()),
        }],
    };
    let cfg = ConfigManager::from_runtime(RuntimeConfig { system: sys, slots }).unwrap();
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let mux = NativeMessagingMultiplexer::new();
    let broker = Broker::new(cfg, locks, packager, Arc::clone(&mux) as _);
    mux.attach_broker(Arc::clone(&broker));

    let ipc_info = mux
        .start_ipc_server(0, Some(&root.join(".blindbox/ipc.json")))
        .await
        .unwrap();

    // Locate extension directory relative to daemon/Cargo.toml
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let ext_dir = manifest_dir.parent().unwrap().join("extension");
    let content_pipeline_mjs = ext_dir.join("dist/lib/contentPipeline.mjs");
    assert!(
        content_pipeline_mjs.exists(),
        "extension/dist/lib/contentPipeline.mjs must be built before phase3 test"
    );

    // Spawn Node worker executing the real compiled extension contentPipeline.mjs + jsdom over 4-byte LE Native Messaging
    let node_harness = r#"
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const addr = process.env.BLINDBOX_ADDR;
const token = process.env.BLINDBOX_TOKEN;
const extDir = process.env.BLINDBOX_EXT_DIR;
const require = createRequire(path.join(extDir, "package.json"));
const { JSDOM } = require("jsdom");
const { executeWorkerJob } = await import(pathToFileURL(path.join(extDir, "dist", "lib", "contentPipeline.mjs")).href);

const [host, portStr] = addr.split(":");
const sock = net.createConnection({ host, port: Number(portStr) });

function sendFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  sock.write(Buffer.concat([header, payload]));
}

let buf = Buffer.alloc(0);
sock.on("data", async (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const body = buf.subarray(4, 4 + len).toString("utf8");
    buf = buf.subarray(4 + len);
    const msg = JSON.parse(body);

    if (msg.type === "AUTH_ACK") {
      sendFrame({
        type: "REGISTER_SLOT",
        profile_dir: "Profile 1",
        extension_version: "0.1.0",
        browser_pid: process.pid,
        initial_state: "IDLE"
      });
    } else if (msg.type === "DISPATCH_JOB") {
      const dom = new JSDOM(`<!DOCTYPE html><html><body><main data-blindbox-responses>
        <form><input type="file" /><textarea data-blindbox-input></textarea><button data-blindbox-submit type="button">Send</button></form>
      </main></body></html>`, { url: "https://worker.local/" });
      dom.window.DataTransfer = class {
        constructor() { this._files = []; this.items = { add: (f) => this._files.push(f) }; }
        get files() { return this._files; }
      };
      const doc = dom.window.document;
      const btn = doc.querySelector("button[data-blindbox-submit]");
      const main = doc.querySelector("main");
      btn.addEventListener("click", () => {
        const stop = doc.createElement("button");
        stop.setAttribute("data-blindbox-streaming", "true");
        main.appendChild(stop);
        const reply = doc.createElement("div");
        reply.setAttribute("data-blindbox-message", "assistant");
        main.appendChild(reply);
        setTimeout(() => {
          const attached = doc.querySelector('input[type="file"]').files.length;
          const inpVal = doc.querySelector('textarea[data-blindbox-input]').value || "";
          const inlined = inpVal.includes("export function add(a: number, b: number): number") ? 1 : 0;
          reply.textContent = `<blindbox_out job_id="${msg.job_id}" nonce="${msg.delimiter_nonce}">\nReviewed src/math.ts (inlined=${inlined}, attached=${attached})\n</blindbox_out>\n<blindbox_summary nonce="${msg.delimiter_nonce}">\n- Reviewed src/math.ts\n- Verified pure addition\n</blindbox_summary>`;
          stop.remove();
        }, 40);
      });

      const res = await executeWorkerJob(msg, {
        win: dom.window,
        debounceMs: 60,
        pollIntervalMs: 15,
        timeoutMs: 3000
      });

      if (res.ok) {
        sendFrame({
          type: "JOB_RESULT",
          slot_id: msg.slot_id,
          job_id: msg.job_id,
          status: "ok",
          output_path: null,
          summary_path: null,
          checksum_sha256: res.checksum_sha256,
          error_code: null,
          artifact_text: res.artifact,
          summary_text: res.summary
        });
      }
    } else if (msg.type === "RECYCLE_TAB") {
      sock.end();
    }
  }
});

sendFrame({ type: "AUTH", token });
"#;

    let mut child = Command::new("node")
        .arg("--input-type=module")
        .arg("-e")
        .arg(node_harness)
        .env("BLINDBOX_ADDR", &ipc_info.addr)
        .env("BLINDBOX_TOKEN", &ipc_info.token)
        .env("BLINDBOX_EXT_DIR", ext_dir.to_string_lossy().to_string())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("node must be installed");

    // Wait briefly for Node worker slot registration (up to 5s)
    for _ in 0..100 {
        let caps = broker.list_capabilities(Some("coder")).await;
        if caps.idle == 1 {
            break;
        }
        if let Some(status) = child.try_wait().unwrap() {
            let out = child.wait_with_output().await.unwrap();
            panic!(
                "node worker exited early ({status}): stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
        tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;
    }
    assert_eq!(broker.list_capabilities(Some("coder")).await.idle, 1);

    // Wire MCP stdio over duplex streams
    let (client_stream, server_stream) = tokio::io::duplex(65536);
    let (srv_r, srv_w) = tokio::io::split(server_stream);
    let (cli_r, mut cli_w) = tokio::io::split(client_stream);
    let mut cli_reader = BufReader::new(cli_r);

    let mcp_broker = Arc::clone(&broker);
    let server_task = tokio::spawn(async move {
        run_mcp_stdio_loop(mcp_broker, BufReader::new(srv_r), srv_w)
            .await
            .unwrap();
    });

    let dispatch_resp = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        1,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [{
                    "role": "coder",
                    "instruction": "Review src/math.ts for edge cases.",
                    "read_files": ["src/math.ts"],
                    "write_files": []
                }]
            }
        }),
    )
    .await;

    let job_id = dispatch_resp["result"]["structuredContent"]["jobs"][0]["job_id"]
        .as_str()
        .unwrap()
        .to_string();

    let await_resp = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        2,
        "tools/call",
        json!({
            "name": "await_blindbox",
            "arguments": { "job_ids": [&job_id], "mode": "all", "timeout_sec": 10 }
        }),
    )
    .await;

    let completed = await_resp["result"]["structuredContent"]["completed"]
        .as_array()
        .unwrap();
    assert_eq!(completed.len(), 1);

    let sum_resp = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        3,
        "tools/call",
        json!({
            "name": "read_summary",
            "arguments": { "job_id": &job_id }
        }),
    )
    .await;
    let sc = &sum_resp["result"]["structuredContent"];
    assert_eq!(sc["status"], "COMPLETED");
    let artifact_disk = std::fs::read(root.join(format!(".blindbox/jobs/{job_id}/output/artifact.md"))).unwrap();
    let expected_sha = compute_sha256_bytes(&artifact_disk);
    assert_eq!(sc["checksum_sha256"], expected_sha);
    assert_eq!(
        String::from_utf8(artifact_disk).unwrap().trim(),
        "Reviewed src/math.ts (inlined=1, attached=0)"
    );

    mcp_call(
        &mut cli_w,
        &mut cli_reader,
        4,
        "tools/call",
        json!({ "name": "release_lock", "arguments": { "job_ids": [&job_id] } }),
    )
    .await;

    // Verify source file untouched
    assert_eq!(std::fs::read(root.join("src/math.ts")).unwrap(), source_bytes);

    let _ = child.wait().await;
    cli_w.shutdown().await.unwrap();
    drop(cli_w);
    drop(cli_reader);
    drop(broker);
    let _ = tokio::time::timeout(tokio::time::Duration::from_secs(2), server_task).await;
}
