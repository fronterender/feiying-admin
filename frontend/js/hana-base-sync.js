/* SAP snapshot -> Base, selected user authorization. No real writes before confirmation. */
function hanaBaseUpdateAction(){
  const b=document.getElementById('hana-base-sync');if(b)b.title=HANA_LAST_DATA?.rows?.length?'同步当前查询结果与显示字段':'先查询数据，再同步至多维表格';
}
function hanaBaseSnapshot(){
  if(HANA_DEMO||HANA_LAST_DATA?.simulation)throw Error('模拟数据不能同步到真实多维表格');
  if(HANA_QUERY_BUSY||!HANA_LAST_DATA?.rows?.length)throw Error('请先完成SAP查询，有结果后再同步');
  if(HANA_LAST_DATA.truncated)throw Error('当前查询结果被截断，请调整查询范围后再同步，避免漏数据');
  const table=HANA_RESULT_TABLE;
  if(table&&HANA_LAST_DATA.month!==undefined&&hanaField('hana-month')!==HANA_RESULT_MONTH)throw Error('月份已改变，请重新查询后同步');
  const cols=HANA_LAST_DATA.columns||[];
  const indices=cols.map((n,i)=>[String(n),i]).filter(([n])=>!table||hanaFieldVisible(n,table));
  if(!indices.length)throw Error('没有选中显示字段');
  return {columns:indices.map(([name])=>({name,label:table?hanaColumnLabel(name,table):name,hana_type:table?(HANA_COLUMNS.find(c=>String(c.name)===name)?.type||''):''})),rows:HANA_LAST_DATA.rows.map(row=>indices.map(([,i])=>row[i]??null)),simulation:false};
}
function hanaBaseToken(raw){
  raw=String(raw||'').trim();if(/^[A-Za-z0-9_-]{1,256}$/.test(raw))return raw;
  const u=new URL(raw);const p=u.pathname.split('/').filter(Boolean);
  if(!/^https:$/.test(u.protocol)||!(u.hostname==='feishu.cn'||u.hostname.endsWith('.feishu.cn')||u.hostname==='larksuite.com'||u.hostname.endsWith('.larksuite.com')))throw Error('请输入飞书多维表格链接');
  if(!['base','bitable'].includes(p[0])||!/^[A-Za-z0-9_-]{1,256}$/.test(p[1]||''))throw Error('请使用多维表格/base/或/bitable/链接（不是知识库节点链接）');return p[1];
}
async function hanaBaseRequest(path,body){
  const r=await fetch(API_BASE+'/api/tools/hana/base/'+path,{method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',body:JSON.stringify(body)});
  if(r.status===404||r.status===405)throw Error('当前运行服务未启用多维表格同步接口，需要运行更新后的后端程序；刷新页面不能替代后端更新');
  if(!r.ok)throw Error('多维表格同步接口失败（HTTP '+r.status+'），请核对本次同步状态后再继续');
  const v=await r.json();if(!v.success)throw Error(v.message||'多维表格同步失败');return v.data;
}
const HANA_BASE_SESSION_KEY=location.pathname.endsWith('/hana-base-selftest.html')?'hana-base-selftest-session-v1':'hana-base-pending-session-v1'; // Opaque handle only, never rows or credentials.
async function hanaBaseOpen(options={}){
  if(document.querySelector('.hana-base-dialog'))return;
  const isMail=options.module==='mail',snapshotFor=options.snapshot||hanaBaseSnapshot,sourceName=options.source||'SAP查询',cacheKey=options.cacheKey||'';
  const pendingKey=isMail?'mail-base-pending-'+cacheKey:HANA_BASE_SESSION_KEY;
  const request=(path,body)=>hanaBaseRequest(path,{...body,...(isMail?{module:'mail'}:{})});
  const d=document.createElement('dialog');d.className='hana-alias-dialog hana-base-dialog';
  d.innerHTML=`<h3>同步多维表格</h3><div class="hb-tabs" role="tablist" aria-label="同步功能"><button role="tab" aria-selected="true" data-tab-sync class="active">同步数据</button><button role="tab" aria-selected="false" data-tab-history>同步历史</button></div><section data-sync-panel role="tabpanel"><p>同步当前SAP查询返回的全部行、勾选显示的字段。按显示别名或原字段名精确匹配；缺字段先新增。每次追加记录，不覆盖、不删除旧记录。</p>
    <label class="hb-field">应用凭证<select data-credential aria-label="同步应用凭证"><option value="">正在读取凭证…</option></select></label>
    <div class="hb-buttons"><button class="btn btn-light" data-auth hidden>设置用户授权</button><button class="btn btn-light" data-load disabled>读取可见多维表格</button></div>
    <p data-identity>选择凭证后自动复用凭证管理的用户授权，后台续期，无需重复授权。</p>
    <label class="hb-field">多维表格<select data-base aria-label="目标多维表格" disabled><option value="">先选择凭证并完成用户授权</option></select></label>
    <div class="hb-buttons"><input data-link placeholder="可补充已有多维表格链接" aria-label="补充多维表格链接"><button class="btn btn-light" data-add>验证链接</button></div>
    <label class="hb-field">数据表<select data-table aria-label="目标数据表" disabled><option value="">先选择多维表格</option></select></label>
    <p data-inventory></p><div data-preview class="hb-preview"></div><p data-status role="status" aria-live="polite"></p>
    <div class="hana-alias-actions"><button class="btn btn-light" data-close>关闭</button><button class="btn btn-light" data-preview-button>同步前预览</button><button class="btn btn-primary" data-start disabled>开始同步</button><button class="btn btn-light" data-stop hidden>停止后续批次</button></div></section><section data-history-panel role="tabpanel" hidden><div class="hb-buttons"><button class="btn btn-light" data-history-refresh>刷新历史</button><span data-history-count></span></div><p data-history-status role="status" aria-live="polite"></p><div data-history-list></div><button class="btn btn-light" data-history-more hidden>加载更多历史</button><div data-history-detail></div><div class="hana-alias-actions"><button class="btn btn-light" data-history-close>关闭</button></div></section>`;
  d.querySelectorAll('button').forEach(b=>b.type='button');
  document.querySelector(isMail?'.ml-collect':'#tool-panel-hana').append(d);d.showModal();
  if(isMail)d.querySelector('[data-sync-panel]>p').textContent='同步当前邮件归集页签的全部结果，不仅是当前显示的一页。已授权凭证直接复用；未授权先完成一次用户授权。按字段名匹配并转换，缺字段先新增，每次追加，不覆盖或删除。';
  const el=s=>d.querySelector('[data-'+s+']');let auth=null,plan=null,snapshot=null,signature='',seq=0,running=false,stop=false,closed=false,authTimer=null;
  const text=(s,msg)=>{el(s).textContent=msg;};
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
    try{const r=await request('history',{offset:historyOffset});if(closed||revision!==historySeq)return;historyOffset=r.next_offset;el('history-more').hidden=!r.has_more;text('history-count','共 '+r.total+' 次同步/预览');
      if(!r.items.length&&reset)text('history-list','暂无同步历史。开始同步后，会记录事件和已确认的数据量。');
      for(const row of r.items){const card=document.createElement('article');card.className='hb-history-item';card.innerHTML=`<div class="hb-history-heading"><strong>${escapeHtml(targetName(row))}</strong><span>${escapeHtml(stateLabel[row.state]||row.state)}</span></div><p>${escapeHtml(time(row.created))}${row.context?.credential_name?' · '+escapeHtml(row.context.credential_name):''}${row.context?.source?' · 来源 '+escapeHtml(row.context.source):''}</p><div class="hb-history-volume"><span>计划 ${Number(row.total)||0} 行</span><span>已确认 ${Number(row.synced)||0} 行</span><span>待处理/待核对 ${Number(row.remaining)||0} 行</span><span>新增字段 ${Number(row.new_fields)||0} 个</span></div>`;
        if(row.error){const p=document.createElement('p');p.className='hana-err';p.textContent=row.error;card.append(p);}const b=document.createElement('button');b.className='btn btn-light';b.textContent='查看事件';b.onclick=()=>showHistoryDetail(row.session);card.append(b);el('history-list').append(card);}
      text('history-status',r.unreadable?'有 '+r.unreadable+' 条本机历史无法读取，其余已显示。':'历史按开始时间倒序，成功数据量仅统计已确认写入的记录。');
    }catch(e){text('history-status',e.message);}finally{historyBusy=false;el('history-more').disabled=false;el('history-refresh').disabled=false;}
  };
  el('tab-sync').onclick=()=>{el('sync-panel').hidden=false;el('history-panel').hidden=true;el('tab-sync').classList.add('active');el('tab-history').classList.remove('active');el('tab-sync').setAttribute('aria-selected','true');el('tab-history').setAttribute('aria-selected','false');};
  el('tab-history').onclick=async()=>{el('sync-panel').hidden=true;el('history-panel').hidden=false;el('tab-history').classList.add('active');el('tab-sync').classList.remove('active');el('tab-history').setAttribute('aria-selected','true');el('tab-sync').setAttribute('aria-selected','false');await loadHistory(true);};
  el('history-refresh').onclick=()=>loadHistory(true);el('history-more').onclick=()=>loadHistory(false);el('history-close').onclick=()=>{if(!running)d.close();};
  const clear=()=>{plan=null;snapshot=null;signature='';el('start').disabled=true;el('preview').replaceChildren();};
  const lock=on=>{running=on;if(on)el('stop').disabled=false;for(const name of ['credential','auth','load','base','link','add','table','preview-button','close'])el(name).disabled=on;el('history-close').disabled=on;el('start').disabled=on||!plan?.ready;el('stop').hidden=!on;};
  const renderBases=items=>{const selected=el('base').value;el('base').innerHTML='<option value="">请选择多维表格</option>'+items.map(v=>`<option value="${escapeHtml(v.token)}">${escapeHtml(v.name+' · '+v.path)}</option>`).join('');el('base').value=selected;el('base').disabled=!auth;};
  const authBody=()=>{if(!auth)throw Error('请先完成所选凭证的用户授权');return {...auth};};
  const loadTables=async token=>{
    clear();const revision=++seq;el('table').disabled=true;el('table').innerHTML='<option value="">读取数据表…</option>';text('status','正在读取目标数据表…');
    try{const data=await request('tables',{...authBody(),base:token});if(revision!==seq||closed)return;
      el('table').innerHTML='<option value="">请选择数据表</option>'+data.items.map(v=>`<option value="${escapeHtml(v.table_id)}">${escapeHtml(v.name)}</option>`).join('');el('table').disabled=false;text('status',data.items.length?'请选择要追加记录的数据表':'这个多维表格没有可选数据表');
    }catch(e){if(revision===seq)text('status',e.message);}
  };
  let bases=new Map();
  const discover=async()=>{
    clear();const revision=++seq;const a=authBody();el('load').disabled=true;const errors=[],queue=[{kind:'search',path:'可见搜索'},{kind:'drive',path:'我的云空间'},{kind:'spaces',path:'知识空间'},{kind:'wiki',token:'my_library',path:'我的文档库'}],seen=new Set();bases=new Map();renderBases([]);let pages=0;
    try{while(queue.length&&revision===seq&&!closed){const cursor=queue.shift();const key=JSON.stringify([cursor.kind,cursor.token||'',cursor.parent||'',cursor.page||'']);if(seen.has(key))continue;seen.add(key);
      text('inventory','读取可见多维表格中 · '+pages+' 页 · '+bases.size+' 个，尚未完整');
      try{const data=await request('discover',{...a,cursor});if(revision!==seq||closed)return;
        for(const item of data.items||[]){if(item.token&&!bases.has(item.token))bases.set(item.token,item);}queue.push(...(data.children||[]));pages++;renderBases([...bases.values()]);
      }catch(e){errors.push((cursor.path||cursor.kind)+'：'+e.message);if(e.message.includes('未启用多维表格同步接口'))break;}
    }
    if(revision!==seq||closed)return;text('inventory',(errors.length?'部分读取完成':'可访问目录读取完成')+' · '+bases.size+' 个多维表格。'+(errors.length?'以下范围未完整：'+errors.join('；'):'不代表整个组织的全部表格；独立共享但未被索引的表格可补充链接。'));
    text('status',bases.size?'请选择多维表格与其中的数据表':'没有读到可见多维表格，请检查用户授权和权限，或补充目标链接');
      if(isMail&&savedChoice.credential===el('credential').value&&savedChoice.base&&bases.has(savedChoice.base)){el('base').value=savedChoice.base;await loadTables(savedChoice.base);if([...el('table').options].some(o=>o.value===savedChoice.table))el('table').value=savedChoice.table;}if(isMail&&!localPending)await persistChoice();
    }finally{if(revision===seq&&!closed)el('load').disabled=!auth;}
  };
  let savedChoice={},localPending='';
  const persistChoice=async()=>{if(!isMail||!cacheKey)return;const value={pending:localPending,credential:el('credential').value,base:el('base').value,table:el('table').value,bases:[...bases.values()],source:sourceName,snapshot:(()=>{try{return snapshotFor()}catch{return savedChoice.snapshot||null}})()};await request('cache',{key:cacheKey,value});};
  const rememberAuth=(c,data)=>{if(typeof credAuth!=='undefined'){credAuth.set(c.id,{name:data.name||'',state:data.state||auth?.state||'',autoRefresh:!!data.auto_refresh,expiresAt:Date.now()+(data.expires_in||0)*1000,uat:''});}if(typeof credNotifyChanged==='function')credNotifyChanged();};
  let authorizing=false;
  el('credential').onchange=async()=>{
    clearInterval(authTimer);authorizing=false;el('auth').disabled=false;
    ++seq;clear();auth=null;el('auth').hidden=true;bases.clear();renderBases([]);el('load').disabled=true;el('table').disabled=true;el('table').innerHTML='<option value="">先选择多维表格</option>';text('inventory','');
    const c=credAll().find(c=>c.id===el('credential').value);if(!c){text('identity','请选择应用凭证');return;}const revision=seq;
    try{const r=await apiGet('/api/auth/oauth/session?app_id='+encodeURIComponent(c.appId));if(revision!==seq||closed)return;
      if(!r.success)throw Error(r.message||'暂时无法读取后台授权，请稍后重试，不需要重复授权');
      if(r.data?.status==='ok'&&r.data?.state){auth={credential:c.id,state:r.data.state};rememberAuth(c,r.data);text('identity','用户：'+(r.data.name||'已授权')+' · 已复用后台授权'+(r.data.auto_refresh?' · 自动续期':'')+'，无需重复授权。');el('load').disabled=false;await discover();}
      else {el('auth').hidden=false;text('identity','凭证管理中尚未设置用户授权；请先设置一次，之后自动复用并续期。');}
    }catch(e){text('status',e.message);}
  };
  el('auth').onclick=async()=>{
    if(authorizing)return;
    const c=credAll().find(c=>c.id===el('credential').value);if(!c)return text('status','请先选择凭证');if(auth)return text('status','已复用后台用户授权，无需再次授权');
    const popup=window.open('about:blank','_blank');if(!popup)return text('status','浏览器阻止了授权窗口，请允许弹窗后再点击');
    authorizing=true;el('auth').disabled=true;
    clearInterval(authTimer);++seq;clear();auth=null;el('load').disabled=true;const revision=seq;
    try{const prior=await apiGet('/api/auth/oauth/session?app_id='+encodeURIComponent(c.appId));if(revision!==seq||closed){popup.close();authorizing=false;return;}if(!prior.success)throw Error(prior.message||'授权状态暂不可读取，请稍后重试');if(prior.data?.status==='ok'&&prior.data.state){popup.close();auth={credential:c.id,state:prior.data.state};rememberAuth(c,prior.data);el('auth').hidden=true;authorizing=false;el('auth').disabled=false;await discover();return;}
      const r=await apiPost('/api/auth/oauth/start',{app_id:c.appId,cred_id:c.id,scopes:['offline_access','search:docs:read','drive:drive.metadata:readonly','wiki:wiki:readonly','bitable:app']});if(revision!==seq||closed){popup.close();authorizing=false;return;}if(!r.success)throw Error(r.message||'授权无法发起');
      popup.location.href=typeof credNormalizeAuthorizationUrl==='function'?credNormalizeAuthorizationUrl(r.data.url):r.data.url;text('identity','请在新窗口登录并授权。提示20027时，需先在该应用后台开通offline_access及请求的业务权限并发布生效，刷新不能解决。');let ticks=0,inflight=false;
      authTimer=setInterval(async()=>{if(inflight)return;if(++ticks>600||revision!==seq||closed){clearInterval(authTimer);authorizing=false;el('auth').disabled=false;if(ticks>600)text('status','授权等待超时，尚未完成。已有授权不会被撤销；请检查权限配置后重试。');return;}inflight=true;
        try{const result=await apiGet('/api/auth/oauth/result?state='+encodeURIComponent(r.data.state));if(revision!==seq||closed)return;
          if(result.success&&result.data?.status==='ok'){clearInterval(authTimer);el('auth').hidden=true;auth={credential:c.id,state:r.data.state};rememberAuth(c,{...result.data,state:r.data.state});authorizing=false;el('auth').disabled=false;text('identity','用户：'+(result.data.name||'已授权')+' · 已保存至凭证管理，后续自动复用');el('load').disabled=false;await discover();}
          else if(result.data?.status==='none'){clearInterval(authTimer);authorizing=false;el('auth').disabled=false;text('status','授权未完成或已过期，请重新授权');}
        }catch(e){clearInterval(authTimer);authorizing=false;el('auth').disabled=false;text('status',e.message);}finally{inflight=false;}
      },1800);
    }catch(e){popup.close();authorizing=false;el('auth').disabled=false;text('status',e.message);}
  };
  el('load').onclick=()=>discover().catch(e=>text('status',e.message));
  el('base').onchange=()=>{if(el('base').value)loadTables(el('base').value);else{++seq;clear();el('table').disabled=true;el('table').innerHTML='<option value="">先选择多维表格</option>';}};
  el('table').onchange=async()=>{++seq;clear();try{await persistChoice();if(isMail&&el('table').value)await el('preview-button').onclick();}catch(e){text('status',e.message);}};  el('add').onclick=async()=>{try{const token=hanaBaseToken(el('link').value);const data=await request('tables',{...authBody(),base:token});bases.set(token,{token,name:data.app?.name||'已验证多维表格',path:'补充链接'});renderBases([...bases.values()]);el('base').value=token;await loadTables(token);}catch(e){text('status',e.message);}};
  const body=()=>({...authBody(),base:el('base').value,table:el('table').value,context:{credential_name:credAll().find(c=>c.id===el('credential').value)?.name||'',base_name:bases.get(el('base').value)?.name||'',table_name:el('table').selectedOptions[0]?.textContent||'',source:isMail?sourceName:(HANA_RESULT_TABLE||'SQL查询')}});
  const paintPlan=p=>{const type={1:'文本',2:'数字',3:'单选',4:'多选',5:'日期',7:'复选框',13:'电话',15:'超链接'};
    el('preview').innerHTML=`<p>本次 ${p.row_count} 行 · ${p.new_fields||0} 个缺少字段 · 追加写入</p><div class="hb-map-wrap"><table class="hana-grid"><thead><tr><th>源字段</th><th>目标字段</th><th>格式</th><th>操作</th></tr></thead><tbody>${(p.mappings||[]).map(m=>`<tr><td>${escapeHtml(m.source+' / '+m.label)}</td><td>${escapeHtml(m.target)}</td><td>${escapeHtml(type[m.type]||'不支持 '+m.type)}</td><td>${m.action==='create'?'新增字段':'匹配已有'}</td></tr>`).join('')}</tbody></table></div>`;
    if(p.errors?.length){const list=document.createElement('ul');for(const error of p.errors){const li=document.createElement('li');li.textContent=error;list.append(li);}el('preview').append(list);}
    if(p.sample?.length){const pre=document.createElement('pre');pre.textContent='转换后的前5行预览：\n'+JSON.stringify(p.sample.map(r=>r.fields),null,2);el('preview').append(pre);}
  };
  el('preview-button').onclick=async()=>{
    try{clear();snapshot=snapshotFor();if(!el('base').value||!el('table').value)throw Error('请选择多维表格与数据表');const target=body(),revision=++seq;signature=JSON.stringify(snapshot);el('preview-button').disabled=true;text('status','只读匹配字段并转换数据，不写入目标表…');
      const p=await request('preview',{...target,...snapshot});if(revision!==seq||closed)return;plan=p;paintPlan(p);el('start').disabled=!p.ready;
      text('status',p.ready?'预览通过。点击开始同步，将先新增缺少字段，然后追加记录。再次同步会产生重复记录。':'存在转换或字段冲突，未创建字段、未写记录；请调整字段或数据后重新预览');
    }catch(e){text('status',e.message);}finally{if(!closed)el('preview-button').disabled=false;}
  };
  async function executeSession(id,offset){
    lock(true);stop=false;try{
      while(!stop){text('status','同步中 · 已确认 '+offset+' 行');const r=await request('execute',{session:id,offset,confirm:true});
        text('status',(r.done?'同步完成':'同步进度')+' · '+r.synced+' / '+r.total+' 行 · 新增字段 '+r.new_fields+(r.error?' · '+r.error:''));
        if(r.error){el('start').disabled=true;plan=null;return;}
        if(r.done){if(isMail){localPending='';await persistChoice();}else if(localStorage.getItem(pendingKey)===id)localStorage.removeItem(pendingKey);plan=null;return;}
        if(r.synced<=offset)throw Error('同步进度没有前进，已停止，请核对本次同步状态');offset=r.synced;
      }
      await request('note',{session:id,action:'paused'});
      text('status','已停止后续批次，已成功的数据和字段保留。刷新后可检查并继续未完成部分。');plan=null;
    }catch(e){text('status',e.message+'。本次同步标识已保留，不要重新预览追加同一批数据。');plan=null;}
    finally{lock(false);}
  }
  el('start').onclick=async()=>{
    if(!plan?.ready||running)return;try{if(JSON.stringify(snapshotFor())!==signature)throw Error('源数据或显示字段已改变，请重新预览');
      if(isMail?localPending:localStorage.getItem(pendingKey))throw Error('仍有未核对的同步，请先检查本次状态');if(isMail){localPending=plan.session;await persistChoice();}else localStorage.setItem(pendingKey,plan.session);await executeSession(plan.session,0);
    }catch(e){text('status',e.message);}
  };
  el('stop').onclick=()=>{stop=true;el('stop').disabled=true;};
  el('close').onclick=()=>d.close();d.addEventListener('cancel',e=>{if(running)e.preventDefault();});
  d.addEventListener('close',()=>{closed=true;++seq;clearInterval(authTimer);d.remove();},{once:true});
  try{const synced=await credSync();if(synced===false)throw Error('无法读取凭证管理，未使用旧缓存冒充最新凭证');const cs=credAll().filter(c=>(c.kind||'app')==='app'&&c.hasSecret);el('credential').innerHTML='<option value="">请选择已保存的应用凭证</option>'+cs.map(c=>`<option value="${escapeHtml(c.id)}">${escapeHtml(c.name||c.appId)}</option>`).join('');if(!cs.length)text('status','凭证管理中没有已保存密钥的自建应用，请先添加凭证。');}
  catch(e){text('status','凭证读取失败：'+e.message);}
  if(isMail&&cacheKey){try{const cached=await request('cache',{key:cacheKey});savedChoice=cached.value||{};localPending=savedChoice.pending||'';if(savedChoice.credential&&[...el('credential').options].some(o=>o.value===savedChoice.credential)){el('credential').value=savedChoice.credential;await el('credential').onchange();}}catch(e){text('status','本地缓存读取失败：'+e.message);}}
  const pending=isMail?localPending:localStorage.getItem(pendingKey);
  if(pending){const b=document.createElement('button');b.className='btn btn-light';b.textContent='检查上次同步状态';el('inventory').after(b);b.onclick=async()=>{try{const r=await request('status',{session:pending});text('status','上次同步 '+r.synced+' / '+r.total+' 行'+(r.error?' · '+r.error:''));if(r.done){if(isMail){localPending='';await persistChoice();}else localStorage.removeItem(pendingKey);b.remove();}else if(!r.error&&!r.unknown){b.textContent='继续上次未完成批次';b.onclick=()=>executeSession(pending,r.synced);}else {text('status','上次同步结果未知或失败 · '+r.synced+' / '+r.total+' 行。请在目标表核对，未自动重试或重新追加。'+(r.error||''));const end=document.createElement('button');end.className='btn btn-light';end.textContent=r.started?'已核对目标表，结束此次同步':'结束未写入的同步';end.onclick=async()=>{if(r.started&&!confirm('请确认已在目标表核对新增字段及记录，并自行保留未完成的数据范围。结束只移除本机待处理标记，不删除记录、不回滚、不自动重试。'))return;try{await request('note',{session:pending,action:'acknowledged'});}catch(e){text('status',e.message);return;}if(isMail){localPending='';await persistChoice();}else localStorage.removeItem(pendingKey);end.remove();b.remove();text('status','已结束此次同步，原有成功数据保留；重新同步只选择未完成数据，避免重复追加。');};b.after(end);}}catch(e){text('status',e.message);}};}
}
