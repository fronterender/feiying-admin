/* Load in the Miaoda frontend page DIRECTLY containing the system iframe.
 * Retains the iframe URL and its id/url parameters. No external docId is required.
 * onSavePdf is the actual persistence callback: return {saved:true} AFTER storage.
 */
function createMiaodaPdfBridge(iframe, {
  systemUrl,
  docId,
  pdfUrl,
  timeoutMs = 30000,
  onSavePdf,
  onSaveError = error => console.error(error)
} = {}) {
  if (!(iframe instanceof HTMLIFrameElement)) throw new Error('请传入实际PDF系统的iframe元素');
  const source = systemUrl || iframe.getAttribute('src');
  if (!source) throw new Error('请先设置实际iframe地址');
  const targetUrl = new URL(source, window.location.href);
  if (!['http:', 'https:'].includes(targetUrl.protocol)) throw new Error('系统地址须为HTTP(S)');
  const targetOrigin = targetUrl.origin;
  const requests = new Map(), saves = new Map();
  let destroyed = false;
  // Only add the trusted direct parent's origin; do not replace existing id/url/path.
  targetUrl.searchParams.set('postMessageOrigin', window.location.origin);
  if (docId !== undefined) targetUrl.searchParams.set('id', docId);
  if (pdfUrl !== undefined) targetUrl.searchParams.set('url', pdfUrl);

  async function receiveSave(event) {
    const message=event.data, p=message.payload;
    const reply=result=>{if(!destroyed)event.source.postMessage({channel:'platform.pdf',version:1,type:'savePdfResult',requestId:message.requestId,...result},targetOrigin);};
    if(typeof onSavePdf!=='function'){reply({success:false,error:{code:'NO_SAVE_HANDLER',message:'父网页尚未配置文件保存方法'}});return;}
    if(!/^[A-Za-z0-9_-]{1,96}$/.test(message.requestId||'')||!p||!(p.blob instanceof Blob)||p.mimeType!=='application/pdf'||p.size!==p.blob.size||!p.size||p.size>200*1024*1024||typeof p.filename!=='string'||!p.filename||p.filename.length>255||!Number.isSafeInteger(p.documentVersion)||p.documentVersion<1||typeof p.docId!=='string'){
      reply({success:false,error:{code:'INVALID_FILE',message:'PDF文件消息不合法'}});return;
    }
    if(new TextDecoder().decode(await p.blob.slice(0,5).arrayBuffer())!=='%PDF-'){reply({success:false,error:{code:'INVALID_FILE',message:'收到的文件不是PDF'}});return;}
    const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',await p.blob.arrayBuffer()))].map(b=>b.toString(16).padStart(2,'0')).join('');
    const fingerprint=JSON.stringify([p.filename,p.size,p.docId,p.documentVersion,digest]);
    let entry=saves.get(message.requestId);
    if(entry){if(entry.fingerprint!==fingerprint){reply({success:false,error:{code:'REQUEST_ID_CONFLICT',message:'保存请求编号被用于不同文件'}});return;}reply(await entry.promise);return;}
    if(saves.size>=100){reply({success:false,error:{code:'SAVE_LIMIT',message:'本页保存请求过多，请先核对保存历史'}});return;}
    const file=new File([p.blob],p.filename,{type:'application/pdf'});
    const promise=(async()=>{try{
      const result=await onSavePdf({file,blob:p.blob,filename:p.filename,size:p.size,mimeType:p.mimeType,docId:p.docId,documentVersion:p.documentVersion,annotationCount:p.annotationCount,requestId:message.requestId,sha256:digest});
      if(result?.saved!==true)throw Object.assign(Error('父网页未确认持久保存，请核对存储结果'),{code:'PARENT_SAVE_UNKNOWN'});
      return {success:true,data:{saved:true,...result}};
    }catch(error){try{onSaveError(error);}catch{}return {success:false,error:{code:error.code||'PARENT_SAVE_UNKNOWN',message:error.message||'文件存储结果未知，请核对后不要重复提交'}};}})();
    saves.set(message.requestId,{fingerprint,promise});reply(await promise);
  }
  function receive(event) {
    if (event.source !== iframe.contentWindow || event.origin !== targetOrigin) return;
    const response = event.data;
    if (response?.channel !== 'platform.pdf' || response.version !== 1) return;
    if(response.type==='savePdf'){receiveSave(event).catch(error=>{try{onSaveError(error);}catch{}event.source.postMessage({channel:'platform.pdf',version:1,type:'savePdfResult',requestId:response.requestId,success:false,error:{code:'PARENT_SAVE_UNKNOWN',message:'父网页处理文件失败，存储结果需核对'}},targetOrigin);});return;}
    if(response.type!=='result')return;
    const task = requests.get(response.requestId);
    if (!task) return;
    clearTimeout(task.timer);requests.delete(response.requestId);
    if (response.success) task.resolve(response.data);
    else task.reject(Object.assign(new Error(response.error?.message || 'PDF请求失败'), {code:response.error?.code,annotationId:response.error?.annotationId,requestId:response.requestId}));
  }
  window.addEventListener('message', receive);

  function request(type, payload, requestId = crypto.randomUUID()) {
    if (destroyed) return Promise.reject(new Error('PDF通信已关闭'));
    if (!iframe.contentWindow) return Promise.reject(new Error('iframe尚未挂载'));
    if (requests.has(requestId)) return Promise.reject(new Error('该请求仍在等待回执，请勿并发重发'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {requests.delete(requestId);reject(Object.assign(new Error('未收到回执，请核对iframe来源和系统状态；写入请求不要换编号重复追加'),{code:'TIMEOUT',requestId}));}, timeoutMs);
      requests.set(requestId, {resolve, reject, timer});
      iframe.contentWindow.postMessage({channel:'platform.pdf', version:1, type, requestId, payload}, targetOrigin);
    });
  }
  const registerParent=()=>{
    if(typeof onSavePdf!=='function')return Promise.reject(Error('请先配置onSavePdf持久保存回调'));
    return request('registerParent');
  };
  const loaded=()=>{if(typeof onSavePdf==='function')registerParent().catch(onSaveError);};
  iframe.addEventListener('load',loaded);
  if(iframe.src!==targetUrl.href)iframe.src=targetUrl.href;
  else loaded();

  async function addAnnotation({page, rects, note, text = '', author}, requestId = crypto.randomUUID()) {
    const state = await request('getStatus');
    if (!state.ready) throw new Error('PDF尚未加载完成，或当前为历史版本/比对视图/未保存文档');
    if(docId!==undefined&&state.docId!==docId)throw Error('当前打开的文档不是指定文档');
    const payload = {docId:state.docId, documentVersion:state.documentVersion, page, rects, note, text};
    if (author) payload.author = author;
    return request('addAnnotation', payload, requestId);
  }
  function destroy() {
    destroyed = true;window.removeEventListener('message', receive);iframe.removeEventListener('load',loaded);
    for (const task of requests.values()) {clearTimeout(task.timer);task.reject(new Error('页面已退出；已经发出的写入请核对结果'));}
    requests.clear();
  }
  return {getStatus:()=>request('getStatus'), addAnnotation, registerParent, request, destroy, embeddedUrl:targetUrl.href};
}

/* Optional browser-local persistence example. This is NOT cloud/server storage.
 * Keep this database name stable to retrieve saved files after page reloads.
 * Return only after the IndexedDB transaction commits; requestId is the key.
 */
async function saveMiaodaPdfToIndexedDB({requestId,file,filename,size,docId,documentVersion,sha256}) {
  const db=await new Promise((resolve,reject)=>{
    const open=indexedDB.open('miaoda-pdf-files',1);
    open.onupgradeneeded=()=>{if(!open.result.objectStoreNames.contains('files'))open.result.createObjectStore('files',{keyPath:'requestId'});};
    open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);
    open.onblocked=()=>reject(Error('PDF文件数据库被其他页面占用'));
  });
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('files','readwrite'),store=tx.objectStore('files');let conflict=false;
    const get=store.get(requestId);get.onsuccess=()=>{
      if(get.result){if(get.result.sha256!==sha256){conflict=true;tx.abort();}return;}
      store.add({requestId,file,filename,size,docId,documentVersion,sha256,savedAt:new Date().toISOString()});
    };
    tx.oncomplete=()=>{db.close();resolve({saved:true,storage:'indexeddb',key:requestId});};
    tx.onerror=tx.onabort=()=>{db.close();reject(Object.assign(Error(conflict?'保存编号已存在不同文件':'本地文件保存未确认，请检查存储空间和数据库'),{code:conflict?'REQUEST_ID_CONFLICT':'PARENT_SAVE_UNKNOWN'}));};
  });
}

/* Usage in the direct parent Miaoda frontend:

const iframe = document.querySelector('#pdf-viewer'); // Or iframeRef.current in React.
const bridge = createMiaodaPdfBridge(iframe, {
  // Existing iframe src is reused. No docId and no placeholder value required.
  onSavePdf: saveMiaodaPdfToIndexedDB,
  onSaveError: error => console.error(error.message)
});

// The system's toolbar “保存” sends the current PDF file to this onSavePdf callback.
// For cloud/business persistence, REPLACE the callback with your project's upload
// API/SDK and return {saved:true,fileId:...} only after confirmed successful storage.
// Use requestId as the server idempotency key; don't merely assign blob to a variable.

// Optional Miaoda-side annotation button:
await bridge.addAnnotation({page:1,rects:[{x:.1,y:.2,w:.25,h:.04}],note:'请核对'});

// React useEffect cleanup: return () => bridge.destroy();
*/
