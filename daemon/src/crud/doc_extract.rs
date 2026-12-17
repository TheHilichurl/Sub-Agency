use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use quick_xml::events::Event;
use quick_xml::Reader;
use zip::ZipArchive;

/// Maximum input file size we attempt to parse locally in RAM (32 MB).
const MAX_LOCAL_DOC_BYTES: u64 = 32 * 1024 * 1024;
const DOC_CACHE_MAX_ENTRIES: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DocCacheKey {
    path: String,
    size: u64,
    mtime_ms: u128,
    max_chars: usize,
}

fn doc_extract_cache() -> &'static Mutex<Vec<(DocCacheKey, DocumentExtraction)>> {
    static CACHE: OnceLock<Mutex<Vec<(DocCacheKey, DocumentExtraction)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentExtraction {
    /// Clean UTF-8 Markdown extracted natively in Rust — ready for Zero-DOM Turbo!
    ExtractedText {
        format: &'static str,
        markdown: String,
        sections: Option<usize>,
    },
    /// Scanned/image-only PDF or unreadable rich document — should fall back to native Chrome multimodal upload.
    NeedsVisualUpload {
        format: &'static str,
        reason: String,
    },
    /// Not a structured document format handled by this extractor.
    Unsupported,
}

/// Formats that can be locally parsed into structured UTF-8 Markdown in Rust.
pub fn is_extractable_document(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    for ext in [
        ".pdf", ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp", ".epub", ".rtf",
    ] {
        if lower.ends_with(ext) {
            return true;
        }
    }
    false
}

/// Pure multimodal media (images, audio, video) that always requires Gemini Vision/Audio upload.
pub fn is_pure_multimodal_media(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    for ext in [
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".heic", ".heif",
        ".mp3", ".wav", ".ogg", ".flac", ".m4a",
        ".mp4", ".webm", ".mov", ".avi",
    ] {
        if lower.ends_with(ext) {
            return true;
        }
    }
    false
}

pub fn detect_format_label(rel_path: &str) -> Option<&'static str> {
    let lower = rel_path.to_ascii_lowercase();
    if lower.ends_with(".pdf") {
        Some("PDF")
    } else if lower.ends_with(".docx") {
        Some("DOCX")
    } else if lower.ends_with(".xlsx") {
        Some("XLSX")
    } else if lower.ends_with(".pptx") {
        Some("PPTX")
    } else if lower.ends_with(".odt") {
        Some("ODT")
    } else if lower.ends_with(".ods") {
        Some("ODS")
    } else if lower.ends_with(".odp") {
        Some("ODP")
    } else if lower.ends_with(".epub") {
        Some("EPUB")
    } else if lower.ends_with(".rtf") {
        Some("RTF")
    } else {
        None
    }
}

/// Extracts structured UTF-8 Markdown from a workspace document file, respecting `max_chars`.
/// Returns `NeedsVisualUpload` when a PDF/Office file is scanned/image-only or cannot be text-parsed.
pub fn extract_document_from_path(
    abs_path: &Path,
    rel_path: &str,
    max_chars: usize,
) -> DocumentExtraction {
    let Some(fmt) = detect_format_label(rel_path) else {
        return DocumentExtraction::Unsupported;
    };
    let Ok(meta) = std::fs::metadata(abs_path) else {
        return DocumentExtraction::NeedsVisualUpload {
            format: fmt,
            reason: "unable to stat file".to_string(),
        };
    };
    if meta.len() == 0 {
        return DocumentExtraction::ExtractedText {
            format: fmt,
            markdown: format!("[Empty {fmt} file: {rel_path}]"),
            sections: Some(0),
        };
    }
    if meta.len() > MAX_LOCAL_DOC_BYTES {
        return DocumentExtraction::NeedsVisualUpload {
            format: fmt,
            reason: format!(
                "file exceeds 32 MB local parser cap ({:.1} MB)",
                meta.len() as f64 / (1024.0 * 1024.0)
            ),
        };
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let cache_key = DocCacheKey {
        path: abs_path.to_string_lossy().to_string(),
        size: meta.len(),
        mtime_ms,
        max_chars,
    };
    if let Ok(guard) = doc_extract_cache().lock() {
        if let Some((_, hit)) = guard.iter().find(|(k, _)| k == &cache_key) {
            return hit.clone();
        }
    }
    let Ok(bytes) = std::fs::read(abs_path) else {
        return DocumentExtraction::NeedsVisualUpload {
            format: fmt,
            reason: "unable to read file bytes".to_string(),
        };
    };
    let extracted = extract_document_from_bytes(&bytes, rel_path, max_chars);
    if let Ok(mut guard) = doc_extract_cache().lock() {
        guard.retain(|(k, _)| k != &cache_key);
        if guard.len() >= DOC_CACHE_MAX_ENTRIES {
            guard.remove(0);
        }
        guard.push((cache_key, extracted.clone()));
    }
    extracted
}

pub fn extract_document_from_bytes(
    bytes: &[u8],
    rel_path: &str,
    max_chars: usize,
) -> DocumentExtraction {
    let Some(fmt) = detect_format_label(rel_path) else {
        return DocumentExtraction::Unsupported;
    };
    let cap = max_chars.max(2_048);

    match fmt {
        "PDF" => extract_pdf_bytes(bytes, cap),
        "DOCX" => extract_docx_bytes(bytes, cap),
        "XLSX" => extract_xlsx_bytes(bytes, cap),
        "PPTX" => extract_pptx_bytes(bytes, cap),
        "ODT" | "ODS" | "ODP" => extract_odf_bytes(bytes, fmt, cap),
        "EPUB" => extract_epub_bytes(bytes, cap),
        "RTF" => extract_rtf_bytes(bytes, cap),
        _ => DocumentExtraction::Unsupported,
    }
}

fn count_meaningful_chars(s: &str) -> usize {
    s.chars().filter(|c| c.is_alphanumeric()).count()
}

fn clean_extracted_block(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<String> = Vec::new();
    let mut blank_run = 0usize;
    for line in normalized.lines() {
        let trimmed_end = line.trim_end();
        if trimmed_end.trim().is_empty() {
            blank_run += 1;
            if blank_run <= 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            blank_run = 0;
            lines.push(trimmed_end.to_string());
        }
    }
    while lines.last().map(|l| l.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    lines.join("\n")
}

fn truncate_markdown(s: String, max_chars: usize, unit_label: &str) -> String {
    let total = s.chars().count();
    if total <= max_chars {
        return s;
    }
    let clipped: String = s.chars().take(max_chars).collect();
    format!(
        "{clipped}\n\n... [TRUNCATED: showed {max_chars}/{total} chars of extracted {unit_label}. Use <read_file path=\"...\" start_line=\"...\" end_line=\"...\" /> to inspect remaining sections.]"
    )
}

fn extract_pdf_bytes(bytes: &[u8], max_chars: usize) -> DocumentExtraction {
    // Wrap pdf-extract in catch_unwind so malformed fonts/CMaps never panic the Daemon
    let by_pages = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem_by_pages(bytes));
    match by_pages {
        Ok(Ok(pages)) if !pages.is_empty() => {
            let page_count = pages.len();
            let mut total_meaningful = 0usize;
            let mut rendered = String::new();
            for (idx, page_raw) in pages.iter().enumerate() {
                let cleaned = clean_extracted_block(page_raw);
                total_meaningful += count_meaningful_chars(&cleaned);
                if !cleaned.is_empty() {
                    if !rendered.is_empty() {
                        rendered.push_str("\n\n");
                    }
                    rendered.push_str(&format!("## Page {}\n{}", idx + 1, cleaned));
                }
            }
            let avg_per_page = total_meaningful / page_count.max(1);
            // Scanned / image-only PDF detection: require real text density, otherwise let Gemini Vision inspect!
            if total_meaningful < 60 || (page_count >= 2 && avg_per_page < 30) {
                return DocumentExtraction::NeedsVisualUpload {
                    format: "PDF",
                    reason: format!(
                        "Scanned or image-heavy PDF ({total_meaningful} text chars across {page_count} page(s)) — routing to Gemini Vision upload"
                    ),
                };
            }
            DocumentExtraction::ExtractedText {
                format: "PDF",
                markdown: truncate_markdown(rendered, max_chars, "PDF"),
                sections: Some(page_count),
            }
        }
        _ => {
            // Fallback to single-pass PDF extraction
            let flat = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(bytes));
            match flat {
                Ok(Ok(text)) => {
                    let cleaned = clean_extracted_block(&text);
                    let meaningful = count_meaningful_chars(&cleaned);
                    if meaningful < 60 {
                        return DocumentExtraction::NeedsVisualUpload {
                            format: "PDF",
                            reason: format!(
                                "Scanned/image-only PDF ({meaningful} chars extracted) — routing to Gemini Vision upload"
                            ),
                        };
                    }
                    DocumentExtraction::ExtractedText {
                        format: "PDF",
                        markdown: truncate_markdown(cleaned, max_chars, "PDF"),
                        sections: None,
                    }
                }
                _ => DocumentExtraction::NeedsVisualUpload {
                    format: "PDF",
                    reason: "Complex/encrypted PDF — routing to Gemini native upload".to_string(),
                },
            }
        }
    }
}

fn normalize_zip_path(name: &str) -> String {
    name.replace('\\', "/").trim_start_matches('/').to_string()
}

fn read_zip_entry_string(archive: &mut ZipArchive<Cursor<&[u8]>>, name: &str) -> Option<String> {
    if let Ok(mut file) = archive.by_name(name) {
        let mut buf = String::new();
        if file.read_to_string(&mut buf).is_ok() {
            return Some(buf);
        }
    }
    // Fallback for Windows Compress-Archive & legacy tools storing backslashes (`word\document.xml`)
    let target = normalize_zip_path(name).to_ascii_lowercase();
    for i in 0..archive.len() {
        let matched = archive
            .by_index(i)
            .ok()
            .map(|f| normalize_zip_path(f.name()).to_ascii_lowercase() == target)
            .unwrap_or(false);
        if matched {
            if let Ok(mut file) = archive.by_index(i) {
                let mut buf = String::new();
                if file.read_to_string(&mut buf).is_ok() {
                    return Some(buf);
                }
            }
        }
    }
    None
}

fn local_tag_name(raw: &[u8]) -> &[u8] {
    if let Some(pos) = raw.iter().rposition(|&b| b == b':') {
        &raw[pos + 1..]
    } else {
        raw
    }
}

fn extract_docx_bytes(bytes: &[u8], max_chars: usize) -> DocumentExtraction {
    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return DocumentExtraction::NeedsVisualUpload {
            format: "DOCX",
            reason: "Not a valid ZIP/DOCX container".to_string(),
        };
    };
    let Some(xml) = read_zip_entry_string(&mut archive, "word/document.xml") else {
        return DocumentExtraction::NeedsVisualUpload {
            format: "DOCX",
            reason: "Missing word/document.xml".to_string(),
        };
    };

    let mut reader = Reader::from_str(&xml);
    let mut buf = Vec::new();
    let mut out_blocks: Vec<String> = Vec::new();
    let mut cur_para = String::new();
    let mut heading_level: usize = 0;
    let mut in_table = false;
    let mut cur_table: Vec<Vec<String>> = Vec::new();
    let mut cur_row: Vec<String> = Vec::new();
    let mut cur_cell = String::new();
    let mut in_cell = false;
    let mut in_text = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qn = e.name();
                let name = local_tag_name(qn.as_ref());
                match name {
                    b"tbl" => {
                        in_table = true;
                        cur_table.clear();
                    }
                    b"tr" if in_table => {
                        cur_row.clear();
                    }
                    b"tc" if in_table => {
                        in_cell = true;
                        cur_cell.clear();
                    }
                    b"p" => {
                        cur_para.clear();
                        heading_level = 0;
                    }
                    b"t" | b"instrText" => {
                        in_text = true;
                    }
                    b"pStyle" => {
                        for attr in e.attributes().flatten() {
                            if local_tag_name(attr.key.as_ref()) == b"val" {
                                if let Ok(v) = attr.unescape_value() {
                                    heading_level = parse_docx_heading_level(&v);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qn = e.name();
                let name = local_tag_name(qn.as_ref());
                match name {
                    b"pStyle" => {
                        for attr in e.attributes().flatten() {
                            if local_tag_name(attr.key.as_ref()) == b"val" {
                                if let Ok(v) = attr.unescape_value() {
                                    heading_level = parse_docx_heading_level(&v);
                                }
                            }
                        }
                    }
                    b"br" | b"cr" => {
                        if in_cell {
                            cur_cell.push(' ');
                        } else {
                            cur_para.push('\n');
                        }
                    }
                    b"tab" => {
                        if in_cell {
                            cur_cell.push(' ');
                        } else {
                            cur_para.push('\t');
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if in_text {
                    if let Ok(txt) = e.unescape() {
                        if in_cell {
                            cur_cell.push_str(&txt);
                        } else {
                            cur_para.push_str(&txt);
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let qn = e.name();
                let name = local_tag_name(qn.as_ref());
                match name {
                    b"t" | b"instrText" => in_text = false,
                    b"p" => {
                        if in_cell {
                            if !cur_cell.is_empty() && !cur_cell.ends_with(' ') {
                                cur_cell.push(' ');
                            }
                        } else {
                            let trimmed = cur_para.trim();
                            if !trimmed.is_empty() {
                                if heading_level > 0 {
                                    let hashes = "#".repeat(heading_level.min(6));
                                    out_blocks.push(format!("{hashes} {trimmed}"));
                                } else {
                                    out_blocks.push(trimmed.to_string());
                                }
                            }
                            cur_para.clear();
                            heading_level = 0;
                        }
                    }
                    b"tc" if in_table => {
                        let cleaned = cur_cell
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                            .replace('|', "\\|");
                        cur_row.push(cleaned);
                        cur_cell.clear();
                        in_cell = false;
                    }
                    b"tr" if in_table => {
                        if !cur_row.is_empty() {
                            cur_table.push(std::mem::take(&mut cur_row));
                        }
                    }
                    b"tbl" => {
                        if !cur_table.is_empty() {
                            out_blocks.push(render_markdown_table(&cur_table));
                        }
                        cur_table.clear();
                        in_table = false;
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    let rendered = clean_extracted_block(&out_blocks.join("\n\n"));
    if count_meaningful_chars(&rendered) < 10 {
        return DocumentExtraction::NeedsVisualUpload {
            format: "DOCX",
            reason: "DOCX appears image-only (0 text extracted)".to_string(),
        };
    }
    DocumentExtraction::ExtractedText {
        format: "DOCX",
        markdown: truncate_markdown(rendered, max_chars, "DOCX"),
        sections: Some(out_blocks.len()),
    }
}

fn parse_docx_heading_level(style_val: &str) -> usize {
    let low = style_val.to_ascii_lowercase();
    if low == "title" {
        return 1;
    }
    if low == "subtitle" {
        return 2;
    }
    if let Some(rest) = low.strip_prefix("heading") {
        if let Ok(n) = rest.trim().parse::<usize>() {
            return n.clamp(1, 6);
        }
    }
    0
}

fn render_markdown_table(rows: &[Vec<String>]) -> String {
    let cols = rows.iter().map(|r| r.len()).max().unwrap_or(0);
    if cols == 0 {
        return String::new();
    }
    let mut lines = Vec::with_capacity(rows.len() + 1);
    for (idx, row) in rows.iter().enumerate() {
        let mut padded = Vec::with_capacity(cols);
        for c in 0..cols {
            padded.push(row.get(c).map(|s| s.as_str()).unwrap_or(""));
        }
        lines.push(format!("| {} |", padded.join(" | ")));
        if idx == 0 {
            let sep = vec!["---"; cols].join(" | ");
            lines.push(format!("| {sep} |"));
        }
    }
    lines.join("\n")
}

fn parse_xlsx_shared_strings(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut strings = Vec::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut cur = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => match local_tag_name(e.name().as_ref()) {
                b"si" => {
                    in_si = true;
                    cur.clear();
                }
                b"t" if in_si => in_t = true,
                _ => {}
            },
            Ok(Event::Text(e)) if in_t => {
                if let Ok(txt) = e.unescape() {
                    cur.push_str(&txt);
                }
            }
            Ok(Event::End(ref e)) => match local_tag_name(e.name().as_ref()) {
                b"t" => in_t = false,
                b"si" => {
                    strings.push(std::mem::take(&mut cur));
                    in_si = false;
                }
                _ => {}
            },
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    strings
}

fn parse_xlsx_sheet_names(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut names = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e)) => {
                if local_tag_name(e.name().as_ref()) == b"sheet" {
                    for attr in e.attributes().flatten() {
                        if local_tag_name(attr.key.as_ref()) == b"name" {
                            if let Ok(v) = attr.unescape_value() {
                                names.push(v.into_owned());
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    names
}

fn parse_xlsx_col_index(cell_ref: &str) -> Option<usize> {
    let mut col: usize = 0;
    let mut saw_alpha = false;
    for b in cell_ref.bytes() {
        if b.is_ascii_alphabetic() {
            saw_alpha = true;
            col = col * 26 + ((b.to_ascii_uppercase() - b'A') as usize + 1);
        } else {
            break;
        }
    }
    if saw_alpha && col > 0 {
        Some(col - 1)
    } else {
        None
    }
}

fn extract_xlsx_bytes(bytes: &[u8], max_chars: usize) -> DocumentExtraction {
    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return DocumentExtraction::NeedsVisualUpload {
            format: "XLSX",
            reason: "Not a valid ZIP/XLSX container".to_string(),
        };
    };
    let shared = read_zip_entry_string(&mut archive, "xl/sharedStrings.xml")
        .map(|s| parse_xlsx_shared_strings(&s))
        .unwrap_or_default();
    let sheet_names = read_zip_entry_string(&mut archive, "xl/workbook.xml")
        .map(|s| parse_xlsx_sheet_names(&s))
        .unwrap_or_default();

    let mut sheet_paths: Vec<(usize, String)> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(f) = archive.by_index(i) {
            let raw_name = f.name().to_string();
            let norm = normalize_zip_path(&raw_name);
            if let Some(rest) = norm.strip_prefix("xl/worksheets/sheet") {
                if let Some(num_str) = rest.strip_suffix(".xml") {
                    if let Ok(num) = num_str.parse::<usize>() {
                        sheet_paths.push((num, raw_name));
                    }
                }
            }
        }
    }
    sheet_paths.sort_by_key(|(n, _)| *n);
    if sheet_paths.is_empty() {
        return DocumentExtraction::NeedsVisualUpload {
            format: "XLSX",
            reason: "No worksheets found in XLSX".to_string(),
        };
    }

    let mut sections = Vec::new();
    let mut total_chars = 0usize;
    for (idx, (_, spath)) in sheet_paths.iter().enumerate() {
        let Some(xml) = read_zip_entry_string(&mut archive, spath) else {
            continue;
        };
        let label = sheet_names
            .get(idx)
            .cloned()
            .unwrap_or_else(|| format!("Sheet{}", idx + 1));

        let mut reader = Reader::from_str(&xml);
        let mut buf = Vec::new();
        let mut rows: Vec<Vec<String>> = Vec::new();
        let mut cur_row: HashMap<usize, String> = HashMap::new();
        let mut cell_col: usize = 0;
        let mut cell_type = String::new();
        let mut in_val = false;
        let mut in_inline_t = false;
        let mut cur_val = String::new();
        let mut row_limit_hit = false;

        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(ref e)) => match local_tag_name(e.name().as_ref()) {
                    b"row" => {
                        cur_row.clear();
                        cell_col = 0;
                    }
                    b"c" => {
                        cell_type.clear();
                        cur_val.clear();
                        for attr in e.attributes().flatten() {
                            match local_tag_name(attr.key.as_ref()) {
                                b"r" => {
                                    if let Ok(v) = attr.unescape_value() {
                                        if let Some(c) = parse_xlsx_col_index(&v) {
                                            cell_col = c;
                                        }
                                    }
                                }
                                b"t" => {
                                    if let Ok(v) = attr.unescape_value() {
                                        cell_type = v.into_owned();
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    b"v" => in_val = true,
                    b"t" => in_inline_t = true,
                    _ => {}
                },
                Ok(Event::Text(e)) if in_val || in_inline_t => {
                    if let Ok(txt) = e.unescape() {
                        cur_val.push_str(&txt);
                    }
                }
                Ok(Event::End(ref e)) => match local_tag_name(e.name().as_ref()) {
                    b"v" => in_val = false,
                    b"t" => in_inline_t = false,
                    b"c" => {
                        let resolved = if cell_type == "s" {
                            cur_val
                                .trim()
                                .parse::<usize>()
                                .ok()
                                .and_then(|i| shared.get(i))
                                .cloned()
                                .unwrap_or_else(|| cur_val.clone())
                        } else if cell_type == "b" {
                            if cur_val.trim() == "1" {
                                "TRUE".to_string()
                            } else {
                                "FALSE".to_string()
                            }
                        } else {
                            cur_val.clone()
                        };
                        let cleaned = resolved
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                            .replace('|', "\\|");
                        if !cleaned.is_empty() {
                            cur_row.insert(cell_col, cleaned);
                        }
                        cell_col += 1;
                        cur_val.clear();
                    }
                    b"row" => {
                        if !cur_row.is_empty() {
                            let max_c = cur_row.keys().copied().max().unwrap_or(0).min(48);
                            let mut vec_row = vec![String::new(); max_c + 1];
                            for (c, v) in cur_row.drain() {
                                if c <= max_c {
                                    vec_row[c] = v;
                                }
                            }
                            rows.push(vec_row);
                            if rows.len() >= 300 {
                                row_limit_hit = true;
                                break;
                            }
                        }
                    }
                    _ => {}
                },
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }

        if !rows.is_empty() {
            let mut block = format!("## Sheet: {label}\n{}", render_markdown_table(&rows));
            if row_limit_hit {
                block.push_str("\n... (sheet capped at 300 rows)");
            }
            total_chars += block.len();
            sections.push(block);
            if total_chars >= max_chars {
                break;
            }
        }
    }

    if sections.is_empty() {
        return DocumentExtraction::ExtractedText {
            format: "XLSX",
            markdown: "[XLSX workbook has no populated cells]".to_string(),
            sections: Some(sheet_paths.len()),
        };
    }

    DocumentExtraction::ExtractedText {
        format: "XLSX",
        markdown: truncate_markdown(sections.join("\n\n"), max_chars, "XLSX"),
        sections: Some(sheet_paths.len()),
    }
}

fn extract_drawingml_paragraphs(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut paras = Vec::new();
    let mut cur = String::new();
    let mut in_t = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => match local_tag_name(e.name().as_ref()) {
                b"p" => cur.clear(),
                b"t" => in_t = true,
                _ => {}
            },
            Ok(Event::Empty(ref e)) => {
                if local_tag_name(e.name().as_ref()) == b"br" {
                    cur.push('\n');
                }
            }
            Ok(Event::Text(e)) if in_t => {
                if let Ok(txt) = e.unescape() {
                    cur.push_str(&txt);
                }
            }
            Ok(Event::End(ref e)) => match local_tag_name(e.name().as_ref()) {
                b"t" => in_t = false,
                b"p" => {
                    let trimmed = cur.trim();
                    if !trimmed.is_empty() {
                        paras.push(trimmed.to_string());
                    }
                    cur.clear();
                }
                _ => {}
            },
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    paras
}

fn extract_pptx_bytes(bytes: &[u8], max_chars: usize) -> DocumentExtraction {
    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return DocumentExtraction::NeedsVisualUpload {
            format: "PPTX",
            reason: "Not a valid ZIP/PPTX container".to_string(),
        };
    };

    let mut slide_paths: Vec<(usize, String)> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(f) = archive.by_index(i) {
            let raw_name = f.name().to_string();
            let norm = normalize_zip_path(&raw_name);
            if let Some(rest) = norm.strip_prefix("ppt/slides/slide") {
                if let Some(num_str) = rest.strip_suffix(".xml") {
                    if let Ok(num) = num_str.parse::<usize>() {
                        slide_paths.push((num, raw_name));
                    }
                }
            }
        }
    }
    slide_paths.sort_by_key(|(n, _)| *n);
    if slide_paths.is_empty() {
        return DocumentExtraction::NeedsVisualUpload {
            format: "PPTX",
            reason: "No slides found in PPTX".to_string(),
        };
    }

    let mut rendered_slides = Vec::new();
    let mut total_meaningful = 0usize;
    for (num, path) in &slide_paths {
        let mut lines = Vec::new();
        if let Some(xml) = read_zip_entry_string(&mut archive, path) {
            let paras = extract_drawingml_paragraphs(&xml);
            for (i, p) in paras.into_iter().enumerate() {
                total_meaningful += count_meaningful_chars(&p);
                if i == 0 {
                    lines.push(format!("### {p}"));
                } else {
                    lines.push(format!("- {p}"));
                }
            }
        }
        let notes_path = format!("ppt/notesSlides/notesSlide{num}.xml");
        if let Some(nxml) = read_zip_entry_string(&mut archive, &notes_path) {
            let notes: Vec<String> = extract_drawingml_paragraphs(&nxml)
                .into_iter()
                .filter(|s| s.chars().any(|c| c.is_alphabetic()))
                .collect();
            if !notes.is_empty() {
                lines.push(format!("> Notes: {}", notes.join(" ")));
            }
        }
        if !lines.is_empty() {
            rendered_slides.push(format!("## Slide {num}\n{}", lines.join("\n")));
        }
    }

    if total_meaningful < 20 {
        return DocumentExtraction::NeedsVisualUpload {
            format: "PPTX",
            reason: "Slides appear image-only — routing to Gemini Vision upload".to_string(),
        };
    }

    DocumentExtraction::ExtractedText {
        format: "PPTX",
        markdown: truncate_markdown(rendered_slides.join("\n\n"), max_chars, "PPTX"),
        sections: Some(slide_paths.len()),
    }
}

fn extract_odf_bytes(bytes: &[u8], fmt: &'static str, max_chars: usize) -> DocumentExtraction {
    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return DocumentExtraction::NeedsVisualUpload {
            format: fmt,
            reason: "Not a valid ZIP/OpenDocument archive".to_string(),
        };
    };
    let Some(xml) = read_zip_entry_string(&mut archive, "content.xml") else {
        return DocumentExtraction::NeedsVisualUpload {
            format: fmt,
            reason: "Missing content.xml".to_string(),
        };
    };
    let mut reader = Reader::from_str(&xml);
    let mut buf = Vec::new();
    let mut blocks = Vec::new();
    let mut cur = String::new();
    let mut in_para = false;
    let mut is_heading = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => match local_tag_name(e.name().as_ref()) {
                b"h" => {
                    in_para = true;
                    is_heading = true;
                    cur.clear();
                }
                b"p" => {
                    in_para = true;
                    is_heading = false;
                    cur.clear();
                }
                _ => {}
            },
            Ok(Event::Text(e)) if in_para => {
                if let Ok(txt) = e.unescape() {
                    cur.push_str(&txt);
                }
            }
            Ok(Event::End(ref e)) => match local_tag_name(e.name().as_ref()) {
                b"h" | b"p" => {
                    let trimmed = cur.trim();
                    if !trimmed.is_empty() {
                        if is_heading {
                            blocks.push(format!("## {trimmed}"));
                        } else {
                            blocks.push(trimmed.to_string());
                        }
                    }
                    cur.clear();
                    in_para = false;
                    is_heading = false;
                }
                _ => {}
            },
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    let rendered = clean_extracted_block(&blocks.join("\n\n"));
    if count_meaningful_chars(&rendered) < 10 {
        return DocumentExtraction::NeedsVisualUpload {
            format: fmt,
            reason: "OpenDocument has no extractable text".to_string(),
        };
    }
    DocumentExtraction::ExtractedText {
        format: fmt,
        markdown: truncate_markdown(rendered, max_chars, fmt),
        sections: Some(blocks.len()),
    }
}

fn extract_epub_bytes(bytes: &[u8], max_chars: usize) -> DocumentExtraction {
    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return DocumentExtraction::NeedsVisualUpload {
            format: "EPUB",
            reason: "Not a valid ZIP/EPUB archive".to_string(),
        };
    };
    let mut html_entries: Vec<String> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(f) = archive.by_index(i) {
            let name = f.name().to_string();
            let low = name.to_ascii_lowercase();
            if low.ends_with(".xhtml") || low.ends_with(".html") || low.ends_with(".htm") {
                html_entries.push(name);
            }
        }
    }
    html_entries.sort();
    let mut chapters = Vec::new();
    let mut total_chars = 0usize;
    for entry in &html_entries {
        let Some(html) = read_zip_entry_string(&mut archive, entry) else {
            continue;
        };
        let stripped = strip_xhtml_to_text(&html);
        if !stripped.is_empty() {
            total_chars += stripped.len();
            chapters.push(stripped);
            if total_chars >= max_chars {
                break;
            }
        }
    }
    let rendered = clean_extracted_block(&chapters.join("\n\n---\n\n"));
    if count_meaningful_chars(&rendered) < 10 {
        return DocumentExtraction::NeedsVisualUpload {
            format: "EPUB",
            reason: "EPUB has no extractable text".to_string(),
        };
    }
    DocumentExtraction::ExtractedText {
        format: "EPUB",
        markdown: truncate_markdown(rendered, max_chars, "EPUB"),
        sections: Some(chapters.len()),
    }
}

fn strip_xhtml_to_text(html: &str) -> String {
    let mut reader = Reader::from_str(html);
    let mut buf = Vec::new();
    let mut out = String::new();
    let mut skip_depth = 0usize;
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let tag = String::from_utf8_lossy(local_tag_name(e.name().as_ref()))
                    .to_ascii_lowercase();
                if matches!(tag.as_str(), "script" | "style" | "head" | "nav") {
                    skip_depth += 1;
                } else if skip_depth == 0
                    && matches!(
                        tag.as_str(),
                        "p" | "div" | "h1" | "h2" | "h3" | "h4" | "li" | "tr" | "br"
                    )
                {
                    if !out.ends_with('\n') && !out.is_empty() {
                        out.push('\n');
                    }
                    if tag == "h1" {
                        out.push_str("# ");
                    } else if tag == "h2" {
                        out.push_str("## ");
                    } else if tag == "h3" {
                        out.push_str("### ");
                    } else if tag == "li" {
                        out.push_str("- ");
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let tag = String::from_utf8_lossy(local_tag_name(e.name().as_ref()))
                    .to_ascii_lowercase();
                if matches!(tag.as_str(), "script" | "style" | "head" | "nav") {
                    skip_depth = skip_depth.saturating_sub(1);
                }
            }
            Ok(Event::Text(e)) if skip_depth == 0 => {
                if let Ok(txt) = e.unescape() {
                    let t = txt.trim();
                    if !t.is_empty() {
                        if !out.is_empty() && !out.ends_with('\n') && !out.ends_with(' ') {
                            out.push(' ');
                        }
                        out.push_str(t);
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    clean_extracted_block(&out)
}

fn extract_rtf_bytes(bytes: &[u8], max_chars: usize) -> DocumentExtraction {
    let raw = String::from_utf8_lossy(bytes);
    let chars: Vec<char> = raw.chars().collect();
    let mut out = String::new();
    let mut i = 0usize;
    let mut skip_group_depth: Option<usize> = None;
    let mut depth = 0usize;
    let mut uc_skip: usize = 1;

    while i < chars.len() {
        let c = chars[i];
        match c {
            '{' => {
                depth += 1;
                // Detect ignorable destinations: {\* ...}, {\fonttbl ...}, {\colortbl ...}, {\stylesheet ...}
                if skip_group_depth.is_none() && i + 1 < chars.len() && chars[i + 1] == '\\' {
                    let lookahead: String = chars[i + 1..(i + 20).min(chars.len())].iter().collect();
                    if lookahead.starts_with("\\*")
                        || lookahead.starts_with("\\fonttbl")
                        || lookahead.starts_with("\\colortbl")
                        || lookahead.starts_with("\\stylesheet")
                        || lookahead.starts_with("\\info")
                        || lookahead.starts_with("\\pict")
                    {
                        skip_group_depth = Some(depth);
                    }
                }
                i += 1;
            }
            '}' => {
                if skip_group_depth == Some(depth) {
                    skip_group_depth = None;
                }
                depth = depth.saturating_sub(1);
                i += 1;
            }
            '\\' => {
                i += 1;
                if i >= chars.len() {
                    break;
                }
                let next = chars[i];
                if matches!(next, '\\' | '{' | '}') {
                    if skip_group_depth.is_none() {
                        out.push(next);
                    }
                    i += 1;
                } else if next == '\'' && i + 2 < chars.len() {
                    let hex_str: String = chars[i + 1..i + 3].iter().collect();
                    if skip_group_depth.is_none() {
                        if let Ok(b) = u8::from_str_radix(&hex_str, 16) {
                            out.push(b as char);
                        }
                    }
                    i += 3;
                } else if next == '~' {
                    if skip_group_depth.is_none() {
                        out.push(' ');
                    }
                    i += 1;
                } else if next.is_ascii_alphabetic() {
                    let start = i;
                    while i < chars.len() && chars[i].is_ascii_alphabetic() {
                        i += 1;
                    }
                    let word: String = chars[start..i].iter().collect();
                    let num_start = i;
                    if i < chars.len() && (chars[i] == '-' || chars[i].is_ascii_digit()) {
                        i += 1;
                        while i < chars.len() && chars[i].is_ascii_digit() {
                            i += 1;
                        }
                    }
                    let num_str: String = chars[num_start..i].iter().collect();
                    if i < chars.len() && chars[i] == ' ' {
                        i += 1;
                    }
                    if skip_group_depth.is_none() {
                        match word.as_str() {
                            "par" | "line" => out.push('\n'),
                            "tab" => out.push('\t'),
                            "uc" => {
                                if let Ok(n) = num_str.parse::<usize>() {
                                    uc_skip = n;
                                }
                            }
                            "u" => {
                                if let Ok(code) = num_str.parse::<i32>() {
                                    let u16_val = if code < 0 {
                                        (code + 65536) as u32
                                    } else {
                                        code as u32
                                    };
                                    if let Some(ch) = char::from_u32(u16_val) {
                                        out.push(ch);
                                    }
                                    // Skip the RTF ANSI fallback character(s) after \uN
                                    let mut skipped = 0usize;
                                    while skipped < uc_skip && i < chars.len() {
                                        if chars[i] == '\\' && i + 1 < chars.len() && chars[i + 1] == '\'' {
                                            i = (i + 4).min(chars.len());
                                        } else {
                                            i += 1;
                                        }
                                        skipped += 1;
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                } else {
                    i += 1;
                }
            }
            '\r' | '\n' => {
                i += 1;
            }
            _ => {
                if skip_group_depth.is_none() {
                    out.push(c);
                }
                i += 1;
            }
        }
    }

    let rendered = clean_extracted_block(&out);
    if count_meaningful_chars(&rendered) < 5 {
        return DocumentExtraction::NeedsVisualUpload {
            format: "RTF",
            reason: "RTF has no extractable text".to_string(),
        };
    }
    DocumentExtraction::ExtractedText {
        format: "RTF",
        markdown: truncate_markdown(rendered, max_chars, "RTF"),
        sections: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn build_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zw = ZipWriter::new(&mut buf);
            let opts = SimpleFileOptions::default();
            for (name, content) in entries {
                zw.start_file(*name, opts).unwrap();
                zw.write_all(content.as_bytes()).unwrap();
            }
            zw.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn extracts_docx_headings_paragraphs_and_tables_with_vietnamese() {
        let doc_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Bài 2: Mạng Máy Tính</w:t></w:r></w:p>
            <w:p><w:r><w:t>Nội dung ôn tập tầng giao vận TCP/UDP.</w:t></w:r></w:p>
            <w:tbl>
              <w:tr><w:tc><w:p><w:r><w:t>Giao thức</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Đặc điểm</w:t></w:r></w:p></w:tc></w:tr>
              <w:tr><w:tc><w:p><w:r><w:t>TCP</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Tin cậy</w:t></w:r></w:p></w:tc></w:tr>
            </w:tbl>
          </w:body>
        </w:document>"#;
        let bytes = build_zip(&[("word/document.xml", doc_xml)]);
        let res = extract_document_from_bytes(&bytes, "docs/Bai 2.docx", 16_000);
        match res {
            DocumentExtraction::ExtractedText { format, markdown, .. } => {
                assert_eq!(format, "DOCX");
                assert!(markdown.contains("# Bài 2: Mạng Máy Tính"));
                assert!(markdown.contains("Nội dung ôn tập tầng giao vận TCP/UDP."));
                assert!(markdown.contains("| Giao thức | Đặc điểm |"));
                assert!(markdown.contains("| TCP | Tin cậy |"));
            }
            other => panic!("expected ExtractedText, got {other:?}"),
        }
    }

    #[test]
    fn extracts_xlsx_sheets_and_shared_strings() {
        let wb = r#"<workbook><sheets><sheet name="DoanhThu" sheetId="1"/></sheets></workbook>"#;
        let ss = r#"<sst><si><t>Tháng</t></si><si><t>Doanh thu</t></si><si><t>Tháng 1</t></si></sst>"#;
        let sh1 = r#"<worksheet><sheetData>
            <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
            <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1500</v></c></row>
        </sheetData></worksheet>"#;
        let bytes = build_zip(&[
            ("xl/workbook.xml", wb),
            ("xl/sharedStrings.xml", ss),
            ("xl/worksheets/sheet1.xml", sh1),
        ]);
        let res = extract_document_from_bytes(&bytes, "data.xlsx", 16_000);
        match res {
            DocumentExtraction::ExtractedText { format, markdown, .. } => {
                assert_eq!(format, "XLSX");
                assert!(markdown.contains("## Sheet: DoanhThu"));
                assert!(markdown.contains("| Tháng | Doanh thu |"));
                assert!(markdown.contains("| Tháng 1 | 1500 |"));
            }
            other => panic!("expected ExtractedText, got {other:?}"),
        }
    }

    #[test]
    fn extracts_pptx_slides_in_numeric_order_with_notes() {
        let s1 = r#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Giới thiệu Chương 1</a:t></a:r></a:p><a:p><a:r><a:t>Kiến trúc hệ thống</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#;
        let s2 = r#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Tổng kết bài học</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#;
        let n1 = r#"<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Nhấn mạnh phần bài tập cuối giờ</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>"#;
        let bytes = build_zip(&[
            ("ppt/slides/slide2.xml", s2),
            ("ppt/slides/slide1.xml", s1),
            ("ppt/notesSlides/notesSlide1.xml", n1),
        ]);
        let res = extract_document_from_bytes(&bytes, "lecture.pptx", 16_000);
        match res {
            DocumentExtraction::ExtractedText { format, markdown, sections } => {
                assert_eq!(format, "PPTX");
                assert_eq!(sections, Some(2));
                let pos1 = markdown.find("## Slide 1").unwrap();
                let pos2 = markdown.find("## Slide 2").unwrap();
                assert!(pos1 < pos2, "Slide 1 must appear before Slide 2");
                assert!(markdown.contains("Giới thiệu Chương 1"));
                assert!(markdown.contains("Nhấn mạnh phần bài tập cuối giờ"));
            }
            other => panic!("expected ExtractedText, got {other:?}"),
        }
    }

    #[test]
    fn detects_scanned_or_invalid_pdf_and_routes_to_visual_upload() {
        let fake_scan = b"%PDF-1.4\n% minimal image-only placeholder without text stream\n%%EOF";
        let res = extract_document_from_bytes(fake_scan, "scan.pdf", 16_000);
        match res {
            DocumentExtraction::NeedsVisualUpload { format, .. } => {
                assert_eq!(format, "PDF");
            }
            other => panic!("expected NeedsVisualUpload, got {other:?}"),
        }
    }

    #[test]
    fn extracts_windows_backslash_docx_zip_entries() {
        let doc_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body><w:p><w:r><w:t>DOCX_BACKSLASH_OK_103</w:t></w:r></w:p></w:body>
        </w:document>"#;
        let bytes = build_zip(&[("word\\document.xml", doc_xml)]);
        let res = extract_document_from_bytes(&bytes, "win_archive.docx", 16_000);
        match res {
            DocumentExtraction::ExtractedText { format, markdown, .. } => {
                assert_eq!(format, "DOCX");
                assert!(markdown.contains("DOCX_BACKSLASH_OK_103"));
            }
            other => panic!("expected ExtractedText for backslash zip entry, got {other:?}"),
        }
    }

    #[test]
    fn extracts_rtf_with_unicode_vietnamese_escapes() {
        // \u244? = ô, \u7853? = ậ
        let rtf = br#"{\rtf1\ansi{\fonttbl\f0 Arial;}T\u244?m t\u7855?t b\u224?i h\u7885?c\par M\u7909?c 1: C\u417? b\u7843?n}"#;
        let res = extract_document_from_bytes(rtf, "notes.rtf", 16_000);
        match res {
            DocumentExtraction::ExtractedText { format, markdown, .. } => {
                assert_eq!(format, "RTF");
                assert!(markdown.contains("Tôm tắt bài học"));
                assert!(markdown.contains("Mục 1: Cơ bản"));
            }
            other => panic!("expected ExtractedText, got {other:?}"),
        }
    }
}
