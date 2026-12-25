/* =========================================================
   理文提单：LM 账号自动登录理文行政办公系统 + 模块自带 MCP 服务
   ========================================================= */

const LM = { running: false, lastRun: null, profileReady: false, hasPassword: false, storeKey: "liman.form" };

function lmStore() {
  try {
    return JSON.parse(localStorage.getItem(LM.storeKey) || "{}") || {};
  } catch (e) {
    return {};
  }
}

function lmRemember(v) {
  try {
    // 只记非敏感的表单偏好。
    const prev = lmStore();
    localStorage.setItem(LM.storeKey, JSON.stringify({
      org: v.org,
      ticket: v.ticket !== undefined ? v.ticket : (prev.ticket || ""),
      order: v.order !== undefined ? v.order : (prev.order || ""),
    }));
  } catch (e) { /* 隐私模式忽略 */ }
}

function renderLiman(m) {
  const area = document.getElementById("content");
  area.classList.remove("audit-mode");
  area.classList.remove("log-mode");

  const mcp = `${location.origin}/api/liman/mcp`;
  const saved = lmStore();
  LM.profileReady = false;
  LM.hasPassword = false;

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
          <span class="lm-hero-tag">任务列表工单查询</span>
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
            <input id="lm-url" readonly placeholder="正在读取本机配置…"></label>
          <label class="lm-f"><span>LM 账号</span>
            <input id="lm-account" readonly></label>
          <label class="lm-f"><span>密码</span>
            <input id="lm-password" type="password" autocomplete="off" placeholder="正在读取本机配置…"></label>
          <label class="lm-f"><span>组织（自动带出）</span>
            <input id="lm-org" placeholder="留空即可，填账号后自动带出"
                   value="${escapeHtml(saved.org || "")}"></label>
        </div>
        <div class="lm-switch">
          <label class="lm-chk"><input type="checkbox" id="lm-headed"
            ${saved.headed === false ? "" : "checked"}> <span>显示浏览器窗口（仅「开始登录」）</span></label>
          <div class="lm-chk-s">勾上就走有界面 Chrome，能看着它一路点；关掉就后台无头执行。查询服务单一律无头。</div>
        </div>
        <div class="lm-hint">组织留空即可：填完账号后系统会自动带出单位，程序会等它带出来再提交（最多 3.5 秒）。只有自动带出不对时才需要手动填一项来覆盖。登录方式固定为 <b>LM 账号</b>。</div>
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
          查询固定走<b>后台无头浏览器</b>（不弹窗口）。执行结束后，可在下方查看「执行结果」和「步骤截图」。</div>
      </div>

      <div class="lm-card">
        <div class="lm-head">
          <div class="lm-title">工单查询<span class="lm-tag">任务列表 · 待我审核</span></div>
          <div class="lm-ops">
            <button class="lm-btn" id="lm-wo-go" onclick="lmWorkOrder()">工单查询</button>
          </div>
        </div>
        <div class="lm-form">
          <label class="lm-f wide"><span>订单号（业务单号）</span>
            <input id="lm-order-no" placeholder="例如 MPGD20260500006"
                   value="${escapeHtml(saved.order || "MPGD20260500006")}"></label>
        </div>
        <div class="lm-hint">用上面填的地址 / 账号 / 密码登录，登录后<b>就在当前任务列表页</b>把订单号填进「业务单号」，点旁边的「查询」，<b>返回查询到的第一条工单</b>的全部字段（功能、业务单号、流程名称、组织、事项备注等）。不操作其他页面。<br>
          查询固定走<b>后台无头浏览器</b>（不弹窗口），结果、执行记录和步骤截图就直接显示在本卡片下方。</div>
        <div id="lm-wo-result"></div>
      </div>

      <div class="lm-card">
        <div class="lm-head">
          <div class="lm-title">工单查询接口<span class="lm-tag ok">可直接调用</span></div>
          <div class="lm-ops"><button class="lm-btn ghost" onclick="lmCopyWorkOrderApi()">复制地址</button></div>
        </div>
        <div class="lm-mcp">
          <div class="lm-row"><span>接口地址</span><code>${escapeHtml(location.origin + "/api/modules/liman/workorder")}</code></div>
          <div class="lm-row"><span>请求方式</span><code>POST · JSON</code></div>
          <div class="lm-row"><span>必传参数</span><code>order_no（订单号 / 业务单号）</code></div>
          <div class="lm-row"><span>登录方式</span><code>use_saved=true 用本机保存的账号密码（本机与外部机器均可）；或显式传 url / account / password（可选 org_code）</code></div>
          <div class="lm-row"><span>返回内容</span><code>found 是否查到 · ticket 第一条工单全部字段 · count 条数 · message（查不到返回「工单不存在」）；传 full=true 可附执行过程与截图</code></div>
        </div>
        <div class="lm-hint">登录后在当前任务列表页按「业务单号」查询，<b>只取第一条结果</b>，不操作其他页面；查询走后台无头浏览器，单次约需数十秒。请求示例：<code>{"order_no":"MPGD20260500006","use_saved":true}</code></div>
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
          <div class="lm-row"><span>工具</span><code>liman_work_order(order_no, url, account, password, org_code?, login_method?)</code></div>
        </div>
      </div>

      <div class="lm-card">
        <div class="lm-head"><div class="lm-title">执行结果</div></div>
        <div class="lm-result" id="lm-result">
          <div class="lm-empty">还没有执行。点击「开始登录」，或输入服务单号后点击「查询」。</div>
        </div>
      </div>

      <section class="lm-card" aria-labelledby="lm-shots-title">
        <div class="lm-head"><div class="lm-title" id="lm-shots-title">步骤截图</div></div>
        <div id="lm-shots" aria-live="polite"></div>
      </section>
    </div>`;

  lmRenderRun();
  lmLoadProfile(document.getElementById("lm-url"));
}

async function lmLoadProfile(urlField) {
  const passwordField = document.getElementById("lm-password");
  try {
    const r = await apiGet("/api/modules/liman/profile");
    if (!r?.success || !r.data?.url || !r.data?.account) throw new Error("配置不可用");
    if (!urlField?.isConnected) return;
    urlField.value = r.data.url;
    document.getElementById("lm-account").value = r.data.account;
    LM.hasPassword = r.data.has_password === true;
    LM.profileReady = true;
    passwordField.readOnly = LM.hasPassword;
    passwordField.value = "";
    passwordField.placeholder = LM.hasPassword ? "已在本机保存，无需填写" : "请输入密码";
  } catch (e) {
    if (urlField?.isConnected) urlField.placeholder = "读取本机配置失败，请刷新页面";
  }
}

function lmCredentials() {
  if (!LM.profileReady) { toast("本机配置尚未就绪，请稍后重试或刷新页面"); return null; }
  if (LM.hasPassword) return { use_saved: true };
  const password = document.getElementById("lm-password")?.value || "";
  if (!password) { toast("请输入密码；已保存的密码仅可在本机页面使用"); return null; }
  return { url: lmVal("lm-url"), account: lmVal("lm-account"), password };
}

function lmRenderRun() {
  const run = LM.lastRun;
  const box = document.getElementById("lm-result");
  if (run && box) {
    if (run.pending) box.innerHTML = `<div class="lm-empty">${escapeHtml(run.label)}执行中…</div>`;
    else if (run.error) box.innerHTML = `<div class="lm-empty bad">${escapeHtml(run.error)}</div>`;
    else if (run.kind === "ticket") lmRenderTicket(run.data);
    else lmRenderResult(run.data);
  }
  lmRenderShots();
}

function lmRenderShots() {
  const box = document.getElementById("lm-shots");
  if (!box) return;
  const run = LM.lastRun;
  if (!run) {
    box.innerHTML = '<div class="lm-empty">执行无头登录或查询后，这里会按顺序展示页面截图。</div>';
    return;
  }
  const shots = Array.isArray(run.data?.screenshots) ? run.data.screenshots : [];
  if (!shots.length) {
    const message = run.pending ? "正在执行，截图将在本次执行结束后展示。"
      : run.error ? "本次执行未能取得截图。"
      : run.data?.engine === "http" ? "本次使用 HTTP 探测，没有浏览器截图。"
      : !run.headless ? "本次使用有界面浏览器，未记录步骤截图。"
      : "本次未取得页面截图，请查看执行结果。";
    box.innerHTML = `<div class="lm-empty">${escapeHtml(message)}</div>`;
    return;
  }
  box.innerHTML = `<div class="lm-shot-summary">${escapeHtml(run.label)} · 本次执行 · 点击步骤可展开大图</div>
    <div class="lm-shot-steps">${shots.map((s, i) => {
      const title = escapeHtml(s.step || "页面截图");
      const image = typeof s.image === "string" && /^data:image\/(?:jpeg|png);base64,[a-z0-9+/=]+$/i.test(s.image) ? s.image : "";
      const caption = `<span>${i + 1}. ${title}</span><span>${escapeHtml(lmFmtMs(s.ms))}</span>`;
      return image
        ? `<button type="button" class="lm-shot-step" aria-expanded="false" onclick="this.setAttribute('aria-expanded', String(this.classList.toggle('expanded')))">
            <img loading="lazy" decoding="async" src="${image}" alt=""><span class="lm-shot-caption">${caption}</span></button>`
        : `<div class="lm-shot-step"><div class="lm-shot-caption">${caption}</div><div class="lm-empty">未能取得此步骤的截图。</div></div>`;
    }).join("")}</div>`;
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
  const credentials = lmCredentials();
  if (!credentials) return;
  const org = lmVal("lm-org");

  const headless = !lmHeaded();
  LM.running = true;
  LM.lastRun = { label: "自动登录", headless, pending: true };
  lmRenderRun();
  const btn = document.getElementById("lm-go");
  if (btn) { btn.classList.add("disabled"); btn.innerText = "登录中…"; }
  let res = null;
  try {
    res = await apiPost("/api/modules/liman/run", {
      ...credentials,
      org_code: org,
      login_method: "lm",
      headless,
    });
  } catch (e) {
    res = null;
  }

  LM.running = false;
  const data = res?.data || {};
  const error = res?.success ? "" : (res?.message || "本地服务没响应");
  LM.lastRun = { label: "自动登录", headless, data, error };
  lmRenderRun();
  if (btn) { btn.classList.remove("disabled"); btn.innerText = "开始登录"; }

  if (error) { toast(error); return; }
  lmRemember({ org });
  toast(data.ok ? "登录成功，已拿到会话" : (data.message || "登录失败"));
}

async function lmTicket() {
  if (LM.running) return;
  const no = lmVal("lm-ticket-no");
  if (!no) { toast("先填服务单号"); return; }
  const credentials = lmCredentials();
  if (!credentials) return;
  const org = lmVal("lm-org");

  LM.running = true;
  LM.lastRun = { label: "服务单查询", kind: "ticket", headless: true, pending: true };
  lmRenderRun();
  const btn = document.getElementById("lm-tk-go");
  if (btn) { btn.classList.add("disabled"); btn.innerText = "查询中…"; }
  const box = document.getElementById("lm-result");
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
      ...credentials,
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
  const d = res?.data || {};
  const error = res?.success ? "" : (res?.message || "本地服务没响应");
  LM.lastRun = { label: "服务单查询", kind: "ticket", headless: true, data: d, error };
  lmRenderRun();
  if (LM.timer) { clearInterval(LM.timer); LM.timer = null; }
  if (btn) { btn.classList.remove("disabled"); btn.innerText = "查询"; }
  if (error) { toast(error); return; }
  lmRemember({ org, ticket: no });
  toast(d.found ? "已返回第一条服务单" : (d.message || "没查到"));
}

async function lmWorkOrder() {
  if (LM.running) return;
  const no = lmVal("lm-order-no");
  if (!no) { toast("先填订单号（业务单号）"); return; }
  const credentials = lmCredentials();
  if (!credentials) return;
  const org = lmVal("lm-org");

  LM.running = true;
  const btn = document.getElementById("lm-wo-go");
  if (btn) { btn.classList.add("disabled"); btn.innerText = "查询中…"; }
  // 进度与结果都直接显示在「工单查询」卡片里
  const box = document.getElementById("lm-wo-result");
  const t0 = Date.now();
  const tick = () => {
    const el = document.getElementById("lm-wo-log");
    if (el) el.innerText = `无头浏览器执行中… 已用 ${((Date.now() - t0) / 1000).toFixed(1)}s`;
  };
  if (box) {
    box.innerHTML = `<div class="lm-log"><div class="lm-log-hd"><b>执行记录</b><span>无头浏览器</span></div>
      <div class="lm-log-live" id="lm-wo-log">无头浏览器执行中… 已用 0.0s</div></div>`;
  }
  if (LM.timer) clearInterval(LM.timer);
  LM.timer = setInterval(tick, 200);

  let res = null;
  try {
    res = await apiPost("/api/modules/liman/workorder", {
      ...credentials,
      org_code: org,
      login_method: "lm",
      order_no: no,
      // 页面要展示执行记录与步骤截图，取完整诊断；外部接口调用默认只回工单信息
      full: true,
      // 工单查询固定无头：不弹窗口，过程全部写进卡片内的记录
      headless: true,
    });
  } catch (e) {
    res = null;
  }

  LM.running = false;
  if (LM.timer) { clearInterval(LM.timer); LM.timer = null; }
  if (btn) { btn.classList.remove("disabled"); btn.innerText = "工单查询"; }
  if (!res?.success) {
    const error = res?.message || "本地服务没响应";
    if (box) box.innerHTML = `<div class="lm-empty bad">${escapeHtml(error)}</div>`;
    toast(error);
    return;
  }
  lmRemember({ org, order: no });
  const d = res.data || {};
  lmRenderWorkOrder(d);
  toast(d.found ? `查到 ${d.count ?? 0} 条工单` : (d.message || "没查到"));
}

function lmFmtMs(ms) {
  const n = Number(ms);
  if (!isFinite(n) || n <= 0) return "";
  return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
}

// 把登录页 HTML 压成「元素清单」，一屏能看完，方便直接定位选择器
function lmFormOutline(html) {
  if (!html) return "";
  try {
    const doc = new DOMParser().parseFromString(String(html), "text/html");
    const out = [];
    const attrs = (el) => {
      const a = [];
      ["id", "name", "type", "placeholder", "value", "readonly", "class"].forEach((k) => {
        const v = el.getAttribute(k);
        if (v !== null && String(v).trim() !== "") a.push(`${k}=${String(v).slice(0, 70)}`);
      });
      const tx = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40);
      if (tx && ["DIV", "SPAN", "LABEL", "BUTTON", "LI", "OPTION", "A"].includes(el.tagName)) a.push(`text=${tx}`);
      return a.join(" ");
    };
    doc
      .querySelectorAll("input,select,option,button,label,li,a,[class*=select],[class*=radio],[class*=check],[role=option]")
      .forEach((el) => {
        if (out.length >= 80) return;
        const line = `[${el.tagName.toLowerCase()}] ${attrs(el)}`.trim();
        if (line.length > 6) out.push(line);
      });
    return out.join("\n") || "(未解析到表单元素)";
  } catch (e) {
    return "(解析失败) " + String(html).slice(0, 600);
  }
}

// 一份可以直接复制粘贴的诊断文本：字段实测值 + 每步结果 + 页面元素清单
function lmDiagText(d, kind) {
  d = d || {};
  const L = [];
  const t = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  L.push(`=== 理文${kind || ""}诊断 v4.58 ===`);
  L.push(
    `时间: ${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())} ` +
      `${p2(t.getHours())}:${p2(t.getMinutes())}:${p2(t.getSeconds())}`
  );
  L.push(`方式: ${d.engine === "http" ? "HTTP 探测" : "无头浏览器"} | 用时: ${d.elapsedMs || 0}ms`);
  L.push(`结果: ${d.ok ? "成功" : "失败"} stage=${d.stage || "-"}`);
  if (d.message) L.push(`说明: ${d.message}`);
  if (d.finalUrl) L.push(`最终地址: ${d.finalUrl}`);
  if (d.title) L.push(`页面标题: ${d.title}`);
  const dr = d.draft || {};
  if (dr && (dr.account || dr.org || dr.orgPicked !== undefined || dr.method)) {
    L.push(
      `表单: account=${dr.account || ""} pwdLen=${dr.pwdLen === undefined ? "" : dr.pwdLen}` +
        ` pwdVia=${dr.pwdVia || ""} org=${dr.org || ""} orgPicked=${dr.orgPicked} method=${dr.method || ""}`
    );
  }
  const st = Array.isArray(d.steps) ? d.steps : [];
  const pwStep = st.find((x) => x && (x.pwCount !== undefined || x.pw));
  if (pwStep) {
    const pc = pwStep.pwCount !== undefined ? pwStep.pwCount : (pwStep.pw && pwStep.pw.count);
    const pv = pwStep.pwVisible !== undefined ? pwStep.pwVisible : (pwStep.pw && pwStep.pw.visible);
    if (pc !== undefined) L.push(`密码框: 共 ${pc} 个，可见 ${pv === undefined ? "?" : pv} 个`);
  }
  if (Array.isArray(d.pageHint) && d.pageHint.length) L.push(`页面提示: ${d.pageHint.join(" / ")}`);
  if (Array.isArray(d.pageErrors) && d.pageErrors.length) L.push(`页面报错: ${d.pageErrors.join(" / ")}`);
  if (d.btn && d.btn.text) {
    L.push(`登录按钮: <${String(d.btn.tag || "").toLowerCase()}> "${d.btn.text}"` +
      ` ${d.btn.inForm ? "在表单内" : "不在表单内"} 位置=${d.btn.x},${d.btn.y}`);
  }
  if (Array.isArray(d.netLog) && d.netLog.length) {
    L.push("--- 登录接口 ---");
    d.netLog.forEach((n) => {
      const head = `${n.m || ""} ${n.url || ""}`.trim() + (n.status === undefined ? "" : ` HTTP ${n.status}`);
      const extra = [];
      if (n.pwd) extra.push("带密码字段");
      if (n.bodyLen) extra.push(`body ${n.bodyLen}B`);
      L.push(extra.length ? `${head} | ${extra.join(" ")}` : head);
      if (n.body) L.push("  请求: " + String(n.body).slice(0, 400));
      if (n.resp) L.push("  返回: " + String(n.resp).slice(0, 400));
      if (n.err) L.push("  异常: " + n.err);
    });
  }

  const steps = Array.isArray(d.steps) ? d.steps : [];
  const notes = [];
  const opts = [];
  steps.forEach((s) => {
    if (Array.isArray(s.notes)) notes.push(...s.notes);
    if (Array.isArray(s.orgOptions)) opts.push(...s.orgOptions);
  });
  if (notes.length) L.push(`提示: ${notes.filter(Boolean).join("；")}`);
  if (opts.length) L.push(`下拉可选项: ${opts.slice(0, 20).join(" / ")}`);

  if (steps.length) {
    L.push("--- 步骤 ---");
    steps.forEach((s, i) => {
      const kv = [];
      ["url", "title", "submitUrl", "status", "via", "reason", "account", "pwdLen", "pwdVia", "pwCount",
       "pwVisible", "ready", "state", "hint", "pw", "org", "orgPicked",
       "method", "menuState", "frameUrl", "rows", "kind", "message", "browser", "clicked"].forEach((k) => {
        const v = s[k];
        if (v === undefined || v === null || v === "") return;
        const txt = typeof v === "object" ? JSON.stringify(v) : v;
        kv.push(`${k}=${txt}`);
      });
      L.push(`${i + 1}. ${s.step || ""} ok=${s.ok === undefined ? "-" : s.ok} ms=${s.ms === undefined ? "" : s.ms} ${kv.join(" ")}`.trim());
    });
  }
  if (d.formHtml) {
    L.push("--- 登录页元素 ---");
    L.push(lmFormOutline(d.formHtml));
  }
  if (d.pageText) {
    L.push("--- 页面正文(截断) ---");
    L.push(String(d.pageText).slice(0, 1200));
  }
  return L.join("\n");
}

function lmSelectNode(node) {
  try {
    const r = document.createRange();
    r.selectNodeContents(node);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  } catch (e) { /* 忽略 */ }
}

function lmCopyDiag(btn) {
  const box = btn.closest(".lm-diag");
  const pre = box && box.querySelector("pre");
  if (!pre) return;
  const txt = pre.innerText || pre.textContent || "";
  const done = () => {
    btn.innerText = "已复制";
    setTimeout(() => { btn.innerText = "复制诊断信息"; }, 1600);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(txt).then(done).catch(() => { lmSelectNode(pre); done(); });
  } else {
    lmSelectNode(pre);
    done();
  }
}

function lmNetText(list) {
  return (Array.isArray(list) ? list : [])
    .map((n) => {
      const head = `${n.m || ""} ${n.url || ""}`.trim() + (n.status === undefined ? "" : `  HTTP ${n.status}`);
      const L = [head];
      if (n.pwd) L.push("  含密码字段: 是");
      if (n.body) L.push("  请求: " + String(n.body).slice(0, 400));
      if (n.resp) L.push("  返回: " + String(n.resp).slice(0, 400));
      if (n.err) L.push("  异常: " + n.err);
      return L.join("\n");
    })
    .join("\n\n");
}

function lmDiagBlock(d, kind) {
  const txt = lmDiagText(d, kind);
  return `<div class="lm-diag">
    <div class="lm-diag-hd"><b>诊断信息</b>
      <span>复制这段发我，就能定位问题</span>
      <button class="lm-btn ghost" onclick="lmCopyDiag(this)">复制诊断信息</button></div>
    <pre class="lm-page diag">${escapeHtml(txt)}</pre></div>`;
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
  if (s.account) bits.push("账号框 " + s.account);
  if (s.pwdLen !== undefined && s.pwdLen !== null) bits.push("密码长度 " + s.pwdLen);
  if (s.org !== undefined && s.org !== null && s.org !== "") bits.push("组织框 " + s.org);
  if (s.orgPicked === true) bits.push("组织已选中");
  if (s.orgPicked === false) bits.push("组织没选中");
  if (s.method) bits.push("登录方式 " + s.method);
  if (s.pwdVia) bits.push("密码输入 " + s.pwdVia);
  if (s.ready !== undefined) bits.push(s.ready ? "页面已就绪" : "页面没就绪");
  if (s.state) bits.push("状态 " + s.state);
  if (s.btn && s.btn.text) bits.push("按钮 " + s.btn.text + (s.btn.inForm ? "(表单内)" : "(表单外)"));
  if (s.captcha) bits.push("有验证码");
  if (Array.isArray(s.notes) && s.notes.length) bits.push("提示 " + s.notes.join("；"));
  if (Array.isArray(s.orgOptions) && s.orgOptions.length) bits.push("下拉可选项 " + s.orgOptions.slice(0, 5).join(" / "));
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

function lmRenderWorkOrder(d) {
  // 结果渲染在「工单查询」卡片内的结果区
  const box = document.getElementById("lm-wo-result");
  if (!box) return;
  d = d || {};
  const log = lmStepsLog(d.steps, d);

  if (!d.ok) {
    const pe = Array.isArray(d.pageErrors) && d.pageErrors.length
      ? `<div class="lm-log-d" style="padding:0 14px 8px">页面提示：${escapeHtml(d.pageErrors.join(" / "))}</div>`
      : "";
    box.innerHTML = `<div class="lm-banner bad">
        <span class="lm-banner-t">工单查询失败</span>
        <span class="lm-banner-m">${escapeHtml(d.message || "工单查询失败")}</span>
        <span class="lm-banner-x">${escapeHtml(lmFmtMs(d.elapsedMs))}</span></div>
      ${pe}${log}${lmDiagBlock(d, "工单")}`;
    return;
  }

  const rows = Array.isArray(d.rows) ? d.rows.filter(r => r && typeof r === "object") : [];
  const keys = [];
  rows.forEach(r => Object.keys(r).forEach(k => { if (!keys.includes(k)) keys.push(k); }));
  const engine = d.engine === "browser" ? "无头浏览器执行" : "HTTP 探测";
  const table = rows.length
    ? `<table class="lm-tk"><thead><tr>${keys.map(k => `<th>${escapeHtml(k)}</th>`).join("")}</tr></thead>
        <tbody>${rows.map(r => `<tr>${keys.map(k =>
          `<td>${escapeHtml(String(r[k] === null || r[k] === undefined ? "" : r[k]))}</td>`).join("")}</tr>`).join("")}</tbody></table>`
    : `<div class="lm-empty">${escapeHtml(d.message || "没有查到记录")}</div>`;
  box.innerHTML = `<div class="lm-banner ${d.found ? "ok" : "bad"}">
      <span class="lm-banner-t">${d.found ? "查到工单" : "没查到"}</span>
      <span class="lm-banner-m">${escapeHtml(d.message || "")}</span>
      <span class="lm-banner-x">${escapeHtml(lmFmtMs(d.elapsedMs))}</span></div>
    <div class="lm-tk-head">共 <b>${escapeHtml(String(d.count ?? rows.length))}</b> 条工单 · ${engine} · 页面 <code>${escapeHtml(d.frameUrl || d.queryUrl || "")}</code></div>
    ${table}
    ${log}${lmDiagBlock(d, "工单")}`;
}

function lmRenderTicket(d) {
  const box = document.getElementById("lm-result");
  if (!box) return;
  d = d || {};
  const log = lmStepsLog(d.steps, d);

  if (!d.ok) {
    const pe = Array.isArray(d.pageErrors) && d.pageErrors.length
      ? `<div class="lm-log-d" style="padding:0 14px 8px">页面提示：${escapeHtml(d.pageErrors.join(" / "))}</div>`
      : "";
    box.innerHTML = `<div class="lm-banner bad">
        <span class="lm-banner-t">查询失败</span>
        <span class="lm-banner-m">${escapeHtml(d.message || "查询失败")}</span>
        <span class="lm-banner-x">${escapeHtml(lmFmtMs(d.elapsedMs))}</span></div>
      ${pe}${log}${lmDiagBlock(d, "提单")}`;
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
  box.innerHTML = `<div class="lm-banner ${d.total ? "ok" : "bad"}">
      <span class="lm-banner-t">${t ? "查到记录" : "没查到"}</span>
      <span class="lm-banner-m">${escapeHtml(d.message || "")}</span>
      <span class="lm-banner-x">${escapeHtml(lmFmtMs(d.elapsedMs))}</span></div>
    <div class="lm-tk-head">共 <b>${escapeHtml(String(total === null || total === undefined ? 0 : total))}</b> 条${t ? "，已返回第一条" : ""} · ${engine} · 页面 <code>${escapeHtml(d.frameUrl || d.queryUrl || "")}</code></div>
    ${table}
    ${log}${lmDiagBlock(d, "提单")}`;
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
      const bits = lmStepBits(s).map(escapeHtml);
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

  const pe = Array.isArray(r.pageErrors) && r.pageErrors.length
    ? `<div class="lm-sec-t">页面上的报错提示</div>
       <div class="lm-chips">${r.pageErrors.map((t) => `<span class="lm-chip bad">${escapeHtml(t)}</span>`).join("")}</div>`
    : "";

  const netBlock = Array.isArray(r.netLog) && r.netLog.length
    ? `<details class="lm-dom" open><summary>登录接口请求（判断是凭证错，还是根本没提交）</summary>
         <pre class="lm-page">${escapeHtml(lmNetText(r.netLog))}</pre></details>`
    : "";

  const fh = r.formHtml
    ? `<details class="lm-dom"><summary>登录页结构（内网排查用，点开可全选复制）</summary>
         <pre class="lm-page">${escapeHtml(r.formHtml)}</pre></details>`
    : "";

  box.innerHTML = `
    <div class="lm-banner ${ok ? "ok" : "bad"}">
      <span class="lm-banner-t">${ok ? "登录成功" : "登录失败"}</span>
      <span class="lm-banner-m">${escapeHtml(r.message || "")}</span>
      <span class="lm-banner-x">${r.elapsedMs !== undefined ? r.elapsedMs + "ms" : ""}</span>
    </div>
    ${pe}${netBlock}${fh}
    <div class="lm-grid">
      <div class="lm-kv"><span>最终地址</span><code>${escapeHtml(r.finalUrl || "-")}</code></div>
      <div class="lm-kv"><span>页面标题</span><code>${escapeHtml(r.title || "-")}</code></div>
      <div class="lm-kv"><span>执行方式</span><code>${escapeHtml(engine || "-")}</code></div>
      <div class="lm-kv"><span>会话 cookie</span><code>${cookies.length ? escapeHtml(cookies.join(", ")) : "无"}</code></div>
    </div>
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
    <div class="lm-chips">${fieldRows || `<span class="lm-empty">无</span>`}</div>
    ${lmDiagBlock(r, "登录")}`;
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

function lmCopyWorkOrderApi() {
  const text = `${location.origin}/api/modules/liman/workorder`;
  const done = () => toast("工单查询接口地址已复制");
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => toast(text));
  } else {
    toast(text);
  }
}

function lmOpenDemo() {
  window.open(`${location.origin}/api/modules/liman/demo/login.html`, "_blank", "noopener");
}
