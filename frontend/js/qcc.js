function renderQcc() {
  const area = document.getElementById("content");
  area.classList.remove("ml-mode", "audit-mode");
  area.innerHTML = `
    <div class="lm-wrap qcc-wrap">
      <form class="lm-card" id="qcc-form">
        <div class="lm-head"><div class="lm-title">企业查询 <span class="lm-tag">本机浏览器</span></div>
          <button type="submit" class="lm-btn">执行</button></div>
        <div class="lm-form">
          <label class="lm-f wide"><span>网址</span><input name="url" type="url" value="https://www.tianyancha.com/" required></label>
          <label class="lm-f wide"><span>企业名称</span><input name="company" type="text" maxlength="120" required placeholder="输入企业名称，例如某某科技有限公司"></label>
        </div>
        <div class="lm-hint">点击「执行」只在本机浏览器打开所选官网的新标签页，不使用无头浏览器、不后台操作，也不自动关闭页面。请先查看打开效果，再在官网手工搜索企业。</div>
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
  form.onsubmit = async (event) => {
    event.preventDefault();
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
    // Open synchronously in the user's click gesture, using the normal local
    // browser. This preview mode never calls the backend/CDP/headless runner.
    list.replaceChildren();
    list.hidden = true;
    official.hidden = false;
    renderQccShots(null);
    try {
      // noopener can legitimately return null even when the tab opened; do not
      // misreport it as a popup failure or leave a blank intermediate tab.
      window.open(official.href, "_blank", "noopener,noreferrer");
      status.className = "lm-empty";
      status.textContent = `已请求在本机浏览器新标签页打开官网，页面不会自动关闭。待查询企业：${company}。本次仅打开官网，请在网站中手工搜索；不执行后台自动查询，也不采集结果或截图。若未看到新页面，请点击下方官网链接。`;
    } catch (error) {
      status.className = "lm-empty bad";
      status.textContent = "未能自动打开新标签页，请点击下方官网链接。没有启动后台查询。";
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
    box.innerHTML = '<div class="lm-empty">本机打开模式不采集截图，请直接查看浏览器中的官网页面。</div>';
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
