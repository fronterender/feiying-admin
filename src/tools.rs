//! 工具集合：MCP 连接测试、妙搭数据库连接配置。
//!
//! - MCP：只做连通性测试——向 streamable HTTP 端点发一次 `initialize`，
//!   确认握手成功并读出服务端名称 / 版本 / 协议版本，不做工具调用。
//! - 妙搭：连接信息加密落盘（整文件 AES-GCM，0600），列表不含明文密码。

use std::collections::HashMap;
use std::path::PathBuf;

use axum::extract::{Path as AxumPath, Query};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiResponse;
use crate::secure_store;

// ---------------- MCP 连接测试 ----------------

#[derive(Deserialize)]
pub struct McpProbeReq {
    #[serde(default)]
    pub url: String,
    /// 额外请求头，如 Authorization / X-Api-Key。
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

/// 从响应体里取出 JSON-RPC 结果：直连返回 JSON，SSE 返回 `data: {...}` 多行。
fn extract_rpc(body: &str, sse: bool) -> Option<Value> {
    if !sse {
        return serde_json::from_str::<Value>(body).ok();
    }
    for line in body.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("data:") {
            if let Ok(v) = serde_json::from_str::<Value>(rest.trim()) {
                return Some(v);
            }
        }
    }
    None
}

pub async fn mcp_probe(Json(req): Json<McpProbeReq>) -> Json<ApiResponse<Value>> {
    let url = req.url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return ApiResponse::fail("地址要以 http:// 或 https:// 开头");
    }
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(12))
        .build()
    {
        Ok(c) => c,
        Err(e) => return ApiResponse::fail(format!("创建请求客户端失败：{e}")),
    };
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": "feiying-platform", "version": "0.1.0" }
        }
    });
    let mut rb = client
        .post(&url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .body(payload.to_string());
    for (k, v) in req.headers.iter() {
        if k.trim().is_empty() || v.trim().is_empty() {
            continue;
        }
        let lk = k.to_lowercase();
        if ["content-type", "content-length", "host", "accept"].contains(&lk.as_str()) {
            continue;
        }
        rb = rb.header(k.trim(), v.trim());
    }
    let t0 = std::time::Instant::now();
    // 全局频控：测试接口调用同样排队，整体不超过 15 次/秒
    crate::ratelimit::acquire().await;
    let resp = match rb.send().await {
        Ok(r) => r,
        Err(e) => {
            return ApiResponse::ok(json!({
                "ok": false,
                "ms": t0.elapsed().as_millis() as i64,
                "error": if e.is_timeout() { "连接超时（12 秒）".to_string() } else { format!("请求失败：{e}") },
            }));
        }
    };
    let status = resp.status().as_u16();
    let sse = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.contains("text/event-stream"))
        .unwrap_or(false);
    let session = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.to_string());
    let body = resp.text().await.unwrap_or_default();
    let ms = t0.elapsed().as_millis() as i64;
    let rpc = extract_rpc(&body, sse);
    let rpc = match rpc {
        Some(v) => v,
        None => {
            return ApiResponse::ok(json!({
                "ok": false,
                "status": status,
                "ms": ms,
                "error": format!("响应不是合法的 JSON-RPC（HTTP {status}）"),
                "raw": clip(&body),
            }));
        }
    };
    if let Some(err) = rpc.get("error") {
        return ApiResponse::ok(json!({
            "ok": false,
            "status": status,
            "ms": ms,
            "error": err.get("message").and_then(|x| x.as_str()).unwrap_or("握手返回 error"),
            "raw": clip(&body),
        }));
    }
    let result = rpc.get("result").cloned().unwrap_or(Value::Null);
    ApiResponse::ok(json!({
        "ok": true,
        "status": status,
        "ms": ms,
        "sse": sse,
        "server": {
            "name": result["serverInfo"]["name"].as_str().unwrap_or(""),
            "version": result["serverInfo"]["version"].as_str().unwrap_or(""),
        },
        "protocol": result["protocolVersion"].as_str().unwrap_or(""),
        "instructions": result["instructions"].as_str().unwrap_or(""),
        "sessionId": session,
        "capabilities": result.get("capabilities").cloned().unwrap_or(Value::Null),
    }))
}

// ---------------- 妙搭数据库连接（仅存配置 + 连通性测试） ----------------

#[derive(Deserialize)]
pub struct TestReq {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub db: String,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub password: Option<String>,
}

/// 测试连接：表单值优先，缺的（尤其密码）从已保存配置里按 id 补。
pub async fn test_conn(Json(req): Json<TestReq>) -> Json<ApiResponse<Value>> {
    let mut kind = req.kind.trim().to_lowercase();
    let mut host = req.host.trim().to_string();
    let mut port = req.port.unwrap_or(0);
    let mut db = req.db.trim().to_string();
    let mut user = req.user.trim().to_string();
    let mut pwd = req.password.clone().unwrap_or_default();
    if !req.id.is_empty() {
        if let Some(c) = load_conns().into_iter().find(|x| x.id == req.id) {
            if kind.is_empty() { kind = c.kind; }
            if host.is_empty() { host = c.host; }
            if port == 0 { port = c.port; }
            if db.is_empty() { db = c.db; }
            if user.is_empty() { user = c.user; }
            if pwd.is_empty() { pwd = c.password; }
        }
    }
    if kind.is_empty() { kind = "mysql".to_string(); }
    if port == 0 { port = if kind == "postgres" { 5432 } else { 3306 }; }
    if host.is_empty() || user.is_empty() {
        return ApiResponse::fail("请先填写主机和账号");
    }
    let t0 = std::time::Instant::now();
    let timeout = std::time::Duration::from_secs(10);
    let fut = async {
        if kind == "postgres" {
            test_pg(&host, port, &db, &user, &pwd).await
        } else {
            test_mysql(&host, port, &db, &user, &pwd).await
        }
    };
    let res = match tokio::time::timeout(timeout, fut).await {
        Ok(r) => r,
        Err(_) => Err("连接超时（10 秒）".to_string()),
    };
    let ms = t0.elapsed().as_millis() as i64;
    match res {
        Ok((version, tables)) => ApiResponse::ok(json!({ "ok": true, "ms": ms, "version": version, "tables": tables, "kind": kind })),
        Err(e) => ApiResponse::ok(json!({ "ok": false, "ms": ms, "error": e, "kind": kind })),
    }
}

/// 构造 PG 的 TLS 连接器：系统根证书 + rustls（ring）。
/// 妙搭的 PG 网关要求 `sslmode=require`，明文握手会被直接拒绝，
/// 报 `invalid value for parameter "ssl": "required"`。
fn pg_tls() -> Result<tokio_postgres_rustls::MakeRustlsConnect, String> {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // ring provider 在 rustls 0.23 被标记 deprecated（不支持后量子算法），但换 aws-lc-rs
        // 要动整个 TLS 栈，这里明确保留 ring。
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
    let mut roots = rustls::RootCertStore::empty();
    let loaded = rustls_native_certs::load_native_certs();
    for c in loaded.certs {
        let _ = roots.add(c);
    }
    if roots.is_empty() {
        return Err("本机没有可用的根证书，无法校验证书".to_string());
    }
    let config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(tokio_postgres_rustls::MakeRustlsConnect::new(config))
}

async fn test_pg(host: &str, port: u16, db: &str, user: &str, pwd: &str) -> Result<(String, Vec<String>), String> {
    let mut cfg = tokio_postgres::Config::new();
    cfg.host(host)
        .port(port)
        .user(user)
        .ssl_mode(tokio_postgres::config::SslMode::Require)
        .connect_timeout(std::time::Duration::from_secs(8));
    if !pwd.is_empty() {
        cfg.password(pwd);
    }
    if !db.is_empty() {
        cfg.dbname(db);
    }
    let (client, conn) = cfg
        .connect(pg_tls()?)
        .await
        .map_err(|e| pg_err(e, host, port))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let msgs = client
        .simple_query("select version()")
        .await
        .map_err(|e| format!("已连接，但查询失败：{e}"))?;
    let mut v = String::new();
    for m in msgs {
        if let tokio_postgres::SimpleQueryMessage::Row(r) = m {
            if let Some(c) = r.get(0) {
                v = c.to_string();
            }
        }
    }
    let version = v.lines().next().unwrap_or(&v).to_string();
    let mut tables = Vec::new();
    if let Ok(rows) = client
        .simple_query(
            "select coalesce(nullif(table_schema, 'public') || '.', '') || table_name as t \
             from information_schema.tables \
             where table_type = 'BASE TABLE' \
               and table_schema not in ('pg_catalog', 'information_schema') \
             order by 1",
        )
        .await
    {
        for m in rows {
            if let tokio_postgres::SimpleQueryMessage::Row(r) = m {
                if let Some(c) = r.get(0) {
                    tables.push(c.to_string());
                }
            }
        }
    }
    Ok((version, tables))
}

fn pg_err(e: tokio_postgres::Error, host: &str, port: u16) -> String {
    use std::error::Error;
    let mut msg = e.to_string();
    let mut src = e.source();
    while let Some(s) = src {
        let t = s.to_string();
        if !msg.contains(&t) {
            msg.push_str(" — ");
            msg.push_str(&t);
        }
        src = s.source();
    }
    let lower = msg.to_lowercase();
    if lower.contains("certificate") || lower.contains("unknownissuer") || lower.contains("invalid peer certificate")
        || lower.contains("certificate is not trusted") || lower.contains("tls")
    {
        if lower.contains("certificate") || lower.contains("unknownissuer") {
            return format!(
                "无法连接到 {host}:{port} — TLS 证书校验不通过（服务器证书不受本机信任）。若对方使用自签证书，需要在连接时允许跳过校验。详情：{msg}"
            );
        }
    }
    if let Some(db) = e.as_db_error() {
        msg = db.message().to_string();
    }
    format!("无法连接到 {host}:{port} — {msg}")
}

async fn test_mysql(host: &str, port: u16, db: &str, user: &str, pwd: &str) -> Result<(String, Vec<String>), String> {
    use mysql_async::prelude::Queryable;
    let mut builder = mysql_async::OptsBuilder::default()
        .ip_or_hostname(host)
        .tcp_port(port)
        .user(Some(user));
    if !db.is_empty() {
        builder = builder.db_name(Some(db));
    }
    if !pwd.is_empty() {
        builder = builder.pass(Some(pwd));
    }
    let pool = mysql_async::Pool::new(builder);
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| format!("无法连接到 {host}:{port} — {e}"))?;
    let v: Option<String> = conn
        .query_first("SELECT VERSION()")
        .await
        .map_err(|e| format!("{e}"))?;
    let version = v.unwrap_or_else(|| "已连接".to_string());
    let mut tables: Vec<String> = Vec::new();
    if let Ok(rows) = conn
        .query::<String, _>(
            "select table_name from information_schema.tables \
             where table_schema = database() and table_type = 'BASE TABLE' \
             order by table_name",
        )
        .await
    {
        tables = rows;
    }
    let _ = pool.disconnect().await;
    Ok((version, tables))
}

// ---------------- 妙搭数据库连接（仅存配置） ----------------

#[derive(Clone, Default)]
struct Conn {
    id: String,
    kind: String,
    name: String,
    host: String,
    port: u16,
    db: String,
    user: String,
    password: String,
    note: String,
    created_at: i64,
}

fn conns_path() -> PathBuf {
    crate::ws_relay::event_dir().join("miaoda_conns.json")
}

fn load_conns() -> Vec<Conn> {
    let v = match secure_store::read_json(&conns_path()) {
        Some(v) => v,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    if let Some(arr) = v["items"].as_array() {
        for it in arr {
            out.push(Conn {
                id: it["id"].as_str().unwrap_or("").to_string(),
                kind: it["kind"].as_str().unwrap_or("mysql").to_string(),
                name: it["name"].as_str().unwrap_or("").to_string(),
                host: it["host"].as_str().unwrap_or("").to_string(),
                port: it["port"].as_u64().unwrap_or(3306) as u16,
                db: it["db"].as_str().unwrap_or("").to_string(),
                user: it["user"].as_str().unwrap_or("").to_string(),
                password: it["password"].as_str().unwrap_or("").to_string(),
                note: it["note"].as_str().unwrap_or("").to_string(),
                created_at: it["createdAt"].as_i64().unwrap_or(0),
            });
        }
    }
    out
}

fn save_conns(list: &[Conn]) {
    let items: Vec<Value> = list
        .iter()
        .map(|c| {
            json!({
                "id": c.id,
                "kind": c.kind,
                "name": c.name,
                "host": c.host,
                "port": c.port,
                "db": c.db,
                "user": c.user,
                "password": c.password,
                "note": c.note,
                "createdAt": c.created_at,
            })
        })
        .collect();
    let doc = json!({ "version": 1, "items": items });
    if secure_store::write_json(&conns_path(), &doc) {
        let _ = crate::credentials::restrict(&conns_path());
    }
}

fn conn_json(c: &Conn) -> Value {
    json!({
        "id": c.id,
        "kind": c.kind,
        "name": c.name,
        "host": c.host,
        "port": c.port,
        "db": c.db,
        "user": c.user,
        "hasPassword": !c.password.is_empty(),
        "note": c.note,
        "createdAt": c.created_at,
    })
}

pub async fn list_conns(Query(_q): Query<HashMap<String, String>>) -> Json<ApiResponse<Value>> {
    let list = load_conns();
    ApiResponse::ok(json!({
        "items": list.iter().map(conn_json).collect::<Vec<_>>(),
        "dir": conns_path().display().to_string(),
    }))
}

#[derive(Deserialize)]
pub struct ConnReq {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub db: String,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub note: String,
}

pub async fn save_conn(Json(req): Json<ConnReq>) -> Json<ApiResponse<Value>> {
    let host = req.host.trim().to_string();
    if host.is_empty() {
        return ApiResponse::fail("请填写主机地址");
    }
    let mut list = load_conns();
    let port = req.port.unwrap_or(3306);
    if req.id.is_empty() {
        let c = Conn {
            id: format!("miao-{}", hex_id()),
            kind: if req.kind.trim().is_empty() { "mysql".to_string() } else { req.kind.trim().to_lowercase() },
            name: if req.name.trim().is_empty() { host.clone() } else { req.name.trim().to_string() },
            host,
            port,
            db: req.db.trim().to_string(),
            user: req.user.trim().to_string(),
            password: req.password.unwrap_or_default(),
            note: req.note.trim().to_string(),
            created_at: chrono::Utc::now().timestamp_millis(),
        };
        list.insert(0, c.clone());
        save_conns(&list);
        return ApiResponse::ok(conn_json(&c));
    }
    let mut hit = None;
    for c in list.iter_mut() {
        if c.id == req.id {
            if !req.kind.trim().is_empty() {
                c.kind = req.kind.trim().to_lowercase();
            }
            c.name = if req.name.trim().is_empty() { c.host.clone() } else { req.name.trim().to_string() };
            c.host = host;
            c.port = port;
            c.db = req.db.trim().to_string();
            c.user = req.user.trim().to_string();
            if let Some(p) = req.password.clone() {
                if !p.is_empty() {
                    c.password = p;
                }
            }
            c.note = req.note.trim().to_string();
            hit = Some(c.clone());
            break;
        }
    }
    save_conns(&list);
    match hit {
        Some(c) => ApiResponse::ok(conn_json(&c)),
        None => ApiResponse::fail("没有这条连接配置"),
    }
}

pub async fn remove_conn(AxumPath(id): AxumPath<String>) -> Json<ApiResponse<Value>> {
    let mut list = load_conns();
    list.retain(|c| c.id != id);
    save_conns(&list);
    ApiResponse::ok(json!({ "id": id }))
}

fn clip(s: &str) -> String {
    let mut out: String = s.chars().take(2000).collect();
    if s.chars().count() > 2000 {
        out.push_str("…");
    }
    out
}

fn hex_id() -> String {
    use std::io::Read;
    let mut buf = [0u8; 6];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut buf);
    }
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}
