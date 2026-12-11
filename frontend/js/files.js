/* =========================================================
   文件查看视图：user_access_token 查询云盘 / 知识库 / 我的文档库
   ========================================================= */

/** 行高（与 css/audit.css 中 tbody tr 高度一致）。 */
const FILE_ROW_HEIGHT = 57;

function renderFiles(m) {
  const area = document.getElementById("content");
  area.classList.add("audit-mode");
  area.innerHTML = `
    <div class="audit-page file-page">
      <div class="audit-card">
        <div id="files-id-bar"></div>
        <div id="file-error"></div>
      </div>

        <div class="filter-card">
          <div class="filter-left">
            <span class="filter-tag">高级筛选</span>
            <div class="filter-item">
              <span class="filter-label">来源</span>
              <select class="filter-select" id="file-filter-type" onchange="setFileTab(this.value)">
                <option value="all">全部来源</option>
                <option value="drive">云盘</option>
                <option value="wiki">知识库</option>
                <option value="personal">我的文档库</option>
              </select>
            </div>
            <div class="filter-item">
              <span class="filter-label">关键词</span>
              <input class="filter-input" id="file-filter-kw" placeholder="名称、路径或知识库名" oninput="onFileSearch(this.value)" />
            </div>
            <div class="filter-item">
              <span class="filter-label">排序</span>
              <select class="filter-select" id="file-filter-sort" onchange="onFileSort(this.value)">
                <option value="default">默认</option>
                <option value="name">名称 A→Z</option>
                <option value="source">按来源</option>
              </select>
            </div>
          </div>
          <div class="filter-right">
            <button class="btn btn-primary" id="file-query-btn" style="width:132px;height:38px;white-space:nowrap" onclick="onFileQueryBtn()">🔍 查询</button>
            <button class="btn btn-light" style="height:38px;background:#f1f3f5;color:var(--sub)" onclick="resetFiles()">重置</button>
          </div>
        </div>
      <div id="file-warnings"></div>

      <div class="table-card">
        <div class="table-top">
          <div class="tab-group" id="file-tabs"></div>
          <div class="audit-source" id="file-source"></div>
          <div class="table-tools">
            <button class="tool-btn" onclick="exportFiles()">⬇ 导出</button>
            <button class="icon-btn sm" title="刷新" onclick="refreshFiles()">⟳</button>
          </div>
        </div>
        <div id="file-table" class="audit-table-body"></div>
        <div class="table-foot" id="file-foot"></div>
      </div>
    </div>`;

  idRenderBar("files");
  renderFileTable();
}

function showFilesUsage() {
  openModal("使用说明", `
    <div class="kv"><span class="k">1</span><span class="v" style="text-align:left">通过飞书登录授权拿到 user_access_token（u- 开头），代表某个具体用户</span></div>
    <div class="kv"><span class="k">2</span><span class="v" style="text-align:left">应用需开通云盘与知识库读取权限：打开「开发者后台 → 权限管理 → 批量导入/导出权限」，粘贴页面「复制权限清单」得到的内容并提交版本</span></div>
    <div class="kv"><span class="k">3</span><span class="v" style="text-align:left">查询会遍历：我的云空间（含子文件夹）、可见的知识空间、我的文档库</span></div>
    <div class="kv"><span class="k">4</span><span class="v" style="text-align:left">请求按飞书频控限速：云盘 10 次/秒、知识库 100 次/分钟，触发限流会自动退避重试</span></div>
    <div class="kv"><span class="k">4</span><span class="v" style="text-align:left">无权限的目录/节点会跳过，失败原因汇总展示在列表上方，其余结果照常返回</span></div>
    <div class="kv"><span class="k">说明</span><span class="v" style="text-align:left">单次最多返回 3000 条，超出会提示截断</span></div>
    <div class="kv"><span class="k">断点</span><span class="v" style="text-align:left">每次查询会保存查询 ID 与断点，缓存期 2 小时；中途关机、关闭页面或服务重启后再次查询，会从剩余部分继续</span></div>`);
}

function resetFiles() {
  files.gen += 1; // 作废进行中的查询
  files.aborting = false;
  try { apiPost("/api/modules/file_view/abort", {}); } catch (e) { /* 清断点失败不阻塞页面重置 */ }
  if (typeof idState === "function") { const st = idState("files"); st.uat = ""; st.uatName = ""; st.status = ""; st.expires = 0; idRenderBar("files"); }
  files.items = [];
  files.summary = { total: 0, drive: 0, wiki: 0, personal: 0 };
  files.warnings = [];
  files.scopes = [];
  files.identity = "";
  files.filtered = 0;
  files.elapsed = 0;
  files.queriedAt = "";
  files.loaded = false;
  files.tab = "all";
  files.keyword = "";
  files.sort = "default";
  files.page = 1;
  files.error = "";
  files.querying = false;
  files.checkpoint = "";
  files.queryId = "";
  files.cacheExpires = "";
  files.resumed = 0;
  files.cached = false;
  files.progressFiles = 0;
  files.progressReqs = 0;
  const btn = document.getElementById("file-query-btn");
  if (btn) { btn.disabled = false; btn.innerText = "🔍 查询"; btn.classList.remove("btn-danger"); }
  const ftSel = document.getElementById("file-filter-type");
  if (ftSel) ftSel.value = "all";
  const fkwEl = document.getElementById("file-filter-kw");
  if (fkwEl) fkwEl.value = "";
  const fsortSel = document.getElementById("file-filter-sort");
  if (fsortSel) fsortSel.value = "default";
  renderFileTable();
}

/** 身份 token 变了：后端断点已清，前端也把上次结果丢掉，避免拿旧数据当新结果。 */
function filesDropCache() {
  files.gen += 1;
  files.aborting = false;
  files.items = [];
  files.summary = { total: 0, drive: 0, wiki: 0, personal: 0 };
  files.warnings = [];
  files.scopes = [];
  files.filtered = 0;
  files.elapsed = 0;
  files.queriedAt = "";
  files.loaded = false;
  files.querying = false;
  files.checkpoint = "";
  files.queryId = "";
  files.cacheExpires = "";
  files.resumed = 0;
  files.cached = false;
  files.progressFiles = 0;
  files.progressReqs = 0;
  files.page = 1;
  const btn = document.getElementById("file-query-btn");
  if (btn) { btn.disabled = false; btn.innerText = "🔍 查询"; btn.classList.remove("btn-danger"); }
  renderFileTable();
  toast("查询身份已更新，已清空上次的缓存结果，请重新查询");
}

/** 查询按钮统一入口：未查询时开始查询，查询中则中止并清空断点。 */
function onFileQueryBtn() {
  if (files.querying) { abortFileQuery(); return; }
  runFileQuery();
}

/** 中止查询：清空后端断点与页面数据。 */
async function abortFileQuery() {
  if (files.aborting) return;
  files.aborting = true;
  files.gen += 1; // 让挂起的 runFileQuery 结果作废
  try { await apiPost("/api/modules/file_view/abort", {}); } catch (e) { /* 网络失败也按已中止处理 */ }
  files.items = [];
  files.summary = { total: 0, drive: 0, wiki: 0, personal: 0 };
  files.warnings = [];
  files.scopes = [];
  files.filtered = 0;
  files.elapsed = 0;
  files.queriedAt = "";
  files.checkpoint = "";
  files.queryId = "";
  files.cacheExpires = "";
  files.resumed = 0;
  files.cached = false;
  files.progressFiles = 0;
  files.progressReqs = 0;
  files.querying = false;
  files.loaded = false;
  files.aborting = false;
  const btn = document.getElementById("file-query-btn");
  if (btn) { btn.disabled = false; btn.innerText = "🔍 查询"; btn.classList.remove("btn-danger"); }
  renderFileTable();
  toast("已中止查询，断点记录已清空");
}

async function runFileQuery(rescan) {
  const payload = idPayload("files");
  if (!payload) return;

  const gen = ++files.gen;
  const btn = document.getElementById("file-query-btn");
  // 查询中按钮变为「中止查询」，可点击中止并清空断点
  if (btn) {
    btn.disabled = false;
    btn.innerText = "⏹ 中止查询";
    btn.classList.add("btn-danger");
  }
  files.error = "";
  files.warnings = [];
  files.warnHidden = false;
  files.querying = true;
  files.progressFiles = 0;
  files.progressReqs = 0;
  // 递归 + 分页遍历耗时较长：按钮上显示已耗时与已检索条数
  const tick = setInterval(() => {
    updateFileProgressText();
  }, 500);
  // 后端每抓到一批就累加计数，这里做轻量轮询，实时显示进度
  const poll = setInterval(async () => {
    try {
      const r = await apiGet("/api/modules/file_view/progress");
      const p = (r && r.data) || {};
      if (typeof p.files === "number" && p.files >= files.progressFiles) files.progressFiles = p.files;
      if (typeof p.requests === "number") files.progressReqs = p.requests;
      if (p.query_id) files.queryId = p.query_id;
      if (p.cache_expires_at) files.cacheExpires = p.cache_expires_at;
      updateFileProgressText();
    } catch (e) { /* 进度接口失败不影响主查询 */ }
  }, 800);
  renderFileTable();
  try {
    const data = await runModuleApi(
      "file_view",
      { ...payload, rescan: !!rescan },
      { timeout: 0 }
    );
    if (gen !== files.gen) return; // 已被「中止查询」作废
    if (!data.success) {
      files.error = data.message || "查询失败";
      files.items = [];
      files.summary = { total: 0, drive: 0, wiki: 0, personal: 0 };
      files.warnings = [];
      files.loaded = false;
      renderFileTable();
      return;
    }
    const d = data.data || {};
    files.items = d.files || [];
    files.summary = d.summary || { total: 0, drive: 0, wiki: 0, personal: 0 };
    files.warnings = d.warnings || [];
    files.scopes = d.required_scopes || [];
    files.identity = d.identity || "";
    files.filtered = (d.summary && d.summary.filtered) || 0;
    files.elapsed = d.elapsed_ms || 0;
    files.queriedAt = d.queried_at || "";
    files.checkpoint = d.checkpoint || "";
    files.queryId = d.query_id || "";
    files.cacheExpires = d.cache_expires_at || "";
    files.resumed = d.resumed_files || 0;
    files.cached = !!d.cached;
    files.loaded = true;
    files.tab = "all";
    files.page = 1;
    renderFileTable();
    const counts = `云盘 ${files.summary.drive} · 知识库 ${files.summary.wiki} · 我的文档库 ${files.summary.personal}`;
    if (files.cached) {
      toast(`直接展示上次完整结果（${files.summary.total} 条），点「重置」可重新扫描`);
    } else if (files.resumed > 0) {
      toast(`已从断点继续（此前已检索 ${files.resumed} 条）：共 ${files.summary.total} 条，${counts}`);
    } else {
      toast(`已拉取 ${files.summary.total} 个文件（${counts}）`);
    }
  } catch (e) {
    if (gen !== files.gen) return;
    files.error =
      e && e.name === "AbortError"
        ? "请求被中断，请稍后重试"
        : "网络请求异常，请确认本地服务仍在运行";
    renderFileTable();
  } finally {
    clearInterval(tick);
    clearInterval(poll);
    if (gen === files.gen) {
      files.querying = false;
      if (btn) { btn.disabled = false; btn.innerText = "🔍 查询"; btn.classList.remove("btn-danger"); }
      // 查询结束后重渲染一次：把“正在遍历…”进度标签换回耗时/所有者标签
      renderFileTable();
    }
  }
}

/** 就地刷新“已检索到 N 个文件”的进度文案，避免整表重渲染。 */
function updateFileProgressText() {
  const text = files.progressFiles
    ? `已检索到 ${files.progressFiles} 个文件（已请求 ${files.progressReqs} 次）`
    : `正在遍历… 已请求 ${files.progressReqs} 次`;
  const emptyEl = document.getElementById("file-progress-text");
  if (emptyEl) emptyEl.innerText = text;
  const tagEl = document.getElementById("file-live-progress");
  if (tagEl) tagEl.innerText = `⏳ ${text}`;
}

function refreshFiles() {
  // 刷新 = 忽略已有断点重新扫描一遍
  runFileQuery(true);
}

function onFileSearch(v) {
  files.keyword = (v || "").trim().toLowerCase();
  files.page = 1;
  renderFileTable();
}

function setFileTab(tab) {
  files.tab = tab || "all";
  files.page = 1;
  renderFileTable();
}

/** 高级筛选里的「排序」下拉。 */
function onFileSort(v) {
  files.sort = v || "default";
  files.page = 1;
  renderFileTable();
}

function filteredFiles() {
  let list = files.items;
  if (files.tab !== "all") list = list.filter((f) => f.source === files.tab);
  if (files.keyword) {
    list = list.filter((f) =>
      f.name.toLowerCase().includes(files.keyword) ||
      (f.path || "").toLowerCase().includes(files.keyword) ||
      (f.source_name || "").toLowerCase().includes(files.keyword));
  }
  if (files.sort === "name") {
    list = [...list].sort((a, b) => nameSortKey(a.name).localeCompare(nameSortKey(b.name), "zh"));
  }
  if (files.sort === "source") list = [...list].sort((a, b) => String(a.source || "").localeCompare(String(b.source || "")));
  return list;
}

function renderFileTable() {
  const tabs = document.getElementById("file-tabs");
  const table = document.getElementById("file-table");
  const foot = document.getElementById("file-foot");
  if (!tabs || !table || !foot) return;

  // 凭证卡下方的主错误条
  const errEl = document.getElementById("file-error");
  if (errEl) {
    errEl.innerHTML = files.error
      ? `<div class="err-banner"><span>⚠</span><span>${escapeHtml(files.error)}</span></div>`
      : "";
  }

  // 列表上方的权限 / 接口提示
  const warnEl = document.getElementById("file-warnings");
  if (warnEl) {
    warnEl.style.display = files.warnings.length ? "" : "none";
    const scopes = files.scopes || [];
    warnEl.innerHTML = files.warnings.length
      ? (files.warnHidden
        ? `<div class="warn-mini">
            <span>⚠</span>
            <span>已隐藏 ${files.warnings.length} 条本页提示</span>
            <span class="warn-mini-link" onclick="toggleFileWarnings()">显示</span>
          </div>`
        : `<div class="warn-card">
          <div class="warn-head">
            <span>⚠</span>
            <span>${files.warnings.length} 条本页提示</span>
            <span class="warn-sub">对应目录/节点已跳过，其余结果照常展示</span>
            ${scopes.length ? `<button class="scope-btn dark" onclick="copyMissingScopes()">⧉ 复制权限 JSON</button>` : ""}
            <button class="warn-close" title="关闭提示" aria-label="关闭提示" onclick="toggleFileWarnings()">×</button>
          </div>
          ${files.warnings.map((w) =>
            `<div class="warn-line"><span class="warn-dot"></span><span>${escapeHtml(w)}</span></div>`).join("")}
          ${scopes.length ? `<div class="scope-row">
            <span class="scope-label">本次缺失权限</span>
            ${scopes.map((sc) => `<span class="scope-chip">${escapeHtml(sc)}</span>`).join("")}
            <span class="scope-tip">粘到「权限管理 → 批量导入/导出权限」导入</span>
          </div>` : ""}
        </div>`)
      : "";
  }

  const s = files.summary;
  const tabDefs = [
    { k: "all", label: "全部", count: s.total },
    { k: "drive", label: "云盘", count: s.drive },
    { k: "wiki", label: "知识库", count: s.wiki },
    { k: "personal", label: "我的文档库", count: s.personal },
  ];
  tabs.innerHTML = tabDefs.map((t) =>
    `<div class="tab-pill stat ${files.tab === t.k ? "active" : ""}" data-tab="${t.k}" onclick="setFileTab('${t.k}')">
      ${t.label} <span class="c">${t.count}</span></div>`).join("");

  const srcEl = document.getElementById("file-source");
  if (srcEl) {
    // 断点缓存提示：查询 ID + 2 小时缓存到期时刻，页面常驻一行
    const cacheTag = files.loaded && files.queryId
      ? `<span class="source-tag owner">查询 ${escapeHtml(files.queryId)} · 缓存至 ${escapeHtml(files.cacheExpires || "2 小时")}</span>`
      : `<span class="source-tag owner">断点缓存 2 小时</span>`;
    if (files.querying) {
      srcEl.innerHTML = `<span class="source-tag live" id="file-live-progress">⏳ 正在检索…</span>${cacheTag}`;
    } else {
      srcEl.innerHTML = files.loaded
        ? `<span class="source-tag live">◉ ${files.identity ? escapeHtml(files.identity) : "user_access_token"} · ${files.elapsed} ms</span>
           <span class="source-tag owner">仅本人所有${files.filtered ? ` · 已过滤 ${files.filtered} 条他人文件` : ""}</span>${cacheTag}`
        : cacheTag;
    }
  }

  const list = filteredFiles();
  const totalPages = Math.max(1, Math.ceil(list.length / files.pageSize));
  if (files.page > totalPages) files.page = totalPages;
  const start = (files.page - 1) * files.pageSize;
  const rows = list.slice(start, start + files.pageSize);
  const emptyText = files.querying
    ? "正在遍历云盘与知识库…"
    : files.loaded
      ? "没有匹配的文件，换个筛选条件试试"
      : "在「凭证管理」里添加凭证并完成用户授权后，选身份点查询即可查看云盘、知识库与我的文档库文件。断点缓存 2 小时，期间关机或关闭页面，再次查询会接着剩余部分继续";
  const emptyIcon = files.querying ? "⏳" : "📁";

  if (!rows.length) {
    table.innerHTML = `
      <div class="audit-empty">
        <div class="ae-icon">${emptyIcon}</div>
        <div class="ae-text"${files.querying ? ' id="file-progress-text"' : ""}>${emptyText}</div>
      </div>`;
  } else {
    table.innerHTML = `
      <table class="audit">
        <thead>
          <tr>
            <th style="width:30%">名称</th>
            <th style="width:10%">类型</th>
            <th style="width:20%">来源</th>
            <th style="width:24%">所在位置</th>
            <th style="width:16%">更新时间</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(fileRow).join("")}
        </tbody>
      </table>`;
  }

  foot.innerHTML = `
    <div>共 ${list.length} 条记录，当前显示 ${list.length ? start + 1 : 0}-${Math.min(start + files.pageSize, list.length)} 条</div>
    ${list.length ? `<div class="pager">
      <button class="pg" ${files.page === 1 ? "disabled" : ""} onclick="gotoFilePage(${files.page - 1})">‹</button>
      ${pageWindow(files.page, totalPages).map((p) =>
        p === "..."
          ? `<span class="pg-dots">…</span>`
          : `<button class="pg ${p === files.page ? "active" : ""}" onclick="gotoFilePage(${p})">${p}</button>`).join("")}
      <button class="pg" ${files.page === totalPages ? "disabled" : ""} onclick="gotoFilePage(${files.page + 1})">›</button>
    </div>` : ""}`;

  fitFileRows();
  if (files.querying) updateFileProgressText();
}

/** 按可用高度计算每页条数，让表格铺满卡片且不出现滚动条。 */
function fitFileRows() {
  const body = document.getElementById("file-table");
  if (!body) return;
  const h = body.clientHeight;
  if (!h) return;
  const thead = body.querySelector("thead");
  const theadH = thead ? thead.offsetHeight : 44;
  const cap = Math.max(2, Math.floor((h - theadH) / FILE_ROW_HEIGHT));
  if (cap !== files.pageSize) {
    files.pageSize = cap;
    renderFileTable();
  }
}

function gotoFilePage(p) {
  files.page = p;
  renderFileTable();
}

function sourceMeta(f) {
  if (f.source === "drive") {
    return { label: "云盘", cls: "src-drive", icon: "☁", bg: "#e8f0fe", fg: "#2f6bff" };
  }
  if (f.source === "personal") {
    return { label: "我的文档库", cls: "src-personal", icon: "★", bg: "#fff3e0", fg: "#f59e0b" };
  }
  return { label: f.source_name || "知识库", cls: "src-wiki", icon: "📚", bg: "#e0f7f4", fg: "#14b8a6" };
}

/** 文件类型图标：与飞书云文档一致的彩色图标。 */
function fileKindIcon(kind, name) {
  const ext = name && name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  let icon;
  let label = kind || "文件";
  // 云盘“文件”类按扩展名取格式图标（PDF/DOC/XLS/PPT/ZIP/图片…），其余按文档类型取图标
  if ((!kind || kind === "文件") && ext && FILE_EXT_ICONS[ext]) {
    icon = FILE_EXT_ICONS[ext];
    label = ext.toUpperCase();
  } else {
    icon = (kind && FILE_KIND_ICONS[kind]) || FILE_EXT_ICONS[ext] || FILE_KIND_ICONS["文件"];
    if (!kind && ext) label = ext.toUpperCase();
  }
  return `<div class="app-icon file-kind-icon" title="${escapeHtml(label)}">${icon}</div>`;
}

function fileRow(f) {
  const s = sourceMeta(f);
  return `<tr>
    <td>
      <div class="app-cell">
        ${fileKindIcon(f.kind, f.name)}
        <div class="app-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
      </div>
    </td>
    <td><span class="kind-chip">${escapeHtml(f.kind || "文件")}</span></td>
    <td><span class="src-tag ${s.cls}">${escapeHtml(s.label)}</span></td>
    <td class="path-cell" title="${escapeHtml(f.path || "")}">${escapeHtml(f.path || "—")}</td>
    <td style="color:var(--sub)">${escapeHtml(f.modified_at || "—")}</td>
  </tr>`;
}

/** 导出当前筛选结果为 CSV。 */
function exportFiles() {
  const list = filteredFiles();
  if (!list.length) { toast("暂无可导出的数据"); return; }
  const header = "名称,类型,来源,所在位置,更新时间";
  const lines = list.map((f) =>
    [f.name, f.kind || "文件", sourceMeta(f).label, f.path || "", f.modified_at || ""]
      .map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));
  const csv = "\uFEFF" + header + "\n" + lines.join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `文件查看_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  toast(`已导出 ${list.length} 条记录`);
}

/** 生成开发者后台「批量导入权限」可用的 JSON。 */
function scopesJson(list, tenant) {
  const scopes = {};
  if (tenant && tenant.length) scopes.tenant = tenant;
  if (list && list.length) scopes.user = list;
  return JSON.stringify({ scopes }, null, 2);
}

async function copyText(text, tip) {
  try {
    await navigator.clipboard.writeText(text);
    toast(tip);
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-1000px;top:0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast(tip); }
    catch (err) { toast("复制失败，请手动选择文本"); }
    ta.remove();
  }
}

/** 本次查询报错里缺失的 scope（来自上游 error msg）。 */
function toggleFileWarnings() {
  files.warnHidden = !files.warnHidden;
  renderFileTable();
  if (!files.warnHidden) toast("已展开来源提示");
}

function copyMissingScopes() {
  const list = files.scopes || [];
  if (!list.length) { toast("本次没有缺失权限信息"); return; }
  copyText(scopesJson(list),
    `已复制 ${list.length} 个权限，粘到「开发者后台 → 权限管理 → 批量导入/导出权限」导入`);
}

/** 文件查看模块的完整权限清单（用户身份）。 */
function copyFullScopes() {
  copyText(scopesJson(["drive:drive", "wiki:wiki", "authen:user_info"]),
    "已复制完整权限清单，粘到「开发者后台 → 权限管理 → 批量导入/导出权限」导入");
}
