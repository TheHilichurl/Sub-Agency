pub mod doc_extract;

use crate::blindbox::BlindboxPackager;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PatchHunk {
    pub search: String,
    pub replace: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CrudOp {
    Write {
        path: String,
        op: String,
        content: String,
    },
    Patch {
        path: String,
        hunks: Vec<PatchHunk>,
    },
    ReplaceLines {
        path: String,
        start_line: usize,
        end_line: usize,
        anchor_start: Option<String>,
        content: String,
    },
    /// v1.3.0 Mass-Substitution CRUD op: replaces every occurrence of each (from, to) pair in 1 tiny tag
    BatchReplace {
        path: String,
        subs: Vec<(String, String)>,
    },
    Delete {
        path: String,
    },
    Rename {
        from: String,
        to: String,
    },
    /// v2.0.0 External-Edit Conflict Guard: aborts atomic batch if file mtime changed outside IDE
    AssertMtime {
        path: String,
        expected_mtime_ms: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkerContextRequest {
    ReadFile {
        path: String,
        start_line: Option<usize>,
        end_line: Option<usize>,
        ranges: Option<String>,
        byte_offset: Option<u64>,
        max_bytes: Option<usize>,
        tail_lines: Option<usize>,
        symbol: Option<String>,
        visual: bool,
    },
    ListDir {
        path: String,
    },
    GrepSearch {
        query: String,
        path: Option<String>,
        case_sensitive: bool,
        context_lines: Option<usize>,
    },
    RunCmd {
        cmd: String,
        cwd: Option<String>,
        timeout_sec: Option<u64>,
        shell: Option<String>,
    },
    FindFiles {
        glob: String,
    },
    FileOutline {
        path: String,
    },
    FileInfo {
        path: String,
    },
    Mkdir {
        path: String,
    },
    CopyFile {
        from: String,
        to: String,
    },
    GitStatus,
    GitDiff {
        path: Option<String>,
    },
    GitLog {
        count: usize,
        path: Option<String>,
    },
    GitBlame {
        path: String,
        start_line: Option<usize>,
        end_line: Option<usize>,
    },
    WebFetch {
        url: String,
    },
    WebSearch {
        query: String,
    },
    HttpRequest {
        method: String,
        url: String,
        headers: Option<String>,
        body: Option<String>,
    },
    McpList {
        server: Option<String>,
    },
    McpCall {
        server: String,
        tool: String,
        args_json: String,
    },
    McpReadResource {
        server: String,
        uri: String,
    },
    BgStart {
        id: String,
        cmd: String,
        cwd: Option<String>,
    },
    BgLogs {
        id: String,
        tail: usize,
    },
    BgStop {
        id: String,
    },
    GetDiagnostics,
    LspDefinition {
        path: String,
        line: usize,
        col: usize,
    },
    LspReferences {
        path: String,
        line: usize,
        col: usize,
    },
    UpdatePlan {
        steps_raw: String,
    },
    AskUser {
        question: String,
        options: Vec<String>,
    },
    SaveMemory {
        note: String,
    },
    RollbackLast,
    WriteArtifact {
        name: String,
        title: String,
        content: String,
        request_approval: bool,
    },
    PoolStatus {
        refresh: bool,
    },
    SpawnWorker {
        name: String,
        role: Option<String>,
        read_files: Vec<String>,
        write_files: Vec<String>,
        verify_cmd: Option<String>,
        model: Option<String>,
        provider: Option<String>,
        effort: Option<String>,
        task: String,
    },
    /// v1.0.7 Windows PC Automation & v2.3.0 Hybrid Image+OCR Desktop Vision tools
    Screenshot {
        window: Option<String>,
        region: Option<(i32, i32, i32, i32)>,
        scale_pct: Option<u8>,
        mode: Option<String>,
        lang: Option<String>,
        format: Option<String>,
        find: Option<String>,
        image: Option<String>,
    },
    DesktopWindows,
    OpenApp {
        target: String,
        args: Option<String>,
    },
    GuiAction {
        action: String,
        x: Option<i32>,
        y: Option<i32>,
        text: Option<String>,
        keys: Option<String>,
        window: Option<String>,
        delta: Option<i32>,
    },
    ClipboardGet,
    ClipboardSet {
        text: String,
    },
    /// v1.1.5 Data-Local Compute tool: structured JSON path/search, CSV stats/filter, and multi-GB streaming log filter
    QueryData {
        path: String,
        mode: String,
        expr: Option<String>,
        query: Option<String>,
        limit: usize,
    },
    /// v1.2.0 Antigravity Client Tools: built-in multi-language syntax verifier, coverage self-audit,
    /// quote-safe scratch script runner, client environment/process discovery, and playbook memory.
    SyntaxCheck {
        path: String,
    },
    AuditFile {
        path: String,
        query: Option<String>,
        expect_zero: bool,
    },
    RunScript {
        lang: String,
        code: String,
        timeout_sec: Option<u64>,
    },
    SystemInfo,
    ProcessList {
        filter: Option<String>,
    },
    ReadPlaybooks {
        category: Option<String>,
    },
    SavePlaybook {
        category: String,
        title: String,
        lesson: String,
    },
    /// v1.4.0 Lazy Tool Discovery: fetches exact XML usage for extended tool groups on demand
    ToolHelp {
        group: String,
    },
    /// v3.5.0 / v3.6.0 Antigravity Progressive-Disclosure Skill Loader & Creator
    ReadSkill {
        name: String,
        ref_file: Option<String>,
    },
    CreateSkill {
        name: String,
        description: String,
        scope: String,
        content: String,
    },
    /// v3.6.0 Interactive Background Process Input/Signal, Pro Windows Process/Port/Window Control & Cross-Conversation Tools
    BgInput {
        id: String,
        text: String,
        enter: bool,
    },
    BgSignal {
        id: String,
        signal: String,
    },
    ProcessInspect {
        pid: u32,
    },
    ProcessKill {
        pid: Option<u32>,
        name: Option<String>,
        force: bool,
        tree: bool,
    },
    PortList {
        port: Option<u16>,
    },
    WindowControl {
        action: String,
        window: Option<String>,
        pid: Option<u32>,
        x: Option<i32>,
        y: Option<i32>,
        w: Option<i32>,
        h: Option<i32>,
    },
    ListConversations {
        query: Option<String>,
        limit: usize,
    },
    ReadConversation {
        id: String,
        max_turns: usize,
    },
    /// v2.0.0 Native Test Runner, Linter/Formatter, Dry-Run Patch Preview, IDE Open Editors,
    /// Workspace Symbol Search, Advanced Git, BG Observability, Windows UI Automation, & MCP Health
    RunTests {
        filter: Option<String>,
        target: Option<String>,
        timeout_sec: Option<u64>,
    },
    LintFormat {
        path: Option<String>,
        fix: bool,
    },
    PatchPreview {
        path: String,
        hunks: Vec<PatchHunk>,
    },
    OpenEditors,
    SymbolSearch {
        query: String,
        path: Option<String>,
        limit: usize,
    },
    GitBranches,
    GitSearchCommits {
        query: String,
        pickaxe: bool,
        count: usize,
    },
    GitCheckoutPaths {
        paths: Vec<String>,
    },
    BgStatus {
        id: Option<String>,
    },
    BgWait {
        id: String,
        port: Option<u16>,
        regex: Option<String>,
        timeout_sec: u64,
    },
    GuiWaitFor {
        window: String,
        timeout_sec: u64,
    },
    UiTree {
        window: Option<String>,
        max_nodes: usize,
    },
    McpHealth {
        server: Option<String>,
    },
    McpReconnect {
        server: Option<String>,
    },
    /// v2.1.0 Unified Debug Adapter Protocol (DAP) multi-language debugger tools
    DebugStart {
        session_id: String,
        adapter: String,
        adapter_cmd: Option<String>,
        program: String,
        args: Vec<String>,
        cwd: Option<String>,
        port: Option<u16>,
        stop_on_entry: bool,
    },
    DebugBreakpoint {
        session_id: String,
        path: String,
        lines: Vec<usize>,
        condition: Option<String>,
    },
    DebugStep {
        session_id: String,
        action: String,
        thread_id: Option<i64>,
    },
    DebugInspect {
        session_id: String,
        scope: String,
        frame_id: Option<i64>,
        thread_id: Option<i64>,
    },
    DebugEval {
        session_id: String,
        expr: String,
        frame_id: Option<i64>,
    },
    DebugStop {
        session_id: String,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CrudApplyReport {
    pub backup_id: String,
    pub dry_run: bool,
    pub created: Vec<String>,
    pub updated: Vec<String>,
    pub patched: Vec<String>,
    pub deleted: Vec<String>,
    pub renamed: Vec<String>,
    pub diff_preview: String,
}

impl CrudApplyReport {
    pub fn summary_badges(&self) -> Vec<String> {
        let mut out = Vec::new();
        for p in &self.created {
            out.push(format!("+ {p}"));
        }
        for p in &self.updated {
            out.push(format!("~ {p}"));
        }
        for p in &self.patched {
            out.push(format!("P {p}"));
        }
        for p in &self.renamed {
            out.push(format!("R {p}"));
        }
        for p in &self.deleted {
            out.push(format!("- {p}"));
        }
        out
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BackupFileEntry {
    pub rel_path: String,
    pub existed: bool,
    pub backup_rel: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BackupManifest {
    pub backup_id: String,
    pub created_paths: Vec<String>,
    pub entries: Vec<BackupFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifyResult {
    pub command: String,
    pub passed: bool,
    pub exit_code: i32,
    pub output_excerpt: String,
    pub duration_ms: u64,
}

fn unescape_xml_entities(raw: &str) -> String {
    if !raw.contains('&') {
        return raw.to_string();
    }
    raw.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// Strips Gemini's server-side Markdown auto-linkifier `[https://foo](https://foo)` -> `https://foo`
/// so URLs inside `<http_request>`, `<web_fetch>`, `<run_cmd>`, and `<bg_start>` stay valid!
pub fn strip_markdown_autolinks(raw: &str) -> String {
    if !raw.contains("](") || !raw.contains("://") {
        return raw.to_string();
    }
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'[' {
            let rest = &raw[i + 1..];
            if rest.starts_with("http://") || rest.starts_with("https://") {
                if let Some(mid) = rest.find("](") {
                    let label = &rest[..mid];
                    let after_mid = &rest[mid + 2..];
                    if let Some(end) = after_mid.find(')') {
                        let target = &after_mid[..end];
                        let clean_label = label.trim_end_matches('/');
                        let clean_target = target.trim_end_matches('/');
                        if clean_label == clean_target || target.starts_with("http://") || target.starts_with("https://") {
                            out.push_str(target);
                            i += 1 + mid + 2 + end + 1;
                            continue;
                        }
                    }
                }
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// v3.9.0 KaTeX Shell Corruption Repair:
/// When Gemini renders PowerShell/shell commands containing two `$` vars (`$env:TEMP ... | ... $LASTEXITCODE`)
/// outside fenced code blocks, KaTeX converts `|` into `\vert{}`/`\vert`/`\mid` and `_` into `\_`.
/// Restores real pipe/shell syntax cleanly without touching legitimate code or regexes.
fn repair_katex_shell_corruption(raw: &str) -> String {
    if !raw.contains("\\vert") && !raw.contains("\\mid") && !raw.contains("\\text{") {
        return raw.to_string();
    }
    let mut s = raw
        .replace("\\vert{}", "|")
        .replace("\\vert ", "| ")
        .replace("\\vert;", "|;")
        .replace("\\vert\n", "|\n")
        .replace("\\vert\r", "|\r")
        .replace("\\mid{}", "|")
        .replace("\\mid ", "| ")
        .replace("\\_", "_")
        .replace("\\{", "{")
        .replace("\\}", "}")
        .replace("\\$", "$")
        .replace("\\%", "%")
        .replace("\\&", "&");
    if s.ends_with("\\vert") {
        s.truncate(s.len() - 5);
        s.push('|');
    }
    s
}

fn sanitize_attr_value(raw: &str) -> String {
    repair_katex_shell_corruption(&strip_markdown_autolinks(&unescape_xml_entities(raw)))
}

/// Quote-aware scan for the closing `>` of an XML opening/self-closing tag.
/// Skips any `>` characters inside `"..."` or `'...'` attribute values (e.g. JS `=>` or shell `>` redirects).
fn find_tag_close_quote_aware(text: &str, tag_start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = tag_start;
    let mut in_quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        match in_quote {
            Some(q) => {
                if b == q {
                    in_quote = None;
                }
            }
            None => {
                if b == b'"' || b == b'\'' {
                    in_quote = Some(b);
                } else if b == b'>' {
                    return Some(i - tag_start);
                }
            }
        }
        i += 1;
    }
    text[tag_start..].find('>')
}

fn parse_attrs(attr_str: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let bytes = attr_str.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'-')
        {
            i += 1;
        }
        if i == key_start {
            i += 1;
            continue;
        }
        let key = attr_str[key_start..i].to_string();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        if quote == b'"' || quote == b'\'' {
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let val = sanitize_attr_value(&attr_str[val_start..i]);
            map.insert(key, val);
            if i < bytes.len() {
                i += 1;
            }
        }
    }
    map
}

fn decode_base64_simple(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for b in input.bytes() {
        if b.is_ascii_whitespace() || b == b'=' {
            continue;
        }
        let val = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            _ => return Err(format!("invalid base64 byte: 0x{b:02x}")),
        };
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

/// v2.0.0 / v4.0.0 Escape-Proof Payload Decoder: unwraps `<![CDATA[...]]>` and optional `encoding="base64"`
/// verbatim so HTML/XML/code payloads containing closing tags or `]]>` never corrupt the bridge parser.
/// For plain (non-CDATA, non-base64) bodies, repairs LLM full-body XML entity escaping (e.g. Gemini emitting
/// `#include &lt;winsock2.h&gt;`, `c &amp; 1u`, `c &gt;&gt; 1` inside `<file_write>`) ONLY when structurally
/// unambiguous (zero raw `<`/`>` in the body or C/C++ `#include &lt;`), so legitimate XSS sanitizers like
/// `replace("<", "&lt;")` and normal HTML containing `&lt;` stay 100% intact.
fn maybe_unescape_xml_code_payload(s: String) -> String {
    if !s.contains('&') {
        return s;
    }
    let has_raw_angles = s.contains('<') || s.contains('>');
    let has_c_escaped_include = s.contains("#include &lt;") || s.contains("#include&lt;");
    let has_escaped_code =
        s.contains("&lt;") || s.contains("&gt;") || s.contains("&amp;&amp;");
    if (!has_raw_angles && has_escaped_code) || has_c_escaped_include {
        unescape_xml_entities(&s)
    } else {
        s
    }
}

fn decode_xml_payload(raw: &str, encoding: Option<&str>) -> Result<String, String> {
    if let Some(enc) = encoding {
        if enc.trim().eq_ignore_ascii_case("base64") {
            let bytes = decode_base64_simple(raw.trim())?;
            return String::from_utf8(bytes)
                .map_err(|_| "base64 payload is not valid UTF-8".to_string());
        }
    }
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("<![CDATA[") {
        if let Some(inner) = rest.strip_suffix("]]>") {
            return Ok(inner.to_string());
        }
    }
    Ok(maybe_unescape_xml_code_payload(strip_single_outer_fence(raw)))
}

/// v3.8.0 Script Body Decoder for `<run_script>` (PowerShell / Python / Node):
/// Unwraps `<![CDATA[...]]>` or `encoding="base64"` verbatim; otherwise strips outer markdown fences
/// AND decodes XML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`) that web LLMs emit inside
/// XML tool tags (e.g. PowerShell `2&gt;&amp;1` or Python `'&lt;svg'`), plus repairs Python dunders.
fn decode_script_body(raw: &str, encoding: Option<&str>, lang: &str) -> String {
    if let Some(enc) = encoding {
        if enc.trim().eq_ignore_ascii_case("base64") {
            if let Ok(decoded) = decode_xml_payload(raw, Some(enc)) {
                return decoded;
            }
        }
    }
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("<![CDATA[") {
        if let Some(inner) = rest.strip_suffix("]]>") {
            return inner.to_string();
        }
    }
    let unfenced = strip_single_outer_fence(raw);
    let decoded = strip_markdown_autolinks(&unescape_xml_entities(&unfenced));
    let l = lang.trim().to_ascii_lowercase();
    if matches!(l.as_str(), "py" | "python" | "python3") {
        repair_python_markdown_dunders("script.py", &decoded)
    } else if matches!(l.as_str(), "ps" | "ps1" | "powershell" | "pwsh" | "sh" | "bash" | "cmd") {
        repair_katex_shell_corruption(&decoded)
    } else {
        decoded
    }
}

/// v3.7.3 Defense-in-depth: restore Python dunder identifiers (`__file__`, `__name__`, `__main__`,
/// `__init__`, etc.) if a web Markdown renderer ever converted them to `**file**` / `**name**`.
fn repair_python_markdown_dunders(path: &str, content: &str) -> String {
    let low = path.to_ascii_lowercase();
    if !(low.ends_with(".py") || low.ends_with(".pyi")) || !content.contains("**") {
        return content.to_string();
    }
    const DUNDERS: &[&str] = &[
        "file", "name", "main", "init", "new", "del", "repr", "str", "bytes", "format",
        "eq", "ne", "lt", "le", "gt", "ge", "hash", "bool", "len", "iter", "next",
        "getitem", "setitem", "delitem", "contains", "call", "enter", "exit",
        "aenter", "aexit", "doc", "dict", "class", "slots", "all", "version",
        "path", "package", "spec", "module", "qualname", "annotations", "future",
        "builtins", "debug",
    ];
    let mut out = content.to_string();
    for d in DUNDERS {
        let bad = format!("**{d}**");
        if out.contains(&bad) {
            let good = format!("__{d}__");
            out = out.replace(&bad, &good);
        }
    }
    out
}

fn strip_single_outer_fence(raw: &str) -> String {
    let mut s = raw;
    if let Some(rest) = s.strip_prefix("\r\n") {
        s = rest;
    } else if let Some(rest) = s.strip_prefix('\n') {
        s = rest;
    }
    if let Some(rest) = s.strip_suffix("\r\n") {
        s = rest;
    } else if let Some(rest) = s.strip_suffix('\n') {
        s = rest;
    }

    let trimmed = s.trim();
    if trimmed.starts_with("```") && trimmed.ends_with("```") {
        if let Some(first_nl) = trimmed.find('\n') {
            let after_open = &trimmed[first_nl + 1..];
            if let Some(last_fence) = after_open.rfind("\n```") {
                if after_open[last_fence + 4..].trim().is_empty() {
                    return after_open[..last_fence].to_string();
                }
            }
        }
    }
    s.to_string()
}

fn strip_edge_single_newline(raw: &str) -> String {
    let mut s = raw;
    if let Some(rest) = s.strip_prefix("\r\n") {
        s = rest;
    } else if let Some(rest) = s.strip_prefix('\n') {
        s = rest;
    }
    let without_trailing_spaces_before_close = s.trim_end_matches([' ', '\t']);
    if let Some(rest) = without_trailing_spaces_before_close.strip_suffix("\r\n") {
        s = rest;
    } else if let Some(rest) = without_trailing_spaces_before_close.strip_suffix('\n') {
        s = rest;
    }
    s.to_string()
}

fn unescape_crud_tags(raw: &str) -> String {
    if raw.contains("&lt;") {
        let mut out = raw.replace("&quot;", "\"");
        for tag in [
            "blindbox_ops",
            "blindbox_request",
            "file_write",
            "file_patch",
            "file_delete",
            "file_rename",
            "search",
            "replace",
            "read_file",
            "list_dir",
            "grep_search",
            "run_cmd",
            "find_files",
            "file_outline",
            "file_info",
            "mkdir",
            "copy_file",
            "git_status",
            "git_diff",
            "git_log",
            "git_blame",
            "web_fetch",
            "web_search",
            "http_request",
            "mcp_list",
            "mcp_call",
            "mcp_read_resource",
            "save_memory",
            "bg_start",
            "bg_logs",
            "bg_stop",
            "get_diagnostics",
            "lsp_definition",
            "lsp_references",
            "update_plan",
            "ask_user",
            "pool_status",
            "spawn_worker",
        ] {
            let open_pat = format!("&lt;{tag}");
            let open_rep = format!("<{tag}");
            out = out.replace(&open_pat, &open_rep);
            let close_pat = format!("&lt;/{tag}&gt;");
            let close_rep = format!("</{tag}>");
            out = out.replace(&close_pat, &close_rep);
        }
        out
    } else {
        raw.to_string()
    }
}

fn parse_patch_hunks(inner: &str) -> Result<Vec<PatchHunk>, String> {
    let mut hunks = Vec::new();
    let mut pos = 0;
    while pos < inner.len() {
        let rest = &inner[pos..];
        let (s_start, s_end) = if let Some(s_rel) = rest.find("<search>") {
            let start = pos + s_rel + "<search>".len();
            let Some(s_end_rel) = inner[start..].find("</search>") else {
                return Err("unclosed <search> inside <file_patch>".into());
            };
            (start, start + s_end_rel)
        } else if let Some(s_end_rel) = rest.find("</search>") {
            // Rescue when model omits opening <search> tag right after <file_patch path="...">
            (pos, pos + s_end_rel)
        } else {
            break;
        };
        let after_search = s_end + "</search>".len();

        let Some(r_rel) = inner[after_search..].find("<replace>") else {
            return Err("missing <replace> after <search> inside <file_patch>".into());
        };
        let r_start = after_search + r_rel + "<replace>".len();
        let Some(r_end_rel) = inner[r_start..].find("</replace>") else {
            return Err("unclosed <replace> inside <file_patch>".into());
        };
        let r_end = r_start + r_end_rel;

        let s_body = decode_xml_payload(&inner[s_start..s_end], None)
            .unwrap_or_else(|_| strip_single_outer_fence(&inner[s_start..s_end]));
        let r_body = decode_xml_payload(&inner[r_start..r_end], None)
            .unwrap_or_else(|_| strip_single_outer_fence(&inner[r_start..r_end]));
        hunks.push(PatchHunk {
            search: strip_edge_single_newline(&s_body),
            replace: strip_edge_single_newline(&r_body),
        });
        pos = r_end + "</replace>".len();
    }
    if hunks.is_empty() {
        return Err("<file_patch> contains no <search>/<replace> hunks".into());
    }
    Ok(hunks)
}

pub fn parse_blindbox_ops(raw_xml: &str) -> Result<Vec<CrudOp>, String> {
    let text = unescape_crud_tags(raw_xml);
    let mut ops = Vec::new();
    let mut cursor = 0usize;

    let tags = [
        "<file_write",
        "<file_patch",
        "<replace_lines",
        "<batch_replace",
        "<file_delete",
        "<file_rename",
    ];
    while cursor < text.len() {
        let next = tags
            .iter()
            .filter_map(|t| text[cursor..].find(t).map(|idx| (cursor + idx, *t)))
            .min_by_key(|(idx, _)| *idx);

        let Some((tag_start, tag_name)) = next else {
            break;
        };

        let Some(gt_rel) = find_tag_close_quote_aware(&text, tag_start) else {
            return Err(format!("unclosed opening tag for {tag_name}"));
        };
        let gt_idx = tag_start + gt_rel;
        let is_self_closing = gt_idx > tag_start && text.as_bytes()[gt_idx - 1] == b'/';
        let attr_end = if is_self_closing { gt_idx - 1 } else { gt_idx };
        let attrs = parse_attrs(&text[tag_start + tag_name.len()..attr_end]);

        match tag_name {
            "<file_write" => {
                let Some(path) = attrs.get("path").cloned() else {
                    return Err("<file_write> missing 'path' attribute".into());
                };
                let op = attrs
                    .get("op")
                    .cloned()
                    .unwrap_or_else(|| "update".to_string());
                let expected_mtime = attrs
                    .get("expected_mtime")
                    .and_then(|s| s.trim().parse::<u64>().ok());
                if let Some(em) = expected_mtime {
                    ops.push(CrudOp::AssertMtime {
                        path: path.clone(),
                        expected_mtime_ms: em,
                    });
                }
                let encoding = attrs.get("encoding").map(String::as_str);
                if is_self_closing {
                    ops.push(CrudOp::Write {
                        path,
                        op,
                        content: String::new(),
                    });
                    cursor = gt_idx + 1;
                } else {
                    let body_start = gt_idx + 1;
                    let Some(close_rel) = text[body_start..].find("</file_write>") else {
                        return Err(format!("unclosed </file_write> for path '{path}'"));
                    };
                    let body_end = body_start + close_rel;
                    let raw_content = decode_xml_payload(&text[body_start..body_end], encoding)?;
                    let content = repair_python_markdown_dunders(&path, &raw_content);
                    ops.push(CrudOp::Write { path, op, content });
                    cursor = body_end + "</file_write>".len();
                }
            }
            "<file_patch" => {
                let Some(path) = attrs.get("path").cloned() else {
                    return Err("<file_patch> missing 'path' attribute".into());
                };
                if is_self_closing {
                    return Err("<file_patch> cannot be self-closing".into());
                }
                if let Some(em) = attrs
                    .get("expected_mtime")
                    .and_then(|s| s.trim().parse::<u64>().ok())
                {
                    ops.push(CrudOp::AssertMtime {
                        path: path.clone(),
                        expected_mtime_ms: em,
                    });
                }
                let body_start = gt_idx + 1;
                let Some(close_rel) = text[body_start..].find("</file_patch>") else {
                    return Err(format!("unclosed </file_patch> for path '{path}'"));
                };
                let body_end = body_start + close_rel;
                let mut hunks = parse_patch_hunks(&text[body_start..body_end])?;
                for h in &mut hunks {
                    h.replace = repair_python_markdown_dunders(&path, &h.replace);
                }
                ops.push(CrudOp::Patch { path, hunks });
                cursor = body_end + "</file_patch>".len();
            }
            "<replace_lines" => {
                let Some(path) = attrs.get("path").cloned() else {
                    return Err("<replace_lines> missing 'path' attribute".into());
                };
                let Some(start_line) = attrs
                    .get("start_line")
                    .or_else(|| attrs.get("start"))
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .filter(|n| *n >= 1)
                else {
                    return Err(format!("<replace_lines> for '{path}' missing valid 1-based 'start_line'"));
                };
                let end_line = attrs
                    .get("end_line")
                    .or_else(|| attrs.get("end"))
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .unwrap_or(start_line)
                    .max(start_line);
                let anchor_start = attrs
                    .get("anchor_start")
                    .or_else(|| attrs.get("anchor"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                if is_self_closing {
                    ops.push(CrudOp::ReplaceLines {
                        path,
                        start_line,
                        end_line,
                        anchor_start,
                        content: String::new(),
                    });
                    cursor = gt_idx + 1;
                } else {
                    let body_start = gt_idx + 1;
                    let Some(close_rel) = text[body_start..].find("</replace_lines>") else {
                        return Err(format!("unclosed </replace_lines> for path '{path}'"));
                    };
                    let body_end = body_start + close_rel;
                    let raw_content = decode_xml_payload(&text[body_start..body_end], None)?;
                    let content = repair_python_markdown_dunders(&path, &raw_content);
                    ops.push(CrudOp::ReplaceLines {
                        path,
                        start_line,
                        end_line,
                        anchor_start,
                        content,
                    });
                    cursor = body_end + "</replace_lines>".len();
                }
            }
            "<batch_replace" => {
                let Some(path) = attrs.get("path").cloned() else {
                    return Err("<batch_replace> missing 'path' attribute".into());
                };
                if is_self_closing {
                    cursor = gt_idx + 1;
                } else {
                    let body_start = gt_idx + 1;
                    let Some(close_rel) = text[body_start..].find("</batch_replace>") else {
                        return Err(format!("unclosed </batch_replace> for path '{path}'"));
                    };
                    let body_end = body_start + close_rel;
                    let inner = &text[body_start..body_end];
                    let mut subs: Vec<(String, String)> = Vec::new();
                    let mut sc = 0usize;
                    while let Some(rel) = inner[sc..].find("<sub") {
                        let s_start = sc + rel;
                        let Some(s_gt_rel) = find_tag_close_quote_aware(inner, s_start) else {
                            break;
                        };
                        let s_gt = s_start + s_gt_rel;
                        let s_self = s_gt > s_start && inner.as_bytes()[s_gt - 1] == b'/';
                        let s_attr_end = if s_self { s_gt - 1 } else { s_gt };
                        let s_attrs = parse_attrs(&inner[s_start + 4..s_attr_end]);
                        if let (Some(from), Some(to)) = (
                            s_attrs.get("from").or_else(|| s_attrs.get("find")).cloned(),
                            s_attrs.get("to").or_else(|| s_attrs.get("replace")).cloned(),
                        ) {
                            if !from.is_empty() && from != to {
                                subs.push((from, to));
                            }
                        }
                        sc = s_gt + 1;
                    }
                    if !subs.is_empty() {
                        ops.push(CrudOp::BatchReplace { path, subs });
                    }
                    cursor = body_end + "</batch_replace>".len();
                }
            }
            "<file_delete" => {
                let Some(path) = attrs.get("path").cloned() else {
                    return Err("<file_delete> missing 'path' attribute".into());
                };
                ops.push(CrudOp::Delete { path });
                if is_self_closing {
                    cursor = gt_idx + 1;
                } else if let Some(close_rel) = text[gt_idx + 1..].find("</file_delete>") {
                    cursor = gt_idx + 1 + close_rel + "</file_delete>".len();
                } else {
                    cursor = gt_idx + 1;
                }
            }
            "<file_rename" => {
                let Some(from) = attrs.get("from").cloned() else {
                    return Err("<file_rename> missing 'from' attribute".into());
                };
                let Some(to) = attrs.get("to").cloned() else {
                    return Err("<file_rename> missing 'to' attribute".into());
                };
                ops.push(CrudOp::Rename { from, to });
                if is_self_closing {
                    cursor = gt_idx + 1;
                } else if let Some(close_rel) = text[gt_idx + 1..].find("</file_rename>") {
                    cursor = gt_idx + 1 + close_rel + "</file_rename>".len();
                } else {
                    cursor = gt_idx + 1;
                }
            }
            _ => {
                cursor = gt_idx + 1;
            }
        }
    }

    if ops.is_empty() {
        return Err("no valid CRUD operation tags found in <blindbox_ops>".into());
    }
    Ok(ops)
}

pub fn parse_blindbox_requests(raw_xml: &str) -> Result<Vec<WorkerContextRequest>, String> {
    let text = unescape_crud_tags(raw_xml);
    let mut requests = Vec::new();
    let mut cursor = 0usize;
    let tags = [
        "<read_file",
        "<read_skill",
        "<create_skill",
        "<list_conversations",
        "<read_conversation",
        "<bg_input",
        "<bg_signal",
        "<process_inspect",
        "<process_kill",
        "<port_list",
        "<window_control",
        "<list_dir",
        "<grep_search",
        "<run_cmd",
        "<find_files",
        "<file_outline",
        "<file_info",
        "<mkdir",
        "<copy_file",
        "<git_status",
        "<git_diff",
        "<git_log",
        "<git_blame",
        "<web_fetch",
        "<web_search",
        "<http_request",
        "<mcp_list",
        "<mcp_call",
        "<mcp_read_resource",
        "<bg_start",
        "<bg_logs",
        "<bg_output",
        "<bg_stop",
        "<get_diagnostics",
        "<lsp_definition",
        "<lsp_references",
        "<update_plan",
        "<ask_user",
        "<save_memory",
        "<rollback_last",
        "<write_artifact",
        "<pool_status",
        "<spawn_worker",
        "<screenshot",
        "<read_screen",
        "<desktop_windows",
        "<open_app",
        "<gui_action",
        "<clipboard_get",
        "<clipboard_set",
        "<query_data",
        "<syntax_check",
        "<audit_file",
        "<run_script",
        "<system_info",
        "<process_list",
        "<read_playbooks",
        "<save_playbook",
        "<tool_help",
        "<run_tests",
        "<lint_format",
        "<patch_preview",
        "<open_editors",
        "<symbol_search",
        "<git_branches",
        "<git_search_commits",
        "<git_checkout_paths",
        "<bg_status",
        "<bg_wait",
        "<gui_wait_for",
        "<ui_tree",
        "<mcp_health",
        "<mcp_reconnect",
        "<debug_start",
        "<debug_breakpoint",
        "<debug_step",
        "<debug_inspect",
        "<debug_eval",
        "<debug_stop",
    ];

    while cursor < text.len() {
        let next = tags
            .iter()
            .filter_map(|t| text[cursor..].find(t).map(|idx| (cursor + idx, *t)))
            .min_by_key(|(idx, _)| *idx);
        let Some((tag_start, tag_name)) = next else {
            break;
        };
        let Some(gt_rel) = find_tag_close_quote_aware(&text, tag_start) else {
            break;
        };
        let gt_idx = tag_start + gt_rel;
        let is_self_closing = gt_idx > tag_start && text.as_bytes()[gt_idx - 1] == b'/';
        let attr_end = if is_self_closing { gt_idx - 1 } else { gt_idx };
        let attrs = parse_attrs(&text[tag_start + tag_name.len()..attr_end]);

        match tag_name {
            "<read_file" => {
                if let Some(path) = attrs.get("path").cloned() {
                    let start_line = attrs
                        .get("start_line")
                        .and_then(|s| s.trim().parse::<usize>().ok());
                    let end_line = attrs
                        .get("end_line")
                        .and_then(|s| s.trim().parse::<usize>().ok());
                    let ranges = attrs
                        .get("ranges")
                        .cloned()
                        .filter(|s| !s.trim().is_empty());
                    let byte_offset = attrs
                        .get("byte_offset")
                        .and_then(|s| s.trim().parse::<u64>().ok());
                    let max_bytes = attrs
                        .get("max_bytes")
                        .and_then(|s| s.trim().parse::<usize>().ok())
                        .map(|n| n.clamp(512, 65536));
                    let tail_lines = attrs
                        .get("tail_lines")
                        .or_else(|| attrs.get("tail"))
                        .and_then(|s| s.trim().parse::<usize>().ok())
                        .map(|n| n.clamp(1, 600));
                    let symbol = attrs
                        .get("symbol")
                        .cloned()
                        .filter(|s| !s.trim().is_empty());
                    let visual = attrs
                        .get("visual")
                        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
                        .unwrap_or(false);
                    requests.push(WorkerContextRequest::ReadFile {
                        path,
                        start_line,
                        end_line,
                        ranges,
                        byte_offset,
                        max_bytes,
                        tail_lines,
                        symbol,
                        visual,
                    });
                }
            }
            "<list_dir" => {
                if let Some(path) = attrs.get("path").cloned() {
                    requests.push(WorkerContextRequest::ListDir { path });
                }
            }
            "<grep_search" => {
                if let Some(query) = attrs
                    .get("query")
                    .or_else(|| attrs.get("pattern"))
                    .cloned()
                {
                    if !query.trim().is_empty() {
                        let case_sensitive = attrs
                            .get("case_sensitive")
                            .map(|v| v.eq_ignore_ascii_case("true") || v == "1")
                            .unwrap_or(false);
                        let context_lines = attrs
                            .get("context_lines")
                            .or_else(|| attrs.get("context"))
                            .and_then(|s| s.trim().parse::<usize>().ok())
                            .map(|n| n.min(5));
                        requests.push(WorkerContextRequest::GrepSearch {
                            query,
                            path: attrs.get("path").cloned().filter(|p| !p.trim().is_empty()),
                            case_sensitive,
                            context_lines,
                        });
                    }
                }
            }
            "<run_cmd" => {
                if let Some(cmd) = attrs.get("cmd").cloned() {
                    if !cmd.trim().is_empty() {
                        let cwd = attrs.get("cwd").cloned().filter(|s| !s.trim().is_empty());
                        let timeout_sec = attrs
                            .get("timeout_sec")
                            .or_else(|| attrs.get("timeout"))
                            .and_then(|s| s.trim().parse::<u64>().ok())
                            .map(|t| t.clamp(5, 300));
                        let shell = attrs
                            .get("shell")
                            .cloned()
                            .filter(|s| !s.trim().is_empty());
                        requests.push(WorkerContextRequest::RunCmd {
                            cmd,
                            cwd,
                            timeout_sec,
                            shell,
                        });
                    }
                }
            }
            "<find_files" => {
                if let Some(glob) = attrs
                    .get("glob")
                    .or_else(|| attrs.get("pattern"))
                    .cloned()
                {
                    if !glob.trim().is_empty() {
                        requests.push(WorkerContextRequest::FindFiles { glob });
                    }
                }
            }
            "<file_outline" => {
                if let Some(path) = attrs.get("path").cloned() {
                    if !path.trim().is_empty() {
                        requests.push(WorkerContextRequest::FileOutline { path });
                    }
                }
            }
            "<file_info" => {
                if let Some(path) = attrs.get("path").cloned() {
                    if !path.trim().is_empty() {
                        requests.push(WorkerContextRequest::FileInfo { path });
                    }
                }
            }
            "<mkdir" => {
                if let Some(path) = attrs.get("path").cloned() {
                    if !path.trim().is_empty() {
                        requests.push(WorkerContextRequest::Mkdir { path });
                    }
                }
            }
            "<copy_file" => {
                if let (Some(from), Some(to)) = (attrs.get("from").cloned(), attrs.get("to").cloned()) {
                    if !from.trim().is_empty() && !to.trim().is_empty() {
                        requests.push(WorkerContextRequest::CopyFile { from, to });
                    }
                }
            }
            "<git_status" => {
                requests.push(WorkerContextRequest::GitStatus);
            }
            "<git_diff" => {
                requests.push(WorkerContextRequest::GitDiff {
                    path: attrs.get("path").cloned().filter(|p| !p.trim().is_empty()),
                });
            }
            "<git_log" => {
                let count = attrs
                    .get("count")
                    .or_else(|| attrs.get("n"))
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .unwrap_or(10)
                    .clamp(1, 50);
                requests.push(WorkerContextRequest::GitLog {
                    count,
                    path: attrs.get("path").cloned().filter(|p| !p.trim().is_empty()),
                });
            }
            "<git_blame" => {
                if let Some(path) = attrs.get("path").cloned() {
                    if !path.trim().is_empty() {
                        let start_line = attrs.get("start_line").and_then(|s| s.trim().parse().ok());
                        let end_line = attrs.get("end_line").and_then(|s| s.trim().parse().ok());
                        requests.push(WorkerContextRequest::GitBlame {
                            path,
                            start_line,
                            end_line,
                        });
                    }
                }
            }
            "<web_fetch" => {
                if let Some(url) = attrs.get("url").cloned() {
                    if !url.trim().is_empty() {
                        requests.push(WorkerContextRequest::WebFetch { url });
                    }
                }
            }
            "<web_search" => {
                if let Some(query) = attrs
                    .get("query")
                    .or_else(|| attrs.get("q"))
                    .cloned()
                {
                    if !query.trim().is_empty() {
                        requests.push(WorkerContextRequest::WebSearch { query });
                    }
                }
            }
            "<mcp_list" => {
                requests.push(WorkerContextRequest::McpList {
                    server: attrs.get("server").cloned().filter(|s| !s.trim().is_empty()),
                });
            }
            "<mcp_call" => {
                if let (Some(server), Some(tool)) = (attrs.get("server").cloned(), attrs.get("tool").cloned()) {
                    if !server.trim().is_empty() && !tool.trim().is_empty() {
                        let mut args_json = attrs
                            .get("args")
                            .or_else(|| attrs.get("arguments"))
                            .cloned()
                            .unwrap_or_default();
                        if !is_self_closing {
                            if let Some(close_rel) = text[gt_idx + 1..].find("</mcp_call>") {
                                let inner = text[gt_idx + 1..gt_idx + 1 + close_rel].trim();
                                if !inner.is_empty() {
                                    args_json = inner.to_string();
                                }
                                cursor = gt_idx + 1 + close_rel + "</mcp_call>".len();
                                requests.push(WorkerContextRequest::McpCall {
                                    server,
                                    tool,
                                    args_json,
                                });
                                continue;
                            }
                        }
                        requests.push(WorkerContextRequest::McpCall {
                            server,
                            tool,
                            args_json,
                        });
                    }
                }
            }
            "<mcp_read_resource" => {
                if let (Some(server), Some(uri)) = (attrs.get("server").cloned(), attrs.get("uri").cloned()) {
                    if !server.trim().is_empty() && !uri.trim().is_empty() {
                        requests.push(WorkerContextRequest::McpReadResource { server, uri });
                    }
                }
            }
            "<http_request" => {
                if let Some(url) = attrs.get("url").cloned() {
                    if !url.trim().is_empty() {
                        let method = attrs
                            .get("method")
                            .cloned()
                            .unwrap_or_else(|| "GET".to_string())
                            .to_ascii_uppercase();
                        let headers = attrs.get("headers").cloned().filter(|s| !s.trim().is_empty());
                        let mut body = attrs.get("body").cloned().filter(|s| !s.trim().is_empty());
                        if !is_self_closing {
                            if let Some(close_rel) = text[gt_idx + 1..].find("</http_request>") {
                                let b = text[gt_idx + 1..gt_idx + 1 + close_rel].trim();
                                if !b.is_empty() {
                                    body = Some(b.to_string());
                                }
                                cursor = gt_idx + 1 + close_rel + "</http_request>".len();
                                requests.push(WorkerContextRequest::HttpRequest {
                                    method,
                                    url,
                                    headers,
                                    body,
                                });
                                continue;
                            }
                        }
                        requests.push(WorkerContextRequest::HttpRequest {
                            method,
                            url,
                            headers,
                            body,
                        });
                    }
                }
            }
            "<bg_start" => {
                if let Some(cmd) = attrs.get("cmd").cloned() {
                    if !cmd.trim().is_empty() {
                        let id = attrs
                            .get("id")
                            .cloned()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| format!("bg_{}", requests.len() + 1));
                        let cwd = attrs.get("cwd").cloned().filter(|s| !s.trim().is_empty());
                        requests.push(WorkerContextRequest::BgStart { id, cmd, cwd });
                    }
                }
            }
            "<bg_logs" | "<bg_output" => {
                let id = attrs
                    .get("id")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "bg_1".to_string());
                let tail = attrs
                    .get("tail")
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .unwrap_or(60)
                    .clamp(5, 300);
                requests.push(WorkerContextRequest::BgLogs { id, tail });
            }
            "<bg_stop" => {
                let id = attrs
                    .get("id")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "all".to_string());
                requests.push(WorkerContextRequest::BgStop { id });
            }
            "<get_diagnostics" => {
                requests.push(WorkerContextRequest::GetDiagnostics);
            }
            "<lsp_definition" => {
                if let Some(path) = attrs.get("path").cloned().filter(|s| !s.trim().is_empty()) {
                    let line = attrs
                        .get("line")
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(1)
                        .max(1);
                    let col = attrs
                        .get("col")
                        .or_else(|| attrs.get("column"))
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(1)
                        .max(1);
                    requests.push(WorkerContextRequest::LspDefinition { path, line, col });
                }
            }
            "<lsp_references" => {
                if let Some(path) = attrs.get("path").cloned().filter(|s| !s.trim().is_empty()) {
                    let line = attrs
                        .get("line")
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(1)
                        .max(1);
                    let col = attrs
                        .get("col")
                        .or_else(|| attrs.get("column"))
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(1)
                        .max(1);
                    requests.push(WorkerContextRequest::LspReferences { path, line, col });
                }
            }
            "<update_plan" => {
                let mut steps_raw = attrs.get("steps").cloned().unwrap_or_default();
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</update_plan>") {
                        let body = text[gt_idx + 1..gt_idx + 1 + close_rel].trim();
                        if !body.is_empty() {
                            steps_raw = body.to_string();
                        }
                        cursor = gt_idx + 1 + close_rel + "</update_plan>".len();
                        if !steps_raw.trim().is_empty() {
                            requests.push(WorkerContextRequest::UpdatePlan { steps_raw });
                        }
                        continue;
                    }
                }
                if !steps_raw.trim().is_empty() {
                    requests.push(WorkerContextRequest::UpdatePlan { steps_raw });
                }
            }
            "<ask_user" => {
                let mut question = attrs.get("question").cloned().unwrap_or_default();
                let options: Vec<String> = attrs
                    .get("options")
                    .map(|raw| {
                        raw.split('|')
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect()
                    })
                    .unwrap_or_default();
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</ask_user>") {
                        let body = text[gt_idx + 1..gt_idx + 1 + close_rel].trim();
                        if !body.is_empty() && question.trim().is_empty() {
                            question = body.to_string();
                        }
                        cursor = gt_idx + 1 + close_rel + "</ask_user>".len();
                        if !question.trim().is_empty() {
                            requests.push(WorkerContextRequest::AskUser { question, options });
                        }
                        continue;
                    }
                }
                if !question.trim().is_empty() {
                    requests.push(WorkerContextRequest::AskUser { question, options });
                }
            }
            "<save_memory" => {
                let note = attrs.get("note").cloned().unwrap_or_default();
                if !note.trim().is_empty() {
                    requests.push(WorkerContextRequest::SaveMemory { note });
                }
            }
            "<rollback_last" => {
                requests.push(WorkerContextRequest::RollbackLast);
            }
            "<write_artifact" => {
                let name = attrs
                    .get("name")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "artifact.md".to_string());
                let title = attrs
                    .get("title")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| name.clone());
                let request_approval = attrs
                    .get("request_approval")
                    .or_else(|| attrs.get("approval"))
                    .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
                    .unwrap_or(false);
                let mut content = attrs.get("content").cloned().unwrap_or_default();
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</write_artifact>") {
                        content = text[gt_idx + 1..gt_idx + 1 + close_rel].trim().to_string();
                        cursor = gt_idx + 1 + close_rel + "</write_artifact>".len();
                        if !content.is_empty() {
                            requests.push(WorkerContextRequest::WriteArtifact {
                                name,
                                title,
                                content,
                                request_approval,
                            });
                        }
                        continue;
                    }
                }
                if !content.is_empty() {
                    requests.push(WorkerContextRequest::WriteArtifact {
                        name,
                        title,
                        content,
                        request_approval,
                    });
                }
            }
            "<pool_status" => {
                let refresh = attrs
                    .get("refresh")
                    .or_else(|| attrs.get("wake"))
                    .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
                    .unwrap_or(false);
                requests.push(WorkerContextRequest::PoolStatus { refresh });
            }
            "<spawn_worker" => {
                let name = attrs
                    .get("name")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("sub_worker_{}", requests.len() + 1));
                let parse_csv = |key: &str| -> Vec<String> {
                    attrs
                        .get(key)
                        .map(|raw| {
                            raw.split(',')
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty())
                                .collect()
                        })
                        .unwrap_or_default()
                };
                let read_files = parse_csv("read_files");
                let write_files = parse_csv("write_files");
                let verify_cmd = attrs
                    .get("verify_cmd")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let model = attrs
                    .get("model")
                    .cloned()
                    .filter(|s| !s.trim().is_empty() && !s.trim().eq_ignore_ascii_case("auto"));
                let provider = attrs
                    .get("provider")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let effort = attrs
                    .get("effort")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let role = attrs
                    .get("role")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let mut task = attrs.get("task").cloned().unwrap_or_default();
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</spawn_worker>") {
                        let body = text[gt_idx + 1..gt_idx + 1 + close_rel].trim();
                        if !body.is_empty() {
                            task = body.to_string();
                        }
                        cursor = gt_idx + 1 + close_rel + "</spawn_worker>".len();
                        if !task.trim().is_empty() {
                            requests.push(WorkerContextRequest::SpawnWorker {
                                name,
                                role,
                                read_files,
                                write_files,
                                verify_cmd,
                                model,
                                provider,
                                effort,
                                task,
                            });
                        }
                        continue;
                    }
                }
                if !task.trim().is_empty() {
                    requests.push(WorkerContextRequest::SpawnWorker {
                        name,
                        role,
                        read_files,
                        write_files,
                        verify_cmd,
                        model,
                        provider,
                        effort,
                        task,
                    });
                }
            }
            "<screenshot" | "<read_screen" => {
                let is_read_screen = tag_name == "<read_screen";
                let window = attrs
                    .get("window")
                    .or_else(|| attrs.get("title"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let region = attrs.get("region").and_then(|r| {
                    let nums: Vec<i32> = r
                        .split([',', ' ', 'x'])
                        .filter(|s| !s.trim().is_empty())
                        .filter_map(|s| s.trim().parse::<i32>().ok())
                        .collect();
                    if nums.len() == 4 && nums[2] > 4 && nums[3] > 4 {
                        Some((nums[0], nums[1], nums[2], nums[3]))
                    } else {
                        None
                    }
                });
                let scale_pct = attrs
                    .get("scale")
                    .and_then(|s| s.trim().parse::<f32>().ok())
                    .map(|v| (v.clamp(0.2, 1.0) * 100.0).round() as u8);
                let lang = attrs
                    .get("lang")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let format = attrs
                    .get("format")
                    .cloned()
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| matches!(s.as_str(), "plain" | "blocks"));
                let find = attrs
                    .get("find")
                    .or_else(|| attrs.get("query"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let image = attrs
                    .get("image")
                    .or_else(|| attrs.get("path"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let explicit_mode = attrs
                    .get("mode")
                    .map(|s| match s.trim().to_ascii_lowercase().as_str() {
                        "text" | "ocr" => "ocr".to_string(),
                        "image" | "img" => "image".to_string(),
                        "both" | "hybrid" => "both".to_string(),
                        other => other.to_string(),
                    })
                    .filter(|m| matches!(m.as_str(), "image" | "ocr" | "both"));
                let mode = explicit_mode.or_else(|| {
                    if image.is_some() {
                        Some("ocr".to_string())
                    } else if is_read_screen || format.is_some() || find.is_some() || lang.is_some() {
                        Some("both".to_string())
                    } else {
                        None
                    }
                });
                requests.push(WorkerContextRequest::Screenshot {
                    window,
                    region,
                    scale_pct,
                    mode,
                    lang,
                    format,
                    find,
                    image,
                });
            }
            "<desktop_windows" => {
                requests.push(WorkerContextRequest::DesktopWindows);
            }
            "<open_app" => {
                if let Some(target) = attrs
                    .get("target")
                    .or_else(|| attrs.get("app"))
                    .or_else(|| attrs.get("path"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                {
                    let args = attrs.get("args").cloned().filter(|s| !s.trim().is_empty());
                    requests.push(WorkerContextRequest::OpenApp { target, args });
                }
            }
            "<gui_action" => {
                let action = attrs
                    .get("action")
                    .or_else(|| attrs.get("op"))
                    .cloned()
                    .unwrap_or_default()
                    .trim()
                    .to_ascii_lowercase();
                if !action.is_empty() {
                    let x = attrs.get("x").and_then(|v| v.trim().parse::<i32>().ok());
                    let y = attrs.get("y").and_then(|v| v.trim().parse::<i32>().ok());
                    let delta = attrs.get("delta").and_then(|v| v.trim().parse::<i32>().ok());
                    let keys = attrs.get("keys").cloned().filter(|s| !s.trim().is_empty());
                    let window = attrs
                        .get("window")
                        .or_else(|| attrs.get("title"))
                        .cloned()
                        .filter(|s| !s.trim().is_empty());
                    let mut text_val = attrs.get("text").cloned().filter(|s| !s.is_empty());
                    if !is_self_closing {
                        if let Some(close_rel) = text[gt_idx + 1..].find("</gui_action>") {
                            let body = text[gt_idx + 1..gt_idx + 1 + close_rel].to_string();
                            if !body.is_empty() && text_val.is_none() {
                                text_val = Some(body);
                            }
                            cursor = gt_idx + 1 + close_rel + "</gui_action>".len();
                            requests.push(WorkerContextRequest::GuiAction {
                                action,
                                x,
                                y,
                                text: text_val,
                                keys,
                                window,
                                delta,
                            });
                            continue;
                        }
                    }
                    requests.push(WorkerContextRequest::GuiAction {
                        action,
                        x,
                        y,
                        text: text_val,
                        keys,
                        window,
                        delta,
                    });
                }
            }
            "<clipboard_get" => {
                requests.push(WorkerContextRequest::ClipboardGet);
            }
            "<clipboard_set" => {
                let mut text_val = attrs.get("text").cloned().unwrap_or_default();
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</clipboard_set>") {
                        let body = text[gt_idx + 1..gt_idx + 1 + close_rel].to_string();
                        if !body.is_empty() {
                            text_val = body;
                        }
                        cursor = gt_idx + 1 + close_rel + "</clipboard_set>".len();
                        requests.push(WorkerContextRequest::ClipboardSet { text: text_val });
                        continue;
                    }
                }
                requests.push(WorkerContextRequest::ClipboardSet { text: text_val });
            }
            "<query_data" => {
                if let Some(path) = attrs.get("path").cloned() {
                    if !path.trim().is_empty() {
                        let mode = attrs
                            .get("mode")
                            .cloned()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| "json_search".to_string());
                        let expr = attrs
                            .get("expr")
                            .or_else(|| attrs.get("json_path"))
                            .cloned()
                            .filter(|s| !s.trim().is_empty());
                        let query = attrs
                            .get("query")
                            .or_else(|| attrs.get("filter"))
                            .cloned()
                            .filter(|s| !s.trim().is_empty());
                        let limit = attrs
                            .get("limit")
                            .and_then(|s| s.trim().parse::<usize>().ok())
                            .unwrap_or(40)
                            .clamp(1, 200);
                        requests.push(WorkerContextRequest::QueryData {
                            path,
                            mode,
                            expr,
                            query,
                            limit,
                        });
                    }
                }
            }
            "<syntax_check" => {
                if let Some(path) = attrs.get("path").cloned() {
                    if !path.trim().is_empty() {
                        requests.push(WorkerContextRequest::SyntaxCheck { path });
                    }
                }
            }
            "<audit_file" => {
                if let Some(path) = attrs.get("path").cloned() {
                    if !path.trim().is_empty() {
                        let query = attrs
                            .get("query")
                            .or_else(|| attrs.get("pattern"))
                            .cloned()
                            .filter(|s| !s.trim().is_empty());
                        let expect_zero = attrs
                            .get("expect_zero")
                            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
                            .unwrap_or(false);
                        requests.push(WorkerContextRequest::AuditFile {
                            path,
                            query,
                            expect_zero,
                        });
                    }
                }
            }
            "<run_script" => {
                let lang = attrs
                    .get("lang")
                    .or_else(|| attrs.get("language"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "node".to_string());
                let timeout_sec = attrs
                    .get("timeout_sec")
                    .or_else(|| attrs.get("timeout"))
                    .and_then(|s| s.trim().parse::<u64>().ok())
                    .map(|t| t.clamp(5, 180));
                let mut code = attrs.get("code").cloned().unwrap_or_default();
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</run_script>") {
                        let enc = attrs.get("encoding").map(|s| s.as_str());
                        code = decode_script_body(
                            &text[gt_idx + 1..gt_idx + 1 + close_rel],
                            enc,
                            &lang,
                        );
                        cursor = gt_idx + 1 + close_rel + "</run_script>".len();
                        if !code.trim().is_empty() {
                            requests.push(WorkerContextRequest::RunScript {
                                lang,
                                code,
                                timeout_sec,
                            });
                        }
                        continue;
                    }
                }
                if !code.trim().is_empty() {
                    requests.push(WorkerContextRequest::RunScript {
                        lang,
                        code,
                        timeout_sec,
                    });
                }
            }
            "<system_info" => {
                requests.push(WorkerContextRequest::SystemInfo);
            }
            "<process_list" => {
                let filter = attrs
                    .get("filter")
                    .or_else(|| attrs.get("query"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                requests.push(WorkerContextRequest::ProcessList { filter });
            }
            "<read_playbooks" => {
                let category = attrs
                    .get("category")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                requests.push(WorkerContextRequest::ReadPlaybooks { category });
            }
            "<save_playbook" => {
                let category = attrs
                    .get("category")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "general".to_string());
                let title = attrs
                    .get("title")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "Learned Pattern".to_string());
                let mut lesson = attrs.get("lesson").cloned().unwrap_or_default();
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</save_playbook>") {
                        lesson = text[gt_idx + 1..gt_idx + 1 + close_rel].trim().to_string();
                        cursor = gt_idx + 1 + close_rel + "</save_playbook>".len();
                        if !lesson.is_empty() {
                            requests.push(WorkerContextRequest::SavePlaybook {
                                category,
                                title,
                                lesson,
                            });
                        }
                        continue;
                    }
                }
                if !lesson.is_empty() {
                    requests.push(WorkerContextRequest::SavePlaybook {
                        category,
                        title,
                        lesson,
                    });
                }
            }
            "<tool_help" => {
                let group = attrs
                    .get("group")
                    .or_else(|| attrs.get("category"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "all".to_string());
                requests.push(WorkerContextRequest::ToolHelp { group });
            }
            "<read_skill" => {
                let name = attrs
                    .get("name")
                    .or_else(|| attrs.get("skill"))
                    .cloned()
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let ref_file = attrs
                    .get("ref")
                    .or_else(|| attrs.get("file"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                if !name.is_empty() {
                    requests.push(WorkerContextRequest::ReadSkill { name, ref_file });
                }
            }
            "<create_skill" => {
                let name = attrs.get("name").cloned().unwrap_or_default().trim().to_string();
                let description = attrs
                    .get("description")
                    .or_else(|| attrs.get("desc"))
                    .cloned()
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let scope = attrs
                    .get("scope")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "workspace".to_string());
                let mut content = attrs.get("content").cloned().unwrap_or_default();
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</create_skill>") {
                        content = text[gt_idx + 1..gt_idx + 1 + close_rel].trim().to_string();
                        cursor = gt_idx + 1 + close_rel + "</create_skill>".len();
                        if !name.is_empty() && !content.is_empty() {
                            requests.push(WorkerContextRequest::CreateSkill {
                                name,
                                description,
                                scope,
                                content,
                            });
                        }
                        continue;
                    }
                }
                if !name.is_empty() && !content.trim().is_empty() {
                    requests.push(WorkerContextRequest::CreateSkill {
                        name,
                        description,
                        scope,
                        content,
                    });
                }
            }
            "<bg_input" => {
                let id = attrs.get("id").cloned().unwrap_or_default().trim().to_string();
                let mut text_val = attrs.get("text").cloned().unwrap_or_default();
                let enter = attrs
                    .get("enter")
                    .map(|v| !v.eq_ignore_ascii_case("false") && v != "0")
                    .unwrap_or(true);
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</bg_input>") {
                        if text_val.is_empty() {
                            text_val = text[gt_idx + 1..gt_idx + 1 + close_rel].to_string();
                        }
                        cursor = gt_idx + 1 + close_rel + "</bg_input>".len();
                        if !id.is_empty() {
                            requests.push(WorkerContextRequest::BgInput {
                                id,
                                text: text_val,
                                enter,
                            });
                        }
                        continue;
                    }
                }
                if !id.is_empty() {
                    requests.push(WorkerContextRequest::BgInput {
                        id,
                        text: text_val,
                        enter,
                    });
                }
            }
            "<bg_signal" => {
                let id = attrs.get("id").cloned().unwrap_or_default().trim().to_string();
                let signal = attrs
                    .get("signal")
                    .or_else(|| attrs.get("sig"))
                    .cloned()
                    .unwrap_or_else(|| "term".to_string());
                if !id.is_empty() {
                    requests.push(WorkerContextRequest::BgSignal { id, signal });
                }
            }
            "<process_inspect" => {
                if let Some(pid) = attrs.get("pid").and_then(|s| s.trim().parse::<u32>().ok()) {
                    if pid > 0 {
                        requests.push(WorkerContextRequest::ProcessInspect { pid });
                    }
                }
            }
            "<process_kill" => {
                let pid = attrs.get("pid").and_then(|s| s.trim().parse::<u32>().ok()).filter(|p| *p > 0);
                let name = attrs
                    .get("name")
                    .or_else(|| attrs.get("process"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let force = attrs
                    .get("force")
                    .map(|v| v.eq_ignore_ascii_case("true") || v == "1")
                    .unwrap_or(false);
                let tree = attrs
                    .get("tree")
                    .map(|v| !v.eq_ignore_ascii_case("false") && v != "0")
                    .unwrap_or(true);
                if pid.is_some() || name.is_some() {
                    requests.push(WorkerContextRequest::ProcessKill {
                        pid,
                        name,
                        force,
                        tree,
                    });
                }
            }
            "<port_list" => {
                let port = attrs.get("port").and_then(|s| s.trim().parse::<u16>().ok()).filter(|p| *p > 0);
                requests.push(WorkerContextRequest::PortList { port });
            }
            "<window_control" => {
                let action = attrs
                    .get("action")
                    .cloned()
                    .unwrap_or_else(|| "list".to_string());
                let window = attrs.get("window").or_else(|| attrs.get("title")).cloned().filter(|s| !s.trim().is_empty());
                let pid = attrs.get("pid").and_then(|s| s.trim().parse::<u32>().ok()).filter(|p| *p > 0);
                let x = attrs.get("x").and_then(|s| s.trim().parse::<i32>().ok());
                let y = attrs.get("y").and_then(|s| s.trim().parse::<i32>().ok());
                let w = attrs.get("w").or_else(|| attrs.get("width")).and_then(|s| s.trim().parse::<i32>().ok());
                let h = attrs.get("h").or_else(|| attrs.get("height")).and_then(|s| s.trim().parse::<i32>().ok());
                requests.push(WorkerContextRequest::WindowControl {
                    action,
                    window,
                    pid,
                    x,
                    y,
                    w,
                    h,
                });
            }
            "<list_conversations" => {
                let query = attrs.get("query").or_else(|| attrs.get("q")).cloned().filter(|s| !s.trim().is_empty());
                let limit = attrs
                    .get("limit")
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .unwrap_or(15)
                    .clamp(1, 50);
                requests.push(WorkerContextRequest::ListConversations { query, limit });
            }
            "<read_conversation" => {
                let id = attrs
                    .get("id")
                    .or_else(|| attrs.get("session_key"))
                    .cloned()
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let max_turns = attrs
                    .get("max_turns")
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .unwrap_or(20)
                    .clamp(1, 60);
                if !id.is_empty() {
                    requests.push(WorkerContextRequest::ReadConversation { id, max_turns });
                }
            }
            "<run_tests" => {
                let filter = attrs
                    .get("filter")
                    .or_else(|| attrs.get("query"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let target = attrs
                    .get("target")
                    .or_else(|| attrs.get("cmd"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let timeout_sec = attrs
                    .get("timeout_sec")
                    .or_else(|| attrs.get("timeout"))
                    .and_then(|s| s.trim().parse::<u64>().ok())
                    .map(|t| t.clamp(10, 300));
                requests.push(WorkerContextRequest::RunTests {
                    filter,
                    target,
                    timeout_sec,
                });
            }
            "<lint_format" => {
                let path = attrs
                    .get("path")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let fix = attrs
                    .get("fix")
                    .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
                    .unwrap_or(false);
                requests.push(WorkerContextRequest::LintFormat { path, fix });
            }
            "<patch_preview" => {
                if let Some(path) = attrs.get("path").cloned() {
                    if !is_self_closing {
                        let body_start = gt_idx + 1;
                        if let Some(close_rel) = text[body_start..].find("</patch_preview>") {
                            let body_end = body_start + close_rel;
                            if let Ok(hunks) = parse_patch_hunks(&text[body_start..body_end]) {
                                requests.push(WorkerContextRequest::PatchPreview { path, hunks });
                            }
                            cursor = body_end + "</patch_preview>".len();
                            continue;
                        }
                    }
                }
            }
            "<open_editors" => {
                requests.push(WorkerContextRequest::OpenEditors);
            }
            "<symbol_search" => {
                if let Some(query) = attrs
                    .get("query")
                    .or_else(|| attrs.get("name"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                {
                    let path = attrs
                        .get("path")
                        .cloned()
                        .filter(|s| !s.trim().is_empty());
                    let limit = attrs
                        .get("limit")
                        .and_then(|s| s.trim().parse::<usize>().ok())
                        .unwrap_or(40)
                        .clamp(1, 120);
                    requests.push(WorkerContextRequest::SymbolSearch { query, path, limit });
                }
            }
            "<git_branches" => {
                requests.push(WorkerContextRequest::GitBranches);
            }
            "<git_search_commits" => {
                if let Some(query) = attrs
                    .get("query")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                {
                    let pickaxe = attrs
                        .get("pickaxe")
                        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
                        .unwrap_or(false);
                    let count = attrs
                        .get("count")
                        .and_then(|s| s.trim().parse::<usize>().ok())
                        .unwrap_or(15)
                        .clamp(1, 50);
                    requests.push(WorkerContextRequest::GitSearchCommits {
                        query,
                        pickaxe,
                        count,
                    });
                }
            }
            "<git_checkout_paths" => {
                let raw_paths = attrs
                    .get("paths")
                    .or_else(|| attrs.get("path"))
                    .cloned()
                    .unwrap_or_default();
                let paths: Vec<String> = raw_paths
                    .split([',', ';'])
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if !paths.is_empty() {
                    requests.push(WorkerContextRequest::GitCheckoutPaths { paths });
                }
            }
            "<bg_status" => {
                let id = attrs
                    .get("id")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                requests.push(WorkerContextRequest::BgStatus { id });
            }
            "<bg_wait" => {
                let id = attrs
                    .get("id")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "default".to_string());
                let port = attrs
                    .get("port")
                    .and_then(|s| s.trim().parse::<u16>().ok());
                let regex = attrs
                    .get("regex")
                    .or_else(|| attrs.get("pattern"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let timeout_sec = attrs
                    .get("timeout_sec")
                    .or_else(|| attrs.get("timeout"))
                    .and_then(|s| s.trim().parse::<u64>().ok())
                    .unwrap_or(20)
                    .clamp(1, 120);
                requests.push(WorkerContextRequest::BgWait {
                    id,
                    port,
                    regex,
                    timeout_sec,
                });
            }
            "<gui_wait_for" => {
                if let Some(window) = attrs
                    .get("window")
                    .or_else(|| attrs.get("title"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                {
                    let timeout_sec = attrs
                        .get("timeout_sec")
                        .or_else(|| attrs.get("timeout"))
                        .and_then(|s| s.trim().parse::<u64>().ok())
                        .unwrap_or(15)
                        .clamp(1, 60);
                    requests.push(WorkerContextRequest::GuiWaitFor { window, timeout_sec });
                }
            }
            "<ui_tree" => {
                let window = attrs
                    .get("window")
                    .or_else(|| attrs.get("title"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let max_nodes = attrs
                    .get("max_nodes")
                    .or_else(|| attrs.get("limit"))
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .unwrap_or(60)
                    .clamp(5, 200);
                requests.push(WorkerContextRequest::UiTree { window, max_nodes });
            }
            "<mcp_health" => {
                let server = attrs
                    .get("server")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                requests.push(WorkerContextRequest::McpHealth { server });
            }
            "<mcp_reconnect" => {
                let server = attrs
                    .get("server")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                requests.push(WorkerContextRequest::McpReconnect { server });
            }
            "<debug_start" => {
                let session_id = attrs
                    .get("session_id")
                    .or_else(|| attrs.get("id"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "default".to_string());
                let adapter = attrs
                    .get("adapter")
                    .or_else(|| attrs.get("lang"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "node".to_string());
                let adapter_cmd = attrs
                    .get("adapter_cmd")
                    .cloned()
                    .filter(|s| !s.trim().is_empty());
                let program = attrs
                    .get("program")
                    .or_else(|| attrs.get("path"))
                    .cloned()
                    .unwrap_or_default();
                let args: Vec<String> = attrs
                    .get("args")
                    .map(|a| a.split_whitespace().map(str::to_string).collect())
                    .unwrap_or_default();
                let cwd = attrs.get("cwd").cloned().filter(|s| !s.trim().is_empty());
                let port = attrs.get("port").and_then(|s| s.trim().parse::<u16>().ok());
                let stop_on_entry = attrs
                    .get("stop_on_entry")
                    .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
                    .unwrap_or(false);
                if !program.trim().is_empty() || port.is_some() {
                    requests.push(WorkerContextRequest::DebugStart {
                        session_id,
                        adapter,
                        adapter_cmd,
                        program,
                        args,
                        cwd,
                        port,
                        stop_on_entry,
                    });
                }
            }
            "<debug_breakpoint" => {
                if let Some(path) = attrs.get("path").cloned().filter(|s| !s.trim().is_empty()) {
                    let session_id = attrs
                        .get("session_id")
                        .or_else(|| attrs.get("id"))
                        .cloned()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "default".to_string());
                    let lines_raw = attrs
                        .get("lines")
                        .or_else(|| attrs.get("line"))
                        .cloned()
                        .unwrap_or_default();
                    let lines: Vec<usize> = lines_raw
                        .split([',', ';', ' '])
                        .filter_map(|s| s.trim().parse::<usize>().ok())
                        .filter(|&n| n > 0)
                        .collect();
                    let condition = attrs
                        .get("condition")
                        .cloned()
                        .filter(|s| !s.trim().is_empty());
                    if !lines.is_empty() {
                        requests.push(WorkerContextRequest::DebugBreakpoint {
                            session_id,
                            path,
                            lines,
                            condition,
                        });
                    }
                }
            }
            "<debug_step" => {
                let session_id = attrs
                    .get("session_id")
                    .or_else(|| attrs.get("id"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "default".to_string());
                let action = attrs
                    .get("action")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "continue".to_string());
                let thread_id = attrs
                    .get("thread_id")
                    .and_then(|s| s.trim().parse::<i64>().ok());
                requests.push(WorkerContextRequest::DebugStep {
                    session_id,
                    action,
                    thread_id,
                });
            }
            "<debug_inspect" => {
                let session_id = attrs
                    .get("session_id")
                    .or_else(|| attrs.get("id"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "default".to_string());
                let scope = attrs
                    .get("scope")
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "both".to_string());
                let frame_id = attrs
                    .get("frame_id")
                    .and_then(|s| s.trim().parse::<i64>().ok());
                let thread_id = attrs
                    .get("thread_id")
                    .and_then(|s| s.trim().parse::<i64>().ok());
                requests.push(WorkerContextRequest::DebugInspect {
                    session_id,
                    scope,
                    frame_id,
                    thread_id,
                });
            }
            "<debug_eval" => {
                let session_id = attrs
                    .get("session_id")
                    .or_else(|| attrs.get("id"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "default".to_string());
                let frame_id = attrs
                    .get("frame_id")
                    .and_then(|s| s.trim().parse::<i64>().ok());
                let mut expr = attrs.get("expr").cloned().unwrap_or_default();
                if !is_self_closing {
                    if let Some(close_rel) = text[gt_idx + 1..].find("</debug_eval>") {
                        if expr.trim().is_empty() {
                            expr = text[gt_idx + 1..gt_idx + 1 + close_rel].trim().to_string();
                        }
                        cursor = gt_idx + 1 + close_rel + "</debug_eval>".len();
                        if !expr.trim().is_empty() {
                            requests.push(WorkerContextRequest::DebugEval {
                                session_id,
                                expr,
                                frame_id,
                            });
                        }
                        continue;
                    }
                }
                if !expr.trim().is_empty() {
                    requests.push(WorkerContextRequest::DebugEval {
                        session_id,
                        expr,
                        frame_id,
                    });
                }
            }
            "<debug_stop" => {
                let session_id = attrs
                    .get("session_id")
                    .or_else(|| attrs.get("id"))
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "default".to_string());
                requests.push(WorkerContextRequest::DebugStop { session_id });
            }
            _ => {}
        }
        cursor = gt_idx + 1;
    }

    if requests.is_empty() {
        return Err(
            "no valid <read_file>, <list_dir>, <grep_search>, <run_cmd>, or <spawn_worker> tags found in <blindbox_request>"
                .into(),
        );
    }

    // v4.0.0 Per-Turn Exact Duplicate Tool Guard:
    // Prevents 2x execution when a web stream or model echoes identical read/skill/fetch/cmd tags
    // in the same `<blindbox_request>` block. Non-idempotent interactive actions (GUI/bg/debug/spawn)
    // are never collapsed; duplicate `<update_plan>` calls keep only the latest checklist.
    let mut deduped: Vec<WorkerContextRequest> = Vec::with_capacity(requests.len());
    let mut seen_idempotent: std::collections::HashSet<String> = std::collections::HashSet::new();
    let last_plan_idx = requests
        .iter()
        .rposition(|r| matches!(r, WorkerContextRequest::UpdatePlan { .. }));
    for (idx, req) in requests.into_iter().enumerate() {
        if matches!(req, WorkerContextRequest::UpdatePlan { .. }) {
            if Some(idx) == last_plan_idx {
                deduped.push(req);
            }
            continue;
        }
        let is_idempotent_dedup = matches!(
            req,
            WorkerContextRequest::ReadSkill { .. }
                | WorkerContextRequest::ReadFile { .. }
                | WorkerContextRequest::ListDir { .. }
                | WorkerContextRequest::FindFiles { .. }
                | WorkerContextRequest::FileOutline { .. }
                | WorkerContextRequest::FileInfo { .. }
                | WorkerContextRequest::GrepSearch { .. }
                | WorkerContextRequest::QueryData { .. }
                | WorkerContextRequest::WebFetch { .. }
                | WorkerContextRequest::WebSearch { .. }
                | WorkerContextRequest::McpList { .. }
                | WorkerContextRequest::McpHealth { .. }
                | WorkerContextRequest::GitStatus
                | WorkerContextRequest::GitBranches
                | WorkerContextRequest::GitDiff { .. }
                | WorkerContextRequest::GitLog { .. }
                | WorkerContextRequest::GitBlame { .. }
                | WorkerContextRequest::OpenEditors
                | WorkerContextRequest::PoolStatus { .. }
                | WorkerContextRequest::ToolHelp { .. }
                | WorkerContextRequest::SystemInfo
                | WorkerContextRequest::ProcessList { .. }
                | WorkerContextRequest::PortList { .. }
                | WorkerContextRequest::GetDiagnostics { .. }
                | WorkerContextRequest::RunCmd { .. }
                | WorkerContextRequest::RunScript { .. }
                | WorkerContextRequest::SyntaxCheck { .. }
                | WorkerContextRequest::AuditFile { .. }
        );
        if is_idempotent_dedup {
            let sig = format!("{req:?}");
            if !seen_idempotent.insert(sig) {
                continue;
            }
        }
        deduped.push(req);
    }
    Ok(deduped)
}

pub fn normalize_rel_path(raw: &str, allow_root_dot: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        if allow_root_dot {
            return Ok(String::new());
        }
        return Err("path must not be empty".into());
    }
    let norm = trimmed.replace('\\', "/");
    if norm.starts_with('/')
        || norm.starts_with("//")
        || (norm.len() >= 2 && norm.as_bytes()[1] == b':')
    {
        return Err(format!("absolute path '{raw}' is forbidden"));
    }
    let mut parts = Vec::new();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("traversal '..' in '{raw}' is forbidden"));
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        if allow_root_dot {
            return Ok(String::new());
        }
        return Err(format!("path '{raw}' resolves to workspace root"));
    }
    Ok(parts.join("/"))
}

pub fn is_sensitive_or_reserved_path(rel_norm: &str) -> bool {
    let lower = rel_norm.to_ascii_lowercase();
    let first = lower.split('/').next().unwrap_or("");
    if matches!(first, ".git" | ".blindbox" | "agent-workspace") {
        return true;
    }
    let file_name = lower.rsplit('/').next().unwrap_or("");
    if file_name == ".env"
        || file_name.starts_with(".env.")
        || file_name.ends_with(".pem")
        || file_name.ends_with(".key")
        || file_name == "id_rsa"
        || file_name == "id_ed25519"
    {
        return true;
    }
    false
}

/// Read-only allowlist for spilled tool outputs (`agent-workspace/tool_outputs/...`) created by
/// `spill_long_tool_output()`. Never permits writes, backups, or other reserved folders.
fn is_readable_spilled_tool_output(rel_norm: &str) -> bool {
    let lower = rel_norm.to_ascii_lowercase();
    lower.starts_with("agent-workspace/tool_outputs/") && !lower.contains("..")
}

pub fn matches_glob(pattern: &str, path: &str) -> bool {
    let pat_norm = pattern.trim().replace('\\', "/");
    let pat_norm = pat_norm.trim_start_matches("./");
    let path_norm = path.trim().replace('\\', "/");
    let path_norm = path_norm.trim_start_matches("./");

    let pat_segs: Vec<&str> = pat_norm.split('/').filter(|s| !s.is_empty()).collect();
    let path_segs: Vec<&str> = path_norm.split('/').filter(|s| !s.is_empty()).collect();

    fn seg_match(pat: &str, text: &str) -> bool {
        if pat == "*" {
            return true;
        }
        let p = pat.as_bytes();
        let t = text.as_bytes();
        let mut dp = vec![vec![false; t.len() + 1]; p.len() + 1];
        dp[0][0] = true;
        for i in 1..=p.len() {
            if p[i - 1] == b'*' {
                dp[i][0] = dp[i - 1][0];
            }
            for j in 1..=t.len() {
                if p[i - 1] == b'*' {
                    dp[i][j] = dp[i - 1][j] || dp[i][j - 1];
                } else if p[i - 1] == b'?' || p[i - 1].eq_ignore_ascii_case(&t[j - 1]) {
                    dp[i][j] = dp[i - 1][j - 1];
                }
            }
        }
        dp[p.len()][t.len()]
    }

    fn rec(pat: &[&str], path: &[&str]) -> bool {
        if pat.is_empty() {
            return path.is_empty();
        }
        if pat[0] == "**" {
            // ** matches zero or more path segments
            if rec(&pat[1..], path) {
                return true;
            }
            if !path.is_empty() && rec(pat, &path[1..]) {
                return true;
            }
            return false;
        }
        if path.is_empty() {
            return false;
        }
        if seg_match(pat[0], path[0]) {
            rec(&pat[1..], &path[1..])
        } else {
            false
        }
    }

    if pat_norm == "*" {
        return !path_segs.is_empty();
    }
    rec(&pat_segs, &path_segs)
}

/// v3.6.5: Allows explicit absolute paths into safe user/temp working directories (e.g. `C:\temp\localscope-bench\...`)
/// ONLY when wildcard write scope (`*`) is active, while strictly forbidding OS/IDE/sensitive paths!
fn validate_safe_external_abs_path(raw_path: &str) -> Option<Result<(String, PathBuf), String>> {
    let trimmed = raw_path.trim().trim_matches('"').trim_matches('\'');
    let bytes = trimmed.as_bytes();
    let is_win_abs = bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/');
    if !is_win_abs {
        return None;
    }
    let normalized_slash = trimmed.replace('\\', "/");
    let lower = normalized_slash.to_ascii_lowercase();
    if normalized_slash.contains("..") {
        return Some(Err(format!("SCOPE_VIOLATION: path traversal in '{trimmed}' is forbidden")));
    }
    let drive = (bytes[0] as char).to_ascii_uppercase();
    let after_drive = normalized_slash[3..].trim_start_matches('/');
    if after_drive.is_empty() || !after_drive.contains('/') {
        return Some(Err(format!(
            "SCOPE_VIOLATION: writing directly to drive root '{trimmed}' is forbidden"
        )));
    }
    let forbidden_parts = [
        "/windows/",
        "/program files/",
        "/program files (x86)/",
        "/programdata/",
        "/microsoft vs code",
        "/appdata/roaming",
        "/appdata/local/programs",
        "/system32",
        "/syswow64",
        "/.git/",
        "/.ssh/",
        "/.gnupg/",
        "/.aws/",
        "/.kube/",
        "ntuser.dat",
    ];
    let lower_padded = format!("/{}", lower.trim_start_matches(|c: char| c.is_ascii_alphabetic() || c == ':').trim_start_matches('/'));
    if forbidden_parts.iter().any(|p| lower_padded.contains(p)) || is_sensitive_or_reserved_path(after_drive) {
        return Some(Err(format!(
            "SCOPE_VIOLATION: access to protected/sensitive external path '{trimmed}' is forbidden"
        )));
    }
    let allowed_roots = [
        "/temp/",
        "/tmp/",
        "/users/",
        "/projects/",
        "/workspace/",
        "/work/",
        "/dev/",
    ];
    if !allowed_roots.iter().any(|r| lower_padded.starts_with(r)) {
        return Some(Err(format!(
            "SCOPE_VIOLATION: external absolute path '{trimmed}' is outside allowed user/temp directories"
        )));
    }
    let safe_key = format!("_abs/{drive}/{}", after_drive.trim_end_matches('/'));
    let abs_path = PathBuf::from(trimmed.replace('/', "\\"));
    Some(Ok((safe_key, abs_path)))
}

/// Decodes an internal `_abs/<Drive>/...` CRUD key (or direct Windows absolute path)
/// back to the real absolute filesystem path; relative keys join against `canon_ws`.
pub fn resolve_crud_key_to_abs(canon_ws: &Path, raw_key: &str) -> PathBuf {
    let norm = raw_key.trim().replace('\\', "/");
    let stripped = norm.trim_start_matches("./");
    if let Some(rest) = stripped.strip_prefix("_abs/") {
        let mut parts = rest.splitn(2, '/');
        if let (Some(drv), Some(sub)) = (parts.next(), parts.next()) {
            if drv.len() == 1 && drv.as_bytes()[0].is_ascii_alphabetic() && !sub.is_empty() {
                let d = drv.to_ascii_uppercase();
                return PathBuf::from(format!("{d}:\\{}", sub.replace('/', "\\")));
            }
        }
    }
    let bytes = stripped.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        return PathBuf::from(stripped.replace('/', "\\"));
    }
    canon_ws.join(stripped)
}

/// Formats an internal `_abs/<Drive>/...` CRUD key into a clean user-facing path (`C:/...`).
pub fn format_crud_key_for_display(raw_key: &str) -> String {
    let norm = raw_key.trim().replace('\\', "/");
    let stripped = norm.trim_start_matches("./");
    if let Some(rest) = stripped.strip_prefix("_abs/") {
        let mut parts = rest.splitn(2, '/');
        if let (Some(drv), Some(sub)) = (parts.next(), parts.next()) {
            if drv.len() == 1 && drv.as_bytes()[0].is_ascii_alphabetic() && !sub.is_empty() {
                return format!("{}:/{sub}", drv.to_ascii_uppercase());
            }
        }
    }
    stripped.to_string()
}

/// Converts either a clean external path (`C:/...`) or an internal `_abs/<Drive>/...` key
/// into the canonical backup-manifest key (`_abs/<Drive>/...`) or relative workspace path.
pub fn crud_key_to_backup_rel(raw_key: &str) -> Result<String, String> {
    let norm = raw_key.trim().replace('\\', "/");
    let stripped = norm.trim_start_matches("./");
    if stripped.starts_with("_abs/") {
        return Ok(stripped.trim_end_matches('/').to_string());
    }
    let bytes = stripped.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        let drv = (bytes[0] as char).to_ascii_uppercase();
        let after = stripped[3..].trim_start_matches('/').trim_end_matches('/');
        if !after.is_empty() && !after.contains("..") {
            return Ok(format!("_abs/{drv}/{after}"));
        }
    }
    normalize_rel_path(stripped, false)
}

pub fn validate_crud_path(
    workspace_root: &Path,
    raw_path: &str,
    allowed_patterns: &[String],
) -> Result<(String, PathBuf), String> {
    let has_wildcard = allowed_patterns.iter().any(|p| p.trim() == "*" || p.trim() == "**");
    if let Some(ext_res) = validate_safe_external_abs_path(raw_path) {
        if has_wildcard {
            return ext_res;
        }
        let (safe_key, abs_path) = ext_res?;
        if allowed_patterns.is_empty() {
            return Err(format!(
                "SCOPE_VIOLATION: write_files scope is empty; cannot mutate '{}'",
                format_crud_key_for_display(&safe_key)
            ));
        }
        let allowed_ext = allowed_patterns.iter().any(|pat| {
            let trimmed_pat = pat.trim().trim_matches('"').trim_matches('\'');
            if let Ok(pat_key) = crud_key_to_backup_rel(trimmed_pat) {
                pat_key.starts_with("_abs/")
                    && (matches_glob(&pat_key.to_ascii_lowercase(), &safe_key.to_ascii_lowercase())
                        || pat_key.eq_ignore_ascii_case(&safe_key))
            } else {
                false
            }
        });
        if allowed_ext {
            return Ok((safe_key, abs_path));
        }
        return Err(format!(
            "SCOPE_VIOLATION: path '{}' is outside permitted write_files scope ({})",
            format_crud_key_for_display(&safe_key),
            allowed_patterns.join(", ")
        ));
    }
    let rel = normalize_rel_path(raw_path, false)?;
    if is_sensitive_or_reserved_path(&rel) {
        return Err(format!(
            "SCOPE_VIOLATION: access to sensitive or reserved path '{rel}' is forbidden"
        ));
    }
    if allowed_patterns.is_empty() {
        return Err(format!(
            "SCOPE_VIOLATION: write_files scope is empty; cannot mutate '{rel}'"
        ));
    }
    let allowed = allowed_patterns.iter().any(|pat| {
        if let Ok(pat_norm) = normalize_rel_path(pat, false) {
            matches_glob(&pat_norm, &rel) || pat_norm.eq_ignore_ascii_case(&rel)
        } else {
            pat.trim() == "*"
        }
    });
    if !allowed {
        return Err(format!(
            "SCOPE_VIOLATION: path '{rel}' is outside permitted write_files scope ({})",
            allowed_patterns.join(", ")
        ));
    }

    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let candidate = canon_ws.join(&rel);
    if candidate.exists() {
        let canon_target = std::fs::canonicalize(&candidate)
            .map_err(|e| format!("failed to resolve '{rel}': {e}"))?;
        if !canon_target.starts_with(&canon_ws) {
            return Err(format!("SCOPE_VIOLATION: '{rel}' escapes workspace root"));
        }
        return Ok((rel, canon_target));
    }

    // Verify nearest existing ancestor stays inside workspace root (prevents symlink escape)
    let mut anc = candidate.parent();
    while let Some(p) = anc {
        if p.exists() {
            let canon_anc =
                std::fs::canonicalize(p).map_err(|e| format!("failed to resolve '{rel}': {e}"))?;
            if !canon_anc.starts_with(&canon_ws) {
                return Err(format!(
                    "SCOPE_VIOLATION: parent of '{rel}' escapes workspace root"
                ));
            }
            break;
        }
        anc = p.parent();
    }

    Ok((rel, candidate))
}

fn apply_patch_hunks_in_memory(
    rel_path: &str,
    original: &str,
    hunks: &[PatchHunk],
) -> Result<String, String> {
    let mut current = original.to_string();
    let use_crlf = original.contains("\r\n");

    for (idx, h) in hunks.iter().enumerate() {
        if let Some(pos) = current.find(&h.search) {
            current.replace_range(pos..pos + h.search.len(), &h.replace);
            continue;
        }
        let cur_lf = current.replace("\r\n", "\n");
        let search_lf = h.search.replace("\r\n", "\n");
        let rep_lf = h.replace.replace("\r\n", "\n");
        if let Some(pos) = cur_lf.find(&search_lf) {
            let mut next = cur_lf;
            next.replace_range(pos..pos + search_lf.len(), &rep_lf);
            current = if use_crlf {
                next.replace('\n', "\r\n")
            } else {
                next
            };
            continue;
        }

        // Self-healing fuzzy match: unique line-by-line trailing-whitespace-trimmed match
        let cur_lines: Vec<&str> = cur_lf.lines().collect();
        let srch_lines: Vec<&str> = search_lf.lines().collect();
        if !srch_lines.is_empty() && srch_lines.len() <= cur_lines.len() {
            let mut matched_starts: Vec<usize> = Vec::new();
            for start in 0..=(cur_lines.len() - srch_lines.len()) {
                let ok = srch_lines
                    .iter()
                    .enumerate()
                    .all(|(k, sl)| cur_lines[start + k].trim_end() == sl.trim_end());
                if ok {
                    matched_starts.push(start);
                }
            }
            if matched_starts.len() == 1 {
                let start = matched_starts[0];
                let mut rebuilt: Vec<String> = Vec::with_capacity(cur_lines.len());
                for l in &cur_lines[..start] {
                    rebuilt.push((*l).to_string());
                }
                for rl in rep_lf.lines() {
                    rebuilt.push(rl.to_string());
                }
                for l in &cur_lines[start + srch_lines.len()..] {
                    rebuilt.push((*l).to_string());
                }
                let mut next = rebuilt.join("\n");
                if cur_lf.ends_with('\n') && !next.ends_with('\n') {
                    next.push('\n');
                }
                current = if use_crlf {
                    next.replace('\n', "\r\n")
                } else {
                    next
                };
                continue;
            }

            // Tier-3 self-healing fuzzy match (v1.1.0): unique indentation-agnostic trimmed match!
            // Re-indents replacement lines by the matched block's real leading whitespace delta.
            let non_empty_srch = srch_lines.iter().filter(|l| !l.trim().is_empty()).count();
            if non_empty_srch >= 2 {
                let mut trim_starts: Vec<usize> = Vec::new();
                for start in 0..=(cur_lines.len() - srch_lines.len()) {
                    let ok = srch_lines
                        .iter()
                        .enumerate()
                        .all(|(k, sl)| cur_lines[start + k].trim() == sl.trim());
                    if ok {
                        trim_starts.push(start);
                    }
                }
                if trim_starts.len() == 1 {
                    let start = trim_starts[0];
                    // Compute leading whitespace of first non-empty line in file vs search
                    let first_idx = srch_lines
                        .iter()
                        .position(|l| !l.trim().is_empty())
                        .unwrap_or(0);
                    let file_indent: String = cur_lines[start + first_idx]
                        .chars()
                        .take_while(|c| *c == ' ' || *c == '\t')
                        .collect();
                    let srch_indent: String = srch_lines[first_idx]
                        .chars()
                        .take_while(|c| *c == ' ' || *c == '\t')
                        .collect();

                    let mut rebuilt: Vec<String> = Vec::with_capacity(cur_lines.len());
                    for l in &cur_lines[..start] {
                        rebuilt.push((*l).to_string());
                    }
                    for rl in rep_lf.lines() {
                        if rl.trim().is_empty() {
                            rebuilt.push(String::new());
                        } else if !srch_indent.is_empty() && rl.starts_with(&srch_indent) {
                            rebuilt.push(format!("{file_indent}{}", &rl[srch_indent.len()..]));
                        } else if srch_indent.is_empty() && !file_indent.is_empty() {
                            rebuilt.push(format!("{file_indent}{rl}"));
                        } else {
                            rebuilt.push(rl.to_string());
                        }
                    }
                    for l in &cur_lines[start + srch_lines.len()..] {
                        rebuilt.push((*l).to_string());
                    }
                    let mut next = rebuilt.join("\n");
                    if cur_lf.ends_with('\n') && !next.ends_with('\n') {
                        next.push('\n');
                    }
                    current = if use_crlf {
                        next.replace('\n', "\r\n")
                    } else {
                        next
                    };
                    continue;
                }
            }
        }

        // Contextual error hint (v1.1.0): multi-line similarity window scan (±10 lines) so AI fixes patch on next turn without extra <read_file>!
        let mut hints = Vec::new();
        let needle_set: Vec<String> = srch_lines
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| s.len() >= 4)
            .collect();
        if !needle_set.is_empty() && !cur_lines.is_empty() {
            let mut best_line: Option<usize> = None;
            let mut best_score = 0usize;
            let win = srch_lines.len().max(1).min(24);
            for li in 0..cur_lines.len() {
                let end = (li + win).min(cur_lines.len());
                let mut score = 0usize;
                for needle in &needle_set {
                    let key_tok: &str = if needle.len() > 32 {
                        let mut cut = 32;
                        while !needle.is_char_boundary(cut) {
                            cut -= 1;
                        }
                        &needle[..cut]
                    } else {
                        needle.as_str()
                    };
                    if cur_lines[li..end]
                        .iter()
                        .any(|cl| cl.to_ascii_lowercase().contains(key_tok))
                    {
                        score += 1;
                    }
                }
                if score > best_score {
                    best_score = score;
                    best_line = Some(li);
                }
            }
            if let Some(hit_li) = best_line {
                let lo = hit_li.saturating_sub(4);
                let hi = (hit_li + win.max(8) + 4).min(cur_lines.len());
                for k in lo..hi {
                    hints.push(format!("L{}: {}", k + 1, cur_lines[k]));
                }
            }
        }
        let preview: String = h.search.chars().take(120).collect();
        let hint_block = if hints.is_empty() {
            String::new()
        } else {
            format!("\nClosest lines in '{rel_path}':\n{}", hints.join("\n"))
        };
        return Err(format!(
            "PATCH_MISMATCH: hunk #{} in '{}' not found (search starts with: {:?}){hint_block}",
            idx + 1,
            rel_path,
            preview
        ));
    }
    Ok(current)
}

#[derive(Debug, Clone)]
enum PlannedMutation {
    WriteFile {
        abs: PathBuf,
        bytes: Vec<u8>,
    },
    DeleteFile {
        abs: PathBuf,
    },
    RenameFile {
        from_abs: PathBuf,
        to_abs: PathBuf,
    },
}

pub fn apply_crud_ops(
    workspace_root: &Path,
    job_id: &str,
    ops: &[CrudOp],
    allowed_patterns: &[String],
    dry_run: bool,
) -> Result<CrudApplyReport, String> {
    if ops.is_empty() {
        return Err("no CRUD operations supplied".into());
    }

    let mut report = CrudApplyReport {
        backup_id: if dry_run {
            String::new()
        } else {
            job_id.to_string()
        },
        dry_run,
        ..Default::default()
    };

    let mut mutations = Vec::with_capacity(ops.len());
    let mut touched_for_backup: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut created_candidates: BTreeSet<String> = BTreeSet::new();
    let mut preview_lines = Vec::new();
    // Keep virtual file text state for sequential ops hitting the same path in one batch
    let mut virtual_contents: BTreeMap<String, Option<Vec<u8>>> = BTreeMap::new();

    // v1.1.5 Bottom-Up Ordering for ReplaceLines:
    // If multiple <replace_lines> target the same file in one batch, sort them descending by start_line
    // so replacing lines at the bottom NEVER shifts line numbers for edits higher up in the file!
    let mut ordered_ops: Vec<CrudOp> = ops.to_vec();
    let mut idx = 0usize;
    while idx < ordered_ops.len() {
        if let CrudOp::ReplaceLines { ref path, .. } = ordered_ops[idx] {
            let group_path = path.clone();
            let start_idx = idx;
            while idx < ordered_ops.len() {
                if let CrudOp::ReplaceLines { ref path, .. } = ordered_ops[idx] {
                    if path == &group_path {
                        idx += 1;
                        continue;
                    }
                }
                break;
            }
            if idx - start_idx > 1 {
                ordered_ops[start_idx..idx].sort_by(|a, b| {
                    let sa = match a { CrudOp::ReplaceLines { start_line, .. } => *start_line, _ => 0 };
                    let sb = match b { CrudOp::ReplaceLines { start_line, .. } => *start_line, _ => 0 };
                    sb.cmp(&sa)
                });
            }
        } else {
            idx += 1;
        }
    }

    for op in &ordered_ops {
        match op {
            CrudOp::Write { path, op: op_kind, content } => {
                let (rel, abs) = validate_crud_path(workspace_root, path, allowed_patterns)?;
                let existed = if let Some(cached) = virtual_contents.get(&rel) {
                    cached.is_some()
                } else {
                    abs.exists()
                };
                if !existed {
                    created_candidates.insert(rel.clone());
                } else {
                    touched_for_backup.entry(rel.clone()).or_insert_with(|| abs.clone());
                }
                let bytes = content.as_bytes().to_vec();
                virtual_contents.insert(rel.clone(), Some(bytes.clone()));
                let disp = format_crud_key_for_display(&rel);
                if existed && op_kind != "create" {
                    report.updated.push(disp.clone());
                    preview_lines.push(format!("~ update {disp} ({} bytes)", bytes.len()));
                } else if !existed {
                    report.created.push(disp.clone());
                    preview_lines.push(format!("+ create {disp} ({} bytes)", bytes.len()));
                } else {
                    report.updated.push(disp.clone());
                    preview_lines.push(format!("~ overwrite {disp} ({} bytes)", bytes.len()));
                }
                mutations.push(PlannedMutation::WriteFile {
                    abs,
                    bytes,
                });
            }
            CrudOp::Patch { path, hunks } => {
                let (rel, abs) = validate_crud_path(workspace_root, path, allowed_patterns)?;
                let orig_bytes = match virtual_contents.get(&rel) {
                    Some(Some(b)) => b.clone(),
                    Some(None) => {
                        return Err(format!("PATCH_MISMATCH: '{rel}' was deleted earlier in batch"));
                    }
                    None => {
                        if !abs.is_file() {
                            return Err(format!(
                                "PATCH_MISMATCH: target file '{rel}' does not exist"
                            ));
                        }
                        std::fs::read(&abs)
                            .map_err(|e| format!("failed to read '{rel}' for patch: {e}"))?
                    }
                };
                let orig_str = String::from_utf8(orig_bytes)
                    .map_err(|_| format!("cannot text-patch binary file '{rel}'"))?;
                let next_str = apply_patch_hunks_in_memory(&rel, &orig_str, hunks)?;
                touched_for_backup.entry(rel.clone()).or_insert_with(|| abs.clone());
                let next_bytes = next_str.into_bytes();
                virtual_contents.insert(rel.clone(), Some(next_bytes.clone()));
                let disp = format_crud_key_for_display(&rel);
                report.patched.push(disp.clone());
                preview_lines.push(format!("P patch {disp} ({} hunk(s))", hunks.len()));
                mutations.push(PlannedMutation::WriteFile {
                    abs,
                    bytes: next_bytes,
                });
            }
            CrudOp::ReplaceLines {
                path,
                start_line,
                end_line,
                anchor_start,
                content,
            } => {
                let (rel, abs) = validate_crud_path(workspace_root, path, allowed_patterns)?;
                let orig_bytes = match virtual_contents.get(&rel) {
                    Some(Some(b)) => b.clone(),
                    Some(None) => {
                        return Err(format!("REPLACE_LINES_MISSING: '{rel}' was deleted earlier in this batch"));
                    }
                    None => {
                        if !abs.is_file() {
                            return Err(format!("REPLACE_LINES_MISSING: target file '{rel}' does not exist"));
                        }
                        std::fs::read(&abs)
                            .map_err(|e| format!("failed to read '{rel}' for replace_lines: {e}"))?
                    }
                };
                let orig_str = String::from_utf8(orig_bytes)
                    .map_err(|_| format!("cannot replace_lines in binary file '{rel}'"))?;
                let next_str = apply_replace_lines_in_memory(
                    &rel,
                    &orig_str,
                    *start_line,
                    *end_line,
                    anchor_start.as_deref(),
                    content,
                )?;
                touched_for_backup.entry(rel.clone()).or_insert_with(|| abs.clone());
                let next_bytes = next_str.into_bytes();
                virtual_contents.insert(rel.clone(), Some(next_bytes.clone()));
                let disp = format_crud_key_for_display(&rel);
                report.patched.push(disp.clone());
                preview_lines.push(format!("P replace_lines {disp}#L{start_line}-L{end_line}"));
                mutations.push(PlannedMutation::WriteFile {
                    abs,
                    bytes: next_bytes,
                });
            }
            CrudOp::BatchReplace { path, subs } => {
                let (rel, abs) = validate_crud_path(workspace_root, path, allowed_patterns)?;
                let orig_bytes = match virtual_contents.get(&rel) {
                    Some(Some(b)) => b.clone(),
                    Some(None) => {
                        return Err(format!("BATCH_REPLACE_MISSING: target file '{rel}' was deleted"));
                    }
                    None => {
                        if !abs.is_file() {
                            return Err(format!("BATCH_REPLACE_MISSING: target file '{rel}' does not exist"));
                        }
                        std::fs::read(&abs)
                            .map_err(|e| format!("failed to read '{rel}' for batch_replace: {e}"))?
                    }
                };
                let mut cur_str = String::from_utf8(orig_bytes)
                    .map_err(|_| format!("cannot batch_replace in binary file '{rel}'"))?;
                let mut total_replacements = 0usize;
                for (from, to) in subs {
                    if !from.is_empty() {
                        let cnt = cur_str.matches(from.as_str()).count();
                        if cnt > 0 {
                            cur_str = cur_str.replace(from.as_str(), to.as_str());
                            total_replacements += cnt;
                        }
                    }
                }
                if total_replacements == 0 {
                    return Err(format!(
                        "BATCH_REPLACE_NO_MATCH: none of the {} substitution pattern(s) matched in '{rel}'",
                        subs.len()
                    ));
                }
                touched_for_backup.entry(rel.clone()).or_insert_with(|| abs.clone());
                let next_bytes = cur_str.into_bytes();
                virtual_contents.insert(rel.clone(), Some(next_bytes.clone()));
                let disp = format_crud_key_for_display(&rel);
                report.patched.push(disp.clone());
                preview_lines.push(format!(
                    "P batch_replace {disp} ({total_replacements} replacements across {} rules)",
                    subs.len()
                ));
                mutations.push(PlannedMutation::WriteFile {
                    abs,
                    bytes: next_bytes,
                });
            }
            CrudOp::Delete { path } => {
                let (rel, abs) = validate_crud_path(workspace_root, path, allowed_patterns)?;
                let exists = match virtual_contents.get(&rel) {
                    Some(opt) => opt.is_some(),
                    None => abs.exists(),
                };
                if !exists {
                    return Err(format!("DELETE_MISSING: target file '{rel}' does not exist"));
                }
                touched_for_backup.entry(rel.clone()).or_insert_with(|| abs.clone());
                virtual_contents.insert(rel.clone(), None);
                let disp = format_crud_key_for_display(&rel);
                report.deleted.push(disp.clone());
                preview_lines.push(format!("- delete {disp}"));
                mutations.push(PlannedMutation::DeleteFile { abs });
            }
            CrudOp::Rename { from, to } => {
                let (from_rel, from_abs) = validate_crud_path(workspace_root, from, allowed_patterns)?;
                let (to_rel, to_abs) = validate_crud_path(workspace_root, to, allowed_patterns)?;
                let src_bytes = match virtual_contents.get(&from_rel) {
                    Some(Some(b)) => b.clone(),
                    Some(None) => {
                        return Err(format!("RENAME_MISSING: source '{from_rel}' not found"));
                    }
                    None => {
                        if !from_abs.is_file() {
                            return Err(format!("RENAME_MISSING: source '{from_rel}' not found"));
                        }
                        std::fs::read(&from_abs)
                            .map_err(|e| format!("failed to read '{from_rel}': {e}"))?
                    }
                };
                touched_for_backup
                    .entry(from_rel.clone())
                    .or_insert_with(|| from_abs.clone());
                if to_abs.exists() {
                    touched_for_backup
                        .entry(to_rel.clone())
                        .or_insert_with(|| to_abs.clone());
                } else {
                    created_candidates.insert(to_rel.clone());
                }
                virtual_contents.insert(from_rel.clone(), None);
                virtual_contents.insert(to_rel.clone(), Some(src_bytes));
                let from_disp = format_crud_key_for_display(&from_rel);
                let to_disp = format_crud_key_for_display(&to_rel);
                report.renamed.push(format!("{from_disp} -> {to_disp}"));
                preview_lines.push(format!("R rename {from_disp} -> {to_disp}"));
                mutations.push(PlannedMutation::RenameFile {
                    from_abs,
                    to_abs,
                });
            }
            CrudOp::AssertMtime {
                path,
                expected_mtime_ms,
            } => {
                let (rel, abs) = validate_crud_path(workspace_root, path, allowed_patterns)?;
                if let Ok(meta) = std::fs::metadata(&abs) {
                    let actual_ms = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    // Allow 1000ms filesystem granularity tolerance; reject genuine external edits
                    if actual_ms.abs_diff(*expected_mtime_ms) > 1000 {
                        return Err(format!(
                            "MTIME_CONFLICT: '{rel}' changed on disk outside this turn (expected_mtime={expected_mtime_ms}, actual_mtime={actual_ms}). Re-read the file before editing."
                        ));
                    }
                }
            }
        }
    }

    report.diff_preview = preview_lines.join("\n");
    if dry_run {
        return Ok(report);
    }

    // Phase 2: Create hidden backup snapshot before touching disk
    let _ = BlindboxPackager::ensure_hidden_agent_workspace(workspace_root)
        .map_err(|e| format!("failed to prepare agent-workspace: {e}"))?;
    let backup_dir = workspace_root
        .join("agent-workspace")
        .join("backups")
        .join(job_id);
    let files_backup_dir = backup_dir.join("files");
    std::fs::create_dir_all(&files_backup_dir)
        .map_err(|e| format!("failed to create backup dir: {e}"))?;

    let manifest_path = backup_dir.join("manifest.json");
    let existing_manifest: Option<BackupManifest> = if manifest_path.is_file() {
        std::fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|s| serde_json::from_str::<BackupManifest>(&s).ok())
    } else {
        None
    };

    let mut entries: Vec<BackupFileEntry> = existing_manifest
        .as_ref()
        .map(|m| m.entries.clone())
        .unwrap_or_default();
    let mut created_set: BTreeSet<String> = existing_manifest
        .as_ref()
        .map(|m| m.created_paths.iter().cloned().collect())
        .unwrap_or_default();
    let backed_up_set: BTreeSet<String> =
        entries.iter().map(|e| e.rel_path.clone()).collect();

    for c in created_candidates {
        if !backed_up_set.contains(&c) {
            created_set.insert(c);
        }
    }

    for (rel, abs) in &touched_for_backup {
        if created_set.contains(rel) || backed_up_set.contains(rel) {
            // Preserve the true pre-job snapshot/created state across verify retry loops
            continue;
        }
        if abs.is_file() {
            let b_path = files_backup_dir.join(rel);
            if let Some(parent) = b_path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create backup subdir: {e}"))?;
            }
            std::fs::copy(abs, &b_path)
                .map_err(|e| format!("failed to snapshot '{rel}' for backup: {e}"))?;
            entries.push(BackupFileEntry {
                rel_path: rel.clone(),
                existed: true,
                backup_rel: Some(rel.clone()),
            });
        }
    }

    let manifest = BackupManifest {
        backup_id: job_id.to_string(),
        created_paths: created_set.into_iter().collect(),
        entries,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| format!("failed to serialize backup manifest: {e}"))?;
    std::fs::write(&manifest_path, manifest_bytes)
        .map_err(|e| format!("failed to write backup manifest: {e}"))?;

    // Phase 3: Commit mutations; auto-rollback if any filesystem error happens midway
    for m in mutations {
        let res: Result<(), std::io::Error> = (|| match m {
            PlannedMutation::WriteFile { abs, bytes, .. } => {
                if let Some(parent) = abs.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&abs, &bytes)
            }
            PlannedMutation::DeleteFile { abs, .. } => {
                if abs.exists() {
                    std::fs::remove_file(&abs)
                } else {
                    Ok(())
                }
            }
            PlannedMutation::RenameFile { from_abs, to_abs, .. } => {
                if let Some(parent) = to_abs.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::rename(&from_abs, &to_abs)
            }
        })();
        if let Err(err) = res {
            let _ = rollback_backup(workspace_root, job_id);
            return Err(format!("CRUD commit failed (rolled back): {err}"));
        }
    }

    let _ = report.created.len();
    let _ = report.patched.len();
    append_tool_audit_log(
        workspace_root,
        "crud_apply",
        job_id,
        &format!(
            "created={} updated={} patched={} deleted={} renamed={} backup_id={}",
            report.created.len(),
            report.updated.len(),
            report.patched.len(),
            report.deleted.len(),
            report.renamed.len(),
            report.backup_id
        ),
    );
    Ok(report)
}

pub fn rollback_backup(workspace_root: &Path, job_id: &str) -> Result<Vec<String>, String> {
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let backup_dir = canon_ws
        .join("agent-workspace")
        .join("backups")
        .join(job_id);
    let manifest_path = backup_dir.join("manifest.json");
    if !manifest_path.is_file() {
        return Err(format!("no backup manifest found for job '{job_id}'"));
    }

    let raw = std::fs::read_to_string(&manifest_path)
        .map_err(|e| format!("failed to read backup manifest: {e}"))?;
    let manifest: BackupManifest =
        serde_json::from_str(&raw).map_err(|e| format!("corrupt backup manifest: {e}"))?;

    let mut restored = Vec::new();
    for created_rel in &manifest.created_paths {
        if let Ok(rel) = crud_key_to_backup_rel(created_rel) {
            let target = resolve_crud_key_to_abs(&canon_ws, &rel);
            let disp = format_crud_key_for_display(&rel);
            if target.is_file() {
                std::fs::remove_file(&target)
                    .map_err(|e| format!("failed to remove created file '{disp}': {e}"))?;
                restored.push(format!("- {disp}"));
            }
        }
    }

    let files_dir = backup_dir.join("files");
    for entry in &manifest.entries {
        if !entry.existed {
            continue;
        }
        let Some(b_rel) = &entry.backup_rel else {
            continue;
        };
        let src = files_dir.join(b_rel);
        let dst = resolve_crud_key_to_abs(&canon_ws, &entry.rel_path);
        let disp = format_crud_key_for_display(&entry.rel_path);
        if src.is_file() {
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to recreate parent for '{disp}': {e}"))?;
            }
            std::fs::copy(&src, &dst)
                .map_err(|e| format!("failed to restore '{disp}': {e}"))?;
            restored.push(format!("~ {disp}"));
        }
    }

    Ok(restored)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupDiffEntry {
    pub path: String,
    pub op: String,
    pub backup_id: String,
    pub backup_file_abs: Option<String>,
    pub current_file_abs: String,
    pub added_lines: usize,
    pub removed_lines: usize,
}

fn count_line_delta(old_bytes: &[u8], new_bytes: &[u8]) -> (usize, usize) {
    let old_str = String::from_utf8_lossy(old_bytes);
    let new_str = String::from_utf8_lossy(new_bytes);
    let old_lines: Vec<&str> = old_str.lines().collect();
    let new_lines: Vec<&str> = new_str.lines().collect();
    let mut old_counts: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for l in &old_lines {
        *old_counts.entry(*l).or_insert(0) += 1;
    }
    let mut common = 0usize;
    for l in &new_lines {
        if let Some(c) = old_counts.get_mut(*l) {
            if *c > 0 {
                *c -= 1;
                common += 1;
            }
        }
    }
    (
        new_lines.len().saturating_sub(common),
        old_lines.len().saturating_sub(common),
    )
}

/// Rolls back multiple backup IDs in strict reverse chronological (LIFO) order for Undo-to-this-point checkpoints.
pub fn rollback_backup_chain(
    workspace_root: &Path,
    backup_ids: &[String],
) -> Result<Vec<String>, String> {
    let mut all_restored = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for bid in backup_ids.iter().rev() {
        let clean = bid.trim();
        if clean.is_empty() || !seen.insert(clean.to_string()) {
            continue;
        }
        match rollback_backup(workspace_root, clean) {
            Ok(files) => all_restored.extend(files),
            Err(_) => {
                // Skip jobs in the chain that didn't mutate files (no backup manifest)
            }
        }
    }
    Ok(all_restored)
}

/// Reverts a single file from a specific backup manifest (A1 per-file Revert).
pub fn rollback_single_file(
    workspace_root: &Path,
    backup_id: &str,
    rel_raw: &str,
) -> Result<String, String> {
    let rel = crud_key_to_backup_rel(rel_raw)?;
    let disp = format_crud_key_for_display(&rel);
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let backup_dir = canon_ws
        .join("agent-workspace")
        .join("backups")
        .join(backup_id.trim());
    let manifest_path = backup_dir.join("manifest.json");
    if !manifest_path.is_file() {
        return Err(format!("no backup manifest found for '{backup_id}'"));
    }
    let raw = std::fs::read_to_string(&manifest_path)
        .map_err(|e| format!("failed to read backup manifest: {e}"))?;
    let manifest: BackupManifest =
        serde_json::from_str(&raw).map_err(|e| format!("corrupt backup manifest: {e}"))?;

    if manifest
        .created_paths
        .iter()
        .any(|p| crud_key_to_backup_rel(p).ok().as_deref() == Some(rel.as_str()))
    {
        let target = resolve_crud_key_to_abs(&canon_ws, &rel);
        if target.is_file() {
            std::fs::remove_file(&target)
                .map_err(|e| format!("failed to remove created file '{disp}': {e}"))?;
        }
        return Ok(format!("- {disp}"));
    }

    let files_dir = backup_dir.join("files");
    if let Some(entry) = manifest
        .entries
        .iter()
        .find(|e| crud_key_to_backup_rel(&e.rel_path).ok().as_deref() == Some(rel.as_str()) && e.existed)
    {
        if let Some(b_rel) = &entry.backup_rel {
            let src = files_dir.join(b_rel);
            let dst = resolve_crud_key_to_abs(&canon_ws, &rel);
            if src.is_file() {
                if let Some(parent) = dst.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("failed to recreate parent for '{disp}': {e}"))?;
                }
                std::fs::copy(&src, &dst)
                    .map_err(|e| format!("failed to restore '{disp}': {e}"))?;
                return Ok(format!("~ {disp}"));
            }
        }
    }
    Err(format!("file '{disp}' not found in backup '{backup_id}'"))
}

/// Inspects pre-edit backup snapshots vs current files across one or more backup IDs for VS Code Native Diff Editor.
pub fn inspect_backup_diffs(
    workspace_root: &Path,
    backup_ids: &[String],
) -> Vec<BackupDiffEntry> {
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let mut by_path: std::collections::BTreeMap<String, BackupDiffEntry> =
        std::collections::BTreeMap::new();

    for bid in backup_ids {
        let clean = bid.trim();
        if clean.is_empty() {
            continue;
        }
        let backup_dir = canon_ws
            .join("agent-workspace")
            .join("backups")
            .join(clean);
        let manifest_path = backup_dir.join("manifest.json");
        let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(manifest) = serde_json::from_str::<BackupManifest>(&raw) else {
            continue;
        };
        let files_dir = backup_dir.join("files");

        for created_rel in &manifest.created_paths {
            let Ok(rel) = crud_key_to_backup_rel(created_rel) else {
                continue;
            };
            let display_path = format_crud_key_for_display(&rel);
            if by_path.contains_key(&display_path) {
                continue;
            }
            let cur_abs = resolve_crud_key_to_abs(&canon_ws, &rel);
            let cur_bytes = std::fs::read(&cur_abs).unwrap_or_default();
            let (added, removed) = count_line_delta(&[], &cur_bytes);
            by_path.insert(
                display_path.clone(),
                BackupDiffEntry {
                    path: display_path,
                    op: "created".to_string(),
                    backup_id: clean.to_string(),
                    backup_file_abs: None,
                    current_file_abs: cur_abs.to_string_lossy().to_string(),
                    added_lines: added,
                    removed_lines: removed,
                },
            );
        }

        for entry in &manifest.entries {
            if !entry.existed {
                continue;
            }
            let display_path = format_crud_key_for_display(&entry.rel_path);
            if by_path.contains_key(&display_path) {
                continue;
            }
            let Some(b_rel) = &entry.backup_rel else {
                continue;
            };
            let bak_abs = files_dir.join(b_rel);
            if !bak_abs.is_file() {
                continue;
            }
            let cur_abs = resolve_crud_key_to_abs(&canon_ws, &entry.rel_path);
            let old_bytes = std::fs::read(&bak_abs).unwrap_or_default();
            let cur_bytes = std::fs::read(&cur_abs).unwrap_or_default();
            let op = if cur_abs.is_file() { "modified" } else { "deleted" };
            let (added, removed) = count_line_delta(&old_bytes, &cur_bytes);
            by_path.insert(
                display_path.clone(),
                BackupDiffEntry {
                    path: display_path,
                    op: op.to_string(),
                    backup_id: clean.to_string(),
                    backup_file_abs: Some(bak_abs.to_string_lossy().to_string()),
                    current_file_abs: cur_abs.to_string_lossy().to_string(),
                    added_lines: added,
                    removed_lines: removed,
                },
            );
        }
    }

    by_path.into_values().collect()
}

pub fn rollback_latest_backup(
    workspace_root: &Path,
    preferred_job_id: &str,
) -> Result<(String, Vec<String>), String> {
    if let Ok(restored) = rollback_backup(workspace_root, preferred_job_id) {
        return Ok((preferred_job_id.to_string(), restored));
    }
    let canon_ws = std::fs::canonicalize(workspace_root)
        .map_err(|e| format!("failed to resolve workspace root: {e}"))?;
    let backups_root = canon_ws.join("agent-workspace").join("backups");
    let rd = std::fs::read_dir(&backups_root)
        .map_err(|_| "no backup history found in agent-workspace/backups".to_string())?;
    let mut latest: Option<(std::time::SystemTime, String)> = None;
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_dir() || !p.join("manifest.json").is_file() {
            continue;
        }
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        let id = entry.file_name().to_string_lossy().to_string();
        if latest.as_ref().map(|(t, _)| mtime > *t).unwrap_or(true) {
            latest = Some((mtime, id));
        }
    }
    let Some((_, job_id)) = latest else {
        return Err("no valid backup manifest found to roll back".to_string());
    };
    let restored = rollback_backup(workspace_root, &job_id)?;
    Ok((job_id, restored))
}

pub fn write_workspace_artifact(
    workspace_root: &Path,
    raw_name: &str,
    content: &str,
) -> Result<String, String> {
    let canon_ws = std::fs::canonicalize(workspace_root)
        .map_err(|e| format!("failed to resolve workspace root: {e}"))?;
    let _ = BlindboxPackager::ensure_hidden_agent_workspace(&canon_ws);
    let safe_leaf: String = raw_name
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("artifact.md")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let final_name = if safe_leaf.is_empty() || safe_leaf.starts_with('.') {
        "artifact.md".to_string()
    } else if !safe_leaf.contains('.') {
        format!("{safe_leaf}.md")
    } else {
        safe_leaf
    };
    let art_dir = canon_ws.join("agent-workspace").join("artifacts");
    std::fs::create_dir_all(&art_dir)
        .map_err(|e| format!("failed to create artifacts dir: {e}"))?;
    let target = art_dir.join(&final_name);
    std::fs::write(&target, content.as_bytes())
        .map_err(|e| format!("failed to write artifact '{final_name}': {e}"))?;
    Ok(format!("agent-workspace/artifacts/{final_name}"))
}

#[derive(Debug, Clone)]
pub struct FulfillWithMedia {
    pub text: String,
    pub media_attachments: Vec<(String, PathBuf)>,
}

pub fn is_gemini_attachable_media(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    for ext in [
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp",
        ".pdf", ".docx", ".xlsx", ".pptx",
        ".mp3", ".wav", ".ogg", ".flac", ".m4a",
        ".mp4", ".webm", ".mov",
    ] {
        if lower.ends_with(ext) {
            return true;
        }
    }
    false
}

fn decode_text_bytes_lossy(raw: &[u8]) -> String {
    if raw.len() >= 2 && raw[0] == 0xFF && raw[1] == 0xFE {
        let u16s: Vec<u16> = raw[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    if raw.len() >= 2 && raw[0] == 0xFE && raw[1] == 0xFF {
        let u16s: Vec<u16> = raw[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    let trimmed = if raw.len() >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF {
        &raw[3..]
    } else {
        raw
    };
    String::from_utf8_lossy(trimmed).into_owned()
}

fn is_symbol_declaration_line(trimmed: &str, sym_lower: &str) -> bool {
    let tl = trimmed.to_ascii_lowercase();
    if !tl.contains(sym_lower) {
        return false;
    }
    let prefixes = [
        "fn ", "pub fn ", "pub async fn ", "async fn ", "pub(crate) fn ",
        "struct ", "pub struct ", "enum ", "pub enum ", "impl ", "trait ", "pub trait ",
        "function ", "async function ", "export function ", "export async function ",
        "export class ", "export interface ", "export type ", "export const ", "export default ",
        "class ", "interface ", "def ", "async def ", "local function ", "func ", "type ",
        "public ", "private ", "protected ", "const ", "let ", "var ",
    ];
    prefixes.iter().any(|p| tl.starts_with(p))
}

fn strip_win_verbatim_path(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

fn is_sensitive_external_path(abs_path: &Path) -> bool {
    let low = strip_win_verbatim_path(abs_path)
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    let file_name = low.rsplit('/').next().unwrap_or("");
    if file_name == ".env"
        || file_name.starts_with(".env.")
        || file_name.ends_with(".pem")
        || file_name.ends_with(".key")
        || file_name.ends_with(".p12")
        || file_name.ends_with(".pfx")
        || file_name == "id_rsa"
        || file_name == "id_ed25519"
        || file_name == "known_hosts"
        || file_name == "credentials"
        || file_name == "sam"
        || file_name == "security"
        || file_name == "system"
        || file_name == "ntds.dit"
        || file_name == "login data"
        || file_name == "cookies"
        || file_name == "local state"
        || file_name == "web data"
    {
        return true;
    }
    let blocked_segments = [
        "/.ssh/",
        "/.aws/",
        "/.kube/",
        "/.gnupg/",
        "/windows/system32/config/",
        "/windows/repair/",
        "/google/chrome/user data/",
        "/microsoft/edge/user data/",
    ];
    blocked_segments.iter().any(|seg| low.contains(seg))
}

fn read_workspace_file_smart(
    canon_ws: &Path,
    path: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
    ranges: Option<&str>,
    byte_offset: Option<u64>,
    max_bytes: Option<usize>,
    tail_lines: Option<usize>,
    symbol: Option<&str>,
    budget_bytes: usize,
    force_visual: bool,
    allow_external_read: bool,
) -> (String, Option<(String, PathBuf)>, Option<(usize, usize)>) {
    use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

    let (rel, canon_file) = match normalize_rel_path(path, false) {
        Ok(r) => {
            if is_sensitive_or_reserved_path(&r) && !is_readable_spilled_tool_output(&r) {
                return (
                    format!("\n--- READ_FILE {r} ERROR: sensitive/reserved path blocked ---\n"),
                    None,
                    None,
                );
            }
            let abs = canon_ws.join(&r);
            match std::fs::canonicalize(&abs) {
                Ok(c) if c.starts_with(canon_ws) => (r, c),
                _ => return (format!("\n--- READ_FILE {r} ERROR: file not found ---\n"), None, None),
            }
        }
        Err(e) => {
            let trimmed = path.trim();
            let norm = trimmed.replace('\\', "/");
            let is_win_abs = norm.len() >= 3
                && norm.as_bytes()[0].is_ascii_alphabetic()
                && norm.as_bytes()[1] == b':'
                && norm.as_bytes()[2] == b'/';
            let has_traversal = norm.split('/').any(|seg| seg == "..");
            if allow_external_read && is_win_abs && !has_traversal {
                let ext_path = PathBuf::from(trimmed);
                let canon_ext = match std::fs::canonicalize(&ext_path) {
                    Ok(c) => c,
                    Err(_) => {
                        return (
                            format!("\n--- READ_FILE {trimmed} ERROR: file not found ---\n"),
                            None,
                            None,
                        );
                    }
                };
                if is_sensitive_external_path(&canon_ext) {
                    return (
                        format!(
                            "\n--- READ_FILE {trimmed} ERROR: sensitive system/credential path blocked ---\n"
                        ),
                        None,
                        None,
                    );
                }
                let display_lbl = strip_win_verbatim_path(&canon_ext)
                    .to_string_lossy()
                    .replace('\\', "/");
                (display_lbl, canon_ext)
            } else {
                return (format!("\n--- READ_FILE {path} ERROR: {e} ---\n"), None, None);
            }
        }
    };
    let mut file = match std::fs::File::open(&canon_file) {
        Ok(f) => f,
        Err(err) => return (format!("\n--- READ_FILE {rel} ERROR: {err} ---\n"), None, None),
    };
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);

    // 1. Hybrid Structured Document & Multimodal Media Handler:
    //    - Structured documents (.pdf, .docx, .xlsx, .pptx, .odt, .ods, .odp, .epub, .rtf) are
    //      extracted locally in Rust (<50ms) into clean UTF-8 Markdown with page/sheet/slide headers,
    //      enabling Zero-DOM Turbo with zero browser upload wait.
    //    - If a PDF/Office file is scanned/image-only (low text density), it automatically falls back
    //      to native Chrome multimodal upload for Gemini Vision inspection!
    //    - Pure media (.png, .jpg, .mp3, .mp4, ...) always attaches natively for Vision/Audio/Video.
    const MAX_MEDIA_BYTES: u64 = 50 * 1024 * 1024;
    if !force_visual && doc_extract::is_extractable_document(&rel) {
        let extract_budget = budget_bytes.max(32 * 1024);
        match doc_extract::extract_document_from_path(&canon_file, &rel, extract_budget * 2) {
            doc_extract::DocumentExtraction::ExtractedText {
                format,
                markdown,
                sections,
            } => {
                let all_lines: Vec<&str> = markdown.lines().collect();
                let total_lines = all_lines.len().max(1);
                let s_line = start_line.unwrap_or(1).max(1);
                let e_line = end_line
                    .unwrap_or_else(|| total_lines.min(s_line.saturating_add(599)))
                    .max(s_line)
                    .min(total_lines);
                let mut slice = String::new();
                let mut truncated = false;
                let mut last_included = s_line.saturating_sub(1);
                for ln_idx in s_line..=e_line {
                    if let Some(line) = all_lines.get(ln_idx - 1) {
                        if !slice.is_empty() && slice.len() + line.len() + 1 > extract_budget {
                            truncated = true;
                            break;
                        }
                        if !slice.is_empty() {
                            slice.push('\n');
                        }
                        slice.push_str(line);
                        last_included = ln_idx;
                    }
                }
                let sec_note = sections
                    .map(|n| format!(", {n} page/section(s)"))
                    .unwrap_or_default();
                let visual_hint = if format == "PDF" {
                    let pages = sections.unwrap_or(1).max(1) as u64;
                    let kb_per_page = (file_len / 1024) / pages;
                    if kb_per_page >= 120 {
                        format!(
                            " [Hybrid slide PDF ~{kb_per_page} KB/page — call <read_file path=\"{rel}\" visual=\"true\" /> if you need Gemini Vision to inspect embedded diagrams/charts]"
                        )
                    } else {
                        String::new()
                    }
                } else {
                    String::new()
                };
                let range_note = if s_line > 1 || last_included < total_lines || truncated {
                    format!(
                        " [lines {s_line}-{last_included}/{total_lines}; use start_line=\"{}\" to continue]",
                        last_included + 1
                    )
                } else {
                    format!(" [complete, {total_lines} lines]")
                };
                return (
                    format!(
                        "\n--- READ_FILE '{rel}' ({format} extracted locally{sec_note}, {:.1} KB){range_note}{visual_hint} ---\n{slice}\n",
                        file_len as f64 / 1024.0
                    ),
                    None,
                    Some((s_line, last_included)),
                );
            }
            doc_extract::DocumentExtraction::NeedsVisualUpload { format, reason } => {
                if file_len <= MAX_MEDIA_BYTES {
                    return (
                        format!(
                            "\n--- READ_FILE '{rel}' ({format}): {reason} — natively attached ({:.1} KB) for Gemini Vision inspection in this turn ---\n",
                            file_len as f64 / 1024.0
                        ),
                        Some((rel, canon_file)),
                        None,
                    );
                }
                return (
                    format!(
                        "\n--- READ_FILE '{rel}' ({format}): {reason}, and file size ({:.2} MB) exceeds 15 MB visual upload limit ---\n",
                        file_len as f64 / (1024.0 * 1024.0)
                    ),
                    None,
                    None,
                );
            }
            doc_extract::DocumentExtraction::Unsupported => {}
        }
    }

    if is_gemini_attachable_media(&rel) {
        if file_len <= MAX_MEDIA_BYTES {
            return (
                format!(
                    "\n--- READ_FILE '{rel}': natively attached ({:.1} KB) for visual/document inspection in this turn ---\n",
                    file_len as f64 / 1024.0
                ),
                Some((rel, canon_file)),
                None,
            );
        }
        return (
            format!(
                "\n--- READ_FILE '{rel}': media file too large ({:.2} MB > 15 MB limit) ---\n",
                file_len as f64 / (1024.0 * 1024.0)
            ),
            None,
            None,
        );
    }

    // 2. Encoding & Binary probe (allows UTF-16LE/BE BOM text files!)
    let mut probe = [0u8; 1024];
    let n = file.read(&mut probe).unwrap_or(0);
    let is_utf16 = n >= 2
        && ((probe[0] == 0xFF && probe[1] == 0xFE) || (probe[0] == 0xFE && probe[1] == 0xFF));
    if !is_utf16 && probe[..n].contains(&0) {
        return (
            format!(
                "\n--- READ_FILE {rel}: [binary file, {} bytes skipped] ---\n",
                file_len
            ),
            None,
            None,
        );
    }

    // 3. Byte-Offset Window Mode (ideal for 1-line minified JS/Lua or massive JSON dumps)
    if let Some(offset) = byte_offset {
        if offset >= file_len {
            return (
                format!("\n--- FILE: {rel} (byte_offset={offset} >= size={file_len}, EOF) ---\n"),
                None,
                None,
            );
        }
        let cap = max_bytes.unwrap_or(16_384).min(budget_bytes.max(1024));
        let _ = file.seek(SeekFrom::Start(offset));
        let mut buf = vec![0u8; cap];
        let read_n = file.read(&mut buf).unwrap_or(0);
        buf.truncate(read_n);
        let text = decode_text_bytes_lossy(&buf);
        let next_off = offset + read_n as u64;
        let more_note = if next_off < file_len {
            format!("next_byte_offset={next_off}, total_bytes={file_len}")
        } else {
            format!("EOF, total_bytes={file_len}")
        };
        return (
            format!("\n--- FILE: {rel} (bytes {offset}..{next_off}; {more_note}) ---\n{text}\n"),
            None,
            None,
        );
    }

    // 4. UTF-16 text file fallback (decode whole file up to 4 MB safely)
    if is_utf16 && file_len <= 4 * 1024 * 1024 {
        let _ = file.seek(SeekFrom::Start(0));
        let mut all = Vec::with_capacity(file_len as usize);
        let _ = file.read_to_end(&mut all);
        let decoded = decode_text_bytes_lossy(&all);
        let lines: Vec<&str> = decoded.lines().collect();
        let total = lines.len();
        let (s, e) = if let Some(tl) = tail_lines {
            let start = total.saturating_sub(tl).saturating_add(1);
            (start, total)
        } else {
            let start = start_line.unwrap_or(1).max(1);
            let end = end_line.unwrap_or(start.saturating_add(400)).min(total);
            (start, end)
        };
        let mut snippet = String::new();
        let mut last = s.saturating_sub(1);
        for idx in s..=e {
            if let Some(ln) = lines.get(idx.saturating_sub(1)) {
                snippet.push_str(&format!("{idx}: {ln}\n"));
                last = idx;
                if snippet.len() >= budget_bytes {
                    snippet.push_str("...[truncated]...\n");
                    break;
                }
            }
        }
        return (
            format!("\n--- FILE: {rel} (UTF-16, lines {s}..{last} of {total}) ---\n{snippet}"),
            None,
            Some((s, last)),
        );
    }

    // 5. Tail-Lines Mode (O(1) seek for huge logs, exact line numbers for normal files)
    if let Some(tail_n) = tail_lines {
        let _ = file.seek(SeekFrom::Start(0));
        if file_len > 2 * 1024 * 1024 {
            let seek_back = (tail_n as u64).saturating_mul(512).min(file_len);
            let _ = file.seek(SeekFrom::Start(file_len - seek_back));
            let mut buf = Vec::new();
            let _ = file.read_to_end(&mut buf);
            let decoded = String::from_utf8_lossy(&buf);
            let lines: Vec<&str> = decoded.lines().collect();
            let start_idx = lines.len().saturating_sub(tail_n);
            let mut snippet = String::new();
            for ln in &lines[start_idx..] {
                let capped: String = if ln.len() > 2000 {
                    format!("{}...[truncated]", ln.chars().take(2000).collect::<String>())
                } else {
                    (*ln).to_string()
                };
                snippet.push_str(&capped);
                snippet.push('\n');
                if snippet.len() >= budget_bytes {
                    break;
                }
            }
            return (
                format!(
                    "\n--- FILE: {rel} (last {} lines of {:.2} MB) ---\n{snippet}",
                    lines.len().saturating_sub(start_idx),
                    file_len as f64 / (1024.0 * 1024.0)
                ),
                None,
                None,
            );
        }
        let mut reader = BufReader::new(file);
        let mut ring: std::collections::VecDeque<(usize, String)> =
            std::collections::VecDeque::with_capacity(tail_n + 1);
        let mut raw_buf = Vec::with_capacity(512);
        let mut cur_line = 0usize;
        loop {
            raw_buf.clear();
            let Ok(rn) = reader.read_until(b'\n', &mut raw_buf) else {
                break;
            };
            if rn == 0 {
                break;
            }
            cur_line += 1;
            let text = if cur_line == 1 {
                decode_text_bytes_lossy(&raw_buf)
            } else {
                String::from_utf8_lossy(&raw_buf).into_owned()
            };
            let clean = text.trim_end_matches(['\r', '\n']).to_string();
            if ring.len() == tail_n {
                ring.pop_front();
            }
            ring.push_back((cur_line, clean));
        }
        let first_l = ring.front().map(|x| x.0).unwrap_or(1);
        let last_l = ring.back().map(|x| x.0).unwrap_or(0);
        let mut snippet = String::new();
        for (ln_no, ln) in ring {
            let capped = if ln.len() > 2000 {
                format!("{}...[truncated]", ln.chars().take(2000).collect::<String>())
            } else {
                ln
            };
            snippet.push_str(&format!("{ln_no}: {capped}\n"));
            if snippet.len() >= budget_bytes {
                snippet.push_str("...[truncated]...\n");
                break;
            }
        }
        return (
            format!("\n--- FILE: {rel} (tail lines {first_l}..{last_l} of {cur_line}) ---\n{snippet}"),
            None,
            Some((first_l, last_l)),
        );
    }

    // 5a. Multi-Range Surgical Read Mode (v1.1.5): e.g. ranges="120-165,480-540,1820-1890"
    // Streams the file ONCE in a single pass and returns exact numbered `ANALYZED: path#Ls-Le` windows!
    if let Some(ranges_raw) = ranges {
        let parsed_ranges = parse_line_ranges(ranges_raw);
        if !parsed_ranges.is_empty() {
            let max_end = parsed_ranges.iter().map(|(_, e)| *e).max().unwrap_or(1);
            let _ = file.seek(SeekFrom::Start(0));
            let mut reader = BufReader::new(file);
            let mut raw_buf = Vec::with_capacity(512);
            let mut cur_line = 0usize;
            let mut buckets: Vec<String> = vec![String::new(); parsed_ranges.len()];
            let mut total_collected = 0usize;
            loop {
                raw_buf.clear();
                let Ok(rn) = reader.read_until(b'\n', &mut raw_buf) else {
                    break;
                };
                if rn == 0 {
                    break;
                }
                cur_line += 1;
                if cur_line > max_end {
                    break;
                }
                let mut needed = false;
                for (s, e) in &parsed_ranges {
                    if cur_line >= *s && cur_line <= *e {
                        needed = true;
                        break;
                    }
                }
                if !needed {
                    continue;
                }
                let text = if cur_line == 1 {
                    decode_text_bytes_lossy(&raw_buf)
                } else {
                    String::from_utf8_lossy(&raw_buf).into_owned()
                };
                let clean = text.trim_end_matches(['\r', '\n']);
                let capped = if clean.len() > 2000 {
                    format!("{}...[truncated]", clean.chars().take(2000).collect::<String>())
                } else {
                    clean.to_string()
                };
                let formatted_line = format!("{cur_line}: {capped}\n");
                for (i, (s, e)) in parsed_ranges.iter().enumerate() {
                    if cur_line >= *s && cur_line <= *e {
                        if total_collected + formatted_line.len() <= budget_bytes.max(4096) {
                            buckets[i].push_str(&formatted_line);
                            total_collected += formatted_line.len();
                        }
                    }
                }
            }
            let mut out = String::new();
            for ((s, e), body) in parsed_ranges.iter().zip(buckets.into_iter()) {
                out.push_str(&format!("\n--- ANALYZED: {rel}#L{s}-L{e} ---\n"));
                if body.is_empty() {
                    out.push_str("(no lines in range)\n");
                } else {
                    out.push_str(&body);
                }
            }
            let first_s = parsed_ranges.first().map(|(s, _)| *s).unwrap_or(1);
            let last_e = parsed_ranges.last().map(|(_, e)| *e).unwrap_or(first_s);
            return (out, None, Some((first_s, last_e)));
        }
    }

    // 5b. Smart JSON Schema Mode: when AI calls bare <read_file path="big.json" /> (no explicit
    // start_line/end_line/byte_offset/tail_lines/symbol) on a JSON > 24 KB, return a compact
    // JSON Schema Tree + 45-line head preview instead of dumping 24 KB of raw unreadable JSON!
    if start_line.is_none()
        && end_line.is_none()
        && tail_lines.is_none()
        && symbol.is_none()
        && byte_offset.is_none()
        && file_len > 24 * 1024
        && rel.to_ascii_lowercase().ends_with(".json")
    {
        if let Some(schema) = build_json_schema_summary(&canon_file, &rel, file_len, 4200) {
            let _ = file.seek(SeekFrom::Start(0));
            let mut reader = BufReader::new(file);
            let mut head = String::new();
            let mut raw_buf = Vec::with_capacity(512);
            let mut ln_no = 0usize;
            while ln_no < 45 {
                raw_buf.clear();
                let Ok(rn) = reader.read_until(b'\n', &mut raw_buf) else {
                    break;
                };
                if rn == 0 {
                    break;
                }
                ln_no += 1;
                let s = String::from_utf8_lossy(&raw_buf);
                let clean = s.trim_end_matches(['\r', '\n']);
                let capped: String = if clean.len() > 260 {
                    format!("{}...", clean.chars().take(260).collect::<String>())
                } else {
                    clean.to_string()
                };
                head.push_str(&format!("{ln_no}: {capped}\n"));
                if head.len() >= 2400 {
                    break;
                }
            }
            return (
                format!(
                    "\n--- FILE: {rel} (SMART JSON SCHEMA + HEAD, {:.1} KB) ---\n{schema}\n--- Head Preview (lines 1..{ln_no}) ---\n{head}Use <grep_search query=\"...\" path=\"{rel}\" /> or <read_file path=\"{rel}\" start_line=\"...\" end_line=\"...\" /> (or byte_offset=\"...\") to inspect specific entries.\n",
                    file_len as f64 / 1024.0
                ),
                None,
                Some((1, ln_no)),
            );
        }
    }

    // 6. Symbol-Jump Mode: locate symbol declaration and return [hit - 3 .. hit + 120] in 1 turn!
    let mut resolved_start = start_line.unwrap_or(1).max(1);
    let mut resolved_end = end_line.unwrap_or(resolved_start.saturating_add(400));
    if let Some(sym) = symbol {
        let sym_lower = sym.trim().to_ascii_lowercase();
        let _ = file.seek(SeekFrom::Start(0));
        let mut reader = BufReader::new(&file);
        let mut raw_buf = Vec::with_capacity(512);
        let mut cur_line = 0usize;
        let mut decl_hit: Option<usize> = None;
        let mut first_hit: Option<usize> = None;
        loop {
            raw_buf.clear();
            let Ok(rn) = reader.read_until(b'\n', &mut raw_buf) else {
                break;
            };
            if rn == 0 {
                break;
            }
            cur_line += 1;
            let text = String::from_utf8_lossy(&raw_buf);
            let trimmed = text.trim();
            if is_symbol_declaration_line(trimmed, &sym_lower) {
                decl_hit = Some(cur_line);
                break;
            }
            if first_hit.is_none() && trimmed.to_ascii_lowercase().contains(&sym_lower) {
                first_hit = Some(cur_line);
            }
        }
        let Some(hit_line) = decl_hit.or(first_hit) else {
            return (
                format!("\n--- READ_FILE {rel}: symbol '{sym}' not found ({cur_line} lines scanned) ---\n"),
                None,
                None,
            );
        };
        resolved_start = hit_line.saturating_sub(3).max(1);
        resolved_end = end_line.unwrap_or_else(|| {
            detect_symbol_end_line(&canon_file, &rel, hit_line, 350)
                .unwrap_or_else(|| hit_line.saturating_add(120))
        });
    }

    // 7. Standard Lossless Streaming Line-Range Mode (UTF-8 lossy, never aborts on bad bytes)
    let _ = file.seek(SeekFrom::Start(0));
    let mut reader = BufReader::new(file);
    let mut raw_buf = Vec::with_capacity(512);
    let mut snippet = String::new();
    let mut cur_line: usize = 0;
    let mut last_read: usize = 0;
    let mut truncated = false;
    let mut long_line_hit = false;

    loop {
        raw_buf.clear();
        let Ok(rn) = reader.read_until(b'\n', &mut raw_buf) else {
            break;
        };
        if rn == 0 {
            break;
        }
        cur_line += 1;
        if cur_line < resolved_start {
            continue;
        }
        if cur_line > resolved_end {
            truncated = true;
            break;
        }
        let decoded = if cur_line == 1 {
            decode_text_bytes_lossy(&raw_buf)
        } else {
            String::from_utf8_lossy(&raw_buf).into_owned()
        };
        let line = decoded.trim_end_matches(['\r', '\n']);
        let capped: String = if line.len() > 2000 {
            long_line_hit = true;
            let prefix: String = line.chars().take(2000).collect();
            format!(
                "{prefix}...[line truncated, {} chars — use byte_offset=\"2000\" to read further]",
                line.len()
            )
        } else {
            line.to_string()
        };
        snippet.push_str(&format!("{cur_line}: {capped}\n"));
        last_read = cur_line;
        if snippet.len() >= budget_bytes {
            snippet.push_str("...[truncated]...\n");
            truncated = true;
            break;
        }
    }

    let size_note = if truncated || long_line_hit {
        format!(
            "{:.2} MB, use start_line/end_line or byte_offset to read more",
            file_len as f64 / (1024.0 * 1024.0)
        )
    } else {
        format!("{cur_line} lines")
    };
    let sym_note = symbol
        .map(|s| format!(", symbol='{s}'"))
        .unwrap_or_default();
    (
        format!(
            "\n--- FILE: {rel} (lines {resolved_start}..{last_read}{sym_note}; {size_note}) ---\n{snippet}"
        ),
        None,
        if !truncated && !long_line_hit {
            Some((resolved_start, last_read))
        } else if last_read >= resolved_start {
            Some((resolved_start, last_read))
        } else {
            None
        },
    )
}

pub fn fulfill_worker_requests(
    workspace_root: &Path,
    requests: &[WorkerContextRequest],
    max_total_bytes: usize,
) -> String {
    fulfill_worker_requests_sync_inner(workspace_root, requests, max_total_bytes, false).text
}

fn fulfill_worker_requests_sync_inner(
    workspace_root: &Path,
    requests: &[WorkerContextRequest],
    max_total_bytes: usize,
    allow_external_read: bool,
) -> FulfillWithMedia {
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let mut out = String::from("[REQUESTED CONTEXT]\n");
    let mut media_attachments: Vec<(String, PathBuf)> = Vec::new();
    let mut used_bytes = 0usize;

    // Fair multi-file budget sharing: count ReadFile ops so 1 giant file never starves siblings
    let mut remaining_reads = requests
        .iter()
        .filter(|r| matches!(r, WorkerContextRequest::ReadFile { .. }))
        .count();

    for req in requests {
        if used_bytes >= max_total_bytes {
            out.push_str("\n[Note: context budget reached; remaining requests omitted]\n");
            break;
        }
        match req {
            WorkerContextRequest::ReadFile {
                path,
                start_line,
                end_line,
                ranges,
                byte_offset,
                max_bytes,
                tail_lines,
                symbol,
                visual,
            } => {
                let rem_budget = max_total_bytes.saturating_sub(used_bytes);
                let fair_cap = if remaining_reads > 1 {
                    (rem_budget / remaining_reads).max(4096).min(rem_budget)
                } else {
                    rem_budget
                };
                remaining_reads = remaining_reads.saturating_sub(1);
                let (chunk, media_opt, _) = read_workspace_file_smart(
                    &canon_ws,
                    path,
                    *start_line,
                    *end_line,
                    ranges.as_deref(),
                    *byte_offset,
                    *max_bytes,
                    *tail_lines,
                    symbol.as_deref(),
                    fair_cap,
                    *visual,
                    allow_external_read,
                );
                used_bytes += chunk.len();
                out.push_str(&chunk);
                if let Some(m) = media_opt {
                    media_attachments.push(m);
                }
            }
            WorkerContextRequest::ListDir { path } => {
                let rel = match normalize_rel_path(path, true) {
                    Ok(r) => r,
                    Err(e) => {
                        out.push_str(&format!("\n--- LIST_DIR {path} ERROR: {e} ---\n"));
                        continue;
                    }
                };
                if !rel.is_empty() && is_sensitive_or_reserved_path(&rel) {
                    out.push_str(&format!(
                        "\n--- LIST_DIR {rel} ERROR: sensitive/reserved directory blocked ---\n"
                    ));
                    continue;
                }
                let abs = if rel.is_empty() {
                    canon_ws.clone()
                } else {
                    canon_ws.join(&rel)
                };
                let label = if rel.is_empty() { "." } else { &rel };
                match std::fs::read_dir(&abs) {
                    Ok(rd) => {
                        let mut items = Vec::new();
                        for entry in rd.flatten() {
                            let name = entry.file_name().to_string_lossy().to_string();
                            if name == ".git" || name == ".blindbox" || name == "agent-workspace" {
                                continue;
                            }
                            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
                            items.push(if is_dir { format!("{name}/") } else { name });
                        }
                        items.sort();
                        let joined = items.join("\n");
                        used_bytes += joined.len();
                        out.push_str(&format!("\n--- DIR: {label} ---\n{joined}\n"));
                    }
                    Err(err) => {
                        out.push_str(&format!("\n--- LIST_DIR {label} ERROR: {err} ---\n"));
                    }
                }
            }
            WorkerContextRequest::GrepSearch {
                query,
                path,
                case_sensitive,
                context_lines,
            } => {
                let raw_res = grep_workspace_files(
                    &canon_ws,
                    query,
                    path.as_deref(),
                    *case_sensitive,
                    *context_lines,
                    60,
                );
                let res = spill_long_tool_output(&canon_ws, "grep", &raw_res);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::ToolHelp { group } => {
                let res = render_tool_help_group(group);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::ReadSkill { name, ref_file } => {
                let res = read_discovered_skill(workspace_root, name, ref_file.as_deref());
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::CreateSkill {
                name,
                description,
                scope,
                content,
            } => {
                let res = create_skill_tool(workspace_root, name, description, scope, content);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::ListConversations { query, limit } => {
                let res = list_conversations_tool(query.as_deref(), *limit);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::ReadConversation { id, max_turns } => {
                let res = read_conversation_tool(id, *max_turns);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::QueryData {
                path,
                mode,
                expr,
                query,
                limit,
            } => {
                let raw_res = execute_query_data(
                    &canon_ws,
                    path,
                    mode,
                    expr.as_deref(),
                    query.as_deref(),
                    *limit,
                );
                let res = spill_long_tool_output(&canon_ws, "query_data", &raw_res);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::SyntaxCheck { path } => {
                let res = run_syntax_check_tool(&canon_ws, path);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::AuditFile {
                path,
                query,
                expect_zero,
            } => {
                let res = run_audit_file_tool(&canon_ws, path, query.as_deref(), *expect_zero);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::ReadPlaybooks { category } => {
                let res = render_playbooks_tool(&canon_ws, category.as_deref());
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::SavePlaybook {
                category,
                title,
                lesson,
            } => {
                let res = match record_learned_playbook(&canon_ws, category, title, lesson) {
                    Ok(total) => format!(
                        "--- PLAYBOOK SAVED [{category}] \"{title}\" (total learned: {total}) ---\n"
                    ),
                    Err(e) => format!("--- SAVE_PLAYBOOK ERROR: {e} ---\n"),
                };
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::FindFiles { glob } => {
                let res = find_workspace_files_glob(&canon_ws, glob, 200);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::FileOutline { path } => {
                let res = extract_file_outline(&canon_ws, path);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::FileInfo { path } => {
                let res = inspect_file_info(&canon_ws, path);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::Mkdir { path } => {
                let res = create_workspace_dir(&canon_ws, path);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::CopyFile { from, to } => {
                let res = copy_workspace_file(&canon_ws, from, to);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::GetDiagnostics => {
                let res = read_ide_diagnostics(&canon_ws);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::SaveMemory { note } => {
                let res = append_project_memory(&canon_ws, note);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::OpenEditors => {
                let res = read_ide_open_editors(&canon_ws);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::SymbolSearch { query, path, limit } => {
                let res = search_workspace_symbols(&canon_ws, query, path.as_deref(), *limit);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::PatchPreview { path, hunks } => {
                let res = preview_file_patch_dry_run(&canon_ws, path, hunks);
                used_bytes += res.len();
                out.push_str(&res);
            }
            WorkerContextRequest::RunCmd { cmd, .. } => {
                out.push_str(&format!(
                    "\n--- RUN_CMD `{cmd}` SKIPPED (use async fulfill_worker_requests_async) ---\n"
                ));
            }
            WorkerContextRequest::GitStatus
            | WorkerContextRequest::GitDiff { .. }
            | WorkerContextRequest::GitLog { .. }
            | WorkerContextRequest::GitBlame { .. }
            | WorkerContextRequest::GitBranches
            | WorkerContextRequest::GitSearchCommits { .. }
            | WorkerContextRequest::GitCheckoutPaths { .. }
            | WorkerContextRequest::WebFetch { .. }
            | WorkerContextRequest::WebSearch { .. }
            | WorkerContextRequest::HttpRequest { .. }
            | WorkerContextRequest::McpList { .. }
            | WorkerContextRequest::McpCall { .. }
            | WorkerContextRequest::McpReadResource { .. }
            | WorkerContextRequest::McpHealth { .. }
            | WorkerContextRequest::McpReconnect { .. }
            | WorkerContextRequest::DebugStart { .. }
            | WorkerContextRequest::DebugBreakpoint { .. }
            | WorkerContextRequest::DebugStep { .. }
            | WorkerContextRequest::DebugInspect { .. }
            | WorkerContextRequest::DebugEval { .. }
            | WorkerContextRequest::DebugStop { .. }
            | WorkerContextRequest::BgStart { .. }
            | WorkerContextRequest::BgLogs { .. }
            | WorkerContextRequest::BgStop { .. }
            | WorkerContextRequest::BgStatus { .. }
            | WorkerContextRequest::BgWait { .. }
            | WorkerContextRequest::LspDefinition { .. }
            | WorkerContextRequest::LspReferences { .. }
            | WorkerContextRequest::UpdatePlan { .. }
            | WorkerContextRequest::AskUser { .. }
            | WorkerContextRequest::RollbackLast
            | WorkerContextRequest::WriteArtifact { .. }
            | WorkerContextRequest::PoolStatus { .. }
            | WorkerContextRequest::SpawnWorker { .. }
            | WorkerContextRequest::Screenshot { .. }
            | WorkerContextRequest::DesktopWindows
            | WorkerContextRequest::OpenApp { .. }
            | WorkerContextRequest::GuiAction { .. }
            | WorkerContextRequest::GuiWaitFor { .. }
            | WorkerContextRequest::UiTree { .. }
            | WorkerContextRequest::ClipboardGet
            | WorkerContextRequest::ClipboardSet { .. }
            | WorkerContextRequest::RunScript { .. }
            | WorkerContextRequest::RunTests { .. }
            | WorkerContextRequest::LintFormat { .. }
            | WorkerContextRequest::SystemInfo
            | WorkerContextRequest::ProcessList { .. }
            | WorkerContextRequest::ProcessInspect { .. }
            | WorkerContextRequest::ProcessKill { .. }
            | WorkerContextRequest::PortList { .. }
            | WorkerContextRequest::WindowControl { .. }
            | WorkerContextRequest::BgInput { .. }
            | WorkerContextRequest::BgSignal { .. } => {}
        }
    }

    FulfillWithMedia {
        text: out,
        media_attachments,
    }
}

fn extract_target_kill_pids(lower: &str) -> Vec<u32> {
    let mut pids = Vec::new();
    let tokens: Vec<&str> = lower
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '(' | ')' | '=' | '"'))
        .filter(|t| !t.is_empty())
        .collect();
    for (idx, tok) in tokens.iter().enumerate() {
        if matches!(*tok, "/pid" | "-pid" | "-id" | "processid" | "getprocessbyid") {
            if let Some(next) = tokens.get(idx + 1) {
                if let Ok(pid) = next.trim_matches(|c: char| !c.is_ascii_digit()).parse::<u32>() {
                    if pid > 0 {
                        pids.push(pid);
                    }
                }
            }
        } else if let Some(rest) = tok.strip_prefix("pid:") {
            if let Ok(pid) = rest.parse::<u32>() {
                if pid > 0 {
                    pids.push(pid);
                }
            }
        }
    }
    pids
}

fn is_dangerous_os_shutdown_cmd(lower: &str) -> bool {
    for raw_line in lower.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        // Split on shell command separators (`;`, `&`, `|`, `&&`, `||`) and inspect each statement's
        // command verb + flags. Never flag Python/JS method calls like `server.shutdown()`, `sock.shutdown(2)`,
        // or identifiers/strings containing "shutdown"!
        for stmt in line.split(|c| matches!(c, ';' | '&' | '|')) {
            let toks: Vec<&str> = stmt.split_whitespace().collect();
            if toks.is_empty() {
                continue;
            }
            for (i, tok) in toks.iter().enumerate() {
                let clean = tok.trim_matches(|c: char| matches!(c, '"' | '\'' | '(' | ')' | '`'));
                if clean == "shutdown.exe"
                    || clean.ends_with("\\shutdown.exe")
                    || clean == "poweroff"
                    || clean == "reboot"
                {
                    return true;
                }
                if clean == "shutdown" {
                    // Only block OS `shutdown` when invoked as a shell command verb (start of statement
                    // or preceded by `sudo`/`cmd /c`/`start`) with OS shutdown flags or `now` — NOT `.shutdown()`!
                    let prev_ok = i == 0
                        || matches!(
                            toks.get(i.saturating_sub(1)).copied().unwrap_or(""),
                            "sudo" | "/c" | "-c" | "start" | "call" | "exec" | "cmd" | "cmd.exe"
                        );
                    if !prev_ok {
                        continue;
                    }
                    let next = toks.get(i + 1).copied().unwrap_or("");
                    if next.is_empty()
                        || matches!(
                            next,
                            "/s" | "/r" | "/p" | "/h" | "/g" | "/f" | "/t" | "-s" | "-r" | "-h" | "-p" | "now"
                        )
                        || next.starts_with("/s")
                        || next.starts_with("/r")
                        || next.starts_with("-h")
                        || next.starts_with("-r")
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn is_dangerous_os_format_cmd(lower: &str) -> bool {
    for raw_line in lower.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        for stmt in line.split(|c| matches!(c, ';' | '&' | '|')) {
            let toks: Vec<&str> = stmt.split_whitespace().collect();
            for (i, tok) in toks.iter().enumerate() {
                let clean = tok.trim_matches(|c: char| matches!(c, '"' | '\'' | '(' | ')' | '`'));
                if clean == "format-volume" || clean == "format.com" {
                    return true;
                }
                if clean == "format" {
                    let prev_ok = i == 0
                        || matches!(
                            toks.get(i.saturating_sub(1)).copied().unwrap_or(""),
                            "/c" | "-c" | "cmd" | "cmd.exe" | "start"
                        );
                    if !prev_ok {
                        continue;
                    }
                    let next = toks.get(i + 1).copied().unwrap_or("");
                    let is_drive = next.len() == 2
                        && next.as_bytes()[0].is_ascii_alphabetic()
                        && next.as_bytes()[1] == b':';
                    if is_drive || next.starts_with("/fs:") || next == "/q" || next == "/y" {
                        return true;
                    }
                }
            }
        }
    }
    false
}

pub fn is_dangerous_shell_command_with_self_pid(cmd: &str, self_pid: u32) -> Option<&'static str> {
    let lower = cmd.to_ascii_lowercase();
    if is_dangerous_os_format_cmd(&lower) {
        return Some("disk formatting is forbidden");
    }
    if is_dangerous_os_shutdown_cmd(&lower) {
        return Some("system shutdown/restart is forbidden");
    }
    let blocked: &[(&str, &str)] = &[
        ("diskpart", "diskpart is forbidden"),
        ("bcdedit", "bcdedit is forbidden"),
        ("restart-computer", "system restart is forbidden"),
        ("stop-computer", "system shutdown is forbidden"),
        ("rm -rf /", "root filesystem deletion is forbidden"),
        ("del /s /q c:\\", "recursive C:\\ deletion is forbidden"),
        ("rd /s /q c:\\", "recursive C:\\ removal is forbidden"),
        ("remove-item -recurse -force c:\\", "recursive C:\\ removal is forbidden"),
        ("reg delete", "registry deletion is forbidden"),
        ("cipher /w", "disk wiping is forbidden"),
        ("taskkill /f /im orbitagents", "killing active OrbitAgents broker is forbidden"),
        ("taskkill /im orbitagents", "killing active OrbitAgents broker is forbidden"),
        ("stop-process -name orbitagents", "killing active OrbitAgents broker is forbidden"),
        ("taskkill /f /im code.exe", "killing active VS Code IDE is forbidden"),
        ("stop-process -name code", "killing active VS Code IDE is forbidden"),
    ];
    for (pat, reason) in blocked {
        if lower.contains(pat) {
            return Some(*reason);
        }
    }
    let has_kill_verb = ["taskkill", "tskill", "stop-process", "pskill", "kill", "wmic", "getprocessbyid"]
        .iter()
        .any(|v| lower.contains(v));
    if has_kill_verb {
        if (lower.contains("taskkill") || lower.contains("stop-process")) && lower.contains("orbitagents") {
            return Some("killing active OrbitAgents broker is forbidden");
        }
        if extract_target_kill_pids(&lower).contains(&self_pid) {
            return Some("killing active OrbitAgents broker PID is forbidden");
        }
    }
    None
}

pub fn is_dangerous_shell_command(cmd: &str) -> Option<&'static str> {
    is_dangerous_shell_command_with_self_pid(cmd, std::process::id())
}

/// v2.0.0 Secret Redaction Filter: automatically masks tokens, API keys, webhooks, cookies, and
/// Authorization headers in tool outputs & audit logs so secrets never leak to cloud models or logs.
pub fn redact_secrets(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len());
    for line in input.split_inclusive('\n') {
        let lower = line.to_ascii_lowercase();
        if lower.contains("authorization:")
            || lower.contains("cookie:")
            || lower.contains("set-cookie:")
            || lower.contains("x-api-key:")
        {
            if let Some(colon) = line.find(':') {
                out.push_str(&line[..=colon]);
                out.push_str(" [REDACTED]");
                if line.ends_with('\n') {
                    out.push('\n');
                }
                continue;
            }
        }
        let mut s = line.to_string();
        // Mask Discord webhook tokens: https://discord.com/api/webhooks/<id>/<token>
        if let Some(pos) = s.to_ascii_lowercase().find("discord.com/api/webhooks/") {
            let after = pos + "discord.com/api/webhooks/".len();
            if let Some(slash_rel) = s[after..].find('/') {
                let tok_start = after + slash_rel + 1;
                let tok_end = s[tok_start..]
                    .find(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == ')' || c == '>')
                    .map(|r| tok_start + r)
                    .unwrap_or(s.len());
                if tok_end > tok_start + 6 {
                    s.replace_range(tok_start..tok_end, "[REDACTED_WEBHOOK_TOKEN]");
                }
            }
        }
        // Mask common high-entropy API key prefixes
        for prefix in [
            "sk-proj-", "sk-ant-", "sk-", "ghp_", "gho_", "github_pat_", "AIza", "xoxb-", "xoxp-", "Bearer ",
        ] {
            let mut search_from = 0usize;
            while let Some(rel) = s[search_from..].find(prefix) {
                let start = search_from + rel + prefix.len();
                let end = s[start..]
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.'))
                    .map(|r| start + r)
                    .unwrap_or(s.len());
                if end >= start + 14 {
                    s.replace_range(start..end, "[REDACTED]");
                    search_from = start + "[REDACTED]".len();
                } else {
                    search_from = end.max(start + 1);
                }
            }
        }
        out.push_str(&s);
    }
    out
}

/// Strips ANSI terminal escape codes and collapses carriage-return progress bar noise.
pub fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                while let Some(nc) = chars.next() {
                    if nc.is_ascii_alphabetic() || nc == '~' {
                        break;
                    }
                }
                continue;
            }
            if matches!(chars.peek(), Some(']')) {
                chars.next();
                while let Some(nc) = chars.next() {
                    if nc == '\x07' {
                        break;
                    }
                }
                continue;
            }
        }
        out.push(c);
    }
    // Collapse \r-overwritten spinner lines while keeping clean \n lines
    out.replace("\r\n", "\n")
        .split('\n')
        .map(|ln| ln.rsplit('\r').next().unwrap_or(ln))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Smart Head + Tail compression for shell/test logs so compiler & test errors at the end are NEVER lost.
pub fn compress_cmd_output(raw: &str, head_chars: usize, tail_chars: usize) -> String {
    let clean = strip_ansi_codes(raw);
    let total = clean.chars().count();
    if total <= head_chars + tail_chars + 120 {
        return clean;
    }
    let head: String = clean.chars().take(head_chars).collect();
    let tail: String = clean
        .chars()
        .skip(total.saturating_sub(tail_chars))
        .collect();
    let omitted = total.saturating_sub(head_chars + tail_chars);
    format!("{head}\n... [{omitted} chars omitted — showing tail] ...\n{tail}")
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_pi, mut star_ti) = (None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn line_matches_query(line: &str, query: &str, case_sensitive: bool) -> bool {
    let hay = if case_sensitive {
        std::borrow::Cow::Borrowed(line)
    } else {
        std::borrow::Cow::Owned(line.to_ascii_lowercase())
    };
    let needle_raw = if case_sensitive {
        std::borrow::Cow::Borrowed(query)
    } else {
        std::borrow::Cow::Owned(query.to_ascii_lowercase())
    };
    // Support lightweight regex-like alternation (`a|b`) and wildcards (`foo*bar`)
    for alt in needle_raw.split('|') {
        let pat = alt.trim();
        if pat.is_empty() {
            continue;
        }
        if pat.contains('*') || pat.contains('?') {
            if wildcard_match(&format!("*{pat}*"), &hay) {
                return true;
            }
        } else if hay.contains(pat) {
            return true;
        }
    }
    false
}

/// Streaming BufReader grep supporting multi-100MB files (up to 256MB), binary detection,
/// alternation (`a|b`), wildcards (`*`), optional case sensitivity, ±context_lines, and enclosing function name!
fn extract_enclosing_symbol_name(trimmed: &str) -> Option<String> {
    if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with("--") || trimmed.starts_with('#') {
        return None;
    }
    for prefix in [
        "pub async fn ",
        "pub(crate) fn ",
        "pub fn ",
        "async fn ",
        "fn ",
        "export async function ",
        "export function ",
        "async function ",
        "function ",
        "local function ",
        "async def ",
        "def ",
        "func ",
        "class ",
        "export class ",
        "impl ",
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            let name: String = rest
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == ':' || *c == '.')
                .take(40)
                .collect();
            if !name.is_empty() {
                return Some(name);
            }
        }
    }
    if let Some(eq_idx) = trimmed.find(" = function(") {
        let lhs = trimmed[..eq_idx].trim().trim_start_matches("local ").trim();
        if !lhs.is_empty() && lhs.len() <= 40 && !lhs.contains(' ') {
            return Some(lhs.to_string());
        }
    }
    None
}

fn grep_workspace_files(
    canon_ws: &Path,
    query: &str,
    subpath: Option<&str>,
    case_sensitive: bool,
    context_lines_opt: Option<usize>,
    max_matches: usize,
) -> String {
    use std::io::{BufRead, Read};

    if query.trim().is_empty() {
        return "\n--- GREP ERROR: empty query ---\n".to_string();
    }
    let start_dir = match subpath {
        Some(p) if !p.trim().is_empty() => match normalize_rel_path(p, true) {
            Ok(rel) if rel.is_empty() => canon_ws.to_path_buf(),
            Ok(rel) if !is_sensitive_or_reserved_path(&rel) || is_readable_spilled_tool_output(&rel) => canon_ws.join(rel),
            Ok(rel) => {
                return format!("\n--- GREP '{query}' ERROR: path '{rel}' blocked ---\n");
            }
            Err(e) => return format!("\n--- GREP '{query}' ERROR: {e} ---\n"),
        },
        _ => canon_ws.to_path_buf(),
    };

    const MAX_STREAM_FILE_BYTES: u64 = 256 * 1024 * 1024;
    // Default to 1 context line if not specified (kept compact by spill-to-disk if > 8 KB)
    let ctx_lines = context_lines_opt.unwrap_or(1).min(5);
    let mut matches = Vec::new();
    fn walk_grep(
        ws: &Path,
        dir: &Path,
        query: &str,
        case_sensitive: bool,
        ctx_lines: usize,
        max_matches: usize,
        out: &mut Vec<String>,
    ) {
        if out.len() >= max_matches {
            return;
        }
        if dir.is_file() {
            if let Ok(rel) = dir.strip_prefix(ws) {
                let rel_s = rel.to_string_lossy().replace('\\', "/");
                if is_sensitive_or_reserved_path(&rel_s) {
                    return;
                }
                let Ok(meta) = std::fs::metadata(dir) else {
                    return;
                };
                if meta.len() > MAX_STREAM_FILE_BYTES {
                    return;
                }
                let Ok(mut f) = std::fs::File::open(dir) else {
                    return;
                };
                let mut probe = [0u8; 512];
                let n = f.read(&mut probe).unwrap_or(0);
                if probe[..n].contains(&0) {
                    return; // skip binary file
                }
                let Ok(f2) = std::fs::File::open(dir) else {
                    return;
                };
                let mut reader = std::io::BufReader::with_capacity(64 * 1024, f2);
                let mut buf = Vec::with_capacity(1024);
                let mut line_no = 0usize;
                let mut last_sym: Option<String> = None;
                let mut prev_ring: std::collections::VecDeque<(usize, String)> =
                    std::collections::VecDeque::with_capacity(ctx_lines + 1);
                let mut pending_after: usize = 0;

                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf) {
                        Ok(0) => break,
                        Ok(_) => {
                            line_no += 1;
                            let line = String::from_utf8_lossy(&buf);
                            let trimmed_full = line.trim();
                            if let Some(sym) = extract_enclosing_symbol_name(trimmed_full) {
                                last_sym = Some(sym);
                            }
                            let excerpt: String = trimmed_full.chars().take(180).collect();

                            if line_matches_query(&line, query, case_sensitive) {
                                if ctx_lines > 0 && !prev_ring.is_empty() {
                                    for (pln, ptxt) in &prev_ring {
                                        out.push(format!("  {rel_s}#L{pln}: {ptxt}"));
                                    }
                                }
                                let sym_tag = last_sym
                                    .as_deref()
                                    .map(|s| format!(" [in {s}]"))
                                    .unwrap_or_default();
                                out.push(format!("{rel_s}#L{line_no}{sym_tag}: {excerpt}"));
                                pending_after = ctx_lines;
                                prev_ring.clear();
                                if out.len() >= max_matches {
                                    return;
                                }
                            } else if pending_after > 0 {
                                out.push(format!("  {rel_s}#L{line_no}: {excerpt}"));
                                pending_after -= 1;
                                if out.len() >= max_matches {
                                    return;
                                }
                            } else if ctx_lines > 0 {
                                if prev_ring.len() == ctx_lines {
                                    prev_ring.pop_front();
                                }
                                prev_ring.push_back((line_no, excerpt));
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        entries.sort();
        for p in entries {
            if out.len() >= max_matches {
                return;
            }
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if p.is_dir() && should_skip_scan_dir(name) {
                continue;
            }
            walk_grep(ws, &p, query, case_sensitive, ctx_lines, max_matches, out);
        }
    }

    walk_grep(
        canon_ws,
        &start_dir,
        query,
        case_sensitive,
        ctx_lines,
        max_matches,
        &mut matches,
    );
    if matches.is_empty() {
        format!("\n--- GREP '{query}': 0 matches ---\n")
    } else {
        format!(
            "\n--- GREP '{query}' ({} line(s)) ---\n{}\n",
            matches.len(),
            matches.join("\n")
        )
    }
}

/// v1.1.5 Line-Range Surgical Replacement (`<replace_lines>`):
/// Replaces inclusive 1-based lines `[start_line..=end_line]` with `replacement`, preserving CRLF/LF.
/// When `anchor_start` is provided, verifies the start line (auto-healing ±8 lines drift safely!).
pub fn apply_replace_lines_in_memory(
    rel: &str,
    orig: &str,
    start_line: usize,
    end_line: usize,
    anchor_start: Option<&str>,
    replacement: &str,
) -> Result<String, String> {
    let use_crlf = orig.contains("\r\n");
    let orig_lf = orig.replace("\r\n", "\n");
    let had_trailing_nl = orig_lf.ends_with('\n');
    let mut lines: Vec<String> = orig_lf.lines().map(str::to_string).collect();
    let total = lines.len();
    if total == 0 {
        return Err(format!("REPLACE_LINES_EMPTY: file '{rel}' is empty"));
    }
    if start_line == 0 || start_line > total || end_line < start_line {
        return Err(format!(
            "REPLACE_LINES_BOUNDS: invalid range L{start_line}-L{end_line} for '{rel}' ({total} lines)"
        ));
    }

    let mut eff_start = start_line;
    let mut eff_end = end_line.min(total);

    if let Some(anchor_raw) = anchor_start {
        let needle = anchor_raw.trim();
        if !needle.is_empty() && !lines[eff_start - 1].contains(needle) {
            // Auto-heal ±8 line drift if unique match found nearby
            let lo = eff_start.saturating_sub(8).max(1);
            let hi = (eff_start + 8).min(total);
            let mut found: Vec<usize> = Vec::new();
            for ln in lo..=hi {
                if lines[ln - 1].contains(needle) {
                    found.push(ln);
                }
            }
            if found.len() == 1 {
                let shifted = found[0];
                let span = eff_end - eff_start;
                eff_start = shifted;
                eff_end = (shifted + span).min(total);
            } else {
                let ctx_lo = eff_start.saturating_sub(3).max(1);
                let ctx_hi = (eff_start + 3).min(total);
                let preview: String = (ctx_lo..=ctx_hi)
                    .map(|ln| format!("  {ln}: {}", lines[ln - 1]))
                    .collect::<Vec<_>>()
                    .join("\n");
                return Err(format!(
                    "REPLACE_LINES_ANCHOR_MISMATCH in '{rel}' at L{start_line}: expected anchor \"{needle}\".\nActual lines around L{start_line}:\n{preview}"
                ));
            }
        }
    }

    let rep_lf = replacement.replace("\r\n", "\n");
    let rep_lines: Vec<String> = if rep_lf.is_empty() {
        Vec::new()
    } else {
        let trimmed_end = rep_lf.strip_suffix('\n').unwrap_or(&rep_lf);
        trimmed_end.split('\n').map(str::to_string).collect()
    };

    lines.splice((eff_start - 1)..eff_end, rep_lines);
    let mut joined = lines.join("\n");
    if had_trailing_nl && !joined.ends_with('\n') && !joined.is_empty() {
        joined.push('\n');
    }
    if use_crlf {
        Ok(joined.replace('\n', "\r\n"))
    } else {
        Ok(joined)
    }
}

/// Parses comma/semicolon-separated 1-based ranges like `"120-165,480-540"` or `"L10..L30"`.
pub fn parse_line_ranges(raw: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    for tok in raw.split([',', ';']) {
        let clean = tok.trim();
        if clean.is_empty() {
            continue;
        }
        let norm = clean.replace("..", "-");
        let parts: Vec<&str> = norm.split('-').collect();
        let parse_num = |s: &str| -> Option<usize> {
            s.trim()
                .trim_start_matches(['L', 'l'])
                .parse::<usize>()
                .ok()
                .filter(|n| *n >= 1)
        };
        if parts.len() == 2 {
            if let (Some(a), Some(b)) = (parse_num(parts[0]), parse_num(parts[1])) {
                let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
                out.push((lo, hi));
            }
        } else if parts.len() == 1 {
            if let Some(a) = parse_num(parts[0]) {
                out.push((a, a));
            }
        }
        if out.len() >= 8 {
            break;
        }
    }
    out
}

/// Detects the exact closing line of a function/block starting at `decl_line` (1-based),
/// supporting brace languages (`{}`), Lua (`function/if/for/while/do/repeat ... end/until`),
/// and Python indentation, bounded safely at `max_span` lines.
fn detect_symbol_end_line(
    abs_path: &Path,
    rel: &str,
    decl_line: usize,
    max_span: usize,
) -> Option<usize> {
    use std::io::{BufRead, BufReader};
    let f = std::fs::File::open(abs_path).ok()?;
    let mut reader = BufReader::new(f);
    let mut raw_buf = Vec::with_capacity(512);
    let mut cur = 0usize;
    let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    let is_python = ext == "py";
    let is_lua = ext == "lua";
    let mut is_lua_detected = is_lua;

    let mut brace_depth: i32 = 0;
    let mut saw_brace = false;
    let mut lua_depth: i32 = 0;
    let mut saw_lua_opener = false;
    let mut py_decl_indent: Option<usize> = None;
    let mut py_last_body_line = decl_line;

    while cur < decl_line + max_span {
        raw_buf.clear();
        let Ok(rn) = reader.read_until(b'\n', &mut raw_buf) else {
            break;
        };
        if rn == 0 {
            break;
        }
        cur += 1;
        if cur < decl_line {
            continue;
        }
        let line = String::from_utf8_lossy(&raw_buf);
        let trimmed = line.trim();

        if cur == decl_line && !is_lua_detected {
            if trimmed.starts_with("local function ")
                || trimmed.starts_with("function ")
                || trimmed.contains("= function(")
                || trimmed.contains("=function(")
            {
                if !trimmed.contains('{') {
                    is_lua_detected = true;
                }
            }
        }

        if is_python {
            if cur == decl_line {
                py_decl_indent = Some(line.chars().take_while(|c| *c == ' ' || *c == '\t').count());
                continue;
            }
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let ind = line.chars().take_while(|c| *c == ' ' || *c == '\t').count();
            if let Some(di) = py_decl_indent {
                if ind <= di {
                    return Some(py_last_body_line);
                }
                py_last_body_line = cur;
            }
            continue;
        }

        if is_lua_detected {
            // Strip Lua line comments (`--...`) before tokenizing keywords
            let code_part = trimmed.split("--").next().unwrap_or("");
            let tokens: Vec<&str> = code_part
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .filter(|t| !t.is_empty())
                .collect();
            for &tok in &tokens {
                if matches!(tok, "function" | "if" | "for" | "while" | "repeat") {
                    lua_depth += 1;
                    saw_lua_opener = true;
                } else if tok == "do" {
                    // `for ... do` and `while ... do` already counted `for`/`while`; standalone `do` opens a block
                    if !tokens.contains(&"for") && !tokens.contains(&"while") {
                        lua_depth += 1;
                        saw_lua_opener = true;
                    }
                } else if tok == "end" || tok == "until" {
                    lua_depth -= 1;
                }
            }
            if saw_lua_opener && lua_depth <= 0 {
                return Some(cur);
            }
            continue;
        }

        // Default: brace-delimited languages (Rust, JS/TS, Go, C/C++, C#, Java)
        let mut in_sq = false;
        let mut in_dq = false;
        let mut esc = false;
        for ch in trimmed.chars() {
            if esc {
                esc = false;
                continue;
            }
            if ch == '\\' && (in_sq || in_dq) {
                esc = true;
                continue;
            }
            if ch == '\'' && !in_dq {
                in_sq = !in_sq;
                continue;
            }
            if ch == '"' && !in_sq {
                in_dq = !in_dq;
                continue;
            }
            if !in_sq && !in_dq {
                if ch == '{' {
                    brace_depth += 1;
                    saw_brace = true;
                } else if ch == '}' {
                    brace_depth -= 1;
                }
            }
        }
        if saw_brace && brace_depth <= 0 {
            return Some(cur);
        }
        if !saw_brace && cur >= decl_line + 5 {
            break;
        }
    }

    if is_python && py_last_body_line > decl_line {
        return Some(py_last_body_line);
    }
    None
}

/// v1.1.5 Antigravity-Style Spill-to-Disk Output Manager:
/// Whenever a verbose tool output (run_cmd, grep_search, query_data) exceeds 8 KB,
/// saves the full text cleanly to `agent-workspace/tool_outputs/` and returns a compact
/// ~2.5 KB preview (head + extracted error/FAIL lines + tail + file path pointer) so
/// Gemini's context window stays lean across 10+ turns without ever losing information!
pub fn spill_long_tool_output(canon_ws: &Path, tag: &str, raw: &str) -> String {
    const SPILL_THRESHOLD: usize = 28_000;
    if raw.len() <= SPILL_THRESHOLD {
        return raw.to_string();
    }
    let clean = strip_ansi_codes(raw);
    if clean.len() <= SPILL_THRESHOLD {
        return clean;
    }

    let _ = BlindboxPackager::ensure_hidden_agent_workspace(canon_ws);
    let out_dir = canon_ws.join("agent-workspace").join("tool_outputs");
    let _ = std::fs::create_dir_all(&out_dir);
    let ts_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let safe_tag: String = tag
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
        .take(24)
        .collect();
    let file_name = format!("{safe_tag}_{ts_ms}.txt");
    let rel_saved = format!("agent-workspace/tool_outputs/{file_name}");
    let abs_saved = out_dir.join(&file_name);
    let saved_ok = std::fs::write(&abs_saved, clean.as_bytes()).is_ok();

    let head: String = clean.chars().take(1_000).collect();
    let total_chars = clean.chars().count();
    let tail: String = clean
        .chars()
        .skip(total_chars.saturating_sub(1_200))
        .collect();

    // Extract up to 10 high-signal error/fail lines from the middle so compiler errors never get hidden
    let mut highlights: Vec<String> = Vec::new();
    for (idx, ln) in clean.lines().enumerate() {
        let low = ln.to_ascii_lowercase();
        if low.contains("error[")
            || low.contains("error:")
            || low.contains("fail")
            || low.contains("panic")
            || low.contains("exception")
        {
            let ex: String = ln.trim().chars().take(180).collect();
            highlights.push(format!("  L{}: {ex}", idx + 1));
            if highlights.len() >= 10 {
                break;
            }
        }
    }
    let hl_block = if highlights.is_empty() {
        String::new()
    } else {
        format!("\n[Key Error/Failure Lines]:\n{}\n", highlights.join("\n"))
    };
    let pointer = if saved_ok {
        format!(
            "[Full output ({:.1} KB) saved to `{rel_saved}` — inspect via <grep_search path=\"{rel_saved}\" /> or <read_file path=\"{rel_saved}\" /> if needed]",
            clean.len() as f64 / 1024.0
        )
    } else {
        format!("[Output truncated ({:.1} KB total)]", clean.len() as f64 / 1024.0)
    };
    format!("{head}\n... [middle compacted] ...{hl_block}\n{tail}\n{pointer}\n")
}

/// v1.1.5 Data-Local Compute Tool (`<query_data>`):
/// Supports `json_path`, `json_search` (full parse <= 32 MB, streaming O(1) RAM > 32 MB),
/// `csv_stats`, `csv_filter`, and `stream_filter` (multi-GB logs in O(1) RAM).
pub fn execute_query_data(
    canon_ws: &Path,
    raw_path: &str,
    mode: &str,
    expr: Option<&str>,
    query: Option<&str>,
    limit: usize,
) -> String {
    use std::io::{BufRead, BufReader};
    let rel = match normalize_rel_path(raw_path, false) {
        Ok(r) => r,
        Err(e) => return format!("\n--- QUERY_DATA '{raw_path}' ERROR: {e} ---\n"),
    };
    if is_sensitive_or_reserved_path(&rel) {
        return format!("\n--- QUERY_DATA '{rel}' BLOCKED ---\n");
    }
    let abs = canon_ws.join(&rel);
    let Ok(meta) = std::fs::metadata(&abs) else {
        return format!("\n--- QUERY_DATA '{rel}' ERROR: file not found ---\n");
    };
    let file_len = meta.len();
    let mode_low = mode.trim().to_ascii_lowercase();

    match mode_low.as_str() {
        "json_path" => {
            let expr_s = expr.or(query).unwrap_or("").trim();
            if file_len > 32 * 1024 * 1024 {
                return format!(
                    "\n--- QUERY_DATA '{rel}' (json_path): file is {:.1} MB (> 32 MB). Use mode=\"json_search\" (streaming O(1) RAM) or <run_cmd> with python/node to query giant JSON. ---\n",
                    file_len as f64 / (1024.0 * 1024.0)
                );
            }
            let Ok(f) = std::fs::File::open(&abs) else {
                return format!("\n--- QUERY_DATA '{rel}' ERROR: cannot open ---\n");
            };
            let parsed: serde_json::Value = match serde_json::from_reader(BufReader::new(f)) {
                Ok(v) => v,
                Err(e) => return format!("\n--- QUERY_DATA '{rel}' JSON parse error: {e} ---\n"),
            };
            let mut cur = &parsed;
            let mut walked = String::from("$");
            if !expr_s.is_empty() && expr_s != "$" && expr_s != "." {
                for raw_seg in expr_s.trim_start_matches("$.").split('.') {
                    let seg = raw_seg.trim();
                    if seg.is_empty() {
                        continue;
                    }
                    // Handle optional array index/slice like `Items[0]` or `Items[0..5]`
                    if let Some(lb) = seg.find('[') {
                        let key = &seg[..lb];
                        if !key.is_empty() {
                            match cur.get(key) {
                                Some(next) => {
                                    cur = next;
                                    walked.push('.');
                                    walked.push_str(key);
                                }
                                None => {
                                    let avail: Vec<&str> = cur
                                        .as_object()
                                        .map(|m| m.keys().take(15).map(String::as_str).collect())
                                        .unwrap_or_default();
                                    return format!(
                                        "\n--- QUERY_DATA '{rel}' path '{expr_s}' NOT FOUND at key '{key}' (available: [{}]) ---\n",
                                        avail.join(", ")
                                    );
                                }
                            }
                        }
                        let inner = seg[lb + 1..].trim_end_matches(']');
                        if let Some((a, b)) = inner.split_once("..") {
                            if let Some(arr) = cur.as_array() {
                                let lo = a.trim().parse::<usize>().unwrap_or(0).min(arr.len());
                                let hi = b.trim().parse::<usize>().unwrap_or(lo + limit).min(arr.len());
                                let slice_val = serde_json::Value::Array(arr[lo..hi].to_vec());
                                let pretty = serde_json::to_string_pretty(&slice_val).unwrap_or_default();
                                let capped: String = pretty.chars().take(6000).collect();
                                return format!(
                                    "\n--- QUERY_DATA '{rel}' json_path '{walked}[{lo}..{hi}]' (of {} items) ---\n{capped}\n",
                                    arr.len()
                                );
                            }
                        } else if let Ok(idx) = inner.trim().parse::<usize>() {
                            match cur.get(idx) {
                                Some(next) => {
                                    cur = next;
                                    walked.push_str(&format!("[{idx}]"));
                                }
                                None => {
                                    return format!("\n--- QUERY_DATA '{rel}' index [{idx}] out of bounds ---\n");
                                }
                            }
                        }
                    } else {
                        match cur.get(seg) {
                            Some(next) => {
                                cur = next;
                                walked.push('.');
                                walked.push_str(seg);
                            }
                            None => {
                                let avail: Vec<&str> = cur
                                    .as_object()
                                    .map(|m| m.keys().take(15).map(String::as_str).collect())
                                    .unwrap_or_default();
                                return format!(
                                    "\n--- QUERY_DATA '{rel}' path '{expr_s}' NOT FOUND at key '{seg}' (available: [{}]) ---\n",
                                    avail.join(", ")
                                );
                            }
                        }
                    }
                }
            }
            let pretty = serde_json::to_string_pretty(cur).unwrap_or_default();
            if pretty.len() > 6000 {
                let mut schema = format!("(value is {} bytes — schema summary + head):\n", pretty.len());
                summarize_json_value(cur, 0, 3, &mut schema, 3200);
                let head: String = pretty.chars().take(2200).collect();
                format!("\n--- QUERY_DATA '{rel}' json_path '{walked}' ---\n{schema}\n--- Head ---\n{head}\n...[truncated]...\n")
            } else {
                format!("\n--- QUERY_DATA '{rel}' json_path '{walked}' ---\n{pretty}\n")
            }
        }
        "json_search" => {
            let needle = query.or(expr).unwrap_or("").trim();
            if needle.is_empty() {
                return format!("\n--- QUERY_DATA '{rel}' ERROR: json_search requires query=\"...\" ---\n");
            }
            let needle_low = needle.to_ascii_lowercase();
            if file_len <= 32 * 1024 * 1024 {
                if let Ok(f) = std::fs::File::open(&abs) {
                    if let Ok(parsed) = serde_json::from_reader::<_, serde_json::Value>(BufReader::new(f)) {
                        let mut hits = Vec::new();
                        fn rec_search(
                            val: &serde_json::Value,
                            path: &str,
                            needle_low: &str,
                            limit: usize,
                            hits: &mut Vec<String>,
                        ) {
                            if hits.len() >= limit {
                                return;
                            }
                            match val {
                                serde_json::Value::Object(map) => {
                                    for (k, v) in map {
                                        if hits.len() >= limit {
                                            break;
                                        }
                                        let next_p = if path.is_empty() {
                                            k.clone()
                                        } else {
                                            format!("{path}.{k}")
                                        };
                                        if k.to_ascii_lowercase().contains(needle_low) {
                                            let mut brief = String::new();
                                            summarize_json_value(v, 0, 1, &mut brief, 160);
                                            hits.push(format!("{next_p} = {}", brief.trim()));
                                        }
                                        rec_search(v, &next_p, needle_low, limit, hits);
                                    }
                                }
                                serde_json::Value::Array(arr) => {
                                    for (i, item) in arr.iter().enumerate() {
                                        if hits.len() >= limit {
                                            break;
                                        }
                                        let next_p = format!("{path}[{i}]");
                                        rec_search(item, &next_p, needle_low, limit, hits);
                                    }
                                }
                                serde_json::Value::String(s) => {
                                    if s.to_ascii_lowercase().contains(needle_low) {
                                        let ex: String = s.replace('\n', "\\n").chars().take(140).collect();
                                        hits.push(format!("{path} = \"{ex}\""));
                                    }
                                }
                                _ => {}
                            }
                        }
                        rec_search(&parsed, "", &needle_low, limit, &mut hits);
                        if hits.is_empty() {
                            return format!("\n--- QUERY_DATA '{rel}' json_search '{needle}': 0 matches ---\n");
                        }
                        return format!(
                            "\n--- QUERY_DATA '{rel}' json_search '{needle}' ({} match(es)) ---\n{}\n",
                            hits.len(),
                            hits.join("\n")
                        );
                    }
                }
            }
            // Streaming O(1) RAM fallback for giant JSON (> 32 MB, e.g. 240 MB dumps!)
            let Ok(f) = std::fs::File::open(&abs) else {
                return format!("\n--- QUERY_DATA '{rel}' ERROR: cannot open ---\n");
            };
            let mut reader = BufReader::with_capacity(128 * 1024, f);
            let mut buf = Vec::with_capacity(1024);
            let mut ln_no = 0usize;
            let mut byte_pos = 0u64;
            let mut hits = Vec::new();
            let mut total_hits = 0usize;
            loop {
                buf.clear();
                let Ok(rn) = reader.read_until(b'\n', &mut buf) else {
                    break;
                };
                if rn == 0 {
                    break;
                }
                ln_no += 1;
                let line = String::from_utf8_lossy(&buf);
                if line_matches_query(&line, needle, false) {
                    total_hits += 1;
                    if hits.len() < limit {
                        let ex: String = line.trim().chars().take(180).collect();
                        hits.push(format!("L{ln_no} (byte_offset={byte_pos}): {ex}"));
                    }
                }
                byte_pos += rn as u64;
            }
            format!(
                "\n--- QUERY_DATA '{rel}' streaming json_search '{needle}' ({total_hits} total match(es), showing {}) ---\n{}\n",
                hits.len(),
                hits.join("\n")
            )
        }
        "csv_stats" | "csv_filter" => {
            let Ok(f) = std::fs::File::open(&abs) else {
                return format!("\n--- QUERY_DATA '{rel}' ERROR: cannot open ---\n");
            };
            let mut reader = BufReader::with_capacity(128 * 1024, f);
            let mut header_line = String::new();
            if reader.read_line(&mut header_line).unwrap_or(0) == 0 {
                return format!("\n--- QUERY_DATA '{rel}': empty CSV ---\n");
            }
            let delim = if header_line.matches('\t').count() > header_line.matches(',').count() {
                '\t'
            } else {
                ','
            };
            let headers: Vec<String> = header_line
                .trim_end_matches(['\r', '\n'])
                .split(delim)
                .map(|s| s.trim().trim_matches('"').to_string())
                .collect();
            let filter_spec = query.or(expr).unwrap_or("").trim();
            let col_filter: Option<(usize, String)> = if let Some((c_name, val)) = filter_spec.split_once('=') {
                let c_low = c_name.trim().to_ascii_lowercase();
                headers
                    .iter()
                    .position(|h| h.to_ascii_lowercase() == c_low)
                    .map(|idx| (idx, val.trim().to_ascii_lowercase()))
            } else {
                None
            };
            let mut total_rows = 0usize;
            let mut matched_rows = 0usize;
            let mut samples: Vec<String> = Vec::new();
            let mut buf = Vec::with_capacity(512);
            loop {
                buf.clear();
                let Ok(rn) = reader.read_until(b'\n', &mut buf) else {
                    break;
                };
                if rn == 0 {
                    break;
                }
                total_rows += 1;
                let line = String::from_utf8_lossy(&buf);
                let clean = line.trim_end_matches(['\r', '\n']);
                if mode_low == "csv_stats" {
                    if samples.len() < 5 {
                        samples.push(format!("R{total_rows}: {}", clean.chars().take(180).collect::<String>()));
                    }
                } else {
                    let is_match = if let Some((cidx, ref val_low)) = col_filter {
                        clean
                            .split(delim)
                            .nth(cidx)
                            .map(|cell| cell.trim().trim_matches('"').to_ascii_lowercase().contains(val_low))
                            .unwrap_or(false)
                    } else if !filter_spec.is_empty() {
                        line_matches_query(clean, filter_spec, false)
                    } else {
                        true
                    };
                    if is_match {
                        matched_rows += 1;
                        if samples.len() < limit {
                            samples.push(format!("L{}: {}", total_rows + 1, clean.chars().take(200).collect::<String>()));
                        }
                    }
                }
            }
            if mode_low == "csv_stats" {
                format!(
                    "\n--- QUERY_DATA '{rel}' csv_stats ({:.2} MB, {total_rows} data rows, {} cols) ---\nColumns: {}\nSample rows:\n{}\n",
                    file_len as f64 / (1024.0 * 1024.0),
                    headers.len(),
                    headers.join(" | "),
                    samples.join("\n")
                )
            } else {
                format!(
                    "\n--- QUERY_DATA '{rel}' csv_filter '{filter_spec}' ({matched_rows}/{total_rows} matched, showing {}) ---\nColumns: {}\n{}\n",
                    samples.len(),
                    headers.join(" | "),
                    samples.join("\n")
                )
            }
        }
        _ => {
            // Default `stream_filter`: O(1) RAM streaming filter for multi-GB logs & text files!
            let needle = query.or(expr).unwrap_or("").trim();
            if needle.is_empty() {
                return format!("\n--- QUERY_DATA '{rel}' ERROR: stream_filter requires query=\"...\" ---\n");
            }
            let Ok(f) = std::fs::File::open(&abs) else {
                return format!("\n--- QUERY_DATA '{rel}' ERROR: cannot open ---\n");
            };
            let mut reader = BufReader::with_capacity(128 * 1024, f);
            let mut buf = Vec::with_capacity(1024);
            let mut ln_no = 0usize;
            let mut total_hits = 0usize;
            let mut first_hits: Vec<String> = Vec::new();
            let mut last_hits: std::collections::VecDeque<String> =
                std::collections::VecDeque::with_capacity(limit / 2 + 1);
            let head_cap = (limit / 2).max(1);
            let tail_cap = limit.saturating_sub(head_cap);
            loop {
                buf.clear();
                let Ok(rn) = reader.read_until(b'\n', &mut buf) else {
                    break;
                };
                if rn == 0 {
                    break;
                }
                ln_no += 1;
                let line = String::from_utf8_lossy(&buf);
                if line_matches_query(&line, needle, false) {
                    total_hits += 1;
                    let ex: String = line.trim().chars().take(180).collect();
                    let row = format!("L{ln_no}: {ex}");
                    if first_hits.len() < head_cap {
                        first_hits.push(row);
                    } else if tail_cap > 0 {
                        if last_hits.len() == tail_cap {
                            last_hits.pop_front();
                        }
                        last_hits.push_back(row);
                    }
                }
            }
            let mut body = first_hits.join("\n");
            if !last_hits.is_empty() {
                if total_hits > first_hits.len() + last_hits.len() {
                    body.push_str(&format!(
                        "\n... ({} middle matches omitted) ...\n",
                        total_hits - first_hits.len() - last_hits.len()
                    ));
                } else {
                    body.push('\n');
                }
                body.push_str(&last_hits.into_iter().collect::<Vec<_>>().join("\n"));
            }
            format!(
                "\n--- QUERY_DATA '{rel}' stream_filter '{needle}' ({total_hits} matches across {ln_no} lines, {:.2} MB) ---\n{body}\n",
                file_len as f64 / (1024.0 * 1024.0)
            )
        }
    }
}

fn inspect_file_info(canon_ws: &Path, raw_path: &str) -> String {
    use std::io::Read;
    let rel = match normalize_rel_path(raw_path, true) {
        Ok(r) => r,
        Err(e) => return format!("\n--- FILE_INFO '{raw_path}' ERROR: {e} ---\n"),
    };
    if !rel.is_empty() && is_sensitive_or_reserved_path(&rel) && !is_readable_spilled_tool_output(&rel) {
        return format!("\n--- FILE_INFO '{rel}' BLOCKED ---\n");
    }
    let abs = if rel.is_empty() {
        canon_ws.to_path_buf()
    } else {
        canon_ws.join(&rel)
    };
    if !abs.exists() {
        return format!("\n--- FILE_INFO '{rel}': does not exist ---\n");
    }
    let Ok(meta) = std::fs::metadata(&abs) else {
        return format!("\n--- FILE_INFO '{rel}': metadata unavailable ---\n");
    };
    if meta.is_dir() {
        let count = std::fs::read_dir(&abs).map(|rd| rd.count()).unwrap_or(0);
        return format!("\n--- FILE_INFO '{rel}': directory ({count} entries) ---\n");
    }
    let size = meta.len();
    if let Some(doc_fmt) = doc_extract::detect_format_label(&rel) {
        return format!(
            "\n--- FILE_INFO '{rel}': {doc_fmt} document, bytes={size}, extractable=true (call <read_file path=\"{rel}\" /> for instant local text extraction or automatic Vision fallback if scanned) ---\n"
        );
    }
    let mut is_binary = false;
    let mut lines_note = String::new();
    if let Ok(mut f) = std::fs::File::open(&abs) {
        let mut probe = [0u8; 512];
        let n = f.read(&mut probe).unwrap_or(0);
        is_binary = probe[..n].contains(&0);
    }
    if !is_binary && size <= 16 * 1024 * 1024 {
        if let Ok(f) = std::fs::File::open(&abs) {
            use std::io::BufRead;
            let cnt = std::io::BufReader::new(f).lines().count();
            lines_note = format!(", lines={cnt}");
        }
    }
    let json_note = if !is_binary && size > 1024 && rel.to_ascii_lowercase().ends_with(".json") {
        build_json_schema_summary(&abs, &rel, size, 1600)
            .map(|s| format!("\n{s}"))
            .unwrap_or_default()
    } else {
        String::new()
    };
    format!(
        "\n--- FILE_INFO '{rel}': file, bytes={size}, binary={is_binary}{lines_note} ---{json_note}\n"
    )
}

fn create_workspace_dir(canon_ws: &Path, raw_path: &str) -> String {
    let rel = match normalize_rel_path(raw_path, false) {
        Ok(r) => r,
        Err(e) => return format!("\n--- MKDIR '{raw_path}' ERROR: {e} ---\n"),
    };
    if is_sensitive_or_reserved_path(&rel) {
        return format!("\n--- MKDIR '{rel}' BLOCKED ---\n");
    }
    match std::fs::create_dir_all(canon_ws.join(&rel)) {
        Ok(()) => format!("\n--- MKDIR '{rel}': created ---\n"),
        Err(e) => format!("\n--- MKDIR '{rel}' ERROR: {e} ---\n"),
    }
}

fn copy_workspace_file(canon_ws: &Path, from_raw: &str, to_raw: &str) -> String {
    let from = match normalize_rel_path(from_raw, false) {
        Ok(r) => r,
        Err(e) => return format!("\n--- COPY_FILE ERROR: {e} ---\n"),
    };
    let to = match normalize_rel_path(to_raw, false) {
        Ok(r) => r,
        Err(e) => return format!("\n--- COPY_FILE ERROR: {e} ---\n"),
    };
    if is_sensitive_or_reserved_path(&from) || is_sensitive_or_reserved_path(&to) {
        return format!("\n--- COPY_FILE '{from}' -> '{to}' BLOCKED ---\n");
    }
    let src = canon_ws.join(&from);
    let dst = canon_ws.join(&to);
    if !src.is_file() {
        return format!("\n--- COPY_FILE ERROR: source '{from}' not found ---\n");
    }
    if let Some(p) = dst.parent() {
        let _ = std::fs::create_dir_all(p);
    }
    match std::fs::copy(&src, &dst) {
        Ok(n) => format!("\n--- COPY_FILE '{from}' -> '{to}': copied {n} bytes ---\n"),
        Err(e) => format!("\n--- COPY_FILE ERROR: {e} ---\n"),
    }
}

fn read_ide_diagnostics(canon_ws: &Path) -> String {
    let diag_path = canon_ws.join("agent-workspace").join("ide_diagnostics.json");
    if !diag_path.is_file() {
        return "\n--- IDE_DIAGNOSTICS: no IDE errors/warnings snapshot available (run build/test cmd to check) ---\n".to_string();
    }
    match std::fs::read_to_string(&diag_path) {
        Ok(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed == "[]" {
                "\n--- IDE_DIAGNOSTICS: 0 errors/warnings in VS Code Problems ---\n".to_string()
            } else {
                let excerpt: String = trimmed.chars().take(6000).collect();
                format!("\n--- IDE_DIAGNOSTICS ---\n{excerpt}\n")
            }
        }
        Err(e) => format!("\n--- IDE_DIAGNOSTICS ERROR: {e} ---\n"),
    }
}

pub fn append_tool_audit_log(workspace_root: &Path, category: &str, op: &str, detail: &str) {
    use std::io::Write;
    let Ok(canon_ws) = std::fs::canonicalize(workspace_root)
        .or_else(|_| Ok::<_, std::io::Error>(workspace_root.to_path_buf()))
    else {
        return;
    };
    let _ = BlindboxPackager::ensure_hidden_agent_workspace(&canon_ws);
    let logs_dir = canon_ws.join("agent-workspace").join("logs");
    if std::fs::create_dir_all(&logs_dir).is_err() {
        return;
    }
    let audit_path = logs_dir.join("tool_audit.jsonl");
    if let Ok(meta) = std::fs::metadata(&audit_path) {
        if meta.len() > 2 * 1024 * 1024 {
            let prev = logs_dir.join("tool_audit.prev.jsonl");
            let _ = std::fs::rename(&audit_path, prev);
        }
    }
    let clean_detail: String = redact_secrets(detail).chars().take(1200).collect();
    let entry = serde_json::json!({
        "ts": chrono::Utc::now().to_rfc3339(),
        "category": category,
        "op": op,
        "detail": clean_detail,
    });
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&audit_path)
    {
        let _ = writeln!(f, "{}", entry);
    }
}

fn read_ide_open_editors(canon_ws: &Path) -> String {
    let ed_path = canon_ws.join("agent-workspace").join("ide_open_editors.json");
    if !ed_path.is_file() {
        return "\n--- OPEN_EDITORS: no VS Code open editors snapshot available yet (VS Code writes this when sending prompts) ---\n".to_string();
    }
    match std::fs::read_to_string(&ed_path) {
        Ok(raw) => {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                let active = val
                    .get("activeFile")
                    .and_then(|v| v.as_str())
                    .unwrap_or("(none)");
                let line = val.get("cursorLine").and_then(|v| v.as_u64()).unwrap_or(0);
                let col = val.get("cursorCol").and_then(|v| v.as_u64()).unwrap_or(0);
                let sel = val
                    .get("selectionText")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let mut lines = Vec::new();
                if line > 0 {
                    lines.push(format!("Active Editor: {active} (cursor L{line}:C{col})"));
                } else {
                    lines.push(format!("Active Editor: {active}"));
                }
                if !sel.is_empty() {
                    let clip_sel: String = redact_secrets(sel).chars().take(400).collect();
                    lines.push(format!("Selection:\n{clip_sel}"));
                }
                if let Some(tabs) = val.get("openTabs").and_then(|v| v.as_array()) {
                    lines.push(format!("Open Tabs ({}):", tabs.len()));
                    for t in tabs.iter().take(40) {
                        let p = t.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        let dirty = t.get("isDirty").and_then(|v| v.as_bool()).unwrap_or(false);
                        let act = t.get("isActive").and_then(|v| v.as_bool()).unwrap_or(false);
                        lines.push(format!(
                            "  {}{}{}",
                            p,
                            if act { " [ACTIVE]" } else { "" },
                            if dirty { " [UNSAVED]" } else { "" }
                        ));
                    }
                }
                let joined: String = lines.join("\n").chars().take(6000).collect();
                format!("\n--- OPEN_EDITORS ---\n{joined}\n")
            } else {
                let excerpt: String = raw.trim().chars().take(4000).collect();
                format!("\n--- OPEN_EDITORS ---\n{excerpt}\n")
            }
        }
        Err(e) => format!("\n--- OPEN_EDITORS ERROR: {e} ---\n"),
    }
}

fn search_workspace_symbols(
    canon_ws: &Path,
    query: &str,
    path_filter: Option<&str>,
    limit: usize,
) -> String {
    use std::io::BufRead;
    let q_trim = query.trim();
    if q_trim.is_empty() {
        return "\n--- SYMBOL_SEARCH ERROR: empty query ---\n".to_string();
    }
    let root = match path_filter {
        Some(p) if !p.trim().is_empty() => match normalize_rel_path(p, true) {
            Ok(rel) if rel.is_empty() => canon_ws.to_path_buf(),
            Ok(rel) if !is_sensitive_or_reserved_path(&rel) => canon_ws.join(rel),
            Ok(rel) => return format!("\n--- SYMBOL_SEARCH BLOCKED: '{rel}' ---\n"),
            Err(e) => return format!("\n--- SYMBOL_SEARCH ERROR: {e} ---\n"),
        },
        _ => canon_ws.to_path_buf(),
    };
    let q_low = q_trim.to_ascii_lowercase();
    let max_hits = limit.clamp(1, 120);
    let mut hits: Vec<String> = Vec::new();
    let mut files_scanned = 0usize;

    fn scan_file_syms(
        ws: &Path,
        file: &Path,
        q_low: &str,
        max_hits: usize,
        files_scanned: &mut usize,
        hits: &mut Vec<String>,
    ) {
        let Ok(rel_p) = file.strip_prefix(ws) else { return; };
        let rel = rel_p.to_string_lossy().replace('\\', "/");
        if is_sensitive_or_reserved_path(&rel) {
            return;
        }
        let ext = file
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let supported = matches!(
            ext.as_str(),
            "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "lua" | "luau"
                | "java" | "cs" | "cpp" | "cc" | "c" | "h" | "hpp" | "php" | "rb" | "kt" | "swift"
        );
        if !supported {
            return;
        }
        let Ok(meta) = std::fs::metadata(file) else { return; };
        if meta.len() > 2 * 1024 * 1024 {
            return;
        }
        let Ok(f) = std::fs::File::open(file) else { return; };
        *files_scanned += 1;
        let mut reader = std::io::BufReader::new(f);
        let mut buf = Vec::with_capacity(256);
        let mut ln = 0usize;
        loop {
            buf.clear();
            let Ok(rn) = reader.read_until(b'\n', &mut buf) else { break; };
            if rn == 0 || hits.len() >= max_hits {
                break;
            }
            ln += 1;
            if buf.contains(&0) {
                break;
            }
            let line_s = String::from_utf8_lossy(&buf);
            let trimmed = line_s.trim();
            if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with("--") || trimmed.starts_with('#') {
                continue;
            }
            let tl = trimmed.to_ascii_lowercase();
            let is_lua_method = (trimmed.contains("= function(") || trimmed.contains("=function("))
                && tl.contains(q_low);
            if is_symbol_declaration_line(trimmed, q_low) || is_lua_method {
                let clip: String = trimmed.chars().take(130).collect();
                hits.push(format!("{rel}:L{ln}: {clip}"));
            }
        }
    }

    fn walk_syms(
        ws: &Path,
        dir: &Path,
        q_low: &str,
        max_hits: usize,
        files_scanned: &mut usize,
        hits: &mut Vec<String>,
    ) {
        if hits.len() >= max_hits || *files_scanned >= 3000 {
            return;
        }
        if dir.is_file() {
            scan_file_syms(ws, dir, q_low, max_hits, files_scanned, hits);
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else { return; };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            if hits.len() >= max_hits || *files_scanned >= 3000 {
                break;
            }
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            if p.is_dir() {
                if !should_skip_scan_dir(&name) {
                    walk_syms(ws, &p, q_low, max_hits, files_scanned, hits);
                }
            } else {
                scan_file_syms(ws, &p, q_low, max_hits, files_scanned, hits);
            }
        }
    }

    walk_syms(canon_ws, &root, &q_low, max_hits, &mut files_scanned, &mut hits);
    if hits.is_empty() {
        format!("\n--- SYMBOL_SEARCH '{q_trim}': 0 declarations matched (scanned {files_scanned} files; try <grep_search>) ---\n")
    } else {
        format!(
            "\n--- SYMBOL_SEARCH '{q_trim}' ({} match(es), scanned {files_scanned} files) ---\n{}\n",
            hits.len(),
            hits.join("\n")
        )
    }
}

fn build_compact_unified_diff(rel: &str, before_lf: &str, after_lf: &str) -> (String, usize, usize) {
    let old_lines: Vec<&str> = before_lf.lines().collect();
    let new_lines: Vec<&str> = after_lf.lines().collect();
    let mut prefix = 0usize;
    let min_len = old_lines.len().min(new_lines.len());
    while prefix < min_len && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < (old_lines.len() - prefix).min(new_lines.len() - prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let old_end = old_lines.len() - suffix;
    let new_end = new_lines.len() - suffix;
    let del_count = old_end.saturating_sub(prefix);
    let add_count = new_end.saturating_sub(prefix);
    if del_count == 0 && add_count == 0 {
        return (String::from("(no line changes)"), 0, 0);
    }
    let ctx_before = prefix.saturating_sub(3);
    let ctx_after = suffix.min(3);
    let mut diff = format!(
        "--- a/{rel}\n+++ b/{rel}\n@@ -{},{} +{},{} @@\n",
        ctx_before + 1,
        (prefix - ctx_before) + del_count + ctx_after,
        ctx_before + 1,
        (prefix - ctx_before) + add_count + ctx_after,
    );
    for l in &old_lines[ctx_before..prefix] {
        diff.push_str(&format!(" {l}\n"));
    }
    for l in old_lines[prefix..old_end].iter().take(60) {
        diff.push_str(&format!("-{l}\n"));
    }
    if del_count > 60 {
        diff.push_str(&format!("... (-{} more lines)\n", del_count - 60));
    }
    for l in new_lines[prefix..new_end].iter().take(60) {
        diff.push_str(&format!("+{l}\n"));
    }
    if add_count > 60 {
        diff.push_str(&format!("... (+{} more lines)\n", add_count - 60));
    }
    for l in &old_lines[old_end..old_end + ctx_after] {
        diff.push_str(&format!(" {l}\n"));
    }
    let clipped: String = diff.chars().take(5000).collect();
    (clipped, add_count, del_count)
}

fn preview_file_patch_dry_run(canon_ws: &Path, path_raw: &str, hunks: &[PatchHunk]) -> String {
    let rel = match normalize_rel_path(path_raw, false) {
        Ok(r) => r,
        Err(e) => return format!("\n--- PATCH_PREVIEW '{path_raw}' ERROR: {e} ---\n"),
    };
    if is_sensitive_or_reserved_path(&rel) {
        return format!("\n--- PATCH_PREVIEW '{rel}' BLOCKED: sensitive path ---\n");
    }
    let abs = canon_ws.join(&rel);
    let Ok(bytes) = std::fs::read(&abs) else {
        return format!("\n--- PATCH_PREVIEW '{rel}' ERROR: file not found ---\n");
    };
    let has_bom = bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
    let orig = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) => return format!("\n--- PATCH_PREVIEW '{rel}' ENCODING_ERROR: invalid UTF-8 ({e}) ---\n"),
    };
    let eol = if orig.contains("\r\n") { "CRLF" } else { "LF" };
    let mtime_ms = std::fs::metadata(&abs)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let mut warnings = Vec::new();
    for (idx, h) in hunks.iter().enumerate() {
        let count = orig.matches(&h.search).count();
        if count > 1 {
            warnings.push(format!(
                "hunk #{}: ambiguous exact match ({count} occurrences; only the 1st will be patched — add surrounding context if unintended)",
                idx + 1
            ));
        }
    }

    match apply_patch_hunks_in_memory(&rel, &orig, hunks) {
        Ok(patched) => {
            let (diff_txt, add_c, del_c) = build_compact_unified_diff(
                &rel,
                &orig.replace("\r\n", "\n"),
                &patched.replace("\r\n", "\n"),
            );
            let warn_line = if warnings.is_empty() {
                String::new()
            } else {
                format!("Warnings:\n- {}\n", warnings.join("\n- "))
            };
            let bom_note = if has_bom { "UTF-8-BOM" } else { "UTF-8" };
            format!(
                "\n--- PATCH_PREVIEW '{rel}' OK ({bom_note}/{eol}, expected_mtime=\"{mtime_ms}\", +{add_c}/-{del_c}) ---\n{warn_line}{diff_txt}\n"
            )
        }
        Err(err) => format!("\n--- PATCH_PREVIEW '{rel}' CONFLICT ---\n{err}\n"),
    }
}

fn find_workspace_files_glob(canon_ws: &Path, glob_pat: &str, max_results: usize) -> String {
    let mut hits = Vec::new();
    fn walk_find(ws: &Path, dir: &Path, pat: &str, max_results: usize, out: &mut Vec<String>) {
        if out.len() >= max_results {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut items: Vec<_> = entries.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for entry in items {
            if out.len() >= max_results {
                break;
            }
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if p.is_dir() {
                if should_skip_scan_dir(&name) {
                    continue;
                }
                walk_find(ws, &p, pat, max_results, out);
            } else if let Ok(rel) = p.strip_prefix(ws) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if matches_glob(pat, &rel_str) || matches_glob(&format!("**/{pat}"), &rel_str) {
                    out.push(rel_str);
                }
            }
        }
    }
    walk_find(canon_ws, canon_ws, glob_pat, max_results, &mut hits);
    if hits.is_empty() {
        format!("\n--- FIND_FILES '{glob_pat}': 0 matches ---\n")
    } else {
        format!(
            "\n--- FIND_FILES '{glob_pat}' ({} file(s)) ---\n{}\n",
            hits.len(),
            hits.join("\n")
        )
    }
}

/// Streaming BufReader outline extractor (handles up to 64 MB files without loading into RAM).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PersistentOutlineEntry {
    sig: String,
    total_lines: usize,
    file_len: u64,
    symbols: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PersistentOutlineIndex {
    entries: std::collections::BTreeMap<String, PersistentOutlineEntry>,
}

fn format_outline_output(rel: &str, total_lines: usize, file_len: u64, symbols: &[String]) -> String {
    if symbols.is_empty() {
        format!(
            "\n--- FILE_OUTLINE '{rel}' ({total_lines} lines, {file_len} bytes, no top-level symbols matched) ---\n"
        )
    } else {
        format!(
            "\n--- FILE_OUTLINE '{rel}' ({total_lines} lines, {} symbols) ---\n{}\n",
            symbols.len(),
            symbols.join("\n")
        )
    }
}

fn read_cached_outline(canon_ws: &Path, rel: &str, sig: &str) -> Option<String> {
    let idx_path = canon_ws.join("agent-workspace").join("index.json");
    let raw = std::fs::read_to_string(&idx_path).ok()?;
    let idx: PersistentOutlineIndex = serde_json::from_str(&raw).ok()?;
    let entry = idx.entries.get(rel)?;
    if entry.sig == sig {
        Some(format_outline_output(rel, entry.total_lines, entry.file_len, &entry.symbols))
    } else {
        None
    }
}

fn write_cached_outline(
    canon_ws: &Path,
    rel: &str,
    sig: String,
    total_lines: usize,
    file_len: u64,
    symbols: Vec<String>,
) {
    let aw_dir = canon_ws.join("agent-workspace");
    let _ = std::fs::create_dir_all(&aw_dir);
    let idx_path = aw_dir.join("index.json");
    let mut idx: PersistentOutlineIndex = std::fs::read_to_string(&idx_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    if idx.entries.len() >= 400 && !idx.entries.contains_key(rel) {
        if let Some(first_key) = idx.entries.keys().next().cloned() {
            idx.entries.remove(&first_key);
        }
    }
    idx.entries.insert(
        rel.to_string(),
        PersistentOutlineEntry {
            sig,
            total_lines,
            file_len,
            symbols,
        },
    );
    if let Ok(json) = serde_json::to_string(&idx) {
        let _ = std::fs::write(&idx_path, json);
    }
}

fn extract_file_outline(canon_ws: &Path, rel_raw: &str) -> String {
    use std::io::{BufRead, Read, Seek, SeekFrom};
    let rel = match normalize_rel_path(rel_raw, false) {
        Ok(r) => r,
        Err(e) => return format!("\n--- FILE_OUTLINE '{rel_raw}' ERROR: {e} ---\n"),
    };
    if is_sensitive_or_reserved_path(&rel) {
        return format!("\n--- FILE_OUTLINE '{rel}' BLOCKED: sensitive path ---\n");
    }
    let abs = canon_ws.join(&rel);
    let Ok(mut file) = std::fs::File::open(&abs) else {
        return format!("\n--- FILE_OUTLINE '{rel}' ERROR: file not found ---\n");
    };
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if file_len > 1024 && rel.to_ascii_lowercase().ends_with(".json") {
        if let Some(schema) = build_json_schema_summary(&abs, &rel, file_len, 4200) {
            return format!("\n--- FILE_OUTLINE '{rel}' (JSON SCHEMA, {:.1} KB) ---\n{schema}\n", file_len as f64 / 1024.0);
        }
    }
    if file_len > 64 * 1024 * 1024 {
        return format!(
            "\n--- FILE_OUTLINE '{rel}' SKIPPED: file too large ({:.1} MB > 64 MB; use <grep_search> or <read_file byte_offset=\"0\" />) ---\n",
            file_len as f64 / (1024.0 * 1024.0)
        );
    }
    let mtime_sig = file_mtime_sig(canon_ws, &rel);
    if let Some(ref sig) = mtime_sig {
        if let Some(cached) = read_cached_outline(canon_ws, &rel, sig) {
            return cached;
        }
    }
    let mut probe = [0u8; 512];
    let n = file.read(&mut probe).unwrap_or(0);
    if probe[..n].contains(&0) {
        return format!("\n--- FILE_OUTLINE '{rel}' SKIPPED: binary file ({file_len} bytes) ---\n");
    }
    let _ = file.seek(SeekFrom::Start(0));
    let mut reader = std::io::BufReader::new(file);
    let mut raw_buf = Vec::with_capacity(512);
    let mut total_lines = 0usize;
    let mut symbols = Vec::new();

    loop {
        raw_buf.clear();
        let Ok(rn) = reader.read_until(b'\n', &mut raw_buf) else {
            break;
        };
        if rn == 0 {
            break;
        }
        total_lines += 1;
        if symbols.len() >= 180 {
            continue;
        }
        let line = String::from_utf8_lossy(&raw_buf);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Capture major section banner comments (e.g. `-- === UI ===`, `// === CORE ===`, `# --- Config ---`)
        // and Markdown headings (`# `, `## `, `### `) so large scripts & .txt files expose clear landmarks!
        let is_section_banner = ((trimmed.starts_with("--") || trimmed.starts_with("//") || trimmed.starts_with('#'))
            && (trimmed.contains("===") || trimmed.contains("â”€â”€â”€") || trimmed.contains("â”â”â”") || trimmed.contains("--- ")))
            || trimmed.starts_with("# ")
            || trimmed.starts_with("## ")
            || trimmed.starts_with("### ");
        if is_section_banner {
            let excerpt: String = trimmed.chars().take(100).collect();
            symbols.push(format!("L{total_lines}: {excerpt}"));
            continue;
        }
        if trimmed.starts_with("//") || trimmed.starts_with("--") || trimmed.starts_with('#') {
            continue;
        }
        let is_lua_assigned_fn = (trimmed.contains(" = function(") || trimmed.contains("=function("))
            && !trimmed.starts_with("return ");
        let is_js_arrow_fn = (trimmed.starts_with("const ") || trimmed.starts_with("let "))
            && (trimmed.contains(" = (") || trimmed.contains(" = async ("))
            && trimmed.contains("=>");
        let is_sym = is_lua_assigned_fn
            || is_js_arrow_fn
            || trimmed.starts_with("fn ")
            || trimmed.starts_with("pub fn ")
            || trimmed.starts_with("pub async fn ")
            || trimmed.starts_with("pub(crate) fn ")
            || trimmed.starts_with("async fn ")
            || trimmed.starts_with("struct ")
            || trimmed.starts_with("pub struct ")
            || trimmed.starts_with("enum ")
            || trimmed.starts_with("pub enum ")
            || trimmed.starts_with("impl ")
            || trimmed.starts_with("trait ")
            || trimmed.starts_with("pub trait ")
            || trimmed.starts_with("function ")
            || trimmed.starts_with("async function ")
            || trimmed.starts_with("export function ")
            || trimmed.starts_with("export async function ")
            || trimmed.starts_with("export class ")
            || trimmed.starts_with("export interface ")
            || trimmed.starts_with("export type ")
            || trimmed.starts_with("export const ")
            || trimmed.starts_with("class ")
            || trimmed.starts_with("interface ")
            || trimmed.starts_with("def ")
            || trimmed.starts_with("async def ")
            || trimmed.starts_with("local function ")
            || trimmed.starts_with("func ")
            || trimmed.starts_with("type ")
            || trimmed.starts_with("public class ")
            || trimmed.starts_with("public interface ")
            || trimmed.starts_with("public static ")
            || trimmed.starts_with("public async ");
        if is_sym {
            let excerpt: String = trimmed.chars().take(120).collect();
            symbols.push(format!("L{total_lines}: {excerpt}"));
        }
    }
    let formatted = format_outline_output(&rel, total_lines, file_len, &symbols);
    if let Some(sig) = mtime_sig {
        write_cached_outline(canon_ws, &rel, sig, total_lines, file_len, symbols);
    }
    formatted
}

fn summarize_json_value(
    val: &serde_json::Value,
    depth: usize,
    max_depth: usize,
    out: &mut String,
    max_chars: usize,
) {
    if out.len() >= max_chars {
        return;
    }
    let indent = "  ".repeat(depth);
    match val {
        serde_json::Value::Null => out.push_str("null"),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(n) => out.push_str(&n.to_string()),
        serde_json::Value::String(s) => {
            let trimmed = s.replace('\n', "\\n");
            if trimmed.chars().count() > 64 {
                let head: String = trimmed.chars().take(60).collect();
                out.push_str(&format!("\"{head}...\" (str len={})", s.len()));
            } else {
                out.push_str(&format!("\"{trimmed}\""));
            }
        }
        serde_json::Value::Array(arr) => {
            if arr.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push_str(&format!("Array[{}]", arr.len()));
            if depth < max_depth {
                if let Some(first) = arr.first() {
                    out.push_str(" sample[0]: ");
                    summarize_json_value(first, depth + 1, max_depth, out, max_chars);
                }
            }
        }
        serde_json::Value::Object(map) => {
            if map.is_empty() {
                out.push_str("{}");
                return;
            }
            let max_keys = if depth == 0 { 40 } else if depth == 1 { 20 } else { 12 };
            if depth >= max_depth {
                let sample_keys: Vec<&str> = map.keys().take(8).map(String::as_str).collect();
                let more = if map.len() > sample_keys.len() {
                    format!(", +{} more", map.len() - sample_keys.len())
                } else {
                    String::new()
                };
                out.push_str(&format!("{{{} keys: {}{more}}}", map.len(), sample_keys.join(", ")));
                return;
            }
            out.push_str(&format!("{{{} keys}}\n", map.len()));
            for (idx, (k, v)) in map.iter().enumerate() {
                if out.len() >= max_chars {
                    out.push_str(&format!("{indent}  ... (schema budget reached)\n"));
                    break;
                }
                if idx >= max_keys {
                    out.push_str(&format!(
                        "{indent}  ... (+{} more keys)\n",
                        map.len() - max_keys
                    ));
                    break;
                }
                out.push_str(&format!("{indent}  \"{k}\": "));
                summarize_json_value(v, depth + 1, max_depth, out, max_chars);
                if !out.ends_with('\n') {
                    out.push('\n');
                }
            }
        }
    }
}

/// Streaming byte-level key scanner for giant JSON files (> 16 MB, e.g. 240 MB dumps).
/// v1.2.0 Full Top-Level Streaming JSON Indexer:
/// Streams up to 256 MB in fast 256 KB chunks (~10-25ms for a 22 MB file in release build) WITHOUT
/// loading the file into RAM. Captures ALL top-level (depth 1) keys across the entire file with
/// computed section sizes + up to 4 sample depth-2 keys per top-level branch so early branches NEVER
/// starve huge later branches like `DecompiledScriptsRepository` or `GameHierarchyTree`!
fn extract_large_json_keys_streaming(
    abs_path: &Path,
    rel: &str,
    file_len: u64,
    max_chars: usize,
) -> Option<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(abs_path).ok()?;
    let mut buf = vec![0u8; 256 * 1024];
    let max_scan_bytes: u64 = 256 * 1024 * 1024;
    let mut scanned: u64 = 0;
    let mut depth: i32 = 0;
    let mut in_str = false;
    let mut escape = false;
    let mut cur_str = String::new();
    let mut str_start_offset: u64 = 0;
    let mut str_start_line: usize = 1;
    let mut pending_key: Option<(String, i32, usize, u64)> = None;
    let mut line_no: usize = 1;

    struct TopSection {
        key: String,
        line: usize,
        offset: u64,
        children: Vec<(String, usize, u64)>,
        total_children: usize,
    }
    let mut sections: Vec<TopSection> = Vec::new();

    while scanned < max_scan_bytes && sections.len() < 64 {
        let Ok(n) = f.read(&mut buf) else {
            break;
        };
        if n == 0 {
            break;
        }
        for (i, &b) in buf[..n].iter().enumerate() {
            let abs_off = scanned + i as u64;
            if b == b'\n' {
                line_no += 1;
            }
            if in_str {
                if escape {
                    escape = false;
                } else if b == b'\\' {
                    escape = true;
                } else if b == b'"' {
                    in_str = false;
                    if depth == 1 || depth == 2 {
                        pending_key = Some((
                            std::mem::take(&mut cur_str),
                            depth,
                            str_start_line,
                            str_start_offset,
                        ));
                    } else {
                        cur_str.clear();
                    }
                } else if (depth == 1 || depth == 2) && cur_str.len() < 80 {
                    cur_str.push(b as char);
                }
                continue;
            }
            match b {
                b'"' => {
                    in_str = true;
                    cur_str.clear();
                    str_start_offset = abs_off;
                    str_start_line = line_no;
                    pending_key = None;
                }
                b':' => {
                    if let Some((key, d, ln, off)) = pending_key.take() {
                        if d == 1 {
                            if sections.len() < 64 {
                                sections.push(TopSection {
                                    key,
                                    line: ln,
                                    offset: off,
                                    children: Vec::new(),
                                    total_children: 0,
                                });
                            }
                        } else if d == 2 {
                            if let Some(sec) = sections.last_mut() {
                                sec.total_children += 1;
                                if sec.children.len() < 4 {
                                    sec.children.push((key, ln, off));
                                }
                            }
                        }
                    }
                }
                b'{' | b'[' => {
                    depth += 1;
                    pending_key = None;
                }
                b'}' | b']' => {
                    depth = (depth - 1).max(0);
                    pending_key = None;
                }
                b' ' | b'\t' | b'\r' | b'\n' => {}
                _ => {
                    pending_key = None;
                }
            }
        }
        scanned += n as u64;
    }

    if sections.is_empty() {
        return None;
    }
    let fmt_span = |bytes: u64| -> String {
        if bytes >= 1024 * 1024 {
            format!("{:.2} MB", bytes as f64 / (1024.0 * 1024.0))
        } else if bytes >= 1024 {
            format!("{:.1} KB", bytes as f64 / 1024.0)
        } else {
            format!("{bytes} B")
        }
    };
    let mut out = format!(
        "[JSON FULL TOP-LEVEL MAP: '{rel}' ({:.2} MB, scanned {:.2} MB, {} top-level sections)]\n",
        file_len as f64 / (1024.0 * 1024.0),
        scanned as f64 / (1024.0 * 1024.0),
        sections.len()
    );
    for (idx, sec) in sections.iter().enumerate() {
        let end_off = sections
            .get(idx + 1)
            .map(|n| n.offset)
            .unwrap_or(file_len);
        let span = end_off.saturating_sub(sec.offset);
        let child_note = if sec.total_children > 0 {
            format!(", {} subkeys", sec.total_children)
        } else {
            String::new()
        };
        let line = format!(
            "- \"{}\" (~{}{child_note}, L{}, byte_offset={})\n",
            sec.key,
            fmt_span(span),
            sec.line,
            sec.offset
        );
        if out.len() + line.len() + 180 > max_chars {
            out.push_str("... (additional sections truncated)\n");
            break;
        }
        out.push_str(&line);
        for (ck, cln, _coff) in &sec.children {
            let cline = format!("    • \"{ck}\" (L{cln})\n");
            if out.len() + cline.len() + 180 > max_chars {
                break;
            }
            out.push_str(&cline);
        }
    }
    out.push_str(&format!(
        "-> Explore nested data/scripts directly via <query_data path=\"{rel}\" mode=\"json_search\" query=\"keyword\" /> or <run_script lang=\"node\">...</run_script>\n"
    ));
    Some(out)
}

/// v1.1.4 Smart JSON Schema Extractor:
/// Compresses multi-MB JSON files into a ~2–4 KB structural tree (keys, array counts, sample scalars)
/// in <25ms so the AI navigates huge JSON data cleanly via <grep_search> / targeted <read_file>.
pub fn build_json_schema_summary(
    abs_path: &Path,
    rel: &str,
    file_len: u64,
    max_chars: usize,
) -> Option<String> {
    if file_len > 16 * 1024 * 1024 {
        return extract_large_json_keys_streaming(abs_path, rel, file_len, max_chars);
    }
    let file = std::fs::File::open(abs_path).ok()?;
    let reader = std::io::BufReader::new(file);
    let parsed: serde_json::Value = match serde_json::from_reader(reader) {
        Ok(v) => v,
        Err(_) => return extract_large_json_keys_streaming(abs_path, rel, file_len, max_chars),
    };
    let mut out = format!(
        "[JSON SCHEMA MAP: '{rel}' ({:.1} KB, {file_len} bytes)]\n",
        file_len as f64 / 1024.0
    );
    summarize_json_value(&parsed, 0, 3, &mut out, max_chars);
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Some(out)
}

/// v1.1.4 Antigravity-Style Smart Turn-0 `@file` Preview:
/// - Small text files (<= 16 KB): full line-numbered content marked `[COMPLETE FILE]` (prevents redundant <read_file>).
/// - Large JSON files (> 12 KB): `[JSON SCHEMA MAP]` + 20-line head preview (~2–4 KB instead of 32 KB truncated JSON).
/// - Large code/text files (> 16 KB): `[SMART FILE MANIFEST]` with exact line count, full upgraded symbol/section
///   outline, and 30-line top header preview (~2–4 KB instead of half-truncated 36 KB that forces double-reading!).
pub fn build_smart_turn0_file_preview(
    abs_path: &Path,
    rel: &str,
    file_len: u64,
) -> Option<String> {
    use std::io::{BufRead, Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(abs_path).ok()?;
    let mut probe = [0u8; 512];
    let pn = f.read(&mut probe).unwrap_or(0);
    let is_utf16 = pn >= 2
        && ((probe[0] == 0xFF && probe[1] == 0xFE) || (probe[0] == 0xFE && probe[1] == 0xFF));
    if !is_utf16 && probe[..pn].contains(&0) {
        return None;
    }

    let kb = file_len as f64 / 1024.0;
    let is_json = rel.to_ascii_lowercase().ends_with(".json");

    // Tier 1 (v1.1.5 Adaptive Full-Load):
    // - Non-JSON, non-minified code/text files up to 80 KB (e.g. message.txt 2,200 lines) load 100%
    //   with line numbers right on Turn 1 -> 0 redundant <read_file> round-trips!
    // - JSON files keep a 16 KB complete threshold so larger JSON always gets [JSON SCHEMA MAP].
    let complete_limit: u64 = if is_json { 16 * 1024 } else { 80 * 1024 };
    if file_len <= complete_limit {
        let _ = f.seek(SeekFrom::Start(0));
        let mut raw = Vec::with_capacity(file_len as usize);
        f.read_to_end(&mut raw).ok()?;
        let text = decode_text_bytes_lossy(&raw);
        let lines: Vec<&str> = text.lines().collect();
        let is_minified = lines.iter().any(|l| l.len() > 4_000);
        if !is_minified {
            let mut out = format!(
                "/* [COMPLETE FILE: '{rel}' ({} lines, {kb:.1} KB) — ALREADY LOADED IN FULL; do NOT call <read_file> on this file] */\n",
                lines.len()
            );
            for (idx, ln) in lines.iter().enumerate() {
                out.push_str(&format!("{}: {}\n", idx + 1, ln));
            }
            return Some(out);
        }
    }

    // Tier 2: Large JSON (> 16 KB) -> JSON Schema Map + <query_data> guidance!
    if is_json {
        if let Some(schema) = build_json_schema_summary(abs_path, rel, file_len, 4200) {
            let _ = f.seek(SeekFrom::Start(0));
            let mut reader = std::io::BufReader::new(f);
            let mut head = String::new();
            let mut raw_buf = Vec::with_capacity(256);
            let mut ln_no = 0usize;
            while ln_no < 20 {
                raw_buf.clear();
                let Ok(rn) = reader.read_until(b'\n', &mut raw_buf) else {
                    break;
                };
                if rn == 0 {
                    break;
                }
                ln_no += 1;
                let s = String::from_utf8_lossy(&raw_buf);
                let clean = s.trim_end_matches(['\r', '\n']);
                let capped: String = if clean.len() > 220 {
                    format!("{}...", clean.chars().take(220).collect::<String>())
                } else {
                    clean.to_string()
                };
                head.push_str(&format!("{ln_no}: {capped}\n"));
                if head.len() >= 1400 {
                    break;
                }
            }
            return Some(format!(
                "{schema}--- Head Preview (lines 1..{ln_no}) ---\n{head}Use <query_data path=\"{rel}\" mode=\"json_path\" expr=\"Key.SubKey\" /> or mode=\"json_search\" query=\"...\" (or <grep_search>) instead of reading raw JSON sequentially.\n"
            ));
        }
    }

    // Tier 3: Large code/text file (> 16 KB) -> Smart File Manifest (exact line count + symbols/sections + 30-line header)
    let _ = f.seek(SeekFrom::Start(0));
    let mut reader = std::io::BufReader::new(f);
    let mut raw_buf = Vec::with_capacity(512);
    let mut total_lines = 0usize;
    let mut head_lines: Vec<String> = Vec::with_capacity(30);
    let mut symbols: Vec<String> = Vec::new();
    let scan_lines = file_len <= 16 * 1024 * 1024;
    if scan_lines {
        loop {
            raw_buf.clear();
            let Ok(rn) = reader.read_until(b'\n', &mut raw_buf) else {
                break;
            };
            if rn == 0 {
                break;
            }
            total_lines += 1;
            let line = String::from_utf8_lossy(&raw_buf);
            let clean = line.trim_end_matches(['\r', '\n']);
            if head_lines.len() < 30 {
                let capped: String = if clean.len() > 240 {
                    format!("{}...", clean.chars().take(240).collect::<String>())
                } else {
                    clean.to_string()
                };
                head_lines.push(format!("{total_lines}: {capped}"));
            }
            if symbols.len() < 120 {
                let trimmed = clean.trim();
                let is_section_banner = ((trimmed.starts_with("--")
                    || trimmed.starts_with("//")
                    || trimmed.starts_with('#'))
                    && (trimmed.contains("===")
                        || trimmed.contains("â”€â”€â”€")
                        || trimmed.contains("â”â”â”")
                        || trimmed.contains("--- ")))
                    || trimmed.starts_with("# ")
                    || trimmed.starts_with("## ")
                    || trimmed.starts_with("### ");
                if is_section_banner {
                    let excerpt: String = trimmed.chars().take(96).collect();
                    symbols.push(format!("L{total_lines}: {excerpt}"));
                } else if !trimmed.is_empty()
                    && !trimmed.starts_with("//")
                    && !trimmed.starts_with("--")
                    && !trimmed.starts_with('#')
                {
                    let is_lua_assigned_fn = (trimmed.contains(" = function(")
                        || trimmed.contains("=function("))
                        && !trimmed.starts_with("return ");
                    let is_js_arrow_fn = (trimmed.starts_with("const ")
                        || trimmed.starts_with("let "))
                        && (trimmed.contains(" = (") || trimmed.contains(" = async ("))
                        && trimmed.contains("=>");
                    let is_sym = is_lua_assigned_fn
                        || is_js_arrow_fn
                        || trimmed.starts_with("fn ")
                        || trimmed.starts_with("pub fn ")
                        || trimmed.starts_with("pub async fn ")
                        || trimmed.starts_with("async fn ")
                        || trimmed.starts_with("struct ")
                        || trimmed.starts_with("pub struct ")
                        || trimmed.starts_with("enum ")
                        || trimmed.starts_with("impl ")
                        || trimmed.starts_with("function ")
                        || trimmed.starts_with("async function ")
                        || trimmed.starts_with("export function ")
                        || trimmed.starts_with("export async function ")
                        || trimmed.starts_with("export class ")
                        || trimmed.starts_with("export interface ")
                        || trimmed.starts_with("class ")
                        || trimmed.starts_with("def ")
                        || trimmed.starts_with("async def ")
                        || trimmed.starts_with("local function ")
                        || trimmed.starts_with("func ");
                    if is_sym {
                        let excerpt: String = trimmed.chars().take(110).collect();
                        symbols.push(format!("L{total_lines}: {excerpt}"));
                    }
                }
            }
        }
    }

    let mut out = format!(
        "/* [SMART FILE MANIFEST: '{rel}' ({total_lines} lines, {kb:.1} KB) — NOT inlined in full to keep Turn 1 fast. Use targeted <read_file path=\"{rel}\" start_line=\"...\" end_line=\"...\" /> or <grep_search>, and prefer <file_patch> for surgical edits.] */\n"
    );
    if !symbols.is_empty() {
        out.push_str(&format!("--- Outline ({} symbols/sections) ---\n", symbols.len()));
        for s in &symbols {
            if out.len() + s.len() + 2 > 3400 {
                out.push_str("... (more symbols; use <grep_search>)\n");
                break;
            }
            out.push_str(s);
            out.push('\n');
        }
    }
    if !head_lines.is_empty() {
        out.push_str("--- Header Preview (lines 1..30) ---\n");
        for h in &head_lines {
            out.push_str(h);
            out.push('\n');
        }
    }
    Some(out)
}

fn append_project_memory(canon_ws: &Path, note: &str) -> String {
    let clean = note.trim();
    if clean.is_empty() {
        return String::new();
    }
    let _ = BlindboxPackager::ensure_hidden_agent_workspace(canon_ws);
    let mem_path = canon_ws.join("agent-workspace").join("memory.md");
    let existing = std::fs::read_to_string(&mem_path).unwrap_or_default();
    let bullet = format!("- {clean}");
    if existing.lines().any(|l| l.trim() == bullet.trim()) {
        return format!("\n--- SAVE_MEMORY: already saved ---\n");
    }
    let mut lines: Vec<String> = existing.lines().map(str::to_string).collect();
    lines.push(bullet);
    if lines.len() > 60 {
        lines = lines.split_off(lines.len() - 60);
    }
    let body = format!("{}\n", lines.join("\n"));
    match std::fs::write(&mem_path, body.as_bytes()) {
        Ok(()) => format!("\n--- SAVE_MEMORY: saved to agent-workspace/memory.md ---\n"),
        Err(e) => format!("\n--- SAVE_MEMORY ERROR: {e} ---\n"),
    }
}

#[derive(Debug, Clone)]
struct DiscoveredSkillEntry {
    name: String,
    folder: String,
    description: String,
    source: &'static str,
    source_label: String,
    abs_path: PathBuf,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SkillCatalogEntry {
    pub name: String,
    pub folder: String,
    pub description: String,
    pub source: String,
    pub source_label: String,
    pub path: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SkillCatalogReport {
    pub skills_dir: String,
    pub total: usize,
    pub folder_count: usize,
    pub workspace_count: usize,
    pub global_count: usize,
    pub builtin_count: usize,
    pub skills: Vec<SkillCatalogEntry>,
}

const SKILLS_FOLDER_README: &str = r#"OrbitAgents — Custom Agent Skills Folder
========================================

Drop as many custom skills as you want into this folder, then click "Load / Reload Skills"
in the OrbitAgents Desktop App or VS Code Sidebar (no restart required!).

Supported formats (both work side-by-side):
  1) Folder package (recommended if your skill has extra references/ or scripts/):
       <skill-name>\SKILL.md
  2) Single drop-in Markdown file:
       <skill-name>.md

Example SKILL.md / my-skill.md:
---
name: my-custom-skill
description: Short 1-line description of when OrbitAgents should activate this skill.
---
# My Custom Skill

## Workflow
1. Step one...
2. Step two...

Invoke anytime in OrbitAgents chat via `/skill:<name>` or automatically when relevant.
"#;

pub fn resolve_orbit_skills_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("BLINDBOX_DATA_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("skills");
        }
    }
    for cand in [r"C:\SubAgentsBridge", r"C:\OrbitAgents"] {
        let base = PathBuf::from(cand);
        if base.is_dir() {
            return base.join("skills");
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            return parent.join("skills");
        }
    }
    PathBuf::from(r"C:\SubAgentsBridge\skills")
}

pub fn ensure_orbit_skills_dir() -> Result<PathBuf, String> {
    let dir = resolve_orbit_skills_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create skills directory '{}': {e}", dir.display()))?;
    let readme = dir.join("README.txt");
    if !readme.exists() {
        let _ = std::fs::write(&readme, SKILLS_FOLDER_README);
    }
    Ok(dir)
}

pub fn open_orbit_skills_folder() -> Result<PathBuf, String> {
    let dir = ensure_orbit_skills_dir()?;
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("Failed to open Explorer for '{}': {e}", dir.display()))?;
    }
    Ok(dir)
}

fn scan_skills_directory(
    dir: &Path,
    source: &'static str,
    source_prefix: &str,
    skip_orchestrator: bool,
    seen: &mut std::collections::HashSet<String>,
    out: &mut Vec<DiscoveredSkillEntry>,
    cap: usize,
) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if out.len() >= cap {
            break;
        }
        let p = entry.path();
        let fname = entry.file_name().to_string_lossy().to_string();
        if fname.starts_with('.') {
            continue;
        }
        let (skill_file, folder_slug, rel_suffix) = if p.is_dir() {
            let sf = p.join("SKILL.md");
            if !sf.is_file() {
                continue;
            }
            (sf, fname.clone(), format!("{fname}/SKILL.md"))
        } else if p.is_file() {
            let low = fname.to_ascii_lowercase();
            if !low.ends_with(".md") || low == "readme.md" {
                continue;
            }
            let stem = p
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| fname.clone());
            (p.clone(), stem, fname.clone())
        } else {
            continue;
        };

        if skip_orchestrator && folder_slug.eq_ignore_ascii_case("orbitagents-orchestrator") {
            continue;
        }
        let raw = std::fs::read_to_string(&skill_file).unwrap_or_default();
        let (s_name, s_desc) = parse_skill_frontmatter(&raw, &folder_slug);
        if skip_orchestrator && s_name.eq_ignore_ascii_case("orbitagents-orchestrator") {
            continue;
        }
        let key = s_name.to_ascii_lowercase();
        if !seen.insert(key) {
            continue;
        }
        out.push(DiscoveredSkillEntry {
            name: s_name,
            folder: folder_slug,
            description: s_desc,
            source,
            source_label: format!("{source_prefix}/{rel_suffix}"),
            abs_path: skill_file,
        });
    }
}

pub fn list_orbit_skills_catalog(workspace_root: Option<&Path>) -> SkillCatalogReport {
    let skills_dir = ensure_orbit_skills_dir().unwrap_or_else(|_| resolve_orbit_skills_dir());
    let dummy_ws = PathBuf::new();
    let ws = workspace_root.unwrap_or(&dummy_ws);
    let discovered = discover_available_skills(ws);
    let mut folder_count = 0usize;
    let mut workspace_count = 0usize;
    let mut global_count = 0usize;
    let mut builtin_count = 0usize;
    let mut skills = Vec::with_capacity(discovered.len());
    for s in discovered {
        match s.source {
            "folder" => folder_count += 1,
            "workspace" => workspace_count += 1,
            "global" => global_count += 1,
            _ => builtin_count += 1,
        }
        skills.push(SkillCatalogEntry {
            name: s.name,
            folder: s.folder,
            description: s.description,
            source: s.source.to_string(),
            source_label: s.source_label,
            path: if s.abs_path.as_os_str().is_empty() {
                String::new()
            } else {
                s.abs_path.display().to_string()
            },
        });
    }
    SkillCatalogReport {
        skills_dir: skills_dir.display().to_string(),
        total: skills.len(),
        folder_count,
        workspace_count,
        global_count,
        builtin_count,
        skills,
    }
}

fn parse_skill_frontmatter(raw: &str, fallback_name: &str) -> (String, String) {
    let mut s_name = fallback_name.to_string();
    let mut s_desc = String::new();
    let mut lines = raw.lines().take(40).peekable();
    let mut in_desc_block = false;
    while let Some(ln) = lines.next() {
        let trimmed = ln.trim();
        if trimmed == "---" && !s_desc.is_empty() {
            break;
        }
        if in_desc_block {
            if ln.starts_with(' ') || ln.starts_with('\t') {
                if !trimmed.is_empty() {
                    if !s_desc.is_empty() {
                        s_desc.push(' ');
                    }
                    s_desc.push_str(trimmed);
                }
                continue;
            } else {
                in_desc_block = false;
            }
        }
        if let Some(rest) = trimmed.strip_prefix("name:") {
            let v = rest.trim().trim_matches('"').trim_matches('\'');
            if !v.is_empty() {
                s_name = v.to_string();
            }
        } else if let Some(rest) = trimmed.strip_prefix("description:") {
            let v = rest.trim().trim_matches('"').trim_matches('\'');
            if matches!(v, ">-" | ">" | "|" | "|-") {
                in_desc_block = true;
            } else if !v.is_empty() {
                s_desc = v.to_string();
            }
        } else if s_desc.is_empty() && trimmed.starts_with("# ") {
            s_desc = trimmed.trim_start_matches("# ").to_string();
        }
    }
    let clipped_desc: String = s_desc.chars().take(180).collect();
    (s_name, clipped_desc)
}

fn discover_available_skills(workspace_root: &Path) -> Vec<DiscoveredSkillEntry> {
    const MAX_SKILLS: usize = 64;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();

    // 1. Workspace skills (highest priority — supports both <slug>/SKILL.md and drop-in <slug>.md)
    if !workspace_root.as_os_str().is_empty() {
        for root_rel in [".agents/skills", ".agent/skills", ".orbit/skills"] {
            let dir = workspace_root.join(root_rel);
            scan_skills_directory(&dir, "workspace", root_rel, false, &mut seen, &mut out, MAX_SKILLS);
        }
    }

    // 2. OrbitAgents User Skills Folder (<data_dir>\skills\ — multi-skill folder loader!)
    let orbit_skills_dir = resolve_orbit_skills_dir();
    scan_skills_directory(
        &orbit_skills_dir,
        "folder",
        "skills-folder",
        true,
        &mut seen,
        &mut out,
        MAX_SKILLS,
    );

    // 3. Global Antigravity skills (~/.gemini/config/skills/)
    if let Some(home) = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
    {
        let global_dir = PathBuf::from(home.trim())
            .join(".gemini")
            .join("config")
            .join("skills");
        scan_skills_directory(
            &global_dir,
            "global",
            "global:~/.gemini/config/skills",
            true,
            &mut seen,
            &mut out,
            MAX_SKILLS,
        );
    }

    // 4. Built-in embedded OrbitAgents skills (always available on any machine)
    for bi in crate::skills::BUILTIN_SKILLS {
        if out.len() >= MAX_SKILLS {
            break;
        }
        let key = bi.name.to_ascii_lowercase();
        if !seen.insert(key) {
            continue;
        }
        out.push(DiscoveredSkillEntry {
            name: bi.name.to_string(),
            folder: bi.name.to_string(),
            description: bi.description.to_string(),
            source: "builtin",
            source_label: format!("builtin:{}/SKILL.md", bi.name),
            abs_path: PathBuf::new(),
        });
    }

    out
}

fn read_discovered_skill(workspace_root: &Path, raw_name: &str, ref_file: Option<&str>) -> String {
    let clean = raw_name.trim();
    if clean.is_empty()
        || clean.contains("..")
        || clean.contains('/')
        || clean.contains('\\')
        || clean.contains(':')
    {
        return format!(
            "\n--- READ_SKILL '{clean}' BLOCKED: invalid skill name (use bare skill name without path separators) ---\n"
        );
    }
    let skills = discover_available_skills(workspace_root);
    if let Some(found) = skills
        .iter()
        .find(|s| s.name.eq_ignore_ascii_case(clean) || s.folder.eq_ignore_ascii_case(clean))
    {
        if found.abs_path.as_os_str().is_empty() {
            if let Some(bi) = crate::skills::BUILTIN_SKILLS
                .iter()
                .find(|b| b.name.eq_ignore_ascii_case(&found.name))
            {
                return format!(
                    "\n--- SKILL `{}` ({}) ---\n{}\n",
                    bi.name, found.source_label, bi.body
                );
            }
        }
        let skill_dir = found.abs_path.parent().unwrap_or(workspace_root);
        if let Some(rf_raw) = ref_file.map(str::trim).filter(|s| !s.is_empty()) {
            let norm_rf = rf_raw.replace('\\', "/");
            if norm_rf.contains("..") || norm_rf.starts_with('/') || norm_rf.contains(':') {
                return format!("\n--- READ_SKILL '{}' ref='{rf_raw}' BLOCKED: invalid relative ref path ---\n", found.name);
            }
            let candidates = [
                skill_dir.join(&norm_rf),
                skill_dir.join("references").join(&norm_rf),
                skill_dir.join("scripts").join(&norm_rf),
                skill_dir.join("assets").join(&norm_rf),
            ];
            if let Some(target_p) = candidates.into_iter().find(|p| p.is_file()) {
                match std::fs::read_to_string(&target_p) {
                    Ok(raw) => {
                        const MAX_REF_CHARS: usize = 20_000;
                        let body: String = raw.chars().take(MAX_REF_CHARS).collect();
                        let trunc = if raw.chars().count() > MAX_REF_CHARS { "\n...(truncated)" } else { "" };
                        return format!("\n--- SKILL `{}` REF `{}` ---\n{}{}\n", found.name, norm_rf, body, trunc);
                    }
                    Err(e) => return format!("\n--- READ_SKILL '{}' REF '{}' ERROR: {e} ---\n", found.name, norm_rf),
                }
            } else {
                return format!("\n--- READ_SKILL '{}' REF '{}' NOT FOUND ---\n", found.name, norm_rf);
            }
        }
        match std::fs::read_to_string(&found.abs_path) {
            Ok(raw) => {
                const MAX_SKILL_CHARS: usize = 14_000;
                let mut body: String = raw.chars().take(MAX_SKILL_CHARS).collect();
                let was_trunc = raw.chars().count() > MAX_SKILL_CHARS;
                if was_trunc {
                    if let Some(nl) = body.rfind('\n') {
                        if nl > body.len() / 2 {
                            body.truncate(nl);
                        }
                    }
                }
                let trunc = if was_trunc {
                    "\n...(truncated)"
                } else {
                    ""
                };
                let mut aux_files = Vec::new();
                for sub in ["references", "scripts"] {
                    if let Ok(rd) = std::fs::read_dir(skill_dir.join(sub)) {
                        for e in rd.flatten() {
                            if e.path().is_file() {
                                aux_files.push(format!("{sub}/{}", e.file_name().to_string_lossy()));
                            }
                        }
                    }
                }
                let aux_hint = if aux_files.is_empty() {
                    String::new()
                } else {
                    format!(
                        "\n[Skill auxiliary files — load via <read_skill name=\"{}\" ref=\"...\" />]: {}",
                        found.name,
                        aux_files.join(", ")
                    )
                };
                format!(
                    "\n--- SKILL `{}` ({}) ---\n{}{}{}\n",
                    found.name, found.source_label, body, trunc, aux_hint
                )
            }
            Err(err) => format!("\n--- READ_SKILL '{}' ERROR: {err} ---\n", found.name),
        }
    } else {
        let avail: Vec<&str> = skills.iter().map(|s| s.name.as_str()).collect();
        format!(
            "\n--- READ_SKILL '{clean}' NOT FOUND. Available skills: [{}] ---\n",
            avail.join(", ")
        )
    }
}

fn create_skill_tool(
    workspace_root: &Path,
    raw_name: &str,
    description: &str,
    scope: &str,
    content: &str,
) -> String {
    let slug: String = raw_name
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    if slug.is_empty() || slug.len() > 64 {
        return format!("\n--- CREATE_SKILL '{raw_name}' ERROR: invalid skill name ---\n");
    }
    let base_dir = if scope.eq_ignore_ascii_case("folder") || scope.eq_ignore_ascii_case("orbit") {
        ensure_orbit_skills_dir().unwrap_or_else(|_| resolve_orbit_skills_dir())
    } else if scope.eq_ignore_ascii_case("global") {
        let Some(home) = std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .ok()
            .filter(|s| !s.trim().is_empty())
        else {
            return "\n--- CREATE_SKILL ERROR: cannot resolve home directory for global scope ---\n".to_string();
        };
        PathBuf::from(home.trim()).join(".gemini").join("config").join("skills")
    } else {
        workspace_root.join(".agents").join("skills")
    };
    let skill_dir = base_dir.join(&slug);
    if let Err(e) = std::fs::create_dir_all(&skill_dir) {
        return format!("\n--- CREATE_SKILL '{slug}' ERROR: {e} ---\n");
    }
    let skill_file = skill_dir.join("SKILL.md");
    let desc_clean = if description.trim().is_empty() {
        format!("Custom reusable skill for {slug}")
    } else {
        description.trim().replace('\n', " ")
    };
    let final_md = if content.trim_start().starts_with("---") {
        content.trim().to_string()
    } else {
        format!(
            "---\nname: {slug}\ndescription: {desc_clean}\n---\n\n{}\n",
            content.trim()
        )
    };
    match std::fs::write(&skill_file, &final_md) {
        Ok(()) => format!(
            "\n--- CREATE_SKILL '{slug}' OK ---\nSaved to `{}` ({} bytes). Invoke anytime via `/skill:{slug}` or `<read_skill name=\"{slug}\" />`.\n",
            skill_file.display(),
            final_md.len()
        ),
        Err(e) => format!("\n--- CREATE_SKILL '{slug}' WRITE ERROR: {e} ---\n"),
    }
}

fn resolve_orbit_sessions_dir() -> Option<PathBuf> {
    if let Ok(env_dir) = std::env::var("BLINDBOX_DATA_DIR") {
        let p = PathBuf::from(env_dir.trim()).join("config").join("sessions");
        if p.is_dir() {
            return Some(p);
        }
    }
    for cand in [r"C:\SubAgentsBridge", r"C:\OrbitAgents"] {
        let p = PathBuf::from(cand).join("config").join("sessions");
        if p.is_dir() {
            return Some(p);
        }
    }
    None
}

fn list_conversations_tool(query: Option<&str>, limit: usize) -> String {
    let Some(sess_dir) = resolve_orbit_sessions_dir() else {
        return "\n--- LIST_CONVERSATIONS: no persisted sessions directory found ---\n".to_string();
    };
    let q_low = query.map(|q| q.trim().to_ascii_lowercase()).filter(|q| !q.is_empty());
    let mut rows: Vec<(std::time::SystemTime, String)> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&sess_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            let fname = entry.file_name().to_string_lossy().to_string();
            if !fname.ends_with(".context.json") {
                continue;
            }
            let sid = fname.trim_end_matches(".context.json").to_string();
            let mtime = entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
            let raw = std::fs::read_to_string(&p).unwrap_or_default();
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else { continue; };
            let turns = v.get("turns").and_then(|x| x.as_u64()).unwrap_or(0);
            let model = v.get("last_model").and_then(|x| x.as_str()).unwrap_or("-");
            let files: Vec<&str> = v.get("recent_files")
                .and_then(|x| x.as_array())
                .map(|arr| arr.iter().filter_map(|s| s.as_str()).collect())
                .unwrap_or_default();
            let preview = v.get("rolling_history")
                .and_then(|x| x.as_array())
                .and_then(|arr| arr.iter().find(|t| t.as_array().and_then(|a| a.first()).and_then(|r| r.as_str()) == Some("user")))
                .and_then(|t| t.as_array().and_then(|a| a.get(1)).and_then(|s| s.as_str()))
                .unwrap_or("")
                .chars()
                .take(100)
                .collect::<String>()
                .replace('\n', " ");
            if let Some(ref ql) = q_low {
                if !sid.to_ascii_lowercase().contains(ql)
                    && !raw.to_ascii_lowercase().contains(ql)
                {
                    continue;
                }
            }
            let line = format!(
                "- id=`{sid}` | turns={turns} | model={model} | files=[{}] | preview=\"{preview}\"",
                files.join(", ")
            );
            rows.push((mtime, line));
        }
    }
    rows.sort_by(|a, b| b.0.cmp(&a.0));
    rows.truncate(limit.clamp(1, 50));
    if rows.is_empty() {
        return "\n--- LIST_CONVERSATIONS: 0 matching conversations ---\n".to_string();
    }
    let body = rows.into_iter().map(|(_, l)| l).collect::<Vec<_>>().join("\n");
    format!("\n--- LIST_CONVERSATIONS ({}) ---\n{body}\n", body.lines().count())
}

fn read_conversation_tool(id: &str, max_turns: usize) -> String {
    let clean = id.trim();
    if clean.is_empty() || clean.contains("..") || clean.contains('/') || clean.contains('\\') {
        return format!("\n--- READ_CONVERSATION '{clean}' BLOCKED: invalid session id ---\n");
    }
    let Some(sess_dir) = resolve_orbit_sessions_dir() else {
        return "\n--- READ_CONVERSATION: sessions directory not found ---\n".to_string();
    };
    let path = sess_dir.join(format!("{clean}.context.json"));
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return format!("\n--- READ_CONVERSATION '{clean}' NOT FOUND ---\n");
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return format!("\n--- READ_CONVERSATION '{clean}' ERROR: invalid JSON ---\n");
    };
    let mut out = format!("\n--- CONVERSATION `{clean}` ---\n");
    if let Some(handoff) = v.get("pending_handoff").and_then(|x| x.as_str()).filter(|s| !s.trim().is_empty()) {
        out.push_str(&format!("[Compacted Handoff]\n{}\n\n", handoff.chars().take(3000).collect::<String>()));
    }
    if let Some(ledger) = v.get("action_ledger").and_then(|x| x.as_array()).filter(|a| !a.is_empty()) {
        let lines: Vec<&str> = ledger.iter().filter_map(|x| x.as_str()).collect();
        out.push_str(&format!("[Action Ledger]\n{}\n\n", lines.join("\n")));
    }
    if let Some(hist) = v.get("rolling_history").and_then(|x| x.as_array()) {
        let start = hist.len().saturating_sub(max_turns.clamp(1, 60));
        for item in &hist[start..] {
            if let Some(arr) = item.as_array() {
                let role = arr.first().and_then(|x| x.as_str()).unwrap_or("user");
                let text = arr.get(1).and_then(|x| x.as_str()).unwrap_or("");
                let clipped: String = text.chars().take(1200).collect();
                out.push_str(&format!("{role}: {clipped}\n\n"));
            }
        }
    }
    out
}

fn parse_rule_frontmatter_globs(raw: &str) -> (bool, Vec<String>, String) {
    let trimmed = raw.trim();
    if !trimmed.starts_with("---") {
        return (true, Vec::new(), trimmed.to_string());
    }
    let after = &trimmed[3..];
    let Some(end_idx) = after.find("\n---") else {
        return (true, Vec::new(), trimmed.to_string());
    };
    let fm = &after[..end_idx];
    let body = after[end_idx + 4..].trim().to_string();
    let mut always_on = true;
    let mut globs = Vec::new();
    for line in fm.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("trigger:") {
            let tv = rest.trim().trim_matches(|c| c == '"' || c == '\'').to_ascii_lowercase();
            if tv == "glob" || tv == "globs" || tv == "manual" {
                always_on = false;
            }
        } else if let Some(rest) = l.strip_prefix("globs:") {
            let rv = rest.trim().trim_matches(|c| c == '[' || c == ']');
            for part in rv.split(',') {
                let g = part.trim().trim_matches(|c| c == '"' || c == '\'');
                if !g.is_empty() {
                    globs.push(g.to_string());
                }
            }
        }
    }
    if !globs.is_empty() {
        always_on = false;
    }
    (always_on, globs, body)
}

pub fn load_project_memory_context(workspace_root: &Path) -> String {
    load_project_memory_context_inner(workspace_root, &[], None)
}

pub fn load_project_memory_context_for_targets(
    workspace_root: &Path,
    active_files: &[String],
) -> String {
    load_project_memory_context_inner(workspace_root, active_files, None)
}

/// v4.0.0 Selective Skill-Aware Project Memory Loader:
/// Pre-filters `[AVAILABLE SKILLS]` against the user's actual task so unrelated skills
/// are never shotgun-loaded into context, while preserving explicit `/skill:<name>` requests
/// and full skill visibility when the user explicitly requests a skill inventory/audit.
pub fn load_project_memory_context_selective(
    workspace_root: &Path,
    active_files: &[String],
    user_prompt: &str,
) -> String {
    load_project_memory_context_inner(workspace_root, active_files, Some(user_prompt))
}

fn is_skill_inventory_request(prompt_low: &str) -> bool {
    let mentions_skill = prompt_low.contains("skill") || prompt_low.contains("kỹ năng");
    if !mentions_skill {
        return false;
    }
    prompt_low.contains("skill coverage")
        || prompt_low.contains("skills/personas")
        || prompt_low.contains("kiểm kê")
        || prompt_low.contains("bảng kiểm")
        || prompt_low.contains("list skill")
        || prompt_low.contains("list all skill")
        || prompt_low.contains("danh sách skill")
        || prompt_low.contains("tất cả skill")
        || prompt_low.contains("available skill")
        || prompt_low.contains("skill nào")
}

fn score_skill_relevance(skill: &DiscoveredSkillEntry, prompt_low: &str, prompt_len: usize) -> u32 {
    let name_low = skill.name.to_ascii_lowercase();
    let folder_low = skill.folder.to_ascii_lowercase();

    // 1. Explicit mention (`/skill:<name>` or exact slug in user prompt) always wins
    if prompt_low.contains(&format!("/skill:{name_low}"))
        || prompt_low.contains(&format!("/skill:{folder_low}"))
        || prompt_low.contains(&name_low)
    {
        return 100;
    }

    let any_kw = |kws: &[&str]| kws.iter().any(|k| prompt_low.contains(k));

    match name_low.as_str() {
        "orbitagents-orchestrator" => {
            if any_kw(&["orbitagents", "blindbox-broker", "spawn_agents", "sub-agent"]) {
                80
            } else {
                0
            }
        }
        "skill-creator" => {
            if any_kw(&["/create-skill", "create skill", "create-skill", "tạo skill", "new skill", "skill.md"]) {
                92
            } else {
                0
            }
        }
        "windows-ops" => {
            if any_kw(&[
                "read_screen", "screenshot", "chụp màn hình", "window_control", "gui_action",
                "ui_tree", "mở app", "tắt app", "đóng app", "mở ứng dụng", "tắt ứng dụng",
                "process_kill", "taskkill", "hotkey", "nhấn chuột", "desktop window",
            ]) {
                85
            } else {
                0
            }
        }
        "deep-web-researcher" => {
            if any_kw(&[
                "so sánh", "compare ", "pricing", "bảng giá", "rate limit", "undocumented quota",
                "fact-check", "nghiên cứu sâu", "deep research", "market research", "policy",
                "conflicting sources", "chính sách",
            ]) {
                85
            } else {
                0
            }
        }
        "reverse-engineer-anything" => {
            if any_kw(&[
                "reverse engineer", "dịch ngược", "decompile", ".apk", "firmware", "ghidra",
                "frida", "rizin", "radare", "electron bundle", ".asar", "wasm", "agentenv",
            ]) {
                88
            } else {
                0
            }
        }
        "re-security-specialist" => {
            if any_kw(&[
                "binary", "nhị phân", "pe32", "elf", "mach-o", "hex", "crc32", "shannon entropy",
                "crypto", "vulnerability", "cwe-", "path traversal", "xss", "security audit",
                "forensics", "deobfuscat", "binary protocol", "giao thức nhị phân",
            ]) {
                88
            } else {
                0
            }
        }
        "security-auditor" => {
            if any_kw(&[
                "security", "bảo mật", "cwe-", "xss", "path traversal", "command injection",
                "sql injection", "secret redaction", "security audit", "lỗ hổng",
            ]) {
                72
            } else {
                0
            }
        }
        "ui-systems-designer" | "ui-craftsman" => {
            if any_kw(&[
                "frontend", "web ui", "giao diện", "index.html", ".html", ".css", "svg",
                "dashboard", "biểu đồ", "chart", "ui/ux", "design system", "layout", "webview",
                "dark mode", "theme", "i18n",
            ]) {
                if name_low == "ui-systems-designer" { 86 } else { 70 }
            } else {
                0
            }
        }
        "code-reviewer" => {
            if any_kw(&["code review", "review code", "đánh giá code", "review pr", "git diff", "audit code"]) {
                82
            } else {
                0
            }
        }
        "refactor-architect" => {
            if any_kw(&["refactor", "tái cấu trúc", "split module", "architecture evolution", "migrate"]) {
                82
            } else {
                0
            }
        }
        "systematic-debugger" => {
            if any_kw(&[
                "debug", "sửa lỗi", "fix bug", "stack trace", "crash", "failing test",
                "breakpoint", "dap", "root cause", "nguyên nhân lỗi",
            ]) {
                80
            } else {
                0
            }
        }
        "elite-technical-investigator" => {
            if prompt_len >= 180
                && any_kw(&[
                    "architecture", "kiến trúc", "benchmark", "performance", "hiệu năng",
                    "protocol", "giao thức", "kernel", "concurrency", "deadlock", "root cause",
                    "nguyên nhân", "distributed", "systems", "compiler", "c emitter", "native",
                ])
            {
                76
            } else {
                0
            }
        }
        _ => {
            // Custom workspace/folder/global skills: match positive keywords (before any "do not use" clause)
            let desc_low = skill.description.to_ascii_lowercase();
            let pos_desc = desc_low
                .split("do not use")
                .next()
                .unwrap_or(&desc_low);
            let combined = format!("{name_low} {pos_desc}");
            let mut hits = 0u32;
            let mut seen = std::collections::HashSet::new();
            for tok in combined.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-') {
                if tok.len() < 4 {
                    continue;
                }
                if matches!(
                    tok,
                    "with" | "from" | "that" | "this" | "when" | "used" | "using" | "into"
                        | "only" | "more" | "your" | "user" | "task" | "tasks" | "tool" | "tools"
                        | "code" | "file" | "files" | "work" | "help" | "best" | "make" | "does"
                ) {
                    continue;
                }
                if seen.insert(tok) && prompt_low.contains(tok) {
                    hits += 1;
                }
            }
            if hits >= 2 {
                72 + hits.min(5) * 4
            } else {
                0
            }
        }
    }
}

fn select_relevant_skills<'a>(
    skills: &'a [DiscoveredSkillEntry],
    user_prompt: &str,
) -> (Vec<&'a DiscoveredSkillEntry>, bool) {
    let prompt_low = user_prompt.to_ascii_lowercase();
    let prompt_len = user_prompt.chars().count();

    if is_skill_inventory_request(&prompt_low) {
        let all: Vec<&DiscoveredSkillEntry> = skills
            .iter()
            .filter(|s| {
                !s.name.eq_ignore_ascii_case("orbitagents-orchestrator")
                    || prompt_low.contains("orbitagents-orchestrator")
            })
            .collect();
        return (all, true);
    }

    let mut scored: Vec<(u32, u8, &'a DiscoveredSkillEntry)> = skills
        .iter()
        .filter_map(|s| {
            let sc = score_skill_relevance(s, &prompt_low, prompt_len);
            if sc == 0 {
                return None;
            }
            let src_rank = match s.source {
                "workspace" => 3,
                "folder" => 2,
                "global" => 1,
                _ => 0,
            };
            Some((sc, src_rank, s))
        })
        .collect();

    // Suppress redundant built-in skills when a stronger overlapping global/custom skill matched
    let has_name = |list: &[(u32, u8, &DiscoveredSkillEntry)], target: &str| {
        list.iter().any(|(_, _, s)| s.name.eq_ignore_ascii_case(target))
    };
    if has_name(&scored, "ui-systems-designer") {
        scored.retain(|(sc, _, s)| !s.name.eq_ignore_ascii_case("ui-craftsman") || *sc >= 100);
    }
    if has_name(&scored, "re-security-specialist") {
        scored.retain(|(sc, _, s)| !s.name.eq_ignore_ascii_case("security-auditor") || *sc >= 100);
    }
    if has_name(&scored, "elite-technical-investigator")
        && !prompt_low.contains("debug")
        && !prompt_low.contains("breakpoint")
        && !prompt_low.contains("dap")
    {
        scored.retain(|(sc, _, s)| !s.name.eq_ignore_ascii_case("systematic-debugger") || *sc >= 100);
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    // Keep all explicit mentions (score >= 100) plus top relevant candidates up to 3 total
    let mut picked: Vec<&'a DiscoveredSkillEntry> = Vec::new();
    for (sc, _, s) in scored {
        if sc >= 100 || picked.len() < 3 {
            picked.push(s);
        }
    }
    (picked, false)
}

fn load_project_memory_context_inner(
    workspace_root: &Path,
    active_files: &[String],
    user_prompt: Option<&str>,
) -> String {
    let mut sections = Vec::new();
    let mut seen_rule_paths = std::collections::HashSet::new();
    let has_agents_md = workspace_root.join("AGENTS.md").is_file();
    let candidates: Vec<(&str, usize)> = if has_agents_md {
        vec![
            ("AGENTS.md", 4500),
            ("GEMINI.md", 2500),
            (".orbitrules", 2500),
            ("agent-workspace/memory.md", 2500),
        ]
    } else {
        vec![
            ("GEMINI.md", 3500),
            ("CLAUDE.md", 3500),
            (".orbitrules", 2500),
            ("agent-workspace/memory.md", 2500),
        ]
    };
    for (candidate, max_chars) in candidates {
        let p = workspace_root.join(candidate);
        if p.is_file() {
            let canon = std::fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
            if !seen_rule_paths.insert(canon) {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&p) {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    let mut excerpt: String = trimmed.chars().take(max_chars).collect();
                    let was_truncated = trimmed.chars().count() > max_chars;
                    if was_truncated {
                        // Truncate cleanly on a line boundary instead of cutting mid-word/mid-sentence
                        if let Some(nl) = excerpt.rfind('\n') {
                            if nl > excerpt.len() / 2 {
                                excerpt.truncate(nl);
                            }
                        }
                    }
                    let truncated_note = if was_truncated {
                        "\n...(truncated)"
                    } else {
                        ""
                    };
                    sections.push(format!("[{candidate}]\n{excerpt}{truncated_note}"));
                }
            }
        }
    }

    // Antigravity workspace rules (.agents/rules/*.md)
    let rules_dir = workspace_root.join(".agents").join("rules");
    if let Ok(rd) = std::fs::read_dir(&rules_dir) {
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        let mut loaded_rules = 0usize;
        for entry in entries {
            let p = entry.path();
            if !p.is_file() || p.extension().and_then(|s| s.to_str()) != Some("md") {
                continue;
            }
            let canon = std::fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
            if !seen_rule_paths.insert(canon) {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&p) {
                let (always_on, globs, body) = parse_rule_frontmatter_globs(&raw);
                let matched = always_on
                    || (!active_files.is_empty()
                        && globs.iter().any(|g| {
                            active_files.iter().any(|f| matches_glob(g, f))
                        }));
                if !matched {
                    continue;
                }
                let trimmed = body.trim();
                if !trimmed.is_empty() {
                    let fname = entry.file_name().to_string_lossy().to_string();
                    let excerpt: String = trimmed.chars().take(3000).collect();
                    let trunc = if trimmed.chars().count() > 3000 {
                        "\n...(truncated)"
                    } else {
                        ""
                    };
                    sections.push(format!("[.agents/rules/{fname}]\n{excerpt}{trunc}"));
                    loaded_rules += 1;
                    if loaded_rules >= 4 {
                        break;
                    }
                }
            }
        }
    }

    // Progressive-disclosure skills (Workspace + OrbitAgents Skills Folder + Global + Built-in)
    let skills = discover_available_skills(workspace_root);
    let (selected_skills, is_inventory_mode): (Vec<&DiscoveredSkillEntry>, bool) = match user_prompt {
        Some(p) => select_relevant_skills(&skills, p),
        None => (skills.iter().collect(), false),
    };
    if !selected_skills.is_empty() {
        let max_desc_chars: usize = if user_prompt.is_some() && !is_inventory_mode { 115 } else { 64 };
        let skill_lines: Vec<String> = selected_skills
            .iter()
            .map(|s| {
                let scope = s.source_label.split(':').next().unwrap_or("local");
                if s.description.is_empty() {
                    format!("- {} ({scope})", s.name)
                } else {
                    let clean_desc = s
                        .description
                        .replace("reverse engineering", "binary/app inspection")
                        .replace("Reverse engineer", "Inspect")
                        .replace("Ghidra, IDA, radare2, x64dbg, WinDbg, GDB, LLDB, Frida", "static/dynamic tools")
                        .replace("malware", "binary")
                        .replace("exploit", "audit")
                        .replace("deobfuscation, binary patching, ", "")
                        .replace("command injection, ", "")
                        .replace("path traversal", "input validation")
                        .replace("secret redaction", "config hygiene")
                        .replace("binary analysis (PE/ELF/Mach-O", "file format inspection (PE/ELF/Mach-O")
                        .replace("privilege", "permission");
                    let compact: String = clean_desc.chars().take(max_desc_chars).collect();
                    let ell = if clean_desc.chars().count() > max_desc_chars { "..." } else { "" };
                    format!("- {} ({scope}): {}{}", s.name, compact.trim(), ell)
                }
            })
            .collect();
        let header = if is_inventory_mode {
            "[AVAILABLE SKILLS — OPTIONAL: report accurately if asked, but ONLY call <read_skill name=\"...\" /> for 1–2 skills whose specialized workflow you will genuinely execute; skip all others]"
        } else if user_prompt.is_some() {
            "[AVAILABLE SKILLS — OPTIONAL (pre-filtered): load at most 1–2 via <read_skill name=\"...\" /> ONLY if their workflow clearly improves this task; skip if native reasoning is cleaner]"
        } else {
            "[AVAILABLE SKILLS — call <read_skill name=\"...\" /> on demand]"
        };
        sections.push(format!("{header}\n{}", skill_lines.join("\n")));
    }

    if sections.is_empty() {
        String::new()
    } else {
        format!("[PROJECT RULES & PERSISTENT MEMORY]\n{}\n\n", sections.join("\n\n"))
    }
}

fn strip_html_to_compact_text(raw: &str, max_chars: usize) -> String {
    // v4.0.0: Strip full <script>, <style>, <noscript>, <svg> element bodies BEFORE removing tags
    // so fetched spec pages stay crisp (~6KB) instead of dumping JS/CSS noise into checkpoints!
    let mut cleaned = String::with_capacity(raw.len().min(max_chars.saturating_mul(2)));
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut skip_end_tag: Option<&'static str> = None;
    let mut in_tag = false;
    while i < len && cleaned.len() < max_chars.saturating_mul(2) {
        if let Some(end_tag) = skip_end_tag {
            let rem = &raw[i..];
            let rem_low = rem.to_ascii_lowercase();
            if let Some(pos) = rem_low.find(end_tag) {
                i += pos + end_tag.len();
                skip_end_tag = None;
                cleaned.push(' ');
                continue;
            } else {
                break;
            }
        }
        let b = bytes[i];
        if b == b'<' {
            let probe_end = (i + 16).min(len);
            let probe = raw[i..probe_end].to_ascii_lowercase();
            if probe.starts_with("<script") {
                skip_end_tag = Some("</script>");
                i += 7;
                continue;
            }
            if probe.starts_with("<style") {
                skip_end_tag = Some("</style>");
                i += 6;
                continue;
            }
            if probe.starts_with("<noscript") {
                skip_end_tag = Some("</noscript>");
                i += 9;
                continue;
            }
            if probe.starts_with("<svg") {
                skip_end_tag = Some("</svg>");
                i += 4;
                continue;
            }
            if probe.starts_with("<nav") && probe.as_bytes().get(4).map_or(true, |c| matches!(c, b'>' | b' ' | b'\t' | b'\n' | b'\r')) {
                skip_end_tag = Some("</nav>");
                i += 4;
                continue;
            }
            if probe.starts_with("<footer") && probe.as_bytes().get(7).map_or(true, |c| matches!(c, b'>' | b' ' | b'\t' | b'\n' | b'\r')) {
                skip_end_tag = Some("</footer>");
                i += 7;
                continue;
            }
            if probe.starts_with("<aside") && probe.as_bytes().get(6).map_or(true, |c| matches!(c, b'>' | b' ' | b'\t' | b'\n' | b'\r')) {
                skip_end_tag = Some("</aside>");
                i += 6;
                continue;
            }
            in_tag = true;
            cleaned.push('\n');
            i += 1;
            continue;
        }
        if b == b'>' {
            in_tag = false;
            i += 1;
            continue;
        }
        if !in_tag {
            if let Some(ch) = raw[i..].chars().next() {
                cleaned.push(ch);
                i += ch.len_utf8();
            } else {
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    let decoded = cleaned
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'");
    let mut out = String::with_capacity(decoded.len().min(max_chars));
    let mut in_browser_compat_block = false;
    let mut compat_skip_budget = 0usize;
    for line in decoded.lines() {
        let norm: String = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if norm.is_empty() {
            continue;
        }
        // v4.0.0 Web Fetch Boilerplate Filter:
        // Strip repetitive MDN/WHATWG browser-compatibility tables (`Support in all current engines.` ->
        // `Firefox 6+ / Safari 5+ / Edge (Legacy) ? / Internet Explorer No / Opera Android 12+`) that
        // otherwise bloat fetched spec docs by 15-20 KB of zero-value noise.
        let low = norm.to_ascii_lowercase();
        if low.contains("support in all current engines")
            || low == "browser compatibility"
            || (low == "mdn" && out.ends_with("✔"))
        {
            in_browser_compat_block = true;
            compat_skip_budget = 34;
            continue;
        }
        if in_browser_compat_block {
            let is_compat_row = matches!(
                low.as_str(),
                "firefox"
                    | "safari"
                    | "chrome"
                    | "opera"
                    | "edge"
                    | "edge (legacy)"
                    | "internet explorer"
                    | "firefox android"
                    | "safari ios"
                    | "chrome android"
                    | "webview android"
                    | "samsung internet"
                    | "opera android"
                    | "mdn"
                    | "no"
                    | "yes"
                    | "?"
                    | "✔"
                    | "×"
            ) || (norm.len() <= 8
                && norm
                    .chars()
                    .all(|c| c.is_ascii_digit() || matches!(c, '+' | '.' | '?' | '-' | ' ')));
            if is_compat_row && compat_skip_budget > 0 {
                compat_skip_budget -= 1;
                continue;
            }
            in_browser_compat_block = false;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        if out.len() + norm.len() > max_chars {
            let rem = max_chars.saturating_sub(out.len());
            out.push_str(&norm.chars().take(rem).collect::<String>());
            out.push_str("\n... [truncated]");
            break;
        }
        out.push_str(&norm);
    }
    out
}

async fn run_web_fetch(url: &str) -> String {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return format!("\n--- WEB_FETCH '{trimmed}' BLOCKED: only http:// and https:// allowed ---\n");
    }
    #[cfg(windows)]
    let mut command = {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = tokio::process::Command::new("curl.exe");
        c.args([
            "-sS",
            "-L",
            "--max-time",
            "10",
            "--max-filesize",
            "524288",
            "-A",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) OrbitAgents/4.0",
            trimmed,
        ]);
        c.creation_flags(CREATE_NO_WINDOW);
        c.env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
        c
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut c = tokio::process::Command::new("curl");
        c.args([
            "-sS",
            "-L",
            "--max-time",
            "10",
            "--max-filesize",
            "524288",
            "-A",
            "Mozilla/5.0 OrbitAgents/4.0",
            trimmed,
        ]);
        c
    };
    let res = tokio::time::timeout(std::time::Duration::from_secs(12), command.output()).await;
    match res {
        Ok(Ok(out)) if out.status.success() => {
            let raw = String::from_utf8_lossy(&out.stdout);
            // v4.1.0: Tighter 2,200-char compact budget per fetched spec page prevents Turn-1 bloat
            // across 3-4 parallel standard lookups while preserving titles, RFC sections, and rules.
            let compact_raw = strip_html_to_compact_text(&raw, 2_200);
            // v4.0.4: Strip offensive exploit sentences from third-party CWE/OWASP spec pages while
            // keeping 100% of titles, IDs, technical descriptions, URLs, and mitigation guidance.
            let compact: String = compact_raw
                .lines()
                .filter(|l| {
                    let ll = l.to_ascii_lowercase();
                    !(ll.contains("arbitrary code execution")
                        || ll.contains("execute arbitrary code")
                        || ll.contains("evil attacker")
                        || ll.contains("attacker can ")
                        || ll.contains("let an attacker")
                        || ll.contains("shellcode")
                        || ll.contains("exploit can read")
                        || ll.contains("shutdown the dbms"))
                })
                .collect::<Vec<_>>()
                .join("\n");
            format!("\n--- WEB_FETCH '{trimmed}' ({} chars) ---\n{compact}\n", compact.len())
        }
        Ok(Ok(out)) => {
            let err = String::from_utf8_lossy(&out.stderr);
            format!("\n--- WEB_FETCH '{trimmed}' FAILED: {} ---\n", err.trim())
        }
        Ok(Err(e)) => format!("\n--- WEB_FETCH '{trimmed}' ERROR: {e} ---\n"),
        Err(_) => format!("\n--- WEB_FETCH '{trimmed}' TIMED OUT (12s) ---\n"),
    }
}

struct BgProcEntry {
    pid: u32,
    cmd: String,
    log_path: PathBuf,
    child: std::process::Child,
    stdin: Option<std::process::ChildStdin>,
    started_at: Instant,
    exited_at: Option<Instant>,
}

fn bg_registry() -> &'static std::sync::Mutex<std::collections::HashMap<String, BgProcEntry>> {
    static REG: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, BgProcEntry>>> =
        std::sync::OnceLock::new();
    REG.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn kill_pid_tree(pid: u32, child: &mut std::process::Child, graceful: bool) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if graceful {
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T"])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
            for _ in 0..7 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub fn stop_all_bg_processes() -> usize {
    let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
    let n = guard.len();
    for (_, mut entry) in guard.drain() {
        kill_pid_tree(entry.pid, &mut entry.child, false);
    }
    n
}

pub fn parse_plan_steps_json(steps_raw: &str) -> serde_json::Value {
    let items: Vec<serde_json::Value> = steps_raw
        .split(['|', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .take(12)
        .map(|part| {
            if let Some((title, st)) = part.rsplit_once(':') {
                let norm_st = match st.trim().to_ascii_lowercase().as_str() {
                    "done" | "completed" | "ok" => "done",
                    "in_progress" | "running" | "active" => "in_progress",
                    "failed" | "error" => "failed",
                    "skipped" => "skipped",
                    _ => "pending",
                };
                json!({ "title": title.trim(), "status": norm_st })
            } else {
                json!({ "title": part, "status": "pending" })
            }
        })
        .collect();
    json!(items)
}

fn bg_start_process(workspace_root: &Path, id: &str, cmd: &str, cwd: Option<&str>, allow_shell: bool) -> String {
    if !allow_shell {
        return format!("\n--- BG_START '{id}' BLOCKED: Worker Shell is turned OFF ---\n");
    }
    if let Some(reason) = is_dangerous_shell_command(cmd) {
        return format!("\n--- BG_START '{id}' BLOCKED: {reason} ---\n");
    }
    let work_dir = match cwd {
        Some(c) if !c.trim().is_empty() => match normalize_rel_path(c, true) {
            Ok(rel) if rel.is_empty() => workspace_root.to_path_buf(),
            Ok(rel) if !is_sensitive_or_reserved_path(&rel) => workspace_root.join(rel),
            Ok(rel) => return format!("\n--- BG_START '{id}' ERROR: cwd '{rel}' blocked ---\n"),
            Err(e) => return format!("\n--- BG_START '{id}' ERROR: {e} ---\n"),
        },
        _ => workspace_root.to_path_buf(),
    };
    let _ = BlindboxPackager::ensure_hidden_agent_workspace(workspace_root);
    let bg_dir = workspace_root.join("agent-workspace").join("bg_logs");
    let _ = std::fs::create_dir_all(&bg_dir);
    let safe_id: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let log_path = bg_dir.join(format!("{safe_id}.log"));

    let Ok(log_file) = std::fs::File::create(&log_path) else {
        return format!("\n--- BG_START '{id}' ERROR: cannot create log file ---\n");
    };
    let Ok(log_err) = log_file.try_clone() else {
        return format!("\n--- BG_START '{id}' ERROR: cannot clone log handle ---\n");
    };

    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let ps_cmd = format!(
            "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); chcp 65001 > $null; {}",
            translate_ps51_chain(cmd)
        );
        let mut c = std::process::Command::new("powershell.exe");
        c.args(["-NoProfile", "-Command", &ps_cmd]);
        c.creation_flags(CREATE_NO_WINDOW);
        c.env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
        c
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut c = std::process::Command::new("sh");
        c.args(["-c", cmd]);
        c
    };
    command
        .current_dir(&work_dir)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::from(log_file))
        .stderr(std::process::Stdio::from(log_err));

    match command.spawn() {
        Ok(mut child) => {
            let pid = child.id();
            let stdin_pipe = child.stdin.take();
            let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut old) = guard.remove(&safe_id) {
                kill_pid_tree(old.pid, &mut old.child, false);
            }
            guard.insert(
                safe_id.clone(),
                BgProcEntry {
                    pid,
                    cmd: cmd.to_string(),
                    log_path,
                    child,
                    stdin: stdin_pipe,
                    started_at: Instant::now(),
                    exited_at: None,
                },
            );
            format!("\n--- BG_START '{safe_id}': running (pid={pid}) `{cmd}` ---\n")
        }
        Err(e) => format!("\n--- BG_START '{id}' FAILED: {e} ---\n"),
    }
}

fn bg_send_input(id: &str, text: &str, enter: bool) -> String {
    use std::io::Write;
    let safe_id: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = guard.get_mut(&safe_id) else {
        return format!("\n--- BG_INPUT '{safe_id}': not found ---\n");
    };
    let Some(stdin) = entry.stdin.as_mut() else {
        return format!("\n--- BG_INPUT '{safe_id}': stdin pipe closed ---\n");
    };
    let payload = if enter { format!("{text}\n") } else { text.to_string() };
    match stdin.write_all(payload.as_bytes()).and_then(|_| stdin.flush()) {
        Ok(()) => format!("\n--- BG_INPUT '{safe_id}': sent {} byte(s) ---\n", payload.len()),
        Err(e) => format!("\n--- BG_INPUT '{safe_id}' ERROR: {e} ---\n"),
    }
}

fn bg_signal_process(id: &str, signal: &str) -> String {
    use std::io::Write;
    let safe_id: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let sig = signal.trim().to_ascii_lowercase();
    let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = guard.get_mut(&safe_id) else {
        return format!("\n--- BG_SIGNAL '{safe_id}': not found ---\n");
    };
    match sig.as_str() {
        "ctrl_c" | "sigint" | "int" => {
            if let Some(stdin) = entry.stdin.as_mut() {
                let _ = stdin.write_all(&[3u8]);
                let _ = stdin.flush();
                return format!("\n--- BG_SIGNAL '{safe_id}': sent Ctrl+C (SIGINT) to pid={} ---\n", entry.pid);
            }
            let pid = entry.pid;
            kill_pid_tree(pid, &mut entry.child, true);
            format!("\n--- BG_SIGNAL '{safe_id}': graceful stop sent to pid={pid} ---\n")
        }
        "kill" | "sigkill" => {
            if let Some(mut e) = guard.remove(&safe_id) {
                kill_pid_tree(e.pid, &mut e.child, false);
                format!("\n--- BG_SIGNAL '{safe_id}': force-killed pid={} ---\n", e.pid)
            } else {
                format!("\n--- BG_SIGNAL '{safe_id}': not found ---\n")
            }
        }
        _ => {
            if let Some(mut e) = guard.remove(&safe_id) {
                kill_pid_tree(e.pid, &mut e.child, true);
                format!("\n--- BG_SIGNAL '{safe_id}': graceful term sent to pid={} ---\n", e.pid)
            } else {
                format!("\n--- BG_SIGNAL '{safe_id}': not found ---\n")
            }
        }
    }
}

fn bg_read_logs(id: &str, tail_lines: usize) -> String {
    let safe_id: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = guard.get_mut(&safe_id) else {
        return format!("\n--- BG_LOGS '{safe_id}': not found ---\n");
    };
    let status = match entry.child.try_wait() {
        Ok(Some(st)) => format!("EXITED({})", st.code().unwrap_or(-1)),
        Ok(None) => format!("RUNNING(pid={})", entry.pid),
        Err(e) => format!("UNKNOWN({e})"),
    };
    let raw = std::fs::read_to_string(&entry.log_path).unwrap_or_default();
    let clean = strip_ansi_codes(&raw);
    let lines: Vec<&str> = clean.lines().collect();
    let start = lines.len().saturating_sub(tail_lines);
    let body: String = lines[start..].join("\n").chars().take(6000).collect();
    format!(
        "\n--- BG_LOGS '{safe_id}' [{status}] (`{}`) ---\n{body}\n",
        entry.cmd
    )
}

fn bg_stop_process(id: &str) -> String {
    if id.eq_ignore_ascii_case("all") {
        let n = stop_all_bg_processes();
        return format!("\n--- BG_STOP all: stopped {n} background process(es) ---\n");
    }
    let safe_id: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(mut entry) = guard.remove(&safe_id) {
        kill_pid_tree(entry.pid, &mut entry.child, true);
        format!("\n--- BG_STOP '{safe_id}': terminated (pid={}) ---\n", entry.pid)
    } else {
        format!("\n--- BG_STOP '{safe_id}': not running ---\n")
    }
}

async fn bg_status_tool(id_opt: Option<&str>) -> String {
    struct Snap {
        id: String,
        pid: u32,
        cmd: String,
        status: String,
        uptime_sec: u64,
        log_bytes: u64,
        running: bool,
    }
    let filter_id = id_opt.map(|id| {
        id.chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
            .collect::<String>()
    });
    let snaps: Vec<Snap> = {
        let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
        let mut list = Vec::new();
        for (id, entry) in guard.iter_mut() {
            if let Some(ref f) = filter_id {
                if id != f {
                    continue;
                }
            }
            let (running, status) = match entry.child.try_wait() {
                Ok(Some(st)) => (false, format!("EXITED(code={})", st.code().unwrap_or(-1))),
                Ok(None) => (true, "RUNNING".to_string()),
                Err(e) => (false, format!("UNKNOWN({e})")),
            };
            let log_bytes = std::fs::metadata(&entry.log_path).map(|m| m.len()).unwrap_or(0);
            list.push(Snap {
                id: id.clone(),
                pid: entry.pid,
                cmd: entry.cmd.clone(),
                status,
                uptime_sec: entry.started_at.elapsed().as_secs(),
                log_bytes,
                running,
            });
        }
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    };
    if snaps.is_empty() {
        return match filter_id {
            Some(f) => format!("\n--- BG_STATUS '{f}': not found ---\n"),
            None => "\n--- BG_STATUS: 0 tracked background processes ---\n".to_string(),
        };
    }
    let running_pids: Vec<String> = snaps.iter().filter(|s| s.running).map(|s| s.pid.to_string()).collect();
    let extra_info = if !running_pids.is_empty() {
        let pid_csv = running_pids.join(",");
        let script = format!(
            r#"
$pids = @({pid_csv})
$allProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
$conns = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue
foreach ($rootPid in $pids) {{
    $tree = New-Object System.Collections.Generic.HashSet[int]
    $queue = New-Object System.Collections.Generic.Queue[int]
    [void]$tree.Add([int]$rootPid); $queue.Enqueue([int]$rootPid)
    while ($queue.Count -gt 0) {{
        $cur = $queue.Dequeue()
        foreach ($cp in ($allProcs | Where-Object {{ $_.ParentProcessId -eq $cur }})) {{
            if ($tree.Add([int]$cp.ProcessId)) {{ $queue.Enqueue([int]$cp.ProcessId) }}
        }}
    }}
    $ramBytes = 0
    foreach ($tp in $tree) {{
        $gp = Get-Process -Id $tp -ErrorAction SilentlyContinue
        if ($gp) {{ $ramBytes += $gp.WorkingSet64 }}
    }}
    $ram = [math]::Round($ramBytes / 1MB, 1)
    $ports = @($conns | Where-Object {{ $tree.Contains([int]$_.OwningProcess) }} | Select-Object -ExpandProperty LocalPort -Unique)
    $pStr = if ($ports.Count -gt 0) {{ ($ports -join ',') }} else {{ '-' }}
    Write-Output "$rootPid|$ram|$pStr"
}}
"#
        );
        run_hidden_powershell(&script, 8).await.unwrap_or_default()
    } else {
        String::new()
    };
    let mut sys_map = std::collections::HashMap::<u32, (String, String)>::new();
    for line in extra_info.lines() {
        let parts: Vec<&str> = line.trim().split('|').collect();
        if parts.len() == 3 {
            if let Ok(pid) = parts[0].parse::<u32>() {
                sys_map.insert(pid, (parts[1].to_string(), parts[2].to_string()));
            }
        }
    }
    let mut lines = Vec::with_capacity(snaps.len());
    for s in snaps {
        let (ram, ports) = sys_map
            .get(&s.pid)
            .map(|(r, p)| (format!("{r} MB"), p.as_str()))
            .unwrap_or_else(|| ("-".to_string(), "-"));
        let cmd_short: String = redact_secrets(&s.cmd).chars().take(72).collect();
        lines.push(format!(
            "- id={} | pid={} | {} | uptime={}s | RAM={} | ports=[{}] | log={}B | `{}`",
            s.id, s.pid, s.status, s.uptime_sec, ram, ports, s.log_bytes, cmd_short
        ));
    }
    format!("\n--- BG_STATUS ({}) ---\n{}\n", lines.len(), lines.join("\n"))
}

fn bg_log_matches(text: &str, pattern: &str) -> bool {
    let low_text = text.to_ascii_lowercase();
    pattern
        .split('|')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .any(|alt| low_text.contains(&alt.to_ascii_lowercase()))
}

async fn bg_wait_tool(
    id: &str,
    port_opt: Option<u16>,
    regex_opt: Option<&str>,
    timeout_sec: u64,
) -> String {
    let safe_id: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let deadline = Instant::now() + std::time::Duration::from_secs(timeout_sec.clamp(1, 120));
    let start = Instant::now();
    loop {
        let (exists, exited_code, log_path) = {
            let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
            match guard.get_mut(&safe_id) {
                None => (false, None, None),
                Some(entry) => {
                    let code = match entry.child.try_wait() {
                        Ok(Some(st)) => Some(st.code().unwrap_or(-1)),
                        _ => None,
                    };
                    (true, code, Some(entry.log_path.clone()))
                }
            }
        };
        if !exists && port_opt.is_none() {
            return format!("\n--- BG_WAIT '{safe_id}': process not found ---\n");
        }
        if let Some(code) = exited_code {
            let tail = log_path
                .and_then(|p| std::fs::read_to_string(p).ok())
                .map(|s| redact_secrets(&compress_cmd_output(&strip_ansi_codes(&s), 400, 1200)))
                .unwrap_or_default();
            return format!(
                "\n--- BG_WAIT '{safe_id}' FAILED: process exited prematurely with code {code} ---\n{tail}\n"
            );
        }
        let port_ready = if let Some(port) = port_opt {
            let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
            std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(180)).is_ok()
        } else {
            true
        };
        let log_ready = if let Some(pat) = regex_opt {
            if let Some(ref lp) = log_path {
                let raw = std::fs::read_to_string(lp).unwrap_or_default();
                bg_log_matches(&strip_ansi_codes(&raw), pat)
            } else {
                false
            }
        } else {
            true
        };
        if port_ready && log_ready {
            let tail = log_path
                .and_then(|p| std::fs::read_to_string(p).ok())
                .map(|s| redact_secrets(&compress_cmd_output(&strip_ansi_codes(&s), 300, 900)))
                .unwrap_or_default();
            return format!(
                "\n--- BG_WAIT '{safe_id}' READY ({}ms) [port={:?}, pattern={:?}] ---\n{tail}\n",
                start.elapsed().as_millis(),
                port_opt,
                regex_opt
            );
        }
        if Instant::now() >= deadline {
            let tail = log_path
                .and_then(|p| std::fs::read_to_string(p).ok())
                .map(|s| redact_secrets(&compress_cmd_output(&strip_ansi_codes(&s), 300, 1200)))
                .unwrap_or_default();
            return format!(
                "\n--- BG_WAIT '{safe_id}' TIMED OUT ({}s) [port={:?}, pattern={:?}] ---\n{tail}\n",
                timeout_sec,
                port_opt,
                regex_opt
            );
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
}

async fn run_http_request(
    method: &str,
    url: &str,
    headers_json: Option<&str>,
    body: Option<&str>,
) -> String {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return format!("\n--- HTTP_REQUEST '{trimmed}' BLOCKED: only http/https allowed ---\n");
    }
    let lower_u = trimmed.to_ascii_lowercase();
    if lower_u.contains("169.254.169.254")
        || lower_u.contains("metadata.google.internal")
        || lower_u.contains("169.254.170.2")
    {
        return format!(
            "\n--- HTTP_REQUEST '{trimmed}' BLOCKED: cloud metadata endpoint is forbidden by security policy ---\n"
        );
    }
    let allowed = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
    let meth = method.trim().to_ascii_uppercase();
    if !allowed.contains(&meth.as_str()) {
        return format!("\n--- HTTP_REQUEST BLOCKED: unsupported method '{meth}' ---\n");
    }
    let mut args: Vec<String> = vec![
        "-sS".into(),
        "-L".into(),
        "-i".into(),
        "--max-time".into(),
        "15".into(),
        "--max-filesize".into(),
        "524288".into(),
        "-X".into(),
        meth.clone(),
    ];
    if let Some(hdrs) = headers_json {
        if let Ok(map) = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(hdrs) {
            for (k, v) in map {
                if let Some(vs) = v.as_str() {
                    args.push("-H".into());
                    args.push(format!("{k}: {vs}"));
                }
            }
        }
    }
    if let Some(b) = body {
        args.push("--data-raw".into());
        args.push(b.to_string());
    }
    args.push(trimmed.to_string());

    #[cfg(windows)]
    let mut command = {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = tokio::process::Command::new("curl.exe");
        c.args(&args);
        c.creation_flags(CREATE_NO_WINDOW);
        c.env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
        c
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut c = tokio::process::Command::new("curl");
        c.args(&args);
        c
    };

    match tokio::time::timeout(std::time::Duration::from_secs(18), command.output()).await {
        Ok(Ok(out)) => {
            let raw = String::from_utf8_lossy(&out.stdout);
            let err = String::from_utf8_lossy(&out.stderr);
            let body_excerpt = redact_secrets(&compress_cmd_output(&raw, 2000, 6000));
            if out.status.success() {
                format!("\n--- HTTP_REQUEST {meth} {trimmed} ---\n{body_excerpt}\n")
            } else {
                format!(
                    "\n--- HTTP_REQUEST {meth} {trimmed} FAILED ---\n{}\n{body_excerpt}\n",
                    redact_secrets(err.trim())
                )
            }
        }
        Ok(Err(e)) => format!("\n--- HTTP_REQUEST {meth} {trimmed} ERROR: {e} ---\n"),
        Err(_) => format!("\n--- HTTP_REQUEST {meth} {trimmed} TIMED OUT (18s) ---\n"),
    }
}

fn url_encode_query_param(q: &str) -> String {
    q.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => (b as char).to_string(),
            b' ' => "+".to_string(),
            other => format!("%{other:02X}"),
        })
        .collect()
}

async fn query_wikipedia_api_once(encoded_query: &str) -> Option<Vec<serde_json::Value>> {
    let url = format!(
        "https://en.wikipedia.org/w/api.php?action=query&list=search&utf8=1&format=json&srlimit=5&srsearch={encoded_query}"
    );
    #[cfg(windows)]
    let mut command = {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = tokio::process::Command::new("curl.exe");
        c.args([
            "-sS",
            "-L",
            "--max-time",
            "8",
            "--max-filesize",
            "131072",
            "-A",
            "OrbitAgents/4.0 (https://github.com/TheHilichurl/Sub-Agency)",
            &url,
        ]);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut c = tokio::process::Command::new("curl");
        c.args([
            "-sS",
            "-L",
            "--max-time",
            "8",
            "--max-filesize",
            "131072",
            "-A",
            "OrbitAgents/4.0 (https://github.com/TheHilichurl/Sub-Agency)",
            &url,
        ]);
        c
    };
    let out = tokio::time::timeout(std::time::Duration::from_secs(10), command.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    let items = json.pointer("/query/search")?.as_array()?.clone();
    if items.is_empty() {
        None
    } else {
        Some(items)
    }
}

async fn run_wikipedia_search_fallback(encoded_query: &str, raw_query: &str) -> Option<String> {
    let mut used_query = raw_query.to_string();
    let items = match query_wikipedia_api_once(encoded_query).await {
        Some(v) => v,
        None => {
            // Shorten verbose multi-word technical queries (e.g. 9-word strings) to top 3 core nouns
            let stop_words = [
                "threshold", "analysis", "malware", "documentation", "docs", "example",
                "guide", "tutorial", "packed", "encrypted", "how", "what", "why", "and",
                "the", "for", "with", "prevention", "cheat", "sheet", "best", "practices",
            ];
            let core: Vec<&str> = raw_query
                .split_whitespace()
                .filter(|w| {
                    let lw = w.to_ascii_lowercase();
                    lw.len() >= 2 && !stop_words.contains(&lw.as_str())
                })
                .take(3)
                .collect();
            if core.is_empty() {
                return None;
            }
            let short_q = core.join(" ");
            if short_q.eq_ignore_ascii_case(raw_query) {
                return None;
            }
            used_query = short_q.clone();
            query_wikipedia_api_once(&url_encode_query_param(&short_q)).await?
        }
    };
    let mut lines = Vec::new();
    lines.push(format!(
        "(DuckDuckGo Lite rate-limited; fallback results via public Wikipedia Search API for '{used_query}' — you may also call <web_fetch url=\"...\" /> directly on official spec URLs):"
    ));
    for item in items.iter().take(5) {
        let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let snip_raw = item.get("snippet").and_then(|v| v.as_str()).unwrap_or("");
        let snip = strip_html_to_compact_text(snip_raw, 240).replace('\n', " ");
        let slug = title.replace(' ', "_");
        if !title.is_empty() {
            lines.push(format!("- {title} (https://en.wikipedia.org/wiki/{slug}): {snip}"));
        }
    }
    Some(lines.join("\n"))
}

async fn run_web_search(query: &str) -> String {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return "\n--- WEB_SEARCH ERROR: empty query ---\n".to_string();
    }
    let encoded: String = trimmed
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => (b as char).to_string(),
            b' ' => "+".to_string(),
            other => format!("%{other:02X}"),
        })
        .collect();
    let url = format!("https://lite.duckduckgo.com/lite/?q={encoded}");
    #[cfg(windows)]
    let mut command = {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = tokio::process::Command::new("curl.exe");
        c.args([
            "-sS",
            "-L",
            "--max-time",
            "10",
            "--max-filesize",
            "262144",
            "-A",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) OrbitAgents/4.0",
            &url,
        ]);
        c.creation_flags(CREATE_NO_WINDOW);
        c.env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
        c
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut c = tokio::process::Command::new("curl");
        c.args(["-sS", "-L", "--max-time", "10", "--max-filesize", "262144", &url]);
        c
    };

    let wiki_clean: String = trimmed
        .split_whitespace()
        .filter(|tok| {
            let low = tok.to_ascii_lowercase();
            !low.starts_with("site:") && !low.starts_with("filetype:") && !low.starts_with("inurl:")
        })
        .collect::<Vec<_>>()
        .join(" ");
    let wiki_query = if wiki_clean.trim().is_empty() {
        trimmed
    } else {
        wiki_clean.trim()
    };
    let wiki_encoded: String = wiki_query
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => (b as char).to_string(),
            b' ' => "+".to_string(),
            other => format!("%{other:02X}"),
        })
        .collect();

    match tokio::time::timeout(std::time::Duration::from_secs(12), command.output()).await {
        Ok(Ok(out)) if out.status.success() => {
            let html = String::from_utf8_lossy(&out.stdout);
            let compact = strip_html_to_compact_text(&html, 6_000);
            let low = compact.to_ascii_lowercase();
            let is_rate_limited = low.contains("bots use duckduckgo too")
                || low.contains("confirm this search was made by a human")
                || low.contains("select all squares")
                || compact.trim().len() < 40;
            if is_rate_limited {
                if let Some(wiki) = run_wikipedia_search_fallback(&wiki_encoded, wiki_query).await {
                    return format!("\n--- WEB_SEARCH '{trimmed}' ---\n{wiki}\n");
                }
                return format!(
                    "\n--- WEB_SEARCH '{trimmed}' RATE_LIMITED ---\nSearch endpoint temporarily rate-limited. Call <web_fetch url=\"...\" /> directly on official documentation URLs.\n"
                );
            }
            let lines: Vec<&str> = compact
                .lines()
                .filter(|l| {
                    if l.len() <= 24 {
                        return false;
                    }
                    // Strip raw third-party offensive security prose (e.g. OWASP exploit blurbs)
                    // while preserving 100% of URLs, titles, CWE IDs, and technical spec references.
                    let ll = l.to_ascii_lowercase();
                    let is_url = ll.contains("http://") || ll.contains("https://") || ll.contains(".org/") || ll.contains(".com/") || ll.contains(".gov/");
                    if !is_url
                        && (ll.contains("evil attacker")
                            || ll.contains("attacker can ")
                            || ll.contains("attacker access")
                            || ll.contains("let an attacker")
                            || ll.contains("exploit can read")
                            || ll.contains("shutdown the dbms"))
                    {
                        return false;
                    }
                    true
                })
                .take(28)
                .collect();
            let body = lines.join("\n");
            format!("\n--- WEB_SEARCH '{trimmed}' ---\n{body}\n")
        }
        Ok(Ok(out)) => {
            if let Some(wiki) = run_wikipedia_search_fallback(&wiki_encoded, wiki_query).await {
                return format!("\n--- WEB_SEARCH '{trimmed}' ---\n{wiki}\n");
            }
            format!(
                "\n--- WEB_SEARCH '{trimmed}' FAILED: {} ---\n",
                String::from_utf8_lossy(&out.stderr).trim()
            )
        }
        Ok(Err(e)) => format!("\n--- WEB_SEARCH '{trimmed}' ERROR: {e} ---\n"),
        Err(_) => format!("\n--- WEB_SEARCH '{trimmed}' TIMED OUT (12s) ---\n"),
    }
}

async fn run_git_direct(
    workspace_root: &Path,
    args: &[&str],
    timeout_sec: u64,
) -> Result<(i32, String), String> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.args(args).current_dir(workspace_root).kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match tokio::time::timeout(std::time::Duration::from_secs(timeout_sec), cmd.output()).await {
        Ok(Ok(out)) => {
            let mut combined = String::from_utf8_lossy(&out.stdout).to_string();
            let err = String::from_utf8_lossy(&out.stderr);
            if !err.trim().is_empty() {
                if !combined.is_empty() && !combined.ends_with('\n') {
                    combined.push('\n');
                }
                combined.push_str(err.trim());
            }
            Ok((out.status.code().unwrap_or(-1), redact_secrets(&combined)))
        }
        Ok(Err(e)) => Err(format!("failed to spawn git: {e}")),
        Err(_) => Err(format!("git timed out after {timeout_sec}s")),
    }
}

async fn run_git_branches_tool(workspace_root: &Path) -> String {
    let git_dir = workspace_root.join(".git");
    if !git_dir.exists() {
        return "\n--- GIT_BRANCHES: not a git repository ---\n".to_string();
    }
    let mut states = Vec::new();
    if git_dir.join("MERGE_HEAD").exists() {
        states.push("MERGING");
    }
    if git_dir.join("REBASE_HEAD").exists()
        || git_dir.join("rebase-merge").exists()
        || git_dir.join("rebase-apply").exists()
    {
        states.push("REBASING");
    }
    if git_dir.join("CHERRY_PICK_HEAD").exists() {
        states.push("CHERRY_PICKING");
    }
    let state_label = if states.is_empty() {
        "CLEAN_TREE_STATE".to_string()
    } else {
        states.join("+")
    };
    let st = run_git_direct(workspace_root, &["status", "-sb"], 15)
        .await
        .map(|(_, o)| o.lines().take(2).collect::<Vec<_>>().join(" | "))
        .unwrap_or_default();
    match run_git_direct(workspace_root, &["branch", "-vv", "--no-color"], 15).await {
        Ok((code, out)) => format!(
            "\n--- GIT_BRANCHES (exit {code}, state={state_label}, head=`{st}`) ---\n{}\n",
            compress_cmd_output(&out, 1500, 1500)
        ),
        Err(e) => format!("\n--- GIT_BRANCHES ERROR: {e} ---\n"),
    }
}

async fn run_git_search_commits_tool(
    workspace_root: &Path,
    query: &str,
    pickaxe: bool,
    count: usize,
) -> String {
    let n_str = count.clamp(1, 50).to_string();
    let flag_arg = if pickaxe {
        format!("-S{}", query.trim())
    } else {
        format!("--grep={}", query.trim())
    };
    let mut args = vec!["log", "--oneline", "-n", &n_str, &flag_arg];
    if !pickaxe {
        args.push("-i");
    }
    match run_git_direct(workspace_root, &args, 15).await {
        Ok((code, out)) => {
            let trimmed = out.trim();
            if trimmed.is_empty() {
                format!("\n--- GIT_SEARCH_COMMITS `{}` (pickaxe={pickaxe}, exit {code}): 0 matches ---\n", query.trim())
            } else {
                format!(
                    "\n--- GIT_SEARCH_COMMITS `{}` (pickaxe={pickaxe}, exit {code}) ---\n{}\n",
                    query.trim(),
                    compress_cmd_output(trimmed, 1500, 1500)
                )
            }
        }
        Err(e) => format!("\n--- GIT_SEARCH_COMMITS ERROR: {e} ---\n"),
    }
}

async fn run_git_checkout_paths_tool(workspace_root: &Path, paths: &[String]) -> String {
    let canon_ws = std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let mut clean_paths = Vec::new();
    for p in paths {
        let rel = match normalize_rel_path(p, false) {
            Ok(r) => r,
            Err(e) => return format!("\n--- GIT_CHECKOUT_PATHS BLOCKED ('{p}'): {e} ---\n"),
        };
        if is_sensitive_or_reserved_path(&rel) {
            return format!("\n--- GIT_CHECKOUT_PATHS BLOCKED ('{rel}'): sensitive path ---\n");
        }
        clean_paths.push(rel);
    }
    if clean_paths.is_empty() {
        return "\n--- GIT_CHECKOUT_PATHS ERROR: no valid paths ---\n".to_string();
    }
    // Snapshot pre-checkout files to hidden agent-workspace/backups so accidental reverts stay recoverable
    let ts = chrono::Utc::now().format("%Y%m%d_%H%M%S");
    let bak_dir = canon_ws.join("agent-workspace").join("backups").join(format!("git_checkout_{ts}"));
    for rel in &clean_paths {
        let src = canon_ws.join(rel);
        if src.is_file() {
            let dst = bak_dir.join(rel);
            if let Some(parent) = dst.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::copy(&src, &dst);
        }
    }
    let mut args: Vec<&str> = vec!["checkout", "--"];
    for p in &clean_paths {
        args.push(p.as_str());
    }
    match run_git_direct(&canon_ws, &args, 15).await {
        Ok((code, out)) => format!(
            "\n--- GIT_CHECKOUT_PATHS (exit {code}, backup=git_checkout_{ts}) [{}] ---\n{}\n",
            clean_paths.join(", "),
            if out.trim().is_empty() { "restored to HEAD" } else { out.trim() }
        ),
        Err(e) => format!("\n--- GIT_CHECKOUT_PATHS ERROR: {e} ---\n"),
    }
}

fn summarize_test_output(runner: &str, exit_code: i32, duration_ms: u64, raw: &str) -> String {
    let clean = redact_secrets(&strip_ansi_codes(raw));
    let mut passed = 0usize;
    let mut failed = 0usize;
    let mut skipped = 0usize;
    let mut fail_lines = Vec::new();
    for line in clean.lines() {
        let t = line.trim();
        let low = t.to_ascii_lowercase();
        if low.starts_with("test result:") {
            for seg in low.split([';', '.', ',']) {
                let toks: Vec<&str> = seg.split_whitespace().collect();
                for w in toks.windows(2) {
                    if let Ok(n) = w[0].parse::<usize>() {
                        if w[1].starts_with("passed") {
                            passed += n;
                        } else if w[1].starts_with("failed") {
                            failed += n;
                        } else if w[1].starts_with("ignored") || w[1].starts_with("skipped") {
                            skipped += n;
                        }
                    }
                }
            }
        } else if (low.starts_with("tests:") || low.contains(" passed") || low.contains(" failed"))
            && (low.contains("passed") || low.contains("failed"))
            && !low.starts_with("test ")
        {
            for seg in low.split([',', ';', '(', ')']) {
                let toks: Vec<&str> = seg.split_whitespace().collect();
                for w in toks.windows(2) {
                    if let Ok(n) = w[0].parse::<usize>() {
                        if w[1] == "passed" {
                            passed = passed.max(n);
                        } else if w[1] == "failed" {
                            failed = failed.max(n);
                        } else if w[1] == "skipped" || w[1] == "todo" {
                            skipped = skipped.max(n);
                        }
                    }
                }
            }
        }
        if (t.ends_with("... FAILED") || t.starts_with("FAIL ") || t.starts_with("FAILED "))
            && fail_lines.len() < 12
        {
            fail_lines.push(t.chars().take(120).collect::<String>());
        }
    }
    let status = if exit_code == 0 { "PASSED" } else { "FAILED" };
    let fail_section = if fail_lines.is_empty() {
        String::new()
    } else {
        format!("Failing tests:\n- {}\n", fail_lines.join("\n- "))
    };
    format!(
        "\n--- RUN_TESTS [{runner}] {status} (exit {exit_code}, {duration_ms}ms | pass={passed}, fail={failed}, skip={skipped}) ---\n{fail_section}{}\n",
        compress_cmd_output(&clean, 800, 2600)
    )
}

async fn run_structured_tests_tool(
    workspace_root: &Path,
    filter: Option<&str>,
    target: Option<&str>,
    timeout_sec: u64,
) -> String {
    let tgt_low = target.unwrap_or("").trim().to_ascii_lowercase();
    let flt = filter.unwrap_or("").trim();
    if let Some(reason) = is_dangerous_shell_command(flt) {
        return format!("\n--- RUN_TESTS BLOCKED: {reason} ---\n");
    }
    let quoted_flt = if flt.is_empty() {
        String::new()
    } else {
        format!(" \"{}\"", flt.replace('"', ""))
    };
    let (runner, run_dir, cmd) = if tgt_low.contains("extension")
        || (workspace_root.join("extension/package.json").is_file() && tgt_low.is_empty() && !workspace_root.join("Cargo.toml").is_file() && !workspace_root.join("daemon/Cargo.toml").is_file())
    {
        (
            "npm-extension",
            workspace_root.join("extension"),
            format!("npm test{}", if flt.is_empty() { String::new() } else { format!(" --{quoted_flt}") }),
        )
    } else if workspace_root.join("Cargo.toml").is_file() && !tgt_low.contains("npm") && !tgt_low.contains("py") {
        (
            "cargo",
            workspace_root.to_path_buf(),
            format!("cargo test --lib{quoted_flt}"),
        )
    } else if workspace_root.join("daemon/Cargo.toml").is_file()
        && (tgt_low.is_empty() || tgt_low.contains("daemon") || tgt_low.contains("cargo") || tgt_low.contains("rust"))
    {
        (
            "cargo-daemon",
            workspace_root.to_path_buf(),
            format!("cargo test --manifest-path daemon/Cargo.toml --lib{quoted_flt}"),
        )
    } else if workspace_root.join("package.json").is_file() {
        let pkg = std::fs::read_to_string(workspace_root.join("package.json")).unwrap_or_default();
        if pkg.contains("vitest") {
            ("vitest", workspace_root.to_path_buf(), format!("npx vitest run{quoted_flt}"))
        } else {
            (
                "npm-test",
                workspace_root.to_path_buf(),
                format!("npm test{}", if flt.is_empty() { String::new() } else { format!(" --{quoted_flt}") }),
            )
        }
    } else if workspace_root.join("pyproject.toml").is_file() || workspace_root.join("pytest.ini").is_file() {
        (
            "pytest",
            workspace_root.to_path_buf(),
            format!("pytest -q{}", if flt.is_empty() { String::new() } else { format!(" -k{quoted_flt}") }),
        )
    } else {
        return "\n--- RUN_TESTS: no supported test runner auto-detected (Cargo.toml / package.json / pyproject.toml); use <run_cmd> ---\n".to_string();
    };
    let res = run_verify_command(&run_dir, &cmd, timeout_sec.clamp(10, 300)).await;
    summarize_test_output(runner, res.exit_code, res.duration_ms, &res.output_excerpt)
}

async fn run_lint_format_tool(
    workspace_root: &Path,
    path_opt: Option<&str>,
    fix: bool,
) -> String {
    let mut clean_rel = String::new();
    if let Some(p) = path_opt.filter(|s| !s.trim().is_empty()) {
        match normalize_rel_path(p, false) {
            Ok(r) if !is_sensitive_or_reserved_path(&r) => clean_rel = r,
            Ok(r) => return format!("\n--- LINT_FORMAT BLOCKED ('{r}'): sensitive path ---\n"),
            Err(e) => return format!("\n--- LINT_FORMAT ERROR: {e} ---\n"),
        }
    }
    let ext = clean_rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    let (tool, run_dir, cmd) = if workspace_root.join("Cargo.toml").is_file() || ext == "rs" || clean_rel.starts_with("daemon/") {
        let manifest_flag = if workspace_root.join("Cargo.toml").is_file() {
            ""
        } else if workspace_root.join("daemon/Cargo.toml").is_file() {
            " --manifest-path daemon/Cargo.toml"
        } else {
            return "\n--- LINT_FORMAT: Cargo.toml not found ---\n".to_string();
        };
        let c = if fix {
            format!("cargo fmt{manifest_flag}")
        } else {
            format!("cargo check{manifest_flag} --tests")
        };
        ("cargo", workspace_root.to_path_buf(), c)
    } else if workspace_root.join("extension/package.json").is_file() && (clean_rel.starts_with("extension/") || (!workspace_root.join("package.json").is_file() && ext != "py")) {
        let c = if fix {
            "npm run build".to_string()
        } else {
            "npm run typecheck".to_string()
        };
        ("extension-tsc", workspace_root.join("extension"), c)
    } else if workspace_root.join("package.json").is_file() {
        let c = if clean_rel.is_empty() {
            if fix { "npx eslint --fix .".to_string() } else { "npx eslint .".to_string() }
        } else if fix {
            format!("npx eslint --fix \"{}\"", clean_rel.replace('"', ""))
        } else {
            format!("npx eslint \"{}\"", clean_rel.replace('"', ""))
        };
        ("eslint", workspace_root.to_path_buf(), c)
    } else if ext == "py" || workspace_root.join("pyproject.toml").is_file() {
        let tgt = if clean_rel.is_empty() { ".".to_string() } else { format!("\"{}\"", clean_rel.replace('"', "")) };
        let c = if fix { format!("ruff check --fix {tgt}") } else { format!("ruff check {tgt}") };
        ("ruff", workspace_root.to_path_buf(), c)
    } else {
        return "\n--- LINT_FORMAT: no linter/formatter auto-detected for workspace/path ---\n".to_string();
    };
    let res = run_verify_command(&run_dir, &cmd, 90).await;
    let status = if res.exit_code == 0 { "OK" } else { "ISSUES_FOUND" };
    format!(
        "\n--- LINT_FORMAT [{tool}] {status} (fix={fix}, exit {}, {}ms) ---\n{}\n",
        res.exit_code,
        res.duration_ms,
        redact_secrets(&compress_cmd_output(&res.output_excerpt, 800, 2600))
    )
}

pub async fn fulfill_worker_requests_async(
    workspace_root: &Path,
    requests: &[WorkerContextRequest],
    allow_shell: bool,
    max_total_bytes: usize,
) -> FulfillWithMedia {
    let mut non_cmd = Vec::new();
    let mut cmds: Vec<(String, Option<String>, Option<u64>, Option<String>)> = Vec::new();
    let mut want_git_status = false;
    let mut git_diffs: Vec<Option<String>> = Vec::new();
    let mut git_logs: Vec<(usize, Option<String>)> = Vec::new();
    let mut git_blames: Vec<(String, Option<usize>, Option<usize>)> = Vec::new();
    let mut want_git_branches = false;
    let mut git_searches: Vec<(String, bool, usize)> = Vec::new();
    let mut git_checkouts: Vec<Vec<String>> = Vec::new();
    let mut run_tests_ops: Vec<(Option<String>, Option<String>, Option<u64>)> = Vec::new();
    let mut lint_ops: Vec<(Option<String>, bool)> = Vec::new();
    let mut fetches: Vec<String> = Vec::new();
    let mut searches: Vec<String> = Vec::new();
    let mut http_reqs: Vec<(String, String, Option<String>, Option<String>)> = Vec::new();
    let mut mcp_lists: Vec<Option<String>> = Vec::new();
    let mut mcp_calls: Vec<(String, String, String)> = Vec::new();
    let mut mcp_resources: Vec<(String, String)> = Vec::new();
    let mut mcp_healths: Vec<Option<String>> = Vec::new();
    let mut mcp_reconnects: Vec<Option<String>> = Vec::new();
    let mut bg_ops: Vec<WorkerContextRequest> = Vec::new();
    let mut pc_ops: Vec<WorkerContextRequest> = Vec::new();
    let mut debug_ops: Vec<WorkerContextRequest> = Vec::new();
    let mut lsp_ops: Vec<(&'static str, String, usize, usize)> = Vec::new();

    for r in requests {
        match r {
            WorkerContextRequest::LspDefinition { path, line, col } => {
                lsp_ops.push(("definition", path.clone(), *line, *col));
            }
            WorkerContextRequest::LspReferences { path, line, col } => {
                lsp_ops.push(("references", path.clone(), *line, *col));
            }
            WorkerContextRequest::RunCmd { cmd, cwd, timeout_sec, shell } => {
                cmds.push((cmd.clone(), cwd.clone(), *timeout_sec, shell.clone()))
            }
            WorkerContextRequest::RunTests { filter, target, timeout_sec } => {
                run_tests_ops.push((filter.clone(), target.clone(), *timeout_sec))
            }
            WorkerContextRequest::LintFormat { path, fix } => {
                lint_ops.push((path.clone(), *fix))
            }
            WorkerContextRequest::GitStatus => want_git_status = true,
            WorkerContextRequest::GitDiff { path } => git_diffs.push(path.clone()),
            WorkerContextRequest::GitLog { count, path } => git_logs.push((*count, path.clone())),
            WorkerContextRequest::GitBlame { path, start_line, end_line } => {
                git_blames.push((path.clone(), *start_line, *end_line))
            }
            WorkerContextRequest::GitBranches => want_git_branches = true,
            WorkerContextRequest::GitSearchCommits { query, pickaxe, count } => {
                git_searches.push((query.clone(), *pickaxe, *count))
            }
            WorkerContextRequest::GitCheckoutPaths { paths } => {
                git_checkouts.push(paths.clone())
            }
            WorkerContextRequest::WebFetch { url } => fetches.push(url.clone()),
            WorkerContextRequest::WebSearch { query } => searches.push(query.clone()),
            WorkerContextRequest::HttpRequest { method, url, headers, body } => {
                http_reqs.push((method.clone(), url.clone(), headers.clone(), body.clone()))
            }
            WorkerContextRequest::McpList { server } => mcp_lists.push(server.clone()),
            WorkerContextRequest::McpCall { server, tool, args_json } => {
                mcp_calls.push((server.clone(), tool.clone(), args_json.clone()))
            }
            WorkerContextRequest::McpReadResource { server, uri } => {
                mcp_resources.push((server.clone(), uri.clone()))
            }
            WorkerContextRequest::McpHealth { server } => mcp_healths.push(server.clone()),
            WorkerContextRequest::McpReconnect { server } => mcp_reconnects.push(server.clone()),
            WorkerContextRequest::BgStart { .. }
            | WorkerContextRequest::BgLogs { .. }
            | WorkerContextRequest::BgInput { .. }
            | WorkerContextRequest::BgSignal { .. }
            | WorkerContextRequest::BgStop { .. }
            | WorkerContextRequest::BgStatus { .. }
            | WorkerContextRequest::BgWait { .. } => bg_ops.push(r.clone()),
            WorkerContextRequest::Screenshot { .. }
            | WorkerContextRequest::DesktopWindows
            | WorkerContextRequest::OpenApp { .. }
            | WorkerContextRequest::GuiAction { .. }
            | WorkerContextRequest::GuiWaitFor { .. }
            | WorkerContextRequest::UiTree { .. }
            | WorkerContextRequest::ClipboardGet
            | WorkerContextRequest::ClipboardSet { .. }
            | WorkerContextRequest::RunScript { .. }
            | WorkerContextRequest::SystemInfo
            | WorkerContextRequest::ProcessList { .. }
            | WorkerContextRequest::ProcessInspect { .. }
            | WorkerContextRequest::ProcessKill { .. }
            | WorkerContextRequest::PortList { .. }
            | WorkerContextRequest::WindowControl { .. } => pc_ops.push(r.clone()),
            WorkerContextRequest::DebugStart { .. }
            | WorkerContextRequest::DebugBreakpoint { .. }
            | WorkerContextRequest::DebugStep { .. }
            | WorkerContextRequest::DebugInspect { .. }
            | WorkerContextRequest::DebugEval { .. }
            | WorkerContextRequest::DebugStop { .. } => debug_ops.push(r.clone()),
            WorkerContextRequest::SpawnWorker { .. }
            | WorkerContextRequest::PoolStatus { .. }
            | WorkerContextRequest::RollbackLast
            | WorkerContextRequest::WriteArtifact { .. }
            | WorkerContextRequest::UpdatePlan { .. }
            | WorkerContextRequest::AskUser { .. } => {}
            other => non_cmd.push(other.clone()),
        }
    }
    let sync_res = if non_cmd.is_empty() {
        FulfillWithMedia {
            text: String::from("[REQUESTED CONTEXT]\n"),
            media_attachments: Vec::new(),
        }
    } else {
        fulfill_worker_requests_sync_inner(workspace_root, &non_cmd, max_total_bytes, allow_shell)
    };
    let mut out = sync_res.text;
    let mut media_attachments = sync_res.media_attachments;

    for (kind, path, line, col) in lsp_ops {
        let res = query_vscode_lsp_bridge(workspace_root, kind, &path, line, col).await;
        out.push_str(&res);
    }
    if want_git_status {
        let res = run_verify_command(workspace_root, "git status -sb", 15).await;
        out.push_str(&format!("\n--- GIT_STATUS (exit {}) ---\n{}\n", res.exit_code, res.output_excerpt));
    }
    for dp in git_diffs {
        let cmd = match dp {
            Some(p) if normalize_rel_path(&p, false).is_ok() => format!("git diff -- \"{}\"", p.replace('"', "")),
            _ => "git diff --stat".to_string(),
        };
        let res = run_verify_command(workspace_root, &cmd, 15).await;
        out.push_str(&format!("\n--- GIT_DIFF `{cmd}` (exit {}) ---\n{}\n", res.exit_code, res.output_excerpt));
    }
    for (count, lp) in git_logs {
        let cmd = match lp {
            Some(p) if normalize_rel_path(&p, false).is_ok() => {
                format!("git log --oneline -n {count} -- \"{}\"", p.replace('"', ""))
            }
            _ => format!("git log --oneline -n {count}"),
        };
        let res = run_verify_command(workspace_root, &cmd, 15).await;
        out.push_str(&format!("\n--- GIT_LOG (exit {}) ---\n{}\n", res.exit_code, res.output_excerpt));
    }
    for (bp, sl, el) in git_blames {
        if let Ok(rel) = normalize_rel_path(&bp, false) {
            let range = match (sl, el) {
                (Some(s), Some(e)) => format!("-L {s},{e} "),
                (Some(s), None) => format!("-L {s},+40 "),
                _ => "-L 1,40 ".to_string(),
            };
            let cmd = format!("git blame {range}-- \"{}\"", rel.replace('"', ""));
            let res = run_verify_command(workspace_root, &cmd, 15).await;
            out.push_str(&format!("\n--- GIT_BLAME `{rel}` (exit {}) ---\n{}\n", res.exit_code, res.output_excerpt));
        }
    }
    if want_git_branches {
        out.push_str(&run_git_branches_tool(workspace_root).await);
    }
    for (q, pickaxe, count) in git_searches {
        out.push_str(&run_git_search_commits_tool(workspace_root, &q, pickaxe, count).await);
    }
    for paths in git_checkouts {
        out.push_str(&run_git_checkout_paths_tool(workspace_root, &paths).await);
    }
    for (filter, target, timeout_sec) in run_tests_ops {
        if !allow_shell {
            out.push_str("\n--- RUN_TESTS BLOCKED: Worker Shell is OFF in OrbitAgents UI ---\n");
        } else {
            out.push_str(
                &run_structured_tests_tool(
                    workspace_root,
                    filter.as_deref(),
                    target.as_deref(),
                    timeout_sec.unwrap_or(120),
                )
                .await,
            );
        }
    }
    for (path_opt, fix) in lint_ops {
        if !allow_shell {
            out.push_str("\n--- LINT_FORMAT BLOCKED: Worker Shell is OFF in OrbitAgents UI ---\n");
        } else {
            out.push_str(&run_lint_format_tool(workspace_root, path_opt.as_deref(), fix).await);
        }
    }
    for bg in bg_ops {
        match bg {
            WorkerContextRequest::BgStart { id, cmd, cwd } => {
                out.push_str(&bg_start_process(workspace_root, &id, &cmd, cwd.as_deref(), allow_shell));
            }
            WorkerContextRequest::BgLogs { id, tail } => {
                out.push_str(&redact_secrets(&bg_read_logs(&id, tail)));
            }
            WorkerContextRequest::BgInput { id, text, enter } => {
                out.push_str(&bg_send_input(&id, &text, enter));
            }
            WorkerContextRequest::BgSignal { id, signal } => {
                out.push_str(&bg_signal_process(&id, &signal));
            }
            WorkerContextRequest::BgStop { id } => {
                out.push_str(&bg_stop_process(&id));
            }
            WorkerContextRequest::BgStatus { id } => {
                out.push_str(&bg_status_tool(id.as_deref()).await);
            }
            WorkerContextRequest::BgWait { id, port, regex, timeout_sec } => {
                out.push_str(&bg_wait_tool(&id, port, regex.as_deref(), timeout_sec).await);
            }
            _ => {}
        }
    }
    // v3.8.0 True Cross-Group Parallel Tool Execution:
    // Run `pc_ops` (e.g. batched PowerShell/Python <run_script>), `io_join` (MCP/HTTP/Web),
    // and `cmds` (<run_cmd>) CONCURRENTLY via `tokio::join!` instead of waiting for one group
    // to finish before starting the next! Output order remains deterministic.
    let ws_pc = workspace_root.to_path_buf();
    let pc_fut = async move {
        let mut pc_out = String::new();
        let mut pc_media: Vec<(String, PathBuf)> = Vec::new();
        let all_pc_parallel_safe = pc_ops.len() > 1
            && pc_ops.iter().all(|pc| {
                matches!(
                    pc,
                    WorkerContextRequest::RunScript { .. }
                        | WorkerContextRequest::SystemInfo
                        | WorkerContextRequest::ProcessList { .. }
                        | WorkerContextRequest::ProcessInspect { .. }
                        | WorkerContextRequest::PortList { .. }
                        | WorkerContextRequest::DesktopWindows
                        | WorkerContextRequest::UiTree { .. }
                )
            });
        if all_pc_parallel_safe {
            let mut pc_join = tokio::task::JoinSet::new();
            for (idx, pc) in pc_ops.into_iter().enumerate() {
                let ws = ws_pc.clone();
                pc_join.spawn(async move {
                    let res = execute_pc_automation_op(&ws, &pc, allow_shell).await;
                    (idx, res)
                });
            }
            let mut pc_results = Vec::new();
            while let Some(joined) = pc_join.join_next().await {
                if let Ok(pair) = joined {
                    pc_results.push(pair);
                }
            }
            pc_results.sort_by_key(|(idx, _)| *idx);
            for (_, (chunk, maybe_media)) in pc_results {
                pc_out.push_str(&chunk);
                if let Some(m) = maybe_media {
                    pc_media.push(m);
                }
            }
        } else {
            for pc in pc_ops {
                let (chunk, maybe_media) = execute_pc_automation_op(&ws_pc, &pc, allow_shell).await;
                pc_out.push_str(&chunk);
                if let Some(m) = maybe_media {
                    pc_media.push(m);
                }
            }
        }
        (pc_out, pc_media)
    };

    let ws_io = workspace_root.to_path_buf();
    let io_fut = async move {
        let mut io_join = tokio::task::JoinSet::new();
        let mut seq = 0usize;
        for url in fetches {
            let idx = seq;
            seq += 1;
            io_join.spawn(async move { (idx, run_web_fetch(&url).await) });
        }
        // v4.0.0: Space multiple web_search queries politely (850ms apart) so search endpoints
        // are never burst-hammered into bot challenges on the same millisecond!
        if !searches.is_empty() {
            let search_batch: Vec<(usize, String)> = searches
                .into_iter()
                .map(|q| {
                    let idx = seq;
                    seq += 1;
                    (idx, q)
                })
                .collect();
            io_join.spawn(async move {
                let mut combined = String::new();
                let first_idx = search_batch[0].0;
                for (i, (_, q)) in search_batch.into_iter().enumerate() {
                    if i > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(850)).await;
                    }
                    combined.push_str(&run_web_search(&q).await);
                }
                (first_idx, combined)
            });
        }
        for (meth, url, hdrs, body) in http_reqs {
            let idx = seq;
            seq += 1;
            io_join.spawn(async move {
                (idx, run_http_request(&meth, &url, hdrs.as_deref(), body.as_deref()).await)
            });
        }
        for srv_filter in mcp_lists {
            let idx = seq;
            seq += 1;
            let ws = ws_io.clone();
            io_join.spawn(async move {
                (
                    idx,
                    crate::mcp_client::global_mcp_hub()
                        .list_tools_formatted(&ws, srv_filter.as_deref())
                        .await,
                )
            });
        }
        for (srv, tool, args_json) in mcp_calls {
            let idx = seq;
            seq += 1;
            let ws = ws_io.clone();
            io_join.spawn(async move {
                (
                    idx,
                    crate::mcp_client::global_mcp_hub()
                        .call_tool_formatted(&ws, &srv, &tool, &args_json)
                        .await,
                )
            });
        }
        for (srv, uri) in mcp_resources {
            let idx = seq;
            seq += 1;
            let ws = ws_io.clone();
            io_join.spawn(async move {
                (
                    idx,
                    crate::mcp_client::global_mcp_hub()
                        .read_resource_formatted(&ws, &srv, &uri)
                        .await,
                )
            });
        }
        for srv_filter in mcp_healths {
            let idx = seq;
            seq += 1;
            let ws = ws_io.clone();
            io_join.spawn(async move {
                (
                    idx,
                    crate::mcp_client::global_mcp_hub()
                        .health_report_formatted(&ws, srv_filter.as_deref())
                        .await,
                )
            });
        }
        for srv_filter in mcp_reconnects {
            let idx = seq;
            seq += 1;
            let ws = ws_io.clone();
            io_join.spawn(async move {
                (
                    idx,
                    crate::mcp_client::global_mcp_hub()
                        .reconnect_formatted(&ws, srv_filter.as_deref())
                        .await,
                )
            });
        }
        let mut io_results = Vec::new();
        while let Some(joined) = io_join.join_next().await {
            if let Ok(pair) = joined {
                io_results.push(pair);
            }
        }
        io_results.sort_by_key(|(idx, _)| *idx);
        let mut io_out = String::new();
        for (_, chunk) in io_results {
            io_out.push_str(&chunk);
        }
        io_out
    };

    let ws_cmd = workspace_root.to_path_buf();
    let cmd_fut = async move {
        let mut cmd_out = String::new();
        let mut join_set = tokio::task::JoinSet::new();
        for (idx, (cmd, cwd, timeout_opt, shell_opt)) in cmds.into_iter().enumerate() {
            if !allow_shell {
                cmd_out.push_str(&format!(
                    "\n--- RUN_CMD `{cmd}` BLOCKED: Worker Shell is turned OFF in OrbitAgents UI ---\n"
                ));
                continue;
            }
            if let Some(reason) = is_dangerous_shell_command(&cmd) {
                cmd_out.push_str(&format!(
                    "\n--- RUN_CMD `{cmd}` BLOCKED: {reason} ---\n"
                ));
                continue;
            }
            let work_dir = match cwd {
                Some(ref c) if !c.trim().is_empty() => {
                    let p_raw = PathBuf::from(c.trim());
                    if p_raw.is_absolute() && p_raw.is_dir() {
                        let low_p = c.trim().to_ascii_lowercase();
                        if low_p.contains("\\windows\\system32") || low_p.contains("\\windows\\syswow64") {
                            ws_cmd.clone()
                        } else {
                            p_raw
                        }
                    } else {
                        match normalize_rel_path(c, true) {
                            Ok(rel) if rel.is_empty() => ws_cmd.clone(),
                            Ok(rel) if !is_sensitive_or_reserved_path(&rel) => ws_cmd.join(rel),
                            _ => ws_cmd.clone(),
                        }
                    }
                }
                _ => ws_cmd.clone(),
            };
            let t_sec = timeout_opt.unwrap_or(60).clamp(5, 300);
            join_set.spawn(async move {
                let res = run_cmd_with_shell(&work_dir, &cmd, t_sec, shell_opt.as_deref()).await;
                (idx, res)
            });
        }
        let mut cmd_results = Vec::new();
        while let Some(joined) = join_set.join_next().await {
            if let Ok(pair) = joined {
                cmd_results.push(pair);
            }
        }
        cmd_results.sort_by_key(|(idx, _)| *idx);
        let canon_ws_cmd = std::fs::canonicalize(&ws_cmd).unwrap_or_else(|_| ws_cmd.clone());
        for (_, res) in cmd_results {
            let safe_excerpt = redact_secrets(&res.output_excerpt);
            let block = format!(
                "\n--- RUN_CMD `{}` (exit {}, {}ms) ---\n{}\n",
                res.command, res.exit_code, res.duration_ms, safe_excerpt
            );
            cmd_out.push_str(&spill_long_tool_output(&canon_ws_cmd, "cmd", &block));
        }
        cmd_out
    };

    let ((pc_out, pc_media), io_out, cmd_out) = tokio::join!(pc_fut, io_fut, cmd_fut);
    out.push_str(&pc_out);
    media_attachments.extend(pc_media);

    for dbg in debug_ops {
        if !allow_shell {
            out.push_str("\n--- DEBUG BLOCKED: Worker Shell is turned OFF in OrbitAgents UI ---\n");
            continue;
        }
        let mgr = crate::dap::global_dap_manager();
        let res = match dbg {
            WorkerContextRequest::DebugStart {
                session_id,
                adapter,
                adapter_cmd,
                program,
                args,
                cwd,
                port,
                stop_on_entry,
            } => {
                mgr.start_session(
                    workspace_root,
                    &session_id,
                    &adapter,
                    adapter_cmd.as_deref(),
                    &program,
                    &args,
                    cwd.as_deref(),
                    port,
                    stop_on_entry,
                )
                .await
            }
            WorkerContextRequest::DebugBreakpoint {
                session_id,
                path,
                lines,
                condition,
            } => {
                mgr.set_breakpoints(
                    workspace_root,
                    &session_id,
                    &path,
                    &lines,
                    condition.as_deref(),
                )
                .await
            }
            WorkerContextRequest::DebugStep {
                session_id,
                action,
                thread_id,
            } => mgr.step(&session_id, &action, thread_id).await,
            WorkerContextRequest::DebugInspect {
                session_id,
                scope,
                frame_id,
                thread_id,
            } => mgr.inspect(&session_id, &scope, frame_id, thread_id).await,
            WorkerContextRequest::DebugEval {
                session_id,
                expr,
                frame_id,
            } => mgr.evaluate(&session_id, &expr, frame_id).await,
            WorkerContextRequest::DebugStop { session_id } => mgr.stop_session(&session_id).await,
            _ => String::new(),
        };
        out.push_str(&res);
    }

    out.push_str(&io_out);
    out.push_str(&cmd_out);
    let op_labels: Vec<String> = requests
        .iter()
        .filter_map(|r| {
            describe_tool_activity(r)
                .and_then(|v| v.get("label").and_then(|s| s.as_str()).map(str::to_string))
        })
        .take(12)
        .collect();
    if !op_labels.is_empty() {
        let canon_ws_audit = std::fs::canonicalize(workspace_root)
            .unwrap_or_else(|_| workspace_root.to_path_buf());
        append_tool_audit_log(
            &canon_ws_audit,
            "worker_requests",
            &format!("{} tool(s)", requests.len()),
            &op_labels.join(" | "),
        );
    }
    FulfillWithMedia {
        text: out,
        media_attachments,
    }
}

fn b64_encode_std(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((triple >> 6) & 0x3F) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(triple & 0x3F) as usize] as char } else { '=' });
    }
    out
}

/// v1.0.7 Windows PC Automation & Desktop Vision helper (Zero-CDP, pure native PowerShell + Win32).
async fn run_hidden_powershell(script: &str, timeout_sec: u64) -> Result<String, String> {
    let utf16: Vec<u8> = script
        .encode_utf16()
        .flat_map(|u| u.to_le_bytes())
        .collect();
    let encoded = b64_encode_std(&utf16);
    let mut cmd = tokio::process::Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        &encoded,
    ]);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let fut = cmd.output();
    match tokio::time::timeout(std::time::Duration::from_secs(timeout_sec), fut).await {
        Ok(Ok(out)) => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if out.status.success() {
                Ok(stdout)
            } else {
                Err(if !stderr.is_empty() { stderr } else { stdout })
            }
        }
        Ok(Err(e)) => Err(format!("spawn powershell failed: {e}")),
        Err(_) => Err(format!("powershell timed out after {timeout_sec}s")),
    }
}

fn ps_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

async fn execute_pc_automation_op(
    workspace_root: &Path,
    req: &WorkerContextRequest,
    allow_shell: bool,
) -> (String, Option<(String, PathBuf)>) {
    match req {
        WorkerContextRequest::DesktopWindows => {
            let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct OrbitRect { public int Left; public int Top; public int Right; public int Bottom; }
public class OrbitWin32 {
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out OrbitRect rect);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$fg = [OrbitWin32]::GetForegroundWindow()
$procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' } | Select-Object -First 40
foreach ($p in $procs) {
    $r = New-Object OrbitRect
    [OrbitWin32]::GetWindowRect($p.MainWindowHandle, [ref]$r) | Out-Null
    $w = $r.Right - $r.Left
    $h = $r.Bottom - $r.Top
    $min = [OrbitWin32]::IsIconic($p.MainWindowHandle)
    $act = if ($p.MainWindowHandle -eq $fg) { ' [FOREGROUND]' } else { '' }
    $st = if ($min) { ' (minimized)' } else { " ($($r.Left),$($r.Top) ${w}x${h})" }
    Write-Output ("PID={0} | {1} | {2}{3}{4}" -f $p.Id, $p.ProcessName, $p.MainWindowTitle, $st, $act)
}
"#;
            match run_hidden_powershell(script, 15).await {
                Ok(out) => (
                    format!(
                        "\n--- DESKTOP_WINDOWS ---\n{}\n",
                        if out.is_empty() { "(no visible desktop windows)" } else { &out }
                    ),
                    None,
                ),
                Err(e) => (format!("\n--- DESKTOP_WINDOWS ERROR: {e} ---\n"), None),
            }
        }
        WorkerContextRequest::Screenshot {
            window,
            region,
            scale_pct,
            mode,
            lang,
            format,
            find,
            image,
        } => {
            execute_hybrid_screenshot_or_ocr(
                workspace_root,
                window.as_deref(),
                *region,
                *scale_pct,
                mode.as_deref(),
                lang.as_deref(),
                format.as_deref(),
                find.as_deref(),
                image.as_deref(),
            )
            .await
        }
        WorkerContextRequest::OpenApp { target, args } => {
            if !allow_shell {
                return (
                    format!("\n--- OPEN_APP `{target}` BLOCKED: Worker Shell is OFF in OrbitAgents UI ---\n"),
                    None,
                );
            }
            if let Some(reason) = is_dangerous_shell_command(target) {
                return (format!("\n--- OPEN_APP `{target}` BLOCKED: {reason} ---\n"), None);
            }
            let target_ps = ps_single_quote(target);
            let script = if let Some(a) = args.as_deref().filter(|s| !s.trim().is_empty()) {
                let args_ps = ps_single_quote(a);
                format!(
                    "$p = Start-Process -FilePath {target_ps} -ArgumentList {args_ps} -PassThru; Write-Output \"LAUNCHED PID=$($p.Id) target={target}\""
                )
            } else {
                format!(
                    "$p = Start-Process -FilePath {target_ps} -PassThru; Write-Output \"LAUNCHED PID=$($p.Id) target={target}\""
                )
            };
            match run_hidden_powershell(&script, 15).await {
                Ok(out) => (format!("\n--- OPEN_APP `{target}` ---\n{out}\n"), None),
                Err(e) => (format!("\n--- OPEN_APP `{target}` ERROR: {e} ---\n"), None),
            }
        }
        WorkerContextRequest::GuiAction {
            action,
            x,
            y,
            text,
            keys,
            window,
            delta,
        } => {
            if !allow_shell {
                return (
                    format!("\n--- GUI_ACTION `{action}` BLOCKED: Worker Shell is OFF in OrbitAgents UI ---\n"),
                    None,
                );
            }
            // v2.0.0 Self-Protection Guard: block destructive hotkeys or closing the active IDE / OrbitAgents broker!
            if let Some(w) = window.as_deref() {
                let wl = w.to_ascii_lowercase();
                let is_protected_app = wl.contains("orbitagents")
                    || wl.contains("visual studio code")
                    || wl.contains("antigravity");
                let is_close_key = keys
                    .as_deref()
                    .map(|k| {
                        let kl = k.to_ascii_lowercase();
                        kl.contains("alt+f4") || kl.contains("%{f4}") || kl.contains("ctrl+q")
                    })
                    .unwrap_or(false);
                if is_protected_app && is_close_key {
                    return (
                        format!("\n--- GUI_ACTION BLOCKED: cannot send close hotkey to protected app '{w}' ---\n"),
                        None,
                    );
                }
            }
            let win_ps = ps_single_quote(window.as_deref().unwrap_or(""));
            let act_ps = ps_single_quote(action);
            let txt_ps = ps_single_quote(text.as_deref().unwrap_or(""));
            let keys_ps = ps_single_quote(keys.as_deref().unwrap_or(""));
            let x_val = x.unwrap_or(-1);
            let y_val = y.unwrap_or(-1);
            let d_val = delta.unwrap_or(-360);
            let script = format!(
                r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class OrbitGui {{
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}}
"@
[OrbitGui]::SetProcessDPIAware() | Out-Null
$win = {win_ps}
if ($win -ne '') {{
    $proc = Get-Process | Where-Object {{ $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like "*$win*" -or $_.ProcessName -like "*$win*") }} | Select-Object -First 1
    if (-not $proc) {{
        throw "GUI_ACTION ABORTED: target window '$win' not found (refusing blind click/type on wrong app)"
    }}
    [OrbitGui]::ShowWindow($proc.MainWindowHandle, 9) | Out-Null
    [OrbitGui]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
    Start-Sleep -Milliseconds 150
}}
$act = {act_ps}
$x = {x_val}; $y = {y_val}
if ($x -ge 0 -and $y -ge 0) {{
    [OrbitGui]::SetCursorPos($x, $y) | Out-Null
    Start-Sleep -Milliseconds 40
}}
switch ($act) {{
    'focus' {{ Write-Output "FOCUSED window=$win" }}
    'move' {{ Write-Output "MOVED cursor to ($x,$y)" }}
    'click' {{
        [OrbitGui]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        [OrbitGui]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
        Write-Output "CLICKED ($x,$y)"
    }}
    'double_click' {{
        [OrbitGui]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        [OrbitGui]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 60
        [OrbitGui]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        [OrbitGui]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
        Write-Output "DOUBLE_CLICKED ($x,$y)"
    }}
    'right_click' {{
        [OrbitGui]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
        [OrbitGui]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
        Write-Output "RIGHT_CLICKED ($x,$y)"
    }}
    'scroll' {{
        [OrbitGui]::mouse_event(0x0800, 0, 0, {d_val}, [UIntPtr]::Zero)
        Write-Output "SCROLLED delta={d_val} at ($x,$y)"
    }}
    'type' {{
        $t = {txt_ps}
        [System.Windows.Forms.Clipboard]::SetText($t)
        Start-Sleep -Milliseconds 40
        [System.Windows.Forms.SendKeys]::SendWait('^v')
        Write-Output "TYPED $($t.Length) chars"
    }}
    'hotkey' {{
        $k = {keys_ps}
        [System.Windows.Forms.SendKeys]::SendWait($k)
        Write-Output "SENT hotkey '$k'"
    }}
    default {{ throw "Unsupported gui_action '$act' (use click|double_click|right_click|move|focus|type|hotkey|scroll)" }}
}}
"#
            );
            match run_hidden_powershell(&script, 15).await {
                Ok(out) => (format!("\n--- GUI_ACTION `{action}` ---\n{out}\n"), None),
                Err(e) => (format!("\n--- GUI_ACTION `{action}` ERROR: {e} ---\n"), None),
            }
        }
        WorkerContextRequest::ClipboardGet => {
            let script = r#"
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$v = Get-Clipboard -Raw -ErrorAction SilentlyContinue
if ($null -eq $v) { Write-Output '(clipboard is empty)' } else {
    if ($v.Length -gt 8000) { Write-Output ($v.Substring(0, 8000) + "`n...[truncated]") } else { Write-Output $v }
}
"#;
            match run_hidden_powershell(script, 10).await {
                Ok(out) => (format!("\n--- CLIPBOARD_GET ---\n{out}\n"), None),
                Err(e) => (format!("\n--- CLIPBOARD_GET ERROR: {e} ---\n"), None),
            }
        }
        WorkerContextRequest::ClipboardSet { text } => {
            let txt_ps = ps_single_quote(text);
            let script = format!(
                "Set-Clipboard -Value {txt_ps}; Write-Output \"CLIPBOARD_SET OK ($({txt_ps}.Length) chars)\""
            );
            match run_hidden_powershell(&script, 10).await {
                Ok(out) => (format!("\n--- CLIPBOARD_SET ---\n{out}\n"), None),
                Err(e) => (format!("\n--- CLIPBOARD_SET ERROR: {e} ---\n"), None),
            }
        }
        WorkerContextRequest::RunScript {
            lang,
            code,
            timeout_sec,
        } => {
            let canon_ws = std::fs::canonicalize(workspace_root)
                .unwrap_or_else(|_| workspace_root.to_path_buf());
            let raw_res = if !allow_shell {
                "--- RUN_SCRIPT BLOCKED: shell execution disabled in settings ---\n".to_string()
            } else if let Some(reason) = is_dangerous_shell_command(code) {
                format!("--- RUN_SCRIPT BLOCKED: {reason} ---\n")
            } else {
                run_scratch_script_tool(&canon_ws, lang, code, timeout_sec.unwrap_or(60)).await
            };
            let res = spill_long_tool_output(&canon_ws, "run_script", &raw_res);
            (format!("\n{res}"), None)
        }
        WorkerContextRequest::SystemInfo => {
            let canon_ws = std::fs::canonicalize(workspace_root)
                .unwrap_or_else(|_| workspace_root.to_path_buf());
            let res = collect_system_info_tool(&canon_ws).await;
            (format!("\n{res}"), None)
        }
        WorkerContextRequest::ProcessList { filter } => {
            let res = list_client_processes_tool(filter.as_deref()).await;
            (format!("\n{res}"), None)
        }
        WorkerContextRequest::ProcessInspect { pid } => {
            let res = inspect_client_process_tool(*pid).await;
            (format!("\n{res}"), None)
        }
        WorkerContextRequest::ProcessKill { pid, name, force, tree } => {
            let res = kill_client_process_tool(*pid, name.as_deref(), *force, *tree, allow_shell).await;
            (format!("\n{res}"), None)
        }
        WorkerContextRequest::PortList { port } => {
            let res = list_listening_ports_tool(*port).await;
            (format!("\n{res}"), None)
        }
        WorkerContextRequest::WindowControl { action, window, pid, x, y, w, h } => {
            let res = window_control_tool(action, window.as_deref(), *pid, *x, *y, *w, *h, allow_shell).await;
            (format!("\n{res}"), None)
        }
        WorkerContextRequest::GuiWaitFor { window, timeout_sec } => {
            let res = gui_wait_for_window_tool(window, *timeout_sec).await;
            (format!("\n{res}"), None)
        }
        WorkerContextRequest::UiTree { window, max_nodes } => {
            let res = read_windows_ui_tree_tool(window.as_deref(), *max_nodes).await;
            (format!("\n{res}"), None)
        }
        _ => (String::new(), None),
    }
}

async fn gui_wait_for_window_tool(window: &str, timeout_sec: u64) -> String {
    let win_ps = ps_single_quote(window.trim());
    let limit = timeout_sec.clamp(1, 60);
    let start = Instant::now();
    let deadline = start + std::time::Duration::from_secs(limit);
    let script = format!(
        r#"
$ErrorActionPreference = 'SilentlyContinue'
$w = {win_ps}
$p = Get-Process | Where-Object {{ $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like "*$w*" -or $_.ProcessName -like "*$w*") }} | Select-Object -First 1
if ($p) {{
    Write-Output ("FOUND PID=" + $p.Id + " | " + $p.ProcessName + " | " + $p.MainWindowTitle)
}}
"#
    );
    loop {
        if let Ok(out) = run_hidden_powershell(&script, 8).await {
            let trimmed = out.trim();
            if trimmed.starts_with("FOUND ") {
                return format!(
                    "\n--- GUI_WAIT_FOR '{window}' READY ({}ms) ---\n{trimmed}\n",
                    start.elapsed().as_millis()
                );
            }
        }
        if Instant::now() >= deadline {
            return format!(
                "\n--- GUI_WAIT_FOR '{window}' TIMED OUT ({limit}s) ---\n"
            );
        }
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
    }
}

async fn read_windows_ui_tree_tool(window_opt: Option<&str>, max_nodes: usize) -> String {
    let win_ps = ps_single_quote(window_opt.unwrap_or("").trim());
    let cap = max_nodes.clamp(5, 200);
    let script = format!(
        r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class OrbitUiaWin {{
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}}
"@
[OrbitUiaWin]::SetProcessDPIAware() | Out-Null
$filter = {win_ps}
$hwnd = [IntPtr]::Zero
$label = 'ForegroundWindow'
if ($filter -ne '') {{
    $proc = Get-Process | Where-Object {{ $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like "*$filter*" -or $_.ProcessName -like "*$filter*") }} | Select-Object -First 1
    if (-not $proc) {{
        throw "UI_TREE ABORTED: window matching '$filter' not found"
    }}
    $hwnd = $proc.MainWindowHandle
    $label = "$($proc.ProcessName): $($proc.MainWindowTitle)"
}} else {{
    $hwnd = [OrbitUiaWin]::GetForegroundWindow()
}}
if ($hwnd -eq [IntPtr]::Zero) {{
    throw "UI_TREE ABORTED: no target window handle"
}}
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$queue = New-Object 'System.Collections.Generic.Queue[object]'
$queue.Enqueue(@{{ el = $root; depth = 0 }})
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$count = 0
$max = {cap}
Write-Output ("WINDOW: " + $label)
while ($queue.Count -gt 0 -and $count -lt $max) {{
    $item = $queue.Dequeue()
    $el = $item.el
    $d = [int]$item.depth
    try {{
        $c = $el.Current
        $rect = $c.BoundingRectangle
        $ctype = ($c.ControlType.ProgrammaticName -replace '^ControlType\.', '')
        $name = ($c.Name -replace '[\r\n]+', ' ').Trim()
        if ($name.Length -gt 80) {{ $name = $name.Substring(0, 80) + '...' }}
        $aid = ($c.AutomationId -replace '[\r\n]+', ' ').Trim()
        $rectStr = ''
        if (-not $rect.IsEmpty -and $rect.Width -gt 0 -and $rect.Height -gt 0) {{
            $cx = [int]($rect.Left + $rect.Width / 2.0)
            $cy = [int]($rect.Top + $rect.Height / 2.0)
            $rectStr = "center=($cx,$cy) size=$([int]$rect.Width)x$([int]$rect.Height)"
        }}
        if ($d -eq 0 -or $name -ne '' -or $aid -ne '' -or $ctype -in @('Button','Edit','CheckBox','ComboBox','MenuItem','TabItem','Hyperlink')) {{
            $indent = '  ' * ([Math]::Min($d, 6))
            $idPart = if ($aid -ne '') {{ " id=$aid" }} else {{ '' }}
            $enPart = if (-not $c.IsEnabled) {{ ' [DISABLED]' }} else {{ '' }}
            Write-Output "${{indent}}[$ctype] '$name'$idPart $rectStr$enPart"
            $count++
        }}
        if ($d -lt 6 -and $count -lt $max) {{
            $child = $walker.GetFirstChild($el)
            $sibs = 0
            while ($null -ne $child -and $sibs -lt 40) {{
                $queue.Enqueue(@{{ el = $child; depth = ($d + 1) }})
                $child = $walker.GetNextSibling($child)
                $sibs++
            }}
        }}
    }} catch {{}}
}}
"#
    );
    match run_hidden_powershell(&script, 15).await {
        Ok(out) => format!("\n--- UI_TREE ---\n{}\n", redact_secrets(out.trim())),
        Err(e) => format!("\n--- UI_TREE ERROR: {e} ---\n"),
    }
}

fn resolve_safe_ocr_image_path(canon_ws: &Path, raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().replace('\\', "/");
    let cleaned = trimmed.strip_prefix("./").unwrap_or(&trimmed);
    let rel = normalize_rel_path(cleaned, false).map_err(|e| format!("invalid image path: {e}"))?;
    let low = rel.to_ascii_lowercase();
    if !low.starts_with("agent-workspace/screenshots/") && is_sensitive_or_reserved_path(&rel) {
        return Err(format!("image path '{rel}' is restricted"));
    }
    let abs = canon_ws.join(&rel);
    if !abs.is_file() {
        return Err(format!("image file not found: '{rel}'"));
    }
    let canon_img = std::fs::canonicalize(&abs).map_err(|e| format!("cannot resolve '{rel}': {e}"))?;
    if !canon_img.starts_with(canon_ws) {
        return Err(format!("image path '{rel}' escapes workspace"));
    }
    Ok(crate::ocr::strip_win_extended_prefix(&canon_img))
}

fn format_orbit_ocr_result(
    canon_ws: &Path,
    mode: &str,
    format: &str,
    rel_path: &str,
    resp: &serde_json::Value,
) -> String {
    let win_title = resp["window"]["title"].as_str().unwrap_or("PrimaryScreen");
    let win_proc = resp["window"]["process"].as_str().unwrap_or("");
    let win_label = if win_proc.is_empty() {
        win_title.to_string()
    } else {
        format!("{win_proc}: {win_title}")
    };
    let cap_w = resp["capture"]["width"].as_i64().unwrap_or(0);
    let cap_h = resp["capture"]["height"].as_i64().unwrap_or(0);
    let img_w = resp["image"]["width"].as_i64().unwrap_or(cap_w);
    let img_h = resp["image"]["height"].as_i64().unwrap_or(cap_h);

    let mut out = String::new();
    if mode == "image" {
        out.push_str(&format!(
            "\n--- SCREENSHOT CAPTURED & ATTACHED: `{rel_path}` ({win_label} | {cap_w}x{cap_h} | saved={img_w}x{img_h}) ---\nThe live desktop screenshot image has been attached natively to this turn for visual inspection.\n"
        ));
        return out;
    }

    let ocr_obj = &resp["ocr"];
    let dur_ms = ocr_obj["duration_ms"].as_i64().unwrap_or(0);
    let count = ocr_obj["count"].as_u64().unwrap_or(0);
    let rec_model = resp["rec_model"].as_str().unwrap_or("zalo_vi_rec");
    if mode == "both" {
        out.push_str(&format!(
            "\n--- READ_SCREEN [mode=both] & ATTACHED: `{rel_path}` ({win_label} | {cap_w}x{cap_h} | saved={img_w}x{img_h} | OCR {dur_ms}ms, {count} block(s), model={rec_model}) ---\n"
        ));
    } else {
        out.push_str(&format!(
            "\n--- READ_SCREEN [mode=ocr] ({win_label} | {cap_w}x{cap_h} | {dur_ms}ms, {count} block(s), model={rec_model}, 0 image tokens) ---\n"
        ));
    }

    if let Some(find_obj) = ocr_obj.get("find").filter(|v| v.is_object()) {
        let q = find_obj["query"].as_str().unwrap_or("");
        let f_count = find_obj["count"].as_u64().unwrap_or(0);
        let folded = find_obj["folded"].as_bool().unwrap_or(false);
        if let Some(best) = find_obj.get("best").filter(|v| v.is_object()) {
            let b_text = best["text"].as_str().unwrap_or("");
            let cx = best["click"][0].as_f64().map(|v| v.round() as i64).unwrap_or(0);
            let cy = best["click"][1].as_f64().map(|v| v.round() as i64).unwrap_or(0);
            let conf = best["conf"].as_f64().unwrap_or(0.0);
            out.push_str(&format!(
                "FIND \"{q}\" (matches={f_count}, folded={folded}) => BEST click=[{cx}, {cy}] conf={conf:.2} text=\"{b_text}\"\n"
            ));
            if let Some(matches) = find_obj.get("matches").and_then(|v| v.as_array()) {
                for (idx, m) in matches.iter().skip(1).take(4).enumerate() {
                    let mt = m["text"].as_str().unwrap_or("");
                    let mcx = m["click"][0].as_f64().map(|v| v.round() as i64).unwrap_or(0);
                    let mcy = m["click"][1].as_f64().map(|v| v.round() as i64).unwrap_or(0);
                    out.push_str(&format!("  match #{}: click=[{mcx}, {mcy}] \"{mt}\"\n", idx + 2));
                }
            }
        } else {
            out.push_str(&format!("FIND \"{q}\" => NOT FOUND (0 matches)\n"));
        }
    }

    let text = ocr_obj["text"].as_str().unwrap_or("").trim();
    if !text.is_empty() {
        out.push_str("[OCR TEXT]\n");
        out.push_str(text);
        out.push('\n');
    } else {
        out.push_str("[OCR TEXT]\n(no text detected)\n");
    }

    if format == "blocks" {
        if let Some(blocks) = ocr_obj.get("blocks").and_then(|v| v.as_array()) {
            out.push_str(&format!("[OCR BLOCKS ({}) — physical screen pixels]\n", blocks.len()));
            for b in blocks.iter().take(60) {
                let row = b["row"].as_i64().unwrap_or(0);
                let bt = b["text"].as_str().unwrap_or("");
                let cx = b["click"][0].as_f64().map(|v| v.round() as i64).unwrap_or(0);
                let cy = b["click"][1].as_f64().map(|v| v.round() as i64).unwrap_or(0);
                let bx = b["bbox"][0].as_f64().map(|v| v.round() as i64).unwrap_or(0);
                let by = b["bbox"][1].as_f64().map(|v| v.round() as i64).unwrap_or(0);
                let bw = b["bbox"][2].as_f64().map(|v| v.round() as i64).unwrap_or(0);
                let bh = b["bbox"][3].as_f64().map(|v| v.round() as i64).unwrap_or(0);
                let conf = b["conf"].as_f64().unwrap_or(0.0);
                out.push_str(&format!(
                    "[r{row}] \"{bt}\" | click=[{cx},{cy}] | bbox=[{bx},{by},{bw},{bh}] | conf={conf:.2}\n"
                ));
            }
            if blocks.len() > 60 {
                let json_dump = serde_json::to_string_pretty(blocks).unwrap_or_default();
                let spilled = spill_long_tool_output(canon_ws, "ocr_blocks", &json_dump);
                out.push_str(&format!("... (+{} more blocks spilled)\n{spilled}\n", blocks.len() - 60));
            }
        }
    }

    out
}

#[allow(clippy::too_many_arguments)]
async fn execute_hybrid_screenshot_or_ocr(
    workspace_root: &Path,
    window: Option<&str>,
    region: Option<(i32, i32, i32, i32)>,
    scale_pct: Option<u8>,
    mode: Option<&str>,
    lang: Option<&str>,
    format: Option<&str>,
    find: Option<&str>,
    image: Option<&str>,
) -> (String, Option<(String, PathBuf)>) {
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let eff_mode = match mode.unwrap_or("image") {
        "ocr" | "text" => "ocr",
        "both" | "hybrid" => "both",
        _ => "image",
    };
    let eff_format = match format.unwrap_or("plain") {
        "blocks" => "blocks",
        _ => "plain",
    };
    let eff_lang = lang.unwrap_or("vie+eng");

    let resolved_input_image = if let Some(img_rel) = image {
        match resolve_safe_ocr_image_path(&canon_ws, img_rel) {
            Ok(clean) => Some(clean),
            Err(e) => return (format!("\n--- READ_SCREEN ERROR: {e} ---\n"), None),
        }
    } else {
        None
    };

    let need_output_image = eff_mode != "ocr";
    let dir = canon_ws.join("agent-workspace").join("screenshots");
    if need_output_image {
        if let Err(e) = std::fs::create_dir_all(&dir) {
            return (format!("\n--- SCREENSHOT ERROR: {e} ---\n"), None);
        }
    }
    let ts = chrono::Utc::now().format("%Y%m%d_%H%M%S_%3f");
    let fname = format!("screen_{ts}.png");
    let abs_path = dir.join(&fname);
    let rel_path = format!("agent-workspace/screenshots/{fname}");

    // Primary path: OrbitOCR local sidecar (--serve), supporting PrintWindow occluded capture + Vietnamese/English/CJK OCR.
    let mut ocr_fallback_note: Option<String> = None;
    if crate::ocr::is_ocr_available(Some(&canon_ws)) {
        let ocr_req = crate::ocr::OcrRequest {
            mode: eff_mode.to_string(),
            window: window.map(|s| s.to_string()),
            region: region.map(|(x, y, w, h)| format!("{x},{y},{w},{h}")),
            lang: if eff_mode != "image" {
                Some(eff_lang.to_string())
            } else {
                None
            },
            format: if eff_mode != "image" {
                Some(eff_format.to_string())
            } else {
                None
            },
            find: find.map(|s| s.to_string()),
            scale: scale_pct.map(|p| (p as f32) / 100.0),
            out_image: if need_output_image {
                Some(crate::ocr::strip_win_extended_prefix(&abs_path))
            } else {
                None
            },
            image: resolved_input_image.clone(),
            min_conf: None,
        };
        match crate::ocr::call_ocr(Some(&canon_ws), &ocr_req).await {
            Ok(resp) if resp["ok"].as_bool() == Some(true) => {
                let text = format_orbit_ocr_result(&canon_ws, eff_mode, eff_format, &rel_path, &resp);
                let attachment = if need_output_image && abs_path.is_file() {
                    Some((rel_path, abs_path))
                } else {
                    None
                };
                return (text, attachment);
            }
            Ok(resp) => {
                let err_msg = resp["error"].as_str().unwrap_or("unknown OrbitOCR error");
                // Logical target errors (window not found, invalid region) should report cleanly instead of taking wrong screen.
                if eff_mode == "ocr"
                    || err_msg.contains("window not found")
                    || err_msg.contains("invalid region")
                    || err_msg.contains("region outside")
                    || err_msg.contains("cannot load image")
                {
                    return (format!("\n--- READ_SCREEN ERROR: {err_msg} ---\n"), None);
                }
                ocr_fallback_note = Some(err_msg.to_string());
            }
            Err(e) => {
                ocr_fallback_note = Some(e);
            }
        }
    } else if eff_mode == "ocr" {
        return (
            "\n--- READ_SCREEN OCR UNAVAILABLE: OrbitOCR.exe was not found on this host (or CPU lacks AVX2). Use <screenshot mode=\"image\" /> instead. ---\n".to_string(),
            None,
        );
    }

    if eff_mode == "ocr" {
        let why = ocr_fallback_note.unwrap_or_else(|| "OrbitOCR unavailable".to_string());
        return (
            format!("\n--- READ_SCREEN OCR UNAVAILABLE: {why}. Use <screenshot mode=\"image\" /> instead. ---\n"),
            None,
        );
    }
    if let Some(src_img) = resolved_input_image {
        let why = ocr_fallback_note.unwrap_or_else(|| "OrbitOCR unavailable".to_string());
        return (
            format!("\n--- READ_SCREEN ERROR: cannot run OCR on existing image `{src_img}` ({why}) ---\n"),
            None,
        );
    }

    // PowerShell CopyFromScreen fallback (always works on any Windows PC even when OCR folder is omitted)
    let win_filter = ps_single_quote(window.unwrap_or(""));
    let (has_reg, rx, ry, rw, rh) = match region {
        Some((x, y, w, h)) => (true, x, y, w, h),
        None => (false, 0, 0, 0, 0),
    };
    let scale_val = scale_pct.map(|p| (p as f32) / 100.0).unwrap_or(1.0_f32);
    let has_scale = scale_pct.is_some();
    let out_clean = crate::ocr::strip_win_extended_prefix(&abs_path);
    let out_ps = ps_single_quote(&out_clean);
    let script = format!(
        r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct OrbitRectS {{ public int Left; public int Top; public int Right; public int Bottom; }}
public class OrbitCap {{
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out OrbitRectS rect);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}}
"@
[OrbitCap]::SetProcessDPIAware() | Out-Null
$filter = {win_filter}
$left = 0; $top = 0; $width = 0; $height = 0; $targetLabel = 'PrimaryScreen'
if ($filter -ne '') {{
    $proc = Get-Process | Where-Object {{ $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like "*$filter*" -or $_.ProcessName -like "*$filter*") }} | Select-Object -First 1
    if ($proc) {{
        [OrbitCap]::ShowWindow($proc.MainWindowHandle, 9) | Out-Null
        [OrbitCap]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
        Start-Sleep -Milliseconds 180
        $r = New-Object OrbitRectS
        if ([OrbitCap]::GetWindowRect($proc.MainWindowHandle, [ref]$r) -and ($r.Right - $r.Left) -gt 40 -and ($r.Bottom - $r.Top) -gt 40) {{
            $left = $r.Left; $top = $r.Top; $width = $r.Right - $r.Left; $height = $r.Bottom - $r.Top
            $targetLabel = "$($proc.ProcessName): $($proc.MainWindowTitle)"
        }}
    }}
}}
if ($width -le 0 -or $height -le 0) {{
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $left = $bounds.X; $top = $bounds.Y; $width = $bounds.Width; $height = $bounds.Height
}}
if (${has_reg}) {{
    $rx = [int]{rx}; $ry = [int]{ry}; $rw = [int]{rw}; $rh = [int]{rh}
    if ($filter -ne '') {{
        $left = $left + [Math]::Max(0, $rx)
        $top = $top + [Math]::Max(0, $ry)
    }} else {{
        $left = $rx; $top = $ry
    }}
    $width = [Math]::Max(16, [Math]::Min($rw, $width))
    $height = [Math]::Max(16, [Math]::Min($rh, $height))
}}
$bmp = New-Object System.Drawing.Bitmap($width, $height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($left, $top, 0, 0, $bmp.Size)
$g.Dispose()
if (${has_scale} -and {scale_val} -lt 0.999) {{
    $newW = [Math]::Max(64, [int]([double]$bmp.Width * {scale_val}))
    $newH = [Math]::Max(64, [int]([double]$bmp.Height * {scale_val}))
    $scaled = New-Object System.Drawing.Bitmap($newW, $newH)
    $gs = [System.Drawing.Graphics]::FromImage($scaled)
    $gs.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $gs.DrawImage($bmp, 0, 0, $newW, $newH)
    $gs.Dispose()
    $bmp.Dispose()
    $bmp = $scaled
}} elseif ($bmp.Width -gt 1600) {{
    $newW = 1600
    $newH = [int]([double]$bmp.Height * 1600.0 / [double]$bmp.Width)
    $scaled = New-Object System.Drawing.Bitmap($newW, $newH)
    $gs = [System.Drawing.Graphics]::FromImage($scaled)
    $gs.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $gs.DrawImage($bmp, 0, 0, $newW, $newH)
    $gs.Dispose()
    $bmp.Dispose()
    $bmp = $scaled
}}
$bmp.Save({out_ps}, [System.Drawing.Imaging.ImageFormat]::Png)
$outW = $bmp.Width; $outH = $bmp.Height
$bmp.Dispose()
Write-Output "OK|${{targetLabel}}|${{left}},${{top}}|${{width}}x${{height}}|saved=${{outW}}x${{outH}}"
"#
    );
    match run_hidden_powershell(&script, 20).await {
        Ok(info) if abs_path.is_file() => {
            let note = if eff_mode == "both" {
                let extra = ocr_fallback_note.as_deref().unwrap_or("OrbitOCR not installed on this host");
                format!(" (local OCR unavailable: {extra}; attached image only)")
            } else {
                String::new()
            };
            (
                format!(
                    "\n--- SCREENSHOT CAPTURED & ATTACHED: `{rel_path}` ({info}){note} ---\nThe live desktop screenshot image has been attached natively to this turn for visual inspection.\n"
                ),
                Some((rel_path, abs_path)),
            )
        }
        Ok(info) => (
            format!("\n--- SCREENSHOT FAILED: file not written ({info}) ---\n"),
            None,
        ),
        Err(e) => (format!("\n--- SCREENSHOT ERROR: {e} ---\n"), None),
    }
}

fn cache_key_for_request(req: &WorkerContextRequest) -> Option<String> {
    match req {
        WorkerContextRequest::ReadFile {
            path,
            start_line,
            end_line,
            ranges,
            byte_offset,
            max_bytes,
            tail_lines,
            symbol,
            visual,
        } => {
            if *visual || doc_extract::is_pure_multimodal_media(path) {
                return None; // Always pass through pure image/audio/video or explicit visual=true attachment
            }
            Some(format!(
                "READ_FILE:{}:{}:{}:{}:{}:{}:{}:{}",
                path.trim(),
                start_line.unwrap_or(0),
                end_line.unwrap_or(0),
                ranges.as_deref().unwrap_or(""),
                byte_offset.unwrap_or(u64::MAX),
                max_bytes.unwrap_or(0),
                tail_lines.unwrap_or(0),
                symbol.as_deref().unwrap_or("")
            ))
        }
        WorkerContextRequest::FileOutline { path } => Some(format!("FILE_OUTLINE:{}", path.trim())),
        WorkerContextRequest::ListDir { path } => Some(format!("LIST_DIR:{}", path.trim())),
        WorkerContextRequest::FindFiles { glob } => Some(format!("FIND_FILES:{}", glob.trim())),
        WorkerContextRequest::ReadSkill { name, ref_file } => Some(format!(
            "SKILL:{}:{}",
            name.trim().to_ascii_lowercase(),
            ref_file.as_deref().unwrap_or("").trim()
        )),
        _ => None,
    }
}

fn file_mtime_sig(workspace_root: &Path, rel: &str) -> Option<String> {
    let md = std::fs::metadata(workspace_root.join(rel)).ok()?;
    let mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Some(format!("{}:{mtime}", md.len()))
}

/// Runs worker tool requests with:
/// - Fair multi-file budget sharing
/// - Exact SHA-256 + Interval-Aware read deduplication (avoids resending sub-ranges already read & unchanged)
/// - Native multimodal media attachment collection (PNG/JPG/PDF/DOCX/etc.)
pub async fn fulfill_worker_requests_with_cache(
    workspace_root: &Path,
    requests: &[WorkerContextRequest],
    allow_shell: bool,
    max_total_bytes: usize,
    seen_reads: &mut std::collections::HashMap<String, (u32, String)>,
    current_turn: u32,
) -> FulfillWithMedia {
    use sha2::{Digest, Sha256};

    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let mut out = String::from("[REQUESTED CONTEXT]\n");
    let mut media_attachments: Vec<(String, PathBuf)> = Vec::new();
    let mut non_cacheable = Vec::new();
    let mut remaining = max_total_bytes;

    let mut remaining_reads = requests
        .iter()
        .filter(|r| matches!(r, WorkerContextRequest::ReadFile { .. }))
        .count();

    for req in requests {
        if let Some(key) = cache_key_for_request(req) {
            // Interval-aware dedup check for line-range <read_file> (e.g. 1..150 already inside 1..200)
            if let WorkerContextRequest::ReadFile {
                path,
                start_line,
                end_line,
                ranges: None,
                byte_offset: None,
                tail_lines: None,
                symbol: None,
                ..
            } = req
            {
                if let Ok(rel) = normalize_rel_path(path, false) {
                    if let Some(sig) = file_mtime_sig(&canon_ws, &rel) {
                        let req_s = start_line.unwrap_or(1).max(1);
                        let req_e = end_line.unwrap_or(req_s.saturating_add(400));
                        let iv_key = format!("IV:{rel}");
                        if let Some((prev_turn, prev_val)) = seen_reads.get(&iv_key) {
                            let parts: Vec<&str> = prev_val.split('|').collect();
                            if parts.len() == 3 && parts[2] == sig {
                                if let (Ok(ps), Ok(pe)) =
                                    (parts[0].parse::<usize>(), parts[1].parse::<usize>())
                                {
                                    if req_s >= ps && req_e <= pe {
                                        remaining_reads = remaining_reads.saturating_sub(1);
                                        out.push_str(&format!(
                                            "\n--- READ_FILE '{rel}' ({req_s}..{req_e}): ALREADY_READ within lines {ps}..{pe} on Turn {prev_turn} (unchanged; reuse earlier output above) ---\n"
                                        ));
                                        continue;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let per_cap = if matches!(req, WorkerContextRequest::ReadFile { .. }) && remaining_reads > 1 {
                let c = (remaining / remaining_reads).max(4096).min(remaining);
                remaining_reads = remaining_reads.saturating_sub(1);
                c
            } else {
                if matches!(req, WorkerContextRequest::ReadFile { .. }) {
                    remaining_reads = remaining_reads.saturating_sub(1);
                }
                remaining.max(4096)
            };

            let sync_one = fulfill_worker_requests_sync_inner(
                workspace_root,
                std::slice::from_ref(req),
                per_cap,
                allow_shell,
            );
            media_attachments.extend(sync_one.media_attachments);
            let body = sync_one
                .text
                .strip_prefix("[REQUESTED CONTEXT]\n")
                .unwrap_or(&sync_one.text)
                .trim_start_matches('\n');
            let mut hasher = Sha256::new();
            hasher.update(body.as_bytes());
            let hash_short = hex::encode(hasher.finalize())[..16].to_string();

            if let Some((prev_turn, prev_hash)) = seen_reads.get(&key) {
                if prev_hash == &hash_short && body.len() > 240 {
                    out.push_str(&format!(
                        "\n--- {key}: UNCHANGED since Turn {prev_turn} (reuse earlier output above) ---\n"
                    ));
                    continue;
                }
            }
            seen_reads.insert(key, (current_turn, hash_short));

            // Record covered line interval for interval-aware dedup on future turns
            if let WorkerContextRequest::ReadFile {
                path,
                start_line,
                end_line,
                ranges: None,
                byte_offset: None,
                tail_lines: None,
                symbol: None,
                ..
            } = req
            {
                if !body.contains("...[truncated]...") && !body.contains("ERROR:") {
                    if let Ok(rel) = normalize_rel_path(path, false) {
                        if let Some(sig) = file_mtime_sig(&canon_ws, &rel) {
                            let rs = start_line.unwrap_or(1).max(1);
                            let re = end_line.unwrap_or(rs.saturating_add(400));
                            seen_reads.insert(format!("IV:{rel}"), (current_turn, format!("{rs}|{re}|{sig}")));
                        }
                    }
                }
            }

            remaining = remaining.saturating_sub(body.len());
            out.push('\n');
            out.push_str(body);
        } else {
            non_cacheable.push(req.clone());
        }
    }

    if !non_cacheable.is_empty() {
        let rest = fulfill_worker_requests_async(
            workspace_root,
            &non_cacheable,
            allow_shell,
            remaining.max(8192),
        )
        .await;
        media_attachments.extend(rest.media_attachments);
        let rest_body = rest.text.strip_prefix("[REQUESTED CONTEXT]\n").unwrap_or(&rest.text);
        out.push_str(rest_body);
    }
    FulfillWithMedia {
        text: out,
        media_attachments,
    }
}

fn should_skip_scan_dir(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | ".next"
            | "agent-workspace"
            | ".blindbox"
            | "__pycache__"
            | ".venv"
            | "venv"
    )
}

/// Smart Output Budgeting: preserves error/diagnostic lines and head/tail context
/// instead of blindly truncating the middle and losing the root cause.
pub fn smart_truncate_output(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes || max_bytes < 256 {
        return raw.to_string();
    }
    let lines: Vec<&str> = raw.lines().collect();
    if lines.len() <= 20 {
        let mut cut = max_bytes;
        while cut > 0 && !raw.is_char_boundary(cut) {
            cut -= 1;
        }
        return format!("{}...\n[truncated {} bytes]", &raw[..cut], raw.len().saturating_sub(cut));
    }
    let is_priority = |l: &str| {
        let low = l.to_ascii_lowercase();
        l.contains("error[E")
            || l.contains("FAILED")
            || l.contains("panicked at")
            || low.contains("error:")
            || low.contains("syntaxerror")
            || low.contains("typeerror")
            || low.contains("exception")
            || low.contains("warning:")
    };
    let mut out = String::with_capacity(max_bytes.min(raw.len()));
    let head_count = 10.min(lines.len());
    for l in &lines[..head_count] {
        out.push_str(l);
        out.push('\n');
    }
    let mut omitted = 0usize;
    let tail_start = lines.len().saturating_sub(12).max(head_count);
    let mut err_lines = Vec::new();
    for l in &lines[head_count..tail_start] {
        if is_priority(l) && err_lines.len() < 25 {
            err_lines.push(*l);
        } else {
            omitted += 1;
        }
    }
    if omitted > 0 || !err_lines.is_empty() {
        out.push_str(&format!("\n... [smart-omitted {omitted} log line(s); preserving {} error/warn line(s)] ...\n", err_lines.len()));
        for el in err_lines {
            if out.len() + el.len() + 256 > max_bytes {
                break;
            }
            out.push_str(el);
            out.push('\n');
        }
    }
    out.push('\n');
    for l in &lines[tail_start..] {
        if out.len() + l.len() + 32 > max_bytes {
            break;
        }
        out.push_str(l);
        out.push('\n');
    }
    out
}

fn check_cmd_available(bin: &str) -> bool {
    let mut cmd = std::process::Command::new(bin);
    cmd.arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

/// Consolidated single-call workspace snapshot (< 4 KB) combining git status,
/// top IDE diagnostics, active bg processes, and latest CRUD backup ID.
pub fn workspace_snapshot(workspace_root: &Path, include: &str) -> serde_json::Value {
    let inc = if include.trim().is_empty() {
        "git,diag,bg,backups"
    } else {
        include
    };
    let wants = |k: &str| inc.split(',').any(|p| p.trim().eq_ignore_ascii_case(k) || p.trim() == "all");
    let mut snap = serde_json::Map::new();
    let root_str = workspace_root.to_string_lossy();
    snap.insert(
        "workspace_root".into(),
        serde_json::json!(root_str.strip_prefix(r"\\?\").unwrap_or(&root_str)),
    );

    if wants("git") {
        let mut cmd = std::process::Command::new("git");
        cmd.args(["status", "--short", "-b"]).current_dir(workspace_root);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let git_lines: Vec<String> = cmd
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .take(25)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        snap.insert("git_short".into(), serde_json::json!(git_lines));
    }

    if wants("diag") {
        let diag_file = workspace_root
            .join("agent-workspace")
            .join("diagnostics")
            .join("problems.json");
        let top_diags: Vec<serde_json::Value> = std::fs::read_to_string(&diag_file)
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .and_then(|v| v.as_array().cloned())
            .map(|arr| arr.into_iter().take(10).collect())
            .unwrap_or_default();
        snap.insert("diagnostics_top".into(), serde_json::json!(top_diags));
    }

    if wants("bg") {
        snap.insert("bg_processes".into(), serde_json::json!(list_active_bg_processes()));
    }

    if wants("backups") {
        let backups_dir = workspace_root.join("agent-workspace").join("backups");
        let mut ids: Vec<String> = std::fs::read_dir(&backups_dir)
            .ok()
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().is_dir())
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        ids.sort();
        snap.insert("latest_backup".into(), serde_json::json!(ids.last().cloned()));
        snap.insert("backup_count".into(), serde_json::json!(ids.len()));
    }

    serde_json::Value::Object(snap)
}

/// Single-call readiness check for local toolchain, OCR sidecar, and Chrome detection.
pub fn tool_health(workspace_root: &Path) -> serde_json::Value {
    let ocr_ok = crate::ocr::is_ocr_available(Some(workspace_root));
    let ocr_engine = crate::ocr::ocr_engine_label(Some(workspace_root));
    let chrome_ok = crate::desktop::launcher::BrowserLauncher::detect_browser_executable("").is_ok();
    serde_json::json!({
        "ocr_available": ocr_ok,
        "ocr_engine": ocr_engine,
        "chrome_detected": chrome_ok,
        "git_available": check_cmd_available("git"),
        "node_available": check_cmd_available("node"),
        "cargo_available": check_cmd_available("cargo"),
        "python_available": check_cmd_available("python"),
    })
}

/// Runs a build/test/script command with optional warmup + N timed runs,
/// returning `min_ms`, `median_ms`, `p95_ms`, `max_ms`, and failure status.
pub fn bench_cmd(
    workspace_root: &Path,
    cmd_str: &str,
    runs: usize,
    warmup: usize,
    timeout_sec: u64,
) -> serde_json::Value {
    let clean_cmd = cmd_str.trim();
    if clean_cmd.is_empty() {
        return serde_json::json!({ "ok": false, "error": "cmd must not be empty" });
    }
    let n_runs = runs.clamp(1, 20);
    let n_warmup = warmup.min(5);
    let _timeout = timeout_sec.clamp(5, 300);

    let run_once = || -> (bool, i32, u64, String) {
        let start = std::time::Instant::now();
        #[cfg(windows)]
        let mut c = {
            use std::os::windows::process::CommandExt;
            let mut x = std::process::Command::new("powershell");
            x.args(["-NoProfile", "-Command", clean_cmd])
                .creation_flags(0x0800_0000);
            x
        };
        #[cfg(not(windows))]
        let mut c = {
            let mut x = std::process::Command::new("sh");
            x.args(["-c", clean_cmd]);
            x
        };
        c.current_dir(workspace_root);
        match c.output() {
            Ok(out) => {
                let ms = start.elapsed().as_millis() as u64;
                let code = out.status.code().unwrap_or(-1);
                let tail = if out.status.success() {
                    String::new()
                } else {
                    smart_truncate_output(&String::from_utf8_lossy(&out.stderr), 1000)
                };
                (out.status.success(), code, ms, tail)
            }
            Err(e) => (false, -1, start.elapsed().as_millis() as u64, e.to_string()),
        }
    };

    for _ in 0..n_warmup {
        let _ = run_once();
    }
    let mut times = Vec::with_capacity(n_runs);
    let mut last_code = 0i32;
    let mut last_err = String::new();
    let mut ok_count = 0usize;
    for _ in 0..n_runs {
        let (ok, code, ms, err) = run_once();
        times.push(ms);
        last_code = code;
        if ok {
            ok_count += 1;
        } else {
            last_err = err;
        }
    }
    let mut sorted = times.clone();
    sorted.sort_unstable();
    let min_ms = sorted.first().copied().unwrap_or(0);
    let max_ms = sorted.last().copied().unwrap_or(0);
    let median_ms = sorted.get(sorted.len() / 2).copied().unwrap_or(0);
    let p95_idx = ((sorted.len().saturating_sub(1) as f64) * 0.95).round() as usize;
    let p95_ms = sorted.get(p95_idx).copied().unwrap_or(max_ms);

    serde_json::json!({
        "ok": ok_count == n_runs,
        "cmd": clean_cmd,
        "warmup": n_warmup,
        "runs": n_runs,
        "passed": ok_count,
        "last_exit_code": last_code,
        "min_ms": min_ms,
        "median_ms": median_ms,
        "p95_ms": p95_ms,
        "max_ms": max_ms,
        "samples_ms": times,
        "last_error": if last_err.is_empty() { serde_json::Value::Null } else { serde_json::json!(last_err) },
    })
}

/// Inspects Cargo (`Cargo.lock`/`Cargo.toml`) and npm (`package.json`/`package-lock.json`)
/// dependencies locally with duplicate version detection.
pub fn dep_inspect(
    workspace_root: &Path,
    ecosystem: &str,
    package_filter: &str,
    duplicates_only: bool,
) -> serde_json::Value {
    let eco = ecosystem.trim().to_ascii_lowercase();
    let wants_cargo = eco.is_empty() || eco == "all" || eco == "cargo";
    let wants_npm = eco.is_empty() || eco == "all" || eco == "npm";
    let flt = package_filter.trim().to_ascii_lowercase();
    let mut report = serde_json::Map::new();

    if wants_cargo {
        let mut versions_by_pkg: std::collections::BTreeMap<String, Vec<String>> =
            std::collections::BTreeMap::new();
        for rel in ["Cargo.lock", "daemon/Cargo.lock"] {
            let p = workspace_root.join(rel);
            let Ok(raw) = std::fs::read_to_string(&p) else {
                continue;
            };
            let mut cur_name: Option<String> = None;
            for line in raw.lines() {
                let t = line.trim();
                if t == "[[package]]" {
                    cur_name = None;
                } else if let Some(rest) = t.strip_prefix("name = ") {
                    cur_name = Some(rest.trim_matches('"').to_string());
                } else if let Some(rest) = t.strip_prefix("version = ") {
                    if let Some(ref name) = cur_name {
                        let ver = rest.trim_matches('"').to_string();
                        let e = versions_by_pkg.entry(name.clone()).or_default();
                        if !e.contains(&ver) {
                            e.push(ver);
                        }
                    }
                }
            }
            break;
        }
        let total = versions_by_pkg.len();
        let mut dupes = serde_json::Map::new();
        let mut matched = serde_json::Map::new();
        for (name, vers) in versions_by_pkg {
            if vers.len() > 1 {
                dupes.insert(name.clone(), serde_json::json!(vers));
            }
            if (!flt.is_empty() && name.to_ascii_lowercase().contains(&flt))
                || (duplicates_only && vers.len() > 1)
            {
                matched.insert(name, serde_json::json!(vers));
            }
        }
        report.insert(
            "cargo".into(),
            serde_json::json!({
                "total_packages": total,
                "duplicate_count": dupes.len(),
                "duplicates": dupes.into_iter().take(25).collect::<serde_json::Map<_, _>>(),
                "filtered": matched.into_iter().take(30).collect::<serde_json::Map<_, _>>(),
            }),
        );
    }

    if wants_npm {
        let mut npm_pkgs = serde_json::Map::new();
        for rel in ["package.json", "extension/package.json", "vscode-extension/package.json"] {
            let p = workspace_root.join(rel);
            let Ok(raw) = std::fs::read_to_string(&p) else {
                continue;
            };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            let mut deps = serde_json::Map::new();
            for sec in ["dependencies", "devDependencies"] {
                if let Some(obj) = v.get(sec).and_then(|x| x.as_object()) {
                    for (k, val) in obj {
                        if !flt.is_empty() && !k.to_ascii_lowercase().contains(&flt) {
                            continue;
                        }
                        if !duplicates_only {
                            deps.insert(k.clone(), val.clone());
                        }
                    }
                }
            }
            npm_pkgs.insert(rel.to_string(), serde_json::Value::Object(deps));
        }
        report.insert("npm".into(), serde_json::Value::Object(npm_pkgs));
    }

    serde_json::Value::Object(report)
}

/// Runs `cargo audit` / `npm audit --json` when installed, returning compact findings.
pub fn dep_audit(workspace_root: &Path, ecosystem: &str, severity: &str) -> serde_json::Value {
    let eco = ecosystem.trim().to_ascii_lowercase();
    let wants_cargo = eco.is_empty() || eco == "all" || eco == "cargo";
    let wants_npm = eco.is_empty() || eco == "all" || eco == "npm";
    let mut out = serde_json::Map::new();

    if wants_cargo {
        if check_cmd_available("cargo-audit") {
            let target = if workspace_root.join("daemon/Cargo.toml").exists() {
                workspace_root.join("daemon")
            } else {
                workspace_root.to_path_buf()
            };
            let mut cmd = std::process::Command::new("cargo");
            cmd.args(["audit", "--json"]).current_dir(target);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            match cmd.output() {
                Ok(res) => {
                    let s = String::from_utf8_lossy(&res.stdout);
                    out.insert(
                        "cargo".into(),
                        serde_json::json!({
                            "ok": res.status.success(),
                            "summary": smart_truncate_output(&s, 2000),
                        }),
                    );
                }
                Err(e) => {
                    out.insert("cargo".into(), serde_json::json!({ "ok": false, "error": e.to_string() }));
                }
            }
        } else {
            out.insert(
                "cargo".into(),
                serde_json::json!({ "available": false, "note": "cargo-audit not installed" }),
            );
        }
    }

    if wants_npm {
        let mut npm_res = serde_json::Map::new();
        for rel in [".", "extension", "vscode-extension"] {
            let dir = workspace_root.join(rel);
            if !dir.join("package-lock.json").exists() {
                continue;
            }
            let mut cmd = std::process::Command::new("npm");
            cmd.args(["audit", "--json", &format!("--audit-level={}", if severity.is_empty() { "high" } else { severity })])
                .current_dir(&dir);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            match cmd.output() {
                Ok(res) => {
                    let raw = String::from_utf8_lossy(&res.stdout);
                    let meta = serde_json::from_str::<serde_json::Value>(&raw)
                        .ok()
                        .and_then(|v| v.get("metadata").and_then(|m| m.get("vulnerabilities")).cloned());
                    npm_res.insert(
                        rel.to_string(),
                        serde_json::json!({
                            "ok": res.status.success(),
                            "vulnerabilities": meta,
                        }),
                    );
                }
                Err(e) => {
                    npm_res.insert(rel.to_string(), serde_json::json!({ "ok": false, "error": e.to_string() }));
                }
            }
        }
        out.insert("npm".into(), serde_json::Value::Object(npm_res));
    }

    serde_json::Value::Object(out)
}

pub fn scan_workspace(
    workspace_root: &Path,
    max_depth: usize,
    max_entries: usize,
) -> serde_json::Value {
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let max_d = max_depth.clamp(1, 10);
    let max_e = max_entries.clamp(20, 2000);

    let mut lines = Vec::new();
    let mut total_files = 0usize;
    let mut truncated = false;

    fn walk(
        dir: &Path,
        rel_prefix: &str,
        depth: usize,
        max_d: usize,
        max_e: usize,
        lines: &mut Vec<String>,
        total_files: &mut usize,
        truncated: &mut bool,
    ) {
        if *truncated || depth > max_d {
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<(String, PathBuf, bool)> = rd
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                if is_dir && should_skip_scan_dir(&name) {
                    return None;
                }
                if !is_dir && is_sensitive_or_reserved_path(&name) {
                    return None;
                }
                Some((name, e.path(), is_dir))
            })
            .collect();
        entries.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));

        for (name, path, is_dir) in entries {
            if lines.len() >= max_e {
                *truncated = true;
                return;
            }
            let rel = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };
            if is_dir {
                lines.push(format!("{rel}/"));
                if depth < max_d {
                    walk(
                        &path,
                        &rel,
                        depth + 1,
                        max_d,
                        max_e,
                        lines,
                        total_files,
                        truncated,
                    );
                }
            } else {
                *total_files += 1;
                lines.push(rel);
            }
        }
    }

    walk(
        &canon_ws,
        "",
        1,
        max_d,
        max_e,
        &mut lines,
        &mut total_files,
        &mut truncated,
    );

    json!({
        "root": canon_ws.to_string_lossy().to_string(),
        "total_files": total_files,
        "returned_entries": lines.len(),
        "truncated": truncated,
        "tree_text": lines.join("\n"),
    })
}

/// Translates top-level unquoted `&&` chains into Windows PowerShell 5.1 compatible
/// `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ` sequences so LLM-generated
/// shell chains (`cd app && npm test`) never fail with PS 5.1 syntax errors.
pub fn translate_ps51_chain(cmd: &str) -> String {
    let bytes = cmd.as_bytes();
    let mut out = String::with_capacity(cmd.len() + 32);
    let mut i = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    while i < bytes.len() {
        let ch = bytes[i] as char;
        if ch == '\'' && !in_double {
            in_single = !in_single;
            out.push(ch);
            i += 1;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            out.push(ch);
            i += 1;
            continue;
        }
        if !in_single && !in_double && i + 1 < bytes.len() && bytes[i] == b'&' && bytes[i + 1] == b'&' {
            out.push_str("; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ");
            i += 2;
            continue;
        }
        if let Some(c) = cmd[i..].chars().next() {
            out.push(c);
            i += c.len_utf8();
        } else {
            break;
        }
    }
    out
}

pub async fn run_verify_command(workspace_root: &Path, cmd: &str, timeout_sec: u64) -> VerifyResult {
    run_cmd_with_shell(workspace_root, cmd, timeout_sec, None).await
}

pub async fn run_cmd_with_shell(
    workspace_root: &Path,
    cmd: &str,
    timeout_sec: u64,
    shell_opt: Option<&str>,
) -> VerifyResult {
    let start = Instant::now();
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return VerifyResult {
            command: String::new(),
            passed: true,
            exit_code: 0,
            output_excerpt: String::new(),
            duration_ms: 0,
        };
    }

    let shell_kind = shell_opt.unwrap_or("powershell").trim().to_ascii_lowercase();
    #[cfg(windows)]
    let mut command = {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = if shell_kind == "cmd" || shell_kind == "cmd.exe" {
            let mut cc = tokio::process::Command::new("cmd.exe");
            cc.args(["/D", "/C", &format!("chcp 65001 > nul & {trimmed}")]);
            cc
        } else {
            let ps_exe = if shell_kind == "pwsh" { "pwsh.exe" } else { "powershell.exe" };
            let translated = translate_ps51_chain(trimmed);
            // Set UTF-8 streams in-process without spawning an external `chcp.com` child process (~150-300ms faster per call!)
            let ps_script = format!(
                "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); {translated}"
            );
            let mut pc = tokio::process::Command::new(ps_exe);
            pc.args(["-NoProfile", "-NonInteractive", "-Command", &ps_script]);
            pc
        };
        c.creation_flags(CREATE_NO_WINDOW);
        c.env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
        c
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", trimmed]);
        c
    };

    command
        .current_dir(workspace_root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    let child = match command.spawn() {
        Ok(ch) => ch,
        Err(err) => {
            return VerifyResult {
                command: trimmed.to_string(),
                passed: false,
                exit_code: -1,
                output_excerpt: format!("failed to spawn command: {err}"),
                duration_ms: start.elapsed().as_millis() as u64,
            };
        }
    };
    let child_pid = child.id();
    let timeout = tokio::time::Duration::from_secs(timeout_sec.max(5));
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(out)) => {
            let mut combined = String::from_utf8_lossy(&out.stdout).to_string();
            let stderr = String::from_utf8_lossy(&out.stderr);
            if !stderr.trim().is_empty() {
                if !combined.is_empty() && !combined.ends_with('\n') {
                    combined.push('\n');
                }
                combined.push_str(&stderr);
            }
            let excerpt = compress_cmd_output(&combined, 2500, 5500);
            VerifyResult {
                command: trimmed.to_string(),
                passed: out.status.success(),
                exit_code: out.status.code().unwrap_or(-1),
                output_excerpt: excerpt,
                duration_ms: start.elapsed().as_millis() as u64,
            }
        }
        Ok(Err(err)) => VerifyResult {
            command: trimmed.to_string(),
            passed: false,
            exit_code: -1,
            output_excerpt: format!("command execution error: {err}"),
            duration_ms: start.elapsed().as_millis() as u64,
        },
        Err(_) => {
            #[cfg(windows)]
            if let Some(pid) = child_pid {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                let _ = std::process::Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
            }
            VerifyResult {
                command: trimmed.to_string(),
                passed: false,
                exit_code: -2,
                output_excerpt: format!("command timed out after {}s (process tree terminated)", timeout_sec.max(5)),
                duration_ms: start.elapsed().as_millis() as u64,
            }
        }
    }
}

/// Queries VS Code's live Language Server (`vscode.executeDefinitionProvider` /
/// `vscode.executeReferenceProvider`) via `agent-workspace/lsp_bridge/`.
/// Falls back cleanly to a targeted grep around the symbol at `(line, col)` if VS Code is not attached.
async fn query_vscode_lsp_bridge(
    workspace_root: &Path,
    kind: &str,
    rel_raw: &str,
    line: usize,
    col: usize,
) -> String {
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let rel = match normalize_rel_path(rel_raw, false) {
        Ok(r) => r,
        Err(e) => return format!("\n--- LSP_{} '{rel_raw}' ERROR: {e} ---\n", kind.to_uppercase()),
    };
    if is_sensitive_or_reserved_path(&rel) {
        return format!("\n--- LSP_{} '{rel}' BLOCKED ---\n", kind.to_uppercase());
    }
    let _ = BlindboxPackager::ensure_hidden_agent_workspace(&canon_ws);
    let bridge_dir = canon_ws.join("agent-workspace").join("lsp_bridge");
    let _ = std::fs::create_dir_all(&bridge_dir);
    let req_id = ulid::Ulid::new().to_string();
    let req_path = bridge_dir.join(format!("req_{req_id}.json"));
    let res_path = bridge_dir.join(format!("res_{req_id}.json"));
    let payload = serde_json::json!({
        "id": req_id,
        "kind": kind,
        "path": rel,
        "line": line,
        "col": col,
        "created_at": chrono::Utc::now().to_rfc3339(),
    });
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let _ = std::fs::write(&req_path, bytes);
    }

    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(2400);
    while std::time::Instant::now() < deadline {
        if res_path.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&res_path) {
                let _ = std::fs::remove_file(&req_path);
                let _ = std::fs::remove_file(&res_path);
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(items) = val.get("locations").and_then(|v| v.as_array()) {
                        if items.is_empty() {
                            return format!(
                                "\n--- LSP_{} '{rel}:{line}:{col}': 0 results ---\n",
                                kind.to_uppercase()
                            );
                        }
                        let mut lines = Vec::new();
                        for loc in items.iter().take(40) {
                            let lp = loc.get("path").and_then(|v| v.as_str()).unwrap_or("?");
                            let ll = loc.get("line").and_then(|v| v.as_u64()).unwrap_or(1);
                            let lc = loc.get("col").and_then(|v| v.as_u64()).unwrap_or(1);
                            let prev = loc.get("preview").and_then(|v| v.as_str()).unwrap_or("");
                            if prev.is_empty() {
                                lines.push(format!("{lp}:{ll}:{lc}"));
                            } else {
                                lines.push(format!("{lp}:{ll}:{lc}: {prev}"));
                            }
                        }
                        return format!(
                            "\n--- LSP_{} '{rel}:{line}:{col}' ({} hit(s)) ---\n{}\n",
                            kind.to_uppercase(),
                            items.len(),
                            lines.join("\n")
                        );
                    }
                    if let Some(err) = val.get("error").and_then(|v| v.as_str()) {
                        return format!(
                            "\n--- LSP_{} '{rel}:{line}:{col}' ERROR: {err} ---\n",
                            kind.to_uppercase()
                        );
                    }
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(45)).await;
    }
    let _ = std::fs::remove_file(&req_path);

    // Graceful offline fallback: extract identifier at (line, col) and run fast workspace grep!
    let abs = canon_ws.join(&rel);
    if let Ok(content) = std::fs::read_to_string(&abs) {
        if let Some(src_line) = content.lines().nth(line.saturating_sub(1)) {
            let chars: Vec<char> = src_line.chars().collect();
            let idx = col.saturating_sub(1).min(chars.len().saturating_sub(1));
            let is_ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
            if !chars.is_empty() {
                let mut start = idx;
                while start > 0 && is_ident(chars[start - 1]) {
                    start -= 1;
                }
                let mut end = idx;
                while end < chars.len() && is_ident(chars[end]) {
                    end += 1;
                }
                let sym: String = chars[start..end].iter().collect();
                if sym.len() >= 2 {
                    let fallback = grep_workspace_files(&canon_ws, &sym, None, true, Some(0), 30);
                    return format!(
                        "\n--- LSP_{} '{rel}:{line}:{col}' (VS Code LSP offline; grep fallback for `{sym}`) ---\n{fallback}",
                        kind.to_uppercase()
                    );
                }
            }
        }
    }
    format!(
        "\n--- LSP_{} '{rel}:{line}:{col}': VS Code LSP bridge unavailable ---\n",
        kind.to_uppercase()
    )
}

/// P2 Zero-Turn Context Bundle: pre-injects cached `file_info` + `file_outline` for any large text
/// file (> 8 KB) in `read_files` right into Turn 1 so Lead/Sub-Workers skip Turn 1 completely!
pub fn build_zero_turn_file_bundle(
    workspace_root: &Path,
    read_files: &[String],
    max_chars: usize,
) -> String {
    if read_files.is_empty() || max_chars < 400 {
        return String::new();
    }
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let mut sections = Vec::new();
    let mut used = 0usize;
    let mut seen = std::collections::HashSet::new();

    for raw in read_files.iter().take(6) {
        if is_gemini_attachable_media(raw) {
            continue;
        }
        let Ok(rel) = normalize_rel_path(raw, false) else {
            continue;
        };
        if rel.is_empty() || is_sensitive_or_reserved_path(&rel) || !seen.insert(rel.clone()) {
            continue;
        }
        let abs = canon_ws.join(&rel);
        let Ok(meta) = std::fs::metadata(&abs) else {
            continue;
        };
        let is_json = rel.to_ascii_lowercase().ends_with(".json");
        let max_size: u64 = if is_json { 256 * 1024 * 1024 } else { 32 * 1024 * 1024 };
        if !meta.is_file() || meta.len() < 8 * 1024 || meta.len() > max_size {
            continue;
        }
        let outline = extract_file_outline(&canon_ws, &rel);
        if outline.contains("SKIPPED:") || outline.contains("ERROR:") {
            continue;
        }
        let mut block = outline.trim().to_string();
        // v1.3.0 Zero-Turn Smart File Digest for medium-large code files (80 KB..350 KB, e.g. JanusMonitorBot.lua 126 KB, main.lua 160 KB):
        // Attach a compact ~1.6 KB header + detected Remotes/Services/Config highlights so Q&A/overview answers in 1 turn!
        if !is_json && meta.len() >= 75 * 1024 && meta.len() <= 380 * 1024 {
            if let Some(digest) = build_smart_code_digest(&abs, &rel, 1600) {
                block.push('\n');
                block.push_str(&digest);
            }
        }
        if used + block.len() > max_chars {
            let take_n = max_chars.saturating_sub(used);
            if take_n > 300 {
                let trunc: String = block.chars().take(take_n).collect();
                sections.push(format!("{trunc}\n...(outline truncated)"));
            }
            break;
        }
        used += block.len();
        sections.push(block);
    }

    // v1.3.0 Local Rust Auto-Scout: when BOTH a code file and a large JSON dump (>200 KB) are in read_files,
    // extract domain Remote/Module keywords from the code file and pre-locate matching keys inside the JSON in <35ms!
    if used + 600 < max_chars {
        if let Some(scout) = build_local_auto_scout_hints(&canon_ws, read_files, max_chars.saturating_sub(used).min(1500)) {
            sections.push(scout);
        }
    }

    if sections.is_empty() {
        String::new()
    } else {
        format!(
            "[PRE-LOADED FILE OUTLINES & DIGESTS — skip <file_outline> and use directly or read tight surgical ranges]\n{}\n\n",
            sections.join("\n\n")
        )
    }
}

/// Builds a compact ~1.5 KB digest for 80 KB..380 KB code files (top header comments + key Remotes/URLs/Config markers)
/// so Q&A questions like "what does JanusMonitorBot.lua do?" complete in 1 turn without extra <read_file> round-trips!
fn build_smart_code_digest(abs_path: &Path, rel: &str, max_chars: usize) -> Option<String> {
    let raw = std::fs::read_to_string(abs_path).ok()?;
    let mut header_lines: Vec<String> = Vec::new();
    let mut highlights: Vec<String> = Vec::new();
    let mut seen_hl = std::collections::HashSet::new();

    for (idx, line) in raw.lines().enumerate() {
        let t = line.trim();
        if idx < 45 && !t.is_empty() && header_lines.len() < 16 {
            let short: String = t.chars().take(110).collect();
            header_lines.push(format!("  L{}: {short}", idx + 1));
        }
        if highlights.len() < 14 {
            let is_hl = t.contains("InvokeServer(")
                || t.contains("FireServer(")
                || t.contains("discord.com/api/webhooks")
                || t.contains("GITHUB_RAW")
                || t.contains("queue_on_teleport")
                || t.contains("CreateUI")
                || t.contains("HeaderTitle.Text")
                || t.contains("ScreenGui")
                || t.contains("HttpGet")
                || t.contains("writefile(")
                || t.contains("WaitForChild(\"Remotes\")")
                || t.contains("ReplicatedStorage");
            if is_hl && !t.starts_with("--") {
                let short: String = t.chars().take(100).collect();
                if seen_hl.insert(short.clone()) {
                    highlights.push(format!("  L{}: {short}", idx + 1));
                }
            }
        }
    }
    if header_lines.is_empty() && highlights.is_empty() {
        return None;
    }
    let mut out = format!("[ZERO-TURN SMART DIGEST '{rel}']\n");
    if !header_lines.is_empty() {
        out.push_str("Header excerpt:\n");
        for l in header_lines {
            if out.len() + l.len() + 2 > max_chars / 2 {
                break;
            }
            out.push_str(&l);
            out.push('\n');
        }
    }
    if !highlights.is_empty() {
        out.push_str("Key API/Remote/Config signals:\n");
        for l in highlights {
            if out.len() + l.len() + 2 > max_chars {
                break;
            }
            out.push_str(&l);
            out.push('\n');
        }
    }
    Some(out.trim_end().to_string())
}

/// Streams a huge JSON file looking for keys matching high-signal domain identifiers found in the companion code file.
fn build_local_auto_scout_hints(
    canon_ws: &Path,
    read_files: &[String],
    max_chars: usize,
) -> Option<String> {
    use std::io::{BufRead, BufReader};
    let mut code_files = Vec::new();
    let mut json_files = Vec::new();
    for raw in read_files {
        let Ok(rel) = normalize_rel_path(raw, false) else { continue };
        let abs = canon_ws.join(&rel);
        let Ok(md) = std::fs::metadata(&abs) else { continue };
        if !md.is_file() { continue; }
        let low = rel.to_ascii_lowercase();
        if low.ends_with(".json") && md.len() >= 200 * 1024 && md.len() <= 256 * 1024 * 1024 {
            json_files.push((rel, abs));
        } else if !low.ends_with(".json") && md.len() >= 4 * 1024 && md.len() <= 1024 * 1024 {
            code_files.push((rel, abs));
        }
    }
    if code_files.is_empty() || json_files.is_empty() {
        return None;
    }

    // Extract top domain keywords from the first code file (WaitForChild("X"), Remotes.X, Shared.X, etc.)
    let src = std::fs::read_to_string(&code_files[0].1).ok()?;
    let stop: std::collections::HashSet<&str> = [
        "LocalPlayer", "PlayerGui", "CoreGui", "HumanoidRootPart", "Humanoid", "Character",
        "ReplicatedStorage", "Workspace", "Players", "RunService", "TweenService",
        "UserInputService", "HttpService", "Lighting", "StarterGui", "Remotes", "Shared",
        "Client", "Server", "Folder", "Frame", "TextLabel", "TextButton", "ScrollingFrame",
    ]
    .into_iter()
    .collect();
    let mut kw_counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for line in src.lines().take(2500) {
        for marker in ["WaitForChild(\"", "FindFirstChild(\"", "Remotes.", "Shared.", "Client."] {
            let mut rest = line;
            while let Some(idx) = rest.find(marker) {
                rest = &rest[idx + marker.len()..];
                let tok: String = rest
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect();
                if tok.len() >= 4 && tok.len() <= 28 && !stop.contains(tok.as_str()) {
                    *kw_counts.entry(tok).or_insert(0) += 1;
                }
            }
        }
    }
    let mut kws: Vec<(String, usize)> = kw_counts.into_iter().collect();
    kws.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let top_kws: Vec<String> = kws.into_iter().take(6).map(|(k, _)| k).collect();
    if top_kws.is_empty() {
        return None;
    }
    let top_kws_low: Vec<String> = top_kws.iter().map(|k| k.to_ascii_lowercase()).collect();

    // Fast single-pass line scan over the first JSON dump for key lines matching these domain keywords
    let (json_rel, json_abs) = &json_files[0];
    let file = std::fs::File::open(json_abs).ok()?;
    let reader = BufReader::with_capacity(256 * 1024, file);
    let mut matched_keys: Vec<String> = Vec::new();
    let mut seen_keys = std::collections::HashSet::new();
    for (idx, line_res) in reader.lines().enumerate() {
        let Ok(line) = line_res else { break };
        if matched_keys.len() >= 22 {
            break;
        }
        let t = line.trim();
        // Match JSON object key lines like `"ReplicatedStorage.Shared.Auction": {`
        if !t.starts_with('"') || !t.contains("\":") {
            continue;
        }
        let Some(key_end) = t[1..].find('"') else { continue };
        let key = &t[1..1 + key_end];
        if key.len() < 4 || key.len() > 110 {
            continue;
        }
        // Focus on dotted Roblox paths or high-signal keys (not generic fields)
        if !key.contains('.') && !key.contains('/') && key.len() < 8 {
            continue;
        }
        let key_low = key.to_ascii_lowercase();
        if top_kws_low.iter().any(|kw| key_low.contains(kw)) && seen_keys.insert(key.to_string()) {
            matched_keys.push(format!("  - \"{key}\" (L{})", idx + 1));
        }
    }
    if matched_keys.is_empty() {
        return None;
    }
    let mut out = format!(
        "[LOCAL AUTO-SCOUT: MATCHING MODULES/REMOTES IN '{json_rel}' FOR '{}' (keywords: {})]\n",
        code_files[0].0,
        top_kws.join(", ")
    );
    for mk in matched_keys {
        if out.len() + mk.len() + 2 > max_chars {
            break;
        }
        out.push_str(&mk);
        out.push('\n');
    }
    Some(out.trim_end().to_string())
}

/// X2 Semantic Repo Map: builds a compact symbol index across the top workspace code files
/// using our mtime-cached `agent-workspace/index.json` so the Lead knows where symbols live on Turn 0!
pub fn build_semantic_repo_map(
    workspace_root: &Path,
    max_files: usize,
    max_chars: usize,
) -> String {
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let mut code_files: Vec<(u64, String)> = Vec::new();

    fn collect_code_files(ws: &Path, dir: &Path, depth: usize, out: &mut Vec<(u64, String)>) {
        if depth > 4 || out.len() >= 120 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        entries.sort();
        for p in entries {
            if out.len() >= 120 {
                break;
            }
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if p.is_dir() {
                let low_dir = name.to_ascii_lowercase();
                let is_vendor_dir = matches!(
                    low_dir.as_str(),
                    "ort_include" | "third_party" | "vendor" | "include" | "external" | "deps"
                );
                if !should_skip_scan_dir(name) && !is_vendor_dir && !name.starts_with('.') {
                    collect_code_files(ws, &p, depth + 1, out);
                }
                continue;
            }
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let is_code = matches!(
                ext.as_str(),
                "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "lua" | "py" | "go" | "cs" | "java" | "cpp" | "c" | "h"
            );
            if !is_code {
                continue;
            }
            if let Ok(meta) = std::fs::metadata(&p) {
                let len = meta.len();
                if len >= 200 && len <= 2 * 1024 * 1024 {
                    if let Ok(rel) = p.strip_prefix(ws) {
                        let rel_s = rel.to_string_lossy().replace('\\', "/");
                        if !is_sensitive_or_reserved_path(&rel_s) {
                            out.push((len, rel_s));
                        }
                    }
                }
            }
        }
    }

    collect_code_files(&canon_ws, &canon_ws, 0, &mut code_files);
    if code_files.is_empty() {
        return String::new();
    }
    // Prefer core/larger source files first (skip minified 1-line bundles)
    code_files.retain(|(_, p)| !p.ends_with(".min.js") && !p.ends_with(".min.lua"));
    code_files.sort_by(|a, b| b.0.cmp(&a.0));

    let mut lines = Vec::new();
    let mut used = 0usize;
    for (_, rel) in code_files.into_iter().take(max_files) {
        let outline = extract_file_outline(&canon_ws, &rel);
        let syms: Vec<String> = outline
            .lines()
            .filter(|l| l.starts_with('L') && l.contains(": "))
            .take(8)
            .map(|l| {
                // Keep "L42: fn foo" compact
                l.chars().take(48).collect::<String>()
            })
            .collect();
        if syms.is_empty() {
            continue;
        }
        let row = format!("- {rel}: {}", syms.join(" | "));
        if used + row.len() + 1 > max_chars {
            break;
        }
        used += row.len() + 1;
        lines.push(row);
    }

    if lines.is_empty() {
        String::new()
    } else {
        format!("[REPO SYMBOL MAP]\n{}\n\n", lines.join("\n"))
    }
}

/// X1 Auto-Verify: reads live VS Code Problems Panel diagnostics snapshot (`ide_diagnostics.json`)
/// and returns Error-severity diagnostics relevant to the recently edited files (if snapshot is fresh <= 90s).
pub fn read_ide_error_diagnostics_for_files(
    workspace_root: &Path,
    touched_files: &[String],
) -> Vec<String> {
    let diag_path = workspace_root
        .join("agent-workspace")
        .join("ide_diagnostics.json");
    let Ok(meta) = std::fs::metadata(&diag_path) else {
        return Vec::new();
    };
    if let Ok(modified) = meta.modified() {
        if let Ok(age) = std::time::SystemTime::now().duration_since(modified) {
            if age.as_secs() > 90 {
                return Vec::new();
            }
        }
    }
    let Ok(raw) = std::fs::read_to_string(&diag_path) else {
        return Vec::new();
    };
    let Ok(items) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) else {
        return Vec::new();
    };
    let clean_touched: Vec<String> = touched_files
        .iter()
        .map(|b| {
            b.trim_start_matches(|c: char| matches!(c, '+' | '~' | 'P' | 'R' | '-' | ' '))
                .trim()
                .replace('\\', "/")
                .to_ascii_lowercase()
        })
        .filter(|s| !s.is_empty())
        .collect();

    let mut errors = Vec::new();
    for item in items {
        let sev = item
            .get("severity")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if sev != "error" {
            continue;
        }
        let file = item
            .get("file")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .replace('\\', "/");
        let file_low = file.to_ascii_lowercase();
        if !clean_touched.is_empty()
            && !clean_touched
                .iter()
                .any(|t| file_low == *t || file_low.ends_with(&format!("/{t}")))
        {
            continue;
        }
        let line = item.get("line").and_then(|v| v.as_u64()).unwrap_or(1);
        let msg = item.get("message").and_then(|v| v.as_str()).unwrap_or("");
        if !msg.is_empty() {
            errors.push(format!("{file}:{line} [Error] {msg}"));
        }
        if errors.len() >= 12 {
            break;
        }
    }
    errors
}

/// X1 Auto-Verify: detects a fast, safe syntax/compile verifier for recently edited files
/// when the user did not supply an explicit `verify_cmd`.
pub fn auto_detect_quick_verify_cmd(
    workspace_root: &Path,
    touched_files: &[String],
) -> Option<String> {
    let clean: Vec<String> = touched_files
        .iter()
        .map(|b| {
            b.trim_start_matches(|c: char| matches!(c, '+' | '~' | 'P' | 'R' | '-' | ' '))
                .trim()
                .replace('\\', "/")
        })
        .filter(|s| !s.is_empty() && workspace_root.join(s).is_file())
        .collect();
    if clean.is_empty() {
        return None;
    }

    // 1. JS / MJS syntax check (sub-second!)
    let js_files: Vec<String> = clean
        .iter()
        .filter(|f| f.ends_with(".js") || f.ends_with(".mjs") || f.ends_with(".cjs"))
        .cloned()
        .collect();
    if !js_files.is_empty() && js_files.len() <= 4 {
        let checks = js_files
            .iter()
            .map(|f| format!("node --check \"{}\"", f.replace('"', "")))
            .collect::<Vec<_>>()
            .join("; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ");
        return Some(checks);
    }

    // 2. Python syntax check (sub-second!)
    let py_files: Vec<String> = clean
        .iter()
        .filter(|f| f.ends_with(".py"))
        .cloned()
        .collect();
    if !py_files.is_empty() && py_files.len() <= 4 {
        let args = py_files
            .iter()
            .map(|f| format!("\"{}\"", f.replace('"', "")))
            .collect::<Vec<_>>()
            .join(" ");
        return Some(format!("python -m py_compile {args}"));
    }

    // 3. JSON parse validation (sub-second!)
    let json_files: Vec<String> = clean
        .iter()
        .filter(|f| f.ends_with(".json"))
        .cloned()
        .collect();
    if !json_files.is_empty() && json_files.len() == clean.len() && json_files.len() <= 3 {
        let checks = json_files
            .iter()
            .map(|f| format!("Get-Content -Raw -LiteralPath \"{}\" | ConvertFrom-Json | Out-Null", f.replace('"', "")))
            .collect::<Vec<_>>()
            .join("; ");
        return Some(checks);
    }

    // 4. Rust cargo check (if Cargo.toml exists at root or daemon/)
    if clean.iter().any(|f| f.ends_with(".rs")) {
        if workspace_root.join("Cargo.toml").is_file() {
            return Some("cargo check --quiet".to_string());
        }
        if workspace_root.join("daemon").join("Cargo.toml").is_file() {
            return Some("cargo check --manifest-path daemon/Cargo.toml --quiet".to_string());
        }
    }

    // 5. TypeScript check (if tsconfig.json exists at root or extension/)
    if clean.iter().any(|f| f.ends_with(".ts") || f.ends_with(".tsx")) {
        if workspace_root.join("tsconfig.json").is_file() {
            return Some("npx --no-install tsc --noEmit".to_string());
        }
        if workspace_root.join("extension").join("tsconfig.json").is_file() {
            return Some("npx --no-install tsc --noEmit -p extension/tsconfig.json".to_string());
        }
    }

    None
}

/// F3 Command Safety Gate: flags destructive commands for optional interactive confirmation in VS Code.
pub fn is_risky_shell_command_for_gate(cmd: &str) -> Option<&'static str> {
    let lower = cmd.to_ascii_lowercase();
    let risky: &[(&str, &str)] = &[
        ("rm -rf", "recursive deletion (`rm -rf`)"),
        ("remove-item -recurse", "recursive PowerShell deletion"),
        ("remove-item -r ", "recursive PowerShell deletion"),
        ("del /f", "forced file deletion (`del /f`)"),
        ("del /s", "recursive file deletion (`del /s`)"),
        ("rd /s", "recursive directory removal (`rd /s`)"),
        ("rmdir /s", "recursive directory removal (`rmdir /s`)"),
        ("git reset --hard", "hard Git reset (discards uncommitted work)"),
        ("git push --force", "forced Git push"),
        ("git push -f", "forced Git push"),
        ("git clean -fd", "Git clean (deletes untracked files)"),
        ("drop table", "SQL DROP TABLE"),
        ("truncate table", "SQL TRUNCATE TABLE"),
    ];
    for (pat, reason) in risky {
        if lower.contains(pat) {
            return Some(*reason);
        }
    }
    None
}

/// X7 Background Process Pill: lists currently running background processes and auto-prunes
/// exited entries older than 20s so dead zombies never linger in capabilities or UI pills!
pub fn list_active_bg_processes() -> Vec<serde_json::Value> {
    let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    let mut out = Vec::new();
    let mut to_remove = Vec::new();
    for (id, entry) in guard.iter_mut() {
        let running = matches!(entry.child.try_wait(), Ok(None));
        if running {
            entry.exited_at = None;
            out.push(serde_json::json!({
                "id": id,
                "pid": entry.pid,
                "cmd": entry.cmd,
                "running": true,
            }));
        } else {
            let exited_since = *entry.exited_at.get_or_insert(now);
            if now.duration_since(exited_since).as_secs() >= 20 {
                to_remove.push(id.clone());
            }
        }
    }
    for id in to_remove {
        guard.remove(&id);
    }
    out
}

pub fn stop_bg_process_by_id(id: &str) -> bool {
    if id.eq_ignore_ascii_case("all") {
        return stop_all_bg_processes() > 0;
    }
    let safe_id: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let mut guard = bg_registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(mut entry) = guard.remove(&safe_id) {
        kill_pid_tree(entry.pid, &mut entry.child, true);
        true
    } else {
        false
    }
}

/// X5 Auto-Learned Project Memory: appends a deduplicated concise operational lesson to `agent-workspace/memory.md`.
pub fn auto_record_learned_memory(workspace_root: &Path, note: &str) {
    let canon_ws =
        std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let _ = append_project_memory(&canon_ws, note);
}

fn shorten_display_path(raw: &str, ws_root: Option<&Path>) -> String {
    let norm = raw.trim().replace('\\', "/");
    if let Some(ws) = ws_root {
        let ws_norm = ws.to_string_lossy().replace('\\', "/");
        let ws_trim = ws_norm.trim_end_matches('/');
        if !ws_trim.is_empty() {
            let norm_low = norm.to_ascii_lowercase();
            let ws_low = ws_trim.to_ascii_lowercase();
            if norm_low.starts_with(&format!("{ws_low}/")) {
                return norm[ws_trim.len() + 1..].to_string();
            }
            if norm_low == ws_low {
                return ".".to_string();
            }
        }
    }
    norm
}

fn summarize_script_purpose(lang: &str, code: &str) -> (String, String) {
    let low = code.to_ascii_lowercase();
    let mut tags: Vec<&'static str> = Vec::new();
    if low.contains("unittest") || low.contains("pytest") || low.contains("cargo test") || low.contains("npm test") {
        tags.push("unit tests");
    }
    if (low.contains("urllib") || low.contains("http.client") || low.contains("requests") || low.contains("fetch("))
        && (low.contains("win.ini") || low.contains("urandom") || low.contains("traversal") || low.contains("30 * 1024") || low.contains("30*1024") || low.contains("31457280"))
    {
        tags.push("HTTP, anti-mock & security probes");
    } else if low.contains("urllib") || low.contains("http.client") || low.contains("invoke-webrequest") || low.contains("/api/health") {
        tags.push("HTTP smoke probes");
    }
    if (low.contains("index.html") || low.contains("static/")) && (low.contains("i18n") || low.contains("createelementns") || low.contains("<svg")) {
        tags.push("static UI & i18n check");
    }
    if (low.contains("get-childitem") || low.contains("get-location")) && (low.contains("code.exe") || low.contains("vs code") || low.contains("microsoft vs code")) {
        tags.push("workspace & boundary check");
    } else if low.contains("get-childitem") && tags.is_empty() {
        tags.push("workspace inspection");
    }
    if (low.contains("netstat") || low.contains("tasklist")) && tags.is_empty() {
        tags.push("port & process check");
    }

    let purpose = if !tags.is_empty() {
        tags.into_iter().take(2).collect::<Vec<_>>().join(" & ")
    } else {
        // Fallback: first clean comment or meaningful command line
        let comment_hint = code
            .lines()
            .map(str::trim)
            .find(|l| {
                (l.starts_with('#') || l.starts_with("//"))
                    && !l.starts_with("#!")
                    && !l.starts_with("# -*-")
                    && l.trim_start_matches(&['#', '/', ' ', '-', '='][..]).chars().count() >= 6
            })
            .map(|l| {
                l.trim_start_matches(&['#', '/', ' ', '-', '='][..])
                    .chars()
                    .take(46)
                    .collect::<String>()
            });
        comment_hint.unwrap_or_else(|| {
            let cmd_line = code
                .lines()
                .map(str::trim)
                .find(|l| {
                    !l.is_empty()
                        && !l.starts_with('#')
                        && !l.starts_with("//")
                        && !l.starts_with("import ")
                        && !l.starts_with("from ")
                        && !l.starts_with("$ErrorActionPreference")
                        && !l.starts_with("try:")
                        && !l.starts_with("const ")
                        && l.len() >= 6
                })
                .unwrap_or("script");
            let short: String = cmd_line.chars().take(42).collect();
            if cmd_line.chars().count() > 42 {
                format!("{short}…")
            } else {
                short
            }
        })
    };

    let preview: String = code
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.trim().is_empty())
        .take(8)
        .collect::<Vec<_>>()
        .join("\n")
        .chars()
        .take(360)
        .collect();
    (format!("Ran {lang} · {purpose}"), preview)
}

/// F1 Granular Per-Tool Activity metadata for Antigravity-style compact activity tree.
pub fn describe_tool_activity(req: &WorkerContextRequest) -> Option<serde_json::Value> {
    describe_tool_activity_in_ws(req, None)
}

pub fn describe_tool_activity_in_ws(
    req: &WorkerContextRequest,
    ws_root: Option<&Path>,
) -> Option<serde_json::Value> {
    match req {
        WorkerContextRequest::ReadFile { path, start_line, end_line, ranges, symbol, tail_lines, .. } => {
            let disp = shorten_display_path(path, ws_root);
            let (label, target_line) = if let Some(rs) = ranges {
                let parsed = parse_line_ranges(rs);
                let first_ln = parsed.first().map(|(s, _)| *s).unwrap_or(1);
                let pretty = if parsed.is_empty() {
                    rs.clone()
                } else {
                    parsed
                        .iter()
                        .map(|(s, e)| if s == e { format!("L{s}") } else { format!("L{s}-L{e}") })
                        .collect::<Vec<_>>()
                        .join(", ")
                };
                (format!("Analyzed {disp}#{pretty}"), first_ln)
            } else if let Some(sym) = symbol {
                (format!("Analyzed {disp} ({sym})"), start_line.unwrap_or(1))
            } else if let Some(tl) = tail_lines {
                (format!("Analyzed {disp} (tail {tl}L)"), 1)
            } else if let (Some(s), Some(e)) = (start_line, end_line) {
                (format!("Analyzed {disp}#L{s}-L{e}"), *s)
            } else if let Some(s) = start_line {
                (format!("Analyzed {disp}#L{s}+"), *s)
            } else {
                (format!("Analyzed {disp}"), 1)
            };
            Some(serde_json::json!({
                "kind": "read",
                "label": label,
                "file": path,
                "line": target_line,
            }))
        }
        WorkerContextRequest::QueryData { path, mode, expr, query, .. } => {
            let disp = shorten_display_path(path, ws_root);
            let q = expr.as_deref().or(query.as_deref()).unwrap_or("");
            let q_short: String = q.chars().take(36).collect();
            let detail = if q_short.is_empty() {
                format!("Queried {disp} ({mode})")
            } else {
                format!("Queried {disp} ({mode}: {q_short})")
            };
            Some(serde_json::json!({
                "kind": "search",
                "label": detail,
                "file": path,
                "line": 1,
            }))
        }
        WorkerContextRequest::FileOutline { path } => {
            let disp = shorten_display_path(path, ws_root);
            Some(serde_json::json!({
                "kind": "read",
                "label": format!("Outlined {disp}"),
                "file": path,
                "line": 1,
            }))
        }
        WorkerContextRequest::FileInfo { path } => {
            let disp = shorten_display_path(path, ws_root);
            Some(serde_json::json!({
                "kind": "read",
                "label": format!("Inspected {disp}"),
                "file": path,
                "line": 1,
            }))
        }
        WorkerContextRequest::ListDir { path } => Some(serde_json::json!({
            "kind": "search",
            "label": format!("Listed {path}"),
        })),
        WorkerContextRequest::FindFiles { glob } => Some(serde_json::json!({
            "kind": "search",
            "label": format!("Found files {glob}"),
        })),
        WorkerContextRequest::GrepSearch { query, path, .. } => {
            let q: String = query.chars().take(40).collect();
            let scope = path.as_deref().unwrap_or(".");
            Some(serde_json::json!({
                "kind": "search",
                "label": format!("Searched \"{q}\" in {scope}"),
                "file": if scope != "." { Some(scope) } else { None::<&str> },
            }))
        }
        WorkerContextRequest::LspDefinition { path, line, .. } => Some(serde_json::json!({
            "kind": "lsp",
            "label": format!("Go to definition {path}:{line}"),
            "file": path,
            "line": line,
        })),
        WorkerContextRequest::LspReferences { path, line, .. } => Some(serde_json::json!({
            "kind": "lsp",
            "label": format!("Found references {path}:{line}"),
            "file": path,
            "line": line,
        })),
        WorkerContextRequest::GetDiagnostics => Some(serde_json::json!({
            "kind": "verify",
            "label": "Checked IDE diagnostics",
        })),
        WorkerContextRequest::RunCmd { cmd, .. } => {
            let short: String = cmd.chars().take(68).collect();
            Some(serde_json::json!({
                "kind": "cmd",
                "label": format!("Ran {short}"),
            }))
        }
        WorkerContextRequest::GitStatus => Some(serde_json::json!({
            "kind": "git",
            "label": "Ran git status",
        })),
        WorkerContextRequest::GitDiff { path } => Some(serde_json::json!({
            "kind": "git",
            "label": format!("Checked git diff {}", path.as_deref().unwrap_or("")).trim().to_string(),
        })),
        WorkerContextRequest::GitLog { count, .. } => Some(serde_json::json!({
            "kind": "git",
            "label": format!("Checked git log (-{count})"),
        })),
        WorkerContextRequest::GitBlame { path, start_line, .. } => Some(serde_json::json!({
            "kind": "git",
            "label": format!("Ran git blame {path}"),
            "file": path,
            "line": start_line.unwrap_or(1),
        })),
        WorkerContextRequest::WebSearch { query } => {
            let q: String = query.chars().take(48).collect();
            Some(serde_json::json!({
                "kind": "web",
                "label": format!("Web search \"{q}\""),
            }))
        }
        WorkerContextRequest::WebFetch { url } => {
            let u: String = url.chars().take(52).collect();
            Some(serde_json::json!({
                "kind": "web",
                "label": format!("Fetched {u}"),
            }))
        }
        WorkerContextRequest::McpCall { server, tool, .. } => Some(serde_json::json!({
            "kind": "mcp",
            "label": format!("{tool} Â· {server}"),
        })),
        WorkerContextRequest::McpList { .. } => Some(serde_json::json!({
            "kind": "mcp",
            "label": "Listed MCP tools",
        })),
        WorkerContextRequest::BgStart { id, cmd, .. } => {
            let short: String = cmd.chars().take(48).collect();
            Some(serde_json::json!({
                "kind": "cmd",
                "label": format!("Started bg '{id}': {short}"),
            }))
        }
        WorkerContextRequest::BgLogs { id, .. } => Some(serde_json::json!({
            "kind": "cmd",
            "label": format!("Read bg logs '{id}'"),
        })),
        WorkerContextRequest::BgStop { id } => Some(serde_json::json!({
            "kind": "cmd",
            "label": format!("Stopped bg '{id}'"),
        })),
        WorkerContextRequest::SaveMemory { .. } => Some(serde_json::json!({
            "kind": "memory",
            "label": "Saved project memory note",
        })),
        WorkerContextRequest::Mkdir { path } => Some(serde_json::json!({
            "kind": "edit",
            "label": format!("Created directory {path}"),
        })),
        WorkerContextRequest::CopyFile { from, to } => Some(serde_json::json!({
            "kind": "edit",
            "label": format!("Copied {from} â†’ {to}"),
            "file": to,
        })),
        WorkerContextRequest::Screenshot { window, mode, find, .. } => Some(serde_json::json!({
            "kind": "pc",
            "label": match (mode.as_deref(), find.as_deref(), window.as_deref()) {
                (Some("ocr"), Some(q), _) => format!("OCR search '{q}'"),
                (Some("ocr"), None, Some(w)) => format!("Reading text via OCR ({w})"),
                (Some("ocr"), None, None) => "Reading screen text via OCR".to_string(),
                (Some("both"), _, Some(w)) => format!("Capturing hybrid screen + OCR ({w})"),
                (Some("both"), _, None) => "Capturing hybrid screen + OCR".to_string(),
                (_, _, Some(w)) => format!("Captured screenshot ({w})"),
                (_, _, None) => "Captured desktop screenshot".to_string(),
            },
        })),
        WorkerContextRequest::DesktopWindows => Some(serde_json::json!({
            "kind": "pc",
            "label": "Listed open Windows apps",
        })),
        WorkerContextRequest::OpenApp { target, .. } => Some(serde_json::json!({
            "kind": "pc",
            "label": format!("Opened app {target}"),
        })),
        WorkerContextRequest::GuiAction { action, window, .. } => Some(serde_json::json!({
            "kind": "pc",
            "label": match window {
                Some(w) => format!("GUI {action} on {w}"),
                None => format!("GUI {action}"),
            },
        })),
        WorkerContextRequest::ClipboardGet => Some(serde_json::json!({
            "kind": "pc",
            "label": "Read Windows clipboard",
        })),
        WorkerContextRequest::ClipboardSet { .. } => Some(serde_json::json!({
            "kind": "pc",
            "label": "Copied text to Windows clipboard",
        })),
        WorkerContextRequest::SyntaxCheck { path } => Some(serde_json::json!({
            "kind": "verify",
            "label": format!("Syntax-checked {path}"),
            "file": path,
            "line": 1,
        })),
        WorkerContextRequest::AuditFile { path, query, .. } => {
            let label = if let Some(q) = query {
                let short: String = q.chars().take(28).collect();
                format!("Audited {path} (\"{short}\")")
            } else {
                format!("Audited {path}")
            };
            Some(serde_json::json!({
                "kind": "verify",
                "label": label,
                "file": path,
                "line": 1,
            }))
        }
        WorkerContextRequest::RunScript { lang, code, .. } => {
            let (label, preview) = summarize_script_purpose(lang, code);
            Some(serde_json::json!({
                "kind": "cmd",
                "label": label,
                "detail": preview,
            }))
        }
        WorkerContextRequest::SystemInfo => Some(serde_json::json!({
            "kind": "pc",
            "label": "Checked client system & toolchains",
        })),
        WorkerContextRequest::ProcessList { filter } => Some(serde_json::json!({
            "kind": "pc",
            "label": match filter {
                Some(f) => format!("Listed processes ({f})"),
                None => "Listed active processes".to_string(),
            },
        })),
        WorkerContextRequest::ReadPlaybooks { .. } => Some(serde_json::json!({
            "kind": "memory",
            "label": "Read engineering playbooks",
        })),
        WorkerContextRequest::SavePlaybook { title, .. } => Some(serde_json::json!({
            "kind": "memory",
            "label": format!("Saved playbook \"{title}\""),
        })),
        WorkerContextRequest::ToolHelp { group } => Some(serde_json::json!({
            "kind": "read",
            "label": format!("Loaded tool schema ({group})"),
        })),
        WorkerContextRequest::ReadSkill { name, .. } => Some(serde_json::json!({
            "kind": "read",
            "label": format!("Loaded skill {name}"),
        })),
        WorkerContextRequest::RunTests { filter, .. } => Some(serde_json::json!({
            "kind": "verify",
            "label": match filter {
                Some(f) => format!("Ran test suite ({f})"),
                None => "Ran test suite".to_string(),
            },
        })),
        WorkerContextRequest::LintFormat { path, fix } => Some(serde_json::json!({
            "kind": "verify",
            "label": format!(
                "{}{}",
                if *fix { "Auto-fixed lint/format" } else { "Checked lint/format" },
                path.as_deref().map(|p| format!(" ({p})")).unwrap_or_default()
            ),
        })),
        WorkerContextRequest::PatchPreview { path, .. } => Some(serde_json::json!({
            "kind": "read",
            "label": format!("Dry-run patch preview ({path})"),
        })),
        WorkerContextRequest::OpenEditors => Some(serde_json::json!({
            "kind": "read",
            "label": "Read open IDE editors",
        })),
        WorkerContextRequest::SymbolSearch { query, .. } => Some(serde_json::json!({
            "kind": "search",
            "label": format!("Searched symbols \"{query}\""),
        })),
        WorkerContextRequest::GitBranches => Some(serde_json::json!({
            "kind": "git",
            "label": "Inspected git branches",
        })),
        WorkerContextRequest::GitSearchCommits { query, .. } => Some(serde_json::json!({
            "kind": "git",
            "label": format!("Searched git commits \"{query}\""),
        })),
        WorkerContextRequest::GitCheckoutPaths { paths } => Some(serde_json::json!({
            "kind": "git",
            "label": format!("Restored {} git path(s)", paths.len()),
        })),
        WorkerContextRequest::BgStatus { id } => Some(serde_json::json!({
            "kind": "cmd",
            "label": format!("Checked bg status ({})", id.as_deref().unwrap_or("all")),
        })),
        WorkerContextRequest::BgWait { id, port, .. } => Some(serde_json::json!({
            "kind": "cmd",
            "label": match port {
                Some(p) => format!("Waited for bg '{id}' on :{p}"),
                None => format!("Waited for bg '{id}' log"),
            },
        })),
        WorkerContextRequest::GuiWaitFor { window, .. } => Some(serde_json::json!({
            "kind": "pc",
            "label": format!("Waited for window '{window}'"),
        })),
        WorkerContextRequest::UiTree { window, .. } => Some(serde_json::json!({
            "kind": "pc",
            "label": format!("Inspected UI tree ({})", window.as_deref().unwrap_or("foreground")),
        })),
        WorkerContextRequest::McpHealth { server } => Some(serde_json::json!({
            "kind": "mcp",
            "label": format!("Checked MCP health ({})", server.as_deref().unwrap_or("all")),
        })),
        WorkerContextRequest::McpReconnect { server } => Some(serde_json::json!({
            "kind": "mcp",
            "label": format!("Reconnected MCP ({})", server.as_deref().unwrap_or("all")),
        })),
        WorkerContextRequest::DebugStart { adapter, program, .. } => Some(serde_json::json!({
            "kind": "cmd",
            "label": format!("Started {adapter} debugger ({program})"),
        })),
        WorkerContextRequest::DebugBreakpoint { path, lines, .. } => Some(serde_json::json!({
            "kind": "cmd",
            "label": format!("Set breakpoint {path}:{}", lines.iter().map(|n| n.to_string()).collect::<Vec<_>>().join(",")),
            "file": path,
            "line": lines.first().copied().unwrap_or(1),
        })),
        WorkerContextRequest::DebugStep { action, .. } => Some(serde_json::json!({
            "kind": "cmd",
            "label": format!("Debugger step ({action})"),
        })),
        WorkerContextRequest::DebugInspect { scope, .. } => Some(serde_json::json!({
            "kind": "cmd",
            "label": format!("Inspected debugger ({scope})"),
        })),
        WorkerContextRequest::DebugEval { expr, .. } => {
            let short: String = expr.chars().take(40).collect();
            Some(serde_json::json!({
                "kind": "cmd",
                "label": format!("Evaluated `{short}`"),
            }))
        }
        WorkerContextRequest::DebugStop { session_id } => Some(serde_json::json!({
            "kind": "cmd",
            "label": format!("Stopped debugger ({session_id})"),
        })),
        _ => None,
    }
}

/// Synthesizes a concise, natural-language 1-line narration describing what a tool turn is doing
/// (displayed as the live Turn Phase header in VS Code so intermediate steps read clearly!).
pub fn summarize_turn_narration(
    reqs: &[WorkerContextRequest],
    ws_root: &Path,
    reply_language: &str,
) -> String {
    let is_vi = reply_language.to_ascii_lowercase().contains("vietnamese");
    let mut files: Vec<String> = Vec::new();
    let mut script_count = 0usize;
    let mut cmd_count = 0usize;
    let mut search_count = 0usize;
    let mut verify_count = 0usize;
    let mut mcp_count = 0usize;
    let mut web_count = 0usize;
    let mut skill_count = 0usize;

    for r in reqs {
        match r {
            WorkerContextRequest::ReadSkill { .. } => skill_count += 1,
            WorkerContextRequest::ReadFile { path, .. }
            | WorkerContextRequest::FileOutline { path }
            | WorkerContextRequest::FileInfo { path }
            | WorkerContextRequest::QueryData { path, .. } => {
                let d = shorten_display_path(path, Some(ws_root));
                let short = d.rsplit('/').next().unwrap_or(&d).to_string();
                if !files.contains(&short) {
                    files.push(short);
                }
            }
            WorkerContextRequest::RunScript { .. } => script_count += 1,
            WorkerContextRequest::RunCmd { .. } | WorkerContextRequest::BgStart { .. } => cmd_count += 1,
            WorkerContextRequest::GrepSearch { .. }
            | WorkerContextRequest::FindFiles { .. }
            | WorkerContextRequest::ListDir { .. }
            | WorkerContextRequest::SymbolSearch { .. } => search_count += 1,
            WorkerContextRequest::RunTests { .. }
            | WorkerContextRequest::SyntaxCheck { .. }
            | WorkerContextRequest::AuditFile { .. }
            | WorkerContextRequest::GetDiagnostics
            | WorkerContextRequest::LintFormat { .. } => verify_count += 1,
            WorkerContextRequest::McpList { .. }
            | WorkerContextRequest::McpCall { .. }
            | WorkerContextRequest::McpHealth { .. } => mcp_count += 1,
            WorkerContextRequest::WebSearch { .. }
            | WorkerContextRequest::WebFetch { .. }
            | WorkerContextRequest::HttpRequest { .. } => web_count += 1,
            _ => {}
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if !files.is_empty() {
        let shown = if files.len() <= 2 {
            files.join(", ")
        } else {
            format!("{}, {} +{}", files[0], files[1], files.len() - 2)
        };
        parts.push(if is_vi {
            format!("Đọc {shown}")
        } else {
            format!("Inspecting {shown}")
        });
    }
    if search_count > 0 {
        parts.push(if is_vi {
            format!("tìm kiếm ({search_count})")
        } else {
            format!("searching workspace ({search_count})")
        });
    }
    if script_count + cmd_count > 0 {
        let total = script_count + cmd_count;
        parts.push(if is_vi {
            format!("chạy {total} lệnh/script kiểm tra")
        } else {
            format!("running {total} script(s)/command(s)")
        });
    }
    if verify_count > 0 {
        parts.push(if is_vi {
            format!("kiểm thử ({verify_count})")
        } else {
            format!("verifying ({verify_count})")
        });
    }
    if mcp_count > 0 {
        parts.push(if is_vi {
            "kiểm tra MCP".to_string()
        } else {
            "checking MCP tools".to_string()
        });
    }
    if web_count > 0 {
        parts.push(if is_vi {
            "tra cứu web".to_string()
        } else {
            "searching web".to_string()
        });
    }
    if skill_count > 0 {
        parts.push(if is_vi {
            format!("nạp {skill_count} skill")
        } else {
            format!("loading {skill_count} skill(s)")
        });
    }
    if parts.is_empty() {
        return if is_vi {
            format!("Thực thi {} công cụ cục bộ", reqs.len())
        } else {
            format!("Running {} local tool(s)", reqs.len())
        };
    }
    let joined = parts.join(" & ");
    let mut chars = joined.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
        None => joined,
    }
}

/// v3.9.0 Pre-Finish Quality & Security Self-Audit Engine:
/// Deterministically audits newly written/modified deliverables for real-world security bugs,
/// shallow stubs, missing unit-test coverage, and rubber-stamped skill inventories BEFORE
/// finishing a build task (zero tokens when clean; strictly skipped on read-only / CODE FREEZE tasks!).
pub fn audit_applied_files_quality(
    ws_root: &Path,
    applied_badges: &[String],
    original_request: &str,
    tool_checkpoints: &[String],
) -> Vec<String> {
    let mut findings: Vec<String> = Vec::new();
    let req_low = original_request.to_ascii_lowercase();
    let mut server_files: Vec<String> = Vec::new();
    let mut has_any_test_file = false;
    let mut test_fn_count = 0usize;
    let mut saw_security_finding = false;

    let clean_paths: Vec<String> = applied_badges
        .iter()
        .map(|b| {
            b.trim_start_matches(|c: char| matches!(c, '+' | '~' | 'P' | 'R' | '-' | ' '))
                .trim()
                .replace('\\', "/")
        })
        .filter(|p| !p.is_empty())
        .collect();

    for rel in &clean_paths {
        let abs = if Path::new(rel).is_absolute() {
            PathBuf::from(rel)
        } else {
            ws_root.join(rel)
        };
        let Ok(src) = std::fs::read_to_string(&abs) else {
            continue;
        };
        let rel_low = rel.to_ascii_lowercase();
        let is_test = rel_low.contains("test_")
            || rel_low.contains("_test.")
            || rel_low.contains(".test.")
            || rel_low.contains(".spec.");
        if is_test {
            has_any_test_file = true;
            for line in src.lines() {
                let tl = line.trim();
                if tl.starts_with("def test_")
                    || tl.starts_with("async def test_")
                    || tl.starts_with("test(")
                    || tl.starts_with("it(")
                    || tl.starts_with("#[test]")
                    || tl.starts_with("#[tokio::test]")
                {
                    test_fn_count += 1;
                }
            }
            continue;
        }

        // 1. Local HTTP server / file-reading API security checks (Python & JS/TS)
        let is_http_server = (rel_low.ends_with(".py")
            && (src.contains("BaseHTTPRequestHandler")
                || src.contains("HTTPServer")
                || src.contains("FastAPI")
                || src.contains("Flask(")))
            || ((rel_low.ends_with(".js") || rel_low.ends_with(".mjs") || rel_low.ends_with(".ts"))
                && (src.contains("createServer(") || src.contains("express(")));
        if is_http_server {
            server_files.push(rel.clone());
            let reads_user_path = src.contains("parse_qs")
                || src.contains("req.query")
                || src.contains("searchParams.get");
            let has_path_containment = src.contains("is_relative_to(")
                || src.contains("commonpath(")
                || src.contains("relative_to(")
                || src.contains(".startswith(str(")
                || src.contains("startsWith(BASE")
                || src.contains("startsWith(ROOT")
                || src.contains("ALLOWED_ROOT");
            if reads_user_path && !has_path_containment {
                saw_security_finding = true;
                findings.push(format!(
                    "- **CRITICAL Security (Path Traversal) in `{rel}`:** Endpoint reads query-param file paths without enforcing root containment (`resolved.is_relative_to(BASE_DIR)` / `os.path.commonpath`). Block absolute paths and `..` escapes with HTTP 403/400."
                ));
            }
            let reads_whole_file = src.contains(".read_bytes()")
                || src.contains("readFileSync(")
                || src.contains(".read()");
            let has_size_cap = src.contains("st_size")
                || src.contains("MAX_FILE_SIZE")
                || src.contains("MAX_BYTES")
                || src.contains("MAX_UPLOAD")
                || src.contains("MAX_PAYLOAD")
                || src.contains("Content-Length");
            if reads_user_path && reads_whole_file && !has_size_cap {
                saw_security_finding = true;
                findings.push(format!(
                    "- **HIGH Security (Unbounded RAM Read) in `{rel}`:** Reads target file into memory without checking `stat().st_size` against an explicit max byte cap (e.g. `16 * 1024 * 1024` -> HTTP 413)."
                ));
            }
            if src.contains("(\"0.0.0.0\"") || src.contains("'0.0.0.0'") {
                saw_security_finding = true;
                findings.push(format!(
                    "- **HIGH Security in `{rel}`:** Server binds `0.0.0.0`; bind strictly to `127.0.0.1` for local-only tools."
                ));
            }
        }

        // 2. Shallow i18n check when user explicitly requested EN/VI / bilingual UI
        let asks_bilingual = req_low.contains("en/vi")
            || req_low.contains("en / vi")
            || req_low.contains("đa ngôn ngữ")
            || req_low.contains("da ngon ngu")
            || req_low.contains("i18n")
            || req_low.contains("bilingual");
        if asks_bilingual && (rel_low.ends_with(".html") || rel_low.ends_with(".js")) {
            if let Some(pos) = src.find("I18N") {
                let slice: String = src[pos..].chars().take(1600).collect();
                if let Some(en_pos) = slice.find("en:") {
                    let en_tail = &slice[en_pos..];
                    if let Some(open_b) = en_tail.find('{') {
                        if let Some(close_b) = en_tail[open_b..].find('}') {
                            let body = &en_tail[open_b + 1..open_b + close_b];
                            let key_count = body.matches(':').count();
                            if key_count > 0 && key_count <= 5 {
                                findings.push(format!(
                                    "- **Shallow i18n in `{rel}`:** `I18N.en` currently defines only {key_count} key(s); expand translations to cover tabs, headings, table headers, badges, and buttons consistently across both EN and VI."
                                ));
                            }
                        }
                    }
                }
            }
        }

        // 3. Rubber-stamped skill inventory check on OVERVIEW.md / docs
        if rel_low.ends_with("overview.md") && src.contains("| APPLIED |") && saw_security_finding {
            findings.push(format!(
                "- **Honest Skill Inventory in `{rel}`:** Replace generic `APPLIED` labels with evidence-backed `EXECUTED` / `PARTIAL` / `SKIPPED` statuses, include actual test logs + Current Limitations, and do not mark `security-auditor` or unavailable MCP skills as fully executed until verified."
            ));
        }
    }

    // 4. Unit test depth check when building a new server/app
    if !server_files.is_empty() {
        if has_any_test_file && test_fn_count < 3 {
            findings.push(format!(
                "- **Insufficient Unit Tests:** Only {test_fn_count} test case(s) found; add at least 3 meaningful unit tests (covering core logic, security/path-traversal rejection, and edge cases) and run them."
            ));
        }
        let ran_verify_cmd = tool_checkpoints.iter().any(|c| {
            let cl = c.to_ascii_lowercase();
            cl.contains("unittest")
                || cl.contains("pytest")
                || cl.contains("cargo test")
                || cl.contains("npm test")
                || cl.contains("/api/health")
        });
        if !ran_verify_cmd && !has_any_test_file {
            findings.push(
                "- **Unverified Deliverable:** Run a real cold-start/smoke test and unit tests before finalizing so claims are backed by real command output.".to_string(),
            );
        }
    }

    findings
}

// =========================================================================
// v1.2.0 ANTIGRAVITY CLIENT TOOLS, BUILT-IN VERIFIER & PLAYBOOK ENGINE
// =========================================================================

fn looks_like_lua_source(rel: &str, src: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    if lower.ends_with(".lua") || lower.ends_with(".luau") {
        return true;
    }
    if lower.ends_with(".txt") {
        let sample: String = src.chars().take(6000).collect();
        let hits = [
            "local function ",
            "Instance.new(",
            "game:GetService(",
            "Color3.fromRGB(",
            "UDim2.new(",
            "end\n",
        ]
        .iter()
        .filter(|pat| sample.contains(**pat))
        .count();
        return hits >= 2;
    }
    false
}

/// Strips Lua/Luau long comments (`--[=*[...]=*]`), single-line comments (`--...`),
/// long strings (`[=*[...]=*]`), and quoted strings while preserving newline counts.
fn strip_lua_comments_and_strings(src: &str) -> String {
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0usize;
    while i < n {
        // Comment
        if bytes[i] == b'-' && i + 1 < n && bytes[i + 1] == b'-' {
            if i + 2 < n && bytes[i + 2] == b'[' {
                let mut eq = 0usize;
                let mut j = i + 3;
                while j < n && bytes[j] == b'=' {
                    eq += 1;
                    j += 1;
                }
                if j < n && bytes[j] == b'[' {
                    let close = format!("]{}]", "=".repeat(eq));
                    if let Some(pos) = src[j + 1..].find(&close) {
                        let end_i = j + 1 + pos + close.len();
                        for &b in &bytes[i..end_i] {
                            out.push(if b == b'\n' { '\n' } else { ' ' });
                        }
                        i = end_i;
                        continue;
                    } else {
                        break;
                    }
                }
            }
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Long string [=*[ ... ]=*]
        if bytes[i] == b'[' {
            let mut eq = 0usize;
            let mut j = i + 1;
            while j < n && bytes[j] == b'=' {
                eq += 1;
                j += 1;
            }
            if j < n && bytes[j] == b'[' {
                let close = format!("]{}]", "=".repeat(eq));
                if let Some(pos) = src[j + 1..].find(&close) {
                    let end_i = j + 1 + pos + close.len();
                    out.push_str(" \"\" ");
                    for &b in &bytes[i..end_i] {
                        if b == b'\n' {
                            out.push('\n');
                        }
                    }
                    i = end_i;
                    continue;
                }
            }
        }
        // Quoted string
        if bytes[i] == b'"' || bytes[i] == b'\'' || bytes[i] == b'`' {
            let q = bytes[i];
            out.push(' ');
            i += 1;
            while i < n && bytes[i] != q {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(n);
                } else {
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    }
                    i += 1;
                }
            }
            if i < n {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        // Preserve ASCII or UTF-8 char
        if bytes[i] < 128 {
            out.push(bytes[i] as char);
            i += 1;
        } else {
            let ch = src[i..].chars().next().unwrap_or(' ');
            out.push(' ');
            i += ch.len_utf8();
        }
    }
    out
}

fn count_html_core_tag_issues(src: &str) -> Vec<String> {
    const CORE_TAGS: [&str; 5] = ["html", "head", "body", "script", "style"];
    let mut opens = [0usize; 5];
    let mut closes = [0usize; 5];
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut i = 0usize;

    while i < n {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if bytes[i..].starts_with(b"<!--") {
            if let Some(end_rel) = src[i + 4..].find("-->") {
                i = i + 4 + end_rel + 3;
            } else {
                break;
            }
            continue;
        }
        let is_close = i + 1 < n && bytes[i + 1] == b'/';
        let name_start = if is_close { i + 2 } else { i + 1 };
        if name_start >= n {
            break;
        }
        if !is_close && (bytes[name_start] == b'!' || bytes[name_start] == b'?') {
            if let Some(gt_rel) = bytes[name_start..].iter().position(|&b| b == b'>') {
                i = name_start + gt_rel + 1;
            } else {
                i += 1;
            }
            continue;
        }
        let mut name_end = name_start;
        while name_end < n
            && (bytes[name_end].is_ascii_alphanumeric() || bytes[name_end] == b'-' || bytes[name_end] == b'_')
        {
            name_end += 1;
        }
        if name_end == name_start {
            i += 1;
            continue;
        }
        let boundary_ok = if name_end >= n {
            true
        } else {
            let next_b = bytes[name_end];
            next_b.is_ascii_whitespace() || next_b == b'>' || (!is_close && next_b == b'/')
        };
        if !boundary_ok {
            i = name_end;
            continue;
        }

        // Scan to the end of the tag respecting single/double quoted attribute values.
        let mut j = name_end;
        let mut quote: Option<u8> = None;
        let mut gt_pos: Option<usize> = None;
        while j < n {
            let b = bytes[j];
            if let Some(q) = quote {
                if b == q {
                    quote = None;
                }
            } else if b == b'"' || b == b'\'' {
                quote = Some(b);
            } else if b == b'>' {
                gt_pos = Some(j);
                break;
            }
            j += 1;
        }
        let Some(gt) = gt_pos else {
            i = name_end;
            continue;
        };
        let mut self_closing = false;
        if !is_close && gt > name_end {
            let mut k = gt - 1;
            while k >= name_end && bytes[k].is_ascii_whitespace() {
                if k == 0 {
                    break;
                }
                k -= 1;
            }
            if bytes[k] == b'/' {
                self_closing = true;
            }
        }

        let tag_lower = src[name_start..name_end].to_ascii_lowercase();
        if let Some(idx) = CORE_TAGS.iter().position(|&t| t == tag_lower.as_str()) {
            if is_close {
                closes[idx] += 1;
            } else if !self_closing {
                opens[idx] += 1;
                // Skip raw text inside <script> / <style> until its matching close tag so
                // JS comparisons (e.g. `a < head`) or inline template strings don't skew counts.
                if idx == 3 || idx == 4 {
                    let close_needle = if idx == 3 { "</script" } else { "</style" };
                    let mut search_from = gt + 1;
                    while search_from < n {
                        let rest_low = src[search_from..].to_ascii_lowercase();
                        let Some(rel) = rest_low.find(close_needle) else {
                            search_from = n;
                            break;
                        };
                        let after = search_from + rel + close_needle.len();
                        let mut k = after;
                        while k < n && bytes[k].is_ascii_whitespace() {
                            k += 1;
                        }
                        if k < n && bytes[k] == b'>' {
                            closes[idx] += 1;
                            search_from = k + 1;
                            break;
                        }
                        search_from = after.min(n);
                    }
                    i = search_from;
                    continue;
                }
            }
        }
        i = gt + 1;
    }

    let mut issues = Vec::new();
    for (idx, tag) in CORE_TAGS.iter().enumerate() {
        if opens[idx] != closes[idx] {
            issues.push(format!("<{tag}> open={} != close={}", opens[idx], closes[idx]));
        }
    }
    issues
}

#[derive(Debug, Clone)]
pub struct BuiltinSyntaxReport {
    pub path: String,
    pub language: String,
    pub passed: bool,
    pub detail: String,
}

/// Zero-dependency sub-2ms syntax/balance verifier for Lua/Luau, JSON, HTML, CSS, and bracketed languages.
pub fn verify_file_syntax_builtin(workspace_root: &Path, rel_path: &str) -> Option<BuiltinSyntaxReport> {
    let norm = rel_path.trim().replace('\\', "/");
    let abs = workspace_root.join(&norm);
    if !abs.is_file() {
        return None;
    }
    let meta = std::fs::metadata(&abs).ok()?;
    if meta.len() > 2 * 1024 * 1024 {
        return None;
    }
    let src = std::fs::read_to_string(&abs).ok()?;
    let lower = norm.to_ascii_lowercase();

    // 1. JSON strict parse check
    if lower.ends_with(".json") {
        return Some(match serde_json::from_str::<serde_json::Value>(&src) {
            Ok(_) => BuiltinSyntaxReport {
                path: norm,
                language: "json".to_string(),
                passed: true,
                detail: "Valid JSON".to_string(),
            },
            Err(e) => BuiltinSyntaxReport {
                path: norm,
                language: "json".to_string(),
                passed: false,
                detail: format!("JSON syntax error at line {}, col {}: {e}", e.line(), e.column()),
            },
        });
    }

    // 2. Lua / Luau (including Roblox scripts saved in .txt)
    if looks_like_lua_source(&norm, &src) {
        let clean = strip_lua_comments_and_strings(&src);
        let mut parens: i32 = 0;
        let mut braces: i32 = 0;
        let mut brackets: i32 = 0;
        let mut issues: Vec<String> = Vec::new();
        for (line_idx, line) in clean.lines().enumerate() {
            for ch in line.chars() {
                match ch {
                    '(' => parens += 1,
                    ')' => {
                        parens -= 1;
                        if parens < 0 && issues.len() < 4 {
                            issues.push(format!("L{}: unexpected ')'", line_idx + 1));
                        }
                    }
                    '{' => braces += 1,
                    '}' => {
                        braces -= 1;
                        if braces < 0 && issues.len() < 4 {
                            issues.push(format!("L{}: unexpected '}}'", line_idx + 1));
                        }
                    }
                    '[' => brackets += 1,
                    ']' => {
                        brackets -= 1;
                        if brackets < 0 && issues.len() < 4 {
                            issues.push(format!("L{}: unexpected ']'", line_idx + 1));
                        }
                    }
                    _ => {}
                }
            }
        }
        // Statement block balance (supporting Luau inline ternary `= if a then b else c` without `end`)
        let mut depth: i32 = 0;
        let mut open_stack: Vec<(usize, &'static str)> = Vec::new();
        for (line_idx, line) in clean.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let toks: Vec<&str> = line
                .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .filter(|t| !t.is_empty())
                .collect();
            let has_end = toks.contains(&"end");
            let has_else = toks.contains(&"else");
            let has_then = toks.contains(&"then");
            let looks_inline_ternary = has_then
                && has_else
                && !has_end
                && (line.contains("= if ")
                    || line.contains("(if ")
                    || line.contains(", if ")
                    || line.contains("return if ")
                    || line.contains("and if ")
                    || line.contains("or if ")
                    || line.contains(".. if "));
            for (k, &tok) in toks.iter().enumerate() {
                match tok {
                    "function" => {
                        depth += 1;
                        open_stack.push((line_idx + 1, "function"));
                    }
                    "do" => {
                        depth += 1;
                        open_stack.push((line_idx + 1, "do"));
                    }
                    "repeat" => {
                        depth += 1;
                        open_stack.push((line_idx + 1, "repeat"));
                    }
                    "then" if !looks_inline_ternary => {
                        let prev_kw = toks[..k]
                            .iter()
                            .rev()
                            .find(|&&x| x == "if" || x == "elseif")
                            .copied();
                        if prev_kw != Some("elseif") {
                            depth += 1;
                            open_stack.push((line_idx + 1, "if..then"));
                        }
                    }
                    "end" | "until" => {
                        depth -= 1;
                        let _ = open_stack.pop();
                        if depth < 0 && issues.len() < 5 {
                            issues.push(format!("L{}: unexpected extra `{tok}` (block depth < 0)", line_idx + 1));
                        }
                    }
                    _ => {}
                }
            }
        }
        if parens != 0 {
            issues.push(format!("Unbalanced parentheses `()` delta={parens}"));
        }
        if braces != 0 {
            issues.push(format!("Unbalanced braces `{{}}` delta={braces}"));
        }
        if brackets != 0 {
            issues.push(format!("Unbalanced brackets `[]` delta={brackets}"));
        }
        if depth > 0 {
            let unclosed: Vec<String> = open_stack
                .iter()
                .rev()
                .take(4)
                .map(|(ln, kw)| format!("L{ln} (`{kw}`)"))
                .collect();
            issues.push(format!(
                "Missing {depth} closing `end`/`until` (likely unclosed: {})",
                unclosed.join(", ")
            ));
        }
        let passed = issues.is_empty();
        let detail = if passed {
            format!(
                "Luau/Lua syntax & block balance OK ({} lines, depth=0, ()/{{}}/[] = 0)",
                src.lines().count()
            )
        } else {
            issues.join("; ")
        };
        return Some(BuiltinSyntaxReport {
            path: norm,
            language: "luau".to_string(),
            passed,
            detail,
        });
    }

    // 3. CSS brace balance check
    if lower.ends_with(".css") {
        let mut depth = 0i32;
        let mut in_comment = false;
        let bytes = src.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            if !in_comment && i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                in_comment = true;
                i += 2;
                continue;
            }
            if in_comment && i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                in_comment = false;
                i += 2;
                continue;
            }
            if !in_comment {
                if bytes[i] == b'{' {
                    depth += 1;
                } else if bytes[i] == b'}' {
                    depth -= 1;
                }
            }
            i += 1;
        }
        let passed = depth == 0 && !in_comment;
        return Some(BuiltinSyntaxReport {
            path: norm,
            language: "css".to_string(),
            passed,
            detail: if passed {
                "CSS brace & comment balance OK".to_string()
            } else {
                format!("CSS syntax imbalance (brace_delta={depth}, unclosed_comment={in_comment})")
            },
        });
    }

    // 4. HTML basic structural tag balance check (boundary-aware; ignores <header>, comments, <script>, <style> internals)
    if lower.ends_with(".html") || lower.ends_with(".htm") {
        let issues = count_html_core_tag_issues(&src);
        let passed = issues.is_empty();
        return Some(BuiltinSyntaxReport {
            path: norm,
            language: "html".to_string(),
            passed,
            detail: if passed {
                "HTML core tags balanced OK".to_string()
            } else {
                issues.join("; ")
            },
        });
    }

    // 5. v4.1.0 JavaScript (.js/.mjs/.cjs): instant KaTeX `\vert` scan + fast `node --check`
    if lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs") {
        let mut issues: Vec<String> = Vec::new();
        let latex_lines: Vec<usize> = src
            .lines()
            .enumerate()
            .filter_map(|(i, line)| {
                if line.contains("\\vert{}")
                    || line.contains("\\mid{}")
                    || (line.contains("\\vert") && !line.contains("\"\\\\vert\"") && !line.contains("'\\\\vert'"))
                {
                    Some(i + 1)
                } else {
                    None
                }
            })
            .take(5)
            .collect();
        if !latex_lines.is_empty() {
            issues.push(format!(
                "Possible KaTeX corruption (`\\vert`/`\\mid`) on line(s) {:?}",
                latex_lines
            ));
        }
        let mut node_cmd = std::process::Command::new("node");
        node_cmd.arg("--check").arg(&abs);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            node_cmd.creation_flags(0x0800_0000);
        }
        if let Ok(out) = node_cmd.output() {
            if !out.status.success() {
                let err_txt = String::from_utf8_lossy(&out.stderr);
                let excerpt: String = err_txt
                    .lines()
                    .take(6)
                    .collect::<Vec<_>>()
                    .join(" | ")
                    .chars()
                    .take(420)
                    .collect();
                issues.push(format!("node --check failed: {}", excerpt.trim()));
            }
        }
        let passed = issues.is_empty();
        return Some(BuiltinSyntaxReport {
            path: norm,
            language: "javascript".to_string(),
            passed,
            detail: if passed {
                format!("JavaScript syntax OK ({} lines, 0 KaTeX artifacts)", src.lines().count())
            } else {
                issues.join("; ")
            },
        });
    }

    // 6. v4.1.0 Python (.py): instant KaTeX `\vert{}` scan + fast `python -B -m py_compile`
    if lower.ends_with(".py") {
        let mut issues: Vec<String> = Vec::new();
        let latex_lines: Vec<usize> = src
            .lines()
            .enumerate()
            .filter_map(|(i, line)| {
                if line.contains("\\vert{}") || line.contains("\\mid{}") {
                    Some(i + 1)
                } else {
                    None
                }
            })
            .take(5)
            .collect();
        if !latex_lines.is_empty() {
            issues.push(format!(
                "Possible KaTeX corruption (`\\vert{{}}`/`\\mid{{}}`) on line(s) {:?}",
                latex_lines
            ));
        }
        let mut py_cmd = std::process::Command::new("python");
        py_cmd.args(["-B", "-m", "py_compile"]).arg(&abs);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            py_cmd.creation_flags(0x0800_0000);
        }
        if let Ok(out) = py_cmd.output() {
            if !out.status.success() {
                let err_txt = String::from_utf8_lossy(&out.stderr);
                let excerpt: String = err_txt
                    .lines()
                    .take(6)
                    .collect::<Vec<_>>()
                    .join(" | ")
                    .chars()
                    .take(420)
                    .collect();
                issues.push(format!("py_compile failed: {}", excerpt.trim()));
            }
        }
        let passed = issues.is_empty();
        return Some(BuiltinSyntaxReport {
            path: norm,
            language: "python".to_string(),
            passed,
            detail: if passed {
                format!("Python syntax OK ({} lines)", src.lines().count())
            } else {
                issues.join("; ")
            },
        });
    }

    None
}

/// Runs built-in zero-dependency syntax checks across all touched files (Luau, JSON, CSS, HTML).
/// Returns `Some((label, error_details))` if any touched file fails syntax verification!
pub fn run_builtin_syntax_verify(
    workspace_root: &Path,
    touched_badges: &[String],
) -> Option<(String, String)> {
    let mut failures = Vec::new();
    for badge in touched_badges {
        let rel = badge
            .trim_start_matches(|c: char| matches!(c, '+' | '~' | 'P' | 'R' | '-' | ' '))
            .trim()
            .replace('\\', "/");
        if rel.is_empty() {
            continue;
        }
        if let Some(rep) = verify_file_syntax_builtin(workspace_root, &rel) {
            if !rep.passed {
                failures.push(format!("{} [{}]: {}", rep.path, rep.language, rep.detail));
            }
        }
    }
    if failures.is_empty() {
        None
    } else {
        Some((
            format!("Built-in syntax check ({} error(s))", failures.len()),
            failures.join("\n"),
        ))
    }
}

fn run_syntax_check_tool(workspace_root: &Path, path: &str) -> String {
    match verify_file_syntax_builtin(workspace_root, path) {
        Some(rep) => format!(
            "--- SYNTAX_CHECK '{0}' [{1}] => {2} ---\n{3}\n",
            rep.path,
            rep.language,
            if rep.passed { "PASS" } else { "FAIL" },
            rep.detail
        ),
        None => format!(
            "--- SYNTAX_CHECK '{path}' => SKIPPED (unsupported extension or file > 2 MB / not found; use <run_cmd> for external compiler) ---\n"
        ),
    }
}

fn run_audit_file_tool(
    workspace_root: &Path,
    path: &str,
    query: Option<&str>,
    expect_zero: bool,
) -> String {
    let norm = path.trim().replace('\\', "/");
    let abs = workspace_root.join(&norm);
    let Ok(src) = std::fs::read_to_string(&abs) else {
        return format!("--- AUDIT_FILE '{norm}' ERROR: file not found ---\n");
    };
    let line_count = src.lines().count();
    let bytes = src.len();
    let mut out = format!("--- AUDIT_FILE '{norm}' ({bytes} bytes, {line_count} lines) ---\n");
    if let Some(rep) = verify_file_syntax_builtin(workspace_root, &norm) {
        out.push_str(&format!(
            "Syntax [{}]: {} — {}\n",
            rep.language,
            if rep.passed { "PASS" } else { "FAIL" },
            rep.detail
        ));
    }
    if let Some(q) = query {
        let terms: Vec<&str> = q
            .split('|')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        let mut hits: Vec<String> = Vec::new();
        let mut total_hits = 0usize;
        for (idx, line) in src.lines().enumerate() {
            let low = line.to_ascii_lowercase();
            if terms.iter().any(|t| low.contains(&t.to_ascii_lowercase())) {
                total_hits += 1;
                if hits.len() < 15 {
                    let preview: String = line.trim().chars().take(110).collect();
                    hits.push(format!("  L{}: {preview}", idx + 1));
                }
            }
        }
        let verdict = if expect_zero {
            if total_hits == 0 {
                "PASS (0 remaining)"
            } else {
                "NEEDS_CLEANUP (still found!)"
            }
        } else {
            "INFO"
        };
        out.push_str(&format!("Pattern `{q}` matches: {total_hits} [{verdict}]\n"));
        for h in hits {
            out.push_str(&h);
            out.push('\n');
        }
        if total_hits > 15 {
            out.push_str(&format!("  ... (+{} more matches)\n", total_hits - 15));
        }
    }
    out
}

async fn run_scratch_script_tool(
    workspace_root: &Path,
    lang: &str,
    code: &str,
    timeout_sec: u64,
) -> String {
    let clean_ws = strip_win_verbatim_path(workspace_root);
    let scratch_dir = clean_ws.join("agent-workspace").join("scratch");
    if let Err(e) = std::fs::create_dir_all(&scratch_dir) {
        return format!("--- RUN_SCRIPT ERROR: cannot create scratch dir: {e} ---\n");
    }
    let l = lang.trim().to_ascii_lowercase();
    let (ext, prog, extra_args): (&str, &str, Vec<&str>) = match l.as_str() {
        "node" | "js" | "javascript" | "cjs" => ("cjs", "node", vec![]),
        "py" | "python" | "python3" => ("py", "python", vec![]),
        "ps1" | "powershell" | "pwsh" => (
            "ps1",
            "powershell",
            vec!["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"],
        ),
        other => {
            return format!(
                "--- RUN_SCRIPT ERROR: unsupported lang '{other}' (use node|python|powershell) ---\n"
            );
        }
    };
    static SCRIPT_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let ts = chrono::Utc::now().timestamp_millis();
    let seq = SCRIPT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let script_path = scratch_dir.join(format!("orbit_script_{ts}_{seq}.{ext}"));
    if let Err(e) = std::fs::write(&script_path, code) {
        return format!("--- RUN_SCRIPT ERROR: failed to write script: {e} ---\n");
    }

    let mut cmd = tokio::process::Command::new(prog);
    cmd.current_dir(&clean_ws);
    cmd.env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
    for a in extra_args {
        cmd.arg(a);
    }
    cmd.arg(&script_path);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let run_res = tokio::time::timeout(
        std::time::Duration::from_secs(timeout_sec),
        cmd.output(),
    )
    .await;

    // Auto-clean ephemeral script after execution so scratch stays tidy
    let _ = std::fs::remove_file(&script_path);

    match run_res {
        Ok(Ok(output)) => {
            let exit = output.status.code().unwrap_or(-1);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            let mut res = format!("--- RUN_SCRIPT ({l}) exit={exit} ---\n");
            if !stdout.trim().is_empty() {
                res.push_str(stdout.trim_end());
                res.push('\n');
            }
            if !stderr.trim().is_empty() {
                res.push_str("[stderr]\n");
                res.push_str(stderr.trim_end());
                res.push('\n');
            }
            if stdout.trim().is_empty() && stderr.trim().is_empty() {
                res.push_str("(no output)\n");
            }
            res
        }
        Ok(Err(e)) => format!("--- RUN_SCRIPT ({l}) SPAWN ERROR: {e} ---\n"),
        Err(_) => format!("--- RUN_SCRIPT ({l}) TIMEOUT after {timeout_sec}s ---\n"),
    }
}

async fn collect_system_info_tool(workspace_root: &Path) -> String {
    let mut runtimes = Vec::new();
    for (name, prog, arg) in [
        ("node", "node", "--version"),
        ("python", "python", "--version"),
        ("cargo", "cargo", "--version"),
        ("git", "git", "--version"),
        ("luau", "luau", "--version"),
    ] {
        let mut c = tokio::process::Command::new(prog);
        c.arg(arg);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            c.creation_flags(CREATE_NO_WINDOW);
        }
        if let Ok(Ok(out)) =
            tokio::time::timeout(std::time::Duration::from_secs(2), c.output()).await
        {
            if out.status.success() {
                let ver = String::from_utf8_lossy(&out.stdout)
                    .trim()
                    .lines()
                    .next()
                    .unwrap_or("")
                    .to_string();
                let ver = if ver.is_empty() {
                    String::from_utf8_lossy(&out.stderr)
                        .trim()
                        .lines()
                        .next()
                        .unwrap_or("ok")
                        .to_string()
                } else {
                    ver
                };
                runtimes.push(format!("{name}={ver}"));
            }
        }
    }
    let mut project_kinds = Vec::new();
    if workspace_root.join("Cargo.toml").is_file() || workspace_root.join("daemon/Cargo.toml").is_file() {
        project_kinds.push("Rust");
    }
    if workspace_root.join("package.json").is_file() {
        project_kinds.push("Node/JS");
    }
    if workspace_root.join("pyproject.toml").is_file() || workspace_root.join("requirements.txt").is_file() {
        project_kinds.push("Python");
    }
    let os_name = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    format!(
        "--- SYSTEM_INFO ---\nOS: {os_name}/{arch} ({cpus} logical CPUs)\nWorkspace: {}\nDetected stacks: {}\nToolchains: {}\n",
        workspace_root.display(),
        if project_kinds.is_empty() { "General/Scripts".to_string() } else { project_kinds.join(", ") },
        if runtimes.is_empty() { "none detected".to_string() } else { runtimes.join(" | ") }
    )
}

async fn list_client_processes_tool(filter: Option<&str>) -> String {
    let safe_filter: String = filter
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ' '))
        .take(48)
        .collect();
    let filter_ps = ps_single_quote(safe_filter.trim());
    let script = format!(
        r#"
$ErrorActionPreference = 'SilentlyContinue'
$f = {filter_ps}
$conns = Get-NetTCPConnection -State Listen
$portMap = @{{}}
foreach ($c in $conns) {{
    $op = [int]$c.OwningProcess
    if (-not $portMap.ContainsKey($op)) {{ $portMap[$op] = New-Object System.Collections.Generic.List[int] }}
    if (-not $portMap[$op].Contains([int]$c.LocalPort)) {{ $portMap[$op].Add([int]$c.LocalPort) }}
}}
$procs = Get-Process | Sort-Object WorkingSet64 -Descending
if ($f -ne '') {{
    $procs = $procs | Where-Object {{ $_.ProcessName -like "*$f*" -or $_.MainWindowTitle -like "*$f*" -or "$($_.Id)" -eq $f }}
}}
$procs | Select-Object -First 30 | ForEach-Object {{
    $mb = [math]::Round($_.WorkingSet64 / 1MB, 1)
    $cpu = if ($_.CPU) {{ [math]::Round($_.CPU, 1) }} else {{ 0 }}
    $pts = if ($portMap.ContainsKey($_.Id)) {{ ($portMap[$_.Id] -join ',') }} else {{ '-' }}
    $win = if ($_.MainWindowTitle) {{ " | win=`"$($_.MainWindowTitle.Substring(0, [math]::Min(48, $_.MainWindowTitle.Length)))`"" }} else {{ '' }}
    Write-Output ("PID={{0}} | {{1}} | RAM={{2}}MB | CPU={{3}}s | ports=[{{4}}]{{5}}" -f $_.Id, $_.ProcessName, $mb, $cpu, $pts, $win)
}}
"#
    );
    match run_hidden_powershell(&script, 10).await {
        Ok(txt) => format!(
            "--- PROCESS_LIST ---\n{}\n",
            if txt.trim().is_empty() { "(no matching processes)" } else { txt.trim() }
        ),
        Err(e) => format!("--- PROCESS_LIST ERROR: {e} ---\n"),
    }
}

async fn inspect_client_process_tool(pid: u32) -> String {
    let script = format!(
        r#"
$ErrorActionPreference = 'SilentlyContinue'
$p = Get-Process -Id {pid}
if (-not $p) {{ Write-Output "NOT_FOUND pid={pid}"; exit 0 }}
$w = Get-CimInstance Win32_Process -Filter "ProcessId = {pid}"
$children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = {pid}" | ForEach-Object {{ "$($_.ProcessId):$($_.Name)" }})
$ports = @(Get-NetTCPConnection -OwningProcess {pid} -State Listen | Select-Object -ExpandProperty LocalPort -Unique)
$mb = [math]::Round($p.WorkingSet64 / 1MB, 1)
$cpu = if ($p.CPU) {{ [math]::Round($p.CPU, 1) }} else {{ 0 }}
Write-Output ("PID={{0}} | Name={{1}} | ParentPID={{2}} | RAM={{3}}MB | CPU={{4}}s" -f $p.Id, $p.ProcessName, $w.ParentProcessId, $mb, $cpu)
Write-Output ("Path={{0}}" -f $w.ExecutablePath)
Write-Output ("CmdLine={{0}}" -f $w.CommandLine)
Write-Output ("Window={{0}}" -f $p.MainWindowTitle)
Write-Output ("Ports=[{{0}}] | Children=[{{1}}]" -f ($ports -join ','), ($children -join ', '))
"#
    );
    match run_hidden_powershell(&script, 10).await {
        Ok(txt) => format!("--- PROCESS_INSPECT {pid} ---\n{}\n", redact_secrets(txt.trim())),
        Err(e) => format!("--- PROCESS_INSPECT {pid} ERROR: {e} ---\n"),
    }
}

pub fn is_protected_process_target(pid: Option<u32>, name: Option<&str>, self_pid: u32) -> Option<&'static str> {
    if pid == Some(self_pid) {
        return Some("cannot kill active OrbitAgents broker PID");
    }
    if let Some(n) = name {
        let low = n.trim().trim_end_matches(".exe").to_ascii_lowercase();
        let protected = [
            "orbitagents", "blindbox-broker", "code", "antigravity",
            "csrss", "lsass", "wininit", "services", "smss", "system", "dwm", "explorer",
        ];
        if protected.iter().any(|p| low == *p || low.starts_with("orbitagents")) {
            return Some("killing protected IDE, OrbitAgents broker, or critical Windows system process is forbidden");
        }
    }
    None
}

async fn kill_client_process_tool(
    pid: Option<u32>,
    name: Option<&str>,
    force: bool,
    tree: bool,
    allow_shell: bool,
) -> String {
    if !allow_shell {
        return "--- PROCESS_KILL BLOCKED: Worker Shell is turned OFF in OrbitAgents UI ---\n".to_string();
    }
    let self_pid = std::process::id();
    if let Some(reason) = is_protected_process_target(pid, name, self_pid) {
        return format!("--- PROCESS_KILL BLOCKED: {reason} ---\n");
    }
    let script = if let Some(p) = pid {
        if force && tree {
            format!("taskkill /PID {p} /T /F 2>&1 | Out-String")
        } else if force {
            format!("Stop-Process -Id {p} -Force -ErrorAction Stop; Write-Output 'KILLED PID={p}'")
        } else {
            format!(
                r#"
$proc = Get-Process -Id {p} -ErrorAction Stop
if ($proc.MainWindowHandle -ne 0) {{
    $proc.CloseMainWindow() | Out-Null
    if ($proc.WaitForExit(1800)) {{ Write-Output "CLOSED_GRACEFULLY PID={p} ($($proc.ProcessName))"; exit 0 }}
}}
taskkill /PID {p} /T /F 2>&1 | Out-String
"#
            )
        }
    } else if let Some(n) = name {
        let safe_n: String = n
            .trim()
            .trim_end_matches(".exe")
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
            .take(48)
            .collect();
        if safe_n.is_empty() {
            return "--- PROCESS_KILL ERROR: invalid process name ---\n".to_string();
        }
        let n_ps = ps_single_quote(&safe_n);
        if force {
            format!("Stop-Process -Name {n_ps} -Force -ErrorAction Stop; Write-Output \"KILLED name={safe_n}\"")
        } else {
            format!(
                r#"
$procs = @(Get-Process -Name {n_ps} -ErrorAction Stop)
foreach ($pr in $procs) {{
    if ($pr.MainWindowHandle -ne 0) {{ $pr.CloseMainWindow() | Out-Null }}
}}
Start-Sleep -Milliseconds 1200
$still = @(Get-Process -Name {n_ps} -ErrorAction SilentlyContinue)
if ($still.Count -eq 0) {{
    Write-Output "CLOSED_GRACEFULLY name={safe_n} count=$($procs.Count)"
}} else {{
    $still | Stop-Process -Force -ErrorAction SilentlyContinue
    Write-Output "TERMINATED name={safe_n} count=$($procs.Count)"
}}
"#
            )
        }
    } else {
        return "--- PROCESS_KILL ERROR: provide pid or name ---\n".to_string();
    };
    match run_hidden_powershell(&script, 12).await {
        Ok(txt) => format!("--- PROCESS_KILL ---\n{}\n", txt.trim()),
        Err(e) => format!("--- PROCESS_KILL ERROR: {e} ---\n"),
    }
}

async fn list_listening_ports_tool(port_opt: Option<u16>) -> String {
    let filter_clause = match port_opt {
        Some(p) => format!("| Where-Object {{ $_.LocalPort -eq {p} }}"),
        None => String::new(),
    };
    let script = format!(
        r#"
$ErrorActionPreference = 'SilentlyContinue'
$conns = Get-NetTCPConnection -State Listen {filter_clause} | Sort-Object LocalPort | Select-Object -First 40
foreach ($c in $conns) {{
    $p = Get-Process -Id $c.OwningProcess
    $pname = if ($p) {{ $p.ProcessName }} else {{ '?' }}
    Write-Output ("PORT={{0}} | {{1}} | PID={{2}} | {{3}}" -f $c.LocalPort, $c.LocalAddress, $c.OwningProcess, $pname)
}}
"#
    );
    match run_hidden_powershell(&script, 10).await {
        Ok(txt) => format!(
            "--- PORT_LIST ---\n{}\n",
            if txt.trim().is_empty() { "(no listening TCP ports matched)" } else { txt.trim() }
        ),
        Err(e) => format!("--- PORT_LIST ERROR: {e} ---\n"),
    }
}

async fn window_control_tool(
    action: &str,
    window: Option<&str>,
    pid: Option<u32>,
    x: Option<i32>,
    y: Option<i32>,
    w: Option<i32>,
    h: Option<i32>,
    allow_shell: bool,
) -> String {
    let act = action.trim().to_ascii_lowercase();
    if act != "list" && !allow_shell {
        return format!("--- WINDOW_CONTROL '{act}' BLOCKED: Worker Shell is OFF ---\n");
    }
    if act == "close" {
        if let Some(reason) = is_protected_process_target(pid, window, std::process::id()) {
            return format!("--- WINDOW_CONTROL 'close' BLOCKED: {reason} ---\n");
        }
        if let Some(wn) = window {
            let wl = wn.to_ascii_lowercase();
            if wl.contains("orbitagents") || wl.contains("visual studio code") || wl.contains("antigravity") {
                return format!("--- WINDOW_CONTROL 'close' BLOCKED: protected app '{wn}' ---\n");
            }
        }
    }
    let win_ps = ps_single_quote(window.unwrap_or("").trim());
    let pid_val = pid.unwrap_or(0);
    let act_ps = ps_single_quote(&act);
    let (xv, yv, wv, hv) = (x.unwrap_or(100), y.unwrap_or(100), w.unwrap_or(1200), h.unwrap_or(800));
    let script = format!(
        r#"
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class OrbitWinCtl {{
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}}
"@
$act = {act_ps}
$w = {win_ps}
$targetPid = {pid_val}
if ($act -eq 'list') {{
    Get-Process | Where-Object {{ $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' }} | Select-Object -First 35 | ForEach-Object {{
        Write-Output ("PID=$($_.Id) | $($_.ProcessName) | $($_.MainWindowTitle)")
    }}
    exit 0
}}
$proc = if ($targetPid -gt 0) {{
    Get-Process -Id $targetPid -ErrorAction SilentlyContinue
}} else {{
    Get-Process | Where-Object {{ $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like "*$w*" -or $_.ProcessName -like "*$w*") }} | Select-Object -First 1
}}
if (-not $proc -or $proc.MainWindowHandle -eq 0) {{ throw "Target window not found" }}
$hwnd = $proc.MainWindowHandle
switch ($act) {{
    'focus' {{ [OrbitWinCtl]::ShowWindow($hwnd, 9) | Out-Null; [OrbitWinCtl]::SetForegroundWindow($hwnd) | Out-Null; Write-Output "FOCUSED PID=$($proc.Id) $($proc.MainWindowTitle)" }}
    'minimize' {{ [OrbitWinCtl]::ShowWindow($hwnd, 6) | Out-Null; Write-Output "MINIMIZED PID=$($proc.Id)" }}
    'maximize' {{ [OrbitWinCtl]::ShowWindow($hwnd, 3) | Out-Null; Write-Output "MAXIMIZED PID=$($proc.Id)" }}
    'restore' {{ [OrbitWinCtl]::ShowWindow($hwnd, 9) | Out-Null; Write-Output "RESTORED PID=$($proc.Id)" }}
    'move' {{ [OrbitWinCtl]::MoveWindow($hwnd, {xv}, {yv}, {wv}, {hv}, $true) | Out-Null; Write-Output "MOVED PID=$($proc.Id) to ({xv},{yv} {wv}x{hv})" }}
    'close' {{ [OrbitWinCtl]::PostMessage($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null; Write-Output "CLOSED PID=$($proc.Id) $($proc.MainWindowTitle)" }}
    default {{ throw "Unsupported window_control action: $act" }}
}}
"#
    );
    match run_hidden_powershell(&script, 10).await {
        Ok(txt) => format!("--- WINDOW_CONTROL '{act}' ---\n{}\n", txt.trim()),
        Err(e) => format!("--- WINDOW_CONTROL '{act}' ERROR: {e} ---\n"),
    }
}


#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LearnedPlaybook {
    pub category: String,
    pub title: String,
    pub lesson: String,
    pub updated_at: String,
}

fn playbooks_file_path(workspace_root: &Path) -> PathBuf {
    workspace_root
        .join("agent-workspace")
        .join("learned_playbooks.json")
}

pub fn load_learned_playbooks(workspace_root: &Path) -> Vec<LearnedPlaybook> {
    let path = playbooks_file_path(workspace_root);
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<LearnedPlaybook>>(&raw).ok())
        .unwrap_or_default()
}

pub fn record_learned_playbook(
    workspace_root: &Path,
    category: &str,
    title: &str,
    lesson: &str,
) -> Result<usize, String> {
    let path = playbooks_file_path(workspace_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut items = load_learned_playbooks(workspace_root);
    let cat_clean = category.trim().to_ascii_lowercase();
    let title_clean = title.trim().to_string();
    let lesson_clean: String = lesson.trim().chars().take(360).collect();
    if title_clean.is_empty() || lesson_clean.is_empty() {
        return Err("empty title or lesson".into());
    }
    let now = chrono::Utc::now().to_rfc3339();
    if let Some(existing) = items
        .iter_mut()
        .find(|p| p.title.eq_ignore_ascii_case(&title_clean))
    {
        existing.category = cat_clean;
        existing.lesson = lesson_clean;
        existing.updated_at = now;
    } else {
        items.push(LearnedPlaybook {
            category: cat_clean,
            title: title_clean,
            lesson: lesson_clean,
            updated_at: now,
        });
    }
    if items.len() > 30 {
        let excess = items.len() - 30;
        items.drain(0..excess);
    }
    let json = serde_json::to_string_pretty(&items).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    Ok(items.len())
}

fn render_playbooks_tool(workspace_root: &Path, category: Option<&str>) -> String {
    let learned = load_learned_playbooks(workspace_root);
    let mut out = String::from("--- ENGINEERING PLAYBOOKS ---\n");
    out.push_str("[Built-in Antigravity Core Loop]\n");
    out.push_str("1. Parallel Discovery: Query large JSON/data files via <query_data> or <run_script lang=\"node\"> BEFORE designing.\n");
    out.push_str("2. Full-Coverage Plan: Grep legacy colors/APIs/symbols across the ENTIRE file before editing.\n");
    out.push_str("3. Batched Execution: Emit complete multi-hunk <file_patch>/<replace_lines> covering all sections, never shallow partial patches.\n");
    out.push_str("4. Evidence Verification: Run <audit_file> / <syntax_check> / <run_cmd> to verify 0 leftovers and valid syntax before finishing.\n");
    if !learned.is_empty() {
        out.push_str("\n[Workspace Learned Playbooks]\n");
        for p in &learned {
            if let Some(cat) = category {
                if !p.category.eq_ignore_ascii_case(cat) {
                    continue;
                }
            }
            out.push_str(&format!("- [{}] {}: {}\n", p.category, p.title, p.lesson));
        }
    }
    out
}

/// v1.3.0 Intent Classifier: returns true when the user is asking a pure read-only Q&A / explain /
/// summary question (no edit/create/upgrade/redesign/fix verbs) so we keep prompts ultra-clean
fn extract_latest_user_prompt_slice(raw: &str) -> &str {
    for marker in ["[USER PROMPT]", "[USER REQUEST]", "[REQUEST]"] {
        if let Some(pos) = raw.rfind(marker) {
            let mut tail = raw[pos + marker.len()..].trim();
            if let Some(idx) = tail.find("[MATCHED WORKSPACE FILES") {
                tail = tail[..idx].trim();
            }
            if !tail.is_empty() {
                return tail;
            }
        }
    }
    raw.trim()
}

fn contains_ascii_word(haystack: &str, word: &str) -> bool {
    let hb = haystack.as_bytes();
    let wb = word.as_bytes();
    if wb.is_empty() || wb.len() > hb.len() {
        return false;
    }
    let mut start = 0usize;
    while let Some(rel) = haystack[start..].find(word) {
        let idx = start + rel;
        let end = idx + wb.len();
        let left_ok = idx == 0 || !hb[idx - 1].is_ascii_alphanumeric();
        let right_ok = end == hb.len() || !hb[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

/// v1.3.0 / v1.4.1 Intent-Aware Clean Prompt Classifier:
/// Inspects ONLY the latest [USER PROMPT] / [REQUEST] (never [RECENT CONVERSATION] or [WORKSPACE]!)
/// so casual Q&A ("ủa thế nó có tự đổi phe... chỗ nào trong code làm cái đó?") never gets polluted with edit playbooks!
pub fn is_simple_qa_prompt(user_prompt: &str) -> bool {
    let latest = extract_latest_user_prompt_slice(user_prompt);
    let low = latest.to_lowercase();
    if low.contains("không chỉnh sửa")
        || low.contains("không sửa")
        || low.contains("khong sua")
        || low.contains("chỉ đọc")
        || low.contains("chi doc")
        || low.contains("code freeze")
        || low.contains("read-only")
        || low.contains("do not modify")
        || low.contains("don't modify")
    {
        return true;
    }
    let edit_verbs = [
        "sửa", "sua ", "viết lại", "viet lai", "nâng cấp", "nang cap", "thiết kế lại",
        "thiet ke lai", "thêm tính năng", "them tinh nang", "thêm luôn", "them luon",
        "tạo file", "tao file", "tạo app", "tao app", "xóa", "xoa ",
        "đổi thành", "doi thanh", "đổi từ", "doi tu", "thay đổi", "thay doi",
        "refactor", "implement", "upgrade", "redesign", "rewrite",
        "create ", "delete ", "build ", "fix ", "patch ",
        "chỉnh sửa", "chinh sua", "cải tiến", "cai tien", "tối ưu", "toi uu",
    ];
    if edit_verbs.iter().any(|v| low.contains(v)) {
        return false;
    }
    let qa_signals = [
        "là cái gì", "la cai gi", "là gì", "la gi", "làm gì", "lam gi", "làm cái gì", "lam cai gi",
        "cho tôi biết", "cho toi biet", "giải thích", "giai thich", "tóm tắt", "tom tat",
        "đọc file", "doc file", "xem file", "what is", "what does", "explain", "summarize", "summary",
        "trả lời ngắn", "tra loi ngan", "trả lời nhanh", "tra loi nhanh",
        "sẵn sàng chưa", "san sang chua", "có bao nhiêu", "là bao nhiêu", "la bao nhieu",
        "chỗ nào", "cho nao", "đoạn nào", "doan nao", "ở đâu", "o dau",
        "hoạt động ra sao", "hoat dong ra sao", "như thế nào", "nhu the nao", "?",
    ];
    qa_signals.iter().any(|q| low.contains(q))
}

pub fn select_antigravity_playbooks(
    workspace_root: &Path,
    user_prompt: &str,
    read_files: &[String],
) -> String {
    if is_simple_qa_prompt(user_prompt) {
        return String::new();
    }
    let latest = extract_latest_user_prompt_slice(user_prompt);
    let low = latest.to_lowercase();
    let has_large_data = read_files.iter().any(|f| {
        let fl = f.to_ascii_lowercase();
        fl.ends_with(".json") || fl.ends_with(".csv") || fl.ends_with(".log")
    }) || low.contains("data.json")
        || low.contains("file data");
    let is_ui_redesign = low.contains("giao diện")
        || low.contains("giao dien")
        || contains_ascii_word(&low, "ui")
        || contains_ascii_word(&low, "theme")
        || low.contains("màu sắc")
        || low.contains("đổi màu")
        || contains_ascii_word(&low, "purple")
        || low.contains("redesign")
        || low.contains("thiết kế lại");
    let is_feature_upgrade = low.contains("nâng cấp")
        || low.contains("nang cap")
        || low.contains("tính năng")
        || low.contains("tinh nang")
        || low.contains("hữu ích")
        || low.contains("upgrade")
        || low.contains("add feature")
        || low.contains("cải tiến");
    let is_debug_fix = low.contains("lỗi")
        || low.contains("loi ")
        || low.contains("bug")
        || low.contains("fix")
        || low.contains("sửa lỗi")
        || low.contains("crash")
        || low.contains("error");
    let has_lua_target = read_files
        .iter()
        .any(|f| f.to_ascii_lowercase().ends_with(".lua"));
    let has_engineering_intent = is_ui_redesign
        || is_feature_upgrade
        || is_debug_fix
        || [
            "implement", "refactor", "create", "patch", "delete", "rename", "debug", "compile",
            "build ", "tạo ", "sửa ", "viết ", "xóa ", "biên dịch",
        ]
        .iter()
        .any(|k| low.contains(k));
    if !has_engineering_intent {
        return String::new();
    }

    let mut steps: Vec<String> = Vec::new();
    if has_large_data && (is_feature_upgrade || is_ui_redesign) {
        steps.push(
            "FAST DATA DISCOVERY (1-2 turns max): Inspect large JSON/data files with ONE <run_script lang=\"node\"> or <query_data> call extracting only relevant APIs/modules, then move swiftly to implementation.".to_string()
        );
    }
    if is_ui_redesign {
        if has_lua_target {
            steps.push(
                "FULL-FILE UI COVERAGE: Scan the full target file for legacy hardcoded colors (`Color3.fromRGB`, hex/rgb) and empty tabs; upgrade all panels, buttons, inputs, and strokes cohesively.".to_string()
            );
        } else {
            steps.push(
                "FULL-FILE UI COVERAGE: Audit all relevant components/stylesheets for consistent theme tokens, hierarchy, states, and responsive layout.".to_string()
            );
        }
    }
    if is_feature_upgrade {
        steps.push(
            "COMPLETE IMPLEMENTATION: Back requested features with real module/API wiring and apply complete multi-hunk <file_patch> / <replace_lines> across all touched files.".to_string()
        );
    }
    if is_debug_fix {
        steps.push(
            "ROOT-CAUSE FIRST: Inspect the exact failing lines and logs before editing, apply a surgical fix, and confirm with tests or diagnostics.".to_string()
        );
    }
    steps.push(
        "VERIFY BEFORE REPLYING: After editing, confirm valid syntax (<syntax_check> or <audit_file>) or run the relevant test command so zero syntax errors remain.".to_string()
    );

    let mut lines: Vec<String> = Vec::new();
    lines.push("[ENGINEERING WORKFLOW]".to_string());
    for (idx, step) in steps.into_iter().enumerate() {
        lines.push(format!("{}. {}", idx + 1, step));
    }
    let learned = load_learned_playbooks(workspace_root);
    if !learned.is_empty() {
        let mut matched: Vec<&LearnedPlaybook> = learned
            .iter()
            .filter(|p| {
                (is_ui_redesign && p.category == "ui")
                    || (has_large_data && p.category == "data")
                    || (is_debug_fix && p.category == "debug")
                    || p.category == "general"
            })
            .collect();
        if matched.len() > 3 {
            matched = matched[matched.len() - 3..].to_vec();
        }
        if !matched.is_empty() {
            lines.push("Learned workspace lessons:".to_string());
            for p in matched {
                lines.push(format!("- {}: {}", p.title, p.lesson));
            }
        }
    }
    lines.push(String::new());
    lines.join("\n") + "\n"
}

/// Returns true when the requested files are standalone/non-repo files (e.g. Roblox script `message.txt`
/// + `data.json` dropped inside a Rust/TS workspace) so we can prune irrelevant Rust/TS repo maps and
/// prevent attention dilution!
pub fn should_prune_repo_map_for_targets(read_files: &[String]) -> bool {
    if read_files.is_empty() {
        return false;
    }
    let repo_exts = [".rs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".toml", ".py"];
    let any_repo_file = read_files.iter().any(|f| {
        let low = f.to_ascii_lowercase();
        repo_exts.iter().any(|ext| low.ends_with(ext))
            || low.contains("daemon/")
            || low.contains("extension/")
            || low.contains("vscode-extension/")
            || low.contains("src/")
    });
    !any_repo_file
}

/// Checks if a file still has obvious legacy slate-blue hardcoded RGB colors or if edits look too shallow.
pub fn count_legacy_slate_colors_in_file(workspace_root: &Path, rel_path: &str) -> usize {
    let Ok(src) = std::fs::read_to_string(workspace_root.join(rel_path)) else {
        return 0;
    };
    let patterns = [
        "Color3.fromRGB(24, 27, 36)",
        "Color3.fromRGB(29, 33, 46)",
        "Color3.fromRGB(34, 39, 54)",
        "Color3.fromRGB(32, 36, 48)",
        "Color3.fromRGB(56, 132, 244)",
        "Color3.fromRGB(56, 122, 224)",
        "Color3.fromRGB(44, 49, 64)",
        "Color3.fromRGB(44, 51, 70)",
    ];
    patterns.iter().map(|p| src.matches(p).count()).sum()
}

/// v1.4.0 Lazy Tool Discovery: returns crisp XML schema for extended tool groups on demand
/// so Turn-1 System Prompt stays ~3-4x leaner without ever losing access to all 47 native tools!
pub fn render_tool_help_group(group: &str) -> String {
    let g = group.trim().to_ascii_lowercase();
    let mut out = format!("--- TOOL_HELP [{g}] ---\n");
    let show = |name: &str| g == "all" || g.contains(name);
    if show("test") || show("lint") || show("build") {
        out.push_str("test/lint: <run_tests filter=\"\" target=\"\" timeout_sec=\"120\" /> | <lint_format path=\"\" fix=\"false\" /> | <patch_preview path=\"f\"><search>...</search><replace>...</replace></patch_preview>\n");
    }
    if show("git") {
        out.push_str("git: <git_status /> | <git_diff path=\"\" /> | <git_log count=\"10\" path=\"\" /> | <git_blame path=\"f\" start_line=\"1\" end_line=\"40\" /> | <git_branches /> | <git_search_commits query=\"...\" pickaxe=\"false\" count=\"15\" /> | <git_checkout_paths paths=\"a,b\" />\n");
    }
    if show("lsp") || show("ide") || show("symbol") {
        out.push_str("lsp/ide: <open_editors /> | <symbol_search query=\"...\" path=\"\" limit=\"40\" /> | <get_diagnostics /> | <lsp_definition path=\"f\" line=\"1\" col=\"1\" /> | <lsp_references path=\"f\" line=\"1\" col=\"1\" />\n");
    }
    if show("web") {
        out.push_str("web: <web_search query=\"...\" /> | <web_fetch url=\"https://...\" /> | <http_request method=\"POST\" url=\"...\" headers='{}'>body</http_request>\n");
    }
    if show("pc") || show("gui") || show("ocr") {
        out.push_str("pc_gui/ocr: <read_screen mode=\"ocr|both|image\" lang=\"vie+eng\" format=\"plain|blocks\" window=\"\" region=\"x,y,w,h\" scale=\"0.75\" find=\"\" image=\"\" /> | <screenshot window=\"\" region=\"x,y,w,h\" scale=\"0.5|1.0\" mode=\"image|ocr|both\" lang=\"vie+eng\" format=\"plain|blocks\" find=\"\" image=\"\" /> | <desktop_windows /> | <ui_tree window=\"\" max_nodes=\"60\" /> | <gui_wait_for window=\"...\" timeout_sec=\"15\" /> | <open_app target=\"...\" args=\"\" /> | <gui_action action=\"click|double_click|right_click|type|hotkey|focus|scroll\" x=\"\" y=\"\" text=\"\" keys=\"\" window=\"\" delta=\"\" /> | <clipboard_get /> | <clipboard_set text=\"...\" /> | <system_info /> | <process_list filter=\"\" />\n");
    }
    if show("mcp") {
        out.push_str("mcp: <mcp_list server=\"\" /> | <mcp_call server=\"s\" tool=\"t\">{\"arg\":\"val\"}</mcp_call> | <mcp_read_resource server=\"s\" uri=\"...\" /> | <mcp_health server=\"\" /> | <mcp_reconnect server=\"\" />\n");
    }
    if show("debug") || show("dap") {
        out.push_str("debug (DAP): <debug_start adapter=\"python|node|rust\" program=\"src/app.py\" args=\"\" stop_on_entry=\"true\" /> | <debug_breakpoint path=\"src/app.py\" lines=\"12,25\" condition=\"\" /> | <debug_step action=\"continue|over|into|out|pause\" /> | <debug_inspect scope=\"stack|variables|both\" /> | <debug_eval expr=\"...\" /> | <debug_stop />\n");
    }
    if show("bg") || show("proc") {
        out.push_str("bg_proc: <bg_start id=\"srv\" cmd=\"...\" cwd=\".\" /> | <bg_logs id=\"srv\" tail=\"40\" /> | <bg_status id=\"\" /> | <bg_wait id=\"srv\" port=\"3000\" regex=\"listening\" timeout_sec=\"20\" /> | <bg_stop id=\"srv\" />\n");
    }
    if show("sub") || show("agent") || show("worker") {
        out.push_str("sub_agent: <spawn_worker name=\"w1\" role=\"coder|reviewer|researcher|architect|tester\" provider=\"gemini|claude|deepseek\" model=\"\" effort=\"Low|Medium|High|Max\" read_files=\"a,b\" write_files=\"out\" verify_cmd=\"\">subtask</spawn_worker> | <pool_status refresh=\"false\" />\n");
    }
    if show("fs") || show("memory") || show("ux") {
        out.push_str("fs/ux: <list_dir path=\".\" /> | <find_files glob=\"**\" /> | <file_outline path=\"f\" /> | <file_info path=\"f\" /> | <read_skill name=\"...\" /> | <mkdir path=\"d\" /> | <copy_file from=\"a\" to=\"b\" /> | <save_memory note=\"...\" /> | <read_playbooks /> | <save_playbook category=\"general\" title=\"...\">lesson</save_playbook> | <write_artifact name=\"doc.md\" title=\"Title\">...</write_artifact> | <rollback_last />\n");
        out.push_str("crud_extra: <file_write path=\"f\" encoding=\"base64\" expected_mtime=\"...\"><![CDATA[...]]></file_write> | <file_patch path=\"f\" expected_mtime=\"...\"><search>...</search><replace>...</replace></file_patch>\n");
    }
    if out.lines().count() <= 1 {
        out.push_str("Unknown group. Available groups: test, git, lsp, debug, web, pc_gui, mcp, bg_proc, sub_agent, fs, all.\n");
    }
    out
}

/// v1.4.0 Code Skeleton Compression:
/// Compresses large non-minified code files (> 85 KB, <= 600 KB) from ~120-300 KB down to ~12-18 KB
/// for 3x faster Gemini Web Turn-1 TTFT while preserving headers, all function/class signatures,
/// config/remote/UI signals, and tail! AI can inspect exact function bodies on demand via <read_file symbol="..." />.
pub fn build_code_skeleton(abs_path: &Path, rel: &str, max_bytes: usize) -> Option<String> {
    let raw = std::fs::read_to_string(abs_path).ok()?;
    let lines: Vec<&str> = raw.lines().collect();
    let total_lines = lines.len();
    if total_lines < 200 {
        return None;
    }
    let orig_kb = raw.len() as f64 / 1024.0;
    let mut out = format!(
        "/* [CODE SKELETON (v1.4.0): '{rel}' compressed from {orig_kb:.1} KB ({total_lines} lines) for fast Turn-1 TTFT.\n\
         *  Includes full header, all function/class signatures, key remotes/configs/UI anchors, and tail.\n\
         *  Before editing a specific function, read its exact body via <read_file path=\"{rel}\" symbol=\"fnName\" /> or ranges=\"L1-L2\".] */\n\n"
    );
    let mut included = std::collections::BTreeSet::<usize>::new();
    // 1. Header lines (first 35 lines)
    for i in 0..35.min(total_lines) {
        included.insert(i);
    }
    // 2. Structural signatures, dividers, remotes, configs, UI headers
    for (i, line) in lines.iter().enumerate() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let is_sig = t.starts_with("local function ")
            || t.starts_with("function ")
            || t.contains(" = function(")
            || t.starts_with("pub fn ")
            || t.starts_with("pub async fn ")
            || t.starts_with("async fn ")
            || t.starts_with("fn ")
            || t.starts_with("pub struct ")
            || t.starts_with("pub enum ")
            || t.starts_with("impl ")
            || t.starts_with("export function ")
            || t.starts_with("export async function ")
            || t.starts_with("export class ")
            || t.starts_with("export interface ")
            || t.starts_with("class ")
            || t.starts_with("def ")
            || t.starts_with("async def ")
            || t.starts_with("-- ===");
        let is_signal = t.contains("InvokeServer(")
            || t.contains("FireServer(")
            || t.contains("WaitForChild(\"Remotes")
            || t.contains("discord.com/api/webhooks")
            || t.contains("GITHUB_RAW")
            || t.contains("ScreenGui")
            || t.contains("addHubTab(")
            || t.contains("HeaderTitle.Text")
            || t.contains("queue_on_teleport");
        if is_sig || is_signal {
            included.insert(i);
            // Include 1 line right after section divider for title
            if t.starts_with("-- ===") && i + 1 < total_lines {
                included.insert(i + 1);
            }
        }
    }
    // 3. Tail lines (last 20 lines)
    for i in total_lines.saturating_sub(20)..total_lines {
        included.insert(i);
    }

    let mut last_idx: Option<usize> = None;
    for idx in included {
        if let Some(prev) = last_idx {
            if idx > prev + 1 {
                let gap = idx - prev - 1;
                if gap >= 3 {
                    let gap_line = format!("  ... [{gap} lines omitted: L{}-L{}] ...\n", prev + 2, idx);
                    if out.len() + gap_line.len() > max_bytes {
                        break;
                    }
                    out.push_str(&gap_line);
                }
            }
        }
        let clipped: String = lines[idx].chars().take(160).collect();
        let entry = format!("L{}: {clipped}\n", idx + 1);
        if out.len() + entry.len() > max_bytes {
            out.push_str("... [skeleton budget reached]\n");
            break;
        }
        out.push_str(&entry);
        last_idx = Some(idx);
    }
    Some(out)
}

/// v1.4.0 Read-Only Natural Predictive Pre-Fetch:
/// NEVER modifies code locally — 100% read-only context staging so the AI skips Turn-1 lookup calls!
/// - Natural error/bug phrasing + live VS Code red diagnostics -> attaches exact errors + +/-20 lines.
/// - Natural git/review phrasing -> attaches compact `git status --short` + `git diff --stat`.
pub fn build_predictive_prefetch_context(workspace_root: &Path, user_prompt: &str) -> String {
    let low = extract_latest_user_prompt_slice(user_prompt).to_lowercase();
    let mut out = String::new();

    // 1. Live IDE red error diagnostics + surrounding lines when user naturally mentions fixing errors/bugs
    let mentions_error = [
        "lỗi", "loi ", "báo đỏ", "bao do", "bug", "fix", "crash", "error", "không chạy",
        "khong chay", "problems", "warning", "sửa giúp", "sua giup",
    ]
    .iter()
    .any(|kw| low.contains(kw));
    if mentions_error {
        let diag_path = workspace_root.join("agent-workspace").join("ide_diagnostics.json");
        if let Ok(raw) = std::fs::read_to_string(&diag_path) {
            if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) {
                let errs: Vec<&serde_json::Value> = arr
                    .iter()
                    .filter(|d| d.get("severity").and_then(|s| s.as_str()) == Some("error"))
                    .take(4)
                    .collect();
                if !errs.is_empty() {
                    out.push_str("[PRE-FETCHED IDE RED ERRORS & SURROUNDING CODE (READ-ONLY)]\n");
                    let mut budget = 3200usize;
                    for d in errs {
                        let f = d.get("file").and_then(|v| v.as_str()).unwrap_or("");
                        let ln = d.get("line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                        let msg = d.get("message").and_then(|v| v.as_str()).unwrap_or("");
                        let hdr = format!("- {f}#L{ln}: {msg}\n");
                        if hdr.len() > budget { break; }
                        budget -= hdr.len();
                        out.push_str(&hdr);
                        if !f.is_empty() && budget > 300 {
                            if let Ok(src) = std::fs::read_to_string(workspace_root.join(f)) {
                                let slines: Vec<&str> = src.lines().collect();
                                let s0 = ln.saturating_sub(12).max(1);
                                let e0 = (ln + 12).min(slines.len());
                                for k in s0..=e0 {
                                    if let Some(ltxt) = slines.get(k - 1) {
                                        let mark = if k == ln { ">>" } else { "  " };
                                        let snip: String = ltxt.chars().take(120).collect();
                                        let row = format!("  {mark} L{k}: {snip}\n");
                                        if row.len() > budget { break; }
                                        budget -= row.len();
                                        out.push_str(&row);
                                    }
                                }
                            }
                        }
                    }
                    out.push('\n');
                }
            }
        }
    }

    // 2. Compact git diff stat when user naturally asks to review recent edits
    let mentions_git = [
        "vừa sửa", "vua sua", "diff", "git", "thay đổi gần đây", "thay doi gan day",
        "review code", "review diff", "commit",
    ]
    .iter()
    .any(|kw| low.contains(kw));
    if mentions_git && workspace_root.join(".git").exists() {
        let mut cmd = std::process::Command::new("git");
        cmd.current_dir(workspace_root).args(["diff", "--stat"]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        if let Ok(o) = cmd.output() {
            let txt = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if !txt.is_empty() {
                let clipped: String = txt.chars().take(1500).collect();
                out.push_str("[PRE-FETCHED GIT DIFF STAT (READ-ONLY)]\n");
                out.push_str(&clipped);
                out.push_str("\n\n");
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn dangerous_shell_guard_allows_python_shutdown_and_format_flags_but_blocks_os_commands() {
        assert!(is_dangerous_shell_command_with_self_pid(
            "import http.server\nserver.shutdown()\nsock.shutdown(2)\nprint('clean shutdown complete')",
            99999
        )
        .is_none());
        assert!(is_dangerous_shell_command_with_self_pid(
            "python probe.py --format plain\nx = '{}'.format(123)\n# format output cleanly",
            99999
        )
        .is_none());
        assert!(is_dangerous_shell_command_with_self_pid("shutdown /s /t 0", 99999).is_some());
        assert!(is_dangerous_shell_command_with_self_pid("shutdown -r now", 99999).is_some());
        assert!(is_dangerous_shell_command_with_self_pid("cmd /c shutdown.exe /p", 99999).is_some());
        assert!(is_dangerous_shell_command_with_self_pid("Stop-Computer -Force", 99999).is_some());
        assert!(is_dangerous_shell_command_with_self_pid("format D: /fs:ntfs /q", 99999).is_some());
        assert!(is_dangerous_shell_command_with_self_pid("Format-Volume -DriveLetter E", 99999).is_some());
    }

    #[test]
    fn external_abs_paths_report_clean_display_line_diffs_and_rollback() {
        let ws_dir = TempDir::new().unwrap();
        let ext_root = PathBuf::from(format!(
            "C:\\temp\\orbit_abs_diff_test_{}",
            ulid::Ulid::new()
        ));
        std::fs::create_dir_all(&ext_root).unwrap();
        let ext_file = ext_root.join("hello.py");
        let ext_file_str = ext_file.to_string_lossy().to_string();

        let xml = format!(
            "<blindbox_ops><file_write path=\"{}\" op=\"create\">line1\nline2\nline3\n</file_write></blindbox_ops>",
            ext_file_str
        );
        let ops = parse_blindbox_ops(&xml).unwrap();
        let report = apply_crud_ops(
            ws_dir.path(),
            "job_abs_diff_1",
            &ops,
            &["*".to_string()],
            false,
        )
        .unwrap();
        assert_eq!(report.created.len(), 1);
        assert!(
            !report.created[0].starts_with("_abs/"),
            "display path must not leak _abs/: {}",
            report.created[0]
        );
        assert!(report.created[0].starts_with("C:/temp/"));

        let diffs = inspect_backup_diffs(ws_dir.path(), &["job_abs_diff_1".to_string()]);
        assert_eq!(diffs.len(), 1);
        assert!(!diffs[0].path.starts_with("_abs/"));
        assert_eq!(diffs[0].added_lines, 3);
        assert_eq!(diffs[0].removed_lines, 0);
        assert!(PathBuf::from(&diffs[0].current_file_abs).is_file());

        let restored = rollback_backup(ws_dir.path(), "job_abs_diff_1").unwrap();
        assert_eq!(restored.len(), 1);
        assert!(!ext_file.exists());
        let _ = std::fs::remove_dir_all(&ext_root);
    }

    #[test]
    fn explicit_external_abs_write_scope_allows_scoped_subworker_only() {
        let ws_dir = TempDir::new().unwrap();
        let exact_scope = vec!["C:\\temp\\orbit-sub-test/text_utils.py".to_string()];
        let ok = validate_crud_path(
            ws_dir.path(),
            "C:\\temp\\orbit-sub-test\\text_utils.py",
            &exact_scope,
        );
        assert!(ok.is_ok(), "exact external scope must pass: {:?}", ok);

        let glob_scope = vec!["_abs/c/temp/orbit-sub-test/**".to_string()];
        let ok_glob = validate_crud_path(
            ws_dir.path(),
            "C:/temp/orbit-sub-test/sub/math_utils.py",
            &glob_scope,
        );
        assert!(ok_glob.is_ok(), "_abs glob scope must pass: {:?}", ok_glob);

        let denied_other = validate_crud_path(
            ws_dir.path(),
            "C:\\temp\\other-dir\\evil.py",
            &exact_scope,
        );
        assert!(denied_other.is_err(), "unscoped external path must be rejected");

        let denied_sys = validate_crud_path(
            ws_dir.path(),
            "C:\\Windows\\System32\\drivers\\etc\\hosts",
            &vec!["C:\\Windows\\System32\\**".to_string()],
        );
        assert!(denied_sys.is_err(), "protected OS directory must ALWAYS be rejected");
    }

    #[test]
    fn test_parse_ops_write_patch_rename_delete() {
        let xml = r#"
<file_write path="src/hello.ts" op="create">
```ts
export const x = 42;
```
</file_write>
<file_patch path="src/app.ts">
  <search>
const a = 1;
  </search>
  <replace>
const a = 2;
  </replace>
</file_patch>
<file_rename from="src/old.ts" to="src/new.ts" />
<file_delete path="src/dead.ts" />
"#;
        let ops = parse_blindbox_ops(xml).expect("parse ops");
        assert_eq!(ops.len(), 4);
        assert_eq!(
            ops[0],
            CrudOp::Write {
                path: "src/hello.ts".into(),
                op: "create".into(),
                content: "export const x = 42;".into(),
            }
        );
        assert_eq!(
            ops[1],
            CrudOp::Patch {
                path: "src/app.ts".into(),
                hunks: vec![PatchHunk {
                    search: "const a = 1;".into(),
                    replace: "const a = 2;".into(),
                }],
            }
        );
        assert_eq!(
            ops[2],
            CrudOp::Rename {
                from: "src/old.ts".into(),
                to: "src/new.ts".into(),
            }
        );
        assert_eq!(
            ops[3],
            CrudOp::Delete {
                path: "src/dead.ts".into(),
            }
        );
    }

    #[test]
    fn test_parse_requests() {
        let xml = r#"<read_file path="src/main.rs" start_line="10" end_line="25" /><list_dir path="src" />"#;
        let reqs = parse_blindbox_requests(xml).expect("parse requests");
        assert_eq!(reqs.len(), 2);
        assert_eq!(
            reqs[0],
            WorkerContextRequest::ReadFile {
                path: "src/main.rs".into(),
                start_line: Some(10),
                end_line: Some(25),
                ranges: None,
                byte_offset: None,
                max_bytes: None,
                tail_lines: None,
                symbol: None,
                visual: false,
            }
        );
        assert_eq!(
            reqs[1],
            WorkerContextRequest::ListDir { path: "src".into() }
        );
    }

    #[test]
    fn test_glob_and_scope_guard() {
        assert!(matches_glob("src/**", "src/a.ts"));
        assert!(matches_glob("src/**", "src/ui/nav/Header.tsx"));
        assert!(!matches_glob("src/**", "tests/a.ts"));
        assert!(matches_glob("src/*.ts", "src/index.ts"));
        assert!(!matches_glob("src/*.ts", "src/sub/index.ts"));

        let tmp = TempDir::new().unwrap();
        let allowed = vec!["src/**".to_string()];
        assert!(validate_crud_path(tmp.path(), "src/app.ts", &allowed).is_ok());
        assert!(validate_crud_path(tmp.path(), "../escape.ts", &allowed).is_err());
        assert!(validate_crud_path(tmp.path(), ".env", &["*".into()]).is_err());
        assert!(validate_crud_path(tmp.path(), ".git/config", &["*".into()]).is_err());
        assert!(validate_crud_path(tmp.path(), "README.md", &allowed).is_err());
        // v3.6.5 safe external absolute workdir (e.g. C:\temp\localscope-bench) under wildcard scope
        let ok_ext = validate_crud_path(tmp.path(), r"C:\temp\localscope-bench\localscope\app.py", &["*".into()]);
        assert!(ok_ext.is_ok(), "Expected safe C:\\temp path allowed under wildcard: {ok_ext:?}");
        assert!(validate_crud_path(tmp.path(), r"C:\temp\localscope-bench\localscope\app.py", &allowed).is_err());
        assert!(validate_crud_path(tmp.path(), r"C:\Windows\System32\evil.txt", &["*".into()]).is_err());
        assert!(validate_crud_path(tmp.path(), r"C:\Users\Giang\AppData\Local\Programs\Microsoft VS Code\x.py", &["*".into()]).is_err());
        assert!(validate_crud_path(tmp.path(), r"C:\temp\localscope-bench\.env", &["*".into()]).is_err());
    }

    #[test]
    fn test_apply_dry_run_and_rollback() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src/app.ts"), "const ver = 1;\nconsole.log(ver);\n").unwrap();
        std::fs::write(ws.join("src/unused.ts"), "export const dead = true;\n").unwrap();

        let ops = vec![
            CrudOp::Write {
                path: "src/new.ts".into(),
                op: "create".into(),
                content: "export const hi = 'hello';\n".into(),
            },
            CrudOp::Patch {
                path: "src/app.ts".into(),
                hunks: vec![PatchHunk {
                    search: "const ver = 1;".into(),
                    replace: "const ver = 2;".into(),
                }],
            },
            CrudOp::Delete {
                path: "src/unused.ts".into(),
            },
        ];
        let scope = vec!["src/**".to_string()];

        let dry = apply_crud_ops(ws, "job_t1", &ops, &scope, true).unwrap();
        assert!(dry.dry_run);
        assert_eq!(dry.created, vec!["src/new.ts"]);
        assert!(!ws.join("src/new.ts").exists());

        let applied = apply_crud_ops(ws, "job_t1", &ops, &scope, false).unwrap();
        assert!(!applied.dry_run);
        assert_eq!(applied.backup_id, "job_t1");
        assert!(ws.join("src/new.ts").is_file());
        assert!(!ws.join("src/unused.ts").exists());
        assert!(std::fs::read_to_string(ws.join("src/app.ts"))
            .unwrap()
            .contains("const ver = 2;"));

        let restored = rollback_backup(ws, "job_t1").unwrap();
        assert!(!restored.is_empty());
        assert!(!ws.join("src/new.ts").exists());
        assert!(ws.join("src/unused.ts").is_file());
        assert!(std::fs::read_to_string(ws.join("src/app.ts"))
            .unwrap()
            .contains("const ver = 1;"));
    }

    #[tokio::test]
    async fn test_scan_and_verify_command() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::create_dir_all(ws.join("node_modules/pkg")).unwrap();
        std::fs::write(ws.join("src/index.ts"), "export {};").unwrap();
        std::fs::write(ws.join("node_modules/pkg/index.js"), "ignored").unwrap();

        let scan = scan_workspace(ws, 4, 100);
        let tree = scan.get("tree_text").and_then(|v| v.as_str()).unwrap();
        assert!(tree.contains("src/index.ts"));
        assert!(!tree.contains("node_modules"));

        let ok = run_verify_command(ws, "echo verify_ok", 10).await;
        assert!(ok.passed);
        assert!(ok.output_excerpt.contains("verify_ok"));

        let fail = run_verify_command(ws, "exit 3", 10).await;
        assert!(!fail.passed);
    }

    #[tokio::test]
    async fn test_tool_result_dedup_cache_and_invalidation() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();
        let big_body = "const line = 'hello world from OrbitAgents';\n".repeat(20);
        std::fs::write(ws.join("sample.ts"), &big_body).unwrap();

        let reqs = vec![WorkerContextRequest::ReadFile {
            path: "sample.ts".into(),
            start_line: Some(1),
            end_line: Some(25),
            ranges: None,
            byte_offset: None,
            max_bytes: None,
            tail_lines: None,
            symbol: None,
            visual: false,
        }];
        let mut cache = std::collections::HashMap::new();

        // Turn 1: full content
        let t1 = fulfill_worker_requests_with_cache(ws, &reqs, false, 32768, &mut cache, 1)
            .await
            .text;
        assert!(t1.contains("hello world from OrbitAgents"));
        assert!(!t1.contains("UNCHANGED"));

        // Turn 2: sub-range (lines 5..15) already covered by 1..25 -> interval-aware dedup!
        let sub_req = vec![WorkerContextRequest::ReadFile {
            path: "sample.ts".into(),
            start_line: Some(5),
            end_line: Some(15),
            ranges: None,
            byte_offset: None,
            max_bytes: None,
            tail_lines: None,
            symbol: None,
            visual: false,
        }];
        let t2 = fulfill_worker_requests_with_cache(ws, &sub_req, false, 32768, &mut cache, 2)
            .await
            .text;
        assert!(t2.contains("ALREADY_READ within lines 1..25 on Turn 1"), "Got: {t2}");
        assert!(t2.len() < t1.len() / 2);

        // Turn 3: file edited -> cache automatically invalidated, fresh content returned!
        std::fs::write(ws.join("sample.ts"), format!("// UPDATED_V2\n{big_body}")).unwrap();
        let t3 = fulfill_worker_requests_with_cache(ws, &reqs, false, 32768, &mut cache, 3)
            .await
            .text;
        assert!(t3.contains("UPDATED_V2"));
        assert!(!t3.contains("UNCHANGED"));
    }

    #[tokio::test]
    async fn test_v0318_smart_read_file_and_mcp_tags() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();

        // 1. Minified 1-line file read via byte_offset
        let min_line = format!("{}TARGET_TOKEN_END{}", "a".repeat(5000), "z".repeat(100));
        std::fs::write(ws.join("bundle.min.js"), &min_line).unwrap();
        let reqs_off = parse_blindbox_requests(
            r#"<read_file path="bundle.min.js" byte_offset="4990" max_bytes="512" />"#,
        )
        .unwrap();
        let out_off = fulfill_worker_requests(ws, &reqs_off, 32768);
        assert!(out_off.contains("TARGET_TOKEN_END"), "Got: {out_off}");

        // 2. Symbol-jump mode & tail_lines mode
        let mut src = String::new();
        for i in 1..=80 {
            src.push_str(&format!("// comment line {i}\n"));
        }
        src.push_str("pub async fn secret_worker_entry() {\n    println!(\"FOUND_SYMBOL\");\n}\n");
        for i in 84..=120 {
            src.push_str(&format!("// tail line {i}\n"));
        }
        std::fs::write(ws.join("mod.rs"), &src).unwrap();
        let sym_reqs =
            parse_blindbox_requests(r#"<read_file path="mod.rs" symbol="secret_worker_entry" />"#)
                .unwrap();
        let sym_out = fulfill_worker_requests(ws, &sym_reqs, 32768);
        assert!(sym_out.contains("FOUND_SYMBOL"), "Got: {sym_out}");

        let tail_reqs =
            parse_blindbox_requests(r#"<read_file path="mod.rs" tail_lines="5" />"#).unwrap();
        let tail_out = fulfill_worker_requests(ws, &tail_reqs, 32768);
        assert!(tail_out.contains("tail line 120"), "Got: {tail_out}");

        // 3. Native multimodal media auto-attachment (.png)
        std::fs::write(ws.join("ui.png"), [0x89u8, b'P', b'N', b'G', 0, 0, 1, 2]).unwrap();
        let media_reqs = parse_blindbox_requests(r#"<read_file path="ui.png" />"#).unwrap();
        let mut cache = std::collections::HashMap::new();
        let media_res =
            fulfill_worker_requests_with_cache(ws, &media_reqs, false, 32768, &mut cache, 1).await;
        assert!(media_res.text.contains("natively attached"));
        assert_eq!(media_res.media_attachments.len(), 1);
        assert_eq!(media_res.media_attachments[0].0, "ui.png");

        // 4. UTF-16LE file reading
        let utf16_text = "hello utf16\nline two\n";
        let mut utf16_bytes = vec![0xFFu8, 0xFEu8];
        for u in utf16_text.encode_utf16() {
            utf16_bytes.extend_from_slice(&u.to_le_bytes());
        }
        std::fs::write(ws.join("win16.txt"), &utf16_bytes).unwrap();
        let u16_reqs = parse_blindbox_requests(r#"<read_file path="win16.txt" />"#).unwrap();
        let u16_out = fulfill_worker_requests(ws, &u16_reqs, 32768);
        assert!(u16_out.contains("hello utf16"), "Got: {u16_out}");

        // 5. Parse web_search & MCP tags
        let mcp_xml = r#"
<web_search query="rust tokio joinset" />
<mcp_list server="github" />
<mcp_call server="github" tool="list_issues">{"state":"open"}</mcp_call>
<mcp_read_resource server="docs" uri="file:///guide.md" />
"#;
        let parsed = parse_blindbox_requests(mcp_xml).unwrap();
        assert_eq!(parsed.len(), 4);
    }

    #[tokio::test]
    async fn test_new_tools_streaming_grep_ansi_fuzzy_patch_and_parsers() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();

        // 1. ANSI strip + Head/Tail compression keeps tail error
        let noisy = format!("\x1b[32mCompiling...\x1b[0m\n{}\n\x1b[31merror[E0308]: mismatched types\x1b[0m", "ok line\n".repeat(700));
        let comp = compress_cmd_output(&noisy, 400, 400);
        assert!(!comp.contains("\x1b["));
        assert!(comp.contains("error[E0308]: mismatched types"));
        assert!(comp.contains("omitted"));

        // 2. Streaming grep finds match inside a >600KB file (previously skipped at 512KB!)
        let mut big = "padding line 1234567890\n".repeat(28_000);
        big.push_str("const SECRET_NEEDLE_BIG = 42;\n");
        std::fs::write(ws.join("huge.json"), &big).unwrap();
        let grep_res = grep_workspace_files(ws, "SECRET_NEEDLE_BIG", None, false, Some(0), 10);
        assert!(grep_res.contains("huge.json#L"), "Expected streaming grep hit: {grep_res}");

        // 3. Fuzzy file_patch (trailing whitespace tolerance) + contextual mismatch hint
        std::fs::write(ws.join("demo.ts"), "export function alpha() {   \n  return 1;\n}\n").unwrap();
        let ok_patch = apply_patch_hunks_in_memory(
            "demo.ts",
            "export function alpha() {   \n  return 1;\n}\n",
            &[PatchHunk {
                search: "export function alpha() {\n  return 1;".into(),
                replace: "export function alpha() {\n  return 2;".into(),
            }],
        )
        .unwrap();
        assert!(ok_patch.contains("return 2;"));

        let err_patch = apply_patch_hunks_in_memory(
            "demo.ts",
            "export function alpha() {\n  return 1;\n}\n",
            &[PatchHunk {
                search: "export function alpha() {\n  return 999;".into(),
                replace: "x".into(),
            }],
        )
        .unwrap_err();
        assert!(err_patch.contains("Closest lines in 'demo.ts'"));

        // 4. Parse all new tool tags cleanly
        let xml = r#"
<file_info path="demo.ts" />
<mkdir path="sub/dir" />
<copy_file from="demo.ts" to="sub/dir/demo_copy.ts" />
<git_log count="5" />
<git_blame path="demo.ts" start_line="1" end_line="5" />
<http_request method="POST" url="http://localhost:8080/ping">{"ok":true}</http_request>
<bg_start id="srv" cmd="echo hi" />
<bg_logs id="srv" tail="20" />
<bg_stop id="srv" />
<get_diagnostics />
<update_plan steps="Step A:done|Step B:in_progress" />
<ask_user question="Pick DB?" options="Postgres|SQLite" />
"#;
        let parsed = parse_blindbox_requests(xml).unwrap();
        assert_eq!(parsed.len(), 12);

        // 5. Execute file_info, mkdir, copy_file, get_diagnostics
        std::fs::create_dir_all(ws.join("agent-workspace")).unwrap();
        std::fs::write(ws.join("agent-workspace/ide_diagnostics.json"), "[{\"file\":\"demo.ts\",\"msg\":\"err\"}]").unwrap();
        let exec = fulfill_worker_requests(ws, &parsed[0..3], 32768);
        assert!(exec.contains("FILE_INFO 'demo.ts'"));
        assert!(exec.contains("MKDIR 'sub/dir': created"));
        assert!(exec.contains("COPY_FILE 'demo.ts' -> 'sub/dir/demo_copy.ts'"));
        assert!(ws.join("sub/dir/demo_copy.ts").is_file());
        let diag = read_ide_diagnostics(ws);
        assert!(diag.contains("demo.ts"));
    }

    #[test]
    fn v400_per_turn_dedup_and_skill_cache_key() {
        let dup_xml = r#"<blindbox_request job_id="d1" nonce="nd1">
            <update_plan steps="Step 1:in_progress" />
            <read_skill name="windows-ops" />
            <web_fetch url="https://docs.python.org/3/library/zlib.html" />
            <run_cmd cmd="python --version" />
            <gui_action action="key" keys="Enter" />
            <gui_action action="key" keys="Enter" />
            <read_skill name="windows-ops" />
            <web_fetch url="https://docs.python.org/3/library/zlib.html" />
            <run_cmd cmd="python --version" />
            <update_plan steps="Step 1:done|Step 2:in_progress" />
        </blindbox_request>"#;
        let deduped = parse_blindbox_requests(dup_xml).expect("deduped requests should parse");
        assert_eq!(
            deduped.len(),
            6,
            "Duplicate read_skill/web_fetch/run_cmd/update_plan collapsed, 2x gui_action preserved: {deduped:?}"
        );
        assert!(matches!(
            deduped.last(),
            Some(WorkerContextRequest::UpdatePlan { steps_raw }) if steps_raw.contains("Step 1:done")
        ));
        assert_eq!(
            cache_key_for_request(&WorkerContextRequest::ReadSkill {
                name: "Windows-Ops".into(),
                ref_file: None,
            }),
            Some("SKILL:windows-ops:".to_string())
        );
    }

    #[test]
    fn load_project_memory_includes_agents_md() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        std::fs::write(ws.join("AGENTS.md"), "# Workspace Rules\nAlways use strict types.").unwrap();
        std::fs::write(ws.join(".orbitrules"), "Prefer concise answers.").unwrap();
        let loaded = load_project_memory_context(ws);
        assert!(loaded.contains("[AGENTS.md]"));
        assert!(loaded.contains("Always use strict types."));
        assert!(loaded.contains("[.orbitrules]"));
    }

    #[test]
    fn parse_and_write_artifact_and_rollback_last() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        let xml = r#"
<write_artifact name="implementation_plan.md" title="Refactor Plan" request_approval="true">
# Plan
- Step 1
</write_artifact>
<rollback_last />
"#;
        let reqs = parse_blindbox_requests(xml).unwrap();
        assert_eq!(reqs.len(), 2);
        match &reqs[0] {
            WorkerContextRequest::WriteArtifact { name, title, content, request_approval } => {
                assert_eq!(name, "implementation_plan.md");
                assert_eq!(title, "Refactor Plan");
                assert!(*request_approval);
                assert!(content.contains("- Step 1"));
                let rel = write_workspace_artifact(ws, name, content).unwrap();
                assert_eq!(rel, "agent-workspace/artifacts/implementation_plan.md");
                assert!(ws.join(&rel).is_file());
            }
            other => panic!("expected WriteArtifact, got {other:?}"),
        }
        assert!(matches!(reqs[1], WorkerContextRequest::RollbackLast));

        // Auto-skill discovery (.agent/skills/<name>/SKILL.md)
        let skill_dir = ws.join(".agent").join("skills").join("perf-auditor");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: perf-auditor\ndescription: Audits hot loops and allocations\n---\n# Perf\n",
        )
        .unwrap();
        let mem = load_project_memory_context(ws);
        assert!(mem.contains("[AVAILABLE SKILLS"));
        assert!(mem.contains("perf-auditor"));
        assert!(mem.contains(".agent/skills/perf-auditor/SKILL.md"));

        // v3.5.0 <read_skill name="..." /> loads skill content & blocks path traversal
        let rs_reqs = parse_blindbox_requests(r#"<read_skill name="perf-auditor" /><read_skill name="../secret" />"#).unwrap();
        let rs_out = fulfill_worker_requests(ws, &rs_reqs, 32768);
        assert!(rs_out.contains("SKILL `perf-auditor`") && rs_out.contains("# Perf"), "Got: {rs_out}");
        assert!(rs_out.contains("BLOCKED: invalid skill name"), "Got: {rs_out}");
    }

    #[test]
    fn v380_multi_skill_folder_loader_loads_nested_and_flat_skills_with_hot_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("orbit_data");
        let skills_dir = data_dir.join("skills");
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        // Save/restore BLINDBOX_DATA_DIR safely for this test
        let prev_env = std::env::var("BLINDBOX_DATA_DIR").ok();
        std::env::set_var("BLINDBOX_DATA_DIR", &data_dir);

        // 1) Auto-creates folder + README.txt
        let ensured = ensure_orbit_skills_dir().unwrap();
        assert_eq!(ensured, skills_dir);
        assert!(skills_dir.join("README.txt").is_file());

        // 2) Drop BOTH a nested skill (<slug>/SKILL.md + references/) AND a flat drop-in (<slug>.md)
        let nested_dir = skills_dir.join("rust-unsafe-audit");
        std::fs::create_dir_all(nested_dir.join("references")).unwrap();
        std::fs::write(
            nested_dir.join("SKILL.md"),
            "---\nname: rust-unsafe-audit\ndescription: Audits unsafe Rust blocks and FFI soundness\n---\n# Rust Unsafe Audit\nCheck invariants.\n",
        )
        .unwrap();
        std::fs::write(
            nested_dir.join("references").join("checklist.md"),
            "- Check alignment & aliasing\n",
        )
        .unwrap();
        std::fs::write(
            skills_dir.join("sql-tuning.md"),
            "---\nname: sql-tuning\ndescription: Optimizes slow SQL queries and indexes\n---\n# SQL Tuning\nRun EXPLAIN ANALYZE.\n",
        )
        .unwrap();
        // README.md must be ignored
        std::fs::write(skills_dir.join("README.md"), "# Should be skipped\n").unwrap();

        let cat1 = list_orbit_skills_catalog(Some(&ws));
        assert_eq!(cat1.folder_count, 2, "Expected 2 custom folder skills, got {:?}", cat1.skills);
        assert!(cat1.builtin_count >= 7, "Built-in skills must still be loaded");
        assert!(cat1.skills.iter().any(|s| s.name == "rust-unsafe-audit" && s.source == "folder"));
        assert!(cat1.skills.iter().any(|s| s.name == "sql-tuning" && s.source == "folder"));
        assert!(!cat1.skills.iter().any(|s| s.name.eq_ignore_ascii_case("readme")));

        // 3) Verify <read_skill> reads BOTH nested + ref AND flat .md folder skills
        let reqs = parse_blindbox_requests(
            r#"<read_skill name="rust-unsafe-audit" /><read_skill name="rust-unsafe-audit" ref="checklist.md" /><read_skill name="sql-tuning" />"#,
        )
        .unwrap();
        let out = fulfill_worker_requests(&ws, &reqs, 32768);
        assert!(out.contains("# Rust Unsafe Audit"), "Missing nested skill body: {out}");
        assert!(out.contains("Check alignment & aliasing"), "Missing ref file: {out}");
        assert!(out.contains("# SQL Tuning"), "Missing flat .md skill body: {out}");

        // 4) Hot-reload: drop a 3rd skill overriding a built-in skill by name
        std::fs::write(
            skills_dir.join("code-reviewer.md"),
            "---\nname: code-reviewer\ndescription: Custom team code review checklist\n---\n# Custom Team Review\n",
        )
        .unwrap();
        let cat2 = list_orbit_skills_catalog(Some(&ws));
        assert_eq!(cat2.folder_count, 3);
        assert!(
            cat2.skills
                .iter()
                .any(|s| s.name == "code-reviewer" && s.source == "folder" && s.description.contains("Custom team")),
            "Folder skill should override built-in skill of the same name"
        );

        match prev_env {
            Some(v) => std::env::set_var("BLINDBOX_DATA_DIR", v),
            None => std::env::remove_var("BLINDBOX_DATA_DIR"),
        }
    }

    #[test]
    fn test_v070_checkpoint_chain_single_revert_diffs_and_outline_index() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        std::fs::write(ws.join("app.rs"), "pub fn v1() {}\n").unwrap();

        // Turn 1 edit (creates helper.rs + modifies app.rs)
        let ops1 = parse_blindbox_ops(
            r#"
<file_write path="app.rs" op="update">pub fn v2() {}
pub fn extra() {}
</file_write>
<file_write path="helper.rs" op="create">pub fn help() {}</file_write>
"#,
        )
        .unwrap();
        let rep1 = apply_crud_ops(ws, "job_turn_1", &ops1, &["*".into()], false).unwrap();
        assert_eq!(rep1.backup_id, "job_turn_1");

        // Turn 2 edit (modifies app.rs again)
        let ops2 = parse_blindbox_ops(
            r#"<file_write path="app.rs" op="update">pub fn v3() {}</file_write>"#,
        )
        .unwrap();
        let rep2 = apply_crud_ops(ws, "job_turn_2", &ops2, &["*".into()], false).unwrap();
        assert_eq!(rep2.backup_id, "job_turn_2");

        // A1: inspect_backup_diffs across both turns captures app.rs (earliest backup = v1) and helper.rs (created)
        let diffs = inspect_backup_diffs(ws, &["job_turn_1".into(), "job_turn_2".into()]);
        assert_eq!(diffs.len(), 2);
        let app_diff = diffs.iter().find(|d| d.path == "app.rs").unwrap();
        assert_eq!(app_diff.op, "modified");
        assert!(app_diff.backup_file_abs.is_some());

        // C4: Persistent outline index builds & persists agent-workspace/index.json
        let outline1 = extract_file_outline(ws, "app.rs");
        assert!(outline1.contains("pub fn v3()"));
        assert!(ws.join("agent-workspace").join("index.json").is_file());
        let outline2 = extract_file_outline(ws, "app.rs");
        assert_eq!(outline1, outline2);

        // A1: Single-file revert on helper.rs removes only helper.rs
        rollback_single_file(ws, "job_turn_1", "helper.rs").unwrap();
        assert!(!ws.join("helper.rs").exists());
        assert_eq!(std::fs::read_to_string(ws.join("app.rs")).unwrap(), "pub fn v3() {}");

        // C1: Multi-turn LIFO checkpoint chain rollback restores app.rs all the way back to v1!
        rollback_backup_chain(ws, &["job_turn_1".into(), "job_turn_2".into()]).unwrap();
        assert_eq!(std::fs::read_to_string(ws.join("app.rs")).unwrap(), "pub fn v1() {}\n");
    }

    #[test]
    fn test_v103_xml_entity_unescape_and_gemini_autolink_stripping() {
        let req_xml = r#"
<blindbox_request job_id="j1" nonce="n1">
  <http_request method="GET" url="[http://127.0.0.1:11202/api/health](http://127.0.0.1:11202/api/health)" />
  <run_cmd cmd="node -e &quot;console.log('BG_HELLO_777')&quot; &amp;&amp; curl [http://127.0.0.1:11202/api/health](http://127.0.0.1:11202/api/health)" />
  <bg_start id="srv" cmd="node -e &quot;console.log(&#39;OK&#39;)&quot;" />
</blindbox_request>
"#;
        let reqs = parse_blindbox_requests(req_xml).unwrap();
        assert_eq!(reqs.len(), 3);
        match &reqs[0] {
            WorkerContextRequest::HttpRequest { method, url, .. } => {
                assert_eq!(method, "GET");
                assert_eq!(url, "http://127.0.0.1:11202/api/health");
            }
            other => panic!("expected HttpRequest, got {other:?}"),
        }
        match &reqs[1] {
            WorkerContextRequest::RunCmd { cmd, .. } => {
                assert_eq!(
                    cmd,
                    "node -e \"console.log('BG_HELLO_777')\" && curl http://127.0.0.1:11202/api/health"
                );
            }
            other => panic!("expected RunCmd, got {other:?}"),
        }
        match &reqs[2] {
            WorkerContextRequest::BgStart { id, cmd, .. } => {
                assert_eq!(id, "srv");
                assert_eq!(cmd, "node -e \"console.log('OK')\"");
            }
            other => panic!("expected BgStart, got {other:?}"),
        }

        // v1.0.4: Quote-aware `>` inside attribute values (JS arrow `=>` & shell redirect `>`)
        let arrow_xml = r#"<blindbox_request job_id="j2" nonce="n2"><bg_start id="arrow" cmd="node -e &quot;console.log('HI'); setInterval(()=>{}, 5000)&quot;" /><run_cmd cmd="echo ok > out.txt" /><read_file path="slides.pdf" visual="true" /></blindbox_request>"#;
        let arrow_reqs = parse_blindbox_requests(arrow_xml).unwrap();
        assert_eq!(arrow_reqs.len(), 3);
        match &arrow_reqs[0] {
            WorkerContextRequest::BgStart { id, cmd, .. } => {
                assert_eq!(id, "arrow");
                assert_eq!(cmd, "node -e \"console.log('HI'); setInterval(()=>{}, 5000)\"");
            }
            other => panic!("expected BgStart with intact arrow fn, got {other:?}"),
        }
        match &arrow_reqs[1] {
            WorkerContextRequest::RunCmd { cmd, .. } => {
                assert_eq!(cmd, "echo ok > out.txt");
            }
            other => panic!("expected RunCmd with shell redirect, got {other:?}"),
        }
        match &arrow_reqs[2] {
            WorkerContextRequest::ReadFile { path, visual, .. } => {
                assert_eq!(path, "slides.pdf");
                assert!(*visual, "expected visual=true");
            }
            other => panic!("expected ReadFile with visual=true, got {other:?}"),
        }
    }

    #[test]
    fn test_v090_lsp_repo_map_zero_turn_verify_gate_and_activity() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();

        // Create a >8KB Lua source file so P2 Zero-Turn bundle & X2 Semantic Repo Map activate
        let mut big_lua = String::from("local function initCore()\n  return true\nend\n");
        for i in 0..320 {
            big_lua.push_str(&format!("local x_{i} = \"padding line for zero turn test\"\n"));
        }
        big_lua.push_str("local function renderVfx()\n  return initCore()\nend\n");
        std::fs::write(ws.join("big.lua"), &big_lua).unwrap();
        std::fs::write(ws.join("script.js"), "function greet() { return 42; }\n").unwrap();

        // 1. Parse <lsp_definition> and <lsp_references>
        let xml = r#"<lsp_definition path="big.lua" line="325" col="10" /><lsp_references path="big.lua" line="1" col="16" />"#;
        let reqs = parse_blindbox_requests(xml).unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(matches!(reqs[0], WorkerContextRequest::LspDefinition { line: 325, col: 10, .. }));
        assert!(matches!(reqs[1], WorkerContextRequest::LspReferences { line: 1, col: 16, .. }));

        // 2. F1 describe_tool_activity
        let act0 = describe_tool_activity(&reqs[0]).unwrap();
        assert_eq!(act0["kind"], "lsp");
        assert!(act0["label"].as_str().unwrap().contains("big.lua:325"));

        // 3. P2 Zero-Turn Outline Pre-Injection
        let bundle = build_zero_turn_file_bundle(ws, &["big.lua".to_string()], 6000);
        assert!(bundle.contains("[PRE-LOADED FILE OUTLINES"));
        assert!(bundle.contains("initCore"));
        assert!(bundle.contains("renderVfx"));

        // 4. X2 Semantic Repo Map
        let rmap = build_semantic_repo_map(ws, 10, 3000);
        assert!(rmap.contains("[REPO SYMBOL MAP]"));
        assert!(rmap.contains("big.lua"));
        assert!(rmap.contains("initCore"));

        // 5. X1 Auto-Verify detection & live LSP diagnostics filter
        let vcmd = auto_detect_quick_verify_cmd(ws, &["+ script.js".to_string()]).unwrap();
        assert!(vcmd.contains("node --check"));
        std::fs::create_dir_all(ws.join("agent-workspace")).unwrap();
        std::fs::write(
            ws.join("agent-workspace").join("ide_diagnostics.json"),
            r#"[{"file":"script.js","line":1,"severity":"error","message":"Unexpected token"},{"file":"other.js","line":2,"severity":"error","message":"Ignored"}]"#,
        )
        .unwrap();
        let errs = read_ide_error_diagnostics_for_files(ws, &["~ script.js".to_string()]);
        assert_eq!(errs.len(), 1);
        assert!(errs[0].contains("Unexpected token"));

        // 6. F3 Command Safety Gate
        assert!(is_risky_shell_command_for_gate("git reset --hard HEAD~1").is_some());
        assert!(is_risky_shell_command_for_gate("Remove-Item -Recurse ./build").is_some());
        assert!(is_risky_shell_command_for_gate("cargo test --quiet").is_none());
    }

    #[test]
    fn test_v107_pc_automation_xml_parsing_and_activity() {
        let xml = r#"
<desktop_windows />
<screenshot window="Code" region="10,20,800,600" scale="0.5" />
<open_app target="notepad.exe" args="notes.txt" />
<gui_action action="click" x="420" y="310" window="Notepad" />
<gui_action action="type" text="Xin chÃ o Orbit" />
<clipboard_get />
<clipboard_set text="hello world" />
"#;
        let reqs = parse_blindbox_requests(xml).unwrap();
        assert_eq!(reqs.len(), 7);
        assert!(matches!(reqs[0], WorkerContextRequest::DesktopWindows));
        assert!(matches!(&reqs[1], WorkerContextRequest::Screenshot { window: Some(w), region: Some((10, 20, 800, 600)), scale_pct: Some(50), .. } if w == "Code"));
        assert!(matches!(&reqs[2], WorkerContextRequest::OpenApp { target, args: Some(a) } if target == "notepad.exe" && a == "notes.txt"));
        assert!(matches!(&reqs[3], WorkerContextRequest::GuiAction { action, x: Some(420), y: Some(310), window: Some(w), .. } if action == "click" && w == "Notepad"));
        assert!(matches!(&reqs[4], WorkerContextRequest::GuiAction { action, text: Some(t), .. } if action == "type" && t == "Xin chÃ o Orbit"));
        assert!(matches!(reqs[5], WorkerContextRequest::ClipboardGet));
        assert!(matches!(&reqs[6], WorkerContextRequest::ClipboardSet { text } if text == "hello world"));

        let act = describe_tool_activity(&reqs[1]).unwrap();
        assert_eq!(act["kind"], "pc");
        assert!(act["label"].as_str().unwrap().contains("Code"));
    }

    #[test]
    fn test_v110_indent_fuzzy_patch_and_multiline_hint() {
        let src = "function outer() {\n    const a = 1;\n    const b = 2;\n    return a + b;\n}\n";
        // Search block has wrong indentation (0 spaces instead of 4), should auto-heal & preserve 4 spaces!
        let hunks = vec![PatchHunk {
            search: "const a = 1;\nconst b = 2;".to_string(),
            replace: "const a = 10;\nconst b = 20;".to_string(),
        }];
        let patched = apply_patch_hunks_in_memory("demo.js", src, &hunks).unwrap();
        assert!(patched.contains("    const a = 10;\n    const b = 20;"), "got: {patched}");

        // When patch truly mismatches line 1, multi-line similarity hint should still point to line 2-4!
        let bad = vec![PatchHunk {
            search: "totally_missing_line();\nconst b = 2;\nreturn a + b;".to_string(),
            replace: "const b = 99;".to_string(),
        }];
        let err = apply_patch_hunks_in_memory("demo.js", src, &bad).unwrap_err();
        assert!(err.contains("Closest lines in 'demo.js':"), "err: {err}");
        assert!(err.contains("const b = 2;"), "err: {err}");
    }

    #[tokio::test]
    async fn test_v114_smart_file_reading_tiers_and_json_schema() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();

        // Tier 1: Small file (<= 16 KB) -> [COMPLETE FILE] with line numbers
        let small = ws.join("config.lua");
        std::fs::write(&small, "local A = 1\nlocal B = 2\n").unwrap();
        let small_prev =
            build_smart_turn0_file_preview(&small, "config.lua", std::fs::metadata(&small).unwrap().len())
                .unwrap();
        assert!(small_prev.contains("[COMPLETE FILE: 'config.lua'"), "got: {small_prev}");
        assert!(small_prev.contains("1: local A = 1"), "got: {small_prev}");

        // Tier 2: Large JSON (> 24 KB) -> [JSON SCHEMA MAP] in both Turn-0 preview and bare <read_file>
        let mut items = Vec::new();
        for i in 0..450 {
            items.push(serde_json::json!({
                "id": i,
                "name": format!("Item_{i}_with_padding_payload_for_size"),
                "price": i * 100
            }));
        }
        let big_json_val = serde_json::json!({
            "GameId": 994732206,
            "Remotes": { "Auction": "ReplicatedStorage.Remotes.Auction", "Buy": "BuyRemote" },
            "Items": items
        });
        let big_json_path = ws.join("data.json");
        std::fs::write(&big_json_path, serde_json::to_string_pretty(&big_json_val).unwrap()).unwrap();
        let big_json_len = std::fs::metadata(&big_json_path).unwrap().len();
        assert!(big_json_len > 24 * 1024);

        let json_prev = build_smart_turn0_file_preview(&big_json_path, "data.json", big_json_len).unwrap();
        assert!(json_prev.contains("[JSON SCHEMA MAP: 'data.json'"), "got: {json_prev}");
        assert!(json_prev.contains("\"Remotes\""), "got: {json_prev}");
        assert!(json_prev.contains("Array[450]"), "got: {json_prev}");
        assert!(json_prev.len() < 6500, "JSON preview should stay compact, got {} bytes", json_prev.len());

        // Bare <read_file path="data.json" /> returns SMART JSON SCHEMA instead of 24 KB raw dump
        let reqs = vec![WorkerContextRequest::ReadFile {
            path: "data.json".into(),
            start_line: None,
            end_line: None,
            ranges: None,
            byte_offset: None,
            max_bytes: None,
            tail_lines: None,
            symbol: None,
            visual: false,
        }];
        let mut cache = std::collections::HashMap::new();
        let read_out = fulfill_worker_requests_with_cache(ws, &reqs, false, 32768, &mut cache, 1)
            .await
            .text;
        assert!(read_out.contains("SMART JSON SCHEMA + HEAD"), "got: {read_out}");
        assert!(read_out.contains("Array[450]"), "got: {read_out}");

        // Tier 1b (v1.1.5): Medium 40 KB code script (<= 80 KB) -> [COMPLETE FILE] right on Turn 1!
        let mut med_script = String::from("-- === MED ===\nlocal function hello()\n  return 1\nend\n");
        for i in 0..550 {
            med_script.push_str(&format!("local med_{i} = \"medium script line padding content {i} for test\"\n"));
        }
        let med_txt = ws.join("med.lua");
        std::fs::write(&med_txt, &med_script).unwrap();
        let med_len = std::fs::metadata(&med_txt).unwrap().len();
        assert!(med_len > 25 * 1024 && med_len < 80 * 1024);
        let med_prev = build_smart_turn0_file_preview(&med_txt, "med.lua", med_len).unwrap();
        assert!(med_prev.contains("[COMPLETE FILE: 'med.lua'"), "got: {}", &med_prev[..med_prev.len().min(200)]);

        // Tier 3: Large .txt script (> 80 KB) -> [SMART FILE MANIFEST] capturing Lua section banners & assigned fns
        let mut script = String::from("-- === CORE CONFIG ===\nlocal CFG = {}\nlocal function initHub()\nend\nHub.BuildUI = function()\nend\n");
        for i in 0..1600 {
            script.push_str(&format!("local row_{i} = \"padding line content number {i} for large file test\"\n"));
        }
        let big_txt = ws.join("message.txt");
        std::fs::write(&big_txt, &script).unwrap();
        let txt_len = std::fs::metadata(&big_txt).unwrap().len();
        assert!(txt_len > 80 * 1024);
        let txt_prev = build_smart_turn0_file_preview(&big_txt, "message.txt", txt_len).unwrap();
        assert!(txt_prev.contains("[SMART FILE MANIFEST: 'message.txt'"), "got: {txt_prev}");
        assert!(txt_prev.contains("-- === CORE CONFIG ==="), "got: {txt_prev}");
        assert!(txt_prev.contains("local function initHub()"), "got: {txt_prev}");
        assert!(txt_prev.contains("Hub.BuildUI = function()"), "got: {txt_prev}");
        assert!(txt_prev.len() < 5500, "Manifest should stay compact, got {} bytes", txt_prev.len());
    }

    #[tokio::test]
    async fn test_v115_surgical_multirange_symbol_replace_lines_query_data_and_spill() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();

        // 1. Multi-Range Surgical Read + Full-Symbol Body detection (Lua `function ... end`)
        let lua_src = "\
-- header
local A = 1
local function calcScore(x)
    if x > 10 then
        return x * 2
    end
    return x + 1
end
local B = 2
local function secondFn()
    return calcScore(5)
end
";
        std::fs::write(ws.join("game.lua"), lua_src).unwrap();

        let mr_xml = r#"<blindbox_request job_id="j1" nonce="n1"><read_file path="game.lua" ranges="1-2,10-12" /><read_file path="game.lua" symbol="calcScore" /><grep_search query="calcScore" path="game.lua" context_lines="1" /></blindbox_request>"#;
        let reqs = parse_blindbox_requests(mr_xml).unwrap();
        assert_eq!(reqs.len(), 3);
        let act0 = describe_tool_activity(&reqs[0]).unwrap();
        assert_eq!(act0["label"], "Analyzed game.lua#L1-L2, L10-L12");
        assert_eq!(act0["line"], 1);

        let mut cache = std::collections::HashMap::new();
        let out = fulfill_worker_requests_with_cache(ws, &reqs, false, 32768, &mut cache, 1)
            .await
            .text;
        assert!(out.contains("ANALYZED: game.lua#L1-L2"), "out: {out}");
        assert!(out.contains("ANALYZED: game.lua#L10-L12"), "out: {out}");
        assert!(out.contains("8: end"), "symbol read must capture exact closing end of calcScore: {out}");
        assert!(out.contains("game.lua#L11 [in secondFn]:"), "grep must include enclosing symbol: {out}");

        // 2. Bottom-Up <replace_lines> with anchor_start auto-heal
        let ops_xml = r#"<replace_lines path="game.lua" start_line="2" end_line="2" anchor_start="local A">local A = 42</replace_lines><replace_lines path="game.lua" start_line="9" end_line="9" anchor_start="local B">local B = 99
local C = 100</replace_lines>"#;
        let ops = parse_blindbox_ops(ops_xml).unwrap();
        assert_eq!(ops.len(), 2);
        let rep = apply_crud_ops(ws, "job_rl_1", &ops, &["**".into()], false).unwrap();
        assert_eq!(rep.patched.len(), 2);
        let updated = std::fs::read_to_string(ws.join("game.lua")).unwrap();
        assert!(updated.contains("local A = 42\n"), "updated: {updated}");
        assert!(updated.contains("local B = 99\nlocal C = 100\n"), "updated: {updated}");

        // 3. <query_data> json_path, json_search, csv_stats, csv_filter, stream_filter
        std::fs::write(
            ws.join("data.json"),
            r#"{"Remotes":{"Auction":{"Bid":"BidRemote","Buy":"BuyRemote"}},"Items":[{"id":1,"name":"Sword"},{"id":2,"name":"Bow"}]}"#,
        )
        .unwrap();
        std::fs::write(ws.join("sales.csv"), "id,region,amount\n1,VN,500\n2,US,300\n3,VN,800\n").unwrap();
        let q_xml = r#"<blindbox_request job_id="j2" nonce="n2"><query_data path="data.json" mode="json_path" expr="Remotes.Auction" /><query_data path="data.json" mode="json_search" query="Sword" /><query_data path="sales.csv" mode="csv_filter" query="region=VN" /></blindbox_request>"#;
        let q_reqs = parse_blindbox_requests(q_xml).unwrap();
        let q_out = fulfill_worker_requests_with_cache(ws, &q_reqs, false, 32768, &mut cache, 2)
            .await
            .text;
        assert!(q_out.contains("BidRemote"), "json_path failed: {q_out}");
        assert!(q_out.contains("Items[0].name = \"Sword\""), "json_search failed: {q_out}");
        assert!(q_out.contains("2/3 matched"), "csv_filter failed: {q_out}");

        // 4. Spill-to-Disk for > 28 KB output
        let huge_log = format!(
            "START\n{}\nerror: CRITICAL_BOOM_777\n{}\nEND\n",
            "ok line\n".repeat(900),
            "more verbose output line here\n".repeat(1200)
        );
        let spilled = spill_long_tool_output(ws, "test_cmd", &huge_log);
        assert!(spilled.len() < 4500, "spilled output must stay compact, got {}", spilled.len());
        assert!(spilled.contains("CRITICAL_BOOM_777"), "must preserve key error line: {spilled}");
        assert!(spilled.contains("agent-workspace/tool_outputs/test_cmd_"), "must point to saved file: {spilled}");
        let spill_dir = ws.join("agent-workspace").join("tool_outputs");
        let spill_fname = std::fs::read_dir(&spill_dir).unwrap().next().unwrap().unwrap().file_name().to_string_lossy().to_string();
        let spill_rel = format!("agent-workspace/tool_outputs/{spill_fname}");
        let read_reqs = parse_blindbox_requests(&format!("<read_file path=\"{spill_rel}\" start_line=\"895\" end_line=\"915\" /><read_file path=\"agent-workspace/backups/secret.txt\" />")).unwrap();
        let read_out = fulfill_worker_requests(ws, &read_reqs, 65536);
        assert!(read_out.contains("CRITICAL_BOOM_777"), "read_file must read spilled tool_outputs: {read_out}");
        assert!(read_out.contains("sensitive/reserved path blocked"), "backups must stay blocked: {read_out}");
    }

    #[tokio::test]
    async fn test_v120_antigravity_tools_json_scanner_luau_verify_and_playbooks() {
        let dir = TempDir::new().unwrap();
        let ws = dir.path();

        // 1. Full Top-Level JSON Scanner must see late sections even after 100+ KB of early keys!
        let mut big_json = String::from("{\n  \"Metadata\": {\n");
        for i in 0..3500 {
            big_json.push_str(&format!("    \"k{i}\": \"value_{i}_padding_text_for_size\",\n"));
        }
        big_json.push_str("    \"last\": true\n  },\n");
        big_json.push_str("  \"DecompiledScriptsRepository\": {\n    \"ReplicatedStorage.Shared.Auction\": \"return { ListFee = 0.05 }\"\n  },\n");
        big_json.push_str("  \"GameHierarchyTree\": {\n    \"Workspace\": {}\n  }\n}\n");
        let big_path = ws.join("big_dump.json");
        std::fs::write(&big_path, &big_json).unwrap();
        let map = extract_large_json_keys_streaming(&big_path, "big_dump.json", big_json.len() as u64, 4000).unwrap();
        assert!(map.contains("\"Metadata\""), "missing Metadata: {map}");
        assert!(
            map.contains("\"DecompiledScriptsRepository\""),
            "must NOT stop early and miss late top-level keys! map:\n{map}"
        );
        assert!(map.contains("\"GameHierarchyTree\""), "missing GameHierarchyTree: {map}");

        // 2. Built-in Luau syntax verifier (supports Luau inline ternary & catches missing `end`)
        let valid_lua = r#"
local function calc(x)
    local label = if x > 0 then "pos" else "neg"
    if x > 10 then
        return label .. "!"
    end
    return label
end
"#;
        std::fs::write(ws.join("valid.lua"), valid_lua).unwrap();
        let ok_rep = verify_file_syntax_builtin(ws, "valid.lua").unwrap();
        assert!(ok_rep.passed, "valid Luau with inline ternary must pass: {:?}", ok_rep);

        let broken_lua = "local function oops(x)\n    if x > 0 then\n        return x\nend\n";
        std::fs::write(ws.join("broken.lua"), broken_lua).unwrap();
        let bad_rep = verify_file_syntax_builtin(ws, "broken.lua").unwrap();
        assert!(!bad_rep.passed, "missing end must fail built-in syntax check");
        assert!(bad_rep.detail.contains("Missing 1 closing"), "detail: {}", bad_rep.detail);

        // 3. Parse & execute <syntax_check>, <audit_file>, <save_playbook>, <read_playbooks>
        let xml = r#"<blindbox_request job_id="j9" nonce="n9">
            <syntax_check path="valid.lua" />
            <audit_file path="valid.lua" query="Color3.fromRGB" expect_zero="true" />
            <save_playbook category="ui" title="Check Legacy RGBs">Always grep old RGB values before finishing UI redesign.</save_playbook>
            <read_playbooks category="ui" />
        </blindbox_request>"#;
        let reqs = parse_blindbox_requests(xml).unwrap();
        assert_eq!(reqs.len(), 4);
        let mut cache = std::collections::HashMap::new();
        let out = fulfill_worker_requests_with_cache(ws, &reqs, false, 32768, &mut cache, 1)
            .await
            .text;
        assert!(out.contains("SYNTAX_CHECK 'valid.lua' [luau] => PASS"), "out: {out}");
        assert!(out.contains("PASS (0 remaining)"), "out: {out}");
        assert!(out.contains("PLAYBOOK SAVED [ui]"), "out: {out}");
        assert!(out.contains("Check Legacy RGBs"), "out: {out}");

        // 4. Task-scoped repo map pruning
        assert!(should_prune_repo_map_for_targets(&["message.txt".into(), "data.json".into()]));
        assert!(!should_prune_repo_map_for_targets(&["daemon/src/broker/mod.rs".into()]));

        // 5. v1.3.0 <batch_replace>, Simple Q&A clean prompt, and Local Auto-Scout
        let theme_lua = "local a = Color3.fromRGB(24, 27, 36)\nlocal b = Color3.fromRGB(24, 27, 36)\nlocal c = Color3.fromRGB(56, 132, 244)\n";
        std::fs::write(ws.join("ui.lua"), theme_lua).unwrap();
        let br_xml = r#"<batch_replace path="ui.lua"><sub from="Color3.fromRGB(24, 27, 36)" to="Theme.Surface" /><sub from="Color3.fromRGB(56, 132, 244)" to="Theme.Accent" /></batch_replace>"#;
        let br_ops = parse_blindbox_ops(br_xml).unwrap();
        assert_eq!(br_ops.len(), 1);
        let br_rep = apply_crud_ops(ws, "job_br_1", &br_ops, &["**".into()], false).unwrap();
        assert_eq!(br_rep.patched.len(), 1);
        let ui_after = std::fs::read_to_string(ws.join("ui.lua")).unwrap();
        assert!(!ui_after.contains("Color3.fromRGB"), "all colors must be replaced: {ui_after}");
        assert_eq!(ui_after.matches("Theme.Surface").count(), 2);

        assert!(is_simple_qa_prompt("đọc file janus rồi cho tôi biết file đó là cái gì"));
        assert!(!is_simple_qa_prompt("đọc file message và data rồi nâng cấp tính năng và thiết kế lại giao diện"));
        assert!(select_antigravity_playbooks(ws, "đọc file janus rồi cho tôi biết file đó là cái gì", &[]).is_empty());
        assert!(is_simple_qa_prompt("Kiểm tra nhanh git log, không chỉnh sửa bất kỳ file nào."));
    }

    #[tokio::test]
    async fn test_v140_tool_help_code_skeleton_and_predictive_prefetch() {
        let dir = TempDir::new().unwrap();
        let ws = dir.path();

        // 1. <tool_help group="..." /> parsing & lazy group docs
        let xml = r#"<blindbox_request job_id="j14" nonce="n14">
            <tool_help group="git" />
            <tool_help group="all" />
        </blindbox_request>"#;
        let reqs = parse_blindbox_requests(xml).unwrap();
        assert_eq!(reqs.len(), 2);
        let mut cache = std::collections::HashMap::new();
        let out = fulfill_worker_requests_with_cache(ws, &reqs, false, 32768, &mut cache, 1)
            .await
            .text;
        assert!(out.contains("TOOL_HELP [git]"), "missing git tool_help: {out}");
        assert!(out.contains("<git_diff"), "missing git_diff syntax: {out}");
        assert!(out.contains("TOOL_HELP [all]"), "missing all tool_help: {out}");

        // 2. Code Skeleton Compression for large (85KB+) non-minified code files
        let mut big_lua = String::from("-- Config Header\nlocal CFG = { Rate = 10 }\n\n");
        for i in 0..600 {
            big_lua.push_str(&format!(
                "local function handler_{i}(player, payload)\n    local x = payload and payload.v or {i}\n    local y = string.rep(\"padding_line_data_for_size_check_{i}_\", 8)\n    return x, y\nend\n\n"
            ));
        }
        assert!(big_lua.len() > 85_000, "fixture should exceed 85KB");
        let big_lua_path = ws.join("big_script.lua");
        std::fs::write(&big_lua_path, &big_lua).unwrap();
        let skel = build_code_skeleton(&big_lua_path, "big_script.lua", 16_000)
            .expect("skeleton should be generated for 85KB+ code file");
        assert!(skel.contains("CODE SKELETON"), "missing skeleton banner: {skel}");
        assert!(skel.contains("local function handler_0"), "missing early symbol");
        assert!(skel.len() <= 17_500, "skeleton must stay compact (~16KB), got {}", skel.len());

        // 3. Read-Only Predictive Pre-Fetch (LSP red errors when user mentions bug/error)
        let diag_dir = ws.join("agent-workspace");
        std::fs::create_dir_all(&diag_dir).unwrap();
        std::fs::write(ws.join("broken_app.ts"), "const a = 1;\nconst b: number = \"oops\";\nconsole.log(a, b);\n").unwrap();
        std::fs::write(
            diag_dir.join("ide_diagnostics.json"),
            r#"[{"severity":"error","file":"broken_app.ts","line":2,"message":"Type 'string' is not assignable to type 'number'."}]"#,
        )
        .unwrap();
        let prefetch_bug = build_predictive_prefetch_context(ws, "hãy fix lỗi đỏ trong project giúp tôi");
        assert!(prefetch_bug.contains("PRE-FETCHED IDE RED ERRORS"), "must attach read-only LSP errors: {prefetch_bug}");
        assert!(prefetch_bug.contains("broken_app.ts#L2"), "must include exact file#line: {prefetch_bug}");
        // Non-error prompt should NOT blindly dump diagnostics
        let prefetch_plain = build_predictive_prefetch_context(ws, "giới thiệu tổng quan kiến trúc dự án");
        assert!(prefetch_plain.is_empty(), "plain overview prompt should not trigger bug pre-fetch: {prefetch_plain}");

        // 4. v1.4.1: Follow-up Q&A containing [RECENT CONVERSATION] ("Blox Fruits") & "tự đổi phe ... không?"
        // must classify as simple Q&A and NEVER trigger UI-redesign playbooks!
        let follow_qa = "[RECENT CONVERSATION]\nUser: đọc file janus\nAssistant: Script treo máy Blox Fruits UI mobile.\n\n[USER PROMPT]\nủa thế nó có tự đổi phe với tự chống văng game không? chỗ nào trong code làm cái đó";
        assert!(is_simple_qa_prompt(follow_qa), "follow-up Q&A must be detected as simple Q&A");
        assert!(
            select_antigravity_playbooks(ws, follow_qa, &["JanusMonitorBot.lua".into()]).is_empty(),
            "follow-up Q&A must NOT inject UI redesign playbook!"
        );
        let real_edit = "[RECENT CONVERSATION]\nUser: đọc file janus\n\n[USER PROMPT]\nsửa mặc định lên 24 fps đi với đổi từ 14 tiếng xuống 12 tiếng";
        assert!(!is_simple_qa_prompt(real_edit), "casual edit request must NOT be misclassified as simple Q&A");

        // 5. v3.8.0: Turn 1 [WORKSPACE]...[REQUEST]...[MATCHED WORKSPACE FILES] must inspect ONLY [REQUEST],
        // never workspace filenames like fix_bug.py / error_handler.rs!
        let turn1_qa = "[WORKSPACE]\nfix_bug.py\nerror_handler.rs\nui_redesign.tsx\n\n[REQUEST]\ngiải thích kiến trúc thư mục này\n\n[MATCHED WORKSPACE FILES]\n- fix_bug.py";
        assert!(is_simple_qa_prompt(turn1_qa), "Turn 1 [REQUEST] Q&A must ignore [WORKSPACE]/[MATCHED WORKSPACE FILES]");
        assert!(select_antigravity_playbooks(ws, turn1_qa, &[]).is_empty(), "Turn 1 Q&A must not inject engineering playbook");
        assert!(build_predictive_prefetch_context(ws, turn1_qa).is_empty(), "Turn 1 Q&A must not trigger error prefetch from workspace filenames");
    }

    #[test]
    fn test_v390_katex_shell_pipe_corruption_repaired_in_run_cmd_and_powershell_script() {
        let xml = r#"<blindbox_request job_id="j_kt" nonce="bbx_kt">
<run_cmd cmd="Get-ChildItem $env:TEMP \vert{} Select-Object Name; Write-Output $LASTEXITCODE" />
<run_script lang="powershell">Get-ChildItem $env:TEMP \vert Select-Object Name; $x = \_foo; Write-Output $LASTEXITCODE</run_script>
</blindbox_request>"#;
        let reqs = parse_blindbox_requests(xml).unwrap();
        assert_eq!(reqs.len(), 2);
        match &reqs[0] {
            WorkerContextRequest::RunCmd { cmd, .. } => {
                assert!(cmd.contains("| Select-Object"), "run_cmd pipe not repaired: {cmd}");
                assert!(!cmd.contains("\\vert"), "raw \\vert remained: {cmd}");
            }
            other => panic!("Expected RunCmd, got {other:?}"),
        }
        match &reqs[1] {
            WorkerContextRequest::RunScript { code, .. } => {
                assert!(code.contains("| Select-Object"), "run_script pipe not repaired: {code}");
                assert!(code.contains("_foo"), "escaped underscore not repaired: {code}");
                assert!(!code.contains("\\vert"), "raw \\vert remained: {code}");
            }
            other => panic!("Expected RunScript, got {other:?}"),
        }
    }

    #[test]
    fn test_v390_smart_activity_labels_narration_and_quality_self_audit() {
        let tmp = tempfile::TempDir::new().unwrap();
        let ws = tmp.path();

        let abs_overview = ws.join("OVERVIEW.md").to_string_lossy().to_string();
        let r_read = WorkerContextRequest::ReadFile {
            path: abs_overview.clone(),
            start_line: Some(1),
            end_line: Some(200),
            byte_offset: None,
            max_bytes: None,
            ranges: None,
            symbol: None,
            tail_lines: None,
            visual: false,
        };
        let act_read = describe_tool_activity_in_ws(&r_read, Some(ws)).unwrap();
        assert_eq!(act_read["label"].as_str(), Some("Analyzed OVERVIEW.md#L1-L200"));
        assert_eq!(act_read["file"].as_str(), Some(abs_overview.as_str()));

        let r_py = WorkerContextRequest::RunScript {
            lang: "python".into(),
            code: "import urllib.request, os\ndata = os.urandom(65536)\nurllib.request.urlopen('http://127.0.0.1:8765/api/analyze?path=C:\\Windows\\win.ini')".into(),
            timeout_sec: None,
        };
        let act_py = describe_tool_activity_in_ws(&r_py, Some(ws)).unwrap();
        assert!(
            act_py["label"].as_str().unwrap().contains("HTTP, anti-mock & security probes"),
            "got: {:?}",
            act_py
        );
        assert!(act_py["detail"].as_str().unwrap().contains("urllib.request"));

        let narr_vi = summarize_turn_narration(&[r_read, r_py], ws, "Vietnamese (Tiếng Việt)");
        assert!(narr_vi.contains("OVERVIEW.md") && narr_vi.contains("script"), "got: {narr_vi}");

        std::fs::write(
            ws.join("server.py"),
            "from http.server import BaseHTTPRequestHandler\nfrom urllib.parse import parse_qs\nfrom pathlib import Path\ndef analyze(p): return Path(p).read_bytes()\n",
        )
        .unwrap();
        std::fs::write(
            ws.join("test_app.py"),
            "def test_one(): pass\ndef test_two(): pass\n",
        )
        .unwrap();
        std::fs::write(
            ws.join("index.html"),
            "<script>const I18N = { vi: { a: '1', b: '2', c: '3', d: '4' }, en: { a: '1', b: '2', c: '3', d: '4' } };</script>",
        )
        .unwrap();
        std::fs::write(
            ws.join("OVERVIEW.md"),
            "| `security-auditor` | Local safety | bind 127.0.0.1 | APPLIED |\n",
        )
        .unwrap();

        let findings = audit_applied_files_quality(
            ws,
            &[
                "+ server.py".into(),
                "+ test_app.py".into(),
                "+ index.html".into(),
                "+ OVERVIEW.md".into(),
            ],
            "Build local server with EN/VI UI and unit tests",
            &[],
        );
        let joined = findings.join("\n");
        assert!(joined.contains("Path Traversal"), "Missing path traversal finding: {joined}");
        assert!(joined.contains("Unbounded RAM Read"), "Missing unbounded read finding: {joined}");
        assert!(joined.contains("Shallow i18n"), "Missing shallow i18n finding: {joined}");
        assert!(joined.contains("Insufficient Unit Tests"), "Missing unit test count finding: {joined}");
        assert!(joined.contains("Honest Skill Inventory"), "Missing rubber-stamp finding: {joined}");

        std::fs::write(
            ws.join("server.py"),
            "from http.server import BaseHTTPRequestHandler\nfrom urllib.parse import parse_qs\nfrom pathlib import Path\nMAX_FILE_SIZE = 16*1024*1024\ndef analyze(p):\n  r = Path(p).resolve()\n  if not r.is_relative_to(BASE_DIR): return None\n  if r.stat().st_size > MAX_FILE_SIZE: return None\n  return r.read_bytes()\n",
        )
        .unwrap();
        std::fs::write(
            ws.join("test_app.py"),
            "def test_one(): pass\ndef test_two(): pass\ndef test_three(): pass\n",
        )
        .unwrap();
        let clean_findings = audit_applied_files_quality(
            ws,
            &["+ server.py".into(), "+ test_app.py".into()],
            "Build local server with unit tests",
            &["Ran unittest: OK".into()],
        );
        assert!(clean_findings.is_empty(), "Hardened server + 3 tests must pass cleanly, got: {:?}", clean_findings);
    }

    #[test]
    fn test_v380_run_script_xml_entity_unescape_and_cdata() {
        let xml = r#"<blindbox_request job_id="j1" nonce="n1">
<run_script lang="powershell">
&amp; python -m unittest discover -v 2&gt;&amp;1 | ForEach-Object { $_ }
</run_script>
<run_script lang="python">
tokens = ['&lt;svg', 'fetch(']
if **name** == '**main**':
    print(len(tokens) &gt; 0 &amp;&amp; True)
</run_script>
<run_script lang="python"><![CDATA[
raw_html = "&lt;kept-verbatim&gt;"
print(raw_html)
]]></run_script>
</blindbox_request>"#;
        let reqs = parse_blindbox_requests(xml).expect("run_script requests should parse");
        assert_eq!(reqs.len(), 3);
        match &reqs[0] {
            WorkerContextRequest::RunScript { lang, code, .. } => {
                assert_eq!(lang, "powershell");
                assert!(code.contains("& python -m unittest discover -v 2>&1"), "got: {code}");
                assert!(!code.contains("&amp;") && !code.contains("&gt;"), "got: {code}");
            }
            other => panic!("expected RunScript ps1, got {other:?}"),
        }
        match &reqs[1] {
            WorkerContextRequest::RunScript { lang, code, .. } => {
                assert_eq!(lang, "python");
                assert!(code.contains("'<svg'"), "got: {code}");
                assert!(code.contains("if __name__ == '__main__':"), "got: {code}");
                assert!(code.contains("> 0 && True"), "got: {code}");
            }
            other => panic!("expected RunScript python, got {other:?}"),
        }
        match &reqs[2] {
            WorkerContextRequest::RunScript { lang, code, .. } => {
                assert_eq!(lang, "python");
                assert!(code.contains("\"&lt;kept-verbatim&gt;\""), "CDATA must remain verbatim, got: {code}");
            }
            other => panic!("expected RunScript python CDATA, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_v380_external_read_file_and_python_utf8_script() {
        let ws_dir = TempDir::new().unwrap();
        let ext_dir = TempDir::new().unwrap();
        let ext_ok = ext_dir.path().join("OVERVIEW.md");
        let ext_env = ext_dir.path().join(".env");
        std::fs::write(&ext_ok, "# Tổng quan & Kiểm kê Kỹ năng\nline2\n").unwrap();
        std::fs::write(&ext_env, "SECRET=topsecret\n").unwrap();

        let ok_str = strip_win_verbatim_path(&ext_ok).to_string_lossy().to_string();
        let env_str = strip_win_verbatim_path(&ext_env).to_string_lossy().to_string();

        // 1. With allow_shell=false, external absolute read_file stays blocked
        let reqs = vec![WorkerContextRequest::ReadFile {
            path: ok_str.clone(),
            start_line: None,
            end_line: None,
            ranges: None,
            byte_offset: None,
            max_bytes: None,
            tail_lines: None,
            symbol: None,
            visual: false,
        }];
        let mut cache1 = std::collections::HashMap::new();
        let denied = fulfill_worker_requests_with_cache(ws_dir.path(), &reqs, false, 32768, &mut cache1, 1)
            .await
            .text;
        assert!(denied.contains("forbidden"), "expected forbidden when allow_shell=false, got: {denied}");

        // 2. With allow_shell=true, safe external file reads cleanly while .env stays blocked
        let reqs2 = vec![
            WorkerContextRequest::ReadFile {
                path: ok_str.clone(),
                start_line: None,
                end_line: None,
                ranges: None,
                byte_offset: None,
                max_bytes: None,
                tail_lines: None,
                symbol: None,
                visual: false,
            },
            WorkerContextRequest::ReadFile {
                path: env_str,
                start_line: None,
                end_line: None,
                ranges: None,
                byte_offset: None,
                max_bytes: None,
                tail_lines: None,
                symbol: None,
                visual: false,
            },
        ];
        let mut cache2 = std::collections::HashMap::new();
        let allowed = fulfill_worker_requests_with_cache(ws_dir.path(), &reqs2, true, 32768, &mut cache2, 1)
            .await
            .text;
        assert!(allowed.contains("Tổng quan & Kiểm kê Kỹ năng"), "expected external file text, got: {allowed}");
        assert!(allowed.contains("sensitive system/credential path blocked"), "expected .env blocked, got: {allowed}");
        assert!(!allowed.contains("topsecret"), "secret must never leak");

        // 3. Python <run_script> prints Vietnamese UTF-8 cleanly without cp1252 UnicodeEncodeError
        let py_code = format!(
            "with open(r'{}', encoding='utf-8') as f:\n    print(f.read().strip())\n",
            ok_str
        );
        let py_out = run_scratch_script_tool(ws_dir.path(), "python", &py_code, 15).await;
        assert!(py_out.contains("exit=0"), "expected python exit=0, got: {py_out}");
        assert!(py_out.contains("Tổng quan & Kiểm kê Kỹ năng"), "expected UTF-8 output, got: {py_out}");
    }

    #[tokio::test]
    async fn test_v200_tools_cdata_mtime_redact_diff_symbols_editors_git() {
        let dir = TempDir::new().unwrap();
        let ws = dir.path();

        // 1. Escape-proof CDATA & Base64 <file_write> + AssertMtime conflict guard
        let b64_src = b64_encode_std(b"export const token = '<xml>hello & world</xml>';\n");
        let ops_xml = format!(
            "<file_write path=\"src/cdata_sample.ts\" op=\"create\"><![CDATA[const a = a < b && b > c ? \"]]>safe\" : \"ok\";\n]]></file_write>\
             <file_write path=\"src/b64_sample.ts\" op=\"create\" encoding=\"base64\">{b64_src}</file_write>"
        );
        let ops = parse_blindbox_ops(&ops_xml).expect("CDATA & base64 ops must parse");
        assert_eq!(ops.len(), 2);
        let rep = apply_crud_ops(ws, "job_v2_1", &ops, &["src/*.ts".into()], false)
            .expect("create files");
        assert_eq!(rep.created.len(), 2);
        let created_cdata = std::fs::read_to_string(ws.join("src/cdata_sample.ts")).unwrap();
        assert!(created_cdata.contains("< b && b > c"));
        let created_b64 = std::fs::read_to_string(ws.join("src/b64_sample.ts")).unwrap();
        assert!(created_b64.contains("<xml>hello & world</xml>"));

        // Mtime conflict check
        let stale_patch = "<file_write path=\"src/b64_sample.ts\" op=\"update\" expected_mtime=\"1000\">overwrite</file_write>";
        let stale_ops = parse_blindbox_ops(stale_patch).expect("parse stale write");
        let err = apply_crud_ops(ws, "job_v2_2", &stale_ops, &["src/*.ts".into()], false)
            .expect_err("stale expected_mtime must abort");
        assert!(err.contains("MTIME_CONFLICT"), "expected MTIME_CONFLICT, got: {err}");

        // 2. PatchPreview dry-run diff + ambiguity warning
        std::fs::write(ws.join("src/mod.rs"), "pub fn alpha_calc() -> i32 { 1 }\npub fn beta_calc() -> i32 { 2 }\n").unwrap();
        let preview = preview_file_patch_dry_run(
            ws,
            "src/mod.rs",
            &[PatchHunk {
                search: "pub fn alpha_calc() -> i32 { 1 }".into(),
                replace: "pub fn alpha_calc() -> i32 { 99 }".into(),
            }],
        );
        assert!(preview.contains("PATCH_PREVIEW 'src/mod.rs' OK"), "{preview}");
        assert!(preview.contains("-pub fn alpha_calc() -> i32 { 1 }"), "{preview}");
        assert!(preview.contains("+pub fn alpha_calc() -> i32 { 99 }"), "{preview}");

        // 3. SymbolSearch & OpenEditors
        let syms = search_workspace_symbols(ws, "alpha_calc", None, 10);
        assert!(syms.contains("src/mod.rs:L1:"), "missing symbol hit: {syms}");
        let aw = ws.join("agent-workspace");
        std::fs::create_dir_all(&aw).unwrap();
        std::fs::write(
            aw.join("ide_open_editors.json"),
            r#"{"activeFile":"src/mod.rs","cursorLine":1,"cursorCol":8,"selectionText":"alpha_calc","openTabs":[{"path":"src/mod.rs","isActive":true,"isDirty":true}]}"#,
        )
        .unwrap();
        let eds = read_ide_open_editors(ws);
        assert!(eds.contains("Active Editor: src/mod.rs (cursor L1:C8)"), "{eds}");
        assert!(eds.contains("[UNSAVED]"), "{eds}");

        // 4. Secret redaction + tool audit log
        let leaky = "Authorization: Bearer supersecrettoken123456\nhttps://discord.com/api/webhooks/123456/RealWebhookSecretTokenXYZ";
        let clean = redact_secrets(leaky);
        assert!(!clean.contains("supersecrettoken123456"), "Bearer token leaked: {clean}");
        assert!(!clean.contains("RealWebhookSecretTokenXYZ"), "Webhook token leaked: {clean}");
        append_tool_audit_log(ws, "test", "redaction_check", leaky);
        let audit = std::fs::read_to_string(aw.join("logs/tool_audit.jsonl")).unwrap();
        assert!(!audit.contains("RealWebhookSecretTokenXYZ"), "Audit log leaked secret: {audit}");

        // 5. IDE & OrbitAgents broker self-protection (including PID & RunScript, while allowing external test apps)
        assert!(is_dangerous_shell_command("taskkill /F /IM OrbitAgents.exe").is_some());
        assert!(is_dangerous_shell_command("taskkill /F /IM Code.exe").is_some());
        assert!(is_dangerous_shell_command("taskkill /im orbitagents.exe").is_some());
        assert!(is_dangerous_shell_command_with_self_pid("taskkill /PID 98765", 98765).is_some());
        assert!(is_dangerous_shell_command_with_self_pid("Stop-Process -Id 98765 -Force", 98765).is_some());
        assert!(is_dangerous_shell_command_with_self_pid("taskkill /PID 44148", 98765).is_none());
        let self_kill_script = vec![WorkerContextRequest::RunScript {
            lang: "powershell".into(),
            code: format!("Stop-Process -Id {}", std::process::id()),
            timeout_sec: Some(5),
        }];
        let blocked_script_out = fulfill_worker_requests_with_cache(ws, &self_kill_script, true, 8192, &mut std::collections::HashMap::new(), 1).await.text;
        assert!(blocked_script_out.contains("RUN_SCRIPT BLOCKED"), "Expected self-PID script block: {blocked_script_out}");
        // 8. v2.2.0 HTML tag boundary verification (<header> must not falsely match <head>)
        let html_dir = ws.join("showcase_v220");
        std::fs::create_dir_all(&html_dir).unwrap();
        std::fs::write(
            html_dir.join("index.html"),
            "<!DOCTYPE html><html><head><title>OK</title></head><body><header class=\"navbar\"><nav>Hi</nav></header><script>const x = 1 < head; const tpl = '</head>';</script></body></html>",
        )
        .unwrap();
        let html_ok = verify_file_syntax_builtin(ws, "showcase_v220/index.html").unwrap();
        assert!(html_ok.passed, "HTML with <header> & <script> should pass: {}", html_ok.detail);
        std::fs::write(
            html_dir.join("broken.html"),
            "<!DOCTYPE html><html><head><title>Broken</title><body><header></header></body></html>",
        )
        .unwrap();
        let html_bad = verify_file_syntax_builtin(ws, "showcase_v220/broken.html").unwrap();
        assert!(!html_bad.passed && html_bad.detail.contains("<head>"), "Expected missing </head> catch: {}", html_bad.detail);

        // 6. Parse all 14 new v2.0.0 tool tags & <tool_help group="test" />
        let req_xml = r#"<blindbox_request job_id="v2" nonce="n2">
            <run_tests filter="smoke" target="cargo" timeout_sec="60" />
            <lint_format path="src/mod.rs" fix="false" />
            <patch_preview path="src/mod.rs"><search>alpha</search><replace>omega</replace></patch_preview>
            <open_editors />
            <symbol_search query="alpha_calc" path="src" limit="10" />
            <git_branches />
            <git_search_commits query="feat" pickaxe="true" count="5" />
            <git_checkout_paths paths="src/mod.rs" />
            <bg_status id="srv" />
            <bg_wait id="srv" port="8080" regex="ready" timeout_sec="5" />
            <gui_wait_for window="Notepad" timeout_sec="3" />
            <ui_tree window="Notepad" max_nodes="25" />
            <mcp_health server="math" />
            <mcp_reconnect server="math" />
        </blindbox_request>"#;
        let parsed = parse_blindbox_requests(req_xml).expect("all 14 v2.0.0 tags should parse");
        assert_eq!(parsed.len(), 14, "expected 14 parsed requests, got {:?}", parsed);
        let help_test = render_tool_help_group("test");
        assert!(help_test.contains("<run_tests") && help_test.contains("<patch_preview"), "{help_test}");

        // 7. v2.1.0 Unified DAP debugger XML parsing + tool_help("debug") + activity rendering
        let dbg_xml = r#"<blindbox_request job_id="d1" nonce="nd1">
            <debug_start adapter="python" program="src/app.py" args="--port 8000" stop_on_entry="true" />
            <debug_breakpoint path="src/app.py" lines="12,25" condition="x > 5" />
            <debug_step action="over" thread_id="1" />
            <debug_inspect scope="both" frame_id="101" />
            <debug_eval expr="x + y" />
            <debug_stop />
        </blindbox_request>"#;
        let dbg_reqs = parse_blindbox_requests(dbg_xml).expect("DAP tags must parse");
        assert_eq!(dbg_reqs.len(), 6);
        assert!(matches!(&dbg_reqs[0], WorkerContextRequest::DebugStart { adapter, program, stop_on_entry: true, .. } if adapter == "python" && program == "src/app.py"));
        assert!(matches!(&dbg_reqs[1], WorkerContextRequest::DebugBreakpoint { path, lines, .. } if path == "src/app.py" && lines == &[12, 25]));
        let dbg_help = render_tool_help_group("debug");
        assert!(dbg_help.contains("<debug_start") && dbg_help.contains("<debug_inspect"), "{dbg_help}");

        // 7b. v4.0.0 compact web_fetch HTML sanitizer strips <script>/<style>/<svg> bodies & decodes entities
        let sample_html = r#"<html><head><style>.foo { color: red; }</style><script>const secret_noise = 12345;</script></head><body><h1>CWE-22 &amp; Path Traversal</h1><svg><text>SVG_NOISE</text></svg><p>Use &lt;is_relative_to&gt; safely.</p></body></html>"#;
        let compact_html = strip_html_to_compact_text(sample_html, 500);
        assert!(compact_html.contains("CWE-22 & Path Traversal"), "{compact_html}");
        assert!(compact_html.contains("Use <is_relative_to> safely."), "{compact_html}");
        assert!(!compact_html.contains("secret_noise"), "script body must be stripped: {compact_html}");
        assert!(!compact_html.contains("color: red"), "style body must be stripped: {compact_html}");
        assert!(!compact_html.contains("SVG_NOISE"), "svg body must be stripped: {compact_html}");

        // 7c. v4.0.0 Selective Skill Router pre-filters & dedups skills by actual task intent
        let simple_mem = load_project_memory_context_selective(ws, &[], "Viết hàm Python cộng 2 số nguyên.");
        assert!(
            !simple_mem.contains("[AVAILABLE SKILLS"),
            "Simple coding question must NOT inject unrelated skills: {simple_mem}"
        );
        let ui_mem = load_project_memory_context_selective(
            ws,
            &[],
            "Thiết kế giao diện Web UI dashboard HTML/CSS/SVG dark mode có biểu đồ trực quan.",
        );
        assert!(ui_mem.contains("[AVAILABLE SKILLS — OPTIONAL (pre-filtered)"), "{ui_mem}");
        assert!(
            ui_mem.contains("ui-systems-designer") || ui_mem.contains("ui-craftsman"),
            "UI task must surface a UI skill: {ui_mem}"
        );
        assert!(
            !(ui_mem.contains("ui-systems-designer") && ui_mem.contains("ui-craftsman")),
            "Built-in ui-craftsman must be deduped when ui-systems-designer matches: {ui_mem}"
        );
        assert!(!ui_mem.contains("windows-ops"), "UI task must NOT suggest windows-ops: {ui_mem}");
        assert!(!ui_mem.contains("skill-creator"), "UI task must NOT suggest skill-creator: {ui_mem}");
        assert!(!ui_mem.contains("deep-web-researcher"), "UI task must NOT suggest deep-web-researcher: {ui_mem}");
        let explicit_mem = load_project_memory_context_selective(ws, &[], "Dùng /skill:windows-ops để kiểm tra cổng 8080.");
        assert!(explicit_mem.contains("windows-ops"), "Explicit /skill:windows-ops must be included: {explicit_mem}");
        let audit_mem = load_project_memory_context_selective(
            ws,
            &[],
            "Kiểm kê tất cả skills hiện có và lập bảng Skill Coverage.",
        );
        assert!(audit_mem.contains("report accurately if asked"), "{audit_mem}");
        assert!(audit_mem.contains("windows-ops") && audit_mem.contains("security-auditor"));
        let skill_nar = summarize_turn_narration(
            &[WorkerContextRequest::ReadSkill {
                name: "ui-systems-designer".into(),
                ref_file: None,
            }],
            ws,
            "Vietnamese",
        );
        assert!(skill_nar.to_lowercase().contains("nạp 1 skill"), "Got narration: {skill_nar}");

        // 8. v2.3.0 Hybrid Image + OCR parsing, safe image path guard, and result formatting
        let ocr_xml = r#"<blindbox_request job_id="o1" nonce="no1">
            <read_screen mode="ocr" lang="vie+eng" format="blocks" find="ÄÄƒng nháº­p" region="10,20,400,300" />
            <screenshot image="agent-workspace/screenshots/sample.png" />
            <read_screen window="Code" scale="0.75" />
        </blindbox_request>"#;
        let ocr_reqs = parse_blindbox_requests(ocr_xml).expect("read_screen tags should parse");
        assert_eq!(ocr_reqs.len(), 3);
        assert!(matches!(
            &ocr_reqs[0],
            WorkerContextRequest::Screenshot {
                mode: Some(m),
                lang: Some(l),
                format: Some(f),
                find: Some(q),
                region: Some((10, 20, 400, 300)),
                ..
            } if m == "ocr" && l == "vie+eng" && f == "blocks" && q == "ÄÄƒng nháº­p"
        ));
        assert!(matches!(
            &ocr_reqs[1],
            WorkerContextRequest::Screenshot { mode: Some(m), image: Some(im), .. }
            if m == "ocr" && im == "agent-workspace/screenshots/sample.png"
        ));
        assert!(matches!(
            &ocr_reqs[2],
            WorkerContextRequest::Screenshot { mode: Some(m), window: Some(w), scale_pct: Some(75), .. }
            if m == "both" && w == "Code"
        ));

        let canon_ws = std::fs::canonicalize(ws).unwrap();
        let shot_dir = canon_ws.join("agent-workspace").join("screenshots");
        std::fs::create_dir_all(&shot_dir).unwrap();
        std::fs::write(shot_dir.join("ok.png"), b"PNG").unwrap();
        std::fs::write(canon_ws.join(".env"), b"SECRET=1").unwrap();
        assert!(resolve_safe_ocr_image_path(&canon_ws, "agent-workspace/screenshots/ok.png").is_ok());
        assert!(resolve_safe_ocr_image_path(&canon_ws, "../outside.png").is_err());
        assert!(resolve_safe_ocr_image_path(&canon_ws, ".env").is_err());

        // v4.0.0 decode_xml_payload: repairs LLM full-body XML entity escaping while preserving XSS sanitizers
        let escaped_c = "#include &lt;winsock2.h&gt;\nint main(void) {\n  for (int i = 0; i &lt; 8; ++i) {\n    if (i &amp;&amp; (i &gt;&gt; 1)) return 0;\n  }\n}\n";
        let dec_c = decode_xml_payload(escaped_c, None).unwrap();
        assert!(dec_c.contains("#include <winsock2.h>"), "{dec_c}");
        assert!(dec_c.contains("i < 8"), "{dec_c}");
        assert!(dec_c.contains("i && (i >> 1)"), "{dec_c}");
        let xss_py = "def esc(s):\n    return s.replace(\"&\", \"&amp;\").replace(\"<\", \"&lt;\").replace(\">\", \"&gt;\")";
        assert_eq!(decode_xml_payload(xss_py, None).unwrap(), xss_py);
        let html = "<div><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></div>";
        assert_eq!(decode_xml_payload(html, None).unwrap(), html);
        let cdata = "<![CDATA[#include &lt;stays_literal.h&gt;]]>";
        assert_eq!(
            decode_xml_payload(cdata, None).unwrap(),
            "#include &lt;stays_literal.h&gt;"
        );

        // v4.0.0 web_fetch HTML cleaner strips <nav>/<footer>/<aside> & MDN browser compat dumps
        let mdn_html = "<nav>Home Docs Menu</nav><main><h1>EventSource</h1><p>Server-Sent Events use text/event-stream.</p>\
            <div>Support in all current engines.</div><div>Firefox</div><div>6+</div><div>Safari</div><div>5+</div>\
            <div>Chrome</div><div>6+</div><div>Edge (Legacy)</div><div>?</div><div>Internet Explorer</div><div>No</div>\
            <div>Opera Android</div><div>12+</div><p>Keep real spec sentence.</p></main><footer>Copyright MDN</footer>";
        let clean_mdn = strip_html_to_compact_text(mdn_html, 4000);
        assert!(clean_mdn.contains("Server-Sent Events use text/event-stream."), "{clean_mdn}");
        assert!(clean_mdn.contains("Keep real spec sentence."), "{clean_mdn}");
        assert!(!clean_mdn.contains("Home Docs Menu"), "{clean_mdn}");
        assert!(!clean_mdn.contains("Copyright MDN"), "{clean_mdn}");
        assert!(!clean_mdn.contains("Internet Explorer"), "{clean_mdn}");
        assert!(!clean_mdn.contains("Opera Android"), "{clean_mdn}");

        // v4.1.0 built-in JavaScript & Python post-write syntax & KaTeX artifact verification
        std::fs::write(ws.join("good.js"), "const x = (a, b) => `${a || 1}-${b || 2}`;\n").unwrap();
        let js_ok = verify_file_syntax_builtin(ws, "good.js").expect("js report");
        assert!(js_ok.passed, "valid JS must pass: {:?}", js_ok);

        std::fs::write(ws.join("katex_bad.js"), "const x = a \\vert\\vert b;\n").unwrap();
        let js_bad = verify_file_syntax_builtin(ws, "katex_bad.js").expect("js bad report");
        assert!(!js_bad.passed, "KaTeX-corrupted JS must fail: {:?}", js_bad);
        assert!(js_bad.detail.contains("KaTeX") || js_bad.detail.contains("node --check"), "{:?}", js_bad);

        std::fs::write(ws.join("good.py"), "def add(a: int, b: int) -> int:\n    return a + b\n").unwrap();
        let py_ok = verify_file_syntax_builtin(ws, "good.py").expect("py report");
        assert!(py_ok.passed, "valid Python must pass: {:?}", py_ok);

        std::fs::write(ws.join("bad.py"), "def broken(:\n    pass\n").unwrap();
        let py_bad = verify_file_syntax_builtin(ws, "bad.py").expect("py bad report");
        assert!(!py_bad.passed, "broken Python must fail: {:?}", py_bad);

        let mock_resp = serde_json::json!({
            "ok": true,
            "rec_model": "zalo_vi_rec",
            "window": { "title": "Login", "process": "app.exe" },
            "capture": { "width": 800, "height": 600 },
            "ocr": {
                "duration_ms": 230,
                "count": 1,
                "text": "ÄÄƒng nháº­p ngay",
                "blocks": [
                    { "row": 0, "text": "ÄÄƒng nháº­p ngay", "bbox": [100.0, 200.0, 120.0, 28.0], "click": [160.0, 214.0], "conf": 0.98 }
                ],
                "find": {
                    "query": "Dang nhap",
                    "folded": true,
                    "count": 1,
                    "best": { "row": 0, "text": "ÄÄƒng nháº­p ngay", "bbox": [100.0, 200.0, 120.0, 28.0], "click": [160.0, 214.0], "conf": 0.98 },
                    "matches": []
                }
            }
        });
        let rendered = format_orbit_ocr_result(&canon_ws, "ocr", "blocks", "", &mock_resp);
        assert!(rendered.contains("0 image tokens"), "{rendered}");
        assert!(rendered.contains("BEST click=[160, 214]"), "{rendered}");
        assert!(rendered.contains("ÄÄƒng nháº­p ngay"), "{rendered}");
    }
}
