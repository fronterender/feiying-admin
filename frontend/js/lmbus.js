/* =========================================================
   理文 LMBUS：七张业务表 + WebSocket 客户端实时更新
   ========================================================= */

const LMBUS_TABLES = [
  {
    key: "supplier", name: "Supplier", subtitle: "供应商资料",
    columns: ["供应商编号", "供应商名称", "Approve Date", "Status", "联系人"],
    rows: [
      ["SUP-001", "示例供应商 A", "2026-12-18", "approved", "陈小姐"],
      ["SUP-002", "示例供应商 B", "2026-12-19", "approved", "李先生"],
      ["SUP-003", "示例供应商 C", "2026-12-20", "pending", "王小姐"],
    ],
  },
  {
    key: "freight", name: "Freight", subtitle: "运费记录",
    columns: ["运输单号", "承运商", "起点", "终点", "运费（元）", "状态"],
    rows: [
      ["FR-2026-001", "示例物流 A", "东莞", "广州", "1,200.00", "已完成"],
      ["FR-2026-002", "示例物流 B", "东莞", "深圳", "1,050.00", "运输中"],
      ["FR-2026-003", "示例物流 C", "广州", "东莞", "980.00", "待结算"],
    ],
  },
  {
    key: "office", name: "Office", subtitle: "办公费用",
    columns: ["申请单号", "申请人", "部门", "费用类型", "金额（元）", "状态"],
    rows: [
      ["OF-2026-001", "示例员工 A", "行政部", "办公用品", "860.00", "已批准"],
      ["OF-2026-002", "示例员工 B", "财务部", "印刷费用", "420.00", "审批中"],
      ["OF-2026-003", "示例员工 C", "信息部", "设备配件", "1,360.00", "草稿"],
    ],
  },
  {
    key: "staff_claim", name: "Staff Claim", subtitle: "员工报销",
    columns: ["报销单号", "员工", "报销类型", "申请日期", "金额（元）", "状态"],
    rows: [
      ["SC-2026-001", "示例员工 A", "差旅费", "2026-12-18", "2,460.00", "已报销"],
      ["SC-2026-002", "示例员工 B", "交通费", "2026-12-19", "380.00", "审批中"],
      ["SC-2026-003", "示例员工 C", "业务招待费", "2026-12-20", "1,280.00", "待提交"],
    ],
  },
  {
    key: "pern", name: "PERN", subtitle: "人员资料",
    columns: ["员工编号", "姓名", "部门", "职位", "入职日期", "状态"],
    rows: [
      ["LM-0001", "示例员工 A", "行政部", "行政专员", "2024-03-01", "在职"],
      ["LM-0002", "示例员工 B", "财务部", "会计", "2023-08-15", "在职"],
      ["LM-0003", "示例员工 C", "信息部", "系统工程师", "2025-01-06", "试用"],
    ],
  },
  {
    key: "sales", name: "Sales", subtitle: "销售记录",
    columns: ["销售单号", "客户名称", "产品", "数量", "销售金额（元）", "销售日期"],
    rows: [
      ["SA-2026-001", "示例客户 A", "产品 A", "20 吨", "126,000.00", "2026-12-18"],
      ["SA-2026-002", "示例客户 B", "产品 B", "15 吨", "98,500.00", "2026-12-19"],
      ["SA-2026-003", "示例客户 C", "产品 C", "8 吨", "56,800.00", "2026-12-20"],
    ],
  },
  {
    key: "dn", name: "DN", subtitle: "送货通知",
    columns: ["送货单号", "销售单号", "客户名称", "送货地址", "送货日期", "状态"],
    rows: [
      ["DN-2026-001", "SA-2026-001", "示例客户 A", "广东省广州市示例地址", "2026-12-21", "已签收"],
      ["DN-2026-002", "SA-2026-002", "示例客户 B", "广东省深圳市示例地址", "2026-12-22", "运输中"],
      ["DN-2026-003", "SA-2026-003", "示例客户 C", "广东省东莞市示例地址", "2026-12-23", "待发货"],
    ],
  },
];

const LMBUS = {
  active: "supplier",
  clients: [],
  tablesMeta: {},
  remote: {},
  statusTimer: null,
  statusBusy: false,
  pending: null,
  filters: {
    supplier: { approve_date_from: "", approve_date_to: "", status: "approved" },
  },
};

function renderLmbus() {
  const area = document.getElementById("content");
  area.classList.remove("audit-mode", "log-mode", "authz-mode", "pdf-mode", "ml-mode");
  clearInterval(LMBUS.statusTimer);
  if (!LMBUS_TABLES.some((t) => t.key === LMBUS.active)) LMBUS.active = LMBUS_TABLES[0].key;
  area.innerHTML = `
    <div class="lmbus-wrap">
      <section class="lmbus-hero">
        <div class="lmbus-brand">LM</div>
        <div class="lmbus-hero-text">
          <h2>理文 LMBUS 数据工作台</h2>
          <p>Lee &amp; Man Business System · WebSocket 实时数据接收</p>
        </div>
        <span class="lmbus-demo-badge" id="lmbus-ws-status">正在获取连接状态…</span>
      </section>
      <div class="lmbus-endpoint">
        <span>WS 服务地址</span>
        <code id="lmbus-ws-endpoint"></code>
      </div>
      <section class="lmbus-panel">
        <div class="lmbus-tabs" role="tablist" aria-label="LMBUS 数据表">
          ${LMBUS_TABLES.map((t) => `
            <button type="button" role="tab" data-lmbus-tab="${t.key}" class="lmbus-tab"
              onclick="lmbusSwitch('${t.key}')">${escapeHtml(t.name)}</button>`).join("")}
        </div>
        <div class="lmbus-table-head">
          <div>
            <div class="lmbus-table-title" id="lmbus-table-name"></div>
            <div class="lmbus-table-subtitle" id="lmbus-table-subtitle"></div>
            <div class="lmbus-connection" id="lmbus-tab-connection">正在获取客户端状态…</div>
          </div>
          <div class="lmbus-table-actions">
            <span class="lmbus-row-count" id="lmbus-row-count"></span>
            <button class="btn btn-primary" id="lmbus-update-btn" onclick="lmbusUpdate()">更新数据</button>
          </div>
        </div>
        <div id="lmbus-filter-box"></div>
        <div class="lmbus-data-source" id="lmbus-data-source"></div>
        <div class="lmbus-table-scroll" id="lmbus-table-box"></div>
        <div class="lmbus-foot">客户端连接 WS 服务并推送 client_name；未收到推送时展示初始示例数据。</div>
      </section>
    </div>`;
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  document.getElementById("lmbus-ws-endpoint").innerText = `${protocol}://${location.host}/api/modules/lmbus/ws`;
  lmbusRenderTable();
  lmbusRenderStatus();
  lmbusRefreshStatus();
  LMBUS.statusTimer = setInterval(lmbusRefreshStatus, 2000);
}

function lmbusSwitch(key) {
  if (!LMBUS_TABLES.some((t) => t.key === key)) return;
  LMBUS.active = key;
  lmbusRenderTable();
  lmbusRenderStatus();
  lmbusRefreshStatus();
}

function lmbusCurrentTable() {
  return LMBUS_TABLES.find((t) => t.key === LMBUS.active) || LMBUS_TABLES[0];
}

function lmbusCurrentData() {
  const table = lmbusCurrentTable();
  const remote = LMBUS.remote[table.key];
  return remote && Array.isArray(remote.columns) && Array.isArray(remote.rows) ? remote : table;
}

function lmbusRenderTable() {
  const table = lmbusCurrentTable();
  document.querySelectorAll("[data-lmbus-tab]").forEach((btn) => {
    const active = btn.getAttribute("data-lmbus-tab") === table.key;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  const name = document.getElementById("lmbus-table-name");
  if (!name) return;
  name.innerText = table.name;
  document.getElementById("lmbus-table-subtitle").innerText = table.subtitle;
  lmbusRenderFilters();
  lmbusRenderRows();
  lmbusRenderStatus();
}

function lmbusRenderFilters() {
  const box = document.getElementById("lmbus-filter-box");
  if (!box) return;
  if (LMBUS.active !== "supplier") {
    box.innerHTML = "";
    return;
  }
  const filter = LMBUS.filters.supplier;
  box.innerHTML = `
    <div class="lmbus-filters">
      <label>Approve Date（起）
        <input type="date" value="${escapeHtml(filter.approve_date_from)}" onchange="lmbusFilterChange('approve_date_from', this.value)">
      </label>
      <label>Approve Date（止）
        <input type="date" value="${escapeHtml(filter.approve_date_to)}" onchange="lmbusFilterChange('approve_date_to', this.value)">
      </label>
      <label>Status
        <input type="text" value="${escapeHtml(filter.status)}" placeholder="approved" onchange="lmbusFilterChange('status', this.value)">
      </label>
      <span class="lmbus-filter-hint">筛选条件随“更新数据”请求发送给客户端</span>
    </div>`;
}

function lmbusFilterChange(key, value) {
  if (!Object.hasOwn(LMBUS.filters.supplier, key)) return;
  LMBUS.filters.supplier[key] = String(value || "").trim();
}

function lmbusCellText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    const simple = value.text ?? value.name ?? value.value;
    return simple !== undefined ? String(simple) : JSON.stringify(value);
  }
  return String(value);
}

function lmbusRenderRows() {
  const data = lmbusCurrentData();
  const box = document.getElementById("lmbus-table-box");
  if (!box) return;
  box.innerHTML = `
    <table class="lmbus-table">
      <thead><tr>${data.columns.map((c) => `<th>${escapeHtml(lmbusCellText(c))}</th>`).join("")}</tr></thead>
      <tbody>${data.rows.length ? data.rows.map((row) => `<tr>${data.columns.map((_, index) =>
        `<td>${escapeHtml(lmbusCellText(Array.isArray(row) ? row[index] : ""))}</td>`).join("")}</tr>`).join("")
        : `<tr><td class="lmbus-empty" colspan="${data.columns.length}">客户端返回了 0 条记录</td></tr>`}
      </tbody>
    </table>`;
  const count = document.getElementById("lmbus-row-count");
  if (count) count.innerText = `${data.rows.length} 条记录`;
}

function lmbusRenderStatus() {
  const names = LMBUS.clients.map((c) => c.client_name || "未命名客户端");
  const connected = names.length > 0;
  const global = document.getElementById("lmbus-ws-status");
  if (global) {
    global.classList.toggle("offline", !connected);
    global.innerText = connected ? `WS 服务运行中 · ${names.length} 个客户端` : "WS 服务运行中 · 暂无客户端";
  }
  const tabStatus = document.getElementById("lmbus-tab-connection");
  if (tabStatus) {
    tabStatus.classList.toggle("online", connected);
    tabStatus.innerText = connected ? `● 已连接：${names.join("、")}` : "○ 未连接客户端";
  }
  const source = document.getElementById("lmbus-data-source");
  const remote = LMBUS.remote[LMBUS.active];
  if (source) {
    source.innerText = remote
      ? `${remote.query_name ? `查询：${remote.query_name} · ` : ""}数据来源：${remote.client_name || "未命名客户端"}${remote.updated_at ? ` · ${new Date(remote.updated_at).toLocaleString()} 更新` : ""}`
      : "数据来源：初始示例数据";
  }
  const button = document.getElementById("lmbus-update-btn");
  if (button) {
    const waiting = !!LMBUS.pending;
    button.disabled = waiting || !connected;
    button.innerText = waiting ? "等待客户端推送…" : "更新数据";
    button.title = connected ? "向已连接客户端发送更新请求" : "等待客户端连接后可更新";
  }
}

async function lmbusRefreshStatus() {
  if (view !== "module" || currentModule !== "lmbus") {
    clearInterval(LMBUS.statusTimer);
    LMBUS.statusTimer = null;
    return;
  }
  if (LMBUS.statusBusy) return;
  LMBUS.statusBusy = true;
  try {
    const r = await apiGet("/api/modules/lmbus/status");
    if (!r || !r.success) return;
    LMBUS.clients = (r.data && r.data.clients) || [];
    LMBUS.tablesMeta = (r.data && r.data.tables) || {};
    const activeMeta = LMBUS.tablesMeta[LMBUS.active];
    const activeRemote = LMBUS.remote[LMBUS.active];
    if (activeMeta && (!activeRemote || activeRemote.updated_at !== activeMeta.updated_at)) {
      await lmbusLoadRemote(LMBUS.active);
    }
    if (LMBUS.pending) {
      const pending = LMBUS.pending;
      const meta = LMBUS.tablesMeta[pending.table];
      if (meta && meta.request_id === pending.id) {
        await lmbusLoadRemote(pending.table);
        LMBUS.pending = null;
        toast(`${lmbusTableName(pending.table)} 数据已更新`);
      } else if (Date.now() - pending.started > 30000) {
        LMBUS.pending = null;
        toast("已发送更新请求，30 秒内暂未收到客户端数据", 5000);
      }
    }
    lmbusRenderStatus();
  } catch (e) {
    // 服务短暂重启时保留下一轮自动恢复，不反复弹错。
  } finally {
    LMBUS.statusBusy = false;
  }
}

function lmbusTableName(key) {
  return (LMBUS_TABLES.find((t) => t.key === key) || {}).name || key;
}

async function lmbusLoadRemote(table) {
  const r = await apiGet("/api/modules/lmbus/data?table=" + encodeURIComponent(table));
  if (!r || !r.success || !r.data || !Array.isArray(r.data.columns)) return;
  LMBUS.remote[table] = r.data;
  if (LMBUS.active === table) lmbusRenderRows();
}

async function lmbusUpdate() {
  if (LMBUS.pending) return;
  if (!LMBUS.clients.length) { toast("暂无 WebSocket 客户端连接"); return; }
  const table = LMBUS.active;
  const filters = table === "supplier" ? { ...LMBUS.filters.supplier } : {};
  if (filters.approve_date_from && filters.approve_date_to && filters.approve_date_from > filters.approve_date_to) {
    toast("Approve Date 开始日期不能晚于结束日期");
    return;
  }
  if (table === "supplier" && !filters.status) {
    filters.status = "approved";
    LMBUS.filters.supplier.status = "approved";
    lmbusRenderFilters();
  }
  try {
    const r = await apiPost("/api/modules/lmbus/update", { table, filters });
    if (!r || !r.success) { toast((r && r.message) || "更新请求发送失败"); return; }
    LMBUS.pending = { id: r.data.request_id, table, started: Date.now() };
    lmbusRenderStatus();
    toast(`已向 ${r.data.sent} 个客户端发送 ${lmbusTableName(table)} 更新请求`);
    await lmbusRefreshStatus();
  } catch (e) {
    toast("更新请求发送失败：" + (e.message || e));
  }
}
