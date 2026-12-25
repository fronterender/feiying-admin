//! 文件查看模块：输入 user_access_token，以该用户身份遍历其云盘与知识库文件。
//!
//! 覆盖三个来源：
//! 1. 云盘（我的云空间）：`GET /open-apis/drive/v1/files`，folder_token 为空取根目录，
//!    再对每个 folder 递归翻页拉取子文件（接口本身不递归）；
//! 2. 知识库（团队/个人知识空间）：`GET /open-apis/wiki/v2/spaces` 列出可见空间，
//!    再对每个空间 `GET /open-apis/wiki/v2/spaces/:space_id/nodes` 递归拉取节点；
//! 3. 我的文档库：`GET /open-apis/wiki/v2/spaces/my_library/nodes`（space_id 可直接用 my_library）。
//!
//! 单个来源失败（权限不足、资源不存在等）不中断整体查询：失败原因汇总为 `warnings`，
//! 若上游明确列出缺失的 scope，则解析为 `required_scopes`，前端拼成开发者后台可批量导入的 JSON。

use async_trait::async_trait;
use chrono::{DateTime, Local, Utc};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};

use serde_json::Value;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::{FieldSpec, FieldType, ModuleContext, ModuleError, ModuleMeta, WorkModule};

/// 知识库接口的下一个可用发送时刻（全局串行预约）。
static WIKI_SLOT: OnceLock<Mutex<Instant>> = OnceLock::new();
/// 本次查询命中接口频控（限流）的次数，用于在提示里告知用户。
static THROTTLE_HITS: AtomicUsize = AtomicUsize::new(0);
/// 查询进行中的标记，供前端轮询进度。
static PROGRESS_RUNNING: AtomicBool = AtomicBool::new(false);
/// 已检索到的文件条数（含尚未返回给前端的部分）。
static PROGRESS_FILES: AtomicUsize = AtomicUsize::new(0);
/// 已发出的上游请求数。
static PROGRESS_REQUESTS: AtomicUsize = AtomicUsize::new(0);
/// 用户点击「中止查询」后置位，遍历循环逐步退出。
static CANCEL: AtomicBool = AtomicBool::new(false);

/// 云盘每页条数（接口上限 200）。
const DRIVE_PAGE: u32 = 200;
/// 知识库节点每页条数（接口上限 50）。
const WIKI_PAGE: u32 = 50;
/// 知识空间列表每页条数（接口上限 50）。
const SPACE_PAGE: u32 = 50;
/// 结果条数上限，防止超大企业盘拖垮页面。
const MAX_FILES: usize = 5000;
/// 目录递归深度上限。
const MAX_DEPTH: usize = 12;
/// 单个目录最多翻页次数（每页 200 条）
const MAX_PAGES_PER_DIR: usize = 10;
/// 知识库节点接口另有 100 次/分钟的独立频控（600ms 间隔），比全局更紧时以它为准。
const WIKI_INTERVAL_MS: u64 = 600;
/// 命中频控（429 / 99991400）时的最大重试次数。
const RETRY_MAX: usize = 3;
/// 断点缓存期：打断（关机、关页面、进程退出）后 2 小时内再查询，可接着剩余部分继续。
const CACHE_TTL_SECS: i64 = 2 * 60 * 60;

use crate::ratelimit::{global_slot, reserve_slot, wait_slot, GLOBAL_INTERVAL};

/// 等到指定时刻（用于频控退避）。
async fn wait_until(at: Instant) {
    let now = Instant::now();
    if at > now {
        tokio::time::sleep(at - now).await;
    }
}

/// 限流退避时长：优先用 Retry-After，没有则按 800ms 指数退避。
fn retry_delay(headers: &reqwest::header::HeaderMap, attempt: usize) -> Duration {
    headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
        .unwrap_or_else(|| Duration::from_millis(800 * (1u64 << attempt)))
}

#[derive(Serialize, Deserialize, Clone)]
pub struct FileItem {
    pub name: String,
    /// 类型展示文案（文件夹 / 文档 / 表格 …）
    pub kind: String,
    /// 来源：drive | wiki | personal
    pub source: String,
    /// 来源名称：云空间 / 知识空间名 / 我的文档库
    pub source_name: String,
    /// 所在路径（父级链）
    pub path: String,
    /// 更新时间
    pub modified_at: String,
    /// 可访问链接（云盘文件有，知识库节点为空）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct FileSummary {
    pub total: usize,
    pub drive: usize,
    pub wiki: usize,
    pub personal: usize,
    /// 因“所有者不是当前用户”被过滤掉的条数
    pub filtered: usize,
}

#[derive(Serialize)]
pub struct FileViewOutput {
    pub files: Vec<FileItem>,
    pub summary: FileSummary,
    /// 权限不足 / 资源不存在等失败信息，前端在列表上方展示
    pub warnings: Vec<String>,
    /// 上游明确列出的缺失 scope，前端拼成可导入开发者后台的 JSON
    pub required_scopes: Vec<String>,
    /// 当前 token 对应的用户（拿不到则 None）
    pub identity: Option<String>,
    pub elapsed_ms: u64,
    pub queried_at: String,
    /// 本次查询开始时，断点里已经检索到的条数（0 表示全新开始）
    pub resumed_files: usize,
    /// true 表示直接复用上次已完成的完整结果，没有再发请求
    pub cached: bool,
    /// true 表示被用户中止
    pub aborted: bool,
    /// 断点状态的人类可读描述，如「云盘：我的云空间（第 2 页）」
    pub checkpoint: String,
    /// 本次查询 ID，与断点文件同名保存；续查沿用
    pub query_id: String,
    /// 断点缓存期（秒），当前为 2 小时
    pub cache_ttl_secs: i64,
    /// 缓存到期时刻（HH:MM），到期后断点失效需重新扫描
    pub cache_expires_at: String,
}

// ----- 断点续查（同一 uat 接着上次查询的位置继续） -----

/// 数据目录（仅打包发布版使用）：可执行文件同目录下 `platform_data`，
/// 不受启动目录影响；不可写时回退用户主目录的 `.platform` 兜底。
/// 开发版（debug）断点只放内存，不落盘、不建目录。
fn data_dir() -> std::path::PathBuf {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let cwd = std::env::current_dir().ok().filter(|p| p.is_dir());
    let dir = exe_dir
        .or(cwd)
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join(".platform_data");
    if std::fs::create_dir_all(&dir).is_ok() {
        return dir;
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    std::path::PathBuf::from(home).join(".platform")
}

fn checkpoint_path() -> std::path::PathBuf {
    data_dir().join("file_view_checkpoint.json")
}

/// uat 指纹：用于判断「是不是同一个 token」，不落明文。
fn uat_fingerprint(token: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    "platform-file-view".hash(&mut h);
    token.hash(&mut h);
    format!("{:016x}", h.finish())
}

/// 待遍历的云盘目录（page_token 记的是「下次从这个游标继续」）。
#[derive(Serialize, Deserialize, Clone, Default)]
struct SavedDir {
    folder: Option<String>,
    path: String,
    depth: usize,
    page_token: Option<String>,
    page: usize,
}

/// 待遍历的知识库节点位置（space + parent_node_token）。
#[derive(Serialize, Deserialize, Clone, Default)]
struct SavedNode {
    space_id: String,
    space_name: String,
    source: String,
    parent: Option<String>,
    path: String,
    depth: usize,
    page_token: Option<String>,
    page: usize,
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct Checkpoint {
    uat_hash: String,
    /// drive | wiki | done
    stage: String,
    items: Vec<FileItem>,
    drive_queue: Vec<SavedDir>,
    wiki_queue: Vec<SavedNode>,
    visited: Vec<String>,
    filtered: usize,
    missing_owner: usize,
    wiki_missing: usize,
    requests: usize,
    warnings: Vec<String>,
    scopes: Vec<String>,
    identity: Option<String>,
    complete: bool,
    updated_at: String,
    /// 本次查询 ID：新查询生成一次，续查沿用；同时落盘到断点文件
    #[serde(default)]
    query_id: String,
    /// 查询创建时间（unix 秒）
    #[serde(default)]
    created_at_ts: i64,
    /// 最后一次保存时间（unix 秒），用于计算 2 小时断点缓存期
    #[serde(default)]
    updated_at_ts: i64,
}

/// 断点需跨进程、跨重启存活（缓存期 2 小时），因此始终落盘；
/// 数据经 `secure_store` 加密写入 `platform_data/file_view_checkpoint.json`。
const PERSIST_TO_DISK: bool = true;

static MEM_CHECKPOINT: std::sync::OnceLock<std::sync::Mutex<Option<String>>> =
    std::sync::OnceLock::new();

fn mem_checkpoint() -> &'static std::sync::Mutex<Option<String>> {
    MEM_CHECKPOINT.get_or_init(|| std::sync::Mutex::new(None))
}

/// 当前查询 ID（进程内共享给 progress 接口，避免每次轮询都读盘）。
static ACTIVE_QUERY_ID: OnceLock<Mutex<String>> = OnceLock::new();
/// 断点缓存到期时间（unix 秒）。
static CACHE_UNTIL_TS: AtomicI64 = AtomicI64::new(0);

fn now_secs() -> i64 {
    Local::now().timestamp()
}

fn active_query_slot() -> &'static Mutex<String> {
    ACTIVE_QUERY_ID.get_or_init(|| Mutex::new(String::new()))
}

fn set_active_query(id: &str) {
    if let Ok(mut slot) = active_query_slot().lock() {
        *slot = id.to_string();
    }
}

fn active_query() -> String {
    active_query_slot()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

/// 缓存到期时间点（不早于断点里记录的保存时间）。
fn cache_until_ts() -> i64 {
    let stat = CACHE_UNTIL_TS.load(Ordering::Relaxed);
    if stat > 0 {
        return stat;
    }
    if let Some(ck) = load_checkpoint() {
        if ck.updated_at_ts > 0 {
            let until = ck.updated_at_ts + CACHE_TTL_SECS;
            CACHE_UNTIL_TS.store(until, Ordering::Relaxed);
            return until;
        }
    }
    0
}

fn fmt_hhmm(ts: i64) -> String {
    if ts <= 0 {
        return String::new();
    }
    match DateTime::<Utc>::from_timestamp(ts, 0) {
        Some(dt) => dt.with_timezone(&Local).format("%H:%M").to_string(),
        None => String::new(),
    }
}

/// 断点是否已超出缓存期（无时间戳的旧断点视为有效，兼容历史文件）。
fn checkpoint_expired(last_saved: i64, now: i64) -> bool {
    last_saved > 0 && now - last_saved > CACHE_TTL_SECS
}

/// 生成查询 ID：日期+时分秒 + 4 位随机，便于在断点文件与页面提示里对上号。
fn new_query_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!(
        "q{}-{:04x}",
        Local::now().format("%m%d%H%M%S"),
        (nanos / 1000) % 0xffff
    )
}

fn load_checkpoint() -> Option<Checkpoint> {
    let raw = if !PERSIST_TO_DISK {
        mem_checkpoint().lock().ok()?.clone()?
    } else {
        crate::secure_store::read_text(&checkpoint_path())?
    };
    let ck = serde_json::from_str::<Checkpoint>(&raw).ok()?;
    let last = if ck.updated_at_ts > 0 {
        ck.updated_at_ts
    } else {
        ck.created_at_ts
    };
    if checkpoint_expired(last, now_secs()) {
        clear_checkpoint();
        return None;
    }
    Some(ck)
}

fn save_checkpoint(ck: &Checkpoint) {
    // 用户已中止就不再保存，避免把被清空的记录又写回去
    if CANCEL.load(Ordering::Relaxed) {
        return;
    }
    let now = now_secs();
    let mut snap = ck.clone();
    snap.updated_at_ts = now;
    let raw = match serde_json::to_string(&snap) {
        Ok(r) => r,
        Err(_) => return,
    };
    if !snap.query_id.is_empty() {
        set_active_query(&snap.query_id);
    }
    CACHE_UNTIL_TS.store(now + CACHE_TTL_SECS, Ordering::Relaxed);
    if !PERSIST_TO_DISK {
        if let Ok(mut slot) = mem_checkpoint().lock() {
            *slot = Some(raw);
        }
        return;
    }
    let path = checkpoint_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    crate::secure_store::write_text(&path, &raw);
}

fn clear_checkpoint() {
    CACHE_UNTIL_TS.store(0, Ordering::Relaxed);
    if let Ok(mut slot) = active_query_slot().lock() {
        slot.clear();
    }
    if !PERSIST_TO_DISK {
        if let Ok(mut slot) = mem_checkpoint().lock() {
            *slot = None;
        }
        return;
    }
    let _ = std::fs::remove_file(checkpoint_path());
}

/// 单页云盘结果。
#[derive(Default)]
struct DrivePage {
    items: Vec<FileItem>,
    folders: Vec<(String, String, usize)>,
    filtered: usize,
    missing_owner: usize,
    warn: Option<String>,
    scopes: Vec<String>,
    has_more: bool,
    next_page_token: Option<String>,
}

/// 单页知识库节点结果。
#[derive(Default)]
struct WikiPage {
    items: Vec<FileItem>,
    children: Vec<(String, String, usize)>,
    filtered: usize,
    missing_owner: usize,
    warn: Option<String>,
    scopes: Vec<String>,
    has_more: bool,
    next_page_token: Option<String>,
}

pub struct FileViewModule;

// ----- 开放平台响应外层 -----
#[derive(Deserialize)]
struct Envelope<T> {
    #[serde(default)]
    code: i32,
    #[serde(default)]
    msg: String,
    /// Option 字段缺省即为 None，不能加 serde(default)（会给 T 带上 Default 约束）
    data: Option<T>,
}

#[derive(Deserialize, Default)]
struct UserInfoData {
    #[serde(default)]
    name: String,
    #[serde(default)]
    en_name: String,
    #[serde(default)]
    open_id: String,
}

#[derive(Deserialize, Default)]
struct DriveFile {
    #[serde(default)]
    name: String,
    #[serde(default)]
    token: String,
    #[serde(default, rename = "type")]
    file_type: String,
    /// 文件所有者 open_id（需要“获取用户 ID”字段权限，缺失时为空）
    #[serde(default)]
    owner_id: String,
    #[serde(default)]
    modified_time: String,
    #[serde(default)]
    url: String,
}

#[derive(Deserialize, Default)]
struct DriveData {
    #[serde(default)]
    files: Vec<DriveFile>,
    #[serde(default)]
    page_token: Option<String>,
    #[serde(default)]
    has_more: bool,
}

#[derive(Deserialize, Default)]
struct WikiSpace {
    #[serde(default)]
    space_id: String,
    #[serde(default)]
    name: String,
}

#[derive(Deserialize, Default)]
struct SpacesData {
    #[serde(default)]
    items: Vec<WikiSpace>,
    #[serde(default)]
    page_token: Option<String>,
    #[serde(default)]
    has_more: bool,
}

#[derive(Deserialize, Default)]
struct WikiNode {
    #[serde(default)]
    node_token: String,
    /// 节点类型：真实接口返回 "doc"/"docx"/"sheet"/"bitable"/"mindnote"/"file"/"slides"/"folder"/"catalog"，
    /// 同时兼容数字枚举（1 Doc … 9 Folder … 10 Catalog），避免整段解析失败。
    #[serde(default, deserialize_with = "de_any_str")]
    obj_type: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    has_child: bool,
    #[serde(default)]
    obj_edit_time: String,
    /// 文档所有者 open_id（可能为空：无权限或字段未返回）
    #[serde(default)]
    owner: String,
    /// 文档创建者 open_id（owner 为空时用作兜底判断）
    #[serde(default)]
    creator: String,
}

fn de_any_str<'de, D>(d: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    let v = Value::deserialize(d).unwrap_or(Value::Null);
    Ok(match v {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s,
        _ => String::new(),
    })
}

#[derive(Deserialize, Default)]
struct NodesData {
    #[serde(default)]
    items: Vec<WikiNode>,
    #[serde(default)]
    page_token: Option<String>,
    #[serde(default)]
    has_more: bool,
}

/// 收集失败提示与缺失权限。
struct Probe {
    warns: Vec<String>,
    scopes: Vec<String>,
}

impl Probe {
    fn new() -> Self {
        Self {
            warns: Vec::new(),
            scopes: Vec::new(),
        }
    }

    fn note(&mut self, line: String) {
        if !self.warns.contains(&line) && self.warns.len() < 60 {
            self.warns.push(line);
        }
    }

    fn fail(&mut self, label: &str, code: i32, status: u16, msg: &str) {
        for s in extract_scopes(msg) {
            if !self.scopes.contains(&s) {
                self.scopes.push(s);
            }
        }
        self.note(format!(
            "{label}：{}（code {code}，HTTP {status}）",
            explain(code, msg)
        ));
    }
}

/// 把上游 code 翻译成可读提示。
fn explain(code: i32, msg: &str) -> String {
    match code {
        99991663 | 99991661 | 99991668 => "token 无效或已过期，请重新授权".to_string(),
        99991679 => {
            "user_access_token 缺少用户身份权限（scope）：把权限清单导入开发者后台、重新授权后再查"
                .to_string()
        }
        99991672 => {
            "缺少接口权限：应用未开通对应权限（scope），请在开发者后台申请并发布版本".to_string()
        }
        99991673 => "应用未获得该资源的访问权限".to_string(),
        131006 => "缺少知识库权限：当前用户不是该空间成员，或没有该节点阅读权限".to_string(),
        131005 | 1061003 => "资源不存在：空间或节点已被删除/移动".to_string(),
        131004 => "用户身份无效：token 对应用户校验失败".to_string(),
        131002 | 1061002 => "请求参数不合法".to_string(),
        1061004 => "无权访问该云盘目录：当前用户没有该文件夹的查看权限".to_string(),
        1061005 => "鉴权失败：请确认使用的是 user_access_token".to_string(),
        1061007 => "文件已被删除".to_string(),
        1064001 => "分页参数超出上限".to_string(),
        _ => {
            if msg.is_empty() {
                "开放平台返回错误".to_string()
            } else {
                msg.to_string()
            }
        }
    }
}

/// 从上游 msg 里解析缺失的 scope，例如
/// `required one of these privileges under the user identity: [wiki:wiki, wiki:wiki.readonly, wiki:space:retrieve]`
fn extract_scopes(msg: &str) -> Vec<String> {
    let chars: Vec<char> = msg.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' {
            if let Some(rel) = chars[i + 1..].iter().position(|c| *c == ']') {
                let inner: String = chars[i + 1..i + 1 + rel].iter().collect();
                for part in inner.split(',') {
                    let s = part.trim();
                    let looks_like_scope = s.contains(':')
                        && s.chars().all(|c| {
                            c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '.' | '-')
                        })
                        && !s.is_empty();
                    if looks_like_scope && !out.contains(&s.to_string()) {
                        out.push(s.to_string());
                    }
                }
                i = i + 1 + rel + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

impl FileViewModule {
    pub fn new() -> Self {
        Self
    }

    fn required_str(input: &serde_json::Value, key: &str) -> Result<String, ModuleError> {
        let v = input
            .get(key)
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .trim();
        if v.is_empty() {
            return Err(ModuleError::InvalidInput(format!("{key} 不能为空")));
        }
        Ok(v.trim_start_matches("Bearer ").trim().to_string())
    }

    /// 发 GET 请求并解析统一 envelope。
    ///
    /// 发送前按接口频控策略预约槽位（云盘 10 次/秒、知识库 100 次/分钟），
    /// 命中限流（HTTP 429 或业务码 99991400）时按 Retry-After / 指数退避重试。
    async fn get<T: DeserializeOwned>(
        client: &reqwest::Client,
        url: &str,
        token: &str,
        query: &[(&str, String)],
    ) -> Result<(i32, String, Option<T>, u16), ModuleError> {
        // 知识库接口另有 100 次/分钟的独立频控；云盘只受全局槽约束
        let is_wiki = url.contains("/wiki/");

        let mut attempt = 0usize;
        loop {
            // 先占全局槽（总 QPS ≤ ~14 次/秒），知识库再叠加自身的 600ms 间隔，取较晚的那个时刻
            let global = reserve_slot(global_slot(), GLOBAL_INTERVAL);
            let api = if is_wiki {
                reserve_slot(&WIKI_SLOT, Duration::from_millis(WIKI_INTERVAL_MS))
            } else {
                global
            };
            wait_slot(global.max(api)).await;

            let resp = client
                .get(url)
                .bearer_auth(token)
                .query(query)
                .send()
                .await
                .map_err(|e| ModuleError::Network(e.to_string()))?;
            PROGRESS_REQUESTS.fetch_add(1, Ordering::Relaxed);

            let status = resp.status().as_u16();
            // 限流响应可能是 HTTP 429，也可能是 HTTP 200 + 业务码 99991400
            if status == 429 && attempt < RETRY_MAX {
                THROTTLE_HITS.fetch_add(1, Ordering::Relaxed);
                let backoff = retry_delay(resp.headers(), attempt);
                crate::ratelimit::push_back(backoff);
                let _ = resp.text().await;
                attempt += 1;
                wait_until(Instant::now() + backoff).await;
                continue;
            }

            let body: Envelope<T> = resp
                .json()
                .await
                .map_err(|e| ModuleError::Network(format!("解析响应失败：{e}")))?;

            if body.code == 99991400 && attempt < RETRY_MAX {
                THROTTLE_HITS.fetch_add(1, Ordering::Relaxed);
                let backoff = Duration::from_millis(800 * (1u64 << attempt));
                crate::ratelimit::push_back(backoff);
                attempt += 1;
                wait_until(Instant::now() + backoff).await;
                continue;
            }

            return Ok((body.code, body.msg, body.data, status));
        }
    }

    /// 用应用凭证换 tenant_access_token（应用身份）。
    async fn tenant_token(
        client: &reqwest::Client,
        base: &str,
        app_id: &str,
        secret: &str,
    ) -> Result<String, ModuleError> {
        #[derive(serde::Deserialize)]
        struct TokenResp {
            code: i32,
            #[serde(default)]
            msg: String,
            #[serde(default)]
            tenant_access_token: String,
        }
        let url = format!("{base}/open-apis/auth/v3/tenant_access_token/internal");
        let payload = serde_json::json!({ "app_id": app_id, "app_secret": secret });
        let Some((_status, text)) = crate::api_log::send(
            "文件预览",
            client.post(url).json(&payload),
            Some(payload.clone()),
        )
        .await
        else {
            return Err(ModuleError::Network("请求没有发出去".to_string()));
        };
        let body: TokenResp = serde_json::from_str(&text)
            .map_err(|e| ModuleError::Network(format!("解析鉴权响应失败：{e}")))?;
        if body.code == 0 && !body.tenant_access_token.is_empty() {
            return Ok(body.tenant_access_token);
        }
        Err(ModuleError::UpstreamAuth(format!(
            "应用凭证无效或应用未发布（code {}，{}）",
            body.code, body.msg
        )))
    }

    /// user_access_token 对应的用户信息。
    async fn identity(
        client: &reqwest::Client,
        base: &str,
        token: &str,
        probe: &mut Probe,
    ) -> (Option<String>, String) {
        let url = format!("{base}/open-apis/authen/v1/user_info");
        match Self::get::<UserInfoData>(client, &url, token, &[]).await {
            Ok((0, _, Some(d), _)) => {
                let name = if d.name.trim().is_empty() {
                    d.en_name
                } else {
                    d.name
                };
                let label = if name.trim().is_empty() {
                    Some(d.open_id.clone())
                } else if d.open_id.is_empty() {
                    Some(name)
                } else {
                    Some(format!("{name}（{}）", d.open_id))
                };
                (label, d.open_id)
            }
            Ok((code, msg, _, status)) => {
                probe.fail("读取用户信息", code, status, &msg);
                (None, String::new())
            }
            Err(e) => {
                probe.note(format!("读取用户信息：{}", e.message()));
                (None, String::new())
            }
        }
    }

    /// 云盘：抓「一个目录的一页」，返回结果并把游标交给调用方保存。
    async fn drive_page(
        client: &reqwest::Client,
        base: &str,
        token: &str,
        dir: &SavedDir,
        me: &str,
    ) -> DrivePage {
        let url = format!("{base}/open-apis/drive/v1/files");
        let mut out = DrivePage::default();

        let mut query: Vec<(&str, String)> = vec![
            ("page_size", DRIVE_PAGE.to_string()),
            ("user_id_type", "open_id".to_string()),
        ];
        if let Some(t) = &dir.folder {
            query.push(("folder_token", t.clone()));
        }
        if let Some(t) = &dir.page_token {
            query.push(("page_token", t.clone()));
        }

        let (code, msg, data, status) =
            match Self::get::<DriveData>(client, &url, token, &query).await {
                Ok(v) => v,
                Err(e) => {
                    out.warn = Some(format!("云盘「{}」：{}", dir.path, e.message()));
                    return out;
                }
            };
        if code != 0 {
            out.scopes = extract_scopes(&msg);
            out.warn = Some(format!(
                "云盘「{}」：{}（code {code}，HTTP {status}）",
                dir.path,
                explain(code, &msg)
            ));
            return out;
        }
        let Some(d) = data else { return out };
        for f in d.files {
            if f.file_type == "folder" {
                if !f.token.is_empty() {
                    out.folders.push((
                        f.token.clone(),
                        format!(
                            "{} / {}",
                            dir.path,
                            if f.name.trim().is_empty() {
                                "未命名文件夹"
                            } else {
                                &f.name
                            }
                        ),
                        dir.depth + 1,
                    ));
                }
                continue;
            }
            // 只保留当前用户作为所有者的文件；拿不到所有者信息时按保留处理
            if f.owner_id.trim().is_empty() {
                out.missing_owner += 1;
            } else if !me.is_empty() && f.owner_id != me {
                out.filtered += 1;
                continue;
            }
            out.items.push(FileItem {
                name: if f.name.trim().is_empty() {
                    f.token.clone()
                } else {
                    f.name
                },
                kind: drive_kind(&f.file_type),
                source: "drive".to_string(),
                source_name: "我的云空间".to_string(),
                path: dir.path.clone(),
                modified_at: fmt_ts(&f.modified_time),
                url: if f.url.is_empty() { None } else { Some(f.url) },
            });
        }

        out.has_more = d.has_more;
        if d.has_more {
            if let Some(t) = d.page_token {
                if !t.is_empty() {
                    out.next_page_token = Some(t);
                }
            }
        }
        out
    }

    /// 知识空间列表（团队 + 个人旧版空间）。
    async fn list_spaces(
        client: &reqwest::Client,
        base: &str,
        token: &str,
        probe: &mut Probe,
        requests: &mut usize,
    ) -> Vec<(String, String)> {
        let url = format!("{base}/open-apis/wiki/v2/spaces");
        let mut out: Vec<(String, String)> = Vec::new();
        let mut page_token: Option<String> = None;

        loop {
            *requests += 1;

            let mut query: Vec<(&str, String)> = vec![("page_size", SPACE_PAGE.to_string())];
            if let Some(t) = &page_token {
                query.push(("page_token", t.clone()));
            }
            let (code, msg, data, status) =
                match Self::get::<SpacesData>(client, &url, token, &query).await {
                    Ok(v) => v,
                    Err(e) => {
                        probe.note(format!("知识空间列表：{}", e.message()));
                        break;
                    }
                };
            if code != 0 {
                probe.fail("知识空间列表", code, status, &msg);
                break;
            }

            let data = data.unwrap_or_default();
            for s in data.items {
                if !s.space_id.is_empty() {
                    out.push((s.space_id.clone(), s.name.clone()));
                }
            }
            if !data.has_more {
                break;
            }
            match data.page_token {
                Some(t) if !t.is_empty() => page_token = Some(t),
                _ => break,
            }
        }
        out
    }

    /// 知识库：抓「一个节点位置的一页」，返回结果并把游标交给调用方保存。
    #[allow(clippy::too_many_arguments)]
    async fn wiki_page(
        client: &reqwest::Client,
        base: &str,
        token: &str,
        node: &SavedNode,
        me: &str,
    ) -> WikiPage {
        let url = format!("{base}/open-apis/wiki/v2/spaces/{}/nodes", node.space_id);
        let mut out = WikiPage::default();

        let mut query: Vec<(&str, String)> = vec![("page_size", WIKI_PAGE.to_string())];
        if let Some(t) = &node.parent {
            query.push(("parent_node_token", t.clone()));
        }
        if let Some(t) = &node.page_token {
            query.push(("page_token", t.clone()));
        }

        let (code, msg, data, status) =
            match Self::get::<NodesData>(client, &url, token, &query).await {
                Ok(v) => v,
                Err(e) => {
                    out.warn = Some(format!("「{}」节点列表：{}", node.space_name, e.message()));
                    return out;
                }
            };
        if code != 0 {
            out.scopes = extract_scopes(&msg);
            out.warn = Some(format!(
                "「{}」节点列表：{}（code {code}，HTTP {status}）",
                node.space_name,
                explain(code, &msg)
            ));
            return out;
        }
        let Some(d) = data else { return out };
        for n in d.items {
            // 有子节点就继续下钻
            if n.has_child && !n.node_token.is_empty() {
                out.children.push((
                    n.node_token.clone(),
                    format!(
                        "{} / {}",
                        node.path,
                        if n.title.trim().is_empty() {
                            "未命名节点"
                        } else {
                            &n.title
                        }
                    ),
                    node.depth + 1,
                ));
            }
            // 9 = 文件夹，10 = 目录：只用于下钻，不作为结果展示
            let ot = n.obj_type.trim();
            if ot == "folder" || ot == "catalog" || ot == "9" || ot == "10" {
                continue;
            }
            // 只保留当前用户作为所有者的节点；owner 为空时用 creator 兜底，都为空则保留并计数
            let owner = if n.owner.trim().is_empty() {
                n.creator.trim().to_string()
            } else {
                n.owner.trim().to_string()
            };
            if owner.is_empty() {
                out.missing_owner += 1;
            } else if !me.is_empty() && owner != me {
                out.filtered += 1;
                continue;
            }
            out.items.push(FileItem {
                name: if n.title.trim().is_empty() {
                    n.node_token.clone()
                } else {
                    n.title
                },
                kind: wiki_kind(&n.obj_type),
                source: node.source.clone(),
                source_name: node.space_name.clone(),
                path: node.path.clone(),
                modified_at: fmt_ts(&n.obj_edit_time),
                url: None,
            });
        }

        out.has_more = d.has_more;
        if d.has_more {
            if let Some(t) = d.page_token {
                if !t.is_empty() {
                    out.next_page_token = Some(t);
                }
            }
        }
        out
    }
}

#[async_trait]
impl WorkModule for FileViewModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "file_view".to_string(),
            title: "文件查看".to_string(),
            description: "以用户身份（授权拿 uat）或应用身份（凭证换 tenant token）查看云盘、知识库与我的文档库中的文件。".to_string(),
            icon: "doc".to_string(),
            version: "0.1.0".to_string(),
            inputs: vec![FieldSpec {
                key: "user_access_token".to_string(),
                label: "user_access_token".to_string(),
                field_type: FieldType::Password,
                required: false,
                placeholder: Some("用户身份需 user_access_token（u- 开头），应用身份用凭证".to_string()),
                default: None,
            }],
            has_demo: false,
            subtitle: Some("File Explorer".to_string()),
            category: None,
            icon_bg: Some("cyan".to_string()),
            meta_left: Some("云盘 + 知识库全量文件".to_string()),
            meta_right: None,
            status_dot: None,
        }
    }

    async fn run(
        &self,
        input: serde_json::Value,
        ctx: &ModuleContext,
    ) -> Result<serde_json::Value, ModuleError> {
        let start = Instant::now();
        let base = std::env::var("FEISHU_OPEN_BASE")
            .unwrap_or_else(|_| "https://open.feishu.cn".to_string());
        let base = base.trim_end_matches('/').to_string();

        // 身份：应用身份用凭证换 tenant_access_token；用户身份用 uat（授权得到或手填）
        let identity_mode = input
            .get("identity")
            .and_then(|v| v.as_str())
            .unwrap_or("user")
            .trim()
            .to_string();

        let (token, seed) = if identity_mode == "app" {
            let app_id = Self::required_str(&input, "app_id")?;
            // 前端只选凭证时不带明文密钥，这里按 AppID 从本机加密存储里取
            let secret = input
                .get("app_secret")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .trim()
                .to_string();
            // 直接录 token 的 TAT/UAT 凭证：不换、不刷新，到期由人手动更新
            let cred_id = input
                .get("cred_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let direct = match crate::credentials::direct_token(&cred_id, &app_id) {
                Ok(Some((tok, _exp))) => Some(tok),
                Ok(None) => None,
                Err(msg) => return Err(ModuleError::InvalidInput(msg)),
            };
            let t = if let Some(tok) = direct {
                tok
            } else {
                let secret = if secret.is_empty() {
                    crate::credentials::secret_for(&app_id).unwrap_or_default()
                } else {
                    secret
                };
                if secret.is_empty() {
                    return Err(ModuleError::InvalidInput(
                        "这条凭证没有可直接用的 token，也没有保存 App Secret：请在凭证管理里补全密钥或录入 token".to_string(),
                    ));
                }
                Self::tenant_token(&ctx.http, &base, &app_id, &secret).await?
            };
            // 应用身份指纹 = app_id + TAT 哈希：换到新 TAT 视为换了身份，旧断点作废；
            // 同一 TAT（后端缓存到过期前 2 分钟）期间仍可续查。
            (t.clone(), format!("app:{app_id}:{}", uat_fingerprint(&t)))
        } else {
            let t = Self::required_str(&input, "user_access_token")?;
            if t.starts_with("t-") {
                return Err(ModuleError::InvalidInput(
                    "用户身份需要 user_access_token（u- 开头），tenant token 无法代表用户访问云盘/知识库"
                        .to_string(),
                ));
            }
            (t.clone(), t)
        };
        let rescan = input
            .get("rescan")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        CANCEL.store(false, Ordering::Relaxed);
        THROTTLE_HITS.store(0, Ordering::Relaxed);
        PROGRESS_RUNNING.store(true, Ordering::Relaxed);

        let mut probe = Probe::new();
        let (identity, me) = if identity_mode == "app" {
            // tenant token 不能代表用户，跳过身份探测，直接显示「应用身份」
            (Some("应用身份".to_string()), String::new())
        } else {
            Self::identity(&ctx.http, &base, &token, &mut probe).await
        };

        // 同一 token 读回断点；uat / TAT 更新或强制重扫都清空从头开始
        let hash = uat_fingerprint(&seed);
        let (mut ck, fresh) = match load_checkpoint() {
            Some(c) if c.uat_hash == hash && !rescan => (c, false),
            _ => {
                clear_checkpoint();
                let ck = Checkpoint {
                    uat_hash: hash,
                    stage: "drive".to_string(),
                    drive_queue: vec![SavedDir {
                        folder: None,
                        path: "我的云空间".to_string(),
                        ..Default::default()
                    }],
                    ..Default::default()
                };
                (ck, true)
            }
        };
        // 每次查询开启即分配并落盘一个查询 ID；续查沿用原 ID
        if fresh || ck.query_id.is_empty() {
            ck.query_id = new_query_id();
            ck.created_at_ts = now_secs();
        }
        set_active_query(&ck.query_id);
        // 文件查看页只展示本次查询自己的错误：新查询先清掉上一次留下的提示
        if fresh {
            ck.warnings.clear();
        }
        if ck.stage.is_empty() {
            ck.stage = "drive".to_string();
        }
        if ck.stage == "drive" && ck.drive_queue.is_empty() && !ck.complete {
            ck.drive_queue.push(SavedDir {
                folder: None,
                path: "我的云空间".to_string(),
                ..Default::default()
            });
        }
        for w in probe.warns.drain(..) {
            if !ck.warnings.contains(&w) {
                ck.warnings.push(w);
            }
        }
        if let Some(v) = identity.clone() {
            ck.identity = Some(v);
        }

        // 上次已完整跑完：直接复用结果，不再重复请求上游
        if ck.complete {
            PROGRESS_FILES.store(ck.items.len(), Ordering::Relaxed);
            PROGRESS_REQUESTS.store(ck.requests, Ordering::Relaxed);
            PROGRESS_RUNNING.store(false, Ordering::Relaxed);
            let elapsed = start.elapsed().as_millis() as u64;
            return Ok(build_output(&ck, elapsed, ck.items.len(), true, false));
        }

        let resumed = ck.items.len();
        PROGRESS_FILES.store(resumed, Ordering::Relaxed);
        PROGRESS_REQUESTS.store(ck.requests, Ordering::Relaxed);
        save_checkpoint(&ck);

        // ---- 并发遍历 ----
        // 线程数按 CPU 核数走，限制在 3–5：每个 worker 负责「一个文件夹的一页」，
        // 拉完一页发现还有 page_token 就把它放回队列继续翻；发现子文件夹也放回队列，
        // 于是相当于当前线程递归进去，同时最多 3–5 个文件夹在并行查。
        let cpu = std::thread::available_parallelism()
            .map(|v| v.get())
            .unwrap_or(4);
        let workers = cpu.clamp(3, 5);
        println!("[文件查看] 并发线程数 {workers}（CPU {cpu} 核）");

        #[derive(Clone)]
        enum Task {
            Drive(SavedDir),
            Wiki(SavedNode),
        }

        let shared = Arc::new(Mutex::new(ck));
        let in_flight = Arc::new(AtomicUsize::new(0));
        let wiki_inited = Arc::new(AtomicBool::new(false));
        let last_save = Arc::new(Mutex::new(Instant::now()));
        let mut handles = Vec::new();

        for _ in 0..workers {
            let ck = Arc::clone(&shared);
            let in_flight = Arc::clone(&in_flight);
            let wiki_inited = Arc::clone(&wiki_inited);
            let last_save = Arc::clone(&last_save);
            let http = ctx.http.clone();
            let base = base.clone();
            let token = token.clone();
            let me = me.clone();

            handles.push(tokio::spawn(async move {
                loop {
                    if CANCEL.load(Ordering::Relaxed) {
                        return;
                    }

                    // 取任务：锁内挑一个目录并占一个在飞名额
                    let task: Option<Task> = {
                        let mut g = match ck.lock() {
                            Ok(v) => v,
                            Err(e) => e.into_inner(),
                        };
                        if g.complete {
                            return;
                        }
                        if g.items.len() >= MAX_FILES {
                            let note = format!("文件条数达到上限 {MAX_FILES}，本次查询结束");
                            if !g.warnings.contains(&note) {
                                g.warnings.push(note);
                            }
                            g.complete = true;
                            g.stage = "done".to_string();
                            drop(g);
                            save_shared(&ck, &last_save, true);
                            return;
                        }
                        let t = if g.stage == "drive" {
                            if g.drive_queue.is_empty() {
                                None
                            } else {
                                Some(Task::Drive(g.drive_queue.remove(0)))
                            }
                        } else if g.stage == "wiki" {
                            if g.wiki_queue.is_empty() {
                                None
                            } else {
                                Some(Task::Wiki(g.wiki_queue.remove(0)))
                            }
                        } else {
                            None
                        };
                        if t.is_some() {
                            in_flight.fetch_add(1, Ordering::SeqCst);
                        }
                        t
                    };

                    match task {
                        Some(Task::Drive(dir)) => {
                            let page =
                                FileViewModule::drive_page(&http, &base, &token, &dir, &me).await;
                            {
                                let mut g = match ck.lock() {
                                    Ok(v) => v,
                                    Err(e) => e.into_inner(),
                                };
                                g.requests += 1;
                                for sc in page.scopes.clone() {
                                    if !g.scopes.contains(&sc) {
                                        g.scopes.push(sc);
                                    }
                                }
                                if let Some(w) = page.warn.clone() {
                                    if !g.warnings.contains(&w) {
                                        g.warnings.push(w);
                                    }
                                }
                                g.filtered += page.filtered;
                                g.missing_owner += page.missing_owner;
                                for f in page.items.clone() {
                                    if g.items.len() < MAX_FILES {
                                        g.items.push(f);
                                    }
                                }
                                for (t, p, d) in page.folders.clone() {
                                    if d <= MAX_DEPTH {
                                        let key = format!("dir:{t}");
                                        if !g.visited.contains(&key) {
                                            g.visited.push(key);
                                            g.drive_queue.push(SavedDir {
                                                folder: Some(t),
                                                path: p,
                                                depth: d,
                                                ..Default::default()
                                            });
                                        }
                                    }
                                }
                                // 还有下一页：把同目录带着新 page_token 放回队列，谁闲谁接着翻
                                let next_page = dir.page + 1;
                                if page.has_more
                                    && page.next_page_token.is_some()
                                    && next_page < MAX_PAGES_PER_DIR
                                {
                                    let mut again = dir.clone();
                                    again.page_token = page.next_page_token.clone();
                                    again.page = next_page;
                                    g.drive_queue.push(again);
                                }
                                PROGRESS_FILES.store(g.items.len(), Ordering::Relaxed);
                                PROGRESS_REQUESTS.store(g.requests, Ordering::Relaxed);
                            }
                            in_flight.fetch_sub(1, Ordering::SeqCst);
                            save_shared(&ck, &last_save, false);
                        }
                        Some(Task::Wiki(node)) => {
                            let page =
                                FileViewModule::wiki_page(&http, &base, &token, &node, &me).await;
                            {
                                let mut g = match ck.lock() {
                                    Ok(v) => v,
                                    Err(e) => e.into_inner(),
                                };
                                g.requests += 1;
                                for sc in page.scopes.clone() {
                                    if !g.scopes.contains(&sc) {
                                        g.scopes.push(sc);
                                    }
                                }
                                if let Some(w) = page.warn.clone() {
                                    if !g.warnings.contains(&w) {
                                        g.warnings.push(w);
                                    }
                                }
                                g.filtered += page.filtered;
                                g.wiki_missing += page.missing_owner;
                                for f in page.items.clone() {
                                    if g.items.len() < MAX_FILES {
                                        g.items.push(f);
                                    }
                                }
                                for (t, p, d) in page.children.clone() {
                                    if d <= MAX_DEPTH {
                                        let key = format!("node:{}:{t}", node.space_id);
                                        if !g.visited.contains(&key) {
                                            g.visited.push(key);
                                            g.wiki_queue.push(SavedNode {
                                                space_id: node.space_id.clone(),
                                                space_name: node.space_name.clone(),
                                                source: node.source.clone(),
                                                parent: Some(t),
                                                path: p,
                                                depth: d,
                                                ..Default::default()
                                            });
                                        }
                                    }
                                }
                                let next_page = node.page + 1;
                                if page.has_more
                                    && page.next_page_token.is_some()
                                    && next_page < MAX_PAGES_PER_DIR
                                {
                                    let mut again = node.clone();
                                    again.page_token = page.next_page_token.clone();
                                    again.page = next_page;
                                    g.wiki_queue.push(again);
                                }
                                PROGRESS_FILES.store(g.items.len(), Ordering::Relaxed);
                                PROGRESS_REQUESTS.store(g.requests, Ordering::Relaxed);
                            }
                            in_flight.fetch_sub(1, Ordering::SeqCst);
                            save_shared(&ck, &last_save, false);
                        }
                        None => {
                            // 手上没任务：还有目录在飞就等它回来（它可能带回新的子目录）
                            if in_flight.load(Ordering::SeqCst) > 0 {
                                tokio::time::sleep(Duration::from_millis(50)).await;
                                continue;
                            }
                            let stage = ck
                                .lock()
                                .map(|g| g.stage.clone())
                                .unwrap_or_else(|e| e.into_inner().stage.clone());
                            if stage == "drive" {
                                // 云盘队列清空：由一个 worker 去拉知识空间列表，其余等它
                                if wiki_inited.swap(true, Ordering::SeqCst) {
                                    tokio::time::sleep(Duration::from_millis(50)).await;
                                    continue;
                                }
                                let mut sp = Probe::new();
                                let mut req = 0usize;
                                let spaces = FileViewModule::list_spaces(
                                    &http, &base, &token, &mut sp, &mut req,
                                )
                                .await;
                                {
                                    let mut g = match ck.lock() {
                                        Ok(v) => v,
                                        Err(e) => e.into_inner(),
                                    };
                                    g.requests += req;
                                    for w in sp.warns.clone() {
                                        if !g.warnings.contains(&w) {
                                            g.warnings.push(w);
                                        }
                                    }
                                    for sc in sp.scopes.clone() {
                                        if !g.scopes.contains(&sc) {
                                            g.scopes.push(sc);
                                        }
                                    }
                                    for (sid, name) in spaces {
                                        let display = if name.trim().is_empty() {
                                            sid.clone()
                                        } else {
                                            name.clone()
                                        };
                                        g.wiki_queue.push(SavedNode {
                                            space_id: sid,
                                            space_name: display.clone(),
                                            source: "wiki".to_string(),
                                            parent: None,
                                            path: display,
                                            depth: 0,
                                            ..Default::default()
                                        });
                                    }
                                    g.wiki_queue.push(SavedNode {
                                        space_id: "my_library".to_string(),
                                        space_name: "我的文档库".to_string(),
                                        source: "personal".to_string(),
                                        parent: None,
                                        path: "我的文档库".to_string(),
                                        depth: 0,
                                        ..Default::default()
                                    });
                                    g.stage = "wiki".to_string();
                                }
                                save_shared(&ck, &last_save, true);
                            } else if stage == "wiki" {
                                // 知识库队列也空了、且没有在飞的请求：全部遍历完成
                                let mut g = match ck.lock() {
                                    Ok(v) => v,
                                    Err(e) => e.into_inner(),
                                };
                                if g.wiki_queue.is_empty()
                                    && !g.complete
                                    && in_flight.load(Ordering::SeqCst) == 0
                                {
                                    g.complete = true;
                                    g.stage = "done".to_string();
                                }
                                let done = g.complete;
                                drop(g);
                                save_shared(&ck, &last_save, true);
                                if done {
                                    return;
                                }
                            }
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }));
        }
        for h in handles {
            let _ = h.await;
        }
        let mut ck = match Arc::try_unwrap(shared) {
            Ok(m) => m.into_inner().unwrap_or_default(),
            Err(e) => e.lock().map(|g| g.clone()).unwrap_or_default(),
        };
        let cancelled = CANCEL.load(Ordering::Relaxed);

        // 用户点了「中止查询」：丢弃断点与进度，什么都不留
        if cancelled {
            clear_checkpoint();
            PROGRESS_RUNNING.store(false, Ordering::Relaxed);
            PROGRESS_FILES.store(0, Ordering::Relaxed);
            PROGRESS_REQUESTS.store(0, Ordering::Relaxed);
            let mut out = Checkpoint::default();
            out.warnings
                .push("已中止查询，本次与之前的断点记录都已清空".to_string());
            let elapsed = start.elapsed().as_millis() as u64;
            return Ok(build_output(&out, elapsed, 0, false, true));
        }

        if ck.complete {
            ck.stage = "done".to_string();
            if ck.missing_owner > 0 {
                let note = format!(
                    "有 {} 个文件未返回所有者信息（可能缺少「获取用户 ID」字段权限），这些文件按保留处理",
                    ck.missing_owner
                );
                if !ck.warnings.contains(&note) {
                    ck.warnings.push(note);
                }
            }
            if ck.wiki_missing > 0 {
                let note = format!(
                    "知识库中有 {} 个节点未返回所有者信息，这些节点按保留处理",
                    ck.wiki_missing
                );
                if !ck.warnings.contains(&note) {
                    ck.warnings.push(note);
                }
            }
            let personal = ck.items.iter().filter(|f| f.source == "personal").count();
            if personal == 0 && ck.scopes.is_empty() {
                let note = "「我的文档库」没有返回任何文档：可能该账号个人库为空，或 token 缺少知识库查看权限（wiki:wiki）".to_string();
                if !ck.warnings.contains(&note) {
                    ck.warnings.push(note);
                }
            }
            save_checkpoint(&ck);
        }

        PROGRESS_RUNNING.store(false, Ordering::Relaxed);
        PROGRESS_FILES.store(ck.items.len(), Ordering::Relaxed);
        PROGRESS_REQUESTS.store(ck.requests, Ordering::Relaxed);
        let elapsed = start.elapsed().as_millis() as u64;
        Ok(build_output(&ck, elapsed, resumed, false, false))
    }
}

/// 并发遍历时的断点保存：默认按 900ms 节流，关键节点（阶段切换/达上限/完成）强制保存。
fn save_shared(ck: &Arc<Mutex<Checkpoint>>, last: &Arc<Mutex<Instant>>, force: bool) {
    if !force {
        let mut t = match last.lock() {
            Ok(v) => v,
            Err(e) => e.into_inner(),
        };
        if t.elapsed() < Duration::from_millis(900) {
            return;
        }
        *t = Instant::now();
    }
    let snap = ck.lock().map(|g| g.clone()).unwrap_or_default();
    save_checkpoint(&snap);
}

/// 中止当前查询并清空断点（前端「中止查询」按钮）。
pub fn abort_query() -> bool {
    CANCEL.store(true, Ordering::Relaxed);
    clear_checkpoint();
    PROGRESS_RUNNING.store(false, Ordering::Relaxed);
    PROGRESS_FILES.store(0, Ordering::Relaxed);
    PROGRESS_REQUESTS.store(0, Ordering::Relaxed);
    true
}

/// 断点所在位置的可读描述。
fn checkpoint_desc(ck: &Checkpoint) -> String {
    if ck.complete || ck.stage == "done" {
        return "已完成（结果已缓存，可直接复用）".to_string();
    }
    if ck.stage == "wiki" {
        if let Some(n) = ck.wiki_queue.first() {
            return format!("知识库「{}」{} 第 {} 页", n.space_name, n.path, n.page + 1);
        }
    }
    if let Some(d) = ck.drive_queue.first() {
        return format!("云盘「{}」第 {} 页", d.path, d.page + 1);
    }
    "尚未开始".to_string()
}

fn dedup_items(items: &[FileItem]) -> Vec<FileItem> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let key = format!("{}|{}|{}|{}", it.source, it.path, it.name, it.modified_at);
        if seen.insert(key) {
            out.push(it.clone());
        }
    }
    out
}

fn build_output(
    ck: &Checkpoint,
    elapsed_ms: u64,
    resumed_files: usize,
    cached: bool,
    aborted: bool,
) -> serde_json::Value {
    let files = dedup_items(&ck.items);
    let summary = FileSummary {
        total: files.len(),
        drive: files.iter().filter(|f| f.source == "drive").count(),
        wiki: files.iter().filter(|f| f.source == "wiki").count(),
        personal: files.iter().filter(|f| f.source == "personal").count(),
        filtered: ck.filtered,
    };

    let mut warnings: Vec<String> = Vec::new();
    // 只保留本页（云盘 / 知识库 / 我的文档库）的错误，避免把通讯录、审计等其它功能的报错混进来
    const FOREIGN: [&str; 6] = [
        "通讯录",
        "应用审计",
        "用户授权",
        "节日祝福",
        "推送记录",
        "MCP",
    ];
    // 旧版按「单轮请求总数」截断产生的提示：频控由时间窗口控制，旧断点里的这类残留不再展示
    const LEGACY_CAP: [&str; 2] = ["请求次数达到上限", "知识空间列表可能不完整"];
    for w in &ck.warnings {
        if FOREIGN.iter().any(|k| w.contains(k)) {
            continue;
        }
        if LEGACY_CAP.iter().any(|k| w.contains(k)) {
            continue;
        }
        if !warnings.contains(w) {
            warnings.push(w.clone());
        }
    }
    let hits = THROTTLE_HITS.load(Ordering::Relaxed);
    if hits > 0 {
        warnings.push(format!(
            "本次查询触发飞书接口频控 {hits} 次，已按 Retry-After / 指数退避自动重试；整体耗时会相应变长"
        ));
    }

    let output = FileViewOutput {
        files,
        summary,
        warnings,
        required_scopes: ck.scopes.clone(),
        identity: ck.identity.clone(),
        elapsed_ms,
        queried_at: chrono::Local::now().format("%H:%M:%S").to_string(),
        resumed_files,
        cached,
        aborted,
        checkpoint: checkpoint_desc(ck),
        query_id: ck.query_id.clone(),
        cache_ttl_secs: CACHE_TTL_SECS,
        cache_expires_at: fmt_hhmm(cache_until_ts()),
    };
    serde_json::to_value(output).unwrap_or_else(|_| serde_json::json!({}))
}

/// 当前查询进度快照，供前端轮询展示「已检索到 N 个文件」。
pub fn progress_snapshot() -> serde_json::Value {
    let query_id = active_query();
    let expires = fmt_hhmm(cache_until_ts());
    serde_json::json!({
        "running": PROGRESS_RUNNING.load(Ordering::Relaxed),
        "files": PROGRESS_FILES.load(Ordering::Relaxed),
        "requests": PROGRESS_REQUESTS.load(Ordering::Relaxed),
        "query_id": query_id,
        "cache_ttl_secs": CACHE_TTL_SECS,
        "cache_expires_at": expires,
    })
}

/// 秒级时间戳 → 本地时间，解析失败展示「—」。
fn fmt_ts(ts: &str) -> String {
    let secs: i64 = match ts.trim().parse() {
        Ok(v) => v,
        Err(_) => return "—".to_string(),
    };
    match DateTime::<Utc>::from_timestamp(secs, 0) {
        Some(dt) => dt
            .with_timezone(&Local)
            .format("%Y-%m-%d %H:%M")
            .to_string(),
        None => "—".to_string(),
    }
}

/// 类型映射为中文展示。
fn drive_kind(t: &str) -> String {
    match t {
        "folder" => "文件夹",
        "doc" | "docx" => "文档",
        "sheet" => "表格",
        "bitable" => "多维表格",
        "mindnote" => "思维笔记",
        "slides" => "幻灯片",
        "file" => "文件",
        "catalog" => "目录",
        "wiki" => "知识库",
        _ => "文件",
    }
    .to_string()
}

/// 知识库节点类型映射为中文展示（字符串枚举 + 数字枚举都兼容）。
fn wiki_kind(t: &str) -> String {
    match t.trim() {
        "doc" | "docx" | "1" | "8" => "文档",
        "sheet" | "2" => "表格",
        "bitable" | "3" => "多维表格",
        "mindnote" | "4" => "思维笔记",
        "file" | "5" => "文件",
        "slides" | "6" | "11" => "幻灯片",
        "wiki" | "7" => "知识库",
        "folder" | "9" => "文件夹",
        "catalog" | "10" => "目录",
        _ => "文件",
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_scope_list() {
        let msg = "Unauthorized. You do not have permission to perform the requested operation on the resource. Please request user re-authorization and try again. required one of these privileges under the user identity: [wiki:wiki, wiki:wiki.readonly, wiki:space:retrieve].";
        assert_eq!(
            extract_scopes(msg),
            vec!["wiki:wiki", "wiki:wiki.readonly", "wiki:space:retrieve"]
        );
    }

    #[test]
    fn ignores_non_scope_brackets() {
        assert!(extract_scopes("node [not a scope] and [id 123]").is_empty());
    }

    /// 文件查看的输出只保留本页（云盘 / 知识库）产生的错误。
    #[test]
    fn output_warnings_only_from_this_page() {
        let mut ck = Checkpoint::default();
        ck.warnings
            .push("「通讯录」部门列表：网络错误 error sending request".to_string());
        ck.warnings
            .push("「知识库」节点列表：网络错误 error sending request".to_string());
        let out = build_output(&ck, 10, 0, false, false);
        let list = out["warnings"].as_array().expect("warnings 数组");
        assert_eq!(
            list.len(),
            1,
            "其它功能的报错不应出现在文件查看页：{list:?}"
        );
        assert!(list[0].as_str().unwrap().contains("知识库"));
    }

    #[test]
    fn legacy_request_cap_warning_is_hidden() {
        let mut ck = Checkpoint::default();
        ck.warnings
            .push("请求次数达到上限 1000，断点已保存；再次点击查询会从这里继续".to_string());
        let out = build_output(&ck, 1, 0, false, false);
        assert!(out["warnings"].as_array().unwrap().is_empty());
    }

    #[test]
    fn checkpoint_expires_after_two_hours() {
        let now = 1_000_000_000;
        assert!(!checkpoint_expired(0, now), "无时间戳的旧断点不判过期");
        assert!(
            !checkpoint_expired(now - CACHE_TTL_SECS, now),
            "刚好 2 小时仍有效"
        );
        assert!(
            checkpoint_expired(now - CACHE_TTL_SECS - 1, now),
            "超过 2 小时失效"
        );
    }
}
