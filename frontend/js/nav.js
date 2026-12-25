/* =========================================================
   导航层：侧边栏、顶栏、视图切换、进入模块
   ========================================================= */

/** 侧栏线性图标（stroke 走 currentColor，选中态由 CSS 提亮/填充）。 */
const SI_PATHS = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/>',
  doc: '<path d="M13.5 3H7a1.6 1.6 0 0 0-1.6 1.6v14.8A1.6 1.6 0 0 0 7 21h10a1.6 1.6 0 0 0 1.6-1.6V8L13.5 3z"/><path d="M13.5 3v5h5"/><path d="M8.8 12.5h6.4"/><path d="M8.8 16.5h6.4"/>',
  key: '<circle cx="7.8" cy="7.8" r="4.2"/><path d="M10.9 10.9l8.6 8.6"/><path d="M16.6 16.6l1.9-1.9"/><path d="M19.1 19.1l1.9-1.9"/>',
  shield: '<path d="M12 3l7 3v5.8c0 4.6-3 7.7-7 9.2-4-1.5-7-4.6-7-9.2V6l7-3z"/><path d="M9 12l2.1 2.1 4-4"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3.2v2.6M12 18.2v2.6M3.2 12h2.6M18.2 12h2.6M5.8 5.8l1.8 1.8M16.4 16.4l1.8 1.8M18.2 5.8l-1.8 1.8M7.6 16.4l-1.8 1.8"/>',
  book: '<path d="M4 5.6A2.6 2.6 0 0 1 6.6 3H20v14.8H6.6A2.6 2.6 0 0 0 4 20.4V5.6z"/><path d="M4 18.4A2.6 2.6 0 0 1 6.6 15.8H20"/>',
  sparkle: '<path d="M11 3.4l1.7 4.4 4.4 1.7-4.4 1.7L11 15.6l-1.7-4.4L4.9 9.5l4.4-1.7L11 3.4z"/><path d="M18.4 14.6l.9 2.2 2.2.9-2.2.9-.9 2.2-.9-2.2-2.2-.9 2.2-.9z"/>',
  power: '<path d="M12 3.5v8.5"/><path d="M6.6 6.9a7.4 7.4 0 1 0 10.8 0"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2.4"/><path d="M7.4 9.6l2.8 2.4-2.8 2.4"/><path d="M12.4 14.6h4.2"/>',
  folder: '<path d="M3.5 7.2A1.7 1.7 0 0 1 5.2 5.5h3.9l1.9 2.1h7.8a1.7 1.7 0 0 1 1.7 1.7v7.5a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7V7.2z"/>',
  database: '<ellipse cx="12" cy="5.5" rx="7" ry="2.8"/><path d="M5 5.5v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-6"/><path d="M5 11.5v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-6"/>',
};

function siSvg(name) {
  const path = SI_PATHS[name] || SI_PATHS.grid;
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
}

function siIcon(name) {
  return `<span class="si-icon">${siSvg(name)}</span>`;
}

/** 侧栏里写死在 index.html 的那几个图标（AI 助手 / 工作台 / 账户 / 文档 / 设置 / 退出）。 */
function siFillStatic() {
  const put = (id, name) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = `<span class="si-icon">${siSvg(name)}</span>`;
  };
  put("mt-ai", "sparkle");
  put("mt-work", "grid");
  put("si-gear", "gear");
  put("si-gear2", "gear");
  put("si-book", "book");
  put("si-power", "power");
  put("si-folder", "folder");
}
siFillStatic();

/** 侧栏里保留的「内置页面」：其余模块一律从模块广场进入，不再单独列入口。 */
const SIDE_BUILTIN = ["log"];

function renderSideNav() {
  const nav = document.getElementById("side-nav-work");
  let html = `<div class="side-item ${view === "square" ? "active" : ""}" onclick="switchSquare()">
    ${siIcon("grid")} 模块广场</div>`;
  for (const m of modules.filter((x) => SIDE_BUILTIN.includes(x.meta.key))) {
    const active = view === "module" && currentModule === m.meta.key;
    const cls = active ? "active" : m.enabled ? "" : "disabled-item";
    html += `<div class="side-item ${cls}" onclick="navSide('${m.meta.key}')">
      ${siIcon(m.meta.key === "log" ? "doc" : "grid")} ${escapeHtml(m.meta.title)}</div>`;
  }
  html += `<div class="side-item ${view === "tools" ? "active" : ""}" onclick="openTools()">
      ${siIcon("terminal")} 工具</div>`;
  nav.innerHTML = html;

  // 系统配置分组（本地页面，不走模块广场）
  const sys = document.getElementById("side-nav-sys");
  if (sys) {
    sys.innerHTML = `
      <div class="side-item ${view === "credentials" ? "active" : ""}" onclick="openCredentials()">
        ${siIcon("key")} 凭证管理</div>
      <div class="side-item ${view === "connections" ? "active" : ""}" onclick="openConnections()">
        ${siIcon("database")} 连接管理</div>
      <div class="side-item ${view === "authz" ? "active" : ""}" onclick="openAuthz()">
        ${siIcon("shield")} 授权管理</div>`;
  }
}

function navSide(key) {
  const m = modules.find((x) => x.meta.key === key);
  if (!m) return;
  if (!m.enabled) { toast("请先在模块广场开通该模块"); return; }
  openModule(key);
}

function tryOpenAi() { toast("AI 助手暂未开放，敬请期待"); }

// ----- 顶栏：模块广场 -----
function renderTopSquare() {
  document.getElementById("main-top").innerHTML = `
    <div class="page-title">⊞ 模块广场</div>
    <div class="top-actions"></div>`;
  document.getElementById("title-page").innerText = "工作台";
}

// ----- 顶栏：模块工作台 -----
function renderTopModule(m) {
  document.getElementById("main-top").innerHTML = `
    <div class="crumb">
      <span class="link" onclick="switchSquare()">工作台</span>
      <span class="sep">›</span>
      <span class="current">${escapeHtml(m.meta.title)}</span>
    </div>
    <div class="top-actions">${m.meta.key==='mail'?'<label class="ml-cache-option" title="触发场景：①从关闭切换为开启时，执行一次发货&amp;SN表汇总，再按已保存的多维表格配置同步发货清单总表；②开启期间，仅A-A项目发货文件夹本身收到新邮件时再次执行，子文件夹及其他目录不触发。需已开启缓存、保存归集文件夹与同步配置，并保持邮箱页面连接。"><input type="checkbox" id="ml-auto-sync-toggle" aria-label="自动同步：开启时执行一次，之后仅A-A项目发货文件夹的新邮件触发" onchange="mlAutoToggle(this.checked).catch(e=>toast(e.message))">自动同步</label><label class="ml-cache-option" title="开启后，A-A项目发货目录及其子文件夹收到新邮件时，先登记待生成任务，再读取发货&amp;SN汇总缓存，按来源日期匹配并按送货机房生成本地草稿；不会自动发送。送货日期、交货日期在点击发送时按当天加一天填入。"><input type="checkbox" id="ml-auto-draft-toggle" onchange="mlDraftToggle(this.checked).catch(e=>toast(e.message))">自动草稿</label>':''}${m.meta.key === 'audit_app' ? '' : `
      <button class="btn-plain" onclick="${m.meta.key === 'file_view' ? 'showFilesUsage()' : m.meta.key === 'blessing' ? 'showBlessingUsage()' : m.meta.key === 'ai_usage' ? 'showAiUsageHelp()' : 'showUsage()'}">📄 使用说明</button>
      <button class="icon-btn" title="通知" onclick="toast('暂无新通知')">🔔</button>`}
    </div>`;
  document.getElementById("title-page").innerText = m.meta.title;
}

/** 各模块对应的地址栏路径参数（浏览器窗口里能直接看到当前在哪一页）。 */
const NAV_PAGE_ALIAS = {
  audit_app: "audit",
  file_view: "files",
  ai_usage: "usage",
  blessing: "blessing",
  log: "logs",
  light: "light",
  liman: "liman",
  lmbus: "lmbus",
  pdf: "pdf",
  tools: "tools",
  credentials: "credentials",
  connections: "connections",
};

/** 只改地址栏，不新增浏览历史；内嵌窗口不允许改地址时静默跳过。 */
function navSetPath(key, extra) {
  // Direct PDF entry is an integration URL: preserve its exact path, encoded
  // parameters, ordering and fragment instead of reconstructing the address.
  const currentParams = new URLSearchParams(location.search);
  if(key==='pdf' && (currentParams.get('page')==='pdf'||currentParams.get('module')==='pdf'))return;
  try {
    if (!key) {
      history.replaceState(null, "", location.pathname);
      return;
    }
    const alias = NAV_PAGE_ALIAS[key];
    let url = alias ? `?page=${alias}` : `?module=${encodeURIComponent(key)}`;
    if (extra && typeof extra === "object") {
      for (const k of Object.keys(extra)) {
        const v = extra[k];
        if (v === undefined || v === null || v === "") continue;
        url += `&${k}=${encodeURIComponent(v)}`;
      }
    }
    // 嵌入内容模式：导航后仍保留 mode=content，避免外壳重新露出
    if (document.documentElement.getAttribute("data-embed") === "content") url += "&mode=content";
    history.replaceState(null, "", url);
  } catch (e) { /* 忽略 */ }
}

function switchSquare() {
  if (typeof mlStopAutoRefresh === 'function') mlStopAutoRefresh();
  document.getElementById("content").classList.remove("audit-mode");
  document.getElementById("content").classList.remove("log-mode");
  document.getElementById("content").classList.remove("authz-mode");
  document.getElementById("content").classList.remove("pdf-mode");
  document.getElementById("content").classList.remove("ml-mode");
  navSetPath(null);
  view = "square";
  currentModule = null;
  renderSideNav();
  renderTopSquare();
  renderSquare();
}

/** 进入模块：按 key 分派到专属视图，其余走通用工作台。 */
function openModule(key) {
  const m = modules.find((x) => x.meta.key === key);
  if (!m) return;
  if (!m.enabled) { toast("请先开通该模块"); return; }
  if (key !== 'mail' && typeof mlStopAutoRefresh === 'function') mlStopAutoRefresh();
  view = "module";
  currentModule = key;
  document.getElementById("content").classList.remove("log-mode");
  document.getElementById("content").classList.remove("authz-mode");
  document.getElementById("content").classList.remove("pdf-mode");
  renderSideNav();
  renderTopModule(m);
  if (key === "audit_app") renderAudit(m);
  else if (key === "file_view") renderFiles(m);
  else if (key === "ai_usage") renderAiUsage(m);
  else if (key === "blessing") {
    renderBlessing(m);
    // 地址栏带上场景标识（?page=blessing&scene=festival 之类），刷新/直达都能回到同一场景
    const scene = (typeof BL !== "undefined" && BL && BL.scene) || "";
    navSetPath(key, scene ? { scene } : null);
    return;
  }
  else if (key === "log") renderLogs(m);
  else if (key === "light") renderLight(m);
  else if (key === "liman_alarm") renderLimanAlarm(m);
  else if (key === "liman") renderLiman(m);
  else if (key === "lmbus") renderLmbus(m);
  else if (key === "pdf") renderPdf(m);
  else if (key === "mail") renderMail(m);
  else if (key === "qcc") renderQcc();
  else renderWork(m);
  navSetPath(key, null);
}
