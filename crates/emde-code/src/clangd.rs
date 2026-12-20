use crate::cache::fnv1a_64;
use crate::macros::InactiveRegion;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClangdStatus {
    pub available: bool,
    pub running: bool,
    pub binary_path: Option<String>,
    pub mode: String, // "clangd" | "static-fallback"
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspHoverInfo {
    pub contents: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDefinitionInfo {
    pub file_path: String,
    pub line: usize, // 1-based
    pub col: usize,  // 1-based
}

/// Probe for an installed `clangd` binary without spawning it (strict cold-start discipline).
/// Checks `EMDE_CLANGD_PATH`, `PATH`, standard LLVM/MSYS2/Scoop paths, and JetBrains CLion bundles.
/// Caches the discovered binary path keyed by `(EMDE_CLANGD_PATH, PATH)` while re-checking `is_file()`.
pub fn discover_clangd_binary() -> Option<PathBuf> {
    static CLANGD_BIN_CACHE: OnceLock<Mutex<Option<(String, Option<PathBuf>)>>> = OnceLock::new();
    let env_key = format!(
        "{}|{}",
        std::env::var("EMDE_CLANGD_PATH").unwrap_or_default(),
        std::env::var("PATH").unwrap_or_default()
    );
    let cache = CLANGD_BIN_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((ref cached_key, ref cached_path)) = *guard {
            if cached_key == &env_key {
                match cached_path {
                    Some(p) if p.is_file() => return Some(p.clone()),
                    None => return None,
                    Some(_) => {} // File removed on disk -> fall through and re-probe
                }
            }
        }
    }

    let found = discover_clangd_binary_uncached();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((env_key, found.clone()));
    }
    found
}

fn discover_clangd_binary_uncached() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("EMDE_CLANGD_PATH") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return Some(p);
        }
    }

    if let Ok(path_var) = std::env::var("PATH") {
        let sep = if cfg!(windows) { ';' } else { ':' };
        let exe_name = if cfg!(windows) { "clangd.exe" } else { "clangd" };
        for dir in path_var.split(sep) {
            let candidate = Path::new(dir).join(exe_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    #[cfg(windows)]
    {
        for fallback in [
            r"C:\Program Files\LLVM\bin\clangd.exe",
            r"C:\Program Files (x86)\LLVM\bin\clangd.exe",
            r"C:\msys64\clang64\bin\clangd.exe",
            r"C:\msys64\mingw64\bin\clangd.exe",
            r"C:\msys64\ucrt64\bin\clangd.exe",
        ] {
            let p = PathBuf::from(fallback);
            if p.is_file() {
                return Some(p);
            }
        }

        if let Ok(profile) = std::env::var("USERPROFILE") {
            let scoop = PathBuf::from(&profile).join(r"scoop\apps\llvm\current\bin\clangd.exe");
            if scoop.is_file() {
                return Some(scoop);
            }
        }

        if let Some(clion_bin) = discover_windows_clion_clangd() {
            return Some(clion_bin);
        }

        if let Some(vscode_bin) = discover_windows_vscode_clangd() {
            return Some(vscode_bin);
        }
    }

    None
}

#[cfg(windows)]
fn check_clion_dir_for_clangd(clion_root: &Path) -> Option<PathBuf> {
    for rel in [
        r"bin\clang\win\x64\bin\clangd.exe",
        r"bin\clang\win\x64\clangd.exe",
        r"bin\clang\win\arm64\bin\clangd.exe",
        r"bin\clang\win\clangd.exe",
    ] {
        let p = clion_root.join(rel);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

#[cfg(windows)]
fn discover_windows_clion_clangd() -> Option<PathBuf> {
    let mut parent_roots: Vec<PathBuf> = vec![
        PathBuf::from(r"C:\Program Files\JetBrains"),
        PathBuf::from(r"C:\Program Files (x86)\JetBrains"),
    ];
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        parent_roots.push(PathBuf::from(&local_app).join("Programs"));
        let tb = PathBuf::from(&local_app).join(r"JetBrains\Toolbox\apps\CLion");
        if tb.is_dir() {
            if let Some(found) = check_clion_dir_for_clangd(&tb) {
                return Some(found);
            }
            // Toolbox channel layout: apps\CLion\ch-0\<version>\bin\clang\win\x64\bin\clangd.exe
            if let Ok(rd) = std::fs::read_dir(&tb) {
                let mut ch_dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
                ch_dirs.sort();
                ch_dirs.reverse();
                for ch in ch_dirs {
                    if let Some(found) = check_clion_dir_for_clangd(&ch) {
                        return Some(found);
                    }
                    if let Ok(vrd) = std::fs::read_dir(&ch) {
                        let mut vers: Vec<PathBuf> = vrd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
                        vers.sort();
                        vers.reverse();
                        for v in vers {
                            if let Some(found) = check_clion_dir_for_clangd(&v) {
                                return Some(found);
                            }
                        }
                    }
                }
            }
        }
    }
    for drive in ["C:", "D:", "E:"] {
        for sub in ["Software", "JetBrains", r"Program Files\JetBrains", "Tools", "Dev"] {
            parent_roots.push(PathBuf::from(format!(r"{drive}\{sub}")));
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    for root in parent_roots {
        let Ok(rd) = std::fs::read_dir(&root) else { continue };
        for entry in rd.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name_l = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name_l.starts_with("clion") {
                candidates.push(path);
            }
        }
    }
    // Prefer newest CLion version (e.g. `CLion 2026.1.3` over `CLion 2024.x`)
    candidates.sort();
    candidates.reverse();
    for dir in candidates {
        if let Some(found) = check_clion_dir_for_clangd(&dir) {
            return Some(found);
        }
    }
    None
}

#[cfg(windows)]
fn discover_windows_vscode_clangd() -> Option<PathBuf> {
    let appdata = std::env::var("APPDATA").ok()?;
    let install_root = PathBuf::from(appdata)
        .join(r"Code\User\globalStorage\llvm-vs-code-extensions.vscode-clangd\install");
    let Ok(rd) = std::fs::read_dir(&install_root) else { return None };
    let mut vers: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    vers.sort();
    vers.reverse();
    for vdir in vers {
        let Ok(sub_rd) = std::fs::read_dir(&vdir) else { continue };
        for sub in sub_rd.flatten() {
            let p = sub.path().join(r"bin\clangd.exe");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn path_to_file_uri(path: &Path) -> String {
    let norm = path.to_string_lossy().replace('\\', "/");
    if norm.starts_with('/') {
        format!("file://{norm}")
    } else {
        format!("file:///{norm}")
    }
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn file_uri_to_path(uri: &str) -> String {
    let path = percent_decode_utf8(uri.strip_prefix("file://").unwrap_or(uri));
    if path.starts_with('/') && path.as_bytes().get(2) == Some(&b':') {
        path[1..].to_owned()
    } else {
        path
    }
}

// clangd publishes inactive ranges asynchronously, including an empty list for
// an entirely active document. Missing notifications must retain static analysis.
#[derive(Default)]
struct InactiveReports {
    files: Mutex<HashMap<String, Vec<InactiveRegion>>>,
    ready: Condvar,
}

impl InactiveReports {
    fn receive(&self, params: &Value) -> Option<()> {
        let uri = params["textDocument"]["uri"].as_str()?;
        let ranges = params["regions"].as_array()?;
        let mut lines = Vec::with_capacity(ranges.len());
        for range in ranges {
            let start_line = range["start"]["line"].as_u64()? as usize + 1;
            let end = &range["end"];
            let end_line = end["line"].as_u64()? as usize
                + usize::from(end["character"].as_u64()? != 0);
            if end_line >= start_line {
                lines.push(InactiveRegion {
                    start_line,
                    end_line,
                    condition: String::new(),
                });
            }
        }
        self.files.lock().ok()?.insert(file_uri_to_path(uri), lines);
        self.ready.notify_all();
        Some(())
    }
}

/// Lazy-loaded `clangd` JSON-RPC stdio client.
/// Never starts on app cold launch; starts ONLY when explicitly requested in non-write mode
/// with a valid compile database and available `clangd` executable.
pub struct ClangdClient {
    child: Child,
    stdin: Mutex<ChildStdin>,
    next_id: AtomicI64,
    pending: Arc<Mutex<HashMap<i64, mpsc::Sender<Value>>>>,
    inactive: Arc<InactiveReports>,
    opened_versions: Mutex<HashMap<String, (i32, u64, usize)>>,
    pub binary_path: PathBuf,
}

impl Drop for ClangdClient {
    fn drop(&mut self) {
        let _ = self.send_notification("exit", json!({}));
        let _ = self.child.kill();
    }
}

impl ClangdClient {
    pub fn start(
        workspace_root: &Path,
        compile_commands_dir: &Path,
    ) -> Result<Self, String> {
        let bin = discover_clangd_binary()
            .ok_or_else(|| "未检测到本机 clangd，已自动降级为 Tree-sitter + 静态预处理器引擎".to_string())?;

        let mut cmd = Command::new(&bin);
        cmd.arg(format!("--compile-commands-dir={}", compile_commands_dir.display()))
            .arg("--background-index")
            .arg("--header-insertion=never")
            .arg("--clang-tidy=false")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动 clangd 失败: {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "clangd stdin 不可用".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "clangd stdout 不可用".to_string())?;

        let pending: Arc<Mutex<HashMap<i64, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);
        let inactive = Arc::new(InactiveReports::default());
        let reports = Arc::clone(&inactive);

        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut content_len: Option<usize> = None;
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => return,
                        Ok(_) => {
                            let trimmed = line.trim();
                            if trimmed.is_empty() {
                                break;
                            }
                            if let Some(rest) = trimmed.strip_prefix("Content-Length:") {
                                content_len = rest.trim().parse::<usize>().ok();
                            }
                        }
                    }
                }
                let Some(len) = content_len else { continue };
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).is_err() {
                    return;
                }
                if let Ok(msg) = serde_json::from_slice::<Value>(&body) {
                    if msg["method"] == "textDocument/inactiveRegions" {
                        reports.receive(&msg["params"]);
                    } else if let Some(id) = msg.get("id").and_then(|v| v.as_i64()) {
                        if let Some(tx) = pending_reader.lock().ok().and_then(|mut g| g.remove(&id)) {
                            let _ = tx.send(msg);
                        }
                    }
                }
            }
        });

        let client = Self {
            child,
            stdin: Mutex::new(stdin),
            next_id: AtomicI64::new(1),
            pending,
            inactive,
            opened_versions: Mutex::new(HashMap::new()),
            binary_path: bin,
        };

        let root_uri = path_to_file_uri(workspace_root);
        let init_params = json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
            "capabilities": {
                "textDocument": {
                    "hover": { "contentFormat": ["markdown", "plaintext"] },
                    "definition": { "linkSupport": false },
                    "inactiveRegionsCapabilities": { "inactiveRegions": true }
                }
            }
        });

        let _ = client.send_request("initialize", init_params, Duration::from_secs(3))?;
        let _ = client.send_notification("initialized", json!({}));
        Ok(client)
    }

    fn write_frame(&self, payload: &Value) -> Result<(), String> {
        let body = serde_json::to_string(payload).map_err(|e| e.to_string())?;
        let header = format!("Content-Length: {}\r\n\r\n", body.len());
        let mut guard = self.stdin.lock().map_err(|e| e.to_string())?;
        guard.write_all(header.as_bytes()).map_err(|e| e.to_string())?;
        guard.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
        guard.flush().map_err(|e| e.to_string())
    }

    fn send_notification(&self, method: &str, params: Value) -> Result<(), String> {
        self.write_frame(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        }))
    }

    fn send_request_async(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(i64, mpsc::Receiver<Value>), String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        if let Ok(mut guard) = self.pending.lock() {
            guard.insert(id, tx);
        }
        if let Err(err) = self.write_frame(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        })) {
            if let Ok(mut guard) = self.pending.lock() {
                guard.remove(&id);
            }
            return Err(err);
        }
        Ok((id, rx))
    }

    fn recv_request(
        &self,
        id: i64,
        rx: mpsc::Receiver<Value>,
        method: &str,
        timeout: Duration,
    ) -> Result<Value, String> {
        rx.recv_timeout(timeout).map_err(|_| {
            if let Ok(mut guard) = self.pending.lock() {
                guard.remove(&id);
            }
            format!("clangd 请求超时: {method}")
        })
    }

    fn send_request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let (id, rx) = self.send_request_async(method, params)?;
        self.recv_request(id, rx, method, timeout)
    }

    /// Synchronize either a real anchored file or a virtual free-snippet `.c` document.
    /// Skips redundant `textDocument/didChange` notifications when the document content hash matches.
    pub fn sync_document(&self, file_path: &Path, language_id: &str, text: &str) -> Result<String, String> {
        let uri = path_to_file_uri(file_path);
        let content_hash = fnv1a_64(text.as_bytes());
        let content_len = text.len();
        let mut versions = self.opened_versions.lock().map_err(|e| e.to_string())?;
        if let Some((ver, last_hash, last_len)) = versions.get_mut(&uri) {
            if *last_hash == content_hash && *last_len == content_len {
                return Ok(uri);
            }
            *ver += 1;
            *last_hash = content_hash;
            *last_len = content_len;
            let v = *ver;
            if let Ok(mut files) = self.inactive.files.lock() {
                files.remove(&file_uri_to_path(&uri));
            }
            self.send_notification(
                "textDocument/didChange",
                json!({
                    "textDocument": { "uri": uri, "version": v },
                    "wantDiagnostics": true,
                    "contentChanges": [{ "text": text }]
                }),
            )?;
        } else {
            versions.insert(uri.clone(), (1, content_hash, content_len));
            self.send_notification(
                "textDocument/didOpen",
                json!({
                    "textDocument": {
                        "uri": uri,
                        "languageId": language_id,
                        "version": 1,
                        "text": text
                    }
                }),
            )?;
        }
        Ok(uri)
    }

    pub fn inactive_regions(
        &self,
        file_path: &Path,
        language: &str,
        text: &str,
    ) -> Option<Vec<InactiveRegion>> {
        let uri = self.sync_document(file_path, language, text).ok()?;
        let path = file_uri_to_path(&uri);
        let reports = self.inactive.files.lock().ok()?;
        let cached = reports.contains_key(&path);
        let (reports, _) = self.inactive.ready
            .wait_timeout_while(reports, Duration::from_millis(900), |map| !map.contains_key(&path))
            .ok()?;
        // During a preamble rebuild clangd can immediately supersede a provisional
        // report for the same version. Let that burst settle off the UI thread.
        let first = reports.get(&path)?;
        let reports = if cached {
            reports
        } else {
            let initial = first.clone();
            self.inactive.ready
                .wait_timeout_while(reports, Duration::from_millis(80), |map| map.get(&path) == Some(&initial))
                .ok()?.0
        };
        let lines = reports.get(&path)?.clone();
        drop(reports);
        let versions = self.opened_versions.lock().ok()?;
        let (_, hash, len) = versions.get(&uri)?;
        (*len == text.len() && *hash == fnv1a_64(text.as_bytes())).then_some(lines)
    }

    pub fn hover(&self, uri: &str, line0: usize, col0: usize) -> Option<LspHoverInfo> {
        let resp = self
            .send_request(
                "textDocument/hover",
                json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line0, "character": col0 }
                }),
                Duration::from_millis(800),
            )
            .ok()?;
        parse_hover_response(&resp)
    }

    pub fn references(&self, uri: &str, line0: usize, col0: usize) -> Option<Vec<LspDefinitionInfo>> {
        let response = self.send_request(
            "textDocument/references",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line0, "character": col0 },
                "context": { "includeDeclaration": true }
            }),
            Duration::from_secs(3),
        ).ok()?;
        response.get("result")?.as_array()?.iter().map(parse_location).collect()
    }

    pub fn definition(&self, uri: &str, line0: usize, col0: usize) -> Option<LspDefinitionInfo> {
        let resp = self
            .send_request(
                "textDocument/definition",
                json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line0, "character": col0 }
                }),
                Duration::from_millis(1600),
            )
            .ok()?;
        parse_definition_response(&resp)
    }

    /// Pipelined parallel `textDocument/definition` + `textDocument/hover` query:
    /// dispatches both JSON-RPC frames back-to-back before awaiting responses so clangd
    /// evaluates both in one roundtrip instead of two sequential waits.
    pub fn definition_and_hover(
        &self,
        uri: &str,
        line0: usize,
        col0: usize,
    ) -> (Option<LspDefinitionInfo>, Option<LspHoverInfo>) {
        let params = json!({
            "textDocument": { "uri": uri },
            "position": { "line": line0, "character": col0 }
        });
        let started = Instant::now();
        let def_req = self.send_request_async("textDocument/definition", params.clone());
        let hover_req = self.send_request_async("textDocument/hover", params);

        let def = match def_req {
            Ok((id, rx)) => self
                .recv_request(id, rx, "textDocument/definition", Duration::from_millis(1600))
                .ok()
                .and_then(|resp| parse_definition_response(&resp)),
            Err(_) => None,
        };
        let hover = match hover_req {
            Ok((id, rx)) => {
                // Hover was sent concurrently with definition; give it at least 250ms after def settles,
                // capped by a generous 1600ms total budget from dispatch.
                let elapsed = started.elapsed();
                let remaining = Duration::from_millis(1600)
                    .saturating_sub(elapsed)
                    .max(Duration::from_millis(250))
                    .min(Duration::from_millis(800));
                self.recv_request(id, rx, "textDocument/hover", remaining)
                    .ok()
                    .and_then(|resp| parse_hover_response(&resp))
            }
            Err(_) => None,
        };
        (def, hover)
    }
}

fn parse_hover_response(resp: &Value) -> Option<LspHoverInfo> {
    let result = resp.get("result")?;
    let contents = result.get("contents")?;
    let text = if let Some(val) = contents.get("value").and_then(|v| v.as_str()) {
        val.to_string()
    } else if let Some(s) = contents.as_str() {
        s.to_string()
    } else {
        return None;
    };
    if text.trim().is_empty() {
        None
    } else {
        Some(LspHoverInfo { contents: text })
    }
}

fn parse_definition_response(resp: &Value) -> Option<LspDefinitionInfo> {
    let result = resp.get("result")?;
    let loc = if result.is_array() {
        result.as_array()?.first()?
    } else {
        result
    };
    parse_location(loc)
}

fn parse_location(loc: &Value) -> Option<LspDefinitionInfo> {
    let target_uri = loc.get("uri")?.as_str()?;
    let start = loc.get("range")?.get("start")?;
    Some(LspDefinitionInfo {
        file_path: file_uri_to_path(target_uri),
        line: start.get("line")?.as_u64()? as usize + 1,
        col: start.get("character")?.as_u64()? as usize + 1,
    })
}

/// High-level status summary suitable for StatusBar & Engine Log drawer.
pub fn probe_clangd_status(running: bool) -> ClangdStatus {
    match discover_clangd_binary() {
        Some(path) => ClangdStatus {
            available: true,
            running,
            binary_path: Some(path.to_string_lossy().replace('\\', "/")),
            mode: if running {
                "clangd".to_string()
            } else {
                "static-fallback".to_string()
            },
            message: if running {
                "clangd 语义引擎运行中".to_string()
            } else {
                "clangd 就绪（按需懒加载）".to_string()
            },
        },
        None => ClangdStatus {
            available: false,
            running: false,
            binary_path: None,
            mode: "static-fallback".to_string(),
            message: "Tree-sitter 静态语义引擎（未检测到本机 clangd）".to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a local clangd"]
    fn references_include_declaration_and_use() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("references.c");
        let source = "int pin;\nint read_pin(void) { return pin; }\n";
        std::fs::write(&path, source).unwrap();
        let client = ClangdClient::start(dir.path(), dir.path()).unwrap();
        let uri = client.sync_document(&path, "c", source).unwrap();
        let hits = client.references(&uri, 0, 4).unwrap();
        assert!(hits.iter().any(|h| (h.line, h.col) == (1, 5)));
        assert!(hits.iter().any(|h| (h.line, h.col) == (2, 29)));
    }

    #[test]
    #[ignore = "requires a local clangd"]
    fn reports_inactive_branches_for_live_source() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("branches.c");
        let source = "#if 0\nint hidden;\n#endif\n";
        std::fs::write(&path, source).unwrap();
        let client = ClangdClient::start(dir.path(), dir.path()).unwrap();
        let rows = client.inactive_regions(&path, "c", source).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0].start_line, rows[0].end_line), (2, 2));
        let changed = "#if 1\nint visible;\n#endif\n";
        assert!(client.inactive_regions(&path, "c", changed).unwrap().is_empty());
    }

    #[test]
    fn inactive_reports_are_per_file_and_use_inclusive_one_based_lines() {
        let reports = InactiveReports::default();
        let mut params = json!({
            "textDocument": {"uri":"file:///D%3A/src/a.c"},
            "regions":[
                {"start":{"line":1,"character":0},"end":{"line":3,"character":0}},
                {"start":{"line":5,"character":0},"end":{"line":5,"character":6}}
            ]
        });
        reports.receive(&params).unwrap();
        params["textDocument"]["uri"] = json!("file:///D%3A/src/b.c");
        params["regions"] = json!([]);
        reports.receive(&params).unwrap();
        let files = reports.files.lock().unwrap();
        let lines = &files["D:/src/a.c"];
        assert_eq!((lines[0].start_line, lines[0].end_line), (2, 3));
        assert_eq!((lines[1].start_line, lines[1].end_line), (6, 6));
        assert!(files["D:/src/b.c"].is_empty());
    }

    #[test]
    fn decodes_windows_percent_encoded_file_uris() {
        assert_eq!(
            file_uri_to_path("file:///D%3A/Desktop/my%20workspace/uart.h"),
            "D:/Desktop/my workspace/uart.h"
        );
        assert_eq!(
            file_uri_to_path("file:///C%3a/Code/%E6%B5%8B%E8%AF%95/main.c"),
            "C:/Code/测试/main.c"
        );
    }
}
