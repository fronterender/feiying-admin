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
    folderError: "", folderAccount: "", displayFolders: null, hasMore: false, loading: false, page: 1, uid: 0, q: "", view: "none", draft: null });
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
    ML.displayFolders = ML.demo?.displayFolders ?? null;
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
    ML.folderError = "";
  } catch (e) {
    if (ML.demo || account !== ML.active || seq !== ML.folderSeq) return;
    ML.folderError = "文件夹读取失败：" + e.message + "。请点击刷新重试。";
    return;
  }
  mlEnsureVisibleFolder();
}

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
  await mlRefreshFolders();
  if (!ML.demo && !ML.autoDisabled && ML.displayFolders?.length) mlStartAutoRefresh();
  mlRepaintTabs(); // Settings may reveal a new account or previously empty selection.
  mlStartAutoRefresh();
  return mlLoad();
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

// Display preferences are not permissions: only navigation/collect choices are filtered.
function mlAllFolders() {
  const folders = ML.demo ? [{name: "INBOX", count: ML.demo.inbox.length}, {name: "Sent", role: "sent", count: ML.demo.sent.length}] : [...ML.folders];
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
  const next = folders.some(f => f.name === ML.folder) ? ML.folder : (folders[0]?.name || "");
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
      ${Number.isInteger(f.count) ? `<span class="ml-tab-badge" title="邮件总数：${f.count}" aria-label="邮件总数：${f.count}">${f.count}</span>` : ""}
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
    if (data.type === 'new-mail') { mlNotifyNewMail(data); mlQueueLiveUpdate(); }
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
async function mlCollectCacheGet(key){
  const db=await mlCollectCacheOpen();
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction(ML_COLLECT_CACHE_STORE,'readonly'),req=tx.objectStore(ML_COLLECT_CACHE_STORE).get(key);
    req.onsuccess=()=>resolve(req.result??null);req.onerror=()=>reject(req.error||Error('读取本地缓存失败'));
  });}finally{db.close();}
}
async function mlCollectCachePut(key,value){
  const db=await mlCollectCacheOpen();
  try{await new Promise((resolve,reject)=>{
    const tx=db.transaction(ML_COLLECT_CACHE_STORE,'readwrite'),req=tx.objectStore(ML_COLLECT_CACHE_STORE).put(value,key);
    req.onerror=()=>reject(req.error||Error('写入本地缓存失败'));tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error||Error('写入本地缓存失败'));tx.onabort=()=>reject(tx.error||Error('写入本地缓存被中止'));
  });}finally{db.close();}
}
async function mlCollectCacheDelete(key){
  const db=await mlCollectCacheOpen();
  try{await new Promise((resolve,reject)=>{
    const tx=db.transaction(ML_COLLECT_CACHE_STORE,'readwrite'),req=tx.objectStore(ML_COLLECT_CACHE_STORE).delete(key);
    req.onerror=()=>reject(req.error||Error('清除本地缓存失败'));tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error||Error('清除本地缓存失败'));
  });}finally{db.close();}
}

function mlPanelExcelData(report,key){
  const table=report?.[key];
  if(!table?.fields?.length||!table.rows?.length)throw Error('当前面板没有可导出的数据，请先执行归集');
  const used=new Set(),columns=table.fields.map((name,i)=>{let label=String(name||'未命名列 '+(i+1)).trim(),n=1,base=label;while(used.has(label))label=base+'（'+(++n)+'）';used.add(label);return label;});
  const headers=['来源',...columns];
  const rows=table.rows.map(row=>{const s=report.sources?.[row.source]||{},values=new Map(row.cells);return [[s.folder?mlFolderLabel(s.folder):'',s.subject||'',s.sent_at||'',s.file||'',s.sheet||'',row.line?'第'+row.line+'行':''].filter(Boolean).join(' · '),...table.fields.map((_,i)=>String(values.get(i)??''))];});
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
  const sheets=[{name:'包含指定抄送人',group:'contains'},{name:'不包含指定抄送人',group:'other'}].map(s=>({...s,rows:table.rows.filter(row=>row.group===s.group).map(row=>{const values=new Map(row.cells);return fields.map((_,i)=>String(values.get(i)??''));})}));
  for(const sheet of sheets){if(sheet.rows.length>1048575)throw Error('分类记录超过Excel单个Sheet容量，未截断导出');for(const row of sheet.rows)for(const value of row){if(value.length>32767)throw Error('字段超过Excel单元格长度，未截断导出');if(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(value))throw Error('字段含Excel不支持的控制字符，未导出');}}
  const xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const types=xml+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'+sheets.map((_,i)=>'<Override PartName="/xl/worksheets/sheet'+(i+1)+'.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')+'</Types>';
  const rels=xml+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
  const book=xml+'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'+sheets.map((s,i)=>'<sheet name="'+mlXmlEsc(s.name)+'" sheetId="'+(i+1)+'" r:id="rId'+(i+1)+'"/>').join('')+'</sheets></workbook>';
  const bookRels=xml+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+sheets.map((_,i)=>'<Relationship Id="rId'+(i+1)+'" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet'+(i+1)+'.xml"/>').join('')+'</Relationships>';
  return mlZipStore([{name:'[Content_Types].xml',data:mlUtf8(types)},{name:'_rels/.rels',data:mlUtf8(rels)},{name:'xl/workbook.xml',data:mlUtf8(book)},{name:'xl/_rels/workbook.xml.rels',data:mlUtf8(bookRels)},...sheets.map((s,i)=>({name:'xl/worksheets/sheet'+(i+1)+'.xml',data:mlUtf8(mlSheetXml(fields,s.rows))}))]);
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
    const worker=new Worker(new URL('js/mail-excel-worker.js?v=18',location.href));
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
  for(const body of data.body_tables||[]){try{parts.push({folder:body.folder,data:mlHtmlTableData(body.html,body,true)});}catch(e){problems.push({folder:body.folder,uid:body.uid,subject:body.subject,file:body.file||'邮件正文',message:e.message});}}
  const merged=mlMergeCollections(parts);
  const usedSources=new Set(merged.tables.rows.map(row=>row.source));
  const originalFields=[...usedSources].flatMap(i=>merged.sources[i]?.original_fields||merged.sources[i]?.fields||[]);
  // Only the final logistics result is reduced; shipping/SN data and source tables stay intact.
  const logistics=MLLogistics.resultTable(merged.tables,originalFields.length?originalFields:merged.tables.fields);
  return {...data,sources:merged.sources,logistics,issues:[...(data.issues||[]),...problems],issue_count:(data.issue_count||0)+problems.length};
}
async function mlCollectSubtree(account,root,onProgress=()=>{},logistics=false) {
  // Refresh the selected tree; failure is not interpreted as an empty subtree.
  await mlRefreshFolders();if(ML.folderError)throw Error(ML.folderError);
  if(account!==ML.active)throw Error('邮箱账号已切换，已停止收集');
  const roots=Array.isArray(root)?root:[root];if(!roots.length)throw Error('请至少选择一个文件夹');
  const scope=mlCollectScopes(roots);
  const parts=[];const visited=new Set();
  for(const folder of scope){
    if(folder.selectable===false){parts.push({folder:folder.name,data:{scope:[{folder:folder.name,selectable:false,scanned_mail:0,status:'container'}]}});continue;}
    if(visited.has(folder.name))continue;visited.add(folder.name);
    if(account!==ML.active)throw Error('邮箱账号已切换，已停止收集');
    onProgress('正在扫描 '+mlFolderLabel(folder.name)+'（'+visited.size+' / '+scope.filter(f=>f.selectable!==false).length+'）…');
    try {
      const response=await fetch(API_BASE+'/api/modules/mail/collect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({account,folder:folder.name,include_descendants:false}),cache:'no-store'});
      const r=await response.json();if(!r?.success||!r.data)throw Error(r?.message||'数据收集失败');
      if(account!==ML.active)throw Error('邮箱账号已切换');
      // Attachment recovery and body-table reading are independent. A failed
      // compatibility pass must not discard the server result or skip the body.
      let collected=r.data;
      try{collected=await mlRecoverExcelSizeErrors(collected,account,folder.name,onProgress,logistics);}catch(e){if(account!==ML.active)throw e;collected={...collected,issues:[...(collected.issues||[]),{folder:folder.name,file:'附件补扫',message:e.message}],issue_count:(collected.issue_count||0)+1};}
      collected={...collected,tables:mlAllExcelTable(collected)};
      if(logistics){try{collected=await mlCollectBodyTables(collected,account,folder.name,onProgress);}catch(e){if(account!==ML.active)throw e;collected={...collected,issues:[...(collected.issues||[]),{folder:folder.name,file:'邮件正文表格',message:e.message}],issue_count:(collected.issue_count||0)+1};}}
      parts.push({folder:folder.name,data:collected});
    }catch(e){if(account!==ML.active)throw Error('邮箱账号已切换，已停止收集');parts.push({folder:folder.name,data:{issue_count:1,issues:[{folder:folder.name,message:e.message}],scope:[{folder:folder.name,selectable:true,scanned_mail:0,status:'failed'}]}});}
  }
  const merged=mlMergeCollections(parts);return logistics?mlLogisticsCollection(merged):merged;
}

async function mlCollectLingyun(account,roots,onProgress=()=>{}){
  if(typeof MLLingyun==='undefined')throw Error('凌云商务规则未加载，请刷新页面');
  await mlRefreshFolders();if(ML.folderError)throw Error(ML.folderError);if(account!==ML.active)throw Error('邮箱账号已切换');
  const scope=mlCollectScopes(roots),parts=[],issues=[],attachments=[],folderReports=[];let scanned=0,matched=0,excel=0,parsed=0,metadataMissing=0;
  for(const folder of scope){if(folder.selectable===false){folderReports.push({folder:folder.name,selectable:false,scanned_mail:0,status:'container'});continue;}
    const name=folder.name;let count=0,bad=false,offset=0;const seen=new Set();
    const problem=(mail,file,message)=>{bad=true;issues.push({folder:name,uid:mail?.uid,subject:mail?.subject,file,message});};
    try{while(true){if(account!==ML.active)throw Error('邮箱账号已切换');onProgress('凌云商务 · 扫描 '+mlFolderLabel(name)+' · 已检查 '+scanned+' 封 · 标题匹配 '+matched+' 封');
      const r=await fetch(API_BASE+'/api/modules/mail/list?'+new URLSearchParams({folder:name,offset:String(offset),limit:'200',q:''}),{cache:'no-store'});const page=await r.json();if(account!==ML.active)throw Error('邮箱账号已切换');if(!page.success)throw Error(page.message||'邮件列表读取失败');
      const mails=page.data?.items;if(!Array.isArray(mails)||typeof page.data?.has_more!=='boolean')throw Error('邮件列表或分页信息不完整，未当作全部扫描完成');if(page.data?.has_more&&!mails.length)throw Error('邮件分页未返回记录，扫描尚未完整');
      for(const mail of mails){if(account!==ML.active)throw Error('邮箱账号已切换');if(!Number.isSafeInteger(mail.uid)||mail.uid<1){problem(mail,'邮件信息','缺少UID，未读取');continue;}if(seen.has(mail.uid))continue;seen.add(mail.uid);count++;scanned++;
        if(!MLLingyun.matchesSubject(mail.subject))continue;matched++;
        const before=parts.length;let info={folder:name,uid:mail.uid,subject:mail.subject,sent_at:mail.date||'',...(Array.isArray(mail.to_addresses)?{to_addresses:mail.to_addresses}:typeof mail.to==='string'?{to:mail.to}:{}),...(Array.isArray(mail.cc_addresses)?{cc_addresses:mail.cc_addresses}:typeof mail.cc==='string'?{cc:mail.cc}:{})};
        try{
          const inv=await fetch(API_BASE+'/api/modules/mail/file-inventory?'+new URLSearchParams({account,folder:name,uid:String(mail.uid),tables:'true',business:'true'}),{cache:'no-store'});
          if(inv.status===404||inv.status===405)throw Error('当前运行服务不支持凌云商务只读元数据，请运行新版后端；不使用标已读接口代替');
          const j=await inv.json();if(account!==ML.active)throw Error('邮箱账号已切换');if(!inv.ok||!j.success)throw Error(j.message||'只读邮件扫描失败');const data=j.data;
          info={...info,...(Array.isArray(data?.to_addresses)?{to_addresses:data.to_addresses}:typeof data?.to==='string'?{to:data.to}:{}),...(Array.isArray(data?.cc_addresses)?{cc_addresses:data.cc_addresses}:typeof data?.cc==='string'?{cc:data.cc}:{})};
          if(!(Array.isArray(info.to_addresses)||typeof info.to==='string')||!(Array.isArray(info.cc_addresses)||typeof info.cc==='string'))metadataMissing++;
          const htmlBodies=Array.isArray(data?.body_html)?data.body_html:[],files=Array.isArray(data?.files)?data.files:[];
          if(!Array.isArray(data?.body_html)||!Array.isArray(data?.files))problem(mail,'正文/附件扫描','部分正文或附件清单未提供，已返回内容继续扫描，标题匹配邮件保留');
          // Room values come from business tables. Actual top-level To/Cc are
          // preserved on sources; forwarded envelopes and outside text are ignored.
          for(const html of htmlBodies){try{
            const part=mlHtmlTableData(html,info,false,true);if(part.tables.rows.length)parts.push({folder:name,data:part});
          }catch(e){problem(mail,'邮件正文表格',e.message);}}
          for(const file of files){if(account!==ML.active)throw Error('邮箱账号已切换');const diagnostic={...info,file:file.name,inline:!!file.inline,status:'unsupported',message:'已扫描普通/内嵌附件：非Excel，未提取商务字段'};attachments.push(diagnostic);if(!mlIsExcelFile(file.name))continue;excel++;
            try{const downloaded=await fetch(API_BASE+'/api/modules/mail/attachment?'+new URLSearchParams({account,folder:name,uid:String(mail.uid),index:String(file.index)}),{cache:'no-store'});if(!downloaded.ok)throw Error('附件下载失败（HTTP '+downloaded.status+'）');const part=await mlParseExcelInWorker(await downloaded.arrayBuffer(),{...info,file:file.name,business:true});if(account!==ML.active)throw Error('邮箱账号已切换');parts.push({folder:name,data:part});parsed++;diagnostic.status='parsed';diagnostic.message=part.tables?.rows?.length?'已提取凌云商务字段':'Excel已读取，未找到送货人/送货机房字段';}catch(e){if(account!==ML.active)throw e;diagnostic.status='failed';diagnostic.message=e.message;problem(mail,file.name,e.message);}
          }
          // Eligibility is the subject only. Missing business columns do not drop a mail.
          if(!parts.slice(before).some(p=>p.data.tables?.rows?.length))parts.push({folder:name,data:{sources:[{...info,file:'邮件',sheet:'标题匹配（字段未提取）'}],tables:{fields:MLLingyun.labels,rows:[{source:0,line:1,cells:[[0,''],[1,''],[2,'']]}]}}});
        }catch(e){if(account!==ML.active)throw e;problem(mail,'邮件正文/抄送信息',e.message);if(!parts.slice(before).some(p=>p.data.tables?.rows?.length))parts.push({folder:name,data:{sources:[{...info,file:'邮件',sheet:'标题匹配（内容读取未完成）'}],tables:{fields:MLLingyun.labels,rows:[{source:0,line:1,cells:[[0,''],[1,''],[2,'']]}]}}});}
      }
      if(!page.data?.has_more)break;offset+=200;
    }}catch(e){if(account!==ML.active)throw e;problem(null,'目录扫描',e.message);folderReports.push({folder:name,selectable:true,scanned_mail:count,status:'failed'});continue;}
    folderReports.push({folder:name,selectable:true,scanned_mail:count,status:bad?'partial':'scanned'});
  }
  if(account!==ML.active)throw Error('邮箱账号已切换');const merged=mlMergeCollections(parts);const records=merged.tables.rows.map(row=>{const c=new Map(row.cells);return {...row,cells:MLLingyun.labels.map((field,i)=>[i,c.get(merged.tables.fields.indexOf(field))||''])};});
  const lingyun=MLLingyun.classify(records,merged.sources);
  lingyun.matched_mail_count=matched;
  return {...merged,matching_mail:scanned,matched_mail:matched,excel_files:excel,parsed_files:parsed,attachment_count:attachments.length,attachments,scope:folderReports,issues,issue_count:issues.length,metadata_missing:metadataMissing,lingyun};
}
function mlCollectProjectTable(data,kind,scope){const table=data[kind]||{fields:[],rows:[]};const names=new Set(scope.map(f=>f.name));return {...table,rows:table.rows.filter(row=>names.has(data.sources?.[row.source]?.folder))};}
async function mlCollectProjects(account,selection,onProgress){
  if(selection.lingyun?.length&&!(selection.shipping_sn?.length||selection.logistics?.length))return mlCollectLingyun(account,selection.lingyun,onProgress);
  const roots=[...new Set([...(selection.shipping_sn||[]),...(selection.logistics||[])])];
  if(!roots.length)throw Error('请为当前归集任务选择文件夹');
  const data=await mlCollectSubtree(account,roots,onProgress,!!selection.logistics?.length);
  const shippingScope=selection.shipping_sn?.length?mlCollectScopes(selection.shipping_sn):[];
  const logisticsScope=selection.logistics?.length?mlCollectScopes(selection.logistics):[];
  return {...data,sn:mlCollectProjectTable(data,'sn',shippingScope),shipping:mlCollectProjectTable(data,'shipping',shippingScope),logistics:mlCollectProjectTable(data,'logistics',logisticsScope),lingyun:{fields:[],rows:[]}};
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
  if(demo)throw Error('演示数据不能同步到真实多维表格');
  if(!report||report.issue_count)throw Error('请先完成当前任务归集并处理未完成项后同步');
  const table=report[key];if(!table?.rows?.length||!table.fields?.length)throw Error('当前页签没有可同步数据，请先执行归集');
  const used=new Set(),columns=table.fields.map((name,i)=>{let label=String(name||'未命名列 '+(i+1)).trim(),n=1,base=label;while(used.has(label))label=base+'（'+(++n)+'）';used.add(label);return {name:label,label,hana_type:'NVARCHAR'};});
  if(key==='lingyun')return {columns,rows:table.rows.map(row=>{const values=new Map(row.cells);return table.fields.map((_,i)=>values.get(i)??'');}),simulation:false};
  let source='来源';while(used.has(source))source='邮件'+source;columns.unshift({name:source,label:source,hana_type:'NVARCHAR'});
  return {columns,rows:table.rows.map(row=>{const s=report.sources?.[row.source]||{},values=new Map(row.cells);return [[s.folder?mlFolderLabel(s.folder):'',s.subject||'',s.sent_at||'',s.file||'',s.sheet||'',row.line?'第'+row.line+'行':''].filter(Boolean).join(' · '),...table.fields.map((_,i)=>values.get(i)??'')]}),simulation:false};
}
function mlBaseCacheKey(account,key){return 'mail-'+Array.from(new TextEncoder().encode(String(account))).map(b=>b.toString(16).padStart(2,'0')).join('')+'-'+key;}
function mlCollectOpen() {
  const root = document.getElementById("ml-root");
  if (!root || (!ML.demo && !ML.active)) return;
  const existing=root.querySelector('.ml-collect');if(existing?.open)return;if(existing)existing.remove();
  const demo = ML.demo;
  const dialog = document.createElement("dialog");
  dialog.className = "ml-collect";
  dialog.setAttribute("aria-labelledby", "ml-collect-title");
  dialog.dataset.collectVersion='6.32';
  dialog.title='邮件数据收集 6.32 · 各面板Excel导出与查询模块本地缓存';
  const collectFolders = mlVisibleFolders();
  dialog.innerHTML = `
    <form class="ml-collect-form">
      <header class="ml-collect-head">
        <h2 id="ml-collect-title">数据收集</h2>
        <div class="ml-collect-head-actions"><button class="ml-btn ml-base-sync" type="button" data-base-sync><svg viewBox="0 0 28 28" width="20" height="20" aria-hidden="true"><rect x="1" y="1" width="26" height="26" rx="6" fill="#7C5CFF"/><path d="M14 6.5 16.5 9 14 11.5 11.5 9zM14 16.5 16.5 19 14 21.5 11.5 19zM9 11.5 11.5 14 9 16.5 6.5 14zM19 11.5 21.5 14 19 16.5 16.5 14z" fill="#fff"/></svg><span>同步至多维表格</span></button><button class="ml-btn" type="button" data-close>关闭</button></div>
      </header>
      <div class="ml-collect-controls ml-collect-project-controls">
        ${[['shipping_sn','发货&SN表汇总'],['lingyun','凌云商务'],['logistics','跨越物流截图']].map(([kind,label])=>`<div class="ml-collect-project"><span id="ml-project-label-${kind}">${mlEsc(label)}</span><div class="ml-collect-input-group" role="group" aria-labelledby="ml-project-label-${kind}"><details class="ml-collect-dropdown" data-collect-project="${kind}"><summary aria-labelledby="ml-project-label-${kind}"><span data-selected-label>请选择文件夹（可多选）</span><span aria-hidden="true">⌄</span></summary><div class="ml-collect-dropdown-panel"><div class="ml-collect-dropdown-options">${collectFolders.map(f=>`<label class="ml-collect-option"><input type="checkbox" data-collect-root="${mlEsc(f.name)}" data-project="${kind}" ${kind==='shipping_sn'&&f.name===ML.folder?'checked':''}><span>${mlEsc(mlFolderLabel(f.name))}</span></label>`).join('')||'<p>没有可显示的文件夹，请先设置显示文件夹。</p>'}</div></div></details><button class="ml-btn primary ml-collect-project-run" type="button" data-project-run="${kind}" aria-label="执行${mlEsc(label)}">执行</button></div></div>`).join('')}
      </div>
      <div class="ml-collect-status-row"><p class="ml-collect-status" role="status">${demo ? "仅展示演示附件的汇总结果，不读取正式邮件。" : "扫描所选文件夹及全部子文件夹的普通附件和正文内嵌文件；支持 XLTX 等 Excel 格式，不受分页影响，不修改邮件状态。"}</p><label class="ml-cache-option" title="相同模块再次执行相同文件夹时优先读取本机IndexedDB缓存；取消勾选后执行会重新扫描并更新缓存"><input type="checkbox" data-cache-priority checked>优先使用本地缓存</label></div>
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
      <div class="ml-lingyun-export"><button class="ml-btn" type="button" data-lingyun-export disabled>导出当前面板 Excel</button></div>
      <div class="ml-collect-grid" id="ml-collect-grid" role="tabpanel" aria-labelledby="ml-collect-sn" tabindex="0"></div>
      <div class="ml-collect-pager" hidden>
        <button type="button" class="ml-btn" data-step="-1">上一页</button>
        <span></span><button type="button" class="ml-btn" data-step="1">下一页</button>
        <label class="ml-lingyun-jump" hidden>跳至第 <input type="number" min="1" step="1" inputmode="numeric" aria-label="凌云商务跳转页码" data-lingyun-page> 页 <button type="button" class="ml-btn" data-lingyun-jump>跳转</button></label>
      </div>
      <details class="ml-collect-scope" hidden><summary></summary><ul></ul></details>
      <details class="ml-collect-attachments" hidden><summary></summary><ul></ul></details>
      <details class="ml-collect-issues" hidden><summary></summary><ul></ul></details>
      <details class="ml-collect-mails" hidden aria-label="符合条件表格对应邮件"><summary><strong>符合条件表格对应的邮件</strong><span data-mail-total></span></summary><p data-mail-note></p><div class="ml-collect-mail-list"></div><button type="button" class="ml-btn" data-mail-more hidden>加载更多邮件</button></details>
    </form>`;
  root.append(dialog);
  const runButtons=[...dialog.querySelectorAll('[data-project-run]')];
  const projects=[...dialog.querySelectorAll('[data-collect-project]')];
  const status = dialog.querySelector("[role=status]");
  const grid = dialog.querySelector("[role=tabpanel]");
  const pager = dialog.querySelector(".ml-collect-pager");
  const jump=dialog.querySelector('.ml-lingyun-jump'),jumpInput=dialog.querySelector('[data-lingyun-page]'),jumpButton=dialog.querySelector('[data-lingyun-jump]');
  const exportArea=dialog.querySelector('.ml-lingyun-export'),exportButton=dialog.querySelector('[data-lingyun-export]');
  const cachePriority=dialog.querySelector('[data-cache-priority]');
  const issues = dialog.querySelector('.ml-collect-issues');
  const scopeDetails=dialog.querySelector('.ml-collect-scope'),attachmentDetails=dialog.querySelector('.ml-collect-attachments');
  const tabs = [...dialog.querySelectorAll(".ml-collect-tabs:not(.ml-lingyun-tabs) [role=tab]")];
  const lingyunTablist=dialog.querySelector('.ml-lingyun-tabs'),lingyunTabs=[...lingyunTablist.querySelectorAll('[role=tab]')];
  let lingyunFilter='contains';const lingyunPages={contains:0,other:0};
  const account = ML.active;
  const size = 40;
  const folderChoices=[...dialog.querySelectorAll('[data-collect-root]')];
  const selections=()=>Object.fromEntries(projects.map(project=>[project.dataset.collectProject,[...project.querySelectorAll('[data-collect-root]:checked')].map(input=>input.dataset.collectRoot)]));
  const selectedOptions=()=>new Set(Object.entries(selections()).filter(([,roots])=>roots.length).map(([kind])=>kind));
  const titles = { sn: "SN 汇总表", shipping: "发货清单总表",lingyun:'凌云商务',logistics:'跨越物流截图' };
  let key = "sn", busy = false, runningProject = null;
  const states = {};
  const projectForKey=k=>k==='sn'||k==='shipping'?'shipping_sn':k;
  const projectTitle=p=>p==='shipping_sn'?'发货&SN表汇总':p==='logistics'?'跨越物流截图':'凌云商务';
  const pages = { sn: 0, shipping: 0,lingyun:0,logistics:0 };
  const syncOptions=()=>{const selected=selectedOptions();cachePriority.disabled=busy;for(const tab of tabs)tab.hidden=false;for(const button of runButtons){const target=button.dataset.projectRun;button.disabled=busy||!selected.has(target);button.textContent=busy&&runningProject===target?'执行中…':'执行';button.title=busy?'正在执行'+projectTitle(runningProject)+'，请等待完成':!selected.has(target)?'请先选择'+projectTitle(target)+'的文件夹':'执行'+projectTitle(target)+'：所选文件夹及全部子文件夹';}for(const project of projects){const roots=[...project.querySelectorAll('[data-collect-root]:checked')].map(input=>mlFolderLabel(input.dataset.collectRoot));project.querySelector('[data-selected-label]').textContent=roots.length?roots.length+'个：'+roots.join('、'):'请选择文件夹（可多选）';project.querySelector('summary').title=roots.join('、');}};
  function paintDiagnostics(){
    const state=states[projectForKey(key)],report=state?.report;
    status.textContent=state?.status||'当前任务：'+projectTitle(projectForKey(key))+'。扫描所选文件夹及全部子文件夹的普通附件和正文内嵌文件；支持 XLTX 等 Excel 格式。仅更新当前任务，其他任务结果保留。';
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
  function paint() {
    paintMailList();
    const state=states[projectForKey(key)],data=state?.report;
    const isRunning=busy&&runningProject===projectForKey(key);
    const table = data?.[key];
    paintDiagnostics();syncOptions();
    tabs.forEach((tab) => {
      const selected = tab.dataset.key === key;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const tabData=states[projectForKey(tab.dataset.key)]?.report;
      tab.textContent = titles[tab.dataset.key] + (tabData ? `（${tabData[tab.dataset.key]?.record_count??tabData[tab.dataset.key]?.rows?.length??0}）` : "");
    });
    exportArea.hidden=false;exportButton.disabled=busy||!table?.rows?.length;exportButton.textContent=key==='lingyun'?'导出当前面板 Excel（两个 Sheet）':'导出当前面板 Excel';exportButton.title=busy?'请等待归集完成':!table?.rows?.length?'当前面板没有可导出的数据':key==='lingyun'?'导出凌云商务两类全部记录（两个 Sheet），不限当前分类或页码':'导出当前面板的全部记录，不限当前分页'+(state?.warn?'；本次扫描未完成或保留上次结果':'');
    jump.hidden=key!=='lingyun';jumpInput.disabled=jumpButton.disabled=busy;jumpInput.setCustomValidity('');
    lingyunTablist.hidden=key!=='lingyun';
    for(const tab of lingyunTabs){const selected=tab.dataset.lingyunFilter===lingyunFilter;tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1;const count=(states.lingyun?.report?.lingyun?.rows||[]).filter(row=>row.group===tab.dataset.lingyunFilter).length;tab.textContent=(tab.dataset.lingyunFilter==='contains'?'包含 ':'不包含 ')+'amyliang@tencent.com（'+count+'）';}
    grid.setAttribute("aria-labelledby", key==='lingyun'?'ml-lingyun-'+lingyunFilter:`ml-collect-${key}`);
    grid.setAttribute("aria-busy", String(isRunning));
    pager.hidden = true;
    if(key==='lingyun'){
      if(!table?.fields?.length||!table.rows.length){grid.innerHTML='<p class="ml-collect-empty">'+mlEsc(isRunning?'正在扫描凌云商务邮件…':state?.warn?'扫描尚未完整，请查看未完成项，不能据此判断没有匹配记录。':data?'未收集到标题包含“凌云光技术股份有限公”的邮件。':'请选择凌云商务文件夹后执行。标题包含“凌云光技术股份有限公”即纳入，每封邮件一条记录，收件人、全部抄送人、主题和机房地址放在四列中；“送货机房”或“IDC”统一取第一个有效值，不拼接；不读取转发信息。')+'</p>';return;}
      const filtered=table.rows.filter(row=>row.group===lingyunFilter);
      if(!filtered.length){grid.innerHTML='<p class="ml-collect-empty">当前分类没有匹配邮件。</p>';return;}
      const count=Math.ceil(filtered.length/size);lingyunPages[lingyunFilter]=Math.min(lingyunPages[lingyunFilter],count-1);const page=lingyunPages[lingyunFilter];
      const rows=filtered.slice(page*size,(page+1)*size);
      const body=rows.map(row=>{const c=new Map(row.cells),refs=row.sources||[row.source],title=[...new Set(refs.flatMap(ref=>{const source=data.sources[ref]||{};return [source.folder,source.subject,source.file,source.sheet].filter(Boolean);}))].join(' · ');return '<tr data-lingyun-mail="'+mlEsc(JSON.stringify([row.folder,row.uid]))+'" data-lingyun-category="'+mlEsc(row.group)+'">'+table.fields.map((_,i)=>'<td title="'+mlEsc(title)+'">'+mlEsc(c.get(i))+'</td>').join('')+'</tr>';}).join('');
      grid.innerHTML='<table class="ml-lingyun-table ml-lingyun-mail-table"><thead><tr>'+table.fields.map(label=>'<th scope="col">'+mlEsc(label)+'</th>').join('')+'</tr></thead><tbody>'+body+'</tbody></table>';
      grid.scrollTop=0;grid.scrollLeft=0;
      jumpInput.max=String(count);jumpInput.value=String(page+1);
      pager.hidden=false;pager.querySelector('span').textContent=`第 ${page+1} / ${count} 页 · 当前分类 ${filtered.length} 封邮件`;pager.querySelector('[data-step="-1"]').disabled=page===0;pager.querySelector('[data-step="1"]').disabled=page+1>=count;return;
    }
    if (!table?.fields?.length) {
      grid.innerHTML = `<p class="ml-collect-empty">${isRunning ? "正在读取当前任务所选文件夹及全部子文件夹的邮件表格…" : state?.warn ? "扫描尚未完整完成，不能据此判断没有匹配的表格。请查看具体原因；上次成功数据会保留。" : data ? key==='logistics'?'暂未收集到符合物流表格结构的数据（有表头或无表头）。':'暂未收集到此类表格数据。' : "在各项目下选择文件夹后执行。跨越物流截图读取有表头或无表头物流表格，合并单元格展开，公用地址、联系人、电话逐行展示；凌云商务按公司标题与抄送人分类汇总。"}</p>`;
      return;
    }
    const start = pages[key] * size;
    const rows = table.rows.slice(start, start + size);
    // Render only the current page; all sheet content and source names are untrusted text.
    grid.innerHTML = `<table><thead><tr><th scope="col">来源</th>${table.fields.map((f) => `<th scope="col">${mlEsc(f)}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((r) => {
        const s = data.sources[r.source];
        const source = `${s.folder?mlFolderLabel(s.folder)+' · ':''}${s.subject?.trim() || "（无主题）"} - ${s.sent_at || "发件时间未知"}`;
        const detail = `${s.file} / ${s.sheet} · 第 ${r.line} 行`+(r.address_original?.length?' · 原地址内容：'+r.address_original.map(a=>a.value).join('；'):'');
        const values = new Map(r.cells);
        return `<tr><td class="ml-collect-source" title="${mlEsc(detail)}">${mlEsc(source)}</td>${table.fields.map((_, i) => `<td>${mlEsc(values.get(i))}</td>`).join("")}</tr>`;
      }).join("")}</tbody></table>`;
    grid.scrollTop = 0;
    grid.scrollLeft = 0;
    const count = Math.max(1, Math.ceil(table.rows.length / size));
    pager.hidden = count <= 1;
    pager.querySelector("span").textContent = `第 ${pages[key] + 1} / ${count} 页 · ${table.rows.length} 行`;
    pager.querySelector('[data-step="-1"]').disabled = pages[key] === 0;
    pager.querySelector('[data-step="1"]').disabled = pages[key] + 1 >= count;
  }

  dialog.querySelector('[data-base-sync]').onclick=async()=>{const tab=key;try{if(busy)throw Error('当前归集正在执行，请完成后再同步');if(typeof hanaBaseOpen!=='function')throw Error('同步组件未加载，请刷新页面');await hanaBaseOpen({module:'mail',source:titles[tab],cacheKey:mlBaseCacheKey(account,tab),snapshot:()=>mlBaseSnapshot(states[projectForKey(tab)]?.report,tab,titles[tab],demo)});}catch(e){status.textContent=e.message;status.classList.add('warn');}};
  dialog.querySelector("[data-close]").onclick = () => dialog.close();
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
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
  function jumpToPage(){if(key!=='lingyun'||busy)return;const count=Math.ceil((states.lingyun?.report?.lingyun?.rows||[]).filter(row=>row.group===lingyunFilter).length/size),raw=jumpInput.value.trim(),page=Number(raw);if(!/^\d+$/.test(raw)||!Number.isSafeInteger(page)||page<1||page>count){jumpInput.setCustomValidity('请输入1到'+count+'之间的整数页码');jumpInput.reportValidity();return;}jumpInput.setCustomValidity('');lingyunPages[lingyunFilter]=page-1;paint();}
  jumpButton.onclick=jumpToPage;jumpInput.oninput=()=>jumpInput.setCustomValidity('');jumpInput.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();jumpToPage();}};
  exportButton.onclick=()=>{if(busy)return;try{const tab=key,state=states[projectForKey(tab)],report=state?.report;if(account!==ML.active||demo!==ML.demo)throw Error('邮箱账号已变化，请重新打开数据收集');const retained=!!state.warn&&!report?.issue_count;const name=tab==='lingyun'?mlDownloadLingyunExcel(report,!!demo,retained):mlDownloadPanelExcel(report,tab,!!demo,retained);const rows=report[tab]?.rows?.length||0;status.textContent='已发起下载：'+name+' · '+(tab==='lingyun'?'两个Sheet共 '+rows+' 条':'共 '+rows+' 行')+(state.warn?' · 仅已取得的数据或保留的上次结果，扫描未完整':'')+(tab==='lingyun'&&report.metadata_missing?' · 收件/抄送元数据未完整':'');status.classList.toggle('warn',!!state.warn||(tab==='lingyun'&&!!report.metadata_missing));}catch(e){status.textContent='导出失败：'+e.message;status.classList.add('warn');}};
  pager.querySelectorAll("[data-step]").forEach((button) => {
    button.onclick = () => {if(key==='lingyun')lingyunPages[lingyunFilter]+=Number(button.dataset.step);else pages[key]+=Number(button.dataset.step);paint();};
  });
  const changed=event=>{if(busy)return;const project=event.target.dataset.project;const state=states[project]||{};states[project]={...state,status:projectTitle(project)+'的文件夹选择已改变，点击执行后仅更新该任务；已有结果保留。'};syncOptions();paint();};
  for(const input of folderChoices){input.onchange=function(event){changed(event||{target:this});};input.oninput=input.onchange;}
  for(const project of projects)project.addEventListener('toggle',()=>{if(project.open)for(const other of projects)if(other!==project)other.open=false;});
  dialog.addEventListener('click',e=>{if(!e.target.closest('[data-collect-project]'))for(const project of projects)project.open=false;});
  dialog.addEventListener('keydown',e=>{if(e.key==='Escape'&&projects.some(p=>p.open)){e.preventDefault();e.stopPropagation();for(const p of projects)p.open=false;}});
  async function executeProject(target) {
    if(busy)return;
    const blocked=account!==ML.active||demo!==ML.demo?'邮箱账号已变化，请关闭数据收集后重新打开':!(selections()[target]||[]).length?'请先选择'+projectTitle(target)+'的文件夹':(selections()[target]||[]).some(root=>!root||!mlIsFolderVisible(root))?'所选文件夹已不在显示名单中，请重新设置文件夹':target==='lingyun'&&typeof MLLingyun==='undefined'?'凌云商务解析组件未加载，请更新完整前端并刷新页面（需要 mail-lingyun.js）':'';
    if(blocked){key=target==='shipping_sn'?'sn':target;states[target]={...states[target],warn:true,status:blocked};paint();return;}
    const chosen=selections()[target]||[];
    const logistics=target==='logistics';
    const selection={shipping_sn:[],lingyun:[],logistics:[],[target]:chosen.slice()};
    key=target==='shipping_sn'?(projectForKey(key)==='shipping_sn'?key:'sn'):target;
    busy = true;runningProject=target;
    const previous=states[target]||{};
    states[target]={...previous,warn:false,status:'正在执行 '+projectTitle(target)+'，其他任务结果保持不变。'};
    folderChoices.forEach(o=>o.disabled=true);projects.forEach(p=>p.open=false);
    runButtons.forEach(button=>button.disabled=true);
    paint();
    try {
      let r,cacheNote='';
      if(!demo&&cachePriority.checked){
        try{
          const cached=await mlCollectCacheGet(mlCollectCacheKey(account,target));
          const same=!!cached&&Array.isArray(cached.roots)&&mlCollectCacheRoots(cached.roots).join('\n')===mlCollectCacheRoots(chosen).join('\n');
          if(same&&Number.isFinite(cached.savedAt)&&mlCollectCacheValid(target,cached.data)){
            if(!dialog.open||!dialog.isConnected||account!==ML.active||demo!==ML.demo)return;
            states[target]={report:cached.data,warn:false,cached:true,status:projectTitle(target)+' · 已读取本地缓存 · 保存于 '+new Date(cached.savedAt).toLocaleString('zh-CN',{hour12:false})+' · 本次未重新扫描；取消勾选“优先使用本地缓存”后执行可刷新'};
            for(const tabKey of target==='shipping_sn'?['sn','shipping']:[target])pages[tabKey]=0;
            if(target==='lingyun'){lingyunPages.contains=lingyunPages.other=0;}
            return;
          }
          if(cached)cacheNote=' · 本地缓存对应其他文件夹，已重新扫描并更新';
        }catch(e){cacheNote=' · 本地缓存读取不可用，已重新扫描（'+e.message+'）';}
      }
      if (demo) {
        r = { success: true, data: mlDemoCollection(demo) };
      } else {
        r = {success:true,data:await mlCollectProjects(account,selection,text=>{states[target].status=text;if(projectForKey(key)===target)paintDiagnostics();})};
      }
      if (!r?.success || !r.data) throw new Error(r?.message || "数据收集失败");
      if (!dialog.open || !dialog.isConnected || account !== ML.active || demo !== ML.demo) return;
      const data = demo&&logistics?mlLogisticsCollection(r.data):r.data;
      states[target]={report:data,warn:data.issue_count>0,status:''};
      for(const tabKey of target==='shipping_sn'?['sn','shipping']:[target])pages[tabKey]=0;
      if(target==='lingyun'){lingyunPages.contains=lingyunPages.other=0;}
      let cacheOut='';
      if(!demo){
        if(!data.issue_count){
          try{await mlCollectCachePut(mlCollectCacheKey(account,target),{roots:mlCollectCacheRoots(chosen),savedAt:Date.now(),data});cacheOut=' · 已保存到本地缓存';}
          catch(e){cacheOut=' · 本地缓存保存失败：'+e.message;}
        }else cacheOut=' · 本次未完整完成，未覆盖本地缓存';
      }
      const failedDirs=(data.scope||[]).filter(s=>s.status==='failed').length;
      states[target].status = projectTitle(target)+' · '+`扫描 ${data.scope?.length||1} 个目录 · ${failedDirs?'已读取 ':''}${data.matching_mail} 封邮件${failedDirs?'（'+failedDirs+' 个目录读取失败，邮件总数未知）':''} · ${data.attachment_count??data.excel_files} 个附件 · 找到 ${data.excel_files} 个 Excel · 成功读取 ${data.parsed_files} 个` +
        (logistics?` · 正文表格内容 ${data.body_tables?.length||0} 份 · 物流表格 ${data.logistics?.rows?.length||0} 行`:'')+
        (target==='lingyun'?` · 标题匹配 ${data.matched_mail||0} 封 · 含指定抄送 ${data.lingyun?.groups?.[0]?.count||0} 条 · 无抄送或不含 ${data.lingyun?.groups?.[1]?.count||0} 条 · 每封邮件一条记录${data.metadata_missing?' · '+data.metadata_missing+' 封邮件未返回完整收件/抄送元数据，只显示已取得的邮箱；空抄送不代表确认没有抄送人，需运行新版后端补全':''}`:'')+
        (data.issue_count ? ` · 有 ${data.issue_count} 项未完成：${data.issues?.[0]?.message||'请查看下方原因'}` : "")+cacheOut+cacheNote;
      if(projectForKey(key)===target)paintDiagnostics();
    } catch (e) {
      states[target]={...previous,warn:true,status:e instanceof SyntaxError||e instanceof TypeError?'无法读取本机服务响应；此任务上次结果及其他任务结果均已保留。':e.message};
    } finally {
      busy = false;runningProject=null;
      folderChoices.forEach(o=>o.disabled=false);syncOptions();
      if (dialog.open && dialog.isConnected) paint();
    }
  }
  for(const button of runButtons)button.onclick=()=>executeProject(button.dataset.projectRun);
  dialog.querySelector('form').onsubmit=event=>event.preventDefault();
  syncOptions();paint();
  dialog.showModal();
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
