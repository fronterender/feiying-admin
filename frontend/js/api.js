/* =========================================================
   接口层：本地服务 REST 封装 + 模块目录
   ========================================================= */

/** 统一解析响应：空 body / 非 JSON 都给出可读错误，避免直接暴露 Response.json 异常。 */
async function readJson(res) {
  const text = await res.text();
  if (!text.trim()) {
    throw Error(`服务返回空响应（HTTP ${res.status}），该接口可能尚未部署到当前后端，请重启或更新服务后重试`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw Error(`服务返回无法解析的内容（HTTP ${res.status}），请确认当前后端为新版本`);
  }
}

async function apiGet(url, options) {
  const res = await fetch(API_BASE + url, options);
  return readJson(res);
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
    return await readJson(res);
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
  return readJson(res);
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
