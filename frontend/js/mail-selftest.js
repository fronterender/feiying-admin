/* Only loaded by mail-selftest.html. No real API helper, login, storage or network access. */
// Deterministic fixture: browser hosts may keep the test tab backgrounded.
Object.defineProperty(document, 'hidden', {configurable:true, get:()=>false});
const API_BASE = ''; // Offline fixture fetch is explicitly mocked; never send real requests.
const SHIP = 'INBOX/&U9GNJ24FU1U-', ACK = 'INBOX/回执', UNKNOWN = 'INBOX/数量未知';
const box = new Map();
let failFolders = false, folderRequests = 0, listRequests = 0, holdList = null;
let holdFolders = null, overrideFolderTotal = null;
const preferences = new Map();
function resetFixture() {
  box.clear(); preferences.clear(); listRequests = 0;
  for (const [name, label, count] of [[SHIP,'发货',161],[ACK,'回执',3],[UNKNOWN,'待核对',1],['INBOX','收件箱',1],['Sent','已发送',0]]) {
    box.set(name, Array.from({length:count}, (_, i) => {
      const uid = count - i;
      return {uid, from:'测试员 <qa@example.invalid>', to:'receiver@example.invalid', subject:`${label}通知 ${uid}`, text:`${label}正文 ${uid}`, seen:false, attachments:[], date:'2026-01-01', time:'01-01'};
    }));
  }
  failFolders = false;
  mlResetMailboxView(); ML.autoDisabled = true; ML.demo = null; ML.active = 'fixture';
  ML.accounts = [{id:'fixture',email:'模拟邮箱（仅本页）',has_password:true}];
}
// Use the actual client folder/list/read paths. Unknown paths never fall back to HTTP.
async function apiGet(path, options) {
  const {pathname,searchParams:q} = new URL(path,'https://fixture.invalid');
  if (pathname === '/api/modules/mail/folders') {
    folderRequests++;
    if (options?.cache !== 'no-store') throw new Error('目录请求未禁用缓存');
    if (failFolders) throw new Error('模拟目录请求失败');
    const folders = [SHIP, ACK, UNKNOWN].map(name => ({name, count:name===UNKNOWN ? null : box.get(name).length}));
    folders.push({name:'Sent', count:0, role:'sent', selectable:true}, {name:'工作目录', selectable:false, count:null});
    for (const [name,rows] of box) if (!folders.some(f=>f.name===name)) folders.push({name,count:rows.length,selectable:true});
    const visible = preferences.get(ML.active) || [];
    const selected = folders.map(f=>{
      const root=visible.find(n=>f.name===n||f.name.startsWith(n+'/'));
      return {...f,root,delimiter:'/',depth:root&&f.name!==root?f.name.slice(root.length+1).split('/').length:0};
    }).filter(f=>f.root);
    if (holdFolders) { const wait=holdFolders;holdFolders=null;await wait; }
    return {success:true,data:{folders:selected,display_folders:preferences.get(ML.active) ?? null}};
  }
  const rows = box.get(q.get('folder'));
  if (!rows) throw new Error('未识别的原始 IMAP 目录路径');
  if (pathname === '/api/modules/mail/list') {
    if (holdList) { const wait=holdList;holdList=null;await wait; }
    listRequests++;
    const items = rows.filter(m=>!q.get('q') || [m.subject,m.from,m.text].some(s=>s.includes(q.get('q'))));
    const start=Number(q.get('offset')), size=Number(q.get('limit'));
    return {success:true,data:{items:items.slice(start,start+size).map(m=>({...m})),total:items.length,folder_total:overrideFolderTotal ?? rows.length,has_more:start+size<items.length}};
  }
  if (pathname === '/api/modules/mail/read') {
    const data = rows.find(m=>m.uid===Number(q.get('uid')));
    return {success:!!data,data:data?{...data}:null};
  }
  throw new Error('自测不支持此操作');
}
async function apiPost(path, data) {
  if (path !== '/api/modules/mail/folder-visibility' || data.account !== ML.active) throw new Error('不支持此模拟写入');
  const names=[];
  for(const input of data.folders || []) {
    const name=[...box.keys()].find(n=>n===input||mlFolderLabel(n)===input) || [...box.keys()].find(n=>mlFolderLabel(n).replace(/^INBOX[/.]/i,'')===input);
    if(!name) return {success:false,message:'未找到指定文件夹'};
    names.push(name);
  }
  preferences.set(data.account,names);
  return {success:true,data:{display_folders:names}};
}
async function setVisible(names) {
  await mlFolderSettings();
  const d=document.querySelector('.ml-folder-settings');
  {
    const input=d.querySelector('textarea');
    input.value=(names || ['INBOX', SHIP, ACK, UNKNOWN, 'Sent']).map(n=>mlFolderLabel(n)).join('\n');
    input.dispatchEvent(new Event('input'));
  }
  await d.querySelector('form').onsubmit({preventDefault(){}});
}
const el = id=>document.getElementById(id);
const buttons = ()=>Array.from(document.querySelectorAll('#ml-folder-tree [data-folder]'));
const ids = ()=>Array.from(document.querySelectorAll('#ml-messages .ml-item'),b=>Number(b.dataset.uid));
const nextTurn = ()=>new Promise(resolve=>setTimeout(resolve,0));
async function pick(name) {
  const btn = buttons().find(b=>b.dataset.folder===name);
  if (!btn) throw new Error('未呈现文件夹：'+name);
  btn.click(); await nextTurn();
}
async function scrollPage() {
  const list=el('ml-list'); list.scrollTop=list.scrollHeight;
  list.dispatchEvent(new Event('scroll')); await nextTurn();
}
async function startFixture() {
  resetFixture(); await mlRefreshFolders(); mlShell(); await mlLoad();
}
async function runChecks() {
  const run=el('run'); if (run.disabled) return;
  run.disabled=true; el('summary').textContent='正在检查…'; el('results').replaceChildren();
  let pass=0,total=0;
  async function check(title, expected, getActual) {
    total++; const row=document.createElement('li'); el('results').append(row);
    try {
      const actual=String(await getActual()); const ok=actual===expected;
      if(ok) pass++;
      row.className=ok?'pass':'fail'; row.textContent=`${ok?'通过':'失败'} · ${title}（预期：${expected}；实际：${actual}）`;
    } catch(e) {row.className='fail';row.textContent=`失败 · ${title}（预期：${expected}；实际：${e.message}）`;}
  }
  try {
    await startFixture();
    await check('未指定文件夹时内容区域为空','无目录、无邮件、无正文',()=>!buttons().length && !ids().length && !ML.folder && !el('ml-messages').textContent && !el('ml-view').textContent && listRequests === 0 ? '无目录、无邮件、无正文' : '仍显示内容');
    await setVisible(['INBOX',SHIP,ACK,UNKNOWN,'Sent']);
    await check('系统目录和空目录统一显示在收件箱下','收件箱 + 4 个可打开的目录',()=>{const nav=el('ml-tabs').closest('nav');return el('ml-tabs').textContent.trim()==='收件箱' && nav?.contains(el('ml-folder-tree')) && buttons().length===4 && buttons().find(b=>b.dataset.folder==='Sent')?.querySelector('.ml-tab-badge')?.textContent==='0'?'收件箱 + 4 个可打开的目录':'归属、数量或空目录显示错误';});
    await check('中文子文件夹可见，操作仍使用原始目录路径','INBOX/发货清单',()=>buttons().find(b=>b.dataset.folder===SHIP)?.title);
    await check('未知计数不误标为零','可见且无数字徽标',()=>{const b=buttons().find(b=>b.dataset.folder===UNKNOWN);return b&&!b.querySelector('.ml-tab-badge')?'可见且无数字徽标':'目录缺失或徽标错误';});
    await check('空的系统文件夹可以打开，目录容器不当作邮箱','空邮箱可读，容器不可选',async()=>{await pick('Sent');return !ids().length && el('ml-messages').textContent.includes('没有邮件') && !buttons().some(b=>b.dataset.folder==='工作目录') ? '空邮箱可读，容器不可选' : '目录状态错误';});
    await check('首批邮件','80 / 161',async()=>{await pick(SHIP);return `${ids().length} / ${ML.total}`;});
    await check('向下滚动追加第二批','160',async()=>{await scrollPage();return ids().length;});
    await check('尾批不重不漏且顺序正确','161 封，完整',async()=>{await scrollPage();const a=ids();return a.length===161 && a.every((n,i)=>n===161-i) && !ML.hasMore && el('ml-scroll-status')?.textContent==='已加载全部 161 封'?'161 封，完整':`${a.length} 封，序列或结束标记不符`;});
    await check('滚动提示留在列表底部','是',()=>el('ml-messages').lastElementChild?.id==='ml-scroll-status'?'是':'否');
    await check('同一 UID 切换文件夹后读取正确正文','发货正文 1 → 回执正文 1（3 封）',async()=>{await mlOpen(1);const first=el('ml-read-body')?.textContent.trim();await pick(ACK);await mlOpen(1);return `${first} → ${el('ml-read-body')?.textContent.trim()}（${ids().length} 封）`;});
    await check('切换目录不继承上一个目录的搜索条件','80 / 161，搜索框为空',async()=>{el('ml-q').value='不存在的主题';mlSearch();await nextTurn();if(ids().length) return '搜索未生效';await pick(SHIP);return `${ids().length} / ${ML.total}，搜索框${el('ml-q').value ? '仍有关键词' : '为空'}`;});
    await check('目录请求失败可见，重试后恢复','保留目录 → 恢复',async()=>{failFolders=true;await mlRefreshFolders();mlRepaintFolders();const retained=buttons().length===4 && el('ml-folder-tree').textContent.includes('读取失败');failFolders=false;await mlRefreshFolders();mlRepaintFolders();return retained && buttons().length===4 && !ML.folderError?'保留目录 → 恢复':'未正确提示或恢复';});
    await check('页面重绘重新查询指定目录','新请求，4 个目录，回执 4 封',async()=>{const before=folderRequests;box.get(ACK).push({...box.get(ACK)[0],uid:4});await mlPaint();const count=buttons().find(b=>b.dataset.folder===ACK)?.querySelector('.ml-tab-badge')?.textContent;return folderRequests===before+1 && buttons().length===4 && count==='4' ? '新请求，4 个目录，回执 4 封' : '目录未重新获取';});
    await check('刷新按钮也重新查询指定目录和当前列表','新请求，4 个目录，回执 5 封',async()=>{const before=folderRequests;box.get(ACK).push({...box.get(ACK)[0],uid:5});const refresh=document.querySelector('.ml-bar button[onclick="mlRefreshMailbox(this)"]');await mlRefreshMailbox(refresh);const count=buttons().find(b=>b.dataset.folder===ACK)?.querySelector('.ml-tab-badge')?.textContent;return folderRequests===before+1 && buttons().length===4 && count==='5' && !refresh.disabled && ids().length ? '新请求，4 个目录，回执 5 封' : '刷新未更新目录或列表';});
    await check('手工设置立即打开，不请求服务器目录','立即显示输入框，零目录请求',async()=>{const before=folderRequests;const job=mlFolderSettings();const d=document.querySelector('.ml-folder-settings');const immediate=!!d?.querySelector('textarea');await job;const ok=immediate&&folderRequests===before&&!d.textContent.includes('正在获取');d.close();return ok?'立即显示输入框，零目录请求':'仍在请求或等待目录'});
    await check('目录接口失败时仍能立即编辑保存过的名单','输入框可用，零目录请求',async()=>{const before=folderRequests;failFolders=true;const job=mlFolderSettings();const d=document.querySelector('.ml-folder-settings');const ok=!!d?.querySelector('textarea')&&folderRequests===before;await job;d.close();failFolders=false;return ok?'输入框可用，零目录请求':'被目录请求阻塞'});
    await check('手工输入中文名称自动补 INBOX 前缀','原始目录路径，完整中文',()=>{const r=mlResolveFolderNames('发货清单\n回执');return !r.errors.length&&r.names[0]===SHIP&&r.names[1]===ACK?'原始目录路径，完整中文':'匹配失败'});
    await check('未缓存的名称交给服务器定向验证','仅提交手工名称',()=>{const r=mlResolveFolderNames('新输入目录');return !r.errors.length&&r.names[0]==='新输入目录'?'仅提交手工名称':'仍依赖全目录'});
    await check('完整路径不重复补 INBOX','路径不变',()=>mlResolveFolderNames('INBOX/发货清单').names[0]===SHIP?'路径不变':'路径错误');
    await check('手工输入多目录保存并隐藏收件箱','仅2个目录，收件箱不显示',async()=>{await setVisible([SHIP,ACK]);return buttons().length===2 && buttons().every(b=>[SHIP,ACK].includes(b.dataset.folder)) && !el('ml-tabs').textContent.includes('收件箱')?'仅2个目录，收件箱不显示':'名单过滤失败'});
    await check('保存后刷新仍按名单显示','2个目录',async()=>{await mlPaint();return `${buttons().length}个目录`});
    await check('数据收集只提供名单内目录','2个选项',async()=>{mlCollectOpen();const d=document.querySelector('.ml-collect');const n=d.querySelectorAll('select option').length;d.close();return `${n}个选项`});
    await check('清空名单不加载其他目录邮件','无目录，无邮件',async()=>{await setVisible([]);return !buttons().length && !ids().length && !ML.hasMore && !ML.folder && !el('ml-view').textContent && !el('ml-messages').textContent?'无目录，无邮件':'仍显示未选目录'});
    await check('切换账号不串显示设置','新账号未设置不显示',async()=>{ML.active='other-fixture';await mlRefreshFolders();mlRepaintTabs();const ok=!buttons().length&&ML.displayFolders===null;ML.active='fixture';await mlRefreshFolders();mlRepaintTabs();return ok?'新账号未设置不显示':'设置串账号'});
    await check('重新手工输入名单后恢复显示','恢复4个目录',async()=>{await setVisible(null);return buttons().length===4 && Array.isArray(ML.displayFolders)?'恢复4个目录':'恢复失败'});
    await check('指定根目录自动列出所有层级，不显示相似前缀兄弟','根及2级子目录可见，其他隐藏',async()=>{
      const child=SHIP+'/二级文件夹',deep=child+'/三级文件夹';
      box.set(child,[{...box.get(ACK)[0],uid:1,subject:'子目录邮件',text:'子目录正文'}]);box.set(deep,[]);box.set(SHIP+'其他',[]);
      await setVisible([SHIP]);
      const ok=buttons().length===3&&buttons().some(b=>b.dataset.folder===child&&b.dataset.depth==='1')&&buttons().some(b=>b.dataset.folder===deep&&b.dataset.depth==='2');
      await pick(child);const read=ids().length===1&&ML.total===1;
      await pick(deep);const empty=ids().length===0&&ML.total===0;
      box.delete(child);box.delete(deep);box.delete(SHIP+'其他');await setVisible([SHIP,ACK]);
      return ok&&read&&empty?'根及2级子目录可见，其他隐藏':'层级、邮件或范围不正确';
    });
    await check('没有名单时仍不显示子文件夹','无目录无邮件',async()=>{await setVisible([]);const ok=!buttons().length&&!ids().length;await setVisible([SHIP,ACK]);return ok?'无目录无邮件':'仍显示子目录'});
    await check('列表与目录徽标用同一个最新总数','徽标与列表相等',async()=>{await pick(SHIP);box.get(SHIP).unshift({...box.get(SHIP)[0],uid:162});await mlLoad();return buttons().find(b=>b.dataset.folder===SHIP)?.querySelector('.ml-tab-badge')?.textContent===String(ML.total)?'徽标与列表相等':'徽标仍旧'});
    await check('自动接收新邮件且保留已加载页数','163封完整，其他目录计数同步',async()=>{
      await scrollPage();await scrollPage();
      box.get(SHIP).unshift({...box.get(SHIP)[0],uid:163,subject:'自动新邮件'});
      box.get(ACK).unshift({...box.get(ACK)[0],uid:6});
      await mlAutoRefresh();
      return ids().length===163&&ids()[0]===163&&new Set(ids()).size===163&&ML.total===163&&buttons().find(b=>b.dataset.folder===SHIP)?.querySelector('.ml-tab-badge')?.textContent==='163'&&buttons().find(b=>b.dataset.folder===ACK)?.querySelector('.ml-tab-badge')?.textContent==='6'?'163封完整，其他目录计数同步':`自动同步有缺漏：loaded=${ids().length},first=${ids()[0]},total=${ML.total},page=${ML.page},ship=${buttons().find(b=>b.dataset.folder===SHIP)?.querySelector('.ml-tab-badge')?.textContent},ack=${buttons().find(b=>b.dataset.folder===ACK)?.querySelector('.ml-tab-badge')?.textContent}`;
    });
    await check('自动刷新不打断已打开正文','正文和选中状态保留',async()=>{await mlOpen(1);const body=el('ml-view').innerHTML;await mlAutoRefresh();return ML.uid===1&&ML.view==='read'&&el('ml-view').innerHTML===body?'正文和选中状态保留':'正文被清空'});
    await check('自动刷新保留搜索，徽标仍显示文件夹总数','搜索结果1封，徽标163',async()=>{el('ml-q').value='自动新邮件';mlSearch();await nextTurn();await mlAutoRefresh();const n=buttons().find(b=>b.dataset.folder===SHIP)?.querySelector('.ml-tab-badge')?.textContent;return ML.q==='自动新邮件'&&ML.total===1&&n==='163'?'搜索结果1封，徽标163':'搜索或总数错误'});
    await check('清空名单后自动刷新不发任何邮件请求','零新请求',async()=>{await setVisible([]);const n=listRequests,f=folderRequests;await mlAutoRefresh();await setVisible([SHIP,ACK]);return listRequests===n+1&&folderRequests===f+1?'零新请求':'仍有后台读取'});
    await check('刷新进行中不会叠加重复自动任务','一次目录请求',async()=>{let release;holdList=new Promise(r=>release=r);const before=folderRequests;const job=mlAutoRefresh();await nextTurn();await mlAutoRefresh();release();await job;return folderRequests===before+1?'一次目录请求':`请求重叠：before=${before},after=${folderRequests},busy=${ML.autoBusy},hidden=${document.hidden},loading=${ML.loading},refreshing=${ML.refreshing},demo=${!!ML.demo},names=${ML.displayFolders?.length},dialogs=${!!document.querySelector('.ml-folder-settings,.ml-collect')}`});
    await check('自动刷新失败保留原列表','原列表不丢失',async()=>{const before=ids().join(',');failFolders=true;await mlAutoRefresh();failFolders=false;return ids().join(',')===before?'原列表不丢失':'列表丢失'});
    await check('事件连接不创建定时邮件刷新且只建立一条SSE','一条长连接，零定时器',async()=>{
      const Original=window.EventSource,interval=window.setInterval;let created=0;
      class Fake {constructor(url){this.url=url;this.closed=false;created++;}close(){this.closed=true;}}
      window.EventSource=Fake;window.setInterval=()=>{throw Error('不允许邮件轮询定时器')};ML.autoDisabled=false;
      try {mlStartAutoRefresh();mlStartAutoRefresh();return created===1&&ML.liveSource.url.includes('/events?account=')?'一条长连接，零定时器':'重复或没有连接';}
      finally {mlStopAutoRefresh();ML.autoDisabled=true;window.EventSource=Original;window.setInterval=interval;}
    });
    await check('收到SSE邮件事件才更新列表和徽标','新事件164封，旧连接忽略',async()=>{
      const Original=window.EventSource;class Fake {constructor(url){this.url=url;}close(){this.closed=true;}}
      window.EventSource=Fake;ML.autoDisabled=false;mlStartAutoRefresh();const source=ML.liveSource;
      try {
        const before=folderRequests;box.get(SHIP).unshift({...box.get(SHIP)[0],uid:164});
        const idleNoQuery=folderRequests===before;
        source.onmessage({data:JSON.stringify({type:'change',folder:SHIP,reason:'imap-idle'})});
        for(let n=0;n<20&&(ML.autoBusy||ML.livePending);n++) await nextTurn();
        const received=ML.total===164&&ids()[0]===164&&buttons().find(b=>b.dataset.folder===SHIP)?.querySelector('.ml-tab-badge')?.textContent==='164';
        mlStopAutoRefresh();const last=folderRequests;source.onmessage({data:JSON.stringify({type:'change'})});await nextTurn();
        return idleNoQuery&&received&&folderRequests===last?'新事件164封，旧连接忽略':'事件同步失败';
      } finally {mlStopAutoRefresh();ML.autoDisabled=true;window.EventSource=Original;}
    });
    await check('复现旧EXISTS数量3但最新列表6封','列表6封，徽标6',async()=>{
      await pick(ACK); const folder=ML.folders.find(f=>f.name===ACK);folder.count=3;mlRepaintTabs();overrideFolderTotal=3;
      try {await mlLoad();return ML.total===6&&ids().length===6&&buttons().find(b=>b.dataset.folder===ACK)?.querySelector('.ml-tab-badge')?.textContent==='6'?'列表6封，徽标6':'列表与徽标仍不同';}
      finally {overrideFolderTotal=null;await pick(SHIP);}
    });
    await check('邮件删除后徽标也减少，不保留历史最大值','数量准确减少',()=>{
      const folder=ML.folders.find(f=>f.name===SHIP),old=folder.count;
      try {mlUpdateFolderCount(SHIP,{total:2,folder_total:99},'');mlRepaintTabs();return folder.count===2&&buttons().find(b=>b.dataset.folder===SHIP)?.querySelector('.ml-tab-badge')?.textContent==='2'?'数量准确减少':'仍使用过期较大数字';}
      finally {mlUpdateFolderCount(SHIP,{total:old},'');mlRepaintTabs();}
    });
    await check('旧目录响应不能覆盖更新后的列表计数','新计数保留，后续新目录响应可减少',async()=>{
      const folder=ML.folders.find(f=>f.name===SHIP),old=folder.count;let release;
      holdFolders=new Promise(r=>release=r);const job=mlRefreshFolders();
      mlUpdateFolderCount(SHIP,{total:old+1},'');release();await job;mlRepaintTabs();
      const kept=buttons().find(b=>b.dataset.folder===SHIP)?.querySelector('.ml-tab-badge')?.textContent===String(old+1);
      await mlRefreshFolders();mlRepaintTabs();return kept&&ML.folders.find(f=>f.name===SHIP).count===old?'新计数保留，后续新目录响应可减少':'旧响应覆盖或计数无法减少';
    });
    await check('过滤结果不冒充文件夹总数，未知数不归零','搜索总数独立，未知数保留',()=>{
      const folder=ML.folders.find(f=>f.name===SHIP),old=folder.count;
      try {mlUpdateFolderCount(SHIP,{total:1,folder_total:old},'关键词');const correct=folder.count===old;mlUpdateFolderCount(SHIP,{total:0},'关键词');return correct&&folder.count===old?'搜索总数独立，未知数保留':'过滤数覆盖总数';}
      finally {mlUpdateFolderCount(SHIP,{total:old},'');}
    });
    await check('推送后旧EXISTS也不导致徽标滞后','推送同步列表和总量',async()=>{
      const Original=window.EventSource;class Fake {constructor(url){this.url=url;}close(){}}
      window.EventSource=Fake;ML.autoDisabled=false;mlStartAutoRefresh();overrideFolderTotal=3;
      try {ML.liveSource.onmessage({data:JSON.stringify({type:'change',folder:SHIP,reason:'imap-idle'})});
        for(let n=0;n<20&&(ML.autoBusy||ML.livePending);n++)await nextTurn();
        return ML.total===164&&buttons().find(b=>b.dataset.folder===SHIP)?.querySelector('.ml-tab-badge')?.textContent==='164'?'推送同步列表和总量':'推送数量滞后';
      } finally {mlStopAutoRefresh();ML.autoDisabled=true;window.EventSource=Original;overrideFolderTotal=null;}
    });
    await check('不支持IDLE时显示错误，不降级轮询','错误可见，零邮件查询',async()=>{
      const Original=window.EventSource;class Fake {constructor(url){}close(){}}window.EventSource=Fake;ML.autoDisabled=false;mlStartAutoRefresh();
      try {const before=folderRequests;ML.liveSource.onmessage({data:JSON.stringify({type:'status',state:{folder:SHIP,status:'error',message:'服务器不支持 IMAP IDLE'}})});await nextTurn();return ML.liveStatus.includes('不支持')&&folderRequests===before?'错误可见，零邮件查询':'静默轮询或错误丢失';}
      finally {mlStopAutoRefresh();ML.autoDisabled=true;window.EventSource=Original;}
    });
    await check('新邮件仅页面弹框，已授权也不发送系统通知，重复事件去重','弹框正确，重复忽略',async()=>{
      const Original=window.Notification;let native=0;class Fake {static permission='granted';constructor(title,options){native++;this.title=title;this.options=options;}close(){}}window.Notification=Fake;
      try {const event={folder:ACK,uid_validity:7,count:1,items:[{uid:100,from:'测试发件人 <test@example.invalid>',subject:'新附件通知'}]};
        mlNotifyNewMail(event);mlNotifyNewMail(event);
        const card=document.querySelector('.ml-mail-notice');const ok=document.querySelectorAll('.ml-mail-notice').length===1&&card.textContent.includes('测试发件人')&&card.textContent.includes('新附件通知')&&card.textContent.includes('回执')&&native===0;
        card?.querySelectorAll('button')[1].click();return ok&&!document.querySelector('.ml-mail-notice')?'弹框正确，重复忽略':'弹框或去重错误';
      } finally {window.Notification=Original;document.getElementById('ml-mail-notices')?.remove();}
    });
    await check('无需桌面权限也保留页面弹框，正文不执行HTML','安全页面弹框可见',async()=>{
      const Original=window.Notification;class Fake {static permission='denied';constructor(){throw Error('不允许原生通知')}}window.Notification=Fake;
      try {mlNotifyNewMail({folder:ACK,uid_validity:7,items:[{uid:101,from:'测试员',subject:'<img src=x onerror=alert(1)>'}]});const card=document.querySelector('.ml-mail-notice');return card?.textContent.includes('<img')&&!card.querySelector('img')?'安全页面弹框可见':'未弹框或HTML被执行';}
      finally {window.Notification=Original;document.getElementById('ml-mail-notices')?.remove();}
    });
    await check('非指定文件夹的新邮件不弹框','未弹框',()=>{mlNotifyNewMail({folder:'无关目录',uid_validity:7,items:[{uid:102,subject:'无关'}]});return !document.querySelector('.ml-mail-notice')?'未弹框':'提示了无关目录'});
    await check('弹框点击查看可切换到对应目录和新邮件','切到回执并打开新信',async()=>{
      box.get(ACK).unshift({...box.get(ACK)[0],uid:103,subject:'点击通知查看',text:'通知邮件正文'});
      mlNotifyNewMail({folder:ACK,uid_validity:7,items:[box.get(ACK)[0]]});await document.querySelector('.ml-mail-notice button').onclick();
      const ok=ML.folder===ACK&&ML.uid===103&&el('ml-read-body')?.textContent.includes('通知邮件正文');document.getElementById('ml-mail-notices')?.remove();return ok?'切到回执并打开新信':'未定位邮件';
    });
    await check('工具栏无桌面通知入口，事件SSE保留','无系统通知入口',()=>!document.querySelector('[onclick="mlEnableDesktopNotifications()"]')?'无系统通知入口':'遗留入口');
    await check('真实附件使用可下载链接，保留文件名和各附件索引','两个独立下载链接',()=>{
      mlRenderRead({uid:99,text:'附件邮件',attachments:[{name:'发货明细.xlsx',size:20,url:'/api/modules/mail/attachment?uid=99&index=0'},{name:'汇总表.xlsx',size:30,url:'/api/modules/mail/attachment?uid=99&index=1'}]});
      const links=[...document.querySelectorAll('.ml-att a[download]')];return links.length===2&&links[0].getAttribute('download')==='发货明细.xlsx'&&links[1].href.includes('index=1')&&!document.querySelector('.ml-att-plain')?'两个独立下载链接':'附件不可下载';
    });
    await check('非法附件地址不生成执行链接','危险地址被忽略',()=>{mlRenderRead({uid:99,text:'附件邮件',attachments:[{name:'异常附件',url:'javascript:alert(1)'}]});return !document.querySelector('.ml-att a')?'危险地址被忽略':'危险链接';});
    await check('收集根目录包含全部子层级且排除相似兄弟','根和2级子目录',()=>{
      const old=ML.folders;try{ML.folders=[{name:'Root',delimiter:'/'},{name:'Root/Child',delimiter:'/'},{name:'Root/Child/Deep',delimiter:'/'},{name:'RootOther',delimiter:'/'}];return mlCollectFolderScope('Root').map(f=>f.name).join('|')==='Root|Root/Child|Root/Child/Deep'?'根和2级子目录':'范围错误';}finally{ML.folders=old;}
    });
    await check('跨目录同UID附件分别保留并对齐额外字段','2个独立来源，3个字段',()=>{
      const d=(fields,cells)=>({matching_mail:1,excel_files:1,parsed_files:1,sources:[{uid:1,file:'同名.xlsx'}],sn:{fields,rows:[{source:0,line:2,cells}]},shipping:{fields:[],rows:[]}});
      const merged=mlMergeCollections([{folder:'Root',data:d(['SN','数量'],[[0,'0001'],[1,'2']])},{folder:'Root/Child',data:d(['数量','SN','备注'],[[0,'3'],[1,'0002'],[2,'额外列']])}]);
      return merged.sources.length===2&&merged.sources[1].folder==='Root/Child'&&merged.sn.fields.length===3&&merged.sn.rows[1].source===1&&JSON.stringify(merged.sn.rows[1].cells)==='[[1,"3"],[0,"0002"],[2,"额外列"]]'?'2个独立来源，3个字段':'来源或字段丢失';
    });
    await check('归集弹窗明确显示子目录和扫描明细','子目录及附件诊断可见',()=>{
      mlCollectOpen();const d=document.querySelector('.ml-collect');const ok=d?.textContent.includes('全部子文件夹')&&!!d.querySelector('.ml-collect-scope')&&!!d.querySelector('.ml-collect-attachments');d?.close();return ok?'子目录及附件诊断可见':'缺少范围或诊断';
    });
    await check('XLTX模板大小写及XLTM均识别为Excel','模板格式支持',()=>['a.xltx','a.XLTX','a.xltm','a.xlsm'].every(mlIsExcelFile)&&!mlIsExcelFile('a.pdf')?'模板格式支持':'漏识别模板');
    await check('归集说明同时覆盖正文内嵌文件和附件','正文文件与附件均说明',()=>{mlCollectOpen();const d=document.querySelector('.ml-collect');const ok=d?.textContent.includes('正文内嵌文件')&&d.textContent.includes('普通附件')&&d.textContent.includes('XLTX');d?.close();return ok?'正文文件与附件均说明':'缺少正文文件范围';});
    await check('普通Excel附件即使旧服务漏报也读取，PDF保留扫描结果','普通附件已读取，其他附件可追踪',async()=>{
      const fetchOriginal=window.fetch,parseOriginal=mlParseExcelInWorker;
      let parsed=0,read=false;
      window.fetch=async url=>{
        if(String(url).includes('/read?')){read=true;throw Error('不能标已读');}
        if(String(url).includes('/list?'))return {json:async()=>({success:true,data:{items:[{uid:1,subject:'普通附件',date:'2026-01-01'}],has_more:false}})};
        const index=Number(new URL(url,location.href).searchParams.get('index'));
        if(index>=2)return {ok:false,text:async()=>'附件不存在或已被移除'};
        const file=index===0?'普通发货.xlsx':'说明.pdf';
        return {ok:true,headers:{get:()=>"attachment; filename*=UTF-8''"+encodeURIComponent(file)},arrayBuffer:async()=>new ArrayBuffer(1)};
      };
      mlParseExcelInWorker=async(bytes,info)=>{parsed++;return {parsed_files:1,sources:[{...info,sheet:'明细'}],sn:{fields:[],rows:[]},shipping:{fields:['项目'],rows:[{source:0,line:2,cells:[[0,'普通附件数据']]}]}}};
      try{const merged=await mlRecoverExcelSizeErrors({matching_mail:1,excel_files:0,parsed_files:0,issue_count:0,issues:[],sources:[],sn:{fields:[],rows:[]},shipping:{fields:[],rows:[]}},ML.active,SHIP,()=>{});
        return parsed===1&&!read&&merged.excel_files===1&&merged.parsed_files===1&&merged.attachment_count===2&&merged.shipping.rows.length===1&&merged.attachments.some(a=>a.file==='说明.pdf'&&a.status==='unsupported')?'普通附件已读取，其他附件可追踪':'普通附件漏扫或改变邮件状态';
      }finally{window.fetch=fetchOriginal;mlParseExcelInWorker=parseOriginal;}
    });
    await pick(SHIP);
    el('summary').textContent=`${pass} / ${total} 项通过`;
  } catch(e) {el('summary').textContent='自测未完成：'+e.message;}
  finally {failFolders=false;run.disabled=false;}
}
el('run').addEventListener('click',runChecks);
runChecks();
