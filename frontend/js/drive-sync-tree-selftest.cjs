/* Offline tests for the multi-root folder tree picker: parent cascade up, siblings untouched. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
function fixture(){
  const stored=new Map();
  const el=()=>({value:'',innerHTML:'',textContent:'',className:'',disabled:false,isConnected:true,querySelectorAll:()=>[]});
  const modalBody={innerHTML:'',querySelectorAll:()=>[]};
  const ctx=vm.createContext({console,window:{},document:{getElementById:el,querySelector:()=>modalBody,querySelectorAll:()=>[]},
    localStorage:{getItem:k=>stored.get(k)||null,setItem:(k,v)=>stored.set(k,v)},
    escapeHtml:s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
    URL,Map,Set,Blob,AbortController,setTimeout,clearTimeout,API_BASE:'',confirm:()=>true,
    apiGet:async()=>({success:true,data:{items:[]}}),apiPost:async()=>({success:true,data:{}}),fetch:async()=>({ok:true,json:async()=>({success:true,data:{}})})});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'drive-sync.js'),'utf8'),ctx);
  const run=s=>vm.runInContext(s,ctx);
  return {ctx,run};
}
(async()=>{let n=0;
  let f=fixture();
  f.run(`DRIVE_SYNC.roots=[{name:'资料',handle:{},tree:{name:'资料',path:'资料',children:[{name:'空目录',path:'资料/空目录',children:[]},{name:'明细',path:'资料/明细',children:[{name:'明细.xlsx',path:'资料/明细/明细.xlsx',children:[]}]}]},files:new Map([['资料/明细/明细.xlsx',new Blob(['x'])]]),dirs:new Set(['资料','资料/空目录','资料/明细'])}];DRIVE_SYNC.selected=new Set();DRIVE_SYNC.explicit=new Set();DRIVE_SYNC.implied=new Set();`);
  // 勾选子目录 资料/明细
  f.run(`dsToggleKey('0:资料/明细',true)`);
  let sel=f.run(`[...DRIVE_SYNC.selected]`);
  assert.ok(sel.includes('0:资料/明细'),'选中子目录本身');
  assert.ok(sel.includes('0:资料'),'连带父目录');
  assert.ok(!sel.includes('0:资料/空目录'),'不勾选兄弟节点');
  n++;
  // 收集清单：只含明细子树，不含空目录
  let paths=f.run(`dsCollectSelected().entries.map(e=>e.path)`);
  let fileKeys=f.run(`[...dsCollectSelected().files.keys()]`);
  assert.ok(paths.includes('资料'),'根目录入清单');
  assert.ok(paths.includes('资料/明细'),'子目录入清单');
  assert.ok(!paths.includes('资料/空目录'),'兄弟目录不入清单');
  assert.ok(fileKeys.includes('资料/明细/明细.xlsx'),'子树文件入清单');
  n++;
  // 取消子目录：祖先 资料 因无其他选中后代而解除
  f.run(`dsToggleKey('0:资料/明细',false)`);
  sel=f.run(`[...DRIVE_SYNC.selected]`);
  assert.equal(sel.length,0,'取消后祖先连带解除');
  n++;
  // 改勾兄弟 空目录：不含明细分支
  f.run(`dsToggleKey('0:资料/空目录',true)`);
  sel=f.run(`[...DRIVE_SYNC.selected]`);
  assert.ok(sel.includes('0:资料/空目录')&&sel.includes('0:资料'));
  assert.ok(!sel.includes('0:资料/明细'),'另一分支不被带入');
  n++;
  // 多根互不串扰
  f.run(`DRIVE_SYNC.roots.push({name:'第二根',handle:{},tree:{name:'第二根',path:'第二根',children:[{name:'子A',path:'第二根/子A',children:[]}]},files:new Map(),dirs:new Set(['第二根','第二根/子A'])});dsToggleKey('1:第二根/子A',true);`);
  sel=f.run(`[...DRIVE_SYNC.selected]`);
  assert.ok(sel.includes('1:第二根/子A')&&sel.includes('1:第二根'));
  assert.ok(!sel.some(k=>k.startsWith('1:')&&k.includes('明细')),'第二根不含第一根分支');
  const paths2=f.run(`dsCollectSelected().entries.map(e=>e.path)`);
  assert.ok(paths2.includes('第二根/子A'),'第二根子目录入清单');
  n++;
  console.log(`${n}/${n} folder-tree picker cascade tests passed; no real cloud writes`);
})().catch(e=>{console.error(e);process.exitCode=1});
