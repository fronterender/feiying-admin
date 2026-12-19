/* Dedicated initial v2 and same-version AI persistence. Exact context + durable server receipts. */
let PD_AI_IO=Promise.resolve(),PD_AI_PARENT_IO=Promise.resolve();const PD_AI_PENDING=new Map(),PD_AI_INITIAL_PAYLOADS=new Map();let PD_AI_PARENT_INIT=null;
function pdAiSaveStatus(text,failed=false){PDFV.aiSaveError=failed?String(text):'';PDFV.aiSaveStatus=String(text);const el=document.getElementById('pd-ai-save-status');if(el){el.hidden=false;const label=el.querySelector('[data-ai-save-text]');if(label)label.textContent=text;const retry=el.querySelector('[data-ai-save-retry]');if(retry)retry.hidden=!failed;}}
function pdAiParentQueue(work){const result=PD_AI_PARENT_IO.then(work,work);PD_AI_PARENT_IO=result.catch(()=>{});return result;}
async function pdSyncAiInitialParent(){
 if(!PDFV.cur||PDFV.ver<2||!window.PDFMessageBridge?.canSave()||PDFV.readonly)return;
 if(PDFV.ver>2){pdAiSaveStatus('复用当前版本 v'+PDFV.ver+'，不会自动生成更多版本');return;}
 const ext=typeof pdExternalSelected==='function'?pdExternalSelected():null;
 if(ext?.versionNumber>=2){pdAiSaveStatus('已加载妙搭版本 v'+ext.versionNumber+'，AI批注保存当前版本');return;}
 const id=PDFV.cur.id,seq=PDFV.openSeq,version=PDFV.ver,key='pd-ai-parent-v2:'+id;
 if(localStorage.getItem(key)==='saved')return;
 if(PD_AI_PARENT_INIT)return PD_AI_PARENT_INIT;
 const snapshot=PDFV.kind==='docx'?{base_version:version,annots:JSON.parse(JSON.stringify(PDFV.docxComments)),docx_edits:JSON.parse(JSON.stringify(PDFV.docxEdits||{})),docx_ins:JSON.parse(JSON.stringify(PDFV.docxIns||{}))}:pdRevisionPayload('initial-v2');
 PD_AI_PARENT_INIT=pdAiParentQueue(async()=>{
   if(PDFV.cur?.id!==id||PDFV.openSeq!==seq)throw Error('初始AI版本对应文档已切换');
   pdAiSaveStatus('本机版本 v'+version+' 已保存，等待妙搭保存初始版本…');
   if(window.PDFMessageBridge.retryPending())await window.PDFMessageBridge.saveToParent();
   else await window.PDFMessageBridge.saveToParent(snapshot,{saveMode:'newVersion',previousVersion:1,currentVersion:version,externalVersionId:PDFV.externalVersionId||null,operator:'AI 助手',savedAt:new Date().toISOString(),reason:'initializeAiVersion',versionKey:'ai-review-v2'});
   if(PDFV.cur?.id!==id||PDFV.openSeq!==seq)throw Error('父容器已保存初始版本，但当前文档已切换');localStorage.setItem(key,'saved');
   pdAiSaveStatus('初始AI版本 v'+version+' 已保存，后续批注保存当前版本');
 }).catch(e=>{pdAiSaveStatus('妙搭初始版本保存未确认：'+e.message,true);throw e;}).finally(()=>{PD_AI_PARENT_INIT=null;});return PD_AI_PARENT_INIT;
}
async function pdSyncAiCurrentParent(snapshot,info){
 await pdSyncAiInitialParent();
 return pdAiParentQueue(async()=>{
   pdAiSaveStatus('AI批注已保存本机，正在保存到妙搭当前版本…');
   const result=await window.PDFMessageBridge.saveToParent(snapshot,info);pdAiSaveStatus('AI批注已保存当前版本 v'+info.currentVersion+'，未新增版本');return result;
 }).catch(e=>{pdAiSaveStatus('妙搭批注保存未确认：'+e.message,true);throw e;});
}
function pdAiStorageCheck(c){if(PDFV.cur?.id!==c.id||PDFV.openSeq!==c.seq||PDFV.doc!==c.doc||PDFV.kind!==c.kind||PDFV.readonly||PDFV.cmp)throw Object.assign(Error('AI保存对应文档已切换'),{code:'DOCUMENT_CHANGED'});}
async function pdAiStorageRequest(path,payload){
 const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),45000);
 try{const r=await fetch(API_BASE+'/api/modules/pdf/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload||{}),cache:'no-store',signal:ctrl.signal});if(r.status===404||r.status===405)throw Object.assign(Error('当前运行后端未加载AI版本保存接口（HTTP '+r.status+'）；需要加载新版程序，当前批注保留且未新增版本'),{code:'AI_INTERFACE_UNAVAILABLE'});const j=await r.json();if(!r.ok||!j.success)throw Error(j.message||'AI批注保存未确认');return j.data;}catch(e){if(e.name==='AbortError')throw Error('AI批注保存请求超时，结果未知；点击重试将复用原请求');throw e;}finally{clearTimeout(timer);}
}
function pdAiStorageMeta(data){const meta=PDFV.files.find(f=>f.id===PDFV.cur?.id);if(meta){meta.current=data.current;meta.versions=meta.versions||[];if(!meta.versions.some(v=>v.v===data.version?.v))meta.versions.push(data.version);}PDFV.ver=data.current;PDFV.viewVer=null;pdVerBadge();}
function pdEnsureAiVersion(){
 const c={id:PDFV.cur?.id,seq:PDFV.openSeq,doc:PDFV.doc,kind:PDFV.kind};
 const work=async()=>{pdAiStorageCheck(c);if(PDFV.pending||PDFV.unsaved||PDFV.annotsLoadError)throw Error('文档尚未加载完成，未建立AI版本');
 if(PDFV.externalHistoryView)return {saved:true,created:false,current:PDFV.ver};
 if(PDFV.ver>=2)return {saved:true,created:false,current:PDFV.ver};
 PDFV.aiStorageBusy=true;pdAiSaveStatus('正在保存初始AI版本…');
 try{let data;try{data=await pdAiStorageRequest('ensure-ai-version/'+encodeURIComponent(c.id),{});}catch(e){
 // 404/405 proves no write handler ran; only this case may use the existing idempotent revision API.
 if(e.code!=='AI_INTERFACE_UNAVAILABLE')throw e;
 const payload=PD_AI_INITIAL_PAYLOADS.get(c.id)||(PDFV.kind==='docx'?{base_version:1,request_id:'auto-ai-v2-initial',annots:JSON.parse(JSON.stringify(PDFV.docxComments||[])),file_drop:[],docx_edits:JSON.parse(JSON.stringify(PDFV.docxEdits||{})),docx_ins:JSON.parse(JSON.stringify(PDFV.docxIns||{})),operator:'AI 助手',role:'AI 批注版'}:{...pdRevisionPayload('auto-ai-v2-initial'),base_version:1,request_id:'auto-ai-v2-initial',operator:'AI 助手',role:'AI 批注版'});PD_AI_INITIAL_PAYLOADS.set(c.id,payload);
 data=await pdAiStorageRequest('revision/'+encodeURIComponent(c.id),payload);
 if(data.requestId!=='auto-ai-v2-initial'||data.current!==2||data.latestCurrent!==undefined&&data.latestCurrent!==2)throw Error('兼容接口初始版本保存回执不匹配，未重复创建版本');
 }pdAiStorageCheck(c);if(!data?.saved||data.current<2||data.version?.v!==data.current)throw Error('AI版本保存回执无效');pdAiStorageMeta(data);if(PDFV.kind==='pdf')await pdLoadAnnots(c.id);pdAiSaveStatus('初始AI版本 v'+data.current+' 已保存，后续批注不新增版本');return data;}catch(e){pdAiSaveStatus('初始AI版本保存失败：'+e.message,true);throw e;}finally{PDFV.aiStorageBusy=false;}};
 const result=PD_AI_IO.then(work,work);PD_AI_IO=result.catch(()=>{});return result;
}
function pdPersistAiCurrent(requestId){
 const c={id:PDFV.cur?.id,seq:PDFV.openSeq,doc:PDFV.doc,kind:PDFV.kind};
 const key=JSON.stringify([c.id,requestId]);
 const work=async()=>{pdAiStorageCheck(c);PDFV.aiStorageBusy=true;pdAiSaveStatus('正在自动保存AI批注到当前版本 v'+PDFV.ver+'…');
 try{
 let job=PD_AI_PENDING.get(key);if(!job&&[...PD_AI_PENDING.keys()].some(k=>JSON.parse(k)[0]===c.id))throw Error('上次AI批注保存尚未确认，请重试原消息，未覆盖旧结果');if(!job){const payload=PDFV.kind==='docx'?{base_version:PDFV.ver,request_id:requestId,annots:JSON.parse(JSON.stringify(PDFV.docxComments)),file_drop:[],docx_edits:JSON.parse(JSON.stringify(PDFV.docxEdits||{})),docx_ins:JSON.parse(JSON.stringify(PDFV.docxIns||{})),operator:'AI 助手',role:'AI 批注版'}:{...pdRevisionPayload(requestId),operator:'AI 助手',role:'AI 批注版'};job={payload,version:PDFV.ver};PD_AI_PENDING.set(key,job);}
 if(PDFV.ver!==job.version)throw Error('保存结果未确认时版本已变化，未覆盖其他版本');
 const data=await pdAiStorageRequest('save-current/'+encodeURIComponent(c.id),job.payload);pdAiStorageCheck(c);if(!data?.saved||data.current!==job.version||data.requestId!==requestId)throw Error('当前版本批注保存回执不匹配');
 PDFV.savedAnnots=JSON.parse(JSON.stringify(job.payload.annots));PDFV.savedFileDrop=[...job.payload.file_drop];PD_AI_PENDING.delete(key);pdVerBadge();pdAiSaveStatus('AI批注已保存本机当前版本 v'+job.version+'，未新增版本');
 return {saved:true,localSaved:true,parentSaved:false,currentVersion:job.version,version:job.version,versionCreated:false};
 }catch(e){pdAiSaveStatus('AI批注保存未确认：'+e.message,true);throw e;}finally{PDFV.aiStorageBusy=false;}};
 const result=PD_AI_IO.then(work,work);PD_AI_IO=result.catch(()=>{});return result;
}
function pdAiHasPendingSave(){return !!PDFV.cur&&([...PD_AI_PENDING.keys()].some(k=>JSON.parse(k)[0]===PDFV.cur.id)||!!window.PDFMessageBridge?.retryPending());}
async function pdRetryAiSave(){
 if(!PDFV.cur)return false;
 try{
   await PD_AI_IO;await PD_AI_PARENT_IO;
   await pdEnsureAiVersion();
   for(const key of [...PD_AI_PENDING.keys()]){const [id,request]=JSON.parse(key);if(id===PDFV.cur.id)await pdPersistAiCurrent(request);}
   await pdSyncAiInitialParent();
   if(window.PDFMessageBridge?.canSave()){
     // Resolve the frozen unknown packet first, then send the latest snapshot as a separate current save.
     if(window.PDFMessageBridge.retryPending())await window.PDFMessageBridge.saveToParent();
     const snapshot=PDFV.kind==='docx'?{annots:JSON.parse(JSON.stringify(PDFV.docxComments)),docx_edits:PDFV.docxEdits,docx_ins:PDFV.docxIns}:pdRevisionPayload('ai-retry-parent');
     await pdSyncAiCurrentParent(snapshot,{saveMode:'current',previousVersion:PDFV.ver,currentVersion:PDFV.ver,externalVersionId:PDFV.externalVersionId||null,operator:'AI 助手',savedAt:new Date().toISOString(),reason:'aiAnnotation',versionKey:'ai-review-v2'});
   }
   pdAiSaveStatus('AI版本及批注已保存 v'+PDFV.ver+'，未新增版本');return true;
 }catch(e){pdAiSaveStatus('保存未确认：'+e.message,true);pdToast(e.message);return false;}
}
async function pdAiBeforeSwitch(){
 if(!PDFV.cur)return true;await PD_AI_IO;await PD_AI_PARENT_IO;
 if(PD_AI_PARENT_INIT)try{await PD_AI_PARENT_INIT;}catch(e){pdAiSaveStatus('父容器AI版本保存未确认：'+e.message,true);return false;}
 if(window.PDFMessageBridge?.retryPending()||[...PD_AI_PENDING.keys()].some(k=>JSON.parse(k)[0]===PDFV.cur?.id)){
   pdAiSaveStatus('当前AI批注保存未确认，请点击“重试保存”后切换；不会新增版本',true);
   pdToast('当前AI批注保存未确认，点击工具栏下方“重试保存”可重试原请求');return false;
 }
 return !PDFV.aiStorageBusy;
}
