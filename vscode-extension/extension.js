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

function callOrbitPipe(toolName, argsObj, timeoutMs = 360000) {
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

  // Strip raw <blindbox_ops>...</blindbox_ops> XML if files were already applied cleanly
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
    this._history = []; // { role: 'user'|'assistant', text, summary }
    this._conversationTitle = "New OrbitAgents Chat";
    this._lastStatus = null;
  }

  attachSidebar(webviewView) {
    this._sidebarView = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this._getHtml(false);
    this._wireWebview(webviewView.webview, false);
    void this.pushStatus();
  }

  async openRightPanel() {
    if (this._rightPanel) {
      this._rightPanel.reveal(vscode.ViewColumn.Beside, false);
      void this.pushStatus();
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

    // Lock the right chat editor group so opening code files NEVER overwrites the chat panel!
    try {
      await vscode.commands.executeCommand("workbench.action.lockEditorGroup");
    } catch {
      // ignore if unsupported
    }

    void this.pushStatus();
  }

  resetConversation() {
    this._history = [];
    this._conversationTitle = "New OrbitAgents Chat";
    this._broadcast({ type: "resetChat", title: this._conversationTitle });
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
        await this.pushStatus();
      } else if (msg.type === "dockRight") {
        await this.openRightPanel();
        if (!isRightPanel) {
          // Restore Explorer on the left so user has Explorer (Left) + Code (Center) + OrbitAgents (Right)
          try {
            await vscode.commands.executeCommand("workbench.view.explorer");
          } catch {}
        }
      } else if (msg.type === "newChat") {
        this.resetConversation();
      } else if (msg.type === "sendPrompt") {
        await this.handleUserPrompt(msg.text || "", msg.mode || "auto", msg.verifyCmd || "");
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
      // Always open in Column One (left/center code editor), NEVER overwriting OrbitAgents on the right!
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One,
        preserveFocus: false,
      });
    } else {
      vscode.window.showWarningMessage(`File not found: ${clean}`);
    }
  }

  async pushStatus() {
    try {
      const caps = await callOrbitPipe("list_capabilities", {}, 5000);
      this._lastStatus = {
        type: "status",
        online: true,
        caps,
        workspace: path.basename(getWorkspaceRoot()),
        title: this._conversationTitle,
      };
      this._broadcast(this._lastStatus);
    } catch (err) {
      this._lastStatus = {
        type: "status",
        online: false,
        error: err.message,
        workspace: path.basename(getWorkspaceRoot()),
        title: this._conversationTitle,
      };
      this._broadcast(this._lastStatus);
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

    const startedAt = Date.now();
    if (this._history.length === 0) {
      this._conversationTitle = prompt.length > 42 ? prompt.slice(0, 42) + "..." : prompt;
      this._broadcast({ type: "setTitle", title: this._conversationTitle });
    }
    this._broadcast({ type: "userMessage", text: prompt });
    this._broadcast({ type: "busy", label: "Checking OrbitAgents worker pool..." });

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

      // Build compact multi-turn conversation memory (last 4 turns)
      const recentMemory =
        this._history.length > 0
          ? "Previous conversation context:\n" +
            this._history
              .slice(-4)
              .map((h) => `- ${h.role.toUpperCase()}: ${h.summary}`)
              .join("\n") +
            "\n\n"
          : "";

      const useWebOrches = mode === "auto" && totalSlots >= 2;
      let agentsToRun = [];

      if (useWebOrches) {
        this._broadcast({
          type: "busy",
          label: `Planning with Web Orchestrator (${totalSlots} Chrome accounts)...`,
        });
        const scan = await callOrbitPipe(
          "scan_workspace",
          { max_depth: 4, max_entries: 250 },
          15000
        );
        const planPrompt =
          `You are a Web Orchestrator Architect. Decompose the user goal into 1 to ${Math.min(
            totalSlots,
            5
          )} independent parallel subtasks with NON-OVERLAPPING write_files.\n` +
          `For simple single-file creation/editing or quick questions, return ONLY 1 subtask.\n` +
          `Output ONLY a valid JSON array inside <blindbox_out>:\n` +
          `[{"name":"sub1","role":"coder","task":"...","read_files":[],"write_files":["..."]}]\n\n` +
          `${recentMemory}Workspace tree:\n${scan.tree_text || ""}\n\nUser goal:\n${prompt}`;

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
                task: recentMemory ? `${recentMemory}${item.task || prompt}` : item.task || prompt,
                verify_cmd: item.verify_cmd || (verifyCmd.trim() || undefined),
              }));
            }
          } catch {
            // fallback below
          }
        }
      }

      if (agentsToRun.length === 0) {
        agentsToRun.push({
          name: "worker_1",
          role: "coder",
          task: `${recentMemory}${prompt}`,
          read_files: [],
          write_files: ["*"],
          verify_cmd: verifyCmd.trim() || undefined,
        });
      }

      this._broadcast({
        type: "busy",
        label: `Running ${agentsToRun.length} autonomous Chrome worker(s)...`,
      });

      const runRes = await callOrbitPipe("spawn_agents", {
        wait: true,
        timeout_sec: 300,
        agents: agentsToRun,
      });

      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const enrichedCompleted = (runRes.completed || []).map((job, idx) => {
        const extracted = readFullJobOutput(job);
        const taskName =
          (agentsToRun[idx] && agentsToRun[idx].name) || job.name || `worker_${idx + 1}`;
        return {
          ...job,
          task_name: taskName,
          full_markdown: extracted.markdown,
          full_summary: extracted.summary,
        };
      });

      const memorySummary = enrichedCompleted
        .map((j) => {
          const files = (j.applied_files || []).join(", ");
          const sum = (j.full_summary || j.full_markdown || "").slice(0, 260);
          return files ? `[${files}] ${sum}` : sum;
        })
        .join(" | ");
      this._history.push({ role: "user", summary: prompt.slice(0, 220) });
      this._history.push({ role: "assistant", summary: memorySummary.slice(0, 320) });

      this._broadcast({
        type: "assistantResult",
        elapsedSec,
        workerCount: agentsToRun.length,
        completed: enrichedCompleted,
        failed: runRes.failed || [],
      });
      await this.pushStatus();
    } catch (err) {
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
    --surface-2: #22222b;
    --border: #2b2b36;
    --border-soft: #24242e;
    --accent: #8b5cf6;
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

  /* Antigravity-style clean top bar */
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 14px;
    border-bottom: 1px solid var(--border-soft);
    background: #16161b;
    flex-shrink: 0;
  }
  .title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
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
    gap: 4px;
    flex-shrink: 0;
  }
  .icon-btn {
    background: transparent;
    color: var(--text-soft);
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 4px 8px;
    font-size: 12px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .icon-btn:hover {
    background: var(--surface-2);
    border-color: var(--border);
    color: var(--text);
  }
  .icon-btn.highlight {
    background: rgba(139, 92, 246, 0.16);
    border-color: rgba(139, 92, 246, 0.35);
    color: var(--accent-soft);
  }
  .subbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 14px;
    font-size: 11.5px;
    color: var(--muted);
    background: #141419;
    border-bottom: 1px solid var(--border-soft);
    flex-shrink: 0;
  }

  /* Chat scroll area */
  .messages {
    flex: 1;
    overflow-y: auto;
    padding: 16px 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .messages::-webkit-scrollbar { width: 6px; }
  .messages::-webkit-scrollbar-thumb { background: #2c2c38; border-radius: 3px; }

  .welcome {
    margin: auto 0;
    padding: 20px 14px;
    text-align: center;
    color: var(--text-soft);
  }
  .welcome h2 {
    margin: 0 0 8px;
    font-size: 17px;
    font-weight: 600;
    color: var(--text);
  }
  .welcome p {
    margin: 0 auto 14px;
    max-width: 380px;
    font-size: 12.5px;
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
    border-radius: 16px;
    padding: 5px 11px;
    font-size: 12px;
    cursor: pointer;
  }
  .quick-chip:hover {
    border-color: var(--accent);
    color: var(--text);
  }

  /* User message pill */
  .user-row {
    display: flex;
    justify-content: flex-end;
  }
  .user-bubble {
    background: #232032;
    border: 1px solid #393159;
    color: var(--text);
    border-radius: 12px;
    padding: 9px 13px;
    max-width: 90%;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 13.5px;
  }

  /* Antigravity-style clean full-width assistant response */
  .assistant-turn {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .worked-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--muted);
    cursor: pointer;
    user-select: none;
    padding: 2px 0;
    width: fit-content;
  }
  .worked-toggle:hover { color: var(--text-soft); }
  .worked-details {
    display: none;
    background: var(--surface);
    border: 1px solid var(--border-soft);
    border-radius: 8px;
    padding: 8px 10px;
    font-size: 12px;
    color: var(--text-soft);
    flex-direction: column;
    gap: 6px;
  }
  .worked-details.open { display: flex; }
  .worker-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 0;
    border-bottom: 1px solid var(--border-soft);
  }
  .worker-row:last-child { border-bottom: none; }

  /* Markdown typography matching Antigravity IDE */
  .md-body {
    color: var(--text);
    font-size: 13.5px;
    line-height: 1.66;
    word-break: break-word;
  }
  .md-body h1, .md-body h2, .md-body h3 {
    margin: 14px 0 6px;
    font-weight: 600;
    color: #f3f3fa;
    line-height: 1.35;
  }
  .md-body h1 { font-size: 16.5px; }
  .md-body h2 { font-size: 15px; }
  .md-body h3 { font-size: 14px; color: var(--accent-soft); }
  .md-body p { margin: 6px 0 10px; }
  .md-body ul, .md-body ol {
    margin: 6px 0 10px;
    padding-left: 20px;
  }
  .md-body li { margin: 4px 0; }
  .md-body strong { color: #ffffff; font-weight: 600; }
  .md-body code.inline {
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: 12.2px;
    background: #23222b;
    color: var(--amber);
    border: 1px solid #302e3b;
    border-radius: 4px;
    padding: 1px 5px;
  }
  .code-wrap {
    margin: 10px 0;
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    background: #0e0e12;
  }
  .code-hdr {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 4px 10px;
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
    padding: 1px 7px;
    font-size: 11px;
    cursor: pointer;
  }
  .copy-btn:hover { background: var(--surface-2); color: var(--text); }
  .code-wrap pre {
    margin: 0;
    padding: 10px 12px;
    overflow-x: auto;
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: 12.3px;
    line-height: 1.5;
    color: #dcdcf0;
  }
  .md-body table {
    width: 100%;
    border-collapse: collapse;
    margin: 10px 0;
    font-size: 12.5px;
  }
  .md-body th, .md-body td {
    border: 1px solid var(--border);
    padding: 6px 8px;
    text-align: left;
  }
  .md-body th {
    background: var(--surface);
    color: var(--accent-soft);
    font-weight: 600;
  }

  /* File pills like Antigravity (JS extension.js) */
  .files-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-top: 4px;
  }
  .file-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: #1d1d26;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 3px 8px;
    font-size: 12px;
    color: #7cc4fa;
    cursor: pointer;
  }
  .file-pill:hover {
    border-color: var(--accent);
    background: #252336;
  }
  .ext-badge {
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: 10px;
    font-weight: 700;
    padding: 1px 4px;
    border-radius: 3px;
    background: rgba(226, 184, 107, 0.16);
    color: var(--amber);
  }
  .undo-btn {
    background: rgba(248, 113, 113, 0.12);
    border: 1px solid rgba(248, 113, 113, 0.35);
    color: #fca5a5;
    border-radius: 6px;
    padding: 3px 9px;
    font-size: 11.5px;
    cursor: pointer;
  }
  .undo-btn:hover { background: rgba(248, 113, 113, 0.24); }
  .badge {
    font-size: 10.5px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 4px;
  }
  .badge.ok { background: rgba(52, 211, 153, 0.14); color: var(--ok); }
  .badge.err { background: rgba(248, 113, 113, 0.14); color: var(--err); }

  .error-box {
    background: rgba(248, 113, 113, 0.08);
    border: 1px solid rgba(248, 113, 113, 0.35);
    color: #fecaca;
    border-radius: 8px;
    padding: 10px 12px;
    font-size: 12.5px;
  }
  .section-divider {
    border: none;
    border-top: 1px solid var(--border-soft);
    margin: 10px 0;
  }

  /* Busy progress bar */
  .busy-bar {
    display: none;
    align-items: center;
    gap: 8px;
    padding: 7px 14px;
    font-size: 12px;
    color: var(--accent-soft);
    background: rgba(139, 92, 246, 0.08);
    border-top: 1px solid rgba(139, 92, 246, 0.22);
    flex-shrink: 0;
  }
  .busy-bar.show { display: flex; }
  .spinner {
    width: 12px;
    height: 12px;
    border: 2px solid rgba(196, 181, 253, 0.28);
    border-top-color: var(--accent-soft);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Antigravity-style bottom composer */
  .composer-wrap {
    padding: 10px 14px 12px;
    border-top: 1px solid var(--border-soft);
    background: #141419;
    flex-shrink: 0;
  }
  .composer-box {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .composer-box:focus-within {
    border-color: var(--accent);
  }
  textarea {
    width: 100%;
    min-height: 46px;
    max-height: 150px;
    resize: none;
    background: transparent;
    color: var(--text);
    border: none;
    outline: none;
    font-family: inherit;
    font-size: 13.5px;
    line-height: 1.45;
  }
  textarea::placeholder { color: var(--muted); }
  .composer-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }
  .composer-left {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 160px;
  }
  select, .verify-in {
    background: #16161d;
    color: var(--text-soft);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 4px 7px;
    font-size: 11.5px;
    outline: none;
  }
  .verify-in { flex: 1; min-width: 90px; }
  .send-btn {
    background: var(--accent);
    color: #fff;
    border: none;
    border-radius: 7px;
    padding: 5px 14px;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
  }
  .send-btn:hover { background: #7c3aed; }
  .send-btn:disabled { opacity: 0.45; cursor: not-allowed; }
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
          : `<button class="icon-btn highlight" id="dockRightBtn" title="Open OrbitAgents as a dedicated Right Panel so Explorer stays visible on the left">◨ Dock Right</button>`
      }
      <button class="icon-btn" id="newChatBtn" title="New conversation">＋</button>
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
      <p>Multi-account Chrome workers with Autonomous CRUD, terminal verification, and 1-click Undo — right inside VS Code.</p>
      <div class="quick-chips">
        <button class="quick-chip" data-q="Hãy phân tích cấu trúc dự án này và chức năng từng file">Phân tích cấu trúc dự án</button>
        <button class="quick-chip" data-q="Tìm các lỗi tiềm ẩn trong codebase hiện tại">Review &amp; tìm lỗi</button>
        <button class="quick-chip" data-q="Tạo file README.md mô tả rõ cách cài đặt và sử dụng dự án này">Tạo README.md</button>
      </div>
    </div>
  </div>

  <div id="busyBar" class="busy-bar">
    <span class="spinner"></span>
    <span id="busyLabel">Working...</span>
  </div>

  <div class="composer-wrap">
    <div class="composer-box">
      <textarea id="prompt" placeholder="Ask OrbitAgents anything... (Enter to send, Shift+Enter for newline)"></textarea>
      <div class="composer-footer">
        <div class="composer-left">
          <select id="mode" title="Execution Mode">
            <option value="auto">Auto Parallel (Web Orchestrator)</option>
            <option value="direct">Fast Direct (1 Worker)</option>
          </select>
          <input id="verifyCmd" class="verify-in" placeholder="Verify cmd (optional)" />
        </div>
        <button id="sendBtn" class="send-btn">Send</button>
      </div>
    </div>
  </div>
</div>

<script>
  const vscode = acquireVsCodeApi();
  const messagesEl = document.getElementById("messages");
  const promptEl = document.getElementById("prompt");
  const sendBtn = document.getElementById("sendBtn");
  const modeEl = document.getElementById("mode");
  const verifyEl = document.getElementById("verifyCmd");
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

  // Zero-dependency Markdown -> Antigravity-styled HTML renderer
  function renderMarkdown(md) {
    const codeBlocks = [];
    let src = String(md || "").replace(/\\r\\n/g, "\\n");

    // Extract fenced code blocks first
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
      const raw = lines[i];
      const trimmed = raw.trim();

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

      if (!trimmed) {
        closeLists();
        continue;
      }

      // Table row
      if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
        const cells = trimmed.slice(1, -1).split("|").map((c) => c.trim());
        const nextLine = (lines[i + 1] || "").trim();
        if (!inTable && /^\\|?[\\s:-]+(\\|[\\s:-]+)+\\|?$/.test(nextLine)) {
          closeLists();
          html += "<table><thead><tr>" + cells.map((c) => "<th>" + inlineFormat(c) + "</th>").join("") + "</tr></thead><tbody>";
          inTable = true;
          i++; // skip separator line
          continue;
        } else if (inTable) {
          html += "<tr>" + cells.map((c) => "<td>" + inlineFormat(c) + "</td>").join("") + "</tr>";
          continue;
        }
      } else if (inTable) {
        html += "</tbody></table>";
        inTable = false;
      }

      // Headings
      const hMatch = trimmed.match(/^(#{1,3})\\s+(.*)$/);
      if (hMatch) {
        closeLists();
        const lvl = hMatch[1].length;
        html += "<h" + lvl + ">" + inlineFormat(hMatch[2]) + "</h" + lvl + ">";
        continue;
      }

      // Unordered list
      const ulMatch = trimmed.match(/^[-*•]\\s+(.*)$/);
      if (ulMatch) {
        if (inOl) { html += "</ol>"; inOl = false; }
        if (!inUl) { html += "<ul>"; inUl = true; }
        html += "<li>" + inlineFormat(ulMatch[1]) + "</li>";
        continue;
      }

      // Ordered list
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
    sendBtn.disabled = busy;
    busyBar.classList.toggle("show", busy);
    if (label) busyLabel.textContent = label;
    scrollBottom();
  }

  function sendCurrent() {
    if (isBusy) return;
    const text = promptEl.value.trim();
    if (!text) return;
    promptEl.value = "";
    vscode.postMessage({
      type: "sendPrompt",
      text,
      mode: modeEl.value,
      verifyCmd: verifyEl.value,
    });
  }

  sendBtn.onclick = sendCurrent;
  promptEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendCurrent();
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
        const model = msg.caps.active_model || msg.caps.default_model || "Gemini";
        statusText.textContent = "ONLINE • " + slots + " Chrome acc • " + model;
      } else {
        dotEl.classList.remove("on");
        statusText.textContent = "OFFLINE — Start OrbitAgents.exe";
      }
    } else if (msg.type === "setTitle") {
      convTitleEl.textContent = msg.title || "OrbitAgents";
    } else if (msg.type === "resetChat") {
      convTitleEl.textContent = msg.title || "New OrbitAgents Chat";
      messagesEl.innerHTML =
        '<div id="welcome" class="welcome"><h2>OrbitAgents</h2>' +
        '<p>Ready for a new conversation across your Chrome worker accounts.</p></div>';
      setBusy(false);
    } else if (msg.type === "userMessage") {
      hideWelcome();
      const row = document.createElement("div");
      row.className = "user-row";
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
      const wCount = msg.workerCount || completed.length || 1;

      // Collapsible "Worked for Xs • N Chrome worker(s) >" drawer (just like Antigravity!)
      const toggle = document.createElement("div");
      toggle.className = "worked-toggle";
      toggle.textContent =
        "Worked for " + secs + "s • " + wCount + " Chrome worker" + (wCount > 1 ? "s" : "") + " ▸";

      const details = document.createElement("div");
      details.className = "worked-details";
      toggle.onclick = () => {
        const open = details.classList.toggle("open");
        toggle.textContent =
          "Worked for " +
          secs +
          "s • " +
          wCount +
          " Chrome worker" +
          (wCount > 1 ? "s" : "") +
          (open ? " ▾" : " ▸");
      };

      completed.forEach((job, idx) => {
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
          escHtml(job.task_name || "worker_" + (idx + 1)) +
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
          escHtml(job.error_code || job.status || "Error") +
          (job.summary ? " — " + escHtml(job.summary) : "");
        details.appendChild(wRow);
      });

      turn.appendChild(toggle);
      turn.appendChild(details);

      // Full rendered Markdown body for every completed worker (NEVER truncated!)
      const mdContainer = document.createElement("div");
      mdContainer.className = "md-body";
      let combinedHtml = "";
      completed.forEach((job, idx) => {
        if (completed.length > 1) {
          combinedHtml +=
            (idx > 0 ? '<hr class="section-divider" />' : "") +
            "<h3>" +
            escHtml(job.task_name || "Worker " + (idx + 1)) +
            "</h3>";
        }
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

      // Wire Copy buttons on fenced code blocks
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

      // Applied files bar with Antigravity-style clickable file pills + 1-click Undo
      const allApplied = [];
      const undoJobs = [];
      completed.forEach((job) => {
        if (Array.isArray(job.applied_files)) {
          job.applied_files.forEach((f) => allApplied.push(f));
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

  // Persistent bottom-right Status Bar pill so 1 click ALWAYS opens OrbitAgents on the Right!
  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = "$(sparkle) OrbitAgents";
  statusItem.tooltip = "Open OrbitAgents Chat Panel on the Right (Ctrl+Alt+O)";
  statusItem.command = "orbitagents.openRightPanel";
  statusItem.show();
  context.subscriptions.push(statusItem);
}

function deactivate() {}

module.exports = { activate, deactivate };
