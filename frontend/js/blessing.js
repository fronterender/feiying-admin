/* =========================================================
   祝福卡片：入职 / 生日 / 节日 / 入职周年 四类场景
   - 卡片用飞书 interactive 卡片 JSON 描述，改 JSON 右侧即时渲染
   - 今日待发按成员信息计算：本人 / 直属上级 / 群聊
   - 发送后进入底部历史记录，撤回不做本地时限拦截（超时由飞书接口报错）、失败可重发
   ========================================================= */

const BL_SCENES = [
  { key: "onboard", name: "入职祝福", icon: "🎉", badge: "入职", tip: "入职当天发给新人，可同时告知直属上级", file: "onboarding" },
  { key: "birthday", name: "生日祝福", icon: "🎂", badge: "生日", tip: "生日当天发给员工本人与直属上级", file: "birthday" },
  { key: "festival", name: "节日祝福", icon: "🎊", badge: "节日", tip: "节日当天发到团队群，也可给直属上级补一条", file: "festival" },
  { key: "anniversary", name: "入职周年", icon: "🏅", badge: "周年", tip: "入职满 N 年及以上，每年入职日发送", file: "anniversary" },
];

const BL = {
  cfg: null,
  scene: "onboard",
  target: "self",
  vars: { name: "李思远", leader: "王大力", join_date: "2026-09-01", emp_no: "FE-2026-0912", years: 3, date: "", birthday: "07-18", company: "飞鹰服务辅助平台", dept: "技术飞鹰", festival: "冬至", members: 42, chat_name: "技术飞鹰全员群" },
  credId: "",
  mode: "app",
  loaded: false,
  sending: false,
  jsonTimer: 0,
  saveTimer: 0,
  hist: [],
  histMeta: null,
  histTimer: 0,
  histDays: 7,
  dirty: false,
  saved: {},
  org: { users: [], depts: [], loadedAt: 0, birthdayLoaded: 0, error: "", loading: false, progress: null },
  progressTimer: null,
  progressBusy: false,
  meta: null,
  noteTimer: 0,
  onboard: [],
  tp: { tab: "person", kw: "", sel: { person: [], dept: [], chat: [], group: [] } },
  lastSendAt: 0,
  groups: null,
  userGroups: null,
  deptOpen: { "0": true },
};


function blToday() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function blSceneMeta(key) {
  return BL_SCENES.find((s) => s.key === key) || BL_SCENES[0];
}

/** 地址栏标识：场景 + 身份，随时可复制/刷新回到当前视图。 */
function blSyncUrl() {
  try {
    if (typeof currentModule !== "undefined" && currentModule !== "blessing") return;
    let qs = `?page=blessing&scene=${encodeURIComponent(BL.scene)}`;
    if (BL.target === "leader") qs += "&target=leader";
    history.replaceState(null, "", qs);
  } catch (e) { /* 内嵌窗口不允许改地址时忽略 */ }
}

/* ---------------- 页面 ---------------- */

async function renderBlessing(m) {
  // 先读地址栏参数：OpenModule 不 await 本函数，随后的 navSetPath 会把 ?scene= 抹掉
  const sp = new URLSearchParams(location.search);
  const qScene = sp.get("scene");
  if (qScene && BL_SCENES.some((x) => x.key === qScene)) BL.scene = qScene;
  const qTarget = sp.get("target");
  if (qTarget === "leader" || qTarget === "self") BL.target = qTarget;

  const area = document.getElementById("content");
  area.classList.remove("audit-mode");
  area.classList.add("blessing-mode");
  if (!BL.loaded) {
    let cfg = null;
    try { cfg = await apiGet("/api/modules/blessing/config"); } catch (e) { cfg = null; }
    BL.cfg = (cfg && cfg.data) || {};
    if (!BL.cfg.templates) BL.cfg.templates = {};
    if (!BL.cfg.scenes) BL.cfg.scenes = {};
    if (!BL.cfg.roster) BL.cfg.roster = [];
    if (!BL.cfg.festival) BL.cfg.festival = { name: "冬至", chatId: "", chatName: "技术飞鹰全员群", members: 0 };
    if (!BL.cfg.auto) BL.cfg.auto = { enabled: false, time: "09:30", lastRun: "" };
    if (!BL.cfg.identity) BL.cfg.identity = {};
    BL.loaded = true;
    BL.credId = BL.cfg.identity.credId || "";
    BL.mode = BL.cfg.identity.mode || "app";
    BL.vars.date = blToday();
    const f = BL.cfg.festival;
    if (f) {
      BL.vars.festival = f.name || "冬至";
      BL.vars.members = f.members || 0;
      BL.vars.chat_name = f.chatName || "";
    }
    const first = (BL.cfg.roster || [])[0];
    if (first) {
      BL.vars.dept = first.dept || BL.vars.dept;
    }
  }

  area.innerHTML = `
    <div class="bl-wrap">
      <div class="bl-sticky">
      <div class="bl-banner">
        <div class="bl-banner-l">
          <div class="bl-banner-icon" id="bl-banner-icon">🎉</div>
          <div class="bl-banner-main">
            <div class="bl-banner-title"><span id="bl-banner-title">入职祝福</span><em id="bl-banner-target">· 本人模板</em>
              <span class="bl-banner-pill">当前仅编辑这一张卡</span>
            </div>
            <div class="bl-banner-sub">卡片由 JSON 定义，改一行右侧立刻变，发送的就是你看到的这份。</div>
          </div>
        </div>
        <div class="bl-banner-r">
          <div class="bl-cred-box">
            <select id="bl-cred" onchange="blOnCredChange()"></select>
          </div>
          <div class="bl-seg" id="bl-mode-seg">
            <button onclick="blSetMode('app')">应用身份</button>
            <button onclick="blSetMode('user')">用户身份</button>
          </div>
        </div>
      </div>

      <div class="bl-scenebar">
        <div class="bl-tabs" id="bl-scenes"></div>
      </div>
      </div>

      <div class="bl-grid3">
        <div class="bl-card bl-json-card" id="bl-json-card">
          <div class="bl-card-head">
            <div id="bl-targets"></div>
            <span class="bl-head-fill"></span>
            <button class="bl-mini" id="bl-bdkey" onclick="blOpenBirthdayKey()" style="display:none">字段</button>
            <span class="bl-json-pill" id="bl-json-pill">● JSON 合法</span>
          </div>
          <div class="bl-vars" id="bl-vars"></div>
          <div class="bl-json-wrap">
            <div class="bl-json-hl" id="bl-json-hl" aria-hidden="true"></div>
            <textarea id="bl-json" class="bl-json" spellcheck="false" oninput="blOnJsonInput()" onscroll="blSyncHlScroll()"></textarea>
          </div>
          <div class="bl-json-foot">
            <button class="bl-btn" onclick="blFormatJson()">格式化</button>
            <button class="bl-btn" onclick="blResetTemplate()">恢复默认模板</button>
            <span class="bl-head-fill"></span>
            <button class="bl-btn" id="bl-json-save" onclick="blSaveTemplate()">保存</button>
          </div>
        </div>

        <div class="bl-card bl-preview-card" id="bl-preview-card">
          <div class="bl-card-head">
            <span class="bl-card-title">实时预览</span>
            <span class="bl-preview-tag" id="bl-preview-tag">● 入职 · 本人版</span>
          </div>
          <div class="bl-stage" id="bl-preview"></div>
        </div>

        <div class="bl-card bl-today-card" id="bl-today-card">
          <div class="bl-card-head">
            <span class="bl-card-title">今日待发 <span class="bl-today-count" id="bl-today-count"></span></span>
            <span class="bl-head-fill"></span>
            <button class="bl-btn" id="bl-today-pick" onclick="blOpenTargetPicker()">选择</button>
            <button class="bl-btn primary" onclick="blSendSelected()">发送选中</button>
          </div>
          <div class="bl-update-note" id="bl-update-note"></div>
          <div class="bl-today" id="bl-today"></div>
          <div class="bl-result" id="bl-result"></div>
          <div class="bl-today-foot">
            <span id="bl-today-hint">已选 0 条 · 发送后可在下方历史记录按 msg ID 追踪或撤回</span>
          </div>
        </div>
      </div>

      <div class="bl-card bl-hist-card" id="bl-hist-card">
        <div class="bl-card-head">
          <span class="bl-card-title">历史发送记录</span>
          <span class="bl-hist-meta" id="bl-hist-meta"></span>
          <span class="bl-head-fill"></span>
          <button class="bl-btn" onclick="blLoadHist(BL.histDays, true)">刷新</button>
          <select class="bl-select-mini" id="bl-hist-days" onchange="blSetHistDays(this.value)">
            <option value="1">今天</option>
            <option value="7" selected>近 7 天</option>
            <option value="30">近 30 天</option>
          </select>
        </div>
        <div class="bl-hist" id="bl-hist"></div>
      </div>
    </div>`;

  blRenderCreds();
  blRenderMode();
  blRenderBanner();
  blRenderScenes();
  blRenderTargets();
  blRenderVars();
  blFillJson();
  blRenderPreview();
  blRenderToday();
  blMigrateFestivalTargets();
  // 生日要等成员名单读完再开始，否则两个请求会把同一份通讯录各拉一遍
  blLoadOrg().then(() => { blLoadBirthdays(); });
  blLoadOnboard();
  blLoadDepts();
  blRenderHist();
  blLoadHist(BL.histDays);
  blMaybeAutoRun();
  blLoadMeta();
  requestAnimationFrame(blSyncCardHeights);
  blSyncUrl();
}

/* ---------------- 凭证与身份 ---------------- */

function blCredList() {
  // 凭证由后端加密保管，统一用凭证管理列表；没有该函数时退回旧的本地读法
  if (typeof credAll === "function") {
    const list = credAll();
    return Array.isArray(list) ? list : [];
  }
  try {
    const list = JSON.parse(localStorage.getItem("platform.credentials.v1") || "[]");
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

function blCred() {
  return blCredList().find((c) => c.id === BL.credId) || null;
}

function blRenderCreds() {
  const sel = document.getElementById("bl-cred");
  if (!sel) return;
  const list = blCredList();
  if (!list.length) {
    sel.innerHTML = `<option value="">还没有凭证，请到「凭证管理」添加</option>`;
    blRenderBanner();
    return;
  }
  sel.innerHTML = list.map((c) =>
    `<option value="${c.id}" ${c.id === BL.credId ? "selected" : ""}>${escapeHtml(c.name || c.appId)}（${escapeHtml(c.appId || "")}）</option>`
  ).join("");
  if (!BL.credId) {
    BL.credId = list[0].id;
    sel.value = BL.credId;
    blSaveIdentity();
  }
  blRenderBanner();
}

function blOnCredChange() {
  const sel = document.getElementById("bl-cred");
  BL.credId = sel ? sel.value : "";
  blSaveIdentity();
  blRenderBanner();
}

function blRenderBanner() {
  const s = blSceneMeta(BL.scene);
  const icon = document.getElementById("bl-banner-icon");
  const title = document.getElementById("bl-banner-title");
  const target = document.getElementById("bl-banner-target");
  if (icon) icon.innerText = s.icon;
  if (title) title.innerText = s.name;
  if (target) target.innerText = BL.target === "self" ? "· 本人模板" : "· 上级模板";
}

function blRenderMode() {
  const seg = document.getElementById("bl-mode-seg");
  if (!seg) return;
  [...seg.querySelectorAll("button")].forEach((b) => {
    const on = (b.innerText.indexOf("应用") === 0 && BL.mode === "app") ||
      (b.innerText.indexOf("用户") === 0 && BL.mode === "user");
    b.classList.toggle("active", on);
  });
}

function blSetMode(mode) {
  BL.mode = mode === "user" ? "user" : "app";
  blRenderMode();
  blSaveIdentity();
}

function blSaveIdentity() {
  BL.cfg.identity = { mode: BL.mode, credId: BL.credId, appId: (blCred() || {}).appId || "" };
  blSaveSoon();
}

/** 取发送用的 token：应用身份换 TAT，用户身份取已授权的 uat。 */
// 前端也留一份 token，30 分钟内不再重复换（飞书 token 有效期 2 小时，留足余量）
let BL_TK = null;

async function blToken(force) {
  const c = blCred();
  if (!c) { toast("请先在「凭证管理」添加一个应用凭证"); return null; }
  if (!force && BL_TK && Date.now() - BL_TK.at < 30 * 60 * 1000 && BL_TK.appId === c.appId) {
    return { key: BL_TK.key, value: BL_TK.value };
  }

  if (BL.mode === "user") {
    let s = null;
    try { s = await apiGet(`/api/auth/oauth/session?app_id=${encodeURIComponent(c.appId)}`); } catch (e) { s = null; }
    const d = (s && s.data) || s || {};
    if (d && d.status === "ok" && d.user_access_token) {
      BL_TK = { key: "user_access_token", value: d.user_access_token, at: Date.now(), appId: c.appId };
      return { key: BL_TK.key, value: BL_TK.value };
    }
    toast("这个凭证还没有用户授权，请到「凭证管理」完成授权");
    return null;
  }

  let r = null;
  try { r = await apiPost("/api/auth/tenant_token", { app_id: c.appId }); } catch (e) { r = null; }
  if (r && r.success && r.data && r.data.tenant_access_token) {
    BL_TK = { key: "tenant_access_token", value: r.data.tenant_access_token, at: Date.now(), appId: c.appId };
    return { key: BL_TK.key, value: BL_TK.value };
  }
  // 请求根本没回来 → 说明本地服务没响应，别把它当成 token 业务失败
  if (!r) {
    toast("本地服务未响应，确认平台还在运行后重试");
    return null;
  }
  toast((r.message && r.message !== "ok") ? r.message : "换取 tenant token 失败");
  return null;
}

/* ---------------- 场景 ---------------- */

function blRenderScenes() {
  const box = document.getElementById("bl-scenes");
  if (!box) return;
  const tabs = BL_SCENES.map((s) => {
    const sc = BL.cfg.scenes[s.key] || {};
    const on = sc.enabled !== false;
    return `<button class="bl-tab ${BL.scene === s.key ? "active" : ""} ${on ? "" : "off"}"
        onclick="blPickScene('${s.key}')">
      <span class="bl-tab-icon">${s.icon}</span>
      <span class="bl-tab-name">${s.name}</span>
      <span class="bl-tab-dot"></span>
    </button>`;
  }).join("");

  const sc = BL.cfg.scenes[BL.scene] || {};
  const on = sc.enabled !== false;
  box.innerHTML = `
    <div class="bl-tabs-inner">${tabs}</div>
    <div class="bl-tabs-opts">
      <label class="bl-switch-wrap">
        <span class="bl-switch"><input type="checkbox" ${on ? "checked" : ""} onchange="blToggleScene('${BL.scene}', this.checked)"><i></i></span>
        <span class="bl-switch-text ${on ? "on" : ""}">${on ? "已开启" : "已关闭"}</span>
      </label>
      ${BL.scene === "anniversary"
        ? `<label class="bl-mini-check">满 <input class="bl-num" type="number" min="1" max="50" value="${sc.yearsMin || 1}" onchange="blSetYearsMin(this.value)"> 年及以上</label>`
        : ""}
      <label class="bl-mini-check">
        <input type="checkbox" ${sc.toLeader ? "checked" : ""} onchange="blSetToLeader('${BL.scene}', this.checked)">
        同时通知直属上级
      </label>
      ${BL.scene === "festival" ? blTargetPill() : ""}
    </div>`;
}

/** 节日场景条上的目标胶囊：显示已选目标数量，点击打开选择器。 */
/** 老配置里只存了一个群（festival.chatId），迁移成 targets，避免已选的群丢掉。 */
function blMigrateFestivalTargets() {
  const f = BL.cfg.festival || {};
  const tg = f.targets;
  const has = tg && ((tg.chats || []).length || (tg.persons || []).length || (tg.depts || []).length);
  if (has) return;
  if (f.chatId && String(f.chatId).indexOf("oc_demo") !== 0) {
    BL.cfg.festival.targets = { persons: [], depts: [], chats: [{ chatId: f.chatId, name: f.chatName || "群聊", members: f.members || 0 }] };
    blSaveSoon();
  }
}

function blTargetPill() {
  const fes = BL.cfg.festival || {};
  const tg = fes.targets || {};
  const n = (tg.persons || []).length + (tg.depts || []).length + (tg.chats || []).length + (tg.groups || []).length;
  const tip = n ? `已选 ${n} 个目标` : "选择人员 / 部门 / 群组 / 用户组";
  return `<button class="bl-soft-pill orange bl-group-pill" onclick="blOpenTargetPicker()">🎊 ${escapeHtml(fes.name || "节日")} · ${tip} ▾</button>`;
}

/* ---------------- 通讯录：成员 / 部门 / 生日 ---------------- */

function blAppId() {
  return ((blCred() || {}).appId) || "";
}

function blStartProgress() {
  BL.progressBusy = true;
  if (!BL.org.progress || !BL.org.progress.active) {
    BL.org.progress = { active: true, stage: "members", done: 0, total: 0, users: 0 };
  }
  blRenderToday();
  if (BL.progressTimer) clearInterval(BL.progressTimer);
  BL.progressTimer = setInterval(async () => {
    if (!BL.progressBusy) return;
    try {
      const r = await apiGet("/api/modules/blessing/org/progress");
      if (r && r.success && r.data) BL.org.progress = Object.assign({ active: true }, r.data);
    } catch (e) { /* 进度取不到不影响主流程 */ }
    blRenderToday();
  }, 600);
}

function blStopProgress() {
  BL.progressBusy = false;
  if (BL.progressTimer) { clearInterval(BL.progressTimer); BL.progressTimer = null; }
  BL.org.progress = null;
  blRenderToday();
}

async function blLoadOrg(force) {
  const appId = blAppId();
  if (!appId) return;
  if (!force && BL.org.users.length && Date.now() - BL.org.loadedAt < 5 * 60 * 1000) return;
  BL.org.loading = true;
  blStartProgress();
  try {
    const r = await apiGet(`/api/modules/blessing/org/users?app_id=${encodeURIComponent(appId)}&dept=0`);
    if (r && r.success && r.data) {
      BL.org.users = r.data.items || [];
      BL.org.error = "";
      BL.org.loadedAt = Date.now();
    } else {
      BL.org.error = (r && r.message) || "读取通讯录失败";
    }
  } catch (e) {
    BL.org.error = "读取通讯录失败：" + (e && e.message ? e.message : e);
  }
  BL.org.loading = false;
  blStopProgress();
  blMapDeptNames();
  blRenderToday();
  blRefreshPicker();
}

/** 后台补拉生日：通讯录里若有「生日」字段，几十秒内补齐到列表。 */
async function blLoadBirthdays(force) {
  const appId = blAppId();
  if (!appId) return;
  if (!force && Date.now() - BL.org.birthdayLoaded < 60 * 60 * 1000) return;
  blStartProgress();
  try {
    const r = await apiGet(`/api/modules/blessing/org/users?app_id=${encodeURIComponent(appId)}&dept=0&birthday=1`);
    if (r && r.success && r.data) {
      BL.org.debug = r.data.debug || null;
      const map = new Map(((r.data.items) || []).map((x) => [x.openId, x.birthday]));
      BL.org.users = (BL.org.users || []).map((u) => Object.assign({}, u, { birthday: map.get(u.openId) || u.birthday || "" }));
      BL.org.birthdayLoaded = Date.now();
      blRenderToday();
    }
  } catch (e) { /* 生日取不到就保持空，页面上会给出原因 */ }
  blStopProgress();
}

async function blLoadDepts(force) {
  const appId = blAppId();
  if (!appId) return;
  if (!force && BL.org.depts.length) return;
  try {
    const r = await apiGet(`/api/modules/blessing/org/departments?app_id=${encodeURIComponent(appId)}`);
    if (r && r.success && r.data) {
      BL.org.depts = (r.data.items || []).map((d) => Object.assign({}, d, { name: d.name || "全公司" }));
      blMapDeptNames();
    }
  } catch (e) { /* 部门取不到时只影响显示名 */ }
  blRefreshPicker();
}

function blMapDeptNames() {
  const depts = BL.org.depts || [];
  if (!depts.length) return;
  const byId = new Map(depts.map((d) => [d.id, d.name]));
  BL.org.users = (BL.org.users || []).map((u) => {
    const ids = (u.deptIds || []).filter((x) => x !== "0");
    const name = ids.map((x) => byId.get(x)).filter(Boolean)[0] || u.deptName || "";
    return Object.assign({}, u, { deptName: name });
  });
}

async function blLoadOnboard() {
  try {
    const r = await apiGet("/api/modules/blessing/onboard");
    BL.onboard = (r && r.success && r.data && r.data.items) || [];
  } catch (e) { BL.onboard = []; }
  blRenderToday();
}

/** 今日待发为空时，说清楚各自缺什么。 */
function blTodayEmptyTip() {
  const k = BL.scene;
  const users = BL.org.users || [];
  const pg = BL.org.progress;
  if (pg && pg.active) {
    if (!pg.total) return "正在准备读取通讯录…";
    if (pg.stage === "birthday") {
      return `正在读取出生日期：${pg.done}/${pg.total} 批，已读出 ${pg.users} 人的生日…`;
    }
    return `正在读取通讯录：${pg.done}/${pg.total} 个部门，已读到 ${pg.users} 人…`;
  }
  if (k === "onboard") {
    return (BL.onboard || []).length
      ? ""
      : "入职：还没收到新同事的入职事件。飞书「入职事件」到达后先存这里，等你点「发送选中」。";
  }
  if (k === "birthday") {
    if (BL.org.error) return "通讯录读取失败：" + BL.org.error;
    if (!users.length) return "生日：还没读到通讯录成员。";
    if (!users.some((u) => u.birthday)) {
      const d = BL.org.debug;
      if (d && d.hasCustomAttrs === false) {
        return `生日：接口没有返回自定义字段（返回的 ${(d.userFields || []).length} 个字段里没有 custom_attrs）。需要「获取用户自定义字段」权限 contact:user.custom_field:read，并已随版本发布；当前字段 key = ${d.fieldKey || "（空）"}。`;
      }
      if (d && d.hasCustomAttrs) {
        const raw = String(d.customAttrs || "").slice(0, 90);
        return `生日：字段有返回，但没解析出日期。原始值 ${raw}；当前字段 key = ${d.fieldKey || "（空）"}。`;
      }
      return "生日：接口没有返回成员的「出生日期」字段，或成员个人信息里没填出生日期。";
    }
    const withBd = users.filter((u) => u.birthday).length;
    return `生日：今天没有过生日的同事（已读到 ${withBd} 位成员的出生日期）。`;
  }
  if (k === "anniversary") {
    if (BL.org.error) return "通讯录读取失败：" + BL.org.error;
    return "入职周年：今天没有满足条件的周年同事。";
  }
  const tg = (BL.cfg.festival || {}).targets || {};
  const n = (tg.persons || []).length + (tg.depts || []).length + (tg.chats || []).length;
  return n ? "节日：选好的目标今天没有可发内容。" : "节日：还没有选目标，点右上「选择」挑人员 / 部门 / 群组。";
}

/** 生日字段：通讯录「个人信息」里的出生日期自定义字段 key（形如 C-7548711035915911169）。 */
function blOpenBirthdayKey() {
  const cur = String((BL.cfg && BL.cfg.birthdayKey) || "");
  openModal("出生日期字段", `
    <div class="bl-bdkey">
      <input id="bl-bdkey-input" placeholder="C-7548711035915911169" value="${escapeHtml(cur)}">
      <div class="bl-bdkey-tip">填通讯录「个人信息」里出生日期字段的 key，形如 <b>C-7548711035915911169</b>；填了就读这个字段，留空则按字段名「出生日期 / 生日」自动匹配。字段是纯文本，<b>2026-12-06</b> 这种格式也能识别。</div>
      <div class="bl-bdkey-foot">
        <button class="bl-btn" onclick="closeModal()">取消</button>
        <button class="bl-btn primary" onclick="blSaveBirthdayKey()">保存并重新读取</button>
      </div>
    </div>`);
}

function blSaveBirthdayKey() {
  const v = (document.getElementById("bl-bdkey-input") || {}).value || "";
  BL.cfg.birthdayKey = v.trim();
  blSaveSoon();
  closeModal();
  BL.org.birthdayLoaded = 0;
  toast("已更新出生日期字段，正在重新读取…");
  blLoadBirthdays(true);
}

/* ---------------- 节日目标选择：人员 / 部门 / 群组 ---------------- */

const BL_TP_TABS = [["person", "人员"], ["dept", "部门"], ["chat", "群组"], ["group", "用户组"]];

/** 头像：有图片 URL 就显示真头像，没有就退回文字头像；人员与群用真头像，部门用文字头像。 */
function blAva(url, label) {
  const ch = (label || "?").slice(0, 1);
  if (url) {
    return `<img class="bl-tp-av" src="${escapeHtml(url)}" alt="" loading="lazy" onerror="blAvaFallback(this, '${escapeHtml(ch)}')">`;
  }
  return `<span class="bl-gp-avatar">${escapeHtml(ch)}</span>`;
}

function blAvaFallback(img, ch) {
  const span = document.createElement("span");
  span.className = "bl-gp-avatar";
  span.innerText = ch || "?";
  if (img && img.parentNode) img.parentNode.replaceChild(span, img);
}

function blOpenTargetPicker() {
  const fes = BL.cfg.festival || {};
  const tg = fes.targets || {};
  BL.tp.kw = "";
  BL.tp.tab = "person";
  BL.tp.sel = {
    person: (tg.persons || []).map((x) => x.openId).filter(Boolean),
    dept: (tg.depts || []).map((x) => x.id).filter(Boolean),
    chat: (tg.chats || []).map((x) => x.chatId).filter(Boolean),
    group: (tg.groups || []).map((x) => x.groupId).filter(Boolean),
  };
  openModal("选择节日祝福的目标", blPickerHtml());
  blLoadOrg();
  blLoadDepts();
  blLoadPickerChats();
  blLoadUserGroups();
}

function blPickerHtml() {
  const tabs = BL_TP_TABS.map(([k, label]) =>
    `<button class="${BL.tp.tab === k ? "active" : ""}" onclick="blTpTab('${k}')">${label}${
      BL.tp.sel[k].length ? `<span class="bl-tp-badge">${BL.tp.sel[k].length}</span>` : ""}</button>`).join("");
  return `<div class="bl-gp">
    <div class="bl-tp-tabs">${tabs}</div>
    <div class="bl-gp-bar">
      <input id="bl-tp-search" placeholder="搜索名称 / 关键词…" oninput="blTpFilter(this.value)">
    </div>
    <div class="bl-gp-list" id="bl-tp-list"></div>
    <div class="bl-gp-foot bl-tp-foot">
      <span id="bl-tp-sum"></span>
      <button class="bl-btn" onclick="closeModal()">取消</button>
      <button class="bl-btn primary" onclick="blTpApply()">确定</button>
    </div>
  </div>`;
}

function blTpTab(k) {
  BL.tp.tab = k;
  BL.tp.kw = "";
  const input = document.getElementById("bl-tp-search");
  if (input) input.value = "";
  // 重绘 tab 徽标与列表
  const tabs = BL_TP_TABS.map(([key, label]) =>
    `<button class="${BL.tp.tab === key ? "active" : ""}" onclick="blTpTab('${key}')">${label}${
      BL.tp.sel[key].length ? `<span class="bl-tp-badge">${BL.tp.sel[key].length}</span>` : ""}</button>`).join("");
  const bar = document.querySelector(".bl-tp-tabs");
  if (bar) bar.innerHTML = tabs;
  blRenderPicker();
}

function blTpFilter(v) {
  BL.tp.kw = v;
  blRenderPicker();
}

function blRefreshPicker() {
  if (document.getElementById("bl-tp-list")) blRenderPicker();
}

/** 部门树：按 parentId 组装，逐级展开；搜索时平铺匹配结果。 */
function blDeptRows(kw) {
  const depts = (BL.org.depts || []).filter((d) => d && d.id);
  const root = depts.find((d) => d.id === "0") || { id: "0", name: "全公司", members: (BL.org.users || []).length, parentId: "" };
  if (kw) {
    const hit = (t) => String(t || "").toLowerCase().indexOf(kw) >= 0;
    return depts
      .filter((d) => d.id !== "0" && d.members > 0 && (hit(d.name) || hit(d.id)))
      .map((d) => ({ d, depth: 0, kids: 0 }));
  }
  const byParent = {};
  depts.forEach((d) => {
    if (d.id === "0") return;
    const pid = d.parentId || "0";
    if (!byParent[pid]) byParent[pid] = [];
    byParent[pid].push(d);
  });
  const nodeById = {};
  depts.forEach((d) => { nodeById[d.id] = d; });
  // 只展示「自己或下级部门里有人」的部门，避免一堆 0 人空壳
  const memo = {};
  const hasPeople = (id) => {
    if (memo[id] !== undefined) return memo[id];
    const self = nodeById[id];
    let ok = !!(self && (self.members || 0) > 0);
    if (!ok) ok = (byParent[id] || []).some((k) => hasPeople(k.id));
    memo[id] = ok;
    return ok;
  };
  const kidsOf = (id) => (byParent[id] || []).filter((k) => hasPeople(k.id));
  const rows = [];
  const walk = (node, depth) => {
    const kids = kidsOf(node.id);
    rows.push({ d: node, depth, kids: kids.length });
    if (!kids.length || !BL.deptOpen[node.id]) return;
    kids.forEach((k) => walk(k, depth + 1));
  };
  walk(root, 0);
  return rows;
}

function blDeptToggle(id) {
  BL.deptOpen[id] = !BL.deptOpen[id];
  const box = document.getElementById("bl-tp-list");
  const top = box ? box.scrollTop : 0;
  blRenderPicker();
  if (box) box.scrollTop = top;
}

function blRenderPicker() {
  const box = document.getElementById("bl-tp-list");
  if (!box) return;
  const kw = String(BL.tp.kw || "").trim().toLowerCase();
  const hit = (t) => !kw || String(t || "").toLowerCase().indexOf(kw) >= 0;
  let rows = [];
  if (BL.tp.tab === "person") {
    rows = (BL.org.users || []).filter((u) => hit(u.name) || hit(u.enName) || hit(u.empNo) || hit(u.jobTitle) || hit(u.deptName));
    rows = rows.slice(0, 300).map((u) => {
      const on = BL.tp.sel.person.indexOf(u.openId) >= 0;
      return `<label class="bl-tp-row">
        <input type="checkbox" ${on ? "checked" : ""} onchange="blTpToggle('person','${escapeHtml(u.openId)}',this.checked)">
        ${blAva(u.avatar, u.name)}
        <span class="bl-gp-main">
          <span class="bl-gp-name">${escapeHtml(u.name || "")}</span>
          <span class="bl-gp-sub">${escapeHtml([u.jobTitle, u.deptName, u.empNo].filter(Boolean).join(" · ") || "通讯录成员")}</span>
        </span>
      </label>`;
    });
  } else if (BL.tp.tab === "dept") {
    const tree = blDeptRows(kw);
    rows = tree.map(({ d, depth, kids }) => {
      const on = BL.tp.sel.dept.indexOf(d.id) >= 0;
      const open = !!BL.deptOpen[d.id];
      const caret = kids
        ? `<button class="bl-dept-caret" onclick="event.preventDefault();event.stopPropagation();blDeptToggle('${escapeHtml(d.id)}')">${open ? "▾" : "▸"}</button>`
        : `<span class="bl-dept-caret"></span>`;
      return `<label class="bl-tp-row" style="padding-left:${6 + depth * 16}px">
        ${caret}
        <input type="checkbox" ${on ? "checked" : ""} onchange="blTpToggle('dept','${escapeHtml(d.id)}',this.checked)">
        <span class="bl-gp-avatar">${escapeHtml((d.name || "部").slice(0, 1))}</span>
        <span class="bl-gp-main">
          <span class="bl-gp-name">${escapeHtml(d.name || "")}</span>
          <span class="bl-gp-sub">${d.members || 0} 人${kids ? ` · ${kids} 个子部门` : ""}</span>
        </span>
      </label>`;
    });
  } else if (BL.tp.tab === "chat") {
    const list = BL.groups || [];
    rows = list.filter((g) => hit(g.name) || hit(g.chatId)).map((g) => {
      const on = BL.tp.sel.chat.indexOf(g.chatId) >= 0;
      return `<label class="bl-tp-row">
        <input type="checkbox" ${on ? "checked" : ""} onchange="blTpToggle('chat','${escapeHtml(g.chatId)}',this.checked)">
        ${blAva(g.avatar, g.name || "群")}
        <span class="bl-gp-main">
          <span class="bl-gp-name">${escapeHtml(g.name || "未命名群")}</span>
          <span class="bl-gp-sub">${g.members ? g.members + " 人 · " : ""}机器人所在群</span>
        </span>
      </label>`;
    });
  }
  if (BL.tp.tab === "group") {
    const list = BL.userGroups || [];
    rows = list.filter((g) => hit(g.name) || hit(g.id)).map((g) => {
      const on = BL.tp.sel.group.indexOf(g.id) >= 0;
      return `<label class="bl-tp-row">
        <input type="checkbox" ${on ? "checked" : ""} onchange="blTpToggle('group','${escapeHtml(g.id)}',this.checked)">
        <span class="bl-gp-avatar">${escapeHtml((g.name || "组").slice(0, 1))}</span>
        <span class="bl-gp-main">
          <span class="bl-gp-name">${escapeHtml(g.name || "未命名用户组")}</span>
          <span class="bl-gp-sub">${g.members || 0} 人 · 用户组</span>
        </span>
      </label>`;
    });
  }
  if (!rows.length) {
    const why = BL.tp.tab === "chat"
      ? (BL.groups ? "机器人还没有加入任何群。" : "正在读取机器人所在的群…")
      : BL.tp.tab === "group"
        ? (BL.userGroups ? "这个应用还看不到任何用户组。" : "正在读取通讯录用户组…")
        : (BL.org.error ? "读取失败：" + BL.org.error : "还没有可选的条目。");
    box.innerHTML = `<div class="bl-gp-empty">${escapeHtml(why)}</div>`;
  } else {
    box.innerHTML = rows.join("");
  }
  blTpSummarize();
}

function blTpToggle(kind, id, on) {
  const arr = BL.tp.sel[kind];
  const i = arr.indexOf(id);
  if (on && i < 0) arr.push(id);
  if (!on && i >= 0) arr.splice(i, 1);
  blTpSummarize();
  const tabs = document.querySelector(".bl-tp-tabs");
  if (tabs) {
    tabs.innerHTML = BL_TP_TABS.map(([key, label]) =>
      `<button class="${BL.tp.tab === key ? "active" : ""}" onclick="blTpTab('${key}')">${label}${
        BL.tp.sel[key].length ? `<span class="bl-tp-badge">${BL.tp.sel[key].length}</span>` : ""}</button>`).join("");
  }
}

function blTpSummarize() {
  const s = BL.tp.sel;
  const sum = document.getElementById("bl-tp-sum");
  const cnt = document.getElementById("bl-tp-count");
  const text = `已选 ${s.person.length} 人 · ${s.dept.length} 部门 · ${s.chat.length} 群 · ${s.group.length} 用户组`;
  if (sum) sum.innerText = text;
  if (cnt) cnt.innerText = text;
}

async function blLoadPickerChats() {
  const box = document.getElementById("bl-tp-list");
  if (box && BL.tp.tab === "chat" && !BL.groups) {
    box.innerHTML = `<div class="bl-gp-empty">正在读取机器人所在的群…</div>`;
  }
  if (BL.groups) { blRefreshPicker(); return; }
  const appId = blAppId();
  if (!appId) { BL.groups = []; blRefreshPicker(); return; }
  try {
    const r = await apiGet(`/api/modules/blessing/chats?app_id=${encodeURIComponent(appId)}`);
    BL.groups = (r && r.success && r.data && r.data.items) || [];
  } catch (e) { BL.groups = []; }
  blRefreshPicker();
}

async function blLoadUserGroups() {
  const box = document.getElementById("bl-tp-list");
  if (box && BL.tp.tab === "group" && !BL.userGroups) {
    box.innerHTML = `<div class="bl-gp-empty">正在读取通讯录用户组…</div>`;
  }
  if (BL.userGroups) { blRefreshPicker(); return; }
  const appId = blAppId();
  if (!appId) { BL.userGroups = []; blRefreshPicker(); return; }
  try {
    const r = await apiGet(`/api/modules/blessing/user_groups?app_id=${encodeURIComponent(appId)}`);
    BL.userGroups = (r && r.success && r.data && r.data.items) || [];
  } catch (e) { BL.userGroups = []; }
  blRefreshPicker();
}

/** 部门成员（展开成一个一个的人），带内存缓存。 */
async function blDeptMembers(deptId) {
  if (!BL.deptMembers) BL.deptMembers = {};
  if (BL.deptMembers[deptId]) return BL.deptMembers[deptId];
  const appId = blAppId();
  let items = [];
  try {
    const r = await apiGet(`/api/modules/blessing/org/dept/members?app_id=${encodeURIComponent(appId)}&dept_id=${encodeURIComponent(deptId)}`);
    items = (r && r.success && r.data && r.data.items) || [];
  } catch (e) { items = []; }
  const list = items.map((u) => ({ openId: u.openId, name: u.name }));
  BL.deptMembers[deptId] = list;
  return list;
}

async function blTpApply() {
  const users = BL.org.users || [];
  const tg = { persons: [], depts: [], chats: [] };
  tg.persons = BL.tp.sel.person.map((id) => {
    const u = users.find((x) => x.openId === id) || {};
    return { openId: id, name: u.name || "" };
  }).filter((x) => x.openId);
  if (BL.tp.sel.dept.length) {
    toast("正在展开部门成员…");
    const res = await Promise.all(BL.tp.sel.dept.map(async (id) => {
      const d = (BL.org.depts || []).find((x) => x.id === id) || {};
      return { id, name: d.name || "", members: await blDeptMembers(id) };
    }));
    tg.depts = res;
  }
  tg.groups = [];
  if (BL.tp.sel.group.length) {
    toast("正在展开用户组成员…");
    for (const id of BL.tp.sel.group) {
      const g = (BL.userGroups || []).find((x) => x.id === id) || {};
      let members = [];
      try {
        const r = await apiGet(`/api/modules/blessing/user_group/members?app_id=${encodeURIComponent(blAppId())}&group_id=${encodeURIComponent(id)}`);
        members = (r && r.success && r.data && r.data.items) || [];
      } catch (e) { members = []; }
      tg.groups.push({ groupId: id, name: g.name || "", members });
    }
  }
  tg.chats = BL.tp.sel.chat.map((id) => {
    const g = (BL.groups || []).find((x) => x.chatId === id) || {};
    return { chatId: id, name: g.name || "", members: g.members || 0 };
  }).filter((x) => x.chatId);
  BL.cfg.festival = Object.assign({}, BL.cfg.festival || {}, { targets: tg });
  blSaveSoon();
  closeModal();
  blRenderScenes();
  blRenderToday();
  const people = tg.persons.length
    + tg.depts.reduce((n, d) => n + (d.members || []).length, 0)
    + tg.groups.reduce((n, g) => n + (g.members || []).length, 0);
  toast(`已选 ${people} 位同事、${tg.chats.length} 个群、${tg.groups.length} 个用户组`);
}

function blGroupPill() {
  const fes = BL.cfg.festival || {};
  const demo = !fes.chatId || String(fes.chatId).indexOf("oc_demo") === 0;
  const name = fes.chatName || "选择群聊";
  return `<button class="bl-soft-pill orange bl-group-pill" onclick="blOpenGroupPicker()">🎊 ${escapeHtml(fes.name || "节日")} · 群：${escapeHtml(name)}${demo ? " · 待选" : ""} ▾</button>`;
}

function blPickScene(key) {
  BL.scene = key;
  blSyncUrl();
  const has = !!(BL.cfg.templates[key] || {})[BL.target];
  if (!has) BL.target = "self";
  blRenderScenes();
  blRenderBanner();
  blRenderTargets();
  blFillJson();
  blRenderPreview();
  blRenderToday();
  blPaintNote();
}

function blToggleScene(key, on) {
  BL.cfg.scenes[key] = Object.assign({}, BL.cfg.scenes[key] || {}, { enabled: !!on });
  blRenderScenes();
  blRenderToday();
  blSaveSoon();
}

function blSetYearsMin(v) {
  const n = Math.max(1, Number(v) || 1);
  BL.cfg.scenes.anniversary = Object.assign({}, BL.cfg.scenes.anniversary || {}, { yearsMin: n });
  blRenderToday();
  blSaveSoon();
}

function blSetOverlay(key, on) {
  BL.cfg.scenes[key] = Object.assign({}, BL.cfg.scenes[key] || {}, { overlay: !!on });
  blRenderScenes();
  blSaveSoon();
  toast(on ? "已开启：同一天的生日/周年祝福会一起发" : "已关闭：同一天只发这一类");
}

function blSetToLeader(key, on) {
  BL.cfg.scenes[key] = Object.assign({}, BL.cfg.scenes[key] || {}, { toLeader: !!on });
  blRenderToday();
  blSaveSoon();
}

function blRenderTargets() {
  const box = document.getElementById("bl-targets");
  if (!box) return;
  const tpls = BL.cfg.templates[BL.scene] || {};
  // 节日祝福是群发口径，没有「本人 / 直属上级」之分，这一行直接不显示
  if (BL.scene === "festival") {
    box.innerHTML = "";
    box.style.display = "none";
    return;
  }
  box.style.display = "";
  box.innerHTML = `<div class="bl-seg small">
      <button class="${BL.target === "self" ? "active" : ""}" onclick="blSetTarget('self')">本人</button>
      <button class="${BL.target === "leader" ? "active" : ""}" onclick="blSetTarget('leader')"
        ${tpls.leader ? "" : 'title="这版模板还没配置，点「保存」可存一份"'} >直属上级</button>
    </div>`;
  const bdBtn = document.getElementById("bl-bdkey");
  if (bdBtn) bdBtn.style.display = BL.scene === "birthday" ? "" : "none";
}

function blSetTarget(t) {
  BL.target = t;
  blSyncUrl();
  blRenderTargets();
  blRenderBanner();
  blFillJson();
  blRenderPreview();
}

/* ---------------- 变量与模板 ---------------- */

function blRenderVars() {
  const box = document.getElementById("bl-vars");
  if (!box) return;
  const items = [
    ["name", "员工姓名"], ["leader", "直属上级"],
    ["join_date", "入职日期"], ["emp_no", "工号"],
    ["dept", "所属团队"], ["date", "当天日期"],
    ["birthday", "生日 (MM-DD)"], ["company", "公司名称"],
  ];
  box.innerHTML = `<div class="bl-vars-title">预览变量</div>
    <div class="bl-vars-grid">` +
    items.map(([k, label]) => `<label class="bl-var">
      <span>${label}</span>
      <input value="${escapeHtml(BL.vars[k] == null ? "" : BL.vars[k])}" oninput="blSetVar('${k}', this.value)">
    </label>`).join("") + `</div>`;
}

function blSetVar(k, v) {
  BL.vars[k] = v;
  blRenderPreview();
}

function blTpl(scene, target) {
  const t = BL.cfg.templates[scene] || {};
  return t[target] || null;
}

function blSetTpl(scene, target, json) {
  if (!BL.cfg.templates[scene]) BL.cfg.templates[scene] = {};
  BL.cfg.templates[scene][target] = json;
}

function blJsonText() {
  const t = document.getElementById("bl-json");
  return t ? t.value : "";
}

function blFillJson() {
  const t = document.getElementById("bl-json");
  if (!t) return;
  const tpl = blTpl(BL.scene, BL.target);
  t.value = tpl ? JSON.stringify(tpl, null, 2) : "";
  blSyncHl();
  blRenderFileTag();
  blRecalcDirty();
}

function blRenderSaveBtn() {
  const btn = document.getElementById("bl-json-save");
  if (!btn) return;
  btn.className = "bl-btn" + (BL.dirty ? " primary" : "");
  btn.innerText = BL.dirty ? "保存 ●" : "保存";
  btn.title = BL.dirty ? "有未保存的改动，保存后写入 data 目录的模板文件" : "保存当前这张卡片到 data 目录";
}

/** 保存当前场景 + 类别的卡片模板：写到后端 data 目录的 blessing_templates.json。 */
async function blSaveTemplate() {
  let card;
  try {
    card = JSON.parse(blJsonText());
  } catch (e) {
    blSetJsonState("err", "✕ " + e.message);
    toast("JSON 不合法，先修好再保存");
    return;
  }
  if (!card || typeof card !== "object" || Array.isArray(card)) {
    toast("卡片 JSON 必须是一个对象");
    return;
  }
  blSetTpl(BL.scene, BL.target, card);
  blRenderPreview();
  try {
    const r = await apiPost("/api/modules/blessing/template", { scene: BL.scene, target: BL.target, card });
    if (r && r.success === false) { toast(r.message || "保存失败"); return; }
    BL.saved[blBaseKey()] = JSON.stringify(card);
    BL.dirty = false;
    blRenderSaveBtn();
    blSetJsonState("saved");
    toast("已保存到 data/blessing_templates.json");
  } catch (e) {
    toast("保存失败：" + (e && e.message ? e.message : e));
  }
}

function blRenderFileTag() {
  const tag = document.getElementById("bl-filetag");
  if (!tag) return;
  const lines = blJsonText().split("\n").length;
  tag.innerHTML = `<span class="bl-brace">{}</span> ${blSceneMeta(BL.scene).file}.${BL.target}.json
    <span class="bl-filetag-dot">·</span> ${lines} 行`;
}

function blSetJsonState(state, text) {
  const pill = document.getElementById("bl-json-pill");
  if (!pill) return;
  if (state === "ok") {
    pill.className = "bl-json-pill ok";
    pill.innerText = "● JSON 合法";
  } else if (state === "dirty") {
    pill.className = "bl-json-pill dirty";
    pill.innerText = "● 改动未保存";
  } else if (state === "saved") {
    pill.className = "bl-json-pill saved";
    pill.innerText = "● 已保存";
  } else if (state === "err") {
    pill.className = "bl-json-pill err";
    pill.innerText = "● JSON 有误";
  } else {
    pill.className = "bl-json-pill empty";
    pill.innerText = "● 还没有模板";
  }
}

/* ---------------- JSON 语法高亮（textarea + 镜像层） ---------------- */

function blHlPlain(str) {
  return escapeHtml(str)
    .replace(/\b(true|false|null)\b/g, '<span class="tok-lit">$1</span>')
    .replace(/(^|[\s:,[])(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/g, '$1<span class="tok-num">$2</span>');
}

function blHlJson(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const q = text.indexOf('"', i);
    if (q < 0) { out += blHlPlain(text.slice(i)); break; }
    out += blHlPlain(text.slice(i, q));
    let j = q + 1;
    while (j < text.length) {
      if (text[j] === "\\") { j += 2; continue; }
      if (text[j] === '"') break;
      j += 1;
    }
    const lit = text.slice(q, j + 1);
    let k = j + 1;
    while (k < text.length && /\s/.test(text[k])) k += 1;
    const isKey = text[k] === ":";
    out += `<span class="tok-${isKey ? "key" : "str"}">${escapeHtml(lit)}</span>`;
    i = j + 1;
  }
  return out + "\n";
}

function blSyncHl() {
  const hl = document.getElementById("bl-json-hl");
  const ta = document.getElementById("bl-json");
  if (!hl || !ta) return;
  hl.innerHTML = blHlJson(ta.value);
  hl.scrollTop = ta.scrollTop;
  hl.scrollLeft = ta.scrollLeft;
}

function blSyncHlScroll() {
  const hl = document.getElementById("bl-json-hl");
  const ta = document.getElementById("bl-json");
  if (!hl || !ta) return;
  hl.scrollTop = ta.scrollTop;
  hl.scrollLeft = ta.scrollLeft;
}

function blOnJsonInput() {
  blSyncHl();
  blRenderFileTag();
  clearTimeout(BL.jsonTimer);
  BL.jsonTimer = setTimeout(() => {
    const text = blJsonText();
    try {
      const json = JSON.parse(text);
      blSetTpl(BL.scene, BL.target, json);
      blRecalcDirty();
      blRenderPreview();
      blRenderTargets();
      blRenderScenes();
      blSaveSoon();
    } catch (e) {
      blSetJsonState("err", "✕ " + e.message);
    }
  }, 220);
}

/** 深比较两个 JSON 值：只认内容，不认键顺序与空白格式。 */
function blDeepSame(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!blDeepSame(a[k], b[k])) return false;
  }
  return true;
}

function blBaseKey() {
  return BL.scene + ":" + BL.target;
}

/** 已保存基线：某个场景+类别最后一次加载 / 保存时的内容，用来判断「改了又改回去」。 */
function blBaseOf(key) {
  if (BL.saved[key] === undefined) {
    const tpl = blTpl(BL.scene, BL.target);
    BL.saved[key] = tpl ? JSON.stringify(tpl) : "";
  }
  return BL.saved[key];
}

/** 按编辑器内容与基线比对，刷新「未保存」状态。 */
function blRecalcDirty() {
  const key = blBaseKey();
  const base = blBaseOf(key);
  const text = blJsonText();
  let same = false;
  if (base && text.trim()) {
    try { same = blDeepSame(JSON.parse(text), JSON.parse(base)); } catch (e) { same = false; }
  }
  if (!text.trim()) {
    // 这一版还没有模板，不算「有改动」
    BL.dirty = false;
    blRenderSaveBtn();
    blSetJsonState("empty");
    return;
  }
  BL.dirty = !same;
  blRenderSaveBtn();
  if (same) blSetJsonState("ok");
  else blSetJsonState(blParseOk() ? "dirty" : "err", blParseErr());
}

function blParseOk() { try { JSON.parse(blJsonText()); return true; } catch (e) { return false; } }
function blParseErr() { try { JSON.parse(blJsonText()); return ""; } catch (e) { return "✕ " + e.message; } }

function blFormatJson() {
  try {
    const t = document.getElementById("bl-json");
    t.value = JSON.stringify(JSON.parse(t.value), null, 2);
    blOnJsonInput();
  } catch (e) {
    toast("JSON 还不是合法结构，先修一下再格式化");
  }
}

async function blResetTemplate() {
  BL.cfg.templates[BL.scene] = await blDefaultTemplate(BL.scene);
  blFillJson();
  blRenderPreview();
  blRenderTargets();
  blRenderScenes();
  blSaveSoon();
  toast("已恢复该场景的默认模板");
}

/** 默认模板取后端的初始化配置，保证与新装环境一致。 */
async function blDefaultTemplate(scene) {
  try {
    const r = await apiGet("/api/modules/blessing/template_defaults");
    const d = (r && r.data) || {};
    if (d[scene]) return d[scene];
  } catch (e) { /* 直接用下面的兜底 */ }
  const sub = scene === "birthday" ? "今天的蛋糕和祝福，都为你准备" : "很高兴与你一起把事情做成";
  return {
    self: {
      config: { wide_screen_mode: true },
      header: { template: "blue", title: { tag: "plain_text", content: `${scene}祝福` } },
      elements: [
        { tag: "div", text: { tag: "lark_md", content: `**{name}**，${sub}。` } },
        { tag: "hr" },
        { tag: "note", elements: [{ tag: "plain_text", content: "{date} · 来自 {company} 的祝福" }] },
      ],
    },
  };
}

/* ---------------- 预览渲染：卡片 JSON → HTML ---------------- */

function blVarsForPreview() {
  const v = Object.assign({}, BL.vars);
  const fallback = {
    name: "李思远", leader: "王大力", join_date: "2026-09-01", emp_no: "FE-2026-0912",
    years: 3, date: blToday(), company: "飞鹰服务辅助平台", dept: "技术飞鹰",
    birthday: "07-18", festival: "冬至", members: 42, chat_name: "技术飞鹰全员群",
  };
  Object.keys(fallback).forEach((k) => {
    if (v[k] === undefined || v[k] === null || String(v[k]).trim() === "") v[k] = fallback[k];
  });
  v.date = blToday();
  return v;
}

function blWithVars(obj, vars) {
  if (typeof obj === "string") {
    return obj.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
  }
  if (Array.isArray(obj)) return obj.map((x) => blWithVars(x, vars));
  if (obj && typeof obj === "object") {
    const out = {};
    Object.keys(obj).forEach((k) => { out[k] = blWithVars(obj[k], vars); });
    return out;
  }
  return obj;
}

/** lark_md 的最小渲染：转义 + 粗体 + 换行 + 链接，够预览用。 */
function blMd(s) {
  let t = escapeHtml(String(s == null ? "" : s));
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank">$1</a>');
  t = t.split("&lt;at id=all&gt;&lt;/at&gt;").join("@所有人");
  return t.replace(/\n/g, "<br>");
}

function blEls(els) {
  if (!Array.isArray(els)) return "";
  return els.map((el) => {
    if (!el || typeof el !== "object") return "";
    switch (el.tag) {
      case "div":
        return `<div class="bc-div">${blMd(el.text && el.text.content)}</div>`;
      case "hr":
        return `<div class="bc-hr"></div>`;
      case "note":
        return `<div class="bc-note">${(el.elements || []).map((e) => blMd(e && e.content)).join(" ")}</div>`;
      case "action":
        return `<div class="bc-actions">${(el.actions || []).map((a) => {
          const type = (a && a.type) || "default";
          return `<span class="bc-btn ${type === "primary" ? "primary" : type === "danger" ? "danger" : ""}">${blMd(a && a.text && a.text.content)}</span>`;
        }).join("")}</div>`;
      case "image":
        return `<div class="bc-image">🖼 ${blMd(el.alt && el.alt.content)}</div>`;
      case "fields":
        return `<div class="bc-fields">${(el.fields || []).map((f) =>
          `<div class="bc-field">${blMd(f && f.text && f.text.content)}</div>`).join("")}</div>`;
      case "column_set": {
        const bg = el.background_style ? ` bc-cs-${escapeHtml(el.background_style)}` : "";
        return `<div class="bc-columns${bg}">${(el.columns || []).map((c) =>
          `<div class="bc-column">${blEls(c.elements)}</div>`).join("")}</div>`;
      }
      default:
        return "";
    }
  }).join("");
}

function blCardHtml(card) {
  if (!card || typeof card !== "object") {
    return `<div class="bl-preview-empty">卡片 JSON 需要是一个对象，例如 { "header": { ... }, "elements": [ ... ] }</div>`;
  }
  const head = card.header;
  const tpl = (head && (head.template || "blue")) || "blue";
  const title = head && head.title ? (head.title.content || "") : "";
  const sub = head && head.sub ? (head.sub.content || head.sub || "") : "";
  const hex = (v) => (typeof v === "string" && /^#[0-9a-fA-F]{3,8}$/.test(v.trim()) ? v.trim() : null);
  const bg = head ? hex(head.bg) : null;
  const fg = head ? hex(head.color) : null;
  const soft = !!(bg || fg);
  const headCls = soft ? "bc-head bc-head-soft" : `bc-head bc-${tpl}`;
  const headStyle = soft ? ` style="${bg ? `background:${bg};` : ""}${fg ? `color:${fg};` : ""}"` : "";
  return `<div class="bc-card">
    ${head ? `<div class="${headCls}"${headStyle}>
      <div class="bc-head-title">${blMd(title)}</div>
      ${sub ? `<div class="bc-head-sub">${blMd(sub)}</div>` : ""}
    </div>` : ""}
    <div class="bc-body">${blEls(card.elements)}</div>
  </div>`;
}

function blRenderPreview() {
  const box = document.getElementById("bl-preview");
  const tag = document.getElementById("bl-preview-tag");
  const s = blSceneMeta(BL.scene);
  if (tag) tag.innerText = `● ${s.badge} · ${BL.target === "self" ? "本人版" : "上级版"}`;
  if (!box) return;
  const tpl = blTpl(BL.scene, BL.target);
  if (!tpl) {
    box.innerHTML = `<div class="bl-preview-empty">这一版还没有模板，点「恢复默认模板」生成一份，或直接粘贴卡片 JSON。</div>`;
    return;
  }
  box.innerHTML = `<div class="bc-stage">${blCardHtml(blWithVars(tpl, blVarsForPreview()))}</div>`;
  blFitPreview();
}

/* ---------------- 今日待发 ---------------- */

function blYears(joinDate, today) {
  if (!joinDate || !today || joinDate.length < 10) return 0;
  const jy = Number(joinDate.slice(0, 4));
  const ty = Number(today.slice(0, 4));
  if (!jy || jy >= ty) return 0;
  if (joinDate.slice(5, 10) !== today.slice(5, 10)) return 0;
  return ty - jy;
}

function blEvents(all) {
  const cfg = BL.cfg || {};
  const today = blToday();
  const mmdd = today.slice(5, 10);
  const sc = cfg.scenes || {};
  const cur = all ? "" : BL.scene;
  const want = (k) => !cur || cur === k;
  const out = [];

  // 入职：来自飞书「成员入职」事件，收到后先存着，等人点发送
  if (want("onboard") && sc.onboard && sc.onboard.enabled !== false) {
    for (const it of (BL.onboard || [])) {
      const p = { name: it.name || "", openId: it.openId || "", joinDate: it.joinDate || today, empNo: "", birthday: "", leader: "", dept: "", deptIds: it.deptIds || [] };
      out.push({ scene: "onboard", to: "self", p, years: 0, src: "event" });
    }
  }

  // 生日 / 周年：来自通讯录（生日取自人员档案字段，周年按入职时间）
  const users = BL.org.users || [];
  for (const u of users) {
    const p = {
      name: u.name || "", openId: u.openId || "", empNo: u.empNo || "",
      dept: u.deptName || "", joinDate: blTsDate(u.joinTime), birthday: u.birthday || "",
      leader: "", deptIds: u.deptIds || [],
    };
    if (want("birthday") && sc.birthday && sc.birthday.enabled !== false && p.birthday && blMmdd(p.birthday) === mmdd) {
      out.push({ scene: "birthday", to: "self", p, years: 0 });
    }
    const y = blYears(p.joinDate, today);
    if (want("anniversary") && sc.anniversary && sc.anniversary.enabled !== false && y >= ((sc.anniversary.yearsMin) || 1)) {
      out.push({ scene: "anniversary", to: "self", p, years: y });
    }
  }

  // 节日：只发选中的目标（人员 / 部门成员 / 群）
  const fes = cfg.festival || {};
  const tg = fes.targets || {};
  const onFest = want("festival") && sc.festival && sc.festival.enabled !== false;
  if (onFest) {
    // 人员 / 部门 / 用户组会重叠，同一个人只发一条
    const seenPerson = new Set();
    for (const per of (tg.persons || [])) {
      const oid = per.openId || "";
      if (oid && seenPerson.has(oid)) continue;
      if (oid) seenPerson.add(oid);
      out.push({ scene: "festival", to: "person", p: { name: per.name || "", openId: oid },
        festival: fes.name || "节日", chatName: "", members: 0 });
    }
    // 部门同样不展开：列表里整个部门占一行，发送时再按成员逐个发
    for (const dept of (tg.depts || [])) {
      const list = (dept.members || []).filter((m) => m.openId);
      const first = list[0] || {};
      out.push({
        scene: "festival", to: "dept",
        deptId: dept.id || "", deptName: dept.name || "部门",
        memberList: list, festival: fes.name || "节日", members: list.length,
        p: { name: first.name || "", openId: first.openId || "" },
      });
    }
    // 用户组不展开：列表里整组占一行，发送时再按成员逐个发
    for (const grp of (tg.groups || [])) {
      const list = (grp.members || []).filter((m) => m.openId);
      if (!list.length) continue;
      const first = list[0] || {};
      out.push({
        scene: "festival", to: "group",
        groupId: grp.groupId || "", groupName: grp.name || "用户组",
        memberList: list, festival: fes.name || "节日", members: list.length,
        p: { name: first.name || "", openId: first.openId || "" },
      });
    }
    for (const c of (tg.chats || [])) {
      out.push({ scene: "festival", to: "chat", chatId: c.chatId || "", chatName: c.name || "群聊",
        festival: fes.name || "节日", members: c.members || 0 });
    }
  }
  return out;
}

/** 各种写法的生日 → MM-DD（后端已归一化，这里兜一层，兼容手填的 2026-12-06）。 */
function blMmdd(v) {
  const s = String(v || "").trim().replace(/\./g, "-").replace(/\//g, "-");
  const m = s.match(/(\d{1,2})[-月](\d{1,2})/);
  if (m) return `${String(m[1]).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}`;
  const d = s.replace(/\D/g, "");
  if (d.length === 4) return `${d.slice(0, 2)}-${d.slice(2, 4)}`;
  return s;
}

/** 秒时间戳 → YYYY-MM-DD（0 或缺失时为空）。 */
function blTsDate(ts) {
  const n = Number(ts || 0);
  if (!n) return "";
  const d = new Date(n * 1000);
  const p2 = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

function blVarsFor(e) {
  const p = e.p || {};
  const fes = BL.cfg.festival || {};
  return {
    name: p.name || "",
    leader: p.leader || "",
    join_date: p.joinDate || "",
    emp_no: p.empNo || "",
    years: e.years || blYears(p.joinDate, blToday()),
    date: blToday(),
    company: BL.cfg.company || "飞鹰服务辅助平台",
    dept: e.deptName || p.dept || fes.dept || BL.vars.dept || "",
    birthday: p.birthday ? blMmdd(p.birthday) : "",
    festival: e.festival || fes.name || BL.vars.festival,
    members: e.members || fes.members || 0,
    chat_name: e.chatName || fes.chatName || "",
  };
}

function blEventSub(e) {
  if (e.to === "chat") return `${e.festival || "节日"} · ${e.members ? e.members + " 人" : "群聊"}`;
  if (e.to === "group") return `用户组 · ${e.members || 0} 人 · 发送时逐个发`;
  if (e.to === "dept") {
    return e.members ? `部门 · ${e.members} 人 · 发送时逐个发` : "部门 · 没有可见成员";
  }
  if (e.scene === "onboard") return e.src === "event" ? "入职事件" : "今天入职";
  if (e.scene === "birthday") return e.to === "leader" ? `给上级 · ${e.p.leader}` : "今天生日";
  if (e.scene === "anniversary") return `第 ${e.years} 年`;
  if (e.scene === "festival") {
    if (e.deptName) return `部门 · ${e.deptName}`;
    if (e.groupName) return `用户组 · ${e.groupName}`;
    return "节日祝福";
  }
  return "";
}

function blEventTo(e) {
  if (e.to === "chat") return e.chatName || "团队群";
  if (e.to === "group") return e.groupName || "用户组";
  if (e.to === "dept") return e.deptName || "部门";
  if (e.to === "leader") return e.p.leader || "直属上级";
  return e.p.name || "本人";
}

/** 行右侧的身份标签：群聊 / 个人 / 上级版 / 本人。 */
function blEventTag(e) {
  if (e.to === "chat") return ["chat", "群聊"];
  if (e.to === "group") return ["group", "用户组"];
  if (e.to === "dept") return ["dept", "部门"];
  if (e.to === "person") return ["self", "个人"];
  if (e.to === "leader") return ["leader", "上级版"];
  return ["self", "本人"];
}

/** 缓存周期与下次刷新倒计时：每个场景在「今日待发」下显示一行。 */
function blFmtLeft(ms) {
  if (ms === null || ms === undefined) return "";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return `${h} 小时${m ? ` ${m} 分` : ""}`;
  }
  if (s >= 60) return `${Math.round(s / 60)} 分`;
  return "不到 1 分";
}

function blNoteText() {
  const sc = BL.scene;
  if (sc === "onboard") return "实时 · 事件推送";
  if (sc === "festival") return "即时生效 · 按当天节日筛选";
  if (sc === "anniversary") {
    const tsv = BL.meta && BL.meta.members && BL.meta.members.ts;
    if (!tsv) return "入职 / 离职时刷新";
    const dv = new Date(tsv);
    const hhv = `${String(dv.getHours()).padStart(2, "0")}:${String(dv.getMinutes()).padStart(2, "0")}`;
    const pv = BL.meta && BL.meta.pendingRefresh ? " · 正在刷新…" : "";
    return `上次 ${hhv} 更新 · 入职 / 离职时刷新${pv}`;
  }
  const m = BL.meta;
  const ts = m && m.members && m.members.ts;
  if (!ts) return "入职 / 离职时刷新";
  const d = new Date(ts);
  const hh = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const pending = m && m.pendingRefresh ? " · 正在刷新…" : "";
  return `上次 ${hh} 更新 · 入职 / 离职时刷新${pending}`;
}

function blPaintNote() {
  const el = document.getElementById("bl-update-note");
  if (!el) return;
  const t = blNoteText();
  if (el.textContent !== t) el.textContent = t;
}

async function blLoadMeta() {
  try {
    const r = await apiGet("/api/modules/blessing/org/meta");
    BL.meta = (r && r.data) || null;
  } catch (e) {
    BL.meta = null;
  }
  blPaintNote();
  if (!BL.noteTimer) BL.noteTimer = setInterval(blPaintNote, 20000);
}

function blRenderToday() {
  const box = document.getElementById("bl-today");
  const cnt = document.getElementById("bl-today-count");
  if (!box) return;
  const ev = blEvents();
  const pickBtn = document.getElementById("bl-today-pick");
  if (pickBtn) pickBtn.style.display = BL.scene === "festival" ? "" : "none";
  if (cnt) {
    const pg = BL.org.progress;
    if (pg && pg.active) {
      cnt.innerText = pg.total ? `${pg.done}/${pg.total} · ${pg.users} 人` : "准备中…";
    } else {
      cnt.innerText = ev.length ? `${ev.length} 条` : "0 条";
    }
  }
  if (!ev.length) {
    box.innerHTML = `<div class="bl-preview-empty">${escapeHtml(blTodayEmptyTip())}</div>`;
    blRenderTodayHint();
    return;
  }
  box.innerHTML = ev.map((e, i) => {
    const s = blSceneMeta(e.scene);
    const [tagCls, tagText] = blEventTag(e);
    return `<label class="bl-row">
      <input type="checkbox" class="bl-row-check" data-i="${i}" checked onchange="blRenderTodayHint()">
      <span class="bl-badge ${e.scene}">${s.badge}</span>
      <span class="bl-row-main">
        <span class="bl-row-name">${escapeHtml(blEventTo(e))}</span>
        <span class="bl-row-sub">${escapeHtml(blEventSub(e))}</span>
      </span>
      <span class="bl-row-tag ${tagCls}">${tagText}</span>
      <button class="bl-mini" onclick="event.preventDefault();blPreviewRow(${i})">预览</button>
    </label>`;
  }).join("");
  blRenderTodayHint();
  requestAnimationFrame(blSyncCardHeights);
}

function blRenderTodayHint() {
  const hint = document.getElementById("bl-today-hint");
  if (!hint) return;
  const boxes = [...document.querySelectorAll("#bl-today input[type=checkbox]")];
  const n = boxes.filter((b) => b.checked).length;
  hint.innerText = `已选 ${n} 条 · 发送后可在下方历史记录按 msg ID 追踪或撤回`;
}

function blPreviewRow(i) {
  const ev = blEvents();
  const e = ev[i];
  if (!e) return;
  if (e.to === "chat") {
    BL.scene = "festival";
    BL.target = "self";
  } else {
    BL.scene = e.scene;
    BL.target = e.to === "leader" ? "leader" : "self";
  }
  BL.vars = Object.assign({}, blVarsFor(e), { date: blToday() });
  blRenderScenes();
  blRenderBanner();
  blRenderTargets();
  blRenderVars();
  blFillJson();
  blRenderPreview();
  const box = document.getElementById("bl-preview");
  if (box) box.scrollIntoView({ behavior: "smooth", block: "center" });
}

/* ---------------- 发送 ---------------- */

function blCardTitle(card) {
  const h = card && card.header;
  return (h && h.title && (h.title.content || "")) || "";
}

async function blSendSelected() {
  if (BL.sending) return;
  const boxes = [...document.querySelectorAll("#bl-today input[type=checkbox]")];
  const ids = boxes.filter((b) => b.checked).map((b) => Number(b.dataset.i));
  const ev = blEvents();
  const pick = ids.map((i) => ev[i]).filter(Boolean);
  const result = document.getElementById("bl-result");
  if (!pick.length) { toast("先勾选要发送的卡片"); return; }

  const tk = await blToken();
  if (!tk) return;

  // 一条待发 → 一张卡；但用户组要按组内成员逐个发（每人一张）
  const oneMsg = (e, to, p) => {
    const openId = to === "person" || to === "self" ? (p.openId || "") : to === "leader" ? (p.leaderOpenId || "") : "";
    const tpl = blTpl(e.scene, to) || blTpl(e.scene, "self");
    const vars = blVarsFor(Object.assign({}, e, { p }));
    const card = blWithVars(tpl || {}, vars);
    return {
      open_id: openId,
      chat_id: to === "chat" ? (e.chatId || "") : "",
      name: p.name || blEventTo(e),
      scene: e.scene,
      to,
      title: blCardTitle(card),
      identity: BL.mode,
      appId: (blCred() || {}).appId || "",
      card,
    };
  };
  const messages = pick.flatMap((e) => {
    if (e.to === "group" || e.to === "dept") {
      return (e.memberList || []).map((m) =>
        oneMsg(e, "person", { name: m.name || "", openId: m.openId || "", dept: m.deptName || "" }));
    }
    return [oneMsg(e, e.to, e.p || {})];
  });

  if (!messages.length) {
    if (result) result.innerHTML = `<div class="bl-fail">选中 ${pick.length} 个目标，但没有可发送的成员（部门里没有可见成员）</div>`;
    toast("没有可发送的成员");
    return;
  }

  BL.sending = true;
  const hasBulk = pick.some((e) => e.to === "group" || e.to === "dept");
  const groupNote = hasBulk ? "（部门 / 用户组已展开为成员逐个发送）" : "";
  if (result) result.innerHTML = `<div class="bl-sending">正在发送 ${messages.length} 张卡片…${groupNote}</div>`;
  let r = null;
  try {
    r = await apiPost("/api/modules/blessing/run", Object.assign({ messages }, { [tk.key]: tk.value }));
  } catch (e) {
    r = { success: false, message: "本地服务未响应" };
  }
  BL.sending = false;

  if (!r || !r.success) {
    if (result) result.innerHTML = `<div class="bl-fail">⚠ ${escapeHtml((r && r.message) || "发送失败")}</div>`;
    blLoadHist(BL.histDays);
    return;
  }
  const d = r.data || {};
  const fails = (d.items || []).filter((x) => !x.ok);
  if (result) {
    result.innerHTML = `<div class="bl-result-line">成功 <b>${d.sent || 0}</b> 张 · 失败 <b class="${fails.length ? "fail" : ""}">${d.failed || 0}</b> 张</div>` +
      fails.map((x) => `<div class="bl-fail">· ${escapeHtml(x.name || x.open_id || "")}（${escapeHtml(x.scene)}）：${escapeHtml(x.message || "发送失败")}</div>`).join("");
  }
  BL.cfg.auto.lastRun = blToday();
  BL.lastSendAt = Date.now();
  blSaveNow();
  toast(`已发送 ${d.sent || 0} 张祝福卡片`);
  blLoadHist(BL.histDays);
}

/** 到点自动发送：只在页面打开时触发，避免程序没开也发消息。 */
function blMaybeAutoRun() {
  const a = BL.cfg.auto || {};
  if (!a.enabled) return;
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  if (hhmm < (a.time || "09:30")) return;
  if (a.lastRun === blToday()) return;
  if (!blEvents(true).length) return;
  setTimeout(() => { toast("已到设定时间，正在自动发送今天的祝福卡片"); blSendSelected(); }, 1800);
}

/* ---------------- 三栏等高：以今日待发为基准，预览卡等比缩放 ---------------- */

function blSyncCardHeights() {
  const json = document.getElementById("bl-json-card");
  const prev = document.getElementById("bl-preview-card");
  const today = document.getElementById("bl-today-card");
  if (!json || !prev || !today) return;

  // 三卡同一高度：以今日待发的自然高度为下限，同时跟随窗口高度，避免内容少时右侧矮一截
  json.style.height = "auto";
  prev.style.height = "auto";
  today.style.height = "auto";
  const h = Math.round(today.getBoundingClientRect().height);
  const top = Math.max(0, json.getBoundingClientRect().top);
  const room = Math.round(window.innerHeight - top - 18);
  const base = Math.round(Math.max(h || 0, Math.min(Math.max(room, 420), 820)));
  json.style.height = base + "px";
  prev.style.height = base + "px";
  today.style.height = base + "px";
  blFitPreview();
}

/** 预览卡片整体等比缩放，保证完整落在预览区内。 */
function blFitPreview() {
  const stage = document.getElementById("bl-preview");
  if (!stage) return;
  const inner = stage.querySelector(".bc-stage");
  if (!inner) return;
  inner.style.transform = "none";
  inner.style.marginTop = "0px";
  const card = inner.firstElementChild;
  if (!card) return;

  const padY = 24;
  const padX = 28;
  const availH = stage.clientHeight - padY;
  const availW = stage.clientWidth - padX;
  if (availH <= 0 || availW <= 0) return;

  const w = inner.offsetWidth;
  const h = inner.offsetHeight;
  const s = Math.min(1, availW / w, availH / Math.max(h, 1));
  if (s < 0.999) {
    inner.style.transformOrigin = "top center";
    inner.style.transform = `scale(${s})`;
    const rest = availH - h * s;
    inner.style.marginTop = `${Math.max(0, Math.round(rest / 2))}px`;
  }
}

let blResizeTimer = 0;
window.addEventListener("resize", () => {
  if (!BL.loaded) return;
  clearTimeout(blResizeTimer);
  blResizeTimer = setTimeout(() => {
    if (!document.getElementById("bl-json-card")) return;
    blSyncCardHeights();
  }, 120);
});

/* ---------------- 选群（节日群发） ---------------- */

function blOpenGroupPicker() {
  const c = blCred();
  if (!c) { toast("先在页面右上角选一个发送凭证"); return; }
  openModal("选择群聊 · 节日祝福发到这里", `
    <div class="bl-gp">
      <div class="bl-gp-bar">
        <input id="bl-gp-search" placeholder="搜索群名称…" oninput="blFilterGroups(this.value)">
        <button class="bl-btn" onclick="blLoadGroups()">刷新</button>
      </div>
      <div class="bl-gp-list" id="bl-gp-list"><div class="bl-gp-empty">正在读取机器人所在的群…</div></div>
      <div class="bl-gp-foot">只列出机器人已加入的群。选中后立即保存，发送时按 <b>chat_id</b> 发到这个群。</div>
    </div>`);
  blLoadGroups();
}

async function blLoadGroups() {
  const box = document.getElementById("bl-gp-list");
  const c = blCred();
  if (!box) return;
  if (!c) {
    box.innerHTML = `<div class="bl-gp-empty">还没有凭证，请到「凭证管理」添加后再选群。</div>`;
    return;
  }
  box.innerHTML = `<div class="bl-gp-empty">正在读取机器人所在的群…</div>`;
  BL.groups = null;
  let r = null;
  try {
    r = await apiGet(`/api/modules/blessing/chats?app_id=${encodeURIComponent(c.appId)}`);
  } catch (e) { r = null; }
  if (!r || !r.success) {
    box.innerHTML = `<div class="bl-gp-empty">读取失败：${escapeHtml((r && r.message) || "本地服务未响应")}<br>确认凭证密钥已保存、且机器人已加入群。</div>`;
    return;
  }
  BL.groups = (r.data && r.data.items) || [];
  blRenderGroups();
}

function blFilterGroups(kw) {
  blRenderGroups(kw);
}

function blRenderGroups(kw) {
  const box = document.getElementById("bl-gp-list");
  if (!box) return;
  const list = BL.groups || [];
  const q = String(kw || "").trim().toLowerCase();
  const hit = q ? list.filter((g) => (g.name || "").toLowerCase().indexOf(q) >= 0 || (g.chatId || "").indexOf(q) >= 0) : list;
  if (!list.length) {
    box.innerHTML = `<div class="bl-gp-empty">机器人还没有加入任何群。先在飞书里把机器人拉进团队群，再点「刷新」。</div>`;
    return;
  }
  if (!hit.length) {
    box.innerHTML = `<div class="bl-gp-empty">没有匹配「${escapeHtml(kw)}」的群。</div>`;
    return;
  }
  const cur = (BL.cfg.festival || {}).chatId;
  box.innerHTML = hit.map((g) => `<button class="bl-gp-row ${g.chatId === cur ? "active" : ""}" onclick="blPickGroup('${escapeHtml(g.chatId)}')">
      ${blAva(g.avatar, g.name || "群")}
      <span class="bl-gp-main">
        <span class="bl-gp-name">${escapeHtml(g.name || "未命名群")}</span>
        <span class="bl-gp-sub">${escapeHtml(g.chatId)}${g.members ? ` · ${g.members} 人` : ""}</span>
      </span>
      <span class="bl-gp-check">${g.chatId === cur ? "✓ 当前" : ""}</span>
    </button>`).join("");
}

function blPickGroup(chatId) {
  const g = (BL.groups || []).find((x) => x.chatId === chatId);
  if (!g) return;
  BL.cfg.festival = Object.assign({}, BL.cfg.festival || {}, {
    chatId: g.chatId,
    chatName: g.name,
    members: g.members || (BL.cfg.festival || {}).members || 0,
  });
  BL.vars.chat_name = g.name;
  blSaveNow();
  blRenderScenes();
  blRenderToday();
  closeModal();
  toast(`节日群已设为「${g.name}」`);
}

/* ---------------- 历史发送记录 ---------------- */

async function blLoadHist(days, force) {
  BL.histDays = Number(days) || 7;
  const sel = document.getElementById("bl-hist-days");
  if (sel && String(BL.histDays) !== sel.value) sel.value = String(BL.histDays);
  let r = null;
  try {
    r = await apiGet(`/api/modules/blessing/history?days=${BL.histDays}&limit=120`);
  } catch (e) { r = null; }
  if (!r || !r.success) {
    BL.hist = [];
    BL.histMeta = null;
    blRenderHist(r && r.message);
    return;
  }
  const d = r.data || {};
  BL.hist = d.items || [];
  BL.histMeta = { days: d.days, counts: d.counts || {} };
  blRenderHist();
}

function blSetHistDays(v) {
  blLoadHist(v, true);
}

function blRenderHist(err) {
  const box = document.getElementById("bl-hist");
  const meta = document.getElementById("bl-hist-meta");
  if (!box) return;
  const items = BL.hist || [];
  const counts = (BL.histMeta && BL.histMeta.counts) || {};
  const sent = counts.sent || 0, failed = counts.failed || 0;
  const rate = sent + failed ? Math.round((sent / (sent + failed)) * 1000) / 10 : 0;
  if (meta) {
    meta.innerText = items.length
      ? `近 ${BL.histDays} 天 ${items.length} 条 · 送达率 ${rate}%`
      : `近 ${BL.histDays} 天 · 暂无记录`;
  }
  if (err) {
    box.innerHTML = `<div class="bl-hist-empty">历史记录读取失败：${escapeHtml(err)}</div>`;
    return;
  }
  if (!items.length) {
    box.innerHTML = `<div class="bl-hist-empty">还没有发送记录。在「今日待发」勾选后点「发送选中」，这里的每一张卡都能按 msg ID 追踪与撤回。</div>`;
    return;
  }
  box.innerHTML = `<div class="bl-hist-scroll"><table class="bl-table">
    <thead><tr>
      <th>msg_id</th><th>类型</th><th>收件人</th><th>卡片标题</th><th>发送时间</th>
      <th>状态</th><th>凭证</th><th class="r">操作</th>
    </tr></thead>
    <tbody>${items.map((it, i) => blHistRow(it, i)).join("")}</tbody>
  </table></div>`;
}

function blHistRow(it, i) {
  const s = blSceneMeta(it.scene);
  const mid = it.message_id || "";
  const midShort = mid ? mid.slice(0, 18) : "—";
  const status = it.status || "sent";
  const stText = status === "sent" ? "已送达" : status === "failed" ? "失败" : "已撤回";
  const toText = it.to === "chat" ? (it.name || "群聊") : it.to === "leader" ? `给上级 · ${it.name || ""}` : (it.name || "本人");
  const app = it.appId ? `…${String(it.appId).slice(-4)}` : "—";
  return `<tr data-i="${i}">
    <td class="mono" title="${escapeHtml(mid)}">${escapeHtml(midShort)}</td>
    <td><span class="bl-badge ${it.scene}">${s.badge}</span></td>
    <td>${escapeHtml(toText)}</td>
    <td class="bl-title-cell" title="${escapeHtml(it.title || "")}">${escapeHtml(it.title || "—")}</td>
    <td class="mono">${escapeHtml((it.time || "").slice(5, 16))}</td>
    <td><span class="bl-state ${status}">${stText}</span></td>
    <td class="mono">${escapeHtml(app)}</td>
    <td class="r bl-actions">
      <button class="bl-mini" onclick="blViewCard(${i})">查看</button>
      ${status === "sent"
        ? `<button class="bl-mini danger" data-mid="${escapeHtml(mid)}" onclick="blRecall(${i}, this)">撤回</button>`
        : ""}
      ${status !== "sent" ? `<button class="bl-mini" onclick="blResend(${i})">重发</button>` : ""}
    </td>
  </tr>`;
}

async function blRecall(i, btn) {
  const it = (BL.hist || [])[i];
  if (!it || !it.message_id) { toast("这条记录没有 msg ID，无法撤回"); return; }
  const tk = await blToken();
  if (!tk) return;
  btn.disabled = true;
  btn.innerText = "撤回中…";
  let r = null;
  try {
    r = await apiPost("/api/modules/blessing/recall", { message_id: it.message_id, [tk.key]: tk.value });
  } catch (e) { r = null; }
  if (!r || !r.success) {
    toast((r && r.message) || "撤回失败，飞书侧不允许撤回这条消息");
    btn.disabled = false;
    btn.innerText = "撤回";
    return;
  }
  it.status = "recalled";
  const tr = btn.closest("tr");
  if (tr) {
    const cell = tr.querySelector(".bl-state");
    if (cell) { cell.className = "bl-state recalled"; cell.innerText = "已撤回"; }
  }
  btn.remove();
  toast("已撤回这张卡片");
}

async function blResend(i) {
  const it = (BL.hist || [])[i];
  if (!it || !it.card) { toast("这条记录没有保存卡片内容，无法重发"); return; }
  if (!it.receive_id) { toast("这条记录没有收件人信息，无法重发"); return; }
  const tk = await blToken();
  if (!tk) return;
  const msg = {
    open_id: it.to === "chat" ? "" : it.receive_id,
    chat_id: it.to === "chat" ? it.receive_id : "",
    name: it.name || "",
    scene: it.scene || "onboard",
    to: it.to || "self",
    title: it.title || blCardTitle(it.card),
    identity: BL.mode,
    appId: (blCred() || {}).appId || "",
    card: it.card,
  };
  let r = null;
  try {
    r = await apiPost("/api/modules/blessing/run", Object.assign({ messages: [msg] }, { [tk.key]: tk.value }));
  } catch (e) { r = null; }
  if (!r || !r.success) { toast((r && r.message) || "重发失败"); return; }
  const d = r.data || {};
  if ((d.sent || 0) > 0) toast("已重发这张卡片");
  else toast("重发失败，请看提示");
  blLoadHist(BL.histDays, true);
}

function blViewCard(i) {
  const it = (BL.hist || [])[i];
  if (!it) return;
  const s = blSceneMeta(it.scene);
  openModal("发送记录 · 卡片详情", `
    <div class="bl-view-body">
      <div class="bl-view-meta">
        <div><span>msg_id</span><b class="mono">${escapeHtml(it.message_id || "—")}</b></div>
        <div><span>状态</span><b>${it.status === "sent" ? "已送达" : it.status === "failed" ? "失败" : "已撤回"}</b></div>
        <div><span>类型</span><b>${s.icon} ${s.name}</b></div>
        <div><span>收件人</span><b>${escapeHtml(it.name || "—")}</b></div>
        <div><span>发送时间</span><b>${escapeHtml(it.time || "—")}</b></div>
        <div><span>凭证</span><b class="mono">${escapeHtml(it.appId ? `…${String(it.appId).slice(-4)}` : "—")}</b></div>
      </div>
      ${it.card ? `<div class="bc-stage">${blCardHtml(it.card)}</div>` : `<div class="bl-preview-empty">这条记录没有保存卡片内容。</div>`}
    </div>`);
}

/* ---------------- 配置保存 ---------------- */

function blSaveSoon() {
  clearTimeout(BL.saveTimer);
  BL.saveTimer = setTimeout(blSaveNow, 600);
}

async function blSaveNow() {
  if (!BL.cfg) return;
  try {
    await apiPost("/api/modules/blessing/config", BL.cfg);
  } catch (e) { /* 保存失败不打断编辑 */ }
}

/** 顶栏「使用说明」。 */
function showBlessingUsage() {
  openModal("祝福卡片 · 使用说明", `
    <div class="usage-body">
      <p><b>四类场景</b>：入职祝福（入职当天）、生日祝福（生日当天）、节日祝福（节日当天发到团队群）、入职周年（入职满 N 年及以上的每年入职日）。每类都能单独开关，并可勾选「同时通知直属上级」。</p>
      <p><b>卡片怎么改</b>：左边是卡片 JSON，改一处右侧预览立刻更新。卡片结构与飞书消息卡片一致，支持 <code>header</code>（含 <code>sub</code> 副行）、<code>div</code>、<code>hr</code>、<code>note</code>、<code>action</code>、<code>column_set</code>、<code>image</code>。</p>
      <p><b>变量</b>：<code>{name}</code> 姓名、<code>{leader}</code> 直属上级、<code>{join_date}</code> 入职日期、<code>{emp_no}</code> 工号、<code>{dept}</code> 团队、<code>{years}</code> 工龄、<code>{date}</code> 当天、<code>{company}</code> 公司名、<code>{festival}</code> 节日名、<code>{members}</code> 群人数。</p>
      <p><b>发给谁</b>：本人版发成员的 <code>open_id</code>；上级版发 <code>leaderOpenId</code>；节日群版发到配置的群 <code>chat_id</code>（<code>receive_id_type=chat_id</code>）。节日 tab 右侧的「群：… ▾」可以从机器人已加入的群里挑一个，选中即保存。</p>
      <p><b>凭证</b>：发送走「凭证管理」里的应用凭证——应用身份用 tenant token，用户身份用已授权的 uat；密钥只在本机加密存储、内存中解密使用。</p>
      <p><b>历史与撤回</b>：每次发送都记一条 <code>msg_id</code>，底部可随时点撤回，能否成功以飞书接口返回为准（超过其时限会报错），失败的可重发。</p>
    </div>`);
}
