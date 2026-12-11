/* =========================================================
   通用模块工作台：按元数据渲染表单并执行模块
   ========================================================= */

function renderWork(m) {
  const area = document.getElementById("content");
  area.classList.remove("audit-mode");
  const meta = m.meta;
  const inputs = meta.inputs.map((f) => `
    <div class="input-group">
      <label>${escapeHtml(f.label)}${f.required ? " *" : ""}</label>
      <input type="${f.field_type === "password" ? "password" : "text"}"
        id="field-${f.key}" placeholder="${escapeHtml(f.placeholder || "")}" />
    </div>`).join("");

  if (!meta.has_demo || meta.inputs.length === 0) {
    area.innerHTML = `
      <div class="work-panel">
        <h2>${iconBox(meta)} ${escapeHtml(meta.title)}</h2>
        <div class="w-sub">${escapeHtml(meta.subtitle || "")}</div>
        <p class="desc">${escapeHtml(meta.description)}</p>
        <div class="empty-tip">该模块正在开发中，暂不支持执行，敬请期待。</div>
      </div>`;
    return;
  }

  area.innerHTML = `
    <div class="work-panel">
      <h2>${iconBox(meta)} ${escapeHtml(meta.title)}</h2>
      <div class="w-sub">${escapeHtml(meta.subtitle || "")}</div>
      <p class="desc" style="margin-bottom:18px;">${escapeHtml(meta.description)}</p>
      <div class="config-grid">
        ${inputs}
        <button class="btn btn-primary" id="btn-run" onclick="runModule('${meta.key}')">查询</button>
      </div>
      <div id="module-result"></div>
    </div>`;
}

async function runModule(key) {
  const m = modules.find((x) => x.meta.key === key);
  const payload = {};
  for (const f of m.meta.inputs) {
    payload[f.key] = document.getElementById(`field-${f.key}`).value.trim();
  }

  const btn = document.getElementById("btn-run");
  btn.disabled = true;
  btn.innerText = "查询中...";
  try {
    const data = await runModuleApi(key, payload);
    const box = document.getElementById("module-result");
    if (data.success) {
      box.innerHTML = `<pre class="json">${escapeHtml(JSON.stringify(data.data, null, 2))}</pre>`;
    } else {
      box.innerHTML = `<p class="err-text">⚠ ${escapeHtml(data.message)}</p>`;
    }
  } catch (e) {
    document.getElementById("module-result").innerHTML = `<p class="err-text">⚠ 网络请求异常。</p>`;
  }
  btn.disabled = false;
  btn.innerText = "查询";
}
