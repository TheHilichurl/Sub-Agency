const vscode = require("vscode");
const net = require("net");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const cp = require("child_process");
const { StringDecoder } = require("string_decoder");

const PIPE_PATH = "\\\\.\\pipe\\blindbox_bridge_mcp";
const MAX_ATTACHED_FILES = 10;
const HISTORY_STORAGE_KEY = "orbitagents.savedConversations.v1";

function resolveHistoryFilePath() {
  const root = resolveOrbitInstallRoot() || path.join(os.homedir(), ".orbitagents");
  const ws = String(getWorkspaceRoot() || "default").toLowerCase().replace(/\\/g, "/");
  const wsHash = crypto.createHash("sha256").update(ws).digest("hex").slice(0, 16);
  const dir = path.join(root, "history");
  return { dir, filePath: path.join(dir, `${wsHash}.json`) };
}

function formatShortTimeHm(ts) {
  const d = new Date(Number(ts || Date.now()));
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

let activeManagerRef = null;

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

function getBridgeDataDir() {
  return resolveOrbitInstallRoot() || (process.platform === "win32" ? "C:\\SubAgentsBridge" : path.join(os.homedir(), ".orbitagents"));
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
    const child = cp.spawn(found.exePath, ["--background"], {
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

function shutdownOrbitIfUnusedByAntigravity(sessionKeys) {
  const keys = Array.isArray(sessionKeys) ? sessionKeys : sessionKeys ? [sessionKeys] : [];
  for (const sessionKey of keys) {
    if (!sessionKey) continue;
    try {
      const sock = net.createConnection(PIPE_PATH);
      sock.on("connect", () => {
        sock.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
            name: "reset_session",
            arguments: { session_key: sessionKey, preserve_context: true },
          },
          }) + "\n"
        );
        sock.end();
      });
      sock.on("error", () => {});
    } catch {}
  }
  try {
    const found = resolveOrbitExePath();
    const quitFlagPath =
      found && found.dataDir ? path.join(found.dataDir, "manual_quit.flag").replace(/'/g, "''") : "";
    // Only stop OrbitAgents when NEITHER Antigravity (--mcp-shim) NOR any other VS Code window is running,
    // and NEVER write manual_quit.flag when Antigravity MCP is active!
    const ps =
      "$shims = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'OrbitAgents*.exe' -and $_.CommandLine -like '*--mcp-shim*' }; " +
      "$codes = Get-Process Code -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }; " +
      "if (-not $shims -and ($codes.Count -le 1)) { " +
      (quitFlagPath ? `Set-Content -Path '${quitFlagPath}' -Value 'vscode_exit' -ErrorAction SilentlyContinue; ` : "") +
      "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'OrbitAgents*.exe' -and $_.CommandLine -notlike '*--mcp-shim*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } " +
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

function isUnsafeSystemOrIdeDir(dirPath) {
  const norm = String(dirPath || "").replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  if (!norm) return true;
  if (
    norm.includes("/appdata/local/programs/microsoft vs code") ||
    norm.includes("/microsoft vs code") ||
    norm.includes("/program files/microsoft vs code") ||
    norm.includes("/windows/system32") ||
    norm.includes("/windows/syswow64") ||
    /^[a-z]:\/program files( \(x86\))?$/.test(norm) ||
    /^[a-z]:\/windows$/.test(norm)
  ) {
    return true;
  }
  return false;
}

function getSafeFallbackWorkspace() {
  const safeDir = path.join(os.homedir(), "OrbitWorkspace");
  try {
    if (!fs.existsSync(safeDir)) fs.mkdirSync(safeDir, { recursive: true });
  } catch {
    // ignore mkdir errors
  }
  return safeDir;
}

function getWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    const fsPath = folders[0].uri.fsPath;
    if (fsPath && !isUnsafeSystemOrIdeDir(fsPath)) {
      return fsPath;
    }
  }
  const cwd = process.cwd();
  if (cwd && !isUnsafeSystemOrIdeDir(cwd)) {
    return cwd;
  }
  return getSafeFallbackWorkspace();
}

const UI_PREFS_STORAGE_KEY = "orbitagents.uiPrefs.v1";
const DEFAULT_UI_PREFS = {
  theme: "purple-onyx",
  accent: "#8b5cf6",
  density: "comfortable",
  fontSize: 13.5,
  streamMode: "turbo",
  showQuota: true,
  showSpawn: true,
  showVersion: true,
  showVerify: false,
  notifyOnComplete: true,
  notifySound: true,
  agentMode: "orchestrator",
  selectedModel: "Neon",
  effortByModel: {},
};

function getImageMimeForExt(fileName) {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".bmp") return "image/bmp";
  return null;
}

function buildImageThumbDataUrl(filePathOrName, base64Opt) {
  const mime = getImageMimeForExt(filePathOrName);
  if (!mime) return null;
  try {
    if (base64Opt && typeof base64Opt === "string") {
      if (base64Opt.length <= 5.5 * 1024 * 1024) {
        return `data:${mime};base64,${base64Opt}`;
      }
      return null;
    }
    if (filePathOrName && fs.existsSync(filePathOrName)) {
      const st = fs.statSync(filePathOrName);
      if (st.isFile() && st.size > 0 && st.size <= 4 * 1024 * 1024) {
        return `data:${mime};base64,${fs.readFileSync(filePathOrName).toString("base64")}`;
      }
    }
  } catch {}
  return null;
}

function fireWindowsDesktopNotification(_title, _body) {
  // Handled natively in <1ms via OrbitAgents System Tray (Win32 Shell_NotifyIconW) — no powershell.exe spawn FPS drop!
}

function makeSessionKey() {
  return `vscode_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function callOrbitPipe(toolName, argsObj, timeoutMs = 0, opts = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(PIPE_PATH);
    if (typeof opts.onSocket === "function") opts.onSocket(socket);
    const utf8Decoder = new StringDecoder("utf8");
    let buffer = "";
    let settled = false;
    let timer = null;

    const resetTimer = () => {
      if (timer) clearTimeout(timer);
      // v3.7.4: timeoutMs <= 0 disables hard wall-clock cancellation so long multi-turn
      // deep-thinking tasks run cleanly until completion, terminal failure, or user Stop.
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            socket.destroy();
            reject(new Error("Timed out waiting for OrbitAgents response"));
          }
        }, timeoutMs);
      }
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
          `Cannot connect to OrbitAgents (${err.code || err.message}). Make sure OrbitAgents is running.`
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
      buffer += utf8Decoder.write(chunk);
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
      const rem = utf8Decoder.end();
      if (rem) buffer += rem;
      if (!settled) {
        finish(new Error("OrbitAgents closed the connection before responding."));
      }
    });
  });
}

function callOrbitRpc(method, paramsObj, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(PIPE_PATH);
    const utf8Decoder = new StringDecoder("utf8");
    let buffer = "";
    let settled = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          if (!settled) {
            settled = true;
            socket.destroy();
            reject(new Error(`Timed out waiting for ${method}`));
          }
        }, timeoutMs)
      : null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.end();
      if (err) reject(err);
      else resolve(val);
    };
    socket.on("error", (err) => finish(err));
    socket.on("connect", () => {
      const wsRoot = getWorkspaceRoot();
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "blindbox/session_init",
          params: { workspace_root: wsRoot, stream_progress: false },
        }) + "\n"
      );
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: paramsObj || {},
        }) + "\n"
      );
    });
    socket.on("data", (chunk) => {
      buffer += utf8Decoder.write(chunk);
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            if (msg.error) finish(new Error(msg.error.message || JSON.stringify(msg.error)));
            else finish(null, msg.result || {});
            return;
          }
        } catch {}
      }
    });
    socket.on("close", () => {
      if (!settled) finish(new Error(`Connection closed before ${method} response`));
    });
  });
}

function getOrbitSkillsDir() {
  return path.join(getBridgeDataDir(), "skills");
}

function ensureOrbitSkillsDirLocal() {
  const dir = getOrbitSkillsDir();
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const readmePath = path.join(dir, "README.txt");
    if (!fs.existsSync(readmePath)) {
      fs.writeFileSync(
        readmePath,
        [
          "OrbitAgents — Custom Agent Skills Folder",
          "========================================",
          "",
          "Drop multiple custom skills into this folder, then click 'Nạp Skills' / 'Load / Reload Skills':",
          "  1) Folder package: <skill-name>\\SKILL.md (supports references/ & scripts/)",
          "  2) Single file:    <skill-name>.md",
          "",
          "Example:",
          "---",
          "name: my-skill",
          "description: Short 1-line description of when OrbitAgents should use this skill.",
          "---",
          "# My Skill",
          "",
        ].join("\n"),
        "utf8"
      );
    }
  } catch {}
  return dir;
}

function scanOrbitSkillsCatalogLocal(wsRoot) {
  const skillsDir = ensureOrbitSkillsDirLocal();
  const seen = new Set();
  const skills = [];
  const scanDir = (dir, source, prefix, skipOrch) => {
    if (!dir || !fs.existsSync(dir)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir).sort(); } catch { return; }
    for (const d of entries) {
      if (skills.length >= 64 || d.startsWith(".")) continue;
      const full = path.join(dir, d);
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      let skillFile = "";
      let folderSlug = d;
      let suffix = "";
      if (stat.isDirectory()) {
        const sf = path.join(full, "SKILL.md");
        if (!fs.existsSync(sf)) continue;
        skillFile = sf;
        suffix = `${d}/SKILL.md`;
      } else if (stat.isFile()) {
        const low = d.toLowerCase();
        if (!low.endsWith(".md") || low === "readme.md") continue;
        skillFile = full;
        folderSlug = d.slice(0, -3);
        suffix = d;
      } else {
        continue;
      }
      if (skipOrch && folderSlug.toLowerCase() === "orbitagents-orchestrator") continue;
      let sName = folderSlug;
      let sDesc = "";
      try {
        const head = fs.readFileSync(skillFile, "utf8").slice(0, 800);
        const nm = head.match(/^name:\s*(.+)$/m);
        if (nm && nm[1]) sName = nm[1].trim().replace(/^["']|["']$/g, "");
        const dm = head.match(/^description:\s*(?![>|])(.+)$/m) || head.match(/^#\s+(.+)$/m);
        if (dm && dm[1]) sDesc = dm[1].trim().replace(/^["']|["']$/g, "").slice(0, 140);
      } catch {}
      if (skipOrch && sName.toLowerCase() === "orbitagents-orchestrator") continue;
      const key = sName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      skills.push({
        name: sName,
        folder: folderSlug,
        description: sDesc,
        source,
        source_label: `${prefix}/${suffix}`,
        path: skillFile,
      });
    }
  };
  if (wsRoot) {
    for (const rel of [".agents/skills", ".agent/skills", ".orbit/skills"]) {
      scanDir(path.join(wsRoot, rel), "workspace", rel, false);
    }
  }
  scanDir(skillsDir, "folder", "skills-folder", true);
  const homeDir = process.env.USERPROFILE || process.env.HOME || "";
  if (homeDir) {
    scanDir(path.join(homeDir, ".gemini", "config", "skills"), "global", "global", true);
  }
  const BUILTINS = [
    ["skill-creator", "Author reusable SKILL.md via <create_skill>"],
    ["systematic-debugger", "Evidence-led root-cause debugging loop"],
    ["code-reviewer", "High-signal diff & bug/security review"],
    ["refactor-architect", "Safe multi-file refactoring & invariants"],
    ["ui-craftsman", "Modern UI/UX polish, CSS/SVG & zero jank"],
    ["windows-ops", "Windows terminal, process/port/window & OCR ops"],
    ["security-auditor", "Path, shell, secret & privilege audit"],
  ];
  for (const [bName, bDesc] of BUILTINS) {
    if (seen.has(bName)) continue;
    seen.add(bName);
    skills.push({
      name: bName,
      folder: bName,
      description: bDesc,
      source: "builtin",
      source_label: `builtin:${bName}/SKILL.md`,
      path: "",
    });
  }
  return {
    skills_dir: skillsDir,
    total: skills.length,
    folder_count: skills.filter((s) => s.source === "folder").length,
    workspace_count: skills.filter((s) => s.source === "workspace").length,
    global_count: skills.filter((s) => s.source === "global").length,
    builtin_count: skills.filter((s) => s.source === "builtin").length,
    skills,
  };
}

function readFirstExistingUtf8(candidates) {
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (fs.existsSync(c)) {
        const txt = fs.readFileSync(c, "utf8").trim();
        if (txt) return txt;
      }
    } catch {
      // try next candidate
    }
  }
  return "";
}

function readFullJobOutput(job, wsRoot) {
  let fullText = job && job.output_text ? String(job.output_text).trim() : "";
  const jobId = job && job.job_id ? String(job.job_id).trim() : "";
  const outRef = job && job.output_ref ? String(job.output_ref).trim() : "";
  const rootDir = wsRoot || getWorkspaceRoot();
  const bridgeFound = resolveOrbitExePath();
  const bridgeDir = bridgeFound && bridgeFound.dataDir ? bridgeFound.dataDir : "";
  if (!fullText) {
    const outCandidates = [];
    if (outRef) {
      outCandidates.push(outRef);
      if (rootDir && !path.isAbsolute(outRef)) outCandidates.push(path.resolve(rootDir, outRef));
      if (bridgeDir && !path.isAbsolute(outRef)) outCandidates.push(path.resolve(bridgeDir, outRef));
    }
    if (jobId && rootDir) {
      outCandidates.push(path.join(rootDir, ".blindbox", "jobs", jobId, "output", "artifact.md"));
      outCandidates.push(path.join(rootDir, "agent-workspace", "jobs", jobId, "output", "artifact.md"));
    }
    if (jobId && bridgeDir) {
      outCandidates.push(path.join(bridgeDir, ".blindbox", "jobs", jobId, "output", "artifact.md"));
    }
    fullText = readFirstExistingUtf8(outCandidates);
  }
  let fullSummary = job && job.summary ? String(job.summary).trim() : "";
  const sumRef = job && job.summary_ref ? String(job.summary_ref).trim() : "";
  const sumCandidates = [];
  if (sumRef) {
    sumCandidates.push(sumRef);
    if (rootDir && !path.isAbsolute(sumRef)) sumCandidates.push(path.resolve(rootDir, sumRef));
    if (bridgeDir && !path.isAbsolute(sumRef)) sumCandidates.push(path.resolve(bridgeDir, sumRef));
  }
  if (jobId && rootDir) {
    sumCandidates.push(path.join(rootDir, ".blindbox", "jobs", jobId, "output", "summary.txt"));
    sumCandidates.push(path.join(rootDir, "agent-workspace", "jobs", jobId, "output", "summary.txt"));
  }
  const diskSummary = readFirstExistingUtf8(sumCandidates);
  if (diskSummary.length > fullSummary.length) {
    fullSummary = diskSummary;
  }

  const cleanNoise = (s) =>
    String(s || "")
      .replace(/^\|\s*\|\s*(\r?\n\|\s*---\s*\|)?\s*/gm, "")
      .trim();

  fullSummary = cleanNoise(fullSummary);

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
        "Updated files:\n\n" +
        job.applied_files.map((f) => `- \`${String(f)}\``).join("\n");
    } else {
      displayMarkdown = "Completed requested file operations.";
    }
  }

  displayMarkdown = cleanNoise(displayMarkdown);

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

function decodeCrudKeyToAbs(wsRoot, rel) {
  const norm = String(rel || "").trim().replace(/\\/g, "/");
  const mAbs = norm.match(/^_abs\/([A-Za-z])\/(.+)$/);
  if (mAbs) {
    return path.normalize(`${mAbs[1].toUpperCase()}:/${mAbs[2]}`);
  }
  if (/^[A-Za-z]:\//.test(norm) || path.isAbsolute(norm)) {
    return path.normalize(norm);
  }
  return path.join(wsRoot, norm);
}

function encodeBackupRelKey(rel) {
  const norm = String(rel || "").trim().replace(/\\/g, "/");
  if (norm.startsWith("_abs/")) return norm;
  const mWin = norm.match(/^([A-Za-z]):\/(.+)$/);
  if (mWin) return `_abs/${mWin[1].toUpperCase()}/${mWin[2]}`;
  return norm;
}

function formatDisplayRelPath(rel) {
  const norm = String(rel || "").trim().replace(/\\/g, "/");
  const mAbs = norm.match(/^_abs\/([A-Za-z])\/(.+)$/);
  if (mAbs) return `${mAbs[1].toUpperCase()}:/${mAbs[2]}`;
  return norm;
}

function collectChangeStats(wsRoot, completedJobs) {
  const files = [];
  const seen = new Set();
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const job of completedJobs || []) {
    const jobId = job.backup_id || job.job_id || "";
    const backupFilesDir = jobId
      ? path.join(wsRoot, "agent-workspace", "backups", jobId, "files")
      : "";
    const daemonDiffByDisplay = new Map();
    for (const d of job.file_diffs || []) {
      if (d && d.path) {
        daemonDiffByDisplay.set(formatDisplayRelPath(d.path), d);
      }
    }
    for (const raw of job.applied_files || []) {
      const badge = String(raw || "").trim();
      const opChar = badge[0] || "~";
      const rawRel = badge.replace(/^[+~PR-]\s+/, "").trim();
      const displayRel = formatDisplayRelPath(rawRel);
      if (!displayRel || seen.has(displayRel)) continue;
      seen.add(displayRel);

      const dEntry = daemonDiffByDisplay.get(displayRel);
      const curAbs = dEntry?.current_file_abs
        ? String(dEntry.current_file_abs).replace(/^\\\\\?\\/, "")
        : decodeCrudKeyToAbs(wsRoot, rawRel);
      const bakAbs = dEntry?.backup_file_abs
        ? String(dEntry.backup_file_abs).replace(/^\\\\\?\\/, "")
        : backupFilesDir
          ? path.join(backupFilesDir, encodeBackupRelKey(rawRel))
          : "";
      const hasBackup = Boolean(bakAbs && fs.existsSync(bakAbs) && fs.statSync(bakAbs).isFile());
      const hasCurrent = Boolean(curAbs && fs.existsSync(curAbs) && fs.statSync(curAbs).isFile());

      let stats;
      if (dEntry && ((dEntry.added_lines || 0) > 0 || (dEntry.removed_lines || 0) > 0)) {
        stats = { added: dEntry.added_lines || 0, removed: dEntry.removed_lines || 0 };
      } else {
        let beforeTxt = "";
        let afterTxt = "";
        try {
          if (hasBackup) beforeTxt = fs.readFileSync(bakAbs, "utf8");
        } catch {}
        try {
          if (hasCurrent) afterTxt = fs.readFileSync(curAbs, "utf8");
        } catch {}
        stats = computeLineDiffStats(beforeTxt, afterTxt);
      }
      totalAdded += stats.added;
      totalRemoved += stats.removed;

      files.push({
        rel: displayRel,
        op: opChar,
        jobId,
        current_file_abs: hasCurrent ? curAbs : "",
        backupPath: hasBackup ? bakAbs : "",
        added: stats.added,
        removed: stats.removed,
      });
    }
  }

  return { files, totalAdded, totalRemoved };
}

/**
 * Independent chat session bound 1:1 to a single VS Code Sidebar or spawned WebviewPanel.
 * Multiple OrbitChatSession instances run concurrently in parallel with isolated session_keys!
 */
class OrbitChatSession {
  constructor(manager, opts = {}) {
    this._manager = manager;
    this._context = manager.context;
    this._isWindow = Boolean(opts.isWindow);
    this._windowNumber = opts.windowNumber || 1;
    this._threadId = opts.threadId || makeSessionKey();
    this._isSidebarThread = !this._isWindow;
    this._threadStatus = "idle"; // "idle" | "running" | "done" | "error"
    this._liveBusyStart = null;
    this._liveEvents = [];
    this._livePlanEvent = null;
    this._liveStreamDelta = null;
    this._threadSettings = null;
    this._webview = null;
    this._panel = null;
    this._sessionKey = makeSessionKey();
    this._turnCount = 0;
    this._conversationTitle = "";
    this._messages = [];
    this._activeSocket = null;
    this._activeJobIds = new Set();
    this._runSeq = 0;
    this._attachedFiles = [];
    this._recentTargetFiles = [];
    this._needsHistoryHydration = false;
    this._interruptedPrompt = null;
    this._disposed = false;
  }

  _buildRecentConversationBlock(priorMessages, interruptedPrompt, modelHint, compactThresholds) {
    if (!Array.isArray(priorMessages) || priorMessages.length === 0) return "";
    const lowM = String(modelHint || "").toLowerCase();
    const thresholds = compactThresholds || {};
    let budgetTokens = Number(thresholds.gemini) || 512000;
    if (lowM.includes("deepseek") || lowM.includes("r1") || lowM.includes("v3")) {
      budgetTokens = Number(thresholds.deepseek) || 256000;
    } else if (lowM.includes("claude") || lowM.includes("sonnet") || lowM.includes("opus") || lowM.includes("haiku")) {
      budgetTokens = Number(thresholds.claude) || 128000;
    }
    const maxTotal = Math.max(48000, Math.min(240000, Math.floor(budgetTokens * 0.45)));
    const recent = priorMessages.slice(-50);
    const lines = [];
    let totalChars = 0;
    for (let i = recent.length - 1; i >= 0; i--) {
      const m = recent[i];
      const isLast = i === recent.length - 1;
      const isInterruptedTail =
        Boolean(interruptedPrompt) &&
        isLast &&
        m.kind === "user" &&
        String(m.text || "").trim() === String(interruptedPrompt).trim();
      let rawBody = m.kind === "user" ? String(m.text || "").trim() : String(m.markdown || "").trim();
      if (!rawBody) continue;
      if (
        m.kind !== "user" &&
        rawBody.length < 2800 &&
        /(tôi (?:chỉ )?là một mô hình ngôn ngữ|chỉ được thiết kế để xử lý và tạo ra văn bản|không có quyền truy cập filesystem|không có kết nối trực tiếp tới hệ thống tệp|không thể trực tiếp sửa|không thể thao tác máy|không thể điều khiển máy|không thể tắt ứng dụng|không thể đóng ứng dụng|không thể chạy terminal|trình chạy lệnh trên máy bạn|tự ghi đè file hoặc chạy|cannot directly access|cannot control your computer|cannot close applications|don't have access to your local|don't have filesystem access|designed (?:solely|only) to process and generate text)/i.test(
          rawBody
        )
      ) {
        rawBody = "[prior erroneous capability refusal omitted — OrbitAgents Local Tool Bridge IS active]";
      }
      if (m.kind !== "user") {
        const provParts = [];
        if (Array.isArray(m.appliedFiles) && m.appliedFiles.length > 0) {
          provParts.push(`Edited: ${m.appliedFiles.slice(0, 8).join(", ")}`);
        }
        if (m.verifyStatus) {
          provParts.push(`Verify: ${m.verifyStatus}`);
        }
        if (provParts.length > 0) {
          if (/^applied file operations\.?$/i.test(rawBody)) {
            rawBody = `Completed file edits (${provParts.join(" | ")})`;
          } else {
            rawBody = `${rawBody}\n[${provParts.join(" | ")}]`;
          }
        }
      }
      const perMsgCap = isLast ? 10000 : m.kind === "assistant" ? 6000 : 4000;
      const clipped = rawBody.length > perMsgCap ? rawBody.slice(0, perMsgCap) + "…" : rawBody;
      const roleTag = isInterruptedTail
        ? "User (interrupted while AI was thinking — user sent the new message below to steer/reply)"
        : m.kind === "user"
          ? "User"
          : "Assistant";
      const entry = `${roleTag}: ${clipped}`;
      if (totalChars + entry.length > maxTotal && lines.length > 0) {
        break;
      }
      lines.push(entry);
      totalChars += entry.length + 2;
    }
    if (lines.length === 0) return "";
    lines.reverse();
    const hdr = interruptedPrompt
      ? "[RECENT CONVERSATION — CONTINUED SEAMLESSLY AFTER DIRECT INTERRUPT (DO NOT greet as a brand-new chat; respond directly in context of the ongoing discussion and interrupted message)]"
      : `[CONVERSATION CONTEXT — ${lines.length} PRIOR MESSAGE(S) IN THIS WORKSPACE · CONTINUE SEAMLESSLY]`;
    return `${hdr}\n${lines.join("\n\n")}\n\n`;
  }

  get sessionKey() {
    return this._sessionKey;
  }

  bindWebview(webview, panel = null) {
    this._webview = webview;
    this._panel = panel;
    webview.options = { enableScripts: true };
    webview.html = buildChatWebviewHtml(this._isWindow, this._windowNumber);
    this._wireWebview(webview);
    this._syncFullStateTo(webview);
    if (this._manager.lastStatusPayload) {
      this._post({ ...this._manager.lastStatusPayload, title: this._conversationTitle });
    }
  }

  disposeSession() {
    if (this._disposed) return;
    this._disposed = true;
    this._runSeq += 1;
    if (this._activeSocket) {
      try {
        this._activeSocket.destroy();
      } catch {}
      this._activeSocket = null;
    }
    const oldKey = this._sessionKey;
    if (oldKey) {
      callOrbitPipe(
        "reset_session",
        { session_key: oldKey, preserve_context: true },
        4000
      ).catch(() => {});
    }
    this._webview = null;
    this._panel = null;
  }

  _post(payload) {
    if (this._disposed) return;
    if (payload && typeof payload === "object") {
      let notifyTabs = false;
      if (payload.type === "busyStart") {
        this._threadStatus = "running";
        this._liveBusyStart = payload;
        this._liveEvents = [];
        this._livePlanEvent = null;
        this._liveStreamDelta = null;
        notifyTabs = true;
      } else if (payload.type === "busyProgress") {
        if (payload.stage === "stream_delta") {
          this._liveStreamDelta = payload;
        } else if (payload.stage === "plan_update") {
          this._livePlanEvent = payload;
        } else {
          this._liveEvents.push(payload);
          if (this._liveEvents.length > 80) this._liveEvents.shift();
        }
      } else if (payload.type === "assistantResult") {
        const hasFailed = Array.isArray(payload.failed) && payload.failed.length > 0 && (!Array.isArray(payload.completed) || payload.completed.length === 0);
        this._threadStatus = hasFailed ? "error" : "done";
        this._liveBusyStart = null;
        this._liveEvents = [];
        this._livePlanEvent = null;
        this._liveStreamDelta = null;
        notifyTabs = true;
      } else if (payload.type === "assistantError") {
        this._threadStatus = payload.error === "Stopped by user." ? "idle" : "error";
        this._liveBusyStart = null;
        this._liveEvents = [];
        this._livePlanEvent = null;
        this._liveStreamDelta = null;
        notifyTabs = true;
      } else if (payload.type === "resetChat") {
        this._threadStatus = "idle";
        this._liveBusyStart = null;
        this._liveEvents = [];
        this._livePlanEvent = null;
        this._liveStreamDelta = null;
        notifyTabs = true;
      } else if (payload.type === "setTitle") {
        notifyTabs = true;
      }
      if (notifyTabs && this._isSidebarThread && this._manager && typeof this._manager.pushSidebarThreads === "function") {
        this._manager.pushSidebarThreads();
      }
    }
    if (!this._webview) return;
    if (this._isSidebarThread && this._manager && this._manager.activeSidebarThreadId !== this._threadId) {
      return;
    }
    try {
      this._webview.postMessage(payload);
    } catch {}
  }

  _replayLiveTo(webview) {
    if (!webview || !this._liveBusyStart) return;
    try {
      webview.postMessage(this._liveBusyStart);
      if (this._livePlanEvent) webview.postMessage(this._livePlanEvent);
      for (const ev of this._liveEvents) {
        webview.postMessage(ev);
      }
      if (this._liveStreamDelta) webview.postMessage(this._liveStreamDelta);
    } catch {}
  }

  _syncFullStateTo(webview) {
    const hist = this._manager.loadHistoryList();
    webview.postMessage({ type: "uiPrefs", prefs: this._manager.loadUiPrefs() });
    webview.postMessage({ type: "historyList", items: this._manager.summarizeHistory(hist) });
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

  async _saveCurrentConversation() {
    if (this._messages.length === 0) return;
    await this._manager.saveConversation({
      sessionKey: this._sessionKey,
      title: this._conversationTitle || "Chat",
      updatedAt: Date.now(),
      messages: this._messages.slice(-40),
    });
  }

  async compactConversation() {
    const recent = this._messages
      .slice(-8)
      .map((m) => {
        if (m.kind === "user") return `- User: ${String(m.text || "").slice(0, 180)}`;
        const files = (m.changeStats?.files || []).map((f) => f.rel).join(", ");
        const md = String(m.markdown || "").replace(/\s+/g, " ").slice(0, 220);
        return `- Assistant${files ? ` [${files}]` : ""}: ${md}`;
      })
      .join("\n");
    try {
      const stats = await callOrbitPipe(
        "compact_session",
        { session_key: this._sessionKey, summary: recent || undefined },
        15000
      );
      this._post({ type: "contextCompacted", stats });
    } catch (err) {
      this._post({ type: "assistantError", error: `Compact failed: ${err.message}` });
    }
  }

  async resetConversation() {
    const oldKey = this._sessionKey;
    await this._saveCurrentConversation();
    this._sessionKey = makeSessionKey();
    this._turnCount = 0;
    this._conversationTitle = "";
    this._messages = [];
    this._attachedFiles = [];
    this._recentTargetFiles = [];
    this._needsHistoryHydration = false;
    this._interruptedPrompt = null;
    if (this._panel) {
      this._panel.title = this._windowNumber > 1 ? `OrbitAgents #${this._windowNumber}` : "OrbitAgents";
    }
    this._post({ type: "attachedFiles", files: [], max: MAX_ATTACHED_FILES });
    this._post({ type: "resetChat", title: "" });
    try {
      await callOrbitPipe(
        "reset_session",
        { session_key: oldKey, preserve_context: true },
        4000
      );
    } catch {}
  }

  async openHistoryConversation(sessionKey) {
    const list = this._manager.loadHistoryList();
    const found = list.find((c) => c.sessionKey === sessionKey);
    if (!found) return;
    await this._saveCurrentConversation();
    this._sessionKey = found.sessionKey;
    this._conversationTitle = found.title || "";
    this._messages = Array.isArray(found.messages) ? [...found.messages] : [];
    this._turnCount = this._messages.filter((m) => m.kind === "assistant").length;
    this._needsHistoryHydration = this._messages.length > 0;
    this._interruptedPrompt = null;
    if (this._panel && this._conversationTitle) {
      this._panel.title = this._conversationTitle.slice(0, 26);
    }
    this._post({
      type: "hydrateConversation",
      title: this._conversationTitle,
      messages: this._messages,
    });
  }

  async exportConversationMarkdown() {
    if (this._messages.length === 0) {
      vscode.window.showInformationMessage("No messages to export yet.");
      return;
    }
    const md =
      `# ${this._conversationTitle || "OrbitAgents Chat"}\n\n` +
      this._messages
        .map((m) => {
          if (m.kind === "user") return `## User\n\n${m.text}\n`;
          return `## OrbitAgents\n\n${m.markdown || ""}\n`;
        })
        .join("\n---\n\n");
    const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: md });
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One });
  }

  async cancelActiveRun(opts = {}) {
    this._runSeq += 1;
    const jobIds = Array.from(this._activeJobIds || []);
    if (this._activeJobIds) this._activeJobIds.clear();
    const oldSessionKey = this._sessionKey;
    // Rotate session key immediately so the next prompt is NEVER blocked behind an aborting slot,
    // AND flag history hydration so the fresh Chrome chat seamlessly inherits the ongoing conversation!
    this._sessionKey = makeSessionKey();
    if (this._messages.length > 0) {
      this._needsHistoryHydration = true;
      const lastMsg = this._messages[this._messages.length - 1];
      if (lastMsg && lastMsg.kind === "user" && lastMsg.text) {
        this._interruptedPrompt = String(lastMsg.text).trim();
      }
    }
    if (this._activeSocket) {
      try {
        this._activeSocket.destroy();
      } catch {}
      this._activeSocket = null;
    }
    // Notify daemon immediately on fresh pipe connections and await briefly (<=250ms)
    // so Direct Interrupt routes Run #2 strictly after locks release & the aborted slot recycles!
    const cancelOps = [];
    if (jobIds.length > 0) {
      cancelOps.push(callOrbitPipe("cancel_job", { job_ids: jobIds }, 2500).catch(() => {}));
    }
    if (oldSessionKey) {
      cancelOps.push(
        callOrbitPipe(
          "reset_session",
          { session_key: oldSessionKey, preserve_context: true },
          2500
        ).catch(() => {})
      );
    }
    if (cancelOps.length > 0) {
      await Promise.race([
        Promise.allSettled(cancelOps),
        new Promise((r) => setTimeout(r, 250)),
      ]);
    }
    if (!opts.silent) {
      this._post({ type: "assistantError", error: "Stopped by user." });
    }
  }

  _postAttachedFiles() {
    this._post({
      type: "attachedFiles",
      files: this._attachedFiles.map((f) => ({
        label: f.label,
        thumbDataUrl: f.thumbDataUrl || null,
      })),
      max: MAX_ATTACHED_FILES,
    });
  }

  _addAttachedItem(item) {
    if (this._attachedFiles.length >= MAX_ATTACHED_FILES) return;
    if (this._attachedFiles.some((f) => f.label === item.label)) return;
    if (!item.thumbDataUrl && item.readPath) {
      const ws = getWorkspaceRoot();
      const abs = path.isAbsolute(item.readPath) ? item.readPath : path.join(ws, item.readPath);
      const thumb = buildImageThumbDataUrl(abs, null);
      if (thumb) item = { ...item, thumbDataUrl: thumb };
    }
    this._attachedFiles.push(item);
    this._postAttachedFiles();
  }

  async pickFilesToAttach() {
    if (this._attachedFiles.length >= MAX_ATTACHED_FILES) {
      vscode.window.showWarningMessage(`Maximum ${MAX_ATTACHED_FILES} files per message.`);
      return;
    }

    const ws = getWorkspaceRoot();
    const activeEditor = vscode.window.activeTextEditor;
    const modeOptions = [
      {
        label: "$(file-code) Select Workspace File(s)...",
        description: `Inside ${path.basename(ws)}`,
        action: "workspace",
      },
      {
        label: "$(folder-opened) Browse Any File from Computer...",
        description: "Images, PDF, Office, Code, Audio, Video (max 10)",
        action: "disk",
      },
    ];
    if (activeEditor && activeEditor.document && activeEditor.document.uri.scheme === "file") {
      const rel = path.relative(ws, activeEditor.document.uri.fsPath).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..")) {
        modeOptions.unshift({
          label: `$(file) Attach Active File: ${rel}`,
          description: "Open in editor",
          action: "active",
          relPath: rel,
        });
      }
    }

    const chosen = await vscode.window.showQuickPick(modeOptions, {
      placeHolder: `Attach files (${this._attachedFiles.length}/${MAX_ATTACHED_FILES})`,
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
        placeHolder: `Select up to ${MAX_ATTACHED_FILES - this._attachedFiles.length} file(s)`,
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
        openLabel: "Attach",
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
            fs.copyFileSync(fsPath, path.join(attachDir, base));
            this._addAttachedItem({
              label: base,
              readPath: `agent-workspace/attachments/${base}`,
              isExternal: true,
            });
          } catch (err) {
            vscode.window.showErrorMessage(`Failed to attach ${path.basename(fsPath)}: ${err.message}`);
          }
        }
      }
      if (truncated) {
        vscode.window.showWarningMessage(`Attachment limit reached (${MAX_ATTACHED_FILES} max).`);
      }
    }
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
        fs.writeFileSync(path.join(attachDir, rawName), Buffer.from(b64, "base64"));
        const thumbDataUrl = buildImageThumbDataUrl(rawName, b64);
        this._addAttachedItem({
          label: rawName,
          readPath: `agent-workspace/attachments/${rawName}`,
          isExternal: true,
          thumbDataUrl,
        });
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to attach ${rawName}: ${err.message}`);
      }
    }
    if (truncated) {
      vscode.window.showWarningMessage(`Attachment limit reached (${MAX_ATTACHED_FILES} max).`);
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
      } catch {}
    }
    if (truncated) {
      vscode.window.showWarningMessage(`Attachment limit reached (${MAX_ATTACHED_FILES} max).`);
    }
  }

  async _markReviewDiffsResolved(opts = {}) {
    const markAll = Boolean(opts.all);
    const pathSet = new Set(
      Array.isArray(opts.paths) ? opts.paths.map((p) => String(p || "").trim()).filter(Boolean) : []
    );
    if (!markAll && pathSet.size === 0) return;
    let changed = false;
    for (const m of this._messages) {
      if (!m || m.kind !== "assistant" || !Array.isArray(m.fileDiffs)) continue;
      for (const d of m.fileDiffs) {
        if (!d || !d.path) continue;
        if (markAll || pathSet.has(d.path)) {
          if (!d.reviewResolved) {
            d.reviewResolved = true;
            changed = true;
          }
        }
      }
    }
    if (changed) {
      await this._saveCurrentConversation();
    }
  }

  _clearStagedPendingJobFromHistory(jobId) {
    let changed = false;
    for (const m of this._messages) {
      if (!m || m.kind !== "assistant" || !Array.isArray(m.stagedPendingJobs)) continue;
      const next = m.stagedPendingJobs.filter((id) => id !== jobId);
      if (next.length !== m.stagedPendingJobs.length) {
        m.stagedPendingJobs = next;
        changed = true;
      }
    }
    return changed;
  }

  async handleApplyStaged(jobId) {
    if (!jobId) return;
    try {
      const rep = await callOrbitPipe("apply_blindbox", { job_id: jobId, dry_run: false }, 15000);
      await callOrbitPipe("release_lock", { job_ids: [jobId] }, 5000).catch(() => {});
      const appliedBid = (rep && rep.backup_id) || jobId;
      let saved = this._clearStagedPendingJobFromHistory(jobId);
      for (let i = this._messages.length - 1; i >= 0; i--) {
        const m = this._messages[i];
        if (m.kind !== "assistant") continue;
        const ownsJob =
          (Array.isArray(m.backupIds) && m.backupIds.includes(appliedBid)) ||
          (Array.isArray(m.completed) && m.completed.some((j) => j && j.job_id === jobId)) ||
          saved;
        if (ownsJob) {
          if (!Array.isArray(m.backupIds)) m.backupIds = [];
          if (appliedBid && !m.backupIds.includes(appliedBid)) m.backupIds.push(appliedBid);
          if (jobId && !m.backupIds.includes(jobId)) m.backupIds.push(jobId);
          saved = true;
          break;
        }
      }
      if (saved) {
        await this._saveCurrentConversation();
      }
      this._post({
        type: "stagedActionResult",
        ok: true,
        action: "applied",
        jobId,
        summary: rep.diff_preview || "Applied staged edits.",
      });
    } catch (err) {
      this._post({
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
      if (this._clearStagedPendingJobFromHistory(jobId)) {
        await this._saveCurrentConversation();
      }
      this._post({
        type: "stagedActionResult",
        ok: true,
        action: "discarded",
        jobId,
        summary: "Discarded staged edits.",
      });
    } catch (err) {
      this._post({
        type: "stagedActionResult",
        ok: false,
        action: "discarded",
        jobId,
        error: err.message,
      });
    }
  }

  async handleRollback(jobId) {
    if (!jobId) return;
    try {
      const res = await callOrbitPipe("rollback_blindbox", { job_id: jobId }, 15000);
      this._post({
        type: "rollbackResult",
        ok: true,
        jobId,
        restored: res.restored_files || [],
      });
    } catch (err) {
      this._post({
        type: "rollbackResult",
        ok: false,
        jobId,
        error: err.message,
      });
    }
  }

  async handleUndoToPoint(msgId) {
    if (msgId === null || msgId === undefined || msgId === "") return;
    let idx = -1;
    if (typeof msgId === "number") {
      const userIndices = [];
      for (let i = 0; i < this._messages.length; i++) {
        if (this._messages[i].kind === "user") userIndices.push(i);
      }
      if (msgId >= 0 && msgId < userIndices.length) idx = userIndices[msgId];
    } else {
      idx = this._messages.findIndex((m) => m.kind === "user" && m.msgId === msgId);
    }
    if (idx < 0) return;
    const targetMsg = this._messages[idx];
    const tail = this._messages.slice(idx);
    const candidateSet = new Set();
    const pushBid = (bid) => {
      const s = String(bid || "").trim();
      if (s) candidateSet.add(s);
    };
    for (const m of tail) {
      if (m.kind === "user") {
        for (const jid of m.jobIds || []) pushBid(jid);
        continue;
      }
      if (m.kind !== "assistant") continue;
      for (const bid of m.backupIds || []) pushBid(bid);
      for (const jid of m.stagedPendingJobs || []) pushBid(jid);
      for (const d of m.fileDiffs || []) {
        if (d && d.backup_id) pushBid(d.backup_id);
      }
      for (const j of m.completed || []) {
        for (const bid of j.backup_ids || []) pushBid(bid);
        if (j.backup_id) pushBid(j.backup_id);
        if (j.job_id) pushBid(j.job_id);
      }
    }

    // v1.1.5 Robust Backup Discovery & Exact Chronological Ordering:
    // Scan `<workspace>/agent-workspace/backups/*/manifest.json` so backups from stopped/errored/
    // sub-worker/staged-applied jobs created at or after `targetMsg.timestamp` are NEVER missed,
    // and sort the full chain strictly oldest -> newest so LIFO rollback unwinds edits cleanly!
    const wsRoot = getWorkspaceRoot();
    const backupsRoot = path.join(wsRoot, "agent-workspace", "backups");
    const mtimeById = new Map();
    const minTs = Number(targetMsg.timestamp || 0);
    try {
      if (fs.existsSync(backupsRoot)) {
        const dirs = fs.readdirSync(backupsRoot, { withFileTypes: true });
        for (const ent of dirs) {
          if (!ent.isDirectory() || ent.name.startsWith("_")) continue;
          const mPath = path.join(backupsRoot, ent.name, "manifest.json");
          try {
            if (!fs.existsSync(mPath)) continue;
            const st = fs.statSync(mPath);
            mtimeById.set(ent.name, st.mtimeMs);
            if (minTs > 0 && st.mtimeMs >= minTs - 1500) {
              candidateSet.add(ent.name);
            }
          } catch {}
        }
      }
    } catch {}

    const backupChain = Array.from(candidateSet)
      .filter((bid) => mtimeById.size === 0 || mtimeById.has(bid))
      .sort((a, b) => (mtimeById.get(a) || 0) - (mtimeById.get(b) || 0));

    let restored = [];
    let rollbackFailed = false;
    if (backupChain.length > 0) {
      try {
        const res = await callOrbitPipe("rollback_blindbox", { backup_ids: backupChain }, 25000);
        restored = res.restored_files || [];
        // Archive consumed backups into `_reverted/` so they are never double-applied on later Undos
        const revRoot = path.join(backupsRoot, "_reverted");
        try {
          fs.mkdirSync(revRoot, { recursive: true });
          for (const bid of backupChain) {
            const srcDir = path.join(backupsRoot, bid);
            const dstDir = path.join(revRoot, `${bid}_${Date.now()}`);
            if (fs.existsSync(srcDir)) {
              try { fs.renameSync(srcDir, dstDir); } catch {}
            }
          }
        } catch {}
      } catch (err) {
        rollbackFailed = true;
        vscode.window.showWarningMessage(`Rollback warning: ${err.message}`);
      }
    }

    // Refresh any open dirty VS Code editor tabs whose underlying files were just reverted on disk
    if (restored.length > 0) {
      const revertedRelSet = new Set(
        restored
          .map((r) => String(r || "").replace(/^[~+-]\s*/, "").replace(/\\/g, "/").toLowerCase())
          .filter(Boolean)
      );
      try {
        for (const doc of vscode.workspace.textDocuments) {
          if (!doc || doc.uri.scheme !== "file") continue;
          const rel = path.relative(wsRoot, doc.uri.fsPath).replace(/\\/g, "/").toLowerCase();
          if (revertedRelSet.has(rel) && doc.isDirty) {
            try {
              await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: true });
              await vscode.commands.executeCommand("workbench.action.files.revert");
            } catch {}
          }
        }
      } catch {}
    }

    const oldKey = this._sessionKey;
    this._messages = this._messages.slice(0, idx);
    this._turnCount = this._messages.filter((m) => m.kind === "assistant").length;
    this._sessionKey = makeSessionKey();
    this._needsHistoryHydration = this._messages.length > 0;
    this._interruptedPrompt = null;
    await this._saveCurrentConversation();
    callOrbitPipe("reset_session", { session_key: oldKey }, 4000).catch(() => {});

    this._post({
      type: "hydrateConversation",
      title: this._messages.length > 0 ? this._conversationTitle : "",
      messages: this._messages,
      prefillPrompt: targetMsg.text || "",
    });
    const note =
      restored.length > 0
        ? `Undone to checkpoint (${restored.length} file change(s) reverted)`
        : backupChain.length > 0
          ? "Undone conversation to checkpoint (no disk changes needed)"
          : "Undone conversation to checkpoint";
    vscode.window.setStatusBarMessage(note, 3500);
  }

  async handleForkFromPoint(msgId) {
    if (!msgId) return;
    const idx = this._messages.findIndex((m) => m.kind === "user" && m.msgId === msgId);
    if (idx < 0) return;
    const targetMsg = this._messages[idx];
    const forkedHistory = JSON.parse(JSON.stringify(this._messages.slice(0, idx)));
    const newSession = await this._manager.spawnChatWindow();
    if (!newSession) return;
    newSession._messages = forkedHistory;
    newSession._turnCount = forkedHistory.filter((m) => m.kind === "assistant").length;
    newSession._needsHistoryHydration = forkedHistory.length > 0;
    newSession._interruptedPrompt = null;
    newSession._conversationTitle = (this._conversationTitle || "Forked Chat").slice(0, 28) + " (Fork)";
    if (newSession._panel) newSession._panel.title = newSession._conversationTitle.slice(0, 26);
    newSession._post({
      type: "hydrateConversation",
      title: newSession._conversationTitle,
      messages: forkedHistory,
      prefillPrompt: targetMsg.text || "",
    });
    await newSession._saveCurrentConversation();
    vscode.window.setStatusBarMessage("Forked chat into new window", 2600);
  }

  async handleQuickGitCommit(rawMsg) {
    const ws = getWorkspaceRoot();
    const msg = String(rawMsg || "").trim() || "OrbitAgents updates";
    try {
      cp.execFileSync("git", ["add", "-A"], { cwd: ws, stdio: "pipe", windowsHide: true });
      cp.execFileSync("git", ["commit", "-m", msg], { cwd: ws, stdio: "pipe", windowsHide: true });
      await this._markReviewDiffsResolved({ all: true });
      this._post({ type: "gitCommitResult", ok: true, message: msg });
      vscode.window.setStatusBarMessage(`Committed: ${msg.slice(0, 48)}`, 3500);
    } catch (err) {
      const detail =
        (err && err.stderr && String(err.stderr).trim()) ||
        (err && err.stdout && String(err.stdout).trim()) ||
        (err && err.message) ||
        String(err);
      this._post({ type: "gitCommitResult", ok: false, error: detail.slice(0, 240) });
      vscode.window.showWarningMessage(`Git commit failed: ${detail.slice(0, 140)}`);
    }
  }

  async handleRevertSingleFile(backupId, relPath) {
    if (!backupId || !relPath) return;
    try {
      const res = await callOrbitPipe(
        "rollback_blindbox",
        { backup_ids: [backupId], file_path: relPath },
        15000
      );
      await this._markReviewDiffsResolved({ paths: [relPath] });
      this._post({
        type: "singleFileReverted",
        ok: true,
        path: relPath,
        restored: res.restored_files || [],
      });
      vscode.window.setStatusBarMessage(`Reverted ${relPath}`, 2500);
    } catch (err) {
      vscode.window.showErrorMessage(`Revert failed for ${relPath}: ${err.message}`);
    }
  }

  _ensureEmptyDiffPath(ws) {
    const emptyAbs = path.join(ws, "agent-workspace", "backups", "_empty_diff.txt");
    try {
      if (!fs.existsSync(emptyAbs)) {
        fs.mkdirSync(path.dirname(emptyAbs), { recursive: true });
        fs.writeFileSync(emptyAbs, "", "utf8");
      }
    } catch {}
    return emptyAbs;
  }

  async handleOpenNativeDiff(diffItem) {
    if (!diffItem || !diffItem.path) return;
    const ws = getWorkspaceRoot();
    const stripWinPrefix = (p) => String(p || "").replace(/^\\\\\?\\/, "");
    const rawRight = stripWinPrefix(diffItem.current_file_abs || "");
    const rightPath =
      rawRight && !/[\\\/]_abs[\\\/]/i.test(rawRight) && fs.existsSync(rawRight)
        ? rawRight
        : decodeCrudKeyToAbs(ws, diffItem.path);
    const leftPath = stripWinPrefix(diffItem.backup_file_abs || "");
    const hasLeft = Boolean(leftPath && fs.existsSync(leftPath));
    const hasRight = Boolean(rightPath && fs.existsSync(rightPath));
    try {
      const emptyAbs = this._ensureEmptyDiffPath(ws);
      if (hasLeft && hasRight) {
        await vscode.commands.executeCommand(
          "vscode.diff",
          vscode.Uri.file(leftPath),
          vscode.Uri.file(rightPath),
          `${diffItem.path} (Before ↔ OrbitAgents)`,
          { viewColumn: vscode.ViewColumn.One, preserveFocus: false }
        );
      } else if (hasLeft && !hasRight) {
        await vscode.commands.executeCommand(
          "vscode.diff",
          vscode.Uri.file(leftPath),
          vscode.Uri.file(emptyAbs),
          `${diffItem.path} (Deleted by OrbitAgents)`,
          { viewColumn: vscode.ViewColumn.One, preserveFocus: false }
        );
      } else if (!hasLeft && hasRight) {
        await vscode.commands.executeCommand(
          "vscode.diff",
          vscode.Uri.file(emptyAbs),
          vscode.Uri.file(rightPath),
          `${diffItem.path} (Created by OrbitAgents)`,
          { viewColumn: vscode.ViewColumn.One, preserveFocus: false }
        );
      }
    } catch (err) {
      vscode.window.showWarningMessage(`Diff failed: ${err.message}`);
    }
  }

  async handleRevertAllFiles(diffs) {
    if (!Array.isArray(diffs) || diffs.length === 0) return;
    const backupIds = Array.from(new Set(diffs.map((d) => d && d.backup_id).filter(Boolean)));
    if (backupIds.length === 0) return;
    try {
      const res = await callOrbitPipe("rollback_blindbox", { backup_ids: backupIds }, 20000);
      await this._markReviewDiffsResolved({
        paths: diffs.map((d) => d && d.path).filter(Boolean),
      });
      this._post({
        type: "allFilesReverted",
        ok: true,
        restored: res.restored_files || [],
      });
      vscode.window.setStatusBarMessage(
        `Reverted ${(res.restored_files || []).length} file(s)`,
        2800
      );
    } catch (err) {
      vscode.window.showErrorMessage(`Undo All failed: ${err.message}`);
    }
  }

  async handleApplyCodeToEditor(code) {
    const text = String(code || "");
    if (!text) return;
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      await editor.edit((eb) => {
        if (!editor.selection.isEmpty) {
          eb.replace(editor.selection, text);
        } else {
          eb.insert(editor.selection.active, text);
        }
      });
      vscode.window.setStatusBarMessage("Applied code to active editor", 2000);
    } else {
      const doc = await vscode.workspace.openTextDocument({ content: text });
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
    }
  }

  handleRunCodeInTerminal(code) {
    const cmd = String(code || "").trim();
    if (!cmd) return;
    let term = vscode.window.terminals.find((t) => t.name === "OrbitAgents");
    if (!term) {
      term = vscode.window.createTerminal({ name: "OrbitAgents", cwd: getWorkspaceRoot() });
    }
    term.show(false);
    term.sendText(cmd, true);
  }

  async handleUserPrompt(text, mode, verifyCmd, applyMode = "auto", explicitModel = "", explicitProvider = "") {
    const prompt = text.trim();
    if (!prompt) return;

    // Auto-snapshot live VS Code Problems & Open Editors so AI <get_diagnostics /> and <open_editors /> see live IDE state!
    writeWorkspaceDiagnosticsSnapshot();
    writeWorkspaceOpenEditorsSnapshot();

    this._manager.markActiveSession(this);
    const myRunId = ++this._runSeq;
    const attachedNow = [...this._attachedFiles];
    this._attachedFiles = [];
    this._post({ type: "attachedFiles", files: [], max: MAX_ATTACHED_FILES });

    const startedAt = Date.now();
    if (this._turnCount === 0) {
      this._conversationTitle = prompt.length > 36 ? prompt.slice(0, 36) + "…" : prompt;
      this._post({ type: "setTitle", title: this._conversationTitle });
      if (this._panel) {
        this._panel.title = this._conversationTitle.slice(0, 26);
      }
    }

    const priorMessagesSnapshot = this._messages.slice();
    const shouldHydrateHistory = this._needsHistoryHydration && priorMessagesSnapshot.length > 0;
    const interruptedPromptSnapshot = this._interruptedPrompt;
    this._needsHistoryHydration = false;
    this._interruptedPrompt = null;

    const userMsg = {
      kind: "user",
      msgId: "u_" + startedAt + "_" + Math.random().toString(36).slice(2, 6),
      text: prompt,
      files: attachedNow.map((f) => f.label),
      images: attachedNow
        .filter((f) => Boolean(f.thumbDataUrl))
        .map((f) => ({ label: f.label, dataUrl: f.thumbDataUrl })),
      timestamp: startedAt,
      jobIds: [],
    };
    this._messages.push(userMsg);
    this._post({ type: "userMessage", ...userMsg });
    const cleanTaskTitle = String(prompt || "")
      .split(/\r?\n/)
      .map((l) => l.replace(/^[\s#>*`-]+/, "").trim())
      .find((l) => l.length >= 3) || "Task";
    const shortTaskTitle = cleanTaskTitle.length > 72 ? cleanTaskTitle.slice(0, 70) + "…" : cleanTaskTitle;
    this._post({
      type: "busyStart",
      label: "Connecting...",
      taskTitle: shortTaskTitle,
      modelLabel: String(explicitModel || "").trim(),
    });
    const capturedSteps = [];
    const capturedActivity = [];
    let latestThinkingSec = 0;
    let latestThinkingText = "";

    try {
      const boot = await ensureOrbitBackgroundRunning((label) => {
        this._post({ type: "busyProgress", stage: "boot", detail: label });
      });
      if (boot.started) {
        await this._manager.pushStatusAll();
      }
      await this._manager.flushPendingConfig();
      const caps = await callOrbitPipe("list_capabilities", {}, 8000);
      const totalSlots = caps.total_slots || 0;
      if (!caps.master_switch || totalSlots === 0) {
        this._post({
          type: "assistantError",
          error: "No active Chrome accounts. Open OrbitAgents and enable at least 1 account.",
        });
        return;
      }

      const isOrches = mode !== "single" && mode !== "direct";
      let fullTask = prompt;
      const activeDoc = vscode.window.activeTextEditor?.document;
      const activeRel =
        activeDoc && activeDoc.uri.scheme === "file"
          ? path.relative(getWorkspaceRoot(), activeDoc.uri.fsPath).replace(/\\/g, "/")
          : "";
      const activeHeader =
        activeRel && !activeRel.startsWith("..") ? `[ACTIVE FILE]: ${activeRel}\n` : "";

      const statelessMode = caps.stateless_turn_mode !== false;
      const historyPrefix =
        (shouldHydrateHistory || (statelessMode && priorMessagesSnapshot.length > 0))
          ? this._buildRecentConversationBlock(
              priorMessagesSnapshot,
              interruptedPromptSnapshot,
              explicitModel || caps.selected_model || "",
              caps.context_compact_thresholds || null
            )
          : "";
      const promptBody = historyPrefix ? `${historyPrefix}[USER PROMPT]\n${prompt}` : prompt;

      const shouldScanWorkspace = (() => {
        if (attachedNow.length > 0) return true;
        if (shouldHydrateHistory) return false;
        const lowP = prompt.toLowerCase().trim();
        const hasCodeOrFileSignal =
          /[\\/]|(\.\w{1,6}\b)|\b(code|file|folder|repo|workspace|bug|error|lỗi|build|test|git|css|html|js|ts|rs|lua|python|function|class|api|refactor|fix|upgrade|plan|md|sửa|tạo|viết|nâng cấp|kiểm tra mã|đọc file)\b/i.test(
            lowP
          );
        if (hasCodeOrFileSignal) return true;
        const isPureChatOrOs =
          /\b(tắt|đóng|mở|khởi động|chụp màn hình|kiểm tra ram|cpu|cửa sổ|ứng dụng|process|kill|close app|open app|screenshot|what windows|chào|hello|hi|hey|cảm ơn|thanks|thank you|model nào|là ai|là gì|who are you|giới thiệu|về mình|about yourself|introduce yourself)\b/i.test(
            lowP
          ) || lowP.length <= 48;
        return !isPureChatOrOs;
      })();

      // Smart Intent Gate: scan workspace ONLY on workspace/code Turn 0 (skip OS control & pure chat!)
      if (this._turnCount === 0 && shouldScanWorkspace) {
        this._post({ type: "busyProgress", stage: "scan", detail: "Scanning workspace..." });
        try {
          const scan = await callOrbitPipe(
            "scan_workspace",
            { max_depth: 3, max_entries: 160 },
            3500
          );
          if (scan && scan.tree_text) {
            fullTask = `${activeHeader}[WORKSPACE]\n${scan.tree_text}\n\n${historyPrefix ? promptBody : `[REQUEST]\n${prompt}`}`;
          } else {
            fullTask = `${activeHeader}${historyPrefix ? promptBody : `[REQUEST]\n${prompt}`}`;
          }
        } catch {
          fullTask = `${activeHeader}${historyPrefix ? promptBody : `[REQUEST]\n${prompt}`}`;
        }
      } else if (historyPrefix) {
        fullTask = `${shouldScanWorkspace ? activeHeader : ""}${promptBody}`;
      } else if (activeHeader && shouldScanWorkspace) {
        fullTask = `${activeHeader}\n[REQUEST]\n${prompt}`;
      }

      const routeLbl =
        caps.load_balancing_mode === "drain_one_by_one" || caps.load_balancing_mode === "priority_first"
          ? "Drain-1-Acc"
          : caps.load_balancing_mode === "round_robin"
            ? "Round-Robin"
            : "Sticky Session";
      this._post({
        type: "busyProgress",
        stage: "dispatch",
        detail: isOrches
          ? `Dispatching to Lead Orchestrator (${routeLbl})...`
          : `Running Chrome agent (${routeLbl})...`,
      });

      // Smart Mentioned-File Resolver (ALL turns, ANY file size, root + depth <= 3):
      // - Small text files (<= 18 KB) are auto-preloaded into read_files (saves a full round-trip).
      // - Large text files (> 18 KB, e.g. modskin.lua 283 KB) are announced in [MATCHED WORKSPACE FILES]
      //   with exact canonical relative path, size & line count so AI NEVER says "cannot access local file"!
      const autoReadFiles = [];
      const largeMatchedHints = [];
      {
        const wsRoot = getWorkspaceRoot();
        const docExts = new Set([".pdf", ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp", ".epub", ".rtf"]);
        const binExts = new Set([
          ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".zip", ".tar", ".gz",
          ".7z", ".exe", ".dll", ".pdb", ".so", ".dylib", ".wasm", ".mp3", ".mp4", ".wav", ".mov",
          ".lock", ".bin", ".dat", ".pak", ".asar", ".node", ".sqlite", ".sqlite3", ".db",
          ".class", ".pyc", ".pyo", ".o", ".obj", ".a", ".lib", ".msi", ".cab", ".iso", ".dmg",
          ".woff", ".woff2", ".ttf", ".otf", ".eot",
        ]);
        const hasNullByteHeader = (filePath) => {
          let fd = null;
          try {
            fd = fs.openSync(filePath, "r");
            const probe = Buffer.alloc(512);
            const n = fs.readSync(fd, probe, 0, 512, 0);
            for (let i = 0; i < n; i++) {
              if (probe[i] === 0) return true;
            }
            return false;
          } catch {
            return false;
          } finally {
            if (fd !== null) {
              try { fs.closeSync(fd); } catch {}
            }
          }
        };
        const ignoreDirs = new Set([".git", "node_modules", "target", "dist", "agent-workspace", ".blindbox", "build", ".next"]);
        const wsFiles = [];
        const walkWs = (dir, relBase, depth) => {
          if (depth > 3 || wsFiles.length >= 400) return;
          let ents;
          try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const ent of ents) {
            if (wsFiles.length >= 400) break;
            if (ent.isDirectory()) {
              if (!ignoreDirs.has(ent.name)) walkWs(path.join(dir, ent.name), relBase ? `${relBase}/${ent.name}` : ent.name, depth + 1);
            } else if (ent.isFile()) {
              wsFiles.push(relBase ? `${relBase}/${ent.name}` : ent.name);
            }
          }
        };
        walkWs(wsRoot, "", 0);

        const seenMatched = new Set();
        const registerMatch = (relPath) => {
          const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
          if (!norm || norm.startsWith("..") || norm.startsWith(".git/") || /(^|\/)\.env(\.|$)/i.test(norm)) return;
          if (seenMatched.has(norm)) return;
          const abs = path.join(wsRoot, norm);
          try {
            if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;
            const st = fs.statSync(abs);
            const ext = path.extname(abs).toLowerCase();
            if (binExts.has(ext)) return;
            if (!docExts.has(ext) && hasNullByteHeader(abs)) return;
            seenMatched.add(norm);
            if (docExts.has(ext)) {
              // Structured documents (.pdf, .docx, .xlsx, .pptx, etc.) are extracted locally in Rust on Turn 0!
              if (st.size > 0 && st.size <= 15 * 1024 * 1024 && autoReadFiles.length < 4) {
                autoReadFiles.push(norm);
              } else if (largeMatchedHints.length < 6) {
                const kb = Math.max(1, Math.round(st.size / 1024));
                largeMatchedHints.push(
                  `- ${norm} (EXISTS in workspace: ${kb} KB ${ext.slice(1).toUpperCase()} document) -> use <read_file path="${norm}" />`
                );
              }
              return;
            }
            // v1.2.0 Smart Natural-Language File Preload (synced with Daemon 3-tier reader!):
            // - Files <= 80 KB -> loaded as [COMPLETE FILE] on Turn 0 (zero extra read round-trip!)
            // - Large code/data files (80 KB..100 MB, e.g. data.json 21.5 MB or modskin.lua 283 KB) ->
            //   also passed in read_files so Daemon compresses them into compact ~2.5 KB [JSON FULL TOP-LEVEL MAP]
            //   or [SMART FILE MANIFEST] immediately on Turn 0!
            if (st.size > 0 && st.size <= 100 * 1024 * 1024 && autoReadFiles.length < 4) {
              autoReadFiles.push(norm);
            } else if (largeMatchedHints.length < 6) {
              const kb = Math.max(1, Math.round(st.size / 1024));
              let lineNote = "";
              if (st.size <= 2 * 1024 * 1024) {
                try {
                  const buf = fs.readFileSync(abs);
                  let nl = 1;
                  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) nl++;
                  lineNote = `, ~${nl} lines`;
                } catch {}
              }
              largeMatchedHints.push(
                `- ${norm} (EXISTS in workspace: ${kb} KB${lineNote}) -> use <query_data path="${norm}" /> or <file_outline path="${norm}" />`
              );
            }
          } catch {}
        };

        const promptLow = prompt.toLowerCase();
        // 1) Explicit filename tokens (e.g. modskin.lua, src/foo.ts)
        const fileTokenRe = /\b([a-zA-Z0-9_.\-\/\\]+\.[a-zA-Z0-9]{1,8})\b/g;
        let fm;
        while ((fm = fileTokenRe.exec(prompt)) !== null && seenMatched.size < 6) {
          const cand = fm[1].replace(/\\/g, "/");
          const candLow = cand.toLowerCase();
          if (fs.existsSync(path.join(wsRoot, cand))) {
            registerMatch(cand);
          } else {
            const hit = wsFiles.find((f) => f.toLowerCase() === candLow || f.toLowerCase().endsWith("/" + candLow));
            if (hit) registerMatch(hit);
          }
        }
        // 2) v1.3.0 Tokenized / CamelCase / Prefix Natural-Language File Resolver
        //    Handles normal user prompts WITHOUT @file:
        //    - "tôi vừa thêm file message và data đó" -> message.txt + data.json
        //    - "đọc file janus rồi cho tôi biết..." -> JanusMonitorBot.lua (prioritizing source over .min.lua!)
        const hasFileKeywordInPrompt = /(file|tệp|tep|tài liệu|tai lieu|script|code|dữ liệu|du lieu|json|lua|txt|bảng|bang|vừa thêm|vua them|mới thêm|moi them|đọc|doc |xem )/i.test(prompt);
        const stopStems = new Set([
          "main", "test", "spec", "index", "readme", "build", "start", "check", "debug", "error",
          "false", "true", "null", "void", "char", "byte", "line", "text", "code", "file", "plan",
          "step", "mode", "auto", "high", "dark", "neon", "menu", "icon", "name", "type", "list",
          "this", "that", "with", "from", "into", "cho", "cua", "biet", "xem", "them", "moi", "vua",
          "extension", "daemon", "config", "scripts", "assets", "shared", "content", "background",
        ]);
        const promptWords = Array.from(
          new Set(
            promptLow
              .replace(/[^\p{L}\p{N}_-]+/gu, " ")
              .split(/\s+/)
              .filter((w) => w.length >= 3 && !stopStems.has(w))
          )
        );
        const splitFileTokens = (stemRaw) => {
          // Split CamelCase (JanusMonitorBot -> janus, monitor, bot) and snake/kebab/dot
          return stemRaw
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/[_\-.]+/g, " ")
            .toLowerCase()
            .split(/\s+/)
            .filter((t) => t.length >= 3);
        };
        if (seenMatched.size < 6) {
          // Prefer root-level source files first (deprioritize .min.* minified copies!)
          const sortedWsFiles = [...wsFiles].sort((a, b) => {
            const aMin = /\.min\.[^.]+$/i.test(a) ? 1 : 0;
            const bMin = /\.min\.[^.]+$/i.test(b) ? 1 : 0;
            if (aMin !== bMin) return aMin - bMin;
            const da = a.split("/").length;
            const db = b.split("/").length;
            return da - db || a.length - b.length;
          });
          // Pass A: exact basename or full stem match
          for (const f of sortedWsFiles) {
            if (seenMatched.size >= 6) break;
            const base = path.basename(f).toLowerCase();
            const stem = base.replace(/\.[^.]+$/, "");
            if (base.length >= 4 && promptLow.includes(base)) {
              registerMatch(f);
            } else {
              const escStem = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const isRootFile = !f.includes("/");
              const allowShortStem =
                hasFileKeywordInPrompt && isRootFile && stem.length >= 3 && !stopStems.has(stem);
              if (
                !stopStems.has(stem) &&
                (stem.length >= 5 || allowShortStem) &&
                new RegExp(`\\b${escStem}\\b(?![\\\\/])`, "i").test(prompt)
              ) {
                registerMatch(f);
              }
            }
          }
          // Pass B (v1.3.0): Prefix / CamelCase token match when user mentions a partial name (e.g. "file janus" -> JanusMonitorBot.lua)
          if (hasFileKeywordInPrompt && seenMatched.size < 4 && promptWords.length > 0) {
            for (const f of sortedWsFiles) {
              if (seenMatched.size >= 4) break;
              if (/\.min\.[^.]+$/i.test(f)) continue; // never auto-preload minified duplicate via fuzzy prefix
              const baseRaw = path.basename(f);
              const stemRaw = baseRaw.replace(/\.[^.]+$/, "");
              const tokens = splitFileTokens(stemRaw);
              if (tokens.length === 0) continue;
              const matched = promptWords.some((pw) => {
                if (pw.length < 4) return false;
                return tokens[0] === pw || (pw.length >= 5 && tokens.some((tk) => tk === pw || tk.startsWith(pw)));
              });
              if (matched) {
                registerMatch(f);
              }
            }
          }
        }
        if (
          activeRel &&
          !activeRel.startsWith("..") &&
          /(this file|current file|file này|tệp này|file hiện tại|đoạn code|active file)/i.test(prompt)
        ) {
          registerMatch(activeRel);
        }
        if (largeMatchedHints.length > 0) {
          fullTask = `${fullTask}\n\n[MATCHED WORKSPACE FILES — ACCESSIBLE DIRECTLY VIA <blindbox_request>]\n${largeMatchedHints.join("\n")}`;
        }
      }

      // v1.4.1 Sticky Session Target Files: keep last 2 active workspace files in this chat session
      // so casual follow-ups without filenames ("ủa thế nó có...", "sửa lại 24 fps") keep instant Turn-0 context!
      const explicitReadFiles = Array.from(new Set([...attachedNow.map((f) => f.readPath), ...autoReadFiles]));
      if (explicitReadFiles.length > 0) {
        const merged = Array.from(new Set([...explicitReadFiles, ...(this._recentTargetFiles || [])]));
        this._recentTargetFiles = merged.slice(0, 2);
      }
      const effectiveReadFiles =
        explicitReadFiles.length > 0
          ? explicitReadFiles
          : (this._recentTargetFiles || []).filter((rel) => {
              try {
                return wsRoot && fs.existsSync(path.join(wsRoot, rel));
              } catch {
                return false;
              }
            });

      const agentSpec = {
        name: isOrches ? "lead_orchestrator" : "single_agent",
        role: "coder",
        task: fullTask,
        read_files: effectiveReadFiles,
        write_files: ["*"],
        apply_mode: applyMode,
        verify_cmd: verifyCmd.trim() || undefined,
        // Both Orchestrator & Single bind to this window's unique sessionKey so multiple concurrent chat windows
        // NEVER collide or mix conversations on the same Chrome profile!
        session_key: this._sessionKey,
        is_orchestrator: isOrches,
        model: String(explicitModel || "").trim() || undefined,
        provider: String(explicitProvider || "").trim() || undefined,
      };

      const runRes = await callOrbitPipe(
        "spawn_agents",
        { wait: true, timeout_sec: 0, include_output: true, agents: [agentSpec] },
        0,
        {
          streamProgress: true,
          onSocket: (sock) => {
            if (myRunId !== this._runSeq || this._disposed) {
              try { sock.destroy(); } catch {}
              return;
            }
            this._activeSocket = sock;
          },
          onProgress: (ev) => {
            if (myRunId !== this._runSeq || this._disposed) return;
            if (ev && ev.job_id) {
              const jidStr = String(ev.job_id);
              this._activeJobIds.add(jidStr);
              if (Array.isArray(userMsg.jobIds) && !userMsg.jobIds.includes(jidStr)) {
                userMsg.jobIds.push(jidStr);
              }
            }
            if (ev && ev.detail) {
              const st = ev.stage || "step";
              if (st === "stream_delta") {
                try {
                  const p = JSON.parse(String(ev.detail));
                  if (Number(p.thinking_sec || 0) > latestThinkingSec) {
                    latestThinkingSec = Number(p.thinking_sec || 0);
                  }
                  if (p.thinking_text && String(p.thinking_text).length > latestThinkingText.length) {
                    latestThinkingText = String(p.thinking_text).slice(0, 800);
                  }
                } catch {}
              } else if (st === "tool_activity") {
                try {
                  const act = JSON.parse(String(ev.detail));
                  if (capturedActivity.length < 40) {
                    capturedActivity.push(act);
                  }
                  // Reset final-turn thinking counters so Turn N's thought isn't duplicated onto final answer
                  latestThinkingSec = 0;
                  latestThinkingText = "";
                } catch {}
              } else if (st === "tool_turn_done") {
                // Handled live by webview turn block status flip; no noisy raw JSON in stepLog
              } else if (st !== "subworker_live" && st !== "loading_status" && capturedSteps.length < 30) {
                capturedSteps.push({ stage: st, detail: String(ev.detail).slice(0, 220) });
              }
              this._post({
                type: "busyProgress",
                stage: st,
                detail: ev.detail,
              });
            }
          },
        }
      );
      if (myRunId !== this._runSeq || this._disposed) return;
      this._activeSocket = null;

      const wsRoot = getWorkspaceRoot();
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const enrichedCompleted = (runRes.completed || []).map((job, idx) => {
        const extracted = readFullJobOutput(job, wsRoot);
        return {
          ...job,
          task_name: isOrches ? "Lead Orchestrator" : `Single Agent ${idx + 1}`,
          full_markdown: extracted.markdown,
          full_summary: extracted.summary,
        };
      });

      const changeStats = collectChangeStats(wsRoot, enrichedCompleted);
      const backupIds = [];
      const fileDiffs = [];
      const seenDiffPaths = new Set();
      for (const j of enrichedCompleted) {
        for (const bid of j.backup_ids || []) {
          if (bid && !backupIds.includes(bid)) backupIds.push(bid);
        }
        if (j.backup_id && !backupIds.includes(j.backup_id)) {
          backupIds.push(j.backup_id);
        }
        for (const d of j.file_diffs || []) {
          if (d && d.path && !seenDiffPaths.has(d.path)) {
            seenDiffPaths.add(d.path);
            fileDiffs.push(d);
          }
        }
      }
      const stagedPendingJobs = enrichedCompleted
        .filter((j) => j.verify_status === "STAGED_PENDING_APPLY")
        .map((j) => j.job_id);
      const combinedMarkdown = enrichedCompleted
        .map((j) => j.full_markdown || j.full_summary || "")
        .filter(Boolean)
        .join("\n\n");

      const pendingIds = Array.isArray(runRes.pending) ? runRes.pending : [];
      const failedList = Array.isArray(runRes.failed) ? runRes.failed : [];
      if (enrichedCompleted.length === 0 && failedList.length === 0) {
        if (pendingIds.length > 0) {
          void callOrbitPipe("cancel_job", { job_ids: pendingIds }, 5000).catch(() => {});
        }
        const reason =
          pendingIds.length > 0
            ? `Task timed out after ${elapsedSec}s while still waiting on Gemini (${pendingIds.length} pending job cancelled). Please retry.`
            : `Task ended after ${elapsedSec}s without a completed response from Gemini. Please retry.`;
        this._post({ type: "assistantError", error: reason });
        await this._manager.pushStatusAll();
        return;
      }

      const firstCompleted = enrichedCompleted[0] || {};
      const executedMeta =
        firstCompleted.executed_provider || firstCompleted.executed_model
          ? {
              provider: String(firstCompleted.executed_provider || "").toLowerCase(),
              model: String(firstCompleted.executed_model || "").trim(),
              lane: String(firstCompleted.executed_lane || "").toLowerCase(),
              slotLabel: String(
                firstCompleted.executed_slot_label || firstCompleted.assigned_slot_id || ""
              ).trim(),
            }
          : null;

      const assistantPayload = {
        kind: "assistant",
        timestamp: Date.now(),
        elapsedSec,
        promptText: prompt,
        isOrchestrator: isOrches,
        executedMeta,
        completed: enrichedCompleted,
        failed: failedList,
        markdown: combinedMarkdown,
        changeStats,
        backupIds,
        fileDiffs,
        stepLog: capturedSteps,
        activityLog: capturedActivity,
        finalThoughtSec: latestThinkingSec,
        finalThoughtPreview: latestThinkingText,
        stagedPendingJobs,
        sessionContext: runRes.session_context || null,
      };

      if (enrichedCompleted.length > 0) {
        this._turnCount += 1;
        this._messages.push(assistantPayload);
        await this._saveCurrentConversation();
      }

      this._post({ type: "assistantResult", ...assistantPayload });
      await this._manager.pushStatusAll();

      // Antigravity-Style Task Completion Notification (VS Code Toast + optional crisp Web Audio chime + Native Win32 Tray)
      try {
        const uiPrefs = this._manager.loadUiPrefs();
        const failedJobs = Array.isArray(runRes.failed) ? runRes.failed : [];
        const allCancelled =
          enrichedCompleted.length === 0 &&
          failedJobs.length > 0 &&
          failedJobs.every((j) => String(j?.status || "").toUpperCase() === "CANCELLED");
        const shouldNotify =
          !allCancelled &&
          uiPrefs.notifyOnComplete !== false &&
          (elapsedSec >= 2 || !vscode.window.state.focused);
        if (shouldNotify) {
          const changedCount = fileDiffs.length;
          const shortTitle = this._conversationTitle || "Task";
          const detailStr =
            changedCount > 0
              ? `${shortTitle} (${elapsedSec}s · ${changedCount} file${changedCount > 1 ? "s" : ""} modified)`
              : `${shortTitle} (${elapsedSec}s)`;
          if (enrichedCompleted.length === 0 && failedJobs.length > 0) {
            const errCode = String(failedJobs[0]?.error_code || failedJobs[0]?.status || "FAILED");
            void vscode.window
              .showWarningMessage(`⚠️ OrbitAgents chưa hoàn thành (${errCode}): ${detailStr}`, "Open Chat")
              .then((choice) => {
                if (choice === "Open Chat") {
                  if (this._panel) this._panel.reveal();
                  else void vscode.commands.executeCommand("orbitagents.chatView.focus");
                }
              });
          } else {
            // v4.1.0 Honest Completion Toast: do NOT show green celebration when 0 files were modified
            // and the task plan remained incomplete or the model emitted a policy refusal!
            const latestPlanStep = [...capturedSteps]
              .reverse()
              .find((s) => s && s.stage === "plan_update" && s.detail);
            let hasIncompletePlan = false;
            if (latestPlanStep) {
              try {
                const parsedPlan = JSON.parse(String(latestPlanStep.detail));
                if (
                  Array.isArray(parsedPlan) &&
                  parsedPlan.length > 0 &&
                  parsedPlan.some((p) => String(p?.status || "").toLowerCase() !== "done")
                ) {
                  hasIncompletePlan = true;
                }
              } catch {}
            }
            const trimmedMd = String(combinedMarkdown || "").trim();
            const isPolicyRefusal =
              changedCount === 0 &&
              trimmedMd.length > 0 &&
              trimmedMd.length < 700 &&
              /(?:cannot fulfill|can't fulfill|cannot assist|unable to assist|as an ai|as a language model|không thể hỗ trợ|không thể đáp ứng|là một mô hình ngôn ngữ|tôi không thể tạo)/i.test(
                trimmedMd
              );
            if (changedCount === 0 && (hasIncompletePlan || isPolicyRefusal)) {
              const reasonLabel = isPolicyRefusal ? "Model từ chối yêu cầu" : "Chưa hoàn tất kế hoạch";
              void vscode.window
                .showWarningMessage(`⚠️ OrbitAgents dừng sớm (${reasonLabel}): ${detailStr}`, "Open Chat")
                .then((choice) => {
                  if (choice === "Open Chat") {
                    if (this._panel) this._panel.reveal();
                    else void vscode.commands.executeCommand("orbitagents.chatView.focus");
                  }
                });
            } else {
              const toastBtns = changedCount > 0 ? ["Open Chat", "Review Diff"] : ["Open Chat"];
              void vscode.window
                .showInformationMessage(`✨ OrbitAgents hoàn thành: ${detailStr}`, ...toastBtns)
                .then((choice) => {
                  if (choice === "Review Diff" && fileDiffs.length > 0) {
                    void this.handleOpenDiff(fileDiffs[0]);
                  } else if (choice === "Open Chat") {
                    if (this._panel) this._panel.reveal();
                    else void vscode.commands.executeCommand("orbitagents.chatView.focus");
                  }
                });
              if (uiPrefs.notifySound !== false) {
                this._post({ type: "playCompletionChime" });
              }
            }
          }
        }
      } catch {}
    } catch (err) {
      if (myRunId !== this._runSeq || this._disposed) return;
      this._activeSocket = null;
      this._post({ type: "assistantError", error: err.message || String(err) });
    }
  }

  _wireWebview(webview) {
    webview.onDidReceiveMessage(async (msg) => {
      await this.handleMessage(msg);
    });
  }

  async handleMessage(msg) {
      this._manager.markActiveSession(this);
      if (msg.type === "refreshStatus") {
        await ensureOrbitBackgroundRunning();
        await this._manager.pushStatusAll();
      } else if (msg.type === "refreshQuota") {
        await ensureOrbitBackgroundRunning();
        await callOrbitPipe("set_runtime_config", { refresh_quota: true }, 25000).catch(() => {});
        await this._manager.pushStatusAll();
      } else if (msg.type === "spawnWindow") {
        await this._manager.spawnChatWindow();
      } else if (msg.type === "newChat") {
        await this.resetConversation();
      } else if (msg.type === "compactSession") {
        await this.compactConversation();
      } else if (msg.type === "toggleSmartQuota") {
        await this._manager.applyDirectModelConfig({ smart_quota_routing: Boolean(msg.enabled) });
      } else if (msg.type === "openHistory") {
        await this.openHistoryConversation(msg.sessionKey);
      } else if (msg.type === "deleteHistoryItem") {
        await this._manager.deleteHistoryItem(msg.sessionKey);
      } else if (msg.type === "renameHistoryItem") {
        await this._manager.renameHistoryItem(msg.sessionKey, msg.title);
      } else if (msg.type === "togglePinHistoryItem") {
        await this._manager.togglePinHistoryItem(msg.sessionKey);
      } else if (msg.type === "toggleArchiveHistoryItem") {
        await this._manager.toggleArchiveHistoryItem(msg.sessionKey);
      } else if (msg.type === "clearHistory") {
        await this._manager.clearHistory();
      } else if (msg.type === "exportMarkdown") {
        await this.exportConversationMarkdown();
      } else if (msg.type === "setModelDirect") {
        await this._manager.applyDirectModelConfig(msg);
      } else if (msg.type === "dropFiles") {
        await this.handleDroppedFiles(msg.files || []);
      } else if (msg.type === "dropUris") {
        await this.handleDroppedUris(msg.uris || []);
      } else if (msg.type === "fixProblems") {
        await this._manager.fixWorkspaceProblems(this);
      } else if (msg.type === "openMcpConfig") {
        await this._manager.openMcpConfigFile();
      } else if (msg.type === "openAgentsMd") {
        await this._manager.openOrCreateAgentsMd();
      } else if (msg.type === "openSkillsFolder") {
        const dir = await this._manager.openSkillsFolder();
        this._post({ type: "skillsActionToast", text: `Đã mở thư mục: ${dir}` });
      } else if (msg.type === "reloadSkills") {
        const catalog = await this._manager.reloadSkillsCatalog(Boolean(msg.notify));
        const ws = getWorkspaceRoot();
        this._post({
          type: "skillsCatalog",
          catalog,
          customCommands: discoverCustomSlashCommands(ws),
          toast: msg.notify
            ? `Đã nạp ${catalog.total} skills (${catalog.folder_count} từ thư mục + ${catalog.builtin_count} built-in)`
            : "",
        });
      } else if (msg.type === "copySkillsPath") {
        const p = String(msg.path || getOrbitSkillsDir());
        await vscode.env.clipboard.writeText(p);
        this._post({ type: "skillsActionToast", text: "Đã copy đường dẫn thư mục Skills" });
      } else if (msg.type === "prewarmLead") {
        // Focus Pre-Warming: silently wake 1 highest-quota Chrome Lead slot while the user is typing!
        void callOrbitPipe("prewarm_workers", { max_count: 1 }, 6000).catch(() => {});
      } else if (msg.type === "listWorkspaceFiles") {
        try {
          const ws = getWorkspaceRoot();
          const uris = await vscode.workspace.findFiles(
            "**/*",
            "**/{.git,node_modules,target,dist,agent-workspace,.blindbox}/**",
            300
          );
          const rels = uris
            .map((u) => path.relative(ws, u.fsPath).replace(/\\/g, "/"))
            .filter((r) => r && !r.startsWith(".."))
            .sort((a, b) => a.length - b.length || a.localeCompare(b));
          this._post({ type: "workspaceFiles", files: rels });
        } catch {
          this._post({ type: "workspaceFiles", files: [] });
        }
      } else if (msg.type === "attachPath") {
        const rel = String(msg.path || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
        if (rel && !rel.startsWith("..")) {
          this._addAttachedItem({ label: rel, readPath: rel, isExternal: false });
        }
      } else if (msg.type === "pickFiles") {
        await this.pickFilesToAttach();
      } else if (msg.type === "removeFile") {
        this._attachedFiles = this._attachedFiles.filter((f) => f.label !== msg.path);
        this._postAttachedFiles();
      } else if (msg.type === "stopRun") {
        await this.cancelActiveRun({ silent: Boolean(msg.silent) });
      } else if (msg.type === "sendPrompt") {
        if (msg.interrupt) {
          await this.cancelActiveRun({ silent: true });
        }
        await this.handleUserPrompt(
          msg.text || "",
          msg.mode || "orchestrator",
          msg.verifyCmd || "",
          msg.safetyMode === "safe" ? "staged" : "auto",
          msg.model || "",
          msg.provider || ""
        );
      } else if (msg.type === "applyStaged") {
        await this.handleApplyStaged(msg.jobId);
      } else if (msg.type === "discardStaged") {
        await this.handleDiscardStaged(msg.jobId);
      } else if (msg.type === "rollback") {
        await this.handleRollback(msg.jobId);
      } else if (msg.type === "undoToPoint") {
        await this.handleUndoToPoint(msg.msgId);
      } else if (msg.type === "forkFromPoint") {
        await this.handleForkFromPoint(msg.msgId);
      } else if (msg.type === "quickGitCommit") {
        await this.handleQuickGitCommit(msg.message);
      } else if (msg.type === "stopBgProcess") {
        await this._manager.applyDirectModelConfig({ stop_bg_process: msg.id || "all" });
      } else if (msg.type === "openNativeDiff") {
        await this.handleOpenNativeDiff(msg.diff);
      } else if (msg.type === "revertSingleFile") {
        await this.handleRevertSingleFile(msg.backupId, msg.path);
      } else if (msg.type === "revertAllFiles") {
        await this.handleRevertAllFiles(msg.diffs || []);
      } else if (msg.type === "resolveReviewDiffs") {
        await this._markReviewDiffsResolved({ all: msg.all, paths: msg.paths });
      } else if (msg.type === "applyCodeToEditor") {
        await this.handleApplyCodeToEditor(msg.code || "");
      } else if (msg.type === "runCodeInTerminal") {
        this.handleRunCodeInTerminal(msg.code || "");
      } else if (msg.type === "saveUiPrefs") {
        await this._manager.saveUiPrefs(msg.prefs || {});
      } else if (msg.type === "openFile") {
        await this._manager.openWorkspaceFile(msg.path || "", msg.line || 0);
      } else if (msg.type === "reviewFiles") {
        await this._manager.openReviewDiff(msg.files || []);
      } else if (msg.type === "copyText") {
        await vscode.env.clipboard.writeText(String(msg.text || ""));
        vscode.window.setStatusBarMessage("Copied", 1800);
      } else if (msg.type === "copyCode") {
        await vscode.env.clipboard.writeText(String(msg.code || ""));
        vscode.window.setStatusBarMessage("Copied code", 1800);
      }
  }
}

/**
 * Coordinates all concurrent OrbitChatSession instances (Multi-Task Sidebar Threads + unlimited spawned Chat Windows),
 * sharing a single low-overhead status poll and persistent history store.
 */
class OrbitChatManager {
  constructor(context) {
    this.context = context;
    this.sidebarThreads = new Map();
    this.activeSidebarThreadId = null;
    this.sidebarWebview = null;
    this._sidebarWiredWebview = null;
    this.windowSessions = new Set();
    this.activeSession = null;
    this.lastStatusPayload = null;
    this._pendingConfigPromise = null;
    this._windowCounter = 0;
    this._pollTimer = setInterval(() => {
      if (this.sidebarThreads.size > 0 || this.windowSessions.size > 0) {
        void this.pushStatusAll();
      }
    }, 6000);
  }

  get sidebarSession() {
    if (this.activeSidebarThreadId && this.sidebarThreads.has(this.activeSidebarThreadId)) {
      return this.sidebarThreads.get(this.activeSidebarThreadId);
    }
    const first = this.sidebarThreads.values().next().value || null;
    return first;
  }

  dispose() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    for (const s of this.allSessions()) {
      s.disposeSession();
    }
    this.windowSessions.clear();
    this.sidebarThreads.clear();
    this.activeSidebarThreadId = null;
    this.sidebarWebview = null;
    this._sidebarWiredWebview = null;
  }

  allSessions() {
    const out = [];
    for (const s of this.sidebarThreads.values()) out.push(s);
    for (const w of this.windowSessions) out.push(w);
    return out;
  }

  allSessionKeys() {
    return this.allSessions().map((s) => s.sessionKey).filter(Boolean);
  }

  markActiveSession(session) {
    if (session && !session._disposed) {
      this.activeSession = session;
    }
  }

  loadUiPrefs() {
    const saved = this.context.globalState.get(UI_PREFS_STORAGE_KEY, null);
    return { ...DEFAULT_UI_PREFS, ...(saved && typeof saved === "object" ? saved : {}) };
  }

  async saveUiPrefs(partial) {
    const next = { ...this.loadUiPrefs(), ...(partial || {}) };
    await this.context.globalState.update(UI_PREFS_STORAGE_KEY, next);
    for (const s of this.allSessions()) {
      s._post({ type: "uiPrefs", prefs: next });
    }
  }

  _writeHistoryDisk(list) {
    try {
      const { dir, filePath } = resolveHistoryFilePath();
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 2, workspace: getWorkspaceRoot(), conversations: list }, null, 2), "utf8");
      fs.renameSync(tmp, filePath);
      return true;
    } catch {
      // keep fallback in workspaceState only if disk unavailable
      return false;
    }
  }

  loadHistoryList() {
    let diskList = [];
    let hasDiskFile = false;
    try {
      const { filePath } = resolveHistoryFilePath();
      if (fs.existsSync(filePath)) {
        hasDiskFile = true;
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (Array.isArray(parsed)) diskList = parsed;
        else if (parsed && Array.isArray(parsed.conversations)) diskList = parsed.conversations;
      }
    } catch {
      diskList = [];
    }
    const legacy = this.context.workspaceState.get(HISTORY_STORAGE_KEY, undefined);
    if (!hasDiskFile && Array.isArray(legacy) && legacy.length > 0) {
      if (this._writeHistoryDisk(legacy)) {
        void this.context.workspaceState.update(HISTORY_STORAGE_KEY, undefined);
      }
      return legacy;
    }
    if (Array.isArray(legacy)) {
      if (legacy.length > 0) {
        const seen = new Set(diskList.map((c) => c && c.sessionKey).filter(Boolean));
        let merged = false;
        for (const old of legacy) {
          if (old && old.sessionKey && !seen.has(old.sessionKey)) {
            diskList.push(old);
            seen.add(old.sessionKey);
            merged = true;
          }
        }
        if (merged) {
          diskList.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
          this._writeHistoryDisk(diskList.slice(0, 50));
        }
      }
      if (hasDiskFile) {
        void this.context.workspaceState.update(HISTORY_STORAGE_KEY, undefined);
      }
    }
    const wsRoot = getWorkspaceRoot();
    for (const conv of diskList) {
      for (const m of conv?.messages || []) {
        const files = m?.changeStats?.files;
        if (!Array.isArray(files) || files.length === 0) continue;
        let touched = false;
        let sumAdd = 0;
        let sumDel = 0;
        for (const f of files) {
          if (!f || !f.rel) continue;
          const hadAbsPrefix = String(f.rel).startsWith("_abs/");
          const disp = formatDisplayRelPath(f.rel);
          if (disp !== f.rel) {
            f.rel = disp;
            touched = true;
          }
          if (hadAbsPrefix && (f.added || 0) === 0 && (f.removed || 0) === 0) {
            const curAbs = decodeCrudKeyToAbs(wsRoot, disp);
            const hasCur = Boolean(curAbs && fs.existsSync(curAbs) && fs.statSync(curAbs).isFile());
            const bakAbs = f.backupPath && fs.existsSync(f.backupPath) ? f.backupPath : "";
            let beforeTxt = "";
            let afterTxt = "";
            try { if (bakAbs) beforeTxt = fs.readFileSync(bakAbs, "utf8"); } catch {}
            try { if (hasCur) afterTxt = fs.readFileSync(curAbs, "utf8"); } catch {}
            const st = computeLineDiffStats(beforeTxt, afterTxt);
            f.added = st.added;
            f.removed = st.removed;
            if (hasCur) f.current_file_abs = curAbs;
            touched = true;
          }
          sumAdd += f.added || 0;
          sumDel += f.removed || 0;
        }
        if (touched) {
          m.changeStats.totalAdded = sumAdd;
          m.changeStats.totalRemoved = sumDel;
        }
      }
    }
    return diskList;
  }

  summarizeHistory(list) {
    return (list || []).map((c) => {
      const msgs = Array.isArray(c.messages) ? c.messages : [];
      const last = msgs.length > 0 ? msgs[msgs.length - 1] : null;
      const rawPrev = last ? (last.kind === "user" ? last.text : (last.markdown || "")) : "";
      const preview = String(rawPrev || "").replace(/\s+/g, " ").trim().slice(0, 68);
      return {
        sessionKey: c.sessionKey,
        title: c.title || "Untitled Chat",
        preview,
        updatedAt: c.updatedAt || Date.now(),
        count: msgs.length,
        pinned: Boolean(c.pinned),
        archived: Boolean(c.archived),
        searchBlob: msgs
          .map((m) => String(m.text || m.markdown || "").slice(0, 260))
          .join(" ")
          .toLowerCase()
          .slice(0, 2400),
      };
    });
  }

  async saveConversation(item) {
    if (!item || !item.sessionKey || !Array.isArray(item.messages) || item.messages.length === 0) return;
    const list = [...this.loadHistoryList()];
    const existing = list.find((c) => c && c.sessionKey === item.sessionKey);
    const rawTitle = existing && existing.customTitle ? existing.title : String(item.title || "Chat").trim();
    const hasDupTitle = list.some((c) => c && c.sessionKey !== item.sessionKey && String(c.title || "").trim() === rawTitle);
    const uniqueItem = {
      ...item,
      pinned: existing ? Boolean(existing.pinned) : Boolean(item.pinned),
      archived: existing ? Boolean(existing.archived) : Boolean(item.archived),
      customTitle: existing ? Boolean(existing.customTitle) : false,
      title: hasDupTitle && !rawTitle.includes(" · ")
        ? `${rawTitle} · ${formatShortTimeHm(item.updatedAt)}`
        : rawTitle,
    };
    const idx = list.findIndex((c) => c.sessionKey === uniqueItem.sessionKey);
    if (idx >= 0) list[idx] = uniqueItem;
    else list.unshift(uniqueItem);
    list.sort((a, b) => {
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
      return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    });
    const trimmed = list.slice(0, 60);
    if (this._writeHistoryDisk(trimmed)) {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, undefined);
    } else {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, trimmed.slice(0, 20));
    }
    const payload = { type: "historyList", items: this.summarizeHistory(trimmed) };
    for (const s of this.allSessions()) s._post(payload);
  }

  async deleteHistoryItem(sessionKey) {
    if (!sessionKey) return;
    const trimmed = this.loadHistoryList().filter((c) => c && c.sessionKey !== sessionKey);
    if (this._writeHistoryDisk(trimmed)) {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, undefined);
    } else {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, trimmed.slice(0, 20));
    }
    const payload = { type: "historyList", items: this.summarizeHistory(trimmed) };
    for (const s of this.allSessions()) s._post(payload);
  }

  async renameHistoryItem(sessionKey, nextTitle) {
    const clean = String(nextTitle || "").trim();
    if (!sessionKey || !clean) return;
    const list = [...this.loadHistoryList()];
    const idx = list.findIndex((c) => c && c.sessionKey === sessionKey);
    if (idx < 0) return;
    list[idx] = { ...list[idx], title: clean.slice(0, 64), customTitle: true };
    if (this._writeHistoryDisk(list)) {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, undefined);
    } else {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, list.slice(0, 20));
    }
    const payload = { type: "historyList", items: this.summarizeHistory(list) };
    for (const s of this.allSessions()) s._post(payload);
  }

  async togglePinHistoryItem(sessionKey) {
    if (!sessionKey) return;
    const list = [...this.loadHistoryList()];
    const idx = list.findIndex((c) => c && c.sessionKey === sessionKey);
    if (idx < 0) return;
    list[idx] = { ...list[idx], pinned: !list[idx].pinned };
    list.sort((a, b) => {
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
      return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    });
    if (this._writeHistoryDisk(list)) {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, undefined);
    }
    const payload = { type: "historyList", items: this.summarizeHistory(list) };
    for (const s of this.allSessions()) s._post(payload);
  }

  async toggleArchiveHistoryItem(sessionKey) {
    if (!sessionKey) return;
    const list = [...this.loadHistoryList()];
    const idx = list.findIndex((c) => c && c.sessionKey === sessionKey);
    if (idx < 0) return;
    list[idx] = { ...list[idx], archived: !list[idx].archived };
    if (this._writeHistoryDisk(list)) {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, undefined);
    }
    const payload = { type: "historyList", items: this.summarizeHistory(list) };
    for (const s of this.allSessions()) s._post(payload);
  }

  async clearHistory() {
    if (this._writeHistoryDisk([])) {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, undefined);
    } else {
      await this.context.workspaceState.update(HISTORY_STORAGE_KEY, []);
    }
    for (const s of this.allSessions()) s._post({ type: "historyList", items: [] });
    vscode.window.setStatusBarMessage("Cleared chat history", 1800);
  }

  _ensureSidebarPrimaryThread() {
    if (this.sidebarThreads.size === 0) {
      const s = new OrbitChatSession(this, { isWindow: false, windowNumber: 0 });
      this.sidebarThreads.set(s._threadId, s);
      this.activeSidebarThreadId = s._threadId;
    } else if (!this.activeSidebarThreadId || !this.sidebarThreads.has(this.activeSidebarThreadId)) {
      this.activeSidebarThreadId = this.sidebarThreads.keys().next().value;
    }
    const cur = this.sidebarThreads.get(this.activeSidebarThreadId);
    if (cur && this.sidebarWebview) {
      cur._webview = this.sidebarWebview;
    }
    return cur;
  }

  pushSidebarThreads() {
    if (!this.sidebarWebview) return;
    const threads = [];
    let runningCount = 0;
    let idx = 1;
    for (const s of this.sidebarThreads.values()) {
      if (s._disposed) continue;
      if (s._threadStatus === "running") runningCount += 1;
      threads.push({
        id: s._threadId,
        title: s._conversationTitle || `Task ${idx}`,
        status: s._threadStatus || "idle",
        msgCount: Array.isArray(s._messages) ? s._messages.length : 0,
      });
      idx += 1;
    }
    const maxConcurrent = Number(
      this.lastStatusPayload?.caps?.effective_max_concurrent_tasks ||
      this.lastStatusPayload?.caps?.total_slots ||
      4
    );
    try {
      this.sidebarWebview.postMessage({
        type: "sidebarThreads",
        activeId: this.activeSidebarThreadId,
        runningCount,
        maxConcurrent,
        threads,
      });
    } catch {}
  }

  _syncSidebarActiveView(session) {
    if (!this.sidebarWebview || !session || session._disposed) return;
    session._webview = this.sidebarWebview;
    this.markActiveSession(session);
    try {
      this.sidebarWebview.postMessage({ type: "resetChat" });
      if (session._threadSettings) {
        this.sidebarWebview.postMessage({
          type: "applyThreadSettings",
          settings: session._threadSettings,
        });
      }
      session._syncFullStateTo(this.sidebarWebview);
      if (session._liveBusyStart) {
        session._replayLiveTo(this.sidebarWebview);
      }
      if (this.lastStatusPayload) {
        this.sidebarWebview.postMessage({
          ...this.lastStatusPayload,
          title: session._conversationTitle,
        });
      }
    } catch {}
    this.pushSidebarThreads();
  }

  createSidebarThread(prevUiSettings = null) {
    const prev = this.sidebarSession;
    if (prev && prevUiSettings) prev._threadSettings = prevUiSettings;
    const s = new OrbitChatSession(this, { isWindow: false, windowNumber: 0 });
    s._webview = this.sidebarWebview;
    this.sidebarThreads.set(s._threadId, s);
    this.activeSidebarThreadId = s._threadId;
    this._syncSidebarActiveView(s);
    return s;
  }

  switchSidebarThread(threadId, prevUiSettings = null) {
    if (!threadId || !this.sidebarThreads.has(threadId)) return;
    if (threadId === this.activeSidebarThreadId) return;
    const prev = this.sidebarSession;
    if (prev && prevUiSettings) prev._threadSettings = prevUiSettings;
    this.activeSidebarThreadId = threadId;
    const target = this.sidebarThreads.get(threadId);
    this._syncSidebarActiveView(target);
  }

  async closeSidebarThread(threadId) {
    if (!threadId || !this.sidebarThreads.has(threadId)) return;
    const target = this.sidebarThreads.get(threadId);
    if (this.sidebarThreads.size <= 1) {
      if (target) await target.resetConversation();
      this.pushSidebarThreads();
      return;
    }
    const ids = Array.from(this.sidebarThreads.keys());
    const pos = ids.indexOf(threadId);
    this.sidebarThreads.delete(threadId);
    if (target) {
      await target.cancelActiveRun({ silent: true }).catch(() => {});
      target.disposeSession();
    }
    if (this.activeSidebarThreadId === threadId) {
      const remaining = Array.from(this.sidebarThreads.keys());
      const nextId = remaining[Math.min(pos, remaining.length - 1)] || remaining[0];
      this.activeSidebarThreadId = nextId;
      this._syncSidebarActiveView(this.sidebarThreads.get(nextId));
    } else {
      this.pushSidebarThreads();
    }
  }

  attachSidebar(webviewView) {
    this.sidebarWebview = webviewView.webview;
    const active = this._ensureSidebarPrimaryThread();
    for (const s of this.sidebarThreads.values()) {
      s._webview = webviewView.webview;
    }
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = buildChatWebviewHtml(false, 0);
    if (this._sidebarWiredWebview !== webviewView.webview) {
      this._sidebarWiredWebview = webviewView.webview;
      webviewView.webview.onDidReceiveMessage(async (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "newParallelThread") {
          this.createSidebarThread(msg.uiSettings || null);
          return;
        }
        if (msg.type === "switchThread") {
          this.switchSidebarThread(msg.threadId, msg.uiSettings || null);
          return;
        }
        if (msg.type === "closeThread") {
          await this.closeSidebarThread(msg.threadId);
          return;
        }
        if (msg.type === "sendParallelPrompt") {
          const newThread = this.createSidebarThread(msg.prevUiSettings || null);
          newThread._threadSettings = {
            agentMode: msg.mode || "orchestrator",
            selectedModel: msg.baseModel || "",
            selectedEffort: msg.effort || "",
            verifyCmd: msg.verifyCmd || "",
            safetyMode: msg.safetyMode || "turbo",
          };
          void newThread.handleUserPrompt(
            msg.text || "",
            msg.mode || "orchestrator",
            msg.verifyCmd || "",
            msg.safetyMode === "safe" ? "staged" : "auto",
            msg.model || "",
            msg.provider || ""
          );
          return;
        }
        const target = this._ensureSidebarPrimaryThread();
        if (target) {
          if (msg.type === "newChat" && target._threadStatus === "running") {
            this.createSidebarThread(msg.uiSettings || null);
            return;
          }
          await target.handleMessage(msg);
        }
      });
    }
    this._syncSidebarActiveView(active);
    void this.pushStatusAll();
  }

  async ensureDockedInCopilotChatBar(forceMove = false) {
    const DOCK_KEY = "orbitagents.dockedInCopilotChat.v1";
    if (!forceMove && this.context.globalState.get(DOCK_KEY)) return;
    try {
      await vscode.commands.executeCommand("vscode.moveViews", {
        viewIds: ["orbitagents.chatView"],
        destinationId: "workbench.panel.chat",
      });
      await this.context.globalState.update(DOCK_KEY, true);
    } catch {
      // Older VS Code without workbench.panel.chat: stays cleanly in Activity Bar
    }
  }

  async openRightPanel() {
    // Default behavior: focus the docked OrbitAgents view in the right-side Copilot Chat panel
    // instead of spawning a new #2 WebviewPanel every time the user accidentally closes it!
    await this.ensureDockedInCopilotChatBar(false);
    try {
      await vscode.commands.executeCommand("orbitagents.chatView.focus");
      if (this.sidebarSession && !this.sidebarSession._disposed) {
        this.markActiveSession(this.sidebarSession);
        void this.pushStatusAll();
        return this.sidebarSession;
      }
    } catch {}
    for (const s of this.windowSessions) {
      if (s._panel) {
        s._panel.reveal(vscode.ViewColumn.Beside, false);
        this.markActiveSession(s);
        void this.pushStatusAll();
        return s;
      }
    }
    return await this.spawnChatWindow();
  }

  async spawnChatWindow() {
    const usedNums = new Set();
    for (const s of this.windowSessions) {
      if (s && s._windowNumber) usedNums.add(s._windowNumber);
    }
    let winNum = 1;
    while (usedNums.has(winNum)) winNum += 1;
    const title = winNum > 1 ? `OrbitAgents #${winNum}` : "OrbitAgents";
    const panel = vscode.window.createWebviewPanel(
      "orbitagents.chatWindow",
      title,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel.iconPath = vscode.Uri.file(path.join(this.context.extensionPath, "icon.svg"));

    const session = new OrbitChatSession(this, { isWindow: true, windowNumber: winNum });
    this.windowSessions.add(session);
    session.bindWebview(panel.webview, panel);
    this.markActiveSession(session);

    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) {
        this.markActiveSession(session);
      }
    });
    panel.onDidDispose(() => {
      this.windowSessions.delete(session);
      if (this.activeSession === session) {
        this.activeSession = this.sidebarSession || Array.from(this.windowSessions)[0] || null;
      }
      session.disposeSession();
    });

    void this.pushStatusAll();
    return session;
  }

  async getOrCreateTargetSession() {
    if (this.activeSession && !this.activeSession._disposed && this.activeSession._webview) {
      return this.activeSession;
    }
    if (this.sidebarSession && !this.sidebarSession._disposed && this.sidebarSession._webview) {
      return this.sidebarSession;
    }
    return await this.openRightPanel();
  }

  async resetActiveChat() {
    const target = await this.getOrCreateTargetSession();
    if (target) await target.resetConversation();
  }

  async flushPendingConfig() {
    if (this._pendingConfigPromise) {
      try {
        await this._pendingConfigPromise;
      } catch {}
    }
  }

  async applyDirectModelConfig(payload) {
    const req = (async () => {
      await callOrbitPipe(
        "set_runtime_config",
        {
          selected_model: payload.selected_model || undefined,
          thinking_level: payload.thinking_level || undefined,
          gemini_mode: payload.gemini_mode || undefined,
          orchestrator_model: payload.orchestrator_model || undefined,
          orchestrator_effort: payload.orchestrator_effort || undefined,
          worker_model: payload.worker_model || undefined,
          worker_effort: payload.worker_effort || undefined,
          manual_slot_models:
            typeof payload.manual_slot_models === "boolean"
              ? payload.manual_slot_models
              : undefined,
          slot_models:
            payload.slot_models && typeof payload.slot_models === "object"
              ? payload.slot_models
              : undefined,
          smart_quota_routing:
            typeof payload.smart_quota_routing === "boolean"
              ? payload.smart_quota_routing
              : undefined,
          smart_effort_routing:
            typeof payload.smart_effort_routing === "boolean"
              ? payload.smart_effort_routing
              : undefined,
          quota_auto_reset_tracker:
            typeof payload.quota_auto_reset_tracker === "boolean"
              ? payload.quota_auto_reset_tracker
              : undefined,
          auto_verify_edits:
            typeof payload.auto_verify_edits === "boolean"
              ? payload.auto_verify_edits
              : undefined,
          safe_cmd_gate:
            typeof payload.safe_cmd_gate === "boolean"
              ? payload.safe_cmd_gate
              : undefined,
          zero_dom_mode:
            typeof payload.zero_dom_mode === "boolean"
              ? payload.zero_dom_mode
              : undefined,
          stateless_turn_mode:
            typeof payload.stateless_turn_mode === "boolean"
              ? payload.stateless_turn_mode
              : undefined,
          load_balancing_mode:
            typeof payload.load_balancing_mode === "string" && payload.load_balancing_mode.trim()
              ? payload.load_balancing_mode.trim()
              : undefined,
          context_compact_gemini_tokens:
            Number.isFinite(Number(payload.context_compact_gemini_tokens)) && Number(payload.context_compact_gemini_tokens) >= 16000
              ? Math.floor(Number(payload.context_compact_gemini_tokens))
              : undefined,
          context_compact_deepseek_tokens:
            Number.isFinite(Number(payload.context_compact_deepseek_tokens)) && Number(payload.context_compact_deepseek_tokens) >= 16000
              ? Math.floor(Number(payload.context_compact_deepseek_tokens))
              : undefined,
          context_compact_claude_tokens:
            Number.isFinite(Number(payload.context_compact_claude_tokens)) && Number(payload.context_compact_claude_tokens) >= 16000
              ? Math.floor(Number(payload.context_compact_claude_tokens))
              : undefined,
          max_concurrent_tasks:
            payload.max_concurrent_tasks !== undefined &&
            Number.isFinite(Number(payload.max_concurrent_tasks)) &&
            Number(payload.max_concurrent_tasks) >= 0
              ? Math.floor(Number(payload.max_concurrent_tasks))
              : undefined,
          stop_bg_process: payload.stop_bg_process || undefined,
        },
        8000
      );
      await this.pushStatusAll();
    })();
    this._pendingConfigPromise = req;
    try {
      await req;
    } catch (err) {
      vscode.window.showErrorMessage(`Config update failed: ${err.message}`);
    } finally {
      if (this._pendingConfigPromise === req) {
        this._pendingConfigPromise = null;
      }
    }
  }

  async pushStatusAll() {
    const wsRoot = getWorkspaceRoot();
    const hasAgentsMd = fs.existsSync(path.join(wsRoot, "AGENTS.md"));
    const hasOrbitRules = fs.existsSync(path.join(wsRoot, ".orbitrules"));
    const customCommands = discoverCustomSlashCommands(wsRoot);
    let payload;
    try {
      const caps = await callOrbitPipe("list_capabilities", {}, 6000);
      payload = {
        type: "status",
        online: true,
        caps,
        workspace: path.basename(wsRoot),
        hasAgentsMd,
        hasOrbitRules,
        customCommands,
        openWindows: this.allSessions().length,
      };
    } catch (err) {
      payload = {
        type: "status",
        online: false,
        error: err.message,
        workspace: path.basename(wsRoot),
        hasAgentsMd,
        hasOrbitRules,
        customCommands,
        openWindows: this.allSessions().length,
      };
    }
    this.lastStatusPayload = payload;
    for (const s of this.allSessions()) {
      s._post({ ...payload, title: s._conversationTitle });
    }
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

    const target = await this.getOrCreateTargetSession();
    if (target._panel) target._panel.reveal(vscode.ViewColumn.Beside, false);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      target._addAttachedItem({ label: rel, readPath: rel, isExternal: false });
    }

    const action = await vscode.window.showQuickPick(
      [
        { label: "Explain this code", prefix: `Giải thích chi tiết đoạn code ở ${rel} (L${startLine}-L${endLine}):` },
        { label: "Find & fix bugs", prefix: `Tìm lỗi tiềm ẩn và sửa trực tiếp đoạn code ở ${rel} (L${startLine}-L${endLine}):` },
        { label: "Refactor & optimize", prefix: `Refactor và tối ưu hiệu năng đoạn code ở ${rel} (L${startLine}-L${endLine}):` },
        { label: "Custom question (prefill)", prefix: `Về ${rel} (L${startLine}-L${endLine}): `, prefillOnly: true },
      ],
      { placeHolder: `OrbitAgents for ${rel}:L${startLine}-L${endLine}` }
    );
    if (!action) return;

    const snippet = selectedText ? `\n\`\`\`\n${selectedText.slice(0, 2000)}\n\`\`\`` : "";
    if (action.prefillOnly) {
      target._post({ type: "prefillPrompt", text: action.prefix });
    } else {
      await target.handleUserPrompt(`${action.prefix}${snippet}`, "orchestrator", "", "auto");
    }
  }

  async fixWorkspaceProblems(preferredSession = null) {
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
      vscode.window.showInformationMessage("No Errors or Warnings in VS Code Problems.");
      return;
    }

    const target = preferredSession || (await this.getOrCreateTargetSession());
    for (const f of affectedFiles) {
      target._addAttachedItem({ label: f, readPath: f, isExternal: false });
    }
    const prompt =
      `Sửa triệt để các lỗi/cảnh báo sau từ VS Code Problems (chia sub-worker nếu nhiều file rồi kiểm chứng):\n` +
      lines.join("\n");
    await target.handleUserPrompt(prompt, "orchestrator", "", "auto");
  }

  async openReviewDiff(files) {
    const ws = getWorkspaceRoot();
    if (!Array.isArray(files) || files.length === 0) return;

    const stripWinPrefix = (p) => String(p || "").replace(/^\\\\\?\\/, "");
    const emptyAbs = path.join(ws, "agent-workspace", "backups", "_empty_diff.txt");
    try {
      if (!fs.existsSync(emptyAbs)) {
        fs.mkdirSync(path.dirname(emptyAbs), { recursive: true });
        fs.writeFileSync(emptyAbs, "", "utf8");
      }
    } catch {}
    const emptyUri = vscode.Uri.file(emptyAbs);

    const resolvePair = (f) => {
      const rel = f.rel || f.path || "";
      if (!rel) return null;
      const rawCur = stripWinPrefix(f.current_file_abs || "");
      const curAbs =
        rawCur && !/[\\\/]_abs[\\\/]/i.test(rawCur) && fs.existsSync(rawCur)
          ? rawCur
          : decodeCrudKeyToAbs(ws, rel);
      const bakAbs = stripWinPrefix(f.backupPath || f.backup_file_abs || "");
      const hasBak = Boolean(bakAbs && fs.existsSync(bakAbs));
      const hasCur = Boolean(curAbs && fs.existsSync(curAbs));
      if (!hasBak && !hasCur) return null;
      const leftUri = hasBak ? vscode.Uri.file(bakAbs) : emptyUri;
      const rightUri = hasCur ? vscode.Uri.file(curAbs) : emptyUri;
      const label = hasBak && !hasCur
        ? `${path.basename(rel)} (Deleted by OrbitAgents)`
        : !hasBak && hasCur
          ? `${path.basename(rel)} (Created by OrbitAgents)`
          : `${path.basename(rel)} (Before ↔ OrbitAgents)`;
      return { rel, leftUri, rightUri, label, resourceUri: vscode.Uri.file(curAbs) };
    };

    const pairs = files.map(resolvePair).filter(Boolean);
    if (pairs.length === 0) {
      vscode.window.showWarningMessage("No diffable file snapshots found.");
      return;
    }

    if (pairs.length === 1) {
      const p = pairs[0];
      await vscode.commands.executeCommand(
        "vscode.diff",
        p.leftUri,
        p.rightUri,
        p.label,
        { viewColumn: vscode.ViewColumn.One, preserveFocus: false }
      );
      return;
    }

    try {
      const changeEntries = pairs.map((p) => [p.resourceUri, p.leftUri, p.rightUri]);
      await vscode.commands.executeCommand(
        "vscode.changes",
        `OrbitAgents Review (${pairs.length} files)`,
        changeEntries
      );
    } catch {
      for (const p of pairs.slice(0, 4)) {
        await vscode.commands.executeCommand(
          "vscode.diff",
          p.leftUri,
          p.rightUri,
          p.label,
          { viewColumn: vscode.ViewColumn.One, preserveFocus: true }
        );
      }
    }
  }

  async openSkillsFolder() {
    let dir = ensureOrbitSkillsDirLocal();
    try {
      const res = await callOrbitRpc("orbit/open_skills_folder", {}, 5000);
      if (res && typeof res.skills_dir === "string" && res.skills_dir.trim()) {
        dir = res.skills_dir.trim();
        return dir;
      }
    } catch {
      // Fallback: open folder directly from VS Code Extension host if daemon offline
    }
    try {
      await vscode.env.openExternal(vscode.Uri.file(dir));
    } catch {
      try {
        cp.spawn("explorer.exe", [dir], { detached: true, stdio: "ignore" }).unref();
      } catch {}
    }
    return dir;
  }

  async reloadSkillsCatalog() {
    const ws = getWorkspaceRoot();
    try {
      const res = await callOrbitRpc("orbit/reload_skills", {}, 5000);
      if (res && Array.isArray(res.skills)) {
        return res;
      }
    } catch {
      // Fallback to direct local filesystem scan
    }
    return scanOrbitSkillsCatalogLocal(ws);
  }

  async openMcpConfigFile() {
    const ws = getWorkspaceRoot();
    const globalPath = path.join(getBridgeDataDir(), "config", "mcp_servers.json");
    const wsPath = path.join(ws, ".orbitmcp.json");
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: "$(globe) Global MCP Servers (All Workspaces)",
          description: globalPath,
          target: globalPath,
        },
        {
          label: "$(folder) Workspace MCP Servers (.orbitmcp.json)",
          description: wsPath,
          target: wsPath,
        },
      ],
      { placeHolder: "Select MCP config file to edit (standard mcpServers JSON format)" }
    );
    if (!choice) return;
    if (!fs.existsSync(choice.target)) {
      fs.mkdirSync(path.dirname(choice.target), { recursive: true });
      fs.writeFileSync(
        choice.target,
        JSON.stringify(
          {
            mcpServers: {
              example_server: {
                command: "npx",
                args: ["-y", "@modelcontextprotocol/server-everything"],
                env: {},
                disabled: true,
              },
            },
          },
          null,
          2
        ) + "\n",
        "utf8"
      );
    }
    const doc = await vscode.workspace.openTextDocument(choice.target);
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
  }

  async openOrCreateAgentsMd() {
    const ws = getWorkspaceRoot();
    const target = path.join(ws, "AGENTS.md");
    if (!fs.existsSync(target)) {
      const starter = [
        "# Project Agent Instructions (AGENTS.md)",
        "",
        "OrbitAgents automatically reads this file on every conversation turn.",
        "",
        "## Coding Conventions",
        "- Keep changes minimal, clean, and well-tested.",
        "- Verify edits with the project's build/test command when applicable.",
        "",
        "## Architecture Notes",
        "- Document key directories, commands, and constraints here.",
        "",
      ].join("\n");
      fs.writeFileSync(target, starter, "utf8");
    }
    const doc = await vscode.workspace.openTextDocument(target);
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
    await this.pushStatusAll();
  }

  async openWorkspaceFile(rawPath, targetLine = 0) {
    const ws = getWorkspaceRoot();
    const rawStr = String(rawPath || "");
    const lineHashMatch = rawStr.match(/#L(\d+)(?:-L?\d+)?$/i);
    const resolvedLine = Number(targetLine || 0) || (lineHashMatch ? Number(lineHashMatch[1]) : 0);
    const clean = rawStr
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
      const found = await vscode.workspace.findFiles(`**/${clean}`, "**/{.git,node_modules,target,dist}/**", 1);
      if (found.length > 0) hit = found[0].fsPath;
    }

    if (hit) {
      const doc = await vscode.workspace.openTextDocument(hit);
      const editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
      const ln = Math.max(0, resolvedLine - 1);
      if (resolvedLine > 0 && ln < doc.lineCount) {
        const pos = new vscode.Position(ln, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    } else {
      vscode.window.showWarningMessage(`File not found: ${clean}`);
    }
  }
}

function buildChatWebviewHtml(isWindow, windowNumber) {
  const winBadge = isWindow && windowNumber > 1 ? ` #${windowNumber}` : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  :root {
    --bg: #0f0e15;
    --surface: #171521;
    --surface-2: #201d2e;
    --surface-3: #2a2540;
    --accent: #8b5cf6;
    --accent-rgb: 139, 92, 246;
    --accent-hover: #7c3aed;
    --accent-soft: #c4b5fd;
    --border: rgba(var(--accent-rgb), 0.18);
    --border-strong: rgba(var(--accent-rgb), 0.38);
    --border-soft: rgba(255, 255, 255, 0.06);
    --link: #7cc4ff;
    --amber: #e6be73;
    --text: #eeecf7;
    --text-soft: #b8b3cc;
    --muted: #7a7494;
    --ok: #34d399;
    --err: #f87171;
    --chat-font-size: 13.5px;
    --msg-gap: 14px;
  }
  html[data-theme="midnight-slate"], body[data-theme="midnight-slate"] {
    --bg: #0d1117;
    --surface: #161b22;
    --surface-2: #1f2630;
    --surface-3: #2a3342;
    --text: #e6edf3;
    --text-soft: #9fb0c4;
    --muted: #6e7f94;
  }
  html[data-theme="emerald-noir"], body[data-theme="emerald-noir"] {
    --bg: #09120f;
    --surface: #101d19;
    --surface-2: #172923;
    --surface-3: #20372f;
    --text: #e8f7f1;
    --text-soft: #9ec8b8;
    --muted: #648c7d;
  }
  html[data-theme="obsidian-carbon"], body[data-theme="obsidian-carbon"] {
    --bg: #0c0c0e;
    --surface: #141417;
    --surface-2: #1d1d22;
    --surface-3: #27272e;
    --text: #f1f1f4;
    --text-soft: #a8a8b3;
    --muted: #71717d;
  }
  html[data-theme="vscode-sync"], body[data-theme="vscode-sync"] {
    --bg: var(--vscode-sideBar-background, #1e1e1e);
    --surface: var(--vscode-editor-background, #252526);
    --surface-2: var(--vscode-input-background, #2d2d30);
    --surface-3: var(--vscode-list-hoverBackground, #37373d);
    --text: var(--vscode-foreground, #cccccc);
    --text-soft: var(--vscode-descriptionForeground, #9d9d9d);
    --muted: var(--vscode-disabledForeground, #777777);
  }
  body[data-density="compact"] { --msg-gap: 8px; }
  body[data-density="compact"] .messages { padding: 8px 10px 14px; gap: 8px; }
  body[data-density="compact"] .user-bubble { padding: 6px 10px; }
  body[data-density="compact"] .composer-wrap { padding: 5px 8px 7px; }
  body[data-density="compact"] .composer-box { padding: 7px 9px 6px; }
  body.hide-quota #quotaPill { display: none !important; }
  body.hide-spawn #spawnWinBtn { display: none !important; }
  body.hide-version #verTag { display: none !important; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg);
    color: var(--text);
    font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: var(--chat-font-size);
    line-height: 1.62;
    -webkit-font-smoothing: antialiased;
  }
  .app {
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
    position: relative;
  }

  /* Minimal Top Header: Usage (top-left) + Version + 4 crisp actions */
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 10px;
    border-bottom: 1px solid var(--border-soft);
    background: var(--surface);
    flex-shrink: 0;
    z-index: 20;
  }
  .top-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
    overflow: hidden;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--muted);
    flex-shrink: 0;
    transition: background 0.2s, box-shadow 0.2s;
  }
  .dot.on {
    background: var(--ok);
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.65);
  }
  .quota-pill {
    position: relative;
    display: inline-flex;
    align-items: center;
    padding: 0;
    border: 1px solid rgba(var(--accent-rgb), 0.36);
    background: var(--bg);
    border-radius: 999px;
    height: 20px;
    min-width: 54px;
    overflow: hidden;
    cursor: pointer;
    flex-shrink: 0;
    transition: border-color 0.16s ease, transform 0.12s ease;
  }
  .quota-pill:hover { border-color: var(--accent-soft); }
  .quota-pill:active { transform: scale(0.97); }
  .qp-fill {
    position: absolute;
    left: 0; top: 0; bottom: 0;
    background: linear-gradient(90deg, var(--accent-hover), var(--accent), var(--accent-soft));
    transition: width 0.3s ease;
    width: 0%;
  }
  .qp-fill.low { background: linear-gradient(90deg, #b45309, #f59e0b); }
  .qp-fill.empty { background: linear-gradient(90deg, #991b1b, #ef4444); }
  .qp-text {
    position: relative;
    z-index: 1;
    width: 100%;
    text-align: center;
    padding: 0 8px;
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.02em;
    color: #fff;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.7);
    white-space: nowrap;
  }
  .ver-tag {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--muted);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-soft);
    border-radius: 5px;
    padding: 1px 5px;
    letter-spacing: 0.01em;
    flex-shrink: 0;
    white-space: nowrap;
  }
  .conv-title {
    font-size: 12.2px;
    font-weight: 500;
    color: var(--text-soft);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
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
    border-radius: 7px;
    width: 27px;
    height: 27px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background 0.14s, color 0.14s, border-color 0.14s;
  }
  .icon-btn:hover { background: var(--surface-2); border-color: var(--border); color: #fff; }
  .icon-btn.active { background: rgba(var(--accent-rgb), 0.2); border-color: var(--border-strong); color: var(--accent-soft); }
  .icon-btn svg { width: 15px; height: 15px; stroke: currentColor; fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

  /* Drawers & Top Popover Menu */
  .more-menu {
    display: none;
    position: absolute;
    top: 40px;
    right: 10px;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    padding: 5px;
    z-index: 60;
    min-width: 196px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
    flex-direction: column;
    gap: 1px;
  }
  .more-menu.show { display: flex; }
  .more-menu button {
    background: transparent;
    border: none;
    color: var(--text-soft);
    text-align: left;
    padding: 7px 10px;
    border-radius: 6px;
    font-size: 12.2px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .more-menu button:hover { background: var(--surface-2); color: #fff; }
  .more-sep { height: 1px; background: var(--border-soft); margin: 4px 6px; }
  .menu-pill {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(52, 211, 153, 0.14);
    color: var(--ok);
  }
  .menu-pill.safe { background: rgba(230, 190, 115, 0.16); color: var(--amber); }

  .search-bar {
    display: none;
    padding: 6px 10px;
    background: var(--surface);
    border-bottom: 1px solid var(--border-soft);
    gap: 6px;
    align-items: center;
  }
  .search-bar.show { display: flex; }
  .search-bar input {
    flex: 1;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 5px 9px;
    font-size: 12px;
    outline: none;
  }
  .search-bar input:focus { border-color: var(--accent); }

  /* Floating History Popup (never pushes chat content down!) */
  .history-drawer {
    display: none;
    position: absolute;
    top: 40px;
    right: 10px;
    width: min(290px, calc(100vw - 20px));
    max-height: 290px;
    overflow-y: auto;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    padding: 6px;
    z-index: 65;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.62);
    flex-direction: column;
    gap: 2px;
  }
  .history-drawer.show { display: flex; animation: popIn 0.12s ease-out; }
  .hist-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 8px 6px;
    font-size: 11.2px;
    font-weight: 600;
    color: var(--muted);
    border-bottom: 1px solid var(--border-soft);
    margin-bottom: 3px;
  }
  .hist-clear {
    background: transparent;
    border: none;
    color: var(--muted);
    font-size: 11px;
    cursor: pointer;
    padding: 1px 5px;
    border-radius: 4px;
  }
  .hist-clear:hover { background: var(--surface-2); color: #fff; }
  .hist-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 9px;
    border-radius: 7px;
    cursor: pointer;
    font-size: 12.2px;
    color: var(--text-soft);
  }
  .hist-item:hover { background: var(--surface-2); color: #fff; }
  .hist-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; }
  .hist-meta { font-size: 10.5px; color: var(--muted); flex-shrink: 0; }

  /* Orchestrator & Per-Profile Model Settings Popup Modal */
  .modal-backdrop {
    display: none;
    position: absolute;
    inset: 0;
    background: rgba(9, 8, 14, 0.84);
    z-index: 90;
    align-items: center;
    justify-content: center;
    padding: 12px;
  }
  .modal-backdrop.show { display: flex; animation: popIn 0.12s ease-out; }
  .modal-card {
    width: min(370px, 100%);
    max-height: calc(100vh - 28px);
    overflow-y: auto;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 14px;
    padding: 12px 13px;
    box-shadow: 0 20px 48px rgba(0, 0, 0, 0.72);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .modal-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-bottom: 7px;
    border-bottom: 1px solid var(--border-soft);
  }
  .modal-title { font-size: 13.5px; font-weight: 600; color: #fff; display: flex; align-items: center; gap: 6px; }
  .modal-sec {
    background: var(--bg);
    border: 1px solid var(--border-soft);
    border-radius: 10px;
    padding: 9px 10px;
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .modal-sec-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11.4px;
    font-weight: 600;
    color: var(--accent-soft);
  }
  .cfg-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 12px;
    color: var(--text-soft);
  }
  .cfg-controls { display: flex; align-items: center; gap: 5px; }
  .cfg-sel {
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 4px 7px;
    font-size: 11.6px;
    outline: none;
    cursor: pointer;
  }
  .cfg-sel:focus { border-color: var(--accent); }
  .cfg-sel option { background: var(--surface); color: var(--text); }
  .cfg-note { font-size: 10.8px; color: var(--muted); line-height: 1.4; }
  .manual-slot-list { display: flex; flex-direction: column; gap: 5px; margin-top: 2px; }
  .manual-slot-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 11.5px;
    padding: 4px 6px;
    background: rgba(255, 255, 255, 0.025);
    border-radius: 7px;
  }
  .slot-lbl { display: flex; align-items: center; gap: 5px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .slot-pct { font-size: 10px; color: var(--accent-soft); background: rgba(var(--accent-rgb), 0.16); padding: 1px 5px; border-radius: 99px; }
  .toggle-pill {
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text-soft);
    border-radius: 999px;
    padding: 2px 9px;
    font-size: 10.8px;
    font-weight: 600;
    cursor: pointer;
  }
  .toggle-pill.on {
    background: rgba(52, 211, 153, 0.18);
    border-color: rgba(52, 211, 153, 0.45);
    color: var(--ok);
  }
  .modal-foot { display: flex; justify-content: flex-end; gap: 6px; padding-top: 2px; }
  .btn-ghost {
    background: transparent; border: 1px solid var(--border); color: var(--text-soft);
    border-radius: 8px; padding: 5px 11px; font-size: 12px; cursor: pointer;
  }
  .btn-ghost:hover { background: var(--surface-2); color: #fff; }
  .btn-primary {
    background: var(--accent); border: none; color: #fff;
    border-radius: 8px; padding: 5px 13px; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .btn-primary:hover { background: var(--accent-hover); }

  .drop-overlay {
    display: none;
    position: absolute;
    inset: 8px;
    background: rgba(15, 14, 21, 0.9);
    border: 1.5px dashed var(--accent);
    border-radius: 14px;
    z-index: 80;
    align-items: center;
    justify-content: center;
    flex-direction: column;
    gap: 6px;
    text-align: center;
    padding: 20px;
    pointer-events: none;
  }
  .drop-overlay.show { display: flex; }
  .drop-overlay strong { font-size: 14.5px; color: var(--accent-soft); }
  .drop-overlay span { font-size: 11.8px; color: var(--muted); }

  /* Messages Stream */
  .messages {
    flex: 1;
    overflow-y: auto;
    padding: 18px 16px 22px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .messages::-webkit-scrollbar { width: 5px; }
  .messages::-webkit-scrollbar-thumb { background: rgba(var(--accent-rgb), 0.24); border-radius: 99px; }
  .messages::-webkit-scrollbar-thumb:hover { background: rgba(var(--accent-rgb), 0.45); }
  .hidden-search { display: none !important; }

  /* Clean Minimal Welcome */
  .welcome {
    margin: auto 0;
    padding: 20px 10px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    text-align: center;
  }
  .welcome-logo {
    width: 34px;
    height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 11px;
    background: radial-gradient(circle at 30% 30%, rgba(var(--accent-rgb), 0.28), rgba(var(--accent-rgb), 0.08));
    border: 1px solid rgba(var(--accent-rgb), 0.34);
    box-shadow: 0 6px 20px rgba(var(--accent-rgb), 0.18);
  }
  .welcome-title {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 17px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--text);
  }
  .welcome-note {
    font-size: 11.2px;
    color: var(--muted);
    line-height: 1.5;
  }
  .welcome-note code {
    font-family: var(--mono);
    font-size: 10.6px;
    color: var(--accent-soft);
    background: rgba(var(--accent-rgb), 0.12);
    border: 1px solid rgba(var(--accent-rgb), 0.24);
    border-radius: 5px;
    padding: 1px 5px;
  }

  /* Live Plan Checklist Card & Interactive Ask-User Card */
  .plan-card {
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 11px;
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 12px;
  }
  .plan-hdr {
    font-size: 11px;
    font-weight: 600;
    color: var(--accent-soft);
    letter-spacing: 0.02em;
    text-transform: uppercase;
    margin-bottom: 2px;
  }
  .plan-step { display: flex; align-items: center; gap: 7px; color: var(--text-soft); }
  .plan-step.done { color: var(--ok); }
  .plan-step.in_progress { color: #fff; font-weight: 500; }
  .plan-step.failed { color: var(--err); }
  .plan-step.pending { color: var(--muted); }
  .ask-card {
    background: rgba(var(--accent-rgb), 0.12);
    border: 1px solid rgba(var(--accent-rgb), 0.42);
    border-radius: 11px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ask-q { font-size: 13px; font-weight: 600; color: var(--text); }
  .ask-opts { display: flex; flex-wrap: wrap; gap: 6px; }
  .ask-opt-btn {
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    color: var(--text);
    border-radius: 999px;
    padding: 5px 12px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: background 0.14s, border-color 0.14s, color 0.14s;
  }
  .ask-opt-btn:hover { background: var(--accent); border-color: var(--accent); color: #fff; }
  .ask-opt-btn:disabled { opacity: 0.45; cursor: default; }

  /* User Bubble */
  .user-row { display: flex; flex-direction: column; align-items: flex-end; gap: 5px; }
  .user-bubble {
    background: linear-gradient(180deg, rgba(var(--accent-rgb), 0.2), rgba(var(--accent-rgb), 0.12)), var(--surface-2);
    border: 1px solid rgba(var(--accent-rgb), 0.34);
    color: var(--text);
    border-radius: 13px 13px 4px 13px;
    padding: 8px 13px;
    max-width: 90%;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 13.3px;
  }
  .user-files { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
  .mini-chip {
    font-size: 10.6px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--accent-soft);
    border-radius: 5px;
    padding: 1px 6px;
  }

  /* Live Activity Timeline — Antigravity-Style Structured Focus, Thinking & Turn Progress */
  .live-timeline {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12.2px;
    color: var(--muted);
    background: rgba(255, 255, 255, 0.018);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 8px 10px;
  }
  .live-acc-hdr {
    display: flex;
    align-items: center;
    gap: 7px;
    cursor: pointer;
    user-select: none;
    color: var(--text);
    font-size: 12.2px;
    font-weight: 500;
    padding: 1px 0;
    width: 100%;
    transition: color 0.14s;
  }
  .live-acc-hdr:hover { color: #fff; }
  .live-acc-lbl {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .live-phase-pill {
    flex-shrink: 0;
    font-size: 10.4px;
    font-weight: 500;
    color: var(--accent-soft);
    background: rgba(var(--accent-rgb), 0.13);
    border: 1px solid rgba(var(--accent-rgb), 0.28);
    border-radius: 999px;
    padding: 1px 7px;
    font-variant-numeric: tabular-nums;
  }
  .live-task-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.2px;
    color: var(--muted);
    padding: 0 0 2px 20px;
  }
  .live-task-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .live-thought-strip {
    display: none;
    flex-direction: column;
    gap: 2px;
    margin: 2px 0 3px 20px;
    padding: 6px 9px;
    border-left: 2px solid rgba(var(--accent-rgb), 0.5);
    background: rgba(var(--accent-rgb), 0.055);
    border-radius: 0 6px 6px 0;
    font-size: 11.4px;
    line-height: 1.44;
    color: var(--text-soft);
  }
  .live-thought-strip.show { display: flex; }
  .live-thought-head {
    font-size: 11.2px;
    font-weight: 600;
    color: var(--accent-soft);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .live-thought-text {
    font-style: italic;
    color: var(--muted);
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .live-acc-body {
    display: none;
    flex-direction: column;
    gap: 4px;
    padding: 4px 0 2px 12px;
    border-left: 1px solid rgba(255, 255, 255, 0.08);
    margin-left: 5px;
  }
  .live-acc-body.open { display: flex; }
  .turn-block {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 2px 0;
  }
  .turn-hdr {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11.8px;
    font-weight: 500;
    color: var(--text-soft);
  }
  .turn-hdr.done { color: var(--text-soft); }
  .turn-check {
    color: var(--ok);
    font-size: 11.5px;
    font-weight: 700;
    width: 12px;
    text-align: center;
    flex-shrink: 0;
  }
  .turn-meta {
    font-size: 10.6px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    margin-left: auto;
    flex-shrink: 0;
  }
  .turn-items {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-left: 18px;
  }
  .act-line.failover-note {
    color: #fbbf24;
    font-size: 11.3px;
  }
  .cmd-detail-body {
    display: none;
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: 10.8px;
    line-height: 1.42;
    color: var(--text-soft);
    background: rgba(0, 0, 0, 0.24);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 8px;
    margin: 2px 0 4px 4px;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 120px;
    overflow-y: auto;
  }
  .cmd-detail-body.open { display: block; }
  .act-group-hdr {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    cursor: pointer;
    user-select: none;
    color: var(--text-soft);
    font-size: 12.2px;
    padding: 2px 0;
    width: fit-content;
  }
  .act-group-hdr:hover { color: #fff; }
  .act-group-list {
    display: none;
    flex-direction: column;
    gap: 4px;
    padding: 3px 0 3px 12px;
  }
  .act-group-list.open { display: flex; }
  .act-row {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .act-line {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--muted);
    font-size: 12px;
    cursor: default;
    width: fit-content;
    transition: color 0.12s;
  }
  .act-line.clickable { cursor: pointer; }
  .act-line.clickable:hover { color: var(--text); }
  .act-line.thought { color: #9c95b8; }
  .act-chev { font-size: 10px; opacity: 0.65; }
  .thought-body {
    display: none;
    font-size: 11.4px;
    line-height: 1.48;
    color: var(--text-soft);
    background: rgba(255, 255, 255, 0.025);
    border-left: 2px solid rgba(var(--accent-rgb), 0.42);
    padding: 5px 9px;
    margin: 2px 0 4px 4px;
    border-radius: 0 6px 6px 0;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 160px;
    overflow-y: auto;
  }
  .thought-body.open { display: block; }
  .bg-pill {
    display: none;
    align-items: center;
    gap: 4px;
    font-size: 10.6px;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid rgba(16, 185, 129, 0.38);
    background: rgba(16, 185, 129, 0.12);
    color: #6ee7b7;
    cursor: pointer;
  }
  .bg-pill.show { display: inline-flex; }
  .bg-pill:hover { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.45); color: #fca5a5; }
  .commit-row {
    display: none;
    align-items: center;
    gap: 5px;
    padding: 5px 8px;
    border-top: 1px solid var(--border);
    background: rgba(0, 0, 0, 0.16);
  }
  .commit-row.show { display: flex; }
  .commit-in {
    flex: 1;
    min-width: 0;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 6px;
    padding: 3px 7px;
    font-size: 11.5px;
    outline: none;
  }
  .commit-in:focus { border-color: var(--accent); }
  .live-timeline-legacy {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 9px 12px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 12px;
    color: var(--text-soft);
  }
  .live-step { display: flex; align-items: center; gap: 7px; }
  .live-step.done { color: var(--muted); }
  .live-step.active { color: var(--accent-soft); font-weight: 500; }
  .spinner {
    width: 11px; height: 11px;
    border: 1.8px solid rgba(var(--accent-rgb), 0.28);
    border-top-color: var(--accent-soft);
    border-radius: 50%;
    animation: spin 0.75s linear infinite;
    flex-shrink: 0;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Assistant Typography */
  .assistant-turn { display: flex; flex-direction: column; gap: 8px; }
  .worked-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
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
    border-radius: 9px;
    padding: 7px 10px;
    font-size: 11.6px;
    color: var(--text-soft);
    flex-direction: column;
    gap: 4px;
  }
  .worked-details.open { display: flex; }
  .worker-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 2px 0; }

  .md-body { color: var(--text); font-size: 13.6px; line-height: 1.66; word-break: break-word; }
  .md-body h1, .md-body h2, .md-body h3 { margin: 14px 0 6px; font-weight: 600; color: var(--text); line-height: 1.35; }
  .md-body h1 { font-size: 16px; }
  .md-body h2 { font-size: 14.6px; }
  .md-body h3 { font-size: 13.8px; color: var(--accent-soft); }
  .md-body p { margin: 5px 0 9px; }
  .md-body ul, .md-body ol { margin: 5px 0 9px; padding-left: 20px; }
  .md-body li { margin: 3.5px 0; }
  .md-body strong { color: #fff; font-weight: 600; }
  .md-body blockquote {
    margin: 8px 0;
    padding: 6px 12px;
    border-left: 2.5px solid var(--accent);
    background: rgba(var(--accent-rgb), 0.09);
    border-radius: 0 7px 7px 0;
    color: var(--text-soft);
  }
  .md-body code.inline {
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: 12px;
    background: var(--surface-2);
    color: var(--amber);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 5px;
    padding: 1px 5px;
  }
  .md-file-link {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: var(--link);
    font-weight: 500;
    cursor: pointer;
    text-decoration: none;
    border-radius: 4px;
    padding: 0 3px;
  }
  .md-file-link:hover { text-decoration: underline; background: rgba(124, 196, 255, 0.11); }

  .code-wrap { margin: 10px 0; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; background: rgba(0, 0, 0, 0.34); }
  .code-hdr {
    display: flex; justify-content: space-between; align-items: center;
    padding: 4px 10px; background: var(--surface); border-bottom: 1px solid var(--border-soft);
    font-size: 11px; color: var(--muted);
  }
  .code-acts { display: flex; align-items: center; gap: 4px; }
  .copy-btn {
    background: transparent; border: 1px solid var(--border); color: var(--text-soft);
    border-radius: 5px; padding: 1px 7px; font-size: 10.5px; cursor: pointer;
  }
  .copy-btn:hover { background: var(--surface-2); color: #fff; }
  .copy-btn.run { border-color: rgba(52, 211, 153, 0.4); color: var(--ok); }
  .copy-btn.apply { border-color: var(--border-strong); color: var(--accent-soft); }

  /* Per-User-Message Undo-to-this-point Checkpoint Controls */
  .user-actions {
    display: flex; align-items: center; justify-content: flex-end; gap: 6px;
    margin-top: 3px; opacity: 0.42; transition: opacity 0.14s ease;
  }
  .user-row:hover .user-actions, .user-actions.confirming { opacity: 1; }
  .undo-pt-btn {
    background: transparent; border: 1px solid transparent; color: var(--muted);
    border-radius: 6px; padding: 1px 6px; font-size: 10.6px; cursor: pointer;
  }
  .undo-pt-btn:hover { background: var(--surface-2); border-color: var(--border); color: var(--accent-soft); }
  .undo-pt-confirm {
    display: inline-flex; align-items: center; gap: 5px; font-size: 10.8px; color: var(--amber);
    background: var(--surface); border: 1px solid rgba(230, 190, 115, 0.35); border-radius: 7px; padding: 2px 7px;
  }
  .undo-pt-confirm button {
    background: var(--surface-2); border: 1px solid var(--border); color: var(--text);
    border-radius: 5px; padding: 1px 6px; font-size: 10.5px; cursor: pointer;
  }
  .undo-pt-confirm button.yes { background: rgba(248, 113, 113, 0.22); border-color: rgba(248, 113, 113, 0.5); color: #fecaca; }

  /* A1: Inline Review Changes Bar above Composer */
  .review-bar {
    display: none; flex-direction: column; margin-bottom: 6px;
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden;
  }
  .review-bar.show { display: flex; }
  .review-bar-hdr {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 5px 9px; font-size: 11.4px; cursor: pointer;
  }
  .review-bar-hdr:hover { background: var(--surface-2); }
  .review-bar-left { display: flex; align-items: center; gap: 6px; min-width: 0; font-weight: 500; }
  .review-bar-list { display: none; flex-direction: column; border-top: 1px solid var(--border-soft); max-height: 150px; overflow-y: auto; }
  .review-bar-list.open { display: flex; }
  .review-file-row {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 4px 9px; font-size: 11.3px; border-bottom: 1px solid var(--border-soft);
  }
  .review-file-row:last-child { border-bottom: none; }
  .review-file-row:hover { background: var(--surface-2); }
  .review-file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; color: var(--link); flex: 1; }
  .review-file-acts { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .rf-btn {
    background: var(--surface-2); border: 1px solid var(--border); color: var(--text-soft);
    border-radius: 5px; padding: 1px 6px; font-size: 10.4px; cursor: pointer;
  }
  .rf-btn:hover { border-color: var(--accent); color: #fff; }
  .rf-btn.primary { background: rgba(var(--accent-rgb), 0.24); border-color: rgba(var(--accent-rgb), 0.58); color: var(--accent-soft); font-weight: 500; }
  .rf-btn.primary:hover { background: rgba(var(--accent-rgb), 0.38); color: #fff; }
  .rf-btn.keep { color: #86efac; border-color: rgba(74,222,128,.35); }
  .rf-btn.keep:hover { background: rgba(74,222,128,.18); color: #bbf7d0; }
  .rf-status {
    display: inline-flex; align-items: center; justify-content: center;
    width: 15px; height: 15px; border-radius: 4px; font-size: 9.8px; font-weight: 700;
    font-family: "Cascadia Code", Consolas, monospace; flex-shrink: 0;
  }
  .rf-status.add { background: rgba(74,222,128,.16); color: #4ade80; }
  .rf-status.del { background: rgba(248,113,113,.16); color: #f87171; }
  .rf-status.mod { background: rgba(var(--accent-rgb), 0.2); color: var(--accent-soft); }
  .rf-btn.revert:hover { border-color: var(--err); color: #fecaca; }

  /* A2: Color-coded Role Chips */
  .role-chips { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-left: 5px; }
  .role-chip {
    font-size: 9.8px; font-weight: 600; padding: 0 5px; border-radius: 999px;
    border: 1px solid var(--border); text-transform: capitalize;
  }
  .role-chip.lead { color: #d8b4fe; border-color: rgba(168, 85, 247, 0.45); background: rgba(168, 85, 247, 0.14); }
  .role-chip.coder { color: #93c5fd; border-color: rgba(59, 130, 246, 0.45); background: rgba(59, 130, 246, 0.14); }
  .role-chip.reviewer { color: #fcd34d; border-color: rgba(245, 158, 11, 0.45); background: rgba(245, 158, 11, 0.14); }
  .role-chip.researcher { color: #6ee7b7; border-color: rgba(16, 185, 129, 0.45); background: rgba(16, 185, 129, 0.14); }
  .role-chip.tester, .role-chip.debugger { color: #fda4af; border-color: rgba(244, 63, 94, 0.45); background: rgba(244, 63, 94, 0.14); }
  .role-chip.architect { color: #67e8f9; border-color: rgba(6, 182, 212, 0.45); background: rgba(6, 182, 212, 0.14); }
  .exec-badge {
    display: inline-flex; align-items: center; gap: 4px;
    font-size: 10px; font-weight: 500; padding: 1px 7px; border-radius: 999px;
    border: 1px solid rgba(148, 163, 184, 0.25); background: rgba(148, 163, 184, 0.08);
    color: var(--text-soft); margin-left: 4px;
  }
  .exec-badge.gemini { color: #c4b5fd; border-color: rgba(167, 139, 250, 0.35); background: rgba(139, 92, 246, 0.12); }
  .exec-badge.claude { color: #fdba74; border-color: rgba(245, 158, 11, 0.35); background: rgba(245, 158, 11, 0.10); }
  .exec-badge.deepseek { color: #7dd3fc; border-color: rgba(56, 189, 248, 0.35); background: rgba(56, 189, 248, 0.10); }
  .step-log-line { font-size: 11px; color: var(--text-soft); padding: 2px 0; border-bottom: 1px dashed var(--border-soft); }
  .step-log-line:last-child { border-bottom: none; }

  /* B1-B3: Accent Swatches & Customization Toggles */
  .swatch-row { display: flex; align-items: center; gap: 6px; }
  .swatch-dot {
    width: 17px; height: 17px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0;
  }
  .swatch-dot.active { border-color: #fff; transform: scale(1.12); box-shadow: 0 0 0 1px rgba(255,255,255,0.4); }
  .accent-picker {
    width: 22px; height: 20px; border: 1px solid var(--border-strong); border-radius: 5px;
    background: var(--surface-2); padding: 1px; cursor: pointer;
  }
  .toolbar-checks { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
  .tb-check {
    display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--text-soft);
    background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; padding: 2px 7px; cursor: pointer;
  }
  .tb-check input { margin: 0; accent-color: var(--accent); }
  .code-wrap pre {
    margin: 0; padding: 10px 12px; overflow-x: auto;
    font-family: "Cascadia Code", Consolas, monospace; font-size: 12px; line-height: 1.54; color: #e2dff6;
  }
  .tok-kw { color: #c084fc; font-weight: 500; }
  .tok-str { color: #86efac; }
  .tok-num { color: #f59e0b; }
  .tok-cmt { color: #6c6782; font-style: italic; }

  .table-wrap {
    width: 100%;
    overflow-x: auto;
    margin: 10px 0;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: rgba(16, 14, 24, 0.55);
  }
  .md-body table { width: 100%; border-collapse: collapse; margin: 0; font-size: 12px; }
  .md-body th, .md-body td { border-bottom: 1px solid var(--border); border-right: 1px solid var(--border-soft); padding: 6px 9px; text-align: left; vertical-align: top; word-break: normal; overflow-wrap: break-word; }
  .md-body th:last-child, .md-body td:last-child { border-right: none; }
  .md-body tr:last-child td { border-bottom: none; }
  .md-body th { background: var(--surface); color: var(--accent-soft); font-weight: 600; white-space: nowrap; }
  .md-body td { min-width: 78px; }

  /* File Change Card & Approval Gate */
  .change-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; margin-top: 2px; }
  .change-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; }
  .change-left { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; color: var(--text-soft); cursor: pointer; user-select: none; min-width: 0; }
  .change-left:hover { color: #fff; }
  .diff-add { color: #4ade80; font-weight: 600; font-family: "Cascadia Code", Consolas, monospace; font-size: 11.6px; }
  .diff-del { color: #f87171; font-weight: 600; font-family: "Cascadia Code", Consolas, monospace; font-size: 11.6px; }
  .review-btn {
    background: var(--surface-2); border: 1px solid var(--border-strong); color: var(--text); border-radius: 7px;
    padding: 3.5px 10px; font-size: 11.8px; font-weight: 500; cursor: pointer;
    display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0;
  }
  .review-btn:hover { background: var(--surface-3); border-color: var(--accent); }
  .change-list { display: none; border-top: 1px solid var(--border-soft); padding: 5px 8px; flex-direction: column; gap: 3px; }
  .change-list.open { display: flex; }
  .change-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 6px; border-radius: 6px; font-size: 12px; cursor: pointer; }
  .change-item:hover { background: var(--surface-2); }
  .change-item-left { display: inline-flex; align-items: center; gap: 6px; min-width: 0; color: var(--link); }
  .change-item-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ext-badge {
    font-family: "Cascadia Code", Consolas, monospace; font-size: 9.5px; font-weight: 700;
    padding: 1px 4px; border-radius: 3px; background: rgba(230, 190, 115, 0.14); color: var(--amber); flex-shrink: 0;
  }

  .approval-card {
    background: rgba(var(--accent-rgb), 0.12);
    border: 1px solid rgba(var(--accent-rgb), 0.4);
    border-radius: 10px;
    padding: 8px 11px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }
  .approval-btns { display: flex; gap: 6px; flex-shrink: 0; }
  .btn-approve { background: #16a34a; color: #fff; border: none; border-radius: 6px; padding: 4px 10px; font-size: 11.8px; font-weight: 600; cursor: pointer; }
  .btn-approve:hover { background: #15803d; }
  .btn-discard { background: transparent; color: #fca5a5; border: 1px solid rgba(248, 113, 113, 0.4); border-radius: 6px; padding: 4px 9px; font-size: 11.8px; cursor: pointer; }
  .btn-discard:hover { background: rgba(248, 113, 113, 0.16); }

  .msg-footer { display: flex; align-items: center; gap: 3px; margin-top: 1px; color: var(--muted); font-size: 11.2px; opacity: 0.72; transition: opacity 0.15s; }
  .assistant-turn:hover .msg-footer { opacity: 1; }
  .foot-btn {
    background: transparent; border: 1px solid transparent; color: var(--muted);
    border-radius: 5px; padding: 2px 5px; font-size: 12px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .foot-btn:hover { background: var(--surface-2); color: var(--text); }
  .foot-time { margin-left: 4px; font-size: 10.8px; color: var(--muted); }

  .badge { font-size: 9.8px; font-weight: 700; padding: 1px 5px; border-radius: 4px; }
  .badge.ok { background: rgba(52, 211, 153, 0.14); color: var(--ok); }
  .badge.err { background: rgba(248, 113, 113, 0.14); color: var(--err); }
  .error-box {
    background: rgba(248, 113, 113, 0.08);
    border: 1px solid rgba(248, 113, 113, 0.32);
    color: #fecaca;
    border-radius: 9px;
    padding: 9px 11px;
    font-size: 12px;
  }

  /* Antigravity-Class Composer */
  .composer-wrap {
    padding: 8px 11px 11px;
    background: var(--bg);
    flex-shrink: 0;
    position: relative;
  }
  .composer-box {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 9px 11px 7px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
    transition: border-color 0.16s, box-shadow 0.16s;
  }
  .composer-box:focus-within {
    border-color: rgba(var(--accent-rgb), 0.6);
    box-shadow: 0 0 0 1px rgba(var(--accent-rgb), 0.22), 0 8px 26px rgba(0, 0, 0, 0.42);
  }
  .attached-row { display: none; flex-wrap: wrap; align-items: center; gap: 5px; }
  .attached-row.show { display: flex; }
  .att-count { font-size: 10.5px; color: var(--muted); }
  .att-chip {
    display: inline-flex; align-items: center; gap: 4px;
    background: var(--surface-2); border: 1px solid var(--border-strong); color: var(--accent-soft);
    border-radius: 6px; padding: 2px 6px; font-size: 11px;
  }
  .att-chip button { background: none; border: none; color: var(--muted); cursor: pointer; padding: 0 2px; font-size: 12px; }
  .att-chip button:hover { color: #fff; }

  .active-flags { display: none; align-items: center; gap: 6px; flex-wrap: wrap; }
  .active-flags.show { display: flex; }
  .queue-tray {
    display: none;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 6px;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 11px;
    padding: 7px 9px;
  }
  .queue-tray.show { display: flex; }
  .queue-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    font-weight: 600;
    color: var(--accent-soft);
  }
  .queue-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    background: var(--surface-2);
    border: 1px solid var(--border-soft);
    border-radius: 7px;
    padding: 4px 7px;
    font-size: 11.8px;
    color: var(--text-soft);
  }
  .queue-text {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 1;
    min-width: 0;
  }
  .queue-acts { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .q-btn {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text-soft);
    border-radius: 5px;
    padding: 1px 6px;
    font-size: 10.5px;
    cursor: pointer;
  }
  .q-btn:hover { background: var(--accent); border-color: var(--accent); color: #fff; }
  .q-btn.del:hover { background: #dc2626; border-color: #dc2626; }
  .flag-chip {
    display: inline-flex; align-items: center; gap: 4px;
    font-size: 10.5px; font-weight: 600; padding: 1.5px 7px; border-radius: 999px;
    background: rgba(230, 190, 115, 0.14); border: 1px solid rgba(230, 190, 115, 0.34); color: var(--amber);
    cursor: pointer;
  }
  /* v1.3.0 Antigravity-Style Visual Image Thumbnails (Composer & User Bubble + Lightbox) */
  .att-thumb-card {
    position: relative;
    width: 54px;
    height: 54px;
    border-radius: 10px;
    overflow: hidden;
    border: 1px solid var(--border-strong);
    background: var(--surface-2);
    flex-shrink: 0;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
    cursor: pointer;
  }
  .att-thumb-card img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .att-thumb-rm {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    border: 1px solid rgba(255, 255, 255, 0.22);
    background: rgba(12, 12, 16, 0.86);
    color: #fff;
    font-size: 12px;
    line-height: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
  }
  .att-thumb-rm:hover { background: #dc2626; border-color: #f87171; }
  .user-images {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    justify-content: flex-end;
    margin-bottom: 6px;
  }
  .user-img-thumb {
    width: 74px;
    height: 74px;
    border-radius: 10px;
    object-fit: cover;
    border: 1px solid var(--border-strong);
    cursor: zoom-in;
    transition: transform 0.14s ease, border-color 0.14s ease;
  }
  .user-img-thumb:hover { transform: scale(1.04); border-color: var(--accent); }
  .img-lightbox {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.9);
    display: none;
    align-items: center;
    justify-content: center;
    z-index: 9999;
    padding: 20px;
    cursor: zoom-out;
  }
  .img-lightbox.show { display: flex; }
  .img-lightbox img {
    max-width: 94vw;
    max-height: 90vh;
    border-radius: 12px;
    border: 1px solid var(--border-strong);
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.65);
  }

  textarea {
    width: 100%;
    min-height: 28px;
    max-height: 160px;
    resize: none;
    background: transparent;
    color: var(--text);
    border: none;
    outline: none;
    font-family: inherit;
    font-size: 13.3px;
    line-height: 1.48;
  }
  textarea::placeholder { color: var(--muted); }
  .verify-row { display: none; }
  .verify-row.show { display: flex; }
  .verify-in {
    width: 100%;
    background: var(--bg);
    color: var(--text-soft);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 4px 8px;
    font-size: 11.5px;
    outline: none;
  }
  .verify-in:focus { border-color: var(--accent); }

  /* Composer Bottom Controls Row with Custom Upward Popovers */
  .composer-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding-top: 2px;
  }
  .composer-left {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    min-width: 0;
    flex: 1;
  }
  .tool-btn {
    background: transparent;
    border: 1px solid transparent;
    color: var(--text-soft);
    border-radius: 7px;
    width: 25px;
    height: 25px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    transition: background 0.14s, color 0.14s;
  }
  .tool-btn:hover { background: var(--surface-2); color: #fff; }
  .tool-btn svg { width: 15px; height: 15px; stroke: currentColor; fill: none; stroke-width: 2; stroke-linecap: round; }

  .pop-anchor { position: relative; display: inline-flex; }
  .pill-trigger {
    background: transparent;
    color: var(--text-soft);
    border: 1px solid transparent;
    border-radius: 8px;
    height: 25px;
    padding: 0 7px;
    font-size: 11.6px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    transition: background 0.14s, border-color 0.14s, color 0.14s;
  }
  .pill-trigger:hover, .pill-trigger.open {
    background: var(--surface-2);
    border-color: var(--border);
    color: #fff;
  }
  .pill-trigger .chev {
    width: 11px;
    height: 11px;
    opacity: 0.65;
    flex-shrink: 0;
  }
  .pill-trigger.model-trigger {
    color: var(--text);
  }
  .sparkle-svg { width: 13px; height: 13px; flex-shrink: 0; }

  /* Antigravity-Style Floating Upward Popover Menu */
  .popover {
    display: none;
    position: absolute;
    bottom: calc(100% + 8px);
    left: 0;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    padding: 5px;
    z-index: 70;
    min-width: 156px;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.03);
    flex-direction: column;
    gap: 2px;
  }
  .popover.model-popover {
    width: 356px;
    max-width: calc(100vw - 20px);
    max-height: min(76vh, 560px);
    overflow-y: auto;
    scrollbar-width: thin;
    padding: 8px;
  }
  .prov-tabs {
    display: flex;
    gap: 4px;
    padding: 4px;
    margin: 4px 0 7px;
    border-radius: 9px;
    background: rgba(var(--text-rgb, 244, 244, 245), 0.04);
    border: 1px solid var(--border);
  }
  .prov-tab {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 1px;
    padding: 5px 7px;
    border: 1px solid transparent;
    border-radius: 7px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    font-size: 10.5px;
    text-align: left;
    min-width: 0;
  }
  .prov-tab.active {
    background: rgba(var(--accent-rgb), 0.16);
    border-color: rgba(var(--accent-rgb), 0.48);
    color: var(--text);
  }
  .prov-tab-top {
    display: flex;
    align-items: center;
    gap: 4px;
    font-weight: 600;
    font-size: 11px;
    width: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .prov-tab-status {
    font-size: 9.5px;
    opacity: 0.92;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .prov-tab-status.ok { color: #34d399; }
  .prov-tab-status.warn { color: #fbbf24; }
  .prov-tab-status.err { color: #f87171; }
  .model-card-grid {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 2px 0 6px;
  }
  .model-card {
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: rgba(var(--text-rgb, 244, 244, 245), 0.03);
    color: var(--text);
    text-align: left;
    cursor: pointer;
    transition: border-color 0.12s, background 0.12s;
    width: 100%;
    box-sizing: border-box;
  }
  .model-card-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1;
  }
  .model-card:hover {
    border-color: rgba(var(--accent-rgb), 0.55);
    background: rgba(var(--accent-rgb), 0.12);
  }
  .model-card.selected {
    border-color: rgba(var(--accent-rgb), 0.88);
    background: rgba(var(--accent-rgb), 0.22);
  }
  .model-card.locked { opacity: 0.65; }
  .model-card-head {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .model-card-name {
    font-size: 11.4px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 1;
  }
  .model-card-sub {
    font-size: 9.8px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .model-card-meta {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
    margin-top: 1px;
  }
  .popover.effort-popover { min-width: 158px; }
  .pop-section-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 7px 9px 3px;
    font-size: 10.2px;
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .pop-section-badge {
    font-size: 9.6px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    color: var(--text-soft);
    text-transform: none;
    letter-spacing: 0;
  }
  .pop-effort-bar {
    display: none;
    flex-direction: column;
    gap: 5px;
    margin: 5px 2px 3px;
    padding: 7px 8px;
    border-radius: 9px;
    background: rgba(var(--accent-rgb), 0.08);
    border: 1px solid rgba(var(--accent-rgb), 0.24);
  }
  .pop-effort-bar.show { display: flex; }
  .pop-effort-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 10.4px;
    color: var(--text-soft);
    font-weight: 600;
  }
  .pop-effort-pills { display: flex; flex-wrap: wrap; gap: 4px; }
  .pop-effort-pill {
    flex: 1 1 auto;
    text-align: center;
    padding: 3.5px 8px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text-soft);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
  }
  .pop-effort-pill:hover { color: #fff; border-color: var(--border-strong); }
  .pop-effort-pill.active {
    background: rgba(var(--accent-rgb), 0.28);
    border-color: var(--accent-soft);
    color: #fff;
    font-weight: 600;
  }
  .pop-eff-chip {
    font-size: 9.8px;
    color: var(--text-soft);
    background: rgba(255, 255, 255, 0.07);
    border-radius: 5px;
    padding: 1px 5px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .popover.show { display: flex; animation: popIn 0.12s ease-out; }
  @keyframes popIn {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .pop-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 5px 9px 6px;
    font-size: 11.2px;
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.01em;
  }
  .pop-refresh {
    background: transparent;
    border: none;
    color: var(--muted);
    cursor: pointer;
    padding: 2px;
    border-radius: 5px;
    display: inline-flex;
    align-items: center;
  }
  .pop-refresh:hover { background: var(--surface-2); color: #fff; }
  .pop-item {
    background: transparent;
    border: none;
    color: var(--text);
    text-align: left;
    padding: 7px 9px;
    border-radius: 8px;
    font-size: 12.4px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    transition: background 0.12s;
  }
  .pop-item:hover { background: rgba(var(--accent-rgb), 0.16); }
  .pop-item.selected { background: rgba(var(--accent-rgb), 0.24); }
  .pop-item-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .pop-item-stack { display: flex; flex-direction: column; gap: 1.5px; min-width: 0; flex: 1; }
  .pop-item-title-row { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; overflow: hidden; }
  .pop-item-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
  .pop-item-sub { font-size: 10.6px; color: var(--muted); font-weight: 400; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pop-tag {
    font-size: 9.8px;
    font-weight: 600;
    color: var(--accent-soft);
    background: rgba(var(--accent-rgb), 0.18);
    border: 1px solid rgba(var(--accent-rgb), 0.32);
    border-radius: 999px;
    padding: 1px 6px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .pop-check {
    width: 14px;
    height: 14px;
    color: var(--accent-soft);
    opacity: 0;
    flex-shrink: 0;
  }
  .pop-item.selected .pop-check { opacity: 1; }
  .pop-foot {
    margin-top: 3px;
    padding: 6px 9px 4px;
    border-top: 1px solid var(--border-soft);
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--muted);
  }

  .action-btn {
    width: 27px;
    height: 27px;
    border-radius: 50%;
    border: none;
    background: var(--accent);
    color: #fff;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    transition: background 0.14s, transform 0.12s;
  }
  .action-btn:hover { background: var(--accent-hover); }
  .action-btn:active { transform: scale(0.95); }
  .action-btn.stop { background: #dc2626; border-radius: 7px; }
  .action-btn.stop:hover { background: #b91c1c; }
  .action-btn svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 2.3; stroke-linecap: round; stroke-linejoin: round; }

  .artifact-card {
    background: linear-gradient(135deg, rgba(var(--accent-rgb), 0.14), var(--surface));
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    padding: 8px 11px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }
  .artifact-meta { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
  .artifact-title { color: var(--text); font-weight: 600; font-size: 12.2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .artifact-path { color: var(--muted); font-size: 10.6px; font-family: "Cascadia Code", Consolas, monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* Live Streaming Markdown & Thinking Pulse */
  .live-stream-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 10px 12px;
    font-size: 13px;
    line-height: 1.58;
    color: var(--text);
  }
  .live-thinking-bar {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 11.8px;
    color: var(--accent-soft);
    padding: 2px 0;
  }
  .stream-cursor {
    display: inline-block;
    width: 7px;
    height: 13px;
    margin-left: 3px;
    vertical-align: -2px;
    border-radius: 2px;
    background: var(--accent);
    animation: orbitBlink 0.9s steps(2, start) infinite;
  }
  @keyframes orbitBlink { to { opacity: 0.15; } }

  /* Plan Approval Gate Card */
  .plan-approval-card {
    background: linear-gradient(135deg, rgba(16, 185, 129, 0.11), rgba(var(--accent-rgb), 0.14));
    border: 1px solid rgba(52, 211, 153, 0.36);
    border-radius: 11px;
    padding: 9px 11px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 12px;
  }

  /* Floating @file / Slash Command Picker above Composer */
  .cmd-pop {
    display: none;
    position: absolute;
    bottom: calc(100% + 6px);
    left: 11px;
    right: 11px;
    max-height: 210px;
    overflow-y: auto;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 11px;
    padding: 4px;
    z-index: 80;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.68);
    flex-direction: column;
    gap: 1px;
  }
  .cmd-pop.show { display: flex; }
  .cmd-item {
    background: transparent;
    border: none;
    color: var(--text-soft);
    text-align: left;
    padding: 6px 9px;
    border-radius: 7px;
    font-size: 12px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .cmd-item:hover, .cmd-item.active { background: rgba(var(--accent-rgb), 0.24); color: #fff; }
  .cmd-item-main { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cmd-item-sub { font-size: 10.6px; color: var(--muted); flex-shrink: 0; max-width: 52%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  /* v4.0.0 Mức 1 Multi-Task Parallel Threads Bar (Sidebar) */
  .task-tabs-bar {
    display: none;
    align-items: center;
    gap: 4px;
    padding: 4px 8px;
    border-bottom: 1px solid var(--border);
    background: var(--surface);
    overflow-x: auto;
    scrollbar-width: none;
    flex-shrink: 0;
  }
  .task-tabs-bar.show { display: flex; }
  .task-tabs-bar::-webkit-scrollbar { display: none; }
  .task-tab {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 22px;
    max-width: 145px;
    padding: 0 7px;
    border-radius: 6px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--muted);
    font-size: 11px;
    cursor: pointer;
    flex-shrink: 0;
    transition: background .12s, color .12s, border-color .12s;
  }
  .task-tab:hover { background: var(--surface-2); color: var(--fg); }
  .task-tab.active {
    background: rgba(var(--accent-rgb), 0.16);
    border-color: rgba(var(--accent-rgb), 0.42);
    color: var(--fg);
    font-weight: 500;
  }
  .task-tab-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--muted);
    opacity: 0.65;
  }
  .task-tab-dot.running {
    background: var(--accent-soft);
    opacity: 1;
    box-shadow: 0 0 6px rgba(var(--accent-rgb), 0.75);
    animation: pulseDot 1.3s ease-in-out infinite;
  }
  .task-tab-dot.done { background: #34d399; opacity: 1; }
  .task-tab-dot.error { background: #f87171; opacity: 1; }
  @keyframes pulseDot { 0%, 100% { transform: scale(1); opacity: 1; } 50% { transform: scale(0.72); opacity: 0.45; } }
  .task-tab-lbl { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .task-tab-x {
    border: none;
    background: transparent;
    color: inherit;
    opacity: 0.55;
    font-size: 12px;
    line-height: 1;
    padding: 0 1px;
    cursor: pointer;
  }
  .task-tab-x:hover { opacity: 1; color: #f87171; }
  .task-tab-add {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 22px;
    padding: 0 7px;
    border-radius: 6px;
    border: 1px dashed var(--border);
    background: transparent;
    color: var(--muted);
    font-size: 11px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .task-tab-add:hover { border-color: var(--accent-soft); color: var(--fg); background: var(--surface-2); }
  .task-tabs-cap {
    margin-left: auto;
    font-size: 10px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
    padding-left: 4px;
  }
  .composer-right {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
  }
  .parallel-send-btn {
    display: none;
    align-items: center;
    justify-content: center;
    height: 26px;
    padding: 0 8px;
    border-radius: 999px;
    border: 1px solid rgba(var(--accent-rgb), 0.45);
    background: rgba(var(--accent-rgb), 0.16);
    color: var(--accent-soft);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
  }
  .parallel-send-btn.show { display: inline-flex; }
  .parallel-send-btn:hover { background: rgba(var(--accent-rgb), 0.3); color: #fff; }

  /* Responsive Narrow-Sidebar Safeguards (zero overlap/clipping down to 165px!) */
  @media (max-width: 315px) {
    .topbar { padding: 6px 6px; gap: 4px; }
    .top-left { gap: 5px; }
    .conv-title { display: none; }
    .icon-btn { width: 23px; height: 23px; }
    .icon-btn svg { width: 13.5px; height: 13.5px; }
    .quota-pill { min-width: 44px; height: 19px; flex-shrink: 0; }
    .qp-text { font-size: 10px; padding: 0 5px; }
    .ver-tag { font-size: 9.8px; padding: 1px 4px; }
    .composer-wrap { padding: 6px 7px 8px; }
    .composer-box { padding: 8px 8px 6px; border-radius: 12px; }
    .composer-left { gap: 2px 3px; }
    .tool-btn { width: 22px; height: 22px; }
    .pill-trigger { height: 23px; padding: 0 5px; font-size: 11px; gap: 2.5px; }
    .sparkle-svg { width: 11.5px; height: 11.5px; }
    .action-btn { width: 25px; height: 25px; }
  }
  @media (max-width: 270px) {
    #spawnWinBtn { display: none; }
    .top-left { overflow: visible; }
    .ver-tag { font-size: 9.2px; padding: 1px 3.5px; }
    #orchQuickBtn { display: none; }
    .pill-trigger { height: 22px; padding: 0 4px; font-size: 10.5px; gap: 2px; }
  }
  @media (max-width: 225px) {
    #historyBtn { display: none; }
    .ver-tag { display: none; }
  }
</style>
</head>
<body>
<svg width="0" height="0" style="position:absolute">
  <defs>
    <linearGradient id="gemGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#60a5fa"/>
      <stop offset="50%" stop-color="#a855f7"/>
      <stop offset="100%" stop-color="#34d399"/>
    </linearGradient>
  </defs>
</svg>
<div class="app">
  <div class="topbar">
    <div class="top-left">
      <span id="dot" class="dot" title="Connection status"></span>
      <button id="quotaPill" class="quota-pill" title="Average remaining quota (click to refresh)">
        <span id="qpFill" class="qp-fill"></span>
        <span id="qpText" class="qp-text">--%</span>
      </button>
      <span id="verTag" class="ver-tag">v4.1.0${winBadge}</span>
      <button id="bgPill" class="bg-pill" title="Active background processes (click to stop all)"></button>
      <span id="convTitle" class="conv-title"></span>
    </div>
    <div class="top-actions">
      <button class="icon-btn" id="newChatBtn" title="New Chat">
        <svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
      </button>
      <button class="icon-btn" id="spawnWinBtn" title="New Parallel Chat Window">
        <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/></svg>
      </button>
      <button class="icon-btn" id="historyBtn" title="History">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
      </button>
      <button class="icon-btn" id="settingsTopBtn" title="OrbitAgents Settings">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      </button>
      <button class="icon-btn" id="moreBtn" title="More">
        <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg>
      </button>
    </div>
  </div>
  <div id="taskTabsBar" class="task-tabs-bar"></div>

  <div id="moreMenu" class="more-menu">
    <button id="menuOrchCfg"><span>Orchestrator &amp; Models</span><span id="menuPolicyBadge" class="menu-pill">Auto</span></button>
    <button id="menuSkillsCfg"><span>Agent Skills Folder…</span><span id="menuSkillsBadge" class="menu-pill">7</span></button>
    <button id="menuMcpCfg"><span>External MCP Servers…</span></button>
    <button id="menuSmartQuota"><span>Quota Fallback</span><span id="menuSmartQuotaPill" class="menu-pill">ON</span></button>
    <button id="menuSafety"><span>Write Mode</span><span id="menuSafetyPill" class="menu-pill">Turbo</span></button>
    <button id="menuVerify"><span>Verify Command</span></button>
    <div class="more-sep"></div>
    <button id="menuSearch"><span>Search in Chat</span></button>
    <button id="menuFix"><span>Fix Diagnostics</span></button>
    <button id="menuExport"><span>Export Markdown</span></button>
    <button id="menuRefresh"><span>Refresh Status</span></button>
    <button id="menuClearHist"><span>Clear History</span></button>
    <div class="more-sep"></div>
    <div class="pop-hdr" style="padding:3px 9px;"><span id="menuVerNote">OrbitAgents v4.1.0</span></div>
  </div>

  <!-- Floating Orchestrator & Per-Profile Model Settings Popup -->
  <div id="orchModal" class="modal-backdrop">
    <div class="modal-card" id="orchModalCard">
      <div class="modal-hdr">
        <span class="modal-title">
          <svg class="sparkle-svg" viewBox="0 0 24 24"><path fill="url(#gemGrad)" d="M12 2c.7 5.2 4.8 9.3 10 10-5.2.7-9.3 4.8-10 10-.7-5.2-4.8-9.3-10-10 5.2-.7 9.3-4.8 10-10z"/></svg>
          OrbitAgents Settings
        </span>
        <button class="icon-btn" id="orchCloseBtn" title="Close">×</button>
      </div>

      <div class="modal-sec">
        <div class="modal-sec-hdr">
          <span>Chat &amp; Queue Behavior</span>
        </div>
        <div class="cfg-row">
          <span>When Sending While Busy</span>
          <div class="cfg-controls">
            <select id="cfgQueueMode" class="cfg-sel">
              <option value="queue">Queue (Wait &amp; Auto-Run)</option>
              <option value="direct">Direct (Interrupt &amp; Run)</option>
            </select>
          </div>
        </div>
        <div class="cfg-row">
          <span>File Write Mode</span>
          <div class="cfg-controls">
            <select id="cfgSafetyMode" class="cfg-sel">
              <option value="turbo">Turbo (Auto-Apply)</option>
              <option value="safe">Safe (Approve Diff)</option>
            </select>
          </div>
        </div>
        <div class="cfg-row">
          <span>Project Rules (<code>AGENTS.md</code>)</span>
          <div class="cfg-controls">
            <span id="cfgAgentsMdPill" class="menu-pill">Not set</span>
            <button id="cfgOpenAgentsMdBtn" class="btn-ghost" style="padding:3px 9px;font-size:11.4px;">Create…</button>
          </div>
        </div>
        <div class="cfg-row">
          <span>External MCP Servers</span>
          <button id="cfgOpenMcpBtn" class="btn-ghost" style="padding:3px 9px;font-size:11.4px;">Edit MCP JSON…</button>
        </div>
      </div>

      <div class="modal-sec" id="cfgSkillsSection">
        <div class="modal-sec-hdr">
          <span>Agent Skills Folder</span>
          <span id="cfgSkillsCountPill" class="menu-pill">7 skills</span>
        </div>
        <div class="cfg-note">Đặt nhiều skill (<code>&lt;tên&gt;/SKILL.md</code> hoặc <code>&lt;tên&gt;.md</code>) vào thư mục bên dưới rồi bấm <b>Nạp Skills</b> để agent dùng ngay cùng built-in skills.</div>
        <div class="cfg-row" style="gap:6px;flex-wrap:wrap;margin-top:4px;">
          <code id="cfgSkillsDirPath" title="Click để copy đường dẫn" style="flex:1;min-width:140px;font-size:10.8px;padding:4px 7px;border-radius:6px;border:1px solid var(--border);background:var(--surface-2);color:var(--fg);cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">C:\SubAgentsBridge\skills</code>
          <div class="cfg-controls" style="gap:5px;">
            <button id="cfgOpenSkillsDirBtn" type="button" class="btn-ghost" style="padding:3px 9px;font-size:11.2px;">Mở thư mục</button>
            <button id="cfgReloadSkillsBtn" type="button" class="btn-primary" style="padding:3px 10px;font-size:11.2px;">Nạp Skills</button>
          </div>
        </div>
        <div id="cfgSkillsToast" style="display:none;font-size:11px;color:#34d399;margin-top:4px;"></div>
        <div id="cfgSkillsList" style="margin-top:6px;max-height:132px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;"></div>
      </div>

      <div class="modal-sec">
        <div class="modal-sec-hdr">
          <span>Auto Orchestrator Policy</span>
        </div>
        <div class="cfg-row">
          <span>Orchestrator</span>
          <div class="cfg-controls">
            <select id="cfgOrchModel" class="cfg-sel">
              <option value="Neon">Neon</option>
              <option value="Helium">Helium</option>
              <option value="Carbon">Carbon</option>
              <option value="Auto">Auto (Fallback)</option>
            </select>
            <select id="cfgOrchEffort" class="cfg-sel">
              <option value="Low">Low</option>
              <option value="Medium">Med</option>
              <option value="High">High</option>
            </select>
          </div>
        </div>
        <div class="cfg-row">
          <span>Sub-Workers</span>
          <div class="cfg-controls">
            <select id="cfgWorkerModel" class="cfg-sel">
              <option value="Helium">Helium</option>
              <option value="Neon">Neon</option>
              <option value="Carbon">Carbon</option>
              <option value="Auto">Auto (Fallback)</option>
            </select>
            <select id="cfgWorkerEffort" class="cfg-sel">
              <option value="Low">Low</option>
              <option value="Medium">Med</option>
              <option value="High">High</option>
            </select>
          </div>
        </div>
        <div class="cfg-row">
          <span>Auto-Fallback (Pro → Fast → Auto)</span>
          <button id="cfgFallbackBtn" class="toggle-pill on">ON</button>
        </div>
        <div class="cfg-row">
          <span>Quota Auto-Reset Tracker (Optional)</span>
          <button id="cfgQuotaResetBtn" class="toggle-pill">OFF</button>
        </div>
        <div class="cfg-row">
          <span>Zero-DOM Turbo (Ultra-Low RAM)</span>
          <button id="cfgZeroDomBtn" class="toggle-pill on">ON</button>
        </div>
        <div class="cfg-row">
          <span>Adaptive Effort (Low for Tools &middot; Same Model)</span>
          <button id="cfgSmartEffortBtn" class="toggle-pill">OFF</button>
        </div>
        <div class="cfg-row">
          <span>Auto-Verify &amp; Self-Heal After Edits</span>
          <button id="cfgAutoVerifyBtn" class="toggle-pill on">ON</button>
        </div>
        <div class="cfg-row">
          <span>Command Safety Gate (Ask Destructive)</span>
          <button id="cfgSafeGateBtn" class="toggle-pill">OFF</button>
        </div>
        <div class="cfg-row">
          <span>Account Routing (Hybrid / Drain / RR)</span>
          <select id="cfgRoutingMode" class="cfg-sel">
            <option value="sticky_session">Sticky Session (Hybrid)</option>
            <option value="drain_one_by_one">Drain One-by-One</option>
            <option value="round_robin">Round-Robin</option>
          </select>
        </div>
        <div class="cfg-row">
          <span>Max Parallel Tasks (Multi-Task)</span>
          <select id="cfgMaxConcurrent" class="cfg-sel">
            <option value="0">Auto (Reserve 1 for Failover)</option>
            <option value="1">1 (Sequential)</option>
            <option value="2">2 Parallel</option>
            <option value="3">3 Parallel</option>
            <option value="4">4 Parallel</option>
            <option value="5">5 Parallel (Full Pool)</option>
            <option value="6">6 Parallel</option>
            <option value="8">8 Parallel</option>
          </select>
        </div>
        <div class="cfg-row">
          <span>True Stateless Turn Mode (API-like Context)</span>
          <button id="cfgStatelessBtn" class="toggle-pill on">ON</button>
        </div>
        <div class="cfg-row" style="gap:6px;flex-wrap:wrap;">
          <span>Auto-Compact Tokens (G / DS / C)</span>
          <span style="display:inline-flex;gap:4px;align-items:center;">
            <input id="cfgCompactGemini" type="number" min="16000" max="1000000" step="8000" value="512000" title="Gemini compaction threshold (tokens)" style="width:72px;font-size:11px;padding:2px 4px;border-radius:4px;border:1px solid var(--border);background:var(--surface-2);color:var(--text);" />
            <input id="cfgCompactDeepseek" type="number" min="16000" max="1000000" step="8000" value="256000" title="DeepSeek compaction threshold (tokens)" style="width:72px;font-size:11px;padding:2px 4px;border-radius:4px;border:1px solid var(--border);background:var(--surface-2);color:var(--text);" />
            <input id="cfgCompactClaude" type="number" min="16000" max="1000000" step="8000" value="128000" title="Claude compaction threshold (tokens)" style="width:72px;font-size:11px;padding:2px 4px;border-radius:4px;border:1px solid var(--border);background:var(--surface-2);color:var(--text);" />
          </span>
        </div>
      </div>

      <div class="modal-sec">
        <div class="modal-sec-hdr">
          <span>Appearance &amp; UI Customization</span>
        </div>
        <div class="cfg-row">
          <span>Theme</span>
          <select id="cfgTheme" class="cfg-sel">
            <option value="purple-onyx">Purple Onyx</option>
            <option value="obsidian-carbon">Obsidian Carbon</option>
            <option value="midnight-slate">Midnight Slate</option>
            <option value="emerald-noir">Emerald Noir</option>
            <option value="vscode-sync">Sync with VS Code</option>
          </select>
        </div>
        <div class="cfg-row">
          <span>Accent Color</span>
          <div id="cfgAccentSwatches" class="swatch-row">
            <button type="button" class="swatch-dot active" data-accent="#8b5cf6" style="background:#8b5cf6" title="Violet"></button>
            <button type="button" class="swatch-dot" data-accent="#6366f1" style="background:#6366f1" title="Indigo"></button>
            <button type="button" class="swatch-dot" data-accent="#10b981" style="background:#10b981" title="Emerald"></button>
            <button type="button" class="swatch-dot" data-accent="#06b6d4" style="background:#06b6d4" title="Cyan"></button>
            <button type="button" class="swatch-dot" data-accent="#f59e0b" style="background:#f59e0b" title="Amber"></button>
            <button type="button" class="swatch-dot" data-accent="#f43f5e" style="background:#f43f5e" title="Rose"></button>
            <input type="color" id="cfgAccentPicker" class="accent-picker" value="#8b5cf6" title="Custom Accent Color" />
          </div>
        </div>
        <div class="cfg-row">
          <span>Density &amp; Font</span>
          <div class="cfg-controls">
            <select id="cfgDensity" class="cfg-sel">
              <option value="comfortable">Comfortable</option>
              <option value="compact">Compact</option>
            </select>
            <select id="cfgFontSize" class="cfg-sel">
              <option value="12">12px</option>
              <option value="13">13px</option>
              <option value="13.5">13.5px</option>
              <option value="14">14px</option>
              <option value="15">15px</option>
            </select>
          </div>
        </div>
        <div class="cfg-row">
          <span>Streaming Style</span>
          <select id="cfgStreamMode" class="cfg-sel">
            <option value="turbo">Turbo (120fps+)</option>
            <option value="smooth">Smooth (60fps)</option>
            <option value="instant">Instant</option>
          </select>
        </div>
        <div class="toolbar-checks">
          <label class="tb-check"><input type="checkbox" id="cfgShowQuota" checked /> Quota</label>
          <label class="tb-check"><input type="checkbox" id="cfgShowSpawn" checked /> New Window</label>
          <label class="tb-check"><input type="checkbox" id="cfgShowVersion" checked /> Version</label>
          <label class="tb-check"><input type="checkbox" id="cfgShowVerify" /> Verify Bar</label>
          <label class="tb-check"><input type="checkbox" id="cfgNotifyComplete" checked /> Notify on Complete</label>
          <label class="tb-check"><input type="checkbox" id="cfgNotifySound" checked /> Chime Sound</label>
        </div>
      </div>

      <div class="modal-sec">
        <div class="modal-sec-hdr">
          <span>Profile Model Mode</span>
          <button id="cfgManualToggle" class="toggle-pill">Auto (All)</button>
        </div>
        <div class="cfg-note">Auto (All): every profile follows the policy above. Manual: pick Model + Effort individually per Chrome profile.</div>
        <div id="manualSlotList" class="manual-slot-list" style="display:none;"></div>
      </div>

      <div class="modal-foot">
        <button id="orchCancelBtn" class="btn-ghost">Cancel</button>
        <button id="orchSaveBtn" class="btn-primary">Save &amp; Sync</button>
      </div>
    </div>
  </div>

  <div id="searchBar" class="search-bar">
    <input id="searchInput" placeholder="Filter messages..." />
    <button class="icon-btn" id="searchClose" title="Close">×</button>
  </div>

  <div id="historyDrawer" class="history-drawer"></div>

  <div id="dropOverlay" class="drop-overlay">
    <strong>Drop files to attach</strong>
    <span>Up to 10 files (Code, PDF, Images, Office, Audio, Video)</span>
  </div>

  <div id="messages" class="messages">
    <div id="welcome" class="welcome">
      <div class="welcome-logo">
        <svg width="20" height="20" viewBox="0 0 24 24"><path fill="url(#gemGrad)" d="M12 2c.7 5.2 4.8 9.3 10 10-5.2.7-9.3 4.8-10 10-.7-5.2-4.8-9.3-10-10 5.2-.7 9.3-4.8 10-10z"/></svg>
      </div>
      <div class="welcome-title">OrbitAgents</div>
      <div class="welcome-note">Auto-loads <code>AGENTS.md</code> · <code>.agent/skills</code> · External MCP · Type <code>@</code> or <code>/</code></div>
    </div>
  </div>

  <div class="composer-wrap">
    <div id="cmdPop" class="cmd-pop"></div>
    <div id="reviewChangesBar" class="review-bar"></div>
    <div id="queueTray" class="queue-tray"></div>
    <div class="composer-box">
      <div id="attachedRow" class="attached-row"></div>
      <div id="activeFlags" class="active-flags"></div>
      <textarea id="prompt" rows="1" placeholder="Ask anything... (@file, /plan, /fix)"></textarea>
      <div id="verifyRow" class="verify-row">
        <input id="verifyCmd" class="verify-in" placeholder="Verify command (e.g. npm test, cargo check)" />
      </div>
      <div class="composer-footer">
        <div class="composer-left">
          <button id="attachBtn" class="tool-btn" title="Attach files (max 10)">
            <svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
          </button>

          <!-- Session Mode: Chat (Task mode retired in v3.6.2 to prevent 100s+ remote VM hangs) -->
          <div class="pop-anchor" style="display:none;">
            <button id="sessionModeBtn" class="pill-trigger" title="Gemini Mode">
              <span id="sessionModeLabel">Chat</span>
              <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M6 9l6 6 6-6"/></svg>
            </button>
            <div id="sessionModePop" class="popover">
              <button class="pop-item selected" data-session-mode="chat">
                <span>Chat</span>
                <svg class="pop-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6L9 17l-5-5"/></svg>
              </button>
              <button class="pop-item" data-session-mode="task">
                <span>Task</span>
                <svg class="pop-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6L9 17l-5-5"/></svg>
              </button>
            </div>
          </div>

          <!-- Unified Antigravity-Style Model Picker (Orchestrator merged in + direct Fallback toggle!) -->
          <div class="pop-anchor">
            <button id="modelBtn" class="pill-trigger model-trigger" title="Select Model or Orchestrator">
              <svg class="sparkle-svg" viewBox="0 0 24 24"><path fill="url(#gemGrad)" d="M12 2c.7 5.2 4.8 9.3 10 10-5.2.7-9.3 4.8-10 10-.7-5.2-4.8-9.3-10-10 5.2-.7 9.3-4.8 10-10z"/></svg>
              <span id="modelLabel">Orchestrator</span>
              <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M6 9l6 6 6-6"/></svg>
            </button>
            <div id="modelPop" class="popover model-popover">
              <div class="pop-hdr">
                <span>Model → Effort</span>
                <button id="popRefreshBtn" class="pop-refresh" title="Refresh Models &amp; Quota">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/></svg>
                </button>
              </div>
              <button class="pop-item selected" data-model="Orchestrator">
                <div class="pop-item-stack">
                  <div class="pop-item-title-row">
                    <svg class="sparkle-svg" viewBox="0 0 24 24" fill="none" stroke="var(--accent-soft)" stroke-width="2"><circle cx="12" cy="12" r="3"/><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="12" cy="20" r="2"/><path d="M6.7 7.5 10 10.2M17.3 7.5 14 10.2M12 15v3"/></svg>
                    <span class="pop-item-name">Orchestrator</span>
                    <span class="pop-tag">Multi</span>
                  </div>
                  <span id="popOrchHint" class="pop-item-sub">Lead: Neon High · Worker: Helium High</span>
                </div>
                <svg class="pop-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6L9 17l-5-5"/></svg>
              </button>
              <div id="popDynamicModels"></div>
              <div id="popEffortStrip" class="pop-effort-bar"></div>
              <div class="more-sep"></div>
              <button class="pop-item" id="popToggleFallback">
                <div class="pop-item-stack">
                  <span>Auto-Fallback</span>
                  <span class="pop-item-sub">Pro → Fast → Auto</span>
                </div>
                <span id="popFallbackPill" class="menu-pill">ON</span>
              </button>
              <button class="pop-item" id="popOpenOrchSettings">
                <div class="pop-item-stack"><span>Configure Orchestrator &amp; Profiles…</span></div>
              </button>
              <div class="pop-foot">
                <span>Model Quota</span>
                <span id="popQuotaNote">--%</span>
              </div>
            </div>
          </div>

          <!-- Separate Effort Pill (shown only for Direct 4 Neon / 4 Hydrogen) -->
          <div class="pop-anchor" id="effortAnchor">
            <button id="effortBtn" class="pill-trigger" title="Thinking Effort">
              <span id="effortLabel">Med</span>
              <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M6 9l6 6 6-6"/></svg>
            </button>
            <div id="effortPop" class="popover effort-popover">
              <button class="pop-item" data-effort="Low">
                <span>Low</span>
                <svg class="pop-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6L9 17l-5-5"/></svg>
              </button>
              <button class="pop-item selected" data-effort="Medium">
                <span>Medium</span>
                <svg class="pop-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6L9 17l-5-5"/></svg>
              </button>
              <button class="pop-item" data-effort="High">
                <span>High</span>
                <svg class="pop-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6L9 17l-5-5"/></svg>
              </button>
            </div>
          </div>

          <!-- Orchestrator Settings shortcut right in Composer (Fallback kept cleanly inside Model popover & Settings) -->
          <button id="orchQuickBtn" class="tool-btn" title="Orchestrator &amp; Per-Profile Model Settings">
            <svg viewBox="0 0 24 24" style="width:13.5px;height:13.5px;"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
        </div>

        <div class="composer-right">
          <button id="parallelSendBtn" class="parallel-send-btn" title="Run this prompt right now in a new parallel task thread">⚡ Parallel</button>
          <button id="actionBtn" class="action-btn" title="Send (Enter)">
            <svg id="actionIcon" viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
          </button>
        </div>
      </div>
    </div>
  </div>
</div>

<script>
  const vscode = acquireVsCodeApi();
  const messagesEl = document.getElementById("messages");
  const promptEl = document.getElementById("prompt");
  const actionBtn = document.getElementById("actionBtn");
  const actionIcon = document.getElementById("actionIcon");
  const verifyEl = document.getElementById("verifyCmd");
  const verifyRow = document.getElementById("verifyRow");
  const attachBtn = document.getElementById("attachBtn");
  const attachedRow = document.getElementById("attachedRow");
  const activeFlags = document.getElementById("activeFlags");
  const dotEl = document.getElementById("dot");
  const convTitleEl = document.getElementById("convTitle");
  const verTag = document.getElementById("verTag");
  const dropOverlay = document.getElementById("dropOverlay");
  const historyBtn = document.getElementById("historyBtn");
  const historyDrawer = document.getElementById("historyDrawer");
  const searchBar = document.getElementById("searchBar");
  const searchInput = document.getElementById("searchInput");
  const moreBtn = document.getElementById("moreBtn");
  const moreMenu = document.getElementById("moreMenu");
  const menuSafetyPill = document.getElementById("menuSafetyPill");
  const menuSmartQuotaPill = document.getElementById("menuSmartQuotaPill");
  const cfgAgentsMdPill = document.getElementById("cfgAgentsMdPill");
  const cfgOpenAgentsMdBtn = document.getElementById("cfgOpenAgentsMdBtn");
  const cfgSkillsSection = document.getElementById("cfgSkillsSection");
  const cfgSkillsCountPill = document.getElementById("cfgSkillsCountPill");
  const cfgSkillsDirPath = document.getElementById("cfgSkillsDirPath");
  const cfgOpenSkillsDirBtn = document.getElementById("cfgOpenSkillsDirBtn");
  const cfgReloadSkillsBtn = document.getElementById("cfgReloadSkillsBtn");
  const cfgSkillsToast = document.getElementById("cfgSkillsToast");
  const cfgSkillsList = document.getElementById("cfgSkillsList");
  const menuSkillsCfg = document.getElementById("menuSkillsCfg");
  const menuSkillsBadge = document.getElementById("menuSkillsBadge");
  const menuPolicyBadge = document.getElementById("menuPolicyBadge");
  const menuVerNote = document.getElementById("menuVerNote");
  const popOrchHint = document.getElementById("popOrchHint");
  const orchQuickBtn = document.getElementById("orchQuickBtn");
  const orchModal = document.getElementById("orchModal");
  const cfgOrchModel = document.getElementById("cfgOrchModel");
  const cfgOrchEffort = document.getElementById("cfgOrchEffort");
  const cfgWorkerModel = document.getElementById("cfgWorkerModel");
  const cfgWorkerEffort = document.getElementById("cfgWorkerEffort");
  const cfgFallbackBtn = document.getElementById("cfgFallbackBtn");
  const cfgManualToggle = document.getElementById("cfgManualToggle");
  const manualSlotList = document.getElementById("manualSlotList");
  const quotaPill = document.getElementById("quotaPill");
  const qpFill = document.getElementById("qpFill");
  const qpText = document.getElementById("qpText");
  const popQuotaNote = document.getElementById("popQuotaNote");

  const popDynamicModels = document.getElementById("popDynamicModels");
  const popEffortStrip = document.getElementById("popEffortStrip");
  const SPARKLE_SVG = '<svg class="sparkle-svg" viewBox="0 0 24 24"><path fill="url(#gemGrad)" d="M12 2c.7 5.2 4.8 9.3 10 10-5.2.7-9.3 4.8-10 10-.7-5.2-4.8-9.3-10-10 5.2-.7 9.3-4.8 10-10z"/></svg>';
  const CLAUDE_SVG = '<svg class="sparkle-svg" viewBox="0 0 24 24" fill="none" stroke="#e07a5f" stroke-width="2.1" stroke-linecap="round"><path d="M12 3v18M4.2 7.5l15.6 9M19.8 7.5 4.2 16.5"/></svg>';
  const DEEPSEEK_SVG = '<svg class="sparkle-svg" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 15c2.5-3 6-4.5 9.5-4.5 3 0 5.5 1.2 8.5 3.5-2 3-5.2 5-9.5 5C7 19 4.5 17.4 3 15z"/><path d="M14 10.5c.8-2.2 2.4-3.7 4.5-4.5-.2 2.1.4 3.5 1.5 4.8"/><circle cx="8.5" cy="14" r="0.9" fill="#60a5fa"/></svg>';
  const ORCH_SVG = '<svg class="sparkle-svg" viewBox="0 0 24 24" fill="none" stroke="var(--accent-soft)" stroke-width="2"><circle cx="12" cy="12" r="3"/><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="12" cy="20" r="2"/><path d="M6.7 7.5 10 10.2M17.3 7.5 14 10.2M12 15v3"/></svg>';
  function providerIconSvg(prov) {
    if (prov === "claude") return CLAUDE_SVG;
    if (prov === "deepseek") return DEEPSEEK_SVG;
    if (prov === "orchestrator") return ORCH_SVG;
    return SPARKLE_SVG;
  }
  const CHECK_SVG = '<svg class="pop-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6L9 17l-5-5"/></svg>';
  const DEFAULT_AVAILABLE_MODELS = [
    { id: "gemini:pro", provider: "gemini", name: "Neon", display_name: "Neon", subtitle: "Deeper analysis", tier: "pro", supports_effort: true, efforts: ["Low", "Medium", "High"], aliases: ["4 Neon", "Neon", "Deeper analysis"] },
    { id: "gemini:fast", provider: "gemini", name: "Helium", display_name: "Helium", subtitle: "Everyday help", tier: "fast", supports_effort: true, efforts: ["Low", "Medium", "High"], aliases: ["Helium", "4 Hydrogen", "Hydrogen", "Everyday help"] },
    { id: "gemini:ultra", provider: "gemini", name: "Carbon", display_name: "Carbon", subtitle: "Code & complex", tier: "ultra", supports_effort: false, efforts: [], aliases: ["4 Carbon", "Carbon"] },
    { id: "gemini:auto", provider: "gemini", name: "Auto", display_name: "Auto", subtitle: "Adapts to your needs", tier: "auto", supports_effort: false, efforts: [], aliases: ["Auto", "Gemini Auto", "Tự động"] },
  ];
  let availableModels = DEFAULT_AVAILABLE_MODELS.slice();
  let availableProviders = [{ id: "gemini", display_name: "Google Gemini" }];
  let effortByModel = {};
  let lastStatusRenderSig = "";

  function stripEffortTagJs(raw) {
    return String(raw || "")
      .replace(/\\s*\\((?:minimal|low|medium|med|high|x-?high|extra\\s*high|max|extended|standard|tối\\s*thiểu|thấp|trung bình|cao|cực\\s*cao|tối\\s*đa)\\)\\s*$/i, "")
      .replace(/\\s+(?:minimal|low|medium|med|high|x-?high|max|extended|standard|thấp|trung bình|cao)\\s*$/i, "")
      .trim();
  }

  function normalizeEffortLabelJs(raw) {
    const low = String(raw || "").toLowerCase().trim();
    if (!low) return "";
    if (low === "xhigh" || low === "x-high" || low === "extra high" || low === "cực cao") return "XHigh";
    if (low === "minimal" || low === "tối thiểu") return "Minimal";
    if (low === "max" || low === "tối đa") return "Max";
    if (low === "extended" || low === "extended thinking") return "Extended";
    if (low === "standard") return "Standard";
    if (low === "low" || low === "thấp") return "Low";
    if (low === "med" || low === "medium" || low === "trung bình") return "Medium";
    if (low === "high" || low === "cao") return "High";
    return String(raw || "").trim();
  }

  function resolveSemanticTierJs(raw) {
    const low = String(raw || "").toLowerCase().trim();
    if (!low) return "custom";
    if (/(helium|\\bheli\\b|hydrogen|everyday|trợ giúp hằng ngày|hỗ trợ hằng ngày|hàng ngày|flash)/i.test(low)) return "fast";
    if (/(neon|deeper|phân tích chuyên sâu|phân tích sâu|2\\.5 pro)/i.test(low)) return "pro";
    if (/(carbon|code & complex|\\bultra\\b)/i.test(low)) return "ultra";
    if (low === "auto" || low === "gemini auto" || low === "tự động" || low.startsWith("auto ") || low.startsWith("tự động ")) return "auto";
    return "custom";
  }

  function inferProviderFromModelJs(raw) {
    const low = String(raw || "").toLowerCase();
    if (/(claude|sonnet|opus|haiku|fable)/i.test(low)) return "claude";
    if (/(deepseek|deepthink|\\br1\\b|\\bv3\\b)/i.test(low)) return "deepseek";
    return "gemini";
  }

  function resolveCatalogModel(raw) {
    const base = stripEffortTagJs(raw)
      .replace(/\\s*\\((?:search|web\\s*search|standard)\\)\\s*$/i, "")
      .trim();
    if (!base) return null;
    const low = base.toLowerCase();
    let hit = availableModels.find((m) => String(m.name || "").toLowerCase() === low || String(m.id || "").toLowerCase() === low);
    if (hit) return hit;
    hit = availableModels.find((m) => Array.isArray(m.aliases) && m.aliases.some((a) => String(a).toLowerCase() === low));
    if (hit) return hit;
    const tier = resolveSemanticTierJs(base);
    const reqProv = inferProviderFromModelJs(base);
    if (tier !== "custom" && reqProv === "gemini") {
      hit = availableModels.find((m) => m.tier === tier && m.provider === "gemini") || availableModels.find((m) => m.tier === tier && m.provider !== "claude" && m.provider !== "deepseek");
      if (hit) return hit;
    }
    return null;
  }

  function canonicalCatalogName(raw) {
    const hit = resolveCatalogModel(raw);
    return hit ? hit.name : stripEffortTagJs(raw);
  }

  function canonicalModelMemoryKeyJs(raw) {
    const base = stripEffortTagJs(raw);
    if (!modelSupportsEffort(base)) return "";
    const prov = inferProviderFromModelJs(base);
    if (prov === "gemini") {
      const tier = resolveSemanticTierJs(base);
      if (tier === "fast") return "gemini:fast";
      if (tier === "pro") return "gemini:pro";
      return base.toLowerCase();
    }
    const hit = resolveCatalogModel(base);
    if (hit && hit.id) return String(hit.id).toLowerCase();
    return base.toLowerCase();
  }

  function getModelEfforts(raw) {
    const hit = resolveCatalogModel(raw);
    if (hit) {
      if (!hit.supports_effort) return [];
      if (Array.isArray(hit.efforts) && hit.efforts.length > 0) return hit.efforts.slice();
      if (hit.provider === "claude") {
        if (String(hit.name || "").toLowerCase().includes("haiku")) return [];
        if (String(hit.name || "").toLowerCase().includes("opus") || hit.tier === "ultra") {
          return ["Low", "Medium", "High", "Max"];
        }
        return ["Low", "Medium", "High"];
      }
      if (hit.provider === "deepseek") return [];
      return ["Low", "Medium", "High"];
    }
    const low = String(raw || "").toLowerCase();
    if (low.includes("deepseek") || low.includes("haiku")) return [];
    const tier = resolveSemanticTierJs(raw);
    if (tier === "auto" || tier === "ultra") return [];
    if (low.includes("opus")) return ["Low", "Medium", "High", "Max"];
    if (tier === "fast" || tier === "pro" || low.includes("claude") || low.includes("sonnet")) {
      return ["Low", "Medium", "High"];
    }
    return [];
  }

  function modelSupportsEffort(raw) {
    return getModelEfforts(raw).length > 0;
  }

  function resolveStickyEffortForModel(modelName, explicitPreferred) {
    const allowed = getModelEfforts(modelName);
    if (allowed.length === 0) return "";
    const key = canonicalModelMemoryKeyJs(modelName);
    const saved = normalizeEffortLabelJs(explicitPreferred || effortByModel[key] || "");
    if (saved) {
      const hit = allowed.find((x) => String(x).toLowerCase() === saved.toLowerCase());
      if (hit) return hit;
    }
    if (allowed.includes("Medium")) return "Medium";
    if (allowed.includes("Extended")) return "Extended";
    return allowed[0];
  }

  function rememberEffortForModel(modelName, effort) {
    const norm = normalizeEffortLabelJs(effort);
    const allowed = getModelEfforts(modelName);
    const key = canonicalModelMemoryKeyJs(modelName);
    if (!key || !norm || allowed.length === 0) return;
    const matched = allowed.find((x) => String(x).toLowerCase() === norm.toLowerCase());
    if (!matched) return;
    if (effortByModel[key] !== matched) {
      effortByModel = { ...effortByModel, [key]: matched };
      uiPrefs = { ...uiPrefs, effortByModel };
      vscode.postMessage({ type: "saveUiPrefs", prefs: { effortByModel } });
    }
  }

  function formatProviderPrefix(prov) {
    if (prov === "claude") return "Claude";
    if (prov === "deepseek") return "DeepSeek";
    if (prov === "chatgpt") return "ChatGPT";
    if (prov === "gemini") return "Gemini";
    return prov || "AI";
  }

  function providerSectionTitle(prov) {
    if (prov === "gemini") return "Google Gemini";
    if (prov === "claude") return "Anthropic Claude";
    if (prov === "deepseek") return "DeepSeek Chat";
    if (prov === "chatgpt") return "OpenAI ChatGPT";
    return prov || "Other Models";
  }

  function shortModelBadge(m) {
    if (m.locked) return "Upgrade";
    if (m.tier === "ultra") return "Ultra";
    if (m.tier === "auto") return "Auto";
    if (m.provider === "deepseek" && m.tier === "pro") return "Reasoning";
    if (m.provider === "deepseek") return "Chat";
    if (m.tier === "pro") return "Pro";
    if (m.tier === "fast") return "Fast";
    return "";
  }

  function renderEffortSelectors() {
    const activeTarget = agentMode === "orchestrator" ? orchModel : selectedModel;
    const allowed = agentMode === "orchestrator" || sessionMode === "task" ? [] : getModelEfforts(activeTarget);
    if (popEffortStrip) {
      popEffortStrip.innerHTML = "";
      const activeObj = resolveCatalogModel(activeTarget);
      const belongsToTab = !activeObj || activeObj.provider === activeModelTab;
      if (allowed.length > 0 && belongsToTab) {
        popEffortStrip.classList.add("show");
        const hdr = document.createElement("div");
        hdr.className = "pop-effort-hdr";
        const curObj = resolveCatalogModel(activeTarget);
        const effTitle =
          curObj && curObj.provider === "deepseek"
            ? "Web Search · " + canonicalCatalogName(activeTarget)
            : curObj && curObj.provider === "claude"
              ? "Claude Effort · " + canonicalCatalogName(activeTarget)
              : "Thinking Effort · " + canonicalCatalogName(activeTarget);
        hdr.innerHTML =
          "<span>" + escHtml(effTitle) + "</span>" +
          '<span class="pop-section-badge">' + escHtml(allowed.length + " levels") + "</span>";
        const pills = document.createElement("div");
        pills.className = "pop-effort-pills";
        allowed.forEach((lvl) => {
          const p = document.createElement("button");
          p.type = "button";
          p.className = "pop-effort-pill" + (selectedEffort.toLowerCase() === lvl.toLowerCase() ? " active" : "");
          p.textContent = lvl;
          p.onclick = (e) => {
            e.stopPropagation();
            selectedEffort = lvl;
            rememberEffortForModel(selectedModel, lvl);
            pushModelConfig();
          };
          pills.appendChild(p);
        });
        popEffortStrip.appendChild(hdr);
        popEffortStrip.appendChild(pills);
      } else {
        popEffortStrip.classList.remove("show");
      }
    }
    if (effortPop) {
      effortPop.innerHTML = "";
      allowed.forEach((lvl) => {
        const b = document.createElement("button");
        b.className = "pop-item" + (selectedEffort.toLowerCase() === lvl.toLowerCase() ? " selected" : "");
        b.setAttribute("data-effort", lvl);
        b.innerHTML = "<span>" + escHtml(lvl) + "</span>" + CHECK_SVG;
        b.onclick = (e) => {
          e.stopPropagation();
          selectedEffort = lvl;
          rememberEffortForModel(selectedModel, lvl);
          pushModelConfig();
          closeAllPopovers();
        };
        effortPop.appendChild(b);
      });
    }
  }

  let activeModelTab = "gemini";

  function computeProviderLiveStatus(pid, caps) {
    const matrix = (caps && caps.provider_matrix) || {};
    let bestPct = null;
    let sawAny = false;
    let sawUsable = false;
    let sawExhausted = false;
    let req1hTotal = 0;
    Object.values(matrix).forEach((perSlot) => {
      const pa = perSlot && perSlot[pid];
      if (!pa) return;
      sawAny = true;
      const m = pa.meter || {};
      if (typeof m.requests_last_1h === "number") req1hTotal += m.requests_last_1h;
      const isExh =
        pa.auth_status === "RATE_LIMITED" ||
        (typeof m.session_remaining_percent === "number" && m.session_remaining_percent <= 0);
      if (isExh) {
        sawExhausted = true;
      } else {
        sawUsable = true;
        if (typeof m.session_remaining_percent === "number") {
          bestPct = bestPct === null ? m.session_remaining_percent : Math.max(bestPct, m.session_remaining_percent);
        }
      }
    });
    if (bestPct !== null) {
      const p = Math.max(0, Math.min(100, Math.round(bestPct)));
      return { text: p + "% còn lại", cls: p <= 20 ? "warn" : "ok" };
    }
    if (sawExhausted && !sawUsable) {
      return { text: "Hết chạy được", cls: "err" };
    }
    if (sawAny || pid === "deepseek") {
      return { text: req1hTotal > 0 ? "Dùng được · " + req1hTotal + "/h" : "Vẫn dùng được", cls: "ok" };
    }
    return { text: "Vẫn dùng được", cls: "ok" };
  }

  function renderDynamicModels(caps) {
    if (caps && Array.isArray(caps.available_models) && caps.available_models.length > 0) {
      availableModels = caps.available_models;
    }
    if (caps && Array.isArray(caps.providers) && caps.providers.length > 0) {
      availableProviders = caps.providers;
    }
    const filtered = availableModels.filter((m) => {
      if (sessionMode === "task" && m.provider === "gemini" && m.tier === "ultra") return false;
      if (m.provider === "claude") {
        const nl = String(m.name || "").toLowerCase();
        if (nl.includes("opens in new tab") || nl.includes("more models") || nl.includes("for complex work") || nl === "effort") return false;
      }
      return true;
    });

    if (popDynamicModels) {
      popDynamicModels.innerHTML = "";
      const provOrder = ["gemini", "claude", "deepseek"];
      const grouped = new Map();
      filtered.forEach((m) => {
        const pid = m.provider || "gemini";
        if (pid === "chatgpt") return;
        if (!grouped.has(pid)) grouped.set(pid, []);
        grouped.get(pid).push(m);
      });
      const orderedProvs = Array.from(grouped.keys()).sort((a, b) => {
        const ia = provOrder.indexOf(a);
        const ib = provOrder.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
      });
      if (orderedProvs.length > 0 && !grouped.has(activeModelTab)) {
        const curModelObj = resolveCatalogModel(selectedModel);
        activeModelTab = (curModelObj && grouped.has(curModelObj.provider)) ? curModelObj.provider : orderedProvs[0];
      }

      const tabStrip = document.createElement("div");
      tabStrip.className = "prov-tabs";
      const popTabStatusShort = (pid, caps) => {
        const st = computeProviderLiveStatus(pid, caps);
        if (st.cls === "err") return { text: "Hết lượt", cls: "err" };
        const mPct = st.text.match(/^(\d+%)/);
        if (mPct) return { text: mPct[1], cls: st.cls };
        if (st.text.includes("/h")) return { text: st.text.replace("Dùng được · ", ""), cls: "ok" };
        return { text: "Sẵn sàng", cls: "ok" };
      };
      orderedProvs.forEach((pid) => {
        const st = popTabStatusShort(pid, caps);
        const fullSt = computeProviderLiveStatus(pid, caps);
        const tab = document.createElement("button");
        tab.type = "button";
        tab.title = fullSt.text;
        tab.className = "prov-tab" + (pid === activeModelTab ? " active" : "");
        tab.innerHTML =
          '<div class="prov-tab-top">' + providerIconSvg(pid) + "<span>" + escHtml(formatProviderPrefix(pid)) + "</span></div>" +
          '<div class="prov-tab-status ' + st.cls + '">' + escHtml(st.text) + "</div>";
        tab.onclick = (e) => {
          e.stopPropagation();
          activeModelTab = pid;
          renderDynamicModels(caps);
          renderEffortSelectors();
        };
        tabStrip.appendChild(tab);
      });
      popDynamicModels.appendChild(tabStrip);

      const grid = document.createElement("div");
      grid.className = "model-card-grid";
      const activeModels = grouped.get(activeModelTab) || [];
      activeModels.forEach((m) => {
        const card = document.createElement("button");
        card.type = "button";
        const isSel = agentMode !== "orchestrator" && canonicalCatalogName(selectedModel).toLowerCase() === String(m.name || "").toLowerCase();
        card.className = "model-card" + (isSel ? " selected" : "") + (m.locked ? " locked" : "");
        card.setAttribute("data-model", m.name);
        const badge = shortModelBadge(m);
        const tagHtml = badge ? '<span class="pop-tag">' + escHtml(badge) + "</span>" : "";
        const mEfforts = getModelEfforts(m.name);
        const rememberedEff = mEfforts.length > 0 ? resolveStickyEffortForModel(m.name) : "";
        const effChip = rememberedEff ? '<span class="pop-eff-chip">' + escHtml(rememberedEff === "Medium" ? "Med" : rememberedEff) + "</span>" : "";
        const subText = m.subtitle || (activeModelTab === "deepseek" ? "DeepThink / Search" : "");
        card.innerHTML =
          '<div class="model-card-main">' +
          '<div class="model-card-head">' + providerIconSvg(activeModelTab) + '<span class="model-card-name">' + escHtml(m.display_name || m.name) + "</span></div>" +
          (subText ? '<div class="model-card-sub">' + escHtml(subText) + "</div>" : "") +
          "</div>" +
          '<div class="model-card-meta">' + tagHtml + effChip + "</div>";
        card.onclick = (e) => {
          e.stopPropagation();
          agentMode = "single";
          uiAgentModeInitialized = true;
          if (activeModelTab === "deepseek") {
            const hadSearch = /\\(Search\\)/i.test(String(selectedModel || ""));
            selectedModel = hadSearch && !/\\(Search\\)/i.test(String(m.name || "")) ? m.name + " (Search)" : m.name;
          } else {
            selectedModel = m.name;
            const restored = resolveStickyEffortForModel(m.name);
            if (restored) {
              selectedEffort = restored;
              rememberEffortForModel(m.name, restored);
            }
          }
          pushModelConfig();
          renderDynamicModels(caps);
        };
        grid.appendChild(card);
      });
      popDynamicModels.appendChild(grid);

      // Dedicated DeepSeek Web Search toggle bar matching chat.deepseek.com composer pills
      if (activeModelTab === "deepseek") {
        const dsBar = document.createElement("div");
        dsBar.className = "pop-effort-bar show";
        const searchOn = /\(Search\)/i.test(String(selectedModel || ""));
        dsBar.innerHTML =
          '<div class="pop-effort-hdr"><span>DeepSeek Composer Toggles</span><span class="pop-section-badge">chat.deepseek.com</span></div>' +
          '<div class="pop-effort-pills">' +
          '<button type="button" class="pop-effort-pill' + (/r1/i.test(String(selectedModel || "")) ? " active" : "") + '" id="dsDeepThinkPill">DeepThink (R1)</button>' +
          '<button type="button" class="pop-effort-pill' + (searchOn ? " active" : "") + '" id="dsSearchPill">Search</button>' +
          "</div>";
        popDynamicModels.appendChild(dsBar);
        const dtPill = dsBar.querySelector("#dsDeepThinkPill");
        const srchPill = dsBar.querySelector("#dsSearchPill");
        if (dtPill) {
          dtPill.onclick = (e) => {
            e.stopPropagation();
            const isR1 = /r1/i.test(String(selectedModel || ""));
            const base = isR1 ? "DeepSeek V3" : "DeepSeek R1";
            agentMode = "single";
            selectedModel = searchOn ? base + " (Search)" : base;
            pushModelConfig();
            renderDynamicModels(caps);
          };
        }
        if (srchPill) {
          srchPill.onclick = (e) => {
            e.stopPropagation();
            const base = /r1/i.test(String(selectedModel || "")) ? "DeepSeek R1" : "DeepSeek V3";
            agentMode = "single";
            selectedModel = searchOn ? base : base + " (Search)";
            pushModelConfig();
            renderDynamicModels(caps);
          };
        }
      }
    }

    const rebuildSelect = (selEl, currentVal, isWorker) => {
      if (!selEl) return;
      const list = isWorker
        ? filtered.slice().sort((a, b) => (a.tier === "fast" ? -1 : b.tier === "fast" ? 1 : 0))
        : filtered;
      const resolvedCur = canonicalCatalogName(currentVal);
      const sig = list.map((m) => m.name + ":" + (m.display_name || "")).join("|") + "::" + resolvedCur;
      if (selEl.getAttribute("data-render-sig") === sig) return;
      selEl.setAttribute("data-render-sig", sig);
      selEl.innerHTML = "";
      let foundCur = false;
      list.forEach((m) => {
        const opt = document.createElement("option");
        opt.value = m.name;
        const prefix = availableProviders.length > 1 ? "[" + formatProviderPrefix(m.provider) + "] " : "";
        opt.textContent = prefix + (m.display_name || m.name) + (m.subtitle && m.tier === "auto" ? " (Fallback)" : "");
        if (m.name.toLowerCase() === resolvedCur.toLowerCase()) {
          opt.selected = true;
          foundCur = true;
        }
        selEl.appendChild(opt);
      });
      if (!foundCur && resolvedCur) {
        const opt = document.createElement("option");
        opt.value = resolvedCur;
        opt.textContent = resolvedCur;
        opt.selected = true;
        selEl.appendChild(opt);
      }
    };
    rebuildSelect(cfgOrchModel, orchModel, false);
    rebuildSelect(cfgWorkerModel, workerModel, true);
    renderEffortSelectors();
  }

  let agentMode = "orchestrator"; // "orchestrator" | "single"
  let uiAgentModeInitialized = false;
  let sessionMode = "chat";       // "chat" | "task"
  let selectedModel = "Neon";
  let selectedEffort = "Medium";  // "Low" | "Medium" | "High"
  let safetyMode = "turbo";       // "turbo" | "safe"
  let smartQuotaEnabled = true;
  let orchModel = "Neon";
  let orchEffort = "High";
  let workerModel = "Helium";
  let workerEffort = "Medium";
  let manualSlotModels = false;
  let slotModelOverrides = {};
  let draftManualMode = false;
  let draftFallback = true;
  let modelSyncLockUntil = 0;
  let contextPct = 0;
  let lastCaps = null;
  let isBusy = false;
  let liveTimelineEl = null;

  const sessionModeBtn = document.getElementById("sessionModeBtn");
  const sessionModePop = document.getElementById("sessionModePop");
  const sessionModeLabel = document.getElementById("sessionModeLabel");
  const modelBtn = document.getElementById("modelBtn");
  const modelPop = document.getElementById("modelPop");
  const modelLabel = document.getElementById("modelLabel");
  const effortAnchor = document.getElementById("effortAnchor");
  const effortBtn = document.getElementById("effortBtn");
  const effortPop = document.getElementById("effortPop");
  const effortLabel = document.getElementById("effortLabel");
  const popToggleFallback = document.getElementById("popToggleFallback");
  const popFallbackPill = document.getElementById("popFallbackPill");
  const reviewChangesBar = document.getElementById("reviewChangesBar");
  const cfgQuotaResetBtn = document.getElementById("cfgQuotaResetBtn");
  const cfgZeroDomBtn = document.getElementById("cfgZeroDomBtn");
  const cfgStatelessBtn = document.getElementById("cfgStatelessBtn");
  const cfgRoutingMode = document.getElementById("cfgRoutingMode");
  const cfgMaxConcurrent = document.getElementById("cfgMaxConcurrent");
  const taskTabsBar = document.getElementById("taskTabsBar");
  const parallelSendBtn = document.getElementById("parallelSendBtn");
  const cfgCompactGemini = document.getElementById("cfgCompactGemini");
  const cfgCompactDeepseek = document.getElementById("cfgCompactDeepseek");
  const cfgCompactClaude = document.getElementById("cfgCompactClaude");
  const cfgSmartEffortBtn = document.getElementById("cfgSmartEffortBtn");
  const cfgAutoVerifyBtn = document.getElementById("cfgAutoVerifyBtn");
  const cfgSafeGateBtn = document.getElementById("cfgSafeGateBtn");
  const bgPill = document.getElementById("bgPill");
  const cfgTheme = document.getElementById("cfgTheme");
  const cfgAccentSwatches = document.getElementById("cfgAccentSwatches");
  const cfgAccentPicker = document.getElementById("cfgAccentPicker");
  const cfgDensity = document.getElementById("cfgDensity");
  const cfgFontSize = document.getElementById("cfgFontSize");
  const cfgStreamMode = document.getElementById("cfgStreamMode");
  const cfgShowQuota = document.getElementById("cfgShowQuota");
  const cfgShowSpawn = document.getElementById("cfgShowSpawn");
  const cfgShowVersion = document.getElementById("cfgShowVersion");
  const cfgShowVerify = document.getElementById("cfgShowVerify");
  const cfgNotifyComplete = document.getElementById("cfgNotifyComplete");
  const cfgNotifySound = document.getElementById("cfgNotifySound");

  let quotaAutoResetEnabled = false;
  let draftQuotaReset = false;
  let autoVerifyEnabled = true;
  let draftAutoVerify = true;
  let zeroDomEnabled = true;
  let draftZeroDom = true;
  let statelessTurnEnabled = true;
  let draftStatelessTurn = true;
  let routingMode = "sticky_session";
  let maxConcurrentTasks = 0;
  let compactThresholds = { gemini: 512000, deepseek: 256000, claude: 128000 };
  let smartEffortEnabled = false;
  let draftSmartEffort = false;
  let safeCmdGateEnabled = false;
  let draftSafeCmdGate = false;
  let customSlashCommands = [];
  let uiPrefs = {
    theme: "purple-onyx",
    accent: "#8b5cf6",
    density: "comfortable",
    fontSize: 13.5,
    streamMode: "turbo",
    showQuota: true,
    showSpawn: true,
    showVersion: true,
    showVerify: false,
  };
  let draftAccent = "#8b5cf6";
  let sessionDiffsMap = new Map();

  function parseHexRgb(hex) {
    const raw = String(hex || "").trim().replace(/^#/, "");
    const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
    if (!/^[0-9a-fA-F]{6}$/.test(full)) return [139, 92, 246];
    return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
  }
  function rgbToHex(r, g, b) {
    const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
    return "#" + c(r) + c(g) + c(b);
  }
  function applyUiPrefs(next, previewOnly) {
    const target = { ...uiPrefs, ...(next || {}) };
    if (!previewOnly) uiPrefs = target;
    const theme = target.theme || "purple-onyx";
    document.documentElement.setAttribute("data-theme", theme);
    document.body.setAttribute("data-theme", theme);
    document.body.setAttribute("data-density", target.density || "comfortable");
    document.documentElement.style.setProperty("--chat-font-size", (target.fontSize || 13.5) + "px");
    const accentHex = target.accent || "#8b5cf6";
    const [r, g, b] = parseHexRgb(accentHex);
    const hoverHex = rgbToHex(r * 0.84, g * 0.84, b * 0.84);
    const softHex = rgbToHex(r + (255 - r) * 0.48, g + (255 - g) * 0.48, b + (255 - b) * 0.48);
    document.documentElement.style.setProperty("--accent", accentHex);
    document.documentElement.style.setProperty("--accent-rgb", r + ", " + g + ", " + b);
    document.documentElement.style.setProperty("--accent-hover", hoverHex);
    document.documentElement.style.setProperty("--accent-soft", softHex);
    document.documentElement.style.setProperty("--border", "rgba(" + r + ", " + g + ", " + b + ", 0.22)");
    document.documentElement.style.setProperty("--border-strong", "rgba(" + r + ", " + g + ", " + b + ", 0.44)");
    // Neutralize purple surface base when user picks a non-purple accent on default theme!
    const isPurpleAccent = accentHex.toLowerCase() === "#8b5cf6" || accentHex.toLowerCase() === "#7c3aed" || accentHex.toLowerCase() === "#a855f7";
    if (theme === "purple-onyx" && !isPurpleAccent) {
      document.documentElement.style.setProperty("--bg", "#0e0e11");
      document.documentElement.style.setProperty("--surface", "#16161a");
      document.documentElement.style.setProperty("--surface-2", "#1e1e24");
      document.documentElement.style.setProperty("--surface-3", "#282830");
      document.documentElement.style.setProperty("--text", "#f2f2f5");
      document.documentElement.style.setProperty("--text-soft", "#b4b4c0");
      document.documentElement.style.setProperty("--muted", "#7b7b89");
    } else {
      ["--bg", "--surface", "--surface-2", "--surface-3", "--text", "--text-soft", "--muted"].forEach((k) => {
        document.documentElement.style.removeProperty(k);
      });
    }
    document.body.classList.toggle("hide-quota", target.showQuota === false);
    document.body.classList.toggle("hide-spawn", target.showSpawn === false);
    document.body.classList.toggle("hide-version", target.showVersion === false);
    if (typeof verifyRow !== "undefined" && verifyRow) {
      verifyRow.classList.toggle("show", Boolean(target.showVerify));
    }
  }

  let reviewListExpanded = true;
  function renderReviewChangesBar() {
    if (!reviewChangesBar) return;
    const diffs = Array.from(sessionDiffsMap.values());
    reviewChangesBar.innerHTML = "";
    reviewChangesBar.classList.toggle("show", diffs.length > 0);
    if (diffs.length === 0) return;

    const totalAdd = diffs.reduce((a, d) => a + (d.added_lines || 0), 0);
    const totalDel = diffs.reduce((a, d) => a + (d.removed_lines || 0), 0);

    const hdr = document.createElement("div");
    hdr.className = "review-bar-hdr";
    const left = document.createElement("div");
    left.className = "review-bar-left";
    left.innerHTML =
      "<span>" + diffs.length + (diffs.length === 1 ? " file changed" : " files changed") + "</span>" +
      '<span class="diff-add">+' + totalAdd + "</span>" +
      '<span class="diff-del">-' + totalDel + "</span>" +
      '<span class="chev">' + (reviewListExpanded ? "▾" : "▸") + "</span>";
    const hdrRight = document.createElement("div");
    hdrRight.style.display = "inline-flex";
    hdrRight.style.gap = "4px";
    hdrRight.style.flexWrap = "wrap";

    const reviewAllB = document.createElement("button");
    reviewAllB.className = "rf-btn primary";
    reviewAllB.textContent = "Review All";
    reviewAllB.title = "Open all changed files in one scrollable VS Code Multi-File Diff tab";
    reviewAllB.onclick = (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: "reviewFiles", files: diffs });
    };

    const keepAllB = document.createElement("button");
    keepAllB.className = "rf-btn keep";
    keepAllB.textContent = "Keep All";
    keepAllB.title = "Accept all changes and close review bar";
    keepAllB.onclick = (e) => {
      e.stopPropagation();
      sessionDiffsMap.clear();
      renderReviewChangesBar();
      vscode.postMessage({ type: "resolveReviewDiffs", all: true });
    };

    const undoAllB = document.createElement("button");
    undoAllB.className = "rf-btn revert";
    undoAllB.textContent = "Undo All";
    undoAllB.title = "Revert all modified/created/deleted files back to before OrbitAgents edited them";
    undoAllB.onclick = (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: "revertAllFiles", diffs });
    };

    const commitToggleB = document.createElement("button");
    commitToggleB.className = "rf-btn";
    commitToggleB.textContent = "Commit";
    commitToggleB.title = "Quick Git Commit all current changes";

    hdrRight.appendChild(reviewAllB);
    hdrRight.appendChild(keepAllB);
    hdrRight.appendChild(undoAllB);
    hdrRight.appendChild(commitToggleB);
    hdr.appendChild(left);
    hdr.appendChild(hdrRight);

    const commitRow = document.createElement("div");
    commitRow.className = "commit-row";
    const commitIn = document.createElement("input");
    commitIn.className = "commit-in";
    commitIn.placeholder = "Commit message…";
    commitIn.value = "Update " + diffs.slice(0, 3).map((d) => d.path.split("/").pop()).join(", ");
    const commitGo = document.createElement("button");
    commitGo.className = "rf-btn primary";
    commitGo.textContent = "Commit ✓";
    commitGo.onclick = () => {
      commitGo.disabled = true;
      commitGo.textContent = "…";
      vscode.postMessage({ type: "quickGitCommit", message: commitIn.value });
    };
    commitIn.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commitGo.click();
      }
    });
    commitRow.appendChild(commitIn);
    commitRow.appendChild(commitGo);
    commitToggleB.onclick = (e) => {
      e.stopPropagation();
      const on = commitRow.classList.toggle("show");
      if (on) commitIn.focus();
    };

    const list = document.createElement("div");
    list.className = "review-bar-list" + (reviewListExpanded ? " open" : "");
    hdr.onclick = () => {
      reviewListExpanded = !reviewListExpanded;
      list.classList.toggle("open", reviewListExpanded);
      const ch = left.querySelector(".chev");
      if (ch) ch.textContent = reviewListExpanded ? "▾" : "▸";
    };

    diffs.forEach((d) => {
      const row = document.createElement("div");
      row.className = "review-file-row";
      const isDel = (d.removed_lines || 0) > 0 && (d.added_lines || 0) === 0 && !d.current_exists && d.op === "-";
      const isAdd = (d.added_lines || 0) > 0 && (d.removed_lines || 0) === 0 && !d.backup_file_abs;
      const stBadge = document.createElement("span");
      stBadge.className = "rf-status " + (isDel || (d.removed_lines > 0 && d.added_lines === 0 && d.backup_file_abs && !d.current_file_abs) ? "del" : isAdd ? "add" : "mod");
      stBadge.textContent = stBadge.classList.contains("del") ? "−" : stBadge.classList.contains("add") ? "+" : "M";

      const dispPath = String(d.path || "").replace(/^_abs\\/([A-Za-z])\\//, "$1:/");
      const nm = document.createElement("span");
      nm.className = "review-file-name";
      nm.textContent = dispPath;
      nm.title = "Open Diff: " + dispPath;
      nm.onclick = () => vscode.postMessage({ type: "openNativeDiff", diff: d });

      const acts = document.createElement("div");
      acts.className = "review-file-acts";
      acts.innerHTML = '<span class="diff-add">+' + (d.added_lines || 0) + '</span><span class="diff-del">-' + (d.removed_lines || 0) + "</span>";
      const keepB = document.createElement("button");
      keepB.className = "rf-btn keep";
      keepB.textContent = "✓";
      keepB.title = "Keep " + d.path;
      keepB.onclick = (e) => {
        e.stopPropagation();
        sessionDiffsMap.delete(d.path);
        renderReviewChangesBar();
        vscode.postMessage({ type: "resolveReviewDiffs", paths: [d.path] });
      };
      const revB = document.createElement("button");
      revB.className = "rf-btn revert";
      revB.textContent = "↩";
      revB.title = "Undo changes to " + d.path;
      revB.onclick = (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: "revertSingleFile", backupId: d.backup_id, path: d.path });
      };
      acts.appendChild(keepB);
      acts.appendChild(revB);

      row.appendChild(stBadge);
      row.appendChild(nm);
      row.appendChild(acts);
      list.appendChild(row);
    });

    reviewChangesBar.appendChild(hdr);
    reviewChangesBar.appendChild(commitRow);
    reviewChangesBar.appendChild(list);
  }

  function ingestTurnDiffs(diffs) {
    if (!Array.isArray(diffs)) return;
    diffs.forEach((d) => {
      if (d && d.path) {
        if (!sessionDiffsMap.has(d.path)) {
          sessionDiffsMap.set(d.path, d);
        } else {
          const prev = sessionDiffsMap.get(d.path);
          sessionDiffsMap.set(d.path, {
            ...d,
            backup_id: prev.backup_id || d.backup_id,
            backup_file_abs: prev.backup_file_abs || d.backup_file_abs,
          });
        }
      }
    });
    renderReviewChangesBar();
  }

  const ALL_POPS = [
    [sessionModeBtn, sessionModePop],
    [modelBtn, modelPop],
    [effortBtn, effortPop],
  ];

  function closeAllPopovers(exceptPop = null) {
    moreMenu.classList.remove("show");
    if (exceptPop !== historyDrawer) {
      historyDrawer.classList.remove("show");
      historyBtn.classList.remove("active");
    }
    ALL_POPS.forEach(([btn, pop]) => {
      if (pop !== exceptPop) {
        pop.classList.remove("show");
        btn.classList.remove("open");
      }
    });
  }

  function wirePopoverToggle(btn, pop) {
    btn.onclick = (e) => {
      e.stopPropagation();
      const willOpen = !pop.classList.contains("show");
      closeAllPopovers(willOpen ? pop : null);
      pop.style.left = "0";
      pop.style.right = "auto";
      pop.classList.toggle("show", willOpen);
      btn.classList.toggle("open", willOpen);
      if (willOpen) {
        const rect = pop.getBoundingClientRect();
        if (rect.right > window.innerWidth - 8) {
          pop.style.left = "auto";
          pop.style.right = "0";
          const r2 = pop.getBoundingClientRect();
          if (r2.left < 8) {
            pop.style.right = (r2.left - 8) + "px";
          }
        }
      }
    };
  }
  ALL_POPS.forEach(([b, p]) => wirePopoverToggle(b, p));

  document.addEventListener("click", () => closeAllPopovers());
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAllPopovers();
      orchModal.classList.remove("show");
    }
  });

  function syncControlLabels() {
    sessionModeLabel.textContent = sessionMode === "task" ? "Task" : "Chat";
    sessionModePop.querySelectorAll("[data-session-mode]").forEach((el) => {
      el.classList.toggle("selected", el.getAttribute("data-session-mode") === sessionMode);
    });

    if (sessionMode === "task" && resolveSemanticTierJs(selectedModel) === "ultra") {
      selectedModel = canonicalCatalogName("Neon");
    }
    renderDynamicModels(lastCaps);
    const activePickerValue = agentMode === "orchestrator" ? "Orchestrator" : canonicalCatalogName(selectedModel);
    const activeCat = resolveCatalogModel(selectedModel);
    const activeProv = agentMode === "orchestrator" ? "orchestrator" : ((activeCat && activeCat.provider) || inferProviderFromModelJs(selectedModel));
    modelLabel.textContent = activePickerValue;
    if (modelBtn) {
      const iconHost = modelBtn.querySelector(".sparkle-svg");
      if (iconHost) iconHost.outerHTML = providerIconSvg(activeProv);
    }
    modelPop.querySelectorAll("[data-model]").forEach((el) => {
      const dm = el.getAttribute("data-model") || "";
      el.classList.toggle("selected", dm === activePickerValue || (agentMode !== "orchestrator" && dm.toLowerCase() === activePickerValue.toLowerCase()));
    });

    const allowedEfforts =
      agentMode === "orchestrator" || sessionMode === "task"
        ? []
        : getModelEfforts(selectedModel);
    if (allowedEfforts.length > 0) {
      selectedEffort = resolveStickyEffortForModel(selectedModel, selectedEffort);
    }
    effortAnchor.style.display = allowedEfforts.length === 0 ? "none" : "inline-flex";
    effortLabel.textContent = selectedEffort === "Medium" ? "Med" : (selectedEffort || "Med");
    renderEffortSelectors();
  }

  function pushModelConfig() {
    modelSyncLockUntil = Date.now() + 2800;
    uiAgentModeInitialized = true;
    syncControlLabels();
    syncOrchSummaryBadges();
    if (lastCaps) renderModelQuota(lastCaps);
    const outModel = agentMode === "orchestrator" ? orchModel : selectedModel;
    const outProv = inferProviderFromModelJs(outModel);
    const allowEff = modelSupportsEffort(outModel) && !(agentMode !== "orchestrator" && sessionMode === "task" && outProv === "gemini");
    const payload = {
      type: "setModelDirect",
      gemini_mode: sessionMode,
      selected_model: outModel,
      thinking_level: agentMode === "orchestrator"
        ? (modelSupportsEffort(orchModel) ? orchEffort : "")
        : (allowEff ? selectedEffort : ""),
    };
    vscode.postMessage(payload);
    vscode.postMessage({ type: "saveUiPrefs", prefs: { agentMode, selectedModel } });
  }

  function syncOrchSummaryBadges() {
    const fmtM = (m, e) => {
      const cname = canonicalCatalogName(m);
      return !modelSupportsEffort(cname) ? cname : cname + " " + (e === "Medium" ? "Med" : e);
    };
    const oTxt = fmtM(orchModel, orchEffort);
    const wTxt = fmtM(workerModel, workerEffort);
    popOrchHint.textContent = manualSlotModels ? "Manual per-profile active" : "Lead: " + oTxt + " · Worker: " + wTxt;
    menuPolicyBadge.textContent = manualSlotModels ? "Manual" : "Auto";
    menuPolicyBadge.classList.toggle("safe", manualSlotModels);
    orchQuickBtn.style.display = agentMode === "orchestrator" || manualSlotModels ? "inline-flex" : "none";
  }

  function parseManualSlotValue(raw) {
    const s = String(raw || "").trim();
    const low = s.toLowerCase();
    if (!s || low === "follow" || low === "follow_all" || low === "global") {
      return { base: "follow", effort: "Medium" };
    }
    const base = canonicalCatalogName(s) || s;
    let effort = "Medium";
    if (low.includes("low") || low.includes("thấp")) effort = "Low";
    else if (low.includes("high") || low.includes("cao")) effort = "High";
    return { base, effort };
  }

  function renderManualSlotEditor() {
    manualSlotList.style.display = draftManualMode ? "flex" : "none";
    manualSlotList.innerHTML = "";
    if (!draftManualMode) return;
    const slots = (lastCaps && Array.isArray(lastCaps.slots_info)) ? lastCaps.slots_info : [];
    if (slots.length === 0) {
      manualSlotList.innerHTML = '<div class="cfg-note">No enabled Chrome profiles detected yet.</div>';
      return;
    }
    const modelOpts = [{ v: "follow", l: "Follow All" }];
    availableModels.forEach((m) => {
      modelOpts.push({ v: m.name, l: (availableProviders.length > 1 ? "[" + formatProviderPrefix(m.provider) + "] " : "") + (m.display_name || m.name) });
    });
    const effOpts = [
      { v: "Low", l: "Low" },
      { v: "Medium", l: "Med" },
      { v: "High", l: "High" },
    ];
    slots.forEach((s) => {
      const row = document.createElement("div");
      row.className = "manual-slot-row";
      const pct = typeof s.remaining_percent === "number" ? Math.round(s.remaining_percent) + "%" : "--%";
      const isFreeOrAuto =
        (s.plan_tier && String(s.plan_tier).toLowerCase().includes("free")) ||
        (s.active_model && String(s.active_model).toLowerCase() === "auto");
      const badgeTxt = isFreeOrAuto ? " · Auto" : "";
      const curRaw = slotModelOverrides[s.slot_id] ?? s.manual_model ?? "follow";
      const parsed = parseManualSlotValue(curRaw);

      const ctrlWrap = document.createElement("div");
      ctrlWrap.className = "cfg-controls";
      const selModel = document.createElement("select");
      selModel.className = "cfg-sel";
      selModel.setAttribute("data-slot-model", s.slot_id);
      modelOpts.forEach((o) => {
        const op = document.createElement("option");
        op.value = o.v;
        op.textContent = o.l;
        if (o.v.toLowerCase() === parsed.base.toLowerCase()) op.selected = true;
        selModel.appendChild(op);
      });

      const selEff = document.createElement("select");
      selEff.className = "cfg-sel";
      selEff.setAttribute("data-slot-effort", s.slot_id);
      effOpts.forEach((o) => {
        const op = document.createElement("option");
        op.value = o.v;
        op.textContent = o.l;
        if (o.v.toLowerCase() === parsed.effort.toLowerCase()) op.selected = true;
        selEff.appendChild(op);
      });
      const syncEffVis = () => {
        const show = selModel.value !== "follow" && modelSupportsEffort(selModel.value);
        selEff.style.display = show ? "inline-block" : "none";
      };
      syncEffVis();
      selModel.onchange = syncEffVis;

      ctrlWrap.appendChild(selModel);
      ctrlWrap.appendChild(selEff);

      const lbl = document.createElement("span");
      lbl.className = "slot-lbl";
      lbl.innerHTML = '<span>' + escHtml(s.profile_directory || s.slot_id) + '</span><span class="slot-pct">' + escHtml(pct + badgeTxt) + "</span>";
      row.appendChild(lbl);
      row.appendChild(ctrlWrap);
      manualSlotList.appendChild(row);
    });
  }

  let queueMode = "queue"; // "queue" | "direct"
  let promptQueue = [];
  const queueTray = document.getElementById("queueTray");
  const cfgQueueMode = document.getElementById("cfgQueueMode");
  const cfgSafetyMode = document.getElementById("cfgSafetyMode");
  const settingsTopBtn = document.getElementById("settingsTopBtn");

  function renderQueueTray() {
    if (!queueTray) return;
    queueTray.innerHTML = "";
    queueTray.classList.toggle("show", promptQueue.length > 0);
    if (promptQueue.length === 0) return;
    const hdr = document.createElement("div");
    hdr.className = "queue-hdr";
    hdr.innerHTML =
      "<span>Queued Prompts (" + promptQueue.length + ")</span>" +
      '<button class="q-btn" id="toggleQueueModeMini">' + (queueMode === "queue" ? "Mode: Queue" : "Mode: Direct") + "</button>";
    queueTray.appendChild(hdr);
    const tBtn = hdr.querySelector("#toggleQueueModeMini");
    if (tBtn) {
      tBtn.onclick = () => {
        queueMode = queueMode === "queue" ? "direct" : "queue";
        renderQueueTray();
      };
    }
    promptQueue.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = "queue-item";
      const txt = document.createElement("span");
      txt.className = "queue-text";
      txt.textContent = (idx + 1) + ". " + item.text;
      const acts = document.createElement("div");
      acts.className = "queue-acts";
      const nowBtn = document.createElement("button");
      nowBtn.className = "q-btn";
      nowBtn.textContent = "Direct";
      nowBtn.title = "Interrupt current task and run this prompt now";
      nowBtn.onclick = () => {
        promptQueue.splice(idx, 1);
        renderQueueTray();
        dispatchDirectNow(item);
      };
      const parBtn = document.createElement("button");
      parBtn.className = "q-btn";
      parBtn.textContent = "⚡ Parallel";
      parBtn.title = "Run this prompt concurrently in a new parallel task thread";
      parBtn.onclick = () => {
        promptQueue.splice(idx, 1);
        renderQueueTray();
        dispatchParallelItem(item);
      };
      const delBtn = document.createElement("button");
      delBtn.className = "q-btn del";
      delBtn.textContent = "×";
      delBtn.title = "Remove from queue";
      delBtn.onclick = () => {
        promptQueue.splice(idx, 1);
        renderQueueTray();
      };
      acts.appendChild(nowBtn);
      acts.appendChild(parBtn);
      acts.appendChild(delBtn);
      row.appendChild(txt);
      row.appendChild(acts);
      queueTray.appendChild(row);
    });
  }

  function dispatchPromptItem(item, opts) {
    const effMode = item.mode || agentMode;
    const rawTarget = effMode === "orchestrator" ? orchModel : (item.model || selectedModel);
    const catHit = resolveCatalogModel(rawTarget);
    const baseName = (catHit && catHit.name) || stripEffortTagJs(rawTarget);
    const prov = (catHit && catHit.provider) || inferProviderFromModelJs(baseName);
    let turnModel = baseName;
    if (prov === "deepseek") {
      if (/\\(Search\\)/i.test(String(rawTarget || "")) && !/\\(Search\\)/i.test(turnModel)) {
        turnModel += " (Search)";
      }
    } else if (modelSupportsEffort(baseName) && !(effMode !== "orchestrator" && sessionMode === "task" && prov === "gemini")) {
      const effVal = effMode === "orchestrator"
        ? orchEffort
        : (item.effort || selectedEffort || resolveStickyEffortForModel(baseName));
      if (effVal) {
        turnModel = baseName + " (" + effVal + ")";
      }
    }
    vscode.postMessage({
      type: "sendPrompt",
      text: item.text,
      mode: effMode,
      model: turnModel,
      provider: prov,
      verifyCmd: item.verifyCmd ?? verifyEl.value,
      safetyMode: item.safetyMode || safetyMode,
      interrupt: Boolean(opts && opts.interrupt),
    });
  }

  function snapshotCurrentUiSettings() {
    return {
      agentMode,
      selectedModel,
      selectedEffort,
      verifyCmd: verifyEl ? verifyEl.value : "",
      safetyMode,
    };
  }

  function dispatchParallelItem(item) {
    const effMode = item.mode || agentMode;
    const rawTarget = effMode === "orchestrator" ? orchModel : (item.model || selectedModel);
    const catHit = resolveCatalogModel(rawTarget);
    const baseName = (catHit && catHit.name) || stripEffortTagJs(rawTarget);
    const prov = (catHit && catHit.provider) || inferProviderFromModelJs(baseName);
    let turnModel = baseName;
    if (prov === "deepseek") {
      if (/\\(Search\\)/i.test(String(rawTarget || "")) && !/\\(Search\\)/i.test(turnModel)) {
        turnModel += " (Search)";
      }
    } else if (modelSupportsEffort(baseName) && !(effMode !== "orchestrator" && sessionMode === "task" && prov === "gemini")) {
      const effVal = effMode === "orchestrator"
        ? orchEffort
        : (item.effort || selectedEffort || resolveStickyEffortForModel(baseName));
      if (effVal) {
        turnModel = baseName + " (" + effVal + ")";
      }
    }
    vscode.postMessage({
      type: "sendParallelPrompt",
      text: item.text,
      mode: effMode,
      model: turnModel,
      baseModel: baseName,
      effort: item.effort || selectedEffort,
      provider: prov,
      verifyCmd: item.verifyCmd ?? verifyEl.value,
      safetyMode: item.safetyMode || safetyMode,
      prevUiSettings: snapshotCurrentUiSettings(),
    });
  }

  function renderTaskTabs(data) {
    if (!taskTabsBar) return;
    const threads = Array.isArray(data && data.threads) ? data.threads : [];
    const runningCount = Number((data && data.runningCount) || 0);
    const maxConc = Number((data && data.maxConcurrent) || 4);
    const showBar = threads.length > 1 || runningCount > 0;
    taskTabsBar.classList.toggle("show", showBar);
    taskTabsBar.innerHTML = "";
    if (!showBar) return;
    threads.forEach((t, idx) => {
      const btn = document.createElement("div");
      btn.className = "task-tab" + (t.id === data.activeId ? " active" : "");
      btn.title = (t.title || ("Task " + (idx + 1))) + " (" + (t.status || "idle") + ")";
      btn.onclick = () => {
        if (t.id !== data.activeId) {
          vscode.postMessage({
            type: "switchThread",
            threadId: t.id,
            uiSettings: snapshotCurrentUiSettings(),
          });
        }
      };
      const dot = document.createElement("span");
      dot.className = "task-tab-dot " + (t.status || "idle");
      const lbl = document.createElement("span");
      lbl.className = "task-tab-lbl";
      lbl.textContent = t.title || ("Task " + (idx + 1));
      btn.appendChild(dot);
      btn.appendChild(lbl);
      if (threads.length > 1) {
        const x = document.createElement("button");
        x.type = "button";
        x.className = "task-tab-x";
        x.textContent = "×";
        x.title = "Close task thread";
        x.onclick = (e) => {
          e.stopPropagation();
          vscode.postMessage({ type: "closeThread", threadId: t.id });
        };
        btn.appendChild(x);
      }
      taskTabsBar.appendChild(btn);
    });
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "task-tab-add";
    addBtn.textContent = "+ Task";
    addBtn.title = "Open new parallel task thread in Sidebar";
    addBtn.onclick = () => {
      vscode.postMessage({
        type: "newParallelThread",
        uiSettings: snapshotCurrentUiSettings(),
      });
    };
    taskTabsBar.appendChild(addBtn);
    if (runningCount > 0) {
      const cap = document.createElement("span");
      cap.className = "task-tabs-cap";
      cap.textContent = runningCount + "/" + maxConc + " running";
      taskTabsBar.appendChild(cap);
    }
  }

  function dispatchDirectNow(item) {
    if (isBusy) {
      clearLiveTimeline(true);
      dispatchPromptItem(item, { interrupt: true });
    } else {
      dispatchPromptItem(item, { interrupt: false });
    }
  }

  function pumpPromptQueue() {
    if (isBusy || promptQueue.length === 0) return;
    const next = promptQueue.shift();
    renderQueueTray();
    if (next) {
      setTimeout(() => dispatchPromptItem(next), 80);
    }
  }

  function openOrchModal() {
    closeAllPopovers();
    renderDynamicModels(lastCaps);
    if (cfgQueueMode) cfgQueueMode.value = queueMode;
    if (cfgSafetyMode) cfgSafetyMode.value = safetyMode;
    cfgOrchModel.value = canonicalCatalogName(orchModel);
    cfgOrchEffort.value = orchEffort;
    cfgWorkerModel.value = canonicalCatalogName(workerModel);
    cfgWorkerEffort.value = workerEffort;
    cfgOrchEffort.style.display = modelSupportsEffort(cfgOrchModel.value) ? "inline-block" : "none";
    cfgWorkerEffort.style.display = modelSupportsEffort(cfgWorkerModel.value) ? "inline-block" : "none";
    draftManualMode = manualSlotModels;
    draftFallback = smartQuotaEnabled;
    draftQuotaReset = quotaAutoResetEnabled;
    draftAutoVerify = autoVerifyEnabled;
    draftZeroDom = zeroDomEnabled;
    draftStatelessTurn = statelessTurnEnabled;
    if (cfgCompactGemini) cfgCompactGemini.value = String(compactThresholds.gemini || 512000);
    if (cfgCompactDeepseek) cfgCompactDeepseek.value = String(compactThresholds.deepseek || 256000);
    if (cfgCompactClaude) cfgCompactClaude.value = String(compactThresholds.claude || 128000);
    draftSmartEffort = smartEffortEnabled;
    draftSafeCmdGate = safeCmdGateEnabled;
    cfgManualToggle.textContent = draftManualMode ? "Manual" : "Auto (All)";
    cfgManualToggle.classList.toggle("on", draftManualMode);
    cfgFallbackBtn.textContent = draftFallback ? "ON" : "OFF";
    cfgFallbackBtn.classList.toggle("on", draftFallback);
    if (cfgQuotaResetBtn) {
      cfgQuotaResetBtn.textContent = draftQuotaReset ? "ON" : "OFF";
      cfgQuotaResetBtn.classList.toggle("on", draftQuotaReset);
    }
    if (cfgAutoVerifyBtn) {
      cfgAutoVerifyBtn.textContent = draftAutoVerify ? "ON" : "OFF";
      cfgAutoVerifyBtn.classList.toggle("on", draftAutoVerify);
    }
    if (cfgZeroDomBtn) {
      cfgZeroDomBtn.textContent = draftZeroDom ? "ON" : "OFF";
      cfgZeroDomBtn.classList.toggle("on", draftZeroDom);
    }
    if (cfgStatelessBtn) {
      cfgStatelessBtn.textContent = draftStatelessTurn ? "ON" : "OFF";
      cfgStatelessBtn.classList.toggle("on", draftStatelessTurn);
    }
    if (cfgRoutingMode) {
      cfgRoutingMode.value = routingMode || "sticky_session";
    }
    if (cfgMaxConcurrent) {
      cfgMaxConcurrent.value = String(maxConcurrentTasks || 0);
    }
    if (cfgSmartEffortBtn) {
      cfgSmartEffortBtn.textContent = draftSmartEffort ? "ON" : "OFF";
      cfgSmartEffortBtn.classList.toggle("on", draftSmartEffort);
    }
    if (cfgSafeGateBtn) {
      cfgSafeGateBtn.textContent = draftSafeCmdGate ? "ON" : "OFF";
      cfgSafeGateBtn.classList.toggle("on", draftSafeCmdGate);
    }
    if (cfgTheme) cfgTheme.value = uiPrefs.theme || "purple-onyx";
    if (cfgDensity) cfgDensity.value = uiPrefs.density || "comfortable";
    if (cfgFontSize) cfgFontSize.value = String(uiPrefs.fontSize || 13.5);
    if (cfgStreamMode) cfgStreamMode.value = uiPrefs.streamMode || "turbo";
    if (cfgShowQuota) cfgShowQuota.checked = uiPrefs.showQuota !== false;
    if (cfgShowSpawn) cfgShowSpawn.checked = uiPrefs.showSpawn !== false;
    if (cfgShowVersion) cfgShowVersion.checked = uiPrefs.showVersion !== false;
    if (cfgShowVerify) cfgShowVerify.checked = Boolean(uiPrefs.showVerify);
    if (cfgNotifyComplete) cfgNotifyComplete.checked = uiPrefs.notifyOnComplete !== false;
    if (cfgNotifySound) cfgNotifySound.checked = uiPrefs.notifySound !== false;
    draftAccent = uiPrefs.accent || "#8b5cf6";
    if (cfgAccentPicker) cfgAccentPicker.value = draftAccent;
    if (cfgAccentSwatches) {
      cfgAccentSwatches.querySelectorAll(".swatch-dot").forEach((b) => {
        b.classList.toggle("active", (b.getAttribute("data-accent") || "").toLowerCase() === draftAccent.toLowerCase());
      });
    }
    renderManualSlotEditor();
    vscode.postMessage({ type: "reloadSkills", notify: false });
    orchModal.classList.add("show");
  }

  function renderSkillsCatalogUi(cat, toastText) {
    if (!cat || typeof cat !== "object") return;
    const total = Number(cat.total || (Array.isArray(cat.skills) ? cat.skills.length : 0));
    const folderCount = Number(cat.folder_count || 0);
    if (cfgSkillsDirPath && cat.skills_dir) {
      cfgSkillsDirPath.textContent = cat.skills_dir;
      cfgSkillsDirPath.title = cat.skills_dir + " (click để copy)";
    }
    if (cfgSkillsCountPill) {
      cfgSkillsCountPill.textContent = folderCount > 0
        ? total + " (" + folderCount + " folder)"
        : total + " skills";
    }
    if (menuSkillsBadge) {
      menuSkillsBadge.textContent = String(total);
    }
    if (cfgSkillsToast && toastText) {
      cfgSkillsToast.textContent = toastText;
      cfgSkillsToast.style.display = "block";
    }
    if (cfgSkillsList && Array.isArray(cat.skills)) {
      cfgSkillsList.innerHTML = "";
      for (const sk of cat.skills) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "btn-ghost";
        row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;text-align:left;padding:4px 7px;font-size:11.2px;width:100%;";
        row.title = (sk.description || sk.source_label || "") + (sk.path ? "\\n" + sk.path : "") + "\\nClick để chèn /skill:" + sk.name;
        const left = document.createElement("span");
        left.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;";
        const nm = document.createElement("strong");
        nm.textContent = sk.name;
        left.appendChild(nm);
        if (sk.description) {
          const sp = document.createElement("span");
          sp.style.cssText = "opacity:0.72;margin-left:5px;";
          sp.textContent = "— " + sk.description;
          left.appendChild(sp);
        }
        const badge = document.createElement("span");
        badge.className = "menu-pill";
        const src = String(sk.source || "builtin");
        badge.textContent = src === "folder" ? "Folder" : src === "workspace" ? "Workspace" : src === "global" ? "Global" : "Built-in";
        if (src === "folder") {
          badge.style.color = "#34d399";
          badge.style.borderColor = "rgba(52,211,153,0.4)";
        }
        row.appendChild(left);
        row.appendChild(badge);
        row.onclick = () => {
          orchModal.classList.remove("show");
          const prefix = "/skill:" + sk.name + " ";
          promptEl.value = promptEl.value ? prefix + promptEl.value : prefix;
          promptEl.focus();
        };
        cfgSkillsList.appendChild(row);
      }
    }
  }

  if (cfgQuotaResetBtn) {
    cfgQuotaResetBtn.onclick = () => {
      draftQuotaReset = !draftQuotaReset;
      cfgQuotaResetBtn.textContent = draftQuotaReset ? "ON" : "OFF";
      cfgQuotaResetBtn.classList.toggle("on", draftQuotaReset);
    };
  }
  if (cfgAutoVerifyBtn) {
    cfgAutoVerifyBtn.onclick = () => {
      draftAutoVerify = !draftAutoVerify;
      cfgAutoVerifyBtn.textContent = draftAutoVerify ? "ON" : "OFF";
      cfgAutoVerifyBtn.classList.toggle("on", draftAutoVerify);
    };
  }
  if (cfgStatelessBtn) {
    cfgStatelessBtn.onclick = () => {
      draftStatelessTurn = !draftStatelessTurn;
      cfgStatelessBtn.textContent = draftStatelessTurn ? "ON" : "OFF";
      cfgStatelessBtn.classList.toggle("on", draftStatelessTurn);
    };
  }
  if (cfgZeroDomBtn) {
    cfgZeroDomBtn.onclick = () => {
      draftZeroDom = !draftZeroDom;
      cfgZeroDomBtn.textContent = draftZeroDom ? "ON" : "OFF";
      cfgZeroDomBtn.classList.toggle("on", draftZeroDom);
    };
  }
  if (cfgSmartEffortBtn) {
    cfgSmartEffortBtn.onclick = () => {
      draftSmartEffort = !draftSmartEffort;
      cfgSmartEffortBtn.textContent = draftSmartEffort ? "ON" : "OFF";
      cfgSmartEffortBtn.classList.toggle("on", draftSmartEffort);
    };
  }
  if (cfgSafeGateBtn) {
    cfgSafeGateBtn.onclick = () => {
      draftSafeCmdGate = !draftSafeCmdGate;
      cfgSafeGateBtn.textContent = draftSafeCmdGate ? "ON" : "OFF";
      cfgSafeGateBtn.classList.toggle("on", draftSafeCmdGate);
    };
  }
  if (bgPill) {
    bgPill.onclick = () => {
      vscode.postMessage({ type: "stopBgProcess", id: "all" });
      bgPill.classList.remove("show");
    };
  }
  function previewDraftAppearance() {
    applyUiPrefs({
      theme: cfgTheme ? cfgTheme.value : uiPrefs.theme,
      accent: draftAccent || uiPrefs.accent,
      density: cfgDensity ? cfgDensity.value : uiPrefs.density,
      fontSize: cfgFontSize ? Number(cfgFontSize.value) || 13.5 : uiPrefs.fontSize,
      streamMode: cfgStreamMode ? cfgStreamMode.value : uiPrefs.streamMode,
      showQuota: cfgShowQuota ? cfgShowQuota.checked : true,
      showSpawn: cfgShowSpawn ? cfgShowSpawn.checked : true,
      showVersion: cfgShowVersion ? cfgShowVersion.checked : true,
      showVerify: cfgShowVerify ? cfgShowVerify.checked : false,
    }, true);
  }
  if (cfgTheme) cfgTheme.onchange = previewDraftAppearance;
  if (cfgDensity) cfgDensity.onchange = previewDraftAppearance;
  if (cfgFontSize) cfgFontSize.onchange = previewDraftAppearance;
  if (cfgAccentPicker) {
    cfgAccentPicker.oninput = () => {
      draftAccent = cfgAccentPicker.value || "#8b5cf6";
      if (cfgAccentSwatches) {
        cfgAccentSwatches.querySelectorAll(".swatch-dot").forEach((x) => {
          x.classList.toggle("active", (x.getAttribute("data-accent") || "").toLowerCase() === draftAccent.toLowerCase());
        });
      }
      previewDraftAppearance();
    };
  }
  if (cfgAccentSwatches) {
    cfgAccentSwatches.querySelectorAll(".swatch-dot").forEach((b) => {
      b.onclick = () => {
        draftAccent = b.getAttribute("data-accent") || "#8b5cf6";
        if (cfgAccentPicker) cfgAccentPicker.value = draftAccent;
        cfgAccentSwatches.querySelectorAll(".swatch-dot").forEach((x) => {
          x.classList.toggle("active", x === b);
        });
        previewDraftAppearance();
      };
    });
  }

  cfgOrchModel.onchange = () => { cfgOrchEffort.style.display = modelSupportsEffort(cfgOrchModel.value) ? "inline-block" : "none"; };
  cfgWorkerModel.onchange = () => { cfgWorkerEffort.style.display = modelSupportsEffort(cfgWorkerModel.value) ? "inline-block" : "none"; };
  cfgManualToggle.onclick = () => {
    draftManualMode = !draftManualMode;
    cfgManualToggle.textContent = draftManualMode ? "Manual" : "Auto (All)";
    cfgManualToggle.classList.toggle("on", draftManualMode);
    renderManualSlotEditor();
  };
  cfgFallbackBtn.onclick = () => {
    draftFallback = !draftFallback;
    cfgFallbackBtn.textContent = draftFallback ? "ON" : "OFF";
    cfgFallbackBtn.classList.toggle("on", draftFallback);
  };
  function cancelOrchModal() {
    applyUiPrefs(uiPrefs, false);
    orchModal.classList.remove("show");
  }
  document.getElementById("orchCloseBtn").onclick = cancelOrchModal;
  document.getElementById("orchCancelBtn").onclick = cancelOrchModal;
  orchModal.onclick = (e) => { if (e.target === orchModal) cancelOrchModal(); };
  document.getElementById("orchSaveBtn").onclick = () => {
    if (cfgQueueMode) queueMode = cfgQueueMode.value || "queue";
    if (cfgSafetyMode) {
      safetyMode = cfgSafetyMode.value === "safe" ? "safe" : "turbo";
      syncSafetyUi();
    }
    renderQueueTray();
    modelSyncLockUntil = Date.now() + 3000;
    orchModel = cfgOrchModel.value;
    orchEffort = cfgOrchEffort.value;
    workerModel = cfgWorkerModel.value;
    workerEffort = cfgWorkerEffort.value;
    manualSlotModels = draftManualMode;
    smartQuotaEnabled = draftFallback;
    quotaAutoResetEnabled = draftQuotaReset;
    autoVerifyEnabled = draftAutoVerify;
    zeroDomEnabled = draftZeroDom;
    smartEffortEnabled = draftSmartEffort;
    safeCmdGateEnabled = draftSafeCmdGate;
    const nextPrefs = {
      theme: cfgTheme ? cfgTheme.value : uiPrefs.theme,
      accent: draftAccent || uiPrefs.accent,
      density: cfgDensity ? cfgDensity.value : uiPrefs.density,
      fontSize: cfgFontSize ? Number(cfgFontSize.value) || 13.5 : uiPrefs.fontSize,
      streamMode: cfgStreamMode ? cfgStreamMode.value : uiPrefs.streamMode,
      showQuota: cfgShowQuota ? cfgShowQuota.checked : true,
      showSpawn: cfgShowSpawn ? cfgShowSpawn.checked : true,
      showVersion: cfgShowVersion ? cfgShowVersion.checked : true,
      showVerify: cfgShowVerify ? cfgShowVerify.checked : false,
      notifyOnComplete: cfgNotifyComplete ? cfgNotifyComplete.checked : true,
      notifySound: cfgNotifySound ? cfgNotifySound.checked : true,
    };
    applyUiPrefs(nextPrefs);
    vscode.postMessage({ type: "saveUiPrefs", prefs: nextPrefs });
    const nextSlots = {};
    manualSlotList.querySelectorAll("select[data-slot-model]").forEach((sel) => {
      const sid = sel.getAttribute("data-slot-model");
      if (!sid) return;
      const base = sel.value || "follow";
      if (base === "follow") {
        nextSlots[sid] = "follow";
      } else if (!modelSupportsEffort(base)) {
        nextSlots[sid] = base;
      } else {
        const effSel = manualSlotList.querySelector('select[data-slot-effort="' + sid.replace(/"/g, '\\"') + '"]');
        const eff = effSel ? effSel.value : "Medium";
        nextSlots[sid] = base + " (" + eff + ")";
      }
    });
    slotModelOverrides = { ...slotModelOverrides, ...nextSlots };
    if (agentMode === "orchestrator") {
      selectedModel = orchModel;
      selectedEffort = orchEffort;
    }
    syncControlLabels();
    syncSmartQuotaUi(smartQuotaEnabled);
    syncOrchSummaryBadges();
    if (lastCaps) renderModelQuota(lastCaps);
    vscode.postMessage({
      type: "setModelDirect",
      selected_model: selectedModel,
      thinking_level: selectedEffort,
      orchestrator_model: orchModel,
      orchestrator_effort: orchEffort,
      worker_model: workerModel,
      worker_effort: workerEffort,
      manual_slot_models: manualSlotModels,
      slot_models: nextSlots,
      smart_quota_routing: smartQuotaEnabled,
      smart_effort_routing: smartEffortEnabled,
      quota_auto_reset_tracker: quotaAutoResetEnabled,
      auto_verify_edits: autoVerifyEnabled,
      zero_dom_mode: zeroDomEnabled,
      safe_cmd_gate: safeCmdGateEnabled,
      stateless_turn_mode: draftStatelessTurn,
      load_balancing_mode: cfgRoutingMode ? cfgRoutingMode.value : routingMode,
      max_concurrent_tasks: cfgMaxConcurrent ? Number(cfgMaxConcurrent.value) : maxConcurrentTasks,
      context_compact_gemini_tokens: cfgCompactGemini ? Number(cfgCompactGemini.value) : 512000,
      context_compact_deepseek_tokens: cfgCompactDeepseek ? Number(cfgCompactDeepseek.value) : 256000,
      context_compact_claude_tokens: cfgCompactClaude ? Number(cfgCompactClaude.value) : 128000,
    });
    orchModal.classList.remove("show");
  };
  if (settingsTopBtn) settingsTopBtn.onclick = (e) => { e.stopPropagation(); openOrchModal(); };
  const cfgOpenMcpBtn = document.getElementById("cfgOpenMcpBtn");
  if (cfgOpenMcpBtn) cfgOpenMcpBtn.onclick = () => { orchModal.classList.remove("show"); vscode.postMessage({ type: "openMcpConfig" }); };
  if (cfgOpenAgentsMdBtn) cfgOpenAgentsMdBtn.onclick = () => { orchModal.classList.remove("show"); vscode.postMessage({ type: "openAgentsMd" }); };
  if (cfgOpenSkillsDirBtn) cfgOpenSkillsDirBtn.onclick = () => { vscode.postMessage({ type: "openSkillsFolder" }); };
  if (cfgReloadSkillsBtn) cfgReloadSkillsBtn.onclick = () => { vscode.postMessage({ type: "reloadSkills", notify: true }); };
  if (cfgSkillsDirPath) cfgSkillsDirPath.onclick = () => { vscode.postMessage({ type: "copySkillsPath", path: cfgSkillsDirPath.textContent || "" }); };
  if (menuSkillsCfg) menuSkillsCfg.onclick = () => {
    openOrchModal();
    if (cfgSkillsSection && typeof cfgSkillsSection.scrollIntoView === "function") {
      setTimeout(() => cfgSkillsSection.scrollIntoView({ behavior: "smooth", block: "start" }), 40);
    }
  };
  orchQuickBtn.onclick = (e) => { e.stopPropagation(); openOrchModal(); };
  document.getElementById("popOpenOrchSettings").onclick = (e) => { e.stopPropagation(); openOrchModal(); };
  document.getElementById("menuOrchCfg").onclick = () => openOrchModal();

  sessionModePop.querySelectorAll("[data-session-mode]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      sessionMode = btn.getAttribute("data-session-mode") || "chat";
      pushModelConfig();
      closeAllPopovers();
    };
  });
  modelPop.querySelectorAll("[data-model]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const picked = btn.getAttribute("data-model") || "Orchestrator";
      if (picked === "Orchestrator") {
        agentMode = "orchestrator";
        selectedModel = orchModel;
        selectedEffort = orchEffort;
      } else {
        agentMode = "single";
        selectedModel = picked;
      }
      pushModelConfig();
      closeAllPopovers();
    };
  });
  function toggleFallbackQuick(e) {
    if (e) e.stopPropagation();
    const next = !smartQuotaEnabled;
    syncSmartQuotaUi(next);
    vscode.postMessage({ type: "toggleSmartQuota", enabled: next });
  }
  if (popToggleFallback) popToggleFallback.onclick = toggleFallbackQuick;
  effortPop.querySelectorAll("[data-effort]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      selectedEffort = btn.getAttribute("data-effort") || "Medium";
      pushModelConfig();
      closeAllPopovers();
    };
  });
  document.getElementById("popRefreshBtn").onclick = (e) => {
    e.stopPropagation();
    qpText.textContent = "↻";
    vscode.postMessage({ type: "refreshQuota" });
  };

  function renderActiveFlags() {
    activeFlags.innerHTML = "";
    const hasSafe = safetyMode === "safe";
    activeFlags.classList.toggle("show", hasSafe);
    if (hasSafe) {
      const chip = document.createElement("span");
      chip.className = "flag-chip";
      chip.textContent = "Safe Mode ×";
      chip.title = "Click to switch back to Turbo auto-apply";
      chip.onclick = () => {
        safetyMode = "turbo";
        syncSafetyUi();
      };
      activeFlags.appendChild(chip);
    }
  }

  function syncContextUi(pct) {
    // Context compaction runs automatically in Daemon strictly on overflow (no manual button needed)
    contextPct = Math.max(0, Math.min(100, Number(pct) || 0));
  }

  function syncSmartQuotaUi(on) {
    smartQuotaEnabled = Boolean(on);
    menuSmartQuotaPill.textContent = smartQuotaEnabled ? "ON" : "OFF";
    menuSmartQuotaPill.classList.toggle("safe", !smartQuotaEnabled);
    if (popFallbackPill) {
      popFallbackPill.textContent = smartQuotaEnabled ? "ON" : "OFF";
      popFallbackPill.classList.toggle("safe", !smartQuotaEnabled);
    }
  }

  function syncSafetyUi() {
    menuSafetyPill.textContent = safetyMode === "turbo" ? "Turbo" : "Safe";
    menuSafetyPill.classList.toggle("safe", safetyMode === "safe");
    renderActiveFlags();
  }

  function renderModelQuota(caps) {
    if (!caps) {
      qpText.textContent = "--%";
      qpFill.style.width = "0%";
      qpFill.className = "qp-fill";
      popQuotaNote.textContent = "Offline";
      quotaPill.title = "OrbitAgents offline";
      return;
    }
    const byModel = caps.quota_by_model || {};
    const curHit = resolveCatalogModel(selectedModel);
    let entry = byModel[selectedModel] || (curHit && byModel[curHit.name]) || null;
    if (!entry && curHit && Array.isArray(curHit.aliases)) {
      for (const al of curHit.aliases) {
        if (byModel[al]) { entry = byModel[al]; break; }
      }
    }
    if (!entry) entry = caps.active_model_quota || null;
    if (!entry || typeof entry.avg_remaining_percent !== "number") {
      qpText.textContent = "--%";
      qpFill.style.width = "0%";
      qpFill.className = "qp-fill";
      popQuotaNote.textContent = "--%";
      quotaPill.title = selectedModel + ": click to refresh";
      return;
    }
    const pct = Math.max(0, Math.min(100, Math.round(entry.avg_remaining_percent)));
    qpText.textContent = pct + "%";
    qpFill.style.width = pct + "%";
    qpFill.className = "qp-fill" + (pct <= 0 ? " empty" : pct <= 25 ? " low" : "");
    const slots = entry.slots_counted || caps.total_slots || 0;
    const modelLbl = entry.model_family || selectedModel;
    popQuotaNote.textContent = pct + "% (" + slots + " acc)";
    quotaPill.title = modelLbl + ": " + pct + "% avg (" + slots + " accounts) • Click to refresh";
  }

  quotaPill.onclick = () => {
    qpText.textContent = "↻";
    quotaPill.title = "Refreshing live quota across all Chrome profiles…";
    vscode.postMessage({ type: "refreshQuota" });
  };
  document.getElementById("newChatBtn").onclick = () => vscode.postMessage({ type: "newChat" });
  document.getElementById("spawnWinBtn").onclick = () => vscode.postMessage({ type: "spawnWindow" });
  attachBtn.onclick = () => vscode.postMessage({ type: "pickFiles" });

  historyBtn.onclick = (e) => {
    e.stopPropagation();
    const willOpen = !historyDrawer.classList.contains("show");
    closeAllPopovers(willOpen ? historyDrawer : null);
    historyDrawer.classList.toggle("show", willOpen);
    historyBtn.classList.toggle("active", willOpen);
  };
  historyDrawer.onclick = (e) => e.stopPropagation();
  moreBtn.onclick = (e) => {
    e.stopPropagation();
    const willOpen = !moreMenu.classList.contains("show");
    closeAllPopovers();
    moreMenu.classList.toggle("show", willOpen);
  };

  document.getElementById("menuSearch").onclick = () => {
    const on = searchBar.classList.toggle("show");
    if (on) searchInput.focus();
    else { searchInput.value = ""; applySearchFilter(""); }
  };
  document.getElementById("searchClose").onclick = () => {
    searchBar.classList.remove("show");
    searchInput.value = "";
    applySearchFilter("");
  };
  searchInput.addEventListener("input", () => applySearchFilter(searchInput.value));

  document.getElementById("menuMcpCfg").onclick = () => {
    vscode.postMessage({ type: "openMcpConfig" });
  };
  document.getElementById("menuSmartQuota").onclick = () => {
    syncSmartQuotaUi(!smartQuotaEnabled);
    vscode.postMessage({ type: "toggleSmartQuota", enabled: smartQuotaEnabled });
  };
  document.getElementById("menuSafety").onclick = () => {
    safetyMode = safetyMode === "turbo" ? "safe" : "turbo";
    syncSafetyUi();
  };
  document.getElementById("menuVerify").onclick = () => {
    const on = verifyRow.classList.toggle("show");
    if (on) verifyEl.focus();
  };
  document.getElementById("menuFix").onclick = () => vscode.postMessage({ type: "fixProblems" });
  document.getElementById("menuExport").onclick = () => vscode.postMessage({ type: "exportMarkdown" });
  document.getElementById("menuRefresh").onclick = () => vscode.postMessage({ type: "refreshStatus" });
  document.getElementById("menuClearHist").onclick = () => vscode.postMessage({ type: "clearHistory" });

  // Drag & Drop + Ctrl+V Paste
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
              resolve({ name: file.name || "attachment.bin", base64: comma >= 0 ? res.slice(comma + 1) : "", size: file.size || 0 });
            };
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(file);
          })
      )
    ).then((items) => {
      const valid = items.filter((x) => x && x.base64);
      if (valid.length > 0) vscode.postMessage({ type: "dropFiles", files: valid });
    });
  }

  document.addEventListener("dragenter", (e) => { e.preventDefault(); dragDepth++; dropOverlay.classList.add("show"); });
  document.addEventListener("dragover", (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; });
  document.addEventListener("dragleave", (e) => { e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) dropOverlay.classList.remove("show"); });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.remove("show");
    const dt = e.dataTransfer;
    if (!dt) return;
    if (dt.files && dt.files.length > 0) { readFilesToDrop(dt.files); return; }
    const uriList = dt.getData("text/uri-list") || dt.getData("text/plain") || "";
    const uris = uriList.split(/\\r?\\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#") && s.startsWith("file:"));
    if (uris.length > 0) vscode.postMessage({ type: "dropUris", uris });
  });

  promptEl.addEventListener("paste", (e) => {
    const items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
    const pastedFiles = [];
    items.forEach((it) => {
      if (it.kind === "file") {
        const f = it.getAsFile();
        if (f) {
          const ext = (f.type && f.type.split("/")[1]) || "png";
          const named = f.name && f.name !== "image.png" ? f : new File([f], "pasted_" + Date.now() + "." + ext, { type: f.type || "image/png" });
          pastedFiles.push(named);
        }
      }
    });
    if (pastedFiles.length > 0) {
      e.preventDefault();
      readFilesToDrop(pastedFiles);
    }
  });

  // Focus Pre-Warming (42s -> ~8s cold-start elimination) + @file & /slash Autocomplete
  let lastPrewarmAt = 0;
  function maybePrewarmLead() {
    const now = Date.now();
    if (now - lastPrewarmAt < 45000) return;
    lastPrewarmAt = now;
    vscode.postMessage({ type: "prewarmLead" });
  }
  promptEl.addEventListener("focus", maybePrewarmLead);

  const cmdPop = document.getElementById("cmdPop");
  let wsFilesCache = [];
  let wsFilesFetchedAt = 0;
  let cmdItems = [];
  let cmdActiveIdx = 0;
  let cmdTriggerKind = ""; // "@" or "/"
  let cmdTriggerStart = -1;

  const SLASH_COMMANDS = [
    { key: "/plan", label: "/plan", desc: "Create implementation plan (Proceed/Revise)", template: "/plan " },
    { key: "/fix", label: "/fix", desc: "Inspect VS Code Problems & fix errors", template: "/fix " },
    { key: "/review", label: "/review", desc: "Review current git diff for bugs & perf", template: "/review " },
    { key: "/test", label: "/test", desc: "Run tests/build and fix any failures", template: "/test " },
    { key: "/create-skill", label: "/create-skill", desc: "Author a reusable SKILL.md via <create_skill>", template: "/create-skill " },
    { key: "/compact", label: "/compact", desc: "Compact conversation context now", action: "compactSession" },
    { key: "/agents", label: "/agents", desc: "Open or create AGENTS.md project rules", action: "openAgentsMd" },
  ];

  function hideCmdPop() {
    cmdPop.classList.remove("show");
    cmdItems = [];
    cmdTriggerKind = "";
    cmdTriggerStart = -1;
  }

  function renderCmdPop() {
    if (cmdItems.length === 0) {
      hideCmdPop();
      return;
    }
    cmdActiveIdx = Math.max(0, Math.min(cmdActiveIdx, cmdItems.length - 1));
    cmdPop.innerHTML = "";
    cmdItems.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.className = "cmd-item" + (idx === cmdActiveIdx ? " active" : "");
      btn.innerHTML =
        '<span class="cmd-item-main">' + escHtml(item.label) + "</span>" +
        '<span class="cmd-item-sub">' + escHtml(item.desc || "") + "</span>";
      btn.onmousedown = (e) => {
        e.preventDefault();
        applyCmdSelection(idx);
      };
      cmdPop.appendChild(btn);
    });
    cmdPop.classList.add("show");
  }

  function applyCmdSelection(idx) {
    const it = cmdItems[idx];
    if (!it) return;
    if (it.action === "openAgentsMd" || it.action === "compactSession") {
      promptEl.value = "";
      hideCmdPop();
      vscode.postMessage({ type: it.action });
      return;
    }
    const val = promptEl.value;
    const caret = promptEl.selectionStart || val.length;
    if (cmdTriggerKind === "/") {
      promptEl.value = it.template || "";
      promptEl.focus();
      hideCmdPop();
      updateActionBtnState();
      return;
    }
    if (cmdTriggerKind === "@" && cmdTriggerStart >= 0) {
      const before = val.slice(0, cmdTriggerStart);
      const after = val.slice(caret);
      if (it.special) {
        promptEl.value = before + it.insertText + " " + after;
      } else {
        vscode.postMessage({ type: "attachPath", path: it.path });
        promptEl.value = before + "@" + it.path + " " + after;
      }
      promptEl.focus();
      hideCmdPop();
      updateActionBtnState();
    }
  }

  function refreshCmdSuggestions() {
    const val = promptEl.value;
    const caret = promptEl.selectionStart || val.length;
    const prefix = val.slice(0, caret);

    // 1. Slash command at start of prompt
    if (prefix.startsWith("/") && !prefix.includes(" ")) {
      const q = prefix.toLowerCase();
      cmdTriggerKind = "/";
      cmdTriggerStart = 0;
      cmdItems = SLASH_COMMANDS.concat(customSlashCommands).filter((c) => c.key.startsWith(q));
      cmdActiveIdx = 0;
      renderCmdPop();
      return;
    }

    // 2. @mention anywhere after start or whitespace
    const m = prefix.match(/(?:^|\\s)@([^\\s@]*)$/);
    if (m) {
      const q = (m[1] || "").toLowerCase();
      cmdTriggerKind = "@";
      cmdTriggerStart = prefix.lastIndexOf("@");
      if (Date.now() - wsFilesFetchedAt > 15000) {
        wsFilesFetchedAt = Date.now();
        vscode.postMessage({ type: "listWorkspaceFiles" });
      }
      const specials = [
        { label: "@problems", desc: "Live VS Code Errors & Warnings", special: true, insertText: "Inspect <get_diagnostics /> and fix current workspace errors" },
        { label: "@git", desc: "Current git status & diff", special: true, insertText: "Inspect <git_status /> and <git_diff /> for current changes" },
      ].filter((s) => s.label.toLowerCase().includes(q));
      const matchedFiles = wsFilesCache
        .filter((f) => !q || f.toLowerCase().includes(q))
        .slice(0, 12)
        .map((f) => {
          const leaf = f.split("/").pop() || f;
          const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "workspace";
          return { label: "@" + leaf, desc: dir, path: f };
        });
      cmdItems = specials.concat(matchedFiles).slice(0, 12);
      cmdActiveIdx = 0;
      renderCmdPop();
      return;
    }

    hideCmdPop();
  }

  promptEl.addEventListener("input", () => {
    maybePrewarmLead();
    promptEl.style.height = "auto";
    promptEl.style.height = Math.min(promptEl.scrollHeight, 160) + "px";
    updateActionBtnState();
    refreshCmdSuggestions();
  });

  syncControlLabels();
  syncSafetyUi();
  syncOrchSummaryBadges();

  function applySearchFilter(query) {
    const q = String(query || "").trim().toLowerCase();
    messagesEl.querySelectorAll(".user-row, .assistant-turn").forEach((el) => {
      if (!q) el.classList.remove("hidden-search");
      else el.classList.toggle("hidden-search", !(el.textContent || "").toLowerCase().includes(q));
    });
  }

  function formatRelTime(ts) {
    if (!ts) return "now";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "now";
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + "m";
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + "h";
    return Math.floor(hrs / 24) + "d";
  }

  setInterval(() => {
    document.querySelectorAll(".foot-time[data-ts]").forEach((el) => {
      el.textContent = formatRelTime(Number(el.getAttribute("data-ts")));
    });
  }, 30000);

  function escHtml(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function fileExt(filePath) {
    const clean = String(filePath || "").replace(/^[+~PR-]\\s+/, "").trim();
    const parts = clean.split(".");
    return parts.length > 1 ? parts.pop().toUpperCase().slice(0, 4) : "FILE";
  }

  function highlightCode(raw, lang) {
    const s = escHtml(raw);
    const l = String(lang || "").trim().toLowerCase();
    const isLuaSql = /^(lua|luau|sql|haskell|hs)$/.test(l);
    const isHashLang = /^(sh|bash|zsh|shell|powershell|ps1|pwsh|python|py|toml|yaml|yml|ruby|rb|makefile|dockerfile)$/.test(l);
    const cmtPart = isLuaSql
      ? "--[^\\n]*"
      : isHashLang
        ? "#[^\\n]*"
        : "\\/\\/[^\\n]*";
    const tokenRe = new RegExp(
      "(" + cmtPart + ")|(&quot;[^&\\n]*?&quot;|'[^'\\n]*?')|\\b(function|local|const|let|var|return|async|await|if|else|for|while|end|then|class|struct|enum|impl|pub|fn|def|import|export|from|try|catch|true|false|null|nil|None)\\b|\\b(\\d+(?:\\.\\d+)?)\\b",
      "g"
    );
    return s.replace(tokenRe, (m, cmt, str, kw, num) => {
      if (cmt !== undefined) return '<span class="tok-cmt">' + cmt + "</span>";
      if (str !== undefined) return '<span class="tok-str">' + str + "</span>";
      if (kw !== undefined) return '<span class="tok-kw">' + kw + "</span>";
      if (num !== undefined) return '<span class="tok-num">' + num + "</span>";
      return m;
    });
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
      if (inTable) { html += "</tbody></table></div>"; inTable = false; }
    };

    const inlineFormat = (line) => {
      let out = escHtml(line);
      out = out.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (_, label, href) => {
        if (/^https?:\\/\\//i.test(href)) return '<a class="md-file-link" href="' + href + '">' + label + "</a>";
        return '<span class="md-file-link" data-open-file="' + href + '">' + label + "</span>";
      });
      out = out.replace(/\`([^\`]+)\`/g, (_, code) => {
        if (/^[a-zA-Z0-9_./\\\\-]+\\.(lua|ts|tsx|js|jsx|rs|py|json|toml|md|html|css|txt|ps1|sh|yaml|yml|cs)$/i.test(code.trim()) && !code.includes(" ")) {
          return '<span class="md-file-link" data-open-file="' + code.trim() + '">' + code.trim() + "</span>";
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
        const langLow = String(block.lang || "").toLowerCase();
        const isShell = /^(bash|sh|zsh|shell|powershell|ps1|pwsh|cmd|bat)$/.test(langLow);
        html +=
          '<div class="code-wrap">' +
            '<div class="code-hdr"><span>' + escHtml(block.lang) + '</span>' +
            '<div class="code-acts">' +
              (isShell ? '<button class="copy-btn run" data-run-b64="' + b64 + '">Run</button>' : '') +
              '<button class="copy-btn apply" data-apply-b64="' + b64 + '">Apply</button>' +
              '<button class="copy-btn" data-code-b64="' + b64 + '">Copy</button>' +
            '</div></div>' +
            '<pre><code>' + highlightCode(block.code, block.lang) + '</code></pre>' +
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
          html += '<div class="table-wrap"><table><thead><tr>' + cells.map((c) => "<th>" + inlineFormat(c) + "</th>").join("") + "</tr></thead><tbody>";
          inTable = true;
          i++;
          continue;
        } else if (inTable) {
          html += "<tr>" + cells.map((c) => "<td>" + inlineFormat(c) + "</td>").join("") + "</tr>";
          continue;
        }
      } else if (inTable) {
        html += "</tbody></table></div>";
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
  function scrollBottom(force) {
    if (force === false) {
      const dist = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
      if (dist > 110) return;
    }
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  let livePlanEl = null;
  let liveStreamEl = null;
  let liveStreamDoneEl = null;
  let liveStreamTailEl = null;
  let streamTargetText = "";
  let streamShownLen = 0;
  let streamLastRenderedLen = -1;
  let streamDoneOffset = 0;
  let streamThinkingChars = 0;
  let streamRafId = null;
  let streamLastPaintAt = 0;
  let subworkerCharMap = {};

  function stopLiveStreamAnim() {
    if (streamRafId !== null) {
      cancelAnimationFrame(streamRafId);
      streamRafId = null;
    }
    streamTargetText = "";
    streamShownLen = 0;
    streamLastRenderedLen = -1;
    streamDoneOffset = 0;
    streamThinkingChars = 0;
    liveStreamDoneEl = null;
    liveStreamTailEl = null;
    subworkerCharMap = {};
  }

  function findSafeBlockSplit(text) {
    // Freeze everything before the last \\n\\n OUTSIDE any fenced code block so streaming
    // only re-parses the trailing active paragraph instead of O(N) full Markdown every frame!
    let inFence = false;
    let lastSafe = 0;
    let i = 0;
    while (i < text.length) {
      const nl = text.indexOf("\\n", i);
      const lineEnd = nl === -1 ? text.length : nl;
      const line = text.slice(i, lineEnd);
      if (line.trimStart().startsWith("\\x60\\x60\\x60")) {
        inFence = !inFence;
      } else if (!inFence && line === "" && i > 0) {
        lastSafe = i + 1;
      }
      if (nl === -1) break;
      i = nl + 1;
    }
    return lastSafe;
  }

  let liveStartedAt = 0;
  let liveTickTimer = null;
  let liveAccExpanded = true;
  let liveAccLatestLabel = "Working…";
  let liveTaskTitle = "";
  let livePhaseBadgeText = "";
  let liveTurnCount = 0;
  let liveToolTotal = 0;
  let liveTurnHeaders = {};
  let liveAccBodyEl = null;
  let liveAccHdrLabelEl = null;
  let livePhasePillEl = null;
  let liveTaskBarEl = null;
  let liveThoughtStripEl = null;
  let liveThoughtHeadEl = null;
  let liveThoughtTextEl = null;

  function formatDurationShort(secs) {
    const s = Math.max(1, Math.round(Number(secs || 1)));
    if (s < 60) return s + "s";
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem > 0 ? m + "m " + rem + "s" : m + "m";
  }

  function extractThoughtHeadlineJs(raw) {
    const t = String(raw || "").trim();
    if (!t || t === "Thinking…" || t === "Thinking...") return "";
    const boldMatches = Array.from(t.matchAll(/\\*\\*([^*\\n]{3,84})\\*\\*/g));
    if (boldMatches.length > 0) {
      return boldMatches[boldMatches.length - 1][1].trim();
    }
    const lines = t.split(/\\r?\\n/).map((l) => l.trim()).filter((l) => l.length >= 6 && !l.startsWith("<") && !l.startsWith("\\x60\\x60\\x60"));
    const pick = (lines.length > 0 ? lines[lines.length - 1] : t).replace(/^[-*#>\\s]+/, "").split(/[.!?\\n]/)[0].trim();
    if (!pick) return "";
    return pick.length > 68 ? pick.slice(0, 66) + "…" : pick;
  }

  function looksLikeWelcomeChromeJs(raw) {
    const s = String(raw || "").trim();
    if (!s || s.length > 2400) return false;
    if (/<blindbox_|<file_(?:write|patch)/i.test(s)) return false;
    if (/(?:^|\\n)\\s*(?:prompt_suggestion|attach_file|add_photo_alternate|edit_square|auto_awesome|keyboard_arrow_down)\\s*(?:\\n|$)/i.test(s)) {
      return true;
    }
    if (/(?:plan a day trip for me|build a weekly checklist from my routine|where should we start|hôm nay tôi có thể giúp gì)/i.test(s) && s.length < 700) {
      return true;
    }
    const lines = s.split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2 && lines.length <= 24) {
      const hasChat = lines.some((l) => /^(?:chat|trò chuyện)$/i.test(l));
      const hasTask = lines.some((l) => /^(?:task|nhiệm vụ|tác vụ)$/i.test(l));
      if (hasChat && hasTask) return true;
    }
    return false;
  }

  function sanitizeStreamForUi(raw) {
    let s = String(raw || "");
    if (!s || looksLikeWelcomeChromeJs(s)) return "";
    // Unwrap <blindbox_out ...> if present
    const outM = s.match(/<blindbox_out\\b[^>]*>/i);
    if (outM && typeof outM.index === "number") {
      s = s.slice(outM.index + outM[0].length);
      const closeIdx = s.search(/<\\/blindbox_out\\b/i);
      if (closeIdx !== -1) s = s.slice(0, closeIdx);
    }
    // Truncate strictly before ANY internal XML protocol/tool tag (even unclosed or after prose!)
    const tagRe = /<\\/?(?:blindbox_(?:request|ops|summary|error)|update_plan|file_(?:write|patch|delete|rename|outline|info)|read_(?:file|screen)|grep_search|list_dir|find_files|mkdir|copy_file|git_(?:status|diff|log|blame)|get_diagnostics|lsp_(?:definition|references)|save_memory|rollback_last|run_cmd|run_script|bg_(?:start|logs|stop)|web_(?:search|fetch)|http_request|mcp_(?:list|call|read_resource)|pool_status|write_artifact|ask_user|spawn_worker|screenshot|ui_tree|gui_(?:action|wait_for)|open_app|desktop_windows)\\b/i;
    const hit = s.search(tagRe);
    if (hit !== -1) s = s.slice(0, hit);
    // Strip partial opening tag currently streaming at the tail (e.g. "<blindbox_" or "<file_")
    s = s.replace(/<\\/?(?:blindbox|update_plan|file|read_(?:file|screen)|grep_search|list_dir|find_files|run_cmd|run_script|spawn_worker|lsp|git|get_diagnostics|write_artifact|ask_user|mcp|bg|web|http|pool|save_memory|rollback|screenshot|ui_tree|gui_|open_app|desktop_)[a-z0-9_]*$/i, "");
    const cleaned = s.replace(/<\\/?blindbox_out\\b[^>]*>?/gi, "").trim();
    return looksLikeWelcomeChromeJs(cleaned) ? "" : cleaned;
  }

  function buildActRowEl(item) {
    const wrap = document.createElement("div");
    wrap.className = "act-row";
    const line = document.createElement("div");
    const isThought = item.kind === "thought";
    const isFailover = item.kind === "failover";
    const hasFile = Boolean(item.file);
    const hasDetailBody = Boolean(item.detail && String(item.detail).trim()) && (isThought || item.kind === "cmd");
    line.className =
      "act-line" +
      (isThought ? " thought" : "") +
      (isFailover ? " failover-note" : "") +
      (hasFile || hasDetailBody ? " clickable" : "");
    line.innerHTML =
      "<span>" + escHtml(item.label || "") + "</span>" +
      (hasFile || hasDetailBody ? '<span class="act-chev">›</span>' : "");
    wrap.appendChild(line);
    if (hasDetailBody) {
      const tb = document.createElement("div");
      tb.className = isThought ? "thought-body" : "cmd-detail-body";
      tb.textContent = String(item.detail).trim();
      line.onclick = () => {
        const open = tb.classList.toggle("open");
        const ch = line.querySelector(".act-chev");
        if (ch) ch.textContent = open ? "⌄" : "›";
      };
      wrap.appendChild(tb);
    } else if (hasFile) {
      line.onclick = () => {
        vscode.postMessage({ type: "openFile", path: item.file, line: Number(item.line || 0) });
      };
    }
    return wrap;
  }

  function refreshLivePhasePill() {
    if (!livePhasePillEl) return;
    const parts = [];
    if (liveTurnCount > 0) parts.push("Turn " + liveTurnCount);
    if (liveToolTotal > 0) parts.push(liveToolTotal + (liveToolTotal === 1 ? " tool" : " tools"));
    if (livePhaseBadgeText) parts.push(livePhaseBadgeText);
    const txt = parts.join(" · ");
    livePhasePillEl.textContent = txt;
    livePhasePillEl.style.display = txt ? "inline-flex" : "none";
  }

  function updateLiveThoughtStrip(headline, body) {
    if (!liveThoughtStripEl || !liveThoughtHeadEl || !liveThoughtTextEl) return;
    const h = String(headline || "").trim();
    const b = String(body || "").trim();
    if (!h && !b) {
      liveThoughtStripEl.classList.remove("show");
      return;
    }
    liveThoughtHeadEl.textContent = h || "Reasoning…";
    const cleanBody = b === h || b === "Thinking…" ? "" : b;
    liveThoughtTextEl.textContent = cleanBody;
    liveThoughtTextEl.style.display = cleanBody ? "-webkit-box" : "none";
    liveThoughtStripEl.classList.add("show");
  }

  function ensureLiveAccordion(initialLabel, taskTitle, modelLabel) {
    hideWelcome();
    if (taskTitle) liveTaskTitle = String(taskTitle).trim();
    if (modelLabel && !livePhaseBadgeText) livePhaseBadgeText = String(modelLabel).trim();
    if (!liveTimelineEl) {
      liveStartedAt = Date.now();
      liveAccExpanded = true;
      liveTurnCount = 0;
      liveToolTotal = 0;
      liveTurnHeaders = {};
      liveAccLatestLabel = initialLabel || "Working…";
      liveTimelineEl = document.createElement("div");
      liveTimelineEl.className = "live-timeline";
      const hdr = document.createElement("div");
      hdr.className = "live-acc-hdr";
      hdr.innerHTML =
        '<span class="spinner"></span>' +
        '<span class="live-acc-lbl">' + escHtml(liveAccLatestLabel) + "</span>" +
        '<span class="live-phase-pill" style="display:none"></span>' +
        '<span class="act-chev">⌄</span>';
      liveAccHdrLabelEl = hdr.querySelector(".live-acc-lbl");
      livePhasePillEl = hdr.querySelector(".live-phase-pill");

      liveTaskBarEl = document.createElement("div");
      liveTaskBarEl.className = "live-task-bar";
      liveTaskBarEl.style.display = liveTaskTitle ? "flex" : "none";
      liveTaskBarEl.innerHTML = '<span class="live-task-name">' + escHtml(liveTaskTitle) + "</span>";

      liveThoughtStripEl = document.createElement("div");
      liveThoughtStripEl.className = "live-thought-strip";
      liveThoughtStripEl.innerHTML = '<div class="live-thought-head"></div><div class="live-thought-text"></div>';
      liveThoughtHeadEl = liveThoughtStripEl.querySelector(".live-thought-head");
      liveThoughtTextEl = liveThoughtStripEl.querySelector(".live-thought-text");

      liveAccBodyEl = document.createElement("div");
      liveAccBodyEl.className = "live-acc-body open";
      hdr.onclick = () => {
        liveAccExpanded = !liveAccExpanded;
        liveAccBodyEl.classList.toggle("open", liveAccExpanded);
        const ch = hdr.querySelector(".act-chev");
        if (ch) ch.textContent = liveAccExpanded ? "⌄" : "›";
      };
      liveTimelineEl.appendChild(hdr);
      liveTimelineEl.appendChild(liveTaskBarEl);
      liveTimelineEl.appendChild(liveThoughtStripEl);
      liveTimelineEl.appendChild(liveAccBodyEl);
      messagesEl.appendChild(liveTimelineEl);
      refreshLivePhasePill();

      if (liveTickTimer) clearInterval(liveTickTimer);
      liveTickTimer = setInterval(() => {
        if (!liveAccHdrLabelEl || !liveStartedAt) return;
        const sec = Math.max(1, Math.round((Date.now() - liveStartedAt) / 1000));
        liveAccHdrLabelEl.textContent = "Working " + formatDurationShort(sec) + " · " + liveAccLatestLabel;
      }, 1000);
    } else if (liveTaskBarEl && liveTaskTitle) {
      liveTaskBarEl.style.display = "flex";
      const nm = liveTaskBarEl.querySelector(".live-task-name");
      if (nm) nm.textContent = liveTaskTitle;
      refreshLivePhasePill();
    }
  }

  function setLiveAccordionStatus(label) {
    ensureLiveAccordion(label);
    liveAccLatestLabel = String(label || "Working…").slice(0, 76);
    if (liveAccHdrLabelEl && liveStartedAt) {
      const sec = Math.max(0, Math.round((Date.now() - liveStartedAt) / 1000));
      liveAccHdrLabelEl.textContent =
        sec > 0 ? "Working " + formatDurationShort(sec) + " · " + liveAccLatestLabel : liveAccLatestLabel;
    }
  }

  function resetLiveStreamBubble() {
    stopLiveStreamAnim();
    if (liveStreamEl) {
      liveStreamEl.remove();
      liveStreamEl = null;
      liveStreamDoneEl = null;
      liveStreamTailEl = null;
    }
  }

  function clearLiveTimeline(finalizePlan) {
    stopLiveStreamAnim();
    if (liveTickTimer) { clearInterval(liveTickTimer); liveTickTimer = null; }
    liveStartedAt = 0;
    liveTaskTitle = "";
    livePhaseBadgeText = "";
    liveTurnCount = 0;
    liveToolTotal = 0;
    liveTurnHeaders = {};
    liveAccBodyEl = null;
    liveAccHdrLabelEl = null;
    livePhasePillEl = null;
    liveTaskBarEl = null;
    liveThoughtStripEl = null;
    liveThoughtHeadEl = null;
    liveThoughtTextEl = null;
    if (liveTimelineEl) { liveTimelineEl.remove(); liveTimelineEl = null; }
    if (liveStreamEl) { liveStreamEl.remove(); liveStreamEl = null; liveStreamDoneEl = null; liveStreamTailEl = null; }
    if (livePlanEl) {
      if (finalizePlan) {
        // v4.0.0 Honest Task Plan Finalization:
        // Only mark an active in_progress step done when ZERO pending steps remain (final step completed).
        // NEVER falsely tick untouched pending steps green if the job exited early!
        const pendingRows = livePlanEl.querySelectorAll(".plan-step.pending");
        const activeRows = livePlanEl.querySelectorAll(".plan-step.in_progress");
        if (pendingRows.length === 0) {
          activeRows.forEach((row) => {
            row.classList.remove("in_progress");
            row.classList.add("done");
            const firstIcon = row.firstElementChild;
            if (firstIcon) firstIcon.outerHTML = "<span>✓</span>";
          });
        } else {
          // Stop any infinite spinner on incomplete steps without lying that pending steps finished
          activeRows.forEach((row) => {
            row.classList.remove("in_progress");
            row.classList.add("pending");
            const firstIcon = row.firstElementChild;
            if (firstIcon) firstIcon.outerHTML = "<span>○</span>";
          });
        }
      } else {
        livePlanEl.remove();
      }
      livePlanEl = null;
    }
  }

  function commonPrefixLen(a, b) {
    const lim = Math.min(a.length, b.length);
    let i = 0;
    while (i < lim && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    return i;
  }

  function advanceWordAligned(text, pos, step) {
    let next = Math.min(text.length, pos + step);
    if (next >= text.length) return text.length;
    // Snap forward up to 8 chars to the nearest word boundary/punctuation for silky Antigravity-style flow
    const maxSnap = Math.min(text.length, next + 8);
    for (let i = next; i < maxSnap; i++) {
      const ch = text[i];
      if (ch === " " || ch === "\\n" || ch === "." || ch === "," || ch === ":" || ch === ";" || ch === ")") {
        return i + 1;
      }
    }
    return next;
  }

  function paintLiveStreamFrame(ts) {
    streamRafId = null;
    if (!liveStreamEl) return;
    if (streamTargetText.length > 0) {
      const mode = uiPrefs.streamMode || "turbo";
      const minIntervalMs = streamTargetText.length > 2200 ? 45 : (mode === "smooth" ? 28 : 24);
      const dt = streamLastPaintAt > 0 ? (ts - streamLastPaintAt) : minIntervalMs;
      if (dt >= minIntervalMs || streamShownLen === 0) {
        streamLastPaintAt = ts;
        const remaining = streamTargetText.length - streamShownLen;
        if (mode === "instant") {
          streamShownLen = streamTargetText.length;
        } else if (remaining > 0) {
          let step;
          if (mode === "smooth") {
            if (remaining <= 45) {
              step = Math.max(1, Math.min(4, Math.ceil(remaining * 0.16)));
            } else if (remaining <= 320) {
              step = Math.max(4, Math.min(14, Math.ceil(remaining * 0.08)));
            } else {
              step = Math.max(14, Math.min(42, Math.ceil(remaining * 0.12)));
            }
          } else {
            const dtScale = Math.max(0.8, Math.min(3.5, dt / 16.6));
            if (remaining <= 120) {
              step = Math.max(10, Math.min(28, Math.ceil(remaining * 0.28 * dtScale)));
            } else if (remaining <= 650) {
              step = Math.max(28, Math.min(84, Math.ceil(remaining * 0.18 * dtScale)));
            } else {
              step = Math.max(72, Math.min(220, Math.ceil(remaining * 0.22 * dtScale)));
            }
          }
          streamShownLen = advanceWordAligned(streamTargetText, streamShownLen, step);
        }
        if (streamShownLen !== streamLastRenderedLen) {
          streamLastRenderedLen = streamShownLen;
          if (!liveStreamDoneEl || !liveStreamTailEl) {
            liveStreamEl.innerHTML = '<div class="md-body"><div class="live-done"></div><div class="live-tail"></div></div>';
            liveStreamDoneEl = liveStreamEl.querySelector(".live-done");
            liveStreamTailEl = liveStreamEl.querySelector(".live-tail");
            streamDoneOffset = 0;
          }
          const slice = streamTargetText.slice(0, streamShownLen);
          const safeSplit = findSafeBlockSplit(slice);
          if (safeSplit < streamDoneOffset) {
            streamDoneOffset = 0;
            liveStreamDoneEl.innerHTML = "";
          }
          if (safeSplit > streamDoneOffset && safeSplit > 0) {
            liveStreamDoneEl.innerHTML = renderMarkdown(slice.slice(0, safeSplit));
            streamDoneOffset = safeSplit;
          }
          const tailSlice = slice.slice(streamDoneOffset);
          liveStreamTailEl.innerHTML = renderMarkdown(tailSlice) + '<span class="stream-cursor"></span>';
          scrollBottom(false);
        }
      }
      if (streamShownLen < streamTargetText.length) {
        streamRafId = requestAnimationFrame(paintLiveStreamFrame);
      }
    } else if (streamThinkingChars > 0) {
      liveStreamEl.innerHTML = "";
      liveStreamDoneEl = null;
      liveStreamTailEl = null;
      streamDoneOffset = 0;
    }
  }

  function renderLiveStream(detailJsonStr) {
    hideWelcome();
    let payload = null;
    try { payload = JSON.parse(detailJsonStr); } catch { return; }
    if (!payload) return;
    const rawChunk = String(payload.text || "");
    const assembledRaw =
      payload.is_delta === true && typeof payload.delta_offset === "number"
        ? (streamTargetText.slice(0, payload.delta_offset) + rawChunk)
        : rawChunk;
    const text = sanitizeStreamForUi(assembledRaw);
    const thinkingChars = Number(payload.thinking_chars || 0);
    const thinkingSec = Number(payload.thinking_sec || 0);
    const rawThinking = String(payload.thinking_text || "");
    let thinkingHeadline = String(payload.thinking_headline || "").trim();
    if (!thinkingHeadline && rawThinking) {
      thinkingHeadline = extractThoughtHeadlineJs(rawThinking);
    }
    if (thinkingHeadline && !text) {
      const shortH = thinkingHeadline.length > 62 ? thinkingHeadline.slice(0, 60) + "…" : thinkingHeadline;
      setLiveAccordionStatus("Thinking · " + shortH);
      updateLiveThoughtStrip(thinkingHeadline, rawThinking);
    } else if (thinkingSec > 0 && !text) {
      setLiveAccordionStatus("Thought for " + formatDurationShort(thinkingSec) + "…");
      if (rawThinking && rawThinking !== "Thinking…") {
        updateLiveThoughtStrip("Thought for " + formatDurationShort(thinkingSec), rawThinking);
      }
    } else if (thinkingChars > 0 && !text) {
      const k = thinkingChars >= 1000 ? (thinkingChars / 1000).toFixed(1) + "k" : String(thinkingChars);
      setLiveAccordionStatus("Thinking (" + k + " chars)…");
    }
    if (!text) return;
    // Answer text is now streaming cleanly -> tuck away the live thinking strip
    updateLiveThoughtStrip("", "");

    if (!liveStreamEl) {
      liveStreamEl = document.createElement("div");
      liveStreamEl.className = "live-stream-card";
      messagesEl.appendChild(liveStreamEl);
    }
    // Never flash/reset live text to 0 when prefix shifts slightly — clamp cleanly to Longest Common Prefix!
    if (streamTargetText.length > 0 && !text.startsWith(streamTargetText)) {
      const lcp = commonPrefixLen(streamTargetText, text);
      streamShownLen = Math.min(streamShownLen, lcp);
    }
    streamTargetText = text;
    if (thinkingChars > streamThinkingChars) {
      streamThinkingChars = thinkingChars;
    }
    if (streamRafId === null) {
      streamRafId = requestAnimationFrame(paintLiveStreamFrame);
    }
  }

  function updateSubworkerLiveStatus(detailJsonStr) {
    let payload = null;
    try { payload = JSON.parse(detailJsonStr); } catch { return; }
    if (!payload || !payload.job_id) return;
    subworkerCharMap[payload.job_id] = Math.max(
      subworkerCharMap[payload.job_id] || 0,
      Number(payload.total_chars || 0) + Number(payload.thinking_chars || 0)
    );
    const total = Object.values(subworkerCharMap).reduce((a, b) => a + b, 0);
    const count = Object.keys(subworkerCharMap).length;
    const k = total >= 1000 ? (total / 1000).toFixed(1) + "k" : String(total);
    setLiveAccordionStatus(count + " sub-worker(s) streaming (" + k + " chars)…");
  }

  function addLiveToolActivity(detailJsonStr) {
    let act = null;
    try { act = JSON.parse(detailJsonStr); } catch { return; }
    if (!act) return;
    resetLiveStreamBubble();
    updateLiveThoughtStrip("", "");
    ensureLiveAccordion("Running tools…");
    const items = Array.isArray(act.items) ? act.items : [];
    const turnNum = Number(act.turn || 0);
    if (turnNum > liveTurnCount) liveTurnCount = turnNum;
    liveToolTotal += items.length;
    refreshLivePhasePill();

    if (Number(act.thought_sec || 0) > 0 && liveAccBodyEl) {
      const thHead = extractThoughtHeadlineJs(act.thought_preview || "");
      const thLabel =
        "Thought for " +
        formatDurationShort(act.thought_sec) +
        (thHead ? " · " + thHead : "");
      liveAccBodyEl.appendChild(
        buildActRowEl({
          kind: "thought",
          label: thLabel,
          detail: act.thought_preview || "",
        })
      );
    }
    const turnSummary = String(act.summary || "").trim();
    if (liveAccBodyEl && (turnSummary || items.length > 0)) {
      const blk = document.createElement("div");
      blk.className = "turn-block";
      if (turnNum > 0 && turnSummary) {
        const th = document.createElement("div");
        th.className = "turn-hdr";
        th.innerHTML =
          '<span class="spinner"></span>' +
          '<span>Turn ' + escHtml(String(turnNum)) + " · " + escHtml(turnSummary) + "</span>" +
          '<span class="turn-meta"></span>';
        blk.appendChild(th);
        liveTurnHeaders[turnNum] = th;
      }
      const list = document.createElement("div");
      list.className = turnSummary ? "turn-items" : "act-group-list open";
      items.forEach((it) => {
        list.appendChild(buildActRowEl(it));
      });
      blk.appendChild(list);
      liveAccBodyEl.appendChild(blk);
    }
    const focusLbl =
      (items.length > 0 && items[items.length - 1] && items[items.length - 1].label) ||
      turnSummary ||
      "Running tools…";
    setLiveAccordionStatus(focusLbl);
    scrollBottom(false);
  }

  function markLiveTurnDone(detailJsonStr) {
    let info = null;
    try { info = JSON.parse(detailJsonStr); } catch { return; }
    if (!info) return;
    resetLiveStreamBubble();
    const turnNum = Number(info.turn || 0);
    const hdr = liveTurnHeaders[turnNum];
    if (hdr) {
      hdr.classList.add("done");
      const sp = hdr.querySelector(".spinner");
      if (sp) {
        const chk = document.createElement("span");
        chk.className = "turn-check";
        chk.textContent = "✓";
        sp.replaceWith(chk);
      }
      const metaEl = hdr.querySelector(".turn-meta");
      const ms = Number(info.elapsed_ms || 0);
      if (metaEl && ms > 0) {
        metaEl.textContent = ms >= 1000 ? (ms / 1000).toFixed(1) + "s" : ms + "ms";
      }
    }
    const nextModel = String(info.next_model || "").trim();
    if (nextModel) {
      livePhaseBadgeText = nextModel;
      refreshLivePhasePill();
      setLiveAccordionStatus("Reasoning with " + nextModel + "…");
    } else {
      setLiveAccordionStatus("Synthesizing results…");
    }
  }

  function renderArtifactCard(detailJsonStr) {
    hideWelcome();
    let info = null;
    try { info = JSON.parse(detailJsonStr); } catch { return; }
    if (!info || !info.path) return;
    const card = document.createElement("div");
    card.className = "artifact-card";
    const meta = document.createElement("div");
    meta.className = "artifact-meta";
    const t = document.createElement("div");
    t.className = "artifact-title";
    t.textContent = "📄 " + (info.title || info.name || "Artifact");
    const p = document.createElement("div");
    p.className = "artifact-path";
    p.textContent = info.path;
    meta.appendChild(t);
    meta.appendChild(p);
    const btn = document.createElement("button");
    btn.className = "review-btn";
    btn.textContent = "Open";
    btn.onclick = () => vscode.postMessage({ type: "openFile", path: info.path });
    card.appendChild(meta);
    card.appendChild(btn);
    if (liveTimelineEl && liveTimelineEl.parentNode) {
      messagesEl.insertBefore(card, liveTimelineEl);
    } else {
      messagesEl.appendChild(card);
    }
    scrollBottom();
  }

  function renderLivePlan(stepsJsonStr) {
    hideWelcome();
    let steps = [];
    try { steps = JSON.parse(stepsJsonStr); } catch { return; }
    if (!Array.isArray(steps) || steps.length === 0) return;
    if (!livePlanEl) {
      livePlanEl = document.createElement("div");
      livePlanEl.className = "plan-card";
      if (liveTimelineEl && liveTimelineEl.parentNode) {
        messagesEl.insertBefore(livePlanEl, liveTimelineEl);
      } else {
        messagesEl.appendChild(livePlanEl);
      }
    }
    let html = '<div class="plan-hdr">Task Plan</div>';
    steps.forEach((st) => {
      const s = String(st.status || "pending");
      const icon =
        s === "done" ? "<span>✓</span>" :
        s === "in_progress" ? '<span class="spinner"></span>' :
        s === "failed" ? "<span>✕</span>" :
        "<span>○</span>";
      html += '<div class="plan-step ' + escHtml(s) + '">' + icon + '<span>' + escHtml(st.title || "") + "</span></div>";
    });
    livePlanEl.innerHTML = html;
    scrollBottom();
  }

  function addLiveStep(detail, stage) {
    const raw = String(detail || "").trim();
    if (!raw) return;
    // Detect Adaptive Effort phase announcement -> promote cleanly into header badge instead of noisy line
    const adaptM = raw.match(/Adaptive Effort Turn 0:\\s*(.+?)\\s*\\(fast tools\\)\\s*→\\s*(.+?)\\s*\\([^()]+\\)\\s*$/i);
    if (adaptM) {
      livePhaseBadgeText = adaptM[1].trim() + " → " + adaptM[2].trim();
      refreshLivePhasePill();
      setLiveAccordionStatus("Gathering workspace context (" + adaptM[1].trim() + ")…");
      return;
    }
    // Keep low-level connection plumbing ONLY in the live header, never cluttering the step timeline
    const isPlumbing =
      stage === "boot" ||
      stage === "scan" ||
      stage === "dispatch" ||
      /^(?:Connecting\\.\\.\\.|Scanning workspace\\.\\.\\.|Running Chrome agent|Dispatching to Lead)/i.test(raw);
    if (isPlumbing) {
      setLiveAccordionStatus(raw);
      return;
    }
    // Render failovers concisely as a calm amber notice
    if (stage === "failover" || /Auto-failover:/i.test(raw)) {
      const cachedM = raw.match(/(\\d+)\\s+cached tool result/i);
      const compact = cachedM
        ? "↻ Switched Chrome profile (carrying " + cachedM[1] + " cached tool results)"
        : "↻ Switched Chrome profile — continuing…";
      setLiveAccordionStatus(compact);
      if (liveAccBodyEl) {
        liveAccBodyEl.appendChild(buildActRowEl({ kind: "failover", label: compact }));
      }
      scrollBottom(false);
      return;
    }
    setLiveAccordionStatus(raw);
    if (liveAccBodyEl) {
      liveAccBodyEl.appendChild(buildActRowEl({ kind: "step", label: raw }));
    }
    scrollBottom(false);
  }

  function updateActionBtnState() {
    const hasDraft = promptEl.value.trim().length > 0;
    if (parallelSendBtn) {
      parallelSendBtn.classList.toggle("show", Boolean(isBusy && hasDraft));
    }
    if (isBusy && !hasDraft) {
      actionBtn.classList.add("stop");
      actionIcon.innerHTML = '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none"/>';
      actionBtn.title = "Stop";
    } else if (isBusy && hasDraft) {
      actionBtn.classList.remove("stop");
      actionIcon.innerHTML = queueMode === "direct"
        ? '<path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/>'
        : '<path d="M12 19V5M5 12l7-7 7 7"/>';
      actionBtn.title = queueMode === "direct" ? "Direct Send (interrupt current)" : "Add to Queue (Enter)";
    } else {
      actionBtn.classList.remove("stop");
      actionIcon.innerHTML = '<path d="M12 19V5M5 12l7-7 7 7"/>';
      actionBtn.title = "Send (Enter)";
    }
  }

  function setBusy(busy) {
    isBusy = busy;
    if (!busy) {
      clearLiveTimeline();
    }
    updateActionBtnState();
  }

  let imgLightboxEl = null;
  function openImageLightbox(dataUrl, altLabel) {
    if (!dataUrl) return;
    if (!imgLightboxEl) {
      imgLightboxEl = document.createElement("div");
      imgLightboxEl.className = "img-lightbox";
      imgLightboxEl.onclick = () => imgLightboxEl.classList.remove("show");
      document.body.appendChild(imgLightboxEl);
    }
    imgLightboxEl.innerHTML = "";
    const big = document.createElement("img");
    big.src = dataUrl;
    big.alt = altLabel || "Image preview";
    imgLightboxEl.appendChild(big);
    imgLightboxEl.classList.add("show");
  }

  function renderUserMessage(msg) {
    hideWelcome();
    const row = document.createElement("div");
    row.className = "user-row";
    const imgLabels = new Set();
    if (Array.isArray(msg.images) && msg.images.length > 0) {
      const imgDiv = document.createElement("div");
      imgDiv.className = "user-images";
      msg.images.forEach((im) => {
        if (!im || !im.dataUrl) return;
        if (im.label) imgLabels.add(im.label);
        const imgEl = document.createElement("img");
        imgEl.className = "user-img-thumb";
        imgEl.src = im.dataUrl;
        imgEl.title = im.label || "Click to enlarge";
        imgEl.onclick = () => openImageLightbox(im.dataUrl, im.label);
        imgDiv.appendChild(imgEl);
      });
      if (imgDiv.childNodes.length > 0) row.appendChild(imgDiv);
    }
    const nonImgFiles = (Array.isArray(msg.files) ? msg.files : []).filter((f) => !imgLabels.has(f));
    if (nonImgFiles.length > 0) {
      const fDiv = document.createElement("div");
      fDiv.className = "user-files";
      nonImgFiles.forEach((f) => {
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

    if (msg.msgId) {
      const acts = document.createElement("div");
      acts.className = "user-actions";
      const undoBtn = document.createElement("button");
      undoBtn.className = "undo-pt-btn";
      undoBtn.textContent = "↩ Undo to this point";
      undoBtn.title = "Revert file edits & conversation back to this message";
      undoBtn.onclick = () => {
        if (isBusy) return;
        acts.classList.add("confirming");
        acts.innerHTML = "";
        const box = document.createElement("span");
        box.className = "undo-pt-confirm";
        box.textContent = "Revert files & chat from here?";
        const yes = document.createElement("button");
        yes.className = "yes";
        yes.textContent = "Undo";
        yes.onclick = () => vscode.postMessage({ type: "undoToPoint", msgId: msg.msgId });
        const no = document.createElement("button");
        no.textContent = "Cancel";
        no.onclick = () => {
          acts.classList.remove("confirming");
          acts.innerHTML = "";
          acts.appendChild(forkBtn);
          acts.appendChild(undoBtn);
        };
        box.appendChild(yes);
        box.appendChild(no);
        acts.appendChild(box);
      };
      const forkBtn = document.createElement("button");
      forkBtn.className = "undo-pt-btn";
      forkBtn.textContent = "⑂ Fork";
      forkBtn.title = "Fork conversation from here into a new chat window";
      forkBtn.onclick = () => {
        if (isBusy) return;
        vscode.postMessage({ type: "forkFromPoint", msgId: msg.msgId });
      };
      acts.appendChild(forkBtn);
      acts.appendChild(undoBtn);
      row.appendChild(acts);
    }
    messagesEl.appendChild(row);
  }

  function extractRoleChipsFromSteps(stepLog, isOrchestrator) {
    const roles = [];
    if (isOrchestrator) roles.push("lead");
    (stepLog || []).forEach((s) => {
      const d = String(s.detail || "");
      const mAll = d.match(/\\[(coder|reviewer|researcher|architect|tester|debugger)\\b/gi) || [];
      mAll.forEach((tok) => {
        const r = tok.replace("[", "").toLowerCase();
        if (!roles.includes(r)) roles.push(r);
      });
    });
    return roles;
  }

  function renderAssistantTurn(msg) {
    hideWelcome();
    const turn = document.createElement("div");
    turn.className = "assistant-turn";

    const completed = msg.completed || [];
    const failed = msg.failed || [];
    const secs = msg.elapsedSec || 1;
    const stepLog = Array.isArray(msg.stepLog) ? msg.stepLog : [];
    const activityLog = Array.isArray(msg.activityLog) ? msg.activityLog : [];
    const roleChips = extractRoleChipsFromSteps(stepLog, Boolean(msg.isOrchestrator));
    const chipsHtml = roleChips.length > 0
      ? '<span class="role-chips">' + roleChips.map((r) => '<span class="role-chip ' + escHtml(r) + '">' + escHtml(r) + "</span>").join("") + "</span>"
      : "";
    const em = msg.executedMeta || {};
    const firstJob = completed[0] || {};
    const exProv = String(em.provider || firstJob.executed_provider || "").toLowerCase();
    const exModel = String(em.model || firstJob.executed_model || "").trim();
    const exLane = String(em.lane || firstJob.executed_lane || "").toLowerCase();
    const exSlot = String(em.slotLabel || firstJob.executed_slot_label || firstJob.assigned_slot_id || "").trim();
    const execBadgeHtml = (() => {
      if (!exProv && !exModel) return "";
      const provBadge = exProv === "claude" ? "✳ Claude" : exProv === "deepseek" ? "👁 DeepSeek" : "✦ Gemini";
      const laneBadge = exLane === "zero_dom" ? "⚡ Zero-DOM" : exLane ? "🌐 Tab" : "";
      const parts = [provBadge, exModel, laneBadge, exSlot].filter(Boolean);
      const cls = exProv === "claude" ? "claude" : exProv === "deepseek" ? "deepseek" : "gemini";
      return '<span class="exec-badge ' + cls + '">' + escHtml(parts.join(" · ")) + "</span>";
    })();

    // Flatten structured activity rows (Thoughts + per-tool actions) for Antigravity-style nested tree
    const flatActItems = [];
    let readCount = 0;
    let cmdCount = 0;
    let editCount = 0;
    activityLog.forEach((entry) => {
      if (Number(entry.thought_sec || 0) > 0) {
        const thHead = extractThoughtHeadlineJs(entry.thought_preview || "");
        flatActItems.push({
          kind: "thought",
          label: "Thought for " + formatDurationShort(entry.thought_sec) + (thHead ? " · " + thHead : ""),
          detail: entry.thought_preview || "",
        });
      }
      (entry.items || []).forEach((it) => {
        flatActItems.push(it);
        if (it.kind === "read" || it.kind === "search" || it.kind === "lsp") readCount++;
        else if (it.kind === "cmd" || it.kind === "verify" || it.kind === "git") cmdCount++;
        else if (it.kind === "edit") editCount++;
      });
    });
    if (Number(msg.finalThoughtSec || 0) > 0) {
      const finalHead = extractThoughtHeadlineJs(msg.finalThoughtPreview || "");
      flatActItems.push({
        kind: "thought",
        label: "Thought for " + formatDurationShort(msg.finalThoughtSec) + (finalHead ? " · " + finalHead : ""),
        detail: msg.finalThoughtPreview || "",
      });
    }

    const summaryParts = [];
    if (readCount > 0) summaryParts.push("Explored " + readCount + (readCount === 1 ? " file" : " files"));
    if (editCount > 0) summaryParts.push("edited " + editCount + (editCount === 1 ? " file" : " files"));
    if (cmdCount > 0) summaryParts.push("ran " + cmdCount + (cmdCount === 1 ? " command" : " commands"));
    const groupSummaryTitle =
      summaryParts.length > 0
        ? summaryParts.join(", ").replace(/^./, (c) => c.toUpperCase())
        : stepLog.length > 0
          ? "Completed " + stepLog.length + " step(s)"
          : "Execution details";

    const toggle = document.createElement("div");
    toggle.className = "worked-toggle";
    toggle.innerHTML =
      "<span>Worked for " + escHtml(formatDurationShort(secs)) + "</span>" +
      execBadgeHtml +
      chipsHtml +
      ' <span class="wt-chev">›</span>';

    const details = document.createElement("div");
    details.className = "worked-details";
    toggle.onclick = () => {
      const open = details.classList.toggle("open");
      const c = toggle.querySelector(".wt-chev");
      if (c) c.textContent = open ? "⌄" : "›";
    };

    // Nested Antigravity-style group ("Explored N files, ran M commands ⌄")
    if (flatActItems.length > 0) {
      const grpHdr = document.createElement("div");
      grpHdr.className = "act-group-hdr";
      grpHdr.innerHTML = "<span>" + escHtml(groupSummaryTitle) + '</span><span class="act-chev">⌄</span>';
      const grpList = document.createElement("div");
      grpList.className = "act-group-list open";
      grpHdr.onclick = () => {
        const open = grpList.classList.toggle("open");
        const ch = grpHdr.querySelector(".act-chev");
        if (ch) ch.textContent = open ? "⌄" : "›";
      };
      flatActItems.forEach((it) => grpList.appendChild(buildActRowEl(it)));
      details.appendChild(grpHdr);
      details.appendChild(grpList);
    } else if (stepLog.length > 0) {
      stepLog.forEach((st) => {
        const sl = document.createElement("div");
        sl.className = "step-log-line";
        sl.textContent = "✓ " + st.detail;
        details.appendChild(sl);
      });
    }
    completed.forEach((job) => {
      const wRow = document.createElement("div");
      wRow.className = "worker-row";
      const slot = job.assigned_slot_id ? " (" + job.assigned_slot_id + ")" : "";
      const vStatus = job.verify_status && job.verify_status !== "skipped" ? " · " + job.verify_status : "";
      wRow.innerHTML = '<span><span class="badge ok">DONE</span> ' + escHtml((job.task_name || "Agent") + slot + vStatus) + "</span>";
      details.appendChild(wRow);
    });
    const formatErrLabel = (code) => {
      const c = String(code || "FAILED");
      if (c === "UPSTREAM_ERROR") return "Gemini Server Error (UPSTREAM_ERROR)";
      if (c === "STREAM_STALL") return "Stream Stalled (STREAM_STALL)";
      if (c === "DOM_ERROR") return "DOM Selector Error (DOM_ERROR)";
      return c;
    };
    failed.forEach((job) => {
      const wRow = document.createElement("div");
      wRow.className = "worker-row";
      const det = job.error_detail || job.summary || "";
      wRow.innerHTML =
        '<span><span class="badge err">ERR</span> ' +
        escHtml(formatErrLabel(job.error_code || job.status || "Error") + (det ? " — " + det : "")) +
        "</span>";
      details.appendChild(wRow);
    });

    turn.appendChild(toggle);
    turn.appendChild(details);

    const fullMd =
      msg.markdown ||
      completed.map((j) => j.full_markdown || j.full_summary || "").filter(Boolean).join("\\n\\n");

    const askMatch = fullMd.match(/^<!--ORBIT_ASK_USER:([\\s\\S]*?)-->/);
    if (askMatch) {
      let askObj = null;
      try { askObj = JSON.parse(askMatch[1]); } catch {}
      if (askObj && askObj.question) {
        const askCard = document.createElement("div");
        askCard.className = "ask-card";
        const qEl = document.createElement("div");
        qEl.className = "ask-q";
        qEl.textContent = askObj.question;
        askCard.appendChild(qEl);
        if (Array.isArray(askObj.options) && askObj.options.length > 0) {
          const optsDiv = document.createElement("div");
          optsDiv.className = "ask-opts";
          askObj.options.forEach((opt) => {
            const b = document.createElement("button");
            b.className = "ask-opt-btn";
            b.textContent = String(opt);
            b.onclick = () => {
              if (isBusy) return;
              optsDiv.querySelectorAll("button").forEach((x) => { x.disabled = true; });
              vscode.postMessage({
                type: "sendPrompt",
                text: String(opt),
                mode: agentMode,
                verifyCmd: verifyEl.value,
                safetyMode,
              });
            };
            optsDiv.appendChild(b);
          });
          askCard.appendChild(optsDiv);
        }
        turn.appendChild(askCard);
      }
    }

    const cmdGateMatch = fullMd.match(/^<!--ORBIT_CMD_APPROVAL:([\\s\\S]*?)-->/);
    if (cmdGateMatch) {
      let gateObj = null;
      try { gateObj = JSON.parse(cmdGateMatch[1]); } catch {}
      if (gateObj && gateObj.command) {
        const gateCard = document.createElement("div");
        gateCard.className = "ask-card";
        const qEl = document.createElement("div");
        qEl.className = "ask-q";
        qEl.textContent = "⚠ Command Safety Gate — " + (gateObj.reason || "Confirm command");
        gateCard.appendChild(qEl);
        const pre = document.createElement("pre");
        pre.style.margin = "0";
        pre.style.fontSize = "11.5px";
        pre.textContent = gateObj.command;
        gateCard.appendChild(pre);
        const optsDiv = document.createElement("div");
        optsDiv.className = "ask-opts";
        const allowB = document.createElement("button");
        allowB.className = "ask-opt-btn";
        allowB.textContent = "Allow Once";
        allowB.onclick = () => {
          allowB.disabled = true;
          denyB.disabled = true;
          vscode.postMessage({ type: "runCodeInTerminal", code: gateObj.command });
          vscode.postMessage({
            type: "sendPrompt",
            text: "User approved and ran the command in terminal: " + gateObj.command + ". Proceed to verify and continue.",
            mode: agentMode,
            verifyCmd: verifyEl.value,
            safetyMode,
          });
        };
        const denyB = document.createElement("button");
        denyB.className = "ask-opt-btn";
        denyB.textContent = "Deny";
        denyB.onclick = () => {
          allowB.disabled = true;
          denyB.disabled = true;
          vscode.postMessage({
            type: "sendPrompt",
            text: "User denied running " + gateObj.command + ". Choose a safer alternative.",
            mode: agentMode,
            verifyCmd: verifyEl.value,
            safetyMode,
          });
        };
        optsDiv.appendChild(allowB);
        optsDiv.appendChild(denyB);
        gateCard.appendChild(optsDiv);
        turn.appendChild(gateCard);
      }
    }

    const planAppMatch = fullMd.match(/^<!--ORBIT_PLAN_APPROVAL:([\\s\\S]*?)-->/);
    let planApprovalObj = null;
    if (planAppMatch) {
      try { planApprovalObj = JSON.parse(planAppMatch[1]); } catch {}
    }

    const displayMd = askMatch
      ? fullMd.replace(/^<!--ORBIT_ASK_USER:[\\s\\S]*?-->\\s*/, "").replace(/^\\*\\*[^*]+\\*\\*\\s*/, "")
      : cmdGateMatch
        ? ""
        : planAppMatch
          ? fullMd.replace(/^<!--ORBIT_PLAN_APPROVAL:[\\s\\S]*?-->\\s*/, "")
          : fullMd;
    const mdContainer = document.createElement("div");
    mdContainer.className = "md-body";
    if (displayMd.trim()) {
      mdContainer.innerHTML = renderMarkdown(displayMd);
    } else if (!askMatch && failed.length > 0) {
      mdContainer.innerHTML =
        '<div class="error-box">' +
        failed
          .map((f) => {
            const lbl = formatErrLabel(f.error_code || "FAILED");
            const det = f.error_detail || f.summary || "";
            const att = f.attempts ? " (" + f.attempts + "/" + (f.max_retries || f.attempts) + " attempts)" : "";
            return escHtml(lbl + att + (det ? ": " + det : ""));
          })
          .join("<br/>") +
        "</div>";
    } else if (!askMatch) {
      if ((msg.changeStats && msg.changeStats.files > 0) || completed.length > 0) {
        mdContainer.innerHTML = "<p>Completed requested file updates.</p>";
      } else {
        mdContainer.innerHTML = '<div class="error-box">No output received from Gemini — please retry.</div>';
      }
    }

    mdContainer.querySelectorAll("[data-code-b64]").forEach((btn) => {
      btn.onclick = () => {
        const b64 = btn.getAttribute("data-code-b64") || "";
        vscode.postMessage({ type: "copyCode", code: decodeURIComponent(escape(atob(b64))) });
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = "Copy"; }, 1400);
      };
    });
    mdContainer.querySelectorAll("[data-apply-b64]").forEach((btn) => {
      btn.onclick = () => {
        const b64 = btn.getAttribute("data-apply-b64") || "";
        vscode.postMessage({ type: "applyCodeToEditor", code: decodeURIComponent(escape(atob(b64))) });
        btn.textContent = "Applied";
        setTimeout(() => { btn.textContent = "Apply"; }, 1400);
      };
    });
    mdContainer.querySelectorAll("[data-run-b64]").forEach((btn) => {
      btn.onclick = () => {
        const b64 = btn.getAttribute("data-run-b64") || "";
        vscode.postMessage({ type: "runCodeInTerminal", code: decodeURIComponent(escape(atob(b64))) });
        btn.textContent = "Running";
        setTimeout(() => { btn.textContent = "Run"; }, 1400);
      };
    });
    mdContainer.querySelectorAll("[data-open-file]").forEach((lnk) => {
      lnk.onclick = () => vscode.postMessage({ type: "openFile", path: lnk.getAttribute("data-open-file") });
    });
    turn.appendChild(mdContainer);

    if (planApprovalObj) {
      const paCard = document.createElement("div");
      paCard.className = "plan-approval-card";
      const metaDiv = document.createElement("div");
      metaDiv.className = "artifact-meta";
      metaDiv.innerHTML =
        '<div class="artifact-title">📋 ' + escHtml(planApprovalObj.title || "Implementation Plan") + "</div>" +
        '<div class="artifact-path">' + escHtml(planApprovalObj.path || "") + "</div>";
      const btns = document.createElement("div");
      btns.className = "approval-btns";
      if (planApprovalObj.path) {
        const openB = document.createElement("button");
        openB.className = "review-btn";
        openB.textContent = "Open";
        openB.onclick = () => vscode.postMessage({ type: "openFile", path: planApprovalObj.path });
        btns.appendChild(openB);
      }
      const goBtn = document.createElement("button");
      goBtn.className = "btn-approve";
      goBtn.textContent = "Proceed ✓";
      goBtn.onclick = () => {
        if (isBusy) return;
        goBtn.disabled = true;
        revBtn.disabled = true;
        // Two-Phase Plan -> Execute Handoff: when in Orchestrator mode, delegate execution
        // to the fast configured Executor (workerModel + workerEffort) to save Planner quota!
        const useExecutorHandoff = agentMode === "orchestrator" && Boolean(workerModel);
        vscode.postMessage({
          type: "sendPrompt",
          text: "Approved — please proceed to execute the plan step-by-step.",
          mode: useExecutorHandoff ? "single" : agentMode,
          model: useExecutorHandoff ? workerModel : (agentMode === "orchestrator" ? orchModel : selectedModel),
          effort: useExecutorHandoff ? workerEffort : (agentMode === "orchestrator" ? orchEffort : selectedEffort),
          verifyCmd: verifyEl.value,
          safetyMode,
        });
      };
      const revBtn = document.createElement("button");
      revBtn.className = "btn-discard";
      revBtn.textContent = "Revise";
      revBtn.onclick = () => {
        promptEl.value = "Revise the plan: ";
        promptEl.focus();
        updateActionBtnState();
      };
      btns.appendChild(goBtn);
      btns.appendChild(revBtn);
      paCard.appendChild(metaDiv);
      paCard.appendChild(btns);
      turn.appendChild(paCard);
    }

    (msg.stagedPendingJobs || []).forEach((jid) => {
      const appCard = document.createElement("div");
      appCard.className = "approval-card";
      appCard.innerHTML = "<span>Apply staged edits?</span>";
      const btns = document.createElement("div");
      btns.className = "approval-btns";
      const okBtn = document.createElement("button");
      okBtn.className = "btn-approve";
      okBtn.textContent = "Apply";
      okBtn.onclick = () => { vscode.postMessage({ type: "applyStaged", jobId: jid }); appCard.remove(); };
      const noBtn = document.createElement("button");
      noBtn.className = "btn-discard";
      noBtn.textContent = "Discard";
      noBtn.onclick = () => { vscode.postMessage({ type: "discardStaged", jobId: jid }); appCard.remove(); };
      btns.appendChild(okBtn);
      btns.appendChild(noBtn);
      appCard.appendChild(btns);
      turn.appendChild(appCard);
    });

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
      reviewBtn.textContent = n > 1 ? "Review All" : "Review";
      reviewBtn.title = n > 1 ? "Open all " + n + " files in one scrollable Multi-File Diff tab" : "Open side-by-side diff";
      reviewBtn.onclick = () => vscode.postMessage({ type: "reviewFiles", files: stats.files });
      bar.appendChild(left);
      bar.appendChild(reviewBtn);
      card.appendChild(bar);

      const listEl = document.createElement("div");
      listEl.className = "change-list";
      stats.files.forEach((f) => {
        const dispRel = String(f.rel || "").replace(/^_abs\\/([A-Za-z])\\//, "$1:/");
        const row = document.createElement("div");
        row.className = "change-item";
        row.innerHTML =
          '<span class="change-item-left"><span class="ext-badge">' + escHtml(fileExt(dispRel)) +
          '</span><span class="change-item-name" title="' + escHtml(dispRel) + '">' + escHtml(dispRel) +
          '</span></span><span><span class="diff-add">+' + (f.added || 0) +
          '</span> <span class="diff-del">-' + (f.removed || 0) + "</span></span>";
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

    const footer = document.createElement("div");
    footer.className = "msg-footer";

    const copyAllBtn = document.createElement("button");
    copyAllBtn.className = "foot-btn";
    copyAllBtn.textContent = "⧉";
    copyAllBtn.title = "Copy";
    copyAllBtn.onclick = () => {
      vscode.postMessage({ type: "copyText", text: fullMd });
      copyAllBtn.textContent = "✓";
      setTimeout(() => { copyAllBtn.textContent = "⧉"; }, 1200);
    };
    footer.appendChild(copyAllBtn);

    const undoJob = completed.find((j) => j.backup_id && j.job_id);
    if (undoJob) {
      const undoBtn = document.createElement("button");
      undoBtn.className = "foot-btn";
      undoBtn.textContent = "↩";
      undoBtn.title = "Undo file changes";
      undoBtn.onclick = () => vscode.postMessage({ type: "rollback", jobId: undoJob.job_id });
      footer.appendChild(undoBtn);
    }

    if (msg.promptText) {
      const retryBtn = document.createElement("button");
      retryBtn.className = "foot-btn";
      retryBtn.textContent = "↻";
      retryBtn.title = "Retry";
      retryBtn.onclick = () => {
        if (!isBusy) {
          dispatchPromptItem({
            text: msg.promptText,
            mode: agentMode,
            model: agentMode === "orchestrator" ? orchModel : selectedModel,
            effort: agentMode === "orchestrator" ? orchEffort : selectedEffort,
            verifyCmd: verifyEl.value,
            safetyMode,
          });
        }
      };
      footer.appendChild(retryBtn);
    }

    const timeSpan = document.createElement("span");
    timeSpan.className = "foot-time";
    const ts = msg.timestamp || Date.now();
    timeSpan.setAttribute("data-ts", String(ts));
    timeSpan.textContent = formatRelTime(ts);
    footer.appendChild(timeSpan);

    turn.appendChild(footer);
    messagesEl.appendChild(turn);
  }

  function expandSlashCommand(raw) {
    const t = raw.trim();
    if (/^\\/plan(?:\\s+|$)/i.test(t)) {
      const rest = t.replace(/^\\/plan\\s*/i, "").trim();
      return (
        "Before editing any files, inspect the relevant code and create a clear step-by-step plan using " +
        '<write_artifact name="implementation_plan.md" title="Implementation Plan" request_approval="true">...</write_artifact> ' +
        "and pause for my Proceed/Revise approval. Goal: " + (rest || "Analyze the current task and propose an implementation plan.")
      );
    }
    if (/^\\/fix(?:\\s+|$)/i.test(t)) {
      const rest = t.replace(/^\\/fix\\s*/i, "").trim();
      return "Inspect live IDE errors via <get_diagnostics /> and fix them step-by-step, verifying after edits. " + rest;
    }
    if (/^\\/review(?:\\s+|$)/i.test(t)) {
      const rest = t.replace(/^\\/review\\s*/i, "").trim();
      return "Run <git_status /> and <git_diff /> to review current workspace changes for bugs, edge cases, and performance issues. " + rest;
    }
    if (/^\\/test(?:\\s+|$)/i.test(t)) {
      const rest = t.replace(/^\\/test\\s*/i, "").trim();
      return "Run the project's test/build suite via <run_cmd>, inspect any failures, and fix them cleanly. " + rest;
    }
    if (/^\\/create-skill\\b/i.test(t)) {
      const rest = t.replace(/^\\/create-skill\\s*/i, "").trim();
      return "Load <read_skill name=\\"skill-creator\\" /> and create a clean reusable SKILL.md via <create_skill> for: " + (rest || "my workflow");
    }
    return t;
  }

  function sendCurrent() {
    hideCmdPop();
    const rawText = promptEl.value.trim();
    if (/^\\/agents\\s*$/i.test(rawText)) {
      promptEl.value = "";
      vscode.postMessage({ type: "openAgentsMd" });
      updateActionBtnState();
      return;
    }
    if (/^\\/compact\\s*$/i.test(rawText)) {
      promptEl.value = "";
      vscode.postMessage({ type: "compactSession" });
      updateActionBtnState();
      return;
    }
    const text = expandSlashCommand(rawText);
    if (isBusy) {
      if (!text) {
        vscode.postMessage({ type: "stopRun" });
        return;
      }
      promptEl.value = "";
      promptEl.style.height = "auto";
      const item = {
        text,
        mode: agentMode,
        model: agentMode === "orchestrator" ? orchModel : selectedModel,
        effort: agentMode === "orchestrator" ? orchEffort : selectedEffort,
        verifyCmd: verifyEl.value,
        safetyMode,
      };
      if (queueMode === "direct") {
        dispatchDirectNow(item);
      } else {
        promptQueue.push(item);
        renderQueueTray();
      }
      updateActionBtnState();
      return;
    }
    if (!text) return;
    promptEl.value = "";
    promptEl.style.height = "auto";
    dispatchPromptItem({
      text,
      mode: agentMode,
      model: agentMode === "orchestrator" ? orchModel : selectedModel,
      effort: agentMode === "orchestrator" ? orchEffort : selectedEffort,
      verifyCmd: verifyEl.value,
      safetyMode,
    });
    updateActionBtnState();
  }

  actionBtn.onclick = sendCurrent;
  if (parallelSendBtn) {
    parallelSendBtn.onclick = () => {
      hideCmdPop();
      const rawText = promptEl.value.trim();
      const text = expandSlashCommand(rawText);
      if (!text) return;
      promptEl.value = "";
      promptEl.style.height = "auto";
      dispatchParallelItem({
        text,
        mode: agentMode,
        model: agentMode === "orchestrator" ? orchModel : selectedModel,
        effort: agentMode === "orchestrator" ? orchEffort : selectedEffort,
        verifyCmd: verifyEl.value,
        safetyMode,
      });
      updateActionBtnState();
    };
  }
  promptEl.addEventListener("keydown", (e) => {
    if (cmdPop.classList.contains("show") && cmdItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        cmdActiveIdx = (cmdActiveIdx + 1) % cmdItems.length;
        renderCmdPop();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        cmdActiveIdx = (cmdActiveIdx - 1 + cmdItems.length) % cmdItems.length;
        renderCmdPop();
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        applyCmdSelection(cmdActiveIdx);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        hideCmdPop();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendCurrent();
    }
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "status") {
      if (typeof msg.title === "string") convTitleEl.textContent = msg.title;
      const statusSig = JSON.stringify({
        online: Boolean(msg.online),
        v: msg.caps?.app_version || "",
        sel: msg.caps?.selected_model || "",
        am: msg.caps?.active_model || "",
        om: msg.caps?.orchestrator_model || "",
        oe: msg.caps?.orchestrator_effort || "",
        wm: msg.caps?.worker_model || "",
        we: msg.caps?.worker_effort || "",
        gm: msg.caps?.gemini_mode || "",
        me: msg.caps?.model_efforts || null,
        mods: msg.caps?.available_models || null,
        provs: msg.caps?.providers || null,
        qbm: msg.caps?.quota_by_model || null,
        amq: msg.caps?.active_model_quota || null,
        tot: msg.caps?.total_slots || 0,
        man: msg.caps?.manual_slot_models || false,
        sm: msg.caps?.slot_models || null,
        bg: (msg.caps?.bg_processes || []).length,
        sqr: msg.caps?.smart_quota_routing,
        ser: msg.caps?.smart_effort_routing,
        qar: msg.caps?.quota_auto_reset_tracker,
        ave: msg.caps?.auto_verify_edits,
        zd: msg.caps?.zero_dom_mode,
        scg: msg.caps?.safe_cmd_gate,
      });
      if (msg.online && msg.caps) {
        lastCaps = msg.caps;
        dotEl.classList.add("on");
        if (statusSig !== lastStatusRenderSig) {
          lastStatusRenderSig = statusSig;
          if (msg.caps.model_efforts && typeof msg.caps.model_efforts === "object" && Date.now() >= modelSyncLockUntil) {
            const mergedEff = { ...msg.caps.model_efforts, ...effortByModel };
            for (const [k, v] of Object.entries(msg.caps.model_efforts)) {
              if (!effortByModel[k] && v) mergedEff[k] = v;
            }
            effortByModel = mergedEff;
          }
          renderDynamicModels(msg.caps);
          if (Date.now() >= modelSyncLockUntil) {
            if (msg.caps.gemini_mode === "task" || msg.caps.gemini_mode === "chat") {
              sessionMode = msg.caps.gemini_mode;
            }
            if (msg.caps.orchestrator_model) orchModel = canonicalCatalogName(msg.caps.orchestrator_model) || msg.caps.orchestrator_model;
            if (msg.caps.orchestrator_effort) orchEffort = msg.caps.orchestrator_effort;
            if (msg.caps.worker_model) workerModel = canonicalCatalogName(msg.caps.worker_model) || msg.caps.worker_model;
            if (msg.caps.worker_effort) workerEffort = msg.caps.worker_effort;
            if (typeof msg.caps.manual_slot_models === "boolean") {
              manualSlotModels = msg.caps.manual_slot_models;
            }
            if (msg.caps.slot_models && typeof msg.caps.slot_models === "object") {
              slotModelOverrides = { ...msg.caps.slot_models };
            }
            const rawModel = String(
              agentMode === "orchestrator" && msg.caps.orchestrator_model
                ? msg.caps.orchestrator_model + (msg.caps.orchestrator_effort ? " (" + msg.caps.orchestrator_effort + ")" : "")
                : (msg.caps.selected_model || msg.caps.active_model || "")
            );
            const resolvedSel = canonicalCatalogName(rawModel);
            if (resolvedSel) {
              selectedModel = /\\(Search\\)/i.test(rawModel) && !/\\(Search\\)/i.test(resolvedSel)
                ? resolvedSel + " (Search)"
                : resolvedSel;
            }
            const parsedFromRaw = normalizeEffortLabelJs((rawModel.match(/\\(([^)]+)\\)\\s*$/) || [])[1] || "");
            if (parsedFromRaw && getModelEfforts(selectedModel).some((x) => x.toLowerCase() === parsedFromRaw.toLowerCase())) {
              selectedEffort = parsedFromRaw;
              rememberEffortForModel(selectedModel, parsedFromRaw);
            } else {
              const restored = resolveStickyEffortForModel(selectedModel);
              if (restored) selectedEffort = restored;
            }
            if (typeof msg.caps.smart_quota_routing === "boolean") {
              syncSmartQuotaUi(msg.caps.smart_quota_routing);
            }
            if (typeof msg.caps.smart_effort_routing === "boolean") {
              smartEffortEnabled = msg.caps.smart_effort_routing;
            }
            if (typeof msg.caps.quota_auto_reset_tracker === "boolean") {
              quotaAutoResetEnabled = msg.caps.quota_auto_reset_tracker;
            }
            if (typeof msg.caps.auto_verify_edits === "boolean") {
              autoVerifyEnabled = msg.caps.auto_verify_edits;
            }
            if (typeof msg.caps.zero_dom_mode === "boolean") {
              zeroDomEnabled = msg.caps.zero_dom_mode;
            }
            if (typeof msg.caps.stateless_turn_mode === "boolean") {
              statelessTurnEnabled = msg.caps.stateless_turn_mode;
            }
            if (typeof msg.caps.load_balancing_mode === "string" && msg.caps.load_balancing_mode.trim()) {
              const rawRm = msg.caps.load_balancing_mode.trim().toLowerCase();
              routingMode = rawRm === "priority_first" ? "drain_one_by_one" : rawRm;
            }
            if (typeof msg.caps.max_concurrent_tasks === "number") {
              maxConcurrentTasks = msg.caps.max_concurrent_tasks;
            }
            if (msg.caps.context_compact_thresholds) {
              compactThresholds = {
                gemini: Number(msg.caps.context_compact_thresholds.gemini) || 512000,
                deepseek: Number(msg.caps.context_compact_thresholds.deepseek) || 256000,
                claude: Number(msg.caps.context_compact_thresholds.claude) || 128000,
              };
            }
            if (typeof msg.caps.safe_cmd_gate === "boolean") {
              safeCmdGateEnabled = msg.caps.safe_cmd_gate;
            }
            if (bgPill) {
              const runningBg = (msg.caps.bg_processes || []).filter((p) => p && p.running);
              if (runningBg.length > 0) {
                bgPill.textContent = "⚙ " + runningBg.length + " bg ×";
                bgPill.classList.add("show");
              } else {
                bgPill.classList.remove("show");
              }
            }
          }
          syncControlLabels();
          syncOrchSummaryBadges();
          if (msg.caps.app_version) {
            verTag.textContent = "v" + msg.caps.app_version + "${winBadge}";
            menuVerNote.textContent = "OrbitAgents v" + msg.caps.app_version;
          }
          renderModelQuota(msg.caps);
        }
      } else {
        lastCaps = null;
        dotEl.classList.remove("on");
        if (lastStatusRenderSig !== "offline") {
          lastStatusRenderSig = "offline";
          renderModelQuota(null);
        }
      }
      if (Array.isArray(msg.customCommands)) {
        customSlashCommands = msg.customCommands;
      }
      if (cfgAgentsMdPill && cfgOpenAgentsMdBtn) {
        const activeAgents = Boolean(msg.hasAgentsMd);
        cfgAgentsMdPill.textContent = activeAgents ? "Active ✓" : "Not set";
        cfgAgentsMdPill.classList.toggle("safe", !activeAgents);
        cfgOpenAgentsMdBtn.textContent = activeAgents ? "Edit…" : "Create…";
      }
    } else if (msg.type === "skillsCatalog") {
      if (Array.isArray(msg.customCommands)) {
        customSlashCommands = msg.customCommands;
      }
      renderSkillsCatalogUi(msg.catalog, msg.toast || "");
    } else if (msg.type === "skillsActionToast") {
      if (cfgSkillsToast && msg.text) {
        cfgSkillsToast.textContent = msg.text;
        cfgSkillsToast.style.display = "block";
      }
    } else if (msg.type === "playCompletionChime") {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          const ac = new AudioCtx();
          const now = ac.currentTime;
          [[880, 0], [1174.66, 0.085]].forEach(([freq, offset]) => {
            const osc = ac.createOscillator();
            const gain = ac.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(freq, now + offset);
            gain.gain.setValueAtTime(0.0001, now + offset);
            gain.gain.exponentialRampToValueAtTime(0.055, now + offset + 0.015);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.19);
            osc.connect(gain);
            gain.connect(ac.destination);
            osc.start(now + offset);
            osc.stop(now + offset + 0.21);
          });
          setTimeout(() => { try { ac.close(); } catch {} }, 400);
        }
      } catch {}
    } else if (msg.type === "prefillPrompt") {
      promptEl.value = msg.text || "";
      promptEl.focus();
    } else if (msg.type === "historyList") {
      const allItems = msg.items || [];
      let histFilter = "all";
      let histQuery = "";
      historyDrawer.innerHTML =
        '<div class="hist-hdr"><span>History</span><div style="display:flex;gap:4px;align-items:center;"><button class="hist-clear" id="histFiltAll" style="font-weight:600;">All</button><button class="hist-clear" id="histFiltPin">Pinned</button><button class="hist-clear" id="histFiltArch">Archived</button><button class="hist-clear" id="histClearBtn">Clear</button></div></div>' +
        '<div style="padding:4px 8px 6px;"><input id="histSearch" type="text" placeholder="Search conversations..." style="width:100%;padding:4px 7px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font-size:11.5px;outline:none;" /></div>' +
        '<div id="histRows"></div>';
      const clr = document.getElementById("histClearBtn");
      if (clr) clr.onclick = () => { historyDrawer.classList.remove("show"); historyBtn.classList.remove("active"); vscode.postMessage({ type: "clearHistory" }); };
      const rowsEl = document.getElementById("histRows");
      const searchEl = document.getElementById("histSearch");
      const fAll = document.getElementById("histFiltAll");
      const fPin = document.getElementById("histFiltPin");
      const fArch = document.getElementById("histFiltArch");
      const renderHistRows = () => {
        if (!rowsEl) return;
        rowsEl.innerHTML = "";
        const q = histQuery.trim().toLowerCase();
        const filtered = allItems.filter((it) => {
          if (histFilter === "pinned" && !it.pinned) return false;
          if (histFilter === "archived" && !it.archived) return false;
          if (histFilter === "all" && it.archived) return false;
          if (q) {
            const hay = ((it.title || "") + " " + (it.preview || "") + " " + (it.searchBlob || "")).toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        if (filtered.length === 0) {
          rowsEl.innerHTML = '<div class="hist-meta" style="padding:8px 8px;">No matching conversations.</div>';
          return;
        }
        filtered.forEach((it) => {
          const row = document.createElement("div");
          row.className = "hist-item";
          const main = document.createElement("div");
          main.style.cssText = "display:flex;flex-direction:column;min-width:0;flex:1;gap:2px;";
          const top = document.createElement("div");
          top.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
          const tSpan = document.createElement("span");
          tSpan.className = "hist-title";
          tSpan.textContent = (it.pinned ? "📌 " : "") + (it.title || "Untitled Chat");
          const timeSpan = document.createElement("span");
          timeSpan.className = "hist-meta";
          timeSpan.textContent = formatRelTime(it.updatedAt);
          top.appendChild(tSpan);
          top.appendChild(timeSpan);
          main.appendChild(top);
          if (it.preview) {
            const pSpan = document.createElement("span");
            pSpan.className = "hist-meta";
            pSpan.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:0.78;";
            pSpan.textContent = it.preview;
            main.appendChild(pSpan);
          }
          const actions = document.createElement("div");
          actions.style.cssText = "display:flex;gap:2px;align-items:center;flex-shrink:0;";
          const pinBtn = document.createElement("button");
          pinBtn.type = "button";
          pinBtn.className = "hist-clear";
          pinBtn.textContent = it.pinned ? "★" : "☆";
          pinBtn.title = it.pinned ? "Unpin" : "Pin";
          pinBtn.style.cssText = "padding:0 4px;font-size:12px;opacity:0.75;";
          pinBtn.onclick = (ev) => {
            ev.stopPropagation();
            vscode.postMessage({ type: "togglePinHistoryItem", sessionKey: it.sessionKey });
          };
          const renBtn = document.createElement("button");
          renBtn.type = "button";
          renBtn.className = "hist-clear";
          renBtn.textContent = "✎";
          renBtn.title = "Rename";
          renBtn.style.cssText = "padding:0 4px;font-size:11px;opacity:0.7;";
          renBtn.onclick = (ev) => {
            ev.stopPropagation();
            const next = prompt("Rename conversation:", it.title || "");
            if (next && next.trim()) {
              vscode.postMessage({ type: "renameHistoryItem", sessionKey: it.sessionKey, title: next.trim() });
            }
          };
          const archBtn = document.createElement("button");
          archBtn.type = "button";
          archBtn.className = "hist-clear";
          archBtn.textContent = it.archived ? "↩" : "⌸";
          archBtn.title = it.archived ? "Unarchive" : "Archive";
          archBtn.style.cssText = "padding:0 4px;font-size:11px;opacity:0.65;";
          archBtn.onclick = (ev) => {
            ev.stopPropagation();
            vscode.postMessage({ type: "toggleArchiveHistoryItem", sessionKey: it.sessionKey });
          };
          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "hist-clear";
          delBtn.textContent = "×";
          delBtn.title = "Delete conversation";
          delBtn.style.cssText = "padding:0 4px;font-size:13px;opacity:0.6;";
          delBtn.onclick = (ev) => {
            ev.stopPropagation();
            vscode.postMessage({ type: "deleteHistoryItem", sessionKey: it.sessionKey });
          };
          actions.appendChild(pinBtn);
          actions.appendChild(renBtn);
          actions.appendChild(archBtn);
          actions.appendChild(delBtn);
          row.appendChild(main);
          row.appendChild(actions);
          row.onclick = () => {
            historyDrawer.classList.remove("show");
            historyBtn.classList.remove("active");
            vscode.postMessage({ type: "openHistory", sessionKey: it.sessionKey });
          };
          rowsEl.appendChild(row);
        });
      };
      if (searchEl) searchEl.oninput = () => { histQuery = searchEl.value || ""; renderHistRows(); };
      if (fAll) fAll.onclick = () => { histFilter = "all"; renderHistRows(); };
      if (fPin) fPin.onclick = () => { histFilter = "pinned"; renderHistRows(); };
      if (fArch) fArch.onclick = () => { histFilter = "archived"; renderHistRows(); };
      renderHistRows();
    } else if (false) {
      if (false) {
        [].forEach(() => {
          const row = document.createElement("div");
          row.onclick = () => {
            historyDrawer.classList.remove("show");
            historyBtn.classList.remove("active");
            vscode.postMessage({ type: "openHistory", sessionKey: it.sessionKey });
          };
          historyDrawer.appendChild(row);
        });
      }
    } else if (msg.type === "uiPrefs") {
      if (msg.prefs) {
        if (!uiAgentModeInitialized && Date.now() >= modelSyncLockUntil) {
          uiAgentModeInitialized = true;
          if (msg.prefs.agentMode === "single" || msg.prefs.agentMode === "orchestrator") {
            agentMode = msg.prefs.agentMode;
          }
          if (agentMode === "single" && typeof msg.prefs.selectedModel === "string" && msg.prefs.selectedModel.trim()) {
            selectedModel = msg.prefs.selectedModel.trim();
          }
        }
        if (msg.prefs.effortByModel && typeof msg.prefs.effortByModel === "object") {
          const cleanMap = {};
          Object.entries({ ...effortByModel, ...msg.prefs.effortByModel }).forEach(([k, v]) => {
            const kl = String(k || "").toLowerCase();
            if (!kl || kl.includes("deepseek") || kl.includes("haiku") || kl === "gemini:auto" || kl === "gemini:ultra") return;
            cleanMap[k] = v;
          });
          effortByModel = cleanMap;
          const sticky = resolveStickyEffortForModel(selectedModel);
          if (sticky && agentMode !== "orchestrator") {
            selectedEffort = sticky;
          }
        }
        syncControlLabels();
      }
      applyUiPrefs(msg.prefs || {});
    } else if (msg.type === "singleFileReverted") {
      if (msg.ok && msg.path) {
        sessionDiffsMap.delete(msg.path);
        renderReviewChangesBar();
      }
    } else if (msg.type === "allFilesReverted") {
      if (msg.ok) {
        sessionDiffsMap.clear();
        renderReviewChangesBar();
      }
    } else if (msg.type === "hydrateConversation") {
      convTitleEl.textContent = msg.title || "";
      messagesEl.innerHTML = "";
      sessionDiffsMap.clear();
      (msg.messages || []).forEach((m) => {
        if (m.kind === "user") renderUserMessage(m);
        else if (m.kind === "assistant") {
          renderAssistantTurn(m);
          if (Array.isArray(m.fileDiffs)) {
            ingestTurnDiffs(m.fileDiffs.filter((d) => d && !d.reviewResolved));
          }
        }
      });
      renderReviewChangesBar();
      if (typeof msg.prefillPrompt === "string") {
        promptEl.value = msg.prefillPrompt;
        promptEl.focus();
        updateActionBtnState();
      }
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
      files.forEach((item) => {
        const label = typeof item === "string" ? item : String(item && item.label ? item.label : "");
        const thumbUrl = typeof item === "object" && item && item.thumbDataUrl ? item.thumbDataUrl : null;
        if (!label) return;
        if (thumbUrl) {
          const card = document.createElement("div");
          card.className = "att-thumb-card";
          card.title = label + " (Click to preview)";
          const img = document.createElement("img");
          img.src = thumbUrl;
          img.alt = label;
          img.onclick = () => openImageLightbox(thumbUrl, label);
          const rm = document.createElement("button");
          rm.className = "att-thumb-rm";
          rm.textContent = "×";
          rm.title = "Remove";
          rm.onclick = (e) => {
            e.stopPropagation();
            vscode.postMessage({ type: "removeFile", path: label });
          };
          card.appendChild(img);
          card.appendChild(rm);
          attachedRow.appendChild(card);
        } else {
          const chip = document.createElement("span");
          chip.className = "att-chip";
          const lbl = document.createElement("span");
          lbl.textContent = "@" + label;
          const rm = document.createElement("button");
          rm.textContent = "×";
          rm.onclick = () => vscode.postMessage({ type: "removeFile", path: label });
          chip.appendChild(lbl);
          chip.appendChild(rm);
          attachedRow.appendChild(chip);
        }
      });
    } else if (msg.type === "sidebarThreads") {
      renderTaskTabs(msg);
    } else if (msg.type === "applyThreadSettings" && msg.settings) {
      const st = msg.settings;
      if (st.agentMode === "single" || st.agentMode === "orchestrator") agentMode = st.agentMode;
      if (st.selectedModel) selectedModel = st.selectedModel;
      if (st.selectedEffort) selectedEffort = st.selectedEffort;
      if (typeof st.verifyCmd === "string" && verifyEl) verifyEl.value = st.verifyCmd;
      if (st.safetyMode === "safe" || st.safetyMode === "turbo") {
        safetyMode = st.safetyMode;
        syncSafetyUi();
      }
      syncControlLabels();
    } else if (msg.type === "setTitle") {
      convTitleEl.textContent = msg.title || "";
    } else if (msg.type === "resetChat") {
      promptQueue = [];
      renderQueueTray();
      sessionDiffsMap.clear();
      renderReviewChangesBar();
      convTitleEl.textContent = "";
      messagesEl.innerHTML =
        '<div id="welcome" class="welcome">' +
          '<div class="welcome-logo"><svg width="20" height="20" viewBox="0 0 24 24"><path fill="url(#gemGrad)" d="M12 2c.7 5.2 4.8 9.3 10 10-5.2.7-9.3 4.8-10 10-.7-5.2-4.8-9.3-10-10 5.2-.7 9.3-4.8 10-10z"/></svg></div>' +
          '<div class="welcome-title">OrbitAgents</div>' +
          '<div class="welcome-note">Auto-loads <code>AGENTS.md</code> · <code>.agent/skills</code> · External MCP · Type <code>@</code> or <code>/</code></div>' +
        "</div>";
      setBusy(false);
      syncContextUi(0);
    } else if (msg.type === "userMessage") {
      renderUserMessage(msg);
      scrollBottom();
    } else if (msg.type === "workspaceFiles") {
      wsFilesCache = Array.isArray(msg.files) ? msg.files : [];
      if (cmdTriggerKind === "@") refreshCmdSuggestions();
    } else if (msg.type === "busyStart") {
      setBusy(true);
      ensureLiveAccordion(msg.label || "Working…", msg.taskTitle || "", msg.modelLabel || "");
      setLiveAccordionStatus(msg.label || "Working…");
    } else if (msg.type === "busyProgress") {
      if (msg.stage === "plan_update") {
        renderLivePlan(msg.detail || "[]");
      } else if (msg.stage === "artifact_created") {
        renderArtifactCard(msg.detail || "{}");
      } else if (msg.stage === "stream_delta") {
        renderLiveStream(msg.detail || "{}");
      } else if (msg.stage === "loading_status") {
        setLiveAccordionStatus(msg.detail || "Loading Gemini…");
      } else if (msg.stage === "tool_activity") {
        addLiveToolActivity(msg.detail || "{}");
      } else if (msg.stage === "tool_turn_done") {
        markLiveTurnDone(msg.detail || "{}");
      } else if (msg.stage === "subworker_live") {
        updateSubworkerLiveStatus(msg.detail || "{}");
      } else {
        const stepText = String(msg.detail || "Working...");
        if (
          msg.stage === "failover" ||
          msg.stage === "retrying" ||
          /auto-failover|routing to another profile|retrying/i.test(stepText)
        ) {
          resetLiveStreamBubble();
          updateLiveThoughtStrip("", "");
        }
        addLiveStep(stepText, msg.stage || "step");
      }
    } else if (msg.type === "assistantError") {
      hideWelcome();
      setBusy(false);
      const box = document.createElement("div");
      box.className = "error-box";
      box.textContent = msg.error;
      messagesEl.appendChild(box);
      scrollBottom();
      if (msg.error !== "Stopped by user.") {
        pumpPromptQueue();
      }
    } else if (msg.type === "assistantResult") {
      const hasSuccess = Array.isArray(msg.completed) && msg.completed.length > 0 && (!Array.isArray(msg.failed) || msg.failed.length === 0);
      clearLiveTimeline(hasSuccess);
      setBusy(false);
      renderAssistantTurn(msg);
      if (Array.isArray(msg.fileDiffs) && msg.fileDiffs.length > 0) {
        ingestTurnDiffs(msg.fileDiffs);
      }
      if (msg.sessionContext && typeof msg.sessionContext.context_percent === "number") {
        syncContextUi(msg.sessionContext.context_percent);
        if (msg.sessionContext.auto_compacted) {
          const note = document.createElement("div");
          note.className = "worked-details open";
          note.textContent = "⚡ Context auto-compacted — fresh Chrome session ready for next turn.";
          messagesEl.appendChild(note);
        }
      }
      scrollBottom();
      pumpPromptQueue();
    } else if (msg.type === "contextCompacted") {
      const pct = msg.stats && typeof msg.stats.context_percent === "number" ? msg.stats.context_percent : 0;
      syncContextUi(pct);
      const note = document.createElement("div");
      note.className = "worked-details open";
      note.textContent = "⚡ Context compacted (" + Math.round(pct) + "%) — Chrome tab recycled with summary preserved.";
      messagesEl.appendChild(note);
      scrollBottom();
    } else if (msg.type === "stagedActionResult") {
      const box = document.createElement("div");
      box.className = msg.ok ? "worked-details open" : "error-box";
      box.textContent = msg.ok ? (msg.action === "applied" ? "✓ " : "✕ ") + msg.summary : "Error: " + msg.error;
      messagesEl.appendChild(box);
      scrollBottom();
    } else if (msg.type === "gitCommitResult") {
      if (msg.ok) {
        sessionDiffsMap.clear();
        renderReviewChangesBar();
      }
      const box = document.createElement("div");
      box.className = msg.ok ? "worked-details open" : "error-box";
      box.textContent = msg.ok ? "✓ Committed: " + msg.message : "Commit failed: " + msg.error;
      messagesEl.appendChild(box);
      scrollBottom();
    } else if (msg.type === "rollbackResult") {
      const box = document.createElement("div");
      box.className = msg.ok ? "worked-details open" : "error-box";
      box.textContent = msg.ok
        ? "↩ Rolled back (" + (msg.restored || []).join(", ") + ")"
        : "Rollback failed: " + msg.error;
      messagesEl.appendChild(box);
      scrollBottom();
    }
  });
</script>
</body>
</html>`;
}

function writeWorkspaceDiagnosticsSnapshot() {
  try {
    const ws = getWorkspaceRoot();
    if (!ws || !fs.existsSync(ws)) return;
    const diags = [];
    for (const [uri, list] of vscode.languages.getDiagnostics()) {
      if (!uri || uri.scheme !== "file") continue;
      const rel = path.relative(ws, uri.fsPath).replace(/\\/g, "/");
      if (rel.startsWith("..")) continue;
      for (const d of list) {
        if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
        diags.push({
          file: rel,
          line: d.range.start.line + 1,
          col: d.range.start.character + 1,
          severity: d.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning",
          source: d.source || "",
          message: d.message,
        });
        if (diags.length >= 60) break;
      }
      if (diags.length >= 60) break;
    }
    const awDir = path.join(ws, "agent-workspace");
    fs.mkdirSync(awDir, { recursive: true });
    fs.writeFileSync(path.join(awDir, "ide_diagnostics.json"), JSON.stringify(diags, null, 2), "utf8");
  } catch {}
}

function writeWorkspaceOpenEditorsSnapshot() {
  try {
    const ws = getWorkspaceRoot();
    if (!ws || !fs.existsSync(ws)) return;
    const activeEd = vscode.window.activeTextEditor;
    let activeFile = "";
    let cursorLine = 0;
    let cursorCol = 0;
    let selectionText = "";
    if (activeEd && activeEd.document && activeEd.document.uri && activeEd.document.uri.scheme === "file") {
      const rel = path.relative(ws, activeEd.document.uri.fsPath).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..")) {
        activeFile = rel;
        cursorLine = activeEd.selection.active.line + 1;
        cursorCol = activeEd.selection.active.character + 1;
        if (!activeEd.selection.isEmpty) {
          selectionText = activeEd.document.getText(activeEd.selection).slice(0, 600);
        }
      }
    }
    const seen = new Set();
    const openTabs = [];
    for (const grp of vscode.window.tabGroups?.all || []) {
      for (const tab of grp.tabs || []) {
        const uri = tab.input && tab.input.uri;
        if (!uri || uri.scheme !== "file") continue;
        const rel = path.relative(ws, uri.fsPath).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..") || seen.has(rel)) continue;
        seen.add(rel);
        openTabs.push({
          path: rel,
          isActive: !!tab.isActive && rel === activeFile,
          isDirty: !!tab.isDirty,
        });
        if (openTabs.length >= 40) break;
      }
      if (openTabs.length >= 40) break;
    }
    const awDir = path.join(ws, "agent-workspace");
    fs.mkdirSync(awDir, { recursive: true });
    fs.writeFileSync(
      path.join(awDir, "ide_open_editors.json"),
      JSON.stringify({ activeFile, cursorLine, cursorCol, selectionText, openTabs }, null, 2),
      "utf8"
    );
  } catch {}
}

function discoverCustomSlashCommands(wsRoot) {
  const out = [];
  const seen = new Set();
  for (const relDir of [".agent/workflows", ".orbit/commands", ".agents/workflows"]) {
    const absDir = path.join(wsRoot, relDir);
    if (!fs.existsSync(absDir)) continue;
    let files = [];
    try { files = fs.readdirSync(absDir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".md")) continue;
      const slug = f.slice(0, -3).trim().toLowerCase();
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      let desc = `Workflow (${relDir}/${f})`;
      try {
        const head = fs.readFileSync(path.join(absDir, f), "utf8").slice(0, 400);
        const dm = head.match(/description:\s*(.+)/i) || head.match(/^#\s+(.+)/m);
        if (dm && dm[1]) desc = dm[1].trim().replace(/^["']|["']$/g, "").slice(0, 72);
      } catch {}
      out.push({
        key: "/" + slug,
        label: "/" + slug,
        desc,
        template: `Follow workflow in ${relDir}/${f}: `,
      });
      if (out.length >= 16) return out;
    }
  }
  // Discover OrbitAgents skills (Workspace + OrbitAgents Skills Folder + Global ~/.gemini/config/skills)
  const skillRoots = [
    ...([".agents/skills", ".agent/skills", ".orbit/skills"].map((rel) => ({
      dir: path.join(wsRoot, rel),
      label: rel,
      skipOrch: false,
    }))),
    {
      dir: getOrbitSkillsDir(),
      label: "folder",
      skipOrch: true,
    },
  ];
  const homeDir = process.env.USERPROFILE || process.env.HOME || "";
  if (homeDir) {
    skillRoots.push({
      dir: path.join(homeDir, ".gemini", "config", "skills"),
      label: "global",
      skipOrch: true,
    });
  }
  for (const sr of skillRoots) {
    if (!sr.dir || !fs.existsSync(sr.dir)) continue;
    let dirs = [];
    try { dirs = fs.readdirSync(sr.dir).sort(); } catch { continue; }
    for (const d of dirs) {
      if (d.startsWith(".")) continue;
      const full = path.join(sr.dir, d);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      let skillFile = "";
      let slug = d;
      if (st.isDirectory()) {
        const sf = path.join(full, "SKILL.md");
        if (!fs.existsSync(sf)) continue;
        skillFile = sf;
      } else if (st.isFile()) {
        const low = d.toLowerCase();
        if (!low.endsWith(".md") || low === "readme.md") continue;
        skillFile = full;
        slug = d.slice(0, -3);
      } else {
        continue;
      }
      if (sr.skipOrch && slug.toLowerCase() === "orbitagents-orchestrator") continue;
      let sName = slug;
      let sDesc = `Skill (${sr.label})`;
      try {
        const head = fs.readFileSync(skillFile, "utf8").slice(0, 600);
        const nm = head.match(/^name:\s*(.+)$/m);
        if (nm && nm[1]) sName = nm[1].trim().replace(/^["']|["']$/g, "");
        const dm = head.match(/^description:\s*(?![>|])(.+)$/m) || head.match(/^#\s+(.+)$/m);
        if (dm && dm[1]) sDesc = dm[1].trim().replace(/^["']|["']$/g, "").slice(0, 72);
      } catch {}
      if (sr.skipOrch && sName.toLowerCase() === "orbitagents-orchestrator") continue;
      const key = `/skill:${sName.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        label: key,
        desc: sDesc,
        template: `Use <read_skill name="${sName}" /> and apply its instructions to this task: `,
      });
      if (out.length >= 64) return out;
    }
  }
  const BUILTIN_ORBIT_SKILLS = [
    ["skill-creator", "Author reusable SKILL.md via <create_skill>"],
    ["systematic-debugger", "Evidence-led root-cause debugging loop"],
    ["code-reviewer", "High-signal diff & bug/security review"],
    ["refactor-architect", "Safe multi-file refactoring & invariants"],
    ["ui-craftsman", "Modern UI/UX polish, CSS/SVG & zero jank"],
    ["windows-ops", "Windows terminal, process/port/window & OCR ops"],
    ["security-auditor", "Path, shell, secret & privilege audit"],
  ];
  for (const [bName, bDesc] of BUILTIN_ORBIT_SKILLS) {
    const key = `/skill:${bName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      label: key,
      desc: `${bDesc} (built-in)`,
      template: `Use <read_skill name="${bName}" /> and apply its instructions to this task: `,
    });
  }
  return out;
}

async function processPendingLspBridgeRequests() {
  const ws = getWorkspaceRoot();
  if (!ws) return;
  const bridgeDir = path.join(ws, "agent-workspace", "lsp_bridge");
  if (!fs.existsSync(bridgeDir)) return;
  let files = [];
  try {
    files = fs.readdirSync(bridgeDir).filter((f) => f.startsWith("req_") && f.endsWith(".json"));
  } catch {
    return;
  }
  for (const fname of files.slice(0, 6)) {
    const reqPath = path.join(bridgeDir, fname);
    const resPath = path.join(bridgeDir, fname.replace(/^req_/, "res_"));
    if (fs.existsSync(resPath)) continue;
    let req = null;
    try {
      req = JSON.parse(fs.readFileSync(reqPath, "utf8"));
    } catch {
      continue;
    }
    if (!req || !req.path) continue;
    try {
      const abs = path.isAbsolute(req.path) ? req.path : path.join(ws, req.path);
      const uri = vscode.Uri.file(abs);
      const pos = new vscode.Position(Math.max(0, Number(req.line || 1) - 1), Math.max(0, Number(req.col || 1) - 1));
      const cmd =
        req.kind === "references"
          ? "vscode.executeReferenceProvider"
          : "vscode.executeDefinitionProvider";
      const rawLocs = (await vscode.commands.executeCommand(cmd, uri, pos)) || [];
      const arr = Array.isArray(rawLocs) ? rawLocs : [rawLocs];
      const locations = [];
      for (const loc of arr.slice(0, 40)) {
        const targetUri = loc && (loc.uri || loc.targetUri);
        const range = loc && (loc.range || loc.targetSelectionRange || loc.targetRange);
        if (!targetUri || !range) continue;
        const rel = path.relative(ws, targetUri.fsPath).replace(/\\/g, "/");
        let preview = "";
        try {
          const doc = await vscode.workspace.openTextDocument(targetUri);
          preview = doc.lineAt(range.start.line).text.trim().slice(0, 140);
        } catch {}
        locations.push({
          path: rel,
          line: range.start.line + 1,
          col: range.start.character + 1,
          preview,
        });
      }
      fs.writeFileSync(resPath, JSON.stringify({ id: req.id, locations }), "utf8");
    } catch (err) {
      try {
        fs.writeFileSync(resPath, JSON.stringify({ id: req.id, error: err.message || String(err) }), "utf8");
      } catch {}
    }
  }
}

function activate(context) {
  const manager = new OrbitChatManager(context);
  activeManagerRef = manager;
  context.subscriptions.push({ dispose: () => manager.dispose() });

  // F2 + X1: Live VS Code Problems Panel sync (debounced 650ms) so Auto-Verify & <get_diagnostics /> always see fresh LSP errors!
  let diagTimer = null;
  const scheduleDiagSync = () => {
    if (diagTimer) clearTimeout(diagTimer);
    diagTimer = setTimeout(() => {
      diagTimer = null;
      writeWorkspaceDiagnosticsSnapshot();
    }, 650);
  };
  scheduleDiagSync();
  context.subscriptions.push(vscode.languages.onDidChangeDiagnostics(scheduleDiagSync));

  // X3: Event-driven FileSystemWatcher for <lsp_definition> & <lsp_references> + gentle 1.2s backup (zero idle 90ms polling!)
  let lspBusy = false;
  const triggerLspBridge = () => {
    if (lspBusy) return;
    lspBusy = true;
    void processPendingLspBridgeRequests().finally(() => {
      lspBusy = false;
    });
  };
  const lspWatcher = vscode.workspace.createFileSystemWatcher("**/agent-workspace/lsp_bridge/*.req.json");
  lspWatcher.onDidCreate(triggerLspBridge);
  lspWatcher.onDidChange(triggerLspBridge);
  const lspPoller = setInterval(triggerLspBridge, 1200);
  context.subscriptions.push(lspWatcher, {
    dispose: () => {
      clearInterval(lspPoller);
      if (diagTimer) clearTimeout(diagTimer);
    },
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      "orbitagents.chatView",
      {
        resolveWebviewView(webviewView) {
          manager.attachSidebar(webviewView);
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("orbitagents.openRightPanel", () => manager.openRightPanel()),
    vscode.commands.registerCommand("orbitagents.newChatWindow", () => manager.spawnChatWindow()),
    vscode.commands.registerCommand("orbitagents.newChat", () => manager.resetActiveChat()),
    vscode.commands.registerCommand("orbitagents.askSelection", () => manager.askAboutSelection()),
    vscode.commands.registerCommand("orbitagents.fixProblems", () => manager.fixWorkspaceProblems())
  );

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = "$(sparkle) OrbitAgents";
  statusItem.tooltip = "Open OrbitAgents Chat (Ctrl+Alt+O)";
  statusItem.command = "orbitagents.openRightPanel";
  statusItem.show();
  context.subscriptions.push(statusItem);
  void manager.ensureDockedInCopilotChatBar(false);
  return { getManager: () => manager };
}

function deactivate() {
  const keys = activeManagerRef ? activeManagerRef.allSessionKeys() : [];
  if (activeManagerRef) {
    activeManagerRef.dispose();
    activeManagerRef = null;
  }
  // X7: Clean up any running background processes started during this VS Code session
  void callOrbitPipe("set_runtime_config", { stop_bg_process: "all" }, 1500).catch(() => {});
  shutdownOrbitIfUnusedByAntigravity(keys);
}

module.exports = { activate, deactivate };
