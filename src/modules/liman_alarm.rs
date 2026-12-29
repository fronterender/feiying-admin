//! 理文告警灯：区域判定的多维表格记录变更订阅与推送记录查看。
//! 复用灯控已有的飞书事件长连接、订阅能力和原始推送日志，不直接下发设备指令。

use async_trait::async_trait;
use axum::{extract::Query, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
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
struct WritebackFields {
    #[serde(default)]
    region_name_field_id: String,
    #[serde(default)]
    region_name_field_name: String,
    #[serde(default)]
    responsible_field_id: String,
    #[serde(default)]
    responsible_field_name: String,
    #[serde(default)]
    supervisor_field_id: String,
    #[serde(default)]
    supervisor_field_name: String,
    #[serde(default)]
    temperature_field_id: String,
    #[serde(default)]
    temperature_field_name: String,
    #[serde(default)]
    alarm_level_field_id: String,
    #[serde(default)]
    alarm_level_field_name: String,
}

impl WritebackFields {
    fn complete(&self) -> bool {
        !self.region_name_field_id.is_empty()
            && !self.region_name_field_name.trim().is_empty()
            && !self.responsible_field_id.is_empty()
            && !self.responsible_field_name.trim().is_empty()
            && !self.supervisor_field_id.is_empty()
            && !self.supervisor_field_name.trim().is_empty()
            && !self.temperature_field_id.is_empty()
            && !self.temperature_field_name.trim().is_empty()
            && !self.alarm_level_field_id.is_empty()
            && !self.alarm_level_field_name.trim().is_empty()
    }
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct AlarmConfig {
    #[serde(default)]
    region_sync: RegionSyncConfig,
    #[serde(default)]
    area_sync: RegionSyncConfig,
    #[serde(default)]
    writeback: WritebackFields,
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
            writeback: WritebackFields::default(),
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

fn save_region(region: &RegionSyncConfig, writeback: &WritebackFields) -> Result<(), String> {
    let _guard = config_lock().lock().map_err(|_| "配置锁不可用")?;
    let mut config = load_alarm();
    config.region_sync = region.clone();
    config.writeback = writeback.clone();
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

const ALARM_COLUMN_SPECS: [(&str, i64, &str, &str); 3] = [
    ("设备名", 1, "Text", "文本"),
    ("指令", 1, "Text", "文本"),
    ("持续时间", 2, "Number", "数字"),
];

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
struct AlarmValues {
    device_name: String,
    command: String,
    duration: Option<f64>,
}

#[derive(Clone, Debug)]
struct AreaRecord {
    record_id: String,
    points: Vec<GeoPoint>,
    region_name: String,
    responsible_ids: Vec<String>,
    responsible_names: String,
    supervisor_ids: Vec<String>,
    supervisor_names: String,
    l1_temperature: Option<f64>,
    l2_temperature: Option<f64>,
    l3_temperature: Option<f64>,
    alarm: AlarmValues,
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
struct StartupStatus {
    point_state: String,
    point_message: String,
    area_state: String,
    area_message: String,
    checked_at: i64,
}

fn startup_status() -> &'static RwLock<StartupStatus> {
    static STATUS: OnceLock<RwLock<StartupStatus>> = OnceLock::new();
    STATUS.get_or_init(|| RwLock::new(StartupStatus::default()))
}

fn startup_status_json() -> Value {
    let status = startup_status().read().unwrap().clone();
    json!({
        "point_state": status.point_state,
        "point_message": status.point_message,
        "area_state": status.area_state,
        "area_message": status.area_message,
        "checked_at": status.checked_at,
    })
}

fn set_startup_point(state: &str, message: String) {
    let mut status = startup_status().write().unwrap();
    status.point_state = state.into();
    status.point_message = message;
    status.checked_at = chrono::Utc::now().timestamp();
}

fn set_startup_area(state: &str, message: String) {
    let mut status = startup_status().write().unwrap();
    status.area_state = state.into();
    status.area_message = message;
    status.checked_at = chrono::Utc::now().timestamp();
}

const MATCH_HISTORY_LIMIT: usize = 1000;
const UNMATCHED_TEXT: &str = "未匹配到";

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
struct MatchStatus {
    time: i64,
    record_id: String,
    point: String,
    matched_record_id: String,
    matched_region_name: String,
    matched_responsible: String,
    matched_supervisor: String,
    matched_area: String,
    temperature_level: String,
    alarm: AlarmValues,
    result: String,
    error: String,
}

#[derive(Clone, Default)]
struct MatchStorageStatus {
    restored: usize,
    load_error: String,
    save_error: String,
    last_saved_at: i64,
}

fn match_storage() -> &'static RwLock<MatchStorageStatus> {
    static STORAGE: OnceLock<RwLock<MatchStorageStatus>> = OnceLock::new();
    STORAGE.get_or_init(|| RwLock::new(MatchStorageStatus::default()))
}

#[cfg(not(test))]
fn match_history_path() -> std::path::PathBuf {
    crate::modules::light::data_dir().join("liman_alarm_matches.json")
}

#[cfg(test)]
fn match_history_path() -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "platform_liman_alarm_matches_{}.json",
        std::process::id()
    ))
}

fn read_match_history() -> Result<VecDeque<MatchStatus>, String> {
    let path = match_history_path();
    if !path.exists() {
        return Ok(VecDeque::new());
    }
    let value =
        crate::secure_store::read_json(&path).ok_or("本地匹配记录无法读取或解密，未覆盖原文件")?;
    let mut history = serde_json::from_value::<VecDeque<MatchStatus>>(value)
        .map_err(|_| "本地匹配记录格式错误，未覆盖原文件".to_string())?;
    while history.len() > MATCH_HISTORY_LIMIT {
        history.pop_back();
    }
    Ok(history)
}

fn write_match_history(history: &VecDeque<MatchStatus>) -> Result<(), String> {
    let value = serde_json::to_value(history).map_err(|_| "匹配记录序列化失败".to_string())?;
    if crate::secure_store::write_json(&match_history_path(), &value) {
        Ok(())
    } else {
        Err("本地匹配记录写入失败".into())
    }
}

fn match_status() -> &'static RwLock<MatchStatus> {
    static STATUS: OnceLock<RwLock<MatchStatus>> = OnceLock::new();
    STATUS.get_or_init(|| RwLock::new(MatchStatus::default()))
}

fn match_history() -> &'static RwLock<VecDeque<MatchStatus>> {
    static HISTORY: OnceLock<RwLock<VecDeque<MatchStatus>>> = OnceLock::new();
    HISTORY.get_or_init(|| {
        let history = match read_match_history() {
            Ok(history) => {
                match_storage().write().unwrap().restored = history.len();
                history
            }
            Err(error) => {
                match_storage().write().unwrap().load_error = error;
                VecDeque::new()
            }
        };
        RwLock::new(history)
    })
}

fn append_match_status(history: &mut VecDeque<MatchStatus>, status: MatchStatus) {
    history.push_front(status);
    while history.len() > MATCH_HISTORY_LIMIT {
        history.pop_back();
    }
}

fn restore_match_history() {
    let latest = match_history().read().unwrap().front().cloned();
    if let Some(latest) = latest {
        let mut current = match_status().write().unwrap();
        if current.time == 0 {
            *current = latest;
        }
    }
}

fn set_match_status(status: MatchStatus) {
    let mut history = match_history().write().unwrap();
    append_match_status(&mut history, status.clone());
    *match_status().write().unwrap() = status;
    let load_error = match_storage().read().unwrap().load_error.clone();
    let saved = if load_error.is_empty() {
        write_match_history(&history)
    } else {
        Err(load_error)
    };
    drop(history);
    let mut storage = match_storage().write().unwrap();
    match saved {
        Ok(()) => {
            storage.save_error.clear();
            storage.last_saved_at = chrono::Utc::now().timestamp();
        }
        Err(error) => storage.save_error = error,
    }
}

fn match_status_value(status: &MatchStatus) -> Value {
    json!({
        "time": status.time,
        "record_id": status.record_id,
        "point": status.point,
        "matched_record_id": status.matched_record_id,
        "matched_region_name": status.matched_region_name,
        "matched_responsible": status.matched_responsible,
        "matched_supervisor": status.matched_supervisor,
        "matched_area": status.matched_area,
        "temperature_level": status.temperature_level,
        "device_name": status.alarm.device_name,
        "command": status.alarm.command,
        "duration": status.alarm.duration,
        "result": status.result,
        "error": status.error,
    })
}

fn match_status_json() -> Value {
    match_status_value(&match_status().read().unwrap().clone())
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

fn normalized_field_name(name: &str) -> String {
    name.chars()
        .filter(|character| !character.is_whitespace())
        .collect::<String>()
        .replace("(人员)", "")
        .replace("（人员）", "")
}

fn find_field<'a>(fields: &'a [Value], names: &[&str]) -> Option<&'a Value> {
    fields.iter().find(|field| {
        let name = normalized_field_name(field["field_name"].as_str().unwrap_or(""));
        names
            .iter()
            .any(|candidate| normalized_field_name(candidate) == name)
    })
}

fn record_field<'a>(
    fields: &'a serde_json::Map<String, Value>,
    names: &[&str],
) -> Option<&'a Value> {
    fields.iter().find_map(|(name, value)| {
        let name = normalized_field_name(name);
        names
            .iter()
            .any(|candidate| normalized_field_name(candidate) == name)
            .then_some(value)
    })
}

fn alarm_column_ids(fields: &[Value]) -> Result<[Option<String>; 3], String> {
    let mut ids = [None, None, None];
    for (index, (name, kind, ui_type, label)) in ALARM_COLUMN_SPECS.iter().enumerate() {
        let mut matching = fields
            .iter()
            .filter(|field| field["field_name"].as_str() == Some(*name));
        let Some(field) = matching.next() else {
            continue;
        };
        if matching.next().is_some() {
            return Err(format!("点坐标表存在多个“{name}”字段，无法确定回写目标"));
        }
        if field["type"].as_i64() != Some(*kind)
            || field["ui_type"]
                .as_str()
                .is_some_and(|ui| !ui.is_empty() && ui != *ui_type)
        {
            return Err(format!(
                "点坐标表的“{name}”必须是{label}字段；现有字段未修改"
            ));
        }
        let id = field["field_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| format!("点坐标表的“{name}”缺少字段 ID"))?;
        ids[index] = Some(id.to_string());
    }
    Ok(ids)
}

async fn ensure_alarm_columns(region: &RegionSyncConfig) -> Result<[String; 3], String> {
    // 并发点位事件先核对实际表结构，避免在同一进程里重复建列。
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let _guard = LOCK.get_or_init(Default::default).lock().await;
    let existing = list_fields(region).await?;
    let mut ids = alarm_column_ids(&existing)?;
    if ids.iter().any(Option::is_none) {
        let token = access_token(region).await?;
        let client = client()?;
        let url = format!(
            "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/fields",
            region.app_token.trim(),
            region.table_id.trim()
        );
        let mut fields = existing;
        for (index, (name, kind, _, label)) in ALARM_COLUMN_SPECS.iter().enumerate() {
            if ids[index].is_some() {
                continue;
            }
            let data = call(client.post(&url).bearer_auth(&token).json(&json!({
                "field_name": name, "type": kind
            })))
            .await
            .map_err(|error| format!("点坐标表无法创建{label}字段“{name}”：{error}"))?;
            fields.push(data["field"].clone());
        }
        ids = alarm_column_ids(&fields)?;
    }
    match ids {
        [Some(device), Some(command), Some(duration)] => Ok([device, command, duration]),
        _ => Err("点坐标表的设备名、指令或持续时间字段未确认，未回写".into()),
    }
}

async fn populate_point_fields(region: &mut RegionSyncConfig) -> Result<WritebackFields, String> {
    let fields = list_fields(region).await?;
    let point =
        find_field(&fields, &["点坐标", "点"]).ok_or("第一张表缺少“点坐标”字段（格式 x,y）")?;
    let result = find_field(&fields, &["匹配区域"]).ok_or("第一张表缺少“匹配区域”字段")?;
    let region_name = find_field(&fields, &["区域名称"]).ok_or("第一张表缺少“区域名称”字段")?;
    let responsible = find_field(&fields, &["区域责任人"]).ok_or("第一张表缺少“区域责任人”字段")?;
    let supervisor =
        find_field(&fields, &["区域上级人员"]).ok_or("第一张表缺少“区域上级人员”字段")?;
    let temperature =
        find_field(&fields, &["AI识别最高温度"]).ok_or("第一张表缺少“AI识别最高温度”字段")?;
    let alarm_level = find_field(&fields, &["告警等级"]).ok_or("第一张表缺少“告警等级”字段")?;
    for (field, name) in [(responsible, "区域责任人"), (supervisor, "区域上级人员")] {
        if field["type"].as_i64() != Some(11) {
            return Err(format!("第一张表的“{name}”必须是人员字段"));
        }
    }
    region.point_field_id = point["field_id"].as_str().unwrap_or("").to_string();
    region.point_field_name = point["field_name"].as_str().unwrap_or("").to_string();
    region.result_field_id = result["field_id"].as_str().unwrap_or("").to_string();
    region.result_field_name = result["field_name"].as_str().unwrap_or("").to_string();
    let writeback = WritebackFields {
        region_name_field_id: region_name["field_id"].as_str().unwrap_or("").to_string(),
        region_name_field_name: region_name["field_name"]
            .as_str()
            .unwrap_or("区域名称")
            .to_string(),
        responsible_field_id: responsible["field_id"].as_str().unwrap_or("").to_string(),
        responsible_field_name: responsible["field_name"]
            .as_str()
            .unwrap_or("区域责任人")
            .to_string(),
        supervisor_field_id: supervisor["field_id"].as_str().unwrap_or("").to_string(),
        supervisor_field_name: supervisor["field_name"]
            .as_str()
            .unwrap_or("区域上级人员")
            .to_string(),
        temperature_field_id: temperature["field_id"].as_str().unwrap_or("").to_string(),
        temperature_field_name: temperature["field_name"]
            .as_str()
            .unwrap_or("AI识别最高温度")
            .to_string(),
        alarm_level_field_id: alarm_level["field_id"].as_str().unwrap_or("").to_string(),
        alarm_level_field_name: alarm_level["field_name"]
            .as_str()
            .unwrap_or("告警等级")
            .to_string(),
    };
    if region.point_field_id.is_empty()
        || region.result_field_id.is_empty()
        || !writeback.complete()
    {
        return Err("点坐标或回写目标字段缺少 field_id".into());
    }
    Ok(writeback)
}

async fn validate_area_fields(region: &RegionSyncConfig) -> Result<(), String> {
    let fields = list_fields(region).await?;
    find_field(&fields, &["区域名称"]).ok_or("第二张表缺少“区域名称”字段")?;
    let responsible = find_field(&fields, &["责任人"]).ok_or("第二张表缺少“责任人”人员字段")?;
    let supervisor = find_field(&fields, &["上级"]).ok_or("第二张表缺少“上级”人员字段")?;
    for name in ["L1特级", "L2高级", "L3中级"] {
        find_field(&fields, &[name]).ok_or_else(|| format!("第二张表缺少“{name}”字段"))?;
    }
    for (field, name) in [(responsible, "责任人"), (supervisor, "上级")] {
        if field["type"].as_i64() != Some(11) {
            return Err(format!("第二张表的“{name}”必须是人员字段"));
        }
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

fn temperature_number(value: &Value) -> Option<f64> {
    value_text(value)
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite())
}

impl AlarmValues {
    fn from_area_fields(fields: &serde_json::Map<String, Value>) -> Self {
        let text = |name| {
            record_field(fields, &[name])
                .map(value_text)
                .unwrap_or_default()
        };
        Self {
            device_name: text(ALARM_COLUMN_SPECS[0].0),
            command: text(ALARM_COLUMN_SPECS[1].0),
            duration: record_field(fields, &[ALARM_COLUMN_SPECS[2].0]).and_then(temperature_number),
        }
    }

    fn column_values(&self) -> [Value; 3] {
        let text = |s: &str| if s.is_empty() { Value::Null } else { json!(s) };
        [
            text(&self.device_name),
            text(&self.command),
            json!(self.duration),
        ]
    }

    fn matches_event_values(&self, after: &HashMap<String, Value>, ids: &[String; 3]) -> bool {
        // 推送是增量；缺字段不能视为已写入相同的值。
        match (after.get(&ids[0]), after.get(&ids[1]), after.get(&ids[2])) {
            (Some(device), Some(command), Some(duration)) => {
                value_text(device) == self.device_name
                    && value_text(command) == self.command
                    && if self.duration.is_none() {
                        value_text(duration).is_empty()
                    } else {
                        temperature_number(duration) == self.duration
                    }
            }
            _ => false,
        }
    }
}

fn temperature_level(point_temperature: Option<&Value>, area: &AreaRecord) -> String {
    let Some(temperature) = point_temperature.and_then(temperature_number) else {
        return "暂无".into();
    };
    for (threshold, level) in [
        (area.l1_temperature, "L1特级"),
        (area.l2_temperature, "L2高级"),
        (area.l3_temperature, "L3中级"),
    ] {
        if threshold.is_some_and(|threshold| temperature >= threshold) {
            return level.into();
        }
    }
    "暂无".into()
}

fn personnel_ids(value: &Value) -> Vec<String> {
    fn collect(value: &Value, output: &mut Vec<String>) {
        match value {
            Value::String(text) => {
                let text = text.trim();
                if (text.starts_with('[') && text.ends_with(']'))
                    || (text.starts_with('{') && text.ends_with('}'))
                {
                    if let Ok(decoded) = serde_json::from_str::<Value>(text) {
                        collect(&decoded, output);
                        return;
                    }
                }
                if !text.is_empty() {
                    output.push(text.to_string());
                }
            }
            Value::Array(items) => {
                for item in items {
                    collect(item, output);
                }
            }
            Value::Object(object) => {
                for key in ["id", "open_id", "user_id", "union_id"] {
                    if let Some(id) = object.get(key).and_then(Value::as_str) {
                        if !id.trim().is_empty() {
                            output.push(id.trim().to_string());
                            return;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let mut output = Vec::new();
    collect(value, &mut output);
    let mut seen = HashSet::new();
    output.retain(|id| seen.insert(id.clone()));
    output
}

fn personnel_names(value: &Value) -> String {
    fn collect(value: &Value, output: &mut Vec<String>) {
        match value {
            Value::String(text) => {
                let text = text.trim();
                if (text.starts_with('[') && text.ends_with(']'))
                    || (text.starts_with('{') && text.ends_with('}'))
                {
                    if let Ok(decoded) = serde_json::from_str::<Value>(text) {
                        collect(&decoded, output);
                        return;
                    }
                }
                if !text.is_empty() {
                    output.push(text.to_string());
                }
            }
            Value::Array(items) => {
                for item in items {
                    collect(item, output);
                }
            }
            Value::Object(object) => {
                for key in ["name", "en_name", "id", "open_id", "user_id", "union_id"] {
                    if let Some(name) = object.get(key).and_then(Value::as_str) {
                        if !name.trim().is_empty() {
                            output.push(name.trim().to_string());
                            return;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let mut output = Vec::new();
    collect(value, &mut output);
    let mut seen = HashSet::new();
    output.retain(|name| seen.insert(name.clone()));
    output.join("、")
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
            region_name: record_field(fields, &["区域名称"])
                .map(value_text)
                .unwrap_or_default(),
            responsible_ids: record_field(fields, &["责任人"])
                .map(personnel_ids)
                .unwrap_or_default(),
            responsible_names: record_field(fields, &["责任人"])
                .map(personnel_names)
                .unwrap_or_default(),
            supervisor_ids: record_field(fields, &["上级"])
                .map(personnel_ids)
                .unwrap_or_default(),
            supervisor_names: record_field(fields, &["上级"])
                .map(personnel_names)
                .unwrap_or_default(),
            l1_temperature: record_field(fields, &["L1特级"]).and_then(temperature_number),
            l2_temperature: record_field(fields, &["L2高级"]).and_then(temperature_number),
            l3_temperature: record_field(fields, &["L3中级"]).and_then(temperature_number),
            alarm: AlarmValues::from_area_fields(fields),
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

fn area_match_thread_count() -> usize {
    std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .saturating_add(1)
}

/// 按区域索引分片并行计算；汇合后选择最小索引，保持区域表首个命中的优先级。
fn match_area_parallel(
    records: &[AreaRecord],
    point: (f64, f64),
) -> Result<Option<AreaRecord>, String> {
    if records.is_empty() {
        return Ok(None);
    }
    let workers = area_match_thread_count();
    let first_index = std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(workers);
        for worker in 0..workers {
            handles.push(scope.spawn(move || {
                (worker..records.len())
                    .step_by(workers)
                    .find(|&index| point_in_area(point, &records[index].points))
            }));
        }
        let mut first = None;
        for handle in handles {
            let found = handle
                .join()
                .map_err(|_| "区域匹配线程异常终止".to_string())?;
            if let Some(index) = found {
                if first.is_none_or(|current| index < current) {
                    first = Some(index);
                }
            }
        }
        Ok::<Option<usize>, String>(first)
    })?;
    Ok(first_index.map(|index| records[index].clone()))
}

fn area_text(points: &[GeoPoint]) -> String {
    let coordinates = points
        .iter()
        .map(|point| format!("({},{})", point.lon_text, point.lat_text))
        .collect::<Vec<_>>()
        .join(",");
    format!("[{coordinates}]")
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

async fn recover_point_on_startup() -> Result<String, String> {
    let mut region = load_region();
    // 先读取字段，确认凭证仍有数据表权限并恢复五个回写相关字段的映射。
    let writeback = populate_point_fields(&mut region)
        .await
        .map_err(|error| format!("点坐标表权限或字段检查失败：{error}"))?;
    // ensure_subscription 先查询；仅订阅已失效或不存在时自动补订阅。
    let subscription = ensure_subscription(&region)
        .await
        .map_err(|error| format!("点坐标表订阅检查失败：{error}"))?;
    let message = if subscription["changed"].as_bool().unwrap_or(false) {
        "启动检查完成，已自动补订阅，点坐标匹配任务已运行".to_string()
    } else {
        "权限和订阅正常，点坐标匹配任务已自动运行".to_string()
    };
    region.last_sync = chrono::Utc::now().timestamp();
    region.last_result = message.clone();
    save_region(&region, &writeback)?;
    Ok(message)
}

async fn recover_area_on_startup() -> Result<String, String> {
    let area = load_area();
    validate_area_fields(&area)
        .await
        .map_err(|error| format!("区域坐标表权限或字段检查失败：{error}"))?;
    let subscription = ensure_subscription(&area)
        .await
        .map_err(|error| format!("区域坐标表订阅检查失败：{error}"))?;
    let memory = refresh_area_memory(&area).await?;
    let count = memory["record_count"].as_u64().unwrap_or(0);
    Ok(if subscription["changed"].as_bool().unwrap_or(false) {
        format!("启动检查完成，已自动补订阅并加载 {count} 条有效区域，任务已运行")
    } else {
        format!("权限和订阅正常，已自动加载 {count} 条有效区域，任务已运行")
    })
}

/// 启动时自动恢复双表任务，无需重新打开页面或手工点击订阅。
pub fn spawn_startup_recovery() {
    // 无论双表是否已配置，都先恢复本地匹配历史供页面查询。
    restore_match_history();
    let config = load_alarm();
    let point_configured = !config.region_sync.app_token.trim().is_empty()
        && !config.region_sync.table_id.trim().is_empty();
    let area_configured = !config.area_sync.app_token.trim().is_empty()
        && !config.area_sync.table_id.trim().is_empty();
    if !point_configured && !area_configured {
        return;
    }
    tokio::spawn(async move {
        if point_configured {
            set_startup_point("checking", "正在检查点坐标表权限和订阅状态…".into());
            match recover_point_on_startup().await {
                Ok(message) => set_startup_point("ready", message),
                Err(error) => {
                    eprintln!("理文告警灯点坐标表启动恢复失败：{error}");
                    set_startup_point("error", error);
                }
            }
        } else {
            set_startup_point("not_configured", "尚未设置点坐标表".into());
        }

        if area_configured {
            set_startup_area("checking", "正在检查区域坐标表权限、订阅及记录…".into());
            match recover_area_on_startup().await {
                Ok(message) => set_startup_area("ready", message),
                Err(error) => {
                    eprintln!("理文告警灯区域坐标表启动恢复失败：{error}");
                    set_startup_area("error", error);
                }
            }
        } else {
            set_startup_area("not_configured", "尚未设置区域坐标表".into());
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
        "startup": startup_status_json(),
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
    let writeback = match populate_point_fields(&mut region).await {
        Ok(fields) => fields,
        Err(error) => return ApiResponse::fail(format!("第一张表字段检查失败：{error}")),
    };

    // 只有远端确认订阅后才保存展示目标；查询或订阅失败不会留下新配置。
    region.last_sync = chrono::Utc::now().timestamp();
    region.last_result = if subscription["changed"].as_bool().unwrap_or(false) {
        "订阅成功，等待记录变更推送".into()
    } else {
        "当前多维表格已订阅，等待记录变更推送".into()
    };
    if let Err(error) = save_region(&region, &writeback) {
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
    if let Err(error) = validate_area_fields(&area).await {
        return ApiResponse::fail(format!("区域坐标表字段检查失败：{error}"));
    }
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

fn point_value_if_changed<'a>(
    before: &HashMap<String, Value>,
    after: &'a HashMap<String, Value>,
    point_field_id: &str,
) -> Option<&'a Value> {
    let value = after.get(point_field_id)?;
    // 新增记录时 before 不含该字段；已有记录则只有新旧值不同才触发。
    if before.get(point_field_id) == Some(value) {
        None
    } else {
        Some(value)
    }
}

fn record_match_error(region: &RegionSyncConfig, record_id: String, point: String, error: String) {
    set_match_status(MatchStatus {
        time: chrono::Utc::now().timestamp(),
        record_id,
        point,
        matched_record_id: String::new(),
        matched_region_name: String::new(),
        matched_responsible: String::new(),
        matched_supervisor: String::new(),
        matched_area: String::new(),
        temperature_level: String::new(),
        alarm: AlarmValues::default(),
        result: String::new(),
        error: if error.contains("记录 ID") {
            error
        } else {
            format!("{}（表 {}）", error, region.table_id)
        },
    });
}

fn personnel_field_value(ids: &[String]) -> Value {
    Value::Array(ids.iter().map(|id| json!({ "id": id })).collect())
}

fn point_result_field_name(region: &RegionSyncConfig) -> &str {
    if region.result_field_name.trim().is_empty() {
        "匹配区域"
    } else {
        region.result_field_name.trim()
    }
}

fn matched_write_fields(
    region: &RegionSyncConfig,
    writeback: &WritebackFields,
    area: &AreaRecord,
    text: &str,
    alarm_level: &str,
) -> Value {
    let mut fields = serde_json::Map::new();
    fields.insert(
        point_result_field_name(region).to_string(),
        Value::String(text.to_string()),
    );
    fields.insert(
        writeback.region_name_field_name.clone(),
        Value::String(area.region_name.clone()),
    );
    fields.insert(
        writeback.responsible_field_name.clone(),
        personnel_field_value(&area.responsible_ids),
    );
    fields.insert(
        writeback.supervisor_field_name.clone(),
        personnel_field_value(&area.supervisor_ids),
    );
    fields.insert(
        writeback.alarm_level_field_name.clone(),
        Value::String(alarm_level.to_string()),
    );
    for ((name, _, _, _), value) in ALARM_COLUMN_SPECS
        .into_iter()
        .zip(area.alarm.column_values())
    {
        fields.insert(name.into(), value);
    }
    Value::Object(fields)
}

fn unmatched_write_fields(region: &RegionSyncConfig) -> Value {
    let mut fields = serde_json::Map::new();
    fields.insert(
        point_result_field_name(region).to_string(),
        Value::String(UNMATCHED_TEXT.to_string()),
    );
    Value::Object(fields)
}

async fn write_point_fields(
    region: &RegionSyncConfig,
    record_id: &str,
    fields: Value,
) -> Result<(), String> {
    let token = access_token(region).await?;
    let url = format!(
        "{BASE}/open-apis/bitable/v1/apps/{}/tables/{}/records/{record_id}",
        region.app_token.trim(),
        region.table_id.trim()
    );
    call(
        client()?
            .put(url)
            .bearer_auth(token)
            .json(&json!({ "fields": fields })),
    )
    .await?;
    Ok(())
}

async fn write_matched_record(
    region: &RegionSyncConfig,
    writeback: &WritebackFields,
    record_id: &str,
    area: &AreaRecord,
    text: &str,
    alarm_level: &str,
) -> Result<(), String> {
    write_point_fields(
        region,
        record_id,
        matched_write_fields(region, writeback, area, text, alarm_level),
    )
    .await
}

async fn process_point_event(mut region: RegionSyncConfig, payload: Value) {
    let mut writeback = load_alarm().writeback;
    if region.point_field_id.trim().is_empty()
        || region.result_field_id.trim().is_empty()
        || !writeback.complete()
    {
        match populate_point_fields(&mut region).await {
            Ok(fields) => writeback = fields,
            Err(error) => {
                record_match_error(&region, String::new(), String::new(), error);
                return;
            }
        }
    }
    let Some(actions) = payload
        .pointer("/event/action_list")
        .and_then(Value::as_array)
    else {
        return;
    };
    let mut alarm_columns = None;
    for action in actions {
        let after = field_values_by_id(&action["after_value"]);
        let before = field_values_by_id(&action["before_value"]);
        // 新增记录或已有记录的点坐标发生变化时触发；其他字段变化及回写事件直接跳过。
        let Some(after_point) = point_value_if_changed(&before, &after, &region.point_field_id)
        else {
            continue;
        };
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
        let records = area_memory().read().unwrap().records.clone();
        let matched =
            match tokio::task::spawn_blocking(move || match_area_parallel(&records, point)).await {
                Ok(Ok(matched)) => matched,
                Ok(Err(error)) => {
                    record_match_error(&region, record_id, point_text, error);
                    continue;
                }
                Err(error) => {
                    record_match_error(
                        &region,
                        record_id,
                        point_text,
                        format!("区域匹配任务执行失败：{error}"),
                    );
                    continue;
                }
            };
        let Some(area) = matched else {
            let current = after
                .get(&region.result_field_id)
                .map(value_text)
                .unwrap_or_default();
            if current == UNMATCHED_TEXT {
                set_match_status(MatchStatus {
                    time: chrono::Utc::now().timestamp(),
                    record_id,
                    point: point_text,
                    matched_record_id: String::new(),
                    matched_region_name: String::new(),
                    matched_responsible: String::new(),
                    matched_supervisor: String::new(),
                    matched_area: UNMATCHED_TEXT.into(),
                    temperature_level: String::new(),
                    alarm: AlarmValues::default(),
                    result: "未匹配到区域，匹配区域已为“未匹配到”，无需重复回写".into(),
                    error: String::new(),
                });
                continue;
            }
            let result =
                write_point_fields(&region, &record_id, unmatched_write_fields(&region)).await;
            match result {
                Ok(()) => set_match_status(MatchStatus {
                    time: chrono::Utc::now().timestamp(),
                    record_id,
                    point: point_text,
                    matched_record_id: String::new(),
                    matched_region_name: String::new(),
                    matched_responsible: String::new(),
                    matched_supervisor: String::new(),
                    matched_area: UNMATCHED_TEXT.into(),
                    temperature_level: String::new(),
                    alarm: AlarmValues::default(),
                    result: "未匹配到区域，已将第一张表的匹配区域写为“未匹配到”".into(),
                    error: String::new(),
                }),
                Err(error) => set_match_status(MatchStatus {
                    time: chrono::Utc::now().timestamp(),
                    record_id,
                    point: point_text,
                    matched_record_id: String::new(),
                    matched_region_name: String::new(),
                    matched_responsible: String::new(),
                    matched_supervisor: String::new(),
                    matched_area: UNMATCHED_TEXT.into(),
                    temperature_level: String::new(),
                    alarm: AlarmValues::default(),
                    result: "未匹配到区域，但匹配区域回写失败".into(),
                    error,
                }),
            }
            continue;
        };
        let text = area_text(&area.points);
        let matched_temperature_level =
            temperature_level(after.get(&writeback.temperature_field_id), &area);
        let current = after
            .get(&region.result_field_id)
            .map(value_text)
            .unwrap_or_default();
        let current_region_name = after
            .get(&writeback.region_name_field_id)
            .map(value_text)
            .unwrap_or_default();
        let current_responsible = after
            .get(&writeback.responsible_field_id)
            .map(personnel_ids)
            .unwrap_or_default();
        let current_supervisor = after
            .get(&writeback.supervisor_field_id)
            .map(personnel_ids)
            .unwrap_or_default();
        let current_alarm_level = after
            .get(&writeback.alarm_level_field_id)
            .map(value_text)
            .unwrap_or_default();
        let mut status = MatchStatus {
            time: chrono::Utc::now().timestamp(),
            record_id,
            point: point_text,
            matched_record_id: area.record_id.clone(),
            matched_region_name: area.region_name.clone(),
            matched_responsible: area.responsible_names.clone(),
            matched_supervisor: area.supervisor_names.clone(),
            matched_area: text.clone(),
            temperature_level: matched_temperature_level.clone(),
            alarm: area.alarm.clone(),
            ..Default::default()
        };
        if alarm_columns.is_none() {
            alarm_columns = Some(ensure_alarm_columns(&region).await);
        }
        match alarm_columns
            .as_ref()
            .expect("alarm columns checked for matched points")
        {
            Err(error) => {
                status.error = format!("已匹配区域，但无法同步点坐标表：{error}");
            }
            Ok(ids)
                if current == text
                    && current_region_name == area.region_name
                    && current_responsible == area.responsible_ids
                    && current_supervisor == area.supervisor_ids
                    && current_alarm_level == matched_temperature_level
                    && area.alarm.matches_event_values(&after, ids) =>
            {
                status.result = "匹配结果、设备名、指令和持续时间均未变化，无需重复回写".into();
            }
            Ok(_) => match write_matched_record(
                &region,
                &writeback,
                &status.record_id,
                &area,
                &text,
                &matched_temperature_level,
            )
            .await
            {
                Ok(()) => status.result = format!(
                    "已回写匹配结果、设备名、指令和持续时间（{matched_temperature_level}）：{text}"
                ),
                Err(error) => status.error = format!("已匹配区域，但点坐标表回写失败：{error}"),
            },
        }
        set_match_status(status);
    }
}

/// 最近匹配结果，最新的在前。本地最多保留 1000 条，页面默认读取最近 100 条。
pub async fn match_logs(Query(query): Query<Value>) -> Json<ApiResponse<Value>> {
    let limit = query
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(100)
        .clamp(1, 200) as usize;
    let (items, total) = {
        let history = match_history().read().unwrap();
        (
            history
                .iter()
                .take(limit)
                .map(match_status_value)
                .collect::<Vec<_>>(),
            history.len(),
        )
    };
    let storage = match_storage().read().unwrap().clone();
    let storage_error = if storage.load_error.is_empty() {
        storage.save_error.clone()
    } else {
        storage.load_error.clone()
    };
    ApiResponse::ok(json!({
        "items": items,
        "total": total,
        "retention": MATCH_HISTORY_LIMIT,
        "persisted": storage_error.is_empty(),
        "storage_error": storage_error,
        "restored": storage.restored,
        "last_saved_at": storage.last_saved_at,
    }))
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
        let save = code.find("save_region(&region, &writeback)").unwrap();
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
    fn startup_recovers_permissions_subscriptions_and_tasks() {
        let code = include_str!("liman_alarm.rs");
        let point = code
            .split("async fn recover_point_on_startup()")
            .nth(1)
            .unwrap()
            .split("async fn recover_area_on_startup()")
            .next()
            .unwrap();
        let permission = point.find("populate_point_fields(&mut region)").unwrap();
        let subscription = point.find("ensure_subscription(&region)").unwrap();
        assert!(permission < subscription);
        assert!(point.contains("save_region(&region, &writeback)"));

        let area = code
            .split("async fn recover_area_on_startup()")
            .nth(1)
            .unwrap()
            .split("pub fn spawn_startup_recovery()")
            .next()
            .unwrap();
        let permission = area.find("validate_area_fields(&area)").unwrap();
        let subscription = area.find("ensure_subscription(&area)").unwrap();
        let refresh = area.find("refresh_area_memory(&area)").unwrap();
        assert!(permission < subscription && subscription < refresh);

        let startup = code
            .split("pub fn spawn_startup_recovery()")
            .nth(1)
            .unwrap();
        assert!(startup.contains("restore_match_history()"));
        assert!(startup.contains("tokio::spawn"));
        assert!(startup.contains("recover_point_on_startup().await"));
        assert!(startup.contains("recover_area_on_startup().await"));
        assert!(include_str!("../main.rs").contains("spawn_startup_recovery()"));
    }

    #[test]
    fn point_field_triggers_only_when_added_or_changed() {
        let after = field_values_by_id(&json!([
            {"field_id":"point","field_value":"12,221"}
        ]));
        let empty = HashMap::new();
        assert!(point_value_if_changed(&empty, &after, "point").is_some());

        let old = field_values_by_id(&json!([
            {"field_id":"point","field_value":"12,22"}
        ]));
        assert!(point_value_if_changed(&old, &after, "point").is_some());
        assert!(point_value_if_changed(&after, &after, "point").is_none());
        assert!(point_value_if_changed(&empty, &empty, "point").is_none());
    }

    #[test]
    fn match_history_keeps_newest_results_with_area_coordinates() {
        let mut history = VecDeque::new();
        for index in 0..1005 {
            append_match_status(
                &mut history,
                MatchStatus {
                    time: index,
                    record_id: format!("rec_point_{index}"),
                    point: "5,5".into(),
                    matched_record_id: "rec_area_1".into(),
                    matched_region_name: "测试区域".into(),
                    matched_responsible: "负责人甲、负责人乙".into(),
                    matched_supervisor: "上级甲".into(),
                    matched_area: "[(0,0),(10,0),(10,10),(0,10)]".into(),
                    temperature_level: "L2高级".into(),
                    alarm: AlarmValues {
                        device_name: "测试灯".into(),
                        command: "第2曲".into(),
                        duration: Some(12.5),
                    },
                    result: "已回写匹配区域".into(),
                    error: String::new(),
                },
            );
        }
        assert_eq!(history.len(), MATCH_HISTORY_LIMIT);
        assert_eq!(history.front().unwrap().time, 1004);
        assert_eq!(history.back().unwrap().time, 5);
        let value = match_status_value(history.front().unwrap());
        assert_eq!(value["point"], "5,5");
        assert_eq!(value["matched_record_id"], "rec_area_1");
        assert_eq!(value["matched_region_name"], "测试区域");
        assert_eq!(value["matched_responsible"], "负责人甲、负责人乙");
        assert_eq!(value["matched_supervisor"], "上级甲");
        assert_eq!(value["matched_area"], "[(0,0),(10,0),(10,10),(0,10)]");
        assert_eq!(value["temperature_level"], "L2高级");
        assert_eq!(value["device_name"], "测试灯");
        assert_eq!(value["command"], "第2曲");
        assert_eq!(value["duration"], 12.5);
    }

    #[test]
    fn match_history_persists_and_restores_latest_first() {
        let path = match_history_path();
        let _ = std::fs::remove_file(&path);
        let mut history = VecDeque::new();
        for time in [1, 2] {
            append_match_status(
                &mut history,
                MatchStatus {
                    time,
                    record_id: format!("rec_point_{time}"),
                    point: "5,5".into(),
                    matched_record_id: "rec_area_1".into(),
                    matched_region_name: "测试区域".into(),
                    matched_responsible: "负责人甲".into(),
                    matched_supervisor: "上级甲".into(),
                    matched_area: "[(0,0),(10,0),(10,10)]".into(),
                    temperature_level: if time == 2 {
                        "L1特级".into()
                    } else {
                        "暂无".into()
                    },
                    alarm: AlarmValues {
                        duration: Some(0.0),
                        ..Default::default()
                    },
                    result: "已回写".into(),
                    error: String::new(),
                },
            );
        }
        write_match_history(&history).unwrap();
        assert!(path.exists());
        let restored = read_match_history().unwrap();
        assert_eq!(restored.len(), 2);
        assert_eq!(restored.front().unwrap().time, 2);
        assert_eq!(restored.front().unwrap().matched_region_name, "测试区域");
        assert_eq!(restored.front().unwrap().temperature_level, "L1特级");
        assert_eq!(restored.front().unwrap().alarm.duration, Some(0.0));
        assert_eq!(restored.back().unwrap().temperature_level, "暂无");
        assert_eq!(restored.back().unwrap().time, 1);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn geometry_matches_inside_outside_and_boundary() {
        let records = vec![json!({
            "record_id": "rec_area_1",
            "fields": {
                "区域名称": "测试区域",
                "责任人 (人员 )": [{"id":"ou_owner_1","name":"负责人甲"},{"id":"ou_owner_2","name":"负责人乙"}],
                "上级 (人员 )": [{"open_id":"ou_manager_1","name":"上级甲"}],
                "经度1": "0", "维度1": "0",
                "经度2": "10", "维度2": "0",
                "经度3": "10", "维度3": "10",
                "经度4": "0", "维度4": "10"
            }
        })];
        let (areas, invalid) = parse_area_records(&records);
        assert_eq!(invalid, 0);
        assert_eq!(areas.len(), 1);
        assert_eq!(areas[0].region_name, "测试区域");
        assert_eq!(areas[0].responsible_ids, vec!["ou_owner_1", "ou_owner_2"]);
        assert_eq!(areas[0].responsible_names, "负责人甲、负责人乙");
        assert_eq!(areas[0].supervisor_ids, vec!["ou_manager_1"]);
        assert_eq!(areas[0].supervisor_names, "上级甲");
        assert!(point_in_area((5.0, 5.0), &areas[0].points));
        assert!(point_in_area((0.0, 5.0), &areas[0].points));
        assert!(!point_in_area((15.0, 5.0), &areas[0].points));
        assert_eq!(area_text(&areas[0].points), "[(0,0),(10,0),(10,10),(0,10)]");
    }

    #[test]
    fn temperature_levels_parse_text_and_use_l1_to_l3_priority() {
        let records = vec![json!({
            "record_id":"rec_area_temperature",
            "fields":{
                "经度1":0,"维度1":0,"经度2":10,"维度2":0,"经度3":10,"维度3":10,
                "L1特级":"80","L2高级":"60.5","L3中级":"40"
            }
        })];
        let (areas, invalid) = parse_area_records(&records);
        assert_eq!(invalid, 0);
        let area = &areas[0];
        assert_eq!(area.l1_temperature, Some(80.0));
        assert_eq!(area.l2_temperature, Some(60.5));
        assert_eq!(area.l3_temperature, Some(40.0));

        for (value, expected) in [
            (json!("80"), "L1特级"),
            (json!("79.9"), "L2高级"),
            (json!("60.5"), "L2高级"),
            (json!("40"), "L3中级"),
            (json!("39.99"), "暂无"),
            (json!(75), "L2高级"),
            (json!("不是数字"), "暂无"),
            (json!(""), "暂无"),
        ] {
            assert_eq!(temperature_level(Some(&value), area), expected);
        }
        assert_eq!(temperature_level(None, area), "暂无");
    }

    #[test]
    fn parallel_matching_uses_core_plus_one_and_preserves_first_hit() {
        let expected_threads = std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1)
            + 1;
        assert_eq!(area_match_thread_count(), expected_threads);

        let source = vec![
            json!({"record_id":"rec_first","fields":{
                "区域名称":"第一命中区域",
                "经度1":0,"维度1":0,"经度2":10,"维度2":0,
                "经度3":10,"维度3":10,"经度4":0,"维度4":10
            }}),
            json!({"record_id":"rec_second","fields":{
                "区域名称":"第二命中区域",
                "经度1":0,"维度1":0,"经度2":10,"维度2":0,
                "经度3":10,"维度3":10,"经度4":0,"维度4":10
            }}),
        ];
        let (areas, invalid) = parse_area_records(&source);
        assert_eq!(invalid, 0);
        let matched = match_area_parallel(&areas, (5.0, 5.0))
            .unwrap()
            .expect("两个重叠区域都应命中第一条");
        assert_eq!(matched.record_id, "rec_first");
        assert!(match_area_parallel(&areas, (15.0, 5.0)).unwrap().is_none());
        assert!(match_area_parallel(&[], (5.0, 5.0)).unwrap().is_none());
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
            "[(113.0,23.0),(114.0,23.0),(114.0,24.0)]"
        );
    }

    #[test]
    fn matched_writeback_contains_name_people_and_bracketed_area() {
        let region = RegionSyncConfig {
            result_field_name: "匹配区域".into(),
            ..Default::default()
        };
        let writeback = WritebackFields {
            region_name_field_id: "name_id".into(),
            region_name_field_name: "区域名称".into(),
            responsible_field_id: "responsible_id".into(),
            responsible_field_name: "区域责任人".into(),
            supervisor_field_id: "supervisor_id".into(),
            supervisor_field_name: "区域上级人员".into(),
            temperature_field_id: "temperature_id".into(),
            temperature_field_name: "AI识别最高温度".into(),
            alarm_level_field_id: "alarm_level_id".into(),
            alarm_level_field_name: "告警等级".into(),
        };
        let area = AreaRecord {
            record_id: "rec_area_1".into(),
            points: Vec::new(),
            region_name: "测试区域".into(),
            responsible_ids: vec!["ou_owner_1".into(), "ou_owner_2".into()],
            responsible_names: "负责人甲、负责人乙".into(),
            supervisor_ids: vec!["ou_manager_1".into()],
            supervisor_names: "上级甲".into(),
            l1_temperature: Some(80.0),
            l2_temperature: Some(60.0),
            l3_temperature: Some(40.0),
            alarm: AlarmValues {
                device_name: "测试灯".into(),
                command: "第2曲".into(),
                duration: Some(12.5),
            },
        };
        let fields =
            matched_write_fields(&region, &writeback, &area, "[(0,0),(1,0),(1,1)]", "L2高级");
        assert_eq!(fields["区域名称"], "测试区域");
        assert_eq!(fields["告警等级"], "L2高级");
        assert_eq!(
            fields["区域责任人"],
            json!([{"id":"ou_owner_1"},{"id":"ou_owner_2"}])
        );
        assert_eq!(fields["区域上级人员"], json!([{"id":"ou_manager_1"}]));
        assert_eq!(fields["匹配区域"], "[(0,0),(1,0),(1,1)]");
        assert_eq!(fields["设备名"], "测试灯");
        assert_eq!(fields["指令"], "第2曲");
        assert_eq!(fields["持续时间"].as_f64(), Some(12.5));
        assert_eq!(
            personnel_ids(&json!(
                "[{\"id\":\"ou_1\"},{\"open_id\":\"ou_2\"},{\"id\":\"ou_1\"}]"
            )),
            vec!["ou_1", "ou_2"]
        );
    }

    #[test]
    fn alarm_values_come_from_the_matched_area_row() {
        let records = [
            json!({"record_id":"other", "fields": {
                "经度1":20,"维度1":20, "经度2":30,"维度2":20, "经度3":30,"维度3":30,
                "设备名":"其他灯", "指令":"其他指令", "持续时间":99
            }}),
            json!({"record_id":"hit", "fields": {
                "经度1":0,"维度1":0, "经度2":10,"维度2":0, "经度3":10,"维度3":10,
                "设备名":[{"text":"命中灯","type":"text"}], "指令":"第2曲", "持续时间":"0"
            }}),
        ];
        let (areas, invalid) = parse_area_records(&records);
        assert_eq!(invalid, 0);
        let hit = match_area_parallel(&areas, (5.0, 2.0)).unwrap().unwrap();
        assert_eq!(hit.record_id, "hit");
        let values = hit.alarm.column_values();
        assert_eq!(values[0], "命中灯");
        assert_eq!(values[1], "第2曲");
        assert_eq!(values[2].as_f64(), Some(0.0));
        let ids = ["d".into(), "c".into(), "t".into()];
        let mut event =
            HashMap::from([("d".into(), json!("命中灯")), ("c".into(), json!("第2曲"))]);
        assert!(!hit.alarm.matches_event_values(&event, &ids));
        event.insert("t".into(), json!(0));
        assert!(hit.alarm.matches_event_values(&event, &ids));
        event.insert("t".into(), json!(30));
        assert!(!hit.alarm.matches_event_values(&event, &ids));
    }

    #[test]
    fn alarm_column_types_are_strict_and_missing_columns_are_identified() {
        let mut fields =
            vec![json!({"field_name":"设备名","field_id":"dev","type":1,"ui_type":"Text"})];
        assert_eq!(
            alarm_column_ids(&fields).unwrap(),
            [Some("dev".into()), None, None]
        );
        fields.push(json!({"field_name":"指令","field_id":"cmd","type":3}));
        assert!(alarm_column_ids(&fields)
            .unwrap_err()
            .contains("指令”必须是文本字段"));
        fields[1]["type"] = json!(1);
        fields.push(json!({"field_name":"持续时间","field_id":"time","type":1}));
        assert!(alarm_column_ids(&fields)
            .unwrap_err()
            .contains("持续时间”必须是数字字段"));
        fields[2]["type"] = json!(2);
        assert_eq!(
            alarm_column_ids(&fields).unwrap(),
            [Some("dev".into()), Some("cmd".into()), Some("time".into())]
        );
        fields[0]["ui_type"] = json!("Barcode");
        assert!(alarm_column_ids(&fields).is_err());
    }

    #[test]
    fn empty_alarm_values_and_legacy_history_have_no_default_duration() {
        let fields = json!({"设备名":"", "持续时间":"NaN"});
        let values = AlarmValues::from_area_fields(fields.as_object().unwrap());
        assert_eq!(
            values.column_values(),
            [Value::Null, Value::Null, Value::Null]
        );
        let old: MatchStatus =
            serde_json::from_value(json!({"matched_region_name":"旧区域"})).unwrap();
        assert_eq!(old.matched_region_name, "旧区域");
        assert_eq!(old.alarm, AlarmValues::default());
    }

    #[test]
    fn unmatched_writeback_marks_only_the_result_field() {
        let region = RegionSyncConfig::default();
        let fields = unmatched_write_fields(&region);
        assert_eq!(fields, json!({"匹配区域":"未匹配到"}));
        assert_eq!(fields.as_object().unwrap().len(), 1);

        let custom = RegionSyncConfig {
            result_field_name: "自定义匹配结果".into(),
            ..Default::default()
        };
        assert_eq!(
            unmatched_write_fields(&custom),
            json!({"自定义匹配结果":"未匹配到"})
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
