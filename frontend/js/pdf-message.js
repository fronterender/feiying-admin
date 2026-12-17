/* Explicit postMessage API for the current PDF. No URL loading, eval or auth access. */
(function(){
  'use strict';
  const channel='platform.pdf',protocolVersion=1;
  const entries=new Map();let serial=Promise.resolve();
  let parentOrigin='',savePacket=null,saveWait=null,savePreparing=false;
  function consumeSaveResult(event){
    const data=event.data;
    if(data?.type!=='savePdfResult')return false;
    if(!savePacket||!trust(event)||event.source!==window.parent||event.origin!==savePacket.origin||data.version!==protocolVersion||data.requestId!==savePacket.requestId)return true;
    if(typeof data.success!=='boolean')return true;
    if(data.success&&data.data?.saved!==true)return true;
    if(!saveWait)return true;
    clearTimeout(saveWait.timer);const waiter=saveWait;saveWait=null;
    if(data.success){savePacket=null;waiter.resolve(data.data);}else{if(!['PARENT_SAVE_UNKNOWN','SAVE_UNKNOWN'].includes(data.error?.code))savePacket=null;waiter.reject(error(data.error?.code||'PARENT_SAVE_FAILED',data.error?.message||'父网页未保存PDF'));}
    return true;
  }
  async function saveToParent(){
    if(window.parent===window)throw error('NO_PARENT','当前页面未嵌入父网页，无法传递保存');
    if(!parentOrigin)throw error('PARENT_NOT_READY','父网页尚未注册保存接收器，请先接入父网页接收保存代码');
    if(saveWait||savePreparing)throw error('SAVE_PENDING','正在等待文件准备或父网页保存结果，请勿重复点击');
    const docId=PDFV.cur?.id,documentVersion=PDFV.ver||1;
    if(savePacket&&(savePacket.docId!==docId||savePacket.documentVersion!==documentVersion))throw error('SAVE_UNKNOWN','上次文件保存结果未确认，请先在父网页核对，不能发送另一份文档');
    if(!savePacket){
      const prepare=async()=>{if(PDFV.cur?.id!==docId||(PDFV.ver||1)!==documentVersion)throw error('DOCUMENT_CHANGED','文档已切换，取消保存');return pdCurrentPdfFile();};
      savePreparing=true;let file;
      try{const queued=serial.then(prepare,prepare);serial=queued.then(()=>{},()=>{});file=await queued;}finally{savePreparing=false;}
      if(savePacket||saveWait)throw error('SAVE_PENDING','已有保存请求，请勿重复发送');
      savePacket={...file,origin:parentOrigin,requestId:crypto.randomUUID()};
    }
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{saveWait=null;reject(error('SAVE_UNKNOWN','父网页保存回执超时，结果未知；请核对父网页。再次点击仅重发同一份文件和请求编号，不生成重复文件。'));},60000);
      saveWait={resolve,reject,timer};
      const {origin,requestId,...payload}=savePacket;
      try{window.parent.postMessage({channel,version:protocolVersion,type:'savePdf',requestId,payload},origin);}catch(e){clearTimeout(timer);saveWait=null;savePacket=null;reject(error('SEND_FAILED','无法向父网页传递PDF：'+e.message));}
    });
  }
  window.PDFMessageBridge={saveToParent};
  const error=(code,message)=>Object.assign(Error(message),{code});
  function allowedOrigin(raw){try{const u=new URL(raw);return ['http:','https:'].includes(u.protocol)&&u.origin===raw&&!u.username&&!u.password;}catch{return false;}}
  function trust(event){
    if(!event.source||!allowedOrigin(event.origin))return false;
    const related=(window.parent!==window&&event.source===window.parent)||(window.opener&&event.source===window.opener);
    if(!related)return false;
    const params=new URLSearchParams(location.search),origins=params.getAll('postMessageOrigin').filter(allowedOrigin);
    return event.origin===location.origin||origins.includes(event.origin);
  }
  function ready(){return !!(document.querySelector('.pd-root')&&PDFV.kind!=='docx'&&PDFV.cur?.id&&PDFV.doc&&!PDFV.rendering&&!PDFV.remoteLoading&&!PDFV.unsaved&&!PDFV.readonly&&!PDFV.cmp);}
  function status(){return {ready:ready(),docId:PDFV.cur?.id||null,documentVersion:PDFV.ver||null,pages:PDFV.doc?.numPages||0,readonly:!!PDFV.readonly,rendering:!!PDFV.rendering,annotationCount:PDFV.annots.filter(a=>!a.draft).length};}
  function validated(data){
    if(!data||typeof data!=='object'||Array.isArray(data))throw error('INVALID_MESSAGE','消息必须为对象');
    if(data.version!==protocolVersion)throw error('UNSUPPORTED_VERSION','消息协议版本必须为1');
    if(!/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId||''))throw error('INVALID_REQUEST_ID','requestId必须为1–96位字母数字下划线或连字符');
    if(data.type==='getStatus')return {};
    if(data.type!=='addAnnotation')throw error('UNKNOWN_TYPE','不支持此消息类型');
    const p=data.payload;
    if(!p||typeof p!=='object'||Array.isArray(p))throw error('INVALID_PAYLOAD','缺少批注参数');
    if(typeof p.docId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(p.docId))throw error('INVALID_DOCUMENT','必须指定有效docId');
    if(!Number.isSafeInteger(p.documentVersion)||p.documentVersion<1)throw error('INVALID_DOCUMENT_VERSION','必须指定文档版本号');
    if(!Number.isSafeInteger(p.page)||p.page<1)throw error('INVALID_PAGE','page从1开始');
    if(typeof p.note!=='string'||!p.note.trim()||p.note.length>10000)throw error('INVALID_NOTE','批注内容非空，长度不超过10000字符');
    if(p.text!==undefined&&(typeof p.text!=='string'||p.text.length>10000))throw error('INVALID_TEXT','引用原文长度不超过10000字符');
    if(p.author!==undefined&&(typeof p.author!=='string'||!p.author.trim()||p.author.length>100))throw error('INVALID_AUTHOR','作者名称长度为1–100字符');
    if(!Array.isArray(p.rects)||!p.rects.length||p.rects.length>200)throw error('INVALID_RECTS','rects应有1–200个区域');
    const rects=p.rects.map(r=>{if(!r||['x','y','w','h'].some(k=>typeof r[k]!=='number'||!Number.isFinite(r[k]))||r.x<0||r.y<0||r.w<=0||r.h<=0||r.x+r.w>1+1e-9||r.y+r.h>1+1e-9)throw error('INVALID_RECTS','区域使用页内0–1归一化坐标，不可越界');return {x:r.x,y:r.y,w:r.w,h:r.h};});
    return {docId:p.docId,documentVersion:p.documentVersion,page:p.page,note:p.note,text:p.text||'',author:p.author||'',rects};
  }
  async function add(p){
    if(!ready())throw error('NOT_READY','请等待当前PDF加载完成；历史版本、比对和未保存文档不可写');
    if(PDFV.cur.id!==p.docId||(PDFV.ver||1)!==p.documentVersion)throw error('DOCUMENT_MISMATCH','指定ID/版本不是当前打开的文档');
    if(p.page>PDFV.doc.numPages||!PDFV.pages[p.page])throw error('INVALID_PAGE','指定页尚未加载或不存在');
    const docId=PDFV.cur.id,ver=PDFV.ver||1;
    const id='pm-'+(crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+'-'+Math.random().toString(36).slice(2));
    const annot={id,page:p.page,rects:p.rects,text:p.text,note:p.note,author:p.author||PDFV.author,time:pdNow()};
    PDFV.annots.push(annot);PDFV.activeId=id;
    if(PDFV.saveTimer){clearTimeout(PDFV.saveTimer);PDFV.saveTimer=0;}
    pdDrawAllAnnots();
    try{await pdSaveNow({strict:true});}catch(e){
      // Never retry an unknown write. Keep annotation visible for manual checking.
      if(e.code==='SAVE_FAILED'&&PDFV.cur?.id===docId&&(PDFV.ver||1)===ver){PDFV.annots=PDFV.annots.filter(a=>a.id!==id);pdDrawAllAnnots();}
      e.annotationId=id;throw e;
    }
    if(PDFV.cur?.id===docId&&(PDFV.ver||1)===ver){pdPushHist({type:'add',a:annot});if(PDFV.side)pdRenderSide();}
    return {annotationId:id,docId,documentVersion:ver,page:p.page,saved:true};
  }
  window.addEventListener('message',event=>{
    if(event.data?.channel!==channel||!trust(event))return;
    if(consumeSaveResult(event))return;
    const data=event.data;
    if(data.type==='registerParent'){
      if(event.source!==window.parent||window.parent===window||data.version!==protocolVersion||!/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId||''))return;
      if(savePacket&&savePacket.origin!==event.origin)return;
      parentOrigin=event.origin;
      event.source.postMessage({channel,version:protocolVersion,type:'result',requestId:data.requestId,action:'registerParent',success:true,data:{registered:true,savePdf:true}},event.origin);return;
    }
    const reply=result=>{try{event.source.postMessage({channel,version:protocolVersion,type:'result',requestId:data.requestId,action:data.type,...result},event.origin);}catch{}};
    let payload;try{payload=validated(data);}catch(e){reply({success:false,error:{code:e.code||'INVALID_MESSAGE',message:e.message}});return;}
    if(data.type==='getStatus'){reply({success:true,data:status()});return;}
    const fingerprint=JSON.stringify([data.type,payload]);
    const key=event.origin+'\n'+data.requestId,old=entries.get(key);
    if(old){if(old.source!==event.source||old.fingerprint!==fingerprint){reply({success:false,error:{code:'REQUEST_ID_CONFLICT',message:'requestId已用于不同消息'}});return;}old.promise.then(reply);return;}
    if(entries.size>=500){reply({success:false,error:{code:'REQUEST_LIMIT',message:'本页已处理500次批注请求，请核对后重新打开页面'}});return;}
    // Freeze current document before queuing; changed state is rejected before write.
    const execute=async()=>{try{return {success:true,data:await add(payload)}}catch(e){return {success:false,error:{code:e.code||'INTERNAL_ERROR',message:e.message,annotationId:e.annotationId||null}}}};
    const promise=serial.then(execute,execute);serial=promise.then(()=>{},()=>{});
    entries.set(key,{source:event.source,fingerprint,promise});promise.then(reply);
  });
})();
