//! 开放平台报错日志：所有对飞书 OpenAPI 的调用都经过这里，
//! 只有「HTTP 非 200」或「响应里 code 非 0」的请求才落盘，成功的一律不记。
//! 数据在程序同级 `data/api-errors.jsonl`，每行一条（加密），最多保留 1000 条。

use std::io::{BufRead, BufReader};
use std::path::PathBuf;

use serde_json::{json, Value};

use crate::secure_store;

const MAX_LINES: usize = 1000;
const BODY_CAP: usize = 4000;

fn log_path() -> PathBuf {
    crate::ws_relay::event_dir().join("api-errors.jsonl")
}

/// 把 query 里的 token / secret 类参数打码，日志里绝不出现真实凭证。
fn mask_url(url: &str) -> String {
    let keys = [
        "tenant_access_token",
        "user_access_token",
        "access_token",
        "app_secret",
    ];
    let mut s = url.to_string();
    for k in keys {
        s = mask_one(&s, k);
    }
    s
}

fn mask_one(s: &str, key: &str) -> String {
    let pat = format!("{key}=");
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find(&pat) {
        out.push_str(&rest[..i + pat.len()]);
        out.push_str("***");
        let after = &rest[i + pat.len()..];
        let end = after.find('&').unwrap_or(after.len());
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

/// 请求体里凡是键名带 secret / token 的值一律打码。
fn mask_body(v: &Value) -> Value {
    match v {
        Value::Object(o) => {
            let mut m = serde_json::Map::new();
            for (k, val) in o {
                let lk = k.to_lowercase();
                if lk.contains("secret") || lk.contains("token") {
                    m.insert(k.clone(), json!("***"));
                } else {
                    m.insert(k.clone(), mask_body(val));
                }
            }
            Value::Object(m)
        }
        Value::Array(a) => Value::Array(a.iter().map(mask_body).collect()),
        other => other.clone(),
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
    let file = match std::fs::File::open(log_path()) {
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
    let dir = crate::ws_relay::event_dir();
    let _ = std::fs::create_dir_all(&dir);
    let mut text = String::new();
    for l in lines {
        text.push_str(l);
        text.push('\n');
    }
    // 每行已经是密文，整文件再加密会套两层；这里直接写，权限收紧到 0600
    if std::fs::write(log_path(), text.as_bytes()).is_ok() {
        let _ = crate::credentials::restrict(&log_path());
    }
}

/// 记一条调用。status 为 0 表示请求没发出去（网络层失败）。
pub fn record(
    module: &str,
    method: &str,
    url: &str,
    req_body: Option<&Value>,
    status: u16,
    resp_text: &str,
) {
    let parsed: Value = serde_json::from_str(resp_text).unwrap_or(Value::Null);
    let code = parsed.get("code").and_then(|x| x.as_i64()).unwrap_or(-1);
    let msg = parsed
        .get("msg")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    // 成功的不记：200 且 code=0；没有 code 字段也视为成功（非飞书标准响应）
    if status == 200 && (code == 0 || code == -1) {
        return;
    }

    let short: String = url
        .split("/open-apis/")
        .nth(1)
        .map(|x| format!("/open-apis/{}", x.split('?').next().unwrap_or("")))
        .unwrap_or_else(|| url.to_string());
    let item = json!({
        "time": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        "module": module,
        "method": method,
        "path": short,
        "url": mask_url(url),
        "status": status,
        "code": code,
        "msg": if msg.is_empty() {
            if status == 0 { "请求没有发出去".to_string() } else { clip(resp_text, 200) }
        } else { msg },
        "reqBody": req_body.map(|b| clip(&mask_body(b).to_string(), BODY_CAP)).unwrap_or_default(),
        "respBody": clip(resp_text, BODY_CAP),
    });

    let mut lines = read_lines();
    if let Some(enc) = secure_store::seal_line(&item.to_string()) {
        lines.push(enc);
    }
    if lines.len() > MAX_LINES {
        let cut = lines.len() - MAX_LINES;
        lines.drain(0..cut);
    }
    write_lines(&lines);
}

/// 包一层 reqwest 调用：自动取 method / url，失败与异常响应都会落日志。
pub async fn send(
    module: &str,
    rb: reqwest::RequestBuilder,
    req_body: Option<Value>,
) -> Option<(u16, String)> {
    // 全局频控：所有经过这里的开放平台请求（通讯录、审计、授权、祝福…）合计 ≤ 15 次/秒
    crate::ratelimit::acquire().await;
    let (method, url) = rb
        .try_clone()
        .and_then(|b| b.build().ok())
        .map(|r| (r.method().to_string(), r.url().to_string()))
        .unwrap_or_else(|| ("GET".to_string(), String::new()));
    match rb.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            record(module, &method, &url, req_body.as_ref(), status, &text);
            Some((status, text))
        }
        Err(e) => {
            record(module, &method, &url, req_body.as_ref(), 0, &e.to_string());
            None
        }
    }
}

/// 读日志：最新在前，支持关键词过滤（接口、错误信息、请求/响应体）。
pub fn list(limit: usize, offset: usize, q: &str) -> Value {
    let kw = q.trim().to_lowercase();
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
                "{} {} {} {} {}",
                v.get("module").and_then(|x| x.as_str()).unwrap_or(""),
                v.get("path").and_then(|x| x.as_str()).unwrap_or(""),
                v.get("msg").and_then(|x| x.as_str()).unwrap_or(""),
                v.get("reqBody").and_then(|x| x.as_str()).unwrap_or(""),
                v.get("respBody").and_then(|x| x.as_str()).unwrap_or(""),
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
    json!({
        "items": page,
        "total": total,
        "offset": offset,
        "limit": limit,
        "dir": log_path().display().to_string(),
    })
}
