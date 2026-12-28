/* Offline local-folder Drive sync tests: backend-driven background task, no real cloud writes. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
function fixture(){
 const elements={},calls=[],stored=new Map();let mode='ok';let hist=[];
 const el=id=>elements[id]||(elements[id]={value:'',innerHTML:'',textContent:'',className:'',disabled:false,hidden:false,isConnected:true});
 const ctx=vm.createContext({console,window:{},document:{getElementById:el,querySelectorAll:()=>[]},localStorage:{getItem:k=>stored.get(k)||null,setItem:(k,v)=>stored.set(k,v)},escapeHtml:s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),URL,Map,Set,Blob,AbortController,setTimeout:(fn,delay)=>{if(!delay)fn&&fn();return 0;},clearTimeout:()=>{},API_BASE:'',confirm:()=>true,
  apiGet:async url=>{
    if(url.includes('/oauth/session'))return {success:true,data:{status:'ok',state:'user-session',app_id:'app-mock',name:'授权用户',auto_refresh:true}};
    if(url.includes('/status')){
      if(mode==='running')return {success:true,data:{running:true,status:'running',session:'mock-session',total:10,done:4,skipped:1,failed:0,current_path:'资料/b.txt',per_path:{'资料/a.txt':'已上传'},message:'同步中…'}};
      return {success:true,data:{running:false,status:'done',session:'mock-session',total:3,done:3,skipped:mode==='skip'?1:0,failed:0,current_path:'',per_path:{'资料/a.txt':'已上传'},message:'同步完成：处理 3 项，跳过 0 个云端同名文件'}};
    }
    if(url.includes('/history'))return {success:true,data:hist};
    if(url.includes('/capabilities'))return {success:true,data:{protocol:2,identity:'user',scoped_session:true,file_associations:true}};
    return {success:true,data:{items:[{id:'cred',appId:'app-mock',name:'测试凭证',kind:'app',hasSecret:true}]}};
  },
  apiPost:async(url,body)=>{calls.push({url,body});
    if(url.endsWith('/start')){
      if(mode==='failed')return {success:false,message:'无目录权限'};
      return {success:true,data:{session:'mock-session',items:body.entries.map(e=>({...e,action:mode==='conflict'?'conflict':mode==='skip'&&e.kind==='file'?'skip':e.kind==='folder'?'create_folder':'upload'}))}};    }
    if(url.endsWith('/stop'))return {success:true,data:{stopped:true}};
    throw Error('unexpected API '+url);
  },
  fetch:async()=>{throw Error('后台自驱流程不应再由前端直传文件块');}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'drive-sync.js'),'utf8'),ctx);
 const run=s=>vm.runInContext(s,ctx);
 ctx.realBackendCheck=run('dsCheckBackend');run('dsCheckBackend=async()=>{}');
 function setup(){el('ds-credential').value='cred';el('ds-folder').value='https://example.feishu.cn/drive/folder/folder_mock';run("DRIVE_SYNC.credentials=[{id:'cred',appId:'app-mock'}];DRIVE_SYNC.entries=[{path:'资料',kind:'folder',size:0,abs:'/tmp/资料'},{path:'资料/空目录',kind:'folder',size:0,abs:'/tmp/资料/空目录'},{path:'资料/a.txt',kind:'file',size:4,abs:'/tmp/资料/a.txt'}];DRIVE_SYNC.files=new Map();dsPaint();");}
 return {ctx,run,el,calls,setup,setMode:v=>mode=v,setHist:v=>hist=v,stored};
}
(async()=>{let n=0,f=fixture();
 const tick=async()=>{for(let i=0;i<8;i++)await new Promise(r=>setTimeout(r,0));};
 f.run('driveSyncRender()');await new Promise(r=>setTimeout(r,5));const html=f.el('tool-panel-drive').innerHTML;
 assert.ok(html.includes('选择本地文件夹'));assert.ok(html.includes('onclick="dsExecute()">立即同步'));
 assert.ok(html.includes('id="ds-stop"'));assert.ok(html.includes('id="ds-history"'));
 assert.ok(html.indexOf('自建应用凭证')<html.indexOf('云盘文件夹链接'));assert.ok(html.indexOf('云盘文件夹链接')<html.indexOf('<span>本地文件夹</span>'));
 assert.equal(f.calls.length,0);n++;

 f.el('ds-credential').value='cred';f.stored.set('drive-sync-root:cred','folder_mock');await f.run('dsCredentialChanged()');assert.equal(f.el('ds-folder').value,'folder_mock');assert.equal(f.calls.length,0);n++;

 f.setup();assert.equal(f.el('ds-start').disabled,false);assert.equal(f.el('ds-local-name').textContent,'资料');
 await f.run('dsExecute()');
 const startCall=f.calls.find(x=>x.url.endsWith('/start'));
 assert.ok(startCall,'应调用后台 start 接口');
 assert.equal(startCall.body.state,'user-session');
 assert.equal(startCall.body.folder,'folder_mock');
 assert.equal(startCall.body.entries.length,3);
 assert.equal(f.calls.filter(x=>x.url.endsWith('/preview')).length,0,'后端自驱不再调用 preview');
 assert.equal(f.calls.filter(x=>x.url.endsWith('/operation')).length,0,'前端不再逐条调 operation');
 await tick();
 assert.equal(f.run('DRIVE_SYNC.busy'),false);
 assert.ok(f.el('ds-status').textContent.includes('同步完成'));n++;

 f=fixture();f.setup();f.setMode('failed');await f.run('dsExecute()');
 assert.ok(f.el('ds-status').textContent.includes('无目录权限'));assert.equal(f.run('DRIVE_SYNC.busy'),false);n++;

 f=fixture();f.setup();f.setMode('conflict');await f.run('dsExecute()');
 assert.ok(f.el('ds-status').textContent.includes('冲突'));assert.equal(f.run('DRIVE_SYNC.busy'),false);n++;

 f=fixture();f.setup();f.setMode('skip');await f.run('dsExecute()');await tick();
 assert.equal(f.run("DRIVE_SYNC.statuses.get('资料/a.txt')"),'已上传');n++;

 f=fixture();f.setup();await f.run('dsExecute()');
 await f.run('dsStop()');
 assert.ok(f.calls.some(x=>x.url.endsWith('/stop')));n++;

 // 授权未完成：不发起 start
 f=fixture();f.setup();f.ctx.apiGet=async()=>({success:true,data:{status:'none'}});await f.run('dsExecute()');
 assert.equal(f.calls.length,0);assert.ok(f.el('ds-status').textContent.includes('用户授权'));assert.equal(f.run('DRIVE_SYNC.busy'),false);n++;

 f=fixture();f.setup();f.ctx.apiGet=async()=>({success:true,data:{status:'ok',state:'wrong-session',app_id:'other-app'}});await f.run('dsExecute()');
 assert.equal(f.calls.length,0);assert.ok(f.el('ds-status').textContent.includes('不匹配'));n++;

 // 重开页面：后台仍在运行 → 恢复进度，按钮保持“同步中”
 f=fixture();f.setMode('running');f.setup();
 await f.run('driveSyncRender()');await tick();
 assert.equal(f.run('DRIVE_SYNC.busy'),true);
 assert.ok(f.el('ds-status').textContent.includes('同步中'));
 assert.equal(f.run("DRIVE_SYNC.session"),'mock-session');n++;

 // 重开页面：已完成 → 加载历史且旧记录保留，按钮恢复可同步
 f=fixture();f.setHist([
   {id:'old',status:'done',local_name:'上月目录',cloud_name:'云盘A',total:12,done:12,skipped:0,failed:0,finished_at:1735300000,message:'完成'},
   {id:'new',status:'done',local_name:'本月目录',cloud_name:'云盘B',total:3,done:3,skipped:1,failed:0,finished_at:1735309000,message:'完成'}
 ]);f.setup();
 await f.run('driveSyncRender()');await tick();
 assert.equal(f.run('DRIVE_SYNC.busy'),false);
 const histHtml=f.el('ds-history').innerHTML;
 assert.ok(histHtml.includes('上月目录')&&histHtml.includes('本月目录'),'旧历史记录不应被删除');n++;

 // 配置持久化与恢复
 f=fixture();f.el('ds-credential').value='cred';f.el('ds-folder').value='https://example.feishu.cn/drive/folder/first';f.run("DRIVE_SYNC.localName='历史目录';dsSaveConfig()");
 assert.equal(JSON.parse(f.stored.get('platform.drive-sync.config.v1')).credential,'cred');
 const savedConfig=f.stored.get('platform.drive-sync.config.v1');const recovered=fixture();recovered.stored.set('platform.drive-sync.config.v1',savedConfig);
 await recovered.run('driveSyncRender()');
 assert.equal(recovered.el('ds-credential').value,'cred');assert.equal(recovered.el('ds-folder').value,'https://example.feishu.cn/drive/folder/first');
 assert.equal(recovered.el('ds-local-name').textContent,'选择本地文件夹');assert.equal(recovered.calls.length,0);n++;

 // 工具函数
 f=fixture();assert.equal(f.run("dsToken('https://example.feishu.cn/drive/folder/abc?x=1')"),'abc');
 assert.equal(f.run("dsToken('https://example.feishu.cn/base/abc')"),'');assert.equal(f.run("dsPath('资料/../秘密')"),false);n++;

 assert.equal(f.run("dsNeedsAuthorization('code 99991679')"),true);assert.equal(f.run("dsNeedsAuthorization('403 forbidden')"),false);n++;

 const backend=fs.readFileSync(path.join(__dirname,'../../src/drive_sync.rs'),'utf8');
 assert.ok(backend.includes('scoped_user_token'));assert.ok(!backend.includes('tenant_token'));
 assert.ok(backend.includes('access(&c,&s.credential,&s.state)'));
 assert.ok(backend.includes('run_backend_sync'));n++;

 const css=fs.readFileSync(path.join(__dirname,'../css/tools.css'),'utf8');
 assert.ok(css.includes('#ds-stop:not([hidden])'));assert.ok(css.includes('#ds-stop[hidden]'));assert.ok(css.includes('flex-wrap:wrap'));n++;

 console.log(`${n}/${n} local-folder Drive sync background-task tests passed; no real cloud writes`);
})().catch(e=>{console.error(e);process.exitCode=1});
