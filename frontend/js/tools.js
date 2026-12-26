/* =========================================================
   工具：MCP 连接测试 + 妙搭数据库 + SAP HANA + MCP 转发
   - 侧栏「工具」入口，页面内多个子页
   - MCP 测试：发一次 initialize，读服务名 / 版本 / 协议
   - 妙搭：连接配置 + 真实测试连接
   - SAP HANA：租户库连接 + 浏览模式/表 + 只读 SQL 查询
   - MCP 转发：平台暴露 /api/mcp，把 JSON-RPC 转给上游
   ========================================================= */

const TOOLS_TAB = "mcp";
let TOOL_CONNS = [];
let TOOL_EDIT_ID = "";

function toolsTop(tab) {
  document.getElementById("main-top").innerHTML = `
    <div class="crumb">
      <span class="link" onclick="switchSquare()">工作台</span>
      <span class="sep">›</span>
      <span class="current">工具</span>
    </div>
    <div class="top-actions"></div>`;
  document.getElementById("title-page").innerText = "工具";
}

function openTools(tab) {
  view = "tools";
  currentModule = null;
  const content = document.getElementById("content");
  content.classList.remove("audit-mode");
  content.classList.remove("log-mode");
  content.classList.remove("authz-mode");
  if (typeof navSetPath === "function") navSetPath("tools", tab ? { tab } : undefined);
  renderSideNav();
  toolsTop(tab);
  content.innerHTML = `
    <div class="tools-page">
      <div class="tools-tabs">
        <button class="log-tab active" id="tool-tab-mcp" onclick="toolsTab('mcp')">MCP 连接测试</button>
        <button class="log-tab" id="tool-tab-miaoda" onclick="toolsTab('miaoda')">妙搭数据库</button>
        <button class="log-tab" id="tool-tab-hana" onclick="toolsTab('hana')">SAP HANA 租户数据库</button>
        <button class="log-tab" id="tool-tab-proxy" onclick="toolsTab('proxy')">MCP 转发</button>
        <button class="log-tab" id="tool-tab-drive" onclick="toolsTab('drive')">本地文件同步云盘</button>
        <button class="log-tab" id="tool-tab-test" onclick="toolsTab('test')">测试 MCP</button>
        <button class="log-tab" id="tool-tab-region" onclick="toolsTab('region')">区域判定</button>
        <button class="log-tab" id="tool-tab-liman" onclick="toolsTab('liman')">工单查询</button>
      </div>

      <div id="tool-panel-mcp">
        <div class="log-card tools-card">
          <div class="tools-form">
            <label class="tool-field tool-field-wide">
              <span>MCP 服务地址</span>
              <input id="mcp-url" placeholder="https://example.com/mcp（streamable HTTP 端点）" />
            </label>
            <div class="tool-field tool-field-wide">
              <span>请求头</span>
              <div id="mcp-headers" class="hdr-list"></div>
              <button class="hdr-add" onclick="toolsHdrAdd()">＋ 添加请求头</button>
            </div>
            <div class="tools-acts">
              <button class="btn btn-primary" id="mcp-probe-btn" onclick="toolsMcpProbe()">测试连接</button>
            </div>
          </div>
          <div id="mcp-result"></div>
        </div>
      </div>

      <div id="tool-panel-miaoda" style="display:none">
        <div class="log-card tools-card">
          <div class="tools-form tools-grid">
            <label class="tool-field"><span>数据库类型</span>
              <select id="miao-kind" onchange="toolsKindChange()">
                <option value="mysql">MySQL</option>
                <option value="postgres">PostgreSQL</option>
              </select>
            </label>
            <label class="tool-field span2"><span>连接 URL</span>
              <input id="miao-dsn" placeholder="粘贴连接 URL，如 mysql://user:pass@host:3306/db" oninput="toolsParseDsn(this.value)" />
            </label>
            <label class="tool-field"><span>名称</span><input id="miao-name" placeholder="如 妙搭测试库" /></label>
            <label class="tool-field"><span>主机</span><input id="miao-host" placeholder="db.example.com" /></label>
            <label class="tool-field tool-field-sm"><span>端口</span><input id="miao-port" value="3306" /></label>
            <label class="tool-field"><span>库名</span><input id="miao-db" placeholder="database" /></label>
            <label class="tool-field"><span>账号</span><input id="miao-user" placeholder="username" /></label>
            <label class="tool-field"><span>密码</span><input id="miao-pwd" type="password" placeholder="留空表示不改动" /></label>
            <label class="tool-field tool-field-wide"><span>备注</span><input id="miao-note" placeholder="选填" /></label>
            <div class="tools-acts">
              <button class="btn btn-primary" onclick="toolsConnSave()" id="miao-save-btn">保存连接</button>
              <button class="btn btn-light" onclick="toolsConnTest()" id="miao-test-btn">测试连接</button>
              <button class="btn btn-light" onclick="toolsConnReset()">清空</button>
            </div>
            <div id="miao-test-result" class="miao-test"></div>
          </div>
        </div>
        <div class="log-card tools-card">
          <div class="log-list-head">
            <span class="log-list-title">已保存连接 <span class="log-count" id="miao-count"></span></span>
            <span class="log-dir" id="miao-dir"></span>
          </div>
          <div id="miao-list"><div class="log-empty">正在读取…</div></div>
        </div>
      </div>
  
      <div id="tool-panel-hana" style="display:none">
        <div class="log-card tools-card hana-conn-card">
          <div class="hana-conn-picker">
            <label class="tool-field hana-conn-select-f"><span>数据库连接（来自「连接管理」）</span>
              <select id="hana-conn-select" onchange="hanaConnPick(this.value, true)"><option value="">正在读取连接…</option></select>
            </label>
            <button class="btn btn-primary" type="button" onclick="hanaConnTest()" id="hana-test-btn" disabled>连接</button>
            <span id="hana-test-result" class="miao-test hana-conn-result"></span>
          </div>
          <div class="hana-conn-hidden" aria-hidden="true">
            <input type="hidden" id="hana-name"><input type="hidden" id="hana-host"><input type="hidden" id="hana-port" value="30015"><input type="hidden" id="hana-user"><input type="hidden" id="hana-pwd"><input type="hidden" id="hana-tls" value="off"><input type="hidden" id="hana-note">
          </div>
        </div>

        <div class="log-card tools-card">
          <div class="hana-bar">
            <label class="tool-field hana-schema-f"><span>模式（Schema）</span>
              <select id="hana-schema" onchange="hanaLoadTables()"><option value="">先测试连接</option></select>
            </label>
            <button class="btn btn-light" onclick="hanaReloadSchemas()">刷新</button>
            <button class="btn btn-light" type="button" id="hana-demo-toggle" onclick="hanaToggleDemo()" title="不连接真实 SAP，载入内置模拟数据用于预览和联调；同步到多维表格前请明确确认">加载测试数据</button>
            <button class="btn btn-light" id="hana-base-sync" onclick="hanaBaseOpen()">同步多维表格</button>
            <span class="hana-status" id="hana-status"></span>
          </div>
          <div class="hana-split">
            <div class="hana-side">
              <div class="hana-side-head">
                <span>表 <span class="log-count" id="hana-tbl-count"></span></span>
                <input id="hana-tbl-filter" placeholder="筛选表名" oninput="hanaRenderTables()" />
              </div>
              <div id="hana-tables" class="hana-tables"><div class="log-empty">测试连接通过后会自动加载模式和表</div></div>
            </div>
            <div class="hana-main">
              <div class="hana-tbl-head" id="hana-tbl-head">选择表后查看字段，点击「同步多维表格」读取最新数据</div>
              <div class="hana-query-actions">
                <div class="hana-query-controls">
                <button type="button" class="btn btn-light" id="hana-field-map" disabled onclick="hanaFieldMapping()">字段映射</button>
                </div>
                <span>查询数量请在「同步多维表格」弹窗中设置 · 显示全部字段</span>
                <span class="hana-filter-summary" id="hana-filter-summary" role="status"></span>
              </div>
              <div id="hana-result" class="hana-result"></div>
            </div>
          </div>
          <div class="hana-sql hana-sql-preview">
            <div class="hana-sql-h"><strong>查询语句（仅预览）</strong><span>查询结果只用于查看，不参与同步多维表格</span></div>
            <textarea id="hana-sql-text" rows="4" placeholder="例如：SELECT TOP 100 * FROM &quot;SCHEMA&quot;.&quot;TABLE&quot;" onkeydown="if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();hanaRunSql();}"></textarea>
            <div class="hana-sql-actions">
              <label>预览条数 <input id="hana-sql-limit" type="number" min="1" step="1" value="200" /></label>
              <span class="hana-sql-note">支持 SELECT / WITH 只读查询；同步仍按弹窗中的字段过滤、日期条件和查询条数执行。</span>
              <button type="button" class="btn btn-light" id="hana-sql-btn" onclick="hanaRunSql()">执行查询</button>
            </div>
            <div id="hana-sql-result" class="hana-result hana-sql-result" aria-live="polite"></div>
          </div>
        </div>
      </div>

      <div id="tool-panel-proxy" style="display:none">
        <div class="log-card tools-card">
          <div class="tools-form tools-grid">
            <label class="tool-field"><span>状态</span>
              <select id="proxy-enabled">
                <option value="1">启用</option>
                <option value="0">停用</option>
              </select>
            </label>
            <label class="tool-field span2"><span>上游 MCP 地址</span>
              <input id="proxy-upstream" placeholder="https://example.com/mcp" />
            </label>
            <div class="tool-field span3">
              <span>发往上游的请求头</span>
              <div id="proxy-headers" class="hdr-list"></div>
              <button class="hdr-add" onclick="toolsHdrAdd('', '', 'proxy-headers')">＋ 添加请求头</button>
            </div>
            <div class="tools-acts">
              <button class="btn btn-primary" onclick="toolsProxySave()" id="proxy-save-btn">保存</button>
            </div>
            <div id="proxy-msg" class="miao-test"></div>
          </div>
        </div>

        <div class="log-card tools-card">
          <div class="log-list-head">
            <span class="log-list-title">转发地址</span>
          </div>
          <div class="proxy-url-row">
            <input id="proxy-endpoint" class="proxy-url" readonly value="http://127.0.0.1:8899/api/mcp" />
            <button class="btn btn-light" onclick="toolsProxyCopy()">复制</button>
          </div>
        </div>

        <div class="log-card tools-card">
          <div class="log-list-head">
            <span class="log-list-title">最近转发 <span class="log-count" id="proxy-count"></span></span>
            <span class="log-dir" id="proxy-dir"></span>
          </div>
          <div id="proxy-list"><div class="log-empty">正在读取…</div></div>
        </div>
      </div>

      <div id="tool-panel-drive" style="display:none"></div>
      <div id="tool-panel-test" style="display:none">
        <div class="log-card tools-card">
          <div class="tm-switch-row">
            <label class="tm-switch">
              <input type="checkbox" id="tm-enabled" onchange="toolsTestToggle(this.checked)" />
              <span>开启测试 MCP</span>
            </label>
            <span class="tm-switch-tip" id="tm-enabled-tip">关闭时外部调用一律 403，实例与 token 保留</span>
          </div>
          <div class="tools-form tools-grid">
            <label class="tool-field span2"><span>名称</span>
              <input id="tm-name" placeholder="如 给小王试的 MCP" />
            </label>
            <label class="tool-field"><span>有效期</span>
              <select id="tm-hours">
                <option value="2">2 小时</option>
                <option value="8">8 小时</option>
                <option value="24" selected>24 小时</option>
                <option value="0">永久</option>
              </select>
            </label>
            <div class="tool-field span3">
              <span>工具</span>
              <div class="tm-tools">
                <label><input type="checkbox" class="tm-tool" value="echo" checked /> echo（回显文本）</label>
                <label><input type="checkbox" class="tm-tool" value="add" /> add（两数相加）</label>
                <label><input type="checkbox" class="tm-tool" value="now" /> now（当前时间）</label>
              </div>
            </div>
            <div class="tools-acts">
              <button class="btn btn-primary" onclick="toolsTestCreate()" id="tm-create-btn">创建</button>
            </div>
            <div id="tm-msg" class="miao-test"></div>
          </div>
          <div id="tm-result"></div>
        </div>

        <div class="log-card tools-card">
          <div class="log-list-head">
            <span class="log-list-title">已创建的测试 MCP <span class="log-count" id="tm-count"></span></span>
            <span class="log-dir" id="tm-dir"></span>
          </div>
          <div id="tm-list"><div class="log-empty">正在读取…</div></div>
        </div>
      </div>

      <div id="tool-panel-region" style="display:none">
        <div class="log-card tools-card">
          <div class="region-api">
            <div class="region-api-row">
              <span class="region-api-label">接口地址</span>
              <code id="region-url" class="region-url"></code>
              <button class="btn btn-light" onclick="toolsRegionCopyUrl()">复制</button>
            </div>
            <div class="region-api-tip">POST 请求，JSON 入参；点在区域内返回 <b>1</b>，区域外返回 <b>0</b>。</div>
          </div>
          <div class="tools-form tools-grid">
            <label class="tool-field span3">
              <span>区域顶点坐标（每行一个，格式 x,y 或 x y，至少 3 个）</span>
              <textarea id="region-vertices" class="region-ta" rows="5" placeholder="0,0&#10;10,0&#10;10,10&#10;0,10"></textarea>
            </label>
            <label class="tool-field"><span>待判定点 X</span><input id="region-px" placeholder="如 5" /></label>
            <label class="tool-field"><span>待判定点 Y</span><input id="region-py" placeholder="如 5" /></label>
            <div class="tools-acts">
              <button class="btn btn-primary" onclick="toolsRegionCheck()" id="region-check-btn">判定</button>
              <button class="btn btn-light" onclick="toolsRegionSample()">填入示例</button>
            </div>
            <div id="region-result" class="miao-test"></div>
          </div>
          <div class="region-sample">
            <span class="region-sample-h">请求示例</span>
            <pre id="region-sample-body" class="region-pre"></pre>
          </div>
        </div>
      </div>

      <div id="tool-panel-liman" style="display:none">
        <div class="log-card tools-card">
          <div class="region-api">
            <div class="region-api-row">
              <span class="region-api-label">接口地址</span>
              <code id="liman-url" class="region-url"></code>
              <button class="btn btn-light" onclick="toolsLimanCopyUrl()">复制</button>
            </div>
            <div class="region-api-tip">POST 请求，JSON 入参。<b>order_no</b> 为订单号（业务单号）；<b>use_saved=true</b> 时使用本机已保存的理文账号密码自动登录（本机与外部机器均可调用），也可改传 <b>url / account / password</b>（可选 org_code）。登录后在当前任务列表页按业务单号查询，<b>只取第一条结果</b>，不操作其他页面。默认只返回工单信息（查到给全部字段，查不到提示「工单不存在」），传 <b>full=true</b> 才附执行过程与截图。查询走后台无头浏览器，单次约需数十秒。</div>
          </div>
          <div class="tools-form tools-grid">
            <label class="tool-field span2"><span>订单号（业务单号）</span><input id="liman-order-no" value="MPGD20260500006" placeholder="如 MPGD20260500006" /></label>
            <div class="tools-acts">
              <button class="btn btn-primary" onclick="toolsLimanQuery()" id="liman-query-btn">调用查询</button>
            </div>
            <div id="liman-result" class="miao-test"></div>
          </div>
          <div class="region-sample">
            <span class="region-sample-h">请求示例</span>
            <pre id="liman-sample-body" class="region-pre"></pre>
          </div>
        </div>
      </div>
    </div>`;
  hanaResetBrowse(); // A re-opened tools page must not retain an invisible demo/table state.
  if (typeof driveSyncRender==='function')driveSyncRender();
  toolsTab(["miaoda","hana","proxy","test","drive","region","liman"].includes(tab) ? tab : "mcp", true);
  toolsHdrReset();
  toolsConnSync();
  hanaConnSync();
  toolsProxySync();
  toolsTestSync();
}

function toolsTab(which, silent) {
  const panels = { mcp: "tool-panel-mcp", miaoda: "tool-panel-miaoda", hana: "tool-panel-hana", proxy: "tool-panel-proxy", test: "tool-panel-test", drive: "tool-panel-drive", region: "tool-panel-region", liman: "tool-panel-liman" };
  const tabs = { mcp: "tool-tab-mcp", miaoda: "tool-tab-miaoda", hana: "tool-tab-hana", proxy: "tool-tab-proxy", test: "tool-tab-test", drive: "tool-tab-drive", region: "tool-tab-region", liman: "tool-tab-liman" };
  for (const k of Object.keys(panels)) {
    const p = document.getElementById(panels[k]);
    const b = document.getElementById(tabs[k]);
    if (p) p.style.display = k === which ? "" : "none";
    if (b) b.classList.toggle("active", k === which);
  }
  if (!silent && typeof navSetPath === "function") navSetPath("tools", { tab: which });
  if (which === "region") toolsRegionActivate();
  if (which === "liman") toolsLimanActivate();
}

/* ---------------- MCP 连接测试 ---------------- */

function toolsHdrRow(k, v) {
  const row = document.createElement("div");
  row.className = "hdr-row";
  row.innerHTML = `
    <input class="hdr-k" placeholder="Header，如 Authorization" value="${escapeHtml(k || "")}" />
    <input class="hdr-v" placeholder="值，如 Bearer xxx" value="${escapeHtml(v || "")}" />
    <button class="hdr-del" title="删除" onclick="this.parentNode.remove()">✕</button>`;
  return row;
}

function toolsHdrAdd(k, v, boxId) {
  const box = document.getElementById(boxId || "mcp-headers");
  if (!box) return;
  box.appendChild(toolsHdrRow(k, v));
  const last = box.lastElementChild;
  const first = last && last.querySelector(".hdr-k");
  if (first) first.focus();
}

function toolsHdrReset(boxId) {
  const box = document.getElementById(boxId || "mcp-headers");
  if (!box) return;
  box.innerHTML = "";
  box.appendChild(toolsHdrRow("", ""));
}

function toolsCollectHeaders(boxId) {
  const box = document.getElementById(boxId || "mcp-headers");
  const out = {};
  if (!box) return out;
  for (const row of box.querySelectorAll(".hdr-row")) {
    const k = ((row.querySelector(".hdr-k") || {}).value || "").trim();
    const v = ((row.querySelector(".hdr-v") || {}).value || "").trim();
    if (!k) continue;
    out[k] = v;
  }
  return out;
}

async function toolsMcpProbe() {
  const url = ((document.getElementById("mcp-url") || {}).value || "").trim();
  if (!url) return toast("请填写 MCP 服务地址");
  const headers = toolsCollectHeaders();
  const btn = document.getElementById("mcp-probe-btn");
  const out = document.getElementById("mcp-result");
  if (btn) { btn.disabled = true; btn.innerText = "连接中…"; }
  if (out) out.innerHTML = `<div class="mcp-hint">正在握手…</div>`;
  let res;
  try {
    res = await apiSend("POST", "/api/tools/mcp/probe", { url, headers });
  } catch (e) {
    res = { success: false, error: String((e && e.message) || e) };
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "连接"; }
  }
  if (!out) return;
  if (!res || res.success === false) {
    out.innerHTML = `<div class="mcp-result bad"><div class="mcp-verdict">连接失败</div>
      <div class="mcp-line">${escapeHtml((res && (res.error || res.message)) || "本地服务未响应")}</div></div>`;
    return;
  }
  const d = res.data || {};
  if (!d.ok) {
    out.innerHTML = `<div class="mcp-result bad">
      <div class="mcp-verdict">连接失败</div>
      <div class="mcp-line">${escapeHtml(d.error || "未知错误")}</div>
      <div class="mcp-line muted">${d.status ? `HTTP ${d.status} · ` : ""}${escapeHtml(String(d.ms || 0))} ms</div>
      ${d.raw ? `<pre class="mcp-raw">${escapeHtml(d.raw)}</pre>` : ""}
    </div>`;
    return;
  }
  const srv = d.server || {};
  out.innerHTML = `<div class="mcp-result ok">
    <div class="mcp-verdict">握手成功</div>
    <div class="mcp-kv">
      <div><span>服务</span><b>${escapeHtml(srv.name || "—")}${srv.version ? ` · ${escapeHtml(srv.version)}` : ""}</b></div>
      <div><span>协议</span><b>${escapeHtml(d.protocol || "—")}</b></div>
      <div><span>耗时</span><b>${escapeHtml(String(d.ms || 0))} ms</b></div>
      <div><span>传输</span><b>${d.sse ? "SSE" : "JSON"}</b></div>
    </div>
    ${d.sessionId ? `<div class="mcp-line muted">会话 ${escapeHtml(d.sessionId)}</div>` : ""}
    ${d.instructions ? `<div class="mcp-line">${escapeHtml(d.instructions)}</div>` : ""}
  </div>`;
}

/* ---------------- 妙搭数据库连接配置 ---------------- */

/** 类型切换：端口还停在另一种默认值时跟着换。 */
function toolsKindChange() {
  const kind = ((document.getElementById("miao-kind") || {}).value || "mysql");
  const port = document.getElementById("miao-port");
  const dsn = document.getElementById("miao-dsn");
  if (dsn) {
    dsn.placeholder =
      kind === "postgres"
        ? "粘贴连接 URL，如 postgresql://user:pass@host:5432/db"
        : "粘贴连接 URL，如 mysql://user:pass@host:3306/db";
  }
  if (!port) return;
  const cur = String(port.value || "").trim();
  if (!cur || cur === "3306" || cur === "5432") {
    port.value = kind === "postgres" ? "5432" : "3306";
  }
}

/** 粘贴整串连接 URL（DSN）：解析出类型、主机、端口、库名、账号、密码。 */
function toolsParseDsn(raw) {
  const s = String(raw || "").trim();
  if (!s) return;
  const lower = s.toLowerCase();
  if (!/^(jdbc:)?(postgres|postgresql|mysql)|:\/\//.test(lower)) return;
  const set = (k, v) => { const el = document.getElementById(k); if (el && v) el.value = v; };
  const clean = s.replace(/^jdbc:/i, "");
  let kind = "";
  if (/^postgres/i.test(clean)) kind = "postgres";
  else if (/^mysql/i.test(clean)) kind = "mysql";
  let host = "", port = "", db = "", user = "", pwd = "";
  try {
    const u = new URL(clean);
    host = u.hostname;
    port = u.port;
    db = decodeURIComponent(u.pathname.replace(/^\//, "").split("?")[0]);
    user = decodeURIComponent(u.username);
    pwd = decodeURIComponent(u.password);
    if (!kind) {
      kind = /postgres/i.test(u.protocol) ? "postgres" : /mysql/i.test(u.protocol) ? "mysql" : "";
    }
  } catch (e) {
    const m = clean.match(/^([^:\/]+):(\d+)\/?(\S*)$/);
    if (m) { host = m[1]; port = m[2]; db = m[3] || ""; }
  }
  if (!host) return;
  const kindEl = document.getElementById("miao-kind");
  if (kind && kindEl) kindEl.value = kind;
  set("miao-host", host);
  set("miao-port", port || (kind === "postgres" ? "5432" : ""));
  set("miao-db", db);
  set("miao-user", user);
  set("miao-pwd", pwd);
}

async function toolsConnSync() {
  let res;
  try { res = await apiGet("/api/tools/miaoda/conns"); } catch (e) { return; }
  const d = (res && res.data) || {};
  TOOL_CONNS = d.items || [];
  const cnt = document.getElementById("miao-count");
  if (cnt) cnt.innerText = TOOL_CONNS.length ? `· ${TOOL_CONNS.length}` : "";
  const dir = document.getElementById("miao-dir");
  if (dir) dir.innerText = d.dir ? `数据目录 ${d.dir}` : "";
  toolsConnRender();
}

function toolsConnRender() {
  const box = document.getElementById("miao-list");
  if (!box) return;
  if (!TOOL_CONNS.length) {
    box.innerHTML = `<div class="log-empty">还没有连接配置，填好上面的信息保存即可。</div>`;
    return;
  }
  box.innerHTML = TOOL_CONNS.map((c) => `
    <div class="miao-row">
      <div class="miao-name">${escapeHtml(c.name || c.host)}<span class="miao-kind">${c.kind === "postgres" ? "PostgreSQL" : "MySQL"}</span></div>
      <div class="miao-addr" title="${escapeHtml(`${c.host}:${c.port}/${c.db || ""}`)}">${escapeHtml(`${c.host}:${c.port}${c.db ? "/" + c.db : ""}`)}</div>
      <div class="miao-user">${escapeHtml(c.user || "—")}</div>
      <div class="miao-pwd">${c.hasPassword ? "已保存" : "未设置"}</div>
      <div class="miao-note">${escapeHtml(c.note || "")}</div>
      <div class="miao-acts">
        <button class="tool-btn" onclick="toolsConnTest('${c.id}')">测试</button>
        <button class="tool-btn" onclick="toolsConnEdit('${c.id}')">编辑</button>
        <button class="tool-btn cred-del" onclick="toolsConnDel('${c.id}')">删除</button>
      </div>
    </div>`).join("");
}

function toolsConnReset() {
  TOOL_EDIT_ID = "";
  for (const [id, v] of [["miao-kind", "mysql"], ["miao-dsn", ""], ["miao-name", ""], ["miao-host", ""], ["miao-port", "3306"], ["miao-db", ""], ["miao-user", ""], ["miao-pwd", ""], ["miao-note", ""]]) {
    const el = document.getElementById(id);
    if (el) el.value = v;
  }
  const btn = document.getElementById("miao-save-btn");
  if (btn) btn.innerText = "保存连接";
}

function toolsConnEdit(id) {
  const c = TOOL_CONNS.find((x) => x.id === id);
  if (!c) return;
  TOOL_EDIT_ID = id;
  const set = (k, v) => { const el = document.getElementById(k); if (el) el.value = v; };
  set("miao-kind", c.kind === "postgres" ? "postgres" : "mysql");
  set("miao-name", c.name);
  set("miao-host", c.host);
  set("miao-port", String(c.port));
  set("miao-db", c.db);
  set("miao-user", c.user);
  set("miao-pwd", "");
  set("miao-note", c.note);
  const btn = document.getElementById("miao-save-btn");
  if (btn) btn.innerText = "保存修改";
}

async function toolsConnSave() {
  const host = ((document.getElementById("miao-host") || {}).value || "").trim();
  if (!host) return toast("请填写主机地址");
  const portRaw = ((document.getElementById("miao-port") || {}).value || "").trim();
  const port = parseInt(portRaw, 10);
  if (portRaw && (!port || port < 1 || port > 65535)) return toast("端口要在 1–65535 之间");
  const body = {
    id: TOOL_EDIT_ID,
    kind: ((document.getElementById("miao-kind") || {}).value || "mysql"),
    name: ((document.getElementById("miao-name") || {}).value || "").trim(),
    host,
    port: port || 3306,
    db: ((document.getElementById("miao-db") || {}).value || "").trim(),
    user: ((document.getElementById("miao-user") || {}).value || "").trim(),
    password: ((document.getElementById("miao-pwd") || {}).value || ""),
    note: ((document.getElementById("miao-note") || {}).value || "").trim(),
  };
  const btn = document.getElementById("miao-save-btn");
  if (btn) { btn.disabled = true; }
  let res;
  try {
    res = await apiSend("POST", "/api/tools/miaoda/conns", body);
  } catch (e) {
    res = { success: false, error: String((e && e.message) || e) };
  } finally {
    if (btn) { btn.disabled = false; }
  }
  if (!res || res.success === false) return toast((res && (res.error || res.message)) || "保存失败");
  toast(TOOL_EDIT_ID ? "已更新连接配置" : "已保存连接配置");
  toolsConnReset();
  toolsConnSync();
}

/** 测试连接：传 id 时用已存配置补密码；不传则用表单当前值。 */
async function toolsConnTest(id) {
  const box = document.getElementById("miao-test-result");
  const btn = id ? null : document.getElementById("miao-test-btn");
  let body;
  if (id) {
    body = { id };
  } else {
    const host = ((document.getElementById("miao-host") || {}).value || "").trim();
    if (!host) return toast("请填写主机地址");
    const kind = ((document.getElementById("miao-kind") || {}).value || "mysql");
    const portRaw = ((document.getElementById("miao-port") || {}).value || "").trim();
    body = {
      id: TOOL_EDIT_ID,
      kind,
      host,
      port: portRaw ? parseInt(portRaw, 10) : (kind === "postgres" ? 5432 : 3306),
      db: ((document.getElementById("miao-db") || {}).value || "").trim(),
      user: ((document.getElementById("miao-user") || {}).value || "").trim(),
      password: ((document.getElementById("miao-pwd") || {}).value || ""),
    };
  }
  if (box) box.innerHTML = `<span class="miao-test-run">正在连接…</span>`;
  if (btn) { btn.disabled = true; btn.innerText = "连接中…"; }
  let res;
  try {
    res = await apiSend("POST", "/api/tools/miaoda/test", body);
  } catch (e) {
    res = { success: false, error: String((e && e.message) || e) };
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "连接"; }
  }
  if (!box) return;
  if (!res || res.success === false) {
    box.innerHTML = `<span class="miao-test-bad">连接失败：${escapeHtml((res && (res.error || res.message)) || "本地服务未响应")}</span>`;
    return;
  }
  const d = res.data || {};
  if (!d.ok) {
    box.innerHTML = `<span class="miao-test-bad">连接失败：${escapeHtml(d.error || "未知错误")}</span><span class="miao-test-ms">${escapeHtml(String(d.ms || 0))} ms</span>`;
    return;
  }
  const tables = Array.isArray(d.tables) ? d.tables : null;
  let tbl = "";
  if (tables) {
    const shown = tables.slice(0, 80).map((t) => escapeHtml(t)).join("、");
    const more = tables.length > 80 ? ` …等 ${tables.length} 个` : "";
    tbl = tables.length
      ? `<div class="miao-tables"><span class="miao-tables-h">表 ${tables.length} 个</span><span class="miao-tables-l">${shown}${more}</span></div>`
      : `<div class="miao-tables"><span class="miao-tables-h">表 0 个</span><span class="miao-tables-l muted">这个库没有表，或账号没有查看权限</span></div>`;
  }
  box.innerHTML = `<span class="miao-test-ok">连接成功</span><span class="miao-test-ver">${escapeHtml(d.version || "")}</span><span class="miao-test-ms">${escapeHtml(String(d.ms || 0))} ms</span>${tbl}`;
}

async function toolsConnDel(id) {
  if (!confirm("删除这条连接配置？")) return;
  try { await apiSend("DELETE", `/api/tools/miaoda/conns/${encodeURIComponent(id)}`); } catch (e) { /* 忽略 */ }
  if (TOOL_EDIT_ID === id) toolsConnReset();
  toast("已删除该连接配置");
  toolsConnSync();
}

/* ---------------- MCP 转发 ---------------- */

let PROXY_LOG_OPEN = "";

async function toolsProxySync() {
  const box = document.getElementById("proxy-headers");
  try {
    const r = await apiGet("/api/tools/mcp/proxy");
    const d = (r && r.data) || {};
    const en = document.getElementById("proxy-enabled");
    const up = document.getElementById("proxy-upstream");
    const ep = document.getElementById("proxy-endpoint");
    if (en) en.value = d.enabled ? "1" : "0";
    if (up) up.value = d.upstream || "";
    if (ep && d.endpoint) ep.value = d.endpoint;
    if (box) {
      box.innerHTML = "";
      const hs = d.headers || {};
      const keys = Object.keys(hs);
      if (keys.length) {
        for (const k of keys) box.appendChild(toolsHdrRow(k, hs[k]));
      } else {
        box.appendChild(toolsHdrRow("", ""));
      }
    }
  } catch (e) {
    toast("读取转发配置失败：" + e.message);
  }
  toolsProxyLogs();
}

async function toolsProxySave() {
  const btn = document.getElementById("proxy-save-btn");
  const msg = document.getElementById("proxy-msg");
  const upstream = ((document.getElementById("proxy-upstream") || {}).value || "").trim();
  const enabled = ((document.getElementById("proxy-enabled") || {}).value || "1") === "1";
  if (enabled && !upstream) {
    if (msg) msg.innerHTML = '<span class="miao-fail">请填写上游 MCP 地址</span>';
    return;
  }
  if (btn) { btn.disabled = true; btn.innerText = "保存中…"; }
  try {
    const r = await apiSend("POST", "/api/tools/mcp/proxy", {
      enabled, upstream, headers: toolsCollectHeaders("proxy-headers"),
    });
    if (r && r.success === false) throw new Error(r.message || "保存失败");
    if (msg) msg.innerHTML = '<span class="miao-ok">已保存</span>';
    toolsProxyLogs();
  } catch (e) {
    if (msg) msg.innerHTML = '<span class="miao-fail">保存失败：' + escapeHtml(e.message) + "</span>";
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "保存"; }
  }
}

function toolsProxyCopy() {
  const el = document.getElementById("proxy-endpoint");
  if (!el) return;
  el.select();
  try {
    document.execCommand("copy");
    toast("已复制");
  } catch (e) {
    toast("复制失败，请手动选择");
  }
}

async function toolsProxyLogs() {
  const list = document.getElementById("proxy-list");
  if (!list) return;
  try {
    const r = await apiGet("/api/tools/mcp/proxy/logs?limit=50");
    const d = (r && r.data) || {};
    const items = d.items || [];
    const cnt = document.getElementById("proxy-count");
    const dir = document.getElementById("proxy-dir");
    if (cnt) cnt.innerText = d.total ? "共 " + d.total + " 条" : "";
    if (dir) dir.innerText = "数据目录 " + (d.dir || "");
    if (!items.length) {
      list.innerHTML = '<div class="log-empty">还没有转发请求。客户端连上转发地址后，这里会出现记录。</div>';
      return;
    }
    list.innerHTML = items.map((it, i) => {
      const ok = it.status >= 200 && it.status < 400 && !it.err;
      const st = it.err ? "失败" : String(it.status);
      const req = escapeHtml(it.req || "");
      const resp = escapeHtml(it.resp || it.err || "");
      return `<div class="proxy-row" id="px-${i}">
        <div class="proxy-line" onclick="toolsProxyOpen(${i})">
          <span class="proxy-t">${escapeHtml(it.time || "")}</span>
          <span class="proxy-m">${escapeHtml(it.method || "(无方法)")}</span>
          <span class="proxy-s ${ok ? "ok" : "bad"}">${st}</span>
          <span class="proxy-ms">${it.ms} ms</span>
        </div>
        <div class="proxy-detail" style="display:none">
          <div class="proxy-k">请求</div><pre>${req}</pre>
          <div class="proxy-k">响应</div><pre>${resp}</pre>
        </div>
      </div>`;
    }).join("");
  } catch (e) {
    list.innerHTML = '<div class="log-empty">读取失败：' + escapeHtml(e.message) + "</div>";
  }
}

function toolsProxyOpen(i) {
  const row = document.getElementById("px-" + i);
  if (!row) return;
  const d = row.querySelector(".proxy-detail");
  if (d) d.style.display = d.style.display === "none" ? "" : "none";
}

/* ---------------- 测试 MCP ---------------- */

function tmExpireText(it) {
  if (!it.expiresAt) return "永久";
  if (it.expired) return "已过期";
  const left = Math.max(0, Math.round((it.expiresAt - Date.now()) / 60000));
  if (left >= 60) return "剩 " + Math.floor(left / 60) + " 小时 " + (left % 60) + " 分";
  return "剩 " + left + " 分钟";
}

async function toolsTestToggle(on) {
  const tip = document.getElementById("tm-enabled-tip");
  if (tip) tip.innerText = on ? "正在开启…" : "正在关闭…";
  try {
    const r = await apiSend("POST", "/api/tools/mcp/test/enable", { enabled: !!on });
    if (!r || !r.success) throw new Error((r && r.message) || "切换失败");
  } catch (e) {
    alert("切换失败：" + e.message);
  }
  toolsTestSync();
}

async function toolsTestSync() {
  const list = document.getElementById("tm-list");
  if (!list) return;
  try {
    const r = await apiGet("/api/tools/mcp/test");
    const d = (r && r.data) || {};
    const items = d.items || [];
    const cnt = document.getElementById("tm-count");
    const dir = document.getElementById("tm-dir");
    const en = document.getElementById("tm-enabled");
    const tip = document.getElementById("tm-enabled-tip");
    const on = !!d.enabled;
    if (en) en.checked = on;
    if (tip) {
      tip.innerText = on
        ? "已开启：外部可用地址 + token 调用"
        : "已关闭：外部调用一律 403；点「创建」会自动开启";
    }
    if (cnt) cnt.innerText = items.length ? "共 " + items.length + " 个" : "";
    if (dir) dir.innerText = "端口 " + (d.port || 8899) + " · 数据目录 " + (d.dir || "");
    if (!items.length) {
      list.innerHTML = '<div class="log-empty">还没有测试 MCP，填好名称点「创建」就会生成地址和 token。</div>';
      return;
    }
    list.innerHTML = items.map((it) => {
      const tools = (it.tools || []).map((t) => `<span class="tm-tag">${escapeHtml(t)}</span>`).join("");
      const state = it.expired ? '<span class="tm-state bad">已过期</span>' : '<span class="tm-state ok">' + escapeHtml(tmExpireText(it)) + "</span>";
      return `<div class="tm-item" id="tm-${escapeHtml(it.id)}">
        <div class="tm-line">
          <span class="tm-name">${escapeHtml(it.name)}</span>
          ${tools}
          ${state}
          <span class="tm-acts">
            <button class="tool-btn" onclick="toolsTestCopy('${escapeHtml(it.id)}')">复制脚本</button>
            <button class="tool-btn danger" onclick="toolsTestDel('${escapeHtml(it.id)}')">删除</button>
          </span>
        </div>
      </div>`;
    }).join("");
  } catch (e) {
    list.innerHTML = '<div class="log-empty">读取失败：' + escapeHtml(e.message) + "</div>";
  }
}

async function toolsTestCreate() {
  const msg = document.getElementById("tm-msg");
  const btn = document.getElementById("tm-create-btn");
  const tools = Array.from(document.querySelectorAll(".tm-tool:checked")).map((x) => x.value);
  const body = {
    name: ((document.getElementById("tm-name") || {}).value || "").trim(),
    tools,
    hours: parseInt(((document.getElementById("tm-hours") || {}).value || "24"), 10),
  };
  if (btn) { btn.disabled = true; btn.innerText = "创建中…"; }
  try {
    const r = await apiSend("POST", "/api/tools/mcp/test", body);
    if (!r || r.success === false) throw new Error((r && r.message) || "创建失败");
    if (msg) msg.innerHTML = '<span class="miao-ok">已创建</span>';
    tmRenderScript((r.data && r.data.script) || "");
    const n = document.getElementById("tm-name");
    if (n) n.value = "";
    toolsTestSync();
  } catch (e) {
    if (msg) msg.innerHTML = '<span class="miao-fail">' + escapeHtml(e.message) + "</span>";
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "创建"; }
  }
}

function tmRenderScript(script) {
  const box = document.getElementById("tm-result");
  if (!box || !script) return;
  box.innerHTML = `<div class="tm-script-head">
      <span>测试脚本（复制后粘到终端运行，能直接看到返回结果）</span>
      <button class="tool-btn" onclick="tmCopyBtn(this)">复制</button>
    </div>
    <pre class="tm-script-body">${escapeHtml(script)}</pre>`;
  box.dataset.script = script;
}

async function toolsTestCopy(id) {
  try {
    const r = await apiGet("/api/tools/mcp/test/" + encodeURIComponent(id) + "/script");
    if (!r || r.success === false) throw new Error((r && r.message) || "读取失败");
    const script = (r.data && r.data.script) || "";
    if (!script) throw new Error("脚本为空");
    tmCopyText(script);
    toast("脚本已复制");
  } catch (e) {
    toast(e.message);
  }
}

function tmCopyText(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand("copy"); } catch (e) { toast("复制失败，请手动选择"); }
  document.body.removeChild(ta);
}

function tmCopyBtn(btn) {
  const box = btn.closest("#tm-result");
  tmCopyText((box && box.dataset.script) || "");
  toast("脚本已复制");
}

async function toolsTestDel(id) {
  if (!confirm("删除这个测试 MCP？删掉后别人再用这个地址会直接失败。")) return;
  try {
    const r = await apiSend("DELETE", "/api/tools/mcp/test/" + encodeURIComponent(id), undefined);
    if (!r || r.success === false) throw new Error((r && r.message) || "删除失败");
    toolsTestSync();
  } catch (e) {
    toast(e.message);
  }
}

/* ---------------- SAP HANA 租户数据库 ---------------- */

let HANA_CONNS = [];
let HANA_EDIT_ID = "";
let HANA_SCHEMAS = [];
let HANA_TABLES = [];
let HANA_TABLE_VIEW = [];
let HANA_SCHEMA = "";
let HANA_TABLE = "";
let HANA_COLUMNS = [], HANA_LAST_DATA = null, HANA_RESULT_TABLE = '';
let HANA_BROWSE_SEQ = 0, HANA_QUERY_BUSY = false;
let HANA_SQL_BUSY = false, HANA_SQL_SEQ = 0, HANA_SQL_DATA = null;
let HANA_DEMO = false;
let HANA_QUERY_LIMIT = 20000;
try { const saved=Number(localStorage.getItem('hana-query-limit-v1'));if(Number.isSafeInteger(saved)&&saved>0)HANA_QUERY_LIMIT=saved; } catch {}
const HANA_ZBSEGAI_ALIASES = Object.freeze(Object.assign({
  AWKEY:'参考键值', AWTYP:'参考过程', BELNR:'会计凭证编号', BUKRS:'公司代码', BUZEI:'会计凭证行项目编号',
  GJAHR:'会计年度', HKONT:'总账科目', HWAER:'本位币', LIFNR:'供应商账户号', MANDT:'客户端', MONAT:'会计期间', NAME1:'供应商名称',
  PSWSL:'总账更新货币', SGTXT:'项目文本', SHKZG:'借/贷标识', ZUONR:'过账日期'
}, Object.fromEntries(Array.from({length:50},(_,i)=>{const name='PO_'+String(i+1).padStart(2,'0');return [name,name]}))));
function hanaAliasKey(table=HANA_TABLE) {
  const c=hanaCred();return JSON.stringify(['hana-field-alias-v1',HANA_DEMO?'simulation':(c.id||[c.host,c.port,c.user]),HANA_SCHEMA,table]);
}
function hanaAliases(table=HANA_TABLE) {
  let saved={};try {saved=JSON.parse(localStorage.getItem(hanaAliasKey(table))||'{}');}catch {}
  if (!saved || typeof saved!=='object' || Array.isArray(saved)) saved={};
  return {...(String(table).toUpperCase()==='ZBSEGAI'?HANA_ZBSEGAI_ALIASES:{}),...saved};
}
function hanaColumnLabel(name,table=HANA_TABLE) { return hanaAliases(table)[String(name).toUpperCase()] || String(name); }
function hanaIndexKey(table=HANA_TABLE) {
  const c=hanaCred();return JSON.stringify(['hana-index-v1',HANA_DEMO?'simulation':(c.id||[c.host,c.port,c.user]),HANA_SCHEMA,table]);
}
function hanaIndexColumns(table=HANA_TABLE) {
  let raw;try{raw=localStorage.getItem(hanaIndexKey(table));}catch{return [];}
  if(!raw)return [];
  let v;try{v=JSON.parse(raw);}catch{return [];}
  const arr=Array.isArray(v)?v:(typeof v==='string'&&v?[v]:[]);
  const seen=new Set();const out=[];
  for(const item of arr){const s=String(item||'').trim().toUpperCase();if(s&&!seen.has(s)){seen.add(s);out.push(s);}}
  return out;
}
function hanaIndexColumn(table=HANA_TABLE) {
  return hanaIndexColumns(table)[0]||'';
}
function hanaQueryLimit(value=HANA_QUERY_LIMIT) {
  const raw=String(value).trim();const n=Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n<1) throw new Error('查询数量必须是正整数');
  return n;
}
// Read a small, read-only sample so any mapped field can be recognized by its content.
async function hanaDetectDateFieldFormat(field){
  const name=String(field||'').trim();if(!name)throw Error('请选择要识别的字段');
  const currentIndex=HANA_LAST_DATA?.columns?.findIndex(c=>String(c).toUpperCase()===name.toUpperCase());
  if(HANA_RESULT_TABLE===HANA_TABLE&&currentIndex>=0){
    const values=(HANA_LAST_DATA.rows||[]).map(row=>row[currentIndex]).filter(v=>v!=null&&String(v).trim()!=='').slice(0,50);
    if(values.length)return hanaBaseDetectDateFormat(values);
  }
  if(!HANA_SCHEMA||!HANA_TABLE)throw Error('请先选择模式和表');
  const c=HANA_DEMO?{}:hanaCheckForm();if(!c)throw Error('请先连接 SAP HANA');
  const ident=hanaSqlIdent(name),sql=`SELECT TOP 50 ${ident} FROM ${hanaSqlIdent(HANA_SCHEMA)}.${hanaSqlIdent(HANA_TABLE)} WHERE ${ident} IS NOT NULL`;
  const res=HANA_DEMO?{success:true,data:{ok:true,...hanaDemoQuery(50)}}:await apiSend('POST','/api/tools/hana/query',{...c,sql,limit:50});
  if(!res?.success||!res.data?.ok)throw Error(res?.data?.error||res?.message||'字段内容读取失败');
  const data=res.data,index=(data.columns||[]).findIndex(c=>String(c).toUpperCase()===name.toUpperCase());
  if(index<0)throw Error('未读取到该字段的内容');
  return hanaBaseDetectDateFormat((data.rows||[]).map(row=>row[index]));
}
function hanaUpdateActions() {
  if(typeof hanaBaseUpdateAction==='function')hanaBaseUpdateAction();
  const query=document.getElementById('hana-table-query'),map=document.getElementById('hana-field-map');
  if(query){query.disabled=!HANA_SCHEMA||!HANA_TABLE||HANA_QUERY_BUSY;if(!HANA_QUERY_BUSY)query.textContent='查询';}
  if(map)map.disabled=!HANA_SCHEMA||!HANA_TABLE;
  hanaPaintFilterSummary();
}
function hanaColumnsHtml() {
  if (!HANA_COLUMNS.length) return '';
  const columns=HANA_COLUMNS;
  return `<div class="hana-cols"><span class="hana-cols-title">全部 ${columns.length} 个字段</span>` + columns.map(col=>{
    const len=col.length==null?'':`(${col.length})`;
    return `<span class="hana-col" title="${escapeHtml(String(col.name)+' '+(col.type||'')+len)}">${escapeHtml(hanaColumnLabel(col.name))} <em>${escapeHtml(String(col.type||'')+len)}</em></span>`;
  }).join('')+'</div>';
}
function hanaPaintTableResult() {
  hanaPaintFilterSummary();
  hanaShowResult((HANA_DEMO?'<div class="hana-demo-note">测试数据 · 仅在当前页面内存中，不连接真实SAP。同步到多维表格时会直接追加测试数据</div>':'')+hanaColumnsHtml()+(HANA_LAST_DATA?hanaGridHtml(HANA_LAST_DATA,HANA_RESULT_TABLE):'<div class="log-empty">点击「同步多维表格」并在弹窗中设置查询数量，自动读取当前表最新数据。</div>'));
}
function hanaFieldMapping() {
  if (!HANA_TABLE) return toast('请先选择表');
  if(document.querySelector('.hana-alias-dialog'))return;
  const key=hanaAliasKey(), indexKey=hanaIndexKey(), table=HANA_TABLE, schema=HANA_SCHEMA, currentIndexes=hanaIndexColumns();
  const conn=HANA_DEMO?null:hanaCred();
  const connLabel=HANA_DEMO?'模拟模式':((HANA_CONNS.find(c=>c.id===HANA_EDIT_ID)||{}).name||conn.host||HANA_EDIT_ID||'当前连接');
  const names=[...new Set([...HANA_COLUMNS.map(c=>String(c.name)),...(HANA_LAST_DATA?.columns||[]).map(String),...(table.toUpperCase()==='ZBSEGAI'?Object.keys(HANA_ZBSEGAI_ALIASES):[])])];
  if(!names.length)return toast('尚未读取到字段，请先查询或重选表');
  const aliases=hanaAliases();const dialog=document.createElement('dialog');dialog.className='hana-alias-dialog';
  let initialRaw=null,initialIndexRaw=null;try{initialRaw=localStorage.getItem(key);initialIndexRaw=localStorage.getItem(indexKey);}catch{}
  dialog.innerHTML=`<form><h3>字段映射 · ${escapeHtml(table)}</h3><p>只设置显示别名，不修改数据库字段或 SQL；留空使用原字段名。可直接导出当前填写的映射（含未保存修改），导出不会自动保存。修改后自动保存到当前连接「${escapeHtml(connLabel)}」· 模式 ${escapeHtml(schema)} · 表 ${escapeHtml(table)}，仅作用于当前表，不会应用到其他表。</p><div class="hana-alias-fields">${names.map((name,i)=>`<label><span>${escapeHtml(name)}</span><input data-name="${escapeHtml(name.toUpperCase())}" maxlength="100" value="${escapeHtml(aliases[name.toUpperCase()]||'')}" aria-label="${escapeHtml(name)}别名"></label>`).join('')}</div><div class="hana-index-row"><div><span class="hana-index-title">联合唯一索引</span><small>勾选一个或多个源字段作为唯一键；同步时先把目标表这些字段的组合值加载到内存逐条比对，组合值已存在则更新原记录，不存在才新增。索引字段都作为额外普通列写入，目标表首列保持系统自动生成，不改名也不对齐；同步前至少设置一个索引字段。</small></div><div class="hana-index-list">${names.map(name=>{const v=String(name).toUpperCase(),label=aliases[v]?`${name}（${aliases[v]}）`:String(name);const checked=currentIndexes.includes(v)?' checked':'';return `<label class="hana-index-option"><input type="checkbox" data-index="${escapeHtml(v)}"${checked}><span>${escapeHtml(label)}</span></label>`;}).join('')}</div></div><div class="hana-alias-actions"><button type="button" class="btn btn-light" data-export>导出映射</button><button type="button" class="btn btn-light" data-reset>恢复默认映射</button><button type="button" class="btn btn-light" data-cancel>取消</button><button type="submit" class="btn btn-primary">保存</button></div><p data-error role="status"></p><p class="hana-alias-saved" data-saved role="status"></p></form>`;
  document.getElementById('tool-panel-hana').append(dialog);let canceled=false,cleaned=false;
  const inputs=()=>[...dialog.querySelectorAll('input[data-name]')];
  const indexChecked=()=>[...dialog.querySelectorAll('input[data-index]:checked')].map(c=>String(c.dataset.index||'').toUpperCase()).filter(Boolean);
  const currentMap=()=>Object.fromEntries(inputs().map(input=>[input.dataset.name,input.value.trim()]));
  const sameScope=()=>key===hanaAliasKey()&&table===HANA_TABLE&&schema===HANA_SCHEMA;
  const persist=(repaint=true)=>{
    const error=dialog.querySelector('[data-error]'),saved=dialog.querySelector('[data-saved]');error.textContent='';saved.textContent='';
    if(!sameScope()){error.textContent='当前连接或表已改变，本次映射未保存，请重新打开';return false;}
    try{
      localStorage.setItem(key,JSON.stringify(currentMap()));
      const indexes=indexChecked();
      if(indexes.length)localStorage.setItem(indexKey,JSON.stringify(indexes));else localStorage.removeItem(indexKey);
      if(repaint)hanaPaintTableResult();
      saved.textContent='已自动保存到当前连接当前表（'+schema+'.'+table+'）'+(indexes.length?' · 已设置索引字段 '+indexes.join('、'):'');
      return true;
    }catch(e){error.textContent='无法保存浏览器设置，请检查存储权限';return false;}
  };
  const cleanup=(repaint=true)=>{
    if(cleaned)return;cleaned=true;
    if(repaint&&!canceled&&sameScope())hanaPaintTableResult();
    if(dialog.isConnected)dialog.remove();
  };
  dialog.addEventListener('close',()=>cleanup(true),{once:true});
  dialog.addEventListener('cancel',()=>setTimeout(()=>cleanup(true),0),{once:true});
  dialog.querySelector('[data-cancel]').onclick=()=>{
    canceled=true;
    try{if(initialRaw===null)localStorage.removeItem(key);else localStorage.setItem(key,initialRaw);if(initialIndexRaw===null)localStorage.removeItem(indexKey);else localStorage.setItem(indexKey,initialIndexRaw);}catch{}
    if(sameScope())hanaPaintTableResult();
    dialog.close();cleanup(false);toast('已取消本次映射修改');
  };
  dialog.querySelector('[data-export]').onclick=()=>{
    const rows=inputs().map((input,i)=>[names[i],input.value.trim()||names[i]]);
    const error=dialog.querySelector('[data-error]');error.textContent='';
    try {hanaDownloadMapping(table,rows,HANA_DEMO);toast('字段映射已导出，修改内容已自动保存在当前表');}
    catch(e){error.textContent='导出失败：'+e.message;}
  };
  dialog.querySelector('[data-reset]').onclick=()=>{for(const input of inputs())input.value=table.toUpperCase()==='ZBSEGAI'?(HANA_ZBSEGAI_ALIASES[input.dataset.name]||''):'';dialog.querySelectorAll('input[data-index]:checked').forEach(c=>{c.checked=false;});persist(true);};
  dialog.addEventListener('input',e=>{if(e.target instanceof HTMLInputElement&&e.target.matches('input[data-name]'))persist(false);});
  dialog.addEventListener('change',e=>{if(e.target instanceof HTMLInputElement&&e.target.matches('input[data-index]')){persist(false);const saved=dialog.querySelector('[data-saved]');const indexes=indexChecked();if(saved)saved.textContent=(indexes.length?'已设置索引字段 '+indexes.join('、'):'已取消索引设置')+'，点击保存完成设置';}});
  dialog.querySelector('form').onsubmit=e=>{e.preventDefault();if(persist(true)){dialog.close();cleanup(false);toast('字段映射与索引设置已保存到当前连接当前表');}};
  dialog.showModal();
}

function hanaMappingWorkbook(rows) {
  if(typeof mlBuildXlsx!=='function')throw Error('Excel导出组件未加载，请刷新页面后重试');
  if(!rows.length)throw Error('没有可导出的字段');
  const cells=rows.flat();
  if(cells.some(v=>String(v).length>32767))throw Error('字段文本超过Excel单元格长度，未导出');
  if(cells.some(v=>/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(String(v))))throw Error('字段含有Excel不支持的控制字符，未导出');
  // inlineStr cells keep identifiers/leading zeros as text and never run formulas.
  return mlBuildXlsx(['原字段名','显示别名'],rows);
}
function hanaDownloadMapping(table,rows,demo=false) {
  const bytes=hanaMappingWorkbook(rows);
  const name=(demo?'模拟_':'')+String(table||'数据表').replace(/[\\/:*?"<>|\u0000-\u001F]/g,'_')+'_字段映射.xlsx';
  const url=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  const link=document.createElement('a');link.href=url;link.download=name;link.style.display='none';document.body.append(link);
  try {link.click();}finally {link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);}
}

function hanaPaintFilterSummary() {
  const summary=document.getElementById('hana-filter-summary');if(!summary)return;
  summary.textContent=(HANA_DEMO?'模拟模式 · ':'')+'显示全部字段';
}
function hanaDemoRows() {
  return [
    ['2026','10','100001','晨光设备（模拟）','十月设备采购','S'],
    ['2026','11','100002','海川供应（模拟）','十一月配件入库','S'],
    ['2026','11','100003','星辰技术（模拟）','十一月服务费','H'],
    ['2026','12','100004','晨光设备（模拟）','十二月设备验收','S'],
    ['2026','12','100005','海川供应（模拟）','十二月发货结算','H'],
    ['2026','12','100006','星辰技术（模拟）','十二月维护服务','S'],
    ['2026','12','100007','晨光设备（模拟）','测试数据-设备采购','S'],
    ['2026','12','100008','海川供应（模拟）','测试数据-发货结算','H'],
    ['2026','12','100009','星辰技术（模拟）','测试数据-维护服务','S'],
    ['2026','12','100010','远航物流（模拟）','测试数据-物流结算','H'],
    ['2026','12','100011','华辰服务（模拟）','测试数据-技术服务','S']
  ].map(([year,month,number,name,text,side],i)=>Object.assign(Object.fromEntries(Object.keys(HANA_ZBSEGAI_ALIASES).map(k=>[k,''])),{
    AWKEY:number+year,AWTYP:'BKPF',BELNR:number.padStart(10,'0'),BUKRS:'1000',BUZEI:'001',GJAHR:year,HKONT:'0066010000',HWAER:'CNY',LIFNR:String(800001+i).padStart(10,'0'),MANDT:'100',MONAT:month,NAME1:name,PSWSL:'CNY',SGTXT:'[测试数据] '+text,SHKZG:side,ZUONR:year+month+'15',PO_01:'PO-DEMO-'+(i+1),PO_02:'示例订单'
  }));
}
function hanaDemoQuery(limit) {
  const all=hanaDemoRows();
  const columns=HANA_COLUMNS.map(c=>String(c.name));const rows=all.slice(0,limit).map(row=>columns.map(col=>row[col]??''));
  return {columns,rows,rowCount:rows.length,ms:0,simulation:true};
}
function hanaStartDemo() {
  hanaResetBrowse();HANA_DEMO=true;HANA_SCHEMA='DEMO_SAP';HANA_TABLE='ZBSEGAI';HANA_RESULT_TABLE=HANA_TABLE;
  HANA_SCHEMAS=[HANA_SCHEMA];HANA_TABLES=[{name:HANA_TABLE,type:'TABLE'}];
  HANA_COLUMNS=Object.keys(HANA_ZBSEGAI_ALIASES).map(name=>({name,type:'NVARCHAR',length:50}));
  const schema=document.getElementById('hana-schema');if(schema)schema.innerHTML='<option value="DEMO_SAP">DEMO_SAP（模拟）</option>';
  const status=document.getElementById('hana-status');if(status){status.className='hana-status';status.textContent='测试数据 · 11 条样例 · 不连接真实SAP；同步需明确确认';}
  const head=document.getElementById('hana-tbl-head');if(head)head.textContent='DEMO_SAP.ZBSEGAI（模拟）';
  const button=document.getElementById('hana-demo-toggle');if(button){button.hidden=false;button.disabled=false;if(button.style)button.style.display='';button.textContent='清空测试数据';}
  hanaRenderTables();hanaUpdateActions();return hanaQueryTable();
}
function hanaToggleDemo() {
  if(HANA_DEMO)return hanaResetBrowse();
  return hanaStartDemo();
}

function hanaField(id) {
  return ((document.getElementById(id) || {}).value || "");
}

function hanaCred() {
  return {
    id: HANA_EDIT_ID,
    host: hanaField("hana-host").trim(),
    port: parseInt(hanaField("hana-port").trim(), 10) || 0,
    user: hanaField("hana-user").trim(),
    password: hanaField("hana-pwd"),
    tls: hanaField("hana-tls") || "off",
  };
}

function hanaCheckForm() {
  const c = hanaCred();
  if (!c.id) { toast("请先在「连接管理」添加并选择数据库连接"); return null; }
  if (!c.host) { toast("所选连接缺少服务器地址，请在连接管理中编辑"); return null; }
  if (!c.port) c.port = 30015;
  if (c.port < 1 || c.port > 65535) { toast("端口要在 1–65535 之间"); return null; }
  if (!c.user) { toast("请填写用户名"); return null; }
  if (!c.password && !HANA_EDIT_ID) { toast("请填写密码"); return null; }
  return c;
}

const HANA_ACTIVE_KEY = 'platform.connections.hana.active';
const HANA_BROWSE_CACHE_PREFIX = 'platform.sap.browse.v1:';

function hanaBrowseCacheKey(id = HANA_EDIT_ID) { return HANA_BROWSE_CACHE_PREFIX + String(id || ''); }
function hanaCachedBrowse(id = HANA_EDIT_ID) {
  if (!id || HANA_DEMO) return { schema: '', table: '' };
  try {
    const saved = JSON.parse(localStorage.getItem(hanaBrowseCacheKey(id)) || 'null');
    if (saved && typeof saved === 'object') return { schema: String(saved.schema || ''), table: String(saved.table || '') };
  } catch (e) {}
  return { schema: '', table: '' };
}
function hanaSaveBrowse(patch = {}) {
  if (!HANA_EDIT_ID || HANA_DEMO) return;
  const next = { ...hanaCachedBrowse(), ...patch };
  try { localStorage.setItem(hanaBrowseCacheKey(), JSON.stringify(next)); } catch (e) {}
}
const HANA_CONNECT_REQUEST = 'platform.connections.hana.connect';

function hanaFillForm(c) {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set("hana-name", c.name || "");
  set("hana-host", c.host || "");
  set("hana-port", String(c.port || 30015));
  set("hana-user", c.user || "");
  set("hana-pwd", "");
  set("hana-tls", c.tls === "insecure" ? "insecure" : "off");
  set("hana-note", c.note || "");
}

function hanaResetBrowse() {
  ++HANA_BROWSE_SEQ;HANA_COLUMNS=[];HANA_LAST_DATA=null;HANA_RESULT_TABLE='';HANA_QUERY_BUSY=false;
  HANA_DEMO=false;
  const demoButton=document.getElementById('hana-demo-toggle');if(demoButton){demoButton.hidden=false;demoButton.disabled=false;if(demoButton.style)demoButton.style.display='';demoButton.textContent='加载测试数据';}
  HANA_SCHEMAS = [];
  HANA_TABLES = [];
  HANA_TABLE_VIEW = [];
  HANA_SCHEMA = "";
  HANA_TABLE = "";
  const sel = document.getElementById("hana-schema");
  if (sel) sel.innerHTML = `<option value="">先测试连接</option>`;
  const st = document.getElementById("hana-status");
  if (st) { st.innerText = ""; st.className = "hana-status"; }
  const cnt = document.getElementById("hana-tbl-count");
  if (cnt) cnt.innerText = "";
  const tables = document.getElementById("hana-tables");
  if (tables) tables.innerHTML = `<div class="log-empty">测试连接通过后会自动加载模式和表</div>`;
  const head = document.getElementById("hana-tbl-head");
  if (head) head.innerText = "点左侧的表查看字段和数据";
  const res = document.getElementById("hana-result");
  if (res) res.innerHTML = "";
  hanaResetSqlPreview();
  hanaUpdateActions();
}

async function hanaConnSync() {
  const sel = document.getElementById("hana-conn-select");
  if (!sel) return;
  let res;
  try { res = await apiGet("/api/tools/hana/conns"); } catch (e) { res = { success: false, message: e.message }; }
  const btn = document.getElementById("hana-test-btn");
  const box = document.getElementById("hana-test-result");
  if (!document.getElementById("hana-conn-select")) return;
  if (!res || res.success === false) {
    HANA_CONNS = [];
    HANA_EDIT_ID = "";
    sel.innerHTML = `<option value="">连接配置读取失败</option>`;
    if (btn) btn.disabled = true;
    if (box) box.innerHTML = `<span class="miao-test-bad">${escapeHtml((res && (res.message || res.error)) || "读取连接失败")}</span>`;
    return;
  }
  const d = res.data || {};
  const allConns = Array.isArray(d.items) ? d.items : [];
  HANA_CONNS = allConns.filter(c => {
    const type = typeof connTypeOf === 'function' ? connTypeOf(c) : String((c && (c.type || c.db_type || c.database_type)) || 'sap_hana');
    return type === 'sap_hana';
  });
  if (!HANA_CONNS.length) {
    HANA_EDIT_ID = "";
    sel.innerHTML = `<option value="">还没有 SAP HANA 租户数据库连接，请先到「连接管理」新增</option>`;
    hanaFillForm({});
    if (btn) btn.disabled = true;
    if (box) { box.className = "miao-test hana-conn-result"; box.innerHTML = `<span class="miao-test-ver">连接管理统一维护数据库连接</span>`; }
    return;
  }
  let request = "", saved = "";
  try { request = sessionStorage.getItem(HANA_CONNECT_REQUEST) || ""; saved = localStorage.getItem(HANA_ACTIVE_KEY) || ""; } catch (e) {}
  const pick = HANA_CONNS.find(c => c.id === request) || HANA_CONNS.find(c => c.id === saved) || HANA_CONNS.find(c => c.id === HANA_EDIT_ID) || HANA_CONNS[0];
  sel.innerHTML = HANA_CONNS.map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml((c.name || c.host) + " · " + c.host + ":" + c.port)}</option>`).join("");
  sel.value = pick.id;
  HANA_EDIT_ID = pick.id;
  try { localStorage.setItem(HANA_ACTIVE_KEY, pick.id); } catch (e) {}
  hanaFillForm(pick);
  if (btn) btn.disabled = false;
  if (box) { box.className = "miao-test hana-conn-result"; box.textContent = ""; }
  if (request) {
    try { sessionStorage.removeItem(HANA_CONNECT_REQUEST); } catch (e) {}
    if (request === pick.id) setTimeout(() => hanaConnTest(), 0);
  }
}

function hanaConnPick(id, connect = false) {
  const c = HANA_CONNS.find(x => x.id === id);
  if (!c) { HANA_EDIT_ID = ""; hanaFillForm({}); return; }
  HANA_EDIT_ID = id;
  hanaFillForm(c);
  try { localStorage.setItem(HANA_ACTIVE_KEY, id); } catch (e) {}
  hanaResetBrowse();
  const btn = document.getElementById("hana-test-btn");
  if (btn) btn.disabled = false;
  if (connect) return hanaConnTest();
}

async function hanaConnTest() {
  const c = hanaCheckForm();
  const box = document.getElementById("hana-test-result");
  const btn = document.getElementById("hana-test-btn");
  if (!c) return;
  hanaResetBrowse();
  if (box) box.innerHTML = `<span class="miao-test-run">正在连接…</span>`;
  if (btn) { btn.disabled = true; btn.innerText = "连接中…"; }
  let res;
  try {
    res = await apiSend("POST", "/api/tools/hana/test", c);
  } catch (e) {
    res = { success: false, error: String((e && e.message) || e) };
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "连接"; }
  }
  if (!res || res.success === false) {
    if (box) box.innerHTML = `<span class="miao-test-bad">连接失败：${escapeHtml((res && (res.error || res.message)) || "本地服务未响应")}</span>`;
    return;
  }
  const d = res.data || {};
  if (!d.ok) {
    if (box) box.innerHTML = `<span class="miao-test-bad">连接失败：${escapeHtml(d.error || "未知错误")}</span><span class="miao-test-ms">${escapeHtml(String(d.ms || 0))} ms</span>`;
    hanaResetBrowse();
    return;
  }
  if (HANA_EDIT_ID) { try { localStorage.setItem(HANA_ACTIVE_KEY, HANA_EDIT_ID); } catch (e) {} }
  const schemas = Array.isArray(d.schemas) ? d.schemas : [];
  if (box) {
    box.innerHTML = `<span class="miao-test-ok">连接成功</span>` +
      (d.version ? `<span class="miao-test-ver">HANA ${escapeHtml(d.version)}</span>` : "") +
      `<span class="miao-test-ms">${escapeHtml(String(d.ms || 0))} ms</span>` +
      `<span class="miao-test-ver">模式 ${schemas.length} 个${d.currentSchema ? `，当前 ${escapeHtml(d.currentSchema)}` : ""}</span>`;
  }
  HANA_SCHEMAS = schemas;
  const sel = document.getElementById("hana-schema");
  if (sel) {
    if (!schemas.length) {
      sel.innerHTML = `<option value="">没有可用模式</option>`;
    } else {
      sel.innerHTML = schemas.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("");
      const remembered = hanaCachedBrowse();
      let pick = remembered.schema && schemas.includes(remembered.schema) ? remembered.schema
        : (d.currentSchema && schemas.includes(d.currentSchema) ? d.currentSchema : schemas[0]);
      sel.value = pick;
    }
  }
  const st = document.getElementById("hana-status");
  if (st) { st.className = "hana-status"; st.innerText = `已连接 ${c.host}:${c.port}`; }
  HANA_TABLE = "";
  HANA_COLUMNS=[];HANA_LAST_DATA=null;HANA_RESULT_TABLE='';HANA_QUERY_BUSY=false;++HANA_BROWSE_SEQ;hanaUpdateActions();
  const head = document.getElementById("hana-tbl-head");
  if (head) head.innerText = "点左侧的表查看字段和数据";
  const out = document.getElementById("hana-result");
  if (out) out.innerHTML = "";
  if (schemas.length) hanaLoadTables(true);
}

function hanaReloadSchemas() {
  if(HANA_DEMO){hanaStartDemo();return;}
  const c = hanaCheckForm();
  if (!c) return;
  hanaConnTest();
}

async function hanaLoadTables(restoreTable = false) {
  const sel = document.getElementById("hana-schema");
  const schema = (sel && sel.value) || "";
  const st = document.getElementById("hana-status");
  const box = document.getElementById("hana-tables");
  HANA_SCHEMA = schema;
  const seq=++HANA_BROWSE_SEQ;
  HANA_COLUMNS=[];HANA_LAST_DATA=null;HANA_RESULT_TABLE='';HANA_QUERY_BUSY=false;
  HANA_TABLES = [];
  HANA_TABLE_VIEW = [];
  HANA_TABLE = "";
  if (schema && !HANA_DEMO) { const remembered = hanaCachedBrowse(); if (remembered.schema !== schema) hanaSaveBrowse({ schema, table: "" }); }
  hanaUpdateActions();
  const cnt = document.getElementById("hana-tbl-count");
  if (cnt) cnt.innerText = "";
  const head = document.getElementById("hana-tbl-head");
  if (head) head.innerText = "点左侧的表查看字段和数据";
  const out = document.getElementById("hana-result");
  if (out) out.innerHTML = "";
  if (!schema) {
    if (box) box.innerHTML = `<div class="log-empty">先测试连接，拿到模式后再选表</div>`;
    return;
  }
  if(HANA_DEMO){HANA_TABLES=[{name:'ZBSEGAI',type:'TABLE'}];hanaRenderTables();return;}
  const c = hanaCheckForm();
  if (!c) return;
  if (box) box.innerHTML = `<div class="log-empty">正在读取表…</div>`;
  if (st) { st.className = "hana-status"; st.innerText = "正在读取表…"; }
  let res;
  try {
    res = await apiSend("POST", "/api/tools/hana/tables", Object.assign({}, c, { schema }));
  } catch (e) {
    res = { success: false, error: String((e && e.message) || e) };
  }
  if(seq!==HANA_BROWSE_SEQ||schema!==HANA_SCHEMA)return;
  if (!res || res.success === false) {
    const msg = (res && (res.error || res.message)) || "本地服务未响应";
    if (st) { st.className = "hana-status bad"; st.innerText = msg; }
    if (box) box.innerHTML = `<div class="log-empty">读取失败：${escapeHtml(msg)}</div>`;
    return;
  }
  const d = res.data || {};
  if (!d.ok) {
    if (st) { st.className = "hana-status bad"; st.innerText = d.error || "读取失败"; }
    if (box) box.innerHTML = `<div class="log-empty">读取失败：${escapeHtml(d.error || "未知错误")}</div>`;
    return;
  }
  HANA_TABLES = d.items || [];
  if (st) {
    st.className = "hana-status";
    st.innerText = `模式 ${schema} · ${HANA_TABLES.length} 张表 · ${d.ms || 0} ms`;
  }
  const flt = document.getElementById("hana-tbl-filter");
  if (flt) flt.value = "";
  hanaRenderTables();
  if (restoreTable === true && !HANA_DEMO) {
    const remembered = hanaCachedBrowse();
    if (remembered.schema === schema && remembered.table) {
      const index = HANA_TABLE_VIEW.findIndex(t => String(t.name) === remembered.table);
      if (index >= 0) await hanaOpenTable(index);
    }
  }
}

function hanaRenderTables() {
  const box = document.getElementById("hana-tables");
  const cnt = document.getElementById("hana-tbl-count");
  if (!box) return;
  if (!HANA_TABLES.length) {
    HANA_TABLE_VIEW = [];
    if (cnt) cnt.innerText = "";
    box.innerHTML = `<div class="log-empty">这个模式下没有表</div>`;
    return;
  }
  const kw = hanaField("hana-tbl-filter").trim().toLowerCase();
  HANA_TABLE_VIEW = HANA_TABLES.filter((t) => !kw || String(t.name || "").toLowerCase().includes(kw));
  if (cnt) cnt.innerText = HANA_TABLE_VIEW.length === HANA_TABLES.length ? `· ${HANA_TABLES.length}` : `· ${HANA_TABLE_VIEW.length}/${HANA_TABLES.length}`;
  if (!HANA_TABLE_VIEW.length) {
    box.innerHTML = `<div class="log-empty">没有匹配的表</div>`;
    return;
  }
  box.innerHTML = HANA_TABLE_VIEW.map((t, i) => {
    const isView = String(t.type || "").toUpperCase() === "VIEW";
    return `<div class="hana-tbl-item${t.name === HANA_TABLE ? " active" : ""}" onclick="hanaOpenTable(${i})" title="${escapeHtml(t.name)}">
      <span class="hana-tbl-name">${escapeHtml(t.name)}</span>
      <span class="hana-tbl-type">${isView ? "视图" : "表"}</span>
    </div>`;
  }).join("");
}

function hanaSqlIdent(s) {
  return '"' + String(s || "").replace(/"/g, '""') + '"';
}

function hanaGridHtml(d, table='') {
  const allCols = d.columns || [];
  if (!allCols.length) return `<div class="log-empty">查询没有返回列</div>`;
  const cols=allCols.map(String);
  const rows=(d.rows||[]).map(row=>row.slice(0,cols.length));
  const head = cols.map((c) => `<th title="${escapeHtml(String(c))}">${escapeHtml(hanaColumnLabel(c,table))}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((v) => `<td>${v === null || v === undefined ? '<span class="hana-null">NULL</span>' : escapeHtml(String(v))}</td>`).join("")}</tr>`).join("");
  const meta = [];
  if(d.simulation)meta.push('模拟数据');
  if(table)meta.push(`显示 ${cols.length} / ${allCols.length} 列`);
  if (d.rowCount !== undefined) meta.push(`本次返回 ${d.rowCount} 行`);
  if (d.truncated) meta.push(`结果太大，只显示前 ${d.limit || rows.length} 行`);
  if (d.ms !== undefined) meta.push(`${d.ms} ms`);
  return `<div class="hana-grid-meta">${escapeHtml(meta.join(" · "))}</div>` +
    `<div class="hana-grid-wrap"><table class="hana-grid"><thead><tr>${head}</tr></thead><tbody>` +
    (body || `<tr><td class="hana-grid-empty" colspan="${cols.length}">没有数据</td></tr>`) +
    `</tbody></table></div>`;
}

function hanaShowResult(html) {
  if (typeof hanaBaseUpdateAction==='function') hanaBaseUpdateAction();
  const out = document.getElementById("hana-result");
  if (out) out.innerHTML = html;
}

function hanaSqlShowResult(html) {
  const out = document.getElementById("hana-sql-result");
  if (out) out.innerHTML = html;
}

function hanaResetSqlPreview(clearText=true) {
  ++HANA_SQL_SEQ;
  HANA_SQL_BUSY=false;
  HANA_SQL_DATA=null;
  if(clearText){const text=document.getElementById('hana-sql-text');if(text)text.value='';}
  const button=document.getElementById('hana-sql-btn');
  if(button){button.disabled=false;button.textContent='执行查询';}
  hanaSqlShowResult('');
}

async function hanaOpenTable(i) {
  const t=HANA_TABLE_VIEW[i];if(!t)return;
  if(!HANA_SCHEMA)return toast('请先选择模式');
  const schema=HANA_SCHEMA,table=t.name,seq=++HANA_BROWSE_SEQ;
  if(!HANA_DEMO) hanaSaveBrowse({ schema, table });
  HANA_TABLE=table;HANA_COLUMNS=[];HANA_LAST_DATA=null;HANA_RESULT_TABLE=table;HANA_QUERY_BUSY=false;
  hanaUpdateActions();hanaRenderTables();
  const head=document.getElementById('hana-tbl-head');
  if(head)head.innerHTML=`<span class="hana-tbl-full">${escapeHtml(schema)}.${escapeHtml(table)}</span><span class="miao-kind">${String(t.type).toUpperCase()==='VIEW'?'视图':'表'}</span>`;
  hanaShowResult('<div class="log-empty">正在读取字段…</div>');
  if(HANA_DEMO){HANA_COLUMNS=Object.keys(HANA_ZBSEGAI_ALIASES).map(name=>({name,type:'NVARCHAR',length:50}));hanaPaintTableResult();hanaUpdateActions();return;}
  const c=hanaCheckForm();if(!c)return;
  try {
    const res=await apiSend('POST','/api/tools/hana/columns',{...c,schema,table});
    if(seq!==HANA_BROWSE_SEQ||schema!==HANA_SCHEMA||table!==HANA_TABLE)return;
    if(!res?.success||!res.data?.ok)throw Error(res?.data?.error||res?.message||'字段读取失败');
    HANA_COLUMNS=res.data.columns||[];hanaPaintTableResult();hanaUpdateActions();
  } catch(e){if(seq===HANA_BROWSE_SEQ)hanaShowResult(`<div class="hana-err">${escapeHtml(e.message)}</div>`);}
}
async function hanaQueryTable(options={}) {
  if(HANA_QUERY_BUSY)return;
  if(!HANA_SCHEMA||!HANA_TABLE)return toast('请先选择模式和表');
  let limit;try{limit=options.queryLimit===undefined?hanaQueryLimit():hanaQueryLimit(options.queryLimit)}catch(e){return toast(e.message)}
  const c=HANA_DEMO?{}:hanaCheckForm();if(!c)return;
  const schema=HANA_SCHEMA,table=HANA_TABLE,seq=++HANA_BROWSE_SEQ;
  const demo=HANA_DEMO;
  const head=document.getElementById('hana-tbl-head');if(head)head.textContent=schema+'.'+table+(demo?'（模拟）':'');
  const where=options.dateFilter&&typeof hanaBaseDateFilterWhere==='function'?hanaBaseDateFilterWhere(options.dateFilter,HANA_COLUMNS):'';
  const sql=`SELECT TOP ${limit} * FROM ${hanaSqlIdent(schema)}.${hanaSqlIdent(table)}${where?' WHERE '+where:''}`;
  HANA_QUERY_BUSY=true;HANA_LAST_DATA=null;hanaUpdateActions();
  const button=document.getElementById('hana-table-query');if(button)button.textContent='查询中…';
  hanaShowResult(hanaColumnsHtml()+'<div class="log-empty">正在查询所选表…</div>');
  try {
    const res=demo?{success:true,data:{ok:true,...hanaDemoQuery(limit)}}:await apiSend('POST','/api/tools/hana/query',{...c,sql,limit});
    if(seq!==HANA_BROWSE_SEQ||schema!==HANA_SCHEMA||table!==HANA_TABLE||demo!==HANA_DEMO)return;
    if(!res?.success||!res.data?.ok)throw Error(res?.data?.error||res?.message||'查询失败');
    HANA_LAST_DATA={...res.data};HANA_RESULT_TABLE=table;hanaPaintTableResult();
  }catch(e){if(seq===HANA_BROWSE_SEQ)hanaShowResult(hanaColumnsHtml()+`<div class="hana-err">${escapeHtml(e.message)}</div>`);}
  finally {if(seq===HANA_BROWSE_SEQ){HANA_QUERY_BUSY=false;hanaUpdateActions();if(button)button.textContent='查询';}}
}

async function hanaRunSql() {
  if(HANA_SQL_BUSY)return;
  if(HANA_DEMO)return toast('模拟预览仅支持上方表查询，请退出模拟模式再执行手工 SQL');
  const sql = hanaField("hana-sql-text").trim();
  if (!sql) return toast("请输入 SQL 查询语句");
  const c = hanaCheckForm();
  if (!c) return;
  let limit;try{limit=hanaQueryLimit(hanaField('hana-sql-limit'))}catch(e){return toast(e.message)}
  const seq=++HANA_SQL_SEQ;
  HANA_SQL_BUSY=true;
  HANA_SQL_DATA=null;
  const btn = document.getElementById("hana-sql-btn");
  if (btn) { btn.disabled = true; btn.textContent = "执行中…"; }
  hanaSqlShowResult(`<div class="log-empty">正在执行查询，结果仅供预览…</div>`);
  let res;
  try {
    res = await apiSend("POST", "/api/tools/hana/query", Object.assign({}, c, { sql, limit }));
  } catch (e) {
    res = { success: false, error: String((e && e.message) || e) };
  } finally {
    if(seq===HANA_SQL_SEQ){
      HANA_SQL_BUSY=false;
      if (btn) { btn.disabled = false; btn.textContent = "执行查询"; }
    }
  }
  if(seq!==HANA_SQL_SEQ)return;
  if (!res || res.success === false) {
    hanaSqlShowResult(`<div class="hana-err">执行失败：${escapeHtml((res && (res.error || res.message)) || "本地服务未响应")}</div>`);
    return;
  }
  const d = res.data || {};
  if (!d.ok) {
    hanaSqlShowResult(`<div class="hana-err">执行失败：${escapeHtml(d.error || "未知错误")}</div>`);
    return;
  }
  // 手工 SQL 使用独立状态和结果区，绝不覆盖同步读取的 HANA_LAST_DATA。
  HANA_SQL_DATA=d;
  hanaSqlShowResult(hanaGridHtml(d,''));
}

/* ---------------- 区域判定（多边形内 / 外） ---------------- */

function toolsRegionApiUrl() {
  const base = (typeof API_BASE === "string" && API_BASE) ? API_BASE : location.origin;
  return base.replace(/\/$/, "") + "/api/tools/region/contains";
}

async function toolsCopyText(text) {
  const val = String(text || "");
  if (!val) { toast("没有可复制的内容"); return; }
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(val);
      ok = true;
    }
  } catch (e) { ok = false; }
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = val;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      ok = true;
    } catch (e) { ok = false; }
  }
  toast(ok ? "已复制" : "复制失败，请手动复制");
}

function toolsRegionActivate() {
  const url = document.getElementById("region-url");
  if (url) url.innerText = toolsRegionApiUrl();
  const pre = document.getElementById("region-sample-body");
  if (pre) pre.innerText = JSON.stringify(
    { vertices: [[0, 0], [10, 0], [10, 10], [0, 10]], point: [5, 5] },
    null, 2
  );
}

function toolsRegionCopyUrl() { toolsCopyText(toolsRegionApiUrl()); }

function toolsRegionSample() {
  document.getElementById("region-vertices").value = "0,0\n10,0\n10,10\n0,10";
  document.getElementById("region-px").value = "5";
  document.getElementById("region-py").value = "5";
}

function toolsRegionParseVertices() {
  const ta = document.getElementById("region-vertices");
  const lines = (ta.value || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const verts = [];
  for (const line of lines) {
    const parts = line.split(/[,，\s]+/).filter(Boolean);
    if (parts.length !== 2) return { error: `「${line}」格式应为 x,y 或 x y` };
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (!isFinite(x) || !isFinite(y)) return { error: `「${line}」坐标不是有效数字` };
    verts.push([x, y]);
  }
  if (verts.length < 3) return { error: "区域至少需要 3 个顶点" };
  return { vertices: verts };
}

async function toolsRegionCheck() {
  const out = document.getElementById("region-result");
  const btn = document.getElementById("region-check-btn");
  const pv = toolsRegionParseVertices();
  if (pv.error) { out.innerHTML = `<div class="hana-err">${escapeHtml(pv.error)}</div>`; return; }
  const px = Number((document.getElementById("region-px").value || "").trim());
  const py = Number((document.getElementById("region-py").value || "").trim());
  if (!isFinite(px) || !isFinite(py)) {
    out.innerHTML = `<div class="hana-err">请填写有效的待判定点 X、Y 坐标</div>`;
    return;
  }
  if (btn) { btn.disabled = true; btn.innerText = "判定中…"; }
  try {
    const res = await apiPost("/api/tools/region/contains", { vertices: pv.vertices, point: [px, py] });
    if (!res || res.success === false) {
      out.innerHTML = `<div class="hana-err">${escapeHtml((res && res.message) || "本地服务未响应")}</div>`;
      return;
    }
    const d = res.data || {};
    const inside = d.inside === true || d.result === 1;
    const result = d.result !== undefined ? d.result : (inside ? 1 : 0);
    const cls = inside ? "region-ok" : "region-no";
    out.innerHTML = `<div class="region-result ${cls}">
      <span class="region-result-num">${result}</span>
      <span class="region-result-text">${inside ? "在区域内" : "不在区域内"}</span>
      <span class="region-result-meta">点 (${px}, ${py}) · ${d.vertices ?? pv.vertices.length} 个顶点</span>
    </div>`;
  } catch (e) {
    out.innerHTML = `<div class="hana-err">${escapeHtml(e.message || "请求失败")}</div>`;
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "判定"; }
  }
}

/* ---------------- 理文工单查询（接口调用） ---------------- */

function toolsLimanApiUrl() {
  const base = (typeof API_BASE === "string" && API_BASE) ? API_BASE : location.origin;
  return base.replace(/\/$/, "") + "/api/modules/liman/workorder";
}

function toolsLimanActivate() {
  const url = document.getElementById("liman-url");
  if (url) url.innerText = toolsLimanApiUrl();
  const pre = document.getElementById("liman-sample-body");
  if (pre) pre.innerText = JSON.stringify(
    { order_no: "MPGD20260500006", use_saved: true },
    null, 2
  );
}

function toolsLimanCopyUrl() { toolsCopyText(toolsLimanApiUrl()); }

async function toolsLimanQuery() {
  const out = document.getElementById("liman-result");
  const btn = document.getElementById("liman-query-btn");
  const orderNo = ((document.getElementById("liman-order-no") || {}).value || "").trim();
  if (!orderNo) { out.innerHTML = `<div class="hana-err">请填写订单号（业务单号）</div>`; return; }
  if (btn) { btn.disabled = true; btn.innerText = "查询中…"; }
  out.innerHTML = `<div class="mcp-hint">正在登录理文并查询（无头浏览器，约需数十秒）…</div>`;
  try {
    const res = await apiPost("/api/modules/liman/workorder", { order_no: orderNo, use_saved: true });
    if (!res || res.success === false) {
      out.innerHTML = `<div class="hana-err">${escapeHtml((res && res.message) || "本地服务未响应")}</div>`;
      return;
    }
    const d = res.data || {};
    if (d.ok === false) {
      out.innerHTML = `<div class="hana-err">${escapeHtml(d.message || "查询失败")}</div>
        <div class="region-sample"><span class="region-sample-h">返回详情</span><pre class="region-pre">${escapeHtml(JSON.stringify(d, null, 2))}</pre></div>`;
      return;
    }
    const ticket = d.ticket && typeof d.ticket === "object" ? d.ticket : null;
    let html = `<div class="region-result ${d.found ? "region-ok" : "region-no"}">
      <span class="region-result-text">${escapeHtml(d.message || (d.found ? "查询成功" : "工单不存在"))}</span>
      ${d.elapsedMs ? `<span class="region-result-meta">耗时 ${Math.round(d.elapsedMs / 1000)} 秒</span>` : ""}
    </div>`;
    if (ticket) {
      html += `<div class="region-sample"><span class="region-sample-h">第一条工单字段</span><pre class="region-pre">${escapeHtml(JSON.stringify(ticket, null, 2))}</pre></div>`;
    }
    html += `<div class="region-sample"><span class="region-sample-h">完整返回</span><pre class="region-pre">${escapeHtml(JSON.stringify(d, null, 2))}</pre></div>`;
    out.innerHTML = html;
  } catch (e) {
    out.innerHTML = `<div class="hana-err">${escapeHtml(e.message || "请求失败")}</div>`;
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "调用查询"; }
  }
}
