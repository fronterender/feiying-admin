/* =========================================================
   模块广场视图：欢迎横幅、已开通 / 可开通模块卡片
   ========================================================= */

/** 按顶栏搜索词过滤模块。 */
function matched(m) {
  const el = document.getElementById("search-input");
  const q = ((el && el.value) || "").trim().toLowerCase();
  if (!q) return true;
  const meta = m.meta;
  return [meta.title, meta.subtitle, meta.description, meta.category]
    .filter(Boolean).join(" ").toLowerCase().includes(q);
}

/** 广场里不展示的内置工作台页面（日志检索只从侧栏进）。 */
const SQUARE_HIDDEN = ["log"];

/** 专属模块：卡片带「专属」标与品牌色描边，与通用模块区分。 */
const SOLE_MODULES = { liman: true };

function renderSquare() {
  const area = document.getElementById("content");
  area.classList.remove("audit-mode");
  area.classList.remove("log-mode");
  const visible = modules.filter((m) => !SQUARE_HIDDEN.includes(m.meta.key));
  const all = visible.filter(matched);
  const enabled = all.filter((m) => m.enabled);
  const available = all.filter((m) => !m.enabled);

  area.innerHTML = `
    <div class="section-head first">
      <div class="section-title"><span class="sec-bar"></span>已开通模块<span class="count">${enabled.length}</span></div>
    </div>
    <div class="grid-enabled">
      ${enabled.map(enabledCard).join("") || `<div class="empty-tip">暂无可展示的已开通模块</div>`}
    </div>

    <div class="section-head">
      <div class="section-title"><span class="sec-bar alt"></span>可开通模块<span class="count">${available.length}</span></div>
      <div class="section-right"><div class="select">全部分类 ▾</div></div>
    </div>
    <div class="grid-available">
      ${available.map(availableCard).join("")}
      <div class="card-placeholder">
        <div class="plus">＋</div>
        <div class="t">更多模块开发中</div>
        <div class="s">敬请期待新功能上线</div>
      </div>
    </div>`;
}

function enabledCard(m) {
  const meta = m.meta;
  const dot = meta.status_dot ? `<span class="dot"></span>` : "";
  const sole = SOLE_MODULES[meta.key] ? `<span class="badge sole">专属</span>` : "";
  return `
    <div class="m-card${SOLE_MODULES[meta.key] ? " sole" : ""}" ondblclick="openModule('${meta.key}')">
      <div class="card-head">
        ${iconBox(meta)}
        <div class="titles">
          <div class="title-row">${escapeHtml(meta.title)} <span class="badge on"><span class="dot"></span>已开通</span>${sole}</div>
          <div class="subtitle">${escapeHtml(meta.subtitle || "")}</div>
        </div>
        <div class="menu" onclick="toast('更多操作暂未开放')">⋮</div>
      </div>
      <p class="desc">${escapeHtml(meta.description)}</p>
      <div class="card-foot">
        <div class="foot-meta">
          ${meta.meta_left ? `<span class="meta-item">${dot}${escapeHtml(meta.meta_left)}</span>` : ""}
          ${meta.meta_right ? `<span class="meta-item">🕐 ${escapeHtml(meta.meta_right)}</span>` : ""}
        </div>
        <button class="btn btn-primary" onclick="openModule('${meta.key}')">进入工作台 →</button>
      </div>
    </div>`;
}

function availableCard(m) {
  const meta = m.meta;
  return `
    <div class="m-card">
      <div class="card-head">
        ${iconBox(meta)}
        <div style="margin-left:auto;"><span class="badge off">未开通</span></div>
      </div>
      <div class="title-row" style="font-size:16px;">${escapeHtml(meta.title)}</div>
      <p class="desc">${escapeHtml(meta.description)}</p>
      <div class="card-foot">
        ${meta.category ? `<span class="cat-tag">${escapeHtml(meta.category)}</span>` : "<span></span>"}
        <button class="btn btn-light" onclick="enableModule('${meta.key}')">＋ 开通</button>
      </div>
    </div>`;
}
