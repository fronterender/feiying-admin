//! 本地演示通道：不依赖外部模型，用于无密钥时验证页面与对话链路。
use async_trait::async_trait;

use super::{AiError, AiProvider, ChatRequest};

pub struct MockProvider;

#[async_trait]
impl AiProvider for MockProvider {
    async fn chat(&self, req: &ChatRequest) -> Result<String, AiError> {
        let question = req.message.trim();
        let reply = format!(
            "【本地模拟回答】你刚才问的是：“{question}”。\n\n\
             当前 AI 通道为内置演示实现，尚未接入真实大模型。接入方式：在配置中把 \
             provider 设为 openapi，并填写 base_url、model 与 api_key，即可切换到 \
             OpenAI 兼容的模型通道。\n\n\
             后续可在此通道前挂接知识库检索：先召回相关资料，再把上下文一并送入模型，\
             回答即可带上出处依据。"
        );
        Ok(reply)
    }
}
