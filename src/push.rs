//! WebSocket 事件内容分发：长连接收到的飞书事件，按「应用 + 事件类型 + URL」的规则
//! 用 HTTP POST 原样推一份到自定义地址。
//!
//! - 规则：`data/ws_push.json`（加密，0600），内存里留一份；
//! - 日志：`data/push-logs.jsonl`，每行一条密文，最多 1000 条，成功失败都记；
//! - 推送体就是飞书原始事件体，另外带 `X-Feishu-Event` / `X-Event-Id` / `X-App-Id` 三个头。

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use axum::extract::{Path as AxumPath, Query};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiResponse;
use crate::secure_store;

const MAX_LOGS: usize = 1000;
const BODY_CAP: usize = 4000;

/// 内置可分发的事件（前端下拉用；接口也接受其它 event_key，方便自定义）。
pub const EVENTS: &[(&str, &str)] = &[
    ("contact.user.created_v3", "新员工入职"),
    ("contact.user.deleted_v3", "员工离职"),
    ("contact.user.updated_v3", "员工信息变更"),
    ("contact.department.created_v3", "部门创建"),
    ("contact.department.deleted_v3", "部门删除"),
    ("im.message.receive_v1", "收到消息"),
];

#[derive(Clone, Default)]
pub struct Rule {
    pub id: String,
    pub app_id: String,
    pub event_key: String,
    pub url: String,
    pub enabled: bool,
    pub created_at: i64,
    pub last_at: i64,
    pub last_status: i64,
}

fn data_dir() -> PathBuf {
    crate::ws_relay::event_dir()
}

fn rules_path() -> PathBuf {
    data_dir().join("ws_push.json")
}

fn logs_path() -> PathBuf {
    data_dir().join("push-logs.jsonl")
}

fn event_name(key: &str) -> String {
    EVENTS
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, n)| n.to_string())
        .unwrap_or_else(|| key.to_string())
}

fn load() -> Vec<Rule> {
    let v = match secure_store::read_json(&rules_path()) {
        Some(v) => v,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    if let Some(arr) = v["items"].as_array() {
        for it in arr {
            let id = it["id"].as_str().unwrap_or("").to_string();
            if id.is_empty() {
                continue;
            }
            out.push(Rule {
                id,
                app_id: it["appId"].as_str().unwrap_or("").to_string(),
                event_key: it["eventKey"].as_str().unwrap_or("").to_string(),
                url: it["url"].as_str().unwrap_or("").to_string(),
                enabled: it["enabled"].as_bool().unwrap_or(true),
                created_at: it["createdAt"].as_i64().unwrap_or(0),
                last_at: it["lastAt"].as_i64().unwrap_or(0),
                last_status: it["lastStatus"].as_i64().unwrap_or(0),
            });
        }
    }
    out
}

fn save(list: &[Rule]) {
    let items: Vec<Value> = list
        .iter()
        .map(|r| {
            json!({
                "id": r.id,
                "appId": r.app_id,
                "eventKey": r.event_key,
                "url": r.url,
                "enabled": r.enabled,
                "createdAt": r.created_at,
                "lastAt": r.last_at,
                "lastStatus": r.last_status,
            })
        })
        .collect();
    let doc = json!({ "version": 1, "items": items });
    if secure_store::write_json(&rules_path(), &doc) {
        let _ = crate::credentials::restrict(&rules_path());
    }
    let _ = std::fs::create_dir_all(data_dir());
}

fn table() -> &'static Mutex<Vec<Rule>> {
    static TABLE: OnceLock<Mutex<Vec<Rule>>> = OnceLock::new();
    TABLE.get_or_init(|| Mutex::new(load()))
}

fn rule_json(r: &Rule) -> Value {
    json!({
        "id": r.id,
        "appId": r.app_id,
        "eventKey": r.event_key,
        "eventName": event_name(&r.event_key),
        "url": r.url,
        "enabled": r.enabled,
        "createdAt": r.created_at,
        "lastAt": r.last_at,
        "lastStatus": r.last_status,
    })
}

// ---------------- 接口：规则 ----------------

#[derive(Deserialize, Default)]
pub struct RuleQuery {
    #[serde(default, rename = "appId")]
    pub app_id: String,
}

pub async fn list_rules(Query(q): Query<RuleQuery>) -> Json<ApiResponse<Value>> {
    let t = table().lock().map(|x| x.clone()).unwrap_or_default();
    let items: Vec<Value> = t
        .iter()
        .filter(|r| q.app_id.is_empty() || r.app_id == q.app_id)
        .map(rule_json)
        .collect();
    let events: Vec<Value> = EVENTS
        .iter()
        .map(|(k, n)| json!({ "key": k, "name": n }))
        .collect();
    ApiResponse::ok(json!({
        "items": items,
        "events": events,
        "dir": rules_path().display().to_string(),
    }))
}

#[derive(Deserialize)]
pub struct SaveReq {
    #[serde(default, rename = "appId")]
    pub app_id: String,
    #[serde(default, rename = "eventKey")]
    pub event_key: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub id: String,
}

pub async fn save_rule(Json(req): Json<SaveReq>) -> Json<ApiResponse<Value>> {
    let app_id = req.app_id.trim().to_string();
    let event_key = req.event_key.trim().to_string();
    let url = req.url.trim().to_string();
    if app_id.is_empty() {
        return ApiResponse::fail("缺少 App ID");
    }
    if event_key.is_empty() {
        return ApiResponse::fail("请选择事件");
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return ApiResponse::fail("推送地址要以 http:// 或 https:// 开头");
    }
    let enabled = req.enabled.unwrap_or(true);
    let mut out = Rule::default();
    if let Ok(mut t) = table().lock() {
        if req.id.is_empty() {
            let r = Rule {
                id: format!("push-{}", hex_id()),
                app_id,
                event_key,
                url,
                enabled,
                created_at: chrono::Utc::now().timestamp_millis(),
                last_at: 0,
                last_status: 0,
            };
            t.insert(0, r.clone());
            out = r;
        } else if let Some(r) = t.iter_mut().find(|x| x.id == req.id) {
            r.event_key = event_key;
            r.url = url;
            r.enabled = enabled;
            out = r.clone();
        }
        save(&t);
    }
    if out.id.is_empty() {
        return ApiResponse::fail("没有这条分发规则");
    }
    ApiResponse::ok(rule_json(&out))
}

pub async fn remove_rule(AxumPath(id): AxumPath<String>) -> Json<ApiResponse<Value>> {
    if let Ok(mut t) = table().lock() {
        t.retain(|x| x.id != id);
        save(&t);
    }
    ApiResponse::ok(json!({ "id": id }))
}

/// 开关某条规则。
pub async fn toggle_rule(
    AxumPath(id): AxumPath<String>,
    Json(req): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let enabled = req["enabled"].as_bool().unwrap_or(true);
    let mut found = None;
    if let Ok(mut t) = table().lock() {
        if let Some(r) = t.iter_mut().find(|x| x.id == id) {
            r.enabled = enabled;
            found = Some(r.clone());
        }
        save(&t);
    }
    match found {
        Some(r) => ApiResponse::ok(rule_json(&r)),
        None => ApiResponse::fail("没有这条分发规则"),
    }
}

fn hex_id() -> String {
    // 走统一的跨平台随机源：Windows 上没有 /dev/urandom，旧写法会让所有 id 都是 000000000000。
    let buf = crate::credentials::random_bytes(6).unwrap_or_default();
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

// ---------------- 分发 ----------------

/// 收到事件时调用：命中规则就各起一个异步任务推送，不阻塞接包线程。
pub fn dispatch(app_id: &str, event_key: &str, payload: &Value) {
    let targets: Vec<Rule> = table()
        .lock()
        .map(|t| {
            t.iter()
                .filter(|r| r.enabled && r.app_id == app_id && r.event_key == event_key)
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    if targets.is_empty() {
        return;
    }
    let eid = payload["header"]["event_id"]
        .as_str()
        .unwrap_or("")
        .to_string();
    for r in targets {
        let body = payload.clone();
        let aid = app_id.to_string();
        let key = event_key.to_string();
        let eid = eid.clone();
        tokio::spawn(async move {
            push_one(&aid, &key, &eid, r, body).await;
        });
    }
}

async fn push_one(app_id: &str, event_key: &str, event_id: &str, r: Rule, payload: Value) {
    let t0 = std::time::Instant::now();
    let req_text = payload.to_string();
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            record(
                app_id,
                event_key,
                event_id,
                &r.url,
                0,
                t0.elapsed().as_millis(),
                &e.to_string(),
                &req_text,
                "",
            );
            return;
        }
    };
    let res = client
        .post(&r.url)
        .header("Content-Type", "application/json")
        .header("X-Feishu-Event", event_key)
        .header("X-Event-Id", event_id)
        .header("X-App-Id", app_id)
        .body(req_text.clone())
        .send()
        .await;
    match res {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            let ms = t0.elapsed().as_millis();
            record(
                app_id, event_key, event_id, &r.url, status, ms, "", &req_text, &text,
            );
            // 规则上的「最近一次」只改内存，不每条都写盘
            if let Ok(mut t) = table().lock() {
                if let Some(x) = t.iter_mut().find(|x| x.id == r.id) {
                    x.last_at = chrono::Utc::now().timestamp_millis();
                    x.last_status = status as i64;
                }
            }
        }
        Err(e) => {
            record(
                app_id,
                event_key,
                event_id,
                &r.url,
                0,
                t0.elapsed().as_millis(),
                &e.to_string(),
                &req_text,
                "",
            );
            if let Ok(mut t) = table().lock() {
                if let Some(x) = t.iter_mut().find(|x| x.id == r.id) {
                    x.last_at = chrono::Utc::now().timestamp_millis();
                    x.last_status = 0;
                }
            }
        }
    }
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
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let mut text = String::new();
    for l in lines {
        text.push_str(l);
        text.push('\n');
    }
    if std::fs::write(logs_path(), text.as_bytes()).is_ok() {
        let _ = crate::credentials::restrict(&logs_path());
    }
}

#[allow(clippy::too_many_arguments)]
fn record(
    app_id: &str,
    event_key: &str,
    event_id: &str,
    url: &str,
    status: u16,
    ms: u128,
    err: &str,
    req: &str,
    resp: &str,
) {
    let item = json!({
        "time": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        "appId": app_id,
        "eventKey": event_key,
        "eventName": event_name(event_key),
        "eventId": event_id,
        "url": url,
        "status": status,
        "ok": status >= 200 && status < 300,
        "ms": ms as i64,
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

// ---------------- 接口：推送日志 ----------------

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
    let limit = q.limit.unwrap_or(100);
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
                "{} {} {} {} {} {}",
                v["eventKey"].as_str().unwrap_or(""),
                v["eventName"].as_str().unwrap_or(""),
                v["url"].as_str().unwrap_or(""),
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
        .take(limit.clamp(1, 500))
        .collect();
    ApiResponse::ok(json!({
        "items": page,
        "total": total,
        "offset": offset,
        "limit": limit,
        "dir": logs_path().display().to_string(),
    }))
}
