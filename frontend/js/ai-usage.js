/* =========================================================
   AI 用量查询：用量统计（T-1）/ 用量日志（准实时）
   数据源：管理端 AI 用量 OpenAPI，应用身份（tenant_access_token）
   ========================================================= */

/** 额度类型（filters.feature_key 与日志 feature_key 共用）。 */
const AIU_FEATURE = {
  1: "AI 通用额度",
  2: "智能纪要",
  3: "飞书 aily",
  4: "CodeM 专用",
  5: "团队订阅席位",
  6: "团队订阅共享",
  7: "团队订阅扩容",
  8: "豆包通用额度",
};

/** 实体类型（响应里 entity_type 的含义）。 */
const AIU_ENTITY = {
  1: "部门",
  2: "成员",
  4: "用户组",
  5: "企业应用",
  6: "aily 工作流",
  7: "aPaaS 应用",
  8: "aily 智能体",
  10: "飞书项目",
  13: "CodeM 沙箱",
};

/** 查询维度：subject_type → 可选 entity_type。 */
const AIU_DIMENSIONS = {
  1: { label: "成员", types: [{ v: 2, l: "open_id" }, { v: 1, l: "user_id" }, { v: 4, l: "union_id" }] },
  2: { label: "部门", types: [{ v: 1, l: "部门 ID" }] },
  3: {
    label: "应用",
    types: [
      { v: 5, l: "企业应用" },
      { v: 6, l: "aily 工作流" },
      { v: 7, l: "aPaaS 应用" },
      { v: 8, l: "aily 智能体" },
      { v: 10, l: "飞书项目" },
      { v: 13, l: "CodeM 沙箱" },
    ],
  },
};

const AIU_DETAIL_COLS = [
  { k: "entity", t: "主体" },
  { k: "usage_value_general_ai_quota", t: "AI 通用额度" },
  { k: "usage_value_ai_notes_quota", t: "智能纪要" },
  { k: "usage_value_feishu_aily_quota", t: "飞书 aily" },
  { k: "usage_value_general_ai_plan_quota", t: "CodeM 专用" },
  { k: "usage_value_doubao_team_subscription_quota", t: "团队订阅席位" },
  { k: "usage_value_doubao_team_gift_quota", t: "团队订阅共享" },
];

const AIU_LOG_COLS = [
  { k: "time", t: "时间" },
  { k: "entity", t: "主体" },
  { k: "feature_key", t: "额度类型" },
  { k: "usage_type", t: "用量类型" },
  { k: "used_quota", t: "消耗" },
  { k: "descriptions", t: "备注" },
];

const AIU = {
  tab: "detail", // detail | log
  appId: "",
  dateStart: "",
  dateEnd: "",
  dimension: 1,
  entityType: 2,
  entityIds: "", // 手填值（非 open_id 成员，或手动粘贴）
  picked: [], // [{openId, name}]：通讯录选中的人
  manual: false, // 成员 + open_id 时是否切到手填
  people: null, // 通讯录成员缓存
  peopleLoading: false,
  peopleError: "",
  pickerOpen: false,
  pickerKw: "",
  feature: "all",
  usageType: "all",
  loaded: false,
  loading: false,
  error: "",
  items: [],
  hasMore: false,
  nextToken: "",
  tokens: [""], // tokens[i] = 第 i+1 页的 page_token
  page: 1,
  elapsed: 0,
  inited: false,
};

/** 本地日期 YYYY-MM-DD，offset 为相对今天的天数。 */
function aiuYmd(offset) {
  const d = new Date();
  d.setDate(d.getDate() + (offset || 0));
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function aiuNum(v) {
  if (v === null || v === undefined || v === "") return "0";
  const n = Number(v);
  if (Number.isNaN(n)) return String(v);
  return n % 1 === 0 ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : n.toFixed(2);
}

function aiuTime(ms) {
  const n = Number(ms);
  if (!n) return "—";
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 当前 tab 允许的维度：日志接口没有部门维度。 */
function aiuDims() {
  return AIU.tab === "log" ? [1, 3] : [1, 2, 3];
}

function aiuTypes(dim) {
  return (AIU_DIMENSIONS[dim] || AIU_DIMENSIONS[1]).types;
}

/** 成员维度 + open_id 才能用通讯录选择器。 */
function aiuCanPick() {
  return AIU.dimension === 1 && AIU.entityType === 2 && !AIU.manual;
}

function renderAiUsage(m) {
  const area = document.getElementById("content");
  area.classList.add("audit-mode");
  const creds = (typeof CRED_ITEMS !== "undefined" ? CRED_ITEMS : []).filter((c) => c.appId);
  if (!AIU.appId && creds.length) AIU.appId = creds[0].appId;
  if (!AIU.inited) {
    AIU.dateStart = aiuYmd(-1);
    AIU.dateEnd = aiuYmd(-1);
    AIU.inited = true;
  }
  if (!aiuDims().includes(AIU.dimension)) AIU.dimension = 1;
  AIU.entityType = aiuTypes(AIU.dimension)[0].v;

  const credOpts = creds.length
    ? creds.map((c) => `<option value="${escapeHtml(c.appId)}" ${c.appId === AIU.appId ? "selected" : ""}>${escapeHtml(c.name || c.appId)}</option>`).join("")
    : `<option value="">未添加凭证</option>`;

  area.innerHTML = `
    <div class="audit-page">
      <div class="filter-card">
        <div class="filter-left" style="gap:22px">
          <div class="filter-item">
            <span class="filter-label">凭证</span>
            <select class="filter-select" id="aiu-cred" style="width:150px;min-width:150px;flex:none" onchange="onAiuCred(this.value)">${credOpts}</select>
          </div>
          <div class="filter-item">
            <span class="filter-label">维度</span>
            <select class="filter-select" id="aiu-dim" style="min-width:104px;flex:none" onchange="onAiuDim(this.value)">
              ${aiuDims().map((d) => `<option value="${d}" ${d === AIU.dimension ? "selected" : ""}>${AIU_DIMENSIONS[d].label}</option>`).join("")}
            </select>
          </div>
          <div class="filter-item">
            <span class="filter-label">ID 类型</span>
            <select class="filter-select" id="aiu-etype" style="width:126px;min-width:126px;flex:none" onchange="onAiuEtype(this.value)">
              ${aiuTypes(AIU.dimension).map((t) => `<option value="${t.v}" ${t.v === AIU.entityType ? "selected" : ""}>${t.l}</option>`).join("")}
            </select>
          </div>
          <div class="filter-item" id="aiu-subject-wrap" style="flex:1 1 340px;min-width:260px"></div>
        </div>
        <div class="filter-right">
          <button class="btn btn-primary" id="aiu-query-btn" style="width:88px;height:34px" onclick="aiuQuery()">查询</button>
          <button class="btn btn-light" style="height:34px;background:#f1f3f5;color:var(--sub)" onclick="aiuReset()">重置</button>
        </div>
      </div>
      <div class="table-card">
        <div class="table-top">
          <div class="tab-group">
            <div class="tab-pill ${AIU.tab === "detail" ? "active" : ""}" onclick="aiuSwitch('detail')">用量统计</div>
            <div class="tab-pill ${AIU.tab === "log" ? "active" : ""}" onclick="aiuSwitch('log')">用量日志</div>
          </div>
          <div style="display:flex;align-items:center;gap:22px;flex:none">
            <div class="filter-item" style="flex:none">
              <span class="filter-label">日期</span>
              <input class="filter-input" type="date" id="aiu-start" style="width:132px;min-width:132px;flex:none" value="${AIU.dateStart}" onchange="AIU.dateStart=this.value" />
              <span class="filter-label">至</span>
              <input class="filter-input" type="date" id="aiu-end" style="width:132px;min-width:132px;flex:none" value="${AIU.dateEnd}" onchange="AIU.dateEnd=this.value" />
            </div>
            <div class="filter-item" style="flex:none">
              <span class="filter-label">额度</span>
              <select class="filter-select" id="aiu-feature" style="width:124px;min-width:124px;flex:none" onchange="AIU.feature=this.value">
                <option value="all">全部</option>
                ${Object.keys(AIU_FEATURE).map((k) => `<option value="${k}" ${AIU.feature === k ? "selected" : ""}>${AIU_FEATURE[k]}</option>`).join("")}
              </select>
            </div>
            <div class="filter-item" style="flex:none">
              <span class="filter-label">用量类型</span>
              <select class="filter-select" id="aiu-usage" style="width:100px;min-width:100px;flex:none" onchange="AIU.usageType=this.value">
                <option value="all">全部</option>
                <option value="1" ${AIU.usageType === "1" ? "selected" : ""}>企业付费</option>
                <option value="2" ${AIU.usageType === "2" ? "selected" : ""}>试用免费</option>
              </select>
            </div>
          </div>
        </div>
        <div id="aiu-table" class="audit-table-body"></div>
        <div class="table-foot" id="aiu-foot"></div>
      </div>
    </div>`;

  aiuRenderSubject();
  aiuRenderTable();
}

// ----- 主体选择：通讯录选人 / 手填 ID -----

function onAiuCred(v) {
  AIU.appId = v;
  AIU.people = null;
  AIU.peopleError = "";
  if (AIU.pickerOpen) aiuRenderPickerPanel();
}

function onAiuDim(v) {
  AIU.dimension = Number(v);
  const types = aiuTypes(AIU.dimension);
  AIU.entityType = types[0].v;
  const sel = document.getElementById("aiu-etype");
  if (sel) {
    sel.innerHTML = types.map((t) => `<option value="${t.v}">${t.l}</option>`).join("");
    sel.value = String(AIU.entityType);
  }
  aiuRenderSubject();
}

function onAiuEtype(v) {
  AIU.entityType = Number(v);
  aiuRenderSubject();
}

function aiuSubjectPlaceholder() {
  if (AIU.dimension === 2) return "部门 ID，0 表示根部门";
  if (AIU.dimension === 3) return "应用 ID，多个用逗号分隔";
  return AIU.entityType === 1 ? "user_id，多个用逗号分隔" : "union_id，多个用逗号分隔";
}

function aiuRenderSubject() {
  const wrap = document.getElementById("aiu-subject-wrap");
  if (!wrap) return;
  if (aiuCanPick()) {
    wrap.innerHTML = `
      <div class="aiu-picker" id="aiu-picker">
        <div class="aiu-picker-box" id="aiu-picker-box" onclick="aiuOpenPicker(event)">
          ${AIU.picked.length
            ? AIU.picked.map((p, i) => `<span class="aiu-chip">${escapeHtml(p.name || p.openId)}<span class="x" onclick="aiuRemovePick(event,${i})">✕</span></span>`).join("")
            : `<span class="aiu-ph">从通讯录选择成员，可多选</span>`}
        </div>
        <div class="aiu-panel" id="aiu-panel" ${AIU.pickerOpen ? "" : "hidden"}>
          <div id="aiu-panel-body"></div>
        </div>
      </div>`;
    if (AIU.pickerOpen) {
      aiuRenderPickerPanel();
      aiuPositionPanel();
    }
  } else {
    wrap.innerHTML = `
      <input class="filter-input" id="aiu-ids" style="width:100%;min-width:220px;max-width:none" placeholder="${aiuSubjectPlaceholder()}" value="${escapeHtml(AIU.entityIds)}" oninput="AIU.entityIds=this.value" />
      ${AIU.dimension === 1 && AIU.entityType === 2
        ? `<span class="aiu-link" onclick="aiuManualMode(false)">从通讯录选择</span>`
        : ""}`;
  }
}

/** 切换手动粘贴 / 通讯录选择。 */
function aiuManualMode(manual) {
  AIU.manual = manual;
  if (manual) {
    AIU.entityIds = AIU.picked.map((p) => p.openId).join(",");
    AIU.pickerOpen = false;
  }
  aiuRenderSubject();
}

function aiuOpenPicker(e) {
  if (e) e.stopPropagation();
  AIU.pickerOpen = true;
  AIU.pickerKw = "";
  aiuRenderSubject();
  aiuLoadPeople();
}

/** 面板浮层跟随选择框位置（筛选卡会裁剪溢出内容，所以用 fixed）。 */
function aiuPositionPanel() {
  const box = document.getElementById("aiu-picker-box");
  const panel = document.getElementById("aiu-panel");
  if (!box || !panel) return;
  const r = box.getBoundingClientRect();
  const w = Math.max(r.width, 420);
  let left = r.left;
  if (left + w > window.innerWidth - 12) left = Math.max(12, window.innerWidth - w - 12);
  panel.style.left = `${left}px`;
  panel.style.top = `${r.bottom + 6}px`;
  panel.style.width = `${w}px`;
}

function aiuClosePicker() {
  if (!AIU.pickerOpen) return;
  AIU.pickerOpen = false;
  aiuRenderSubject();
}

function aiuLoadPeople() {
  if (AIU.people || AIU.peopleLoading) return;
  if (!AIU.appId) {
    AIU.peopleError = "请先选择一条凭证";
    aiuRenderPickerPanel();
    return;
  }
  AIU.peopleLoading = true;
  AIU.peopleError = "";
  aiuRenderPickerPanel();
  apiGet(`/api/modules/blessing/org/users?app_id=${encodeURIComponent(AIU.appId)}`)
    .then((r) => {
      AIU.peopleLoading = false;
      if (!r || !r.success) {
        AIU.peopleError = (r && r.message) || "通讯录没拉到";
        aiuRenderPickerPanel();
        return;
      }
      const d = r.data || {};
      AIU.people = Array.isArray(d.items) ? d.items : [];
      aiuRenderPickerPanel();
    })
    .catch(() => {
      AIU.peopleLoading = false;
      AIU.peopleError = "通讯录没拉到";
      aiuRenderPickerPanel();
    });
}

function aiuRenderPickerPanel() {
  const body = document.getElementById("aiu-panel-body");
  if (!body) return;
  if (AIU.peopleLoading) {
    body.innerHTML = `<div class="aiu-tip">正在读取通讯录…</div>`;
    return;
  }
  if (AIU.peopleError) {
    body.innerHTML = `<div class="aiu-tip">${escapeHtml(AIU.peopleError)}</div>
      <div class="aiu-panel-foot">读不到通讯录可以直接 <a onclick="aiuManualMode(true)">粘贴 open_id</a></div>`;
    return;
  }
  // 输入框只创建一次：过滤时只替换列表，避免拼音输入法的组合过程被打断
  if (!body.querySelector(".aiu-search")) {
    body.innerHTML = `
      <input class="aiu-search" id="aiu-picker-kw" placeholder="搜索姓名 / 邮箱 / open_id" value="${escapeHtml(AIU.pickerKw)}" oninput="aiuFilterPeople(this.value)" />
      <div class="aiu-opt-list" id="aiu-opt-list"></div>
      <div class="aiu-panel-foot" id="aiu-panel-foot"></div>`;
  }
  aiuRenderOptList();
  const foot = document.getElementById("aiu-panel-foot");
  if (foot) foot.innerHTML = `已选 ${AIU.picked.length} 人 · <a onclick="aiuManualMode(true)">直接粘贴 open_id</a>`;
  aiuPositionPanel();
}

function aiuRenderOptList() {
  const box = document.getElementById("aiu-opt-list");
  if (!box) return;
  const kw = (AIU.pickerKw || "").trim().toLowerCase();
  const list = (AIU.people || []).filter((u) => {
    if (!kw) return true;
    return [u.name, u.enName, u.openId, u.empNo].map((x) => String(x || "").toLowerCase()).some((x) => x.includes(kw));
  });
  const picked = AIU.picked.map((p) => p.openId);
  box.innerHTML = list.length
    ? list.slice(0, 200).map((u) => `
        <div class="aiu-opt ${picked.includes(u.openId) ? "sel" : ""}" onclick="aiuPick(event,this)" data-oid="${escapeHtml(u.openId)}" data-name="${escapeHtml(u.name || "")}">
          <span class="aiu-ava">${escapeHtml(String(u.name || u.openId || "?").trim().slice(0, 1))}${u.avatar ? `<img src="${escapeHtml(u.avatar)}" alt="" loading="lazy" onerror="this.remove()">` : ""}</span>
          <span class="aiu-name">${escapeHtml(u.name || u.openId)}</span>
          <span class="oid">${escapeHtml(u.openId)}</span>
        </div>`).join("")
    : `<div class="aiu-tip">没有匹配的成员</div>`;
}

function aiuFilterPeople(v) {
  AIU.pickerKw = v;
  aiuRenderOptList();
}

function aiuPick(e, el) {
  if (e) e.stopPropagation();
  const oid = el.getAttribute("data-oid") || "";
  const name = el.getAttribute("data-name") || "";
  if (!oid) return;
  if (AIU.picked.some((p) => p.openId === oid)) return;
  AIU.picked.push({ openId: oid, name });
  aiuRenderSubject();
  aiuRenderPickerPanel();
}

function aiuRemovePick(e, idx) {
  if (e) e.stopPropagation();
  AIU.picked.splice(idx, 1);
  aiuRenderSubject();
  if (AIU.pickerOpen) aiuRenderPickerPanel();
}

/** 点面板以外的地方收起。 */
if (!window.__aiuDocBound) {
  window.__aiuDocBound = true;
  window.addEventListener("resize", () => { if (AIU.pickerOpen) aiuPositionPanel(); });
  document.addEventListener("click", (e) => {
    if (!AIU.pickerOpen) return;
    const t = e.target;
    if (t && typeof t.closest === "function" && t.closest(".aiu-picker, .aiu-panel")) return;
    aiuClosePicker();
  });
}

// ----- 查询与结果 -----

function aiuParseIds() {
  if (aiuCanPick()) return AIU.picked.map((p) => p.openId);
  const raw = (document.getElementById("aiu-ids") || {}).value;
  return String(raw || AIU.entityIds || "")
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function aiuSwitch(tab) {
  if (AIU.tab === tab) return;
  AIU.tab = tab;
  if (!aiuDims().includes(AIU.dimension)) {
    AIU.dimension = 1;
    AIU.entityType = 2;
  }
  // 统计是 T-1，日志是准实时：默认日期各自给到合理区间
  AIU.dateStart = aiuYmd(tab === "log" ? 0 : -1);
  AIU.dateEnd = aiuYmd(tab === "log" ? 0 : -1);
  AIU.items = [];
  AIU.loaded = false;
  AIU.error = "";
  AIU.page = 1;
  AIU.tokens = [""];
  renderAiUsage({ meta: { key: "ai_usage", title: "AI 用量查询" } });
}

function aiuReset() {
  AIU.entityIds = "";
  AIU.picked = [];
  AIU.manual = false;
  AIU.pickerOpen = false;
  AIU.pickerKw = "";
  AIU.feature = "all";
  AIU.usageType = "all";
  AIU.items = [];
  AIU.loaded = false;
  AIU.error = "";
  AIU.page = 1;
  AIU.tokens = [""];
  AIU.hasMore = false;
  AIU.dateStart = aiuYmd(AIU.tab === "log" ? 0 : -1);
  AIU.dateEnd = AIU.dateStart;
  const f = document.getElementById("aiu-feature");
  if (f) f.value = "all";
  const u = document.getElementById("aiu-usage");
  if (u) u.value = "all";
  const s = document.getElementById("aiu-start");
  if (s) s.value = AIU.dateStart;
  const e = document.getElementById("aiu-end");
  if (e) e.value = AIU.dateEnd;
  aiuRenderSubject();
  aiuRenderTable();
}

async function aiuQuery() {
  if (AIU.loading) return;
  const ids = aiuParseIds();
  if (!ids.length) {
    AIU.error = aiuCanPick() ? "请先从通讯录选择成员" : "请先填写主体 ID";
    AIU.loaded = true;
    aiuRenderTable();
    return;
  }
  if (!AIU.appId) {
    AIU.error = "请先到「凭证管理」添加一条应用凭证";
    AIU.loaded = true;
    aiuRenderTable();
    return;
  }
  const btn = document.getElementById("aiu-query-btn");
  AIU.loading = true;
  if (btn) { btn.disabled = true; btn.innerText = "查询中"; }

  const payload = {
    action: AIU.tab,
    app_id: AIU.appId,
    subject_type: AIU.dimension,
    entity_type: AIU.entityType,
    entity_ids: ids,
    date_start: AIU.dateStart,
    date_end: AIU.dateEnd,
    page_size: 50,
    page_token: AIU.tokens[AIU.page - 1] || "",
  };
  if (AIU.feature !== "all") payload.feature_key = [Number(AIU.feature)];
  if (AIU.usageType !== "all") payload.usage_type = Number(AIU.usageType);

  let r = null;
  try { r = await apiPost("/api/modules/ai_usage/run", payload); } catch (e) { r = null; }

  AIU.loading = false;
  if (btn) { btn.disabled = false; btn.innerText = "查询"; }

  if (!r || !r.success) {
    AIU.error = (r && r.message) || "本地服务未响应";
    AIU.items = [];
    AIU.loaded = true;
    AIU.hasMore = false;
    aiuRenderTable();
    return;
  }

  const d = r.data || {};
  const data = d.data || {};
  AIU.items = Array.isArray(data.items) ? data.items : [];
  AIU.hasMore = !!data.has_more;
  AIU.nextToken = data.page_token || "";
  AIU.elapsed = d.elapsed_ms || 0;
  AIU.error = "";
  AIU.loaded = true;
  aiuRenderTable();
}

function aiuGoPage(delta) {
  if (AIU.loading) return;
  if (delta > 0 && !AIU.hasMore) return;
  if (delta < 0 && AIU.page <= 1) return;
  if (delta > 0) {
    AIU.tokens[AIU.page] = AIU.nextToken;
    AIU.page += 1;
  } else {
    AIU.page -= 1;
  }
  aiuQuery();
}

function aiuCell(item, col) {
  if (col.k === "entity") {
    const type = AIU_ENTITY[item.entity_type] || (item.entity_type ? `类型 ${item.entity_type}` : "");
    const id = item.entity_id || "";
    const name = (AIU.picked.find((p) => p.openId === id) || {}).name || "";
    return `<div style="display:flex;align-items:center;gap:8px;min-width:0">
      <span style="font-size:12px;color:var(--sub);flex:none">${type}</span>
      ${name ? `<span style="flex:none">${escapeHtml(name)}</span>` : ""}
      <span class="mono" style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${escapeHtml(id)}</span>
    </div>`;
  }
  if (col.k === "time") return `<span class="mono">${aiuTime(item.time)}</span>`;
  if (col.k === "feature_key") return AIU_FEATURE[item.feature_key] || (item.feature_key ? `类型 ${item.feature_key}` : "—");
  if (col.k === "usage_type") return item.usage_type === 1 ? "企业付费" : item.usage_type === 2 ? "试用免费" : "—";
  if (col.k === "descriptions") {
    const ds = item.descriptions;
    if (!ds) return "—";
    if (Array.isArray(ds)) {
      const txt = ds.map((x) => (x && (x.value || x.text || x.name)) || (typeof x === "string" ? x : "")).filter(Boolean).join(" · ");
      return escapeHtml(txt || "—");
    }
    if (typeof ds === "object") return escapeHtml(ds.value || ds.text || "—");
    return escapeHtml(String(ds));
  }
  const v = item[col.k];
  return `<span class="mono">${aiuNum(v)}</span>`;
}

function aiuRenderTable() {
  const box = document.getElementById("aiu-table");
  const foot = document.getElementById("aiu-foot");
  if (!box) return;

  if (AIU.error) {
    box.innerHTML = `<div style="padding:20px"><div class="err-banner">${escapeHtml(AIU.error)}</div></div>`;
    if (foot) foot.innerHTML = "";
    return;
  }

  if (!AIU.loaded) {
    box.innerHTML = `<div class="audit-empty"><div class="ae-text">选择凭证与主体后查询${AIU.tab === "detail" ? "（数据截至昨日）" : ""}</div></div>`;
    if (foot) foot.innerHTML = "";
    return;
  }

  if (!AIU.items.length) {
    box.innerHTML = `<div class="audit-empty"><div class="ae-text">所选范围内没有用量记录</div></div>`;
    if (foot) foot.innerHTML = "";
    return;
  }

  const cols = AIU.tab === "detail" ? AIU_DETAIL_COLS : AIU_LOG_COLS;
  const head = cols.map((c) => `<th>${c.t}</th>`).join("");
  const rows = AIU.items
    .map((it) => `<tr>${cols.map((c) => `<td>${aiuCell(it, c)}</td>`).join("")}</tr>`)
    .join("");
  box.innerHTML = `
    <div style="height:100%;overflow:auto">
      <table class="audit">
        <thead><tr>${head}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;

  if (foot) {
    const canPrev = AIU.page > 1;
    const canNext = AIU.hasMore;
    foot.innerHTML = `
      <span>${AIU.tab === "detail" ? "用量统计" : "用量日志"} · 第 ${AIU.page} 页 · 本页 ${AIU.items.length} 条${AIU.elapsed ? ` · ${AIU.elapsed}ms` : ""}</span>
      <div class="pager">
        <button class="pg" ${canPrev ? "" : "disabled"} onclick="aiuGoPage(-1)">‹</button>
        <span class="pg active">${AIU.page}</span>
        <button class="pg" ${canNext ? "" : "disabled"} onclick="aiuGoPage(1)">›</button>
      </div>`;
  }
}

/** 顶栏「使用说明」：权限、日期跨度、主体写法。 */
function showAiUsageHelp() {
  openModal("AI 用量查询 · 使用说明", `
    <div class="kv"><span class="k">权限</span><span class="v" style="text-align:left">给凭证对应的自建应用开通「查看 AI 用量详情」与「查看 AI 用量日志」权限并发布版本，应用需是企业自建应用</span></div>
    <div class="kv"><span class="k">身份</span><span class="v" style="text-align:left">接口只接受应用身份（tenant_access_token），用户身份会报「user access token not support」</span></div>
    <div class="kv"><span class="k">日期</span><span class="v" style="text-align:left">用量统计是 T-1 数据，日志准实时；起止跨度最多 365 天</span></div>
    <div class="kv"><span class="k">主体</span><span class="v" style="text-align:left">成员可从通讯录直接选（open_id）；部门 ID 填 0 表示根部门；一次最多 100 个主体，部门只能 1 个</span></div>
    <div class="kv"><span class="k">限流</span><span class="v" style="text-align:left">接口 1 QPS，翻页请逐页点「下一页」</span></div>`);
}
