/* Explicit postMessage API for the current PDF. No URL loading, eval or auth access. */
(function(){
  'use strict';
  const channel='platform.pdf',protocolVersion=1;
  const entries=new Map(),aiTimes=new Map();let serial=Promise.resolve();
  const aiBatches=new Map();
  function aiBatchKey(origin,batchId,seq){return JSON.stringify([origin,batchId,seq]);}
  function getAiBatch(event,parsed,receipt){
    const batchId=parsed.batchId||'auto-'+receipt.seq+'-'+receipt.version;
    const key=aiBatchKey(event.origin,batchId,receipt.seq);let job=aiBatches.get(key);
    if(!job){
      if(aiBatches.size>=100)throw error('BATCH_LIMIT','本页批次过多，请核对后重新打开');
      job={batchId,key,id:receipt.id,seq:receipt.seq,doc:receipt.doc,base:receipt.version,externalVersionId:receipt.externalVersionId,requestId:'aib-'+pdAiStableToken(key),operator:parsed.annotations[0]?.author,added:0,pending:0,errors:new Map(),explicit:!!parsed.batchId,closed:false,result:null,timer:null,waiting:[],source:event.source,origin:event.origin};aiBatches.set(key,job);
    }
    if(job.source!==event.source||(job.base!==receipt.version&&!(receipt.version===1&&job.base===2))||job.externalVersionId!==receipt.externalVersionId||(job.id&&receipt.id&&job.id!==receipt.id))throw error('BATCH_CONFLICT','此批次已绑定另一文档或版本');
    if(job.closed)throw error('BATCH_CLOSED','此批次已结束，新增批注请使用新的batchId');
    return job;
  }
  function waitAiBatch(job){if(job.final)return Promise.resolve(job.final);return new Promise(resolve=>job.waiting.push(resolve));}
  function finishAiBatch(job,result){job.final=result;for(const done of job.waiting.splice(0))done(result);}
  function notifyAiBatch(job,result){try{job.source.postMessage({channel,version:protocolVersion,type:'aiAnnotationsSaved',payload:{batchId:job.batchId,...result}},job.origin);}catch{}}
  function flushAiBatch(job){
    clearTimeout(job.timer);job.timer=null;
    if(job.pending)return waitAiBatch(job);
    if(job.final)return Promise.resolve(job.final);
    if(job.errors.size){const result={success:false,error:{code:'BATCH_INCOMPLETE',message:'部分AI批注未处理或保存成功；成功项保留，请重试失败的原消息，不会重复生成版本'},data:{batchId:job.batchId,saved:false,localSaved:false,added:job.added}};finishAiBatch(job,result);notifyAiBatch(job,result);return Promise.resolve(result);}
    job.closed=true;
    const same=PDFV.openSeq===job.seq&&PDFV.cur?.id===job.id&&(PDFV.ver||1)===job.base&&PDFV.externalVersionId===job.externalVersionId;
    const result=same?{success:true,data:{batchId:job.batchId,applied:true,added:job.added,saved:!!job.localSaved,localSaved:!!job.localSaved,parentSaved:!!job.parentSaved,savePending:false,versionCreated:false,currentVersion:job.base,version:job.base,documentType:PDFV.kind||'pdf'}}:{success:false,error:{code:'DOCUMENT_CHANGED',message:'批次期间文档或版本已切换，未保存或创建版本'},data:{saved:false,versionCreated:false}};
    finishAiBatch(job,result);notifyAiBatch(job,result);return Promise.resolve(result);
  }
  function scheduleAiBatch(job){if(job.pending||job.closed)return;if(job.explicit&&!job.ended)return;clearTimeout(job.timer);job.timer=setTimeout(()=>flushAiBatch(job),job.explicit?0:1200);}

  let parentOrigin='',parentMessageOrigin='',savePacket=null,saveWait=null,savePreparing=false;
  function consumeSaveResult(event){
    const data=event.data;
    if(data?.type!=='savePdfResult')return false;
    if(!savePacket||!trust(event)||event.source!==window.parent||event.origin!==savePacket.origin||data.version!==protocolVersion||data.requestId!==savePacket.requestId)return true;
    if(typeof data.success!=='boolean')return true;
    if(data.success&&data.data?.saved!==true)return true;
    if(data.success&&savePacket.saveMode&&((data.data?.saveMode!==undefined&&data.data.saveMode!==savePacket.saveMode)||(data.data?.documentVersion!==undefined&&data.data.documentVersion!==savePacket.documentVersion)))return true;
    if(!saveWait)return true;
    clearTimeout(saveWait.timer);const waiter=saveWait;saveWait=null;
    if(data.success){savePacket=null;waiter.resolve(data.data);}else{if(!['PARENT_SAVE_UNKNOWN','SAVE_UNKNOWN'].includes(data.error?.code))savePacket=null;waiter.reject(error(data.error?.code||'PARENT_SAVE_FAILED',data.error?.message||'父网页未保存PDF'));}
    return true;
  }
  async function saveToParent(snapshot=null,saveInfo=null){
    if(window.parent===window)throw error('NO_PARENT','当前页面未嵌入父网页，无法传递保存');
    if(!parentOrigin)throw error('PARENT_NOT_READY','父网页尚未注册保存接收器，请先接入父网页接收保存代码');
    if(saveWait||savePreparing)throw error('SAVE_PENDING','正在等待文件准备或父网页保存结果，请勿重复点击');
    const docId=PDFV.cur?.id,documentVersion=PDFV.ver||1;
    if(savePacket&&(savePacket.docId!==docId||savePacket.documentVersion!==documentVersion))throw error('SAVE_UNKNOWN','上次文件保存结果未确认，请先在父网页核对，不能发送另一份文档');
    if(saveInfo?.saveMode==='current'&&PDFV.externalVersionId!==saveInfo.externalVersionId)throw error('DOCUMENT_CHANGED','外部当前版本已变化，未发送覆盖保存');
    if(savePacket&&snapshot)throw error('SAVE_UNKNOWN','上次父容器保存未确认，请先重试原文件；最新批注已保留，未用旧文件冒充保存');
    if(savePacket&&saveInfo&&savePacket.saveMode!==saveInfo.saveMode)throw error('SAVE_UNKNOWN','上次保存未确认，不能切换保存方式');
    if(!savePacket){
      const prepare=async()=>{if(PDFV.cur?.id!==docId||(PDFV.ver||1)!==documentVersion)throw error('DOCUMENT_CHANGED','文档已切换，取消保存');const word=PDFV.kind==='docx';return word?pdCurrentWordFile(snapshot):pdCurrentPdfFile(snapshot);};
      savePreparing=true;let file;
      try{const queued=serial.then(prepare,prepare);serial=queued.then(()=>{},()=>{});file=await queued;}finally{savePreparing=false;}
      if(savePacket||saveWait)throw error('SAVE_PENDING','已有保存请求，请勿重复发送');
      savePacket={...file,...(saveInfo||{saveMode:'newVersion',previousVersion:snapshot?.base_version||documentVersion-1,currentVersion:documentVersion,externalVersionId:PDFV.externalVersionId||null,operator:PDFV.author,savedAt:new Date().toISOString()}),origin:parentOrigin,requestId:crypto.randomUUID()};
    }
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{saveWait=null;reject(error('SAVE_UNKNOWN','父网页保存回执超时，结果未知；请核对父网页。再次点击仅重发同一份文件和请求编号，不生成重复文件。'));},60000);
      saveWait={resolve,reject,timer};
      const {origin,requestId,...payload}=savePacket;
      try{window.parent.postMessage({channel,version:protocolVersion,type:'savePdf',requestId,payload},origin);}catch(e){clearTimeout(timer);saveWait=null;savePacket=null;reject(error('SEND_FAILED','无法向父网页传递PDF：'+e.message));}
    });
  }
  function parentTargetOrigin(){
    if(window.parent===window)return '';
    if(parentMessageOrigin&&allowedOrigin(parentMessageOrigin))return parentMessageOrigin;
    if(parentOrigin&&allowedOrigin(parentOrigin))return parentOrigin;
    try{const origins=new URLSearchParams(location.search).getAll('postMessageOrigin').filter(allowedOrigin);return origins.length===1?origins[0]:'';}catch{return '';}
  }
  function selectVersion(version){
    const target=parentTargetOrigin();
    if(!target)throw error('PARENT_NOT_READY','父网页尚未发送消息且未配置唯一的postMessageOrigin，无法回传版本选择');
    const payload={versionId:version.id,label:version.label,docId:typeof PDFV!=='undefined'&&PDFV.cur?PDFV.cur.id||null:null,selectedAt:new Date().toISOString()};
    if(version.createdAt)payload.createdAt=version.createdAt;
    if(version.operator)payload.operator=version.operator;
    if(version.role)payload.role=version.role;
    window.parent.postMessage({channel,version:protocolVersion,type:'versionSelected',payload},target);
    return true;
  }
  const userRequests=new Map();
  let userQueryInFlight=null;
  function getCurrentUser(){
    if(userQueryInFlight)return userQueryInFlight;
    userQueryInFlight=queryCurrentUser().finally(()=>{userQueryInFlight=null;});return userQueryInFlight;
  }
  function queryCurrentUser(){
    if(window.parent===window)return Promise.reject(error('NO_PARENT','当前页面未嵌入父容器'));
    const origin=parentTargetOrigin();if(!origin)return Promise.reject(error('PARENT_NOT_READY','请配置postMessageOrigin或由父容器先发送registerParent'));
    if(userRequests.size>=20)return Promise.reject(error('USER_QUERY_BUSY','人员查询过多，请等待当前请求完成'));
    const requestId=crypto.randomUUID();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{userRequests.delete(requestId);reject(error('USER_QUERY_TIMEOUT','父容器当前登录用户查询超时，评注草稿已保留，请重试'));},10000);
      userRequests.set(requestId,{origin,resolve,reject,timer});
      try{window.parent.postMessage({channel,version:protocolVersion,type:'getCurrentUser',requestId,payload:{purpose:'manualAnnotation',documentType:PDFV.kind||'pdf'}},origin);}catch(e){clearTimeout(timer);userRequests.delete(requestId);reject(error('USER_QUERY_SEND_FAILED','无法向父容器查询登录用户'));}
    });
  }
  function consumeCurrentUser(event){
    const data=event.data;if(data?.type!=='currentUserResult')return false;
    const pending=userRequests.get(data.requestId);
    if(!pending||event.source!==window.parent||event.origin!==pending.origin||data.version!==protocolVersion||typeof data.success!=='boolean')return true;
    let user,problem;
    if(!data.success)problem=error('USER_QUERY_FAILED',typeof data.error?.message==='string'?data.error.message.slice(0,300):'父容器未能取得当前登录用户');
    else {const name=data.data?.user?.name;if(typeof name!=='string'||!name.trim()||name.length>100||/[\x00-\x1f\x7f]/.test(name))problem=error('INVALID_CURRENT_USER','父容器必须返回有效的data.user.name（1–100字符）');else user={name:name.trim()};}
    clearTimeout(pending.timer);userRequests.delete(data.requestId);if(problem)pending.reject(problem);else pending.resolve(user);return true;
  }
  window.PDFMessageBridge={getCurrentUser,saveToParent,selectVersion,notifySaved:payload=>{const origin=parentTargetOrigin();if(origin)window.parent.postMessage({channel,version:protocolVersion,type:'documentSaved',payload},origin);},canSave:()=>window.parent!==window&&!!parentOrigin,retryPending:()=>!!savePacket||!!saveWait||savePreparing};
  const error=(code,message)=>Object.assign(Error(message),{code});
  function allowedOrigin(raw){try{const u=new URL(raw);return ['http:','https:'].includes(u.protocol)&&u.origin===raw&&!u.username&&!u.password;}catch{return false;}}
  function trust(event){
    if(!event.source||!allowedOrigin(event.origin))return false;
    const related=(window.parent!==window&&event.source===window.parent)||(window.opener&&event.source===window.opener);
    if(!related)return false;
    const params=new URLSearchParams(location.search),origins=params.getAll('postMessageOrigin').filter(allowedOrigin);
    return event.origin===location.origin||origins.includes(event.origin);
  }
  function ready(){return !!(document.querySelector('.pd-root')&&PDFV.cur?.id&&(PDFV.kind==='docx'?PDFV.docxModel:PDFV.doc)&&!PDFV.annotsLoadError&&!PDFV.rendering&&!PDFV.remoteLoading&&!PDFV.unsaved&&!PDFV.readonly&&!PDFV.cmp&&!PDFV.revisionBusy&&!PDFV.aiStorageBusy);}
  function status(){return {ready:ready(),docId:PDFV.cur?.id||null,documentVersion:PDFV.ver||null,pages:PDFV.kind==='docx'?(PDFV.docxModel?1:0):PDFV.doc?.numPages||0,readonly:!!PDFV.readonly,rendering:!!PDFV.rendering,documentType:PDFV.kind||'pdf',annotationCount:PDFV.kind==='docx'?(PDFV.docxComments||[]).length:PDFV.annots.filter(a=>!a.draft).length,coordinateSystem:'normalized',coordinateOrigin:'top-left',capabilities:{currentUserQuery:true,manualAnnotationRequiresParentUser:true,addAiAnnotations:true,wordAnnotations:true,annotationTime:true,annotationRole:true,autoSaveLocalVersion:false,aiBatchSave:false,aiAnnotationsApplyOnly:false,aiSameVersionAutoSave:true,aiInitialVersion:2,aiBatchIdleMs:1200,completeAiAnnotations:true}};}
  function validated(data){
    if(!data||typeof data!=='object'||Array.isArray(data))throw error('INVALID_MESSAGE','消息必须为对象');
    if(data.version!==protocolVersion)throw error('UNSUPPORTED_VERSION','消息协议版本必须为1');
    if(!/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId||''))throw error('INVALID_REQUEST_ID','requestId必须为1–96位字母数字下划线或连字符');
    if(data.type==='getStatus')return {};
    if(!['addAnnotation','updateAnnotation'].includes(data.type))throw error('UNKNOWN_TYPE','不支持此消息类型');
    const p=data.payload;
    if(!p||typeof p!=='object'||Array.isArray(p))throw error('INVALID_PAYLOAD','缺少批注参数');
    if(p.docId!==undefined&&(typeof p.docId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(p.docId)))throw error('INVALID_DOCUMENT','提供docId时必须为有效内部文档标识');
    if(p.documentVersion!==undefined&&(!Number.isSafeInteger(p.documentVersion)||p.documentVersion<1))throw error('INVALID_DOCUMENT_VERSION','提供documentVersion时必须为正整数');
    if(data.type==='updateAnnotation'&&(typeof p.annotationId!=='string'||!p.annotationId||p.annotationId.length>160||/[\x00-\x1f]/.test(p.annotationId)))throw error('INVALID_ANNOTATION','修改批注必须提供annotationId');
    if(PDFV.kind==='docx'){
      if(data.type==='addAnnotation'){const a=validatedAiAnnotations({...data,type:'addAiAnnotations',payload:{...p,annotations:[p]}}).annotations[0];return {...a,docId:p.docId,documentVersion:p.documentVersion};}
      if(typeof p.note!=='string'||!p.note.trim()||p.note.length>10000)throw error('INVALID_NOTE','批注内容不能为空且不超过10000字符');
      if(p.author!==undefined&&(typeof p.author!=='string'||!p.author.trim()||p.author.length>100))throw error('INVALID_AUTHOR','作者信息无效');
      return {docId:p.docId,documentVersion:p.documentVersion,annotationId:p.annotationId,note:p.note,author:p.author};
    }
    if((data.type==='addAnnotation'||p.page!==undefined)&&(!Number.isSafeInteger(p.page)||p.page<1))throw error('INVALID_PAGE','page从1开始');
    if(typeof p.note!=='string'||!p.note.trim()||p.note.length>10000)throw error('INVALID_NOTE','批注内容非空，长度不超过10000字符');
    if(p.text!==undefined&&(typeof p.text!=='string'||p.text.length>10000))throw error('INVALID_TEXT','引用原文长度不超过10000字符');
    if(p.author!==undefined&&(typeof p.author!=='string'||!p.author.trim()||p.author.length>100))throw error('INVALID_AUTHOR','作者名称长度为1–100字符');
    if(data.type==='addAnnotation'||p.rects!==undefined){
      if(!Array.isArray(p.rects)||!p.rects.length||p.rects.length>200)throw error('INVALID_RECTS','rects应有1–200个区域');
      for(const r of p.rects)if(!r||['x','y','w','h'].some(k=>typeof r[k]!=='number'||!Number.isFinite(r[k]))||r.x<0||r.y<0||r.w<=0||r.h<=0||r.x+r.w>1+1e-9||r.y+r.h>1+1e-9)throw error('INVALID_RECTS','区域使用页内0–1归一化坐标，不可越界');
    }
    return {docId:p.docId,documentVersion:p.documentVersion,annotationId:p.annotationId,page:p.page,note:p.note,text:p.text,author:p.author,rects:p.rects?.map(({x,y,w,h})=>({x,y,w,h}))};
  }
  function bindCurrent(p){
    if(!ready())throw error('NOT_READY','请等待当前PDF加载完成；保存中、历史版本或比对不可写');
    const docId=PDFV.cur.id,documentVersion=PDFV.ver||1;
    if((p.docId!==undefined&&p.docId!==docId)||(p.documentVersion!==undefined&&p.documentVersion!==documentVersion))throw error('DOCUMENT_MISMATCH','指定ID/版本不是当前打开的文档');
    return {...p,docId,documentVersion,openSeq:PDFV.openSeq,document:PDFV.doc};
  }
  function checkCurrent(p){
    if(PDFV.cur?.id!==p.docId||(PDFV.ver||1)!==p.documentVersion||PDFV.openSeq!==p.openSeq||PDFV.doc!==p.document)throw error('DOCUMENT_CHANGED','消息接收后文档已切换或重新加载，未修改另一份文档');
    if(!ready())throw error('NOT_READY','当前PDF不可写，请等待加载或保存完成');
  }
  async function update(p){
    checkCurrent(p);
    if(PDFV.kind==='docx'){const a=PDFV.docxComments.find(c=>c.id===p.annotationId);if(!a)throw error('ANNOTATION_NOT_FOUND','未找到当前Word批注');a.text=p.note;a.at=pdNow();if(p.author)a.author=p.author;pdRenderDocxAgain();pdSaveDocxEdits();return {annotationId:a.id,docId:p.docId,documentVersion:p.documentVersion,updated:true,saved:false,documentType:'docx'};}
    const matches=PDFV.annots.filter(a=>a.id===p.annotationId&&!a.draft);
    if(matches.length!==1)throw error('ANNOTATION_NOT_FOUND','当前文档未找到唯一的可修改批注，不按文本猜测或新增');
    const a=matches[0],before=JSON.parse(JSON.stringify(a));
    const page=p.page??a.page;
    if(page>PDFV.doc.numPages||!PDFV.pages[page])throw error('INVALID_PAGE','指定页尚未加载或不存在');
    Object.assign(a,{note:p.note,page,time:pdNow()});
    if(p.rects!==undefined)a.rects=p.rects;if(p.text!==undefined)a.text=p.text;if(p.author!==undefined)a.author=p.author;
    PDFV.activeId=a.id;pdPushHist({type:'update',a:before});pdDrawAllAnnots();pdScheduleSave();if(PDFV.side)pdRenderSide();
    return {annotationId:a.id,docId:p.docId,documentVersion:p.documentVersion,page,updated:true,saved:false,draft:true};
  }
  async function add(p){
    checkCurrent(p);
    if(PDFV.kind==='docx'){const result=await pdApplyAiWordAnnotations([p],{requestId:'pm-'+crypto.randomUUID()});pdSaveDocxEdits();return {...result,annotationId:result.annotations[0].annotationId,documentVersion:p.documentVersion};}
    if(p.page>PDFV.doc.numPages||!PDFV.pages[p.page])throw error('INVALID_PAGE','指定页尚未加载或不存在');
    const docId=PDFV.cur.id,ver=PDFV.ver||1;
    const id='pm-'+(crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+'-'+Math.random().toString(36).slice(2));
    const annot={id,page:p.page,rects:p.rects,text:p.text||'',note:p.note,author:p.author||PDFV.author,time:pdNow()};
    PDFV.annots.push(annot);PDFV.activeId=id;
    if(PDFV.saveTimer){clearTimeout(PDFV.saveTimer);PDFV.saveTimer=0;}
    pdDrawAllAnnots();
    pdScheduleSave();
    if(PDFV.cur?.id===docId&&(PDFV.ver||1)===ver){pdPushHist({type:'add',a:annot});if(PDFV.side)pdRenderSide();}
    return {annotationId:id,docId,documentVersion:ver,page:p.page,saved:false,draft:true};
  }
  function validatedVersions(data){
    if(!data||typeof data!=='object'||Array.isArray(data))throw error('INVALID_MESSAGE','消息必须为对象');
    if(data.version!==protocolVersion)throw error('UNSUPPORTED_VERSION','消息协议版本必须为1');
    const p=data.payload;
    if(!p||typeof p!=='object'||Array.isArray(p))throw error('INVALID_PAYLOAD','缺少版本列表参数');
    if(!Array.isArray(p.versions))throw error('INVALID_VERSIONS','payload.versions必须为数组');
    if(p.versions.length>200)throw error('VERSION_LIMIT','版本列表不能超过200项');
    const seen=new Set(),versions=[];
    for(const it of p.versions){
      if(!it||typeof it!=='object'||Array.isArray(it))throw error('INVALID_VERSION','每个版本必须为对象');
      const id=it.id;
      const idOk=(typeof id==='string'&&id.trim().length>0&&id.length<=128&&!/[\x00-\x1f]/.test(id))||(Number.isSafeInteger(id)&&id>=0);
      if(!idOk)throw error('INVALID_VERSION_ID','版本id必须为非空字符串（1–128字符）或非负整数');
      const key=String(id);
      if(seen.has(key))throw error('DUPLICATE_VERSION_ID','版本id不能重复');
      seen.add(key);
      if(typeof it.label!=='string'||!it.label.trim()||it.label.length>200||/[\x00-\x1f\x7f]/.test(it.label))throw error('INVALID_VERSION_LABEL','版本label必须为非空字符串（1–200字符）');
      const metaObj=it.meta&&typeof it.meta==='object'&&!Array.isArray(it.meta)?it.meta:{};
      const pickMeta=keys=>{for(const src of [it,metaObj])for(const k of keys)if(src[k]!==undefined&&src[k]!==null)return src[k];return undefined;};
      let rawTime=pickMeta(['createdAt','created_at','createdTime','created_time','time','at']);
      let rawOperator=pickMeta(['operator','operatorName','createdBy','created_by','creator','author','person','personName','userName']);
      let rawRole=pickMeta(['role','operatorRole','personRole','actionLabel','stepName','versionRole']);
      if(rawOperator&&typeof rawOperator==='object'&&!Array.isArray(rawOperator)){
        const c=rawOperator;rawOperator=c.name??c.operator??c.userName??c.displayName;
        if(rawRole===undefined)rawRole=c.role??c.actionLabel;
        if(rawTime===undefined)rawTime=c.createdAt??c.created_at??c.time;
      }
      const cleanTime=raw=>{
        if(raw===undefined||raw===null)return '';
        if(typeof raw==='number'&&Number.isFinite(raw)&&raw>0){const d=new Date(raw);if(isNaN(d.getTime()))throw error('INVALID_VERSION_TIME','版本创建时间无效');return d.toISOString();}
        if(typeof raw!=='string')throw error('INVALID_VERSION_TIME','版本创建时间必须为字符串或毫秒时间戳');
        const v=raw.trim();if(!v)return '';
        if(v.length>64||/[\x00-\x1f\x7f]/.test(v))throw error('INVALID_VERSION_TIME','版本创建时间长度不超过64字符且不能包含控制字符');
        return v;
      };
      const cleanMeta=(raw,name,max)=>{if(raw===undefined||raw===null)return '';if(typeof raw!=='string')throw error('INVALID_VERSION_META',name+'必须为字符串');const v=raw.trim();if(v.length>max||/[\x00-\x1f\x7f]/.test(v))throw error('INVALID_VERSION_META',name+'长度不超过'+max+'字符且不能包含控制字符');return v;};
      const createdAt=cleanTime(rawTime),operator=cleanMeta(rawOperator,'人员信息',80),role=cleanMeta(rawRole,'角色信息',40);
      const version={id,label:it.label.trim()};
      if(Number.isSafeInteger(it.versionNumber)&&it.versionNumber>=1)version.versionNumber=it.versionNumber;
      if(createdAt)version.createdAt=createdAt;
      if(operator)version.operator=operator;
      if(role)version.role=role;
      versions.push(version);
    }
    let currentId=p.currentId;
    if(currentId!==undefined&&currentId!==null){
      const ok=(typeof currentId==='string'&&currentId.trim().length>0)||(Number.isSafeInteger(currentId)&&currentId>=0);
      if(!ok||!seen.has(String(currentId)))throw error('INVALID_CURRENT_VERSION','currentId必须匹配版本列表中的一个id');
    }else currentId=undefined;
    if(p.historyView!==undefined&&typeof p.historyView!=='boolean')throw error('INVALID_HISTORY_VIEW','historyView必须为布尔值');
    return {versions,currentId,historyView:p.historyView};
  }
  function aiTime(raw){
    if(raw===undefined)return undefined;
    if(typeof raw==='number'&&Number.isFinite(raw)&&raw>0){const d=new Date(raw);if(Number.isFinite(d.getTime()))return d.toISOString();}
    if(typeof raw==='string'&&raw.length<=64&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)&&Number.isFinite(Date.parse(raw)))return new Date(raw).toISOString();
    throw error('INVALID_TIME','time使用带时区的ISO时间或毫秒时间戳');
  }
  function aiRole(raw){if(raw===undefined)return undefined;if(typeof raw!=='string'||!raw.trim()||raw.length>40||/[\x00-\x1f]/.test(raw))throw error('INVALID_ROLE','role为1–40字符的角色名称');return raw.trim();}
  function validatedAiAnnotations(data){
    if(!data||typeof data!=='object'||Array.isArray(data))throw error('INVALID_MESSAGE','消息必须为对象');
    if(data.version!==protocolVersion)throw error('UNSUPPORTED_VERSION','消息协议版本必须为1');
    if(!/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId||''))throw error('INVALID_REQUEST_ID','requestId必须为1–96位字母数字下划线或连字符');
    const p=data.payload;
    if(!p||typeof p!=='object'||Array.isArray(p))throw error('INVALID_PAYLOAD','缺少AI批注参数');
    if(p.docId!==undefined&&(typeof p.docId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(p.docId)))throw error('INVALID_DOCUMENT','提供docId时必须为有效内部文档标识');
    if(p.documentVersion!==undefined&&(!Number.isSafeInteger(p.documentVersion)||p.documentVersion<1))throw error('INVALID_DOCUMENT_VERSION','提供documentVersion时必须为正整数');
    if(p.coordinateSystem!==undefined&&p.coordinateSystem!=='normalized')throw error('INVALID_COORDINATE_SYSTEM','coordinateSystem只支持normalized：显示页面左上角为原点的0–1坐标');
    if(p.author!==undefined&&(typeof p.author!=='string'||!p.author.trim()||p.author.length>100))throw error('INVALID_AUTHOR','作者名称长度为1–100字符');
    const defaultTime=aiTime(p.time),defaultRole=aiRole(p.role)||'AI 审阅';
    if(!Array.isArray(p.annotations)||!p.annotations.length||p.annotations.length>200)throw error('INVALID_ANNOTATIONS','payload.annotations必须为1–200条批注');
    const defaultAuthor=(p.author&&p.author.trim())||'AI 助手',annotations=[];
    for(const it of p.annotations){
      if(!it||typeof it!=='object'||Array.isArray(it))throw error('INVALID_ANNOTATION','每条AI批注必须为对象');
      const word=PDFV.kind==='docx';
      if(!word&&(!Number.isSafeInteger(it.page)||it.page<1))throw error('INVALID_PAGE','page从1开始');
      if(typeof it.note!=='string'||!it.note.trim()||it.note.length>10000)throw error('INVALID_NOTE','AI批注内容非空，长度不超过10000字符');
      if(it.text!==undefined&&(typeof it.text!=='string'||it.text.length>10000))throw error('INVALID_TEXT','引用原文长度不超过10000字符');
      if(it.author!==undefined&&(typeof it.author!=='string'||!it.author.trim()||it.author.length>100))throw error('INVALID_AUTHOR','作者名称长度为1–100字符');
      if(word){
        if(it.rid===undefined&&(!it.text||!it.text.trim()))throw error('INVALID_WORD_ANCHOR','Word批注需提供text或rid/start/end');
        if(it.rid!==undefined&&(!Number.isSafeInteger(it.rid)||it.rid<1||!Number.isSafeInteger(it.start)||!Number.isSafeInteger(it.end)||it.start<0||it.end<=it.start))throw error('INVALID_WORD_ANCHOR','Word锚点rid/start/end无效');
        annotations.push({rid:it.rid,start:it.start,end:it.end,note:it.note,text:it.text||'',author:it.author||defaultAuthor,time:aiTime(it.time)??defaultTime,role:aiRole(it.role)||defaultRole,source:'ai'});continue;
      }
      if(!Array.isArray(it.rects)||!it.rects.length||it.rects.length>200)throw error('INVALID_RECTS','rects应有1–200个区域');
      const rects=it.rects.map(r=>{
        if(!r||['x','y','w','h'].some(k=>typeof r[k]!=='number'||!Number.isFinite(r[k]))||r.x<0||r.y<0||r.w<=0||r.h<=0||r.x+r.w>1+1e-9||r.y+r.h>1+1e-9)throw error('INVALID_RECTS','区域使用页内0–1归一化坐标，不可越界');
        return {x:r.x,y:r.y,w:r.w,h:r.h};
      });
      annotations.push({page:it.page,rects,note:it.note,text:it.text||'',author:(it.author&&it.author.trim())||defaultAuthor,time:aiTime(it.time)??defaultTime,role:aiRole(it.role)||defaultRole,source:'ai'});
    }
    if(p.batchId!==undefined&&(!/^[A-Za-z0-9_-]{1,96}$/.test(p.batchId)))throw error('INVALID_BATCH_ID','batchId必须为1–96位字母数字下划线或连字符');
    return {docId:p.docId,documentVersion:p.documentVersion,annotations,batchId:p.batchId};
  }
  async function waitPdfReady(maxMs=15000){
    const start=Date.now();
    while(true){
      const state=typeof PDFV!=='undefined'?PDFV:null;
      if(state&&ready())return;
      if(state?.cur){
        if(!['pdf','docx'].includes(state.kind))throw error('UNSUPPORTED_DOCUMENT','仅支持PDF和Word（.docx）文档');
        if(state.readonly)throw error('READONLY','当前为只读历史版本，请切回当前版本后再添加AI批注');
        if(state.unsaved)throw error('NOT_READY','当前文档尚未保存正式版本，请先保存版本后再添加AI批注');
        if(state.cmp)throw error('NOT_READY','当前处于版本比对视图，请退出比对后再添加AI批注');
        if(state.annotsLoadError)throw error('NOT_READY',state.annotsLoadError);
      }
      if(Date.now()-start>=maxMs)throw error('NOT_READY','PDF尚未加载完成，无法自动添加AI批注');
      await new Promise(resolve=>setTimeout(resolve,100));
    }
  }
  window.addEventListener('message',event=>{
    if(event.data?.channel!==channel||!trust(event))return;
    if(event.source===window.parent)parentMessageOrigin=event.origin;
    if(consumeCurrentUser(event))return;
    if(consumeSaveResult(event))return;
    const data=event.data;
    if(data.type==='setVersions'){
      const reply=result=>{if(!/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId||''))return;try{event.source.postMessage({channel,version:protocolVersion,type:'result',requestId:data.requestId,action:'setVersions',...result},event.origin);}catch{}};
      let parsed;try{parsed=validatedVersions(data);}catch(e){reply({success:false,error:{code:e.code||'INVALID_MESSAGE',message:e.message}});return;}
      if(typeof pdSetExternalVersions!=='function'){reply({success:false,error:{code:'NOT_READY',message:'PDF版本界面尚未加载'}});return;}
      try{const out=pdSetExternalVersions(parsed.versions,parsed.currentId,parsed.historyView);reply({success:true,data:{accepted:true,...out}});}catch(e){reply({success:false,error:{code:'INTERNAL_ERROR',message:e.message}});}return;
    }
    if(data.type==='registerParent'){
      if(event.source!==window.parent||window.parent===window||data.version!==protocolVersion||!/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId||''))return;
      if(savePacket&&savePacket.origin!==event.origin)return;
      parentOrigin=event.origin;
      event.source.postMessage({channel,version:protocolVersion,type:'result',requestId:data.requestId,action:'registerParent',success:true,data:{registered:true,savePdf:true,saveModes:['current','newVersion'],documentSaved:true,currentUserQuery:true,currentUserQueryTimeoutMs:10000,aiAnnotationsApplyOnly:false,aiSameVersionAutoSave:true}},event.origin);
      if(typeof pdRefreshParentUser==='function')void pdRefreshParentUser();if(typeof pdSyncAiInitialParent==='function')void pdSyncAiInitialParent().catch(e=>pdToast(e.message));return;
    }
    if(data.type==='completeAiAnnotations'){
      const reply=result=>{try{event.source.postMessage({channel,version:protocolVersion,type:'result',requestId:data.requestId,action:data.type,...result},event.origin);}catch{}};
      if(data.version!==protocolVersion||!/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId||'')||!/^[A-Za-z0-9_-]{1,96}$/.test(data.payload?.batchId||'')){reply({success:false,error:{code:'INVALID_MESSAGE',message:'批次结束需要version=1、requestId和payload.batchId'}});return;}
      const job=aiBatches.get(aiBatchKey(event.origin,data.payload.batchId,PDFV.openSeq));
      if(!job||job.source!==event.source){reply({success:false,error:{code:'BATCH_NOT_FOUND',message:'当前文档未收到此批次的AI批注'}});return;}
      job.ended=true;if(!job.pending)flushAiBatch(job).then(reply);else waitAiBatch(job).then(reply);return;
    }
    if(data.type==='addAiAnnotations'){
      const reply=result=>{if(typeof data.requestId!=='string'||!data.requestId)return;try{event.source.postMessage({channel,version:protocolVersion,type:'result',requestId:data.requestId,action:'addAiAnnotations',...result},event.origin);}catch{}};
      let parsed;try{parsed=validatedAiAnnotations(data);}catch(e){
        if(/^[A-Za-z0-9_-]{1,96}$/.test(data.payload?.batchId||'')&&/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId||'')){
          try{const receipt={id:PDFV.cur?.id||null,seq:PDFV.openSeq,doc:PDFV.doc||null,version:PDFV.ver||1,externalVersionId:PDFV.externalVersionId};const job=getAiBatch(event,{batchId:data.payload.batchId,annotations:[]},receipt);job.errors.set(data.requestId,{code:e.code,message:e.message});}catch{}
        }
        reply({success:false,error:{code:e.code||'INVALID_MESSAGE',message:e.message}});return;
      }
      const key=event.origin+'\n'+data.requestId,old=entries.get(key),fingerprint=JSON.stringify([data.type,parsed]);
      if(old){if(old.source!==event.source||old.fingerprint!==fingerprint){reply({success:false,error:{code:'REQUEST_ID_CONFLICT',message:'requestId已用于不同消息'}});return;}old.promise.then(async result=>{
        if(result.success&&result.data.localSaved&&!result.data.parentSaved&&window.PDFMessageBridge.canSave()){
          try{if(PDFV.cur?.id!==old.batch?.id||PDFV.openSeq!==old.batch?.seq)throw error('DOCUMENT_CHANGED','重试对应文档已切换');
            if(typeof pdRetryAiSave==='function'){if(!await pdRetryAiSave())throw error('PARENT_SAVE_UNKNOWN',PDFV.aiSaveError||'父容器保存仍未确认');}
            else if(savePacket)await saveToParent();else throw error('PARENT_SAVE_UNKNOWN','请点击重试保存当前批注');
            result.data.parentSaved=true;delete result.data.parentError;
          }catch(e){result.data.parentSaved=false;result.data.parentError={code:e.code||'PARENT_SAVE_UNKNOWN',message:e.message};}
        }
        if(result.success&&old.batch&&!old.batch.explicit){const final=await (old.batch.final?.success?Promise.resolve(old.batch.final):old.batch.closed?flushAiBatch(old.batch):waitAiBatch(old.batch));reply(final.success?{success:true,data:{...result.data,...final.data}}:final);}else reply(result);
      });return;}
      if(entries.size>=500||(!aiTimes.has(key)&&aiTimes.size>=500)){reply({success:false,error:{code:'REQUEST_LIMIT',message:'本页已处理500次消息，请核对后重新打开页面'}});return;}
      // Freeze the loaded/loading document on receipt: queued AI messages cannot
      // silently attach to a document the user switches to while waiting.
      const receipt={id:PDFV.cur?.id||null,seq:PDFV.openSeq,doc:PDFV.doc||null,version:PDFV.ver||1,externalVersionId:PDFV.externalVersionId,hadDocument:!!(PDFV.cur||PDFV.remoteLoading)};
      let job;try{job=getAiBatch(event,parsed,receipt);}catch(e){reply({success:false,error:{code:e.code,message:e.message}});return;}
      clearTimeout(job.timer);job.timer=null;job.pending++;job.final=null;job.errors.delete(data.requestId);
      if(!aiTimes.has(key))aiTimes.set(key,new Date().toISOString());
      const annotations=parsed.annotations.map(a=>({...a,time:a.time||aiTimes.get(key)}));
      const execute=async()=>{
        try{
          await waitPdfReady();
          if(typeof pdEnsureAiVersion==='function')await pdEnsureAiVersion();
          const docId=PDFV.cur?.id,version=PDFV.ver||1;
          const autoUpgrade=receipt.version===1&&version===2;
          if(!receipt.hadDocument||PDFV.openSeq!==receipt.seq||(receipt.id&&receipt.id!==docId)||(receipt.doc&&receipt.doc!==PDFV.doc)||(!autoUpgrade&&version!==receipt.version)||PDFV.externalVersionId!==receipt.externalVersionId)throw error('DOCUMENT_CHANGED','AI消息接收后文档或版本已切换，请重新核对当前文档');
          if((parsed.docId!==undefined&&parsed.docId!==docId)||(parsed.documentVersion!==undefined&&parsed.documentVersion!==version))throw error('DOCUMENT_MISMATCH','指定ID/版本不是当前打开的文档');
          if(typeof pdApplyAiAnnotationsAndSave!=='function')throw error('NOT_READY','PDF批注接收功能尚未加载');
          if(!job.id)job.id=docId;if(!job.doc)job.doc=PDFV.doc;job.base=version;
          const result=await pdApplyAiAnnotationsAndSave(annotations,{requestId:data.requestId});
          const saved=typeof pdPersistAiCurrent==='function'?await pdPersistAiCurrent('ai-'+pdAiStableToken(data.requestId)).catch(e=>{throw error('SAVE_FAILED',e.message);}):null;
          return {success:true,data:{...result,...(saved||{}),applied:true,parentSaveInfo:{saveMode:'current',previousVersion:version,currentVersion:version,externalVersionId:PDFV.externalVersionId||null,operator:parsed.annotations[0]?.author||'AI 助手',savedAt:new Date().toISOString(),reason:'aiAnnotation',versionKey:'ai-review-v2'},snapshot:PDFV.kind==='docx'?{annots:JSON.parse(JSON.stringify(PDFV.docxComments||[])),docx_edits:JSON.parse(JSON.stringify(PDFV.docxEdits||{})),docx_ins:JSON.parse(JSON.stringify(PDFV.docxIns||{}))}:typeof pdRevisionPayload==='function'?pdRevisionPayload('ai-parent-'+pdAiStableToken(data.requestId)):null}};
        }catch(e){return {success:false,error:{code:e.code||'INTERNAL_ERROR',message:e.message||'AI批注自动保存失败'}};}
      };
      const promise=serial.then(execute,execute);serial=promise.then(()=>{},()=>{});
      const entry={source:event.source,fingerprint,promise,batch:job};entries.set(key,entry);
      promise.then(async result=>{
        if(result.success&&result.data.localSaved&&window.PDFMessageBridge.canSave()){
          try{const info=result.data.parentSaveInfo;if(typeof pdSyncAiCurrentParent==='function')await pdSyncAiCurrentParent(result.data.snapshot,info);else{if(typeof pdSyncAiInitialParent==='function')await pdSyncAiInitialParent();await saveToParent(result.data.snapshot,info);}result.data.parentSaved=true;}catch(e){result.data.parentSaved=false;result.data.parentError={code:e.code||'PARENT_SAVE_UNKNOWN',message:e.message};}
        }
        if(result.success&&PDFV.cur?.id===job.id&&PDFV.openSeq===job.seq)job.externalVersionId=PDFV.externalVersionId;
        delete result.data?.snapshot;delete result.data?.parentSaveInfo;
        job.pending--;if(result.success){job.added+=result.data.added;job.localSaved=!!result.data.localSaved;job.parentSaved=!!result.data.parentSaved;result.data={...result.data,batchId:job.batchId,savePending:false,versionCreated:false,applied:true};}else job.errors.set(data.requestId,result.error);
        if(!result.success&&['SAVE_UNKNOWN','SAVE_FAILED','NOT_READY','READONLY','PENDING_VERSION','DRAFT_PENDING','DOCUMENT_CHANGED'].includes(result.error?.code)&&entries.get(key)===entry)entries.delete(key);
        if(job.explicit||!result.success)reply(result);else waitAiBatch(job).then(final=>reply(final.success?{success:true,data:{...result.data,...final.data}}:final));scheduleAiBatch(job);
      });
      return;
    }
    const reply=result=>{try{event.source.postMessage({channel,version:protocolVersion,type:'result',requestId:data.requestId,action:data.type,...result},event.origin);}catch{}};
    let payload;try{payload=validated(data);}catch(e){reply({success:false,error:{code:e.code||'INVALID_MESSAGE',message:e.message}});return;}
    if(data.type==='getStatus'){reply({success:true,data:status()});return;}
    const fingerprint=JSON.stringify([data.type,payload]);
    const key=event.origin+'\n'+data.requestId,old=entries.get(key);
    if(old){if(old.source!==event.source||old.fingerprint!==fingerprint){reply({success:false,error:{code:'REQUEST_ID_CONFLICT',message:'requestId已用于不同消息'}});return;}old.promise.then(reply);return;}
    if(entries.size>=500){reply({success:false,error:{code:'REQUEST_LIMIT',message:'本页已处理500次批注请求，请核对后重新打开页面'}});return;}
    // Freeze the document on receipt, not when a queued mutation eventually runs.
    let bound;try{bound=bindCurrent(payload);}catch(e){reply({success:false,error:{code:e.code||'NOT_READY',message:e.message}});return;}
    const execute=async()=>{try{return {success:true,data:await (data.type==='updateAnnotation'?update(bound):add(bound))}}catch(e){return {success:false,error:{code:e.code||'INTERNAL_ERROR',message:e.message,annotationId:e.annotationId||null}}}};
    const promise=serial.then(execute,execute);serial=promise.then(()=>{},()=>{});
    entries.set(key,{source:event.source,fingerprint,promise});promise.then(reply);
  });
})();
