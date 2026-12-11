/* =========================================================
   授权管理：内嵌飞书账号安全中心的「应用授权管理」页
   ========================================================= */

const AUTHZ_URL = "https://accounts.feishu.cn/accounts/security/page/apply_authorization";

function openAuthz() {
  view = "authz";
  currentModule = null;
  const content = document.getElementById("content");
  content.classList.remove("audit-mode");
  content.classList.remove("log-mode");
  content.classList.add("authz-mode");
  if (typeof navSetPath === "function") navSetPath("authz");
  renderSideNav();
  renderTopAuthz();
  content.innerHTML = `
    <div class="authz-page">
      <iframe class="authz-frame" src="${AUTHZ_URL}" allow="clipboard-read; clipboard-write"></iframe>
    </div>`;
}

function renderTopAuthz() {
  document.getElementById("main-top").innerHTML = `
    <div class="crumb">
      <span class="link" onclick="switchSquare()">工作台</span>
      <span class="sep">›</span>
      <span class="current">🛡 授权管理</span>
    </div>
    <div class="top-actions">
      <button class="btn-plain" onclick="window.open('${AUTHZ_URL}','_blank')">↗ 新窗口打开</button>
    </div>`;
  document.getElementById("title-page").innerText = "授权管理";
}
