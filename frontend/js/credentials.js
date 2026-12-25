/* =========================================================
   凭证管理：本地保存 名称 / App ID / App Secret
   - 复制凭证使用可移植格式，任意浏览器、任意页面均可检测并导入；
     不限制来源页面，也不因本机已有相同 ID 而拦截。
   ========================================================= */

const CRED_STORE_KEY = "platform.credentials.v1";
const CRED_PAGE_KEY = "platform.credentials.page";
const CRED_KEY_STORE = "platform.credentials.key";
const CRED_MARK = "__platform_credential";

// ----- 旧版剪贴板加密载荷兼容 -----
// 新复制内容使用可移植格式；这里仅用于读取旧版本生成的加密载荷。

function credB64(buf) {
  const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s);
}

function credUnb64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** 本机密钥：首用生成 32 字节随机密钥并存在 localStorage，同浏览器所有页面共享。 */
function credRawKey() {
  let k = localStorage.getItem(CRED_KEY_STORE);
  if (!k) {
    const bytes = new Uint8Array(32);
    (window.crypto || {}).getRandomValues
      ? window.crypto.getRandomValues(bytes)
      : bytes.set(Array.from({ length: 32 }, () => Math.floor(Math.random() * 256)));
    k = credB64(bytes);
    localStorage.setItem(CRED_KEY_STORE, k);
  }
  return k;
}

async function credAesKey() {
  return window.crypto.subtle.importKey(
    "raw", credUnb64(credRawKey()), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]
  );
}

/** 非安全上下文（crypto.subtle 不可用）时的降级混淆，避免明文落到剪贴板。 */
function credXor(text, decoding) {
  const kb = credUnb64(credRawKey());
  const bytes = decoding ? credUnb64(text) : new TextEncoder().encode(text);
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] ^ kb[i % kb.length];
  return decoding ? new TextDecoder().decode(out) : credB64(out);
}

/** 加密一个对象 → { alg, data }，data 形如 "base64(iv).base64(密文)"。 */
async function credEncrypt(obj) {
  const json = JSON.stringify(obj);
  if (!window.crypto || !window.crypto.subtle) {
    return { alg: "XOR-B64", data: credXor(json) };
  }
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const ct = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, await credAesKey(), new TextEncoder().encode(json)
  );
  return { alg: "AES-GCM-256", data: credB64(iv) + "." + credB64(ct) };
}

/** 解密 payload → { name, appId, appSecret }；密钥不匹配会抛错。 */
async function credDecrypt(p) {
  if (p.alg === "XOR-B64") {
    return JSON.parse(credXor(p.data, true));
  }
  const [ivB64, ctB64] = String(p.data).split(".");
  if (!ivB64 || !ctB64) throw new Error("bad payload");
  const plain = await window.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: credUnb64(ivB64) }, await credAesKey(), credUnb64(ctB64)
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

/** 当前页面（标签页）的实例 id：sessionStorage 级，刷新保留、换标签页变化。 */
function credPageId() {
  let id = sessionStorage.getItem(CRED_PAGE_KEY);
  if (!id) {
    id = "page-" + (crypto && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
      : Math.random().toString(16).slice(2, 12));
    sessionStorage.setItem(CRED_PAGE_KEY, id);
  }
  return id;
}


/** 用户身份授权结果（uat）也只放内存，key 为凭证 id。 */
const credAuth = new Map();
const credAuthPending = new Map();

/** 后端同步过来的凭证列表：只有名称/AppID/时间与「是否已存密钥」，没有明文。 */
let CRED_ITEMS = [];
let CRED_DIR = "";
/** 后端读盘诊断：没有凭证时用它说清楚是「没文件」「0 条」还是「解不开」。 */
let CRED_DIAG = {};
let CRED_RECOVERED_TOLD = false;

function credAll() {
  return CRED_ITEMS.map((x) => ({
    id: x.id, name: x.name, appId: x.appId, createdAt: x.createdAt, hasSecret: !!x.hasSecret,
    kind: x.kind || "app", tokenType: x.tokenType || "", hasToken: !!x.hasToken,
    expireAt: x.expireAt || 0, expired: !!x.expired,
  }));
}

/** 从后端拉凭证（后端读 data/ 下的加密文件并解密到内存）。 */
async function credSync() {
  let r = null;
  try { r = await apiGet("/api/credentials"); } catch (e) { r = null; }
  if (!r || !r.success) return false;
  const d = r.data || {};
  CRED_ITEMS = (d.items || []).slice();
  CRED_DIR = d.dir || "";
  CRED_DIAG = d.diag || {};
  // 从旧目录捞回凭证时只说一次，免得每次刷新都弹
  if (CRED_DIAG.recovered && !CRED_RECOVERED_TOLD) {
    CRED_RECOVERED_TOLD = true;
    toast(CRED_DIAG.hint || "已从旧目录恢复凭证", 5000);
  }
  return true;
}

/** 老版本把凭证存在 localStorage：首次启动迁到后端（不含密钥），并清掉本地副本。 */
async function credMigrateLocal() {
  let legacy = [];
  try {
    const v = JSON.parse(localStorage.getItem(CRED_STORE_KEY) || "[]");
    legacy = Array.isArray(v) ? v : [];
  } catch (e) { legacy = []; }
  if (!legacy.length) return;
  if (!CRED_ITEMS.length) {
    let allOk = true;
    for (const x of legacy) {
      if (!x || !x.appId) { allOk = false; continue; }
      try {
        const r = await apiPost("/api/credentials", {
          name: x.name || "", appId: x.appId, appSecret: x.appSecret || "",
        });
        if (!r || !r.success) allOk = false;
      } catch (e) { allOk = false; }
    }
    await credSync();
    // 接口查询或保存失败时保留旧数据，网络恢复后还能继续迁移。
    if (!allOk) return;
  }
  localStorage.removeItem(CRED_STORE_KEY);
}

/** 兼容旧调用：凭证改由后端加密落盘，前端不再写 localStorage。 */
function credSave() { /* no-op */ }

/** 密钥是否已在本页内存里（刷新后为 false）。 */
/** 通知其他视图（应用审计、文件查看的身份条）同步当前凭证状态。 */
function credNotifyChanged() {
  try { window.dispatchEvent(new CustomEvent("platform-credentials-changed")); } catch (e) { /* 忽略 */ }
}

function credHasSecret(id) {
  const c = CRED_ITEMS.find((x) => x.id === id);
  return !!(c && c.hasSecret);
}

/** 补填/更新密钥：加密保存在本机 data 目录，后端内存里解密使用。 */
async function credFillSecret(id) {
  const c = credAll().find((x) => x.id === id);
  if (!c) return;
  const v = prompt(`请输入「${c.name || c.appId}」的 App Secret\n（加密保存在本机 data 目录，只由后端在内存里解密使用）`);
  if (v == null) return;
  const secret = String(v).trim();
  if (!secret) return;
  let r = null;
  try { r = await apiSend("PUT", `/api/credentials/${encodeURIComponent(id)}/secret`, { appSecret: secret }); } catch (e) { r = null; }
  if (!r || !r.success) { toast((r && r.message) || "保存密钥失败"); return; }
  await credSync();
  credRenderList();
  credNotifyChanged();
  toast("密钥已加密保存，点「连接」建立长连接");
}

/** 修改显示名称；App ID、密钥和凭证 ID 保持不变，现有多维表格绑定不受影响。 */
function credRename(id) {
  const c = credAll().find((x) => x.id === id);
  if (!c) return;
  openModal("编辑凭证名称", `
    <div class="cred-field">
      <label>凭证名称</label>
      <input id="cred-rename-input" maxlength="40" value="${escapeHtml(c.name || "")}"
        placeholder="请输入凭证名称" onkeydown="if(event.key==='Enter')credRenameSave('${c.id}')" />
      <div class="cred-muted" style="margin-top:8px;">App ID：${escapeHtml(c.appId)}</div>
    </div>
    <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:18px;">
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="credRenameSave('${c.id}')">保存</button>
    </div>`);
  setTimeout(() => {
    const input = document.getElementById("cred-rename-input");
    if (input) { input.focus(); input.select(); }
  }, 0);
}

async function credRenameSave(id) {
  const input = document.getElementById("cred-rename-input");
  const name = input ? input.value.trim() : "";
  if (!name) return toast("凭证名称不能为空");
  let r = null;
  try {
    r = await apiSend("PUT", `/api/credentials/${encodeURIComponent(id)}/name`, { name });
  } catch (e) {
    return toast("保存失败：" + String((e && e.message) || e));
  }
  if (!r || !r.success) return toast((r && r.message) || "保存凭证名称失败");
  await credSync();
  closeModal();
  credRenderList();
  credNotifyChanged();
  credWsRefresh(true);
  toast("凭证名称已更新");
}

function credNewId() {
  return "cred-" + (crypto && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
    : Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
}

function credFmt(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ----- 视图 -----

async function openCredentials() {
  view = "credentials";
  currentModule = null;
  document.getElementById("content").classList.remove("audit-mode");
  document.getElementById("content").classList.remove("log-mode");
  document.getElementById("content").classList.remove("authz-mode");
  if (typeof navSetPath === "function") navSetPath("credentials");
  renderSideNav();
  renderTopCredentials();
  if (!CRED_ITEMS.length) {
    const ok = await credSync();
    if (ok) await credMigrateLocal();
  }
  document.getElementById("content").innerHTML = `
    <div class="cred-page">
      <div class="cred-oauth-help" role="note"><strong>用户授权与自动续期</strong><span>应用管理员需在开发者后台的「权限管理 → API权限」开通 offline_access（持续访问已授权的数据）并发布生效。授权页提示20027表示所选应用尚未开通所请求的权限，刷新不能修复；若安全设置中有刷新 user_access_token 开关，也需开启后发布。已有后台授权会自动复用，不需重复授权。</span></div>
      <div class="cred-card">
        <div class="cred-card-head">
          <span class="cc-title">＋ 新增凭证</span>
          <span class="cc-sub">名称手动填写；凭证加密保存在本机 data 目录，密钥只在后端内存里解密使用</span>
        </div>
        <div class="cred-form">
          <div class="cred-field">
            <label>凭证名称</label>
            <input id="cred-name" placeholder="例如：飞鹰服务应用" maxlength="40" />
          </div>
          <div class="cred-field">
            <label>App ID</label>
            <input id="cred-appid" placeholder="cli_xxx" />
          </div>
          <div class="cred-field">
            <label>App Secret</label>
            <input id="cred-secret" type="password" placeholder="应用密钥" />
          </div>
          <button class="btn btn-primary cred-add-btn" id="cred-add-btn" onclick="credAdd()">添加</button>
        </div>
      </div>

      <div class="cred-card">
        <div class="cred-card-head">
          <span class="cc-title">＋ Token 凭证</span>
        </div>
        <div class="cred-form">
          <div class="cred-field">
            <label>凭证名称</label>
            <input id="ctk-name" placeholder="例如：测试应用 TAT" maxlength="40" />
          </div>
          <div class="cred-field">
            <label>App ID</label>
            <input id="ctk-appid" placeholder="cli_xxx" />
          </div>
          <div class="cred-field cred-field-sm">
            <label>类型</label>
            <select id="ctk-kind">
              <option value="tat">TAT · tenant_access_token</option>
              <option value="uat">UAT · user_access_token</option>
            </select>
          </div>
          <div class="cred-field cred-field-lg">
            <label>Token</label>
            <input id="ctk-token" placeholder="t-xxx / u-xxx" />
          </div>
          <div class="cred-field cred-field-sm">
            <label>过期时间</label>
            <input id="ctk-expire" type="datetime-local" />
          </div>
          <button class="tool-btn cred-clip-btn" onclick="credFillTokenForm()">从剪贴板填充</button>
          <button class="btn btn-primary cred-add-btn" onclick="credAddToken()">添加</button>
        </div>
      </div>

      <div class="cred-card">
        <div class="cred-card-head">
          <span class="cc-title">已保存凭证 <span class="cc-count" id="cred-count"></span>
            <span class="cc-ws-total" id="cred-ws-total"></span></span>
        </div>
        <div class="cred-detect" id="cred-detect" style="display:none">
          <span class="cd-icon">🔔</span>
          <span class="cd-text">
            检测到您有凭证可以添加：<b id="cred-detect-name"></b>
            <span class="cd-id" id="cred-detect-id"></span>
          </span>
          <button class="btn btn-primary cd-add" onclick="credApplyDetected()">一键添加</button>
          <button class="tool-btn" onclick="credIgnoreDetected()">忽略</button>
        </div>
        <div id="cred-list"></div>
      </div>
    </div>`;
  credRenderList();
  credSyncSessions();
  credCheckClipboard();
  credWsStartPoll();
}

function renderTopCredentials() {
  document.getElementById("main-top").innerHTML = `
    <div class="crumb">
      <span class="link" onclick="switchSquare()">工作台</span>
      <span class="sep">›</span>
      <span class="current">🔑 凭证管理</span>
    </div>
    <div class="top-actions">
      <button class="icon-btn" title="通知" onclick="toast('暂无新通知')">🔔</button>
    </div>`;
  document.getElementById("title-page").innerText = "凭证管理";
}

function credRenderList() {
  const box = document.getElementById("cred-list");
  if (!box) return;
  const list = credAll();
  const cnt = document.getElementById("cred-count");
  if (cnt) cnt.innerText = list.length ? `（${list.length}）` : "";
  if (!list.length) {
    const d = CRED_DIAG || {};
    const hint = d.hint ? escapeHtml(d.hint) : "还没有凭证，先在上方添加一条";
    const root = d.dataRoot
      ? `<div class="cred-empty-sub">数据目录：${escapeHtml(d.dataRoot)}</div>` : "";
    const found = (d.stores || []).length
      ? `<div class="cred-empty-sub">找到的凭证文件：${(d.stores || [])
          .map((x) => `${escapeHtml(x.path)}（${x.items} 条）`).join("；")}</div>` : "";
    const keys = (d.keys || []).length
      ? `<div class="cred-empty-sub">找到的密钥文件：${(d.keys || [])
          .map((x) => escapeHtml(x)).join("；")}</div>` : "";
    box.innerHTML = `<div class="cred-empty">${hint}${root}${found}${keys}</div>`;
    return;
  }
  let html = `<div class="cred-table">
    <div class="cred-row cred-head">
      <span>名称</span><span>App ID</span><span>App Secret</span><span>创建时间</span><span>用户身份</span><span>WebSocket</span><span>操作</span>
    </div>`;
  for (const c of list) {
    if (c.tokenType) {
      html += `<div class="cred-row" data-cred-id="${c.id}">
        <span class="cred-name">${escapeHtml(c.name || "未命名凭证")}
          <span class="cred-tag ${c.tokenType}">${c.tokenType.toUpperCase()}</span></span>
        <span class="cred-mono">${escapeHtml(c.appId)}</span>
        <span class="cred-mono cred-secret-cell">********
          <span class="cred-secret-ok">已加密保存</span>
        </span>
        <span class="cred-muted">${credFmt(c.createdAt)}</span>
        <span class="cred-muted">${credExpireHtml(c)}</span>
        <span class="cred-muted">—</span>
        <span class="cred-acts">
          <button class="tool-btn" onclick="credRename('${c.id}')">改名</button>
          <button class="tool-btn" onclick="credCopy('${c.id}')">复制</button>
          <button class="tool-btn cred-del" onclick="credDelete('${c.id}')">删除</button>
        </span>
      </div>`;
      continue;
    }
    const secret = "********";
    html += `<div class="cred-row" data-cred-id="${c.id}">
      <span class="cred-name">${escapeHtml(c.name || "未命名凭证")}</span>
      <span class="cred-mono">${escapeHtml(c.appId)}</span>
      <span class="cred-mono cred-secret-cell">${secret}
        ${credHasSecret(c.id)
          ? `<span class="cred-secret-ok">已加密保存</span>`
          : `<button class="cred-fill" onclick="credFillSecret('${c.id}')">填写密钥</button>`}
      </span>
      <span class="cred-muted">${credFmt(c.createdAt)}</span>
      <span class="cred-auth-cell">${credAuthCell(c.id)}</span>
      <span class="cred-ws-cell">${credWsCellHtml(c)}</span>
      <span class="cred-acts">
        ${credWsBtnHtml(c)}
        ${credPushBtnHtml(c)}
        <button class="tool-btn" onclick="credRename('${c.id}')">改名</button>
        <button class="tool-btn" onclick="credCopy('${c.id}')">复制</button>
        <button class="tool-btn cred-del" onclick="credDelete('${c.id}')">删除</button>
      </span>
    </div>`;
  }
  box.innerHTML = html + `</div>`;
}

// ----- 飞书长连接（WebSocket） -----
// 长连接由 Rust 后端持有（关掉页面也不断），这里只负责展示连接数与断开。

const credWs = new Map(); // appId -> { state, count, message, ... }
let credWsPollTimer = null;
let credWsSig = "";

function credWsFor(c) {
  return credWs.get(c.appId) || null;
}

/** WebSocket 列：一个应用只有一条连接，直接显示当前状态。 */
function credWsCellHtml(c) {
  const s = credWsFor(c);
  const st = s ? s.state : "";
  const count = s ? s.count || 0 : 0;
  const online = s && typeof s.online === "number" ? s.online : null;
  const dup = online !== null && online > 1;
  const ok = st === "connected";
  const busy = st === "connecting" || st === "reconnecting";
  const failed = st === "failed";
  const cls = dup ? "err" : ok ? "on" : busy ? "warn" : failed ? "err" : "off";
  const stateText = ok
    ? "已连接"
    : busy
      ? (st === "reconnecting" ? "重连中" : "连接中")
      : failed
        ? "连接失败"
        : "未连接";
  // 状态 + 飞书侧在线条数（每个应用最多一条，多于一条就是有别的客户端也在连）
  const label = online === null ? stateText : `${stateText} · 在线 ${online}`;
  const tip = dup
    ? (ok
        ? `飞书侧共 ${online} 条长连接，平台只持有其中 1 条`
        : `飞书侧已经有 ${online} 条长连接（可能在别的设备或别的程序上），本机没连`)
    : s && s.message
      ? `${stateText}：${s.message}`
      : online !== null && online > 0 && !ok
        ? `飞书侧有 ${online} 条长连接，本机没连`
        : "";
  return `<span class="cred-ws ${cls}"${tip ? ` title="${escapeHtml(tip)}"` : ""}><i></i>${label}</span>`;
}

function credWsBtnHtml(c) {
  const s = credWsFor(c);
  // 同一个 App ID 下存了多条凭证时，飞书侧只有一条长连接：
  // 只让「持有连接的那条」显示连接/断开，其余行显示「共用连接」，避免点第二条却动了第一条。
  const twins = credAll().filter((x) => x.appId === c.appId);
  if (twins.length > 1) {
    const holder = s && s.credId ? s.credId : "";
    const owner = twins.find((x) => x.id === holder) || twins[0];
    if (owner && owner.id !== c.id) {
      return `<button class="tool-btn" disabled title="同一个 App ID 只允许一条长连接，请到第一条同名凭证上连接/断开">共用连接</button>`;
    }
  }
  const active = s && (s.state === "connected" || s.state === "connecting" || s.state === "reconnecting");
  return active
    ? `<button class="tool-btn cred-ws-off" onclick="credWsDisconnect('${c.id}')">断开</button>`
    : `<button class="tool-btn" onclick="credWsConnect('${c.id}')">连接</button>`;
}

// ----- 内容分发（事件 HTTP 推送） -----
// 长连接收到的事件，按「事件类型 + 自定义地址」的规则再 POST 一份出去。

let credPushApp = "";

function credPushBtnHtml(c) {
  return `<button class="tool-btn" onclick="credPushOpen('${c.id}')">内容分发</button>`;
}

async function credPushOpen(id) {
  const c = credAll().find((x) => x.id === id);
  if (!c) return;
  credPushApp = c.appId;
  openModal(`内容分发 · ${c.name || c.appId}`, `<div id="push-body" class="push-body"><div class="push-empty">加载中…</div></div>`);
  const modal = document.querySelector(".modal");
  if (modal) modal.classList.add("modal-wide");
  await credPushRender();
}

async function credPushRender() {
  const box = document.getElementById("push-body");
  if (!box || !credPushApp) return;
  let res;
  try {
    res = await apiGet(`/api/push/rules?appId=${encodeURIComponent(credPushApp)}`);
  } catch (e) {
    box.innerHTML = `<div class="push-empty">读取失败：${escapeHtml(String((e && e.message) || e))}</div>`;
    return;
  }
  const d = (res && res.data) || {};
  const events = d.events || [];
  const items = d.items || [];
  const opts = events
    .map((e) => `<option value="${escapeHtml(e.key)}">${escapeHtml(e.name)}</option>`)
    .join("");
  const list = items.length
    ? `<div class="push-list">${items.map(credPushRow).join("")}</div>`
    : `<div class="push-empty">还没有分发规则。选一个事件、填一个地址，事件到达时就会 POST 一份过去。</div>`;
  box.innerHTML = `
    <div class="push-form">
      <select id="push-event" class="push-select">${opts}</select>
      <input id="push-url" class="push-input" placeholder="https://example.com/hooks/feishu"
        onkeydown="if (event.key === 'Enter') credPushAdd()" />
      <button class="btn btn-primary" onclick="credPushAdd()">添加</button>
    </div>
    ${list}`;
}

function credPushRow(r) {
  return `<div class="push-row">
    <div class="push-ev">
      <span class="push-ev-name">${escapeHtml(r.eventName || r.eventKey)}</span>
      <span class="push-ev-key">${escapeHtml(r.eventKey)}</span>
    </div>
    <div class="push-url-cell" title="${escapeHtml(r.url)}">${escapeHtml(r.url)}</div>
    <label class="push-switch">
      <input type="checkbox" ${r.enabled ? "checked" : ""} onchange="credPushToggle('${r.id}', this.checked)" />
      <i></i>
    </label>
    <button class="tool-btn push-del" onclick="credPushDel('${r.id}')">删除</button>
  </div>`;
}

async function credPushAdd() {
  if (!credPushApp) return;
  const ev = (document.getElementById("push-event") || {}).value || "";
  const url = ((document.getElementById("push-url") || {}).value || "").trim();
  if (!ev) return toast("请选择事件");
  if (!/^https?:\/\//i.test(url)) return toast("推送地址要以 http:// 或 https:// 开头");
  let res;
  try {
    res = await apiSend("POST", "/api/push/rules", { appId: credPushApp, eventKey: ev, url, enabled: true });
  } catch (e) {
    return toast("保存失败：" + String((e && e.message) || e));
  }
  if (!res || res.success === false) return toast((res && res.error) || "保存失败");
  toast("已添加分发规则");
  credPushRender();
}

async function credPushToggle(id, enabled) {
  let res;
  try {
    res = await apiSend("POST", `/api/push/rules/${encodeURIComponent(id)}/toggle`, { enabled });
  } catch (e) { /* 忽略 */ }
  if (res && res.success === false) toast(res.error || "操作失败");
}

async function credPushDel(id) {
  if (!confirm("删除这条分发规则？")) return;
  try { await apiSend("DELETE", `/api/push/rules/${encodeURIComponent(id)}`); } catch (e) { /* 忽略 */ }
  toast("已删除该规则");
  credPushRender();
}

async function credWsRefresh(force) {
  let res;
  try { res = await apiGet("/api/ws/status"); } catch (e) { return; }
  const d = (res && res.data) || {};
  const items = d.items || [];
  credWs.clear();
  for (const it of items) credWs.set(it.appId, it);
  const totalEl = document.getElementById("cred-ws-total");
  // 全站长连接总数（每个应用最多一条）
  if (totalEl) totalEl.innerText = `· 已建立长连接 ${d.total || 0} 条`;
  const sig = JSON.stringify(items);
  if (!force && sig === credWsSig) return;
  credWsSig = sig;
  if (document.getElementById("cred-list")) credRenderList();
}

function credWsStartPoll() {
  if (credWsPollTimer) clearInterval(credWsPollTimer);
  credWsRefresh(true);
  credWsPollTimer = setInterval(() => {
    if (!document.getElementById("cred-list")) {
      clearInterval(credWsPollTimer);
      credWsPollTimer = null;
      return;
    }
    credWsRefresh(false);
  }, 3000);
}

async function credWsConnect(id, force) {
  const c = credAll().find((x) => x.id === id);
  if (!c) {
    // 以前这里直接 return，点按钮完全没有反应；现在提示并重新拉一次列表
    toast("没找到这条凭证（列表可能已更新），正在刷新…");
    await credSync();
    credRenderList();
    credNotifyChanged();
    return;
  }
  if (!credHasSecret(id)) { toast("这条凭证还没保存密钥，请先填写密钥再连接"); return; }
  const r = await apiPost("/api/ws/connect", {
    appId: c.appId, name: c.name || "", credId: c.id, force: !!force,
  });
  if (!r || !r.success) {
    const msg = (r && r.message) || "连接失败";
    // 飞书侧还有实例占着这条凭证：先让用户去那边断开，确需接管再确认一次
    if (!force && msg.indexOf("强制连接") >= 0) {
      const text = msg.replace(/；确需接管可点「强制连接」$/, "");
      openModal("该凭证已有连接在线", `
        <div style="font-size:13px;line-height:1.8;color:#1f2329;">${escapeHtml(text)}</div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:18px;">
          <button class="btn btn-light" onclick="closeModal()">知道了</button>
          <button class="btn btn-primary" onclick="closeModal();credWsConnect('${escapeHtml(id)}', true)">强制连接</button>
        </div>`);
      return;
    }
    toast(msg, 4000);
    return;
  }
  toast("正在建立飞书长连接…");
  setTimeout(() => credWsRefresh(true), 800);
}

async function credWsDisconnect(id) {
  const c = credAll().find((x) => x.id === id);
  if (!c) return;
  await apiPost("/api/ws/disconnect", { appId: c.appId });
  toast("已断开该凭证的长连接");
  setTimeout(() => credWsRefresh(true), 400);
}

// ----- 增删改 -----

async function credAdd() {
  const nameEl = document.getElementById("cred-name");
  const idEl = document.getElementById("cred-appid");
  const secEl = document.getElementById("cred-secret");
  const btn = document.getElementById("cred-add-btn");
  const name = (nameEl.value || "").trim();
  const appId = (idEl.value || "").trim();
  const secret = (secEl.value || "").trim();
  if (!name) { toast("请填写凭证名称"); nameEl.focus(); return; }
  if (!appId) { toast("请填写 App ID"); idEl.focus(); return; }
  if (!secret) { toast("请填写 App Secret"); secEl.focus(); return; }

  btn.disabled = true;
  btn.textContent = "添加中…";
  let r = null;
  try {
    r = await apiPost("/api/credentials", { name, appId, appSecret: secret });
  } catch (e) {
    toast("保存凭证失败：" + String((e && e.message) || e));
  } finally {
    btn.disabled = false;
    btn.textContent = "添加";
  }
  if (!r || !r.success) { toast((r && r.message) || "保存凭证失败"); return; }
  await credSync();
  const savedName = (r.data && r.data.name) || name || appId;
  nameEl.value = "";
  idEl.value = "";
  secEl.value = "";
  credRenderList();
  credNotifyChanged();
  // 添加完立刻查一次飞书侧长连接数（每个凭证一条），不等下一轮轮询
  await credWsRefresh(true);
  toast(`已加密保存「${savedName}」，点「连接」建立长连接`);
}

async function credDelete(id) {
  const c = credAll().find((x) => x.id === id);
  if (!c) return;
  if (!confirm(`确定删除凭证「${c.name || c.appId}」？删除后不可恢复。`)) return;
  credAuth.delete(id);
  try { await apiSend("DELETE", `/api/credentials/${encodeURIComponent(id)}`); } catch (e) { /* 忽略 */ }
  await credSync(); // 后端删除时顺带断开该应用的长连接
  credNotifyChanged();
  credRenderList();
  toast("已删除该凭证");
}

/** 该凭证当前的用户授权状态（内存里，刷新即失效）。 */
function credAuthState(id) {
  const a = credAuth.get(id);
  if (!a) return null;
  if (a.expiresAt && a.expiresAt <= Date.now()) {
    credAuth.delete(id);
    return null;
  }
  return a;
}

/** 从后端进程内存同步授权：页面刷新、其他页面刚授权完都能对上。 */
async function credSyncSessions() {
  try {
    const r = await apiGet("/api/auth/oauth/sessions");
    const list = (r && r.success && r.data && r.data.sessions) || [];
    const byApp = new Map();
    list.forEach((x) => { if (x && x.app_id) byApp.set(x.app_id, x); });
    let changed = false;
    credAll().forEach((c) => {
      const s = byApp.get(c.appId);
      if (!s) return;
      const prev = credAuth.get(c.id);
      const next = {
        uat: (prev && prev.uat) || "",
        name: s.name || "",
        state: s.state || "",
        autoRefresh: !!s.auto_refresh,
        expiresAt: Date.now() + (s.expires_in || 0) * 1000,
      };
      if (prev && prev.state === next.state) return;
      credAuth.set(c.id, next);
      changed = true;
    });
    if (changed) credRenderList();
  } catch (e) { /* 服务未启动时忽略 */ }
}

function credAuthCell(id) {
  const a = credAuthState(id);
  if (a) {
    return `<span class="cred-auth on">● ${escapeHtml(a.name || "已授权")}</span>
      ${a.autoRefresh ? '<span class="cred-auth-auto">自动续期</span>' : ""}
      <button class="tool-btn cred-auth-exit" onclick="credRevoke('${id}')">退出</button>`;
  }
  const pending = credAuthPending.has(id);
  return `<button class="tool-btn cred-auth-btn" onclick="credAuthorize('${id}')" ${pending ? "disabled" : ""}>${pending ? "授权中…" : "👤 用户授权"}</button>${pending?`<button class="tool-btn" onclick="credCancelAuth('${id}')">取消/重试</button><small class="cred-auth-hint">提示20027？先开通offline_access并发布，再重试。</small>`:''}`;
}

/** 点「用户授权」：用该凭证发起飞书 OAuth，回跳 http://127.0.0.1:8899。 */
async function credAuthorize(id) {
  if(credAuthPending.has(id))return;
  if(credAuthState(id)){toast('已有用户授权，直接复用后台授权，无需重复授权');return;}
  const c = credAll().find((x) => x.id === id);
  if (!c) return;
  if (!c.appId) { toast("该凭证缺少 App ID，无法发起授权"); return; }
  if (!credHasSecret(id)) {
    toast("请先填写该凭证的 App Secret，再发起用户授权");
    credFillSecret(id);
    return;
  }
  try {
    const res = await apiPost("/api/auth/oauth/start", { app_id: c.appId,cred_id:c.id,scopes:['offline_access'] });
    if (!res.success) { toast(res.message || "发起授权失败"); return; }
    const state = res.data.state;
    const authorizeUrl=credNormalizeAuthorizationUrl(res.data.url);
    credAuthPending.set(id, state);
    credRenderList();
    window.open(authorizeUrl, "_blank", "width=520,height=700");
    toast("已打开授权页，请在新窗口完成登录授权");
    credPollAuth(id, state);
  } catch (e) {
    toast("发起授权失败：本地服务未响应");
  }
}

function credNormalizeAuthorizationUrl(raw){const u=new URL(raw);if(u.protocol!=='https:'||!['accounts.feishu.cn','accounts.larksuite.com'].includes(u.hostname)||u.pathname!=='/open-apis/authen/v1/authorize')throw Error('授权地址不受支持');u.searchParams.set('response_type','code');return u.href;}
async function credCancelAuth(id){const state=credAuthPending.get(id);clearInterval(window.__credAuthPolls?.[id]);credAuthPending.delete(id);credRenderList();if(state){try{await apiPost('/api/auth/oauth/cancel',{state});}catch{}}toast('已结束等待，已有用户授权未撤销。若提示20027，请开通offline_access并发布后再点击用户授权。',6000);}

function credPollAuth(id, state) {
  if (!window.__credAuthPolls) window.__credAuthPolls = {};
  clearInterval(window.__credAuthPolls[id]);
  let tries = 0,inflight=false;
  window.__credAuthPolls[id] = setInterval(async () => {
    if(credAuthPending.get(id)!==state){clearInterval(window.__credAuthPolls[id]);return;}
    if(inflight)return;
    tries += 1;
    if (tries > 60) {
      clearInterval(window.__credAuthPolls[id]);
      credAuthPending.delete(id);
      credRenderList();
      toast('授权等待已超时。若授权页提示20027，请先开通所需权限并发布后重试。',6000);
      return;
    }
    inflight=true;
    try {
      const r = await apiGet(`/api/auth/oauth/result?state=${encodeURIComponent(state)}`);
      if(credAuthPending.get(id)!==state)return;
      const d = r && r.success ? r.data : null;
      if (!d) return;
      if (d.status === "ok") {
        clearInterval(window.__credAuthPolls[id]);
        credAuthPending.delete(id);
        credAuth.set(id, {
          uat: d.user_access_token,
          name: d.name || "",
          autoRefresh: !!d.auto_refresh,
          expiresAt: Date.now() + (d.expires_in || 0) * 1000,
          state,
        });
        credRenderList();
        credNotifyChanged();
        if (typeof idHydrateAll === "function") idHydrateAll();
        toast(d.auto_refresh
          ? `已授权：${d.name || "当前用户"}（已存到本地，会自动续期）`
          : `已授权：${d.name || "当前用户"}（未返回续期凭证，按服务器有效期使用；自动续期需开通offline_access并发布）`);
      } else if (d.status === "none") {
        clearInterval(window.__credAuthPolls[id]);
        credAuthPending.delete(id);
        credRenderList();
      }
    } catch (e) { /* 轮询失败继续等 */ }finally{inflight=false;}
  }, 1500);
}

async function credRevoke(id) {
  const a = credAuth.get(id);
  credAuth.delete(id);
  const c = credAll().find((x) => x.id === id);
  const body = { state: a ? a.state || "" : "", app_id: c ? c.appId || "" : "" };
  if (body.state || body.app_id) {
    try { await apiPost("/api/auth/oauth/revoke", body); } catch (e) { /* 忽略 */ }
  }
  credRenderList();
  credNotifyChanged();
  toast("已退出该凭证的用户授权");
}

/** 复制凭证：使用可移植格式，不绑定浏览器、本机密钥或来源页面。 */
async function credCopy(id) {
  const c = credAll().find((x) => x.id === id);
  if (!c) return;
  if (c.tokenType) return credCopyToken(c);
  let rv = null;
  try { rv = await apiGet(`/api/credentials/${encodeURIComponent(id)}/reveal`); } catch (e) { rv = null; }
  const secret = (rv && rv.success && rv.data && rv.data.appSecret) || "";
  if (!secret) {
    toast("该凭证还没保存密钥，请先填写密钥再复制");
    credFillSecret(id);
    return;
  }
  const payload = {
    [CRED_MARK]: 1,
    id: c.id,
    page: credPageId(),
    ts: Date.now(),
    name: c.name,
    appId: c.appId,
    appSecret: secret,
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload));
    toast("已复制该凭证，可在任意浏览器的「凭证管理」检测并导入");
  } catch (e) {
    toast("复制失败：浏览器未授权剪贴板写入");
  }
}

/** Token 凭证的复制载荷：明文，交给别人粘贴即可导入。 */
const CRED_TOKEN_MARK = "__platform_token";

async function credCopyToken(c) {
  let rv = null;
  try { rv = await apiGet(`/api/credentials/${encodeURIComponent(c.id)}/reveal`); } catch (e) { rv = null; }
  const token = (rv && rv.success && rv.data && rv.data.token) || "";
  if (!token) { toast("这条凭证没有存 token"); return; }
  const payload = {
    [CRED_TOKEN_MARK]: 1,
    kind: c.tokenType,
    name: c.name || "",
    appId: c.appId,
    token,
    expireAt: c.expireAt || 0,
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload));
    toast("已复制该 Token 凭证，粘贴到别的电脑的凭证页即可导入");
  } catch (e) {
    toast("复制失败：浏览器未授权剪贴板写入");
  }
}

function credExpireHtml(c) {
  if (!c.expireAt) return `<span class="cred-exp-none">未设置</span>`;
  const d = new Date(c.expireAt);
  const pad = (n) => String(n).padStart(2, "0");
  const txt = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return c.expired
    ? `<span class="cred-exp bad">已过期 · ${txt}</span>`
    : `<span class="cred-exp ok">有效至 ${txt}</span>`;
}

function credFmtInputDate(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 添加一条直接录 token 的凭证（TAT / UAT）。 */
async function credAddToken() {
  const nameEl = document.getElementById("ctk-name");
  const idEl = document.getElementById("ctk-appid");
  const kindEl = document.getElementById("ctk-kind");
  const tokEl = document.getElementById("ctk-token");
  const expEl = document.getElementById("ctk-expire");
  const name = (nameEl.value || "").trim();
  const appId = (idEl.value || "").trim();
  const kind = kindEl.value;
  const token = (tokEl.value || "").trim();
  if (!appId) { toast("请填写 App ID"); idEl.focus(); return; }
  if (!token) { toast("请粘贴 Access Token"); tokEl.focus(); return; }
  const expireAt = expEl.value ? new Date(expEl.value).getTime() : 0;

  let r = null;
  try { r = await apiPost("/api/credentials", { name, appId, kind, token, expireAt }); } catch (e) { r = null; }
  if (!r || !r.success) { toast((r && r.message) || "保存凭证失败"); return; }
  await credSync();
  nameEl.value = "";
  idEl.value = "";
  tokEl.value = "";
  expEl.value = "";
  credRenderList();
  credNotifyChanged();
  const dup = r.data && r.data.duplicate;
  toast(dup ? "这条 token 凭证已经存在" : `已加密保存 ${kind.toUpperCase()} 凭证`);
}

/** 读剪贴板，把识别到的 token 凭证填进表单（不直接保存）。 */
async function credFillTokenForm() {
  if (!navigator.clipboard || !navigator.clipboard.readText) { toast("当前浏览器不支持读剪贴板"); return; }
  let text = "";
  try { text = await navigator.clipboard.readText(); } catch (e) { text = ""; }
  if (!text) { toast("读不到剪贴板内容"); return; }
  const p = credParse(text);
  if (!p || !(p.tokenCred || p.rawToken)) { toast("剪贴板里没有识别到 TAT / UAT"); return; }
  const nEl = document.getElementById("ctk-name");
  const iEl = document.getElementById("ctk-appid");
  const kEl = document.getElementById("ctk-kind");
  const tEl = document.getElementById("ctk-token");
  const eEl = document.getElementById("ctk-expire");
  if (nEl) nEl.value = p.name || "";
  if (iEl) iEl.value = p.appId || "";
  if (kEl) kEl.value = p.kind || "tat";
  if (tEl) tEl.value = p.token || "";
  if (eEl) eEl.value = p.expireAt ? credFmtInputDate(p.expireAt) : "";
  toast(p.rawToken ? "已填入 token，请补充凭证名称和 App ID" : "已填入 token 凭证，确认后点添加");
}

// ----- 跨页面检测 -----

let credPending = null;
let credInspectSeq = 0;
// 已导入或已忽略的剪贴板内容不再自动弹出；手动检测仍可重新导入。
let credSuppressedClipboard = "";

/** 解析剪贴板文本：v1 为可移植载荷，v2 仅兼容旧版浏览器本地加密载荷。 */
function credParse(text) {
  if (!text) return null;
  const t = String(text).trim();
  if (t.startsWith("{")) {
    try {
      const o = JSON.parse(t);
      if (o && o[CRED_TOKEN_MARK] === 1 && o.token) return { tokenCred: true, ...o };
      if (o && o[CRED_MARK] === 2 && o.data) return { v2: true, ...o };
      if (o && o[CRED_MARK] === 1 && (o.appId || o.appSecret)) return { v2: false, ...o };
    } catch (e) { /* 不是凭证 JSON */ }
    return null;
  }
  // 裸 token：飞书 tenant token 以 t- 开头、user token 以 u- 开头
  if (/^[tu]-[A-Za-z0-9_-]{20,}$/.test(t)) {
    return { rawToken: true, kind: t[0] === "t" ? "tat" : "uat", token: t };
  }
  return null;
}

async function credInspect(text, manual) {
  if (view !== "credentials") return;
  const seq = ++credInspectSeq;
  const raw = String(text || "").trim();
  if (manual === true) {
    credSuppressedClipboard = "";
  } else if (raw && raw === credSuppressedClipboard) {
    credHideDetect();
    return;
  }
  const p = credParse(raw);
  if (!p) {
    credHideDetect();
    if (manual === true) {
      toast(String(text || "").trim()
        ? "剪贴板内容不是可识别的凭证，请重新复制"
        : "剪贴板中没有文本内容，请重新复制");
    }
    return;
  }
  if (p.tokenCred || p.rawToken) {
    credPending = {
      tokenCred: true,
      raw,
      name: p.name || "",
      appId: p.appId || "",
      kind: p.kind === "uat" ? "uat" : "tat",
      token: p.token || "",
      expireAt: p.expireAt || 0,
    };
    if (manual !== true && credPending.appId && credAll().some((x) =>
      x.appId === credPending.appId && (x.tokenType || "tat") === credPending.kind
    )) {
      credHideDetect();
      return;
    }
    const bar = document.getElementById("cred-detect");
    const nameEl = document.getElementById("cred-detect-name");
    const idEl = document.getElementById("cred-detect-id");
    if (!bar || !nameEl) return;
    nameEl.innerText = credPending.name || credPending.appId || credPending.kind.toUpperCase();
    if (idEl) idEl.innerText = `（${credPending.kind.toUpperCase()}${credPending.appId ? " · " + credPending.appId : ""}）`;
    bar.style.display = "flex";
    return;
  }
  // 不限制来源页面或重复 ID：只要剪贴板内容可识别，就允许检测并导入。
  let info;
  if (p.v2) {
    try {
      info = await credDecrypt(p);
    } catch (e) {
      if (seq === credInspectSeq) {
        credHideDetect();
        // 旧版密文只认原浏览器 localStorage 中的密钥，跨浏览器无法还原。
        // 自动检测保持安静，避免残留剪贴板每 3 秒重复弹错；主动点击检测时再说明处理方法。
        if (manual === true) {
          toast("这是旧版加密凭证，请在原页面使用当前版本重新复制后再导入", 5000);
        }
      }
      return;
    }
  } else {
    info = { name: p.name, appId: p.appId, appSecret: p.appSecret };
  }
  if (seq !== credInspectSeq) return; // 已有更新的检测结果

  credPending = {
    id: p.id,
    page: p.page,
    ts: p.ts,
    raw,
    name: (info && info.name) || "",
    appId: (info && info.appId) || "",
    appSecret: (info && info.appSecret) || "",
  };
  if (manual !== true && credPending.appId && credAll().some((x) =>
    !x.tokenType && x.appId === credPending.appId
  )) {
    credHideDetect();
    return;
  }
  const bar = document.getElementById("cred-detect");
  const nameEl = document.getElementById("cred-detect-name");
  const idEl = document.getElementById("cred-detect-id");
  if (!bar || !nameEl) return;
  nameEl.innerText = credPending.name || credPending.appId || "未命名凭证";
  if (idEl) idEl.innerText = p.id ? `（ID ${p.id}）` : "";
  bar.style.display = "flex";
}

async function credCheckClipboard(manual) {
  if (view !== "credentials") return;
  if (!navigator.clipboard || !navigator.clipboard.readText) {
    if (manual === true) credOpenPasteFallback("当前浏览器不允许直接读取剪贴板");
    return;
  }
  let text = "";
  try {
    text = await navigator.clipboard.readText();
  } catch (e) {
    if (manual === true) credOpenPasteFallback("浏览器未授权读取剪贴板");
    return;
  }
  await credInspect(text, manual === true);
}

/** 剪贴板 API 不可用或被拒绝时，仍可直接粘贴导入，不受浏览器权限限制。 */
function credOpenPasteFallback(reason) {
  openModal("手动粘贴凭证", `
    <div style="font-size:13px;line-height:1.7;color:#646a73;margin-bottom:10px;">
      ${escapeHtml(reason || "无法直接读取剪贴板")}。请将已复制的凭证粘贴到下面，再点击“识别凭证”。
    </div>
    <textarea id="cred-paste-input" rows="7" style="width:100%;box-sizing:border-box;resize:vertical;padding:10px;border:1px solid #dee0e3;border-radius:6px;font:12px/1.5 monospace;" placeholder="在这里按 Ctrl+V 粘贴"></textarea>
    <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="credInspectPasted()">识别凭证</button>
    </div>`);
  setTimeout(() => {
    const input = document.getElementById("cred-paste-input");
    if (input) input.focus();
  }, 0);
}

async function credInspectPasted() {
  const input = document.getElementById("cred-paste-input");
  const text = input ? input.value : "";
  if (!String(text).trim()) { toast("请先粘贴凭证内容"); return; }
  closeModal();
  await credInspect(text, true);
}

function credHideDetect() {
  credPending = null;
  const bar = document.getElementById("cred-detect");
  if (bar) bar.style.display = "none";
}

function credIgnoreDetected() {
  if (credPending && credPending.raw) credSuppressedClipboard = credPending.raw;
  credHideDetect();
}

async function credApplyDetected() {
  if (!credPending) return;
  const p = credPending;
  if (p.tokenCred && !(p.appId || "").trim()) {
    // 裸 token 没有 App ID，只能先填进表单
    const nEl = document.getElementById("ctk-name");
    const iEl = document.getElementById("ctk-appid");
    const kEl = document.getElementById("ctk-kind");
    const tEl = document.getElementById("ctk-token");
    if (nEl) nEl.value = p.name || "";
    if (kEl) kEl.value = p.kind || "tat";
    if (tEl) tEl.value = p.token || "";
    credHideDetect();
    toast("已填入 token，请补充 App ID 后点添加");
    return;
  }
  const name = p.name || p.appId || "未命名凭证";
  let r = null;
  try {
    r = p.tokenCred
      ? await apiPost("/api/credentials", {
          name: p.name || "", appId: p.appId, kind: p.kind, token: p.token, expireAt: p.expireAt || 0,
        })
      : await apiPost("/api/credentials", { name, appId: p.appId || "", appSecret: p.appSecret || "" });
  } catch (e) { r = null; }
  if (!r || !r.success) { toast((r && r.message) || "保存凭证失败"); return; }
  await credSync();
  if (p.raw) credSuppressedClipboard = p.raw;
  credHideDetect();
  credRenderList();
  credNotifyChanged();
  toast(p.tokenCred ? "已导入 token 凭证" : `已添加凭证「${name}」`);
}

// 从别的页面复制过来后，切回本页面即可自动检测
window.addEventListener("focus", () => {
  if (view === "credentials") credCheckClipboard();
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && view === "credentials") credCheckClipboard();
});

// 在本页 Ctrl+V 也能识别
document.addEventListener("paste", (e) => {
  if (view !== "credentials") return;
  const t = (e.clipboardData || window.clipboardData || {}).getData
    ? (e.clipboardData || window.clipboardData).getData("text")
    : "";
  credInspect(t, true).catch(() => {});
});

// 兜底轮询：停留在凭证页时每 3 秒看一眼剪贴板
setInterval(() => {
  if (view === "credentials") credCheckClipboard();
}, 3000);

/* 从别的页面授权完切回来，或本页刷新后，都把后端内存里的授权状态对齐 */
window.addEventListener("focus", () => { if (document.getElementById("cred-list")) credSyncSessions(); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && document.getElementById("cred-list")) credSyncSessions();
});
