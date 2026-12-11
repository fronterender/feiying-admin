/* =========================================================
   应用审计视图：凭证查询、状态筛选、分页、详情与导出
   ========================================================= */

/** 行高（与 css/audit.css 中 tbody tr 高度保持一致）。 */
const AUDIT_ROW_HEIGHT = 57;

function renderAudit(m) {
  const area = document.getElementById("content");
  area.classList.add("audit-mode");
  area.innerHTML = `
    <div class="audit-page">
      <div class="audit-card">
        <div id="audit-id-bar"></div>
        <div id="audit-error"></div>
      </div>

        <div class="filter-card">
          <div class="filter-left">
            <span class="filter-tag">高级筛选</span>
            <div class="filter-item">
              <span class="filter-label">状态</span>
              <select class="filter-select" id="audit-filter-status" onchange="onAuditStatus(this.value)">
                <option value="all">全部</option>
                <option value="enabled">启用</option>
                <option value="stopped">停用</option>
                <option value="not_enabled">未启用</option>
              </select>
            </div>
            <div class="filter-item">
              <span class="filter-label">关键词</span>
              <input class="filter-input" id="audit-filter-kw" placeholder="应用名称或 AppID" oninput="onAuditSearch(this.value)" />
            </div>
            <div class="filter-item">
              <span class="filter-label">排序</span>
              <select class="filter-select" id="audit-filter-sort" onchange="onAuditSort(this.value)">
                <option value="default">默认</option>
                <option value="name">名称 A→Z</option>
                <option value="status">已开启优先</option>
              </select>
            </div>
          </div>
          <div class="filter-right">
            <button class="btn btn-primary" id="audit-query-btn" style="width:104px;height:38px" onclick="runAuditQuery()">🔍 查询</button>
            <button class="btn btn-light" style="height:38px;background:#f1f3f5;color:var(--sub)" onclick="resetAudit()">重置</button>
          </div>
        </div>
      <div class="audit-progress" id="audit-progress" hidden></div>
      <div class="table-card">
        <div class="table-top">
          <div class="tab-group" id="audit-tabs"></div>
          <div class="audit-source" id="audit-source"></div>
          <div class="table-tools">
            <button class="tool-btn" onclick="exportAudit()">⬇ 导出</button>
            <button class="icon-btn sm" title="刷新" onclick="refreshAudit()">⟳</button>
          </div>
        </div>
        <div id="audit-table" class="audit-table-body"></div>
        <div class="table-foot" id="audit-foot"></div>
      </div>
    </div>`;

  idRenderBar("audit");
  renderAuditTable();
  auditHydrateFromCache();
}

/** 打开页面先取一次：有缓存就直接铺数据，不用再点查询。 */
async function auditHydrateFromCache() {
  try {
    const r = await apiGet("/api/modules/audit_app/progress");
    const p = r && r.success ? r.data : null;
    if (p && p.done && p.data && !audit.loaded && !audit.error) {
      auditApplyProgress(p, { silent: true });
    }
  } catch (e) { /* 首次进页面没有缓存，忽略 */ }
}

function showUsage() {
  openModal("使用说明", `
    <div class="kv"><span class="k">1</span><span class="v" style="text-align:left">先在「系统配置 → 凭证管理」里添加一条凭证（名称、AppID、密钥只在这一处填）</span></div>
    <div class="kv"><span class="k">2</span><span class="v" style="text-align:left">给该应用开通「获取企业内全部应用的信息」权限，并发布版本</span></div>
    <div class="kv"><span class="k">3</span><span class="v" style="text-align:left">选择应用身份或用户身份后点击查询，平台按每页 50 条循环拉取企业内全部应用</span></div>
    <div class="kv"><span class="k">4</span><span class="v" style="text-align:left">结果可筛选、搜索、导出 CSV；启停请到开放平台管理后台操作</span></div>
    <div class="kv"><span class="k">说明</span><span class="v" style="text-align:left">凭证只在本次查询内使用，不落盘、不打日志</span></div>`);
}

function resetAudit() {
  if (typeof idState === "function") { const st = idState("audit"); st.uat = ""; st.uatName = ""; st.status = ""; st.expires = 0; idRenderBar("audit"); }
  audit.apps = [];
  audit.summary = { total: 0, enabled: 0, disabled: 0 };
  audit.elapsed = 0;
  audit.queriedAt = "";
  audit.loaded = false;
  audit.tab = "all";
  audit.keyword = "";
  audit.sort = "default";
  audit.page = 1;
  audit.pages = 0;
  audit.cached = false;
  audit.updatedAt = "";
  audit.updatedBy = "";
  audit.error = "";
  const stSel = document.getElementById("audit-filter-status");
  if (stSel) stSel.value = "all";
  const kwEl = document.getElementById("audit-filter-kw");
  if (kwEl) kwEl.value = "";
  const sortSel = document.getElementById("audit-filter-sort");
  if (sortSel) sortSel.value = "default";
  renderAuditTable();
}

/** 尝试读本地缓存；命中就渲染并返回 true。 */
async function auditTryCache(payload) {
  try {
    const c = await apiGet(`/api/modules/audit_app/cache?app_id=${encodeURIComponent(payload.app_id || "")}`);
    const cd = c && c.success ? c.data : null;
    if (cd && cd.hit && cd.data) {
      auditApplyProgress({ done: true, data: cd.data });
      return true;
    }
  } catch (e) { /* 缓存接口异常就退回正常查询 */ }
  return false;
}

async function runAuditQuery(force) {
  const payload = idPayload("audit");
  if (!payload) return;
  if (force) payload.force = true;

  const btn = document.getElementById("audit-query-btn");
  if (btn) { btn.disabled = true; btn.innerText = "查询中..."; }
  audit.error = "";
  try {
    // 命中本地缓存就毫秒级直接渲染，不碰开放平台；没有缓存才起后台任务
    if (!force && await auditTryCache(payload)) return;
    audit.progress = { running: true, done: false, count: 0, pages: 0, elapsedSec: 0, phase: "检索应用" };
    renderAuditProgress();
    // 已有任务在跑就直接接上它的进度，不重复启动
    let already = false;
    try {
      const pr = await apiGet("/api/modules/audit_app/progress");
      const pd = pr && pr.success ? pr.data : null;
      already = !!pd && pd.running && !pd.done;
    } catch (e) { already = false; }
    if (!already) {
      const r = await apiPost("/api/modules/audit_app/start", payload);
      if (!r || !r.success) {
        audit.error = (r && r.message) || "查询启动失败";
        audit.progress = null;
        renderAuditProgress();
        renderAuditTable();
        return;
      }
    }
    await auditWaitDone();
  } catch (e) {
    audit.error = "网络请求异常，请确认本地服务仍在运行";
    audit.progress = null;
    renderAuditProgress();
    renderAuditTable();
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "🔍 查询"; }
  }
}

/** 轮询进度；done 时把结果应用回页面。 */
async function auditWaitDone() {
  for (;;) {
    let p = null;
    try {
      const r = await apiGet("/api/modules/audit_app/progress");
      p = r && r.success ? r.data : null;
    } catch (e) { p = null; }
    if (p) {
      audit.progress = p;
      renderAuditProgress();
      if (p.done) { auditApplyProgress(p); return; }
    }
    await new Promise((res) => setTimeout(res, 1200));
  }
}

function auditApplyProgress(p, opts) {
  audit.progress = null;
  renderAuditProgress();
  if (p.message) {
    audit.error = p.message;
    audit.apps = [];
    audit.summary = { total: 0, enabled: 0, disabled: 0, stopped: 0, not_enabled: 0, unknown: 0 };
    audit.loaded = false;
    renderAuditTable();
    return;
  }
  const data = p.data || {};
  audit.cached = !!data.cached;
  audit.updatedAt = data.updated_at || "";
  audit.updatedBy = data.updated_by || "";
  audit.apps = data.apps || [];
  audit.summary = data.summary || { total: 0, enabled: 0, disabled: 0, stopped: 0, not_enabled: 0, unknown: 0 };
  audit.elapsed = data.elapsed_ms || 0;
  audit.queriedAt = data.queried_at || "";
  audit.pages = data.pages || 0;
  audit.loaded = true;
  audit.tab = "all";
  audit.page = 1;
  renderAuditTable();
  if (opts && opts.silent) return;
  toast(audit.cached
    ? `已读取本地缓存 ${audit.summary.total} 个应用${audit.updatedAt ? `（更新于 ${audit.updatedAt.slice(5, 16)}）` : ""}`
    : `已拉取 ${audit.summary.total} 个应用（循环 ${audit.pages} 页）`);
}

/** 查询中的进度条：阶段 + 已获取应用数 + 页数 + 秒数。 */
function renderAuditProgress() {
  const box = document.getElementById("audit-progress");
  if (!box) return;
  const p = audit.progress;
  if (!p) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.hidden = false;
  const phase = p.phase || "检索应用";
  box.innerHTML = `<div class="ap-bar"><i></i></div>
    <div class="ap-text">${escapeHtml(phase)}中 · 已获取 <b>${p.count || 0}</b> 个应用 · 第 ${p.pages || 0} 页 · 已用 ${p.elapsedSec || 0} 秒</div>`;
}


/** 手动重新同步：跳过缓存，从飞书全量重拉一次。 */
function refreshAudit() {
  runAuditQuery(true);
}

function onAuditSearch(v) {
  audit.keyword = (v || "").trim().toLowerCase();
  audit.page = 1;
  renderAuditTable();
}

function setAuditTab(tab) {
  audit.tab = tab;
  audit.page = 1;
  renderAuditTable();
}

/** 高级筛选里的「状态」下拉。 */
function onAuditStatus(v) {
  setAuditTab(v || "all");
}

/** 高级筛选里的「排序」下拉。 */
function onAuditSort(v) {
  audit.sort = v || "default";
  audit.page = 1;
  renderAuditTable();
}

function filteredAudit() {
  let list = audit.apps;
  if (audit.tab === "enabled") list = list.filter((a) => a.status_code === 1);
  if (audit.tab === "stopped") list = list.filter((a) => a.status_code === 0);
  if (audit.tab === "not_enabled") list = list.filter((a) => a.status_code === 2);
  if (audit.tab === "unknown") list = list.filter((a) => ![0, 1, 2].includes(a.status_code));
  if (audit.keyword) {
    list = list.filter((a) =>
      a.name.toLowerCase().includes(audit.keyword) ||
      a.app_id.toLowerCase().includes(audit.keyword));
  }
  if (audit.sort === "name") {
    list = [...list].sort((a, b) => nameSortKey(a.name).localeCompare(nameSortKey(b.name), "zh"));
  }
  if (audit.sort === "status") list = [...list].sort((a, b) => Number(b.status_code === 1) - Number(a.status_code === 1));
  return list;
}

function renderAuditTable() {
  const tabs = document.getElementById("audit-tabs");
  const table = document.getElementById("audit-table");
  const foot = document.getElementById("audit-foot");
  if (!tabs || !table || !foot) return;

  // 错误提示条
  const errEl = document.getElementById("audit-error");
  if (errEl) {
    errEl.innerHTML = audit.error
      ? `<div class="err-banner"><span>⚠</span><span>${escapeHtml(audit.error)}</span></div>`
      : "";
  }

  const s = audit.summary;
  const tabDefs = [
    { k: "all", label: "全部", count: s.total },
    { k: "enabled", label: "启用", count: s.enabled },
    { k: "stopped", label: "停用", count: s.stopped || 0 },
    { k: "not_enabled", label: "未启用", count: s.not_enabled || 0 },
  ];
  if (s.unknown) tabDefs.push({ k: "unknown", label: "未知", count: s.unknown });
  tabs.innerHTML = tabDefs.map((t) =>
    `<div class="tab-pill stat ${audit.tab === t.k ? "active" : ""}" data-tab="${t.k}" onclick="setAuditTab('${t.k}')">
      ${t.label} <span class="c">${t.count}</span></div>`).join("");

  const srcEl = document.getElementById("audit-source");
  if (srcEl) srcEl.innerHTML = sourceTag();

  const list = filteredAudit();
  const totalPages = Math.max(1, Math.ceil(list.length / audit.pageSize));
  if (audit.page > totalPages) audit.page = totalPages;
  const start = (audit.page - 1) * audit.pageSize;
  const rows = list.slice(start, start + audit.pageSize);

  const emptyText = audit.loaded
    ? "暂无应用数据，请调整筛选条件"
    : "在「凭证管理」里添加凭证（用户身份需先授权）后，选身份点查询即可拉取企业内全部应用";

  if (!rows.length) {
    table.innerHTML = `
      <div class="audit-empty">
        <div class="ae-icon">▤</div>
        <div class="ae-text">${emptyText}</div>
      </div>`;
  } else {
    table.innerHTML = `
      <table class="audit">
        <thead>
          <tr>
            <th style="width:16%">应用名称</th>
            <th style="width:18%">AppID</th>
            <th style="width:12%">应用类型</th>
            <th style="width:11%">所有者类型</th>
            <th style="width:21%">创建来源</th>
            <th style="width:12%">状态</th>
            <th style="width:10%;text-align:center">操作</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(auditRow).join("")}
        </tbody>
      </table>`;
  }

  foot.innerHTML = `
    <div>共 ${list.length} 条记录，当前显示 ${list.length ? start + 1 : 0}-${Math.min(start + audit.pageSize, list.length)} 条${audit.updatedAt ? ` · 数据更新于 ${escapeHtml(audit.updatedAt.slice(5, 16))}` : ""}</div>
    ${list.length ? `<div class="pager">
      <button class="pg" ${audit.page === 1 ? "disabled" : ""} onclick="gotoAuditPage(${audit.page - 1})">‹</button>
      ${pageWindow(audit.page, totalPages).map((p) =>
        p === "..."
          ? `<span class="pg-dots">…</span>`
          : `<button class="pg ${p === audit.page ? "active" : ""}" onclick="gotoAuditPage(${p})">${p}</button>`).join("")}
      <button class="pg" ${audit.page === totalPages ? "disabled" : ""} onclick="gotoAuditPage(${audit.page + 1})">›</button>
    </div>` : ""}`;

  fitAuditRows();
}

/** 按可用高度计算每页条数，使表格正好铺满卡片、不出现滚动条。 */
function fitAuditRows() {
  const body = document.getElementById("audit-table");
  if (!body) return;
  const h = body.clientHeight;
  if (!h) return;
  const thead = body.querySelector("thead");
  const theadH = thead ? thead.offsetHeight : 44;
  const cap = Math.max(2, Math.floor((h - theadH) / AUDIT_ROW_HEIGHT));
  if (cap !== audit.pageSize) {
    audit.pageSize = cap;
    renderAuditTable();
  }
}

/** 页码窗口：首尾固定 + 当前页附近，超过 7 页用省略号。 */
function pageWindow(cur, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const start = Math.max(2, cur - 2);
  const end = Math.min(total - 1, cur + 2);
  const out = [1];
  if (start > 2) out.push("...");
  for (let p = start; p <= end; p++) out.push(p);
  if (end < total - 1) out.push("...");
  out.push(total);
  return out;
}

function gotoAuditPage(p) {
  audit.page = p;
  renderAuditTable();
}

/** 数据来源标签。 */
function sourceTag() {
  if (!audit.loaded) return "";
  if (audit.updatedAt) {
    const why = audit.updatedBy === "event" ? "应用创建事件" : "页面查询";
    return `<span class="source-tag live">◉ 本地缓存 · ${escapeHtml(audit.updatedAt.slice(5, 16))} 更新（${why}）</span>`;
  }
  return `<span class="source-tag live">◉ 飞书开放平台 · 循环 ${audit.pages} 页</span>`;
}

function auditRow(a) {
  const c = ICON_BG[a.color] || ICON_BG.gray;
  const icon = APP_ICONS[a.icon] || APP_ICONS.grid;
  // 有头像时优先用图；加载失败则回退到线性图标
  const avatar = a.avatar
    ? `<img class="app-avatar" src="${escapeHtml(a.avatar)}" alt=""
         onerror="if(this.nextElementSibling)this.nextElementSibling.style.display='flex';this.remove()" />
       <span class="fallback-icon" style="display:none;color:${c.fg}">${icon}</span>`
    : `<span class="fallback-icon" style="color:${c.fg}">${icon}</span>`;
  return `<tr>
    <td>
      <div class="app-cell">
        <div class="app-icon" style="background:${c.bg}">${avatar}</div>
        <div class="app-name" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}</div>
      </div>
    </td>
    <td class="mono">${escapeHtml(a.app_id)}</td>
    <td style="color:var(--sub)">${escapeHtml(auditSceneLabel(a))}</td>
    <td style="color:var(--sub)">${escapeHtml(auditOwnerLabel(a))}</td>
    <td style="color:var(--sub)" title="${escapeHtml(auditSourceLabel(a))}">${escapeHtml(auditSourceLabel(a))}</td>
    <td style="white-space:nowrap"><span class="st ${a.status_code === 1 ? "on" : "off"}"><span class="d"></span>${escapeHtml(auditStatusLabel(a))}</span></td>
    <td>
      <div class="ops" style="justify-content:center;white-space:nowrap">
        <span class="op-link" onclick="showDetail('${a.app_id}')">详情</span>
      </div>
    </td>
  </tr>`;
}

const AUDIT_SCENE_LABEL = {
  0: "自建应用", 1: "应用商店应用", 2: "个人应用商店应用", 3: "未知应用类型",
};
const AUDIT_OWNER_LABEL = { 0: "飞书科技", 1: "飞书合作伙伴", 2: "企业内成员" };
const AUDIT_SOURCE_LABEL = {
  developer_console: "开发者后台",
  base: "多维表格自动化流程创建的应用",
  app_engine: "飞书 aPaaS",
  bot_builder: "机器人助手",
  aily: "aily(智能伙伴搭建平台)",
  unknown: "未知来源",
};
const AUDIT_STATUS_LABEL = { 0: "停用状态", 1: "启用状态", 2: "未启用状态" };
const AUDIT_ABILITY_LABEL = { gadget: "小程序", web_app: "网页应用" };

function auditSceneLabel(a) {
  return AUDIT_SCENE_LABEL[a.scene_type] || "未知应用类型";
}

function auditOwnerLabel(a) {
  if (a.owner_type === undefined || a.owner_type === null || a.owner_type < 0) return "—";
  return AUDIT_OWNER_LABEL[a.owner_type] || `未知（${a.owner_type}）`;
}

function auditSourceLabel(a) {
  const v = (a.create_source || "").trim();
  if (!v) return "—";
  return AUDIT_SOURCE_LABEL[v] || v;
}

function auditStatusLabel(a) {
  return AUDIT_STATUS_LABEL[a.status_code] || "未知状态";
}

/** 默认端能力：gadget=小程序、web_app=网页应用，其余一律机器人。 */
function auditAbilityLabel(v) {
  return AUDIT_ABILITY_LABEL[(v || "").trim()] || "机器人";
}

function showDetail(appId) {
  const a = audit.apps.find((x) => x.app_id === appId);
  if (!a) return;
  openModal("应用详情", `
    <div class="kv"><span class="k">应用名称</span><span class="v">${escapeHtml(a.name)}</span></div>
    <div class="kv"><span class="k">AppID</span><span class="v mono">${escapeHtml(a.app_id)}</span></div>
    <div class="kv"><span class="k">状态</span><span class="v"><span class="st ${a.status_code === 1 ? "on" : "off"}"><span class="d"></span>${escapeHtml(auditStatusLabel(a))}</span></span></div>
    <div class="kv"><span class="k">应用类型</span><span class="v">${escapeHtml(auditSceneLabel(a))}</span></div>
    <div class="kv"><span class="k">所有者类型</span><span class="v">${escapeHtml(auditOwnerLabel(a))}</span></div>
    <div class="kv"><span class="k">创建来源</span><span class="v">${escapeHtml(auditSourceLabel(a))}</span></div>
    <div class="kv"><span class="k">移动端</span><span class="v">${escapeHtml(auditAbilityLabel(a.mobile_ability))}</span></div>
    <div class="kv"><span class="k">PC 端</span><span class="v">${escapeHtml(auditAbilityLabel(a.pc_ability))}</span></div>
    <div class="kv"><span class="k">数据更新</span><span class="v">${audit.updatedAt
      ? `${escapeHtml(audit.updatedAt)}（${audit.updatedBy === "event" ? "应用创建事件触发" : "页面查询"}）`
      : "-"}</span></div>`);
}

/** 导出当前筛选结果为 CSV。 */
function exportAudit() {
  const list = filteredAudit();
  if (!list.length) { toast("暂无可导出的数据"); return; }
  const header = "应用名称,AppID,应用类型,所有者类型,创建来源,移动端,PC端,状态";
  const lines = list.map((a) =>
    [a.name, a.app_id, auditSceneLabel(a), auditOwnerLabel(a), auditSourceLabel(a),
      auditAbilityLabel(a.mobile_ability), auditAbilityLabel(a.pc_ability), auditStatusLabel(a)]
      .map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));
  const csv = "\uFEFF" + header + "\n" + lines.join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `应用审计_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  toast(`已导出 ${list.length} 条记录`);
}
