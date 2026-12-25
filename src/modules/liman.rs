//! 理文提单：以 LM 账号自动登录理文行政办公系统，为「自动填写行政申请单」准备会话。
//!
//! 模块对外提供两件事：
//!
//! 1. 模块页面（`POST /api/modules/liman/run`）：传入登录地址 + 账号 + 密码，
//!    自动打开登录页、解析表单、按 LM 账号方式提交，返回每一步的过程与会话 cookie。
//! 2. MCP 服务（`POST /api/liman/mcp`，JSON-RPC 2.0）：暴露 `liman_login` 工具，
//!    参数 url / account / password / org_code / login_method，AI 侧可直接调用完成登录。
//!
//! 登录不写死接口：先拉登录页，读 `<form action>` 与 input 的 name/value，
//! 字段名按理文 EAF 框架的固定命名对齐（username / password / orgCode / loginMethod），
//! 提交地址取 form action（相对路径按页面 URL 解析）。页面里的隐藏字段（csrf/token）原样带回。

use std::collections::HashMap;
use std::time::Instant;

use async_trait::async_trait;
use axum::extract::{ConnectInfo, Form, State};
use axum::http::HeaderMap;
use axum::response::Html;
use axum::Json;
use serde_json::{json, Value};
use std::net::SocketAddr;

use super::{FieldSpec, FieldType, ModuleContext, ModuleError, ModuleMeta, WorkModule};
use crate::error::ApiResponse;

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

pub(crate) const PROFILE_URL: &str = "https://lmofsuat.leemanpaper.com/main/index.html";
const PROFILE_ACCOUNT: &str = "LM036531";

fn profile_path() -> std::path::PathBuf {
    crate::ws_relay::event_dir().join("liman_profile.enc")
}

/// CLI only: read the password on stdin, never as a command-line argument.
pub(crate) fn configure_local_profile() -> Result<(), String> {
    let mut password = String::new();
    std::io::stdin()
        .read_line(&mut password)
        .map_err(|_| "无法读取密码")?;
    let password = password.trim_end_matches(['\r', '\n']);
    if password.is_empty() {
        return Err("密码不能为空".into());
    }
    let path = profile_path();
    std::fs::create_dir_all(path.parent().ok_or("找不到数据目录")?)
        .map_err(|e| format!("无法创建数据目录：{e}"))?;
    let key_path = path.with_extension("key");
    let key = match std::fs::read(&key_path) {
        Ok(bytes) => <[u8; 32]>::try_from(bytes).map_err(|_| "本机理文密钥无效")?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key: [u8; 32] = crate::credentials::random_bytes(32)
                .and_then(|bytes| bytes.try_into().ok())
                .ok_or("无法生成理文密钥")?;
            let mut file =
                new_profile_file(&key_path).map_err(|e| format!("无法建理文密钥：{e}"))?;
            std::io::Write::write_all(&mut file, &key)
                .and_then(|_| file.sync_all())
                .map_err(|e| format!("无法保存理文密钥：{e}"))?;
            key
        }
        Err(e) => return Err(format!("无法读取理文密钥：{e}")),
    };
    let (nonce, ct) = crate::credentials::encrypt(&key, password).ok_or("无法加密密码，未保存")?;
    let body = json!({"v": "enc1", "nonce": nonce, "ct": ct}).to_string();
    let suffix = crate::credentials::random_bytes(8).ok_or("无法生成临时文件名")?;
    let suffix = suffix
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let tmp = path.with_extension(format!("{suffix}.tmp"));
    let mut file = new_profile_file(&tmp).map_err(|e| format!("无法创建加密配置：{e}"))?;
    let result =
        std::io::Write::write_all(&mut file, body.as_bytes()).and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = result.and_then(|_| std::fs::rename(&tmp, &path)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("无法保存加密配置：{e}"));
    }
    Ok(())
}

fn new_profile_file(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn stored_password() -> Option<String> {
    let envelope: Value = serde_json::from_slice(&std::fs::read(profile_path()).ok()?).ok()?;
    if envelope["v"].as_str()? != "enc1" {
        return None;
    }
    let key: [u8; 32] = std::fs::read(profile_path().with_extension("key"))
        .ok()?
        .try_into()
        .ok()?;
    let nonce = envelope["nonce"].as_str()?;
    if nonce.len() != 24 {
        return None;
    }
    crate::credentials::decrypt(&key, nonce, envelope["ct"].as_str()?).filter(|s| !s.is_empty())
}

/// 已按用户明确授权放开：本机与外部机器（局域网 / 脚本 / 第三方系统）都允许使用本机保存的理文账号。
/// 仅保留浏览器同源约束：带 Origin 时必须与 Host 同源，带 sec-fetch-site 时必须为 same-origin，
/// 挡住用户浏览器里任意跨站网页驱动本机凭证；本机或外部 CLI / 脚本（无这些头）直接放行。
fn local_profile_allowed(_peer: SocketAddr, headers: &HeaderMap) -> bool {
    let host = match headers.get("host").and_then(|v| v.to_str().ok()) {
        Some(h) => h,
        None => return false,
    };
    let base = match reqwest::Url::parse(&format!("http://{host}/")) {
        Ok(u) => u,
        Err(_) => return false,
    };
    if base.username().is_empty() == false
        || base.password().is_some()
        || base.path() != "/"
        || base.query().is_some()
        || base.fragment().is_some()
    {
        return false;
    }
    if let Some(origin) = headers.get("origin") {
        if origin.to_str().ok() != Some(base.origin().ascii_serialization().as_str()) {
            return false;
        }
    }
    match headers.get("sec-fetch-site") {
        None => true, // 本机 / 外部 CLI、脚本
        Some(value) => value == "same-origin",
    }
}

pub async fn profile_status(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Json<ApiResponse<Value>> {
    ApiResponse::ok(json!({"url": PROFILE_URL, "account": PROFILE_ACCOUNT,
        "has_password": local_profile_allowed(peer, &headers) && stored_password().is_some()}))
}

fn page_credentials(
    body: &Value,
    peer: SocketAddr,
    headers: &HeaderMap,
) -> Result<(String, String, String, bool), &'static str> {
    if body["use_saved"].as_bool() == Some(true) {
        if !local_profile_allowed(peer, headers) {
            return Err("跨站网页调用不允许使用已保存的理文账号，请在同源页面或脚本中调用");
        }
        let password = stored_password().ok_or("本机尚未保存理文密码，请填写密码")?;
        return Ok((PROFILE_URL.into(), PROFILE_ACCOUNT.into(), password, true));
    }
    let url = body["url"].as_str().unwrap_or_default().trim();
    let account = body["account"].as_str().unwrap_or_default().trim();
    let password = body["password"].as_str().unwrap_or_default();
    if url.is_empty() || account.is_empty() || password.is_empty() {
        return Err("登录地址、LM 账号、密码都不能为空");
    }
    Ok((url.into(), account.into(), password.into(), false))
}

fn redact_profile_output(value: &mut Value, password: &str) {
    match value {
        Value::Object(obj) => {
            obj.remove("netLog");
            for value in obj.values_mut() {
                redact_profile_output(value, password);
            }
        }
        Value::Array(items) => {
            for item in items {
                redact_profile_output(item, password);
            }
        }
        Value::String(s) if !s.starts_with("data:image/") && s.contains(password) => {
            *s = s.replace(password, "***");
        }
        _ => {}
    }
}

pub struct LimanModule;

impl LimanModule {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl WorkModule for LimanModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "liman".into(),
            title: "理文提单".into(),
            description: "以 LM 账号自动登录理文行政办公系统：按服务单号查「基础服务支持」、按订单号（业务单号）查「任务列表」工单。模块自带 MCP 服务，AI 可直接调用。".into(),
            icon: "liman".into(),
            version: "0.1.0".into(),
            inputs: vec![
                FieldSpec {
                    key: "url".into(),
                    label: "登录地址".into(),
                    field_type: FieldType::Text,
                    required: true,
                    placeholder: Some("https://lmofsuat.leemanpaper.com/main/login.html".into()),
                    default: None,
                },
                FieldSpec {
                    key: "account".into(),
                    label: "LM 账号".into(),
                    field_type: FieldType::Text,
                    required: true,
                    placeholder: Some("LM 账号（不是域账号）".into()),
                    default: None,
                },
                FieldSpec {
                    key: "password".into(),
                    label: "密码".into(),
                    field_type: FieldType::Password,
                    required: true,
                    placeholder: Some("登录密码，只在内存里过一遍".into()),
                    default: None,
                },
                FieldSpec {
                    key: "org_code".into(),
                    label: "组织编码".into(),
                    field_type: FieldType::Text,
                    required: false,
                    placeholder: Some("页面要求选公司时填".into()),
                    default: None,
                },
            ],
            has_demo: false,
            subtitle: Some("Lee & Man Form".into()),
            category: Some("办公自动化".into()),
            icon_bg: Some("teal".into()),
            meta_left: Some("MCP 已就绪".into()),
            meta_right: Some("LM 账号登录".into()),
            status_dot: Some(true),
        }
    }

    async fn run(&self, input: Value, ctx: &ModuleContext) -> Result<Value, ModuleError> {
        let s = |k: &str| {
            input
                .get(k)
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .trim()
                .to_string()
        };
        let req = LoginReq {
            url: s("url"),
            account: s("account"),
            password: input
                .get("password")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string(),
            org_code: s("org_code"),
            login_method: {
                let m = s("login_method");
                if m.is_empty() {
                    "lm".to_string()
                } else {
                    m
                }
            },
        };
        if req.url.is_empty() || req.account.is_empty() || req.password.is_empty() {
            return Err(ModuleError::InvalidInput(
                "登录地址、LM 账号、密码都不能为空".into(),
            ));
        }
        Ok(login(&ctx.http, req).await)
    }
}

// ---------------------------------------------------------------- 登录流程

/// 请求里的 `headless`：默认 true（后台跑）；显式传 false 就弹出浏览器窗口。
fn read_headless(body: &Value) -> bool {
    body.get("headless")
        .and_then(|x| x.as_bool())
        .or_else(|| {
            body.get("headless")
                .and_then(|x| x.as_str())
                .map(|s| s != "false" && s != "0")
        })
        .unwrap_or(true)
}

pub struct LoginReq {
    pub url: String,
    pub account: String,
    pub password: String,
    pub org_code: String,
    /// `lm`（默认，LM 账号）或 `domain`（域账号）
    pub login_method: String,
}

/// 走一遍真实登录：打开登录页 → 解析表单 → 提交 → 判定结果。
/// 失败也返回结构化结果，前端能看到卡在哪一步。
pub async fn login(http: &reqwest::Client, req: LoginReq) -> Value {
    login_core(http, req).await.0
}

/// 与 `login` 相同，但把会话 cookie 一起交出来 —— 后续「查单」要用同一套会话。
async fn login_core(http: &reqwest::Client, req: LoginReq) -> (Value, Vec<(String, String)>) {
    let t0 = Instant::now();
    let mut steps: Vec<Value> = Vec::new();
    let mut cookies: Vec<(String, String)> = Vec::new();
    let page_url = normalize_url(&req.url);

    let res = match http.get(&page_url).header("User-Agent", UA).send().await {
        Ok(r) => r,
        Err(e) => {
            return (
                json!({
                    "ok": false,
                    "message": format!("打开登录页失败：{e}"),
                    "steps": steps,
                    "elapsedMs": now_ms(t0),
                }),
                Vec::new(),
            )
        }
    };
    let status = res.status().as_u16();
    let page_final = res.url().to_string();
    let ctype = res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    merge_cookies(&mut cookies, &res);
    let html = res.text().await.unwrap_or_default();

    let looks_html = ctype.contains("html") || html.to_ascii_lowercase().contains("<form");
    steps.push(json!({
        "step": "打开登录页",
        "url": page_url,
        "status": status,
        "contentType": ctype,
        "ms": now_ms(t0),
    }));

    // 找到真正要提交的地址：优先 form action，没有就用页面 URL 本身
    let fields = if looks_html {
        input_fields(&html)
    } else {
        Vec::new()
    };
    let submit_url = if looks_html {
        let form = first_tag(&html, "form").unwrap_or("");
        let action = attr(form, "action").unwrap_or_default();
        let action = action.trim().to_string();
        if action.is_empty() || action == "#" {
            page_final.clone()
        } else {
            join_url(&page_final, &action)
        }
    } else {
        page_final.clone()
    };
    if looks_html {
        steps.push(json!({
            "step": "解析表单",
            "submitUrl": submit_url,
            "fields": fields.iter().map(|(n, _, _)| n.clone()).collect::<Vec<_>>(),
            "ms": now_ms(t0),
        }));
    }

    let has = |name: &str| fields.iter().any(|(n, _, _)| n.eq_ignore_ascii_case(name));

    // 提交参数：页面隐藏字段原样带回，再覆盖登录凭据
    let mut form: Vec<(String, String)> = Vec::new();
    for (n, t, v) in &fields {
        let is_hidden = t
            .as_deref()
            .map(|x| x.eq_ignore_ascii_case("hidden"))
            .unwrap_or(false);
        if is_hidden && !n.is_empty() {
            form.push((n.clone(), v.clone().unwrap_or_default()));
        }
    }
    form.push(("username".into(), req.account.clone()));
    form.push(("password".into(), req.password.clone()));
    if has("orgCode") && !req.org_code.trim().is_empty() {
        form.push(("orgCode".into(), req.org_code.trim().to_string()));
    }
    if has("loginMethod") {
        let v = if req.login_method.eq_ignore_ascii_case("domain") {
            "true"
        } else {
            "false"
        };
        form.push(("loginMethod".into(), v.to_string()));
    }

    let mut builder = http
        .post(&submit_url)
        .header("User-Agent", UA)
        .header("Referer", &page_final)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&form);
    let cookie_hdr = cookie_header(&cookies);
    if !cookie_hdr.is_empty() {
        builder = builder.header("Cookie", cookie_hdr);
    }
    let res2 = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            return (
                json!({
                    "ok": false,
                    "submitUrl": submit_url,
                    "message": format!("提交登录失败：{e}"),
                    "steps": steps,
                    "elapsedMs": now_ms(t0),
                }),
                cookies,
            )
        }
    };

    let status2 = res2.status().as_u16();
    let final_url = res2.url().to_string();
    merge_cookies(&mut cookies, &res2);
    let body2 = res2.text().await.unwrap_or_default();
    let lower = body2.to_ascii_lowercase();

    // 判成功：状态码正常、没有再回登录页（页面里还有 password 输入框）、没有显式 success=false
    let back_to_login = (body2.contains("<form") || lower.contains("<form"))
        && (lower.contains("name=\"password\"") || lower.contains("name='password'"));
    let explicit_fail = lower.contains("\"success\":false") || lower.contains("\"success\": false");
    let ok = status2 < 400 && !back_to_login && !explicit_fail;

    steps.push(json!({
        "step": "提交登录",
        "url": submit_url,
        "status": status2,
        "finalUrl": final_url,
        "cookies": cookies.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>(),
        "ms": now_ms(t0),
    }));

    let message = pick_message(&body2).unwrap_or_else(|| {
        if ok {
            "登录成功，已拿到会话 cookie".to_string()
        } else if back_to_login {
            "仍停留在登录页，账号或密码可能有误".to_string()
        } else if explicit_fail {
            "系统返回登录失败".to_string()
        } else {
            format!("登录返回 {status2}，请检查地址是否正确")
        }
    });

    let submitted: Vec<Value> = form
        .iter()
        .map(|(k, v)| {
            let masked = if k.eq_ignore_ascii_case("password") {
                "******".to_string()
            } else {
                v.clone()
            };
            json!({ "field": k, "value": masked })
        })
        .collect();

    let body = json!({
        "ok": ok,
        "loginMethod": if req.login_method.eq_ignore_ascii_case("domain") { "domain" } else { "lm" },
        "account": req.account,
        "submitUrl": submit_url,
        "finalUrl": final_url,
        "status": status2,
        "cookies": cookies.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>(),
        "submitted": submitted,
        "message": message,
        "steps": steps,
        "elapsedMs": now_ms(t0),
    });
    (body, cookies)
}

fn now_ms(t0: Instant) -> u64 {
    t0.elapsed().as_millis() as u64
}

fn normalize_url(raw: &str) -> String {
    let t = raw.trim();
    if t.starts_with("http://") || t.starts_with("https://") {
        t.to_string()
    } else {
        format!("https://{t}")
    }
}

fn join_url(base: &str, action: &str) -> String {
    match reqwest::Url::parse(base).and_then(|b| b.join(action)) {
        Ok(u) => u.to_string(),
        Err(_) => action.to_string(),
    }
}

/// 取标签里的某个属性值，支持双引号、单引号和不带引号三种写法。
fn attr(tag: &str, key: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = key.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut from = 0usize;
    while let Some(pos) = lower[from..].find(needle.as_str()) {
        let at = from + pos;
        let prev_ok = at == 0
            || !(bytes[at - 1].is_ascii_alphanumeric()
                || bytes[at - 1] == b'-'
                || bytes[at - 1] == b'_');
        if prev_ok {
            let rest = &lower[at + needle.len()..];
            if let Some(after_eq) = rest.trim_start().strip_prefix('=') {
                // 取值时回到原始大小写：URL 路径大小写敏感，不能返回小写副本
                let _ = after_eq;
                let eq_at = at + needle.len() + (rest.len() - rest.trim_start().len());
                let v = tag[eq_at + 1..].trim_start();
                if let Some(s) = v.strip_prefix('"') {
                    return s.split('"').next().map(|x| x.to_string());
                }
                if let Some(s) = v.strip_prefix('\'') {
                    return s.split('\'').next().map(|x| x.to_string());
                }
                let raw: String = v
                    .chars()
                    .take_while(|c| !c.is_whitespace() && *c != '>' && *c != '/')
                    .collect();
                return Some(raw);
            }
        }
        from = at + needle.len();
    }
    None
}

/// 找第一个 `<name ...>` 标签的文本（不含尖括号）。
fn first_tag<'a>(html: &'a str, name: &str) -> Option<&'a str> {
    let lower = html.to_ascii_lowercase();
    let needle = format!("<{name}");
    let start = lower.find(needle.as_str())?;
    let end = lower[start..].find('>')? + start;
    Some(&html[start..end])
}

/// 所有 input 的 (name, type, value)。
fn input_fields(html: &str) -> Vec<(String, Option<String>, Option<String>)> {
    let lower = html.to_ascii_lowercase();
    let mut out = Vec::new();
    let mut i = 0usize;
    while let Some(p) = lower[i..].find("<input") {
        let s = i + p;
        let e = match lower[s..].find('>') {
            Some(x) => s + x,
            None => break,
        };
        let tag = &html[s..e];
        let name = attr(tag, "name").unwrap_or_default();
        let ty = attr(tag, "type");
        let val = attr(tag, "value");
        if !name.is_empty() {
            out.push((name, ty, val));
        }
        i = e + 1;
    }
    out
}

fn merge_cookies(into: &mut Vec<(String, String)>, res: &reqwest::Response) {
    for v in res.headers().get_all("set-cookie").iter() {
        let Ok(s) = v.to_str() else { continue };
        let Some(first) = s.split(';').next() else {
            continue;
        };
        let Some((k, val)) = first.split_once('=') else {
            continue;
        };
        let (k, val) = (k.trim().to_string(), val.trim().to_string());
        if k.is_empty() {
            continue;
        }
        if let Some(slot) = into.iter_mut().find(|(n, _)| n == &k) {
            slot.1 = val;
        } else {
            into.push((k, val));
        }
    }
}

fn cookie_header(pairs: &[(String, String)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

/// 从返回体里挑一句人类可读的提示（JSON 的 msg/message，或 HTML 里的错误串）。
fn pick_message(body: &str) -> Option<String> {
    for key in ["msg", "message", "errorMsg", "errmsg"] {
        let needle = format!("\"{key}\"");
        if let Some(pos) = body.find(needle.as_str()) {
            let rest = &body[pos + needle.len()..];
            if let Some(c) = rest.find(':') {
                let after = rest[c + 1..].trim_start();
                if let Some(s) = after.strip_prefix('"') {
                    if let Some(end) = s.find('"') {
                        let m = s[..end].trim();
                        if !m.is_empty() {
                            return Some(m.to_string());
                        }
                    }
                }
            }
        }
    }
    None
}

// ---------------------------------------------------------------- 查单

/// 查单入参：登录三件套 + 服务单号。
pub struct TicketReq {
    pub url: String,
    pub account: String,
    pub password: String,
    pub org_code: String,
    pub login_method: String,
    pub service_no: String,
}

/// 登录后进入「IT服务支持 → 基础服务支持」，按服务单号查询，返回第一条记录的全部字段。
///
/// 全程不写死接口：首页里找该页 iframe 的地址 → 在该页里找 datagrid 的查询地址与
/// 「服务单号」输入框字段名 → 按 EasyUI 分页参数提交 → 解析 rows[0]。
/// 查单入口：默认走无头浏览器（真在页面上点）；机器上没有 Chrome/Edge 时
/// 退回 HTTP 探测（直接找列表页的 datagrid 接口）。
// ---------------------------------------------------------------- 执行登录（页面调试）

/// `POST /api/modules/liman/run`：用无头浏览器真登录一次，并把登录后的页面内容
/// （标题、地址、菜单、正文、列表页输入框、截图）一起返回，方便对着真实系统调。
/// 本机没有 Chrome/Edge 时退回 HTTP 探测版，只是看不到页面内容。
pub async fn run_api(
    State(state): State<crate::state::AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let s = |k: &str| body[k].as_str().unwrap_or_default().trim().to_owned();
    let (url, account, password, saved) = match page_credentials(&body, peer, &headers) {
        Ok(input) => input,
        Err(e) => return ApiResponse::fail(e),
    };
    let org_code = s("org_code");
    let login_method = {
        let m = s("login_method");
        if m.is_empty() {
            "lm".to_string()
        } else {
            m
        }
    };

    let login_url = normalize_url(&url);
    let headless = read_headless(&body);
    match crate::modules::liman_browser::login_probe(
        &login_url, &account, &password, &org_code, headless, saved,
    )
    .await
    {
        Ok(mut v) => {
            if saved {
                redact_profile_output(&mut v, &password);
            }
            ApiResponse::ok(v)
        }
        Err(e) => {
            let e = if saved {
                e.replace(&password, "***")
            } else {
                e
            };
            if saved || !e.contains("没找到 Chrome") {
                return ApiResponse::ok(json!({
                    "ok": false,
                    "engine": "browser",
                    "stage": "browser",
                    "message": e,
                    "steps": [],
                }));
            }
            let req = LoginReq {
                url: login_url,
                account,
                password,
                org_code,
                login_method,
            };
            let mut v = login(&state.http, req).await;
            if let Some(obj) = v.as_object_mut() {
                obj.insert("engine".into(), json!("http"));
                obj.insert(
                    "engineNote".into(),
                    json!("本机没装 Chrome/Edge，已退回 HTTP 探测；装浏览器后能看到页面内容"),
                );
            }
            ApiResponse::ok(v)
        }
    }
}

pub async fn ticket(http: &reqwest::Client, req: TicketReq) -> Value {
    ticket_opt(http, req, true, false, false).await
}

/// 页面请求可以收集截图；MCP 仍只返回结构化查询结果。
pub async fn ticket_opt(
    http: &reqwest::Client,
    req: TicketReq,
    headless: bool,
    capture_steps: bool,
    saved: bool,
) -> Value {
    if req.service_no.trim().is_empty() {
        return json!({
            "ok": false,
            "engine": "browser",
            "stage": "input",
            "message": "服务单号不能为空",
        });
    }
    let login_url = normalize_url(&req.url);
    match crate::modules::liman_browser::run(
        &login_url,
        &req.account,
        &req.password,
        &req.org_code,
        req.service_no.trim(),
        headless,
        capture_steps,
        saved,
    )
    .await
    {
        Ok(mut v) => {
            if saved {
                redact_profile_output(&mut v, &req.password);
            }
            v
        }
        Err(e) => {
            let e = if saved {
                e.replace(&req.password, "***")
            } else {
                e
            };
            if saved || !e.contains("没找到 Chrome") {
                return json!({
                    "ok": false,
                    "engine": "browser",
                    "stage": "browser",
                    "message": e,
                    "steps": [],
                });
            }
            let mut v = ticket_http(http, req).await;
            if let Some(obj) = v.as_object_mut() {
                obj.insert("engine".into(), json!("http"));
                obj.insert(
                    "engineNote".into(),
                    json!("本机没装 Chrome/Edge，已退回 HTTP 探测；装浏览器后会改成真实点击"),
                );
            }
            v
        }
    }
}

async fn ticket_http(http: &reqwest::Client, req: TicketReq) -> Value {
    let t0 = Instant::now();
    let mut steps: Vec<Value> = Vec::new();
    let no = req.service_no.trim().to_string();
    if no.is_empty() {
        return json!({
            "ok": false,
            "stage": "input",
            "message": "服务单号不能为空",
            "steps": steps,
            "elapsedMs": now_ms(t0),
        });
    }

    let (lr, mut cookies) = login_core(
        http,
        LoginReq {
            url: req.url.clone(),
            account: req.account.clone(),
            password: req.password.clone(),
            org_code: req.org_code.clone(),
            login_method: req.login_method.clone(),
        },
    )
    .await;
    let login_ok = lr.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    steps.push(json!({
        "step": "LM 账号登录",
        "ok": login_ok,
        "message": lr.get("message").cloned().unwrap_or(Value::Null),
        "ms": now_ms(t0),
    }));
    if !login_ok {
        return json!({
            "ok": false,
            "stage": "login",
            "message": "登录失败，先确认地址与账号密码",
            "login": lr,
            "steps": steps,
            "elapsedMs": now_ms(t0),
        });
    }

    let base = site_base(&req.url);
    let home_url = if req.url.to_ascii_lowercase().contains("index.html") {
        normalize_url(&req.url)
    } else {
        join_url(&base, "index.html")
    };

    // 1. 首页：找到「基础服务支持」那个 iframe
    let (st_home, home_final, home_html) = match fetch(http, &home_url, &mut cookies, None).await {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false, "stage": "home", "message": e,
                "steps": steps, "elapsedMs": now_ms(t0),
            })
        }
    };
    let frame_rel = find_frame_src(&home_html, &["BasicServiceSupports"]);
    let frame_url = match &frame_rel {
        Some(src) => join_url(&home_final, src),
        None => join_url(&base, "BasicServiceSupportsSingle.html"),
    };
    steps.push(json!({
        "step": "进入 IT服务支持 / 基础服务支持",
        "url": home_url,
        "status": st_home,
        "frameUrl": frame_url,
        "detected": frame_rel.is_some(),
        "ms": now_ms(t0),
    }));

    // 2. 列表页：取查询地址与服务单号字段
    let (st_page, page_final, page_html) =
        match fetch(http, &frame_url, &mut cookies, Some(&home_final)).await {
            Ok(v) => v,
            Err(e) => {
                return json!({
                    "ok": false, "stage": "page", "frameUrl": frame_url, "message": e,
                    "steps": steps, "elapsedMs": now_ms(t0),
                })
            }
        };
    let page_lower = page_html.to_ascii_lowercase();
    if page_lower.contains("name=\"password\"") || page_lower.contains("name='password'") {
        return json!({
            "ok": false,
            "stage": "page",
            "frameUrl": frame_url,
            "message": "列表页又跳回登录页，会话没带上（可能登录未生效或被单点登录拦截）",
            "steps": steps,
            "elapsedMs": now_ms(t0),
        });
    }

    let grid = find_grid_url(&page_html);
    let field = find_no_field(&page_html).unwrap_or_else(|| "serviceNo".to_string());
    steps.push(json!({
        "step": "解析查询表单",
        "url": frame_url,
        "status": st_page,
        "queryApi": grid,
        "serviceNoField": field,
        "ms": now_ms(t0),
    }));

    let Some(grid_rel) = grid else {
        return json!({
            "ok": false,
            "stage": "form",
            "frameUrl": frame_url,
            "message": "列表页里没找到查询接口（datagrid 的 url），这个页面可能不是普通列表页",
            "steps": steps,
            "elapsedMs": now_ms(t0),
        });
    };
    let query_url = join_url(&page_final, &grid_rel);

    // 3. 提交查询：EasyUI 分页参数 page/rows + 服务单号
    let form = vec![
        ("page".to_string(), "1".to_string()),
        ("rows".to_string(), "50".to_string()),
        (field.clone(), no.clone()),
    ];
    let mut builder = http
        .post(&query_url)
        .header("User-Agent", UA)
        .header("Referer", &page_final)
        .header("X-Requested-With", "XMLHttpRequest")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&form);
    let ck = cookie_header(&cookies);
    if !ck.is_empty() {
        builder = builder.header("Cookie", ck);
    }
    let res = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            return json!({
                "ok": false, "stage": "query", "queryUrl": query_url,
                "message": format!("提交查询失败：{e}"),
                "steps": steps, "elapsedMs": now_ms(t0),
            })
        }
    };
    let st_query = res.status().as_u16();
    merge_cookies(&mut cookies, &res);
    let body = res.text().await.unwrap_or_default();

    let (total, rows) = parse_rows(&body);
    steps.push(json!({
        "step": "查询服务单",
        "url": query_url,
        "status": st_query,
        "total": total,
        "count": rows.len(),
        "ms": now_ms(t0),
    }));

    // 查询接口不吃 POST 时退回 GET
    let (total, rows) = if rows.is_empty() && st_query >= 400 {
        let qurl = format!(
            "{}{}page=1&rows=50&{}={}",
            query_url,
            if query_url.contains('?') { "&" } else { "?" },
            field,
            urlencode(&no)
        );
        match fetch(http, &qurl, &mut cookies, Some(&page_final)).await {
            Ok((st, _, b)) => {
                let (t, r) = parse_rows(&b);
                steps.push(json!({
                    "step": "查询服务单（GET 重试）",
                    "url": qurl, "status": st, "total": t, "count": r.len(),
                    "ms": now_ms(t0),
                }));
                (t, r)
            }
            Err(_) => (total, rows),
        }
    } else {
        (total, rows)
    };

    let first = rows.first().cloned().unwrap_or(Value::Null);
    let found = !rows.is_empty();
    let message = if found {
        format!("查到服务单 {no}，已返回第一条")
    } else {
        format!("没查到服务单 {no}，接口返回 {st_query}")
    };

    json!({
        "ok": true,
        "found": found,
        "stage": "done",
        "serviceNo": no,
        "total": total,
        "count": rows.len(),
        "ticket": first,
        "queryUrl": query_url,
        "serviceNoField": field,
        "frameUrl": frame_url,
        "message": message,
        "steps": steps,
        "elapsedMs": now_ms(t0),
    })
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

async fn fetch(
    http: &reqwest::Client,
    url: &str,
    cookies: &mut Vec<(String, String)>,
    referer: Option<&str>,
) -> Result<(u16, String, String), String> {
    let mut req = http.get(url).header("User-Agent", UA);
    let ck = cookie_header(cookies);
    if !ck.is_empty() {
        req = req.header("Cookie", ck);
    }
    if let Some(r) = referer {
        req = req.header("Referer", r);
    }
    let res = req.send().await.map_err(|e| format!("请求失败：{e}"))?;
    let status = res.status().as_u16();
    let final_url = res.url().to_string();
    merge_cookies(cookies, &res);
    let body = res.text().await.unwrap_or_default();
    Ok((status, final_url, body))
}

/// 登录地址 → 站点目录，例如 `https://host/main/login.html` → `https://host/main/`。
fn site_base(raw: &str) -> String {
    let u = normalize_url(raw);
    match reqwest::Url::parse(&u) {
        Ok(p) => {
            let mut s = format!("{}://{}", p.scheme(), p.host_str().unwrap_or(""));
            if let Some(port) = p.port() {
                s.push_str(&format!(":{port}"));
            }
            let dir = p.path().rsplit_once('/').map(|(d, _)| d).unwrap_or("");
            s.push_str(&format!("{dir}/"));
            s
        }
        Err(_) => u,
    }
}

/// 首页里挑一个 src 命中关键字的 iframe（如 pagekey="BasicServiceSupportsSingle-10"）。
fn find_frame_src(html: &str, keys: &[&str]) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let keys: Vec<String> = keys.iter().map(|k| k.to_ascii_lowercase()).collect();
    let mut i = 0usize;
    while let Some(p) = lower[i..].find("<iframe") {
        let s = i + p;
        let e = lower[s..].find('>').map(|x| s + x).unwrap_or(html.len());
        let tag = &html[s..e];
        let blob = tag.to_ascii_lowercase();
        if keys.iter().any(|k| blob.contains(k.as_str())) {
            if let Some(src) = attr(tag, "src") {
                if !src.trim().is_empty() {
                    return Some(src.trim().to_string());
                }
            }
        }
        i = e.max(s + 7);
    }
    None
}

/// 页面里 datagrid 的查询地址：`url: 'x'` / `url = "x"`。
fn find_grid_url(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut hits: Vec<String> = Vec::new();
    let mut i = 0usize;
    while let Some(p) = lower[i..].find("url") {
        let at = i + p;
        i = at + 3;
        let prev_ok = at == 0 || !(bytes[at - 1].is_ascii_alphanumeric() || bytes[at - 1] == b'_');
        if !prev_ok {
            continue;
        }
        let tail = &html[at + 3..];
        let tail_l = &lower[at + 3..];
        let trimmed = tail.trim_start();
        let trimmed_l = tail_l.trim_start();
        if !(trimmed_l.starts_with(':') || trimmed_l.starts_with('=')) {
            continue;
        }
        let after = trimmed[1..].trim_start();
        let val = if let Some(x) = after.strip_prefix('\'') {
            x.split('\'').next()
        } else if let Some(x) = after.strip_prefix('"') {
            x.split('"').next()
        } else {
            None
        };
        if let Some(v) = val {
            let v = v.trim();
            if !v.is_empty() && !v.starts_with("data:") {
                hits.push(v.to_string());
            }
        }
        let _ = trimmed;
    }
    let score = |u: &str| -> usize {
        let l = u.to_ascii_lowercase();
        [
            "query", "list", "search", "task", "ticket", "grid", "page", "data",
        ]
        .iter()
        .filter(|k| l.contains(*k))
        .count()
    };
    hits.into_iter().max_by_key(|u| score(u))
}

/// 找「服务单号」输入框的字段名：先看标签文本附近的 input，再按字段名猜。
fn find_no_field(html: &str) -> Option<String> {
    for label in ["服务单号", "工单号", "单号", "服务编号"] {
        let mut from = 0usize;
        while let Some(p) = html[from..].find(label) {
            let at = from + p;
            from = at + label.len();
            let lo = at.saturating_sub(500);
            let hi = (at + 500).min(html.len());
            let win = &html[lo..hi];
            let center = at - lo;
            if let Some(name) = nearest_input_name(win, center) {
                return Some(name);
            }
        }
    }
    let names: Vec<String> = input_fields(html).into_iter().map(|(n, _, _)| n).collect();
    for n in &names {
        let l = n.to_ascii_lowercase();
        let kind = l.contains("service")
            || l.contains("ticket")
            || l.contains("order")
            || l.contains("bill");
        let id = l.contains("no") || l.contains("code") || l.contains("num") || l.contains("id");
        if kind && id {
            return Some(n.clone());
        }
    }
    for n in &names {
        let l = n.to_ascii_lowercase();
        if l.contains("no") || l.contains("code") {
            return Some(n.clone());
        }
    }
    None
}

fn nearest_input_name(win: &str, center: usize) -> Option<String> {
    let lower = win.to_ascii_lowercase();
    let mut best: Option<(usize, String)> = None;
    let mut i = 0usize;
    while let Some(p) = lower[i..].find("<input") {
        let s = i + p;
        let e = lower[s..].find('>').map(|x| s + x).unwrap_or(win.len());
        let tag = &win[s..e];
        if let Some(n) = attr(tag, "name") {
            let n = n.trim().to_string();
            if !n.is_empty() {
                let dist = if s > center { s - center } else { center - s };
                if best.as_ref().map(|(d, _)| dist < *d).unwrap_or(true) {
                    best = Some((dist, n));
                }
            }
        }
        i = e.max(s + 6);
    }
    best.map(|(_, n)| n)
}

/// 解析查询结果：EasyUI `{total, rows}`、`{data:{list}}`、顶层数组都认；
/// 不是 JSON 就按 HTML 表格取第一行（表头当字段名）。
fn parse_rows(body: &str) -> (Option<u64>, Vec<Value>) {
    let t = body.trim();
    if let Ok(v) = serde_json::from_str::<Value>(t) {
        let total = ["total", "count", "recordsTotal", "totalCount"]
            .iter()
            .find_map(|k| v.get(*k).and_then(|x| x.as_u64()))
            .or_else(|| {
                v.get("data")
                    .and_then(|d| d.get("total"))
                    .and_then(|x| x.as_u64())
            });
        if let Some(arr) = v.as_array() {
            return (total.or(Some(arr.len() as u64)), arr.clone());
        }
        let paths: Vec<Vec<&str>> = vec![
            vec!["rows"],
            vec!["data", "rows"],
            vec!["data", "list"],
            vec!["data", "records"],
            vec!["data", "data"],
            vec!["list"],
            vec!["records"],
            vec!["result", "rows"],
            vec!["result", "list"],
        ];
        for path in paths {
            let mut cur = &v;
            let mut ok = true;
            for k in &path {
                match cur.get(*k) {
                    Some(n) => cur = n,
                    None => {
                        ok = false;
                        break;
                    }
                }
            }
            if ok {
                if let Some(arr) = cur.as_array() {
                    return (total.or(Some(arr.len() as u64)), arr.clone());
                }
            }
        }
        return (total, Vec::new());
    }
    (None, html_table_rows(body))
}

fn html_table_rows(html: &str) -> Vec<Value> {
    let lower = html.to_ascii_lowercase();
    let Some(ts) = lower.find("<table") else {
        return Vec::new();
    };
    let te = lower[ts..]
        .find("</table>")
        .map(|x| ts + x)
        .unwrap_or(html.len());
    let table = &html[ts..te];
    let tlower = table.to_ascii_lowercase();
    let mut header: Vec<String> = Vec::new();
    let mut rows: Vec<Value> = Vec::new();
    let mut i = 0usize;
    while let Some(p) = tlower[i..].find("<tr") {
        let s = i + p;
        let e = tlower[s..]
            .find("</tr>")
            .map(|x| s + x)
            .unwrap_or(table.len());
        let row = &table[s..e];
        let rl = row.to_ascii_lowercase();
        if rl.contains("<th") {
            header = cells(row, "th")
                .into_iter()
                .map(|c| strip_tags(&c))
                .collect();
        } else {
            let vals: Vec<String> = cells(row, "td")
                .into_iter()
                .map(|c| strip_tags(&c))
                .collect();
            if !vals.is_empty() {
                let mut obj = serde_json::Map::new();
                for (idx, v) in vals.iter().enumerate() {
                    let key = header
                        .get(idx)
                        .filter(|h| !h.is_empty())
                        .cloned()
                        .unwrap_or_else(|| format!("col{}", idx + 1));
                    obj.insert(key, Value::String(v.clone()));
                }
                rows.push(Value::Object(obj));
                if rows.len() >= 20 {
                    break;
                }
            }
        }
        i = e.max(s + 3);
    }
    rows
}

fn cells(row: &str, tag: &str) -> Vec<String> {
    let lower = row.to_ascii_lowercase();
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut i = 0usize;
    while let Some(p) = lower[i..].find(open.as_str()) {
        let s = i + p;
        let gt = match lower[s..].find('>') {
            Some(x) => s + x,
            None => break,
        };
        let ce = lower[gt..]
            .find(close.as_str())
            .map(|x| gt + x)
            .unwrap_or(row.len());
        out.push(row[gt + 1..ce].to_string());
        i = (ce + close.len()).max(gt + 1);
        if i >= row.len() {
            break;
        }
    }
    out
}

fn strip_tags(s: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in s.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .trim()
        .to_string()
}

// ---------------------------------------------------------------- 示例系统：IT服务支持 / 基础服务支持

/// 示例首页：菜单里挂「IT服务支持 → 基础服务支持」，iframe 用真实系统的 pagekey 命名。
pub async fn demo_index() -> Html<&'static str> {
    Html(DEMO_INDEX_HTML)
}

pub async fn demo_basic_page() -> Html<&'static str> {
    Html(DEMO_BASIC_HTML)
}

/// 示例任务列表页：仿理文「任务列表 · 待我审核」结构（业务单号 + 查询 + EasyUI 表格）。
pub async fn demo_task_page() -> Html<&'static str> {
    Html(DEMO_TASK_HTML)
}

pub async fn demo_task_query(Form(f): Form<HashMap<String, String>>) -> Json<Value> {
    Json(demo_task_query_impl(&f))
}

pub async fn demo_task_query_get(
    axum::extract::Query(q): axum::extract::Query<HashMap<String, String>>,
) -> Json<Value> {
    Json(demo_task_query_impl(&q))
}

fn demo_task_query_impl(params: &HashMap<String, String>) -> Value {
    let no = params
        .get("billNo")
        .or_else(|| params.get("order_no"))
        .or_else(|| params.get("orderNo"))
        .cloned()
        .unwrap_or_default();
    let all: Vec<Value> = vec![
        json!({
            "func": "访客申请审批流程4",
            "billNo": "MPGD20260500006",
            "process": "访客申请审批流程4",
            "org": "广东理文造纸有限公司",
            "remark": "访客来访审批",
            "applicant": "李延平",
            "applyTime": "2026-12-18 09:41:22",
        }),
        json!({
            "func": "访客申请审批流程4",
            "billNo": "MPGD20260500007",
            "process": "访客申请审批流程4",
            "org": "广东理文造纸有限公司",
            "remark": "访客来访审批",
            "applicant": "张三",
            "applyTime": "2026-12-19 10:05:41",
        }),
        json!({
            "func": "办公用品领用申请",
            "billNo": "MPGD20260500010",
            "process": "办公用品领用审批",
            "org": "东莞理文造纸有限公司",
            "remark": "领用 A4 纸两箱",
            "applicant": "李延平",
            "applyTime": "2026-12-21 15:22:08",
        }),
    ];
    let rows: Vec<Value> = all
        .into_iter()
        .filter(|v| {
            if no.trim().is_empty() {
                return true;
            }
            v.get("billNo")
                .and_then(|x| x.as_str())
                .map(|s| s.contains(no.trim()))
                .unwrap_or(false)
        })
        .collect();
    json!({ "total": rows.len(), "rows": rows })
}

pub async fn demo_query_form(Form(f): Form<HashMap<String, String>>) -> Json<Value> {
    Json(demo_query(&f))
}

pub async fn demo_query_get(
    axum::extract::Query(q): axum::extract::Query<HashMap<String, String>>,
) -> Json<Value> {
    Json(demo_query(&q))
}

fn demo_query(params: &HashMap<String, String>) -> Value {
    let no = params
        .get("serviceNo")
        .or_else(|| params.get("service_no"))
        .cloned()
        .unwrap_or_default();
    let all: Vec<Value> = vec![
        json!({
            "serviceNo": "LMIT2026120001",
            "title": "打印机无法连接共享队列",
            "category": "基础服务支持 / 办公设备",
            "status": "处理中",
            "priority": "中",
            "applicant": "李延平",
            "dept": "创造力服务平台-技术飞鹰",
            "handler": "IT 值班组",
            "phone": "138****0000",
            "applyTime": "2026-12-09 09:12:41",
            "expectTime": "2026-12-11 18:00:00",
            "location": "深圳 3F-A12",
            "content": "共享打印机队列显示离线，重启电脑后仍无法连接。",
            "remark": "已派单，等待现场处理",
        }),
        json!({
            "serviceNo": "LMIT2026120002",
            "title": "邮箱附件超过 20MB 无法发送",
            "category": "基础服务支持 / 邮件",
            "status": "已完成",
            "priority": "低",
            "applicant": "李延平",
            "dept": "创造力服务平台-技术飞鹰",
            "handler": "邮箱管理员",
            "phone": "138****0000",
            "applyTime": "2026-12-05 14:33:02",
            "expectTime": "2026-12-06 12:00:00",
            "location": "深圳 3F-A12",
            "content": "附件 25MB 提示超出限制，申请临时扩容。",
            "remark": "已临时放开到 50MB",
        }),
        json!({
            "serviceNo": "LMIT2026120003",
            "title": "新增同事的域账号开通",
            "category": "基础服务支持 / 账号",
            "status": "待受理",
            "priority": "高",
            "applicant": "李延平",
            "dept": "创造力服务平台-技术飞鹰",
            "handler": "未分配",
            "phone": "138****0000",
            "applyTime": "2026-12-10 16:05:19",
            "expectTime": "2026-12-12 12:00:00",
            "location": "深圳 3F-A12",
            "content": "新同事入职，需要开通域账号、邮箱与共享盘权限。",
            "remark": "",
        }),
    ];
    let rows: Vec<Value> = all
        .into_iter()
        .filter(|v| {
            if no.trim().is_empty() {
                return true;
            }
            v.get("serviceNo")
                .and_then(|x| x.as_str())
                .map(|s| s.contains(no.trim()))
                .unwrap_or(false)
        })
        .collect();
    json!({ "total": rows.len(), "rows": rows })
}

const DEMO_INDEX_HTML: &str = r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>理文行政办公系统 · 示例首页</title>
<style>
body{margin:0;font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2329;background:#f4f6f8;display:flex;flex-direction:column;height:100vh}
.top{height:46px;background:#1A887D;color:#fff;display:flex;align-items:center;padding:0 18px;font-weight:600}
.main{display:flex;flex:1;min-height:0}
.side{width:150px;background:#fff;border-right:1px solid #dfe7e5;padding:8px 0;font-size:13px}
.side .grp{padding:8px 14px;color:#646a73}
.side .item{padding:7px 14px 7px 24px;cursor:pointer;color:#3d4b4a}
.side .item.on{background:#eef4f3;color:#1A887D;font-weight:600}
iframe{flex:1;border:0;display:block;background:#fff}
</style></head><body>
<div class="top">理文行政办公系统 · 示例</div>
<div class="main">
  <div class="side">
    <div class="grp">任务列表</div>
    <div class="item on" id="menu-task" onclick="swap('TaskList.html','menu-task')">待我审核</div>
    <div class="grp">IT服务支持</div>
    <div class="item" id="menu-basic" onclick="swap('BasicServiceSupportsSingle.html','menu-basic')">基础服务支持</div>
  </div>
  <iframe pagekey="TaskList-10" id="pageframe" frameborder="0" src="TaskList.html"></iframe>
</div>
<script>
function swap(src, id) {
  document.getElementById('pageframe').src = src;
  document.querySelectorAll('.side .item').forEach(function (el) { el.classList.remove('on'); });
  var el = document.getElementById(id); if (el) el.classList.add('on');
}
</script>
</body></html>"#;

const DEMO_TASK_HTML: &str = r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>任务列表</title>
<style>
body{margin:0;padding:14px;font:13px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2329;background:#fff}
.tabs{display:flex;gap:6px;margin-bottom:12px}
.tabs span{padding:4px 14px;border:1px solid #dcdfe6;border-radius:3px 3px 0 0;cursor:pointer;color:#646a73}
.tabs span.on{background:#eef4f3;color:#1A887D;border-color:#bcd3cf;font-weight:600}
.bar{display:flex;gap:12px;align-items:center;margin-bottom:12px;flex-wrap:wrap}
.bar label{color:#646a73}
.bar input{height:30px;width:180px;padding:0 9px;border:1px solid #dcdfe6;border-radius:4px}
.bar button{height:30px;padding:0 16px;border:0;border-radius:4px;background:#1A887D;color:#fff;cursor:pointer}
table{width:100%;border-collapse:collapse}
th,td{border:1px solid #e5e8eb;padding:7px 9px;text-align:left;font-size:12.5px}
th{background:#f5f8f8;color:#4a5553;font-weight:600}
</style></head><body>
<div class="tabs">
  <span class="on">待我审核</span><span>我已审批</span><span>我发起的</span><span>下属已审批</span>
</div>
<div class="bar">
  <label for="billNo">业务单号</label>
  <input id="billNo" name="billNo" placeholder="输入业务单号">
  <label for="applicant">提交人</label>
  <input id="applicant" placeholder="提交人">
  <button onclick="doQuery()">查询</button>
</div>
<table id="dg"><thead><tr><th>功能</th><th>业务单号</th><th>流程名称</th><th>组织</th><th>事项备注</th><th>提交人</th><th>提交日期</th></tr></thead>
<tbody id="rows"><tr><td colspan="7" style="color:#9aa3ab">点「查询」加载数据</td></tr></tbody></table>
<script>
// 真实系统这里是 EasyUI datagrid：查询地址写在 url 上，平台就是从这句里探测查询接口的。
try { if (window.jQuery) { jQuery('#dg').datagrid({ url: 'query2', pagination: true, pageSize: 20 }); } } catch (e) {}
function doQuery(){
  var no=document.getElementById('billNo').value||'';
  fetch('query2?rows=50&billNo='+encodeURIComponent(no)).then(function(r){return r.json()}).then(function(d){
    var tb=document.getElementById('rows');tb.innerHTML='';
    (d.rows||[]).forEach(function(x){
      var tr=document.createElement('tr');
      [x.func,x.billNo,x.process,x.org,x.remark,x.applicant,x.applyTime].forEach(function(v){
        var td=document.createElement('td');td.textContent=v==null?'':v;tr.appendChild(td);
      });
      tb.appendChild(tr);
    });
    if(!(d.rows||[]).length){tb.innerHTML='<tr><td colspan="7" style="color:#9aa3ab">没有数据</td></tr>';}
  });
}
</script>
</body></html>"#;

const DEMO_BASIC_HTML: &str = r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>基础服务支持</title>
<style>
body{margin:0;padding:14px;font:13px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2329;background:#fff}
.bar{display:flex;gap:12px;align-items:center;margin-bottom:12px}
.bar label{color:#646a73}
.bar input{height:30px;width:220px;padding:0 9px;border:1px solid #dcdfe6;border-radius:4px}
.bar button{height:30px;padding:0 16px;border:0;border-radius:4px;background:#1A887D;color:#fff;cursor:pointer}
table{width:100%;border-collapse:collapse}
th,td{border:1px solid #e5e8eb;padding:7px 9px;text-align:left;font-size:12.5px}
th{background:#f5f8f8;color:#4a5553;font-weight:600}
</style></head><body>
<div class="bar">
  <label for="serviceNo">服务单号</label>
  <input id="serviceNo" name="serviceNo" placeholder="输入服务单号后查询">
  <button onclick="doQuery()">查询</button>
</div>
<table id="dg"><thead><tr><th>服务单号</th><th>标题</th><th>状态</th><th>申请人</th></tr></thead>
<tbody id="rows"><tr><td colspan="4" style="color:#9aa3ab">点「查询」加载数据</td></tr></tbody></table>
<script>
// 真实系统这里是 EasyUI datagrid：查询地址写在 url 上，平台就是从这句里探测查询接口的。
try { if (window.jQuery) { jQuery('#dg').datagrid({ url: 'query', pagination: true, pageSize: 20 }); } } catch (e) {}
function doQuery(){
  var no=document.getElementById('serviceNo').value||'';
  fetch('query?rows=50&serviceNo='+encodeURIComponent(no)).then(function(r){return r.json()}).then(function(d){
    var tb=document.getElementById('rows');tb.innerHTML='';
    (d.rows||[]).forEach(function(x){
      var tr=document.createElement('tr');
      [x.serviceNo,x.title,x.status,x.applicant].forEach(function(v){
        var td=document.createElement('td');td.textContent=v==null?'':v;tr.appendChild(td);
      });
      tb.appendChild(tr);
    });
    if(!(d.rows||[]).length){tb.innerHTML='<tr><td colspan="4" style="color:#9aa3ab">没有数据</td></tr>';}
  });
}
</script>
</body></html>"#;

// ---------------------------------------------------------------- MCP 服务

fn tool_def() -> Value {
    json!({
        "name": "liman_login",
        "description": "用 LM 账号登录理文行政办公系统，返回会话 cookie 与登录结果。后续自动填写行政申请单时复用这套会话。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {
                    "type": "string",
                    "description": "登录页地址，例如 https://lmofsuat.leemanpaper.com/main/login.html"
                },
                "account": {
                    "type": "string",
                    "description": "LM 账号（登录方式固定为 LM 账号，不是域账号）"
                },
                "password": { "type": "string", "description": "登录密码" },
                "org_code": {
                    "type": "string",
                    "description": "组织编码，登录页要求选公司时填写"
                },
                "login_method": {
                    "type": "string",
                    "enum": ["lm", "domain"],
                    "default": "lm",
                    "description": "登录方式，默认 lm（LM 账号）"
                }
            },
            "required": ["url", "account", "password"]
        }
    })
}

fn ticket_tool_def() -> Value {
    json!({
        "name": "liman_ticket",
        "description": "登录理文行政办公系统后，进入「IT服务支持 → 基础服务支持」，按服务单号查询，返回第一条记录的全部字段（含标题、状态、申请人、处理人、申请时间等）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "service_no": {
                    "type": "string",
                    "description": "要查询的服务单号，例如 LMIT2026120001"
                },
                "url": {
                    "type": "string",
                    "description": "登录页地址，例如 https://lmofsuat.leemanpaper.com/main/login.html"
                },
                "account": { "type": "string", "description": "LM 账号" },
                "password": { "type": "string", "description": "登录密码" },
                "org_code": { "type": "string", "description": "组织编码，选填" },
                "login_method": {
                    "type": "string",
                    "enum": ["lm", "domain"],
                    "default": "lm",
                    "description": "登录方式，默认 lm（LM 账号）"
                }
            },
            "required": ["service_no", "url", "account", "password"]
        }
    })
}

fn workorder_tool_def() -> Value {
    json!({
        "name": "liman_work_order",
        "description": "登录理文行政办公系统后，在当前任务列表页（待我审核）的业务单号输入框填入订单号并点查询，返回查询到的第一条工单记录的全部字段（含功能、业务单号、流程名称、组织、事项备注等）。不操作其他页面。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "order_no": {
                    "type": "string",
                    "description": "要查询的订单号（业务单号），例如 MPGD20260500006"
                },
                "url": {
                    "type": "string",
                    "description": "登录页地址，例如 https://lmofsuat.leemanpaper.com/main/login.html"
                },
                "account": { "type": "string", "description": "LM 账号" },
                "password": { "type": "string", "description": "登录密码" },
                "org_code": { "type": "string", "description": "组织编码，选填" },
                "login_method": {
                    "type": "string",
                    "enum": ["lm", "domain"],
                    "default": "lm",
                    "description": "登录方式，默认 lm（LM 账号）"
                }
            },
            "required": ["order_no", "url", "account", "password"]
        }
    })
}

async fn run_work_order(args: &Value) -> Result<Value, String> {
    let s = |k: &str| {
        args.get(k)
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let order_no = {
        let a = s("order_no");
        if a.is_empty() {
            s("orderNo")
        } else {
            a
        }
    };
    let req = WorkOrderReq {
        url: s("url"),
        account: s("account"),
        password: args
            .get("password")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        org_code: s("org_code"),
        login_method: {
            let m = s("login_method");
            if m.is_empty() {
                "lm".to_string()
            } else {
                m
            }
        },
        order_no,
    };
    if req.url.is_empty()
        || req.account.is_empty()
        || req.password.is_empty()
        || req.order_no.is_empty()
    {
        return Err("order_no、url、account、password 都不能为空".into());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())?;
    let order_no = req.order_no.clone();
    let v = workorder_opt(&client, req, true, false, false).await;
    Ok(workorder_slim(&v, &order_no))
}

async fn run_ticket(args: &Value) -> Result<Value, String> {
    let s = |k: &str| {
        args.get(k)
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let service_no = {
        let a = s("service_no");
        if a.is_empty() {
            s("serviceNo")
        } else {
            a
        }
    };
    let req = TicketReq {
        url: s("url"),
        account: s("account"),
        password: args
            .get("password")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        org_code: s("org_code"),
        login_method: {
            let m = s("login_method");
            if m.is_empty() {
                "lm".to_string()
            } else {
                m
            }
        },
        service_no,
    };
    if req.url.is_empty()
        || req.account.is_empty()
        || req.password.is_empty()
        || req.service_no.is_empty()
    {
        return Err("service_no、url、account、password 都不能为空".into());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())?;
    Ok(ticket(&client, req).await)
}

/// 页面上的「查询服务单」：同一套流程，供理文提单页面直接调用。
pub async fn ticket_api(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let s = |k: &str| {
        body.get(k)
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let service_no = {
        let a = s("service_no");
        if a.is_empty() {
            s("serviceNo")
        } else {
            a
        }
    };
    let (url, account, password, saved) = match page_credentials(&body, peer, &headers) {
        Ok(input) => input,
        Err(e) => return ApiResponse::fail(e),
    };
    let req = TicketReq {
        url,
        account,
        password,
        org_code: s("org_code"),
        login_method: {
            let m = s("login_method");
            if m.is_empty() {
                "lm".to_string()
            } else {
                m
            }
        },
        service_no,
    };
    if req.url.is_empty()
        || req.account.is_empty()
        || req.password.is_empty()
        || req.service_no.is_empty()
    {
        return ApiResponse::fail("登录地址、LM 账号、密码、服务单号都不能为空");
    }
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ApiResponse::fail(format!("创建请求客户端失败：{e}"));
        }
    };
    let headless = read_headless(&body);
    ApiResponse::ok(ticket_opt(&client, req, headless, true, saved).await)
}

// ---------------------------------------------------------------- 工单查询

/// 工单查询入参：登录三件套 + 订单号（业务单号）。
pub struct WorkOrderReq {
    pub url: String,
    pub account: String,
    pub password: String,
    pub org_code: String,
    pub login_method: String,
    pub order_no: String,
}

/// 接口默认返回的精简结果：只要工单信息，不带步骤、网页 HTML 快照等诊断内容。
/// 查到：`found=true` + `ticket` 全部字段；没查到：`found=false` + 「工单不存在」。
/// 本系统页面需要展示执行过程 / 步骤截图时，传 `full=true` 才返回完整诊断。
fn workorder_slim(v: &Value, order_no: &str) -> Value {
    let ok = v["ok"].as_bool().unwrap_or(false);
    if !ok {
        return json!({
            "ok": false,
            "found": false,
            "order_no": order_no,
            "count": 0,
            "ticket": Value::Null,
            "message": v["message"].as_str().unwrap_or("查询失败"),
        });
    }
    let found = v["found"].as_bool().unwrap_or(false);
    json!({
        "ok": true,
        "found": found,
        "order_no": order_no,
        "count": if found { 1 } else { 0 },
        "ticket": if found {
            v.get("first").or_else(|| v.get("ticket")).cloned().unwrap_or(Value::Null)
        } else { Value::Null },
        "message": if found { "查询成功" } else { "工单不存在" },
    })
}

/// 页面请求可收集截图；MCP 仍只返回结构化查询结果。
pub async fn workorder_opt(
    http: &reqwest::Client,
    req: WorkOrderReq,
    headless: bool,
    capture_steps: bool,
    saved: bool,
) -> Value {
    if req.order_no.trim().is_empty() {
        return json!({
            "ok": false,
            "engine": "browser",
            "stage": "input",
            "message": "订单号不能为空",
        });
    }
    let login_url = normalize_url(&req.url);
    match crate::modules::liman_browser::run_work_order(
        &login_url,
        &req.account,
        &req.password,
        &req.org_code,
        req.order_no.trim(),
        headless,
        capture_steps,
        saved,
    )
    .await
    {
        Ok(mut v) => {
            if saved {
                redact_profile_output(&mut v, &req.password);
            }
            v
        }
        Err(e) => {
            let e = if saved {
                e.replace(&req.password, "***")
            } else {
                e
            };
            if saved || !e.contains("没找到 Chrome") {
                return json!({
                    "ok": false,
                    "engine": "browser",
                    "stage": "browser",
                    "message": e,
                    "steps": [],
                });
            }
            let mut v = workorder_http(http, req).await;
            if let Some(obj) = v.as_object_mut() {
                obj.insert("engine".into(), json!("http"));
                obj.insert(
                    "engineNote".into(),
                    json!("本机没装 Chrome/Edge，已退回 HTTP 探测；装浏览器后会改成真实点击"),
                );
            }
            v
        }
    }
}

/// 找「业务单号」输入框的字段名：先看标签文本附近的 input，再按字段名猜。
fn find_work_field(html: &str) -> Option<String> {
    for label in ["业务单号", "订单号", "工单号", "单号"] {
        let mut from = 0usize;
        while let Some(p) = html[from..].find(label) {
            let at = from + p;
            from = at + label.len();
            let lo = at.saturating_sub(500);
            let hi = (at + 500).min(html.len());
            let win = &html[lo..hi];
            let center = at - lo;
            if let Some(name) = nearest_input_name(win, center) {
                return Some(name);
            }
        }
    }
    let names: Vec<String> = input_fields(html).into_iter().map(|(n, _, _)| n).collect();
    for n in &names {
        let l = n.to_ascii_lowercase();
        let kind =
            l.contains("bill") || l.contains("order") || l.contains("ticket") || l.contains("task");
        let id = l.contains("no") || l.contains("code") || l.contains("num");
        if kind && id {
            return Some(n.clone());
        }
    }
    for n in &names {
        let l = n.to_ascii_lowercase();
        if l.contains("no") || l.contains("code") {
            return Some(n.clone());
        }
    }
    None
}

async fn workorder_http(http: &reqwest::Client, req: WorkOrderReq) -> Value {
    let t0 = Instant::now();
    let mut steps: Vec<Value> = Vec::new();
    let no = req.order_no.trim().to_string();
    if no.is_empty() {
        return json!({
            "ok": false,
            "stage": "input",
            "message": "订单号不能为空",
            "steps": steps,
            "elapsedMs": now_ms(t0),
        });
    }

    let (lr, mut cookies) = login_core(
        http,
        LoginReq {
            url: req.url.clone(),
            account: req.account.clone(),
            password: req.password.clone(),
            org_code: req.org_code.clone(),
            login_method: req.login_method.clone(),
        },
    )
    .await;
    let login_ok = lr.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    steps.push(json!({
        "step": "LM 账号登录",
        "ok": login_ok,
        "message": lr.get("message").cloned().unwrap_or(Value::Null),
        "ms": now_ms(t0),
    }));
    if !login_ok {
        return json!({
            "ok": false,
            "stage": "login",
            "message": "登录失败，先确认地址与账号密码",
            "login": lr,
            "steps": steps,
            "elapsedMs": now_ms(t0),
        });
    }

    let base = site_base(&req.url);
    let home_url = if req.url.to_ascii_lowercase().contains("index.html") {
        normalize_url(&req.url)
    } else {
        join_url(&base, "index.html")
    };

    // 1. 首页：找「任务列表」的 iframe；找不到就当任务列表在首页本身
    let (st_home, home_final, home_html) = match fetch(http, &home_url, &mut cookies, None).await {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false, "stage": "home", "message": e,
                "steps": steps, "elapsedMs": now_ms(t0),
            })
        }
    };
    let frame_rel = find_frame_src(
        &home_html,
        &[
            "TaskList", "Task", "Todo", "todo", "Audit", "Approve", "Wait",
        ],
    );
    let (frame_url, referer) = match &frame_rel {
        Some(src) => (join_url(&home_final, src), home_final.clone()),
        None => (home_final.clone(), home_url.clone()),
    };
    steps.push(json!({
        "step": "进入任务列表（待我审核）",
        "url": home_url,
        "status": st_home,
        "frameUrl": frame_url,
        "detected": frame_rel.is_some(),
        "ms": now_ms(t0),
    }));

    // 2. 列表页：取查询地址与业务单号字段
    let (st_page, page_final, page_html) =
        match fetch(http, &frame_url, &mut cookies, Some(&referer)).await {
            Ok(v) => v,
            Err(e) => {
                return json!({
                    "ok": false, "stage": "page", "frameUrl": frame_url, "message": e,
                    "steps": steps, "elapsedMs": now_ms(t0),
                })
            }
        };
    let page_lower = page_html.to_ascii_lowercase();
    if page_lower.contains("name=\"password\"") || page_lower.contains("name='password'") {
        return json!({
            "ok": false,
            "stage": "page",
            "frameUrl": frame_url,
            "message": "列表页又跳回登录页，会话没带上（可能登录未生效或被单点登录拦截）",
            "steps": steps,
            "elapsedMs": now_ms(t0),
        });
    }

    let grid = find_grid_url(&page_html);
    let field = find_work_field(&page_html).unwrap_or_else(|| "billNo".to_string());
    steps.push(json!({
        "step": "解析查询表单",
        "url": frame_url,
        "status": st_page,
        "queryApi": grid,
        "orderNoField": field,
        "ms": now_ms(t0),
    }));

    let Some(grid_rel) = grid else {
        return json!({
            "ok": false,
            "stage": "form",
            "frameUrl": frame_url,
            "message": "任务列表页里没找到查询接口（datagrid 的 url），这个页面可能不是普通列表页",
            "steps": steps,
            "elapsedMs": now_ms(t0),
        });
    };
    let query_url = join_url(&page_final, &grid_rel);

    // 3. 提交查询：EasyUI 分页参数 page/rows + 订单号
    let form = vec![
        ("page".to_string(), "1".to_string()),
        ("rows".to_string(), "50".to_string()),
        (field.clone(), no.clone()),
    ];
    let mut builder = http
        .post(&query_url)
        .header("User-Agent", UA)
        .header("Referer", &page_final)
        .header("X-Requested-With", "XMLHttpRequest")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&form);
    let ck = cookie_header(&cookies);
    if !ck.is_empty() {
        builder = builder.header("Cookie", ck);
    }
    let res = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            return json!({
                "ok": false, "stage": "query", "queryUrl": query_url,
                "message": format!("提交查询失败：{e}"),
                "steps": steps, "elapsedMs": now_ms(t0),
            })
        }
    };
    let st_query = res.status().as_u16();
    merge_cookies(&mut cookies, &res);
    let body = res.text().await.unwrap_or_default();

    let (total, rows) = parse_rows(&body);
    steps.push(json!({
        "step": "查询工单",
        "url": query_url,
        "status": st_query,
        "total": total,
        "count": rows.len(),
        "ms": now_ms(t0),
    }));

    // 查询接口不吃 POST 时退回 GET
    let (total, rows) = if rows.is_empty() && st_query >= 400 {
        let qurl = format!(
            "{}{}page=1&rows=50&{}={}",
            query_url,
            if query_url.contains('?') { "&" } else { "?" },
            field,
            urlencode(&no)
        );
        match fetch(http, &qurl, &mut cookies, Some(&page_final)).await {
            Ok((st, _, b)) => {
                let (t, r) = parse_rows(&b);
                steps.push(json!({
                    "step": "查询工单（GET 重试）",
                    "url": qurl, "status": st, "total": t, "count": r.len(),
                    "ms": now_ms(t0),
                }));
                (t, r)
            }
            Err(_) => (total, rows),
        }
    } else {
        (total, rows)
    };

    let rows: Vec<Value> = rows.into_iter().take(1).collect();
    let found = !rows.is_empty();
    let count = rows.len();
    let message = if found {
        format!("查到订单号 {no} 的工单，已取第一条")
    } else {
        format!("没查到订单号 {no}，接口返回 {st_query}")
    };

    json!({
        "ok": true,
        "found": found,
        "stage": "done",
        "orderNo": no,
        "total": total.unwrap_or(count as u64),
        "count": count,
        "rows": rows,
        "columns": rows.first().and_then(|r| r.as_object()).map(|o| o.keys().cloned().collect::<Vec<_>>()).unwrap_or_default(),
        "queryUrl": query_url,
        "orderNoField": field,
        "frameUrl": frame_url,
        "message": message,
        "steps": steps,
        "elapsedMs": now_ms(t0),
    })
}

/// 页面上的「工单查询」：同一套流程，供理文提单页面直接调用。
pub async fn workorder_api(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let s = |k: &str| {
        body.get(k)
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let order_no = {
        let a = s("order_no");
        if a.is_empty() {
            s("orderNo")
        } else {
            a
        }
    };
    let (url, account, password, saved) = match page_credentials(&body, peer, &headers) {
        Ok(input) => input,
        Err(e) => return ApiResponse::fail(e),
    };
    let req = WorkOrderReq {
        url,
        account,
        password,
        org_code: s("org_code"),
        login_method: {
            let m = s("login_method");
            if m.is_empty() {
                "lm".to_string()
            } else {
                m
            }
        },
        order_no,
    };
    if req.url.is_empty()
        || req.account.is_empty()
        || req.password.is_empty()
        || req.order_no.is_empty()
    {
        return ApiResponse::fail("登录地址、LM 账号、密码、订单号都不能为空");
    }
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ApiResponse::fail(format!("创建请求客户端失败：{e}"));
        }
    };
    let headless = read_headless(&body);
    // 接口默认只返回工单信息（查到给字段 / 查不到提示工单不存在）；
    // 本系统页面要展示执行记录与步骤截图时传 full=true，保留完整诊断与过程数据。
    let full = body["full"].as_bool() == Some(true);
    let order_no = req.order_no.clone();
    let v = workorder_opt(&client, req, headless, true, saved).await;
    if full {
        ApiResponse::ok(v)
    } else {
        ApiResponse::ok(workorder_slim(&v, &order_no))
    }
}

async fn run_login(args: &Value) -> Result<Value, String> {
    let s = |k: &str| {
        args.get(k)
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let req = LoginReq {
        url: s("url"),
        account: s("account"),
        password: args
            .get("password")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        org_code: s("org_code"),
        login_method: {
            let m = s("login_method");
            if m.is_empty() {
                "lm".to_string()
            } else {
                m
            }
        },
    };
    if req.url.is_empty() || req.account.is_empty() || req.password.is_empty() {
        return Err("url、account、password 都不能为空".into());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    Ok(login(&client, req).await)
}

/// MCP 端点：JSON-RPC 2.0，支持 initialize / tools/list / tools/call / ping。
pub async fn mcp(Json(req): Json<Value>) -> Json<Value> {
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let method = req.get("method").and_then(|x| x.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    let out: Result<Value, String> = match method {
        "initialize" => Ok(json!({
            "protocolVersion": "2025-06-18",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "liman", "version": "0.1.0" },
            "instructions": "理文提单：liman_login 用 LM 账号登录理文行政办公系统，返回会话 cookie；liman_ticket 走完「IT服务支持 → 基础服务支持」，按服务单号查回第一条记录的全部字段；liman_work_order 在登录后的当前任务列表页按订单号（业务单号）查询，取回第一条工单记录的全部字段。"
        })),
        "tools/list" => {
            Ok(json!({ "tools": [tool_def(), ticket_tool_def(), workorder_tool_def()] }))
        }
        "ping" => Ok(json!({})),
        "tools/call" => {
            let name = params.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if name == "liman_work_order" {
                let result = match run_work_order(&args).await {
                    Ok(v) => {
                        let failed = !v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
                        json!({
                            "content": [{ "type": "text", "text": v.to_string() }],
                            "isError": failed
                        })
                    }
                    Err(e) => json!({
                        "content": [{ "type": "text", "text": e }],
                        "isError": true
                    }),
                };
                return Json(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
            }
            if name == "liman_ticket" {
                let result = match run_ticket(&args).await {
                    Ok(v) => {
                        let failed = !v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
                        json!({
                            "content": [{ "type": "text", "text": v.to_string() }],
                            "isError": failed
                        })
                    }
                    Err(e) => json!({
                        "content": [{ "type": "text", "text": e }],
                        "isError": true
                    }),
                };
                return Json(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
            }
            if name != "liman_login" {
                Err(format!("未知工具：{name}"))
            } else {
                match run_login(&args).await {
                    Ok(v) => {
                        let failed = !v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
                        Ok(json!({
                            "content": [{ "type": "text", "text": v.to_string() }],
                            "isError": failed
                        }))
                    }
                    Err(e) => Ok(json!({
                        "content": [{ "type": "text", "text": e }],
                        "isError": true
                    })),
                }
            }
        }
        other => Err(format!("不支持的方法：{other}")),
    };

    let body = match out {
        Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
        Err(m) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": m }
        }),
    };
    Json(body)
}

// ---------------------------------------------------------------- 示例登录页

/// 示例登录页：仿理文登录页结构，提交到本模块的演示端点。
/// 真实系统接进来后，把地址换成正式登录页即可，解析与提交逻辑通用。
pub async fn demo_page() -> Html<&'static str> {
    Html(DEMO_LOGIN_HTML)
}

pub async fn demo_login(Form(form): Form<HashMap<String, String>>) -> Html<String> {
    let account = form.get("username").cloned().unwrap_or_default();
    let has_pwd = form
        .get("password")
        .map(|p| !p.trim().is_empty())
        .unwrap_or(false);
    let method = form
        .get("loginMethod")
        .map(|v| {
            if v == "true" {
                "域账号"
            } else {
                "LM 账号"
            }
        })
        .unwrap_or("未提交");
    let org = form.get("orgCode").cloned().unwrap_or_default();
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();

    let body = if account.trim().is_empty() || !has_pwd {
        format!(
            r#"<div class="card fail"><div class="t">登录失败（示例）</div>
            <div class="l">没收到账号或密码，字段名应为 <code>username</code> / <code>password</code>。</div>
            <div class="l">实际收到：<code>{}</code></div></div>"#,
            escape(&form.keys().cloned().collect::<Vec<_>>().join(", "))
        )
    } else {
        format!(
            r#"<div class="card ok"><div class="t">登录成功（示例）</div>
            <div class="l">账号：<b>{account}</b></div>
            <div class="l">登录方式：<b>{method}</b></div>
            <div class="l">组织编码：<b>{org}</b></div>
            <div class="l">密码：已收到（长度 {}）</div>
            <div class="l">时间：{now}</div>
            <div class="m">这是理文提单模块的演示端点，用来验证「自动填入账号密码并提交」这条链路。真实系统接入后换地址即可。</div></div>"#,
            form.get("password").map(|p| p.chars().count()).unwrap_or(0),
            org = if org.trim().is_empty() {
                "未填".to_string()
            } else {
                escape(&org)
            },
            method = method,
            account = escape(&account),
            now = now
        )
    };
    // 登录成功后自动进首页，和真实系统一样，方便浏览器流程接着点菜单
    let auto_refresh = if body.contains("card ok") {
        r#"<meta http-equiv="refresh" content="2;url=index.html">"#
    } else {
        ""
    };
    Html(format!(
        r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">{auto_refresh}
<title>理文提单 · 登录结果</title>
<style>
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#f3f6f5;font:14px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2329}}
.card{{background:#fff;border-radius:10px;padding:26px 30px;min-width:380px;box-shadow:0 8px 30px rgba(26,136,125,.12);
border-top:3px solid #1A887D}}
.card.fail{{border-top-color:#d83931}}
.t{{font-size:18px;font-weight:700;color:#1A887D;margin-bottom:14px}}
.card.fail .t{{color:#d83931}}
.l{{margin:6px 0}}.m{{margin-top:14px;font-size:12.5px;color:#8f959e}}
code{{background:#f5f6f7;padding:1px 5px;border-radius:4px;font-size:12.5px}}
</style></head><body>{body}</body></html>"#,
        auto_refresh = auto_refresh
    ))
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

const DEMO_LOGIN_HTML: &str = r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>理文行政办公系统 · 示例登录页</title>
<style>
* { box-sizing: border-box; }
body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
  background:linear-gradient(135deg,#e8f3f1 0%,#f6f8f8 100%);
  font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif; color:#1f2329; }
.panel { width:400px; background:#fff; border-radius:8px; padding:30px 36px 26px;
  box-shadow:0 12px 40px rgba(26,136,125,.16); border-top:4px solid #1A887D; }
.sys { font-size:26px; font-weight:700; color:#1A887D; }
.sys-en { font-size:13px; color:#1A887D; opacity:.8; margin:2px 0 22px; }
label.f { display:block; margin-bottom:14px; }
label.f span { display:block; font-size:12.5px; color:#646a73; margin-bottom:5px; }
label.f input { width:100%; height:36px; padding:0 10px; border:1px solid #dcdfe6; border-radius:5px; font-size:14px; }
label.f input:focus { outline:none; border-color:#1A887D; box-shadow:0 0 0 2px rgba(26,136,125,.12); }
.method { display:flex; gap:22px; margin:6px 0 18px; font-size:13.5px; color:#374151; }
.method label { display:flex; align-items:center; gap:6px; cursor:pointer; }
.method input { accent-color:#1A887D; }
.ops { display:flex; gap:10px; }
.ops button { flex:1; height:38px; border-radius:6px; border:1px solid #1A887D; background:#1A887D;
  color:#fff; font-size:14px; cursor:pointer; }
.ops button.ghost { background:#fff; color:#1A887D; }
.note { margin-top:16px; font-size:12px; color:#9aa3ab; line-height:1.6; }
</style>
</head>
<body>
<div class="panel">
  <div class="sys">理文行政办公系统</div>
  <div class="sys-en">Lee &amp; Man Office Suite</div>

  <form id="fmLogin" method="post" action="login">
    <label class="f"><span>用户名</span>
      <input id="username" name="username" autocomplete="username" required>
    </label>
    <label class="f"><span>密码</span>
      <input id="password" name="password" type="password" autocomplete="current-password" required>
    </label>
    <label class="f"><span>组织编码</span>
      <input id="orgCode" name="orgCode" placeholder="选填">
    </label>

    <div class="method">
      <label><input type="radio" name="loginMethod" value="true"> 域账号</label>
      <label><input type="radio" name="loginMethod" value="false" checked> LM账号</label>
    </div>

    <div class="ops">
      <button type="submit">登录</button>
      <button type="reset" class="ghost">重置</button>
    </div>
  </form>

  <div class="note">示例登录页：结构与理文行政办公系统一致（username / password / orgCode / loginMethod）。后台自动登录会把账号、密码按 LM 账号方式填进这里并提交。正式接入时换成真实登录页地址即可。</div>
</div>
</body>
</html>"#;
