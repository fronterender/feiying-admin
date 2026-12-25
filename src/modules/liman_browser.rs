//! 理文提单 · 无头浏览器执行。
//!
//! 用 CDP（Chrome DevTools Protocol）驱动本机 Chrome / Edge 的 headless 实例，
//! 真在页面上点：打开登录页 → 填账号密码提交 → 点「IT服务支持 → 基础服务支持」
//! → 输服务单号 → 点查询 → 从结果表里读第一条。
//!
//! 只依赖已有的 `tokio-tungstenite`（WebSocket）与 `reqwest`，不额外装浏览器驱动；
//! 浏览器路径可用环境变量 `LIMAN_BROWSER` 指定。

use std::time::{Duration, Instant};

use super::chromium::{Browser, Cdp};
use serde_json::{json, Value};

impl Cdp {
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
}

/// 截图只随本次网页请求返回，不写磁盘，也不作为 MCP 文本输出。
struct StepShots<'a> {
    enabled: bool,
    account: &'a str,
    password: &'a str,
    items: Vec<Value>,
}

impl<'a> StepShots<'a> {
    fn new(enabled: bool, account: &'a str, password: &'a str) -> Self {
        Self {
            enabled,
            account,
            password,
            items: Vec::new(),
        }
    }

    async fn capture(&mut self, cdp: &mut Cdp, step: &str, t0: Instant, login_page: bool) {
        if !self.enabled || self.items.len() >= 12 {
            return;
        }
        let ms = t0.elapsed().as_millis() as u64;
        // 不改 input 的真实值，不触发事件；只往各文档绘制临时遮罩。
        let mask = format!(
            "{SHOT_MASK_JS}({}, {}, {login_page})",
            js_str(self.account),
            js_str(self.password)
        );
        let cleanup = "window.__limanShotMask?.forEach(el => el.remove()); delete window.__limanShotMask; true";
        let mut mask_ctx = None;
        let capture = tokio::time::timeout(Duration::from_secs(4), async {
            for _ in 0..3 {
                let tree = cdp.frame_tree().await.ok()?;
                let frame_id = tree["frame"]["id"].as_str()?;
                if let Ok(ctx) = cdp.world(frame_id).await {
                    mask_ctx = Some(ctx);
                    // 在隔离上下文脱敏，不把比对用的凭据交给页面脚本。
                    if cdp
                        .eval_in(&mask, Some(ctx))
                        .await
                        .ok()
                        .and_then(|v| v.as_bool())
                        == Some(true)
                    {
                        let image = cdp.screenshot().await;
                        // 跳转中的图片可能没遮罩；旧上下文失效时丢弃后重试。
                        let still_masked = cdp
                            .eval_in(
                                "window.__limanShotMask?.every(el => el.isConnected) === true",
                                Some(ctx),
                            )
                            .await
                            .ok()
                            .and_then(|v| v.as_bool())
                            == Some(true);
                        if image.is_some() && still_masked {
                            return image;
                        }
                    }
                    let _ = cdp.eval_in(cleanup, Some(ctx)).await;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            None
        })
        .await
        .ok()
        .flatten();
        if let Some(ctx) = mask_ctx {
            let _ =
                tokio::time::timeout(Duration::from_millis(700), cdp.eval_in(cleanup, Some(ctx)))
                    .await;
        }
        self.items
            .push(json!({ "step": step, "ms": ms, "image": capture }));
    }

    fn finish(
        self,
        result: Result<Value, String>,
        t0: Instant,
        steps: &[Value],
    ) -> Result<Value, String> {
        if self.items.is_empty() {
            return result;
        }
        let mut data = result.unwrap_or_else(|message| {
            json!({
                "ok": false, "engine": "browser", "stage": "browser", "message": message,
                "steps": steps, "elapsedMs": t0.elapsed().as_millis() as u64,
            })
        });
        data["screenshots"] = json!(self.items);
        Ok(data)
    }
}

const SHOT_MASK_JS: &str = r#"((account, password, loginPage) => {
  window.__limanShotMask?.forEach(el => el.remove());
  const masks = window.__limanShotMask = [];
  const secrets = [account, password].filter(Boolean);
  const containsSecret = value => secrets.some(secret => String(value || '').includes(secret));
  function maskDoc(doc) {
    const parent = doc.documentElement;
    if (!parent) return;
    const layer = doc.createElement('div');
    layer.style.cssText = 'position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;overflow:hidden!important';
    const cover = rect => {
      if (!rect.width || !rect.height) return;
      const box = doc.createElement('span');
      box.style.cssText = `position:absolute!important;display:block!important;left:${rect.left - 2}px!important;top:${rect.top - 2}px!important;width:${rect.width + 4}px!important;height:${rect.height + 4}px!important;background:#e4e8ee!important;opacity:1!important`;
      layer.appendChild(box);
    };
    for (const field of doc.querySelectorAll('input, textarea, [contenteditable]')) {
      if (field.type === 'password' || containsSecret(field.value ?? field.textContent) ||
          (loginPage && !/^(button|submit|reset|checkbox|radio|hidden)$/i.test(field.type || ''))) {
        for (const rect of field.getClientRects()) cover(rect);
      }
    }
    if (doc.body) {
      const walker = doc.createTreeWalker(doc.body, 4);
      for (let text; (text = walker.nextNode());) {
        if (!containsSecret(text.nodeValue)) continue;
        const range = doc.createRange();
        range.selectNodeContents(text);
        for (const rect of range.getClientRects()) cover(rect);
      }
    }
    for (const frame of doc.querySelectorAll('iframe, frame')) {
      let child;
      try { child = frame.contentDocument; } catch (_) {}
      if (child?.documentElement) maskDoc(child);
      else for (const rect of frame.getClientRects()) cover(rect);
    }
    parent.appendChild(layer);
    masks.push(layer);
  }
  maskDoc(document);
  return masks.length > 0;
})"#;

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
  // 示例登录提交先显示回执，再跳到首页；回执不是页面截图所需的系统首页。
  if (location.pathname === '/api/modules/liman/demo/login') return 'pending';
  const PWS = [...document.querySelectorAll('input[type=password]')];
  const pw = PWS.find(i => i.offsetParent !== null) || PWS[0] || null;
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
/// 页面真正就绪：已经落到登录页（index.html 会重定向到 login.html）、
/// 密码框和登录按钮都可见、文档加载完成。比只看 readyState 靠谱得多。
const LOGIN_READY_JS: &str = r#"(() => {
  const vis = (el) => !!(el && el.offsetParent !== null);
  const PWS = [...document.querySelectorAll('input[type=password]')];
  const pw = PWS.find(i => i.offsetParent !== null) || PWS[0] || null;
  if (document.readyState !== 'complete') return '';
  if (!vis(pw)) return '';
  const txt = ((document.body && document.body.innerText) || '');
  const btn = [...document.querySelectorAll('button,input[type=submit],a,div,span')]
    .filter(b => vis(b) && /^(登录|登陆|提交|立即登录)$/.test(((b.innerText || b.value || '') + '').replace(/\s+/g, '')))
    .length > 0;
  if (!btn && !/登录|登陆/.test(txt)) return '';
  return 'ready';
})()"#;

/// 提交：校验密码真的在框里，再点「登录」。优先点表单里的按钮，返回按钮坐标备用。
const LOGIN_SUBMIT_JS: &str = r#"(() => {
  const vis = (el) => !!(el && el.offsetParent !== null);
  const T = (el) => ((el && (el.innerText || el.value || el.textContent)) || '').replace(/\s+/g, '');
  const PWS = [...document.querySelectorAll('input[type=password]')];
  const pw = PWS.find(i => i.offsetParent !== null) || PWS[0] || null;
  const out = { ok: false, pwdLen: pw ? (pw.value || '').length : -1 };
  if (pw && out.pwdLen <= 0) { out.reason = '密码框是空的，密码没输入进去'; return out; }
  const form = (pw && (pw.form || pw.closest('form'))) || null;
  const cands = [...document.querySelectorAll('button,input[type=submit],a,div,span,li')]
    .filter(b => vis(b) && /^(登录|登陆|提交|立即登录)$/.test(T(b)))
    .map(b => ({ el: b, inForm: !!(form && form.contains(b)), tag: b.tagName, cls: b.className || '' }));
  cands.sort((a, b) => (Number(b.inForm) - Number(a.inForm)) || (T(a.el).length - T(b.el).length));
  const pick = cands[0];
  if (!pick) {
    if (pw && pw.form) { pw.form.submit(); out.ok = true; out.via = 'form'; return out; }
    out.reason = '没找到登录按钮';
    return out;
  }
  const r = pick.el.getBoundingClientRect();
  out.btn = {
    tag: pick.tag,
    cls: String(pick.cls).slice(0, 60),
    text: T(pick.el),
    inForm: pick.inForm,
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    w: Math.round(r.width),
    h: Math.round(r.height)
  };
  try { pick.el.scrollIntoView({ block: 'center' }); } catch (e) {}
  pick.el.click();
  out.ok = true;
  out.via = 'button';
  return out;
})()"#;

/// 密码框里到底有几个字符（用于确认键盘输入真的落进去了）。
const PWD_LEN_JS: &str = r#"(() => {
  const all = [...document.querySelectorAll('input[type=password]')];
  const p = all.find(i => i.offsetParent !== null) || all[0] || null;
  return p ? (p.value || '').length : -1;
})()"#;

/// 登录页填表脚本（**准备阶段**）：装接口记录钩子 → 填账号 → 触发出单位 →
/// 选账号类型 → 处理组织 → 清空并聚焦密码框（密码由 CDP 真实键盘输入）。
///
/// 理文的「组织」是**下拉选择**、不是输入框：只往 `input[name*=org]` 塞值等于没选，
/// 服务端一律回“账号或密码错误”。这里仍然：填完账号等系统按账号带出单位，
/// 带出来了就以它为准，只有不一致才去动下拉。
fn build_login_prep_js(account: &str, org: &str, saved: bool) -> String {
    format!(
        r#"(async function(){{
  const ACC = {acc}, ORG = {org};
  const norm = (s) => (s || '').replace(/\s+/g, '').toLowerCase();
  const vis = (el) => !!(el && el.offsetParent !== null);
  const T = (el) => ((el && (el.innerText || el.value || el.textContent)) || '').trim();
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const out = {{ ok: false, draft: {{}}, notes: [] }};
  const note = (s) => out.notes.push(s);

  // 记录登录接口的请求与响应：页面在客户内网、开发侧连不上，靠这段定位真因
  try {{
    if ({record_net} && !window.__LM_NET__) {{
      const log = window.__LM_NET__ = [];
      const cut = (s) => (typeof s === 'string' ? s : '').slice(0, 600);
      const mask = (b) => b.replace(/("(?:password|pwd|passWord)"\s*:\s*")[^"]*(")/gi, '$1***$2');
      const rec = (o) => {{ try {{ log.push(o); while (log.length > 15) log.shift(); }} catch (e) {{}} }};
      try {{
        const of = window.fetch;
        if (of) window.fetch = function (input, init) {{
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const it = {{ t: 'fetch', url: String(url).slice(0, 300) }};
          try {{
            const b = init && init.body;
            if (typeof b === 'string') {{ it.bodyLen = b.length; it.pwd = /password|pwd/i.test(b); it.body = mask(cut(b)); }}
          }} catch (e) {{}}
          return of.apply(this, arguments).then(function (r) {{
            it.status = r.status;
            try {{ r.clone().text().then(function (t) {{ it.resp = cut(t); rec(it); }}, function () {{ rec(it); }}); }}
            catch (e) {{ rec(it); }}
            return r;
          }}, function (e) {{ it.err = String(e); rec(it); throw e; }});
        }};
      }} catch (e) {{}}
      try {{
        const ox = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function (m, u) {{
          this.__lm = {{ t: 'xhr', m: String(m), url: String(u || '').slice(0, 300) }};
          return ox.apply(this, arguments);
        }};
        XMLHttpRequest.prototype.send = function (b) {{
          const it = this.__lm || {{ t: 'xhr' }};
          try {{
            if (typeof b === 'string') {{ it.bodyLen = b.length; it.pwd = /password|pwd/i.test(b); it.body = mask(cut(b)); }}
          }} catch (e) {{}}
          this.addEventListener('loadend', function () {{
            try {{ it.status = this.status; it.resp = cut(this.responseText || ''); }} catch (e) {{}}
            rec(it);
          }});
          return os.apply(this, arguments);
        }};
      }} catch (e) {{}}
    }}
  }} catch (e) {{}}

  const setVal = (el, v) => {{
    try {{
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      if (d && d.set) d.set.call(el, v); else el.value = v;
    }} catch (e) {{ el.value = v; }}
    el.dispatchEvent(new Event('input', {{ bubbles: true }}));
    el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  }};

  const PWS = [...document.querySelectorAll('input[type=password]')];
  const pw = PWS.find(i => i.offsetParent !== null) || PWS[0] || null;
  if (!pw) {{ out.reason = '页面上没有密码框（可能还没跳到登录页）'; return out; }}
  out.pwCount = PWS.length;
  out.pwVisible = (pw.offsetParent !== null);
  if (!out.pwVisible) note('密码框不可见（共 ' + PWS.length + ' 个），可能填到了隐藏框');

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
    note('没找到账号框');
  }}

  // 等系统自动回填单位（最多 4s），带出来了就以它为准
  let autoOrg = '';
  if (orgBox) {{
    const dl = Date.now() + 4000;
    while (Date.now() < dl) {{
      autoOrg = (orgBox.value || '').trim();
      if (autoOrg) break;
      await sleep(150);
    }}
    note(autoOrg ? ('单位自动带出：' + autoOrg) : '单位没自动带出');
  }}

  // 账号类型：按可见文字点「LM账号」，点完读回真实选中状态
  let method = '';
  const labels = [...document.querySelectorAll('label,span,em,div')]
    .filter(el => vis(el) && T(el) && T(el).length <= 10);
  const lm = labels.find(el => /^LM\s*账号$/.test(T(el).replace(/\s+/g, '')));
  if (lm) {{ lm.click(); method = 'LM账号'; }}
  try {{
    const radios = [...document.querySelectorAll('input[type=radio][name]')]
      .filter(r => /loginMethod|method|type/i.test(r.name || ''));
    const on = radios.find(r => r.checked);
    if (on) {{ method = (on.value === 'true' ? '域账号' : on.value === 'false' ? 'LM账号' : String(on.value)); }}
    else if (radios.length) {{ note('账号类型 radio 一个都没选中'); }}
  }} catch (e) {{}}

  // 组织：优先信系统按账号自动带出的单位；没带出来或与手填不一致才去动下拉
  let orgPicked = false;
  if (orgBox) {{
    const cur = (orgBox.value || '').trim();
    const hit2 = (a, b) => !!a && !!b && (norm(a) === norm(b)
      || norm(a).includes(norm(b)) || norm(b).includes(norm(a)));
    if (cur && (!ORG || hit2(cur, ORG))) {{
      orgPicked = true;
      note(ORG ? '组织与自动带出的一致' : '组织沿用自动带出的单位');
    }} else {{
      const want = ORG || cur;
      if (want) {{
        orgBox.click();
        await sleep(500);
        const opts = [...document.querySelectorAll(
          'li,dd,[role=option],.el-select-dropdown__item,.ivu-select-item,.ant-select-item-option')]
          .filter(o => vis(o) && T(o) && T(o).length <= 30);
        const hit = opts.find(o => norm(T(o)) === norm(want))
                 || opts.find(o => norm(T(o)).includes(norm(want)))
                 || opts.find(o => norm(want).includes(norm(T(o))));
        if (hit) {{ hit.click(); await sleep(350); orgPicked = true; }}
        else {{
          out.orgOptions = [...new Set(opts.map(o => T(o)))].slice(0, 20);
          note('组织下拉没匹配到「' + want + '」');
          if (cur) {{ orgPicked = true; note('保留自动带出的「' + cur + '」'); }}
          try {{ document.body.click(); }} catch (e) {{}}
        }}
      }} else {{
        note('组织为空，页面要求必选');
      }}
    }}
  }} else if (ORG) {{
    note('页面上没定位到组织控件');
  }}

  // 密码：只清空并聚焦，字符交给 CDP 真实键盘输入（受控组件最稳）
  try {{
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(pw), 'value');
    if (d && d.set) d.set.call(pw, ''); else pw.value = '';
    pw.dispatchEvent(new Event('input', {{ bubbles: true }}));
    pw.focus();
    pw.click();
  }} catch (e) {{}}
  out.pwdFocus = (document.activeElement === pw);
  if (!out.pwdFocus) note('密码框没拿到焦点');
  try {{
    const r = pw.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {{
      out.pwRect = {{ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }};
    }}
  }} catch (e) {{}}

  // 验证码：无头方式过不去，必须明确写出来
  const cap = [...document.querySelectorAll('input')].some(i =>
      /验证码|captcha|verify/i.test((i.placeholder || '') + (i.name || '') + (i.id || '')))
    || [...document.querySelectorAll('img')].some(i => /captcha|verifycode|checkcode/i.test(i.src || ''));
  out.captcha = cap;
  if (cap) note('页面有验证码，无头方式过不去');

  out.draft = {{
    account: user ? (user.value || '').slice(0, 32) : '',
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

  out.ok = true;
  return out;
}})()"#,
        acc = js_str(account),
        org = js_str(org),
        record_net = !saved
    )
}

/// 只登录、不查单：登录成功后顺手点进「IT服务支持 → 基础服务支持」，
/// 把页面内容抓回来（标题、地址、菜单、正文、iframe、输入框、截图）。
/// 给「开始登录」按钮做调试用 —— 用户要能看见系统里到底拿到了什么。
/// 页面自己的校验提示（点登录后不通过时，往往只在前端弹一句，不发请求）。
const PAGE_HINT_JS: &str = r#"(() => {
  const t = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ');
  const hits = [];
  ['密码不能为空', '请输入密码', '密码错误', '账号不能为空', '请输入账号', '验证码不能为空', '请输入验证码']
    .forEach(k => { if (t.indexOf(k) >= 0) hits.push(k); });
  return hits;
})()"#;

async fn read_pwd_len(cdp: &mut Cdp) -> i64 {
    cdp.eval(PWD_LEN_JS)
        .await
        .ok()
        .and_then(|v| v.as_i64())
        .unwrap_or(-1)
}

/// 清空密码框（只动可见的那个）并重新聚焦。
async fn clear_pwd(cdp: &mut Cdp) -> Result<(), String> {
    let js = r#"(() => {
  const all = [...document.querySelectorAll('input[type=password]')];
  const p = all.find(i => i.offsetParent !== null) || all[0];
  if (!p) return -1;
  const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(p), 'value');
  if (d && d.set) d.set.call(p, ''); else p.value = '';
  p.dispatchEvent(new Event('input', { bubbles: true }));
  p.focus();
  return 0;
})()"#;
    cdp.eval(js).await?;
    Ok(())
}

/// 逐字符真实按键。比 insertText 更“像人”：会产出 keydown/keyup，
/// 只监听键盘事件的自研校验也能吃到。
async fn type_text(cdp: &mut Cdp, text: &str) -> Result<(), String> {
    for ch in text.chars() {
        let one = ch.to_string();
        cdp.call(
            "Input.dispatchKeyEvent",
            json!({ "type": "keyDown", "text": one, "unmodifiedText": one }),
        )
        .await?;
        cdp.call("Input.dispatchKeyEvent", json!({ "type": "keyUp" }))
            .await?;
    }
    Ok(())
}

/// 补一次真实鼠标点击：有些框架只认真实指针事件，JS 的 `.click()` 会被忽略。
async fn click_point(cdp: &mut Cdp, x: f64, y: f64) -> Result<(), String> {
    cdp.call(
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseMoved", "x": x, "y": y }),
    )
    .await?;
    cdp.call(
        "Input.dispatchMouseEvent",
        json!({ "type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1 }),
    )
    .await?;
    cdp.call(
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1 }),
    )
    .await?;
    Ok(())
}

/// 打开登录页并确保**真的加载完**：先等落到 login.html（index.html 会自动重定向），
/// 再等密码框与登录按钮可见，最后静置一会儿，让 Vue 挂载、事件绑定、
/// 「按账号带出单位」的首屏接口都跑完 —— 抢在重定向中间填表是之前失败的直接原因之一。
async fn open_login_page(
    cdp: &mut Cdp,
    login_url: &str,
    t0: Instant,
    steps: &mut Vec<Value>,
) -> Result<(), String> {
    cdp.call("Page.navigate", json!({ "url": login_url }))
        .await?;
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut ready = false;
    while Instant::now() < deadline {
        if let Ok(v) = cdp.eval(LOGIN_READY_JS).await {
            if v.as_str() == Some("ready") {
                ready = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    // 框架到齐后再等一拍：首屏接口、动画、事件绑定都可能还没完
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let pw = cdp
        .eval(
            r#"(() => {
  const all = [...document.querySelectorAll('input[type=password]')];
  const vis = all.filter(i => i.offsetParent !== null);
  return { count: all.length, visible: vis.length };
})()"#,
        )
        .await
        .unwrap_or(Value::Null);
    steps.push(json!({
        "step": "打开登录页",
        "url": cdp.eval("location.href").await.unwrap_or(Value::Null),
        "title": cdp.eval("document.title").await.unwrap_or(Value::Null),
        "ready": ready,
        "pw": pw,
        "ms": t0.elapsed().as_millis() as u64,
    }));
    Ok(())
}

async fn check_profile_origin(cdp: &mut Cdp) -> Result<(), String> {
    let actual = cdp.eval("location.origin").await?;
    let expected = reqwest::Url::parse(super::liman::PROFILE_URL)
        .map_err(|_| "理文预设地址无效".to_string())?
        .origin()
        .ascii_serialization();
    if actual.as_str() != Some(expected.as_str()) {
        return Err("理文页面跳转到了其他站点，已停止自动填写密码".into());
    }
    Ok(())
}

/// 登录全过程：填账号 → 等单位带出 → 选账号类型/组织 → 真实键盘输密码 →
/// 点登录（必要时补真实鼠标点击）→ 等进系统。
/// 失败时把页面报错、接口请求响应、按钮信息一起带回去，内网环境也能远程定位。
async fn perform_login(
    cdp: &mut Cdp,
    account: &str,
    password: &str,
    org: &str,
    t0: Instant,
    steps: &mut Vec<Value>,
    shots: &mut StepShots<'_>,
    saved: bool,
) -> Result<Value, String> {
    if saved {
        check_profile_origin(cdp).await?;
    }
    let want_len = password.chars().count() as i64;

    let prep = cdp.eval(&build_login_prep_js(account, org, saved)).await?;
    if prep.get("ok").and_then(|x| x.as_bool()) != Some(true) {
        let reason = prep
            .get("reason")
            .and_then(|x| x.as_str())
            .unwrap_or("登录页表单没找到");
        steps.push(json!({
            "step": "填表准备", "ok": false, "reason": reason,
            "notes": prep.get("notes").cloned().unwrap_or(Value::Null),
            "ms": t0.elapsed().as_millis() as u64,
        }));
        return Ok(json!({
            "ok": false, "stage": "login-form", "message": reason,
            "draft": prep.get("draft").cloned().unwrap_or(Value::Null),
            "notes": prep.get("notes").cloned().unwrap_or(Value::Null),
        }));
    }

    // 先真实点一下密码框拿到焦点（页面里可能有隐藏的密码框，JS focus 不一定抢得到）
    if let Some(rect) = prep.get("pwRect") {
        let (x, y) = (
            rect.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
            rect.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
        );
        if x > 0.0 && y > 0.0 {
            let _ = click_point(cdp, x, y).await;
        }
    }

    // 密码：insertText → 逐字符按键 → 原生 setter，三档兜底
    if saved
        && cdp
            .eval(
                r#"(() => {
        const fields = [...document.querySelectorAll('input[type=password]')];
        const pw = fields.find(i => i.offsetParent !== null) || fields[0];
        return !pw?.form || new URL(pw.form.action, location.href).origin === location.origin;
    })()"#,
            )
            .await?
            .as_bool()
            != Some(true)
    {
        return Err("理文登录表单指向其他站点，已停止自动登录".into());
    }
    if saved {
        check_profile_origin(cdp).await?;
    }
    let _ = cdp
        .call("Input.insertText", json!({ "text": password }))
        .await;
    let mut pwd_via = "keyboard";
    let mut pwd_len = read_pwd_len(cdp).await;
    if pwd_len != want_len {
        if saved {
            check_profile_origin(cdp).await?;
        }
        let _ = clear_pwd(cdp).await;
        let _ = type_text(cdp, password).await;
        pwd_len = read_pwd_len(cdp).await;
        pwd_via = "keys";
    }
    if pwd_len != want_len {
        if saved {
            check_profile_origin(cdp).await?;
        }
        let js = format!(
            r#"(() => {{
  const all = [...document.querySelectorAll('input[type=password]')];
  const p = all.find(i => i.offsetParent !== null) || all[0];
  if (!p) return -1;
  const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(p), 'value');
  if (d && d.set) d.set.call(p, {pwd}); else p.value = {pwd};
  p.dispatchEvent(new Event('input', {{ bubbles: true }}));
  p.dispatchEvent(new Event('change', {{ bubbles: true }}));
  return (p.value || '').length;
}})()"#,
            pwd = js_str(password)
        );
        pwd_len = cdp
            .eval(&js)
            .await
            .ok()
            .and_then(|v| v.as_i64())
            .unwrap_or(-1);
        pwd_via = "setVal";
    }

    shots
        .capture(cdp, "填好账号密码 · 点击登录前", t0, true)
        .await;
    if saved {
        check_profile_origin(cdp).await?;
    }
    let submit = cdp.eval(LOGIN_SUBMIT_JS).await?;
    let btn = submit.get("btn").cloned().unwrap_or(Value::Null);
    let mut draft = prep.get("draft").cloned().unwrap_or_else(|| json!({}));
    if let Some(obj) = draft.as_object_mut() {
        obj.insert("pwdLen".into(), json!(pwd_len));
        obj.insert("pwdVia".into(), json!(pwd_via));
    }
    steps.push(json!({
        "step": "填入账号密码并提交",
        "ok": submit.get("ok").and_then(|x| x.as_bool()).unwrap_or(false),
        "via": submit.get("via").cloned().unwrap_or(Value::Null),
        "reason": submit.get("reason").cloned().unwrap_or(Value::Null),
        "account": draft.get("account").cloned().unwrap_or(Value::Null),
        "pwdLen": pwd_len,
        "pwdVia": pwd_via,
        "pwCount": prep.get("pwCount").cloned().unwrap_or(Value::Null),
        "pwVisible": prep.get("pwVisible").cloned().unwrap_or(Value::Null),
        "org": draft.get("org").cloned().unwrap_or(Value::Null),
        "orgPicked": draft.get("orgPicked").cloned().unwrap_or(Value::Null),
        "method": draft.get("method").cloned().unwrap_or(Value::Null),
        "btn": btn.clone(),
        "captcha": prep.get("captcha").cloned().unwrap_or(Value::Null),
        "notes": prep.get("notes").cloned().unwrap_or(Value::Null),
        "orgOptions": prep.get("orgOptions").cloned().unwrap_or(Value::Null),
        "formHtml": prep.get("formHtml").cloned().unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));
    if submit.get("ok").and_then(|x| x.as_bool()) != Some(true) {
        let reason = submit
            .get("reason")
            .and_then(|x| x.as_str())
            .unwrap_or("登录表单没提交成功");
        return Ok(json!({
            "ok": false, "stage": "login-form", "message": reason,
            "draft": draft,
            "notes": prep.get("notes").cloned().unwrap_or(Value::Null),
            "netLog": cdp.eval("window.__LM_NET__ || []").await.unwrap_or(Value::Null),
        }));
    }

    tokio::time::sleep(Duration::from_millis(2000)).await;
    let mut state = cdp
        .eval(HOME_JS)
        .await
        .ok()
        .and_then(|v| v.as_str().map(|s| s.to_string()))
        .unwrap_or_default();
    let mut hints = cdp.eval(PAGE_HINT_JS).await.unwrap_or(Value::Null);

    // 页面自己喊「密码不能为空」= 密码没进模型，清空重敲再提交一次
    let pwd_empty = hints
        .as_array()
        .map(|a| a.iter().any(|v| v.as_str().unwrap_or("").contains("密码")))
        .unwrap_or(false);
    if !saved && state != "home" && pwd_empty {
        let _ = clear_pwd(cdp).await;
        if let Some(rect) = prep.get("pwRect") {
            let (x, y) = (
                rect.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
                rect.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
            );
            if x > 0.0 && y > 0.0 {
                let _ = click_point(cdp, x, y).await;
            }
        }
        let _ = type_text(cdp, password).await;
        let len2 = read_pwd_len(cdp).await;
        shots
            .capture(cdp, "重新输入密码 · 再次登录前", t0, true)
            .await;
        let _ = cdp.eval(LOGIN_SUBMIT_JS).await;
        steps.push(json!({
            "step": "页面判密码为空，重敲密码并再提交",
            "ok": len2 == want_len,
            "pwdLen": len2,
            "hint": hints.clone(),
            "ms": t0.elapsed().as_millis() as u64,
        }));
        pwd_len = len2;
        pwd_via = "keys-retry";
        if let Some(obj) = draft.as_object_mut() {
            obj.insert("pwdLen".into(), json!(pwd_len));
            obj.insert("pwdVia".into(), json!(pwd_via));
        }
        tokio::time::sleep(Duration::from_millis(2200)).await;
        state = cdp
            .eval(HOME_JS)
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        hints = cdp.eval(PAGE_HINT_JS).await.unwrap_or(Value::Null);
    }

    // 手动输入凭据的旧流程保留补点；预设账号不要自动重复提交。
    if !saved && state != "home" {
        if let (Some(x), Some(y)) = (
            btn.get("x").and_then(|v| v.as_f64()),
            btn.get("y").and_then(|v| v.as_f64()),
        ) {
            if x > 0.0 && y > 0.0 && x < 20000.0 && y < 20000.0 {
                let _ = click_point(cdp, x, y).await;
                steps.push(json!({
                    "step": "补一次真实鼠标点击登录",
                    "ok": true, "x": x, "y": y,
                    "ms": t0.elapsed().as_millis() as u64,
                }));
            }
        }
    }

    let deadline = Instant::now() + Duration::from_secs(25);
    while Instant::now() < deadline {
        state = cdp
            .eval(HOME_JS)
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
        "state": state,
        "hint": hints.clone(),
        "url": cdp.eval("location.href").await.unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));

    let net = cdp
        .eval("window.__LM_NET__ || []")
        .await
        .unwrap_or(Value::Null);
    let page_errors = if login_ok {
        Value::Null
    } else {
        cdp.eval(PAGE_ERR_JS).await.unwrap_or(Value::Null)
    };
    Ok(json!({
        "ok": login_ok,
        "stage": if login_ok { "home" } else { "login" },
        "state": state,
        "draft": draft,
        "netLog": net,
        "pageErrors": page_errors,
        "pageHint": hints,
        "captcha": prep.get("captcha").cloned().unwrap_or(Value::Null),
        "notes": prep.get("notes").cloned().unwrap_or(Value::Null),
        "btn": btn,
    }))
}

pub async fn login_probe(
    login_url: &str,
    account: &str,
    password: &str,
    org_code: &str,
    headless: bool,
    saved: bool,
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

    let mut shots = StepShots::new(headless, account, password);
    let result = async {
    open_login_page(&mut cdp, login_url, t0, &mut steps).await?;
    shots.capture(&mut cdp, "打开登录页", t0, true).await;

    let lg = perform_login(&mut cdp, account, password, org_code, t0, &mut steps, &mut shots, saved).await?;
    let login_ok = lg["ok"].as_bool() == Some(true);
    shots.capture(&mut cdp, if login_ok { "登录成功 · 系统首页" } else { "登录未通过 · 当前页面" }, t0, !login_ok).await;
    let draft = lg.get("draft").cloned().unwrap_or(Value::Null);
    let org_picked = draft
        .get("orgPicked")
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    if !login_ok {
        // 登录没成也把当前页面抓回去，用户能看到卡在哪个画面（比如错误提示）
        let state = lg.get("state").and_then(|x| x.as_str()).unwrap_or("");
        let snap = cdp.eval(SNAP_TOP_JS).await.unwrap_or(Value::Null);
        let page_hint = lg.get("pageHint").cloned().unwrap_or(Value::Null);
        let hint_txt = page_hint
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join("、"))
            .unwrap_or_default();
        let msg: String = if lg.get("stage").and_then(|x| x.as_str()) == Some("login-form") {
            lg.get("message")
                .and_then(|x| x.as_str())
                .unwrap_or("登录表单没提交成功")
                .to_string()
        } else if state == "login" {
            if !org_picked {
                "登录没通过：组织没选中（登录页要求选公司），请把下拉里显示的公司名填到「组织」".to_string()
            } else if lg.get("captcha").and_then(|x| x.as_bool()).unwrap_or(false) {
                "登录没通过：登录页有验证码，无头方式过不去".to_string()
            } else if !hint_txt.is_empty() {
                format!("登录没通过：页面提示「{hint_txt}」")
            } else {
                "账号或密码没通过，页面还停在登录页".to_string()
            }
        } else {
            "登录后没看到系统首页".to_string()
        };
        return Ok(json!({
            "ok": false, "engine": "browser",
            "stage": lg.get("stage").cloned().unwrap_or(json!("login")),
            "message": msg,
            "state": lg.get("state").cloned().unwrap_or(Value::Null),
            "pageHint": lg.get("pageHint").cloned().unwrap_or(Value::Null),
            "pageErrors": lg.get("pageErrors").cloned().unwrap_or(Value::Null),
            "netLog": lg.get("netLog").cloned().unwrap_or(Value::Null),
            "btn": lg.get("btn").cloned().unwrap_or(Value::Null),
            "notes": lg.get("notes").cloned().unwrap_or(Value::Null),
            "captcha": lg.get("captcha").cloned().unwrap_or(Value::Null),
            "draft": draft,
            "finalUrl": snap.get("url").cloned().unwrap_or(Value::Null),
            "title": snap.get("title").cloned().unwrap_or(Value::Null),
            "pageText": snap.get("text").cloned().unwrap_or(Value::Null),
            "menus": snap.get("menus").cloned().unwrap_or(Value::Null),
            "iframes": snap.get("frames").cloned().unwrap_or(Value::Null),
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
    shots.capture(&mut cdp, if frame_snap.is_null() { "尝试打开基础服务支持 · 当前页面" } else { "打开基础服务支持" }, t0, false).await;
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
            {"field": "loginMethod", "value": draft.get("method").cloned().unwrap_or(json!("-"))},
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
        "steps": steps,
        "elapsedMs": t0.elapsed().as_millis() as u64,
    }))
    }.await;
    shots.finish(result, t0, &steps)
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

fn collect_frames(node: &Value, out: &mut Vec<(String, String)>) {
    if let Some(f) = node.get("frame") {
        let id = f.get("id").and_then(|x| x.as_str()).unwrap_or("");
        let url = f.get("url").and_then(|x| x.as_str()).unwrap_or("");
        if !id.is_empty() {
            out.push((id.to_string(), url.to_string()));
        }
    }
    if let Some(kids) = node.get("childFrames").and_then(|x| x.as_array()) {
        for k in kids {
            collect_frames(k, out);
        }
    }
}

async fn frames_all(cdp: &mut Cdp) -> Result<Vec<(String, String)>, String> {
    let tree = cdp.frame_tree().await?;
    let mut out = Vec::new();
    collect_frames(&tree, &mut out);
    Ok(out)
}

/// 任务列表页定位：页面上有没有「业务单号」输入框（顶层或任意 iframe）。
/// 精确匹配（业务单号/订单号/工单号）优先，再放宽到「单号」。
const WORK_LOCATE_JS: &str = r#"(() => {
  const vis = (el) => el.offsetParent !== null && !el.disabled && !el.readOnly;
  const inputs = [...document.querySelectorAll('input')]
    .filter(i => vis(i) && (i.type === 'text' || i.type === '' || i.type === 'search' || i.type === 'tel'));
  if (!inputs.length) return '';
  const near = (el) => ((el.closest('td,th,tr,div,label,form') || {}).innerText || '')
    + ' ' + (el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '');
  let t = inputs.find(i => /(业务单号|订单号|工单号)/.test(near(i)));
  if (!t) t = inputs.find(i => /单号/.test(near(i)));
  if (!t) t = inputs.find(i => /(billno|bill_no|orderno|order_no|taskno|task_no|ticketno)/i.test((i.name || '') + (i.id || '')));
  if (!t) return '';
  return (t.name || t.id || 'anon').slice(0, 60);
})()"#;

/// 等待查询生效：直到可见表格的行文本里出现订单号（说明表格已刷新成查询结果），
/// 或页面出现「无数据」提示。真实系统查询慢，不能只看「有行」——那可能是查询前的旧列表。
const WORK_WAIT_JS: &str = r#"(() => {
  const no = window.__limanOrderNo || '';
  const vis = (el) => !!(el && el.offsetParent !== null);
  const grids = [...document.querySelectorAll('.datagrid')].filter(vis);
  let rowCount = 0, matched = 0;
  for (const g of grids) {
    for (const tr of g.querySelectorAll('tr.datagrid-row')) {
      rowCount++;
      if (no && (tr.innerText || '').indexOf(no) >= 0) matched++;
    }
  }
  for (const tr of document.querySelectorAll('table tbody tr')) {
    if (!vis(tr) || tr.querySelectorAll('td').length < 2) continue;
    rowCount++;
    if (no && (tr.innerText || '').indexOf(no) >= 0) matched++;
  }
  if (matched) return 'match:' + matched;
  const txt = (document.body && document.body.innerText) || '';
  if (/没有数据|无数据|暂无数据|暂无记录|查无|共\s*0\s*条|No records/i.test(txt)) return 'empty';
  return rowCount ? ('stale:' + rowCount) : '';
})()"#;

/// 读全部结果行：枚举每个**可见**的 datagrid 表头，配对它所属表体的行，
/// 全部带回去由 Rust 侧挑「含业务单号列且有数据行」的那一块。
/// 页面上往往还有左侧流程树（treegrid，无表头）和隐藏页签的表格，不能混着读。
const WORK_GRAB_JS: &str = r#"(() => {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => !!(el && el.offsetParent !== null);
  const cellText = (td) => {
    const c = td.querySelector('.datagrid-cell');
    return clean(c ? c.innerText : td.innerText);
  };
  const blocks = [];
  for (const h of [...document.querySelectorAll('.datagrid-header')].filter(vis)) {
    // EasyUI 冻结列会把一行拆到 view1（行号/复选框）和 view2（数据列）两张表，
    // 表头必须与**同一个 view 内**的表体配对，否则列是数据的、行却只剩行号。
    const wrap = h.closest('.datagrid-view1, .datagrid-view2, .datagrid-view')
      || h.closest('.datagrid') || h.parentElement;
    const body = wrap ? wrap.querySelector('.datagrid-body') : null;
    const columns = [...h.querySelectorAll('.datagrid-cell')].filter(vis).map(c => clean(c.innerText));
    const rows = body
      ? [...body.querySelectorAll('tr.datagrid-row')].map(tr => [...tr.querySelectorAll('td')].map(cellText))
      : [];
    blocks.push({ columns, rows: rows.slice(0, 50) });
  }
  if (blocks.length) return { kind: 'easyui', blocks: blocks };
  const tbls = [...document.querySelectorAll('table')].filter(vis);
  for (const tbl of tbls) {
    const th = [...tbl.querySelectorAll('thead th')].map(x => clean(x.innerText));
    const trs = [...tbl.querySelectorAll('tbody tr')].filter(tr => tr.querySelectorAll('td').length > 1);
    if (trs.length) {
      return { kind: 'table', blocks: [{ columns: th, rows: trs.map(tr => [...tr.querySelectorAll('td')]
        .map(td => clean(td.innerText))).slice(0, 50) }] };
    }
  }
  return { kind: 'none', blocks: [] };
})()"#;

async fn find_work_frame(cdp: &mut Cdp) -> Result<Option<(String, String, i64)>, String> {
    for (id, url) in frames_all(cdp).await? {
        if let Ok(ctx) = cdp.world(&id).await {
            if let Ok(v) = cdp.eval_in(WORK_LOCATE_JS, Some(ctx)).await {
                if v.as_str().map(|s| !s.is_empty()).unwrap_or(false) {
                    return Ok(Some((id, url, ctx)));
                }
            }
        }
    }
    Ok(None)
}

/// 工单查询主流程：登录 → 进入任务列表（待我审核）→ 输入订单号 → 点查询 → 读全部结果行。
pub async fn run_work_order(
    login_url: &str,
    account: &str,
    password: &str,
    org_code: &str,
    order_no: &str,
    headless: bool,
    capture_steps: bool,
    saved: bool,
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

    let mut shots = StepShots::new(headless && capture_steps, account, password);
    let result = async {
    open_login_page(&mut cdp, login_url, t0, &mut steps).await?;
    shots.capture(&mut cdp, "打开登录页", t0, true).await;

    let lg = perform_login(&mut cdp, account, password, org_code, t0, &mut steps, &mut shots, saved).await?;
    let login_ok = lg["ok"].as_bool() == Some(true);
    shots.capture(&mut cdp, if login_ok { "登录成功 · 系统首页" } else { "登录未通过 · 当前页面" }, t0, !login_ok).await;
    let draft = lg.get("draft").cloned().unwrap_or(Value::Null);
    let org_picked = draft
        .get("orgPicked")
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    if !login_ok {
        let state = lg.get("state").and_then(|x| x.as_str()).unwrap_or("");
        let page_hint = lg.get("pageHint").cloned().unwrap_or(Value::Null);
        let hint_txt = page_hint
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join("、"))
            .unwrap_or_default();
        let msg: String = if lg.get("stage").and_then(|x| x.as_str()) == Some("login-form") {
            lg.get("message")
                .and_then(|x| x.as_str())
                .unwrap_or("登录表单没提交成功")
                .to_string()
        } else if state == "login" {
            if !org_picked {
                "登录没通过：组织没选中（登录页要求选公司），请把下拉里显示的公司名填到「组织」".to_string()
            } else if lg.get("captcha").and_then(|x| x.as_bool()).unwrap_or(false) {
                "登录没通过：登录页有验证码，无头方式过不去".to_string()
            } else if !hint_txt.is_empty() {
                format!("登录没通过：页面提示「{hint_txt}」")
            } else {
                "账号或密码没通过，页面还停在登录页".to_string()
            }
        } else {
            "登录后没看到系统首页".to_string()
        };
        return Ok(json!({
            "ok": false, "engine": "browser",
            "stage": lg.get("stage").cloned().unwrap_or(json!("login")),
            "message": msg,
            "state": lg.get("state").cloned().unwrap_or(Value::Null),
            "pageHint": lg.get("pageHint").cloned().unwrap_or(Value::Null),
            "pageErrors": lg.get("pageErrors").cloned().unwrap_or(Value::Null),
            "netLog": lg.get("netLog").cloned().unwrap_or(Value::Null),
            "btn": lg.get("btn").cloned().unwrap_or(Value::Null),
            "notes": lg.get("notes").cloned().unwrap_or(Value::Null),
            "captcha": lg.get("captcha").cloned().unwrap_or(Value::Null),
            "draft": draft,
            "steps": steps,
            "elapsedMs": t0.elapsed().as_millis() as u64,
        }));
    }

    // 只在登录后的当前页面操作：等当前页（含其 iframe）出现「业务单号」输入框，
    // 不点其他菜单、不跳转其他页面。
    let mut target: Option<(String, String, i64)> = None;
    let deadline = Instant::now() + Duration::from_secs(25);
    while Instant::now() < deadline {
        if let Some(t) = find_work_frame(&mut cdp).await? {
            target = Some(t);
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let Some((frame_id, frame_url, ctx)) = target else {
        shots.capture(&mut cdp, "当前页没有业务单号输入框", t0, false).await;
        return Ok(json!({
            "ok": false, "engine": "browser", "stage": "page",
            "message": "当前页面上没有「业务单号」输入框（未离开当前页，未做其他操作）",
            "steps": steps, "elapsedMs": t0.elapsed().as_millis() as u64,
        }));
    };
    let _ = wait_for(
        &mut cdp,
        Some(ctx),
        "document.readyState === 'complete' ? 'ready' : ''",
        Duration::from_secs(15),
    )
    .await;
    steps.push(json!({
        "step": "定位当前页业务单号输入框",
        "ok": true,
        "frameUrl": frame_url,
        "ms": t0.elapsed().as_millis() as u64,
    }));
    shots.capture(&mut cdp, "打开任务列表", t0, false).await;

    // 输入订单号，截图，再点查询
    let fill_js = format!(
        r#"(function(){{
  const no = {no};
  const vis = (el) => el.offsetParent !== null && !el.disabled && !el.readOnly;
  const inputs = [...document.querySelectorAll('input')]
    .filter(i => vis(i) && (i.type === 'text' || i.type === '' || i.type === 'search' || i.type === 'tel'));
  if (!inputs.length) return {{ ok: false, reason: '任务列表页上没有可填写的输入框' }};
  const near = (el) => ((el.closest('td,th,tr,div,label,form') || {{}}).innerText || '')
    + ' ' + (el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '');
  let target = inputs.find(i => /(业务单号|订单号|工单号)/.test(near(i)));
  if (!target) target = inputs.find(i => /单号/.test(near(i)));
  if (!target) target = inputs.find(i => /(billno|bill_no|orderno|order_no|taskno|task_no|ticketno)/i.test((i.name || '') + (i.id || '')));
  if (!target) target = inputs[0];
  const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), 'value');
  if (d && d.set) d.set.call(target, no); else target.value = no;
  target.dispatchEvent(new Event('input', {{ bubbles: true }}));
  target.dispatchEvent(new Event('change', {{ bubbles: true }}));
  // EasyUI textbox 的真实取值在隐藏的 input.textbox-value 上（查询表单读它），
  // 只改可见输入框的值，查询时插件可能还拿旧值。两边都写，再试着走插件 API。
  const wrap = target.closest('.textbox');
  const hidden = wrap ? wrap.querySelector('input.textbox-value') : null;
  if (hidden) {{
    hidden.value = no;
    hidden.dispatchEvent(new Event('change', {{ bubbles: true }}));
  }}
  try {{ if (window.jQuery) jQuery(target).textbox('setValue', no); }} catch (e) {{}}
  window.__limanSubmitWork = () => {{
    const btn = [...document.querySelectorAll('a,button,span,div,input[type=button]')]
      .find(b => b.offsetParent !== null && /^(查询|搜索|查找)$/.test((b.innerText || b.value || '').replace(/\s+/g, '')));
    if (btn) {{ btn.click(); return true; }}
    if (target.form) target.form.submit();
    else target.dispatchEvent(new KeyboardEvent('keydown', {{ key: 'Enter', keyCode: 13, bubbles: true }}));
    return false;
  }};
  return {{ ok: true, field: target.name || target.id || '' }};
}})()"#,
        no = js_str(order_no)
    );
    let filled = cdp.eval_in(&fill_js, Some(ctx)).await?;
    let fill_ok = filled["ok"].as_bool() == Some(true);
    shots.capture(&mut cdp, if fill_ok { "填好订单号 · 点击查询前" } else { "未能填写订单号 · 当前页面" }, t0, false).await;
    let clicked = if fill_ok {
        cdp.eval_in("(() => { const submit = window.__limanSubmitWork; delete window.__limanSubmitWork; return submit(); })()", Some(ctx)).await?
    } else {
        Value::Null
    };
    steps.push(json!({
        "step": "输入订单号并点查询",
        "ok": fill_ok,
        "field": filled.get("field").cloned().unwrap_or(Value::Null),
        "clicked": clicked,
        "reason": filled.get("reason").cloned().unwrap_or(Value::Null),
        "ms": t0.elapsed().as_millis() as u64,
    }));
    if !fill_ok {
        return Ok(json!({
            "ok": false, "engine": "browser", "stage": "form",
            "frameUrl": frame_url,
            "message": filled.get("reason").and_then(|x| x.as_str()).unwrap_or("订单号没填进去"),
            "steps": steps, "elapsedMs": t0.elapsed().as_millis() as u64,
        }));
    }

    // 等查询生效（先让一拍，再等到行里出现订单号 / 无数据提示）
    let _ = cdp
        .eval_in(&format!("window.__limanOrderNo = {};", js_str(order_no)), Some(ctx))
        .await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let mut wait_state = String::new();
    let deadline = Instant::now() + Duration::from_secs(40);
    while Instant::now() < deadline {
        wait_state = cdp
            .eval_in(WORK_WAIT_JS, Some(ctx))
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        if wait_state.starts_with("match:") || wait_state == "empty" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    shots.capture(&mut cdp, "查询结果页", t0, false).await;

    // 读全部结果行
    let grabbed = cdp.eval_in(WORK_GRAB_JS, Some(ctx)).await?;
    let kind = grabbed.get("kind").and_then(|x| x.as_str()).unwrap_or("none");
    // 从所有可见表格里挑结果表：含「业务单号」列的优先，其次有表头、行多的
    let blocks = grabbed
        .get("blocks")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    let block_score = |b: &Value| -> i64 {
        let binding = Vec::new();
        let cols = b.get("columns").and_then(|x| x.as_array()).unwrap_or(&binding);
        let has_no = cols.iter().any(|c| {
            let s = c.as_str().unwrap_or("");
            s.contains("业务单号") || s.contains("订单号") || s.contains("工单号")
        });
        let rows = b.get("rows").and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0);
        (if has_no { 1000 } else { 0 }) + (if cols.is_empty() { 0 } else { 100 }) + rows as i64
    };
    let best = blocks
        .iter()
        .max_by_key(|b| block_score(b))
        .cloned()
        .unwrap_or_else(|| json!({ "columns": [], "rows": [] }));
    let columns: Vec<String> = best
        .get("columns")
        .and_then(|x| x.as_array())
        .map(|a| a.iter().map(|v| v.as_str().unwrap_or_default().to_string()).collect())
        .unwrap_or_default();
    let cell_rows: Vec<Vec<String>> = best
        .get("rows")
        .and_then(|x| x.as_array())
        .map(|a| a.iter().map(|r| {
            r.as_array()
                .map(|c| c.iter().map(|v| v.as_str().unwrap_or_default().to_string()).collect())
                .unwrap_or_default()
        }).collect())
        .unwrap_or_default();
    // 丢掉整列都空的列（复选框列、占位列），列与单元格同步过滤
    let width = columns.len().max(cell_rows.iter().map(|r| r.len()).max().unwrap_or(0));
    let keep: Vec<bool> = (0..width)
        .map(|i| {
            columns.get(i).map(|h| !h.trim().is_empty()).unwrap_or(false)
                || cell_rows.iter().any(|r| r.get(i).map(|v| !v.is_empty()).unwrap_or(false))
        })
        .collect();
    let columns: Vec<String> = columns
        .into_iter()
        .enumerate()
        .filter(|(i, _)| keep.get(*i).copied().unwrap_or(false))
        .map(|(_, c)| c)
        .collect();
    let cell_rows: Vec<Vec<String>> = cell_rows
        .into_iter()
        .map(|r| {
            r.into_iter()
                .enumerate()
                .filter(|(i, _)| keep.get(*i).copied().unwrap_or(false))
                .map(|(_, v)| v)
                .collect()
        })
        .filter(|r: &Vec<String>| r.iter().any(|v| !v.is_empty()))
        .collect();
    let rows: Vec<Value> = cell_rows
        .iter()
        .map(|cells| {
            let mut obj = serde_json::Map::new();
            for (i, v) in cells.iter().enumerate() {
                let k = columns
                    .get(i)
                    .filter(|s| !s.trim().is_empty())
                    .cloned()
                    .unwrap_or_else(|| format!("col{}", i + 1));
                obj.insert(k, Value::String(v.clone()));
            }
            Value::Object(obj)
        })
        .collect();
    // 只保留业务单号与订单号匹配的记录，再取第一条返回
    let mut rows: Vec<Value> = match columns
        .iter()
        .find(|c| c.contains("业务单号") || c.contains("订单号") || c.contains("工单号"))
    {
        Some(key) => rows
            .into_iter()
            .filter(|r| {
                r.get(key)
                    .and_then(|v| v.as_str())
                    .map(|s| s.contains(order_no))
                    .unwrap_or(false)
            })
            .collect(),
        None => rows,
    };
    rows.truncate(1);
    let found = !rows.is_empty();
    let total = rows.len();

    steps.push(json!({
        "step": "读取查询结果",
        "ok": found,
        "rows": total,
        "kind": kind,
        "wait": wait_state,
        "ms": t0.elapsed().as_millis() as u64,
    }));

    Ok(json!({
        "ok": true,
        "engine": "browser",
        "stage": "done",
        "found": found,
        "orderNo": order_no,
        "total": total,
        "count": total,
        "first": rows.first().cloned().unwrap_or(Value::Null),
        "rows": rows,
        "columns": columns,
        "gridKind": kind,
        "gridDebug": blocks.iter().map(|b| {
            let empty = Vec::new();
            let rs = b.get("rows").and_then(|x| x.as_array()).unwrap_or(&empty);
            json!({
                "columns": b.get("columns").cloned().unwrap_or(Value::Null),
                "rowCount": rs.len(),
                "firstRow": rs.first().cloned().unwrap_or(Value::Null),
            })
        }).collect::<Vec<_>>(),
        "frameUrl": frame_url,
        "queryUrl": frame_url,
        "message": if found {
            format!("在当前页查到订单号 {order_no} 的工单，已取第一条")
        } else {
            format!("没查到订单号 {order_no} 的工单（表格 0 行）")
        },
        "steps": steps,
        "elapsedMs": t0.elapsed().as_millis() as u64,
    }))
    }.await;
    shots.finish(result, t0, &steps)
}

/// 主流程：登录 → 进「基础服务支持」→ 输单号 → 查询 → 取第一条。
pub async fn run(
    login_url: &str,
    account: &str,
    password: &str,
    org_code: &str,
    service_no: &str,
    headless: bool,
    capture_steps: bool,
    saved: bool,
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

    let mut shots = StepShots::new(headless && capture_steps, account, password);
    let result = async {
    open_login_page(&mut cdp, login_url, t0, &mut steps).await?;
    shots.capture(&mut cdp, "打开登录页", t0, true).await;

    let lg = perform_login(&mut cdp, account, password, org_code, t0, &mut steps, &mut shots, saved).await?;
    let login_ok = lg["ok"].as_bool() == Some(true);
    shots.capture(&mut cdp, if login_ok { "登录成功 · 系统首页" } else { "登录未通过 · 当前页面" }, t0, !login_ok).await;
    let draft = lg.get("draft").cloned().unwrap_or(Value::Null);
    let org_picked = draft
        .get("orgPicked")
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    if !login_ok {
        let state = lg.get("state").and_then(|x| x.as_str()).unwrap_or("");
        let page_hint = lg.get("pageHint").cloned().unwrap_or(Value::Null);
        let hint_txt = page_hint
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join("、"))
            .unwrap_or_default();
        let msg: String = if lg.get("stage").and_then(|x| x.as_str()) == Some("login-form") {
            lg.get("message")
                .and_then(|x| x.as_str())
                .unwrap_or("登录表单没提交成功")
                .to_string()
        } else if state == "login" {
            if !org_picked {
                "登录没通过：组织没选中（登录页要求选公司），请把下拉里显示的公司名填到「组织」".to_string()
            } else if lg.get("captcha").and_then(|x| x.as_bool()).unwrap_or(false) {
                "登录没通过：登录页有验证码，无头方式过不去".to_string()
            } else if !hint_txt.is_empty() {
                format!("登录没通过：页面提示「{hint_txt}」")
            } else {
                "账号或密码没通过，页面还停在登录页".to_string()
            }
        } else {
            "登录后没看到系统首页".to_string()
        };
        return Ok(json!({
            "ok": false, "engine": "browser",
            "stage": lg.get("stage").cloned().unwrap_or(json!("login")),
            "message": msg,
            "state": lg.get("state").cloned().unwrap_or(Value::Null),
            "pageHint": lg.get("pageHint").cloned().unwrap_or(Value::Null),
            "pageErrors": lg.get("pageErrors").cloned().unwrap_or(Value::Null),
            "netLog": lg.get("netLog").cloned().unwrap_or(Value::Null),
            "btn": lg.get("btn").cloned().unwrap_or(Value::Null),
            "notes": lg.get("notes").cloned().unwrap_or(Value::Null),
            "captcha": lg.get("captcha").cloned().unwrap_or(Value::Null),
            "draft": draft,
            "steps": steps,
            "elapsedMs": t0.elapsed().as_millis() as u64,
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
        shots.capture(&mut cdp, "未打开基础服务支持 · 当前页面", t0, false).await;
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
    shots.capture(&mut cdp, "打开基础服务支持", t0, false).await;

    // 4. 输服务单号，先截图，再点查询。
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
  window.__limanSubmitTicket = () => {{
    const btn = [...document.querySelectorAll('a,button,span,div,input[type=button]')]
      .find(b => b.offsetParent !== null && /^(查询|搜索|查找)$/.test((b.innerText || b.value || '').replace(/\s+/g, '')));
    if (btn) {{ btn.click(); return true; }}
    if (target.form) target.form.submit();
    else target.dispatchEvent(new KeyboardEvent('keydown', {{ key: 'Enter', keyCode: 13, bubbles: true }}));
    return false;
  }};
  return {{ ok: true, field: target.name || target.id || '' }};
}})()"#,
        no = js_str(service_no)
    );
    let filled = cdp.eval_in(&fill_js, Some(ctx)).await?;
    let fill_ok = filled["ok"].as_bool() == Some(true);
    shots.capture(&mut cdp, if fill_ok { "填好服务单号 · 点击查询前" } else { "未能填写服务单号 · 当前页面" }, t0, false).await;
    let clicked = if fill_ok {
        cdp.eval_in("(() => { const submit = window.__limanSubmitTicket; delete window.__limanSubmitTicket; return submit(); })()", Some(ctx)).await?
    } else {
        Value::Null
    };
    steps.push(json!({
        "step": "输入服务单号并点查询",
        "ok": fill_ok,
        "field": filled.get("field").cloned().unwrap_or(Value::Null),
        "clicked": clicked,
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

    shots.capture(&mut cdp, "查询结果页", t0, false).await;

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
        "message": if found {
            format!("在页面上查到服务单 {service_no}，已取第一条")
        } else {
            format!("页面上没查到服务单 {service_no}（表格 0 行）")
        },
        "steps": steps,
        "elapsedMs": t0.elapsed().as_millis() as u64,
    }))
    }.await;
    shots.finish(result, t0, &steps)
}

#[cfg(test)]
mod live_check {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const PAGE: &str = r#"<!doctype html><html><head><meta charset="utf-8"><title>mock 登录</title></head>
<body><div class="login-form">
<input id="account" placeholder="请输入账号">
<input id="org" placeholder="单位" readonly>
<input id="pwd" type="password" placeholder="请输入密码">
<label><input type="radio" name="loginMethod" value="true">域账号</label>
<label><input type="radio" name="loginMethod" value="false">LM账号</label>
<button id="btn">登录</button>
</div>
<script>
var acc = document.getElementById('account');
acc.addEventListener('blur', function () {
  setTimeout(function () {
    var x = new XMLHttpRequest();
    x.open('GET', '/api/org?acc=' + encodeURIComponent(acc.value));
    x.onload = function () { document.getElementById('org').value = '广东理文造纸有限公司'; };
    x.send();
  }, 700);
});
document.getElementById('btn').addEventListener('click', function () {
  var r = document.querySelector('input[name=loginMethod]:checked');
  var x = new XMLHttpRequest();
  x.open('POST', '/api/login');
  x.setRequestHeader('Content-Type', 'application/json');
  x.send(JSON.stringify({ account: acc.value, password: document.getElementById('pwd').value, loginMethod: r ? r.value : '' }));
});
</script></body></html>"#;

    async fn serve() -> u16 {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = l.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 8192];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let (ct, body) = if req.starts_with("GET /home") {
                        (
                            "text/html; charset=utf-8",
                            "<html><body><h1>home</h1></body></html>".to_string(),
                        )
                    } else if req.starts_with("GET /api/org") {
                        ("application/json", "{\"ok\":true}".to_string())
                    } else if req.starts_with("POST /api/login") {
                        (
                            "application/json",
                            "{\"code\":500,\"message\":\"mock\"}".to_string(),
                        )
                    } else {
                        ("text/html; charset=utf-8", PAGE.to_string())
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = s.write_all(resp.as_bytes()).await;
                });
            }
        });
        port
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn mock_login_flow() {
        let port = serve().await;
        let url = format!("http://127.0.0.1:{port}/login.html");
        let r = login_probe(&url, "LM036531", "abc123", "", true, false)
            .await
            .unwrap();
        println!("{}", serde_json::to_string_pretty(&r).unwrap());
        let d = &r["draft"];
        assert_eq!(d["account"], "LM036531");
        assert_eq!(d["pwdLen"].as_i64(), Some(6));
        assert_eq!(d["method"], "LM账号");
        assert!(d["org"].as_str().unwrap_or("").contains("广东理文"));
        // mock 故意不跳转：走失败分支，验证诊断信息能带回来
        assert_eq!(r["ok"], false);
        assert_eq!(r["state"], "login");
        assert_eq!(r["btn"]["text"], "登录");
        assert!(r["message"].as_str().unwrap_or("").contains("账号或密码"));
        let net = r["netLog"].as_array().cloned().unwrap_or_default();
        let login = net
            .iter()
            .find(|e| e["url"].as_str().unwrap_or("").contains("/api/login"))
            .expect("没记录到 /api/login 请求");
        assert!(login["bodyLen"].as_i64().unwrap_or(0) > 0);
        assert_eq!(login["status"].as_i64(), Some(200));
        assert!(login["resp"].as_str().unwrap_or("").contains("code"));
    }
}
