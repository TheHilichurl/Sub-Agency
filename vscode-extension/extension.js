const vscode = require("vscode");
const net = require("net");
const path = require("path");
const fs = require("fs");

const PIPE_PATH = "\\\\.\\pipe\\blindbox_bridge_mcp";

function getWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return folders[0].uri.fsPath;
  }
  return process.cwd();
}

function makeSessionKey() {
  return `vscode_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function callOrbitPipe(toolName, argsObj, timeoutMs = 420000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(PIPE_PATH);
    let buffer = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error("Timed out waiting for OrbitAgents response"));
      }
    }, timeoutMs);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      if (err) reject(err);
      else resolve(val);
    };

    socket.on("error", (err) => {
      finish(
        new Error(
          `Cannot connect to OrbitAgents (${err.code || err.message}). Make sure OrbitAgents.exe is running.`
        )
      );
    });

    socket.on("connect", () => {
      const wsRoot = getWorkspaceRoot();
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "blindbox/session_init",
          params: { workspace_root: wsRoot },
        }) + "\n"
      );
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: toolName, arguments: argsObj || {} },
        }) + "\n"
      );
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            if (msg.error) {
              finish(new Error(msg.error.message || JSON.stringify(msg.error)));
              return;
            }
            const text =
              msg.result &&
              msg.result.content &&
              msg.result.content[0] &&
              msg.result.content[0].text
                ? msg.result.content[0].text
                : "{}";
            if (msg.result && msg.result.isError) {
              finish(new Error(text));
              return;
            }
            try {
              finish(null, JSON.parse(text));
            } catch {
              finish(null, { raw: text });
            }
            return;
          }
        } catch {
          // ignore partial / non-JSON lines
        }
      }
    });

    socket.on("close", () => {
      if (!settled) {
        finish(new Error("OrbitAgents closed the connection before responding."));
      }
    });
  });
}

function readFullJobOutput(job) {
  let fullText = "";
  const outRef = job && job.output_ref ? String(job.output_ref) : "";
  if (outRef && fs.existsSync(outRef)) {
    try {
      fullText = fs.readFileSync(outRef, "utf8").trim();
    } catch {
      fullText = "";
    }
  }
  let fullSummary = job && job.summary ? String(job.summary).trim() : "";
  const sumRef = job && job.summary_ref ? String(job.summary_ref) : "";
  if (sumRef && fs.existsSync(sumRef)) {
    try {
      const s = fs.readFileSync(sumRef, "utf8").trim();
      if (s.length > fullSummary.length) fullSummary = s;
    } catch {
      // keep inline summary
    }
  }

  // Strip raw <blindbox_ops> XML if files were already applied cleanly
  let displayMarkdown = fullText;
  if (displayMarkdown && /<blindbox_ops\b/i.test(displayMarkdown)) {
    const stripped = displayMarkdown
      .replace(/<blindbox_ops\b[^>]*>[\s\S]*?<\/blindbox_ops>/gi, "")
      .trim();
    displayMarkdown = stripped || fullSummary || "Completed requested file operations.";
  }

  if (!displayMarkdown) {
    displayMarkdown = fullSummary || "Completed.";
  }

  return {
    markdown: displayMarkdown,
    summary: fullSummary,
  };
}

class OrbitChatController {
  constructor(context) {
    this._context = context;
    this._sidebarView = null;
    this._rightPanel = null;
    this._sessionKey = makeSessionKey();
    this._turnCount = 0;
    this._conversationTitle = "New OrbitAgents Chat";
    this._activeJobIds = [];
    this._cancelledRun = false;
    this._attachedFiles = []; // workspace-relative paths
    this._pollTimer = setInterval(() => {
      if (this._sidebarView || this._rightPanel) {
        void this.pushStatus(true);
      }
    }, 5000);
  }

  dispose() {
    if (this._pollTimer) clearInterval(this._pollTimer);
  }

  attachSidebar(webviewView) {
    this._sidebarView = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this._getHtml(false);
    this._wireWebview(webviewView.webview, false);
    void this.pushStatus(false);
  }

  async openRightPanel() {
    if (this._rightPanel) {
      this._rightPanel.reveal(vscode.ViewColumn.Beside, false);
      void this.pushStatus(false);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "orbitagents.rightPanel",
      "OrbitAgents",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );
    panel.iconPath = vscode.Uri.file(path.join(this._context.extensionPath, "icon.svg"));
    panel.webview.html = this._getHtml(true);
    this._rightPanel = panel;
    this._wireWebview(panel.webview, true);

    panel.onDidDispose(() => {
      this._rightPanel = null;
    });

    try {
      await vscode.commands.executeCommand("workbench.action.lockEditorGroup");
    } catch {
      // ignore
    }

    void this.pushStatus(false);
  }

  async resetConversation() {
    const oldKey = this._sessionKey;
    this._sessionKey = makeSessionKey();
    this._turnCount = 0;
    this._conversationTitle = "New OrbitAgents Chat";
    this._attachedFiles = [];
    this._broadcast({ type: "resetChat", title: this._conversationTitle });
    this._broadcast({ type: "attachedFiles", files: [] });
    if (oldKey) {
      try {
        await callOrbitPipe("reset_session", { session_key: oldKey }, 5000);
      } catch {
        // ignore if offline
      }
    }
  }

  async cancelActiveRun() {
    this._cancelledRun = true;
    const ids = [...this._activeJobIds];
    this._activeJobIds = [];
    if (ids.length > 0) {
      try {
        await callOrbitPipe("cancel_job", { job_ids: ids }, 5000);
      } catch {
        // ignore
      }
    }
    this._broadcast({
      type: "assistantError",
      error: "Stopped by user.",
    });
  }

  async pickFilesToAttach() {
    const ws = getWorkspaceRoot();
    const activeEditor = vscode.window.activeTextEditor;
    const quickItems = [];

    if (activeEditor && activeEditor.document && activeEditor.document.uri.scheme === "file") {
      const rel = path.relative(ws, activeEditor.document.uri.fsPath).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..")) {
        quickItems.push({
          label: `$(file-code) ${rel}`,
          description: "Currently open file",
          relPath: rel,
        });
      }
    }

    const uris = await vscode.workspace.findFiles(
      "**/*",
      "**/{.git,node_modules,target,dist,agent-workspace,.blindbox}/**",
      250
    );
    for (const uri of uris) {
      const rel = path.relative(ws, uri.fsPath).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..")) continue;
      if (quickItems.some((q) => q.relPath === rel)) continue;
      quickItems.push({
        label: rel,
        relPath: rel,
      });
    }

    const picked = await vscode.window.showQuickPick(quickItems, {
      canPickMany: true,
      placeHolder: "Select workspace file(s) to attach to your message",
    });
    if (!picked || picked.length === 0) return;

    for (const item of picked) {
      if (!this._attachedFiles.includes(item.relPath)) {
        this._attachedFiles.push(item.relPath);
      }
    }
    this._broadcast({ type: "attachedFiles", files: this._attachedFiles });
  }

  _broadcast(payload) {
    if (this._sidebarView) {
      try {
        this._sidebarView.webview.postMessage(payload);
      } catch {}
    }
    if (this._rightPanel) {
      try {
        this._rightPanel.webview.postMessage(payload);
      } catch {}
    }
  }

  _wireWebview(webview, isRightPanel) {
    webview.onDidReceiveMessage(async (msg) => {
      if (msg.type === "refreshStatus") {
        await this.pushStatus(false);
      } else if (msg.type === "dockRight") {
        await this.openRightPanel();
        if (!isRightPanel) {
          try {
            await vscode.commands.executeCommand("workbench.view.explorer");
          } catch {}
        }
      } else if (msg.type === "newChat") {
        await this.resetConversation();
      } else if (msg.type === "pickFiles") {
        await this.pickFilesToAttach();
      } else if (msg.type === "removeFile") {
        this._attachedFiles = this._attachedFiles.filter((f) => f !== msg.path);
        this._broadcast({ type: "attachedFiles", files: this._attachedFiles });
      } else if (msg.type === "stopRun") {
        await this.cancelActiveRun();
      } else if (msg.type === "sendPrompt") {
        await this.handleUserPrompt(msg.text || "", msg.mode || "orchestrator", msg.verifyCmd || "");
      } else if (msg.type === "rollback") {
        await this.handleRollback(msg.jobId);
      } else if (msg.type === "openFile") {
        await this.openWorkspaceFile(msg.path || "");
      } else if (msg.type === "copyCode") {
        await vscode.env.clipboard.writeText(String(msg.code || ""));
        vscode.window.setStatusBarMessage("Copied code to clipboard", 2000);
      }
    });
  }

  async openWorkspaceFile(rawPath) {
    const ws = getWorkspaceRoot();
    const clean = String(rawPath || "")
      .replace(/^[+~PR-]\s+/, "")
      .replace(/^["'`]|["'`]$/g, "")
      .trim();
    if (!clean) return;
    const full = path.isAbsolute(clean) ? clean : path.join(ws, clean);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const doc = await vscode.workspace.openTextDocument(full);
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One,
        preserveFocus: false,
      });
    } else {
      vscode.window.showWarningMessage(`File not found: ${clean}`);
    }
  }

  async pushStatus(silent) {
    try {
      const caps = await callOrbitPipe("list_capabilities", {}, 4000);
      this._broadcast({
        type: "status",
        online: true,
        caps,
        workspace: path.basename(getWorkspaceRoot()),
        title: this._conversationTitle,
      });
    } catch (err) {
      if (!silent || true) {
        this._broadcast({
          type: "status",
          online: false,
          error: err.message,
          workspace: path.basename(getWorkspaceRoot()),
          title: this._conversationTitle,
        });
      }
    }
  }

  async handleRollback(jobId) {
    if (!jobId) return;
    try {
      const res = await callOrbitPipe("rollback_blindbox", { job_id: jobId }, 15000);
      this._broadcast({
        type: "rollbackResult",
        ok: true,
        jobId,
        restored: res.restored_files || [],
      });
    } catch (err) {
      this._broadcast({
        type: "rollbackResult",
        ok: false,
        jobId,
        error: err.message,
      });
    }
  }

  async handleUserPrompt(text, mode, verifyCmd) {
    const prompt = text.trim();
    if (!prompt) return;

    this._cancelledRun = false;
    const attachedNow = [...this._attachedFiles];
    this._attachedFiles = [];
    this._broadcast({ type: "attachedFiles", files: [] });

    const startedAt = Date.now();
    if (this._turnCount === 0) {
      this._conversationTitle = prompt.length > 38 ? prompt.slice(0, 38) + "..." : prompt;
      this._broadcast({ type: "setTitle", title: this._conversationTitle });
    }
    this._broadcast({ type: "userMessage", text: prompt, files: attachedNow });
    this._broadcast({ type: "busy", label: "Connecting to Lead Orchestrator..." });

    try {
      const caps = await callOrbitPipe("list_capabilities", {}, 5000);
      const totalSlots = caps.total_slots || 0;
      if (!caps.master_switch || totalSlots === 0) {
        this._broadcast({
          type: "assistantError",
          error:
            "No active Chrome accounts (total_slots=0). Open OrbitAgents.exe and turn ON at least 1 Chrome account.",
        });
        return;
      }

      const isOrches = mode !== "direct";
      let fullTask = prompt;

      // On Turn 1 of a Persistent Lead Orchestrator conversation, give it the lightweight workspace tree right away
      if (isOrches && this._turnCount === 0) {
        this._broadcast({
          type: "busy",
          label: `Scanning workspace for Lead Orchestrator (${totalSlots} Chrome acc)...`,
        });
        try {
          const scan = await callOrbitPipe(
            "scan_workspace",
            { max_depth: 4, max_entries: 250 },
            12000
          );
          if (scan && scan.tree_text) {
            fullTask = `[WORKSPACE FILE TREE]\n${scan.tree_text}\n\n[USER REQUEST]\n${prompt}`;
          }
        } catch {
          // proceed without pre-scan
        }
      }

      const subCount = Math.max(0, totalSlots - 1);
      this._broadcast({
        type: "busy",
        label: isOrches
          ? subCount > 0
            ? `Lead Orchestrator working (+ ${subCount} sub-workers ready)...`
            : "Lead Orchestrator working..."
          : "Running direct Chrome worker...",
      });

      const agentSpec = {
        name: isOrches ? "lead_orchestrator" : "direct_worker",
        role: "coder",
        task: fullTask,
        read_files: attachedNow,
        write_files: ["*"],
        verify_cmd: verifyCmd.trim() || undefined,
        session_key: isOrches ? this._sessionKey : undefined,
        is_orchestrator: isOrches,
      };

      // Dispatch first so we capture job_id for the Stop button, then await!
      const disp = await callOrbitPipe(
        "spawn_agents",
        {
          wait: false,
          agents: [agentSpec],
        },
        15000
      );
      const jobIds = (disp.agents || disp.jobs || []).map((j) => j.job_id).filter(Boolean);
      this._activeJobIds = jobIds;

      if (jobIds.length === 0) {
        throw new Error("OrbitAgents did not return a valid job_id.");
      }

      const runRes = await callOrbitPipe(
        "await_blindbox",
        {
          job_ids: jobIds,
          mode: "all",
          timeout_sec: 420,
        },
        430000
      );
      this._activeJobIds = [];

      if (this._cancelledRun) return;

      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const enrichedCompleted = (runRes.completed || []).map((job, idx) => {
        const extracted = readFullJobOutput(job);
        return {
          ...job,
          task_name: isOrches ? "Lead Orchestrator" : `Worker ${idx + 1}`,
          full_markdown: extracted.markdown,
          full_summary: extracted.summary,
        };
      });

      if (enrichedCompleted.length > 0) {
        this._turnCount += 1;
      }

      this._broadcast({
        type: "assistantResult",
        elapsedSec,
        isOrchestrator: isOrches,
        completed: enrichedCompleted,
        failed: runRes.failed || [],
      });
      await this.pushStatus(true);
    } catch (err) {
      this._activeJobIds = [];
      if (this._cancelledRun) return;
      this._broadcast({
        type: "assistantError",
        error: err.message || String(err),
      });
    }
  }

  _getHtml(isRightPanel) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  :root {
    --bg: #131317;
    --surface: #1b1b22;
    --surface-2: #23232d;
    --border: #2c2c38;
    --border-soft: #22222c;
    --accent: #8b5cf6;
    --accent-hover: #7c3aed;
    --accent-soft: #c4b5fd;
    --amber: #e2b86b;
    --text: #e6e6ee;
    --text-soft: #b8b8c8;
    --muted: #7d7d92;
    --ok: #34d399;
    --err: #f87171;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg);
    color: var(--text);
    font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 13.5px;
    line-height: 1.62;
  }
  .app {
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
  }

  /* Antigravity clean top bar */
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 7px 12px;
    border-bottom: 1px solid var(--border-soft);
    background: #16161b;
    flex-shrink: 0;
  }
  .title-wrap {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    flex: 1;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--muted);
    flex-shrink: 0;
  }
  .dot.on {
    background: var(--ok);
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.55);
  }
  .conv-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .top-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }
  .icon-btn {
    background: transparent;
    color: var(--text-soft);
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 3px 7px;
    font-size: 13px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .icon-btn:hover {
    background: var(--surface-2);
    border-color: var(--border);
    color: var(--text);
  }
  .subbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 4px 12px;
    font-size: 11px;
    color: var(--muted);
    background: #141419;
    border-bottom: 1px solid var(--border-soft);
    flex-shrink: 0;
  }
  .subbar span {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Messages area */
  .messages {
    flex: 1;
    overflow-y: auto;
    padding: 14px 14px 18px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .messages::-webkit-scrollbar { width: 6px; }
  .messages::-webkit-scrollbar-thumb { background: #2c2c38; border-radius: 3px; }

  .welcome {
    margin: auto 0;
    padding: 16px 8px;
    text-align: center;
    color: var(--text-soft);
  }
  .welcome h2 {
    margin: 0 0 6px;
    font-size: 16.5px;
    font-weight: 600;
    color: var(--text);
  }
  .welcome p {
    margin: 0 auto 14px;
    max-width: 340px;
    font-size: 12px;
    color: var(--muted);
  }
  .quick-chips {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 6px;
  }
  .quick-chip {
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text-soft);
    border-radius: 14px;
    padding: 5px 10px;
    font-size: 11.5px;
    cursor: pointer;
  }
  .quick-chip:hover {
    border-color: var(--accent);
    color: var(--text);
  }

  /* User message */
  .user-row {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
  }
  .user-bubble {
    background: #232032;
    border: 1px solid #393159;
    color: var(--text);
    border-radius: 12px;
    padding: 8px 12px;
    max-width: 92%;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 13px;
  }
  .user-files {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 4px;
  }
  .mini-chip {
    font-size: 11px;
    background: #1c1a27;
    border: 1px solid #322c4a;
    color: var(--accent-soft);
    border-radius: 5px;
    padding: 1px 6px;
  }

  /* Assistant response (Antigravity clean full-width Markdown) */
  .assistant-turn {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .worked-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    color: var(--muted);
    cursor: pointer;
    user-select: none;
    width: fit-content;
  }
  .worked-toggle:hover { color: var(--text-soft); }
  .worked-details {
    display: none;
    background: var(--surface);
    border: 1px solid var(--border-soft);
    border-radius: 8px;
    padding: 7px 10px;
    font-size: 11.5px;
    color: var(--text-soft);
    flex-direction: column;
    gap: 5px;
  }
  .worked-details.open { display: flex; }
  .worker-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 3px 0;
  }

  .md-body {
    color: var(--text);
    font-size: 13.5px;
    line-height: 1.65;
    word-break: break-word;
  }
  .md-body h1, .md-body h2, .md-body h3 {
    margin: 12px 0 6px;
    font-weight: 600;
    color: #f3f3fa;
    line-height: 1.35;
  }
  .md-body h1 { font-size: 16px; }
  .md-body h2 { font-size: 14.5px; }
  .md-body h3 { font-size: 13.5px; color: var(--accent-soft); }
  .md-body p { margin: 5px 0 9px; }
  .md-body ul, .md-body ol {
    margin: 5px 0 9px;
    padding-left: 19px;
  }
  .md-body li { margin: 3px 0; }
  .md-body strong { color: #ffffff; font-weight: 600; }
  .md-body code.inline {
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: 12px;
    background: #23222b;
    color: var(--amber);
    border: 1px solid #302e3b;
    border-radius: 4px;
    padding: 1px 4px;
  }
  .code-wrap {
    margin: 8px 0;
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    background: #0e0e12;
  }
  .code-hdr {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 4px 9px;
    background: #191922;
    border-bottom: 1px solid var(--border);
    font-size: 11px;
    color: var(--muted);
  }
  .copy-btn {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text-soft);
    border-radius: 4px;
    padding: 1px 6px;
    font-size: 10.5px;
    cursor: pointer;
  }
  .copy-btn:hover { background: var(--surface-2); color: var(--text); }
  .code-wrap pre {
    margin: 0;
    padding: 9px 11px;
    overflow-x: auto;
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: 12px;
    line-height: 1.5;
    color: #dcdcf0;
  }
  .md-body table {
    width: 100%;
    border-collapse: collapse;
    margin: 8px 0;
    font-size: 12px;
  }
  .md-body th, .md-body td {
    border: 1px solid var(--border);
    padding: 5px 7px;
    text-align: left;
  }
  .md-body th {
    background: var(--surface);
    color: var(--accent-soft);
  }

  .files-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    margin-top: 2px;
  }
  .file-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: #1d1d26;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 2px 7px;
    font-size: 11.5px;
    color: #7cc4fa;
    cursor: pointer;
  }
  .file-pill:hover { border-color: var(--accent); background: #252336; }
  .ext-badge {
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: 9.5px;
    font-weight: 700;
    padding: 1px 3px;
    border-radius: 3px;
    background: rgba(226, 184, 107, 0.16);
    color: var(--amber);
  }
  .undo-btn {
    background: rgba(248, 113, 113, 0.12);
    border: 1px solid rgba(248, 113, 113, 0.35);
    color: #fca5a5;
    border-radius: 6px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
  }
  .undo-btn:hover { background: rgba(248, 113, 113, 0.24); }
  .badge {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 5px;
    border-radius: 4px;
  }
  .badge.ok { background: rgba(52, 211, 153, 0.14); color: var(--ok); }
  .badge.err { background: rgba(248, 113, 113, 0.14); color: var(--err); }
  .error-box {
    background: rgba(248, 113, 113, 0.08);
    border: 1px solid rgba(248, 113, 113, 0.35);
    color: #fecaca;
    border-radius: 8px;
    padding: 9px 11px;
    font-size: 12px;
  }

  /* Busy progress bar */
  .busy-bar {
    display: none;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    font-size: 11.5px;
    color: var(--accent-soft);
    background: rgba(139, 92, 246, 0.08);
    border-top: 1px solid rgba(139, 92, 246, 0.22);
    flex-shrink: 0;
  }
  .busy-bar.show { display: flex; }
  .spinner {
    width: 11px;
    height: 11px;
    border: 2px solid rgba(196, 181, 253, 0.28);
    border-top-color: var(--accent-soft);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    flex-shrink: 0;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Antigravity-grade responsive bottom composer (ZERO overflow at any width!) */
  .composer-wrap {
    padding: 8px 10px 10px;
    border-top: 1px solid var(--border-soft);
    background: #141419;
    flex-shrink: 0;
  }
  .composer-box {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 8px 10px 7px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .composer-box:focus-within { border-color: var(--accent); }
  .attached-row {
    display: none;
    flex-wrap: wrap;
    gap: 5px;
  }
  .attached-row.show { display: flex; }
  .att-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: #252236;
    border: 1px solid #3c3460;
    color: var(--accent-soft);
    border-radius: 6px;
    padding: 2px 6px;
    font-size: 11px;
  }
  .att-chip button {
    background: none;
    border: none;
    color: var(--muted);
    cursor: pointer;
    padding: 0 2px;
    font-size: 12px;
  }
  .att-chip button:hover { color: #fff; }
  textarea {
    width: 100%;
    min-height: 40px;
    max-height: 160px;
    resize: none;
    background: transparent;
    color: var(--text);
    border: none;
    outline: none;
    font-family: inherit;
    font-size: 13px;
    line-height: 1.45;
  }
  textarea::placeholder { color: var(--muted); }
  .verify-row {
    display: none;
  }
  .verify-row.show { display: flex; }
  .verify-in {
    width: 100%;
    background: #14141b;
    color: var(--text-soft);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 4px 8px;
    font-size: 11.5px;
    outline: none;
  }
  .verify-in:focus { border-color: var(--accent); }
  .composer-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
  }
  .composer-left {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    flex: 1;
  }
  .tool-btn {
    background: transparent;
    border: 1px solid transparent;
    color: var(--text-soft);
    border-radius: 6px;
    width: 26px;
    height: 26px;
    font-size: 14px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .tool-btn:hover {
    background: var(--surface-2);
    border-color: var(--border);
    color: #fff;
  }
  .tool-btn.active {
    background: rgba(139, 92, 246, 0.18);
    border-color: rgba(139, 92, 246, 0.45);
    color: var(--accent-soft);
  }
  select.mode-sel {
    background: transparent;
    color: var(--text-soft);
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 3px 5px;
    font-size: 11.5px;
    outline: none;
    cursor: pointer;
    min-width: 0;
    max-width: 100%;
    text-overflow: ellipsis;
  }
  select.mode-sel:hover {
    background: var(--surface-2);
    border-color: var(--border);
    color: #fff;
  }
  select.mode-sel option {
    background: #1b1b22;
    color: #e6e6ee;
  }
  .action-btn {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    border: none;
    background: var(--accent);
    color: #fff;
    font-size: 14px;
    font-weight: 700;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .action-btn:hover { background: var(--accent-hover); }
  .action-btn.stop {
    background: #dc2626;
    border-radius: 7px;
    font-size: 11px;
  }
  .action-btn.stop:hover { background: #b91c1c; }
</style>
</head>
<body>
<div class="app">
  <div class="topbar">
    <div class="title-wrap">
      <span id="dot" class="dot"></span>
      <span id="convTitle" class="conv-title">New OrbitAgents Chat</span>
    </div>
    <div class="top-actions">
      ${
        isRightPanel
          ? ""
          : `<button class="icon-btn" id="dockRightBtn" title="Open as dedicated Right Panel">◨</button>`
      }
      <button class="icon-btn" id="newChatBtn" title="New conversation (resets Lead Orchestrator chat)">＋</button>
      <button class="icon-btn" id="refreshBtn" title="Refresh status">↻</button>
    </div>
  </div>
  <div class="subbar">
    <span id="statusText">Connecting to OrbitAgents...</span>
    <span id="wsText"></span>
  </div>

  <div id="messages" class="messages">
    <div id="welcome" class="welcome">
      <h2>OrbitAgents</h2>
      <p>Persistent Lead Orchestrator + parallel Chrome Sub-Workers with terminal commands, Autonomous CRUD &amp; 1-click Undo.</p>
      <div class="quick-chips">
        <button class="quick-chip" data-q="Hãy khảo sát toàn bộ cấu trúc dự án này và giải thích chi tiết chức năng từng file">Phân tích cấu trúc dự án</button>
        <button class="quick-chip" data-q="Review codebase hiện tại, tìm bug tiềm ẩn và đề xuất phương án sửa">Review &amp; tìm lỗi</button>
        <button class="quick-chip" data-q="Tạo file README.md chuyên nghiệp mô tả đầy đủ kiến trúc và cách sử dụng dự án này">Tạo README.md</button>
      </div>
    </div>
  </div>

  <div id="busyBar" class="busy-bar">
    <span class="spinner"></span>
    <span id="busyLabel">Working...</span>
  </div>

  <div class="composer-wrap">
    <div class="composer-box">
      <div id="attachedRow" class="attached-row"></div>
      <textarea id="prompt" rows="2" placeholder="Ask anything... (Enter to send, Shift+Enter for newline)"></textarea>
      <div id="verifyRow" class="verify-row">
        <input id="verifyCmd" class="verify-in" placeholder="Optional verify command (e.g. npm test, cargo check)" />
      </div>
      <div class="composer-footer">
        <div class="composer-left">
          <button id="attachBtn" class="tool-btn" title="Attach workspace file(s)">＋</button>
          <select id="mode" class="mode-sel" title="Agent Mode">
            <option value="orchestrator">Lead Orchestrator</option>
            <option value="direct">Fast Direct (1 Worker)</option>
          </select>
          <button id="verifyToggle" class="tool-btn" title="Toggle Verify Command">⌘</button>
        </div>
        <button id="actionBtn" class="action-btn" title="Send (Enter)">↑</button>
      </div>
    </div>
  </div>
</div>

<script>
  const vscode = acquireVsCodeApi();
  const messagesEl = document.getElementById("messages");
  const promptEl = document.getElementById("prompt");
  const actionBtn = document.getElementById("actionBtn");
  const modeEl = document.getElementById("mode");
  const verifyEl = document.getElementById("verifyCmd");
  const verifyRow = document.getElementById("verifyRow");
  const verifyToggle = document.getElementById("verifyToggle");
  const attachBtn = document.getElementById("attachBtn");
  const attachedRow = document.getElementById("attachedRow");
  const busyBar = document.getElementById("busyBar");
  const busyLabel = document.getElementById("busyLabel");
  const dotEl = document.getElementById("dot");
  const convTitleEl = document.getElementById("convTitle");
  const statusText = document.getElementById("statusText");
  const wsText = document.getElementById("wsText");
  let isBusy = false;

  const dockBtn = document.getElementById("dockRightBtn");
  if (dockBtn) dockBtn.onclick = () => vscode.postMessage({ type: "dockRight" });
  document.getElementById("newChatBtn").onclick = () => vscode.postMessage({ type: "newChat" });
  document.getElementById("refreshBtn").onclick = () => vscode.postMessage({ type: "refreshStatus" });
  attachBtn.onclick = () => vscode.postMessage({ type: "pickFiles" });
  verifyToggle.onclick = () => {
    const on = verifyRow.classList.toggle("show");
    verifyToggle.classList.toggle("active", on);
    if (on) verifyEl.focus();
  };

  // Auto-grow textarea like Antigravity
  promptEl.addEventListener("input", () => {
    promptEl.style.height = "auto";
    promptEl.style.height = Math.min(promptEl.scrollHeight, 160) + "px";
  });

  document.querySelectorAll(".quick-chip").forEach((btn) => {
    btn.onclick = () => {
      promptEl.value = btn.getAttribute("data-q") || "";
      sendCurrent();
    };
  });

  function escHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fileBadge(filePath) {
    const clean = String(filePath || "").replace(/^[+~PR-]\\s+/, "").trim();
    const parts = clean.split(".");
    const ext = parts.length > 1 ? parts.pop().toUpperCase().slice(0, 4) : "FILE";
    return { clean, ext };
  }

  function renderMarkdown(md) {
    const codeBlocks = [];
    let src = String(md || "").replace(/\\r\\n/g, "\\n");

    src = src.replace(/\`\`\`([a-zA-Z0-9_+-]*)\\n([\\s\\S]*?)\`\`\`/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push({ lang: lang || "code", code: code.replace(/\\n$/, "") });
      return "\\n@@CODEBLOCK_" + idx + "@@\\n";
    });

    const lines = src.split("\\n");
    let html = "";
    let inUl = false;
    let inOl = false;
    let inTable = false;

    const closeLists = () => {
      if (inUl) { html += "</ul>"; inUl = false; }
      if (inOl) { html += "</ol>"; inOl = false; }
      if (inTable) { html += "</tbody></table>"; inTable = false; }
    };

    const inlineFormat = (line) => {
      let out = escHtml(line);
      out = out.replace(/\`([^\`]+)\`/g, '<code class="inline">$1</code>');
      out = out.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
      out = out.replace(/(^|[^*])\\*([^*]+)\\*(?!\\*)/g, "$1<em>$2</em>");
      return out;
    };

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const cbMatch = trimmed.match(/^@@CODEBLOCK_(\\d+)@@$/);
      if (cbMatch) {
        closeLists();
        const block = codeBlocks[Number(cbMatch[1])];
        const b64 = btoa(unescape(encodeURIComponent(block.code)));
        html +=
          '<div class="code-wrap">' +
            '<div class="code-hdr"><span>' + escHtml(block.lang) + '</span>' +
            '<button class="copy-btn" data-code-b64="' + b64 + '">Copy</button></div>' +
            '<pre><code>' + escHtml(block.code) + '</code></pre>' +
          '</div>';
        continue;
      }

      if (!trimmed) { closeLists(); continue; }

      if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
        const cells = trimmed.slice(1, -1).split("|").map((c) => c.trim());
        const nextLine = (lines[i + 1] || "").trim();
        if (!inTable && /^\\|?[\\s:-]+(\\|[\\s:-]+)+\\|?$/.test(nextLine)) {
          closeLists();
          html += "<table><thead><tr>" + cells.map((c) => "<th>" + inlineFormat(c) + "</th>").join("") + "</tr></thead><tbody>";
          inTable = true;
          i++;
          continue;
        } else if (inTable) {
          html += "<tr>" + cells.map((c) => "<td>" + inlineFormat(c) + "</td>").join("") + "</tr>";
          continue;
        }
      } else if (inTable) {
        html += "</tbody></table>";
        inTable = false;
      }

      const hMatch = trimmed.match(/^(#{1,3})\\s+(.*)$/);
      if (hMatch) {
        closeLists();
        const lvl = hMatch[1].length;
        html += "<h" + lvl + ">" + inlineFormat(hMatch[2]) + "</h" + lvl + ">";
        continue;
      }

      const ulMatch = trimmed.match(/^[-*•]\\s+(.*)$/);
      if (ulMatch) {
        if (inOl) { html += "</ol>"; inOl = false; }
        if (!inUl) { html += "<ul>"; inUl = true; }
        html += "<li>" + inlineFormat(ulMatch[1]) + "</li>";
        continue;
      }

      const olMatch = trimmed.match(/^\\d+\\.\\s+(.*)$/);
      if (olMatch) {
        if (inUl) { html += "</ul>"; inUl = false; }
        if (!inOl) { html += "<ol>"; inOl = true; }
        html += "<li>" + inlineFormat(olMatch[1]) + "</li>";
        continue;
      }

      closeLists();
      html += "<p>" + inlineFormat(trimmed) + "</p>";
    }
    closeLists();
    return html;
  }

  function hideWelcome() {
    const w = document.getElementById("welcome");
    if (w) w.remove();
  }

  function scrollBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function setBusy(busy, label) {
    isBusy = busy;
    busyBar.classList.toggle("show", busy);
    if (label) busyLabel.textContent = label;
    if (busy) {
      actionBtn.classList.add("stop");
      actionBtn.textContent = "■";
      actionBtn.title = "Stop running task";
    } else {
      actionBtn.classList.remove("stop");
      actionBtn.textContent = "↑";
      actionBtn.title = "Send (Enter)";
    }
    scrollBottom();
  }

  function sendCurrent() {
    if (isBusy) {
      vscode.postMessage({ type: "stopRun" });
      return;
    }
    const text = promptEl.value.trim();
    if (!text) return;
    promptEl.value = "";
    promptEl.style.height = "auto";
    vscode.postMessage({
      type: "sendPrompt",
      text,
      mode: modeEl.value,
      verifyCmd: verifyEl.value,
    });
  }

  actionBtn.onclick = sendCurrent;
  promptEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!isBusy) sendCurrent();
    }
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "status") {
      if (msg.title) convTitleEl.textContent = msg.title;
      wsText.textContent = msg.workspace || "";
      if (msg.online && msg.caps) {
        dotEl.classList.add("on");
        const slots = msg.caps.total_slots || 0;
        const subs = Math.max(0, slots - 1);
        const model = msg.caps.selected_model || msg.caps.active_model || "Gemini";
        statusText.textContent =
          slots >= 2
            ? "1 Lead + " + subs + " Workers • " + model
            : slots + " Chrome acc • " + model;
      } else {
        dotEl.classList.remove("on");
        statusText.textContent = "OFFLINE — waiting for OrbitAgents.exe...";
      }
    } else if (msg.type === "attachedFiles") {
      const files = msg.files || [];
      attachedRow.innerHTML = "";
      attachedRow.classList.toggle("show", files.length > 0);
      files.forEach((f) => {
        const chip = document.createElement("span");
        chip.className = "att-chip";
        const lbl = document.createElement("span");
        lbl.textContent = "@" + f;
        const rm = document.createElement("button");
        rm.textContent = "×";
        rm.onclick = () => vscode.postMessage({ type: "removeFile", path: f });
        chip.appendChild(lbl);
        chip.appendChild(rm);
        attachedRow.appendChild(chip);
      });
    } else if (msg.type === "setTitle") {
      convTitleEl.textContent = msg.title || "OrbitAgents";
    } else if (msg.type === "resetChat") {
      convTitleEl.textContent = msg.title || "New OrbitAgents Chat";
      messagesEl.innerHTML =
        '<div id="welcome" class="welcome"><h2>OrbitAgents</h2>' +
        '<p>Persistent Lead Orchestrator ready for a fresh conversation.</p></div>';
      setBusy(false);
    } else if (msg.type === "userMessage") {
      hideWelcome();
      const row = document.createElement("div");
      row.className = "user-row";
      if (Array.isArray(msg.files) && msg.files.length > 0) {
        const fDiv = document.createElement("div");
        fDiv.className = "user-files";
        msg.files.forEach((f) => {
          const mc = document.createElement("span");
          mc.className = "mini-chip";
          mc.textContent = "@" + f;
          fDiv.appendChild(mc);
        });
        row.appendChild(fDiv);
      }
      const bubble = document.createElement("div");
      bubble.className = "user-bubble";
      bubble.textContent = msg.text;
      row.appendChild(bubble);
      messagesEl.appendChild(row);
      scrollBottom();
    } else if (msg.type === "busy") {
      setBusy(true, msg.label);
    } else if (msg.type === "assistantError") {
      hideWelcome();
      setBusy(false);
      const box = document.createElement("div");
      box.className = "error-box";
      box.textContent = "Error: " + msg.error;
      messagesEl.appendChild(box);
      scrollBottom();
    } else if (msg.type === "assistantResult") {
      hideWelcome();
      setBusy(false);
      const turn = document.createElement("div");
      turn.className = "assistant-turn";

      const completed = msg.completed || [];
      const failed = msg.failed || [];
      const secs = msg.elapsedSec || 1;
      const turnsUsed = completed.reduce((acc, j) => acc + (j.tool_turns || 0), 0);
      const stepTxt = turnsUsed > 0 ? " • " + turnsUsed + " tool steps" : "";

      const toggle = document.createElement("div");
      toggle.className = "worked-toggle";
      toggle.textContent = "Worked for " + secs + "s" + stepTxt + " ▸";

      const details = document.createElement("div");
      details.className = "worked-details";
      toggle.onclick = () => {
        const open = details.classList.toggle("open");
        toggle.textContent = "Worked for " + secs + "s" + stepTxt + (open ? " ▾" : " ▸");
      };

      completed.forEach((job) => {
        const wRow = document.createElement("div");
        wRow.className = "worker-row";
        const left = document.createElement("span");
        const slot = job.assigned_slot_id ? " (" + job.assigned_slot_id + ")" : "";
        const vStatus =
          job.verify_status && job.verify_status !== "skipped"
            ? " • Verify: " + job.verify_status
            : "";
        left.innerHTML =
          '<span class="badge ok">DONE</span> ' +
          escHtml(job.task_name || "OrbitAgent") +
          escHtml(slot + vStatus);
        wRow.appendChild(left);
        if (job.backup_id && job.job_id) {
          const uBtn = document.createElement("button");
          uBtn.className = "undo-btn";
          uBtn.textContent = "Undo";
          uBtn.onclick = () => vscode.postMessage({ type: "rollback", jobId: job.job_id });
          wRow.appendChild(uBtn);
        }
        details.appendChild(wRow);
      });

      failed.forEach((job) => {
        const wRow = document.createElement("div");
        wRow.className = "worker-row";
        wRow.innerHTML =
          '<span class="badge err">FAILED</span> ' +
          escHtml(job.error_code || job.status || "Error");
        details.appendChild(wRow);
      });

      turn.appendChild(toggle);
      turn.appendChild(details);

      const mdContainer = document.createElement("div");
      mdContainer.className = "md-body";
      let combinedHtml = "";
      completed.forEach((job) => {
        combinedHtml += renderMarkdown(job.full_markdown || job.full_summary || "Done.");
      });
      if (completed.length === 0 && failed.length > 0) {
        combinedHtml =
          '<div class="error-box">' +
          failed
            .map((f) => escHtml((f.error_code || "FAILED") + ": " + (f.summary || "")))
            .join("<br/>") +
          "</div>";
      }
      mdContainer.innerHTML = combinedHtml;

      mdContainer.querySelectorAll(".copy-btn").forEach((btn) => {
        btn.onclick = () => {
          const b64 = btn.getAttribute("data-code-b64") || "";
          const code = decodeURIComponent(escape(atob(b64)));
          vscode.postMessage({ type: "copyCode", code });
          btn.textContent = "Copied!";
          setTimeout(() => { btn.textContent = "Copy"; }, 1500);
        };
      });
      turn.appendChild(mdContainer);

      const allApplied = [];
      const undoJobs = [];
      completed.forEach((job) => {
        if (Array.isArray(job.applied_files)) {
          job.applied_files.forEach((f) => {
            if (!allApplied.includes(f)) allApplied.push(f);
          });
        }
        if (job.backup_id && job.job_id) undoJobs.push(job.job_id);
      });

      if (allApplied.length > 0 || undoJobs.length > 0) {
        const fBar = document.createElement("div");
        fBar.className = "files-bar";
        allApplied.forEach((f) => {
          const info = fileBadge(f);
          const pill = document.createElement("span");
          pill.className = "file-pill";
          pill.innerHTML =
            '<span class="ext-badge">' + escHtml(info.ext) + "</span>" + escHtml(info.clean);
          pill.title = "Open in left editor without covering OrbitAgents";
          pill.onclick = () => vscode.postMessage({ type: "openFile", path: info.clean });
          fBar.appendChild(pill);
        });
        undoJobs.forEach((jid) => {
          const uBtn = document.createElement("button");
          uBtn.className = "undo-btn";
          uBtn.textContent = "↩ Undo Changes";
          uBtn.onclick = () => vscode.postMessage({ type: "rollback", jobId: jid });
          fBar.appendChild(uBtn);
        });
        turn.appendChild(fBar);
      }

      messagesEl.appendChild(turn);
      scrollBottom();
    } else if (msg.type === "rollbackResult") {
      const box = document.createElement("div");
      box.className = msg.ok ? "worked-details open" : "error-box";
      box.textContent = msg.ok
        ? "↩ Rolled back " + msg.jobId + " (" + (msg.restored || []).join(", ") + ")"
        : "Rollback failed: " + msg.error;
      messagesEl.appendChild(box);
      scrollBottom();
    }
  });
</script>
</body>
</html>`;
  }
}

function activate(context) {
  const controller = new OrbitChatController(context);
  context.subscriptions.push({ dispose: () => controller.dispose() });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      "orbitagents.chatView",
      {
        resolveWebviewView(webviewView) {
          controller.attachSidebar(webviewView);
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("orbitagents.openRightPanel", () =>
      controller.openRightPanel()
    ),
    vscode.commands.registerCommand("orbitagents.newChat", () =>
      controller.resetConversation()
    )
  );

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = "$(sparkle) OrbitAgents";
  statusItem.tooltip = "Open OrbitAgents Chat Panel on the Right (Ctrl+Alt+O)";
  statusItem.command = "orbitagents.openRightPanel";
  statusItem.show();
  context.subscriptions.push(statusItem);
}

function deactivate() {}

module.exports = { activate, deactivate };
