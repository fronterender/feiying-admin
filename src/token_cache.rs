//! tenant_access_token 的统一缓存。
//!
//! 三条规则：
//! 1. 内存命中且离过期还有 5 分钟以上，直接用；
//! 2. 内存没有就读本地 `data/token_cache.json`（重启后仍然复用，飞书的 token 有效期是 2 小时）；
//! 3. 离过期不足 5 分钟（或已过期）就换一张新的，并同时写内存和本地。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

/// 提前多少秒刷新，避免"刚好卡在过期那一刻"。
const REFRESH_AHEAD: i64 = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedToken {
    pub token: String,
    /// 过期时刻（unix 秒）
    pub exp: i64,
}

fn cache_path() -> PathBuf {
    crate::ws_relay::event_dir().join("token_cache.json")
}

fn mem() -> &'static Mutex<HashMap<String, CachedToken>> {
    static M: OnceLock<Mutex<HashMap<String, CachedToken>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(load_disk()))
}

fn load_disk() -> HashMap<String, CachedToken> {
    crate::secure_store::read_json(&cache_path())
        .and_then(|v| serde_json::from_value::<HashMap<String, CachedToken>>(v).ok())
        .unwrap_or_default()
}

fn save_disk(map: &HashMap<String, CachedToken>) {
    let path = cache_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let v = serde_json::to_value(map).unwrap_or(serde_json::json!({}));
    let _ = crate::secure_store::write_json(&path, &v);
}

/// 现在还有效（余量充足）的 token，用于"不换新也能用"的场景，比如页面展示剩余时间。
pub fn peek(app_id: &str) -> Option<CachedToken> {
    let app_id = app_id.trim();
    let now = chrono::Utc::now().timestamp();
    if let Ok(m) = mem().lock() {
        if let Some(t) = m.get(app_id) {
            if t.exp - REFRESH_AHEAD > now {
                return Some(t.clone());
            }
        }
    }
    None
}

/// 拿一张可用的 tenant_access_token：缓存够用就复用，快到期或已到期就换新的并缓存。
pub async fn tenant_token(
    http: &reqwest::Client,
    app_id: &str,
    secret: &str,
    base: &str,
) -> Result<CachedToken, String> {
    let app_id = app_id.trim().to_string();
    if app_id.is_empty() {
        return Err("缺少 app_id".to_string());
    }
    if let Some(t) = peek(&app_id) {
        return Ok(t);
    }

    let url = format!(
        "{}/open-apis/auth/v3/tenant_access_token/internal",
        base.trim_end_matches('/')
    );
    let payload = serde_json::json!({ "app_id": app_id, "app_secret": secret });
    let Some((_status, text)) =
        crate::api_log::send("凭证", http.post(url).json(&payload), Some(payload.clone())).await
    else {
        return Err("换取 tenant_access_token 失败：网络异常".to_string());
    };
    let body: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析 token 响应失败：{e}"))?;
    let code = body.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
    let token = body
        .get("tenant_access_token")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    if code != 0 || token.is_empty() {
        let msg = body
            .get("msg")
            .and_then(|v| v.as_str())
            .unwrap_or("未返回 token");
        return Err(format!(
            "换取 tenant_access_token 失败（code {code}）：{msg}"
        ));
    }
    let expire = body.get("expire").and_then(|v| v.as_i64()).unwrap_or(7200);
    let cached = CachedToken {
        token,
        exp: chrono::Utc::now().timestamp() + expire,
    };
    if let Ok(mut m) = mem().lock() {
        m.insert(app_id, cached.clone());
        save_disk(&m);
    }
    Ok(cached)
}

/// 密钥变了或凭证被删，把缓存清掉，避免继续用旧 token。
pub fn invalidate(app_id: &str) {
    let app_id = app_id.trim();
    if let Ok(mut m) = mem().lock() {
        if m.remove(app_id).is_some() {
            save_disk(&m);
        }
    }
}
