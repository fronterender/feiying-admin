/* =========================================================
   MD 邮箱：账号密码登录（IMAP 收 / SMTP 发）
   列表 → 读信 → 写信，全程只调 /api/modules/mail/*
   ========================================================= */

const ML = {
  accounts: [],
  active: "",
  folder: "INBOX",
  folders: [],    // name 是服务器原始路径；count 为 null 表示数量未知
  folderAccount: "", folderError: "", folderSeq: 0,
  displayAccount: "",
  folderCountRevisions: new Map(), // Prevent an older directory response replacing a newer list count.
  displayFolders: null, // null = not configured, [] = none; both show no folders
  items: [],
  total: null,    // 当前视图邮件总数
  hasMore: false,
  loading: false,
  loadSeq: 0,     // 切换文件夹 / 搜索后让旧请求的响应作废
  readSeq: 0,
  page: 1,
  pageSize: 80,
  uid: 0,
  q: "",
  view: "none",   // none | read | compose
  draft: null,
  demo: null,
  liveSource: null, liveAccount: "", livePending: false, liveStatus: "", liveStates: {},
  readData: null,
  noticeSeen: new Set(), noticeAccount: '',
  autoBusy: false, autoEpoch: 0, autoDisabled: false,
  refreshing: false,
};

// 预览入口保留「跳过验证」：内置演示邮件，每封带两个附件（SN 汇总表 + 发货清单）。
function mlDemoData() {
  return {
    inbox: [],
    sent: [],
    collection: {
      matching_mail: 0, excel_files: 0, parsed_files: 0,
      issue_count: 0, issues: [], sources: [],
      sn: { fields: [], rows: [] },
      shipping: { fields: [], rows: [] },
    },
  };
}

function mlResetMailboxView() {
  mlStopAutoRefresh();
  ML.readData=null;
  ML.folderCountRevisions.clear();
  Object.assign(ML, { folder: "INBOX", folders: [], items: [], total: null,
    folderError: "", folderAccount: "", displayAccount: "", displayFolders: null, hasMore: false, loading: false, page: 1, uid: 0, q: "", view: "none", draft: null });
  ++ML.folderSeq;
  ++ML.loadSeq;
  ++ML.readSeq;
}

function mlSkipLogin() {
  if (ML.demo || !document.getElementById("ml-skip-btn") || document.getElementById("ml-login-btn")?.disabled) return;
  mlResetMailboxView();
  ML.demo = mlDemoData();
  mlPaint();
}

function mlDemoList(page) {
  const keyword = ML.q.toLowerCase();
  const folder = ML.folder === "Sent" ? ML.demo.sent : ML.demo.inbox;
  const items = folder.filter((mail) =>
    !keyword || [mail.subject, mail.from, mail.text].some((v) => v.toLowerCase().includes(keyword)));
  const start = (page - 1) * ML.pageSize;
  const slice = items.slice(start, start + ML.pageSize);
  return { success: true, data: { items: slice, total: items.length, has_more: start + slice.length < items.length } };
}

// 演示态：数据收集直接返回内置汇总结果（扫描整个收件箱）。
function mlDemoCollection(demo) {
  return demo.collection;
}

function mlEsc(s) {
  return escapeHtml(s == null ? "" : String(s));
}

// 按表头关键字判定附件表类型：含「SN码」→ SN 汇总表；同时含「项目 / NPA / IDC」→ 发货清单总表。
// 判定只用于归类，不裁剪列：表头里出现的其他字段全部保留加载。
function mlClassifySheet(headers) {
  const norm = (headers || []).map((h) => String(h == null ? "" : h).trim().toLowerCase());
  const has = (key) => {
    const k = key.toLowerCase();
    return norm.some((h) => h === k || h.includes(k));
  };
  if (has("sn码") || has("sn")) return "sn";
  if (has("项目") && has("npa") && has("idc")) return "shipping";
  return "";
}

function mlAcc() {
  return ML.accounts.find((a) => a.id === ML.active) || null;
}

/* ---------------- 入口 ---------------- */

async function renderMail() {
  const content = document.getElementById("content");
  content.classList.add("ml-mode");
  content.innerHTML =
    '<div class="ml-root" id="ml-root"><div class="ml-loading">正在加载…</div></div>';
  if (!ML.demo) await mlRefreshAccounts();
  await mlPaint();
}

async function mlRefreshAccounts() {
  try {
    const r = await apiGet("/api/modules/mail/accounts", { cache: "no-store" });
    if (r && r.success && r.data) {
      ML.accounts = r.data.accounts || [];
      ML.active = r.data.active || "";
      ML.displayFolders = Array.isArray(r.data.display_folders) ? r.data.display_folders : null;
      ML.displayAccount = ML.active;
    }
  } catch (e) {
    /* 服务没起来时静默，登录页照常显示 */
  }
}

async function mlRefreshFolders() {
  const account = ML.active, seq = ++ML.folderSeq;
  if (ML.demo || ML.folderAccount !== account) {
    ML.folderCountRevisions.clear();
    ML.folders = []; ML.folderError = ""; ML.folderAccount = account;
    if (ML.demo) ML.displayFolders = ML.demo?.displayFolders ?? null;
    else if (ML.displayAccount !== account) ML.displayFolders = null;
  }
  if (ML.demo) return;
  const countRevisions = new Map(ML.folderCountRevisions);
  try {
    const r = await apiGet("/api/modules/mail/folders", { cache: "no-store" });
    if (ML.demo || account !== ML.active || seq !== ML.folderSeq) return;
    if (!r?.success || !Array.isArray(r.data?.folders)) throw new Error(r?.message || "服务没有返回文件夹列表");
    const previous = new Map(ML.folders.map(folder => [folder.name, folder]));
    ML.folders = r.data.folders.map(folder => {
      const old = previous.get(folder.name);
      return old && ML.folderCountRevisions.get(folder.name) !== countRevisions.get(folder.name)
        ? {...folder, count: old.count} : folder;
    });
    ML.displayFolders = Array.isArray(r.data.display_folders) ? r.data.display_folders : null;
    ML.displayAccount = account;
    ML.folderError = "";
  } catch (e) {
    if (ML.demo || account !== ML.active || seq !== ML.folderSeq) return;
    ML.folderError = "文件夹读取失败：" + e.message + "。请点击刷新重试。";
    return;
  }
  mlEnsureVisibleFolder();
}

// Connecting and rendering only load the visible mailbox. Parsed-result caching
// is owned exclusively by the data-collection execution below.

async function mlPaint() {
  if (ML.demo) {
    ML.folders = [];
    ML.displayFolders = ML.demo.displayFolders ?? null;
    mlEnsureVisibleFolder();
    mlShell();
    return mlLoad();
  }
  const acc = mlAcc();
  if (!acc || !acc.has_password) {
    ML.folders = [];
    mlLoginView();
    return;
  }
  mlShell(); // Settings remain available while only selected-folder counts refresh.
  const initialFolder = ML.folder;
  const folderRefresh = mlRefreshFolders();
  const initialLoad = initialFolder ? mlLoad() : Promise.resolve();
  await folderRefresh;
  if (!ML.demo && !ML.autoDisabled && ML.displayFolders?.length) mlStartAutoRefresh();
  mlRepaintTabs(); // Settings may reveal a new account or previously empty selection.
  mlStartAutoRefresh();
  if (ML.folder !== initialFolder) return mlLoad();
  return initialLoad;
}

/* ---------------- 登录页 ---------------- */

function mlLoginView(errText, okText) {
  mlStopAutoRefresh();
  const root = document.getElementById("ml-root");
  if (!root) return;
  const preset = ML.accounts.find((a) => a.id === ML.active) || ML.accounts[0] || null;
  const saved = ML.accounts.length
    ? `<div class="ml-saved">
         <div class="ml-saved-hd">本机存过的账号</div>
         ${ML.accounts
           .map(
             (a) => `<div class="ml-saved-row" onclick="mlUseSaved('${mlEsc(a.id)}')">
               <span class="ml-saved-mail">${mlEsc(a.email)}</span>
               <span class="ml-saved-srv">${mlEsc((a.imap_host || "?") + ":" + (a.imap_port || "?"))} → ${mlEsc((a.smtp_host || "?") + ":" + (a.smtp_port || "?"))}</span>
               <button class="ml-saved-del" title="删除这个账号" onclick="event.stopPropagation();mlRemove('${mlEsc(a.id)}')">✕</button>
             </div>`
           )
           .join("")}
       </div>`
    : "";

  root.innerHTML = `
  <div class="ml-login">
    <div class="ml-card">
      <div class="ml-card-hd">MD 邮箱</div>
      <div class="ml-card-sub">用邮箱账号密码登录，收件走 IMAP、发信走 SMTP，账号只存在本机。</div>
      <button type="button" class="ml-btn wide ml-skip" id="ml-skip-btn" onclick="mlSkipLogin()">跳过验证</button>
      <label class="ml-field"><span>邮箱地址</span>
        <input id="ml-email" placeholder="name@company.com" value="${preset ? mlEsc(preset.email) : ""}">
      </label>
      <label class="ml-field"><span>密码 / 授权码</span>
        <input id="ml-pwd" type="password" placeholder="QQ、163 等要用授权码">
      </label>
      <div class="ml-adv-hd" onclick="mlToggleAdv()">服务器设置<span class="ml-adv-arrow on" id="ml-adv-arrow">›</span></div>
      <div class="ml-adv-note">地址留空按邮箱域名自动猜；端口留空按加密方式取默认值（框里的灰字就是默认值）</div>
      <div class="ml-adv" id="ml-adv">
        <div class="ml-srv">
          <div class="ml-srv-hd">收件 · IMAP</div>
          <label class="ml-field"><span>服务器地址</span>
            <input id="ml-imap" placeholder="imap.example.com" value="${preset && preset.imap_host ? mlEsc(preset.imap_host) : ""}">
          </label>
          <div class="ml-srv-row">
            <label class="ml-field"><span>端口</span>
              <input id="ml-imap-port" inputmode="numeric" placeholder="留空即 993" value="${preset && preset.imap_port ? preset.imap_port : ""}">
            </label>
            <label class="ml-check"><input type="checkbox" id="ml-imap-ssl" ${!preset || preset.imap_ssl ? "checked" : ""}> SSL/TLS</label>
          </div>
        </div>
        <div class="ml-srv">
          <div class="ml-srv-hd">发件 · SMTP</div>
          <label class="ml-field"><span>服务器地址</span>
            <input id="ml-smtp" placeholder="smtp.example.com" value="${preset && preset.smtp_host ? mlEsc(preset.smtp_host) : ""}">
          </label>
          <div class="ml-srv-row">
            <label class="ml-field"><span>端口</span>
              <input id="ml-smtp-port" inputmode="numeric" placeholder="留空按加密方式定" value="${preset && preset.smtp_port ? preset.smtp_port : ""}">
            </label>
          </div>
          <label class="ml-field"><span>加密方式</span>
            <select id="ml-smtp-mode">
              ${[
                ["auto", "自动（465 走 SSL，其它走 STARTTLS）"],
                ["ssl", "SSL 直连（465 这类）"],
                ["starttls", "STARTTLS（587 这类）"],
                ["none", "不加密（25 / 内网中继）"],
              ].map(([v, t]) => `<option value="${v}" ${((preset && preset.smtp_mode) || (preset && preset.smtp_ssl === false ? "none" : "auto")) === v ? "selected" : ""}>${t}</option>`).join("")}
            </select>
          </label>
          <div class="ml-srv-tip">465 选 SSL 直连；587 选 STARTTLS；25 或内网中继选不加密。拿不准就留「自动」</div>
        </div>
        <label class="ml-check ml-insecure"><input type="checkbox" id="ml-insecure" ${!preset || preset.insecure ? "checked" : ""}> 跳过证书校验（内网服务器 / 自签证书 / 用 IP 地址登录时必须勾）</label>
      </div>
      <label class="ml-check"><input type="checkbox" id="ml-remember" checked> 记住密码，下次不用再输</label>
      <button class="ml-btn primary wide" id="ml-login-btn" onclick="mlDoLogin()">登录</button>
      <div class="ml-hint ${okText ? "ok" : ""}" id="ml-hint">${mlEsc(errText || okText || "")}</div>
      ${saved}
    </div>
  </div>`;
  const pw = document.getElementById("ml-pwd");
  if (pw) {
    if (preset) pw.focus();
    else document.getElementById("ml-email").focus();
  }
}

function mlToggleAdv() {
  const box = document.getElementById("ml-adv");
  const arrow = document.getElementById("ml-adv-arrow");
  if (!box) return;
  const show = box.style.display === "none";
  box.style.display = show ? "block" : "none";
  if (arrow) arrow.classList.toggle("on", show);
}

function mlUseSaved(id) {
  ML.active = id;
  mlLoginView();
}

async function mlDoLogin() {
  if (ML.demo) return;
  const email = (document.getElementById("ml-email").value || "").trim();
  const pwd = document.getElementById("ml-pwd").value || "";
  const hint = document.getElementById("ml-hint");
  const btn = document.getElementById("ml-login-btn");
  if (!email) {
    hint.className = "ml-hint";
    hint.textContent = "请填邮箱账号";
    return;
  }
  if (!pwd) {
    hint.className = "ml-hint";
    hint.textContent = "请填密码（QQ / 163 这类要填客户端授权码）";
    return;
  }
  const imap = (document.getElementById("ml-imap").value || "").trim();
  const smtp = (document.getElementById("ml-smtp").value || "").trim();
  const imapSsl = document.getElementById("ml-imap-ssl").checked;
  const modeSel = document.getElementById("ml-smtp-mode");
  const smode = modeSel ? modeSel.value : "auto";
  const smtpSsl = smode !== "none";
  let ip = parseInt((document.getElementById("ml-imap-port").value || "").trim(), 10);
  let sp = parseInt((document.getElementById("ml-smtp-port").value || "").trim(), 10);
  // 端口框留空不拦人：按加密方式取默认端口，直接在提示里说清楚用了哪个
  const autoPort = [];
  if (imap && !(ip > 0)) {
    ip = imapSsl ? 993 : 143;
    autoPort.push("IMAP " + ip);
  }
  if (smtp && !(sp > 0)) {
    sp = smode === "none" ? 25 : smode === "starttls" ? 587 : 465;
    autoPort.push("SMTP " + sp);
  }
  // 端口串协议的拦截：25 / 465 / 587 是发件口，110 是 POP3；143 / 993 是收件口
  if (imap && ip > 0 && [25, 110, 465, 587].includes(ip)) {
    hint.className = "ml-hint";
    hint.textContent =
      "收件端口 " + ip + " 不对：25/465/587 是发件（SMTP）用的，110 是 POP3。" +
      "收件是 IMAP，一般填 993（勾 SSL/TLS）或 143（不勾），留空也行";
    return;
  }
  if (smtp && sp > 0 && [110, 143, 993].includes(sp)) {
    hint.className = "ml-hint";
    hint.textContent =
      "发件端口 " + sp + " 不对：110 是 POP3、143/993 是收件（IMAP）用的。" +
      "发件一般是 465（SSL 直连）、587（STARTTLS）或 25（不加密）";
    return;
  }
  const skip = document.getElementById("ml-skip-btn");
  btn.disabled = true;
  if (skip) skip.disabled = true;
  btn.textContent = "正在连服务器…";
  hint.className = "ml-hint busy";
  hint.textContent = "正在用 IMAP 登录校验，通常 1-5 秒" + (autoPort.length ? "（端口留空，按 " + autoPort.join("、") + "）" : "");

  const payload = {
    email,
    password: pwd,
    remember: document.getElementById("ml-remember").checked,
  };
  if (imap) payload.imap_host = imap;
  if (smtp) payload.smtp_host = smtp;
  if (ip > 0) payload.imap_port = ip;
  if (sp > 0) payload.smtp_port = sp;
  // 收件、发件各管各的加密方式
  payload.imap_ssl = imapSsl;
  payload.smtp_ssl = smtpSsl;
  payload.ssl = imapSsl;
  // 内网自签证书：跳过证书链与主机名校验
  const ins = document.getElementById("ml-insecure");
  payload.insecure = ins ? ins.checked : false;
  // 发件加密方式：auto / ssl / starttls / none
  payload.smtp_mode = smode;

  let r = null;
  try {
    r = await apiPost("/api/modules/mail/login", payload, { timeout: 60000 });
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (!r?.success) {
    btn.disabled = false;
    if (skip) skip.disabled = false;
    btn.textContent = "登录";
    hint.className = "ml-hint";
    hint.textContent = r?.message || "登录失败";
    return;
  }
  await mlRefreshAccounts();
  ML.active = (r.data && r.data.account && r.data.account.id) || ML.active;
  ML.folder = "INBOX";
  ML.items = [];
  ML.uid = 0;
  mlPaint();
  toast("已登录 " + email);
}

/* ---------------- 主界面 ---------------- */

// Resolve user-facing names to the exact server path (including modified UTF-7).
// Do not invent a mailbox or silently pick one of several matches.
function mlResolveFolderNames(text) {
  const folders = mlAllFolders();
  const names = [], errors = [];
  const entries = [...new Set(String(text).split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
  for (const input of entries) {
    let matches = folders.filter(f => f.name === input || mlFolderLabel(f.name) === input ||
      (input === '收件箱' && f.name.toUpperCase() === 'INBOX') ||
      (input.toUpperCase() === 'INBOX' && f.name.toUpperCase() === 'INBOX'));
    if (!matches.length && !/^inbox(?:[/.\\\\]|$)/i.test(input)) {
      matches = folders.filter(f => {
        const label = mlFolderLabel(f.name);
        const prefix = label.match(/^inbox([/.\\\\])/i);
        return prefix && label.slice(prefix[0].length) === input;
      });
    }
    if (!matches.length && (ML.displayFolders || []).some(n => n === input || mlFolderLabel(n) === input)) {
      matches = (ML.displayFolders || []).filter(n => n === input || mlFolderLabel(n) === input).map(name => ({name}));
    }
    if (matches.length === 1) names.push(matches[0].name);
    else if (matches.length) errors.push(`「${input}」匹配多个文件夹，请输入完整路径。`);
    else if (/[\r\n\x00*%]/.test(input)) errors.push(`「${input}」不能包含通配符或控制字符。`);
    else names.push(input); // The server verifies only this name (and its INBOX-prefixed form).
  }
  return {names: [...new Set(names)], errors};
}

async function mlFolderSettings() {
  const root = document.getElementById("ml-root");
  if (!root || root.querySelector(".ml-folder-settings")) return;
  const account = ML.active, demo = ML.demo;
  const dialog = document.createElement("dialog");
  dialog.className = "ml-folder-settings";
  dialog.setAttribute("aria-labelledby", "ml-folder-settings-title");
  root.append(dialog);
  dialog.addEventListener("close", () => { dialog.remove(); if (ML.livePending) mlDrainLiveUpdate(); }, {once:true});
  // Manual input is independent of mailbox enumeration. Save verifies only the entered paths.
  const current = (ML.displayFolders || []).map(n => n.toUpperCase() === 'INBOX' ? '收件箱' : mlFolderLabel(n)).join('\n');
  dialog.innerHTML = `
    <form>
      <h2 id="ml-folder-settings-title">显示文件夹</h2>
      <p>手工输入根文件夹名称，一行一个。将显示根目录、全部层级的子文件夹及各目录邮件；服务器目录带 INBOX 前缀时自动补齐。未指定时仅显示选择文件夹提示，不加载目录或邮件，不会移动或删除邮件。</p>
      ${ML.folderError ? `<p class="ml-hint" role="status">${mlEsc(ML.folderError)}</p>` : ""}
      <label class="ml-folder-settings-input" for="ml-folder-names"><span>要显示的文件夹</span>
        <textarea id="ml-folder-names" rows="7" placeholder="邮件同步测试&#10;111/邮件同步测试&#10;收件箱">${mlEsc(current)}</textarea></label>
      <p role="status" data-setting-result></p>
      <div class="ml-folder-settings-actions">
        <button type="button" class="ml-btn" data-clear>清空</button>
        <button type="button" class="ml-btn" data-cancel>取消</button>
        <button type="submit" class="ml-btn primary">保存</button>
      </div>
    </form>`;
  dialog.showModal();
  const input = dialog.querySelector('textarea');
  const out = dialog.querySelector('[data-setting-result]');
  const preview = () => {
    const result = mlResolveFolderNames(input.value);
    out.textContent = result.errors.length ? result.errors.join(' ') :
      result.names.length ? '保存时仅验证：' + result.names.map(mlFolderLabel).join('；') : '未指定文件夹，保存后将显示“请选择文件夹”提示。';
    return result;
  };
  input.oninput = preview;
  dialog.querySelector('[data-clear]').onclick = () => { input.value = ''; preview(); };
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  preview();
  dialog.querySelector('form').onsubmit = async e => {
    e.preventDefault();
    const run = dialog.querySelector('[type=submit]');
    if (run.disabled || account !== ML.active || demo !== ML.demo) return;
    const result = preview();
    if (result.errors.length) return;
    const names = result.names;
    run.disabled = true;
    try {
      let r;
      if (demo) { demo.displayFolders = names; r = {success:true,data:{display_folders:names}}; }
      else r = await apiPost('/api/modules/mail/folder-visibility', {account, folders:names});
      if (!r?.success) throw new Error(r?.message || '保存失败');
      if (!dialog.isConnected || account !== ML.active || demo !== ML.demo) return;
      ++ML.folderSeq; // A directory request begun before this save must not overwrite the new list.
      ML.displayFolders = Array.isArray(r.data?.display_folders) ? r.data.display_folders : null;
      ML.displayAccount = account;
      if (!demo) await mlRefreshFolders();
      mlEnsureVisibleFolder();
          dialog.close();
      mlRepaintTabs(); mlViewEmpty();
      mlStopAutoRefresh(); mlStartAutoRefresh();
      await mlLoad();
    } catch(error) { out.textContent = error.message || '保存失败，请重试'; }
    finally { run.disabled = false; }
  };
}

function mlSentPath() {
  const selectable = ML.folders.filter(f => f.selectable !== false);
  return selectable.find(f => f.role === 'sent')?.name || selectable.find(f => /^(sent|sent items|sent mail|已发送|已发送邮件)$/i.test(mlFolderLabel(f.name)))?.name || 'Sent';
}

// Configured folders are shown immediately as placeholders with a loading count while the folder tree request is in flight.
function mlPlaceholderFolders() {
  if (ML.demo) return [];
  const existing = new Set(ML.folders.map(f => f.name));
  return (Array.isArray(ML.displayFolders) ? ML.displayFolders : [])
    .filter(name => name && !existing.has(name))
    .map(name => ({name, count: null, countLoading: true, selectable: true, delimiter: "", depth: 0}));
}
// Display preferences are not permissions: only navigation/collect choices are filtered.
function mlAllFolders() {
  const folders = ML.demo ? [{name: "INBOX", count: ML.demo.inbox.length}, {name: "Sent", role: "sent", count: ML.demo.sent.length}] : [...ML.folders, ...mlPlaceholderFolders()];
  if (!folders.some(f => f.name.toUpperCase() === "INBOX")) folders.unshift({name: "INBOX"});
  return folders;
}
function mlIsFolderVisible(name) {
  if (!Array.isArray(ML.displayFolders) || !ML.displayFolders.length) return false;
  if (ML.displayFolders.includes(name)) return true;
  const folder = ML.folders.find(f => f.name === name);
  return !!folder && ML.displayFolders.includes(folder.root) && !!folder.delimiter && name.startsWith(folder.root + folder.delimiter);
}
function mlVisibleFolders() { return mlAllFolders().filter(f => mlIsFolderVisible(f.name)); }
function mlEnsureVisibleFolder() {
  const folders = mlVisibleFolders().filter(f => f.selectable !== false);
  const preferred = (Array.isArray(ML.displayFolders) ? ML.displayFolders : []).map(name => folders.find(f => f.name === name)).find(Boolean);
  const next = folders.some(f => f.name === ML.folder) ? ML.folder : (preferred?.name || folders[0]?.name || "");
  if (next === ML.folder) return false;
  ML.folder = next; ML.uid = 0; ML.items = []; ML.total = null;
  ML.q = ""; ML.hasMore = false; ML.loading = false;
  ++ML.loadSeq; ++ML.readSeq;
  const input = document.getElementById("ml-q"); if (input) input.value = "";
  return true;
}

function mlInboxHtml() {
  if (!mlIsFolderVisible("INBOX")) return "";
  const on = ML.folder === "INBOX";
  return `<button type="button" class="ml-tab ${on ? "on" : ""}"
      aria-current="${on ? "page" : "false"}" aria-controls="ml-list" onclick="mlPickFolder('INBOX')">收件箱</button>`;
}

// Decode IMAP modified UTF-7 for display only. All requests use the original path.
function mlFolderLabel(name) {
  return name.replace(/&([A-Za-z0-9+,]*)-/g, (raw, text) => {
    if (!text) return "&";
    try {
      const bytes = Uint8Array.from(atob(text.replace(/,/g, "/")), ch => ch.charCodeAt(0));
      return new TextDecoder("utf-16be", { fatal: true }).decode(bytes);
    } catch { return raw; }
  });
}

function mlFoldersHtml() {
  const notice = ML.folderError && ML.displayFolders?.length ? `<div class="ml-folder-title" role="status">${mlEsc(ML.folderError)}</div>` : "";
  const folders = mlVisibleFolders().sort((a,b) => a.name.localeCompare(b.name));
  const items = folders.filter(f => f.name.toUpperCase() !== "INBOX").map((f) => {
    const on = ML.folder === f.name;
    const title = mlEsc(mlFolderLabel(f.name));
    const depth = Math.max(0, Number(f.depth) || 0);
    const displayName = depth && f.delimiter ? f.name.split(f.delimiter).pop() : f.name;
    const label = f.role === "sent" ? "已发送" : mlEsc(mlFolderLabel(displayName));
    const indent = `padding-left:${10 + Math.min(depth,20)*16}px`;
    if (f.selectable === false) return `<div class="ml-folder-title" style="${indent}" title="${title}（仅用于组织子文件夹）">${label}（目录）</div>`;
    return `<button type="button" class="ml-folder-node ${on ? "on" : ""}" data-folder="${mlEsc(f.name)}" style="${indent}" data-depth="${depth}"
      aria-current="${on ? "page" : "false"}" aria-controls="ml-list" onclick="mlPickFolder(this.dataset.folder)" title="${title}">
      <span class="ml-folder-name">${label}</span>
      ${Number.isInteger(f.count) ? `<span class="ml-tab-badge" title="邮件总数：${f.count}" aria-label="邮件总数：${f.count}">${f.count}</span>` : (f.countLoading && !ML.folderError ? `<span class="ml-tab-badge is-loading" title="正在加载邮件数量" aria-label="正在加载邮件数量">加载中</span>` : "")}
    </button>`;
  }).join("");
  return items ? `<div class="ml-folder-section">${notice}${items}</div>` : notice;
}

function mlPaintFolderEmpty() {
  const unconfigured=!ML.displayFolders?.length;
  const main=document.querySelector('#ml-root .ml-main'),view=document.getElementById('ml-view');
  main?.classList.toggle('ml-no-folders',unconfigured);
  if(!view)return;
  if(unconfigured&&ML.view!=='compose'){
    if(!view.querySelector('.ml-folder-empty')){
      ++ML.readSeq;ML.uid=0;ML.readData=null;ML.view='none';
      view.innerHTML='<div class="ml-view-empty ml-folder-empty" role="status"><strong>请选择文件夹</strong><p>尚未设置要显示的文件夹，请先选择文件夹后查看邮件。</p><button type="button" class="ml-btn primary" data-open-folder-settings>选择文件夹</button></div>';
      view.querySelector('[data-open-folder-settings]').onclick=()=>mlFolderSettings();
    }
  }else if(!unconfigured&&view.querySelector('.ml-folder-empty'))view.replaceChildren();
}
function mlRepaintFolders() {
  const el = document.getElementById("ml-folder-tree");
  if (!el) return;
  const html = mlFoldersHtml();
  el.innerHTML = html;
  el.style.display = html ? "" : "none";
  const nav = el.closest('.ml-inbox-nav');
  if (nav) nav.style.display = mlVisibleFolders().length ? "" : "none";
  mlPaintFolderEmpty();
}

function mlRepaintTabs() {
  const el = document.getElementById("ml-tabs");
  if (el) {
    const focused = el.contains(document.activeElement) && document.activeElement.getAttribute("onclick");
    el.innerHTML = mlInboxHtml();
    if (focused) [...el.querySelectorAll("button")].find((button) => button.getAttribute("onclick") === focused)?.focus({ preventScroll: true });
  }
  mlRepaintFolders();
}

function mlShell() {
  mlEnsureVisibleFolder();
  const root = document.getElementById("ml-root");
  const mailbox = ML.demo ? "演示收件箱" : (mlAcc()?.email || "");
  root.innerHTML = `
  ${ML.demo ? '<div class="ml-demo-banner"><strong>测试环境</strong><span>仅使用模拟数据，不连接正式邮箱</span></div>' : ""}
  <div class="ml-bar">
    <span class="ml-acc" title="${mlEsc(mailbox)}">${mlEsc(mailbox)}</span>
    <span id="ml-live-status" role="status" style="font-size:12px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${mlEsc(ML.liveStatus)}</span>
    <input class="ml-search" id="ml-q" placeholder="搜主题、发件人、正文（回车）" value="${mlEsc(ML.q)}"
           onkeydown="if(event.key==='Enter'){event.preventDefault();mlSearch();}">
    <div class="ml-gap"></div>
    <button class="ml-btn" onclick="mlRefreshMailbox(this)">刷新</button>
    <button type="button" class="ml-btn" onclick="mlFolderSettings()">显示文件夹</button>
    <span id="ml-auto-collect-status" role="status" style="font-size:12px">A-A项目发货：等待新邮件自动归集</span><button type="button" class="ml-btn" onclick="mlAutoRetry().catch(e=>toast(e.message))">重试自动任务</button><button type="button" class="ml-btn" onclick="mlAutoCopyLog().catch(e=>toast(e.message))">复制自动 LOG</button>
    <button class="ml-btn" onclick="mlCollectOpen()">数据收集</button>
    <button class="ml-btn primary" onclick="mlCompose()">写信</button>
    <button class="ml-btn" onclick="mlLogout()">${ML.demo ? "返回登录" : "退出"}</button>
  </div>
  <div class="ml-main">
    <div class="ml-list-wrap">
      <nav class="ml-inbox-nav" aria-label="收件箱及全部文件夹">
        <div class="ml-tabs" id="ml-tabs">${mlInboxHtml()}</div>
        <div class="ml-folder-tree" id="ml-folder-tree" role="group" aria-label="收件箱下的文件夹"></div>
      </nav>
      <div class="ml-list" id="ml-list"><div id="ml-messages" class="ml-messages"></div></div>
    </div>
    <div class="ml-view" id="ml-view"></div>
  </div>`;
  mlRepaintFolders();
  mlViewEmpty();
  const listEl = document.getElementById("ml-list");
  if (listEl) listEl.addEventListener("scroll", mlOnScroll);
  mlStartAutoRefresh();
}

function mlViewEmpty() {
  ++ML.readSeq;
  const v = document.getElementById("ml-view");
  if (!v) return;
  v.innerHTML = ML.folder ? `<div class="ml-view-empty">左边选一封信看正文，<br>或者点右上角「写信」。</div>` : "";
  ML.view = "none";
  mlPaintFolderEmpty();
}

/* ---------------- 新邮件页面内弹框（不申请浏览器通知权限） ---------------- */
function mlNotifyNewMail(data) {
  if (!document.getElementById('ml-list') || !mlIsFolderVisible(data.folder)) return;
  if (ML.noticeAccount !== ML.active) { ML.noticeAccount = ML.active; ML.noticeSeen.clear(); }
  const items = (data.items || []).filter(it => {
    const key = JSON.stringify([ML.active,data.folder,data.uid_validity,it.uid]);
    if (!it.uid || ML.noticeSeen.has(key)) return false;
    ML.noticeSeen.add(key); return true;
  });
  if (!items.length) return;
  if (ML.noticeSeen.size > 5000) { for (const key of [...ML.noticeSeen].slice(0,1000)) ML.noticeSeen.delete(key); }
  const item = items[0], count = Math.max(items.length, Number(data.count)||0);
  const folder = mlFolderLabel(data.folder), account = ML.active;
  const title = count > 1 ? `收到 ${count} 封新邮件` : '收到新邮件';
  const body = `${mlShortFrom(item.from)} · ${item.subject || '（无主题）'}\n文件夹：${folder}`;
  let region = document.getElementById('ml-mail-notices');
  if (!region) {
    region = document.createElement('div'); region.id = 'ml-mail-notices';region.className='ml-mail-notices';
    region.setAttribute('aria-live','assertive'); document.getElementById('ml-root').append(region);
  }
  while (region.children.length >= 5) region.firstElementChild.remove();
  const card = document.createElement('section'); card.className='ml-mail-notice';card.setAttribute('role','alert');
  const heading=document.createElement('strong');heading.textContent=title;
  const text=document.createElement('p');text.textContent=body;
  const actions=document.createElement('div');const open=document.createElement('button'),close=document.createElement('button');
  open.type=close.type='button';open.className=close.className='ml-btn';open.textContent='查看邮件';close.textContent='关闭';
  const show=async()=>{
    if (account!==ML.active || !mlIsFolderVisible(data.folder)) {card.remove();return;}
    ML.folder=data.folder; ML.q='';ML.uid=0;
    const search=document.getElementById('ml-q');if(search)search.value='';
    mlRepaintTabs();await mlLoad();await mlOpen(item.uid);card.remove();
  };
  open.onclick=show;close.onclick=()=>card.remove();actions.append(open,close);card.append(heading,text,actions);region.append(card);
}

/* ---------------- IMAP IDLE → SSE 事件同步（没有邮件轮询计时器） ---------------- */
function mlPaintLiveStatus() {
  const el = document.getElementById('ml-live-status');
  if (el) { el.textContent = ML.liveStatus; el.title = ML.liveStatus; }
}
function mlStopAutoRefresh() {
  ML.liveSource?.close(); ML.liveSource = null; ML.liveAccount = '';
  ML.livePending = false; ML.liveStatus = ''; ML.liveStates = {};
  ++ML.autoEpoch;
}
function mlQueueLiveUpdate() {
  ML.livePending = true;
  if (!document.hidden) mlDrainLiveUpdate();
}
async function mlDrainLiveUpdate() {
  if (!ML.livePending || ML.autoBusy || ML.loading || ML.refreshing || document.hidden || document.querySelector('.ml-folder-settings[open],.ml-collect[open]')) return;
  ML.livePending = false;
  try { await mlAutoRefresh(); } catch { ML.liveStatus = '邮件事件已收到，同步失败，可手动重试'; mlPaintLiveStatus(); }
}
function mlStartAutoRefresh() {
  if (ML.demo || ML.autoDisabled || !ML.active || !ML.displayFolders?.length) { mlStopAutoRefresh(); mlPaintLiveStatus(); return; }
  if (ML.liveSource && ML.liveAccount === ML.active) return;
  mlStopAutoRefresh();
  const account = ML.active;
  const base = typeof API_BASE === 'string' ? API_BASE : '';
  const source = new EventSource(base + '/api/modules/mail/events?account=' + encodeURIComponent(account));
  ML.liveSource = source; ML.liveAccount = account; ML.liveStatus = '正在连接邮件推送…'; mlPaintLiveStatus();
  source.onmessage = event => {
    if (source !== ML.liveSource || account !== ML.active) return;
    let data; try { data = JSON.parse(event.data); } catch { return; }
    if (data.type === 'fatal') { source.close(); ML.liveSource = null; ML.liveStatus = data.message || '邮箱未登录'; mlPaintLiveStatus(); return; }
    if (data.type === 'reset') { source.close(); ML.liveSource = null; mlStartAutoRefresh(); mlQueueLiveUpdate(); return; }
    if (data.type === 'snapshot') { ML.liveStates = {}; for (const state of data.states || []) ML.liveStates[state.folder || ''] = state; mlQueueLiveUpdate(); }
    if (data.type === 'status' && data.state) ML.liveStates[data.state.folder || ''] = data.state;
    const states = Object.values(ML.liveStates);
    const errors = states.filter(s => ['error','reconnecting'].includes(s.status));
    const watched = states.filter(s => s.status === 'watching').length;
    ML.liveStatus = errors.length ? errors.map(s => s.message).join('；') : watched ? `邮件推送已连接 · ${watched} 个文件夹` : '正在连接邮件推送…';
    mlPaintLiveStatus();
    if (data.type === 'new-mail') { if(typeof mlAutoOnNewMail==='function')mlAutoOnNewMail(account,data);mlNotifyNewMail(data); mlQueueLiveUpdate(); }
    if (data.type === 'change') mlQueueLiveUpdate();
  };
  source.onerror = () => { if (source === ML.liveSource) { ML.liveStatus = '邮件推送连接中断，正在重连…'; mlPaintLiveStatus(); } };
}
function mlUpdateFolderCount(name, data, query = ML.q) {
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  // SEARCH ALL runs after EXAMINE and reflects the same snapshot as the list.
  // EXAMINE/STATUS may lag (e.g. 3) while SEARCH already returns 6 UIDs.
  // A filtered search is not the mailbox total; it is only a lower bound.
  let n = !query && valid(data.total) ? data.total : (valid(data.folder_total) ? data.folder_total : null);
  if (query && n !== null && valid(data.total)) n = Math.max(n, data.total);
  const folder = ML.folders.find(f => f.name === name);
  if (folder && n !== null) {
    folder.count = n;
    ML.folderCountRevisions.set(name, (ML.folderCountRevisions.get(name) || 0) + 1);
  }
}
async function mlAutoRefresh() {
  const list = document.getElementById('ml-list');
  const messages = document.getElementById('ml-messages');
  if (!list || !messages || ML.demo || document.hidden || ML.autoBusy || ML.loading || ML.refreshing || !ML.displayFolders?.length || document.querySelector('.ml-folder-settings[open],.ml-collect[open]')) return;
  ML.autoBusy = true;
  const account = ML.active, folder = ML.folder, q = ML.q, seq = ML.loadSeq, epoch = ML.autoEpoch;
  const oldTotal = ML.total, loaded = ML.items.length, oldPages = ML.page;
  const current = () => list.isConnected && messages.isConnected && account === ML.active && folder === ML.folder && q === ML.q && seq === ML.loadSeq && epoch === ML.autoEpoch && !ML.demo && !ML.refreshing;
  try {
    await mlRefreshFolders();
    if (!current()) {
      if (list.isConnected && account === ML.active && q === ML.q && epoch === ML.autoEpoch && !ML.refreshing && !ML.demo && folder !== ML.folder) {
        mlRepaintTabs(); mlViewEmpty(); await mlLoad();
      }
      return;
    }
    // Commit the selected-folder count together with the refreshed list, never
    // briefly paint an older STATUS count over the currently displayed snapshot.
    if (!ML.folder) { mlRepaintTabs(); return; }
    const items = []; let total = null, countData = null, hasMore = false, pages = Math.max(1,oldPages);
    for (let page = 1; page <= pages; page++) {
      const r = await apiGet(mlListUrl((page-1)*ML.pageSize), {cache:'no-store'});
      if (!current()) return;
      if (!r?.success) return; // Keep existing list and reading/draft view on transient failures.
      const data = r.data || {};
      if (page === 1) {
        total = data.total ?? null;
        const added = Number.isInteger(total) && Number.isInteger(oldTotal) ? Math.max(0,total-oldTotal) : 0;
        pages = Math.max(pages,Math.ceil((loaded+added)/ML.pageSize));
        countData = data;
      }
      items.push(...(data.items || [])); hasMore = !!data.has_more;
      if (!hasMore) { pages = page; break; }
    }
    if (!current()) return;
    const unique = [...new Map(items.map(it=>[it.uid,it])).values()].sort((a,b)=>b.uid-a.uid);
    // Retain the Seen state of the message currently being read during event synchronization.
    if (ML.view === 'read') { const selected = unique.find(it=>it.uid === ML.uid); if (selected) selected.seen = true; }
    const changed = JSON.stringify(unique) !== JSON.stringify(ML.items);
    const oldScroll = list.scrollTop;
    const anchor = oldScroll > 0 ? [...messages.querySelectorAll('.ml-item')].find(el=>el.offsetTop+el.offsetHeight>=oldScroll) : null;
    const anchorUid = anchor?.dataset.uid, anchorOffset = anchor ? anchor.offsetTop-oldScroll : 0;
    ML.items = unique; ML.total = total; ML.hasMore = hasMore; ML.page = pages;
    if (countData) mlUpdateFolderCount(folder, countData, q);
    if (changed) {
      mlRenderList();
      const target = anchorUid && [...messages.querySelectorAll('.ml-item')].find(el=>el.dataset.uid===anchorUid);
      list.scrollTop = oldScroll === 0 ? 0 : (target ? target.offsetTop-anchorOffset : oldScroll);
    }
    mlPaintScrollStatus(); mlRepaintTabs();
    // Do not clear the opened body, selected mail, draft or search on background refresh.
  } finally { ML.autoBusy = false; if (ML.livePending) queueMicrotask(mlDrainLiveUpdate); }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && !ML.autoDisabled) mlDrainLiveUpdate(); });
window.addEventListener('focus', () => { if (!ML.autoDisabled) mlDrainLiveUpdate(); });

async function mlRefreshMailbox(button) {
  if (ML.refreshing) return;
  ML.refreshing = true;
  ++ML.loadSeq; // Discard a background snapshot started before this manual refresh.
  button.disabled = true;
  const label = button.textContent;
  button.textContent = "正在刷新文件夹…";
  const account = ML.active, demo = ML.demo, folder = ML.folder;
  try {
    await mlRefreshFolders();
    if (!button.isConnected || account !== ML.active || demo !== ML.demo) return;
    if (folder !== ML.folder) { ML.uid = 0; mlViewEmpty(); }
    mlRepaintTabs();
      await mlLoad();
  } finally { ML.refreshing = false; button.disabled = false; button.textContent = label; if (ML.livePending) mlDrainLiveUpdate(); }
}

function mlPickFolder(f) {
  if (!mlIsFolderVisible(f) || !mlAllFolders().some(item => item.name === f && item.selectable !== false)) return;
  if (ML.folder === f) return;
  ML.folder = f;
  ML.q = "";
  const search = document.getElementById("ml-q");
  if (search) search.value = "";
  ML.uid = 0;
  ML.items = [];
  mlRepaintTabs();
  mlViewEmpty();
  return mlLoad();
}

function mlSearch() {
  const box = document.getElementById("ml-q");
  ML.q = box ? box.value.trim() : "";
  ML.uid = 0;
  mlViewEmpty();
  mlLoad();
}

function mlListUrl(offset) {
  return "/api/modules/mail/list?folder=" + encodeURIComponent(ML.folder) +
    "&offset=" + offset +
    "&limit=" + ML.pageSize +
    "&q=" + encodeURIComponent(ML.q);
}

async function mlLoad(page) {
  const list = document.getElementById("ml-list");
  const messages = document.getElementById("ml-messages");
  if (!list || !messages) return;
  mlEnsureVisibleFolder();
  if (!ML.folder) {
    ++ML.loadSeq; ML.loading = false; ML.items = []; ML.total = null; ML.hasMore = false;
    messages.innerHTML = "";
    messages.removeAttribute("aria-busy");
    mlViewEmpty();
    return;
  }
  page = page || 1;
  const append = page > 1;
  const seq = ++ML.loadSeq;
  const account = ML.active, folder = ML.folder, query = ML.q;

  if (!append) {
    ML.page = 1;
    ML.total = null;
    ML.hasMore = false;
    ML.items = [];
    messages.innerHTML = '<div class="ml-empty" role="status">正在收取…</div>';
    list.scrollTop = 0;
  }
  ML.loading = true;
  messages.setAttribute("aria-busy", "true");

  let r;
  try {
    r = ML.demo ? mlDemoList(page) : await apiGet(mlListUrl((page - 1) * ML.pageSize), {cache:"no-store"});
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (seq !== ML.loadSeq || !messages.isConnected || account !== ML.active || folder !== ML.folder || query !== ML.q) return;
  ML.loading = false;
  messages.removeAttribute("aria-busy");
  if (!r || !r.success) {
    const message = r?.message || "收取失败";
    if (ML.items.length) {
      toast(message);
    } else {
      messages.innerHTML = `<div class="ml-empty">${mlEsc(message)} <button type="button" class="ml-btn" onclick="mlLoad()">重试</button></div>`;
    }
    return;
  }
  const data = r.data || {};
  const items = data.items || [];
  if (append) {
    const loaded = new Set(ML.items.map((it) => it.uid));
    const added = items.filter((it) => !loaded.has(it.uid));
    ML.items.push(...added);
    mlAppendItems(added);
  } else {
    ML.items = items;
  }
  ML.page = page;
  if (data.total != null) ML.total = data.total;
  mlUpdateFolderCount(folder, data, query);
  ML.hasMore = !!data.has_more;
  if (ML.uid && !ML.items.some((it) => it.uid === ML.uid)) {
    ML.uid = 0;
    if (ML.view === "read") mlViewEmpty();
  }
  if (!append) mlRenderList();
  mlPaintScrollStatus();
  mlRepaintTabs();
  if (ML.livePending) queueMicrotask(mlDrainLiveUpdate);
}

function mlAppendItems(items) {
  const messages = document.getElementById("ml-messages");
  if (!messages || !items.length) return;
  const status = messages.querySelector("#ml-scroll-status");
  const html = items.map(mlItemHtml).join("");
  if (status) status.insertAdjacentHTML("beforebegin", html);
  else messages.insertAdjacentHTML("beforeend", html);
}

function mlPaintScrollStatus() {
  const messages = document.getElementById("ml-messages");
  if (!messages) return;
  let status = document.getElementById("ml-scroll-status");
  if (!ML.items.length) {
    if (status) status.remove();
    return;
  }
  if (!status) {
    messages.insertAdjacentHTML("beforeend", '<div id="ml-scroll-status" class="ml-scroll-status" role="status"></div>');
    status = document.getElementById("ml-scroll-status");
  }
  if (ML.loading) {
    status.textContent = "正在加载更多…";
  } else if (ML.hasMore) {
    status.textContent = "下滑加载更多";
  } else {
    status.textContent = "已加载全部 " + ML.items.length + " 封";
  }
}

function mlOnScroll() {
  const list = document.getElementById("ml-list");
  if (!list || ML.loading || !ML.hasMore) return;
  if (list.scrollTop + list.clientHeight >= list.scrollHeight - 80) {
    mlLoad(ML.page + 1);
  }
}

function mlItemHtml(it) {
  return `
    <button type="button" class="ml-item ${it.seen ? "" : "unread"} ${it.uid === ML.uid ? "on" : ""}" data-uid="${it.uid}" onclick="mlOpen(${it.uid})"
      aria-current="${it.uid === ML.uid}">
      ${it.seen ? "" : '<i class="ml-dot" aria-hidden="true"></i>'}
      <span class="ml-item-hd">
        <span class="ml-item-from">${mlEsc(mlShortFrom(it.from))}</span>
        <span class="ml-item-time">${mlEsc(it.time || "")}</span>
      </span>
      <span class="ml-item-sub">${mlEsc(it.subject || "（无主题）")}</span>
    </button>`;
}

function mlRenderList() {
  const messages = document.getElementById("ml-messages");
  if (!messages) return;
  if (!ML.items.length) {
    messages.innerHTML = `<div class="ml-empty">${ML.q ? "没搜到匹配的邮件" : "这个文件夹里没有邮件"}</div>`;
    return;
  }
  messages.innerHTML = ML.items.map(mlItemHtml).join("");
}

// 只更新选中 / 未读状态，不重建整个列表（翻页后保持滚动位置）
function mlSyncItemState() {
  const list = document.getElementById("ml-list");
  if (!list) return;
  const byUid = new Map(ML.items.map((item) => [item.uid, item]));
  list.querySelectorAll(".ml-item").forEach((el) => {
    const uid = parseInt(el.dataset.uid, 10);
    const it = byUid.get(uid);
    if (!it) return;
    const selected = it.uid === ML.uid;
    el.classList.toggle("on", selected);
    el.setAttribute("aria-current", String(selected));
    el.classList.toggle("unread", !it.seen);
    const dot = el.querySelector(".ml-dot");
    if (it.seen && dot) dot.remove();
  });
}

function mlShortFrom(from) {
  const s = (from || "").trim();
  if (!s) return "（未知发件人）";
  const m = s.match(/^(.+?)\s*<[^>]+>$/);
  if (m) return m[1].replace(/^"|"$/g, "");
  return s;
}

async function mlOpen(uid) {
  if (!ML.folder || !mlIsFolderVisible(ML.folder)) return;
  const seq = ++ML.readSeq;
  ML.readData=null;
  ML.uid = uid;
  ML.view = "read";
  mlSyncItemState();
  const v = document.getElementById("ml-view");
  if (v) v.innerHTML = '<div class="ml-view-empty">正在打开…</div>';
  let r = null;
  try {
    if (ML.demo) {
      const mail = ML.items.find((item) => item.uid === uid);
      r = mail ? { success: true, data: mail } : { success: false, message: "未找到演示邮件" };
    } else {
      r = await apiGet("/api/modules/mail/read?uid=" + uid + "&folder=" + encodeURIComponent(ML.folder));
    }
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (seq !== ML.readSeq || !v?.isConnected || ML.view !== "read") return;
  if (!r || !r.success) {
    v.innerHTML = `<div class="ml-view-empty">${mlEsc(r?.message || "打开失败")}</div>`;
    return;
  }
  const it = ML.items.find((x) => x.uid === uid);
  if (it && !it.seen) {
    it.seen = true;
    mlSyncItemState();
  }
  mlRenderRead(r.data);
}

function mlDownloadAtt(uid, idx) {
  const mail = ML.readData?.uid === uid ? ML.readData : ML.items.find((m) => m.uid === uid)
    || (ML.demo && ML.demo.inbox.find((m) => m.uid === uid));
  const a = mail && mail.attachments && mail.attachments[idx];
  if (!a) return;
  if (a.url) { window.open(a.url, "_blank"); return; }
  let bytes = a.data;
  if (!bytes && a.fields && a.rows) bytes = mlBuildXlsx(a.fields, a.rows);
  if (!bytes) { toast("该附件暂不支持下载"); return; }
  const blob = new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const el = document.createElement("a");
  el.href = url;
  el.download = a.name;
  document.body.appendChild(el);
  el.click();
  el.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function mlRenderRead(d) {
  const v = document.getElementById("ml-view");
  if (!v) return;
  ML.readData=d;
  const atts = (d.attachments || [])
    .map((a, i) => {
      if(a.url) {
        const href=a.url.startsWith('/api/')?(typeof API_BASE==='string'?API_BASE:'')+a.url:a.url;
        if(/^(?:https?:\/\/|\/api\/)/i.test(href))return `<a class="ml-att-item" href="${mlEsc(href)}" download="${mlEsc(a.name)}" title="点击下载原始附件"><span class="ml-att-name">📎 ${mlEsc(a.name)}</span><span class="ml-att-meta">${mlSize(a.size)} · 下载</span></a>`;
      }
      if (a.data || (a.fields && a.rows)) {
        return `<a href="#" class="ml-att-item" onclick="event.preventDefault();mlDownloadAtt(${d.uid}, ${i})" download="${mlEsc(a.name)}">
          <span class="ml-att-name">📎 ${mlEsc(a.name)}</span>
          <span class="ml-att-meta">${mlSize(a.size)} · 下载</span>
        </a>`;
      }
      return `<span class="ml-att-plain">${mlEsc(a.name)} · ${mlSize(a.size)}</span>`;
    })
    .join("");
  const hasHtml = !!(d.html && d.html.trim());
  v.innerHTML = `
  <div class="ml-read">
    <div class="ml-read-hd">
      <div class="ml-read-sub">${mlEsc(d.subject || "（无主题）")}</div>
      <div class="ml-read-meta">
        <span>发件人 <b>${mlEsc(d.from || "-")}</b></span>
        <span>收件人 <b>${mlEsc(d.to || "-")}</b></span>
        <span>${mlEsc(d.date || "")}</span>
        <span style="margin-left:auto;display:flex;gap:8px">
          <button class="ml-btn" onclick="mlCompose(${mlEsc(JSON.stringify({ to: d.from || "", subject: d.subject || "" }))})">回复</button>
        </span>
      </div>
    </div>
    <div class="ml-read-body" id="ml-read-body">
      ${hasHtml ? '<iframe id="ml-frame" sandbox="allow-same-origin"></iframe>' : `<pre>${mlEsc(d.text || "（这封信没有正文）")}</pre>`}
      ${atts ? `<div class="ml-att">附件 ${atts}</div>` : ""}
    </div>
  </div>`;

  if (hasHtml) {
    const f = document.getElementById("ml-frame");
    f.srcdoc =
      '<!doctype html><meta charset="utf-8"><base target="_blank">' +
      '<style>html,body{margin:0}body{font:13px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2937;word-break:break-word}img{max-width:100%!important;height:auto!important}table{max-width:100%}</style>' +
      d.html;
    f.onload = () => {
      try {
        const h = f.contentDocument.documentElement.scrollHeight;
        f.style.height = Math.max(320, h + 10) + "px";
      } catch (e) {
        f.style.height = "560px";
      }
    };
  }
}

/* ---------- 最小 xlsx 生成（OOXML，store 打包，无第三方库） ---------- */
const ML_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xEDB88320 ^ (c >>> 1)) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function mlCrc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = ML_CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function mlUtf8(s) { return new TextEncoder().encode(String(s == null ? "" : s)); }
function mlXmlEsc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[ch]);
}
function mlColLetter(n) {
  let s = "";
  let x = n + 1;
  while (x > 0) { const m = (x - 1) % 26; s = String.fromCharCode(65 + m) + s; x = Math.floor((x - 1) / 26); }
  return s;
}
function mlSheetXml(headers, rows) {
  const lines = [headers, ...rows].map((row, ri) => {
    const cells = row.map((v, ci) => {
      const ref = mlColLetter(ci) + (ri + 1);
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${mlXmlEsc(v)}</t></is></c>`;
    }).join("");
    return `<row r="${ri + 1}">${cells}</row>`;
  });
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${lines.join("")}</sheetData></worksheet>`;
}
function mlZipStore(files) {
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameBytes = mlUtf8(f.name), data = f.data, crc = mlCrc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true); lv.setUint16(10, 0, true); lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true); lv.setUint32(18, data.length, true); lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true); lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    chunks.push(local, data);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true); cv.setUint16(10, 0, true); cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true); cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true); cv.setUint16(30, 0, true); cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true); cv.setUint16(36, 0, true); cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);
    offset += local.length + data.length;
  }
  const cdStart = offset;
  let cdSize = 0;
  for (const cd of central) { chunks.push(cd); cdSize += cd.length; }
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true); ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, cdStart, true); ev.setUint16(20, 0, true);
  chunks.push(eocd);
  const total = chunks.reduce((a, c) => a + c.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}
function mlBuildXlsx(headers, rows) {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  return mlZipStore([
    { name: "[Content_Types].xml", data: mlUtf8(contentTypes) },
    { name: "_rels/.rels", data: mlUtf8(rootRels) },
    { name: "xl/workbook.xml", data: mlUtf8(workbook) },
    { name: "xl/_rels/workbook.xml.rels", data: mlUtf8(wbRels) },
    { name: "xl/worksheets/sheet1.xml", data: mlUtf8(mlSheetXml(headers, rows)) },
  ]);
}

const ML_COLLECT_CACHE_DB='platform-mail-collect-cache',ML_COLLECT_CACHE_STORE='reports',ML_COLLECT_CACHE_VERSION='v1';
function mlCollectCacheKey(account,project){return JSON.stringify([ML_COLLECT_CACHE_VERSION,String(account||''),project]);}
function mlCollectCacheRoots(roots){return [...new Set((roots||[]).map(String))].sort();}
function mlCollectCacheValid(project,data){
  if(!data||typeof data!=='object'||data.issue_count>0||!Array.isArray(data.sources))return false;
  if(project==='lingyun')return Array.isArray(data.lingyun?.fields)&&Array.isArray(data.lingyun?.rows);
  if(project==='shipping_sn')return ['sn','shipping'].every(k=>Array.isArray(data[k]?.fields)&&Array.isArray(data[k]?.rows));
  return Array.isArray(data.logistics?.fields)&&Array.isArray(data.logistics?.rows);
}
function mlCollectCacheOpen(){
  return new Promise((resolve,reject)=>{
    if(typeof indexedDB==='undefined')return reject(Error('当前浏览器不支持本地缓存'));
    let req;
    try{req=indexedDB.open(ML_COLLECT_CACHE_DB,1);}catch(e){return reject(e);}
    req.onupgradeneeded=()=>{const db=req.result;if(!db.objectStoreNames.contains(ML_COLLECT_CACHE_STORE))db.createObjectStore(ML_COLLECT_CACHE_STORE);};
    req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error||Error('无法打开本地缓存'));
  });
}
function mlCollectCacheWait(task,label){
  return new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error(label+'超时（15秒），未确认本地缓存操作完成')),15000);Promise.resolve().then(task).then(v=>{clearTimeout(timer);resolve(v);},e=>{clearTimeout(timer);reject(e);});});
}
async function mlCollectCacheGet(key){
  const db=await mlCollectCacheWait(()=>mlCollectCacheOpen(),'打开面板缓存');
  try{return await mlCollectCacheWait(()=>new Promise((resolve,reject)=>{
    const tx=db.transaction(ML_COLLECT_CACHE_STORE,'readonly'),req=tx.objectStore(ML_COLLECT_CACHE_STORE).get(key);
    req.onsuccess=()=>resolve(req.result??null);req.onerror=()=>reject(req.error||Error('读取本地缓存失败'));
  }),'读取面板缓存');}finally{db.close();}
}
async function mlCollectCachePut(key,value){
  const db=await mlCollectCacheWait(()=>mlCollectCacheOpen(),'打开面板缓存');
  try{await mlCollectCacheWait(()=>new Promise((resolve,reject)=>{
    const tx=db.transaction(ML_COLLECT_CACHE_STORE,'readwrite'),req=tx.objectStore(ML_COLLECT_CACHE_STORE).put(value,key);
    req.onerror=()=>reject(req.error||Error('写入本地缓存失败'));tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error||Error('写入本地缓存失败'));tx.onabort=()=>reject(tx.error||Error('写入本地缓存被中止'));
  }),'保存面板缓存');}finally{db.close();}
}
async function mlCollectCacheDelete(key){
  const db=await mlCollectCacheOpen();
  try{await new Promise((resolve,reject)=>{
    const tx=db.transaction(ML_COLLECT_CACHE_STORE,'readwrite'),req=tx.objectStore(ML_COLLECT_CACHE_STORE).delete(key);
    req.onerror=()=>reject(req.error||Error('清除本地缓存失败'));tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error||Error('清除本地缓存失败'));
  });}finally{db.close();}
}

function mlNormalizeTimeRange(range){
  const from=String(range?.from||'').trim(),to=String(range?.to||'').trim();
  if(from&&!/^\d{4}-\d{2}-\d{2}$/.test(from))throw Error('开始日期格式无效');
  if(to&&!/^\d{4}-\d{2}-\d{2}$/.test(to))throw Error('结束日期格式无效');
  if(from&&to&&from>to)throw Error('开始日期不能晚于结束日期');
  return from||to?{from,to}:null;
}
function mlTimeRangeKey(range){const r=range?.from||range?.to?range:null;return JSON.stringify([r?.from||'',r?.to||'']);}
function mlTimeRangeText(range){return range?.from&&range?.to?range.from+' 至 '+range.to:range?.from?'自 '+range.from+' 起':range?.to?'截至 '+range.to:'';}
function mlMailDateKey(value){
  const text=String(value??'').trim();if(!text)return '';
  if(/^\d{4}-\d{2}-\d{2}/.test(text))return text.slice(0,10);
  const ms=Date.parse(text);if(Number.isNaN(ms))return '';
  const d=new Date(ms),p=n=>String(n).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate());
}
function mlMailInTimeRange(value,range){
  if(!range?.from&&!range?.to)return true;
  const day=mlMailDateKey(value);if(!day)return false;
  return (!range.from||day>=range.from)&&(!range.to||day<=range.to);
}
function mlFilterReportByTime(report,tableKeys,project,rawRange){
  const range=mlNormalizeTimeRange(rawRange);if(!range)return report;
  let out=report;for(const key of Array.isArray(tableKeys)?tableKeys:[tableKeys]){const table=out[key];if(!table||!Array.isArray(table.rows))continue;out={...out,[key]:{...table,rows:table.rows.filter(row=>mlMailInTimeRange(out.sources?.[row.source]?.sent_at,range))}};}
  return {...out,time_filters:{...(out.time_filters||{}),[project]:range}};
}
function mlCollectFolderPreferenceKey(account,project){return JSON.stringify(['mail-collect-folders-v1',String(account||''),project]);}
function mlReadCollectFolderPreference(account,project){
  const raw=localStorage.getItem(mlCollectFolderPreferenceKey(account,project));if(raw===null)return null;
  let roots;try{roots=JSON.parse(raw);}catch{throw Error('文件夹设置无法解析，请重新选择');}
  if(!Array.isArray(roots)||roots.some(r=>typeof r!=='string'||!r))throw Error('文件夹设置无效，请重新选择');
  return [...new Set(roots)];
}
function mlSaveCollectFolderPreference(account,project,roots){
  if(!['shipping_sn','lingyun','logistics'].includes(project)||!Array.isArray(roots)||roots.some(r=>typeof r!=='string'||!r))throw Error('文件夹设置参数无效');
  localStorage.setItem(mlCollectFolderPreferenceKey(account,project),JSON.stringify([...new Set(roots)]));
}
function mlCollectFolderSelection(account,project,currentFolder,available){
  const saved=mlReadCollectFolderPreference(account,project);if(saved!==null)return saved;
  const initial=project==='shipping_sn'&&available.some(f=>f.name===currentFolder)?[currentFolder]:[];
  mlSaveCollectFolderPreference(account,project,initial);return initial;
}
function mlColumnOrderKey(account,key){return JSON.stringify(['mail-column-order-v1',String(account||''),key]);}
function mlCollectColumns(fields,key,account=ML.active){
  const seen=new Map(),all=(fields||[]).map((name,index)=>{const label=String(name??''),n=(seen.get(label)||0)+1;seen.set(label,n);return {id:JSON.stringify(['field',label,n]),index,label};});
  if(key!=='lingyun')all.unshift({id:'source',index:-1,label:'来源'});
  let saved;try{saved=JSON.parse(localStorage.getItem(mlColumnOrderKey(account,key))||'null');}catch{}
  if(!Array.isArray(saved))return all;
  const byId=new Map(all.map(c=>[c.id,c])),out=[];for(const id of saved){if(byId.has(id)){out.push(byId.get(id));byId.delete(id);}}return out.concat([...byId.values()]);
}
function mlMoveCollectColumn(fields,key,account,from,to,after=false){
  const columns=mlCollectColumns(fields,key,account),item=columns.find(c=>c.id===from);if(!item||from===to||!columns.some(c=>c.id===to))return false;
  const next=columns.filter(c=>c.id!==from),at=next.findIndex(c=>c.id===to);next.splice(at+(after?1:0),0,item);
  localStorage.setItem(mlColumnOrderKey(account,key),JSON.stringify(next.map(c=>c.id)));return true;
}
function mlDraggableHeader(column){return '<th scope="col" draggable="true" tabindex="0" class="ml-column-draggable" data-column-id="'+mlEsc(column.id)+'" title="拖拽调整列顺序；也可按Alt+左右方向键移动">'+mlEsc(column.label)+'<span aria-hidden="true" class="ml-column-grip">⋮⋮</span></th>';}
function mlBindCollectColumnDrag(grid,fields,key,account,canMove,repaint,onError){
  let moving=null;const clear=()=>{grid.querySelectorAll('[data-column-id]').forEach(h=>h.classList.remove('ml-column-drop-before','ml-column-drop-after','ml-column-dragging'));};
  grid.querySelectorAll('[data-column-id]').forEach(header=>{
    header.ondragstart=e=>{if(!canMove()){e.preventDefault();return;}moving=header.dataset.columnId;header.classList.add('ml-column-dragging');if(e.dataTransfer){e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('text/plain',moving);}};
    header.ondragover=e=>{if(!moving||!canMove())return;e.preventDefault();clear();const box=header.getBoundingClientRect(),after=e.clientX>box.left+box.width/2;header.classList.add(after?'ml-column-drop-after':'ml-column-drop-before');if(e.dataTransfer)e.dataTransfer.dropEffect='move';};
    header.ondrop=e=>{if(!moving||!canMove())return;e.preventDefault();const box=header.getBoundingClientRect(),after=e.clientX>box.left+box.width/2;try{if(mlMoveCollectColumn(fields,key,account,moving,header.dataset.columnId,after))repaint();}catch(err){onError(err);}finally{moving=null;clear();}};
    header.ondragend=()=>{moving=null;clear();};
    header.onkeydown=e=>{if(!e.altKey||!['ArrowLeft','ArrowRight'].includes(e.key)||!canMove())return;e.preventDefault();const columns=mlCollectColumns(fields,key,account),at=columns.findIndex(c=>c.id===header.dataset.columnId),next=at+(e.key==='ArrowRight'?1:-1);if(next<0||next>=columns.length)return;try{if(mlMoveCollectColumn(fields,key,account,columns[at].id,columns[next].id,next>at)){repaint();[...grid.querySelectorAll('[data-column-id]')].find(h=>h.dataset.columnId===columns[at].id)?.focus();}}catch(err){onError(err);}};
  });
}
function mlPanelExcelData(report,key){
  if(key==='sn')report=mlNormalizeSnShipDates(report);
  if(key==='shipping')report=mlNormalizeShippingOrderDates(report);
  const table=report?.[key];
  if(!table?.fields?.length||!table.rows?.length)throw Error('当前面板没有可导出的数据，请先执行归集');
  const used=new Set(),labels=table.fields.map((name,i)=>{let label=String(name||'未命名列 '+(i+1)).trim(),n=1,base=label;while(used.has(label))label=base+'（'+(++n)+'）';used.add(label);return label;});
  const columns=mlCollectColumns(table.fields,key),headers=columns.map(c=>c.index<0?'来源':labels[c.index]);
  const rows=table.rows.map(row=>{const s=report.sources?.[row.source]||{},values=new Map(row.cells),source=[s.folder?mlFolderLabel(s.folder):'',s.subject||'',s.sent_at||'',s.file||'',s.sheet||'',row.line?'第'+row.line+'行':''].filter(Boolean).join(' · ');return columns.map(c=>c.index<0?source:String(values.get(c.index)??''));});
  if(headers.length>16384||rows.length>1048575)throw Error('当前面板超过Excel单个Sheet容量，未截断导出');
  for(const row of [headers,...rows])for(const value of row){if(value.length>32767)throw Error('字段超过Excel单元格长度，未截断导出');if(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(value))throw Error('字段含Excel不支持的控制字符，未导出');}
  return {headers,rows};
}
function mlPanelWorkbook(report,key){
  if(key==='lingyun')return mlLingyunWorkbook(report);
  if(!['sn','shipping','logistics'].includes(key))throw Error('未知导出面板');
  const {headers,rows}=mlPanelExcelData(report,key);return mlBuildXlsx(headers,rows);
}
function mlDownloadPanelExcel(report,key,demo=false,retained=false){
  const titles={sn:'SN汇总表',shipping:'发货清单总表',logistics:'跨越物流截图',lingyun:'凌云商务'},title=titles[key];
  if(!title)throw Error('未知导出面板');
  const bytes=mlPanelWorkbook(report,key),name=(demo?'模拟_':'')+title+(retained?'_保留的上次结果':report.issue_count?'_部分数据':'')+(key==='lingyun'&&report.metadata_missing?'_收件抄送信息不完整':'')+'.xlsx';
  const url=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  const link=document.createElement('a');link.href=url;link.download=name;link.style.display='none';document.body.append(link);
  try{link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);}
  return name;
}
function mlDownloadLingyunExcel(report,demo=false,retained=false){return mlDownloadPanelExcel(report,'lingyun',demo,retained);}

function mlLingyunWorkbook(report) {
  const table=report?.lingyun;
  if(!table?.rows?.length)throw Error('没有可导出的凌云商务数据，请先执行归集');
  const fields=['收件人','抄送人','主题','送货机房'];
  if(table.fields?.join('|')!==fields.join('|'))throw Error('凌云商务字段不完整，请更新页面并重新归集');
  if(table.rows.some(row=>!['contains','other'].includes(row.group)))throw Error('部分记录缺少分类，未导出，请重新归集');
  const columns=mlCollectColumns(table.fields,'lingyun'),headers=columns.map(c=>c.label);
  const sheets=[{name:'包含指定抄送人',group:'contains'},{name:'不包含指定抄送人',group:'other'}].map(s=>({...s,rows:table.rows.filter(row=>row.group===s.group).map(row=>{const values=new Map(row.cells);return columns.map(c=>String(values.get(c.index)??''));})}));
  for(const sheet of sheets){if(sheet.rows.length>1048575)throw Error('分类记录超过Excel单个Sheet容量，未截断导出');for(const row of sheet.rows)for(const value of row){if(value.length>32767)throw Error('字段超过Excel单元格长度，未截断导出');if(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(value))throw Error('字段含Excel不支持的控制字符，未导出');}}
  const xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const types=xml+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'+sheets.map((_,i)=>'<Override PartName="/xl/worksheets/sheet'+(i+1)+'.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')+'</Types>';
  const rels=xml+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
  const book=xml+'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'+sheets.map((s,i)=>'<sheet name="'+mlXmlEsc(s.name)+'" sheetId="'+(i+1)+'" r:id="rId'+(i+1)+'"/>').join('')+'</sheets></workbook>';
  const bookRels=xml+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+sheets.map((_,i)=>'<Relationship Id="rId'+(i+1)+'" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet'+(i+1)+'.xml"/>').join('')+'</Relationships>';
  return mlZipStore([{name:'[Content_Types].xml',data:mlUtf8(types)},{name:'_rels/.rels',data:mlUtf8(rels)},{name:'xl/workbook.xml',data:mlUtf8(book)},{name:'xl/_rels/workbook.xml.rels',data:mlUtf8(bookRels)},...sheets.map((s,i)=>({name:'xl/worksheets/sheet'+(i+1)+'.xml',data:mlUtf8(mlSheetXml(headers,s.rows))}))]);
}
function mlSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + " B";
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
  return (v / 1024 / 1024).toFixed(1) + " MB";
}

/* ---------------- 写信 ---------------- */

function mlCompose(reply) {
  const pre = reply || {};
  const sd = ML.draft || {};
  ML.view = "compose";
  const v = document.getElementById("ml-view");
  if (!v) return;
  v.innerHTML = `
  <div class="ml-compose">
    <div class="ml-cp-hd">写信</div>
    <div class="ml-cp-row"><span>收件人</span>
      <input id="ml-to" placeholder="多个用逗号分隔" value="${mlEsc(sd.to || pre.to || "")}">
    </div>
    <div class="ml-cp-row"><span>抄送</span>
      <input id="ml-cc" placeholder="可留空" value="${mlEsc(sd.cc || "")}">
    </div>
    <div class="ml-cp-row"><span>主题</span>
      <input id="ml-subject" placeholder="（无主题）" value="${mlEsc(sd.subject || (pre.subject ? "回复：" + pre.subject : ""))}">
    </div>
    <textarea class="ml-cp-body" id="ml-body" placeholder="正文…">${mlEsc(sd.body || "")}</textarea>
    <div class="ml-cp-ft">
      <button class="ml-btn primary" id="ml-send-btn" onclick="mlSend()">${ML.demo ? "模拟发送" : "发送"}</button>
      <button class="ml-btn" onclick="mlViewEmpty()">取消</button>
      <span class="ml-hint" id="ml-send-hint" style="margin-top:0"></span>
    </div>
  </div>`;
  if (!pre.to) {
    const sub = document.getElementById("ml-subject");
    if (!sd.subject && sub && !sub.value) sub.focus();
  }
  const to = document.getElementById("ml-to");
  if (pre.to && to) to.focus();
}

async function mlSend() {
  const to = (document.getElementById("ml-to").value || "").trim();
  const cc = (document.getElementById("ml-cc").value || "").trim();
  const subject = (document.getElementById("ml-subject").value || "").trim();
  const body = document.getElementById("ml-body").value || "";
  const hint = document.getElementById("ml-send-hint");
  const btn = document.getElementById("ml-send-btn");
  if (!to) {
    hint.className = "ml-hint";
    hint.textContent = "收件人不能为空";
    return;
  }
  if (!body.trim()) {
    hint.className = "ml-hint";
    hint.textContent = "正文是空的";
    return;
  }
  if (ML.demo) {
    const date = new Date().toLocaleString("sv-SE").slice(0, 16);
    const uid = (ML.demo.sent[0]?.uid || 0) + 1;
    ML.demo.sent.unshift({ uid, to, from: "演示收件箱 <preview@example.test>", subject,
      date, time: date.slice(5), seen: true, text: body, attachments: [] });
    ML.draft = null;
    toast("模拟发送成功，未投递真实邮件");
    mlViewEmpty();
    if (ML.folder === mlSentPath()) mlLoad();
    return;
  }
  ML.draft = { to, cc, subject, body };
  btn.disabled = true;
  btn.textContent = "发送中…";
  hint.className = "ml-hint";
  hint.textContent = "正在通过 SMTP 投递";
  let r = null;
  try {
    r = await apiPost("/api/modules/mail/send", { to, cc, subject, body, html: false }, { timeout: 60000 });
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (!r.success) {
    btn.disabled = false;
    btn.textContent = "发送";
    hint.className = "ml-hint";
    hint.textContent = r.message || "发送失败";
    return;
  }
  ML.draft = null;
  toast("已发送");
  mlViewEmpty();
  if (ML.folder === mlSentPath()) mlLoad();
}

/* ---------------- 附件数据收集 ---------------- */

function mlCollectFolderScope(root) {
  const all=mlAllFolders();const selected=all.find(f=>f.name===root);
  const delimiter=selected?.delimiter;
  if(!selected)return [];
  return all.filter(f=>f.name===root||(delimiter&&f.name.startsWith(root+delimiter)))
    .sort((a,b)=>a.name.localeCompare(b.name));
}
function mlCollectScopes(roots){const scope=new Map();for(const root of [...new Set(roots)]){const nodes=mlCollectFolderScope(root);if(!nodes.length)throw Error('所选目录不存在：'+mlFolderLabel(root));for(const node of nodes)if(!scope.has(node.name))scope.set(node.name,node);}return [...scope.values()].sort((a,b)=>a.name.localeCompare(b.name));}
function mlMergeCollections(parts) {
  const out={matching_mail:0,excel_files:0,parsed_files:0,attachment_count:0,scope:[],attachments:[],body_tables:[],issue_count:0,issues:[],sources:[],sn:{fields:[],rows:[]},shipping:{fields:[],rows:[]},tables:{fields:[],rows:[]}};
  const maps={sn:new Map(),shipping:new Map(),tables:new Map()};
  for(const part of parts){
    const d=part.data;const folder=part.folder;
    for(const key of ['matching_mail','excel_files','parsed_files','issue_count'])out[key]+=Number(d[key])||0;
    out.attachment_count+=Number(d.attachment_count??d.excel_files)||0;
    out.scope.push(...(d.scope?.length?d.scope:[{folder,selectable:true,scanned_mail:d.matching_mail||0,status:'scanned'}]).map(s=>({...s,status:s.status==='failed'||s.selectable===false?s.status:d.issue_count?'partial':s.status})));
    out.attachments.push(...(d.attachments||[]).map(a=>({...a,folder:a.folder||folder})));
    out.issues.push(...(d.issues||[]).map(i=>({...i,folder:i.folder||folder})));
    const sourceStart=out.sources.length;out.sources.push(...(d.sources||[]).map(s=>({...s,folder:s.folder||folder})));
    out.body_tables.push(...(d.body_tables||[]).map(b=>({...b,folder:b.folder||folder})));
    for(const kind of ['sn','shipping','tables']){
      const table=(kind==='tables'?(d.tables||mlAllExcelTable(d)):d[kind])||{fields:[],rows:[]},seen=new Map();
      const indices=table.fields.map(label=>{const count=(seen.get(label)||0)+1;seen.set(label,count);const key=JSON.stringify([label,count]);
        if(!maps[kind].has(key)){maps[kind].set(key,out[kind].fields.length);out[kind].fields.push(label);}return maps[kind].get(key);});
      out[kind].rows.push(...table.rows.map(row=>({...row,source:row.source+sourceStart,cells:row.cells.map(([column,value])=>[indices[column],value])})));
    }
  }return out;
}
function mlParseExcelInWorker(bytes,info) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('js/mail-excel-worker.js?v=20',location.href));
    const timer=setTimeout(()=>{worker.terminate();reject(Error('Excel解析超时，已停止该附件，未影响其他文件'));},45000);
    const done=()=>{clearTimeout(timer);worker.terminate();};
    worker.onmessage=e=>{done();if(e.data.success)resolve(e.data.data);else reject(Error(e.data.message||'Excel解析失败'));};
    worker.onerror=()=>{done();reject(Error('Excel解析组件无法加载，请刷新后重试'));};
    worker.postMessage({bytes,...info},[bytes]);
  });
}
function mlIsExcelFile(name) {return /\.(xls|xlsx|xlsm|xlsb|xltx|xltm)$/i.test(String(name||'').trim());}
async function mlRecoverExcelSizeErrors(data,account,folder,onProgress,logistics=false) {
  const rematch=logistics&&!(data.table_match_version>=6);
  if(data.file_scan_version>=2&&!rematch)return data; // Updated backend has already scanned all MIME files.
  const problems=(data.issues||[]).filter(i=>i.file&&i.uid&&i.message==='Excel 解压后的内容过大，未收集');
  const replacements=[],recovered=new Set(),diagnostics=[],dates=new Map(),mails=[];
  let offset=0;
  do {
    if(account!==ML.active)throw Error('邮箱账号已切换，停止Excel解析');
    const response=await fetch(API_BASE+'/api/modules/mail/list?'+new URLSearchParams({folder,offset:String(offset),limit:'200',q:''}),{cache:'no-store'});
    const listed=await response.json();if(!listed.success)throw Error(listed.message||'读取附件来源时间失败');
    for(const mail of listed.data?.items||[]){mails.push(mail);const date=new Date(mail.date);dates.set(mail.uid,Number.isNaN(date.getTime())?'':date.toLocaleString('sv-SE').slice(0,16));}
    if(!listed.data?.has_more)break;offset+=200;
  }while(true);
  let newExcel=0,scanned=0;
  const seenUid=new Set();
  for(const mail of mails){
    const uid=mail.uid;if(seenUid.has(uid))continue;seenUid.add(uid);
    const pending=problems.filter(i=>i.uid===uid);
    // Older servers include ordinary inline parts in attachments but do not expose a
    // complete MIME inventory. Iterate every download slot; never call /read (Seen).
    for(let index=0;index<=10000;index++){
      if(account!==ML.active)throw Error('邮箱账号已切换，停止Excel解析');
      onProgress('正在扫描文件：'+mlFolderLabel(folder)+' · 邮件 '+(seenUid.size)+' / '+mails.length+' · 文件 '+(index+1)+'…');
      const url=API_BASE+'/api/modules/mail/attachment?'+new URLSearchParams({account,folder,uid:String(uid),index:String(index)});
      const response=await fetch(url,{cache:'no-store'});
      if(!response.ok){const message=await response.text();if(message.includes('附件不存在'))break;diagnostics.push({folder,uid,file:'文件 '+(index+1),subject:mail.subject,status:'failed',message});break;}
      scanned++;
      const disposition=response.headers.get('Content-Disposition')||'';
      let file='';const match=disposition.match(/filename\*=UTF-8''([^;]+)/i);if(match){try{file=decodeURIComponent(match[1]);}catch{}}
      const position=pending.findIndex(i=>i.file===file);const issue=position>=0?pending.splice(position,1)[0]:null;
      const already=(data.sources||[]).some(s=>s.uid===uid&&s.file===file);
      const isExcel=mlIsExcelFile(file);
      if(!isExcel){diagnostics.push({folder,uid,file,subject:mail.subject,status:'unsupported',message:'普通附件/内嵌文件已扫描：非Excel格式，未归入SN/发货汇总'});continue;}
      // Ordinary XLS/XLSX attachments need the same recovery as templates: no
      // source rows means not yet collected, even if the old server reported no issue.
      if(already&&!rematch){diagnostics.push({folder,uid,file,subject:mail.subject,status:'parsed',message:'Excel已成功归集，未重复添加数据'});continue;}
      const known=(data.attachments||[]).some(a=>a.uid===uid&&a.file===file&&a.status!=='unsupported')||!!issue;
      if(!known)newExcel++;
      onProgress('正在读取 Excel：'+file+'（'+mlFolderLabel(folder)+'）…');
      try {const extra=await mlParseExcelInWorker(await response.arrayBuffer(),{file,uid,folder,subject:mail.subject||issue?.subject||'',sent_at:dates.get(uid)||''});if(already){extra.sn={fields:[],rows:[]};extra.shipping={fields:[],rows:[]};extra.parsed_files=0;}replacements.push({folder,data:extra});if(issue)recovered.add(issue);
        diagnostics.push({folder,uid,file,subject:mail.subject,status:'parsed',message:'Excel普通附件/模板文件已读取并归集'});
      }catch(e){diagnostics.push({folder,uid,file,subject:mail.subject,status:'failed',message:e.message});}
    }
  }
  const extraIssues=diagnostics.filter(a=>a.status==='failed').map(a=>({folder,uid:a.uid,file:a.file,subject:a.subject,message:a.message}));
  const base={...data,...(rematch?{tables:{fields:[],rows:[]},table_match_version:6,sources:(data.sources||[]).map(s=>({...s,delivery_table:false}))}:{}),excel_files:(data.excel_files||0)+newExcel,attachment_count:Math.max(scanned,data.attachment_count||data.excel_files||0),issues:[...(data.issues||[]).filter(i=>!recovered.has(i)),...extraIssues],issue_count:Math.max(0,(data.issue_count||0)-recovered.size)+extraIssues.length};
  const merged=mlMergeCollections([{folder,data:base},...replacements]);
  merged.scope=data.scope||[];merged.attachments=[...(data.attachments||[]).filter(a=>!diagnostics.some(d=>d.uid===a.uid&&d.file===a.file)),...diagnostics];
  return merged;
}
function mlAllExcelTable(data){
  if(data.tables)return {fields:(data.tables.fields||[]).slice(),rows:(data.tables.rows||[]).map(r=>({...r,cells:r.cells.map(c=>c.slice())}))};
  const out={fields:[],rows:[]},mapping=new Map();
  for(const kind of ['sn','shipping']){const t=data[kind]||{fields:[],rows:[]},seen=new Map();const indices=t.fields.map(label=>{const n=(seen.get(label)||0)+1;seen.set(label,n);const key=JSON.stringify([label,n]);if(!mapping.has(key)){mapping.set(key,out.fields.length);out.fields.push(label);}return mapping.get(key);});out.rows.push(...t.rows.map(r=>({...r,cells:r.cells.map(([i,v])=>[indices[i],v])})));}return out;
}
// Parse in an inert template: never execute scripts, resolve remote links, or fetch images.
function mlDeliveryField(value){return typeof MLLogistics!=='undefined'?MLLogistics.deliveryField(value):String(value??'').replace(/\s/g,'')==='送货单号';}
function mlHtmlTableData(html,info,deliveryOnly=false,business=false){
  if(new TextEncoder().encode(html).length>24*1024*1024)throw Error('正文表格超过24MiB，未截断读取');
  const template=document.createElement('template');template.innerHTML=html;
  template.content.querySelectorAll('script,style,iframe,object,embed,link').forEach(n=>n.remove());
  const parts=[];let count=0,bytes=0;
  for(const [index,table] of [...template.content.querySelectorAll('table')].entries()){
    const matrix=new Map();const trs=[...table.querySelectorAll('tr')].filter(r=>r.closest('table')===table);
    for(let r=0;r<trs.length;r++){
      if(!matrix.has(r))matrix.set(r,new Map());let c=0;
      for(const cell of [...trs[r].children].filter(n=>/^(TD|TH)$/.test(n.tagName))){while(matrix.get(r).has(c))c++;
        const node=cell.cloneNode(true);node.querySelectorAll('table').forEach(t=>t.remove());node.querySelectorAll('br').forEach(br=>br.replaceWith('\n'));
        if(business){for(const a of node.querySelectorAll('a[href]')){const href=a.getAttribute('href')||'';if(/^mailto:/i.test(href)){let address=href.slice(7).split('?')[0];try{address=decodeURIComponent(address);}catch{}if(address&&!node.textContent.includes(address))a.append(' <'+address+'>');}}}
        const value=node.textContent||'';const rows=Number(cell.getAttribute('rowspan')||1),cols=Number(cell.getAttribute('colspan')||1);
        if(!Number.isSafeInteger(rows)||!Number.isSafeInteger(cols)||rows<1||cols<1||rows>1000||cols>1000)throw Error('正文表格跨度不合法，未错位或截断');
        for(let rr=r;rr<Math.min(r+rows,trs.length);rr++){if(!matrix.has(rr))matrix.set(rr,new Map());for(let cc=c;cc<c+cols;cc++){if(matrix.get(rr).has(cc))throw Error('正文表格合并格冲突');matrix.get(rr).set(cc,value);if(++count>500000||(bytes+=new TextEncoder().encode(value).length)>24*1024*1024)throw Error('正文表格数据超过安全范围');}}
        c+=cols;
      }
    }
    if(business){const flat=MLLingyun.flatten(matrix);if(flat)parts.push({folder:info.folder,data:{sources:[{...info,file:info.file||'邮件正文',sheet:'正文表格 '+(index+1)}],tables:flat}});continue;}
    if(deliveryOnly){const flat=MLLogistics.flatten(matrix);if(!flat)continue;parts.push({folder:info.folder,data:{sources:[{...info,file:info.file||'邮件正文',sheet:'正文表格 '+(index+1),delivery_table:true,fields:flat.fields,original_fields:flat.original_fields,headerless:flat.headerless}],tables:{fields:flat.fields,rows:flat.rows}}});continue;}
    const populated=[...matrix].filter(([,cells])=>[...cells.values()].some(v=>v.trim()));if(!populated.length)continue;
    let header=populated[0][0];const named=populated.find(([r])=>[...trs[r]?.children||[]].some(n=>n.tagName==='TH'));if(named)header=named[0];
    else if(populated[0][1].size===1&&populated[1]?.[1].size>1&&[...populated[1][1].values()].every(v=>/\p{L}/u.test(v)&&!/[0-9]/.test(v)))header=populated[1][0];
    const delivery=populated.find(([,cells])=>[...cells.values()].some(mlDeliveryField));if(deliveryOnly&&!delivery)continue;
    if(deliveryOnly)header=delivery[0];
    const cols=[...new Set(populated.flatMap(([,cells])=>[...cells.keys()]))].sort((a,b)=>a-b),fields=cols.map(c=>matrix.get(header).get(c)||'未命名列 '+(c+1));
    const rows=populated.filter(([r])=>deliveryOnly?r>header:r!==header).map(([r,cells])=>({source:0,line:r+1,cells:cols.map((c,i)=>[i,cells.get(c)??''])}));
    if(!rows.length)continue;
    parts.push({folder:info.folder,data:{sources:[{folder:info.folder,uid:info.uid,subject:info.subject,sent_at:info.sent_at,file:info.file||'邮件正文',sheet:'正文表格 '+(index+1),delivery_table:fields.some(mlDeliveryField)}],tables:{fields,rows}}});
  }
  return mlMergeCollections(parts);
}
async function mlCollectBodyTables(data,account,folder,onProgress){
  if(data.table_scan_version>=1)return data;
  const bodies=[],issues=[];let offset=0,bodyBytes=0;
  while(true){if(account!==ML.active)throw Error('邮箱账号已切换，停止正文表格读取');
    const response=await fetch(API_BASE+'/api/modules/mail/list?'+new URLSearchParams({folder,offset:String(offset),limit:'200',q:''}),{cache:'no-store'});
    const page=await response.json();if(!page.success)throw Error(page.message||'正文表格邮件列表读取失败');
    for(const m of page.data?.items||[]){onProgress('扫描正文表格：'+mlFolderLabel(folder)+' · '+(m.subject||'无主题'));
      const r=await fetch(API_BASE+'/api/modules/mail/file-inventory?'+new URLSearchParams({account,folder,uid:String(m.uid),tables:'true'}),{cache:'no-store'});
      if(r.status===404||r.status===405){issues.push({folder,file:'邮件正文表格',message:'当前旧服务不支持只读正文表格扫描；附件表格已处理，正文部分需运行更新后的后端。未调用read，不改变已读状态。'});return {...data,body_tables:bodies,issues:[...(data.issues||[]),...issues],issue_count:(data.issue_count||0)+issues.length};}
      if(!r.ok){issues.push({folder,uid:m.uid,subject:m.subject,file:'邮件正文表格',message:'正文只读扫描失败（HTTP '+r.status+'）'});continue;}
      const v=await r.json();if(!v.success){issues.push({folder,uid:m.uid,subject:m.subject,file:'邮件正文表格',message:v.message||'正文扫描失败'});continue;}if(v.data?.body_table_scan_version!==1){issues.push({folder,file:'邮件正文表格',message:'当前旧服务未提供正文表格只读扫描能力；已读取的附件表格正常归集，正文需运行更新后的后端，不调用read或修改已读状态。'});return {...data,body_tables:bodies,issues:[...(data.issues||[]),...issues],issue_count:(data.issue_count||0)+issues.length};}
      for(const html of v.data.body_html||[]){bodyBytes+=new TextEncoder().encode(html).length;if(bodyBytes>24*1024*1024){issues.push({folder,uid:m.uid,subject:m.subject,file:'邮件正文表格',message:'正文表格累计超过24MiB安全范围，剩余正文未读取；已读取的附件和正文保留'});return {...data,body_tables:bodies,issues:[...(data.issues||[]),...issues],issue_count:(data.issue_count||0)+issues.length};}bodies.push({folder,uid:m.uid,subject:m.subject,sent_at:m.date||'',html});}
    }
    if(!page.data?.has_more)break;offset+=200;
  }return {...data,body_tables:bodies,issues:[...(data.issues||[]),...issues],issue_count:(data.issue_count||0)+issues.length};
}
function mlLogisticsTable(data){
  const table=mlAllExcelTable(data),bySource=new Map();
  for(const row of table.rows){if(!bySource.has(row.source))bySource.set(row.source,[]);bySource.get(row.source).push(row);}
  const matched=[],names=new Set();
  for(const [source,rows] of bySource){const declared=data.sources?.[source]?.delivery_table;let yes=declared===true;
    if(declared===undefined){const columns=table.fields.flatMap((field,i)=>mlDeliveryField(field)?[i]:[]);yes=columns.length>0&&rows.some(r=>r.cells.some(([i,value])=>columns.includes(i)&&String(value??'').trim()));}
    if(yes){matched.push(...rows);for(const field of data.sources?.[source]?.fields||[])names.add(field);}
  }
  // Drop columns belonging solely to unmatched sheets, retaining blank columns on matched sheets via source metadata.
  const present=new Set(matched.flatMap(r=>r.cells.map(([i])=>i)));table.fields.forEach((f,i)=>{if((mlDeliveryField(f)||names.has(f))&&matched.length)present.add(i);});
  const indices=table.fields.map((f,i)=>[f,i]).filter(([,i])=>present.has(i)),mapping=new Map(indices.map(([,i],n)=>[i,n]));
  return {fields:indices.map(([f])=>f),rows:matched.map(r=>({...r,cells:r.cells.filter(([i])=>mapping.has(i)).map(([i,v])=>[mapping.get(i),v])}))};
}
function mlLogisticsCollection(data){
  const parts=[{folder:'',data:{sources:data.sources,tables:mlLogisticsTable(data)}}],problems=[];
  for(const body of data.body_tables||[]){try{parts.push({folder:body.folder,data:body.data||mlHtmlTableData(body.html,body,true)});}catch(e){problems.push({folder:body.folder,uid:body.uid,subject:body.subject,file:body.file||'邮件正文',message:e.message});}}
  const merged=mlMergeCollections(parts);
  const usedSources=new Set(merged.tables.rows.map(row=>row.source));
  const originalFields=[...usedSources].flatMap(i=>merged.sources[i]?.original_fields||merged.sources[i]?.fields||[]);
  // Only the final logistics result is reduced; shipping/SN data and source tables stay intact.
  const logistics=MLLogistics.resultTable(merged.tables,originalFields.length?originalFields:merged.tables.fields);
  return {...data,sources:merged.sources,logistics,issues:[...(data.issues||[]),...problems],issue_count:(data.issue_count||0)+problems.length};
}
async function mlCollectSubtree(account,root,onProgress=()=>{},logistics=false) {
  if(typeof MLMailCache==='undefined')throw Error('本地邮件缓存组件未加载，请刷新页面');
  return MLMailCache.collectSubtree(account,root,onProgress,logistics);
}
async function mlCollectLingyun(account,roots,onProgress=()=>{},rawRange=null) {
  if(typeof MLMailCache==='undefined')throw Error('本地邮件缓存组件未加载，请刷新页面');
  return MLMailCache.collectLingyun(account,roots,onProgress,rawRange);
}
async function mlCollectCachedScopes(account,roots){
  if(typeof MLMailCache!=='undefined'&&typeof MLMailCache.scopesFor==='function'){
    const cached=await MLMailCache.scopesFor(account,roots);
    if(cached)return cached;
  }
  return mlCollectScopes(roots);
}
function mlCollectProjectTable(data,kind,scope){const table=data[kind]||{fields:[],rows:[]};const names=new Set(scope.map(f=>f.name));return {...table,rows:table.rows.filter(row=>names.has(data.sources?.[row.source]?.folder))};}
async function mlCollectProjects(account,selection,onProgress){
  const ranges=selection.ranges||{};
  if(selection.lingyun?.length&&!(selection.shipping_sn?.length||selection.logistics?.length))return mlCollectLingyun(account,selection.lingyun,onProgress,ranges.lingyun);
  const roots=[...new Set([...(selection.shipping_sn||[]),...(selection.logistics||[])])];
  if(!roots.length)throw Error('请为当前归集任务选择文件夹');
  const data=selection.shipping_sn?.length&&!selection.logistics?.length?await MLMailCache.collectShipping(account,roots,onProgress):await mlCollectSubtree(account,roots,onProgress,!!selection.logistics?.length);
  const shippingScope=selection.shipping_sn?.length?await mlCollectCachedScopes(account,selection.shipping_sn):[];
  const logisticsScope=selection.logistics?.length?await mlCollectCachedScopes(account,selection.logistics):[];
  let out={...data,sn:mlCollectProjectTable(data,'sn',shippingScope),shipping:mlCollectProjectTable(data,'shipping',shippingScope),logistics:mlCollectProjectTable(data,'logistics',logisticsScope),lingyun:{fields:[],rows:[]}};
  if(selection.shipping_sn?.length)out=mlFilterReportByTime(out,['sn','shipping'],'shipping_sn',ranges.shipping_sn);
  if(selection.logistics?.length)out=mlFilterReportByTime(out,['logistics'],'logistics',ranges.logistics);
  return out;
}
function mlLogisticsMailList(report){
  const mails=new Map();
  for(const row of report?.logistics?.rows||[]){const source=report.sources?.[row.source];if(!source)continue;
    const identified=!!source.folder&&Number.isSafeInteger(source.uid)&&source.uid>0;
    const id=identified?JSON.stringify([source.folder,source.uid]):'source:'+row.source;
    if(!mails.has(id))mails.set(id,{folder:source.folder||'',uid:source.uid,subject:source.subject||'（无主题）',sent_at:source.sent_at||'',from:source.from||'',rows:0,tables:new Set(),identified});
    const mail=mails.get(id);mail.rows++;mail.tables.add(row.source);
  }
  return [...mails.values()].map(mail=>({...mail,table_count:mail.tables.size}));
}
function mlBaseSnapshot(report,key,title,demo){
  if(key==='sn')report=mlNormalizeSnShipDates(report);
  if(key==='shipping')report=mlNormalizeShippingOrderDates(report);
  if(demo)throw Error('演示数据不能同步到真实多维表格');
  if(!report||report.issue_count)throw Error('请先完成当前任务归集并处理未完成项后同步');
  const table=report[key];if(!table?.rows?.length||!table.fields?.length)throw Error('当前页签没有可同步数据，请先执行归集');
  const used=new Set(),columns=table.fields.map((name,i)=>{let label=String(name||'未命名列 '+(i+1)).trim(),n=1,base=label;while(used.has(label))label=base+'（'+(++n)+'）';used.add(label);return {name:label,label,hana_type:'NVARCHAR'};});
  if(key==='lingyun')return {columns,rows:table.rows.map(row=>{const values=new Map(row.cells);return table.fields.map((_,i)=>values.get(i)??'');}),simulation:false};
  let source='来源';while(used.has(source))source='邮件'+source;columns.unshift({name:source,label:source,hana_type:'NVARCHAR'});
  return {columns,rows:table.rows.map(row=>{const s=report.sources?.[row.source]||{},values=new Map(row.cells);return [[s.folder?mlFolderLabel(s.folder):'',s.subject||'',s.sent_at||'',s.file||'',s.sheet||'',row.line?'第'+row.line+'行':''].filter(Boolean).join(' · '),...table.fields.map((_,i)=>values.get(i)??'')]}),simulation:false};
}
function mlShippingAppendSnapshot(report,demo){
  const snapshot=mlBaseSnapshot(report,'shipping','发货清单总表',demo);return {...snapshot,index_column:'',sync_mode:'append'};
}
function mlBaseCacheKey(account,key){return 'mail-'+Array.from(new TextEncoder().encode(String(account))).map(b=>b.toString(16).padStart(2,'0')).join('')+'-'+key;}
function mlKyFieldKind(name) {
  if (typeof MLLogistics !== 'undefined' && typeof MLLogistics.fieldKind === 'function') return MLLogistics.fieldKind(name);
  const key=String(name??'').replace(/\s/g,'').toLowerCase();
  return ({dn:'DN',idc:'IDC','套号':'套号','送货单号':'送货单号','送货单号编号':'送货单号','发货单号':'送货单号','地址':'地址','收货地址':'地址','送货地址':'地址','姓名':'姓名','联系人':'姓名','收货人':'姓名','收件人':'姓名','电话':'电话','联系电话':'电话','运单号':'运单号','物流单号':'运单号','快递单号':'运单号','跨越运单号':'运单号'}[key]||'');
}
function mlKyTokens(value) {
  return String(value??'').split(/[\s,，;；]+/).map(v=>v.trim()).filter(Boolean);
}
function mlKyWaybillValues(value) {
  const text=String(value??'').trim();if(!text)return [];
  const ky=[...text.matchAll(/(?<![A-Za-z0-9])KY[ \t]*\d+(?![A-Za-z0-9])/gi)].map(m=>m[0].replace(/\s+/g,'').toUpperCase());
  if(ky.length)return [...new Set(ky)];
  return [...new Set(mlKyTokens(text).map(v=>v.toUpperCase()))];
}
function mlKyDateText(value) {
  const t=String(value??'').trim();if(!t)return '';
  const m=t.match(/^\d{4}-\d{2}-\d{2}/);return m?m[0]:t;
}
function mlKyWaybillInfo(w) {
  if(!w||typeof w!=='object')return {mailing:'',received:'',status:''};
  const routes=Array.isArray(w.exteriorRouteList)?w.exteriorRouteList:[];
  let status='';for(let i=routes.length-1;i>=0;i--){const step=String(routes[i]?.routeStep||'').trim();if(step){status=step;break;}}
  if(!status)status=w.receiveDate?'已签收':'';
  const mailing=w.mailingTime||routes[0]?.uploadDate||'';
  let received=w.receiveDate||'';
  if(!received){for(let i=routes.length-1;i>=0;i--){if(/签收/.test(String(routes[i]?.routeStep||''))){received=routes[i]?.uploadDate||'';break;}}}
  return {mailing:mlKyDateText(mailing),received:mlKyDateText(received),status};
}
function mlKyBuildWaybillMap(logisticsTable) {
  const fields=Array.isArray(logisticsTable?.fields)?logisticsTable.fields:[];
  const rows=Array.isArray(logisticsTable?.rows)?logisticsTable.rows:[];
  const deliveryCols=fields.map((f,i)=>({f,i})).filter(x=>mlKyFieldKind(x.f)==='送货单号').map(x=>x.i);
  const waybillCols=fields.map((f,i)=>({f,i})).filter(x=>mlKyFieldKind(x.f)==='运单号').map(x=>x.i);
  const pool=new Map();
  for(const row of rows){
    const cells=new Map((row.cells||[]).map(([i,v])=>[i,String(v??'')]));
    const deliveries=deliveryCols.flatMap(i=>mlKyTokens(cells.get(i)).map(v=>v.replace(/\s+/g,'').toUpperCase()));
    // Only declared waybill columns are eligible, never DN, phone or other cells.
    const waybills=waybillCols.flatMap(i=>mlKyWaybillValues(cells.get(i))).filter(Boolean);
    for(const delivery of deliveries){if(!pool.has(delivery))pool.set(delivery,new Set());for(const waybill of waybills)pool.get(delivery).add(waybill);}
  }
  const map=new Map();map.conflicts=new Set();
  for(const [delivery,waybills]of pool){if(waybills.size===1)map.set(delivery,[...waybills][0]);else if(waybills.size>1)map.conflicts.add(delivery);}
  return map;
}
async function mlKyQueryWaybills(waybills,onProgress=()=>{}) {
  const unique=[...new Set((waybills||[]).map(v=>String(v||'').trim().toUpperCase()).filter(Boolean))];
  const found=new Map();
  for(let i=0;i<unique.length;i+=20){
    const batch=unique.slice(i,i+20);
    onProgress('正在查询快递信息 '+Math.min(i+20,unique.length)+' / '+unique.length+' 个单号…');
    const r=await apiPost('/api/modules/mail/ky-express/query',{waybills:batch},{timeout:60000});
    if(!r?.success)throw Error(r?.message||'快递信息查询失败');
    const items=r.data?.result?.data?.esWaybill;
    if(!Array.isArray(items))throw Error('快递接口返回缺少运单数据');
    for(const w of items){const num=String(w?.waybillNumber||'').trim().toUpperCase();if(num)found.set(num,w);}
  }
  return found;
}
const ML_SHIPPING_EXTRA_FIELDS=['CRM合同号','SAP订单号','签单客户名称','跨越运单号','跨越发出日期','跨越签收日期','邮件主题','主题','提货日期','签收单：Y/N','维护人','维护时间','签收单问题反馈与跟进','跟进人','是否已补直发','补直发日期'];
function mlShippingLookupKey(account){return JSON.stringify(['shipping-excel-lookup-v1',String(account||'')]);}
function mlShippingMatchKey(value){return String(value??'').trim();}
function mlShippingSubject(value){const text=String(value??''),prefix=/回复\s*[:：]/.exec(text);return prefix?text.slice(prefix.index+prefix[0].length):text;}
function mlBuildShippingLookup(records){
  const pool=new Map();for(const r of records||[]){const key=mlShippingMatchKey(r.key);if(!key)continue;const values=(r.values||[]).map(String);if(values.length!==3)throw Error('关联数据必须有三个目标字段');if(!pool.has(key))pool.set(key,new Map());pool.get(key).set(JSON.stringify(values),values);}
  const matches=new Map(),conflicts=new Set();for(const [key,values]of pool)if(values.size===1)matches.set(key,[...values.values()][0]);else conflicts.add(key);
  return {matches,conflicts};
}
function mlEnrichShippingWithLookup(report,lookup){
  const shipping=report?.shipping;if(!shipping||!Array.isArray(shipping.fields)||!Array.isArray(shipping.rows))return {report,stats:{matched:0,unmatched:0,conflict:0}};
  const fields=shipping.fields.slice(),idx={},fieldKey=v=>String(v??'').normalize('NFKC').replace(/\s/g,'').toUpperCase();for(const name of ML_SHIPPING_EXTRA_FIELDS){let i=fields.findIndex(f=>fieldKey(f)===fieldKey(name));if(i<0){i=fields.length;fields.push(name);}else fields[i]=name;idx[name]=i;}
  const npaCols=fields.map((f,i)=>String(f).replace(/\s/g,'').toUpperCase()==='NPA'?i:-1).filter(i=>i>=0);
  const map=mlBuildShippingLookup(lookup?.records||[]);const stats={matched:0,unmatched:0,conflict:0,missingNpa:!npaCols.length};
  const rows=shipping.rows.map(row=>{const cells=new Map(row.cells||[]),keys=[...new Set(npaCols.map(i=>mlShippingMatchKey(cells.get(i))).filter(Boolean))];const values=new Map();let conflict=false;
    for(const key of keys){if(map.conflicts.has(key))conflict=true;const hit=map.matches.get(key);if(hit)values.set(JSON.stringify(hit),hit);}
    if(values.size>1)conflict=true;
    // Clear only values previously supplied by our lookup when the lookup is replaced.
    for(const [name,previous]of Object.entries(row.lookup_values||{}))if(cells.get(idx[name])===previous)cells.delete(idx[name]);
    const lookup_values={};if(!conflict&&values.size===1){const hit=[...values.values()][0];ML_SHIPPING_EXTRA_FIELDS.slice(0,3).forEach((name,i)=>{cells.set(idx[name],hit[i]);lookup_values[name]=hit[i];});stats.matched++;}else if(conflict)stats.conflict++;else stats.unmatched++;
    const source=report.sources?.[row.source]||{};
    if(source.subject)cells.set(idx['邮件主题'],source.subject);
    cells.set(idx['主题'],mlShippingSubject(source.subject??String(cells.get(idx['邮件主题'])||'')));
    for(const name of ML_SHIPPING_EXTRA_FIELDS)if(!cells.has(idx[name]))cells.set(idx[name],'');
    return {...row,lookup_values,lookup_status:conflict?'conflict':values.size===1?'matched':'unmatched',cells:[...cells].sort((a,b)=>a[0]-b[0])};
  });return {report:{...report,shipping:{...shipping,fields,rows},shipping_lookup_stats:stats},stats};
}
function mlShippingLookupNote(stats,loaded){return ' · Excel关联'+(loaded?'：匹配 '+stats.matched+' 行、未匹配 '+stats.unmatched+' 行、冲突 '+stats.conflict+' 行'+(stats.missingNpa?'（未找到NPA列）':''):'：未上传关联Excel，CRM等字段保留原值或留空');}
async function mlEnrichShippingWithKy(report,logisticsTable,onProgress=()=>{}) {
  const shipping=report?.shipping;
  if(!shipping||!Array.isArray(shipping.fields)||!Array.isArray(shipping.rows))return {report,stats:{logisticsAvailable:false,matched:0,queried:0,error:''}};
  const fields=shipping.fields.slice();
  const extraNames=['快递单号','发货日期','收件日期','状态','跨越运单号','跨越发出日期','跨越签收日期'];
  const extras={};
  for(const name of extraNames){
    let idx=fields.findIndex(f=>String(f??'').trim()===name);
    if(idx<0){idx=fields.length;fields.push(name);}
    extras[name]=idx;
  }
  const deliveryCols=fields.map((f,i)=>({f,i})).filter(x=>mlKyFieldKind(x.f)==='送货单号').map(x=>x.i);
  const waybillMap=mlKyBuildWaybillMap(logisticsTable);
  const logisticsAvailable=!!(logisticsTable&&Array.isArray(logisticsTable.rows)&&logisticsTable.rows.length&&waybillMap.size);
  const prepared=shipping.rows.map(row=>{
    const cells=new Map((row.cells||[]).map(([i,v])=>[i,String(v??'')]));
    const keys=deliveryCols.flatMap(i=>mlKyTokens(cells.get(i))).map(token=>token.replace(/\s+/g,'').toUpperCase());
    const hits=new Set(keys.map(key=>waybillMap.get(key)).filter(Boolean)),conflict=keys.some(key=>waybillMap.conflicts.has(key))||hits.size>1;
    const waybill=!conflict&&hits.size===1?[...hits][0]:'';
    return {row,cells,waybill,conflict};
  });
  const uniqueWaybills=prepared.map(x=>x.waybill).filter(Boolean);
  let lookup=new Map(),error='';
  if(uniqueWaybills.length){
    try{lookup=await mlKyQueryWaybills(uniqueWaybills,onProgress);}catch(e){error=e?.message||String(e);}
  }
  const rows=prepared.map(({row,cells,waybill,conflict})=>{
    const finalWaybill=waybill;
    const info=finalWaybill?mlKyWaybillInfo(lookup.get(finalWaybill.toUpperCase())):{mailing:'',received:'',status:''};
    const out=new Map(cells),same=row.ky_waybill===finalWaybill&&!!finalWaybill;
    out.set(extras['快递单号'],finalWaybill);out.set(extras['跨越运单号'],finalWaybill);
    const mailing=info.mailing||(same?String(cells.get(extras['跨越发出日期'])||''):''),received=info.received||(same?String(cells.get(extras['跨越签收日期'])||''):'');
    out.set(extras['发货日期'],mailing);out.set(extras['跨越发出日期'],mailing);
    out.set(extras['收件日期'],received);out.set(extras['跨越签收日期'],received);
    out.set(extras['状态'],info.status||(same?String(cells.get(extras['状态'])||''):''));
    return {...row,ky_waybill:finalWaybill,ky_match_status:conflict?'conflict':waybill?'matched':'unmatched',cells:[...out.entries()].map(([i,v])=>[i,String(v??'')]).sort((a,b)=>a[0]-b[0])};
  });
  const matched=prepared.filter(x=>!!x.waybill).length,conflict=prepared.filter(x=>x.conflict).length;
  return {report:{...report,shipping:{...shipping,fields,rows},shipping_ky_stats:{matched,conflict}},stats:{logisticsAvailable,matched,conflict,queried:[...new Set(uniqueWaybills)].length,error}};
}

function mlKyEnrichStatusNote(st) {
  if(!st)return '';
  const conflict=st.conflict?' · 运单号冲突 '+st.conflict+' 行（未取首条）':'';
  if(st.error)return ' · 匹配跨越运单号 '+(st.matched||0)+' 行'+conflict+' · 快递信息查询失败：'+st.error;
  if(st.matched)return ' · 匹配跨越运单号 '+st.matched+' 行'+conflict+' · 已查询 '+st.queried+' 个单号并更新跨越发出日期/签收日期/状态';
  return (st.logisticsAvailable?' · 匹配跨越运单号 0 行':' · 匹配跨越运单号 0 行（未找到跨越物流截图结果，请先执行跨越物流截图）')+conflict;
}
function mlShippingPickupDate(value){
  const text=String(value??'').trim(),m=/^(\d{4})-(\d{2})-(\d{2})(?=$|[T\s])/.exec(text);if(!m)return '';
  const y=Number(m[1]),month=Number(m[2]),day=Number(m[3]),date=new Date(Date.UTC(y,month-1,day));
  return date.getUTCFullYear()===y&&date.getUTCMonth()===month-1&&date.getUTCDate()===day?m[0]:'';
}
function mlEnrichShippingPickup(report,logisticsTable,sources=[]){
  const shipping=report?.shipping;if(!Array.isArray(shipping?.fields)||!Array.isArray(shipping?.rows))return {report,stats:{matched:0,unmatched:0,conflict:0}};
  const fields=shipping.fields.slice();let col=fields.findIndex(f=>String(f).replace(/\s/g,'')==='提货日期');if(col<0){col=fields.length;fields.push('提货日期');}else fields[col]='提货日期';
  const deliveryCols=fields.map((f,i)=>mlKyFieldKind(f)==='送货单号'?i:-1).filter(i=>i>=0),logFields=logisticsTable?.fields||[],logCols=logFields.map((f,i)=>mlKyFieldKind(f)==='送货单号'?i:-1).filter(i=>i>=0),dates=new Map();
  for(const row of logisticsTable?.rows||[]){const cells=new Map(row.cells||[]),keys=logCols.flatMap(i=>mlKyTokens(cells.get(i))).map(v=>v.replace(/\s+/g,'').toUpperCase());
    const refs=row.sources||[row.source],values=refs.map(i=>mlShippingPickupDate(sources[i]?.sent_at)).filter(Boolean);
    for(const key of keys){if(!dates.has(key))dates.set(key,new Set());for(const date of values)dates.get(key).add(date);}
  }
  const stats={matched:0,unmatched:0,conflict:0};const rows=shipping.rows.map(row=>{const cells=new Map(row.cells||[]),keys=deliveryCols.flatMap(i=>mlKyTokens(cells.get(i))).map(v=>v.replace(/\s+/g,'').toUpperCase()),values=new Set(keys.flatMap(k=>[...(dates.get(k)||[])]));
    let pickupDate='';if(values.size===1){pickupDate=[...values][0];cells.set(col,pickupDate);stats.matched++;}else{if(values.size>1)stats.conflict++;else stats.unmatched++;if(row.pickup_date&&cells.get(col)===row.pickup_date)cells.set(col,'');else if(!cells.has(col))cells.set(col,'');}
    return {...row,pickup_date:pickupDate,pickup_status:values.size===1?'matched':values.size>1?'conflict':'unmatched',cells:[...cells].sort((a,b)=>a[0]-b[0])};
  });return {report:{...report,shipping:{...shipping,fields,rows},shipping_pickup_stats:stats},stats};
}
function mlShippingPickupNote(stats){return ' · 提货日期：匹配 '+stats.matched+' 行、未匹配 '+stats.unmatched+' 行、日期冲突 '+stats.conflict+' 行';}
async function mlFindLogisticsTableForShipping(states,account,roots,range) {
  const current=states?.logistics?.report;
  if(current&&Array.isArray(current.logistics?.rows)&&current.logistics.rows.length)return {table:current.logistics,sources:current.sources||[],source:'current'};
  try{
    const cached=await mlCollectCacheGet(mlCollectCacheKey(account,'logistics'));
    if(!cached||!mlCollectCacheValid('logistics',cached.data)||!cached.data.logistics?.rows?.length)return null;
    const selectedRoots=mlCollectCacheRoots(roots||[]);
    const rootMatch=!selectedRoots.length||(Array.isArray(cached.roots)&&mlCollectCacheRoots(cached.roots).join('\n')===selectedRoots.join('\n'));
    const rangeMatch=mlTimeRangeKey(cached.range)===mlTimeRangeKey(range);
    if(rootMatch&&(rangeMatch||!selectedRoots.length))return {table:cached.data.logistics,sources:cached.data.sources||[],source:'cache'};
    return null;
  }catch(e){return null;}
}
function mlSnShipDate(value){
  const raw=String(value??''),text=raw.trim();if(!text)return raw;
  let y,m,d,match;
  if((match=/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日)?(?=$|[T\s])/.exec(text))){y=Number(match[1]);m=Number(match[2]);d=Number(match[3]);}
  else if((match=/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?=$|\s)/.exec(text))){m=Number(match[1]);d=Number(match[2]);y=Number(match[3]);if(match[3].length===2)y+=y<30?2000:1900;}
  else return raw;
  const date=new Date(Date.UTC(y,m-1,d));if(date.getUTCFullYear()!==y||date.getUTCMonth()!==m-1||date.getUTCDate()!==d)return raw;
  return String(y).padStart(4,'0')+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0');
}
function mlSnExpectedDate(value){
  const raw=String(value??''),text=raw.trim();
  if(!/^\d+(?:\.\d+)?$/.test(text))return mlSnShipDate(value);
  // Excel's default 1900 date system includes the fictitious 1900-02-29.
  const days=Math.floor(Number(text));if(days<1||days>2958465||days===60)return raw;
  const date=new Date(Date.UTC(1899,11,31)+(days-(days>60?1:0))*86400000);
  return date.toISOString().slice(0,10);
}
function mlNormalizeShippingOrderDates(report){
  const table=report?.shipping;if(!Array.isArray(table?.fields)||!Array.isArray(table?.rows))return report;
  const cols=new Set(table.fields.flatMap((f,i)=>['问询日期','接单日期'].includes(String(f).replace(/\s/g,''))?[i]:[]));if(!cols.size)return report;
  let changed=false;const rows=table.rows.map(row=>{let dirty=false;const cells=(row.cells||[]).map(([i,v])=>{const value=cols.has(i)?mlSnExpectedDate(v):v;if(value!==v)dirty=changed=true;return [i,value];});return dirty?{...row,cells}:row;});
  return changed?{...report,shipping:{...table,rows}}:report;
}
function mlNormalizeSnShipDates(report){
  const table=report?.sn;if(!Array.isArray(table?.fields)||!Array.isArray(table?.rows))return report;
  const cols=new Map(table.fields.flatMap((f,i)=>{const name=String(f).replace(/\s/g,'');return ['发货日期','期望货期'].includes(name)?[[i,name]]:[];}));if(!cols.size)return report;
  let changed=false;const rows=table.rows.map(row=>{let dirty=false;const cells=(row.cells||[]).map(([i,v])=>{const value=cols.get(i)==='期望货期'?mlSnExpectedDate(v):cols.has(i)?mlSnShipDate(v):v;if(value!==v)dirty=changed=true;return [i,value];});return dirty?{...row,cells}:row;});
  return changed?{...report,sn:{...table,rows}}:report;
}
function mlEnrichSnWithShippingPo(report) {
  const sn=report?.sn;
  if(!sn||!Array.isArray(sn.fields)||!Array.isArray(sn.rows))return {report,stats:{matched:0,total:0,shippingAvailable:false}};
  const normNoSep=v=>String(v??'').replace(/[\s_-]+/g,'').toUpperCase();
  const normKey=v=>String(v??'').replace(/\s+/g,'').toUpperCase();
  const fields=sn.fields.slice();
  let poIdx=fields.findIndex(f=>normNoSep(f)==='LUPO');
  if(poIdx<0){poIdx=fields.length;fields.push('LU-PO');}
  let reqCols=fields.map((f,i)=>({f,i})).filter(x=>normKey(x.f)==='需求单号').map(x=>x.i);
  if(!reqCols.length)reqCols=fields.map((f,i)=>({f,i})).filter(x=>normKey(x.f).includes('需求单号')).map(x=>x.i);
  const shipping=report.shipping;
  const shipFields=Array.isArray(shipping?.fields)?shipping.fields:[];
  const shipRows=Array.isArray(shipping?.rows)?shipping.rows:[];
  let npaCols=shipFields.map((f,i)=>({f,i})).filter(x=>normNoSep(x.f)==='NPA').map(x=>x.i);
  if(!npaCols.length)npaCols=shipFields.map((f,i)=>({f,i})).filter(x=>/NPA/i.test(String(x.f||''))).map(x=>x.i);
  let shipPoCols=shipFields.map((f,i)=>({f,i})).filter(x=>normNoSep(x.f)==='LUPO').map(x=>x.i);
  const poMap=new Map();
  for(const row of shipRows){
    const cells=new Map((row.cells||[]).map(([i,v])=>[i,String(v??'')]));
    const npas=npaCols.flatMap(i=>mlKyTokens(cells.get(i)).map(normNoSep)).filter(Boolean);
    if(!npas.length)continue;
    let po='';
    for(const i of shipPoCols){const text=String(cells.get(i)||'').trim();if(text){po=text;break;}}
    if(!po)continue;
    for(const npa of npas){if(!poMap.has(npa))poMap.set(npa,po);}
  }
  let matched=0;
  const rows=sn.rows.map(row=>{
    const cells=new Map((row.cells||[]).map(([i,v])=>[i,String(v??'')]));
    let po='';
    for(const i of reqCols){
      for(const token of mlKyTokens(cells.get(i))){
        const hit=poMap.get(normNoSep(token));if(hit){po=hit;break;}
      }
      if(po)break;
    }
    if(po)matched++;
    cells.set(poIdx,po||String(cells.get(poIdx)||''));
    return {...row,cells:[...cells.entries()].map(([i,v])=>[i,String(v??'')]).sort((a,b)=>a[0]-b[0])};
  });
  return {report:{...report,sn:{...sn,fields,rows}},stats:{matched,total:rows.length,shippingAvailable:poMap.size>0}};
}

function mlKyQueryOpen() {
  document.querySelectorAll('.ml-ky-dialog').forEach(d=>{try{d.close();}catch{}d.remove();});
  const dialog=document.createElement('dialog');dialog.className='ml-ky-dialog';dialog.setAttribute('aria-labelledby','ml-ky-title');
  dialog.innerHTML=`<div class="ml-ky-panel"><header class="ml-ky-head"><div><h2 id="ml-ky-title">查询跨越快递单号</h2><p class="ml-ky-sub">输入快递单号后查询快递信息与物流轨迹</p></div><button class="ml-btn" type="button" data-ky-close>关闭</button></header><form class="ml-ky-form" autocomplete="off"><input class="ml-ky-input" type="text" data-ky-input name="waybill" placeholder="请输入跨越快递单号，如 KY4001115201407" aria-label="跨越快递单号" spellcheck="false"><button class="ml-btn primary" type="submit" data-ky-submit>查询</button></form><p class="ml-ky-status" data-ky-status role="status">请输入要查询的快递单号。</p><div class="ml-ky-result" data-ky-result></div></div>`;
  document.body.append(dialog);dialog.showModal();
  const form=dialog.querySelector('.ml-ky-form'),input=dialog.querySelector('[data-ky-input]'),submit=dialog.querySelector('[data-ky-submit]'),status=dialog.querySelector('[data-ky-status]'),result=dialog.querySelector('[data-ky-result]');
  dialog.querySelector('[data-ky-close]').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  const infoRow=(label,value)=>value===undefined||value===null||String(value).trim()===''?'':`<div class="ml-ky-info"><span>${mlEsc(label)}</span><strong>${mlEsc(String(value))}</strong></div>`;
  function paintResult(waybills){
    result.innerHTML=waybills.map(w=>{
      const route=Array.isArray(w.exteriorRouteList)?w.exteriorRouteList:[];
      const latest=route.length?route[route.length-1]:null;
      const infos=[infoRow('快递单号',w.waybillNumber),infoRow('服务类型',w.serviceModeName||w.serviceMode),infoRow('寄件人',w.sender),infoRow('收件人',w.addressee||w.receiver),infoRow('签收人',w.receiver&&w.receiver!==(w.addressee||w.receiver)?w.receiver:''),infoRow('揽收时间',w.mailingTime),infoRow('签收时间',w.receiveDate||'未签收'),infoRow('预计送达',w.expectedDate),infoRow('运费',w.totalFreightAmount),infoRow('件数',w.count),infoRow('实际重量',w.actualWeight),infoRow('计费重量',w.freightWeight),infoRow('寄件地址',w.mailingAddress),infoRow('收件地址',w.receivingAddress)].filter(Boolean).join('');
      const steps=[...route].reverse().map((step,i)=>{
        const extra=[step.city?'城市：'+step.city:'',step.deliveryName?'派件员：'+step.deliveryName:'',step.deliveryPhone?'电话：'+step.deliveryPhone:'',step.dispatchDriverName?'司机：'+step.dispatchDriverName:'',step.dispatchDriverPhone?'司机电话：'+step.dispatchDriverPhone:'',step.dispatchPlateNumber?'车牌：'+step.dispatchPlateNumber:''].filter(Boolean).join(' · ');
        return `<li class="ml-ky-step${i===0?' current':''}"><div class="ml-ky-time">${mlEsc(step.uploadDate||'')}</div><div class="ml-ky-dot" aria-hidden="true"></div><div class="ml-ky-step-body"><strong>${mlEsc(step.routeStep||'物流动态')}</strong><p>${mlEsc(step.routeDescription||'')}</p>${extra?`<small>${mlEsc(extra)}</small>`:''}</div></li>`;
      }).join('');
      return `<section class="ml-ky-card"><div class="ml-ky-card-head"><div><span class="ml-ky-number">${mlEsc(w.waybillNumber||'')}</span>${w.serviceModeName?`<span class="ml-ky-tag">${mlEsc(w.serviceModeName)}</span>`:''}</div>${latest?`<span class="ml-ky-latest">${mlEsc(latest.routeStep||'')}</span>`:''}</div><div class="ml-ky-info-grid">${infos}</div><div class="ml-ky-route-head">物流轨迹 <span>${route.length} 条</span></div>${steps?`<ol class="ml-ky-timeline">${steps}</ol>`:'<p class="ml-ky-empty">暂无物流轨迹信息。</p>'}</section>`;
    }).join('');
  }
  form.addEventListener('submit',async e=>{
    e.preventDefault();const waybill=input.value.trim();
    if(!waybill){status.className='ml-ky-status warn';status.textContent='请输入跨越快递单号，例如 KY4001115201407';input.focus();return;}
    submit.disabled=true;submit.textContent='查询中…';status.className='ml-ky-status';status.textContent='正在查询快递信息与物流轨迹…';
    try{
      const r=await apiPost('/api/modules/mail/ky-express/query',{waybill},{timeout:50000});
      if(!r?.success)throw Error(r?.message||'查询失败');
      const waybills=r.data?.result?.data?.esWaybill;
      if(!Array.isArray(waybills)||!waybills.length){result.innerHTML='';status.className='ml-ky-status warn';status.textContent='未查询到该单号的轨迹信息，请核对单号后重试。';return;}
      paintResult(waybills);status.className='ml-ky-status ok';status.textContent='查询成功 · 共 '+waybills.length+' 个单号';
    }catch(err){
      result.innerHTML='';status.className='ml-ky-status warn';status.textContent='查询失败：'+(err?.message||'网络异常，请稍后重试');
    }finally{submit.disabled=false;submit.textContent='查询';}
  });
}

function mlShippingScanRowsHtml(rows){
  const stateLabels={pending:'待处理',matched:'符合',not_matched:'不符合',failed:'失败／待核对'};
  return rows.map(r=>'<tr><td>'+mlEsc(r.from||'—')+'</td><td title="'+mlEsc([r.folder,r.date].filter(Boolean).join(' · '))+'">'+mlEsc(r.subject||'（无主题）')+'</td><td>'+mlEsc(r.sn_count??'—')+'</td><td>'+mlEsc(r.shipping_count??'—')+'</td><td>'+mlEsc((stateLabels[r.state]||r.state||'待处理')+(r.cache_hit?' · 缓存命中':''))+(r.error?'<small>'+mlEsc(r.error)+'</small>':'')+'</td></tr>').join('');
}
function mlCollectOpen() {
  const root = document.getElementById("ml-root");
  if (!root || (!ML.demo && !ML.active)) return;
  const existing=root.querySelector('.ml-collect');if(existing?.open)return;if(existing)existing.remove();
  const demo = ML.demo;
  const dialog = document.createElement("dialog");
  dialog.className = "ml-collect";
  dialog.setAttribute("aria-labelledby", "ml-collect-title");
  dialog.dataset.collectVersion='6.66';
  dialog.title='邮件数据收集 6.66 · 独立手动同步发货清单';
  const collectFolders = mlVisibleFolders(),preferredFolders={},folderPreferenceErrors={};
  for(const project of ['shipping_sn','lingyun','logistics']){try{preferredFolders[project]=mlCollectFolderSelection(demo?'demo':ML.active,project,ML.folder,collectFolders);}catch(e){preferredFolders[project]=[];folderPreferenceErrors[project]=e.message;}}
  const projectOptions=project=>collectFolders.concat((preferredFolders[project]||[]).filter(name=>!collectFolders.some(f=>f.name===name)).map(name=>({name,unavailable:true})));
  dialog.innerHTML = `
    <form class="ml-collect-form">
      <header class="ml-collect-head">
        <h2 id="ml-collect-title">数据收集</h2>
        <div class="ml-collect-head-actions"><button class="ml-btn ml-copy-log" type="button" data-copy-log-top disabled>复制 LOG</button><button class="ml-btn ml-ky-open" type="button" data-ky-query><svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M15.5 15.5 21 21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><span>查询快递单号</span></button><button class="ml-btn ml-base-sync" type="button" data-base-sync><svg viewBox="0 0 28 28" width="20" height="20" aria-hidden="true"><rect x="1" y="1" width="26" height="26" rx="6" fill="#7C5CFF"/><path d="M14 6.5 16.5 9 14 11.5 11.5 9zM14 16.5 16.5 19 14 21.5 11.5 19zM9 11.5 11.5 14 9 16.5 6.5 14zM19 11.5 21.5 14 19 16.5 16.5 14z" fill="#fff"/></svg><span>同步至多维表格</span></button><button class="ml-btn" type="button" data-close>关闭</button></div>
      </header>
      <div class="ml-collect-controls ml-collect-project-controls">
        ${[['shipping_sn','发货&SN表汇总'],['lingyun','凌云商务'],['logistics','跨越物流截图']].map(([kind,label])=>`<div class="ml-collect-project"><span id="ml-project-label-${kind}">${mlEsc(label)}</span><div class="ml-collect-input-group" role="group" aria-labelledby="ml-project-label-${kind}"><details class="ml-collect-dropdown" data-collect-project="${kind}"><summary aria-labelledby="ml-project-label-${kind}"><span data-selected-label>请选择文件夹（可多选）</span><span aria-hidden="true">⌄</span></summary><div class="ml-collect-dropdown-panel"><div class="ml-collect-dropdown-options">${projectOptions(kind).map(f=>`<label class="ml-collect-option"><input type="checkbox" data-collect-root="${mlEsc(f.name)}" data-project="${kind}" ${preferredFolders[kind].includes(f.name)?'checked':''}><span>${mlEsc(mlFolderLabel(f.name))}${f.unavailable?'（当前不可用）':''}</span></label>`).join('')||'<p>没有可显示的文件夹，请先设置显示文件夹。</p>'}</div></div></details><button class="ml-btn primary ml-collect-project-run" type="button" data-project-run="${kind}" aria-label="执行${mlEsc(label)}">执行</button></div><button class="ml-btn ml-collect-clear-cache" type="button" data-project-clear="${kind}" aria-label="清空${mlEsc(label)}缓存" title="仅清空当前邮箱此项目的解析缓存与面板结果，不删除邮件或同步历史">清空缓存</button>${kind==='shipping_sn'?'<button class="ml-btn ml-shipping-lookup-upload" type="button" data-shipping-upload>上传 Excel</button><input type="file" data-shipping-file accept=".xlsx,.xls,.xlsm,.xlsb,.xltx,.xltm" hidden>':''}<div class="ml-time-filter" role="group" aria-label="${label}时间筛选" title="按邮件发送时间筛选，起止日期均包含当天；留空表示不限时间"><span class="ml-time-label">时间筛选</span><input type="date" data-time-from="${kind}" data-project="${kind}" aria-label="${label}开始日期" title="开始日期（含当天）"><span aria-hidden="true">至</span><input type="date" data-time-to="${kind}" data-project="${kind}" aria-label="${label}结束日期" title="结束日期（含当天）"><button class="ml-btn ml-time-clear" type="button" data-time-clear="${kind}" data-project="${kind}" aria-label="清空${label}时间筛选" title="清空${label}时间筛选">清空</button></div></div>`).join('')}
      </div>
      <div class="ml-collect-status-row"><p class="ml-collect-status" role="status">${demo ? "仅展示演示附件的汇总结果，不读取正式邮件。" : "执行时按目录复用IMAP长连接，批量读取邮件信息；发货&SN按发件人、主题、邮件大小、完整发送时间组成KEY，符合或不符合条件的成功结果均缓存，命中不再解析正文和附件。"}</p><span class="ml-cache-option">按邮件KEY自动复用解析缓存（发货SN：发件人＋主题＋大小＋发送时间）</span></div>
      <div class="ml-collect-tabs" role="tablist" aria-label="汇总结果">
        <button class="ml-btn" type="button" role="tab" id="ml-collect-sn" aria-selected="true" aria-controls="ml-collect-grid" data-key="sn">SN 汇总表</button>
        <button class="ml-btn" type="button" role="tab" id="ml-collect-shipping" aria-selected="false" aria-controls="ml-collect-grid" data-key="shipping" tabindex="-1">发货清单总表</button>
        <button class="ml-btn" type="button" role="tab" id="ml-collect-lingyun" aria-selected="false" aria-controls="ml-collect-grid" data-key="lingyun" tabindex="-1">凌云商务</button>
        <button class="ml-btn" type="button" role="tab" id="ml-collect-logistics" aria-selected="false" aria-controls="ml-collect-grid" data-key="logistics" tabindex="-1">跨越物流截图</button>
      </div>
      <div class="ml-collect-tabs ml-lingyun-tabs" role="tablist" aria-label="凌云商务抄送分类" hidden>
        <button class="ml-btn" type="button" role="tab" id="ml-lingyun-contains" data-lingyun-filter="contains" aria-selected="true" aria-controls="ml-collect-grid">包含 amyliang@tencent.com（0）</button>
        <button class="ml-btn" type="button" role="tab" id="ml-lingyun-other" data-lingyun-filter="other" aria-selected="false" aria-controls="ml-collect-grid" tabindex="-1">不包含 amyliang@tencent.com（0）</button>
      </div>
      <div class="ml-lingyun-export"><span class="ml-column-order-tip">拖动表头调整列顺序，导出按当前顺序排列</span><button class="ml-btn" type="button" data-lingyun-export disabled>导出当前面板 Excel</button></div>
      <div class="ml-collect-grid" id="ml-collect-grid" role="tabpanel" aria-labelledby="ml-collect-sn" tabindex="0"></div>
      <div class="ml-collect-pager" hidden>
        <button type="button" class="ml-btn" data-step="-1">上一页</button>
        <span></span><button type="button" class="ml-btn" data-step="1">下一页</button>
        <label class="ml-lingyun-jump" hidden>跳至第 <input type="number" min="1" step="1" inputmode="numeric" aria-label="结果表格跳转页码" data-lingyun-page data-collect-page> 页 <button type="button" class="ml-btn" data-lingyun-jump data-collect-jump>跳转</button></label>
      </div>
      <section class="ml-shipping-scan" data-shipping-scan hidden aria-label="发货SN逐邮件扫描明细"><h3>逐邮件扫描明细 <span data-scan-count></span></h3><div class="ml-shipping-scan-grid"><table><thead><tr><th>发件人</th><th>邮件名</th><th>SN数据量</th><th>发货清单数据量</th><th>是否符合条件</th></tr></thead><tbody data-scan-rows></tbody></table></div><div class="ml-collect-pager" data-scan-pager><button type="button" class="ml-btn" data-scan-prev>上一页</button><span data-scan-page-info></span><button type="button" class="ml-btn" data-scan-next>下一页</button></div></section>
      <details class="ml-collect-scope" hidden><summary></summary><ul></ul></details>
      <details class="ml-collect-attachments" hidden><summary></summary><ul></ul></details>
      <details class="ml-collect-issues" hidden><summary></summary><ul></ul></details>
      <details class="ml-collect-mails" hidden aria-label="符合条件表格对应邮件"><summary><strong>符合条件表格对应的邮件</strong><span data-mail-total></span></summary><p data-mail-note></p><div class="ml-collect-mail-list"></div><button type="button" class="ml-btn" data-mail-more hidden>加载更多邮件</button></details>
      <details class="ml-collect-live" data-collect-live hidden aria-label="执行详情">
        <summary class="ml-collect-live-head"><strong>执行详情</strong><span data-live-count></span><button class="ml-btn ml-copy-log" type="button" data-copy-log disabled>复制 LOG</button></summary>
        <ol class="ml-collect-live-list" data-live-list></ol>
      </details>
    </form>`;
  root.append(dialog);
  const clearButtons=[...dialog.querySelectorAll('[data-project-clear]')];
  const runButtons=[...dialog.querySelectorAll('[data-project-run]')];
  const projects=[...dialog.querySelectorAll('[data-collect-project]')];
  const status = dialog.querySelector("[role=status]");
  const grid = dialog.querySelector("[role=tabpanel]");
  const pager = dialog.querySelector(".ml-collect-pager");
  const jump=dialog.querySelector('.ml-lingyun-jump'),jumpInput=dialog.querySelector('[data-lingyun-page]'),jumpButton=dialog.querySelector('[data-lingyun-jump]');
  const exportArea=dialog.querySelector('.ml-lingyun-export'),exportButton=dialog.querySelector('[data-lingyun-export]');
  const issues = dialog.querySelector('.ml-collect-issues');
  const scopeDetails=dialog.querySelector('.ml-collect-scope'),attachmentDetails=dialog.querySelector('.ml-collect-attachments');
  const livePanel=dialog.querySelector('[data-collect-live]'),liveList=dialog.querySelector('[data-live-list]'),liveCount=dialog.querySelector('[data-live-count]'),copyLogButton=dialog.querySelector('[data-copy-log]');
  const scanPanel=dialog.querySelector('[data-shipping-scan]'),scanRows=dialog.querySelector('[data-scan-rows]'),scanCount=dialog.querySelector('[data-scan-count]'),scanPrev=dialog.querySelector('[data-scan-prev]'),scanNext=dialog.querySelector('[data-scan-next]'),scanInfo=dialog.querySelector('[data-scan-page-info]');
  let scanPage=0;const scannedMails=new Map();
  function paintScan(){
    if(!scanPanel)return;const rows=[...scannedMails.values()];scanPanel.hidden=projectForKey(key)!=='shipping_sn'||!rows.length;
    const max=Math.max(1,Math.ceil(rows.length/40));scanPage=Math.min(scanPage,max-1);scanRows.innerHTML=mlShippingScanRowsHtml(rows.slice(scanPage*40,(scanPage+1)*40));scanCount.textContent='（'+rows.length+'封，已完成 '+rows.filter(r=>r.state!=='pending').length+'封）';scanInfo.textContent='第 '+(scanPage+1)+' / '+max+' 页';scanPrev.disabled=scanPage===0;scanNext.disabled=scanPage===max-1;
  }
  scanPrev.onclick=()=>{if(scanPage>0){scanPage--;paintScan();}};scanNext.onclick=()=>{if((scanPage+1)*40<scannedMails.size){scanPage++;paintScan();}};
  let liveLogs=[],liveLogging=false,liveLastProgress='',liveMeta='',unsubMailLog=()=>{},liveHeartbeat=null,liveStarted=0,liveLastAt=0,liveEnded=0;
  const livePending=new Map(),copyLogButtons=[copyLogButton,dialog.querySelector('[data-copy-log-top]')];
  const appendLiveLog=(entry,local=false)=>{
    if(!entry)return;const message=String(entry.message||'').trim();if(!message)return;
    const rec={...entry,at:Number(entry.at)||Date.now(),message,status:entry.status||entry.kind||'info'};
    if(entry.phase==='start'&&entry.operation)livePending.set(entry.operation,rec);
    if(entry.phase==='end'&&entry.operation)livePending.delete(entry.operation);
    if(rec.status!=='wait')liveLastAt=Date.now();liveLogs.push(rec);
    const li=document.createElement('li');li.className='ml-live-item ml-live-'+rec.status;
    const timeEl=document.createElement('time');timeEl.textContent=new Date(rec.at).toLocaleTimeString('zh-CN',{hour12:false});
    const msgEl=document.createElement('span');msgEl.textContent=message;li.append(timeEl,msgEl);liveList.append(li);
    while(liveList.children.length>300)liveList.firstElementChild.remove();
    liveList.scrollTop=liveList.scrollHeight;liveCount.textContent='共 '+liveLogs.length+' 条 · 展示最近 '+liveList.children.length+' 条';copyLogButtons.forEach(b=>b.disabled=false);
  };
  const beginLiveRun=(target,chosen,range)=>{
    liveLogging=true;liveLogs=[];livePending.clear();liveLastProgress='';liveStarted=liveLastAt=Date.now();liveEnded=0;liveList.replaceChildren();liveCount.textContent='共 0 条';copyLogButtons.forEach(b=>b.disabled=true);livePanel.hidden=false;livePanel.open=true;
    liveMeta=`目标=${projectTitle(target)}；文件夹=${chosen.join('、')||'无'}；时间筛选=${range?mlTimeRangeText(range):'无'}；缓存方式=逐邮件KEY自动复用；版本=6.66/cache15；页面=${location.origin+location.pathname}`;
    clearInterval(liveHeartbeat);liveHeartbeat=setInterval(()=>{if(!liveLogging)return;const pending=[...livePending.values()].map(r=>r.message+'（'+Math.round((Date.now()-r.at)/1000)+'秒）');appendLiveLog({message:'[等待诊断] 已运行 '+Math.round((Date.now()-liveStarted)/1000)+' 秒 · 距上次实际进展 '+Math.round((Date.now()-liveLastAt)/1000)+' 秒 · '+(pending.length?'正在等待：'+pending.join('；'):'当前阶段：'+(states[target]?.status||liveLastProgress||'尚未返回进度')),status:'wait'});},10000);
    appendLiveLog({at:Date.now(),message:'开始执行：'+liveMeta,status:'start'});
  };
  const copyLiveLog=async(event)=>{
    event?.preventDefault();event?.stopPropagation();
    const text=['=== 邮件数据收集执行日志 ===','任务：'+liveMeta,'当前状态：'+(states[runningProject||projectForKey(key)]?.status||''),'运行耗时：'+Math.round(((liveEnded||Date.now())-liveStarted)/1000)+' 秒','待完成：'+[...livePending.values()].map(r=>r.message).join('；'),'--- 日志（完整本次记录） ---',...liveLogs.map(r=>new Date(r.at).toISOString()+' ['+r.status+'] '+r.message+(r.file?' | 文件='+r.file:'')+(r.folder?' | 文件夹='+r.folder:'')+(r.operation?' | 操作='+r.operation:'')+(r.elapsed!=null?' | 耗时ms='+r.elapsed:''))].join('\n');
    let copied=false;try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(text);copied=true;}}catch(e){}
    if(!copied){try{const ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.left='-9999px';dialog.append(ta);ta.select();copied=document.execCommand('copy');ta.remove();}catch(e){}}
    toast(copied?'执行日志已复制，可以直接粘贴发给助手排查':'复制失败，请手动选中日志复制');
  };
  copyLogButtons.forEach(b=>b.onclick=copyLiveLog);
  if(typeof MLMailCache!=='undefined'&&typeof MLMailCache.onLog==='function')unsubMailLog=MLMailCache.onLog((rec,acct)=>{if((liveLogging||ML_COLLECT_OWNER==='auto')&&String(acct)===String(account)){if(ML_COLLECT_OWNER==='auto')livePanel.hidden=false;appendLiveLog(rec);if((runningProject==='shipping_sn'||ML_COLLECT_OWNER==='auto')&&rec.mail_result){const row=rec.mail_result;scannedMails.set(JSON.stringify([row.folder,row.uid]),row);paintScan();}}});
  const tabs = [...dialog.querySelectorAll(".ml-collect-tabs:not(.ml-lingyun-tabs) [role=tab]")];
  const lingyunTablist=dialog.querySelector('.ml-lingyun-tabs'),lingyunTabs=[...lingyunTablist.querySelectorAll('[role=tab]')];
  let lingyunFilter='contains';const lingyunPages={contains:0,other:0};
  const account = ML.active;
  const shippingUpload=dialog.querySelector('[data-shipping-upload]'),shippingFile=dialog.querySelector('[data-shipping-file]');
  let shippingLookup=null,lookupLoading=true;
  const lookupReady=(demo?Promise.resolve(null):mlCollectCacheGet(mlShippingLookupKey(account))).then(value=>{shippingLookup=value;}).catch(e=>{shippingUpload.title='读取上次关联Excel失败：'+e.message;}).finally(()=>{lookupLoading=false;syncOptions();});
  const size = 40;
  const folderChoices=[...dialog.querySelectorAll('[data-collect-root]')];
  const timeInputs=[...dialog.querySelectorAll('[data-time-from],[data-time-to]')];
  const selections=()=>Object.fromEntries(projects.map(project=>[project.dataset.collectProject,[...project.querySelectorAll('[data-collect-root]:checked')].map(input=>input.dataset.collectRoot)]));
  const timeRange=kind=>({from:dialog.querySelector('[data-time-from="'+kind+'"]').value,to:dialog.querySelector('[data-time-to="'+kind+'"]').value});
  const timeRanges=()=>Object.fromEntries(projects.map(project=>[project.dataset.collectProject,timeRange(project.dataset.collectProject)]));
  const validateTimeRange=(kind,report=false)=>{const r=timeRange(kind),bad=!!r.from&&!!r.to&&r.from>r.to;for(const input of timeInputs.filter(i=>i.dataset.project===kind))input.setCustomValidity(bad?'开始日期不能晚于结束日期':'');if(bad&&report)timeInputs.find(i=>i.dataset.project===kind).reportValidity();return bad?'开始日期不能晚于结束日期':'';};
  const selectedOptions=()=>new Set(Object.entries(selections()).filter(([,roots])=>roots.length).map(([kind])=>kind));
  const titles = { sn: "SN 汇总表", shipping: "发货清单总表",lingyun:'凌云商务',logistics:'跨越物流截图' };
  let key = "sn", busy = false, runningProject = null,clearing=false;
  const states = Object.fromEntries(Object.entries(folderPreferenceErrors).map(([project,message])=>[project,{warn:true,status:'文件夹设置读取失败：'+message}]));
  const projectForKey=k=>k==='sn'||k==='shipping'?'shipping_sn':k;
  const projectTitle=p=>p==='shipping_sn'?'发货&SN表汇总':p==='logistics'?'跨越物流截图':'凌云商务';
  const pages = { sn: 0, shipping: 0,lingyun:0,logistics:0 };
  const syncOptions=()=>{shippingUpload.disabled=busy||clearing||lookupLoading;shippingUpload.textContent=lookupLoading?'加载 Excel…':shippingLookup?'更换 Excel':'上传 Excel';if(shippingLookup)shippingUpload.title='已保存关联表：'+shippingLookup.filename+' · '+shippingLookup.records.length+' 行（当前邮箱）';const selected=selectedOptions();for(const button of clearButtons)button.disabled=busy||clearing;for(const input of timeInputs)input.disabled=busy;for(const clear of dialog.querySelectorAll('[data-time-clear]'))clear.disabled=busy;for(const tab of tabs)tab.hidden=false;for(const button of runButtons){const target=button.dataset.projectRun;button.disabled=busy||clearing||!selected.has(target);button.textContent=busy&&runningProject===target?'执行中…':'执行';button.title=busy?'正在执行'+projectTitle(runningProject)+'，请等待完成':!selected.has(target)?'请先选择'+projectTitle(target)+'的文件夹':'执行'+projectTitle(target)+'：所选文件夹及全部子文件夹';}for(const project of projects){const roots=[...project.querySelectorAll('[data-collect-root]:checked')].map(input=>mlFolderLabel(input.dataset.collectRoot));project.querySelector('[data-selected-label]').textContent=roots.length?roots.length+'个：'+roots.join('、'):'请选择文件夹（可多选）';project.querySelector('summary').title=roots.join('、');}};
  function paintDiagnostics(){
    const state=states[projectForKey(key)],report=state?.report;
    status.textContent=state?.status||'当前任务：'+projectTitle(projectForKey(key))+'。执行时读取所选文件夹及全部子文件夹的最新邮件列表，按邮件KEY复用解析缓存；未命中才解析正文表格、普通附件和正文内嵌文件；支持 XLTX 等 Excel 格式。仅更新当前任务，其他任务结果保留。';
    status.classList.toggle('warn',!!state?.warn);
    issues.hidden=scopeDetails.hidden=attachmentDetails.hidden=true;
    if(!report)return;
    scopeDetails.hidden=!report.scope?.length;scopeDetails.querySelector('summary').textContent=`查看扫描目录（${report.scope?.length||0}）`;
    scopeDetails.querySelector('ul').innerHTML=(report.scope||[]).map(s=>`<li>${mlEsc(mlFolderLabel(s.folder||''))} · ${s.status==='failed'?'数量未知':(s.scanned_mail||0)+' 封'} · ${s.status==='failed'?'扫描失败（邮件数量未知）':s.status==='partial'?'部分未完成':s.selectable===false?'仅目录容器':'已扫描'}</li>`).join('');
    attachmentDetails.hidden=!report.attachments?.length;attachmentDetails.querySelector('summary').textContent=`查看附件扫描明细（${report.attachments?.length||0}）`;
    attachmentDetails.querySelector('ul').innerHTML=(report.attachments||[]).map(a=>`<li>${mlEsc([mlFolderLabel(a.folder||''),a.subject,a.file,a.message||a.status].filter(Boolean).join(' · '))}</li>`).join('');
    if(report.issue_count){issues.hidden=false;issues.open=true;issues.querySelector('summary').textContent=`查看未完成项（${report.issues?.length||0}${report.issue_count>(report.issues?.length||0)?' / '+report.issue_count:''}）`;issues.querySelector('ul').innerHTML=(report.issues||[]).map(item=>`<li>${mlEsc([mlFolderLabel(item.folder||''),item.subject,item.file,item.message].filter(Boolean).join(' · '))}</li>`).join('');}
  }

  const mailSection=dialog.querySelector('.ml-collect-mails');
  let shownMail=80,mailReport=null;
  function paintMailList(){
    const state=states.logistics,report=state?.report;mailSection.hidden=key!=='logistics'||!report;
    if(mailSection.hidden)return;
    if(mailReport!==report){mailReport=report;shownMail=80;mailSection.open=false;}
    const mails=mlLogisticsMailList(report),visible=mails.slice(0,shownMail);
    const unresolved=mails.filter(mail=>!mail.identified).length;
    mailSection.querySelector('[data-mail-total]').textContent=unresolved?'已定位 '+(mails.length-unresolved)+' 封 · '+unresolved+' 项来源待核对':'共 '+mails.length+' 封';
    mailSection.querySelector('[data-mail-note]').textContent=state.warn?'仅列已成功读取的匹配邮件，本次执行存在未完成项或保留上次结果，暂不能视为完整结果。':mails.length?'同一邮件的多张表只列一次；点击查看邮件会打开原邮件，并按正常阅读流程标为已读。':'没有符合条件表格对应的邮件。';
    if(unresolved)mailSection.querySelector('[data-mail-note]').textContent+=' 部分来源缺少目录或邮件定位，单独列出待核对，不按主题猜测合并。';
    const list=mailSection.querySelector('.ml-collect-mail-list');list.replaceChildren();
    for(const mail of visible){const item=document.createElement('article');item.className='ml-collect-mail-item';const title=document.createElement('strong');title.textContent=mail.subject;const meta=document.createElement('span');meta.textContent=[mail.folder?mlFolderLabel(mail.folder):'目录未知',mail.sent_at||'时间未知',mail.from,mail.table_count+' 张表',mail.rows+' 行'].filter(Boolean).join(' · ');const button=document.createElement('button');button.type='button';button.className='ml-btn';button.textContent='查看邮件';button.disabled=busy||!mail.identified||demo;button.title=!mail.identified?'来源缺少邮件定位，无法打开':busy?'请等待归集完成':'打开原邮件（会标记已读）';
      button.onclick=async()=>{if(busy||account!==ML.active||demo!==ML.demo||!mlIsFolderVisible(mail.folder))return;if(!mlAllFolders().some(f=>f.name===mail.folder&&f.selectable!==false))return;dialog.close();if(ML.folder===mail.folder)await mlLoad();else await mlPickFolder(mail.folder);if(account!==ML.active||ML.folder!==mail.folder)return;await mlOpen(mail.uid);};
      item.append(title,meta,button);list.append(item);
    }
    const more=mailSection.querySelector('[data-mail-more]');more.hidden=shownMail>=mails.length;more.textContent='加载更多邮件（已显示 '+visible.length+' / '+mails.length+'）';
  }
  mailSection.querySelector('[data-mail-more]').onclick=()=>{shownMail+=80;paintMailList();};
  const currentRows=()=>{const rows=states[projectForKey(key)]?.report?.[key]?.rows||[];return key==='lingyun'?rows.filter(r=>r.group===lingyunFilter):rows;};
  const pageCount=()=>Math.max(1,Math.ceil(currentRows().length/size));
  const currentPage=()=>key==='lingyun'?lingyunPages[lingyunFilter]:pages[key];
  const setPage=p=>{const page=Math.max(0,Math.min(pageCount()-1,p));if(key==='lingyun')lingyunPages[lingyunFilter]=page;else pages[key]=page;};
  const paintPager=(total)=>{const count=Math.max(1,Math.ceil(total/size)),page=currentPage();pager.hidden=false;jump.hidden=false;jumpInput.max=String(count);jumpInput.value=String(page+1);jumpInput.setAttribute('aria-label',titles[key]+'跳转页码');jumpInput.disabled=jumpButton.disabled=busy||!total;pager.querySelector('span').textContent=`第 ${page+1} / ${count} 页 · ${key==='lingyun'?'当前分类 ':''}${total} ${key==='lingyun'?'封邮件':'行'}`;pager.querySelector('[data-step="-1"]').disabled=busy||!total||page<=0;pager.querySelector('[data-step="1"]').disabled=busy||!total||page>=count-1;};
  function paint() {
    paintScan();
    paintMailList();
    const state=states[projectForKey(key)];if(state?.report&&key==='sn')state.report=mlNormalizeSnShipDates(state.report);if(state?.report&&key==='shipping')state.report=mlNormalizeShippingOrderDates(state.report);const data=state?.report;
    const isRunning=busy&&runningProject===projectForKey(key);
    const table = data?.[key];
    const displayColumns=mlCollectColumns(table?.fields||[],key,account);
    const bindColumns=()=>mlBindCollectColumnDrag(grid,table.fields,key,account,()=>!busy&&!clearing&&ML.active===account,()=>{const left=grid.scrollLeft,top=grid.scrollTop;paint();grid.scrollLeft=left;grid.scrollTop=top;},error=>toast('列顺序保存失败：'+error.message));
    paintDiagnostics();syncOptions();
    tabs.forEach((tab) => {
      const selected = tab.dataset.key === key;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const tabData=states[projectForKey(tab.dataset.key)]?.report;
      tab.textContent = titles[tab.dataset.key] + (tabData ? `（${tabData[tab.dataset.key]?.record_count??tabData[tab.dataset.key]?.rows?.length??0}）` : "");
    });
    exportArea.hidden=false;exportButton.disabled=busy||clearing||!table?.rows?.length;exportButton.textContent=key==='lingyun'?'导出当前面板 Excel（两个 Sheet）':'导出当前面板 Excel';exportButton.title=busy?'请等待归集完成':!table?.rows?.length?'当前面板没有可导出的数据':key==='lingyun'?'导出凌云商务两类全部记录（两个 Sheet），不限当前分类或页码':'导出当前面板的全部记录，不限当前分页'+(state?.warn?'；本次扫描未完成或保留上次结果':'');
    setPage(currentPage());jump.hidden=true;jumpInput.disabled=jumpButton.disabled=true;jumpInput.setCustomValidity('');
    lingyunTablist.hidden=key!=='lingyun';
    for(const tab of lingyunTabs){const selected=tab.dataset.lingyunFilter===lingyunFilter;tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1;const count=(states.lingyun?.report?.lingyun?.rows||[]).filter(row=>row.group===tab.dataset.lingyunFilter).length;tab.textContent=(tab.dataset.lingyunFilter==='contains'?'包含 ':'不包含 ')+'amyliang@tencent.com（'+count+'）';}
    grid.setAttribute("aria-labelledby", key==='lingyun'?'ml-lingyun-'+lingyunFilter:`ml-collect-${key}`);
    grid.setAttribute("aria-busy", String(isRunning));
    pager.hidden = true;
    if(key==='lingyun'){
      if(!table?.fields?.length||!table.rows.length){const tr=data?.time_filters?.lingyun?mlTimeRangeText(data.time_filters.lingyun):'';grid.innerHTML='<p class="ml-collect-empty">'+mlEsc(isRunning?'正在扫描凌云商务邮件…':state?.warn?'扫描尚未完整，请查看未完成项，不能据此判断没有匹配记录。':data?(tr?'所选时间范围（'+tr+'）内未收集到标题包含“凌云光技术股份有限公”的邮件。':'未收集到标题包含“凌云光技术股份有限公”的邮件。'):'请选择凌云商务文件夹后执行。标题包含“凌云光技术股份有限公”即纳入，每封邮件一条记录，收件人、全部抄送人、主题和机房地址放在四列中；“送货机房”或“IDC”统一取第一个有效值，不拼接；不读取转发信息。')+'</p>';return;}
      const filtered=table.rows.filter(row=>row.group===lingyunFilter);
      if(!filtered.length){grid.innerHTML='<p class="ml-collect-empty">当前分类没有匹配邮件。</p>';return;}
      const page=lingyunPages[lingyunFilter];
      const rows=filtered.slice(page*size,(page+1)*size);
      const body=rows.map(row=>{const c=new Map(row.cells),refs=row.sources||[row.source],title=[...new Set(refs.flatMap(ref=>{const source=data.sources[ref]||{};return [source.folder,source.subject,source.file,source.sheet].filter(Boolean);}))].join(' · ');return '<tr data-lingyun-mail="'+mlEsc(JSON.stringify([row.folder,row.uid]))+'" data-lingyun-category="'+mlEsc(row.group)+'">'+displayColumns.map(column=>'<td title="'+mlEsc(title)+'">'+mlEsc(c.get(column.index))+'</td>').join('')+'</tr>';}).join('');
      grid.innerHTML='<table class="ml-lingyun-table ml-lingyun-mail-table"><thead><tr>'+displayColumns.map(mlDraggableHeader).join('')+'</tr></thead><tbody>'+body+'</tbody></table>';
      grid.scrollTop=0;grid.scrollLeft=0;
      bindColumns();paintPager(filtered.length);return;
    }
    if (!table?.fields?.length||!table.rows?.length) {
      const tr=data?.time_filters?.[projectForKey(key)]?mlTimeRangeText(data.time_filters[projectForKey(key)]):'';
      grid.innerHTML = `<p class="ml-collect-empty">${isRunning ? "正在读取当前任务所选文件夹及全部子文件夹的邮件表格…" : state?.warn ? "扫描尚未完整完成，不能据此判断没有匹配的表格。请查看具体原因；上次成功数据会保留。" : data ? tr?'所选时间范围（'+mlEsc(tr)+'）内暂未收集到此类表格数据。':key==='logistics'?'暂未收集到符合物流表格结构的数据（有表头或无表头）。':'暂未收集到此类表格数据。' : "在各项目下选择文件夹后执行。跨越物流截图读取有表头或无表头物流表格，合并单元格展开，公用地址、联系人、电话逐行展示；凌云商务按公司标题与抄送人分类汇总。"}</p>`;
      return;
    }
    const start = pages[key] * size;
    const rows = table.rows.slice(start, start + size);
    // Render only the current page; all sheet content and source names are untrusted text.
    grid.innerHTML = `<table><thead><tr>${displayColumns.map(mlDraggableHeader).join('')}</tr></thead>
      <tbody>${rows.map((r) => {
        const s = data.sources[r.source];
        const source = `${s.folder?mlFolderLabel(s.folder)+' · ':''}${s.subject?.trim() || "（无主题）"} - ${s.sent_at || "发件时间未知"}`;
        const detail = `${s.file} / ${s.sheet} · 第 ${r.line} 行`+(r.address_original?.length?' · 原地址内容：'+r.address_original.map(a=>a.value).join('；'):'');
        const values = new Map(r.cells);
        return `<tr>${displayColumns.map(column=>column.index<0?`<td class="ml-collect-source" title="${mlEsc(detail)}">${mlEsc(source)}</td>`:`<td>${mlEsc(values.get(column.index))}</td>`).join('')}</tr>`;
      }).join("")}</tbody></table>`;
    grid.scrollTop = 0;
    grid.scrollLeft = 0;
    bindColumns();paintPager(table.rows.length);
  }

  dialog.querySelector('[data-base-sync]').onclick=async()=>{const tab='shipping';try{if(busy||clearing)throw Error('正在执行或导入Excel，请完成后再同步');if(typeof hanaBaseOpen!=='function')throw Error('同步组件未加载，请刷新页面');await hanaBaseOpen({module:'mail',configOnly:true,account,check:()=>{if(account!==ML.active||demo!==ML.demo)throw Error('邮箱账号已变化，请重新打开');if(busy||clearing)throw Error('正在归集或导入数据，请完成后再同步');},source:titles.shipping,cacheKey:mlBaseCacheKey(account,'shipping'),snapshot:()=>mlShippingAppendSnapshot(states.shipping_sn?.report,demo)});}catch(e){status.textContent=e.message;status.classList.add('warn');}};
  dialog.querySelector("[data-ky-query]").onclick = () => mlKyQueryOpen();
  dialog.querySelector("[data-close]").onclick = () => dialog.close();
  dialog.addEventListener("close", () => { liveLogging=false;clearInterval(liveHeartbeat);unsubMailLog();dialog.remove(); }, { once: true });
  for (const tab of tabs) {
    tab.onclick = () => { key = tab.dataset.key; paint(); };
    tab.onkeydown = (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const visible=tabs.filter(t=>!t.hidden),at=visible.indexOf(tab);
      const next=event.key==='Home'?visible[0]:event.key==='End'?visible[visible.length-1]:visible[(at+(event.key==='ArrowRight'?1:-1)+visible.length)%visible.length];
      next.click();
      next.focus();
    };
  }
  for(const tab of lingyunTabs){tab.onclick=()=>{lingyunFilter=tab.dataset.lingyunFilter;paint();};tab.onkeydown=event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const next=event.key==='Home'?lingyunTabs[0]:event.key==='End'?lingyunTabs[1]:lingyunTabs[1-lingyunTabs.indexOf(tab)];next.click();next.focus();};}
  function jumpToPage(){if(busy||!currentRows().length)return;const count=pageCount(),raw=jumpInput.value.trim(),page=Number(raw);if(!/^\d+$/.test(raw)||!Number.isSafeInteger(page)||page<1||page>count){jumpInput.setCustomValidity('请输入1到'+count+'之间的整数页码');jumpInput.reportValidity();return;}jumpInput.setCustomValidity('');setPage(page-1);paint();}
  jumpButton.onclick=jumpToPage;jumpInput.oninput=()=>jumpInput.setCustomValidity('');jumpInput.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();jumpToPage();}};
  exportButton.onclick=()=>{if(busy||clearing)return;try{const tab=key,state=states[projectForKey(tab)],report=state?.report;if(account!==ML.active||demo!==ML.demo)throw Error('邮箱账号已变化，请重新打开数据收集');const retained=!!state.warn&&!report?.issue_count;const name=tab==='lingyun'?mlDownloadLingyunExcel(report,!!demo,retained):mlDownloadPanelExcel(report,tab,!!demo,retained);const rows=report[tab]?.rows?.length||0;status.textContent='已发起下载：'+name+' · '+(tab==='lingyun'?'两个Sheet共 '+rows+' 条':'共 '+rows+' 行')+(state.warn?' · 仅已取得的数据或保留的上次结果，扫描未完整':'')+(tab==='lingyun'&&report.metadata_missing?' · 收件/抄送元数据未完整':'');status.classList.toggle('warn',!!state.warn||(tab==='lingyun'&&!!report.metadata_missing));}catch(e){status.textContent='导出失败：'+e.message;status.classList.add('warn');}};
  pager.querySelectorAll("[data-step]").forEach((button) => {
    button.onclick = () => {if(busy||button.disabled||!currentRows().length)return;setPage(currentPage()+Number(button.dataset.step));paint();};
  });
  const changed=event=>{if(busy||!event)return;const project=event.target.dataset.project;const state=states[project]||{};validateTimeRange(project);states[project]={...state,status:projectTitle(project)+'的筛选条件已改变，点击执行后仅更新该任务；已有结果保留。'};syncOptions();paint();};
  for(const input of folderChoices){input.onchange=function(event){
    if(busy||clearing)return;if(account!==ML.active||demo!==ML.demo){toast('邮箱账号已变化，请重新打开数据收集');return;}
    const project=this.dataset.project;
    try{mlSaveCollectFolderPreference(demo?'demo':account,project,selections()[project]||[]);delete folderPreferenceErrors[project];changed(event||{target:this});}
    catch(e){folderPreferenceErrors[project]=e.message;states[project]={...states[project],warn:true,status:'文件夹设置未保存：'+e.message+'；重新打开后可能无法恢复，请重新设置。'};paint();}
  };}
  for(const input of timeInputs){input.onchange=input.oninput=function(event){changed(event||{target:this});};}
  for(const clear of dialog.querySelectorAll('[data-time-clear]'))clear.onclick=()=>{if(busy)return;const kind=clear.dataset.timeClear;dialog.querySelector('[data-time-from="'+kind+'"]').value='';dialog.querySelector('[data-time-to="'+kind+'"]').value='';changed({target:clear});};
  for(const project of projects)project.addEventListener('toggle',()=>{if(project.open)for(const other of projects)if(other!==project)other.open=false;});
  dialog.addEventListener('click',e=>{if(!e.target.closest('[data-collect-project]'))for(const project of projects)project.open=false;});
  dialog.addEventListener('keydown',e=>{if(e.key==='Escape'&&projects.some(p=>p.open)){e.preventDefault();e.stopPropagation();for(const p of projects)p.open=false;}});
  async function executeProject(target) {
    if(busy||clearing)return;
    if(ML_COLLECT_OWNER==='auto'){toast('自动归集正在运行，请等待完成');return;}
    const blocked=folderPreferenceErrors[target]?'文件夹设置未保存，请重新选择：'+folderPreferenceErrors[target]:account!==ML.active||demo!==ML.demo?'邮箱账号已变化，请关闭数据收集后重新打开':!(selections()[target]||[]).length?'请先选择'+projectTitle(target)+'的文件夹':(selections()[target]||[]).some(root=>!root||!mlIsFolderVisible(root)||!mlAllFolders().some(f=>f.name===root))?'已保存文件夹当前不可用，原设置已保留，请恢复文件夹或重新设置':validateTimeRange(target,true)?'开始日期不能晚于结束日期':target==='lingyun'&&typeof MLLingyun==='undefined'?'凌云商务解析组件未加载，请更新完整前端并刷新页面（需要 mail-lingyun.js）':'';
    if(blocked){key=target==='shipping_sn'?'sn':target;states[target]={...states[target],warn:true,status:blocked};paint();return;}
    const chosen=selections()[target]||[];
    const ranges=timeRanges();
    const range=mlNormalizeTimeRange(ranges[target]);
    const logistics=target==='logistics';
    const selection={shipping_sn:[],lingyun:[],logistics:[],[target]:chosen.slice(),ranges};
    key=target==='shipping_sn'?(projectForKey(key)==='shipping_sn'?key:'sn'):target;
    if(target==='shipping_sn'){scannedMails.clear();scanPage=0;}
    busy = true;runningProject=target;
    const previous=states[target]||{};
    states[target]={...previous,warn:false,status:'正在执行 '+projectTitle(target)+'，其他任务结果保持不变。'};
    folderChoices.forEach(o=>o.disabled=true);projects.forEach(p=>p.open=false);
    runButtons.forEach(button=>button.disabled=true);
    paint();
    beginLiveRun(target,chosen,range);
    const reportProgress=text=>{
      states[target].status=text;if(projectForKey(key)===target)paintDiagnostics();
      if(liveLogging){const brief=String(text||'').replace(/ · 已等待 .*$/,'');if(brief&&brief!==liveLastProgress){liveLastProgress=brief;appendLiveLog({at:Date.now(),message:'[进度] '+brief,status:brief.includes('等待')?'wait':'progress'});}}
    };
    try {
      if(target==='shipping_sn')await lookupReady;
      let r,cacheNote='';
      // Always enumerate the selected folders again so new mail is not hidden by
      // an old whole-panel snapshot. Per-mail KEY/value cache avoids re-parsing.
      if (demo) {
        r = { success: true, data: mlDemoCollection(demo) };
      } else {
        r = {success:true,data:await mlCollectProjects(account,selection,reportProgress)};
      }
      if (!r?.success || !r.data) throw new Error(r?.message || "数据收集失败");
      if (!dialog.open || !dialog.isConnected || account !== ML.active || demo !== ML.demo) return;
      let data = demo&&logistics?mlLogisticsCollection(r.data):r.data;
      let kyNote='';
      if(target==='shipping_sn'&&!demo){
        reportProgress('邮件表格解析完成 · 正在获取跨越物流关联结果…');
        const found=await mlFindLogisticsTableForShipping(states,account,selections().logistics,mlNormalizeTimeRange(ranges.logistics));
        const enriched=await mlEnrichShippingWithKy(data,found?.table||null,reportProgress);
        data=enriched.report;kyNote=mlKyEnrichStatusNote(enriched.stats);
        const pickup=mlEnrichShippingPickup(data,found?.table||null,found?.sources||[]);data=pickup.report;kyNote+=mlShippingPickupNote(pickup.stats);
        data=mlEnrichSnWithShippingPo(data).report;
      }
      if(target==='shipping_sn')data=mlNormalizeShippingOrderDates(mlNormalizeSnShipDates(data));
      if(target==='shipping_sn'){await lookupReady;const linked=mlEnrichShippingWithLookup(data,shippingLookup);data=linked.report;kyNote+=mlShippingLookupNote(linked.stats,!!shippingLookup);}
      if(!dialog.open||!dialog.isConnected||account!==ML.active||demo!==ML.demo)return;
      if(target==='shipping_sn')for(const row of data.mail_results||[])scannedMails.set(JSON.stringify([row.folder,row.uid]),row);
      states[target]={report:data,warn:data.issue_count>0||(target==='shipping_sn'&&(data.shipping_lookup_stats?.conflict>0||data.shipping_pickup_stats?.conflict>0||data.shipping_ky_stats?.conflict>0)),status:''};
      for(const tabKey of target==='shipping_sn'?['sn','shipping']:[target])pages[tabKey]=0;
      if(target==='lingyun'){lingyunPages.contains=lingyunPages.other=0;}
      let cacheOut='';
      if(!demo){
        if(!data.issue_count){
          reportProgress('整理完成 · 正在保存面板结果至本地缓存…');
          try{await mlCollectCachePut(mlCollectCacheKey(account,target),{roots:mlCollectCacheRoots(chosen),range:range||{from:'',to:''},savedAt:Date.now(),data});cacheOut=' · 已保存到本地缓存';}
          catch(e){cacheOut=' · 本地缓存保存失败：'+e.message;}
        }else cacheOut=' · 本次未完整完成，未覆盖本地缓存';
      }
      if(target==='logistics'&&!demo&&states.shipping_sn?.report){
        const prev=states.shipping_sn,ky=await mlEnrichShippingWithKy(prev.report,data.logistics,reportProgress),pickup=mlEnrichShippingPickup(ky.report,data.logistics,data.sources||[]);
        states.shipping_sn={...prev,report:pickup.report,warn:!!prev.warn||pickup.stats.conflict>0||ky.stats.conflict>0||!!ky.stats.error,status:prev.status+mlKyEnrichStatusNote(ky.stats)+mlShippingPickupNote(pickup.stats)};
        if(!demo){try{const saved=await mlCollectCacheGet(mlCollectCacheKey(account,'shipping_sn'));if(saved&&!saved.data?.issue_count&&!pickup.report.issue_count)await mlCollectCachePut(mlCollectCacheKey(account,'shipping_sn'),{...saved,data:pickup.report,savedAt:Date.now()});}catch(e){kyNote+=' · 物流关联面板缓存保存失败：'+e.message;}}
      }
      const failedDirs=(data.scope||[]).filter(s=>s.status==='failed').length;
      states[target].status = projectTitle(target)+' · '+`扫描 ${data.scope?.length||1} 个目录 · ${failedDirs?'已读取 ':''}${data.matching_mail} 封邮件${failedDirs?'（'+failedDirs+' 个目录读取失败，邮件总数未知）':''} · ${data.attachment_count??data.excel_files} 个附件 · 缓存命中 ${data.cache_hits||0} 封 · 本次解析 ${data.cache_misses||0} 封 · 找到 ${data.excel_files} 个 Excel · 成功读取 ${data.parsed_files} 个` +
        (logistics?` · 正文表格内容 ${data.body_tables?.length||0} 份 · 物流表格 ${data.logistics?.rows?.length||0} 行`:'')+
        (target==='lingyun'?` · 标题匹配 ${data.matched_mail||0} 封 · 含指定抄送 ${data.lingyun?.groups?.[0]?.count||0} 条 · 无抄送或不含 ${data.lingyun?.groups?.[1]?.count||0} 条 · 每封邮件一条记录${data.metadata_missing?' · '+data.metadata_missing+' 封邮件未返回完整收件/抄送元数据，只显示已取得的邮箱；空抄送不代表确认没有抄送人，需运行新版后端补全':''}`:'')+
        (data.issue_count ? ` · 有 ${data.issue_count} 项未完成：${data.issues?.[0]?.message||'请查看下方原因'}` : "")+(range?` · 时间筛选 ${mlTimeRangeText(range)}（仅保留发送时间在范围内的记录；起点/终点均含当天）`:'')+kyNote+cacheOut+cacheNote;
      appendLiveLog({at:Date.now(),message:'任务完成：'+states[target].status,status:states[target].warn?'partial':'done'});
      if(projectForKey(key)===target)paintDiagnostics();
    } catch (e) {
      if(target==='shipping_sn')for(const [id,row]of scannedMails)if(row.state==='pending')scannedMails.set(id,{...row,state:'failed',error:e?.message||'本次扫描未完成'});
      states[target]={...previous,warn:true,status:e instanceof SyntaxError||e instanceof TypeError?'无法读取本机服务响应；此任务上次结果及其他任务结果均已保留。':e.message};
      appendLiveLog({at:Date.now(),message:'任务失败：'+(e?.name||'Error')+' · '+(e?.message||states[target].status)+(e?.stack?'\n'+String(e.stack).split('\n').slice(0,6).join('\n'):''),status:'error'});
    } finally {
      busy = false;runningProject=null;liveLogging=false;liveEnded=Date.now();clearInterval(liveHeartbeat);
      folderChoices.forEach(o=>o.disabled=false);syncOptions();
      if (dialog.open && dialog.isConnected) paint();
    }
  }
  for(const button of clearButtons)button.onclick=async()=>{
    if(busy||clearing)return;const target=button.dataset.projectClear;
    if(account!==ML.active||demo!==ML.demo){status.textContent='邮箱账号已变化，请重新打开数据收集';return;}
    clearing=true;button.textContent='清空中…';syncOptions();
    try{
      const result=demo?{count:0}:await MLMailCache.clearProject(account,target);
      if(!demo)await mlCollectCacheDelete(mlCollectCacheKey(account,target));
      delete states[target];for(const tab of target==='shipping_sn'?['sn','shipping']:[target])pages[tab]=0;
      if(target==='shipping_sn'){scannedMails.clear();scanPage=0;}if(target==='lingyun'){lingyunPages.contains=lingyunPages.other=0;}
      states[target]={status:projectTitle(target)+'缓存已清空：'+result.count+'条解析结果；下次执行将重新读取解析，其他项目缓存保留。',warn:false};
      key=target==='shipping_sn'?'sn':target;paint();toast(projectTitle(target)+'缓存已清空');
    }catch(e){states[target]={...states[target],warn:true,status:'清空缓存未完整完成：'+e.message+'；请核对后再执行。'};key=target==='shipping_sn'?'sn':target;paint();}
    finally{clearing=false;button.textContent='清空缓存';syncOptions();}
  };
  shippingUpload.onclick=()=>{if(!busy&&!clearing&&!lookupLoading)shippingFile.click();};
  shippingFile.onchange=async()=>{
    const file=shippingFile.files?.[0];if(!file||busy||clearing)return;
    clearing=true;syncOptions();
    try{
      if(account!==ML.active||demo!==ML.demo)throw Error('邮箱账号已变化，请重新打开数据收集');
      if(!mlIsExcelFile(file.name))throw Error('请选择Excel文件');if(!file.size||file.size>32*1024*1024)throw Error('Excel为空或超过32MiB');
      const parsed=await mlParseExcelInWorker(await file.arrayBuffer(),{mode:'shipping-lookup',file:file.name});
      const next={filename:file.name,records:parsed.records,tables:parsed.tables,savedAt:Date.now()};
      if(account!==ML.active||demo!==ML.demo||!dialog.isConnected)throw Error('页面或邮箱账号已变化，未保存关联Excel');
      const previous=states.shipping_sn||{},linked=previous.report?mlEnrichShippingWithLookup(previous.report,next):null;
      if(!demo){await mlCollectCachePut(mlShippingLookupKey(account),next);}
      shippingLookup=next;
      if(linked){states.shipping_sn={...previous,report:linked.report,status:'已上传 '+file.name+mlShippingLookupNote(linked.stats,true),warn:!!previous.warn||linked.stats.conflict>0};pages.shipping=0;
        if(!demo){const cached=await mlCollectCacheGet(mlCollectCacheKey(account,'shipping_sn'));if(cached&&!cached.data?.issue_count)await mlCollectCachePut(mlCollectCacheKey(account,'shipping_sn'),{...cached,data:mlEnrichShippingWithLookup(cached.data,next).report,savedAt:Date.now()});}
      }else states.shipping_sn={...previous,status:'已上传 '+file.name+' · '+next.records.length+' 行关联数据，执行发货&SN表汇总后按NPA匹配。',warn:false};
      key='shipping';paint();toast('关联Excel已加载并保存在当前邮箱的本地缓存');
    }catch(e){states.shipping_sn={...states.shipping_sn,status:'关联Excel导入未完整完成：'+e.message,warn:true};key='shipping';paint();}
    finally{clearing=false;shippingFile.value='';syncOptions();}
  };
  for(const button of runButtons)button.onclick=()=>mlAutoCollectLock(account,()=>executeProject(button.dataset.projectRun)).catch(e=>{status.textContent=e.message;status.classList.add('warn');});
  dialog.querySelector('form').onsubmit=event=>event.preventDefault();
  const restoreAutoReports=async event=>{if(event&&event.detail?.account!==account)return;if(busy||clearing||account!==ML.active||demo)return;for(const project of ['shipping_sn','logistics']){try{const cached=await mlCollectCacheGet(mlCollectCacheKey(account,project));if(busy||clearing||!dialog.isConnected||account!==ML.active)return;if(cached&&mlCollectCacheValid(project,cached.data)){states[project]={report:cached.data,warn:false,status:'已加载最近归集结果 · '+projectTitle(project)};}}catch(e){appendLiveLog({message:'恢复归集结果失败：'+e.message,status:'error'});}}paint();};
  window.addEventListener('mail-auto-collect-complete',restoreAutoReports);
  dialog.addEventListener('close',()=>window.removeEventListener('mail-auto-collect-complete',restoreAutoReports),{once:true});
  for(const button of clearButtons){const clear=button.onclick;button.onclick=()=>mlAutoCollectLock(account,clear).catch(e=>toast(e.message));}
  const uploadChanged=shippingFile.onchange;shippingFile.onchange=()=>mlAutoCollectLock(account,uploadChanged).catch(e=>toast(e.message));
  syncOptions();paint();
  dialog.showModal();void restoreAutoReports();
}

/* ---------------- 账号操作 ---------------- */

async function mlLogout() {
  if (ML.demo) {
    ML.demo = null;
    mlResetMailboxView();
    mlLoginView();
    return;
  }
  try {
    await apiPost("/api/modules/mail/logout", {});
  } catch (e) {
    /* 忽略 */
  }
  ML.items = [];
  ML.uid = 0;
  ML.view = "none";
  await mlRefreshAccounts();
  mlLoginView("", "已退出，记住的密码已清除。");
}

async function mlRemove(id) {
  if (ML.demo) return;
  try {
    await apiPost("/api/modules/mail/remove", { id });
  } catch (e) {
    /* 忽略 */
  }
  if (typeof MLMailCache !== 'undefined') { try { await MLMailCache.deleteAccount(id); } catch (e) {} }
  await mlRefreshAccounts();
  if (!ML.accounts.length) {
    ML.active = "";
    mlLoginView("", "账号已删除。");
    return;
  }
  if (!mlAcc()) ML.active = ML.accounts[0].id;
  mlPaint();
  toast("账号已删除");
}
