/* =========================================================
   MD 邮箱：账号密码登录（IMAP 收 / SMTP 发）
   列表 → 读信 → 写信，全程只调 /api/modules/mail/*
   ========================================================= */

const ML = {
  accounts: [],
  active: "",
  folder: "INBOX",
  items: [],
  total: 0,
  uid: 0,
  q: "",
  view: "none",   // none | read | compose
  draft: null,
};

function mlEsc(s) {
  return escapeHtml(s == null ? "" : String(s));
}

function mlAcc() {
  return ML.accounts.find((a) => a.id === ML.active) || null;
}

/* ---------------- 入口 ---------------- */

async function renderMail() {
  const content = document.getElementById("content");
  content.classList.add("ml-mode");
  content.innerHTML =
    '<div class="ml-root" id="ml-root"><div class="ml-loading">正在加载…</div></div>';
  await mlRefreshAccounts();
  mlPaint();
}

async function mlRefreshAccounts() {
  try {
    const r = await apiGet("/api/modules/mail/accounts");
    if (r && r.success && r.data) {
      ML.accounts = r.data.accounts || [];
      ML.active = r.data.active || "";
    }
  } catch (e) {
    /* 服务没起来时静默，登录页照常显示 */
  }
}

function mlPaint() {
  const acc = mlAcc();
  if (!acc || !acc.has_password) {
    mlLoginView();
    return;
  }
  mlShell();
  mlLoad();
}

/* ---------------- 登录页 ---------------- */

function mlLoginView(errText, okText) {
  const root = document.getElementById("ml-root");
  if (!root) return;
  const preset = ML.accounts.find((a) => a.id === ML.active) || ML.accounts[0] || null;
  const saved = ML.accounts.length
    ? `<div class="ml-saved">
         <div class="ml-saved-hd">本机存过的账号</div>
         ${ML.accounts
           .map(
             (a) => `<div class="ml-saved-row" onclick="mlUseSaved('${mlEsc(a.id)}')">
               <span class="ml-saved-mail">${mlEsc(a.email)}</span>
               <span class="ml-saved-srv">${mlEsc((a.imap_host || "?") + ":" + (a.imap_port || "?"))} → ${mlEsc((a.smtp_host || "?") + ":" + (a.smtp_port || "?"))}</span>
               <button class="ml-saved-del" title="删除这个账号" onclick="event.stopPropagation();mlRemove('${mlEsc(a.id)}')">✕</button>
             </div>`
           )
           .join("")}
       </div>`
    : "";

  root.innerHTML = `
  <div class="ml-login">
    <div class="ml-card">
      <div class="ml-card-hd">MD 邮箱</div>
      <div class="ml-card-sub">用邮箱账号密码登录，收件走 IMAP、发信走 SMTP，账号只存在本机。</div>
      <label class="ml-field"><span>邮箱地址</span>
        <input id="ml-email" placeholder="name@company.com" value="${preset ? mlEsc(preset.email) : ""}">
      </label>
      <label class="ml-field"><span>密码 / 授权码</span>
        <input id="ml-pwd" type="password" placeholder="QQ、163 等要用授权码">
      </label>
      <div class="ml-adv-hd" onclick="mlToggleAdv()">服务器设置<span class="ml-adv-arrow on" id="ml-adv-arrow">›</span></div>
      <div class="ml-adv-note">地址留空按邮箱域名自动猜；端口留空按加密方式取默认值（框里的灰字就是默认值）</div>
      <div class="ml-adv" id="ml-adv">
        <div class="ml-srv">
          <div class="ml-srv-hd">收件 · IMAP</div>
          <label class="ml-field"><span>服务器地址</span>
            <input id="ml-imap" placeholder="imap.example.com" value="${preset && preset.imap_host ? mlEsc(preset.imap_host) : ""}">
          </label>
          <div class="ml-srv-row">
            <label class="ml-field"><span>端口</span>
              <input id="ml-imap-port" inputmode="numeric" placeholder="留空即 993" value="${preset && preset.imap_port ? preset.imap_port : ""}">
            </label>
            <label class="ml-check"><input type="checkbox" id="ml-imap-ssl" ${!preset || preset.imap_ssl ? "checked" : ""}> SSL/TLS</label>
          </div>
        </div>
        <div class="ml-srv">
          <div class="ml-srv-hd">发件 · SMTP</div>
          <label class="ml-field"><span>服务器地址</span>
            <input id="ml-smtp" placeholder="smtp.example.com" value="${preset && preset.smtp_host ? mlEsc(preset.smtp_host) : ""}">
          </label>
          <div class="ml-srv-row">
            <label class="ml-field"><span>端口</span>
              <input id="ml-smtp-port" inputmode="numeric" placeholder="留空按加密方式定" value="${preset && preset.smtp_port ? preset.smtp_port : ""}">
            </label>
          </div>
          <label class="ml-field"><span>加密方式</span>
            <select id="ml-smtp-mode">
              ${[
                ["auto", "自动（465 走 SSL，其它走 STARTTLS）"],
                ["ssl", "SSL 直连（465 这类）"],
                ["starttls", "STARTTLS（587 这类）"],
                ["none", "不加密（25 / 内网中继）"],
              ].map(([v, t]) => `<option value="${v}" ${((preset && preset.smtp_mode) || (preset && preset.smtp_ssl === false ? "none" : "auto")) === v ? "selected" : ""}>${t}</option>`).join("")}
            </select>
          </label>
          <div class="ml-srv-tip">465 选 SSL 直连；587 选 STARTTLS；25 或内网中继选不加密。拿不准就留「自动」</div>
        </div>
        <label class="ml-check ml-insecure"><input type="checkbox" id="ml-insecure" ${!preset || preset.insecure ? "checked" : ""}> 跳过证书校验（内网服务器 / 自签证书 / 用 IP 地址登录时必须勾）</label>
      </div>
      <label class="ml-check"><input type="checkbox" id="ml-remember" checked> 记住密码，下次不用再输</label>
      <button class="ml-btn primary wide" id="ml-login-btn" onclick="mlDoLogin()">登录</button>
      <div class="ml-hint ${okText ? "ok" : ""}" id="ml-hint">${mlEsc(errText || okText || "")}</div>
      ${saved}
    </div>
  </div>`;
  const pw = document.getElementById("ml-pwd");
  if (pw) {
    if (preset) pw.focus();
    else document.getElementById("ml-email").focus();
  }
}

function mlToggleAdv() {
  const box = document.getElementById("ml-adv");
  const arrow = document.getElementById("ml-adv-arrow");
  if (!box) return;
  const show = box.style.display === "none";
  box.style.display = show ? "block" : "none";
  if (arrow) arrow.classList.toggle("on", show);
}

function mlUseSaved(id) {
  ML.active = id;
  mlLoginView();
}

async function mlDoLogin() {
  const email = (document.getElementById("ml-email").value || "").trim();
  const pwd = document.getElementById("ml-pwd").value || "";
  const hint = document.getElementById("ml-hint");
  const btn = document.getElementById("ml-login-btn");
  if (!email || !email.includes("@")) {
    hint.className = "ml-hint";
    hint.textContent = "请填完整的邮箱地址";
    return;
  }
  if (!pwd) {
    hint.className = "ml-hint";
    hint.textContent = "请填密码（QQ / 163 这类要填客户端授权码）";
    return;
  }
  const imap = (document.getElementById("ml-imap").value || "").trim();
  const smtp = (document.getElementById("ml-smtp").value || "").trim();
  const imapSsl = document.getElementById("ml-imap-ssl").checked;
  const modeSel = document.getElementById("ml-smtp-mode");
  const smode = modeSel ? modeSel.value : "auto";
  const smtpSsl = smode !== "none";
  let ip = parseInt((document.getElementById("ml-imap-port").value || "").trim(), 10);
  let sp = parseInt((document.getElementById("ml-smtp-port").value || "").trim(), 10);
  // 端口框留空不拦人：按加密方式取默认端口，直接在提示里说清楚用了哪个
  const autoPort = [];
  if (imap && !(ip > 0)) {
    ip = imapSsl ? 993 : 143;
    autoPort.push("IMAP " + ip);
  }
  if (smtp && !(sp > 0)) {
    sp = smode === "none" ? 25 : smode === "starttls" ? 587 : 465;
    autoPort.push("SMTP " + sp);
  }
  // 端口串协议的拦截：25 / 465 / 587 是发件口，110 是 POP3；143 / 993 是收件口
  if (imap && ip > 0 && [25, 110, 465, 587].includes(ip)) {
    hint.className = "ml-hint";
    hint.textContent =
      "收件端口 " + ip + " 不对：25/465/587 是发件（SMTP）用的，110 是 POP3。" +
      "收件是 IMAP，一般填 993（勾 SSL/TLS）或 143（不勾），留空也行";
    return;
  }
  if (smtp && sp > 0 && [110, 143, 993].includes(sp)) {
    hint.className = "ml-hint";
    hint.textContent =
      "发件端口 " + sp + " 不对：110 是 POP3、143/993 是收件（IMAP）用的。" +
      "发件一般是 465（SSL 直连）、587（STARTTLS）或 25（不加密）";
    return;
  }
  btn.disabled = true;
  btn.textContent = "正在连服务器…";
  hint.className = "ml-hint busy";
  hint.textContent = "正在用 IMAP 登录校验，通常 1-5 秒" + (autoPort.length ? "（端口留空，按 " + autoPort.join("、") + "）" : "");

  const payload = {
    email,
    password: pwd,
    remember: document.getElementById("ml-remember").checked,
  };
  if (imap) payload.imap_host = imap;
  if (smtp) payload.smtp_host = smtp;
  if (ip > 0) payload.imap_port = ip;
  if (sp > 0) payload.smtp_port = sp;
  // 收件、发件各管各的加密方式
  payload.imap_ssl = imapSsl;
  payload.smtp_ssl = smtpSsl;
  payload.ssl = imapSsl;
  // 内网自签证书：跳过证书链与主机名校验
  const ins = document.getElementById("ml-insecure");
  payload.insecure = ins ? ins.checked : false;
  // 发件加密方式：auto / ssl / starttls / none
  payload.smtp_mode = smode;

  let r = null;
  try {
    r = await apiPost("/api/modules/mail/login", payload, { timeout: 60000 });
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (!r.success) {
    btn.disabled = false;
    btn.textContent = "登录";
    hint.className = "ml-hint";
    hint.textContent = r.message || "登录失败";
    return;
  }
  await mlRefreshAccounts();
  ML.active = (r.data && r.data.account && r.data.account.id) || ML.active;
  ML.folder = "INBOX";
  ML.items = [];
  ML.uid = 0;
  mlPaint();
  toast("已登录 " + email);
}

/* ---------------- 主界面 ---------------- */

function mlShell() {
  const root = document.getElementById("ml-root");
  const acc = mlAcc();
  root.innerHTML = `
  <div class="ml-bar">
    <span class="ml-acc" title="${mlEsc(acc ? acc.email : "")}">${mlEsc(acc ? acc.email : "")}</span>
    <input class="ml-search" id="ml-q" placeholder="搜主题、发件人、正文（回车）" value="${mlEsc(ML.q)}"
           onkeydown="if(event.key==='Enter'){event.preventDefault();mlSearch();}">
    <div class="ml-gap"></div>
    <button class="ml-btn" onclick="mlLoad()">刷新</button>
    <button class="ml-btn primary" onclick="mlCompose()">写信</button>
    <button class="ml-btn" onclick="mlLogout()">退出</button>
  </div>
  <div class="ml-main">
    <div class="ml-list-wrap">
      <div class="ml-tabs">
        <span class="ml-tab ${ML.folder === "INBOX" ? "on" : ""}" onclick="mlPickFolder('INBOX')">收件箱</span>
        <span class="ml-tab ${ML.folder === "Sent" ? "on" : ""}" onclick="mlPickFolder('Sent')">已发送</span>
        <span class="ml-count" id="ml-count"></span>
      </div>
      <div class="ml-list" id="ml-list"></div>
    </div>
    <div class="ml-view" id="ml-view"></div>
  </div>`;
  mlViewEmpty();
}

function mlViewEmpty() {
  const v = document.getElementById("ml-view");
  if (!v) return;
  v.innerHTML = `<div class="ml-view-empty">左边选一封信看正文，<br>或者点右上角「写信」。</div>`;
  ML.view = "none";
}

function mlPickFolder(f) {
  if (ML.folder === f) return;
  ML.folder = f;
  ML.uid = 0;
  ML.items = [];
  document.querySelectorAll(".ml-tab").forEach((t) => {
    t.classList.toggle("on", t.textContent.trim() === (f === "INBOX" ? "收件箱" : "已发送"));
  });
  mlViewEmpty();
  mlLoad();
}

function mlSearch() {
  const box = document.getElementById("ml-q");
  ML.q = box ? box.value.trim() : "";
  ML.uid = 0;
  mlViewEmpty();
  mlLoad();
}

async function mlLoad() {
  const list = document.getElementById("ml-list");
  const count = document.getElementById("ml-count");
  if (list) list.innerHTML = '<div class="ml-empty">正在收取…</div>';
  if (count) count.textContent = "";

  const url =
    "/api/modules/mail/list?folder=" +
    encodeURIComponent(ML.folder) +
    "&limit=40&q=" +
    encodeURIComponent(ML.q);
  let r = null;
  try {
    r = await apiGet(url);
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (!r.success) {
    if (list) list.innerHTML = `<div class="ml-empty">${mlEsc(r.message || "收取失败")}</div>`;
    return;
  }
  ML.items = (r.data && r.data.items) || [];
  ML.total = (r.data && r.data.total) || 0;
  mlRenderList();
}

function mlRenderList() {
  const list = document.getElementById("ml-list");
  const count = document.getElementById("ml-count");
  if (!list) return;
  if (count) {
    count.textContent = ML.q
      ? `${ML.items.length} 封命中`
      : ML.total
      ? `${ML.total} 封，显示最近 ${ML.items.length} 封`
      : "";
  }
  if (!ML.items.length) {
    list.innerHTML = `<div class="ml-empty">${
      ML.q ? "没搜到匹配的邮件" : "这个文件夹里没有邮件"
    }</div>`;
    return;
  }
  list.innerHTML = ML.items
    .map(
      (it) => `
    <div class="ml-item ${it.seen ? "" : "unread"} ${it.uid === ML.uid ? "on" : ""}" onclick="mlOpen(${it.uid})">
      ${it.seen ? "" : '<i class="ml-dot"></i>'}
      <div class="ml-item-hd">
        <span class="ml-item-from">${mlEsc(mlShortFrom(it.from))}</span>
        <span class="ml-item-time">${mlEsc(it.time || "")}</span>
      </div>
      <div class="ml-item-sub">${mlEsc(it.subject || "（无主题）")}</div>
    </div>`
    )
    .join("");
}

function mlShortFrom(from) {
  const s = (from || "").trim();
  if (!s) return "（未知发件人）";
  const m = s.match(/^(.+?)\s*<[^>]+>$/);
  if (m) return m[1].replace(/^"|"$/g, "");
  return s;
}

async function mlOpen(uid) {
  ML.uid = uid;
  ML.view = "read";
  mlRenderList();
  const v = document.getElementById("ml-view");
  if (v) v.innerHTML = '<div class="ml-view-empty">正在打开…</div>';
  let r = null;
  try {
    r = await apiGet(
      "/api/modules/mail/read?uid=" + uid + "&folder=" + encodeURIComponent(ML.folder)
    );
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (!r.success) {
    if (v) v.innerHTML = `<div class="ml-view-empty">${mlEsc(r.message || "打开失败")}</div>`;
    return;
  }
  const it = ML.items.find((x) => x.uid === uid);
  if (it && !it.seen) {
    it.seen = true;
    mlRenderList();
  }
  mlRenderRead(r.data);
}

function mlRenderRead(d) {
  const v = document.getElementById("ml-view");
  if (!v) return;
  const atts = (d.attachments || [])
    .map((a) => `<span>${mlEsc(a.name)} · ${mlSize(a.size)}</span>`)
    .join("");
  const hasHtml = !!(d.html && d.html.trim());
  v.innerHTML = `
  <div class="ml-read">
    <div class="ml-read-hd">
      <div class="ml-read-sub">${mlEsc(d.subject || "（无主题）")}</div>
      <div class="ml-read-meta">
        <span>发件人 <b>${mlEsc(d.from || "-")}</b></span>
        <span>收件人 <b>${mlEsc(d.to || "-")}</b></span>
        <span>${mlEsc(d.date || "")}</span>
        <span style="margin-left:auto;display:flex;gap:8px">
          <button class="ml-btn" onclick="mlCompose(${mlEsc(JSON.stringify({ to: d.from || "", subject: d.subject || "" }))})">回复</button>
        </span>
      </div>
    </div>
    <div class="ml-read-body" id="ml-read-body">
      ${hasHtml ? '<iframe id="ml-frame" sandbox="allow-same-origin"></iframe>' : `<pre>${mlEsc(d.text || "（这封信没有正文）")}</pre>`}
      ${atts ? `<div class="ml-att">附件 ${atts}</div>` : ""}
    </div>
  </div>`;

  if (hasHtml) {
    const f = document.getElementById("ml-frame");
    f.srcdoc =
      '<!doctype html><meta charset="utf-8"><base target="_blank">' +
      '<style>html,body{margin:0}body{font:13px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2937;word-break:break-word}img{max-width:100%!important;height:auto!important}table{max-width:100%}</style>' +
      d.html;
    f.onload = () => {
      try {
        const h = f.contentDocument.documentElement.scrollHeight;
        f.style.height = Math.max(320, h + 10) + "px";
      } catch (e) {
        f.style.height = "560px";
      }
    };
  }
}

function mlSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + " B";
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
  return (v / 1024 / 1024).toFixed(1) + " MB";
}

/* ---------------- 写信 ---------------- */

function mlCompose(reply) {
  const pre = reply || {};
  const sd = ML.draft || {};
  ML.view = "compose";
  const v = document.getElementById("ml-view");
  if (!v) return;
  v.innerHTML = `
  <div class="ml-compose">
    <div class="ml-cp-hd">写信</div>
    <div class="ml-cp-row"><span>收件人</span>
      <input id="ml-to" placeholder="多个用逗号分隔" value="${mlEsc(sd.to || pre.to || "")}">
    </div>
    <div class="ml-cp-row"><span>抄送</span>
      <input id="ml-cc" placeholder="可留空" value="${mlEsc(sd.cc || "")}">
    </div>
    <div class="ml-cp-row"><span>主题</span>
      <input id="ml-subject" placeholder="（无主题）" value="${mlEsc(sd.subject || (pre.subject ? "回复：" + pre.subject : ""))}">
    </div>
    <textarea class="ml-cp-body" id="ml-body" placeholder="正文…">${mlEsc(sd.body || "")}</textarea>
    <div class="ml-cp-ft">
      <button class="ml-btn primary" id="ml-send-btn" onclick="mlSend()">发送</button>
      <button class="ml-btn" onclick="mlViewEmpty()">取消</button>
      <span class="ml-hint" id="ml-send-hint" style="margin-top:0"></span>
    </div>
  </div>`;
  if (!pre.to) {
    const sub = document.getElementById("ml-subject");
    if (!sd.subject && sub && !sub.value) sub.focus();
  }
  const to = document.getElementById("ml-to");
  if (pre.to && to) to.focus();
}

async function mlSend() {
  const to = (document.getElementById("ml-to").value || "").trim();
  const cc = (document.getElementById("ml-cc").value || "").trim();
  const subject = (document.getElementById("ml-subject").value || "").trim();
  const body = document.getElementById("ml-body").value || "";
  const hint = document.getElementById("ml-send-hint");
  const btn = document.getElementById("ml-send-btn");
  if (!to) {
    hint.className = "ml-hint";
    hint.textContent = "收件人不能为空";
    return;
  }
  if (!body.trim()) {
    hint.className = "ml-hint";
    hint.textContent = "正文是空的";
    return;
  }
  ML.draft = { to, cc, subject, body };
  btn.disabled = true;
  btn.textContent = "发送中…";
  hint.className = "ml-hint";
  hint.textContent = "正在通过 SMTP 投递";
  let r = null;
  try {
    r = await apiPost("/api/modules/mail/send", { to, cc, subject, body, html: false }, { timeout: 60000 });
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (!r.success) {
    btn.disabled = false;
    btn.textContent = "发送";
    hint.className = "ml-hint";
    hint.textContent = r.message || "发送失败";
    return;
  }
  ML.draft = null;
  toast("已发送");
  mlViewEmpty();
  if (ML.folder === "Sent") mlLoad();
}

/* ---------------- 账号操作 ---------------- */

async function mlLogout() {
  try {
    await apiPost("/api/modules/mail/logout", {});
  } catch (e) {
    /* 忽略 */
  }
  ML.items = [];
  ML.uid = 0;
  ML.view = "none";
  await mlRefreshAccounts();
  mlLoginView("", "已退出，记住的密码已清除。");
}

async function mlRemove(id) {
  try {
    await apiPost("/api/modules/mail/remove", { id });
  } catch (e) {
    /* 忽略 */
  }
  await mlRefreshAccounts();
  if (!ML.accounts.length) {
    ML.active = "";
    mlLoginView("", "账号已删除。");
    return;
  }
  if (!mlAcc()) ML.active = ML.accounts[0].id;
  mlPaint();
  toast("账号已删除");
}
