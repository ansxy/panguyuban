//! Live discovery and control of local containers (Docker / OrbStack / Podman)
//! and listening TCP ports, ported from top-bar (Containers.swift, Procs.swift).

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ContainerItem {
    pub id: String,
    pub name: String,
    pub image: String,
    /// "running", "exited", "paused", "created", etc.
    pub state: String,
    /// Human-readable status such as "Up 2 hours" or "Exited (0) 5 minutes ago".
    pub status: String,
    /// Host ports mapped to this container, sorted ascending.
    pub ports: Vec<u16>,
    pub raw_ports: String,
    pub compose_project: Option<String>,
    /// "docker" or "podman"
    pub cli: String,
}

impl ContainerItem {
    pub fn is_running(&self) -> bool {
        self.state.eq_ignore_ascii_case("running")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PortItem {
    pub pid: i32,
    pub ppid: i32,
    pub name: String,
    pub command: String,
    pub ports: Vec<u16>,
    pub cwd: Option<String>,
    pub cpu_percent: f64,
    pub memory_mb: f64,
    pub elapsed: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RuntimeSnapshot {
    pub backend: String,
    pub engine_running: bool,
    pub container_error: Option<String>,
    pub containers: Vec<ContainerItem>,
    pub ports: Vec<PortItem>,
}

/// System/desktop daemons that listen on TCP ports but aren't developer workloads.
const IGNORED_PORT_NAMES: &[&str] = &[
    "rapportd",
    "controlce",
    "controlcenter",
    "sharingd",
    "airplayxpchelper",
    "windowserver",
    "loginwindow",
    "launchd",
    "mdnsresponder",
    "apsd",
    "identityservicesd",
    "cloudd",
    "symptomsd",
    "wifi",
    "bluetoothd",
    "coreaudiod",
    "figurerental",
    "figma_agent",
    "spotify",
    "music",
    "bullshitnotch",
    "topbar",
    "panguyuban",
];

fn search_paths() -> Vec<PathBuf> {
    let home = dirs::home_dir().unwrap_or_default();
    vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".orbstack/bin"),
        PathBuf::from("/Applications/OrbStack.app/Contents/MacOS/xbin"),
        PathBuf::from("/Applications/OrbStack.app/Contents/MacOS/bin"),
        PathBuf::from("/opt/podman/bin"),
        home.join(".local/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
        PathBuf::from("/usr/sbin"),
        PathBuf::from("/sbin"),
    ]
}

pub(crate) fn find_binary(name: &str) -> Option<PathBuf> {
    for dir in search_paths() {
        let full = dir.join(name);
        if is_executable(&full) {
            return Some(full);
        }
    }
    None
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

pub(crate) fn joined_path_env() -> String {
    search_paths()
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(":")
}

fn run_cmd(executable: &Path, args: &[&str]) -> (i32, String, String) {
    let out = Command::new(executable)
        .args(args)
        .env("PATH", joined_path_env())
        .output();
    match out {
        Ok(o) => (
            o.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&o.stdout).into_owned(),
            String::from_utf8_lossy(&o.stderr).into_owned(),
        ),
        Err(e) => (-1, String::new(), e.to_string()),
    }
}

fn discover_containers() -> (String, bool, Option<String>, Vec<ContainerItem>) {
    let orb_installed =
        Path::new("/Applications/OrbStack.app").exists() || find_binary("orbctl").is_some();
    let docker_bin = find_binary("docker");
    let podman_bin = find_binary("podman");

    if let Some(ref docker) = docker_bin {
        let label = if orb_installed { "OrbStack" } else { "Docker" }.to_string();
        let (code, stdout, _stderr) = run_cmd(docker, &["ps", "-a", "--format", "{{json .}}"]);
        if code == 0 {
            return (label, true, None, parse_docker_ndjson(&stdout, "docker"));
        }
        // Docker/OrbStack isn't running: fall back to Podman if it is running.
        if let Some(ref podman) = podman_bin {
            let (pcode, pstdout, _) = run_cmd(podman, &["ps", "-a", "--format", "json"]);
            if pcode == 0 {
                return (
                    "Podman".into(),
                    true,
                    None,
                    parse_podman_json(&pstdout),
                );
            }
        }
        return (
            label.clone(),
            false,
            Some(format!("{label} engine is stopped.")),
            vec![],
        );
    }

    if let Some(ref podman) = podman_bin {
        let (code, stdout, _) = run_cmd(podman, &["ps", "-a", "--format", "json"]);
        if code == 0 {
            return ("Podman".into(), true, None, parse_podman_json(&stdout));
        }
        return (
            "Podman".into(),
            false,
            Some("Podman machine is not running.".into()),
            vec![],
        );
    }

    (
        "None".into(),
        false,
        Some("Neither docker nor podman CLI was found.".into()),
        vec![],
    )
}

pub fn parse_docker_ndjson(text: &str, cli: &str) -> Vec<ContainerItem> {
    let mut items = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let raw_id = obj
            .get("ID")
            .or_else(|| obj.get("Id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if raw_id.is_empty() {
            continue;
        }
        let id: String = raw_id.chars().take(12).collect();
        let name = obj
            .get("Names")
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .trim_start_matches('/')
            .to_string();
        let image = obj
            .get("Image")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let state = obj
            .get("State")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let status = obj
            .get("Status")
            .and_then(Value::as_str)
            .unwrap_or(&state)
            .to_string();
        let raw_ports = obj
            .get("Ports")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let labels = obj.get("Labels").and_then(Value::as_str).unwrap_or("");
        let compose_project = extract_compose_project(labels);
        let ports = extract_host_ports(&raw_ports);
        items.push(ContainerItem {
            id,
            name,
            image,
            state,
            status,
            ports,
            raw_ports,
            compose_project,
            cli: cli.to_string(),
        });
    }
    sort_containers(items)
}

pub fn parse_podman_json(text: &str) -> Vec<ContainerItem> {
    let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(text) else {
        return parse_docker_ndjson(text, "podman");
    };
    let mut items = Vec::new();
    for val in arr {
        let Value::Object(obj) = val else { continue };
        let raw_id = obj
            .get("Id")
            .or_else(|| obj.get("ID"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if raw_id.is_empty() {
            continue;
        }
        let id: String = raw_id.chars().take(12).collect();
        let name = match obj.get("Names") {
            Some(Value::Array(names)) => names
                .first()
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .trim_start_matches('/')
                .to_string(),
            Some(Value::String(s)) => s.trim_start_matches('/').to_string(),
            _ => id.clone(),
        };
        let image = obj
            .get("Image")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let state = obj
            .get("State")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let status = obj
            .get("Status")
            .and_then(Value::as_str)
            .unwrap_or(&state)
            .to_string();

        let mut ports = BTreeSet::new();
        if let Some(Value::Array(port_arr)) = obj.get("Ports") {
            for p in port_arr {
                let hp = p
                    .get("host_port")
                    .or_else(|| p.get("hostPort"))
                    .and_then(Value::as_u64);
                if let Some(port) = hp.and_then(|v| u16::try_from(v).ok()) {
                    if port > 0 {
                        ports.insert(port);
                    }
                }
            }
        } else if let Some(Value::String(port_str)) = obj.get("Ports") {
            for p in extract_host_ports(port_str) {
                ports.insert(p);
            }
        }
        let ports: Vec<u16> = ports.into_iter().collect();
        let raw_ports = ports
            .iter()
            .map(|p| format!(":{p}"))
            .collect::<Vec<_>>()
            .join(", ");

        let compose_project = obj.get("Labels").and_then(Value::as_object).and_then(|m| {
            m.get("com.docker.compose.project")
                .or_else(|| m.get("io.podman.compose.project"))
                .and_then(Value::as_str)
                .map(str::to_string)
        });

        items.push(ContainerItem {
            id,
            name,
            image,
            state,
            status,
            ports,
            raw_ports,
            compose_project,
            cli: "podman".into(),
        });
    }
    sort_containers(items)
}

/// Extracts host ports from Docker's `Ports` string (e.g. `0.0.0.0:3000->3000/tcp, :::8080->80/tcp`).
pub fn extract_host_ports(text: &str) -> Vec<u16> {
    let mut result = BTreeSet::new();
    let parts: Vec<&str> = text.split("->").collect();
    if parts.len() < 2 {
        return vec![];
    }
    for chunk in &parts[..parts.len() - 1] {
        if let Some((_, port_part)) = chunk.rsplit_once(':') {
            if let Ok(port) = port_part.trim().parse::<u16>() {
                if port > 0 {
                    result.insert(port);
                }
            }
        }
    }
    result.into_iter().collect()
}

fn extract_compose_project(labels: &str) -> Option<String> {
    for pair in labels.split(',') {
        if let Some((k, v)) = pair.split_once('=') {
            let k = k.trim();
            if k == "com.docker.compose.project" || k == "io.podman.compose.project" {
                let v = v.trim();
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

fn sort_containers(mut list: Vec<ContainerItem>) -> Vec<ContainerItem> {
    list.sort_by(|a, b| {
        b.is_running()
            .cmp(&a.is_running())
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    list
}

#[cfg(unix)]
fn discover_ports() -> Vec<PortItem> {
    let my_pid = std::process::id() as i32;
    let (_, lsof_out, _) = run_cmd(
        Path::new("/usr/sbin/lsof"),
        &["-iTCP", "-sTCP:LISTEN", "-n", "-P", "-Fpcn"],
    );
    let ports_by_pid = parse_lsof_ports(&lsof_out);
    if ports_by_pid.is_empty() {
        return vec![];
    }

    let (_, ps_out, _) = run_cmd(
        Path::new("/bin/ps"),
        &["-axo", "pid=,ppid=,pcpu=,rss=,etime=,comm=,args="],
    );
    let mut items = parse_ps_port_items(&ps_out, &ports_by_pid, my_pid);
    if items.is_empty() {
        return items;
    }

    let pid_list = items
        .iter()
        .take(60)
        .map(|i| i.pid.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let (_, cwd_out, _) = run_cmd(
        Path::new("/usr/sbin/lsof"),
        &["-a", "-d", "cwd", "-Fn", "-p", &pid_list],
    );
    let cwd_by_pid = parse_lsof_cwd(&cwd_out);
    for item in &mut items {
        item.cwd = cwd_by_pid.get(&item.pid).cloned();
    }
    items
}

#[cfg(not(unix))]
fn discover_ports() -> Vec<PortItem> {
    vec![]
}

pub fn parse_lsof_ports(output: &str) -> HashMap<i32, Vec<u16>> {
    let mut map: HashMap<i32, BTreeSet<u16>> = HashMap::new();
    let mut current_pid: Option<i32> = None;
    for line in output.lines() {
        if let Some(rest) = line.strip_prefix('p') {
            current_pid = rest.trim().parse::<i32>().ok();
        } else if let Some(rest) = line.strip_prefix('n') {
            if let Some(pid) = current_pid {
                if let Some((_, port_str)) = rest.rsplit_once(':') {
                    if let Ok(port) = port_str.trim().parse::<u16>() {
                        if port > 0 {
                            map.entry(pid).or_default().insert(port);
                        }
                    }
                }
            }
        }
    }
    map.into_iter()
        .map(|(pid, set)| (pid, set.into_iter().collect()))
        .collect()
}

pub fn parse_lsof_cwd(output: &str) -> HashMap<i32, String> {
    let mut map = HashMap::new();
    let mut current_pid: Option<i32> = None;
    for line in output.lines() {
        if let Some(rest) = line.strip_prefix('p') {
            current_pid = rest.trim().parse::<i32>().ok();
        } else if let Some(rest) = line.strip_prefix('n') {
            if let Some(pid) = current_pid {
                let path = rest.trim();
                if path.starts_with('/') && path != "/" {
                    map.insert(pid, path.to_string());
                }
            }
        }
    }
    map
}

pub fn parse_ps_port_items(
    ps_out: &str,
    ports_by_pid: &HashMap<i32, Vec<u16>>,
    my_pid: i32,
) -> Vec<PortItem> {
    let mut items = Vec::new();
    for line in ps_out.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut iter = trimmed.split_whitespace();
        let Some(pid_s) = iter.next() else { continue };
        let Some(ppid_s) = iter.next() else { continue };
        let Some(cpu_s) = iter.next() else { continue };
        let Some(rss_s) = iter.next() else { continue };
        let Some(elapsed_s) = iter.next() else { continue };
        let Some(comm_path) = iter.next() else { continue };

        let Ok(pid) = pid_s.parse::<i32>() else { continue };
        let Ok(ppid) = ppid_s.parse::<i32>() else { continue };
        if pid <= 1 || pid == my_pid {
            continue;
        }
        let Some(ports) = ports_by_pid.get(&pid) else {
            continue;
        };
        if ports.is_empty() {
            continue;
        }

        if comm_path.starts_with("/System/")
            || comm_path.starts_with("/usr/libexec/")
            || comm_path.starts_with("/sbin/")
        {
            continue;
        }
        let name = Path::new(comm_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(comm_path)
            .to_string();
        let lower = name.to_lowercase();
        if IGNORED_PORT_NAMES.contains(&lower.as_str()) {
            continue;
        }

        let rest_args: Vec<&str> = iter.collect();
        let command = if rest_args.is_empty() {
            comm_path.to_string()
        } else {
            rest_args.join(" ")
        };

        let cpu_percent = cpu_s.parse::<f64>().unwrap_or(0.0);
        let rss_kb = rss_s.parse::<f64>().unwrap_or(0.0);

        items.push(PortItem {
            pid,
            ppid,
            name,
            command,
            ports: ports.clone(),
            cwd: None,
            cpu_percent,
            memory_mb: (rss_kb / 1024.0 * 10.0).round() / 10.0,
            elapsed: elapsed_s.to_string(),
        });
    }

    items.sort_by(|a, b| {
        a.ports
            .first()
            .cmp(&b.ports.first())
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    items
}

#[tauri::command]
pub async fn runtime_snapshot() -> Result<RuntimeSnapshot, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let (backend, engine_running, container_error, containers) = discover_containers();
        let ports = discover_ports();
        RuntimeSnapshot {
            backend,
            engine_running,
            container_error,
            containers,
            ports,
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn container_action(id: String, cli: String, action: String) -> Result<(), String> {
    let valid_action = match action.as_str() {
        "start" | "stop" | "restart" => action,
        _ => return Err(format!("Unsupported container action: {action}")),
    };
    let cli_name = match cli.as_str() {
        "docker" | "podman" => cli,
        _ => return Err(format!("Unsupported container CLI: {cli}")),
    };
    let clean_id = id.trim().to_string();
    if clean_id.is_empty() || clean_id.starts_with('-') {
        return Err("Invalid container ID".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let bin = find_binary(&cli_name)
            .ok_or_else(|| format!("{cli_name} CLI not found on PATH"))?;
        let (code, _stdout, stderr) = run_cmd(&bin, &[&valid_action, &clean_id]);
        if code == 0 {
            Ok(())
        } else {
            let msg = stderr.trim();
            Err(if msg.is_empty() {
                format!("{cli_name} {valid_action} failed with exit code {code}")
            } else {
                msg.to_string()
            })
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn kill_port_process(pid: i32, force: Option<bool>) -> Result<(), String> {
    let my_pid = std::process::id() as i32;
    if pid <= 1 || pid == my_pid {
        return Err("Refusing to terminate system or app process".into());
    }
    let force = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || terminate_tree(pid, force))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(unix)]
fn terminate_tree(pid: i32, force: bool) -> Result<(), String> {
    let sig_flag = if force { "-KILL" } else { "-TERM" };
    let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
    // Terminate direct child processes first so wrapper scripts don't leave orphans.
    let pid_str = pid.to_string();
    let _ = run_cmd(Path::new("/usr/bin/pkill"), &[sig_flag, "-P", &pid_str]);
    if unsafe { libc::kill(pid, sig) } == 0 {
        Ok(())
    } else {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ESRCH) {
            Ok(())
        } else {
            Err(err.to_string())
        }
    }
}

#[cfg(not(unix))]
fn terminate_tree(_pid: i32, _force: bool) -> Result<(), String> {
    Err("Terminating processes is not supported on this platform yet".into())
}

#[tauri::command]
pub fn open_local_port(port: u16) -> Result<(), String> {
    if port == 0 {
        return Err("Invalid port".into());
    }
    let url = format!("http://localhost:{port}");
    #[cfg(target_os = "macos")]
    let status = Command::new("/usr/bin/open").arg(&url).status();
    #[cfg(target_os = "linux")]
    let status = Command::new("xdg-open").arg(&url).status();
    #[cfg(target_os = "windows")]
    let status = Command::new("cmd").args(["/C", "start", "", &url]).status();

    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("Could not open {url} (exit {:?})", s.code())),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_docker_ndjson_and_sorts_running_first() {
        let input = r#"{"ID":"9988776655443322","Names":"/otel-collector","Image":"otel/collector:latest","State":"exited","Status":"Exited (0) 12 minutes ago","Ports":"","Labels":"com.docker.compose.project=monitoring"}
{"ID":"c1a2b3c4d5e67890","Names":"/postgres-prod","Image":"postgres:16-alpine","State":"running","Status":"Up 4 hours","Ports":"0.0.0.0:5432->5432/tcp, :::5432->5432/tcp","Labels":"com.docker.compose.project=stack,foo=bar"}
{"ID":"a1b2c3d4e5f60000","Names":"api-gateway","Image":"nginx:alpine","State":"running","Status":"Up 1 hour","Ports":"0.0.0.0:8080->80/tcp, 0.0.0.0:3000->3000/tcp","Labels":""}"#;

        let items = parse_docker_ndjson(input, "docker");
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].name, "api-gateway");
        assert_eq!(items[0].id, "a1b2c3d4e5f6");
        assert_eq!(items[0].ports, vec![3000, 8080]);
        assert_eq!(items[1].name, "postgres-prod");
        assert_eq!(items[1].ports, vec![5432]);
        assert_eq!(items[1].compose_project.as_deref(), Some("stack"));
        assert_eq!(items[2].name, "otel-collector");
        assert!(!items[2].is_running());
        assert_eq!(items[2].compose_project.as_deref(), Some("monitoring"));
    }

    #[test]
    fn parses_podman_json_array() {
        let input = r#"[
            {"Id":"abcdef1234567890","Names":["/redis"],"Image":"redis:7","State":"running","Status":"Up 2h","Ports":[{"host_port":6379}],"Labels":{"io.podman.compose.project":"cache"}}
        ]"#;
        let items = parse_podman_json(input);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "redis");
        assert_eq!(items[0].ports, vec![6379]);
        assert_eq!(items[0].compose_project.as_deref(), Some("cache"));
        assert_eq!(items[0].cli, "podman");
    }

    #[test]
    fn parses_lsof_ports_and_ps_items() {
        let lsof = "p48210\ncnode\nn*:3000\nn[::1]:3000\np51092\ncpython3\nn127.0.0.1:8000\np999\ncrapportd\nn*:49152\n";
        let ports = parse_lsof_ports(lsof);
        assert_eq!(ports.get(&48210), Some(&vec![3000]));
        assert_eq!(ports.get(&51092), Some(&vec![8000]));

        let ps = "48210 1 4.2 188416 14:22 /opt/homebrew/bin/node node next dev -p 3000\n\
                  51092 1 1.8 98304 08:45 /usr/local/bin/python3 python3 -m uvicorn app:app\n\
                  999 1 0.1 1024 01:00 /usr/libexec/rapportd /usr/libexec/rapportd\n";
        let items = parse_ps_port_items(ps, &ports, 12345);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].pid, 48210);
        assert_eq!(items[0].ports, vec![3000]);
        assert_eq!(items[0].name, "node");
        assert_eq!(items[1].pid, 51092);
        assert_eq!(items[1].ports, vec![8000]);
    }

    #[test]
    fn parses_lsof_cwd() {
        let cwd = "p48210\nn/Users/ansar/project/web\np51092\nn/\n";
        let map = parse_lsof_cwd(cwd);
        assert_eq!(
            map.get(&48210).map(String::as_str),
            Some("/Users/ansar/project/web")
        );
        assert!(!map.contains_key(&51092));
    }
}
