/* 理文告警灯：区域判定的多维表格订阅与推送记录。 */
const LA = {
  credentials: [],
  region: {},
  tables: [],
  target: null,
  area: {},
  areaTables: [],
  areaTarget: null,
  areaMemory: {},
  startup: {},
  lastMatch: {},
  pushItems: [],
  matchItems: [],
};

function laCredential() {
  const select = document.getElementById("la-credential");
  const id = select ? select.value : "";
  return LA.credentials.find((item) => item.id === id) || null;
}

function laAreaCredential() {
  const select = document.getElementById("la-area-credential");
  const id = select ? select.value : "";
  return LA.credentials.find((item) => item.id === id) || null;
}

function laAreaStatus(text, type) {
  const el = document.getElementById("la-area-status");
  if (!el) return;
  el.className = `la-status ${type || ""}`;
  el.textContent = text || "";
  el.hidden = !text;
}

function laStatus(text, type) {
  const el = document.getElementById("la-status");
  if (!el) return;
  el.className = `la-status ${type || ""}`;
  el.textContent = text || "";
  el.hidden = !text;
}

function laParseLink(raw) {
  let url;
  try {
    url = new URL(String(raw || "").trim());
    if (!/^https?:$/.test(url.protocol)) throw Error();
  } catch (_) {
    throw Error("请粘贴完整的多维表格链接");
  }
  if (!/(^|\.)(feishu\.cn|larksuite\.com)$/i.test(url.hostname)) {
    throw Error("请输入飞书或 Lark 多维表格链接");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  const index = parts.findIndex((part) => ["base", "bitable", "wiki"].includes(part));
  const token = index >= 0 ? parts[index + 1] : "";
  if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) {
    throw Error("链接中未识别到有效的多维表格标识");
  }
  return {
    kind: parts[index] === "wiki" ? "wiki" : "base",
    token,
    table: url.searchParams.get("table") || "",
    sourceUrl: url.toString(),
  };
}

function laRenderCurrent() {
  const box = document.getElementById("la-current");
  if (!box) return;
  const r = LA.region || {};
  if (!r.app_token) {
    box.innerHTML = `<span class="la-current-dot"></span><div><b>尚未指定多维表格</b><p>完成链接解析和订阅后，这里会显示当前接收目标。</p></div>`;
    return;
  }
  const source = r.wiki_token ? "知识库多维表格" : "云盘多维表格";
  const credential = LA.credentials.find((item) => item.id === r.credential);
  const appId = r.app_id || (credential && credential.app_id) || "未关联";
  const startup = LA.startup || {};
  const runtimeMessage = startup.point_message || r.last_result || "已保存目标";
  const dotClass = startup.point_state === "error" ? "" : "on";
  box.innerHTML = `<span class="la-current-dot ${dotClass}"></span><div><b>${escapeHtml(source)} · ${escapeHtml(runtimeMessage)}</b><p>数据表 ${escapeHtml(r.table_id || "未选择")} · App ID ${escapeHtml(appId)}</p><code>${escapeHtml(r.app_token)}</code></div>`;
}

function laResetTarget() {
  LA.target = null;
  LA.tables = [];
  const select = document.getElementById("la-table");
  if (select) {
    select.innerHTML = `<option value="">请先读取数据表</option>`;
    select.disabled = true;
  }
  laStatus("", "");
}

function laRenderAreaCurrent() {
  const box = document.getElementById("la-area-current");
  if (!box) return;
  const area = LA.area || {};
  if (!area.app_token) {
    box.innerHTML = `<span class="la-current-dot"></span><div><b>尚未指定区域坐标表</b><p>订阅成功并加载全部记录后，这里会显示实时内存状态。</p></div>`;
    return;
  }
  const memory = LA.areaMemory || {};
  const source = area.wiki_token ? "知识库多维表格" : "云盘多维表格";
  const credential = LA.credentials.find((item) => item.id === area.credential);
  const appId = area.app_id || (credential && credential.app_id) || "未关联";
  const updated = memory.updated_at ? new Date(memory.updated_at * 1000).toLocaleString("zh-CN", { hour12: false }) : "尚未加载";
  const invalid = Number(memory.invalid_records || 0);
  const error = memory.last_error ? `<p class="la-memory-error">${escapeHtml(memory.last_error)}</p>` : "";
  const startup = LA.startup || {};
  const startupLine = startup.area_message ? `<p class="${startup.area_state === "error" ? "la-memory-error" : ""}">${escapeHtml(startup.area_message)}</p>` : "";
  box.innerHTML = `<span class="la-current-dot ${memory.loaded ? "on" : ""}"></span><div class="la-current-main"><b>${escapeHtml(source)} · ${memory.loaded ? "区域快照已载入内存" : "等待加载区域快照"}</b><p>有效区域 ${Number(memory.record_count || 0)} 条 · 无效记录 ${invalid} 条 · 最近刷新 ${escapeHtml(updated)}</p><p>数据表 ${escapeHtml(area.table_id || "未选择")} · App ID ${escapeHtml(appId)} · 累计刷新 ${Number(memory.refresh_count || 0)} 次</p><code>${escapeHtml(area.app_token)}</code>${startupLine}${error}</div><button class="la-inline-btn" id="la-area-reload-btn" type="button" onclick="laReloadArea()">刷新内存</button>`;
}

function laRenderMatchStatus() {
  const box = document.getElementById("la-match-status");
  if (!box) return;
  const match = LA.lastMatch || {};
  if (!match.time) {
    box.innerHTML = `<span class="la-feature-tag">等待点坐标新增或变化</span><p>新增记录写入点坐标，或已有记录的点坐标发生变化时，都会重新匹配并写入“匹配记录”。</p>`;
    return;
  }
  const time = new Date(match.time * 1000).toLocaleString("zh-CN", { hour12: false });
  const text = match.error || match.result || "已处理";
  const hit = match.matched_record_id ? `<p>命中区域记录 ${escapeHtml(match.matched_record_id)}</p>
    <p>设备名：${escapeHtml(match.device_name || "未填写")} · 指令：${escapeHtml(match.command || "未填写")} · 持续时间：${escapeHtml(String(match.duration ?? "未填写"))}</p>` : "";
  box.innerHTML = `<span class="la-feature-tag ${match.error ? "error" : "success"}">${match.error ? "处理失败" : "已处理"}</span><div><b>${escapeHtml(text)}</b><p>记录 ${escapeHtml(match.record_id || "未提供")} · 点坐标 ${escapeHtml(match.point || "未提供")} · ${escapeHtml(time)}</p>${hit}</div>`;
}

function laResetAreaTarget() {
  LA.areaTarget = null;
  LA.areaTables = [];
  const select = document.getElementById("la-area-table");
  if (select) {
    select.innerHTML = `<option value="">请先读取数据表</option>`;
    select.disabled = true;
  }
  laAreaStatus("", "");
}

async function laLoad() {
  laStatus("正在读取模块配置…", "");
  try {
    const [configResult, credentialResult] = await Promise.all([
      apiGet("/api/modules/liman-alarm/config"),
      apiGet("/api/credentials"),
    ]);
    if (configResult.success === false) throw Error(configResult.message || "配置读取失败");
    const configData = configResult.data || {};
    LA.region = configData.region_sync || {};
    LA.area = configData.area_sync || {};
    LA.areaMemory = configData.area_memory || {};
    LA.startup = configData.startup || {};
    LA.lastMatch = configData.last_match || {};
    LA.credentials = ((credentialResult.data && credentialResult.data.items) || []).map((item) => ({
      ...item,
      app_name: item.app_name || item.name || item.id,
      app_id: item.app_id || item.appId || "",
    }));
    const options = LA.credentials.length
      ? LA.credentials.map((item) => `<option value="${escapeHtml(item.id)}" data-app-id="${escapeHtml(item.app_id || "")}">${escapeHtml(item.app_name || item.id)} · ${escapeHtml(item.app_id || "未填写 App ID")}</option>`).join("")
      : `<option value="">请先在凭证管理中添加飞书凭证</option>`;
    const select = document.getElementById("la-credential");
    const areaSelect = document.getElementById("la-area-credential");
    select.innerHTML = options;
    areaSelect.innerHTML = options;
    if (LA.region.credential && LA.credentials.some((item) => item.id === LA.region.credential)) {
      select.value = LA.region.credential;
    }
    if (LA.area.credential && LA.credentials.some((item) => item.id === LA.area.credential)) {
      areaSelect.value = LA.area.credential;
    }
    document.getElementById("la-link").value = LA.region.source_url || "";
    document.getElementById("la-area-link").value = LA.area.source_url || "";
    laRenderCurrent();
    laRenderAreaCurrent();
    laRenderMatchStatus();
    laStatus(LA.credentials.length ? "" : "请先在左侧“凭证管理”中添加用于订阅的飞书应用凭证。", LA.credentials.length ? "" : "warn");
    const inspections = [];
    if (LA.region.source_url && LA.region.table_id && laCredential()) {
      inspections.push(laInspect(true));
    }
    if (LA.area.source_url && LA.area.table_id && laAreaCredential()) {
      inspections.push(laInspectArea(true));
    }
    if (inspections.length) {
      await Promise.all(inspections);
      try {
        const latestResult = await apiGet("/api/modules/liman-alarm/config");
        const latest = latestResult.data || {};
        LA.region = latest.region_sync || LA.region;
        LA.area = latest.area_sync || LA.area;
        LA.areaMemory = latest.area_memory || LA.areaMemory;
        LA.startup = latest.startup || LA.startup;
        laRenderCurrent();
        laRenderAreaCurrent();
      } catch (_) {}
    }
  } catch (error) {
    laStatus(error.message || "模块配置读取失败", "error");
  }
}

function renderLimanAlarm() {
  LA.target = null;
  LA.tables = [];
  LA.areaTarget = null;
  LA.areaTables = [];
  LA.pushItems = [];
  LA.matchItems = [];
  document.getElementById("content").innerHTML = `
    <div class="la-page">
      <section class="la-hero">
        <div class="la-hero-main">
          <div class="la-beacon">${ICONS.bell}</div>
          <div><div class="la-eyebrow">LEE &amp; MAN ALARM LIGHT</div><h2>理文告警灯</h2><p>实时匹配点坐标与区域记录，将区域信息及命中行的设备名、指令、持续时间写入匹配记录和点坐标表。</p></div>
        </div>
        <div class="la-hero-actions"><button class="la-log-menu" id="la-match-menu" type="button" onclick="laOpenMatches()"><span class="la-match-symbol">◎</span><span>匹配记录</span></button><button class="la-log-menu" id="la-log-menu" type="button" onclick="laOpenPushes()">${ICONS.doc}<span>查看推送记录</span><span class="la-menu-arrow">›</span></button></div>
      </section>

      <section class="la-steps" aria-label="区域判定工作流程">
        <div><span>1</span><b>订阅两张数据表</b><p>分别指定点坐标与区域坐标</p></div><i></i><div><span>2</span><b>维护实时区域快照</b><p>全量载入并响应区域变更</p></div><i></i><div><span>3</span><b>匹配并回写</b><p>点变化后写入区域信息及告警参数</p></div>
      </section>

      <section class="la-panel">
        <div class="la-panel-head">
          <div><span class="la-section-index">01</span><div><h3>点坐标表</h3><p>点坐标新增或变化时触发；命中后更新本行的区域信息、设备名、指令和持续时间；未命中时将匹配区域写为“未匹配到”。</p></div></div>
          <span class="la-feature-tag">点变更订阅</span>
        </div>
        <div class="la-current" id="la-current"></div>
        <p class="la-panel-note">必要字段：<b>点坐标</b>（x,y）、<b>匹配区域</b>、<b>区域名称</b>、<b>区域责任人</b>、<b>区域上级人员</b>、<b>AI识别最高温度</b>、<b>告警等级</b>。区域责任人和区域上级人员须为人员字段，必要字段缺失时不会保存订阅配置。<br>告警回写列：<b>设备名（文本）、指令（文本）、持续时间（数字）</b>。首次命中时按类型补建缺失列；同名列类型不符时在匹配记录提示，不修改原列。</p>
        <div class="la-form">
          <label class="la-field"><span>访问凭证</span><select class="la-select" id="la-credential" onchange="laResetTarget()"></select><small>订阅及推送归属均按凭证对应的 App ID 识别。</small></label>
          <label class="la-field la-link-field"><span>多维表格链接</span><div class="la-link-row"><input class="la-input" id="la-link" type="url" placeholder="粘贴云盘或知识库中的多维表格完整链接" oninput="laResetTarget()" /><button class="btn la-read-btn" id="la-read-btn" type="button" onclick="laInspect()">读取数据表</button></div><small>支持 /base/、/bitable/ 和 /wiki/ 链接；知识库节点会自动转换为真实多维表格。</small></label>
          <label class="la-field"><span>数据表</span><select class="la-select" id="la-table" disabled onchange="laStatus('', '')"><option value="">请先读取数据表</option></select><small>推送记录将按此处选定的数据表筛选。</small></label>
        </div>
        <div class="la-status" id="la-status" hidden></div>
        <div class="la-actions"><span>保存前会先检查远端订阅状态，未订阅时才发起订阅。</span><button class="btn btn-primary la-subscribe-btn" id="la-subscribe-btn" type="button" onclick="laSubscribe()">保存并订阅记录变更</button></div>
      </section>

      <section class="la-panel">
        <div class="la-panel-head">
          <div><span class="la-section-index">02</span><div><h3>区域坐标表</h3><p>软件启动自动加载，数据变动后自动刷新；匹配成功后，设备名、指令和持续时间均取自命中的同一行。</p></div></div>
          <span class="la-feature-tag">实时内存快照</span>
        </div>
        <div class="la-current" id="la-area-current"></div>
        <p class="la-panel-note">每条记录按 <b>经度1、维度1、经度2、维度2……</b> 组成封闭区域，至少三个有效顶点；同时兼容“纬度”字段写法。</p>
        <div class="la-form">
          <label class="la-field"><span>访问凭证</span><select class="la-select" id="la-area-credential" onchange="laResetAreaTarget()"></select><small>区域表可使用与点坐标表不同的凭证，事件按各自 App ID 识别。</small></label>
          <label class="la-field la-link-field"><span>多维表格链接</span><div class="la-link-row"><input class="la-input" id="la-area-link" type="url" placeholder="粘贴区域坐标表所在的云盘或知识库多维表格链接" oninput="laResetAreaTarget()" /><button class="btn la-read-btn" id="la-area-read-btn" type="button" onclick="laInspectArea()">读取数据表</button></div><small>后台先检查订阅状态；确认订阅后立即分页读取全部区域记录。</small></label>
          <label class="la-field"><span>数据表</span><select class="la-select" id="la-area-table" disabled onchange="laAreaStatus('', '')"><option value="">请先读取数据表</option></select><small>不能与第一张点坐标表相同；无效坐标或少于三个顶点的记录不会参与匹配。</small></label>
        </div>
        <div class="la-status" id="la-area-status" hidden></div>
        <div class="la-actions"><span>服务重启后自动恢复快照；区域记录变更后自动全量刷新。</span><button class="btn btn-primary la-subscribe-btn" id="la-area-subscribe-btn" type="button" onclick="laSubscribeArea()">订阅并加载区域数据</button></div>
        <div class="la-match" id="la-match-status"></div>
      </section>
    </div>`;
  laLoad();
}

async function laInspect(automatic = false) {
  const credential = laCredential();
  if (!credential || !credential.app_id) {
    laStatus("请选择带有 App ID 的飞书凭证。", "error");
    return false;
  }
  let parsed;
  try {
    parsed = laParseLink(document.getElementById("la-link").value);
  } catch (error) {
    laStatus(error.message, "error");
    return false;
  }
  const button = document.getElementById("la-read-btn");
  button.disabled = true;
  button.textContent = "读取中…";
  laStatus("正在解析链接并读取数据表…", "");
  try {
    const result = await apiPost("/api/modules/light/base-sync/tables", {
      credential: credential.id,
      app_id: credential.app_id,
      credential_type: "app",
      state: "",
      app_token: parsed.kind === "wiki" ? "" : parsed.token,
      wiki_token: parsed.kind === "wiki" ? parsed.token : "",
    });
    if (result.success === false) throw Error(result.message || "数据表读取失败");
    const data = result.data || {};
    LA.target = {
      app_token: data.app_token || parsed.token,
      wiki_token: parsed.kind === "wiki" ? parsed.token : "",
      source_url: parsed.sourceUrl,
    };
    LA.tables = data.items || [];
    if (!LA.tables.length) throw Error("该多维表格中没有可订阅的数据表");
    const select = document.getElementById("la-table");
    select.innerHTML = `<option value="">请选择数据表</option>` + LA.tables.map((table) => `<option value="${escapeHtml(table.table_id)}">${escapeHtml(table.name || table.table_id)} · ${escapeHtml(table.table_id)}</option>`).join("");
    select.disabled = false;
    const preferred = [parsed.table, LA.region.table_id].find((id) => id && LA.tables.some((table) => table.table_id === id));
    if (preferred) select.value = preferred;
    else if (LA.tables.length === 1) select.value = LA.tables[0].table_id;
    const automaticMessage = select.value
      ? "已自动读取数据表并恢复上次选择，权限检查正常。"
      : "已自动读取数据表，但原数据表已不存在，请重新选择。";
    laStatus(automatic ? automaticMessage : `已读取 ${LA.tables.length} 张数据表。${LA.tables.length > 1 && !select.value ? "请选择需要订阅的数据表。" : "可以保存并订阅。"}`, automatic && !select.value ? "warn" : "success");
    return true;
  } catch (error) {
    LA.target = null;
    LA.tables = [];
    const select = document.getElementById("la-table");
    select.innerHTML = `<option value="">请先读取数据表</option>`;
    select.disabled = true;
    laStatus(`${automatic ? "自动恢复数据表失败：" : ""}${error.message || "数据表读取失败"}`, "error");
    return false;
  } finally {
    button.disabled = false;
    button.textContent = "读取数据表";
  }
}

async function laSubscribe() {
  const button = document.getElementById("la-subscribe-btn");
  button.disabled = true;
  button.textContent = "正在检查并订阅…";
  try {
    if (!await laInspect()) return;
    const credential = laCredential();
    const tableId = document.getElementById("la-table").value;
    if (!tableId) {
      laStatus("请选择需要订阅的数据表。", "error");
      return;
    }
    laStatus("正在向飞书确认记录变更订阅状态…", "");
    const result = await apiPost("/api/modules/liman-alarm/subscribe", {
      credential: credential.id,
      app_id: credential.app_id,
      credential_type: "app",
      state: "",
      app_token: LA.target.app_token,
      wiki_token: LA.target.wiki_token,
      table_id: tableId,
      source_url: LA.target.source_url,
    });
    if (result.success === false) throw Error(result.message || "订阅失败");
    LA.region = (result.data && result.data.region_sync) || LA.region;
    LA.startup = { ...LA.startup, point_state: "ready", point_message: "权限和订阅正常，点坐标匹配任务已自动运行" };
    laRenderCurrent();
    laStatus(LA.region.last_result || "订阅成功，等待记录变更推送。", "success");
    toast("多维表格记录变更订阅已确认");
  } catch (error) {
    laStatus(error.message || "订阅失败", "error");
  } finally {
    button.disabled = false;
    button.textContent = "保存并订阅记录变更";
  }
}

async function laInspectArea(automatic = false) {
  const credential = laAreaCredential();
  if (!credential || !credential.app_id) {
    laAreaStatus("请选择带有 App ID 的飞书凭证。", "error");
    return false;
  }
  let parsed;
  try {
    parsed = laParseLink(document.getElementById("la-area-link").value);
  } catch (error) {
    laAreaStatus(error.message, "error");
    return false;
  }
  const button = document.getElementById("la-area-read-btn");
  button.disabled = true;
  button.textContent = "读取中…";
  laAreaStatus("正在解析链接并读取区域数据表…", "");
  try {
    const result = await apiPost("/api/modules/light/base-sync/tables", {
      credential: credential.id,
      app_id: credential.app_id,
      credential_type: "app",
      state: "",
      app_token: parsed.kind === "wiki" ? "" : parsed.token,
      wiki_token: parsed.kind === "wiki" ? parsed.token : "",
    });
    if (result.success === false) throw Error(result.message || "数据表读取失败");
    const data = result.data || {};
    LA.areaTarget = {
      app_token: data.app_token || parsed.token,
      wiki_token: parsed.kind === "wiki" ? parsed.token : "",
      source_url: parsed.sourceUrl,
    };
    LA.areaTables = data.items || [];
    if (!LA.areaTables.length) throw Error("该多维表格中没有可订阅的数据表");
    const select = document.getElementById("la-area-table");
    select.innerHTML = `<option value="">请选择区域数据表</option>` + LA.areaTables.map((table) => `<option value="${escapeHtml(table.table_id)}">${escapeHtml(table.name || table.table_id)} · ${escapeHtml(table.table_id)}</option>`).join("");
    select.disabled = false;
    const preferred = [parsed.table, LA.area.table_id].find((id) => id && LA.areaTables.some((table) => table.table_id === id));
    if (preferred) select.value = preferred;
    else if (LA.areaTables.length === 1) select.value = LA.areaTables[0].table_id;
    const automaticMessage = select.value
      ? "已自动读取区域数据表并恢复上次选择，权限检查正常。"
      : "已自动读取区域数据表，但原数据表已不存在，请重新选择。";
    laAreaStatus(automatic ? automaticMessage : `已读取 ${LA.areaTables.length} 张数据表。${LA.areaTables.length > 1 && !select.value ? "请选择区域数据表。" : "可以订阅并加载区域数据。"}`, automatic && !select.value ? "warn" : "success");
    return true;
  } catch (error) {
    LA.areaTarget = null;
    LA.areaTables = [];
    const select = document.getElementById("la-area-table");
    select.innerHTML = `<option value="">请先读取数据表</option>`;
    select.disabled = true;
    laAreaStatus(`${automatic ? "自动恢复区域数据表失败：" : ""}${error.message || "区域数据表读取失败"}`, "error");
    return false;
  } finally {
    button.disabled = false;
    button.textContent = "读取数据表";
  }
}

async function laSubscribeArea() {
  const button = document.getElementById("la-area-subscribe-btn");
  button.disabled = true;
  button.textContent = "正在订阅并加载…";
  try {
    if (!await laInspectArea()) return;
    const credential = laAreaCredential();
    const tableId = document.getElementById("la-area-table").value;
    if (!tableId) {
      laAreaStatus("请选择需要订阅的区域数据表。", "error");
      return;
    }
    laAreaStatus("正在确认订阅状态，并分页加载全部区域记录…", "");
    const result = await apiPost("/api/modules/liman-alarm/area/subscribe", {
      credential: credential.id,
      app_id: credential.app_id,
      credential_type: "app",
      state: "",
      app_token: LA.areaTarget.app_token,
      wiki_token: LA.areaTarget.wiki_token,
      table_id: tableId,
      source_url: LA.areaTarget.source_url,
    });
    if (result.success === false) throw Error(result.message || "区域表订阅失败");
    const data = result.data || {};
    LA.area = data.area_sync || LA.area;
    LA.areaMemory = data.area_memory || {};
    LA.startup = { ...LA.startup, area_state: "ready", area_message: "权限和订阅正常，区域数据已加载，任务已自动运行" };
    laRenderAreaCurrent();
    laAreaStatus(LA.area.last_result || "区域表已订阅，全部记录已载入内存。", "success");
    toast(`区域快照已加载 ${Number(LA.areaMemory.record_count || 0)} 条有效区域`);
  } catch (error) {
    laAreaStatus(error.message || "区域表订阅失败", "error");
  } finally {
    button.disabled = false;
    button.textContent = "订阅并加载区域数据";
  }
}

async function laReloadArea() {
  const button = document.getElementById("la-area-reload-btn");
  if (button) {
    button.disabled = true;
    button.textContent = "刷新中…";
  }
  laAreaStatus("正在重新读取全部区域记录…", "");
  try {
    const result = await apiPost("/api/modules/liman-alarm/area/reload", {});
    if (result.success === false) throw Error(result.message || "区域快照刷新失败");
    LA.areaMemory = (result.data && result.data.area_memory) || {};
    laRenderAreaCurrent();
    laAreaStatus(`刷新完成：${Number(LA.areaMemory.record_count || 0)} 条有效区域，${Number(LA.areaMemory.invalid_records || 0)} 条无效记录。`, "success");
  } catch (error) {
    laAreaStatus(error.message || "区域快照刷新失败", "error");
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = "刷新内存";
    }
  }
}

function laFormatJson(value) {
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return "";
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch (_) {
      return value;
    }
  }
  try {
    return JSON.stringify(value == null ? {} : value, null, 2);
  } catch (_) {
    return String(value);
  }
}

function laOpenMatches() {
  openModal("区域判定 · 匹配记录", `
    <div class="la-logs">
      <div class="la-logs-toolbar"><span id="la-match-summary">点坐标新增或变化后的区域匹配与回写结果</span><button class="btn" type="button" id="la-refresh-matches" onclick="laLoadMatches()">刷新</button></div>
      <div class="la-log-list" id="la-match-list"><div class="la-empty">正在读取匹配记录…</div></div>
    </div>`);
  const modal = document.querySelector("#modal-root .modal");
  if (modal) modal.classList.add("la-modal-wide");
  laLoadMatches();
}

async function laLoadMatches() {
  const list = document.getElementById("la-match-list");
  const refresh = document.getElementById("la-refresh-matches");
  if (!list) return;
  if (refresh) refresh.disabled = true;
  try {
    const result = await apiGet("/api/modules/liman-alarm/matches?limit=100");
    if (result.success === false) throw Error(result.message || "匹配记录读取失败");
    const data = result.data || {};
    LA.matchItems = data.items || [];
    const summary = document.getElementById("la-match-summary");
    const storageError = data.storage_error || "";
    summary.textContent = storageError
      ? `最近 ${LA.matchItems.length} 条 · ${storageError}`
      : `最近 ${LA.matchItems.length} 条 · 本地最多保留 ${Number(data.retention || 1000)} 条 · 重启自动恢复`;
    summary.classList.toggle("la-memory-error", !!storageError);
    if (!LA.matchItems.length) {
      list.innerHTML = `<div class="la-empty"><b>暂无匹配记录</b><p>新增记录写入点坐标，或已有记录的点坐标发生变化后，这里会显示命中区域、设备名、指令、持续时间及回写结果；记录保存在本地，重启后自动恢复。</p></div>`;
      return;
    }
    list.innerHTML = LA.matchItems.map((item) => {
      const matched = !!item.matched_record_id;
      const failed = !!item.error;
      const badge = failed ? "处理失败" : matched ? "已匹配" : "未匹配";
      const time = item.time ? new Date(Number(item.time) * 1000).toLocaleString("zh-CN", { hour12: false }) : "时间未知";
      const area = item.matched_area ? `<div class="la-match-coordinates"><span>${matched ? "匹配区域坐标" : "匹配区域"}</span><code>${escapeHtml(item.matched_area)}</code></div>` : "";
      const areaInfo = matched ? `<dl class="la-match-area-info">
        <div><dt>区域名称</dt><dd>${escapeHtml(item.matched_region_name || "未填写")}</dd></div>
        <div><dt>责任人</dt><dd>${escapeHtml(item.matched_responsible || "未填写")}</dd></div>
        <div><dt>上级</dt><dd>${escapeHtml(item.matched_supervisor || "未填写")}</dd></div>
        <div><dt>温度等级</dt><dd>${escapeHtml(item.temperature_level || "暂无")}</dd></div>
        <div><dt>设备名</dt><dd>${escapeHtml(item.device_name || "未填写")}</dd></div>
        <div><dt>指令</dt><dd>${escapeHtml(item.command || "未填写")}</dd></div>
        <div><dt>持续时间</dt><dd>${escapeHtml(item.duration == null ? "未填写" : String(item.duration))}</dd></div>
      </dl>` : "";
      return `<article class="la-log-item la-match-record">
        <div class="la-log-top"><span class="la-received ${failed ? "error" : matched ? "" : "neutral"}">${badge}</span><time>${escapeHtml(time)}</time></div>
        <div class="la-match-point">点坐标 ${escapeHtml(item.point || "未提供")}</div>
        <div class="la-log-meta"><span>点表记录 ${escapeHtml(item.record_id || "未提供")}</span>${matched ? `<span>区域记录 ${escapeHtml(item.matched_record_id)}</span>` : ""}</div>
        ${areaInfo}
        <div class="la-match-result ${failed ? "error" : ""}">${escapeHtml(item.error || item.result || "已处理")}</div>
        ${area}
      </article>`;
    }).join("");
  } catch (error) {
    list.innerHTML = `<div class="la-empty la-empty-error">${escapeHtml(error.message || "匹配记录读取失败")}</div>`;
  } finally {
    if (refresh) refresh.disabled = false;
  }
}

function laOpenPushes() {
  openModal("区域判定 · 推送记录", `
    <div class="la-logs">
      <div class="la-logs-toolbar"><span id="la-log-summary">显示点坐标表与区域坐标表的记录变更推送</span><button class="btn" type="button" id="la-refresh-logs" onclick="laLoadPushes()">刷新</button></div>
      <div class="la-log-list" id="la-log-list"><div class="la-empty">正在读取推送记录…</div></div>
    </div>`);
  const modal = document.querySelector("#modal-root .modal");
  if (modal) modal.classList.add("la-modal-wide");
  laLoadPushes();
}

async function laLoadPushes() {
  const list = document.getElementById("la-log-list");
  const refresh = document.getElementById("la-refresh-logs");
  if (!list) return;
  if (refresh) refresh.disabled = true;
  try {
    const result = await apiGet("/api/modules/liman-alarm/logs?limit=100");
    if (result.success === false) throw Error(result.message || "推送记录读取失败");
    const data = result.data || {};
    LA.pushItems = data.items || [];
    document.getElementById("la-log-summary").textContent = data.configured
      ? `点坐标表 + 区域坐标表 · 最近 ${LA.pushItems.length} 条`
      : "尚未指定多维表格";
    if (!LA.pushItems.length) {
      list.innerHTML = `<div class="la-empty"><b>${data.configured ? "暂未收到匹配的记录变更推送" : "请先指定并订阅多维表格"}</b><p>${data.configured ? "修改目标数据表中的记录后，可点击“刷新”查看；每条记录均可展开原始报文。" : "完成区域判定设置后，这里会显示实际收到的推送。"}</p></div>`;
      return;
    }
    list.innerHTML = LA.pushItems.map((item, index) => `
      <article class="la-log-item">
        <div class="la-log-top"><span class="la-received">已接收</span><time>${escapeHtml(item.time || "时间未知")}</time><button class="la-raw-btn" id="la-raw-btn-${index}" type="button" onclick="laTogglePush(${index})">查看原始报文</button></div>
        <div class="la-log-event">${escapeHtml(item.event_type || "bitable_record_changed")}</div>
        <div class="la-log-meta"><span>${escapeHtml(item.target_type || "多维表格")}</span><span>${escapeHtml(item.app_name || item.app_id || "未知应用")}</span><span>数据表 ${escapeHtml(item.table_id || "未提供")}</span></div>
        <pre class="la-raw" id="la-raw-${index}" hidden>${escapeHtml(laFormatJson(item.raw_payload ?? item.payload ?? {}))}</pre>
      </article>`).join("");
  } catch (error) {
    list.innerHTML = `<div class="la-empty la-empty-error">${escapeHtml(error.message || "推送记录读取失败")}</div>`;
  } finally {
    if (refresh) refresh.disabled = false;
  }
}

function laTogglePush(index) {
  const raw = document.getElementById(`la-raw-${index}`);
  const button = document.getElementById(`la-raw-btn-${index}`);
  if (!raw || !button) return;
  raw.hidden = !raw.hidden;
  button.textContent = raw.hidden ? "查看原始报文" : "收起原始报文";
}
