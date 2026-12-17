/* Only loaded by mail-selftest.html. No real API helper, login, storage or network access. */
// Deterministic fixture: browser hosts may keep the test tab backgrounded.
Object.defineProperty(document, 'hidden', {configurable:true, get:()=>false});
async function runCurrentCollection(d){const key=d.querySelector('[role="tab"][aria-selected="true"]').dataset.key;const project=key==='sn'||key==='shipping'?'shipping_sn':key;return d.querySelector('[data-project-run="'+project+'"]').onclick();}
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
    await check('未指定文件夹时提示选择且不加载邮件','选择提示可见，无邮件请求',()=>!buttons().length&&!ids().length&&!ML.folder&&!el('ml-messages').textContent&&el('ml-view').textContent.includes('请选择文件夹')&&!!el('ml-view').querySelector('[data-open-folder-settings]')&&document.querySelector('.ml-main').classList.contains('ml-no-folders')&&listRequests===0?'选择提示可见，无邮件请求':'提示缺失或仍读取邮件');
    await check('提示按钮打开手工设置，不获取全部目录','设置立即打开，零请求',async()=>{const n=folderRequests,l=listRequests;await el('ml-view').querySelector('[data-open-folder-settings]').onclick();const d=document.querySelector('.ml-folder-settings');const ok=!!d?.open&&!!d.querySelector('textarea')&&folderRequests===n&&listRequests===l;d.close();return ok?'设置立即打开，零请求':'入口未打开或自动枚举目录';});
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
    await check('数据收集只提供名单内目录','2个选项',async()=>{mlCollectOpen();const d=document.querySelector('.ml-collect');const n=d.querySelectorAll('[data-collect-project="shipping_sn"] [data-collect-root]').length;d.close();return `${n}个选项`});
    await check('清空名单恢复选择提示且不加载其他邮件','选择提示，无目录邮件',async()=>{const n=listRequests;await setVisible([]);return !buttons().length&&!ids().length&&!ML.hasMore&&!ML.folder&&el('ml-view').textContent.includes('请选择文件夹')&&!el('ml-messages').textContent&&listRequests===n?'选择提示，无目录邮件':'提示缺失或仍读取未选目录';});
    await check('切换账号不串显示设置','新账号未设置不显示',async()=>{ML.active='other-fixture';await mlRefreshFolders();mlRepaintTabs();const ok=!buttons().length&&ML.displayFolders===null&&el('ml-view').textContent.includes('请选择文件夹');ML.active='fixture';await mlRefreshFolders();mlRepaintTabs();return ok?'新账号未设置不显示':'设置串账号'});
    await check('重新手工输入名单后恢复显示','恢复4个目录',async()=>{await setVisible(null);return buttons().length===4 && Array.isArray(ML.displayFolders)&&!el('ml-view').querySelector('.ml-folder-empty')&&!document.querySelector('.ml-main').classList.contains('ml-no-folders')?'恢复4个目录':'恢复失败'});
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
    await check('数据收集有三个独立多选下拉，默认保留发货SN流程','三个选项及默认正确',()=>{mlCollectOpen();const d=document.querySelector('.ml-collect');try{const opts=[...d.querySelectorAll('[data-collect-project]')];return opts.length===3&&opts[0].querySelector(':checked')&&!opts[1].querySelector(':checked')&&!opts[2].querySelector(':checked')&&d.textContent.includes('发货&SN表汇总')&&d.textContent.includes('凌云商务')&&d.textContent.includes('跨越物流截图')?'三个选项及默认正确':'选项缺失';}finally{d.close();}});
    await check('凌云商务仅占位，单选它不扫描邮件','占位展示，执行禁用',()=>{mlCollectOpen();const d=document.querySelector('.ml-collect');try{d.querySelectorAll('[data-project="shipping_sn"]').forEach(i=>i.checked=false);const input=d.querySelector('[data-project="lingyun"]');input.checked=true;input.onchange();d.querySelector('[data-key="lingyun"]').click();return d.querySelector('[data-project-run="lingyun"]').disabled&&d.querySelector('[role="tabpanel"]').textContent.includes('暂时占位')?'占位展示，执行禁用':'占位触发了执行';}finally{d.close();}});
    await check('物流只保留核心字段，前导零及原SN发货不变','全部3行且原表保留',()=>{const data={sources:[{file:'a.xlsx'},{file:'b.xlsx'}],sn:{fields:['送货单号','重复','重复'],rows:[{source:0,line:2,cells:[[0,'000001'],[1,'A'],[2,'B']]}]},shipping:{fields:['送货单号','额外字段'],rows:[{source:1,line:2,cells:[[0,'项目一'],[1,'  保留 空格  ']]},{source:1,line:3,cells:[[0,'项目二']]}]}};const out=mlLogisticsCollection(data);return out.logistics.rows.length===3&&out.logistics.fields.join('|')==='送货单号'&&out.logistics.rows[0].cells[0][1]==='000001'&&out.sn.fields.length===3&&out.shipping.rows[0].cells[1][1]==='  保留 空格  '?'全部3行且原表保留':'字段范围或原表被改变'});
    await check('正文HTML表格只读提取，保留换行并不执行内容','2行内容和合并格准确',()=>{const out=mlHtmlTableData('<table><tr><th>单号</th><th>备注</th></tr><tr><td rowspan="2">000009</td><td> 原始<br>第二行<img src="https://invalid.example/test"><script>throw 1</script></td></tr><tr><td>100%</td></tr></table>',{folder:'Root/Child',subject:'正文表格',uid:1});return out.tables.rows.length===2&&out.tables.rows[0].cells[0][1]==='000009'&&out.tables.rows[1].cells[0][1]==='000009'&&out.tables.rows[0].cells[1][1]===' 原始\n第二行'&&out.tables.rows[1].cells[1][1]==='100%'&&!document.querySelector('img[src="https://invalid.example/test"]')?'2行内容和合并格准确':'正文提取错误'});
    await nextTurn();
    await check('物流页签只执行物流，不传默认发货选项','物流开关和结果正确',async()=>{const original=mlCollectProjects;let logistics=false;mlCollectProjects=async(a,selection)=>{logistics=selection.logistics.length>0&&selection.shipping_sn.length===0;return {matching_mail:1,excel_files:1,parsed_files:1,attachment_count:1,sources:[{folder:SHIP,subject:'物流测试',sent_at:'2026-01-01',file:'单号.xlsx',sheet:'明细'}],issues:[],issue_count:0,sn:{fields:['SN'],rows:[{source:0,line:2,cells:[[0,'0001']]}]},shipping:{fields:[],rows:[]},logistics:{fields:['送货单号'],rows:[{source:0,line:2,cells:[[0,'0000123456']]}]}};};mlCollectOpen();const d=document.querySelector('.ml-collect');try{const input=d.querySelector('[data-project="logistics"]');input.checked=true;input.onchange();d.querySelector('[data-key="logistics"]').click();await runCurrentCollection(d);return logistics&&d.querySelector('[role="tabpanel"]').textContent.includes('0000123456')&&d.querySelector('[data-key="sn"]').textContent==='SN 汇总表'&&d.querySelector('[data-key="logistics"]').textContent.includes('1')?'物流开关和结果正确':'物流未执行';}finally{d.close();mlCollectProjects=original;}});
    await check('物流多个根目录合并去重且不跨相似目录','4个目录各扫描一次',()=>{const previous=ML.folders;try{ML.folders=[{name:'Root',delimiter:'/'},{name:'Root/Child',delimiter:'/'},{name:'Root/Child/Deep',delimiter:'/'},{name:'Other',delimiter:'/'},{name:'RootOther',delimiter:'/'}];return mlCollectScopes(['Root','Root/Child','Other','Root']).map(f=>f.name).sort().join('|')==='Other|Root|Root/Child|Root/Child/Deep'?'4个目录各扫描一次':'去重或范围错误';}finally{ML.folders=previous;}});
    await check('物流不因合并表头误纳入其他工作表','只收送货单表1行',()=>{const data={sources:[{file:'matched.xlsx',delivery_table:true,fields:['送货单号','备注']},{file:'unrelated.xlsx',delivery_table:false}],tables:{fields:['送货单号','备注','其他'],rows:[{source:0,line:2,cells:[[0,'00001'],[1,'保留']]},{source:1,line:2,cells:[[2,'不能混入']]}]},sn:{fields:[],rows:[]},shipping:{fields:[],rows:[]}};const out=mlLogisticsCollection(data);return out.logistics.rows.length===1&&out.logistics.rows[0].cells.some(c=>c[1]==='00001')&&!out.logistics.fields.includes('其他')?'只收送货单表1行':'无关表被归集';});
    await check('正文物流表匹配送货单号而非运单号，保留标题后全部记录','2行送货单记录',()=>{const html='<table><tr><td>标题</td></tr><tr><td>送货单号</td><td>备注</td></tr><tr><td>00001</td><td>第一行</td></tr><tr><td>00002</td><td>第二行</td></tr></table><table><tr><th>运单号</th></tr><tr><td>不能混入</td></tr></table>';const out=mlLogisticsCollection({sources:[],tables:{fields:[],rows:[]},body_tables:[{html,folder:'Root',uid:1}]});return out.logistics.rows.length===2&&out.logistics.fields[0]==='送货单号'&&out.logistics.rows[1].cells[0][1]==='00002'?'2行送货单记录':'正文匹配范围错误';});
    await nextTurn();
    await check('每项目文件夹多选全部传给扫描，无选择不能执行','2个文件夹传入正确',async()=>{const previous=mlCollectProjects;let roots=[];mlCollectProjects=async(a,selection)=>{roots=selection.logistics;return {matching_mail:2,excel_files:0,parsed_files:0,attachment_count:0,scope:[{folder:SHIP},{folder:ACK}],sources:[],sn:{fields:[],rows:[]},shipping:{fields:[],rows:[]},logistics:{fields:[],rows:[]},issues:[],issue_count:0}};mlCollectOpen();const d=document.querySelector('.ml-collect');try{d.querySelectorAll('[data-collect-root]').forEach(i=>i.checked=false);const choices=[...d.querySelectorAll('[data-project="logistics"]')];choices[0].onchange();const disabled=d.querySelector('[data-project-run="logistics"]').disabled;for(const input of choices)input.checked=[SHIP,ACK].includes(input.dataset.collectRoot);choices[0].onchange();d.querySelector('[data-key="logistics"]').click();await runCurrentCollection(d);return disabled&&roots.length===2&&roots.includes(SHIP)&&roots.includes(ACK)?'2个文件夹传入正确':'多选未传递';}finally{d.close();mlCollectProjects=previous;}});
    await check('三个下拉仅保留文件夹复选列表，多选互不影响','独立多选且无搜索按钮',()=>{mlCollectOpen();const d=document.querySelector('.ml-collect');try{const projects=[...d.querySelectorAll('[data-collect-project]')],first=projects[0],other=projects[2];const inputs=[...first.querySelectorAll('[data-collect-root]')];inputs.forEach(i=>i.checked=true);inputs[0].onchange();const n=inputs.length;const otherInput=other.querySelector('[data-collect-root]');otherInput.checked=true;otherInput.onchange();otherInput.checked=false;otherInput.onchange();return n>1&&first.querySelectorAll(':checked').length===n&&!other.querySelector(':checked')&&first.querySelector('[data-selected-label]').textContent.includes(String(n))&&projects.every(p=>!p.querySelector('input[type="search"],button,[data-project-all],[data-project-none]'))?'独立多选且无搜索按钮':'多选互相影响或仍有搜索按钮';}finally{d.close();}});
    await check('项目独立范围输出，联合扫描只执行一次','各项目范围准确',async()=>{const old=mlCollectSubtree,folders=ML.folders;let calls=0;ML.folders=[{name:'A',delimiter:'/'},{name:'A/Sub',delimiter:'/'},{name:'B',delimiter:'/'}];mlCollectSubtree=async()=>{calls++;const rows=[{source:0,cells:[[0,'A']]},{source:1,cells:[[0,'A-sub']]},{source:2,cells:[[0,'B']]}];return {sources:[{folder:'A'},{folder:'A/Sub'},{folder:'B'}],sn:{fields:['SN'],rows},shipping:{fields:['项目'],rows},logistics:{fields:['送货单号'],rows}};};try{const out=await mlCollectProjects(ML.active,{shipping_sn:['A'],logistics:['B'],lingyun:['A']},()=>{});return calls===1&&out.sn.rows.length===2&&out.logistics.rows.length===1&&out.logistics.rows[0].source===2&&out.lingyun.rows.length===0?'各项目范围准确':'项目数据串范围';}finally{mlCollectSubtree=old;ML.folders=folders;}});
    await check('四个结果页签无需选择文件夹也固定显示','四页签及占位正确',()=>{mlCollectOpen();const d=document.querySelector('.ml-collect');try{d.querySelectorAll('[data-collect-root]').forEach(i=>i.checked=false);d.querySelector('[data-collect-root]').onchange();const tabs=[...d.querySelectorAll('[role="tab"]')];const visible=tabs.length===4&&tabs.every(t=>!t.hidden)&&tabs.map(t=>t.textContent).join('|')==='SN 汇总表|发货清单总表|凌云商务|跨越物流截图';d.querySelector('[data-key="lingyun"]').click();const placeholder=d.querySelector('[role="tabpanel"]').textContent.includes('暂时占位');d.querySelector('[data-key="logistics"]').click();return visible&&placeholder&&d.querySelector('[role="tabpanel"]').getAttribute('aria-labelledby')==='ml-collect-logistics'&&d.querySelector('[data-project-run="lingyun"]').disabled?'四页签及占位正确':'页签被隐藏或选择触发执行';}finally{d.close();}});
    await check('附件补扫失败仍扫描正文并保留原始邮件计数','正文2行与附件数据保留',async()=>{const fetchOld=window.fetch,refreshOld=mlRefreshFolders,recoverOld=mlRecoverExcelSizeErrors,foldersOld=ML.folders,errorOld=ML.folderError;let bodyCalls=0;ML.folders=[{name:SHIP,delimiter:'/'}];ML.folderError='';mlRefreshFolders=async()=>{};mlRecoverExcelSizeErrors=async()=>{throw Error('模拟附件补扫断开')};window.fetch=async(url,options)=>{const path=new URL(url,location.href).pathname;if(path.endsWith('/collect'))return {json:async()=>({success:true,data:{matching_mail:1,excel_files:1,parsed_files:1,sources:[{folder:SHIP,file:'已读取.xlsx'}],sn:{fields:['SN'],rows:[{source:0,line:2,cells:[[0,'原附件保留']]}]},shipping:{fields:[],rows:[]},issues:[],issue_count:0}})};if(path.endsWith('/list'))return {json:async()=>({success:true,data:{items:[{uid:1,subject:'正文表格',date:'2026-01-01'}],has_more:false}})};if(path.endsWith('/file-inventory')){bodyCalls++;return {ok:true,json:async()=>({success:true,data:{body_table_scan_version:1,body_html:['<table><tr><td>送货单号</td><td>备注</td></tr><tr><td>00001</td><td>一</td></tr><tr><td>00002</td><td>二</td></tr></table>']}})}};throw Error('禁止其他接口:'+path);};try{const out=await mlCollectSubtree(ML.active,SHIP,()=>{},true);return bodyCalls===1&&out.matching_mail===1&&out.sn.rows[0].cells[0][1]==='原附件保留'&&out.logistics.rows.length===2&&out.issue_count===1&&out.scope[0].status==='partial'?'正文2行与附件数据保留':'正文被附件异常跳过';}finally{window.fetch=fetchOld;mlRefreshFolders=refreshOld;mlRecoverExcelSizeErrors=recoverOld;ML.folders=foldersOld;ML.folderError=errorOld;}});
    await check('旧后端不支持正文接口时不调用标已读接口','明确缺接口并保留附件',async()=>{const old=window.fetch;let read=false;window.fetch=async url=>{const path=new URL(url,location.href).pathname;if(path.endsWith('/read'))read=true;if(path.endsWith('/list'))return {json:async()=>({success:true,data:{items:[{uid:1}],has_more:false}})};if(path.endsWith('/file-inventory'))return {status:405,ok:false};throw Error('不允许其他请求');};try{const out=await mlCollectBodyTables({matching_mail:1,issue_count:0,issues:[],sn:{fields:['SN'],rows:[{cells:[[0,'原附件']]}]}},ML.active,SHIP,()=>{});return !read&&out.issue_count===1&&out.issues[0].message.includes('更新后的后端')&&out.sn.rows[0].cells[0][1]==='原附件'?'明确缺接口并保留附件':'误报空结果或改变邮件状态';}finally{window.fetch=old;}});
    await check('正文独立扫描所有列表批次，不限80封','201封正文扫描完整',async()=>{const old=window.fetch;let inventories=0;window.fetch=async url=>{const u=new URL(url,location.href);if(u.pathname.endsWith('/list')){const offset=Number(u.searchParams.get('offset'));return {json:async()=>({success:true,data:{items:Array.from({length:offset===0?200:1},(_,i)=>({uid:offset+i+1,subject:'正文'})),has_more:offset===0}})}};if(u.pathname.endsWith('/file-inventory')){inventories++;return {ok:true,json:async()=>({success:true,data:{body_table_scan_version:1,body_html:[]}})}};throw Error('其他请求');};try{await mlCollectBodyTables({issue_count:0,issues:[]},ML.active,SHIP,()=>{});return inventories===201?'201封正文扫描完整':'正文扫描被截断';}finally{window.fetch=old;}});
    await check('归集失败不误报0邮件或无匹配表，自动展开原因','未知总数且原因展开',async()=>{const old=mlCollectProjects;mlCollectProjects=async()=>({matching_mail:0,excel_files:0,parsed_files:0,attachment_count:0,sources:[],scope:[{folder:SHIP,status:'failed'}],sn:{fields:[],rows:[]},shipping:{fields:[],rows:[]},logistics:{fields:[],rows:[]},issues:[{folder:SHIP,message:'测试目录读取失败'}],issue_count:1});mlCollectOpen();const d=document.querySelector('.ml-collect');try{const i=d.querySelector('[data-project="logistics"]');i.checked=true;i.onchange();d.querySelector('[data-key="logistics"]').click();await runCurrentCollection(d);d.querySelector('[data-key="logistics"]').click();return d.querySelector('[role="status"]').textContent.includes('邮件总数未知')&&d.querySelector('[role="tabpanel"]').textContent.includes('不能据此判断')&&d.querySelector('.ml-collect-issues').open&&d.querySelector('.ml-collect-issues').textContent.includes('测试目录读取失败')?'未知总数且原因展开':'仍把失败误报为空';}finally{d.close();mlCollectProjects=old;}});
    await check('先发货后物流只更新物流，保留发货数据数量分页和来源','各任务结果完全隔离',async()=>{const old=mlCollectProjects;let release,calls=[];const wait=new Promise(r=>release=r);mlCollectProjects=async(a,selection)=>{calls.push(selection);const shipping=selection.shipping_sn.length>0;if(!shipping)await wait;const n=shipping?45:1;return {matching_mail:n,excel_files:1,parsed_files:1,sources:[{folder:shipping?SHIP:ACK,subject:shipping?'发货来源':'物流来源',file:'测试.xlsx'}],sn:{fields:['SN'],rows:shipping?Array.from({length:n},(_,i)=>({source:0,line:i+2,cells:[[0,'SN-'+i]]})):[]},shipping:{fields:['项目'],rows:shipping?[{source:0,line:2,cells:[[0,'发货记录']]}]:[]},logistics:{fields:['送货单号'],rows:shipping?[]:[{source:0,line:2,cells:[[0,'000物流']]}]},scope:[{folder:shipping?SHIP:ACK,status:'scanned',scanned_mail:n}],issues:[],issue_count:0};};mlCollectOpen();const d=document.querySelector('.ml-collect');try{await runCurrentCollection(d);d.querySelector('[data-step="1"]').click();const before=d.querySelector('[role="tabpanel"]').textContent;const snTitle=d.querySelector('[data-key="sn"]').textContent,shipTitle=d.querySelector('[data-key="shipping"]').textContent;const i=d.querySelector('[data-project="logistics"]');i.checked=true;i.onchange();const selectionKept=d.querySelector('[role="tabpanel"]').textContent===before;d.querySelector('[data-key="logistics"]').click();const pending=runCurrentCollection(d);d.querySelector('[data-key="sn"]').click();const whileRunning=d.querySelector('[role="tabpanel"]').textContent===before&&d.querySelector('[role="tabpanel"]').getAttribute('aria-busy')==='false'&&d.querySelector('[role="status"]').textContent.includes('发货&SN');release();await pending;const after=d.querySelector('[role="tabpanel"]').textContent===before&&d.querySelector('[data-key="sn"]').textContent===snTitle&&d.querySelector('[data-key="shipping"]').textContent===shipTitle&&d.querySelector('.ml-collect-pager span').textContent.includes('第 2');d.querySelector('[data-key="shipping"]').click();const shipKept=d.querySelector('[role="tabpanel"]').textContent.includes('发货记录');d.querySelector('[data-key="logistics"]').click();const logistic=d.querySelector('[role="tabpanel"]').textContent.includes('000物流')&&d.querySelector('[role="tabpanel"]').textContent.includes('物流来源');return selectionKept&&whileRunning&&after&&shipKept&&logistic&&calls.length===2&&calls[1].shipping_sn.length===0&&calls[1].logistics.length===1?'各任务结果完全隔离':'结果、范围、来源或分页串任务';}finally{release();d.close();mlCollectProjects=old;}});
    await check('物流失败保留上次物流和发货结果，未选当前任务不能执行','失败不清空且入口按页签',async()=>{const old=mlCollectProjects;let step=0;mlCollectProjects=async(a,selection)=>{if(++step===3)throw Error('仅物流测试失败');return {matching_mail:1,excel_files:1,parsed_files:1,sources:[{folder:SHIP,subject:'旧来源',file:'测试.xlsx'}],sn:{fields:['SN'],rows:[{source:0,line:2,cells:[[0,'旧SN']]}]},shipping:{fields:[],rows:[]},logistics:{fields:['送货单号'],rows:[{source:0,line:2,cells:[[0,'旧物流']]}]},scope:[],issues:[],issue_count:0};};mlCollectOpen();const d=document.querySelector('.ml-collect');try{d.querySelector('[data-key="logistics"]').click();const disabled=d.querySelector('[data-project-run="logistics"]').disabled;await runCurrentCollection(d);const noCall=step===0;d.querySelector('[data-key="sn"]').click();await runCurrentCollection(d);const i=d.querySelector('[data-project="logistics"]');i.checked=true;i.onchange();d.querySelector('[data-key="logistics"]').click();await runCurrentCollection(d);await runCurrentCollection(d);const retained=d.querySelector('[role="tabpanel"]').textContent.includes('旧物流')&&d.querySelector('[role="status"]').textContent.includes('仅物流测试失败');d.querySelector('[data-key="sn"]').click();const snKept=d.querySelector('[role="tabpanel"]').textContent.includes('旧SN')&&!d.querySelector('[role="status"]').textContent.includes('物流测试失败');d.querySelector('[data-key="lingyun"]').click();return disabled&&noCall&&retained&&snKept&&d.querySelector('[data-project-run="lingyun"]').disabled?'失败不清空且入口按页签':'失败清空或执行串任务';}finally{d.close();mlCollectProjects=old;}});
    await check('无表头七列物流表12条，整表共用地址联系人电话','12行及公共信息准确',()=>{const rows=Array.from({length:12},(_,i)=>`<tr><td>${20000000+i}</td>${i===0||i<6||i===6||i===9?`<td ${i===6||i===9?'rowspan="3"':''}>IIV${100+i}</td>`:''}<td>测试南海NT0101机房</td><td>DSPOXS20261027${String(i).padStart(4,'0')}</td>${i===0?'<td></td><td>陈乙</td><td>13800000001</td>':i===1?'<td rowspan="11" colspan="3">广东省测试市南海区测试街4号\nKY400000000001 15箱</td>':''}</tr>`).join('');const result=mlHtmlTableData('<table>'+rows+'</table>',{folder:SHIP,uid:77},true),t=result.tables;return t.rows.length===12&&t.fields.slice(0,7).join('|')==='dn|套号|idc|送货单号|地址|联系人|电话'&&t.rows.every(r=>{const c=new Map(r.cells);return c.get(4).includes('测试街4号')&&c.get(5)==='陈乙'&&c.get(6)==='13800000001'})&&new Map(t.rows[7].cells).get(1)==='IIV106'?'12行及公共信息准确':'首行丢失或公共信息未继承:'+JSON.stringify({fields:t.fields,count:t.rows.length,first:t.rows[0],seventh:t.rows[7]});});
    await check('四列表头物流表合并送货单号和地址展开，提取混合联系人电话','3行合并格和物流信息准确',()=>{const html='<table><tr><td>DN</td><td>IDC</td><td>送货单号</td><td>地址</td></tr><tr><td>0001</td><td>测试DC</td><td rowspan="3">DSPOXS2026112500259</td><td rowspan="3">测试市工业大道6区1号楼 陈乙 13800000001 KY400000000002 5箱</td></tr><tr><td>0002</td><td>测试DC</td></tr><tr><td>0003</td><td>测试DC</td></tr></table>';const t=mlHtmlTableData(html,{folder:ACK},true).tables;const val=(r,f)=>new Map(r.cells).get(t.fields.indexOf(f));return t.rows.length===3&&t.rows.every(r=>val(r,'送货单号')==='DSPOXS2026112500259'&&val(r,'联系人')==='陈乙'&&val(r,'电话')==='13800000001'&&val(r,'运单号')==='KY400000000002'&&val(r,'箱数')==='5'&&val(r,'地址')==='测试市工业大道6区1号楼')&&val(t.rows[0],'DN')==='0001'?'3行合并格和物流信息准确':'合并格错位或混合地址丢失';});
    await check('七列表头保留各行联系人地址电话及额外字段','2行各自信息不串用',()=>{const html='<table><tr><td>DN</td><td>套号</td><td>IDC</td><td>送货单号</td><td>地址</td><td>联系<br>人</td><td>电话</td><td>额外字段</td></tr><tr><td>001</td><td>IIV1</td><td>测试DC1</td><td>DSPOXS0001</td><td>测试路112号 KY400000000003 8箱</td><td>陈乙</td><td>13800000001</td><td> 原样 </td></tr><tr><td>002</td><td>IIV2</td><td>测试DC2</td><td>DSPOXS0002</td><td>测试路66号 KY400000000004 3箱</td><td>林甲</td><td>13800000002</td><td>第二行</td></tr></table>';const t=mlHtmlTableData(html,{folder:SHIP},true).tables,val=(r,f)=>new Map(r.cells).get(t.fields.indexOf(f));return t.rows.length===2&&val(t.rows[0],'联系\n人')==='陈乙'&&val(t.rows[1],'电话')==='13800000002'&&val(t.rows[1],'地址').includes('66号')&&val(t.rows[0],'额外字段')===' 原样 '&&val(t.rows[0],'箱数')==='8'?'2行各自信息不串用':'表头/数据错位或串用';});
    await check('不同邮件的无表头物流表不跨来源继承，首行与重复单号保留','来源独立2行保留',()=>{const html=name=>'<table><tr><td>0001</td><td>IIV1</td><td>测试机房</td><td>DSPOXS0001</td><td>'+name+'地址</td><td>陈乙</td><td>13800000001</td></tr></table>';const out=mlLogisticsCollection({sources:[],tables:{fields:[],rows:[]},body_tables:[{folder:SHIP,uid:1,html:html('A')},{folder:ACK,uid:1,html:html('B')}]});return out.logistics.rows.length===2&&out.sources[out.logistics.rows[0].source].folder===SHIP&&out.sources[out.logistics.rows[1].source].folder===ACK&&new Map(out.logistics.rows[1].cells).get(4)==='B地址'?'来源独立2行保留':'首行丢失或跨邮件串信息';});
    await check('无表头非物流表不凭七列数量误归集，冲突公用联系人不取首条','无关表排除和冲突留空',()=>{const unrelated=mlHtmlTableData('<table><tr>'+Array.from({length:7},(_,i)=>'<td>普通'+i+'</td>').join('')+'</tr></table>',{},true);const html='<table><tr><td>1</td><td>IIV1</td><td>测试机房</td><td>DSPOXS0001</td><td>共用地址</td><td>陈乙</td><td>13800000001</td></tr><tr><td>2</td><td>IIV2</td><td>测试机房</td><td>DSPOXS0002</td><td>共用地址</td><td>林甲</td><td>13800000002</td></tr><tr><td>3</td><td>IIV3</td><td>测试机房</td><td>DSPOXS0003</td><td></td><td></td><td></td></tr></table>';const t=mlHtmlTableData(html,{},true).tables,c=new Map(t.rows[2].cells);return unrelated.tables.rows.length===0&&c.get(4)==='共用地址'&&c.get(5)===''&&c.get(6)===''?'无关表排除和冲突留空':'把非物流表纳入或冲突擅自填值';});
    await check('归集弹窗右上有带图标同步入口，快照包含全部行','同步入口和完整快照正确',()=>{mlCollectOpen();const d=document.querySelector('.ml-collect');try{const b=d.querySelector('[data-base-sync]'),table={fields:['DN','DN','地址'],rows:Array.from({length:81},(_,i)=>({source:0,line:i+2,cells:[[0,'000'+i],[1,'额外'],[2,' 原地址\n保留']]}))},report={issue_count:0,sources:[{folder:SHIP,subject:'来源'}],logistics:table};const s=mlBaseSnapshot(report,'logistics','物流',false);let blocked=false;try{mlBaseSnapshot({...report,issue_count:1},'logistics','物流',false)}catch{blocked=true}return !!b.querySelector('svg')&&b.type==='button'&&b.textContent.includes('同步至多维表格')&&s.rows.length===81&&s.rows[0][1]==='0000'&&new Set(s.columns.map(c=>c.label)).size===s.columns.length&&blocked?'同步入口和完整快照正确':'缺图标、截断或字段冲突';}finally{d.close();}});
    await check('每个下拉有独立执行按钮，不需先切tab且无总开关','三个按钮绑定正确',async()=>{const old=mlCollectProjects;let calls=[];mlCollectProjects=async(a,s)=>{calls.push(s);return {matching_mail:1,excel_files:0,parsed_files:0,sources:[{folder:SHIP,subject:'独立物流'}],sn:{fields:[],rows:[]},shipping:{fields:[],rows:[]},logistics:{fields:['送货单号'],rows:[{source:0,line:2,cells:[[0,'00001']]}]},scope:[],issues:[],issue_count:0}};mlCollectOpen();const d=document.querySelector('.ml-collect');try{const btns=[...d.querySelectorAll('[data-project-run]')];const input=d.querySelector('[data-project="logistics"]');input.checked=true;input.onchange();const structure=btns.length===3&&!d.querySelector('[type="submit"]')&&btns.every(b=>!!b.closest('.ml-collect-project').querySelector('[data-collect-project]'));const defaultSn=d.querySelector('[data-key="sn"]').getAttribute('aria-selected')==='true';await d.querySelector('[data-project-run="logistics"]').onclick();const auto=d.querySelector('[data-key="logistics"]').getAttribute('aria-selected')==='true';await d.querySelector('[data-project-run="lingyun"]').onclick();return structure&&defaultSn&&auto&&calls.length===1&&calls[0].shipping_sn.length===0&&calls[0].logistics.length===1&&d.querySelector('[data-project-run="lingyun"]').disabled&&d.querySelector('[data-key="sn"]').textContent==='SN 汇总表'?'三个按钮绑定正确':'总开关仍在或按钮依赖当前tab';}finally{d.close();mlCollectProjects=old;}});
    await check('物流邮件按目录UID去重，多表同行合计且无关来源不列','2封匹配邮件准确',()=>{const report={sources:[{folder:SHIP,uid:1,subject:'同邮件附件'},{folder:SHIP,uid:1,subject:'同邮件正文'},{folder:ACK,uid:1,subject:'其他目录同UID'},{folder:SHIP,uid:2,subject:'无关邮件'}],logistics:{rows:[{source:0},{source:0},{source:1},{source:2}]}};const mails=mlLogisticsMailList(report);return mails.length===2&&mails[0].rows===3&&mails[0].table_count===2&&mails[1].folder===ACK&&!mails.some(m=>m.subject==='无关邮件')?'2封匹配邮件准确':'去重或匹配范围错误';});
    await check('物流底部邮件全量对应结果且分批展示，切换发货隐藏但保留','81封匹配列表完整',async()=>{const old=mlCollectProjects;mlCollectProjects=async()=>{const sources=Array.from({length:81},(_,i)=>({folder:SHIP,uid:i+1,subject:'匹配邮件-'+(i+1),sent_at:'2026-01-01',file:'a.xlsx',sheet:'表'}));return {sources,matching_mail:81,excel_files:81,parsed_files:81,issue_count:0,issues:[],scope:[],sn:{fields:[],rows:[]},shipping:{fields:[],rows:[]},logistics:{fields:['送货单号'],rows:sources.map((_,i)=>({source:i,line:2,cells:[[0,'000'+i]]}))}};};mlCollectOpen();const d=document.querySelector('.ml-collect');try{const i=d.querySelector('[data-project="logistics"]');i.checked=true;i.onchange();await d.querySelector('[data-project-run="logistics"]').onclick();const section=d.querySelector('.ml-collect-mails'),first=!section.hidden&&section.querySelectorAll('article').length===80&&section.querySelector('[data-mail-total]').textContent.includes('81');section.querySelector('[data-mail-more]').click();const all=section.querySelectorAll('article').length===81&&section.textContent.includes('匹配邮件-81');d.querySelector('[data-key="sn"]').click();const hide=section.hidden;d.querySelector('[data-key="logistics"]').click();return first&&all&&hide&&!section.hidden&&section.querySelectorAll('article').length===81?'81封匹配列表完整':'分页截断或跨tab显示';}finally{d.close();mlCollectProjects=old;}});
    await check('查看物流匹配邮件定位原目录UID，列表本身不打开邮件','只在点击时打开正确邮件',async()=>{await pick(SHIP);const collectOld=mlCollectProjects,pickOld=mlPickFolder,openOld=mlOpen;let picked='',opened=0;mlCollectProjects=async()=>({matching_mail:1,excel_files:1,parsed_files:1,issue_count:0,issues:[],scope:[],sources:[{folder:ACK,uid:99,subject:'查看测试',file:'test.xlsx'}],logistics:{fields:['送货单号'],rows:[{source:0,line:2,cells:[[0,'0001']]}]}});mlPickFolder=f=>{picked=f;ML.folder=f;};mlOpen=async u=>opened=u;mlCollectOpen();const d=document.querySelector('.ml-collect');try{const i=d.querySelector('[data-project="logistics"]');i.checked=true;i.onchange();await d.querySelector('[data-project-run="logistics"]').onclick();const before=opened===0;await d.querySelector('.ml-collect-mail-item button').onclick();await nextTurn();return before&&picked===ACK&&opened===99&&!d.open?'只在点击时打开正确邮件':'自动打开或目录串UID:'+JSON.stringify({before,picked,opened,connected:d.isConnected,visible:mlIsFolderVisible(ACK),selectable:mlAllFolders().find(f=>f.name===ACK)?.selectable});}finally{d.close();mlCollectProjects=collectOld;mlPickFolder=pickOld;mlOpen=openOld;}});
    await check('跨目录打开首80封以外的物流原邮件不被列表加载清空','旧邮件正文正常显示',async()=>{await pick(ACK);const old=mlCollectProjects;mlCollectProjects=async()=>({matching_mail:1,excel_files:1,parsed_files:1,issue_count:0,sources:[{folder:SHIP,uid:1,subject:'发货通知 1'}],logistics:{fields:['送货单号'],rows:[{source:0,line:2,cells:[[0,'0001']]}]}});mlCollectOpen();const d=document.querySelector('.ml-collect');try{const i=d.querySelector('[data-project="logistics"]');i.checked=true;i.onchange();await d.querySelector('[data-project-run="logistics"]').onclick();await d.querySelector('.ml-collect-mail-item button').onclick();return ML.folder===SHIP&&ML.uid===1&&!ML.items.some(m=>m.uid===1)&&el('ml-view').textContent.includes('发货正文 1')?'旧邮件正文正常显示':'列表加载覆盖原邮件';}finally{d.close();mlCollectProjects=old;}});
    await check('混合地址拆为纯地址姓名电话运单号箱数，姓名换行可识别','5项拆分准确无重复',()=>{const html='<table><tr><td>DN</td><td>IDC</td><td>送货单号</td><td>地址</td></tr><tr><td>0001</td><td>测试DC</td><td>DSPOXS001</td><td>广东省测试市曲江区工业大道b6区万国数据1号楼 张立<br>明 13800000001 ky400000000004 12箱</td></tr></table>';const out=mlLogisticsCollection({sources:[],tables:{fields:[],rows:[]},body_tables:[{html,folder:SHIP,uid:1}]});const t=out.logistics,val=f=>new Map(t.rows[0].cells).get(t.fields.indexOf(f));return val('地址')==='广东省测试市曲江区工业大道b6区万国数据1号楼'&&val('联系人')==='张立明'&&val('电话')==='13800000001'&&val('运单号')==='ky400000000004'&&val('箱数')==='12'&&new Set(t.fields).size===t.fields.length&&t.rows[0].address_original[0].value.includes('张立\n明')?'5项拆分准确无重复':'地址拆分或原内容保留错误';});
    await check('已有物流字段保留原名，跨来源不添加派生重复列','原名保留且无新别名',()=>{const html=fields=>'<table><tr>'+fields.map(f=>'<td>'+f+'</td>').join('')+'</tr><tr><td>DSPOXS001</td><td>测试数据中心2号楼 陈乙 13800000001 KY400000000005 6箱</td>'+fields.slice(2).map(()=>'<td></td>').join('')+'</tr></table>';const out=mlLogisticsCollection({sources:[],tables:{fields:[],rows:[]},body_tables:[{html:html(['送货单号','收货地址','收货人','联系电话','物流单号','箱数']),folder:SHIP,uid:1},{html:html(['送货单号','收货地址']),folder:ACK,uid:1}]});const t=out.logistics,val=(r,f)=>new Map(r.cells).get(t.fields.indexOf(f));return t.rows.length===2&&['收货地址','联系人','联系电话','物流单号','箱数'].every(f=>t.fields.includes(f))&&['地址','姓名','收货人','电话','运单号'].every(f=>!t.fields.includes(f))&&t.rows.every(r=>val(r,'收货地址')==='测试数据中心2号楼'&&val(r,'联系人')==='陈乙'&&val(r,'联系电话')==='13800000001'&&val(r,'物流单号')==='KY400000000005'&&val(r,'箱数')==='6')?'原名保留且无新别名':'派生列重复或原名被替换';});
    await check('多个姓名电话运单箱数不擅取第一项，已有字段不覆盖','冲突原文及已有字段保留',()=>{const parts=MLLogistics.addressParts('测试地址 陈乙 13800000001 KY400000000001 2箱 林甲 13800000002 KY400000000002 3箱');const t=MLLogistics.prepareTable({fields:['地址','姓名','电话','运单号','箱数'],rows:[{source:0,cells:[[0,'测试地址 陈乙 13800000001 KY400000000001 2箱'],[1,'原姓名'],[2,'原电话'],[3,'原单号'],[4,'9']]}]});const v=new Map(t.rows[0].cells);return !parts.phone&&!parts.contact&&!parts.ky&&!parts.boxes&&parts.address===parts.raw&&v.get(1)==='原姓名'&&v.get(2)==='原电话'&&v.get(3)==='原单号'&&v.get(4)==='9'&&t.fields.length===5?'冲突原文及已有字段保留':'冲突擅取或覆盖原字段';});
    await check('截图无表头按dn套号idc送货单号生成标题且整表共享信息','12行及9列统一准确',()=>{const rows=Array.from({length:12},(_,i)=>'<tr><td>'+('000'+i)+'</td><td>IIV'+i+'</td><td>测试南海NT0101机房</td><td>DSPOXS000'+(i%3)+'</td>'+(i===0?'<td></td><td>陈乙</td><td>13800000001</td>':i===1?'<td rowspan="11" colspan="3">15箱<br>广东省测试市南海区测试街4号<br>KY400000000001 15箱</td>':'')+'</tr>').join('');const out=mlLogisticsCollection({sources:[],tables:{fields:[],rows:[]},body_tables:[{html:'<table>'+rows+'</table>',folder:SHIP,uid:1}]});const t=out.logistics,val=(r,f)=>new Map(r.cells).get(t.fields.indexOf(f));return t.rows.length===12&&t.fields.join('|')==='dn|套号|idc|送货单号|地址|联系人|电话|运单号|箱数'&&val(t.rows[0],'dn')==='0000'&&t.rows.every(r=>val(r,'地址')==='广东省测试市南海区测试街4号'&&val(r,'联系人')==='陈乙'&&val(r,'电话')==='13800000001'&&val(r,'运单号')==='KY400000000001'&&val(r,'箱数')==='15')&&val(t.rows[3],'送货单号')==='DSPOXS0000'?'12行及9列统一准确':'首行/重复单号丢失、标题或公共信息错误';});
    await check('已有发货单号表头直接读取且不改已有DN和IDC标题','真实表头原名不变',()=>{const html='<table><tr><td>DN</td><td>IDC</td><td>发货单号</td><td>姓名</td></tr><tr><td>001</td><td>测试DC</td><td>DSPOXS0001</td><td>陈乙</td></tr></table>';const t=mlHtmlTableData(html,{folder:SHIP},true).tables;return t.rows.length===1&&t.fields.join('|')==='DN|IDC|发货单号|姓名'&&new Map(t.rows[0].cells).get(0)==='001'?'真实表头原名不变':'已有表头被重命名';});
    await check('物流人员统一联系人并删除送货人未命名机房自定义字段','联系人唯一且无自定义字段',()=>{const table={fields:['dn','套号','idc','送货单号','地址','姓名','联系人','电话','运单号','箱数','送货人','未命名列 11','机房','备注'],rows:[{source:0,line:2,cells:[[0,'0001'],[1,'IIV1'],[2,'IDC机房原值'],[3,'DSPOXS001'],[4,'测试地址'],[5,'陈乙'],[6,'陈乙'],[7,'13800000001'],[8,'KY400000000001'],[9,'15'],[10,'不能当联系人'],[11,'未知'],[12,'不显示'],[13,'自定义']]}]};const out=mlLogisticsCollection({sources:[{folder:SHIP,uid:1,delivery_table:true,fields:table.fields}],tables:table,sn:{fields:['SN'],rows:[{cells:[[0,'原SN']]}]}});const t=out.logistics;return t.fields.join('|')==='dn|套号|idc|送货单号|地址|联系人|电话|运单号|箱数'&&new Map(t.rows[0].cells).get(5)==='陈乙'&&new Map(t.rows[0].cells).get(2)==='IDC机房原值'&&out.sources[0].fields.includes('送货人')&&out.sn.rows[0].cells[0][1]==='原SN'?'联系人唯一且无自定义字段':'人员混入或删除了原表/IDC内容';});
    await pick(SHIP);
    el('summary').textContent=`${pass} / ${total} 项通过`;
  } catch(e) {el('summary').textContent='自测未完成：'+e.message;}
  finally {failFolders=false;run.disabled=false;}
}
el('run').addEventListener('click',runChecks);
runChecks();
