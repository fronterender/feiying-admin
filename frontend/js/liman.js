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
    localStorage.setItem(LM.storeKey, JSON.stringify({ url: v.url, account: v.account, org: v.org }));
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
        <div class="lm-hint">登录方式固定为 <b>LM 账号</b>（提交 <code>loginMethod=false</code>），域账号不支持。地址填登录页本身即可，提交地址从页面表单里读。</div>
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
  if (box) box.innerHTML = `<div class="lm-empty">正在打开登录页、解析表单并提交…</div>`;

  let res = null;
  try {
    res = await apiPost("/api/modules/liman/run", {
      url,
      account,
      password,
      org_code: org,
      login_method: "lm",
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
  lmRemember({ url, account, org });
  lmRenderResult(LM.last);
  toast(LM.last.ok ? "登录成功，已拿到会话" : (LM.last.message || "登录失败"));
}

function lmRenderResult(r) {
  const box = document.getElementById("lm-result");
  if (!box) return;

  const ok = !!r.ok;
  const steps = Array.isArray(r.steps) ? r.steps : [];
  const submitted = Array.isArray(r.submitted) ? r.submitted : [];
  const cookies = Array.isArray(r.cookies) ? r.cookies : [];

  const stepRows = steps
    .map((s) => {
      const bits = [];
      if (s.url) bits.push(escapeHtml(s.url));
      if (s.submitUrl && s.submitUrl !== s.url) bits.push("→ " + escapeHtml(s.submitUrl));
      if (s.status) bits.push(`HTTP ${s.status}`);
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

  box.innerHTML = `
    <div class="lm-banner ${ok ? "ok" : "bad"}">
      <span class="lm-banner-t">${ok ? "登录成功" : "登录失败"}</span>
      <span class="lm-banner-m">${escapeHtml(r.message || "")}</span>
      <span class="lm-banner-x">${r.elapsedMs !== undefined ? r.elapsedMs + "ms" : ""}</span>
    </div>
    <div class="lm-grid">
      <div class="lm-kv"><span>最终地址</span><code>${escapeHtml(r.finalUrl || "-")}</code></div>
      <div class="lm-kv"><span>会话 cookie</span><code>${cookies.length ? escapeHtml(cookies.join(", ")) : "无"}</code></div>
    </div>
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
