//! Embedded terminal: the user's login shell on a PTY. The UI long-polls
//! `read` for output instead of listening to events, so no JS event plumbing.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tokio::sync::mpsc::{channel, Receiver};

/// Read buffer per syscall from the PTY master.
const PTY_READ_BUF_BYTES: usize = 8192;
/// Max queued chunks per terminal (~256 KB) before applying backpressure to the PTY.
const PTY_QUEUE_CHUNKS: usize = 32;
/// Max bytes returned by a single `term_read` IPC call (keeps WKWebView buffers small).
const MAX_READ_BATCH_BYTES: usize = 64 * 1024;

struct Session {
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
    pub fn open(&self, cols: u16, rows: u16, cwd: &str) -> Result<u32, String> {
        let pair = native_pty_system()
            .openpty(size(cols, rows))
            .map_err(|e| e.to_string())?;
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut cmd = CommandBuilder::new(shell);
        cmd.arg("-l");
        cmd.env("TERM", "xterm-256color");
        let cwd = expand_home(cwd);
        match (cwd.is_absolute() && cwd.is_dir(), dirs::home_dir()) {
            (true, _) => cmd.cwd(&cwd),
            (false, Some(home)) => cmd.cwd(home),
            (false, None) => {}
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

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let session = Session {
            master: pair.master,
            writer: Arc::new(Mutex::new(writer)),
            child,
            output: Arc::new(tokio::sync::Mutex::new(rx)),
        };
        self.sessions.lock().map_err(|e| e.to_string())?.insert(id, session);
        Ok(id)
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
            session.master.process_group_leader().ok_or("no foreground process")?
        };
        let cwd = proc_cwd(pid);
        let cwd = match dirs::home_dir().and_then(|h| cwd.strip_prefix(h.to_str()?).map(str::to_string)) {
            Some(rest) => format!("~{rest}"),
            None => cwd,
        };
        Ok(TermInfo { command: proc_name(pid), cwd, pgid: pid })
    }

    pub fn close(&self, id: u32) {
        let Some(session) = self.sessions.lock().ok().and_then(|mut s| s.remove(&id)) else {
            return;
        };
        let Session { master, writer, mut child, output } = session;
        let _ = child.kill();
        drop(writer);
        drop(master);
        drop(output);
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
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

fn open_os_target(target: &str) -> Result<(), String> {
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
        let id = terms.open(80, 24, "/").unwrap();
        terms.write(id, "echo pan-$((40+2)); exit\n").unwrap();
        let mut seen = String::new();
        while let Some(chunk) = terms.read(id).await.unwrap() {
            seen.push_str(&String::from_utf8_lossy(&chunk));
        }
        assert!(seen.contains("pan-42"), "output was: {seen}");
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
        let id = terms.open(80, 24, "/tmp").unwrap();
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
        let id = terms.open(80, 24, "/").unwrap();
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
        let id = terms.open(80, 24, "/").unwrap();
        terms.write(id, "yes 0123456789abcdef\n").unwrap();
        // Wait until the shell starts emitting so the bounded queue fills up.
        let chunk = terms.read(id).await.unwrap().unwrap();
        assert!(!chunk.is_empty());
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        terms.close(id);
        assert!(terms.read(id).await.is_err());
    }
}
