/* =========================================================
   飞书灯控：多台设备常连接管理 + 单发 / 批量下发
   ========================================================= */

const LT = { devices: [], actions: [], sel: "", localIp: "", localSubnet: "", busy: false, batchSel: new Set(), stat: {}, trigger: { ids: [], draft: new Set(), enabled: false, items: [] }, logTimer: null, logSig: "" };

/** 进入模块时渲染整页。 */
function renderLight(m) {
  const area = document.getElementById("content");
  area.classList.remove("audit-mode");
  area.classList.remove("log-mode");
  area.innerHTML = `
    <div class="lt-wrap">
      <div class="lt-card">
        <div class="lt-head">
          <div class="lt-title">设备列表<span class="lt-count" id="lt-count"></span></div>
          <div class="lt-head-ops">
            <button class="lt-add" onclick="ltOpenScan()">扫描设备</button>
            <button class="lt-add ghost" onclick="ltOpenDevice('')">添加设备</button>
          </div>
        </div>
        <div class="lt-dev-head">
          <span></span><span>名称</span><span>地址</span><span>自动熄灭</span><span>操作</span>
        </div>
        <div class="lt-devs" id="lt-devs"></div>
      </div>

      <div class="lt-card">
        <div class="lt-head">
          <div class="lt-title">指令下发</div>
          <div class="lt-target">
            <span class="lt-label">目标设备</span>
            <select class="lt-select" id="lt-target" onchange="ltSelect(this.value)"></select>
            <span class="lt-conn" id="lt-conn"><span class="lt-dot"></span><span id="lt-conn-text">未连接</span></span>
          </div>
        </div>
        <div class="lt-groups" id="lt-groups"></div>
      </div>

      <div class="lt-card">
        <div class="lt-head">
          <div class="lt-title">批量下发</div>
          <div class="lt-target">
            <span class="lt-label">指令</span>
            <select class="lt-select" id="lt-batch-act"></select>
            <span class="lt-link" onclick="ltBatchAll()">全选</span>
            <span class="lt-link" onclick="ltBatchNone()">清空</span>
            <button class="btn btn-light lt-stop-all" onclick="ltStopAll(this)" title="0x16：所有设备停止播放并关灯">全部停止</button>
            <button class="btn btn-primary" onclick="ltBatch()">批量下发</button>
          </div>
        </div>
        <div class="lt-chips" id="lt-chips"></div>
        <div class="lt-batch-res" id="lt-batch-res"></div>
      </div>

      <div class="lt-card">
        <div class="lt-head">
          <div class="lt-title">消息触发</div>
          <div class="lt-target">
            <span class="lt-label">凭证</span>
            <div class="lt-pick" id="lt-pick">
              <button class="lt-pick-btn" id="lt-cred-btn" onclick="ltCredOpen(event)">
                <span id="lt-cred-label">选择凭证</span>
              </button>
              <div class="lt-pick-pop" id="lt-cred-pop" onclick="event.stopPropagation()">
                <div class="lt-pick-list" id="lt-cred-list"></div>
                <div class="lt-pick-foot">
                  <span class="lt-pick-hint" id="lt-cred-hint"></span>
                  <button class="btn btn-primary" onclick="ltCredDone()">确定</button>
                </div>
              </div>
            </div>
            <span class="lt-conn" id="lt-trigger-stat"><span class="lt-dot"></span><span id="lt-trigger-text">未启用</span></span>
            <button class="btn btn-primary" id="lt-trigger-btn" onclick="ltToggleTrigger()">启用</button>
          </div>
        </div>
        <div class="lt-trigger-tip" id="lt-trigger-tip">群里发「爆闪」「慢闪」「常亮」「熄灭」，或 GDGJ-1（第 1 曲循环）/ GDGJ-2-1（第 2 曲播一遍），机器人收到就自动下发到设备。</div>
      </div>

      <div class="lt-card">
        <div class="lt-head">
          <div class="lt-title">下发记录</div>
          <div class="lt-sub"><span class="lt-link" onclick="ltRefreshLogs()">刷新</span></div>
        </div>
        <div class="lt-logs" id="lt-logs"><div class="lt-empty">暂无记录</div></div>
      </div>
    </div>`;

  ltStartLogPoll();
  ltLoad();
}

/** 下发记录自动刷新：2 秒一轮，内容没变就不重绘，免得悬停时闪。 */
function ltStartLogPoll() {
  ltStopLogPoll();
  LT.logTimer = setInterval(() => {
    if (!document.getElementById("lt-logs")) { ltStopLogPoll(); return; } // 已切到别的模块
    if (document.hidden) return;
    ltRefreshLogs(true);
  }, 2000);
}

function ltStopLogPoll() {
  if (LT.logTimer) {
    clearInterval(LT.logTimer);
    LT.logTimer = null;
  }
}

async function ltLoad() {
  let res;
  try {
    res = await apiGet("/api/modules/light/config");
  } catch (e) {
    toast("读取配置失败，本地服务未响应");
    return;
  }
  if (!res || !res.success) {
    toast((res && res.message) || "读取配置失败");
    return;
  }
  const cfg = (res.data && res.data.config) || {};
  LT.devices = cfg.devices || [];
  LT.actions = (res.data && res.data.actions) || [];
  LT.localIp = (res.data && res.data.local_ip) || "";
  LT.localSubnet = (res.data && res.data.local_subnet) || "";
  if (!LT.devices.some((d) => d.id === LT.sel)) LT.sel = LT.devices[0] ? LT.devices[0].id : "";
  LT.batchSel.forEach((id) => {
    if (!LT.devices.some((d) => d.id === id)) LT.batchSel.delete(id);
  });

  ltRenderDevices();
  ltRenderTargets();
  ltRenderCmds();
  ltRenderBatch();
  ltRenderConn();
  await ltLoadTrigger(cfg);
  ltRefreshLogs();
  ltSyncVol(true);
}

/* ---------------- 消息触发（绑定一个凭证，收消息即下发） ---------------- */

async function ltLoadTrigger(cfg) {
  LT.trigger.ids = Array.isArray(cfg && cfg.trigger_app_ids) ? cfg.trigger_app_ids.slice() : [];
  LT.trigger.enabled = !!(cfg && cfg.feishu_enabled);
  LT.trigger.hasDevice = !!(LT.devices && LT.devices.length);
  await ltRefreshCredList();
  // 绑定的凭证被删了就别留在配置里：界面上不该出现「xxx（已删除）」
  const alive = (LT.trigger.items || []).map((x) => x.appId);
  const kept = LT.trigger.ids.filter((id) => alive.includes(id));
  if (kept.length !== LT.trigger.ids.length) {
    LT.trigger.ids = kept;
    if (!kept.length) LT.trigger.enabled = false;
    await ltSaveTrigger(true);
    ltRenderCredLabel();
  }
  ltRenderTrigger();
}

/** 重新拉凭证列表：刷新按钮文案和面板里的勾选项。点开面板时也会调，刚加的凭证立刻能选。 */
async function ltRefreshCredList() {
  let items = [];
  try {
    const r = await apiGet("/api/credentials");
    items = (r && r.data && r.data.items) || [];
  } catch (e) {
    items = [];
  }
  LT.trigger.items = items.filter((x) => x.appId);
  // 长连接要手动点「连接」，这里把状态带上，界面才能提示“还没连”
  let ws = {};
  try {
    const s = await apiGet("/api/ws/status");
    (s && s.data && s.data.items ? s.data.items : []).forEach((x) => {
      if (x.appId) ws[x.appId] = x.state || "";
    });
  } catch (e) {
    ws = {};
  }
  LT.trigger.ws = ws;
  ltRenderCredLabel();
  ltRenderCredList();
}

/** 勾选的凭证里至少有一条带 App Secret 才算能用。 */
function ltTriggerUsable() {
  const items = LT.trigger.items || [];
  return (LT.trigger.ids || []).some((id) => {
    const it = items.find((x) => x.appId === id);
    return it && it.hasSecret;
  });
}

function ltRenderCredLabel() {
  const el = document.getElementById("lt-cred-label");
  if (!el) return;
  const ids = LT.trigger.ids || [];
  if (!ids.length) {
    el.textContent = "选择凭证";
    return;
  }
  const items = LT.trigger.items || [];
  const live = ids.filter((id) => items.some((x) => x.appId === id));
  if (!live.length) {
    el.textContent = "选择凭证";
    return;
  }
  if (live.length === 1) {
    const one = items.find((x) => x.appId === live[0]);
    el.textContent = one ? one.name || one.appId : "选择凭证";
    return;
  }
  el.textContent = `已选 ${live.length} 个凭证`;
}

function ltRenderCredList() {
  const box = document.getElementById("lt-cred-list");
  if (!box) return;
  const items = LT.trigger.items || [];
  const draft = LT.trigger.draft || new Set();
  if (!items.length) {
    box.innerHTML = `<div class="lt-pick-empty">还没有凭证，先去「凭证管理」添加</div>`;
    return;
  }
  box.innerHTML = items
    .map((it) => {
      const on = draft.has(it.appId);
      const miss = it.hasSecret ? "" : `<span class="lt-pick-miss">缺 App Secret</span>`;
      const st = (LT.trigger.ws || {})[it.appId];
      const wsTip = it.hasSecret
        ? `<span class="lt-pick-ws${st === "connected" ? " ok" : ""}">${st === "connected" ? "已连接" : "未连接"}</span>`
        : "";
      return `<label class="lt-pick-item">
        <input type="checkbox"${on ? " checked" : ""} onchange="ltCredToggle('${escapeHtml(it.appId)}', this.checked)" />
        <span class="lt-pick-name" title="${escapeHtml(it.appId)}">${escapeHtml(it.name || it.appId)}</span>
        ${miss}${wsTip}
      </label>`;
    })
    .join("");
}

function ltCredToggle(appId, on) {
  if (!LT.trigger.draft) LT.trigger.draft = new Set();
  if (on) LT.trigger.draft.add(appId);
  else LT.trigger.draft.delete(appId);
  ltRenderCredHint();
}

function ltRenderCredHint() {
  const el = document.getElementById("lt-cred-hint");
  if (!el) return;
  const n = (LT.trigger.draft || new Set()).size;
  el.textContent = n ? `已勾选 ${n} 个，消息来了都会触发` : "勾选后点确定";
}

/** 点开凭证面板：每次打开都重新拉一次列表，刚在「凭证管理」加完的立刻能勾。 */
async function ltCredOpen(e) {
  if (e) e.stopPropagation();
  const pop = document.getElementById("lt-cred-pop");
  if (!pop) return;
  if (pop.style.display === "block") {
    pop.style.display = "none";
    return;
  }
  LT.trigger.draft = new Set(LT.trigger.ids || []);
  await ltRefreshCredList();
  ltRenderCredHint();
  pop.style.display = "block";
  // 点面板外面收起
  document.removeEventListener("click", ltCredOutside);
  setTimeout(() => document.addEventListener("click", ltCredOutside, { once: true }), 0);
}

function ltCredOutside() {
  const pop = document.getElementById("lt-cred-pop");
  if (pop) pop.style.display = "none";
}

async function ltCredDone() {
  const pop = document.getElementById("lt-cred-pop");
  if (pop) pop.style.display = "none";
  LT.trigger.ids = Array.from(LT.trigger.draft || []);
  if (!LT.trigger.ids.length) LT.trigger.enabled = false;
  ltRenderCredLabel();
  ltRenderTrigger();
  if (await ltSaveTrigger()) {
    toast(LT.trigger.ids.length ? `已绑定 ${LT.trigger.ids.length} 个凭证` : "已清空凭证");
  }
}

function ltRenderTrigger() {
  const btn = document.getElementById("lt-trigger-btn");
  const stat = document.getElementById("lt-trigger-stat");
  const text = document.getElementById("lt-trigger-text");
  const tip = document.getElementById("lt-trigger-tip");
  if (!btn) return;
  const ids = LT.trigger.ids || [];
  const items = LT.trigger.items || [];
  const picked = ids.length > 0;
  const ok = picked && ltTriggerUsable();
  const gone = ids.filter((id) => !items.some((x) => x.appId === id)).length; // 已被删除的
  const noSecret = ids.filter((id) => {
    const it = items.find((x) => x.appId === id);
    return it && !it.hasSecret;
  }).length;
  btn.disabled = !ok;
  btn.textContent = LT.trigger.enabled ? "停用" : "启用";
  if (stat) stat.className = "lt-conn" + (ok && LT.trigger.enabled ? " ok" : "");
  if (text) {
    text.textContent = !picked
      ? "未选择凭证"
      : !ok
        ? "凭证不可用"
        : LT.trigger.enabled
          ? `已启用 · ${ids.length} 个`
          : "未启用";
  }

  let msg;
  if (noSecret && ok) {
    msg = `其中 ${noSecret} 个没有 App Secret（TAT / UAT 收不到消息），这些不会触发`;
  } else if (gone) {
    msg = `${gone} 个凭证已被删除，重新勾选`;
  } else if (!picked) {
    msg = "勾选凭证后点启用；指令写 GDGJ-曲目（如 GDGJ-1 = 第 1 曲循环），或 GDGJ-曲目-0/1";
  } else if (!ok) {
    msg = "勾的凭证都没有 App Secret（TAT / UAT 收不到消息），去「凭证管理」加应用凭证";
  } else if (!ids.some((id) => (LT.trigger.ws || {})[id] === "connected")) {
    msg = "这些凭证还没连接，去「凭证管理」点「连接」，消息才会进来";
  } else if (!LT.trigger.hasDevice) {
    msg = "还没有设备，先在上面添加报警灯，否则消息来了无处下发";
  } else if (LT.trigger.enabled) {
    msg = "群里发「GDGJ-1」（第 1 曲循环）或「GDGJ-2-1」（第 2 曲播一遍）即下发；「爆闪」「慢闪」「常亮」「熄灭」同样可用";
  } else {
    msg = "点「启用」后开始监听这些机器人的消息";
  }
  if (tip) {
    tip.style.display = "";
    tip.textContent = msg;
  }
}

async function ltSaveTrigger(quiet) {
  const res = await apiPost("/api/modules/light/config", {
    trigger_app_ids: LT.trigger.ids || [],
    feishu_enabled: LT.trigger.enabled,
  });
  if (!res || !res.success) {
    if (!quiet) toast((res && res.message) || "保存失败");
    return false;
  }
  return true;
}

async function ltToggleTrigger() {
  if (!(LT.trigger.ids || []).length) return;
  const want = !LT.trigger.enabled;
  LT.trigger.enabled = want;
  ltRenderTrigger();
  if (!(await ltSaveTrigger())) {
    LT.trigger.enabled = !want;
    ltRenderTrigger();
    return;
  }
  toast(want ? "消息触发已启用" : "消息触发已停用");
}

function ltCur() {
  return LT.devices.find((d) => d.id === LT.sel) || null;
}

/** ms 时长 → 「刚刚 / 12 分钟」。 */
function ltSince(since) {
  if (!since) return "";
  const secs = Math.max(0, Math.round((Date.now() - since) / 1000));
  if (secs < 60) return `${Math.max(1, secs)} 秒`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.round(hours / 24)} 天`;
}

// ---------------- 设备列表 ----------------

function ltRenderDevices() {
  const box = document.getElementById("lt-devs");
  const cnt = document.getElementById("lt-count");
  if (cnt) cnt.innerText = LT.devices.length ? ` · ${LT.devices.length} 台` : "";
  if (!box) return;
  if (!LT.devices.length) {
    box.innerHTML = `<div class="lt-empty">还没有设备：点右上角「扫描设备」扫出局域网里的灯，扫到的地址点「添加」就进清单；已知 IP 也可以直接「添加设备」</div>`;
    return;
  }
  box.innerHTML = LT.devices
    .map((d) => {
      const st = LT.stat[d.id] || {};
      const linked = !!d.connected;
      const dot = st.s === "wait" ? "wait" : st.s === "bad" ? "bad" : linked ? "ok" : "";
      const connText = linked ? "断开" : "连接";
      return `
    <div class="lt-dev-row ${d.id === LT.sel ? "sel" : ""}" data-id="${escapeHtml(d.id)}" onclick="ltSelect('${escapeHtml(d.id)}')">
      <span class="lt-dev-dot ${dot}"></span>
      <span class="lt-dev-name">${escapeHtml(d.name || "未命名设备")}</span>
      <span class="lt-dev-addr">
        <span class="lt-mono">${escapeHtml(d.host + ":" + d.port)}</span>
        ${d.model ? `<span class="lt-dev-model">${escapeHtml(d.model)}</span>` : ""}
        ${d.mac ? `<span class="lt-dev-mac lt-mono" title="点击复制 MAC" onclick="event.stopPropagation();ltCopyText('${escapeHtml(d.mac)}','MAC')">${escapeHtml(d.mac)}</span>` : ""}
      </span>
      <span class="lt-dev-auto">${d.auto_off_secs ? d.auto_off_secs + "s" : "—"}</span>
      <span class="lt-dev-ops" onclick="event.stopPropagation()">
        <span class="lt-op ${linked ? "danger" : "primary"}" onclick="ltToggleConn('${escapeHtml(d.id)}')">${connText}</span>
        <span class="lt-op" onclick="ltProbe('${escapeHtml(d.id)}')">测试</span>
        <span class="lt-op" onclick="ltOpenDevice('${escapeHtml(d.id)}')">编辑</span>
        <span class="lt-op danger ${linked ? "off" : ""}" onclick="ltDeleteDevice('${escapeHtml(d.id)}')">删除</span>
      </span>
    </div>`;
    })
    .join("");
}

function ltRenderTargets() {
  const sel = document.getElementById("lt-target");
  if (!sel) return;
  if (!LT.devices.length) {
    sel.innerHTML = `<option value="">未添加设备</option>`;
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  sel.innerHTML = LT.devices
    .map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name || d.host)}</option>`)
    .join("");
  sel.value = LT.sel;
}

function ltSelect(id) {
  LT.sel = id || "";
  LT.volFor = ""; // 换了设备，输入框重新跟随它的保存值
  ltRenderDevices();
  const sel = document.getElementById("lt-target");
  if (sel && LT.sel) sel.value = LT.sel;
  ltRenderConn();
  ltSyncVol(true);
}

function ltRenderConn() {
  const box = document.getElementById("lt-conn");
  const txt = document.getElementById("lt-conn-text");
  if (!box || !txt) return;
  const d = ltCur();
  box.className = "lt-conn";
  if (!d) {
    txt.innerText = "未添加设备";
    return;
  }
  const st = LT.stat[d.id] || {};
  if (st.s === "wait") {
    box.classList.add("wait");
    txt.innerText = st.text || "连接中…";
    return;
  }
  if (d.connected) {
    box.classList.add("ok");
    const held = ltSince(d.since);
    txt.innerText = held ? `已连接 · ${held}` : "已连接";
    return;
  }
  if (st.s === "bad") {
    box.classList.add("bad");
    txt.innerText = st.text || "连接失败";
    return;
  }
  if (st.s === "ok") {
    box.classList.add("ok");
    txt.innerText = st.text || "已连接";
    return;
  }
  txt.innerText = "未连接";
}

/** 临时状态：不会覆盖真实连接态，几秒后自动清掉。 */
function ltSetStat(id, s, text) {
  LT.stat[id] = { s, text };
  ltRenderDevices();
  if (id === LT.sel) ltRenderConn();
  if (s === "wait") return;
  setTimeout(() => {
    if (LT.stat[id] && LT.stat[id].s === s) {
      delete LT.stat[id];
      ltRenderDevices();
      if (id === LT.sel) ltRenderConn();
    }
  }, 4000);
}

// ---------------- 连接管理 ----------------

async function ltToggleConn(id) {
  const d = LT.devices.find((x) => x.id === id);
  if (!d || LT.busy) return;
  LT.busy = true;
  ltSetStat(id, "wait", d.connected ? "断开中…" : "连接中…");
  const url = d.connected ? "/api/modules/light/device/disconnect" : "/api/modules/light/device/connect";
  let res;
  try {
    res = await apiPost(url, { id });
  } catch (e) {
    LT.busy = false;
    ltSetStat(id, "bad", "未响应");
    toast("操作失败：本地服务未响应");
    return;
  }
  LT.busy = false;
  if (!res || !res.success) {
    ltSetStat(id, "bad", d.connected ? "断开失败" : "连接失败");
    toast((res && res.message) || "操作失败");
    return;
  }
  delete LT.stat[id];
  // 连上的同时，后端会按这台设备的档案把音量设回去，这里如实说出来
  const restored = res.data && res.data.restored;
  toast(
    d.connected
      ? "已断开"
      : `已连接 ${d.host}:${d.port}${restored ? " · " + restored : ""}`,
    restored ? 5200 : 2400
  );
  await ltLoad();
}

// ---------------- 指令下发 ----------------

const LT_GROUPS = [
  ["light", "灯光"],
  ["gdgj", "曲目"],
  ["setting", "音量"],
  ["query", "查询"],
];

function ltRenderCmds() {
  const box = document.getElementById("lt-groups");
  if (!box) return;
  if (!LT.actions.length) {
    box.innerHTML = `<div class="lt-empty">没有读到指令表</div>`;
    return;
  }
  box.innerHTML = LT_GROUPS.map(([group, title]) => {
    // 停止 / 静音都是对"当前正在播的东西"下手，跟曲目同一条线更顺手，所以放在曲目下发右侧
    const soundOps = `<span class="lt-sec-ops lt-sec-ops-inline">
             <button class="lt-mini" onclick="ltStop(this)" title="0x16 停止播放（同时关灯）">停止</button>
             <button class="lt-mini" onclick="ltMute(this)" title="0x06 音量 = 0">静音</button>
           </span>`;
    if (group === "gdgj") {
      const sel = LT.gdgjSel || (LT.gdgjSel = { track: 1, mode: "0" });
      const tracks = Array.from({ length: 60 }, (_, i) => {
        const n = i + 1;
        return `<option value="${n}"${n === sel.track ? " selected" : ""}>第 ${n} 首</option>`;
      }).join("");
      return `<div class="lt-sec">
        <div class="lt-sec-title">曲目</div>
        <div class="lt-grid lt-grid-line">
          <div class="lt-pitem lt-pitem-gdgj" title="选第几首、选循环还是播一遍，点「下发」">
            <span class="lt-pname">曲目</span>
            <select class="lt-pin lt-pin-sel lt-pin-track" id="ltp-track"
              onchange="ltGdgjRemember()">${tracks}</select>
            <select class="lt-pin lt-pin-sel lt-pin-mode" id="ltp-mode"
              onchange="ltGdgjRemember()">
              <option value="0"${sel.mode === "0" ? " selected" : ""}>循环</option>
              <option value="1"${sel.mode === "1" ? " selected" : ""}>播一遍</option>
            </select>
            <button class="lt-pgo" onclick="ltGdgj(this)">下发</button>
          </div>
          ${soundOps}
        </div>
        <div class="lt-cmd-hint">选好曲目和模式点「下发」：<b>循环</b> = 一直播，点「停止」才停；<b>播一遍</b> = 播完自己停。群里发 <b>GDGJ-1</b>（第 1 首循环）/ <b>GDGJ-2-1</b>（第 2 首播一遍）也一样生效。</div>
      </div>`;
    }
    // 波特率、机号属于现场施工设置，不在面板上暴露
    const HIDDEN = ["set_baud", "set_addr"];
    const list = LT.actions.filter((a) => a.group === group && !HIDDEN.includes(a.key));
    if (!list.length) return "";
    return `<div class="lt-sec">
      <div class="lt-sec-title"><span>${title}</span></div>
      <div class="lt-grid">${list.map(ltCmdNode).join("")}</div>
    </div>`;
  }).join("");
}

function ltCmdNode(a) {
  const key = escapeHtml(a.key);
  const name = escapeHtml(a.name);
  const go = `<button class="lt-pgo" onclick="ltCmd('${key}', this)">下发</button>`;

  if (a.key === "combo_play") {
    return `<div class="lt-pitem" title="${escapeHtml(a.desc)}">
      <span class="lt-pname">${name}</span>
      <input class="lt-pin lt-pin-wide" id="ltp-pairs" placeholder="01-02,02-03" />
      ${go}
    </div>`;
  }

  // 音量：输入框回显该设备保存过的值，成功下发后落盘；锁定后下发播放指令前会自动校验并纠正
  if (a.key === "set_vol") {
    const p = a.params[0];
    const d = ltCur();
    const saved = d && typeof d.volume === "number" ? d.volume : p.default;
    return `<div class="lt-pitem lt-pitem-vol" title="${escapeHtml(a.desc)}">
      <span class="lt-pname">${name}</span>
      <span class="lt-plabel">音量</span>
      <input class="lt-pin" id="ltp-set_vol-vol" value="${saved}" title="${p.min}-${p.max}" />
      ${go}
      <label class="lt-vol-lock" title="锁定后：每次下发播放指令前先读设备音量，跟保存值不一致就按保存值重下">
        <input type="checkbox" id="lt-vol-lock" ${d && d.volume_lock ? "checked" : ""} onchange="ltVolLock(this)" />锁定
      </label>
      <span class="lt-vol-tip" id="lt-vol-tip"></span>
    </div>`;
  }

  if (a.params && a.params.length) {
    const pins = a.params
      .map((p) => {
        const id = `ltp-${escapeHtml(a.key)}-${escapeHtml(p.key)}`;
        const label = `<span class="lt-plabel">${escapeHtml(p.key === "code" ? "波特率" : p.label)}</span>`;
        if (p.key === "code") {
          return `${label}<select class="lt-pin lt-pin-sel lt-pin-baud" id="${id}">
            <option value="1">9600</option>
            <option value="2">19200</option>
            <option value="3">38400</option>
            <option value="4">57600</option>
            <option value="5">115200</option>
            <option value="6">256000</option>
            <option value="7">35250</option>
            <option value="9">4800</option>
          </select>`;
        }
        return `${label}<input class="lt-pin" id="${id}" value="${p.default}" title="${p.min}-${p.max}" />`;
      })
      .join("");
    return `<div class="lt-pitem" title="${escapeHtml(a.desc)}">
      <span class="lt-pname">${name}</span>${pins}${go}
    </div>`;
  }

  return `<button class="lt-btn" title="${escapeHtml(a.desc)}" onclick="ltCmd('${key}', this)">${name}</button>`;
}

// ---------------- 音量：保存 / 校验 / 锁定 ----------------

/** 锁定开关：写进设备配置，之后每次下发播放指令前都会自动校验。 */
async function ltVolLock(el) {
  const d = ltCur();
  if (!d) {
    el.checked = false;
    return;
  }
  const on = !!el.checked;
  let res;
  try {
    res = await apiPost("/api/modules/light/device/volume", { device_id: d.id, lock: on });
  } catch (e) {
    el.checked = !on;
    toast("保存失败：本地服务未响应");
    return;
  }
  if (!res || !res.success) {
    el.checked = !on;
    toast((res && res.message) || "保存失败");
    return;
  }
  await ltSyncDevices();
  ltVolState();
  toast(on ? "已锁定：下发播放指令前会校验音量" : "已取消音量锁定", 2400);
  if (on) ltVolCheck();
}

/** 把保存值填回输入框（同一台设备且非强制时不覆盖用户正在改的数字）。 */
function ltSyncVol(force) {
  const d = ltCur();
  const el = document.getElementById("ltp-set_vol-vol");
  const lock = document.getElementById("lt-vol-lock");
  if (!d) return;
  if (el && (force || LT.volFor !== d.id)) {
    el.value = String(typeof d.volume === "number" ? d.volume : Number(el.value || 30));
    LT.volFor = d.id;
  }
  if (lock) lock.checked = !!d.volume_lock;
  ltVolState();
  if (d.connected) ltVolCheck();
}

/** 只更新状态文字，不发查询。 */
function ltVolState() {
  const d = ltCur();
  const tip = document.getElementById("lt-vol-tip");
  if (!tip) return;
  if (!d || typeof d.volume !== "number") {
    tip.className = "lt-vol-tip";
    tip.innerText = d ? "未保存" : "";
    return;
  }
  tip.className = "lt-vol-tip";
  tip.innerText = `已保存 ${d.volume}${d.volume_lock ? " · 锁定" : ""}`;
}

/** 校验：真读一次设备音量（0x43），跟保存值比对。 */
async function ltVolCheck() {
  const d = ltCur();
  const tip = document.getElementById("lt-vol-tip");
  if (!d || !tip || typeof d.volume !== "number" || !d.connected) return;
  const want = d.id;
  let res;
  try {
    res = await apiPost("/api/modules/light/vol_check", { device_id: d.id });
  } catch (e) {
    return;
  }
  const now = ltCur();
  if (!now || now.id !== want) return; // 期间换了设备，别把结果显示到别人身上
  if (!res || !res.success) {
    tip.className = "lt-vol-tip warn";
    tip.innerText = `已保存 ${d.volume} · 没连上，未校验`;
    return;
  }
  const v = res.data || {};
  if (typeof v.current !== "number") {
    tip.className = "lt-vol-tip warn";
    tip.innerText = `已保存 ${v.saved} · 设备没回音量`;
    return;
  }
  if (v.current === v.saved) {
    tip.className = "lt-vol-tip ok";
    tip.innerText = `已保存 ${v.saved} · 设备一致`;
  } else {
    tip.className = "lt-vol-tip warn";
    tip.innerText = `设备当前 ${v.current}，保存 ${v.saved} · 不一致`;
  }
}

/** 记住曲目区选的是第几首、什么模式（界面重绘后不跳回第 1 首）。 */
function ltGdgjRemember() {
  const t = document.getElementById("ltp-track");
  const m = document.getElementById("ltp-mode");
  LT.gdgjSel = { track: t ? Number(t.value) || 1 : 1, mode: m ? String(m.value) : "0" };
}

/** 「曲目」区：把选中的曲目按选中的模式下发到当前设备。 */
async function ltGdgj(btn) {
  const d = ltCur();
  if (!d) {
    toast("先添加一台设备");
    return;
  }
  if (!d.connected) {
    toast(`${d.name} 还没连接，先在设备列表点「连接」`, 3500);
    return;
  }
  const selEl = document.getElementById("ltp-track");
  const modeEl = document.getElementById("ltp-mode");
  const wantTrack = selEl ? Number(selEl.value) || 1 : 1;
  const idx = modeEl ? Number(modeEl.value) : 0;
  // 一段 = 循环，两段 = 曲目 + 1（播一遍）
  const text = idx === 1 ? `GDGJ-${wantTrack}-1` : `GDGJ-${wantTrack}`;
  ltGdgjRemember();
  if (LT.busy && LT.busyAt && Date.now() - LT.busyAt > 6000) LT.busy = false;
  if (LT.busy) {
    toast("上一条指令还在下发，稍等", 1500);
    return;
  }

  LT.busy = true;
  LT.busyAt = Date.now();
  if (btn) btn.classList.add("disabled");
  let res;
  try {
    res = await apiPost("/api/modules/light/gdgj", { device_id: d.id, text });
  } catch (e) {
    LT.busy = false;
    if (btn) btn.classList.remove("disabled");
    toast("下发失败：本地服务未响应");
    return;
  }
  LT.busy = false;
  if (btn) btn.classList.remove("disabled");

  if (!res || !res.success) {
    toast((res && res.message) || "下发失败", 4000);
    ltRefreshLogs();
    return;
  }
  const r = res.data || {};
  if (r.ok === false) {
    toast(r.error || "下发失败", 4000);
    ltRefreshLogs();
    return;
  }
  // 组合播放没有应答字节，后端下发后会采样几次「在播第几曲」。
  // 注意：部分机型组合播放时根本不上报曲目号（DH 恒为 0，但确实在响），
  // 所以「没问到/问到 0」只能当中性结果，不能据此说"没播"。
  const vol = typeof r.device_volume === "number" ? r.device_volume : null;
  const volTip = vol !== null && vol <= 3 ? `；当前音量 ${vol} 偏小，听不清就调到 5 以上` : "";
  const track = typeof r.playing_track === "number" ? r.playing_track : 0;
  if (r.fallback === "folder") {
    toast(`${text} 已下发。这首不在原来的文件夹里，已自动换个文件夹重发`, 5000);
    ltRefreshLogs();
    return;
  }
  if (r.fallback === "combo" || r.fallback === "play_track") {
    // 第一条指令这一发从头到尾没响过，后端已经换了另一种方式重发
    const how = r.fallback === "combo" ? "组合播放" : "指定曲目";
    toast(
      `${text} 已下发。这条指令它没播，已改用「${how}」重发；要是它一直循环，点「停止」即可`,
      5200
    );
    ltRefreshLogs();
    return;
  }
  // 第 3 段写 0 = 循环：播就一直播，只有「停止」能结束
  if (r.want_loop === true) {
    if (r.playing === false) {
      if (r.missed_file) {
        toast(`${text} 已下发，但设备说找不到这首；平铺在根目录就写 GDGJ-0-${r.want_track}-0`, 6500);
      } else {
        toast(`${text} 已下发 · 循环已开`, 2200);
      }
    } else if (r.playing === true) {
      toast(`${text} 已下发，第 ${r.want_track} 曲正在循环播，点「停止」才会停${volTip}`, 6000);
    } else {
      toast(`${text} 已下发循环指令；设备没回报播放状态，听到声音就是循环起来了${volTip}`, 6000);
    }
    ltRefreshLogs();
    return;
  }
  if (r.playing === true && track > 0 && track !== r.want_track) {
    toast(`${text} 已下发，但设备当前播报第 ${track} 曲，不是第 ${r.want_track} 曲，检查曲目号`, 6000);
  } else if (r.playing === true) {
    // 曲目号为 0 = 这台机型不回报曲目号，但 0x42 已经确认「正在播放」
    toast(`${text} 已下发，设备正在播放${track > 0 ? `第 ${r.want_track} 曲` : "（这台机型不回报曲目号）"}${volTip}`, 4200);
  } else if (r.playing === false) {
    if (r.missed_file) {
      // 设备明说「未找到指定文件」：这是真问题，得说清楚去哪找
      toast(
        `${text} 已下发，但设备说找不到这首。先确认设备里到底几首（解压后是不是平铺在根目录）；平铺在根目录就写 GDGJ-0-${r.want_track}-1`,
        6500
      );
    } else {
      // 只是采样时已经播完（提示音很短），不是失败，别弹红的
      toast(`${text} 已下发 · 已播完`, 2200);
    }
  } else {
    toast(`${text} 已下发。设备没回报播放状态（连接可能不稳），听到声音就是正常的${volTip}`, 6000);
  }
  ltRefreshLogs();
}

/** 停止：直接下发 0x16，取消当前播放（这颗芯片停止时会顺手把警灯关掉）。 */
async function ltStop(btn) {
  await ltCmd("stop", btn);
}

/** 静音：音量一键归 0（0x06 + 参数 0），并把「设定音量」的输入框同步成 0。 */
async function ltMute(btn) {
  const d = ltCur();
  if (!d) { toast("先添加一台设备"); return; }
  // 静音同样是应急动作：没连上也让后端自动建连
  if (LT.busy && LT.busyAt && Date.now() - LT.busyAt > 6000) LT.busy = false;
  if (LT.busy) { toast("上一条指令还在下发，稍等", 1500); return; }

  LT.busy = true;
  LT.busyAt = Date.now();
  if (btn) btn.classList.add("disabled");
  let res;
  try {
    res = await apiPost("/api/modules/light/cmd", { device_id: d.id, action: "set_vol", params: [0] });
  } catch (e) {
    LT.busy = false;
    if (btn) btn.classList.remove("disabled");
    toast("静音失败：本地服务未响应");
    return;
  }
  LT.busy = false;
  if (btn) btn.classList.remove("disabled");

  if (!res || !res.success) {
    toast((res && res.message) || "静音失败", 4000);
    ltRefreshLogs();
    return;
  }
  toast("已静音：音量 0（要恢复就把音量调回去）", 2600);
  ltRefreshLogs();
  await ltSyncDevices();
  ltSyncVol(true);
}

async function ltCmd(key, btn) {
  const d = ltCur();
  if (!d) {
    toast("先添加一台设备");
    return;
  }
  // 停止/熄灭/暂停/音量这类「收尾」指令允许自动建连：报警要停的时候不该再拦一道
  // （后端 send_dev 会按需 ensure_connected，真连不上才报错）
  const AUTO_CONNECT = ["stop", "off", "pause", "set_vol", "vol_up", "vol_down"];
  if (!d.connected && !AUTO_CONNECT.includes(key)) {
    toast(`${d.name} 还没连接，先在设备列表点「连接」`, 3500);
    return;
  }
  // 上一次请求卡住时自动放行，避免按钮永久失灵
  if (LT.busy && LT.busyAt && Date.now() - LT.busyAt > 6000) LT.busy = false;
  if (LT.busy) {
    toast("上一条指令还在下发，稍等", 1500);
    return;
  }
  const a = LT.actions.find((x) => x.key === key);
  if (!a) return;

  const body = { device_id: d.id, action: key };
  if (key === "combo_play") {
    const el = document.getElementById("ltp-pairs");
    const text = el ? String(el.value || "").trim() : "";
    if (!text) {
      toast("先填组合，例如 01-02,02-03");
      return;
    }
    body.pairs = text;
  } else if (a.params && a.params.length) {
    const vals = [];
    for (const p of a.params) {
      const el = document.getElementById(`ltp-${a.key}-${p.key}`);
      const raw = el ? String(el.value || "").trim() : "";
      const n = Number(raw);
      if (!raw || !Number.isFinite(n)) {
        toast(`${p.label} 要填数字`);
        return;
      }
      if (n < p.min || n > p.max) {
        toast(`${p.label} 要在 ${p.min}-${p.max} 之间`);
        return;
      }
      vals.push(n);
    }
    body.params = vals;
  }

  LT.busy = true;
  LT.busyAt = Date.now();
  if (btn) btn.classList.add("disabled");
  let res;
  try {
    res = await apiPost("/api/modules/light/cmd", body);
  } catch (e) {
    LT.busy = false;
    if (btn) btn.classList.remove("disabled");
    toast("下发失败：本地服务未响应");
    return;
  }
  LT.busy = false;
  if (btn) btn.classList.remove("disabled");

  if (!res || !res.success) {
    toast((res && res.message) || "下发失败", 4000);
    ltRefreshLogs();
    return;
  }
  const r = res.data || {};
  if (r.ok === false) {
    toast(r.error || "下发失败", 4000);
    ltRefreshLogs();
    return;
  }
  // 音量加减：失败不动，成功才把「设定音量」的数字跟着 ±1，点了有可见反馈
  let volTip = "";
  if (key === "vol_up" || key === "vol_down") {
    const el = document.getElementById("ltp-set_vol-vol");
    const cur = el ? Number(String(el.value || "").trim()) : NaN;
    if (Number.isFinite(cur)) {
      const next = Math.min(30, Math.max(0, cur + (key === "vol_up" ? 1 : -1)));
      el.value = String(next);
      volTip = `音量 ${next}`;
    }
  }
  const bits = [`${r.name || a.name} → ${d.name}`];
  if (r.ms !== null && r.ms !== undefined) bits.push(`${r.ms}ms`);
  if (r.reply) bits.push(r.reply);
  if (volTip) bits.push(volTip);
  toast(bits.join(" · "));
  ltRefreshLogs();
  await ltSyncDevices();
  if (key === "set_vol" || key === "vol_up" || key === "vol_down") {
    ltSyncVol(true);
    if (key === "set_vol") toast(`音量 ${r.volume !== undefined ? r.volume : ""} 已设定并保存`, 2400);
  }
}

/** 只刷新设备连接态，不重渲染指令区（避免清掉用户填的参数）。 */
async function ltSyncDevices() {
  let res;
  try {
    res = await apiGet("/api/modules/light/config");
  } catch (e) {
    return;
  }
  if (!res || !res.success) return;
  const cfg = (res.data && res.data.config) || {};
  LT.devices = cfg.devices || [];
  ltRenderDevices();
  ltRenderTargets();
  ltRenderConn();
  ltRenderBatch();
}

// ---------------- 批量下发 ----------------

function ltRenderBatch() {
  const sel = document.getElementById("lt-batch-act");
  if (sel) {
    const keep = sel.value;
    // 带参数的不进批量；播放/曲目类只留「停止」，方便一键停全场
    const list = LT.actions.filter((a) => {
      if ((a.params && a.params.length) || a.key === "combo_play") return false;
      if (a.group === "play" || a.group === "media") return a.key === "stop";
      return true;
    });
    sel.innerHTML = list.map((a) => `<option value="${escapeHtml(a.key)}">${escapeHtml(a.name)}</option>`).join("");
    if (keep && list.some((a) => a.key === keep)) sel.value = keep;
  }
  const chips = document.getElementById("lt-chips");
  if (!chips) return;
  if (!LT.devices.length) {
    chips.innerHTML = `<div class="lt-empty">还没有设备</div>`;
    return;
  }
  chips.innerHTML = LT.devices
    .map((d) => {
      const on = LT.batchSel.has(d.id);
      return `<span class="lt-chip ${on ? "on" : ""}" onclick="ltBatchPick('${escapeHtml(d.id)}')">
        <span class="lt-chip-dot ${d.connected ? "ok" : ""}"></span>${escapeHtml(d.name)}
      </span>`;
    })
    .join("");
}

function ltBatchPick(id) {
  if (LT.batchSel.has(id)) LT.batchSel.delete(id);
  else LT.batchSel.add(id);
  ltRenderBatch();
}

function ltBatchAll() {
  LT.devices.forEach((d) => LT.batchSel.add(d.id));
  ltRenderBatch();
}

function ltBatchNone() {
  LT.batchSel.clear();
  ltRenderBatch();
}

/** 一键停止：对所有设备发 0x16（停止播放并关掉警灯），不看勾选。 */
async function ltStopAll(btn) {
  if (!LT.devices.length) {
    toast("还没有设备");
    return;
  }
  if (LT.busy) {
    toast("上一条指令还在下发，稍等", 1500);
    return;
  }
  const out = document.getElementById("lt-batch-res");
  const ids = LT.devices.map((d) => d.id);
  LT.busy = true;
  if (btn) btn.classList.add("disabled");
  if (out) {
    out.className = "lt-batch-res";
    out.innerText = "停止中…";
  }
  let res;
  try {
    res = await apiPost("/api/modules/light/batch", { action: "stop", device_ids: ids });
  } catch (e) {
    LT.busy = false;
    if (btn) btn.classList.remove("disabled");
    if (out) {
      out.className = "lt-batch-res bad";
      out.innerText = "停止失败：本地服务未响应";
    }
    return;
  }
  LT.busy = false;
  if (btn) btn.classList.remove("disabled");
  if (!res || !res.success) {
    if (out) {
      out.className = "lt-batch-res bad";
      out.innerText = (res && res.message) || "停止失败";
    }
    toast((res && res.message) || "停止失败", 4000);
    return;
  }
  const r = res.data || {};
  const fails = (r.items || []).filter((x) => !x.ok);
  const okCount = r.ok_count || 0;
  const total = r.total || 0;
  if (out) {
    out.className = "lt-batch-res " + (fails.length ? "warn" : "ok");
    out.innerText = fails.length
      ? `停止：成功 ${okCount}/${total}，${fails.length} 台失败`
      : `已停止 ${okCount} 台`;
  }
  toast(fails.length ? `已下发停止，${fails.length} 台失败` : "已全部停止", 2600);
  ltRefreshLogs();
}

async function ltBatch() {
  const sel = document.getElementById("lt-batch-act");
  const out = document.getElementById("lt-batch-res");
  if (!LT.devices.length) {
    toast("还没有设备");
    return;
  }
  const action = sel ? sel.value : "";
  if (!action) {
    toast("先选一条指令");
    return;
  }
  const ids = [...LT.batchSel];
  if (!ids.length) {
    toast("先勾选设备");
    return;
  }
  if (LT.busy) return;
  LT.busy = true;
  if (out) {
    out.className = "lt-batch-res";
    out.innerText = "下发中…";
  }
  let res;
  try {
    res = await apiPost("/api/modules/light/batch", { action, device_ids: ids });
  } catch (e) {
    LT.busy = false;
    if (out) {
      out.className = "lt-batch-res bad";
      out.innerText = "批量下发失败：本地服务未响应";
    }
    return;
  }
  LT.busy = false;
  if (!res || !res.success) {
    if (out) {
      out.className = "lt-batch-res bad";
      out.innerText = (res && res.message) || "批量下发失败";
    }
    return;
  }
  const r = res.data || {};
  const fails = (r.items || []).filter((x) => !x.ok);
  if (out) {
    out.className = "lt-batch-res " + (fails.length ? "warn" : "ok");
    const head = `成功 ${r.ok_count || 0} / ${r.total || 0}`;
    out.innerHTML = fails.length
      ? `${head}<span class="lt-batch-fails">${fails
          .map((x) => escapeHtml(`${x.device || x.device_id || "设备"}：${x.error || "失败"}`))
          .join("<br>")}</span>`
      : head;
  }
  ltRefreshLogs();
  ltSyncDevices();
}

// ---------------- 设备增删改 ----------------

function ltOpenDevice(id) {
  const d = id ? LT.devices.find((x) => x.id === id) : null;
  const v = d || {
    id: "",
    name: LT.devices.length ? `报警灯 ${LT.devices.length + 1}` : "报警灯",
    host: "192.168.0.7",
    port: 23,
    timeout_ms: 3000,
    auto_off_secs: 0,
    mac: "",
    model: "",
  };
  openModal(d ? "编辑设备" : "添加设备", `
    <div class="lt-form">
      <div class="lt-f"><span class="lt-f-label">名称</span><input class="lt-in lt-in-full" id="ltf-name" value="${escapeHtml(v.name || "")}" placeholder="机房 A 报警灯" /></div>
      <div class="lt-f">
        <span class="lt-f-label">地址</span>
        <input class="lt-in" id="ltf-host" value="${escapeHtml(v.host || "")}" placeholder="192.168.0.7" />
        <span class="lt-colon">:</span>
        <input class="lt-in lt-in-sm" id="ltf-port" value="${escapeHtml(String(v.port || 23))}" />
      </div>
      <div class="lt-f">
        <span class="lt-f-label">超时</span>
        <input class="lt-in lt-in-sm" id="ltf-timeout" value="${escapeHtml(String(v.timeout_ms || 3000))}" />
        <span class="lt-unit">ms</span>
        <span class="lt-f-label">自动熄灭</span>
        <input class="lt-in lt-in-sm" id="ltf-autooff" value="${escapeHtml(String(v.auto_off_secs || 0))}" />
        <span class="lt-unit">秒（0 不自动）</span>
      </div>
      <div class="lt-f">
        <span class="lt-f-label">型号</span>
        <input class="lt-in lt-in-full" id="ltf-model" value="${escapeHtml(v.model || "")}" placeholder="如 USR-K6、YX02S，可留空" />
      </div>
      <div class="lt-f">
        <span class="lt-f-label">MAC</span>
        <input class="lt-in lt-in-full lt-mono" id="ltf-mac" value="${escapeHtml(v.mac || "")}" placeholder="扫描时自动获取，可留空" />
      </div>
      <div class="lt-form-foot">
        <span class="lt-form-msg" id="ltf-msg"></span>
        <button class="btn" onclick="ltProbeForm()">测试连通</button>
        <button class="btn btn-primary" onclick="ltSaveDevice('${escapeHtml(v.id || "")}')">保存</button>
      </div>
    </div>`);
}

function ltFormValues() {
  const get = (id) => {
    const el = document.getElementById(id);
    return el ? String(el.value || "").trim() : "";
  };
  return {
    name: get("ltf-name"),
    host: get("ltf-host"),
    port: Number(get("ltf-port")),
    timeout_ms: Number(get("ltf-timeout")),
    auto_off_secs: Number(get("ltf-autooff")),
    mac: get("ltf-mac"),
    model: get("ltf-model"),
  };
}

/** 新加的设备如果命中旧档案（删了再加 / 重装后再加），如实说恢复了哪几项。 */
function ltAdoptToast(cfg) {
  const ad = cfg && cfg.adopted;
  if (!ad || !Array.isArray(ad.fields) || !ad.fields.length) return false;
  const vol = typeof ad.volume === "number" ? `（音量 ${ad.volume}）` : "";
  toast(
    `已按这台设备的旧档案恢复：${ad.fields.join("、")}${vol}。点「连接」后会把音量写回设备`,
    6000
  );
  return true;
}

function ltFormMsg(text, kind) {
  const el = document.getElementById("ltf-msg");
  if (!el) return;
  el.className = "lt-form-msg" + (kind ? " " + kind : "");
  el.innerText = text;
}

async function ltProbeForm() {
  const v = ltFormValues();
  if (!v.host) {
    ltFormMsg("先填地址", "bad");
    return;
  }
  ltFormMsg("测试中…");
  let res;
  try {
    res = await apiPost("/api/modules/light/probe", {
      host: v.host,
      port: v.port || 23,
      timeout_ms: v.timeout_ms || 3000,
    });
  } catch (e) {
    ltFormMsg("本地服务未响应", "bad");
    return;
  }
  if (!res || !res.success) {
    ltFormMsg((res && res.message) || "测试失败", "bad");
    return;
  }
  const r = res.data || {};
  if (r.ok) ltFormMsg(`可连通 · ${r.ms}ms`, "ok");
  else ltFormMsg(r.error || "连不通", "bad");
}

async function ltSaveDevice(id) {
  const v = ltFormValues();
  if (!v.name) {
    ltFormMsg("名称不能为空", "bad");
    return;
  }
  if (!v.host) {
    ltFormMsg("地址不能为空", "bad");
    return;
  }
  const body = { ...v };
  if (id) body.id = id;
  else delete body.id;
  ltFormMsg("保存中…");
  let res;
  try {
    res = await apiPost("/api/modules/light/device", body);
  } catch (e) {
    ltFormMsg("保存失败：本地服务未响应", "bad");
    return;
  }
  if (!res || !res.success) {
    ltFormMsg((res && res.message) || "保存失败", "bad");
    return;
  }
  const cfg = res.data || {};
  const list = cfg.devices || [];
  const saved = id ? list.find((x) => x.id === id) : list[list.length - 1];
  if (saved) LT.sel = saved.id;
  closeModal();
  // 这台设备以前加过：后端已把档案里的 MAC / 音量 / 锁定捡回来，说清楚是哪几个
  if (!(!id && ltAdoptToast(cfg))) toast(id ? "已保存" : "已添加，点「连接」上线");
  ltLoad();
}

function ltDeleteDevice(id) {
  const d = LT.devices.find((x) => x.id === id);
  if (!d) return;
  if (d.connected) {
    toast("该设备还在连接中，请先断开连接再删除");
    return;
  }
  openModal("删除设备", `
    <div class="lt-form">
      <div class="lt-form-msg">确定删除「${escapeHtml(d.name)}」？下发记录会保留。</div>
      <div class="lt-form-foot">
        <span class="lt-form-msg"></span>
        <button class="btn" onclick="closeModal()">取消</button>
        <button class="btn btn-primary" onclick="ltDoDelete('${escapeHtml(d.id)}')">删除</button>
      </div>
    </div>`);
}

async function ltDoDelete(id) {
  let res;
  try {
    res = await apiPost("/api/modules/light/device/delete", { id });
  } catch (e) {
    toast("删除失败：本地服务未响应");
    return;
  }
  if (!res || !res.success) {
    closeModal();
    toast((res && res.message) || "删除失败");
    return;
  }
  const cfg = res.data || {};
  LT.devices = cfg.devices || [];
  if (LT.sel === id) LT.sel = LT.devices[0] ? LT.devices[0].id : "";
  closeModal();
  toast("已删除");
  ltLoad();
}

// ---------------- 扫描设备 ----------------

function ltOpenScan() {
  const d = LT.devices[0] || {};
  const guess = String(d.host || "").match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/);
  const subnet = (guess && guess[1]) || LT.localSubnet || "192.168.0";
  const selfIp = LT.localIp ? `本机 ${LT.localIp}` : "本机 IP 未取到";
  const port = d.port || 23;
  const sel = LT.sel && LT.devices.some((x) => x.id === LT.sel) ? LT.sel : (LT.devices[0] || {}).id || "";
  const cur = LT.devices.find((x) => x.id === sel) || {};
  const target = LT.devices.length
    ? `<div class="lt-scan-set">
        <div class="lt-scan-bar lt-scan-target">
          <span class="lt-f-label">设给设备</span>
          <select class="lt-in lt-in-net" id="lts-target" onchange="ltScanTargetChange()">
            ${LT.devices
              .map(
                (x) => `<option value="${escapeHtml(x.id)}" ${x.id === sel ? "selected" : ""}>${escapeHtml(
                  x.name || x.id
                )}（${escapeHtml(x.host)}:${x.port}）</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="lt-scan-bar lt-scan-target">
          <span class="lt-f-label">地址</span>
          <input class="lt-in lt-in-net lt-mono" id="lts-ip" value="${escapeHtml(cur.host || "")}" placeholder="例如 192.168.0.7" />
          <span class="lt-f-label">端口</span>
          <input class="lt-in lt-in-sm" id="lts-port2" value="${escapeHtml(String(cur.port || 23))}" />
          <button class="btn btn-primary" id="lts-set" onclick="ltApplyAddr(this)">设置 IP</button>
        </div>
      </div>`
    : `<div class="lt-scan-empty">清单还是空的：上面直接「开始扫描」，扫到的结果点行尾「添加」就会进清单（可以连续加）；已经知道 IP 就关掉本窗口用「添加设备」手填。</div>`;
  openModal("设备检测", `
    <div class="lt-scan">
      <div class="lt-scan-bar">
        <span class="lt-f-label">网段</span>
        <input class="lt-in lt-in-net" id="lts-subnet" value="${escapeHtml(subnet)}" placeholder="192.168.0" />
        <span class="lt-f-label">端口</span>
        <input class="lt-in lt-in-sm" id="lts-port" value="${escapeHtml(String(port))}" />
        <button class="btn btn-primary" id="lts-go" onclick="ltScan()">开始扫描</button>
      </div>
      ${target}
      <div class="lt-scan-hint" id="lts-hint">${selfIp} · 扫描整个 /24 网段，能建立 TCP 连接的设备会列出来</div>
      <div class="lt-scan-list" id="lts-list"></div>
    </div>`);
  const box = document.querySelector("#modal-root .modal");
  if (box) box.classList.add("lt-modal-scan");
}

async function ltScan() {
  const subEl = document.getElementById("lts-subnet");
  const portEl = document.getElementById("lts-port");
  const hint = document.getElementById("lts-hint");
  const list = document.getElementById("lts-list");
  const go = document.getElementById("lts-go");
  const subnet = subEl ? String(subEl.value || "").trim() : "";
  const port = portEl ? String(portEl.value || "").trim() : "23";
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(subnet)) {
    if (hint) {
      hint.className = "lt-scan-hint bad";
      hint.innerText = "网段格式应为 192.168.0";
    }
    return;
  }
  if (hint) {
    hint.className = "lt-scan-hint";
    hint.innerText = "扫描中…";
  }
  if (list) list.innerHTML = "";
  if (go) {
    go.disabled = true;
    go.classList.add("disabled");
  }
  let res;
  try {
    res = await apiPost("/api/modules/light/scan", { subnet, port });
  } catch (e) {
    if (hint) {
      hint.className = "lt-scan-hint bad";
      hint.innerText = "本地服务未响应";
    }
    if (go) {
      go.disabled = false;
      go.classList.remove("disabled");
    }
    return;
  }
  if (go) {
    go.disabled = false;
    go.classList.remove("disabled");
  }
  if (!res || !res.success) {
    if (hint) {
      hint.className = "lt-scan-hint bad";
      hint.innerText = (res && res.message) || "扫描失败";
    }
    return;
  }
  const data = res.data || {};
  const items = data.items || [];
  if (hint) hint.className = "lt-scan-hint";
  if (!items.length) {
    if (hint) {
      hint.innerText = `${data.subnet || subnet}.1-254 没有发现可连设备（${data.ms || 0}ms）`;
    }
    if (list) {
      list.innerHTML = `<div class="lt-scan-empty">同网段还是扫不到时，逐项确认：设备网口/串口服务器是否已上电联网、设备 TCP 端口（常见 23 / 4001）是否和你填的一致、电脑有没有开着代理或 VPN 的 TUN 模式（会改写内网流量）、Wi-Fi 是否开了客户端隔离。新设备出厂 IP 常见 192.168.0.7，如果它在别的网段，先把电脑改到同网段再扫。</div>`;
    }
    return;
  }
  if (hint) hint.innerText = `发现 ${items.length} 台 · 用时 ${data.ms || 0}ms`;
  if (list) {
    list.innerHTML = items
      .map((it) => {
        const addr = `${it.host}:${it.port}`;
        const tgt = ltScanTargetId();
        const isTarget = !!it.known_id && it.known_id === tgt;
        const setBtn = tgt
          ? `<button class="lt-pgo alt" onclick="ltFillAddr('${escapeHtml(it.host)}', ${it.port})">填入</button>`
          : "";
        const known = it.known_id
          ? `<span class="lt-scan-known">${isTarget ? "就是这台" : "已在清单"}</span>`
          : `<button class="lt-pgo" onclick="ltScanAdd('${escapeHtml(it.host)}', ${it.port}, '${escapeHtml(it.mac || "")}', this)">添加</button>`;
        const op = setBtn + known;
        const mac = it.mac
          ? `<span class="lt-scan-mac lt-mono" title="点击复制 MAC" onclick="ltCopyText('${escapeHtml(it.mac)}','MAC')">${escapeHtml(it.mac)}</span>
             <span class="lt-scan-copy" onclick="ltCopyText('${escapeHtml(it.mac)}','MAC')">复制</span>`
          : `<span class="lt-scan-mac-none">MAC 未取到</span>`;
        return `<div class="lt-scan-row">
          <span class="lt-scan-dot"></span>
          <div class="lt-scan-body">
            <div class="lt-scan-line">
              <span class="lt-scan-addr lt-mono">${escapeHtml(addr)}</span>
              <span class="lt-scan-ms">${it.ms}ms</span>
              <span class="lt-scan-op">${op}</span>
            </div>
            <div class="lt-scan-sub">${mac}</div>
          </div>
        </div>`;
      })
      .join("");
  }
}

function ltScanTargetId() {
  const el = document.getElementById("lts-target");
  return el ? String(el.value || "").trim() : "";
}

/// 把某一行扫到的地址填进上面的「地址/端口」输入框，用户确认后再点「设置 IP」。
function ltFillAddr(host, port) {
  const ipEl = document.getElementById("lts-ip");
  const pEl = document.getElementById("lts-port2");
  if (!ipEl) return;
  ipEl.value = host;
  if (pEl) pEl.value = String(port);
  ipEl.focus();
  toast(`已填入 ${host}:${port}，确认后点「设置 IP」`);
}

/// 切换「设给设备」时，把输入框回填成那台设备当前的地址。
function ltScanTargetChange() {
  const id = ltScanTargetId();
  const dev = LT.devices.find((d) => d.id === id);
  const ipEl = document.getElementById("lts-ip");
  const pEl = document.getElementById("lts-port2");
  if (!dev || !ipEl) return;
  ipEl.value = dev.host || "";
  if (pEl) pEl.value = String(dev.port || 23);
}

/// 校验手填地址后写回选中的设备（名称/超时/自动熄灭都不动）。
async function ltApplyAddr(btn) {
  const id = ltScanTargetId();
  if (!id) {
    toast("先在设备列表添加一台灯，再回来设 IP");
    return;
  }
  const dev = LT.devices.find((d) => d.id === id) || {};
  const host = lmVal2("lts-ip");
  const portRaw = lmVal2("lts-port2");
  if (!host) {
    toast("先填设备地址");
    return;
  }
  if (!/^[0-9A-Za-z._:-]+$/.test(host)) {
    toast("地址只能是 IP 或主机名");
    return;
  }
  const port = Number(portRaw || 23);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    toast("端口需在 1–65535 之间");
    return;
  }
  if (dev.host === host && Number(dev.port) === port) {
    toast("这台已经是该地址");
    return;
  }
  if (btn) {
    btn.disabled = true;
    btn.innerText = "设置中…";
  }
  let res = null;
  try {
    res = await apiPost("/api/modules/light/device", { id, host, port });
  } catch (e) {
    res = null;
  }
  if (btn) {
    btn.disabled = false;
    btn.innerText = "设置 IP";
  }
  if (!res || !res.success) {
    toast((res && res.message) || "设置失败");
    return;
  }
  toast(`已把「${dev.name || "设备"}」的地址改成 ${host}:${port}`);
  LT.sel = id;
  await ltLoad();
  await ltScan();
}

function lmVal2(id) {
  const el = document.getElementById(id);
  return el ? String(el.value || "").trim() : "";
}

async function ltScanAdd(host, port, mac, btn) {
  if (btn) {
    btn.disabled = true;
    btn.innerText = "添加中…";
  }
  const name = `报警灯 ${LT.devices.length + 1}`;
  const body = { name, host, port };
  if (mac) body.mac = mac;
  let res;
  try {
    res = await apiPost("/api/modules/light/device", body);
  } catch (e) {
    toast("添加失败：本地服务未响应");
    if (btn) {
      btn.disabled = false;
      btn.innerText = "添加";
    }
    return;
  }
  if (!res || !res.success) {
    toast((res && res.message) || "添加失败");
    if (btn) {
      btn.disabled = false;
      btn.innerText = "添加";
    }
    return;
  }
  const cfg = res.data || {};
  const list = cfg.devices || [];
  const added = list[list.length - 1];
  if (added) LT.sel = added.id;
  if (!ltAdoptToast(cfg)) toast(`已添加 ${host}:${port}，回列表点「连接」上线`);
  await ltLoad();
  // 留在弹窗里，重建「设给设备」下拉并重扫一遍，方便接着加下一台
  ltOpenScan();
  ltScan();
}

/// 复制文本到剪贴板（localhost 下 clipboard API 可用，否则退回 execCommand）。
async function ltCopyText(text, label) {
  const val = String(text || "").trim();
  if (!val) {
    toast("没有可复制的内容");
    return;
  }
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(val);
      ok = true;
    }
  } catch (e) {
    ok = false;
  }
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = val;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, val.length);
      ok = document.execCommand("copy");
      ta.remove();
    } catch (e) {
      ok = false;
    }
  }
  toast(ok ? `已复制${label ? " " + label : ""}：${val}` : "复制失败，请手动选中复制");
}

// ---------------- 全局开关 / 探测 / 记录 ----------------

async function ltProbe(id) {
  const d = LT.devices.find((x) => x.id === id);
  if (!d) return;
  ltSetStat(id, "wait", "测试中…");
  let res;
  try {
    res = await apiPost("/api/modules/light/probe", { id });
  } catch (e) {
    ltSetStat(id, "bad", "未响应");
    toast("测试失败：本地服务未响应");
    return;
  }
  if (!res || !res.success) {
    ltSetStat(id, "bad", "测试失败");
    toast((res && res.message) || "测试失败");
    return;
  }
  const r = res.data || {};
  if (r.ok) {
    ltSetStat(id, "ok", "可连通");
    toast(`${d.host}:${d.port} 可连通 · ${r.ms}ms`);
  } else {
    ltSetStat(id, "bad", "连不通");
    toast(r.error || "连不通");
  }
}

async function ltRefreshLogs(quiet) {
  const box = document.getElementById("lt-logs");
  if (!box) return;
  let res;
  try {
    res = await apiGet("/api/modules/light/logs?limit=20");
  } catch (e) {
    return;
  }
  if (!res || !res.success) return;
  const items = (res.data && res.data.items) || [];
  // 内容没变就不重绘：轮询每 2 秒一次，重绘会打断悬停和选中
  const sig = items
    .map((it) => `${it.t}|${it.time}|${it.name}|${it.ok}|${it.note || ""}|${it.text || ""}|${it.ms}`)
    .join(";");
  if (quiet && sig === LT.logSig) return;
  LT.logSig = sig;
  if (!items.length) {
    box.innerHTML = `<div class="lt-empty">暂无记录</div>`;
    return;
  }
  const head = `<div class="lt-log-row head">
    <span>时间</span><span>消息</span><span>设备</span><span>指令</span><span>帧</span><span>耗时</span><span>回包</span><span>结果</span>
  </div>`;
  const rows = items
    .map((it) => {
      const full = String(it.time || "");
      const when = full.length >= 19 ? full.slice(11, 19) : full;
      const ok = it.ok !== false;
      const note = it.note ? String(it.note) : "";
      const text = it.text ? String(it.text) : "";
      const resText = !ok ? "失败" : note || "成功";
      const resTitle = !ok ? String(it.error || "失败") : note ? `${note}：${it.error || ""}` : "成功";
      const reply = it.reply ? String(it.reply) : "";
      const replyRaw = it.reply_raw ? String(it.reply_raw) : "";
      const ms = it.ms === null || it.ms === undefined ? "—" : `${it.ms}ms`;
      return `<div class="lt-log-row">
        <span class="lt-mono" title="${escapeHtml(full)}">${escapeHtml(when)}</span>
        <span class="lt-log-text" title="${escapeHtml(text || "没有消息内容")}">${escapeHtml(text || "—")}</span>
        <span class="lt-log-dev" title="${escapeHtml(it.addr || "")}">${escapeHtml(it.device || "")}</span>
        <span class="lt-res">${escapeHtml(it.name || it.action || "")}</span>
        <span class="lt-frame lt-mono" title="${escapeHtml(it.frame || "")}">${escapeHtml(it.frame || "—")}</span>
        <span class="lt-res">${escapeHtml(ms)}</span>
        <span class="lt-log-reply" title="${escapeHtml(replyRaw || reply)}">${escapeHtml(reply || "—")}</span>
        <span class="${!ok ? "lt-bad" : note ? "lt-note" : "lt-ok"}" title="${escapeHtml(resTitle)}">${escapeHtml(resText)}</span>
      </div>`;
    })
    .join("");
  box.innerHTML = head + rows;
}
