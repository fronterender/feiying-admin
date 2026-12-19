/* Dedicated initial v2 and same-version AI persistence. Exact context + durable server receipts. */
let PD_AI_IO=Promise.resolve();const PD_AI_PENDING=new Map();let PD_AI_PARENT_INIT=null;
async function pdSyncAiInitialParent(){
 if(!PDFV.cur||PDFV.ver<2||!window.PDFMessageBridge?.canSave()||PDFV.readonly)return;
 const ext=typeof pdExternalSelected==='function'?pdExternalSelected():null;
 if(ext?.versionNumber>=2)return;
 const key='pd-ai-parent-v2:'+PDFV.cur.id;
 if(localStorage.getItem(key)==='saved')return;
 if(PD_AI_PARENT_INIT)return PD_AI_PARENT_INIT;
 const id=PDFV.cur.id,seq=PDFV.openSeq;
 PD_AI_PARENT_INIT=(async()=>{const snapshot=PDFV.kind==='docx'?{base_version:PDFV.ver,annots:JSON.parse(JSON.stringify(PDFV.docxComments)),docx_edits:PDFV.docxEdits,docx_ins:PDFV.docxIns}:pdRevisionPayload('initial-v2');
 await window.PDFMessageBridge.saveToParent(snapshot,{saveMode:'newVersion',previousVersion:1,currentVersion:2,externalVersionId:PDFV.externalVersionId||null,operator:'AI 助手',savedAt:new Date().toISOString(),reason:'initializeAiVersion',versionKey:'ai-review-v2'});
 if(PDFV.cur?.id!==id||PDFV.openSeq!==seq)throw Error('父容器已保存初始v2，但当前文档已切换');localStorage.setItem(key,'saved');
 })().finally(()=>{PD_AI_PARENT_INIT=null;});return PD_AI_PARENT_INIT;
}
function pdAiStorageCheck(c){if(PDFV.cur?.id!==c.id||PDFV.openSeq!==c.seq||PDFV.doc!==c.doc||PDFV.kind!==c.kind||PDFV.readonly||PDFV.cmp)throw Object.assign(Error('AI保存对应文档已切换'),{code:'DOCUMENT_CHANGED'});}
async function pdAiStorageRequest(path,payload){
 const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),45000);
 try{const r=await fetch(API_BASE+'/api/modules/pdf/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload||{}),cache:'no-store',signal:ctrl.signal});if(r.status===404||r.status===405)throw Error('当前运行后端未加载AI版本保存接口，请运行新版程序');const j=await r.json();if(!r.ok||!j.success)throw Error(j.message||'AI批注保存未确认');return j.data;}finally{clearTimeout(timer);}
}
function pdAiStorageMeta(data){const meta=PDFV.files.find(f=>f.id===PDFV.cur?.id);if(meta){meta.current=data.current;meta.versions=meta.versions||[];if(!meta.versions.some(v=>v.v===data.version?.v))meta.versions.push(data.version);}PDFV.ver=data.current;PDFV.viewVer=null;pdVerBadge();}
function pdEnsureAiVersion(){
 const c={id:PDFV.cur?.id,seq:PDFV.openSeq,doc:PDFV.doc,kind:PDFV.kind};
 const work=async()=>{pdAiStorageCheck(c);if(PDFV.pending||PDFV.unsaved||PDFV.annotsLoadError)throw Error('文档尚未加载完成，未建立AI版本');
 if(PDFV.externalHistoryView)return {saved:true,created:false,current:PDFV.ver};
 if(PDFV.ver>=2)return {saved:true,created:false,current:PDFV.ver};
 PDFV.aiStorageBusy=true;
 try{const data=await pdAiStorageRequest('ensure-ai-version/'+encodeURIComponent(c.id),{});pdAiStorageCheck(c);if(!data?.saved||data.current<2||data.version?.v!==data.current)throw Error('AI版本保存回执无效');pdAiStorageMeta(data);if(PDFV.kind==='pdf')await pdLoadAnnots(c.id);return data;}finally{PDFV.aiStorageBusy=false;}};
 const result=PD_AI_IO.then(work,work);PD_AI_IO=result.catch(()=>{});return result;
}
function pdPersistAiCurrent(requestId){
 const c={id:PDFV.cur?.id,seq:PDFV.openSeq,doc:PDFV.doc,kind:PDFV.kind};
 const key=JSON.stringify([c.id,requestId]);
 const work=async()=>{pdAiStorageCheck(c);PDFV.aiStorageBusy=true;
 try{
 let job=PD_AI_PENDING.get(key);if(!job&&[...PD_AI_PENDING.keys()].some(k=>JSON.parse(k)[0]===c.id))throw Error('上次AI批注保存尚未确认，请重试原消息，未覆盖旧结果');if(!job){const payload=PDFV.kind==='docx'?{base_version:PDFV.ver,request_id:requestId,annots:JSON.parse(JSON.stringify(PDFV.docxComments)),file_drop:[],docx_edits:JSON.parse(JSON.stringify(PDFV.docxEdits||{})),docx_ins:JSON.parse(JSON.stringify(PDFV.docxIns||{})),operator:'AI 助手',role:'AI 批注版'}:{...pdRevisionPayload(requestId),operator:'AI 助手',role:'AI 批注版'};job={payload,version:PDFV.ver};PD_AI_PENDING.set(key,job);}
 if(PDFV.ver!==job.version)throw Error('保存结果未确认时版本已变化，未覆盖其他版本');
 const data=await pdAiStorageRequest('save-current/'+encodeURIComponent(c.id),job.payload);pdAiStorageCheck(c);if(!data?.saved||data.current!==job.version||data.requestId!==requestId)throw Error('当前版本批注保存回执不匹配');
 PDFV.savedAnnots=JSON.parse(JSON.stringify(job.payload.annots));PDFV.savedFileDrop=[...job.payload.file_drop];PD_AI_PENDING.delete(key);pdVerBadge();
 return {saved:true,localSaved:true,parentSaved:false,currentVersion:job.version,version:job.version,versionCreated:false};
 }finally{PDFV.aiStorageBusy=false;}};
 const result=PD_AI_IO.then(work,work);PD_AI_IO=result.catch(()=>{});return result;
}
async function pdAiBeforeSwitch(){if(!PDFV.cur)return true;await PD_AI_IO;if(PD_AI_PARENT_INIT)try{await PD_AI_PARENT_INIT;}catch{pdToast('父容器AI版本保存尚未确认，请重试保存后再切换');return false;}if(window.PDFMessageBridge?.retryPending()){pdToast('父容器保存尚未确认，暂不能切换版本');return false;}if(PDFV.aiStorageBusy||[...PD_AI_PENDING.keys()].some(k=>JSON.parse(k)[0]===PDFV.cur?.id)){pdToast('当前AI批注尚未保存成功，请重试原消息后再切换版本');return false;}return true;}
