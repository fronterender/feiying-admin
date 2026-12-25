//! 应用审计模块：输入 AppID / AppSecret，查询企业内全量应用清单与启停状态。
//!
//! 调用链：
//! 1. `POST /open-apis/auth/v3/tenant_access_token/internal` 用 app_id / app_secret 换 tenant_access_token（不落盘、不打日志）；
//! 2. `GET /open-apis/application/v6/applications` 以 `page_size=50` 循环翻页，直到 `has_more=false`，
//!    拉取企业内全部应用（需「获取企业内全部应用的信息」权限）；
//! 3. 归一化为 [`AppEntry`] 输出，附 `pages` 翻页次数。

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use super::{FieldSpec, FieldType, ModuleContext, ModuleError, ModuleMeta, WorkModule};

/// 每次翻页条数（接口上限 50）。
const PAGE_SIZE: u32 = 50;
/// 翻页硬上限，防止异常 page_token 导致死循环。
const MAX_PAGES: u32 = 200;

/// 查询进度（前端轮询 `/api/modules/audit_app/progress`）。
struct AuditJob {
    running: AtomicBool,
    done: AtomicBool,
    count: AtomicUsize,
    pages: AtomicUsize,
    started: AtomicI64,
    phase: Mutex<String>,
    message: Mutex<String>,
    result: Mutex<Option<Value>>,
}

fn job() -> &'static AuditJob {
    static J: OnceLock<AuditJob> = OnceLock::new();
    J.get_or_init(|| AuditJob {
        running: AtomicBool::new(false),
        done: AtomicBool::new(false),
        count: AtomicUsize::new(0),
        pages: AtomicUsize::new(0),
        started: AtomicI64::new(0),
        phase: Mutex::new(String::new()),
        message: Mutex::new(String::new()),
        result: Mutex::new(None),
    })
}

fn set_phase(p: &str) {
    if let Ok(mut g) = job().phase.lock() {
        *g = p.to_string();
    }
}

/// 开始一次查询；已有查询在跑时返回 false。
pub fn job_try_begin() -> bool {
    let j = job();
    if j.running.swap(true, Ordering::SeqCst) {
        return false;
    }
    j.done.store(false, Ordering::SeqCst);
    j.count.store(0, Ordering::SeqCst);
    j.pages.store(0, Ordering::SeqCst);
    j.started
        .store(chrono::Utc::now().timestamp(), Ordering::SeqCst);
    if let Ok(mut g) = j.message.lock() {
        g.clear();
    }
    if let Ok(mut g) = j.result.lock() {
        *g = None;
    }
    set_phase("检索应用");
    true
}

pub fn job_ok(v: Value) {
    let j = job();
    if let Ok(mut g) = j.message.lock() {
        g.clear();
    }
    if let Ok(mut g) = j.result.lock() {
        *g = Some(v);
    }
    set_phase("");
    j.done.store(true, Ordering::SeqCst);
    j.running.store(false, Ordering::SeqCst);
}

pub fn job_err(msg: &str) {
    let j = job();
    if let Ok(mut g) = j.message.lock() {
        *g = msg.to_string();
    }
    if let Ok(mut g) = j.result.lock() {
        *g = None;
    }
    set_phase("");
    j.done.store(true, Ordering::SeqCst);
    j.running.store(false, Ordering::SeqCst);
}

/// 后台任务入口：跑完整查询（供 `/api/modules/audit_app/start` 调用）。
pub async fn run_owned(ctx: ModuleContext, input: Value) -> Result<Value, ModuleError> {
    AuditAppModule::new().run(input, &ctx).await
}

/// 当前进度快照；完成后把结果一起带回，前端不用再查一次。
pub fn progress_snapshot() -> Value {
    let j = job();
    let elapsed = if j.started.load(Ordering::SeqCst) > 0 && j.running.load(Ordering::SeqCst) {
        chrono::Utc::now().timestamp() - j.started.load(Ordering::SeqCst)
    } else {
        0
    };
    let result = if j.done.load(Ordering::SeqCst) {
        j.result.lock().ok().and_then(|g| g.clone())
    } else {
        None
    };
    serde_json::json!({
        "running": j.running.load(Ordering::SeqCst),
        "done": j.done.load(Ordering::SeqCst),
        "count": j.count.load(Ordering::SeqCst),
        "pages": j.pages.load(Ordering::SeqCst),
        "elapsedSec": elapsed,
        "phase": j.phase.lock().map(|g| g.clone()).unwrap_or_default(),
        "message": j.message.lock().map(|g| g.clone()).unwrap_or_default(),
        "data": result,
    })
}

// ----- 本地缓存：查询只读缓存，收到「应用创建」事件才后台刷新 -----

/// 缓存文件（AES-256-GCM 加密，0600），与其它数据文件同目录。
fn cache_file() -> std::path::PathBuf {
    crate::ws_relay::event_dir().join("audit_cache.json")
}

/// 读取缓存；空文件、无 `apps` 或没有 `updated_at` 都视为没有缓存。
pub fn load_cache() -> Option<Value> {
    let v = crate::secure_store::read_json(&cache_file())?;
    if v.get("apps")
        .and_then(|a| a.as_array())
        .map(|a| a.is_empty())
        .unwrap_or(true)
    {
        return None;
    }
    if v.get("updated_at")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .is_empty()
    {
        return None;
    }
    Some(v)
}

fn save_cache(v: &Value) -> bool {
    if std::fs::create_dir_all(crate::ws_relay::event_dir()).is_err() {
        return false;
    }
    crate::secure_store::write_text(&cache_file(), &v.to_string())
}

/// 缓存命中时的输出：原样返回，附加 `cached=true`，并保留上次查询耗时与时间。
pub fn cached_output(app_id: &str) -> Option<Value> {
    let mut v = load_cache()?;
    let owner = v
        .get("app_id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    // 指定凭证时要求缓存属于同一条凭证，避免切到别的企业还看到旧数据
    if !app_id.is_empty() && !owner.is_empty() && owner != app_id {
        return None;
    }
    if let Some(m) = v.as_object_mut() {
        m.insert("cached".to_string(), Value::Bool(true));
    }
    Some(v)
}

/// 把查询结果落缓存：附上来源凭证、更新时间与更新原因。
fn stamp_and_save(mut out: Value, app_id: &str, reason: &str) -> Value {
    if let Some(m) = out.as_object_mut() {
        m.insert("app_id".to_string(), Value::String(app_id.to_string()));
        m.insert(
            "updated_at".to_string(),
            Value::String(chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string()),
        );
        m.insert("updated_by".to_string(), Value::String(reason.to_string()));
    }
    save_cache(&out);
    out
}

/// 事件入口（由长连接收到事件后调用）：只认「应用创建」，其余事件不动缓存。
pub fn ingest_event(event_type: &str, v: &Value) {
    let is_create = matches!(
        event_type,
        "application.application.created_v6" | "application.application.created"
    );
    if !is_create {
        return;
    }
    let new_app = v
        .get("event")
        .and_then(|e| e.get("app_id"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let why = if new_app.is_empty() {
        format!("事件 {event_type}")
    } else {
        format!("事件 {event_type}（{new_app}）")
    };
    println!("[应用审计] 收到应用创建事件，后台刷新缓存：{why}");
    refresh_bg(why);
}

/// 事件触发的后台刷新：同一时刻只跑一轮全量，期间再来事件就合并成下一轮。
pub fn refresh_bg(reason: String) {
    static REFRESHING: AtomicBool = AtomicBool::new(false);
    static PENDING: AtomicUsize = AtomicUsize::new(0);

    PENDING.fetch_add(1, Ordering::SeqCst);
    // 前台查询在跑：它自己会把最新数据写进缓存，这轮事件不用再拉一遍
    if job().running.load(Ordering::SeqCst) {
        PENDING.store(0, Ordering::SeqCst);
        return;
    }
    if REFRESHING.swap(true, Ordering::SeqCst) {
        return;
    }
    let why0 = reason.clone();
    tokio::spawn(async move {
        loop {
            if PENDING.swap(0, Ordering::SeqCst) == 0 {
                break;
            }
            if job().running.load(Ordering::SeqCst) {
                break;
            }
            match refresh_once().await {
                Ok(v) => {
                    let n = v
                        .get("summary")
                        .and_then(|s| s.get("total"))
                        .and_then(|x| x.as_u64())
                        .unwrap_or(0);
                    println!("[应用审计] 缓存已按事件刷新完成（{n} 个应用）");
                }
                Err(e) => eprintln!("[应用审计] 缓存刷新失败（{why0}）：{e}"),
            }
        }
        REFRESHING.store(false, Ordering::SeqCst);
        // 收尾竞态：刚好在收锁前后又来事件时补跑一次
        if PENDING.load(Ordering::SeqCst) > 0 {
            refresh_bg("补跑".to_string());
        }
    });
}

/// 全量重拉并覆盖缓存（只在事件触发时走这里）。
async fn refresh_once() -> Result<Value, String> {
    let app_id = load_cache()
        .and_then(|c| {
            c.get("app_id")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
        })
        .or_else(|| {
            crate::credentials::saved_brief()
                .first()
                .map(|t| t.2.clone())
        })
        .ok_or_else(|| "没有可用凭证，先在页面上查询一次建立缓存".to_string())?;
    let secret = crate::credentials::secret_for(&app_id);
    let base = std::env::var("FEISHU_OPEN_BASE")
        .unwrap_or_else(|_| "https://open.feishu.cn".to_string())
        .trim_end_matches('/')
        .to_string();
    let http = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(8))
        .timeout(std::time::Duration::from_secs(25))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let start = Instant::now();
    // 后台刷新没有凭证 id，按 AppID 兜底取直接录入的 token
    let token = match crate::credentials::direct_token("", &app_id) {
        Ok(Some((t, _))) => t,
        Ok(None) => {
            let secret = secret.ok_or_else(|| "凭证缺少 App Secret".to_string())?;
            let t = crate::token_cache::tenant_token(&http, &app_id, &secret, &base)
                .await
                .map_err(|e| e)?;
            t.token
        }
        Err(msg) => return Err(msg),
    };
    let (apps, pages) = AuditAppModule::fetch_apps(&http, &base, &token, false)
        .await
        .map_err(|e| e.message())?;
    let summary = AuditAppModule::summarize(&apps);
    let output = AuditAppOutput {
        apps,
        summary,
        elapsed_ms: start.elapsed().as_millis() as u64,
        queried_at: chrono::Local::now().format("%H:%M:%S").to_string(),
        pages,
    };
    let v = serde_json::to_value(output).map_err(|e| e.to_string())?;
    Ok(stamp_and_save(v, &app_id, "event"))
}

#[derive(Serialize, Deserialize, Clone)]
pub struct AppEntry {
    pub app_id: String,
    pub name: String,
    /// 是否开启
    pub enabled: bool,
    /// 创建时间（接口未返回时为 `—`）
    pub created_at: String,
    /// 前端卡片图标 key
    pub icon: String,
    /// 图标配色 key
    pub color: String,
    /// 应用头像（飞书返回时有值，前端优先用图）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    /// 所有者类型：0 飞书科技 / 1 飞书合作伙伴 / 2 企业内成员
    pub owner_type: i32,
    /// 创建来源：developer_console / base …（列表接口不带 owner_type 时不返回）
    pub create_source: String,
    /// 原始 status：0 停用 / 1 启用 / 2 未启用 / 其他未知
    pub status_code: i32,
    /// 原始 scene_type：0 自建 / 1 应用商店 / 2 个人应用商店 / 3 未知
    pub scene_type: i32,
    /// 原始 mobile_default_ability（前端按 gadget/web_app/其它 映射）
    pub mobile_ability: String,
    /// 原始 pc_default_ability
    pub pc_ability: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct AppSummary {
    pub total: usize,
    pub enabled: usize,
    pub disabled: usize,
    /// status=0 停用
    pub stopped: usize,
    /// status=2 未启用
    pub not_enabled: usize,
    /// 其它状态值
    pub unknown: usize,
}

#[derive(Serialize)]
pub struct AuditAppOutput {
    pub apps: Vec<AppEntry>,
    pub summary: AppSummary,
    pub elapsed_ms: u64,
    pub queried_at: String,
    /// 真实接口翻页次数
    pub pages: u32,
}

pub struct AuditAppModule;

// ----- 开放平台响应体 -----
#[derive(Deserialize)]
struct TokenResp {
    code: i32,
    #[serde(default)]
    msg: String,
    #[serde(default)]
    tenant_access_token: String,
}

#[derive(Deserialize)]
struct AppListResp {
    code: i32,
    #[serde(default)]
    msg: String,
    #[serde(default)]
    data: Option<AppListData>,
}

#[derive(Deserialize, Default)]
struct AppListData {
    #[serde(default)]
    app_list: Vec<FeishuApp>,
    #[serde(default)]
    page_token: Option<String>,
    #[serde(default)]
    has_more: bool,
}

#[derive(Deserialize, Default)]
struct FeishuOwner {
    #[serde(default, rename = "type")]
    owner_type: i32,
    /// owner_id / name / email 目前只做反序列化留档（列表接口不展示），保留字段以便后续展示创建人。
    #[serde(default)]
    #[allow(dead_code)]
    owner_id: String,
    #[serde(default)]
    #[allow(dead_code)]
    name: String,
    #[serde(default)]
    #[allow(dead_code)]
    email: String,
}

#[derive(Deserialize, Default)]
struct FeishuApp {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    app_name: String,
    /// 0 停用 / 1 启用 / 2 未启用
    #[serde(default)]
    status: i32,
    #[serde(default)]
    avatar_url: String,
    #[serde(default)]
    owner: Option<FeishuOwner>,
    #[serde(default)]
    create_source: String,
    /// 0 自建应用 / 1 应用商店应用 / 2 个人应用商店应用 / 3 未知
    #[serde(default)]
    scene_type: i32,
    #[serde(default)]
    mobile_default_ability: String,
    #[serde(default)]
    pc_default_ability: String,
}

impl AuditAppModule {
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
        Ok(v.to_string())
    }

    fn summarize(apps: &[AppEntry]) -> AppSummary {
        AppSummary {
            total: apps.len(),
            enabled: apps.iter().filter(|a| a.status_code == 1).count(),
            disabled: apps.iter().filter(|a| a.status_code != 1).count(),
            stopped: apps.iter().filter(|a| a.status_code == 0).count(),
            not_enabled: apps.iter().filter(|a| a.status_code == 2).count(),
            unknown: apps
                .iter()
                .filter(|a| a.status_code != 0 && a.status_code != 1 && a.status_code != 2)
                .count(),
        }
    }

    /// 换取 tenant_access_token。
    async fn tenant_token(
        client: &reqwest::Client,
        base: &str,
        app_id: &str,
        secret: &str,
    ) -> Result<String, ModuleError> {
        let url = format!("{base}/open-apis/auth/v3/tenant_access_token/internal");
        let payload = serde_json::json!({ "app_id": app_id, "app_secret": secret });
        let Some((status_raw, text)) = crate::api_log::send(
            "应用审计",
            client.post(url).json(&payload),
            Some(payload.clone()),
        )
        .await
        else {
            return Err(ModuleError::Network("请求没有发出去".to_string()));
        };

        let status = reqwest::StatusCode::from_u16(status_raw).unwrap_or(reqwest::StatusCode::OK);
        let body: TokenResp = serde_json::from_str(&text)
            .map_err(|e| ModuleError::Network(format!("解析鉴权响应失败：{e}")))?;

        if body.code == 0 && !body.tenant_access_token.is_empty() {
            return Ok(body.tenant_access_token);
        }

        let hint = match body.code {
            10003 | 10014 | 99991663 => {
                "AppID 或 AppSecret 无效，请确认是「开发者凭证」而非其他密钥"
            }
            10002 | 10004 => "应用未启用或未发布，请在开放平台检查应用状态",
            _ => "请检查凭证与应用权限配置",
        };
        Err(ModuleError::UpstreamAuth(format!(
            "{}（code {}，HTTP {}，{}）",
            hint,
            body.code,
            status.as_u16(),
            body.msg
        )))
    }

    /// 循环翻页拉取企业内全部应用（token 可为 tenant_access_token 或 user_access_token）。
    async fn fetch_apps(
        client: &reqwest::Client,
        base: &str,
        token: &str,
        counting: bool,
    ) -> Result<(Vec<AppEntry>, u32), ModuleError> {
        let (mut raw, mut pages) = Self::fetch_raw(client, base, token, None, counting).await?;
        // 不带 owner_type 时接口不返回 create_source；企业内成员创建的再补一次按 owner_type=2 的查询
        let need = raw.iter().any(|a| {
            a.owner.as_ref().map(|o| o.owner_type) == Some(2) && a.create_source.trim().is_empty()
        });
        if need {
            if counting {
                set_phase("补全创建来源");
            }
            if let Ok((more, p2)) = Self::fetch_raw(client, base, token, Some(2), false).await {
                pages += p2;
                for a in more {
                    if let Some(target) = raw.iter_mut().find(|x| x.app_id == a.app_id) {
                        if target.create_source.trim().is_empty() {
                            target.create_source = a.create_source.clone();
                        }
                        if target.owner.is_none() {
                            target.owner = a.owner;
                        }
                    }
                }
            }
        }
        let all = raw
            .iter()
            .enumerate()
            .map(|(idx, a)| normalize_app(a, idx))
            .collect();
        Ok((all, pages))
    }

    /// 循环翻页拉企业安装的应用；`owner_filter` 为 Some 时只拉该类所有者。
    async fn fetch_raw(
        client: &reqwest::Client,
        base: &str,
        token: &str,
        owner_filter: Option<i32>,
        count_progress: bool,
    ) -> Result<(Vec<FeishuApp>, u32), ModuleError> {
        let url = format!("{base}/open-apis/application/v6/applications");

        let mut all: Vec<FeishuApp> = Vec::new();
        let mut page_token: Option<String> = None;
        let mut pages = 0u32;

        loop {
            if pages >= MAX_PAGES {
                break;
            }
            pages += 1;

            let mut query: Vec<(&str, String)> = vec![
                ("lang", "zh_cn".to_string()),
                ("page_size", PAGE_SIZE.to_string()),
                ("user_id_type", "open_id".to_string()),
            ];
            if let Some(t) = &page_token {
                query.push(("page_token", t.clone()));
            }
            if let Some(ot) = owner_filter {
                query.push(("owner_type", ot.to_string()));
            }

            let resp = client
                .get(&url)
                .bearer_auth(token)
                .query(&query)
                .send()
                .await
                .map_err(|e| ModuleError::Network(e.to_string()))?;
            let status = resp.status();
            let body: AppListResp = resp
                .json()
                .await
                .map_err(|e| ModuleError::Network(format!("解析应用列表响应失败：{e}")))?;

            if body.code != 0 {
                let hint = match body.code {
                    211006 => "应用缺少「获取企业内全部应用的信息」权限：请在开放平台申请该权限并发布版本后重试",
                    211001 => "请求参数不合法，请检查 AppID",
                    211003 => "分页标记失效，请重新查询",
                    211005 => "AppID 不合法，请检查凭证",
                    99991663 | 99991661 => "tenant_access_token 无效，请重新查询",
                    _ => "开放平台返回错误",
                };
                return Err(ModuleError::Upstream(format!(
                    "{}（code {}，HTTP {}，{}）",
                    hint,
                    body.code,
                    status.as_u16(),
                    body.msg
                )));
            }

            let data = body.data.unwrap_or_default();
            let got = data.app_list.len();
            // 主检索才累计进度；补拉阶段会重复拿到同一批应用，不能重复计数
            if count_progress {
                job().pages.fetch_add(1, Ordering::Relaxed);
                job().count.fetch_add(got, Ordering::Relaxed);
            }
            all.extend(data.app_list.into_iter());

            if !data.has_more {
                break;
            }
            match data.page_token {
                Some(t) if !t.is_empty() => page_token = Some(t),
                _ => break,
            }
        }

        Ok((all, pages))
    }
}

#[async_trait]
impl WorkModule for AuditAppModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "audit_app".to_string(),
            title: "应用审计".to_string(),
            description: "输入 AppID 与 AppSecret 即可查询企业内的应用列表，快速了解每个应用的开启与关闭状态。".to_string(),
            icon: "shield".to_string(),
            version: "0.2.0".to_string(),
            inputs: vec![
                FieldSpec {
                    key: "app_id".to_string(),
                    label: "AppID".to_string(),
                    field_type: FieldType::Text,
                    required: false,
                    placeholder: Some("请输入应用 AppID".to_string()),
                    default: None,
                },
                FieldSpec {
                    key: "app_secret".to_string(),
                    label: "AppSecret".to_string(),
                    field_type: FieldType::Password,
                    required: false,
                    placeholder: Some("请输入 AppSecret".to_string()),
                    default: None,
                },
            ],
            has_demo: false,
            subtitle: Some("App Audit".to_string()),
            category: None,
            icon_bg: Some("blue".to_string()),
            meta_left: Some("循环分页拉取全量应用".to_string()),
            meta_right: None,
            status_dot: Some(false),
        }
    }

    async fn run(
        &self,
        input: serde_json::Value,
        ctx: &ModuleContext,
    ) -> Result<serde_json::Value, ModuleError> {
        let start = Instant::now();
        // 查询默认只读本地缓存：缓存由首次查询建立，之后只在收到「应用创建」事件时后台刷新
        let force = input
            .get("force")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let cred_app_id = input
            .get("app_id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim()
            .to_string();
        if !force {
            if let Some(c) = cached_output(&cred_app_id) {
                return Ok(c);
            }
        }

        let identity = input
            .get("identity")
            .and_then(|v| v.as_str())
            .unwrap_or("app")
            .trim()
            .to_string();

        let base = std::env::var("FEISHU_OPEN_BASE")
            .unwrap_or_else(|_| "https://open.feishu.cn".to_string());
        let base = base.trim_end_matches('/').to_string();

        let token = if identity == "user" {
            let uat = input
                .get("user_access_token")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .trim()
                .to_string();
            if uat.is_empty() {
                return Err(ModuleError::InvalidInput(
                    "用户身份需要先完成授权：请点「发起用户授权」拿到 user_access_token"
                        .to_string(),
                ));
            }
            uat
        } else {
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
            match crate::credentials::direct_token(&cred_id, &app_id) {
                Ok(Some((tok, _exp))) => tok,
                Ok(None) => {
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
                }
                Err(msg) => return Err(ModuleError::InvalidInput(msg)),
            }
        };

        let (apps, pages) = Self::fetch_apps(&ctx.http, &base, &token, true).await?;

        let summary = Self::summarize(&apps);
        let output = AuditAppOutput {
            apps,
            summary,
            elapsed_ms: start.elapsed().as_millis() as u64,
            queried_at: chrono::Local::now().format("%H:%M:%S").to_string(),
            pages,
        };

        let out = serde_json::to_value(output).map_err(|e| ModuleError::Upstream(e.to_string()))?;
        // 缓存归属：优先本次凭证的 AppID；用户身份没带 AppID 时沿用旧缓存归属
        let owner = if cred_app_id.is_empty() {
            load_cache()
                .and_then(|c| {
                    c.get("app_id")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string())
                })
                .unwrap_or_default()
        } else {
            cred_app_id.clone()
        };
        Ok(stamp_and_save(out, &owner, "query"))
    }
}

/// 归一化飞书应用：状态 1 视为启用，0（停用）/ 2（未启用）视为关闭。
fn normalize_app(a: &FeishuApp, index: usize) -> AppEntry {
    const COLORS: [&str; 8] = [
        "blue", "orange", "purple", "cyan", "pink", "green", "teal", "gray",
    ];
    const ICON_KEYS: [&str; 12] = [
        "grid", "apps", "robot", "api", "flow", "chart", "file", "people", "bell", "sync",
        "template", "wrench",
    ];

    // 用 app_id 做稳定散列，保证每次查询配色一致
    let hash: usize = a.app_id.bytes().map(|b| b as usize).sum();
    let color = COLORS[hash % COLORS.len()].to_string();
    let icon = ICON_KEYS[(hash + index) % ICON_KEYS.len()].to_string();

    let name = if a.app_name.trim().is_empty() {
        a.app_id.clone()
    } else {
        a.app_name.trim().to_string()
    };

    AppEntry {
        app_id: a.app_id.clone(),
        name,
        enabled: a.status == 1,
        // 列表接口不返回创建时间，统一展示占位符
        created_at: "—".to_string(),
        icon,
        color,
        avatar: if a.avatar_url.is_empty() {
            None
        } else {
            Some(a.avatar_url.clone())
        },
        owner_type: a.owner.as_ref().map(|o| o.owner_type).unwrap_or(-1),
        create_source: a.create_source.trim().to_string(),
        status_code: a.status,
        scene_type: a.scene_type,
        mobile_ability: a.mobile_default_ability.trim().to_string(),
        pc_ability: a.pc_default_ability.trim().to_string(),
    }
}
