//! 工作模块目录、开通与执行。
use axum::extract::{Path, Query, State};
use axum::Json;
use serde_json::{json, Value};

use crate::error::ApiResponse;
use crate::modules::{ModuleContext, ModuleError};
use crate::state::AppState;

pub async fn list(State(state): State<AppState>) -> Json<ApiResponse<Value>> {
    let cfg = state.config.read().unwrap();
    let items: Vec<Value> = state
        .registry
        .list()
        .iter()
        .map(|m| {
            let meta = m.meta();
            json!({ "meta": meta, "enabled": cfg.is_enabled(&meta.key) })
        })
        .collect();
    ApiResponse::ok(json!({ "modules": items }))
}

pub async fn enable(
    State(state): State<AppState>,
    Path(key): Path<String>,
) -> Json<ApiResponse<Value>> {
    if state.registry.get(&key).is_none() {
        return ApiResponse::fail("模块不存在");
    }
    {
        let mut c = state.config.write().unwrap();
        c.enable(&key);
        // 落盘，否则重启又变回「未开通」
        c.save();
    }
    ApiResponse::ok(json!({ "key": key, "enabled": true }))
}

pub async fn run(
    State(state): State<AppState>,
    Path(key): Path<String>,
    Json(input): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let module = match state.registry.get(&key) {
        Some(m) => m,
        None => return ApiResponse::fail("模块不存在"),
    };

    // 按元数据校验必填字段
    let meta = module.meta();
    for f in &meta.inputs {
        if f.required {
            let v = input
                .get(&f.key)
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .trim();
            if v.is_empty() {
                return ApiResponse::fail(format!("{} 不能为空", f.label));
            }
        }
    }

    let ctx = ModuleContext {
        http: state.http.clone(),
    };
    match module.run(input, &ctx).await {
        Ok(data) => ApiResponse::ok(data),
        Err(ModuleError::InvalidInput(m)) => ApiResponse::fail(m),
        Err(e) => ApiResponse::fail(e.message()),
    }
}

/// 应用审计：启动一次后台查询，前端轮询 `/api/modules/audit_app/progress` 看进度。
pub async fn audit_start(
    State(state): State<AppState>,
    Json(input): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let app_id = input
        .get("app_id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if app_id.is_empty() {
        return ApiResponse::fail("请先在「凭证管理」里选择一条凭证");
    }
    if !crate::modules::audit_app::job_try_begin() {
        return ApiResponse::fail("上一次查询还在进行中，请稍候");
    }
    let http = state.http.clone();
    tokio::spawn(async move {
        let ctx = ModuleContext { http };
        match crate::modules::audit_app::run_owned(ctx, input).await {
            Ok(v) => crate::modules::audit_app::job_ok(v),
            Err(e) => crate::modules::audit_app::job_err(&e.message()),
        }
    });
    ApiResponse::ok(json!({ "started": true }))
}

/// 应用审计查询进度（轮询用；完成后 data 里直接带结果）。
pub async fn audit_progress() -> Json<ApiResponse<Value>> {
    ApiResponse::ok(crate::modules::audit_app::progress_snapshot())
}

/// 应用审计：读本地缓存，命中即秒回（不碰开放平台）。
pub async fn audit_cache(
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let app_id = q.get("app_id").cloned().unwrap_or_default();
    match crate::modules::audit_app::cached_output(&app_id) {
        Some(v) => {
            let updated_at = v
                .get("updated_at")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let updated_by = v
                .get("updated_by")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            ApiResponse::ok(
                json!({ "hit": true, "updated_at": updated_at, "updated_by": updated_by, "data": v }),
            )
        }
        None => ApiResponse::ok(json!({ "hit": false })),
    }
}

/// 文件查看模块的实时进度（轮询用）。
pub async fn file_view_progress() -> Json<ApiResponse<Value>> {
    ApiResponse::ok(crate::modules::file_view::progress_snapshot())
}

/// 中止当前查询并清空断点记录（前端「中止查询」/「重置」按钮）。
pub async fn file_view_abort() -> Json<ApiResponse<Value>> {
    crate::modules::file_view::abort_query();
    ApiResponse::ok(serde_json::json!({ "aborted": true, "checkpoint": "已清空" }))
}

/// 祝福卡片的配置（模板 / 名册 / 开关，不含任何密钥）。
pub async fn blessing_config() -> Json<ApiResponse<Value>> {
    ApiResponse::ok(crate::modules::blessing::load_config())
}

/// 保存祝福卡片配置：整份覆盖写盘，前端编辑后自动调用。
pub async fn blessing_config_save(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    match crate::modules::blessing::save_config(&body) {
        Ok(()) => ApiResponse::ok(json!({ "saved": true })),
        Err(e) => ApiResponse::fail(format!("保存失败：{e}")),
    }
}

/// 保存单张卡片模板到 data 目录（body：scene / target / card）。
pub async fn blessing_template_save(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    let scene = body
        .get("scene")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let target = body
        .get("target")
        .and_then(|v| v.as_str())
        .unwrap_or("self");
    let card = body.get("card").cloned().unwrap_or(Value::Null);
    match crate::modules::blessing::save_template(scene, target, &card) {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 内置默认模板（「恢复默认模板」用）。
pub async fn blessing_template_defaults() -> Json<ApiResponse<Value>> {
    ApiResponse::ok(crate::modules::blessing::default_templates())
}

/// 模块内的行级操作，body 形如 `{ "action": "toggle", "app_id": "..." }`。

/// 祝福卡片发送历史。
pub async fn blessing_history(
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let days = q
        .get("days")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(7);
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(100);
    ApiResponse::ok(crate::modules::blessing::history_list(days, limit))
}

/// 机器人所在的群列表（节日祝福选群用）。
pub async fn blessing_chats(
    State(state): State<AppState>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let app_id = q.get("app_id").cloned().unwrap_or_default();
    let ctx = ModuleContext {
        http: state.http.clone(),
    };
    match crate::modules::blessing::list_chats(&ctx, &app_id).await {
        Ok(data) => ApiResponse::ok(data),
        Err(ModuleError::InvalidInput(m)) => ApiResponse::fail(m),
        Err(e) => ApiResponse::fail(e.message()),
    }
}

/// 通讯录部门列表（节日祝福选目标用）。
pub async fn blessing_org_departments(
    State(state): State<AppState>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let app_id = q.get("app_id").cloned().unwrap_or_default();
    let ctx = ModuleContext {
        http: state.http.clone(),
    };
    match crate::modules::blessing::org_departments(&ctx, &app_id).await {
        Ok(v) => ApiResponse::ok(v),
        Err(ModuleError::InvalidInput(m)) => ApiResponse::fail(m),
        Err(e) => ApiResponse::fail(e.message()),
    }
}

/// 部门成员（`dept` 为空取全量；`birthday=1` 时顺带取生日）。
pub async fn blessing_org_users(
    State(state): State<AppState>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let app_id = q.get("app_id").cloned().unwrap_or_default();
    let dept = q.get("dept").cloned().unwrap_or_default();
    let birthday = q.get("birthday").map(|v| v == "1").unwrap_or(false);
    let ctx = ModuleContext {
        http: state.http.clone(),
    };
    match crate::modules::blessing::org_users(&ctx, &app_id, &dept, birthday).await {
        Ok(v) => ApiResponse::ok(v),
        Err(ModuleError::InvalidInput(m)) => ApiResponse::fail(m),
        Err(e) => ApiResponse::fail(e.message()),
    }
}

/// 通讯录读取进度：页面轮询这个接口显示“第 X/Y 个部门、已读到 N 人”。
/// 某个部门（含子部门）的成员（节日祝福按部门选人用）
pub async fn blessing_dept_members(
    State(state): State<AppState>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let app_id = q.get("app_id").cloned().unwrap_or_default();
    let dept_id = q.get("dept_id").cloned().unwrap_or_default();
    if app_id.trim().is_empty() || dept_id.trim().is_empty() {
        return ApiResponse::fail("缺少 app_id 或 dept_id");
    }
    let ctx = ModuleContext {
        http: state.http.clone(),
    };
    match crate::modules::blessing::dept_members_from_cache(&ctx, app_id.trim(), dept_id.trim())
        .await
    {
        Ok(v) => ApiResponse::ok(v),
        Err(ModuleError::InvalidInput(m)) => ApiResponse::fail(m),
        Err(e) => ApiResponse::fail(e.message()),
    }
}

/// 通讯录用户组列表（节日祝福选目标用）
pub async fn blessing_user_groups(
    State(state): State<AppState>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let app_id = q.get("app_id").cloned().unwrap_or_default();
    if app_id.trim().is_empty() {
        return ApiResponse::fail("缺少 app_id");
    }
    let ctx = ModuleContext {
        http: state.http.clone(),
    };
    match crate::modules::blessing::org_user_groups(&ctx, app_id.trim()).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e.message()),
    }
}

/// 用户组成员（展开成人员）
pub async fn blessing_user_group_members(
    State(state): State<AppState>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let app_id = q.get("app_id").cloned().unwrap_or_default();
    let gid = q.get("group_id").cloned().unwrap_or_default();
    if app_id.trim().is_empty() || gid.trim().is_empty() {
        return ApiResponse::fail("缺少 app_id 或 group_id");
    }
    let ctx = ModuleContext {
        http: state.http.clone(),
    };
    match crate::modules::blessing::user_group_members(&ctx, app_id.trim(), gid.trim()).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e.message()),
    }
}

pub async fn blessing_org_meta(
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    let app_id = q.get("app_id").cloned().unwrap_or_default();
    ApiResponse::ok(crate::modules::blessing::org_meta(app_id.trim()))
}

pub async fn blessing_org_progress() -> Json<ApiResponse<Value>> {
    ApiResponse::ok(crate::modules::blessing::org_progress())
}

/// 入职事件暂存队列：等人工确认后一起发。
pub async fn blessing_onboard() -> Json<ApiResponse<Value>> {
    ApiResponse::ok(crate::modules::blessing::onboard_list())
}

pub async fn blessing_onboard_clear() -> Json<ApiResponse<Value>> {
    ApiResponse::ok(crate::modules::blessing::onboard_clear())
}

/// 撤回一条已发送的祝福卡片。
pub async fn blessing_recall(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let message_id = body
        .get("message_id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let token = body
        .get("tenant_access_token")
        .or_else(|| body.get("user_access_token"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let ctx = ModuleContext {
        http: state.http.clone(),
    };
    match crate::modules::blessing::recall(&ctx, &message_id, &token).await {
        Ok(data) => ApiResponse::ok(data),
        Err(ModuleError::InvalidInput(m)) => ApiResponse::fail(m),
        Err(e) => ApiResponse::fail(e.message()),
    }
}

pub async fn act(
    State(state): State<AppState>,
    Path(key): Path<String>,
    Json(input): Json<Value>,
) -> Json<ApiResponse<Value>> {
    let module = match state.registry.get(&key) {
        Some(m) => m,
        None => return ApiResponse::fail("模块不存在"),
    };

    let action = input
        .get("action")
        .and_then(|x| x.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if action.is_empty() {
        return ApiResponse::fail("缺少 action 参数");
    }

    let ctx = ModuleContext {
        http: state.http.clone(),
    };
    match module.act(&action, input, &ctx).await {
        Ok(data) => ApiResponse::ok(data),
        Err(ModuleError::InvalidInput(m)) => ApiResponse::fail(m),
        Err(e) => ApiResponse::fail(e.message()),
    }
}

// ---------------- 飞书灯控 ----------------

/// 校验并归一化一台设备，返回 (device, 错误信息)。
fn read_device(
    input: &Value,
    base: crate::modules::light::LightDevice,
) -> Result<crate::modules::light::LightDevice, String> {
    let mut dev = base;

    if let Some(v) = input.get("name").and_then(|x| x.as_str()) {
        let v = v.trim();
        if v.chars().count() > 40 {
            return Err("设备名称最多 40 个字".to_string());
        }
        dev.name = v.to_string();
    }
    if dev.name.trim().is_empty() {
        return Err("设备名称不能为空".to_string());
    }

    if let Some(v) = input.get("model").and_then(|x| x.as_str()) {
        let v = v.trim();
        if v.chars().count() > 40 {
            return Err("设备型号最多 40 个字".to_string());
        }
        dev.model = v.to_string();
    }

    if let Some(v) = input.get("host").and_then(|x| x.as_str()) {
        let v = v.trim();
        if v.is_empty() {
            return Err("设备地址不能为空".to_string());
        }
        if v.contains(char::is_whitespace) {
            return Err("设备地址不能包含空格".to_string());
        }
        if v.chars().count() > 128 {
            return Err("设备地址过长".to_string());
        }
        dev.host = v.to_string();
    }
    if dev.host.trim().is_empty() {
        return Err("设备地址不能为空".to_string());
    }

    if let Some(v) = input.get("port") {
        let p = v
            .as_u64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()));
        match p {
            Some(p) if (1..=65535).contains(&p) => dev.port = p as u16,
            Some(_) => return Err("端口需在 1–65535 之间".to_string()),
            None => return Err("端口格式不正确".to_string()),
        }
    }
    if let Some(v) = input.get("timeout_ms") {
        let n = v
            .as_u64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
            .ok_or_else(|| "超时格式不正确".to_string())?;
        dev.timeout_ms = n.clamp(200, 15000);
    }
    if let Some(v) = input.get("auto_off_secs") {
        let n = v
            .as_u64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
            .ok_or_else(|| "自动熄灭秒数格式不正确".to_string())?;
        dev.auto_off_secs = n.min(3600);
    }
    if let Some(v) = input.get("mac").and_then(|x| x.as_str()) {
        let v = v.trim().to_lowercase();
        if v.is_empty() {
            dev.mac = String::new();
        } else {
            let compact: String = v.chars().filter(|c| *c != ':' && *c != '-').collect();
            if compact.len() != 12 || !compact.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err("MAC 格式应为 aa:bb:cc:dd:ee:ff".to_string());
            }
            let pairs: Vec<String> = (0..6)
                .map(|i| compact[i * 2..i * 2 + 2].to_string())
                .collect();
            dev.mac = pairs.join(":");
        }
    }
    Ok(dev)
}

/// 读取灯控配置（每台设备带连接状态）。
/// 设备增/删/改名后，若已启用多维表格同步且目标齐全，后台触发一次选项对齐；不阻塞本次保存响应。
fn spawn_base_sync(cfg: &crate::modules::light::LightConfig) {
    let b = &cfg.base_sync;
    if b.app_token.is_empty() || b.table_id.is_empty() {
        return;
    }
    if !b.device_field_id.is_empty() || !b.device_field_name.is_empty() {
        let snapshot = cfg.clone();
        tokio::spawn(async move {
            let _ = crate::modules::light_base_sync::sync_device_options(&snapshot).await;
        });
    }
    if !b.cmd_field_id.is_empty() || !b.cmd_field_name.is_empty() {
        let snapshot = cfg.clone();
        tokio::spawn(async move {
            let _ = crate::modules::light_base_sync::sync_cmd_options(&snapshot).await;
        });
    }
}

pub async fn light_config() -> Json<ApiResponse<Value>> {
    let cfg = crate::modules::light::load_config();
    let conns = crate::modules::light::connected_map().await;
    let actions: Vec<Value> = crate::modules::light::ACTIONS
        .iter()
        .map(|a| a.to_json())
        .collect();
    let devices: Vec<Value> = cfg
        .devices
        .iter()
        .map(|d| {
            let mut v = json!(d);
            if let Some(obj) = v.as_object_mut() {
                obj.insert("connected".to_string(), json!(conns.contains_key(&d.id)));
                obj.insert(
                    "since".to_string(),
                    json!(conns.get(&d.id).copied().unwrap_or(0)),
                );
            }
            v
        })
        .collect();
    // 本机出口 IP 与它所在的 /24：设备检测默认扫这一段（新设备一般和电脑同网段）
    let local_ip = crate::modules::light::local_ip().map(|ip| ip.to_string());
    ApiResponse::ok(json!({
        "config": {
            "devices": devices,
            "base_sync": cfg.base_sync,
            "region_sync": cfg.region_sync,
            "reconnect": cfg.reconnect,
        },
        "local_ip": local_ip,
        "local_subnet": local_ip.as_deref().and_then(crate::modules::light::subnet_of),
        "default_subnet": crate::modules::light::default_subnet(&cfg),
        "connected": conns.len(),
        "actions": actions
    }))
}

/// 保存灯控全局设置（多维表格同步 / 区域判定 / 自动重连）。
pub async fn light_config_save(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let mut cfg = crate::modules::light::load_config();
    // 多维表格选项同步配置：前端回传目标标识；最近同步时间/结果以服务端为准，不被覆盖。
    if let Some(bs) = input.get("base_sync").and_then(|x| x.as_object()) {
        let mut keep = cfg.base_sync.clone();
        if let Some(b) = bs.get("enabled").and_then(|x| x.as_bool()) {
            keep.enabled = b;
        }
        if let Some(v) = bs.get("credential").and_then(|x| x.as_str()) {
            keep.credential = v.trim().to_string();
        }
        if let Some(v) = bs.get("credential_type").and_then(|x| x.as_str()) {
            keep.credential_type = if v.trim() == "user" {
                "user".into()
            } else {
                "app".into()
            };
        }
        if let Some(v) = bs.get("state").and_then(|x| x.as_str()) {
            keep.state = v.trim().to_string();
        }
        if let Some(v) = bs.get("app_token").and_then(|x| x.as_str()) {
            keep.app_token = v.trim().to_string();
        }
        if let Some(v) = bs.get("wiki_token").and_then(|x| x.as_str()) {
            keep.wiki_token = v.trim().to_string();
        }
        if let Some(v) = bs.get("table_id").and_then(|x| x.as_str()) {
            keep.table_id = v.trim().to_string();
        }
        if let Some(v) = bs.get("device_field_id").and_then(|x| x.as_str()) {
            keep.device_field_id = v.trim().to_string();
        }
        if let Some(v) = bs.get("device_field_name").and_then(|x| x.as_str()) {
            keep.device_field_name = v.trim().to_string();
        }
        if let Some(v) = bs.get("cmd_field_id").and_then(|x| x.as_str()) {
            keep.cmd_field_id = v.trim().to_string();
        }
        if let Some(v) = bs.get("cmd_field_name").and_then(|x| x.as_str()) {
            keep.cmd_field_name = v.trim().to_string();
        }
        if let Some(v) = bs.get("duration_field_id").and_then(|x| x.as_str()) {
            keep.duration_field_id = v.trim().to_string();
        }
        if let Some(v) = bs.get("duration_field_name").and_then(|x| x.as_str()) {
            keep.duration_field_name = v.trim().to_string();
        }
        if let Some(b) = bs.get("subscribe_doc").and_then(|x| x.as_bool()) {
            keep.subscribe_doc = b;
        }
        // 绑定身份以请求中的真实 App ID 为准；凭证名称可任意修改，不参与关联。
        let requested_app_id = bs
            .get("app_id")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim();
        if !requested_app_id.is_empty() {
            let exists = crate::credentials::saved_brief()
                .into_iter()
                .any(|x| x.2 == requested_app_id);
            if !exists {
                return ApiResponse::fail(format!("App ID {} 对应的凭证不存在", requested_app_id));
            }
            keep.app_id = requested_app_id.to_string();
        } else {
            // 兼容尚未保存 App ID 的旧配置。
            keep.app_id =
                crate::modules::light::credential_app_id(&keep.credential).unwrap_or_default();
        }
        let field_ready = !keep.device_field_id.is_empty() || !keep.device_field_name.is_empty();
        if !keep.enabled || keep.app_token.is_empty() || keep.table_id.is_empty() || !field_ready {
            keep.last_result = String::new();
        }
        cfg.base_sync = keep.clone();
        // 多文档绑定：App ID + 文档 + 数据表唯一确定一项，更新已有项或追加新项。
        if !keep.app_id.trim().is_empty()
            && !keep.app_token.trim().is_empty()
            && !keep.table_id.trim().is_empty()
        {
            if let Some(existing) = cfg.documents.iter_mut().find(|d| {
                let saved_app_id = if d.app_id.trim().is_empty() {
                    crate::modules::light::credential_app_id(&d.credential).unwrap_or_default()
                } else {
                    d.app_id.trim().to_string()
                };
                saved_app_id == keep.app_id
                    && d.app_token == keep.app_token
                    && d.table_id == keep.table_id
            }) {
                *existing = keep;
            } else {
                cfg.documents.push(keep);
            }
        }
    }
    // 区域判定联动配置：前端回传目标标识；最近执行时间/结果以服务端为准，不被覆盖。
    if let Some(rs) = input.get("region_sync").and_then(|x| x.as_object()) {
        let mut keep = cfg.region_sync.clone();
        if let Some(b) = rs.get("enabled").and_then(|x| x.as_bool()) {
            keep.enabled = b;
        }
        if let Some(v) = rs.get("credential").and_then(|x| x.as_str()) {
            keep.credential = v.trim().to_string();
        }
        if let Some(v) = rs.get("credential_type").and_then(|x| x.as_str()) {
            keep.credential_type = if v.trim() == "user" {
                "user".into()
            } else {
                "app".into()
            };
        }
        if let Some(v) = rs.get("state").and_then(|x| x.as_str()) {
            keep.state = v.trim().to_string();
        }
        if let Some(v) = rs.get("app_token").and_then(|x| x.as_str()) {
            keep.app_token = v.trim().to_string();
        }
        if let Some(v) = rs.get("wiki_token").and_then(|x| x.as_str()) {
            keep.wiki_token = v.trim().to_string();
        }
        if let Some(v) = rs.get("source_url").and_then(|x| x.as_str()) {
            keep.source_url = v.trim().to_string();
        }
        if let Some(v) = rs.get("table_id").and_then(|x| x.as_str()) {
            keep.table_id = v.trim().to_string();
        }
        if let Some(v) = rs.get("region_field_id").and_then(|x| x.as_str()) {
            keep.region_field_id = v.trim().to_string();
        }
        if let Some(v) = rs.get("region_field_name").and_then(|x| x.as_str()) {
            keep.region_field_name = v.trim().to_string();
        }
        if let Some(v) = rs.get("point_field_id").and_then(|x| x.as_str()) {
            keep.point_field_id = v.trim().to_string();
        }
        if let Some(v) = rs.get("point_field_name").and_then(|x| x.as_str()) {
            keep.point_field_name = v.trim().to_string();
        }
        if let Some(v) = rs.get("result_field_id").and_then(|x| x.as_str()) {
            keep.result_field_id = v.trim().to_string();
        }
        if let Some(v) = rs.get("result_field_name").and_then(|x| x.as_str()) {
            keep.result_field_name = v.trim().to_string();
        }
        if let Some(b) = rs.get("subscribe_doc").and_then(|x| x.as_bool()) {
            keep.subscribe_doc = b;
        }
        keep.app_id =
            crate::modules::light::credential_app_id(&keep.credential).unwrap_or_default();
        let fields_ready = (!keep.region_field_id.is_empty() || !keep.region_field_name.is_empty())
            && (!keep.point_field_id.is_empty() || !keep.point_field_name.is_empty())
            && (!keep.result_field_id.is_empty() || !keep.result_field_name.is_empty());
        if !keep.enabled || keep.app_token.is_empty() || keep.table_id.is_empty() || !fields_ready {
            keep.last_result = String::new();
        }
        cfg.region_sync = keep;
    }
    // 自动重连配置：开关 + 间隔分钟（夹取 1–30）。
    if let Some(rc) = input.get("reconnect").and_then(|x| x.as_object()) {
        let mut keep = cfg.reconnect.clone();
        if let Some(b) = rc.get("enabled").and_then(|x| x.as_bool()) {
            keep.enabled = b;
        }
        if let Some(v) = rc.get("interval_min").and_then(|x| x.as_u64()) {
            keep.interval_min = v.clamp(1, 30) as u32;
        } else if let Some(v) = rc.get("interval_min").and_then(|x| x.as_str()) {
            if let Ok(n) = v.trim().parse::<u32>() {
                keep.interval_min = n.clamp(1, 30);
            }
        }
        cfg.reconnect = keep;
    }
    // 只要勾选「订阅云文档」，每次保存都必须先检查远端状态，未订阅则立即订阅。
    // 同步等待结果：检查或订阅失败就返回错误，不再后台静默忽略。
    if cfg.base_sync.subscribe_doc
        && !cfg.base_sync.credential.is_empty()
        && !cfg.base_sync.app_token.is_empty()
    {
        if let Err(e) = crate::modules::light_base_sync::ensure_subscribed(&cfg).await {
            return ApiResponse::fail(format!("云文档订阅检查或订阅失败：{e}"));
        }
    }
    match crate::modules::light::save_config(&cfg) {
        Ok(_) => {
            // 配置了设备名 / 指令字段时，后台把本地清单单向同步为对应单选选项，不阻塞保存。
            if !cfg.base_sync.credential.is_empty()
                && !cfg.base_sync.app_token.is_empty()
                && !cfg.base_sync.table_id.is_empty()
            {
                if !cfg.base_sync.device_field_id.is_empty()
                    || !cfg.base_sync.device_field_name.is_empty()
                {
                    let snapshot = cfg.clone();
                    tokio::spawn(async move {
                        let _ =
                            crate::modules::light_base_sync::sync_device_options(&snapshot).await;
                    });
                }
                if !cfg.base_sync.cmd_field_id.is_empty()
                    || !cfg.base_sync.cmd_field_name.is_empty()
                {
                    let snapshot = cfg.clone();
                    tokio::spawn(async move {
                        let _ = crate::modules::light_base_sync::sync_cmd_options(&snapshot).await;
                    });
                }
            }
            // 区域判定联动：同样在开启订阅且凭证、多维表格齐全时后台订阅当前文档。
            if cfg.region_sync.subscribe_doc
                && !cfg.region_sync.credential.is_empty()
                && !cfg.region_sync.app_token.is_empty()
            {
                let snapshot = cfg.clone();
                tokio::spawn(async move {
                    let _ = crate::modules::region_base_sync::ensure_subscribed(&snapshot).await;
                });
            }
            ApiResponse::ok(json!(cfg))
        }
        Err(e) => ApiResponse::fail(e),
    }
}

/// 新增或修改一台设备：带 id 就是修改，不带就是新增。
pub async fn light_device_save(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let cfg_now = crate::modules::light::load_config();
    let id = input
        .get("id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let mut cfg = cfg_now.clone();
    let mut adopted: Option<Value> = None;
    if id.is_empty() {
        let base = crate::modules::light::LightDevice {
            id: crate::modules::light::new_id(),
            name: format!("报警灯 {}", cfg_now.devices.len() + 1),
            ..Default::default()
        };
        let mut dev = match read_device(&input, base) {
            Ok(d) => d,
            Err(e) => return ApiResponse::fail(e),
        };
        // 这台设备以前加过（删了再加 / 换目录重装）：把档案里的 MAC、音量、锁定捡回来
        adopted = crate::modules::light::adopt_device(&mut dev);
        cfg.devices.push(dev);
    } else {
        let base = match cfg_now.devices.iter().find(|d| d.id == id) {
            Some(d) => d.clone(),
            None => return ApiResponse::fail("设备不存在，可能已被删除"),
        };
        let dev = match read_device(&input, base) {
            Ok(d) => d,
            Err(e) => return ApiResponse::fail(e),
        };
        if let Some(slot) = cfg.devices.iter_mut().find(|d| d.id == id) {
            *slot = dev;
        }
    }

    let saved_id = if id.is_empty() {
        cfg.devices.last().map(|d| d.id.clone()).unwrap_or_default()
    } else {
        id.clone()
    };
    match crate::modules::light::save_config(&cfg) {
        Ok(_) => {
            // 新设备是同一台老设备：把套用结果带回去，前端好提示「已恢复档案」
            if let Some(a) = adopted.as_ref() {
                if let Some(d) = a.get("device_id").and_then(|x| x.as_str()) {
                    if let Some(saved) = cfg.devices.iter().find(|x| x.id == d) {
                        crate::modules::light::remember_profile(saved, saved.volume);
                    }
                }
            }
            // 不管新增还是编辑，都把这次的型号/改名写进档案：
            // 早先只有「命中老档案」才写，于是新建时填的型号丢了，删了再加也回不来。
            if let Some(saved) = cfg.devices.iter().find(|x| x.id == saved_id) {
                crate::modules::light::remember_profile(saved, saved.volume);
            }
            spawn_base_sync(&cfg);
            let mut body = json!(cfg);
            if let Some(o) = body.as_object_mut() {
                if let Some(a) = adopted {
                    o.insert("adopted".to_string(), a);
                }
            }
            ApiResponse::ok(body)
        }
        Err(e) => ApiResponse::fail(e),
    }
}

/// 保存某台设备的「音量设定值 / 锁定开关」（不动其它字段）。
pub async fn light_device_volume(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let id = input
        .get("device_id")
        .or_else(|| input.get("id"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let mut cfg = crate::modules::light::load_config();
    let Some(idx) = cfg.devices.iter().position(|d| d.id == id) else {
        return ApiResponse::fail("设备不存在，可能已被删除");
    };
    if let Some(v) = input.get("volume") {
        if v.is_null() {
            cfg.devices[idx].volume = None;
        } else {
            let n = v
                .as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()));
            match n {
                Some(n) if n <= 30 => cfg.devices[idx].volume = Some(n as u8),
                Some(_) => return ApiResponse::fail("音量要在 0–30 之间"),
                None => return ApiResponse::fail("音量格式不正确"),
            }
        }
    }
    if let Some(b) = input.get("lock").and_then(|x| x.as_bool()) {
        cfg.devices[idx].volume_lock = b;
    }
    let dev_now = cfg.devices[idx].clone();
    match crate::modules::light::save_config(&cfg) {
        Ok(_) => {
            // 音量 / 锁定是跟着设备走的：立刻写进档案，删了再加也能恢复
            crate::modules::light::remember_profile(&dev_now, dev_now.volume);
            ApiResponse::ok(json!(cfg))
        }
        Err(e) => ApiResponse::fail(e),
    }
}

/// 校验设备当前音量与保存值是否一致（0x43 实读，不是猜的）。
pub async fn light_vol_check(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let id = input
        .get("device_id")
        .or_else(|| input.get("id"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let cfg = crate::modules::light::load_config();
    let dev = match crate::modules::light::pick_device(&cfg, Some(&id)) {
        Ok(d) => d,
        Err(e) => return ApiResponse::fail(e),
    };
    match crate::modules::light::check_volume(&dev).await {
        Ok((current, saved)) => {
            let same = match (current, saved) {
                (Some(a), Some(b)) => Some(a == b),
                _ => None,
            };
            ApiResponse::ok(json!({
                "device_id": dev.id,
                "current": current,
                "saved": saved,
                "match": same,
                "lock": dev.volume_lock,
            }))
        }
        Err(e) => ApiResponse::fail(e),
    }
}

/// 删除一台设备：必须先断开连接（指令记录保留）。
pub async fn light_device_delete(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let id = input
        .get("id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if id.is_empty() {
        return ApiResponse::fail("缺少设备 id");
    }
    if crate::modules::light::is_connected(&id).await {
        return ApiResponse::fail("该设备还在连接中，请先断开连接再删除");
    }
    let mut cfg = crate::modules::light::load_config();
    let before = cfg.devices.len();
    cfg.devices.retain(|d| d.id != id);
    if cfg.devices.len() == before {
        return ApiResponse::fail("设备不存在，可能已被删除");
    }
    match crate::modules::light::save_config(&cfg) {
        Ok(_) => {
            spawn_base_sync(&cfg);
            ApiResponse::ok(json!(cfg))
        }
        Err(e) => ApiResponse::fail(e),
    }
}

/// 新建连接。
pub async fn light_device_connect(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let id = input
        .get("id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let cfg = crate::modules::light::load_config();
    let dev = match crate::modules::light::pick_device(&cfg, Some(&id)) {
        Ok(d) => d,
        Err(e) => return ApiResponse::fail(e),
    };
    match crate::modules::light::connect_device(&dev).await {
        Ok(mut v) => {
            // 连上就补 MAC（同网段能从 ARP 拿到；拿不到不影响用），放后台别拖慢「连接」
            let for_mac = dev.clone();
            tokio::spawn(async move {
                crate::modules::light::bind_mac_if_missing(&for_mac).await;
            });
            // 档案里存过音量，就按档案把设备音量设回去：设备断电重启 / 恢复出厂后不会被重置
            let restored = crate::modules::light::restore_saved_volume(&dev).await;
            if let Some(o) = v.as_object_mut() {
                if let Some(t) = restored {
                    o.insert("restored".to_string(), json!(t));
                }
            }
            ApiResponse::ok(v)
        }
        Err(e) => ApiResponse::fail(e),
    }
}

/// 断开连接。
pub async fn light_device_disconnect(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let id = input
        .get("id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if id.is_empty() {
        return ApiResponse::fail("缺少设备 id");
    }
    match crate::modules::light::disconnect_device(&id).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 批量下发：device_ids 为空表示全部设备。
pub async fn light_batch(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let action = input
        .get("action")
        .and_then(|x| x.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if action.is_empty() {
        return ApiResponse::fail("缺少 action 参数");
    }
    let ids: Vec<String> = input
        .get("device_ids")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let result = crate::modules::light::send_batch(ids, &action).await;
    if result.get("items").is_none() {
        return ApiResponse::fail(
            result
                .get("error")
                .and_then(|x| x.as_str())
                .unwrap_or("批量下发失败"),
        );
    }
    ApiResponse::ok(result)
}

/// 探测某台设备（也可直接测表单里还没保存的地址）。
pub async fn light_device_probe(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let cfg = crate::modules::light::load_config();
    let id = input
        .get("id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim();
    let saved = if id.is_empty() {
        None
    } else {
        cfg.devices.iter().find(|d| d.id == id).cloned()
    };

    let host = input
        .get("host")
        .and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| saved.as_ref().map(|d| d.host.clone()));
    let Some(host) = host else {
        return ApiResponse::fail("请先填写设备地址");
    };
    let port = input
        .get("port")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
        })
        .map(|n| n.clamp(1, 65535) as u16)
        .or_else(|| saved.as_ref().map(|d| d.port))
        .unwrap_or(23);
    let timeout_ms = input
        .get("timeout_ms")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
        })
        .unwrap_or_else(|| saved.as_ref().map(|d| d.timeout_ms).unwrap_or(3000));

    ApiResponse::ok(crate::modules::light::probe_target(&host, port, timeout_ms).await)
}

/// 下发一条灯控指令到指定设备（不传 device_id 走第一台）。
pub async fn light_cmd(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let action = input
        .get("action")
        .and_then(|x| x.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if action.is_empty() {
        return ApiResponse::fail("缺少 action 参数");
    }
    let device_id = input
        .get("device_id")
        .and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let Some(spec) = crate::modules::light::action_spec(&action) else {
        return ApiResponse::fail(format!("未知指令：{action}"));
    };
    let (values, pairs) = crate::modules::light::read_values(spec, &input);
    match crate::modules::light::send_action(device_id.as_deref(), &action, &values, &pairs, None)
        .await
    {
        Ok(rec) => ApiResponse::ok(rec),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 按 GDGJ 指令下发：`{device_id?, text:"GDGJ-设备名-曲目-1"}`。
/// 四段式由 `light::parse_gdgj_detail` 解析，曲目固定循环播放。
/// 下发后采样设备实况：确认在播、曲目号、音量、0x42 播放状态。
/// 曲目号（0x70）和播放状态（0x42）任一确认在播就算数——有的机型组合播放时不报曲目号。
/// 采样设备实况：`(确认在播, 曲目号, 音量, 播放状态, 有没有收到任何回包)`。
///
/// 第一站放在 250ms：提示音常常只有一两秒，等到 700ms 才看就只剩「已停止」了。
async fn sample_playing(
    dev: &crate::modules::light::LightDevice,
) -> (bool, Option<u8>, Option<u8>, Option<u8>, bool, bool) {
    let mut track: Option<u8> = None;
    let mut vol: Option<u8> = None;
    let mut play: Option<u8> = None;
    let mut heard = false;
    // 有没有**真的响过**：见过 0x70 曲目号 > 0 或 0x42 = 1 才算。
    // 光有回包（一路 0x42=0）说明设备听见了指令却没播——那才是「发了没反应」。
    let mut ever_playing = false;
    for step in [250u64, 700, 1200] {
        tokio::time::sleep(std::time::Duration::from_millis(step)).await;
        let (t, v) = crate::modules::light::playing_state(dev).await;
        let ps = crate::modules::light::play_state(dev).await;
        // 只要有一项回了值，就说明链路是通的、指令被设备看到了
        if t.is_some() || v.is_some() || ps.is_some() {
            heard = true;
        }
        if vol.is_none() {
            vol = v;
        }
        if play.is_none() {
            play = ps;
        }
        if let Some(x) = t {
            track = Some(x);
        }
        if t.unwrap_or(0) > 0 || ps == Some(1) {
            ever_playing = true;
        }
        if track.unwrap_or(0) > 0 || ps == Some(1) {
            break;
        }
    }
    let confirmed = track.unwrap_or(0) > 0 || play == Some(1);
    if confirmed {
        ever_playing = true;
    }
    (confirmed, track, vol, play, heard, ever_playing)
}

pub async fn light_gdgj(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let device_id = input
        .get("device_id")
        .and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let text = input
        .get("text")
        .and_then(|x| x.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if text.is_empty() {
        return ApiResponse::fail("缺少指令，例如 GDGJ-报警2-曲目-1");
    }
    let cmd = match crate::modules::light::parse_gdgj_detail(&text) {
        Ok(c) => c,
        Err(e) => return ApiResponse::fail(e),
    };
    let (action, pairs) = match crate::modules::light::gdgj_action(&cmd) {
        Ok(v) => v,
        Err(e) => return ApiResponse::fail(e),
    };
    let values: Vec<u32> = if matches!(action, "play_track" | "loop_track") {
        vec![cmd.track().unwrap_or(0)]
    } else {
        Vec::new()
    };
    match crate::modules::light::send_action(device_id.as_deref(), action, &values, &pairs, None)
        .await
    {
        Ok(rec) => {
            let mut out = rec;
            // 组合播放（0x21）没有应答字节，发出去不等于播出来，只能回头问「在播第几曲」。
            // 但有些机型**组合播放时 0x70 的 DH 一直是 0**（明明在响），所以 DH=0 只能算
            // 「看不出」，不能算「没播」——去年那条「没在播」的误报就是这么来的。
            // 这里分三次采样（约 0.7s / 1.5s / 2.6s），任一时刻报了曲目就算确认在播。
            let cfg = crate::modules::light::load_config();
            if let Ok(dev) = crate::modules::light::pick_device(&cfg, device_id.as_deref()) {
                let (mut confirmed, mut track, vol, mut play, heard, mut ever) =
                    sample_playing(&dev).await;
                let mut fallback = "";
                // 设备明确回「未找到指定文件」：这首不在这个文件夹里。
                // 现场两种都有——音频平铺在根目录的（文件夹 0）、放在文件夹 1 里的。
                // 先把「回复里带未找到」当成文件夹写错，自动换另一个文件夹重发一次，
                // 而不是让用户自己去猜 folder 到底该写几。
                let miss = out
                    .get("reply")
                    .and_then(|v| v.as_str())
                    .map(|s| s.contains("未找到") || s.contains("0x40"))
                    .unwrap_or(false);
                if !confirmed && action == "combo_play" && miss {
                    let tr = cmd.track().unwrap_or(0);
                    let seg = format!("{:02}-{:02}", 0, tr);
                    if crate::modules::light::send_action(
                        Some(&dev.id),
                        "combo_play",
                        &[],
                        &seg,
                        None,
                    )
                    .await
                    .is_ok()
                    {
                        fallback = "folder";
                        let r = sample_playing(&dev).await;
                        confirmed = r.0;
                        ever = r.5;
                        if r.1.is_some() {
                            track = r.1;
                        }
                        if r.3.is_some() {
                            play = r.3;
                        }
                    }
                }
                // 退回 0x03 的判据：**这一发从头到尾没响过**（没采到过曲目号、也没采到过「播放中」）。
                // 只看「有没有回包」是不够的：设备会把 0x42 一路回 0，说明它听见了指令却没播，
                // 现场就是「GDGJ-2-1 没有任何反应」。而如果真响过再变停止，那就是播完了，
                // 补一帧 0x03 会从头再播一遍（还会因为 0x03 是循环停不下来）。
                if !confirmed && !ever && action == "combo_play" {
                    if crate::modules::light::send_action(
                        Some(&dev.id),
                        "play_track",
                        &[cmd.track().unwrap_or(0)],
                        "",
                        None,
                    )
                    .await
                    .is_ok()
                    {
                        fallback = "play_track";
                        let r = sample_playing(&dev).await;
                        confirmed = r.0;
                        ever = r.5;
                        if r.1.is_some() {
                            track = r.1;
                        }
                        if r.3.is_some() {
                            play = r.3;
                        }
                    }
                }

                // 循环没响：`0x08` 是固件原生循环，但有的批次不认。再试组合播放单段，
                // 最后试 `0x03 指定曲目`。三条都发过还没声，就不是指令的问题了。
                if !confirmed && !ever && action == "loop_track" {
                    let tr = cmd.track().unwrap_or(0);
                    if tr <= 255 {
                        let seg = format!("{:02}-{:02}", 1, tr);
                        if crate::modules::light::send_action(
                            Some(&dev.id),
                            "combo_play",
                            &[],
                            &seg,
                            None,
                        )
                        .await
                        .is_ok()
                        {
                            fallback = "combo";
                            let r = sample_playing(&dev).await;
                            confirmed = r.0;
                            ever = r.5;
                            if r.1.is_some() {
                                track = r.1;
                            }
                            if r.3.is_some() {
                                play = r.3;
                            }
                        }
                    }
                    if !confirmed && !ever {
                        if crate::modules::light::send_action(
                            Some(&dev.id),
                            "play_track",
                            &[cmd.track().unwrap_or(0)],
                            "",
                            None,
                        )
                        .await
                        .is_ok()
                        {
                            fallback = "play_track";
                            let r = sample_playing(&dev).await;
                            confirmed = r.0;
                            ever = r.5;
                            if r.1.is_some() {
                                track = r.1;
                            }
                            if r.3.is_some() {
                                play = r.3;
                            }
                        }
                    }
                }
                if let Some(o) = out.as_object_mut() {
                    o.insert("fallback".to_string(), json!(fallback));
                    // 设备有没有回过包：界面据此区分「播完了」和「根本没通」
                    o.insert("heard".to_string(), json!(heard));
                    // 有没有真的响过：界面靠它区分「播完了」和「压根没播」
                    o.insert("ever_playing".to_string(), json!(ever));
                    // 设备有没有说「未找到文件」：这是真问题，界面要提示；只是播完了就别吓人
                    o.insert("missed_file".to_string(), json!(miss));
                    // true=确认在播（曲目号或 0x42 播放中）；false=问到回包但都显示没播；null=根本没问到
                    let known = track.is_some() || play.is_some();
                    o.insert(
                        "playing".to_string(),
                        json!(if confirmed {
                            Some(true)
                        } else if known {
                            Some(false)
                        } else {
                            None::<bool>
                        }),
                    );
                    o.insert("playing_known".to_string(), json!(known));
                    o.insert("play_state".to_string(), json!(play)); // 0 停 1 播 2 暂停
                    o.insert("playing_track".to_string(), json!(track));
                    o.insert("device_volume".to_string(), json!(vol));
                    o.insert("want_track".to_string(), json!(cmd.track().unwrap_or(0)));
                    o.insert("want_times".to_string(), json!(0u32));
                    // 曲目固定循环播放
                    o.insert("want_loop".to_string(), json!(true));
                }
            }
            ApiResponse::ok(out)
        }
        Err(e) => ApiResponse::fail(e),
    }
}

/// 扫描网段，发现可连的串口服务器。
pub async fn light_scan(Json(input): Json<Value>) -> Json<ApiResponse<Value>> {
    let cfg = crate::modules::light::load_config();
    let default_subnet = crate::modules::light::default_subnet(&cfg);
    let subnet = input
        .get("subnet")
        .and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(default_subnet);
    let port = input
        .get("port")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
        })
        .map(|n| n.clamp(1, 65535) as u16)
        .or_else(|| cfg.devices.first().map(|d| d.port))
        .unwrap_or(23);
    let timeout_ms = input
        .get("timeout_ms")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
        })
        .unwrap_or(300);

    let started = std::time::Instant::now();
    let hosts = match crate::modules::light::scan_subnet(&subnet, port, timeout_ms).await {
        Ok(v) => v,
        Err(e) => return ApiResponse::fail(e),
    };

    // 已在设备清单里的地址标出来，前端就不重复让用户添加。
    let known: Vec<(String, String, u16)> = cfg
        .devices
        .iter()
        .map(|d| (d.id.clone(), d.host.trim().to_string(), d.port))
        .collect();
    let items: Vec<Value> = hosts
        .into_iter()
        .map(|mut item| {
            let host = item.get("host").and_then(|v| v.as_str()).unwrap_or("");
            let hit = known
                .iter()
                .find(|(_, h, p)| h == host && *p == port)
                .map(|(id, _, _)| id.clone());
            if let Some(obj) = item.as_object_mut() {
                obj.insert("known_id".to_string(), json!(hit));
            }
            item
        })
        .collect();

    ApiResponse::ok(json!({
        "subnet": subnet,
        "port": port,
        "scanned": 254,
        "ms": started.elapsed().as_millis(),
        "items": items,
    }))
}

/// 最近的指令记录，可按设备过滤。
pub async fn light_logs(Query(q): Query<Value>) -> Json<ApiResponse<Value>> {
    let limit = q
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(20)
        .clamp(1, 200) as usize;
    let device_id = q
        .get("device_id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let kind = q
        .get("kind")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    ApiResponse::ok(json!({
        "items": crate::modules::light::recent_logs(limit, device_id.as_deref(), kind.as_deref())
    }))
}

/// 清空灯控下发 / 心跳记录。
pub async fn light_logs_clear() -> Json<ApiResponse<Value>> {
    crate::modules::light::clear_logs();
    ApiResponse::ok(json!({ "cleared": true }))
}
