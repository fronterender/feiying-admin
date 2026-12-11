//! 心跳与进程生命周期：心跳只做存活标记（默认不据此退出），
//! 退出走显式的 `/api/shutdown`（程序内关闭按钮触发）。
use axum::Json;
use axum::extract::State;
use serde_json::json;

use crate::error::ApiResponse;
use crate::state::AppState;

pub async fn ping(State(state): State<AppState>) -> Json<ApiResponse<serde_json::Value>> {
    state.touch_ping();
    ApiResponse::ok(json!({ "ok": true }))
}

/// 显式退出：先回响应，再延迟一点结束进程，保证前端能收到结果。
pub async fn shutdown() -> Json<ApiResponse<serde_json::Value>> {
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        crate::ws_relay::stop_all();
        std::process::exit(0);
    });
    ApiResponse::ok(json!({ "shutdown": true }))
}
