use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Files modified within this window are re-verified by content hash to avoid Windows
/// coarse system-clock timestamp quantization (default 15.625 ms tick).
const RACY_WINDOW_NS: u128 = 30_000_000; // 30 ms
const MAX_FILE_CACHE_ENTRIES: usize = 2048;
const MAX_PROJECT_CACHE_ENTRIES: usize = 32;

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

#[derive(Debug, Clone)]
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
    pub(crate) defines: OnceLock<Arc<Vec<CachedMacroDef>>>,
    pub(crate) enums: OnceLock<Arc<CachedEnumFileIndex>>,
    pub(crate) direct_top_symbols: OnceLock<Arc<Vec<CachedSymbol>>>,
    pub(crate) all_def_symbols: OnceLock<Arc<HashMap<String, CachedSymbol>>>,
    pub(crate) struct_fields: OnceLock<Arc<Vec<CachedStructField>>>,
    pub(crate) hidden_typedefs: OnceLock<Arc<HashMap<String, String>>>,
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
}

static FILE_CACHE: OnceLock<RwLock<HashMap<PathBuf, Arc<CachedFile>>>> = OnceLock::new();
static PROJECT_DEFINES_CACHE: OnceLock<RwLock<HashMap<ProjectDefinesKey, CachedProjectDefines>>> =
    OnceLock::new();

struct ValidationScope {
    depth: usize,
    files: HashMap<PathBuf, Arc<CachedFile>>,
    scans: HashMap<(PathBuf, usize), Arc<ScannedProjectFiles>>,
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
    let has_struct_or_union = !is_asm_or_ld && (content.contains("struct") || content.contains("union"));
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
        defines: OnceLock::new(),
        enums: OnceLock::new(),
        direct_top_symbols: OnceLock::new(),
        all_def_symbols: OnceLock::new(),
        struct_fields: OnceLock::new(),
        hidden_typedefs: OnceLock::new(),
    })
}

fn clone_with_new_stamp(old: &CachedFile, stamp: FileStamp) -> Arc<CachedFile> {
    let defines = OnceLock::new();
    if let Some(v) = old.defines.get() {
        let _ = defines.set(Arc::clone(v));
    }
    let enums = OnceLock::new();
    if let Some(v) = old.enums.get() {
        let _ = enums.set(Arc::clone(v));
    }
    let direct_top_symbols = OnceLock::new();
    if let Some(v) = old.direct_top_symbols.get() {
        let _ = direct_top_symbols.set(Arc::clone(v));
    }
    let all_def_symbols = OnceLock::new();
    if let Some(v) = old.all_def_symbols.get() {
        let _ = all_def_symbols.set(Arc::clone(v));
    }
    let struct_fields = OnceLock::new();
    if let Some(v) = old.struct_fields.get() {
        let _ = struct_fields.set(Arc::clone(v));
    }
    let hidden_typedefs = OnceLock::new();
    if let Some(v) = old.hidden_typedefs.get() {
        let _ = hidden_typedefs.set(Arc::clone(v));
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
        defines,
        enums,
        direct_top_symbols,
        all_def_symbols,
        struct_fields,
        hidden_typedefs,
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

fn insert_file_cache(path: PathBuf, entry: Arc<CachedFile>) {
    if let Ok(mut guard) = file_cache().write() {
        if guard.len() >= MAX_FILE_CACHE_ENTRIES && !guard.contains_key(&path) {
            guard.clear();
        }
        guard.insert(path, entry);
    }
}

/// Core cache validation given an already-obtained `FileStamp` (zero extra syscalls when
/// `stamp` comes directly from `DirEntry::metadata()` on Windows `FindNextFileW`!).
fn get_or_load_file_with_stamp(
    path: &Path,
    stamp: FileStamp,
    now: u128,
    existing: Option<Arc<CachedFile>>,
) -> Option<Arc<CachedFile>> {
    if let Some(ref cached) = existing {
        if cached.stamp == stamp && is_mtime_trustworthy(now, stamp.modified_nanos) {
            return Some(Arc::clone(cached));
        }
    }

    let content = fs::read_to_string(path).ok()?;
    let content_hash = fnv1a_64(content.as_bytes());

    if let Some(cached) = existing {
        if cached.content_hash == content_hash && cached.content.len() == content.len() {
            if cached.stamp != stamp && is_mtime_trustworthy(now, stamp.modified_nanos) {
                let refreshed = clone_with_new_stamp(&cached, stamp);
                insert_file_cache(path.to_path_buf(), Arc::clone(&refreshed));
                return Some(refreshed);
            }
            return Some(cached);
        }
    }

    let fresh = build_cached_file(path.to_path_buf(), stamp, content, content_hash);
    insert_file_cache(path.to_path_buf(), Arc::clone(&fresh));
    Some(fresh)
}

/// Load a single source file through the mtime/size + racy-window content-hash validated cache.
pub fn get_or_load_file(path: &Path) -> Option<Arc<CachedFile>> {
    let scoped = VALIDATION_SCOPE.with(|cell| {
        let scope = cell.borrow();
        if scope.depth > 0 {
            scope.files.get(path).cloned()
        } else {
            None
        }
    });
    if let Some(hit) = scoped {
        return Some(hit);
    }

    let meta = fs::metadata(path).ok()?;
    let stamp = stamp_from_metadata(&meta);
    let now = now_nanos();
    let existing = file_cache().read().ok().and_then(|g| g.get(path).cloned());
    let loaded = get_or_load_file_with_stamp(path, stamp, now, existing)?;
    record_scoped_file(path, &loaded);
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
    max_files: usize,
    src_count: &mut usize,
    ref_count: &mut usize,
    out: &mut Vec<DiscoveredEntry>,
) {
    if depth > 7 || (*src_count >= max_files && *ref_count >= max_files) {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        if *src_count >= max_files && *ref_count >= max_files {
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
            discover_entries_rec(&path, depth + 1, max_files, src_count, ref_count, out);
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
            let is_source = *src_count < max_files
                && (is_c_family || ext.eq_ignore_ascii_case("rs") || is_asm || is_linker);
            let is_ref = *ref_count < max_files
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
pub(crate) fn scan_project_files(root: &Path, max_files: usize) -> Arc<ScannedProjectFiles> {
    let key = (root.to_path_buf(), max_files);
    let scoped = VALIDATION_SCOPE.with(|cell| {
        let scope = cell.borrow();
        if scope.depth > 0 {
            scope.scans.get(&key).cloned()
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
    discover_entries_rec(root, 0, max_files, &mut src_count, &mut ref_count, &mut entries);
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
        // Fast path: unchanged stamp outside racy window -> zero disk reads, zero write locks!
        let cf = if let Some(ref cached) = existing {
            if cached.stamp == entry.stamp && is_mtime_trustworthy(now, entry.stamp.modified_nanos)
            {
                Arc::clone(cached)
            } else {
                let Ok(content) = fs::read_to_string(&entry.path) else {
                    continue;
                };
                let content_hash = fnv1a_64(content.as_bytes());
                if cached.content_hash == content_hash && cached.content.len() == content.len() {
                    if cached.stamp != entry.stamp
                        && is_mtime_trustworthy(now, entry.stamp.modified_nanos)
                    {
                        let refreshed = clone_with_new_stamp(cached, entry.stamp);
                        newly_loaded.push((entry.path.clone(), Arc::clone(&refreshed)));
                        refreshed
                    } else {
                        Arc::clone(cached)
                    }
                } else {
                    let fresh = build_cached_file(
                        entry.path.clone(),
                        entry.stamp,
                        content,
                        content_hash,
                    );
                    newly_loaded.push((entry.path.clone(), Arc::clone(&fresh)));
                    fresh
                }
            }
        } else {
            let Ok(content) = fs::read_to_string(&entry.path) else {
                continue;
            };
            let content_hash = fnv1a_64(content.as_bytes());
            let fresh = build_cached_file(entry.path.clone(), entry.stamp, content, content_hash);
            newly_loaded.push((entry.path.clone(), Arc::clone(&fresh)));
            fresh
        };

        if entry.is_source {
            files.push(Arc::clone(&cf));
        }
        if entry.is_ref {
            ref_files.push(cf);
        }
    }

    if !newly_loaded.is_empty() {
        if let Ok(mut guard) = file_cache().write() {
            if guard.len() + newly_loaded.len() > MAX_FILE_CACHE_ENTRIES {
                guard.clear();
            }
            for (p, cf) in newly_loaded {
                guard.insert(p, cf);
            }
        }
    }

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
            scope.scans.insert(key, Arc::clone(&scanned));
        }
    });

    scanned
}

pub(crate) fn cached_source_files(root: &Path, max_files: usize) -> Vec<PathBuf> {
    scan_project_files(root, max_files)
        .files
        .iter()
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
    let key = (dir.to_path_buf(), max_depth, max_files);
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
    queue.push_back((dir.to_path_buf(), 0usize));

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
        let cf = if let Some(ref cached) = existing {
            if cached.stamp == stamp && is_mtime_trustworthy(now, stamp.modified_nanos) {
                Arc::clone(cached)
            } else {
                let Ok(content) = fs::read_to_string(&path) else {
                    continue;
                };
                let content_hash = fnv1a_64(content.as_bytes());
                if cached.content_hash == content_hash && cached.content.len() == content.len() {
                    if cached.stamp != stamp && is_mtime_trustworthy(now, stamp.modified_nanos) {
                        let refreshed = clone_with_new_stamp(cached, stamp);
                        newly_loaded.push((path.clone(), Arc::clone(&refreshed)));
                        refreshed
                    } else {
                        Arc::clone(cached)
                    }
                } else {
                    let fresh = build_cached_file(path.clone(), stamp, content, content_hash);
                    newly_loaded.push((path.clone(), Arc::clone(&fresh)));
                    fresh
                }
            }
        } else {
            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            let content_hash = fnv1a_64(content.as_bytes());
            let fresh = build_cached_file(path.clone(), stamp, content, content_hash);
            newly_loaded.push((path.clone(), Arc::clone(&fresh)));
            fresh
        };
        out.push(cf);
    }

    if !newly_loaded.is_empty() {
        if let Ok(mut guard) = file_cache().write() {
            if guard.len() + newly_loaded.len() > MAX_FILE_CACHE_ENTRIES {
                guard.clear();
            }
            for (p, cf) in newly_loaded {
                guard.insert(p, cf);
            }
        }
    }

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
        workspace_root: workspace_root.to_path_buf(),
        search_root: search_root.to_path_buf(),
        cli_hash,
    };
    project_defines_cache().read().ok().and_then(|g| {
        g.get(&key)
            .filter(|c| c.files_fingerprint == files_fingerprint)
            .map(|c| Arc::clone(&c.defines))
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
        workspace_root: workspace_root.to_path_buf(),
        search_root: search_root.to_path_buf(),
        cli_hash,
    };
    if let Ok(mut guard) = project_defines_cache().write() {
        if guard.len() >= MAX_PROJECT_CACHE_ENTRIES && !guard.contains_key(&key) {
            guard.clear();
        }
        guard.insert(
            key,
            CachedProjectDefines {
                files_fingerprint,
                defines,
            },
        );
    }
}

/// Explicitly invalidate all cached files and merged macro indices belonging to `root`.
pub fn invalidate_workspace(root: &Path) {
    if let Ok(mut guard) = file_cache().write() {
        guard.retain(|p, _| !p.starts_with(root));
    }
    if let Ok(mut guard) = project_defines_cache().write() {
        guard.retain(|k, _| {
            !k.workspace_root.starts_with(root) && !k.search_root.starts_with(root)
        });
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
