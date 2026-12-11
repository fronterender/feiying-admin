/* =========================================================
   通用 UI：转义、Toast、弹窗、图标盒子
   ========================================================= */

/** 名称排序键：英文/数字开头排在前面（按字母序），中文等排在后面（按拼音）。 */
function nameSortKey(s) {
  const v = String(s == null ? "" : s);
  const latin = /^[0-9A-Za-z]/.test(v);
  return (latin ? "0" : "1") + v.toLowerCase();
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

let toastTimer = null;
function toast(text, ms) {
  const el = document.getElementById("toast");
  el.innerText = text;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), ms || 2000);
}

function openModal(title, bodyHtml) {
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-mask" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <div class="modal-head">
          <div class="t">${escapeHtml(title)}</div>
          <div class="x" onclick="closeModal()">✕</div>
        </div>
        <div class="modal-body">${bodyHtml}</div>
      </div>
    </div>`;
}

function closeModal() {
  document.getElementById("modal-root").innerHTML = "";
}

/** 模块卡片上的方形图标（46×46）。 */
function iconBox(meta) {
  const c = ICON_BG[meta.icon_bg] || ICON_BG.blue;
  return `<div class="icon-bg" style="background:${c.bg}; color:${c.fg}">${ICONS[meta.icon] || ICONS.doc}</div>`;
}

/** 侧边栏 / 面包屑使用的简版图标字符。 */
function iconGlyph(name) {
  const map = {
    shield: "🛡", monitor: "📊", chart: "📈", lock: "🔒",
    bell: "🔔", code: "</>", doc: "📄", gift: "🎁",
  };
  return map[name] || "🧩";
}
