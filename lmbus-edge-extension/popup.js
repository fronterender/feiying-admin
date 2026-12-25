// 弹窗：查看 / 重查 / 导出结果
const statusEl = document.querySelector('#status');
const summaryEl = document.querySelector('#summary');
const outEl = document.querySelector('#out');
const actionsEl = document.querySelector('#actions');
const btnCsv = document.querySelector('#btnCsv');

let current = null;

function loadSupplierStatus() {
  chrome.runtime.sendMessage({ type: 'getSupplierResult' }, (d) => {
    const ws = (d && d.ws) || {};
    const result = d && d.result;
    const status = document.getElementById('wsStatus');
    const stateNames = { connected: '已连接', connecting: '连接中', querying: '查询中', disconnected: '未连接' };
    status.textContent = stateNames[ws.state] || '未连接';
    status.className = 'ws-status' + (ws.state === 'connected' ? ' online' : ws.state === 'querying' ? ' busy' : '');
    document.getElementById('wsEndpoint').textContent = (ws.clientName || 'LMBUS Edge 扩展') + ' · ' + (ws.url || 'ws://127.0.0.1:8899/api/modules/lmbus/ws');
    const summary = document.getElementById('supplierSummary');
    if (!result) {
      summary.textContent = ws.detail || '等待 platform 更新请求';
      return;
    }
    if (!result.ok) {
      summary.textContent = '最近查询失败：' + (result.error || '未知错误');
      return;
    }
    const data = result.response && result.response.data;
    const count = data && Array.isArray(data.dataList) ? data.dataList.length : 0;
    const paging = (data && data.pagingInfo) || {};
    summary.textContent = (result.queryName || 'Supplier_PurchaseInvoiceQuery') + ' · ' + count + ' 条 · ' + (paging.totalPages || 1) + ' 页';
  });
}

document.getElementById('btnReconnect').addEventListener('click', () => {
  document.getElementById('wsStatus').textContent = '连接中';
  chrome.runtime.sendMessage({ type: 'reconnectPlatform' }, () => setTimeout(loadSupplierStatus, 500));
});
chrome.storage.onChanged.addListener((changes) => {
  if (changes.lastSupplierResult || changes.wsStatus) loadSupplierStatus();
});
loadSupplierStatus();

function setStatus(t) { statusEl.textContent = t || ''; }

// 打开时读取本地保存的结果
chrome.runtime.sendMessage({ type: 'getResult' }, (res) => {
  chrome.runtime.sendMessage({ type: 'clearBadge' });
  if (res) { render(res); setStatus('已载入自动查询结果'); }
  else { renderEmpty(); }
});

// 重新查询（后台执行）
document.querySelector('#btnRun').onclick = () => {
  setStatus('查询中…');
  chrome.runtime.sendMessage({ type: 'runQuery' }, (res) => {
    if (chrome.runtime.lastError || !res) { setStatus('查询失败：后台无响应'); return; }
    render(res);
    setStatus(res.ok ? '完成 ✓ (HTTP ' + res.status + ')' : '失败 (HTTP ' + res.status + ')');
  });
};

function render(res) {
  current = res;
  outEl.classList.remove('empty');
  outEl.textContent = JSON.stringify(res.response, null, 2);
  const rows = findDataArray(res.response);
  summaryEl.textContent = rows
    ? 'HTTP ' + res.status + '｜数据 ' + rows.items.length + ' 条'
    : 'HTTP ' + res.status + '｜' + (res.error ? '错误：' + res.error : '响应已保存（未识别到列表数据）');
  actionsEl.hidden = false;
  btnCsv.disabled = !rows;
}

function renderEmpty() {
  current = null;
  outEl.classList.add('empty');
  outEl.textContent = '尚未查询。打开 lmbusuat 页面会自动查询，或点上方按钮手动查询。';
  actionsEl.hidden = true;
}

// 在响应里找最长的「对象数组」作为数据列表
function findDataArray(resp) {
  let best = null;
  (function scan(v, path) {
    if (Array.isArray(v)) {
      if (v.length && v[0] && typeof v[0] === 'object' && !Array.isArray(v[0])) {
        if (!best || v.length > best.items.length) best = { path: path.join('.'), items: v };
      }
      v.forEach((x, i) => scan(x, path.concat(i)));
    } else if (v && typeof v === 'object') {
      Object.entries(v).forEach(([k, val]) => scan(val, path.concat(k)));
    }
  })(resp, []);
  return best;
}

// 导出：JSON
document.querySelector('#btnJson').onclick = () => {
  if (!current) return;
  download(JSON.stringify(current.response, null, 2), baseName() + '.json', 'application/json');
};

// 导出：CSV（取识别到的数据列表，列取所有字段并集）
document.querySelector('#btnCsv').onclick = () => {
  if (!current) return;
  const rows = findDataArray(current.response);
  if (!rows) return;
  const esc = (v) => {
    v = v == null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
    return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  };
  const keys = [];
  rows.items.forEach((it) => Object.keys(it).forEach((k) => { if (!keys.includes(k)) keys.push(k); }));
  const lines = [keys.map(esc).join(',')];
  rows.items.forEach((it) => lines.push(keys.map((k) => esc(it[k])).join(',')));
  download(lines.join('\r\n'), baseName() + '.csv', 'text/csv');
};

// 复制 JSON
document.querySelector('#btnCopy').onclick = async () => {
  if (!current) return;
  await navigator.clipboard.writeText(JSON.stringify(current.response, null, 2));
  setStatus('已复制到剪贴板 ✓');
};

function baseName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return 'PurchaseApplyCost_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes());
}

function download(str, filename, mime) {
  const url = 'data:' + mime + ';charset=utf-8,%EF%BB%BF' + encodeURIComponent(str);
  chrome.downloads.download({ url, filename, saveAs: true });
}
