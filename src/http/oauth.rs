//! 用户身份授权（OAuth）：发起授权 → 接收回调 → 换取 user_access_token。
//! 授权结果（含 refresh_token）加密保存到 `data/user_auth.json`，重启后自动恢复；
//! 后台每 5 分钟检查一次，剩余有效期不足 15 分钟就用 refresh_token 无感续期。

use axum::extract::{Query, State};
use axum::response::Html;
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use crate::error::ApiResponse;
use crate::state::AppState;

#[derive(Clone)]
struct Pending {
    app_id: String,
    app_secret: String,
    created: i64,
}

#[derive(Clone)]
struct Session {
    state: String,
    app_id: String,
    token: String,
    name: String,
    open_id: String,
    expires_at: i64,
    /// 续期用（应用开通 offline_access 才有），空表示不能自动续期
    refresh_token: String,
    /// refresh_token 自身的过期时间（0 表示未知）
    refresh_expires_at: i64,
}

/// 一次 token 交换的结果（授权码换 token / refresh_token 换 token 共用）。
struct Tokens {
    access: String,
    refresh: String,
    expires_in: i64,
    refresh_expires_in: i64,
}

fn pending() -> &'static Mutex<HashMap<String, Pending>> {
    static P: OnceLock<Mutex<HashMap<String, Pending>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sessions() -> &'static Mutex<HashMap<String, Session>> {
    static S: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 授权会话持久化文件（AES-256-GCM，0600）。
fn store_file() -> std::path::PathBuf {
    crate::ws_relay::event_dir().join("user_auth.json")
}

/// 把内存里的授权会话整份落盘：重启、换页面都还能拿到用户身份。
fn save_store() {
    let list: Vec<Value> = sessions()
        .lock()
        .map(|m| {
            m.values()
                .map(|s| {
                    json!({
                        "state": s.state,
                        "app_id": s.app_id,
                        "name": s.name,
                        "open_id": s.open_id,
                        "access_token": s.token,
                        "refresh_token": s.refresh_token,
                        "expires_at": s.expires_at,
                        "refresh_expires_at": s.refresh_expires_at,
                        "saved_at": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    if std::fs::create_dir_all(crate::ws_relay::event_dir()).is_err() {
        return;
    }
    crate::secure_store::write_json(&store_file(), &json!({ "sessions": list }));
}

/// 启动时把磁盘上的授权会话装回内存（过期与否交给后台续期判断）。
pub fn restore_from_disk() {
    let Some(v) = crate::secure_store::read_json(&store_file()) else {
        return;
    };
    let arr = v.get("sessions").and_then(|a| a.as_array()).cloned().unwrap_or_default();
    if let Ok(mut map) = sessions().lock() {
        for item in arr {
            let app_id = item.get("app_id").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let token = item.get("access_token").and_then(|x| x.as_str()).unwrap_or("").to_string();
            if app_id.is_empty() || token.is_empty() {
                continue;
            }
            let state = item.get("state").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let key = if state.is_empty() { format!("disk-{app_id}") } else { state.clone() };
            map.insert(
                key,
                Session {
                    state,
                    app_id,
                    token,
                    name: item.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    open_id: item.get("open_id").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    expires_at: item.get("expires_at").and_then(|x| x.as_i64()).unwrap_or(0),
                    refresh_token: item.get("refresh_token").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    refresh_expires_at: item.get("refresh_expires_at").and_then(|x| x.as_i64()).unwrap_or(0),
                },
            );
        }
    }
}

fn open_base() -> String {
    std::env::var("FEISHU_OPEN_BASE")
        .unwrap_or_else(|_| "https://open.feishu.cn".to_string())
        .trim_end_matches('/')
        .to_string()
}

fn accounts_base() -> String {
    std::env::var("FEISHU_ACCOUNTS_BASE")
        .unwrap_or_else(|_| "https://accounts.feishu.cn".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// 默认回跳到平台首页：飞书把 code 带回 `http://127.0.0.1:8899/?code=&state=`，
/// 由前端把 code 交给 /api/auth/oauth/exchange 换 token。
fn redirect_uri() -> String {
    std::env::var("PLATFORM_REDIRECT_URI")
        .unwrap_or_else(|_| "http://127.0.0.1:8899".to_string())
}

/// state：时间纳秒 + 自增序号，仅作一次性标识，不承载业务数据。
fn new_state() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("st{t:x}{n:x}")
}

fn enc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// 发起授权：返回授权页 URL 与 state，前端打开该 URL 等用户完成授权。
pub async fn start(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    let app_id = body
        .get("app_id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    let app_secret = body
        .get("app_secret")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    let app_secret = if app_secret.is_empty() {
        crate::credentials::secret_for(&app_id).unwrap_or_default()
    } else {
        app_secret
    };
    if app_id.is_empty() || app_secret.is_empty() {
        return ApiResponse::fail("发起授权需要 App ID 与 App Secret，请先在凭证管理里填好密钥");
    }

    let now = chrono::Utc::now().timestamp();
    if let Ok(mut map) = pending().lock() {
        // 清理 30 分钟前的旧授权请求，避免堆积
        map.retain(|_, p| now - p.created < 1800);
    }
    let state = new_state();
    if let Ok(mut map) = pending().lock() {
        map.insert(
            state.clone(),
            Pending {
                app_id: app_id.clone(),
                app_secret,
                created: now,
            },
        );
    }

    let url = format!(
        "{}/open-apis/authen/v1/authorize?client_id={}&redirect_uri={}&state={}&scope=offline_access",
        accounts_base(),
        enc(&app_id),
        enc(&redirect_uri()),
        state
    );
    ApiResponse::ok(json!({
        "state": state,
        "url": url,
        "redirect_uri": redirect_uri(),
        "expires_in": 1800,
    }))
}

/// 应用身份取 TAT：用凭证换 tenant_access_token，进程内缓存到过期前 2 分钟。
pub async fn tenant_token(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let app_id = body
        .get("app_id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    let app_secret = body
        .get("app_secret")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    let app_secret = if app_secret.is_empty() {
        crate::credentials::secret_for(&app_id).unwrap_or_default()
    } else {
        app_secret
    };
    // 直接录 token 的 TAT/UAT 凭证：原样返回，不再换、不刷新
    let cred_id = body.get("cred_id").and_then(|v| v.as_str()).unwrap_or_default();
    match crate::credentials::direct_token(cred_id, &app_id) {
        Ok(Some((tok, exp))) => {
            let left = if exp > 0 {
                ((exp - chrono::Utc::now().timestamp_millis()) / 1000).max(0)
            } else {
                0
            };
            return ApiResponse::ok(json!({
                "app_id": app_id,
                "tenant_access_token": tok,
                "expire": left,
                "direct": true,
            }));
        }
        Ok(None) => {}
        Err(msg) => return ApiResponse::fail(msg),
    }
    if app_id.is_empty() || app_secret.is_empty() {
        return ApiResponse::fail("这条凭证还没有保存 App Secret，请先在凭证管理里填写密钥");
    }

    let now = chrono::Utc::now().timestamp();
    if let Some(t) = crate::token_cache::peek(&app_id) {
        return ApiResponse::ok(json!({
            "app_id": app_id,
            "tenant_access_token": t.token,
            "expire": t.exp - now,
            "cached": true,
        }));
    }

    let cached = match crate::token_cache::tenant_token(&state.http, &app_id, &app_secret, &open_base()).await {
        Ok(t) => t,
        Err(e) => return ApiResponse::fail(e),
    };
    ApiResponse::ok(json!({
        "app_id": app_id,
        "tenant_access_token": cached.token,
        "expire": cached.exp - now,
        "cached": false,
    }))
}

/// 授权回调：用 code 换 user_access_token，把会话存进内存，回一个可关闭的页面。
pub async fn callback(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Html<String> {
    let st = q.get("state").cloned().unwrap_or_default();
    let code = q.get("code").cloned().unwrap_or_default();
    if let Some(err) = q.get("error").filter(|e| !e.is_empty()) {
        return page(false, &format!("授权未完成：{err}"));
    }
    if code.is_empty() {
        return page(false, "回调缺少 code 参数，请回到平台重新发起授权");
    }
    let p = match pending().lock().ok().and_then(|mut m| m.remove(&st)) {
        Some(p) => p,
        None => return page(false, "授权请求已过期或 state 不匹配，请回到平台重新发起"),
    };

    match exchange_code(&state.http, &p, &code).await {
        Ok((t, name, open_id)) => {
            let now = chrono::Utc::now().timestamp();
            if let Ok(mut map) = sessions().lock() {
                map.insert(
                    st.clone(),
                    Session {
                        state: st.clone(),
                        app_id: p.app_id.clone(),
                        token: t.access,
                        name: name.clone(),
                        open_id,
                        expires_at: now + t.expires_in,
                        refresh_token: t.refresh,
                        refresh_expires_at: if t.refresh_expires_in > 0 { now + t.refresh_expires_in } else { 0 },
                    },
                );
            }
            save_store();
            page(true, &format!("授权成功：{name}"))
        }
        Err(e) => page(false, &e),
    }
}

/// 前端回调处理：首页收到 ?code=&state= 后把 code 交给这里换 token。
pub async fn exchange(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let st = body
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    let code = body
        .get("code")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if st.is_empty() || code.is_empty() {
        return ApiResponse::fail("缺少 code 或 state，授权回调不完整");
    }
    let p = match pending().lock().ok().and_then(|mut m| m.remove(&st)) {
        Some(p) => p,
        None => return ApiResponse::fail("授权请求已过期或 state 不匹配，请回到凭证管理重新发起"),
    };
    match exchange_code(&state.http, &p, &code).await {
        Ok((t, name, open_id)) => {
            let now = chrono::Utc::now().timestamp();
            let auto = !t.refresh.is_empty();
            if let Ok(mut map) = sessions().lock() {
                map.insert(
                    st.clone(),
                    Session {
                        state: st.clone(),
                        app_id: p.app_id.clone(),
                        token: t.access.clone(),
                        name: name.clone(),
                        open_id: open_id.clone(),
                        expires_at: now + t.expires_in,
                        refresh_token: t.refresh.clone(),
                        refresh_expires_at: if t.refresh_expires_in > 0 { now + t.refresh_expires_in } else { 0 },
                    },
                );
            }
            save_store();
            ApiResponse::ok(json!({
                "name": name,
                "open_id": open_id,
                "user_access_token": t.access,
                "expires_in": t.expires_in,
                "auto_refresh": auto,
            }))
        }
        Err(e) => ApiResponse::fail(e),
    }
}

/// 取该凭证的最新会话；剩余有效期不足 5 分钟时先用 refresh_token 续期（无感）。
async fn ensure_session(client: &reqwest::Client, app_id: &str) -> Option<Session> {
    let now = chrono::Utc::now().timestamp();
    let (key, s) = sessions().lock().ok().and_then(|map| {
        map.iter()
            .filter(|(_, s)| s.app_id == app_id)
            .max_by_key(|(_, s)| s.expires_at)
            .map(|(k, s)| (k.clone(), s.clone()))
    })?;
    let can_refresh = !s.refresh_token.is_empty() && s.refresh_expires_at > now;
    if !can_refresh || s.expires_at - now > 300 {
        return if s.expires_at > now || can_refresh { Some(s) } else { None };
    }
    match refresh_token_of(client, &s.app_id, &s.refresh_token).await {
        Ok(t) => {
            let exp = chrono::Utc::now().timestamp() + t.expires_in;
            let mut out = s.clone();
            out.token = t.access;
            out.expires_at = exp;
            if !t.refresh.is_empty() {
                out.refresh_token = t.refresh;
            }
            if t.refresh_expires_in > 0 {
                out.refresh_expires_at = now + t.refresh_expires_in;
            }
            if let Ok(mut map) = sessions().lock() {
                map.insert(key, out.clone());
            }
            save_store();
            Some(out)
        }
        Err(e) => {
            eprintln!("[用户授权] 续期失败（{app_id}）：{e}");
            if s.expires_at > now { Some(s) } else { None }
        }
    }
}

/// 按凭证取回已授权会话：页面刷新、服务重启后都能找回 uat（必要时自动续期）。
pub async fn session(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let app_id = q.get("app_id").cloned().unwrap_or_default();
    if app_id.trim().is_empty() {
        return ApiResponse::fail("缺少 app_id");
    }
    let now = chrono::Utc::now().timestamp();
    match ensure_session(&state.http, &app_id).await {
        Some(s) => ApiResponse::ok(json!({
            "status": "ok",
            "state": s.state,
            "app_id": s.app_id,
            "name": s.name,
            "open_id": s.open_id,
            "user_access_token": s.token,
            "expires_in": (s.expires_at - now).max(0),
            "auto_refresh": !s.refresh_token.is_empty() && s.refresh_expires_at > now,
        })),
        None => ApiResponse::ok(json!({ "status": "none" })),
    }
}

/// 当前进程内所有有效授权（凭证管理页刷新后据此恢复「用户身份」列）。
pub async fn sessions_list() -> Json<ApiResponse<Value>> {
    let now = chrono::Utc::now().timestamp();
    let list: Vec<Value> = sessions()
        .lock()
        .map(|map| {
            map.values()
                .filter(|s| s.expires_at > now || (!s.refresh_token.is_empty() && s.refresh_expires_at > now))
                .map(|s| {
                    json!({
                        "state": s.state,
                        "app_id": s.app_id,
                        "name": s.name,
                        "open_id": s.open_id,
                        "expires_in": (s.expires_at - now).max(0),
                        "auto_refresh": !s.refresh_token.is_empty() && s.refresh_expires_at > now,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    ApiResponse::ok(json!({ "sessions": list }))
}

/// 前端轮询授权结果：pending / ok / none。
pub async fn result(Query(q): Query<HashMap<String, String>>) -> Json<ApiResponse<Value>> {
    let st = q.get("state").cloned().unwrap_or_default();
    if st.is_empty() {
        return ApiResponse::fail("缺少 state");
    }
    if let Some(s) = sessions().lock().ok().and_then(|m| m.get(&st).cloned()) {
        let now = chrono::Utc::now().timestamp();
        let left = (s.expires_at - now).max(0);
        return ApiResponse::ok(json!({
            "status": "ok",
            "name": s.name,
            "open_id": s.open_id,
            "user_access_token": s.token,
            "expires_in": left,
            "auto_refresh": !s.refresh_token.is_empty() && s.refresh_expires_at > now,
        }));
    }
    if pending().lock().map(|m| m.contains_key(&st)).unwrap_or(false) {
        return ApiResponse::ok(json!({ "status": "pending" }));
    }
    ApiResponse::ok(json!({ "status": "none" }))
}

/// 退出授权：清掉内存里的该会话。
pub async fn revoke(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    let st = body
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let app_id = body
        .get("app_id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let mut removed = 0usize;
    if let Ok(mut map) = sessions().lock() {
        if !st.is_empty() {
            if map.remove(&st).is_some() {
                removed += 1;
            }
        }
        if !app_id.is_empty() {
            let before = map.len();
            map.retain(|_, s| s.app_id != app_id);
            removed += before - map.len();
        }
    }
    if removed > 0 {
        save_store();
    }
    ApiResponse::ok(json!({ "revoked": true, "removed": removed }))
}

/// 把当前内存里的授权会话立刻落盘（平滑重启 / 首次升级时用）。
pub async fn persist() -> Json<ApiResponse<Value>> {
    save_store();
    let n = sessions().lock().map(|m| m.len()).unwrap_or(0);
    ApiResponse::ok(json!({ "saved": true, "sessions": n, "file": store_file().to_string_lossy() }))
}

/// code → user_access_token，再取用户信息（姓名 / open_id）。
async fn exchange_code(
    client: &reqwest::Client,
    p: &Pending,
    code: &str,
) -> Result<(Tokens, String, String), String> {
    let url = format!("{}/open-apis/authen/v2/oauth/token", open_base());
    let payload = json!({
        "grant_type": "authorization_code",
        "client_id": p.app_id,
        "client_secret": p.app_secret,
        "code": code,
        "redirect_uri": redirect_uri(),
    });
    let Some((_status, text)) = crate::api_log::send(
        "用户授权",
        client.post(url).json(&payload),
        Some(payload.clone()),
    ).await else {
        return Err("换取 token 失败：网络异常".to_string());
    };
    let t = parse_tokens(&text, "")?;

    let info_url = format!("{}/open-apis/authen/v1/user_info", open_base());
    let Some((_status, text)) =
        crate::api_log::send("用户授权", client.get(info_url).bearer_auth(&t.access), None).await
    else {
        return Err("读取用户信息失败：网络异常".to_string());
    };
    let info: Value = serde_json::from_str(&text)
        .map_err(|e| format!("解析用户信息失败：{e}"))?;
    let name = info
        .get("data")
        .and_then(|d| d.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("已授权用户")
        .to_string();
    let open_id = info
        .get("data")
        .and_then(|d| d.get("open_id"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    Ok((t, name, open_id))
}

/// 解析 token 响应：飞书 v2 端点有的字段裸放在顶层，有的包在 `data` 里，两种都兼容。
fn parse_tokens(text: &str, fallback_refresh: &str) -> Result<Tokens, String> {
    let body: Value = serde_json::from_str(text)
        .map_err(|e| format!("解析 token 响应失败：{e}"))?;
    let data = body.get("data").cloned().unwrap_or(Value::Null);
    let pick = |k: &str| -> String {
        body.get(k)
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| data.get(k).and_then(|v| v.as_str()).map(|s| s.to_string()))
            .unwrap_or_default()
    };
    let num = |k: &str| -> i64 {
        body.get(k)
            .and_then(|v| v.as_i64())
            .or_else(|| data.get(k).and_then(|v| v.as_i64()))
            .unwrap_or(0)
    };
    let access = pick("access_token");
    if access.is_empty() {
        let msg = body
            .get("error_description")
            .and_then(|v| v.as_str())
            .or_else(|| body.get("msg").and_then(|v| v.as_str()))
            .unwrap_or("未返回 access_token");
        let code_field = body.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
        return Err(format!("换取 user_access_token 失败（code {code_field}）：{msg}"));
    }
    let got = pick("refresh_token");
    let refresh = if got.is_empty() { fallback_refresh.to_string() } else { got };
    Ok(Tokens {
        access,
        refresh,
        expires_in: if num("expires_in") > 0 { num("expires_in") } else { 7200 },
        refresh_expires_in: num("refresh_token_expires_in"),
    })
}

/// 用 refresh_token 换新的 user_access_token（应用需开通 offline_access）。
async fn refresh_token_of(
    client: &reqwest::Client,
    app_id: &str,
    refresh_token: &str,
) -> Result<Tokens, String> {
    let secret = crate::credentials::secret_for(app_id)
        .ok_or_else(|| "凭证缺少 App Secret，无法自动续期".to_string())?;
    let url = format!("{}/open-apis/authen/v2/oauth/token", open_base());
    let payload = json!({
        "grant_type": "refresh_token",
        "client_id": app_id,
        "client_secret": secret,
        "refresh_token": refresh_token,
    });
    let Some((_status, text)) = crate::api_log::send(
        "用户授权",
        client.post(url).json(&payload),
        Some(payload.clone()),
    ).await else {
        return Err("刷新 token 失败：网络异常".to_string());
    };
    parse_tokens(&text, refresh_token)
}

/// 后台无感续期：剩余有效期不足 15 分钟、且 refresh_token 还有效的会话，换新的并落盘。
pub async fn auto_refresh() {
    let now = chrono::Utc::now().timestamp();
    let targets: Vec<(String, String, String, i64)> = sessions()
        .lock()
        .map(|m| {
            m.iter()
                .filter(|(_, s)| {
                    !s.refresh_token.is_empty()
                        && s.refresh_expires_at > now
                        && s.expires_at - now < 900
                })
                .map(|(k, s)| (k.clone(), s.app_id.clone(), s.refresh_token.clone(), s.expires_at))
                .collect()
        })
        .unwrap_or_default();
    if targets.is_empty() {
        return;
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    for (key, app_id, rt, _old_exp) in targets {
        match refresh_token_of(&client, &app_id, &rt).await {
            Ok(t) => {
                let exp = chrono::Utc::now().timestamp() + t.expires_in;
                if let Ok(mut map) = sessions().lock() {
                    if let Some(s) = map.get_mut(&key) {
                        s.token = t.access;
                        s.expires_at = exp;
                        if !t.refresh.is_empty() {
                            s.refresh_token = t.refresh;
                        }
                        if t.refresh_expires_in > 0 {
                            s.refresh_expires_at = now + t.refresh_expires_in;
                        }
                    }
                }
                save_store();
                println!("[用户授权] 已自动续期 user_access_token（{app_id}）");
            }
            Err(e) => eprintln!("[用户授权] 自动续期失败（{app_id}）：{e}"),
        }
    }
}

/// 回调结果页：不展示任何 token，只给一句结果和关闭提示。
fn page(ok: bool, msg: &str) -> Html<String> {
    let (icon, title, color) = if ok {
        ("✅", "授权成功", "#2ba471")
    } else {
        ("⚠️", "授权失败", "#d54941")
    };
    let html = format!(
        r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" />
<title>{title}</title><style>
body{{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
background:#f5f6f7;font-family:-apple-system,"PingFang SC",sans-serif}}
.card{{background:#fff;border-radius:14px;padding:36px 44px;box-shadow:0 8px 30px rgba(0,0,0,.08);text-align:center}}
.icon{{font-size:34px}} .t{{margin:10px 0 6px;font-size:18px;font-weight:600;color:{color}}}
.m{{color:#646a73;font-size:13px;max-width:420px;line-height:1.6}}
.f{{margin-top:18px;font-size:12px;color:#8f959e}}</style></head>
<body><div class="card"><div class="icon">{icon}</div><div class="t">{title}</div>
<div class="m">{msg}</div><div class="f">本窗口会自动关闭，也可以直接关闭后回到平台继续操作</div></div>
<script>setTimeout(function(){{try{{window.close();}}catch(e){{}}}}, 1800);</script>
</body></html>"#
    );
    Html(html)
}
