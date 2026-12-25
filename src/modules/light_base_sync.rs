//! 灯控设备列表 → 多维表格选项字段的全量对齐。
//!
//! 形态（已确认）：只维护目标选项字段的选项清单，不在数据表里写记录；以本地设备列表为准，
//! 本地没有的旧选项移除（被记录引用删不掉时回退保留并在结果里标注）；访问身份可选应用凭证
//! （tenant_access_token，默认）或用户 OAuth 令牌（`scoped_user_token`）。

use axum::{extract::ConnectInfo, http::HeaderMap, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::time::Duration;

use crate::error::ApiResponse;
use crate::modules::light::{LightConfig, LightDevice};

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

/// 旧字段 id 失效、按名字命中现列后，把现列 field_id / 名字回填到本地配置并落盘，避免下次再按失效 id 查找。
fn persist_field_binding(slot: &str, field_id: &str, field_name: &str) {
    let mut cfg = crate::modules::light::load_config();
    let b = &mut cfg.base_sync;
    match slot {
        "device" => {
            b.device_field_id = field_id.to_string();
            b.device_field_name = field_name.to_string();
        }
        "cmd" => {
            b.cmd_field_id = field_id.to_string();
            b.cmd_field_name = field_name.to_string();
        }
        "duration" => {
            b.duration_field_id = field_id.to_string();
            b.duration_field_name = field_name.to_string();
        }
        _ => {}
    }
    let _ = crate::modules::light::save_config(&cfg);
}

/// 把远端字段清单里各选项字段的 option id→文案 写进本地配置缓存并落盘。
/// 事件解析离线映射用：之后收到推送只按本地绑定的 field_id 取值，不再回查字段清单。
fn cache_options_from_fields(fields: &[Value]) {
    let mut cfg = crate::modules::light::load_config();
    let b = &mut cfg.base_sync;
    for f in fields {
        let fid = f["field_id"].as_str().unwrap_or("").trim().to_string();
        if fid.is_empty() {
            continue;
        }
        if let Some(arr) = f["options"].as_array() {
            let mut map: HashMap<String, String> = HashMap::new();
            for o in arr {
                if let (Some(id), Some(name)) = (o["id"].as_str(), o["name"].as_str()) {
                    map.insert(id.to_string(), name.to_string());
                }
            }
            if !map.is_empty() {
                b.field_options.insert(fid, map);
            }
        }
    }
    let _ = crate::modules::light::save_config(&cfg);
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
    cache_options_from_fields(&items);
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

fn event_binding_from_fields(
    app_id: &str,
    credential: &str,
    file_token: &str,
    table_id: &str,
    fields: &[Value],
) -> Result<crate::modules::light::BaseSyncConfig, String> {
    let find_field = |names: &[&str]| {
        fields.iter().find(|field| {
            let field_name = field["field_name"].as_str().unwrap_or("").trim();
            names.iter().any(|name| *name == field_name)
        })
    };
    let device = find_field(&["设备名", "设备"]).ok_or("目标数据表缺少「设备名」字段")?;
    let command = find_field(&["指令"]).ok_or("目标数据表缺少「指令」字段")?;
    let duration = find_field(&["持续时间", "时长"]);
    let mut field_options = HashMap::new();
    for field in fields {
        let fid = field["field_id"].as_str().unwrap_or("").trim();
        if fid.is_empty() {
            continue;
        }
        let mut options = HashMap::new();
        for option in field["options"].as_array().into_iter().flatten() {
            if let (Some(id), Some(name)) = (option["id"].as_str(), option["name"].as_str()) {
                options.insert(id.to_string(), name.to_string());
            }
        }
        if !options.is_empty() {
            field_options.insert(fid.to_string(), options);
        }
    }
    Ok(crate::modules::light::BaseSyncConfig {
        enabled: true,
        credential: credential.to_string(),
        app_id: app_id.to_string(),
        credential_type: "app".into(),
        app_token: file_token.to_string(),
        table_id: table_id.to_string(),
        device_field_id: device["field_id"].as_str().unwrap_or("").to_string(),
        device_field_name: device["field_name"].as_str().unwrap_or("").to_string(),
        cmd_field_id: command["field_id"].as_str().unwrap_or("").to_string(),
        cmd_field_name: command["field_name"].as_str().unwrap_or("").to_string(),
        duration_field_id: duration
            .and_then(|field| field["field_id"].as_str())
            .unwrap_or("")
            .to_string(),
        duration_field_name: duration
            .and_then(|field| field["field_name"].as_str())
            .unwrap_or("")
            .to_string(),
        field_options,
        subscribe_doc: true,
        ..Default::default()
    })
}

/// 当前客户端没有可用文档绑定时，直接按事件来源读取字段配置。
/// 字段无论由哪个客户端同步，都只使用本次推送的 App ID、文档和数据表解析。
pub async fn resolve_event_binding(
    app_id: &str,
    payload: &Value,
) -> Result<crate::modules::light::BaseSyncConfig, String> {
    let event = payload.get("event").cloned().unwrap_or(Value::Null);
    let file_token = event
        .get("file_token")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let table_id = event
        .get("table_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !valid_token(file_token) || !valid_token(table_id) {
        return Err("推送缺少有效的文档或数据表标识".into());
    }
    let credential = crate::credentials::saved_brief()
        .into_iter()
        .find(|(_, _, saved_app_id)| saved_app_id == app_id.trim())
        .map(|(id, _, _)| id)
        .ok_or("当前客户端凭证中不存在该 App ID")?;
    let token = app_token(app_id).await?;
    let c = client()?;
    let fields = fetch_fields(&c, &token, file_token, table_id).await?;
    event_binding_from_fields(app_id.trim(), &credential, file_token, table_id, &fields)
}

/// 本地设备标签：名称为空回退地址；去重保序；过滤空值。
pub fn device_labels(devices: &[LightDevice]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for d in devices {
        let label = d.label().trim().to_string();
        if label.is_empty() || !seen.insert(label.clone()) {
            continue;
        }
        out.push(label);
    }
    out
}

/// 后端可识别的固定动作 key（与 `light::match_action` 对齐），顺序即选项排列顺序。
/// 曲目切换（上一首 / 下一首）不同步到多维表格指令选项。
const CMD_SYNC_KEYS: [&str; 7] = ["flash", "slow", "on", "off", "stop", "pause", "play"];

/// 指令单选选项：固定动作名 + 曲目 1-7。曲目标签「第n曲」含阿拉伯数字，解析曲目号可直接命中。
pub fn cmd_labels() -> Vec<String> {
    let mut out = Vec::new();
    for key in CMD_SYNC_KEYS {
        if let Some(a) = crate::modules::light::action_spec(key) {
            out.push(a.name.to_string());
        }
    }
    for n in 1..=7u32 {
        out.push(format!("第{}曲", n));
    }
    out
}

/// 单向把 `labels` 对齐到目标选项字段。
/// `mirror = false`：只补齐缺失选项，不删除多维表格已有选项（指令 / 类型等固定清单）。
/// `mirror = true`：以本系统清单为准做全量镜像——补齐缺失项，同时移除系统里已不存在的选项（设备名）。
/// `slot` 标识配置中的字段位（device / cmd / type），用于旧 id 失效按名命中后回填绑定。
async fn sync_options_inner(
    cfg: &LightConfig,
    slot: &str,
    cfg_id: &str,
    cfg_name: &str,
    labels: &[String],
    field_kind: &str,
    mirror: bool,
) -> Result<Value, String> {
    let b = &cfg.base_sync;
    if b.credential.trim().is_empty() {
        return Err(format!("缺少凭证，无法同步{}选项", field_kind));
    }
    if b.app_token.trim().is_empty() || b.table_id.trim().is_empty() {
        return Err(format!("缺少多维表格或数据表，无法同步{}选项", field_kind));
    }
    if cfg_id.trim().is_empty() && cfg_name.trim().is_empty() {
        return Err(format!(
            "未配置{}字段，跳过{}选项同步",
            field_kind, field_kind
        ));
    }
    let is_user = b.credential_type == "user";
    if is_user && b.state.trim().is_empty() {
        return Err("缺少用户授权，无法同步选项".into());
    }
    if labels.is_empty() {
        return Err(format!(
            "{}选项清单为空，未向多维表格写入空选项",
            field_kind
        ));
    }

    let c = client()?;
    let t = resolve_token(&b.credential, &b.app_id, &b.state, &b.credential_type).await?;
    let fields = fetch_fields(&c, &t, &b.app_token, &b.table_id).await?;
    if fields.is_empty() {
        return Err(
            "未读取到数据表字段清单，为避免误判字段不存在而重复新建，本次未自动建列".into(),
        );
    }

    // 定位目标字段：先按 field_id，旧 id 失效回退按 field_name；都未命中且填了字段名时才新建单选字段。
    let found = find_field(&fields, cfg_id, cfg_name, None).cloned();

    let fields_url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/fields",
        b.app_token, b.table_id
    );
    let field = match found {
        Some(f) => f,
        None => {
            let want = cfg_name.trim();
            // 后台选项同步只补齐已有列的选项，不自动新建列：新建统一由提交前的字段核对完成，
            // 避免后台同步与核对两个入口在清单抖动时各自补出同名列。
            if want.is_empty() {
                return Err(format!(
                    "{}字段不存在，可能已被删除，请重新选择",
                    field_kind
                ));
            }
            return Err(format!(
                "{}字段「{}」不存在，本次跳过选项同步；保存时由字段核对自动建列",
                field_kind, want
            ));
        }
    };

    let kind = field["type"].as_i64().unwrap_or(0);
    if !matches!(kind, 3 | 4) {
        return Err(format!(
            "{}字段不是单选/多选选项字段，无法同步选项",
            field_kind
        ));
    }
    let field_id = field["field_id"].as_str().unwrap_or("").to_string();
    let field_name = field["field_name"].as_str().unwrap_or("").to_string();

    // 旧字段 id 失效、按名字命中现列后，把新的 field_id / 名字回填到配置，避免下次再次按失效 id 查找。
    if !field_id.is_empty() && field_id != cfg_id.trim() {
        persist_field_binding(slot, &field_id, &field_name);
    }
    let existing: Vec<Value> = field["options"]
        .as_array()
        .map(|a| a.iter().cloned().collect())
        .unwrap_or_default();

    let old_by_name: std::collections::HashMap<String, &Value> = existing
        .iter()
        .filter_map(|o| o["name"].as_str().map(|n| (n.trim().to_string(), o)))
        .collect();

    // 单向对齐：设备名以本系统为准做全量镜像（多余选项移除）；指令 / 类型只增不删。
    let mut options: Vec<Value> = Vec::new();
    let mut added: Vec<String> = Vec::new();
    let mut kept: Vec<String> = Vec::new();
    for label in labels {
        match old_by_name.get(label.as_str()) {
            // 命中已有选项则保留原选项对象（保留颜色等属性），否则新建。
            Some(o) => {
                options.push((*o).clone());
                kept.push(label.clone());
            }
            None => {
                options.push(json!({ "name": label }));
                added.push(label.clone());
            }
        }
    }
    if !mirror {
        // 只增不删：本地清单之外的已有选项原样保留在最后。
        for o in &existing {
            let name = o["name"].as_str().unwrap_or("").trim();
            if !labels.iter().any(|l| l == name) {
                options.push(o.clone());
            }
        }
    }
    let removed: Vec<String> = if mirror {
        existing
            .iter()
            .filter_map(|o| o["name"].as_str())
            .map(|n| n.trim().to_string())
            .filter(|n| !labels.iter().any(|l| l == n))
            .collect()
    } else {
        Vec::new()
    };

    let field_url = format!("{fields_url}/{}", field_id);
    let put_body = json!({
        "field_name": field_name,
        "type": kind,
        "property": { "options": options }
    });
    call(c.put(&field_url).bearer_auth(&t).json(&put_body)).await?;

    Ok(json!({
        "field_id": field_id,
        "field_name": field_name,
        "total": labels.len(),
        "added": added,
        "kept": kept,
        "removed": removed,
        "mirror": mirror,
    }))
}

/// 把本地设备名单向同步到「设备名」单选字段：以本系统设备列表为准全量镜像，
/// 缺失的补齐、系统里已删除的设备选项同步移除；多维表格的选项不会反向进入本系统。
pub async fn sync_device_options(cfg: &LightConfig) -> Result<Value, String> {
    let labels = device_labels(&cfg.devices);
    sync_options_inner(
        cfg,
        "device",
        &cfg.base_sync.device_field_id,
        &cfg.base_sync.device_field_name,
        &labels,
        "设备名",
        true,
    )
    .await
}

/// 把平台可下发动作与曲目 1-7 单向同步到「指令」单选字段（只增不删）。
pub async fn sync_cmd_options(cfg: &LightConfig) -> Result<Value, String> {
    let labels = cmd_labels();
    sync_options_inner(
        cfg,
        "cmd",
        &cfg.base_sync.cmd_field_id,
        &cfg.base_sync.cmd_field_name,
        &labels,
        "指令",
        false,
    )
    .await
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

fn field_present(id: &str, name: &str) -> bool {
    !id.trim().is_empty() || !name.trim().is_empty()
}

/// 字段选项缓存：option id → 选项文案。事件体单选回传的是 option id，需要映射成文案。
struct FieldMeta {
    options: HashMap<String, String>,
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

/// 按 field_id 计算本次前后发生变化的字段集合：after 缺失、before 缺失、或原始 field_value 不等均算变更。
fn changed_fields(
    after: &HashMap<String, Value>,
    before: &HashMap<String, Value>,
) -> HashSet<String> {
    let mut changed: HashSet<String> = HashSet::new();
    for (id, v) in after {
        match before.get(id) {
            Some(b) if b == v => {}
            _ => {
                changed.insert(id.clone());
            }
        }
    }
    for id in before.keys() {
        if !after.contains_key(id) {
            changed.insert(id.clone());
        }
    }
    changed
}

/// 事件字段值 → 文案：单选是 option id（经选项表映射），文本是内嵌 JSON 字符串数组，数字是字符串。
fn event_value_text(v: &Value, meta: Option<&FieldMeta>) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return String::new();
            }
            // 内嵌 JSON：文本数组 / 对象
            if t.starts_with('[') || t.starts_with('{') {
                if let Ok(parsed) = serde_json::from_str::<Value>(t) {
                    return field_text(&parsed);
                }
            }
            // 单选选项 id
            if t.starts_with("opt") {
                if let Some(m) = meta {
                    if let Some(name) = m.options.get(t) {
                        return name.clone();
                    }
                }
            }
            t.to_string()
        }
        other => field_text(other),
    }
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

fn event_options_need_refresh(
    actions: &[Value],
    dev_id: &str,
    cmd_id: &str,
    meta: &HashMap<String, FieldMeta>,
) -> bool {
    actions.iter().any(|action| {
        let after = index_value_list(&action.get("after_value").cloned().unwrap_or(Value::Null));
        [dev_id, cmd_id].into_iter().any(|fid| {
            after.get(fid).is_some_and(|value| match value {
                Value::String(id) if id.starts_with("opt") => meta
                    .get(fid)
                    .map(|field| !field.options.contains_key(id))
                    .unwrap_or(true),
                _ => false,
            })
        })
    })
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

fn resolve_key(cfg_name: &str, cfg_id: &str, id2name: &HashMap<String, String>) -> String {
    if !cfg_name.trim().is_empty() {
        return cfg_name.trim().to_string();
    }
    id2name.get(cfg_id.trim()).cloned().unwrap_or_default()
}

async fn fetch_field_names(
    c: &reqwest::Client,
    t: &str,
    b: &crate::modules::light::BaseSyncConfig,
) -> Result<HashMap<String, String>, String> {
    let url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/fields",
        b.app_token, b.table_id
    );
    let mut map = HashMap::new();
    let mut page = String::new();
    let mut seen = HashSet::new();
    loop {
        let mut query = vec![("page_size", "100".to_string())];
        if !page.is_empty() {
            query.push(("page_token", page.clone()));
        }
        let d = call(c.get(&url).bearer_auth(t).query(&query)).await?;
        for f in d["items"]
            .as_array()
            .ok_or("字段清单缺少 items，未按空列表处理")?
        {
            if let (Some(id), Some(name)) = (f["field_id"].as_str(), f["field_name"].as_str()) {
                map.insert(id.to_string(), name.to_string());
            }
        }
        if d["has_more"] != true {
            break;
        }
        page = d["page_token"].as_str().unwrap_or("").to_string();
        if page.is_empty() || !seen.insert(page.clone()) {
            return Err("字段分页不完整，不能认为清单齐全".into());
        }
    }
    Ok(map)
}

async fn fetch_records(
    c: &reqwest::Client,
    t: &str,
    b: &crate::modules::light::BaseSyncConfig,
) -> Result<Vec<Value>, String> {
    let url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/records",
        b.app_token, b.table_id
    );
    let mut out = Vec::new();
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
            .ok_or("记录清单缺少 items，未按空列表处理")?;
        out.extend(arr.iter().cloned());
        if d["has_more"] != true {
            break;
        }
        page = d["page_token"].as_str().unwrap_or("").to_string();
        if page.is_empty() || !seen.insert(page.clone()) {
            return Err("记录分页不完整，不能认为清单齐全".into());
        }
    }
    Ok(out)
}

struct BasePlan {
    device_id: String,
    action: String,
    values: Vec<u32>,
    hit: String,
    text: String,
    secs: u64,
}

/// 收到记录变更事件后回拉整张表，按「设备名 / 指令 / 持续时间」逐行判定并下发。
/// 倒计时字段已移除：不再用倒计时做开关，每行直接按指令文本识别动作；
/// 持续时间 >0 到期自动关闭（灯光→熄灭，曲目→停止），停止 / 暂停 / 继续播放不计时。
/// 状态没变的行跳过（快照去重）。
pub async fn apply_base_records(cfg: &LightConfig) -> Result<Value, String> {
    let b = &cfg.base_sync;
    if b.app_token.trim().is_empty() || b.table_id.trim().is_empty() {
        return Err("多维表格未配置完整：缺少多维表格或数据表".into());
    }
    if !field_present(&b.device_field_id, &b.device_field_name)
        || !field_present(&b.cmd_field_id, &b.cmd_field_name)
    {
        return Err("多维表格未配置完整：缺少设备名或指令字段".into());
    }

    let c = client()?;
    let t = resolve_token(&b.credential, &b.app_id, &b.state, &b.credential_type).await?;
    let id2name = fetch_field_names(&c, &t, b).await?;
    let key_dev = resolve_key(&b.device_field_name, &b.device_field_id, &id2name);
    let key_cmd = resolve_key(&b.cmd_field_name, &b.cmd_field_id, &id2name);
    let key_duration = resolve_key(&b.duration_field_name, &b.duration_field_id, &id2name);
    if key_dev.is_empty() || key_cmd.is_empty() {
        return Err("所选字段解析不到列名，请重新选择设备名、指令字段".into());
    }
    let records = fetch_records(&c, &t, b).await?;

    let mut plans: Vec<BasePlan> = Vec::new();
    {
        let mut snapshot = crate::modules::light::base_state()
            .lock()
            .map_err(|_| "下发快照锁失败")?;
        for rec in &records {
            let fields = rec.get("fields").cloned().unwrap_or(Value::Null);
            let dev_name = field_text(fields.get(&key_dev).unwrap_or(&Value::Null));
            let cmd_text = field_text(fields.get(&key_cmd).unwrap_or(&Value::Null));
            // 持续时间字段：>0 的整数秒，到期自动关闭；空 / 0 表示不停止。
            let duration_text = field_text(fields.get(&key_duration).unwrap_or(&Value::Null));
            let duration = parse_duration_secs(&duration_text).unwrap_or(0);

            let Some(dev) = cfg
                .devices
                .iter()
                .find(|d| !d.name.trim().is_empty() && d.name.trim() == dev_name)
            else {
                crate::modules::light::log_base(
                    &dev_name,
                    "",
                    "无设备",
                    "灯控里没有名为该名称的设备",
                    &cmd_text,
                    &duration_text,
                    b,
                );
                continue;
            };

            // 直接按指令文本自动识别——灯光词→灯光动作，曲目号→循环曲目。
            let (action, values) = match crate::modules::light::resolve_base_cmd(&cmd_text) {
                Some(v) => v,
                None => {
                    crate::modules::light::log_base(
                        &dev_name,
                        &cmd_text,
                        "指令无法识别",
                        "灯光填爆闪/慢闪/常亮/熄灭等灯光词，曲目填有效曲目号（1-3000）",
                        &cmd_text,
                        &duration_text,
                        b,
                    );
                    continue;
                }
            };

            let params = values
                .iter()
                .map(|v| v.to_string())
                .collect::<Vec<_>>()
                .join(",");
            let state = format!("{}|{}|{}", action, params, duration);
            if snapshot.get(&dev.id).map(|s| s == &state).unwrap_or(false) {
                continue;
            }
            snapshot.insert(dev.id.clone(), state);

            let mut hit = if action == "loop_track" {
                format!(
                    "{} 第 {} 曲 循环",
                    dev_name,
                    values.first().copied().unwrap_or(0)
                )
            } else {
                format!("{}·{}", dev_name, action)
            };
            if duration > 0 {
                hit = format!("{}，持续 {} 秒", hit, duration);
            }
            plans.push(BasePlan {
                device_id: dev.id.clone(),
                action: action.to_string(),
                values,
                hit,
                text: cmd_text,
                secs: duration,
            });
        }
    }

    let applied = plans.len();
    for p in &plans {
        let ctx = crate::modules::light::TriggerCtx {
            text: p.text.clone(),
            hit: p.hit.clone(),
            base_type: crate::modules::light::base_type_name(b).to_string(),
            ..Default::default()
        };
        let _ = crate::modules::light::send_action(
            Some(&p.device_id),
            &p.action,
            &p.values,
            "",
            Some(ctx),
        )
        .await;
        if matches!(p.action.as_str(), "off" | "stop") {
            // 熄灭 / 停止是终态动作：立即终止，并清掉尚未到期的自动关闭计时。
            crate::modules::light::cancel_base_timer(&p.device_id);
        } else if matches!(p.action.as_str(), "pause" | "play") {
            // 暂停 / 继续播放：不登记新的时长定时，也不改变原有状态。
        } else if p.secs > 0 {
            // 持续时间 > 0：登记到期自动关闭（灯光→熄灭，曲目→停止）。
            crate::modules::light::schedule_base_timer(&p.device_id, &p.action, p.secs);
        } else {
            // 未填持续时间：清掉上一次残留的计时，循环执行不停止。
            crate::modules::light::cancel_base_timer(&p.device_id);
        }
    }
    Ok(json!({ "applied": applied, "rows": records.len() }))
}

/// 处理 `drive.file.bitable_record_changed_v1` 事件体：仅当「指令」字段自身前后值变化时，
/// 才从 after_value 取设备名 / 类型 / 指令 / 持续时间，按 `设备名-类型-指令-持续时间` 生成记录。
/// 动作时长由持续时间决定：停止 / 暂停 / 继续播放不计时；其余动作持续时间 >0 到期自动关闭，
/// 为 0 / 空 / 非正整数则取消旧计时、循环执行；指令被清空、找不到设备或指令无法识别时只记排查日志。
pub async fn apply_base_event(
    cfg: &LightConfig,
    b: &crate::modules::light::BaseSyncConfig,
    payload: &Value,
) -> Result<Value, String> {
    if b.app_token.trim().is_empty() || b.table_id.trim().is_empty() {
        return Err("多维表格未配置完整".into());
    }
    // 事件体里回传的都是 field_id，本地配置已保存绑定的 id 与字段名，直接按本地 id 取值，
    // 选项文案用本地缓存映射，不再回查多维表格字段清单。
    let dev_id = b.device_field_id.trim().to_string();
    let cmd_id = b.cmd_field_id.trim().to_string();
    if dev_id.is_empty() || cmd_id.is_empty() {
        return Err("未绑定设备名或指令字段，请重新选择".into());
    }
    let duration_id = b.duration_field_id.trim().to_string();

    let mut meta: HashMap<String, FieldMeta> = HashMap::new();
    for fid in [&dev_id, &cmd_id, &duration_id] {
        if fid.is_empty() {
            continue;
        }
        let options = b.field_options.get(fid).cloned().unwrap_or_default();
        meta.insert(fid.clone(), FieldMeta { options });
    }

    let ev = payload.get("event").cloned().unwrap_or(Value::Null);
    let actions = ev
        .get("action_list")
        .and_then(|a| a.as_array())
        .cloned()
        .unwrap_or_default();

    // 设备或指令出现本地缓存里没有的新选项 ID 时，仅用本次事件的 App ID 刷新选项。
    // 不使用新旧绑定里的凭证 ID，也不要求绑定本身保存相同的 App ID。
    let has_unknown_option = event_options_need_refresh(&actions, &dev_id, &cmd_id, &meta);
    let event_app_id = payload
        .pointer("/header/app_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if has_unknown_option && !event_app_id.is_empty() {
        let refresh_result: Result<Vec<Value>, String> = async {
            let token = app_token(event_app_id).await?;
            let c = client()?;
            fetch_fields(&c, &token, b.app_token.trim(), b.table_id.trim()).await
        }
        .await;
        match refresh_result {
            Ok(fields) => {
                for field in fields {
                    let fid = field["field_id"].as_str().unwrap_or("").trim();
                    if !meta.contains_key(fid) {
                        continue;
                    }
                    let mut options = HashMap::new();
                    for option in field["options"].as_array().into_iter().flatten() {
                        if let (Some(id), Some(name)) =
                            (option["id"].as_str(), option["name"].as_str())
                        {
                            options.insert(id.to_string(), name.to_string());
                        }
                    }
                    if !options.is_empty() {
                        meta.insert(fid.to_string(), FieldMeta { options });
                    }
                }
            }
            Err(error) => {
                crate::modules::light::log_base("", "", "选项刷新失败", &error, "", "", b);
            }
        }
    }

    let mut applied = 0u32;
    let mut skipped = 0u32;
    for action in &actions {
        let after = action.get("after_value").cloned().unwrap_or(Value::Null);
        let before = action.get("before_value").cloned().unwrap_or(Value::Null);
        let after_map = index_value_list(&after);
        let before_map = index_value_list(&before);
        if after_map.is_empty() {
            continue;
        }

        // 只认「指令」字段自身的前后值是否变化：设备名 / 持续时间等其它列单独变动不触发。
        // 直接比对指令列原始值，避免 before 缺键被变更集合误判；新增记录（before 无指令旧值）按变更处理。
        let after_cmd_raw = after_map.get(&cmd_id);
        let before_cmd_raw = before_map.get(&cmd_id);
        let cmd_changed = match (before_cmd_raw, after_cmd_raw) {
            (None, Some(_)) => true,
            (Some(b), Some(a)) => b != a,
            _ => false,
        };
        if !cmd_changed {
            skipped += 1;
            continue;
        }

        let cmd_meta = meta.get(&cmd_id);
        let after_cmd = after_map
            .get(&cmd_id)
            .map(|v| event_value_text(v, cmd_meta))
            .unwrap_or_default();
        let before_cmd = before_map
            .get(&cmd_id)
            .map(|v| event_value_text(v, cmd_meta))
            .unwrap_or_default();
        // 兜底：指令前后选项文案解析后一致（选项刷新等），仍不生成指令。
        if after_cmd == before_cmd {
            skipped += 1;
            continue;
        }
        // 指令被清空（变动后为空值）：不触发任何动作、也不写记录；只有变动后存在值才继续。
        if after_cmd.trim().is_empty() {
            skipped += 1;
            continue;
        }

        let dev_meta = meta.get(&dev_id);
        let dev_name = after_map
            .get(&dev_id)
            .map(|v| event_value_text(v, dev_meta))
            .unwrap_or_default();
        let duration_text = if duration_id.is_empty() {
            String::new()
        } else {
            after_map
                .get(&duration_id)
                .map(|v| event_value_text(v, meta.get(&duration_id)))
                .unwrap_or_default()
        };

        // 找不到本地设备：记日志跳过。
        let Some(dev) = cfg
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

        // 不做历史快照去重：只要本次指令字段确实变成另一个非空值就触发。
        // 因此「慢闪 → 清空（不触发）→ 慢闪」最后一次仍会重新下发。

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
        let _ =
            crate::modules::light::send_action(Some(&dev.id), action, &values, "", Some(ctx)).await;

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
    }
    Ok(json!({
        "applied": applied,
        "skipped": skipped,
        "actions": actions.len()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::light::LightDevice;

    fn dev(name: &str, host: &str, port: u16) -> LightDevice {
        LightDevice {
            name: name.to_string(),
            host: host.to_string(),
            port,
            ..Default::default()
        }
    }

    #[test]
    fn labels_dedupe_preserve_order_and_fallback_addr() {
        let devices = vec![
            dev(" 门厅灯 ", "192.168.0.7", 23),
            dev("", "192.168.0.8", 23),
            dev("门厅灯", "192.168.0.9", 23), // 与首个同名，去重
            dev("走廊灯", "192.168.0.10", 24),
        ];
        let labels = device_labels(&devices);
        assert_eq!(
            labels,
            vec![
                "门厅灯".to_string(),
                "192.168.0.8:23".to_string(),
                "走廊灯".to_string()
            ]
        );
    }

    #[test]
    fn labels_blank_name_falls_back_to_addr() {
        let devices = vec![dev("   ", "192.168.0.11", 23)];
        assert_eq!(device_labels(&devices), vec!["192.168.0.11:23".to_string()]);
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
    fn event_value_text_maps_option_and_unwraps_text_json() {
        let mut options = HashMap::new();
        options.insert("optmWu9VaK".to_string(), "慢闪".to_string());
        let meta = FieldMeta { options };
        // 单选 option id → 选项文案
        assert_eq!(event_value_text(&json!("optmWu9VaK"), Some(&meta)), "慢闪");
        // 未登记的 option id 原样保留
        assert_eq!(
            event_value_text(&json!("optUnknown"), Some(&meta)),
            "optUnknown"
        );
        // 内嵌 JSON 文本数组
        assert_eq!(
            event_value_text(
                &json!("[{\"type\":\"text\",\"text\":\"航线1\"}]"),
                Some(&meta)
            ),
            "航线1"
        );
        // 数字字符串 / 空 / null
        assert_eq!(event_value_text(&json!("8"), Some(&meta)), "8");
        assert_eq!(event_value_text(&json!(""), Some(&meta)), "");
        assert_eq!(event_value_text(&Value::Null, Some(&meta)), "");
    }

    #[test]
    fn event_binding_is_built_from_remote_fields_without_local_document() {
        let fields = json!([
            {"field_id":"fldDevice","field_name":"设备名","options":[{"id":"optDev","name":"报警灯 5楼"}]},
            {"field_id":"fldCommand","field_name":"指令","options":[{"id":"optOff","name":"熄灭"}]},
            {"field_id":"fldDuration","field_name":"持续时间","options":null}
        ]);
        let binding = event_binding_from_fields(
            "cli_event",
            "cred_event",
            "base_event",
            "tbl_event",
            fields.as_array().unwrap(),
        )
        .unwrap();
        assert_eq!(binding.app_id, "cli_event");
        assert_eq!(binding.credential, "cred_event");
        assert_eq!(binding.device_field_id, "fldDevice");
        assert_eq!(binding.cmd_field_id, "fldCommand");
        assert_eq!(binding.duration_field_id, "fldDuration");
        assert_eq!(binding.field_options["fldDevice"]["optDev"], "报警灯 5楼");
        assert_eq!(binding.field_options["fldCommand"]["optOff"], "熄灭");

        let missing_command = json!([{"field_id":"fldDevice","field_name":"设备名"}]);
        assert!(event_binding_from_fields(
            "cli_event",
            "cred_event",
            "base_event",
            "tbl_event",
            missing_command.as_array().unwrap(),
        )
        .is_err());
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
    fn unknown_event_option_requires_refresh() {
        let actions = json!([{
            "after_value": [
                { "field_id": "fldDevice", "field_value": "optNewDevice" },
                { "field_id": "fldCommand", "field_value": "optOff" }
            ]
        }]);
        let actions = actions.as_array().unwrap();
        let mut meta = HashMap::new();
        meta.insert(
            "fldDevice".to_string(),
            FieldMeta {
                options: HashMap::new(),
            },
        );
        meta.insert(
            "fldCommand".to_string(),
            FieldMeta {
                options: HashMap::from([("optOff".to_string(), "熄灭".to_string())]),
            },
        );
        assert!(event_options_need_refresh(
            actions,
            "fldDevice",
            "fldCommand",
            &meta
        ));

        meta.get_mut("fldDevice")
            .unwrap()
            .options
            .insert("optNewDevice".to_string(), "1楼".to_string());
        assert!(!event_options_need_refresh(
            actions,
            "fldDevice",
            "fldCommand",
            &meta
        ));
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
    fn changed_fields_detects_add_remove_and_value_change() {
        let before = index_value_list(&json!([
            { "field_id": "fldCmd", "field_value": "optA" },
            { "field_id": "fldDel", "field_value": "x" },
            { "field_id": "fldSame", "field_value": "7" }
        ]));
        let after = index_value_list(&json!([
            { "field_id": "fldCmd", "field_value": "optB" },
            { "field_id": "fldDur", "field_value": "8" },
            { "field_id": "fldSame", "field_value": "7" }
        ]));
        let changed = changed_fields(&after, &before);
        assert!(changed.contains("fldCmd")); // 值变化
        assert!(changed.contains("fldDur")); // 新增
        assert!(changed.contains("fldDel")); // 删除
        assert!(!changed.contains("fldSame")); // 未变
    }

    #[test]
    fn cmd_labels_cover_actions_and_tracks() {
        let labels = cmd_labels();
        for want in ["爆闪", "慢闪", "常亮", "熄灭", "停止", "暂停", "继续播放"] {
            assert!(labels.contains(&want.to_string()), "缺少动作选项 {want}");
        }
        // 曲目切换不同步到指令选项。
        assert!(!labels.contains(&"下一首".to_string()));
        assert!(!labels.contains(&"上一首".to_string()));
        for n in 1..=7u32 {
            assert!(labels.contains(&format!("第{n}曲")));
        }
        assert!(!labels.contains(&"第8曲".to_string()));
        // 「第n曲」含阿拉伯数字，Base 联动解析曲目号应能命中。
        assert_eq!(
            crate::modules::light::resolve_base_cmd("第1曲"),
            Some(("loop_track", vec![1]))
        );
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
