use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Files modified within this window are re-verified by content hash to avoid Windows
/// coarse system-clock timestamp quantization (default 15.625 ms tick).
const RACY_WINDOW_NS: u128 = 30_000_000; // 30 ms
const MAX_FILE_CACHE_ENTRIES: usize = 4096;
const MAX_PROJECT_CACHE_ENTRIES: usize = 64;
/// Safety ceiling preventing pathological accidental scans (e.g. opening `C:\`),
/// while never truncating real embedded firmware repositories.
const MAX_SCAN_FILES: usize = 16_384;

static ACCESS_TICK: AtomicU64 = AtomicU64::new(1);

#[inline]
fn next_tick() -> u64 {
    ACCESS_TICK.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileStamp {
    pub len: u64,
    pub modified_nanos: u128,
}

#[derive(Debug, Clone)]
pub(crate) struct CachedMacroDef {
    pub name: String,
    pub params: Option<Vec<String>>,
    pub body: String,
    pub source_line: usize,
}

#[derive(Debug, Clone)]
pub(crate) struct CachedEnumerator {
    pub name: String,
    pub raw_expr: Option<String>,
    pub line_no: usize,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct CachedEnumFileIndex {
    pub groups: Vec<Vec<CachedEnumerator>>,
    pub names: HashSet<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct CachedSymbol {
    pub name: String,
    pub kind: &'static str,
    pub start_line: usize,
    pub end_line: usize,
    pub signature: String,
}

#[derive(Debug, Clone)]
pub(crate) struct CachedStructField {
    pub struct_name: String,
    pub field_name: String,
    pub line_no: usize,
    pub signature: String,
}

/// Unified single-pass Tree-sitter AST index per source file.
/// Eliminates redundant parses across symbol lookup, Ctrl+K listing, struct field lookup,
/// enum evaluation, and hidden-pointer typedef resolution.
#[derive(Debug, Default)]
pub(crate) struct CachedFileIndex {
    pub all_def_symbols: HashMap<String, CachedSymbol>,
    pub direct_top_symbols: Vec<CachedSymbol>,
    pub struct_fields: Vec<CachedStructField>,
    pub enums: CachedEnumFileIndex,
    pub hidden_typedefs: HashMap<String, String>,
}

pub struct CachedFile {
    pub path: PathBuf,
    pub path_hash: u64,
    pub stamp: FileStamp,
    pub content_hash: u64,
    pub content: Arc<String>,
    pub has_define: bool,
    pub has_enum: bool,
    pub has_struct_or_union: bool,
    pub has_typedef: bool,
    last_used: AtomicU64,
    pub(crate) defines: OnceLock<Arc<Vec<CachedMacroDef>>>,
    pub(crate) ast_index: OnceLock<Arc<CachedFileIndex>>,
}

impl CachedFile {
    #[inline]
    pub(crate) fn touch(&self) {
        self.last_used.store(next_tick(), Ordering::Relaxed);
    }

    #[inline]
    fn last_used_tick(&self) -> u64 {
        self.last_used.load(Ordering::Relaxed)
    }
}

pub(crate) struct ScannedProjectFiles {
    pub files: Arc<Vec<Arc<CachedFile>>>,
    pub impl_first_files: Arc<Vec<Arc<CachedFile>>>,
    pub ref_files: Arc<Vec<Arc<CachedFile>>>,
    pub files_fingerprint: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ProjectDefinesKey {
    workspace_root: PathBuf,
    search_root: PathBuf,
    cli_hash: u64,
}

struct CachedProjectDefines {
    files_fingerprint: u64,
    defines: Arc<HashMap<String, crate::macros::MacroDef>>,
    last_used: AtomicU64,
}

impl CachedProjectDefines {
    #[inline]
    fn touch(&self) {
        self.last_used.store(next_tick(), Ordering::Relaxed);
    }

    #[inline]
    fn last_used_tick(&self) -> u64 {
        self.last_used.load(Ordering::Relaxed)
    }
}

static FILE_CACHE: OnceLock<RwLock<HashMap<PathBuf, Arc<CachedFile>>>> = OnceLock::new();
static PROJECT_DEFINES_CACHE: OnceLock<RwLock<HashMap<ProjectDefinesKey, CachedProjectDefines>>> =
    OnceLock::new();

struct ValidationScope {
    depth: usize,
    files: HashMap<PathBuf, Arc<CachedFile>>,
    scans: HashMap<PathBuf, Arc<ScannedProjectFiles>>,
    header_scans: HashMap<(PathBuf, usize, usize), Arc<Vec<Arc<CachedFile>>>>,
}

thread_local! {
    static VALIDATION_SCOPE: RefCell<ValidationScope> = RefCell::new(ValidationScope {
        depth: 0,
        files: HashMap::new(),
        scans: HashMap::new(),
        header_scans: HashMap::new(),
    });
}

/// Scope that deduplicates filesystem scans across multiple sub-queries executed within a single
/// IPC request (e.g. `lookup_code_symbol`), while guaranteeing fresh validation on the next call.
pub fn with_validation_scope<T>(f: impl FnOnce() -> T) -> T {
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            VALIDATION_SCOPE.with(|cell| {
                let mut scope = cell.borrow_mut();
                scope.depth = scope.depth.saturating_sub(1);
                if scope.depth == 0 {
                    scope.files.clear();
                    scope.scans.clear();
                    scope.header_scans.clear();
                }
            });
        }
    }
    VALIDATION_SCOPE.with(|cell| {
        cell.borrow_mut().depth += 1;
    });
    let _guard = Guard;
    f()
}

fn file_cache() -> &'static RwLock<HashMap<PathBuf, Arc<CachedFile>>> {
    FILE_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn project_defines_cache() -> &'static RwLock<HashMap<ProjectDefinesKey, CachedProjectDefines>> {
    PROJECT_DEFINES_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

/// Strip Windows verbatim path prefixes (`\\?\UNC\` and `\\?\`) and normalize lexical separators
/// so `FILE_CACHE`, `VALIDATION_SCOPE`, `PROJECT_DEFINES_CACHE`, and `invalidate_workspace`
/// always agree on the exact same key format.
pub fn normalize_cache_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let stripped: String = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    };

    #[cfg(windows)]
    let cleaned_input = {
        let mut s = stripped.replace('/', "\\");
        let bytes = s.as_bytes();
        if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_lowercase() {
            let upper = (bytes[0] as char).to_ascii_uppercase();
            s.replace_range(0..1, &upper.to_string());
        }
        s
    };
    #[cfg(not(windows))]
    let cleaned_input = stripped;

    let p = Path::new(&cleaned_input);
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        out
    }
}

/// Canonicalize an existing path and normalize away Windows `\\?\` verbatim prefixes.
pub fn canonical_normalized(path: &Path) -> PathBuf {
    match fs::canonicalize(path) {
        Ok(c) => normalize_cache_path(&c),
        Err(_) => normalize_cache_path(path),
    }
}

#[cfg(windows)]
fn path_starts_with_norm(path: &Path, prefix: &Path) -> bool {
    let p_str = path.to_string_lossy().replace('/', "\\");
    let pre_str = prefix.to_string_lossy().replace('/', "\\");
    let pre_trim = pre_str.trim_end_matches('\\');
    if pre_trim.is_empty() {
        return false;
    }
    if p_str.len() < pre_trim.len() {
        return false;
    }
    if !p_str[..pre_trim.len()].eq_ignore_ascii_case(pre_trim) {
        return false;
    }
    p_str.len() == pre_trim.len() || p_str.as_bytes()[pre_trim.len()] == b'\\'
}

#[cfg(not(windows))]
fn path_starts_with_norm(path: &Path, prefix: &Path) -> bool {
    path.starts_with(prefix)
}

/// Compute a clean forward-slash relative path for `file` against the first matching root
/// in `roots`, resilient to Windows `\\?\`, separator, drive-letter case, and 8.3 path differences.
pub(crate) fn relative_slash_path(file: &Path, roots: &[&Path]) -> String {
    let norm_file = normalize_cache_path(file);
    for root in roots {
        if let Ok(sub) = file.strip_prefix(root) {
            return sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
        }
        let norm_root = normalize_cache_path(root);
        if let Ok(sub) = norm_file.strip_prefix(&norm_root) {
            return sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
        }
        let canon_root = canonical_normalized(root);
        if let Ok(sub) = norm_file.strip_prefix(&canon_root) {
            return sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
        }
        #[cfg(windows)]
        {
            if path_starts_with_norm(&norm_file, &canon_root) {
                let f_str = norm_file.to_string_lossy().replace('\\', "/");
                let r_str = canon_root.to_string_lossy().replace('\\', "/");
                let r_trim = r_str.trim_end_matches('/');
                if f_str.len() > r_trim.len() {
                    return f_str[r_trim.len()..].trim_start_matches('/').to_string();
                }
            }
        }
    }
    norm_file
        .to_string_lossy()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string()
}

/// Decode C/C++/ASM/linker source bytes cleanly:
/// 1. Fast zero-copy UTF-8 path (stripping UTF-8 BOM if present).
/// 2. UTF-16 LE / BE BOM decoding.
/// 3. GB18030 (superset of GBK / GB2312) fallback so Chinese embedded Keil/IAR firmware
///    headers with non-UTF-8 comments are never silently dropped from symbol/macro indexing.
pub fn decode_source_bytes(bytes: Vec<u8>) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(s) = std::str::from_utf8(&bytes[3..]) {
            return s.to_string();
        }
        let (cow, _, _) = encoding_rs::GB18030.decode(&bytes[3..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(err) => {
            let raw = err.into_bytes();
            let (cow, _, _) = encoding_rs::GB18030.decode(&raw);
            cow.into_owned()
        }
    }
}

/// Read and decode a source file using UTF-8 fast path with UTF-16 BOM and GB18030/GBK fallback.
pub fn read_source_text(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    Some(decode_source_bytes(bytes))
}

#[inline]
pub(crate) fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[inline]
fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

#[inline]
fn metadata_mtime_nanos(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

#[inline]
fn stamp_from_metadata(meta: &fs::Metadata) -> FileStamp {
    FileStamp {
        len: meta.len(),
        modified_nanos: metadata_mtime_nanos(meta),
    }
}

#[inline]
fn is_mtime_trustworthy(now: u128, mtime: u128) -> bool {
    mtime > 0 && now >= mtime && (now - mtime) >= RACY_WINDOW_NS
}

fn build_cached_file(
    path: PathBuf,
    stamp: FileStamp,
    content: String,
    content_hash: u64,
) -> Arc<CachedFile> {
    let is_ld = crate::symbols::is_linker_path(&path);
    let is_asm_or_ld = is_ld || crate::symbols::is_asm_path(&path);
    let has_define = !is_ld && content.contains("#define");
    let has_enum = !is_asm_or_ld && content.contains("enum");
    let has_struct_or_union =
        !is_asm_or_ld && (content.contains("struct") || content.contains("union"));
    let has_typedef = !is_asm_or_ld && content.contains("typedef");
    let path_hash = fnv1a_64(path.to_string_lossy().as_bytes());
    Arc::new(CachedFile {
        path,
        path_hash,
        stamp,
        content_hash,
        content: Arc::new(content),
        has_define,
        has_enum,
        has_struct_or_union,
        has_typedef,
        last_used: AtomicU64::new(next_tick()),
        defines: OnceLock::new(),
        ast_index: OnceLock::new(),
    })
}

fn clone_with_new_stamp(old: &CachedFile, stamp: FileStamp) -> Arc<CachedFile> {
    let defines = OnceLock::new();
    if let Some(v) = old.defines.get() {
        let _ = defines.set(Arc::clone(v));
    }
    let ast_index = OnceLock::new();
    if let Some(v) = old.ast_index.get() {
        let _ = ast_index.set(Arc::clone(v));
    }
    Arc::new(CachedFile {
        path: old.path.clone(),
        path_hash: old.path_hash,
        stamp,
        content_hash: old.content_hash,
        content: Arc::clone(&old.content),
        has_define: old.has_define,
        has_enum: old.has_enum,
        has_struct_or_union: old.has_struct_or_union,
        has_typedef: old.has_typedef,
        last_used: AtomicU64::new(next_tick()),
        defines,
        ast_index,
    })
}

fn record_scoped_file(path: &Path, entry: &Arc<CachedFile>) {
    VALIDATION_SCOPE.with(|cell| {
        let mut scope = cell.borrow_mut();
        if scope.depth > 0 {
            scope.files.insert(path.to_path_buf(), Arc::clone(entry));
        }
    });
}

/// Evict only the least-recently-used tail (~25%) when a bounded map exceeds capacity,
/// never cliff-wiping hot entries.
fn evict_lru_map<K, V, F>(map: &mut HashMap<K, V>, max_entries: usize, incoming: usize, tick_of: F)
where
    K: Eq + std::hash::Hash + Clone,
    F: Fn(&V) -> u64,
{
    if map.len() + incoming <= max_entries {
        return;
    }
    let quarter = (max_entries / 4).max(1);
    let desired_after = max_entries.saturating_sub(quarter.max(incoming));
    let to_remove = map.len().saturating_sub(desired_after);
    if to_remove == 0 {
        return;
    }
    let mut ranked: Vec<(u64, K)> = map.iter().map(|(k, v)| (tick_of(v), k.clone())).collect();
    if to_remove < ranked.len() {
        ranked.select_nth_unstable_by_key(to_remove, |(t, _)| *t);
        for (_, k) in ranked.into_iter().take(to_remove) {
            map.remove(&k);
        }
    } else {
        for (_, k) in ranked {
            map.remove(&k);
        }
    }
}

fn insert_file_cache_batch(items: Vec<(PathBuf, Arc<CachedFile>)>) {
    if items.is_empty() {
        return;
    }
    if let Ok(mut guard) = file_cache().write() {
        let new_keys = items
            .iter()
            .filter(|(p, _)| !guard.contains_key(p))
            .count();
        evict_lru_map(&mut guard, MAX_FILE_CACHE_ENTRIES, new_keys, |cf| {
            cf.last_used_tick()
        });
        for (p, entry) in items {
            guard.insert(p, entry);
        }
    }
}

enum LoadOutcome {
    Reused(Arc<CachedFile>),
    Updated(Arc<CachedFile>),
}

/// Single shared validation/load path for `get_or_load_file`, `scan_project_files`, and
/// `scan_header_files_in_dir` — guarantees identical racy-window hash checks, encoding fallback,
/// and LRU touch updates everywhere.
fn validate_or_load_file(
    norm_path: &Path,
    stamp: FileStamp,
    now: u128,
    existing: Option<Arc<CachedFile>>,
) -> Option<LoadOutcome> {
    if let Some(ref cached) = existing {
        if cached.stamp == stamp && is_mtime_trustworthy(now, stamp.modified_nanos) {
            cached.touch();
            return Some(LoadOutcome::Reused(Arc::clone(cached)));
        }
    }

    let content = read_source_text(norm_path)?;
    let content_hash = fnv1a_64(content.as_bytes());

    if let Some(cached) = existing {
        if cached.content_hash == content_hash && cached.content.len() == content.len() {
            if cached.stamp != stamp && is_mtime_trustworthy(now, stamp.modified_nanos) {
                let refreshed = clone_with_new_stamp(&cached, stamp);
                return Some(LoadOutcome::Updated(refreshed));
            }
            cached.touch();
            return Some(LoadOutcome::Reused(cached));
        }
    }

    let fresh = build_cached_file(norm_path.to_path_buf(), stamp, content, content_hash);
    Some(LoadOutcome::Updated(fresh))
}

/// Load a single source file through the mtime/size + racy-window content-hash validated cache.
pub fn get_or_load_file(path: &Path) -> Option<Arc<CachedFile>> {
    let fast_key = normalize_cache_path(path);
    let scoped = VALIDATION_SCOPE.with(|cell| {
        let scope = cell.borrow();
        if scope.depth > 0 {
            scope.files.get(&fast_key).cloned()
        } else {
            None
        }
    });
    if let Some(hit) = scoped {
        hit.touch();
        return Some(hit);
    }

    let meta = fs::metadata(&fast_key).ok()?;
    let stamp = stamp_from_metadata(&meta);
    let now = now_nanos();

    let (norm_key, existing) = {
        let hit = file_cache().read().ok().and_then(|g| g.get(&fast_key).cloned());
        if hit.is_some() {
            (fast_key, hit)
        } else {
            let canon = canonical_normalized(&fast_key);
            let hit2 = if canon != fast_key {
                file_cache().read().ok().and_then(|g| g.get(&canon).cloned())
            } else {
                None
            };
            (canon, hit2)
        }
    };

    let outcome = validate_or_load_file(&norm_key, stamp, now, existing)?;
    let loaded = match outcome {
        LoadOutcome::Reused(cf) => cf,
        LoadOutcome::Updated(cf) => {
            insert_file_cache_batch(vec![(norm_key.clone(), Arc::clone(&cf))]);
            cf
        }
    };
    record_scoped_file(&norm_key, &loaded);
    Some(loaded)
}

struct DiscoveredEntry {
    path: PathBuf,
    stamp: FileStamp,
    is_source: bool,
    is_ref: bool,
}

fn discover_entries_rec(
    dir: &Path,
    depth: usize,
    src_count: &mut usize,
    ref_count: &mut usize,
    out: &mut Vec<DiscoveredEntry>,
) {
    if depth > 7 || (*src_count >= MAX_SCAN_FILES && *ref_count >= MAX_SCAN_FILES) {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        if *src_count >= MAX_SCAN_FILES && *ref_count >= MAX_SCAN_FILES {
            break;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            let name = entry.file_name();
            if matches!(
                name.to_str(),
                Some(
                    ".git"
                        | ".emde"
                        | "node_modules"
                        | "target"
                        | "dist"
                        | "build"
                        | "Objects"
                        | "Listings"
                        | "Debug"
                        | "Release"
                )
            ) {
                continue;
            }
            discover_entries_rec(&path, depth + 1, src_count, ref_count, out);
        } else if ft.is_file() {
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            let is_c_family = ext.eq_ignore_ascii_case("h")
                || ext.eq_ignore_ascii_case("hpp")
                || ext.eq_ignore_ascii_case("hh")
                || ext.eq_ignore_ascii_case("hxx")
                || ext.eq_ignore_ascii_case("c")
                || ext.eq_ignore_ascii_case("cpp")
                || ext.eq_ignore_ascii_case("cc")
                || ext.eq_ignore_ascii_case("cxx");
            let is_asm = ext.eq_ignore_ascii_case("s")
                || ext.eq_ignore_ascii_case("asm")
                || ext.eq_ignore_ascii_case("a51");
            let is_linker = ext.eq_ignore_ascii_case("ld")
                || ext.eq_ignore_ascii_case("lds")
                || ext.eq_ignore_ascii_case("icf")
                || ext.eq_ignore_ascii_case("sct");
            let is_source = *src_count < MAX_SCAN_FILES
                && (is_c_family || ext.eq_ignore_ascii_case("rs") || is_asm || is_linker);
            let is_ref = *ref_count < MAX_SCAN_FILES
                && (is_c_family
                    || is_asm
                    || is_linker
                    || ext.eq_ignore_ascii_case("inl")
                    || ext.eq_ignore_ascii_case("inc"));
            if !is_source && !is_ref {
                continue;
            }
            // On Windows, `entry.metadata()` reads WIN32_FIND_DATAW in memory with ZERO extra syscalls!
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if is_source {
                *src_count += 1;
            }
            if is_ref {
                *ref_count += 1;
            }
            out.push(DiscoveredEntry {
                path,
                stamp: stamp_from_metadata(&meta),
                is_source,
                is_ref,
            });
        }
    }
}

/// Scan `root` once using `DirEntry::metadata()` (1 syscall per directory on Windows instead of
/// 1 syscall per file!), returning validated `Arc<CachedFile>` slices and a combined fingerprint.
/// Uses a single unified key per normalized `root` — zero conflicting `max_files` truncation caps.
pub(crate) fn scan_project_files(root: &Path) -> Arc<ScannedProjectFiles> {
    let norm_root = canonical_normalized(root);
    let scoped = VALIDATION_SCOPE.with(|cell| {
        let scope = cell.borrow();
        if scope.depth > 0 {
            scope.scans.get(&norm_root).cloned()
        } else {
            None
        }
    });
    if let Some(hit) = scoped {
        return hit;
    }

    let mut entries = Vec::new();
    let mut src_count = 0usize;
    let mut ref_count = 0usize;
    discover_entries_rec(&norm_root, 0, &mut src_count, &mut ref_count, &mut entries);
    entries.sort_by(|a, b| a.path.cmp(&b.path));

    let now = now_nanos();
    let mut files = Vec::with_capacity(src_count);
    let mut ref_files = Vec::with_capacity(ref_count);

    // Batch-lookup existing entries under a single read lock (avoids N lock acquisitions)
    let existing_batch: Vec<Option<Arc<CachedFile>>> = match file_cache().read() {
        Ok(guard) => entries.iter().map(|e| guard.get(&e.path).cloned()).collect(),
        Err(_) => vec![None; entries.len()],
    };

    let mut newly_loaded: Vec<(PathBuf, Arc<CachedFile>)> = Vec::new();
    for (entry, existing) in entries.into_iter().zip(existing_batch.into_iter()) {
        let Some(outcome) = validate_or_load_file(&entry.path, entry.stamp, now, existing) else {
            continue;
        };
        let cf = match outcome {
            LoadOutcome::Reused(cf) => cf,
            LoadOutcome::Updated(cf) => {
                newly_loaded.push((entry.path.clone(), Arc::clone(&cf)));
                cf
            }
        };

        if entry.is_source {
            files.push(Arc::clone(&cf));
        }
        if entry.is_ref {
            ref_files.push(cf);
        }
    }

    insert_file_cache_batch(newly_loaded);

    let files_fingerprint = compute_files_fingerprint(&files);
    let mut impl_first = files.clone();
    impl_first.sort_by(|a, b| {
        let tier = |p: &Path| -> u8 {
            match p
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .as_deref()
            {
                Some("h" | "hpp" | "hh" | "hxx") => 2,
                Some("s" | "asm" | "a51" | "ld" | "lds" | "icf" | "sct") => 1,
                _ => 0,
            }
        };
        tier(&a.path)
            .cmp(&tier(&b.path))
            .then_with(|| a.path.cmp(&b.path))
    });

    let scanned = Arc::new(ScannedProjectFiles {
        files: Arc::new(files),
        impl_first_files: Arc::new(impl_first),
        ref_files: Arc::new(ref_files),
        files_fingerprint,
    });

    VALIDATION_SCOPE.with(|cell| {
        let mut scope = cell.borrow_mut();
        if scope.depth > 0 {
            for cf in scanned.files.iter() {
                scope.files.insert(cf.path.clone(), Arc::clone(cf));
            }
            scope.scans.insert(norm_root, Arc::clone(&scanned));
        }
    });

    scanned
}

pub(crate) fn cached_source_files(root: &Path, max_files: usize) -> Vec<PathBuf> {
    scan_project_files(root)
        .files
        .iter()
        .take(max_files)
        .map(|f| f.path.clone())
        .collect()
}

/// Breadth-first scan of header files in an include/sysinc directory using `DirEntry::metadata()`
/// (zero extra per-file stat syscalls on Windows) + batch `FILE_CACHE` lookup + `ValidationScope` reuse.
pub(crate) fn scan_header_files_in_dir(
    dir: &Path,
    max_depth: usize,
    max_files: usize,
) -> Arc<Vec<Arc<CachedFile>>> {
    let norm_dir = canonical_normalized(dir);
    let key = (norm_dir.clone(), max_depth, max_files);
    let scoped = VALIDATION_SCOPE.with(|cell| {
        let scope = cell.borrow();
        if scope.depth > 0 {
            scope.header_scans.get(&key).cloned()
        } else {
            None
        }
    });
    if let Some(hit) = scoped {
        return hit;
    }

    let mut discovered: Vec<(PathBuf, FileStamp)> = Vec::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back((norm_dir, 0usize));

    while let Some((cur, depth)) = queue.pop_front() {
        if discovered.len() >= max_files {
            break;
        }
        let Ok(entries) = fs::read_dir(&cur) else {
            continue;
        };
        let mut files: Vec<(PathBuf, FileStamp)> = Vec::new();
        let mut subdirs: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let p = entry.path();
            if ft.is_file() {
                let Some(ext) = p.extension().and_then(|e| e.to_str()) else {
                    continue;
                };
                if ext.eq_ignore_ascii_case("h")
                    || ext.eq_ignore_ascii_case("hpp")
                    || ext.eq_ignore_ascii_case("hh")
                    || ext.eq_ignore_ascii_case("hxx")
                {
                    if let Ok(meta) = entry.metadata() {
                        files.push((p, stamp_from_metadata(&meta)));
                    }
                }
            } else if ft.is_dir() && depth < max_depth {
                let name = entry.file_name();
                if !name.to_string_lossy().starts_with('.') {
                    subdirs.push(p);
                }
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        for item in files {
            if discovered.len() >= max_files {
                break;
            }
            discovered.push(item);
        }
        subdirs.sort();
        for sub in subdirs {
            queue.push_back((sub, depth + 1));
        }
    }

    let now = now_nanos();
    let existing_batch: Vec<Option<Arc<CachedFile>>> = match file_cache().read() {
        Ok(guard) => discovered.iter().map(|(p, _)| guard.get(p).cloned()).collect(),
        Err(_) => vec![None; discovered.len()],
    };

    let mut out = Vec::with_capacity(discovered.len());
    let mut newly_loaded: Vec<(PathBuf, Arc<CachedFile>)> = Vec::new();
    for ((path, stamp), existing) in discovered.into_iter().zip(existing_batch.into_iter()) {
        let Some(outcome) = validate_or_load_file(&path, stamp, now, existing) else {
            continue;
        };
        let cf = match outcome {
            LoadOutcome::Reused(cf) => cf,
            LoadOutcome::Updated(cf) => {
                newly_loaded.push((path.clone(), Arc::clone(&cf)));
                cf
            }
        };
        out.push(cf);
    }

    insert_file_cache_batch(newly_loaded);

    let result = Arc::new(out);
    VALIDATION_SCOPE.with(|cell| {
        let mut scope = cell.borrow_mut();
        if scope.depth > 0 {
            for cf in result.iter() {
                scope.files.insert(cf.path.clone(), Arc::clone(cf));
            }
            scope.header_scans.insert(key, Arc::clone(&result));
        }
    });
    result
}

pub(crate) fn hash_cli_defines(cli_defines: &[(String, String)]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for (k, v) in cli_defines {
        h ^= fnv1a_64(k.as_bytes());
        h = h.wrapping_mul(0x100000001b3);
        h ^= fnv1a_64(v.as_bytes());
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

pub(crate) fn compute_files_fingerprint(files: &[Arc<CachedFile>]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325 ^ (files.len() as u64);
    h = h.wrapping_mul(0x100000001b3);
    for f in files {
        h ^= f.path_hash;
        h = h.wrapping_mul(0x100000001b3);
        h ^= f.content_hash;
        h = h.wrapping_mul(0x100000001b3);
        h ^= f.stamp.len;
        h = h.wrapping_mul(0x100000001b3);
        h ^= (f.stamp.modified_nanos as u64) ^ ((f.stamp.modified_nanos >> 64) as u64);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

pub(crate) fn get_cached_project_defines(
    workspace_root: &Path,
    search_root: &Path,
    cli_hash: u64,
    files_fingerprint: u64,
) -> Option<Arc<HashMap<String, crate::macros::MacroDef>>> {
    let key = ProjectDefinesKey {
        workspace_root: canonical_normalized(workspace_root),
        search_root: canonical_normalized(search_root),
        cli_hash,
    };
    project_defines_cache().read().ok().and_then(|g| {
        g.get(&key)
            .filter(|c| c.files_fingerprint == files_fingerprint)
            .map(|c| {
                c.touch();
                Arc::clone(&c.defines)
            })
    })
}

pub(crate) fn put_cached_project_defines(
    workspace_root: &Path,
    search_root: &Path,
    cli_hash: u64,
    files_fingerprint: u64,
    defines: Arc<HashMap<String, crate::macros::MacroDef>>,
) {
    let key = ProjectDefinesKey {
        workspace_root: canonical_normalized(workspace_root),
        search_root: canonical_normalized(search_root),
        cli_hash,
    };
    if let Ok(mut guard) = project_defines_cache().write() {
        let incoming = if guard.contains_key(&key) { 0 } else { 1 };
        evict_lru_map(&mut guard, MAX_PROJECT_CACHE_ENTRIES, incoming, |c| {
            c.last_used_tick()
        });
        guard.insert(
            key,
            CachedProjectDefines {
                files_fingerprint,
                defines,
                last_used: AtomicU64::new(next_tick()),
            },
        );
    }
}

/// Explicitly invalidate all cached files and merged macro indices belonging to `root`,
/// normalizing Windows verbatim `\\?\` prefixes and casing consistently.
pub fn invalidate_workspace(root: &Path) {
    let norm = normalize_cache_path(root);
    let canon = canonical_normalized(root);
    let matches_root = |p: &Path| -> bool {
        path_starts_with_norm(p, &norm) || (canon != norm && path_starts_with_norm(p, &canon))
    };

    if let Ok(mut guard) = file_cache().write() {
        guard.retain(|p, _| !matches_root(p));
    }
    if let Ok(mut guard) = project_defines_cache().write() {
        guard.retain(|k, _| !matches_root(&k.workspace_root) && !matches_root(&k.search_root));
    }
}

/// Clear all in-memory `emde-code` caches globally (primarily for tests & diagnostics).
pub fn clear_all_caches() {
    if let Ok(mut g) = file_cache().write() {
        g.clear();
    }
    if let Ok(mut g) = project_defines_cache().write() {
        g.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evict_lru_retains_hot_entries_and_evicts_only_oldest_tail() {
        let mut map: HashMap<usize, u64> = HashMap::new();
        for i in 0..8 {
            map.insert(i, (i as u64) + 1);
        }
        // Touch entry 0 so it becomes hottest (tick 100)
        map.insert(0, 100);

        evict_lru_map(&mut map, 8, 1, |t| *t);
        assert!(
            map.contains_key(&0),
            "recently touched entry 0 must survive LRU eviction"
        );
        assert!(
            map.contains_key(&7),
            "newest entry 7 must survive LRU eviction"
        );
        assert!(
            !map.contains_key(&1),
            "oldest untouched entry 1 should be evicted"
        );
        assert_eq!(map.len(), 6, "should evict ~25% tail instead of cliff-clearing");
    }

    #[test]
    fn decode_source_bytes_handles_utf8_bom_and_gbk_comments() {
        let mut with_bom = vec![0xEF, 0xBB, 0xBF];
        with_bom.extend_from_slice(b"#define MOTOR_HZ 20000U\n");
        let decoded_bom = decode_source_bytes(with_bom);
        assert!(decoded_bom.starts_with("#define MOTOR_HZ"));

        // GBK bytes for "/* 电机控制 */\n#define DRV_OK 1U\n"
        let (gbk_bytes, _, _) =
            encoding_rs::GB18030.encode("/* 电机控制 */\n#define DRV_OK 1U\n");
        let decoded_gbk = decode_source_bytes(gbk_bytes.into_owned());
        assert!(decoded_gbk.contains("电机控制"));
        assert!(decoded_gbk.contains("#define DRV_OK 1U"));
    }

    #[test]
    fn normalize_cache_path_strips_windows_verbatim_prefix() {
        let p = normalize_cache_path(Path::new(r"\\?\C:\Users\dev\proj\src\..\inc\uart.h"));
        let s = p.to_string_lossy().replace('\\', "/");
        assert!(!s.contains("?"));
        assert!(s.ends_with("/inc/uart.h"));
    }
}
