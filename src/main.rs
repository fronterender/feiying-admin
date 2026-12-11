// 隐藏 Windows 的黑框
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai;
mod api_log;
mod push;
mod tools;
mod mcp_proxy;
mod test_mcp;
mod config;
mod credentials;
mod error;
mod http;
mod modules;
mod secure_store;
mod state;
mod token_cache;
mod ratelimit;
mod ws_relay;

use std::time::Duration;

use crate::config::AppConfig;
use crate::state::AppState;

/// 数据目录一律用隐藏名（Finder 里不显示）：`data` → `.data`、`platform_data` → `.platform_data`。
/// 旧版本留下的明文目录名在这里一次性搬过去，搬不动的保留原样、下次启动再试。
fn migrate_legacy_dirs() {
    let Some(base) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
    else {
        return;
    };
    for (old, new) in [("data", ".data"), ("platform_data", ".platform_data")] {
        let o = base.join(old);
        let n = base.join(new);
        if o.is_dir() && !n.exists() {
            match std::fs::rename(&o, &n) {
                Ok(_) => println!("📦 数据目录改为隐藏名：{} → {}", o.display(), n.display()),
                Err(e) => eprintln!(
                    "数据目录改名失败（{} → {}）：{e}",
                    o.display(),
                    n.display()
                ),
            }
        }
    }
}

/// 数据目录从 exe 同级迁到项目根时，把旧文件复制过去（只补缺，不覆盖、不删除）。
fn migrate_to_data_root() {
    let Some(base) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
    else {
        return;
    };
    let root = crate::ws_relay::data_root();
    if root == base {
        return;
    }
    for name in [".data", ".platform_data"] {
        let old = base.join(name);
        let new = root.join(name);
        if !old.is_dir() {
            continue;
        }
        let _ = std::fs::create_dir_all(&new);
        if let Ok(rd) = std::fs::read_dir(&old) {
            for entry in rd.flatten() {
                let target = new.join(entry.file_name());
                if !target.exists() {
                    let _ = std::fs::copy(entry.path(), &target);
                }
            }
        }
    }
}

#[tokio::main]
async fn main() {
    migrate_legacy_dirs();
    migrate_to_data_root();
    let state = AppState::new(AppConfig::default());

    // 监听地址：默认所有服务都绑 0.0.0.0，局域网 / 其他机器可直接访问；
    // 只想本机使用时设 PLATFORM_HOST=127.0.0.1
    let host = std::env::var("PLATFORM_HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
    let port: u16 = std::env::var("PLATFORM_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8899);
    let bind_addr = format!("{host}:{port}");
    let local_url = format!("http://127.0.0.1:{port}");

    // 1. 延迟打开默认浏览器
    let open_url = local_url.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let _ = webbrowser::open(&open_url);
    });

    // 2. 空闲退出：默认关闭，仅当显式设置 PLATFORM_IDLE_EXIT_SECS 时才启用。
    //    刷新页面、切标签页都会短暂中断心跳，按“页面断开就退出”会把服务杀掉，
    //    所以服务只在收到显式 /api/shutdown 时才退出。
    if let Some(secs) = std::env::var("PLATFORM_IDLE_EXIT_SECS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| *v > 0)
    {
        let ping_state = state.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(2));
            loop {
                interval.tick().await;
                if ping_state.is_timeout(secs) {
                    std::process::exit(0);
                }
            }
        });
    }

    // 3. 装配路由并启动本地服务
    // 历史明文数据就地加密（只做一次，已是密文的会跳过）
    let blessing_dir = crate::modules::blessing::storage_dir();
    for name in [
        "blessing_config.json",
        "blessing_templates.json",
        "blessing_history.json",
        "blessing_onboard_queue.json",
        "blessing_birthdays.json",
        "blessing_org_members.json",
        "blessing_user_groups.json",
        "blessing_depts.json",
    ] {
        let p = blessing_dir.join(name);
        if p.exists() {
            crate::secure_store::migrate_file(&p);
        }
    }
    let tok_file = crate::ws_relay::event_dir().join("token_cache.json");
    if tok_file.exists() {
        crate::secure_store::migrate_file(&tok_file);
    }

    crate::modules::blessing::spawn_refresh_loop(state.http.clone());
    let app = http::router(state);

    // 端口已被占用：大概率是本程序已经在跑（刷新页面、重复双击都会走到这里）。
    // 此时不再重复起服务，直接把页面打开即可，避免直接 panic。
    let mut listener = match tokio::net::TcpListener::bind(&bind_addr).await {
        Ok(l) => l,
        Err(e) => {
            let alive = reqwest::Client::new()
                .get(format!("{local_url}/api/ping"))
                .timeout(Duration::from_secs(3))
                .send()
                .await
                .map(|r| r.status().is_success())
                .unwrap_or(false);
            if !alive {
                eprintln!("端口 8899 被其他程序占用：{e}");
                std::process::exit(1);
            }
            // 端口上是本程序的旧实例（多半是上次 cargo run / 后台启动留下的）：
            // 结束它再启动，否则新代码永远跑不起来，看到的还是旧页面。
            match listener_pid(port).and_then(|pid| process_exe(pid).map(|exe| (pid, exe))) {
                Some((pid, exe)) if is_same_program(&exe) => {
                    println!("检测到旧实例还在运行（pid {pid}），先结束它，再启动当前这份代码…");
                    let _ = std::process::Command::new("kill").arg("-9").arg(pid.to_string()).status();
                    let mut last = e;
                    let mut ok = None;
                    for _ in 0..40 {
                        tokio::time::sleep(Duration::from_millis(150)).await;
                        match tokio::net::TcpListener::bind(&bind_addr).await {
                            Ok(l) => { ok = Some(l); break; }
                            Err(err) => last = err,
                        }
                    }
                    match ok {
                        Some(l) => l,
                        None => {
                            eprintln!("旧实例结束失败，端口仍被占用：{last}");
                            std::process::exit(1);
                        }
                    }
                }
                _ => {
                    println!("已在运行（不是当前程序启动的实例），直接打开页面：{local_url}");
                    let _ = webbrowser::open(&local_url);
                    std::process::exit(0);
                }
            }
        }
    };
    let _ = &mut listener;

    // 测试 MCP 与主服务共用端口：路由已挂在 http::router 的 /api/mcp/test/:id 上，不再另开 8900。

    println!("=========================================");
    println!("✅ 本地服务已启动: {local_url}");
    println!("🔌 测试 MCP: {local_url}/api/mcp/test/<id>（与主服务共用端口）");
    if host == "0.0.0.0" {
        println!(
            "🌐 监听所有网卡，局域网访问: http://{}:{port}",
            crate::test_mcp::lan_ip()
        );
        println!("   同网段设备可访问管理端（含凭证页）；只允许本机时设 PLATFORM_HOST=127.0.0.1");
    }
    println!("服务常驻运行：刷新页面、关闭标签页都不会退出；仅在程序内点关闭按钮或手动结束进程时退出。");
    println!("=========================================");

    // 后台按缓存到期自动刷新通讯录（入职事件走实时队列，不在这条链路里）


    // 用户授权：把 data 里的会话装回内存，并每 5 分钟检查一次是否需要无感续期
    crate::http::oauth::restore_from_disk();
    tokio::spawn(async {
        loop {
            crate::http::oauth::auto_refresh().await;
            tokio::time::sleep(std::time::Duration::from_secs(300)).await;
        }
    });

    // 长连接由用户在「凭证管理」里手动点「连接」，启动不做自动恢复

    axum::serve(listener, app).await.expect("服务启动失败");
}

/// 谁在监听这个端口（macOS / Linux 都用 lsof，拿不到就返回 None）。
fn listener_pid(port: u16) -> Option<u32> {
    let lsof = if std::path::Path::new("/usr/sbin/lsof").exists() { "/usr/sbin/lsof" } else { "lsof" };
    let out = std::process::Command::new(lsof)
        .args(["-nP", "-t", &format!("-iTCP:{port}"), "-sTCP:LISTEN"])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()?
        .trim()
        .parse::<u32>()
        .ok()
}

/// 该 pid 的可执行文件路径（ps -o comm=）。
fn process_exe(pid: u32) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()
        .ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

/// 旧实例是不是「同一个程序」：比文件名，也允许同目录的 target/*/platform。
fn is_same_program(exe: &str) -> bool {
    let name = std::path::Path::new(exe)
        .file_name()
        .and_then(|x| x.to_str())
        .unwrap_or("");
    name == "platform"
}
