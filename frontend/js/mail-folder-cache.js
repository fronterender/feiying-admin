/* Background folder snapshots. UI execute is read-only; only this scheduler scans. */
const ML_FOLDER_CACHE_INTERVAL=10*60*1000;
let ML_FOLDER_CACHE_TIMER=null,ML_FOLDER_CACHE_ACCOUNT='',ML_FOLDER_CACHE_RUNNING=false;
const ML_FOLDER_CACHE_EVENTS=new Map();
const mlFolderCacheIndexKey=account=>JSON.stringify(['mail-folder-cache-index-v1',account]);
const mlFolderCacheRecordKey=(account,id)=>JSON.stringify(['mail-folder-cache-result-v1',account,id]);
const mlFolderCacheHistoryKey=account=>JSON.stringify(['mail-folder-cache-history-v1',account]);
async function mlFolderCacheHistorySave(account,run){
  const key=mlFolderCacheHistoryKey(account),stored=await mlCollectCacheGet(key),rows=Array.isArray(stored)?stored:[];
  await mlCollectCachePut(key,[structuredClone(run),...rows.filter(r=>r.id!==run.id)].slice(0,200));
  window.dispatchEvent(new CustomEvent('mail-folder-cache-history',{detail:{account}}));
}
async function mlFolderCacheHistoryOpen(){
  const account=ML.active;if(!account)return;
  const existing=document.getElementById('ml-folder-cache-history-dialog');if(existing){existing.showModal();return;}
  const dialog=document.createElement('dialog');dialog.id='ml-folder-cache-history-dialog';dialog.className='ml-folder-cache-history-dialog';
  dialog.innerHTML='<div class="ml-folder-cache-history-head"><h2>缓存执行历史</h2><button type="button" class="ml-btn" data-close>关闭</button></div><p>仅显示当前邮箱的实际后台执行记录，最多保留最近200次；关闭窗口不会中断缓存任务。</p><div class="ml-folder-cache-history-body" data-history role="status">正在读取本地历史…</div>';
  document.body.appendChild(dialog);dialog.querySelector('[data-close]').onclick=()=>dialog.close();
  let generation=0;
  const paint=async event=>{if(event&&event.detail?.account!==account)return;const seq=++generation;
    const data=await mlCollectCacheGet(mlFolderCacheHistoryKey(account));if(seq!==generation||!dialog.isConnected||account!==ML.active)return;
    const rows=Array.isArray(data)?data:[],time=n=>n?new Date(n).toLocaleString('zh-CN',{hour12:false}):'—';
    dialog.querySelector('[data-history]').innerHTML=rows.length?'<table><thead><tr><th>开始时间</th><th>触发方式</th><th>处理目录 / 结果</th><th>执行状态</th><th>耗时</th></tr></thead><tbody>'+rows.map(r=>'<tr><td>'+mlEsc(time(r.startedAt))+'</td><td>'+mlEsc(r.trigger)+'</td><td>'+mlEsc((r.folders||[]).map(f=>f.name+'：'+f.status+(Number.isSafeInteger(f.count)?'（'+f.count+'封）':'')).join('\n')||r.message||'等待处理目录')+'</td><td>'+mlEsc(r.finishedAt?r.status:r.status==='执行中'?'执行中（若页面已关闭或刷新，原任务可能已中断）':r.status)+'</td><td>'+mlEsc(r.finishedAt?Math.max(0,Math.round((r.finishedAt-r.startedAt)/1000))+'秒':'—')+'</td></tr>').join('')+'</tbody></table>':'尚无缓存执行历史。开启缓存后，后台检查和新邮件触发的执行记录会显示在这里。';
  };
  const refresh=event=>{void paint(event).catch(e=>{if(dialog.isConnected)dialog.querySelector('[data-history]').textContent='历史读取失败：'+e.message;});};
  window.addEventListener('mail-folder-cache-history',refresh);dialog.addEventListener('close',()=>{generation++;window.removeEventListener('mail-folder-cache-history',refresh);dialog.remove();},{once:true});dialog.showModal();await paint();
}
function mlFolderCacheEnabled(account=ML.active){return localStorage.getItem(JSON.stringify(['mail-folder-cache-enabled-v1',account]))!=='false';}
function mlFolderCacheCheck(account){if(account!==ML.active||ML.demo)throw Error('账号已切换，停止缓存更新');if(!mlFolderCacheEnabled(account))throw Error('缓存已关闭，停止后续缓存更新');}
function mlFolderCacheLog(account,message,status='progress'){
  MLMailCache.log(account,'[后台缓存] '+message,{kind:'folder-cache',status});
  const node=document.getElementById('ml-folder-cache-status');if(node&&account===ML.active){node.textContent=message;node.title=message;}
}
async function mlFolderCacheToggle(enabled){
  localStorage.setItem(JSON.stringify(['mail-folder-cache-enabled-v1',ML.active]),String(!!enabled));
  if(enabled){mlFolderCacheLog(ML.active,'缓存已开启，后台将按配置目录检查；可查看缓存执行历史');mlFolderCacheStart();}else{mlFolderCacheStop();mlFolderCacheLog(ML.active,'缓存已关闭；执行仍只读取已有缓存，不会回退扫描');}
}
function mlFolderCacheStop(){if(ML_FOLDER_CACHE_TIMER)clearInterval(ML_FOLDER_CACHE_TIMER);ML_FOLDER_CACHE_TIMER=null;ML_FOLDER_CACHE_ACCOUNT='';}
function mlFolderCacheStart(){
  const checkbox=document.getElementById('ml-folder-cache-toggle');if(checkbox)checkbox.checked=mlFolderCacheEnabled();
  if(ML.demo||!ML.active||!mlFolderCacheEnabled()){mlFolderCacheStop();return;}
  if(ML_FOLDER_CACHE_TIMER&&ML_FOLDER_CACHE_ACCOUNT===ML.active)return;
  mlFolderCacheStop();const account=ML.active;ML_FOLDER_CACHE_ACCOUNT=account;
  // Catch up according to the persisted last check, not on every UI reconstruction.
  void mlFolderCacheTick(account,false);
  ML_FOLDER_CACHE_TIMER=setInterval(()=>{void mlFolderCacheTick(account,false);},ML_FOLDER_CACHE_INTERVAL);
}
function mlFolderCacheNewMail(account,data){
  if(data.type!=='new-mail'||account!==ML.active||ML.demo||!mlFolderCacheEnabled(account)||!data.folder)return Promise.resolve(false);
  const node=ML.folders.find(f=>f.name===data.folder);if(!node||node.selectable===false)return Promise.resolve(false);
  if(!ML_FOLDER_CACHE_EVENTS.has(account))ML_FOLDER_CACHE_EVENTS.set(account,new Map());
  const queue=ML_FOLDER_CACHE_EVENTS.get(account),old=queue.get(node.name)||{data,waiters:[]};old.data=data;queue.set(node.name,old);
  const promise=new Promise((resolve,reject)=>old.waiters.push({resolve,reject}));
  void mlFolderCacheTick(account,true);return promise;
}
async function mlFolderCacheTick(account,eventsOnly){
  if(ML_FOLDER_CACHE_RUNNING)return;
  if(account!==ML.active||ML.demo||!mlFolderCacheEnabled(account))return;
  if(!navigator.locks?.request){mlFolderCacheLog(account,'浏览器不支持任务锁，缓存未更新','error');return;}
  ML_FOLDER_CACHE_RUNNING=true;
  const history={id:crypto.randomUUID(),startedAt:Date.now(),trigger:eventsOnly?'新邮件':'定时 / 启用检查',status:'执行中',folders:[],message:''};
  const saveHistory=()=>mlFolderCacheHistorySave(account,history).catch(e=>mlFolderCacheLog(account,'历史保存失败：'+e.message,'error'));
  const trackFolder=async(node,work)=>{const row={name:mlFolderLabel(node.name),status:'执行中'};history.folders.push(row);await saveHistory();
    try{const updated=await work();row.status=updated?'缓存已更新':'缓存已复用';const index=await mlCollectCacheGet(mlFolderCacheIndexKey(account)),entry=index?.[node.name],cached=entry?await mlCollectCacheGet(mlFolderCacheRecordKey(account,entry.id)):null;if(Number.isSafeInteger(cached?.count))row.count=cached.count;return updated;}
    catch(e){row.status='失败：'+e.message;throw e;}finally{await saveHistory();}
  };
  try{await navigator.locks.request('platform.mail.collect.'+account,async()=>{
    mlFolderCacheCheck(account);await saveHistory();const updatedFolders=new Set();
    if(!eventsOnly){
      const scheduleKey=JSON.stringify(['mail-folder-cache-schedule-v1',account]),schedule=await mlCollectCacheGet(scheduleKey),due=!schedule?.lastExecutedAt||Date.now()-schedule.lastExecutedAt>=ML_FOLDER_CACHE_INTERVAL;
      const roots=[...new Set(['shipping_sn','lingyun','logistics'].flatMap(p=>mlReadCollectFolderPreference(account,p)||[]))];
      const nodes=due&&roots.length?mlCollectScopes(roots):[];
      if(due){const index=await mlCollectCacheGet(mlFolderCacheIndexKey(account))||{};for(const node of nodes)if(!index[node.name])index[node.name]={id:crypto.randomUUID(),name:node.name,delimiter:node.delimiter||'',selectable:node.selectable!==false,parent:node.parent||''};await mlCollectCachePut(mlFolderCacheIndexKey(account),index);await mlCollectCachePut(scheduleKey,{lastExecutedAt:Date.now(),folders:nodes.map(n=>n.name)});}
      for(const node of nodes){mlFolderCacheCheck(account);if(node.selectable===false)continue;
        try{if(await trackFolder(node,()=>mlFolderCacheUpdate(account,node,false)))updatedFolders.add(node.name);}catch(e){mlFolderCacheLog(account,node.name+' · 更新失败：'+e.message,'error');}
      }
    }
    const completedEvents=[];
    const queue=ML_FOLDER_CACHE_EVENTS.get(account);
    while(queue?.size){const [folder,event]=queue.entries().next().value;queue.delete(folder);
      try{mlFolderCacheCheck(account);const node=ML.folders.find(f=>f.name===folder);if(!node)throw Error('收信目录不存在');
        await trackFolder(node,()=>mlFolderCacheUpdate(account,node,event.data));updatedFolders.add(node.name);completedEvents.push(event);
      }catch(e){event.waiters.forEach(w=>w.reject(e));mlFolderCacheLog(account,folder+' · 收信缓存失败：'+e.message,'error');}
    }
    try{if(updatedFolders.size)await mlFolderCacheRefreshDerived(account,updatedFolders);completedEvents.forEach(event=>event.waiters.forEach(w=>w.resolve(true)));}catch(e){completedEvents.forEach(event=>event.waiters.forEach(w=>w.reject(e)));throw e;}
    const mode=mlFolderCacheEnabled(account)?'已完成后台缓存检查，执行只读缓存':'缓存已关闭';history.status=history.folders.some(f=>f.status.startsWith('失败'))?'部分失败':mlFolderCacheEnabled(account)?'完成':'已关闭';history.message=history.folders.length?mode:'未到检查间隔或尚未配置目录，无需更新';mlFolderCacheLog(account,mode+' · 下次定时检查约10分钟后');
  });}catch(e){history.status='失败 / 已停止';history.message=e.message;mlFolderCacheLog(account,e.message,'error');const queue=ML_FOLDER_CACHE_EVENTS.get(account);for(const event of queue?.values()||[])event.waiters.forEach(w=>w.reject(e));queue?.clear();}
  finally{history.finishedAt=Date.now();await saveHistory();ML_FOLDER_CACHE_RUNNING=false;window.dispatchEvent(new CustomEvent('mail-folder-cache-ready',{detail:{account}}));if(ML_FOLDER_CACHE_EVENTS.get(account)?.size&&account===ML.active&&mlFolderCacheEnabled(account))void mlFolderCacheTick(account,true);}
}
async function mlFolderCacheUpdate(account,node,force){
  mlFolderCacheCheck(account);
  let index=await mlCollectCacheGet(mlFolderCacheIndexKey(account))||{};
  if(!index[node.name]){index={...index,[node.name]:{id:crypto.randomUUID(),name:node.name,delimiter:node.delimiter||'',parent:node.parent||''}};await mlCollectCachePut(mlFolderCacheIndexKey(account),index);}
  const id=index[node.name].id,key=mlFolderCacheRecordKey(account,id),previous=await mlCollectCacheGet(key);
  let session='';const progress=s=>{mlFolderCacheCheck(account);mlFolderCacheLog(account,s);};
  try{
    const event=force&&typeof force==='object'?force:null;
    if(event&&previous?.complete&&!previous.error&&['shipping_sn','lingyun','logistics'].every(p=>mlCollectCacheValid(p,previous.results?.[p]))&&previous.uidValidity===event.uid_validity&&
      (event.items||[]).length&&Number(event.count||event.items.length)<=event.items.length&&event.items.every(m=>previous.mailKeys?.some(k=>k.uid===m.uid))){progress('重复收信事件 · '+node.name+' · 已缓存，不重复解析');return false;}
    progress('检查目录邮件总数 · '+mlFolderLabel(node.name));
    const opened=await MLMailCache.batchRequest(account,'open',{folder:node.name});session=opened.session;
    if(!session||!Number.isSafeInteger(opened.total)||opened.total<0)throw Error('目录计数响应无效');
    const complete=previous?.complete&&['shipping_sn','lingyun','logistics'].every(p=>mlCollectCacheValid(p,previous.results?.[p]));
    if(!force&&complete&&!previous.error&&previous.count===opened.total&&previous.uidValidity===opened.uidvalidity){
      await mlCollectCachePut(key,{...previous,lastChecked:Date.now()});progress(node.name+' · 总数未变化，复用缓存 '+opened.total+' 封');return false;
    }
    const items=[],seen=new Set();let offset=0;
    while(true){mlFolderCacheCheck(account);const page=await MLMailCache.batchRequest(account,'list',{folder:node.name,session,offset});
      if(!Array.isArray(page.items)||typeof page.has_more!=='boolean')throw Error('目录邮件清单无效');
      for(const item of page.items){if(seen.has(item.uid))throw Error('目录分页重复UID，未覆盖缓存');seen.add(item.uid);items.push({...MLMailCache.keyMailEntry(item),size:item.size});}
      if(!page.has_more)break;if(!page.items.length)throw Error('目录分页未前进');offset+=200;
    }
    if(items.length!==opened.total)throw Error('目录邮件数量已改变，未覆盖旧缓存，下次重查');
    const map=new Map([[node.name,{...node,mails:items}]]),options={scopeNodes:[node],keyMap:map};
    const shipping=await MLMailCache.collectSubtree(account,[node.name],progress,false,{...options,shipping:true,batchSessions:new Map([[node.name,session]])});
    const logistics=await MLMailCache.collectSubtree(account,[node.name],progress,true,options);
    const lingyun=await MLMailCache.collectLingyun(account,[node.name],progress,null,options);
    const results={shipping_sn:shipping,logistics,lingyun};
    for(const p of Object.keys(results))if(!mlCollectCacheValid(p,results[p]))throw Error(p+'解析未完整，旧缓存保留');
    mlFolderCacheCheck(account);
    await mlCollectCachePut(key,{folderId:id,name:node.name,count:opened.total,uidValidity:opened.uidvalidity,lastChecked:Date.now(),lastSuccess:Date.now(),complete:true,error:'',mailKeys:items.map(m=>({uid:m.uid,shipping:MLMailCache.shippingKey(m),other:MLMailCache.mailKeyOf(m)})),results});
    progress('目录缓存完成 · '+mlFolderLabel(node.name)+' · '+items.length+' 封');
    window.dispatchEvent(new CustomEvent('mail-folder-cache-updated',{detail:{account,folder:node.name}}));return true;
  }catch(e){await mlCollectCachePut(key,{...(previous||{}),folderId:id,name:node.name,lastChecked:Date.now(),error:e.message});throw e;}
  finally{if(session)try{await MLMailCache.batchRequest(account,'close',{folder:node.name,session});}catch(e){mlFolderCacheLog(account,'连接释放失败：'+e.message,'error');}}
}
function mlFolderCacheMerge(parts,project){
  const merged=mlMergeCollections(parts.map(data=>({folder:'',data})));merged.mail_results=parts.flatMap(p=>p.mail_results||[]);merged.cache_hits=parts.reduce((n,p)=>n+(p.matching_mail||0),0);merged.cache_misses=0;
  if(project==='shipping_sn')return merged;
  const out={fields:[],rows:[]},seen=new Map();let sourceOffset=0;
  for(const part of parts){const local=new Map(),indices=(part[project]?.fields||[]).map(label=>{const n=(local.get(label)||0)+1;local.set(label,n);const key=JSON.stringify([label,n]);if(!seen.has(key)){seen.set(key,out.fields.length);out.fields.push(label);}return seen.get(key);});
    out.rows.push(...(part[project]?.rows||[]).map(row=>({...row,source:row.source+sourceOffset,...(row.sources?{sources:row.sources.map(i=>i+sourceOffset)}:{}),cells:row.cells.map(([i,v])=>[indices[i],v])})));sourceOffset+=part.sources.length;
  }
  if(project==='lingyun'){out.groups=['contains','other'].map(key=>({key,count:out.rows.filter(r=>r.group===key).length}));merged.matched_mail=out.rows.length;}
  return {...merged,[project]:out};
}
async function mlFolderCacheRead(account,project,roots,range){
  if(account!==ML.active||ML.demo)throw Error('账号已切换，未读取其他账号缓存');
  if(!['shipping_sn','lingyun','logistics'].includes(project)||!Array.isArray(roots)||!roots.length)throw Error('请选择项目和文件夹');
  const index=await mlCollectCacheGet(mlFolderCacheIndexKey(account))||{},selected=new Map(),parts=[];
  // Resolve cached folder IDs and children from the committed index, not IMAP.
  for(const root of roots){const entry=index[root];if(!entry)throw Error('文件夹缓存未就绪：'+mlFolderLabel(root)+'；执行不会扫描邮件');
    for(const node of Object.values(index))if(node.name===root||(entry.delimiter&&node.name.startsWith(root+entry.delimiter)))selected.set(node.name,node);
  }
  for(const node of selected.values()){if(node.selectable===false)continue;const cached=await mlCollectCacheGet(mlFolderCacheRecordKey(account,node.id));
    if(!cached?.complete||cached.error||(project==='shipping_sn'&&(cached.results?.shipping_sn?.shipping_ky_error))||!mlCollectCacheValid(project,cached.results?.[project]))throw Error('文件夹缓存未就绪：'+mlFolderLabel(node.name)+(cached?.error?' · '+cached.error:'')+'；请开启缓存并等待后台更新，执行不会扫描邮件');
    parts.push(cached.results[project]);
  }
  if(!parts.length)throw Error('所选目录没有可读取的邮件缓存');
  let data=mlFolderCacheMerge(parts,project);
  if(project==='lingyun'&&range){data={...data,lingyun:{...data.lingyun,rows:data.lingyun.rows.filter(r=>mlMailInTimeRange(data.sources[r.source]?.sent_at,range))}};data.lingyun.groups=['contains','other'].map(key=>({key,count:data.lingyun.rows.filter(r=>r.group===key).length}));}
  else data=mlFilterReportByTime(data,project==='shipping_sn'?['sn','shipping']:['logistics'],project,range);
  return data;
}
async function mlFolderCacheRefreshDerived(account,updatedFolders){
  mlFolderCacheCheck(account);
  const index=await mlCollectCacheGet(mlFolderCacheIndexKey(account))||{},all=await Promise.all(Object.values(index).map(async entry=>({entry,record:await mlCollectCacheGet(mlFolderCacheRecordKey(account,entry.id))})));
  const logisticsRoots=mlReadCollectFolderPreference(account,'logistics')||[];
  const names=new Set(logisticsRoots.length?mlCollectScopes(logisticsRoots).map(n=>n.name):[]);
  const readyParts=all.filter(x=>names.has(x.entry.name)),logisticsIncomplete=readyParts.some(x=>!x.record?.complete||x.record.error||!mlCollectCacheValid('logistics',x.record.results?.logistics))||[...names].some(name=>!readyParts.some(x=>x.entry.name===name));
  const logisticsParts=logisticsIncomplete?[]:readyParts.map(x=>x.record.results.logistics);
  const logistics=logisticsParts.length?mlFolderCacheMerge(logisticsParts,'logistics'):null;
  const lookup=await mlCollectCacheGet(mlShippingLookupKey(account));
  for(const {entry,record}of all){if(!updatedFolders.has(entry.name)||!record?.complete||record.error||!record.results?.shipping_sn)continue;mlFolderCacheCheck(account);
    let shipping=mlEnrichShippingWithLookup(mlNormalizeShippingOrderDates(mlNormalizeSnShipDates(record.results.shipping_sn)),lookup).report;
    const ky=await mlEnrichShippingWithKy(shipping,logistics?.logistics||null,s=>mlFolderCacheLog(account,s));
    const pickup=mlEnrichShippingPickup(ky.report,logistics?.logistics||null,logistics?.sources||[]);
    shipping=mlEnrichSnWithShippingPo(pickup.report).report;shipping.shipping_ky_error=ky.stats.error||(logisticsIncomplete?'配置的跨越物流目录缓存尚未完整，未生成最终关联结果':'');
    mlFolderCacheCheck(account);await mlCollectCachePut(mlFolderCacheRecordKey(account,entry.id),{...record,results:{...record.results,shipping_sn:shipping},derivedAt:Date.now()});
  }
}
async function mlFolderCacheExecute(account,project,roots,range){
  return mlFolderCacheRead(account,project,roots,range);
}
async function mlFolderCacheInvalidate(account,project){
  const index=await mlCollectCacheGet(mlFolderCacheIndexKey(account))||{};
  for(const entry of Object.values(index)){const key=mlFolderCacheRecordKey(account,entry.id),cached=await mlCollectCacheGet(key);if(cached?.results?.[project]){const results={...cached.results};delete results[project];await mlCollectCachePut(key,{...cached,results,lastChecked:0});}}
}
