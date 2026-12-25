//! 飞书长连接（WebSocket）管理：**Rust 后端直连**，不依赖外部进程。
//!
//! 流程与飞书官方长连接协议一致：
//! 1. `POST {domain}/callback/ws/endpoint`（body `{AppID, AppSecret}`）取 wss 地址与心跳/重连配置；
//! 2. 连上后按 `PingInterval` 定时发 ping 帧（`pbbp2.Frame`, method=0, header type=ping）；
//! 3. 数据帧（method=1, header type=event）里是事件 JSON，落盘到程序同级 `data/ws-events-YYYY-MM-DD.jsonl`，
//!    并按协议回一个 `{"code":0}` 的 ack 帧；
//! 4. 断线按 `ReconnectInterval` 自动重连；连接由后端进程持有，关掉页面不会断。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::Json;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message;

use crate::error::ApiResponse;

// ---------------- pbbp2.Frame（protobuf） ----------------

struct Frame {
    seq: u64,
    log: u64,
    service: i64,
    method: i32,
    headers: Vec<(String, String)>,
    payload: Vec<u8>,
}

fn put_varint(buf: &mut Vec<u8>, mut v: u64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            buf.push(b);
            break;
        }
        buf.push(b | 0x80);
    }
}

fn enc_header(key: &str, value: &str) -> Vec<u8> {
    let mut h = Vec::new();
    h.push(0x0a); // field1 key, wiretype2
    put_varint(&mut h, key.len() as u64);
    h.extend_from_slice(key.as_bytes());
    h.push(0x12); // field2 value, wiretype2
    put_varint(&mut h, value.len() as u64);
    h.extend_from_slice(value.as_bytes());
    h
}

fn enc_frame(
    seq: u64,
    log: u64,
    service: i64,
    method: i32,
    headers: &[(&str, &str)],
    payload: Option<&[u8]>,
) -> Vec<u8> {
    let mut b = Vec::new();
    b.push(0x08); // 1 SeqID varint
    put_varint(&mut b, seq);
    b.push(0x10); // 2 LogID varint
    put_varint(&mut b, log);
    b.push(0x18); // 3 service varint
    put_varint(&mut b, service.max(0) as u64);
    b.push(0x20); // 4 method varint
    put_varint(&mut b, method.max(0) as u64);
    for (k, v) in headers {
        let h = enc_header(k, v);
        b.push(0x2a); // 5 headers, wiretype2
        put_varint(&mut b, h.len() as u64);
        b.extend_from_slice(&h);
    }
    if let Some(p) = payload {
        b.push(0x42); // 8 payload, wiretype2
        put_varint(&mut b, p.len() as u64);
        b.extend_from_slice(p);
    }
    b
}

fn read_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut v: u64 = 0;
    let mut shift = 0;
    while *pos < buf.len() {
        let b = buf[*pos];
        *pos += 1;
        v |= ((b & 0x7f) as u64) << shift;
        if b & 0x80 == 0 {
            return Some(v);
        }
        shift += 7;
        if shift > 63 {
            return None;
        }
    }
    None
}

fn dec_frame(buf: &[u8]) -> Option<Frame> {
    let mut f = Frame {
        seq: 0,
        log: 0,
        service: 0,
        method: 0,
        headers: Vec::new(),
        payload: Vec::new(),
    };
    let mut pos = 0usize;
    while pos < buf.len() {
        let tag = read_varint(buf, &mut pos)? as u32;
        let field = tag >> 3;
        let wt = (tag & 7) as u8;
        match wt {
            0 => {
                let v = read_varint(buf, &mut pos)?;
                match field {
                    1 => f.seq = v,
                    2 => f.log = v,
                    3 => f.service = v as i64,
                    4 => f.method = v as i32,
                    _ => {}
                }
            }
            1 => pos += 8,
            5 => pos += 4,
            2 => {
                let len = read_varint(buf, &mut pos)? as usize;
                if pos + len > buf.len() {
                    return None;
                }
                let data = &buf[pos..pos + len];
                pos += len;
                match field {
                    5 => {
                        // Header{1:key, 2:value}
                        let mut hp = 0usize;
                        let mut key = String::new();
                        let mut val = String::new();
                        while hp < data.len() {
                            let t = read_varint(data, &mut hp)? as u32;
                            let hf = t >> 3;
                            let hw = (t & 7) as u8;
                            if hw != 2 {
                                return None;
                            }
                            let l = read_varint(data, &mut hp)? as usize;
                            if hp + l > data.len() {
                                return None;
                            }
                            let s = String::from_utf8_lossy(&data[hp..hp + l]).to_string();
                            hp += l;
                            match hf {
                                1 => key = s,
                                2 => val = s,
                                _ => {}
                            }
                        }
                        f.headers.push((key, val));
                    }
                    8 => f.payload = data.to_vec(),
                    _ => {}
                }
            }
            _ => return None,
        }
    }
    Some(f)
}

fn header_of<'a>(f: &'a Frame, key: &str) -> Option<&'a str> {
    f.headers
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

// ---------------- 事件留痕 ----------------

/// 事件留痕目录：程序同级 `data/`。
/// 数据根目录。`PLATFORM_DATA` 可覆盖；开发态（exe 在 `target/debug|release` 下）
/// 落到项目根，避免 `cargo clean` / 删 `target/` 把凭证、规则、台账一起删掉；
/// 发行版仍是 exe 同级目录。
pub fn data_root() -> PathBuf {
    static CACHE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    CACHE.get_or_init(resolve_data_root).clone()
}

/// 数据根目录的解析顺序：
/// 1. `PLATFORM_DATA` 环境变量；
/// 2. exe 同级的 `data-path.txt`（里面写一行目录，程序照它找数据，方便把 exe 换到别处仍沿用旧数据）；
/// 3. exe 同级目录（开发态回退项目根，见上）。
fn resolve_data_root() -> PathBuf {
    if let Ok(p) = std::env::var("PLATFORM_DATA") {
        let t = p.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // 指路文件：一行绝对路径，忽略空行和 # 注释
            if let Ok(txt) = std::fs::read_to_string(dir.join("data-path.txt")) {
                if let Some(line) = txt
                    .lines()
                    .map(|l| l.trim())
                    .find(|l| !l.is_empty() && !l.starts_with('#'))
                {
                    return PathBuf::from(line);
                }
            }
            let profile = dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
            let under_target = (profile == "debug" || profile == "release")
                && dir
                    .parent()
                    .and_then(|p| p.file_name())
                    .and_then(|s| s.to_str())
                    == Some("target");
            if under_target {
                if let Some(root) = dir.parent().and_then(|p| p.parent()) {
                    return root.to_path_buf();
                }
            }
            return dir.to_path_buf();
        }
    }
    PathBuf::from(".")
}

pub fn event_dir() -> PathBuf {
    data_root().join(".data")
}

/// 最近见过的事件 event_id：飞书未收到 ack 会原样重推，重推的直接丢掉，避免日志与队列出现重复条目。
fn seen_event(event_id: &str) -> bool {
    use std::collections::{HashSet, VecDeque};
    static SEEN: OnceLock<Mutex<(HashSet<String>, VecDeque<String>)>> = OnceLock::new();
    if event_id.is_empty() {
        return false;
    }
    let m = SEEN.get_or_init(|| Mutex::new((HashSet::new(), VecDeque::new())));
    let Ok(mut g) = m.lock() else { return false };
    if g.0.contains(event_id) {
        return true;
    }
    g.0.insert(event_id.to_string());
    g.1.push_back(event_id.to_string());
    while g.1.len() > 2000 {
        if let Some(old) = g.1.pop_front() {
            g.0.remove(&old);
        }
    }
    false
}

fn append_event(app_id: &str, app_name: &str, cred_id: &str, event: &str, payload: Value) {
    use std::io::Write;
    let dir = event_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let now = chrono::Local::now();
    let file = dir.join(format!("ws-events-{}.jsonl", now.format("%Y-%m-%d")));
    let rec = json!({
        "t": now.timestamp_millis(),
        "time": now.format("%Y-%m-%d %H:%M:%S").to_string(),
        "appId": app_id,
        "appName": app_name,
        "credId": cred_id,
        "event": event,
        "payload": payload,
    });
    // 事件日志按行加密落盘（旧明文行仍可读）
    let line = crate::secure_store::seal_line(&rec.to_string()).unwrap_or_else(|| rec.to_string());
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
    {
        let _ = writeln!(f, "{}", line);
    }
    let _ = crate::credentials::restrict(&file);

    // 飞书灯控：多维表格记录变更，按配置的设备名 / 指令 / 持续时间字段回拉记录并下发。
    if event.contains("bitable_record_changed") {
        crate::modules::light::on_base_record(app_id, &payload);
        crate::modules::light::on_region_record(app_id, &payload);
        #[cfg(feature = "liman_alarm")]
        crate::modules::liman_alarm::on_record(app_id, &payload);
    }
}

// ---------------- 连接管理 ----------------

#[derive(Clone, Default)]
struct Live {
    state: String,
    message: Option<String>,
    attempt: u32,
}

struct Conn {
    app_id: String,
    name: String,
    cred_id: String,
    live: Arc<Mutex<Live>>,
    stop: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
    started_at: i64,
}

fn conns() -> &'static Mutex<HashMap<String, Conn>> {
    static C: OnceLock<Mutex<HashMap<String, Conn>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn set_live(live: &Arc<Mutex<Live>>, state: &str, message: Option<String>) {
    if let Ok(mut l) = live.lock() {
        l.state = state.to_string();
        if message.is_some() {
            l.message = message;
        } else if state == "connected" {
            l.message = None;
        }
    }
}

fn query_param(url: &str, key: &str) -> Option<String> {
    let q = url.split('?').nth(1)?;
    for pair in q.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next().unwrap_or("");
        let v = it.next().unwrap_or("");
        if k == key {
            return Some(v.to_string());
        }
    }
    None
}

fn api_base() -> String {
    std::env::var("FEISHU_OPEN_BASE")
        .unwrap_or_else(|_| "https://open.feishu.cn".to_string())
        .trim_end_matches('/')
        .to_string()
}

struct EndpointCfg {
    url: String,
    ping_secs: u64,
    reconnect_secs: u64,
}

async fn pull_endpoint(
    client: &reqwest::Client,
    app_id: &str,
    secret: &str,
) -> Result<EndpointCfg, String> {
    let url = format!("{}/callback/ws/endpoint", api_base());
    let resp = client
        .post(&url)
        .header("locale", "zh")
        .json(&json!({ "AppID": app_id, "AppSecret": secret }))
        .send()
        .await
        .map_err(|e| format!("请求长连接地址失败：{e}"))?;
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析长连接地址失败：{e}"))?;
    let code = v["code"].as_i64().unwrap_or(-1);
    if code != 0 {
        return Err(format!(
            "获取长连接地址失败：code={code}，{}",
            v["msg"].as_str().unwrap_or("")
        ));
    }
    let url = v["data"]["URL"]
        .as_str()
        .ok_or("响应里没有 URL")?
        .to_string();
    let cfg = &v["data"]["ClientConfig"];
    Ok(EndpointCfg {
        url,
        ping_secs: cfg["PingInterval"].as_u64().unwrap_or(120).max(5),
        reconnect_secs: cfg["ReconnectInterval"].as_u64().unwrap_or(60).max(3),
    })
}

async fn run_conn(
    app_id: String,
    app_name: String,
    cred_id: String,
    secret: String,
    live: Arc<Mutex<Live>>,
    stop: Arc<AtomicBool>,
) {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let mut attempt: u32 = 0;
    loop {
        if stop.load(Ordering::SeqCst) {
            set_live(&live, "closed", None);
            return;
        }
        set_live(
            &live,
            if attempt == 0 {
                "connecting"
            } else {
                "reconnecting"
            },
            None,
        );
        let cfg = match pull_endpoint(&client, &app_id, &secret).await {
            Ok(c) => c,
            Err(e) => {
                attempt += 1;
                if let Ok(mut l) = live.lock() {
                    l.attempt = attempt;
                }
                set_live(&live, "failed", Some(e));
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                tokio::time::sleep(Duration::from_secs(30)).await;
                continue;
            }
        };

        match tokio_tungstenite::connect_async(&cfg.url).await {
            Ok((ws, _resp)) => {
                attempt = 0;
                if let Ok(mut l) = live.lock() {
                    l.attempt = 0;
                }
                set_live(&live, "connected", None);
                // 断线重连成功补刷一次通讯录：断线期间可能漏掉入职事件
                static CONNECTED_ONCE: std::sync::atomic::AtomicBool =
                    std::sync::atomic::AtomicBool::new(false);
                if CONNECTED_ONCE.swap(true, std::sync::atomic::Ordering::Relaxed) {
                    crate::modules::blessing::request_refresh(&app_id);
                }
                if let Err(e) = pump_ws(ws, &app_id, &app_name, &cred_id, &cfg, &live, &stop).await
                {
                    set_live(&live, "reconnecting", Some(e));
                }
            }
            Err(e) => {
                attempt += 1;
                if let Ok(mut l) = live.lock() {
                    l.attempt = attempt;
                }
                set_live(&live, "failed", Some(format!("WebSocket 连接失败：{e}")));
            }
        }

        if stop.load(Ordering::SeqCst) {
            set_live(&live, "closed", None);
            return;
        }
        set_live(&live, "reconnecting", None);
        tokio::time::sleep(Duration::from_secs(cfg.reconnect_secs)).await;
    }
}

async fn pump_ws<S>(
    ws: tokio_tungstenite::WebSocketStream<S>,
    app_id: &str,
    app_name: &str,
    cred_id: &str,
    cfg: &EndpointCfg,
    live: &Arc<Mutex<Live>>,
    stop: &Arc<AtomicBool>,
) -> Result<(), String>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (mut sink, mut stream) = ws.split();
    let service: i64 = query_param(&cfg.url, "service_id")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let mut ping_secs = cfg.ping_secs;
    let mut ticker = tokio::time::interval(Duration::from_secs(ping_secs));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    // 分片缓存：message_id -> (sum, 分片, 收到时间)
    let mut frags: HashMap<String, (usize, Vec<Option<Vec<u8>>>, i64)> = HashMap::new();

    loop {
        tokio::select! {
            _ = ticker.tick() => {
                let f = enc_frame(0, 0, service, 0, &[("type", "ping")], None);
                if sink.send(Message::Binary(f)).await.is_err() {
                    return Err("发送 ping 失败".to_string());
                }
            }
            _ = tokio::time::sleep(Duration::from_secs(1)) => {
                if stop.load(Ordering::SeqCst) {
                    let _ = sink.send(Message::Close(None)).await;
                    return Ok(());
                }
            }
            msg = stream.next() => {
                let msg = match msg {
                    Some(Ok(m)) => m,
                    Some(Err(e)) => return Err(format!("连接中断：{e}")),
                    None => return Err("连接已关闭".to_string()),
                };
                match msg {
                    Message::Binary(buf) => {
                        let f = match dec_frame(&buf) { Some(f) => f, None => continue };
                        if f.method == 0 {
                            if header_of(&f, "type") == Some("pong") {
                                if let Ok(v) = serde_json::from_slice::<Value>(&f.payload) {
                                    if let Some(p) = v["PingInterval"].as_u64() {
                                        let p = p.max(5);
                                        if p != ping_secs {
                                            ping_secs = p;
                                            ticker = tokio::time::interval(Duration::from_secs(p));
                                            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                                        }
                                    }
                                }
                            }
                            continue;
                        }
                        if f.method != 1 || header_of(&f, "type") != Some("event") {
                            continue;
                        }
                        let t0 = std::time::Instant::now();
                        let sum: usize = header_of(&f, "sum").and_then(|s| s.parse().ok()).unwrap_or(1);
                        let seq: usize = header_of(&f, "seq").and_then(|s| s.parse().ok()).unwrap_or(0);
                        let mid = header_of(&f, "message_id").unwrap_or("").to_string();
                        let merged: Option<Vec<u8>> = if sum <= 1 {
                            Some(f.payload.clone())
                        } else {
                            let now = chrono::Utc::now().timestamp_millis();
                            frags.retain(|_, (_, _, t)| now - *t < 10_000);
                            let slot = frags.entry(mid.clone()).or_insert_with(|| (sum, vec![None; sum], now));
                            if seq < slot.1.len() {
                                slot.1[seq] = Some(f.payload.clone());
                            }
                            if slot.1.iter().all(|x| x.is_some()) {
                                let mut all = Vec::new();
                                for part in slot.1.iter().flatten() {
                                    all.extend_from_slice(part);
                                }
                                frags.remove(&mid);
                                Some(all)
                            } else {
                                None
                            }
                        };
                        // 分片没凑齐先不 ack：提前确认会让飞书以为送达，等于把事件丢了
                        let Some(bytes) = merged else { continue };

                        // 先回 ack，再落盘：别让飞书侧等本地写文件（3 秒内必须有回包，否则记推送失败）
                        let biz_ms = t0.elapsed().as_millis();
                        let mut hs: Vec<(String, String)> = f.headers.clone();
                        hs.push(("biz_rt".to_string(), biz_ms.to_string()));
                        let hdr_refs: Vec<(&str, &str)> = hs.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                        let ack = enc_frame(f.seq, f.log, f.service, 1, &hdr_refs, Some(b"{\"code\":0}"));
                        let _ = sink.send(Message::Binary(ack)).await;
                        set_live(live, "connected", None);

                        // 落盘与业务处理挪到独立线程：接收循环只负责尽快 ack，不写文件也不解析业务
                        let (aid, aname, cid) = (app_id.to_string(), app_name.to_string(), cred_id.to_string());
                        tokio::task::spawn_blocking(move || {
                            let raw_payload = String::from_utf8_lossy(&bytes).into_owned();
                            let Ok(v) = serde_json::from_slice::<Value>(&bytes) else { return };
                            let et = v["header"]["event_type"]
                                .as_str()
                                .or_else(|| v["event"]["type"].as_str())
                                .unwrap_or("unknown")
                                .to_string();
                            // 凭证改名后，新推送立即使用最新名称；App ID 仍是真正的关联键。
                            let aname = crate::credentials::saved_brief()
                                .into_iter()
                                .find(|x| x.0 == cid)
                                .map(|x| x.1)
                                .filter(|x| !x.trim().is_empty())
                                .unwrap_or(aname);
                            // 灯控「推送记录」逐次登记实际收到的事件与原始报文，包括飞书重推；业务去重仍在后面执行。
                            crate::modules::light::log_push(&aid, &aname, &cid, &et, &v, &raw_payload);
                            let eid = v["header"]["event_id"].as_str().unwrap_or("").to_string();
                            if seen_event(&eid) {
                                return; // 重推的同一条事件：已处理过，不再重复业务处理
                            }
                            append_event(&aid, &aname, &cid, &et, v.clone());
                            // 入职 / 离职事件：刷新该凭证的通讯录缓存
                            crate::modules::blessing::ingest_event(&aid, &et, &v);
                            // 应用审计：收到「应用创建」事件后后台刷新本地缓存
                            crate::modules::audit_app::ingest_event(&et, &v);
                            // 配置了内容分发的应用，把同一份事件原样 HTTP 推出去
                            crate::push::dispatch(&aid, &et, &v);
                        });
                    }
                    Message::Ping(p) => {
                        let _ = sink.send(Message::Pong(p)).await;
                    }
                    Message::Close(_) => return Err("服务端关闭连接".to_string()),
                    _ => {}
                }
            }
        }
    }
}

fn last_closed() -> &'static Mutex<HashMap<String, i64>> {
    static C: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 凭证改名后立即更新连接状态中的显示名称，不要求用户重连。
pub fn rename_credential(cred_id: &str, name: &str) {
    if let Ok(mut m) = conns().lock() {
        for conn in m.values_mut() {
            if conn.cred_id == cred_id {
                conn.name = name.to_string();
            }
        }
    }
}

pub fn disconnect_app(app_id: &str) {
    if let Ok(mut m) = last_closed().lock() {
        m.insert(app_id.to_string(), chrono::Utc::now().timestamp());
    }
    if let Ok(mut m) = conns().lock() {
        if let Some(c) = m.remove(app_id) {
            c.stop.store(true, Ordering::SeqCst);
            if let Ok(mut l) = c.live.lock() {
                l.state = "closed".to_string();
            }
            c.task.abort();
        }
    }
}

/// 进程退出前停掉所有长连接。
pub fn stop_all() {
    if let Ok(mut m) = conns().lock() {
        for (_, c) in m.drain() {
            c.stop.store(true, Ordering::SeqCst);
            c.task.abort();
        }
    }
}

#[derive(Deserialize)]
pub struct ConnectReq {
    #[serde(rename = "appId")]
    pub app_id: String,
    #[serde(default, rename = "appSecret")]
    pub app_secret: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, rename = "credId")]
    pub cred_id: String,
    /// 目标凭证在飞书侧已有实例在线时，是否强行接管（前端二次确认后才传 true）
    #[serde(default)]
    pub force: bool,
}

#[derive(Deserialize)]
pub struct DisconnectReq {
    #[serde(rename = "appId")]
    pub app_id: String,
}

pub async fn connect(Json(req): Json<ConnectReq>) -> Json<ApiResponse<Value>> {
    let app_id = req.app_id.trim().to_string();
    let secret = req.app_secret.trim().to_string();
    if app_id.is_empty() {
        return ApiResponse::fail("缺少 App ID");
    }
    // 密钥优先用请求里带的；没带就从本机加密存储里按 AppID 取（内存解密，不落明文）
    let secret = if secret.is_empty() {
        // 前端点的是哪条凭证，就只认哪条凭证的密钥：
        // 以前只按 AppID 取第一条匹配，同一个 App 下存了两条凭证就会互相串用密钥。
        let cred_id = req.cred_id.trim();
        let found = if cred_id.is_empty() {
            crate::credentials::secret_for(&app_id)
        } else {
            crate::credentials::secret_for_cred(cred_id, &app_id)
        };
        match found {
            Some(s) => s,
            None => {
                return ApiResponse::fail("这条凭证还没有保存 App Secret，请先在凭证管理里填写密钥")
            }
        }
    } else {
        secret
    };
    // 已连上的应用再次点「连接」时直接返回现状，不打断正在工作的那条长连接。
    if let Ok(m) = conns().lock() {
        if let Some(c) = m.get(&app_id) {
            let st = c.live.lock().map(|l| l.state.clone()).unwrap_or_default();
            if st == "connected" {
                return ApiResponse::ok(json!({ "appId": app_id, "state": st }));
            }
        }
    }
    // 同一凭证同时只允许一条长连接：本机已在连就直接返回；本机没有但飞书侧还有实例在线，
    // 说明别的设备（或别的程序）正占着这条凭证，先让它断开，不抢也不顶。
    if !req.force {
        let just_closed = last_closed()
            .lock()
            .ok()
            .and_then(|m| m.get(&app_id).copied())
            .map(|ts| chrono::Utc::now().timestamp() - ts < 20)
            .unwrap_or(false);
        if !just_closed {
            let client = reqwest::Client::new();
            if let Some(n) = online_instances_with(&client, &app_id, &secret).await {
                if n >= 1 {
                    return ApiResponse::fail(format!(
                        "这个凭证已经有 {n} 个长连接在线（可能在另一台设备或另一个程序上）。先到那边断开，再在这里连接；确需接管可点「强制连接」"
                    ));
                }
            }
        }
    }
    // 每个应用只允许一条长连接：新的连接注册进表时，同 AppID 的旧连接直接被顶掉并中止。
    let live = Arc::new(Mutex::new(Live {
        state: "connecting".to_string(),
        ..Default::default()
    }));
    let stop = Arc::new(AtomicBool::new(false));
    let task = tokio::spawn(run_conn(
        app_id.clone(),
        req.name.clone(),
        req.cred_id.clone(),
        secret,
        live.clone(),
        stop.clone(),
    ));
    if let Ok(mut m) = conns().lock() {
        let replaced = m.insert(
            app_id.clone(),
            Conn {
                app_id: app_id.clone(),
                name: req.name.clone(),
                cred_id: req.cred_id.clone(),
                live,
                stop,
                task,
                started_at: chrono::Utc::now().timestamp(),
            },
        );
        if let Some(old) = replaced {
            old.stop.store(true, Ordering::SeqCst);
            old.task.abort();
        }
    }
    ApiResponse::ok(json!({ "appId": app_id, "state": "connecting" }))
}

/// 飞书侧某个应用当前的长连接在线实例数（`GET /open-apis/event/v1/connection`）。
async fn online_instances(client: &reqwest::Client, app_id: &str) -> Option<i64> {
    let secret = crate::credentials::secret_for(app_id)?;
    online_instances_with(client, app_id, &secret).await
}

/// 调用方已拿到密钥时用这个：连接前检查不依赖本机存储。
async fn online_instances_with(
    client: &reqwest::Client,
    app_id: &str,
    secret: &str,
) -> Option<i64> {
    let base = api_base();
    let tok = crate::token_cache::tenant_token(client, app_id, secret, &base)
        .await
        .ok()?
        .token;
    let resp = client
        .get(format!("{base}/open-apis/event/v1/connection"))
        .header("Authorization", format!("Bearer {tok}"))
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    let v: Value = resp.json().await.ok()?;
    if v["code"].as_i64().unwrap_or(-1) != 0 {
        return None;
    }
    v["data"]["online_instance_cnt"].as_i64()
}

/// 5 秒内复用上次结果：前端每 3 秒轮询一次，接口限流 10 次/秒。
async fn online_of(client: &reqwest::Client, app_id: &str) -> Option<i64> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Option<i64>, i64)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let now = chrono::Utc::now().timestamp();
    if let Ok(c) = cache.lock() {
        if let Some((v, ts)) = c.get(app_id) {
            if now - *ts < 5 {
                return *v;
            }
        }
    }
    let v = online_instances(client, app_id).await;
    if let Ok(mut c) = cache.lock() {
        c.insert(app_id.to_string(), (v, now));
    }
    v
}

pub async fn disconnect(Json(req): Json<DisconnectReq>) -> Json<ApiResponse<Value>> {
    disconnect_app(req.app_id.trim());
    ApiResponse::ok(json!({ "appId": req.app_id, "state": "closed", "count": 0 }))
}

pub async fn status() -> Json<ApiResponse<Value>> {
    let mut rows: Vec<(String, String, String, String, u32, Option<String>, i64)> = Vec::new();
    let mut connected = 0usize;
    if let Ok(mut m) = conns().lock() {
        for c in m.values_mut() {
            if c.task.is_finished() {
                if let Ok(mut l) = c.live.lock() {
                    if l.state != "failed" {
                        l.state = "closed".to_string();
                    }
                }
            }
            let l = c.live.lock().map(|x| x.clone()).unwrap_or_default();
            let state = if l.state.is_empty() {
                "idle".to_string()
            } else {
                l.state.clone()
            };
            if state == "connected" {
                connected += 1;
            }
            rows.push((
                c.app_id.clone(),
                c.name.clone(),
                c.cred_id.clone(),
                state,
                l.attempt,
                l.message.clone(),
                c.started_at,
            ));
        }
    }
    // 本进程没连的凭证也列出来：飞书侧那个数可能是别的客户端连出来的
    for (id, name, app_id) in crate::credentials::saved_brief() {
        if !rows.iter().any(|r| r.0 == app_id) {
            rows.push((app_id, name, id, "idle".to_string(), 0, None, 0));
        }
    }
    let client = reqwest::Client::new();
    let mut futs = Vec::new();
    for r in &rows {
        futs.push(online_of(&client, &r.0));
    }
    let onlines = futures_util::future::join_all(futs).await;
    let items: Vec<Value> = rows
        .iter()
        .zip(onlines)
        .map(|(r, online)| {
            json!({
                "appId": r.0,
                "name": r.1,
                "credId": r.2,
                "state": r.3,
                "count": if r.3 == "connected" { 1 } else { 0 },
                "attempt": r.4,
                "message": r.5,
                "startedAt": r.6,
                "online": online,
            })
        })
        .collect();
    ApiResponse::ok(json!({ "total": connected, "items": items }))
}
