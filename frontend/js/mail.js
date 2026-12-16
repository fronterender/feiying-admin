/* =========================================================
   MD 邮箱：账号密码登录（IMAP 收 / SMTP 发）
   列表 → 读信 → 写信，全程只调 /api/modules/mail/*
   ========================================================= */

const ML = {
  accounts: [],
  active: "",
  folder: "INBOX",
  group: "",      // 选中的邮件分组 id；空 = 按文件夹看
  groups: [],
  items: [],
  total: null,    // 总封数；分组没扫完时是 null（表示还有更多）
  hasMore: false,
  loadingMore: false,
  loadSeq: 0,     // 切换文件夹 / 搜索后让旧请求的响应作废
  pageSize: 40,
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
  await mlPaint();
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

async function mlRefreshGroups() {
  try {
    const r = await apiGet("/api/modules/mail/groups");
    if (r && r.success && r.data) {
      ML.groups = r.data.groups || [];
    } else {
      ML.groups = [];
    }
  } catch (e) {
    ML.groups = [];
  }
  if (ML.group && !ML.groups.some((g) => g.id === ML.group)) ML.group = "";
}

async function mlPaint() {
  const acc = mlAcc();
  if (!acc || !acc.has_password) {
    ML.groups = [];
    ML.group = "";
    mlLoginView();
    return;
  }
  await mlRefreshGroups();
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
  if (!email) {
    hint.className = "ml-hint";
    hint.textContent = "请填邮箱账号";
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
  ML.group = "";
  ML.items = [];
  ML.uid = 0;
  mlPaint();
  toast("已登录 " + email);
}

/* ---------------- 主界面 ---------------- */

function mlTabsHtml() {
  const grp = ML.groups
    .map(
      (g) => `<span class="ml-tab ${ML.group === g.id ? "on" : ""}" data-group="${mlEsc(g.id)}"
        title="发件人后缀：${mlEsc(g.rules.join("、"))}"
        onclick="mlPickGroup('${mlEsc(g.id)}')">${mlEsc(g.name)}</span>`
    )
    .join("");
  return `
    <span class="ml-tab ${!ML.group && ML.folder === "INBOX" ? "on" : ""}" data-folder="INBOX" onclick="mlPickFolder('INBOX')">收件箱</span>
    <span class="ml-tab ${!ML.group && ML.folder === "Sent" ? "on" : ""}" data-folder="Sent" onclick="mlPickFolder('Sent')">已发送</span>
    ${ML.groups.length ? '<span class="ml-tab-sep"></span>' : ""}
    ${grp}
    <span class="ml-tab-add" onclick="mlGroupMgr()" title="按发件人邮箱后缀把邮件分到不同分组">${ML.groups.length ? "＋分组" : "＋ 新建分组"}</span>
    <span class="ml-count" id="ml-count"></span>`;
}

function mlRepaintTabs() {
  const el = document.getElementById("ml-tabs");
  if (el) el.innerHTML = mlTabsHtml();
}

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
      <div class="ml-tabs" id="ml-tabs">${mlTabsHtml()}</div>
      <div class="ml-list" id="ml-list" onscroll="mlOnScroll()"></div>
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
  if (!ML.group && ML.folder === f) return;
  ML.group = "";
  ML.folder = f;
  ML.uid = 0;
  ML.items = [];
  mlRepaintTabs();
  mlViewEmpty();
  mlLoad();
}

function mlPickGroup(id) {
  if (ML.group === id) return;
  ML.group = id;
  ML.folder = "INBOX";
  ML.uid = 0;
  ML.items = [];
  mlRepaintTabs();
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

function mlListUrl(offset) {
  const base = ML.group
    ? "/api/modules/mail/list?group=" + encodeURIComponent(ML.group)
    : "/api/modules/mail/list?folder=" + encodeURIComponent(ML.folder);
  return (
    base +
    "&offset=" + offset +
    "&limit=" + ML.pageSize +
    "&q=" + encodeURIComponent(ML.q)
  );
}

async function mlLoad() {
  const seq = ++ML.loadSeq;
  ML.loadingMore = false;
  ML.hasMore = false;
  const list = document.getElementById("ml-list");
  const count = document.getElementById("ml-count");
  if (list) list.innerHTML = '<div class="ml-empty">正在收取…</div>';
  if (count) count.textContent = "";

  let r = null;
  try {
    r = await apiGet(mlListUrl(0));
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (seq !== ML.loadSeq) return; // 期间切换了文件夹 / 重新搜索，丢弃旧响应
  if (!r.success) {
    if (list) list.innerHTML = `<div class="ml-empty">${mlEsc(r.message || "收取失败")}</div>`;
    return;
  }
  const data = r.data || {};
  ML.items = data.items || [];
  ML.total = data.total === null || data.total === undefined ? null : data.total;
  ML.hasMore = !!data.has_more;
  mlRenderList();
  mlCheckFill();
}

async function mlLoadMore() {
  if (ML.loadingMore || !ML.hasMore) return;
  const seq = ML.loadSeq;
  ML.loadingMore = true;
  mlPaintFoot();
  let r = null;
  try {
    r = await apiGet(mlListUrl(ML.items.length));
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (seq !== ML.loadSeq) return;
  ML.loadingMore = false;
  if (!r.success) {
    mlPaintFoot(r.message || "加载更多失败");
    return;
  }
  const data = r.data || {};
  const more = data.items || [];
  const seen = new Set(ML.items.map((x) => x.uid));
  const add = more.filter((x) => !seen.has(x.uid));
  if (data.total !== null && data.total !== undefined) ML.total = data.total;
  ML.hasMore = !!data.has_more;
  if (!add.length && ML.hasMore) {
    // 极端情况：服务端返回的都被去重了，继续再拉一页
    mlPaintFoot();
    mlLoadMore();
    return;
  }
  ML.items = ML.items.concat(add);
  const list = document.getElementById("ml-list");
  const foot = document.getElementById("ml-foot");
  if (list && foot) {
    foot.insertAdjacentHTML("beforebegin", add.map(mlItemHtml).join(""));
  } else {
    mlRenderList();
    return;
  }
  mlPaintCount();
  mlPaintFoot();
  mlCheckFill();
}

// 首屏没撑满列表区域（比如一页只有几封）时，自动继续加载
function mlCheckFill() {
  const list = document.getElementById("ml-list");
  if (!list || !ML.hasMore || ML.loadingMore) return;
  if (list.scrollHeight <= list.clientHeight + 4) mlLoadMore();
}

// 滚到接近底部自动加载下一页
function mlOnScroll() {
  const list = document.getElementById("ml-list");
  if (!list || !ML.hasMore || ML.loadingMore) return;
  if (list.scrollTop + list.clientHeight >= list.scrollHeight - 120) {
    mlLoadMore();
  }
}

function mlItemHtml(it) {
  return `
    <div class="ml-item ${it.seen ? "" : "unread"} ${it.uid === ML.uid ? "on" : ""}" data-uid="${it.uid}" onclick="mlOpen(${it.uid})">
      ${it.seen ? "" : '<i class="ml-dot"></i>'}
      <div class="ml-item-hd">
        <span class="ml-item-from">${mlEsc(mlShortFrom(it.from))}</span>
        <span class="ml-item-time">${mlEsc(it.time || "")}</span>
      </div>
      <div class="ml-item-sub">${mlEsc(it.subject || "（无主题）")}</div>
    </div>`;
}

function mlFootHtml(err) {
  if (ML.loadingMore) {
    return '<div class="ml-list-foot" id="ml-foot">正在加载更多…</div>';
  }
  if (err) {
    return `<div class="ml-list-foot err" id="ml-foot" onclick="mlLoadMore()">${mlEsc(err)}，点此重试</div>`;
  }
  if (ML.hasMore) {
    return '<div class="ml-list-foot" id="ml-foot">下滑加载更多</div>';
  }
  return ML.items.length ? '<div class="ml-list-foot" id="ml-foot">没有更多了</div>' : "";
}

function mlPaintFoot(err) {
  const foot = document.getElementById("ml-foot");
  if (!foot) return;
  const tmp = document.createElement("div");
  tmp.innerHTML = mlFootHtml(err);
  const next = tmp.firstElementChild;
  if (next) foot.replaceWith(next);
}

function mlPaintCount() {
  const count = document.getElementById("ml-count");
  if (!count) return;
  const grp = ML.group ? ML.groups.find((g) => g.id === ML.group) : null;
  const n = ML.items.length;
  const known = ML.total !== null && ML.total !== undefined;
  const allLoaded = known && n >= ML.total;
  if (ML.q) {
    count.textContent = known ? `${ML.total} 封命中` : `${n} 封命中`;
  } else if (grp) {
    if (!known) count.textContent = `「${grp.name}」已显示 ${n} 封`;
    else if (allLoaded) count.textContent = `「${grp.name}」${ML.total} 封`;
    else count.textContent = `「${grp.name}」${ML.total} 封，已显示 ${n} 封`;
  } else if (!known) {
    count.textContent = `已显示 ${n} 封`;
  } else if (allLoaded) {
    count.textContent = `${ML.total} 封`;
  } else {
    count.textContent = `${ML.total} 封，已显示 ${n} 封`;
  }
}

function mlRenderList() {
  const list = document.getElementById("ml-list");
  if (!list) return;
  mlPaintCount();
  const grp = ML.group ? ML.groups.find((g) => g.id === ML.group) : null;
  if (!ML.items.length) {
    list.innerHTML = `<div class="ml-empty">${
      ML.q
        ? "没搜到匹配的邮件"
        : grp
        ? `「${mlEsc(grp.name)}」里还没有符合条件的邮件（规则：${mlEsc(grp.rules.map((r) => "@" + r).join("、"))}）`
        : "这个文件夹里没有邮件"
    }</div>`;
    return;
  }
  list.innerHTML = ML.items.map(mlItemHtml).join("") + mlFootHtml();
}

// 只更新选中 / 未读状态，不重建整个列表（翻页后保持滚动位置）
function mlSyncItemState() {
  const list = document.getElementById("ml-list");
  if (!list) return;
  list.querySelectorAll(".ml-item").forEach((el) => {
    const uid = parseInt(el.dataset.uid, 10);
    const it = ML.items.find((x) => x.uid === uid);
    if (!it) return;
    el.classList.toggle("on", it.uid === ML.uid);
    el.classList.toggle("unread", !it.seen);
    const dot = el.querySelector(".ml-dot");
    if (it.seen && dot) dot.remove();
  });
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
  mlSyncItemState();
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
    mlSyncItemState();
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

/* ---------------- 邮件分组 ---------------- */

function mlGroupClose() {
  const m = document.getElementById("ml-gmask");
  if (m) m.style.display = "none";
}

function mlGroupErr(msg) {
  const h = document.getElementById("ml-g-hint");
  if (h) {
    h.className = "ml-hint";
    h.textContent = msg;
  }
}

function mlGroupMgr(okText) {
  let mask = document.getElementById("ml-gmask");
  if (!mask) {
    mask = document.createElement("div");
    mask.className = "ml-mask";
    mask.id = "ml-gmask";
    mask.onclick = (e) => {
      if (e.target === mask) mlGroupClose();
    };
    document.body.appendChild(mask);
  }
  const rows = ML.groups
    .map(
      (g) => `
    <div class="ml-grow" data-id="${mlEsc(g.id)}">
      <input class="ml-gname" value="${mlEsc(g.name)}" placeholder="分组名称">
      <input class="ml-grules" value="${mlEsc(g.rules.map((r) => "@" + r).join("，"))}" placeholder="邮箱后缀，如 @lusterinc.com">
      <button class="ml-btn" onclick="mlGroupSave('${mlEsc(g.id)}', this)">保存</button>
      <button class="ml-btn" onclick="mlGroupDel('${mlEsc(g.id)}', this)">删除</button>
    </div>`
    )
    .join("");
  mask.innerHTML = `
  <div class="ml-modal" onclick="event.stopPropagation()">
    <div class="ml-modal-hd">邮件分组</div>
    <div class="ml-modal-sub">按<b>发件人</b>的邮箱后缀归类收件箱里的邮件：填 @lusterinc.com（或 lusterinc.com），多个用逗号隔开。符合条件的邮件会自动出现在对应分组里，原邮件仍在收件箱。</div>
    <div class="ml-glist">
      ${rows || '<div class="ml-gempty">还没有分组，先在下面加一个</div>'}
      <div class="ml-grow ml-gnew" data-id="">
        <input class="ml-gname" placeholder="新分组名称">
        <input class="ml-grules" placeholder="邮箱后缀，如 @lusterinc.com">
        <button class="ml-btn primary" onclick="mlGroupSave('', this)">添加</button>
      </div>
    </div>
    <div class="ml-modal-ft">
      <span class="ml-hint" id="ml-g-hint" style="margin-top:0">${mlEsc(okText || "")}</span>
      <div class="ml-gap"></div>
      <button class="ml-btn" onclick="mlGroupClose()">关闭</button>
    </div>
  </div>`;
  mask.style.display = "flex";
  const h = document.getElementById("ml-g-hint");
  if (h && okText) h.className = "ml-hint ok";
}

async function mlGroupSave(id, btn) {
  const mask = document.getElementById("ml-gmask");
  if (!mask) return;
  const row = id
    ? mask.querySelector(`.ml-grow[data-id="${id}"]`)
    : mask.querySelector(".ml-grow.ml-gnew");
  if (!row) return;
  const name = (row.querySelector(".ml-gname").value || "").trim();
  const rules = (row.querySelector(".ml-grules").value || "").trim();
  if (!name) return mlGroupErr("请填分组名称");
  if (!rules) return mlGroupErr("至少填一个邮箱后缀，比如 lusterinc.com");
  const old = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "保存中…";
  }
  let r = null;
  try {
    r = await apiPost("/api/modules/mail/group/save", { id: id || "", name, rules });
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (btn) {
    btn.disabled = false;
    btn.textContent = old;
  }
  if (!r.success) return mlGroupErr(r.message || "保存失败");
  await mlRefreshGroups();
  if (ML.group && !ML.groups.some((g) => g.id === ML.group)) ML.group = "";
  mlGroupMgr(id ? "已保存" : "已添加分组");
  mlRepaintTabs();
  mlLoad();
}

async function mlGroupDel(id, btn) {
  const g = ML.groups.find((x) => x.id === id);
  if (!g) return;
  if (!window.confirm(`删除分组「${g.name}」？分组里的邮件不会被删除，只是不再归类显示。`)) return;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "删除中…";
  }
  let r = null;
  try {
    r = await apiPost("/api/modules/mail/group/remove", { id });
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (!r.success) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "删除";
    }
    return mlGroupErr(r.message || "删除失败");
  }
  const wasActive = ML.group === id;
  await mlRefreshGroups();
  if (wasActive) {
    ML.group = "";
    ML.folder = "INBOX";
    ML.uid = 0;
    ML.items = [];
    mlViewEmpty();
  }
  mlGroupMgr("已删除");
  mlRepaintTabs();
  if (wasActive) mlLoad();
  else mlRenderList();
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
  ML.group = "";
  ML.groups = [];
  ML.view = "none";
  mlGroupClose();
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
