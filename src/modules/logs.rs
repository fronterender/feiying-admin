//! 日志检索：展示所有凭证通过飞书长连接收到的 WebSocket 事件。
//!
//! 事件由 Rust 后端的长连接任务收到后追加到程序同级 `data/ws-events-YYYY-MM-DD.jsonl`；
//! 页面通过 `/api/logs/ws` 按应用 / 时间段 / event_key 过滤，本模块只提供元数据。

use async_trait::async_trait;
use serde_json::{json, Value};

use super::{ModuleContext, ModuleError, ModuleMeta, WorkModule};

pub struct LogModule;

impl LogModule {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl WorkModule for LogModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "log".to_string(),
            title: "日志检索".to_string(),
            description: "按应用、时间段与 event_key 检索长连接收到的事件通知，原始数据落在程序同级 data 目录。".to_string(),
            icon: "doc".to_string(),
            version: "1.0".to_string(),
            inputs: Vec::new(),
            has_demo: false,
            subtitle: Some("Log Search".to_string()),
            category: Some("运维排查".to_string()),
            icon_bg: Some("teal".to_string()),
            meta_left: Some("WebSocket 事件留痕".to_string()),
            meta_right: Some("data/ws-events-*.jsonl".to_string()),
            status_dot: Some(true),
        }
    }

    async fn run(
        &self,
        _input: Value,
        _ctx: &ModuleContext,
    ) -> Result<Value, ModuleError> {
        Ok(json!({
            "note": "事件日志由 /api/logs/ws 提供，页面直接查询该接口",
        }))
    }
}
