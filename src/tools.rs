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
            if kind.is_empty() {
                kind = c.kind;
            }
            if host.is_empty() {
                host = c.host;
            }
            if port == 0 {
                port = c.port;
            }
            if db.is_empty() {
                db = c.db;
            }
            if user.is_empty() {
                user = c.user;
            }
            if pwd.is_empty() {
                pwd = c.password;
            }
        }
    }
    if kind.is_empty() {
        kind = "mysql".to_string();
    }
    if port == 0 {
        port = if kind == "postgres" { 5432 } else { 3306 };
    }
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
        Ok((version, tables)) => ApiResponse::ok(
            json!({ "ok": true, "ms": ms, "version": version, "tables": tables, "kind": kind }),
        ),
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

async fn test_pg(
    host: &str,
    port: u16,
    db: &str,
    user: &str,
    pwd: &str,
) -> Result<(String, Vec<String>), String> {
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
    if lower.contains("certificate")
        || lower.contains("unknownissuer")
        || lower.contains("invalid peer certificate")
        || lower.contains("certificate is not trusted")
        || lower.contains("tls")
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

async fn test_mysql(
    host: &str,
    port: u16,
    db: &str,
    user: &str,
    pwd: &str,
) -> Result<(String, Vec<String>), String> {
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
            kind: if req.kind.trim().is_empty() {
                "mysql".to_string()
            } else {
                req.kind.trim().to_lowercase()
            },
            name: if req.name.trim().is_empty() {
                host.clone()
            } else {
                req.name.trim().to_string()
            },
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
            c.name = if req.name.trim().is_empty() {
                c.host.clone()
            } else {
                req.name.trim().to_string()
            };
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
    // 走统一的跨平台随机源：Windows 上没有 /dev/urandom，旧写法会让所有 id 都是 000000000000。
    let buf = crate::credentials::random_bytes(6).unwrap_or_default();
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

// ---------------- SAP HANA 租户数据库 ----------------

#[derive(Clone, Default)]
struct HanaConn {
    id: String,
    name: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    tls: String,
    note: String,
    created_at: i64,
}

fn hana_conns_path() -> PathBuf {
    crate::ws_relay::event_dir().join("hana_conns.json")
}

fn load_hana_conns() -> Vec<HanaConn> {
    let v = match secure_store::read_json(&hana_conns_path()) {
        Some(v) => v,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    if let Some(arr) = v["items"].as_array() {
        for it in arr {
            out.push(HanaConn {
                id: it["id"].as_str().unwrap_or("").to_string(),
                name: it["name"].as_str().unwrap_or("").to_string(),
                host: it["host"].as_str().unwrap_or("").to_string(),
                port: it["port"].as_u64().unwrap_or(30015) as u16,
                user: it["user"].as_str().unwrap_or("").to_string(),
                password: it["password"].as_str().unwrap_or("").to_string(),
                tls: it["tls"].as_str().unwrap_or("off").to_string(),
                note: it["note"].as_str().unwrap_or("").to_string(),
                created_at: it["createdAt"].as_i64().unwrap_or(0),
            });
        }
    }
    out
}

fn save_hana_conns(list: &[HanaConn]) {
    let items: Vec<Value> = list
        .iter()
        .map(|c| {
            json!({
                "id": c.id,
                "name": c.name,
                "host": c.host,
                "port": c.port,
                "user": c.user,
                "password": c.password,
                "tls": c.tls,
                "note": c.note,
                "createdAt": c.created_at,
            })
        })
        .collect();
    let doc = json!({ "version": 1, "items": items });
    if secure_store::write_json(&hana_conns_path(), &doc) {
        let _ = crate::credentials::restrict(&hana_conns_path());
    }
}

fn hana_conn_json(c: &HanaConn) -> Value {
    json!({
        "id": c.id,
        "name": c.name,
        "host": c.host,
        "port": c.port,
        "user": c.user,
        "hasPassword": !c.password.is_empty(),
        "tls": if c.tls.is_empty() { "off" } else { c.tls.as_str() },
        "note": c.note,
        "createdAt": c.created_at,
    })
}

#[derive(Clone, Default)]
struct HanaCred {
    host: String,
    port: u16,
    user: String,
    password: String,
    tls: String,
}

/// 请求里带表单值优先，缺的字段（尤其密码）按 id 从已保存配置补。
#[derive(Deserialize, Default)]
pub struct HanaCredReq {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub tls: Option<String>,
}

impl HanaCredReq {
    fn resolve(&self) -> Result<HanaCred, String> {
        let mut host = self.host.trim().to_string();
        let mut port = self.port.unwrap_or(0);
        let mut user = self.user.trim().to_string();
        let mut pwd = self.password.clone().unwrap_or_default();
        let mut tls = self.tls.clone().unwrap_or_default().trim().to_lowercase();
        if !self.id.is_empty() {
            if let Some(c) = load_hana_conns().into_iter().find(|x| x.id == self.id) {
                if host.is_empty() {
                    host = c.host;
                }
                if port == 0 {
                    port = c.port;
                }
                if user.is_empty() {
                    user = c.user;
                }
                if pwd.is_empty() {
                    pwd = c.password;
                }
                if tls.is_empty() {
                    tls = c.tls;
                }
            }
        }
        if host.is_empty() {
            return Err("请填写服务器地址".to_string());
        }
        if user.is_empty() {
            return Err("请填写用户名".to_string());
        }
        if pwd.is_empty() {
            return Err("请填写密码".to_string());
        }
        if port == 0 {
            port = 30015;
        }
        if port < 1 {
            return Err("端口要在 1–65535 之间".to_string());
        }
        if tls.is_empty() {
            tls = "off".to_string();
        }
        Ok(HanaCred {
            host,
            port,
            user,
            password: pwd,
            tls,
        })
    }
}

fn hana_err_text(raw: &str, host: &str, port: u16) -> String {
    let low = raw.to_lowercase();
    if low.contains("invalid username or password")
        || low.contains("authentication failed")
        || low.contains("user name or password")
        || low.contains("[2950]")
    {
        return "用户名或密码不对，请核对后重试".to_string();
    }
    if !host.is_empty() {
        if low.contains("connection refused")
            || low.contains("os error 61")
            || low.contains("os error 10061")
            || low.contains("actively refused")
        {
            return format!(
                "连不上 {host}:{port}（连接被拒绝）：请确认服务器地址、端口和网络是否可达"
            );
        }
        if low.contains("timed out") || low.contains("timeout") {
            return format!("连接 {host}:{port} 超时：请确认地址、端口和防火墙");
        }
        if low.contains("failed to lookup")
            || low.contains("name or service not known")
            || low.contains("dns")
        {
            return format!("解析不了服务器地址 {host}：请检查主机名拼写");
        }
    }
    if low.contains("certificate")
        || low.contains("tls handshake")
        || low.contains("peer sent no certificates")
        || low.contains("ssl")
    {
        return format!("TLS 握手失败：{raw}（服务器不要求加密时请选「不加密」；内网自签证书选「TLS（跳过证书校验）」）");
    }
    clip(raw)
}

fn hana_connect(cred: &HanaCred) -> Result<hdbconnect::Connection, String> {
    let mut b = hdbconnect::ConnectParamsBuilder::new();
    b.hostname(&cred.host)
        .port(cred.port)
        .dbuser(&cred.user)
        .password(&cred.password);
    if cred.tls == "insecure" {
        b.tls_without_server_verification();
    }
    let params = b
        .build()
        .map_err(|e| hana_err_text(&e.to_string(), &cred.host, cred.port))?;
    hdbconnect::Connection::new(params)
        .map_err(|e| hana_err_text(&e.to_string(), &cred.host, cred.port))
}

fn hana_fetch(
    conn: &hdbconnect::Connection,
    sql: &str,
    limit: usize,
) -> Result<(Vec<String>, Vec<Vec<Value>>, bool), String> {
    let mut rs = conn
        .query(sql)
        .map_err(|e| hana_err_text(&e.to_string(), "", 0))?;
    let meta = rs.metadata();
    let cols: Vec<String> = meta.iter().map(|m| m.columnname().to_string()).collect();
    let mut rows: Vec<Vec<Value>> = Vec::new();
    let mut truncated = false;
    loop {
        match rs.next_row() {
            Ok(Some(mut row)) => {
                if rows.len() >= limit {
                    truncated = true;
                    break;
                }
                let mut vals = Vec::with_capacity(cols.len());
                while let Some(v) = row.next_value() {
                    if v.is_null() {
                        vals.push(Value::Null);
                    } else {
                        vals.push(Value::String(v.to_string()));
                    }
                }
                rows.push(vals);
            }
            Ok(None) => break,
            Err(e) => return Err(hana_err_text(&e.to_string(), "", 0)),
        }
    }
    Ok((cols, rows, truncated))
}

fn hana_scalar(conn: &hdbconnect::Connection, sql: &str) -> Option<String> {
    let mut rs = conn.query(sql).ok()?;
    let mut row = rs.next_row().ok()??;
    let v = row.next_value()?;
    if v.is_null() {
        None
    } else {
        Some(v.to_string())
    }
}

fn hana_quote_lit(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn hana_list_schemas(conn: &hdbconnect::Connection) -> Result<Vec<String>, String> {
    let (_, rows, _) = hana_fetch(
        conn,
        "SELECT SCHEMA_NAME FROM SYS.SCHEMAS ORDER BY SCHEMA_NAME",
        2000,
    )?;
    Ok(rows
        .into_iter()
        .filter_map(|r| r.first().and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect())
}

async fn hana_blocking<T, F>(secs: u64, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    match tokio::time::timeout(
        std::time::Duration::from_secs(secs),
        tokio::task::spawn_blocking(f),
    )
    .await
    {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => Err(format!("内部错误：{e}")),
        Err(_) => Err(format!("操作超时（{secs} 秒）")),
    }
}

#[derive(Deserialize)]
pub struct HanaTestReq {
    #[serde(flatten)]
    pub cred: HanaCredReq,
}

pub async fn hana_test(Json(req): Json<HanaTestReq>) -> Json<ApiResponse<Value>> {
    let cred = match req.cred.resolve() {
        Ok(c) => c,
        Err(e) => return ApiResponse::fail(e),
    };
    let t0 = std::time::Instant::now();
    let res = hana_blocking(15, move || -> Result<Value, String> {
        let conn = hana_connect(&cred)?;
        let version = hana_scalar(&conn, "SELECT VERSION FROM M_DATABASE")
            .or_else(|| hana_scalar(&conn, "SELECT VERSION FROM DUMMY"))
            .unwrap_or_default();
        let cur = hana_scalar(&conn, "SELECT CURRENT_SCHEMA FROM DUMMY").unwrap_or_default();
        let schemas = hana_list_schemas(&conn).unwrap_or_default();
        Ok(json!({ "version": version, "currentSchema": cur, "schemas": schemas }))
    })
    .await;
    let ms = t0.elapsed().as_millis() as i64;
    match res {
        Ok(info) => ApiResponse::ok(json!({
            "ok": true,
            "ms": ms,
            "version": info["version"].clone(),
            "currentSchema": info["currentSchema"].clone(),
            "schemas": info["schemas"].clone(),
        })),
        Err(e) => ApiResponse::ok(json!({ "ok": false, "ms": ms, "error": e })),
    }
}

#[derive(Deserialize)]
pub struct HanaTablesReq {
    #[serde(flatten)]
    pub cred: HanaCredReq,
    #[serde(default)]
    pub schema: String,
}

pub async fn hana_tables(Json(req): Json<HanaTablesReq>) -> Json<ApiResponse<Value>> {
    let cred = match req.cred.resolve() {
        Ok(c) => c,
        Err(e) => return ApiResponse::fail(e),
    };
    let schema = req.schema.trim().to_string();
    if schema.is_empty() {
        return ApiResponse::fail("请先选择模式（Schema）");
    }
    let t0 = std::time::Instant::now();
    let schema_in = schema.clone();
    let res = hana_blocking(20, move || -> Result<Vec<Value>, String> {
        let conn = hana_connect(&cred)?;
        let lit = hana_quote_lit(&schema_in);
        let mut items: Vec<(String, String)> = Vec::new();
        let sql_t = format!(
            "SELECT TABLE_NAME, TABLE_TYPE FROM SYS.TABLES WHERE SCHEMA_NAME = {lit} ORDER BY TABLE_NAME"
        );
        let (_, rows, _) = hana_fetch(&conn, &sql_t, 5000)?;
        for r in rows {
            let name = r.first().and_then(|v| v.as_str()).unwrap_or("").to_string();
            let kind = r.get(1).and_then(|v| v.as_str()).unwrap_or("TABLE").to_string();
            if !name.is_empty() {
                items.push((name, kind));
            }
        }
        // 视图单独查，查不到（权限/版本差异）不影响表列表
        let sql_v = format!(
            "SELECT VIEW_NAME FROM SYS.VIEWS WHERE SCHEMA_NAME = {lit} ORDER BY VIEW_NAME"
        );
        if let Ok((_, vrows, _)) = hana_fetch(&conn, &sql_v, 5000) {
            for r in vrows {
                if let Some(v) = r.first().and_then(|v| v.as_str()) {
                    if !v.is_empty() {
                        items.push((v.to_string(), "VIEW".to_string()));
                    }
                }
            }
        }
        items.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
        Ok(items
            .into_iter()
            .map(|(name, kind)| json!({ "name": name, "type": kind }))
            .collect())
    })
    .await;
    let ms = t0.elapsed().as_millis() as i64;
    match res {
        Ok(items) => {
            ApiResponse::ok(json!({ "ok": true, "ms": ms, "schema": schema, "items": items }))
        }
        Err(e) => ApiResponse::ok(json!({ "ok": false, "ms": ms, "error": e })),
    }
}

#[derive(Deserialize)]
pub struct HanaColumnsReq {
    #[serde(flatten)]
    pub cred: HanaCredReq,
    #[serde(default)]
    pub schema: String,
    #[serde(default)]
    pub table: String,
}

pub async fn hana_columns(Json(req): Json<HanaColumnsReq>) -> Json<ApiResponse<Value>> {
    let cred = match req.cred.resolve() {
        Ok(c) => c,
        Err(e) => return ApiResponse::fail(e),
    };
    let schema = req.schema.trim().to_string();
    let table = req.table.trim().to_string();
    if schema.is_empty() || table.is_empty() {
        return ApiResponse::fail("缺少模式或表名");
    }
    let t0 = std::time::Instant::now();
    let res = hana_blocking(20, move || -> Result<Vec<Value>, String> {
        let conn = hana_connect(&cred)?;
        let lit_s = hana_quote_lit(&schema);
        let lit_t = hana_quote_lit(&table);
        let sql = format!(
            "SELECT COLUMN_NAME, DATA_TYPE_NAME, LENGTH, IS_NULLABLE FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = {lit_s} AND TABLE_NAME = {lit_t} ORDER BY POSITION"
        );
        let mut out = match hana_fetch(&conn, &sql, 2000) {
            Ok((_, rows, _)) => rows,
            Err(_) => {
                let sql2 = format!(
                    "SELECT COLUMN_NAME, DATA_TYPE_NAME, LENGTH, IS_NULLABLE FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = {lit_s} AND TABLE_NAME = {lit_t} ORDER BY COLUMN_NAME"
                );
                let (_, rows, _) = hana_fetch(&conn, &sql2, 2000)?;
                rows
            }
        };
        // 视图的字段不在 TABLE_COLUMNS 里，改查 VIEW_COLUMNS
        if out.is_empty() {
            let sqlv = format!(
                "SELECT COLUMN_NAME, DATA_TYPE_NAME, LENGTH, IS_NULLABLE FROM SYS.VIEW_COLUMNS WHERE SCHEMA_NAME = {lit_s} AND VIEW_NAME = {lit_t} ORDER BY POSITION"
            );
            if let Ok((_, vrows, _)) = hana_fetch(&conn, &sqlv, 2000) {
                out = vrows;
            }
        }
        Ok(out
            .into_iter()
            .map(|r| {
                let get = |i: usize| r.get(i).cloned().unwrap_or(Value::Null);
                json!({
                    "name": get(0),
                    "type": get(1),
                    "length": get(2),
                    "nullable": get(3),
                })
            })
            .collect())
    })
    .await;
    let ms = t0.elapsed().as_millis() as i64;
    match res {
        Ok(columns) => ApiResponse::ok(json!({ "ok": true, "ms": ms, "columns": columns })),
        Err(e) => ApiResponse::ok(json!({ "ok": false, "ms": ms, "error": e })),
    }
}

#[derive(Deserialize)]
pub struct HanaQueryReq {
    #[serde(flatten)]
    pub cred: HanaCredReq,
    #[serde(default)]
    pub sql: String,
    #[serde(default)]
    pub limit: Option<usize>,
}

/// 取语句的第一个关键字，跳过空白和注释。
fn hana_first_word(sql: &str) -> String {
    let b: Vec<char> = sql.chars().collect();
    let mut i = 0usize;
    loop {
        while i < b.len() && b[i].is_whitespace() {
            i += 1;
        }
        if i + 1 < b.len() && b[i] == '-' && b[i + 1] == '-' {
            while i < b.len() && b[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if i + 1 < b.len() && b[i] == '/' && b[i + 1] == '*' {
            i += 2;
            while i + 1 < b.len() && !(b[i] == '*' && b[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(b.len());
            continue;
        }
        break;
    }
    let mut w = String::new();
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == '_') {
        w.push(b[i]);
        i += 1;
    }
    w.to_uppercase()
}

fn hana_query_limit(requested: Option<usize>) -> Result<usize, &'static str> {
    let limit = requested.unwrap_or(200);
    if limit == 0 {
        return Err("查询条数必须是正整数");
    }
    Ok(limit) // Preserve the caller's requested count; no fixed row-count ceiling.
}

#[cfg(test)]
mod hana_query_limit_tests {
    use super::hana_query_limit;
    #[test]
    fn honors_counts_above_one_thousand_without_clamping() {
        for n in [1, 100, 1000, 1001, 5000, 10000, 100000] {
            assert_eq!(hana_query_limit(Some(n)), Ok(n));
        }
    }
    #[test]
    fn retains_default_and_rejects_zero() {
        assert_eq!(hana_query_limit(None), Ok(200));
        assert!(hana_query_limit(Some(0)).is_err());
    }
}

pub async fn hana_query(Json(req): Json<HanaQueryReq>) -> Json<ApiResponse<Value>> {
    let cred = match req.cred.resolve() {
        Ok(c) => c,
        Err(e) => return ApiResponse::fail(e),
    };
    let sql = req.sql.trim().trim_end_matches(';').trim().to_string();
    if sql.is_empty() {
        return ApiResponse::fail("请输入 SQL 查询语句");
    }
    if sql.contains(';') {
        return ApiResponse::fail("一次只能执行一条 SQL 语句");
    }
    let head = hana_first_word(&sql);
    if !matches!(head.as_str(), "SELECT" | "WITH" | "EXPLAIN") {
        return ApiResponse::fail("这里只支持查询语句（SELECT / WITH），不能改数据");
    }
    let limit = match hana_query_limit(req.limit) {
        Ok(n) => n,
        Err(e) => return ApiResponse::fail(e),
    };
    let t0 = std::time::Instant::now();
    let res = hana_blocking(30, move || -> Result<Value, String> {
        let conn = hana_connect(&cred)?;
        let (cols, rows, truncated) = hana_fetch(&conn, &sql, limit)?;
        let row_count = rows.len();
        Ok(json!({
            "columns": cols,
            "rows": rows,
            "rowCount": row_count,
            "truncated": truncated,
            "limit": limit,
        }))
    })
    .await;
    let ms = t0.elapsed().as_millis() as i64;
    match res {
        Ok(d) => ApiResponse::ok(json!({
            "ok": true,
            "ms": ms,
            "columns": d["columns"].clone(),
            "rows": d["rows"].clone(),
            "rowCount": d["rowCount"].clone(),
            "truncated": d["truncated"].clone(),
            "limit": d["limit"].clone(),
        })),
        Err(e) => ApiResponse::ok(json!({ "ok": false, "ms": ms, "error": e })),
    }
}

#[derive(Deserialize)]
pub struct HanaConnReq {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub tls: Option<String>,
    #[serde(default)]
    pub note: String,
}

fn hana_norm_tls(t: &str) -> String {
    match t.trim().to_lowercase().as_str() {
        "insecure" => "insecure".to_string(),
        _ => "off".to_string(),
    }
}

pub async fn hana_list_conns(
    Query(_q): Query<HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let list = load_hana_conns();
    ApiResponse::ok(json!({
        "items": list.iter().map(hana_conn_json).collect::<Vec<_>>(),
        "dir": hana_conns_path().display().to_string(),
    }))
}

pub async fn hana_save_conn(Json(req): Json<HanaConnReq>) -> Json<ApiResponse<Value>> {
    let host = req.host.trim().to_string();
    if host.is_empty() {
        return ApiResponse::fail("请填写服务器地址");
    }
    let user = req.user.trim().to_string();
    if user.is_empty() {
        return ApiResponse::fail("请填写用户名");
    }
    let mut list = load_hana_conns();
    let port = match req.port.unwrap_or(30015) {
        0 => 30015,
        p => p,
    };
    let tls = hana_norm_tls(req.tls.as_deref().unwrap_or("off"));
    let name = if req.name.trim().is_empty() {
        format!("{}:{}", host, port)
    } else {
        req.name.trim().to_string()
    };
    if req.id.is_empty() {
        let pwd = req.password.clone().unwrap_or_default();
        if pwd.is_empty() {
            return ApiResponse::fail("请填写密码");
        }
        let c = HanaConn {
            id: format!("hana-{}", hex_id()),
            name,
            host,
            port,
            user,
            password: pwd,
            tls,
            note: req.note.trim().to_string(),
            created_at: chrono::Utc::now().timestamp_millis(),
        };
        list.insert(0, c.clone());
        save_hana_conns(&list);
        return ApiResponse::ok(hana_conn_json(&c));
    }
    let mut hit = None;
    for c in list.iter_mut() {
        if c.id == req.id {
            c.name = name;
            c.host = host;
            c.port = port;
            c.user = user;
            if let Some(p) = req.password.clone() {
                if !p.is_empty() {
                    c.password = p;
                }
            }
            c.tls = tls;
            c.note = req.note.trim().to_string();
            hit = Some(c.clone());
            break;
        }
    }
    save_hana_conns(&list);
    match hit {
        Some(c) => ApiResponse::ok(hana_conn_json(&c)),
        None => ApiResponse::fail("没有这条连接配置"),
    }
}

pub async fn hana_remove_conn(AxumPath(id): AxumPath<String>) -> Json<ApiResponse<Value>> {
    let mut list = load_hana_conns();
    list.retain(|c| c.id != id);
    save_hana_conns(&list);
    ApiResponse::ok(json!({ "id": id }))
}

// ---------------- 区域判定（多边形内 / 外） ----------------

/// 把 JSON 数字或数字字符串解析成 f64。
fn region_num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

/// 从 `[x, y]` 或 `{ "x": .., "y": .. }` 里取出一对坐标。
fn region_pair(v: &Value) -> Option<(f64, f64)> {
    match v {
        Value::Array(a) if a.len() == 2 => Some((region_num(&a[0])?, region_num(&a[1])?)),
        Value::Object(_) => Some((region_num(v.get("x")?)?, region_num(v.get("y")?)?)),
        _ => None,
    }
}

/// 点是否落在线段上（含端点）。容差 1e-9。
fn on_segment(a: (f64, f64), b: (f64, f64), p: (f64, f64)) -> bool {
    let (x1, y1) = a;
    let (x2, y2) = b;
    let (px, py) = p;
    let cross = (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
    if cross.abs() > 1e-9 {
        return false;
    }
    let between_x = px >= (x1.min(x2) - 1e-9) && px <= (x1.max(x2) + 1e-9);
    let between_y = py >= (y1.min(y2) - 1e-9) && py <= (y1.max(y2) + 1e-9);
    between_x && between_y
}

/// 射线法判定点是否在多边形内；在边界 / 边上也算在内。
pub fn point_in_polygon(verts: &[(f64, f64)], px: f64, py: f64) -> bool {
    let n = verts.len();
    if n < 3 {
        return false;
    }
    // 先判顶点和边
    for i in 0..n {
        if on_segment(verts[i], verts[(i + 1) % n], (px, py)) {
            return true;
        }
    }
    // 包围盒快速排除
    let min_x = verts.iter().map(|v| v.0).fold(f64::INFINITY, f64::min);
    let max_x = verts.iter().map(|v| v.0).fold(f64::NEG_INFINITY, f64::max);
    let min_y = verts.iter().map(|v| v.1).fold(f64::INFINITY, f64::min);
    let max_y = verts.iter().map(|v| v.1).fold(f64::NEG_INFINITY, f64::max);
    if px < min_x - 1e-9 || px > max_x + 1e-9 || py < min_y - 1e-9 || py > max_y + 1e-9 {
        return false;
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = verts[i];
        let (xj, yj) = verts[j];
        if (yi > py) != (yj > py) {
            let x_intersect = (xj - xi) * (py - yi) / (yj - yi) + xi;
            if px < x_intersect {
                inside = !inside;
            }
        }
        j = i;
    }
    inside
}

#[derive(Deserialize, Default)]
pub struct RegionReq {
    #[serde(default)]
    pub vertices: Value,
    #[serde(default)]
    pub point: Value,
}

/// 区域判定：顶点构成多边形，待判定点在内返回 1，在外返回 0。
pub async fn region_contains(Json(req): Json<RegionReq>) -> Json<ApiResponse<Value>> {
    let mut verts: Vec<(f64, f64)> = Vec::new();
    match &req.vertices {
        Value::Array(arr) => {
            for item in arr {
                match region_pair(item) {
                    Some(p) => verts.push(p),
                    None => {
                        return ApiResponse::fail(
                            "顶点坐标格式不正确，每项应为 [x, y] 或 {\"x\":..,\"y\":..}",
                        )
                    }
                }
            }
        }
        Value::Null => return ApiResponse::fail("请填写区域顶点坐标"),
        _ => return ApiResponse::fail("顶点坐标应为数组，如 [[x, y], [x, y], ...]"),
    }
    if verts.len() < 3 {
        return ApiResponse::fail("区域至少需要 3 个顶点");
    }
    let Some((px, py)) = region_pair(&req.point) else {
        return ApiResponse::fail("待判定点格式不正确，应为 [x, y] 或 {\"x\":..,\"y\":..}");
    };
    let inside = point_in_polygon(&verts, px, py);
    let result: u8 = if inside { 1 } else { 0 };
    ApiResponse::ok(json!({
        "result": result,
        "inside": inside,
        "point": { "x": px, "y": py },
        "vertices": verts.len(),
    }))
}

#[cfg(test)]
mod region_tests {
    use super::point_in_polygon;

    #[test]
    fn inside_square_is_one() {
        let sq = [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)];
        assert!(point_in_polygon(&sq, 5.0, 5.0));
        assert!(!point_in_polygon(&sq, 20.0, 20.0));
        assert!(!point_in_polygon(&sq, -1.0, 5.0));
    }

    #[test]
    fn boundary_and_vertex_count_as_inside() {
        let sq = [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)];
        assert!(point_in_polygon(&sq, 0.0, 5.0)); // 边
        assert!(point_in_polygon(&sq, 0.0, 0.0)); // 顶点
        assert!(point_in_polygon(&sq, 10.0, 10.0)); // 顶点
    }

    #[test]
    fn triangle_classification() {
        let tri = [(0.0, 0.0), (10.0, 0.0), (5.0, 10.0)];
        assert!(point_in_polygon(&tri, 5.0, 3.0));
        assert!(!point_in_polygon(&tri, 9.0, 8.0));
        assert!(!point_in_polygon(&tri, 0.0, 20.0));
    }

    #[test]
    fn fewer_than_three_is_outside() {
        assert!(!point_in_polygon(&[(0.0, 0.0), (10.0, 0.0)], 5.0, 5.0));
    }
}
