//! AI 对话接口。
use axum::Json;
use axum::extract::State;
use serde_json::json;

use crate::ai::mock::MockProvider;
use crate::ai::openapi::OpenApiProvider;
use crate::ai::{AiProvider, ChatRequest};
use crate::error::ApiResponse;
use crate::state::AppState;

pub async fn chat(
    State(state): State<AppState>,
    Json(req): Json<ChatRequest>,
) -> Json<ApiResponse<serde_json::Value>> {
    let ai_cfg = state.config.read().unwrap().ai.clone();

    let provider: Box<dyn AiProvider> = match ai_cfg.provider.as_str() {
        "openapi" if !ai_cfg.api_key.is_empty() => Box::new(OpenApiProvider {
            base_url: ai_cfg.base_url,
            model: ai_cfg.model,
            api_key: ai_cfg.api_key,
        }),
        _ => Box::new(MockProvider),
    };

    match provider.chat(&req).await {
        Ok(reply) => ApiResponse::ok(json!({ "reply": reply })),
        Err(e) => ApiResponse::fail(e.message()),
    }
}
