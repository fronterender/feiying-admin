//! 临时测试 MCP：一键创建一个可给别人调用的 MCP 服务。
//!
//! - 每个实例有独立路径 `/api/mcp/test/<id>` 和随机 token
//! - 工具是内置的小例子（echo / add / now），用来验证调用链路
//! - 有效期可设（2/8/24 小时或永久），过期自动失效；可随时删除
//! - 配置存 `data/test_mcps.json`（加密），调用次数落盘
//! - 复用主服务端口（默认 8899，见 `PLATFORM_PORT`），不再单独开 8900
//!   要让外部机器调用，主服务需要 `PLATFORM_HOST=0.0.0.0` 启动

use std::net::UdpSocket;
use std::path::PathBuf;
use std::sync::Mutex;

use axum::extract::{Path, Query};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiResponse;
use crate::secure_store;

/// 测试 MCP 与主服务共用一个端口：默认 8899，`PLATFORM_PORT` 改了这里也跟着改。
pub fn port() -> u16 {
    std::env::var("PLATFORM_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8899)
}

#[derive(Clone, Default)]
struct TestMcp {
    id: String,
    name: String,
    token: String,
    tools: Vec<String>,
    created_at: i64,
    expires_at: i64, // 0 = 永久
    calls: i64,
    last_at: i64,
}

fn path() -> PathBuf {
    crate::ws_relay::event_dir().join("test_mcps.json")
}

fn cell() -> &'static Mutex<Vec<TestMcp>> {
    static CELL: std::sync::OnceLock<Mutex<Vec<TestMcp>>> = std::sync::OnceLock::new();
    CELL.get_or_init(|| Mutex::new(load()))
}

/// 总开关：默认关闭，只有用户在「工具 → 测试 MCP」页里打开后，外部调用才放行。
fn enabled_cell() -> &'static std::sync::atomic::AtomicBool {
    static FLAG: std::sync::OnceLock<std::sync::atomic::AtomicBool> = std::sync::OnceLock::new();
    FLAG.get_or_init(|| std::sync::atomic::AtomicBool::new(load_enabled()))
}

fn load_enabled() -> bool {
    secure_store::read_json(&path())
        .and_then(|v| v.get("enabled").and_then(|x| x.as_bool()))
        .unwrap_or(false)
}

pub fn enabled() -> bool {
    enabled_cell().load(std::sync::atomic::Ordering::Relaxed)
}

pub fn set_enabled(on: bool) {
    enabled_cell().store(on, std::sync::atomic::Ordering::Relaxed);
    let items = cell().lock().map(|x| x.clone()).unwrap_or_default();
    persist(&items);
}

fn load() -> Vec<TestMcp> {
    let v = match secure_store::read_json(&path()) {
        Some(v) => v,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    if let Some(items) = v["items"].as_array() {
        for it in items {
            out.push(TestMcp {
                id: it["id"].as_str().unwrap_or("").to_string(),
                name: it["name"].as_str().unwrap_or("").to_string(),
                token: it["token"].as_str().unwrap_or("").to_string(),
                tools: it["tools"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default(),
                created_at: it["createdAt"].as_i64().unwrap_or(0),
                expires_at: it["expiresAt"].as_i64().unwrap_or(0),
                calls: it["calls"].as_i64().unwrap_or(0),
                last_at: it["lastAt"].as_i64().unwrap_or(0),
            });
        }
    }
    out
}

fn persist(items: &[TestMcp]) {
    let mut arr = Vec::new();
    for it in items {
        arr.push(json!({
            "id": it.id,
            "name": it.name,
            "token": it.token,
            "tools": it.tools,
            "createdAt": it.created_at,
            "expiresAt": it.expires_at,
            "calls": it.calls,
            "lastAt": it.last_at,
        }));
    }
    let doc = json!({ "version": 1, "enabled": enabled(), "items": arr });
    if secure_store::write_json(&path(), &doc) {
        let _ = crate::credentials::restrict(&path());
    }
}

fn rand_hex(n: usize) -> String {
    let buf = crate::credentials::random_bytes(n).unwrap_or_default();
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 本机在局域网里的地址；拿不到就回 127.0.0.1。
pub fn lan_ip() -> String {
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                let ip = addr.ip();
                if !ip.is_loopback() {
                    return ip.to_string();
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

// ---------------- 工具定义 ----------------

fn tool_specs(names: &[String]) -> Vec<Value> {
    let all = json!([
        {
            "name": "echo",
            "description": "把传入的 message 原样返回，用来验证调用链路",
            "inputSchema": {
                "type": "object",
                "properties": { "message": { "type": "string", "description": "要回显的文本" } },
                "required": ["message"]
            }
        },
        {
            "name": "add",
            "description": "两个数字相加，演示带参数的调用",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "a": { "type": "number", "description": "第一个数" },
                    "b": { "type": "number", "description": "第二个数" }
                },
                "required": ["a", "b"]
            }
        },
        {
            "name": "now",
            "description": "返回服务器当前时间（ISO 8601，东八区）",
            "inputSchema": { "type": "object", "properties": {} }
        }
    ]);
    all.as_array()
        .map(|arr| {
            arr.iter()
                .filter(|t| {
                    let n = t["name"].as_str().unwrap_or("");
                    names.iter().any(|x| x == n)
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn text_result(s: String) -> Value {
    json!({ "content": [{ "type": "text", "text": s }], "isError": false })
}

// ---------------- 接口：创建 / 列表 / 删除 ----------------

#[derive(Deserialize)]
pub struct CreateReq {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub tools: Vec<String>,
    /// 有效期小时；0 表示永久
    #[serde(default)]
    pub hours: Option<i64>,
}

pub async fn create(Json(req): Json<CreateReq>) -> Json<ApiResponse<Value>> {
    let name = if req.name.trim().is_empty() {
        "临时测试 MCP".to_string()
    } else {
        req.name.trim().to_string()
    };
    let mut tools: Vec<String> = req
        .tools
        .into_iter()
        .filter(|t| matches!(t.as_str(), "echo" | "add" | "now"))
        .collect();
    if tools.is_empty() {
        tools.push("echo".to_string());
    }
    let hours = req.hours.unwrap_or(24).clamp(0, 24 * 30);
    let now_ms = now();
    let item = TestMcp {
        id: format!("tm-{}", rand_hex(4)),
        name,
        token: rand_hex(16),
        tools,
        created_at: now_ms,
        expires_at: if hours == 0 {
            0
        } else {
            now_ms + hours * 3600_000
        },
        calls: 0,
        last_at: 0,
    };
    {
        let mut items = match cell().lock() {
            Ok(x) => x,
            Err(_) => return ApiResponse::fail("内部状态异常"),
        };
        items.push(item.clone());
        // 在工具页点「创建」就视为启用，免得创建完却调不通
        enabled_cell().store(true, std::sync::atomic::Ordering::Relaxed);
        persist(&items);
    }
    let mut v = view(&item);
    v["script"] = json!(build_script(&item));
    ApiResponse::ok(v)
}

fn view(it: &TestMcp) -> Value {
    json!({
        "id": it.id,
        "name": it.name,
        "token": it.token,
        "tools": it.tools,
        "createdAt": it.created_at,
        "expiresAt": it.expires_at,
        "calls": it.calls,
        "lastAt": it.last_at,
        "url": format!("http://{}:{}/api/mcp/test/{}", lan_ip(), port(), it.id),
    })
}

pub async fn list() -> Json<ApiResponse<Value>> {
    let items = match cell().lock() {
        Ok(x) => x.clone(),
        Err(_) => return ApiResponse::fail("内部状态异常"),
    };
    let now_ms = now();
    let mut out = Vec::new();
    for it in items.iter() {
        let expired = it.expires_at != 0 && it.expires_at <= now_ms;
        let mut v = view(it);
        v["expired"] = json!(expired);
        out.push(v);
    }
    ApiResponse::ok(
        json!({ "items": out, "lan": lan_ip(), "port": port(), "enabled": enabled(), "dir": path().display().to_string() }),
    )
}

#[derive(Deserialize)]
pub struct EnableReq {
    #[serde(default)]
    pub enabled: bool,
}

/// 工具页的「开启测试 MCP」开关：关掉后外部调用一律 403，实例数据保留。
pub async fn enable(Json(req): Json<EnableReq>) -> Json<ApiResponse<Value>> {
    set_enabled(req.enabled);
    println!(
        "[test-mcp] 总开关：{}",
        if req.enabled { "开启" } else { "关闭" }
    );
    ApiResponse::ok(json!({ "enabled": enabled() }))
}

pub async fn remove(Path(id): Path<String>) -> Json<ApiResponse<Value>> {
    let mut items = match cell().lock() {
        Ok(x) => x,
        Err(_) => return ApiResponse::fail("内部状态异常"),
    };
    let before = items.len();
    items.retain(|x| x.id != id);
    if items.len() == before {
        return ApiResponse::<Value>::fail("没找到这个实例");
    }
    persist(&items);
    ApiResponse::ok(json!({ "id": id }))
}

/// 拼一段能直接跑、能拿到结果的 bash：三段 curl 依次 initialize / tools/list / tools/call。
fn build_script(it: &TestMcp) -> String {
    let url = format!("http://{}:{}/api/mcp/test/{}", lan_ip(), port(), it.id);
    let first_tool = it
        .tools
        .first()
        .cloned()
        .unwrap_or_else(|| "echo".to_string());
    let example_args = if first_tool == "add" {
        r#"{"a":3,"b":5}"#.to_string()
    } else if first_tool == "now" {
        "{}".to_string()
    } else {
        r#"{"message":"hello from curl"}"#.to_string()
    };
    format!(
        r#"#!/usr/bin/env bash
# {name} · 测试 MCP
BASE="__URL__"
TOKEN="__TOKEN__"
H1="Authorization: Bearer $TOKEN"
H2="Content-Type: application/json"

echo "== 1. initialize =="
curl -s "$BASE" -H "$H1" -H "$H2" -d '{{"jsonrpc":"2.0","id":1,"method":"initialize","params":{{"protocolVersion":"2025-06-18","clientInfo":{{"name":"curl","version":"1.0"}}}}}}'
echo
echo "== 2. tools/list =="
curl -s "$BASE" -H "$H1" -H "$H2" -d '{{"jsonrpc":"2.0","id":2,"method":"tools/list"}}'
echo
echo "== 3. tools/call =="
curl -s "$BASE" -H "$H1" -H "$H2" -d '{{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{{"name":"__TOOL__","arguments":__ARGS__}}}}'
echo
"#,
        name = it.name
    )
    .replace("__URL__", &url)
    .replace("__TOKEN__", &it.token)
    .replace("__TOOL__", &first_tool)
    .replace("__ARGS__", &example_args)
}

pub async fn script(Path(id): Path<String>) -> Json<ApiResponse<Value>> {
    let items = match cell().lock() {
        Ok(x) => x.clone(),
        Err(_) => return ApiResponse::<Value>::fail("内部状态异常"),
    };
    let Some(it) = items.into_iter().find(|x| x.id == id) else {
        return ApiResponse::<Value>::fail("没找到这个实例");
    };
    let url = format!("http://{}:{}/api/mcp/test/{}", lan_ip(), port(), it.id);
    let script = build_script(&it);
    ApiResponse::ok(json!({ "id": it.id, "url": url, "token": it.token, "script": script }))
}

// ---------------- MCP 端点 ----------------

#[derive(Deserialize, Default)]
pub struct RpcQuery {
    #[serde(default)]
    pub token: Option<String>,
}

fn unauthorized(msg: &str) -> Response {
    let body =
        json!({ "jsonrpc": "2.0", "id": Value::Null, "error": { "code": -32000, "message": msg } });
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(body.to_string()))
        .unwrap()
}

pub async fn rpc(
    Path(id): Path<String>,
    Query(q): Query<RpcQuery>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !enabled() {
        return (StatusCode::FORBIDDEN, Json(json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": { "code": -32001, "message": "测试 MCP 未开启：请到「工具 → 测试 MCP」打开开关" }
        }))).into_response();
    }
    let items = match cell().lock() {
        Ok(x) => x.clone(),
        Err(_) => return ApiResponse::<Value>::fail("内部状态异常").into_response(),
    };
    let Some(idx) = items.iter().position(|x| x.id == id) else {
        return unauthorized("这个测试 MCP 不存在或已删除");
    };
    let it = &items[idx];
    if it.expires_at != 0 && it.expires_at <= now() {
        return unauthorized("这个测试 MCP 已过期");
    }
    // 鉴权：Bearer 或者 ?token=
    let bearer = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim_start_matches("Bearer ").trim().to_string())
        .unwrap_or_default();
    let qt = q.token.clone().unwrap_or_default();
    if !it.token.is_empty() && bearer != it.token && qt != it.token {
        return unauthorized("token 不正确");
    }
    // 记录调用次数
    if let Ok(mut locked) = cell().lock() {
        if let Some(x) = locked.get_mut(idx) {
            x.calls += 1;
            x.last_at = now();
        }
        persist(&locked);
    }

    let method = body.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let rid = body.get("id").cloned().unwrap_or(Value::Null);
    let is_notification = body.get("id").is_none();
    if is_notification {
        return StatusCode::ACCEPTED.into_response();
    }
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2025-06-18",
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": format!("{} (test)", it.name), "version": "1.0.0" }
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tool_specs(&it.tools) }),
        "tools/call" => {
            let tname = body["params"]["name"].as_str().unwrap_or("");
            let args = &body["params"]["arguments"];
            let enabled = it.tools.iter().any(|t| t == tname);
            if !enabled {
                return Json(json!(rpc_error(
                    rid,
                    -32602,
                    format!("这个实例没有启用工具 {tname}")
                )))
                .into_response();
            }
            match tname {
                "echo" => {
                    let msg = args["message"].as_str().unwrap_or("");
                    text_result(msg.to_string())
                }
                "add" => {
                    let a = args["a"].as_f64().unwrap_or(0.0);
                    let b = args["b"].as_f64().unwrap_or(0.0);
                    let s = a + b;
                    let out = if s.fract() == 0.0 {
                        format!("{}", s as i64)
                    } else {
                        format!("{s}")
                    };
                    text_result(format!("{a} + {b} = {out}"))
                }
                "now" => text_result(
                    chrono::Local::now()
                        .format("%Y-%m-%d %H:%M:%S +08:00")
                        .to_string(),
                ),
                _ => {
                    return Json(json!(rpc_error(rid, -32601, "未实现的工具".to_string())))
                        .into_response()
                }
            }
        }
        _ => {
            return Json(json!(rpc_error(
                rid,
                -32601,
                format!("未实现的方法 {method}")
            )))
            .into_response()
        }
    };
    let mut ok = json!({ "jsonrpc": "2.0", "id": rid, "result": result });
    if method == "tools/call" {
        if let Some(obj) = ok.as_object_mut() {
            obj.insert("id".into(), rid);
        }
    }
    Json(ok).into_response()
}

fn rpc_error(id: Value, code: i64, msg: String) -> Value {
    let id = if id.is_null() { Value::Null } else { id };
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": msg } })
}
