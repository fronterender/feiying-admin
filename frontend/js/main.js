/* =========================================================
   启动入口：心跳保活 + 首次渲染（支持 ?module=key 直达）
   ========================================================= */

// 心跳保活：页面关闭后后端超时自动退出进程
setInterval(() => { fetch(API_BASE + "/api/ping").catch(() => {}); }, 2000);

// 顶部版本徽章：读取后端（Cargo.toml）版本，版本只在后端维护一处；取不到时保留兜底号。
async function refreshAppVersion() {
  try {
    const res = await apiGet("/api/ping");
    const v = res && res.data && res.data.version;
    const el = document.getElementById("app-version");
    if (el && v) el.textContent = "v" + v;
  } catch (e) { /* 本地服务未启动时忽略，沿用页面兜底版本号 */ }
}

window.onload = async () => {
  void refreshAppVersion();
  if (await handleOAuthCallback()) return;
  if(typeof platformPortPrompt==='function')void platformPortPrompt();
  await loadModules();
  // 凭证加密存在后端 data/ 目录：启动先同步一次，顺便把老 localStorage 数据迁过去
  try { if (await credSync()) await credMigrateLocal(); } catch (e) { /* 服务未起时忽略 */ }
  const page = new URLSearchParams(location.search).get("page");
  if (page === "credentials") { openCredentials(); return; }
  if (page === "connections") { openConnections(); return; }
  if (page === "tools") { openTools(new URLSearchParams(location.search).get("tab")); return; }
  if (page === "audit") { openModule("audit_app"); return; }
  if (page === "files") { openModule("file_view"); return; }
  if (page === "usage") { openModule("ai_usage"); return; }
  if (page === "blessing") { openModule("blessing"); return; }
  if (page === "logs") { openModule("log"); return; }
  if (page === "light") { openModule("light"); return; }
  if (page === "liman") { openModule("liman"); return; }
  if (page === "lmbus") { openModule("lmbus"); return; }
  if (page === "pdf") { openModule("pdf"); return; }
  if (page === "authz") { openAuthz(); return; }
  const key = new URLSearchParams(location.search).get("module");
  const m = key && modules.find((x) => x.meta.key === key);
  if (m && m.enabled) { openModule(key); return; }
  switchSquare();
};

/** 飞书授权页回跳到首页（?code=&state=）时，把 code 交给后端换 token。 */
async function handleOAuthCallback() {
  const q = new URLSearchParams(location.search);
  const code = q.get("code");
  const state = q.get("state");
  if (!code || !state) return false;
  // 这是一个临时窗口：把侧栏与顶栏也渲染出来，避免只剩一块空白
  await loadModules().catch(() => {});
  renderTopSquare();
  const content = document.getElementById("content");
  content.classList.remove("audit-mode");
  content.innerHTML = `<div class="oauth-result"><div class="oi">⏳</div><div class="ot">正在完成授权…</div></div>`;
  let res;
  try {
    res = await apiPost("/api/auth/oauth/exchange", { code, state });
  } catch (e) {
    res = { success: false, message: "本地服务未响应" };
  }
  const name = res && res.success && res.data ? res.data.name || "当前用户" : "";
  content.innerHTML = res && res.success
    ? `<div class="oauth-result"><div class="oi">✅</div><div class="ot">授权成功：${escapeHtml(name)}</div>
        <div class="os">可以关闭本窗口，回到「凭证管理」查看授权状态</div></div>`
    : `<div class="oauth-result"><div class="oi">⚠️</div><div class="ot">授权失败</div>
        <div class="os">${escapeHtml((res && res.message) || "未知错误")}</div></div>`;
  setTimeout(() => { try { window.close(); } catch (e) { /* 浏览器可能不允许 */ } }, 1600);
  return true;
}

// 窗口尺寸变化时重算表格每页条数，保持表格铺满且不滚动
window.addEventListener("resize", () => {
  if (view !== "module" || !currentModule) return;
  const key = typeof currentModule === 'string' ? currentModule : currentModule.meta?.key;
  if (key === "audit_app") fitAuditRows();
  else if (key === "file_view") fitFileRows();
});
