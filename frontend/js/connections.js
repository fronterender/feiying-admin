/* =========================================================
   连接管理：系统配置下的数据库连接统一入口
   当前支持 SAP HANA 租户数据库；复用 /api/tools/hana/conns
   持久化到本机加密数据目录，工具页不再单独保存连接。
   ========================================================= */

let CONN_ITEMS = [];
let CONN_EDIT_ID = '';
let CONN_SEQ = 0;
const CONN_ACTIVE_KEY = 'platform.connections.hana.active';
const CONN_CONNECT_REQUEST = 'platform.connections.hana.connect';
const CONN_TYPE_KEY = 'platform.connections.types.v1';

function connTypeMap() {
  try {
    const v = JSON.parse(localStorage.getItem(CONN_TYPE_KEY) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (e) { return {}; }
}
function connTypeOf(c) {
  const direct = c && (c.type || c.db_type || c.database_type);
  if (direct) return String(direct);
  const saved = c && c.id ? connTypeMap()[c.id] : '';
  return saved ? String(saved) : 'sap_hana';
}
function connTypeLabel(c) {
  const type = typeof c === 'string' ? c : connTypeOf(c);
  return ({ sap_hana: 'SAP HANA 租户数据库' })[type] || type;
}
function connSetType(id, type) {
  if (!id) return;
  try { const map = connTypeMap(); map[id] = type || 'sap_hana'; localStorage.setItem(CONN_TYPE_KEY, JSON.stringify(map)); } catch (e) {}
}
function connDeleteType(id) {
  if (!id) return;
  try { const map = connTypeMap(); delete map[id]; localStorage.setItem(CONN_TYPE_KEY, JSON.stringify(map)); } catch (e) {}
}

function connectionsTop() {
  document.getElementById('main-top').innerHTML = `
    <div class="crumb">
      <span class="link" onclick="switchSquare()">工作台</span>
      <span class="sep">›</span>
      <span class="current">连接管理</span>
    </div>
    <div class="top-actions">
      <button class="icon-btn" title="通知" onclick="toast('暂无新通知')">🔔</button>
    </div>`;
  document.getElementById('title-page').innerText = '连接管理';
}

async function openConnections() {
  view = 'connections';
  currentModule = null;
  const content = document.getElementById('content');
  content.classList.remove('audit-mode', 'log-mode', 'authz-mode', 'pdf-mode', 'ml-mode');
  if (typeof navSetPath === 'function') navSetPath('connections');
  renderSideNav();
  connectionsTop();
  CONN_EDIT_ID = '';
  content.innerHTML = `
    <div class="conn-page">
      <div class="conn-intro">
        <div>
          <h2>数据库连接</h2>
          <p>统一保存数据库连接配置。SAP HANA 租户数据库连接迁移到这里管理；在工具「SAP HANA 租户数据库」中选择已保存连接即可浏览模式、表并执行只读查询。</p>
        </div>
      </div>

      <div class="conn-card" id="conn-form-card">
        <div class="conn-card-head">
          <div>
            <span class="conn-card-title" id="conn-form-title">＋ 新增数据库连接</span>
            <span class="conn-card-sub">连接配置加密保存在本机 data 目录；密码保存后不回显。</span>
          </div>
          <span class="conn-edit-pill" id="conn-edit-pill" hidden>编辑连接</span>
        </div>
        <div class="conn-form">
          <label class="conn-field"><span>数据库类型</span>
            <select id="conn-type" aria-label="数据库类型">
              <option value="sap_hana">SAP HANA · 租户数据库</option>
            </select>
          </label>
          <label class="conn-field"><span>连接名称</span>
            <input id="conn-name" maxlength="80" placeholder="如 生产 HANA" autocomplete="off"></label>
          <label class="conn-field conn-field-wide"><span>服务器地址</span>
            <input id="conn-host" maxlength="255" placeholder="10.1.1.100 或 hostname" autocomplete="off"></label>
          <label class="conn-field conn-field-sm"><span>端口</span>
            <input id="conn-port" inputmode="numeric" placeholder="30015" autocomplete="off"></label>
          <label class="conn-field"><span>用户名</span>
            <input id="conn-user" maxlength="128" placeholder="如 SYSTEM" autocomplete="off"></label>
          <label class="conn-field"><span>密码</span>
            <input id="conn-pwd" type="password" maxlength="512" placeholder="请填写密码" autocomplete="new-password"></label>
          <label class="conn-field"><span>加密方式</span>
            <select id="conn-tls" aria-label="SAP HANA 加密方式">
              <option value="off">不加密（默认）</option>
              <option value="insecure">TLS（跳过证书校验）</option>
            </select>
          </label>
          <label class="conn-field conn-field-wide"><span>备注</span>
            <input id="conn-note" maxlength="300" placeholder="选填" autocomplete="off"></label>
        </div>
        <div class="conn-form-actions">
          <button class="btn btn-primary" type="button" id="conn-save-btn" onclick="connSave()">保存连接</button>
          <button class="btn btn-light" type="button" id="conn-test-btn" onclick="connTestForm()">测试连接</button>
          <button class="btn btn-light" type="button" id="conn-reset-btn" onclick="connReset()">清空</button>
          <span class="conn-form-result" id="conn-form-result" role="status"></span>
        </div>
      </div>

      <div class="conn-card">
        <div class="conn-card-head">
          <span class="conn-card-title">已保存的连接 <span class="conn-count" id="conn-count"></span></span>
          <span class="conn-card-sub" id="conn-dir"></span>
        </div>
        <div id="conn-list"><div class="conn-empty">正在读取连接…</div></div>
      </div>
    </div>`;
  await connSync();
}

function connFmt(ts) {
  if (!ts) return '—';
  const d = new Date(ts), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function connValue(id) { return ((document.getElementById(id) || {}).value || ''); }

function connFillForm(c = {}) {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set('conn-name', c.name || '');
  set('conn-host', c.host || '');
  set('conn-port', c.port ? String(c.port) : '');
  set('conn-user', c.user || '');
  set('conn-pwd', '');
  const pwd = document.getElementById('conn-pwd');
  if (pwd) pwd.placeholder = c.id ? '已保存，留空不修改' : '请填写密码';
  const kind = document.getElementById('conn-type');
  if (kind) kind.value = connTypeOf(c);
  set('conn-tls', c.tls === 'insecure' ? 'insecure' : 'off');
  set('conn-note', c.note || '');
  const title = document.getElementById('conn-form-title');
  const pill = document.getElementById('conn-edit-pill');
  const save = document.getElementById('conn-save-btn');
  const reset = document.getElementById('conn-reset-btn');
  if (title) title.textContent = c.id ? '编辑数据库连接' : '＋ 新增数据库连接';
  if (pill) pill.hidden = !c.id;
  if (save) save.textContent = c.id ? '保存修改' : '保存连接';
  if (reset) reset.textContent = c.id ? '取消编辑' : '清空';
  const result = document.getElementById('conn-form-result');
  if (result) { result.textContent = ''; result.className = 'conn-form-result'; }
}

function connNew() {
  CONN_EDIT_ID = '';
  connFillForm({});
  document.getElementById('conn-form-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.getElementById('conn-name')?.focus();
}

function connReset() {
  CONN_EDIT_ID = '';
  connFillForm({});
}

function connPayload() {
  const host = connValue('conn-host').trim();
  const user = connValue('conn-user').trim();
  const portRaw = connValue('conn-port').trim();
  const port = portRaw ? Number(portRaw) : 30015;
  if (!host) throw Error('请填写服务器地址');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口要在 1–65535 之间');
  if (!user) throw Error('请填写用户名');
  const password = connValue('conn-pwd');
  if (!CONN_EDIT_ID && !password) throw Error('请填写密码');
  return {
    id: CONN_EDIT_ID,
    type: connValue('conn-type') || 'sap_hana',
    name: connValue('conn-name').trim(),
    host, port, user, password,
    tls: connValue('conn-tls') || 'off',
    note: connValue('conn-note').trim()
  };
}

function connShowFormResult(kind, html) {
  const box = document.getElementById('conn-form-result');
  if (!box) return;
  box.className = 'conn-form-result ' + kind;
  box.innerHTML = html;
}

function connTestHtml(d) {
  const schemas = Array.isArray(d?.schemas) ? d.schemas : [];
  if (!d?.ok) return `<span class="miao-test-bad">连接失败：${escapeHtml(d?.error || '未知错误')}</span><span class="miao-test-ms">${escapeHtml(String(d?.ms || 0))} ms</span>`;
  return `<span class="miao-test-ok">连接成功</span>` +
    (d.version ? `<span class="miao-test-ver">HANA ${escapeHtml(d.version)}</span>` : '') +
    `<span class="miao-test-ms">${escapeHtml(String(d.ms || 0))} ms</span>` +
    `<span class="miao-test-ver">模式 ${schemas.length} 个${d.currentSchema ? '，当前 ' + escapeHtml(d.currentSchema) : ''}</span>`;
}

async function connTestForm() {
  let payload;
  try { payload = connPayload(); } catch (e) { connShowFormResult('bad', escapeHtml(e.message)); return; }
  const btn = document.getElementById('conn-test-btn');
  if (btn) btn.disabled = true;
  connShowFormResult('run', '<span class="miao-test-run">正在连接数据库…</span>');
  let res;
  try { res = await apiSend('POST', '/api/tools/hana/test', payload); }
  catch (e) { res = { success: false, error: String((e && e.message) || e) }; }
  finally { if (btn) btn.disabled = false; }
  if (!res || res.success === false) {
    connShowFormResult('bad', `<span class="miao-test-bad">连接失败：${escapeHtml((res && (res.error || res.message)) || '本地服务未响应')}</span>`);
    return;
  }
  connShowFormResult(res.data?.ok ? 'ok' : 'bad', connTestHtml(res.data || {}));
}

async function connSync() {
  const seq = ++CONN_SEQ;
  let res;
  try { res = await apiGet('/api/tools/hana/conns'); }
  catch (e) { res = { success: false, message: '读取连接失败：' + e.message }; }
  if (seq !== CONN_SEQ || !document.getElementById('conn-list')) return;
  if (!res || res.success === false) {
    CONN_ITEMS = [];
    const box = document.getElementById('conn-list');
    if (box) box.innerHTML = `<div class="conn-empty bad">${escapeHtml((res && (res.message || res.error)) || '读取连接失败')}</div>`;
    return;
  }
  const d = res.data || {};
  CONN_ITEMS = Array.isArray(d.items) ? d.items : [];
  const count = document.getElementById('conn-count');
  if (count) count.textContent = CONN_ITEMS.length ? `（${CONN_ITEMS.length}）` : '';
  const dir = document.getElementById('conn-dir');
  if (dir) dir.textContent = d.dir ? '数据目录：' + d.dir : '';
  connRender();
}

function connRowHtml(c) {
  return `<div class="conn-row" data-conn-id="${escapeHtml(c.id)}">
    <div class="conn-main">
      <div class="conn-name-line">
        <strong class="conn-name">${escapeHtml(c.name || c.host)}</strong>
        <span class="conn-type-badge">${escapeHtml(connTypeLabel(c))}</span>
      </div>
      <div class="conn-addr" title="${escapeHtml(`${c.host}:${c.port}`)}">${escapeHtml(`${c.host}:${c.port}`)}</div>
      <div class="conn-meta">
        <span>账号 ${escapeHtml(c.user || '—')}</span>
        <span>${c.hasPassword ? '🔒 密码已保存' : '密码未设置'}</span>
        <span>${escapeHtml(c.tls === 'insecure' ? 'TLS（跳过校验）' : '不加密')}</span>
        <span>创建 ${escapeHtml(connFmt(c.createdAt))}</span>
      </div>
      ${c.note ? `<div class="conn-note">${escapeHtml(c.note)}</div>` : ''}
      <div class="conn-row-result" role="status" data-conn-result></div>
    </div>
    <div class="conn-acts">
      <button class="tool-btn conn-use" type="button" onclick="connUse('${escapeHtml(c.id)}')">连接</button>
      <button class="tool-btn" type="button" onclick="connTestRow('${escapeHtml(c.id)}')">测试</button>
      <button class="tool-btn" type="button" onclick="connEdit('${escapeHtml(c.id)}')">编辑</button>
      <button class="tool-btn cred-del" type="button" onclick="connDelete('${escapeHtml(c.id)}')">删除</button>
    </div>
  </div>`;
}

function connRender() {
  const box = document.getElementById('conn-list');
  if (!box) return;
  if (!CONN_ITEMS.length) {
    box.innerHTML = '<div class="conn-empty">还没有数据库连接。填写上方表单并点击「保存连接」添加 SAP HANA 租户数据库连接。</div>';
    return;
  }
  box.innerHTML = CONN_ITEMS.map(connRowHtml).join('');
}

function connEdit(id) {
  const c = CONN_ITEMS.find(x => x.id === id);
  if (!c) return toast('没有找到这条连接');
  CONN_EDIT_ID = id;
  connFillForm(c);
  document.getElementById('conn-form-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.getElementById('conn-host')?.focus();
}

async function connSave() {
  let payload;
  try { payload = connPayload(); } catch (e) { connShowFormResult('bad', escapeHtml(e.message)); return; }
  const btn = document.getElementById('conn-save-btn');
  if (btn) btn.disabled = true;
  connShowFormResult('run', '<span class="miao-test-run">正在保存连接…</span>');
  let res;
  try { res = await apiSend('POST', '/api/tools/hana/conns', payload); }
  catch (e) { res = { success: false, error: String((e && e.message) || e) }; }
  finally { if (btn) btn.disabled = false; }
  if (!res || res.success === false) {
    const msg = (res && (res.error || res.message)) || '保存失败';
    connShowFormResult('bad', escapeHtml(msg));
    toast(msg);
    return;
  }
  const wasNew = !CONN_EDIT_ID;
  toast(wasNew ? '已保存连接配置' : '已更新连接配置');
  CONN_EDIT_ID = res.data?.id || CONN_EDIT_ID;
  if (CONN_EDIT_ID) connSetType(CONN_EDIT_ID, res.data?.type || payload.type);
  connFillForm(res.data || {});
  if (CONN_EDIT_ID) CONN_EDIT_ID = res.data?.id || CONN_EDIT_ID;
  connShowFormResult('ok', wasNew ? '连接已保存，可在列表中直接连接或测试。' : '连接修改已保存。');
  await connSync();
}

async function connDelete(id) {
  if (!confirm('删除这条连接配置？')) return;
  try { await apiSend('DELETE', '/api/tools/hana/conns/' + encodeURIComponent(id)); } catch (e) { /* 忽略 */ }
  if (CONN_EDIT_ID === id) connReset();
  connDeleteType(id);
  try { if (localStorage.getItem(CONN_ACTIVE_KEY) === id) localStorage.removeItem(CONN_ACTIVE_KEY); } catch (e) {}
  toast('已删除该连接配置');
  await connSync();
}

async function connTestRow(id) {
  const row = document.querySelector(`.conn-row[data-conn-id="${CSS.escape(id)}"] [data-conn-result]`);
  if (row) { row.className = 'conn-row-result'; row.innerHTML = '<span class="miao-test-run">正在连接…</span>'; }
  let res;
  try { res = await apiSend('POST', '/api/tools/hana/test', { id }); }
  catch (e) { res = { success: false, error: String((e && e.message) || e) }; }
  if (!row) return;
  if (!res || res.success === false) {
    row.className = 'conn-row-result bad';
    row.innerHTML = `<span class="miao-test-bad">连接失败：${escapeHtml((res && (res.error || res.message)) || '本地服务未响应')}</span>`;
    return;
  }
  row.className = 'conn-row-result ' + (res.data?.ok ? 'ok' : 'bad');
  row.innerHTML = connTestHtml(res.data || {});
}

function connUse(id) {
  const c = CONN_ITEMS.find(x => x.id === id);
  if (!c) return toast('没有找到这条连接');
  try {
    localStorage.setItem(CONN_ACTIVE_KEY, id);
    sessionStorage.setItem(CONN_CONNECT_REQUEST, id);
  } catch (e) {}
  if (typeof openTools === 'function') openTools('hana');
  else toast('请从左侧「工具 → SAP HANA 租户数据库」打开查询页');
}
