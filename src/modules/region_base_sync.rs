//! 多维表格区域判定：联动判定与结果回写已移除。本模块仅保留云文档事件通知的订阅 / 状态查询，
//! 记录变更事件由 `light::on_region_record` 接收并弹框展示，不回拉记录、不判定、也不回写结果字段。

use axum::{extract::ConnectInfo, http::HeaderMap, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::time::Duration;

use crate::error::ApiResponse;
use crate::modules::light::LightConfig;

const BASE: &str = "https://open.feishu.cn";

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "连接初始化失败".to_string())
}

fn local(peer: SocketAddr, h: &HeaderMap) -> bool {
    if !peer.ip().is_loopback() {
        return false;
    }
    let Some(host) = h.get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Ok(url) = reqwest::Url::parse(&format!("http://{host}")) else {
        return false;
    };
    matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        && h.get("origin")
            .is_none_or(|v| v == url.origin().ascii_serialization().as_str())
        && h.get("sec-fetch-site").is_none_or(|v| v == "same-origin")
}

fn valid_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

async fn user_token(credential: &str, state: &str) -> Result<String, String> {
    let (_, _, app_id) = crate::credentials::saved_brief()
        .into_iter()
        .find(|x| x.0 == credential)
        .ok_or("所选应用凭证不存在或未保存密钥")?;
    let c = client()?;
    crate::http::oauth::scoped_user_token(&c, &app_id, state).await
}

async fn app_token(credential: &str) -> Result<String, String> {
    let (_, _, app_id) = crate::credentials::saved_brief()
        .into_iter()
        .find(|x| x.0 == credential)
        .ok_or("所选应用凭证不存在或未保存密钥")?;
    let secret = crate::credentials::secret_for_cred(credential, &app_id)
        .ok_or("所选应用凭证缺少 App Secret，无法换取应用令牌")?;
    let c = client()?;
    Ok(crate::token_cache::tenant_token(&c, &app_id, &secret, BASE)
        .await?
        .token)
}

async fn resolve_token(credential: &str, state: &str, kind: &str) -> Result<String, String> {
    if kind == "user" {
        user_token(credential, state).await
    } else {
        app_token(credential).await
    }
}

async fn call(req: reqwest::RequestBuilder) -> Result<Value, String> {
    let r = req
        .send()
        .await
        .map_err(|_| "请求中断，订阅状态可能未知；请保留配置后重试".to_string())?;
    let status = r.status();
    let v: Value = r
        .json()
        .await
        .map_err(|_| "飞书接口返回无法解析，结果未知".to_string())?;
    if !status.is_success() || v["code"].as_i64() != Some(0) {
        return Err(format!(
            "飞书接口失败（HTTP {}，code {}）：{}。请确认所选用户对该多维表格有访问权限",
            status.as_u16(),
            v["code"],
            v["msg"].as_str().unwrap_or("未知错误")
        ));
    }
    v.get("data")
        .cloned()
        .ok_or("接口缺少 data，未按空结果处理".to_string())
}

/// 订阅目标多维表格的云文档事件通知（文档级，幂等）。
#[derive(Deserialize)]
pub struct RegionTarget {
    credential: String,
    #[serde(default)]
    credential_type: String,
    state: String,
    app_token: String,
}

async fn query_subscribe(q: &RegionTarget) -> Result<Value, String> {
    let is_user = q.credential_type == "user";
    for (name, val) in [
        ("凭证", q.credential.as_str()),
        ("多维表格", q.app_token.as_str()),
    ] {
        if val.trim().is_empty() {
            return Err(format!("缺少{name}，请先选择目标多维表格"));
        }
    }
    if is_user && q.state.trim().is_empty() {
        return Err("缺少用户授权，请先完成用户授权".into());
    }
    if !valid_token(&q.app_token) {
        return Err("多维表格标识无效".into());
    }
    let c = client()?;
    let t = resolve_token(&q.credential, &q.state, &q.credential_type).await?;
    let url = format!(
        "{BASE}/open-apis/drive/v1/files/{}/get_subscribe?file_type=bitable",
        q.app_token
    );
    let d = call(c.get(&url).bearer_auth(&t)).await?;
    let subscribed = d["is_subscribe"].as_bool().unwrap_or(false);
    Ok(json!({ "is_subscribe": subscribed }))
}

/// 前端打开弹窗时查询当前多维表格的事件订阅状态。
pub async fn subscribe_status(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<RegionTarget>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用区域判定");
    }
    match query_subscribe(&q).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 保存时先查询真实订阅状态；未订阅才调用订阅接口，查询失败不盲目重试。
/// Wiki 链接复用灯控文档订阅的节点解析逻辑，先换取真实多维表格 obj_token。
pub async fn ensure_subscribed(cfg: &LightConfig) -> Result<Value, String> {
    let r = &cfg.region_sync;
    let mut bridge = cfg.clone();
    bridge.base_sync.credential = r.credential.clone();
    bridge.base_sync.app_id = r.app_id.clone();
    bridge.base_sync.credential_type = r.credential_type.clone();
    bridge.base_sync.state = r.state.clone();
    bridge.base_sync.app_token = r.app_token.clone();
    bridge.base_sync.wiki_token = r.wiki_token.clone();
    crate::modules::light_base_sync::ensure_subscribed(&bridge).await
}
