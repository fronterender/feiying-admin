//! AI 通道抽象：模型提供方通过 [`AiProvider`] 隔离，业务代码不感知底层实现。
pub mod mock;
pub mod openapi;

use async_trait::async_trait;
use serde::Deserialize;

#[derive(Deserialize, Clone)]
#[allow(dead_code)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Deserialize)]
#[allow(dead_code)]
pub struct ChatRequest {
    pub message: String,
    #[serde(default)]
    pub history: Vec<ChatMessage>,
    /// 可选的检索增强上下文（后续接入知识库召回后填充）。
    pub context: Option<String>,
}

#[derive(Debug)]
pub enum AiError {
    Config(String),
    #[allow(dead_code)]
    Network(String),
    Upstream(String),
}

impl AiError {
    pub fn message(&self) -> String {
        match self {
            AiError::Config(m) => format!("模型配置错误：{m}"),
            AiError::Network(m) => format!("网络错误：{m}"),
            AiError::Upstream(m) => format!("模型返回错误：{m}"),
        }
    }
}

#[async_trait]
pub trait AiProvider: Send + Sync {
    async fn chat(&self, req: &ChatRequest) -> Result<String, AiError>;
}
