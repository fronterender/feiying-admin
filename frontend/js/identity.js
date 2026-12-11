/* =========================================================
   身份选择：应用身份（凭证换 tenant_access_token）/
   用户身份（发起飞书授权，自动拿到 user_access_token）
   - 左侧是身份分段，右侧按所选身份自动展开对应内容
   - 页面不手填 AppID / AppSecret，一切以凭证为入口
   - uat 由后端进程内存保管：刷新页面 / 切页后按 app_id 自动找回
   ========================================================= */

const ID_SCOPES = {
  audit: { mode: "app", credId: "", uat: "", uatName: "", state: "", status: "", poll: 0, expires: 0, tat: "", tatExpires: 0, tatLoading: false },
  files: { mode: "user", credId: "", uat: "", uatName: "", state: "", status: "", poll: 0, expires: 0, tat: "", tatExpires: 0, tatLoading: false },
};

const idHydrating = {};

function idState(scope) {
  if (!ID_SCOPES[scope]) {
    ID_SCOPES[scope] = { mode: "app", credId: "", uat: "", uatName: "", state: "", status: "", poll: 0, expires: 0, tat: "", tatExpires: 0, tatLoading: false };
  }
  return ID_SCOPES[scope];
}

function idCreds() {
  return typeof credAll === "function" ? credAll() : [];
}

/** 当前选中的凭证；没选过或凭证被删了就自动落到第一条。 */
function idCred(scope) {
  const st = idState(scope);
  const creds = idCreds();
  let c = st.credId ? creds.find((x) => x.id === st.credId) : null;
  if (!c && creds.length) {
    c = creds[0];
    st.credId = c.id;
  }
  return c || null;
}

/** 凭证形态：app（密钥换 token）| tat | uat（直接录 token，不刷新）。 */
function idCredKind(c) {
  if (!c) return "app";
  const k = String(c.tokenType || c.kind || "").toLowerCase();
  return k === "tat" || k === "uat" ? k : "app";
}

/** 能不能直接用：应用凭证看密钥，TAT/UAT 凭证看有没有录入 token。 */
function idHasKey(scope) {
  const c = idCred(scope);
  if (!c) return false;
  if (idCredKind(c) !== "app") return !!c.hasToken;
  return typeof credHasSecret === "function" ? credHasSecret(c.id) : false;
}

/** 身份条 HTML：左边身份切换，右边只有凭证选择；密钥与授权的操作都在凭证管理里。 */
function idRender(scope) {
  const st = idState(scope);
  const creds = idCreds();
  const cur = idCred(scope);

  if (!creds.length) {
    return `
      <div class="id-seg">
        <button class="id-tab ${st.mode === "app" ? "active" : ""}" onclick="idSetMode('${scope}','app')">应用身份</button>
        <button class="id-tab ${st.mode === "user" ? "active" : ""}" onclick="idSetMode('${scope}','user')">用户身份</button>
      </div>
      <div class="id-panel">
        <span class="id-empty">还没有凭证，密钥与用户授权都在 <a class="id-link" onclick="openCredentials()">凭证管理</a> 里设置</span>
        <button class="tool-btn" onclick="openCredentials()">＋ 新增凭证</button>
      </div>`;
  }

  return `
    <div class="id-seg">
      <button class="id-tab ${st.mode === "app" ? "active" : ""}" onclick="idSetMode('${scope}','app')">应用身份</button>
      <button class="id-tab ${st.mode === "user" ? "active" : ""}" onclick="idSetMode('${scope}','user')">用户身份</button>
    </div>
    <div class="id-panel">
      <span class="id-label">凭证</span>
      <select class="id-select" onchange="idSetCred('${scope}', this.value)">
        ${creds.map((c) =>
          `<option value="${c.id}" ${cur && cur.id === c.id ? "selected" : ""}>${escapeHtml(c.name || "未命名凭证")}（${escapeHtml(c.appId || "")}）</option>`
        ).join("")}
      </select>
      ${idTokenView(scope)}
    </div>`;
}

/** token 脱敏：保留前 10 位与末 4 位，点击可复制完整值。 */
function idMask(tok) {
  const t = String(tok || "");
  if (t.length <= 16) return t;
  return t.slice(0, 10) + "…" + t.slice(-4);
}

/** 右侧 token 胶囊：应用身份显示 TAT，用户身份显示 UAT。 */
function idTokenView(scope) {
  const st = idState(scope);
  if (st.mode === "app") {
    const c = idCred(scope);
    const kind = idCredKind(c);
    // 直接录 token 的凭证：不做换取、不自动刷新，只展示录入状态与剩余时间
    if (kind !== "app") {
      const label = kind.toUpperCase();
      if (!c.hasToken) {
        return `<span class="id-token empty" onclick="openCredentials()">${label} 未录入 · 去凭证管理填写</span>`;
      }
      if (c.expired) {
        return `<span class="id-token empty" onclick="openCredentials()">${label} 已过期 · 去凭证管理更新</span>`;
      }
      const left = c.expireAt ? Math.max(0, Math.round((c.expireAt - Date.now()) / 60000)) : 0;
      return `<span class="id-token" title="这条凭证直接使用录入的 ${label}，不会自动刷新">
        <span class="id-token-label">${label}</span>
        <span class="id-token-val">已录入</span>
        <span class="id-token-meta">${left ? "约 " + left + " 分钟" : "不自动刷新"}</span>
      </span>`;
    }
    if (!idHasKey(scope)) {
      return `<span class="id-token empty" onclick="openCredentials()">密钥未载入 · 去凭证管理填写</span>`;
    }
    if (st.tat) {
      const mins = st.tatExpires ? Math.max(0, Math.round((st.tatExpires - Date.now()) / 60000)) : 0;
      return `<span class="id-token" onclick="idCopyToken('${scope}')" title="点按复制完整 TAT">
        <span class="id-token-label">TAT</span>
        <span class="id-token-val">${escapeHtml(idMask(st.tat))}</span>
        ${mins ? `<span class="id-token-meta">约 ${mins} 分钟</span>` : ""}
      </span>`;
    }
    return `<span class="id-token loading">获取 TAT 中…</span>`;
  }
  if (st.uat) {
    return `<span class="id-token" onclick="idCopyToken('${scope}')" title="点按复制完整 UAT">
      <span class="id-token-label">UAT</span>
      <span class="id-token-val">${escapeHtml(idMask(st.uat))}</span>
      <span class="id-token-meta">${escapeHtml(st.uatName || "")}${idLeftText(scope)}</span>
    </span>`;
  }
  return `<span class="id-token empty" onclick="openCredentials()">未授权 · 去凭证管理发起</span>`;
}

async function idCopyToken(scope) {
  const st = idState(scope);
  const tok = st.mode === "app" ? st.tat : st.uat;
  if (!tok) return;
  try {
    await navigator.clipboard.writeText(tok);
    toast(`已复制 ${st.mode === "app" ? "TAT" : "UAT"}`);
  } catch (e) {
    toast("复制失败：浏览器未授权剪贴板写入");
  }
}

/** 应用身份自动换取 TAT（后端按 app_id 缓存到过期前 2 分钟）。 */
async function idSyncToken(scope, force) {
  const st = idState(scope);
  if (st.mode !== "app") return;
  const c = idCred(scope);
  if (!c || !c.appId) return;
  // 直接录的 TAT/UAT 凭证不换取、不刷新，胶囊直接展示录入状态
  if (idCredKind(c) !== "app") { st.tat = ""; st.tatExpires = 0; return; }
  if (!force && st.tat && (!st.tatExpires || st.tatExpires - 60000 > Date.now())) return;
  const hasKey = typeof credHasSecret === "function" ? credHasSecret(c.id) : false;
  if (!hasKey) {
    if (st.tat) { st.tat = ""; st.tatExpires = 0; }
    return;
  }
  if (st.tatLoading) return;
  st.tatLoading = true;
  try {
    // 密钥由后端按 AppID 从本机加密存储里解密使用，前端不再传明文
    const res = await apiPost("/api/auth/tenant_token", { app_id: c.appId });
    if (res && res.success && res.data && res.data.tenant_access_token) {
      const prevTat = st.tat;
      st.tat = res.data.tenant_access_token;
      st.tatExpires = Date.now() + (res.data.expire || 0) * 1000;
      idOnTokenChanged(scope, prevTat, st.tat);
    } else {
      st.tat = "";
      st.tatExpires = 0;
    }
  } catch (e) {
    st.tat = "";
    st.tatExpires = 0;
  }
  st.tatLoading = false;
  idRenderBar(scope, { noHydrate: true, noToken: true });
}

function idLeftText(scope) {
  const st = idState(scope);
  if (!st.expires) return "";
  const mins = Math.round((st.expires - Date.now()) / 60000);
  return mins > 0 ? `（约 ${mins} 分钟）` : "";
}

/** 查询用的 token 换了（重新授权 / TAT 刷新）：旧断点和界面上的旧结果一起作废。 */
function idOnTokenChanged(scope, prev, next) {
  if (!prev || !next || prev === next) return;
  if (scope !== "files") return;
  if (!document.getElementById("files-id-bar")) return;
  try { apiPost("/api/modules/file_view/abort", {}); } catch (e) { /* 服务未启动时忽略 */ }
  if (typeof filesDropCache === "function") filesDropCache();
}

function idRenderBar(scope, opts) {
  const bar = document.getElementById(`${scope}-id-bar`);
  if (bar) bar.innerHTML = idRender(scope);
  idSyncFields(scope);
  if (!(opts && opts.noHydrate)) idHydrate(scope);
  if (!(opts && opts.noToken)) idSyncToken(scope);
}

/** 身份条已按选中身份重建，这里只同步下方提示文案。 */
function idSyncFields(scope) {
  const st = idState(scope);
  const tip = document.getElementById(`${scope}-id-tip`);
  if (tip) {
    tip.innerText = st.mode === "user"
      ? "用户身份：以授权用户本人身份查询，权限等同于该用户在飞书里的可见范围"
      : "应用身份：用所选凭证换 tenant_access_token，能查到的范围取决于应用被开通的权限";
  }
}

function idSetMode(scope, mode) {
  if (idState(scope).mode === mode) return;
  idState(scope).mode = mode;
  idRenderBar(scope);
}

function idSetCred(scope, credId) {
  const st = idState(scope);
  st.credId = credId;
  // 换了凭证，之前那条的授权不再适用，重新按当前凭证回查
  st.uat = "";
  st.uatName = "";
  st.state = "";
  st.status = "";
  st.expires = 0;
  st.tat = "";
  st.tatExpires = 0;
  idRenderBar(scope);
}

function idAppId(scope) {
  const c = idCred(scope);
  return c ? c.appId || "" : "";
}

function idSecret(scope) {
  // 密钥由后端保管并解密使用，这里只做「有没有可直接用」的校验
  if (idHasKey(scope)) return "";
  const c = idCred(scope);
  if (!c) return "";
  const kind = idCredKind(c);
  toast(kind === "app"
    ? "这条凭证还没有保存密钥，请到「凭证管理」填写后再查询"
    : "这条凭证上的 " + kind.toUpperCase() + " 已过期或未录入，请到「凭证管理」更新");
  if (typeof openCredentials === "function") openCredentials();
  return "";
}

function idUat(scope) {
  return idState(scope).uat || "";
}

/** 执行查询前取参数：应用身份 → app_id/app_secret；用户身份 → user_access_token。 */
function idPayload(scope) {
  const st = idState(scope);
  const c = idCred(scope);
  if (!c) { toast("请先在「凭证管理」添加一条凭证"); return null; }
  if (st.mode === "app") {
    if (!c.appId) { toast("该凭证缺少 App ID，请到「凭证管理」补全"); return null; }
    if (!idHasKey(scope)) {
      const kind = idCredKind(c);
      toast(kind === "app"
        ? "这条凭证还没有保存密钥，请到「凭证管理」填写后再查询"
        : "这条凭证上的 " + kind.toUpperCase() + " 已过期或未录入，请到「凭证管理」更新");
      if (typeof openCredentials === "function") openCredentials();
      return null;
    }
    // 只传 AppID + 凭证 id：密钥或录入的 token 都由后端从本机加密存储取，页面永不出现明文
    return { identity: "app", app_id: c.appId, cred_id: c.id };
  }
  const uat = idUat(scope);
  if (!uat) {
    toast("这条凭证还没有用户授权，请到「凭证管理」点「用户授权」");
    if (typeof openCredentials === "function") openCredentials();
    return null;
  }
  return { identity: "user", user_access_token: uat };
}

/** 从后端内存里找回当前凭证的授权：刷新页面、从凭证管理切回来都靠它同步。 */
async function idHydrate(scope, force) {
  const st = idState(scope);
  const c = idCred(scope);
  if (!c || !c.appId) return;
  if (idHydrating[scope] || st.status === "pending") return;
  // 内存里已有未过期的 uat 就不打扰后端；窗口重新聚焦时强制回查一次
  if (!force && st.uat && st.expires && st.expires > Date.now()) {
    if (st.status !== "ok") { st.status = "ok"; idRenderBar(scope, { noHydrate: true }); }
    return;
  }
  idHydrating[scope] = true;
  try {
    const res = await apiGet(`/api/auth/oauth/session?app_id=${encodeURIComponent(c.appId)}`);
    const d = res && res.success ? res.data : null;
    if (d && d.status === "ok" && d.user_access_token) {
      const prevUat = st.uat;
      st.uat = d.user_access_token;
      st.uatName = d.name || "";
      st.state = d.state || "";
      st.status = "ok";
      st.expires = Date.now() + (d.expires_in || 0) * 1000;
      idOnTokenChanged(scope, prevUat, st.uat);
      idRenderBar(scope, { noHydrate: true });
      return;
    }
    if (st.status === "ok" && (!st.expires || st.expires <= Date.now())) {
      st.uat = "";
      st.uatName = "";
      st.state = "";
      st.status = "";
      st.expires = 0;
      idRenderBar(scope, { noHydrate: true });
    }
  } catch (e) {
    /* 本地服务没起来时静默 */
  } finally {
    idHydrating[scope] = false;
  }
}

/** 所有展示中的身份条一起跟后端对齐（窗口重新获得焦点、页面重新可见时调用）。 */
function idHydrateAll() {
  ["audit", "files"].forEach((scope) => {
    if (document.getElementById(`${scope}-id-bar`)) {
      // 凭证可能在别的页面被增删，先重建下拉再强制回查授权 / TAT
      idHydrate(scope, true);
      idSyncToken(scope, true);
    }
  });
}

/* ---------- 跨页面同步：凭证增删、窗口重新聚焦 ---------- */
window.addEventListener("focus", () => idHydrateAll());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) idHydrateAll();
});
window.addEventListener("platform-credentials-changed", () => {
  ["audit", "files"].forEach((scope) => {
    if (document.getElementById(`${scope}-id-bar`)) idRenderBar(scope);
  });
});
window.addEventListener("storage", (e) => {
  if (e.key === "platform.credentials.v1") {
    ["audit", "files"].forEach((scope) => {
      if (document.getElementById(`${scope}-id-bar`)) idRenderBar(scope);
    });
  }
});
