//! 祝福卡片：入职 / 生日 / 入职周年的可配置卡片与批量发送。
//!
//! 分工刻意做成「前端渲染、后端只发」：
//! - 配置（场景开关、卡片 JSON 模板、成员名册、自动发送时间）落盘到 `platform_data/blessing_config.json`；
//! - 卡片在页面上按 JSON 实时渲染，所见即所得，发送的也正是页面上看到的那份 JSON；
//! - 密钥不进配置也不落盘：发送时由前端用凭证管理里的内存密钥换 token 再带上来。

use async_trait::async_trait;
use serde_json::{json, Value};
use std::path::PathBuf;

use super::{ModuleContext, ModuleError, ModuleMeta, WorkModule};

const DEFAULT_BASE: &str = "https://open.feishu.cn";

pub struct BlessingModule;

impl BlessingModule {
    pub fn new() -> Self {
        Self
    }
}

/// 数据目录：可执行文件同目录的 `platform_data`，不可写时回退 `~/.platform`。
/// 与文件查看的断点目录保持同一套约定。
/// 数据目录（exe 同级的 platform_data），供启动时做明文→密文迁移
pub fn storage_dir() -> PathBuf {
    data_dir()
}

fn data_dir() -> PathBuf {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let cwd = std::env::current_dir().ok().filter(|p| p.is_dir());
    let dir = exe_dir
        .or(cwd)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".platform_data");
    if std::fs::create_dir_all(&dir).is_ok() {
        return dir;
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".platform")
}

fn config_path() -> PathBuf {
    data_dir().join("blessing_config.json")
}

pub fn load_config() -> Value {
    let cfg = crate::secure_store::read_json(&config_path()).unwrap_or_else(default_config);
    let mut v = migrate(cfg);
    // 卡片模板以 data 目录的 blessing_templates.json 为准：配置里的 templates 只是首次种子，
    // 用户在页面上保存后改的是这个文件，重启也还在。
    v["templates"] = templates();
    v
}

/// v1 → v2：补节日场景、成员工号与新版模板（入职卡副行、工号宫格）。
/// 已有配置只升级结构，身份/自动发送等用户设置保持不变。
fn migrate(mut v: Value) -> Value {
    let ver = v.get("version").and_then(|x| x.as_i64()).unwrap_or(1);
    if ver >= 2 {
        return v;
    }
    let def = default_config();
    v["version"] = json!(2);
    for key in ["templates", "scenes", "roster", "festival"] {
        if let Some(val) = def.get(key) {
            v[key] = val.clone();
        }
    }
    let _ = save_config(&v);
    v
}

pub fn save_config(v: &Value) -> Result<(), String> {
    let dir = data_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if crate::secure_store::write_json(&config_path(), v) {
        Ok(())
    } else {
        Err("写入配置失败".to_string())
    }
}

/// 内置卡片模板：四类场景 × 本人版 / 上级版，编译进二进制，作为首次默认与「恢复默认」的来源。
fn builtin_templates() -> Value {
    serde_json::from_str(include_str!("blessing_templates.json")).unwrap_or_else(|_| json!({}))
}

fn templates_path() -> PathBuf {
    data_dir().join("blessing_templates.json")
}

pub fn templates_path_display() -> String {
    templates_path().display().to_string()
}

/// 当前生效的模板：优先读 data 目录里的模板文件（可在页面上编辑保存），
/// 首次运行或文件损坏时用内置模板并立刻落盘一份，用户能看到也改得动。
pub fn templates() -> Value {
    if let Some(v) = crate::secure_store::read_json(&templates_path()) {
        if v.as_object().map(|o| !o.is_empty()).unwrap_or(false) {
            return v;
        }
    }
    let builtin = builtin_templates();
    let _ = save_templates(&builtin);
    builtin
}

pub fn save_templates(v: &Value) -> Result<(), String> {
    let dir = data_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if crate::secure_store::write_json(&templates_path(), v) {
        Ok(())
    } else {
        Err("写入模板失败".to_string())
    }
}

/// 保存一张卡片模板（scene + self/leader），整份写回 data 目录的模板文件。
pub fn save_template(scene: &str, target: &str, card: &Value) -> Result<Value, String> {
    if scene.trim().is_empty() {
        return Err("场景不能为空".to_string());
    }
    if !matches!(target, "self" | "leader") {
        return Err("类别只能是 self 或 leader".to_string());
    }
    if !card.is_object() {
        return Err("卡片 JSON 必须是一个对象".to_string());
    }
    let mut all = templates();
    if !all[scene].is_object() {
        all[scene] = json!({});
    }
    all[scene][target] = card.clone();
    save_templates(&all)?;
    Ok(json!({
        "scene": scene,
        "target": target,
        "path": templates_path_display(),
    }))
}

/// 「恢复默认模板」用的内置模板。
pub fn default_templates() -> Value {
    builtin_templates()
}

/// 首次使用的默认配置：名册按「今天」生成，保证打开页面就能看到三类待发事件。
fn default_config() -> Value {
    let today = chrono::Local::now().date_naive();
    let mmdd = today.format("%m-%d").to_string();
    let today_s = today.format("%Y-%m-%d").to_string();
    let onboard = today_s.clone();
    let years3 = (today - chrono::Duration::days(365 * 3 + 1))
        .format("%Y-%m-%d")
        .to_string();

    json!({
        "version": 2,
        "auto": { "enabled": false, "time": "09:30", "lastRun": "" },
        "identity": { "mode": "app", "credId": "", "appId": "" },
        "scenes": {
            "onboard": { "enabled": true, "toLeader": true, "yearsMin": 0 },
            "birthday": { "enabled": true, "toLeader": true, "yearsMin": 0 },
            "festival": { "enabled": true, "toLeader": false, "yearsMin": 0 },
            "anniversary": { "enabled": true, "toLeader": false, "yearsMin": 1 }
        },
        "festival": { "name": "冬至", "chatId": "oc_demo_all", "chatName": "技术飞鹰全员群", "members": 42 },
        "birthdayKey": "",
        "roster": [
            { "id": "m1", "name": "李思远", "empNo": "FE-2026-0912", "openId": "ou_demo_new", "joinDate": onboard, "birthday": "1998-07-18",
              "leader": "王大力", "leaderOpenId": "ou_demo_leader1", "dept": "技术飞鹰" },
            { "id": "m2", "name": "张小明", "empNo": "FE-2021-0331", "openId": "ou_demo_birth", "joinDate": "2022-09-01", "birthday": format!("1995-{mmdd}"),
              "leader": "刘淇", "leaderOpenId": "ou_demo_leader2", "dept": "创造力服务平台" },
            { "id": "m3", "name": "赵晓", "empNo": "FE-2023-0520", "openId": "ou_demo_anniv", "joinDate": years3, "birthday": "1994-03-21",
              "leader": "刘淇", "leaderOpenId": "ou_demo_leader2", "dept": "创造力服务平台" }
        ],
        "templates": templates(),
    })
}

// ---------------- 发送历史与撤回 ----------------

fn history_path() -> PathBuf {
    data_dir().join("blessing_history.json")
}

fn history_read() -> Vec<Value> {
    crate::secure_store::read_json(&history_path())
        .and_then(|v| serde_json::from_value::<Vec<Value>>(v).ok())
        .unwrap_or_default()
}

fn history_write(items: &[Value]) {
    let v = json!(items);
    let _ = crate::secure_store::write_json(&history_path(), &v);
}

#[allow(clippy::too_many_arguments)]
fn history_record(
    scene: &str,
    to: &str,
    name: &str,
    title: &str,
    identity: &str,
    app_id: &str,
    message_id: &str,
    receive_id: &str,
    status: &str,
    message: &str,
    card: &Value,
) -> Value {
    let now = chrono::Local::now();
    json!({
        "t": now.timestamp_millis(),
        "time": now.format("%Y-%m-%d %H:%M:%S").to_string(),
        "message_id": message_id,
        "receive_id": receive_id,
        "scene": scene,
        "to": to,
        "name": name,
        "title": title,
        "identity": identity,
        "appId": app_id,
        "status": status,
        "message": message,
        "card": card,
    })
}

fn append_history(rec: Value) {
    let mut list = history_read();
    list.insert(0, rec);
    list.truncate(200);
    history_write(&list);
}

// ---------------- 通讯录：部门 / 成员 / 生日 ----------------

/// 取 tenant_access_token：走全局缓存，快到期自动换新并落盘（见 token_cache 模块）。
pub async fn tenant_token(ctx: &ModuleContext, app_id: &str) -> Result<String, ModuleError> {
    let app_id = app_id.trim();
    if app_id.is_empty() {
        return Err(ModuleError::InvalidInput("缺少 app_id".to_string()));
    }
    match crate::credentials::direct_token("", app_id) {
        // 直接录的 TAT/UAT 凭证：不换、不刷新
        Ok(Some((tok, _exp))) => return Ok(tok),
        Ok(None) => {}
        Err(msg) => return Err(ModuleError::InvalidInput(msg)),
    }
    let secret = crate::credentials::secret_for(app_id).ok_or_else(|| {
        ModuleError::InvalidInput("这个凭证还没有保存密钥，请到「凭证管理」填写".to_string())
    })?;
    crate::token_cache::tenant_token(&ctx.http, app_id, &secret, &open_base())
        .await
        .map(|t| t.token)
        .map_err(ModuleError::InvalidInput)
}

fn open_base() -> String {
    std::env::var("FEISHU_OPEN_BASE")
        .unwrap_or_else(|_| DEFAULT_BASE.to_string())
        .trim_end_matches('/')
        .to_string()
}

/// 带 code 校验的 GET，错误信息里带上飞书的 msg，便于页面直接展示原因。
async fn api_get(ctx: &ModuleContext, token: &str, url: &str) -> Result<Value, ModuleError> {
    let Some((_status, text)) =
        crate::api_log::send("通讯录", ctx.http.get(url).bearer_auth(token), None).await
    else {
        return Err(ModuleError::InvalidInput("请求失败：网络异常".to_string()));
    };
    let v: Value = serde_json::from_str(&text).unwrap_or(json!({}));
    let code = v.get("code").and_then(|x| x.as_i64()).unwrap_or(-1);
    if code != 0 {
        return Err(ModuleError::InvalidInput(format!(
            "飞书返回错误 code {code}：{}",
            v.get("msg")
                .and_then(|x| x.as_str())
                .unwrap_or("（无描述）")
        )));
    }
    Ok(v)
}

/// 部门列表（全量、含层级），节日祝福选目标用；本地缓存，跟随人员变动刷新。
pub async fn org_departments(ctx: &ModuleContext, app_id: &str) -> Result<Value, ModuleError> {
    if let Some(items) = cached_depts(app_id) {
        let total = items.len();
        return Ok(json!({ "items": items, "total": total, "cached": true }));
    }
    sync_departments(ctx, app_id).await
}

fn depts_path() -> PathBuf {
    data_dir().join("blessing_depts.json")
}

fn cached_depts(app_id: &str) -> Option<Vec<Value>> {
    let v: Value = crate::secure_store::read_json(&depts_path())?;
    if v.get("appId").and_then(|x| x.as_str()).unwrap_or("") != app_id.trim() {
        return None;
    }
    let items = v.get("items").and_then(|x| x.as_array()).cloned()?;
    if items.is_empty() {
        return None;
    }
    Some(items)
}

fn save_depts(app_id: &str, items: &[Value]) {
    let v = json!({
        "ts": chrono::Local::now().timestamp_millis(),
        "appId": app_id.trim(),
        "items": items,
    });
    let _ = crate::secure_store::write_json(&depts_path(), &v);
}

/// 从飞书全量拉部门（含子部门与层级），落缓存。
pub async fn sync_departments(ctx: &ModuleContext, app_id: &str) -> Result<Value, ModuleError> {
    let token = tenant_token(ctx, app_id).await?;
    let base = open_base();
    let mut items: Vec<Value> = Vec::new();
    let mut page = String::new();
    let mut pages = 0;
    loop {
        pages += 1;
        if pages > 40 {
            break;
        }
        let mut url = format!(
            "{base}/open-apis/contact/v3/departments?parent_department_id=0&fetch_child=true&page_size=50&department_id_type=open_department_id&user_id_type=open_id"
        );
        if !page.is_empty() {
            url.push_str(&format!("&page_token={page}"));
        }
        let v = api_get(ctx, &token, &url).await?;
        for d in v
            .pointer("/data/items")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default()
        {
            let id = d
                .get("open_department_id")
                .or_else(|| d.get("department_id"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            if id.is_empty() {
                continue;
            }
            items.push(json!({
                "id": id,
                "name": d.get("name").and_then(|x| x.as_str()).unwrap_or(""),
                "parentId": d.get("parent_department_id").and_then(|x| x.as_str()).unwrap_or(""),
                "members": d.get("member_count").and_then(|x| x.as_i64()).unwrap_or(0),
            }));
        }
        page = v
            .pointer("/data/page_token")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let more = v
            .pointer("/data/has_more")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        if !more || page.is_empty() {
            break;
        }
    }
    // 根部门在最前，其余按名称排
    items.sort_by(|a, b| {
        let a_root = a.get("id").and_then(|x| x.as_str()).unwrap_or("") == "0";
        let b_root = b.get("id").and_then(|x| x.as_str()).unwrap_or("") == "0";
        if a_root != b_root {
            return if a_root {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        a.get("name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .cmp(b.get("name").and_then(|x| x.as_str()).unwrap_or(""))
    });
    save_depts(app_id, &items);
    Ok(json!({ "items": items, "total": items.len(), "cached": false }))
}

/// 某个部门（含所有子部门）的成员：从成员名单缓存里按 deptIds 过滤，不额外打飞书。
pub async fn dept_members_from_cache(
    ctx: &ModuleContext,
    app_id: &str,
    dept_id: &str,
) -> Result<Value, ModuleError> {
    let dept_id = dept_id.trim();
    if dept_id.is_empty() {
        return Err(ModuleError::InvalidInput("缺少 dept_id".to_string()));
    }
    let depts = match cached_depts(app_id) {
        Some(d) => d,
        None => sync_departments(ctx, app_id)
            .await?
            .get("items")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default(),
    };
    // 递归收集「本部门 + 所有下级部门」
    let mut ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    ids.insert(dept_id.to_string());
    let mut changed = true;
    while changed {
        changed = false;
        for d in depts.iter() {
            let id = d.get("id").and_then(|x| x.as_str()).unwrap_or("");
            let pid = d.get("parentId").and_then(|x| x.as_str()).unwrap_or("");
            if id.is_empty() || ids.contains(id) {
                continue;
            }
            if ids.contains(pid) {
                ids.insert(id.to_string());
                changed = true;
            }
        }
    }
    let users = members_cache(app_id);
    let out: Vec<Value> = users
        .iter()
        .filter(|u| {
            u.get("deptIds")
                .and_then(|x| x.as_array())
                .map(|arr| arr.iter().any(|d| d.as_str().map(|s| ids.contains(s)).unwrap_or(false)))
                .unwrap_or(false)
        })
        .map(|u| json!({ "openId": u.get("openId"), "name": u.get("name"), "avatar": u.get("avatar") }))
        .collect();
    Ok(json!({ "items": out, "total": out.len() }))
}

/// 通讯录「用户组」列表：节日祝福选目标用（只读名称与人数，成员按需展开）。
pub async fn org_user_groups(ctx: &ModuleContext, app_id: &str) -> Result<Value, ModuleError> {
    // 优先读本地缓存：用户组列表只在入职 / 离职刷新通讯录时一起更新
    if let Some(items) = cached_user_groups(app_id) {
        let total = items.len();
        return Ok(json!({ "items": items, "total": total, "cached": true }));
    }
    sync_user_groups(ctx, app_id).await
}

fn user_groups_path() -> PathBuf {
    data_dir().join("blessing_user_groups.json")
}

fn cached_user_groups(app_id: &str) -> Option<Vec<Value>> {
    let v: Value = crate::secure_store::read_json(&user_groups_path())?;
    if v.get("appId").and_then(|x| x.as_str()).unwrap_or("") != app_id.trim() {
        return None;
    }
    let items = v.get("items").and_then(|x| x.as_array()).cloned()?;
    if items.is_empty() {
        return None;
    }
    Some(items)
}

fn save_user_groups(app_id: &str, items: &[Value]) {
    let v = json!({
        "ts": chrono::Local::now().timestamp_millis(),
        "appId": app_id.trim(),
        "items": items,
    });
    let _ = crate::secure_store::write_json(&user_groups_path(), &v);
}

/// 强制从飞书重拉用户组列表并落缓存。
pub async fn sync_user_groups(ctx: &ModuleContext, app_id: &str) -> Result<Value, ModuleError> {
    let token = tenant_token(ctx, app_id).await?;
    let base = open_base();
    let mut items: Vec<Value> = Vec::new();
    let mut page = String::new();
    let mut pages = 0;
    loop {
        pages += 1;
        if pages > 30 {
            break;
        }
        let mut url = format!("{base}/open-apis/contact/v3/user_groups?page_size=100");
        if !page.is_empty() {
            url.push_str(&format!("&page_token={page}"));
        }
        let v = api_get(ctx, &token, &url).await?;
        for g in v
            .pointer("/data/items")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default()
        {
            let id = g
                .get("user_group_id")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            if id.is_empty() {
                continue;
            }
            items.push(json!({
                "id": id,
                "name": g.get("name").and_then(|x| x.as_str()).unwrap_or(""),
                "members": g.get("member_count").and_then(|x| x.as_i64()).unwrap_or(0),
                "type": g.get("type").and_then(|x| x.as_i64()).unwrap_or(1),
            }));
        }
        page = v
            .pointer("/data/page_token")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let more = v
            .pointer("/data/has_more")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        if !more || page.is_empty() {
            break;
        }
    }
    items.sort_by(|a, b| {
        a.get("name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .cmp(b.get("name").and_then(|x| x.as_str()).unwrap_or(""))
    });
    save_user_groups(app_id, &items);
    Ok(json!({ "items": items, "total": items.len(), "cached": false }))
}

/// 某个用户组的成员（选完组后展开成人员名单）。
pub async fn user_group_members(
    ctx: &ModuleContext,
    app_id: &str,
    group_id: &str,
) -> Result<Value, ModuleError> {
    let group_id = group_id.trim();
    if group_id.is_empty() {
        return Err(ModuleError::InvalidInput("缺少 group_id".to_string()));
    }
    let token = tenant_token(ctx, app_id).await?;
    let base = open_base();
    let mut items: Vec<Value> = Vec::new();
    let mut page = String::new();
    let mut pages = 0;
    loop {
        pages += 1;
        if pages > 40 {
            break;
        }
        let mut url = format!(
            "{base}/open-apis/contact/v3/user_groups/{group_id}/members?page_size=50&member_id_type=open_id&department_id_type=open_department_id"
        );
        if !page.is_empty() {
            url.push_str(&format!("&page_token={page}"));
        }
        let v = api_get(ctx, &token, &url).await?;
        for u in v
            .pointer("/data/items")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default()
        {
            if let Some(item) = user_item(&u) {
                items.push(json!({ "openId": item["openId"], "name": item["name"], "avatar": item["avatar"], "deptName": item["deptName"] }));
            }
        }
        page = v
            .pointer("/data/page_token")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let more = v
            .pointer("/data/has_more")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        if !more || page.is_empty() {
            break;
        }
    }
    Ok(json!({ "items": items, "total": items.len() }))
}

// ---------------- 读取进度（给页面显示“正在读取第 X/Y 个部门”） ----------------

static PG_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static PG_STAGE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0); // 0 空闲 1 部门名单 2 生日
static PG_DONE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static PG_TOTAL: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static PG_USERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn set_progress(stage: usize, done: usize, total: usize, users: usize) {
    use std::sync::atomic::Ordering;
    PG_STAGE.store(stage, Ordering::Relaxed);
    PG_DONE.store(done, Ordering::Relaxed);
    PG_TOTAL.store(total, Ordering::Relaxed);
    PG_USERS.store(users, Ordering::Relaxed);
}

fn progress_begin(stage: usize, total: usize) {
    use std::sync::atomic::Ordering;
    PG_ACTIVE.store(true, Ordering::Relaxed);
    set_progress(stage, 0, total, 0);
}

fn progress_end() {
    use std::sync::atomic::Ordering;
    PG_ACTIVE.store(false, Ordering::Relaxed);
    set_progress(0, 0, 0, 0);
}

/// 页面轮询这个接口显示进度
pub fn org_progress() -> Value {
    use std::sync::atomic::Ordering;
    let stage = PG_STAGE.load(Ordering::Relaxed);
    json!({
        "active": PG_ACTIVE.load(Ordering::Relaxed),
        "stage": match stage { 1 => "members", 2 => "birthday", _ => "" },
        "done": PG_DONE.load(Ordering::Relaxed),
        "total": PG_TOTAL.load(Ordering::Relaxed),
        "users": PG_USERS.load(Ordering::Relaxed),
    })
}

/// 页面显示的刷新策略：通讯录只在「检测到新同事入职 / 离职」时重拉，这里回该凭证的上次更新时间与人数。
pub fn org_meta(app_id: &str) -> Value {
    let now = chrono::Local::now().timestamp_millis();
    let app = if app_id.trim().is_empty() {
        crate::credentials::saved_brief()
            .into_iter()
            .next()
            .map(|(_id, _name, a)| a)
            .unwrap_or_default()
    } else {
        app_id.trim().to_string()
    };
    let members = if app.is_empty() {
        None
    } else {
        crate::secure_store::read_json(&members_cache_path(&app))
    };
    let birthdays = crate::secure_store::read_json(&birthdays_path());
    let m_ts = members
        .as_ref()
        .and_then(|v| v.get("ts"))
        .and_then(|x| x.as_i64());
    let b_ts = birthdays
        .as_ref()
        .and_then(|v| v.get("ts"))
        .and_then(|x| x.as_i64());
    let m_count = members
        .as_ref()
        .and_then(|v| v.get("items"))
        .and_then(|x| x.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let b_count = birthdays
        .as_ref()
        .and_then(|v| v.get("map"))
        .and_then(|x| x.as_object())
        .map(|o| {
            o.values()
                .filter(|v| v.as_str().map(|s| !s.is_empty()).unwrap_or(false))
                .count()
        })
        .unwrap_or(0);
    json!({
        "now": now,
        "mode": "event",
        "members": { "ts": m_ts, "count": m_count },
        "birthdays": { "ts": b_ts, "count": b_count },
        "pendingRefresh": REQ_REFRESH.load(std::sync::atomic::Ordering::Relaxed),
    })
}

/// 把「这次是从哪个部门拉到他的」合并进 deptIds：飞书返回的 department_ids 有时只给 "0"，
/// 只有请求时的部门 id 才是可靠的归属，部门成员筛选完全依赖它。
fn merge_dept_ids(item: &mut Value, dept_id: &str) {
    let mut ids: Vec<String> = item
        .get("deptIds")
        .and_then(|x| x.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    // 飞书对部分成员只给 "0"（根部门占位），先清掉，改用真实部门 id
    ids.retain(|d| !d.is_empty() && d != "0");
    if !dept_id.is_empty() && !ids.iter().any(|d| d == dept_id) {
        ids.insert(0, dept_id.to_string());
    }
    item["deptIds"] = json!(ids);
}

/// 单个成员 → 页面用的精简结构
fn user_item(u: &Value) -> Option<Value> {
    let open_id = u
        .get("open_id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    if open_id.is_empty() {
        return None;
    }
    let avatar = u
        .pointer("/avatar/avatar_72")
        .or_else(|| u.pointer("/avatar/avatar_origin"))
        .or_else(|| u.pointer("/avatar/avatar_240"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    Some(json!({
        "openId": open_id,
        "avatar": avatar,
        "name": u.get("name").and_then(|x| x.as_str()).unwrap_or(""),
        "enName": u.get("en_name").and_then(|x| x.as_str()).unwrap_or(""),
        "empNo": u.get("employee_no").and_then(|x| x.as_str()).unwrap_or(""),
        "jobTitle": u.get("job_title").and_then(|x| x.as_str()).unwrap_or(""),
        "deptIds": u.get("department_ids").cloned().unwrap_or(json!([])),
        "joinTime": u.get("join_time").and_then(|x| x.as_i64()).unwrap_or(0),
        "birthday": Value::Null,
    }))
}

/// 每个凭证（app_id）各自一份成员名单缓存，文件名带 app_id。
fn members_cache_path(app_id: &str) -> PathBuf {
    let safe: String = app_id
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.is_empty() {
        return data_dir().join("blessing_org_members_none.json");
    }
    data_dir().join(format!("blessing_org_members_{safe}.json"))
}

/// 旧版单文件缓存（只存一份，切凭证就互相覆盖），读取时按 appId 迁移过来。
fn legacy_members_cache_path() -> PathBuf {
    data_dir().join("blessing_org_members.json")
}

/// 成员名单缓存：不再按时间失效，只在「检测到新同事入职 / 离职」时由后台主动重拉。
/// 每个凭证一份，切换凭证直接命中，不用重新扫 1000 多个部门。
fn members_cache(app_id: &str) -> Vec<Value> {
    let path = members_cache_path(app_id);
    let mut v: Option<Value> = crate::secure_store::read_json(&path);
    if v.is_none() {
        // 旧版单文件里如果正好是这个 app 的数据，直接搬到新路径，省一次全量拉取
        if let Some(old) = crate::secure_store::read_json(&legacy_members_cache_path()) {
            if old.get("appId").and_then(|x| x.as_str()).unwrap_or("") == app_id.trim() {
                let _ = crate::secure_store::write_json(&path, &old);
                v = Some(old);
            }
        }
    }
    let Some(v) = v else { return Vec::new() };
    let same_app = v.get("appId").and_then(|x| x.as_str()).unwrap_or("") == app_id.trim();
    if !same_app {
        return Vec::new();
    }
    v.get("items")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default()
}

fn save_members_cache(app_id: &str, items: &[Value]) {
    let v = json!({
        "ts": chrono::Local::now().timestamp_millis(),
        "appId": app_id.trim(),
        "items": items,
    });
    let _ = crate::secure_store::write_json(&members_cache_path(app_id), &v);
}

/// 全部部门（含子部门）的 open_department_id，跳过确定没人的部门
async fn all_dept_ids(
    ctx: &ModuleContext,
    token: &str,
    base: &str,
) -> Result<Vec<String>, ModuleError> {
    let mut out = Vec::new();
    let mut page = String::new();
    loop {
        let mut url = format!(
            "{base}/open-apis/contact/v3/departments?parent_department_id=0&fetch_child=true&page_size=50&department_id_type=open_department_id"
        );
        if !page.is_empty() {
            url.push_str(&format!("&page_token={page}"));
        }
        let v = api_get(ctx, token, &url).await?;
        for d in v
            .pointer("/data/items")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default()
        {
            let id = d
                .get("open_department_id")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let count = d.get("member_count").and_then(|x| x.as_i64()).unwrap_or(0);
            if !id.is_empty() && count > 0 {
                out.push(id);
            }
        }
        page = v
            .pointer("/data/page_token")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let more = v
            .pointer("/data/has_more")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        if !more || page.is_empty() {
            break;
        }
    }
    Ok(out)
}

/// 某个部门的直属成员（分页）。返回 (成员, 是否完整)：请求失败重试两次，仍失败就标记不完整，避免把半份名单缓存下来
async fn dept_members(
    ctx: &ModuleContext,
    token: &str,
    base: &str,
    dept: &str,
) -> (Vec<Value>, bool) {
    let mut out = Vec::new();
    let mut page = String::new();
    loop {
        let mut url = format!(
            "{base}/open-apis/contact/v3/users/find_by_department?department_id={dept}&page_size=50&user_id_type=open_id&department_id_type=open_department_id"
        );
        if !page.is_empty() {
            url.push_str(&format!("&page_token={page}"));
        }
        let mut got: Option<Value> = None;
        for attempt in 0..3u64 {
            match api_get(ctx, token, &url).await {
                Ok(v) => {
                    got = Some(v);
                    break;
                }
                Err(_) => {
                    tokio::time::sleep(std::time::Duration::from_millis(150 * (attempt + 1))).await;
                }
            }
        }
        let Some(v) = got else { return (out, false) };
        let arr = v
            .pointer("/data/items")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default();
        if arr.is_empty() {
            break;
        }
        out.extend(arr);
        page = v
            .pointer("/data/page_token")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let more = v
            .pointer("/data/has_more")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        if !more || page.is_empty() {
            break;
        }
    }
    (out, true)
}

/// 同一时刻只让一个请求去拉通讯录，第二个请求等它完成（之后就命中缓存了）
fn org_lock() -> &'static tokio::sync::Mutex<()> {
    static L: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    L.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// 刷新请求开关：入职 / 离职事件到达、或 WS 断线重连成功时置位，后台任务看到就重拉。
static REQ_REFRESH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 部门刷新开关：部门新建 / 删除 / 信息变化时置位，只重拉部门树缓存。
static REQ_DEPT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 待刷新的凭证集合：事件带着 app_id 进来，多凭证时只刷事件所属的那一份缓存。
fn refresh_apps() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static SET: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    SET.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

pub fn request_refresh(app_id: &str) {
    use std::sync::atomic::Ordering;
    let key = app_id.trim();
    if !key.is_empty() {
        let mut set = refresh_apps().lock().unwrap_or_else(|p| p.into_inner());
        set.insert(key.to_string());
    }
    REQ_REFRESH.store(true, Ordering::Relaxed);
}

pub fn request_dept_refresh() {
    use std::sync::atomic::Ordering;
    REQ_DEPT.store(true, Ordering::Relaxed);
}

/// 强制重拉：只清掉这个凭证的成员名单缓存，拉成功后覆盖；中途失败把旧缓存还原，页面不至于突然变空。
async fn refresh_org(ctx: &ModuleContext, app_id: &str) -> Result<Value, ModuleError> {
    let path = members_cache_path(app_id);
    let backup = crate::secure_store::read_json(&path);
    let _ = std::fs::remove_file(&path);
    // 用户组列表跟着人员变动一起更新（部门缓存由部门事件单独驱动）
    if let Err(e) = sync_user_groups(ctx, app_id).await {
        println!("[refresh] 用户组列表刷新失败：{}", e.message());
    }
    match org_users(ctx, app_id, "0", true).await {
        Ok(v) => {
            let total = v.get("total").and_then(|x| x.as_i64()).unwrap_or(0);
            if total == 0 {
                if let Some(b) = backup {
                    let _ = crate::secure_store::write_json(&path, &b);
                }
            }
            Ok(v)
        }
        Err(e) => {
            if let Some(b) = backup {
                let _ = crate::secure_store::write_json(&path, &b);
            }
            Err(e)
        }
    }
}

/// 后台任务：只在「有新同事入职」时才刷新通讯录，不再定时按缓存过期重拉。
pub fn spawn_refresh_loop(http: std::sync::Arc<reqwest::Client>) {
    tokio::spawn(async move {
        use std::sync::atomic::Ordering;
        let mut last_try: i64 = 0;
        let mut last_dept_try: i64 = 0;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            // 部门变动：只刷新部门树缓存（部门事件常成批到达，3 秒轮询天然合并）
            if REQ_DEPT.swap(false, Ordering::Relaxed) {
                let some_app = crate::credentials::saved_brief().into_iter().next();
                if let Some((_i, _n, app_id)) = some_app {
                    let now = chrono::Local::now().timestamp();
                    if now - last_dept_try < 60 {
                        REQ_DEPT.store(true, Ordering::Relaxed);
                    } else {
                        last_dept_try = now;
                        println!("[refresh] 部门有变动，刷新部门缓存");
                        let ctx = ModuleContext { http: http.clone() };
                        match sync_departments(&ctx, &app_id).await {
                            Ok(v) => println!(
                                "[refresh] 部门缓存完成：{} 个",
                                v.get("total").and_then(|x| x.as_i64()).unwrap_or(-1)
                            ),
                            Err(e) => {
                                println!("[refresh] 部门缓存刷新失败：{}", e.message());
                                REQ_DEPT.store(true, Ordering::Relaxed);
                            }
                        }
                    }
                }
            }
            if !REQ_REFRESH.swap(false, Ordering::Relaxed) {
                continue;
            }
            // 只刷事件所属凭证的那份缓存；没带 app_id 的老请求退回第一条凭证
            let mut apps: Vec<String> = {
                let mut set = refresh_apps().lock().unwrap_or_else(|p| p.into_inner());
                set.drain().collect()
            };
            if apps.is_empty() {
                if let Some((_id, _name, app_id)) =
                    crate::credentials::saved_brief().into_iter().next()
                {
                    apps.push(app_id);
                }
            }
            if apps.is_empty() {
                continue;
            }
            // 失败退避：一分钟内不重复打飞书，凭证放回队列稍后再试
            let now = chrono::Local::now().timestamp();
            if now - last_try < 60 {
                let mut set = refresh_apps().lock().unwrap_or_else(|p| p.into_inner());
                for a in apps {
                    set.insert(a);
                }
                REQ_REFRESH.store(true, Ordering::Relaxed);
                continue;
            }
            last_try = now;
            let ctx = ModuleContext { http: http.clone() };
            for app_id in apps {
                println!(
                    "[refresh] 人员变动（入职 / 离职），刷新 {} 的通讯录",
                    app_id
                );
                match refresh_org(&ctx, &app_id).await {
                    Ok(v) => println!(
                        "[refresh] 完成：{} 人",
                        v.get("total").and_then(|x| x.as_i64()).unwrap_or(-1)
                    ),
                    Err(e) => {
                        println!("[refresh] 失败：{}", e.message());
                        let mut set = refresh_apps().lock().unwrap_or_else(|p| p.into_inner());
                        set.insert(app_id.clone());
                        REQ_REFRESH.store(true, Ordering::Relaxed);
                    }
                }
            }
        }
    });
}

pub async fn org_users(
    ctx: &ModuleContext,
    app_id: &str,
    dept_id: &str,
    with_birthday: bool,
) -> Result<Value, ModuleError> {
    let _guard = org_lock().lock().await;
    let token = tenant_token(ctx, app_id).await?;
    let base = open_base();
    let _ = dept_id;
    // 先看本地缓存的成员名单（5 分钟），没有就把「全公司 + 所有子部门」的人都拉一遍
    let mut items: Vec<Value> = members_cache(app_id);
    if items.is_empty() {
        // 一开始就置为进行中：拉部门列表那几秒页面也能看到“准备中”
        progress_begin(1, 0);
        // openId → items 下标：同一个人出现在多个部门时合并部门归属，而不是丢掉后出现的那个部门
        let mut at: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        // 根部门（直属）放前面，选择器里「全公司」的人先出现
        let (root_list, mut complete) = dept_members(ctx, &token, &base, "0").await;
        for u in root_list {
            if let Some(mut item) = user_item(&u) {
                let oid = item["openId"].as_str().unwrap_or("").to_string();
                merge_dept_ids(&mut item, "0");
                at.insert(oid, items.len());
                items.push(item);
            }
        }
        // 再遍历所有子部门：find_by_department 只给直属成员，所以必须逐部门拉
        let depts = all_dept_ids(ctx, &token, &base).await.unwrap_or_default();
        let mut done = 1usize;
        set_progress(1, done, depts.len() + 1, items.len());
        for chunk in depts.chunks(32) {
            let futs: Vec<_> = chunk
                .iter()
                .map(|d| dept_members(ctx, &token, &base, d))
                .collect();
            for (idx, (list, ok)) in futures_util::future::join_all(futs)
                .await
                .into_iter()
                .enumerate()
            {
                complete = complete && ok;
                let did = chunk[idx].as_str();
                for u in list {
                    if let Some(mut item) = user_item(&u) {
                        let oid = item["openId"].as_str().unwrap_or("").to_string();
                        merge_dept_ids(&mut item, did);
                        match at.get(&oid).copied() {
                            Some(pos) => {
                                // 已在别的部门出现过：把本次的部门归属并进去
                                let extra = item["deptIds"].clone();
                                if let Some(arr) =
                                    items[pos].get_mut("deptIds").and_then(|x| x.as_array_mut())
                                {
                                    let mut have: std::collections::HashSet<String> = arr
                                        .iter()
                                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                        .collect();
                                    for e in extra.as_array().cloned().unwrap_or_default() {
                                        if let Some(d) = e.as_str() {
                                            if !d.is_empty() && have.insert(d.to_string()) {
                                                arr.push(json!(d));
                                            }
                                        }
                                    }
                                }
                            }
                            None => {
                                at.insert(oid, items.len());
                                items.push(item);
                            }
                        }
                    }
                }
            }
            done += chunk.len();
            set_progress(1, done, depts.len() + 1, items.len());
        }
        // 有一部分部门没拉全就先不缓存，下次重新拿完整名单
        if complete {
            save_members_cache(app_id, &items);
        }
    }

    if with_birthday && !items.is_empty() {
        let field_key = load_config()
            .get("birthdayKey")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let cache = birthdays_cache(&field_key);
        for it in items.iter_mut() {
            let oid = it
                .get("openId")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            if let Some(b) = cache.get(&oid) {
                if let Some(bs) = b.as_str() {
                    if !bs.is_empty() {
                        it["birthday"] = json!(bs);
                    }
                }
            }
        }
        // 缓存里没有的人，再逐个取详情（并发 12 路，避免把接口打满）
        let missing: Vec<String> = items
            .iter()
            .filter(|it| it.get("birthday").map(|b| b.is_null()).unwrap_or(true))
            .map(|it| {
                it.get("openId")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string()
            })
            .filter(|s| !s.is_empty() && !cache.contains_key(s))
            .collect();
        if !missing.is_empty() && missing.len() <= 5000 {
            let http = ctx.http.clone();
            let tok = token.clone();
            let b = base.clone();
            let batches = missing.chunks(50).count();
            let mut map = cache;
            let mut resolved = 0usize;
            progress_begin(2, batches);
            for (i, chunk) in missing.chunks(50).enumerate() {
                let found = birthday_lookup(
                    http.clone(),
                    tok.clone(),
                    b.clone(),
                    chunk.to_vec(),
                    field_key.clone(),
                )
                .await;
                for (oid, bd) in found.into_iter() {
                    if bd.is_some() {
                        resolved += 1;
                    }
                    map.insert(oid.clone(), json!(bd.clone().unwrap_or_default()));
                    for it in items.iter_mut() {
                        if it.get("openId").and_then(|x| x.as_str()) == Some(oid.as_str()) {
                            it["birthday"] = bd.clone().map(|x| json!(x)).unwrap_or(Value::Null);
                        }
                    }
                }
                set_progress(2, i + 1, batches, resolved);
            }
            save_birthdays(&map, &field_key);
        }
        // 一个人都没读到时，带一份诊断信息回去，页面上直接显示原因而不是让人猜
        let hit = items
            .iter()
            .filter(|it| it.get("birthday").map(|b| !b.is_null()).unwrap_or(false))
            .count();
        if hit == 0 {
            let sample_oid = items
                .iter()
                .find_map(|it| it.get("openId").and_then(|x| x.as_str()))
                .unwrap_or("")
                .to_string();
            let mut dbg = json!({ "fieldKey": field_key, "users": items.len(), "hits": 0 });
            if !sample_oid.is_empty() {
                let url = format!(
                    "{base}/open-apis/contact/v3/users/{sample_oid}?user_id_type=open_id&department_id_type=open_department_id"
                );
                if let Ok(v) = api_get(ctx, &token, &url).await {
                    if let Some(u) = v.pointer("/data/user") {
                        let has = u.get("custom_attrs").cloned().unwrap_or(Value::Null);
                        dbg["hasCustomAttrs"] = json!(u.get("custom_attrs").is_some());
                        dbg["customAttrs"] = json!(serde_json::to_string(&has)
                            .unwrap_or_default()
                            .chars()
                            .take(280)
                            .collect::<String>());
                        let keys: Vec<String> = u
                            .as_object()
                            .map(|o| o.keys().cloned().collect())
                            .unwrap_or_default();
                        dbg["userFields"] = json!(keys);
                    }
                }
            }
            progress_end();
            return Ok(json!({ "items": items, "total": items.len(), "debug": dbg }));
        }
    }

    progress_end();
    Ok(json!({ "items": items, "total": items.len() }))
}

/// 各种写法的出生日期 → `MM-DD`（纯文本字段常见 `2026-12-06`、`12-06`、`12/06`、`1206`、`12月6日`）。
fn bd_mmdd(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let norm = s
        .replace('/', "-")
        .replace('.', "-")
        .replace('年', "-")
        .replace('月', "-")
        .replace("日", "");
    let norm = norm.trim().trim_end_matches('-');
    if let Some(pos) = norm.rfind('-') {
        let day: u32 = norm[pos + 1..].trim().parse().ok()?;
        let before = &norm[..pos];
        let month: u32 = match before.rfind('-') {
            Some(p2) => before[p2 + 1..].trim().parse().ok()?,
            None => before.trim().parse().ok()?,
        };
        if (1..=12).contains(&month) && (1..=31).contains(&day) {
            return Some(format!("{:02}-{:02}", month, day));
        }
        return None;
    }
    // 形如 1206 / 0706 的纯数字
    let digits: String = s.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() == 4 {
        let month: u32 = digits[0..2].parse().ok()?;
        let day: u32 = digits[2..4].parse().ok()?;
        if (1..=12).contains(&month) && (1..=31).contains(&day) {
            return Some(format!("{:02}-{:02}", month, day));
        }
    }
    None
}

fn ca_value_text(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    if let Some(o) = v.as_object() {
        for k in ["text", "name", "number", "date", "url", "value"] {
            if let Some(x) = o.get(k) {
                let t = ca_value_text(x);
                if !t.is_empty() && t != "null" {
                    return t;
                }
            }
        }
    }
    if let Some(arr) = v.as_array() {
        let parts: Vec<String> = arr
            .iter()
            .map(ca_value_text)
            .filter(|x| !x.trim().is_empty())
            .collect();
        if !parts.is_empty() {
            return parts.join(",");
        }
    }
    let t = v.to_string();
    if t == "null" {
        String::new()
    } else {
        t
    }
}

fn birthday_from_user(u: &Value, field_key: &str) -> Option<String> {
    let key = field_key.trim();
    // 有的租户直接返回 { "C-7548…": "2026-12-06" } 这种键值对
    if !key.is_empty() {
        if let Some(obj) = u.get("custom_attrs").and_then(|x| x.as_object()) {
            if let Some(v) = obj.get(key) {
                let txt = ca_value_text(v);
                if let Some(mmdd) = bd_mmdd(&txt) {
                    return Some(mmdd);
                }
            }
        }
    }
    let attrs = u.get("custom_attrs").and_then(|x| x.as_array());
    // 先按配置的字段 key 命中（通讯录自定义字段 id，形如 C-7548711035915911169）
    if !key.is_empty() {
        if let Some(arr) = attrs {
            for a in arr.iter() {
                let ids = ["id", "field_id", "key", "name"];
                let hit = ids.iter().any(|k| {
                    a.get(k)
                        .and_then(|x| x.as_str())
                        .map(|v| v.trim() == key)
                        .unwrap_or(false)
                });
                if !hit {
                    continue;
                }
                let val = a
                    .get("value")
                    .or_else(|| a.get("text"))
                    .map(ca_value_text)
                    .unwrap_or_default();
                if let Some(mmdd) = bd_mmdd(&val) {
                    return Some(mmdd);
                }
            }
        }
    }
    if let Some(s) = u.get("birthday").and_then(|x| x.as_str()) {
        if let Some(mmdd) = bd_mmdd(s) {
            return Some(mmdd);
        }
    }
    // 没配 key（或 key 没命中）时按字段名兜底：「出生日期」「生日」「Birthday / DOB」
    if let Some(arr) = attrs {
        for a in arr.iter() {
            let name = a.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let lname = name.to_lowercase();
            if !(name.contains("出生")
                || name.contains("生日")
                || lname.contains("birth")
                || lname.contains("dob"))
            {
                continue;
            }
            let val = a
                .get("value")
                .or_else(|| a.get("text"))
                .and_then(|x| x.as_str())
                .unwrap_or("");
            if let Some(mmdd) = bd_mmdd(val) {
                return Some(mmdd);
            }
        }
    }
    None
}

async fn birthday_lookup(
    http: std::sync::Arc<reqwest::Client>,
    token: String,
    base: String,
    ids: Vec<String>,
    field_key: String,
) -> Vec<(String, Option<String>)> {
    // 批量获取用户信息：一次 50 个人，比逐个取详情快一个数量级（237 人从 ~12s 降到 ~4s）
    let mut out = Vec::new();
    for chunk in ids.chunks(50) {
        let q: Vec<String> = chunk.iter().map(|id| format!("user_ids={id}")).collect();
        let url = format!(
            "{base}/open-apis/contact/v3/users/batch?{}&user_id_type=open_id&department_id_type=open_department_id",
            q.join("&")
        );
        let Some((_status, text)) =
            crate::api_log::send("通讯录", http.get(&url).bearer_auth(&token), None).await
        else {
            continue;
        };
        let v: Value = serde_json::from_str(&text).unwrap_or(json!({}));
        for u in v
            .pointer("/data/items")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default()
        {
            let oid = u
                .get("open_id")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            if oid.is_empty() {
                continue;
            }
            // 没返回 custom_attrs（这个人没填任何自定义字段）就记空，卡片里直接跳过
            out.push((oid, birthday_from_user(&u, &field_key)));
        }
    }
    out
}

fn birthdays_path() -> PathBuf {
    data_dir().join("blessing_birthdays.json")
}

fn birthdays_cache(field_key: &str) -> serde_json::Map<String, Value> {
    let v = crate::secure_store::read_json(&birthdays_path());
    // 换了生日字段 key，旧缓存作废
    match v {
        Some(v) if v.get("key").and_then(|x| x.as_str()).unwrap_or("") == field_key.trim() => {
            let fresh = v
                .get("ts")
                .and_then(|x| x.as_i64())
                .map(|ts| chrono::Local::now().timestamp_millis() - ts < 2 * 60 * 60 * 1000)
                .unwrap_or(false);
            if fresh {
                v.get("map")
                    .and_then(|m| m.as_object())
                    .cloned()
                    .unwrap_or_default()
            } else {
                serde_json::Map::new()
            }
        }
        _ => serde_json::Map::new(),
    }
}

fn save_birthdays(map: &serde_json::Map<String, Value>, field_key: &str) {
    let v = json!({ "ts": chrono::Local::now().timestamp_millis(), "key": field_key.trim(), "map": map });
    let _ = crate::secure_store::write_json(&birthdays_path(), &v);
}

// ---------------- 入职事件队列 ----------------

fn onboard_path() -> PathBuf {
    data_dir().join("blessing_onboard_queue.json")
}

pub fn onboard_list() -> Value {
    let list: Vec<Value> = crate::secure_store::read_json(&onboard_path())
        .and_then(|v| serde_json::from_value::<Vec<Value>>(v).ok())
        .unwrap_or_default();
    json!({ "items": list, "total": list.len() })
}

pub fn onboard_clear() -> Value {
    let _ = crate::secure_store::write_json(&onboard_path(), &json!([]));
    json!({ "items": [], "total": 0 })
}

/// 收到飞书事件时调用：只认「成员入职 / 离职」事件，刷新该凭证的通讯录缓存，
/// 入职还会把新同事放进待发队列，等人工点发送。
pub fn ingest_event(app_id: &str, event: &str, payload: &Value) {
    // 事件可能并发落盘（每事件一个线程），进出队列用一把锁串起来，避免读改写互相覆盖
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    let _guard = match LOCK.get_or_init(|| std::sync::Mutex::new(())).lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let et = event.to_lowercase();
    // 部门增删改：只刷新部门树缓存，不进待发队列
    let is_dept = et.contains("department.created")
        || et.contains("department.deleted")
        || et.contains("department.updated")
        || et.contains("department_add")
        || et.contains("department_delete")
        || et.contains("department_update")
        || et.contains("dept.created")
        || et.contains("dept.deleted")
        || et.contains("dept.updated");
    if is_dept {
        request_dept_refresh();
        return;
    }
    // 人员增减都会让名单/生日/入职周年数据过期：入职、离职都触发一次全量重拉
    let is_join = et.contains("user.created") || et.contains("user_create");
    let is_leave = et.contains("user.deleted")
        || et.contains("user_delete")
        || et.contains("employee.resigned")
        || et.contains("user.resigned");
    if is_leave {
        request_refresh(app_id);
        return; // 离职只刷新名单，不进待发队列
    }
    if !is_join {
        return;
    }
    request_refresh(app_id);
    let obj = payload
        .pointer("/event/object")
        .or_else(|| payload.pointer("/event"))
        .cloned()
        .unwrap_or(json!({}));
    let open_id = obj
        .get("open_id")
        .or_else(|| obj.get("open_id_v3"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    if open_id.is_empty() {
        return;
    }
    let name = obj
        .get("name")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let dept_ids = obj.get("department_ids").cloned().unwrap_or(json!([]));
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();

    let mut list: Vec<Value> = crate::secure_store::read_json(&onboard_path())
        .and_then(|v| serde_json::from_value::<Vec<Value>>(v).ok())
        .unwrap_or_default();
    if list
        .iter()
        .any(|x| x.get("openId").and_then(|v| v.as_str()) == Some(open_id.as_str()))
    {
        return;
    }
    list.insert(
        0,
        json!({
            "openId": open_id,
            "name": name,
            "deptIds": dept_ids,
            "joinDate": today,
            "receivedAt": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            "source": "event",
            "status": "pending",
        }),
    );
    list.truncate(200);
    let _ = crate::secure_store::write_json(&onboard_path(), &json!(list));
}

/// 历史列表：默认最近 7 天，按时间倒序。
pub fn history_list(days: i64, limit: usize) -> Value {
    let since = chrono::Local::now().timestamp_millis() - days.max(1) * 86_400_000;
    let list = history_read();
    let all: Vec<Value> = list
        .into_iter()
        .filter(|r| r["t"].as_i64().unwrap_or(0) >= since)
        .collect();
    let sent = all
        .iter()
        .filter(|r| r["status"].as_str() == Some("sent"))
        .count();
    let failed = all
        .iter()
        .filter(|r| r["status"].as_str() == Some("failed"))
        .count();
    let recalled = all
        .iter()
        .filter(|r| r["status"].as_str() == Some("recalled"))
        .count();
    let items: Vec<Value> = all.into_iter().take(limit.clamp(1, 500)).collect();
    json!({
        "items": items,
        "days": days,
        "counts": { "sent": sent, "failed": failed, "recalled": recalled },
        "path": history_path().display().to_string(),
    })
}

/// 拉取机器人所在（已加入）的群，给节日祝福选群用。
pub async fn list_chats(ctx: &ModuleContext, app_id: &str) -> Result<Value, ModuleError> {
    let app_id = app_id.trim();
    if app_id.is_empty() {
        return Err(ModuleError::InvalidInput("缺少 app_id".to_string()));
    }
    let base = std::env::var("FEISHU_OPEN_BASE").unwrap_or_else(|_| DEFAULT_BASE.to_string());
    let base = base.trim_end_matches('/').to_string();

    // 直接录的 TAT/UAT 凭证直接用，不再拿密钥换
    let token = match crate::credentials::direct_token("", app_id) {
        Ok(Some((t, _exp))) => t,
        Ok(None) => {
            let secret = crate::credentials::secret_for(app_id).ok_or_else(|| {
                ModuleError::InvalidInput(
                    "这个凭证还没有保存密钥，请到「凭证管理」填写".to_string(),
                )
            })?;
            let payload = json!({ "app_id": app_id, "app_secret": secret });
            let Some((_status, text)) = crate::api_log::send(
                "凭证",
                ctx.http
                    .post(format!(
                        "{base}/open-apis/auth/v3/tenant_access_token/internal"
                    ))
                    .json(&payload),
                Some(payload.clone()),
            )
            .await
            else {
                return Err(ModuleError::InvalidInput(
                    "换取 tenant token 失败：网络异常".to_string(),
                ));
            };
            let v: Value = serde_json::from_str(&text).unwrap_or(json!({}));
            let code = v.get("code").and_then(|x| x.as_i64()).unwrap_or(-1);
            if code != 0 {
                return Err(ModuleError::InvalidInput(format!(
                    "换取 tenant token 失败：{}",
                    v.get("msg").and_then(|x| x.as_str()).unwrap_or("未知错误")
                )));
            }
            v.get("tenant_access_token")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string()
        }
        Err(msg) => return Err(ModuleError::InvalidInput(msg)),
    };

    let Some((_status, text)) = crate::api_log::send(
        "群组",
        ctx.http
            .get(format!(
                "{base}/open-apis/im/v1/chats?page_size=100&user_id_type=open_id"
            ))
            .bearer_auth(&token),
        None,
    )
    .await
    else {
        return Err(ModuleError::InvalidInput(
            "拉取群列表失败：网络异常".to_string(),
        ));
    };
    let v: Value = serde_json::from_str(&text).unwrap_or(json!({}));
    let code = v.get("code").and_then(|x| x.as_i64()).unwrap_or(-1);
    if code != 0 {
        return Err(ModuleError::InvalidInput(format!(
            "拉取群列表失败：{}",
            v.get("msg").and_then(|x| x.as_str()).unwrap_or("未知错误")
        )));
    }
    let items: Vec<Value> = v
        .pointer("/data/items")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|c| {
                    let chat_id = c.get("chat_id").and_then(|x| x.as_str()).unwrap_or("");
                    if chat_id.is_empty() {
                        return None;
                    }
                    let members = c
                        .get("member_num")
                        .or_else(|| c.get("user_count"))
                        .and_then(|x| x.as_i64())
                        .unwrap_or(0);
                    Some(json!({
                        "chatId": chat_id,
                        "name": c.get("name").and_then(|x| x.as_str()).unwrap_or("未命名群"),
                        "avatar": c.get("avatar").and_then(|x| x.as_str()).unwrap_or(""),
                        "members": members,
                        "description": c.get("description").and_then(|x| x.as_str()).unwrap_or(""),
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({ "items": items, "total": items.len() }))
}

/// 撤回一条消息：调飞书 DELETE，成功就把历史里的状态改成 recalled。
pub async fn recall(
    ctx: &ModuleContext,
    message_id: &str,
    token: &str,
) -> Result<Value, ModuleError> {
    let message_id = message_id.trim();
    if message_id.is_empty() {
        return Err(ModuleError::InvalidInput("缺少 message_id".to_string()));
    }
    if token.trim().is_empty() {
        return Err(ModuleError::InvalidInput(
            "缺少可用的 access token".to_string(),
        ));
    }
    let base = std::env::var("FEISHU_OPEN_BASE").unwrap_or_else(|_| DEFAULT_BASE.to_string());
    let base = base.trim_end_matches('/').to_string();
    let url = format!("{base}/open-apis/im/v1/messages/{message_id}");
    let Some((_status, text)) = crate::api_log::send(
        "撤回",
        ctx.http
            .delete(&url)
            .bearer_auth(token)
            .header("Content-Type", "application/json; charset=utf-8"),
        None,
    )
    .await
    else {
        return Err(ModuleError::InvalidInput(
            "撤回请求失败：网络异常".to_string(),
        ));
    };
    let v: Value = serde_json::from_str(&text).unwrap_or(json!({}));
    let code = v.get("code").and_then(|x| x.as_i64()).unwrap_or(-1);
    if code != 0 {
        let msg = v
            .get("msg")
            .and_then(|x| x.as_str())
            .unwrap_or(text.as_str())
            .to_string();
        return Err(ModuleError::InvalidInput(format!("撤回失败：{msg}")));
    }

    let mut list = history_read();
    let mut hit = false;
    for it in list.iter_mut() {
        if it["message_id"].as_str() == Some(message_id) {
            it["status"] = json!("recalled");
            it["recallTime"] = json!(chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string());
            hit = true;
        }
    }
    if hit {
        history_write(&list);
    }
    Ok(json!({ "message_id": message_id, "status": "recalled" }))
}

#[async_trait]
impl WorkModule for BlessingModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "blessing".to_string(),
            title: "祝福卡片".to_string(),
            description: "入职、生日与入职周年自动生成祝福卡片，卡片 JSON 即时预览，按配置发给本人或直属上级。".to_string(),
            icon: "gift".to_string(),
            version: "1.0".to_string(),
            inputs: Vec::new(),
            has_demo: false,
            subtitle: Some("Blessing Card".to_string()),
            category: Some("人文关怀".to_string()),
            icon_bg: Some("orange".to_string()),
            meta_left: Some("入职 / 生日 / 周年 · 三类可配".to_string()),
            meta_right: Some("卡片 JSON 即时预览".to_string()),
            status_dot: Some(true),
        }
    }

    /// 入参：`{ tenant_access_token | user_access_token, messages: [{open_id, scene, to, card}], dry_run? }`
    /// 出参：`{ total, sent, failed, items: [...] }`
    async fn run(&self, input: Value, ctx: &ModuleContext) -> Result<Value, ModuleError> {
        let token = input
            .get("tenant_access_token")
            .or_else(|| input.get("user_access_token"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim()
            .to_string();
        if token.is_empty() {
            return Err(ModuleError::InvalidInput(
                "缺少可用的 access token：请先在凭证管理填好密钥或完成用户授权".to_string(),
            ));
        }

        let messages = input
            .get("messages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if messages.is_empty() {
            return Err(ModuleError::InvalidInput("没有需要发送的卡片".to_string()));
        }

        let dry_run = input
            .get("dry_run")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let base = std::env::var("FEISHU_OPEN_BASE").unwrap_or_else(|_| DEFAULT_BASE.to_string());
        let base = base.trim_end_matches('/').to_string();

        let mut items: Vec<Value> = Vec::new();
        let (mut sent, mut failed) = (0usize, 0usize);

        for m in messages.iter() {
            let open_id = m
                .get("open_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .trim()
                .to_string();
            let chat_id = m
                .get("chat_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .trim()
                .to_string();
            let scene = m
                .get("scene")
                .and_then(|v| v.as_str())
                .unwrap_or("onboard")
                .to_string();
            let to = m
                .get("to")
                .and_then(|v| v.as_str())
                .unwrap_or("self")
                .to_string();
            let name = m
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let title = m
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let identity = m
                .get("identity")
                .and_then(|v| v.as_str())
                .unwrap_or("app")
                .to_string();
            let app_id = m
                .get("appId")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let card = m.get("card").cloned().unwrap_or(Value::Null);

            let (receive_id, receive_type) = if !chat_id.is_empty() {
                (chat_id.clone(), "chat_id")
            } else {
                (open_id.clone(), "open_id")
            };
            if receive_id.is_empty() {
                failed += 1;
                let rec = history_record(
                    &scene,
                    &to,
                    &name,
                    &title,
                    &identity,
                    &app_id,
                    "",
                    &receive_id,
                    "failed",
                    if chat_id.is_empty() {
                        "缺少 open_id"
                    } else {
                        "缺少 chat_id"
                    },
                    &card,
                );
                append_history(rec);
                items.push(
                    json!({ "open_id": "", "name": name, "scene": scene, "to": to,
                    "ok": false, "message": "缺少接收人 open_id / chat_id" }),
                );
                continue;
            }
            if dry_run {
                sent += 1;
                items.push(
                    json!({ "open_id": receive_id, "name": name, "scene": scene, "to": to,
                    "ok": true, "dry_run": true, "card": card }),
                );
                continue;
            }

            let body = json!({
                "receive_id": receive_id,
                "msg_type": "interactive",
                "content": card.to_string()
            });
            let send_url =
                format!("{base}/open-apis/im/v1/messages?receive_id_type={receive_type}");
            let resp = crate::api_log::send(
                "发送",
                ctx.http
                    .post(&send_url)
                    .bearer_auth(&token)
                    .header("Content-Type", "application/json; charset=utf-8")
                    .json(&body),
                Some(body.clone()),
            )
            .await;

            match resp {
                Some((_status, text)) => {
                    let v: Value = serde_json::from_str(&text).unwrap_or(json!({}));
                    let code = v.get("code").and_then(|x| x.as_i64()).unwrap_or(-1);
                    if code == 0 {
                        sent += 1;
                        let mid = v
                            .pointer("/data/message_id")
                            .and_then(|x| x.as_str())
                            .unwrap_or("");
                        append_history(history_record(
                            &scene,
                            &to,
                            &name,
                            &title,
                            &identity,
                            &app_id,
                            mid,
                            &receive_id,
                            "sent",
                            "",
                            &card,
                        ));
                        items.push(
                            json!({ "open_id": receive_id, "name": name, "scene": scene, "to": to,
                            "ok": true, "message_id": mid }),
                        );
                    } else {
                        failed += 1;
                        let msg = v
                            .get("msg")
                            .and_then(|x| x.as_str())
                            .unwrap_or(text.as_str())
                            .to_string();
                        append_history(history_record(
                            &scene,
                            &to,
                            &name,
                            &title,
                            &identity,
                            &app_id,
                            "",
                            &receive_id,
                            "failed",
                            &msg,
                            &card,
                        ));
                        items.push(
                            json!({ "open_id": receive_id, "name": name, "scene": scene, "to": to,
                            "ok": false, "code": code, "message": msg }),
                        );
                    }
                }
                None => {
                    failed += 1;
                    let msg = "网络错误：请求没有发出去".to_string();
                    append_history(history_record(
                        &scene,
                        &to,
                        &name,
                        &title,
                        &identity,
                        &app_id,
                        "",
                        &receive_id,
                        "failed",
                        &msg,
                        &card,
                    ));
                    items.push(
                        json!({ "open_id": receive_id, "name": name, "scene": scene, "to": to,
                        "ok": false, "message": msg }),
                    );
                }
            }
        }

        Ok(json!({ "total": items.len(), "sent": sent, "failed": failed, "items": items }))
    }
}

#[cfg(test)]
mod bd_tests {
    use super::{bd_mmdd, birthday_from_user, json, Value};

    #[test]
    fn parses_common_birthday_text() {
        assert_eq!(bd_mmdd("2026-12-06").as_deref(), Some("12-06"));
        assert_eq!(bd_mmdd("1990-07-18").as_deref(), Some("07-18"));
        assert_eq!(bd_mmdd("12-06").as_deref(), Some("12-06"));
        assert_eq!(bd_mmdd("12/6").as_deref(), Some("12-06"));
        assert_eq!(bd_mmdd("1206").as_deref(), Some("12-06"));
        assert_eq!(bd_mmdd("12月6日").as_deref(), Some("12-06"));
        assert_eq!(bd_mmdd("7月18日").as_deref(), Some("07-18"));
        assert_eq!(bd_mmdd(""), None);
        assert_eq!(bd_mmdd("未填"), None);
    }

    #[test]
    fn reads_custom_field_text_value_object() {
        // 飞书真实返回：custom_attrs 里 value 是 { "text": "..." } 对象
        let u: Value = json!({
            "open_id": "ou_x",
            "custom_attrs": [
                { "id": "C-7439210316237963267", "type": "TEXT", "value": { "text": "简介" } },
                { "id": "C-7548711035915911169", "type": "TEXT", "value": { "text": "2026-12-06" } }
            ]
        });
        assert_eq!(
            birthday_from_user(&u, "C-7548711035915911169").as_deref(),
            Some("12-06")
        );
        // 换 key 只命中简介那条 → 不是日期，忽略
        assert_eq!(
            birthday_from_user(&u, "C-7439210316237963267").as_deref(),
            None
        );
        // 多值数组 + 字符串两种写法
        let u2: Value = json!({
            "custom_attrs": [
                { "id": "C-7548711035915911169", "type": "TEXT", "value": [{ "text": "7月18日" }] },
                { "id": "C-2", "type": "TEXT", "value": "12/6" }
            ]
        });
        assert_eq!(
            birthday_from_user(&u2, "C-7548711035915911169").as_deref(),
            Some("07-18")
        );
        assert_eq!(birthday_from_user(&u2, "C-2").as_deref(), Some("12-06"));
    }
}
