/* =========================================================
   日志检索：所有凭证通过飞书长连接收到的 WebSocket 事件
   - 数据落在程序同级 data/ws-events-YYYY-MM-DD.jsonl
   - 支持按应用 / 时间段 / event_key 过滤
   ========================================================= */

const LOGS = { items: [], total: 0, offset: 0, limit: 50, dir: "", meta: null };

/** 每页条数按列表可视高度算（表头约 32px、每行约 40px），最少 8 条；列表未渲染时返回 0。 */
function logFitLimit(tableId) {
  const el = document.getElementById(tableId);
  if (!el) return 0;
  const box = el.getBoundingClientRect();
  // 可用高度 = 视口剩余空间（减去表头、分页器与页面留白），最少 8 行
  const h = Math.max(el.clientHeight, window.innerHeight - box.top - 96);
  if (h < 80) return 8;
  return Math.max(8, Math.floor((h - 32) / 40));
}

/** 页码式分页器（与文件查看一致）：jumpName 是接收 offset 的查询函数名。 */
function logPagerHtml(offset, limit, total, jumpName) {
  if (!total) return `<span class="log-page-info">0 条</span>`;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(totalPages, Math.max(1, Math.floor(offset / limit) + 1));
  const from = offset + 1;
  const to = Math.min(offset + limit, total);
  const jump = (p) => `${jumpName}(${(p - 1) * limit})`;
  return `<span class="log-page-info">${from}–${to} / 共 ${total} 条 · 第 ${page} / ${totalPages} 页</span>
    <div class="pager">
      <button class="pg" ${page === 1 ? "disabled" : ""} onclick="${jump(page - 1)}">‹</button>
      ${pageWindow(page, totalPages).map((p) => p === "..."
        ? `<span class="pg-dots">…</span>`
        : `<button class="pg ${p === page ? "active" : ""}" onclick="${jump(p)}">${p}</button>`).join("")}
      <button class="pg" ${page === totalPages ? "disabled" : ""} onclick="${jump(Math.min(totalPages, page + 1))}">›</button>
    </div>`;
}

function logPageHead(m) {
  document.getElementById("main-top").innerHTML = `
    <div class="crumb">
      <span class="link" onclick="switchSquare()">工作台</span>
      <span class="sep">›</span>
      <span class="current">${iconGlyph(m.meta.icon)} ${escapeHtml(m.meta.title)}</span>
    </div>
    <div class="top-actions">
      <button class="btn-plain" onclick="showLogsUsage()">📄 使用说明</button>
      <button class="icon-btn" title="刷新" onclick="logMeta();logQuery(0)">⟳</button>
      <button class="icon-btn" title="通知" onclick="toast('暂无新通知')">🔔</button>
    </div>`;
  document.getElementById("title-page").innerText = m.meta.title;
}

function renderLogs(m) {
  view = "module";
  currentModule = "log";
  renderSideNav();
  logPageHead(m);
  const content = document.getElementById("content");
  content.classList.remove("audit-mode");
  content.classList.add("log-mode");
  content.innerHTML = `
    <div class="log-page">
      <div class="log-hero">
        <div class="log-hero-title">🔎 日志检索</div>
        <div class="log-hero-sub">长连接收到的飞书事件、HTTP 内容分发的推送记录，以及所有开放平台接口的报错调用（HTTP 非 200 或 code 非 0，含请求体与响应体）。</div>
      </div>

      <div class="log-tabs">
        <button class="log-tab active" id="log-tab-ws" onclick="logTab('ws')">事件日志</button>
        <button class="log-tab" id="log-tab-err" onclick="logTab('err')">报错日志<span class="log-tab-num" id="log-err-num"></span></button>
        <button class="log-tab" id="log-tab-push" onclick="logTab('push')">推送日志<span class="log-tab-num" id="log-push-num"></span></button>
      </div>

      <div id="log-panel-ws" class="log-panel">
        <div class="log-card log-filter-card">
          <div class="log-filter">
            <label class="log-field">
              <span>应用</span>
              <select id="log-app"><option value="">全部应用</option></select>
            </label>
            <label class="log-field">
              <span>开始时间</span>
              <input id="log-from" type="datetime-local" />
            </label>
            <label class="log-field">
              <span>结束时间</span>
              <input id="log-to" type="datetime-local" />
            </label>
            <label class="log-field log-field-wide">
              <span>event_key</span>
              <input id="log-event" list="log-event-list" placeholder="如 im.message.receive_v1" />
              <datalist id="log-event-list"></datalist>
            </label>
            <div class="log-filter-acts">
              <button class="btn btn-primary" onclick="logQuery(0)">查询</button>
              <button class="btn btn-light" onclick="logReset()">重置</button>
            </div>
          </div>
        </div>

        <div class="log-card log-list-card">
          <div class="log-list-head">
            <span class="log-list-title">事件列表 <span class="log-count" id="log-count"></span></span>
            <span class="log-dir" id="log-dir"></span>
          </div>
          <div class="log-table" id="log-table">
            <div class="log-empty">正在读取事件日志…</div>
          </div>
          <div class="log-pager" id="log-pager"></div>
        </div>
      </div>

      <div id="log-panel-err" class="log-panel" style="display:none">
        <div class="log-card log-filter-card">
          <div class="log-filter">
            <label class="log-field log-field-wide">
              <span>关键词</span>
              <input id="err-q" placeholder="接口路径、错误信息，或请求 / 响应体里的内容"
                onkeydown="if (event.key === 'Enter') logErrQuery(0)" />
            </label>
            <div class="log-filter-acts">
              <button class="btn btn-primary" onclick="logErrQuery(0)">查询</button>
              <button class="btn btn-light" onclick="logErrReset()">重置</button>
            </div>
          </div>
        </div>

        <div class="log-card log-list-card">
          <div class="log-list-head">
            <span class="log-list-title">报错调用 <span class="log-count" id="err-count"></span></span>
            <span class="log-dir" id="err-dir"></span>
          </div>
          <div class="log-table" id="err-table">
            <div class="log-empty">正在读取报错日志…</div>
          </div>
          <div class="log-pager" id="err-pager"></div>
        </div>
      </div>

      <div id="log-panel-push" class="log-panel" style="display:none">
        <div class="log-card log-filter-card">
          <div class="log-filter">
            <label class="log-field log-field-wide">
              <span>关键词</span>
              <input id="push-q" placeholder="事件名、推送地址，或请求 / 响应体里的内容"
                onkeydown="if (event.key === 'Enter') logPushQuery(0)" />
            </label>
            <div class="log-filter-acts">
              <button class="btn btn-primary" onclick="logPushQuery(0)">查询</button>
              <button class="btn btn-light" onclick="logPushReset()">重置</button>
            </div>
          </div>
        </div>

        <div class="log-card log-list-card">
          <div class="log-list-head">
            <span class="log-list-title">分发记录 <span class="log-count" id="push-count"></span></span>
            <span class="log-dir" id="push-dir"></span>
          </div>
          <div class="log-table" id="push-table">
            <div class="log-empty">正在读取推送日志…</div>
          </div>
          <div class="log-pager" id="push-pager"></div>
        </div>
      </div>
    </div>`;
  const tab = new URLSearchParams(location.search).get("tab");
  if (tab === "err" || tab === "push") {
    logMeta();
    logTab(tab);
  } else {
    logMeta();
    logQuery(0);
  }
}

/* ---------------- 报错日志 ---------------- */

const ERR = { items: [], total: 0, offset: 0, limit: 50, tab: "ws" };

function logTab(which) {
  ERR.tab = which;
  const panels = { ws: "log-panel-ws", err: "log-panel-err", push: "log-panel-push" };
  const btns = { ws: "log-tab-ws", err: "log-tab-err", push: "log-tab-push" };
  for (const k of Object.keys(panels)) {
    const el = document.getElementById(panels[k]);
    if (el) el.style.display = which === k ? "" : "none";
    const b = document.getElementById(btns[k]);
    if (b) b.classList.toggle("active", which === k);
  }
  try {
    if (typeof currentModule !== "undefined" && currentModule === "log") {
      const qs = which === "err" ? "?page=logs&tab=err" : which === "push" ? "?page=logs&tab=push" : "?page=logs";
      history.replaceState(null, "", qs);
    }
  } catch (e) { /* 忽略 */ }
  if (which === "err") logErrQuery(0);
  else if (which === "push") logPushQuery(0);
  else if (!LOGS.items.length) logQuery(0);
}

function logErrReset() {
  const q = document.getElementById("err-q");
  if (q) q.value = "";
  logErrQuery(0);
}

async function logErrQuery(offset) {
  offset = offset || 0;
  const fit = logFitLimit("err-table");
  if (fit) ERR.limit = fit;
  if (offset >= ERR.total) offset = 0;
  const box = document.getElementById("err-table");
  if (box) box.innerHTML = `<div class="log-empty">正在读取报错日志…</div>`;
  const q = ((document.getElementById("err-q") || {}).value || "").trim();
  let res;
  try {
    res = await apiGet(`/api/logs/api_errors?q=${encodeURIComponent(q)}&limit=${ERR.limit}&offset=${offset}`);
  } catch (e) {
    if (box) box.innerHTML = `<div class="log-empty">读取失败：${escapeHtml(String(e && e.message || e))}</div>`;
    return;
  }
  const d = (res && res.data) || {};
  ERR.items = d.items || [];
  ERR.total = d.total || 0;
  ERR.offset = d.offset || 0;

  const num = document.getElementById("log-err-num");
  if (num) num.innerText = ERR.total ? ` ${ERR.total}` : "";
  const cnt = document.getElementById("err-count");
  if (cnt) cnt.innerText = ERR.total ? `· 共 ${ERR.total} 条` : "";
  const dirEl = document.getElementById("err-dir");
  if (dirEl) dirEl.innerText = d.dir ? `数据目录 ${d.dir}` : "";

  if (!ERR.items.length) {
    box.innerHTML = `<div class="log-empty">没有报错记录。只有 HTTP 非 200 或 code 非 0 的开放平台调用才会出现在这里。</div>`;
    logErrPager();
    return;
  }

  box.innerHTML = `<div class="log-row log-row-head err">
      <span>时间</span><span>来源</span><span>接口</span><span>状态</span><span>错误信息</span><span></span>
    </div>` + ERR.items.map((v, i) => {
    const st = Number(v.status || 0);
    const code = Number(v.code === null || v.code === undefined ? -1 : v.code);
    const stText = st === 0 ? "无响应" : (code > 0 ? `${st} · ${code}` : `${st}`);
    const cls = st === 0 || st >= 500 ? "bad" : "warn";
    const reqBody = v.reqBody || "（无请求体）";
    const respBody = v.respBody || "（无响应体）";
    return `<div class="log-row err" onclick="logErrToggle(${i})">
        <span class="log-time">${escapeHtml(v.time || "")}</span>
        <span class="log-app">${escapeHtml(v.module || "—")}</span>
        <span class="log-event" title="${escapeHtml(v.path || "")}">${escapeHtml(`${v.method || ""} ${v.path || ""}`)}</span>
        <span class="err-code ${cls}">${escapeHtml(stText)}</span>
        <span class="log-sum" title="${escapeHtml(v.msg || "")}">${escapeHtml(v.msg || "")}</span>
        <span class="log-more">查看 ›</span>
      </div>
      <div class="log-detail" id="log-edetail-${i}" style="display:none">
        <div class="err-block"><div class="err-block-title">请求 URL</div><pre>${escapeHtml(v.url || "")}</pre></div>
        <div class="err-block"><div class="err-block-title">请求体</div><pre>${escapeHtml(reqBody)}</pre></div>
        <div class="err-block"><div class="err-block-title">响应体</div><pre>${escapeHtml(respBody)}</pre></div>
      </div>`;
  }).join("");
  logErrPager();
}

function logErrToggle(i) {
  const el = document.getElementById("log-edetail-" + i);
  if (!el) return;
  el.style.display = el.style.display === "none" ? "block" : "none";
}

function logErrPager() {
  const box = document.getElementById("err-pager");
  if (!box) return;
  box.innerHTML = logPagerHtml(ERR.offset, ERR.limit, ERR.total, "logErrQuery");
}

/* ---------------- 推送日志（内容分发） ---------------- */

const PUSH = { items: [], total: 0, offset: 0, limit: 50 };

function logPushReset() {
  const q = document.getElementById("push-q");
  if (q) q.value = "";
  logPushQuery(0);
}

async function logPushQuery(offset) {
  offset = offset || 0;
  const fit = logFitLimit("push-table");
  if (fit) PUSH.limit = fit;
  if (offset >= PUSH.total) offset = 0;
  const box = document.getElementById("push-table");
  if (box) box.innerHTML = `<div class="log-empty">正在读取推送日志…</div>`;
  const q = ((document.getElementById("push-q") || {}).value || "").trim();
  let res;
  try {
    res = await apiGet(`/api/logs/push?q=${encodeURIComponent(q)}&limit=${PUSH.limit}&offset=${offset}`);
  } catch (e) {
    if (box) box.innerHTML = `<div class="log-empty">读取失败：${escapeHtml(String(e && e.message || e))}</div>`;
    return;
  }
  const d = (res && res.data) || {};
  PUSH.items = d.items || [];
  PUSH.total = d.total || 0;
  PUSH.offset = d.offset || 0;

  const num = document.getElementById("log-push-num");
  if (num) num.innerText = PUSH.total ? ` ${PUSH.total}` : "";
  const cnt = document.getElementById("push-count");
  if (cnt) cnt.innerText = PUSH.total ? `· 共 ${PUSH.total} 条` : "";
  const dirEl = document.getElementById("push-dir");
  if (dirEl) dirEl.innerText = d.dir ? `数据目录 ${d.dir}` : "";

  if (!PUSH.items.length) {
    box.innerHTML = `<div class="log-empty">还没有推送记录。到「凭证管理」给已连接的应用加一条内容分发规则，事件到达后这里会记录每一次 HTTP 推送的结果。</div>`;
    logPushPager();
    return;
  }

  box.innerHTML = `<div class="log-row log-row-head push">
      <span>时间</span><span>事件</span><span>推送地址</span><span>结果</span><span>耗时</span><span></span>
    </div>` + PUSH.items.map((v, i) => {
    const st = Number(v.status || 0);
    const ok = st >= 200 && st < 300;
    const stText = st === 0 ? "未发出" : `HTTP ${st}`;
    const cls = ok ? "ok" : "bad";
    const err = v.err || "";
    return `<div class="log-row push" onclick="logPushToggle(${i})">
        <span class="log-time">${escapeHtml(v.time || "")}</span>
        <span class="log-event" title="${escapeHtml(v.eventKey || "")}">${escapeHtml(v.eventName || v.eventKey || "")}</span>
        <span class="log-app" title="${escapeHtml(v.url || "")}">${escapeHtml(v.url || "")}</span>
        <span class="err-code ${cls}" title="${escapeHtml(err)}">${escapeHtml(stText)}</span>
        <span class="log-muted">${escapeHtml(v.ms != null ? `${v.ms} ms` : "")}</span>
        <span class="log-more">查看 ›</span>
      </div>
      <div class="log-detail" id="log-pdetail-${i}" style="display:none">
        ${err ? `<div class="err-block"><div class="err-block-title">失败原因</div><pre>${escapeHtml(err)}</pre></div>` : ""}
        <div class="err-block"><div class="err-block-title">推送地址</div><pre>${escapeHtml(v.url || "")}</pre></div>
        <div class="err-block"><div class="err-block-title">请求体</div><pre>${escapeHtml(v.req || "（无）")}</pre></div>
        <div class="err-block"><div class="err-block-title">响应体</div><pre>${escapeHtml(v.resp || "（无）")}</pre></div>
      </div>`;
  }).join("");
  logPushPager();
}

function logPushToggle(i) {
  const el = document.getElementById("log-pdetail-" + i);
  if (!el) return;
  el.style.display = el.style.display === "none" ? "block" : "none";
}

function logPushPager() {
  const box = document.getElementById("push-pager");
  if (!box) return;
  box.innerHTML = logPagerHtml(PUSH.offset, PUSH.limit, PUSH.total, "logPushQuery");
}

function showLogsUsage() {
  openModal("日志检索 · 使用说明", `
    <div class="usage-body">
      <p><b>数据来源</b>：凭证管理里建立飞书长连接后，应用收到的事件由后端长连接任务直接追加到程序同级 <code>data/ws-events-YYYY-MM-DD.jsonl</code>，一天一个文件。</p>
      <p><b>筛选</b>：应用按 AppID（或应用名）过滤；时间段精确到分钟；event_key 支持模糊匹配，例如只填 <code>im.message</code> 可以看所有消息事件。</p>
      <p><b>前提</b>：事件能收到，取决于该应用在飞书开放平台订阅了哪些事件、以及是否配置了长连接接收方式。</p>
    </div>`);
}

async function logMeta() {
  let res;
  try { res = await apiGet("/api/logs/ws/meta"); } catch (e) { return; }
  const d = (res && res.data) || {};
  LOGS.meta = d;
  const appSel = document.getElementById("log-app");
  if (appSel) {
    const cur = appSel.value;
    const apps = d.apps || [];
    appSel.innerHTML = `<option value="">全部应用</option>` + apps
      .map((a) => `<option value="${escapeHtml(a.appId)}">${escapeHtml(a.appName || a.appId)}（${a.count}）</option>`)
      .join("");
    appSel.value = cur;
  }
  const evList = document.getElementById("log-event-list");
  if (evList) {
    evList.innerHTML = (d.events || [])
      .map((e) => `<option value="${escapeHtml(e.event)}">${escapeHtml(e.event)}（${e.count}）</option>`)
      .join("");
  }
  const dirEl = document.getElementById("log-dir");
  if (dirEl) dirEl.innerText = d.dir ? `数据目录 ${d.dir}` : "";
}

function logQueryString(offset) {
  const parts = [];
  const app = (document.getElementById("log-app") || {}).value || "";
  const ev = (document.getElementById("log-event") || {}).value || "";
  const from = (document.getElementById("log-from") || {}).value || "";
  const to = (document.getElementById("log-to") || {}).value || "";
  if (app) parts.push("app_id=" + encodeURIComponent(app));
  if (ev.trim()) parts.push("event=" + encodeURIComponent(ev.trim()));
  if (from) parts.push("from=" + new Date(from).getTime());
  if (to) parts.push("to=" + new Date(to).getTime());
  parts.push("limit=" + LOGS.limit, "offset=" + offset);
  return "?" + parts.join("&");
}

function logReset() {
  const app = document.getElementById("log-app");
  const ev = document.getElementById("log-event");
  const from = document.getElementById("log-from");
  const to = document.getElementById("log-to");
  if (app) app.value = "";
  if (ev) ev.value = "";
  if (from) from.value = "";
  if (to) to.value = "";
  logQuery(0);
}

async function logQuery(offset) {
  const fit = logFitLimit("log-table");
  if (fit) LOGS.limit = fit;
  const box = document.getElementById("log-table");
  if (box) box.innerHTML = `<div class="log-empty">正在读取事件日志…</div>`;
  let res;
  try {
    res = await apiGet("/api/logs/ws" + logQueryString(offset));
  } catch (e) {
    if (box) box.innerHTML = `<div class="log-empty">读取失败：${escapeHtml(String(e && e.message || e))}</div>`;
    return;
  }
  const d = (res && res.data) || {};
  LOGS.items = d.items || [];
  LOGS.total = d.total || 0;
  LOGS.offset = d.offset || 0;
  LOGS.dir = d.dir || "";

  const cnt = document.getElementById("log-count");
  if (cnt) cnt.innerText = LOGS.total ? `· 共 ${LOGS.total} 条` : "";
  const dirEl = document.getElementById("log-dir");
  if (dirEl && d.dir) dirEl.innerText = `数据目录 ${d.dir}`;

  if (!LOGS.items.length) {
    box.innerHTML = `<div class="log-empty">没有匹配的事件。确认凭证已建立长连接，并且该应用在飞书后台订阅了事件。</div>`;
    logPager();
    return;
  }

  box.innerHTML = `<div class="log-row log-row-head">
      <span>时间</span><span>应用</span><span>event_key</span><span>摘要</span><span></span>
    </div>` + LOGS.items.map((v, i) => {
    const app = v.appName ? `${v.appName}` : (v.appId || "—");
    const sum = logSummary(v);
    return `<div class="log-row" onclick="logToggle(${i})">
        <span class="log-time">${escapeHtml(v.time || "")}</span>
        <span class="log-app" title="${escapeHtml(v.appId || "")}">${escapeHtml(app)}</span>
        <span class="log-event">${escapeHtml(v.event || "")}</span>
        <span class="log-sum">${escapeHtml(sum)}</span>
        <span class="log-more">查看 ›</span>
      </div>
      <div class="log-detail" id="log-detail-${i}" style="display:none"><pre>${escapeHtml(JSON.stringify(v.payload, null, 2))}</pre></div>`;
  }).join("");
  logPager();
}

function logSummary(v) {
  const p = (v && v.payload) || {};
  const ev = p.event || {};
  const k = (v && v.event) || "";
  const parts = [];

  const msg = ev.message && ev.message.content;
  if (msg) {
    try {
      const j = JSON.parse(msg);
      if (j.text) parts.push(j.text);
      else if (j.content) parts.push(String(j.content));
    } catch (e) { parts.push(String(msg)); }
  }
  if (ev.message && ev.message.message_id) parts.push(`message_id ${ev.message.message_id}`);
  if (ev.message && ev.message.image_key) parts.push(`图片 ${ev.message.image_key}`);

  if (ev.chat_id) parts.push(`群 ${ev.chat_id}`);
  if (ev.users && ev.users.length) parts.push(`新增成员 ${ev.users.length} 位`);
  if (ev.reaction && ev.reaction.emoji_type) parts.push(`表情 ${ev.reaction.emoji_type}`);
  if (ev.instance_code) parts.push(`审批 ${ev.instance_code}`);
  if (ev.status) parts.push(`状态 ${ev.status}`);
  if (ev.summary) parts.push(ev.summary);
  if (ev.file_token) parts.push(`${ev.file_type || "文件"} ${ev.file_token}`);
  if (ev.object && ev.object.employee_no) parts.push(`员工 ${ev.object.employee_no}`);
  if (ev.changes && ev.changes.length) parts.push(ev.changes.map((c) => `${c.field}: ${c.old} → ${c.new}`).join("，"));
  if (ev.calendar_id) parts.push(`日历 ${ev.calendar_id}`);

  if (parts.length) return parts.join(" · ").slice(0, 120);

  const sender = ev.sender && ev.sender.sender_id && ev.sender.sender_id.open_id;
  if (sender) return `来自 ${sender}`;
  const id = p.header && p.header.event_id;
  return id ? `event_id ${id}` : `${k || "事件"}（无摘要）`;
}

function logToggle(i) {
  const el = document.getElementById("log-detail-" + i);
  if (!el) return;
  el.style.display = el.style.display === "none" ? "block" : "none";
}

function logPager() {
  const box = document.getElementById("log-pager");
  if (!box) return;
  box.innerHTML = logPagerHtml(LOGS.offset, LOGS.limit, LOGS.total, "logQuery");
}
