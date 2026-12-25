//! 本机 Chromium 启动、临时会话和 CDP 通信。

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::connect_async;

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// 浏览器句柄：Drop 时杀掉进程并清掉临时 profile。
pub struct Browser {
    child: Option<Child>,
    pub(super) port: u16,
    profile: PathBuf,
    exe: PathBuf,
    /// 有头模式下窗口多留几秒再关，让用户看清结果；0 表示立刻关。
    hold: u64,
}

impl Drop for Browser {
    fn drop(&mut self) {
        let Some(child) = self.child.take() else {
            return;
        };
        let profile = self.profile.clone();
        let hold = self.hold;
        if hold > 0 {
            // 别在 tokio 线程里 sleep：丢给一个后台线程，睡够再关窗清 profile
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(hold));
                let mut child = child;
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_dir_all(&profile);
            });
            return;
        }
        let mut child = child;
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&profile);
    }
}

fn candidates(env: &str) -> Vec<PathBuf> {
    if let Ok(p) = std::env::var(env) {
        let t = p.trim();
        if !t.is_empty() {
            return vec![PathBuf::from(t)];
        }
    }
    let mut v: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        for base in [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        ] {
            v.push(PathBuf::from(base));
        }
        for env in ["LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"] {
            if let Ok(root) = std::env::var(env) {
                v.push(PathBuf::from(&root).join(r"Google\Chrome\Application\chrome.exe"));
                v.push(PathBuf::from(&root).join(r"Microsoft\Edge\Application\msedge.exe"));
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        for base in [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ] {
            v.push(PathBuf::from(base));
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let path = std::env::var("PATH").unwrap_or_default();
        for name in [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "microsoft-edge",
            "microsoft-edge-stable",
        ] {
            for dir in path.split(':') {
                if dir.is_empty() {
                    continue;
                }
                v.push(PathBuf::from(dir).join(name));
            }
        }
    }
    v
}

impl Browser {
    #[cfg(feature = "qcc")]
    #[allow(dead_code)] // 仅供 qcc 集成测试的隔离浏览器夹具使用
    pub fn launch_qcc() -> Result<Self, String> {
        Self::launch_isolated(true, "QCC_BROWSER", "qcc", false)
    }

    #[cfg(feature = "liman")]
    pub fn launch_with(headless: bool) -> Result<Self, String> {
        Self::launch_isolated(headless, "LIMAN_BROWSER", "liman", true)
    }

    fn launch_isolated(
        headless: bool,
        env: &str,
        label: &str,
        legacy_compat: bool,
    ) -> Result<Self, String> {
        let exe = candidates(env)
            .into_iter()
            .find(|p| p.is_file())
            .ok_or_else(|| format!("没找到 Chrome / Edge（可用环境变量 {env} 指定浏览器路径）"))?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        static PROFILE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let seq = PROFILE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let profile =
            std::env::temp_dir().join(format!("{label}-cdp-{}-{stamp}-{seq}", std::process::id()));
        std::fs::create_dir_all(&profile).map_err(|e| format!("建临时目录失败：{e}"))?;

        let mut cmd = Command::new(&exe);
        if headless {
            cmd.arg("--headless=new").arg("--hide-scrollbars");
        }
        cmd.arg("--disable-gpu")
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--disable-extensions")
            .arg("--disable-background-networking")
            .arg("--disable-sync")
            .arg("--remote-debugging-address=127.0.0.1")
            .arg("--remote-debugging-port=0")
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("--window-size=1360,1000");
        if !headless {
            // 有头模式：窗口放左上角，别挡住任务栏
            cmd.arg("--window-position=80,60").arg("--new-window");
        }
        if legacy_compat {
            cmd.arg("--disable-blink-features=AutomationControlled");
        }
        cmd.arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW：不要弹黑框
            cmd.creation_flags(0x0800_0000);
        }

        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&profile);
                return Err(format!("启动浏览器失败：{e}"));
            }
        };

        let port_file = profile.join("DevToolsActivePort");
        let deadline = Instant::now() + Duration::from_secs(25);
        while Instant::now() < deadline {
            if let Ok(txt) = std::fs::read_to_string(&port_file) {
                if let Some(port) = txt
                    .lines()
                    .next()
                    .and_then(|l| l.trim().parse::<u16>().ok())
                {
                    return Ok(Self {
                        child: Some(child),
                        port,
                        profile,
                        exe,
                        hold: if headless { 0 } else { 12 },
                    });
                }
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&profile);
        Err("浏览器 25 秒内没就绪，请检查浏览器是否可正常启动".into())
    }

    pub fn exe_name(&self) -> String {
        self.exe
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default()
    }
}

/// CDP 客户端：一条 WebSocket，按 id 匹配响应。
pub struct Cdp {
    ws: Ws,
    id: u64,
}

impl Cdp {
    pub async fn attach(port: u16) -> Result<Self, String> {
        Self::attach_page(port, None).await
    }

    #[cfg(feature = "qcc")]
    pub async fn attach_target(port: u16, id: &str) -> Result<Self, String> {
        Self::attach_page(port, Some(id)).await
    }

    /// 连接到浏览器级调试端点（`/json/version` 的 webSocketDebuggerUrl），用于新建 / 关闭标签页。
    #[cfg(feature = "qcc")]
    pub async fn attach_browser(ws_url: &str) -> Result<Self, String> {
        let (ws, _) = connect_async(ws_url)
            .await
            .map_err(|e| format!("连浏览器调试端点失败：{e}"))?;
        Ok(Self { ws, id: 0 })
    }

    /// 在当前浏览器里新建一个空白标签页，返回 targetId（browser 级连接调用）。
    #[cfg(feature = "qcc")]
    pub async fn create_target(&mut self, url: &str) -> Result<String, String> {
        let r = self
            .call("Target.createTarget", json!({ "url": url }))
            .await?;
        r.get("targetId")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string())
            .ok_or_else(|| "未拿到新标签页 id".to_string())
    }

    /// 关闭之前新建的标签页（browser 级连接调用）。
    #[cfg(feature = "qcc")]
    pub async fn close_target(&mut self, id: &str) -> Result<(), String> {
        self.call("Target.closeTarget", json!({ "targetId": id }))
            .await?;
        Ok(())
    }

    async fn attach_page(port: u16, id: Option<&str>) -> Result<Self, String> {
        let list_url = format!("http://127.0.0.1:{port}/json/list");
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()
            .map_err(|e| e.to_string())?;
        let mut target: Option<String> = None;
        for _ in 0..40 {
            if let Ok(res) = client.get(&list_url).send().await {
                if let Ok(v) = res.json::<Value>().await {
                    if let Some(arr) = v.as_array() {
                        target = arr
                            .iter()
                            .find(|t| {
                                t["type"] == "page"
                                    && id.is_none_or(|id| t["id"].as_str() == Some(id))
                            })
                            .and_then(|t| t.get("webSocketDebuggerUrl"))
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string());
                        if target.is_some() {
                            break;
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let target = target.ok_or_else(|| "浏览器调试端口没响应".to_string())?;
        let (ws, _) = connect_async(&target)
            .await
            .map_err(|e| format!("连浏览器调试端口失败：{e}"))?;
        Ok(Self { ws, id: 0 })
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.id += 1;
        let id = self.id;
        let msg = json!({ "id": id, "method": method, "params": params });
        self.ws
            .send(tokio_tungstenite::tungstenite::Message::Text(
                msg.to_string().into(),
            ))
            .await
            .map_err(|e| format!("发 CDP 指令失败：{e}"))?;

        let deadline = Instant::now() + Duration::from_secs(40);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!("{method} 超时"));
            }
            let next = match tokio::time::timeout(left, self.ws.next()).await {
                Ok(n) => n,
                Err(_) => return Err(format!("{method} 超时")),
            };
            let Some(Ok(frame)) = next else {
                return Err(format!("{method}：浏览器连接断了"));
            };
            let txt = match frame {
                tokio_tungstenite::tungstenite::Message::Text(t) => t.to_string(),
                tokio_tungstenite::tungstenite::Message::Close(_) => {
                    return Err(format!("{method}：浏览器主动断开"))
                }
                _ => continue,
            };
            let v: Value = match serde_json::from_str(&txt) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if v.get("id").and_then(|x| x.as_u64()) == Some(id) {
                if let Some(err) = v.get("error") {
                    return Err(format!("{method} 失败：{err}"));
                }
                return Ok(v.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    }

    pub async fn eval(&mut self, expr: &str) -> Result<Value, String> {
        self.eval_in(expr, None).await
    }

    pub async fn eval_in(&mut self, expr: &str, ctx: Option<i64>) -> Result<Value, String> {
        let mut params = json!({
            "expression": expr,
            "returnByValue": true,
            "awaitPromise": true,
            "userGesture": true,
        });
        if let Some(id) = ctx {
            params["contextId"] = json!(id);
        }
        let r = self.call("Runtime.evaluate", params).await?;
        if let Some(ex) = r.get("exceptionDetails") {
            let msg = ex
                .get("exception")
                .and_then(|e| e.get("description"))
                .and_then(|x| x.as_str())
                .unwrap_or("页面脚本报错");
            return Err(msg.to_string());
        }
        Ok(r.get("result")
            .and_then(|x| x.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    /// 当前页面截图，返回 `data:image/jpeg;base64,...`；失败或过大时返回 None。
    pub async fn screenshot(&mut self) -> Option<String> {
        let shot = self
            .call(
                "Page.captureScreenshot",
                json!({ "format": "jpeg", "quality": 80, "captureBeyondViewport": false }),
            )
            .await
            .ok()?;
        shot.get("data")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty() && s.len() <= 512 * 1024)
            .map(|s| format!("data:image/jpeg;base64,{s}"))
    }
}

/// 已开启远程调试端口的本机浏览器：复用当前浏览器，不另起独立进程。
#[cfg(feature = "qcc")]
pub struct RemoteBrowser {
    pub port: u16,
    browser_ws: String,
}

#[cfg(feature = "qcc")]
const REMOTE_PORTS: [u16; 5] = [9222, 9223, 9224, 9229, 9333];

#[cfg(feature = "qcc")]
async fn probe_version(port: u16) -> Option<Value> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(1))
        .build()
        .ok()?;
    let url = format!("http://127.0.0.1:{port}/json/version");
    client
        .get(&url)
        .send()
        .await
        .ok()?
        .json::<Value>()
        .await
        .ok()
}

/// 探测本机正在运行、且开启了远程调试端口的 Chrome / Edge。
/// 端口可用环境变量 `QCC_DEBUG_PORT` 指定；否则依次尝试常见调试端口。
#[cfg(feature = "qcc")]
pub async fn discover_remote_browser() -> Result<RemoteBrowser, String> {
    let mut ports: Vec<u16> = Vec::new();
    if let Ok(p) = std::env::var("QCC_DEBUG_PORT") {
        if let Ok(n) = p.trim().parse::<u16>() {
            ports.push(n);
        }
    }
    ports.extend_from_slice(&REMOTE_PORTS);
    for port in ports {
        let Some(v) = probe_version(port).await else {
            continue;
        };
        let ws = v
            .get("webSocketDebuggerUrl")
            .and_then(|x| x.as_str())
            .unwrap_or_default();
        if ws.starts_with("ws://") || ws.starts_with("wss://") {
            return Ok(RemoteBrowser {
                port,
                browser_ws: ws.to_string(),
            });
        }
    }
    Err("未发现开启远程调试端口的本机浏览器。请用调试模式启动 Chrome / Edge，或设置 QCC_DEBUG_PORT 后重试。".to_string())
}

#[cfg(feature = "qcc")]
impl RemoteBrowser {
    pub async fn attach_browser(&self) -> Result<Cdp, String> {
        Cdp::attach_browser(&self.browser_ws).await
    }
}
