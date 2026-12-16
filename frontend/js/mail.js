/* =========================================================
   MD 邮箱：账号密码登录（IMAP 收 / SMTP 发）
   列表 → 读信 → 写信，全程只调 /api/modules/mail/*
   ========================================================= */

const ML = {
  accounts: [],
  active: "",
  folder: "INBOX",
  group: "",      // 选中的邮件分组 id；空 = 按文件夹看
  groups: [],
  groupsOpen: false,
  items: [],
  total: null,    // 当前视图邮件总数
  inboxCount: 0,  // 收件箱全部邮件总数（Tab 徽标）
  hasMore: false,
  loading: false,
  loadSeq: 0,     // 切换文件夹 / 搜索后让旧请求的响应作废
  readSeq: 0,
  page: 1,
  pageSize: 80,
  uid: 0,
  q: "",
  dateFrom: "",
  dateTo: "",
  view: "none",   // none | read | compose
  draft: null,
  demo: null,
};

// 预览入口保留「跳过验证」：内置 3 封演示邮件，每封带两个附件（SN 汇总表 + 发货清单）。
function mlDemoData() {
  return {
    groups: [],
    nextGroup: 1,
    inbox: [
      {
        uid: 1,
        from: "BenjaminBJ.Teng@coherent.com (BenjaminBJ Teng)",
        to: "flying-eagle@bytedance.com",
        subject: "回复: 直采 腾讯 top14 中继站辅料 发货",
        date: "2026-12-15", time: "17:52", seen: false,
        text: "你好，附件为本批 top14 中继站发货清单与 SN 汇总，请查收核对。收到后麻烦回复确认数量。",
        attachments: [
          {
            name: "中继站 SN清单.xlsx", size: 12600,
            fields: ["SN码", "设备型号", "中继站点", "数量", "状态"],
            rows: [
              ["SN20261215001", "RRU3232", "苏州昆山站", "1", "已发货"],
              ["SN20261215002", "RRU3232", "苏州昆山站", "1", "已发货"],
              ["SN20261215003", "AAU5613", "上海嘉定站", "2", "待到货"],
            ],
          },
          {
            name: "发货清单.xlsx", size: 9800,
            fields: ["项目", "NPA", "IDC", "物料名称", "数量", "发货人"],
            rows: [
              ["腾讯top14中继站", "NPA-1001", "IDC-SZ-01", "RRU3232 射频单元", "2", "Benjamin Teng"],
              ["腾讯top14中继站", "NPA-1002", "IDC-SH-02", "AAU5613 天线单元", "1", "Benjamin Teng"],
            ],
          },
        ],
      },
      {
        uid: 2,
        from: "zhangwei@coherent.com (张伟)",
        to: "flying-eagle@bytedance.com",
        subject: "top14 中继站 物料发货通知（第二批）",
        date: "2026-12-14", time: "10:20", seen: false,
        text: "第二批物料已安排发出，对应 SN 与发货清单见附件，麻烦跟踪到货进度。",
        attachments: [
          {
            name: "第二批 SN清单.xlsx", size: 11200,
            fields: ["SN码", "设备型号", "中继站点", "数量", "状态"],
            rows: [
              ["SN20261214001", "RRU3232", "无锡新吴站", "1", "已发货"],
              ["SN20261214002", "AAU5613", "常州新北站", "1", "已发货"],
            ],
          },
          {
            name: "第二批发货清单.xlsx", size: 8600,
            fields: ["项目", "NPA", "IDC", "物料名称", "数量", "发货人"],
            rows: [
              ["腾讯top14中继站", "NPA-1003", "IDC-WX-03", "RRU3232 射频单元", "1", "张伟"],
              ["腾讯top14中继站", "NPA-1004", "IDC-CZ-04", "AAU5613 天线单元", "1", "张伟"],
            ],
          },
        ],
      },
      {
        uid: 3,
        from: "Li Na <lina@telecom-partner.cn>",
        to: "flying-eagle@bytedance.com",
        subject: "中继站辅料到货确认",
        date: "2026-12-13", time: "09:05", seen: true,
        text: "上一批辅料已收到，数量与清单一致。附件为到货登记的 SN 表与对账清单，请归档。",
        attachments: [
          {
            name: "到货登记 SN表.xlsx", size: 10400,
            fields: ["SN码", "设备型号", "中继站点", "数量", "状态"],
            rows: [
              ["SN20261212001", "RRU3232", "苏州昆山站", "1", "已到货"],
              ["SN20261212002", "AAU5613", "上海嘉定站", "2", "已到货"],
            ],
          },
          {
            name: "对账清单.xlsx", size: 7900,
            fields: ["项目", "NPA", "IDC", "物料名称", "数量", "发货人"],
            rows: [
              ["腾讯top14中继站", "NPA-1001", "IDC-SZ-01", "RRU3232 射频单元", "1", "Li Na"],
            ],
          },
        ],
      },
    ],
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
  Object.assign(ML, { folder: "INBOX", group: "", groups: [], groupsOpen: false, items: [], total: null,
    inboxCount: 0, hasMore: false, loading: false, page: 1, uid: 0, q: "", dateFrom: "", dateTo: "", view: "none", draft: null });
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
  const group = ML.groups.find((g) => g.id === ML.group);
  const items = folder.filter((mail) => {
    if (keyword && ![mail.subject, mail.from, mail.text].some((v) => v.toLowerCase().includes(keyword))) return false;
    if (ML.dateFrom && (!mail.date || mail.date < ML.dateFrom)) return false;
    if (ML.dateTo && (!mail.date || mail.date > ML.dateTo)) return false;
    // 选中分组：只保留该组匹配的邮件；收件箱：已归入任意分组的邮件不再出现
    if (ML.group) return group && mlDemoMatches(group, mail.from);
    if (folder === ML.demo.inbox) return !ML.groups.some((g) => mlDemoMatches(g, mail.from));
    return true;
  });
  const start = (page - 1) * ML.pageSize;
  const slice = items.slice(start, start + ML.pageSize);
  return { success: true, data: { items: slice, total: items.length, has_more: start + slice.length < items.length } };
}

function mlDemoSaveGroup(demo, input) {
  const normalize = (value) => value.trim().replace(/^@+/, "").trim().replace(/^\.+/, "").trim().toLowerCase();
  const rules = [...new Set(input.rules.split(/[,，;；、\s]+/).map(normalize).filter(Boolean))];
  const senders = [...new Map(input.senders.split(/[,，;；、\n]/)
    .map((value) => value.trim().replace(/^"+|"+$/g, "").trim()).filter(Boolean)
    .map((name) => [name.toLowerCase(), name])).values()];
  if (!rules.length && !senders.length) return { success: false, message: "请至少填写一项有效规则" };
  if (demo.groups.some((g) => g.id !== input.id && g.name.toLowerCase() === input.name.toLowerCase())) {
    return { success: false, message: `已经有叫「${input.name}」的分组了` };
  }
  return { success: true, data: { group: { ...input, rules, senders, id: input.id || `demo-group-${demo.nextGroup++}` } } };
}

function mlDemoSplit(from) {
  const s = (from || "").trim();
  let addr = "", display = "";
  const bra = s.match(/<([^<>]+)>/);
  if (bra) {
    addr = bra[1].trim().toLowerCase();
    display = s.slice(0, bra.index).trim().replace(/^"+|"+$/g, "").trim();
  } else if (s.includes("@")) {
    const at = s.indexOf("@");
    const after = s.slice(at + 1);
    const hostEnd = after.search(/[\s("]/);
    const host = hostEnd === -1 ? after : after.slice(0, hostEnd);
    const before = s.slice(0, at);
    const localStart = Math.max(before.lastIndexOf(" "), before.lastIndexOf("("), before.lastIndexOf('"')) + 1;
    addr = (before.slice(localStart).trim() + "@" + host).toLowerCase();
    display = after.slice(hostEnd === -1 ? after.length : hostEnd).replace(/[()"]/g, "").trim();
  } else {
    display = s.replace(/^"+|"+$/g, "").trim();
  }
  const at = addr.indexOf("@");
  const local = at === -1 ? "" : addr.slice(0, at);
  const domain = at === -1 ? "" : addr.slice(at + 1);
  return { addr, domain, local, display };
}
function mlNormName(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9一-龥]/g, "");
}
function mlDemoMatches(group, from) {
  const { addr, domain, local, display } = mlDemoSplit(from);
  const checks = [];
  if (group.rules?.length) checks.push(!!domain && group.rules.includes(domain));
  if (group.senders?.length) checks.push(group.senders.some((value) => {
    const key = mlDemoSplit(value).addr;
    if (key.includes("@")) return key === addr;
    const kw = mlNormName(value);
    if (!kw) return false;
    return mlNormName(display).includes(kw) || mlNormName(local).includes(kw);
  }));
  return checks.length > 0 && (group.match_any ? checks.some(Boolean) : checks.every(Boolean));
}

function mlDemoCollection(demo, group) {
  const matched = new Set(demo.inbox.filter((mail) => mlDemoMatches(group, mail.from)).map((mail) => mail.uid));
  const sample = demo.collection;
  // Keep the source indices shared by the two tabs.
  const count = sample.sources.filter((source) => matched.has(source.uid)).length;
  const result = { ...sample, matching_mail: matched.size, excel_files: count, parsed_files: count };
  for (const key of ["sn", "shipping"]) {
    const rows = sample[key].rows.filter((row) => matched.has(sample.sources[row.source].uid));
    result[key] = { fields: rows.length ? sample[key].fields : [], rows };
  }
  return result;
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
    const r = await apiGet("/api/modules/mail/accounts");
    if (r && r.success && r.data) {
      ML.accounts = r.data.accounts || [];
      ML.active = r.data.active || "";
    }
  } catch (e) {
    /* 服务没起来时静默，登录页照常显示 */
  }
}

async function mlRefreshGroups() {
  const account = ML.active;
  try {
    const r = await apiGet("/api/modules/mail/groups");
    if (ML.demo || account !== ML.active) return;
    ML.groups = r?.success ? r.data?.groups || [] : [];
  } catch (e) {
    if (ML.demo || account !== ML.active) return;
    ML.groups = [];
  }
  if (ML.group && !ML.groups.some((g) => g.id === ML.group)) ML.group = "";
}

async function mlPaint() {
  if (ML.demo) {
    ML.groups = ML.demo.groups;
    mlShell();
    return mlLoad();
  }
  const acc = mlAcc();
  if (!acc || !acc.has_password) {
    ML.groups = [];
    ML.group = "";
    mlLoginView();
    return;
  }
  await mlRefreshGroups();
  mlShell();
  mlLoad();
}

/* ---------------- 登录页 ---------------- */

function mlLoginView(errText, okText) {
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
      <p class="ml-skip-note">仅进入演示邮箱，不验证或连接正式账号。</p>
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
  ML.group = "";
  ML.items = [];
  ML.uid = 0;
  mlPaint();
  toast("已登录 " + email);
}

/* ---------------- 主界面 ---------------- */

function mlGroupRuleText(g) {
  const senders = (g.senders || []).join("、");
  const suffixes = (g.rules || []).map((r) => "@" + r).join("、");
  return [senders && `发件人：${senders}`, suffixes && `邮箱后缀：${suffixes}`]
    .filter(Boolean).join(g.match_any ? "；或 " : "；且 ");
}

function mlTabsHtml() {
  return `
    <div class="ml-folder-tabs" role="tablist" aria-label="邮箱视图">
      <button type="button" role="tab" class="ml-tab ${!ML.groupsOpen && ML.folder === "INBOX" ? "on" : ""}"
        aria-selected="${!ML.groupsOpen && ML.folder === "INBOX"}" aria-controls="ml-list" onclick="mlPickFolder('INBOX')">收件箱<span class="ml-tab-badge">${ML.inboxCount || 0}</span></button>
      <button type="button" role="tab" class="ml-tab ${!ML.groupsOpen && ML.folder === "Sent" ? "on" : ""}"
        aria-selected="${!ML.groupsOpen && ML.folder === "Sent"}" aria-controls="ml-list" onclick="mlPickFolder('Sent')">已发送</button>
      <button type="button" role="tab" class="ml-tab ${ML.groupsOpen ? "on" : ""}"
        aria-selected="${ML.groupsOpen}" aria-controls="ml-list" onclick="mlPickGroups()">我的分组</button>
    </div>
    ${ML.groupsOpen ? '<button type="button" class="ml-tab-add ml-tab-create" onclick="mlGroupMgr(\'\', true)">＋ 添加分组</button>' : ""}`;
}

function mlRepaintTabs() {
  const el = document.getElementById("ml-tabs");
  if (el) {
    const focused = el.contains(document.activeElement) && document.activeElement.getAttribute("onclick");
    el.innerHTML = mlTabsHtml();
    if (focused) [...el.querySelectorAll("button")].find((button) => button.getAttribute("onclick") === focused)?.focus({ preventScroll: true });
  }
  mlRepaintGroupTree();
}

function mlPickGroups() {
  if (ML.groupsOpen && ML.group) {
    ML.group = "";
    ML.uid = 0;
    ML.items = [];
    ML.total = null;
    ML.hasMore = false;
    ML.page = 1;
    ML.loading = false;
    mlRepaintTabs();
    mlViewEmpty();
    return;
  }
  if (ML.groupsOpen) return;
  ML.groupsOpen = true;
  ML.group = "";
  ML.folder = "INBOX";
  ML.uid = 0;
  ML.items = [];
  ML.total = null;
  ML.hasMore = false;
  ML.page = 1;
  ML.loading = false;
  mlRepaintTabs();
  mlViewEmpty();
  mlLoad();
}

function mlEditGroup(id) {
  if (ML.groups.some((g) => g.id === id)) mlGroupMgr("", false, id);
}

function mlRepaintGroupTree() {
  const list = document.getElementById("ml-list");
  if (!list) return;
  const active = document.activeElement?.closest(".ml-group-node");
  const focusGroup = active && list.contains(active) ? active.dataset.group : null;
  const groups = ML.groups.map((g, i) => {
    const open = ML.group === g.id;
    return `<li class="ml-group-node" data-group="${mlEsc(g.id)}">
      <div class="ml-group-heading">
        <button type="button" class="ml-group-toggle" aria-expanded="${open}" aria-controls="ml-group-children-${i}"
          aria-label="${mlEsc(g.name)}" title="${mlEsc(mlGroupRuleText(g))}" onclick="mlPickGroup(this.closest('.ml-group-node').dataset.group)">
          <span class="ml-group-arrow" aria-hidden="true"></span><span class="ml-group-name">${mlEsc(g.name)}</span>
        </button>
        <button type="button" class="ml-group-edit" aria-label="编辑${mlEsc(g.name)}"
          onclick="mlEditGroup(this.closest('.ml-group-node').dataset.group)">编辑</button>
      </div>
      <div class="ml-group-children" id="ml-group-children-${i}" ${open ? "" : "hidden"}>
        ${open ? '<div id="ml-messages" class="ml-messages"></div>' : ""}
      </div>
    </li>`;
  }).join("");
  const oldMessages = list.querySelector("#ml-messages");
  const scope = JSON.stringify([ML.groupsOpen, ML.folder, ML.group]);
  const sameScope = list.dataset.scope === scope;
  list.dataset.scope = scope;
  list.innerHTML = ML.groupsOpen
    ? `<div id="ml-group-directory" class="ml-group-directory">
        ${ML.groups.length ? `<ul class="ml-group-tree" aria-label="我的分组列表">${groups}</ul>` : '<p class="ml-group-no-groups">还没有分组，点击「添加分组」创建。</p>'}
      </div>`
    : '<div id="ml-messages" class="ml-messages"></div>';
  if (sameScope && oldMessages) list.querySelector("#ml-messages")?.replaceWith(oldMessages);
  if (focusGroup) [...list.querySelectorAll(".ml-group-node")]
    .find((node) => node.dataset.group === focusGroup)?.querySelector(".ml-group-toggle")?.focus({ preventScroll: true });
}

function mlShell() {
  const root = document.getElementById("ml-root");
  const mailbox = ML.demo ? "演示收件箱" : (mlAcc()?.email || "");
  root.innerHTML = `
  ${ML.demo ? '<div class="ml-demo-banner"><strong>测试环境</strong><span>仅使用模拟数据，不连接正式邮箱</span></div>' : ""}
  <div class="ml-bar">
    <span class="ml-acc" title="${mlEsc(mailbox)}">${mlEsc(mailbox)}</span>
    <input class="ml-search" id="ml-q" placeholder="搜主题、发件人、正文（回车）" value="${mlEsc(ML.q)}"
           onkeydown="if(event.key==='Enter'){event.preventDefault();mlSearch();}">
    <input class="ml-date" id="ml-from" type="date" value="${mlEsc(ML.dateFrom)}" title="开始日期" onchange="mlApplyDate()">
    <input class="ml-date" id="ml-to" type="date" value="${mlEsc(ML.dateTo)}" title="结束日期" onchange="mlApplyDate()">
    <div class="ml-gap"></div>
    <button class="ml-btn" onclick="mlLoad()">刷新</button>
    <button class="ml-btn" onclick="mlCollectOpen()">数据收集</button>
    <button class="ml-btn primary" onclick="mlCompose()">写信</button>
    <button class="ml-btn" onclick="mlLogout()">${ML.demo ? "返回登录" : "退出"}</button>
  </div>
  <div class="ml-main">
    <div class="ml-list-wrap">
      <div class="ml-tabs" id="ml-tabs">${mlTabsHtml()}</div>
      <div class="ml-list" id="ml-list"></div>
    </div>
    <div class="ml-view" id="ml-view"></div>
  </div>`;
  mlRepaintGroupTree();
  mlViewEmpty();
  const listEl = document.getElementById("ml-list");
  if (listEl) listEl.addEventListener("scroll", mlOnScroll);
}

function mlViewEmpty() {
  ++ML.readSeq;
  const v = document.getElementById("ml-view");
  if (!v) return;
  v.innerHTML = `<div class="ml-view-empty">左边选一封信看正文，<br>或者点右上角「写信」。</div>`;
  ML.view = "none";
}

function mlPickFolder(f) {
  if (!ML.groupsOpen && ML.folder === f) return;
  ML.groupsOpen = false;
  ML.group = "";
  ML.folder = f;
  ML.uid = 0;
  ML.items = [];
  mlRepaintTabs();
  mlViewEmpty();
  mlLoad();
}

function mlPickGroup(id, reload = false) {
  if (!ML.groups.some((g) => g.id === id)) return;
  if (!reload && ML.group === id) {
    ML.group = "";
    ML.uid = 0;
    ML.items = [];
    ML.total = null;
    ML.hasMore = false;
    ML.page = 1;
    ML.loading = false;
    mlRepaintTabs();
    mlViewEmpty();
    return;
  }
  ML.groupsOpen = true;
  ML.group = id;
  ML.folder = "INBOX";
  ML.uid = 0;
  ML.items = [];
  mlRepaintTabs();
  mlViewEmpty();
  mlLoad();
}

function mlSearch() {
  const box = document.getElementById("ml-q");
  ML.q = box ? box.value.trim() : "";
  ML.uid = 0;
  mlViewEmpty();
  mlLoad();
}

function mlApplyDate() {
  const from = document.getElementById("ml-from");
  const to = document.getElementById("ml-to");
  ML.dateFrom = from ? from.value : "";
  ML.dateTo = to ? to.value : "";
  ML.uid = 0;
  mlViewEmpty();
  mlLoad();
}

function mlListUrl(offset) {
  const base = ML.group
    ? "/api/modules/mail/list?group=" + encodeURIComponent(ML.group)
    : "/api/modules/mail/list?folder=" + encodeURIComponent(ML.folder);
  return base +
    "&offset=" + offset +
    "&limit=" + ML.pageSize +
    "&q=" + encodeURIComponent(ML.q) +
    "&from=" + encodeURIComponent(ML.dateFrom) +
    "&to=" + encodeURIComponent(ML.dateTo);
}

async function mlLoad(page) {
  if (ML.groupsOpen && !ML.group) {
    const demo = ML.demo, account = ML.active;
    const seq = ++ML.loadSeq;
    if (!demo) await mlRefreshGroups();
    if (seq !== ML.loadSeq || demo !== ML.demo || account !== ML.active) return;
    mlRepaintTabs();
    return;
  }
  const list = document.getElementById("ml-list");
  const messages = document.getElementById("ml-messages");
  if (!list || !messages) return;
  page = page || 1;
  const append = page > 1;
  const seq = ++ML.loadSeq;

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
    r = ML.demo ? mlDemoList(page) : await apiGet(mlListUrl((page - 1) * ML.pageSize));
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (seq !== ML.loadSeq || !messages.isConnected) return;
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
  ML.hasMore = !!data.has_more;
  // 收件箱视图：记录邮件总量（徽标），不按本批/搜索/日期过滤改写
  if (!ML.groupsOpen && ML.folder === "INBOX" && !ML.group && !ML.q && !ML.dateFrom && !ML.dateTo && ML.total != null) {
    ML.inboxCount = ML.total;
  }
  if (ML.uid && !ML.items.some((it) => it.uid === ML.uid)) {
    ML.uid = 0;
    if (ML.view === "read") mlViewEmpty();
  }
  if (!append) mlRenderList();
  mlPaintScrollStatus();
  mlRepaintTabs();
}

function mlAppendItems(items) {
  const messages = document.getElementById("ml-messages");
  if (!messages || !items.length) return;
  const grp = ML.group ? ML.groups.find((g) => g.id === ML.group) : null;
  if (grp) {
    const ul = messages.querySelector(".ml-group-mail-list");
    if (ul) ul.insertAdjacentHTML("beforeend", items.map((it) => `<li>${mlItemHtml(it)}</li>`).join(""));
  } else {
    messages.insertAdjacentHTML("beforeend", items.map(mlItemHtml).join(""));
  }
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
  const grp = ML.group ? ML.groups.find((g) => g.id === ML.group) : null;
  if (!ML.items.length) {
    messages.innerHTML = `<div class="ml-empty">${
      ML.q
        ? "没搜到匹配的邮件"
        : grp
        ? `「${mlEsc(grp.name)}」里还没有符合条件的邮件`
        : "这个文件夹里没有邮件"
    }</div>`;
    return;
  }
  if (grp) {
    messages.innerHTML = `<ul class="ml-group-mail-list" aria-label="${mlEsc(grp.name)}中的邮件">
      ${ML.items.map((it) => `<li>${mlItemHtml(it)}</li>`).join("")}</ul>`;
  } else {
    messages.innerHTML = ML.items.map(mlItemHtml).join("");
  }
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
  const seq = ++ML.readSeq;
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
  const mail = ML.items.find((m) => m.uid === uid)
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
  const atts = (d.attachments || [])
    .map((a, i) => {
      if (a.url || a.data || (a.fields && a.rows)) {
        return `<button type="button" class="ml-att-item" onclick="mlDownloadAtt(${d.uid}, ${i})">
          <span class="ml-att-name">📎 ${mlEsc(a.name)}</span>
          <span class="ml-att-meta">${mlSize(a.size)} · 下载</span>
        </button>`;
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
    if (ML.folder === "Sent") mlLoad();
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
  if (ML.folder === "Sent") mlLoad();
}

/* ---------------- 分组附件数据收集 ---------------- */

function mlCollectOpen() {
  const root = document.getElementById("ml-root");
  if (!root || (!ML.demo && !ML.active) || root.querySelector(".ml-collect")) return;
  const demo = ML.demo;
  const dialog = document.createElement("dialog");
  dialog.className = "ml-collect";
  dialog.setAttribute("aria-labelledby", "ml-collect-title");
  const hasGroups = ML.groups.length > 0;
  dialog.innerHTML = `
    <form class="ml-collect-form">
      <header class="ml-collect-head">
        <h2 id="ml-collect-title">数据收集</h2>
        <button class="ml-btn" type="button" data-close>关闭</button>
      </header>
      <div class="ml-collect-controls">
        <label for="ml-collect-group">邮件分组</label>
        <select id="ml-collect-group" ${hasGroups ? "required" : "disabled"} autofocus>
          <option value="">${hasGroups ? "请选择分组" : "暂无分组，请先新建分组"}</option>
          ${ML.groups.map((g) => `<option value="${mlEsc(g.id)}">${mlEsc(g.name)}</option>`).join("")}
        </select>
        <button class="ml-btn primary" type="submit" ${hasGroups ? "" : "disabled"}>执行</button>
      </div>
      <p class="ml-collect-status" role="status">${demo ? "仅展示演示附件的汇总结果，不读取正式邮件。" : "扫描所选分组的全部收件邮件，不受邮箱分页影响，不会修改邮件状态。"}</p>
      <div class="ml-collect-tabs" role="tablist" aria-label="汇总结果">
        <button class="ml-btn" type="button" role="tab" id="ml-collect-sn" aria-selected="true" aria-controls="ml-collect-grid" data-key="sn">SN 汇总表</button>
        <button class="ml-btn" type="button" role="tab" id="ml-collect-shipping" aria-selected="false" aria-controls="ml-collect-grid" data-key="shipping" tabindex="-1">发货清单总表</button>
      </div>
      <div class="ml-collect-grid" id="ml-collect-grid" role="tabpanel" aria-labelledby="ml-collect-sn" tabindex="0"></div>
      <div class="ml-collect-pager" hidden>
        <button type="button" class="ml-btn" data-step="-1">上一页</button>
        <span></span><button type="button" class="ml-btn" data-step="1">下一页</button>
      </div>
      <details class="ml-collect-issues" hidden><summary></summary><ul></ul></details>
    </form>`;
  root.append(dialog);
  const select = dialog.querySelector("select");
  const run = dialog.querySelector('[type="submit"]');
  const status = dialog.querySelector("[role=status]");
  const grid = dialog.querySelector("[role=tabpanel]");
  const pager = dialog.querySelector(".ml-collect-pager");
  const issues = dialog.querySelector("details");
  const tabs = [...dialog.querySelectorAll("[role=tab]")];
  const account = ML.active;
  const size = 40;
  const titles = { sn: "SN 汇总表", shipping: "发货清单总表" };
  let key = "sn", data = null, busy = false;
  const pages = { sn: 0, shipping: 0 };

  function paint() {
    const table = data?.[key];
    tabs.forEach((tab) => {
      const selected = tab.dataset.key === key;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      tab.textContent = titles[tab.dataset.key] + (data ? `（${data[tab.dataset.key].rows.length}）` : "");
    });
    grid.setAttribute("aria-labelledby", `ml-collect-${key}`);
    grid.setAttribute("aria-busy", String(busy));
    pager.hidden = true;
    if (!table?.fields?.length) {
      grid.innerHTML = `<p class="ml-collect-empty">${busy ? "正在读取分组邮件和 Excel 附件…" : data ? "暂未收集到此类 Excel 数据。" : "选择分组并执行后，汇总结果会显示在这里。"}</p>`;
      return;
    }
    const start = pages[key] * size;
    const rows = table.rows.slice(start, start + size);
    // Render only the current page; all sheet content and source names are untrusted text.
    grid.innerHTML = `<table><thead><tr><th scope="col">来源</th>${table.fields.map((f) => `<th scope="col">${mlEsc(f)}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((r) => {
        const s = data.sources[r.source];
        const source = `${s.subject?.trim() || "（无主题）"} - ${s.sent_at || "发件时间未知"}`;
        const detail = `${s.file} / ${s.sheet} · 第 ${r.line} 行`;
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

  select.value = ML.groups.some((g) => g.id === ML.group) ? ML.group : "";
  dialog.querySelector("[data-close]").onclick = () => dialog.close();
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  for (const tab of tabs) {
    tab.onclick = () => { key = tab.dataset.key; paint(); };
    tab.onkeydown = (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs[1] : tabs.find((t) => t !== tab);
      next.click();
      next.focus();
    };
  }
  pager.querySelectorAll("button").forEach((button) => {
    button.onclick = () => { pages[key] += Number(button.dataset.step); paint(); };
  });
  select.onchange = () => {
    data = null;
    status.textContent = "点击「执行」收集此分组的 Excel 附件。";
    status.classList.remove("warn");
    issues.hidden = true;
    paint();
  };
  dialog.querySelector("form").onsubmit = async (event) => {
    event.preventDefault();
    if (busy || !select.value || account !== ML.active || demo !== ML.demo) return;
    const group = select.value;
    busy = true;
    data = null;
    pages.sn = pages.shipping = 0;
    run.disabled = select.disabled = true;
    status.classList.remove("warn");
    status.textContent = "正在收集，请稍候。分组邮件较多时可能需要几分钟。";
    issues.hidden = true;
    paint();
    try {
      let r;
      if (demo) {
        const selected = demo.groups.find((item) => item.id === group);
        r = selected ? { success: true, data: mlDemoCollection(demo, selected) } : { success: false, message: "未找到演示分组" };
      } else {
        const response = await fetch("/api/modules/mail/collect", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ account, group }), cache: "no-store",
        });
        r = await response.json();
      }
      if (!r?.success || !r.data) throw new Error(r?.message || "数据收集失败");
      if (!dialog.open || !dialog.isConnected || account !== ML.active || demo !== ML.demo) return;
      data = r.data;
      status.textContent = `匹配 ${data.matching_mail} 封邮件 · 找到 ${data.excel_files} 个 Excel · 成功读取 ${data.parsed_files} 个` +
        (data.issue_count ? ` · 有 ${data.issue_count} 项未完成，详见下方` : "");
      status.classList.toggle("warn", data.issue_count > 0);
      if (data.issue_count > 0) {
        issues.hidden = false;
        issues.open = false;
        issues.querySelector("summary").textContent = `查看未完成项（${data.issues.length}${data.issue_count > data.issues.length ? ` / ${data.issue_count}` : ""}）`;
        issues.querySelector("ul").innerHTML = data.issues.map((item) =>
          `<li>${mlEsc([item.subject, item.file, item.message].filter(Boolean).join(" · "))}</li>`).join("");
      }
    } catch (e) {
      status.classList.add("warn");
      status.textContent = e instanceof SyntaxError || e instanceof TypeError ? "无法读取本机服务响应，请刷新页面后重试。" : e.message;
    } finally {
      busy = false;
      run.disabled = select.disabled = false;
      if (dialog.open && dialog.isConnected) paint();
    }
  };
  paint();
  dialog.showModal();
}

/* ---------------- 邮件分组 ---------------- */

function mlGroupClose() {
  const m = document.getElementById("ml-gmask");
  if (m) m.style.display = "none";
}

function mlGroupErr(msg) {
  const h = document.getElementById("ml-g-hint");
  if (h) {
    h.className = "ml-hint";
    h.textContent = msg;
  }
}

function mlGroupFields(g = {}) {
  return `
    <div class="ml-gfields">
      <label><span>分组名称</span><input class="ml-gname" value="${mlEsc(g.name || "")}" placeholder="如 项目邮件"></label>
      <label><span>匹配方式（两项都填时）</span><select class="ml-gmode">
        <option value="all" ${!g.match_any ? "selected" : ""}>同时满足</option>
        <option value="any" ${g.match_any ? "selected" : ""}>满足任一</option>
      </select></label>
      <label><span>发件人名称（可填多个）</span><textarea class="ml-gsenders" rows="3" placeholder="显示名或邮箱前缀均可，如 BenjaminBJ Teng、BenjaminBJ.Teng；多个用逗号或换行分隔">${mlEsc((g.senders || []).join("\n"))}</textarea></label>
      <label><span>邮箱后缀</span><textarea class="ml-grules" rows="2" placeholder="发件人 @ 后的域名，如 @coherent.com">${mlEsc((g.rules || []).map((r) => "@" + r).join("\n"))}</textarea></label>
    </div>`;
}

function mlGroupMgr(okText = "", createOnly = false, editId = "") {
  const selected = ML.groups.find((g) => g.id === editId);
  if (!createOnly && !selected) return;
  let mask = document.getElementById("ml-gmask");
  if (!mask) {
    mask = document.createElement("div");
    mask.className = "ml-mask";
    mask.id = "ml-gmask";
    document.body.appendChild(mask);
  }
  const rows = createOnly ? "" : [selected]
    .map(
      (g) => `
    <div class="ml-grow" data-id="${mlEsc(g.id)}">
      ${mlGroupFields(g)}
      <div class="ml-gactions">
        <button class="ml-btn" onclick="mlGroupSave('${mlEsc(g.id)}', this)">保存</button>
        <button class="ml-btn" onclick="mlGroupDel('${mlEsc(g.id)}', this)">删除</button>
      </div>
    </div>`
    )
    .join("");
  mask.innerHTML = `
  <div class="ml-modal" role="dialog" aria-modal="true" aria-labelledby="ml-group-title" onclick="event.stopPropagation()">
    <div class="ml-modal-hd" id="ml-group-title">${createOnly ? "添加分组" : "编辑分组"}
      <button type="button" class="ml-group-x" aria-label="关闭" title="关闭" onclick="mlGroupClose()">✕</button>
    </div>
    <div class="ml-modal-sub">发件人名称匹配显示名或邮箱前缀（忽略大小写、点号和空格）；邮箱后缀匹配 @ 后的域名。两项至少填一项，多个用逗号或换行分隔；两项都填时默认同时满足，也可选择满足任一。</div>
    <div class="ml-glist">
      ${createOnly ? `<form class="ml-grow ml-gnew" onsubmit="event.preventDefault(); mlGroupSave('', this.querySelector('button[type=submit]'))">
        ${mlGroupFields()}
        <div class="ml-gactions"><button type="submit" class="ml-btn primary">创建分组</button></div>
      </form>` : rows || '<div class="ml-gempty">还没有分组，可用「添加分组」创建。</div>'}
    </div>
    <div class="ml-modal-ft">
      <span class="ml-hint" id="ml-g-hint" style="margin-top:0">${mlEsc(okText || "")}</span>
    </div>
  </div>`;
  mask.style.display = "flex";
  mask.querySelector(".ml-gname")?.focus();
  const h = document.getElementById("ml-g-hint");
  if (h && okText) h.className = "ml-hint ok";
}

async function mlGroupSave(id, btn) {
  if (btn?.disabled) return;
  const demo = ML.demo;
  const account = ML.active;
  const mask = document.getElementById("ml-gmask");
  if (!mask) return;
  const row = id
    ? mask.querySelector(`.ml-grow[data-id="${id}"]`)
    : mask.querySelector(".ml-grow.ml-gnew");
  if (!row) return;
  const name = (row.querySelector(".ml-gname").value || "").trim();
  const rules = row.querySelector(".ml-grules").value.trim();
  const senders = row.querySelector(".ml-gsenders").value.trim();
  const match_any = row.querySelector(".ml-gmode").value === "any";
  if (!name) return mlGroupErr("请填分组名称");
  if (!rules && !senders) return mlGroupErr("请至少填写一项：发件人或邮箱后缀");
  const old = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "保存中…";
  }
  let r = null;
  try {
    const input = { id: id || "", name, rules, senders, match_any };
    r = demo ? mlDemoSaveGroup(demo, input) : await apiPost("/api/modules/mail/group/save", input);
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (btn) {
    btn.disabled = false;
    btn.textContent = old;
  }
  if (demo !== ML.demo || account !== ML.active) return;
  const group = r?.data?.group;
  if (!r?.success || !group?.id) return mlGroupErr(r?.message || "保存失败");
  const index = ML.groups.findIndex((g) => g.id === group.id);
  if (index === -1) ML.groups.push(group);
  else ML.groups[index] = group;
  // 演示模式：两份集合保持同步，避免界面重置后新建分组丢失、邮件回潮到收件箱
  if (demo) {
    const di = demo.groups.findIndex((g) => g.id === group.id);
    if (di === -1) demo.groups.push(group);
    else demo.groups[di] = group;
  }
  if (!id) {
    mlGroupClose();
    ML.q = "";
    const search = document.getElementById("ml-q");
    if (search) search.value = "";
    mlPickGroup(group.id);
    return;
  }
  mlGroupClose();
  if (ML.group === group.id) mlPickGroup(group.id, true);
  else mlRepaintTabs();
}

async function mlGroupDel(id, btn) {
  const demo = ML.demo;
  const account = ML.active;
  const g = ML.groups.find((x) => x.id === id);
  if (!g) return;
  if (!window.confirm(`删除分组「${g.name}」？分组里的邮件不会被删除，只是不再归类显示。`)) return;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "删除中…";
  }
  let r = null;
  try {
    if (demo) {
      demo.groups.splice(demo.groups.findIndex((item) => item.id === id), 1);
      ML.groups = ML.groups.filter((g) => g.id !== id);
      r = { success: true };
    } else {
      r = await apiPost("/api/modules/mail/group/remove", { id });
    }
  } catch (e) {
    r = { success: false, message: "连不上本地服务：" + e.message };
  }
  if (!r.success) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "删除";
    }
    return mlGroupErr(r.message || "删除失败");
  }
  if (demo !== ML.demo || account !== ML.active) return;
  const wasActive = ML.group === id;
  if (!demo) await mlRefreshGroups();
  if (demo !== ML.demo || account !== ML.active) return;
  if (wasActive) {
    ML.group = "";
    ML.folder = "INBOX";
    ML.uid = 0;
    ML.items = [];
    ML.total = null;
    ML.hasMore = false;
    ML.page = 1;
    ML.loading = false;
    mlViewEmpty();
  }
  mlGroupClose();
  mlRepaintTabs();
  if (wasActive && !ML.groupsOpen) mlLoad();
  else if (!ML.groupsOpen) mlRenderList();
}

/* ---------------- 账号操作 ---------------- */

async function mlLogout() {
  if (ML.demo) {
    ML.demo = null;
    mlGroupClose();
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
  ML.group = "";
  ML.groups = [];
  ML.view = "none";
  mlGroupClose();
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
