// 隐藏 Windows 的黑框
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai;
mod api_log;
mod config;
mod credentials;
mod drive_sync;
mod error;
mod hana_base_sync;
mod http;
mod mcp_proxy;
mod modules;
mod port_startup;
mod push;
mod ratelimit;
mod secure_store;
mod state;
mod test_mcp;
mod token_cache;
mod tools;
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
        if !o.is_dir() {
            continue;
        }
        if !n.exists() {
            match std::fs::rename(&o, &n) {
                Ok(_) => {
                    println!("📦 数据目录改为隐藏名：{} → {}", o.display(), n.display());
                    continue;
                }
                Err(e) => eprintln!(
                    "数据目录改名失败（{} → {}）：{e}，改为逐个补缺",
                    o.display(),
                    n.display()
                ),
            }
        }
        // 隐藏目录已经存在（上一版建过空目录）时不能直接放弃，
        // 否则旧目录里的凭证/配置会被永久“挡住”、界面一直显示 0 条。
        // 这里逐个补缺：新目录已有的文件不动，缺的从旧目录复制过来。
        let moved = copy_missing(&o, &n);
        if moved > 0 {
            println!(
                "📦 旧数据目录补进隐藏目录：{} 个文件（{} → {}）",
                moved,
                o.display(),
                n.display()
            );
        }
    }
}

/// 把 `src` 里 `dst` 没有的文件补过去（含子目录），返回复制个数。
fn copy_missing(src: &std::path::Path, dst: &std::path::Path) -> usize {
    if std::fs::create_dir_all(dst).is_err() {
        return 0;
    }
    let mut moved = 0usize;
    let Ok(rd) = std::fs::read_dir(src) else {
        return 0;
    };
    for entry in rd.flatten() {
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            moved += copy_missing(&from, &to);
        } else if !to.exists() && std::fs::copy(&from, &to).is_ok() {
            moved += 1;
        }
    }
    moved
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
    #[cfg(feature = "liman")]
    if std::env::args().nth(1).as_deref() == Some("--set-liman-profile") {
        if let Err(message) = crate::modules::liman::configure_local_profile() {
            eprintln!("{message}");
            std::process::exit(1);
        }
        println!("理文本机密码已加密保存");
        return;
    }
    migrate_legacy_dirs();
    // 用户用 PLATFORM_DATA 明确指定了数据目录时，不再从 exe 同级往回搬旧数据
    let explicit_root = std::env::var("PLATFORM_DATA")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    if !explicit_root {
        migrate_to_data_root();
    }
    let state = AppState::new(AppConfig::load());

    // 监听地址：默认所有服务都绑 0.0.0.0，局域网 / 其他机器可直接访问；
    // 只想本机使用时设 PLATFORM_HOST=127.0.0.1
    let host = std::env::var("PLATFORM_HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
    let port: u16 = std::env::var("PLATFORM_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8899);
    // 始终绑定 8899（PLATFORM_PORT 可覆盖），不做端口后挪；旧实例关闭后独占该端口

    // 1. 空闲退出：默认关闭，仅当显式设置 PLATFORM_IDLE_EXIT_SECS 时才启用。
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

    // 2. 装配路由并启动本地服务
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

    // 绑定监听：始终绑定首选端口（默认 8899）。被占用时先心跳核对是否本应用旧实例，
    // 是则调其 /api/shutdown 优雅退出、轮询等待释放，再重试绑定；不是本应用或退出未果
    // 一律不杀陌生进程、不后挪端口，直接退出由用户释放端口后重启。
    let listener = loop {
        match tokio::net::TcpListener::bind(format!("{host}:{port}")).await {
            Ok(listener) => break listener,
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                println!("端口 {port} 被占用，正在关闭本应用旧实例…");
                match port_startup::release_if_own_previous(port).await {
                    Ok(()) => {
                        continue;
                    }
                    Err(reason) => {
                        eprintln!("{reason}；未启用备用端口，请释放端口 {port} 后重新启动。");
                        std::process::exit(1);
                    }
                }
            }
            Err(e) => {
                eprintln!("服务监听失败：{e}，未关闭任何应用");
                std::process::exit(1);
            }
        }
    };
    let (switch_tx, mut switch_rx) = tokio::sync::mpsc::channel::<port_startup::Handoff>(1);
    port_startup::initialize(host.clone(), port, port, switch_tx);

    let loopback_url = format!("http://127.0.0.1:{port}");
    let lan = crate::test_mcp::lan_ip();
    if let Ok(ip) = lan.parse::<std::net::IpAddr>() {
        hana_base_sync::set_local_endpoint(std::net::SocketAddr::new(ip, port));
    }
    let lan_url = if lan != "127.0.0.1" {
        format!("http://{lan}:{port}")
    } else {
        loopback_url.clone()
    };

    // 监听与浏览器入口独立：默认监听所有 IPv4 网卡，但本机浏览器使用回环地址。
    let open_url = loopback_url.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let _ = webbrowser::open(&open_url);
    });

    // 测试 MCP 与主服务共用端口：路由已挂在 http::router 的 /api/mcp/test/:id 上，不再另开 8900。

    println!("=========================================");
    println!("✅ 本地服务已启动，浏览器默认打开: {loopback_url}");
    println!("🔌 测试 MCP: {lan_url}/api/mcp/test/<id>（与主服务共用端口）");
    if host == "0.0.0.0" {
        if lan != "127.0.0.1" {
            println!("🌐 监听所有网卡（0.0.0.0），同网段访问: {lan_url}");
        } else {
            println!("⚠️ 未探测到局域网地址，仅本机回环: {loopback_url}");
        }
        println!("   同网段设备可访问管理端（含凭证页）；只允许本机时设 PLATFORM_HOST=127.0.0.1");
    } else {
        println!("   绑定地址: http://{host}:{port}");
    }
    println!(
        "服务常驻运行：刷新页面、关闭标签页都不会退出；仅在程序内点关闭按钮或手动结束进程时退出。"
    );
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

    // 灯控连接心跳：定时探活已连接设备，及早摘除半开死连接，避免闲置后指令下发失败。
    crate::modules::light::spawn_heartbeat();
    // 灯控自动重连：开启后按配置间隔，对离线设备自动尝试重连。
    crate::modules::light::spawn_reconnect();
    // 恢复本地保存的持续时间定时任务：未到期的重新计时，已到期的立即补执行停止。
    crate::modules::light::restore_base_timers();
    // 理文告警灯：启动后自动检查双表权限与订阅，恢复区域快照和匹配任务。
    #[cfg(feature = "liman_alarm")]
    crate::modules::liman_alarm::spawn_startup_recovery();

    // 长连接由用户在「凭证管理」里手动点「连接」，启动不做自动恢复

    let initial_app = app.clone();
    let mut servers = tokio::task::JoinSet::new();
    servers.spawn(async move {
        axum::serve(
            listener,
            initial_app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
    });
    loop {
        tokio::select! {
            Some((listener,ack))=switch_rx.recv()=>{
                let next=app.clone();
                // Same process/state, no reinitialization or loss of background tasks.
                servers.spawn(async move{axum::serve(listener,next.into_make_service_with_connect_info::<std::net::SocketAddr>()).await});
                let _=ack.send(());
                println!("当前应用已监听8899；原备用端口暂保留，以免中断在途请求");
            },
            result=servers.join_next()=>{
                match result {Some(Ok(Ok(())))=>{},Some(Ok(Err(e)))=>eprintln!("服务监听结束：{e}"),Some(Err(e))=>eprintln!("服务任务异常：{e}"),None=>break}
                if servers.is_empty(){break;}
            }
        }
    }
}

/// 谁在监听这个端口（macOS / Linux 都用 lsof，拿不到就返回 None）。
/// 找可执行文件的真实位置：优先绝对路径，都没有再退回命令名（靠 PATH）。
/// 打包后的 exe 由资源管理器/双击启动，PATH 可能很干净，所以不能只靠 PATH。
fn resolve_cmd(cands: &[String]) -> String {
    for c in cands {
        if std::path::Path::new(c).is_file() {
            return c.clone();
        }
    }
    cands.last().cloned().unwrap_or_else(|| String::new())
}

/// Windows 系统目录下的工具（netstat / taskkill / tasklist / powershell 都在这）。
#[cfg(target_os = "windows")]
fn win_sys(sub: &str) -> String {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    format!("{root}\\System32\\{sub}")
}

/// 谁在监听这个端口：Windows 用 netstat，macOS / Linux 用 lsof。
fn listener_pid(port: u16) -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        let netstat = resolve_cmd(&[win_sys("netstat.exe"), "netstat".to_string()]);
        let out = std::process::Command::new(netstat)
            .args(["-ano", "-p", "tcp"])
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let needle = format!(":{port}");
        let mut pids = std::collections::HashSet::new();
        for line in text.lines() {
            let l = line.trim();
            if !l.to_ascii_uppercase().contains("LISTENING") {
                continue;
            }
            let cols: Vec<&str> = l.split_whitespace().collect();
            if cols.len() < 5 {
                continue;
            }
            // 第二列是本地地址，精确比对端口，避免 :88990 之类误命中
            if !cols[1].ends_with(&needle) {
                continue;
            }
            if let Ok(pid) = cols[cols.len() - 1].parse::<u32>() {
                pids.insert(pid);
            }
        }
        if pids.len() == 1 {
            pids.into_iter().next()
        } else {
            None
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let lsof = if std::path::Path::new("/usr/sbin/lsof").exists() {
            "/usr/sbin/lsof"
        } else {
            "lsof"
        };
        let out = std::process::Command::new(lsof)
            .args(["-nP", "-t", &format!("-iTCP:{port}"), "-sTCP:LISTEN"])
            .output()
            .ok()?;
        let pids: std::collections::HashSet<u32> = String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| line.trim().parse::<u32>().ok())
            .collect();
        if pids.len() == 1 {
            pids.into_iter().next()
        } else {
            None
        }
    }
}

/// 该 pid 的可执行文件（Windows 用 PowerShell / tasklist，其他平台用 ps）。
fn process_exe(pid: u32) -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        let ps = resolve_cmd(&[
            win_sys("WindowsPowerShell\\v1.0\\powershell.exe"),
            win_sys("powershell.exe"),
            "powershell".to_string(),
        ]);
        if let Ok(out) = std::process::Command::new(ps)
            .args([
                "-NoProfile",
                "-Command",
                &format!("(Get-Process -Id {pid} -ErrorAction SilentlyContinue).Path"),
            ])
            .output()
        {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return Some(s);
            }
        }
        // 拿不到完整路径就退回进程名
        let tasklist = resolve_cmd(&[win_sys("tasklist.exe"), "tasklist".to_string()]);
        if let Ok(out) = std::process::Command::new(tasklist)
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
        {
            let s = String::from_utf8_lossy(&out.stdout);
            let first = s.lines().next().unwrap_or("").trim();
            let name = first.split('"').nth(1).unwrap_or("").trim();
            if !name.is_empty() {
                return Some(name.to_string());
            }
        }
        None
    }
    #[cfg(not(target_os = "windows"))]
    {
        // ps 在不同系统上的位置不一样，绝对路径优先，避免 PATH 里没有
        let ps = resolve_cmd(&[
            "/bin/ps".to_string(),
            "/usr/bin/ps".to_string(),
            "ps".to_string(),
        ]);
        let out = std::process::Command::new(ps)
            .args(["-p", &pid.to_string(), "-o", "comm="])
            .output()
            .ok()?;
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }
}
