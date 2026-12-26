//! A space is named after its terminal's folder. This reads that folder: its git
//! state for the sidebar, and its files and uncommitted changes for the side panel.

use std::path::Path;
use std::process::Command;

use serde::Serialize;

use crate::terminal::expand_home;

/// Untracked files beyond this many are left out of the changes diff.
const MAX_NEW_FILES: usize = 50;
/// Files bigger than this are not previewed.
const MAX_PREVIEW_BYTES: u64 = 512 * 1024;
/// Limits for project knowledge base markdown indexing.
const MAX_KNOWLEDGE_DEPTH: usize = 5;
const MAX_KNOWLEDGE_DOCS: usize = 250;
pub(crate) const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".turbo",
    ".venv",
    "venv",
    "vendor",
    "__pycache__",
    ".cache",
    "coverage",
    ".svelte-kit",
    "out",
];

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct KnowledgeDocEntry {
    pub rel_path: String,
    pub name: String,
    pub size: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct SpaceStatus {
    pub path: String,
    pub branch: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// `owner/repo` of the GitHub `origin` remote, used to scope pull requests.
    pub github_repo: Option<String>,
}

fn git(path: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").arg("-C").arg(path).args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// `path` may start with `~`; it is echoed back as given so the UI can key by it.
pub fn status(path: &str) -> SpaceStatus {
    let dir = expand_home(path);
    let dir = dir.as_path();
    // `behind ahead` relative to the upstream; no upstream means 0/0.
    let (behind, ahead) = git(dir, &["rev-list", "--left-right", "--count", "@{u}...HEAD"])
        .and_then(|s| {
            let (b, a) = s.split_once('\t')?;
            Some((b.parse().ok()?, a.parse().ok()?))
        })
        .unwrap_or((0, 0));
    SpaceStatus {
        path: path.to_string(),
        branch: git(dir, &["rev-parse", "--abbrev-ref", "HEAD"]),
        ahead,
        behind,
        github_repo: git(dir, &["remote", "get-url", "origin"]).and_then(|u| github_repo(&u)),
    }
}

#[derive(Debug, Serialize, PartialEq)]
pub struct DirEntry {
    pub name: String,
    pub is_dir: bool,
}

/// One folder level, folders first. Hides `.git` and `.DS_Store`.
pub fn list_dir(path: &str) -> Result<Vec<DirEntry>, String> {
    let mut entries: Vec<DirEntry> = std::fs::read_dir(expand_home(path))
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .map(|e| DirEntry {
            name: e.file_name().to_string_lossy().into_owned(),
            // follows symlinks, so a linked folder can be opened
            is_dir: e.path().is_dir(),
        })
        .filter(|e| e.name != ".git" && e.name != ".DS_Store")
        .collect();
    entries.sort_by_key(|e| (!e.is_dir, e.name.to_lowercase()));
    Ok(entries)
}

/// A text file's contents for preview.
pub fn read_file(path: &str) -> Result<String, String> {
    let path = expand_home(path);
    let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if size > MAX_PREVIEW_BYTES {
        return Err(format!("File is {} KB, too big to preview", size / 1024));
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.contains(&0) {
        return Err("Binary file".into());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Uncommitted changes as one unified diff: edits since HEAD (staged or not),
/// then untracked files shown as new.
pub fn changes(path: &str) -> Result<Vec<String>, String> {
    let dir = expand_home(path);
    let dir = dir.as_path();
    git(dir, &["rev-parse", "--is-inside-work-tree"]).ok_or("Not a git repository")?;
    // A repo with no commits yet has no HEAD to diff against.
    let mut diff = git(dir, &["diff", "HEAD", "--no-color", "--no-ext-diff"])
        .or_else(|| git(dir, &["diff", "--cached", "--no-color", "--no-ext-diff"]))
        .unwrap_or_default();
    let untracked = git(dir, &["ls-files", "--others", "--exclude-standard"]).unwrap_or_default();
    for file in untracked.lines().take(MAX_NEW_FILES) {
        // --no-index exits 1 when files differ, so read the output whatever the status.
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["diff", "--no-color", "--no-index", "--", "/dev/null", file])
            .output()
            .map_err(|e| e.to_string())?;
        diff.push('\n');
        diff.push_str(String::from_utf8_lossy(&out.stdout).trim_end());
    }
    // A clean tree is no lines (the UI shows "No changes"), not one empty line.
    Ok(diff.trim().lines().map(str::to_string).collect())
}

/// `owner/repo` from an SSH or HTTPS GitHub remote URL.
fn github_repo(url: &str) -> Option<String> {
    let rest = url
        .strip_prefix("git@github.com:")
        .or_else(|| url.split_once("github.com/").map(|(_, r)| r))?;
    let repo = rest.trim_end_matches('/').trim_end_matches(".git");
    (repo.split('/').count() == 2).then(|| repo.to_string())
}

fn is_markdown_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".mdx")
}

fn doc_sort_rank(rel_path: &str) -> (u8, String) {
    let lower = rel_path.to_ascii_lowercase();
    let rank = match lower.as_str() {
        "readme.md" | "readme.mdx" => 0,
        "claude.md" | "agents.md" => 1,
        "architecture.md" | "contributing.md" | "changelog.md" => 2,
        _ if lower.starts_with("docs/") => 3,
        _ if !lower.contains('/') => 4,
        _ => 5,
    };
    (rank, lower)
}

fn collect_knowledge_docs(
    root: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<KnowledgeDocEntry>,
) {
    if depth > MAX_KNOWLEDGE_DEPTH || out.len() >= MAX_KNOWLEDGE_DOCS {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        if out.len() >= MAX_KNOWLEDGE_DOCS {
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let full = entry.path();
        if file_type.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            subdirs.push(full);
        } else if file_type.is_file() && is_markdown_file(&name) {
            let Ok(rel) = full.strip_prefix(root) else {
                continue;
            };
            let rel_path = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            let meta = std::fs::metadata(&full).ok();
            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_ms = meta
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            out.push(KnowledgeDocEntry {
                rel_path,
                name,
                size,
                modified_ms,
            });
        }
    }
    subdirs.sort();
    for sub in subdirs {
        collect_knowledge_docs(root, &sub, depth + 1, out);
    }
}

/// Lists markdown knowledge documents strictly inside `path`, skipping build/vendor dirs.
pub fn knowledge_docs(path: &str) -> Result<Vec<KnowledgeDocEntry>, String> {
    let root = expand_home(path);
    if !root.is_dir() {
        return Err(format!("Folder not found: {path}"));
    }
    let mut docs = Vec::new();
    collect_knowledge_docs(&root, &root, 0, &mut docs);
    docs.sort_by_key(|d| doc_sort_rank(&d.rel_path));
    Ok(docs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_owner_and_repo_from_github_remotes() {
        assert_eq!(github_repo("git@github.com:ansxy/panguyuban.git").as_deref(), Some("ansxy/panguyuban"));
        assert_eq!(github_repo("https://github.com/ansxy/panguyuban").as_deref(), Some("ansxy/panguyuban"));
        assert_eq!(github_repo("https://x@github.com/a/b.git/").as_deref(), Some("a/b"));
        assert_eq!(github_repo("git@gitlab.com:a/b.git"), None);
    }

    #[test]
    fn changes_cover_edits_and_new_files() {
        let dir = std::env::temp_dir().join(format!("pan-changes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.to_str().unwrap();
        let run = |args: &[&str]| assert!(git(&dir, args).is_some(), "git {args:?}");
        run(&["init", "-q"]);
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        run(&["add", "a.txt"]);
        run(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        std::fs::write(dir.join("new.txt"), "fresh\n").unwrap();

        let diff = changes(path).unwrap();
        assert!(diff.contains(&"-one".to_string()) && diff.contains(&"+two".to_string()), "{diff:?}");
        assert!(diff.contains(&"+fresh".to_string()), "{diff:?}");

        let names: Vec<_> = list_dir(path).unwrap().into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["a.txt", "new.txt"]);
        assert_eq!(read_file(&format!("{path}/new.txt")).unwrap(), "fresh\n");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_folder_outside_git_has_no_changes() {
        assert_eq!(changes("/").unwrap_err(), "Not a git repository");
    }

    #[test]
    fn a_folder_outside_git_has_no_branch() {
        let s = status("/");
        assert_eq!((s.branch, s.ahead, s.behind, s.github_repo), (None, 0, 0, None));
    }

    #[test]
    fn knowledge_docs_indexes_markdown_and_skips_build_dirs() {
        let dir = std::env::temp_dir().join(format!("pan-kb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("docs/guides")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(dir.join("target/debug")).unwrap();
        std::fs::write(dir.join("README.md"), "# Root").unwrap();
        std::fs::write(dir.join("CLAUDE.md"), "# Claude").unwrap();
        std::fs::write(dir.join("notes.txt"), "not markdown").unwrap();
        std::fs::write(dir.join("docs/guides/setup.md"), "# Setup").unwrap();
        std::fs::write(dir.join("node_modules/pkg/README.md"), "# Ignore").unwrap();
        std::fs::write(dir.join("target/debug/out.md"), "# Ignore").unwrap();

        let docs = knowledge_docs(dir.to_str().unwrap()).unwrap();
        let rels: Vec<_> = docs.iter().map(|d| d.rel_path.as_str()).collect();
        assert_eq!(rels, ["README.md", "CLAUDE.md", "docs/guides/setup.md"]);

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
