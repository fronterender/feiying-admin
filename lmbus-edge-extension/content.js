// LMBUS 页面加载后，只请求后台检测并连接 platform WebSocket，不发送业务查询。
// WebSocket 的 onopen 表示服务存在；连接、注册、心跳和重连均由 background.js 统一管理。
chrome.runtime.sendMessage({ type: 'connectPlatform' }, () => {
  // 扩展重新加载或后台暂不可用时静默结束，下次页面加载或后台重连会继续尝试。
  if (chrome.runtime.lastError) return;
});
