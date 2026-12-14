//! 理文提单 · 无头浏览器执行。
//!
//! 用 CDP（Chrome DevTools Protocol）驱动本机 Chrome / Edge 的 headless 实例，
//! 真在页面上点：打开登录页 → 填账号密码提交 → 点「IT服务支持 → 基础服务支持」
//! → 输服务单号 → 点查询 → 从结果表里读第一条。
//!
//! 只依赖已有的 `tokio-tungstenite`（WebSocket）与 `reqwest`，不额外装浏览器驱动；
//! 浏览器路径可用环境变量 `LIMAN_BROWSER` 指定。

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::connect_async;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// 浏览器句柄：Drop 时杀掉进程并清掉临时 profile。
pub struct Browser {
    child: Option<Child>,
    port: u16,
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

fn candidates() -> Vec<PathBuf> {
    if let Ok(p) = std::env::var("LIMAN_BROWSER") {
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
    /// 无头模式（后台跑，用户看不见）。
    pub fn launch() -> Result<Self, String> {
        Self::launch_with(true)
    }

    /// `headless = false` 时开一个有界面的浏览器窗口，方便盯着看它到底点了什么。
    pub fn launch_with(headless: bool) -> Result<Self, String> {
        let exe = candidates()
            .into_iter()
            .find(|p| p.is_file())
            .ok_or_else(|| {
                "没找到 Chrome / Edge（可用环境变量 LIMAN_BROWSER 指定浏览器路径）".to_string()
            })?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let profile = std::env::temp_dir().join(format!("liman-cdp-{}-{stamp}", std::process::id()));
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
            .arg("--disable-blink-features=AutomationControlled")
            .arg("--remote-debugging-port=0")
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("--window-size=1360,1000");
        if !headless {
            // 有头模式：窗口放左上角，别挡住任务栏
            cmd.arg("--window-position=80,60").arg("--new-window");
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

        let child = cmd.spawn().map_err(|e| format!("启动浏览器失败：{e}"))?;

        let port_file = profile.join("DevToolsActivePort");
        let deadline = Instant::now() + Duration::from_secs(25);
        while Instant::now() < deadline {
            if let Ok(txt) = std::fs::read_to_string(&port_file) {
                if let Some(port) = txt.lines().next().and_then(|l| l.trim().parse::<u16>().ok()) {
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
        let _ = std::fs::remove_dir_all(&profile);
        Err("浏览器 25 秒内没就绪（可能被安全软件拦了）".into())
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
        let list_url = format!("http://127.0.0.1:{port}/json/list");
        let client = reqwest::Client::new();
        let mut target: Option<String> = None;
        for _ in 0..40 {
            if let Ok(res) = client.get(&list_url).send().await {
                if let Ok(v) = res.json::<Value>().await {
                    if let Some(arr) = v.as_array() {
                        target = arr
                            .iter()
                            .find(|t| t.get("type").and_then(|x| x.as_str()) == Some("page"))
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

    pub async fn frame_tree(&mut self) -> Result<Value, String> {
        let r = self.call("Page.getFrameTree", json!({})).await?;
        // CDP 返回的是 { frameTree: {...} }，取里面的根节点
        Ok(r.get("frameTree").cloned().unwrap_or(r))
    }

    /// 找 URL 命中关键字的第一个子 frame 的 id 与 url。
    pub async fn find_frame(&mut self, key: &str) -> Result<Option<(String, String)>, String> {
        let tree = self.frame_tree().await?;
        fn walk(node: &Value, key: &str, out: &mut Option<(String, String)>) {
            if out.is_some() {
                return;
            }
            if let Some(f) = node.get("frame") {
                let url = f.get("url").and_then(|x| x.as_str()).unwrap_or("");
                let id = f.get("id").and_then(|x| x.as_str()).unwrap_or("");
                if !id.is_empty() && url.to_ascii_lowercase().contains(&key.to_ascii_lowercase()) {
                    *out = Some((id.to_string(), url.to_string()));
                }
            }
            if let Some(kids) = node.get("childFrames").and_then(|x| x.as_array()) {
                for k in kids {
                    walk(k, key, out);
                }
            }
        }
        let mut out = None;
        walk(&tree, key, &mut out);
        Ok(out)
    }

    pub async fn world(&mut self, frame_id: &str) -> Result<i64, String> {
        let r = self
            .call(
                "Page.createIsolatedWorld",
                json!({ "frameId": frame_id, "worldName": "liman" }),
            )
            .await?;
        r.get("executionContextId")
            .and_then(|x| x.as_i64())
            .ok_or_else(|| "拿不到 frame 执行上下文".to_string())
    }

    pub async fn screenshot(&mut self) -> Option<String> {
        let shot = self
            .call(
                "Page.captureScreenshot",
                json!({ "format": "png", "captureBeyondViewport": true }),
            )
            .await
            .ok()?;
        shot.get("data").and_then(|x| x.as_str()).map(|s| s.to_string())
    }
}

async fn wait_for(
    cdp: &mut Cdp,
    ctx: Option<i64>,
    expr: &str,
    timeout: Duration,
) -> Result<Value, String> {
    let deadline = Instant::now() + timeout;
    let mut last = Value::Null;
    loop {
        if let Ok(v) = cdp.eval_in(expr, ctx).await {
            // 表达式给回非空字符串 / 非 null 就算就绪，立刻返回，不空等到超时
            let ready = match &v {
                Value::String(s) => !s.is_empty(),
                Value::Null => false,
                Value::Bool(b) => *b,
                Value::Number(n) => n.as_u64().map(|x| x > 0).unwrap_or(true),
                _ => true,
            };
            if ready {
                return Ok(v);
            }
            last = v;
        }
        if Instant::now() > deadline {
            return Ok(last);
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

fn js_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())
}

/// 登录成功判定：**离开登录页即算成功**，不再依赖菜单文字（理文改版后菜单名会变，
/// 以前只认「IT服务支持」会误判成“账号密码错”）。登录页还残留密码框才算失败。
const HOME_JS: &str = r#"(() => {
  const href = location.href || '';
  const pw = document.querySelector('input[type=password]');
  const txt = (document.body && document.body.innerText) || '';
  const menu = /基础服务支持|IT服务支持|工单|提单/.test(txt);
  const frame = [...document.querySelectorAll('iframe')]
    .some(f => /BasicServiceSupports|BasicService/i.test(f.src || f.getAttribute('src') || ''));
  if (frame || menu) return 'home';
  if (!/login\.html/i.test(href)) return 'home';
  return pw ? 'login' : 'pending';
})()"#;

/// 登录失败时把页面上的错误提示抓出来（各家框架的 toast 类名都试一遍）。
const PAGE_ERR_JS: &str = r#"(() => {
  const out = [];
  const push = (t) => {
    t = (t || '').replace(/\s+/g, ' ').trim();
    if (t && t.length <= 120 && !out.includes(t)) out.push(t);
  };
  ['.el-message', '.el-message__content', '.el-notification__content',
   '.layui-layer-content', '.ant-message-notice-content', '.ivu-message-notice-content',
   '.toast', '.toast-message', '[class*=error]', '[class*=Error]', '[class*=warn]']
    .forEach(s => document.querySelectorAll(s).forEach(el => {
      if (el.offsetParent !== null) push(el.innerText);
    }));
  return out.slice(0, 6);
})()"#;

/// 登录页填表脚本（登录与提单两条流程共用）。
///
/// 理文的「组织」是**下拉选择**、不是输入框：旧版只往 `input[name*=org]` 塞值，
/// 而那个 input 是只读的，等于没选，服务端一律回“账号或密码错误”。
/// 这里改成：点开下拉 → 在弹层里按文本匹配选项 → 点中；文本框才直接填。
/// 同时把提交前的真实表单值 dump 回去，失败时一眼能看出哪个字段没进去。
fn build_login_js(account: &str, password: &str, org: &str) -> String {
    format!(
        r#"(async function(){{
  const ACC = {acc}, PWD = {pwd}, ORG = {org};
  const norm = (s) => (s || '').replace(/\s+/g, '').toLowerCase();
  const vis = (el) => !!(el && el.offsetParent !== null);
  const T = (el) => ((el && (el.innerText || el.value || el.textContent)) || '').trim();
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const out = {{ ok: false, draft: {{}}, notes: [] }};

  const setVal = (el, v) => {{
    try {{
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      if (d && d.set) d.set.call(el, v); else el.value = v;
    }} catch (e) {{ el.value = v; }}
    el.dispatchEvent(new Event('input', {{ bubbles: true }}));
    el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  }};

  const pw = document.querySelector('input[type=password]');
  if (!pw) {{ out.reason = '页面上没有密码框'; return out; }}

  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const orgBox = inputs.find(i => /组织|公司|org|company/i.test(
    (i.placeholder || '') + (i.id || '') + (i.name || '') + (i.getAttribute('aria-label') || '')));
  const isOrg = (i) => i === orgBox;
  let user = inputs.find(i => !isOrg(i) && i !== pw && /账号|帐号|用户|工号|user|account|login/i.test(
    (i.placeholder || '') + (i.id || '') + (i.name || '')));
  if (!user) {{
    user = inputs.find(i => !isOrg(i) && i !== pw && !i.readOnly
      && (i.type === 'text' || i.type === 'tel' || i.type === ''));
  }}
  if (user) {{
    setVal(user, ACC);
    // 理文的登录页按账号自动带出单位：必须让它走完 blur/change 才有请求
    try {{ user.dispatchEvent(new Event('blur', {{ bubbles: true }})); user.blur(); }} catch (e) {{}}
  }} else {{
    out.notes.push('没找到账号框');
  }}
  setVal(pw, PWD);

  // 等系统自动回填单位（最多 3.5s），带出来了就以它为准
  let autoOrg = '';
  if (orgBox) {{
    const dl = Date.now() + 3500;
    while (Date.now() < dl) {{
      autoOrg = (orgBox.value || '').trim();
      if (autoOrg) break;
      await sleep(150);
    }}
    out.notes.push(autoOrg ? ('单位自动带出：' + autoOrg) : '单位没自动带出');
  }}

  // 账号类型：按可见文字点「LM账号」，不猜 value
  let method = '';
  const labels = [...document.querySelectorAll('label,span,em,div')]
    .filter(el => vis(el) && T(el) && T(el).length <= 10);
  const lm = labels.find(el => /^LM\s*账号$/.test(T(el).replace(/\s+/g, '')));
  if (lm) {{ lm.click(); method = 'LM账号'; }}

  // 组织：优先信系统按账号自动带出的单位；没带出来或与手填不一致才去动下拉
  let orgPicked = false;
  if (orgBox) {{
    const cur = (orgBox.value || '').trim();
    const hit2 = (a, b) => !!a && !!b && (norm(a) === norm(b)
      || norm(a).includes(norm(b)) || norm(b).includes(norm(a)));
    if (cur && (!ORG || hit2(cur, ORG))) {{
      orgPicked = true;
      out.notes.push(ORG ? '组织与自动带出的一致' : '组织沿用自动带出的单位');
    }} else {{
      const want = ORG || cur;
      if (want) {{
        orgBox.click();
        await sleep(450);
        const opts = [...document.querySelectorAll(
          'li,dd,[role=option],.el-select-dropdown__item,.ivu-select-item,.ant-select-item-option')]
          .filter(o => vis(o) && T(o) && T(o).length <= 30);
        const hit = opts.find(o => norm(T(o)) === norm(want))
                 || opts.find(o => norm(T(o)).includes(norm(want)))
                 || opts.find(o => norm(want).includes(norm(T(o))));
        if (hit) {{ hit.click(); await sleep(300); orgPicked = true; }}
        else {{
          out.orgOptions = [...new Set(opts.map(o => T(o)))].slice(0, 20);
          out.notes.push('组织下拉没匹配到「' + want + '」');
          if (cur) {{ orgPicked = true; out.notes.push('保留自动带出的「' + cur + '」'); }}
          document.body.click();
        }}
      }} else {{
        out.notes.push('组织为空，页面要求必选');
      }}
    }}
  }} else if (ORG) {{
    out.notes.push('页面上没定位到组织控件');
  }}

  // 提交前留一点时间让单位回填真正落到模型里
  if (orgPicked) await sleep(250);

  out.draft = {{
    account: user ? (user.value || '').slice(0, 32) : '',
    pwdLen: (pw.value || '').length,
    org: orgBox ? (orgBox.value || '') : '',
    orgPicked: orgPicked,
    method: method
  }};

  // 登录页结构（内网环境开发侧看不到页面，靠这段把真实 DOM 带回来定位选择器）
  try {{
    const form = pw.form || pw.closest('form')
      || pw.closest('div.el-form, div.login, div.login-box, div.login-form, div.content, body');
    if (form) {{
      out.formHtml = (form.outerHTML || '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/\s{{2,}}/g, ' ')
        .slice(0, 6000);
    }}
  }} catch (e) {{}}

  const btn = [...document.querySelectorAll('button,input[type=submit],a,div,span')]
    .filter(b => vis(b) && /^(登录|登陆|提交|立即登录)$/.test(T(b)))
    .sort((a, b) => T(a).length - T(b).length)[0];
  if (btn) {{ btn.click(); out.ok = true; out.via = 'button'; return out; }}
  if (pw.form) {{ pw.form.submit(); out.ok = true; out.via = 'form'; return out; }}
  out.reason = '没找到登录按钮';
  return out;
}})()"#,
        acc = js_str(account),
        pwd = js_str(password),
        org = js_str(org)
    )
}

/// 只登录、不查单：登录成功后顺手点进「IT服务支持 → 基础服务支持」，
/// 把页面内容抓回来（标题、地址、菜单、正文、iframe、输入框、截图）。
/// 给「开始登录」按钮做调试用 —— 用户要能看见系统里到底拿到了什么。
pub async fn login_probe(
    login_url: &str,
    account: &str,
    password: &str,
    org_code: &str,
    headless: bool,
) -> Result<Value, String> {
    let t0 = Instant::now();
    let br = Browser::launch_with(headless)?;
    let exe = br.exe_name();
    let mut cdp = Cdp::attach(br.port).await?;
    cdp.call("Page.enable", json!({})).await?;
    cdp.call("Runtime.enable", json!({})).await?;

    let mut steps: Vec<Value> = vec![json!({
        "step": if headless { "启动无头浏览器" } else { "启动浏览器窗口" },
        "browser": exe,
        "ms": t0.elapsed().as_millis() as u64,
    })];

    // 1. 登录页
    cdp.call("Page.navigate", json!({ "url": login_url }))
        .await?;
    let _ = wait_for(
        &mut cdp,
        None,
        "document.readyState === 'complete' ? 'ready' : ''",
        Duration::from_secs(20),
    )
    .await;
    steps.push(json!({
        "step": "打开登录页",
        "url": login_url,
        "title": cdp.eval("document.title").await.unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));

    // 2. 填表提交（与查单流程用同一套选择器）
    let login_js = build_login_js(account, password, org_code);
    let submitted = cdp.eval(&login_js).await?;
    let sub_ok = submitted
        .get("ok")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    let draft = submitted.get("draft").cloned().unwrap_or(Value::Null);
    let org_picked = draft
        .get("orgPicked")
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    steps.push(json!({
        "step": "填入账号密码并提交",
        "ok": sub_ok,
        "via": submitted.get("via").cloned().unwrap_or(Value::Null),
        "reason": submitted.get("reason").cloned().unwrap_or(Value::Null),
        "account": draft.get("account").cloned().unwrap_or(Value::Null),
        "pwdLen": draft.get("pwdLen").cloned().unwrap_or(Value::Null),
        "org": draft.get("org").cloned().unwrap_or(Value::Null),
        "orgPicked": org_picked,
        "method": draft.get("method").cloned().unwrap_or(Value::Null),
        "notes": submitted.get("notes").cloned().unwrap_or(Value::Null),
        "orgOptions": submitted.get("orgOptions").cloned().unwrap_or(Value::Null),
        "formHtml": submitted.get("formHtml").cloned().unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));
    if !sub_ok {
        return Ok(json!({
            "ok": false, "engine": "browser", "stage": "login-form",
            "message": submitted
                .get("reason")
                .and_then(|x| x.as_str())
                .unwrap_or("登录表单没提交成功"),
            "steps": steps,
            "elapsedMs": t0.elapsed().as_millis() as u64,
        }));
    }

    // 3. 等进系统
    let home_js = HOME_JS;
    let mut state = String::new();
    let deadline = Instant::now() + Duration::from_secs(25);
    while Instant::now() < deadline {
        state = cdp
            .eval(home_js)
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        if state == "home" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    let login_ok = state == "home";
    steps.push(json!({
        "step": "登录结果",
        "ok": login_ok,
        "url": cdp.eval("location.href").await.unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));
    if !login_ok {
        // 登录没成也把当前页面抓回去，用户能看到卡在哪个画面（比如错误提示）
        let shot = cdp.screenshot().await;
        let snap = cdp.eval(SNAP_TOP_JS).await.unwrap_or(Value::Null);
        let page_errors = cdp.eval(PAGE_ERR_JS).await.unwrap_or(Value::Null);
        return Ok(json!({
            "ok": false, "engine": "browser", "stage": "login",
            "message": if state == "login" {
                if !org_picked {
                    "登录没通过：组织没选中（登录页要求选公司），请把下拉里显示的公司名填到「组织」"
                } else {
                    "账号或密码没通过，页面还停在登录页"
                }
            } else { "登录后没看到系统首页" },
            "pageErrors": page_errors,
            "draft": draft,
            "finalUrl": snap.get("url").cloned().unwrap_or(Value::Null),
            "title": snap.get("title").cloned().unwrap_or(Value::Null),
            "pageText": snap.get("text").cloned().unwrap_or(Value::Null),
            "menus": snap.get("menus").cloned().unwrap_or(Value::Null),
            "iframes": snap.get("frames").cloned().unwrap_or(Value::Null),
            "shot": shot.map(|b| format!("data:image/png;base64,{b}")).unwrap_or_default(),
            "steps": steps,
            "elapsedMs": t0.elapsed().as_millis() as u64,
        }));
    }

    // 4. 顺手进「基础服务支持」（点不到不影响登录成功判定，只是页面停在首页）
    let menu_js = r#"(() => {
  const has = [...document.querySelectorAll('iframe')].some(f => /BasicServiceSupports/i.test(f.src || f.getAttribute('src') || ''));
  if (has) return 'frame-ready';
  const norm = (s) => (s || '').replace(/\s+/g, '');
  const all = [...document.querySelectorAll('div,span,a,li')].filter(el => el.offsetParent !== null);
  const sub = all.filter(el => norm(el.innerText) === '基础服务支持');
  if (sub.length) { sub[sub.length - 1].click(); return 'clicked-sub'; }
  const top = all.filter(el => norm(el.innerText) === 'IT服务支持');
  if (top.length) { top[top.length - 1].click(); return 'clicked-top'; }
  return 'not-found';
})()"#;
    let mut menu_state = String::new();
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        menu_state = cdp
            .eval(menu_js)
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        if menu_state == "frame-ready" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    let frame = cdp.find_frame("BasicServiceSupports").await?;
    let frame_url = frame.as_ref().map(|f| f.1.clone()).unwrap_or_default();
    steps.push(json!({
        "step": "进入 IT服务支持 / 基础服务支持",
        "ok": frame.is_some(),
        "menuState": menu_state,
        "frameUrl": frame_url,
        "ms": t0.elapsed().as_millis() as u64,
    }));

    // 5. 抓页面内容
    let snap = cdp.eval(SNAP_TOP_JS).await.unwrap_or(Value::Null);
    let mut frame_snap = Value::Null;
    if let Some((frame_id, _)) = frame {
        if let Ok(ctx) = cdp.world(&frame_id).await {
            let _ = wait_for(
                &mut cdp,
                Some(ctx),
                "document.readyState === 'complete' ? 'ready' : ''",
                Duration::from_secs(15),
            )
            .await;
            frame_snap = cdp.eval_in(SNAP_FRAME_JS, Some(ctx)).await.unwrap_or(Value::Null);
        }
    }
    let shot = cdp.screenshot().await;
    let cookies = cdp.eval("document.cookie").await.unwrap_or(Value::Null);

    Ok(json!({
        "ok": true,
        "engine": "browser",
        "cookies": cookies.as_str()
            .map(|c| c.split(';').map(|x| x.trim().split('=').next().unwrap_or("").to_string())
                     .filter(|x| !x.is_empty()).collect::<Vec<_>>())
            .unwrap_or_default(),
        // 提交了哪些字段：账号和登录方式照实说，密码只写「已提交」不落值
        "submitted": [
            {"field": "username", "value": account},
            {"field": "password", "value": "已提交"},
            {"field": "loginMethod", "value": "LM 账号(false)"},
        ],
        "stage": if frame_snap.is_null() { "home" } else { "basic" },
        "message": if frame_snap.is_null() {
            "登录成功（没自动点进基础服务支持，页面停在首页）"
        } else {
            "登录成功，已进入 IT服务支持 / 基础服务支持"
        },
        "finalUrl": snap.get("url").cloned().unwrap_or(Value::Null),
        "title": snap.get("title").cloned().unwrap_or(Value::Null),
        "pageText": snap.get("text").cloned().unwrap_or(Value::Null),
        "menus": snap.get("menus").cloned().unwrap_or(Value::Null),
        "iframes": snap.get("frames").cloned().unwrap_or(Value::Null),
        "frame": frame_snap,
        "shot": shot.map(|b| format!("data:image/png;base64,{b}")).unwrap_or_default(),
        "steps": steps,
        "elapsedMs": t0.elapsed().as_millis() as u64,
    }))
}

/// 顶层页面快照：地址、标题、正文（截断）、可见菜单、iframe 列表。
const SNAP_TOP_JS: &str = r#"(() => {
  const clean = (s) => (s || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const text = clean(document.body ? document.body.innerText : '');
  const items = [...document.querySelectorAll('li,a,span,div')]
    .filter(el => el.offsetParent !== null && el.children.length === 0)
    .map(el => clean(el.innerText))
    .filter(t => t && t.length <= 20);
  return {
    url: location.href,
    title: document.title,
    text: text.slice(0, 4000),
    menus: [...new Set(items)].slice(0, 40),
    frames: [...document.querySelectorAll('iframe')].map(f => f.src || f.getAttribute('src') || '')
  };
})()"#;

/// iframe（基础服务支持列表页）快照：标题、正文、可填写的输入框、按钮。
const SNAP_FRAME_JS: &str = r#"(() => {
  const clean = (s) => (s || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const text = clean(document.body ? document.body.innerText : '');
  const inputs = [...document.querySelectorAll('input')]
    .filter(i => i.offsetParent !== null)
    .map(i => ({ name: i.name || i.id || '', type: i.type || 'text', ph: i.placeholder || '' }));
  const btns = [...document.querySelectorAll('a,button,input[type=button]')]
    .filter(b => b.offsetParent !== null)
    .map(b => clean(b.innerText || b.value || ''))
    .filter(t => t && t.length <= 8);
  return {
    url: location.href,
    title: document.title,
    text: text.slice(0, 4000),
    inputs: inputs.slice(0, 20),
    buttons: [...new Set(btns)].slice(0, 20)
  };
})()"#;

/// 主流程：登录 → 进「基础服务支持」→ 输单号 → 查询 → 取第一条。
pub async fn run(
    login_url: &str,
    account: &str,
    password: &str,
    org_code: &str,
    service_no: &str,
    headless: bool,
) -> Result<Value, String> {
    let t0 = Instant::now();
    let br = Browser::launch_with(headless)?;
    let exe = br.exe_name();
    let mut cdp = Cdp::attach(br.port).await?;
    cdp.call("Page.enable", json!({})).await?;
    cdp.call("Runtime.enable", json!({})).await?;

    let mut steps: Vec<Value> = vec![json!({
        "step": if headless { "启动无头浏览器" } else { "启动浏览器窗口" },
        "browser": exe,
        "ms": t0.elapsed().as_millis() as u64,
    })];

    // 1. 登录页
    cdp.call("Page.navigate", json!({ "url": login_url }))
        .await?;
    let _ = wait_for(
        &mut cdp,
        None,
        "document.readyState === 'complete' ? 'ready' : ''",
        Duration::from_secs(20),
    )
    .await;
    steps.push(json!({
        "step": "打开登录页",
        "url": login_url,
        "title": cdp.eval("document.title").await.unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));

    // 2. 填表并提交
    let login_js = build_login_js(account, password, org_code);
    let submitted = cdp.eval(&login_js).await?;
    let sub_ok = submitted.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
    let draft = submitted.get("draft").cloned().unwrap_or(Value::Null);
    let org_picked = draft
        .get("orgPicked")
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    steps.push(json!({
        "step": "填入账号密码并提交",
        "ok": sub_ok,
        "via": submitted.get("via").cloned().unwrap_or(Value::Null),
        "reason": submitted.get("reason").cloned().unwrap_or(Value::Null),
        "account": draft.get("account").cloned().unwrap_or(Value::Null),
        "pwdLen": draft.get("pwdLen").cloned().unwrap_or(Value::Null),
        "org": draft.get("org").cloned().unwrap_or(Value::Null),
        "orgPicked": org_picked,
        "method": draft.get("method").cloned().unwrap_or(Value::Null),
        "notes": submitted.get("notes").cloned().unwrap_or(Value::Null),
        "orgOptions": submitted.get("orgOptions").cloned().unwrap_or(Value::Null),
        "formHtml": submitted.get("formHtml").cloned().unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));
    if !sub_ok {
        return Ok(json!({
            "ok": false, "engine": "browser", "stage": "login-form",
            "message": submitted.get("reason").and_then(|x| x.as_str()).unwrap_or("登录表单没提交成功"),
            "steps": steps, "elapsedMs": t0.elapsed().as_millis() as u64,
        }));
    }

    // 等进入系统（密码框消失 + 菜单/iframe 出现）
    let home_js = HOME_JS;
    let mut state = String::new();
    let deadline = Instant::now() + Duration::from_secs(25);
    while Instant::now() < deadline {
        state = cdp
            .eval(home_js)
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        if state == "home" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    let login_ok = state == "home";
    steps.push(json!({
        "step": "登录结果",
        "ok": login_ok,
        "url": cdp.eval("location.href").await.unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));
    if !login_ok {
        let page_errors = cdp.eval(PAGE_ERR_JS).await.unwrap_or(Value::Null);
        let msg = if state == "login" {
            if !org_picked {
                "登录没通过：组织没选中（登录页要求选公司），请把下拉里显示的公司名填到「组织」"
            } else {
                "账号或密码没通过，页面还停在登录页"
            }
        } else {
            "登录后没看到系统首页"
        };
        return Ok(json!({
            "ok": false, "engine": "browser", "stage": "login",
            "message": msg, "pageErrors": page_errors, "draft": draft,
            "steps": steps, "elapsedMs": t0.elapsed().as_millis() as u64,
        }));
    }

    // 3. 点菜单：IT服务支持 → 基础服务支持
    let menu_js = r#"(() => {
  const has = [...document.querySelectorAll('iframe')].some(f => /BasicServiceSupports/i.test(f.src || f.getAttribute('src') || ''));
  if (has) return 'frame-ready';
  const norm = (s) => (s || '').replace(/\s+/g, '');
  const all = [...document.querySelectorAll('div,span,a,li')].filter(el => el.offsetParent !== null);
  const sub = all.filter(el => norm(el.innerText) === '基础服务支持');
  if (sub.length) { sub[sub.length - 1].click(); return 'clicked-sub'; }
  const top = all.filter(el => norm(el.innerText) === 'IT服务支持');
  if (top.length) { top[top.length - 1].click(); return 'clicked-top'; }
  return 'not-found';
})()"#;
    let mut menu_state = String::new();
    let deadline = Instant::now() + Duration::from_secs(25);
    while Instant::now() < deadline {
        menu_state = cdp
            .eval(menu_js)
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        if menu_state == "frame-ready" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    let frame = cdp.find_frame("BasicServiceSupports").await?;
    steps.push(json!({
        "step": "进入 IT服务支持 / 基础服务支持",
        "ok": menu_state == "frame-ready" && frame.is_some(),
        "menuState": menu_state,
        "frameUrl": frame.as_ref().map(|f| f.1.clone()).unwrap_or_default(),
        "ms": t0.elapsed().as_millis() as u64,
    }));
    let Some((frame_id, frame_url)) = frame else {
        return Ok(json!({
            "ok": false, "engine": "browser", "stage": "menu",
            "message": "菜单点了但列表页没出来（没找到基础服务支持的 iframe）",
            "menuState": menu_state, "steps": steps, "elapsedMs": t0.elapsed().as_millis() as u64,
        }));
    };
    let ctx = cdp.world(&frame_id).await?;

    // 等列表页本身加载完
    let _ = wait_for(
        &mut cdp,
        Some(ctx),
        "document.readyState === 'complete' ? 'ready' : ''",
        Duration::from_secs(15),
    )
    .await;

    // 4. 输服务单号 + 点查询
    let fill_js = format!(
        r#"(function(){{
  const no = {no};
  const vis = (el) => el.offsetParent !== null && !el.disabled && !el.readOnly;
  const inputs = [...document.querySelectorAll('input')]
    .filter(i => vis(i) && (i.type === 'text' || i.type === '' || i.type === 'search' || i.type === 'tel'));
  if (!inputs.length) return {{ ok: false, reason: '列表页上没有可填的单号输入框' }};
  const near = (el) => ((el.closest('td,th,tr,div,label') || {{}}).innerText || '') + ' ' + (el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '');
  let target = inputs.find(i => /(服务单号|工单号|单据号|单号)/.test(near(i)));
  if (!target) target = inputs[0];
  target.focus();
  target.value = no;
  target.dispatchEvent(new Event('input', {{ bubbles: true }}));
  target.dispatchEvent(new Event('change', {{ bubbles: true }}));
  const btns = [...document.querySelectorAll('a,button,span,div,input[type=button]')]
    .filter(b => b.offsetParent !== null && /^(查询|搜索|查找|查 询)$/.test((b.innerText || b.value || '').replace(/\s+/g, '')));
  if (btns.length) {{ btns[0].click(); return {{ ok: true, field: target.name || target.id || '', clicked: true }}; }}
  const form = target.form;
  if (form) {{ form.submit(); return {{ ok: true, field: target.name || target.id || '', clicked: false }}; }}
  target.dispatchEvent(new KeyboardEvent('keydown', {{ key: 'Enter', keyCode: 13, bubbles: true }}));
  return {{ ok: true, field: target.name || target.id || '', clicked: false }};
}})()"#,
        no = js_str(service_no)
    );
    let filled = cdp.eval_in(&fill_js, Some(ctx)).await?;
    let fill_ok = filled.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
    steps.push(json!({
        "step": "输入服务单号并点查询",
        "ok": fill_ok,
        "field": filled.get("field").cloned().unwrap_or(Value::Null),
        "clicked": filled.get("clicked").cloned().unwrap_or(Value::Null),
        "reason": filled.get("reason").cloned().unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));
    if !fill_ok {
        return Ok(json!({
            "ok": false, "engine": "browser", "stage": "form",
            "frameUrl": frame_url,
            "message": filled.get("reason").and_then(|x| x.as_str()).unwrap_or("单号没填进去"),
            "steps": steps, "elapsedMs": t0.elapsed().as_millis() as u64,
        }));
    }

    // 5. 等结果出现
    let count_js = r#"(() => {
  const rows = document.querySelectorAll('.datagrid-btable tr.datagrid-row');
  if (rows.length) return 'rows:' + rows.length;
  const trs = [...document.querySelectorAll('table tbody tr')].filter(tr => tr.querySelectorAll('td').length > 1);
  if (trs.length) return 'rows:' + trs.length;
  const txt = (document.body && document.body.innerText) || '';
  if (/没有数据|无数据|暂无数据|暂无记录|查无|共\s*0\s*条|No records/i.test(txt)) return 'empty';
  return '';
})()"#;
    let mut row_count = 0u64;
    let deadline = Instant::now() + Duration::from_secs(25);
    while Instant::now() < deadline {
        let state = cdp
            .eval_in(count_js, Some(ctx))
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        if let Some(n) = state.strip_prefix("rows:") {
            row_count = n.trim().parse::<u64>().unwrap_or(1);
            break;
        }
        if state == "empty" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    // 6. 读第一条
    let grab_js = r#"(() => {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const header = [...document.querySelectorAll('.datagrid-header .datagrid-cell')].map(c => clean(c.innerText));
  const rows = [...document.querySelectorAll('.datagrid-btable tr.datagrid-row')];
  if (rows.length) {
    const cells = [...rows[0].querySelectorAll('td .datagrid-cell, td')].map(c => clean(c.innerText));
    return { kind: 'easyui', total: rows.length, columns: header, cells: cells };
  }
  const tbl = document.querySelector('table');
  if (tbl) {
    const th = [...tbl.querySelectorAll('thead th')].map(x => clean(x.innerText));
    const trs = [...tbl.querySelectorAll('tbody tr')].filter(tr => tr.querySelectorAll('td').length > 1);
    if (trs.length) {
      return { kind: 'table', total: trs.length, columns: th, cells: [...trs[0].querySelectorAll('td')].map(td => clean(td.innerText)) };
    }
  }
  return { kind: 'none', total: 0, columns: [], cells: [] };
})()"#;
    let grabbed = cdp.eval_in(grab_js, Some(ctx)).await?;
    let kind = grabbed.get("kind").and_then(|x| x.as_str()).unwrap_or("none");
    let columns: Vec<String> = grabbed
        .get("columns")
        .and_then(|x| x.as_array())
        .map(|a| {
            a.iter()
                .map(|v| v.as_str().unwrap_or_default().to_string())
                .collect()
        })
        .unwrap_or_default();
    let cells: Vec<String> = grabbed
        .get("cells")
        .and_then(|x| x.as_array())
        .map(|a| {
            a.iter()
                .map(|v| v.as_str().unwrap_or_default().to_string())
                .collect()
        })
        .unwrap_or_default();
    let total = grabbed
        .get("total")
        .and_then(|x| x.as_u64())
        .unwrap_or(row_count);

    // 截图：既落盘留档，也直接回一张 data URL 给前端看（前端拿不到本地路径）
    let mut shot_path = String::new();
    let mut shot_data = String::new();
    if let Some(b64) = cdp.screenshot().await {
        if let Ok(bytes) = base64_decode(&b64) {
            let dir = crate::ws_relay::data_root().join(".platform_data").join("liman-shots");
            let _ = std::fs::create_dir_all(&dir);
            let name = format!(
                "ticket-{}-{}.png",
                service_no.replace(|c: char| !c.is_ascii_alphanumeric(), ""),
                chrono::Local::now().format("%Y%m%d-%H%M%S")
            );
            let p = dir.join(name);
            if std::fs::write(&p, bytes).is_ok() {
                shot_path = p.to_string_lossy().to_string();
                prune_shots(&dir, 30);
            }
            shot_data = format!("data:image/png;base64,{b64}");
        }
    }

    let found = !cells.is_empty();
    let mut ticket = serde_json::Map::new();
    if found {
        for (i, v) in cells.iter().enumerate() {
            let k = columns
                .get(i)
                .filter(|s| !s.trim().is_empty())
                .cloned()
                .unwrap_or_else(|| format!("col{}", i + 1));
            ticket.insert(k, Value::String(v.clone()));
        }
    }

    steps.push(json!({
        "step": "读取结果第一条",
        "ok": found,
        "rows": total,
        "kind": kind,
        "ms": t0.elapsed().as_millis() as u64,
    }));

    Ok(json!({
        "ok": true,
        "engine": "browser",
        "stage": "done",
        "found": found,
        "serviceNo": service_no,
        "total": total,
        "count": if found { 1 } else { 0 },
        "ticket": if found { Value::Object(ticket) } else { Value::Null },
        "columns": columns,
        "gridKind": kind,
        "frameUrl": frame_url,
        "queryUrl": frame_url,
        "shot": shot_data,
        "shotPath": shot_path,
        "message": if found {
            format!("在页面上查到服务单 {service_no}，已取第一条")
        } else {
            format!("页面上没查到服务单 {service_no}（表格 0 行）")
        },
        "steps": steps,
        "elapsedMs": t0.elapsed().as_millis() as u64,
    }))
}

/// 截图只留最近 N 张，文件名带时间戳，按名排序即按时间排序。
fn prune_shots(dir: &std::path::Path, keep: usize) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<std::path::PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().map(|x| x == "png").unwrap_or(false))
        .collect();
    if files.len() <= keep {
        return;
    }
    files.sort();
    let drop = files.len() - keep;
    for p in files.into_iter().take(drop) {
        let _ = std::fs::remove_file(p);
    }
}

/// 极简 base64 解码（截图用，避免再引一个依赖）。
fn base64_decode(s: &str) -> Result<Vec<u8>, ()> {
    let mut table = [255u8; 256];
    let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (i, c) in alphabet.iter().enumerate() {
        table[*c as usize] = i as u8;
    }
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for c in s.bytes() {
        if c == b'=' || c == b'\n' || c == b'\r' {
            continue;
        }
        let v = table[c as usize];
        if v == 255 {
            continue;
        }
        buf = (buf << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}
