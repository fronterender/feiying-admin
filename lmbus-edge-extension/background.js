// 后台 Service Worker：查询 LMBUS，并作为 WebSocket 客户端接收 platform 的更新请求。
const API_URL = 'https://lmbusuat.leemanpaper.com/lmbusapi/purchase-service/rest/commonQueryRest/query';
const PLATFORM_WS_URL = 'ws://127.0.0.1:8899/api/modules/lmbus/ws';
const CLIENT_NAME = 'LMBUS Edge 扩展';
const SUPPLIER_QUERY_NAME = 'Supplier_PurchaseInvoiceQuery';
const PAGE_SIZE = 20;

// 原有的采购费用手动查询保留不变。
const QUERY_BODY = {
  query: 'PurchaseApplyCostQuery',
  fieldCodeTypes: {
    applyCostType: 'sys-service/EXPENSE_CLAIM_TYPE_R',
    expensePaymentObjectCode: 'qry-service/BAS_SERVICER_PERSONNEL_LIST_DISTINCT',
    status: 'sys-service/SETTLEMENT_BASIC_STATUS',
    uploadStatus: 'sys-service/UPLOAD_STATUS_R',
    payFlag: 'sys-service/SYS_IS_TRUE_R',
    creator: 'sys-service/SYS_LOGIN_USER',
    modifier: 'sys-service/SYS_LOGIN_USER'
  },
  queryFields: [
    { fieldName: 'organizationCode', fieldStringValue: 'WFB-UK' },
    { fieldName: 'organizationCode', fieldStringValue: 'WFB-UK' }
  ],
  orderBy: 'createdTime desc,modifiedTime desc',
  service: 'purchase-service',
  pagingInfo: { pageSize: PAGE_SIZE, pageNo: 1 }
};

const SUPPLIER_QUERY_BODY = {
  query: 'PurchaseInvoiceQuery',
  fieldCodeTypes: {
    supplierCode: 'bas-service/BAS_SUPPLIER',
    currencyCode: 'bas-service/BAS_CURRENCY_TYPE',
    taxRateType: 'sys-service/TAX_R',
    taxScheduleCode: 'bas-service/BAS_TAX_SCHEDULE_taxRate',
    isUploadFile: 'sys-service/SYS_IS_TRUE_R',
    invoiceTaxCredit: 'sys-service/SYS_IS_TRUE_R',
    reInvoice: 'sys-service/SYS_IS_TRUE_R',
    uploadStatus: 'sys-service/UPLOAD_STATUS_R',
    status: 'sys-service/SETTLEMENT_BASIC_STATUS',
    problemStatus: 'sys-service/INVOICE_PROBLEM_STATUS',
    payFlag: 'sys-service/SYS_IS_TRUE_R',
    creator: 'sys-service/SYS_LOGIN_USER',
    modifier: 'sys-service/SYS_LOGIN_USER'
  },
  queryFields: [
    { fieldName: 'invoiceType', fieldValue: 'SUPPLIER_INVOICE' },
    { fieldName: 'notTradeTermCode', fieldValue: 'CIF' },
    { fieldName: 'organizationCode', fieldStringValue: 'WFB-UK' },
    { fieldName: 'organizationCode', fieldStringValue: 'WFB-UK' },
    { fieldName: 'status', fieldStringValue: 'A103' },
    { fieldName: 'approveTime', fieldType: 'date', fieldStringValue: '2026-07-31T23:00:00.000Z', operator: '>=' },
    { fieldName: 'approveTime', fieldType: 'date', fieldStringValue: '2026-09-29T23:00:00.000Z', operator: '<=' }
  ],
  orderBy: 'invoiceLmbusNumber desc',
  service: 'purchase-service',
  pagingInfo: { pageSize: PAGE_SIZE, pageNo: 1 }
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function postQuery(body) {
  const res = await fetch(API_URL, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch (e) { /* 非 JSON 响应 */ }
  if (!res.ok) throw new Error('查询接口 HTTP ' + res.status);
  if (!json || json.code !== 0 || !json.data) {
    throw new Error('查询接口业务错误：' + ((json && (json.message || json.msg)) || '响应缺少 data'));
  }
  return { status: res.status, response: json };
}

async function runQuery() {
  const body = clone(QUERY_BODY);
  try {
    const result = await postQuery(body);
    return { ok: true, status: result.status, response: result.response };
  } catch (error) {
    return { ok: false, status: 0, response: null, error: String(error) };
  }
}

// 将英国当地日期零点转换为 UTC；夏令时得到前一日 23:00Z，冬令时得到当日 00:00Z。
function ukDateStartIso(dateText) {
  const [year, month, day] = dateText.split('-').map(Number);
  const desired = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  let timestamp = desired;
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  for (let i = 0; i < 3; i += 1) {
    const parts = {};
    formatter.formatToParts(new Date(timestamp)).forEach((part) => {
      if (part.type !== 'literal') parts[part.type] = Number(part.value);
    });
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const offset = represented - timestamp;
    const next = desired - offset;
    if (next === timestamp) break;
    timestamp = next;
  }
  return new Date(timestamp).toISOString();
}

function approveTimeValue(value, fallbackDate) {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return ukDateStartIso(text);
  if (text && !Number.isNaN(Date.parse(text))) return new Date(text).toISOString();
  return ukDateStartIso(fallbackDate);
}

function buildSupplierBody(filters, pageNo) {
  const body = clone(SUPPLIER_QUERY_BODY);
  const input = filters && typeof filters === 'object' ? filters : {};
  const from = approveTimeValue(input.approve_date_from, '2026-08-01');
  const to = approveTimeValue(input.approve_date_to, '2026-09-30');
  // 除分页页码外，只替换原请求体中两个 approveTime 的 fieldStringValue。
  // 其他查询条件、字段顺序和字段内容全部保持 SUPPLIER_QUERY_BODY 的原值。
  body.queryFields = body.queryFields.map((field) => {
    if (field.fieldName !== 'approveTime') return field;
    if (field.operator === '>=') {
      return Object.assign({}, field, { fieldStringValue: from });
    }
    if (field.operator === '<=') {
      return Object.assign({}, field, { fieldStringValue: to });
    }
    return field;
  });
  body.pagingInfo.pageNo = pageNo;
  return body;
}

function mergeSelectCodeValues(target, source) {
  Object.entries(source || {}).forEach(([key, values]) => {
    target[key] = Object.assign(target[key] || {}, values || {});
  });
}

async function runSupplierQuery(filters) {
  const rows = [];
  const selectCodeValues = {};
  let totalPages = 1;
  let firstPaging = {};
  let lastStatus = 200;

  for (let pageNo = 1; pageNo <= totalPages; pageNo += 1) {
    const result = await postQuery(buildSupplierBody(filters, pageNo));
    const data = result.response.data;
    lastStatus = result.status;
    if (pageNo === 1) {
      totalPages = Math.max(1, Math.floor(Number(data.pagingInfo && data.pagingInfo.totalPages) || 1));
      if (totalPages > 10000) throw new Error('totalPages 超过 10000，已停止异常分页');
      firstPaging = clone(data.pagingInfo || {});
    }
    if (!Array.isArray(data.dataList)) throw new Error('第 ' + pageNo + ' 页响应缺少 dataList');
    rows.push(...data.dataList);
    mergeSelectCodeValues(selectCodeValues, data.selectCodeValues);
  }

  const response = {
    code: 0,
    data: {
      selectCodeValues,
      pagingInfo: Object.assign({}, firstPaging, {
        pageSize: PAGE_SIZE,
        pageNo: 1,
        totalRows: Number.isFinite(Number(firstPaging.totalRows)) ? Number(firstPaging.totalRows) : rows.length,
        currentRow: rows.length,
        totalPages
      }),
      dataList: rows
    }
  };
  const payload = {
    ok: true,
    status: lastStatus,
    queryName: SUPPLIER_QUERY_NAME,
    filters: clone(filters || {}),
    savedAt: new Date().toISOString(),
    response
  };
  chrome.storage.local.set({ lastSupplierResult: payload });
  return payload;
}

// ---------------- platform WebSocket 客户端 ----------------
let platformWs = null;
let wsState = 'disconnected';
let reconnectTimer = null;
let heartbeatTimer = null;
let supplierQueue = Promise.resolve();

function saveWsState(state, detail) {
  wsState = state;
  chrome.storage.local.set({
    wsStatus: {
      state,
      detail: detail || '',
      url: PLATFORM_WS_URL,
      clientName: CLIENT_NAME,
      updatedAt: new Date().toISOString()
    }
  });
}

function wsSend(value) {
  if (!platformWs || platformWs.readyState !== 1) return false;
  platformWs.send(JSON.stringify(value));
  return true;
}

function clearWsTimers() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function scheduleReconnect() {
  clearWsTimers();
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectPlatform();
  }, 5000);
}

async function handleSupplierRequest(message) {
  try {
    saveWsState('querying', SUPPLIER_QUERY_NAME);
    const result = await runSupplierQuery(message.filters || {});
    const sent = wsSend({
      type: 'data',
      client_name: CLIENT_NAME,
      table: 'Supplier',
      request_id: message.request_id || '',
      query_name: SUPPLIER_QUERY_NAME,
      filters: message.filters || {},
      code: 0,
      data: result.response.data
    });
    if (!sent) throw new Error('platform WebSocket 已断开，查询结果尚未推送');
    chrome.action.setBadgeText({ text: '✓' });
    chrome.action.setBadgeBackgroundColor({ color: '#16856b' });
    saveWsState('connected', SUPPLIER_QUERY_NAME + '：' + result.response.data.dataList.length + ' 条');
  } catch (error) {
    const messageText = error && error.message ? error.message : String(error);
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#c5221f' });
    chrome.storage.local.set({
      lastSupplierResult: {
        ok: false,
        queryName: SUPPLIER_QUERY_NAME,
        filters: message.filters || {},
        savedAt: new Date().toISOString(),
        error: messageText,
        response: null
      }
    });
    saveWsState(platformWs && platformWs.readyState === 1 ? 'connected' : 'disconnected', messageText);
  }
}

function onPlatformMessage(event) {
  let message;
  try { message = JSON.parse(String(event.data)); } catch (e) { return; }
  if (message.type !== 'update_request') return;
  const table = String(message.table_key || message.table || '').toLowerCase().replace(/[\s_-]/g, '');
  if (table !== 'supplier' && table !== 'suplier') return;
  // 多次点击按顺序执行，避免分页请求互相覆盖。
  supplierQueue = supplierQueue.then(() => handleSupplierRequest(message));
}

function connectPlatform() {
  if (platformWs && (platformWs.readyState === 0 || platformWs.readyState === 1)) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearWsTimers();
  saveWsState('connecting', PLATFORM_WS_URL);
  try {
    platformWs = new WebSocket(PLATFORM_WS_URL);
  } catch (error) {
    saveWsState('disconnected', String(error));
    scheduleReconnect();
    return;
  }
  platformWs.onopen = () => {
    saveWsState('connected', PLATFORM_WS_URL);
    wsSend({ type: 'register', client_name: CLIENT_NAME });
    heartbeatTimer = setInterval(() => wsSend({ type: 'ping', client_name: CLIENT_NAME }), 20000);
  };
  platformWs.onmessage = onPlatformMessage;
  platformWs.onerror = () => saveWsState('disconnected', 'WebSocket 连接错误');
  platformWs.onclose = () => {
    saveWsState('disconnected', '连接已关闭，5 秒后重连');
    scheduleReconnect();
  };
}

chrome.runtime.onStartup.addListener(connectPlatform);
chrome.runtime.onInstalled.addListener(connectPlatform);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'runQuery') {
    runQuery()
      .then((result) => {
        const payload = Object.assign({ savedAt: new Date().toISOString() }, result);
        chrome.storage.local.set({ lastResult: payload });
        chrome.action.setBadgeText({ text: '✓' });
        chrome.action.setBadgeBackgroundColor({ color: '#1a73e8' });
        sendResponse(payload);
      })
      .catch((e) => sendResponse({ ok: false, status: 0, response: null, error: String(e) }));
    return true;
  }

  if (msg.type === 'getResult') {
    chrome.storage.local.get(['lastResult'], (d) => sendResponse(d.lastResult || null));
    return true;
  }

  if (msg.type === 'getSupplierResult') {
    chrome.storage.local.get(['lastSupplierResult', 'wsStatus'], (d) => sendResponse({
      result: d.lastSupplierResult || null,
      ws: d.wsStatus || { state: wsState, url: PLATFORM_WS_URL, clientName: CLIENT_NAME }
    }));
    return true;
  }

  if (msg.type === 'connectPlatform') {
    // 页面加载只触发连接检测；已连接或正在连接时直接复用，避免重复连接。
    connectPlatform();
    sendResponse({ ok: true, state: wsState, url: PLATFORM_WS_URL });
    return true;
  }

  if (msg.type === 'reconnectPlatform') {
    if (platformWs) platformWs.close();
    connectPlatform();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'clearBadge') {
    chrome.action.setBadgeText({ text: '' });
    sendResponse({ ok: true });
    return true;
  }
});

connectPlatform();
