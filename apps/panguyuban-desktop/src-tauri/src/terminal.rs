//! Embedded terminal: the user's login shell on a PTY. The UI long-polls
//! `read` for output instead of listening to events, so no JS event plumbing.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tokio::sync::mpsc::{channel, Receiver};

/// Read buffer per syscall from the PTY master.
const PTY_READ_BUF_BYTES: usize = 8192;
/// Max queued chunks per terminal (~256 KB) before applying backpressure to the PTY.
const PTY_QUEUE_CHUNKS: usize = 32;
/// Max bytes returned by a single `term_read` IPC call (keeps WKWebView buffers small).
const MAX_READ_BATCH_BYTES: usize = 64 * 1024;

/// tmux server socket name, so Panguyuban's sessions never mix with the user's own tmux.
const TMUX_SOCKET: &str = "panguyuban";

const TMUX_CONF: &str = "set -g status off
set -g mouse on
set -g history-limit 50000
set -sg escape-time 0
set -g default-terminal \"xterm-256color\"
set -as terminal-features \",xterm-256color:RGB\"
set -g focus-events on
set -g allow-rename off
set -g set-titles off
setw -g aggressive-resize on
set -g window-size latest
";
#[cfg(target_os = "macos")]
const TMUX_CONF_MAC: &str = "bind -T copy-mode MouseDragEnd1Pane send -X copy-pipe-and-cancel pbcopy
bind -T copy-mode-vi MouseDragEnd1Pane send -X copy-pipe-and-cancel pbcopy
";

/// The tmux binary, if any (Unix only). GUI apps have a minimal PATH, so check the usual spots first.
fn tmux() -> Option<&'static PathBuf> {
    static TMUX: OnceLock<Option<PathBuf>> = OnceLock::new();
    TMUX.get_or_init(|| {
        if cfg!(windows) {
            return None;
        }
        ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]
            .iter()
            .map(PathBuf::from)
            .find(|p| p.is_file())
            .or_else(|| {
                std::env::var_os("PATH").and_then(|path| {
                    std::env::split_paths(&path).map(|d| d.join("tmux")).find(|p| p.is_file())
                })
            })
    })
    .as_ref()
}

#[cfg(target_os = "macos")]
const FALLBACK_LANG: &str = "en_US.UTF-8";
#[cfg(not(target_os = "macos"))]
const FALLBACK_LANG: &str = "C.UTF-8";

/// True when the locale the shell would get isn't UTF-8 (GUI launches usually set none),
/// so shells and tmux need a UTF-8 LANG. Follows the C lookup order: LC_ALL, LC_CTYPE, LANG.
fn utf8_locale_missing(get: impl Fn(&str) -> Option<String>) -> bool {
    let set = ["LC_ALL", "LC_CTYPE", "LANG"].iter().find_map(|k| get(k).filter(|v| !v.is_empty()));
    !set.map(|v| v.to_ascii_uppercase().replace('-', "").contains("UTF8")).unwrap_or(false)
}

/// Session names end up in tmux args: only `[A-Za-z0-9-]`, 1..=64.
fn valid_session(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn tmux_cmd(tmux: &PathBuf) -> Command {
    let mut c = Command::new(tmux);
    c.args(["-L", TMUX_SOCKET]);
    c
}

/// Writes the tmux config next to the app's data (rewritten if it changed) and returns its path.
fn tmux_conf() -> Result<PathBuf, String> {
    let dir = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir).join("panguyuban");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("tmux.conf");
    #[allow(unused_mut)]
    let mut conf = TMUX_CONF.to_string();
    #[cfg(target_os = "macos")]
    conf.push_str(TMUX_CONF_MAC);
    if std::fs::read_to_string(&path).ok().as_deref() != Some(conf.as_str()) {
        std::fs::write(&path, conf).map_err(|e| e.to_string())?;
    }
    Ok(path)
}

/// Ends a tmux session; errors (no such session, no server) are ignored.
pub fn kill_session(name: &str) -> Result<(), String> {
    if !valid_session(name) {
        return Err("invalid session name".into());
    }
    if let Some(t) = tmux() {
        let _ = tmux_cmd(t).args(["kill-session", "-t", &format!("={name}")]).output();
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct TmuxSession {
    pub name: String,
    pub cwd: String,
}

/// Running tmux sessions with their folders; empty when tmux or its server is absent.
pub fn list_sessions() -> Vec<TmuxSession> {
    let Some(t) = tmux() else { return vec![] };
    let Ok(out) = tmux_cmd(t).args(["list-sessions", "-F", "#{session_name}\t#{pane_current_path}"]).output() else {
        return vec![];
    };
    if !out.status.success() {
        return vec![];
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .filter(|(name, _)| valid_session(name))
        .map(|(name, cwd)| TmuxSession { name: name.into(), cwd: cwd.into() })
        .collect()
}

#[derive(Debug, Serialize)]
pub struct Opened {
    pub id: u32,
    /// The tmux session was already running, so the pane shows live state.
    pub attached: bool,
}

struct Session {
    /// The tmux pane's shell, when this terminal runs in tmux.
    pane_pid: Option<i32>,
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    child: Box<dyn Child + Send + Sync>,
    output: Arc<tokio::sync::Mutex<Receiver<Vec<u8>>>>,
}

#[derive(Default)]
pub struct Terminals {
    next_id: AtomicU32,
    sessions: Mutex<HashMap<u32, Session>>,
}

/// What a pane header shows: the foreground program and its folder (`~`-relative).
#[derive(Debug, Serialize)]
pub struct TermInfo {
    pub command: String,
    pub cwd: String,
    /// The foreground process group, to match an agent session to its pane.
    pub pgid: i32,
}

/// `~` and `~/x` are relative to the home folder; other paths pass through.
pub fn expand_home(path: &str) -> PathBuf {
    match (path.strip_prefix('~'), dirs::home_dir()) {
        (Some(rest), Some(home)) if rest.is_empty() || rest.starts_with('/') => {
            home.join(rest.trim_start_matches('/'))
        }
        _ => PathBuf::from(path),
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }
}

impl Terminals {
    /// Starts `$SHELL -l` in `cwd` (`~` allowed; home when it is not an existing dir).
    /// With a `session` name and tmux installed, runs inside that tmux session (created if new).
    pub fn open(&self, cols: u16, rows: u16, cwd: &str, session: Option<String>) -> Result<Opened, String> {
        let tmux = match &session {
            Some(name) if !valid_session(name) => return Err("invalid session name".into()),
            Some(_) => tmux(),
            None => None,
        };
        let pair = native_pty_system()
            .openpty(size(cols, rows))
            .map_err(|e| e.to_string())?;
        let cwd = expand_home(cwd);
        let dir = match (cwd.is_absolute() && cwd.is_dir(), dirs::home_dir()) {
            (true, _) => Some(cwd),
            (false, home) => home,
        };
        let mut attached = false;
        let mut cmd = match (tmux, &session) {
            (Some(tmux), Some(name)) => {
                // A server that outlived an older app may lack a UTF-8 LANG; new shells inherit the server's.
                if utf8_locale_missing(|k| std::env::var(k).ok()) {
                    let _ = tmux_cmd(tmux).args(["set-environment", "-g", "LANG", FALLBACK_LANG]).output();
                }
                attached = tmux_cmd(tmux)
                    .args(["has-session", "-t", &format!("={name}")])
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                let mut c = CommandBuilder::new(tmux);
                // -u: apps launched from Finder/Dock get no LANG, and without UTF-8 tmux draws
                // every non-ASCII glyph (✻ ❯ ● box lines) as `_`.
                c.args(["-u", "-L", TMUX_SOCKET, "-f"]);
                c.arg(tmux_conf()?);
                c.args(["new-session", "-A", "-s", name]);
                if let Some(d) = &dir {
                    c.arg("-c");
                    c.arg(d);
                }
                c
            }
            _ => {
                let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
                let mut c = CommandBuilder::new(shell);
                c.arg("-l");
                if let Some(d) = &dir {
                    c.cwd(d);
                }
                c
            }
        };
        cmd.env("TERM", "xterm-256color");
        if utf8_locale_missing(|k| std::env::var(k).ok()) {
            cmd.env("LANG", FALLBACK_LANG);
        }
        let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let (tx, rx) = channel(PTY_QUEUE_CHUNKS);
        // Ends when the shell exits or the receiver is dropped; bounded channel applies backpressure.
        std::thread::spawn(move || {
            let mut buf = [0u8; PTY_READ_BUF_BYTES];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 || tx.blocking_send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });

        // The pane's shell pid, for `info`; the server may need a moment to create the session.
        let pane_pid = tmux.zip(session.as_deref()).and_then(|(t, name)| {
            for _ in 0..40 {
                let out = tmux_cmd(t)
                    .args(["display-message", "-p", "-t", &format!("={name}:"), "#{pane_pid}"])
                    .output()
                    .ok()?;
                if let Ok(pid) = String::from_utf8_lossy(&out.stdout).trim().parse::<i32>() {
                    return Some(pid);
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            None
        });

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let session = Session {
            pane_pid,
            master: pair.master,
            writer: Arc::new(Mutex::new(writer)),
            child,
            output: Arc::new(tokio::sync::Mutex::new(rx)),
        };
        self.sessions.lock().map_err(|e| e.to_string())?.insert(id, session);
        Ok(Opened { id, attached })
    }

    /// Waits for the next output, batching up to `MAX_READ_BATCH_BYTES` so IPC responses stay bounded.
    /// `None` once the shell has exited.
    pub async fn read(&self, id: u32) -> Result<Option<Vec<u8>>, String> {
        let output = self
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .get(&id)
            .map(|s| s.output.clone())
            .ok_or("terminal is closed")?;
        let mut rx = output.lock().await;
        let Some(mut out) = rx.recv().await else { return Ok(None) };
        while out.len() + PTY_READ_BUF_BYTES <= MAX_READ_BATCH_BYTES {
            match rx.try_recv() {
                Ok(more) => out.extend(more),
                Err(_) => break,
            }
        }
        Ok(Some(out))
    }

    pub fn write(&self, id: u32, data: &str) -> Result<(), String> {
        let writer = self
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .get(&id)
            .map(|s| s.writer.clone())
            .ok_or("terminal is closed")?;
        let mut writer = writer.lock().map_err(|e| e.to_string())?;
        writer.write_all(data.as_bytes()).map_err(|e| e.to_string())
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        let sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions.get(&id).ok_or("terminal is closed")?;
        session.master.resize(size(cols, rows)).map_err(|e| e.to_string())
    }

    pub fn info(&self, id: u32) -> Result<TermInfo, String> {
        let pid = {
            let sessions = self.sessions.lock().map_err(|e| e.to_string())?;
            let session = sessions.get(&id).ok_or("terminal is closed")?;
            match session.pane_pid {
                // Under tmux the PTY's leader is the tmux client; the pane's own terminal knows the real foreground group.
                Some(pane) => Some(foreground_pgid(pane).filter(|g| *g > 0).unwrap_or(pane)),
                None => session.master.process_group_leader(),
            }
            .ok_or("no foreground process")?
        };
        let cwd = proc_cwd(pid);
        let cwd = match dirs::home_dir().and_then(|h| cwd.strip_prefix(h.to_str()?).map(str::to_string)) {
            Some(rest) => format!("~{rest}"),
            None => cwd,
        };
        Ok(TermInfo { command: proc_name(pid), cwd, pgid: pid })
    }

    /// Detaches only: the PTY client dies, a tmux session keeps running (see `kill_session`).
    pub fn close(&self, id: u32) {
        let Some(session) = self.sessions.lock().ok().and_then(|mut s| s.remove(&id)) else {
            return;
        };
        let Session { master, writer, mut child, output, .. } = session;
        let _ = child.kill();
        drop(writer);
        drop(master);
        drop(output);
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

/// Foreground process group of the terminal `pid` is attached to; no subprocess, cheap to poll.
#[cfg(target_os = "macos")]
fn foreground_pgid(pid: i32) -> Option<i32> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&info) as i32;
    let n = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size)
    };
    (n == size).then_some(info.e_tpgid as i32)
}

#[cfg(target_os = "linux")]
fn foreground_pgid(pid: i32) -> Option<i32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Fields after the last ')' (the command may contain spaces/parens): state ppid pgrp session tty_nr tpgid.
    stat.rsplit_once(')')?.1.split_whitespace().nth(5)?.parse().ok()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn foreground_pgid(_pid: i32) -> Option<i32> {
    None
}

#[cfg(target_os = "macos")]
fn proc_name(pid: i32) -> String {
    let mut buf = [0u8; 256];
    let n = unsafe { libc::proc_name(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    String::from_utf8_lossy(&buf[..n.max(0) as usize]).into_owned()
}

#[cfg(target_os = "macos")]
fn proc_cwd(pid: i32) -> String {
    let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&info) as i32;
    let n = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDVNODEPATHINFO, 0, (&mut info as *mut libc::proc_vnodepathinfo).cast(), size)
    };
    if n != size {
        return String::new();
    }
    // vip_path is a NUL-terminated MAXPATHLEN buffer, split into rows by libc.
    let path = unsafe { std::ffi::CStr::from_ptr(info.pvi_cdir.vip_path.as_ptr().cast()) };
    path.to_string_lossy().into_owned()
}

// ponytail: pane headers fall back to the space folder off macOS.
#[cfg(not(target_os = "macos"))]
fn proc_name(_pid: i32) -> String {
    String::new()
}

#[cfg(not(target_os = "macos"))]
fn proc_cwd(_pid: i32) -> String {
    String::new()
}

/// Opens a web link, `file://` URL, or local file/folder path clicked inside a terminal pane.
pub fn open_target(target: &str, cwd: &str) -> Result<(), String> {
    let trimmed = target.trim();
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") || trimmed.starts_with("mailto:") {
        return open_os_target(trimmed);
    }
    let path = resolve_local_path(trimmed, cwd)?;
    if !path.exists() {
        return Err(format!("Path does not exist: {}", path.display()));
    }
    open_os_target(&path.to_string_lossy())
}

fn resolve_local_path(raw: &str, cwd: &str) -> Result<PathBuf, String> {
    let decoded = if let Some(rest) = raw.strip_prefix("file://") {
        let without_host = rest.strip_prefix("localhost").unwrap_or(rest);
        let without_fragment = without_host.split('#').next().unwrap_or(without_host);
        percent_decode(without_fragment)
    } else {
        raw.to_string()
    };
    if decoded.is_empty() {
        return Err("Empty path".to_string());
    }
    let candidate = to_abs_path(&decoded, cwd);
    if candidate.exists() {
        return Ok(candidate);
    }
    let stripped = strip_line_col(&decoded);
    if stripped != decoded {
        return Ok(to_abs_path(stripped, cwd));
    }
    Ok(candidate)
}

fn to_abs_path(path: &str, cwd: &str) -> PathBuf {
    let expanded = expand_home(path);
    if expanded.is_absolute() {
        expanded
    } else {
        expand_home(cwd).join(expanded)
    }
}

/// Strips trailing `:line` or `:line:col` suffixes (e.g. `src/App.tsx:42:10` -> `src/App.tsx`).
fn strip_line_col(s: &str) -> &str {
    let mut base = s;
    for _ in 0..2 {
        let Some((head, tail)) = base.rsplit_once(':') else { break };
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) && !head.is_empty() {
            base = head;
        } else {
            break;
        }
    }
    base
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub(crate) fn open_os_target(target: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(target)
        .status()
        .map_err(|e| e.to_string())
        .and_then(|s| if s.success() { Ok(()) } else { Err(format!("open exited with {s}")) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn runs_the_shell_and_reports_exit() {
        let terms = Terminals::default();
        let id = terms.open(80, 24, "/", None).unwrap().id;
        terms.write(id, "echo pan-$((40+2)); exit\n").unwrap();
        let mut seen = String::new();
        while let Some(chunk) = terms.read(id).await.unwrap() {
            seen.push_str(&String::from_utf8_lossy(&chunk));
        }
        assert!(seen.contains("pan-42"), "output was: {seen}");
    }

    #[test]
    fn needs_a_utf8_lang_only_when_the_locale_is_not_utf8() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string())
        };
        assert!(utf8_locale_missing(env(&[])), "GUI launch: nothing set");
        assert!(utf8_locale_missing(env(&[("LANG", "C")])));
        assert!(utf8_locale_missing(env(&[("LANG", "")])));
        assert!(!utf8_locale_missing(env(&[("LANG", "en_US.UTF-8")])));
        assert!(!utf8_locale_missing(env(&[("LC_CTYPE", "en_US.utf8")])));
        // LC_ALL wins over LANG, as in libc.
        assert!(utf8_locale_missing(env(&[("LC_ALL", "C"), ("LANG", "en_US.UTF-8")])));
        assert!(!utf8_locale_missing(env(&[("LC_ALL", "C.UTF-8"), ("LANG", "C")])));
    }

    #[test]
    fn expands_only_a_leading_home_tilde() {
        let home = dirs::home_dir().unwrap();
        assert_eq!(expand_home("~"), home);
        assert_eq!(expand_home("~/project"), home.join("project"));
        assert_eq!(expand_home("~bob/x"), PathBuf::from("~bob/x"));
        assert_eq!(expand_home("/tmp"), PathBuf::from("/tmp"));
    }

    #[test]
    fn resolves_file_urls_and_paths_with_line_numbers() {
        let home = dirs::home_dir().unwrap();
        assert_eq!(resolve_local_path("file:///tmp", "~").unwrap(), PathBuf::from("/tmp"));
        assert_eq!(
            resolve_local_path("file://localhost/tmp/hello%20world#L10-L20", "~").unwrap(),
            PathBuf::from("/tmp/hello world")
        );
        assert_eq!(
            resolve_local_path("/tmp/demo.ts:42:10", "~").unwrap(),
            PathBuf::from("/tmp/demo.ts")
        );
        assert_eq!(
            resolve_local_path("src/App.tsx:18", "~/project").unwrap(),
            home.join("project/src/App.tsx")
        );
    }

    #[tokio::test]
    async fn reports_the_foreground_program_and_folder() {
        let terms = Terminals::default();
        let id = terms.open(80, 24, "/tmp", None).unwrap().id;
        terms.write(id, "exec sleep 5\n").unwrap();
        let mut info = terms.info(id).unwrap();
        for _ in 0..50 {
            if info.command == "sleep" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            info = terms.info(id).unwrap();
        }
        assert_eq!(info.command, "sleep");
        assert!(info.pgid > 0);
        assert!(info.cwd.ends_with("/tmp"), "cwd was {}", info.cwd);
        terms.close(id);
        terms.close(id);
    }

    #[tokio::test]
    async fn bounds_each_read_batch_and_delivers_large_output_intact() {
        let terms = Terminals::default();
        let id = terms.open(80, 24, "/", None).unwrap().id;
        // ~512 KB of output, larger than both the queue and single-batch cap.
        terms
            .write(id, "stty -onlcr; yes 0123456789abcdef | head -c 524288; exit\n")
            .unwrap();
        let mut max_chunk = 0usize;
        let mut seen = Vec::new();
        while let Some(chunk) = terms.read(id).await.unwrap() {
            max_chunk = max_chunk.max(chunk.len());
            seen.extend_from_slice(&chunk);
        }
        assert!(max_chunk > 0, "expected output chunks");
        assert!(
            max_chunk <= MAX_READ_BATCH_BYTES,
            "chunk {max_chunk} exceeded cap {MAX_READ_BATCH_BYTES}"
        );
        let text = String::from_utf8_lossy(&seen);
        let count = text.matches("0123456789abcdef").count();
        assert!(count >= 30_000, "expected full burst intact, got {count} lines");
        terms.close(id);
    }

    #[tokio::test]
    async fn closing_under_heavy_output_does_not_hang() {
        let terms = Terminals::default();
        let id = terms.open(80, 24, "/", None).unwrap().id;
        terms.write(id, "yes 0123456789abcdef\n").unwrap();
        // Wait until the shell starts emitting so the bounded queue fills up.
        let chunk = terms.read(id).await.unwrap().unwrap();
        assert!(!chunk.is_empty());
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        terms.close(id);
        assert!(terms.read(id).await.is_err());
    }

    #[test]
    fn session_names_are_validated() {
        for bad in ["a b", "=x", "x;rm", "", "a:b", &"x".repeat(65)] {
            assert!(!valid_session(bad), "{bad:?} should be rejected");
            assert!(Terminals::default().open(80, 24, "/", Some(bad.into())).is_err());
            assert!(kill_session(bad).is_err());
        }
        assert!(valid_session("0c22040c-b395-480d-82fc-52a63414c868"));
    }

    #[tokio::test]
    async fn tmux_session_survives_detach_and_reattaches() {
        if tmux().is_none() {
            return;
        }
        let name = format!("pan-test-{}", std::process::id());
        let terms = Terminals::default();
        let first = terms.open(80, 24, "/tmp", Some(name.clone())).unwrap();
        assert!(!first.attached);
        terms.write(first.id, "echo hi-$((20+1))\n").unwrap();
        let mut seen = String::new();
        while !seen.contains("hi-21") {
            let chunk = tokio::time::timeout(std::time::Duration::from_secs(10), terms.read(first.id))
                .await
                .expect("timed out waiting for output")
                .unwrap()
                .expect("terminal ended");
            seen.push_str(&String::from_utf8_lossy(&chunk));
        }
        // Under tmux the foreground program comes from the pane's terminal, not the tmux client.
        terms.write(first.id, "exec sleep 30\n").unwrap();
        for _ in 0..50 {
            if terms.info(first.id).unwrap().command == "sleep" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert_eq!(terms.info(first.id).unwrap().command, "sleep");
        terms.close(first.id);

        let has = |n: &str| list_sessions().iter().any(|s| s.name == n);
        assert!(has(&name), "session should outlive the detached client");
        let again = terms.open(80, 24, "/tmp", Some(name.clone())).unwrap();
        assert!(again.attached);
        terms.close(again.id);

        kill_session(&name).unwrap();
        assert!(!has(&name));
    }
}
