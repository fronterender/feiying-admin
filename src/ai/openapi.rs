//! OpenAI 兼容模型通道占位。
//!  TODO: 按配置组装 messages，调用 {base_url}/chat/completions，解析 choices[0].message.content。
use async_trait::async_trait;

use super::{AiError, AiProvider, ChatRequest};

#[allow(dead_code)]
pub struct OpenApiProvider {
    pub base_url: String,
    pub model: String,
    pub api_key: String,
}

#[async_trait]
impl AiProvider for OpenApiProvider {
    async fn chat(&self, _req: &ChatRequest) -> Result<String, AiError> {
        if self.api_key.is_empty() {
            return Err(AiError::Config("未配置 api_key".to_string()));
        }
        // 真实请求待接入：reqwest POST {base_url}/chat/completions
        Err(AiError::Upstream("OpenAI 兼容通道尚未接入".to_string()))
    }
}
