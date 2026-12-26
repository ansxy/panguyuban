//! Git-backed Requests workspace store: one deterministic pretty-printed JSON
//! file per request inside nested collection and folder directories on disk.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestSummary {
    pub id: String,
    pub name: String,
    pub method: String,
    pub url: String,
    pub rel_path: String,
    pub folder_path: String,
    pub example_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderNode {
    pub id: String,
    pub name: String,
    pub rel_path: String,
    pub description: Option<String>,
    pub auth: Value,
    pub order: Vec<String>,
    pub scripts: Option<Value>,
    pub folders: Vec<FolderNode>,
    pub requests: Vec<RequestSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionNode {
    pub id: String,
    pub name: String,
    pub rel_path: String,
    pub description: Option<String>,
    pub auth: Value,
    pub variables: Vec<Value>,
    pub order: Vec<String>,
    pub scripts: Option<Value>,
    pub folders: Vec<FolderNode>,
    pub requests: Vec<RequestSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTree {
    pub root: String,
    pub collections: Vec<CollectionNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadItemResult {
    pub item: Value,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedFolderPayload {
    pub slug: String,
    pub meta: Value,
    pub folders: Vec<ImportedFolderPayload>,
    pub requests: Vec<ImportedRequestPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedRequestPayload {
    pub slug: String,
    pub item: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedCollectionPayload {
    pub meta: Value,
    pub folders: Vec<ImportedFolderPayload>,
    pub requests: Vec<ImportedRequestPayload>,
}

pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 64 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "untitled".to_string()
    } else {
        trimmed
    }
}

pub(crate) fn fnv1a_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn expand_root(root: &str) -> Result<PathBuf, String> {
    let trimmed = root.trim();
    if trimmed.is_empty() {
        return Err("Workspace folder path is empty".into());
    }
    Ok(crate::terminal::expand_home(trimmed))
}

fn to_rel_string(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn resolve_inside_root(root: &Path, rel_path: &str, allow_empty: bool) -> Result<PathBuf, String> {
    let trimmed = rel_path.trim();
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err(format!("Absolute path not allowed: {rel_path}"));
    }
    let mut clean = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("Path escapes workspace root: {rel_path}"));
            }
        }
    }
    if !allow_empty && clean.as_os_str().is_empty() {
        return Err("Refusing to operate on workspace root".into());
    }
    let target = root.join(&clean);
    if root.exists() {
        let canon_root = root
            .canonicalize()
            .map_err(|e| format!("Could not resolve workspace root: {e}"))?;
        let mut check = target.as_path();
        while !check.exists() {
            match check.parent() {
                Some(p) => check = p,
                None => break,
            }
        }
        if check.exists() {
            let canon_check = check
                .canonicalize()
                .map_err(|e| format!("Could not resolve path: {e}"))?;
            if !canon_check.starts_with(&canon_root) {
                return Err(format!("Path escapes workspace root via symlink: {rel_path}"));
            }
        }
    }
    Ok(target)
}

pub(crate) fn write_json_atomic(path: &Path, value: &Value) -> Result<String, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create directory '{}': {e}", parent.display()))?;
    }
    let mut serialized = serde_json::to_string_pretty(value)
        .map_err(|e| format!("Could not serialize JSON: {e}"))?;
    serialized.push('\n');
    let bytes = serialized.as_bytes();
    let hash = fnv1a_hex(bytes);

    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!(".tmp-{}-{seq}.json", std::process::id()));
    fs::write(&tmp, bytes).map_err(|e| format!("Could not write temp file: {e}"))?;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not commit file '{}': {e}", path.display()));
    }
    Ok(hash)
}

fn unique_child_dir(parent: &Path, raw_slug: &str) -> (String, PathBuf) {
    let base = slugify(raw_slug);
    let first = parent.join(&base);
    if !first.exists() {
        return (base, first);
    }
    for idx in 2..=9999 {
        let candidate = format!("{base}-{idx}");
        let path = parent.join(&candidate);
        if !path.exists() {
            return (candidate, path);
        }
    }
    let fallback = format!("{base}-{}", TMP_SEQ.fetch_add(1, Ordering::Relaxed));
    let path = parent.join(&fallback);
    (fallback, path)
}

fn unique_child_file(parent: &Path, raw_slug: &str) -> (String, PathBuf) {
    let base = slugify(raw_slug);
    let first_name = format!("{base}.json");
    let first = parent.join(&first_name);
    if !first.exists() {
        return (first_name, first);
    }
    for idx in 2..=9999 {
        let candidate = format!("{base}-{idx}.json");
        let path = parent.join(&candidate);
        if !path.exists() {
            return (candidate, path);
        }
    }
    let fallback = format!("{base}-{}.json", TMP_SEQ.fetch_add(1, Ordering::Relaxed));
    let path = parent.join(&fallback);
    (fallback, path)
}

fn order_rank(order: &[String]) -> HashMap<&str, usize> {
    order
        .iter()
        .enumerate()
        .map(|(i, id)| (id.as_str(), i))
        .collect()
}

fn read_json_file(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn parse_string_vec(val: Option<&Value>) -> Vec<String> {
    val.and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(ToString::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn scan_directory(
    root: &Path,
    dir: &Path,
    folder_path: &str,
    order: &[String],
) -> (Vec<FolderNode>, Vec<RequestSummary>) {
    let mut folders = Vec::new();
    let mut requests = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return (folders, requests);
    };

    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        let Some(fname) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if fname.starts_with('.') {
            continue;
        }
        if ft.is_dir() {
            let meta = read_json_file(&path.join("_folder.json")).unwrap_or_else(|| json!({}));
            let id = meta
                .get("id")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .unwrap_or_else(|| to_rel_string(root, &path));
            let name = meta
                .get("name")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .unwrap_or_else(|| fname.to_string());
            let description = meta
                .get("description")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let auth = meta
                .get("auth")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "inherit" }));
            let child_order = parse_string_vec(meta.get("order"));
            let scripts = meta.get("scripts").cloned();
            let next_folder_path = if folder_path.is_empty() {
                name.clone()
            } else {
                format!("{folder_path} / {name}")
            };
            let (sub_folders, sub_requests) =
                scan_directory(root, &path, &next_folder_path, &child_order);
            folders.push(FolderNode {
                id,
                name,
                rel_path: to_rel_string(root, &path),
                description,
                auth,
                order: child_order,
                scripts,
                folders: sub_folders,
                requests: sub_requests,
            });
        } else if fname.ends_with(".json") && fname != "_collection.json" && fname != "_folder.json"
        {
            if let Some(val) = read_json_file(&path) {
                let id = val
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| to_rel_string(root, &path));
                let name = val
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| fname.trim_end_matches(".json").to_string());
                let method = val
                    .get("method")
                    .and_then(|v| v.as_str())
                    .unwrap_or("GET")
                    .to_uppercase();
                let url = val
                    .get("url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let example_count = val
                    .get("examples")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                requests.push(RequestSummary {
                    id,
                    name,
                    method,
                    url,
                    rel_path: to_rel_string(root, &path),
                    folder_path: folder_path.to_string(),
                    example_count,
                });
            }
        }
    }

    let rank = order_rank(order);
    folders.sort_by(|a, b| {
        let ra = rank.get(a.id.as_str()).copied().unwrap_or(usize::MAX);
        let rb = rank.get(b.id.as_str()).copied().unwrap_or(usize::MAX);
        ra.cmp(&rb)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    requests.sort_by(|a, b| {
        let ra = rank.get(a.id.as_str()).copied().unwrap_or(usize::MAX);
        let rb = rank.get(b.id.as_str()).copied().unwrap_or(usize::MAX);
        ra.cmp(&rb)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    (folders, requests)
}

pub fn load_workspace(root: &str) -> Result<WorkspaceTree, String> {
    let root_path = expand_root(root)?;
    let root_display = root_path.to_string_lossy().to_string();
    if !root_path.exists() {
        return Ok(WorkspaceTree {
            root: root_display,
            collections: Vec::new(),
        });
    }

    let mut collections = Vec::new();
    let entries = fs::read_dir(&root_path)
        .map_err(|e| format!("Could not read workspace folder '{}': {e}", root_display))?;

    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let path = entry.path();
        let Some(fname) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if fname.starts_with('.') {
            continue;
        }
        let meta = read_json_file(&path.join("_collection.json")).unwrap_or_else(|| json!({}));
        let id = meta
            .get("id")
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .unwrap_or_else(|| fname.to_string());
        let name = meta
            .get("name")
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .unwrap_or_else(|| fname.to_string());
        let description = meta
            .get("description")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let auth = meta
            .get("auth")
            .cloned()
            .unwrap_or_else(|| json!({ "type": "none" }));
        let variables = meta
            .get("variables")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let order = parse_string_vec(meta.get("order"));
        let scripts = meta.get("scripts").cloned();

        let (folders, requests) = scan_directory(&root_path, &path, &name, &order);
        collections.push(CollectionNode {
            id,
            name,
            rel_path: to_rel_string(&root_path, &path),
            description,
            auth,
            variables,
            order,
            scripts,
            folders,
            requests,
        });
    }

    collections.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(WorkspaceTree {
        root: root_display,
        collections,
    })
}

pub fn read_item(root: &str, rel_path: &str) -> Result<ReadItemResult, String> {
    let root_path = expand_root(root)?;
    let full = resolve_inside_root(&root_path, rel_path, false)?;
    let bytes =
        fs::read(&full).map_err(|e| format!("Could not read request '{}': {e}", rel_path))?;
    let hash = fnv1a_hex(&bytes);
    let item: Value = serde_json::from_slice(&bytes)
        .map_err(|e| format!("Invalid JSON in '{}': {e}", rel_path))?;
    Ok(ReadItemResult { item, hash })
}

pub fn write_item(
    root: &str,
    rel_path: &str,
    item: &Value,
    expected_hash: Option<&str>,
    force: bool,
) -> Result<String, String> {
    let root_path = expand_root(root)?;
    fs::create_dir_all(&root_path)
        .map_err(|e| format!("Could not create workspace root: {e}"))?;
    let full = resolve_inside_root(&root_path, rel_path, false)?;

    if !force {
        if let Some(expected) = expected_hash {
            match fs::read(&full) {
                Ok(existing) => {
                    let current_hash = fnv1a_hex(&existing);
                    if current_hash != expected {
                        return Err(format!(
                            "CONFLICT: '{}' was modified externally on disk",
                            rel_path
                        ));
                    }
                }
                Err(_) => {
                    return Err(format!(
                        "CONFLICT: '{}' was deleted or moved externally on disk",
                        rel_path
                    ));
                }
            }
        } else if full.exists() {
            return Err(format!("CONFLICT: '{}' already exists on disk", rel_path));
        }
    }

    write_json_atomic(&full, item)
}

pub fn write_meta(root: &str, rel_path: &str, meta: &Value) -> Result<(), String> {
    let root_path = expand_root(root)?;
    fs::create_dir_all(&root_path)
        .map_err(|e| format!("Could not create workspace root: {e}"))?;
    let full = resolve_inside_root(&root_path, rel_path, false)?;
    write_json_atomic(&full, meta)?;
    Ok(())
}

pub fn create_folder(
    root: &str,
    parent_rel_path: &str,
    slug: &str,
    is_collection: bool,
    meta: &Value,
) -> Result<String, String> {
    let root_path = expand_root(root)?;
    fs::create_dir_all(&root_path)
        .map_err(|e| format!("Could not create workspace root: {e}"))?;
    let parent_dir = resolve_inside_root(&root_path, parent_rel_path, true)?;
    fs::create_dir_all(&parent_dir)
        .map_err(|e| format!("Could not create parent folder: {e}"))?;

    let (_, target_dir) = unique_child_dir(&parent_dir, slug);
    fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Could not create folder '{}': {e}", target_dir.display()))?;
    let meta_file = if is_collection {
        "_collection.json"
    } else {
        "_folder.json"
    };
    write_json_atomic(&target_dir.join(meta_file), meta)?;
    Ok(to_rel_string(&root_path, &target_dir))
}

fn write_imported_folder(dir: &Path, folder: &ImportedFolderPayload) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("Could not create folder '{}': {e}", dir.display()))?;
    write_json_atomic(&dir.join("_folder.json"), &folder.meta)?;
    for req in &folder.requests {
        let (_, req_path) = unique_child_file(dir, &req.slug);
        write_json_atomic(&req_path, &req.item)?;
    }
    for sub in &folder.folders {
        let (_, sub_dir) = unique_child_dir(dir, &sub.slug);
        write_imported_folder(&sub_dir, sub)?;
    }
    Ok(())
}

pub fn import_collection(
    root: &str,
    slug: &str,
    tree: &ImportedCollectionPayload,
    mode: &str,
) -> Result<String, String> {
    let root_path = expand_root(root)?;
    fs::create_dir_all(&root_path)
        .map_err(|e| format!("Could not create workspace root: {e}"))?;

    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let staging = root_path.join(format!(".import-{}-{seq}", std::process::id()));
    let write_res = (|| -> Result<(), String> {
        fs::create_dir_all(&staging)
            .map_err(|e| format!("Could not create staging dir: {e}"))?;
        write_json_atomic(&staging.join("_collection.json"), &tree.meta)?;
        for req in &tree.requests {
            let (_, req_path) = unique_child_file(&staging, &req.slug);
            write_json_atomic(&req_path, &req.item)?;
        }
        for folder in &tree.folders {
            let (_, sub_dir) = unique_child_dir(&staging, &folder.slug);
            write_imported_folder(&sub_dir, folder)?;
        }
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }

    let final_slug = slugify(slug);
    let final_dir = if mode == "replace" {
        let target = root_path.join(&final_slug);
        if target.exists() {
            let backup = root_path.join(format!(".backup-{}-{seq}", std::process::id()));
            fs::rename(&target, &backup)
                .map_err(|e| format!("Could not replace existing collection: {e}"))?;
            if let Err(e) = fs::rename(&staging, &target) {
                let _ = fs::rename(&backup, &target);
                let _ = fs::remove_dir_all(&staging);
                return Err(format!("Could not finalize replaced collection: {e}"));
            }
            let _ = fs::remove_dir_all(&backup);
        } else {
            fs::rename(&staging, &target)
                .map_err(|e| format!("Could not move imported collection: {e}"))?;
        }
        target
    } else {
        let (_, target) = unique_child_dir(&root_path, &final_slug);
        fs::rename(&staging, &target).map_err(|e| {
            let _ = fs::remove_dir_all(&staging);
            format!("Could not move imported collection: {e}")
        })?;
        target
    };

    Ok(to_rel_string(&root_path, &final_dir))
}

pub fn delete_path(root: &str, rel_path: &str) -> Result<(), String> {
    let root_path = expand_root(root)?;
    let full = resolve_inside_root(&root_path, rel_path, false)?;
    if !full.exists() {
        return Ok(());
    }
    if full.is_dir() {
        fs::remove_dir_all(&full)
            .map_err(|e| format!("Could not delete folder '{}': {e}", rel_path))
    } else {
        fs::remove_file(&full).map_err(|e| format!("Could not delete file '{}': {e}", rel_path))
    }
}

pub fn move_item(root: &str, from_rel_path: &str, to_dir_rel_path: &str) -> Result<String, String> {
    let root_path = expand_root(root)?;
    let from = resolve_inside_root(&root_path, from_rel_path, false)?;
    let to_dir = resolve_inside_root(&root_path, to_dir_rel_path, true)?;
    if !from.exists() {
        return Err(format!("Source path does not exist: {from_rel_path}"));
    }
    fs::create_dir_all(&to_dir)
        .map_err(|e| format!("Could not create destination folder: {e}"))?;

    let target = if from.is_dir() {
        let name = from
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("folder");
        let (_, path) = unique_child_dir(&to_dir, name);
        path
    } else {
        let stem = from
            .file_stem()
            .and_then(|n| n.to_str())
            .unwrap_or("request");
        let (_, path) = unique_child_file(&to_dir, stem);
        path
    };

    fs::rename(&from, &target).map_err(|e| format!("Could not move '{}': {e}", from_rel_path))?;
    Ok(to_rel_string(&root_path, &target))
}

pub fn pick_local_path(kind: &str) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let script = if kind == "folder" {
            "POSIX path of (choose folder with prompt \"Select Requests workspace folder\")"
        } else {
            "POSIX path of (choose file with prompt \"Select file to attach\")"
        };
        let out = std::process::Command::new("osascript")
            .args(["-e", script])
            .output()
            .map_err(|e| format!("Could not launch macOS picker: {e}"))?;
        if !out.status.success() {
            return Ok(None);
        }
        let path = String::from_utf8_lossy(&out.stdout)
            .trim()
            .trim_end_matches('/')
            .to_string();
        if path.is_empty() {
            Ok(None)
        } else {
            Ok(Some(path))
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_workspace() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pangu-req-store-test-{}-{}",
            std::process::id(),
            n
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn slugify_and_collision_suffixes() {
        assert_eq!(slugify("User Auth / Login!"), "user-auth-login");
        assert_eq!(slugify("   "), "untitled");

        let root = temp_workspace();
        let root_str = root.to_string_lossy().to_string();
        let meta = json!({ "schemaVersion": 1, "id": "c1", "name": "API", "auth": { "type": "none" }, "variables": [], "order": [] });
        let p1 = create_folder(&root_str, "", "API", true, &meta).unwrap();
        let p2 = create_folder(&root_str, "", "API", true, &meta).unwrap();
        let p3 = create_folder(&root_str, "", "API", true, &meta).unwrap();
        assert_eq!(p1, "api");
        assert_eq!(p2, "api-2");
        assert_eq!(p3, "api-3");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn load_workspace_reads_nested_tree_and_ignores_dotfiles() {
        let root = temp_workspace();
        let root_str = root.to_string_lossy().to_string();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/config"), "ignored").unwrap();
        std::fs::write(root.join(".DS_Store"), "ignored").unwrap();

        let col_dir = root.join("payments");
        let folder_dir = col_dir.join("auth");
        std::fs::create_dir_all(&folder_dir).unwrap();
        std::fs::write(
            col_dir.join("_collection.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "id": "col-1",
                "name": "Payments",
                "auth": { "type": "none" },
                "variables": [{ "key": "baseUrl", "value": "https://api.example.com", "enabled": true }],
                "order": ["req-root", "folder-auth"]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            folder_dir.join("_folder.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "id": "folder-auth",
                "name": "Auth",
                "auth": { "type": "bearer", "token": "{{token}}" },
                "order": ["req-login"]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            folder_dir.join("login.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "id": "req-login",
                "name": "Login",
                "method": "POST",
                "url": "{{baseUrl}}/login",
                "params": [],
                "headers": [],
                "auth": { "type": "inherit" },
                "body": { "mode": "none" },
                "examples": [
                    { "id": "e1", "name": "200 OK", "status": 200, "statusText": "OK", "headers": [], "body": "{}" },
                    { "id": "e2", "name": "401", "status": 401, "statusText": "Unauthorized", "headers": [], "body": "{}" }
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            col_dir.join("health.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "id": "req-root",
                "name": "Health",
                "method": "GET",
                "url": "{{baseUrl}}/health",
                "params": [],
                "headers": [],
                "auth": { "type": "none" },
                "body": { "mode": "none" },
                "examples": []
            }))
            .unwrap(),
        )
        .unwrap();
        // Unlisted file added externally via git pull
        std::fs::write(
            folder_dir.join("refresh.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "id": "req-refresh",
                "name": "Refresh",
                "method": "POST",
                "url": "{{baseUrl}}/refresh",
                "params": [],
                "headers": [],
                "auth": { "type": "inherit" },
                "body": { "mode": "none" },
                "examples": []
            }))
            .unwrap(),
        )
        .unwrap();

        let tree = load_workspace(&root_str).unwrap();
        assert_eq!(tree.collections.len(), 1);
        let col = &tree.collections[0];
        assert_eq!(col.name, "Payments");
        assert_eq!(col.requests.len(), 1);
        assert_eq!(col.folders.len(), 1);
        let auth = &col.folders[0];
        assert_eq!(auth.requests.len(), 2);
        assert_eq!(auth.requests[0].name, "Login");
        assert_eq!(auth.requests[0].example_count, 2);
        assert_eq!(auth.requests[0].folder_path, "Payments / Auth");
        assert_eq!(auth.requests[1].name, "Refresh");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_and_write_detects_hash_conflict() {
        let root = temp_workspace();
        let root_str = root.to_string_lossy().to_string();
        std::fs::create_dir_all(root.join("col")).unwrap();
        let item = json!({ "schemaVersion": 1, "id": "r1", "name": "One", "method": "GET", "url": "https://a.test", "params": [], "headers": [], "auth": { "type": "none" }, "body": { "mode": "none" }, "examples": [] });

        let h1 = write_item(&root_str, "col/one.json", &item, None, false).unwrap();
        let read = read_item(&root_str, "col/one.json").unwrap();
        assert_eq!(read.hash, h1);

        // Simulate external git pull edit
        let mut external = item.clone();
        external["url"] = json!("https://b.test");
        write_item(&root_str, "col/one.json", &external, None, true).unwrap();

        // Stale expected_hash without force must return CONFLICT
        let mut local = item.clone();
        local["url"] = json!("https://c.test");
        let err = write_item(&root_str, "col/one.json", &local, Some(&h1), false).unwrap_err();
        assert!(err.starts_with("CONFLICT:"), "got: {err}");

        // With force: true it succeeds and returns a new hash
        let h2 = write_item(&root_str, "col/one.json", &local, Some(&h1), true).unwrap();
        assert_ne!(h2, h1);
        let after = read_item(&root_str, "col/one.json").unwrap();
        assert_eq!(after.item["url"], "https://c.test");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn import_collection_copy_vs_replace() {
        let root = temp_workspace();
        let root_str = root.to_string_lossy().to_string();
        let payload = ImportedCollectionPayload {
            meta: json!({ "schemaVersion": 1, "id": "c1", "name": "Demo", "auth": { "type": "none" }, "variables": [], "order": ["r1"] }),
            folders: vec![],
            requests: vec![ImportedRequestPayload {
                slug: "ping".into(),
                item: json!({ "schemaVersion": 1, "id": "r1", "name": "Ping", "method": "GET", "url": "https://a.test", "params": [], "headers": [], "auth": { "type": "none" }, "body": { "mode": "none" }, "examples": [] }),
            }],
        };

        let first = import_collection(&root_str, "demo", &payload, "copy").unwrap();
        let second = import_collection(&root_str, "demo", &payload, "copy").unwrap();
        assert_eq!(first, "demo");
        assert_eq!(second, "demo-2");

        // Replace existing "demo" with a single different request; old ping.json must vanish
        let replacement = ImportedCollectionPayload {
            meta: json!({ "schemaVersion": 1, "id": "c1", "name": "Demo", "auth": { "type": "none" }, "variables": [], "order": ["r2"] }),
            folders: vec![],
            requests: vec![ImportedRequestPayload {
                slug: "pong".into(),
                item: json!({ "schemaVersion": 1, "id": "r2", "name": "Pong", "method": "POST", "url": "https://b.test", "params": [], "headers": [], "auth": { "type": "none" }, "body": { "mode": "none" }, "examples": [] }),
            }],
        };
        let replaced = import_collection(&root_str, "demo", &replacement, "replace").unwrap();
        assert_eq!(replaced, "demo");
        assert!(!root.join("demo/ping.json").exists());
        assert!(root.join("demo/pong.json").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_path_traversal_and_root_delete() {
        let root = temp_workspace();
        let root_str = root.to_string_lossy().to_string();
        assert!(read_item(&root_str, "../secret.json").is_err());
        assert!(write_item(&root_str, "/etc/passwd", &json!({}), None, true).is_err());
        assert!(delete_path(&root_str, "").is_err());
        assert!(delete_path(&root_str, ".").is_err());
        assert!(delete_path(&root_str, "../other").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn move_item_relocates_file_and_returns_new_rel_path() {
        let root = temp_workspace();
        let root_str = root.to_string_lossy().to_string();
        std::fs::create_dir_all(root.join("col/sub")).unwrap();
        let item = json!({ "schemaVersion": 1, "id": "r1", "name": "One", "method": "GET", "url": "https://a.test", "params": [], "headers": [], "auth": { "type": "none" }, "body": { "mode": "none" }, "examples": [] });
        write_item(&root_str, "col/one.json", &item, None, false).unwrap();

        let new_rel = move_item(&root_str, "col/one.json", "col/sub").unwrap();
        assert_eq!(new_rel, "col/sub/one.json");
        assert!(!root.join("col/one.json").exists());
        assert!(read_item(&root_str, "col/sub/one.json").is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn write_item_refuses_silent_overwrite_when_expected_hash_is_none() {
        let root = temp_workspace();
        let root_str = root.to_string_lossy().to_string();
        std::fs::create_dir_all(root.join("col")).unwrap();
        let item = json!({ "schemaVersion": 1, "id": "r1", "name": "One", "method": "GET", "url": "https://a.test", "params": [], "headers": [], "auth": { "type": "none" }, "body": { "mode": "none" }, "examples": [] });
        write_item(&root_str, "col/one.json", &item, None, false).unwrap();

        let err = write_item(&root_str, "col/one.json", &item, None, false).unwrap_err();
        assert!(err.starts_with("CONFLICT:"), "expected CONFLICT, got: {err}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn load_workspace_skips_directory_symlinks() {
        let root = temp_workspace();
        let root_str = root.to_string_lossy().to_string();
        let col = root.join("col");
        std::fs::create_dir_all(&col).unwrap();
        std::fs::write(
            col.join("_collection.json"),
            r#"{"schemaVersion":1,"id":"c1","name":"Col","auth":{"type":"none"},"variables":[],"order":[]}"#,
        )
        .unwrap();
        std::os::unix::fs::symlink(&col, col.join("loop")).unwrap();

        let tree = load_workspace(&root_str).unwrap();
        assert_eq!(tree.collections.len(), 1);
        assert_eq!(tree.collections[0].folders.len(), 0);
        let _ = std::fs::remove_dir_all(&root);
    }
}
