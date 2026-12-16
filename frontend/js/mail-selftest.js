/* Only loaded by mail-selftest.html. No real API helper, login, storage or network access. */
const SHIP = 'INBOX/&U9GNJ24FU1U-', ACK = 'INBOX/回执', UNKNOWN = 'INBOX/数量未知';
const box = new Map();
let failFolders = false, folderRequests = 0, listRequests = 0;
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
  mlResetMailboxView(); ML.demo = null; ML.active = 'fixture';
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
    const visible = preferences.get(ML.active) || [];
    return {success:true,data:{folders:folders.filter(f => visible.includes(f.name)),display_folders:preferences.get(ML.active) ?? null}};
  }
  const rows = box.get(q.get('folder'));
  if (!rows) throw new Error('未识别的原始 IMAP 目录路径');
  if (pathname === '/api/modules/mail/list') {
    listRequests++;
    const items = rows.filter(m=>!q.get('q') || [m.subject,m.from,m.text].some(s=>s.includes(q.get('q'))));
    const start=Number(q.get('offset')), size=Number(q.get('limit'));
    return {success:true,data:{items:items.slice(start,start+size).map(m=>({...m})),total:items.length,has_more:start+size<items.length}};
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
    await pick(SHIP);
    el('summary').textContent=`${pass} / ${total} 项通过`;
  } catch(e) {el('summary').textContent='自测未完成：'+e.message;}
  finally {failFolders=false;run.disabled=false;}
}
el('run').addEventListener('click',runChecks);
runChecks();
