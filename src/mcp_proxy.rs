//! MCP 转发网关：平台对外暴露 `POST /api/mcp`，把 JSON-RPC 原样转发给一个上游 MCP 服务。
//!
//! 用途：本机 IDE / AI 客户端只认一个固定地址，实际能力来自上游 MCP；
//! 鉴权头、上游地址都在平台里配，客户端不用各自保存。
//!
//! - 配置：`data/mcp_proxy.json`（加密，0600）
//! - 日志：`data/mcp_proxy_logs.jsonl`（逐行密文，最多 200 条）

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::sync::Mutex;

use axum::body::{Body, Bytes};
use axum::extract::Query;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiResponse;
use crate::secure_store;

const MAX_LOGS: usize = 200;
const BODY_CAP: usize = 3000;

#[derive(Clone, Default)]
struct ProxyCfg {
    enabled: bool,
    upstream: String,
    headers: HashMap<String, String>,
    updated_at: i64,
}

fn cfg_path() -> PathBuf {
    crate::ws_relay::event_dir().join("mcp_proxy.json")
}

fn logs_path() -> PathBuf {
    crate::ws_relay::event_dir().join("mcp_proxy_logs.jsonl")
}

fn load_cfg() -> ProxyCfg {
    let v = match secure_store::read_json(&cfg_path()) {
        Some(v) => v,
        None => return ProxyCfg::default(),
    };
    let mut headers = HashMap::new();
    if let Some(o) = v["headers"].as_object() {
        for (k, val) in o {
            if let Some(s) = val.as_str() {
                headers.insert(k.clone(), s.to_string());
            }
        }
    }
    ProxyCfg {
        enabled: v["enabled"].as_bool().unwrap_or(false),
        upstream: v["upstream"].as_str().unwrap_or("").to_string(),
        headers,
        updated_at: v["updatedAt"].as_i64().unwrap_or(0),
    }
}

fn persist(c: &ProxyCfg) {
    let mut h = serde_json::Map::new();
    for (k, v) in c.headers.iter() {
        h.insert(k.clone(), json!(v));
    }
    let doc = json!({
        "version": 1,
        "enabled": c.enabled,
        "upstream": c.upstream,
        "headers": Value::Object(h),
        "updatedAt": c.updated_at,
    });
    if secure_store::write_json(&cfg_path(), &doc) {
        let _ = crate::credentials::restrict(&cfg_path());
    }
}

fn cfg_cell() -> &'static Mutex<ProxyCfg> {
    static CELL: std::sync::OnceLock<Mutex<ProxyCfg>> = std::sync::OnceLock::new();
    CELL.get_or_init(|| Mutex::new(load_cfg()))
}

fn clip(s: &str, cap: usize) -> String {
    let mut out: String = s.chars().take(cap).collect();
    if s.chars().count() > cap {
        out.push_str("…（已截断）");
    }
    out
}

fn read_lines() -> Vec<String> {
    let file = match std::fs::File::open(logs_path()) {
        Ok(f) => f,
        Err(_) => return Vec::new(),
    };
    BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect()
}

fn write_lines(lines: &[String]) {
    let mut text = String::new();
    for l in lines {
        text.push_str(l);
        text.push('\n');
    }
    let _ = std::fs::create_dir_all(crate::ws_relay::event_dir());
    if std::fs::write(logs_path(), text.as_bytes()).is_ok() {
        let _ = crate::credentials::restrict(&logs_path());
    }
}

#[allow(clippy::too_many_arguments)]
fn record(method: &str, status: u16, ms: i64, req: &str, resp: &str, upstream: &str, err: &str) {
    let item = json!({
        "time": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        "method": method,
        "status": status,
        "ms": ms,
        "upstream": upstream,
        "err": err,
        "req": clip(req, BODY_CAP),
        "resp": clip(resp, BODY_CAP),
    });
    let mut lines = read_lines();
    if let Some(enc) = secure_store::seal_line(&item.to_string()) {
        lines.push(enc);
    }
    if lines.len() > MAX_LOGS {
        let cut = lines.len() - MAX_LOGS;
        lines.drain(0..cut);
    }
    write_lines(&lines);
}

// ---------------- 配置接口 ----------------

pub async fn get_cfg() -> Json<ApiResponse<Value>> {
    let c = cfg_cell().lock().map(|x| x.clone()).unwrap_or_default();
    let mut h = serde_json::Map::new();
    for (k, v) in c.headers.iter() {
        h.insert(k.clone(), json!(v));
    }
    ApiResponse::ok(json!({
        "enabled": c.enabled,
        "upstream": c.upstream,
        "headers": Value::Object(h),
        "updatedAt": c.updated_at,
        "endpoint": "http://127.0.0.1:8899/api/mcp",
    }))
}

#[derive(Deserialize)]
pub struct CfgReq {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub upstream: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

pub async fn save_cfg(Json(req): Json<CfgReq>) -> Json<ApiResponse<Value>> {
    let upstream = req.upstream.trim().to_string();
    if req.enabled.unwrap_or(true)
        && !(upstream.starts_with("http://") || upstream.starts_with("https://"))
    {
        return ApiResponse::fail("上游地址要以 http:// 或 https:// 开头");
    }
    let mut headers = HashMap::new();
    for (k, v) in req.headers.iter() {
        let k = k.trim().to_string();
        if k.is_empty() {
            continue;
        }
        headers.insert(k, v.trim().to_string());
    }
    let cfg = ProxyCfg {
        enabled: req.enabled.unwrap_or(true),
        upstream,
        headers,
        updated_at: chrono::Utc::now().timestamp_millis(),
    };
    if let Ok(mut c) = cfg_cell().lock() {
        *c = cfg.clone();
    }
    persist(&cfg);
    get_cfg().await
}

// ---------------- 转发 ----------------

const PASS_HEADERS: [&str; 4] = [
    "mcp-session-id",
    "mcp-protocol-version",
    "accept",
    "content-type",
];

pub async fn relay(headers: HeaderMap, body: Bytes) -> Response {
    forward(reqwest::Method::POST, headers, body).await
}

pub async fn relay_delete(headers: HeaderMap, body: Bytes) -> Response {
    forward(reqwest::Method::DELETE, headers, body).await
}

pub async fn relay_get(headers: HeaderMap) -> Response {
    forward(reqwest::Method::GET, headers, Bytes::new()).await
}

async fn forward(method_http: reqwest::Method, headers: HeaderMap, body: Bytes) -> Response {
    let cfg = cfg_cell().lock().map(|x| x.clone()).unwrap_or_default();
    if !cfg.enabled || cfg.upstream.is_empty() {
        let msg = json!({
            "jsonrpc": "2.0", "id": Value::Null,
            "error": { "code": -32000, "message": "MCP 转发未启用或未配置上游地址" }
        });
        return Response::builder()
            .status(StatusCode::SERVICE_UNAVAILABLE)
            .header("content-type", "application/json")
            .body(Body::from(msg.to_string()))
            .unwrap();
    }
    let req_text = String::from_utf8_lossy(&body).to_string();
    let method = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|v| {
            v.get("method")
                .and_then(|m| m.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| method_http.as_str().to_string());
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            record(
                &method,
                0,
                0,
                &req_text,
                "",
                &cfg.upstream,
                &format!("客户端创建失败：{e}"),
            );
            return Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .header("content-type", "application/json")
                .body(Body::from(json!({"error": e.to_string()}).to_string()))
                .unwrap();
        }
    };
    let mut rb = client.request(method_http, &cfg.upstream);
    for k in PASS_HEADERS {
        if let Some(v) = headers.get(k) {
            rb = rb.header(k, v);
        }
    }
    for (k, v) in cfg.headers.iter() {
        if !v.is_empty() {
            rb = rb.header(k.as_str(), v.as_str());
        }
    }
    let t0 = std::time::Instant::now();
    // 全局频控：代理转发同样排队，整体不超过 15 次/秒
    crate::ratelimit::acquire().await;
    let resp = match rb.body(body.clone()).send().await {
        Ok(r) => r,
        Err(e) => {
            let ms = t0.elapsed().as_millis() as i64;
            let err = if e.is_timeout() {
                "上游超时（60 秒）".to_string()
            } else {
                format!("{e}")
            };
            record(&method, 0, ms, &req_text, "", &cfg.upstream, &err);
            let msg = json!({
                "jsonrpc": "2.0", "id": Value::Null,
                "error": { "code": -32001, "message": format!("上游连接失败：{err}") }
            });
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .header("content-type", "application/json")
                .body(Body::from(msg.to_string()))
                .unwrap();
        }
    };
    let status = resp.status();
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_string();
    let sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.to_string());
    let bytes = resp.bytes().await.unwrap_or_default();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let ms = t0.elapsed().as_millis() as i64;
    record(
        &method,
        status.as_u16(),
        ms,
        &req_text,
        &text,
        &cfg.upstream,
        "",
    );
    let mut builder = Response::builder()
        .status(status)
        .header("content-type", ct);
    if let Some(s) = sid {
        builder = builder.header("mcp-session-id", s);
    }
    builder.body(Body::from(bytes)).unwrap()
}

// ---------------- 日志接口 ----------------

#[derive(Deserialize, Default)]
pub struct LogQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

pub async fn logs(Query(q): Query<LogQuery>) -> Json<ApiResponse<Value>> {
    let limit = q.limit.unwrap_or(50);
    let offset = q.offset.unwrap_or(0);
    let kw = q.q.trim().to_lowercase();
    let mut items: Vec<Value> = Vec::new();
    for line in read_lines().iter().rev() {
        let Some(t) = secure_store::open_line(line) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&t) else {
            continue;
        };
        if !kw.is_empty() {
            let hay = format!(
                "{} {} {} {}",
                v["method"].as_str().unwrap_or(""),
                v["err"].as_str().unwrap_or(""),
                v["req"].as_str().unwrap_or(""),
                v["resp"].as_str().unwrap_or(""),
            )
            .to_lowercase();
            if !hay.contains(&kw) {
                continue;
            }
        }
        items.push(v);
    }
    let total = items.len();
    let page: Vec<Value> = items
        .into_iter()
        .skip(offset)
        .take(limit.clamp(1, 200))
        .collect();
    ApiResponse::ok(
        json!({ "items": page, "total": total, "offset": offset, "limit": limit, "dir": logs_path().display().to_string() }),
    )
}
