function renderQcc() {
  const area = document.getElementById("content");
  area.classList.remove("ml-mode", "audit-mode");
  area.innerHTML = `
    <div class="lm-wrap qcc-wrap">
      <form class="lm-card" id="qcc-form">
        <div class="lm-head"><div class="lm-title">企业查询 <span class="lm-tag">无头浏览器</span></div>
          <button type="submit" class="lm-btn">执行</button></div>
        <div class="lm-form">
          <label class="lm-f wide"><span>网址</span><input name="url" type="url" value="https://www.tianyancha.com/" required></label>
          <label class="lm-f wide"><span>企业名称</span><input name="company" type="text" maxlength="120" required placeholder="输入企业名称，例如某某科技有限公司"></label>
        </div>
        <div class="lm-hint">支持天眼查和企查查官网首页。查询会在当前浏览器的新标签页中打开并自动操作；遇到登录、验证或会员限制会停止，并保留各步骤截图。</div>
      </form>
      <section class="lm-card" aria-labelledby="qcc-result-title">
        <div class="lm-head"><h2 class="lm-title" id="qcc-result-title">执行结果</h2></div>
        <div id="qcc-status" class="lm-empty" role="status">填写企业名称后，点击「执行」。</div>
        <ol id="qcc-results" class="qcc-results" hidden></ol>
        <a id="qcc-official" class="qcc-official" href="https://www.tianyancha.com/" target="_blank" rel="noopener noreferrer" hidden>前往所选官网手动查询</a>
      </section>
      <section class="lm-card" aria-labelledby="qcc-shots-title">
        <div class="lm-head"><div class="lm-title" id="qcc-shots-title">步骤截图</div></div>
        <div id="qcc-shots" aria-live="polite"></div>
      </section>
    </div>`;
  const form = document.getElementById("qcc-form");
  const status = document.getElementById("qcc-status");
  const list = document.getElementById("qcc-results");
  const official = document.getElementById("qcc-official");
  const submit = form.querySelector('button[type="submit"]');
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const company = form.elements.company.value.trim();
    const url = form.elements.url.value.trim();
    if (!company) { status.textContent = "请输入企业名称。"; return; }
    try {
      const address = new URL(url);
      const origins = ["https://www.tianyancha.com", "https://tianyancha.com", "https://www.qcc.com", "https://qcc.com"];
      if (!origins.includes(address.origin) || address.username || address.password || address.pathname !== "/" || address.search || address.hash) throw new Error();
      official.href = address.origin + "/";
    } catch {
      status.className = "lm-empty bad";
      status.textContent = "请输入天眼查或企查查的 HTTPS 官网首页。";
      list.replaceChildren();
      list.hidden = official.hidden = true;
      return;
    }
    submit.disabled = true;
    submit.textContent = "查询中…";
    form.setAttribute("aria-busy", "true");
    status.className = "lm-empty";
    status.textContent = "正在当前浏览器新标签打开所选网站并查询企业，请稍候…";
    list.replaceChildren();
    list.hidden = official.hidden = true;
    renderQccShots(null);
    try {
      const r = await apiPost("/api/modules/qcc/search", { url, company }, { timeout: 95000 });
      if (!form.isConnected) return;
      if (!r?.success) throw new Error(r?.message || "未收到有效的查询响应");
      const data = r.data;
      renderQccShots(data?.screenshots);
      if (data?.status !== "ok") {
        status.textContent = data?.message || "未获得查询结果。";
        official.hidden = false;
        return;
      }
      for (const entry of data.firms || []) {
        const li = document.createElement("li");
        const name = document.createElement("strong");
        name.textContent = entry.name;
        try {
          const link = new URL(entry.url);
          const tyc = ["https://www.tianyancha.com", "https://tianyancha.com"].includes(link.origin);
          const qcc = ["https://www.qcc.com", "https://qcc.com"].includes(link.origin);
          const detail = (tyc && /^\/company\/\d+\/?$/.test(link.pathname)) || (qcc && /^\/firm\/[\w-]+(?:\.html)?\/?$/.test(link.pathname));
          if (detail && !link.username && !link.password) {
            const a = document.createElement("a");
            a.href = link.href;
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            a.append(name);
            li.append(a);
          } else li.append(name);
        } catch { li.append(name); }
        if (entry.details) {
          const detail = document.createElement("p");
          detail.textContent = entry.details;
          li.append(detail);
        }
        list.append(li);
      }
      status.textContent = `“${company}” · ${data.site || "所选网站"} · 展示当前结果页的 ${list.children.length} 条记录` + (data.closed_ads ? ` · 已关闭 ${data.closed_ads} 个促销弹窗` : "");
      list.hidden = !list.children.length;
    } catch (error) {
      status.className = "lm-empty bad";
      status.textContent = error.name === "AbortError" ? "等待查询结果超时，请稍后重试。" : `查询失败：${error.message}`;
      official.hidden = false;
    } finally {
      form.removeAttribute("aria-busy");
      submit.disabled = false;
      submit.textContent = "执行";
    }
  };
  renderQccShots(null);
}

function qccFmtMs(ms) {
  const n = Number(ms);
  if (!isFinite(n) || n <= 0) return "";
  return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
}

function renderQccShots(shots) {
  const box = document.getElementById("qcc-shots");
  if (!box) return;
  const list = Array.isArray(shots) ? shots : [];
  if (!list.length) {
    box.innerHTML = '<div class="lm-empty">本次未取得页面截图，请查看执行结果。</div>';
    return;
  }
  box.innerHTML = `<div class="lm-shot-summary">共 ${list.length} 步 · 点击步骤可展开大图</div>
    <div class="lm-shot-steps">${list.map((s, i) => {
      const title = escapeHtml(s.step || "页面截图");
      const image = typeof s.image === "string" && /^data:image\/(?:jpeg|png);base64,[a-z0-9+/=]+$/i.test(s.image) ? s.image : "";
      const caption = `<span>${i + 1}. ${title}</span><span>${escapeHtml(qccFmtMs(s.ms))}</span>`;
      return image
        ? `<button type="button" class="lm-shot-step" aria-expanded="false" onclick="this.setAttribute('aria-expanded', String(this.classList.toggle('expanded')))">
            <img loading="lazy" decoding="async" src="${image}" alt=""><span class="lm-shot-caption">${caption}</span></button>`
        : `<div class="lm-shot-step"><div class="lm-shot-caption">${caption}</div><div class="lm-empty">未能取得此步骤的截图。</div></div>`;
    }).join("")}</div>`;
}
