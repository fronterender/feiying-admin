/* A-A项目发货 new-mail -> shipping/SN -> logistics -> saved Base target. */
const ML_AUTO_FOLDER='A-A项目发货';
let ML_COLLECT_OWNER='',ML_AUTO_DRAINING=false;
const ML_AUTO_QUEUE=new Map(),ML_AUTO_WAITING_CACHE=new Set();
window.addEventListener('mail-folder-cache-ready',event=>{const account=event.detail?.account;if(account===ML.active&&mlAutoEnabled(account)&&ML_AUTO_WAITING_CACHE.has(account)){ML_AUTO_WAITING_CACHE.delete(account);void mlAutoDrain();}});
function mlAutoEnabled(account=ML.active){return !!account&&localStorage.getItem(JSON.stringify(['mail-auto-sync-enabled-v1',account]))==='true';}
function mlAutoPaintToggle(){const node=document.getElementById('ml-auto-sync-toggle');if(node){node.checked=!ML.demo&&mlAutoEnabled();node.disabled=!!ML.demo||!ML.active;}const state=document.getElementById('ml-auto-collect-status');if(state&&!mlAutoEnabled())state.textContent='自动同步已关闭';}
async function mlAutoToggle(enabled){
  const account=ML.active;if(!account||ML.demo)return;
  const old=mlAutoEnabled(account);localStorage.setItem(JSON.stringify(['mail-auto-sync-enabled-v1',account]),String(!!enabled));mlAutoPaintToggle();
  ML_AUTO_WAITING_CACHE.delete(account);
  if(!enabled){mlAutoLog(account,'自动同步已关闭；停止后续步骤，已确认数据和原任务保留');return;}
  if(old){mlAutoLog(account,'自动同步已开启，不重复启动');return;}
  try{
    mlAutoCheck(account);if(typeof mlFolderCacheEnabled==='function'&&!mlFolderCacheEnabled(account))throw Error('请先开启缓存，再开启自动同步');
    const stored=await mlCollectCacheGet(mlAutoTaskKey(account));mlAutoCheck(account);
    const pending=[...(stored?.pending||[]),...(stored?.job?.keys||[])];
    const keys=pending.length?[...new Set(pending)]:[JSON.stringify([account,'enable',crypto.randomUUID()])];
    if(!ML_AUTO_QUEUE.has(account))ML_AUTO_QUEUE.set(account,new Set());for(const key of keys)ML_AUTO_QUEUE.get(account).add(key);
    mlAutoLog(account,'已开启：等待后台缓存就绪，执行发货&SN表汇总并按已保存配置同步');
    if(typeof mlFolderCacheTick==='function')await mlFolderCacheTick(account,false);
    await mlAutoDrain();
  }catch(e){mlAutoLog(account,'自动同步未完成：'+e.message,'error');}
}
function mlAutoTaskKey(account){return JSON.stringify(['mail-auto-collect-v1',account]);}
function mlAutoCheck(account){if(ML.demo||ML.active!==account)throw Error('邮箱账号已变化，自动任务已停止，未写入其他账号');if(!mlAutoEnabled(account))throw Error('自动同步已关闭，停止后续执行');}
function mlAutoLog(account,message,status='progress'){
  MLMailCache.log(account,'[自动归集] '+message,{status,kind:'auto-collect'});
  const node=document.getElementById('ml-auto-collect-status');if(node&&ML.active===account){node.textContent=message;node.title=message;}
  window.dispatchEvent(new CustomEvent('mail-auto-collect-progress',{detail:{account,message,status}}));
}
function mlAutoTriggerFolder(){
  // Compare decoded display names, but retain the exact IMAP path for identity.
  const candidates=mlAllFolders().filter(f=>f.selectable!==false&&mlIsFolderVisible(f.name)&&
    mlFolderLabel(f.name).split(f.delimiter||'/').at(-1)===ML_AUTO_FOLDER);
  // Never guess among same-name folders in different branches.
  return candidates.length===1?candidates[0].name:null;
}
function mlAutoFolderMatches(folder){const target=mlAutoTriggerFolder();return !!target&&folder===target;}
function mlAutoValidateTriggerKeys(account,keys){
  if(!Array.isArray(keys)||!keys.length)throw Error('没有有效的目标文件夹收信事件，未触发自动任务');
  for(const raw of keys){let parts;try{parts=JSON.parse(raw);}catch{throw Error('收信事件标识无效，未启动自动任务');}
    if(Array.isArray(parts)&&parts.length===3&&parts[0]===account&&parts[1]==='enable'&&typeof parts[2]==='string'&&/^[A-Za-z0-9_-]{1,96}$/.test(parts[2]))continue;
    if(!Array.isArray(parts)||parts.length!==4||parts[0]!==account||!mlAutoFolderMatches(parts[1])||
      !Number.isInteger(parts[2])||parts[2]<1||!Number.isInteger(parts[3])||parts[3]<1)
      throw Error('仅A-A项目发货文件夹本身的新邮件可触发，其他目录事件未执行');
  }
}
function mlAutoEventKeys(account,data){
  if(!Number.isInteger(data.uid_validity)||data.uid_validity<1)return [];
  return [...new Set((data.items||[]).filter(i=>Number.isInteger(i.uid)&&i.uid>0).map(i=>JSON.stringify([account,data.folder,data.uid_validity,i.uid])))];
}
function mlAutoOnNewMail(account,data){
  if(data.type!=='new-mail'||ML.demo||account!==ML.active||!mlAutoEnabled(account)||!mlAutoFolderMatches(data.folder))return;
  const keys=mlAutoEventKeys(account,data);if(!keys.length){mlAutoLog(account,'新邮件缺少有效UID/UIDVALIDITY，未启动，防止重复同步','error');return;}
  if(!ML_AUTO_QUEUE.has(account))ML_AUTO_QUEUE.set(account,new Set());for(const key of keys)ML_AUTO_QUEUE.get(account).add(key);
  mlAutoLog(account,'收到目标文件夹新邮件，已加入串行处理队列');void mlAutoDrain();
}
function mlAutoCompleteReport(project,data){
  if(!mlCollectCacheValid(project,data)||(data.scope||[]).some(s=>['failed','partial'].includes(s.status)))throw Error(project+'归集未完整完成，未同步不完整结果');
}
async function mlAutoPipeline(account,keys,stored){
  mlAutoCheck(account);mlAutoValidateTriggerKeys(account,keys);
  if(stored?.job)mlAutoValidateTriggerKeys(account,stored.job.keys);
  if(await mlCollectCacheGet(JSON.stringify(['mail-manual-base-sync-v1',account])))throw Error('手动同步尚未核对，请先重试原同步任务');
  const check=()=>mlAutoCheck(account),progress=s=>{check();mlAutoLog(account,s);};
  let task=stored?.job||null;
  const save=async()=>{if(ML.demo||ML.active!==account)throw Error('邮箱账号已变化，未修改其他账号任务');await mlCollectCachePut(mlAutoTaskKey(account),{...stored,job:task});};
  if(!task){
    const target=(await hanaBaseRequest('cache',{key:mlBaseCacheKey(account,'shipping'),module:'mail'})).value;check();
    if(!target?.credential||!target.base||!target.table)throw Error('请先保存多维表格同步配置');
    const roots={shipping_sn:mlReadCollectFolderPreference(account,'shipping_sn')};
    if(!roots.shipping_sn?.length)throw Error('请先设置并保存发货&SN表汇总的文件夹');
    if(roots.shipping_sn.some(root=>!mlIsFolderVisible(root)))throw Error('已保存的归集文件夹当前不在显示列表，请恢复显示，不自动替换');
    // Execute reads committed folder results; never starts a legacy email scan.
    progress('1/2 正在执行发货&SN表汇总（读取文件夹缓存）');
    let shipping=await mlFolderCacheExecute(account,'shipping_sn',roots.shipping_sn,null);check();mlAutoCompleteReport('shipping_sn',shipping);
    if(shipping.shipping_ky_error||shipping.shipping_lookup_stats?.conflict||shipping.shipping_pickup_stats?.conflict||shipping.shipping_ky_stats?.conflict)throw Error('后台物流查询或关联存在错误/冲突，未自动同步');
    await mlCollectCachePut(mlCollectCacheKey(account,'shipping_sn'),{roots:mlCollectCacheRoots(roots.shipping_sn),range:{from:'',to:''},savedAt:Date.now(),data:shipping});check();
    task={keys,shipping,snapshot:shipping.shipping.rows.length?mlShippingAppendSnapshot(shipping,false):null,sync:null};await save();
  }
  if(task.snapshot){
    progress('2/2 按保存的多维表格配置同步发货清单总表');
    await hanaBaseRunMailSaved({cacheKey:mlBaseCacheKey(account,'shipping'),snapshot:task.snapshot,check,onProgress:progress,job:task.sync,persist:async sync=>{task={...task,sync};await save();}});
  }else progress('归集完成，发货清单没有记录，未写入多维表格');
  // Mark events only after confirmed Base completion; failed/unknown stays resumable.
  stored={done:[...new Set([...(stored.done||[]),...task.keys])],pending:(stored.pending||[]).filter(k=>!task.keys.includes(k)),job:null};task=null;await save();
  window.dispatchEvent(new CustomEvent('mail-auto-collect-complete',{detail:{account}}));
  mlAutoLog(account,'自动流程完成：发货&SN汇总及发货清单同步');
}
async function mlAutoDrain(){
  if(ML_AUTO_DRAINING||ML_COLLECT_OWNER||!ML.active||ML.demo||!mlAutoEnabled())return;
  const account=ML.active,queued=ML_AUTO_QUEUE.get(account);if(!queued?.size)return;
  if(!navigator.locks?.request){mlAutoLog(account,'浏览器不支持安全任务锁，自动流程未启动','error');return;}
  ML_AUTO_DRAINING=true;
  try{
    await navigator.locks.request('platform.mail.collect.'+account,async lock=>{
      if(!lock)return;ML_COLLECT_OWNER='auto';
      try{
        let stored=await mlCollectCacheGet(mlAutoTaskKey(account))||{done:[],job:null};mlAutoCheck(account);
        for(const key of stored.pending||[])queued.add(key);
        mlAutoValidateTriggerKeys(account,[...queued]);
        stored={...stored,pending:[...new Set([...(stored.pending||[]),...queued])].filter(k=>!stored.done.includes(k))};
        await mlCollectCachePut(mlAutoTaskKey(account),stored);
        if(stored.job){await mlAutoPipeline(account,stored.job.keys,stored);stored=await mlCollectCacheGet(mlAutoTaskKey(account));}
        while(queued.size){const keys=[...queued].filter(k=>!stored.done.includes(k));if(!keys.length){queued.clear();break;}
          stored={...stored,pending:keys};await mlCollectCachePut(mlAutoTaskKey(account),stored);
          await mlAutoPipeline(account,keys,stored);for(const key of keys)queued.delete(key);stored=await mlCollectCacheGet(mlAutoTaskKey(account));mlAutoCheck(account);
        }
      }finally{ML_COLLECT_OWNER='';}
    });
  }catch(e){if(/缓存未就绪|没有可读取的邮件缓存/.test(e.message))ML_AUTO_WAITING_CACHE.add(account);mlAutoLog(account,'自动流程停止：'+e.message+'；已确认结果保留，不会重开未知写入。可点击重试自动任务','error');}
  finally{ML_AUTO_DRAINING=false;}
}
async function mlAutoCopyLog(){
  if(!navigator.clipboard?.writeText)throw Error('浏览器不支持复制日志');
  const lines=MLMailCache.getLogs(ML.active).map(r=>new Date(r.at).toISOString()+' ['+r.status+'] '+r.message);
  await navigator.clipboard.writeText(['=== 自动归集日志 ===',...lines].join('\n'));toast('自动归集日志已复制');
}
async function mlAutoRetry(){
  if(!ML.active||ML.demo)return;
  if(!mlAutoEnabled())throw Error('请先开启自动同步');
  const stored=await mlCollectCacheGet(mlAutoTaskKey(ML.active));
  const pending=[...(stored?.pending||[]),...(stored?.job?.keys||[])];
  if(pending.length){mlAutoValidateTriggerKeys(ML.active,pending);if(!ML_AUTO_QUEUE.has(ML.active))ML_AUTO_QUEUE.set(ML.active,new Set());for(const key of pending)ML_AUTO_QUEUE.get(ML.active).add(key);}
  return mlAutoDrain();
}
async function mlAutoCollectLock(account,operation){
  if(ML_COLLECT_OWNER)throw Error('已有归集任务执行中，请等待完成');
  if(!navigator.locks?.request)throw Error('当前浏览器不支持安全任务锁');
  try{return await navigator.locks.request('platform.mail.collect.'+account,{ifAvailable:true},async lock=>{
    if(!lock)throw Error('另一个页面正在执行归集，请等待完成');ML_COLLECT_OWNER='manual';
    try{return await operation();}finally{ML_COLLECT_OWNER='';}
  });}finally{void mlAutoDrain();}
}
