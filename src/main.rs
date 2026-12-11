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
    // 实际监听端口：默认 8899，被占用时可能自动往后挪
    let mut actual_port = port;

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

    // 3. 拿端口：被旧实例占着就结束它；被别的程序占着就往后挪，绝不把用户送到别人的页面上。
    let listener = loop {
        let addr = format!("{host}:{actual_port}");
        match tokio::net::TcpListener::bind(&addr).await {
            Ok(l) => break l,
            Err(e) => {
                let probe = format!("http://127.0.0.1:{actual_port}/api/ping");
                let mut alive = false;
                let mut same_app_pid: Option<u32> = None;
                if let Ok(resp) = reqwest::Client::new()
                    .get(&probe)
                    .timeout(Duration::from_secs(3))
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        alive = true;
                        if let Ok(v) = resp.json::<serde_json::Value>().await {
                            if v["data"]["app"] == "platform" {
                                same_app_pid = v["data"]["pid"].as_u64().map(|x| x as u32);
                            }
                        }
                    }
                }
                let pid = same_app_pid.or_else(|| listener_pid(actual_port));
                let exe = pid.and_then(process_exe);
                // 对面是不是同一个程序：优先看 /api/ping 回里的 app 标识（跨平台可靠），
                // 老版本没有这个字段时退回进程名比较。
                let same_app =
                    same_app_pid.is_some() || exe.as_deref().map(is_same_program).unwrap_or(false);

                if same_app {
                    match pid {
                        Some(pid) => {
                            println!(
                                "端口 {actual_port} 上是本程序的旧实例（pid {pid}），先结束它，再由当前这份代码接管…"
                            );
                            let kill_err = kill_pid(pid);
                            if !kill_err.is_empty() {
                                println!("结束旧实例失败：{kill_err}");
                            }
                            let mut freed = false;
                            for _ in 0..40 {
                                tokio::time::sleep(Duration::from_millis(150)).await;
                                if tokio::net::TcpListener::bind(&addr).await.is_ok() {
                                    freed = true;
                                    break;
                                }
                            }
                            if freed {
                                continue;
                            }
                            eprintln!("旧实例结束失败，端口 {actual_port} 仍被占用：{e}");
                        }
                        None => {
                            println!("端口 {actual_port} 上是本程序的旧实例，但拿不到进程号，只能换端口");
                        }
                    }
                } else {
                    match (pid, exe) {
                        (Some(pid), Some(exe)) => {
                            println!("端口 {actual_port} 被 {exe}（pid {pid}）占用，换端口启动");
                        }
                        (Some(pid), None) => {
                            println!("端口 {actual_port} 被 pid {pid} 占用，换端口启动");
                        }
                        (None, _) => {
                            if alive {
                                println!("端口 {actual_port} 被别的程序占用，换端口启动");
                            } else {
                                eprintln!("端口 {actual_port} 不能用：{e}");
                            }
                        }
                    }
                }

                // 往后找可用端口
                let mut next = None;
                for p in (actual_port + 1)..=(actual_port + 10) {
                    if let Ok(l) = tokio::net::TcpListener::bind(format!("{host}:{p}")).await {
                        actual_port = p;
                        next = Some(l);
                        break;
                    }
                }
                match next {
                    Some(l) => {
                        println!("已改用端口 {actual_port}");
                        break l;
                    }
                    None => {
                        eprintln!("{port}–{} 都被占用，服务起不来", port + 10);
                        std::process::exit(1);
                    }
                }
            }
        }
    };

    let local_url = format!("http://127.0.0.1:{actual_port}");

    // 4. 延迟打开默认浏览器（用真实端口）
    let open_url = local_url.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let _ = webbrowser::open(&open_url);
    });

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
/// 找可执行文件的真实位置：优先绝对路径，都没有再退回命令名（靠 PATH）。
/// 打包后的 exe 由资源管理器/双击启动，PATH 可能很干净，所以不能只靠 PATH。
fn resolve_cmd(cands: &[String]) -> String {
    for c in cands {
        if std::path::Path::new(c).is_file() {
            return c.clone();
        }
    }
    cands
        .last()
        .cloned()
        .unwrap_or_else(|| String::new())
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
                return Some(pid);
            }
        }
        None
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
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .next()?
            .trim()
            .parse::<u32>()
            .ok()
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
        let ps = resolve_cmd(&["/bin/ps".to_string(), "/usr/bin/ps".to_string(), "ps".to_string()]);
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

/// 结束进程：Windows 用 taskkill，其他平台 kill -9。返回空串表示成功，否则是失败原因。
fn kill_pid(pid: u32) -> String {
    #[cfg(target_os = "windows")]
    let out = std::process::Command::new(resolve_cmd(&[
        win_sys("taskkill.exe"),
        "taskkill".to_string(),
    ]))
    .args(["/PID", &pid.to_string(), "/F"])
    .output();
    #[cfg(not(target_os = "windows"))]
    let out = std::process::Command::new(resolve_cmd(&[
        "/bin/kill".to_string(),
        "/usr/bin/kill".to_string(),
        "kill".to_string(),
    ]))
    .args(["-9", &pid.to_string()])
    .output();

    match out {
        Ok(o) if o.status.success() => String::new(),
        Ok(o) => {
            let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if err.is_empty() { stdout } else { err }
        }
        Err(e) => format!("结束进程的命令无法执行：{e}"),
    }
}

/// 旧实例是不是「同一个程序」：比文件名（Windows 上带 .exe，大小写也不敏感）。
fn is_same_program(exe: &str) -> bool {
    let name = std::path::Path::new(exe)
        .file_name()
        .and_then(|x| x.to_str())
        .unwrap_or("");
    name.eq_ignore_ascii_case("platform") || name.eq_ignore_ascii_case("platform.exe")
}

