//! WebSocket 事件日志检索。
//! 数据来自程序同级 `data/ws-events-YYYY-MM-DD.jsonl`（每行一条事件），支持按应用、时间段、event_key 过滤。

use std::io::{BufRead, BufReader};
use std::path::PathBuf;

use axum::extract::Query;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiResponse;
use crate::ws_relay::event_dir;

#[derive(Deserialize, Default)]
pub struct LogQuery {
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub event: String,
    #[serde(default)]
    pub from: i64,
    #[serde(default)]
    pub to: i64,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

/// 当天文件列表，按日期倒序（新的在前）。
fn log_files() -> Vec<PathBuf> {
    let dir = event_dir();
    let mut files: Vec<PathBuf> = match std::fs::read_dir(&dir) {
        Ok(rd) => rd
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.starts_with("ws-events-") && n.ends_with(".jsonl"))
                    .unwrap_or(false)
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    files.sort();
    files.reverse();
    files
}

fn load_records(cap: usize) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    'outer: for f in log_files() {
        let file = match std::fs::File::open(&f) {
            Ok(f) => f,
            Err(_) => continue,
        };
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let t = line.trim();
            if t.is_empty() || !t.starts_with('{') {
                continue;
            }
            let t = match crate::secure_store::open_line(t) {
                Some(s) => s,
                None => continue,
            };
            if let Ok(v) = serde_json::from_str::<Value>(&t) {
                out.push(v);
                if out.len() >= cap {
                    break 'outer;
                }
            }
        }
    }
    // 时间倒序：最新的在最前
    out.sort_by(|a, b| {
        b["t"]
            .as_i64()
            .unwrap_or(0)
            .cmp(&a["t"].as_i64().unwrap_or(0))
    });
    out
}

pub async fn query(Query(q): Query<LogQuery>) -> Json<ApiResponse<Value>> {
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let offset = q.offset.unwrap_or(0);
    let app = q.app_id.trim().to_lowercase();
    let ev = q.event.trim().to_lowercase();

    let all = load_records(20000);
    let mut matched: Vec<Value> = Vec::new();
    for v in all {
        let t = v["t"].as_i64().unwrap_or(0);
        if q.from > 0 && t < q.from {
            continue;
        }
        if q.to > 0 && t > q.to {
            continue;
        }
        if !app.is_empty() {
            let a = v["appId"].as_str().unwrap_or("").to_lowercase();
            let n = v["appName"].as_str().unwrap_or("").to_lowercase();
            if a != app && n != app {
                continue;
            }
        }
        if !ev.is_empty() {
            let e = v["event"].as_str().unwrap_or("").to_lowercase();
            if !e.contains(&ev) {
                continue;
            }
        }
        matched.push(v);
    }

    let total = matched.len();
    let items: Vec<Value> = matched.into_iter().skip(offset).take(limit).collect();
    ApiResponse::ok(json!({
        "total": total,
        "items": items,
        "limit": limit,
        "offset": offset,
        "dir": event_dir().display().to_string(),
        "files": log_files().len(),
    }))
}

/// 筛选项：出现过的应用与 event_key。
pub async fn meta() -> Json<ApiResponse<Value>> {
    let all = load_records(20000);
    let mut apps: Vec<(String, String, i64)> = Vec::new();
    let mut events: Vec<(String, i64)> = Vec::new();
    for v in &all {
        let app_id = v["appId"].as_str().unwrap_or("").to_string();
        let app_name = v["appName"].as_str().unwrap_or("").to_string();
        if let Some(slot) = apps.iter_mut().find(|(id, _, _)| id == &app_id) {
            slot.2 += 1;
        } else if !app_id.is_empty() {
            apps.push((app_id, app_name, 1));
        }
        let ev = v["event"].as_str().unwrap_or("").to_string();
        if let Some(slot) = events.iter_mut().find(|(k, _)| k == &ev) {
            slot.1 += 1;
        } else if !ev.is_empty() {
            events.push((ev, 1));
        }
    }
    apps.sort_by(|a, b| b.2.cmp(&a.2));
    events.sort_by(|a, b| b.1.cmp(&a.1));
    ApiResponse::ok(json!({
        "apps": apps.iter().map(|(id, name, n)| json!({"appId": id, "appName": name, "count": n})).collect::<Vec<_>>(),
        "events": events.iter().map(|(k, n)| json!({"event": k, "count": n})).collect::<Vec<_>>(),
        "total": all.len(),
        "dir": event_dir().display().to_string(),
    }))
}

#[derive(Deserialize, Default)]
pub struct ApiErrQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

/// 开放平台报错日志：所有非 200 / code 非 0 的调用（含请求体与响应体）。
pub async fn api_errors(Query(q): Query<ApiErrQuery>) -> Json<ApiResponse<Value>> {
    let limit = q.limit.unwrap_or(100);
    let offset = q.offset.unwrap_or(0);
    ApiResponse::ok(crate::api_log::list(limit, offset, &q.q))
}
