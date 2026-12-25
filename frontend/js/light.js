/* =========================================================
   飞书灯控：多台设备常连接管理 + 单发指令
   ========================================================= */

const LT = { devices: [], actions: [], sel: "", localIp: "", localSubnet: "", busy: false, stat: {}, base: { credential: "", app_id: "", credential_type: "app", state: "", app_token: "", table_id: "", device_field_id: "", device_field_name: "", cmd_field_id: "", cmd_field_name: "", duration_field_id: "", duration_field_name: "", enabled: false, saving: false, subscribe_doc: true, last_sync: 0, last_result: "", creds: [], tables: [], fields: [], auth: null }, region: { credential: "", app_id: "", credential_type: "app", state: "", app_token: "", table_id: "", region_field_id: "", region_field_name: "", point_field_id: "", point_field_name: "", result_field_id: "", result_field_name: "", enabled: false, saving: false, subscribe_doc: true, last_sync: 0, last_result: "", creds: [], tables: [], fields: [], auth: null }, reconnect: { enabled: false, interval_min: 15 }, logTimer: null, logSig: "", logTab: "cmd", logItems: [], logEventSeen: null, logEventReady: false, volTimer: null, volDirty: false, volTarget: "" };

/** 进入模块时渲染整页。 */
function renderLight(m) {
  const area = document.getElementById("content");
  area.classList.remove("audit-mode");
  area.classList.remove("log-mode");
  area.innerHTML = `
    <div class="lt-wrap">
      <div class="lt-card">
        <div class="lt-head">
          <div class="lt-title">设备列表<span class="lt-count" id="lt-count"></span></div>
          <div class="lt-head-ops">
            <button class="lt-add ghost" id="ltb-open" onclick="ltbOpenModal()">多维表格同步<span class="lt-badge" id="ltb-badge"></span></button>
            <button class="lt-add ghost" id="ltrc-open" onclick="ltReconnOpen()">自动重连<span class="lt-badge" id="ltrc-badge"></span></button>
            <button class="lt-add" onclick="ltOpenScan()">扫描设备</button>
            <button class="lt-add ghost" onclick="ltOpenDevice('')">添加设备</button>
          </div>
        </div>
        <div class="lt-dev-head">
          <span></span><span>名称</span><span>地址</span><span>自动熄灭</span><span>操作</span>
        </div>
        <div class="lt-devs" id="lt-devs"></div>
      </div>

      <div class="lt-card">
        <div class="lt-head">
          <div class="lt-title">指令下发</div>
          <div class="lt-target">
            <span class="lt-label">目标设备</span>
            <select class="lt-select" id="lt-target" onchange="ltSelect(this.value)"></select>
            <span class="lt-conn" id="lt-conn"><span class="lt-dot"></span><span id="lt-conn-text">未连接</span></span>
          </div>
        </div>
        <div class="lt-groups" id="lt-groups"></div>
      </div>

      <div class="lt-card">
        <div class="lt-head">
          <div class="lt-tabs">
            <button class="lt-tab active" id="lt-tab-cmd" onclick="ltSwitchLogTab('cmd')">下发记录</button>
            <button class="lt-tab" id="lt-tab-push" onclick="ltSwitchLogTab('push')">推送记录</button>
            <button class="lt-tab" id="lt-tab-heartbeat" onclick="ltSwitchLogTab('heartbeat')">心跳记录<span class="lt-help" tabindex="0">?<span class="lt-help-tip">3分钟心跳；心跳记录仅保留最近 3 分钟。</span></span></button>
          </div>
          <div class="lt-sub"><span class="lt-link" onclick="ltRefreshLogs()">刷新</span><span class="lt-link" onclick="ltClearLogs()">清空</span></div>
        </div>
        <div class="lt-logs" id="lt-logs"><div class="lt-empty">暂无记录</div></div>
      </div>
    </div>`;

  ltStartLogPoll();
  ltLoad();
}

/** 下发记录自动刷新：2 秒一轮，内容没变就不重绘，免得悬停时闪。 */
function ltStartLogPoll() {
  ltStopLogPoll();
  LT.logTimer = setInterval(() => {
    if (!document.getElementById("lt-logs")) { ltStopLogPoll(); return; } // 已切到别的模块
    if (document.hidden) return;
    ltRefreshLogs(true);
  }, 2000);
}

function ltStopLogPoll() {
  if (LT.logTimer) {
    clearInterval(LT.logTimer);
    LT.logTimer = null;
  }
}

async function ltLoad() {
  let res;
  try {
    res = await apiGet("/api/modules/light/config");
  } catch (e) {
    toast("读取配置失败，本地服务未响应");
    return;
  }
  if (!res || !res.success) {
    toast((res && res.message) || "读取配置失败");
    return;
  }
  const cfg = (res.data && res.data.config) || {};
  LT.devices = cfg.devices || [];
  LT.actions = (res.data && res.data.actions) || [];
  LT.localIp = (res.data && res.data.local_ip) || "";
  LT.localSubnet = (res.data && res.data.local_subnet) || "";
  // 选中项失效就清空，不自动预选：指令区要等用户点选某台灯后再展示该灯的指令。
  if (!LT.devices.some((d) => d.id === LT.sel)) LT.sel = "";

  ltRenderDevices();
  ltRenderTargets();
  ltRenderCmds();
  ltRenderConn();
  ltbInit(cfg.base_sync);
  const rc = cfg.reconnect || {};
  LT.reconnect.enabled = !!rc.enabled;
  LT.reconnect.interval_min = Math.min(30, Math.max(1, Number(rc.interval_min) || 15));
  ltRenderReconn();
  ltRenderBadges();
  ltRefreshLogs();
  ltSyncVol(true);
}

/* ---------------- 多维表格选项同步 ---------------- */

function ltbBaseTarget(raw) {
  raw = String(raw || "").trim();
  if (/^[A-Za-z0-9_-]{1,256}$/.test(raw)) return { token: raw, wiki: false };
  const u = new URL(raw);
  const p = u.pathname.split("/").filter(Boolean);
  if (!/^https:$/.test(u.protocol) || !(u.hostname === "feishu.cn" || u.hostname.endsWith(".feishu.cn") || u.hostname === "larksuite.com" || u.hostname.endsWith(".larksuite.com"))) throw new Error("请输入飞书多维表格链接");
  if (!["base", "bitable", "wiki"].includes(p[0]) || !/^[A-Za-z0-9_-]{1,256}$/.test(p[1] || "")) throw new Error("请使用多维表格 /base/、/bitable/ 或 /wiki/ 链接");
  return { token: p[1], wiki: p[0] === "wiki" };
}

function ltbInit(saved) {
  const b = LT.base;
  const s = saved || {};
  b.credential = s.credential || "";
  b.app_id = s.app_id || "";
  b.credential_type = s.credential_type === "user" ? "user" : "app";
  b.state = s.state || "";
  b.app_token = s.app_token || "";
  b.wiki_token = s.wiki_token || "";
  b.table_id = s.table_id || "";
  b.device_field_id = s.device_field_id || "";
  b.device_field_name = s.device_field_name || "";
  b.cmd_field_id = s.cmd_field_id || "";
  b.cmd_field_name = s.cmd_field_name || "";
  b.duration_field_id = s.duration_field_id || "";
  b.duration_field_name = s.duration_field_name || "";
  b.enabled = !!s.enabled;
  b.subscribe_doc = s.subscribe_doc !== false;
  b.last_sync = s.last_sync || 0;
  b.last_result = s.last_result || "";
  ltbRender();
}

async function ltbLoadCreds() {
  let items = [];
  try {
    const r = await apiGet("/api/credentials");
    items = (r && r.data && r.data.items) || [];
  } catch (e) { items = []; }
  LT.base.creds = items.filter((x) => (x.kind || "app") === "app" && x.hasSecret);
  const el = document.getElementById("ltb-cred");
  if (!el) return;
  el.innerHTML = `<option value="">请选择凭证</option>` + LT.base.creds
    .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name || c.appId)}（${escapeHtml(c.appId)}）</option>`).join("");
  if (LT.base.credential) el.value = LT.base.credential;
  const selected = LT.base.creds.find((x) => x.id === LT.base.credential);
  LT.base.app_id = selected ? selected.appId : "";
  const appIdEl = document.getElementById("ltb-app-id");
  if (appIdEl) appIdEl.value = LT.base.app_id;
}

async function ltbRefreshAuth() {
  const c = LT.base.creds.find((x) => x.id === LT.base.credential);
  if (!c) { LT.base.state = ""; LT.base.auth = null; return; }
  if (LT.base.credential_type !== "user") {
    // 应用凭证：用 App Secret 换 tenant token，不需要用户授权。
    LT.base.auth = { ok: true };
    return;
  }
  try {
    const r = await apiGet("/api/auth/oauth/session?app_id=" + encodeURIComponent(c.appId));
    if (r && r.success && r.data && r.data.status === "ok" && r.data.state) {
      LT.base.state = r.data.state;
      LT.base.auth = { ok: true };
    } else {
      LT.base.state = "";
      LT.base.auth = { error: (r && r.message) || "用户授权不可用，请在凭证管理完成用户授权" };
    }
  } catch (e) {
    LT.base.state = "";
    LT.base.auth = { error: "读取授权状态失败" };
  }
}

function ltbMsg(text, kind) {
  const el = document.getElementById("ltb-msg");
  if (!el) return;
  el.className = "lt-form-msg" + (kind ? " " + kind : "");
  el.title = text || ""; // 完整错误可通过换行或悬停查看，不再被省略号截断。
  el.replaceChildren();
  const value = String(text || "");
  // 飞书权限错误里的申请地址转成可点击链接，避免长地址占满整段提示。
  const urlPattern = /https:\/\/[^\s，。]+/g;
  let last = 0;
  for (const match of value.matchAll(urlPattern)) {
    const index = match.index || 0;
    el.appendChild(document.createTextNode(value.slice(last, index)));
    const a = document.createElement("a");
    a.href = match[0];
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.innerText = "点击申请并开通权限";
    el.appendChild(a);
    last = index + match[0].length;
  }
  el.appendChild(document.createTextNode(value.slice(last)));
}

/** 保存流程进行中：禁用保存按钮并切换阶段文案；busy=false 时恢复可点。 */
function ltSetSaving(scope, btnId, busy, label) {
  scope.saving = busy;
  const btn = document.getElementById(btnId);
  if (btn) {
    btn.disabled = busy;
    btn.innerText = busy ? (label || "保存中…") : "保存";
  }
}

function ltbAuthMsg() {
  if (LT.base.auth && LT.base.auth.error) ltbMsg(LT.base.auth.error + "，请在凭证管理补充该应用的用户授权", "bad");
  else ltbMsg("", "");
}

async function ltbOpenModal() {
  openModal("多维表格同步设置", `
    <div class="lt-form">
      <div class="lt-f">
        <span class="lt-f-label">身份</span>
        <select class="lt-select lt-in-full" id="ltb-ctype" onchange="ltbTypeChange()">
          <option value="app">应用凭证</option>
          <option value="user">用户凭证</option>
        </select>
      </div>
      <div class="lt-f">
        <span class="lt-f-label">凭证</span>
        <select class="lt-select lt-in-full" id="ltb-cred" onchange="ltbCredChange()"></select>
      </div>
      <div class="lt-f">
        <span class="lt-f-label">App ID</span>
        <input class="lt-in lt-in-full" id="ltb-app-id" placeholder="选择凭证后自动关联" readonly />
      </div>
      <div class="lt-f">
        <span class="lt-f-label">多维表格</span>
        <input class="lt-in lt-in-full" id="ltb-base" placeholder="粘贴多维表格链接" oninput="ltbBaseInput()" />
        <button class="icon-btn sm" id="ltb-base-retry" title="重新检测" onclick="ltbBaseRetry()" style="flex:none;">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.89"/><path d="M13.5 2.5v2.8h-2.8"/></svg>
        </button>
      </div>
      <div class="lt-f">
        <span class="lt-f-label">数据表</span>
        <select class="lt-select lt-in-full" id="ltb-table" onchange="ltbTableChange()" disabled><option value="">请先选择多维表格</option></select>
      </div>
      <div class="lt-f">
        <span class="lt-f-label">设备名</span>
        <input class="lt-in lt-in-full" id="ltb-device-field" list="ltb-device-list" placeholder="选择或输入字段名" oninput="ltbSelectPick('device')" />
        <datalist id="ltb-device-list"></datalist>
      </div>
      <div class="lt-f">
        <span class="lt-f-label">指令</span>
        <input class="lt-in lt-in-full" id="ltb-cmd-field" list="ltb-cmd-list" placeholder="选择或输入字段名" oninput="ltbSelectPick('cmd')" />
        <datalist id="ltb-cmd-list"></datalist>
      </div>
      <div class="lt-f">
        <span class="lt-f-label">持续时间</span>
        <input class="lt-in lt-in-full" id="ltb-duration-field" list="ltb-duration-list" placeholder="选择或输入数字字段名（秒，到期自动停止）" oninput="ltbSelectPick('duration')" />
        <datalist id="ltb-duration-list"></datalist>
      </div>
      <div class="lt-f">
        <label class="lt-vol-lock" style="font-size:13px;">
          <input type="checkbox" id="ltb-subscribe"${LT.base.subscribe_doc ? " checked" : ""} onchange="ltbSubscribeChange()" /> 订阅云文档
        </label>
      </div>
      <div class="lt-form-foot">
        <span class="lt-form-msg" id="ltb-msg"></span>
        <button class="btn" onclick="ltbCloseModal()">取消</button>
        <button class="btn btn-primary" id="ltb-save-btn" onclick="ltbSaveModal()">保存</button>
      </div>
    </div>`);
  LT.base.saving = false;
  await ltbLoadCreds();
  const ctypeEl = document.getElementById("ltb-ctype");
  if (ctypeEl) ctypeEl.value = LT.base.credential_type;
  const baseEl = document.getElementById("ltb-base");
  if (baseEl) baseEl.value = LT.base.app_token || "";
  if (LT.base.credential) {
    await ltbRefreshAuth();
    const authReady = LT.base.credential_type === "user" ? !!LT.base.state : true;
    if (authReady && LT.base.app_token) {
      await ltbLoadTables(true);
      await ltbRefreshSubscribe();
    }
  }
  ltbAuthMsg();
  // 点右上角 ✕ 或遮罩关闭时，也先把草稿落盘一次。
  const mroot = document.getElementById("modal-root");
  if (mroot) {
    mroot.querySelectorAll(".modal .x, .modal-mask").forEach((el) => {
      el.addEventListener("click", () => { clearTimeout(ltbAutoSaveTimer); ltbSave(); }, true);
    });
  }
}

function ltbTypeChange() {
  const el = document.getElementById("ltb-ctype");
  LT.base.credential_type = el && el.value === "user" ? "user" : "app";
  LT.base.state = "";
  LT.base.auth = null;
  // 身份切换后下游目标需重新校验授权，清空已选表/字段及旧文档的 Wiki 来源。
  LT.base.app_token = ""; LT.base.wiki_token = ""; LT.base.table_id = "";
  const baseEl = document.getElementById("ltb-base");
  if (baseEl) baseEl.value = "";
  ltbResetTables();
  if (LT.base.credential) ltbRefreshAuth();
  ltbAuthMsg();
  ltbRender();
  ltbAutoSave();
}

async function ltbCredChange() {
  const el = document.getElementById("ltb-cred");
  const c = LT.base.creds.find((x) => x.id === el.value);
  LT.base.credential = c ? c.id : "";
  LT.base.app_id = c ? c.appId : "";
  const appIdEl = document.getElementById("ltb-app-id");
  if (appIdEl) appIdEl.value = LT.base.app_id;
  LT.base.state = "";
  LT.base.auth = null;
  if (!c) { ltbRender(); ltbAutoSave(); return; }
  await ltbRefreshAuth();
  LT.base.app_token = ""; LT.base.wiki_token = ""; LT.base.table_id = "";
  const baseEl = document.getElementById("ltb-base");
  if (baseEl) baseEl.value = "";
  ltbResetTables();
  ltbAuthMsg();
  ltbRender();
  ltbAutoSave();
}

function ltbResetTables() {
  const t = document.getElementById("ltb-table");
  if (t) { t.disabled = true; t.innerHTML = '<option value="">请先选择多维表格</option>'; }
  ltbResetFields();
  LT.base.tables = [];
}

function ltbResetFields() {
  LT.base.device_field_id = ""; LT.base.device_field_name = "";
  LT.base.cmd_field_id = ""; LT.base.cmd_field_name = "";
  LT.base.duration_field_id = ""; LT.base.duration_field_name = "";
  ["device", "cmd", "duration"].forEach((k) => {
    const [, , inputId, listId] = LTB_FIELD_SELECT[k];
    const input = document.getElementById(inputId);
    if (input) input.value = "";
    const list = document.getElementById(listId);
    if (list) list.innerHTML = "";
  });
  LT.base.fields = [];
}

let ltbBaseTimer = null;

/** 粘贴/输入后防抖自动检测；点右侧重试按钮立即重新检测。 */
function ltbBaseInput() {
  clearTimeout(ltbBaseTimer);
  ltbBaseTimer = setTimeout(ltbBaseDetect, 600);
}

function ltbBaseRetry() {
  clearTimeout(ltbBaseTimer);
  ltbBaseDetect();
}

async function ltbBaseDetect() {
  const raw = document.getElementById("ltb-base").value;
  if (!raw.trim()) {
    LT.base.app_token = ""; LT.base.wiki_token = ""; LT.base.table_id = "";
    ltbResetTables();
    ltbAutoSave();
    return;
  }
  let target;
  try { target = ltbBaseTarget(raw); } catch (e) { ltbMsg(e.message, "bad"); return; }
  const previousAppToken = LT.base.app_token;
  const previousWikiToken = LT.base.wiki_token;
  LT.base.app_token = target.token;
  LT.base.wiki_token = target.wiki ? target.token : (target.token === previousAppToken ? previousWikiToken : "");
  await ltbLoadTables(false);
  ltbAutoSave();
}

async function ltbLoadTables(keepField) {
  if (!LT.base.credential) { ltbMsg("请先选择凭证", "bad"); return false; }
  if (LT.base.credential_type === "user" && !LT.base.state) { ltbMsg("请先完成用户授权", "bad"); return false; }
  if (!LT.base.app_token) return false;
  const t = document.getElementById("ltb-table");
  try {
    const r = await apiPost("/api/modules/light/base-sync/tables", {
      credential: LT.base.credential, app_id: LT.base.app_id, credential_type: LT.base.credential_type,
      state: LT.base.state, app_token: LT.base.app_token, wiki_token: LT.base.wiki_token || "",
    });
    if (!r || !r.success) { ltbMsg((r && r.message) || "读取数据表失败", "bad"); return false; }
    const resolvedToken = r.data && r.data.app_token;
    if (resolvedToken && LT.base.wiki_token) {
      // 保存真实 app_token 供 Bitable API 使用，同时保留 Wiki 节点 token 供订阅前重新解析。
      LT.base.app_token = resolvedToken;
    }
    LT.base.tables = (r.data && r.data.items) || [];
    ltbMsg("", "");
    t.disabled = !LT.base.tables.length;
    t.innerHTML = `<option value="">请选择数据表</option>` + LT.base.tables
      .map((v) => `<option value="${escapeHtml(v.table_id)}">${escapeHtml(v.name)}</option>`).join("");
    const keepTable = keepField && LT.base.table_id && LT.base.tables.some((x) => x.table_id === LT.base.table_id);
    if (keepTable) {
      t.value = LT.base.table_id;
    } else {
      LT.base.table_id = "";
      ltbResetFields();
    }
    if (LT.base.table_id) await ltbLoadFields();
    return true;
  } catch (e) {
    ltbMsg("读取数据表失败：" + (e.message || e), "bad");
    return false;
  }
}

async function ltbTableChange() {
  LT.base.table_id = document.getElementById("ltb-table").value;
 
  LT.base.device_field_id = ""; LT.base.device_field_name = "";
  LT.base.cmd_field_id = ""; LT.base.cmd_field_name = "";
  LT.base.duration_field_id = ""; LT.base.duration_field_name = "";
  await ltbLoadFields();
  ltbAutoSave();
}

async function ltbLoadFields() {
  if (!LT.base.table_id) return;
  try {
    const r = await apiPost("/api/modules/light/base-sync/fields", {
      credential: LT.base.credential, app_id: LT.base.app_id, credential_type: LT.base.credential_type, state: LT.base.state,
      app_token: LT.base.app_token, table_id: LT.base.table_id,
    });
    if (!r || !r.success) { ltbMsg((r && r.message) || "读取字段失败", "bad"); return; }
    LT.base.fields = (r.data && r.data.items) || [];
    ltbMsg("", "");
    ["device", "cmd", "duration"].forEach(ltbSelectFields);
  } catch (e) { ltbMsg("读取字段失败：" + (e.message || e), "bad"); }
}

const LTB_FIELD_SELECT = {
  device: ["device_field_id", "device_field_name", "ltb-device-field", "ltb-device-list"],
  cmd: ["cmd_field_id", "cmd_field_name", "ltb-cmd-field", "ltb-cmd-list"],
  duration: ["duration_field_id", "duration_field_name", "ltb-duration-field", "ltb-duration-list"],
};

// 飞书 Base 字段类型：1=文本，2=数字，3=单选。设备名/指令为单选，持续时间为数字。
const LTB_FIELD_TYPES = { device: 3, cmd: 3, duration: 2 };

function ltbSelectFields(kind) {
  const [idKey, nameKey, inputId, listId] = LTB_FIELD_SELECT[kind];
  const input = document.getElementById(inputId);
  const list = document.getElementById(listId);
  if (!input) return;
  if (list) {
    list.innerHTML = LT.base.fields
      .map((x) => `<option value="${escapeHtml(x.field_name)}"></option>`)
      .join("");
  }
  const savedId = LT.base[idKey], savedName = LT.base[nameKey];
  let shown = savedName;
  if (!shown && savedId) {
    const hit = LT.base.fields.find((x) => x.field_id === savedId);
    if (hit) shown = hit.field_name;
  }
  input.value = shown || "";
}

function ltbSelectPick(kind) {
  const [idKey, nameKey, inputId] = LTB_FIELD_SELECT[kind];
  const input = document.getElementById(inputId);
  if (!input) return;
  const name = input.value.trim();
  const hit = LT.base.fields.find((x) => (x.field_name || "") === name);
  LT.base[idKey] = hit ? hit.field_id : "";
  LT.base[nameKey] = hit ? hit.field_name : name;
  ltbAutoSave();
}

function ltbReady() {
  const base = LT.base.credential && LT.base.app_token && LT.base.table_id;
  if (!base) return false;
  return LT.base.credential_type === "user" ? !!LT.base.state : true;
}

/**
 * 提交前把本地填写的字段与多维表格远端核对：
 * - ok：回写远端 field_id 确立绑定；
 * - mismatch（类型不符）/ missing（不存在）：清空失效 field_id，不新建、不改远端，交调用方阻断保存并提示。
 */
async function ltCheckFields(cfg, selectMap, types, endpoint) {
  const items = Object.keys(selectMap)
    .map((kind) => {
      const [idKey, nameKey] = selectMap[kind];
      return {
        key: kind,
        field_id: cfg[idKey] || "",
        field_name: (cfg[nameKey] || "").trim(),
        expected_type: types[kind],
      };
    })
    .filter((x) => x.field_name);
  if (!cfg.credential || !cfg.app_token || !cfg.table_id || !items.length) {
    return { items: [], mismatches: [], missing: [] };
  }
  const r = await apiPost(endpoint, {
    credential: cfg.credential,
    app_id: cfg.app_id || "",
    credential_type: cfg.credential_type,
    state: cfg.state,
    app_token: cfg.app_token,
    table_id: cfg.table_id,
    fields: items,
  });
  if (!r || !r.success) throw new Error((r && r.message) || "字段核对失败");
  const data = r.data || { items: [], mismatches: [], missing: [] };
  (data.items || []).forEach((it) => {
    const map = selectMap[it.key];
    if (!map) return;
    if (it.status === "ok" || it.status === "created") {
      // 已存在匹配 / 后端新建成功：回写远端 field_id 确立绑定。
      if (it.field_id) cfg[map[0]] = it.field_id;
    } else {
      // 类型不符 / 新建失败：清空失效字段 id，不固化错误绑定，字段名保留作提示。
      cfg[map[0]] = "";
    }
  });
  return data;
}

async function ltCheckFieldConfig() {
  return ltCheckFields(LT.base, LTB_FIELD_SELECT, LTB_FIELD_TYPES, "/api/modules/light/base-sync/check-fields");
}

async function ltbSave() {
  try {
    const res = await apiPost("/api/modules/light/config", {
      base_sync: {
        enabled: false,
        credential: LT.base.credential,
        app_id: LT.base.app_id,
        credential_type: LT.base.credential_type,
        state: LT.base.state,
        app_token: LT.base.app_token,
        wiki_token: LT.base.wiki_token || "",
        table_id: LT.base.table_id,
        device_field_id: LT.base.device_field_id,
        device_field_name: LT.base.device_field_name,
        cmd_field_id: LT.base.cmd_field_id,
        cmd_field_name: LT.base.cmd_field_name,
        duration_field_id: LT.base.duration_field_id,
        duration_field_name: LT.base.duration_field_name,
        subscribe_doc: LT.base.subscribe_doc,
      },
    });
    LT.base.saveError = res && res.success ? "" : ((res && res.message) || "保存失败");
    return !!(res && res.success);
  } catch (e) {
    LT.base.saveError = (e && e.message) || String(e);
    return false;
  }
}

// 表单内容默认留底：任何选择/输入变更后防抖静默保存一份草稿，取消或关闭再打开仍回显。
let ltbAutoSaveTimer = null;
function ltbAutoSave() {
  clearTimeout(ltbAutoSaveTimer);
  ltbAutoSaveTimer = setTimeout(async () => {
    await ltbSave();
  }, 500);
}

function ltbSubscribeChange() {
  const el = document.getElementById("ltb-subscribe");
  LT.base.subscribe_doc = el ? el.checked : false;
  ltbAutoSave();
}

// 打开弹窗时按远端真实订阅状态回填勾选；查询失败保持本地草稿勾选，不阻塞配置。
async function ltbRefreshSubscribe() {
  const b = LT.base;
  if (!b.credential || !b.app_token) return;
  if (b.credential_type === "user" && !b.state) return;
  try {
    const r = await apiPost("/api/modules/light/base-sync/subscribe-status", {
      credential: b.credential,
      app_id: b.app_id || "",
      credential_type: b.credential_type,
      state: b.state,
      app_token: b.app_token,
      wiki_token: b.wiki_token || "",
    });
    if (r && r.success && r.data) {
      b.subscribe_doc = !!r.data.is_subscribe;
      const el = document.getElementById("ltb-subscribe");
      if (el) el.checked = b.subscribe_doc;
    }
  } catch (e) { /* 远端不可达时保留本地草稿 */ }
}

// 取消/关闭前先把尚未触发防抖的草稿落盘一次，避免最后一次改动丢失。
async function ltbCloseModal() {
  clearTimeout(ltbAutoSaveTimer);
  await ltbSave();
  closeModal();
  ltbRender();
}

async function ltbSaveModal() {
  if (LT.base.saving) return; // 进行中禁止重复点击
  const subscribeEl = document.getElementById("ltb-subscribe");
  LT.base.subscribe_doc = subscribeEl ? subscribeEl.checked : true;
  const baseEl = document.getElementById("ltb-base");
  if (baseEl) {
    const raw = baseEl.value;
    if (raw.trim()) {
      let target;
      try { target = ltbBaseTarget(raw); }
      catch (e) { ltbMsg(e.message, "bad"); return; }
      const previousAppToken = LT.base.app_token;
      const previousWikiToken = LT.base.wiki_token;
      LT.base.app_token = target.token;
      LT.base.wiki_token = target.wiki ? target.token : (target.token === previousAppToken ? previousWikiToken : "");
      // 用户粘贴 Wiki 链接后直接点保存时，也先完成节点转换和数据表加载。
      if (target.wiki && !(await ltbLoadTables(false))) return;
    } else {
      LT.base.app_token = ""; LT.base.wiki_token = ""; LT.base.table_id = "";
    }
  }

  // 第一步：提交前与多维表格远端核对字段。
  ltSetSaving(LT.base, "ltb-save-btn", true, "核对中…");
  ltbMsg("正在与多维表格核对字段…", "");
  let mismatches = [];
  let missing = [];
  let checkError = "";
  try {
    const data = await ltCheckFieldConfig();
    mismatches = data.mismatches || [];
    missing = data.missing || [];
  } catch (e) {
    checkError = (e && e.message) || String(e);
  }
  const problems = [...mismatches, ...missing];
  if (checkError || problems.length) {
    const notice = checkError
      ? "字段核对未完成：" + checkError + "，本次未保存"
      : problems.join("；") + "（已清空失效绑定，请在多维表格中调整后再选）";
    ltSetSaving(LT.base, "ltb-save-btn", false);
    ltbMsg(notice, "bad");
    toast(notice);
    return; // 阻断保存，留在弹窗，不落盘本次绑定
  }

  // 第二步：保存配置；勾选订阅时，后端会在本次请求内先检查并按需订阅。
  ltSetSaving(LT.base, "ltb-save-btn", true, "保存中…");
  ltbMsg(LT.base.subscribe_doc ? "正在保存配置，并检查云文档订阅状态…" : "正在保存配置…", "");
  if (!(await ltbSave())) {
    ltSetSaving(LT.base, "ltb-save-btn", false);
    ltbMsg(LT.base.saveError || "保存失败，请稍后重试", "bad");
    return;
  }

  // 第三步：保存后刷新一次字段清单，保持本地补全选项与映射和远端一致。
  if (LT.base.credential && LT.base.app_token && LT.base.table_id) {
    ltSetSaving(LT.base, "ltb-save-btn", true, "刷新中…");
    ltbMsg("正在刷新字段清单…", "");
    await ltbLoadFields();
  }
  closeModal();
  ltbRender();
  toast("多维表格配置已保存");
}

function ltbRender() {
  const open = document.getElementById("ltb-open");
  let msg = "选择目标多维表格";
  if (LT.base.last_result) msg = LT.base.last_result;
  if (open) open.title = msg;
  ltRenderBadges();
}

function ltCur() {
  return LT.devices.find((d) => d.id === LT.sel) || null;
}

/** ms 时长 → 「刚刚 / 12 分钟」。 */
function ltSince(since) {
  if (!since) return "";
  const secs = Math.max(0, Math.round((Date.now() - since) / 1000));
  if (secs < 60) return `${Math.max(1, secs)} 秒`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.round(hours / 24)} 天`;
}

// ---------------- 设备列表 ----------------

function ltRenderDevices() {
  const box = document.getElementById("lt-devs");
  const cnt = document.getElementById("lt-count");
  if (cnt) cnt.innerText = LT.devices.length ? ` · ${LT.devices.length} 台` : "";
  if (!box) return;
  if (!LT.devices.length) {
    box.innerHTML = `<div class="lt-empty">还没有设备：点右上角「扫描设备」扫出局域网里的灯，扫到的地址点「添加」就进清单；已知 IP 也可以直接「添加设备」</div>`;
    return;
  }
  box.innerHTML = LT.devices
    .map((d) => {
      const st = LT.stat[d.id] || {};
      const linked = !!d.connected;
      const dot = st.s === "wait" ? "wait" : st.s === "bad" ? "bad" : linked ? "ok" : "";
      const connText = linked ? "断开" : "连接";
      return `
    <div class="lt-dev-row ${d.id === LT.sel ? "sel" : ""}" data-id="${escapeHtml(d.id)}" onclick="ltSelect('${escapeHtml(d.id)}')">
      <span class="lt-dev-dot ${dot}"></span>
      <span class="lt-dev-name">${escapeHtml(d.name || "未命名设备")}</span>
      <span class="lt-dev-addr">
        <span class="lt-mono">${escapeHtml(d.host + ":" + d.port)}</span>
        ${d.model ? `<span class="lt-dev-model">${escapeHtml(d.model)}</span>` : ""}
        ${d.mac ? `<span class="lt-dev-mac lt-mono" title="点击复制 MAC" onclick="event.stopPropagation();ltCopyText('${escapeHtml(d.mac)}','MAC')">${escapeHtml(d.mac)}</span>` : ""}
      </span>
      <span class="lt-dev-auto">${d.auto_off_secs ? d.auto_off_secs + "s" : "—"}</span>
      <span class="lt-dev-ops" onclick="event.stopPropagation()">
        <span class="lt-op ${linked ? "danger" : "primary"}" onclick="ltToggleConn('${escapeHtml(d.id)}')">${connText}</span>
        <span class="lt-op" onclick="ltProbe('${escapeHtml(d.id)}')">测试</span>
        <span class="lt-op" onclick="ltOpenDevice('${escapeHtml(d.id)}')">编辑</span>
        <span class="lt-op danger ${linked ? "off" : ""}" onclick="ltDeleteDevice('${escapeHtml(d.id)}')">删除</span>
      </span>
    </div>`;
    })
    .join("");
}

function ltRenderTargets() {
  const sel = document.getElementById("lt-target");
  if (!sel) return;
  if (!LT.devices.length) {
    sel.innerHTML = `<option value="">未添加设备</option>`;
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  sel.innerHTML = `<option value="">选择设备…</option>` + LT.devices
    .map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name || d.host)}</option>`)
    .join("");
  sel.value = LT.sel;
}

function ltSelect(id) {
  LT.sel = id || "";
  LT.volFor = ""; // 换了设备，输入框重新跟随它的保存值
  clearTimeout(LT.volTimer);
  LT.volDirty = false;
  LT.volTarget = "";
  ltRenderDevices();
  const sel = document.getElementById("lt-target");
  if (sel && LT.sel) sel.value = LT.sel;
  ltRenderConn();
  ltRenderCmds();
  ltSyncVol(true);
}

function ltRenderConn() {
  const box = document.getElementById("lt-conn");
  const txt = document.getElementById("lt-conn-text");
  if (!box || !txt) return;
  const d = ltCur();
  box.className = "lt-conn";
  if (!d) {
    txt.innerText = LT.devices.length ? "未选择设备" : "未添加设备";
    return;
  }
  const st = LT.stat[d.id] || {};
  if (st.s === "wait") {
    box.classList.add("wait");
    txt.innerText = st.text || "连接中…";
    return;
  }
  if (d.connected) {
    box.classList.add("ok");
    const held = ltSince(d.since);
    txt.innerText = held ? `已连接 · ${held}` : "已连接";
    return;
  }
  if (st.s === "bad") {
    box.classList.add("bad");
    txt.innerText = st.text || "连接失败";
    return;
  }
  if (st.s === "ok") {
    box.classList.add("ok");
    txt.innerText = st.text || "已连接";
    return;
  }
  txt.innerText = "未连接";
}

// ---------------- 功能生效状态角标 ----------------

function ltRenderBadges() {
  const set = (id, on) => {
    const el = document.getElementById(id);
    if (el) el.className = "lt-badge" + (on ? " on" : "");
  };
  set("ltb-badge", ltbReady());
  set("ltrc-badge", LT.reconnect.enabled);
}

// ---------------- 自动重连 ----------------

function ltRenderReconn() {
  ltRenderBadges();
}

async function ltReconnSaveConfig() {
  const res = await apiPost("/api/modules/light/config", {
    reconnect: { enabled: LT.reconnect.enabled, interval_min: LT.reconnect.interval_min },
  });
  return !!(res && res.success);
}

function ltReconnMsg(text, kind) {
  const el = document.getElementById("lt-reconn-msg");
  if (!el) return;
  el.textContent = text;
  el.className = "lt-form-msg" + (kind === "bad" ? " bad" : "");
}

function ltReconnOpen() {
  openModal("自动重连设置", `
    <div class="lt-form">
      <div class="lt-f">
        <label class="lt-vol-lock" style="font-size:13px;">
          <input type="checkbox" id="lt-reconn-enabled"${LT.reconnect.enabled ? " checked" : ""} onchange="ltReconnEnabledChange()" /> 启用自动重连
        </label>
      </div>
      <div class="lt-f">
        <span class="lt-f-label">间隔</span>
        <input class="lt-in" id="lt-reconn-min" type="number" min="1" max="30" value="${LT.reconnect.interval_min}" style="width:90px;" />
        <span class="lt-label">分钟</span>
      </div>
      <div class="lt-f" style="font-size:12px;color:#8a93a6;line-height:1.5;">开启后，设备心跳连续两次失败掉线时，每隔设定分钟数自动重连：先按原 IP:端口直连，失败且有 MAC 时反查一次 IP 再连；本轮失败则等下一周期。间隔范围 1–30 分钟。</div>
      <div class="lt-form-foot">
        <span class="lt-form-msg" id="lt-reconn-msg"></span>
        <button class="btn" onclick="closeModal()">取消</button>
        <button class="btn btn-primary" onclick="ltReconnSaveModal()">保存</button>
      </div>
    </div>`);
}

function ltReconnEnabledChange() {
  const el = document.getElementById("lt-reconn-enabled");
  LT.reconnect.enabled = el ? el.checked : false;
}

async function ltReconnSaveModal() {
  const minEl = document.getElementById("lt-reconn-min");
  let mins = minEl ? Number(minEl.value) : 1;
  if (!Number.isFinite(mins) || mins < 1) mins = 1;
  if (mins > 30) mins = 30;
  LT.reconnect.interval_min = Math.floor(mins);
  const enabledEl = document.getElementById("lt-reconn-enabled");
  LT.reconnect.enabled = enabledEl ? enabledEl.checked : false;
  const ok = await ltReconnSaveConfig();
  if (!ok) { ltReconnMsg("保存失败，请稍后重试", "bad"); return; }
  closeModal();
  ltRenderReconn();
  toast(LT.reconnect.enabled ? `自动重连已开启，每 ${LT.reconnect.interval_min} 分钟重连` : "自动重连已关闭");
}

/** 临时状态：不会覆盖真实连接态，几秒后自动清掉。 */
function ltSetStat(id, s, text) {
  LT.stat[id] = { s, text };
  ltRenderDevices();
  if (id === LT.sel) ltRenderConn();
  if (s === "wait") return;
  setTimeout(() => {
    if (LT.stat[id] && LT.stat[id].s === s) {
      delete LT.stat[id];
      ltRenderDevices();
      if (id === LT.sel) ltRenderConn();
    }
  }, 4000);
}

// ---------------- 连接管理 ----------------

async function ltToggleConn(id) {
  const d = LT.devices.find((x) => x.id === id);
  if (!d || LT.busy) return;
  LT.busy = true;
  ltSetStat(id, "wait", d.connected ? "断开中…" : "连接中…");
  const url = d.connected ? "/api/modules/light/device/disconnect" : "/api/modules/light/device/connect";
  let res;
  try {
    res = await apiPost(url, { id });
  } catch (e) {
    LT.busy = false;
    ltSetStat(id, "bad", "未响应");
    toast("操作失败：本地服务未响应");
    return;
  }
  LT.busy = false;
  if (!res || !res.success) {
    ltSetStat(id, "bad", d.connected ? "断开失败" : "连接失败");
    toast((res && res.message) || "操作失败");
    return;
  }
  delete LT.stat[id];
  // 连上的同时，后端会按这台设备的档案把音量设回去，这里如实说出来
  const restored = res.data && res.data.restored;
  toast(
    d.connected
      ? "已断开"
      : `已连接 ${d.host}:${d.port}${restored ? " · " + restored : ""}`,
    restored ? 5200 : 2400
  );
  await ltLoad();
}

// ---------------- 指令下发 ----------------

const LT_GROUPS = [
  ["light", "灯光"],
  ["gdgj", "曲目"],
  ["setting", "音量"],
];

function ltRenderCmds() {
  const box = document.getElementById("lt-groups");
  if (!box) return;
  if (!LT.actions.length) {
    box.innerHTML = `<div class="lt-empty">没有读到指令表</div>`;
    return;
  }
  // 未选中设备时不展示灯光 / 曲目 / 音量分组，选好某台灯后再加载它的指令。
  if (!ltCur()) {
    box.innerHTML = `<div class="lt-empty">${LT.devices.length ? "请先在左侧选择一台设备，再下发指令" : "还没有设备"}</div>`;
    return;
  }
  box.innerHTML = LT_GROUPS.map(([group, title]) => {
    // 停止 / 静音都是对"当前正在播的东西"下手，跟曲目同一条线更顺手，所以放在曲目下发右侧
    const soundOps = `<span class="lt-sec-ops lt-sec-ops-inline">
             <button class="lt-mini" onclick="ltStop(this)" title="0x16 停止播放（同时关灯）">停止</button>
             <button class="lt-mini" onclick="ltMute(this)" title="0x06 音量 = 0">静音</button>
           </span>`;
    if (group === "gdgj") {
      const sel = LT.gdgjSel || (LT.gdgjSel = { track: 1 });
      const tracks = Array.from({ length: 60 }, (_, i) => {
        const n = i + 1;
        return `<option value="${n}"${n === sel.track ? " selected" : ""}>第 ${n} 首</option>`;
      }).join("");
      return `<div class="lt-sec">
        <div class="lt-sec-title">曲目</div>
        <div class="lt-grid lt-grid-line">
          <div class="lt-pitem lt-pitem-gdgj" title="选第几首，点「下发」循环播放">
            <span class="lt-pname">曲目</span>
            <select class="lt-pin lt-pin-sel lt-pin-track" id="ltp-track"
              onchange="ltGdgjRemember()">${tracks}</select>
            <button class="lt-pgo" onclick="ltGdgj(this)">下发</button>
          </div>
          ${soundOps}
        </div>
        <div class="lt-cmd-hint">选好曲目点「下发」即循环播放，点「停止」才停。群里发 <b>GDGJ-设备名-曲目-1</b>（如 <b>GDGJ-报警2-曲目-1</b>）循环播放第 1 首；<b>GDGJ-设备名-灯光-爆闪</b> 控制灯光。</div>
      </div>`;
    }
    // 波特率、机号属于现场施工设置，不在面板上暴露
    const HIDDEN = ["set_baud", "set_addr"];
    const list = LT.actions.filter((a) => a.group === group && !HIDDEN.includes(a.key));
    if (!list.length) return "";
    return `<div class="lt-sec">
      <div class="lt-sec-title"><span>${title}</span></div>
      <div class="lt-grid">${list.map(ltCmdNode).join("")}</div>
    </div>`;
  }).join("");
}

function ltCmdNode(a) {
  const key = escapeHtml(a.key);
  const name = escapeHtml(a.name);
  const go = `<button class="lt-pgo" onclick="ltCmd('${key}', this)">下发</button>`;

  if (a.key === "combo_play") {
    return `<div class="lt-pitem" title="${escapeHtml(a.desc)}">
      <span class="lt-pname">${name}</span>
      <input class="lt-pin lt-pin-wide" id="ltp-pairs" placeholder="01-02,02-03" />
      ${go}
    </div>`;
  }

  // 音量：输入框回显该设备保存过的值；改动先落本地档案，3 秒防抖后统一下发设备；锁定后下发播放指令前会自动校验并纠正
  if (a.key === "set_vol") {
    const p = a.params[0];
    const d = ltCur();
    const saved = d && typeof d.volume === "number" ? d.volume : p.default;
    return `<div class="lt-pitem lt-pitem-vol" title="${escapeHtml(a.desc)}">
      <span class="lt-pname">${name}</span>
      <span class="lt-plabel">音量</span>
      <input class="lt-pin" id="ltp-set_vol-vol" value="${saved}" title="${p.min}-${p.max}" oninput="ltVolInput()" />
      <label class="lt-vol-lock" title="锁定后：每次下发播放指令前先读设备音量，跟保存值不一致就按保存值重下">
        <input type="checkbox" id="lt-vol-lock" ${d && d.volume_lock ? "checked" : ""} onchange="ltVolLock(this)" />锁定
      </label>
      <span class="lt-vol-tip" id="lt-vol-tip"></span>
    </div>`;
  }

  if (a.params && a.params.length) {
    const pins = a.params
      .map((p) => {
        const id = `ltp-${escapeHtml(a.key)}-${escapeHtml(p.key)}`;
        const label = `<span class="lt-plabel">${escapeHtml(p.key === "code" ? "波特率" : p.label)}</span>`;
        if (p.key === "code") {
          return `${label}<select class="lt-pin lt-pin-sel lt-pin-baud" id="${id}">
            <option value="1">9600</option>
            <option value="2">19200</option>
            <option value="3">38400</option>
            <option value="4">57600</option>
            <option value="5">115200</option>
            <option value="6">256000</option>
            <option value="7">35250</option>
            <option value="9">4800</option>
          </select>`;
        }
        return `${label}<input class="lt-pin" id="${id}" value="${p.default}" title="${p.min}-${p.max}" />`;
      })
      .join("");
    return `<div class="lt-pitem" title="${escapeHtml(a.desc)}">
      <span class="lt-pname">${name}</span>${pins}${go}
    </div>`;
  }

  // 音量加减：同样走本地缓存 + 3 秒防抖，不单独点下发
  if (a.key === "vol_up" || a.key === "vol_down") {
    const step = a.key === "vol_up" ? 1 : -1;
    return `<button class="lt-btn" title="${escapeHtml(a.desc)}" onclick="ltVolStep(${step})">${name}</button>`;
  }

  return `<button class="lt-btn" title="${escapeHtml(a.desc)}" onclick="ltCmd('${key}', this)">${name}</button>`;
}

// ---------------- 音量：保存 / 校验 / 锁定 ----------------

/** 读取并钳制输入框音量（0-30），非法返回 null。 */
function ltVolRead() {
  const el = document.getElementById("ltp-set_vol-vol");
  const n = el ? Number(String(el.value || "").trim()) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.min(30, Math.max(0, Math.round(n)));
}

/** 音量 +/−：先改输入框，再走本地落盘 + 3 秒防抖下发。 */
function ltVolStep(step) {
  const d = ltCur();
  if (!d) { toast("先添加一台设备"); return; }
  const el = document.getElementById("ltp-set_vol-vol");
  const cur = el ? Number(String(el.value || "").trim()) : NaN;
  const base = Number.isFinite(cur) ? cur : (typeof d.volume === "number" ? d.volume : 30);
  const next = Math.min(30, Math.max(0, base + step));
  if (el) el.value = String(next);
  ltVolCommit();
}

/** 输入框变化入口。 */
function ltVolInput() { ltVolCommit(); }

/** 改动后先把音量存进本地档案，再 3 秒防抖统一下发设备（连续调整只保留最后一次）。 */
async function ltVolCommit() {
  const d = ltCur();
  const vol = ltVolRead();
  if (!d || vol === null) return;
  LT.volDirty = true;
  LT.volTarget = d.id;
  ltVolPendingTip(vol);
  try {
    await apiPost("/api/modules/light/device/volume", { device_id: d.id, volume: vol });
    const local = LT.devices.find((x) => x.id === d.id);
    if (local) local.volume = vol;
  } catch (e) { /* 本地保存失败，下次调整再补 */ }
  ltVolSchedule();
}

function ltVolSchedule() {
  clearTimeout(LT.volTimer);
  LT.volTimer = setTimeout(ltVolApply, 3000);
}

/** 防抖到期：把本地保存的音量统一下发到设备。 */
async function ltVolApply() {
  const d = ltCur();
  const vol = ltVolRead();
  if (!d || vol === null || d.id !== LT.volTarget) return;
  LT.volDirty = false;
  if (LT.busy) { ltVolSchedule(); return; } // 上一条指令还在跑，顺延一拍
  const tip = document.getElementById("lt-vol-tip");
  if (tip) { tip.className = "lt-vol-tip"; tip.innerText = "下发中…"; }
  LT.busy = true;
  LT.busyAt = Date.now();
  let res;
  try {
    res = await apiPost("/api/modules/light/cmd", { device_id: d.id, action: "set_vol", params: [vol] });
  } catch (e) {
    LT.busy = false;
    toast("音量下发失败：本地服务未响应");
    ltVolCheck();
    return;
  }
  LT.busy = false;
  if (!res || !res.success || (res.data && res.data.ok === false)) {
    toast((res && res.message) || "音量下发失败", 3000);
    ltVolCheck();
    return;
  }
  await ltSyncDevices();
  ltSyncVol(true);
}

function ltVolPendingTip(vol) {
  const tip = document.getElementById("lt-vol-tip");
  if (!tip) return;
  tip.className = "lt-vol-tip pending";
  tip.innerText = `已保存 ${vol} · 3 秒后下发`;
}

/** 锁定开关：写进设备配置，之后每次下发播放指令前都会自动校验。 */
async function ltVolLock(el) {
  const d = ltCur();
  if (!d) {
    el.checked = false;
    return;
  }
  const on = !!el.checked;
  let res;
  try {
    res = await apiPost("/api/modules/light/device/volume", { device_id: d.id, lock: on });
  } catch (e) {
    el.checked = !on;
    toast("保存失败：本地服务未响应");
    return;
  }
  if (!res || !res.success) {
    el.checked = !on;
    toast((res && res.message) || "保存失败");
    return;
  }
  await ltSyncDevices();
  ltVolState();
  toast(on ? "已锁定：下发播放指令前会校验音量" : "已取消音量锁定", 2400);
  if (on) ltVolCheck();
}

/** 把保存值填回输入框（同一台设备且非强制时不覆盖用户正在改的数字）。 */
function ltSyncVol(force) {
  const d = ltCur();
  const el = document.getElementById("ltp-set_vol-vol");
  const lock = document.getElementById("lt-vol-lock");
  if (!d) return;
  if (el && (force || LT.volFor !== d.id)) {
    el.value = String(typeof d.volume === "number" ? d.volume : Number(el.value || 30));
    LT.volFor = d.id;
  }
  if (lock) lock.checked = !!d.volume_lock;
  ltVolState();
  if (d.connected) ltVolCheck();
}

/** 只更新状态文字，不发查询；有待下发改动时保留「待下发」提示。 */
function ltVolState() {
  const d = ltCur();
  const tip = document.getElementById("lt-vol-tip");
  if (!tip) return;
  if (LT.volDirty) return;
  if (!d || typeof d.volume !== "number") {
    tip.className = "lt-vol-tip";
    tip.innerText = d ? "未保存" : "";
    return;
  }
  tip.className = "lt-vol-tip";
  tip.innerText = `已保存 ${d.volume}${d.volume_lock ? " · 锁定" : ""}`;
}

/** 校验：真读一次设备音量（0x43），跟保存值比对。 */
async function ltVolCheck() {
  const d = ltCur();
  const tip = document.getElementById("lt-vol-tip");
  if (!d || !tip || typeof d.volume !== "number" || !d.connected) return;
  const want = d.id;
  let res;
  try {
    res = await apiPost("/api/modules/light/vol_check", { device_id: d.id });
  } catch (e) {
    return;
  }
  const now = ltCur();
  if (!now || now.id !== want) return; // 期间换了设备，别把结果显示到别人身上
  if (!res || !res.success) {
    tip.className = "lt-vol-tip warn";
    tip.innerText = `已保存 ${d.volume} · 没连上，未校验`;
    return;
  }
  const v = res.data || {};
  if (typeof v.current !== "number") {
    tip.className = "lt-vol-tip warn";
    tip.innerText = `已保存 ${v.saved} · 设备没回音量`;
    return;
  }
  if (v.current === v.saved) {
    tip.className = "lt-vol-tip ok";
    tip.innerText = `已保存 ${v.saved} · 设备一致`;
  } else {
    tip.className = "lt-vol-tip warn";
    tip.innerText = `设备当前 ${v.current}，保存 ${v.saved} · 不一致`;
  }
}

/** 记住曲目区选的是第几首、什么模式（界面重绘后不跳回第 1 首）。 */
function ltGdgjRemember() {
  const t = document.getElementById("ltp-track");
  LT.gdgjSel = { track: t ? Number(t.value) || 1 : 1 };
}

/** 「曲目」区：把选中的曲目循环下发到当前设备。 */
async function ltGdgj(btn) {
  const d = ltCur();
  if (!d) {
    toast("先添加一台设备");
    return;
  }
  // 连接由后端 ensure_connected 兜底：未连接自动建连，真连不上再报错，不在前端拦截。
  const selEl = document.getElementById("ltp-track");
  const wantTrack = selEl ? Number(selEl.value) || 1 : 1;
  const text = `GDGJ-${d.name || d.host}-曲目-${wantTrack}`;
  ltGdgjRemember();
  if (LT.busy && LT.busyAt && Date.now() - LT.busyAt > 6000) LT.busy = false;
  if (LT.busy) {
    toast("上一条指令还在下发，稍等", 1500);
    return;
  }

  LT.busy = true;
  LT.busyAt = Date.now();
  if (btn) btn.classList.add("disabled");
  let res;
  try {
    res = await apiPost("/api/modules/light/gdgj", { device_id: d.id, text });
  } catch (e) {
    LT.busy = false;
    if (btn) btn.classList.remove("disabled");
    toast("下发失败：本地服务未响应");
    return;
  }
  LT.busy = false;
  if (btn) btn.classList.remove("disabled");

  if (!res || !res.success) {
    toast((res && res.message) || "下发失败", 4000);
    ltRefreshLogs();
    return;
  }
  const r = res.data || {};
  if (r.ok === false) {
    toast(r.error || "下发失败", 4000);
    ltRefreshLogs();
    return;
  }
  // 组合播放没有应答字节，后端下发后会采样几次「在播第几曲」。
  // 注意：部分机型组合播放时根本不上报曲目号（DH 恒为 0，但确实在响），
  // 所以「没问到/问到 0」只能当中性结果，不能据此说"没播"。
  const vol = typeof r.device_volume === "number" ? r.device_volume : null;
  const volTip = vol !== null && vol <= 3 ? `；当前音量 ${vol} 偏小，听不清就调到 5 以上` : "";
  const track = typeof r.playing_track === "number" ? r.playing_track : 0;
  if (r.fallback === "folder") {
    toast(`${text} 已下发。这首不在原来的文件夹里，已自动换个文件夹重发`, 5000);
    ltRefreshLogs();
    return;
  }
  if (r.fallback === "combo" || r.fallback === "play_track") {
    // 第一条指令这一发从头到尾没响过，后端已经换了另一种方式重发
    const how = r.fallback === "combo" ? "组合播放" : "指定曲目";
    toast(
      `${text} 已下发。这条指令它没播，已改用「${how}」重发；要是它一直循环，点「停止」即可`,
      5200
    );
    ltRefreshLogs();
    return;
  }
  // 第 3 段写 0 = 循环：播就一直播，只有「停止」能结束
  if (r.want_loop === true) {
    if (r.playing === false) {
      if (r.missed_file) {
        toast(`${text} 已下发，但设备说找不到这首；请确认设备内第 ${r.want_track} 首是否存在、编号是否正确`, 6500);
      } else {
        toast(`${text} 已下发 · 循环已开`, 2200);
      }
    } else if (r.playing === true) {
      toast(`${text} 已下发，第 ${r.want_track} 曲正在循环播，点「停止」才会停${volTip}`, 6000);
    } else {
      toast(`${text} 已下发循环指令；设备没回报播放状态，听到声音就是循环起来了${volTip}`, 6000);
    }
    ltRefreshLogs();
    return;
  }
  if (r.playing === true && track > 0 && track !== r.want_track) {
    toast(`${text} 已下发，但设备当前播报第 ${track} 曲，不是第 ${r.want_track} 曲，检查曲目号`, 6000);
  } else if (r.playing === true) {
    // 曲目号为 0 = 这台机型不回报曲目号，但 0x42 已经确认「正在播放」
    toast(`${text} 已下发，设备正在播放${track > 0 ? `第 ${r.want_track} 曲` : "（这台机型不回报曲目号）"}${volTip}`, 4200);
  } else if (r.playing === false) {
    if (r.missed_file) {
      // 设备明说「未找到指定文件」：这是真问题，得说清楚去哪找
      toast(
        `${text} 已下发，但设备说找不到这首。先确认设备里到底几首、曲目编号是否正确`,
        6500
      );
    } else {
      // 只是采样时已经播完（提示音很短），不是失败，别弹红的
      toast(`${text} 已下发 · 已播完`, 2200);
    }
  } else {
    toast(`${text} 已下发。设备没回报播放状态（连接可能不稳），听到声音就是正常的${volTip}`, 6000);
  }
  ltRefreshLogs();
}

/** 停止：直接下发 0x16，取消当前播放（这颗芯片停止时会顺手把警灯关掉）。 */
async function ltStop(btn) {
  await ltCmd("stop", btn);
}

/** 静音：音量一键归 0（0x06 + 参数 0），并把「设定音量」的输入框同步成 0。 */
async function ltMute(btn) {
  const d = ltCur();
  if (!d) { toast("先添加一台设备"); return; }
  // 静音同样是应急动作：没连上也让后端自动建连
  if (LT.busy && LT.busyAt && Date.now() - LT.busyAt > 6000) LT.busy = false;
  if (LT.busy) { toast("上一条指令还在下发，稍等", 1500); return; }

  LT.busy = true;
  LT.busyAt = Date.now();
  if (btn) btn.classList.add("disabled");
  let res;
  try {
    res = await apiPost("/api/modules/light/cmd", { device_id: d.id, action: "set_vol", params: [0] });
  } catch (e) {
    LT.busy = false;
    if (btn) btn.classList.remove("disabled");
    toast("静音失败：本地服务未响应");
    return;
  }
  LT.busy = false;
  if (btn) btn.classList.remove("disabled");

  if (!res || !res.success) {
    toast((res && res.message) || "静音失败", 4000);
    ltRefreshLogs();
    return;
  }
  toast("已静音：音量 0（要恢复就把音量调回去）", 2600);
  ltRefreshLogs();
  await ltSyncDevices();
  ltSyncVol(true);
}

async function ltCmd(key, btn) {
  const d = ltCur();
  if (!d) {
    toast("先添加一台设备");
    return;
  }
  // 连接由后端 ensure_connected 兜底：未连接会自动建连，真连不上才返回报错，
  // 前端不再因状态滞后把指令拦下（心跳探活摘除死连接后，下次下发会自动重连）。
  // 上一次请求卡住时自动放行，避免按钮永久失灵
  if (LT.busy && LT.busyAt && Date.now() - LT.busyAt > 6000) LT.busy = false;
  if (LT.busy) {
    toast("上一条指令还在下发，稍等", 1500);
    return;
  }
  const a = LT.actions.find((x) => x.key === key);
  if (!a) return;

  const body = { device_id: d.id, action: key };
  if (key === "combo_play") {
    const el = document.getElementById("ltp-pairs");
    const text = el ? String(el.value || "").trim() : "";
    if (!text) {
      toast("先填组合，例如 01-02,02-03");
      return;
    }
    body.pairs = text;
  } else if (a.params && a.params.length) {
    const vals = [];
    for (const p of a.params) {
      const el = document.getElementById(`ltp-${a.key}-${p.key}`);
      const raw = el ? String(el.value || "").trim() : "";
      const n = Number(raw);
      if (!raw || !Number.isFinite(n)) {
        toast(`${p.label} 要填数字`);
        return;
      }
      if (n < p.min || n > p.max) {
        toast(`${p.label} 要在 ${p.min}-${p.max} 之间`);
        return;
      }
      vals.push(n);
    }
    body.params = vals;
  }

  LT.busy = true;
  LT.busyAt = Date.now();
  if (btn) btn.classList.add("disabled");
  let res;
  try {
    res = await apiPost("/api/modules/light/cmd", body);
  } catch (e) {
    LT.busy = false;
    if (btn) btn.classList.remove("disabled");
    toast("下发失败：本地服务未响应");
    return;
  }
  LT.busy = false;
  if (btn) btn.classList.remove("disabled");

  if (!res || !res.success) {
    toast((res && res.message) || "下发失败", 4000);
    ltRefreshLogs();
    return;
  }
  const r = res.data || {};
  if (r.ok === false) {
    toast(r.error || "下发失败", 4000);
    ltRefreshLogs();
    return;
  }
  // 音量加减：失败不动，成功才把「设定音量」的数字跟着 ±1，点了有可见反馈
  let volTip = "";
  if (key === "vol_up" || key === "vol_down") {
    const el = document.getElementById("ltp-set_vol-vol");
    const cur = el ? Number(String(el.value || "").trim()) : NaN;
    if (Number.isFinite(cur)) {
      const next = Math.min(30, Math.max(0, cur + (key === "vol_up" ? 1 : -1)));
      el.value = String(next);
      volTip = `音量 ${next}`;
    }
  }
  const bits = [`${r.name || a.name} → ${d.name}`];
  if (r.ms !== null && r.ms !== undefined) bits.push(`${r.ms}ms`);
  if (r.reply) bits.push(r.reply);
  if (volTip) bits.push(volTip);
  toast(bits.join(" · "));
  ltRefreshLogs();
  await ltSyncDevices();
  if (key === "set_vol" || key === "vol_up" || key === "vol_down") {
    ltSyncVol(true);
    if (key === "set_vol") toast(`音量 ${r.volume !== undefined ? r.volume : ""} 已设定并保存`, 2400);
  }
}

/** 只刷新设备连接态，不重渲染指令区（避免清掉用户填的参数）。 */
async function ltSyncDevices() {
  let res;
  try {
    res = await apiGet("/api/modules/light/config");
  } catch (e) {
    return;
  }
  if (!res || !res.success) return;
  const cfg = (res.data && res.data.config) || {};
  LT.devices = cfg.devices || [];
  ltRenderDevices();
  ltRenderTargets();
  ltRenderConn();
}

// ---------------- 设备增删改 ----------------

function ltOpenDevice(id) {
  const d = id ? LT.devices.find((x) => x.id === id) : null;
  const v = d || {
    id: "",
    name: LT.devices.length ? `报警灯 ${LT.devices.length + 1}` : "报警灯",
    host: "192.168.0.7",
    port: 23,
    timeout_ms: 3000,
    auto_off_secs: 0,
    mac: "",
    model: "",
  };
  openModal(d ? "编辑设备" : "添加设备", `
    <div class="lt-form">
      <div class="lt-f"><span class="lt-f-label">名称</span><input class="lt-in lt-in-full" id="ltf-name" value="${escapeHtml(v.name || "")}" placeholder="机房 A 报警灯" /></div>
      <div class="lt-f">
        <span class="lt-f-label">地址</span>
        <input class="lt-in" id="ltf-host" value="${escapeHtml(v.host || "")}" placeholder="192.168.0.7" />
        <span class="lt-colon">:</span>
        <input class="lt-in lt-in-sm" id="ltf-port" value="${escapeHtml(String(v.port || 23))}" />
      </div>
      <div class="lt-f">
        <span class="lt-f-label">超时</span>
        <input class="lt-in lt-in-sm" id="ltf-timeout" value="${escapeHtml(String(v.timeout_ms || 3000))}" />
        <span class="lt-unit">ms</span>
        <span class="lt-f-label">自动熄灭</span>
        <input class="lt-in lt-in-sm" id="ltf-autooff" value="${escapeHtml(String(v.auto_off_secs || 0))}" />
        <span class="lt-unit">秒（0 不自动）</span>
      </div>
      <div class="lt-f">
        <span class="lt-f-label">型号</span>
        <input class="lt-in lt-in-full" id="ltf-model" value="${escapeHtml(v.model || "")}" placeholder="如 USR-K6、YX02S，可留空" />
      </div>
      <div class="lt-f">
        <span class="lt-f-label">MAC</span>
        <input class="lt-in lt-in-full lt-mono" id="ltf-mac" value="${escapeHtml(v.mac || "")}" placeholder="扫描时自动获取，可留空" />
      </div>
      <div class="lt-form-foot">
        <span class="lt-form-msg" id="ltf-msg"></span>
        <button class="btn" onclick="ltProbeForm()">测试连通</button>
        <button class="btn btn-primary" onclick="ltSaveDevice('${escapeHtml(v.id || "")}')">保存</button>
      </div>
    </div>`);
}

function ltFormValues() {
  const get = (id) => {
    const el = document.getElementById(id);
    return el ? String(el.value || "").trim() : "";
  };
  return {
    name: get("ltf-name"),
    host: get("ltf-host"),
    port: Number(get("ltf-port")),
    timeout_ms: Number(get("ltf-timeout")),
    auto_off_secs: Number(get("ltf-autooff")),
    mac: get("ltf-mac"),
    model: get("ltf-model"),
  };
}

/** 新加的设备如果命中旧档案（删了再加 / 重装后再加），如实说恢复了哪几项。 */
function ltAdoptToast(cfg) {
  const ad = cfg && cfg.adopted;
  if (!ad || !Array.isArray(ad.fields) || !ad.fields.length) return false;
  const vol = typeof ad.volume === "number" ? `（音量 ${ad.volume}）` : "";
  toast(
    `已按这台设备的旧档案恢复：${ad.fields.join("、")}${vol}。点「连接」后会把音量写回设备`,
    6000
  );
  return true;
}

function ltFormMsg(text, kind) {
  const el = document.getElementById("ltf-msg");
  if (!el) return;
  el.className = "lt-form-msg" + (kind ? " " + kind : "");
  el.innerText = text;
}

async function ltProbeForm() {
  const v = ltFormValues();
  if (!v.host) {
    ltFormMsg("先填地址", "bad");
    return;
  }
  ltFormMsg("测试中…");
  let res;
  try {
    res = await apiPost("/api/modules/light/probe", {
      host: v.host,
      port: v.port || 23,
      timeout_ms: v.timeout_ms || 3000,
    });
  } catch (e) {
    ltFormMsg("本地服务未响应", "bad");
    return;
  }
  if (!res || !res.success) {
    ltFormMsg((res && res.message) || "测试失败", "bad");
    return;
  }
  const r = res.data || {};
  if (r.ok) ltFormMsg(`可连通 · ${r.ms}ms`, "ok");
  else ltFormMsg(r.error || "连不通", "bad");
}

async function ltSaveDevice(id) {
  const v = ltFormValues();
  if (!v.name) {
    ltFormMsg("名称不能为空", "bad");
    return;
  }
  if (!v.host) {
    ltFormMsg("地址不能为空", "bad");
    return;
  }
  const body = { ...v };
  if (id) body.id = id;
  else delete body.id;
  ltFormMsg("保存中…");
  let res;
  try {
    res = await apiPost("/api/modules/light/device", body);
  } catch (e) {
    ltFormMsg("保存失败：本地服务未响应", "bad");
    return;
  }
  if (!res || !res.success) {
    ltFormMsg((res && res.message) || "保存失败", "bad");
    return;
  }
  const cfg = res.data || {};
  const list = cfg.devices || [];
  const saved = id ? list.find((x) => x.id === id) : list[list.length - 1];
  if (saved) LT.sel = saved.id;
  closeModal();
  // 这台设备以前加过：后端已把档案里的 MAC / 音量 / 锁定捡回来，说清楚是哪几个
  if (!(!id && ltAdoptToast(cfg))) toast(id ? "已保存" : "已添加，点「连接」上线");
  ltLoad();
}

function ltDeleteDevice(id) {
  const d = LT.devices.find((x) => x.id === id);
  if (!d) return;
  if (d.connected) {
    toast("该设备还在连接中，请先断开连接再删除");
    return;
  }
  openModal("删除设备", `
    <div class="lt-form">
      <div class="lt-form-msg">确定删除「${escapeHtml(d.name)}」？下发记录会保留。</div>
      <div class="lt-form-foot">
        <span class="lt-form-msg"></span>
        <button class="btn" onclick="closeModal()">取消</button>
        <button class="btn btn-primary" onclick="ltDoDelete('${escapeHtml(d.id)}')">删除</button>
      </div>
    </div>`);
}

async function ltDoDelete(id) {
  let res;
  try {
    res = await apiPost("/api/modules/light/device/delete", { id });
  } catch (e) {
    toast("删除失败：本地服务未响应");
    return;
  }
  if (!res || !res.success) {
    closeModal();
    toast((res && res.message) || "删除失败");
    return;
  }
  const cfg = res.data || {};
  LT.devices = cfg.devices || [];
  if (LT.sel === id) LT.sel = "";
  closeModal();
  toast("已删除");
  ltLoad();
}

// ---------------- 扫描设备 ----------------

function ltOpenScan() {
  const d = LT.devices[0] || {};
  const guess = String(d.host || "").match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/);
  const subnet = (guess && guess[1]) || LT.localSubnet || "192.168.0";
  const selfIp = LT.localIp ? `本机 ${LT.localIp}` : "本机 IP 未取到";
  const port = d.port || 23;
  const sel = LT.sel && LT.devices.some((x) => x.id === LT.sel) ? LT.sel : (LT.devices[0] || {}).id || "";
  const cur = LT.devices.find((x) => x.id === sel) || {};
  const target = LT.devices.length
    ? `<div class="lt-scan-set">
        <div class="lt-scan-bar lt-scan-target">
          <span class="lt-f-label">设给设备</span>
          <select class="lt-in lt-in-net" id="lts-target" onchange="ltScanTargetChange()">
            ${LT.devices
              .map(
                (x) => `<option value="${escapeHtml(x.id)}" ${x.id === sel ? "selected" : ""}>${escapeHtml(
                  x.name || x.id
                )}（${escapeHtml(x.host)}:${x.port}）</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="lt-scan-bar lt-scan-target">
          <span class="lt-f-label">地址</span>
          <input class="lt-in lt-in-net lt-mono" id="lts-ip" value="${escapeHtml(cur.host || "")}" placeholder="例如 192.168.0.7" />
          <span class="lt-f-label">端口</span>
          <input class="lt-in lt-in-sm" id="lts-port2" value="${escapeHtml(String(cur.port || 23))}" />
          <button class="btn btn-primary" id="lts-set" onclick="ltApplyAddr(this)">设置 IP</button>
        </div>
      </div>`
    : `<div class="lt-scan-empty">清单还是空的：上面直接「开始扫描」，扫到的结果点行尾「添加」就会进清单（可以连续加）；已经知道 IP 就关掉本窗口用「添加设备」手填。</div>`;
  openModal("设备检测", `
    <div class="lt-scan">
      <div class="lt-scan-bar">
        <span class="lt-f-label">网段</span>
        <input class="lt-in lt-in-net" id="lts-subnet" value="${escapeHtml(subnet)}" placeholder="192.168.0" />
        <span class="lt-f-label">端口</span>
        <input class="lt-in lt-in-sm" id="lts-port" value="${escapeHtml(String(port))}" />
        <button class="btn btn-primary" id="lts-go" onclick="ltScan()">开始扫描</button>
      </div>
      ${target}
      <div class="lt-scan-hint" id="lts-hint">${selfIp} · 扫描整个 /24 网段，能建立 TCP 连接的设备会列出来</div>
      <div class="lt-scan-list" id="lts-list"></div>
    </div>`);
  const box = document.querySelector("#modal-root .modal");
  if (box) box.classList.add("lt-modal-scan");
}

async function ltScan() {
  const subEl = document.getElementById("lts-subnet");
  const portEl = document.getElementById("lts-port");
  const hint = document.getElementById("lts-hint");
  const list = document.getElementById("lts-list");
  const go = document.getElementById("lts-go");
  const subnet = subEl ? String(subEl.value || "").trim() : "";
  const port = portEl ? String(portEl.value || "").trim() : "23";
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(subnet)) {
    if (hint) {
      hint.className = "lt-scan-hint bad";
      hint.innerText = "网段格式应为 192.168.0";
    }
    return;
  }
  if (hint) {
    hint.className = "lt-scan-hint";
    hint.innerText = "扫描中…";
  }
  if (list) list.innerHTML = "";
  if (go) {
    go.disabled = true;
    go.classList.add("disabled");
  }
  let res;
  try {
    res = await apiPost("/api/modules/light/scan", { subnet, port });
  } catch (e) {
    if (hint) {
      hint.className = "lt-scan-hint bad";
      hint.innerText = "本地服务未响应";
    }
    if (go) {
      go.disabled = false;
      go.classList.remove("disabled");
    }
    return;
  }
  if (go) {
    go.disabled = false;
    go.classList.remove("disabled");
  }
  if (!res || !res.success) {
    if (hint) {
      hint.className = "lt-scan-hint bad";
      hint.innerText = (res && res.message) || "扫描失败";
    }
    return;
  }
  const data = res.data || {};
  const items = data.items || [];
  if (hint) hint.className = "lt-scan-hint";
  if (!items.length) {
    if (hint) {
      hint.innerText = `${data.subnet || subnet}.1-254 没有发现可连设备（${data.ms || 0}ms）`;
    }
    if (list) {
      list.innerHTML = `<div class="lt-scan-empty">同网段还是扫不到时，逐项确认：设备网口/串口服务器是否已上电联网、设备 TCP 端口（常见 23 / 4001）是否和你填的一致、电脑有没有开着代理或 VPN 的 TUN 模式（会改写内网流量）、Wi-Fi 是否开了客户端隔离。新设备出厂 IP 常见 192.168.0.7，如果它在别的网段，先把电脑改到同网段再扫。</div>`;
    }
    return;
  }
  if (hint) hint.innerText = `发现 ${items.length} 台 · 用时 ${data.ms || 0}ms`;
  if (list) {
    list.innerHTML = items
      .map((it) => {
        const addr = `${it.host}:${it.port}`;
        const tgt = ltScanTargetId();
        const isTarget = !!it.known_id && it.known_id === tgt;
        const setBtn = tgt
          ? `<button class="lt-pgo alt" onclick="ltFillAddr('${escapeHtml(it.host)}', ${it.port})">填入</button>`
          : "";
        const known = it.known_id
          ? `<span class="lt-scan-known">${isTarget ? "就是这台" : "已在清单"}</span>`
          : `<button class="lt-pgo" onclick="ltScanAdd('${escapeHtml(it.host)}', ${it.port}, '${escapeHtml(it.mac || "")}', this)">添加</button>`;
        const op = setBtn + known;
        const mac = it.mac
          ? `<span class="lt-scan-mac lt-mono" title="点击复制 MAC" onclick="ltCopyText('${escapeHtml(it.mac)}','MAC')">${escapeHtml(it.mac)}</span>
             <span class="lt-scan-copy" onclick="ltCopyText('${escapeHtml(it.mac)}','MAC')">复制</span>`
          : `<span class="lt-scan-mac-none">MAC 未取到</span>`;
        return `<div class="lt-scan-row">
          <span class="lt-scan-dot"></span>
          <div class="lt-scan-body">
            <div class="lt-scan-line">
              <span class="lt-scan-addr lt-mono">${escapeHtml(addr)}</span>
              <span class="lt-scan-ms">${it.ms}ms</span>
              <span class="lt-scan-op">${op}</span>
            </div>
            <div class="lt-scan-sub">${mac}</div>
          </div>
        </div>`;
      })
      .join("");
  }
}

function ltScanTargetId() {
  const el = document.getElementById("lts-target");
  return el ? String(el.value || "").trim() : "";
}

/// 把某一行扫到的地址填进上面的「地址/端口」输入框，用户确认后再点「设置 IP」。
function ltFillAddr(host, port) {
  const ipEl = document.getElementById("lts-ip");
  const pEl = document.getElementById("lts-port2");
  if (!ipEl) return;
  ipEl.value = host;
  if (pEl) pEl.value = String(port);
  ipEl.focus();
  toast(`已填入 ${host}:${port}，确认后点「设置 IP」`);
}

/// 切换「设给设备」时，把输入框回填成那台设备当前的地址。
function ltScanTargetChange() {
  const id = ltScanTargetId();
  const dev = LT.devices.find((d) => d.id === id);
  const ipEl = document.getElementById("lts-ip");
  const pEl = document.getElementById("lts-port2");
  if (!dev || !ipEl) return;
  ipEl.value = dev.host || "";
  if (pEl) pEl.value = String(dev.port || 23);
}

/// 校验手填地址后写回选中的设备（名称/超时/自动熄灭都不动）。
async function ltApplyAddr(btn) {
  const id = ltScanTargetId();
  if (!id) {
    toast("先在设备列表添加一台灯，再回来设 IP");
    return;
  }
  const dev = LT.devices.find((d) => d.id === id) || {};
  const host = lmVal2("lts-ip");
  const portRaw = lmVal2("lts-port2");
  if (!host) {
    toast("先填设备地址");
    return;
  }
  if (!/^[0-9A-Za-z._:-]+$/.test(host)) {
    toast("地址只能是 IP 或主机名");
    return;
  }
  const port = Number(portRaw || 23);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    toast("端口需在 1–65535 之间");
    return;
  }
  if (dev.host === host && Number(dev.port) === port) {
    toast("这台已经是该地址");
    return;
  }
  if (btn) {
    btn.disabled = true;
    btn.innerText = "设置中…";
  }
  let res = null;
  try {
    res = await apiPost("/api/modules/light/device", { id, host, port });
  } catch (e) {
    res = null;
  }
  if (btn) {
    btn.disabled = false;
    btn.innerText = "设置 IP";
  }
  if (!res || !res.success) {
    toast((res && res.message) || "设置失败");
    return;
  }
  toast(`已把「${dev.name || "设备"}」的地址改成 ${host}:${port}`);
  LT.sel = id;
  await ltLoad();
  await ltScan();
}

function lmVal2(id) {
  const el = document.getElementById(id);
  return el ? String(el.value || "").trim() : "";
}

async function ltScanAdd(host, port, mac, btn) {
  if (btn) {
    btn.disabled = true;
    btn.innerText = "添加中…";
  }
  const name = `报警灯 ${LT.devices.length + 1}`;
  const body = { name, host, port };
  if (mac) body.mac = mac;
  let res;
  try {
    res = await apiPost("/api/modules/light/device", body);
  } catch (e) {
    toast("添加失败：本地服务未响应");
    if (btn) {
      btn.disabled = false;
      btn.innerText = "添加";
    }
    return;
  }
  if (!res || !res.success) {
    toast((res && res.message) || "添加失败");
    if (btn) {
      btn.disabled = false;
      btn.innerText = "添加";
    }
    return;
  }
  const cfg = res.data || {};
  const list = cfg.devices || [];
  const added = list[list.length - 1];
  if (added) LT.sel = added.id;
  if (!ltAdoptToast(cfg)) toast(`已添加 ${host}:${port}，回列表点「连接」上线`);
  await ltLoad();
  // 留在弹窗里，重建「设给设备」下拉并重扫一遍，方便接着加下一台
  ltOpenScan();
  ltScan();
}

/// 复制文本到剪贴板（localhost 下 clipboard API 可用，否则退回 execCommand）。
async function ltCopyText(text, label) {
  const val = String(text || "").trim();
  if (!val) {
    toast("没有可复制的内容");
    return;
  }
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(val);
      ok = true;
    }
  } catch (e) {
    ok = false;
  }
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = val;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, val.length);
      ok = document.execCommand("copy");
      ta.remove();
    } catch (e) {
      ok = false;
    }
  }
  toast(ok ? `已复制${label ? " " + label : ""}：${val}` : "复制失败，请手动选中复制");
}

/** 复制单条下发记录：拼成便于排查的多行文本，写入剪贴板，按钮短暂反馈「已复制」。 */
async function ltCopyLog(idx, btn) {
  const it = LT.logItems[idx];
  if (!it) {
    toast("记录已刷新，请重新选择");
    return;
  }
  const ok = it.ok !== false;
  const ms = it.ms === null || it.ms === undefined ? "—" : `${it.ms}ms`;
  const lines = [
    "【灯控下发记录】",
    `时间：${it.time || "—"}`,
    `设备：${it.device || "—"}${it.addr ? `（${it.addr}）` : ""}`,
    `多维表格类型：${it.base_type || "—"}`,
    `指令：${it.name || it.action || "—"}${it.action ? `（${it.action}）` : ""}`,
    `持续时间：${it.duration || "—"}`,
    `命令字：${it.cmd || "—"}`,
    `发送帧：${it.frame || "—"}`,
    `耗时：${ms}`,
    `结果：${ok ? "成功" : "失败"}${it.note ? `（${it.note}）` : ""}`,
  ];
  if (it.error) lines.push(`错误：${it.error}`);
  const reply = it.reply_raw || it.reply || "";
  if (reply) lines.push(`回包：${reply}`);
  if (it.text) lines.push(`群消息：${it.text}${it.hit ? `（命中 ${it.hit}）` : ""}`);
  const text = lines.join("\n");

  let done = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      done = true;
    }
  } catch (e) {
    done = false;
  }
  if (!done) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      done = document.execCommand("copy");
      ta.remove();
    } catch (e) {
      done = false;
    }
  }
  if (btn) {
    const old = btn.innerText;
    btn.innerText = done ? "已复制" : "失败";
    setTimeout(() => { btn.innerText = old; }, 1600);
  }
  toast(done ? "本条记录已复制" : "复制失败，请手动选中复制");
}

// ---------------- 全局开关 / 探测 / 记录 ----------------

async function ltProbe(id) {
  const d = LT.devices.find((x) => x.id === id);
  if (!d) return;
  ltSetStat(id, "wait", "测试中…");
  let res;
  try {
    res = await apiPost("/api/modules/light/probe", { id });
  } catch (e) {
    ltSetStat(id, "bad", "未响应");
    toast("测试失败：本地服务未响应");
    return;
  }
  if (!res || !res.success) {
    ltSetStat(id, "bad", "测试失败");
    toast((res && res.message) || "测试失败");
    return;
  }
  const r = res.data || {};
  if (r.ok) {
    ltSetStat(id, "ok", "可连通");
    toast(`${d.host}:${d.port} 可连通 · ${r.ms}ms`);
  } else {
    ltSetStat(id, "bad", "连不通");
    toast(r.error || "连不通");
  }
}

function ltSwitchLogTab(tab) {
  LT.logTab = tab;
  ["cmd", "push", "heartbeat"].forEach((name) => {
    const el = document.getElementById(`lt-tab-${name}`);
    if (el) el.classList.toggle("active", name === tab);
  });
  LT.logSig = "";
  ltRefreshLogs();
}

async function ltClearLogs() {
  if (!window.confirm("确定清空全部下发记录、推送记录与心跳记录？该操作不可恢复。")) return;
  try {
    const r = await apiPost("/api/modules/light/logs/clear", {});
    if (r && r.success) {
      LT.logSig = "";
      ltRefreshLogs(true);
      toast("已清空记录");
    } else {
      toast((r && r.message) || "清空失败");
    }
  } catch (e) {
    toast("清空失败：" + (e.message || e));
  }
}

async function ltRefreshLogs(quiet) {
  const box = document.getElementById("lt-logs");
  if (!box) return;
  const isHb = LT.logTab === "heartbeat";
  const isPush = LT.logTab === "push";
  const kind = isHb ? "heartbeat" : isPush ? "push" : "cmd";
  let res;
  try {
    res = await apiGet(`/api/modules/light/logs?limit=20&kind=${kind}`);
  } catch (e) {
    return;
  }
  if (!res || !res.success) return;
  const now = Date.now();
  const items = ((res.data && res.data.items) || []).filter((it) => !isHb || !it.t || now - Number(it.t) <= 3 * 60 * 1000);
  // 内容没变就不重绘：轮询每 2 秒一次，重绘会打断悬停和选中
  const sig = `${kind}|` + (isPush
    ? JSON.stringify(items)
    : items.map((it) => `${it.t}|${it.time}|${it.name}|${it.ok}|${it.note || ""}|${it.text || ""}|${it.ms}|${it.base_type || ""}`).join(";"));
  if (quiet && sig === LT.logSig) return;
  LT.logSig = sig;
  LT.logItems = items;
  // 事件弹框与当前日志 Tab（下发/心跳）无关，拿到新条目就检测一次。
  if (kind === "cmd") ltDetectBaseEvents(items);
  if (!items.length) {
    box.innerHTML = `<div class="lt-empty">暂无记录</div>`;
    return;
  }
  if (isPush) {
    const head = `<div class="lt-log-row push head">
      <span>时间</span><span>来源应用</span><span>App ID</span><span>事件类型</span><span>表格类型</span><span>文档标识</span><span>数据表</span><span>状态</span><span class="lt-log-copy-col">报文</span>
    </div>`;
    const rows = items.map((it, idx) => {
      const full = String(it.time || "");
      const when = full.length >= 19 ? full.slice(11, 19) : full;
      const eventType = String(it.event_type || "unknown");
      const fileToken = String(it.file_token || "—");
      const tableId = String(it.table_id || "—");
      const appId = String(it.app_id || "—");
      const raw = ltPushRaw(it);
      return `<div class="lt-push-item">
        <div class="lt-log-row push">
          <span class="lt-mono" title="${escapeHtml(full)}">${escapeHtml(when)}</span>
          <span class="lt-log-dev" title="${escapeHtml(it.app_name || "")}">${escapeHtml(it.app_name || "—")}</span>
          <span class="lt-log-reply lt-mono" title="${escapeHtml(appId)}">${escapeHtml(appId)}</span>
          <span class="lt-log-text" title="${escapeHtml(eventType)}">${escapeHtml(eventType)}</span>
          <span class="lt-res" title="${escapeHtml(it.base_type || "多维表格（未绑定）")}">${escapeHtml(it.base_type || "多维表格（未绑定）")}</span>
          <span class="lt-log-reply" title="${escapeHtml(fileToken)}">${escapeHtml(fileToken)}</span>
          <span class="lt-log-reply" title="${escapeHtml(tableId)}">${escapeHtml(tableId)}</span>
          <span class="lt-ok">已接收</span>
          <span class="lt-log-copy-col"><button class="lt-log-copy" title="复制原始报文" onclick="ltCopyPush(${idx})">复制</button></span>
        </div>
        <details class="lt-push-raw"><summary>原始报文</summary><pre>${escapeHtml(raw)}</pre></details>
      </div>`;
    }).join("");
    box.innerHTML = head + rows;
    return;
  }
  if (isHb) {
    const head = `<div class="lt-log-row hb head">
      <span>时间</span><span>设备</span><span>状态</span><span>回包/错误</span><span>耗时</span>
    </div>`;
    const rows = items
      .map((it) => {
        const full = String(it.time || "");
        const when = full.length >= 19 ? full.slice(11, 19) : full;
        const ok = it.ok !== false;
        const note = it.note ? String(it.note) : ok ? "在线" : "无应答";
        const err = it.error ? String(it.error) : "";
        const replyRaw = it.reply_raw ? String(it.reply_raw) : "";
        const ms = it.ms === null || it.ms === undefined ? "—" : `${it.ms}ms`;
        const detail = replyRaw || err || "—";
        return `<div class="lt-log-row hb">
          <span class="lt-mono" title="${escapeHtml(full)}">${escapeHtml(when)}</span>
          <span class="lt-log-dev" title="${escapeHtml(it.addr || "")}">${escapeHtml(it.device || "")}</span>
          <span class="${ok ? "lt-ok" : "lt-bad"}" title="${escapeHtml(err || note)}">${escapeHtml(note)}</span>
          <span class="lt-log-reply" title="${escapeHtml(detail)}">${escapeHtml(detail)}</span>
          <span class="lt-res">${escapeHtml(ms)}</span>
        </div>`;
      })
      .join("");
    box.innerHTML = head + rows;
    return;
  }
  const head = `<div class="lt-log-row head">
    <span>时间</span><span>消息</span><span>表格类型</span><span>持续时间</span><span>设备</span><span>指令</span><span>帧</span><span>耗时</span><span>回包</span><span>结果</span><span class="lt-log-copy-col">复制</span>
  </div>`;
  const rows = items
    .map((it, idx) => {
      const full = String(it.time || "");
      const when = full.length >= 19 ? full.slice(11, 19) : full;
      const ok = it.ok !== false;
      const note = it.note ? String(it.note) : "";
      const text = it.text ? String(it.text) : "";
      const duration = it.duration !== null && it.duration !== undefined && String(it.duration).trim() !== "" ? String(it.duration) : "";
      const resText = !ok ? "失败" : note || "成功";
      const resTitle = !ok ? String(it.error || "失败") : note ? `${note}：${it.error || ""}` : "成功";
      const reply = it.reply ? String(it.reply) : "";
      const replyRaw = it.reply_raw ? String(it.reply_raw) : "";
      const ms = it.ms === null || it.ms === undefined ? "—" : `${it.ms}ms`;
      return `<div class="lt-log-row">
        <span class="lt-mono" title="${escapeHtml(full)}">${escapeHtml(when)}</span>
        <span class="lt-log-text" title="${escapeHtml(text || "没有消息内容")}">${escapeHtml(text || "—")}</span>
        <span class="lt-res" title="${escapeHtml(it.base_type || "")}">${escapeHtml(it.base_type || "—")}</span>
        <span class="lt-res lt-mono" title="${escapeHtml(duration)}">${escapeHtml(duration || "—")}</span>
        <span class="lt-log-dev" title="${escapeHtml(it.addr || "")}">${escapeHtml(it.device || "")}</span>
        <span class="lt-res">${escapeHtml(it.name || it.action || "")}</span>
        <span class="lt-frame lt-mono" title="${escapeHtml(it.frame || "")}">${escapeHtml(it.frame || "—")}</span>
        <span class="lt-res">${escapeHtml(ms)}</span>
        <span class="lt-log-reply" title="${escapeHtml(replyRaw || reply)}">${escapeHtml(reply || "—")}</span>
        <span class="${!ok ? "lt-bad" : note ? "lt-note" : "lt-ok"}" title="${escapeHtml(resTitle)}">${escapeHtml(resText)}</span>
        <span class="lt-log-copy-col"><button class="lt-log-copy" title="复制本条记录用于排查" onclick="ltCopyLog(${idx}, this)">复制</button></span>
      </div>`;
    })
    .join("");
  box.innerHTML = head + rows;
}

function ltPushRaw(it) {
  if (it && typeof it.raw_payload === "string" && it.raw_payload) return it.raw_payload;
  // 兼容本次升级前的历史记录：旧日志只保存了解析后的 payload。
  return JSON.stringify((it && it.payload) || {}, null, 2);
}

async function ltCopyPush(idx) {
  const it = LT.logItems[idx];
  if (!it) {
    toast("记录已刷新，请重新选择");
    return;
  }
  await ltCopyText(ltPushRaw(it), "原始报文");
}

// 事件条目只登记去重、写入日志列表，不再弹出通知框；首屏历史条目同样只登记。
function ltDetectBaseEvents(items) {
  if (!Array.isArray(items)) return;
  if (!LT.logEventSeen) LT.logEventSeen = new Set();
  for (const it of items) {
    if (it.event !== true) continue;
    const key = it.t || it.hit || `${it.time || ""}|${it.text || ""}`;
    if (!key) continue;
    LT.logEventSeen.add(key);
  }
  LT.logEventReady = true;
}

