const vscode = require("vscode");
const net = require("net");
const path = require("path");
const fs = require("fs");
const cp = require("child_process");

const PIPE_PATH = "\\\\.\\pipe\\blindbox_bridge_mcp";
const MAX_ATTACHED_FILES = 10;
const HISTORY_STORAGE_KEY = "orbitagents.savedConversations.v1";

let activeControllerRef = null;

function resolveOrbitInstallRoot() {
  try {
    const out = cp.execSync(
      'reg query "HKCU\\Software\\SubAgentsBridge" /v InstallRoot',
      { encoding: "utf8", windowsHide: true, timeout: 2000 }
    );
    const m = out.match(/InstallRoot\s+REG_SZ\s+(.+)/i);
    if (m && m[1] && fs.existsSync(m[1].trim())) {
      return m[1].trim();
    }
  } catch {
    // fallback below
  }
  for (const dir of ["C:\\OrbitAgents", "C:\\SubAgentsBridge"]) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

function resolveOrbitExePath() {
  const root = resolveOrbitInstallRoot();
  const dirs = [];
  if (root) dirs.push(root);
  for (const d of ["C:\\OrbitAgents", "C:\\SubAgentsBridge"]) {
    if (!dirs.includes(d)) dirs.push(d);
  }
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    const direct = path.join(d, "OrbitAgents.exe");
    if (fs.existsSync(direct)) return { exePath: direct, dataDir: root || d };
    try {
      const versioned = fs
        .readdirSync(d)
        .filter((f) => /^OrbitAgents_v.*\.exe$/i.test(f))
        .map((f) => {
          const full = path.join(d, f);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      if (versioned.length > 0) return { exePath: versioned[0].full, dataDir: root || d };
    } catch {}
    const legacy = path.join(d, "Sub-Agents_Bridge.exe");
    if (fs.existsSync(legacy)) return { exePath: legacy, dataDir: root || d };
  }
  return null;
}

async function ensureOrbitBackgroundRunning(onStatus) {
  try {
    await callOrbitPipe("list_capabilities", {}, 3000);
    return { started: false, ok: true };
  } catch {
    // Not running -> auto-launch silently in background!
  }
  const found = resolveOrbitExePath();
  if (!found) {
    return { started: false, ok: false };
  }
  try {
    const quitFlag = path.join(found.dataDir, "manual_quit.flag");
    if (fs.existsSync(quitFlag)) {
      try {
        fs.unlinkSync(quitFlag);
      } catch {}
    }
    if (typeof onStatus === "function") {
      onStatus("Starting OrbitAgents background service...");
    }
    const child = cp.spawn(found.exePath, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();

    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 450));
      try {
        await callOrbitPipe("list_capabilities", {}, 2500);
        return { started: true, ok: true };
      } catch {
        // still booting
      }
    }
  } catch {
    // launch failed
  }
  return { started: false, ok: false };
}

function shutdownOrbitIfUnusedByAntigravity(sessionKey) {
  // Release pinned VS Code session first (best-effort)
  if (sessionKey) {
    try {
      const sock = net.createConnection(PIPE_PATH);
      sock.on("connect", () => {
        sock.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "reset_session", arguments: { session_key: sessionKey } },
          }) + "\n"
        );
        sock.end();
      });
      sock.on("error", () => {});
    } catch {}
  }
  // Auto-stop OrbitAgents.exe background daemon if NO Antigravity IDE --mcp-shim is active
  try {
    const found = resolveOrbitExePath();
    if (found && found.dataDir) {
      try {
        fs.writeFileSync(path.join(found.dataDir, "manual_quit.flag"), "vscode_exit");
      } catch {}
    }
    const ps =
      "$shims = Get-CimInstance Win32_Process -Filter \"Name LIKE 'OrbitAgents%.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*--mcp-shim*' }; " +
      "if (-not $shims) { " +
      "Get-CimInstance Win32_Process -Filter \"Name LIKE 'OrbitAgents%.exe'\" -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } " +
      "}";
    const child = cp.spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch {
    // ignore cleanup errors
  }
}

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

function callOrbitPipe(toolName, argsObj, timeoutMs = 910000, opts = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(PIPE_PATH);
    if (typeof opts.onSocket === "function") opts.onSocket(socket);
    let buffer = "";
    let settled = false;
    let timer = null;

    const resetTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error("Timed out waiting for OrbitAgents response"));
        }
      }, timeoutMs);
    };
    resetTimer();

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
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
          params: {
            workspace_root: wsRoot,
            stream_progress: Boolean(opts.streamProgress),
          },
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
          if (msg.method === "blindbox/progress" && typeof opts.onProgress === "function") {
            resetTimer();
            opts.onProgress(msg.params || {});
            continue;
          }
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
          // ignore partial lines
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

  const cleanSummary = (s) =>
    String(s || "")
      .replace(/^\|\s*\|\s*(\r?\n\|\s*---\s*\|)?\s*/gm, "")
      .trim();

  fullSummary = cleanSummary(fullSummary);

  let displayMarkdown = fullText;
  if (
    displayMarkdown &&
    /<(?:blindbox_ops|file_write|file_patch|file_delete|file_rename)\b/i.test(displayMarkdown)
  ) {
    const stripped = displayMarkdown
      .replace(/<blindbox_ops\b[^>]*>[\s\S]*?<\/blindbox_ops>/gi, "")
      .replace(/<file_write\b[^>]*>[\s\S]*?<\/file_write>/gi, "")
      .replace(/<file_patch\b[^>]*>[\s\S]*?<\/file_patch>/gi, "")
      .replace(/<file_delete\b[^>]*\/>/gi, "")
      .replace(/<file_rename\b[^>]*\/>/gi, "")
      .trim();
    if (stripped) {
      displayMarkdown = stripped;
    } else if (fullSummary) {
      displayMarkdown = fullSummary;
    } else if (Array.isArray(job?.applied_files) && job.applied_files.length > 0) {
      displayMarkdown =
        "Đã cập nhật các tệp sau:\n\n" +
        job.applied_files.map((f) => `- \`${String(f)}\``).join("\n");
    } else {
      displayMarkdown = "Completed requested file operations.";
    }
  }

  displayMarkdown = cleanSummary(displayMarkdown);

  if (!displayMarkdown) {
    displayMarkdown = fullSummary || "Completed.";
  }

  return {
    markdown: displayMarkdown,
    summary: fullSummary,
  };
}

function computeLineDiffStats(beforeText, afterText) {
  const a = beforeText ? beforeText.replace(/\r\n/g, "\n").split("\n") : [];
  const b = afterText ? afterText.replace(/\r\n/g, "\n").split("\n") : [];
  if (a.length === 0) return { added: b.length, removed: 0 };
  if (b.length === 0) return { added: 0, removed: a.length };

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const counts = new Map();
  for (const line of midA) counts.set(line, (counts.get(line) || 0) + 1);
  let shared = 0;
  for (const line of midB) {
    const c = counts.get(line) || 0;
    if (c > 0) {
      shared++;
      counts.set(line, c - 1);
    }
  }
  return {
    added: Math.max(0, midB.length - shared),
    removed: Math.max(0, midA.length - shared),
  };
}

function collectChangeStats(wsRoot, completedJobs) {
  const files = [];
  const seen = new Set();
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const job of completedJobs || []) {
    const jobId = job.job_id || "";
    const backupFilesDir = jobId
      ? path.join(wsRoot, "agent-workspace", "backups", jobId, "files")
      : "";
    for (const raw of job.applied_files || []) {
      const badge = String(raw || "").trim();
      const opChar = badge[0] || "~";
      const rel = badge.replace(/^[+~PR-]\s+/, "").trim();
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);

      const curAbs = path.join(wsRoot, rel);
      const bakAbs = backupFilesDir ? path.join(backupFilesDir, rel) : "";
      const hasBackup = Boolean(bakAbs && fs.existsSync(bakAbs) && fs.statSync(bakAbs).isFile());
      const hasCurrent = Boolean(fs.existsSync(curAbs) && fs.statSync(curAbs).isFile());

      let beforeTxt = "";
      let afterTxt = "";
      try {
        if (hasBackup) beforeTxt = fs.readFileSync(bakAbs, "utf8");
      } catch {}
      try {
        if (hasCurrent) afterTxt = fs.readFileSync(curAbs, "utf8");
      } catch {}

      const stats = computeLineDiffStats(beforeTxt, afterTxt);
      totalAdded += stats.added;
      totalRemoved += stats.removed;

      files.push({
        rel,
        op: opChar,
        jobId,
        backupPath: hasBackup ? bakAbs : "",
        added: stats.added,
        removed: stats.removed,
      });
    }
  }

  return { files, totalAdded, totalRemoved };
}

class OrbitChatController {
  constructor(context) {
    this._context = context;
    this._sidebarView = null;
    this._rightPanel = null;
    this._sessionKey = makeSessionKey();
    this._turnCount = 0;
    this._conversationTitle = "New OrbitAgents Chat";
    this._messages = [];
    this._activeSocket = null;
    this._cancelledRun = false;
    this._attachedFiles = []; // { label, readPath, isExternal }
    this._didPrewarm = false;
    this._pollTimer = setInterval(() => {
      if (this._sidebarView || this._rightPanel) {
        void this.pushStatus();
      }
    }, 5000);
  }

  dispose() {
    if (this._pollTimer) clearInterval(this._pollTimer);
  }

  _loadHistoryList() {
    return this._context.workspaceState.get(HISTORY_STORAGE_KEY, []);
  }

  async _saveCurrentConversation() {
    if (this._messages.length === 0) return;
    const list = [...this._loadHistoryList()];
    const item = {
      sessionKey: this._sessionKey,
      title: this._conversationTitle,
      updatedAt: Date.now(),
      messages: this._messages.slice(-40),
    };
    const idx = list.findIndex((c) => c.sessionKey === this._sessionKey);
    if (idx >= 0) list[idx] = item;
    else list.unshift(item);
    await this._context.workspaceState.update(HISTORY_STORAGE_KEY, list.slice(0, 20));
    this._broadcast({ type: "historyList", items: this._summarizeHistory(list.slice(0, 20)) });
  }

  _summarizeHistory(list) {
    return (list || []).map((c) => ({
      sessionKey: c.sessionKey,
      title: c.title || "Untitled Chat",
      updatedAt: c.updatedAt || Date.now(),
      count: (c.messages || []).length,
    }));
  }

  attachSidebar(webviewView) {
    this._sidebarView = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this._getHtml(false);
    this._wireWebview(webviewView.webview, false);
    this._syncFullStateTo(webviewView.webview);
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
    this._syncFullStateTo(panel.webview);

    panel.onDidDispose(() => {
      this._rightPanel = null;
    });

    try {
      await vscode.commands.executeCommand("workbench.action.lockEditorGroup");
    } catch {
      // ignore
    }

    void this.pushStatus();
  }

  async _maybePrewarm() {
    if (this._didPrewarm) return;
    this._didPrewarm = true;
    try {
      await callOrbitPipe("prewarm_workers", { max_count: 3 }, 6000);
    } catch {
      this._didPrewarm = false;
    }
  }

  _syncFullStateTo(webview) {
    const hist = this._loadHistoryList();
    webview.postMessage({ type: "historyList", items: this._summarizeHistory(hist) });
    webview.postMessage({
      type: "attachedFiles",
      files: this._attachedFiles.map((f) => f.label),
      max: MAX_ATTACHED_FILES,
    });
    if (this._messages.length > 0) {
      webview.postMessage({
        type: "hydrateConversation",
        title: this._conversationTitle,
        messages: this._messages,
      });
    }
  }

  async resetConversation() {
    await this._saveCurrentConversation();
    const oldKey = this._sessionKey;
    this._sessionKey = makeSessionKey();
    this._turnCount = 0;
    this._messages = [];
    this._conversationTitle = "New OrbitAgents Chat";
    this._attachedFiles = [];
    this._broadcast({ type: "resetChat", title: this._conversationTitle });
    this._broadcast({ type: "attachedFiles", files: [], max: MAX_ATTACHED_FILES });
    if (oldKey) {
      try {
        await callOrbitPipe("reset_session", { session_key: oldKey }, 5000);
      } catch {
        // ignore if offline
      }
    }
  }

  async openHistoryConversation(sessionKey) {
    const list = this._loadHistoryList();
    const found = list.find((c) => c.sessionKey === sessionKey);
    if (!found) return;
    await this._saveCurrentConversation();
    this._sessionKey = found.sessionKey;
    this._conversationTitle = found.title || "OrbitAgents Chat";
    this._messages = Array.isArray(found.messages) ? [...found.messages] : [];
    this._turnCount = this._messages.filter((m) => m.kind === "assistant").length;
    this._broadcast({
      type: "hydrateConversation",
      title: this._conversationTitle,
      messages: this._messages,
    });
  }

  async clearHistory() {
    await this._context.workspaceState.update(HISTORY_STORAGE_KEY, []);
    this._broadcast({ type: "historyList", items: [] });
    vscode.window.setStatusBarMessage("Cleared OrbitAgents chat history", 2000);
  }

  async exportConversationMarkdown() {
    if (this._messages.length === 0) {
      vscode.window.showInformationMessage("No messages to export yet.");
      return;
    }
    const md =
      `# ${this._conversationTitle}\n\n` +
      this._messages
        .map((m) => {
          if (m.kind === "user") return `## User\n\n${m.text}\n`;
          return `## OrbitAgents\n\n${m.markdown || ""}\n`;
        })
        .join("\n---\n\n");
    const doc = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: md,
    });
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One });
  }

  async askAboutSelection() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage("Select some code in an editor first.");
      return;
    }
    const ws = getWorkspaceRoot();
    const sel = editor.selection;
    const startLine = sel.start.line + 1;
    const endLine = sel.end.line + 1;
    const rel = path.relative(ws, editor.document.uri.fsPath).replace(/\\/g, "/");
    const selectedText = editor.document.getText(sel).trim();

    if (!this._sidebarView && !this._rightPanel) {
      await this.openRightPanel();
    } else if (this._rightPanel) {
      this._rightPanel.reveal(vscode.ViewColumn.Beside, false);
    }

    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      this._addAttachedItem({ label: rel, readPath: rel, isExternal: false });
    }

    const action = await vscode.window.showQuickPick(
      [
        { label: "Explain this code", prefix: `Giải thích chi tiết đoạn code ở ${rel} (L${startLine}-L${endLine}):` },
        { label: "Find & fix bugs", prefix: `Tìm lỗi tiềm ẩn và sửa trực tiếp đoạn code ở ${rel} (L${startLine}-L${endLine}):` },
        { label: "Refactor & optimize", prefix: `Refactor và tối ưu hiệu năng đoạn code ở ${rel} (L${startLine}-L${endLine}):` },
        { label: "Custom question (prefill box)", prefix: `Về ${rel} (L${startLine}-L${endLine}): `, prefillOnly: true },
      ],
      { placeHolder: `OrbitAgents action for ${rel}:L${startLine}-L${endLine}` }
    );
    if (!action) return;

    const snippet = selectedText ? `\n\`\`\`\n${selectedText.slice(0, 2000)}\n\`\`\`` : "";
    if (action.prefillOnly) {
      this._broadcast({ type: "prefillPrompt", text: action.prefix });
    } else {
      await this.handleUserPrompt(`${action.prefix}${snippet}`, "orchestrator", "", "auto");
    }
  }

  async fixWorkspaceProblems() {
    const ws = getWorkspaceRoot();
    const allDiags = vscode.languages.getDiagnostics();
    const lines = [];
    const affectedFiles = [];
    for (const [uri, diags] of allDiags) {
      if (uri.scheme !== "file") continue;
      const rel = path.relative(ws, uri.fsPath).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..")) continue;
      const serious = diags.filter(
        (d) =>
          d.severity === vscode.DiagnosticSeverity.Error ||
          d.severity === vscode.DiagnosticSeverity.Warning
      );
      if (serious.length === 0) continue;
      if (!affectedFiles.includes(rel) && affectedFiles.length < MAX_ATTACHED_FILES) {
        affectedFiles.push(rel);
      }
      for (const d of serious.slice(0, 12)) {
        const sev = d.severity === vscode.DiagnosticSeverity.Error ? "ERROR" : "WARN";
        lines.push(`- [${sev}] ${rel}:L${d.range.start.line + 1}: ${d.message}`);
      }
      if (lines.length >= 40) break;
    }

    if (lines.length === 0) {
      vscode.window.showInformationMessage("No Errors or Warnings found in VS Code Problems!");
      return;
    }

    if (!this._sidebarView && !this._rightPanel) {
      await this.openRightPanel();
    }
    for (const f of affectedFiles) {
      this._addAttachedItem({ label: f, readPath: f, isExternal: false });
    }
    const prompt =
      `Sửa triệt để các lỗi/cảnh báo sau từ VS Code Problems Panel (chia sub-worker nếu nhiều file, sau đó kiểm chứng lại):\n` +
      lines.join("\n");
    await this.handleUserPrompt(prompt, "orchestrator", "", "auto");
  }

  async switchModelQuickPick() {
    const choices = [
      { label: "4 Hydrogen (Low)", model: "4 Hydrogen", effort: "Low", mode: "chat" },
      { label: "4 Hydrogen (Medium)", model: "4 Hydrogen", effort: "Medium", mode: "chat" },
      { label: "4 Hydrogen (High)", model: "4 Hydrogen", effort: "High", mode: "chat" },
      { label: "4 Neon (Low)", model: "4 Neon", effort: "Low", mode: "chat" },
      { label: "4 Neon (Medium)", model: "4 Neon", effort: "Medium", mode: "chat" },
      { label: "4 Neon (High)", model: "4 Neon", effort: "High", mode: "chat" },
      { label: "4 Carbon (Ultra)", model: "4 Carbon", effort: "High", mode: "chat" },
      { label: "Task Mode • 4 Hydrogen (Remote)", model: "4 Hydrogen", effort: "Medium", mode: "task" },
      { label: "Task Mode • 4 Neon (Remote)", model: "4 Neon", effort: "High", mode: "task" },
    ];
    const picked = await vscode.window.showQuickPick(choices, {
      placeHolder: "Switch Gemini Model & Mode for all OrbitAgents Chrome workers",
    });
    if (!picked) return;
    try {
      await callOrbitPipe(
        "set_runtime_config",
        {
          selected_model: picked.model,
          thinking_level: picked.effort,
          gemini_mode: picked.mode,
        },
        8000
      );
      vscode.window.setStatusBarMessage(`OrbitAgents switched to ${picked.label}`, 3000);
      await this.pushStatus();
    } catch (err) {
      vscode.window.showErrorMessage(`Model switch failed: ${err.message}`);
    }
  }

  async cancelActiveRun() {
    this._cancelledRun = true;
    if (this._activeSocket) {
      try {
        this._activeSocket.destroy();
      } catch {
        // ignore
      }
      this._activeSocket = null;
    }
    this._broadcast({
      type: "assistantError",
      error: "Stopped by user.",
    });
  }

  async pickFilesToAttach() {
    if (this._attachedFiles.length >= MAX_ATTACHED_FILES) {
      vscode.window.showWarningMessage(
        `Maximum ${MAX_ATTACHED_FILES} files can be attached per message.`
      );
      return;
    }

    const ws = getWorkspaceRoot();
    const activeEditor = vscode.window.activeTextEditor;
    const modeOptions = [
      {
        label: "$(file-code) Select Workspace File(s)...",
        description: `Pick code/text files inside ${path.basename(ws)}`,
        action: "workspace",
      },
      {
        label: "$(folder-opened) Browse Any File from Computer...",
        description: "Attach images, PDF, Word, JSON, CSV, code, etc. (max 10 files)",
        action: "disk",
      },
    ];
    if (activeEditor && activeEditor.document && activeEditor.document.uri.scheme === "file") {
      const rel = path.relative(ws, activeEditor.document.uri.fsPath).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..")) {
        modeOptions.unshift({
          label: `$(file) Attach Active File: ${rel}`,
          description: "Currently open in editor",
          action: "active",
          relPath: rel,
        });
      }
    }

    const chosen = await vscode.window.showQuickPick(modeOptions, {
      placeHolder: `Attach files (${this._attachedFiles.length}/${MAX_ATTACHED_FILES} attached)`,
    });
    if (!chosen) return;

    if (chosen.action === "active" && chosen.relPath) {
      this._addAttachedItem({ label: chosen.relPath, readPath: chosen.relPath, isExternal: false });
      return;
    }

    if (chosen.action === "workspace") {
      const uris = await vscode.workspace.findFiles(
        "**/*",
        "**/{.git,node_modules,target,dist,agent-workspace,.blindbox}/**",
        300
      );
      const quickItems = uris
        .map((uri) => path.relative(ws, uri.fsPath).replace(/\\/g, "/"))
        .filter((rel) => rel && !rel.startsWith(".."))
        .sort()
        .map((rel) => ({ label: rel, relPath: rel }));

      const picked = await vscode.window.showQuickPick(quickItems, {
        canPickMany: true,
        placeHolder: `Select up to ${MAX_ATTACHED_FILES - this._attachedFiles.length} workspace file(s)`,
      });
      if (!picked) return;
      for (const item of picked) {
        if (this._attachedFiles.length >= MAX_ATTACHED_FILES) break;
        this._addAttachedItem({ label: item.relPath, readPath: item.relPath, isExternal: false });
      }
      return;
    }

    if (chosen.action === "disk") {
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: true,
        canSelectFiles: true,
        canSelectFolders: false,
        openLabel: "Attach to OrbitAgents",
        filters: {
          "All Google Gemini Supported Files": [
            "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "lua", "go", "java", "kt", "swift",
            "c", "cpp", "h", "hpp", "cs", "php", "rb", "dart", "r", "scala", "html", "css", "scss",
            "json", "toml", "yaml", "yml", "xml", "md", "txt", "csv", "tsv", "sql", "sh", "ps1", "bat",
            "png", "jpg", "jpeg", "webp", "gif", "heic", "heif",
            "pdf", "doc", "docx", "rtf", "odt", "xls", "xlsx", "ppt", "pptx",
            "mp3", "wav", "ogg", "flac", "aac", "m4a",
            "mp4", "mov", "webm", "mpeg", "avi"
          ],
          "Images": ["png", "jpg", "jpeg", "webp", "gif", "heic", "heif"],
          "Documents & Data": ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "tsv", "txt", "md", "json"],
          "Audio & Video": ["mp3", "wav", "ogg", "flac", "aac", "m4a", "mp4", "mov", "webm", "mpeg", "avi"],
          "All Files": ["*"],
        },
      });
      if (!uris || uris.length === 0) return;

      const attachDir = path.join(ws, "agent-workspace", "attachments");
      let truncated = false;
      for (const uri of uris) {
        if (this._attachedFiles.length >= MAX_ATTACHED_FILES) {
          truncated = true;
          break;
        }
        const fsPath = uri.fsPath;
        const relInside = path.relative(ws, fsPath).replace(/\\/g, "/");
        if (relInside && !relInside.startsWith("..") && !path.isAbsolute(relInside)) {
          this._addAttachedItem({ label: relInside, readPath: relInside, isExternal: false });
        } else {
          try {
            fs.mkdirSync(attachDir, { recursive: true });
            const base = path.basename(fsPath);
            const destAbs = path.join(attachDir, base);
            fs.copyFileSync(fsPath, destAbs);
            const relStaged = `agent-workspace/attachments/${base}`;
            this._addAttachedItem({ label: base, readPath: relStaged, isExternal: true });
          } catch (err) {
            vscode.window.showErrorMessage(`Failed to attach ${path.basename(fsPath)}: ${err.message}`);
          }
        }
      }
      if (truncated) {
        vscode.window.showWarningMessage(
          `Only the first ${MAX_ATTACHED_FILES} files were attached (limit: ${MAX_ATTACHED_FILES}).`
        );
      }
    }
  }

  _addAttachedItem(item) {
    if (this._attachedFiles.length >= MAX_ATTACHED_FILES) return;
    if (this._attachedFiles.some((f) => f.label === item.label)) return;
    this._attachedFiles.push(item);
    this._broadcast({
      type: "attachedFiles",
      files: this._attachedFiles.map((f) => f.label),
      max: MAX_ATTACHED_FILES,
    });
  }

  async handleDroppedFiles(files) {
    if (!Array.isArray(files) || files.length === 0) return;
    const ws = getWorkspaceRoot();
    const attachDir = path.join(ws, "agent-workspace", "attachments");
    let truncated = false;
    for (const f of files) {
      if (this._attachedFiles.length >= MAX_ATTACHED_FILES) {
        truncated = true;
        break;
      }
      const rawName = path.basename(String(f.name || "attachment.bin")).replace(/[<>:"/\\|?*]+/g, "_");
      const b64 = String(f.base64 || "");
      if (!b64) continue;
      try {
        fs.mkdirSync(attachDir, { recursive: true });
        const destAbs = path.join(attachDir, rawName);
        fs.writeFileSync(destAbs, Buffer.from(b64, "base64"));
        this._addAttachedItem({
          label: rawName,
          readPath: `agent-workspace/attachments/${rawName}`,
          isExternal: true,
        });
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to attach dropped file ${rawName}: ${err.message}`);
      }
    }
    if (truncated) {
      vscode.window.showWarningMessage(`Attachment limit reached (${MAX_ATTACHED_FILES} files max).`);
    }
  }

  async handleDroppedUris(uriLines) {
    if (!Array.isArray(uriLines) || uriLines.length === 0) return;
    const ws = getWorkspaceRoot();
    const attachDir = path.join(ws, "agent-workspace", "attachments");
    let truncated = false;
    for (const raw of uriLines) {
      if (this._attachedFiles.length >= MAX_ATTACHED_FILES) {
        truncated = true;
        break;
      }
      try {
        const uri = vscode.Uri.parse(String(raw).trim());
        const fsPath = uri.fsPath;
        if (!fsPath || !fs.existsSync(fsPath) || !fs.statSync(fsPath).isFile()) continue;
        const relInside = path.relative(ws, fsPath).replace(/\\/g, "/");
        if (relInside && !relInside.startsWith("..") && !path.isAbsolute(relInside)) {
          this._addAttachedItem({ label: relInside, readPath: relInside, isExternal: false });
        } else {
          fs.mkdirSync(attachDir, { recursive: true });
          const base = path.basename(fsPath);
          fs.copyFileSync(fsPath, path.join(attachDir, base));
          this._addAttachedItem({
            label: base,
            readPath: `agent-workspace/attachments/${base}`,
            isExternal: true,
          });
        }
      } catch {
        // ignore invalid URI
      }
    }
    if (truncated) {
      vscode.window.showWarningMessage(`Attachment limit reached (${MAX_ATTACHED_FILES} files max).`);
    }
  }

  async applyDirectModelConfig(payload) {
    try {
      await callOrbitPipe(
        "set_runtime_config",
        {
          selected_model: payload.selected_model || undefined,
          thinking_level: payload.thinking_level || undefined,
          gemini_mode: payload.gemini_mode || undefined,
        },
        8000
      );
      await this.pushStatus();
    } catch (err) {
      vscode.window.showErrorMessage(`Failed to update model/effort: ${err.message}`);
    }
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
        await ensureOrbitBackgroundRunning();
        await this.pushStatus();
      } else if (msg.type === "dockRight") {
        await this.openRightPanel();
        if (!isRightPanel) {
          try {
            await vscode.commands.executeCommand("workbench.view.explorer");
          } catch {}
        }
      } else if (msg.type === "newChat") {
        await this.resetConversation();
      } else if (msg.type === "openHistory") {
        await this.openHistoryConversation(msg.sessionKey);
      } else if (msg.type === "clearHistory") {
        await this.clearHistory();
      } else if (msg.type === "exportMarkdown") {
        await this.exportConversationMarkdown();
      } else if (msg.type === "switchModel") {
        await this.switchModelQuickPick();
      } else if (msg.type === "setModelDirect") {
        await this.applyDirectModelConfig(msg);
      } else if (msg.type === "dropFiles") {
        await this.handleDroppedFiles(msg.files || []);
      } else if (msg.type === "dropUris") {
        await this.handleDroppedUris(msg.uris || []);
      } else if (msg.type === "fixProblems") {
        await this.fixWorkspaceProblems();
      } else if (msg.type === "pickFiles") {
        await this.pickFilesToAttach();
      } else if (msg.type === "removeFile") {
        this._attachedFiles = this._attachedFiles.filter((f) => f.label !== msg.path);
        this._broadcast({
          type: "attachedFiles",
          files: this._attachedFiles.map((f) => f.label),
          max: MAX_ATTACHED_FILES,
        });
      } else if (msg.type === "stopRun") {
        await this.cancelActiveRun();
      } else if (msg.type === "sendPrompt") {
        await this.handleUserPrompt(
          msg.text || "",
          msg.mode || "orchestrator",
          msg.verifyCmd || "",
          msg.safetyMode === "safe" ? "staged" : "auto"
        );
      } else if (msg.type === "applyStaged") {
        await this.handleApplyStaged(msg.jobId);
      } else if (msg.type === "discardStaged") {
        await this.handleDiscardStaged(msg.jobId);
      } else if (msg.type === "rollback") {
        await this.handleRollback(msg.jobId);
      } else if (msg.type === "openFile") {
        await this.openWorkspaceFile(msg.path || "");
      } else if (msg.type === "reviewFiles") {
        await this.openReviewDiff(msg.files || []);
      } else if (msg.type === "copyText") {
        await vscode.env.clipboard.writeText(String(msg.text || ""));
        vscode.window.setStatusBarMessage("Copied to clipboard", 2000);
      } else if (msg.type === "copyCode") {
        await vscode.env.clipboard.writeText(String(msg.code || ""));
        vscode.window.setStatusBarMessage("Copied code to clipboard", 2000);
      }
    });
  }

  async handleApplyStaged(jobId) {
    if (!jobId) return;
    try {
      const rep = await callOrbitPipe("apply_blindbox", { job_id: jobId, dry_run: false }, 15000);
      await callOrbitPipe("release_lock", { job_ids: [jobId] }, 5000).catch(() => {});
      this._broadcast({
        type: "stagedActionResult",
        ok: true,
        action: "applied",
        jobId,
        summary: rep.diff_preview || "Applied staged edits cleanly.",
      });
    } catch (err) {
      this._broadcast({
        type: "stagedActionResult",
        ok: false,
        action: "applied",
        jobId,
        error: err.message,
      });
    }
  }

  async handleDiscardStaged(jobId) {
    if (!jobId) return;
    try {
      await callOrbitPipe("release_lock", { job_ids: [jobId] }, 5000);
      this._broadcast({
        type: "stagedActionResult",
        ok: true,
        action: "discarded",
        jobId,
        summary: "Discarded staged edits and released file locks.",
      });
    } catch (err) {
      this._broadcast({
        type: "stagedActionResult",
        ok: false,
        action: "discarded",
        jobId,
        error: err.message,
      });
    }
  }

  async openReviewDiff(files) {
    const ws = getWorkspaceRoot();
    if (!Array.isArray(files) || files.length === 0) return;

    let target = files[0];
    if (files.length > 1) {
      const picked = await vscode.window.showQuickPick(
        files.map((f) => ({
          label: f.rel,
          description: `+${f.added} -${f.removed}`,
          file: f,
        })),
        { placeHolder: "Select changed file to review diff" }
      );
      if (!picked) return;
      target = picked.file;
    }

    const curAbs = path.join(ws, target.rel);
    if (target.backupPath && fs.existsSync(target.backupPath) && fs.existsSync(curAbs)) {
      await vscode.commands.executeCommand(
        "vscode.diff",
        vscode.Uri.file(target.backupPath),
        vscode.Uri.file(curAbs),
        `${path.basename(target.rel)} (Before ↔ OrbitAgents)`,
        { viewColumn: vscode.ViewColumn.One, preserveFocus: false }
      );
    } else if (fs.existsSync(curAbs)) {
      const doc = await vscode.workspace.openTextDocument(curAbs);
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One,
        preserveFocus: false,
      });
    } else {
      vscode.window.showWarningMessage(`File no longer exists: ${target.rel}`);
    }
  }

  async openWorkspaceFile(rawPath) {
    const ws = getWorkspaceRoot();
    let clean = String(rawPath || "")
      .replace(/^file:\/+/i, "")
      .replace(/^[+~PR-]\s+/, "")
      .replace(/^["'`]|["'`]$/g, "")
      .replace(/#L\d+(?:-L?\d+)?$/i, "")
      .trim();
    if (!clean) return;

    const candidates = [
      path.isAbsolute(clean) ? clean : path.join(ws, clean),
      path.join(ws, "agent-workspace", clean),
    ];
    let hit = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (!hit && !clean.includes("/") && !clean.includes("\\")) {
      const found = await vscode.workspace.findFiles(
        `**/${clean}`,
        "**/{.git,node_modules,target,dist}/**",
        1
      );
      if (found.length > 0) hit = found[0].fsPath;
    }

    if (hit) {
      const doc = await vscode.workspace.openTextDocument(hit);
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
      const caps = await callOrbitPipe("list_capabilities", {}, 8000);
      this._broadcast({
        type: "status",
        online: true,
        caps,
        workspace: path.basename(getWorkspaceRoot()),
        title: this._conversationTitle,
      });
    } catch (err) {
      this._broadcast({
        type: "status",
        online: false,
        error: err.message,
        workspace: path.basename(getWorkspaceRoot()),
        title: this._conversationTitle,
      });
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

  async handleUserPrompt(text, mode, verifyCmd, applyMode = "auto") {
    const prompt = text.trim();
    if (!prompt) return;

    this._cancelledRun = false;
    const attachedNow = [...this._attachedFiles];
    this._attachedFiles = [];
    this._broadcast({ type: "attachedFiles", files: [], max: MAX_ATTACHED_FILES });

    const startedAt = Date.now();
    if (this._turnCount === 0) {
      this._conversationTitle = prompt.length > 38 ? prompt.slice(0, 38) + "..." : prompt;
      this._broadcast({ type: "setTitle", title: this._conversationTitle });
    }

    const userMsg = {
      kind: "user",
      text: prompt,
      files: attachedNow.map((f) => f.label),
      timestamp: startedAt,
    };
    this._messages.push(userMsg);
    this._broadcast({ type: "userMessage", ...userMsg });
    this._broadcast({ type: "busyStart", label: "Connecting to OrbitAgents..." });

    try {
      const boot = await ensureOrbitBackgroundRunning((label) => {
        this._broadcast({ type: "busyProgress", stage: "boot", detail: label });
      });
      if (boot.started) {
        await this.pushStatus();
      }
      const caps = await callOrbitPipe("list_capabilities", {}, 8000);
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

      if (isOrches && this._turnCount === 0) {
        this._broadcast({
          type: "busyProgress",
          stage: "scan",
          detail: `Scanning workspace for Lead Orchestrator (${totalSlots} Chrome accounts)...`,
        });
        try {
          const scan = await callOrbitPipe(
            "scan_workspace",
            { max_depth: 4, max_entries: 250 },
            30000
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
        type: "busyProgress",
        stage: "dispatch",
        detail: isOrches
          ? subCount > 0
            ? `Lead Orchestrator active (+ ${subCount} parallel sub-workers ready)...`
            : "Lead Orchestrator active..."
          : "Running direct Chrome worker...",
      });

      const agentSpec = {
        name: isOrches ? "lead_orchestrator" : "direct_worker",
        role: "coder",
        task: fullTask,
        read_files: attachedNow.map((f) => f.readPath),
        write_files: ["*"],
        apply_mode: applyMode,
        verify_cmd: verifyCmd.trim() || undefined,
        session_key: isOrches ? this._sessionKey : undefined,
        is_orchestrator: isOrches,
      };

      const runRes = await callOrbitPipe(
        "spawn_agents",
        {
          wait: true,
          timeout_sec: 900,
          agents: [agentSpec],
        },
        910000,
        {
          streamProgress: true,
          onSocket: (sock) => {
            this._activeSocket = sock;
          },
          onProgress: (ev) => {
            if (!this._cancelledRun && ev && ev.detail) {
              this._broadcast({
                type: "busyProgress",
                stage: ev.stage || "step",
                detail: ev.detail,
              });
            }
          },
        }
      );
      this._activeSocket = null;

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

      const wsRoot = getWorkspaceRoot();
      const changeStats = collectChangeStats(wsRoot, enrichedCompleted);
      const stagedPendingJobs = enrichedCompleted
        .filter((j) => j.verify_status === "STAGED_PENDING_APPLY")
        .map((j) => j.job_id);
      const combinedMarkdown = enrichedCompleted
        .map((j) => j.full_markdown || j.full_summary || "")
        .filter(Boolean)
        .join("\n\n");

      const assistantPayload = {
        kind: "assistant",
        timestamp: Date.now(),
        elapsedSec,
        promptText: prompt,
        isOrchestrator: isOrches,
        completed: enrichedCompleted,
        failed: runRes.failed || [],
        markdown: combinedMarkdown,
        changeStats,
        stagedPendingJobs,
      };

      if (enrichedCompleted.length > 0) {
        this._turnCount += 1;
        this._messages.push(assistantPayload);
        await this._saveCurrentConversation();
      }

      this._broadcast({
        type: "assistantResult",
        ...assistantPayload,
      });
      await this.pushStatus();
    } catch (err) {
      this._activeSocket = null;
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
    --bg: #121118;
    --surface: #1a1824;
    --surface-2: #232032;
    --border: #2e2a42;
    --border-soft: #232033;
    --accent: #8b5cf6;
    --accent-hover: #7c3aed;
    --accent-soft: #c4b5fd;
    --link: #6cb6ff;
    --amber: #e2b86b;
    --text: #eae8f3;
    --text-soft: #bdb8cf;
    --muted: #827c99;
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
    font-size: 13.8px;
    line-height: 1.66;
    -webkit-font-smoothing: antialiased;
  }
  .app {
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
    position: relative;
  }

  /* Antigravity Header Bar (Purple Onyx theme) */
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    padding: 6px 8px;
    border-bottom: 1px solid var(--border-soft);
    background: #161420;
    flex-shrink: 0;
  }
  .top-left, .top-actions { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
  .title-wrap { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; padding: 0 4px; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
  .dot.on { background: var(--ok); box-shadow: 0 0 7px rgba(52, 211, 153, 0.55); }
  .conv-title { font-size: 13px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .icon-btn {
    background: transparent; color: var(--text-soft); border: 1px solid transparent;
    border-radius: 6px; width: 26px; height: 26px; font-size: 13px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .icon-btn:hover { background: var(--surface-2); border-color: var(--border); color: #fff; }
  .icon-btn.active { background: rgba(139, 92, 246, 0.2); border-color: rgba(139, 92, 246, 0.45); color: var(--accent-soft); }

  .subbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 5px;
    padding: 4px 8px;
    font-size: 11px;
    color: var(--muted);
    background: #14121d;
    border-bottom: 1px solid var(--border-soft);
    flex-shrink: 0;
    flex-wrap: wrap;
  }
  .model-controls {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    flex: 1;
  }
  .mini-sel {
    background: #1d192c;
    color: var(--accent-soft);
    border: 1px solid rgba(139, 92, 246, 0.32);
    border-radius: 6px;
    padding: 2px 5px;
    font-size: 11px;
    outline: none;
    cursor: pointer;
    max-width: 110px;
  }
  .mini-sel:hover { border-color: var(--accent); color: #fff; }
  .mini-sel option { background: #1a1824; color: #eae8f3; }
  .pool-tag {
    font-size: 10.8px;
    color: var(--muted);
    white-space: nowrap;
  }
  .subbar-right {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .quota-pill {
    position: relative;
    display: inline-flex;
    align-items: center;
    padding: 0;
    border: 1px solid #3c345a;
    background: #100e18;
    border-radius: 6px;
    height: 18px;
    min-width: 58px;
    overflow: hidden;
    cursor: pointer;
  }
  .quota-pill:hover { border-color: var(--accent-soft); }
  .qp-fill {
    position: absolute;
    left: 0; top: 0; bottom: 0;
    background: linear-gradient(90deg, #7c3aed, #9d5cff);
    transition: width 0.25s ease;
    width: 100%;
  }
  .qp-fill.low { background: linear-gradient(90deg, #b45309, #f59e0b); }
  .qp-fill.empty { background: linear-gradient(90deg, #991b1b, #ef4444); }
  .qp-text {
    position: relative;
    z-index: 1;
    width: 100%;
    text-align: center;
    padding: 0 7px;
    font-size: 10.5px;
    font-weight: 700;
    color: #fff;
    text-shadow: 0 1px 2px rgba(0,0,0,0.65);
    white-space: nowrap;
  }
  /* Drag & Drop Overlay */
  .drop-overlay {
    display: none;
    position: absolute;
    inset: 0;
    background: rgba(18, 17, 24, 0.88);
    border: 2px dashed var(--accent);
    z-index: 50;
    align-items: center;
    justify-content: center;
    flex-direction: column;
    gap: 6px;
    text-align: center;
    padding: 20px;
    pointer-events: none;
  }
  .drop-overlay.show { display: flex; }
  .drop-overlay strong { font-size: 15px; color: var(--accent-soft); }
  .drop-overlay span { font-size: 12px; color: var(--text-soft); }

  .search-bar {
    display: none; padding: 6px 10px; background: #171522;
    border-bottom: 1px solid var(--border); gap: 6px; align-items: center;
  }
  .search-bar.show { display: flex; }
  .search-bar input {
    flex: 1; background: #100f16; color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 4px 8px; font-size: 12px; outline: none;
  }
  .search-bar input:focus { border-color: var(--accent); }

  .history-drawer {
    display: none; max-height: 230px; overflow-y: auto; background: #171522;
    border-bottom: 1px solid var(--border); padding: 6px 8px; flex-direction: column; gap: 4px;
  }
  .history-drawer.show { display: flex; }
  .hist-item {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 5px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; color: var(--text-soft);
  }
  .hist-item:hover { background: var(--surface-2); color: #fff; }
  .hist-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; }
  .hist-meta { font-size: 10.5px; color: var(--muted); flex-shrink: 0; }

  .more-menu {
    display: none; position: absolute; top: 38px; right: 10px; background: #1d1a2a;
    border: 1px solid var(--border); border-radius: 8px; padding: 4px; z-index: 30;
    min-width: 185px; box-shadow: 0 8px 24px rgba(0,0,0,0.5); flex-direction: column;
  }
  .more-menu.show { display: flex; }
  .more-menu button {
    background: transparent; border: none; color: var(--text-soft); text-align: left;
    padding: 6px 10px; border-radius: 5px; font-size: 12px; cursor: pointer;
  }
  .more-menu button:hover { background: var(--surface-2); color: #fff; }

  /* Messages area */
  .messages {
    flex: 1; overflow-y: auto; padding: 15px 15px 20px;
    display: flex; flex-direction: column; gap: 18px;
  }
  .messages::-webkit-scrollbar { width: 6px; }
  .messages::-webkit-scrollbar-thumb { background: #2e2a42; border-radius: 3px; }
  .hidden-search { display: none !important; }

  .welcome { margin: auto 0; padding: 16px 8px; text-align: center; color: var(--text-soft); }
  .welcome h2 { margin: 0 0 6px; font-size: 17px; font-weight: 600; color: var(--text); }
  .welcome p { margin: 0 auto 14px; max-width: 340px; font-size: 12.2px; color: var(--muted); }
  .quick-chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; }
  .quick-chip {
    background: var(--surface); border: 1px solid var(--border); color: var(--text-soft);
    border-radius: 14px; padding: 5px 11px; font-size: 11.8px; cursor: pointer;
  }
  .quick-chip:hover { border-color: var(--accent); color: #fff; background: var(--surface-2); }

  /* User message */
  .user-row { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; }
  .user-bubble {
    background: #25203a; border: 1px solid #3f3566; color: var(--text);
    border-radius: 12px; padding: 8px 13px; max-width: 92%;
    white-space: pre-wrap; word-break: break-word; font-size: 13.4px;
  }
  .user-files { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
  .mini-chip {
    font-size: 10.8px; background: #1e1a2e; border: 1px solid #383059;
    color: var(--accent-soft); border-radius: 5px; padding: 1px 6px;
  }

  /* Live Activity Timeline (Antigravity real-time steps!) */
  .live-timeline {
    background: #171522;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 12px;
    color: var(--text-soft);
  }
  .live-step {
    display: flex;
    align-items: center;
    gap: 7px;
  }
  .live-step.done { color: var(--muted); }
  .live-step.active { color: var(--accent-soft); font-weight: 500; }
  .spinner {
    width: 11px; height: 11px;
    border: 2px solid rgba(196, 181, 253, 0.28);
    border-top-color: var(--accent-soft);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    flex-shrink: 0;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Antigravity-exact Typography & Interactive Inline File Links */
  .assistant-turn { display: flex; flex-direction: column; gap: 8px; }
  .worked-toggle {
    display: inline-flex; align-items: center; gap: 6px; font-size: 11.8px;
    color: var(--muted); cursor: pointer; user-select: none; width: fit-content;
  }
  .worked-toggle:hover { color: var(--text-soft); }
  .worked-details {
    display: none; background: var(--surface); border: 1px solid var(--border-soft);
    border-radius: 8px; padding: 7px 10px; font-size: 11.8px; color: var(--text-soft);
    flex-direction: column; gap: 5px;
  }
  .worked-details.open { display: flex; }
  .worker-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 3px 0; }

  .md-body { color: var(--text); font-size: 13.8px; line-height: 1.68; word-break: break-word; }
  .md-body h1, .md-body h2, .md-body h3 { margin: 14px 0 6px; font-weight: 600; color: #f5f3ff; line-height: 1.35; }
  .md-body h1 { font-size: 16.5px; }
  .md-body h2 { font-size: 15px; }
  .md-body h3 { font-size: 14px; color: var(--accent-soft); }
  .md-body p { margin: 5px 0 10px; }
  .md-body ul, .md-body ol { margin: 6px 0 10px; padding-left: 20px; }
  .md-body li { margin: 4px 0; }
  .md-body strong { color: #ffffff; font-weight: 600; }
  .md-body blockquote {
    margin: 8px 0; padding: 6px 12px; border-left: 3px solid var(--accent);
    background: rgba(139, 92, 246, 0.08); border-radius: 0 6px 6px 0; color: var(--text-soft);
  }
  .md-body code.inline {
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: 12.2px;
    background: #23202e;
    color: var(--amber);
    border: 1px solid #332e44;
    border-radius: 5px;
    padding: 1px 5px;
  }
  /* Clickable Antigravity-style inline file link: 📄 implementation_plan.md */
  .md-file-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--link);
    font-weight: 500;
    cursor: pointer;
    text-decoration: none;
    border-radius: 4px;
    padding: 0 3px;
  }
  .md-file-link:hover {
    text-decoration: underline;
    background: rgba(108, 182, 255, 0.12);
  }
  /* Artifact / Document card (like Antigravity's Implementation Plan card) */
  .artifact-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    background: #1a1826;
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 8px 11px;
    cursor: pointer;
    color: var(--text);
    font-size: 12.8px;
    font-weight: 500;
  }
  .artifact-card:hover { border-color: var(--accent); background: #221e33; }

  .code-wrap { margin: 10px 0; border: 1px solid var(--border); border-radius: 9px; overflow: hidden; background: #0e0d14; }
  .code-hdr {
    display: flex; justify-content: space-between; align-items: center;
    padding: 4px 10px; background: #191724; border-bottom: 1px solid var(--border);
    font-size: 11px; color: var(--muted);
  }
  .copy-btn {
    background: transparent; border: 1px solid var(--border); color: var(--text-soft);
    border-radius: 4px; padding: 1px 7px; font-size: 10.5px; cursor: pointer;
  }
  .copy-btn:hover { background: var(--surface-2); color: #fff; }
  .code-wrap pre {
    margin: 0; padding: 10px 12px; overflow-x: auto;
    font-family: "Cascadia Code", Consolas, monospace; font-size: 12.2px; line-height: 1.54; color: #e0ddf5;
  }
  .tok-kw { color: #c084fc; font-weight: 500; }
  .tok-str { color: #86efac; }
  .tok-num { color: #f59e0b; }
  .tok-cmt { color: #6c6782; font-style: italic; }

  .md-body table { width: 100%; border-collapse: collapse; margin: 10px 0; font-size: 12.4px; }
  .md-body th, .md-body td { border: 1px solid var(--border); padding: 6px 8px; text-align: left; }
  .md-body th { background: var(--surface); color: var(--accent-soft); font-weight: 600; }

  /* Antigravity "N file(s) changed +A -R > [ Review ]" & Safe-Mode Approval Card */
  .change-card { background: #181622; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; margin-top: 2px; }
  .change-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; }
  .change-left { display: inline-flex; align-items: center; gap: 7px; font-size: 12.2px; color: var(--text-soft); cursor: pointer; user-select: none; min-width: 0; }
  .change-left:hover { color: #fff; }
  .diff-add { color: #4ade80; font-weight: 600; font-family: "Cascadia Code", Consolas, monospace; font-size: 11.8px; }
  .diff-del { color: #f87171; font-weight: 600; font-family: "Cascadia Code", Consolas, monospace; font-size: 11.8px; }
  .review-btn {
    background: #232033; border: 1px solid #3a3454; color: var(--text); border-radius: 7px;
    padding: 4px 10px; font-size: 12px; font-weight: 500; cursor: pointer;
    display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0;
  }
  .review-btn:hover { background: #312a4d; border-color: var(--accent); }
  .change-list { display: none; border-top: 1px solid var(--border-soft); padding: 6px 8px; flex-direction: column; gap: 4px; }
  .change-list.open { display: flex; }
  .change-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 6px; border-radius: 6px; font-size: 12px; cursor: pointer; }
  .change-item:hover { background: var(--surface-2); }
  .change-item-left { display: inline-flex; align-items: center; gap: 6px; min-width: 0; color: var(--link); }
  .change-item-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ext-badge {
    font-family: "Cascadia Code", Consolas, monospace; font-size: 9.5px; font-weight: 700;
    padding: 1px 4px; border-radius: 3px; background: rgba(226, 184, 107, 0.16); color: var(--amber); flex-shrink: 0;
  }

  .approval-card {
    background: rgba(139, 92, 246, 0.1);
    border: 1px solid rgba(139, 92, 246, 0.42);
    border-radius: 10px;
    padding: 9px 11px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12.2px;
  }
  .approval-btns { display: flex; gap: 6px; flex-shrink: 0; }
  .btn-approve { background: #16a34a; color: #fff; border: none; border-radius: 6px; padding: 4px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .btn-approve:hover { background: #15803d; }
  .btn-discard { background: transparent; color: #fca5a5; border: 1px solid rgba(248, 113, 113, 0.4); border-radius: 6px; padding: 4px 9px; font-size: 12px; cursor: pointer; }
  .btn-discard:hover { background: rgba(248, 113, 113, 0.16); }

  .msg-footer { display: flex; align-items: center; gap: 4px; margin-top: 2px; color: var(--muted); font-size: 11.5px; }
  .foot-btn {
    background: transparent; border: 1px solid transparent; color: var(--muted);
    border-radius: 5px; padding: 2px 5px; font-size: 12.5px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .foot-btn:hover { background: var(--surface-2); color: var(--text); }
  .foot-btn.voted { color: var(--accent-soft); }
  .foot-time { margin-left: 4px; font-size: 11px; color: var(--muted); }

  .badge { font-size: 10px; font-weight: 600; padding: 1px 5px; border-radius: 4px; }
  .badge.ok { background: rgba(52, 211, 153, 0.14); color: var(--ok); }
  .badge.err { background: rgba(248, 113, 113, 0.14); color: var(--err); }
  .error-box {
    background: rgba(248, 113, 113, 0.08); border: 1px solid rgba(248, 113, 113, 0.35);
    color: #fecaca; border-radius: 8px; padding: 9px 11px; font-size: 12.2px;
  }

  /* Responsive Purple Onyx Composer */
  .composer-wrap { padding: 8px 10px 10px; border-top: 1px solid var(--border-soft); background: #14121d; flex-shrink: 0; }
  .composer-box {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 8px 10px 7px; display: flex; flex-direction: column; gap: 6px;
  }
  .composer-box:focus-within { border-color: var(--accent); }
  .attached-row { display: none; flex-wrap: wrap; align-items: center; gap: 5px; }
  .attached-row.show { display: flex; }
  .att-count { font-size: 10.5px; color: var(--muted); margin-right: 2px; }
  .att-chip {
    display: inline-flex; align-items: center; gap: 4px;
    background: #25203a; border: 1px solid #3f3566; color: var(--accent-soft);
    border-radius: 6px; padding: 2px 6px; font-size: 11px;
  }
  .att-chip button { background: none; border: none; color: var(--muted); cursor: pointer; padding: 0 2px; font-size: 12px; }
  .att-chip button:hover { color: #fff; }
  textarea {
    width: 100%; min-height: 40px; max-height: 160px; resize: none;
    background: transparent; color: var(--text); border: none; outline: none;
    font-family: inherit; font-size: 13.2px; line-height: 1.45;
  }
  textarea::placeholder { color: var(--muted); }
  .verify-row { display: none; }
  .verify-row.show { display: flex; }
  .verify-in {
    width: 100%; background: #12101a; color: var(--text-soft); border: 1px solid var(--border);
    border-radius: 6px; padding: 4px 8px; font-size: 11.5px; outline: none;
  }
  .verify-in:focus { border-color: var(--accent); }
  .composer-footer { display: flex; align-items: center; justify-content: space-between; gap: 4px; min-width: 0; }
  .composer-left { display: flex; align-items: center; gap: 3px; min-width: 0; flex: 1; }
  .tool-btn {
    background: transparent; border: 1px solid transparent; color: var(--text-soft);
    border-radius: 6px; width: 25px; height: 25px; font-size: 13.5px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .tool-btn:hover { background: var(--surface-2); border-color: var(--border); color: #fff; }
  .tool-btn.active { background: rgba(139, 92, 246, 0.2); border-color: rgba(139, 92, 246, 0.45); color: var(--accent-soft); }
  select.mode-sel {
    background: transparent; color: var(--text-soft); border: 1px solid transparent;
    border-radius: 6px; padding: 3px 4px; font-size: 11.2px; outline: none; cursor: pointer;
    min-width: 0; max-width: 120px; text-overflow: ellipsis;
  }
  select.mode-sel:hover { background: var(--surface-2); border-color: var(--border); color: #fff; }
  select.mode-sel option { background: #1a1824; color: #eae8f3; }
  .safety-pill {
    background: rgba(52, 211, 153, 0.12);
    border: 1px solid rgba(52, 211, 153, 0.32);
    color: var(--ok);
    border-radius: 6px;
    padding: 2px 6px;
    font-size: 10.5px;
    font-weight: 600;
    cursor: pointer;
    flex-shrink: 0;
  }
  .safety-pill.safe {
    background: rgba(226, 184, 107, 0.14);
    border-color: rgba(226, 184, 107, 0.4);
    color: var(--amber);
  }
  .action-btn {
    width: 28px; height: 28px; border-radius: 50%; border: none;
    background: var(--accent); color: #fff; font-size: 14px; font-weight: 700;
    cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .action-btn:hover { background: var(--accent-hover); }
  .action-btn.stop { background: #dc2626; border-radius: 7px; font-size: 11px; }
  .action-btn.stop:hover { background: #b91c1c; }
</style>
</head>
<body>
<div class="app">
  <div class="topbar">
    <div class="top-left">
      <button class="icon-btn" id="historyBtn" title="Conversation History">☰</button>
      <button class="icon-btn" id="searchBtn" title="Search in Conversation">⌕</button>
    </div>
    <div class="title-wrap">
      <span id="dot" class="dot"></span>
      <span id="convTitle" class="conv-title">New OrbitAgents Chat</span>
    </div>
    <div class="top-actions">
      <button class="icon-btn" id="moreBtn" title="More Options">⋮</button>
      <button class="icon-btn" id="newChatBtn" title="New Conversation">＋</button>
      ${
        isRightPanel
          ? ""
          : `<button class="icon-btn" id="dockRightBtn" title="Open as Dedicated Right Panel">◨</button>`
      }
    </div>
  </div>

  <div id="moreMenu" class="more-menu">
    <button id="menuModel">Switch Gemini Model / Mode...</button>
    <button id="menuFix">Fix Workspace Problems (Diagnostics)</button>
    <button id="menuExport">Export Chat as Markdown</button>
    <button id="menuRefresh">Refresh Connection</button>
    <button id="menuClearHist">Clear Saved History</button>
  </div>

  <div id="searchBar" class="search-bar">
    <input id="searchInput" placeholder="Filter messages in this chat..." />
    <button class="icon-btn" id="searchClose" title="Close Search">×</button>
  </div>

  <div id="historyDrawer" class="history-drawer"></div>

  <div id="dropOverlay" class="drop-overlay">
    <strong>📎 Drop files to attach (max 10)</strong>
    <span>Supports Code, PDF, Images, Word/Excel/PPT, CSV, JSON, Audio &amp; Video</span>
  </div>

  <div class="subbar">
    <div class="model-controls">
      <select id="geminiModeSel" class="mini-sel" title="Gemini Session Mode">
        <option value="chat">Chat</option>
        <option value="task">Task</option>
      </select>
      <select id="geminiModelSel" class="mini-sel" title="Gemini Model">
        <option value="4 Hydrogen">4 Hydrogen</option>
        <option value="4 Neon">4 Neon</option>
        <option value="4 Carbon">4 Carbon</option>
      </select>
      <select id="geminiEffortSel" class="mini-sel" title="Thinking Effort Level">
        <option value="Low">Low</option>
        <option value="Medium">Med</option>
        <option value="High">High</option>
      </select>
    </div>
    <div class="subbar-right">
      <button id="quotaPill" class="quota-pill" title="Average remaining quota for selected model (Click to refresh)">
        <span id="qpFill" class="qp-fill"></span>
        <span id="qpText" class="qp-text">--%</span>
      </button>
      <span id="poolTag" class="pool-tag">Connecting...</span>
    </div>
  </div>

  <div id="messages" class="messages">
    <div id="welcome" class="welcome">
      <h2>OrbitAgents</h2>
      <p>Persistent Lead Orchestrator + parallel Chrome Sub-Workers with live progress, Review Diff, Diagnostics &amp; 1-click Undo.</p>
      <div class="quick-chips">
        <button class="quick-chip" data-q="Hãy chia các file trong dự án cho các sub-worker đọc song song rồi tổng hợp chi tiết cấu trúc và chức năng từng file">Phân tích song song dự án</button>
        <button class="quick-chip" data-q="Review codebase hiện tại, tìm bug tiềm ẩn và đề xuất phương án sửa">Review &amp; tìm lỗi</button>
        <button class="quick-chip" data-q="Tạo file README.md chuyên nghiệp mô tả đầy đủ kiến trúc và cách sử dụng dự án này">Tạo README.md</button>
      </div>
    </div>
  </div>

  <div class="composer-wrap">
    <div class="composer-box">
      <div id="attachedRow" class="attached-row"></div>
      <textarea id="prompt" rows="2" placeholder="Ask anything... (Drag & drop or ＋ up to 10 files, Ctrl+V image)"></textarea>
      <div id="verifyRow" class="verify-row">
        <input id="verifyCmd" class="verify-in" placeholder="Optional verify command (e.g. npm test, cargo check)" />
      </div>
      <div class="composer-footer">
        <div class="composer-left">
          <button id="attachBtn" class="tool-btn" title="Attach any file(s) — up to 10 files">＋</button>
          <button id="fixDiagBtn" class="tool-btn" title="Fix VS Code Problems (Errors & Warnings)">🩺</button>
          <button id="verifyToggle" class="tool-btn" title="Toggle Verify Command">⌘</button>
          <select id="mode" class="mode-sel" title="Agent Mode">
            <option value="orchestrator">Orchestrator</option>
            <option value="direct">Direct (1)</option>
          </select>
          <button id="safetyPill" class="safety-pill" title="Turbo: auto-apply CRUD edits with backup | Safe: review & approve before writing to disk">Turbo</button>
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
  const safetyPill = document.getElementById("safetyPill");
  const verifyEl = document.getElementById("verifyCmd");
  const verifyRow = document.getElementById("verifyRow");
  const verifyToggle = document.getElementById("verifyToggle");
  const attachBtn = document.getElementById("attachBtn");
  const fixDiagBtn = document.getElementById("fixDiagBtn");
  const attachedRow = document.getElementById("attachedRow");
  const dotEl = document.getElementById("dot");
  const convTitleEl = document.getElementById("convTitle");
  const geminiModeSel = document.getElementById("geminiModeSel");
  const geminiModelSel = document.getElementById("geminiModelSel");
  const geminiEffortSel = document.getElementById("geminiEffortSel");
  const poolTag = document.getElementById("poolTag");
  const dropOverlay = document.getElementById("dropOverlay");
  const historyBtn = document.getElementById("historyBtn");
  const historyDrawer = document.getElementById("historyDrawer");
  const searchBtn = document.getElementById("searchBtn");
  const searchBar = document.getElementById("searchBar");
  const searchInput = document.getElementById("searchInput");
  const moreBtn = document.getElementById("moreBtn");
  const moreMenu = document.getElementById("moreMenu");
  const quotaPill = document.getElementById("quotaPill");
  const qpFill = document.getElementById("qpFill");
  const qpText = document.getElementById("qpText");
  let lastCaps = null;
  let isBusy = false;
  let safetyMode = "turbo"; // "turbo" | "safe"
  let liveTimelineEl = null;

  function renderModelQuota(caps) {
    if (!caps) {
      qpText.textContent = "--%";
      qpFill.style.width = "0%";
      qpFill.className = "qp-fill";
      quotaPill.title = "OrbitAgents offline";
      return;
    }
    const selModel = geminiModelSel.value || "4 Neon";
    const byModel = caps.quota_by_model || {};
    const entry = byModel[selModel] || caps.active_model_quota || null;
    if (!entry || typeof entry.avg_remaining_percent !== "number") {
      qpText.textContent = "--%";
      qpFill.style.width = "0%";
      qpFill.className = "qp-fill";
      quotaPill.title = selModel + ": no quota data yet (click to refresh)";
      return;
    }
    const pct = Math.max(0, Math.min(100, Math.round(entry.avg_remaining_percent)));
    qpText.textContent = pct + "%";
    qpFill.style.width = pct + "%";
    qpFill.className = "qp-fill" + (pct <= 0 ? " empty" : pct <= 25 ? " low" : "");
    const slots = entry.slots_counted || caps.total_slots || 0;
    const modelLbl = entry.model_family || selModel;
    quotaPill.title =
      modelLbl + " avg remaining: " + pct + "% (" + slots + " account" + (slots === 1 ? "" : "s") + ") • Click to refresh";
  }

  quotaPill.onclick = () => {
    qpText.textContent = "...";
    vscode.postMessage({ type: "refreshStatus" });
  };
  setInterval(() => {
    if (!isBusy) vscode.postMessage({ type: "refreshStatus" });
  }, 15000);

  const dockBtn = document.getElementById("dockRightBtn");
  if (dockBtn) dockBtn.onclick = () => vscode.postMessage({ type: "dockRight" });
  document.getElementById("newChatBtn").onclick = () => vscode.postMessage({ type: "newChat" });
  attachBtn.onclick = () => vscode.postMessage({ type: "pickFiles" });
  fixDiagBtn.onclick = () => vscode.postMessage({ type: "fixProblems" });

  function syncEffortVisibility() {
    const isTask = geminiModeSel.value === "task";
    const isCarbon = geminiModelSel.value === "4 Carbon";
    geminiEffortSel.style.display = isTask || isCarbon ? "none" : "inline-block";
  }
  function pushDirectModel() {
    syncEffortVisibility();
    if (lastCaps) renderModelQuota(lastCaps);
    vscode.postMessage({
      type: "setModelDirect",
      gemini_mode: geminiModeSel.value,
      selected_model: geminiModelSel.value,
      thinking_level: geminiEffortSel.value,
    });
  }
  geminiModeSel.onchange = pushDirectModel;
  geminiModelSel.onchange = pushDirectModel;
  geminiEffortSel.onchange = pushDirectModel;

  // Full Drag & Drop (Windows Explorer files + VS Code Explorer Shift+Drag URIs) + Ctrl+V Image Paste!
  let dragDepth = 0;
  function readFilesToDrop(fileList) {
    const arr = Array.from(fileList || []).slice(0, 10);
    if (arr.length === 0) return;
    Promise.all(
      arr.map(
        (file) =>
          new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => {
              const res = String(reader.result || "");
              const comma = res.indexOf(",");
              resolve({
                name: file.name || "attachment.bin",
                base64: comma >= 0 ? res.slice(comma + 1) : "",
                size: file.size || 0,
              });
            };
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(file);
          })
      )
    ).then((items) => {
      const valid = items.filter((x) => x && x.base64);
      if (valid.length > 0) {
        vscode.postMessage({ type: "dropFiles", files: valid });
      }
    });
  }

  document.addEventListener("dragenter", (e) => {
    e.preventDefault();
    dragDepth++;
    dropOverlay.classList.add("show");
  });
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("dragleave", (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.classList.remove("show");
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.remove("show");
    const dt = e.dataTransfer;
    if (!dt) return;
    if (dt.files && dt.files.length > 0) {
      readFilesToDrop(dt.files);
      return;
    }
    const uriList = dt.getData("text/uri-list") || dt.getData("text/plain") || "";
    const uris = uriList
      .split(/\\r?\\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith("#") && s.startsWith("file:"));
    if (uris.length > 0) {
      vscode.postMessage({ type: "dropUris", uris });
    }
  });

  promptEl.addEventListener("paste", (e) => {
    const items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
    const pastedFiles = [];
    items.forEach((it) => {
      if (it.kind === "file") {
        const f = it.getAsFile();
        if (f) {
          const ext = (f.type && f.type.split("/")[1]) || "png";
          const named = f.name && f.name !== "image.png"
            ? f
            : new File([f], "pasted_" + Date.now() + "." + ext, { type: f.type || "image/png" });
          pastedFiles.push(named);
        }
      }
    });
    if (pastedFiles.length > 0) {
      e.preventDefault();
      readFilesToDrop(pastedFiles);
    }
  });

  safetyPill.onclick = () => {
    safetyMode = safetyMode === "turbo" ? "safe" : "turbo";
    safetyPill.textContent = safetyMode === "turbo" ? "Turbo" : "Safe";
    safetyPill.classList.toggle("safe", safetyMode === "safe");
  };

  historyBtn.onclick = () => {
    const on = historyDrawer.classList.toggle("show");
    historyBtn.classList.toggle("active", on);
  };
  searchBtn.onclick = () => {
    const on = searchBar.classList.toggle("show");
    searchBtn.classList.toggle("active", on);
    if (on) searchInput.focus();
    else { searchInput.value = ""; applySearchFilter(""); }
  };
  document.getElementById("searchClose").onclick = () => {
    searchBar.classList.remove("show");
    searchBtn.classList.remove("active");
    searchInput.value = "";
    applySearchFilter("");
  };
  searchInput.addEventListener("input", () => applySearchFilter(searchInput.value));

  moreBtn.onclick = (e) => { e.stopPropagation(); moreMenu.classList.toggle("show"); };
  document.addEventListener("click", () => moreMenu.classList.remove("show"));
  document.getElementById("menuModel").onclick = () => vscode.postMessage({ type: "switchModel" });
  document.getElementById("menuFix").onclick = () => vscode.postMessage({ type: "fixProblems" });
  document.getElementById("menuExport").onclick = () => vscode.postMessage({ type: "exportMarkdown" });
  document.getElementById("menuRefresh").onclick = () => vscode.postMessage({ type: "refreshStatus" });
  document.getElementById("menuClearHist").onclick = () => vscode.postMessage({ type: "clearHistory" });

  verifyToggle.onclick = () => {
    const on = verifyRow.classList.toggle("show");
    verifyToggle.classList.toggle("active", on);
    if (on) verifyEl.focus();
  };

  promptEl.addEventListener("input", () => {
    promptEl.style.height = "auto";
    promptEl.style.height = Math.min(promptEl.scrollHeight, 160) + "px";
  });

  function wireQuickChips() {
    document.querySelectorAll(".quick-chip").forEach((btn) => {
      btn.onclick = () => {
        promptEl.value = btn.getAttribute("data-q") || "";
        sendCurrent();
      };
    });
  }
  wireQuickChips();

  function applySearchFilter(query) {
    const q = String(query || "").trim().toLowerCase();
    messagesEl.querySelectorAll(".user-row, .assistant-turn").forEach((el) => {
      if (!q) el.classList.remove("hidden-search");
      else el.classList.toggle("hidden-search", !(el.textContent || "").toLowerCase().includes(q));
    });
  }

  function formatRelTime(ts) {
    if (!ts) return "just now";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "just now";
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + "m ago";
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + "h ago";
    return Math.floor(hrs / 24) + "d ago";
  }

  setInterval(() => {
    document.querySelectorAll(".foot-time[data-ts]").forEach((el) => {
      el.textContent = formatRelTime(Number(el.getAttribute("data-ts")));
    });
  }, 30000);

  function escHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fileExt(filePath) {
    const clean = String(filePath || "").replace(/^[+~PR-]\\s+/, "").trim();
    const parts = clean.split(".");
    return parts.length > 1 ? parts.pop().toUpperCase().slice(0, 4) : "FILE";
  }

  function highlightCode(raw) {
    let s = escHtml(raw);
    s = s.replace(/(\\/\\/[^\\n]*|--[^\\n]*|#[^\\n]*)/g, '<span class="tok-cmt">$1</span>');
    s = s.replace(/(&quot;[^&\\n]*?&quot;|'[^'\\n]*?')/g, '<span class="tok-str">$1</span>');
    s = s.replace(/\\b(function|local|const|let|var|return|async|await|if|else|for|while|end|then|class|struct|enum|impl|pub|fn|def|import|export|from|try|catch|true|false|null|nil|None)\\b/g, '<span class="tok-kw">$1</span>');
    s = s.replace(/\\b(\\d+(?:\\.\\d+)?)\\b/g, '<span class="tok-num">$1</span>');
    return s;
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
      // Markdown links [text](path) -> clickable Antigravity file links!
      let out = escHtml(line);
      out = out.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (_, label, href) => {
        if (/^https?:\\/\\//i.test(href)) {
          return '<a class="md-file-link" href="' + href + '">' + label + "</a>";
        }
        return '<span class="md-file-link" data-open-file="' + href + '">📄 ' + label + "</span>";
      });
      // Inline code — clickable file pill if it looks like a filename, warm amber code pill otherwise
      out = out.replace(/\`([^\`]+)\`/g, (_, code) => {
        if (/^[a-zA-Z0-9_./\\\\-]+\\.(lua|ts|tsx|js|jsx|rs|py|json|toml|md|html|css|txt|ps1|sh|yaml|yml|cs)$/i.test(code.trim()) && !code.includes(" ")) {
          return '<span class="md-file-link" data-open-file="' + code.trim() + '">📄 ' + code.trim() + "</span>";
        }
        return '<code class="inline">' + code + "</code>";
      });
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
            '<pre><code>' + highlightCode(block.code) + '</code></pre>' +
          '</div>';
        continue;
      }

      if (!trimmed) { closeLists(); continue; }

      if (trimmed.startsWith("> ")) {
        closeLists();
        html += "<blockquote>" + inlineFormat(trimmed.slice(2)) + "</blockquote>";
        continue;
      }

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

      const hMatch = trimmed.match(/^(#{1,4})\\s+(.*)$/);
      if (hMatch) {
        closeLists();
        const lvl = Math.min(3, hMatch[1].length);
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

  function clearLiveTimeline() {
    if (liveTimelineEl) {
      liveTimelineEl.remove();
      liveTimelineEl = null;
    }
  }

  function addLiveStep(detail) {
    hideWelcome();
    if (!liveTimelineEl) {
      liveTimelineEl = document.createElement("div");
      liveTimelineEl.className = "live-timeline";
      messagesEl.appendChild(liveTimelineEl);
    }
    // Mark previous active step as done
    liveTimelineEl.querySelectorAll(".live-step.active").forEach((el) => {
      el.classList.remove("active");
      el.classList.add("done");
      const sp = el.querySelector(".spinner");
      if (sp) sp.outerHTML = "<span>✓</span>";
    });
    const row = document.createElement("div");
    row.className = "live-step active";
    row.innerHTML = '<span class="spinner"></span><span>' + escHtml(detail) + "</span>";
    liveTimelineEl.appendChild(row);
    scrollBottom();
  }

  function setBusy(busy) {
    isBusy = busy;
    if (busy) {
      actionBtn.classList.add("stop");
      actionBtn.textContent = "■";
      actionBtn.title = "Stop running task";
    } else {
      clearLiveTimeline();
      actionBtn.classList.remove("stop");
      actionBtn.textContent = "↑";
      actionBtn.title = "Send (Enter)";
    }
  }

  function renderUserMessage(msg) {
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
  }

  function renderAssistantTurn(msg) {
    hideWelcome();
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

    const fullMd =
      msg.markdown ||
      completed.map((j) => j.full_markdown || j.full_summary || "").filter(Boolean).join("\\n\\n");

    const mdContainer = document.createElement("div");
    mdContainer.className = "md-body";
    if (fullMd) {
      mdContainer.innerHTML = renderMarkdown(fullMd);
    } else if (failed.length > 0) {
      mdContainer.innerHTML =
        '<div class="error-box">' +
        failed
          .map((f) => escHtml((f.error_code || "FAILED") + (f.summary ? ": " + f.summary : "")))
          .join("<br/>") +
        "</div>";
    } else {
      mdContainer.innerHTML = "<p>Done.</p>";
    }

    mdContainer.querySelectorAll(".copy-btn").forEach((btn) => {
      btn.onclick = () => {
        const b64 = btn.getAttribute("data-code-b64") || "";
        const code = decodeURIComponent(escape(atob(b64)));
        vscode.postMessage({ type: "copyCode", code });
        btn.textContent = "Copied!";
        setTimeout(() => { btn.textContent = "Copy"; }, 1500);
      };
    });
    mdContainer.querySelectorAll("[data-open-file]").forEach((lnk) => {
      lnk.onclick = () => {
        vscode.postMessage({ type: "openFile", path: lnk.getAttribute("data-open-file") });
      };
    });
    turn.appendChild(mdContainer);

    // Safe Mode Staged Approval Gate ([ ✓ Apply Changes ] [ ✕ Discard ])
    const stagedIds = msg.stagedPendingJobs || [];
    stagedIds.forEach((jid) => {
      const appCard = document.createElement("div");
      appCard.className = "approval-card";
      appCard.innerHTML = '<span>🛡️ Safe Mode: Review &amp; approve staged file edits?</span>';
      const btns = document.createElement("div");
      btns.className = "approval-btns";
      const okBtn = document.createElement("button");
      okBtn.className = "btn-approve";
      okBtn.textContent = "✓ Apply";
      okBtn.onclick = () => {
        vscode.postMessage({ type: "applyStaged", jobId: jid });
        appCard.remove();
      };
      const noBtn = document.createElement("button");
      noBtn.className = "btn-discard";
      noBtn.textContent = "✕ Discard";
      noBtn.onclick = () => {
        vscode.postMessage({ type: "discardStaged", jobId: jid });
        appCard.remove();
      };
      btns.appendChild(okBtn);
      btns.appendChild(noBtn);
      appCard.appendChild(btns);
      turn.appendChild(appCard);
    });

    // Antigravity "N file(s) changed +A -R >   [ 📄 Review ]" bar
    const stats = msg.changeStats || { files: [], totalAdded: 0, totalRemoved: 0 };
    if (stats.files && stats.files.length > 0) {
      const card = document.createElement("div");
      card.className = "change-card";

      const bar = document.createElement("div");
      bar.className = "change-bar";

      const left = document.createElement("div");
      left.className = "change-left";
      const n = stats.files.length;
      left.innerHTML =
        "<span>" + n + (n === 1 ? " file changed" : " files changed") + "</span>" +
        '<span class="diff-add">+' + (stats.totalAdded || 0) + "</span>" +
        '<span class="diff-del">-' + (stats.totalRemoved || 0) + "</span>" +
        '<span class="chev">▸</span>';

      const reviewBtn = document.createElement("button");
      reviewBtn.className = "review-btn";
      reviewBtn.innerHTML = "📄 Review";
      reviewBtn.title = "Open side-by-side diff in VS Code";
      reviewBtn.onclick = () => vscode.postMessage({ type: "reviewFiles", files: stats.files });

      bar.appendChild(left);
      bar.appendChild(reviewBtn);
      card.appendChild(bar);

      const listEl = document.createElement("div");
      listEl.className = "change-list";
      stats.files.forEach((f) => {
        const row = document.createElement("div");
        row.className = "change-item";
        row.innerHTML =
          '<span class="change-item-left"><span class="ext-badge">' +
          escHtml(fileExt(f.rel)) +
          '</span><span class="change-item-name">' +
          escHtml(f.rel) +
          '</span></span><span><span class="diff-add">+' +
          (f.added || 0) +
          '</span> <span class="diff-del">-' +
          (f.removed || 0) +
          "</span></span>";
        row.onclick = () => vscode.postMessage({ type: "reviewFiles", files: [f] });
        listEl.appendChild(row);
      });
      left.onclick = () => {
        const open = listEl.classList.toggle("open");
        const ch = left.querySelector(".chev");
        if (ch) ch.textContent = open ? "▾" : "▸";
      };

      card.appendChild(listEl);
      turn.appendChild(card);
    }

    // Message footer action row
    const footer = document.createElement("div");
    footer.className = "msg-footer";

    const copyAllBtn = document.createElement("button");
    copyAllBtn.className = "foot-btn";
    copyAllBtn.textContent = "⧉";
    copyAllBtn.title = "Copy response";
    copyAllBtn.onclick = () => {
      vscode.postMessage({ type: "copyText", text: fullMd });
      copyAllBtn.textContent = "✓";
      setTimeout(() => { copyAllBtn.textContent = "⧉"; }, 1400);
    };
    footer.appendChild(copyAllBtn);

    const undoJob = completed.find((j) => j.backup_id && j.job_id);
    if (undoJob) {
      const undoBtn = document.createElement("button");
      undoBtn.className = "foot-btn";
      undoBtn.textContent = "↩";
      undoBtn.title = "Undo / Revert file changes from this turn";
      undoBtn.onclick = () => vscode.postMessage({ type: "rollback", jobId: undoJob.job_id });
      footer.appendChild(undoBtn);
    }

    if (msg.promptText) {
      const retryBtn = document.createElement("button");
      retryBtn.className = "foot-btn";
      retryBtn.textContent = "↻";
      retryBtn.title = "Retry this prompt";
      retryBtn.onclick = () => {
        if (!isBusy) {
          vscode.postMessage({
            type: "sendPrompt",
            text: msg.promptText,
            mode: modeEl.value,
            verifyCmd: verifyEl.value,
            safetyMode,
          });
        }
      };
      footer.appendChild(retryBtn);
    }

    const upBtn = document.createElement("button");
    upBtn.className = "foot-btn";
    upBtn.textContent = "👍";
    const downBtn = document.createElement("button");
    downBtn.className = "foot-btn";
    downBtn.textContent = "👎";
    upBtn.onclick = () => { upBtn.classList.toggle("voted"); downBtn.classList.remove("voted"); };
    downBtn.onclick = () => { downBtn.classList.toggle("voted"); upBtn.classList.remove("voted"); };
    footer.appendChild(upBtn);
    footer.appendChild(downBtn);

    const timeSpan = document.createElement("span");
    timeSpan.className = "foot-time";
    const ts = msg.timestamp || Date.now();
    timeSpan.setAttribute("data-ts", String(ts));
    timeSpan.textContent = formatRelTime(ts);
    footer.appendChild(timeSpan);

    turn.appendChild(footer);
    messagesEl.appendChild(turn);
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
      safetyMode,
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
      if (msg.online && msg.caps) {
        lastCaps = msg.caps;
        dotEl.classList.add("on");
        const slots = msg.caps.total_slots || 0;
        const subs = Math.max(0, slots - 1);
        const rawModel = String(msg.caps.selected_model || msg.caps.active_model || "");
        if (rawModel.toLowerCase().includes("hydrogen")) geminiModelSel.value = "4 Hydrogen";
        else if (rawModel.toLowerCase().includes("carbon")) geminiModelSel.value = "4 Carbon";
        else if (rawModel.toLowerCase().includes("neon")) geminiModelSel.value = "4 Neon";
        if (/\\(low\\)/i.test(rawModel)) geminiEffortSel.value = "Low";
        else if (/\\(medium\\)/i.test(rawModel)) geminiEffortSel.value = "Medium";
        else if (/\\(high\\)/i.test(rawModel)) geminiEffortSel.value = "High";
        syncEffortVisibility();
        renderModelQuota(msg.caps);
        const verTag = msg.caps.app_version ? "v" + msg.caps.app_version + " • " : "";
        poolTag.textContent = verTag + (slots >= 2 ? "1 Lead + " + subs + " Workers" : slots + " Chrome acc");
        poolTag.title = msg.caps.app_version ? "OrbitAgents v" + msg.caps.app_version : "OrbitAgents";
      } else {
        lastCaps = null;
        dotEl.classList.remove("on");
        renderModelQuota(null);
        poolTag.textContent = "OFFLINE";
      }
    } else if (msg.type === "prefillPrompt") {
      promptEl.value = msg.text || "";
      promptEl.focus();
    } else if (msg.type === "historyList") {
      const items = msg.items || [];
      historyDrawer.innerHTML = "";
      if (items.length === 0) {
        historyDrawer.innerHTML = '<div class="hist-meta" style="padding:6px 8px;">No saved conversations yet.</div>';
      } else {
        items.forEach((it) => {
          const row = document.createElement("div");
          row.className = "hist-item";
          row.innerHTML =
            '<span class="hist-title">' + escHtml(it.title) + '</span>' +
            '<span class="hist-meta">' + formatRelTime(it.updatedAt) + "</span>";
          row.onclick = () => {
            historyDrawer.classList.remove("show");
            historyBtn.classList.remove("active");
            vscode.postMessage({ type: "openHistory", sessionKey: it.sessionKey });
          };
          historyDrawer.appendChild(row);
        });
      }
    } else if (msg.type === "hydrateConversation") {
      convTitleEl.textContent = msg.title || "OrbitAgents Chat";
      messagesEl.innerHTML = "";
      (msg.messages || []).forEach((m) => {
        if (m.kind === "user") renderUserMessage(m);
        else if (m.kind === "assistant") renderAssistantTurn(m);
      });
      scrollBottom();
    } else if (msg.type === "attachedFiles") {
      const files = msg.files || [];
      const maxF = msg.max || 10;
      attachedRow.innerHTML = "";
      attachedRow.classList.toggle("show", files.length > 0);
      if (files.length > 0) {
        const cnt = document.createElement("span");
        cnt.className = "att-count";
        cnt.textContent = files.length + "/" + maxF;
        attachedRow.appendChild(cnt);
      }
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
      renderUserMessage(msg);
      scrollBottom();
    } else if (msg.type === "busyStart") {
      setBusy(true);
      addLiveStep(msg.label || "Working...");
    } else if (msg.type === "busyProgress") {
      addLiveStep(msg.detail || "Working...");
    } else if (msg.type === "assistantError") {
      hideWelcome();
      setBusy(false);
      const box = document.createElement("div");
      box.className = "error-box";
      box.textContent = "Error: " + msg.error;
      messagesEl.appendChild(box);
      scrollBottom();
    } else if (msg.type === "assistantResult") {
      setBusy(false);
      renderAssistantTurn(msg);
      scrollBottom();
    } else if (msg.type === "stagedActionResult") {
      const box = document.createElement("div");
      box.className = msg.ok ? "worked-details open" : "error-box";
      box.textContent = msg.ok
        ? (msg.action === "applied" ? "✓ " : "✕ ") + msg.summary
        : "Action failed: " + msg.error;
      messagesEl.appendChild(box);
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
  activeControllerRef = controller;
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
    ),
    vscode.commands.registerCommand("orbitagents.askSelection", () =>
      controller.askAboutSelection()
    ),
    vscode.commands.registerCommand("orbitagents.fixProblems", () =>
      controller.fixWorkspaceProblems()
    )
  );

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = "$(sparkle) OrbitAgents";
  statusItem.tooltip = "Open OrbitAgents Chat Panel on the Right (Ctrl+Alt+O)";
  statusItem.command = "orbitagents.openRightPanel";
  statusItem.show();
  context.subscriptions.push(statusItem);
}

function deactivate() {
  const skey = activeControllerRef ? activeControllerRef._sessionKey : null;
  if (activeControllerRef) {
    activeControllerRef.dispose();
    activeControllerRef = null;
  }
  shutdownOrbitIfUnusedByAntigravity(skey);
}

module.exports = { activate, deactivate };
