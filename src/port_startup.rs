//! Local browser port-conflict handling. No process is stopped during startup.
use crate::error::ApiResponse;
use axum::{
    extract::{ConnectInfo, Json},
    http::HeaderMap,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot},
};

pub type Handoff = (TcpListener, oneshot::Sender<()>);
struct Control {
    host: String,
    preferred: u16,
    initial: u16,
    actual: Mutex<u16>,
    token: String,
    busy: AtomicBool,
    sender: mpsc::Sender<Handoff>,
}
static CONTROL: OnceLock<Control> = OnceLock::new();
pub fn initialize(host: String, preferred: u16, actual: u16, sender: mpsc::Sender<Handoff>) {
    let _ = CONTROL.set(Control {
        host,
        preferred,
        initial: actual,
        actual: Mutex::new(actual),
        token: crate::credentials::random_bytes(32)
            .expect("系统随机数不可用")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
        busy: AtomicBool::new(false),
        sender,
    });
}
fn local(peer: SocketAddr, h: &HeaderMap, c: &Control, write: bool) -> bool {
    if !peer.ip().is_loopback() {
        return false;
    }
    let host = h.get("host").and_then(|v| v.to_str().ok()).unwrap_or("");
    let port = *c.actual.lock().unwrap();
    if ![
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("127.0.0.1:{}", c.initial),
        format!("localhost:{}", c.initial),
        format!("127.0.0.1:{}", c.preferred),
        format!("localhost:{}", c.preferred),
    ]
    .contains(&host.to_string())
    {
        return false;
    }
    if let Some(origin) = h.get("origin") {
        if origin.to_str().ok() != Some(format!("http://{host}").as_str()) {
            return false;
        }
    } else if write {
        return false;
    }
    if h.get("sec-fetch-site").and_then(|v| v.to_str().ok()) == Some("cross-site") {
        return false;
    }
    true
}
fn owner(port: u16) -> Option<(u32, String)> {
    let pid = crate::listener_pid(port)?;
    let exe = crate::process_exe(pid)?;
    Some((pid, exe))
}
fn owner_name(exe: &str) -> String {
    std::path::Path::new(exe)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("未知应用")
        .to_string()
}
pub async fn status(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
) -> Json<ApiResponse<Value>> {
    let Some(c) = CONTROL.get() else {
        return ApiResponse::fail("启动状态尚未初始化");
    };
    if !local(peer, &h, c, false) {
        return ApiResponse::fail("端口管理仅限本机同源浏览器");
    }
    let actual = *c.actual.lock().unwrap();
    let found = if actual != c.preferred {
        tokio::task::spawn_blocking(move || owner(c.preferred))
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    ApiResponse::ok(
        json!({"preferred":c.preferred,"actual":actual,"conflict":actual!=c.preferred,"canTakeover":actual!=c.preferred&&c.preferred==8899,"busy":c.busy.load(Ordering::SeqCst),"token":c.token,"owner":found.map(|(pid,exe)|json!({"pid":pid,"name":owner_name(&exe)}))}),
    )
}
#[derive(Deserialize)]
pub struct Takeover {
    token: String,
    expected_pid: Option<u32>,
    confirmed: bool,
}
struct BusyGuard(&'static AtomicBool);
impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}
async fn reserve(c: &Control) -> Result<TcpListener, std::io::Error> {
    TcpListener::bind(format!("{}:{}", c.host, c.preferred)).await
}
pub async fn takeover(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Takeover>,
) -> Json<ApiResponse<Value>> {
    let Some(c) = CONTROL.get() else {
        return ApiResponse::fail("启动状态尚未初始化");
    };
    if !local(peer, &h, c, true) || q.token != c.token || !q.confirmed {
        return ApiResponse::fail("必须从本机浏览器明确确认端口切换");
    }
    if c.preferred != 8899 {
        return ApiResponse::fail("仅支持接管默认8899端口");
    }
    if c.busy.swap(true, Ordering::SeqCst) {
        return ApiResponse::fail("正在处理端口切换，请勿重复点击");
    }
    let _guard = BusyGuard(&c.busy);
    if *c.actual.lock().unwrap() == 8899 {
        return ApiResponse::ok(json!({"ready":true,"port":8899,"url":"http://127.0.0.1:8899/"}));
    }
    let result = async {
        let listener = match reserve(c).await {
            Ok(l) => l,
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                let captured = tokio::task::spawn_blocking(|| owner(8899))
                    .await
                    .map_err(|_| "无法核对占用程序")?
                    .ok_or("无法唯一识别占用应用，请手动关闭后再试")?;
                if !safe_owner(q.expected_pid, &captured) {
                    return Err("占用应用已变化或不可安全识别，请刷新提示后重新确认".to_string());
                }
                // Check again immediately before sending the graceful termination request.
                let verified = captured.clone();
                let stopped = tokio::task::spawn_blocking(move || {
                    if owner(8899).as_ref() != Some(&verified) {
                        return Err("占用应用已变化，未关闭任何进程".to_string());
                    }
                    close_owner(verified.0)
                })
                .await
                .map_err(|_| "关闭应用请求未完成")?;
                stopped?;
                let mut bound = None;
                for _ in 0..40 {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    match reserve(c).await {
                        Ok(l) => {
                            bound = Some(l);
                            break;
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {}
                        Err(e) => return Err(format!("绑定8899失败：{e}")),
                    }
                }
                bound.ok_or("占用应用尚未退出，未强制关闭；请保存其内容并手动关闭后重试")?
            }
            Err(e) => return Err(format!("绑定8899失败：{e}")),
        };
        let (tx, rx) = oneshot::channel();
        c.sender
            .send((listener, tx))
            .await
            .map_err(|_| "端口已释放，但当前程序未能启用8899；备用端口服务仍保留")?;
        rx.await
            .map_err(|_| "8899服务启动结果未确认；请检查当前程序")?;
        *c.actual.lock().unwrap() = 8899;
        Ok::<_, String>(json!({"ready":true,"port":8899,"url":"http://127.0.0.1:8899/"}))
    }
    .await;
    match result {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
fn safe_owner(expected: Option<u32>, found: &(u32, String)) -> bool {
    expected == Some(found.0)
        && found.0 > 1
        && found.0 != std::process::id()
        && !found.1.trim().is_empty()
}
fn close_owner(pid: u32) -> Result<(), String> {
    // No forced termination, process-tree kill or broad process-name matching.
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut c = std::process::Command::new(crate::win_sys("taskkill.exe"));
        c.args(["/PID", &pid.to_string()]);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut command = {
        let mut c = std::process::Command::new(crate::resolve_cmd(&[
            "/bin/kill".to_string(),
            "/usr/bin/kill".to_string(),
            "kill".to_string(),
        ]));
        c.args(["-TERM", &pid.to_string()]);
        c
    };
    let output = command
        .output()
        .map_err(|e| format!("无法请求关闭应用：{e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "占用应用未关闭：{}；请手动保存并关闭应用后重试",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

/// 心跳身份判定：只有对面回 `app=="platform"`、pid 不是自身也不是 init(1)，
/// 且（能取到监听 pid 时）与心跳 pid 一致，才认定是本应用的旧实例。
fn heartbeat_identity(v: &Value) -> (String, Option<u32>) {
    let body = v.get("data").unwrap_or(v);
    let app = body["app"].as_str().unwrap_or("").to_string();
    let pid = body["pid"].as_u64().map(|x| x as u32);
    (app, pid)
}

fn own_instance(
    app: &str,
    remote_pid: Option<u32>,
    local_pid: u32,
    listener_pid: Option<u32>,
) -> bool {
    if app != "platform" {
        return false;
    }
    if remote_pid == Some(local_pid) || remote_pid == Some(1) {
        return false;
    }
    match (listener_pid, remote_pid) {
        (Some(lp), Some(rp)) => lp == rp,
        _ => true,
    }
}

/// 启动期自检：首选端口被占用时，仅在确认对面是本应用旧实例后调用其 `/api/shutdown`
/// 优雅退出，轮询等待端口释放；接口退出未果再兜底发 TERM。
/// 返回 Ok(()) 表示端口已空闲可重试绑定；Err 说明占用者不是本应用或未能释放，上层直接退出。
pub async fn release_if_own_previous(port: u16) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|_| "连接初始化失败".to_string())?;
    let base = format!("http://127.0.0.1:{port}");
    let ping = client
        .get(format!("{base}/api/ping"))
        .send()
        .await
        .map_err(|_| "占用端口的程序不响应本应用心跳，未关闭".to_string())?;
    let v: Value = ping
        .json()
        .await
        .map_err(|_| "心跳响应无法识别，未关闭占用程序".to_string())?;
    // 心跳统一包在 `data` 内；兼容更早版本把 app/pid 直接放在顶层。
    let (app, remote_pid) = heartbeat_identity(&v);
    let local_pid = std::process::id();
    let listener_pid = crate::listener_pid(port);
    if !own_instance(&app, remote_pid, local_pid, listener_pid) {
        let owner = owner(port)
            .map(|(pid, exe)| format!("pid={}, 程序={}", pid, owner_name(&exe)))
            .unwrap_or_else(|| "取不到占用进程".to_string());
        let listener = listener_pid.map_or("未知".to_string(), |p| p.to_string());
        return Err(format!("占用端口的不是本应用旧实例（心跳 app={:?}，自报 pid={:?}，监听 pid={}；{}），未关闭；请手动释放该端口后重启。",app,remote_pid,listener,owner));
    }
    // 优先走程序自身的关闭接口优雅退出
    let _ = client.post(format!("{base}/api/shutdown")).send().await;
    let ping_url = format!("{base}/api/ping");
    let mut released = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if !client.get(&ping_url).send().await.is_ok() {
            released = true;
            break;
        }
    }
    // 关闭接口退出未果：已确认是本应用 pid，再兜底发 TERM
    if !released {
        if let Some(pid) = remote_pid {
            let _ = tokio::task::spawn_blocking(move || close_owner(pid)).await;
            for _ in 0..20 {
                tokio::time::sleep(Duration::from_millis(150)).await;
                if !client.get(&ping_url).send().await.is_ok() {
                    released = true;
                    break;
                }
            }
        }
    }
    if released {
        Ok(())
    } else {
        Err("旧实例未能退出，未强制关闭；请保存内容后手动关闭再启动".to_string())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Control {
        let (tx, _) = mpsc::channel(1);
        Control {
            host: "127.0.0.1".into(),
            preferred: 8899,
            initial: 8900,
            actual: Mutex::new(8900),
            token: "test".into(),
            busy: AtomicBool::new(false),
            sender: tx,
        }
    }
    #[test]
    fn local_write_boundary() {
        let c = fixture();
        let mut h = HeaderMap::new();
        h.insert("host", "127.0.0.1:8900".parse().unwrap());
        assert!(local("127.0.0.1:10".parse().unwrap(), &h, &c, false));
        assert!(!local("127.0.0.1:10".parse().unwrap(), &h, &c, true));
        h.insert("origin", "http://127.0.0.1:8900".parse().unwrap());
        assert!(local("127.0.0.1:10".parse().unwrap(), &h, &c, true));
        assert!(!local("10.0.0.1:10".parse().unwrap(), &h, &c, true));
        h.insert("origin", "https://evil.invalid".parse().unwrap());
        assert!(!local("127.0.0.1:10".parse().unwrap(), &h, &c, true));
    }
    #[test]
    fn pid_must_match_and_never_self() {
        assert!(!safe_owner(None, &(10, "app".into())));
        assert!(!safe_owner(Some(20), &(10, "app".into())));
        assert!(!safe_owner(Some(1), &(1, "app".into())));
        assert!(!safe_owner(
            Some(std::process::id()),
            &(std::process::id(), "app".into())
        ));
        assert!(safe_owner(Some(u32::MAX), &(u32::MAX, "app".into())));
    }
    #[test]
    fn busy_guard_releases() {
        let flag = Box::leak(Box::new(AtomicBool::new(true)));
        {
            let _g = BusyGuard(flag);
        }
        assert!(!flag.load(Ordering::SeqCst));
    }
    #[test]
    fn own_instance_boundary() {
        let me = std::process::id();
        assert!(
            !own_instance("other", Some(10), me, Some(10)),
            "非本应用不认定"
        );
        assert!(
            !own_instance("platform", Some(me), me, Some(me)),
            "自身不关闭"
        );
        assert!(
            !own_instance("platform", Some(1), me, Some(1)),
            "init 进程不关闭"
        );
        assert!(
            !own_instance("platform", Some(20), me, Some(21)),
            "监听 pid 与心跳 pid 不一致不关闭"
        );
        assert!(
            own_instance("platform", Some(20), me, Some(20)),
            "一致且合法才认定旧实例"
        );
        assert!(
            own_instance("platform", Some(20), me, None),
            "取不到监听 pid 时以心跳 pid 为准"
        );
        assert!(
            own_instance("platform", None, me, None),
            "取不到 pid 时以心跳 app 为准"
        );
    }
    #[test]
    fn heartbeat_unwraps_data() {
        let wrapped =
            serde_json::json!({"success":true,"message":"ok","data":{"app":"platform","pid":20}});
        let (app, pid) = heartbeat_identity(&wrapped);
        assert_eq!(app, "platform");
        assert_eq!(pid, Some(20));
        let top = serde_json::json!({"app":"platform","pid":21});
        let (app2, pid2) = heartbeat_identity(&top);
        assert_eq!(app2, "platform");
        assert_eq!(pid2, Some(21));
        let empty = serde_json::json!({"success":true});
        let (app3, pid3) = heartbeat_identity(&empty);
        assert_eq!(app3, "");
        assert_eq!(pid3, None);
    }
}
