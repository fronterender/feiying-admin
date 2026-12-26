/* Offline tests for the backend-fed local folder picker: three-state checkboxes (checked/indet/none), parent cascade up, subtree cascade down, siblings untouched, scan posts selected roots. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
function fixture(){
  const stored=new Map(),posts=[];
  const el=()=>({value:'',innerHTML:'',textContent:'',className:'',disabled:false,isConnected:true,querySelectorAll:()=>[]});
  const modalBody={innerHTML:'',querySelectorAll:()=>[],querySelector:()=>({scrollTop:0})};
  const ctx=vm.createContext({console,window:{},document:{getElementById:el,querySelector:()=>modalBody,querySelectorAll:()=>[]},
    localStorage:{getItem:k=>stored.get(k)||null,setItem:(k,v)=>stored.set(k,v)},
    escapeHtml:s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
    URL,Map,Set,Blob,AbortController,setTimeout,clearTimeout,API_BASE:'',confirm:()=>true,
    openModal:()=>{},closeModal:()=>{},
    apiGet:async()=>({success:true,data:{items:[]}}),
    apiPost:async(url,body)=>{posts.push({url,body});if(url.endsWith('/fs/scan'))return {success:true,data:{entries:body.paths.map(p=>({path:p.split('/').pop(),kind:'folder',size:0,modified:0}))}};return {success:true,data:{}};},
    fetch:async()=>({ok:true,json:async()=>({success:true,data:{}})})});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'drive-sync.js'),'utf8'),ctx);
  const run=s=>vm.runInContext(s,ctx);
  return {ctx,run,posts};
}
function seed(f){
  f.run(`DRIVE_SYNC.fsNodes=new Map([
    ['/Users/测试',{path:'/Users/测试',name:'测试',parent:'',items:[{name:'资料',path:'/Users/测试/资料',parent:'/Users/测试'}],loaded:true}],
    ['/Users/测试/资料',{path:'/Users/测试/资料',name:'资料',parent:'/Users/测试',items:[{name:'空目录',path:'/Users/测试/资料/空目录',parent:'/Users/测试/资料'},{name:'明细',path:'/Users/测试/资料/明细',parent:'/Users/测试/资料'}],loaded:true}],
    ['/Users/测试/资料/空目录',{path:'/Users/测试/资料/空目录',name:'空目录',parent:'/Users/测试/资料',items:[],loaded:true}],
    ['/Users/测试/资料/明细',{path:'/Users/测试/资料/明细',name:'明细',parent:'/Users/测试/资料',items:[],loaded:true}]
  ]);DRIVE_SYNC.fsExplicit=new Set();DRIVE_SYNC.fsDown=new Set();`);
}
(async()=>{let n=0;
  let f=fixture();seed(f);
  // 勾选子目录 明细：子本身全选，父 资料 半选，兄弟 空目录 未选
  f.run(`dsFsToggle('/Users/测试/资料/明细',true)`);
  assert.equal(f.run(`dsFsTriState('/Users/测试/资料/明细')`),'checked','选中子目录全选');
  assert.equal(f.run(`dsFsTriState('/Users/测试/资料')`),'indet','父目录半选');
  assert.equal(f.run(`dsFsTriState('/Users/测试/资料/空目录')`),'none','兄弟节点未选');
  assert.equal(f.run(`DRIVE_SYNC.fsExplicit.size`),1,'explicit 仅直接勾选的子目录');
  assert.ok(f.run(`DRIVE_SYNC.fsExplicit.has('/Users/测试/资料/明细')`),'explicit 含被勾子目录');
  n++;
  // 取消子目录：父无选中后代，回落未选
  f.run(`dsFsToggle('/Users/测试/资料/明细',false)`);
  assert.equal(f.run(`dsFsTriState('/Users/测试/资料')`),'none','取消后父目录未选');
  assert.equal(f.run(`dsFsTriState('/Users/测试/资料/明细')`),'none','子目录未选');
  n++;
  // 改勾兄弟 空目录：另一分支不被带入，父仍半选
  f.run(`dsFsToggle('/Users/测试/资料/空目录',true)`);
  assert.equal(f.run(`dsFsTriState('/Users/测试/资料/空目录')`),'checked');
  assert.equal(f.run(`dsFsTriState('/Users/测试/资料')`),'indet','父目录半选');
  assert.equal(f.run(`dsFsTriState('/Users/测试/资料/明细')`),'none','另一分支不被带入');
  n++;
  // 确认选择：把实选根目录 POST 到 fs/scan 并填充清单
  // 先种入上一次残留的浏览器句柄与多根树，确认新目录后必须清除，避免沿用旧文件夹
  f.run(`DRIVE_SYNC.handle={kind:'directory',name:'旧目录'};DRIVE_SYNC.roots=[{name:'旧目录',handle:{},tree:{},files:new Map(),dirs:new Set()}];`);
  await f.run(`dsConfirmFsSelection()`);
  const scan=f.posts.find(p=>p.url.endsWith('/fs/scan'));
  assert.ok(scan,'调用了 fs/scan');
  assert.equal(scan.body.paths.length,1,'仅提交一个实选根目录');
  assert.equal(scan.body.paths[0],'/Users/测试/资料/空目录','仅提交实选目录');
  assert.ok(f.run(`DRIVE_SYNC.entries.some(e=>e.path==='空目录')`),'清单已填充');
  assert.equal(f.run(`DRIVE_SYNC.localName`),'空目录','本地名取所选根名');
  assert.equal(f.run(`DRIVE_SYNC.queue.length`),1,'确认后生成一条待执行任务');
  const q=f.run(`DRIVE_SYNC.queue[0]`);
  assert.equal(q.abs,'/Users/测试/资料/空目录','任务记录绝对路径');
  assert.equal(q.rootName,'空目录','任务记录清单根名');
  assert.equal(f.run('DRIVE_SYNC.handle'), null, '确认新目录后旧浏览器句柄已清除');
  assert.equal(f.run('DRIVE_SYNC.roots.length'), 0, '旧多根句柄树已清除');
  n++;
  // 移除任务：队列出队，并剔除其展开出的清单条目，不删除本地或云端文件
  f.run(`dsRemoveQueueTask('${encodeURIComponent('/Users/测试/资料/空目录')}')`);
  assert.equal(f.run(`DRIVE_SYNC.queue.length`),0,'移除后队列清空');
  assert.equal(f.run(`DRIVE_SYNC.entries.length`),0,'移除后清单条目一并剔除');
  n++;
  // 多任务：移除其中一个，其余任务与其清单条目保留
  let f6=fixture();seed(f6);
  f6.run(`dsFsToggle('/Users/测试/资料/空目录',true)`);
  f6.run(`dsFsToggle('/Users/测试/资料/明细',true)`);
  await f6.run(`dsConfirmFsSelection()`);
  assert.equal(f6.run(`DRIVE_SYNC.queue.length`),2,'两个根目录各生成一条任务');
  f6.run(`dsRemoveQueueTask('${encodeURIComponent('/Users/测试/资料/空目录')}')`);
  assert.equal(f6.run(`DRIVE_SYNC.queue.length`),1,'移除一个任务后另一个保留');
  assert.ok(f6.run(`DRIVE_SYNC.entries.some(e=>e.path==='明细')`),'保留任务的清单条目仍在');
  assert.ok(!f6.run(`DRIVE_SYNC.entries.some(e=>e.path==='空目录')`),'被移除任务的条目已剔除');
  n++;
  // 向下联动：勾选父目录 资料，已加载子树（空目录、明细）全部全选；explicit 仅父本身
  let f3=fixture();seed(f3);
  f3.run(`dsFsToggle('/Users/测试/资料',true)`);
  assert.equal(f3.run(`dsFsTriState('/Users/测试/资料')`),'checked','父节点全选');
  assert.equal(f3.run(`dsFsTriState('/Users/测试/资料/空目录')`),'checked','向下联动选中子目录');
  assert.equal(f3.run(`dsFsTriState('/Users/测试/资料/明细')`),'checked','向下联动选中另一子目录');
  assert.equal(f3.run(`DRIVE_SYNC.fsExplicit.size`),1,'explicit 仅父节点');
  assert.ok(f3.run(`DRIVE_SYNC.fsExplicit.has('/Users/测试/资料')`),'explicit 含父节点');
  // 取消父：向下子树全部解除
  f3.run(`dsFsToggle('/Users/测试/资料',false)`);
  assert.equal(f3.run(`dsFsTriState('/Users/测试/资料')`),'none','取消父后父未选');
  assert.equal(f3.run(`dsFsTriState('/Users/测试/资料/空目录')`),'none','子树全部解除');
  assert.equal(f3.run(`dsFsTriState('/Users/测试/资料/明细')`),'none','另一子树解除');
  n++;
  // 未加载子级：父无选中后代应为空框，父整选时未加载子继承全选
  let f4=fixture();
  f4.run(`DRIVE_SYNC.fsNodes=new Map([
    ['/Users/测试/未展开',{path:'/Users/测试/未展开',name:'未展开',parent:'',items:[{name:'子1',path:'/Users/测试/未展开/子1',parent:'/Users/测试/未展开'},{name:'子2',path:'/Users/测试/未展开/子2',parent:'/Users/测试/未展开'}],loaded:true}],
    ['/Users/测试/未展开/子1',{path:'/Users/测试/未展开/子1',name:'子1',parent:'/Users/测试/未展开',items:[],loaded:false}]
  ]);DRIVE_SYNC.fsExplicit=new Set();DRIVE_SYNC.fsDown=new Set();`);
  assert.equal(f4.run(`dsFsTriState('/Users/测试/未展开')`),'none','含未加载子级且无选中后代时父为空框');
  f4.run(`DRIVE_SYNC.fsExplicit.add('/Users/测试/未展开')`);
  assert.equal(f4.run(`dsFsTriState('/Users/测试/未展开')`),'checked','父整选时未加载子级继承全选');
  n++;
  // 父整选后取消一个未展开子级：存在未选子级，父应为半选，其余子级仍选中
  let f5=fixture();
  f5.run(`DRIVE_SYNC.fsNodes=new Map([
    ['/p',{path:'/p',name:'p',parent:'',items:[{name:'A',path:'/p/A',parent:'/p'},{name:'B',path:'/p/B',parent:'/p'}],loaded:true}],
    ['/p/A',{path:'/p/A',name:'A',parent:'/p',items:[],loaded:false}],
    ['/p/B',{path:'/p/B',name:'B',parent:'/p',items:[],loaded:false}]
  ]);DRIVE_SYNC.fsExplicit=new Set();DRIVE_SYNC.fsDown=new Set();`);
  f5.run(`dsFsToggle('/p',true)`);
  assert.equal(f5.run(`dsFsTriState('/p')`),'checked','父整选全选');
  f5.run(`dsFsToggle('/p/A',false)`);
  assert.equal(f5.run(`dsFsTriState('/p/A')`),'none','取消的子级未选');
  assert.equal(f5.run(`dsFsTriState('/p/B')`),'checked','其余子级仍选中');
  assert.equal(f5.run(`dsFsTriState('/p')`),'indet','存在未选子级时父为半选');
  n++;
  // 渲染：根路径条平铺一级子目录，过滤隐藏目录；半选节点带 data-indet，走 data-action 委托
  let f2=fixture();
  f2.run(`DRIVE_SYNC.fsHome={path:'/Users/测试',name:'测试',parent:'',items:[
    {name:'资料',path:'/Users/测试/资料',parent:'/Users/测试'},
    {name:'.secret',path:'/Users/测试/.secret',parent:'/Users/测试'}
  ]};
  DRIVE_SYNC.fsNodes=new Map([
    ['/Users/测试',{path:'/Users/测试',name:'测试',parent:'',items:[{name:'资料',path:'/Users/测试/资料',parent:'/Users/测试'},{name:'.secret',path:'/Users/测试/.secret',parent:'/Users/测试'}],loaded:true}],
    ['/Users/测试/资料',{path:'/Users/测试/资料',name:'资料',parent:'/Users/测试',items:[{name:'明细',path:'/Users/测试/资料/明细',parent:'/Users/测试/资料'},{name:'空目录',path:'/Users/测试/资料/空目录',parent:'/Users/测试/资料'}],loaded:true}],
    ['/Users/测试/资料/明细',{path:'/Users/测试/资料/明细',name:'明细',parent:'/Users/测试/资料',items:[],loaded:true}],
    ['/Users/测试/资料/空目录',{path:'/Users/测试/资料/空目录',name:'空目录',parent:'/Users/测试/资料',items:[],loaded:true}]
  ]);`);
  f2.run(`dsRenderFsPicker()`);
  let html=f2.run(`document.querySelector('#modal-root .modal-body').innerHTML`);
  assert.ok(html.includes('资料'),'一级子目录平铺显示');
  assert.ok(!html.includes('.secret'),'隐藏目录不显示');
  assert.ok(html.includes('/Users/测试'),'根路径条显示主目录');
  assert.ok(html.includes('10000')&&html.includes('20M'),'展示文件数与单文件大小限额');
  assert.ok(html.includes('data-action="expand"')&&html.includes('data-action="toggle"'),'展开与勾选走 data-action 委托');
  assert.ok(!html.includes('onclick="dsFsToggleExpand'),'不再用内联 JSON 路径绑定事件');
  f2.run(`dsFsToggle('/Users/测试/资料/明细',true)`);
  f2.run(`dsRenderFsPicker()`);
  html=f2.run(`document.querySelector('#modal-root .modal-body').innerHTML`);
  assert.ok(html.includes('data-indet'),'半选父节点输出 data-indet');
  n++;
  // 文件系统根（/）按系统根渲染：显示系统根目录，不出现返回此电脑按钮
  let f7=fixture();
  f7.run(`DRIVE_SYNC.fsHome={path:'/',name:'根目录',parent:'',items:[{name:'Users',path:'/Users',parent:'/'}]};
DRIVE_SYNC.fsNodes=new Map([['/',{path:'/',name:'根目录',parent:'',items:[{name:'Users',path:'/Users',parent:'/'}],loaded:true}]]);`);
  f7.run(`dsRenderFsPicker()`);
  let h7=f7.run(`document.querySelector('#modal-root .modal-body').innerHTML`);
  assert.ok(h7.includes('系统根目录'),'文件系统根标记为系统根目录');
  assert.ok(!h7.includes('返回此电脑'),'系统根下不显示返回按钮');
  n++;
  console.log(`${n}/${n} backend-fed folder picker tests passed; no real filesystem or cloud writes`);
})().catch(e=>{console.error(e);process.exitCode=1});
