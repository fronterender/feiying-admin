//! 飞书灯控：把 YX02S 声光报警器的指令帧写给 USR-K6 串口服务器。
//!
//! 每台设备对应一条常连接（程序作 TCP Client，K6 作 TCP Server）。可以新建连接、
//! 断开连接、按连接下发单条指令，也可以一次批量下发到多台；删除设备前必须先断开。
//! 协议与校验见 ARCHITECTURE.md「飞书灯控」一节。

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};

use super::{ModuleContext, ModuleError, ModuleMeta, WorkModule};

/// 单独控光命令字（不影响当前播放）。
pub const CMD_LIGHT: u8 = 0xC2;
/// 查询声光状态命令字。
pub const CMD_QUERY: u8 = 0x70;

pub fn data_dir() -> PathBuf {
    let p = crate::ws_relay::data_root().join(".platform_data");
    let _ = std::fs::create_dir_all(&p);
    p
}

fn config_path() -> PathBuf {
    data_dir().join("light_config.json")
}

fn log_path() -> PathBuf {
    data_dir().join("light_log.jsonl")
}

/// 记录每一次实际收到的飞书推送（含重推），与是否命中灯控配置、是否下发解耦。
pub fn log_push(
    app_id: &str,
    app_name: &str,
    cred_id: &str,
    event_type: &str,
    payload: &Value,
    raw_payload: &str,
) {
    let now = chrono::Local::now();
    let event = payload.get("event").cloned().unwrap_or(Value::Null);
    let file_token = event
        .get("file_token")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let table_id = event.get("table_id").and_then(|v| v.as_str()).unwrap_or("");
    let cfg = load_config();
    // 推送记录只按文档和数据表归属；App ID 是否已保存由实际下发入口统一校验。
    let matched = all_documents(&cfg)
        .into_iter()
        .find(|b| document_matches(b, file_token, table_id));
    let base_type = if !event_type.contains("bitable_record_changed") {
        "非多维表格"
    } else if let Some(b) = matched {
        if b.wiki_token.trim().is_empty() {
            "云盘"
        } else {
            "知识库"
        }
    } else {
        "多维表格（未绑定）"
    };
    log_entry(&json!({
        "t": now.timestamp_millis(),
        "time": now.format("%Y-%m-%d %H:%M:%S").to_string(),
        "kind": "push",
        "ok": true,
        "note": "已接收",
        "app_id": app_id,
        "app_name": app_name,
        "cred_id": cred_id,
        "event_type": event_type,
        "base_type": base_type,
        "file_token": file_token,
        "table_id": table_id,
        "payload": payload,
        "raw_payload": raw_payload,
    }));
}

/// 清空下发 / 心跳记录日志（保留文件本身，不删配置）。
pub fn clear_logs() {
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(log_path());
}

/// 一台报警灯（一台串口服务器背后挂一只 YX02S）。
#[derive(Serialize, Deserialize, Clone)]
pub struct LightDevice {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub timeout_ms: u64,
    #[serde(default)]
    pub auto_off_secs: u64,
    /// 设备 MAC（扫描时从系统 ARP 表取，跨网段取不到就留空）
    #[serde(default)]
    pub mac: String,
    /// 设备型号，如 `USR-K6`。协议里没有「读型号」的指令，只能手填；
    /// 填过一次就进档案，下次加同一台设备自动回填。
    #[serde(default)]
    pub model: String,
    /// 已保存的设定音量（0-30）：`set_vol`/`vol_up`/`vol_down` 成功后写入配置，
    /// 进页面回显、并作为「校验」的基准值。None = 还没设过。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume: Option<u8>,
    /// 音量锁定：开启后，播放类指令下发前先读设备当前音量，跟保存值不一致就按保存值重下。
    #[serde(default)]
    pub volume_lock: bool,
}

impl Default for LightDevice {
    fn default() -> Self {
        Self {
            id: new_id(),
            name: "报警灯".to_string(),
            host: "192.168.0.7".to_string(),
            port: 23,
            timeout_ms: 3000,
            auto_off_secs: 0,
            mac: String::new(),
            model: String::new(),
            volume: None,
            volume_lock: false,
        }
    }
}

impl LightDevice {
    pub fn addr(&self) -> String {
        format!("{}:{}", self.host.trim(), self.port)
    }

    /// 对外展示名：名称为空时回退地址。同步到多维表格选项时用这个标签。
    pub fn label(&self) -> String {
        self.display_name()
    }

    fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms.clamp(200, 15000))
    }

    fn display_name(&self) -> String {
        if self.name.trim().is_empty() {
            self.addr()
        } else {
            self.name.trim().to_string()
        }
    }
}

/// 多维表格选项字段同步配置：把设备列表全量对齐到指定选项字段的选项清单。
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Eq)]
pub struct BaseSyncConfig {
    /// 是否启用设备变化自动同步。
    #[serde(default)]
    pub enabled: bool,
    /// 凭证 id（credentials 表内 id），用于读取密钥；运行关联使用下面的 app_id。
    #[serde(default)]
    pub credential: String,
    /// 飞书应用 App ID：多维表格绑定与接收推送的统一关联键。
    #[serde(default)]
    pub app_id: String,
    /// 访问身份：`app` = 应用凭证（tenant_access_token，默认）；`user` = 用户凭证（OAuth user token）。
    #[serde(default)]
    pub credential_type: String,
    /// 用户 OAuth state（走用户身份访问 Base）。
    #[serde(default)]
    pub state: String,
    /// 多维表格真实 app_token（Bitable API 使用；Wiki 来源时为节点的 obj_token）。
    #[serde(default)]
    pub app_token: String,
    /// Wiki 来源节点 token。非空时，订阅前必须重新通过该节点获取 obj_token。
    #[serde(default)]
    pub wiki_token: String,
    /// 数据表 table_id。
    #[serde(default)]
    pub table_id: String,
    /// 设备名字段 field_id：记录行用它的值匹配本地设备。
    #[serde(default)]
    pub device_field_id: String,
    /// 设备名字段名（回显用）。
    #[serde(default)]
    pub device_field_name: String,
    /// 指令字段 field_id：行内动作指令（灯光词或曲目号，自动识别类型）。
    #[serde(default)]
    pub cmd_field_id: String,
    /// 指令字段名（回显用）。
    #[serde(default)]
    pub cmd_field_name: String,
    /// 持续时间字段 field_id：动作时长（秒）。>0 整数到期自动关闭；0 / 空 / 非正整数表示循环执行不停止（停止 / 暂停 / 继续播放不计时）。
    #[serde(default)]
    pub duration_field_id: String,
    /// 持续时间字段名（回显用）。
    #[serde(default)]
    pub duration_field_name: String,
    /// Only a transition of this bound text field to exactly "1" dispatches a row.
    #[serde(default)]
    pub trigger_field_id: String,
    #[serde(default)]
    pub trigger_field_name: String,
    /// 本地选项缓存：field_id -> (option id -> 选项文案)。事件体单选回传的是 option id，
    /// 事件解析直接用这份缓存映射文案，不再回查多维表格字段清单。
    #[serde(default)]
    pub field_options: HashMap<String, HashMap<String, String>>,
    /// 保存时是否自动订阅该多维表格的云文档事件通知，默认开启。
    #[serde(default = "default_subscribe_doc")]
    pub subscribe_doc: bool,
    /// 最近一次同步时间戳（秒），0 = 从未同步。
    #[serde(default)]
    pub last_sync: i64,
    /// 最近一次同步结果摘要。
    #[serde(default)]
    pub last_result: String,
}

fn default_subscribe_doc() -> bool {
    true
}

/// 多维表格区域判定联动配置：监控区域字段 / 点字段，记录变更后逐行判定并把 1/0 回写结果字段。
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct RegionSyncConfig {
    /// 是否启用区域判定联动。
    #[serde(default)]
    pub enabled: bool,
    /// 凭证 id（credentials 表内 id），用于读取密钥；运行关联使用下面的 app_id。
    #[serde(default)]
    pub credential: String,
    /// 飞书应用 App ID：多维表格绑定与接收推送的统一关联键。
    #[serde(default)]
    pub app_id: String,
    /// 访问身份：`app` = 应用凭证（tenant_access_token，默认）；`user` = 用户凭证（OAuth user token）。
    #[serde(default)]
    pub credential_type: String,
    /// 用户 OAuth state（走用户身份访问 Base）。
    #[serde(default)]
    pub state: String,
    /// 多维表格 app_token（Wiki 来源保存解析后的真实 obj_token）。
    #[serde(default)]
    pub app_token: String,
    /// `/wiki/` 链接对应的知识库节点 token；云盘来源为空。
    #[serde(default)]
    pub wiki_token: String,
    /// 用户粘贴的原始多维表格链接，用于页面回显。
    #[serde(default)]
    pub source_url: String,
    /// 数据表 table_id。
    #[serde(default)]
    pub table_id: String,
    /// 区域顶点字段 field_id：单元格内为 JSON 数组 `[[x,y],[x,y],...]`。
    #[serde(default)]
    pub region_field_id: String,
    /// 区域顶点字段名（回显用）。
    #[serde(default)]
    pub region_field_name: String,
    /// 点字段 field_id：单元格内为 `[x,y]`。
    #[serde(default)]
    pub point_field_id: String,
    /// 点字段名（回显用）。
    #[serde(default)]
    pub point_field_name: String,
    /// 判定结果字段 field_id：数字列，回写 1（在内）/ 0（在外）。
    #[serde(default)]
    pub result_field_id: String,
    /// 判定结果字段名（回显用）。
    #[serde(default)]
    pub result_field_name: String,
    /// 保存时是否自动订阅该多维表格的云文档事件通知，默认开启。
    #[serde(default = "default_subscribe_doc")]
    pub subscribe_doc: bool,
    /// 最近一次判定回写时间戳（秒），0 = 从未执行。
    #[serde(default)]
    pub last_sync: i64,
    /// 最近一次执行结果摘要。
    #[serde(default)]
    pub last_result: String,
}

/// 自动重连配置：开启后，心跳连续两次失败的设备按设定的分钟间隔自动尝试重连。
#[derive(Serialize, Deserialize, Clone)]
pub struct ReconnectConfig {
    /// 是否开启自动重连（仅针对心跳两次失败掉线的设备）。
    #[serde(default)]
    pub enabled: bool,
    /// 重连间隔（分钟），取值 1–30，默认 1。
    #[serde(default)]
    pub interval_min: u32,
}

impl Default for ReconnectConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_min: 15,
        }
    }
}

impl ReconnectConfig {
    /// 归一化后的重连间隔：分钟夹取到 1–30。
    pub fn interval(&self) -> Duration {
        let m = self.interval_min.clamp(1, 30);
        Duration::from_secs(m as u64 * 60)
    }
}

/// 灯控配置（落 `.platform_data/light_config.json`）。
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct LightConfig {
    #[serde(default)]
    pub devices: Vec<LightDevice>,
    /// 当前页面正在编辑的多维表格配置。
    #[serde(default)]
    pub base_sync: BaseSyncConfig,
    /// 唯一显式保存的运行绑定；向量仅用于兼容磁盘上的历史配置格式。
    #[serde(default)]
    pub documents: Vec<BaseSyncConfig>,
    /// 多维表格区域判定联动配置。
    #[serde(default)]
    pub region_sync: RegionSyncConfig,
    /// 离线设备自动重连配置。
    #[serde(default)]
    pub reconnect: ReconnectConfig,
}

/// 首次运行（还没有配置文件）：给一台默认灯，并**立刻落盘**把它的 id 固定下来。
///
/// 以前这里只返回内存里的默认设备，`LightDevice::default()` 每次都生成新 id，
/// 于是列表里的灯每次刷新都在换 id，点「删除」永远命中不了（提示「设备不存在」）。
/// 目录不可写时干脆给空列表：宁可没有设备，也不返回一台删不掉的幽灵灯。
fn first_run_config() -> LightConfig {
    let cfg = LightConfig::with_default_device();
    if save_config(&cfg).is_ok() {
        cfg
    } else {
        LightConfig::default()
    }
}

impl LightConfig {
    fn with_default_device() -> Self {
        Self {
            devices: vec![LightDevice::default()],
            ..Default::default()
        }
    }
}

/// 生成设备 id（毫秒时间戳 + 递增序）。
pub fn new_id() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!(
        "d{}",
        (chrono::Utc::now().timestamp_millis() as u64) * 100 + n % 100
    )
}

/// 兼容旧版「单设备扁平配置」：有 host 字段就折成一条设备。
fn migrate(v: &Value) -> LightConfig {
    // 多维表格同步配置必须随配置文件带入；不能用 Default 覆盖，否则已保存的目标标识每次读取都会被清空。
    let base_sync: BaseSyncConfig = serde_json::from_value(
        v.get("base_sync")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({})),
    )
    .unwrap_or_default();
    let region_sync: RegionSyncConfig = serde_json::from_value(
        v.get("region_sync")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({})),
    )
    .unwrap_or_default();
    let reconnect: ReconnectConfig = serde_json::from_value(
        v.get("reconnect")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({})),
    )
    .unwrap_or_default();
    let documents: Vec<BaseSyncConfig> = serde_json::from_value(
        v.get("documents")
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])),
    )
    .unwrap_or_default();
    // 历史文件只有表单草稿时保持未启用，不自动把草稿当成运行绑定。

    if let Some(arr) = v.get("devices").and_then(|x| x.as_array()) {
        let devices: Vec<LightDevice> = arr
            .iter()
            .filter_map(|d| serde_json::from_value::<LightDevice>(d.clone()).ok())
            .map(|mut d| {
                if d.id.trim().is_empty() {
                    d.id = new_id();
                }
                if d.port == 0 {
                    d.port = 23;
                }
                if d.timeout_ms == 0 {
                    d.timeout_ms = 3000;
                }
                d
            })
            .collect();
        return LightConfig {
            devices,
            base_sync,
            documents,
            region_sync,
            reconnect,
            ..Default::default()
        };
    }

    if v.get("host").is_some() {
        return LightConfig {
            devices: vec![LightDevice {
                id: new_id(),
                name: "报警灯".to_string(),
                host: v
                    .get("host")
                    .and_then(|x| x.as_str())
                    .unwrap_or("192.168.0.7")
                    .to_string(),
                port: v.get("port").and_then(|x| x.as_u64()).unwrap_or(23) as u16,
                timeout_ms: v.get("timeout_ms").and_then(|x| x.as_u64()).unwrap_or(3000),
                auto_off_secs: v.get("auto_off_secs").and_then(|x| x.as_u64()).unwrap_or(0),
                mac: String::new(),
                model: String::new(),
                volume: None,
                volume_lock: false,
            }],
            base_sync,
            documents,
            region_sync,
            reconnect,
            ..Default::default()
        };
    }

    LightConfig::with_default_device()
}

fn light_config_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(Default::default)
}

pub fn load_config() -> LightConfig {
    let text = {
        let _guard = light_config_lock().lock().unwrap_or_else(|e| e.into_inner());
        std::fs::read_to_string(config_path())
    };
    let Ok(text) = text else {
        return first_run_config();
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return first_run_config();
    };
    let mut cfg = migrate(&v);
    // 旧结构或缺 id 时立刻回写，避免每次读取都重新生成设备 id。
    let needs_write = match v.get("devices").and_then(|x| x.as_array()) {
        None => true,
        Some(arr) => arr.iter().any(|d| {
            d.get("id")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .is_empty()
        }),
    };
    if needs_write {
        let _ = save_config(&cfg);
    }
    // 档案里有这台设备、而清单里音量/MAC 是空的（删了再加、换目录重装），按档案补回来
    let (adopted, _) = adopt_profiles(&mut cfg.devices);
    if adopted {
        let _ = save_config(&cfg);
    }
    cfg
}

pub fn save_config(cfg: &LightConfig) -> Result<(), String> {
    write_light_config(cfg, false)
}

pub(crate) fn save_base_binding(cfg: &LightConfig) -> Result<(), String> {
    if active_base_binding(cfg).is_none() {
        return Err("没有可保存的唯一灯控绑定".into());
    }
    write_light_config(cfg, true)
}

fn write_light_config(cfg: &LightConfig, replace_binding: bool) -> Result<(), String> {
    let _guard = light_config_lock().lock().map_err(|_| "灯控配置锁不可用")?;
    let path = config_path();
    let mut out = serde_json::to_value(cfg).map_err(|e| e.to_string())?;
    if !replace_binding {
        // 设备改动、缓存刷新和草稿保存不能拿较早读取的配置恢复旧绑定。
        let current = std::fs::read_to_string(&path).ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        out["documents"] = current.and_then(|v| v.get("documents").cloned()).unwrap_or_else(|| json!([]));
    }
    let text = serde_json::to_string_pretty(&out).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("写入配置失败：{e}"))?;
    let _ = crate::credentials::restrict(&path);
    Ok(())
}

/// 组帧：`7E | 地址 | 长度 | 命令 | [反馈] | 参数… | 校验H | 校验L | EF`。
///
/// 长度 = 地址 + 长度字节 + 命令 + 反馈 + 参数 的总字节数（不含 7E/EF 与校验）；
/// 校验 = 0x10000 - 上述字节之和。组合播放（0x21/0x22）没有反馈字节，传 `None`。
pub fn build_frame(cmd: u8, feedback: Option<u8>, params: &[u8]) -> Vec<u8> {
    let fb_len = if feedback.is_some() { 1 } else { 0 };
    let len = 3usize + fb_len + params.len();
    let mut sum: u32 = 0xFF + len as u32 + cmd as u32;
    if let Some(fb) = feedback {
        sum += fb as u32;
    }
    for p in params {
        sum += *p as u32;
    }
    let chk = (0x10000u32 - (sum & 0xFFFF)) & 0xFFFF;

    let mut out = Vec::with_capacity(len + 3);
    out.push(0x7E);
    out.push(0xFF);
    out.push(len as u8);
    out.push(cmd);
    if let Some(fb) = feedback {
        out.push(fb);
    }
    out.extend_from_slice(params);
    out.push((chk >> 8) as u8);
    out.push(chk as u8);
    out.push(0xEF);
    out
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02X}", b)).collect()
}

/// 指令参数怎么拼进帧里。
#[derive(Clone, Copy)]
pub enum ArgLayout {
    /// 固定参数，指令表里的常量帧。
    None,
    /// 一个字节，前面补一个常量（音量、波特率、地址、文件夹循环等）。
    OneByte { pre: u8 },
    /// 双字节大端（0x03 指定曲目，最大 3000）。
    Byte16,
    /// 文件夹 + 曲目（0x0F / 0x10 / 0x25）。
    FolderTrack,
    /// 多段「文件夹 曲目」组合播放（0x21 / 0x22）。
    Pairs,
}

/// 一个数字参数的取值范围，同时用于前端渲染和后端校验。
pub struct ParamSpec {
    pub key: &'static str,
    pub label: &'static str,
    pub min: u32,
    pub max: u32,
    pub default: u32,
}

impl ParamSpec {
    pub fn to_json(&self) -> Value {
        json!({
            "key": self.key, "label": self.label,
            "min": self.min, "max": self.max, "default": self.default,
        })
    }
}

/// 一条串口指令。`params` 是参数定义，`shape` 决定参数怎么落到帧里。
pub struct ActionSpec {
    pub key: &'static str,
    pub name: &'static str,
    pub group: &'static str,
    pub desc: &'static str,
    pub cmd: u8,
    /// `Some(0)` = 有反馈字节且填 0；`None` = 该指令格式里没有反馈字节。
    pub feedback: Option<u8>,
    pub fixed: &'static [u8],
    pub shape: ArgLayout,
    pub params: &'static [ParamSpec],
}

impl ActionSpec {
    pub fn to_json(&self) -> Value {
        json!({
            "key": self.key,
            "name": self.name,
            "group": self.group,
            "desc": self.desc,
            "cmd": format!("0x{:02X}", self.cmd),
            "params": self.params.iter().map(|p| p.to_json()).collect::<Vec<_>>(),
        })
    }
}

const P_FOLDER: ParamSpec = ParamSpec {
    key: "folder",
    label: "文件夹",
    min: 1,
    max: 99,
    default: 1,
};
const P_TRACK255: ParamSpec = ParamSpec {
    key: "track",
    label: "曲目",
    min: 1,
    max: 255,
    default: 1,
};
const P_TRACK3000: ParamSpec = ParamSpec {
    key: "track",
    label: "曲目",
    min: 1,
    max: 3000,
    default: 1,
};
const P_VOL: ParamSpec = ParamSpec {
    key: "vol",
    label: "音量",
    min: 0,
    max: 30,
    default: 30,
};
const P_BAUD: ParamSpec = ParamSpec {
    key: "code",
    label: "波特率代号",
    min: 1,
    max: 9,
    default: 1,
};
const P_ADDR: ParamSpec = ParamSpec {
    key: "addr",
    label: "地址",
    min: 1,
    max: 247,
    default: 1,
};

/// 说明书 3.2 串口指令表全量。group：light 灯光 / play 播放 / media 指定内容 /
/// setting 设置 / query 查询。
pub const ACTIONS: &[ActionSpec] = &[
    // ---- 灯光（0xC2，只动警灯，不影响播放）----
    ActionSpec {
        key: "flash",
        name: "爆闪",
        group: "light",
        desc: "警灯爆闪",
        cmd: CMD_LIGHT,
        feedback: Some(0x00),
        fixed: &[0x00, 0x03],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "slow",
        name: "慢闪",
        group: "light",
        desc: "警灯慢闪",
        cmd: CMD_LIGHT,
        feedback: Some(0x00),
        fixed: &[0x00, 0x04],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "on",
        name: "常亮",
        group: "light",
        desc: "警灯常亮",
        cmd: CMD_LIGHT,
        feedback: Some(0x00),
        fixed: &[0x00, 0x05],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "off",
        name: "熄灭",
        group: "light",
        desc: "关闭警灯",
        cmd: CMD_LIGHT,
        feedback: Some(0x00),
        fixed: &[0x00, 0x06],
        shape: ArgLayout::None,
        params: &[],
    },
    // ---- 播放 ----
    ActionSpec {
        key: "play",
        name: "继续播放",
        group: "play",
        desc: "0x0D",
        cmd: 0x0D,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "pause",
        name: "暂停",
        group: "play",
        desc: "0x0E",
        cmd: 0x0E,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "stop",
        name: "停止",
        group: "play",
        desc: "0x16 同时关灯",
        cmd: 0x16,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "prev",
        name: "上一首",
        group: "play",
        desc: "0x02",
        cmd: 0x02,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "next",
        name: "下一首",
        group: "play",
        desc: "0x01",
        cmd: 0x01,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "random",
        name: "随机播放",
        group: "play",
        desc: "0x18",
        cmd: 0x18,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "loop_all_on",
        name: "全部循环开",
        group: "play",
        desc: "0x11 参数 01",
        cmd: 0x11,
        feedback: Some(0x00),
        fixed: &[0x00, 0x01],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "loop_all_off",
        name: "全部循环关",
        group: "play",
        desc: "0x11 参数 00",
        cmd: 0x11,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "single_loop_on",
        name: "单曲循环开",
        group: "play",
        desc: "0x19 参数 00",
        cmd: 0x19,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "single_loop_off",
        name: "单曲循环关",
        group: "play",
        desc: "0x19 参数 01",
        cmd: 0x19,
        feedback: Some(0x00),
        fixed: &[0x00, 0x01],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "dev_flash",
        name: "选中 FLASH",
        group: "play",
        desc: "0x09 指定播放设备",
        cmd: 0x09,
        feedback: Some(0x00),
        fixed: &[0x00, 0x04],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "reset",
        name: "设备复位",
        group: "play",
        desc: "0x0C 芯片复位",
        cmd: 0x0C,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    // ---- 指定内容 ----
    ActionSpec {
        key: "play_folder",
        name: "文件夹曲目",
        group: "media",
        desc: "0x0F 指定文件夹文件名播放",
        cmd: 0x0F,
        feedback: Some(0x00),
        fixed: &[],
        shape: ArgLayout::FolderTrack,
        params: &[P_FOLDER, P_TRACK255],
    },
    ActionSpec {
        key: "loop_folder_file",
        name: "文件夹曲目循环",
        group: "media",
        desc: "0x10 指定文件夹文件名循环",
        cmd: 0x10,
        feedback: Some(0x00),
        fixed: &[],
        shape: ArgLayout::FolderTrack,
        params: &[P_FOLDER, P_TRACK255],
    },
    ActionSpec {
        key: "play_track",
        name: "指定曲目",
        group: "media",
        desc: "0x03 按物理顺序播放",
        cmd: 0x03,
        feedback: Some(0x00),
        fixed: &[],
        shape: ArgLayout::Byte16,
        params: &[P_TRACK3000],
    },
    ActionSpec {
        key: "loop_track",
        name: "指定曲目循环",
        group: "media",
        desc: "0x08 循环播放指定曲目",
        cmd: 0x08,
        feedback: Some(0x00),
        fixed: &[],
        shape: ArgLayout::OneByte { pre: 0x00 },
        params: &[P_TRACK255],
    },
    ActionSpec {
        key: "loop_folder",
        name: "指定文件夹循环",
        group: "media",
        desc: "0x17 文件夹整体循环",
        cmd: 0x17,
        feedback: Some(0x00),
        fixed: &[],
        shape: ArgLayout::OneByte { pre: 0x00 },
        params: &[P_FOLDER],
    },
    ActionSpec {
        key: "advert",
        name: "插播",
        group: "media",
        desc: "0x25 ADVERT1-9 文件夹插播",
        cmd: 0x25,
        feedback: Some(0x00),
        fixed: &[],
        shape: ArgLayout::FolderTrack,
        params: &[
            ParamSpec {
                key: "folder",
                label: "文件夹",
                min: 1,
                max: 9,
                default: 1,
            },
            P_TRACK255,
        ],
    },
    ActionSpec {
        key: "combo_play",
        name: "组合播放",
        group: "media",
        desc: "0x21 多段依次播放，最多 30 段",
        cmd: 0x21,
        feedback: None,
        fixed: &[],
        shape: ArgLayout::Pairs,
        params: &[],
    },
    // ---- 设置 ----
    ActionSpec {
        key: "vol_up",
        name: "音量 +",
        group: "setting",
        desc: "0x04",
        cmd: 0x04,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "vol_down",
        name: "音量 −",
        group: "setting",
        desc: "0x05",
        cmd: 0x05,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "set_vol",
        name: "设定音量",
        group: "setting",
        desc: "0x06 0-30 级",
        cmd: 0x06,
        feedback: Some(0x00),
        fixed: &[],
        shape: ArgLayout::OneByte { pre: 0x00 },
        params: &[P_VOL],
    },
    ActionSpec {
        key: "set_baud",
        name: "设定波特率",
        group: "setting",
        desc: "0x0B 1=9600 2=19200 3=38400 4=57600 5=115200 6=256000 7=35250 9=4800",
        cmd: 0x0B,
        feedback: Some(0x00),
        fixed: &[],
        shape: ArgLayout::OneByte { pre: 0x00 },
        params: &[P_BAUD],
    },
    ActionSpec {
        key: "set_addr",
        name: "设定地址",
        group: "setting",
        desc: "0xC0 1-247，立即生效并记忆",
        cmd: 0xC0,
        feedback: Some(0x00),
        fixed: &[],
        shape: ArgLayout::OneByte { pre: 0x00 },
        params: &[P_ADDR],
    },
    // ---- 查询 ----
    ActionSpec {
        key: "query",
        name: "声光状态",
        group: "query",
        desc: "0x70 播报曲目 + 灯状态",
        cmd: CMD_QUERY,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "q_online",
        name: "在线设备",
        group: "query",
        desc: "0x3F FLASH 是否在线",
        cmd: 0x3F,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "q_play",
        name: "播放状态",
        group: "query",
        desc: "0x42 播放/暂停/停止",
        cmd: 0x42,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "q_vol",
        name: "当前音量",
        group: "query",
        desc: "0x43",
        cmd: 0x43,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "q_files",
        name: "文件总数",
        group: "query",
        desc: "0x49 FLASH 文件数",
        cmd: 0x49,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "q_track",
        name: "当前曲目",
        group: "query",
        desc: "0x4D 物理顺序",
        cmd: 0x4D,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "q_folder_files",
        name: "文件夹曲目数",
        group: "query",
        desc: "0x4E",
        cmd: 0x4E,
        feedback: Some(0x00),
        fixed: &[0x00, 0x01],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "q_total_folders",
        name: "文件夹总数",
        group: "query",
        desc: "0x4F",
        cmd: 0x4F,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
    ActionSpec {
        key: "q_version",
        name: "软件版本",
        group: "query",
        desc: "0xFE",
        cmd: 0xFE,
        feedback: Some(0x00),
        fixed: &[0x00, 0x00],
        shape: ArgLayout::None,
        params: &[],
    },
];

pub fn action_spec(key: &str) -> Option<&'static ActionSpec> {
    ACTIONS.iter().find(|a| a.key == key)
}

/// 组合播放的参数文本 → 字节序列，支持 `01-02,02-03` 或 `0102 0203` 两种写法。
pub fn parse_pairs(text: &str) -> Result<Vec<u8>, String> {
    let cleaned = text.replace(['-', ',', '，', ';', '；', '|'], " ");
    let nums: Vec<u32> = cleaned
        .split_whitespace()
        .filter_map(|s| s.parse::<u32>().ok())
        .collect();
    // 「0102」这种连写：拆成两位一段。
    let mut parts: Vec<(u32, u32)> = Vec::new();
    if !cleaned.contains(' ') {
        let digits: Vec<char> = cleaned.chars().filter(|c| c.is_ascii_digit()).collect();
        if digits.len() % 4 == 0 && !digits.is_empty() {
            for chunk in digits.chunks(4) {
                let a: String = chunk[0..2].iter().collect();
                let b: String = chunk[2..4].iter().collect();
                parts.push((a.parse().unwrap_or(0), b.parse().unwrap_or(0)));
            }
        }
    }
    if parts.is_empty() {
        if nums.len() < 2 || nums.len() % 2 != 0 {
            return Err("组合播放要成对的「文件夹 曲目」，例如 01-02,02-03".to_string());
        }
        for pair in nums.chunks(2) {
            parts.push((pair[0], pair[1]));
        }
    }
    if parts.len() > 30 {
        return Err("组合播放最多 30 段".to_string());
    }
    let mut out = Vec::with_capacity(parts.len() * 2);
    for (folder, track) in parts {
        if folder > 99 {
            return Err(format!("文件夹 {folder} 超出 0-99（0 = 根目录）"));
        }
        if !(1..=255).contains(&track) {
            return Err(format!("曲目 {track} 超出 1-255"));
        }
        out.push(folder as u8);
        out.push(track as u8);
    }
    Ok(out)
}

/// 把回包翻译成人话：设备应答、错误码，或按查询指令解析结果。
pub fn parse_reply(sent_cmd: u8, bytes: &[u8]) -> Option<String> {
    if bytes.len() < 8 || bytes[0] != 0x7E || bytes[bytes.len() - 1] != 0xEF {
        return None;
    }
    let cmd = bytes[3];
    let dh = bytes.get(5).copied().unwrap_or(0);
    let dl = bytes.get(6).copied().unwrap_or(0);
    if cmd == 0x41 {
        return Some("设备已应答".to_string());
    }
    if cmd == 0x40 {
        let reason = match dl {
            0x01 => "设备忙（文件系统初始化中）",
            0x03 => "串口一帧没收完",
            0x04 => "校验出错",
            0x05 => "指定文件超范围",
            0x06 => "未找到指定文件",
            0x08 => "数据不符合规则",
            _ => "设备返回错误",
        };
        return Some(format!("{reason}（0x40/{dl:02X}）"));
    }
    if cmd == 0x3E {
        return Some(format!("第 {dl} 曲播放结束"));
    }
    let text = match cmd {
        0x3F => match dl {
            0x08 => "FLASH 在线".to_string(),
            _ => format!("设备值 {dl:#04X}"),
        },
        0x42 => match dl {
            0x00 => "停止播放".to_string(),
            0x01 => "正在播放".to_string(),
            0x02 => "暂停中".to_string(),
            _ => format!("状态 {dl:#04X}"),
        },
        0x43 => format!("音量 {dl}"),
        0x49 => format!("FLASH 共 {} 个文件", (dh as u32) * 256 + dl as u32),
        0x4D => format!("当前第 {} 曲", (dh as u32) * 256 + dl as u32),
        0x4E | 0x4F => format!("文件夹 {} 个", (dh as u32) * 256 + dl as u32),
        0x70 => {
            let sound = if dh == 0 {
                "未在播报".to_string()
            } else {
                format!("播报第 {dh} 曲")
            };
            let light = match dl {
                0x00 => "警灯随播放爆闪",
                0x01 => "警灯随播放慢闪",
                0x02 => "警灯随播放常亮",
                0x03 => "警灯一直爆闪",
                0x04 => "警灯一直慢闪",
                0x05 => "警灯一直常亮",
                0x06 => "警灯关闭",
                _ => "警灯状态未知",
            };
            format!("{sound} · {light}")
        }
        0xFE => format!("版本回包 {}", hex(bytes)),
        _ => return None,
    };
    let _ = sent_cmd;
    Some(text)
}

/// 下发上下文：触发原文与命中的动作，跟着下发记录一起落盘，方便对着记录核对。
/// `note` / `duration` 供多维表格事件等来源把备注和持续时间合并进同一条下发记录，避免重复记两行。
#[derive(Clone, Default)]
pub struct TriggerCtx {
    pub text: String,
    pub hit: String,
    pub note: String,
    pub duration: String,
    /// 多维表格来源类型：云盘 Base / Wiki Base；非多维表格触发为空。
    pub base_type: String,
}

fn log_entry(v: &Value) {
    let dir = data_dir();
    let file = log_path();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
    {
        // 一次写完一整行：批量下发是并发写同一文件，分多次写会把行拆散、互相穿插。
        let line = format!("{}\n", v);
        let _ = f.write_all(line.as_bytes());
    }
}

/// 推送单独分页，游标是下一页在追加日志中的结束字节位置；新推送不会挤动旧页。
pub fn push_log_page(limit: usize, before: Option<usize>) -> (Vec<Value>, Option<usize>) {
    let Ok(text) = std::fs::read_to_string(log_path()) else {
        return (Vec::new(), None);
    };
    read_push_log_page(&text, limit, before)
}

fn read_push_log_page(text: &str, limit: usize, before: Option<usize>) -> (Vec<Value>, Option<usize>) {
    let committed_end = text.rfind('\n').map_or(0, |last| last + 1);
    let mut pos = before.unwrap_or(committed_end).min(committed_end);
    if pos > 0 && text.as_bytes()[pos - 1] != b'\n' {
        return (Vec::new(), None);
    }
    let mut items = Vec::new();
    let mut next_before = None;
    for line in text[..pos].split_inclusive('\n').rev() {
        let end = pos;
        pos -= line.len();
        if let Ok(value) = serde_json::from_str::<Value>(line) {
            if value["kind"] == "push" {
                if items.len() == limit {
                    next_before = Some(end);
                    break;
                }
                items.push(value);
            }
        }
    }
    (items, next_before)
}

#[cfg(test)]
mod push_log_tests {
    use super::{json, read_push_log_page};

    #[test]
    fn pages_include_unbound_events_and_retries_even_when_new_events_arrive() {
        let mut text = String::new();
        let unbound = json!({"kind":"push","base_type":"多维表格（未绑定）","raw_payload":"原始报文"});
        let retry = json!({"kind":"push","payload":{"header":{"event_id":"evt_test"}}});
        for entry in [unbound.clone(), retry.clone(), json!({"kind":"cmd"}), retry.clone()] {
            text.push_str(&format!("{entry}\n"));
        }
        let (latest, before) = read_push_log_page(&text, 2, None);
        assert_eq!(latest, vec![retry.clone(), retry]);
        assert!(before.is_some());
        text.push_str("{\"kind\":\"push\",\"note\":\"new\"}\n");
        let (older, end) = read_push_log_page(&text, 2, before);
        assert_eq!(older, vec![unbound]);
        assert!(end.is_none());
    }
}

/// 最近的记录（最新的在前），可按设备、类型过滤。`kind`：`heartbeat` 心跳记录；其余按下发记录（兼容无 kind 的旧记录）。
pub fn recent_logs(limit: usize, device_id: Option<&str>, kind: Option<&str>) -> Vec<Value> {
    let Ok(text) = std::fs::read_to_string(log_path()) else {
        return Vec::new();
    };
    let want = device_id.unwrap_or("").trim().to_string();
    let want_kind = kind.map(|s| s.trim().to_string());
    let mut out: Vec<Value> = text
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| {
            let dev_ok = want.is_empty()
                || v.get("device_id").and_then(|x| x.as_str()) == Some(want.as_str());
            let k = v.get("kind").and_then(|x| x.as_str()).unwrap_or("cmd");
            let kind_ok = match want_kind.as_deref() {
                Some("heartbeat") => k == "heartbeat",
                Some("push") => k == "push",
                Some(_) => k != "heartbeat" && k != "push",
                None => true,
            };
            // 心跳记录只保留最近 3 分钟，超出窗口的探活流水不再返回。
            let hb_ok = k != "heartbeat" || {
                let now = chrono::Utc::now().timestamp_millis();
                let t = v.get("t").and_then(|x| x.as_i64()).unwrap_or(0);
                now - t <= HEARTBEAT_RETENTION_MS
            };
            dev_ok && kind_ok && hb_ok
        })
        .take(limit)
        .collect();
    // 最新的在前：lines().rev() 已把文件末尾（最新）排到最前，不再二次翻转。
    out
}

// ---------------- 连接池：每台设备一条常连接 ----------------

struct LiveConn {
    read: OwnedReadHalf,
    write: OwnedWriteHalf,
    addr: String,
    since: i64,
}

type SharedConn = Arc<tokio::sync::Mutex<LiveConn>>;

fn conns() -> &'static tokio::sync::Mutex<HashMap<String, SharedConn>> {
    static C: OnceLock<tokio::sync::Mutex<HashMap<String, SharedConn>>> = OnceLock::new();
    C.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

/// 已连接的设备 id → 建连时间（毫秒）。正在写入时拿不到锁就记 0，不影响展示。
pub async fn connected_map() -> HashMap<String, i64> {
    let map = conns().lock().await;
    let mut out = HashMap::new();
    for (id, conn) in map.iter() {
        let since = match conn.try_lock() {
            Ok(g) => g.since,
            Err(_) => 0,
        };
        out.insert(id.clone(), since);
    }
    out
}

pub async fn is_connected(id: &str) -> bool {
    conns().lock().await.contains_key(id)
}

async fn drop_conn(id: &str) {
    conns().lock().await.remove(id);
}

/// 新建连接：已经连着就直接返回，不重复建。
pub async fn connect_device(dev: &LightDevice) -> Result<Value, String> {
    let addr = dev.addr();
    if is_connected(&dev.id).await {
        return Ok(json!({ "ok": true, "addr": addr, "already": true }));
    }
    let dur = dev.timeout();
    let stream = tokio::time::timeout(dur, tokio::net::TcpStream::connect(&addr))
        .await
        .map_err(|_| format!("连接 {addr} 超时（{}ms）", dur.as_millis()))?
        .map_err(|e| format!("连接 {addr} 失败：{e}"))?;
    let _ = stream.set_nodelay(true);
    let (read, write) = stream.into_split();
    let since = chrono::Utc::now().timestamp_millis();
    conns().lock().await.insert(
        dev.id.clone(),
        Arc::new(tokio::sync::Mutex::new(LiveConn {
            read,
            write,
            addr: addr.clone(),
            since,
        })),
    );
    // 连上了（无论是手动还是自动重连）就不再需要重连登记
    reconnect_pending().lock().await.remove(&dev.id);
    Ok(json!({ "ok": true, "addr": addr, "since": since }))
}

/// 断开连接：发 FIN 关闭 socket 并从池子里摘掉。
/// 手动断开视为用户想让它保持离线，同时清除自动重连登记。
pub async fn disconnect_device(id: &str) -> Result<Value, String> {
    reconnect_pending().lock().await.remove(id);
    let mut map = conns().lock().await;
    match map.remove(id) {
        Some(conn) => {
            let mut g = conn.lock().await;
            let addr = g.addr.clone();
            use tokio::io::AsyncWriteExt;
            let _ = g.write.shutdown().await;
            Ok(json!({ "ok": true, "addr": addr }))
        }
        None => Err("当前未连接".to_string()),
    }
}

/// 确保设备处于连接状态（没连就先建连），供下发指令时自动兜底。
async fn ensure_connected(dev: &LightDevice) -> Result<(), String> {
    if is_connected(&dev.id).await {
        return Ok(());
    }
    connect_device(dev).await.map(|_| ())
}

// ---------------- 心跳探活：定时给已有连接发查询帧，及早摘除半开死连接 ----------------

/// 心跳间隔：每 3 分钟探活一次，定时给已有连接发查询帧，及早摘除半开死连接。
const HEARTBEAT_INTERVAL_SECS: u64 = 3 * 60;
/// 连续多少次心跳无应答才判定连接死亡并摘除（容错单次网络抖动）。
const HEARTBEAT_FAIL_LIMIT: u8 = 2;
/// 心跳记录只在面板/接口里保留最近 3 分钟的探活结果。
const HEARTBEAT_RETENTION_MS: i64 = 3 * 60 * 1000;

/// 按设备 id 累计连续心跳失败次数。
fn ping_fails() -> &'static tokio::sync::Mutex<HashMap<String, u8>> {
    static C: OnceLock<tokio::sync::Mutex<HashMap<String, u8>>> = OnceLock::new();
    C.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

/// 待自动重连的设备：心跳连续两次失败被摘除连接后登记在这里。
/// 只有登记的设备才会被自动重连循环处理；手动断开、从未连接的设备不自动重连。
fn reconnect_pending() -> &'static tokio::sync::Mutex<HashSet<String>> {
    static C: OnceLock<tokio::sync::Mutex<HashSet<String>>> = OnceLock::new();
    C.get_or_init(|| tokio::sync::Mutex::new(HashSet::new()))
}

/// 对一条已有连接发一帧查询指令探活：收到回包视为健康。只探活已有连接，不主动新建。
/// 返回（是否在线，耗时 ms，回包原始帧，错误信息）。
async fn ping_once(dev: &LightDevice) -> (bool, u128, Option<String>, Option<String>) {
    let Some(spec) = action_spec("query") else {
        return (true, 0, None, None);
    };
    let started = Instant::now();
    match write_frame(dev, spec, &spec.fixed, None, true).await {
        Ok(rec) => {
            let raw = rec
                .get("reply_raw")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let ok = raw.as_ref().map(|s| !s.is_empty()).unwrap_or(false);
            (ok, started.elapsed().as_millis(), raw, None)
        }
        Err(e) => (false, started.elapsed().as_millis(), None, Some(e)),
    }
}

/// 落一条心跳探活记录，供前端「心跳记录」页签查看。
fn log_heartbeat(
    dev: &LightDevice,
    ok: bool,
    ms: u128,
    reply_raw: Option<&str>,
    error: Option<&str>,
) {
    log_entry(&json!({
        "time": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        "t": chrono::Utc::now().timestamp_millis(),
        "device_id": dev.id,
        "device": dev.display_name(),
        "addr": dev.addr(),
        "action": "heartbeat",
        "name": "心跳",
        "cmd": "",
        "frame": "",
        "ok": ok,
        "note": if ok { "在线" } else { "无应答" },
        "error": error.unwrap_or(""),
        "reply": "",
        "reply_raw": reply_raw.unwrap_or(""),
        "ms": ms,
        "kind": "heartbeat",
    }));
}

/// 一轮探活：遍历当前连接池里的设备，健康则清失败计数；连续失败达阈值就摘除死连接。
async fn heartbeat_tick() {
    let cfg = load_config();
    let ids: Vec<String> = {
        let map = conns().lock().await;
        map.keys().cloned().collect()
    };
    for id in ids {
        let Some(dev) = cfg.devices.iter().find(|d| d.id == id).cloned() else {
            continue;
        };
        let (ok, ms, raw, err) = ping_once(&dev).await;
        log_heartbeat(&dev, ok, ms, raw.as_deref(), err.as_deref());
        let mut fails = ping_fails().lock().await;
        if ok {
            fails.remove(&id);
        } else {
            let n = fails.entry(id.clone()).or_insert(0);
            *n += 1;
            if *n >= HEARTBEAT_FAIL_LIMIT {
                drop(fails);
                drop_conn(&id).await;
                ping_fails().lock().await.remove(&id);
                // 连续两次心跳失败：登记为待自动重连，由重连循环按设定间隔处理
                reconnect_pending().lock().await.insert(id.clone());
            }
        }
    }
}

/// 启动后台心跳循环：只维护用户手动连上的设备，启动时不自动恢复连接。
pub fn spawn_heartbeat() {
    tokio::spawn(async {
        let mut interval = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
        loop {
            interval.tick().await;
            heartbeat_tick().await;
        }
    });
}

/// 启动后台自动重连循环：开启后，每隔配置的分钟数，对「心跳连续两次失败」的登记设备执行一轮重连；
/// 一轮失败就放弃本次，等下一个周期再执行。关闭时按 30 秒轻量轮询配置，保证开关开启后尽快生效。
pub fn spawn_reconnect() {
    tokio::spawn(async {
        loop {
            let cfg = load_config();
            let sleep_dur = if cfg.reconnect.enabled {
                cfg.reconnect.interval()
            } else {
                Duration::from_secs(30)
            };
            tokio::time::sleep(sleep_dur).await;
            let mut cfg = load_config();
            if !cfg.reconnect.enabled {
                continue;
            }
            // 只处理心跳两次失败后登记的设备；其他离线设备不自动重连
            let ids: Vec<String> = reconnect_pending().lock().await.iter().cloned().collect();
            let mut changed = false;
            for id in ids {
                if is_connected(&id).await {
                    reconnect_pending().lock().await.remove(&id);
                    continue;
                }
                let Some(dev) = cfg.devices.iter().find(|d| d.id == id).cloned() else {
                    reconnect_pending().lock().await.remove(&id);
                    continue;
                };
                if reconnect_once(&mut cfg, &dev).await {
                    reconnect_pending().lock().await.remove(&id);
                    changed = true;
                }
            }
            if changed {
                let _ = save_config(&cfg);
            }
        }
    });
}

/// 单台设备一轮重连（只在心跳两次失败后、且自动重连开启时被调用）：
/// ① 按之前的 IP:端口直连；
/// ② 直连失败且有 MAC 时，通过 MAC 反查 IP——**每轮只查一次**；
/// ③ 反查到就继续连接（端口沿用记录），成功且 IP 变化则回写设备记录；
/// ④ 反查不到、或反查到也连不上，就放弃本次，等下一个周期再执行。
async fn reconnect_once(cfg: &mut LightConfig, dev: &LightDevice) -> bool {
    let addr = dev.addr();
    match connect_device(dev).await {
        Ok(_) => {
            log_reconnect(dev, true, &format!("按原地址 {addr} 直连成功"));
            return true;
        }
        Err(e) => {
            log_reconnect(dev, false, &format!("原地址 {addr} 直连失败：{e}"));
        }
    }
    if dev.mac.trim().is_empty() {
        log_reconnect(dev, false, "没有 MAC 可反查，放弃本次，等下一周期");
        return false;
    }
    // MAC 反查只查一次（读一遍系统 ARP/邻居表）
    let Some(ip) = mac_to_ip(&dev.mac) else {
        log_reconnect(
            dev,
            false,
            &format!("MAC {} 反查无结果，放弃本次，等下一周期", dev.mac),
        );
        return false;
    };
    if ip.trim().is_empty() || ip == dev.host.trim() {
        log_reconnect(
            dev,
            false,
            &format!("MAC 反查仍是原 IP {ip}，放弃本次，等下一周期"),
        );
        return false;
    }
    let mut alt = dev.clone();
    alt.host = ip.clone();
    match connect_device(&alt).await {
        Ok(_) => {
            if let Some(d) = cfg.devices.iter_mut().find(|d| d.id == dev.id) {
                d.host = ip.clone();
            }
            log_reconnect(
                dev,
                true,
                &format!("MAC 反查到新 IP {ip}，重连成功，已回写设备地址"),
            );
            true
        }
        Err(e) => {
            log_reconnect(
                dev,
                false,
                &format!("MAC 反查到 {ip} 但连不上（{e}），放弃本次，等下一周期"),
            );
            false
        }
    }
}

/// 落一条自动重连记录，便于在日志里追踪每一轮重连的结果。
fn log_reconnect(dev: &LightDevice, ok: bool, note: &str) {
    log_entry(&json!({
        "time": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        "t": chrono::Utc::now().timestamp_millis(),
        "device_id": dev.id,
        "device": dev.display_name(),
        "addr": dev.addr(),
        "action": "reconnect",
        "name": "自动重连",
        "cmd": "",
        "frame": "",
        "ok": ok,
        "note": note,
        "error": if ok { "" } else { note },
        "reply": "",
        "reply_raw": "",
        "ms": 0,
        "kind": "reconnect",
    }));
}

fn log_fail(dev: &LightDevice, action: &str, name: &str, frame: &[u8], msg: &str, ms: u128) {
    log_entry(&json!({
        "time": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        "t": chrono::Utc::now().timestamp_millis(),
        "device_id": dev.id,
        "device": dev.display_name(),
        "addr": dev.addr(),
        "action": action,
        "name": name,
        "frame": hex(frame),
        "ok": false,
        "error": msg,
        "ms": ms,
    }));
}

/// 通过已有连接写一帧。写失败说明链路断了：摘掉连接、重连后重试一次。
async fn write_frame(
    dev: &LightDevice,
    spec: &'static ActionSpec,
    params: &[u8],
    ctx: Option<TriggerCtx>,
    silent: bool,
) -> Result<Value, String> {
    let frame = build_frame(spec.cmd, spec.feedback, params);
    let name = spec.name;

    for attempt in 0..2u8 {
        let conn = conns().lock().await.get(&dev.id).cloned();
        let Some(conn) = conn else {
            if attempt == 0 && ensure_connected(dev).await.is_ok() {
                continue;
            }
            return Err("连接已断开".to_string());
        };
        let mut g = conn.lock().await;
        let started = Instant::now();

        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        if let Err(e) = g.write.write_all(&frame).await {
            drop(g);
            drop_conn(&dev.id).await;
            if attempt == 0 && ensure_connected(dev).await.is_ok() {
                continue;
            }
            let msg = format!("写入失败：{e}");
            log_fail(
                dev,
                spec.key,
                name,
                &frame,
                &msg,
                started.elapsed().as_millis(),
            );
            return Err(msg);
        }
        let _ = g.write.flush().await;

        // 查询类指令等一帧回包；控制类设备不回，直接返回。
        // 组合播放（0x21）也要**回头看一小会儿**：它本身不带反馈，但设备找不到文件时会回
        // 一帧 0x40/06。以前完全不读，那帧就积在 socket 里，把后面的 0x70 查询糊掉，
        // 于是「明明有这首」也只剩一句「设备报停止」。
        let mut reply: Option<String> = None;
        let mut reply_raw: Option<String> = None;
        let want_read = spec.group == "query" || matches!(spec.shape, ArgLayout::Pairs);
        if want_read {
            // 设备会主动上报播放结束、应答等帧，缓冲区里可能有旧数据：
            // 先收集若干帧，优先取与本次命令字匹配的那一帧，没有再退回第一帧。
            let mut acc: Vec<u8> = Vec::new();
            let mut frames: Vec<Vec<u8>> = Vec::new();
            let mut buf = [0u8; 128];
            // 查询等 800ms；组合播放只等 160ms（正常情况它一声不吭，别为它拖慢下发）
            let wait_ms = if spec.group == "query" { 800 } else { 160 };
            let deadline = Instant::now() + Duration::from_millis(wait_ms);
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                match tokio::time::timeout(left, g.read.read(&mut buf)).await {
                    Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
                    Ok(Ok(n)) => {
                        acc.extend_from_slice(&buf[..n]);
                        while let Some(frame) = take_frame(&acc) {
                            let taken = frame.to_vec();
                            acc.drain(..taken.len());
                            frames.push(taken);
                        }
                        if frames.iter().any(|f| f.get(3) == Some(&spec.cmd)) {
                            break;
                        }
                        if frames.len() >= 4 || acc.len() > 512 {
                            break;
                        }
                    }
                }
            }
            // 优先本次命令字的回包；其次错误码（0x40 常常是设备对「不带反馈」的指令
            // （如 0x21）唯一的一句回答，正好说明文件没找到）；再退回第一帧。
            let chosen = frames
                .iter()
                .find(|f| f.get(3) == Some(&spec.cmd))
                .or_else(|| frames.iter().find(|f| f.get(3) == Some(&0x40)))
                .or_else(|| frames.first())
                .cloned();
            if let Some(frame) = chosen {
                reply_raw = Some(hex(&frame));
                reply = parse_reply(spec.cmd, &frame);
            }
        }

        let mut rec = json!({
            "time": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            "t": chrono::Utc::now().timestamp_millis(),
            "device_id": dev.id,
            "device": dev.display_name(),
            "addr": dev.addr(),
            "action": spec.key,
            "name": name,
            "cmd": format!("0x{:02X}", spec.cmd),
            "frame": hex(&frame),
            "ok": true,
            "ms": started.elapsed().as_millis(),
            "reply": reply,
            "reply_raw": reply_raw,
        });
        // 带上下文的下发：把触发原文和命中的指令一起记进这一行，方便对着记录核对
        if let Some(c) = ctx.as_ref() {
            rec["source"] = json!("message");
            rec["text"] = json!(c.text);
            rec["hit"] = json!(c.hit);
            if !c.note.is_empty() {
                rec["note"] = json!(c.note);
            }
            if !c.duration.is_empty() {
                rec["duration"] = json!(c.duration);
            }
            if !c.base_type.is_empty() {
                rec["base_type"] = json!(c.base_type);
            }
        }
        if !silent {
            log_entry(&rec);
        }
        return Ok(rec);
    }
    Err("连接已断开".to_string())
}

/// 从缓冲区里切出第一帧完整数据（7E … EF，长度字段决定帧长）。
fn take_frame(buf: &[u8]) -> Option<&[u8]> {
    let start = buf.iter().position(|b| *b == 0x7E)?;
    let rest = &buf[start..];
    if rest.len() < 4 {
        return None;
    }
    let len = rest[2] as usize;
    let total = 1 + len + 3; // 7E + (地址…参数) + 校验2 + EF
    if rest.len() < total {
        return None;
    }
    if rest[total - 1] != 0xEF {
        return None;
    }
    Some(&rest[..total])
}

/// 把前端传来的参数规整成帧里的参数字节，同时做范围校验。
pub fn resolve_params(spec: &ActionSpec, values: &[u32], pairs: &str) -> Result<Vec<u8>, String> {
    if matches!(spec.shape, ArgLayout::Pairs) {
        return parse_pairs(pairs);
    }
    let mut vals: Vec<u32> = Vec::with_capacity(spec.params.len());
    for (i, p) in spec.params.iter().enumerate() {
        let v = values.get(i).copied().unwrap_or(p.default);
        if v < p.min || v > p.max {
            return Err(format!("{} 要在 {}-{} 之间", p.label, p.min, p.max));
        }
        vals.push(v);
    }
    Ok(match spec.shape {
        ArgLayout::None => spec.fixed.to_vec(),
        ArgLayout::OneByte { pre } => vec![pre, vals.first().copied().unwrap_or(0) as u8],
        ArgLayout::Byte16 => {
            let v = vals.first().copied().unwrap_or(0) & 0xFFFF;
            vec![(v >> 8) as u8, v as u8]
        }
        ArgLayout::FolderTrack => vec![
            vals.first().copied().unwrap_or(1) as u8,
            vals.get(1).copied().unwrap_or(1) as u8,
        ],
        ArgLayout::Pairs => Vec::new(),
    })
}

/// 从请求 JSON 里取参数：数组按定义顺序，对象按 key 取。
pub fn read_values(spec: &ActionSpec, input: &Value) -> (Vec<u32>, String) {
    let pairs = input
        .get("pairs")
        .or_else(|| input.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let raw = input.get("params").unwrap_or(&Value::Null);
    let mut values = Vec::new();
    if let Some(arr) = raw.as_array() {
        for v in arr {
            if let Some(n) = v
                .as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
            {
                values.push(n as u32);
            }
        }
    } else if raw.is_object() {
        for p in spec.params {
            if let Some(n) = raw.get(p.key).and_then(|v| {
                v.as_u64()
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
            }) {
                values.push(n as u32);
            }
        }
    }
    (values, pairs)
}

/// 向一台设备下发（未连接会自动建连，之后保持连接）。
async fn send_dev(
    dev: &LightDevice,
    spec: &'static ActionSpec,
    params: &[u8],
    ctx: Option<TriggerCtx>,
) -> Result<Value, String> {
    ensure_connected(dev).await?;
    let rec = write_frame(dev, spec, params, ctx, false).await?;
    if dev.auto_off_secs > 0 && spec.key != "off" && spec.group != "query" {
        let secs = dev.auto_off_secs.min(3600);
        let target = dev.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(secs)).await;
            if let Some(off) = action_spec("off") {
                let _ = write_frame(&target, off, &off.fixed, None, false).await;
            }
        });
    }
    Ok(rec)
}

/// 按 id 找设备；id 为空取第一台。
pub fn pick_device(cfg: &LightConfig, id: Option<&str>) -> Result<LightDevice, String> {
    let want = id.unwrap_or("").trim();
    if want.is_empty() {
        cfg.devices
            .first()
            .cloned()
            .ok_or_else(|| "还没有添加设备".to_string())
    } else {
        cfg.devices
            .iter()
            .find(|d| d.id == want)
            .cloned()
            .ok_or_else(|| "设备不存在，可能已被删除".to_string())
    }
}

/// 单台下发的对外入口；`values` 按指令参数定义顺序，`pairs` 供组合播放。
/// `ctx` 可选传入，会把触发原文一起写进下发记录。
pub async fn send_action(
    device_id: Option<&str>,
    action: &str,
    values: &[u32],
    pairs: &str,
    ctx: Option<TriggerCtx>,
) -> Result<Value, String> {
    // 「指定曲目循环」优先用芯片自带的 0x08（`08 00 曲目`，一条指令就让设备自己循环）。
    // 早先是自己拼「0x19 00 开单曲循环 + 0x03 指定曲目」两帧，现场两版都播不出来——
    // 能用固件原生指令就别自己造。
    // 只有曲目号 > 255（0x08 参数只有 1 字节）才退回两帧走 0x03。
    if action == "loop_track" {
        let cfg = load_config();
        let dev = pick_device(&cfg, device_id)?;
        let track = values.first().copied().unwrap_or(1);
        if !(1..=3000).contains(&track) {
            return Err("曲目要在 1-3000 之间".to_string());
        }
        if track <= 255 {
            let spec = action_spec("loop_track").ok_or_else(|| "缺少 0x08 定义".to_string())?;
            let params = resolve_params(spec, &[track], "")?;
            let mut rec = send_dev(&dev, spec, &params, ctx).await?;
            if let Some(o) = rec.as_object_mut() {
                o.insert("loop".to_string(), json!(true));
                o.insert("track".to_string(), json!(track));
            }
            return Ok(rec);
        }
        set_single_loop(&dev, true).await;
        let spec = action_spec("play_track").ok_or_else(|| "缺少 0x03 定义".to_string())?;
        let params = resolve_params(spec, &[track], "")?;
        let mut rec = send_dev(&dev, spec, &params, ctx).await?;
        if let Some(o) = rec.as_object_mut() {
            o.insert("loop".to_string(), json!(true));
            o.insert("track".to_string(), json!(track));
        }
        return Ok(rec);
    }

    let spec = action_spec(action).ok_or_else(|| format!("未知指令：{action}"))?;
    let params = resolve_params(spec, values, pairs)?;
    let cfg = load_config();
    let dev = pick_device(&cfg, device_id)?;

    // 播一遍 / 播 N 遍之前先关掉「单曲循环」：上一轮循环留下的开关会让
    // 0x03 播完又从头来，看起来就是「让它停它不停」。GDGJ-4-1 一直循环就有这个原因。
    if matches!(action, "combo_play" | "play_track") {
        set_single_loop(&dev, false).await;
    }

    // 音量锁定：真正要出声/亮灯的指令下发前，先把设备音量拉回保存值。
    // 查询、以及音量本身的操作不做（否则「音量 +」会被自己拽回去）。
    let mut fix_note = None;
    if dev.volume_lock
        && spec.group != "query"
        && !matches!(spec.key, "set_vol" | "vol_up" | "vol_down")
    {
        fix_note = fix_volume(&dev).await;
    }

    let mut rec = send_dev(&dev, spec, &params, ctx).await?;

    // 停止就顺手把单曲循环关掉，否则再发一次「播放」又从头循环，等于没停干净
    if action == "stop" {
        set_single_loop(&dev, false).await;
    }

    if let Some(note) = fix_note {
        if let Some(o) = rec.as_object_mut() {
            o.insert("vol_fix".to_string(), json!(note));
        }
    }
    // 设过音量就落盘：下次开界面还是这个值，也让「校验」有基准
    if matches!(spec.key, "set_vol" | "vol_up" | "vol_down") {
        if let Some(v) = remember_volume(&dev.id, spec.key, &params) {
            if let Some(o) = rec.as_object_mut() {
                o.insert("volume".to_string(), json!(v));
            }
        }
    }
    Ok(rec)
}

// ---------------- 音量：保存 / 校验 / 锁定 ----------------

/// 十六进制字符串 → 字节（`hex()` 的逆）。
pub fn unhex(s: &str) -> Option<Vec<u8>> {
    let t = s.trim();
    if t.is_empty() || t.len() % 2 != 0 {
        return None;
    }
    let b = t.as_bytes();
    let mut out = Vec::with_capacity(b.len() / 2);
    let mut i = 0;
    while i + 1 < b.len() {
        let hi = (b[i] as char).to_digit(16)?;
        let lo = (b[i + 1] as char).to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
        i += 2;
    }
    Some(out)
}

/// 读设备当前音量（0x43，回包数据位在索引 6）。`Ok(None)` = 回包不是音量帧。
pub async fn query_volume(dev: &LightDevice) -> Result<Option<u8>, String> {
    let spec = action_spec("q_vol").ok_or_else(|| "缺少 0x43 定义".to_string())?;
    let rec = write_frame(dev, spec, &spec.fixed, None, true).await?;
    let raw = rec
        .get("reply_raw")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let Some(bytes) = unhex(raw) else {
        return Ok(None);
    };
    if bytes.len() >= 8 && bytes[3] == 0x43 {
        Ok(Some(bytes[6]))
    } else {
        Ok(None)
    }
}

/// 锁定模式下把设备音量拉回保存值；只在「保存过、且设备当前值不一样」时才重下。
pub async fn fix_volume(dev: &LightDevice) -> Option<String> {
    let saved = dev.volume?;
    let cur = query_volume(dev).await.ok().flatten()?;
    if cur == saved {
        return None;
    }
    let spec = action_spec("set_vol")?;
    let params = resolve_params(spec, &[saved as u32], "").ok()?;
    write_frame(dev, spec, &params, None, true).await.ok()?;
    Some(format!("设备音量 {cur} → 已按保存值恢复为 {saved}"))
}

/// 把「设定音量 / 音量加减」的结果写回配置，返回落盘后的值。
// ---------------- 设备档案：MAC / 音量跨「删了再加」保留 ----------------

fn profiles_path() -> PathBuf {
    data_dir().join("light_profiles.json")
}

/// 一份跟「设备清单」解耦的设备档案：清单里删掉这台设备、或者换了目录重装程序，
/// 再加回来时靠它把 **跟着设备走** 的设置（MAC、设定音量、音量锁定）捡回来。
///
/// 指纹优先 MAC（`mac:F4700C7622F6`）；没有 MAC 就退回地址（`ip:192.168.0.7:23`）。
/// 注意：23 端口的灯控协议里**没有「读 MAC」这条指令**，MAC 只能来自扫描时的 ARP 表
/// （同网段才有）或用户手填，所以它天生可能为空，必须留地址兜底。
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct DevProfile {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub mac: String,
    /// 手填的设备型号，跟着设备走
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub name: String,
    /// 这台设备用过的所有 `host:port`（换 IP 也能认出是同一台）
    #[serde(default)]
    pub hosts: Vec<String>,
    #[serde(default)]
    pub volume: Option<u8>,
    #[serde(default)]
    pub volume_lock: bool,
    #[serde(default)]
    pub first_seen: i64,
    #[serde(default)]
    pub last_seen: i64,
}

#[derive(Serialize, Deserialize, Default)]
struct ProfilesFile {
    #[serde(default)]
    profiles: Vec<DevProfile>,
}

/// `f4:70:0c:76:22:f6` / `F4-70-0C-76-22-F6` / `f4700c7622f6` 统一成 `F4700C7622F6`。
pub fn norm_mac(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect::<String>()
        .to_uppercase()
}

fn load_profiles() -> Vec<DevProfile> {
    let Ok(text) = std::fs::read_to_string(profiles_path()) else {
        return Vec::new();
    };
    serde_json::from_str::<ProfilesFile>(&text)
        .map(|f| f.profiles)
        .unwrap_or_default()
}

fn save_profiles(list: &[DevProfile]) -> Result<(), String> {
    let body = ProfilesFile {
        profiles: list.to_vec(),
    };
    let text = serde_json::to_string_pretty(&body).map_err(|e| e.to_string())?;
    std::fs::write(profiles_path(), text).map_err(|e| format!("写入设备档案失败：{e}"))?;
    Ok(())
}

/// 一条档案是不是这台设备：MAC 命中就算；没有 MAC 就比历史地址。
fn profile_matches(p: &DevProfile, mac: &str, addr: &str) -> bool {
    (!mac.is_empty() && norm_mac(&p.mac) == mac) || p.hosts.iter().any(|h| h == addr)
}

/// 按 MAC → 地址 的顺序认这台设备。
pub fn find_profile(dev: &LightDevice) -> Option<DevProfile> {
    let list = load_profiles();
    let mac = norm_mac(&dev.mac);
    let addr = dev.addr();
    // 先按 MAC 找一遍（换 IP 也能认出同一台），再退回地址
    if !mac.is_empty() {
        if let Some(p) = list.iter().find(|p| profile_matches(p, &mac, "")) {
            return Some(p.clone());
        }
    }
    list.into_iter().find(|p| profile_matches(p, "", &addr))
}

/// 把当前状态写进档案（有就更新，没有就新建）。`vol` 给了就以它为准，
/// 没给就用配置里的值——配置里是 None 说明用户清空了，档案也跟着清。
pub fn remember_profile(dev: &LightDevice, vol: Option<u8>) {
    if dev.host.trim().is_empty() {
        return;
    }
    let mut list = load_profiles();
    let m = norm_mac(&dev.mac);
    let addr = dev.addr();
    let now = chrono::Utc::now().timestamp();
    let vol = vol.or(dev.volume);

    let pos = list.iter().position(|p| profile_matches(p, &m, &addr));
    match pos {
        Some(i) => {
            let p = &mut list[i];
            if !m.is_empty() && norm_mac(&p.mac) != m {
                p.mac = m.clone();
                p.key = format!("mac:{m}");
            }
            if !p.hosts.iter().any(|h| h == &addr) {
                p.hosts.push(addr);
            }
            p.volume = vol;
            p.volume_lock = dev.volume_lock;
            p.name = dev.name.clone();
            if !dev.model.trim().is_empty() {
                p.model = dev.model.trim().to_string();
            }
            p.last_seen = now;
        }
        None => {
            let key = if m.is_empty() {
                format!("ip:{addr}")
            } else {
                format!("mac:{m}")
            };
            list.push(DevProfile {
                key,
                mac: m,
                model: dev.model.trim().to_string(),
                name: dev.name.clone(),
                hosts: vec![addr],
                volume: vol,
                volume_lock: dev.volume_lock,
                first_seen: now,
                last_seen: now,
            });
        }
    }
    list.sort_by_key(|p| -p.last_seen);
    list.truncate(200); // 兜底，别让档案无限长
    let _ = save_profiles(&list);
}

/// 单台设备套档案：**只补空缺，不覆盖用户已有设置**。返回补了哪些字段。
pub fn adopt_device(dev: &mut LightDevice) -> Option<Value> {
    let p = find_profile(dev)?;
    let mut fields: Vec<&str> = Vec::new();
    if dev.mac.trim().is_empty() && !p.mac.is_empty() {
        dev.mac = p.mac.clone();
        fields.push("MAC");
    }
    if dev.model.trim().is_empty() && !p.model.trim().is_empty() {
        dev.model = p.model.clone();
        fields.push("型号");
    }
    if dev.volume.is_none() {
        if let Some(v) = p.volume {
            dev.volume = Some(v);
            fields.push("音量");
        }
    }
    if !dev.volume_lock && p.volume_lock {
        dev.volume_lock = true;
        fields.push("锁定");
    }
    if fields.is_empty() {
        None
    } else {
        Some(json!({
            "device_id": dev.id,
            "name": dev.name,
            "fields": fields,
            "volume": dev.volume,
            "volume_lock": dev.volume_lock,
            "mac": dev.mac,
            "model": dev.model,
        }))
    }
}

/// 给整个清单套档案，返回 (是否改动过配置, 逐台补回说明)。
pub fn adopt_profiles(devices: &mut [LightDevice]) -> (bool, Vec<Value>) {
    let mut touched = false;
    let mut notes = Vec::new();
    for dev in devices.iter_mut() {
        if let Some(n) = adopt_device(dev) {
            touched = true;
            notes.push(n);
        }
    }
    (touched, notes)
}

/// 连上设备后按档案把音量设回去；设备值已经一致就什么都不做。
/// 这是「避免设置被重置」的落点：设备断电重启、恢复出厂、换台重加，都会走这里。
pub async fn restore_saved_volume(dev: &LightDevice) -> Option<String> {
    let want = dev
        .volume
        .or_else(|| find_profile(dev).and_then(|p| p.volume))?;
    let cur = query_volume(dev).await.ok().flatten();
    if cur == Some(want) {
        return None;
    }
    let spec = action_spec("set_vol")?;
    let params = resolve_params(spec, &[want as u32], "").ok()?;
    send_dev(dev, spec, &params, None).await.ok()?;
    remember_profile(dev, Some(want));
    Some(match cur {
        Some(c) => format!("已按档案恢复音量 {want}（设备原来是 {c}）"),
        None => format!("已按档案恢复音量 {want}（设备没回音量，已重下一遍）"),
    })
}

/// 单曲循环开关（`0x19`）：`on` 参数 00 = 播完这首再来一遍，`off` 参数 01 = 播完就停。
/// 忽略失败：有的固件不认这条，认不认不影响主指令发出去。
async fn set_single_loop(dev: &LightDevice, on: bool) {
    let key = if on {
        "single_loop_on"
    } else {
        "single_loop_off"
    };
    if let Some(spec) = action_spec(key) {
        let _ = send_dev(dev, spec, &spec.fixed, None).await;
    }
}

/// 连上就补 MAC：同网段能从系统 ARP 表查到，跨网段查不到就算了（留空不影响用）。
pub async fn bind_mac_if_missing(dev: &LightDevice) {
    if !dev.mac.trim().is_empty() {
        return;
    }
    let host = dev.host.clone();
    let mac = tokio::time::timeout(
        Duration::from_millis(900),
        tokio::task::spawn_blocking(move || arp_mac(&host)),
    )
    .await
    .ok()
    .and_then(|r| r.ok())
    .flatten();
    let Some(mac) = mac else { return };
    let mut cfg = load_config();
    let Some(d) = cfg.devices.iter_mut().find(|d| d.id == dev.id) else {
        return;
    };
    if !d.mac.trim().is_empty() {
        return;
    }
    d.mac = mac;
    let _ = save_config(&cfg);
    if let Some(d) = cfg.devices.iter().find(|d| d.id == dev.id) {
        remember_profile(d, None);
    }
}

/// 设备档案一览（给界面/排查用）。
pub fn profiles_json() -> Value {
    json!({
        "path": profiles_path().to_string_lossy(),
        "profiles": load_profiles(),
    })
}

/// `set_vol` 的参数是 `[0x00, 音量]`；加减以已保存值为基准，没有基准就只动设备不动配置。
pub fn remember_volume(device_id: &str, key: &str, params: &[u8]) -> Option<u8> {
    if !matches!(key, "set_vol" | "vol_up" | "vol_down") {
        return None;
    }
    let mut cfg = load_config();
    let idx = cfg.devices.iter().position(|d| d.id == device_id)?;
    let cur = cfg.devices[idx].volume;
    let next = match key {
        "set_vol" => params.get(1).copied()? as u8,
        "vol_up" => cur?.saturating_add(1).min(30),
        "vol_down" => cur?.saturating_sub(1),
        _ => return None,
    };
    if cur == Some(next) {
        return Some(next);
    }
    cfg.devices[idx].volume = Some(next);
    let _ = save_config(&cfg);
    Some(next)
}

/// 校验：读设备当前音量，跟保存值比。返回 (当前值, 保存值)。
pub async fn check_volume(dev: &LightDevice) -> Result<(Option<u8>, Option<u8>), String> {
    let cur = query_volume(dev).await?;
    // 读到的真实值顺手记进档案：以后设备被删掉再加回来、或换目录重装，都按这个值恢复
    if let Some(c) = cur {
        remember_profile(dev, Some(c));
    }
    Ok((cur, dev.volume))
}

/// 设备此刻在播第几曲（0x70 声光状态，DH = 播报曲目，0 = 没在播）。
/// 组合播放（0x21）没有应答字节，发出去不等于播出来，只能回头问一次。
async fn query_playing_track(dev: &LightDevice) -> Option<u8> {
    let spec = action_spec("query")?;
    let rec = write_frame(dev, spec, &spec.fixed, None, true).await.ok()?;
    let raw = rec.get("reply_raw").and_then(|v| v.as_str())?;
    let b = unhex(raw)?;
    if b.len() >= 8 && b[3] == 0x70 {
        Some(b[5])
    } else {
        None
    }
}

/// 设备播放状态（0x42）：0=停止 1=播放中 2=暂停；None = 没问到。
/// 比 0x70 的曲目号更可靠——有的机型组合播放时曲目号恒为 0，但 0x42 会如实给「正在播放」。
pub async fn play_state(dev: &LightDevice) -> Option<u8> {
    let spec = action_spec("q_play")?;
    let rec = write_frame(dev, spec, &spec.fixed, None, true).await.ok()?;
    let raw = rec.get("reply_raw").and_then(|v| v.as_str())?;
    let b = unhex(raw)?;
    if b.len() >= 8 && b[3] == 0x42 {
        Some(b[6])
    } else {
        None
    }
}

/// 下发后的实况：在播第几曲（None = 没问到）、设备当前音量。
pub async fn playing_state(dev: &LightDevice) -> (Option<u8>, Option<u8>) {
    let track = query_playing_track(dev).await;
    let vol = query_volume(dev).await.ok().flatten();
    (track, vol)
}

/// 批量下发：给一批设备（不传就是全部）并发发同一帧，逐台返回结果。
/// 只允许无参数指令，带参数的按下发时的参数固定。
pub async fn send_batch(device_ids: Vec<String>, action: &str) -> Value {
    let Some(spec) = action_spec(action) else {
        return json!({ "ok": false, "error": format!("未知指令：{action}") });
    };
    if !spec.params.is_empty() || matches!(spec.shape, ArgLayout::Pairs) {
        return json!({ "ok": false, "error": "带参数的指令不支持批量下发" });
    }
    let params = resolve_params(spec, &[], "").unwrap_or_default();
    let cfg = load_config();
    let targets: Vec<LightDevice> = if device_ids.is_empty() {
        cfg.devices.clone()
    } else {
        cfg.devices
            .iter()
            .filter(|d| device_ids.iter().any(|id| id == &d.id))
            .cloned()
            .collect()
    };
    if targets.is_empty() {
        return json!({ "ok": false, "error": "没有可下发的设备" });
    }

    let mut set = tokio::task::JoinSet::new();
    // 批量「停止」顺手关掉单曲循环，否则设备还挂在循环模式上，下次一播又停不下来
    let also_unloop = spec.key == "stop";
    for dev in targets.clone() {
        let params = params.clone();
        set.spawn(async move {
            let r = send_dev(&dev, spec, &params, None).await;
            if also_unloop {
                set_single_loop(&dev, false).await;
            }
            (dev, r)
        });
    }

    let mut items = Vec::new();
    let mut ok_count = 0;
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((dev, Ok(rec))) => {
                ok_count += 1;
                items.push(json!({
                    "device_id": dev.id, "device": dev.display_name(),
                    "ok": true, "frame": rec.get("frame"),
                    "ms": rec.get("ms"), "reply": rec.get("reply"),
                }));
            }
            Ok((dev, Err(e))) => {
                items.push(json!({
                    "device_id": dev.id, "device": dev.display_name(),
                    "ok": false, "error": e,
                }));
            }
            Err(e) => items.push(json!({ "ok": false, "error": format!("任务异常：{e}") })),
        }
    }
    let total = items.len();
    json!({
        "ok": ok_count == total && total > 0,
        "action": action,
        "total": total,
        "ok_count": ok_count,
        "fail_count": total - ok_count,
        "items": items,
    })
}

// ---------------- 网段扫描：发现同网段的串口服务器 ----------------

/// 本机默认出口 IP（UDP connect 不发包，离线时返回 None）。
pub fn local_ip() -> Option<std::net::IpAddr> {
    let s = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("8.8.8.8:80").ok()?;
    s.local_addr().ok().map(|a| a.ip())
}

/// 从 IP 里取前三段，例如 `192.168.0.7` → `192.168.0`。
pub fn subnet_of(host: &str) -> Option<String> {
    let parts: Vec<&str> = host.trim().split('.').collect();
    if parts.len() == 4 && parts.iter().all(|p| p.parse::<u8>().is_ok()) {
        Some(parts[..3].join("."))
    } else {
        None
    }
}

/// 默认扫描网段：先看配置里已有设备（说明同网段），再看本机出口 IP。
pub fn default_subnet(cfg: &LightConfig) -> String {
    cfg.devices
        .iter()
        .find_map(|d| subnet_of(&d.host))
        .or_else(|| local_ip().and_then(|ip| subnet_of(&ip.to_string())))
        .unwrap_or_else(|| "192.168.0".to_string())
}

/// 并发扫一遍 /24 网段，能建立 TCP 连接的就算一台在线设备。
/// 扫描连上后立刻断开，不占设备的常连接名额。
pub async fn scan_subnet(subnet: &str, port: u16, timeout_ms: u64) -> Result<Vec<Value>, String> {
    let base = subnet.trim().trim_end_matches('.');
    let parts: Vec<&str> = base.split('.').collect();
    if parts.len() != 3 || !parts.iter().all(|p| p.parse::<u8>().is_ok()) {
        return Err("网段格式应为 192.168.0".to_string());
    }
    if port == 0 {
        return Err("端口不对".to_string());
    }
    let dur = Duration::from_millis(timeout_ms.clamp(80, 3000));

    let mut set = tokio::task::JoinSet::new();
    for i in 1..=254u16 {
        let host = format!("{base}.{i}");
        let addr = format!("{host}:{port}");
        set.spawn(async move {
            let started = Instant::now();
            match tokio::time::timeout(dur, tokio::net::TcpStream::connect(&addr)).await {
                Ok(Ok(stream)) => {
                    drop(stream); // 扫完即断，留给用户手动连
                    Some((i, host, started.elapsed().as_millis() as u64))
                }
                _ => None,
            }
        });
    }

    let mut hits: Vec<(u16, String, u64)> = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok(Some(hit)) = joined {
            hits.push(hit);
        }
    }
    hits.sort_by_key(|h| h.0);
    if hits.is_empty() {
        return Ok(Vec::new());
    }

    // 补 MAC：同网段的设备刚建过 TCP 连接，ARP 表里通常已有条目；
    // 没有的再踢一下、等一下重查（跨网段永远查不到，返回空）。
    let mut macs: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut missing: Vec<String> = Vec::new();
    for (_, host, _) in &hits {
        match arp_mac(host) {
            Some(m) => {
                macs.insert(host.clone(), m);
            }
            None => missing.push(host.clone()),
        }
    }
    if !missing.is_empty() {
        for host in &missing {
            wake_arp(host);
        }
        tokio::time::sleep(Duration::from_millis(180)).await;
        for host in &missing {
            if let Some(m) = arp_mac(host) {
                macs.insert(host.clone(), m);
            }
        }
    }

    Ok(hits
        .into_iter()
        .map(|(_, host, ms)| {
            let mac = macs.get(&host).cloned().unwrap_or_default();
            json!({ "host": host, "port": port, "ms": ms, "mac": mac })
        })
        .collect())
}

/// 读系统 ARP 表拿某个 IP 的 MAC（只有同网段的设备才有条目）。
///
/// macOS / BSD：`arp -n <ip>` → `? (192.168.0.7) at 0:1a:2b:3c:4d:5e on en0 ...`
/// Linux：`ip neigh show <ip>` → `192.168.0.7 dev eth0 lladdr 00:1a:2b:3c:4d:5e REACHABLE`
/// Windows：`arp -a <ip>` → `  192.168.0.7   aa-bb-cc-dd-ee-ff   动态`
pub fn arp_mac(ip: &str) -> Option<String> {
    let mut cmds: Vec<(&str, Vec<&str>)> = Vec::new();
    if cfg!(target_os = "windows") {
        cmds.push(("arp", vec!["-a", ip]));
    } else if cfg!(target_os = "linux") {
        cmds.push(("ip", vec!["neigh", "show", ip]));
        cmds.push(("arp", vec!["-n", ip]));
    } else {
        cmds.push(("/usr/sbin/arp", vec!["-n", ip]));
        cmds.push(("arp", vec!["-n", ip]));
    }
    for (bin, args) in cmds {
        let out = match std::process::Command::new(bin).args(&args).output() {
            Ok(o) if o.status.success() => o,
            _ => continue,
        };
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        if let Some(mac) = pick_mac(&text) {
            return Some(mac);
        }
    }
    None
}

/// 读取系统 ARP / 邻居全表，返回每行解析出的 (IP, MAC 归一化) 列表。
fn arp_table() -> Vec<(String, String)> {
    let mut cmds: Vec<(&str, Vec<&str>)> = Vec::new();
    if cfg!(target_os = "windows") {
        cmds.push(("arp", vec!["-a"]));
    } else if cfg!(target_os = "linux") {
        cmds.push(("ip", vec!["neigh"]));
        cmds.push(("arp", vec!["-n"]));
    } else {
        cmds.push(("/usr/sbin/arp", vec!["-n"]));
        cmds.push(("arp", vec!["-n"]));
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for (bin, args) in cmds {
        let Ok(o) = std::process::Command::new(bin).args(&args).output() else {
            continue;
        };
        let text = String::from_utf8_lossy(&o.stdout).to_string();
        for line in text.lines() {
            let Some(ip) = line_ipv4(line) else {
                continue;
            };
            let Some(mac) = pick_mac(line) else {
                continue;
            };
            out.push((ip, norm_mac(&mac)));
        }
        if !out.is_empty() {
            break;
        }
    }
    out
}

/// 从一行 ARP / 邻居记录里提取第一个 IPv4 地址。
fn line_ipv4(line: &str) -> Option<String> {
    for tok in line.split(|c: char| c.is_whitespace() || c == '(' || c == ')' || c == ':') {
        let t = tok.trim();
        if t.len() >= 7 && t.len() <= 15 && t.chars().filter(|c| *c == '.').count() == 3 {
            if t.parse::<std::net::Ipv4Addr>().is_ok() {
                return Some(t.to_string());
            }
        }
    }
    None
}

/// 按 MAC 反查当前所在 IP（仅同网段条目可用）；端口仍沿用设备记录。
fn mac_to_ip(mac: &str) -> Option<String> {
    let want = norm_mac(mac);
    if want.is_empty() {
        return None;
    }
    arp_table()
        .into_iter()
        .find(|(_, m)| *m == want)
        .map(|(ip, _)| ip)
}

/// 从 arp / ip neigh 的输出里挑出 `aa:bb:cc:dd:ee:ff` 形态的硬件地址。
/// Windows 的 `arp -a` 用 `aa-bb-cc-dd-ee-ff`，这里一并认。
fn pick_mac(text: &str) -> Option<String> {
    for raw in text.split(|c: char| c.is_whitespace() || c == '(' || c == ')') {
        let tok = raw.trim();
        if tok.len() < 11 || tok.len() > 20 {
            continue;
        }
        let norm = if tok.contains(':') {
            tok.to_string()
        } else if tok.contains('-') {
            tok.replace('-', ":")
        } else {
            continue;
        };
        let parts: Vec<&str> = norm.split(':').collect();
        if parts.len() != 6 {
            continue;
        }
        if !parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 2 && u8::from_str_radix(p, 16).is_ok())
        {
            continue;
        }
        let full: Vec<String> = parts
            .iter()
            .map(|p| format!("{:0>2}", p.to_lowercase()))
            .collect();
        let mac = full.join(":");
        if mac == "00:00:00:00:00:00" {
            continue;
        }
        return Some(mac);
    }
    None
}

/// 踢一下目标 IP，逼内核发一次 ARP 请求，好让 ARP 表里出现条目。
/// UDP 无连接，发不出去也不影响（跨网段时只会走网关，查不到 MAC 属正常）。
fn wake_arp(ip: &str) {
    let target: std::net::IpAddr = match ip.trim().parse() {
        Ok(x) => x,
        Err(_) => return,
    };
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
        let _ = sock.send_to(&[0u8], std::net::SocketAddr::new(target, 9));
    }
}

#[cfg(test)]
mod profile_tests {
    use super::*;

    fn prof(mac: &str, hosts: &[&str]) -> DevProfile {
        DevProfile {
            key: String::new(),
            mac: mac.to_string(),
            model: String::new(),
            name: String::new(),
            hosts: hosts.iter().map(|h| h.to_string()).collect(),
            volume: None,
            volume_lock: false,
            first_seen: 0,
            last_seen: 0,
        }
    }

    #[test]
    fn normalizes_mac_written_in_any_way() {
        for s in [
            "f4:70:0c:76:22:f6",
            "F4-70-0C-76-22-F6",
            "f4700c7622f6",
            " f4:70:0c:76:22:f6 ",
        ] {
            assert_eq!(norm_mac(s), "F4700C7622F6", "写法 {s} 没归一化");
        }
        assert_eq!(norm_mac(""), "");
    }

    #[test]
    fn matches_by_mac_even_when_ip_changed() {
        let p = prof("F4700C7622F6", &["192.168.0.7:23"]);
        // 换了 IP：MAC 还能命中
        assert!(profile_matches(&p, "F4700C7622F6", "10.0.0.9:23"));
        // 同一台、按旧地址
        assert!(profile_matches(&p, "", "192.168.0.7:23"));
        // 换了 IP 又没有 MAC：认不出来，宁可当新设备，也别把别人的档案套上去
        assert!(!profile_matches(&p, "", "10.0.0.9:23"));
        // MAC 不同就是另一台（IP 是租来的，会被 DHCP 分给别人）
        assert!(!profile_matches(
            &prof("AABBCCDDEEFF", &["1.1.1.1:23"]),
            "112233445566",
            "9.9.9.9:23"
        ));
    }
}

#[cfg(test)]
mod mac_tests {
    use super::{line_ipv4, pick_mac};

    #[test]
    fn parses_macos_arp() {
        // macOS `arp -n <ip>` 的真实输出，字节可能不带前导零
        assert_eq!(
            pick_mac("? (10.233.107.162) at be:52:7a:e7:69:19 on en0 ifscope [ethernet]")
                .as_deref(),
            Some("be:52:7a:e7:69:19")
        );
        assert_eq!(
            pick_mac("? (224.0.0.251) at 1:0:5e:0:0:fb on en0 ifscope permanent [ethernet]")
                .as_deref(),
            Some("01:00:5e:00:00:fb")
        );
        // 表里有条目但没解析出硬件地址
        assert_eq!(
            pick_mac("? (169.254.169.254) at (incomplete) on en0 [ethernet]"),
            None
        );
    }

    #[test]
    fn parses_linux_neigh() {
        assert_eq!(
            pick_mac("192.168.0.7 dev eth0 lladdr 00:1a:2b:3c:4d:5e REACHABLE").as_deref(),
            Some("00:1a:2b:3c:4d:5e")
        );
        assert_eq!(pick_mac("192.168.0.8 dev eth0  FAILED"), None);
    }

    #[test]
    fn parses_ipv4_from_arp_lines() {
        assert_eq!(
            line_ipv4("? (192.168.0.7) at 0:1a:2b:3c:4d:5e on en0").as_deref(),
            Some("192.168.0.7")
        );
        assert_eq!(
            line_ipv4("192.168.0.7 dev eth0 lladdr 00:1a:2b:3c:4d:5e REACHABLE").as_deref(),
            Some("192.168.0.7")
        );
        assert_eq!(line_ipv4("no ip here"), None);
    }
}

#[cfg(test)]
mod migrate_tests {
    use super::{
        document_matches, json, migrate, select_event_binding, BaseSyncConfig, LightConfig,
    };

    #[test]
    fn migrate_keeps_base_sync() {
        let v = json!({
            "devices": [{ "id": "d1", "name": "报警灯", "host": "192.168.0.7", "port": 23 }],
            "base_sync": {
                "enabled": true,
                "credential": "cred-1",
                "app_id": "cli_test_app",
                "credential_type": "app",
                "app_token": "tok",
                "table_id": "tbl1",
                "device_field_id": "fld1",
                "device_field_name": "灯列表"
            }
        });
        let cfg = migrate(&v);
        assert!(cfg.base_sync.enabled);
        assert_eq!(cfg.base_sync.credential, "cred-1");
        assert_eq!(cfg.base_sync.app_id, "cli_test_app");
        assert_eq!(cfg.base_sync.app_token, "tok");
        assert_eq!(cfg.base_sync.table_id, "tbl1");
        assert_eq!(cfg.base_sync.device_field_id, "fld1");
        assert_eq!(cfg.base_sync.device_field_name, "灯列表");
    }

    #[test]
    fn document_binding_requires_trigger_and_matches_event_app_and_table() {
        let binding = BaseSyncConfig {
            app_id: "cli_test_app".into(),
            credential: "deleted-old-credential".into(),
            app_token: "base_token".into(),
            table_id: "tbl_test".into(),
            device_field_id: "fldDevice".into(),
            cmd_field_id: "fldCommand".into(),
            duration_field_id: "fldDuration".into(),
            trigger_field_id: "fldTrigger".into(),
            trigger_field_name: "执行开关".into(),
            ..Default::default()
        };
        assert!(document_matches(&binding, "base_token", "tbl_test"));
        assert!(!document_matches(&binding, "base_token", "tbl_other"));

        let incomplete_new = BaseSyncConfig {
            app_id: "cli_new_app".into(),
            app_token: "base_token".into(),
            table_id: "tbl_test".into(),
            ..Default::default()
        };
        let mut cfg = LightConfig {
            base_sync: incomplete_new.clone(),
            documents: vec![binding.clone()],
            ..Default::default()
        };
        assert!(select_event_binding(&cfg, "cli_new_app", "base_token", "tbl_test").is_none());
        assert!(select_event_binding(&cfg, "cli_test_app", "base_token", "tbl_other").is_none());
        let selected = select_event_binding(&cfg, "cli_test_app", "base_token", "tbl_test").unwrap();
        assert_eq!(selected.trigger_field_id, "fldTrigger");
        assert_eq!(selected.device_field_id, "fldDevice");
        assert_eq!(selected.cmd_field_id, "fldCommand");
        assert_eq!(selected.credential, "deleted-old-credential");

        // A legacy file can have more than one saved target, with no reliable last-save marker.
        let newer = BaseSyncConfig { table_id: "tbl_new".into(), trigger_field_id: "fldNew".into(), ..binding.clone() };
        cfg.documents.push(newer.clone());
        assert!(select_event_binding(&cfg, "cli_test_app", "base_token", "tbl_test").is_none());
        assert!(select_event_binding(&cfg, "cli_test_app", "base_token", "tbl_new").is_none());
        cfg.documents = vec![newer];
        assert!(select_event_binding(&cfg, "cli_test_app", "base_token", "tbl_test").is_none());
        assert_eq!(select_event_binding(&cfg, "cli_test_app", "base_token", "tbl_new").unwrap().trigger_field_id, "fldNew");
        cfg.documents = vec![BaseSyncConfig { trigger_field_id: String::new(), ..binding }];
        assert!(select_event_binding(&cfg, "cli_test_app", "base_token", "tbl_test").is_none());
    }
}

/// 探测连通性：一次性建连后立刻断开，不影响已有连接。
pub async fn probe_target(host: &str, port: u16, timeout_ms: u64) -> Value {
    let addr = format!("{}:{}", host.trim(), port);
    let dur = Duration::from_millis(timeout_ms.clamp(200, 15000));
    let started = Instant::now();
    match tokio::time::timeout(dur, tokio::net::TcpStream::connect(&addr)).await {
        Ok(Ok(_stream)) => json!({
            "ok": true, "addr": addr, "ms": started.elapsed().as_millis()
        }),
        Ok(Err(e)) => json!({ "ok": false, "addr": addr, "error": format!("连接失败：{e}") }),
        Err(_) => json!({
            "ok": false, "addr": addr,
            "error": format!("连接超时（{}ms）", dur.as_millis())
        }),
    }
}

// ---------------- GDGJ 四段式指令解析 ----------------

/// 设备指令：`GDGJ-设备名-类型-指令`。
///
/// - 第 2 段：设备名，与配置里的设备名**精确匹配**；
/// - 第 3 段：类型，`灯光` 或 `曲目`；
/// - 第 4 段：指令——灯光为 `爆闪 / 慢闪 / 常亮 / 熄灭`；曲目为第几首，**默认循环播放**。
///
/// 例：`GDGJ-报警2-曲目-1` = 报警2 循环播放第 1 首；`GDGJ-报警2-灯光-爆闪` = 报警2 爆闪。
#[derive(Clone, Debug, PartialEq)]
pub enum GdgjTarget {
    /// 灯光指令：动作 key（flash / slow / on / off）。
    Light(&'static str),
    /// 曲目指令：曲目号，循环播放。
    Track(u32),
}

#[derive(Clone, Debug, PartialEq)]
pub struct GdgjCmd {
    /// 第 2 段：设备名。
    pub device: String,
    pub target: GdgjTarget,
}

impl GdgjCmd {
    /// 曲目号（灯光指令为 None）。
    pub fn track(&self) -> Option<u32> {
        match self.target {
            GdgjTarget::Track(t) => Some(t),
            GdgjTarget::Light(_) => None,
        }
    }
}

/// 按指令分隔符把 `GDGJ` 之后的内容切成段：`- _ － — / ／ 空格 Tab`。
fn gdgj_segments(rest: &str) -> Vec<String> {
    rest.split(|c: char| {
        matches!(
            c,
            '-' | '_' | '－' | '—' | '/' | '／' | ' ' | '\t' | ',' | '，' | '、' | ':' | '：'
        )
    })
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty())
    .collect()
}

/// 灯光动作词 → 动作 key。
fn light_action(word: &str) -> Option<&'static str> {
    match word {
        "爆闪" => Some("flash"),
        "慢闪" => Some("slow"),
        "常亮" => Some("on"),
        "熄灭" => Some("off"),
        _ => None,
    }
}

/// 严格版解析：失败时给出人话原因，供接口直接显示。
///
/// 格式：`GDGJ-设备名-类型-指令`。类型 `灯光` 后接 爆闪/慢闪/常亮/熄灭；
/// 类型 `曲目` 后接曲目号（1-3000），默认循环播放。
pub fn parse_gdgj_detail(text: &str) -> Result<GdgjCmd, String> {
    let up = text.to_ascii_uppercase();
    let Some(at) = up.find("GDGJ") else {
        return Err("没找到 GDGJ 指令".to_string());
    };
    let seg = gdgj_segments(&text[at + 4..]);
    // 类型段（灯光/曲目）可能落在第 2 段之后：设备名本身可含空格或其它分隔符。
    // 先定位类型段，其之前的所有段合并为设备名，避免设备名里的空格把段切错位。
    let Some(k) = seg.iter().position(|s| s == "灯光" || s == "曲目") else {
        return Err("格式应为 GDGJ-设备名-类型-指令，如 GDGJ-报警2-曲目-1".to_string());
    };
    if k == 0 || k + 1 >= seg.len() {
        return Err("格式应为 GDGJ-设备名-类型-指令，如 GDGJ-报警2-曲目-1".to_string());
    }
    let device = seg[..k].join(" ");
    let (kind, action) = (seg[k].clone(), seg[k + 1].clone());
    match kind.as_str() {
        "灯光" => {
            let Some(a) = light_action(&action) else {
                return Err("灯光指令只能是 爆闪 / 慢闪 / 常亮 / 熄灭".to_string());
            };
            Ok(GdgjCmd {
                device,
                target: GdgjTarget::Light(a),
            })
        }
        "曲目" => {
            let track: u32 = action
                .parse()
                .map_err(|_| format!("曲目要写数字，收到「{action}」"))?;
            if !(1..=3000).contains(&track) {
                return Err(format!("曲目 {track} 超出 1-3000"));
            }
            Ok(GdgjCmd {
                device,
                target: GdgjTarget::Track(track),
            })
        }
        other => Err(format!("指令类型只能是 灯光 或 曲目，收到「{other}」")),
    }
}

/// 宽松版：只判能不能用（仅单测用），需要原因就用 `parse_gdgj_detail`。
#[cfg(test)]
pub fn parse_gdgj(text: &str) -> Option<GdgjCmd> {
    parse_gdgj_detail(text).ok()
}

/// GDGJ 指令 → (指令 key, 组合播放参数)。灯光直通对应动作；曲目固定循环播放。
pub fn gdgj_action(cmd: &GdgjCmd) -> Result<(&'static str, String), String> {
    match cmd.target {
        GdgjTarget::Light(a) => Ok((a, String::new())),
        GdgjTarget::Track(_) => Ok(("loop_track", String::new())),
    }
}

fn match_action(text: &str) -> Option<&'static str> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    let hit = |keys: &[&str]| keys.iter().any(|k| t.contains(k));
    if hit(&["熄灭", "关灯", "解除", "取消报警"]) {
        return Some("off");
    }
    if hit(&["爆闪", "紧急"]) {
        return Some("flash");
    }
    if hit(&["慢闪", "提醒"]) {
        return Some("slow");
    }
    // 「停止」单独两个字也要认：现场发的最多的就是它，早先只认「停止播放」导致发了没反应
    if hit(&[
        "停止播放",
        "停播",
        "停止播报",
        "停止声音",
        "停止播报声音",
        "停止",
        "停一下",
        "先停",
        "别响",
        "别播了",
    ]) {
        return Some("stop");
    }
    if hit(&["暂停"]) {
        return Some("pause");
    }
    if hit(&["继续播放", "恢复播放"]) {
        return Some("play");
    }
    if hit(&["下一首", "下一个"]) {
        return Some("next");
    }
    if hit(&["上一首", "上一个"]) {
        return Some("prev");
    }
    if hit(&["常亮", "开灯", "报警", "亮灯"]) {
        return Some("on");
    }
    None
}

// ---------------- 多维表格记录变更驱动 ----------------

pub fn credential_app_id(cred: &str) -> Option<String> {
    crate::credentials::saved_brief()
        .into_iter()
        .find(|x| x.0 == cred)
        .map(|x| x.2)
}

pub(crate) fn binding_fields_ready(b: &BaseSyncConfig) -> bool {
    use crate::modules::light_base_sync::{COMMAND_COLUMN, DEVICE_COLUMN, DURATION_COLUMN};
    let trigger = b.trigger_field_name.trim();
    !b.trigger_field_id.trim().is_empty() && !trigger.is_empty()
        && ![DEVICE_COLUMN, COMMAND_COLUMN, DURATION_COLUMN].contains(&trigger)
}

/// 设备 → 到期自动关闭任务句柄：重新开启或手动关闭时取消旧计时。
pub(crate) struct BaseTimerEntry {
    deadline: Instant,
    /// 到期的墙钟时间（毫秒），用于落盘与重启恢复。
    deadline_ms: i64,
    action: String,
    close_action: String,
    duration_secs: u64,
    handle: tokio::task::JoinHandle<()>,
}

pub fn base_timers() -> &'static Mutex<HashMap<String, BaseTimerEntry>> {
    static C: OnceLock<Mutex<HashMap<String, BaseTimerEntry>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 落盘的定时关闭数据（`.platform_data/light_timers.json`）：
/// 设备、原动作、关闭动作、持续时间、到期墙钟时间。本地保存，服务重启后据此恢复。
#[derive(Serialize, Deserialize)]
struct BaseTimerPersist {
    device_id: String,
    action: String,
    close_action: String,
    duration_secs: u64,
    created_ms: i64,
    deadline_ms: i64,
}

fn timers_path() -> PathBuf {
    data_dir().join("light_timers.json")
}

/// 把当前未触发的定时任务（含持续时间数据）写入本地文件。
fn persist_base_timers() {
    let list: Vec<BaseTimerPersist> = match base_timers().lock() {
        Ok(t) => t
            .iter()
            .map(|(id, e)| BaseTimerPersist {
                device_id: id.clone(),
                action: e.action.clone(),
                close_action: e.close_action.clone(),
                duration_secs: e.duration_secs,
                created_ms: chrono::Utc::now().timestamp_millis(),
                deadline_ms: e.deadline_ms,
            })
            .collect(),
        Err(_) => return,
    };
    if let Ok(text) = serde_json::to_string_pretty(&list) {
        let _ = std::fs::write(timers_path(), text);
    }
}

/// 到点执行关闭：灯光 off / 曲目 stop，执行后清掉本地计时数据并落盘。
fn spawn_close_task(
    id: String,
    close_action: String,
    duration_secs: u64,
    wait: Duration,
    resumed: bool,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        tokio::time::sleep(wait).await;
        let text = if resumed {
            format!("服务重启后补执行：持续 {duration_secs} 秒已到期，自动关闭")
        } else {
            format!("持续 {duration_secs} 秒到期，自动关闭")
        };
        let ctx = TriggerCtx {
            text,
            ..Default::default()
        };
        let _ = send_action(Some(&id), &close_action, &[], "", Some(ctx)).await;
        if let Ok(mut t) = base_timers().lock() {
            t.remove(&id);
        }
        persist_base_timers();
    })
}

/// 取消某设备尚未到期的定时关闭任务，并同步更新本地保存的数据。
pub fn cancel_base_timer(device_id: &str) {
    if let Ok(mut t) = base_timers().lock() {
        if let Some(e) = t.remove(device_id) {
            e.handle.abort();
        }
    }
    persist_base_timers();
}

/// 灯光类开启动作（爆闪 / 慢闪 / 常亮）。
fn is_light_action(action: &str) -> bool {
    matches!(action, "flash" | "slow" | "on")
}

/// 开启后登记到期关闭任务：灯光类到期关灯(off)，曲目 / 播放类到期停止(stop)。
/// 同一设备尚未到期时再次收到指令，新持续时间在「剩余时长」基础上累加，而非重新计满。
/// 持续时间与到期时间同步落盘（`.platform_data/light_timers.json`），服务重启后仍可恢复执行。
pub fn schedule_base_timer(device_id: &str, action: &str, secs: u64) {
    if secs == 0 || device_id.trim().is_empty() {
        return;
    }
    let close_action = if is_light_action(action) {
        "off"
    } else {
        "stop"
    }
    .to_string();
    let id = device_id.to_string();
    let now = Instant::now();
    // 读取旧任务剩余时长（已到期则按 0 计），本次持续时间叠加到剩余之上。
    let remaining = match base_timers().lock() {
        Ok(t) => t
            .get(&id)
            .map(|e| e.deadline.saturating_duration_since(now))
            .unwrap_or(Duration::from_secs(0)),
        Err(_) => Duration::from_secs(0),
    };
    let wait = remaining + Duration::from_secs(secs);
    let deadline = now + wait;
    let deadline_ms = chrono::Utc::now().timestamp_millis() + wait.as_millis() as i64;
    cancel_base_timer(&id);
    let handle = spawn_close_task(id.clone(), close_action.clone(), secs, wait, false);
    if let Ok(mut t) = base_timers().lock() {
        t.insert(
            id,
            BaseTimerEntry {
                deadline,
                deadline_ms,
                action: action.to_string(),
                close_action,
                duration_secs: secs,
                handle,
            },
        );
    }
    persist_base_timers();
}

/// 服务启动时恢复本地保存的持续时间任务：
/// 未到期的按剩余时间重新计时；已经到时间的立即补执行停止（灯光→熄灭，曲目→停止）。
pub fn restore_base_timers() {
    let text = std::fs::read_to_string(timers_path()).unwrap_or_default();
    if text.trim().is_empty() {
        return;
    }
    let list: Vec<BaseTimerPersist> = serde_json::from_str(&text).unwrap_or_default();
    if list.is_empty() {
        return;
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    for e in list {
        if e.device_id.trim().is_empty() {
            continue;
        }
        let id = e.device_id.clone();
        let remaining_ms = e.deadline_ms - now_ms;
        if remaining_ms <= 0 {
            // 停机期间已经到点：启动后立即补执行停止，句柄不登记（执行完自行清盘）
            let handle = spawn_close_task(
                id,
                e.close_action.clone(),
                e.duration_secs,
                Duration::from_millis(0),
                true,
            );
            drop(handle);
            continue;
        }
        let wait = Duration::from_millis(remaining_ms as u64);
        let handle = spawn_close_task(
            id.clone(),
            e.close_action.clone(),
            e.duration_secs,
            wait,
            false,
        );
        if let Ok(mut t) = base_timers().lock() {
            t.insert(
                id,
                BaseTimerEntry {
                    deadline: Instant::now() + wait,
                    deadline_ms: e.deadline_ms,
                    action: e.action.clone(),
                    close_action: e.close_action.clone(),
                    duration_secs: e.duration_secs,
                    handle,
                },
            );
        }
    }
    persist_base_timers();
}

/// 从文本里提取首个 1-3000 的曲目号。
fn track_number(text: &str) -> Option<u32> {
    let mut digits = String::new();
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            digits.push(ch);
        } else if !digits.is_empty() {
            break;
        }
    }
    let n: u32 = digits.parse().ok()?;
    (1..=3000).contains(&n).then_some(n)
}

/// 指令字段文本解析：先认灯光词，再认曲目号（循环播放）。返回 `(action, params)`。
pub fn resolve_base_cmd(text: &str) -> Option<(&'static str, Vec<u32>)> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    if let Some(a) = match_action(t) {
        return Some((a, Vec::new()));
    }
    track_number(t).map(|n| ("loop_track", vec![n]))
}

/// 解析事件操作人：飞书 `operator_id` 可能是对象（open_id / union_id / user_id），也可能直接是字符串。
fn operator_text(operator: &Value) -> String {
    if let Some(s) = operator.as_str() {
        return s.trim().to_string();
    }
    operator
        .get("open_id")
        .and_then(|v| v.as_str())
        .or_else(|| operator.get("union_id").and_then(|v| v.as_str()))
        .or_else(|| operator.get("user_id").and_then(|v| v.as_str()))
        .unwrap_or("")
        .trim()
        .to_string()
}

/// 核对推送所属的多维表格（或对应 Wiki 节点）和数据表。App ID 由下发入口另行核对。
fn document_matches(b: &BaseSyncConfig, file_token: &str, table_id: &str) -> bool {
    if b.app_token.trim().is_empty()
        || b.table_id.trim().is_empty()
        || b.table_id.trim() != table_id
    {
        return false;
    }
    file_token == b.app_token.trim()
        || (!b.wiki_token.trim().is_empty() && file_token == b.wiki_token.trim())
}

/// 独立保存的运行时文档绑定。base_sync 仅是初始化表单，不参与推送识别和事件下发。
fn all_documents(cfg: &LightConfig) -> Vec<&BaseSyncConfig> {
    cfg.documents.iter().collect()
}

/// 自动下发只使用唯一已确认的绑定。旧文件若有多个绑定，无法判断最后保存的是哪个，
/// 必须由用户重新保存；不按事件内容从历史配置中挑一个，也不回退到草稿。
pub(crate) fn active_base_binding(cfg: &LightConfig) -> Option<&BaseSyncConfig> {
    let [b] = cfg.documents.as_slice() else { return None; };
    (!b.app_id.trim().is_empty() && !b.app_token.trim().is_empty() && !b.table_id.trim().is_empty()
        && binding_fields_ready(b)).then_some(b)
}

fn select_event_binding(
    cfg: &LightConfig,
    app_id: &str,
    file_token: &str,
    table_id: &str,
) -> Option<BaseSyncConfig> {
    let b = active_base_binding(cfg)?;
    (b.app_id == app_id && document_matches(b, file_token, table_id)).then(|| b.clone())
}

/// 仅使用该应用、文档与表已确认保存的映射；不从未配置的同名列推断设备动作。
pub fn on_base_record(app_id: &str, payload: &Value) {
    let app_id = app_id.trim();
    if app_id.is_empty()
        || !crate::credentials::saved_brief()
            .iter()
            .any(|(_, _, saved_app_id)| saved_app_id == app_id)
    {
        return;
    }
    let cfg = load_config();
    let ev = payload.get("event").cloned().unwrap_or(Value::Null);
    let file_token = ev.get("file_token").and_then(|v| v.as_str()).unwrap_or("");
    let table_id = ev.get("table_id").and_then(|v| v.as_str()).unwrap_or("");
    let Some(binding) = select_event_binding(&cfg, app_id, file_token, table_id) else { return; };
    let event_app_id = app_id.to_string();
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let payload = payload.clone();
        handle.spawn(async move {
            if let Err(error) =
                crate::modules::light_base_sync::apply_base_event(&binding, &payload, &event_app_id).await
            {
                log_base("", "", "事件处理失败", &error, "", "", &binding);
            }
        });
    }
}

/// 区域判定事件入口：判定与回写联动已移除，归属匹配后也不回拉、不判定、不产生记录流水。
pub fn on_region_record(app_id: &str, payload: &Value) {
    let cfg = load_config();
    let r = &cfg.region_sync;
    if r.app_token.trim().is_empty() {
        return;
    }
    let ev = payload.get("event").cloned().unwrap_or(Value::Null);
    if ev.get("file_token").and_then(|v| v.as_str()).unwrap_or("") != r.app_token.trim() {
        return;
    }
    // 区域绑定与事件来源也统一按 App ID 核对。
    let want = if r.app_id.trim().is_empty() {
        credential_app_id(&r.credential).unwrap_or_default()
    } else {
        r.app_id.trim().to_string()
    };
    if want.is_empty() || want != app_id.trim() {
        return;
    }
}

/// 指定文档绑定的来源类型。
pub fn base_type_name(binding: &BaseSyncConfig) -> &'static str {
    if binding.wiki_token.trim().is_empty() {
        "云盘"
    } else {
        "知识库"
    }
}

/// 记录一条来自多维表格的下发/未下发流水，供面板「下发记录」排查。
pub fn log_base(
    device: &str,
    hit: &str,
    note: &str,
    why: &str,
    text: &str,
    duration: &str,
    binding: &BaseSyncConfig,
) {
    let base_type = base_type_name(binding);
    log_entry(&json!({
        "time": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        "t": chrono::Utc::now().timestamp_millis(),
        "device_id": "",
        "device": device,
        "addr": "",
        "action": "",
        "name": "多维表格",
        "cmd": "",
        "frame": "",
        "ok": true,
        "note": note,
        "error": why,
        "text": text,
        "hit": hit,
        "source": "base",
        "base_type": base_type,
        "ms": 0,
        "duration": duration,
    }));
}

pub struct LightModule;

impl LightModule {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl WorkModule for LightModule {
    fn meta(&self) -> ModuleMeta {
        let cfg = load_config();
        let left = match cfg.devices.len() {
            0 => "未添加设备".to_string(),
            1 => cfg.devices[0].addr(),
            n => format!("{n} 台设备"),
        };
        ModuleMeta {
            key: "light".to_string(),
            title: "飞书灯控".to_string(),
            description:
                "多台串口服务器常连接管理，YX02S 全量指令（37 条）单发下发，查询带回包解析。"
                    .to_string(),
            icon: "bolt".to_string(),
            version: "1.3".to_string(),
            inputs: Vec::new(),
            has_demo: true,
            subtitle: Some("Feishu Light Control".to_string()),
            category: Some("运维告警".to_string()),
            icon_bg: Some("orange".to_string()),
            meta_left: Some(left),
            meta_right: Some("YX02S · RS485".to_string()),
            status_dot: Some(true),
        }
    }

    async fn run(&self, input: Value, _ctx: &ModuleContext) -> Result<Value, ModuleError> {
        let action = input
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if action.is_empty() {
            return Err(ModuleError::InvalidInput("缺少 action".to_string()));
        }
        let device_id = input.get("device_id").and_then(|v| v.as_str());
        let Some(spec) = action_spec(&action) else {
            return Err(ModuleError::InvalidInput(format!("未知指令：{action}")));
        };
        let (values, pairs) = read_values(spec, &input);
        send_action(device_id, &action, &values, &pairs, None)
            .await
            .map_err(ModuleError::Network)
    }
}

#[cfg(test)]
mod gdgj_tests {
    use super::{gdgj_action, parse_gdgj, parse_gdgj_detail, GdgjCmd, GdgjTarget};

    #[test]
    fn parses_track_command() {
        let c = parse_gdgj("GDGJ-报警2-曲目-1").unwrap();
        assert_eq!(c.device, "报警2");
        assert_eq!(c.target, GdgjTarget::Track(1));
        // 大小写、下划线、空格、@ 前缀都能认；后面带人话不读歪
        assert_eq!(
            parse_gdgj("@_user_1 gdgj_报警2_曲目_7").unwrap().target,
            GdgjTarget::Track(7)
        );
        assert_eq!(
            parse_gdgj("GDGJ 报警2 曲目 12 请播放").unwrap().target,
            GdgjTarget::Track(12)
        );
        assert_eq!(
            parse_gdgj("GDGJ-报警2-曲目-5，谢谢").unwrap().target,
            GdgjTarget::Track(5)
        );
        // 设备名本身含空格：类型段之前的段合并为设备名，不错位到「5楼」。
        let c = parse_gdgj("GDGJ-报警灯 5楼-曲目-1").unwrap();
        assert_eq!(c.device, "报警灯 5楼");
        assert_eq!(c.target, GdgjTarget::Track(1));
    }

    #[test]
    fn parses_light_command() {
        let cases = [
            ("爆闪", "flash"),
            ("慢闪", "slow"),
            ("常亮", "on"),
            ("熄灭", "off"),
        ];
        for (word, key) in cases {
            let text = format!("GDGJ-报警2-灯光-{word}");
            let c = parse_gdgj(&text).unwrap();
            assert_eq!(c.device, "报警2");
            assert_eq!(c.target, GdgjTarget::Light(key));
        }
    }

    #[test]
    fn rejects_bad_input() {
        assert_eq!(parse_gdgj("没有指令"), None);
        assert_eq!(parse_gdgj("GDGJ"), None);
        // 旧的数字格式不再兼容：段里没有设备名/类型，直接拒
        assert_eq!(parse_gdgj("GDGJ-1"), None);
        assert_eq!(parse_gdgj("GDGJ-2-1"), None);
        // 类型非法
        assert!(parse_gdgj_detail("GDGJ-报警2-声音-1").is_err());
        // 灯光指令非法
        assert!(parse_gdgj_detail("GDGJ-报警2-灯光-旋转").is_err());
        // 曲目不是数字
        assert!(parse_gdgj_detail("GDGJ-报警2-曲目-abc").is_err());
        // 曲目超范围
        assert_eq!(parse_gdgj("GDGJ-报警2-曲目-0"), None);
        assert_eq!(parse_gdgj("GDGJ-报警2-曲目-3001"), None);
    }

    #[test]
    fn action_mapping() {
        // 曲目固定循环
        for t in [1u32, 2, 3, 300] {
            let c = GdgjCmd {
                device: "d".into(),
                target: GdgjTarget::Track(t),
            };
            assert_eq!(gdgj_action(&c).unwrap(), ("loop_track", String::new()));
        }
        // 灯光直通对应动作
        for key in ["flash", "slow", "on", "off"] {
            let c = GdgjCmd {
                device: "d".into(),
                target: GdgjTarget::Light(key),
            };
            assert_eq!(gdgj_action(&c).unwrap(), (key, String::new()));
        }
    }
}

#[cfg(test)]
mod base_field_tests {
    use super::resolve_base_cmd;

    #[test]
    fn cmd_light_words_resolve() {
        assert_eq!(resolve_base_cmd("爆闪"), Some(("flash", vec![])));
        assert_eq!(resolve_base_cmd("慢闪"), Some(("slow", vec![])));
        assert_eq!(resolve_base_cmd("常亮"), Some(("on", vec![])));
        assert_eq!(resolve_base_cmd("熄灭"), Some(("off", vec![])));
    }

    #[test]
    fn cmd_track_number_resolves_loop() {
        assert_eq!(resolve_base_cmd("第 3 首"), Some(("loop_track", vec![3])));
        assert_eq!(resolve_base_cmd("12"), Some(("loop_track", vec![12])));
        assert_eq!(resolve_base_cmd("曲目 5"), Some(("loop_track", vec![5])));
    }

    #[test]
    fn cmd_unknown_or_out_of_range_ignored() {
        assert_eq!(resolve_base_cmd(""), None);
        assert_eq!(resolve_base_cmd("今天天气不错"), None);
        assert_eq!(resolve_base_cmd("0"), None);
        assert_eq!(resolve_base_cmd("3001"), None);
    }
}
