//! 理文告警灯：区域判定的多维表格记录变更订阅与推送记录查看。
//! 复用灯控已有的飞书事件长连接、订阅能力和原始推送日志，不直接下发设备指令。

use async_trait::async_trait;
use axum::{extract::Query, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::Duration;

use super::{ModuleContext, ModuleError, ModuleMeta, WorkModule};
use crate::error::ApiResponse;
use crate::modules::light::{LightConfig, RegionSyncConfig};

fn valid_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct AlarmConfig {
    #[serde(default)]
    region_sync: RegionSyncConfig,
    #[serde(default)]
    area_sync: RegionSyncConfig,
}

/// 告警灯目标独立保存，绝不回退读取飞书灯控的 region_sync 旧配置。
fn config_path() -> std::path::PathBuf {
    crate::modules::light::data_dir().join("liman_alarm_config.json")
}

fn decode_region(value: Option<Value>) -> RegionSyncConfig {
    value
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

fn decode_config(value: Option<Value>) -> AlarmConfig {
    match value {
        Some(v) if v.get("region_sync").is_some() || v.get("area_sync").is_some() => {
            serde_json::from_value(v).unwrap_or_default()
        }
        legacy => AlarmConfig {
            region_sync: decode_region(legacy),
            area_sync: RegionSyncConfig::default(),
        },
    }
}

fn load_alarm() -> AlarmConfig {
    decode_config(crate::secure_store::read_json(&config_path()))
}

fn save_alarm(config: &AlarmConfig) -> Result<(), String> {
    let value = serde_json::to_value(config).map_err(|e| e.to_string())?;
    if crate::secure_store::write_json(&config_path(), &value) {
        Ok(())
    } else {
        Err("写入理文告警灯配置失败".into())
    }
}

fn config_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn load_region() -> RegionSyncConfig {
    load_alarm().region_sync
}

fn save_region(region: &RegionSyncConfig) -> Result<(), String> {
    let _guard = config_lock().lock().map_err(|_| "配置锁不可用")?;
    let mut config = load_alarm();
    config.region_sync = region.clone();
    save_alarm(&config)
}

fn load_area() -> RegionSyncConfig {
    load_alarm().area_sync
}

fn save_area(area: &RegionSyncConfig) -> Result<(), String> {
    let _guard = config_lock().lock().map_err(|_| "配置锁不可用")?;
    let mut config = load_alarm();
    config.area_sync = area.clone();
    save_alarm(&config)
}

#[derive(Clone, Debug, PartialEq)]
struct GeoPoint {
    x: f64,
    y: f64,
    lon_text: String,
    lat_text: String,
}

#[derive(Clone, Debug)]
struct AreaRecord {
    record_id: String,
    points: Vec<GeoPoint>,
}

#[derive(Clone, Default)]
struct AreaMemory {
    app_token: String,
    table_id: String,
    records: Vec<AreaRecord>,
    invalid_records: usize,
    loaded_at: i64,
    updated_at: i64,
    refresh_count: u64,
    last_error: String,
}

fn area_memory() -> &'static RwLock<AreaMemory> {
    static MEMORY: OnceLock<RwLock<AreaMemory>> = OnceLock::new();
    MEMORY.get_or_init(|| RwLock::new(AreaMemory::default()))
}

fn area_memory_json() -> Value {
    let memory = area_memory().read().unwrap().clone();
    json!({
        "app_token": memory.app_token,
        "table_id": memory.table_id,
        "loaded": memory.updated_at > 0,
        "record_count": memory.records.len(),
        "invalid_records": memory.invalid_records,
        "loaded_at": memory.loaded_at,
        "updated_at": memory.updated_at,
        "refresh_count": memory.refresh_count,
        "last_error": memory.last_error,
    })
}

#[derive(Clone, Default)]
struct MatchStatus {
    time: i64,
    record_id: String,
    point: String,
    matched_record_id: String,
    result: String,
    error: String,
}

fn match_status() -> &'static RwLock<MatchStatus> {
    static STATUS: OnceLock<RwLock<MatchStatus>> = OnceLock::new();
    STATUS.get_or_init(|| RwLock::new(MatchStatus::default()))
}

fn set_match_status(status: MatchStatus) {
    *match_status().write().unwrap() = status;
}

fn match_status_json() -> Value {
    let status = match_status().read().unwrap().clone();
    json!({
        "time": status.time,
        "record_id": status.record_id,
        "point": status.point,
        "matched_record_id": status.matched_record_id,
        "result": status.result,
        "error": status.error,
    })
}

const BASE: &str = "https://open.feishu.cn";

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "连接初始化失败".into())
}

async fn access_token(region: &RegionSyncConfig) -> Result<String, String> {
    if region.credential_type == "user" {
        if region.state.trim().is_empty() || region.app_id.trim().is_empty() {
            return Err("用户身份缺少授权，请重新完成用户授权".into());
        }
        return crate::http::oauth::scoped_user_token(&client()?, &region.app_id, &region.state)
            .await;
    }
    let secret = crate::credentials::secret_for(region.app_id.trim())
        .or_else(|| {
            crate::credentials::secret_for_cred(region.credential.trim(), region.app_id.trim())
        })
        .ok_or("所选凭证缺少 App Secret，无法访问多维表格")?;
    Ok(
        crate::token_cache::tenant_token(&client()?, region.app_id.trim(), &secret, BASE)
            .await?
            .token,
    )
}

async fn call(req: reqwest::RequestBuilder) -> Result<Value, String> {
    let response = req.send().await.map_err(|e| format!("飞书请求失败：{e}"))?;
    let status = response.status();
    let value: Value = response
        .json()
        .await
        .map_err(|e| format!("飞书返回解析失败：{e}"))?;
    if !status.is_success() || value["code"].as_i64() != Some(0) {
        return Err(format!(
            "飞书接口失败（HTTP {}，code {}）：{}",
            status.as_u16(),
            value["code"],
            value["msg"].as_str().unwrap_or("未知错误")
        ));
    }
    value
        .get("data")
        .cloned()
        .ok_or_else(|| "飞书接口缺少 data".into())
}

async fn list_fields(region: &RegionSyncConfig) -> Result<Vec<Value>, String> {
    let token = access_token(region).await?;
    let url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/fields",
        region.app_token.trim(),
        region.table_id.trim()
    );
    let mut output = Vec::new();
    let mut page = String::new();
    let mut seen = HashSet::new();
    loop {
        let mut query = vec![("page_size", "100".to_string())];
        if !page.is_empty() {
            query.push(("page_token", page.clone()));
        }
        let data = call(client()?.get(&url).bearer_auth(&token).query(&query)).await?;
        let items = data["items"]
            .as_array()
            .ok_or("字段清单缺少 items，未按空列表处理")?;
        output.extend(items.iter().cloned());
        if data["has_more"] != true {
            break;
        }
        page = data["page_token"].as_str().unwrap_or("").to_string();
        if page.is_empty() || !seen.insert(page.clone()) {
            return Err("字段分页不完整，不能认为清单齐全".into());
        }
    }
    Ok(output)
}

async fn list_records(region: &RegionSyncConfig) -> Result<Vec<Value>, String> {
    let token = access_token(region).await?;
    let url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/records",
        region.app_token.trim(),
        region.table_id.trim()
    );
    let mut output = Vec::new();
    let mut page = String::new();
    let mut seen = HashSet::new();
    loop {
        let mut query = vec![("page_size", "500".to_string())];
        if !page.is_empty() {
            query.push(("page_token", page.clone()));
        }
        let data = call(client()?.get(&url).bearer_auth(&token).query(&query)).await?;
        let empty = data["items"].is_null()
            && data["has_more"] != true
            && data.get("total").and_then(Value::as_u64) == Some(0);
        if empty {
            break;
        }
        let items = data["items"]
            .as_array()
            .ok_or("记录清单缺少 items，未按空列表处理")?;
        output.extend(items.iter().cloned());
        if data["has_more"] != true {
            break;
        }
        page = data["page_token"].as_str().unwrap_or("").to_string();
        if page.is_empty() || !seen.insert(page.clone()) {
            return Err("记录分页不完整，不能认为已经加载全部区域数据".into());
        }
    }
    Ok(output)
}

async fn ensure_subscription(region: &RegionSyncConfig) -> Result<Value, String> {
    let mut bridge = LightConfig::default();
    bridge.region_sync = region.clone();
    let subscription = crate::modules::region_base_sync::ensure_subscribed(&bridge).await?;
    if subscription["is_subscribe"].as_bool().unwrap_or(false) {
        Ok(subscription)
    } else {
        Err("记录变更订阅未确认".into())
    }
}

fn find_field<'a>(fields: &'a [Value], names: &[&str]) -> Option<&'a Value> {
    fields.iter().find(|field| {
        let name = field["field_name"].as_str().unwrap_or("").trim();
        names.contains(&name)
    })
}

async fn populate_point_fields(region: &mut RegionSyncConfig) -> Result<(), String> {
    let fields = list_fields(region).await?;
    let point =
        find_field(&fields, &["点坐标", "点"]).ok_or("第一张表缺少“点坐标”字段（格式 x,y）")?;
    let result = find_field(&fields, &["匹配区域"]).ok_or("第一张表缺少“匹配区域”字段")?;
    region.point_field_id = point["field_id"].as_str().unwrap_or("").to_string();
    region.point_field_name = point["field_name"].as_str().unwrap_or("").to_string();
    region.result_field_id = result["field_id"].as_str().unwrap_or("").to_string();
    region.result_field_name = result["field_name"].as_str().unwrap_or("").to_string();
    if region.point_field_id.is_empty() || region.result_field_id.is_empty() {
        return Err("点坐标或匹配区域字段缺少 field_id".into());
    }
    Ok(())
}

fn value_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => {
            let text = text.trim();
            // 飞书事件中的文本字段常把 [{"text":"...","type":"text"}] 作为 JSON 字符串返回。
            if (text.starts_with('[') && text.ends_with(']'))
                || (text.starts_with('{') && text.ends_with('}'))
            {
                if let Ok(decoded @ (Value::Array(_) | Value::Object(_))) =
                    serde_json::from_str::<Value>(text)
                {
                    return value_text(&decoded);
                }
            }
            text.to_string()
        }
        Value::Number(number) => number.to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Array(items) => items
            .iter()
            .map(value_text)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join(""),
        Value::Object(_) => {
            for key in ["text", "name", "value"] {
                if let Some(value) = value.get(key) {
                    let text = value_text(value);
                    if !text.is_empty() {
                        return text;
                    }
                }
            }
            String::new()
        }
    }
}

fn parse_xy(text: &str) -> Result<(f64, f64), String> {
    let normalized = text
        .trim()
        .trim_start_matches('(')
        .trim_end_matches(')')
        .replace('，', ",");
    let parts: Vec<&str> = normalized.split(',').map(str::trim).collect();
    if parts.len() != 2 || parts.iter().any(|part| part.is_empty()) {
        return Err(format!("点坐标“{text}”格式无效，应为 x,y"));
    }
    let x = parts[0]
        .parse::<f64>()
        .map_err(|_| format!("点坐标“{text}”的 x 不是数字"))?;
    let y = parts[1]
        .parse::<f64>()
        .map_err(|_| format!("点坐标“{text}”的 y 不是数字"))?;
    if !x.is_finite() || !y.is_finite() {
        return Err("点坐标必须是有限数字".into());
    }
    Ok((x, y))
}

fn parse_area_records(records: &[Value]) -> (Vec<AreaRecord>, usize) {
    let mut output = Vec::new();
    let mut invalid = 0;
    for record in records {
        let Some(fields) = record["fields"].as_object() else {
            invalid += 1;
            continue;
        };
        let mut points = Vec::new();
        let mut valid = true;
        for index in 1..=128 {
            let lon_name = format!("经度{index}");
            let lat_name = format!("维度{index}");
            let lat_alias = format!("纬度{index}");
            let lon_value = fields.get(&lon_name);
            let lat_value = fields.get(&lat_name).or_else(|| fields.get(&lat_alias));
            if lon_value.is_none() && lat_value.is_none() {
                continue;
            }
            let lon_text = lon_value.map(value_text).unwrap_or_default();
            let lat_text = lat_value.map(value_text).unwrap_or_default();
            let (Ok(x), Ok(y)) = (lon_text.parse::<f64>(), lat_text.parse::<f64>()) else {
                valid = false;
                break;
            };
            if !x.is_finite() || !y.is_finite() {
                valid = false;
                break;
            }
            points.push(GeoPoint {
                x,
                y,
                lon_text,
                lat_text,
            });
        }
        if !valid || points.len() < 3 {
            invalid += 1;
            continue;
        }
        output.push(AreaRecord {
            record_id: record["record_id"].as_str().unwrap_or("").to_string(),
            points,
        });
    }
    (output, invalid)
}

fn point_on_segment(point: (f64, f64), a: &GeoPoint, b: &GeoPoint) -> bool {
    let cross = (point.1 - a.y) * (b.x - a.x) - (point.0 - a.x) * (b.y - a.y);
    if cross.abs() > 1e-9 {
        return false;
    }
    point.0 >= a.x.min(b.x) - 1e-9
        && point.0 <= a.x.max(b.x) + 1e-9
        && point.1 >= a.y.min(b.y) - 1e-9
        && point.1 <= a.y.max(b.y) + 1e-9
}

fn point_in_area(point: (f64, f64), polygon: &[GeoPoint]) -> bool {
    if polygon.len() < 3 {
        return false;
    }
    let mut inside = false;
    let mut previous = &polygon[polygon.len() - 1];
    for current in polygon {
        if point_on_segment(point, previous, current) {
            return true;
        }
        let crosses = (current.y > point.1) != (previous.y > point.1)
            && point.0
                < (previous.x - current.x) * (point.1 - current.y) / (previous.y - current.y)
                    + current.x;
        if crosses {
            inside = !inside;
        }
        previous = current;
    }
    inside
}

fn area_text(points: &[GeoPoint]) -> String {
    points
        .iter()
        .map(|point| format!("({},{})", point.lon_text, point.lat_text))
        .collect::<Vec<_>>()
        .join(",")
}

fn area_refresh_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

async fn refresh_area_memory_locked(region: &RegionSyncConfig) -> Result<Value, String> {
    if region.app_token.trim().is_empty() || region.table_id.trim().is_empty() {
        return Err("请先指定并订阅第二张多维表格".into());
    }
    let records = match list_records(region).await {
        Ok(records) => records,
        Err(error) => {
            area_memory().write().unwrap().last_error = error.clone();
            return Err(error);
        }
    };
    let (areas, invalid_records) = parse_area_records(&records);
    let now = chrono::Utc::now().timestamp();
    let mut memory = area_memory().write().unwrap();
    let refresh_count = memory.refresh_count + 1;
    let loaded_at = if memory.app_token == region.app_token && memory.table_id == region.table_id {
        memory.loaded_at
    } else {
        now
    };
    *memory = AreaMemory {
        app_token: region.app_token.trim().to_string(),
        table_id: region.table_id.trim().to_string(),
        records: areas,
        invalid_records,
        loaded_at,
        updated_at: now,
        refresh_count,
        last_error: String::new(),
    };
    drop(memory);
    Ok(area_memory_json())
}

async fn refresh_area_memory(region: &RegionSyncConfig) -> Result<Value, String> {
    let _guard = area_refresh_lock().lock().await;
    refresh_area_memory_locked(region).await
}

async fn refresh_saved_area() -> Result<Value, String> {
    // 等锁后重新读取配置，避免旧表的延迟请求覆盖新配置的内存快照。
    let _guard = area_refresh_lock().lock().await;
    let area = load_area();
    refresh_area_memory_locked(&area).await
}

pub fn spawn_restore_area() {
    let area = load_area();
    if area.app_token.trim().is_empty() || area.table_id.trim().is_empty() {
        return;
    }
    tokio::spawn(async {
        if let Err(error) = refresh_saved_area().await {
            eprintln!("理文告警灯区域快照恢复失败：{error}");
        }
    });
}

pub struct LimanAlarmModule;

impl LimanAlarmModule {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl WorkModule for LimanAlarmModule {
    fn meta(&self) -> ModuleMeta {
        let region = load_region();
        let configured = !region.app_token.trim().is_empty();
        ModuleMeta {
            key: "liman_alarm".into(),
            title: "理文告警灯".into(),
            description:
                "通过区域判定订阅指定多维表格的记录变更事件，集中查看收到的推送与原始报文。".into(),
            icon: "bell".into(),
            version: "1.0.0".into(),
            inputs: Vec::new(),
            has_demo: false,
            subtitle: Some("Lee & Man Alarm Light".into()),
            category: Some("运维告警".into()),
            icon_bg: Some("orange".into()),
            meta_left: Some(if configured {
                "已指定多维表格".into()
            } else {
                "区域判定".into()
            }),
            meta_right: Some("记录变更订阅".into()),
            status_dot: Some(configured),
        }
    }

    async fn run(&self, _input: Value, _ctx: &ModuleContext) -> Result<Value, ModuleError> {
        Err(ModuleError::InvalidInput(
            "请进入模块，通过区域判定指定并订阅多维表格".into(),
        ))
    }
}

/// 当前双表配置与第二张表的内存状态；凭证密钥不会随配置返回。
pub async fn config() -> Json<ApiResponse<Value>> {
    let mut config = load_alarm();
    for region in [&mut config.region_sync, &mut config.area_sync] {
        if region.app_id.trim().is_empty() {
            region.app_id =
                crate::modules::light::credential_app_id(&region.credential).unwrap_or_default();
        }
    }
    ApiResponse::ok(json!({
        "region_sync": config.region_sync,
        "area_sync": config.area_sync,
        "area_memory": area_memory_json(),
        "last_match": match_status_json(),
    }))
}

#[derive(Deserialize)]
pub struct SubscribeRequest {
    credential: String,
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    credential_type: String,
    #[serde(default)]
    state: String,
    app_token: String,
    #[serde(default)]
    wiki_token: String,
    table_id: String,
    #[serde(default)]
    source_url: String,
}

fn region_from_request(
    input: &SubscribeRequest,
    mut region: RegionSyncConfig,
) -> Result<RegionSyncConfig, String> {
    if input.credential.trim().is_empty() {
        return Err("请选择访问凭证".into());
    }
    if !valid_token(input.app_token.trim()) || !valid_token(input.table_id.trim()) {
        return Err("多维表格或数据表标识无效，请重新读取数据表".into());
    }
    if !input.wiki_token.trim().is_empty() && !valid_token(input.wiki_token.trim()) {
        return Err("知识库节点标识无效".into());
    }
    if input.credential_type == "user" && input.state.trim().is_empty() {
        return Err("用户身份缺少授权，请先完成用户授权".into());
    }
    let app_id = if input.app_id.trim().is_empty() {
        crate::modules::light::credential_app_id(input.credential.trim()).unwrap_or_default()
    } else {
        input.app_id.trim().to_string()
    };
    let credential_matches = crate::credentials::saved_brief()
        .into_iter()
        .any(|(id, _, saved_app_id)| id == input.credential.trim() && saved_app_id == app_id);
    if app_id.is_empty() || !credential_matches {
        return Err("所选凭证与 App ID 不匹配，或凭证已不存在".into());
    }
    region.enabled = true;
    region.credential = input.credential.trim().to_string();
    region.app_id = app_id;
    region.credential_type = if input.credential_type == "user" {
        "user".into()
    } else {
        "app".into()
    };
    region.state = input.state.trim().to_string();
    region.app_token = input.app_token.trim().to_string();
    region.wiki_token = input.wiki_token.trim().to_string();
    region.table_id = input.table_id.trim().to_string();
    region.source_url = input.source_url.trim().to_string();
    region.subscribe_doc = true;
    Ok(region)
}

/// 保存目标并同步确认飞书云文档订阅状态。订阅失败时不覆盖现有可用配置。
pub async fn subscribe(Json(input): Json<SubscribeRequest>) -> Json<ApiResponse<Value>> {
    let mut region = match region_from_request(&input, load_region()) {
        Ok(region) => region,
        Err(error) => return ApiResponse::fail(error),
    };

    // 后台先查询远端订阅状态，已订阅直接返回；未订阅才调用订阅接口。
    let subscription = match ensure_subscription(&region).await {
        Ok(value) => value,
        Err(error) => return ApiResponse::fail(format!("记录变更订阅失败：{error}")),
    };
    if let Err(error) = populate_point_fields(&mut region).await {
        return ApiResponse::fail(format!("第一张表字段检查失败：{error}"));
    }

    // 只有远端确认订阅后才保存展示目标；查询或订阅失败不会留下新配置。
    region.last_sync = chrono::Utc::now().timestamp();
    region.last_result = if subscription["changed"].as_bool().unwrap_or(false) {
        "订阅成功，等待记录变更推送".into()
    } else {
        "当前多维表格已订阅，等待记录变更推送".into()
    };
    if let Err(error) = save_region(&region) {
        return ApiResponse::fail(format!("订阅已完成，但配置保存失败：{error}"));
    }
    ApiResponse::ok(json!({
        "region_sync": region,
        "subscription": subscription,
    }))
}

/// 订阅第二张区域坐标表，并在确认订阅后加载全部记录到内存。
pub async fn subscribe_area(Json(input): Json<SubscribeRequest>) -> Json<ApiResponse<Value>> {
    let mut area = match region_from_request(&input, load_area()) {
        Ok(area) => area,
        Err(error) => return ApiResponse::fail(error),
    };
    let point_table = load_region();
    if point_table.app_token == area.app_token && point_table.table_id == area.table_id {
        return ApiResponse::fail("两张表不能相同，请分别选择点坐标表和区域坐标表");
    }
    let subscription = match ensure_subscription(&area).await {
        Ok(value) => value,
        Err(error) => return ApiResponse::fail(format!("区域坐标表订阅失败：{error}")),
    };
    let memory = match refresh_area_memory(&area).await {
        Ok(memory) => memory,
        Err(error) => return ApiResponse::fail(format!("区域坐标表全量加载失败：{error}")),
    };
    area.last_sync = chrono::Utc::now().timestamp();
    area.last_result = if subscription["changed"].as_bool().unwrap_or(false) {
        "订阅成功，区域数据已加载到内存".into()
    } else {
        "当前多维表格已订阅，区域数据已加载到内存".into()
    };
    if let Err(error) = save_area(&area) {
        return ApiResponse::fail(format!("区域数据已加载，但配置保存失败：{error}"));
    }
    ApiResponse::ok(json!({
        "area_sync": area,
        "subscription": subscription,
        "area_memory": memory,
    }))
}

/// 手动重新加载第二张表；后台推送变更时也复用同一全量刷新逻辑。
pub async fn reload_area() -> Json<ApiResponse<Value>> {
    match refresh_saved_area().await {
        Ok(memory) => ApiResponse::ok(json!({ "area_memory": memory })),
        Err(error) => ApiResponse::fail(error),
    }
}

fn configured_app_id(region: &RegionSyncConfig) -> String {
    if region.app_id.trim().is_empty() {
        crate::modules::light::credential_app_id(&region.credential).unwrap_or_default()
    } else {
        region.app_id.trim().to_string()
    }
}

fn target_matches(region: &RegionSyncConfig, app_id: &str, payload: &Value) -> bool {
    !region.app_token.trim().is_empty()
        && configured_app_id(region) == app_id
        && payload["event"]["file_token"].as_str().unwrap_or("") == region.app_token
        && payload["event"]["table_id"].as_str().unwrap_or("") == region.table_id
}

/// 理文告警灯使用独立的点表和区域表，不再复用飞书灯控的 region_sync 占位逻辑。
pub fn on_record(app_id: &str, payload: &Value) {
    let app_id = app_id.trim();
    if app_id.is_empty()
        || !crate::credentials::saved_brief()
            .into_iter()
            .any(|(_, _, saved_app_id)| saved_app_id == app_id)
    {
        return;
    }
    let config = load_alarm();
    let point_event = target_matches(&config.region_sync, app_id, payload);
    let area_event = target_matches(&config.area_sync, app_id, payload);
    if !point_event && !area_event {
        return;
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    if area_event {
        runtime.spawn(async move {
            let _ = refresh_saved_area().await;
        });
    }
    if point_event {
        let region = config.region_sync;
        let payload = payload.clone();
        runtime.spawn(async move {
            process_point_event(region, payload).await;
        });
    }
}

fn event_record_id(action: &Value) -> String {
    for value in [
        action.get("record_id"),
        action.get("recordId"),
        action.pointer("/record/record_id"),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(id) = value.as_str() {
            if !id.trim().is_empty() {
                return id.trim().to_string();
            }
        }
    }
    String::new()
}

fn field_values_by_id(value: &Value) -> HashMap<String, Value> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    Some((
                        item["field_id"].as_str()?.to_string(),
                        item.get("field_value")?.clone(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn record_match_error(region: &RegionSyncConfig, record_id: String, point: String, error: String) {
    set_match_status(MatchStatus {
        time: chrono::Utc::now().timestamp(),
        record_id,
        point,
        matched_record_id: String::new(),
        result: String::new(),
        error: if error.contains("记录 ID") {
            error
        } else {
            format!("{}（表 {}）", error, region.table_id)
        },
    });
}

async fn write_matched_area(
    region: &RegionSyncConfig,
    record_id: &str,
    text: &str,
) -> Result<(), String> {
    let token = access_token(region).await?;
    let field_name = if region.result_field_name.trim().is_empty() {
        "匹配区域"
    } else {
        region.result_field_name.trim()
    };
    let url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/records/{record_id}",
        region.app_token.trim(),
        region.table_id.trim()
    );
    call(client()?.put(url).bearer_auth(token).json(&json!({
        "fields": { field_name: text }
    })))
    .await?;
    Ok(())
}

async fn process_point_event(mut region: RegionSyncConfig, payload: Value) {
    if region.point_field_id.trim().is_empty() || region.result_field_id.trim().is_empty() {
        if let Err(error) = populate_point_fields(&mut region).await {
            record_match_error(&region, String::new(), String::new(), error);
            return;
        }
    }
    let Some(actions) = payload
        .pointer("/event/action_list")
        .and_then(Value::as_array)
    else {
        return;
    };
    for action in actions {
        let after = field_values_by_id(&action["after_value"]);
        let before = field_values_by_id(&action["before_value"]);
        let Some(after_point) = after.get(&region.point_field_id) else {
            continue;
        };
        // 回写“匹配区域”产生的事件不会再次进入匹配，因为点字段新旧值一致。
        if before.get(&region.point_field_id) == Some(after_point) {
            continue;
        }
        let record_id = event_record_id(action);
        if record_id.is_empty() {
            record_match_error(
                &region,
                String::new(),
                value_text(after_point),
                "推送动作缺少记录 ID，无法回写第一张表".into(),
            );
            continue;
        }
        let point_text = value_text(after_point);
        let point = match parse_xy(&point_text) {
            Ok(point) => point,
            Err(error) => {
                record_match_error(&region, record_id, point_text, error);
                continue;
            }
        };
        let memory = area_memory().read().unwrap().clone();
        if memory.updated_at == 0
            || memory.app_token != load_area().app_token
            || memory.table_id != load_area().table_id
        {
            if let Err(error) = refresh_saved_area().await {
                record_match_error(&region, record_id, point_text, error);
                continue;
            }
        }
        let memory = area_memory().read().unwrap().clone();
        let matched = memory
            .records
            .iter()
            .find(|area| point_in_area(point, &area.points));
        let Some(area) = matched else {
            set_match_status(MatchStatus {
                time: chrono::Utc::now().timestamp(),
                record_id,
                point: point_text,
                matched_record_id: String::new(),
                result: "未匹配到区域，未修改第一张表".into(),
                error: String::new(),
            });
            continue;
        };
        let text = area_text(&area.points);
        let current = after
            .get(&region.result_field_id)
            .map(value_text)
            .unwrap_or_default();
        if current == text {
            set_match_status(MatchStatus {
                time: chrono::Utc::now().timestamp(),
                record_id,
                point: point_text,
                matched_record_id: area.record_id.clone(),
                result: "匹配区域未变化，无需重复回写".into(),
                error: String::new(),
            });
            continue;
        }
        match write_matched_area(&region, &record_id, &text).await {
            Ok(()) => set_match_status(MatchStatus {
                time: chrono::Utc::now().timestamp(),
                record_id,
                point: point_text,
                matched_record_id: area.record_id.clone(),
                result: format!("已回写匹配区域：{text}"),
                error: String::new(),
            }),
            Err(error) => record_match_error(&region, record_id, point_text, error),
        }
    }
}

/// 查看当前区域判定目标的推送。原始推送由 ws_relay 统一逐次记录，这里按
/// App ID + 文档 + 数据表过滤，避免混入其他灯控或其他多维表格的事件。
pub async fn logs(Query(query): Query<Value>) -> Json<ApiResponse<Value>> {
    let limit = query
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(100)
        .clamp(1, 200) as usize;
    let config = load_alarm();
    let configured = !config.region_sync.app_token.trim().is_empty()
        || !config.area_sync.app_token.trim().is_empty();
    if !configured {
        return ApiResponse::ok(json!({ "items": [], "configured": false }));
    }
    let matches = |item: &Value, region: &RegionSyncConfig| {
        !region.app_token.trim().is_empty()
            && item.get("app_id").and_then(|v| v.as_str()).unwrap_or("")
                == configured_app_id(region)
            && item
                .get("file_token")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                == region.app_token
            && item.get("table_id").and_then(|v| v.as_str()).unwrap_or("") == region.table_id
    };
    let items: Vec<Value> = crate::modules::light::recent_logs(5000, None, Some("push"))
        .into_iter()
        .filter_map(|mut item| {
            let target = if matches(&item, &config.region_sync) {
                "点坐标表"
            } else if matches(&item, &config.area_sync) {
                "区域坐标表"
            } else {
                return None;
            };
            item["target_type"] = json!(target);
            Some(item)
        })
        .take(limit)
        .collect();
    ApiResponse::ok(json!({
        "items": items,
        "configured": true,
        "app_token": config.region_sync.app_token,
        "table_id": config.region_sync.table_id,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn independent_alarm_target_is_empty_by_default() {
        let config = decode_config(None);
        assert!(config.region_sync.app_token.is_empty());
        assert!(config.region_sync.table_id.is_empty());
        assert!(config.region_sync.source_url.is_empty());
        assert!(config.area_sync.app_token.is_empty());
        assert!(decode_config(Some(json!({"broken": true})))
            .region_sync
            .app_token
            .is_empty());
        let code = include_str!("liman_alarm.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap();
        assert!(code.contains("liman_alarm_config.json"));
        assert!(!code.contains("load_config()"));
    }

    #[test]
    fn legacy_single_table_config_remains_compatible() {
        let legacy = decode_config(Some(json!({
            "app_token": "bascn_123",
            "table_id": "tbl123",
            "source_url": "https://example.feishu.cn/base/bascn_123"
        })));
        assert_eq!(legacy.region_sync.app_token, "bascn_123");
        assert_eq!(legacy.region_sync.table_id, "tbl123");
        assert!(legacy.area_sync.app_token.is_empty());
    }

    #[test]
    fn remote_subscription_is_confirmed_before_target_is_saved() {
        let code = include_str!("liman_alarm.rs")
            .split("pub async fn subscribe(")
            .nth(1)
            .unwrap()
            .split("pub async fn subscribe_area(")
            .next()
            .unwrap();
        let ensure = code.find("ensure_subscription(&region)").unwrap();
        let fields = code.find("populate_point_fields(&mut region)").unwrap();
        let save = code.find("save_region(&region)").unwrap();
        assert!(ensure < fields && fields < save);
    }

    #[test]
    fn area_subscription_loads_memory_before_saving() {
        let code = include_str!("liman_alarm.rs")
            .split("pub async fn subscribe_area(")
            .nth(1)
            .unwrap()
            .split("pub async fn reload_area(")
            .next()
            .unwrap();
        let ensure = code.find("ensure_subscription(&area)").unwrap();
        let refresh = code.find("refresh_area_memory(&area)").unwrap();
        let save = code.find("save_area(&area)").unwrap();
        assert!(ensure < refresh && refresh < save);
    }

    #[test]
    fn geometry_matches_inside_outside_and_boundary() {
        let records = vec![json!({
            "record_id": "rec_area_1",
            "fields": {
                "经度1": "0", "维度1": "0",
                "经度2": "10", "维度2": "0",
                "经度3": "10", "维度3": "10",
                "经度4": "0", "维度4": "10"
            }
        })];
        let (areas, invalid) = parse_area_records(&records);
        assert_eq!(invalid, 0);
        assert_eq!(areas.len(), 1);
        assert!(point_in_area((5.0, 5.0), &areas[0].points));
        assert!(point_in_area((0.0, 5.0), &areas[0].points));
        assert!(!point_in_area((15.0, 5.0), &areas[0].points));
        assert_eq!(area_text(&areas[0].points), "(0,0),(10,0),(10,10),(0,10)");
    }

    #[test]
    fn geometry_accepts_latitude_alias_and_rejects_incomplete_areas() {
        let records = vec![
            json!({"record_id":"rec1","fields":{
                "经度1":113.0,"纬度1":23.0,
                "经度2":114.0,"纬度2":23.0,
                "经度3":114.0,"纬度3":24.0
            }}),
            json!({"record_id":"rec2","fields":{"经度1":"113","维度1":"23"}}),
        ];
        let (areas, invalid) = parse_area_records(&records);
        assert_eq!(areas.len(), 1);
        assert_eq!(invalid, 1);
        assert_eq!(
            area_text(&areas[0].points),
            "(113.0,23.0),(114.0,23.0),(114.0,24.0)"
        );
    }

    #[test]
    fn point_text_and_event_record_id_are_validated() {
        assert_eq!(parse_xy("113.1,23.2").unwrap(), (113.1, 23.2));
        assert_eq!(parse_xy("(113.1，23.2)").unwrap(), (113.1, 23.2));
        assert_eq!(
            value_text(&json!("[{\"text\":\"113.1,23.2\",\"type\":\"text\"}]")),
            "113.1,23.2"
        );
        assert!(parse_xy("113.1").is_err());
        assert!(parse_xy("x,y").is_err());
        assert_eq!(
            event_record_id(&json!({"record_id":"rec_point_1"})),
            "rec_point_1"
        );
        assert!(event_record_id(&json!({"action":"record_edit"})).is_empty());
    }
}
