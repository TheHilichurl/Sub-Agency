const vscode = require("vscode");
const net = require("net");
const fs = require("fs");
const path = require("path");

const PIPE_NAME = "\\\\.\\pipe\\blindbox_bridge_mcp";

function getWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return folders[0].uri.fsPath;
  }
  return process.cwd();
}

function callOrbitPipe(toolName, args, timeoutMs = 310000) {
  return new Promise((resolve, reject) => {
    const wsRoot = getWorkspaceRoot();
    const socket = net.createConnection(PIPE_NAME);
    let buffer = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error("Timed out waiting for OrbitAgents response"));
      }
    }, timeoutMs);

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      if (err) reject(err);
      else resolve(data);
    };

    socket.on("connect", () => {
      const initMsg = JSON.stringify({
        jsonrpc: "2.0",
        method: "blindbox/session_init",
        params: { workspace_root: wsRoot },
      });
      const callMsg = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args || {} },
      });
      socket.write(initMsg + "\n" + callMsg + "\n");
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.id === 1) {
            if (parsed.error) {
              finish(new Error(parsed.error.message || JSON.stringify(parsed.error)));
            } else if (parsed.result && parsed.result.isError) {
              const txt =
                parsed.result.content && parsed.result.content[0]
                  ? parsed.result.content[0].text
                  : "OrbitAgents tool error";
              finish(new Error(txt));
            } else {
              finish(null, parsed.result ? parsed.result.structuredContent : {});
            }
            return;
          }
        } catch {
          // ignore partial/non-JSON lines
        }
      }
    });

    socket.on("error", (err) => {
      finish(
        new Error(
          err.code === "ENOENT"
            ? "OrbitAgents is not running. Please open OrbitAgents.exe first."
            : err.message
        )
      );
    });
  });
}

class OrbitChatViewProvider {
  constructor(context) {
    this._context = context;
    this._view = null;
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this._getHtml();

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (msg.type === "refreshStatus") {
        await this.pushStatus();
      } else if (msg.type === "sendPrompt") {
        await this.handleUserPrompt(msg.text || "", msg.mode || "auto", msg.verifyCmd || "");
      } else if (msg.type === "rollback") {
        await this.handleRollback(msg.jobId);
      } else if (msg.type === "openFile") {
        const ws = getWorkspaceRoot();
        const clean = String(msg.path || "").replace(/^[+~PR-]\s+/, "").trim();
        const full = path.join(ws, clean);
        if (fs.existsSync(full)) {
          const doc = await vscode.workspace.openTextDocument(full);
          await vscode.window.showTextDocument(doc);
        }
      }
    });

    void this.pushStatus();
  }

  async pushStatus() {
    if (!this._view) return;
    try {
      const caps = await callOrbitPipe("list_capabilities", {}, 5000);
      this._view.webview.postMessage({
        type: "status",
        online: true,
        caps,
        workspace: path.basename(getWorkspaceRoot()),
      });
    } catch (err) {
      this._view.webview.postMessage({
        type: "status",
        online: false,
        error: err.message,
        workspace: path.basename(getWorkspaceRoot()),
      });
    }
  }

  async handleRollback(jobId) {
    if (!this._view || !jobId) return;
    try {
      const res = await callOrbitPipe("rollback_blindbox", { job_id: jobId }, 15000);
      this._view.webview.postMessage({
        type: "rollbackResult",
        ok: true,
        jobId,
        restored: res.restored_files || [],
      });
    } catch (err) {
      this._view.webview.postMessage({
        type: "rollbackResult",
        ok: false,
        jobId,
        error: err.message,
      });
    }
  }

  async handleUserPrompt(text, mode, verifyCmd) {
    if (!this._view) return;
    const prompt = text.trim();
    if (!prompt) return;

    this._view.webview.postMessage({ type: "busy", label: "Checking OrbitAgents capacity..." });
    try {
      const caps = await callOrbitPipe("list_capabilities", {}, 5000);
      const totalSlots = caps.total_slots || 0;
      if (!caps.master_switch || totalSlots === 0) {
        this._view.webview.postMessage({
          type: "assistantError",
          error:
            "No active Chrome accounts (total_slots=0). Open OrbitAgents.exe and turn ON at least 1 Chrome account.",
        });
        return;
      }

      const useWebOrches = mode === "auto" && totalSlots >= 2;
      let agentsToRun = [];

      if (useWebOrches) {
        this._view.webview.postMessage({
          type: "busy",
          label: `Scanning workspace & planning parallel tasks (${totalSlots} accounts)...`,
        });
        const scan = await callOrbitPipe("scan_workspace", { max_depth: 4, max_entries: 250 }, 15000);
        const planPrompt =
          `You are a Web Orchestrator Architect. Decompose the user goal into 1 to ${Math.min(
            totalSlots,
            5
          )} independent parallel subtasks with NON-OVERLAPPING write_files.\n` +
          `Output ONLY a valid JSON array inside <blindbox_out>:\n` +
          `[{"name":"sub1","role":"coder","task":"...","read_files":[],"write_files":["..."]}]\n\n` +
          `Workspace tree:\n${scan.tree_text || ""}\n\nUser goal:\n${prompt}`;

        const planRes = await callOrbitPipe("spawn_agents", {
          wait: true,
          timeout_sec: 300,
          agents: [
            {
              name: "web_architect",
              role: "coder",
              task: planPrompt,
              read_files: [],
              write_files: [],
            },
          ],
        });

        const outRef =
          planRes.completed && planRes.completed[0] ? planRes.completed[0].output_ref : null;
        if (outRef && fs.existsSync(outRef)) {
          try {
            let rawPlan = fs.readFileSync(outRef, "utf8").trim();
            const fenceMatch = rawPlan.match(/```(?:json)?\s*([\s\S]*?)```/i);
            if (fenceMatch) rawPlan = fenceMatch[1].trim();
            const parsed = JSON.parse(rawPlan);
            if (Array.isArray(parsed) && parsed.length > 0) {
              agentsToRun = parsed.map((item, idx) => ({
                ...item,
                name: item.name || `worker_${idx + 1}`,
                role: "coder",
                verify_cmd: item.verify_cmd || (verifyCmd.trim() || undefined),
              }));
            }
          } catch {
            // fallback to single autonomous worker below
          }
        }
      }

      if (agentsToRun.length === 0) {
        agentsToRun.push({
          name: "worker_1",
          role: "coder",
          task: prompt,
          read_files: [],
          write_files: ["*"],
          verify_cmd: verifyCmd.trim() || undefined,
        });
      }

      this._view.webview.postMessage({
        type: "busy",
        label: `Running ${agentsToRun.length} autonomous Chrome worker(s)...`,
      });

      const runRes = await callOrbitPipe("spawn_agents", {
        wait: true,
        timeout_sec: 300,
        agents: agentsToRun,
      });

      this._view.webview.postMessage({
        type: "assistantResult",
        completed: runRes.completed || [],
        failed: runRes.failed || [],
      });
      await this.pushStatus();
    } catch (err) {
      this._view.webview.postMessage({
        type: "assistantError",
        error: err.message || String(err),
      });
    }
  }

  _getHtml() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  :root {
    --bg: #0a0910;
    --panel: #151222;
    --card: #1c182d;
    --border: #342b52;
    --accent: #7c3aed;
    --lavender: #c4b5fd;
    --text: #f3f0ff;
    --muted: #9d95b8;
    --ok: #34d399;
    --danger: #f43f5e;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 0; height: 100vh; display: flex; flex-direction: column;
    background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 13px;
  }
  .header {
    padding: 10px 12px; background: var(--panel); border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .status-line { display: flex; align-items: center; gap: 6px; font-size: 12px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--danger); flex-shrink: 0; }
  .dot.on { background: var(--ok); }
  .btn-sm {
    background: var(--card); color: var(--lavender); border: 1px solid var(--border);
    border-radius: 6px; padding: 3px 8px; cursor: pointer; font-size: 11px;
  }
  .btn-sm:hover { border-color: var(--accent); }
  .messages {
    flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px;
  }
  .msg {
    padding: 9px 11px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--panel); line-height: 1.45; white-space: pre-wrap; word-break: break-word;
  }
  .msg.user { background: #221840; border-color: #4c2d91; align-self: flex-end; max-width: 92%; }
  .msg.err { border-color: var(--danger); color: #fda4af; }
  .job-card {
    margin-top: 6px; padding: 8px; border-radius: 6px; background: var(--card);
    border: 1px solid var(--border);
  }
  .job-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .badge { font-size: 11px; padding: 2px 6px; border-radius: 4px; background: #165c4a; color: #a7f3d0; }
  .files { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  .file-chip {
    font-size: 11px; padding: 2px 6px; border-radius: 4px; background: #261e40;
    color: var(--lavender); border: 1px solid var(--border); cursor: pointer;
  }
  .file-chip:hover { border-color: var(--accent); }
  .busy { font-size: 12px; color: var(--lavender); padding: 6px 12px; display: none; }
  .composer {
    padding: 10px; background: var(--panel); border-top: 1px solid var(--border);
    display: flex; flex-direction: column; gap: 6px;
  }
  .row { display: flex; gap: 6px; align-items: center; }
  select, input, textarea {
    background: var(--bg); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 6px 8px; font-family: inherit; font-size: 12.5px;
  }
  textarea { width: 100%; resize: none; min-height: 58px; }
  textarea:focus, input:focus, select:focus { outline: none; border-color: var(--accent); }
  .send-btn {
    background: var(--accent); color: #fff; border: none; border-radius: 6px;
    padding: 7px 14px; font-weight: 600; cursor: pointer;
  }
  .send-btn:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
</head>
<body>
  <div class="header">
    <div class="status-line">
      <span id="dot" class="dot"></span>
      <span id="statusText">Connecting to OrbitAgents...</span>
    </div>
    <button class="btn-sm" id="refreshBtn">Refresh</button>
  </div>

  <div class="messages" id="messages">
    <div class="msg" style="color: var(--muted);">
      OrbitAgents Sidebar ready. Type any coding or writing request in Vietnamese or English — work is automatically split across your Chrome accounts with Autonomous CRUD & 1-click Undo.
    </div>
  </div>

  <div class="busy" id="busyBar">Working...</div>

  <div class="composer">
    <div class="row">
      <select id="modeSel" style="flex:1;">
        <option value="auto">Parallel (Web Orchestrator)</option>
        <option value="direct">Direct (1 Worker Fast)</option>
      </select>
      <input id="verifyInput" placeholder="Verify cmd (optional, e.g. npm test)" style="flex:1.2;" />
    </div>
    <textarea id="promptInput" placeholder="Ask OrbitAgents anything... (Enter to send, Shift+Enter for newline)"></textarea>
    <div class="row" style="justify-content: flex-end;">
      <button class="send-btn" id="sendBtn">Send</button>
    </div>
  </div>

<script>
  const vscode = acquireVsCodeApi();
  const messagesEl = document.getElementById("messages");
  const busyBar = document.getElementById("busyBar");
  const sendBtn = document.getElementById("sendBtn");
  const promptInput = document.getElementById("promptInput");
  const modeSel = document.getElementById("modeSel");
  const verifyInput = document.getElementById("verifyInput");
  const dot = document.getElementById("dot");
  const statusText = document.getElementById("statusText");

  function appendMsg(cls, text) {
    const div = document.createElement("div");
    div.className = "msg " + cls;
    div.textContent = text;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return div;
  }

  function sendNow() {
    const txt = promptInput.value.trim();
    if (!txt) return;
    appendMsg("user", txt);
    promptInput.value = "";
    sendBtn.disabled = true;
    vscode.postMessage({
      type: "sendPrompt",
      text: txt,
      mode: modeSel.value,
      verifyCmd: verifyInput.value.trim(),
    });
  }

  sendBtn.addEventListener("click", sendNow);
  promptInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendNow();
    }
  });
  document.getElementById("refreshBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "refreshStatus" });
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "status") {
      if (msg.online) {
        dot.className = "dot on";
        statusText.textContent =
          "ONLINE • " + (msg.caps.total_slots || 0) + " acc • " + (msg.caps.selected_model || "4 Neon");
      } else {
        dot.className = "dot";
        statusText.textContent = "OFFLINE — Open OrbitAgents.exe";
      }
    } else if (msg.type === "busy") {
      busyBar.style.display = "block";
      busyBar.textContent = "⏳ " + msg.label;
    } else if (msg.type === "assistantError") {
      busyBar.style.display = "none";
      sendBtn.disabled = false;
      appendMsg("err", "Error: " + msg.error);
    } else if (msg.type === "assistantResult") {
      busyBar.style.display = "none";
      sendBtn.disabled = false;
      const wrap = document.createElement("div");
      wrap.className = "msg";
      const title = document.createElement("div");
      title.style.fontWeight = "600";
      title.textContent =
        "Completed " + msg.completed.length + " task(s)" +
        (msg.failed.length ? " (" + msg.failed.length + " failed)" : "");
      wrap.appendChild(title);

      for (const item of msg.completed) {
        const card = document.createElement("div");
        card.className = "job-card";
        const top = document.createElement("div");
        top.className = "job-top";
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = item.verify_status || "DONE";
        top.appendChild(badge);

        if (item.backup_id) {
          const undoBtn = document.createElement("button");
          undoBtn.className = "btn-sm";
          undoBtn.textContent = "Undo";
          undoBtn.onclick = () => vscode.postMessage({ type: "rollback", jobId: item.job_id });
          top.appendChild(undoBtn);
        }
        card.appendChild(top);

        if (item.summary) {
          const sum = document.createElement("div");
          sum.style.marginTop = "6px";
          sum.textContent = item.summary;
          card.appendChild(sum);
        }

        if (item.applied_files && item.applied_files.length) {
          const filesDiv = document.createElement("div");
          filesDiv.className = "files";
          for (const f of item.applied_files) {
            const chip = document.createElement("span");
            chip.className = "file-chip";
            chip.textContent = f;
            chip.onclick = () => vscode.postMessage({ type: "openFile", path: f });
            filesDiv.appendChild(chip);
          }
          card.appendChild(filesDiv);
        }
        wrap.appendChild(card);
      }
      for (const f of msg.failed) {
        const errDiv = document.createElement("div");
        errDiv.style.color = "#fda4af";
        errDiv.style.marginTop = "6px";
        errDiv.textContent = "Failed " + f.job_id + ": " + (f.error_code || "ERROR");
        wrap.appendChild(errDiv);
      }
      messagesEl.appendChild(wrap);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    } else if (msg.type === "rollbackResult") {
      if (msg.ok) {
        appendMsg("ok", "Rolled back " + msg.jobId + " (" + msg.restored.length + " file(s) restored).");
      } else {
        appendMsg("err", "Rollback failed: " + msg.error);
      }
    }
  });

  vscode.postMessage({ type: "refreshStatus" });
</script>
</body>
</html>`;
  }
}

function activate(context) {
  const provider = new OrbitChatViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("orbitagents.chatView", provider),
    vscode.commands.registerCommand("orbitagents.refreshStatus", () => provider.pushStatus())
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
