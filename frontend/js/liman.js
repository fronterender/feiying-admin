/* =========================================================
   理文提单：LM 账号自动登录理文行政办公系统 + 模块自带 MCP 服务
   ========================================================= */

const LM = { running: false, last: null, storeKey: "liman.form" };

function lmStore() {
  try {
    return JSON.parse(localStorage.getItem(LM.storeKey) || "{}") || {};
  } catch (e) {
    return {};
  }
}

function lmRemember(v) {
  try {
    // 只记地址、账号、组织，密码不落地
    const prev = lmStore();
    localStorage.setItem(LM.storeKey, JSON.stringify({
      url: v.url,
      account: v.account,
      org: v.org,
      ticket: v.ticket !== undefined ? v.ticket : (prev.ticket || ""),
    }));
  } catch (e) { /* 隐私模式忽略 */ }
}

function renderLiman(m) {
  const area = document.getElementById("content");
  area.classList.remove("audit-mode");
  area.classList.remove("log-mode");

  const mcp = `${location.origin}/api/liman/mcp`;
  const demo = `${location.origin}/api/modules/liman/demo/login.html`;
  const saved = lmStore();

  area.innerHTML = `
    <div class="lm-wrap">
      <div class="lm-hero">
        <div class="lm-hero-mark">LM</div>
        <div class="lm-hero-txt">
          <div class="lm-hero-t">理文行政办公系统</div>
          <div class="lm-hero-s">Lee &amp; Man Office Suite · 专属模块</div>
        </div>
        <div class="lm-hero-tags">
          <span class="lm-hero-tag">LM 账号登录</span>
          <span class="lm-hero-tag">基础服务支持查单</span>
          <span class="lm-hero-tag ok">MCP 已就绪</span>
        </div>
      </div>
      <div class="lm-card">
        <div class="lm-head">
          <div class="lm-title">自动登录<span class="lm-tag">LM 账号</span></div>
          <div class="lm-ops">
            <button class="lm-btn ghost" onclick="lmOpenDemo()">打开示例登录页</button>
            <button class="lm-btn" id="lm-go" onclick="lmLogin()">开始登录</button>
          </div>
        </div>
        <div class="lm-form">
          <label class="lm-f wide"><span>登录地址</span>
            <input id="lm-url" placeholder="https://lmofsuat.leemanpaper.com/main/login.html"
                   value="${escapeHtml(saved.url || demo)}"></label>
          <label class="lm-f"><span>LM 账号</span>
            <input id="lm-account" autocomplete="username" value="${escapeHtml(saved.account || "")}"></label>
          <label class="lm-f"><span>密码</span>
            <input id="lm-password" type="password" autocomplete="current-password" placeholder="只在内存里过一遍"></label>
          <label class="lm-f"><span>组织编码</span>
            <input id="lm-org" placeholder="选填" value="${escapeHtml(saved.org || "")}"></label>
        </div>
        <div class="lm-switch">
          <label class="lm-chk"><input type="checkbox" id="lm-headed"
            ${saved.headed === false ? "" : "checked"}> <span>显示浏览器窗口（仅「开始登录」）</span></label>
          <div class="lm-chk-s">勾上就走有界面 Chrome，能看着它一路点；关掉就后台无头执行。查询服务单一律无头。</div>
        </div>
        <div class="lm-hint">登录方式固定为 <b>LM 账号</b>（提交 <code>loginMethod=false</code>），域账号不支持。地址填登录页本身即可，提交地址从页面表单里读。</div>
      </div>

      <div class="lm-card">
        <div class="lm-head">
          <div class="lm-title">服务单查询<span class="lm-tag">IT服务支持 · 基础服务支持</span></div>
          <div class="lm-ops">
            <button class="lm-btn" id="lm-tk-go" onclick="lmTicket()">查询</button>
          </div>
        </div>
        <div class="lm-form">
          <label class="lm-f wide"><span>服务单号</span>
            <input id="lm-ticket-no" placeholder="例如 LMIT2026120001"
                   value="${escapeHtml(saved.ticket || "")}"></label>
        </div>
        <div class="lm-hint">用上面填的地址 / 账号 / 密码登录，再进 <b>IT服务支持 → 基础服务支持</b> 按单号查询，返回第一条记录的全部字段。<br>
          查询固定走<b>后台无头浏览器</b>（不弹窗口），每一步取到的结果都写进下面的「执行记录」。</div>
        <div class="lm-ticket" id="lm-ticket"></div>
      </div>

      <div class="lm-card">
        <div class="lm-head">
          <div class="lm-title">MCP 服务<span class="lm-tag ok">已就绪</span></div>
          <div class="lm-ops"><button class="lm-btn ghost" onclick="lmCopyMcp()">复制地址</button></div>
        </div>
        <div class="lm-mcp">
          <div class="lm-row"><span>端点</span><code>${escapeHtml(mcp)}</code></div>
          <div class="lm-row"><span>方法</span><code>initialize · tools/list · tools/call</code></div>
          <div class="lm-row"><span>工具</span><code>liman_login(url, account, password, org_code?, login_method?)</code></div>
          <div class="lm-row"><span>工具</span><code>liman_ticket(service_no, url, account, password, org_code?, login_method?)</code></div>
        </div>
      </div>

      <div class="lm-card">
        <div class="lm-head"><div class="lm-title">执行结果</div></div>
        <div class="lm-result" id="lm-result">
          <div class="lm-empty">还没有执行。填好账号密码，点右上角「开始登录」。</div>
        </div>
      </div>
    </div>`;

  if (LM.last) lmRenderResult(LM.last);
}

function lmHeaded() {
  const el = document.getElementById("lm-headed");
  return !el || !!el.checked;
}

function lmVal(id) {
  const el = document.getElementById(id);
  return el ? String(el.value || "").trim() : "";
}

async function lmLogin() {
  if (LM.running) return;
  const url = lmVal("lm-url");
  const account = lmVal("lm-account");
  const password = (document.getElementById("lm-password") || {}).value || "";
  const org = lmVal("lm-org");

  if (!url) { toast("先填登录地址"); return; }
  if (!account) { toast("先填 LM 账号"); return; }
  if (!password) { toast("先填密码"); return; }

  LM.running = true;
  const btn = document.getElementById("lm-go");
  if (btn) { btn.classList.add("disabled"); btn.innerText = "登录中…"; }
  const box = document.getElementById("lm-result");
  if (box) box.innerHTML = `<div class="lm-empty">${lmHeaded() ? "正在弹出 Chrome 窗口" : "正在后台打开"}登录页、解析表单并提交…</div>`;

  let res = null;
  try {
    res = await apiPost("/api/modules/liman/run", {
      url,
      account,
      password,
      org_code: org,
      login_method: "lm",
      headless: !lmHeaded(),
    });
  } catch (e) {
    res = null;
  }

  LM.running = false;
  if (btn) { btn.classList.remove("disabled"); btn.innerText = "开始登录"; }

  if (!res || !res.success) {
    const msg = (res && res.message) || "本地服务没响应";
    if (box) box.innerHTML = `<div class="lm-empty bad">${escapeHtml(msg)}</div>`;
    toast(msg);
    return;
  }

  LM.last = res.data || {};
  lmRemember({ url, account, org, headed: lmHeaded() });
  lmRenderResult(LM.last);
  toast(LM.last.ok ? "登录成功，已拿到会话" : (LM.last.message || "登录失败"));
}

async function lmTicket() {
  if (LM.running) return;
  const url = lmVal("lm-url");
  const account = lmVal("lm-account");
  const org = lmVal("lm-org");
  const password = (document.getElementById("lm-password") || {}).value || "";
  const no = lmVal("lm-ticket-no");

  if (!url) { toast("先填登录地址"); return; }
  if (!account) { toast("先填 LM 账号"); return; }
  if (!password) { toast("先填密码"); return; }
  if (!no) { toast("先填服务单号"); return; }

  LM.running = true;
  const btn = document.getElementById("lm-tk-go");
  if (btn) { btn.classList.add("disabled"); btn.innerText = "查询中…"; }
  const box = document.getElementById("lm-ticket");
  const t0 = Date.now();
  const tick = () => {
    const el = document.getElementById("lm-tk-log");
    if (el) el.innerText = `无头浏览器执行中… 已用 ${((Date.now() - t0) / 1000).toFixed(1)}s`;
  };
  if (box) {
    box.innerHTML = `<div class="lm-log"><div class="lm-log-hd"><b>执行记录</b><span>无头浏览器</span></div>
      <div class="lm-log-live" id="lm-tk-log">无头浏览器执行中… 已用 0.0s</div></div>`;
  }
  if (LM.timer) clearInterval(LM.timer);
  LM.timer = setInterval(tick, 200);

  let res = null;
  try {
    res = await apiPost("/api/modules/liman/ticket", {
      url,
      account,
      password,
      org_code: org,
      login_method: "lm",
      service_no: no,
      // 提单固定无头：不弹窗口，过程全部写进下方记录
      headless: true,
    });
  } catch (e) {
    res = null;
  }

  LM.running = false;
  if (LM.timer) { clearInterval(LM.timer); LM.timer = null; }
  if (btn) { btn.classList.remove("disabled"); btn.innerText = "查询"; }

  if (!res || !res.success) {
    const msg = (res && res.message) || "本地服务没响应";
    if (box) box.innerHTML = `<div class="lm-empty bad">${escapeHtml(msg)}</div>`;
    toast(msg);
    return;
  }

  const d = res.data || {};
  lmRemember({ url, account, org, ticket: no, headed: lmHeaded() });
  lmRenderTicket(d);
  toast(d.found ? "已返回第一条服务单" : (d.message || "没查到"));
}

function lmFmtMs(ms) {
  const n = Number(ms);
  if (!isFinite(n) || n <= 0) return "";
  return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
}

// 一步里取到的结果：地址、标题、列表页、行数、失败原因…
function lmStepBits(s) {
  const bits = [];
  if (s.url) bits.push("地址 " + s.url);
  if (s.submitUrl && s.submitUrl !== s.url) bits.push("提交 " + s.submitUrl);
  if (s.title) bits.push("标题 " + s.title);
  if (s.frameUrl) bits.push("列表页 " + s.frameUrl);
  if (s.menuState) bits.push("菜单 " + s.menuState);
  if (s.field) bits.push("字段 " + s.field);
  if (s.status) bits.push("HTTP " + s.status);
  if (s.via) bits.push("提交方式 " + s.via);
  if (s.rows !== undefined && s.rows !== null) bits.push("结果行数 " + s.rows);
  if (s.kind && s.kind !== "none") bits.push("表格 " + s.kind);
  if (s.browser) bits.push(s.browser);
  if (s.clicked === true) bits.push("已点查询");
  if (s.reason) bits.push("原因 " + s.reason);
  if (s.message) bits.push(s.message);
  return bits;
}

function lmStepsLog(steps, d) {
  const list = Array.isArray(steps) ? steps : [];
  const eng = d && d.engine === "http" ? "HTTP 探测" : "无头浏览器";
  const head = `<div class="lm-log-hd"><b>执行记录</b>
    <span>${eng} · ${list.length} 步 · ${escapeHtml(lmFmtMs(d && d.elapsedMs))}</span></div>`;
  if (!list.length) {
    return `<div class="lm-log">${head}<div class="lm-empty">没有步骤记录</div></div>`;
  }
  const rows = list
    .map((s, i) => {
      const bits = lmStepBits(s);
      const bad = s.ok === false;
      return `<div class="lm-log-row${bad ? " bad" : ""}">
        <span class="lm-log-no">${String(i + 1).padStart(2, "0")}</span>
        <div class="lm-log-main">
          <div class="lm-log-t">${escapeHtml(s.step || "步骤")}<i>${escapeHtml(lmFmtMs(s.ms))}</i></div>
          ${bits.length ? `<div class="lm-log-d">${bits.map(escapeHtml).join(" · ")}</div>` : ""}
        </div></div>`;
    })
    .join("");
  return `<div class="lm-log">${head}<div class="lm-log-body">${rows}</div></div>`;
}

function lmRenderTicket(d) {
  const box = document.getElementById("lm-ticket");
  if (!box) return;
  d = d || {};
  const log = lmStepsLog(d.steps, d);

  if (!d.ok) {
    box.innerHTML = `<div class="lm-banner bad">
        <span class="lm-banner-t">查询失败</span>
        <span class="lm-banner-m">${escapeHtml(d.message || "查询失败")}</span>
        <span class="lm-banner-x">${escapeHtml(lmFmtMs(d.elapsedMs))}</span></div>
      ${log}`;
    return;
  }

  const t = d.ticket || null;
  const total = d.total === null || d.total === undefined ? d.count : d.total;
  const engine = d.engine === "browser" ? "无头浏览器执行" : "HTTP 探测";
  const table = t
    ? `<table class="lm-tk">${Object.keys(t)
        .map(
          (k) =>
            `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(String(t[k] === null || t[k] === undefined ? "" : t[k]))}</td></tr>`
        )
        .join("")}</table>`
    : `<div class="lm-empty">${escapeHtml(d.message || "没有查到记录")}</div>`;
  const shot = d.shot
    ? `<div class="lm-sec-t">结果页截图<span class="lm-sec-x">点图片可放大</span></div>
       <img class="lm-shot" src="${d.shot}" alt="查询结果" onclick="this.classList.toggle('zoom')">`
    : "";

  box.innerHTML = `<div class="lm-banner ${d.total ? "ok" : "bad"}">
      <span class="lm-banner-t">${t ? "查到记录" : "没查到"}</span>
      <span class="lm-banner-m">${escapeHtml(d.message || "")}</span>
      <span class="lm-banner-x">${escapeHtml(lmFmtMs(d.elapsedMs))}</span></div>
    <div class="lm-tk-head">共 <b>${escapeHtml(String(total === null || total === undefined ? 0 : total))}</b> 条${t ? "，已返回第一条" : ""} · ${engine} · 页面 <code>${escapeHtml(d.frameUrl || d.queryUrl || "")}</code></div>
    ${table}
    ${shot}
    ${log}`;
}

function lmRenderResult(r) {
  const box = document.getElementById("lm-result");
  if (!box) return;

  const ok = !!r.ok;
  const steps = Array.isArray(r.steps) ? r.steps : [];
  const submitted = Array.isArray(r.submitted) ? r.submitted : [];
  const cookies = Array.isArray(r.cookies) ? r.cookies : [];
  const menus = Array.isArray(r.menus) ? r.menus : [];
  const frames = Array.isArray(r.iframes) ? r.iframes : [];
  const frame = r.frame && typeof r.frame === "object" ? r.frame : null;
  const engine = r.engine === "browser" ? "无头浏览器" : (r.engine === "http" ? "HTTP 探测" : "");

  const stepRows = steps
    .map((s) => {
      const bits = [];
      if (s.url) bits.push(escapeHtml(s.url));
      if (s.submitUrl && s.submitUrl !== s.url) bits.push("→ " + escapeHtml(s.submitUrl));
      if (s.status) bits.push(`HTTP ${s.status}`);
      if (s.browser) bits.push(escapeHtml(s.browser));
      if (s.frameUrl) bits.push(escapeHtml(s.frameUrl));
      if (s.menuState) bits.push(escapeHtml(s.menuState));
      if (s.reason) bits.push(escapeHtml(s.reason));
      if (s.ms !== undefined) bits.push(`${s.ms}ms`);
      return `<div class="lm-step"><span class="lm-dot"></span>
        <div class="lm-step-main"><b>${escapeHtml(s.step || "")}</b>
          <div class="lm-step-sub">${bits.join(" · ")}</div></div></div>`;
    })
    .join("");

  const fieldRows = submitted
    .map(
      (f) =>
        `<span class="lm-chip"><b>${escapeHtml(f.field || "")}</b>=${escapeHtml(String(f.value ?? ""))}</span>`
    )
    .join("");

  const menuChips = menus.map((m) => `<span class="lm-chip">${escapeHtml(m)}</span>`).join("");
  const frameChips = frames
    .map((f) => `<span class="lm-chip mono">${escapeHtml(f)}</span>`)
    .join("");

  const inputChips = frame && Array.isArray(frame.inputs)
    ? frame.inputs
        .map(
          (i) =>
            `<span class="lm-chip"><b>${escapeHtml(i.name || "(无名)")}</b>${i.ph ? " · " + escapeHtml(i.ph) : ""}</span>`
        )
        .join("")
    : "";
  const btnChips = frame && Array.isArray(frame.buttons)
    ? frame.buttons.map((b) => `<span class="lm-chip">${escapeHtml(b)}</span>`).join("")
    : "";

  const shot = r.shot
    ? `<div class="lm-sec-t">登录后页面截图<span class="lm-sec-x">点图片可放大</span></div>
       <img class="lm-shot" src="${r.shot}" alt="登录后页面" onclick="this.classList.toggle('zoom')">`
    : "";

  const frameBlock = frame
    ? `<div class="lm-sec-t">列表页（基础服务支持 iframe）</div>
       <div class="lm-grid">
         <div class="lm-kv"><span>地址</span><code>${escapeHtml(frame.url || "-")}</code></div>
         <div class="lm-kv"><span>标题</span><code>${escapeHtml(frame.title || "-")}</code></div>
       </div>
       <div class="lm-sec-s">输入框</div>
       <div class="lm-chips">${inputChips || `<span class="lm-empty">无</span>`}</div>
       <div class="lm-sec-s">按钮</div>
       <div class="lm-chips">${btnChips || `<span class="lm-empty">无</span>`}</div>
       <div class="lm-sec-s">页面正文</div>
       <pre class="lm-page">${escapeHtml(frame.text || "")}</pre>`
    : "";

  box.innerHTML = `
    <div class="lm-banner ${ok ? "ok" : "bad"}">
      <span class="lm-banner-t">${ok ? "登录成功" : "登录失败"}</span>
      <span class="lm-banner-m">${escapeHtml(r.message || "")}</span>
      <span class="lm-banner-x">${r.elapsedMs !== undefined ? r.elapsedMs + "ms" : ""}</span>
    </div>
    <div class="lm-grid">
      <div class="lm-kv"><span>最终地址</span><code>${escapeHtml(r.finalUrl || "-")}</code></div>
      <div class="lm-kv"><span>页面标题</span><code>${escapeHtml(r.title || "-")}</code></div>
      <div class="lm-kv"><span>执行方式</span><code>${escapeHtml(engine || "-")}</code></div>
      <div class="lm-kv"><span>会话 cookie</span><code>${cookies.length ? escapeHtml(cookies.join(", ")) : "无"}</code></div>
    </div>
    ${shot}
    <div class="lm-sec-t">页面上的菜单</div>
    <div class="lm-chips">${menuChips || `<span class="lm-empty">没抓到可见菜单</span>`}</div>
    <div class="lm-sec-t">页面里的 iframe</div>
    <div class="lm-chips">${frameChips || `<span class="lm-empty">没有 iframe</span>`}</div>
    ${frameBlock}
    <div class="lm-sec-t">顶层页面正文</div>
    <pre class="lm-page">${escapeHtml(r.pageText || "")}</pre>
    <div class="lm-sec-t">过程</div>
    <div class="lm-steps">${stepRows || `<div class="lm-empty">无步骤</div>`}</div>
    <div class="lm-sec-t">提交字段</div>
    <div class="lm-chips">${fieldRows || `<span class="lm-empty">无</span>`}</div>`;
}

function lmCopyMcp() {
  const text = `${location.origin}/api/liman/mcp`;
  const done = () => toast("MCP 地址已复制");
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => toast(text));
  } else {
    toast(text);
  }
}

function lmOpenDemo() {
  const url = lmVal("lm-url") || `${location.origin}/api/modules/liman/demo/login.html`;
  window.open(url, "_blank");
}
