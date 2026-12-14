//! 飞书灯控：把 YX02S 声光报警器的指令帧写给 USR-K6 串口服务器。
//!
//! 每台设备对应一条常连接（程序作 TCP Client，K6 作 TCP Server）。可以新建连接、
//! 断开连接、按连接下发单条指令，也可以一次批量下发到多台；删除设备前必须先断开。
//! 协议与校验见 ARCHITECTURE.md「飞书灯控」一节。

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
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

/// 灯控配置（落 `.platform_data/light_config.json`）。
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct LightConfig {
    #[serde(default)]
    pub devices: Vec<LightDevice>,
    /// 消息触发开关。
    #[serde(default)]
    pub feishu_enabled: bool,
    /// 兼容旧版群白名单（界面上已不维护，留空=不限）。
    #[serde(default)]
    pub allow_chats: String,
    /// 消息触发绑定的应用 AppID 列表：这些应用的长连接收到消息都会下发。
    #[serde(default)]
    pub trigger_app_ids: Vec<String>,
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
            feishu_enabled: false,
            allow_chats: String::new(),
            trigger_app_ids: Vec::new(),
        }
    }
}

/// 生成设备 id（毫秒时间戳 + 递增序）。
pub fn new_id() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("d{}", (chrono::Utc::now().timestamp_millis() as u64) * 100 + n % 100)
}

/// 读取绑定的应用列表：优先新字段 `trigger_app_ids`，旧配置的单值 `trigger_app_id` 自动折成一条。
fn read_trigger_ids(v: &Value) -> Vec<String> {
    let mut out: Vec<String> = match v.get("trigger_app_ids").and_then(|x| x.as_array()) {
        Some(arr) => arr
            .iter()
            .filter_map(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        None => {
            let one = v
                .get("trigger_app_id")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if one.is_empty() {
                Vec::new()
            } else {
                vec![one]
            }
        }
    };
    // 去重（保持原顺序）
    let mut seen = std::collections::HashSet::new();
    out.retain(|x| seen.insert(x.clone()));
    out
}

/// 兼容旧版「单设备扁平配置」：有 host 字段就折成一条设备。
fn migrate(v: &Value) -> LightConfig {
    let feishu_enabled = v
        .get("feishu_enabled")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    let allow_chats = v
        .get("allow_chats")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let trigger_app_ids = read_trigger_ids(v);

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
            feishu_enabled,
            allow_chats,
            trigger_app_ids,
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
                auto_off_secs: v
                    .get("auto_off_secs")
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0),
                mac: String::new(),
                model: String::new(),
                volume: None,
                volume_lock: false,
            }],
            feishu_enabled,
            allow_chats,
            trigger_app_ids,
        };
    }

    LightConfig::with_default_device()
}

pub fn load_config() -> LightConfig {
    let Ok(text) = std::fs::read_to_string(config_path()) else {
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
    let text = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(config_path(), text).map_err(|e| format!("写入配置失败：{e}"))?;
    let _ = crate::credentials::restrict(&config_path());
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

const P_FOLDER: ParamSpec = ParamSpec { key: "folder", label: "文件夹", min: 1, max: 99, default: 1 };
const P_TRACK255: ParamSpec = ParamSpec { key: "track", label: "曲目", min: 1, max: 255, default: 1 };
const P_TRACK3000: ParamSpec = ParamSpec { key: "track", label: "曲目", min: 1, max: 3000, default: 1 };
const P_VOL: ParamSpec = ParamSpec { key: "vol", label: "音量", min: 0, max: 30, default: 30 };
const P_BAUD: ParamSpec = ParamSpec { key: "code", label: "波特率代号", min: 1, max: 9, default: 1 };
const P_ADDR: ParamSpec = ParamSpec { key: "addr", label: "地址", min: 1, max: 247, default: 1 };

/// 说明书 3.2 串口指令表全量。group：light 灯光 / play 播放 / media 指定内容 /
/// setting 设置 / query 查询。
pub const ACTIONS: &[ActionSpec] = &[
    // ---- 灯光（0xC2，只动警灯，不影响播放）----
    ActionSpec { key: "flash", name: "爆闪", group: "light", desc: "警灯爆闪", cmd: CMD_LIGHT, feedback: Some(0x00), fixed: &[0x00, 0x03], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "slow", name: "慢闪", group: "light", desc: "警灯慢闪", cmd: CMD_LIGHT, feedback: Some(0x00), fixed: &[0x00, 0x04], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "on", name: "常亮", group: "light", desc: "警灯常亮", cmd: CMD_LIGHT, feedback: Some(0x00), fixed: &[0x00, 0x05], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "off", name: "熄灭", group: "light", desc: "关闭警灯", cmd: CMD_LIGHT, feedback: Some(0x00), fixed: &[0x00, 0x06], shape: ArgLayout::None, params: &[] },
    // ---- 播放 ----
    ActionSpec { key: "play", name: "继续播放", group: "play", desc: "0x0D", cmd: 0x0D, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "pause", name: "暂停", group: "play", desc: "0x0E", cmd: 0x0E, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "stop", name: "停止", group: "play", desc: "0x16 同时关灯", cmd: 0x16, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "prev", name: "上一首", group: "play", desc: "0x02", cmd: 0x02, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "next", name: "下一首", group: "play", desc: "0x01", cmd: 0x01, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "random", name: "随机播放", group: "play", desc: "0x18", cmd: 0x18, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "loop_all_on", name: "全部循环开", group: "play", desc: "0x11 参数 01", cmd: 0x11, feedback: Some(0x00), fixed: &[0x00, 0x01], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "loop_all_off", name: "全部循环关", group: "play", desc: "0x11 参数 00", cmd: 0x11, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "single_loop_on", name: "单曲循环开", group: "play", desc: "0x19 参数 00", cmd: 0x19, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "single_loop_off", name: "单曲循环关", group: "play", desc: "0x19 参数 01", cmd: 0x19, feedback: Some(0x00), fixed: &[0x00, 0x01], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "dev_flash", name: "选中 FLASH", group: "play", desc: "0x09 指定播放设备", cmd: 0x09, feedback: Some(0x00), fixed: &[0x00, 0x04], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "reset", name: "设备复位", group: "play", desc: "0x0C 芯片复位", cmd: 0x0C, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    // ---- 指定内容 ----
    ActionSpec { key: "play_folder", name: "文件夹曲目", group: "media", desc: "0x0F 指定文件夹文件名播放", cmd: 0x0F, feedback: Some(0x00), fixed: &[], shape: ArgLayout::FolderTrack, params: &[P_FOLDER, P_TRACK255] },
    ActionSpec { key: "loop_folder_file", name: "文件夹曲目循环", group: "media", desc: "0x10 指定文件夹文件名循环", cmd: 0x10, feedback: Some(0x00), fixed: &[], shape: ArgLayout::FolderTrack, params: &[P_FOLDER, P_TRACK255] },
    ActionSpec { key: "play_track", name: "指定曲目", group: "media", desc: "0x03 按物理顺序播放", cmd: 0x03, feedback: Some(0x00), fixed: &[], shape: ArgLayout::Byte16, params: &[P_TRACK3000] },
    ActionSpec { key: "loop_track", name: "指定曲目循环", group: "media", desc: "0x08 循环播放指定曲目", cmd: 0x08, feedback: Some(0x00), fixed: &[], shape: ArgLayout::OneByte { pre: 0x00 }, params: &[P_TRACK255] },
    ActionSpec { key: "loop_folder", name: "指定文件夹循环", group: "media", desc: "0x17 文件夹整体循环", cmd: 0x17, feedback: Some(0x00), fixed: &[], shape: ArgLayout::OneByte { pre: 0x00 }, params: &[P_FOLDER] },
    ActionSpec { key: "advert", name: "插播", group: "media", desc: "0x25 ADVERT1-9 文件夹插播", cmd: 0x25, feedback: Some(0x00), fixed: &[], shape: ArgLayout::FolderTrack, params: &[ParamSpec { key: "folder", label: "文件夹", min: 1, max: 9, default: 1 }, P_TRACK255] },
    ActionSpec { key: "combo_play", name: "组合播放", group: "media", desc: "0x21 多段依次播放，最多 30 段", cmd: 0x21, feedback: None, fixed: &[], shape: ArgLayout::Pairs, params: &[] },
    // ---- 设置 ----
    ActionSpec { key: "vol_up", name: "音量 +", group: "setting", desc: "0x04", cmd: 0x04, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "vol_down", name: "音量 −", group: "setting", desc: "0x05", cmd: 0x05, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "set_vol", name: "设定音量", group: "setting", desc: "0x06 0-30 级", cmd: 0x06, feedback: Some(0x00), fixed: &[], shape: ArgLayout::OneByte { pre: 0x00 }, params: &[P_VOL] },
    ActionSpec { key: "set_baud", name: "设定波特率", group: "setting", desc: "0x0B 1=9600 2=19200 3=38400 4=57600 5=115200 6=256000 7=35250 9=4800", cmd: 0x0B, feedback: Some(0x00), fixed: &[], shape: ArgLayout::OneByte { pre: 0x00 }, params: &[P_BAUD] },
    ActionSpec { key: "set_addr", name: "设定地址", group: "setting", desc: "0xC0 1-247，立即生效并记忆", cmd: 0xC0, feedback: Some(0x00), fixed: &[], shape: ArgLayout::OneByte { pre: 0x00 }, params: &[P_ADDR] },
    // ---- 查询 ----
    ActionSpec { key: "query", name: "声光状态", group: "query", desc: "0x70 播报曲目 + 灯状态", cmd: CMD_QUERY, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "q_online", name: "在线设备", group: "query", desc: "0x3F FLASH 是否在线", cmd: 0x3F, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "q_play", name: "播放状态", group: "query", desc: "0x42 播放/暂停/停止", cmd: 0x42, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "q_vol", name: "当前音量", group: "query", desc: "0x43", cmd: 0x43, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "q_files", name: "文件总数", group: "query", desc: "0x49 FLASH 文件数", cmd: 0x49, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "q_track", name: "当前曲目", group: "query", desc: "0x4D 物理顺序", cmd: 0x4D, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "q_folder_files", name: "文件夹曲目数", group: "query", desc: "0x4E", cmd: 0x4E, feedback: Some(0x00), fixed: &[0x00, 0x01], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "q_total_folders", name: "文件夹总数", group: "query", desc: "0x4F", cmd: 0x4F, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
    ActionSpec { key: "q_version", name: "软件版本", group: "query", desc: "0xFE", cmd: 0xFE, feedback: Some(0x00), fixed: &[0x00, 0x00], shape: ArgLayout::None, params: &[] },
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


/// 消息触发的上下文：消息原文与命中的动作，跟着下发记录一起落盘，方便对着记录核对。
#[derive(Clone, Default)]
pub struct TriggerCtx {
    pub text: String,
    pub hit: String,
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

/// 消息触发收到消息但没执行时也留一条记录：原文照录，说明为什么没下发。
fn log_recv(text: &str, hit: &str, note: &str, why: &str) {
    log_entry(&json!({
        "time": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        "t": chrono::Utc::now().timestamp_millis(),
        "device_id": "",
        "device": "",
        "addr": "",
        "action": "",
        "name": "收到消息",
        "cmd": "",
        "frame": "",
        "ok": true,
        "note": note,
        "error": why,
        "text": text,
        "hit": hit,
        "source": "message",
        "ms": 0,
    }));
}

/// 最近的指令记录（最新的在前），可按设备过滤。
pub fn recent_logs(limit: usize, device_id: Option<&str>) -> Vec<Value> {
    let Ok(text) = std::fs::read_to_string(log_path()) else {
        return Vec::new();
    };
    let want = device_id.unwrap_or("").trim().to_string();
    let mut out: Vec<Value> = text
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| {
            want.is_empty() || v.get("device_id").and_then(|x| x.as_str()) == Some(want.as_str())
        })
        .take(limit)
        .collect();
    out.reverse();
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
    Ok(json!({ "ok": true, "addr": addr, "since": since }))
}

/// 断开连接：发 FIN 关闭 socket 并从池子里摘掉。
pub async fn disconnect_device(id: &str) -> Result<Value, String> {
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
            log_fail(dev, spec.key, name, &frame, &msg, started.elapsed().as_millis());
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
        // 消息触发的下发：把消息原文和命中的指令一起记进这一行，方便对着记录核对
        if let Some(c) = ctx.as_ref() {
            rec["source"] = json!("message");
            rec["text"] = json!(c.text);
            rec["hit"] = json!(c.hit);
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
            if let Some(n) = raw
                .get(p.key)
                .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())))
            {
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
/// `ctx` 只在消息触发时传，会把消息原文一起写进下发记录。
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
    let key = if on { "single_loop_on" } else { "single_loop_off" };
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
        if !parts.iter().all(|p| !p.is_empty() && p.len() <= 2 && u8::from_str_radix(p, 16).is_ok()) {
            continue;
        }
        let full: Vec<String> = parts.iter().map(|p| format!("{:0>2}", p.to_lowercase())).collect();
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
        assert!(!profile_matches(&prof("AABBCCDDEEFF", &["1.1.1.1:23"]), "112233445566", "9.9.9.9:23"));
    }
}

#[cfg(test)]
mod mac_tests {
    use super::pick_mac;

    #[test]
    fn parses_macos_arp() {
        // macOS `arp -n <ip>` 的真实输出，字节可能不带前导零
        assert_eq!(
            pick_mac("? (10.233.107.162) at be:52:7a:e7:69:19 on en0 ifscope [ethernet]").as_deref(),
            Some("be:52:7a:e7:69:19")
        );
        assert_eq!(
            pick_mac("? (224.0.0.251) at 1:0:5e:0:0:fb on en0 ifscope permanent [ethernet]").as_deref(),
            Some("01:00:5e:00:00:fb")
        );
        // 表里有条目但没解析出硬件地址
        assert_eq!(pick_mac("? (169.254.169.254) at (incomplete) on en0 [ethernet]"), None);
    }

    #[test]
    fn parses_linux_neigh() {
        assert_eq!(
            pick_mac("192.168.0.7 dev eth0 lladdr 00:1a:2b:3c:4d:5e REACHABLE").as_deref(),
            Some("00:1a:2b:3c:4d:5e")
        );
        assert_eq!(pick_mac("192.168.0.8 dev eth0  FAILED"), None);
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

// ---------------- 飞书关键词触发 ----------------

fn seen_cell() -> &'static Mutex<(HashSet<String>, VecDeque<String>)> {
    static C: OnceLock<Mutex<(HashSet<String>, VecDeque<String>)>> = OnceLock::new();
    C.get_or_init(|| Mutex::new((HashSet::new(), VecDeque::new())))
}

/// 返回 true 表示首次出现（需要处理），false 表示重复事件。
fn mark_seen(id: &str) -> bool {
    if id.is_empty() {
        return true;
    }
    let Ok(mut g) = seen_cell().lock() else {
        return false;
    };
    if g.0.contains(id) {
        return false;
    }
    g.0.insert(id.to_string());
    g.1.push_back(id.to_string());
    while g.1.len() > 1000 {
        if let Some(old) = g.1.pop_front() {
            g.0.remove(&old);
        }
    }
    true
}

/// 从消息 content（JSON 字符串）里取纯文本。
fn extract_text(content: &str) -> String {
    let Ok(v) = serde_json::from_str::<Value>(content) else {
        return String::new();
    };
    if let Some(t) = v.get("text").and_then(|x| x.as_str()) {
        return t.to_string();
    }
    let mut out = String::new();
    if let Some(rows) = v.get("content").and_then(|x| x.as_array()) {
        for row in rows {
            if let Some(cells) = row.as_array() {
                for cell in cells {
                    if let Some(t) = cell.get("text").and_then(|x| x.as_str()) {
                        out.push_str(t);
                    }
                }
            }
        }
    }
    out
}

/// 群消息里的设备指令：`GDGJ-曲目-模式`，也可写 `GDGJ-文件夹-曲目-模式`。
///
/// 第 2 段是曲目号；第 3 段**只能是 0 或 1**：
/// - `0` = 循环播放（一直播到「停止」）
/// - `1` = 播放一遍，播完自己停
///
/// 两段式的文件夹默认 **1**（现场音频放文件夹 1），要指定别的就写三段。
///
/// 例：`GDGJ-2-0` = 文件夹 1 的第 2 首循环；`GDGJ-2-1` = 同一首播一遍；
/// `GDGJ-0-2-1` = 根目录第 2 首播一遍；`GDGJ-2-5-0` = 02 文件夹第 5 首循环。
/// 写 2、3 这类数字一律拒绝——现场只有「循环」和「播一遍」两种念法，留个中间值只会被念错。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GdgjCmd {
    pub folder: u32,
    pub track: u32,
    /// 模式：0 = 循环，1 = 播一遍。字段名沿用旧名，语义已改。
    pub times: u32,
}

/// 从 `GDGJ` 后面取紧跟的数字块，最多 3 个，遇到第一个「不是数字也不是分隔符」的字就停。
///
/// 早先是「把后面所有数字都收进来」，于是 `GDGJ-4-0 请循环第 4 首` 会被读成 `4-0-4`
/// （文件夹 4、曲目 0）直接判非法；`GDGJ-2-1 播 3 次` 会被读成模式 3 而拒掉。
/// 现场消息后面常带一句人话，必须只认紧挨着指令的那几个数字。
fn leading_numbers(rest: &str) -> Vec<u32> {
    let chars: Vec<char> = rest.chars().collect();
    let is_sep = |c: char| {
        matches!(
            c,
            '-' | '_' | '－' | '—' | '/' | '／' | ' ' | '\t' | ',' | '，' | '、' | ':' | '：'
        )
    };
    let mut nums = Vec::new();
    let mut i = 0;
    while i < chars.len() && is_sep(chars[i]) {
        i += 1;
    }
    while nums.len() < 3 {
        let st = i;
        while i < chars.len() && chars[i].is_ascii_digit() {
            i += 1;
        }
        if i == st {
            break;
        }
        let digit: String = chars[st..i].iter().collect();
        let Ok(n) = digit.parse::<u32>() else { break };
        nums.push(n);
        let sep_start = i;
        while i < chars.len() && is_sep(chars[i]) {
            i += 1;
        }
        // 中间没有分隔符，或分隔符后面不是数字（说明指令已经结束），就到此为止
        if i == sep_start || i >= chars.len() || !chars[i].is_ascii_digit() {
            break;
        }
    }
    nums
}

/// 严格版解析：失败时给出人话原因，供消息触发和界面直接显示。
pub fn parse_gdgj_detail(text: &str) -> Result<GdgjCmd, String> {
    let up = text.to_ascii_uppercase();
    let Some(at) = up.find("GDGJ") else {
        return Err("没找到 GDGJ 指令".to_string());
    };
    let nums = leading_numbers(&text[at + 4..]);
    // 一段 = 曲目（默认循环）；两段 = 曲目 + 模式；三段 = 文件夹 + 曲目 + 模式。
    // 一段式是现在的主用法：`GDGJ-1` = 第 1 首循环，少写一位就少错一处。
    // 两段式的默认文件夹是 **1**：现场设备把音频放在文件夹 1 里，早先默认 1 时能播，
    // v4.41 改成 0（根目录）后 GDGJ-2-1 这种就找不到文件、只剩「已停止」。
    let (folder, track, mode) = match nums.len() {
        1 => (1, nums[0], 0),
        2 => (1, nums[0], nums[1]),
        3 => (nums[0], nums[1], nums[2]),
        _ => {
            return Err(
                "格式不对：写 GDGJ-曲目（如 GDGJ-1 = 第 1 首循环），或 GDGJ-曲目-0/1（0 循环 / 1 播一遍）"
                    .to_string(),
            );
        }
    };
    if folder > 255 {
        return Err(format!("文件夹 {folder} 超出 0-255"));
    }
    if !(1..=3000).contains(&track) {
        return Err(format!("曲目 {track} 超出 1-3000"));
    }
    if mode > 1 {
        return Err(format!(
            "第 3 段只能写 0（循环）或 1（播一遍），收到的是 {mode}；想循环写 GDGJ-{track}-0，想播一遍写 GDGJ-{track}-1"
        ));
    }
    Ok(GdgjCmd {
        folder,
        track,
        times: mode,
    })
}

/// 宽松版：只判能不能用（内部与单测用），需要原因就用 `parse_gdgj_detail`。
pub fn parse_gdgj(text: &str) -> Option<GdgjCmd> {
    parse_gdgj_detail(text).ok()
}

/// GDGJ 指令 → (指令 key, 组合播放参数)。
/// `0` = 循环（`loop_track`：先开单曲循环再指定曲目）；
/// `1` = 播一遍（组合播放单段，播完自停；曲目 >255 只能退回 0x03）。
pub fn gdgj_action(cmd: &GdgjCmd) -> Result<(&'static str, String), String> {
    // 0 = 循环播放，不是「播 0 遍」。
    if cmd.times == 0 {
        return Ok(("loop_track", String::new()));
    }
    if cmd.times != 1 {
        return Err("第 3 段只能写 0（循环）或 1（播一遍）".to_string());
    }
    // 播一遍走组合播放：`0x03 指定曲目` 在不少固件上是循环播放、不会自己停，
    // 只有组合播放 `0x21` 是「播完就停」。曲目号 >255 时段里装不下（1 字节），才退回 0x03。
    if cmd.track > 255 {
        return Ok(("play_track", String::new()));
    }
    Ok(("combo_play", format!("{:02}-{:02}", cmd.folder, cmd.track)))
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
        "停止播放", "停播", "停止播报", "停止声音", "停止播报声音", "停止", "停一下", "先停",
        "别响", "别播了",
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

/// 消息里点名了某台设备就发给它，否则发第一台。
fn pick_by_text<'a>(cfg: &'a LightConfig, text: &str) -> Option<&'a LightDevice> {
    cfg.devices
        .iter()
        .filter(|d| !d.name.trim().is_empty())
        .find(|d| text.contains(d.name.trim()))
        .or_else(|| cfg.devices.first())
}

/// 消息触发的判定：开关打开、且事件来自绑定的任一应用、文本命中指令词才返回动作。
fn resolve_trigger(enabled: bool, bound_apps: &[String], app_id: &str, text: &str) -> Option<&'static str> {
    if !enabled {
        return None;
    }
    let want = app_id.trim();
    if want.is_empty() {
        return None;
    }
    // 绑了多个应用：任意一个发来的消息都算
    if !bound_apps.iter().any(|a| a.trim() == want) {
        return None;
    }
    match_action(text)
}

/// 长连接收到消息事件时的入口：命中关键词就异步下发一帧。
/// `app_id` 是收到事件的应用，只有配置里勾选的那些凭证才生效。
pub fn on_message(app_id: &str, payload: &Value) {
    let cfg = load_config();
    if !cfg.feishu_enabled || cfg.trigger_app_ids.is_empty() {
        return;
    }
    // 没勾选的应用一律不看：连记录都不写，免得别的机器人的聊天刷进下发记录
    let app = app_id.trim();
    if app.is_empty() || !cfg.trigger_app_ids.iter().any(|a| a.trim() == app) {
        return;
    }
    let msg = payload.pointer("/event/message").cloned().unwrap_or(Value::Null);
    if msg.is_null() {
        return;
    }
    let chat_id = msg.get("chat_id").and_then(|v| v.as_str()).unwrap_or("");
    let allow = cfg.allow_chats.trim();
    if !allow.is_empty() {
        let ok = allow
            .split(',')
            .map(|s| s.trim())
            .any(|s| !s.is_empty() && s == chat_id);
        if !ok {
            return;
        }
    }
    let content = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
    let text = extract_text(content);
    let id = msg.get("message_id").and_then(|v| v.as_str()).unwrap_or("");
    if !mark_seen(id) {
        return;
    }
    // GDGJ-曲目-次数：设备指令优先，命中就按曲目 + 次数下发。
    if text.to_ascii_uppercase().contains("GDGJ") {
        let cmd = match parse_gdgj_detail(&text) {
            Ok(c) => c,
            Err(e) => {
                // 报错写进下发记录，现场能自己看出是格式写错了还是设备问题
                log_recv(&text, "GDGJ", "格式不对", &e);
                return;
            }
        };
        let Some(dev) = pick_by_text(&cfg, &text) else {
            log_recv(&text, "GDGJ", "无设备", "灯控里没有可下发的设备，先添加报警灯");
            return;
        };
        let (action, pairs) = match gdgj_action(&cmd) {
            Ok(v) => v,
            Err(e) => {
                log_recv(&text, "GDGJ", "参数不支持", &e);
                return;
            }
        };
        let device_id = dev.id.clone();
        // loop_track 也要带曲目号：漏了会一律播第 1 首（`GDGJ-3` 在群里发出来变成播第 1 首）
        let values: Vec<u32> = if matches!(action, "play_track" | "loop_track") {
            vec![cmd.track]
        } else {
            Vec::new()
        };
        let ctx = TriggerCtx {
            text: text.clone(),
            hit: match cmd.times {
                0 => format!("GDGJ 第 {} 曲 循环", cmd.track),
                1 => format!("GDGJ 第 {} 曲 播一遍", cmd.track),
                n => format!("GDGJ 第 {} 曲 播 {n} 遍", cmd.track),
            },
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = send_action(Some(&device_id), action, &values, &pairs, Some(ctx)).await;
            });
        }
        return;
    }
    // 先记账后执行：原文一律进下发记录，命中关键词才真的下发。
    let Some(action) = resolve_trigger(cfg.feishu_enabled, &cfg.trigger_app_ids, app_id, &text) else {
        log_recv(&text, "", "未匹配", "消息里没有指令词，未下发");
        return;
    };
    // 停止 / 熄灭 / 暂停这类「收场」指令：消息里没点名设备就全场下发，别只停一台。
    let named = cfg
        .devices
        .iter()
        .find(|d| !d.name.trim().is_empty() && text.contains(d.name.trim()));
    let targets: Vec<String> = match named {
        Some(d) => vec![d.id.clone()],
        None if matches!(action, "stop" | "off" | "pause") => {
            cfg.devices.iter().map(|d| d.id.clone()).collect()
        }
        None => match pick_by_text(&cfg, &text) {
            Some(d) => vec![d.id.clone()],
            None => Vec::new(),
        },
    };
    if targets.is_empty() {
        log_recv(&text, action, "无设备", "灯控里没有可下发的设备，先添加报警灯");
        return;
    }
    let ctx = TriggerCtx {
        text: text.clone(),
        hit: if targets.len() > 1 {
            format!("{action}（{} 台）", targets.len())
        } else {
            action.to_string()
        },
    };
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        // 多台时逐台下发：每台都会自动建连，失败的那台各自记一条
        for id in targets {
            let ctx = ctx.clone();
            handle.spawn(async move {
                let _ = send_action(Some(&id), action, &[], "", Some(ctx)).await;
            });
        }
    }
}

// ---------------- 模块定义 ----------------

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
            description: "多台串口服务器常连接管理，YX02S 全量指令（37 条）单发或批量下发，查询带回包解析，支持群内关键词触发。"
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
    use super::{gdgj_action, parse_gdgj, parse_gdgj_detail, GdgjCmd};

    #[test]
    fn parses_the_documented_form() {
        // GDGJ-曲目-模式：两段式，文件夹默认 0（根目录）
        assert_eq!(
            parse_gdgj("GDGJ-2-0"),
            Some(GdgjCmd { folder: 1, track: 2, times: 0 })
        );
        assert_eq!(
            parse_gdgj("GDGJ-2-1"),
            Some(GdgjCmd { folder: 1, track: 2, times: 1 })
        );
        // 大小写、全角横杠、空格、@ 前缀都能认
        assert_eq!(
            parse_gdgj("@_user_1 gdgj_3_0"),
            Some(GdgjCmd { folder: 1, track: 3, times: 0 })
        );
        assert_eq!(
            parse_gdgj("GDGJ 4－1"),
            Some(GdgjCmd { folder: 1, track: 4, times: 1 })
        );
        // 三段：GDGJ-文件夹-曲目-模式
        assert_eq!(
            parse_gdgj("GDGJ-2-7-0"),
            Some(GdgjCmd { folder: 2, track: 7, times: 0 })
        );
        // 后面跟一句人话、还带数字，也不能把参数读歪
        assert_eq!(
            parse_gdgj("GDGJ-4-0 请循环第 4 首"),
            Some(GdgjCmd { folder: 1, track: 4, times: 0 })
        );
        assert_eq!(
            parse_gdgj("GDGJ-2-1 播 3 次"),
            Some(GdgjCmd { folder: 1, track: 2, times: 1 })
        );
        assert_eq!(
            parse_gdgj("GDGJ-2-0，谢谢"),
            Some(GdgjCmd { folder: 1, track: 2, times: 0 })
        );
    }

    #[test]
    fn rejects_bad_input() {
        assert_eq!(parse_gdgj("没有指令"), None);
        assert_eq!(parse_gdgj("GDGJ"), None);            // 缺参数
        // 一段式现在是合法的：GDGJ-1 = 第 1 首循环
        assert_eq!(
            parse_gdgj("GDGJ-1"),
            Some(GdgjCmd { folder: 1, track: 1, times: 0 })
        );
        assert_eq!(parse_gdgj("GDGJ-0-1"), None);        // 曲目从 1 开始
        assert_eq!(parse_gdgj("GDGJ-3001-1"), None);     // 曲目上限 3000
        assert_eq!(parse_gdgj("GDGJ-1-0-1"), None);      // 四段以上不认
    }

    #[test]
    fn only_zero_and_one_are_accepted() {
        // 严格执行新规则：第 3 段写 2、3、30 一律拒绝
        for mode in [2u32, 3, 4, 30] {
            let text = format!("GDGJ-2-{mode}");
            assert_eq!(parse_gdgj(&text), None, "{text} 应该被拒");
            let err = parse_gdgj_detail(&text).unwrap_err();
            assert!(
                err.contains("只能写 0") && err.contains("1"),
                "{text} 的报错要说清只能写 0 或 1，实际：{err}"
            );
        }
        // 三段式同样严格
        assert_eq!(parse_gdgj("GDGJ-2-5-2"), None);
    }

    #[test]
    fn zero_means_loop_one_means_play_once() {
        // 0 = 循环：两步下发（开单曲循环 + 指定曲目）
        for t in [1u32, 2, 3, 4] {
            let c = GdgjCmd { folder: 1, track: t, times: 0 };
            assert_eq!(gdgj_action(&c).unwrap(), ("loop_track", String::new()));
        }
        // 1 = 播一遍：组合播放单段，播完自停
        for t in [1u32, 2, 3, 4] {
            let c = GdgjCmd { folder: 1, track: t, times: 1 };
            assert_eq!(
                gdgj_action(&c).unwrap(),
                ("combo_play", format!("01-{t:02}"))
            );
        }
        // 循环不能生成空参数（0 不是「播 0 遍」）
        let (act, pairs) = gdgj_action(&GdgjCmd { folder: 0, track: 7, times: 0 }).unwrap();
        assert_eq!(act, "loop_track");
        assert!(pairs.is_empty());
    }

    #[test]
    fn maps_folder_and_big_track() {
        // 指定文件夹：02 文件夹第 7 首，播一遍
        assert_eq!(
            gdgj_action(&GdgjCmd { folder: 2, track: 7, times: 1 }).unwrap(),
            ("combo_play", "02-07".to_string())
        );
        // 一段式：GDGJ-1 = 第 1 首循环（默认文件夹 1，走 0x19 00 + 0x03）
        assert_eq!(
            gdgj_action(&parse_gdgj_detail("GDGJ-1").unwrap()).unwrap(),
            ("loop_track", String::new())
        );
        let c = parse_gdgj_detail("GDGJ-12").unwrap();
        assert_eq!((c.folder, c.track, c.times), (1, 12, 0));
        // 带人话也认：GDGJ-3 播放第 3 首
        assert_eq!(parse_gdgj_detail("GDGJ-3 循环第 3 首").unwrap().track, 3);
        // 两位数曲目必须是十进制：第 10 曲不能写成 0A
        assert_eq!(
            gdgj_action(&GdgjCmd { folder: 1, track: 10, times: 1 }).unwrap(),
            ("combo_play", "01-10".to_string())
        );
        // 曲目号超过 255，组合播放装不下，退回 0x03
        assert_eq!(
            gdgj_action(&GdgjCmd { folder: 0, track: 300, times: 1 }).unwrap(),
            ("play_track", String::new())
        );
        // 但还是可以循环（0x03 本来就能循环）
        assert_eq!(
            gdgj_action(&GdgjCmd { folder: 0, track: 300, times: 0 }).unwrap(),
            ("loop_track", String::new())
        );
        // 防御：任何非 0/1 的模式直接报错，绝不猜成「播 N 遍」
        assert!(gdgj_action(&GdgjCmd { folder: 0, track: 2, times: 3 }).is_err());
    }
}

#[cfg(test)]
mod trigger_tests {
    use super::resolve_trigger;

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn disabled_never_fires() {
        assert_eq!(resolve_trigger(false, &ids(&["cli_a"]), "cli_a", "爆闪"), None);
    }

    #[test]
    fn unbound_credential_never_fires() {
        assert_eq!(resolve_trigger(true, &ids(&[]), "cli_a", "爆闪"), None);
    }

    #[test]
    fn other_app_never_fires() {
        assert_eq!(resolve_trigger(true, &ids(&["cli_a"]), "cli_b", "爆闪"), None);
    }

    #[test]
    fn any_bound_app_fires() {
        // 绑了多个应用：每个应用发来的消息都要能触发
        let bound = ids(&["cli_a", "cli_b", "cli_c"]);
        for app in ["cli_a", "cli_b", "cli_c"] {
            assert_eq!(resolve_trigger(true, &bound, app, "爆闪"), Some("flash"), "应用 {app}");
        }
        assert_eq!(resolve_trigger(true, &bound, "cli_d", "爆闪"), None);
    }

    #[test]
    fn four_commands_map_to_actions() {
        let cases = [("爆闪", "flash"), ("慢闪", "slow"), ("常亮", "on"), ("熄灭", "off")];
        for (text, want) in cases {
            assert_eq!(resolve_trigger(true, &ids(&["cli_a"]), "cli_a", text), Some(want), "文本 {text}");
        }
    }

    #[test]
    fn stop_words_are_recognized() {
        // 现场发的最多的就是「停止」两个字，早先只认「停止播放」导致发了没反应
        for text in ["停止", "停止播放", "停止声音", "停播", "别响了", "停一下"] {
            assert_eq!(resolve_trigger(true, &ids(&["cli_a"]), "cli_a", text), Some("stop"), "文本 {text}");
        }
        // 别被「停止」抢走：熄灭/关灯仍走 off，开灯仍走 on
        assert_eq!(resolve_trigger(true, &ids(&["cli_a"]), "cli_a", "关灯"), Some("off"));
        assert_eq!(resolve_trigger(true, &ids(&["cli_a"]), "cli_a", "开灯"), Some("on"));
    }

    #[test]
    fn mention_prefix_still_matches() {
        // 群里 @机器人 后文本会带 @_user_1 前缀
        assert_eq!(resolve_trigger(true, &ids(&["cli_a"]), "cli_a", "@_user_1 熄灭"), Some("off"));
        assert_eq!(resolve_trigger(true, &ids(&["cli_a"]), "cli_a", "@_user_1  爆闪 "), Some("flash"));
    }

    #[test]
    fn unrelated_text_ignored() {
        assert_eq!(resolve_trigger(true, &ids(&["cli_a"]), "cli_a", "今天天气不错"), None);
        assert_eq!(resolve_trigger(true, &ids(&["cli_a"]), "cli_a", ""), None);
    }
}
