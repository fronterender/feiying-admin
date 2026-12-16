/* =========================================================
   接口层：本地服务 REST 封装 + 模块目录
   ========================================================= */

async function apiGet(url, options) {
  const res = await fetch(API_BASE + url, options);
  return res.json();
}

async function apiPost(url, body, options) {
  // options.timeout 传 0 表示“不限制整次请求时长”（长任务用），其余情况按毫秒兜底
  const timeout = options && typeof options.timeout === "number" ? options.timeout : 120000;
  const ctrl = timeout > 0 ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeout) : null;
  try {
    const res = await fetch(API_BASE + url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 通用请求：PUT / DELETE 等。 */
async function apiSend(method, url, body) {
  const res = await fetch(API_BASE + url, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body || {}) } : {}),
  });
  return res.json();
}

/** 拉取模块目录（元数据 + 开通状态），并刷新侧边栏。 */
async function loadModules() {
  const data = await apiGet("/api/modules");
  modules = (data.data && data.data.modules) || [];
  renderSideNav();
}

/** 开通模块后重新拉取目录并回到广场视图。 */
async function enableModule(key) {
  await apiPost(`/api/modules/${key}/enable`);
  await loadModules();
  toast("模块已开通");
  renderSquare();
}

/** 执行模块 Demo。 */
async function runModuleApi(key, payload, options) {
  return apiPost(`/api/modules/${key}/run`, payload, options);
}

/** 模块内行级操作（如应用启停）。 */
async function actModuleApi(key, payload) {
  return apiPost(`/api/modules/${key}/act`, payload);
}
