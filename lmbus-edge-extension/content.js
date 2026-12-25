// 页面加载完成后自动触发查询（每个整页加载触发一次，SPA 内部路由切换不会重复触发）
chrome.runtime.sendMessage({ type: 'runQuery' }, (res) => {
  if (chrome.runtime.lastError || !res) {
    toast('自动查询失败：' + (chrome.runtime.lastError ? chrome.runtime.lastError.message : '后台无响应'));
    return;
  }
  if (!res.ok) {
    toast('查询失败（HTTP ' + res.status + '），请确认已在 lmbusuat 系统登录。点击扩展图标可查看详情');
    return;
  }
  const n = countRows(res.response);
  toast('已自动查询完成，共返回 ' + n + ' 条数据，点击扩展图标查看/导出');
});

// 粗略统计返回行数（找到最长的对象数组）
function countRows(resp) {
  let best = 0;
  (function scan(v) {
    if (Array.isArray(v)) {
      if (v.length > best && v[0] && typeof v[0] === 'object') best = v.length;
      v.forEach(scan);
    } else if (v && typeof v === 'object') {
      Object.values(v).forEach(scan);
    }
  })(resp);
  return best;
}

function toast(msg) {
  const t = document.createElement('div');
  t.textContent = msg;
  t.style.cssText = 'position:fixed;z-index:2147483647;top:16px;left:50%;transform:translateX(-50%);' +
    'background:rgba(32,33,36,.92);color:#fff;padding:10px 18px;border-radius:8px;' +
    'font:14px/1.5 "Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.3);';
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 5000);
}
