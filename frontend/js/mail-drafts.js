/* Local mailbox drafts. New-mail tasks create drafts only; sending always requires a user click. */
const ML_DRAFT_QUEUE=new Map();let ML_DRAFT_RUNNING=false;
const mlDraftStoreKey=account=>JSON.stringify(['mail-draft-box-v1',account]);
const mlDraftEventsKey=account=>JSON.stringify(['mail-auto-draft-events-v1',account]);
function mlDraftEnabled(account=ML.active){return !!account&&localStorage.getItem(JSON.stringify(['mail-auto-draft-enabled-v1',account]))==='true';}
function mlDraftPaintToggle(){const el=document.getElementById('ml-auto-draft-toggle');if(el){el.checked=!ML.demo&&mlDraftEnabled();el.disabled=!ML.active||!!ML.demo;}}
function mlDraftLog(account,message,status='progress'){MLMailCache.log(account,'[自动草稿] '+message,{kind:'auto-draft',status});const el=document.getElementById('ml-auto-draft-status');if(el&&ML.active===account){el.textContent=message;el.title=message;}}
async function mlDraftToggle(enabled){if(!ML.active||ML.demo)return;if(enabled&&typeof mlFolderCacheEnabled==='function'&&!mlFolderCacheEnabled()){mlDraftLog(ML.active,'请先开启缓存，再开启自动草稿','error');mlDraftPaintToggle();return;}localStorage.setItem(JSON.stringify(['mail-auto-draft-enabled-v1',ML.active]),String(!!enabled));mlDraftPaintToggle();mlDraftLog(ML.active,enabled?'自动草稿已开启：仅目标目录的新邮件触发，不自动发送':'自动草稿已关闭，已有草稿保留');if(enabled)void mlDraftDrain();}
function mlDraftCheck(account){if(account!==ML.active||ML.demo)throw Error('邮箱账号已变化，未修改其他账号草稿');}
function mlDraftTriggerMatches(folder){const candidates=mlAllFolders().filter(f=>f.selectable!==false&&mlIsFolderVisible(f.name)&&mlFolderLabel(f.name).split(f.delimiter||'/').at(-1).replace(/\s+/g,'')==='A-A项目发货');return candidates.length===1&&candidates[0].name===folder;}
function mlDraftDay(value){const s=String(value||'').trim(),m=/^(\d{4})-(\d{2})-(\d{2})(?=$|[T\s])/.exec(s);if(m){const d=new Date(Date.UTC(+m[1],+m[2]-1,+m[3]));return d.getUTCFullYear()===+m[1]&&d.getUTCMonth()===+m[2]-1&&d.getUTCDate()===+m[3]?m[0]:'';}if(!s)return '';const d=new Date(s);if(!Number.isFinite(d.getTime()))return '';return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');}
function mlDraftTomorrow(now=new Date()){const d=new Date(now.getFullYear(),now.getMonth(),now.getDate()+1);return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');}
function mlDraftGroups(report,day){
  const table=report?.shipping;if(!Array.isArray(table?.fields)||!Array.isArray(table.rows))throw Error('发货清单结果无效');
  const norm=s=>String(s||'').replace(/\s+/g,'').toLowerCase();
  const aliases=[['订单号','PO','LU-PO'],['送货机房','IDC'],['型号','设备型号'],['数量','Qty']];
  const cols=aliases.map(names=>{for(const name of names){const hits=table.fields.map((f,i)=>norm(f)===norm(name)?i:-1).filter(i=>i>=0);if(hits.length>1)throw Error('表头重复，不能确定草稿字段：'+name);if(hits.length)return hits[0];}throw Error('发货清单缺少草稿字段：'+names[0]);});
  const groups=new Map();let matched=0;
  for(const row of table.rows){const refs=row.sources||[row.source];if(!refs.some(i=>mlDraftDay(report.sources?.[i]?.sent_at)===day))continue;
    const cells=new Map(row.cells||[]),values=cols.map(i=>String(cells.get(i)??'')),room=values[1].trim();
    if(!room)throw Error('匹配日期的记录缺少送货机房，未生成部分草稿');matched++;
    if(!groups.has(room))groups.set(room,[]);groups.get(room).push(values);
  }
  return {groups,matched};
}
async function mlDraftOnNewMail(account,data){
  if(data.type!=='new-mail'||!mlDraftEnabled(account)||account!==ML.active||ML.demo||!mlDraftTriggerMatches(data.folder))return;
  if(!Number.isInteger(data.uid_validity)||data.uid_validity<1)throw Error('收信事件缺少有效UIDVALIDITY，未生成草稿');
  if(!ML_DRAFT_QUEUE.has(account))ML_DRAFT_QUEUE.set(account,new Map());const queue=ML_DRAFT_QUEUE.get(account);
  for(const item of data.items||[]){if(!Number.isInteger(item.uid)||item.uid<1)continue;const key=JSON.stringify([account,data.folder,data.uid_validity,item.uid]);queue.set(key,{key,folder:data.folder,uid:item.uid,day:mlDraftDay(item.date||item.sent_at),subject:item.subject||''});}
  if(Number(data.count||0)>(data.items||[]).length)mlDraftLog(account,'收信事件仅含部分邮件，未提供的邮件不会猜测生成草稿','error');
  await mlDraftDrain();
}
async function mlDraftDrain(){
  const account=ML.active,queue=ML_DRAFT_QUEUE.get(account);if(ML_DRAFT_RUNNING||!mlDraftEnabled(account)||ML.demo||!queue?.size)return;
  if(!navigator.locks?.request){mlDraftLog(account,'浏览器不支持任务锁，未生成草稿','error');return;}
  ML_DRAFT_RUNNING=true;
  try{await navigator.locks.request('platform.mail.collect.'+account,async()=>{
    while(queue.size){mlDraftCheck(account);if(!mlDraftEnabled(account))break;
      const [key,event]=queue.entries().next().value;if(!mlDraftTriggerMatches(event.folder))throw Error('触发目录已变化，未生成草稿');
      const done=await mlCollectCacheGet(mlDraftEventsKey(account))||[];if(done.includes(key)){queue.delete(key);continue;}
      if(!event.day)throw Error('新邮件日期无效，未按当前日期猜测生成草稿');
      const roots=mlReadCollectFolderPreference(account,'shipping_sn');if(!roots?.length)throw Error('请先保存发货&SN表汇总的文件夹设置');
      mlDraftLog(account,'正在执行发货&SN表汇总（仅读缓存） · '+event.subject);
      const report=await mlFolderCacheExecute(account,'shipping_sn',roots,null);mlDraftCheck(account);
      if(!mlCollectCacheValid('shipping_sn',report))throw Error('发货&SN缓存未完整，未生成草稿');
      const {groups,matched}=mlDraftGroups(report,event.day);
      await navigator.locks.request('platform.mail.drafts.'+account,async()=>{
        mlDraftCheck(account);if(!mlDraftEnabled(account))return;
        const box=await mlCollectCacheGet(mlDraftStoreKey(account))||[],next=box.slice();
        for(const [room,rows]of groups){const groupKey=JSON.stringify([event.day,room]);
          // A repeat event cannot recreate an already edited or sent draft.
          if(next.some(d=>(d.eventKeys||[]).includes(key)&&d.groupKey===groupKey))continue;
          if(next.some(d=>d.groupKey===groupKey&&['sending','unknown'].includes(d.status)))throw Error('该日期和机房已有发送结果待核对的草稿，未另建邮件');
          const old=next.find(d=>d.groupKey===groupKey&&d.status==='draft');
          if(old){old.rows=rows;old.eventKeys=[...new Set([...(old.eventKeys||[]),key])];old.updatedAt=Date.now();}
          else next.unshift({id:crypto.randomUUID(),groupKey,eventKeys:[key],sourceDay:event.day,room,rows,to:'',cc:'',subject:room+' 发货通知（'+event.day+'）',body:'您好，请查收以下送货清单。',status:'draft',createdAt:Date.now(),updatedAt:Date.now()});
        }
        // Drafts commit first. If event bookkeeping fails, eventKeys prevent duplicate creation.
        await mlCollectCachePut(mlDraftStoreKey(account),next);await mlCollectCachePut(mlDraftEventsKey(account),[...new Set([...done,key])]);
      });
      if(!mlDraftEnabled(account))break;queue.delete(key);
      mlDraftLog(account,'草稿生成完成 · 日期 '+event.day+' · 匹配 '+matched+' 行 · '+groups.size+' 个送货机房（未发送）','done');
      window.dispatchEvent(new CustomEvent('mail-drafts-updated',{detail:{account}}));
    }
  });}catch(e){mlDraftLog(account,'自动草稿停止：'+e.message+'；待处理事件保留，可稍后重试','error');}
  finally{ML_DRAFT_RUNNING=false;}
}
window.addEventListener('mail-folder-cache-ready',event=>{if(event.detail?.account===ML.active&&mlDraftEnabled())void mlDraftDrain();});
function mlDraftTable(draft,date){const fields=['订单号','送货机房','型号','数量','送货日期','交货日期'];const rows=draft.rows.map(r=>[...r,date||'发送时自动填入',date||'发送时自动填入']);return '<table style="border-collapse:collapse;width:100%"><thead><tr>'+fields.map(f=>'<th style="border:1px solid #ddd;padding:8px;text-align:left">'+mlEsc(f)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(v=>'<td style="border:1px solid #ddd;padding:8px">'+mlEsc(v)+'</td>').join('')+'</tr>').join('')+'</tbody></table>';}
async function mlDraftBoxOpen(){
  const account=ML.active;if(!account||ML.demo){toast('请先登录正式邮箱');return;}
  const existing=document.getElementById('ml-draft-box');if(existing?.open)return;
  const dialog=document.createElement('dialog');dialog.id='ml-draft-box';dialog.className='ml-folder-cache-history-dialog';dialog.style.width='min(1100px,calc(100vw - 32px))';
  dialog.innerHTML='<div class="ml-folder-cache-history-head"><h2>草稿箱（本地）</h2><button class="ml-btn" type="button" data-close>关闭</button></div><p>草稿保存在当前浏览器、当前邮箱下，不自动发送。送货日期和交货日期在点击发送时按本机当天日期加一天填入。</p><div style="display:flex;gap:16px;min-height:280px;max-height:65vh;overflow:auto"><div data-drafts style="min-width:180px;max-width:260px"></div><div data-editor style="flex:1;min-width:350px"></div></div><p data-status role="status" aria-live="polite"></p>';
  document.body.appendChild(dialog);dialog.querySelector('[data-close]').onclick=()=>dialog.close();let selected='',busy=false,generation=0;
  const message=s=>{if(dialog.isConnected)dialog.querySelector('[data-status]').textContent=s;};
  const check=()=>{mlDraftCheck(account);if(!dialog.isConnected)throw Error('草稿窗口已关闭，未发送');};
  async function load(){const seq=++generation;const all=await mlCollectCacheGet(mlDraftStoreKey(account))||[];if(seq!==generation||!dialog.isConnected||account!==ML.active||busy)return;
    const drafts=all.filter(d=>d.status!=='sent');if(!drafts.some(d=>d.id===selected))selected=drafts[0]?.id||'';
    const list=dialog.querySelector('[data-drafts]');list.innerHTML='';for(const d of drafts){const b=document.createElement('button');b.className='ml-btn';b.style.cssText='display:block;width:100%;height:auto;padding:10px;margin-bottom:8px;text-align:left;white-space:normal';b.textContent=d.room+' · '+d.sourceDay+' · '+d.rows.length+'行'+(d.status!=='draft'?'（发送结果待核对）':'');b.onclick=()=>{if(!busy){selected=d.id;void load();}};list.appendChild(b);}
    const editor=dialog.querySelector('[data-editor]'),d=drafts.find(d=>d.id===selected);if(!d){editor.textContent='暂无草稿。开启自动草稿后，目标文件夹的新邮件会按送货机房生成草稿。';return;}
    editor.innerHTML='<label style="display:block">收件人<input data-to style="width:100%" placeholder="请填写收件人，多个用逗号分隔"></label><label style="display:block">抄送<input data-cc style="width:100%"></label><label style="display:block">主题<input data-subject style="width:100%"></label><label style="display:block">正文说明<textarea data-body style="width:100%;min-height:70px"></textarea></label><div data-table style="overflow:auto;margin:12px 0"></div><button class="ml-btn" type="button" data-save>保存草稿</button> <button class="ml-btn primary" type="button" data-send>发送</button>';
    for(const field of ['to','cc','subject','body'])editor.querySelector('[data-'+field+']').value=d[field]||'';
    editor.querySelector('[data-table]').innerHTML=mlDraftTable(d,null);editor.querySelector('[data-send]').disabled=d.status!=='draft';
    const values=()=>Object.fromEntries(['to','cc','subject','body'].map(f=>[f,editor.querySelector('[data-'+f+']').value]));
    const lock=fn=>navigator.locks.request('platform.mail.drafts.'+account,async()=>{check();return fn();});
    editor.querySelector('[data-save]').onclick=async()=>{if(busy)return;busy=true;try{const v=values();await lock(async()=>{const box=await mlCollectCacheGet(mlDraftStoreKey(account))||[],item=box.find(x=>x.id===d.id);if(!item)throw Error('草稿不存在');Object.assign(item,v,{updatedAt:Date.now()});await mlCollectCachePut(mlDraftStoreKey(account),box);});message('草稿已保存');}catch(e){message(e.message);}finally{busy=false;}};
    editor.querySelector('[data-send]').onclick=async()=>{
      if(busy||d.status!=='draft')return;const v=values();if(!v.to.trim()){message('请先填写收件人');return;}
      if(!confirm('确认发送此草稿到：'+v.to+'？送货日期、交货日期将按今天加一天填入。'))return;
      busy=true;editor.querySelector('[data-send]').disabled=true;message('正在发送，请勿重复点击…');
      try{await lock(async()=>{const box=await mlCollectCacheGet(mlDraftStoreKey(account))||[],item=box.find(x=>x.id===d.id);if(!item||item.status!=='draft')throw Error('草稿已发送或结果待核对，未重复发送');
        const date=mlDraftTomorrow(),html='<p>'+mlEsc(v.body).replace(/\n/g,'<br>')+'</p>'+mlDraftTable(item,date);
        Object.assign(item,v,{status:'sending',sendingAt:Date.now(),deliveryDate:date});await mlCollectCachePut(mlDraftStoreKey(account),box);check();
        // A timeout cannot establish whether SMTP accepted the message; never retry it automatically.
        let result;try{result=await apiPost('/api/modules/mail/send',{account,to:v.to,cc:v.cc,subject:v.subject,body:html,html:true},{timeout:60000});}catch(e){item.status='unknown';item.error='发送结果未知：'+e.message;await mlCollectCachePut(mlDraftStoreKey(account),box);throw Error('发送结果未知，请核对已发送邮件；不会自动重发');}
        if(!result?.success){item.status='unknown';item.error=result?.message||'发送未确认';await mlCollectCachePut(mlDraftStoreKey(account),box);throw Error(item.error+'；请核对后处理，不自动重发');}
        item.status='sent';item.sentAt=Date.now();await mlCollectCachePut(mlDraftStoreKey(account),box);message('已发送 · 送货日期与交货日期 '+date);
      });}catch(e){message(e.message);}finally{busy=false;if(dialog.isConnected)void load();}
    };
  }
  // Do not replace an editor while users type. Newly generated drafts appear after reopen/selection.
  dialog.addEventListener('close',()=>{generation++;dialog.remove();},{once:true});dialog.showModal();await load();
}
