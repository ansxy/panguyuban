//! The Requests view's HTTP client. Requests go out from Rust, so the WebView's
//! CORS rules don't apply, and big responses are cut off before they reach the UI.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

/// Body bytes kept beyond this are counted but dropped, so a huge download can't fill memory.
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MultipartPart {
    Text { name: String, value: String },
    File { name: String, path: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum BodyPayload {
    None,
    Raw { text: String },
    UrlEncoded { fields: Vec<(String, String)> },
    Multipart { parts: Vec<MultipartPart> },
}

#[derive(Debug, Deserialize)]
pub struct HttpRequest {
    #[serde(default)]
    pub request_id: Option<String>,
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub body_payload: Option<BodyPayload>,
}

#[derive(Debug, Serialize)]
pub struct HttpResponse {
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<(String, String)>,
    /// At most `MAX_BODY_BYTES`, decoded lossily as UTF-8.
    pub body: String,
    /// Full body size in bytes, including any part that was dropped.
    pub size: usize,
    pub truncated: bool,
    pub elapsed_ms: u64,
    pub final_url: String,
}

/// Tracks in-flight HTTP requests so the UI can abort a slow endpoint by `request_id`.
#[derive(Clone, Default)]
pub struct HttpRegistry {
    inflight: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
}

struct RegistryGuard {
    registry: HttpRegistry,
    id: Option<String>,
}

impl Drop for RegistryGuard {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            if let Ok(mut map) = self.registry.inflight.lock() {
                map.remove(&id);
            }
        }
    }
}

impl HttpRegistry {
    fn register(&self, id: String) -> (oneshot::Receiver<()>, RegistryGuard) {
        let (tx, rx) = oneshot::channel();
        if let Ok(mut map) = self.inflight.lock() {
            if let Some(prev) = map.insert(id.clone(), tx) {
                let _ = prev.send(());
            }
        }
        (
            rx,
            RegistryGuard {
                registry: self.clone(),
                id: Some(id),
            },
        )
    }

    pub fn cancel(&self, request_id: &str) -> bool {
        let sender = self
            .inflight
            .lock()
            .ok()
            .and_then(|mut map| map.remove(request_id));
        match sender {
            Some(tx) => {
                let _ = tx.send(());
                true
            }
            None => false,
        }
    }
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(TIMEOUT)
            .build()
            .expect("HTTP client config is static")
    })
}

fn form_encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => {
                out.push(b as char);
            }
            b' ' => out.push('+'),
            _ => {
                out.push('%');
                out.push_str(&format!("{b:02X}"));
            }
        }
    }
    out
}

fn encode_urlencoded(fields: &[(String, String)]) -> String {
    fields
        .iter()
        .map(|(k, v)| format!("{}={}", form_encode_component(k), form_encode_component(v)))
        .collect::<Vec<_>>()
        .join("&")
}

fn sanitize_header_param(s: &str) -> String {
    s.replace(['\r', '\n'], "").replace('"', "%22")
}

async fn encode_multipart(parts: &[MultipartPart]) -> Result<(String, Vec<u8>), String> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let boundary = format!("----PanguyubanBoundary{}{}", std::process::id(), nanos);
    let mut body = Vec::new();
    for part in parts {
        match part {
            MultipartPart::Text { name, value } => {
                body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
                body.extend_from_slice(
                    format!(
                        "Content-Disposition: form-data; name=\"{}\"\r\n\r\n",
                        sanitize_header_param(name)
                    )
                    .as_bytes(),
                );
                body.extend_from_slice(value.as_bytes());
                body.extend_from_slice(b"\r\n");
            }
            MultipartPart::File { name, path } => {
                let expanded = crate::terminal::expand_home(path.trim());
                let bytes = tokio::fs::read(&expanded)
                    .await
                    .map_err(|e| format!("Could not read file '{}': {e}", expanded.display()))?;
                let filename = Path::new(&expanded)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("file");
                body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
                body.extend_from_slice(
                    format!(
                        "Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\nContent-Type: application/octet-stream\r\n\r\n",
                        sanitize_header_param(name),
                        sanitize_header_param(filename)
                    )
                    .as_bytes(),
                );
                body.extend_from_slice(&bytes);
                body.extend_from_slice(b"\r\n");
            }
        }
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    Ok((format!("multipart/form-data; boundary={boundary}"), body))
}

#[cfg(test)]
pub async fn send(req: HttpRequest) -> Result<HttpResponse, String> {
    send_with_registry(&HttpRegistry::default(), req).await
}

fn decode_content_encoding(
    raw: &[u8],
    encoding: Option<&str>,
    max_bytes: usize,
) -> (Vec<u8>, bool) {
    let Some(enc) = encoding.map(|s| s.trim().to_ascii_lowercase()) else {
        return (raw.to_vec(), false);
    };
    let limit = (max_bytes + 1) as u64;
    let mut out = Vec::new();
    let res = match enc.as_str() {
        "gzip" | "x-gzip" => flate2::read::GzDecoder::new(raw)
            .take(limit)
            .read_to_end(&mut out),
        "deflate" => flate2::read::ZlibDecoder::new(raw)
            .take(limit)
            .read_to_end(&mut out)
            .or_else(|_| {
                out.clear();
                flate2::read::DeflateDecoder::new(raw)
                    .take(limit)
                    .read_to_end(&mut out)
            }),
        "br" => brotli::Decompressor::new(raw, 4096)
            .take(limit)
            .read_to_end(&mut out),
        _ => return (raw.to_vec(), false),
    };
    match res {
        Ok(_) => {
            let truncated = out.len() > max_bytes;
            if truncated {
                out.truncate(max_bytes);
            }
            (out, truncated)
        }
        Err(_) => (raw.to_vec(), false),
    }
}

pub async fn send_with_registry(
    registry: &HttpRegistry,
    req: HttpRequest,
) -> Result<HttpResponse, String> {
    let method = reqwest::Method::from_bytes(req.method.trim().to_uppercase().as_bytes())
        .map_err(|_| format!("Invalid method: {}", req.method))?;
    let mut builder = client().request(method, req.url.trim());

    let is_multipart = matches!(req.body_payload, Some(BodyPayload::Multipart { .. }));
    let mut has_content_type = false;
    for (name, value) in req.headers.iter().filter(|(n, _)| !n.trim().is_empty()) {
        if name.trim().eq_ignore_ascii_case("content-type") {
            if is_multipart {
                continue;
            }
            has_content_type = true;
        }
        builder = builder.header(name.trim(), value.trim());
    }

    match req.body_payload {
        Some(BodyPayload::None) => {}
        Some(BodyPayload::Raw { text }) => {
            if !text.is_empty() {
                builder = builder.body(text);
            }
        }
        Some(BodyPayload::UrlEncoded { fields }) => {
            if !has_content_type {
                builder = builder.header("Content-Type", "application/x-www-form-urlencoded");
            }
            builder = builder.body(encode_urlencoded(&fields));
        }
        Some(BodyPayload::Multipart { parts }) => {
            let (ct, bytes) = encode_multipart(&parts).await?;
            builder = builder.header("Content-Type", ct).body(bytes);
        }
        None => {
            if !req.body.is_empty() {
                builder = builder.body(req.body);
            }
        }
    }

    let (cancel_rx, _guard) = match req.request_id.filter(|id| !id.trim().is_empty()) {
        Some(id) => {
            let (rx, guard) = registry.register(id);
            (Some(rx), Some(guard))
        }
        None => (None, None),
    };

    let started = Instant::now();
    let run = async move {
        let mut res = builder.send().await.map_err(|e| e.to_string())?;
        let status = res.status();
        let final_url = res.url().to_string();
        let headers: Vec<(String, String)> = res
            .headers()
            .iter()
            .map(|(k, v)| (k.to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
            .collect();

        let mut body = Vec::new();
        let mut size = 0;
        while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
            size += chunk.len();
            let room = MAX_BODY_BYTES.saturating_sub(body.len());
            body.extend_from_slice(&chunk[..chunk.len().min(room)]);
        }

        let content_encoding = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-encoding"))
            .map(|(_, v)| v.as_str());
        let wire_truncated = size > body.len();
        let (decoded, decode_truncated) = if wire_truncated {
            (body, false)
        } else {
            decode_content_encoding(&body, content_encoding, MAX_BODY_BYTES)
        };

        Ok(HttpResponse {
            status: status.as_u16(),
            status_text: status.canonical_reason().unwrap_or("").to_string(),
            headers,
            body: String::from_utf8_lossy(&decoded).into_owned(),
            size,
            truncated: wire_truncated || decode_truncated,
            elapsed_ms: started.elapsed().as_millis() as u64,
            final_url,
        })
    };

    match cancel_rx {
        Some(rx) => tokio::select! {
            biased;
            _ = rx => Err("Request cancelled (Cancelled)".into()),
            result = run => result,
        },
        None => run.await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// Serves one canned response on a local port and returns its URL.
    fn serve_once(response: Vec<u8>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/echo", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            stream.write_all(&response).unwrap();
        });
        url
    }

    #[tokio::test]
    async fn caps_large_bodies_and_reports_full_size() {
        let body = vec![b'a'; MAX_BODY_BYTES + 10];
        let mut response =
            format!("HTTP/1.1 201 Created\r\nX-Test: yes\r\nContent-Length: {}\r\n\r\n", body.len()).into_bytes();
        response.extend_from_slice(&body);
        let url = serve_once(response);

        let res = send(HttpRequest {
            request_id: None,
            method: "post".into(),
            url,
            headers: vec![("Content-Type".into(), "text/plain".into()), ("".into(), "skipped".into())],
            body: "hi".into(),
            body_payload: None,
        })
        .await
        .unwrap();

        assert_eq!(res.status, 201);
        assert_eq!(res.status_text, "Created");
        assert!(res.headers.contains(&("x-test".into(), "yes".into())));
        assert_eq!(res.body.len(), MAX_BODY_BYTES);
        assert_eq!(res.size, MAX_BODY_BYTES + 10);
        assert!(res.truncated);
    }

    #[tokio::test]
    async fn rejects_bad_method() {
        let err = send(HttpRequest {
            request_id: None,
            method: "GE T".into(),
            url: "http://127.0.0.1:1".into(),
            headers: vec![],
            body: String::new(),
            body_payload: None,
        })
        .await
        .unwrap_err();
        assert!(err.contains("Invalid method"));
    }

    /// Serves one canned response and returns `(url, rx_of_raw_request_bytes)`.
    fn serve_capture(response: Vec<u8>) -> (String, std::sync::mpsc::Receiver<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/capture", listener.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let mut captured = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        captured.extend_from_slice(&buf[..n]);
                        // Stop once Content-Length is satisfied or no body header present.
                        if let Some(hdr_end) = captured.windows(4).position(|w| w == b"\r\n\r\n") {
                            let hdr = String::from_utf8_lossy(&captured[..hdr_end]).to_lowercase();
                            let expected = hdr
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:"))
                                .and_then(|v| v.trim().parse::<usize>().ok())
                                .unwrap_or(0);
                            if captured.len() >= hdr_end + 4 + expected {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = tx.send(captured);
            let _ = stream.write_all(&response);
        });
        (url, rx)
    }

    #[tokio::test]
    async fn sends_urlencoded_and_reports_final_url() {
        let (url, rx) = serve_capture(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".to_vec());
        let res = send(HttpRequest {
            request_id: None,
            method: "POST".into(),
            url: url.clone(),
            headers: vec![],
            body: String::new(),
            body_payload: Some(BodyPayload::UrlEncoded {
                fields: vec![("a".into(), "1 2".into()), ("b".into(), "x".into())],
            }),
        })
        .await
        .unwrap();

        assert_eq!(res.status, 200);
        assert_eq!(res.final_url, url);
        let raw = String::from_utf8_lossy(&rx.recv().unwrap()).into_owned();
        assert!(raw.to_lowercase().contains("application/x-www-form-urlencoded"));
        assert!(raw.contains("a=1+2&b=x") || raw.contains("a=1%202&b=x"));
    }

    #[tokio::test]
    async fn sends_multipart_text_and_file() {
        let tmp = std::env::temp_dir().join(format!("pangu-http-mp-{}.txt", std::process::id()));
        std::fs::write(&tmp, b"hello-bytes").unwrap();
        let (url, rx) = serve_capture(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".to_vec());

        let res = send(HttpRequest {
            request_id: None,
            method: "POST".into(),
            url,
            headers: vec![],
            body: String::new(),
            body_payload: Some(BodyPayload::Multipart {
                parts: vec![
                    MultipartPart::Text {
                        name: "note".into(),
                        value: "hi".into(),
                    },
                    MultipartPart::File {
                        name: "upload".into(),
                        path: tmp.to_string_lossy().into_owned(),
                    },
                ],
            }),
        })
        .await
        .unwrap();
        let _ = std::fs::remove_file(&tmp);

        assert_eq!(res.status, 200);
        let raw = String::from_utf8_lossy(&rx.recv().unwrap()).into_owned();
        assert!(raw.to_lowercase().contains("multipart/form-data"));
        assert!(raw.contains("name=\"note\""));
        assert!(raw.contains("name=\"upload\""));
        assert!(raw.contains("hello-bytes"));
    }

    #[tokio::test]
    async fn cancels_in_flight_request() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/hang", listener.local_addr().unwrap());
        let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            if let Ok((_stream, _)) = listener.accept() {
                let _ = accepted_tx.send(());
                std::thread::sleep(Duration::from_secs(5));
            }
        });

        let registry = HttpRegistry::default();
        let reg_clone = registry.clone();
        let handle = tokio::spawn(async move {
            send_with_registry(
                &reg_clone,
                HttpRequest {
                    request_id: Some("req-cancel-1".into()),
                    method: "GET".into(),
                    url,
                    headers: vec![],
                    body: String::new(),
                    body_payload: None,
                },
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(2), accepted_rx)
            .await
            .expect("server should accept connection")
            .unwrap();
        assert!(registry.cancel("req-cancel-1"));
        let err = tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("cancelled request should return promptly")
            .unwrap()
            .unwrap_err();
        assert!(err.contains("Cancelled"), "expected Cancelled error, got: {err}");
        assert!(!registry.cancel("req-cancel-1"));
    }

    #[tokio::test]
    async fn multipart_strips_duplicate_content_type_header() {
        let (url, rx) = serve_capture(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".to_vec());
        let res = send(HttpRequest {
            request_id: None,
            method: "POST".into(),
            url,
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: String::new(),
            body_payload: Some(BodyPayload::Multipart {
                parts: vec![MultipartPart::Text {
                    name: "k".into(),
                    value: "v".into(),
                }],
            }),
        })
        .await
        .unwrap();
        assert_eq!(res.status, 200);
        let raw = String::from_utf8_lossy(&rx.recv().unwrap()).to_lowercase();
        let ct_lines: Vec<&str> = raw
            .lines()
            .filter(|l| l.starts_with("content-type:"))
            .collect();
        assert_eq!(ct_lines.len(), 1, "expected exactly 1 Content-Type header, got: {ct_lines:?}");
        assert!(ct_lines[0].contains("multipart/form-data; boundary="));
    }

    #[tokio::test]
    async fn decompresses_gzip_response_body() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(br#"{"hello":"world"}"#).unwrap();
        let gz = enc.finish().unwrap();
        let mut resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
            gz.len()
        )
        .into_bytes();
        resp.extend_from_slice(&gz);
        let url = serve_once(resp);

        let res = send(HttpRequest {
            request_id: None,
            method: "GET".into(),
            url,
            headers: vec![],
            body: String::new(),
            body_payload: None,
        })
        .await
        .unwrap();
        assert_eq!(res.body, r#"{"hello":"world"}"#);
    }
}
