/* Only loaded by mail-selftest.html. No real API helper, login, storage or network access. */
const SHIP = 'INBOX/&U9GNJ24FU1U-', ACK = 'INBOX/回执', UNKNOWN = 'INBOX/数量未知';
const box = new Map();
let failFolders = false;
function resetFixture() {
  box.clear();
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
async function apiGet(path) {
  const {pathname,searchParams:q} = new URL(path,'https://fixture.invalid');
  if (pathname === '/api/modules/mail/folders') {
    if (failFolders) throw new Error('模拟目录请求失败');
    const folders = [SHIP, ACK, UNKNOWN].map(name => ({name, count:name===UNKNOWN ? null : box.get(name).length}));
    folders.push({name:'Sent', count:0, role:'sent', selectable:true}, {name:'工作目录', selectable:false, count:null});
    return {success:true,data:{folders}};
  }
  const rows = box.get(q.get('folder'));
  if (!rows) throw new Error('未识别的原始 IMAP 目录路径');
  if (pathname === '/api/modules/mail/list') {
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
    await check('系统目录和空目录统一显示在收件箱下','收件箱 + 4 个可打开的目录',()=>{const nav=el('ml-tabs').closest('nav');return el('ml-tabs').textContent.trim()==='收件箱' && nav?.contains(el('ml-folder-tree')) && buttons().length===4 && buttons().find(b=>b.dataset.folder==='Sent')?.querySelector('.ml-tab-badge')?.textContent==='0'?'收件箱 + 4 个可打开的目录':'归属、数量或空目录显示错误';});
    await check('中文子文件夹可见，操作仍使用原始目录路径','INBOX/发货清单',()=>buttons().find(b=>b.dataset.folder===SHIP)?.title);
    await check('未知计数不误标为零','可见且无数字徽标',()=>{const b=buttons().find(b=>b.dataset.folder===UNKNOWN);return b&&!b.querySelector('.ml-tab-badge')?'可见且无数字徽标':'目录缺失或徽标错误';});
    await check('空的系统文件夹可以打开，目录容器不当作邮箱','空邮箱可读，容器不可选',async()=>{await pick('Sent');return !ids().length && el('ml-messages').textContent.includes('没有邮件') && el('ml-folder-tree').textContent.includes('工作目录') && !buttons().some(b=>b.dataset.folder==='工作目录') ? '空邮箱可读，容器不可选' : '目录状态错误';});
    await check('首批邮件','80 / 161',async()=>{await pick(SHIP);return `${ids().length} / ${ML.total}`;});
    await check('向下滚动追加第二批','160',async()=>{await scrollPage();return ids().length;});
    await check('尾批不重不漏且顺序正确','161 封，完整',async()=>{await scrollPage();const a=ids();return a.length===161 && a.every((n,i)=>n===161-i) && !ML.hasMore && el('ml-scroll-status')?.textContent==='已加载全部 161 封'?'161 封，完整':`${a.length} 封，序列或结束标记不符`;});
    await check('滚动提示留在列表底部','是',()=>el('ml-messages').lastElementChild?.id==='ml-scroll-status'?'是':'否');
    await check('同一 UID 切换文件夹后读取正确正文','发货正文 1 → 回执正文 1（3 封）',async()=>{await mlOpen(1);const first=el('ml-read-body')?.textContent.trim();await pick(ACK);await mlOpen(1);return `${first} → ${el('ml-read-body')?.textContent.trim()}（${ids().length} 封）`;});
    await check('切换目录不继承上一个目录的搜索条件','80 / 161，搜索框为空',async()=>{el('ml-q').value='不存在的主题';mlSearch();await nextTurn();if(ids().length) return '搜索未生效';await pick(SHIP);return `${ids().length} / ${ML.total}，搜索框${el('ml-q').value ? '仍有关键词' : '为空'}`;});
    await check('目录请求失败可见，重试后恢复','保留目录 → 恢复',async()=>{failFolders=true;await mlRefreshFolders();mlRepaintFolders();const retained=buttons().length===4 && el('ml-folder-tree').textContent.includes('读取失败');failFolders=false;await mlRefreshFolders();mlRepaintFolders();return retained && buttons().length===4 && !ML.folderError?'保留目录 → 恢复':'未正确提示或恢复';});
    await pick(SHIP);
    el('summary').textContent=`${pass} / ${total} 项通过`;
  } catch(e) {el('summary').textContent='自测未完成：'+e.message;}
  finally {failFolders=false;run.disabled=false;}
}
el('run').addEventListener('click',runChecks);
runChecks();
