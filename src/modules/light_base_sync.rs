//! 飞书灯控的多维表格绑定与事件下发：只通过选定的触发文本列开始处理，
//! 从同一行读取固定的「设备名」「指令」「持续时间」，不往业务数据列写入选项或记录。

use axum::{extract::ConnectInfo, http::HeaderMap, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::net::SocketAddr;
use std::sync::OnceLock;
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

/// 凭证名称只是可修改的展示文本，绝不参与身份匹配。
/// 新请求直接使用 App ID；旧配置没有 App ID 时才按凭证内部 ID 兼容解析。
fn resolve_app_id(credential: &str, requested_app_id: &str) -> Result<String, String> {
    let requested = requested_app_id.trim();
    let saved = crate::credentials::saved_brief();
    if !requested.is_empty() {
        return saved
            .into_iter()
            .find(|x| x.2 == requested)
            .map(|x| x.2)
            .ok_or_else(|| format!("App ID {} 对应的凭证不存在", requested));
    }
    saved
        .into_iter()
        .find(|x| x.0 == credential)
        .map(|x| x.2)
        .ok_or_else(|| "所选应用凭证不存在或未保存密钥".to_string())
}

async fn user_token(app_id: &str, state: &str) -> Result<String, String> {
    let c = client()?;
    crate::http::oauth::scoped_user_token(&c, app_id, state).await
}

async fn app_token(app_id: &str) -> Result<String, String> {
    let secret = crate::credentials::secret_for(app_id)
        .ok_or("该 App ID 对应的凭证缺少 App Secret，无法换取应用令牌")?;
    let c = client()?;
    Ok(crate::token_cache::tenant_token(&c, app_id, &secret, BASE)
        .await?
        .token)
}

/// 按所选身份取令牌：`user` 走用户 OAuth，其余（默认）走应用 tenant token。
async fn resolve_token(
    credential: &str,
    app_id: &str,
    state: &str,
    kind: &str,
) -> Result<String, String> {
    let app_id = resolve_app_id(credential, app_id)?;
    if kind == "user" {
        user_token(&app_id, state).await
    } else {
        app_token(&app_id).await
    }
}

async fn call(req: reqwest::RequestBuilder) -> Result<Value, String> {
    let r = req.send().await.map_err(|_| {
        "请求中断，同步结果可能未知；请保留配置并核对目标字段，勿重复写入".to_string()
    })?;
    let status = r.status();
    let v: Value = r
        .json()
        .await
        .map_err(|_| "飞书接口返回无法解析，结果未知，请勿重复对齐".to_string())?;
    if !status.is_success() || v["code"].as_i64() != Some(0) {
        return Err(format!(
            "飞书接口失败（HTTP {}，code {}）：{}。请确认所选用户对该多维表格有编辑权限，且已开通 Base 读写权限",
            status.as_u16(),
            v["code"],
            v["msg"].as_str().unwrap_or("未知错误")
        ));
    }
    v.get("data")
        .cloned()
        .ok_or("接口缺少 data，未按空结果处理".to_string())
}

/// 前端选表后拉取字段清单（仅返回单选 / 多选字段）。
#[derive(Deserialize)]
pub struct FieldTarget {
    #[serde(default)]
    credential: String,
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    credential_type: String,
    state: String,
    app_token: String,
    table_id: String,
}

pub async fn list_fields(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<FieldTarget>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用多维表格同步");
    }
    match list_fields_inner(&q).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 飞书 Base 字段类型：文本。
pub const FIELD_TYPE_TEXT: i64 = 1;
/// 飞书 Base 字段类型：数字。
pub const FIELD_TYPE_NUMBER: i64 = 2;
/// 飞书 Base 字段类型：单选。
pub const FIELD_TYPE_SINGLE_SELECT: i64 = 3;

fn is_trigger_text_field(f: &Value) -> bool {
    f["type"].as_i64() == Some(FIELD_TYPE_TEXT)
        && f["ui_type"].as_str().is_none_or(|kind| matches!(kind, "" | "Text"))
}

fn field_type_name(t: i64) -> String {
    match t {
        FIELD_TYPE_TEXT => "文本".to_string(),
        FIELD_TYPE_NUMBER => "数字".to_string(),
        FIELD_TYPE_SINGLE_SELECT => "单选".to_string(),
        other => format!("类型 {}", other),
    }
}

/// 定位目标字段：先按 field_id 精确匹配；旧 id 失效时回退按 field_name 匹配，避免重复补建同名列。
fn find_field<'a>(
    fields: &'a [Value],
    id: &str,
    name: &str,
    expected: Option<i64>,
) -> Option<&'a Value> {
    let id = id.trim();
    let name = name.trim();
    if !id.is_empty() {
        if let Some(f) = fields.iter().find(|f| f["field_id"].as_str() == Some(id)) {
            return Some(f);
        }
    }
    if !name.is_empty() {
        let same: Vec<&Value> = fields
            .iter()
            .filter(|f| f["field_name"].as_str().unwrap_or("").trim() == name)
            .collect();
        // 存在多个同名列（历史重复补建）时，优先绑定类型与期望一致的那列，避免回绑到残留旧列。
        if let Some(exp) = expected {
            if let Some(&f) = same.iter().find(|f| f["type"].as_i64() == Some(exp)) {
                return Some(f);
            }
        }
        return same.into_iter().next();
    }
    None
}

/// 按期望类型在目标数据表新建一列：单选带空选项，数字 / 文本不带选项属性。
/// 返回新建字段（含 field_id / field_name / type）；结果不明确时报错。
async fn create_field(
    c: &reqwest::Client,
    t: &str,
    app_token: &str,
    table_id: &str,
    name: &str,
    expected: i64,
) -> Result<Value, String> {
    let fields_url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/fields",
        app_token, table_id
    );
    let body = match expected {
        FIELD_TYPE_SINGLE_SELECT => json!({
            "field_name": name,
            "type": expected,
            "property": { "options": [] }
        }),
        FIELD_TYPE_NUMBER => json!({ "field_name": name, "type": expected }),
        _ => json!({ "field_name": name, "type": FIELD_TYPE_TEXT }),
    };
    let d = call(c.post(&fields_url).bearer_auth(t).json(&body)).await?;
    let created = d["field"].clone();
    if created["field_id"].as_str().is_none() || created["field_name"].as_str().is_none() {
        return Err(format!(
            "新建字段「{}」结果不明确，请核对目标表后重试",
            name
        ));
    }
    Ok(created)
}

/// 字段核对请求：一批待核对的映射列。
#[derive(Deserialize)]
pub struct FieldCheckTarget {
    #[serde(default)]
    credential: String,
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    credential_type: String,
    state: String,
    app_token: String,
    table_id: String,
    #[serde(default)]
    fields: Vec<FieldCheckItem>,
}

#[derive(Deserialize)]
struct FieldCheckItem {
    #[serde(default)]
    key: String,
    #[serde(default)]
    field_id: String,
    #[serde(default)]
    field_name: String,
    expected_type: i64,
}

/// 字段核对：已存在且类型匹配记 ok；类型不符记 mismatch（阻断）；不存在按期望类型自动新建记 created。
/// 新建失败 / 同名列冲突记 missing，交前端阻断保存。
async fn check_fields_inner(q: &FieldCheckTarget) -> Result<Value, String> {
    let is_user = q.credential_type == "user";
    for (name, val) in [
        ("凭证", q.credential.as_str()),
        ("多维表格", q.app_token.as_str()),
        ("数据表", q.table_id.as_str()),
    ] {
        if val.trim().is_empty() {
            return Err(format!("缺少{name}，请先选择目标多维表格和数据表"));
        }
    }
    if is_user && q.state.trim().is_empty() {
        return Err("缺少用户授权，请先完成用户授权".into());
    }
    if !valid_token(&q.app_token) || !valid_token(&q.table_id) {
        return Err("多维表格或数据表标识无效".into());
    }
    let c = client()?;
    let t = resolve_token(&q.credential, &q.app_id, &q.state, &q.credential_type).await?;
    let fields = fetch_fields(&c, &t, &q.app_token, &q.table_id).await?;
    if fields.is_empty() {
        return Err(
            "未读取到数据表字段清单，为避免误判字段不存在而重复新建，本次不自动建列".into(),
        );
    }

    // Validate the trigger before this endpoint is allowed to create any missing option/duration columns.
    if let Some(item) = q.fields.iter().find(|item| item.key == "trigger") {
        let name = item.field_name.trim();
        let found = find_field(&fields, &item.field_id, name, Some(FIELD_TYPE_TEXT));
        if item.expected_type != FIELD_TYPE_TEXT || !found.is_some_and(is_trigger_text_field) {
            let message = format!("触发指令「{name}」必须绑定已有的文本字段");
            return Ok(json!({"items":[{"key":"trigger","status":"mismatch","message":message}],"mismatches":[message],"missing":[]}));
        }
    }
    let mut results: Vec<Value> = Vec::new();
    let mut mismatches: Vec<String> = Vec::new();
    let mut missing: Vec<String> = Vec::new();

    for item in &q.fields {
        let name = item.field_name.trim().to_string();
        if name.is_empty() {
            continue;
        }
        let expected = item.expected_type;
        let found = find_field(&fields, &item.field_id, &name, Some(expected));
        if item.key == "trigger" {
            // The trigger must point at a real text field, not an auto-created typo or a barcode/email.
            let valid = expected == FIELD_TYPE_TEXT && found.is_some_and(is_trigger_text_field);
            if valid {
                results.push(json!({"key": "trigger", "field_id": found.unwrap()["field_id"], "status": "ok"}));
            } else {
                let message = format!("触发指令「{name}」必须绑定已有的文本字段");
                mismatches.push(message.clone());
                results.push(json!({"key": "trigger", "status": "mismatch", "message": message}));
            }
            continue;
        }

        match found {
            Some(f) => {
                let kind = f["type"].as_i64().unwrap_or(0);
                if kind == expected {
                    results.push(json!({
                        "key": item.key, "field_name": name, "field_id": f["field_id"],
                        "status": "ok", "expected_type": expected, "actual_type": kind,
                    }));
                } else {
                    let msg = format!(
                        "字段「{}」类型不符：应为{}，实际为{}",
                        name,
                        field_type_name(expected),
                        field_type_name(kind)
                    );
                    mismatches.push(msg.clone());
                    results.push(json!({
                        "key": item.key, "field_name": name, "field_id": f["field_id"],
                        "status": "mismatch", "expected_type": expected, "actual_type": kind, "message": msg,
                    }));
                }
            }
            None => {
                // id 失效且按名回退仍未命中：再在清单里按名字兜底找一次同名列。
                // 命中则复用该列并核对类型，绝不重复新建；只有清单里确无同名列时才自动新建。
                let same = fields
                    .iter()
                    .find(|f| f["field_name"].as_str().unwrap_or("").trim() == name);
                match same {
                    Some(f) => {
                        let kind = f["type"].as_i64().unwrap_or(0);
                        if kind == expected {
                            results.push(json!({
                                "key": item.key, "field_name": name, "field_id": f["field_id"],
                                "status": "ok", "expected_type": expected, "actual_type": kind,
                            }));
                        } else {
                            let msg = format!(
                                "字段「{}」类型不符：应为{}，实际为{}",
                                name,
                                field_type_name(expected),
                                field_type_name(kind)
                            );
                            mismatches.push(msg.clone());
                            results.push(json!({
                                "key": item.key, "field_name": name, "field_id": f["field_id"],
                                "status": "mismatch", "expected_type": expected, "actual_type": kind, "message": msg,
                            }));
                        }
                    }
                    None => {
                        match create_field(&c, &t, &q.app_token, &q.table_id, &name, expected).await
                        {
                            Ok(created) => {
                                let nid = created["field_id"].as_str().unwrap_or("").to_string();
                                results.push(json!({
                                    "key": item.key, "field_name": name, "field_id": nid,
                                    "status": "created", "expected_type": expected, "actual_type": expected,
                                }));
                            }
                            Err(e) => {
                                let msg = format!("字段「{}」不存在，且自动新建失败：{}", name, e);
                                missing.push(msg.clone());
                                results.push(json!({
                                    "key": item.key, "field_name": name, "field_id": "",
                                    "status": "missing", "expected_type": expected, "message": msg,
                                }));
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(json!({ "items": results, "mismatches": mismatches, "missing": missing }))
}

pub async fn check_fields(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<FieldCheckTarget>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用多维表格同步");
    }
    match check_fields_inner(&q).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 删除指定多维表格字段（用于清理重复补建的同名列）。
#[derive(Deserialize)]
pub struct FieldDeleteTarget {
    #[serde(default)]
    credential: String,
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    credential_type: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    app_token: String,
    #[serde(default)]
    table_id: String,
    #[serde(default)]
    field_id: String,
}

async fn delete_field_inner(q: &FieldDeleteTarget) -> Result<Value, String> {
    for (name, val) in [
        ("凭证", q.credential.as_str()),
        ("多维表格", q.app_token.as_str()),
        ("数据表", q.table_id.as_str()),
        ("字段", q.field_id.as_str()),
    ] {
        if val.trim().is_empty() {
            return Err(format!("缺少{name}，无法删除字段"));
        }
    }
    let is_user = q.credential_type == "user";
    if is_user && q.state.trim().is_empty() {
        return Err("缺少用户授权，无法删除字段".into());
    }
    if !valid_token(&q.app_token) || !valid_token(&q.table_id) {
        return Err("多维表格或数据表标识无效".into());
    }
    let c = client()?;
    let t = resolve_token(&q.credential, &q.app_id, &q.state, &q.credential_type).await?;
    let url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/fields/{}",
        q.app_token,
        q.table_id,
        q.field_id.trim()
    );
    let d = call(c.delete(&url).bearer_auth(&t)).await?;
    Ok(json!({ "deleted": q.field_id.trim(), "data": d }))
}

pub async fn delete_field(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<FieldDeleteTarget>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用多维表格同步");
    }
    match delete_field_inner(&q).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 前端选多维表格后拉取数据表清单（按所选身份取令牌）。
#[derive(Deserialize)]
pub struct TableTarget {
    #[serde(default)]
    credential: String,
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    credential_type: String,
    state: String,
    app_token: String,
    /// `/wiki/` 链接中的知识库节点 token；非空时先换取多维表格真实 app_token。
    #[serde(default)]
    wiki_token: String,
}

pub async fn list_tables(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<TableTarget>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用多维表格同步");
    }
    match list_tables_inner(&q).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 把 `/wiki/` 链接中的知识库节点转换为多维表格真实 app_token。
/// 知识库节点 token 不能直接调用 Bitable API，必须先读取节点的 obj_type / obj_token。
async fn resolve_wiki_bitable(
    c: &reqwest::Client,
    t: &str,
    wiki_token: &str,
) -> Result<String, String> {
    let url = format!("{BASE}/open-apis/wiki/v2/spaces/get_node");
    let d = call(
        c.get(&url)
            .bearer_auth(t)
            .query(&[("token", wiki_token), ("obj_type", "wiki")]),
    )
    .await
    .map_err(|e| format!("知识库节点解析失败：{e}"))?;
    let node = d.get("node").unwrap_or(&Value::Null);
    let obj_type = node.get("obj_type").and_then(|v| v.as_str()).unwrap_or("");
    if obj_type != "bitable" {
        return Err(format!(
            "该知识库节点不是多维表格（类型：{}）",
            if obj_type.is_empty() {
                "未知"
            } else {
                obj_type
            }
        ));
    }
    let token = node
        .get("obj_token")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !valid_token(token) {
        return Err("知识库节点未返回有效的多维表格标识".into());
    }
    Ok(token.to_string())
}

async fn list_tables_inner(q: &TableTarget) -> Result<Value, String> {
    let is_user = q.credential_type == "user";
    if q.credential.trim().is_empty() {
        return Err("缺少凭证，请先选择目标多维表格".into());
    }
    if q.app_token.trim().is_empty() && q.wiki_token.trim().is_empty() {
        return Err("缺少多维表格，请先选择目标多维表格".into());
    }
    if is_user && q.state.trim().is_empty() {
        return Err("缺少用户授权，请先完成用户授权".into());
    }
    if !q.wiki_token.trim().is_empty() && !valid_token(q.wiki_token.trim()) {
        return Err("知识库节点标识无效".into());
    }
    if q.wiki_token.trim().is_empty() && !valid_token(q.app_token.trim()) {
        return Err("多维表格标识无效".into());
    }
    let c = client()?;
    let t = resolve_token(&q.credential, &q.app_id, &q.state, &q.credential_type).await?;
    let app_token = if q.wiki_token.trim().is_empty() {
        q.app_token.trim().to_string()
    } else {
        resolve_wiki_bitable(&c, &t, q.wiki_token.trim()).await?
    };
    let url = format!("{BASE}/open-apis/bitable/v1/apps/{app_token}/tables");
    let mut items: Vec<Value> = Vec::new();
    let mut page = String::new();
    let mut seen = HashSet::new();
    loop {
        let mut query = vec![("page_size", "100".to_string())];
        if !page.is_empty() {
            query.push(("page_token", page.clone()));
        }
        let d = call(c.get(&url).bearer_auth(&t).query(&query)).await?;
        let arr = d["items"]
            .as_array()
            .ok_or("表清单缺少 items，未按空列表处理")?;
        items.extend(arr.iter().cloned());
        if d["has_more"] != true {
            break;
        }
        page = d["page_token"].as_str().unwrap_or("").to_string();
        if page.is_empty() || !seen.insert(page.clone()) {
            return Err("表分页不完整，不能认为清单齐全".into());
        }
    }
    Ok(json!({ "items": items, "app_token": app_token }))
}

async fn list_fields_inner(q: &FieldTarget) -> Result<Value, String> {
    let is_user = q.credential_type == "user";
    for (name, val) in [
        ("凭证", q.credential.as_str()),
        ("多维表格", q.app_token.as_str()),
        ("数据表", q.table_id.as_str()),
    ] {
        if val.trim().is_empty() {
            return Err(format!("缺少{name}，请先选择目标多维表格和数据表"));
        }
    }
    if is_user && q.state.trim().is_empty() {
        return Err("缺少用户授权，请先完成用户授权".into());
    }
    if !valid_token(&q.app_token) || !valid_token(&q.table_id) {
        return Err("多维表格或数据表标识无效".into());
    }
    let c = client()?;
    let t = resolve_token(&q.credential, &q.app_id, &q.state, &q.credential_type).await?;
    let items = fetch_fields(&c, &t, &q.app_token, &q.table_id).await?;
    Ok(json!({ "items": items }))
}

/// 拉取目标数据表的全部字段（含 field_id / field_name / type）。
async fn fetch_fields(
    c: &reqwest::Client,
    t: &str,
    app_token: &str,
    table_id: &str,
) -> Result<Vec<Value>, String> {
    let url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/fields",
        app_token, table_id
    );
    let mut items: Vec<Value> = Vec::new();
    let mut page = String::new();
    let mut seen = HashSet::new();
    loop {
        let mut query = vec![("page_size", "100".to_string())];
        if !page.is_empty() {
            query.push(("page_token", page.clone()));
        }
        let d = call(c.get(&url).bearer_auth(t).query(&query)).await?;
        let arr = d["items"]
            .as_array()
            .ok_or("字段清单缺少 items，未按空列表处理")?;
        for f in arr {
            let kind = f["type"].as_i64().unwrap_or(0);
            items.push(json!({
                "field_id": f["field_id"],
                "field_name": f["field_name"],
                "type": kind,
                "ui_type": f["ui_type"],
                "options": f["property"]["options"],
            }));
        }
        if d["has_more"] != true {
            break;
        }
        page = d["page_token"].as_str().unwrap_or("").to_string();
        if page.is_empty() || !seen.insert(page.clone()) {
            return Err("字段分页不完整，不能认为清单齐全".into());
        }
    }
    Ok(items)
}

pub(super) const DEVICE_COLUMN: &str = "设备名";
pub(super) const COMMAND_COLUMN: &str = "指令";
pub(super) const DURATION_COLUMN: &str = "持续时间";

fn unique_column<'a>(fields: &'a [Value], name: &str) -> Result<&'a Value, String> {
    let mut found = fields.iter().filter(|f| f["field_name"].as_str() == Some(name));
    let field = found.next().ok_or_else(|| format!("数据表缺少「{name}」字段"))?;
    if found.next().is_some() {
        return Err(format!("数据表存在多个「{name}」字段，无法确认使用哪一列"));
    }
    Ok(field)
}

fn validate_trigger_columns(fields: &[Value], trigger: &str, saved_id: &str) -> Result<String, String> {
    if [DEVICE_COLUMN, COMMAND_COLUMN, DURATION_COLUMN].contains(&trigger) {
        return Err("触发指令须使用独立文本列，不能选设备名、指令或持续时间".into());
    }
    let trigger_field = unique_column(fields, trigger)?;
    let id = trigger_field["field_id"].as_str().filter(|id| !id.is_empty());
    if !is_trigger_text_field(trigger_field) || id.is_none()
        || (!saved_id.is_empty() && id != Some(saved_id)) {
        return Err(format!("触发指令「{trigger}」必须绑定现有的文本字段，请重新选择后保存"));
    }
    for name in [DEVICE_COLUMN, COMMAND_COLUMN] {
        let field = unique_column(fields, name)?;
        if !is_trigger_text_field(field) && field["type"].as_i64() != Some(FIELD_TYPE_SINGLE_SELECT) {
            return Err(format!("固定字段「{name}」须为文本或单选字段"));
        }
    }
    let duration = unique_column(fields, DURATION_COLUMN)?;
    if duration["type"].as_i64() != Some(FIELD_TYPE_NUMBER)
        || duration["ui_type"].as_str().is_some_and(|ui| !ui.is_empty() && ui != "Number") {
        return Err("固定字段「持续时间」须为数字字段".into());
    }
    Ok(id.unwrap_or_default().to_string())
}

pub(crate) async fn validate_trigger_binding(b: &mut crate::modules::light::BaseSyncConfig) -> Result<(), String> {
    if !valid_token(&b.app_token) || !valid_token(&b.table_id)
        || b.credential.is_empty() || b.app_id.is_empty() || b.trigger_field_name.trim().is_empty() {
        return Err("请选择凭证、数据表和现有的触发指令文本字段".into());
    }
    let token = resolve_token(&b.credential, &b.app_id, &b.state, &b.credential_type).await?;
    let fields = fetch_fields(&client()?, &token, &b.app_token, &b.table_id).await?;
    b.trigger_field_id = validate_trigger_columns(&fields, &b.trigger_field_name, &b.trigger_field_id)?;
    Ok(())
}

/// 订阅统一使用多维表格真实 obj_token：Wiki 来源先查节点，云盘来源直接使用 app_token。
async fn subscription_obj_token(
    c: &reqwest::Client,
    t: &str,
    app_token: &str,
    wiki_token: &str,
) -> Result<String, String> {
    if !wiki_token.trim().is_empty() {
        if !valid_token(wiki_token.trim()) {
            return Err("Wiki 节点标识无效".into());
        }
        return resolve_wiki_bitable(c, t, wiki_token.trim()).await;
    }
    if !valid_token(app_token.trim()) {
        return Err("多维表格标识无效".into());
    }
    Ok(app_token.trim().to_string())
}

/// 订阅指定多维表格的云文档事件通知（`POST /drive/v1/files/:token/subscribe?file_type=bitable`）。
/// Wiki 链接先通过节点 token 获取 obj_token，再以 bitable 类型订阅该真实文档。
pub async fn subscribe_doc(cfg: &LightConfig) -> Result<Value, String> {
    let b = &cfg.base_sync;
    if b.credential.trim().is_empty() {
        return Err("缺少凭证，无法订阅云文档事件".into());
    }
    if b.app_token.trim().is_empty() && b.wiki_token.trim().is_empty() {
        return Err("缺少多维表格，无法订阅云文档事件".into());
    }
    let c = client()?;
    let t = resolve_token(&b.credential, &b.app_id, &b.state, &b.credential_type).await?;
    let obj_token = subscription_obj_token(&c, &t, &b.app_token, &b.wiki_token).await?;
    let url = format!("{BASE}/open-apis/drive/v1/files/{obj_token}/subscribe?file_type=bitable");
    call(c.post(&url).bearer_auth(&t).json(&json!({}))).await
}

/// 保存时确保当前多维表格已订阅云文档事件：每次都先查询真实订阅状态；
/// 已订阅则直接返回，未订阅立即调用订阅接口。查询失败不能当作未订阅，直接返回错误。
pub async fn ensure_subscribed(cfg: &LightConfig) -> Result<Value, String> {
    let b = &cfg.base_sync;
    let q = TableTarget {
        credential: b.credential.clone(),
        app_id: b.app_id.clone(),
        credential_type: b.credential_type.clone(),
        state: b.state.clone(),
        app_token: b.app_token.clone(),
        wiki_token: b.wiki_token.clone(),
    };
    let status = query_subscribe(&q)
        .await
        .map_err(|e| format!("检查订阅状态失败：{e}"))?;
    if status["is_subscribe"].as_bool().unwrap_or(false) {
        return Ok(json!({ "is_subscribe": true, "changed": false }));
    }
    subscribe_doc(cfg)
        .await
        .map_err(|e| format!("当前未订阅，自动订阅失败：{e}"))?;
    Ok(json!({ "is_subscribe": true, "changed": true }))
}

/// 查询指定多维表格是否已订阅云文档事件通知
/// （`GET /drive/v1/files/:token/get_subscribe?file_type=bitable`）。
async fn query_subscribe(q: &TableTarget) -> Result<Value, String> {
    let is_user = q.credential_type == "user";
    if q.credential.trim().is_empty() {
        return Err("缺少凭证，请先选择目标多维表格".into());
    }
    if q.app_token.trim().is_empty() && q.wiki_token.trim().is_empty() {
        return Err("缺少多维表格，请先选择目标多维表格".into());
    }
    if is_user && q.state.trim().is_empty() {
        return Err("缺少用户授权，请先完成用户授权".into());
    }
    let c = client()?;
    let t = resolve_token(&q.credential, &q.app_id, &q.state, &q.credential_type).await?;
    let obj_token = subscription_obj_token(&c, &t, &q.app_token, &q.wiki_token).await?;
    let url =
        format!("{BASE}/open-apis/drive/v1/files/{obj_token}/get_subscribe?file_type=bitable");
    let d = call(c.get(&url).bearer_auth(&t)).await?;
    let subscribed = d["is_subscribe"].as_bool().unwrap_or(false);
    Ok(json!({ "is_subscribe": subscribed, "obj_token": obj_token }))
}

/// 前端打开弹窗时查询当前多维表格的事件订阅状态。
pub async fn subscribe_status(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<TableTarget>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用多维表格同步");
    }
    match query_subscribe(&q).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 把字段值归一为纯文本：兼容文本段数组、单选字符串、多选数组、数字、布尔与对象取值。
fn field_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Array(arr) => arr
            .iter()
            .map(field_text)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("、"),
        Value::Object(o) => {
            for k in ["text", "name", "value", "option_name"] {
                if let Some(x) = o.get(k) {
                    if !x.is_null() {
                        return field_text(x);
                    }
                }
            }
            String::new()
        }
    }
}

/// 把事件体 `after_value` / `before_value` 列表按 field_id 索引成 map。
fn index_value_list(arr: &Value) -> HashMap<String, Value> {
    let mut map = HashMap::new();
    if let Some(items) = arr.as_array() {
        for it in items {
            let fid = it["field_id"].as_str().unwrap_or("").trim().to_string();
            if !fid.is_empty() {
                map.insert(fid, it["field_value"].clone());
            }
        }
    }
    map
}

fn normalize_device_name(text: &str) -> String {
    let mut name = text
        .trim()
        .to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '-' | '_' | '－' | '—'))
        .collect::<String>();
    for prefix in ["声光报警器", "报警灯", "警报灯"] {
        if let Some(rest) = name.strip_prefix(prefix) {
            name = rest.to_string();
            break;
        }
    }
    for (chinese, arabic) in [
        ("二十楼", "20楼"),
        ("十九楼", "19楼"),
        ("十八楼", "18楼"),
        ("十七楼", "17楼"),
        ("十六楼", "16楼"),
        ("十五楼", "15楼"),
        ("十四楼", "14楼"),
        ("十三楼", "13楼"),
        ("十二楼", "12楼"),
        ("十一楼", "11楼"),
        ("十楼", "10楼"),
        ("九楼", "9楼"),
        ("八楼", "8楼"),
        ("七楼", "7楼"),
        ("六楼", "6楼"),
        ("五楼", "5楼"),
        ("四楼", "4楼"),
        ("三楼", "3楼"),
        ("二楼", "2楼"),
        ("一楼", "1楼"),
    ] {
        if name == chinese {
            return arabic.to_string();
        }
    }
    name
}

fn device_name_matches(configured: &str, event_value: &str) -> bool {
    !configured.trim().is_empty()
        && (configured.trim() == event_value.trim()
            || normalize_device_name(configured) == normalize_device_name(event_value))
}

/// 持续时间字段 → 秒数：纯数字，1-3600，超出封顶；空 / 非数字 / 0 返回 None（不计时）。
fn parse_duration_secs(text: &str) -> Option<u64> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    let n: u64 = t.parse().ok()?;
    if n == 0 {
        return None;
    }
    Some(n.min(3600))
}

// Compare the cell's text, not the event's raw JSON representation.
fn trigger_is_one(value: &Value) -> bool {
    // A push may contain a serialized array of text segments or a plain text value.
    fn exact_text(v: &Value) -> bool {
        match v {
            Value::String(s) => s == "1",
            Value::Object(o) => o.get("text").and_then(Value::as_str) == Some("1"),
            _ => false,
        }
    }
    let parsed = value.as_str().filter(|s| s.starts_with('[') || s.starts_with('{'))
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    match parsed.as_ref().unwrap_or(value) {
        Value::Array(a) => a.len() == 1 && exact_text(&a[0]),
        v => exact_text(v),
    }
}
/// 只有明确的记录编辑才可能触发；新增、删除以及未知动作均不下发。
fn triggers_on_edit(action: &Value, trigger: &str) -> bool {
    if trigger.is_empty() || action["action"].as_str() != Some("record_edited") {
        return false;
    }
    let after = index_value_list(&action["after_value"]);
    if !after.get(trigger).is_some_and(trigger_is_one) { return false; }
    let before = index_value_list(&action["before_value"]);
    !before.get(trigger).is_some_and(trigger_is_one)
}

fn trigger_record_url(b: &crate::modules::light::BaseSyncConfig, record_id: &str) -> Result<String, String> {
    if !valid_token(&b.app_token) || !valid_token(&b.table_id) || !valid_token(record_id) {
        return Err("记录变更事件缺少有效的表或记录标识".into());
    }
    Ok(format!("{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/records/{record_id}", b.app_token, b.table_id))
}

/// Read only the edited record, never another row or a historical field mapping.
async fn fetch_trigger_row(
    b: &crate::modules::light::BaseSyncConfig, event_app_id: &str, record_id: &str,
) -> Result<Value, String> {
    let url = trigger_record_url(b, record_id)?;
    let token = resolve_token(&b.credential, event_app_id, &b.state, &b.credential_type).await?;
    let c = client()?;
    let data = call(c.get(url).bearer_auth(token)).await?;
    let record = &data["record"];
    if record["record_id"] != record_id || !record["fields"].is_object() {
        return Err("未能读取触发所在行的字段，未下发".into());
    }
    Ok(record["fields"].clone())
}

// 同一行的触发读取、下发及复位串行，避免并发推送都读到尚未复位的 1。
fn trigger_record_lock(url: &str) -> &'static tokio::sync::Mutex<()> {
    static LOCKS: OnceLock<[tokio::sync::Mutex<()>; 64]> = OnceLock::new();
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    url.hash(&mut hash);
    &LOCKS.get_or_init(|| std::array::from_fn(|_| tokio::sync::Mutex::new(())))[hash.finish() as usize % 64]
}

fn confirmed_dispatch(result: Result<Value, String>) -> Result<(), String> {
    let receipt = result?;
    if receipt["ok"].as_bool() != Some(true) {
        return Err(receipt["error"].as_str().unwrap_or("未确认下发成功").to_string());
    }
    let rejected = receipt["reply_raw"].as_str()
        .and_then(crate::modules::light::unhex)
        .is_some_and(|bytes| bytes.get(3) == Some(&0x40));
    if rejected {
        return Err(receipt["reply"].as_str().unwrap_or("设备返回执行错误").to_string());
    }
    Ok(())
}

fn trigger_reset_body(field_name: &str, current: &Value) -> Option<Value> {
    if !trigger_is_one(current) {
        return None;
    }
    Some(json!({"fields": { (field_name): "-1" }}))
}

async fn reset_trigger_after_dispatch(
    b: &crate::modules::light::BaseSyncConfig,
    event_app_id: &str,
    record_id: &str,
) -> Result<bool, String> {
    // 下发期间如果用户已改了触发值，则不再覆盖。飞书更新记录接口按字段写入，没有原子条件更新。
    let current = fetch_trigger_row(b, event_app_id, record_id).await?;
    let Some(body) = trigger_reset_body(&b.trigger_field_name, &current[&b.trigger_field_name]) else {
        return Ok(false);
    };
    let url = trigger_record_url(b, record_id)?;
    let token = resolve_token(&b.credential, event_app_id, &b.state, &b.credential_type).await?;
    let latest = crate::modules::light::load_config();
    if crate::modules::light::active_base_binding(&latest) != Some(b) {
        return Err("当前运行绑定已变化，未覆盖原记录".into());
    }
    // 只提交触发列；请求结果不明确时不盲目重试，更不会重发设备指令。
    call(client()?.put(url).bearer_auth(token).json(&body)).await?;
    Ok(true)
}

fn trigger_row_values(
    b: &crate::modules::light::BaseSyncConfig,
    row: &Value,
) -> Option<(String, String, String)> {
    // The cell may have been reset while the event was in flight.
    if !trigger_is_one(&row[&b.trigger_field_name]) {
        return None;
    }
    let device = field_text(row.get(DEVICE_COLUMN)?);
    let cmd = field_text(row.get(COMMAND_COLUMN)?);
    let duration_cell = &row[DURATION_COLUMN];
    // 飞书可能用 15.0 表示整数秒；不把该数值误判成循环。
    let duration = match duration_cell.as_f64() {
        Some(n) if n >= 0.0 && n.fract() == 0.0 => format!("{n:.0}"),
        _ => field_text(duration_cell),
    };
    (!device.is_empty() && !cmd.is_empty()).then_some((device, cmd, duration))
}

pub(super) async fn apply_base_event(
    b: &crate::modules::light::BaseSyncConfig,
    payload: &Value,
    event_app_id: &str,
) -> Result<Value, String> {
    if b.app_token.trim().is_empty() || b.table_id.trim().is_empty() {
        return Err("多维表格未配置完整".into());
    }
    if !crate::modules::light::binding_fields_ready(b) {
        return Err("未绑定独立的触发指令文本字段，未下发".into());
    }
    let trigger_id = b.trigger_field_id.trim();
    let actions = payload.pointer("/event/action_list").and_then(Value::as_array)
        .map(Vec::as_slice).unwrap_or_default();
    let mut applied = 0u32;
    let mut skipped = 0u32;
    let mut reset = 0u32;
    let mut reset_failed = 0u32;
    for action in actions {
        if !triggers_on_edit(action, trigger_id) {
            skipped += 1;
            continue;
        }
        let record_id = action["record_id"].as_str().unwrap_or("");
        let url = match trigger_record_url(b, record_id) {
            Ok(url) => url,
            Err(e) => {
                crate::modules::light::log_base("", "", "触发行无效，未下发", &e, "", "", b);
                skipped += 1;
                continue;
            }
        };
        let _record_guard = trigger_record_lock(&url).lock().await;
        let row = match fetch_trigger_row(b, event_app_id, record_id).await {
            Ok(row) => row,
            Err(e) => {
                crate::modules::light::log_base("", "", "读取触发行失败，未下发", &e, "", "", b);
                skipped += 1;
                continue;
            }
        };
        let Some((dev_name, after_cmd, duration_text)) = trigger_row_values(b, &row) else {
            if trigger_is_one(&row[&b.trigger_field_name]) {
                crate::modules::light::log_base("", "", "设备名或指令为空，未下发", "请检查触发行的固定字段「设备名」和「指令」", "", "", b);
            }
            skipped += 1;
            continue;
        };
        // 读取单行期间可能切换了运行绑定；不再下发属于旧配置的事件。
        let latest = crate::modules::light::load_config();
        if crate::modules::light::active_base_binding(&latest) != Some(b) {
            skipped += 1;
            continue;
        }
        // 找不到本地设备：记日志跳过。
        let Some(dev) = latest
            .devices
            .iter()
            .find(|d| device_name_matches(&d.name, &dev_name))
        else {
            crate::modules::light::log_base(
                &dev_name,
                &after_cmd,
                "无设备",
                "灯控里没有同名设备",
                &after_cmd,
                &duration_text,
                b,
            );
            skipped += 1;
            continue;
        };

        // 类型字段已移除：直接按指令文本自动识别——爆闪/慢闪/常亮/熄灭等灯光词→灯光，曲目号→循环曲目。
        let Some((action, values)) = crate::modules::light::resolve_base_cmd(&after_cmd) else {
            crate::modules::light::log_base(
                &dev_name,
                &after_cmd,
                "指令无法识别",
                "灯光填爆闪/慢闪/常亮/熄灭等灯光词，曲目填有效曲目号",
                &after_cmd,
                &duration_text,
                b,
            );
            skipped += 1;
            continue;
        };

        // 持续时间 → 秒数：>0 的整数为有限时长；0 / 空 / 非正 / 非整数按循环处理（不停止）。
        let dur = parse_duration_secs(&duration_text);

        // Repeated valid transitions (e.g. 1 → 0 → 1) run again. The WS receiver deduplicates event IDs.

        // 指令串固定三段：设备名-指令-持续时间。
        let instruction = format!("{dev_name}-{after_cmd}-{duration_text}");

        // 例外指令：停止 / 暂停 / 继续播放，不按持续时间计时。
        let excluded = matches!(action, "stop" | "pause" | "play");

        // 固定顺序：先写「接收事件」受理日志，再执行下发。
        // 时间线保证为 ①接收事件 → ②下发指令 → ③到期停止；记录列表倒序显示即 ③②①。
        crate::modules::light::log_base(
            &dev_name,
            &after_cmd,
            "接收事件，准备下发",
            "",
            &instruction,
            &duration_text,
            b,
        );

        // 下发记录：备注与持续时间合并进实际下发那一条（指令名 + 帧 + 结果）。
        let note = if excluded {
            "事件指令（不计时）".to_string()
        } else if action == "off" {
            "事件指令".to_string()
        } else if let Some(secs) = dur {
            format!("事件指令，持续 {secs} 秒")
        } else {
            "事件指令，循环执行".to_string()
        };
        let ctx = crate::modules::light::TriggerCtx {
            text: instruction.clone(),
            hit: after_cmd.clone(),
            note,
            duration: duration_text.clone(),
            base_type: crate::modules::light::base_type_name(b).to_string(),
        };
        let sent = crate::modules::light::send_action(Some(&dev.id), action, &values, "", Some(ctx)).await;
        if let Err(error) = confirmed_dispatch(sent) {
            crate::modules::light::log_base(
                &dev_name, &after_cmd, "下发未成功，未复位", &error, &instruction, &duration_text, b,
            );
            skipped += 1;
            continue;
        }

        if matches!(action, "off" | "stop") {
            // 熄灭 / 停止是终态动作：立即终止，并清掉上一次残留的自动关闭计时。
            crate::modules::light::cancel_base_timer(&dev.id);
        } else if excluded {
            // 暂停 / 继续播放：不登记新的时长定时，也不改变原有状态。
        } else if let Some(secs) = dur {
            // 持续时间为大于 0 的整数：登记到期自动关闭。
            crate::modules::light::schedule_base_timer(&dev.id, action, secs);
        } else {
            // 持续时间为 0 / 空 / 非正整数：取消旧计时，循环执行不停止。
            crate::modules::light::cancel_base_timer(&dev.id);
        }

        applied += 1;
        let (note, detail) = match reset_trigger_after_dispatch(b, event_app_id, record_id).await {
            Ok(true) => {
                reset += 1;
                ("下发成功，触发指令已复位为 -1", String::new())
            }
            Ok(false) => ("下发成功，触发值已变更，未覆盖", String::new()),
            Err(error) => {
                reset_failed += 1;
                ("下发成功，但触发指令复位失败", error)
            }
        };
        crate::modules::light::log_base(
            &dev_name, &after_cmd, note, &detail, &instruction, &duration_text, b,
        );
    }
    Ok(json!({
        "applied": applied,
        "skipped": skipped,
        "reset": reset,
        "reset_failed": reset_failed,
        "actions": actions.len()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reset_only_after_success_and_only_for_current_text_one() {
        assert!(confirmed_dispatch(Ok(json!({"ok":true}))).is_ok());
        assert!(confirmed_dispatch(Err("连接失败".into())).is_err());
        assert!(confirmed_dispatch(Ok(json!({"ok":false,"error":"写入失败"}))).is_err());
        assert!(confirmed_dispatch(Ok(json!({"ok":true,"reply_raw":"7EFF064000060000EF"}))).is_err());
        assert_eq!(trigger_reset_body("执行开关", &json!([{"type":"text","text":"1"}])),
            Some(json!({"fields":{"执行开关":"-1"}})));
        for unchanged in [json!("-1"), json!("0"), json!(""), json!(null), json!(1)] {
            assert!(trigger_reset_body("执行开关", &unchanged).is_none());
        }
    }

    #[test]
    fn a_reset_event_does_not_dispatch_but_the_next_one_does() {
        let event = |before: &str, after: &str| json!({
            "action":"record_edited",
            "before_value":[{"field_id":"fldGate","field_value":before}],
            "after_value":[{"field_id":"fldGate","field_value":after}]
        });
        assert!(!triggers_on_edit(&event("1", "-1"), "fldGate"));
        assert!(triggers_on_edit(&event("-1", "1"), "fldGate"));
        assert!(std::ptr::eq(trigger_record_lock("same-row"), trigger_record_lock("same-row")));
    }

    #[test]
    fn field_text_normalizes_various_value_shapes() {
        assert_eq!(field_text(&json!("报警灯")), "报警灯");
        assert_eq!(field_text(&json!(3)), "3");
        assert_eq!(field_text(&Value::Null), "");
        assert_eq!(
            field_text(&json!([{ "text": "爆闪" }, { "text": "慢闪" }])),
            "爆闪、慢闪"
        );
        assert_eq!(field_text(&json!({ "text": "开启" })), "开启");
        assert_eq!(field_text(&json!(["a", "b"])), "a、b");
    }

    #[test]
    fn only_changes_of_the_configured_text_field_to_one_trigger() {
        let cell = |value: Value| json!({"field_id":"fldGate","field_value":value});
        let before = json!([cell(json!("0"))]);
        let f = |after: Value| json!({"action":"record_edited", "before_value":before, "after_value":[cell(after)]});
        assert!(triggers_on_edit(&f(json!("1")), "fldGate"));
        assert!(triggers_on_edit(&f(json!("[{\"type\":\"text\",\"text\":\"1\"}]")), "fldGate"));
        for ignored in [json!("0"),json!("2"),json!("01"),json!("1 "),json!(1),json!(true),json!(null)] {
            assert!(!triggers_on_edit(&f(ignored), "fldGate"));
        }
        let other = json!({"field_id":"fldCmd","field_value":"1"});
        let one = cell(json!("1"));
        assert!(!triggers_on_edit(&json!({"action":"record_edited","before_value":[one],"after_value":[one,other]}), "fldGate"));
        assert!(!triggers_on_edit(&json!({"action":"record_edited","before_value":[],"after_value":[other]}), "fldGate"));
        assert!(!triggers_on_edit(&json!({"before_value":before,"after_value":[one]}), "fldGate"));
        assert!(!triggers_on_edit(&json!({"action":"record_added","before_value":[],"after_value":[one]}), "fldGate"));
        assert!(!triggers_on_edit(&json!({"after_value":[one]}), "fldGate"));
        assert!(triggers_on_edit(&json!({"action":"record_edited","before_value":[],"after_value":[one]}), "fldGate"));
        assert!(!triggers_on_edit(&f(json!("1")), "fldOther"));
        assert!(!is_trigger_text_field(&json!({"type":1,"ui_type":"Barcode"})));
        assert!(is_trigger_text_field(&json!({"type":1,"ui_type":"Text"})));
    }
    #[test]
    fn trigger_reads_fixed_values_and_ignores_old_mappings() {
        use crate::modules::light::BaseSyncConfig;
        let b = BaseSyncConfig {
            device_field_id: "fldD".into(), device_field_name: "目标设备".into(),
            cmd_field_id: "fldC".into(), cmd_field_name: "动作".into(),
            duration_field_id: "fldT".into(), duration_field_name: "秒数".into(),
            trigger_field_id: "fldGate".into(), trigger_field_name: "执行".into(),
            ..Default::default()
        };
        let mut row = json!({"执行":[{"type":"text","text":"1"}],"目标设备":"旧灯","动作":"熄灭","秒数":50,"设备名":[{"text":"灯甲"}],"指令":"第2曲","持续时间":15});
        assert_eq!(trigger_row_values(&b, &row), Some(("灯甲".into(), "第2曲".into(), "15".into())));
        row["持续时间"] = json!(15.0);
        assert_eq!(trigger_row_values(&b, &row).unwrap().2, "15");
        row["持续时间"] = json!(0);
        assert_eq!(trigger_row_values(&b, &row).unwrap().2, "0");
        row["执行"] = json!("0");
        assert!(trigger_row_values(&b, &row).is_none());
        assert!(trigger_row_values(&b, &json!({"执行":"1","目标设备":"旧灯","动作":"熄灭"})).is_none());
    }

    #[test]
    fn only_an_independent_text_trigger_requires_manual_binding() {
        let mut fields = vec![
            json!({"field_name":"执行","field_id":"fldGate","type":1,"ui_type":"Text"}),
            json!({"field_name":"设备名","field_id":"dev","type":1,"ui_type":"Text"}),
            json!({"field_name":"指令","field_id":"cmd","type":3}),
            json!({"field_name":"持续时间","field_id":"dur","type":2,"ui_type":"Number"}),
        ];
        assert_eq!(validate_trigger_columns(&fields, "执行", "").unwrap(), "fldGate");
        assert!(validate_trigger_columns(&fields, "执行", "old_id").is_err());
        assert!(validate_trigger_columns(&fields, "设备名", "dev").is_err());
        fields[2]["type"] = json!(1);
        assert!(validate_trigger_columns(&fields, "执行", "fldGate").is_ok());
        fields[3]["type"] = json!(1);
        assert!(validate_trigger_columns(&fields, "执行", "fldGate").unwrap_err().contains("数字"));
        fields.pop();
        assert!(validate_trigger_columns(&fields, "执行", "fldGate").unwrap_err().contains("持续时间"));
    }
    #[test]
    fn parse_duration_secs_rules() {
        assert_eq!(parse_duration_secs("10"), Some(10));
        assert_eq!(parse_duration_secs("  30 "), Some(30));
        assert_eq!(parse_duration_secs("0"), None);
        assert_eq!(parse_duration_secs(""), None);
        assert_eq!(parse_duration_secs("abc"), None);
        assert_eq!(parse_duration_secs("12.5"), None);
        assert_eq!(parse_duration_secs("5000"), Some(3600));
    }

    #[test]
    fn device_names_accept_remote_alarm_prefix_and_chinese_floor() {
        assert!(device_name_matches("五楼", "报警灯 5楼"));
        assert!(device_name_matches("1楼", "报警灯 1楼"));
        assert!(device_name_matches("门厅灯", "门厅灯"));
        assert!(!device_name_matches("五楼", "报警灯 1楼"));
        assert!(!device_name_matches("", "报警灯 1楼"));
    }

    #[test]
    fn index_value_list_keys_by_field_id() {
        let arr = json!([
            { "field_id": "fldA", "field_value": "optX" },
            { "field_id": "fldB", "field_value": "" }
        ]);
        let map = index_value_list(&arr);
        assert_eq!(map.get("fldA").unwrap(), &json!("optX"));
        assert!(map.contains_key("fldB"));
        assert!(!map.contains_key("fldC"));
    }

    #[test]
    fn find_field_prefers_type_match_when_duplicate_names() {
        let fields = vec![
            json!({"field_id":"fldA","field_name":"灯列表","type":2}),
            json!({"field_id":"fldB","field_name":"灯列表","type":3}),
        ];
        // id 失效、按名回退：期望单选(3)时命中同类型列 fldB，避免绑到残留旧列。
        let f = find_field(&fields, "missing-id", "灯列表", Some(3)).unwrap();
        assert_eq!(f["field_id"], "fldB");
        let f = find_field(&fields, "missing-id", "灯列表", Some(2)).unwrap();
        assert_eq!(f["field_id"], "fldA");
        // id 有效时优先按 id 命中。
        let f = find_field(&fields, "fldA", "灯列表", Some(3)).unwrap();
        assert_eq!(f["field_id"], "fldA");
        // 不约束期望类型时取首个同名列。
        let f = find_field(&fields, "", "灯列表", None).unwrap();
        assert_eq!(f["field_id"], "fldA");
        // 名字清单里不存在时返回 None。
        assert!(find_field(&fields, "", "类型", None).is_none());
    }
}
