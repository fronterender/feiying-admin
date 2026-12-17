/* Run in the Miaoda frontend page that directly contains the PDF iframe.
 * No token/password needed. This helper does not transmit until you call a method.
 */
function createMiaodaPdfBridge(iframe, {
  systemUrl = 'http://127.0.0.1:8899/',
  docId = '123456',
  pdfUrl,
  timeoutMs = 30000
} = {}) {
  if (!(iframe instanceof HTMLIFrameElement)) throw new Error('请传入实际嵌入PDF系统的iframe元素');
  const targetUrl = new URL(systemUrl);
  if (!['http:', 'https:'].includes(targetUrl.protocol)) throw new Error('系统地址须为HTTP(S)');
  const targetOrigin = targetUrl.origin;
  const requests = new Map();
  let destroyed = false;

  // Use the origin of this actual application page, not an editor/share URL or path.
  targetUrl.searchParams.set('page', 'pdf');
  targetUrl.searchParams.set('mode', 'content');
  targetUrl.searchParams.set('id', docId);
  targetUrl.searchParams.set('postMessageOrigin', window.location.origin);
  if (pdfUrl) targetUrl.searchParams.set('url', pdfUrl);

  function receive(event) {
    if (event.source !== iframe.contentWindow || event.origin !== targetOrigin) return;
    const response = event.data;
    if (response?.channel !== 'platform.pdf' || response.version !== 1 || response.type !== 'result') return;
    const task = requests.get(response.requestId);
    if (!task) return;
    clearTimeout(task.timer);
    requests.delete(response.requestId);
    if (response.success) task.resolve(response.data);
    else task.reject(Object.assign(new Error(response.error?.message || '批注请求失败'), {
      code: response.error?.code,
      annotationId: response.error?.annotationId,
      requestId: response.requestId
    }));
  }
  window.addEventListener('message', receive);
  iframe.src = targetUrl.href;

  function request(type, payload, requestId = crypto.randomUUID()) {
    if (destroyed) return Promise.reject(new Error('PDF通信已关闭'));
    if (!iframe.contentWindow) return Promise.reject(new Error('iframe尚未挂载'));
    if (requests.has(requestId)) return Promise.reject(new Error('该请求仍在等待回执，请勿并发重发'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(requestId);
        reject(Object.assign(new Error('未收到回执：请检查嵌入来源、iframe和服务状态。批注请求超时后先核对结果，不要换requestId重复追加。'), {code:'TIMEOUT', requestId}));
      }, timeoutMs);
      requests.set(requestId, {resolve, reject, timer});
      iframe.contentWindow.postMessage({channel:'platform.pdf', version:1, type, requestId, payload}, targetOrigin);
    });
  }

  async function addAnnotation({page, rects, note, text = '', author}, requestId = crypto.randomUUID()) {
    const state = await request('getStatus');
    if (!state.ready) throw new Error('PDF尚未加载完成，或当前为历史版本/比对视图/未保存文档');
    if (state.docId !== docId) throw new Error('当前打开的文档不是要批注的文档');
    const payload = {docId:state.docId, documentVersion:state.documentVersion, page, rects, note, text};
    if (author) payload.author = author;
    return request('addAnnotation', payload, requestId);
  }

  function destroy() {
    destroyed = true;
    window.removeEventListener('message', receive);
    for (const task of requests.values()) {clearTimeout(task.timer);task.reject(new Error('页面已退出，停止等待；已发出的批注可能仍在保存，请核对结果'));}
    requests.clear();
  }

  return {getStatus:()=>request('getStatus'), addAnnotation, request, destroy, embeddedUrl:targetUrl.href};
}

/* Usage in a normal browser frontend:

const iframe = document.querySelector('#pdf-viewer'); // Replace with your actual iframe/ref.
const bridge = createMiaodaPdfBridge(iframe, {
  systemUrl: 'http://127.0.0.1:8899/', // If remotely hosted, use its real accessible HTTPS URL.
  docId: '123456',
  // pdfUrl: 'https://your-domain.example/contract.pdf'
});

// iframe.onload means the HTML loaded; PDF rendering may still be in progress.
// Connect this handler to a user button after the viewer has loaded.
async function onAddComment() {
  const requestId = crypto.randomUUID();
  try {
    const result = await bridge.addAnnotation({
      page: 1,
      rects: [{x:0.10, y:0.20, w:0.25, h:0.04}],
      text: '联系人',
      note: '请补充联系人和电话',
      author: '妙搭业务系统'
    }, requestId);
    console.log('已保存', result);
  } catch (error) {
    console.error(error.code, error.message, error.requestId);
    // SAVE_UNKNOWN/TIMEOUT: check actual annotations before retrying.
  }
}

// React: initialize in useEffect after iframeRef.current exists;
// return () => bridge.destroy() on unmount. Bind onAddComment to a button.
// IMPORTANT: send from the direct parent page, not the Miaoda backend or an outer editor frame.
*/
