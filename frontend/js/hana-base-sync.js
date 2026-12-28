/* SAP snapshot -> Base, selected user authorization. No real writes before confirmation. */
// Test rows may be appended only with explicit per-dialog opt-in, a refreshed preview, and the normal start action.
function hanaBaseUpdateAction(){
  const b=document.getElementById('hana-base-sync');if(b)b.title='按设置的查询条数读取当前表最新数据，并分批增量同步全部字段';
}
function hanaBaseSnapshot(options={}){
  const test=HANA_DEMO||HANA_LAST_DATA?.simulation;
  if(test&&!options.allowTest)throw Error('当前为测试数据，需在同步弹窗中明确勾选后才能继续');
  if(HANA_QUERY_BUSY||!HANA_LAST_DATA?.rows?.length)throw Error('尚未读取当前表最新数据，请点击「同步多维表格」重新读取并同步');
  if(HANA_LAST_DATA.truncated)throw Error('当前查询结果被截断，请调整查询范围后再同步，避免漏数据');
  const table=HANA_RESULT_TABLE;
  const cols=HANA_LAST_DATA.columns||[];
  const all=cols.map((n,i)=>[String(n),i]);
  if(!all.length)throw Error('当前表没有可同步字段，请先查询或重选表');
  // 全量带上查询字段；设置了别名用别名，未设别名回退原字段名，不再跳过未别名字段。
  return {columns:all.map(([name])=>({name,label:table?hanaColumnLabel(name,table):name,hana_type:table?(HANA_COLUMNS.find(c=>String(c.name)===name)?.type||''):''})),rows:HANA_LAST_DATA.rows.map(row=>all.map(([,i])=>row[i]??null)),skipped:[],simulation:false,...(typeof hanaIndexColumns==='function'?{index_columns:hanaIndexColumns(table),index_column:hanaIndexColumn(table)}:typeof hanaIndexColumn==='function'?{index_column:hanaIndexColumn(table)}:{}),...(test?{test_data:true}:{})};
}
// All mapped fields are candidates; the filter kind is detected from actual field values.
function hanaBaseDateKind(type){
  const t=String(type||'').trim().toUpperCase();
  if(t==='DATE')return 'date';
  if(['TIMESTAMP','SECONDDATE','DATETIME','LONGDATE'].includes(t))return 'datetime';
  return '';
}
function hanaBaseDateFields(columns=[]){
  return (columns||[]).map(c=>({name:String(c?.name||''),type:String(c?.type||c?.hana_type||''),label:String(c?.label||(typeof hanaColumnLabel==='function'?hanaColumnLabel(c?.name):c?.name)||c?.name)}))
    .filter(c=>c.name).map(c=>({...c,kind:hanaBaseDateKind(c.type)}));
}
function hanaBaseParseDate(raw){
  const s=String(raw??'').trim();if(!s)return null;
  let m=s.match(/^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/),style='iso';
  if(m)style=m[2]==='/'?'slash':'iso';
  else{
    m=s.match(/^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2}))?$/);style='compact';
    if(!m)return null;
    m=[m[0],m[1],'',m[2],m[3],m[4],m[5],m[6]];
  }
  const [y,mo,d,h=0,mi=0,se=0]=[m[1],m[3],m[4],m[5],m[6],m[7]].map((v,i)=>i<3?Number(v):Number(v||0));
  const dt=new Date(Date.UTC(y,mo-1,d));
  if(dt.getUTCFullYear()!==y||dt.getUTCMonth()!==mo-1||dt.getUTCDate()!==d||h>23||mi>59||se>59)return null;
  const kind=m[5]!==undefined?'datetime':'date',minute=kind==='datetime'&&m[7]===undefined,p=n=>String(n).padStart(2,'0');
  return {kind,style,minute,value:`${y}-${p(mo)}-${p(d)}`+(kind==='datetime'?` ${p(h)}:${p(mi)}:${p(se)}`:'')};
}
function hanaBaseDetectDateFormat(values){
  const parsed=[];for(const raw of values||[]){if(raw==null||String(raw).trim()==='')continue;const p=hanaBaseParseDate(raw);if(!p)return {kind:'',style:'iso',minute:false,count:parsed.length};parsed.push(p);if(parsed.length>=50)break;}
  if(!parsed.length)return {kind:'',style:'iso',minute:false,count:0};
  const first=parsed[0];
  if(parsed.some(p=>p.kind!==first.kind||p.style!==first.style||p.minute!==first.minute))return {kind:'',style:'iso',minute:false,count:parsed.length};
  return {kind:first.kind,style:first.style,minute:first.minute,count:parsed.length};
}
function hanaBaseDateText(raw,kind,label='日期'){
  const p=hanaBaseParseDate(raw);
  if(!p)throw Error(label+'格式无效');
  if(p.kind!==kind)throw Error(label+(kind==='date'?'应只包含日期':'必须包含时间'));
  return p.value;
}
function hanaBaseDateLiteral(value,filter){
  let out=value;
  if(filter.style==='slash')out=out.replace(/-/g,'/');
  if(filter.style==='compact')out=out.replace(/[-: ]/g,'');
  if(filter.kind==='datetime'&&filter.minute)out=out.slice(0,filter.style==='compact'?12:16);
  return out;
}
function hanaBaseNormalizeDateFilter(filter,columns=[]){
  if(!filter||!String(filter.field||'').trim())return null;
  const name=String(filter.field).trim();
  const field=hanaBaseDateFields(columns).find(c=>c.name===name||c.name.toUpperCase()===name.toUpperCase());
  if(!field)throw Error('过滤字段不在当前字段映射中');
  const kind=filter.kind||field.kind,style=filter.style||'iso',minute=filter.minute===true;
  if(!kind)throw Error('无法根据该字段的实际内容识别日期或日期时间格式');
  if(!String(filter.start||'').trim()||!String(filter.end||'').trim())throw Error('选择过滤字段后，请填写开始和结束'+(kind==='date'?'日期':'日期时间'));
  const start=hanaBaseDateText(filter.start,kind,'开始'+(kind==='date'?'日期':'日期时间'));
  const end=hanaBaseDateText(filter.end,kind,'结束'+(kind==='date'?'日期':'日期时间'));
  if(start>end)throw Error('开始'+(kind==='date'?'日期':'日期时间')+'不能晚于结束'+(kind==='date'?'日期':'日期时间'));
  return {...field,kind,style,minute,start,end};
}
function hanaBaseDateFilterWhere(filter,columns=[]){
  const f=hanaBaseNormalizeDateFilter(filter,columns);if(!f)return '';
  const name='"'+f.name.replace(/"/g,'""')+'"',start=hanaBaseDateLiteral(f.start,f),end=hanaBaseDateLiteral(f.end,f);
  return `${name} >= '${start}' AND ${name} <= '${end}'`;
}
function hanaBaseApplyDateFilter(snapshot,filter){
  if(!filter||!String(filter.field||'').trim())return snapshot;
  const columns=(snapshot?.columns||[]).map(c=>({...c,type:c.hana_type||c.type||''})),name=String(filter.field).trim();
  const index=(snapshot.columns||[]).findIndex(c=>String(c.name)===name||String(c.name).toUpperCase()===name.toUpperCase());
  if(index<0)throw Error('过滤字段不在当前同步快照中，请重新查询');
  const detected=hanaBaseDetectDateFormat(snapshot.rows.map(row=>row[index]));
  const f=hanaBaseNormalizeDateFilter({...filter,kind:filter.kind||detected.kind,style:filter.style||detected.style,minute:filter.minute===undefined?detected.minute:filter.minute},columns);
  const rows=[];
  for(let i=0;i<snapshot.rows.length;i++){
    const raw=snapshot.rows[i][index];
    if(raw==null||String(raw).trim()==='')continue;
    let value;try{value=hanaBaseDateText(raw,f.kind,'字段值');}catch(e){throw Error(`第${i+1}行 · ${f.label}：${e.message}`);}
    if(value>=f.start&&value<=f.end)rows.push(snapshot.rows[i]);
  }
  return {...snapshot,rows,date_filter:{field:f.name,label:f.label,kind:f.kind,start:f.start,end:f.end}};
}
function hanaBaseToken(raw){
  raw=String(raw||'').trim();if(/^[A-Za-z0-9_-]{1,256}$/.test(raw))return raw;
  const u=new URL(raw);const p=u.pathname.split('/').filter(Boolean);
  if(!/^https:$/.test(u.protocol)||!(u.hostname==='feishu.cn'||u.hostname.endsWith('.feishu.cn')||u.hostname==='larksuite.com'||u.hostname.endsWith('.larksuite.com')))throw Error('请输入飞书多维表格链接');
  if(!['base','bitable'].includes(p[0])||!/^[A-Za-z0-9_-]{1,256}$/.test(p[1]||''))throw Error('请使用多维表格/base/或/bitable/链接（不是知识库节点链接）');return p[1];
}
async function hanaBaseRequest(path,body,timeoutMs=0){
  const controller=timeoutMs?new AbortController():null,timer=timeoutMs?setTimeout(()=>controller.abort(),timeoutMs):null;
  try{
  const r=await fetch(API_BASE+'/api/tools/hana/base/'+path,{method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',body:JSON.stringify(body),...(controller?{signal:controller.signal}:{})});
  if(r.status===404||r.status===405)throw Error('当前运行服务未启用多维表格同步接口，需要运行更新后的后端程序；刷新页面不能替代后端更新');
  if(!r.ok)throw Error('多维表格同步接口失败（HTTP '+r.status+'），请核对本次同步状态后再继续');
  const v=await r.json();if(!v.success)throw Error(v.message||'多维表格同步失败');return v.data;
  }catch(e){if(e.name==='AbortError')throw Error('同步接口超时，已保留原会话，下次只核对原会话，不能重新追加');throw e;}finally{if(timer)clearTimeout(timer);}
}
/* White, accessible Base picker. Keep the hidden select as the existing value/cache contract. */
function hanaBaseIcon(){return '<svg viewBox="0 0 28 28" width="24" height="24" aria-hidden="true"><rect x="1" y="1" width="26" height="26" rx="6" fill="#7C5CFF"/><path d="M14 6.5 16.5 9 14 11.5 11.5 9zM14 16.5 16.5 19 14 21.5 11.5 19zM9 11.5 11.5 14 9 16.5 6.5 14zM19 11.5 21.5 14 19 16.5 16.5 14z" fill="#fff"/></svg>';}
function hanaBasePicker(select){
  const root=document.createElement('div');root.className='hb-base-picker';
  const id='hb-base-list-'+(hanaBasePicker.next=(hanaBasePicker.next||0)+1);
  root.innerHTML='<button type="button" class="hb-base-trigger" data-base-trigger aria-haspopup="listbox" aria-expanded="false" aria-controls="'+id+'" aria-label="目标多维表格"><span data-base-value></span><span class="hb-base-chevron" aria-hidden="true">⌄</span></button><div class="hb-base-menu" data-base-menu role="listbox" aria-label="多维表格列表" id="'+id+'" hidden></div>';
  select.hidden=true;select.tabIndex=-1;select.setAttribute('aria-hidden','true');select.after(root);
  const trigger=root.querySelector('[data-base-trigger]'),menu=root.querySelector('[data-base-menu]'),value=root.querySelector('[data-base-value]');let items=[],opened=false;
  const close=focus=>{opened=false;menu.hidden=true;trigger.setAttribute('aria-expanded','false');if(focus)trigger.focus();};
  const refresh=()=>{
    const option=select.selectedOptions[0]||select.options[0];trigger.disabled=select.disabled;
    value.replaceChildren();if(option?.value){const icon=document.createElement('span');icon.className='hb-base-icon';icon.innerHTML=hanaBaseIcon();value.append(icon);}
    const label=document.createElement('span');label.className='hb-base-current';label.textContent=option?.dataset.name||option?.textContent||'请选择多维表格';value.append(label);trigger.title=option?.textContent||'';
    items=[];menu.replaceChildren();for(const opt of [...select.options].filter(o=>o.value)){
      const row=document.createElement('button');row.type='button';row.className='hb-base-option';row.setAttribute('role','option');row.setAttribute('aria-selected',String(opt.value===select.value));row.tabIndex=-1;row.dataset.token=opt.value;
      row.innerHTML='<span class="hb-base-icon">'+hanaBaseIcon()+'</span><span class="hb-base-copy"><span class="hb-base-name"></span><span class="hb-base-path"></span></span><span class="hb-base-check" aria-hidden="true">'+(opt.value===select.value?'✓':'')+'</span>';
      row.querySelector('.hb-base-name').textContent=opt.dataset.name||opt.textContent;row.querySelector('.hb-base-path').textContent=opt.dataset.path||'';row.title=opt.textContent;
      row.onclick=()=>{select.value=opt.value;close(true);select.dispatchEvent(new Event('change',{bubbles:true}));refresh();};menu.append(row);items.push(row);
    }
    if(!items.length){const empty=document.createElement('div');empty.className='hb-base-empty';empty.textContent=option?.textContent||'暂无多维表格';menu.append(empty);}
    if(select.disabled)close(false);
  };
  const open=last=>{if(trigger.disabled)return;opened=true;menu.hidden=false;trigger.setAttribute('aria-expanded','true');const target=last?items.at(-1):items.find(r=>r.dataset.token===select.value)||items[0];target?.focus();};
  trigger.onclick=()=>opened?close(false):open(false);
  trigger.onkeydown=e=>{if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();open(e.key==='ArrowUp'||e.key==='End');}};
  menu.onkeydown=e=>{const i=items.indexOf(document.activeElement);if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close(true);}else if(e.key==='Tab')close(false);else if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();const n=e.key==='Home'?0:e.key==='End'?items.length-1:e.key==='ArrowDown'?Math.min(i+1,items.length-1):Math.max(i-1,0);items[n]?.focus();}};
  root.addEventListener('keydown',e=>{if(e.key==='Escape'&&opened){e.preventDefault();e.stopPropagation();close(true);}});
  const outside=e=>{if(!root.contains(e.target))close(false);};document.addEventListener('pointerdown',outside);select.addEventListener('change',refresh);
  refresh();return {refresh,close:()=>close(false),destroy:()=>{document.removeEventListener('pointerdown',outside);select.removeEventListener('change',refresh);}};
}
const HANA_BASE_SESSION_KEY=location.pathname.endsWith('/hana-base-selftest.html')?'hana-base-selftest-session-v1':'hana-base-pending-session-v1'; // Opaque handle only, never rows or credentials.
let HANA_BASE_ACTIVE=null;
const HANA_MAIL_BASE_ACTIVE=new Map();
function hanaBaseShowProgress(active=null){
  if(document.querySelector('.hana-base-progress'))return;
  const host=document.querySelector('#tool-panel-hana')||document.body;
  const d=document.createElement('dialog');d.className='hana-alias-dialog hana-base-dialog hana-base-progress';
  d.innerHTML=`<h3>同步多维表格</h3><p class="hb-progress-note">当前已有同步正在进行，不能重复开启；这里显示实时更新进度。</p><p class="hb-progress-line" data-progress-line role="status"></p><p class="hb-progress-detail" data-progress-detail></p><div class="hana-alias-actions"><button type="button" class="btn btn-light" data-progress-close>关闭</button></div>`;
  host.append(d);d.showModal();
  const line=d.querySelector('[data-progress-line]'),detail=d.querySelector('[data-progress-detail]');
  let timer=null;
  const paint=()=>{const a=active||HANA_BASE_ACTIVE;if(!a){line.textContent='当前没有正在进行的同步';detail.textContent='';return;}const state=a.error?'同步异常':a.done?'同步完成':a.paused?'已停止后续批次':'同步中';line.textContent=`${state} · 已确认 ${Number(a.offset)||0} / ${Number(a.total)||0} 行`;detail.textContent=a.error||a.message||'';};
  const close=()=>{if(timer)clearInterval(timer);try{if(d.open)d.close();}catch{}if(d.isConnected)d.remove();};
  d.querySelector('[data-progress-close]').onclick=close;d.addEventListener('cancel',e=>{e.preventDefault();close();});
  paint();timer=setInterval(paint,400);
}
function hanaBaseMailConfigValue(saved,target){
  const value={...target,source:'发货清单总表',sync_mode:'append',savedAt:Date.now()};
  if(saved?.pending)value.pending=saved.pending;
  return value;
}
// Headless mail sync: saved target + immutable report; never edits target config.
async function hanaBaseRunMailSaved(options){
  const {cacheKey,snapshot,onProgress=()=>{},check=()=>{},persist=async()=>{}}=options;
  if(!navigator.locks?.request)throw Error('当前浏览器不支持安全任务锁，未启动自动同步');
  return navigator.locks.request('platform.mail.base.'+cacheKey,{ifAvailable:true},async lock=>{
    if(!lock)throw Error('该邮箱已有多维表格同步或配置保存，请稍后重试');
    check();
    if(HANA_MAIL_BASE_ACTIVE.get(cacheKey)?.running)throw Error('该邮箱已有同步进行中');
    const request=(path,body)=>hanaBaseRequest(path,{...body,module:'mail'},120000);
    const active={running:true,offset:0,total:snapshot.rows.length,message:'正在读取保存的多维表格配置'};
    HANA_MAIL_BASE_ACTIVE.set(cacheKey,active);
    let job=options.job||{};
    try{
      if(!job.session){
        const saved=(await request('cache',{key:cacheKey})).value;
        if(!saved?.credential||!saved.base||!saved.table)throw Error('请先打开多维表格同步配置，选择凭证、链接和数据表并保存');
        if(saved.sync_mode&&saved.sync_mode!=='append')throw Error('保存的同步模式不支持，未自行改写配置');
        if(saved.pending){const old=await request('status',{session:saved.pending});if(!old.done||old.unknown||old.error)throw Error('之前的同步尚未核对，自动流程不会重新追加');}
        const synced=await credSync();if(synced===false)throw Error('无法读取所选凭证');
        const credential=credAll().find(c=>c.id===saved.credential&&c.hasSecret);
        if(!credential)throw Error('保存的应用凭证不可用，未改用其他凭证');
        const auth=await apiGet('/api/auth/oauth/session?app_id='+encodeURIComponent(credential.appId));
        if(!auth.success||auth.data?.status!=='ok'||!auth.data.state)throw Error('所选凭证用户授权不可用，请在配置中补充授权');
        check();onProgress('字段匹配与数据转换检查中…');
        const plan=await request('preview',{credential:saved.credential,state:auth.data.state,base:saved.base,table:saved.table,...snapshot,index_column:'',sync_mode:'append',context:{source:options.source||'发货清单总表 · 新邮件自动归集',credential_name:credential.name||'',base_name:saved.bases?.find(b=>b.token===saved.base)?.name||'',table_name:saved.table}});
        if(!plan.ready||!plan.session||plan.index_column)throw Error(plan.errors?.join('；')||'同步字段检查失败，未写入多维表格');
        job={session:plan.session,target:{credential:saved.credential,base:saved.base,table:saved.table},offset:0,newFields:0};
        await persist(job); // The session is durable before any record/schema write.
      }
      active.session=job.session;
      let state=await request('status',{session:job.session});
      if(state.unknown||state.error)throw Error('上次同步结果待核对，未重放写入：'+(state.error||'结果未知'));
      let offset=Number(state.synced)||0,newFields=Number(state.new_fields)||0;
      while(!state.done){
        check();onProgress('同步进度：已确认 '+offset+' / '+snapshot.rows.length+' 行');
        state=await request('execute',{session:job.session,offset,confirm:true});
        const next=Number(state.synced),fields=Number(state.new_fields)||0;
        if(!Number.isSafeInteger(next)||next<offset||next>snapshot.rows.length)throw Error('同步回执数量无效，已停止，需核对目标表');
        if(state.unknown||state.error)throw Error('同步未完成：'+(state.error||'本批结果未知'));
        active.offset=next;active.total=Number(state.total)||snapshot.rows.length;active.message='已确认 '+next+' / '+active.total+' 行 · 新增字段 '+fields;
        onProgress(active.message);await persist({...job,offset:next,newFields:fields});
        if(!state.done&&next===offset&&fields<=newFields)throw Error('同步无进展，已停止，未重复开启');
        offset=next;newFields=fields;
      }
      if(Number(state.synced)!==snapshot.rows.length||Number(state.total)!==snapshot.rows.length)throw Error('最终同步数量与发货清单不一致，需核对');
      active.done=true;active.message='同步完成 · 已确认 '+offset+' 行';onProgress(active.message);return state;
    }catch(e){active.error=e.message;active.message=e.message;throw e;}finally{active.running=false;}
  });
}
async function hanaBaseManualMailSync(options){
  const {cacheKey,account,check=()=>{},onProgress=()=>{}}=options;
  if(!account||!cacheKey)throw Error('缺少同步所属邮箱');
  if(!navigator.locks?.request)throw Error('浏览器不支持安全同步锁');
  return navigator.locks.request('platform.mail.collect.'+account,{ifAvailable:true},async lock=>{
    if(!lock)throw Error('已有归集或同步任务执行中，请等待完成');
    check();
    const key=JSON.stringify(['mail-manual-base-sync-v1',account]);
    const automatic=await mlCollectCacheGet(mlAutoTaskKey(account));
    if(automatic?.job?.sync?.session)throw Error('有自动同步尚未核对，请先完成或核对原自动任务');
    let stored=await mlCollectCacheGet(key);
    if(!stored){const snapshot=await options.snapshot();if(!snapshot?.rows?.length)throw Error('发货清单总表没有可同步数据，请先执行归集');stored={snapshot,job:null};}
    check();
    try{
      const result=await hanaBaseRunMailSaved({cacheKey,snapshot:stored.snapshot,job:stored.job,source:'发货清单总表 · 手动同步',check,onProgress,persist:async job=>{stored={...stored,job};await mlCollectCachePut(key,stored);}});
      await mlCollectCacheDelete(key);return result;
    }catch(e){throw e;}
  });
}
function hanaSapJobForm({el,request,lock,text,block,ready,closed,remember,forget,pending}){
  let id='',timer=0,view=null,detached=false;
  const gone=()=>detached||closed(),api=(action,session,extra={})=>request('job',{action,session,...extra});
  const action=(label,fn)=>{const b=el('job-action');el('job-actions').hidden=!label;b.textContent=label||'';b.disabled=false;b.onclick=label?async()=>{if(b.disabled)return;b.disabled=true;try{await fn();}catch(e){if(!gone())text('status',e.message);}finally{b.disabled=false;}}:null;};
  function schedule(ms=900){clearTimeout(timer);if(!gone())timer=setTimeout(refresh,ms);}
  function render(r){
    if(gone())return;view=r;id=r.session;
    const busy=!!r.running,n=Number(r.synced)||0,total=Number(r.total)||0;
    const ctx=r.context||{},target=[ctx.source, [ctx.base_name,ctx.table_name].filter(Boolean).join(' / ')].filter(Boolean).join(' → ');
    const info=[target,ctx.credential_name?'凭证：'+ctx.credential_name:'',ctx.query_limit?'查询上限：'+ctx.query_limit+' 行':'',ctx.date_filter?.field?'过滤：'+ctx.date_filter.field+' '+ctx.date_filter.start+' 至 '+ctx.date_filter.end:''].filter(Boolean).join(' · ');
    el('job-target').hidden=!info;el('job-target').textContent=info;
    action('',null);lock(busy);for(const node of el('sync-panel').querySelectorAll('.hb-field,.hb-date-filter-note,[data-identity],.hb-buttons'))node.style.display=busy?'none':'';el('start').textContent=busy?'同步中…':'立即同步';el('start').style.display='';
    el('stop').disabled=!!r.stopping;el('stop').textContent=r.stopping?'正在停止后续批次…':'停止后续批次';
    const state=busy?(r.stopping?'正在停止':'同步中'):r.ended?'已核对结束':r.done?'同步完成':r.unknown?'写入结果待核对':r.error?'同步失败':r.paused?'已暂停':'上次同步未完成';
    text('status',state+' · 已确认 '+n+' / '+(total||(!busy?'0':'待查询'))+' 行 · 新增字段 '+(r.new_fields||0)+' 个 · 已更新 '+(r.updated_rows||0)+' 行 · 已新增 '+(r.inserted_rows||0)+' 行'+(r.message?' · '+r.message:'')+(r.error?' · '+r.error:''));
    if(busy){block(true);schedule();return;}
    if(r.done||r.ended||(!r.started&&!r.unknown&&!r.error)){forget(id);block(false);void ready();return;}
    block(true);
    if(r.error||r.unknown){action('已核对目标表，结束此次同步',async()=>{
      if(!confirm('请先核对目标表。结束只关闭本次任务，不回滚、不补写，也不会删除历史。'))return;
      await request('note',{session:id,action:'acknowledged'});await refresh();
    });}else{action('从已确认位置继续同步',async()=>{render(await api('resume',id,{confirm:true}));});}
  }
  async function refresh(){if(gone())return false;
    try{let r=await api('status',id);if(gone())return false;
      if(!r&&id)throw Error('后台未返回任务状态');
      if(r){render(r);return !!r.running||(!r.done&&!r.ended&&!!r.started);}
      block(false);action('',null);if(!view)text('status','');void ready();return false;
    }catch(e){if(gone())return false;
      if(id&&/同步会话不存在/.test(e.message)){forget(id);id='';return refresh();}
      block(true);
      if(/请在本机页面使用\s*SAP\s*同步|请在运行服务的电脑上/.test(e.message)){
        text('status','当前页面未通过 SAP 本机访问校验，未提交或重试同步。请在运行后端的电脑上用启动窗口显示的本机地址打开页面，不要通过代理或另一台电脑访问。');
        action('重新检查访问状态',refresh);return true;
      }
      text('status','暂时无法读取后台进度，未重新提交任务：'+e.message);schedule(2500);return true;
    }
  }
  return {
    async restore(){id=pending();if(!id)return refresh();try{const active=await api('status','');if(gone())return true;if(active?.running){id=active.session;remember(id);render(active);return true;}}catch{}return refresh();},
    async start(input){if(gone())return;id='sap-job-'+Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,'0')).join('');remember(id);block(true);text('status','正在提交后台同步任务…');
      try{const r=await api('start',id,{confirm:true,input});remember(r.session);render(r);}catch(e){if(!gone()){text('status','提交未得到确认，正在核对原任务：'+e.message);schedule();}}},
    async pause(){if(gone()||!id)return;el('stop').disabled=true;try{await api('pause',id);if(!gone())el('stop').textContent='正在停止后续批次…';}catch(e){if(!gone())text('status',e.message);}},
    repaint(){if(view)render(view);},detach(){detached=true;clearTimeout(timer);}
  };
}
async function hanaBaseOpen(options={}){
  if(document.querySelector('.hana-base-dialog'))return;
  const isMail=options.module==='mail',snapshotSource=options.snapshot||(()=>hanaBaseSnapshot({allowTest:true})),snapshotFor=()=>{const raw=snapshotSource();return isMail?raw:hanaBaseApplyDateFilter(raw,readDateFilter());},sourceName=options.source||'SAP查询',cacheKey=options.cacheKey||'';
  const configOnly=isMail&&options.configOnly!==false;
  if(!configOnly&&isMail&&HANA_MAIL_BASE_ACTIVE.get(cacheKey)?.running){hanaBaseShowProgress(HANA_MAIL_BASE_ACTIVE.get(cacheKey));return;}
  // SAP always opens the same form and attaches it to the server-owned job.
  const pendingKey=isMail?'mail-base-pending-'+cacheKey:HANA_BASE_SESSION_KEY;
  const request=(path,body)=>{if(configOnly&&['preview','execute','note'].includes(path))throw Error('配置模式不能启动或修改同步任务');return hanaBaseRequest(path,{...body,...(isMail?{module:'mail',...(path==='preview'?{index_column:'',sync_mode:'append'}:{})}:{})});};
  const d=document.createElement('dialog');d.className='hana-alias-dialog hana-base-dialog';
  d.innerHTML=`<h3>同步多维表格</h3><div class="hb-tabs" role="tablist" aria-label="同步功能"><button role="tab" aria-selected="true" data-tab-sync class="active">同步数据</button><button role="tab" aria-selected="false" data-tab-history>同步历史</button></div><section data-sync-panel role="tabpanel"><p>立即同步会按设置的查询条数自动读取当前表最新数据，并分批增量同步全部字段。按字段映射里勾选的联合索引字段，一次性把目标表组合值加载到内存比对，组合值相同则更新原记录、组合值不存在才新增；同步前会复核并清理目标表的全空记录；业务数据按联合索引更新或新增，保留有内容的记录。</p>
    <label class="hb-field">应用凭证<select data-credential aria-label="同步应用凭证"><option value="">正在读取凭证…</option></select></label>
    <div class="hb-buttons"><button class="btn btn-light" data-auth hidden>设置用户授权</button></div>
    <p data-identity>选择凭证后自动复用凭证管理的用户授权，后台续期，无需重复授权。</p>
    <div class="hb-field"><span>多维表格</span><div class="hb-base-connection"><input type="text" data-base-input aria-label="多维表格连接" placeholder="粘贴飞书多维表格链接或输入 app_token" autocomplete="off" disabled><div class="hb-base-detected" data-base-detected role="status" hidden></div><input type="hidden" data-base aria-label="目标多维表格标识" value=""></div></div>
    <label class="hb-field">数据表<select data-table aria-label="目标数据表" disabled><option value="">先输入并检测多维表格连接</option></select></label>
    ${isMail?'':'<label class="hb-field">查询数量<span class="hb-query-limit"><input type="number" data-query-limit aria-label="同步查询数量" min="1" step="1" value="'+escapeHtml(String(typeof HANA_QUERY_LIMIT!=='undefined'?HANA_QUERY_LIMIT:20000))+'"><small>每次同步读取源表的最大行数</small></span></label>'}
    ${isMail?'':'<div class="hb-field hb-date-filter-field"><span>日期过滤</span><div class="hb-date-filter"><select data-date-filter-field aria-label="日期过滤字段"><option value="">不过滤</option></select><label data-date-filter-start-wrap>开始<input type="date" data-date-filter-start aria-label="过滤开始值" disabled></label><label data-date-filter-end-wrap>结束<input type="date" data-date-filter-end aria-label="过滤结束值" disabled></label></div></div><p class="hb-date-filter-note" data-date-filter-note>可选：全部字段均可选择，选中后根据实际内容识别日期或日期时间。</p>'}
    ${isMail?'':'<p data-job-target hidden></p><div data-job-actions hidden><button type="button" class="btn btn-light" data-job-action></button></div>'}
    <p data-inventory hidden></p><div data-preview class="hb-preview"></div><p data-status role="status" aria-live="polite" hidden></p>
    <div class="hana-alias-actions"><button class="btn btn-light" data-close>关闭</button><button class="btn btn-light" data-preview-button hidden style="display:none">同步前预览</button><button class="btn btn-primary" data-start disabled>立即同步</button>${isMail?'<button class="btn btn-primary" data-mail-sync hidden>同步</button>':''}<button class="btn btn-light" data-stop hidden>停止后续批次</button></div></section><section data-history-panel role="tabpanel" hidden><div class="hb-buttons"><button class="btn btn-light" data-history-refresh>刷新历史</button><span data-history-count></span></div><p data-history-status role="status" aria-live="polite"></p><div data-history-list></div><button class="btn btn-light" data-history-more hidden>加载更多历史</button><div data-history-detail></div><div class="hana-alias-actions"><button class="btn btn-light" data-history-close>关闭</button></div></section>`;
  d.querySelectorAll('button').forEach(b=>b.type='button');
  document.querySelector(isMail?'.ml-collect':'#tool-panel-hana').append(d);d.showModal();
  const isTest=!isMail&&(HANA_DEMO||HANA_LAST_DATA?.simulation);
  if(isTest)d.querySelector('[data-sync-panel]>p').textContent='当前来源为 SAP 测试数据，不是实际数据库查询。同步会清理目标表的全空记录，并按联合索引更新或新增测试数据，请选择专用测试表。';
  if(configOnly){d.querySelector('h3').textContent='多维表格同步配置';d.querySelector('[data-tab-sync]').textContent='配置';d.querySelector('[data-start]').textContent='保存';d.querySelector('[data-sync-panel]>p').textContent='这里只保存同步配置；点击“同步”则按已保存配置追加发货清单总表的全部行和字段。修改凭证或目标后请先点击“保存”，同步不会自动保存未提交的配置。';}
  const el=s=>d.querySelector('[data-'+s+']');let auth=null,plan=null,snapshot=null,signature='',seq=0,running=false,starting=false,stop=false,closed=false,authTimer=null,needsConsent=false,completed=false;
  const dateFields=isMail?[]:hanaBaseDateFields(typeof HANA_COLUMNS!=='undefined'?HANA_COLUMNS:[]);
  let dateDetection={field:'',kind:'',style:'iso',minute:false,loading:false,error:''},dateDetectSeq=0;
  function readDateFilter(){
    if(isMail)return null;
    const field=el('date-filter-field').value,detected=dateDetection.field===field?dateDetection:{};
    return hanaBaseNormalizeDateFilter({field,start:el('date-filter-start').value,end:el('date-filter-end').value,kind:detected.kind,style:detected.style,minute:detected.minute},dateFields);
  }
  async function detectFilterField(field){
    if(typeof hanaDetectDateFieldFormat==='function')return hanaDetectDateFieldFormat(field);
    const data=typeof HANA_LAST_DATA!=='undefined'?HANA_LAST_DATA:null,index=data?.columns?.findIndex(c=>String(c)===field);
    return hanaBaseDetectDateFormat(index>=0?data.rows.map(row=>row[index]):[]);
  }
  function readQueryLimit(){
    if(isMail)return null;
    const raw=el('query-limit').value.trim(),n=Number(raw);
    if(!/^\d+$/.test(raw)||!Number.isSafeInteger(n)||n<1)throw Error('查询数量必须是正整数');
    return n;
  }
  function queryLimitInvalid(){if(isMail)return false;try{readQueryLimit();return false;}catch{return true;}}
  function dateFilterInvalid(){if(isMail)return false;try{readDateFilter();return false;}catch{return true;}}
  function paintDateFilter(){
    if(isMail)return;
    const select=el('date-filter-field'),active=dateDetection.field===select.value?dateDetection:{kind:'',loading:false,error:''},kind=active.kind||'';
    select.disabled=running||active.loading;
    for(const name of ['start','end']){
      const input=el('date-filter-'+name);input.type=kind==='datetime'?'datetime-local':'date';input.step=kind==='datetime'?'60':'1';input.disabled=running||!kind||active.loading;
      el('date-filter-'+name+'-wrap').hidden=!kind;
    }
    el('date-filter-note').textContent=active.loading?'正在读取该字段的非空内容并识别格式…':active.error|| (kind==='datetime'?'已根据字段内容识别为日期时间，开始和结束均包含在同步范围内。':kind==='date'?'已根据字段内容识别为日期，开始和结束日期均包含在同步范围内。':'可选：全部字段均可选择，选中后根据实际内容识别日期或日期时间。');
  }
  async function detectDateField(){
    const field=el('date-filter-field').value,revision=++dateDetectSeq;
    dateDetection={field,kind:'',style:'iso',minute:false,loading:!!field,error:''};
    el('date-filter-start').value='';el('date-filter-end').value='';paintDateFilter();paintStart();
    if(!field){text('status','');return;}
    text('status','正在根据「'+(dateFields.find(c=>c.name===field)?.label||field)+'」的实际内容判定格式…');
    try{
      const detected=await detectFilterField(field);if(revision!==dateDetectSeq||closed)return;
      dateDetection={field,kind:detected.kind||'',style:detected.style||'iso',minute:detected.minute===true,loading:false,error:detected.kind?'':'该字段没有统一的日期或日期时间内容，不能按日期过滤'};
      text('status',dateDetection.kind?'已识别为'+(dateDetection.kind==='date'?'日期':'日期时间')+'，请填写起止范围。':dateDetection.error);
    }catch(e){if(revision!==dateDetectSeq||closed)return;dateDetection={field,kind:'',style:'iso',minute:false,loading:false,error:e.message};text('status',e.message);}
    paintDateFilter();paintStart();
  }
  if(!isMail){
    el('date-filter-field').innerHTML='<option value="">不过滤</option>'+dateFields.map(c=>`<option value="${escapeHtml(c.name)}">${escapeHtml(c.label)}（${escapeHtml(c.name)} · ${escapeHtml(c.type)}）</option>`).join('');
    paintDateFilter();
  }
  const targetReady=()=>!!(auth&&el('credential').value&&el('base').value&&el('table').value);
  let sapBlocked=!isMail;
  const startBlocked=()=>sapBlocked||running||starting||closed||!targetReady()||completed||queryLimitInvalid()||dateFilterInvalid()||(configOnly&&(baseLoading||needsConsent||mailSyncBusy));
  const paintStart=()=>{el('start').disabled=startBlocked();};
  const missingConsent=error=>{if(!/99991679/.test(error?.message||''))return false;needsConsent=true;el('auth').hidden=false;el('auth').textContent='补充用户授权';text('identity','已有用户授权尚未包含本次接口需要的权限。应用权限已开通时，只需补充用户授权；不会退出或撤销已有授权。');return true;};
  const text=(s,msg)=>{const node=el(s);node.textContent=msg;if(s==='inventory'||s==='status')node.hidden=!String(msg||'').trim();};
  const baseInput=el('base-input'),baseDetected=el('base-detected'),baseHidden=el('base');
  let baseLoading=false,baseTimer=null;
  const picker={refresh(){},close(){},destroy(){}};
  const setBaseHint=(message,kind='',title='')=>{baseDetected.hidden=!String(message||'').trim();baseDetected.className='hb-base-detected'+(kind?' '+kind:'');baseDetected.replaceChildren();
    if(kind==='ok'&&title){
      const row=document.createElement('span');row.className='hb-base-found';
      const icon=document.createElement('span');icon.className='hb-base-found-icon';icon.innerHTML=hanaBaseIcon();
      const copy=document.createElement('span');copy.className='hb-base-found-copy';
      const label=document.createElement('span');label.className='hb-base-found-label';label.textContent='已识别多维表格：';
      const name=document.createElement('strong');name.className='hb-base-found-name';name.textContent=title;
      copy.append(label,name);row.append(icon,copy);baseDetected.append(row);return;
    }
    baseDetected.textContent=message||'';
  };
  const placeholder=message=>{clearTimeout(baseTimer);baseInput.disabled=true;baseHidden.value='';bases=new Map();setBaseHint(message);paintStart();};
  let historySeq=0,historyOffset=0,historyBusy=false;
  const stateLabel={preview:'待开始（仅预览）',in_progress:'同步中',completed:'已完成',paused:'已停止后续批次',partial_failed:'部分成功/失败',failed:'失败',unknown:'结果待核对',ended:'已核对结束'};
  const time=sec=>sec?new Date(sec*1000).toLocaleString('zh-CN',{hour12:false}):'—';
  const targetName=row=>{const c=row.context||{};return (c.base_name||'多维表格')+' / '+(c.table_name||'数据表');};
  const showHistoryDetail=async id=>{text('history-status','正在读取同步事件…');try{const r=await request('history',{session:id});if(closed)return;const row=r.item;
    el('history-detail').innerHTML=`<h4>事件详情 · ${escapeHtml(targetName(row))}</h4><p>已确认 ${Number(row.synced)||0} / ${Number(row.total)||0} 行 · 新增字段 ${Number(row.new_fields)||0} 个${row.unknown?' · 未确认的批次不计入成功量':''}</p>`;
    if(!r.events?.length){const p=document.createElement('p');p.textContent='旧版本只保存同步摘要，暂无逐事件明细。';el('history-detail').append(p);}
    for(const e of r.events||[]){const line=document.createElement('div');line.className='hb-history-event';const at=document.createElement('small');at.textContent=time(e.at);const msg=document.createElement('span');msg.textContent=e.message;const count=document.createElement('small');count.textContent='本事件 '+(Number(e.rows)||0)+' 行 · 已确认累计 '+(Number(e.synced)||0)+' 行';line.append(at,msg,count);el('history-detail').append(line);}text('history-status','事件读取完成（只读本机历史，不请求SAP或飞书）');
  }catch(e){text('history-status',e.message);}};
  const loadHistory=async reset=>{if(historyBusy)return;historyBusy=true;const revision=++historySeq;if(reset){historyOffset=0;el('history-list').replaceChildren();el('history-detail').replaceChildren();}el('history-more').disabled=true;el('history-refresh').disabled=true;text('history-status','正在读取同步历史…');
    try{const r=await request('history',{offset:historyOffset});if(closed||revision!==historySeq)return;historyOffset=r.next_offset;el('history-more').hidden=!r.has_more;text('history-count','共 '+r.total+' 次同步');
      if(!r.items.length&&reset)text('history-list','暂无同步历史。开始同步后，会记录事件和已确认的数据量。');
      for(const row of r.items){const card=document.createElement('article');card.className='hb-history-item';card.innerHTML=`<div class="hb-history-heading"><strong>${escapeHtml(targetName(row))}</strong><span>${escapeHtml(stateLabel[row.state]||row.state)}</span></div><p>${escapeHtml(time(row.sync_at||row.created))} · 已同步 ${Number(row.synced)||0} / ${Number(row.total)||0} 行${row.upsert?' · 更新 '+(Number(row.updated_rows)||0)+' 行 · 新增 '+(Number(row.inserted_rows)||0)+' 行':''}</p>`;
        if(row.error){const p=document.createElement('p');p.className='hana-err';p.textContent=row.error;card.append(p);}const b=document.createElement('button');b.className='btn btn-light';b.textContent='查看事件';b.onclick=()=>showHistoryDetail(row.session);card.append(b);el('history-list').append(card);}
      text('history-status',r.unreadable?'有 '+r.unreadable+' 条本机历史无法读取，其余已显示。':'仅展示实际开始的同步记录，按同步时间倒序。');
    }catch(e){text('history-status',e.message);}finally{historyBusy=false;el('history-more').disabled=false;el('history-refresh').disabled=false;}
  };
  el('tab-sync').onclick=()=>{el('sync-panel').hidden=false;el('history-panel').hidden=true;el('tab-sync').classList.add('active');el('tab-history').classList.remove('active');el('tab-sync').setAttribute('aria-selected','true');el('tab-history').setAttribute('aria-selected','false');};
  el('tab-history').onclick=async()=>{picker.close();el('sync-panel').hidden=true;el('history-panel').hidden=false;el('tab-history').classList.add('active');el('tab-sync').classList.remove('active');el('tab-history').setAttribute('aria-selected','true');el('tab-sync').setAttribute('aria-selected','false');await loadHistory(true);};
  const backgroundNotify=message=>{if(closed&&typeof toast==='function'){try{toast(message,4000);}catch{}}};
  const finishClose=()=>{
    if(closed)return;
    const background=running||mailSyncBusy;
    closed=true;++seq;clearInterval(authTimer);if(!isMail)sapJob.detach();picker.destroy();
    try{if(d.open)d.close();}catch{}
    if(d.isConnected)d.remove();
    if(background&&typeof toast==='function'){try{toast('已关闭窗口，同步将在后台继续；可在同步历史中查看结果',4000);}catch{}}
  };
  el('history-refresh').onclick=()=>loadHistory(true);el('history-more').onclick=()=>loadHistory(false);el('history-close').onclick=finishClose;
  const clear=()=>{plan=null;snapshot=null;signature='';completed=false;el('preview').replaceChildren();paintStart();};
  if(!isMail){
    el('date-filter-field').addEventListener('change',()=>{++seq;clear();detectDateField();});
    for(const name of ['start','end'])el('date-filter-'+name).addEventListener('change',()=>{
      ++seq;clear();paintDateFilter();
      try{const filter=readDateFilter();text('status',filter?'将按 '+filter.label+'：'+filter.start+' 至 '+filter.end+' 过滤源数据。':'');}
      catch(e){text('status',e.message);}paintStart();
    });
    el('query-limit').addEventListener('change',()=>{
      ++seq;clear();
      try{const n=readQueryLimit();if(typeof HANA_QUERY_LIMIT!=='undefined')HANA_QUERY_LIMIT=n;try{localStorage.setItem('hana-query-limit-v1',String(n));}catch{}text('status','查询数量已设置为 '+n+' 条。');}
      catch(e){text('status',e.message);}paintStart();
    });
  }
  const lock=on=>{running=on;if(on){el('stop').disabled=false;picker.close();}for(const name of ['credential','auth','base-input','table','preview-button'])el(name).disabled=on;el('close').disabled=false;el('history-close').disabled=false;el('close').title=on?'关闭弹窗后同步继续在后台执行':'';el('history-close').title=el('close').title;baseInput.disabled=on||!auth||baseLoading;el('preview').style.display=on?'none':'';el('start').style.display=on?'none':'';if(!isMail){paintDateFilter();el('query-limit').disabled=on;}paintStart();el('stop').hidden=!on;};
  const authBody=()=>{if(!auth)throw Error('请先完成所选凭证的用户授权');return {...auth};};
  let bases=new Map();
  const clearBaseConnection=()=>{
    clearTimeout(baseTimer);++seq;baseLoading=false;bases=new Map();baseHidden.value='';
    el('table').disabled=true;el('table').innerHTML='<option value="">先输入并检测多维表格连接</option>';paintStart();
    if(!baseInput.value.trim()) setBaseHint(auth?'输入飞书多维表格链接或 app_token 后自动检测名称':'请先选择应用凭证');
  };
  const afterAuth=async()=>{
    baseLoading=false;baseInput.disabled=running||!auth;
    if(baseInput.value.trim()){await detectBase(baseInput.value);return;}
    paintStart();
    setBaseHint('输入飞书多维表格链接或 app_token 后自动检测名称');
    text('status','请输入多维表格连接，输入后会自动检测名称并加载数据表');
  };
  async function detectBase(rawInput,options={}){
    clearTimeout(baseTimer);clear();
    const raw=String(rawInput??baseInput.value??'').trim();
    const revision=++seq;baseLoading=false;baseHidden.value='';bases=new Map();
    el('table').disabled=true;el('table').innerHTML='<option value="">先输入并检测多维表格连接</option>';paintStart();
    if(!raw){setBaseHint(auth?'输入飞书多维表格链接或 app_token 后自动检测名称':'请先选择应用凭证');text('status','');return;}
    if(!auth){setBaseHint('请先选择应用凭证并完成用户授权');text('status','请先完成所选凭证的用户授权');return;}
    let token;
    try{token=hanaBaseToken(raw);}catch(e){setBaseHint(e.message,'bad');text('status',e.message);return;}
    baseLoading=true;baseInput.disabled=true;setBaseHint('正在检测多维表格名称…','busy');
    text('status','正在检测多维表格名称并读取数据表…');text('inventory','');
    try{
      const data=await request('tables',{...authBody(),base:token});
      if(revision!==seq||closed)return;
      baseLoading=false;
      const app=data.app&&typeof data.app==='object'?data.app:{};
      const name=String(app.name||app.app_name||'').trim()||token;
      const finalToken=String(app.app_token||token);
      bases=new Map([[finalToken,{token:finalToken,name,path:''}]]);
      baseHidden.value=finalToken;
      setBaseHint('已识别多维表格：'+name,'ok',name);
      const items=Array.isArray(data.items)?data.items:[];
      el('table').innerHTML='<option value="">请选择数据表</option>'+items.map(v=>`<option value="${escapeHtml(v.table_id)}">${escapeHtml(v.name)}</option>`).join('');
      el('table').disabled=running||!items.length;
      if(options.table&&items.some(v=>String(v.table_id)===String(options.table)))el('table').value=options.table;
      paintStart();
      text('status',items.length?'已检测到多维表格「'+name+'」，请选择数据表':'这个多维表格没有可选数据表');
      if(!configOnly)await persistChoice();
    }catch(e){
      if(revision!==seq||closed)return;
      baseLoading=false;bases=new Map();baseHidden.value='';
      setBaseHint('检测失败：'+e.message,'bad');missingConsent(e);text('status',e.message);paintStart();
    }finally{
      if(revision===seq&&!closed){baseLoading=false;baseInput.disabled=running||!auth;}
    }
  }
  let savedChoice={},localPending='';
  const clearPendingFlag=async(id='')=>{if(isMail){localPending='';await persistChoice();}else{const cur=localStorage.getItem(pendingKey);if(!id||cur===id)localStorage.removeItem(pendingKey);await persistChoice();}};
  const pendingAutoClearable=r=>!r||r.done||(!r.unknown&&Number(r.synced||0)===0&&(!r.started||!!r.error||!!r.paused));
  const lookupPending=async id=>{try{return {state:await request('status',{session:id})};}catch(e){if(/不存在|未找到|找不到/.test(e.message||''))return {missing:true};return {error:e};}};
  const sapTargetKey=()=>{if(isMail)return '';const id=typeof HANA_EDIT_ID!=='undefined'?String(HANA_EDIT_ID||''):'';const demo=typeof HANA_DEMO!=='undefined'&&HANA_DEMO;return 'platform.sap.base.target.v1:'+(demo?'demo':id);};
  const persistChoice=async()=>{
    if(configOnly)return;
    if(isMail){if(!cacheKey)return;const value={pending:localPending,credential:el('credential').value,base:el('base').value,base_input:baseInput.value,table:el('table').value,bases:[...bases.values()],source:sourceName,snapshot:(()=>{try{return snapshotFor()}catch{return savedChoice.snapshot||null}})()};await request('cache',{key:cacheKey,value});return;}
    const key=sapTargetKey();if(!key)return;
    const value={credential:el('credential').value,base:el('base').value,base_input:baseInput.value,table:el('table').value,bases:[...bases.values()]};
    try{localStorage.setItem(key,JSON.stringify(value));}catch{}
  };
  const rememberAuth=(c,data)=>{if(typeof credAuth!=='undefined'){credAuth.set(c.id,{name:data.name||'',state:data.state||auth?.state||'',autoRefresh:!!data.auto_refresh,expiresAt:Date.now()+(data.expires_in||0)*1000,uat:''});}if(typeof credNotifyChanged==='function')credNotifyChanged();};
  let authorizing=false;
  el('credential').onchange=async()=>{
    clearInterval(authTimer);authorizing=false;needsConsent=false;el('auth').textContent='设置用户授权';el('auth').disabled=false;
    ++seq;clear();auth=null;baseLoading=false;el('auth').hidden=true;bases.clear();baseInput.value='';placeholder('正在确认凭证授权…');el('table').disabled=true;el('table').innerHTML='<option value="">先输入并检测多维表格连接</option>';text('inventory','');text('status','');text('identity','正在读取所选凭证的用户授权…');
    const c=credAll().find(c=>c.id===el('credential').value);if(!c){placeholder('请选择应用凭证');text('identity','请选择应用凭证');return;}const revision=seq;
    try{const r=await apiGet('/api/auth/oauth/session?app_id='+encodeURIComponent(c.appId));if(revision!==seq||closed)return;
      if(!r.success)throw Error(r.message||'暂时无法读取后台授权，请稍后重试，不需要重复授权');
      if(r.data?.status==='ok'&&r.data?.state){auth={credential:c.id,state:r.data.state};rememberAuth(c,r.data);text('identity','用户：'+(r.data.name||'已授权')+' · 已复用后台授权'+(r.data.auto_refresh?' · 自动续期':'')+'，无需重复授权。');await afterAuth();}
      else {placeholder('请先完成用户授权');el('auth').hidden=false;text('identity','凭证管理中尚未设置用户授权；请先设置一次，之后自动复用并续期。');}
    }catch(e){if(revision!==seq||closed)return;placeholder('加载失败，请重新选择凭证');text('status',e.message);}
  };
  el('auth').onclick=async()=>{
    if(authorizing)return;
    const c=credAll().find(c=>c.id===el('credential').value);if(!c)return text('status','请先选择凭证');if(auth&&!needsConsent)return text('status','已复用后台用户授权，无需再次授权');
    const popup=window.open('about:blank','_blank');if(!popup)return text('status','浏览器阻止了授权窗口，请允许弹窗后再点击');
    const priorAuth=auth, supplement=needsConsent;
    authorizing=true;el('auth').disabled=true;
    clearInterval(authTimer);++seq;clear();placeholder('等待用户授权…');const revision=seq;
    try{const prior=await apiGet('/api/auth/oauth/session?app_id='+encodeURIComponent(c.appId));if(revision!==seq||closed){popup.close();authorizing=false;return;}if(!prior.success)throw Error(prior.message||'授权状态暂不可读取，请稍后重试');if(!supplement&&prior.data?.status==='ok'&&prior.data.state){popup.close();auth={credential:c.id,state:prior.data.state};rememberAuth(c,prior.data);el('auth').hidden=true;authorizing=false;el('auth').disabled=false;await afterAuth();return;}
      const r=await apiPost('/api/auth/oauth/start',{app_id:c.appId,cred_id:c.id,scopes:['offline_access','drive:drive:readonly','bitable:app']});if(revision!==seq||closed){popup.close();authorizing=false;return;}if(!r.success)throw Error(r.message||'授权无法发起');
      popup.location.href=typeof credNormalizeAuthorizationUrl==='function'?credNormalizeAuthorizationUrl(r.data.url):r.data.url;text('identity',supplement?'请在新窗口补充用户授权，将已开通的云盘读取权限授予当前账号；无需退出原授权。':'请在新窗口登录并授权。提示20027时，请检查所选应用的请求权限是否已开通并发布。');let ticks=0,inflight=false;
      authTimer=setInterval(async()=>{if(inflight)return;if(++ticks>600||revision!==seq||closed){clearInterval(authTimer);authorizing=false;el('auth').disabled=false;if(ticks>600)text('status','授权等待超时，尚未完成。已有授权不会被撤销；请检查权限配置后重试。');return;}inflight=true;
        try{const result=await apiGet('/api/auth/oauth/result?state='+encodeURIComponent(r.data.state));if(revision!==seq||closed)return;
          if(result.success&&result.data?.status==='ok'){clearInterval(authTimer);needsConsent=false;el('auth').textContent='设置用户授权';el('auth').hidden=true;auth={credential:c.id,state:r.data.state};rememberAuth(c,{...result.data,state:r.data.state});authorizing=false;el('auth').disabled=false;text('identity','用户：'+(result.data.name||'已授权')+' · 已保存至凭证管理，后续自动复用');await afterAuth();}
          else if(result.data?.status==='none'){clearInterval(authTimer);authorizing=false;el('auth').disabled=false;text('status','授权未完成或已过期，请重新授权');}
        }catch(e){clearInterval(authTimer);authorizing=false;el('auth').disabled=false;text('status',e.message);}finally{inflight=false;}
      },1800);
    }catch(e){popup.close();if(revision!==seq||closed)return;auth=priorAuth;authorizing=false;el('auth').disabled=false;baseInput.disabled=running||!auth;if(!auth)setBaseHint('授权未完成，请重试');text('status',e.message+'。原有用户授权未撤销。');}
  };
  const onBaseInput=()=>{
    clearTimeout(baseTimer);clear();baseHidden.value='';bases=new Map();
    el('table').disabled=true;el('table').innerHTML='<option value="">先输入并检测多维表格连接</option>';paintStart();
    const raw=baseInput.value.trim();
    if(!raw){baseInput.disabled=running||!auth;setBaseHint(auth?'输入飞书多维表格链接或 app_token 后自动检测名称':'请先选择应用凭证');text('status','');return;}
    if(!auth){setBaseHint('请先选择应用凭证并完成用户授权');text('status','请先完成所选凭证的用户授权');return;}
    baseInput.disabled=running||baseLoading;setBaseHint('等待自动检测…','busy');text('status','输入完成后自动检测多维表格名称并加载数据表…');
    baseTimer=setTimeout(()=>detectBase(baseInput.value),350);
  };
  baseInput.addEventListener('input',onBaseInput);
  baseInput.addEventListener('change',()=>{clearTimeout(baseTimer);if(baseHidden.value)return;detectBase(baseInput.value);});
  baseInput.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();clearTimeout(baseTimer);detectBase(baseInput.value);}});
  el('table').onchange=async()=>{++seq;clear();try{await persistChoice();if(isMail&&!configOnly&&el('table').value)await el('preview-button').onclick();}catch(e){text('status',e.message);}};
  const body=()=>({...authBody(),base:el('base').value,table:el('table').value,context:{credential_name:credAll().find(c=>c.id===el('credential').value)?.name||'',base_name:bases.get(el('base').value)?.name||'',table_name:el('table').selectedOptions[0]?.textContent||'',source:isMail?sourceName:(HANA_DEMO||HANA_LAST_DATA?.simulation?'[测试数据] ':'')+(HANA_RESULT_TABLE||'SQL查询')}});
  const paintPlan=p=>{const type={1:'文本',2:'数字',3:'单选',4:'多选',5:'日期',7:'复选框',13:'电话',15:'超链接'};
    const indexSources=Array.isArray(p.index_columns)&&p.index_columns.length?p.index_columns:(p.index_column?[p.index_column]:[]);
    const indexTargets=Array.isArray(p.index_targets)&&p.index_targets.length?p.index_targets:(p.index_target?[p.index_target]:[]);
    const indexInfo=indexSources.length?`<p class="hb-index-plan">联合索引：${indexSources.map((s,i)=>`${escapeHtml(s)} → ${escapeHtml(indexTargets[i]||'')}`).join('、')}；同步前一次性加载目标表组合值到内存比对，组合值已存在则更新原记录，不存在才新增；索引字段均为额外普通列，首页索引列自动生成「年-月-日-全局序号」。</p>`:'';
    const filterInfo=snapshot?.date_filter?`<p class="hb-index-plan">日期过滤：${escapeHtml(snapshot.date_filter.label)} · ${escapeHtml(snapshot.date_filter.start)} 至 ${escapeHtml(snapshot.date_filter.end)}（含起止）</p>`:'';
    const allSkipped=p.skipped||[];
    const fieldSkipped=allSkipped.filter(x=>!String(x).includes('无有效数据'));
    const blankSkipped=allSkipped.filter(x=>String(x).includes('无有效数据'));
    const skippedInfo=fieldSkipped.length?`<p class="hb-index-plan">以下字段未同步：${fieldSkipped.map(escapeHtml).join('、')}</p>`:'';
    const blankInfo=blankSkipped.length?`<p class="hb-index-plan">${escapeHtml(blankSkipped.join('、'))}，未生成空白记录。</p>`:'';
    const mapTable=`<div class="hb-map-wrap"><table class="hana-grid"><thead><tr><th>源字段</th><th>目标字段</th><th>格式</th><th>操作</th></tr></thead><tbody>${(p.mappings||[]).map(m=>`<tr><td>${escapeHtml(m.source+' / '+m.label)}</td><td>${escapeHtml(m.target)}</td><td>${escapeHtml(type[m.type]||'不支持 '+m.type)}</td><td>${m.index?'索引列':m.action==='create'?'新增字段':m.action==='rename'?'改名':'匹配已有'}</td></tr>`).join('')}</tbody></table></div>`;
    el('preview').innerHTML=`<p>本次 ${p.row_count} 行 · ${p.new_fields||0} 个缺少字段 · ${indexSources.length?'按联合索引更新或新增':'追加写入'}</p>${filterInfo}${indexInfo}${skippedInfo}${blankInfo}${mapTable}`;
    if(p.errors?.length){const list=document.createElement('ul');for(const error of p.errors){const li=document.createElement('li');li.textContent=error;list.append(li);}el('preview').append(list);}
    if(isMail&&p.sample?.length){const pre=document.createElement('pre');pre.textContent='转换后的前5行预览：\n'+JSON.stringify(p.sample.map(r=>r.fields),null,2);el('preview').append(pre);}
  };
  el('preview-button').onclick=async()=>{
    if(configOnly)return;
    try{clear();snapshot=snapshotFor();if(!isMail&&!snapshot.rows?.length)throw Error('当前日期范围内没有可同步数据');if(!el('base').value||!el('table').value)throw Error('请选择多维表格与数据表');const target=body(),revision=++seq;signature=JSON.stringify(snapshot);el('preview-button').disabled=true;text('status','只读匹配字段并转换数据，不写入目标表…');
      const p=await request('preview',{...target,...snapshot});if(revision!==seq||closed)return;if(JSON.stringify(snapshotFor())!==signature)throw Error('确认或源数据已变化，请重新立即同步');plan=p;paintPlan(p);paintStart();
      text('status',p.ready?(isMail?'校验通过。请点击「立即同步」写入目标表。':'校验通过。点击「立即同步」将先补齐字段，再按索引更新已有记录或新增缺失记录。'):'存在转换或字段冲突，未创建字段、未写记录；请调整字段或数据后重新同步');
    }catch(e){missingConsent(e);text('status',e.message);}finally{if(!closed)el('preview-button').disabled=false;}
  };
  async function executeSession(id,offset){
    const activeState={session:id,running:true,done:false,paused:false,offset:Number(offset)||0,total:Number(plan?.row_count)||0,error:'',message:'同步中 · 已确认 '+offset+' 行',startedAt:Date.now()};
    if(isMail)HANA_MAIL_BASE_ACTIVE.set(cacheKey,activeState);else HANA_BASE_ACTIVE=activeState;
    lock(true);stop=false;let lastNewFields=0;try{
      while(!stop){text('status','同步中 · 已确认 '+offset+' 行');if(activeState){activeState.offset=Number(offset)||0;activeState.message='同步中 · 已确认 '+offset+' 行';}
        const r=await request('execute',{session:id,offset,confirm:true});
        const skipped=Number(r.existing_skipped)||0;
        const nextNewFields=Number(r.new_fields)||0;
        const statusMsg=(r.done?'同步完成':nextNewFields>lastNewFields&&Number(r.synced)<=offset?'新增字段进度':'同步进度')+' · '+r.synced+' / '+r.total+' 行 · 新增字段 '+nextNewFields+' · 已更新 '+(Number(r.updated_rows)||0)+' 行 · 已新增 '+(Number(r.inserted_rows)||0)+' 行'+(skipped?' · 合并源重复 '+skipped+' 条':'')+(r.error?' · '+r.error:'');
        text('status',statusMsg);
        if(activeState){activeState.offset=Number(r.synced)||0;activeState.total=Number(r.total)||activeState.total;activeState.message=statusMsg;activeState.error=r.error||'';activeState.done=!!r.done;if(r.done||r.error)activeState.running=false;}
        if(r.error){completed=true;el('start').disabled=true;plan=null;backgroundNotify('后台同步未完成：'+r.error);return;}
        if(r.done){if(isMail){localPending='';await persistChoice();}else{if(localStorage.getItem(pendingKey)===id)localStorage.removeItem(pendingKey);await persistChoice();}plan=null;completed=!isMail;backgroundNotify('后台同步完成：已确认 '+r.synced+' / '+r.total+' 行');return;}
        const fieldProgress=nextNewFields>lastNewFields;
        if(r.synced<=offset&&!fieldProgress)throw Error('同步进度没有前进，已停止，请核对本次同步状态');
        if(fieldProgress)lastNewFields=nextNewFields;
        if(Number(r.synced)>offset)offset=Number(r.synced);
      }
      await request('note',{session:id,action:'paused'});
      text('status','已停止后续批次，已成功的数据和字段保留。刷新后可检查并继续未完成部分。');if(activeState){activeState.running=false;activeState.paused=true;activeState.message='已停止后续批次，已成功的数据和字段保留';}plan=null;completed=true;
    }catch(e){text('status',e.message+'。本次同步标识已保留，不要重新交付同一批数据。');if(activeState){activeState.running=false;activeState.error=e.message;activeState.message=e.message+'。本次同步标识已保留，请稍后核对同步状态';}plan=null;completed=true;backgroundNotify('后台同步中断，本次同步标识已保留，请稍后核对同步状态');}
    finally{if(activeState)activeState.running=false;lock(false);}
  }
  async function ensureSapDataForSync(){
    if(isMail)return;
    const table=typeof HANA_TABLE==='string'?HANA_TABLE:'';
    const busy=typeof HANA_QUERY_BUSY!=='undefined'&&HANA_QUERY_BUSY;
    if(busy)throw Error('当前查询尚未完成，请稍候再同步');
    if(!table)throw Error('请先在左侧选择要同步的表');
    if(typeof hanaQueryTable!=='function')throw Error('请先完成SAP查询，有结果后再同步');
    const queryLimit=readQueryLimit();
    if(typeof HANA_QUERY_LIMIT!=='undefined')HANA_QUERY_LIMIT=queryLimit;
    try{localStorage.setItem('hana-query-limit-v1',String(queryLimit));}catch{}
    const dateFilter=readDateFilter();
    text('status',(dateFilter?'正在按 '+dateFilter.label+' 的指定范围':'正在')+'读取当前表最新数据（最多 '+queryLimit+' 条）…');
    if(typeof HANA_LAST_DATA!=='undefined')HANA_LAST_DATA=null;
    if(typeof HANA_RESULT_TABLE!=='undefined')HANA_RESULT_TABLE='';
    await hanaQueryTable({dateFilter,queryLimit});
    if(readQueryLimit()!==queryLimit)throw Error('查询数量已改变，请重新同步');
    if(JSON.stringify(readDateFilter())!==JSON.stringify(dateFilter))throw Error('日期过滤条件已改变，请重新同步');
    if(typeof HANA_QUERY_BUSY!=='undefined'&&HANA_QUERY_BUSY)throw Error('当前查询尚未完成，请稍候再同步');
    if(typeof HANA_LAST_DATA==='undefined'||!HANA_LAST_DATA?.rows?.length||(typeof HANA_RESULT_TABLE!=='undefined'&&HANA_RESULT_TABLE!==table)){
      const err=document.querySelector('#hana-result .hana-err')?.textContent?.trim();
      throw Error(err||'未读取到当前表数据，请确认连接、查询数量或表内存在数据后重试');
    }
  }
  let mailSyncBusy=false;
  const syncButton=el('mail-sync');
  if(syncButton)syncButton.hidden=!configOnly;
  if(syncButton)syncButton.onclick=async()=>{
    const active=HANA_MAIL_BASE_ACTIVE.get(cacheKey);if(active?.running){text('status',active.message||'同步正在进行，请等待');return;}
    if(mailSyncBusy||starting)return;
    mailSyncBusy=true;el('start').disabled=true;
    const controls=['credential','auth','base-input','table'].map(name=>[el(name),el(name).disabled]);controls.forEach(([node])=>node.disabled=true);
    const progress=message=>{text('status',message);syncButton.textContent='同步中…';if(typeof options.onSyncProgress==='function')options.onSyncProgress(message);};
    try{
      const check=()=>{if(options.check)options.check();};check();
      const result=await hanaBaseManualMailSync({cacheKey,account:options.account,check,onProgress:progress,snapshot:snapshotFor});
      text('status','同步完成 · 已确认 '+result.synced+' / '+result.total+' 行，已追加到保存配置指定的数据表');
      if(typeof toast==='function')toast('发货清单总表同步完成');
    }catch(e){missingConsent(e);text('status','同步未完成：'+e.message+'；已确认数据保留，重试将核对原任务');}
    finally{mailSyncBusy=false;controls.forEach(([node,disabled])=>node.disabled=disabled);syncButton.textContent='同步';paintStart();}
  };
  el('start').onclick=async()=>{
    if(running||starting||el('start').disabled)return;
    starting=true;paintStart();
    try{
      if(configOnly){
        if(!targetReady()||baseLoading||needsConsent)throw Error('请完成凭证授权、多维表格检测并选择数据表后保存');
        if(!cacheKey)throw Error('缺少配置所属邮箱，未保存');
        const chosen={credential:el('credential').value,base:el('base').value,base_input:baseInput.value,table:el('table').value,bases:[...bases.values()]},revision=seq;
        el('close').disabled=true;el('history-close').disabled=true;
        for(const name of ['credential','auth','base-input','table'])el(name).disabled=true;
        try{
          // Read only the config record; preserve an existing unfinished sync marker.
          if(!navigator.locks?.request)throw Error('当前浏览器不支持安全配置锁，未保存');
          const result=await navigator.locks.request('platform.mail.base.'+cacheKey,{ifAvailable:true},async lock=>{
            if(!lock)throw Error('自动同步正在使用配置，请完成后再保存');
            const previous=await request('cache',{key:cacheKey});const value=hanaBaseMailConfigValue(previous.value,chosen);
            const response=await request('cache',{key:cacheKey,value});if(response.saved!==true)throw Error('未收到配置保存确认');return value;
          });
          if(revision!==seq||closed)throw Error('配置已保存，但页面已变化，请重新打开查看');
          savedChoice=result;text('status','配置已保存，后续可复用；本次没有启动同步或写入多维表格');
          if(typeof toast==='function')toast('多维表格同步配置已保存');
        }finally{for(const name of ['credential','auth','base-input','table'])el(name).disabled=false;el('close').disabled=false;el('history-close').disabled=false;}
        return;
      }
      if(!isMail){
        if(!HANA_SCHEMA||!HANA_TABLE||HANA_QUERY_BUSY||!HANA_COLUMNS?.length)throw Error('请先选择要同步的表，等字段加载完成后再开始');
        const limit=readQueryLimit(),filter=readDateFilter(),columns=HANA_COLUMNS.map(c=>({name:String(c.name),label:hanaColumnLabel(c.name,HANA_TABLE),hana_type:c.type||''}));
        const input={...body(),columns,index_columns:hanaIndexColumns(HANA_TABLE)};
        if(!input.index_columns.length)throw Error('请先在字段映射中选择一个或多个索引字段');
        input.context.query_limit=limit;input.context.date_filter=filter?{field:filter.name,start:filter.start,end:filter.end}:null;
        input.context.source=(HANA_DEMO?'[测试数据] ':'')+HANA_SCHEMA+'.'+HANA_TABLE;
        if(HANA_DEMO){input.test_rows=hanaBaseApplyDateFilter({columns,rows:hanaDemoQuery(limit).rows},filter?{...filter,field:filter.name}:null).rows;}
        else{const conn=hanaCheckForm();if(!conn)throw Error('请先选择可用的 SAP 数据库连接');const where=filter?hanaBaseDateFilterWhere({...filter,field:filter.name},HANA_COLUMNS):'';input.query={...conn,limit,sql:`SELECT TOP ${limit} * FROM ${hanaSqlIdent(HANA_SCHEMA)}.${hanaSqlIdent(HANA_TABLE)}${where?' WHERE '+where:''}`};}
        await sapJob.start(input);return;
      }
      if(!plan?.ready||JSON.stringify(snapshotFor())!==signature){
        await el('preview-button').onclick();
        if(!plan?.ready)return;
      }
      if(JSON.stringify(snapshotFor())!==signature)throw Error('源数据、测试写入确认或字段已改变，请重新同步');
      let pendingNow=isMail?localPending:localStorage.getItem(pendingKey);
      if(pendingNow){const look=await lookupPending(pendingNow);if(look.missing||(look.state&&pendingAutoClearable(look.state))){await clearPendingFlag(pendingNow);pendingNow='';}else if(look.error){throw Error('无法确认上次同步状态：'+look.error.message);}}
      if(pendingNow)throw Error('仍有未核对的同步，请先点击上方「检查上次同步状态」核对并结束后再同步');
      if(isMail)localPending=plan.session;else localStorage.setItem(pendingKey,plan.session);await persistChoice();
      await executeSession(plan.session,0);
    }catch(e){text('status',e.message);}
    finally{starting=false;paintStart();}
  };
  const blockSap=on=>{sapBlocked=on;el('credential').disabled=on||running;paintStart();};
  const sapJob = isMail ? null : hanaSapJobForm({el,request,lock,text,paintStart,ready:()=>loadForm(),block:blockSap,closed:()=>closed,remember:id=>localStorage.setItem(pendingKey,id),forget:id=>{if(localStorage.getItem(pendingKey)===id)localStorage.removeItem(pendingKey);},pending:()=>localStorage.getItem(pendingKey)||''});
  el('stop').onclick=()=>{if(sapJob){sapJob.pause();return;}stop=true;el('stop').disabled=true;};
  el('close').onclick=finishClose;d.addEventListener('cancel',()=>setTimeout(finishClose,0));
  d.addEventListener('close',finishClose,{once:true});
  let formLoading=null;
  // List saved credential names independently of job discovery. Do not start OAuth,
  // inspect the target table or unlock a write until the job state is known.
  const credentialsLoading=(async()=>{
    try{
      if(await credSync()===false)throw Error('凭证管理暂不可用');
      if(closed)return;
      const cs=credAll().filter(c=>(c.kind||'app')==='app'&&c.hasSecret);
      el('credential').innerHTML='<option value="">'+(cs.length?'请选择已保存的应用凭证':'暂无已保存的应用凭证')+'</option>'+cs.map(c=>`<option value="${escapeHtml(c.id)}">${escapeHtml(c.name||c.appId)}</option>`).join('');
      if(!cs.length)text('identity','凭证管理中没有已保存密钥的自建应用，请先添加凭证。');
    }catch(e){if(!closed){el('credential').innerHTML='<option value="">凭证读取失败</option>';text('identity','凭证读取失败：'+e.message);}}
  })();
  if(!isMail){
    blockSap(true);
    // Recover even without the old tab, a selected SAP table, or a working OAuth connection.
    if(await sapJob.restore())return;
    if(closed)return;
  }
  function loadForm(){return formLoading ||= fillForm();}
  async function fillForm(){
  if(closed)return;
  await credentialsLoading;if(closed)return;
  if(isMail&&cacheKey){try{const cached=await request('cache',{key:cacheKey});savedChoice=cached.value||{};localPending=savedChoice.pending||'';if(savedChoice.credential&&[...el('credential').options].some(o=>o.value===savedChoice.credential)){el('credential').value=savedChoice.credential;await el('credential').onchange();if(savedChoice.base){baseInput.value=savedChoice.base_input||savedChoice.base;await detectBase(savedChoice.base,{table:savedChoice.table});}}}catch(e){text('status','本地缓存读取失败：'+e.message);}}
  else if(!isMail){try{const key=sapTargetKey();const cached=key?JSON.parse(localStorage.getItem(key)||'null'):null;savedChoice=cached&&typeof cached==='object'?cached:{};if(savedChoice.credential&&[...el('credential').options].some(o=>o.value===savedChoice.credential)){el('credential').value=savedChoice.credential;await el('credential').onchange();if(savedChoice.base||savedChoice.base_input){baseInput.value=savedChoice.base_input||savedChoice.base||'';await detectBase(savedChoice.base||savedChoice.base_input,{table:savedChoice.table});}}}catch(e){text('status','历史同步目标读取失败：'+e.message);}}
  if(!isMail)sapJob.repaint();
  }
  await loadForm();
  if(!isMail)return;
  let pending=configOnly?'':isMail?localPending:localStorage.getItem(pendingKey);
  if(pending){
    const look=await lookupPending(pending);
    if(look.missing||(look.state&&pendingAutoClearable(look.state))){await clearPendingFlag(pending);text('status','已自动清理上次未成功同步的待处理标记'+(look.state?'（已同步 '+Number(look.state.synced||0)+' / '+Number(look.state.total||0)+' 行）':''));pending='';}
  }
  if(pending){const b=document.createElement('button');b.className='btn btn-light';b.textContent='检查上次同步状态';el('inventory').after(b);b.onclick=async()=>{try{const r=await request('status',{session:pending});text('status','上次同步 '+r.synced+' / '+r.total+' 行'+(r.error?' · '+r.error:''));if(r.done){await clearPendingFlag(pending);b.remove();}else if(!r.error&&!r.unknown){b.textContent='继续上次未完成批次';b.onclick=()=>executeSession(pending,r.synced);}else {text('status','上次同步结果未知或失败 · '+r.synced+' / '+r.total+' 行。请在目标表核对，未自动重试或重新追加。'+(r.error||''));const end=document.createElement('button');end.className='btn btn-light';end.textContent=r.started?'已核对目标表，结束此次同步':'结束未写入的同步';end.onclick=async()=>{if(r.started&&!confirm('请确认已在目标表核对新增字段及记录，并自行保留未完成的数据范围。结束只移除本机待处理标记，不删除记录、不回滚、不自动重试。'))return;try{await request('note',{session:pending,action:'acknowledged'});}catch(e){text('status',e.message);return;}await clearPendingFlag(pending);end.remove();b.remove();text('status','已结束此次同步，原有成功数据保留；重新同步只选择未完成数据，避免重复追加。');};b.after(end);}}catch(e){text('status',e.message);}};}
}
