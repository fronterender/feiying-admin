//! 工作模块插件化抽象：每个功能模块实现 [`WorkModule`] 并注册到 [`registry::Registry`]。
pub mod ai_usage;
pub mod audit_app;
pub mod blessing;
#[cfg(any(feature = "liman", feature = "qcc"))]
mod chromium;
pub mod file_view;
pub mod ky_tracking;
pub mod light;
pub mod light_base_sync;
#[cfg(feature = "liman")]
pub mod liman;
#[cfg(feature = "liman_alarm")]
pub mod liman_alarm;
#[cfg(feature = "liman")]
pub mod liman_browser;
#[cfg(feature = "lmbus")]
pub mod lmbus;
pub mod logs;
#[cfg(feature = "mail")]
pub mod mail;
#[cfg(feature = "pdf")]
pub mod pdf;
#[cfg(feature = "qcc")]
pub mod qcc;
pub mod region_base_sync;
pub mod registry;
pub mod stub;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// 表单字段类型。
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum FieldType {
    Text,
    Password,
    Textarea,
    Select,
}

/// 表单字段描述，前端据此通用渲染。
#[derive(Serialize, Deserialize, Clone)]
pub struct FieldSpec {
    pub key: String,
    pub label: String,
    pub field_type: FieldType,
    pub required: bool,
    pub placeholder: Option<String>,
    pub default: Option<String>,
}

/// 模块元数据（下发给前端展示与渲染表单）。
#[derive(Serialize, Clone, Default)]
pub struct ModuleMeta {
    pub key: String,
    pub title: String,
    pub description: String,
    pub icon: String,
    pub version: String,
    pub inputs: Vec<FieldSpec>,
    pub has_demo: bool,
    /// 英文副标题（如 App Audit）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    /// 卡片左下分类标签（如 数据分析）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    /// 图标底色配色 key：blue / orange / purple / cyan / pink / green。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_bg: Option<String>,
    /// 卡片底部左侧元信息（如 今日查询 12 次）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta_left: Option<String>,
    /// 卡片底部右侧元信息（如 10 分钟前）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta_right: Option<String>,
    /// 底部左侧元信息前是否带状态绿点。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_dot: Option<bool>,
}

/// 模块执行时可访问的共享上下文。
pub struct ModuleContext {
    #[allow(dead_code)]
    pub http: Arc<reqwest::Client>,
}

/// 模块执行错误。
#[derive(Debug)]
pub enum ModuleError {
    /// 入参缺失或不合法
    InvalidInput(String),
    /// 上游鉴权失败
    #[allow(dead_code)]
    UpstreamAuth(String),
    /// 上游业务错误
    Upstream(String),
    /// 网络错误
    #[allow(dead_code)]
    Network(String),
}

impl ModuleError {
    pub fn message(&self) -> String {
        match self {
            ModuleError::InvalidInput(m) => format!("参数错误：{m}"),
            ModuleError::UpstreamAuth(m) => format!("鉴权失败：{m}"),
            ModuleError::Upstream(m) => format!("上游接口错误：{m}"),
            ModuleError::Network(m) => format!("网络错误：{m}"),
        }
    }
}

#[async_trait]
pub trait WorkModule: Send + Sync {
    fn meta(&self) -> ModuleMeta;

    /// 执行模块 Demo。`input` 为表单提交的原始 JSON。
    async fn run(
        &self,
        input: serde_json::Value,
        ctx: &ModuleContext,
    ) -> Result<serde_json::Value, ModuleError>;

    /// 模块内的行级操作（如启停应用）。默认不支持。
    async fn act(
        &self,
        action: &str,
        _input: serde_json::Value,
        _ctx: &ModuleContext,
    ) -> Result<serde_json::Value, ModuleError> {
        Err(ModuleError::InvalidInput(format!(
            "该模块不支持操作：{action}"
        )))
    }
}
