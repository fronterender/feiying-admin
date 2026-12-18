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
        <div class="log-card tools-card">
          <div class="tools-form tools-grid">
            <label class="tool-field"><span>名称</span><input id="hana-name" placeholder="如 生产 HANA" /></label>
            <label class="tool-field"><span>服务器地址</span><input id="hana-host" placeholder="10.1.1.100 或 hostname" /></label>
            <label class="tool-field"><span>端口</span><input id="hana-port" value="30015" placeholder="30015" /></label>
            <label class="tool-field"><span>用户名</span><input id="hana-user" placeholder="如 SYSTEM" /></label>
            <label class="tool-field"><span>密码</span><input id="hana-pwd" type="password" placeholder="留空表示不改动" /></label>
            <label class="tool-field"><span>加密方式</span>
              <select id="hana-tls">
                <option value="off">不加密（默认）</option>
                <option value="insecure">TLS（跳过证书校验）</option>
              </select>
            </label>
            <label class="tool-field span2"><span>备注</span><input id="hana-note" placeholder="选填" /></label>
            <div class="tools-acts">
              <button class="btn btn-primary" onclick="hanaConnSave()" id="hana-save-btn">保存连接</button>
              <button class="btn btn-light" onclick="hanaConnTest()" id="hana-test-btn">测试连接</button>
              <button class="btn btn-light" onclick="hanaConnReset()">清空</button>
            </div>
            <div id="hana-test-result" class="miao-test"></div>
          </div>
        </div>

        <div class="log-card tools-card">
          <div class="log-list-head">
            <span class="log-list-title">已保存连接 <span class="log-count" id="hana-conn-count"></span></span>
            <span class="log-dir" id="hana-dir"></span>
          </div>
          <div id="hana-list"><div class="log-empty">正在读取…</div></div>
        </div>

        <div class="log-card tools-card">
          <div class="hana-bar">
            <label class="tool-field hana-schema-f"><span>模式（Schema）</span>
              <select id="hana-schema" onchange="hanaLoadTables()"><option value="">先测试连接</option></select>
            </label>
            <button class="btn btn-light" onclick="hanaReloadSchemas()">刷新</button>
            <button class="btn btn-light" id="hana-demo-toggle" type="button" onclick="hanaToggleDemo()">加载测试数据</button>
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
              <div class="hana-tbl-head" id="hana-tbl-head">选择表后查看字段，点击查询读取数据</div>
              <div class="hana-query-actions">
                <div class="hana-query-controls">
                <label for="hana-row-limit">查询条数</label>
                <input id="hana-row-limit" type="number" min="1" step="1" value="100" list="hana-row-presets" aria-label="查询条数">
                <datalist id="hana-row-presets"><option value="20"><option value="50"><option value="100"><option value="200"><option value="500"><option value="1000"><option value="5000"><option value="10000"></datalist>
                <label for="hana-month">月份</label>
                <input id="hana-month" type="month" aria-label="查询月份" onchange="hanaFiltersChanged()">
                <button type="button" class="btn btn-light" id="hana-field-map" disabled onclick="hanaFieldMapping()">字段映射</button>
                <button type="button" class="btn btn-light" id="hana-field-filter" disabled onclick="hanaFieldFilter()">显示字段</button>
                <button type="button" class="btn btn-primary" id="hana-table-query" disabled onclick="hanaQueryTable()">查询</button>
                </div>
                <span>只读查询 · 按指定条数查询 · 字段筛选只影响显示</span>
                <span class="hana-filter-summary" id="hana-filter-summary" role="status"></span>
              </div>
              <div id="hana-result" class="hana-result"></div>
              <div class="hana-sql">
                <div class="hana-sql-h">
                  <span>SQL 查询（只读：SELECT / WITH，手工 SQL 不自动追加月份）</span>
                  <button class="tool-btn" onclick="hanaRunSql()" id="hana-sql-btn">执行</button>
                </div>
                <textarea id="hana-sql-text" rows="2" placeholder="SELECT TOP 100 * FROM &quot;SCHEMA&quot;.&quot;TABLE&quot;"></textarea>
              </div>
            </div>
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
    </div>`;
  hanaResetBrowse(); // A re-opened tools page must not retain an invisible demo/table state.
  if (typeof driveSyncRender==='function')driveSyncRender();
  toolsTab(["miaoda","hana","proxy","test","drive"].includes(tab) ? tab : "mcp", true);
  toolsHdrReset();
  toolsConnSync();
  hanaConnSync();
  toolsProxySync();
  toolsTestSync();
}

function toolsTab(which, silent) {
  const panels = { mcp: "tool-panel-mcp", miaoda: "tool-panel-miaoda", hana: "tool-panel-hana", proxy: "tool-panel-proxy", test: "tool-panel-test", drive: "tool-panel-drive" };
  const tabs = { mcp: "tool-tab-mcp", miaoda: "tool-tab-miaoda", hana: "tool-tab-hana", proxy: "tool-tab-proxy", test: "tool-tab-test", drive: "tool-tab-drive" };
  for (const k of Object.keys(panels)) {
    const p = document.getElementById(panels[k]);
    const b = document.getElementById(tabs[k]);
    if (p) p.style.display = k === which ? "" : "none";
    if (b) b.classList.toggle("active", k === which);
  }
  if (!silent && typeof navSetPath === "function") navSetPath("tools", { tab: which });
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
    if (btn) { btn.disabled = false; btn.innerText = "测试连接"; }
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
    if (btn) { btn.disabled = false; btn.innerText = "测试连接"; }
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
let HANA_DEMO = false, HANA_RESULT_MONTH = '';
const HANA_VISIBLE_FIELDS = new Map(); // Per connection/schema/table, default all columns.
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
function hanaQueryLimit() {
  const raw=hanaField('hana-row-limit').trim();const n=Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n<1) throw new Error('查询条数必须是正整数');
  return n;
}
function hanaUpdateActions() {
  if(typeof hanaBaseUpdateAction==='function')hanaBaseUpdateAction();
  const query=document.getElementById('hana-table-query'),map=document.getElementById('hana-field-map');
  if(query){query.disabled=!HANA_SCHEMA||!HANA_TABLE||HANA_QUERY_BUSY;if(!HANA_QUERY_BUSY)query.textContent='查询';}
  if(map)map.disabled=!HANA_SCHEMA||!HANA_TABLE;
  const filter=document.getElementById('hana-field-filter');if(filter)filter.disabled=!HANA_SCHEMA||!HANA_TABLE;
  hanaPaintFilterSummary();
}
function hanaColumnsHtml() {
  if (!HANA_COLUMNS.length) return '';
  const columns=HANA_COLUMNS.filter(col=>hanaFieldVisible(String(col.name),HANA_TABLE));
  return `<div class="hana-cols"><span class="hana-cols-title">显示 ${columns.length} / ${HANA_COLUMNS.length} 个字段</span>` + columns.map(col=>{
    const len=col.length==null?'':`(${col.length})`;
    return `<span class="hana-col" title="${escapeHtml(String(col.name)+' '+(col.type||'')+len)}">${escapeHtml(hanaColumnLabel(col.name))} <em>${escapeHtml(String(col.type||'')+len)}</em></span>`;
  }).join('')+'</div>';
}
function hanaPaintTableResult() {
  hanaPaintFilterSummary();
  hanaShowResult((HANA_DEMO?'<div class="hana-demo-note">测试数据 · 仅在当前页面内存中，不连接真实SAP。同步到多维表格需在弹窗明确勾选允许写入测试数据</div>':'')+hanaColumnsHtml()+(HANA_LAST_DATA?hanaGridHtml(HANA_LAST_DATA,HANA_RESULT_TABLE):'<div class="log-empty">选择月份和查询条数后点击「查询」读取数据。</div>'));
}
function hanaFieldMapping() {
  if (!HANA_TABLE) return toast('请先选择表');
  if(document.querySelector('.hana-alias-dialog'))return;
  const key=hanaAliasKey(), table=HANA_TABLE, schema=HANA_SCHEMA;
  const names=[...new Set([...HANA_COLUMNS.map(c=>String(c.name)),...(HANA_LAST_DATA?.columns||[]).map(String),...(table.toUpperCase()==='ZBSEGAI'?Object.keys(HANA_ZBSEGAI_ALIASES):[])])];
  if(!names.length)return toast('尚未读取到字段，请先查询或重选表');
  const aliases=hanaAliases();const dialog=document.createElement('dialog');dialog.className='hana-alias-dialog';
  dialog.innerHTML=`<form><h3>字段映射 · ${escapeHtml(table)}</h3><p>只设置显示别名，不修改数据库字段或 SQL；留空使用原字段名。可直接导出当前填写的映射（含未保存修改），导出不会自动保存。设置保存在当前浏览器，按连接、模式、表隔离。</p><div class="hana-alias-fields">${names.map((name,i)=>`<label><span>${escapeHtml(name)}</span><input data-name="${escapeHtml(name.toUpperCase())}" maxlength="100" value="${escapeHtml(aliases[name.toUpperCase()]||'')}" aria-label="${escapeHtml(name)}别名"></label>`).join('')}</div><div class="hana-alias-actions"><button type="button" class="btn btn-light" data-export>导出映射</button><button type="button" class="btn btn-light" data-reset>恢复默认映射</button><button type="button" class="btn btn-light" data-cancel>取消</button><button type="submit" class="btn btn-primary">保存</button></div><p data-error role="status"></p></form>`;
  document.getElementById('tool-panel-hana').append(dialog);dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.querySelector('[data-cancel]').onclick=()=>dialog.close();
  dialog.querySelector('[data-export]').onclick=()=>{
    const rows=[...dialog.querySelectorAll('input[data-name]')].map((input,i)=>[names[i],input.value.trim()||names[i]]);
    const error=dialog.querySelector('[data-error]');error.textContent='';
    try {hanaDownloadMapping(table,rows,HANA_DEMO);toast('字段映射已导出，未修改保存的设置');}
    catch(e){error.textContent='导出失败：'+e.message;}
  };
  dialog.querySelector('[data-reset]').onclick=()=>{for(const input of dialog.querySelectorAll('input[data-name]'))input.value=table.toUpperCase()==='ZBSEGAI'?(HANA_ZBSEGAI_ALIASES[input.dataset.name]||''):'';};
  dialog.querySelector('form').onsubmit=e=>{e.preventDefault();const map=Object.fromEntries([...dialog.querySelectorAll('input[data-name]')].map(input=>[input.dataset.name,input.value.trim()]));
    try {localStorage.setItem(key,JSON.stringify(map));if(table===HANA_TABLE&&schema===HANA_SCHEMA)hanaPaintTableResult();dialog.close();toast('字段显示映射已保存');}catch{dialog.querySelector('[data-error]').textContent='无法保存浏览器设置，请检查存储权限';}};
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

function hanaFieldVisible(name, table=HANA_TABLE) {
  const selected=HANA_VISIBLE_FIELDS.get(hanaAliasKey(table));
  return !selected || selected.has(name);
}
function hanaPaintFilterSummary() {
  const summary=document.getElementById('hana-filter-summary');if(!summary)return;
  const selected=HANA_VISIBLE_FIELDS.get(hanaAliasKey());
  const visible=HANA_COLUMNS.filter(c=>hanaFieldVisible(String(c.name))).length;
  const month=hanaField('hana-month');
  const pending=HANA_LAST_DATA && month!==HANA_RESULT_MONTH;
  summary.textContent=(HANA_DEMO?'模拟模式 · ':'')+(month?'月份 '+month+'（GJAHR / MONAT）':'全部月份')+' · '+(selected?'显示 '+visible+' / '+HANA_COLUMNS.length+' 个字段':'显示全部字段')+(pending?' · 月份已改变，请点击查询':'');
}
function hanaFiltersChanged() {
  ++HANA_BROWSE_SEQ;HANA_QUERY_BUSY=false;hanaUpdateActions();
}
function hanaClearMonth() {const input=document.getElementById('hana-month');if(input)input.value='';hanaFiltersChanged();}
function hanaMonthWhere(month) {
  if(!month)return '';
  if(!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month))throw Error('请选择有效月份');
  const year=HANA_COLUMNS.find(c=>String(c.name).toUpperCase()==='GJAHR');
  const period=HANA_COLUMNS.find(c=>String(c.name).toUpperCase()==='MONAT');
  if(!year||!period)throw Error('该表缺少 GJAHR / MONAT 字段，无法按会计月份查询；可选择全部月份');
  const [y,m]=month.split('-');
  return ` WHERE TRIM(CAST(${hanaSqlIdent(year.name)} AS NVARCHAR(20))) = '${y}' AND TRIM(CAST(${hanaSqlIdent(period.name)} AS NVARCHAR(20))) IN ('${Number(m)}', '${m}', '${m.padStart(3,'0')}')`;
}
function hanaFieldFilter() {
  if(!HANA_TABLE)return toast('请先选择表');
  if(document.querySelector('.hana-field-dialog'))return;
  const table=HANA_TABLE,schema=HANA_SCHEMA,key=hanaAliasKey();
  const names=[...new Set([...HANA_COLUMNS.map(c=>String(c.name)),...(HANA_RESULT_TABLE===table?(HANA_LAST_DATA?.columns||[]).map(String):[])])];
  if(!names.length)return toast('请先读取字段');
  const selected=HANA_VISIBLE_FIELDS.get(key),dialog=document.createElement('dialog');dialog.className='hana-alias-dialog hana-field-dialog';
  dialog.innerHTML=`<form><h3>显示字段 · ${escapeHtml(table)}</h3><p>勾选需要显示的字段，可按原字段名或别名搜索。只改变页面列，不修改原始数据或数据库。</p><input class="hana-field-search" placeholder="搜索字段名或别名" aria-label="搜索显示字段"><div class="hana-field-choices">${names.map(name=>`<label data-search="${escapeHtml((name+' '+hanaColumnLabel(name)).toLowerCase())}"><input type="checkbox" data-name="${escapeHtml(name)}" ${!selected||selected.has(name)?'checked':''}><span>${escapeHtml(hanaColumnLabel(name))}<br><small>${escapeHtml(name)}</small></span></label>`).join('')}</div><div class="hana-alias-actions"><button type="button" class="btn btn-light" data-all>全选</button><button type="button" class="btn btn-light" data-none>清空</button><button type="button" class="btn btn-light" data-cancel>取消</button><button type="submit" class="btn btn-primary">应用</button></div><p data-error role="status"></p></form>`;
  document.getElementById('tool-panel-hana').append(dialog);dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.querySelector('.hana-field-search').oninput=e=>{const q=e.target.value.trim().toLowerCase();for(const label of dialog.querySelectorAll('[data-search]'))label.hidden=!label.dataset.search.includes(q);};
  dialog.querySelector('[data-all]').onclick=()=>{for(const input of dialog.querySelectorAll('input[type="checkbox"]'))input.checked=true;};
  dialog.querySelector('[data-none]').onclick=()=>{for(const input of dialog.querySelectorAll('input[type="checkbox"]'))input.checked=false;};
  dialog.querySelector('[data-cancel]').onclick=()=>dialog.close();
  dialog.querySelector('form').onsubmit=e=>{e.preventDefault();
    const checked=[...dialog.querySelectorAll('input[type="checkbox"]:checked')].map(input=>input.dataset.name);
    if(!checked.length){dialog.querySelector('[data-error]').textContent='请至少选择一个字段';return;}
    if(key!==hanaAliasKey()||table!==HANA_TABLE||schema!==HANA_SCHEMA){dialog.querySelector('[data-error]').textContent='当前连接或表已改变，请重新打开';return;}
    if(checked.length===names.length)HANA_VISIBLE_FIELDS.delete(key);else HANA_VISIBLE_FIELDS.set(key,new Set(checked));
    hanaPaintTableResult();dialog.close();
  };dialog.showModal();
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
function hanaDemoQuery(month,limit) {
  const matching=hanaDemoRows().filter(row=>!month || row.GJAHR===month.slice(0,4)&&Number(row.MONAT)===Number(month.slice(5)));
  const columns=HANA_COLUMNS.map(c=>String(c.name));const rows=matching.slice(0,limit).map(row=>columns.map(col=>row[col]??''));
  return {columns,rows,rowCount:rows.length,ms:0,simulation:true,matchingCount:matching.length};
}
function hanaStartDemo() {
  hanaResetBrowse();HANA_DEMO=true;HANA_SCHEMA='DEMO_SAP';HANA_TABLE='ZBSEGAI';HANA_RESULT_TABLE=HANA_TABLE;
  HANA_SCHEMAS=[HANA_SCHEMA];HANA_TABLES=[{name:HANA_TABLE,type:'TABLE'}];
  HANA_COLUMNS=Object.keys(HANA_ZBSEGAI_ALIASES).map(name=>({name,type:'NVARCHAR',length:50}));
  const selected=['BELNR','BUKRS','GJAHR','MONAT','NAME1','LIFNR','HKONT','HWAER','SGTXT','SHKZG','ZUONR','PO_01'];
  HANA_VISIBLE_FIELDS.set(hanaAliasKey(),new Set(selected));
  const schema=document.getElementById('hana-schema');if(schema)schema.innerHTML='<option value="DEMO_SAP">DEMO_SAP（模拟）</option>';
  const month=document.getElementById('hana-month');if(month)month.value='2026-12';
  const status=document.getElementById('hana-status');if(status){status.className='hana-status';status.textContent='测试数据 · 11 条样例（2026-12为8条）· 不连接真实SAP；同步需明确确认';}
  const head=document.getElementById('hana-tbl-head');if(head)head.textContent='DEMO_SAP.ZBSEGAI（模拟）';
  const button=document.getElementById('hana-demo-toggle');if(button)button.textContent='清空测试数据';
  hanaRenderTables();hanaUpdateActions();return hanaQueryTable();
}
function hanaToggleDemo() {
  if(HANA_DEMO){hanaResetBrowse();return;}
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
  if (!c.host) { toast("请填写服务器地址"); return null; }
  if (!c.port) c.port = 30015;
  if (c.port < 1 || c.port > 65535) { toast("端口要在 1–65535 之间"); return null; }
  if (!c.user) { toast("请填写用户名"); return null; }
  if (!c.password && !HANA_EDIT_ID) { toast("请填写密码"); return null; }
  return c;
}

async function hanaConnSync() {
  let res;
  try { res = await apiGet("/api/tools/hana/conns"); } catch (e) { return; }
  const d = (res && res.data) || {};
  HANA_CONNS = d.items || [];
  const cnt = document.getElementById("hana-conn-count");
  if (cnt) cnt.innerText = HANA_CONNS.length ? "· " + HANA_CONNS.length : "";
  const dir = document.getElementById("hana-dir");
  if (dir) dir.innerText = d.dir ? "数据目录 " + d.dir : "";
  hanaConnRender();
}

function hanaConnRender() {
  const box = document.getElementById("hana-list");
  if (!box) return;
  if (!HANA_CONNS.length) {
    box.innerHTML = `<div class="log-empty">还没有 HANA 连接配置，填好上面的服务器地址、用户名、密码保存即可。</div>`;
    return;
  }
  box.innerHTML = HANA_CONNS.map((c) => `
    <div class="miao-row">
      <div class="miao-name">${escapeHtml(c.name || c.host)}<span class="miao-kind">SAP HANA</span></div>
      <div class="miao-addr" title="${escapeHtml(`${c.host}:${c.port}`)}">${escapeHtml(`${c.host}:${c.port}`)}</div>
      <div class="miao-user">${escapeHtml(c.user || "—")}</div>
      <div class="miao-pwd">${c.hasPassword ? "已保存" : "未设置"}</div>
      <div class="miao-note">${escapeHtml(c.note || "")}</div>
      <div class="miao-acts">
        <button class="tool-btn" onclick="hanaConnUse('${c.id}')">连接</button>
        <button class="tool-btn" onclick="hanaConnEdit('${c.id}')">编辑</button>
        <button class="tool-btn cred-del" onclick="hanaConnDel('${c.id}')">删除</button>
      </div>
    </div>`).join("");
}

function hanaFillForm(c) {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set("hana-name", c.name || "");
  set("hana-host", c.host || "");
  set("hana-port", String(c.port || 30015));
  set("hana-user", c.user || "");
  set("hana-pwd", "");
  const pwd = document.getElementById("hana-pwd");
  if (pwd) pwd.placeholder = c.id ? "已保存，留空不改动" : "请填写密码";
  set("hana-tls", c.tls === "insecure" ? "insecure" : "off");
  set("hana-note", c.note || "");
  const btn = document.getElementById("hana-save-btn");
  if (btn) btn.innerText = c.id ? "保存修改" : "保存连接";
}

function hanaResetBrowse() {
  ++HANA_BROWSE_SEQ;HANA_COLUMNS=[];HANA_LAST_DATA=null;HANA_RESULT_TABLE='';HANA_QUERY_BUSY=false;HANA_RESULT_MONTH='';
  HANA_DEMO=false;
  const demoButton=document.getElementById('hana-demo-toggle');if(demoButton)demoButton.textContent='加载测试数据';
  const month=document.getElementById('hana-month');if(month)month.value='';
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
  const sql = document.getElementById("hana-sql-text");
  if (sql) sql.value = "";
  hanaUpdateActions();
}

function hanaConnReset() {
  HANA_EDIT_ID = "";
  hanaFillForm({});
  const res = document.getElementById("hana-test-result");
  if (res) res.innerHTML = "";
  hanaResetBrowse();
}

function hanaConnEdit(id) {
  const c = HANA_CONNS.find((x) => x.id === id);
  if (!c) return;
  HANA_EDIT_ID = id;
  hanaFillForm(c);
  hanaResetBrowse();
}

function hanaConnUse(id) {
  const c = HANA_CONNS.find((x) => x.id === id);
  if (!c) return;
  HANA_EDIT_ID = id;
  hanaFillForm(c);
  hanaResetBrowse();
  hanaConnTest();
}

async function hanaConnSave() {
  const c = hanaCred();
  if (!c.host) return toast("请填写服务器地址");
  if (!c.port) c.port = 30015;
  if (c.port < 1 || c.port > 65535) return toast("端口要在 1–65535 之间");
  if (!c.user) return toast("请填写用户名");
  if (!c.password && !HANA_EDIT_ID) return toast("请填写密码");
  const body = {
    id: HANA_EDIT_ID,
    name: hanaField("hana-name").trim(),
    host: c.host,
    port: c.port,
    user: c.user,
    password: c.password,
    tls: c.tls,
    note: hanaField("hana-note").trim(),
  };
  const btn = document.getElementById("hana-save-btn");
  if (btn) btn.disabled = true;
  let res;
  try {
    res = await apiSend("POST", "/api/tools/hana/conns", body);
  } catch (e) {
    res = { success: false, error: String((e && e.message) || e) };
  } finally {
    if (btn) btn.disabled = false;
  }
  if (!res || res.success === false) return toast((res && (res.error || res.message)) || "保存失败");
  const saved = res.data || {};
  const wasNew = !HANA_EDIT_ID;
  if (wasNew && saved.id) {
    HANA_EDIT_ID = saved.id;
    const pwd = document.getElementById("hana-pwd");
    if (pwd) { pwd.value = ""; pwd.placeholder = "已保存，留空不改动"; }
    const sb = document.getElementById("hana-save-btn");
    if (sb) sb.innerText = "保存修改";
  }
  toast(wasNew ? "已保存连接配置" : "已更新连接配置");
  hanaConnSync();
}

async function hanaConnDel(id) {
  if (!confirm("删除这条连接配置？")) return;
  try { await apiSend("DELETE", `/api/tools/hana/conns/${encodeURIComponent(id)}`); } catch (e) { /* 忽略 */ }
  if (HANA_EDIT_ID === id) hanaConnReset();
  toast("已删除该连接配置");
  hanaConnSync();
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
    if (btn) { btn.disabled = false; btn.innerText = "测试连接"; }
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
      let pick = d.currentSchema && schemas.includes(d.currentSchema) ? d.currentSchema : schemas[0];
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
  if (schemas.length) hanaLoadTables();
}

function hanaReloadSchemas() {
  if(HANA_DEMO){hanaStartDemo();return;}
  const c = hanaCheckForm();
  if (!c) return;
  hanaConnTest();
}

async function hanaLoadTables() {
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
  const indices=allCols.map((name,i)=>[name,i]).filter(([name])=>!table||hanaFieldVisible(String(name),table));
  const cols=indices.map(([name])=>name);
  const rows=(d.rows||[]).map(row=>indices.map(([,i])=>row[i]));
  if (!allCols.length) return `<div class="log-empty">查询没有返回列</div>`;
  if (!cols.length) return `<div class="log-empty">没有选中的字段，请打开「显示字段」重新选择。</div>`;
  const head = cols.map((c) => `<th title="${escapeHtml(String(c))}">${escapeHtml(hanaColumnLabel(c,table))}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((v) => `<td>${v === null || v === undefined ? '<span class="hana-null">NULL</span>' : escapeHtml(String(v))}</td>`).join("")}</tr>`).join("");
  const meta = [];
  if(d.simulation)meta.push('模拟数据');
  if(d.month)meta.push('月份 '+d.month);
  if(d.matchingCount!==undefined)meta.push(`符合月份 ${d.matchingCount} 行`);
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

async function hanaOpenTable(i) {
  const t=HANA_TABLE_VIEW[i];if(!t)return;
  if(!HANA_SCHEMA)return toast('请先选择模式');
  const schema=HANA_SCHEMA,table=t.name,seq=++HANA_BROWSE_SEQ;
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
async function hanaQueryTable() {
  if(HANA_QUERY_BUSY)return;
  if(!HANA_SCHEMA||!HANA_TABLE)return toast('请先选择模式和表');
  let limit,where;const month=hanaField('hana-month');try{limit=hanaQueryLimit();where=hanaMonthWhere(month)}catch(e){return toast(e.message)}
  const c=HANA_DEMO?{}:hanaCheckForm();if(!c)return;
  const schema=HANA_SCHEMA,table=HANA_TABLE,seq=++HANA_BROWSE_SEQ;
  const demo=HANA_DEMO;
  const head=document.getElementById('hana-tbl-head');if(head)head.textContent=schema+'.'+table+(demo?'（模拟）':'');
  const sql=`SELECT TOP ${limit} * FROM ${hanaSqlIdent(schema)}.${hanaSqlIdent(table)}${where}`;
  HANA_QUERY_BUSY=true;HANA_LAST_DATA=null;hanaUpdateActions();
  const button=document.getElementById('hana-table-query');if(button)button.textContent='查询中…';
  const text=document.getElementById('hana-sql-text');if(text)text.value=sql;
  hanaShowResult(hanaColumnsHtml()+'<div class="log-empty">正在查询所选表…</div>');
  try {
    const res=demo?{success:true,data:{ok:true,...hanaDemoQuery(month,limit)}}:await apiSend('POST','/api/tools/hana/query',{...c,sql,limit});
    if(seq!==HANA_BROWSE_SEQ||schema!==HANA_SCHEMA||table!==HANA_TABLE||demo!==HANA_DEMO)return;
    if(!res?.success||!res.data?.ok)throw Error(res?.data?.error||res?.message||'查询失败');
    HANA_LAST_DATA={...res.data,month};HANA_RESULT_MONTH=month;HANA_RESULT_TABLE=table;hanaPaintTableResult();
  }catch(e){if(seq===HANA_BROWSE_SEQ)hanaShowResult(hanaColumnsHtml()+`<div class="hana-err">${escapeHtml(e.message)}</div>`);}
  finally {if(seq===HANA_BROWSE_SEQ){HANA_QUERY_BUSY=false;hanaUpdateActions();if(button)button.textContent='查询';}}
}

async function hanaRunSql() {
  if(HANA_QUERY_BUSY)return;
  if(HANA_DEMO)return toast('模拟预览仅支持上方表查询，请退出模拟模式再执行手工 SQL');
  const sql = hanaField("hana-sql-text").trim();
  if (!sql) return toast("请输入 SQL 查询语句");
  const c = hanaCheckForm();
  if (!c) return;
  let limit;try{limit=hanaQueryLimit()}catch(e){return toast(e.message)}
  const seq=++HANA_BROWSE_SEQ;
  HANA_LAST_DATA=null;HANA_RESULT_TABLE='';HANA_QUERY_BUSY=true;hanaUpdateActions();
  const btn = document.getElementById("hana-sql-btn");
  const head = document.getElementById("hana-tbl-head");
  if (btn) { btn.disabled = true; btn.innerText = "执行中…"; }
  if (head) head.innerText = "SQL 查询结果";
  hanaShowResult(`<div class="log-empty">正在执行…</div>`);
  let res;
  try {
    res = await apiSend("POST", "/api/tools/hana/query", Object.assign({}, c, { sql, limit }));
  } catch (e) {
    res = { success: false, error: String((e && e.message) || e) };
  } finally {
    if(seq===HANA_BROWSE_SEQ){HANA_QUERY_BUSY=false;hanaUpdateActions();}
    if (btn) { btn.disabled = false; btn.innerText = "执行"; }
  }
  if(seq!==HANA_BROWSE_SEQ)return;
  if (!res || res.success === false) {
    hanaShowResult(`<div class="hana-err">执行失败：${escapeHtml((res && (res.error || res.message)) || "本地服务未响应")}</div>`);
    return;
  }
  const d = res.data || {};
  if (!d.ok) {
    hanaShowResult(`<div class="hana-err">执行失败：${escapeHtml(d.error || "未知错误")}</div>`);
    return;
  }
  HANA_LAST_DATA=d;
  const simple = sql.trim().replace(/;\s*$/,'').match(/^SELECT\s+(?:TOP\s+\d+\s+)?\*\s+FROM\s+"((?:[^"]|"")+)"\."((?:[^"]|"")+)"\s*$/i);
  HANA_RESULT_TABLE=simple&&simple[1].replace(/""/g,'"')===HANA_SCHEMA?simple[2].replace(/""/g,'"'):'';
  hanaShowResult(hanaGridHtml(d,HANA_RESULT_TABLE));
}
