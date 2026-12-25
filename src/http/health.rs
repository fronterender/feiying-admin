//! 心跳与进程生命周期：心跳只做存活标记（默认不据此退出），
//! 退出走显式的 `/api/shutdown`（程序内关闭按钮触发）。
use axum::extract::State;
use axum::Json;
use serde_json::json;

use crate::error::ApiResponse;
use crate::state::AppState;

pub async fn ping(State(state): State<AppState>) -> Json<ApiResponse<serde_json::Value>> {
    state.touch_ping();
    // app/pid 是给「端口被旧实例占着」时判断用的：看到 app == "platform"
    // 就说明对面是同一个程序，可以结束它、由当前这份代码接管端口。
    ApiResponse::ok(json!({
        "ok": true,
        "app": "platform",
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
    }))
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

/// 本程序实际使用的路径：排查「换了 exe 就读不到旧数据」时先看这里。
/// 数据根默认是 exe 同级目录（开发态是项目根），`PLATFORM_DATA` 可覆盖。
pub async fn paths() -> Json<ApiResponse<serde_json::Value>> {
    let root = crate::ws_relay::data_root();
    let exe = std::env::current_exe().ok();
    let cwd = std::env::current_dir().ok();
    // 写权限直接试：很多「数据没了」其实是 exe 放在 Program Files / 只读盘，写不进去。
    let probe = root.join(".write-probe");
    let writable = match std::fs::write(&probe, b"ok") {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    };
    let data = root.join(".data");
    let platform = root.join(".platform_data");
    // 数据根是怎么定下来的：环境变量 / data-path.txt 指路 / exe 同级（默认）
    let pointer = exe
        .as_ref()
        .and_then(|p| p.parent())
        .map(|d| d.join("data-path.txt"))
        .filter(|p| p.exists())
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|s| s.trim().to_string());
    let source = if std::env::var("PLATFORM_DATA")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
    {
        "环境变量 PLATFORM_DATA"
    } else if pointer.is_some() {
        "exe 同级 data-path.txt"
    } else {
        "exe 同级目录（默认）"
    };
    // 旧版明文目录还留着东西吗？留着说明「数据在，但当前读的不是它」。
    let legacy: Vec<String> = exe
        .as_ref()
        .and_then(|p| p.parent())
        .map(|d| {
            ["data", "platform_data"]
                .iter()
                .filter(|n| {
                    let p = d.join(n);
                    p.is_dir()
                        && std::fs::read_dir(&p)
                            .map(|mut it| it.next().is_some())
                            .unwrap_or(false)
                })
                .map(|n| n.to_string())
                .collect()
        })
        .unwrap_or_default();
    ApiResponse::ok(json!({
        "exe": exe.as_ref().map(|p| p.display().to_string()),
        "exe_dir": exe.as_ref().and_then(|p| p.parent()).map(|p| p.display().to_string()),
        "cwd": cwd.as_ref().map(|p| p.display().to_string()),
        "data_root": root.display().to_string(),
        "data_root_source": source,
        "pointer": pointer,
        "data_dir": data.display().to_string(),
        "platform_dir": platform.display().to_string(),
        "writable": writable,
        "credentials": data.join("credentials.json").exists(),
        "light_config": platform.join("light_config.json").exists(),
        "legacy_dirs": legacy,
    }))
}
