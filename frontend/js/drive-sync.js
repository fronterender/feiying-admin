/* File-level local -> Drive synchronization. Browser grants local access; secrets stay on server. */
const DRIVE_SYNC={authorizing:false,needsConsent:false,configLoaded:false,loading:false,handle:null,localName:'',credentials:[],entries:[],files:new Map(),plan:null,lastPlan:null,busy:false,stop:false,pauseRequested:false,paused:false,resumeWaiters:[],messageText:'',messageError:false,seq:0,credential:'',folder:'',folders:[],statuses:new Map(),demo:false,queue:[],roots:[],selected:new Set(),explicit:new Set(),implied:new Set(),expanded:new Set(),fsHome:null,fsNodes:new Map(),fsExpanded:new Set(),fsExplicit:new Set(),fsDown:new Set(),fsLoading:false,fsError:'',fsLocating:false,fsPathInput:'',fsLocateError:''};
const DS_CONFIG='platform.drive-sync.config.v1';
let dsHandleDb=null;
function dsConfig(){try{const c=JSON.parse(localStorage.getItem(DS_CONFIG)||'{}');return c&&typeof c==='object'&&!Array.isArray(c)?c:{}}catch{return {}}}
function dsSaveConfig(){
  const config=dsConfig(),credential=dsEl('ds-credential')?.value||DRIVE_SYNC.credential;
  const targets=config.targets&&typeof config.targets==='object'?config.targets:{};
  const folder=dsEl('ds-folder')?.value??DRIVE_SYNC.folder;
  if(credential)targets[credential]=String(folder||'');
  try{localStorage.setItem(DS_CONFIG,JSON.stringify({credential,targets,localName:DRIVE_SYNC.localName||''}));}catch(e){dsMessage('配置保存失败，下次打开可能无法恢复：'+e.message,true);}
}
async function dsDirectoryStore(mode,handle){
  if(typeof indexedDB==='undefined')throw Error('浏览器不支持保存目录授权');
  if(!dsHandleDb){dsHandleDb=new Promise((resolve,reject)=>{const req=indexedDB.open('platform-drive-sync-local',1);req.onupgradeneeded=()=>req.result.createObjectStore('handles');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error||Error('目录配置无法读取'));});dsHandleDb.catch(()=>{dsHandleDb=null;});}
  const db=await dsHandleDb;
  return new Promise((resolve,reject)=>{const tx=db.transaction('handles',mode==='get'?'readonly':'readwrite'),store=tx.objectStore('handles');let result;
    const req=mode==='get'?store.get('selected'):handle?store.put(handle,'selected'):store.delete('selected');
    req.onsuccess=()=>{result=req.result};req.onerror=()=>reject(req.error||Error('目录配置保存失败'));tx.oncomplete=()=>resolve(result||null);tx.onabort=()=>reject(tx.error||Error('目录配置写入失败'));
  });
}
async function dsRestoreConfig(){
  if(DRIVE_SYNC.configLoaded)return;
  const config=dsConfig();DRIVE_SYNC.configLoaded=true;
  if(!DRIVE_SYNC.credential)DRIVE_SYNC.credential=typeof config.credential==='string'?config.credential:'';
  if(!DRIVE_SYNC.folder)DRIVE_SYNC.folder=String(config.targets?.[DRIVE_SYNC.credential]||'');
  // 不恢复上一次的本地目录句柄与目录名：本次必须重新勾选文件夹，避免沿用旧清单/旧缓存。
  // Do not enumerate files or request permissions on module entry.
}
async function dsPrepareLocal(){
  if(DRIVE_SYNC.roots.length){if(!DRIVE_SYNC.entries.length)throw Error('未勾选要同步的文件夹');return;}
  const handle=DRIVE_SYNC.handle;
  if(!handle){if(DRIVE_SYNC.entries.length)return;if(DRIVE_SYNC.localName)throw Error('浏览器未保留目录授权，请点击本地文件夹重新选择');throw Error('请选择本地文件夹');}
  let permission=typeof handle.queryPermission==='function'?await handle.queryPermission({mode:'read'}):'granted';
  if(permission==='prompt'&&typeof handle.requestPermission==='function')permission=await handle.requestPermission({mode:'read'});
  if(permission!=='granted')throw Error('本地文件夹未授权，未读取或上传；请重新选择并允许读取');
  const entries=[],files=new Map();await dsReadDirectory(handle,'',entries,files);
  DRIVE_SYNC.entries=entries;DRIVE_SYNC.files=files;DRIVE_SYNC.localName=handle.name;
}

const DS_ACTIONS={create_folder:'创建目录',reuse_folder:'复用目录',upload:'新增文件',overwrite:'更新同名文件（需确认）',skip:'云端同名跳过',conflict:'同名或类型冲突（不执行）',uploaded:'已上传',overwritten:'已更新',skipped:'已跳过',folder_ready:'目录已就绪',folder_reused:'目录已复用'};
// 同时在途的上传项数：文件夹与文件共用一个 4 路并发池，速率由后端各自 5 QPS 槽控制。
const DS_CONCURRENCY=4;
function dsEl(id){return document.getElementById(id);}
function dsToken(raw){const text=String(raw||'').trim();if(/^[A-Za-z0-9_-]{1,256}$/.test(text))return text;try{const url=new URL(text);if(!/^https?:$/.test(url.protocol))return '';const match=url.pathname.match(/^\/drive\/folder\/([A-Za-z0-9_-]+)\/?$/);return match?match[1]:'';}catch{return '';}}
function dsPath(path){return !!path&&path.length<=4096&&!/[\\\0\r\n]/.test(path)&&path.split('/').every(c=>c&&c!=='.'&&c!=='..');}
function dsInvalidate(){DRIVE_SYNC.plan=null;DRIVE_SYNC.lastPlan=null;DRIVE_SYNC.statuses.clear();DRIVE_SYNC.messageText='';DRIVE_SYNC.messageError=false;++DRIVE_SYNC.seq;dsPaint();}
function dsMessage(text,error=false){DRIVE_SYNC.messageText=String(text||'');DRIVE_SYNC.messageError=!!error;const el=dsEl('ds-status');if(el){el.textContent=DRIVE_SYNC.messageText;el.className=error?'hana-err':'hana-status';}}
function driveSyncRender(){
  // Reopening the tools panel must not cancel an active transfer.
  const root=dsEl('tool-panel-drive');if(!root)return;
  root.innerHTML=`<div class="log-card tools-card"><h3>本地文件同步云盘</h3><div class="tools-grid">
    <label class="tool-field tool-field-wide"><span>自建应用凭证</span><select id="ds-credential" onchange="dsCredentialChanged()"><option value="">正在读取凭证…</option></select></label>
    <label class="tool-field tool-field-wide"><span>云盘文件夹链接</span><input id="ds-folder" placeholder="https://xxx.feishu.cn/drive/folder/…" oninput="dsTargetChanged()"></label>
    <div class="tool-field tool-field-wide"><span>本地文件夹</span><div class="tools-acts"><button type="button" class="btn btn-light" id="ds-pick-folder" onclick="dsPickFolder()" title="选择本地文件夹"><span id="ds-local-name">选择本地文件夹</span></button></div></div>
    <div id="ds-queue" class="ds-manifest"></div>
  </div>
    <input id="ds-folder-input" type="file" multiple webkitdirectory hidden onchange="dsInputFolder(this)">
    <div class="ds-execute"><button type="button" class="btn btn-light" id="ds-pause" hidden aria-controls="ds-status" title="等待当前文件完成并保存关联后暂停；继续时使用原同步任务" onclick="dsPauseToggle()">暂停同步</button><button type="button" class="btn btn-primary" id="ds-start" disabled onclick="dsExecute()">立即同步</button></div>
    <div id="ds-status" role="status" aria-live="polite"></div><div id="ds-consent" hidden><p class="ds-tip">需要补充用户授权。请先在飞书开放平台为此应用开通并发布“drive:drive”（云盘读写）及“offline_access”，再点击补充授权。只读权限不能创建文件夹或上传文件；已有有效授权不会被自动撤销。</p><button type="button" class="btn btn-light" id="ds-consent-button" onclick="dsAuthorizeMissing()">补充云盘用户授权</button></div><div id="ds-plan" class="ds-manifest"></div></div>`;
  DRIVE_SYNC.loading=true;dsPaint();
  return dsRestoreConfig().then(()=>dsCredentials()).finally(()=>{DRIVE_SYNC.loading=false;dsPaint();});
}
async function dsCredentials(){
  const select=dsEl('ds-credential');if(!select)return;const seq=++DRIVE_SYNC.seq;
  try{const r=await apiGet('/api/credentials',{cache:'no-store'});if(seq!==DRIVE_SYNC.seq||!select.isConnected)return;
    if(!r?.success)throw Error(r?.message||'凭证读取失败');const items=(r.data?.items||[]).filter(c=>(!c.kind||c.kind==='app')&&c.hasSecret);
    DRIVE_SYNC.credentials=items.map(({id,appId})=>({id,appId}));
    select.innerHTML='<option value="">请选择自建应用凭证</option>'+items.map(c=>`<option value="${escapeHtml(c.id)}">${escapeHtml(c.name||c.appId)}</option>`).join('');
    select.value=items.some(c=>c.id===DRIVE_SYNC.credential)?DRIVE_SYNC.credential:'';
    dsEl('ds-folder').value=DRIVE_SYNC.folder;
    dsPaint();
    if(!items.length)dsMessage('暂无已保存密钥的自建应用凭证，请先到凭证管理添加。');
  }catch(e){select.innerHTML='<option value="">凭证读取失败</option>';dsMessage(e.message,true);}
}
async function dsCredentialChanged(){if(DRIVE_SYNC.busy||DRIVE_SYNC.authorizing)return;DRIVE_SYNC.needsConsent=false;DRIVE_SYNC.demo=false;DRIVE_SYNC.credential=dsEl('ds-credential').value;
  let root=dsConfig().targets?.[DRIVE_SYNC.credential]||'';try{root=root||localStorage.getItem('drive-sync-root:'+DRIVE_SYNC.credential)||'';}catch{}
  dsEl('ds-folder').value=root;DRIVE_SYNC.folder=root;dsInvalidate();dsSaveConfig();dsMessage('已记住所选凭证；选择本地文件夹和云盘链接后可立即同步。');
}
function dsTargetChanged(){
  if(DRIVE_SYNC.busy)return;
  DRIVE_SYNC.demo=false;
  DRIVE_SYNC.folder=dsEl('ds-folder').value.trim();
  // 目标目录变更即新的同步基准：丢弃旧计划与旧结果文案，本地清单保留不变。
  DRIVE_SYNC.messageText='';DRIVE_SYNC.messageError=false;
  dsInvalidate();
  dsSaveConfig();
  if(dsToken(DRIVE_SYNC.folder))dsMessage('目标目录已切换；将按新目录重新比对，本地清单不变也会同步到新目录。');
}
function dsChildChanged(){if(DRIVE_SYNC.busy)return;DRIVE_SYNC.folder=dsEl('ds-child').value||dsToken(dsEl('ds-folder').value);dsInvalidate();}
function dsOpenChild(){if(DRIVE_SYNC.busy)return;const token=dsEl('ds-child')?.value;if(!token)return dsMessage('请先选择子目录。');dsEl('ds-folder').value=token;return dsLoadFolders();}
async function dsApi(path,body){let r;try{r=await apiPost('/api/tools/drive-sync/'+path,body);}catch(e){if(e instanceof SyntaxError)throw Error('云盘同步后端接口尚未启用，请使用支持此功能的新版本服务');throw e;}if(!r?.success)throw Error(r?.message||'同步接口失败（新接口可能尚未部署）');return r.data;}
async function dsLoadFolders(){
  if(DRIVE_SYNC.busy)return;const credential=dsEl('ds-credential')?.value,folder=dsToken(dsEl('ds-folder')?.value);if(!credential||!folder)return dsMessage('请选择凭证并填写有效云盘文件夹链接或token。',true);
  DRIVE_SYNC.credential=credential;DRIVE_SYNC.folder=folder;DRIVE_SYNC.demo=false;dsInvalidate();const seq=DRIVE_SYNC.seq;dsMessage('正在读取指定目录的子文件夹…');
  try{const d=await dsApi('folders',{credential,folder});if(seq!==DRIVE_SYNC.seq)return;DRIVE_SYNC.folders=d.items||[];const select=dsEl('ds-child');if(!select)return;
    select.innerHTML='<option value="">使用指定目录</option>'+DRIVE_SYNC.folders.map(f=>`<option value="${escapeHtml(f.token)}">${escapeHtml(f.name)}</option>`).join('');
    try{localStorage.setItem('drive-sync-root:'+credential,folder);}catch{}
    dsMessage('已读取 '+DRIVE_SYNC.folders.length+' 个子文件夹，可选择目标或使用指定目录。');
  }catch(e){if(seq===DRIVE_SYNC.seq)dsMessage(e.message,true);}
}
function dsSetEntries(entries,files,tip){DRIVE_SYNC.demo=false;DRIVE_SYNC.entries=entries;DRIVE_SYNC.files=files;DRIVE_SYNC.handle=null;DRIVE_SYNC.roots=[];DRIVE_SYNC.selected=new Set();DRIVE_SYNC.explicit=new Set();DRIVE_SYNC.implied=new Set();dsInvalidate();if(dsEl('ds-selection-tip'))dsEl('ds-selection-tip').textContent=tip;}
function dsPickFiles(){if(!DRIVE_SYNC.busy)dsEl('ds-file-input')?.click();}
function dsInputFiles(input){if(DRIVE_SYNC.busy)return;const files=new Map();for(const file of input.files||[]){if(!dsPath(file.name)||files.has(file.name)){dsMessage('文件名非法或存在重复同名文件，请分次选择。',true);return;}files.set(file.name,file);}dsSetEntries([...files].map(([path,file])=>({path,kind:'file',size:file.size,modified:file.lastModified})),files,'将选中的文件直接同步到指定云盘目录。');input.value='';}
async function dsReadDirectory(handle,parent,entries,files){const path=parent?parent+'/'+handle.name:handle.name;if(!dsPath(path))throw Error('目录路径不合法：'+path);entries.push({path,kind:'folder',size:0,modified:0});
  for await(const child of handle.values()){if(child.kind==='directory')await dsReadDirectory(child,path,entries,files);else{const file=await child.getFile(),p=path+'/'+child.name;if(!dsPath(p))throw Error('文件路径不合法：'+p);entries.push({path:p,kind:'file',size:file.size,modified:file.lastModified});files.set(p,file);}}
}

// ---- 多根目录树多选（勾选子目录连带父目录，不勾兄弟节点）----
function dsKey(i,rel){return i+':'+rel;}
function dsParseKey(key){const idx=String(key).indexOf(':');return {i:Number(key.slice(0,idx)),rel:key.slice(idx+1)};}
async function dsBuildTree(handle,parentPath,files,dirs){
  const name=handle.name;const rel=parentPath?parentPath+'/'+name:name;
  const node={name,path:rel,handle,children:[],expanded:true};dirs.add(rel);
  for await(const child of handle.values()){
    if(child.kind==='directory')node.children.push(await dsBuildTree(child,rel,files,dirs));
    else{const f=await child.getFile();const p=rel+'/'+child.name;if(!dsPath(p))throw Error('文件路径不合法：'+p);files.set(p,f);}
  }
  return node;
}
function dsFindNode(root,rel){
  if(root.tree.path===rel)return root.tree;
  for(const c of root.tree.children){const found=dsFindNode({tree:c},rel);if(found)return found;}
  return null;
}
function dsNodeSubtreeRels(node,acc){acc.push(node.path);node.children.forEach(c=>dsNodeSubtreeRels(c,acc));return acc;}
function dsSubtreeHasSelected(i,rel){const root=DRIVE_SYNC.roots[i];if(!root)return false;const node=dsFindNode(root,rel);if(!node)return false;return node.children.some(c=>dsNodeSubtreeRels(c,[]).some(r=>DRIVE_SYNC.selected.has(dsKey(i,r))));}
function dsSubtreeAllSelected(i,rel){const root=DRIVE_SYNC.roots[i];if(!root)return false;const node=dsFindNode(root,rel);if(!node)return false;return dsNodeSubtreeRels(node,[]).every(r=>DRIVE_SYNC.selected.has(dsKey(i,r)));}
function dsToggleKey(key,checked){
  const {i,rel}=dsParseKey(key);const parts=rel.split('/');
  if(checked){
    DRIVE_SYNC.explicit.add(key);DRIVE_SYNC.selected.add(key);
    for(let k=1;k<parts.length;k++){const ak=dsKey(i,parts.slice(0,k).join('/'));
      if(!DRIVE_SYNC.explicit.has(ak))DRIVE_SYNC.implied.add(ak);DRIVE_SYNC.selected.add(ak);}
  }else{
    DRIVE_SYNC.explicit.delete(key);DRIVE_SYNC.selected.delete(key);DRIVE_SYNC.implied.delete(key);
    let ancestor=rel;
    while(ancestor.includes('/')){ancestor=ancestor.slice(0,ancestor.lastIndexOf('/'));const ak=dsKey(i,ancestor);
      if(!dsSubtreeHasSelected(i,ancestor)){DRIVE_SYNC.implied.delete(ak);if(!DRIVE_SYNC.explicit.has(ak))DRIVE_SYNC.selected.delete(ak);}
      else break;}
  }
}
async function dsAddRoot(){
  if(DRIVE_SYNC.busy)return;
  if(typeof window.showDirectoryPicker!=='function'){dsEl('ds-folder-input')?.click();return;}
  let handle;
  try{handle=await window.showDirectoryPicker({mode:'read'});}
  catch(e){if(e.name!=='AbortError')dsMessage('读取本地目录失败：'+e.message,true);return;}
  const files=new Map(),dirs=new Set();const tree=await dsBuildTree(handle,'',files,dirs);
  const dup=DRIVE_SYNC.roots.filter(r=>r.name===handle.name).length;
  const name=dup?handle.name+'('+(dup+1)+')':handle.name;
  DRIVE_SYNC.roots.push({name,handle,tree,files,dirs});
  const i=DRIVE_SYNC.roots.length-1;DRIVE_SYNC.explicit.add(dsKey(i,tree.path));DRIVE_SYNC.selected.add(dsKey(i,tree.path));
  dsOpenPicker();
}
// 旧浏览器目录句柄树的清单收集（仅供历史自测与回退路径使用；新流程走后端 /fs/scan）
function dsCollectSelected(){
  const entries=[],files=new Map();
  DRIVE_SYNC.roots.forEach((root,i)=>{
    const exp=new Set([...DRIVE_SYNC.explicit].filter(k=>dsParseKey(k).i===i).map(k=>dsParseKey(k).rel));
    const imp=new Set([...DRIVE_SYNC.selected].filter(k=>dsParseKey(k).i===i&&!exp.has(dsParseKey(k).rel)).map(k=>dsParseKey(k).rel));
    const toPath=rel=>{const parts=rel.split('/');parts[0]=root.name;return parts.join('/');};
    const addDir=rel=>{if(root.dirs.has(rel))entries.push({path:toPath(rel),kind:'folder',size:0,modified:0});};
    const collectSubtree=node=>{addDir(node.path);
      for(const [rel,f] of root.files){if(rel===node.path||rel.startsWith(node.path+'/'))files.set(toPath(rel),f);}
      node.children.forEach(collectSubtree);};
    const walk=node=>{
      if(exp.has(node.path)){collectSubtree(node);return;}
      if(imp.has(node.path)){addDir(node.path);node.children.forEach(walk);}
    };
    walk(root.tree);
  });
  return {entries,files};
}
// ---- 本机目录树多选（目录数据由后端 /fs/* 返回，前端只渲染界面）----
function dsFsGetNode(abs){
  let n=DRIVE_SYNC.fsNodes.get(abs);
  if(!n){n={path:abs,name:abs.split('/').pop()||abs,parent:'',items:[],loaded:false,loading:false};DRIVE_SYNC.fsNodes.set(abs,n);}
  return n;
}
async function dsFsLoadChildren(node){
  if(node.loaded||node.loading)return;
  node.loading=true;dsRenderFsPicker();
  try{
    const r=await apiGet('/api/tools/drive-sync/fs/children?path='+encodeURIComponent(node.path),{cache:'no-store'});
    if(!r?.success)throw Error(r?.message||'目录读取失败');
    node.parent=r.data.parent||node.parent;node.name=r.data.name||node.name;
    node.items=(r.data.items||[]).map(it=>({name:it.name,path:it.path,parent:node.path}));
    for(const it of node.items){const c=dsFsGetNode(it.path);c.parent=node.path;c.name=it.name;}
    // 父节点处于整选时，懒加载出的子级继承整选态
    if(dsFsIsChecked(node.path)){
      for(const it of node.items){DRIVE_SYNC.fsDown.add(it.path);}
    }
    node.loaded=true;
  }catch(e){node.loading=false;dsMessage(e.message,true);return;}
  node.loading=false;dsRenderFsPicker();
}
function dsFsDisplayPath(path){
  const raw=String(path||'');
  if(raw.startsWith('\\\\?\\UNC\\'))return '\\\\'+raw.slice(8);
  if(raw.startsWith('\\\\?\\'))return raw.slice(4);
  return raw;
}
function dsFsSetHome(data){
  DRIVE_SYNC.fsHome=data;
  const root=dsFsGetNode(data.path);root.name=data.name;root.parent=data.parent||'';
  root.items=(data.items||[]).map(it=>({name:it.name,path:it.path,parent:data.path}));
  for(const it of root.items){const c=dsFsGetNode(it.path);c.parent=data.path;c.name=it.name;}
  root.loaded=true;
}
async function dsFsEnsureHome(){
  if(DRIVE_SYNC.fsHome)return;
  const r=await apiGet('/api/tools/drive-sync/fs/home',{cache:'no-store'});
  if(!r?.success)throw Error(r?.message||'系统根目录读取失败');
  dsFsSetHome(r.data);
}
async function dsFsVisit(path){
  if(DRIVE_SYNC.fsLocating)return;
  DRIVE_SYNC.fsLocating=true;DRIVE_SYNC.fsLocateError='';dsRenderFsPicker();
  try{
    const r=await apiGet('/api/tools/drive-sync/fs/children?path='+encodeURIComponent(path),{cache:'no-store'});
    if(!r?.success)throw Error(r?.message||'目录定位失败');
    dsFsSetHome(r.data);DRIVE_SYNC.fsPathInput=dsFsDisplayPath(r.data.path);DRIVE_SYNC.fsExpanded.clear();
  }catch(e){DRIVE_SYNC.fsLocateError=e.message;}
  DRIVE_SYNC.fsLocating=false;dsRenderFsPicker();
}
function dsFsLocate(){
  const path=String(DRIVE_SYNC.fsPathInput||'').trim();
  if(!path){DRIVE_SYNC.fsLocateError='请输入要定位的本机目录，例如 D:\\projects\\platform';dsRenderFsPicker();return;}
  return dsFsVisit(path);
}
function dsFsGoHome(){DRIVE_SYNC.fsPathInput='';return dsFsVisit('');}
function dsFsSelectCurrent(){
  const path=DRIVE_SYNC.fsHome?.path;if(!path)return;
  dsFsToggle(path,!DRIVE_SYNC.fsExplicit.has(path));dsRenderFsPicker();
}
// 节点是否被整选：用户直接勾选，或被父整选向下覆盖
function dsFsIsChecked(abs){return DRIVE_SYNC.fsExplicit.has(abs)||DRIVE_SYNC.fsDown.has(abs);}
// 从已加载子树派生三态：'checked' 全选 / 'indet' 半选 / 'none' 未选
function dsFsTriState(abs){
  const node=DRIVE_SYNC.fsNodes.get(abs);
  if(!node||!node.items||!node.items.length)return dsFsIsChecked(abs)?'checked':'none';
  const selfChecked=dsFsIsChecked(abs);
  let any=false,all=true;
  for(const it of node.items){
    const c=DRIVE_SYNC.fsNodes.get(it.path);
    // loaded 指该子级的子目录列表是否已取到；未展开的子级按自身选中态判定，不跳过
    const s=(c&&c.loaded)?dsFsTriState(it.path):(dsFsIsChecked(it.path)?'checked':'none');
    if(s==='indet')return 'indet';
    if(s==='checked')any=true;
    else{all=false;if(s!=='none')any=true;}
  }
  if(selfChecked&&!any)return 'checked';
  if(!any)return 'none';
  return all?'checked':'indet';
}
// 收集已加载后代路径（懒加载树只覆盖当前已展开的节点，未加载后代由后端 scan 递归覆盖）
function dsFsLoadedDescendants(node){
  const out=[];
  const walk=n=>{for(const it of n.items){out.push(it.path);const c=DRIVE_SYNC.fsNodes.get(it.path);if(c)walk(c);}};
  walk(node);return out;
}
// 向下联动：整棵已加载子树置为整选覆盖 / 解除
function dsFsSetSubtree(node,on){
  for(const path of dsFsLoadedDescendants(node)){
    if(on){DRIVE_SYNC.fsDown.add(path);}
    else{DRIVE_SYNC.fsDown.delete(path);DRIVE_SYNC.fsExplicit.delete(path);}
  }
}
// 向上收集祖先路径链
function dsFsAncestors(node){
  const chain=[];let cur=node.parent;
  while(cur){chain.push(cur);cur=(DRIVE_SYNC.fsNodes.get(cur)||{}).parent||'';}
  return chain;
}
function dsFsToggle(abs,checked){
  const node=dsFsGetNode(abs);
  if(checked){
    DRIVE_SYNC.fsExplicit.add(abs);
    DRIVE_SYNC.fsDown.delete(abs);
    dsFsSetSubtree(node,true);
    // 祖先状态由三态派生：部分后代选中显示半选，整棵后代选中显示全选
  }else{
    DRIVE_SYNC.fsExplicit.delete(abs);
    DRIVE_SYNC.fsDown.delete(abs);
    dsFsSetSubtree(node,false);
  }
}
async function dsFsToggleExpand(abs){
  const node=dsFsGetNode(abs);
  if(DRIVE_SYNC.fsExpanded.has(abs)){DRIVE_SYNC.fsExpanded.delete(abs);dsRenderFsPicker();return;}
  DRIVE_SYNC.fsExpanded.add(abs);await dsFsLoadChildren(node);dsRenderFsPicker();
}
function dsRenderFsNode(node,depth){
  if(!node||node.name.startsWith('.'))return '';
  const state=dsFsTriState(node.path);
  const checked=state==='checked';
  const indeterminate=state==='indet';
  const expanded=DRIVE_SYNC.fsExpanded.has(node.path);
  const arrow=node.items.length||!node.loaded
    ? `<span class="ds-tree-arrow" data-action="expand" data-path="${escapeHtml(node.path)}">${expanded?'▾':'▸'}</span>`
    : '<span class="ds-tree-arrow ds-tree-arrow-empty"></span>';
  const kids=expanded?node.items.map(it=>{const c=DRIVE_SYNC.fsNodes.get(it.path)||dsFsGetNode(it.path);return dsRenderFsNode(c,depth+1);}).join(''):'';
  return `<div class="ds-tree-node" style="padding-left:${depth*18+8}px">${arrow}<label class="ds-tree-label"><input type="checkbox" data-action="toggle" data-path="${escapeHtml(node.path)}" ${checked?'checked':''} ${indeterminate?'data-indet':''}><span>${escapeHtml(node.name)}</span></label></div>${kids}`;
}
function dsRenderFsPicker(){
  const body=document.querySelector('#modal-root .modal-body');if(!body)return;
  const prevTree=body.querySelector('.ds-tree');
  const scrollTop=prevTree?prevTree.scrollTop:0;
  if(DRIVE_SYNC.fsLoading){body.innerHTML='<p class="ds-tip">正在读取本机目录…</p>';return;}
  if(DRIVE_SYNC.fsError){body.innerHTML=`<div class="ds-picker"><p class="hana-err">${escapeHtml(DRIVE_SYNC.fsError)}</p><div class="ds-picker-acts"><span class="ds-picker-spacer"></span><button type="button" class="btn btn-light" onclick="closeModal()">关闭</button><button type="button" class="btn btn-primary" onclick="dsOpenPicker()">重试</button></div></div>`;return;}
  if(!DRIVE_SYNC.fsHome){body.innerHTML='<p class="ds-tip">尚未加载目录。</p>';return;}
  const root=DRIVE_SYNC.fsNodes.get(DRIVE_SYNC.fsHome.path);
  const rootItems=root?root.items.filter(it=>!it.name.startsWith('.')):[];
  const groups=rootItems.map(it=>{const c=DRIVE_SYNC.fsNodes.get(it.path)||dsFsGetNode(it.path);return dsRenderFsNode(c,0);}).join('');
  const systemRoot=!DRIVE_SYNC.fsHome.path||DRIVE_SYNC.fsHome.path==='/';
  const currentSelected=!systemRoot&&DRIVE_SYNC.fsExplicit.has(DRIVE_SYNC.fsHome.path);
  const rootLine=root?`<div class="ds-tree-root"><div class="ds-tree-current"><span>${escapeHtml(DRIVE_SYNC.fsHome.name)}${systemRoot?' · 系统根目录':' · '+escapeHtml(dsFsDisplayPath(DRIVE_SYNC.fsHome.path))}</span><div class="ds-tree-current-acts">${systemRoot?'':`<button type="button" class="btn btn-light" onclick="dsFsGoHome()" ${DRIVE_SYNC.fsLocating?'disabled':''}>返回此电脑</button><button type="button" class="btn btn-light" onclick="dsFsSelectCurrent()">${currentSelected?'取消选择当前文件夹':'选择当前文件夹'}</button>`}</div></div></div>`:'';
  const picked=[...DRIVE_SYNC.fsExplicit].length;
  body.innerHTML=`<div class="ds-picker"><div class="ds-fs-location"><label for="ds-fs-path">本机文件目录</label><div class="ds-fs-location-row"><input id="ds-fs-path" class="ds-fs-path" value="${escapeHtml(DRIVE_SYNC.fsPathInput)}" placeholder="例如 D:/projects/platform" oninput="DRIVE_SYNC.fsPathInput=this.value" onkeydown="if(event.key==='Enter'){event.preventDefault();dsFsLocate();}" ${DRIVE_SYNC.fsLocating?'disabled':''}><button type="button" class="btn btn-light" onclick="dsFsLocate()" ${DRIVE_SYNC.fsLocating?'disabled':''}>${DRIVE_SYNC.fsLocating?'定位中…':'定位'}</button></div>${DRIVE_SYNC.fsLocateError?`<div class="ds-fs-locate-error">${escapeHtml(DRIVE_SYNC.fsLocateError)}</div>`:'<div class="ds-fs-location-tip">输入完整本机路径后按 Enter 或点击“定位”，再选择当前文件夹或其子文件夹。</div>'}</div><div class="ds-picker-tip">勾选要同步的文件夹；勾选子文件夹时连带其父文件夹，不会勾选兄弟节点。目录由本机服务读取，前端仅展示与选择。<div class="ds-picker-quota">限额：每日最多同步 10000 个文件，单个文件不超过 20M。</div></div><div class="ds-tree">${rootLine}${groups}</div><div class="ds-picker-acts"><span class="ds-picker-count">已选 ${picked} 个文件夹</span><span class="ds-picker-spacer"></span><button type="button" class="btn btn-light" onclick="closeModal()">取消</button><button type="button" class="btn btn-primary" onclick="dsConfirmFsSelection()" ${picked?'':'disabled'}>确定选择</button></div></div>`;
  const nextTree=body.querySelector('.ds-tree');
  if(nextTree)nextTree.scrollTop=scrollTop;
  body.querySelectorAll('input[data-indet]').forEach(c=>{c.indeterminate=true;});
  body.onclick=(e)=>{
    const t=e.target.closest&&e.target.closest('[data-action="expand"]');
    if(t&&t.dataset.path){dsFsToggleExpand(t.dataset.path);}
  };
  body.onchange=(e)=>{
    const t=e.target.closest&&e.target.closest('[data-action="toggle"]');
    if(t&&t.dataset.path){dsFsToggle(t.dataset.path,t.checked);dsRenderFsPicker();}
  };
}
async function dsOpenPicker(){
  openModal('选择本地文件夹','<div id="ds-picker-body"></div>');
  document.querySelector('#modal-root .modal')?.classList.add('ds-fs-modal');
  DRIVE_SYNC.fsError='';DRIVE_SYNC.fsLoading=true;DRIVE_SYNC.fsLocating=false;DRIVE_SYNC.fsLocateError='';DRIVE_SYNC.fsPathInput='';DRIVE_SYNC.fsHome=null;
  DRIVE_SYNC.fsExplicit.clear();DRIVE_SYNC.fsDown.clear();DRIVE_SYNC.fsExpanded.clear();
  dsRenderFsPicker();
  try{await dsFsEnsureHome();}catch(e){DRIVE_SYNC.fsError=e.message;}
  DRIVE_SYNC.fsLoading=false;dsRenderFsPicker();
}
async function dsConfirmFsSelection(){
  const paths=[...DRIVE_SYNC.fsExplicit];
  if(!paths.length){dsMessage('未勾选任何文件夹，请重新选择。',true);return;}
  // 先彻底丢弃上一次的本地清单、队列、计划、状态与目录句柄：本次只认刚勾选的目录，
  // 不沿用任何旧缓存；扫描失败也保留空清单，不回退到旧文件夹。
  DRIVE_SYNC.entries=[];DRIVE_SYNC.files=new Map();DRIVE_SYNC.queue=[];
  DRIVE_SYNC.handle=null;DRIVE_SYNC.roots=[];
  DRIVE_SYNC.selected=new Set();DRIVE_SYNC.explicit=new Set();DRIVE_SYNC.implied=new Set();
  DRIVE_SYNC.localName='';DRIVE_SYNC.demo=false;
  dsInvalidate();
  dsDirectoryStore('put',null).catch(()=>{});
  DRIVE_SYNC.fsLoading=true;dsRenderFsPicker();
  try{
    const d=await dsApi('fs/scan',{paths,base:DRIVE_SYNC.fsHome?.path||''});
    const entries=d.entries||[];
    if(!entries.length)throw Error('所选文件夹下没有可同步的内容');
    DRIVE_SYNC.entries=entries;DRIVE_SYNC.files=new Map();
    const rootByAbs=new Map(entries.filter(e=>e.kind==='folder'&&e.abs).map(e=>[e.abs,e.path]));
    const rootByName=new Map(entries.filter(e=>e.kind==='folder').map(e=>[e.path.split('/').pop(),e.path]));
    DRIVE_SYNC.queue=paths.map((abs)=>{
      const leaf=abs.split('/').pop()||abs;
      const rootName=rootByAbs.get(abs)||rootByName.get(leaf)||'';
      const name=rootName?rootName.split('/').pop():leaf;
      return {abs,name,rootName};
    });
    DRIVE_SYNC.localName=DRIVE_SYNC.queue.map(t=>t.name).join('、')||[...new Set(entries.map(e=>e.path.split('/')[0]))].join('、');
    dsInvalidate();
    closeModal();dsPaint();dsSaveConfig();
    dsMessage('已选择 '+entries.filter(e=>e.kind==='folder').length+' 个目录、'+entries.filter(e=>e.kind==='file').length+' 个文件，将按目录层级同步。');
  }catch(e){dsMessage(e.message,true);}
  DRIVE_SYNC.fsLoading=false;dsRenderFsPicker();
}
async function dsPickFolder(){if(DRIVE_SYNC.busy)return;dsOpenPicker();}
function dsInputFolder(input){if(DRIVE_SYNC.busy||!input.files?.length)return;DRIVE_SYNC.handle=null;const dirs=new Set(),files=new Map();for(const file of input.files||[]){const p=file.webkitRelativePath;if(!dsPath(p)){dsMessage('目录路径不合法',true);return;}files.set(p,file);const parts=p.split('/');for(let i=1;i<parts.length;i++)dirs.add(parts.slice(0,i).join('/'));}
  dsSetEntries([...dirs].map(path=>({path,kind:'folder',size:0,modified:0})).concat([...files].map(([path,file])=>({path,kind:'file',size:file.size,modified:file.lastModified}))),files,'当前浏览器使用兼容目录选择：可保留有文件的目录层级，但无法获取空目录。需要同步空目录请使用支持目录读取的 Chrome/Edge 重新选择；该浏览器不能持久保留目录授权。');DRIVE_SYNC.localName=[...dirs][0]?.split('/')[0]||'';dsSaveConfig();dsDirectoryStore('put',null).catch(()=>{});input.value='';
}
function dsClearSelection(){if(DRIVE_SYNC.busy)return;DRIVE_SYNC.queue=[];dsSetEntries([],new Map(),'待同步清单已清空，未删除本地或云端文件。');}
// 从待执行队列移除某个已选文件夹任务，并剔除其展开出的本地清单条目；不删除本地或云端文件。
function dsRemoveQueueTask(abs){
  if(DRIVE_SYNC.busy)return;
  try{abs=decodeURIComponent(abs);}catch{}
  const task=DRIVE_SYNC.queue.find(t=>t.abs===abs);if(!task)return;
  DRIVE_SYNC.queue=DRIVE_SYNC.queue.filter(t=>t.abs!==abs);
  if(task.rootName){
    const prefix=task.rootName;
    DRIVE_SYNC.entries=DRIVE_SYNC.entries.filter(e=>e.path!==prefix&&!e.path.startsWith(prefix+'/'));
    for(const p of [...DRIVE_SYNC.files.keys()]){if(p===prefix||p.startsWith(prefix+'/'))DRIVE_SYNC.files.delete(p);}
  }
  DRIVE_SYNC.localName=DRIVE_SYNC.queue.map(t=>t.name).join('、');
  DRIVE_SYNC.plan=null;DRIVE_SYNC.lastPlan=null;
  dsInvalidate();dsPaint();dsSaveConfig();
  dsMessage(DRIVE_SYNC.queue.length?('已移除任务：'+task.name):'待同步队列已清空，未删除本地或云端文件。');
}
function dsPaint(){
  const entries=DRIVE_SYNC.entries,select=dsEl('ds-selection');if(select)select.innerHTML=entries.length?`<p>${entries.filter(e=>e.kind==='file').length} 个文件 · ${entries.filter(e=>e.kind==='folder').length} 个目录</p>`+entries.map(e=>`<div class="ds-row"><span>${e.kind==='folder'?'目录':'文件'} · ${escapeHtml(e.path)}</span><span>${e.kind==='file'?e.size+' 字节':''}</span></div>`).join(''):'<p class="ds-tip">尚未选择本地内容</p>';
  const queueBox=dsEl('ds-queue');if(queueBox){queueBox.innerHTML=DRIVE_SYNC.queue.length?'<p>待执行任务 · '+DRIVE_SYNC.queue.length+'</p>'+DRIVE_SYNC.queue.map(t=>`<div class="ds-row"><span>📁 ${escapeHtml(t.name)}<br><span class="ds-tip">${escapeHtml(t.abs)}</span></span><button type="button" class="btn btn-light" onclick="dsRemoveQueueTask('${encodeURIComponent(t.abs)}')">移除</button></div>`).join(''):'';}
  const plan=dsEl('ds-plan');if(plan)plan.innerHTML=(DRIVE_SYNC.plan?.items||[]).map(e=>`<div class="ds-row"><span>${escapeHtml(e.path)}</span><span>${escapeHtml(DRIVE_SYNC.statuses.get(e.path)||DS_ACTIONS[e.action]||e.action)}</span></div>`).join('');
  const folderName=[...new Set(entries.map(e=>e.path.split('/')[0]))].join('、')||DRIVE_SYNC.handle?.name||DRIVE_SYNC.localName;
  const localName=dsEl('ds-local-name');if(localName)localName.textContent=folderName||'选择本地文件夹';
  const pickFolder=dsEl('ds-pick-folder');if(pickFolder)pickFolder.title=folderName?'已选择：'+folderName+'（点击重新选择）':'选择本地文件夹';
  const consent=dsEl('ds-consent');if(consent)consent.hidden=!DRIVE_SYNC.needsConsent;
  const consentButton=dsEl('ds-consent-button');if(consentButton){consentButton.disabled=DRIVE_SYNC.busy||DRIVE_SYNC.authorizing;consentButton.textContent=DRIVE_SYNC.authorizing?'等待用户授权…':'补充云盘用户授权';}
  const start=dsEl('ds-start');if(start){start.disabled=DRIVE_SYNC.authorizing||DRIVE_SYNC.loading||DRIVE_SYNC.busy||(!entries.length&&!DRIVE_SYNC.handle&&!DRIVE_SYNC.localName)||DRIVE_SYNC.demo||!dsEl('ds-credential')?.value||!dsToken(dsEl('ds-folder')?.value);start.textContent=DRIVE_SYNC.busy?(DRIVE_SYNC.paused?'已暂停':DRIVE_SYNC.pauseRequested?'等待暂停…':'同步中…'):'立即同步';}
  const pause=dsEl('ds-pause');if(pause){pause.hidden=!DRIVE_SYNC.busy;pause.disabled=(DRIVE_SYNC.pauseRequested&&!DRIVE_SYNC.paused)||(DRIVE_SYNC.paused&&!DRIVE_SYNC.pauseRequested);pause.textContent=DRIVE_SYNC.paused?(DRIVE_SYNC.pauseRequested?'继续同步':'正在继续…'):DRIVE_SYNC.pauseRequested?'等待当前文件完成…':'暂停同步';pause.title=DRIVE_SYNC.paused?'从剩余项继续，不重新上传已完成文件':'等待当前文件完成并保存关联后暂停';}
  const status=dsEl('ds-status');if(status){status.textContent=DRIVE_SYNC.messageText;status.className=DRIVE_SYNC.messageError?'hana-err':'hana-status';}
  const preview=dsEl('ds-preview');if(preview)preview.disabled=DRIVE_SYNC.busy||!entries.length;
  const stop=dsEl('ds-stop');if(stop)stop.disabled=!DRIVE_SYNC.busy;
  for(const el of document.querySelectorAll('#tool-panel-drive input,#tool-panel-drive select,#tool-panel-drive .tools-acts button'))el.disabled=DRIVE_SYNC.authorizing||DRIVE_SYNC.busy||DRIVE_SYNC.loading;
}
async function dsPreview(){if(DRIVE_SYNC.busy)return;
  if(DRIVE_SYNC.demo)return dsMessage('当前为离线模拟计划，不会上传；请重新选择本地文件以执行真实同步。');
  const credential=dsEl('ds-credential')?.value,folder=dsEl('ds-child')?.value||dsToken(dsEl('ds-folder')?.value);
  if(!credential||!folder||!DRIVE_SYNC.entries.length)return dsMessage('请选择本地内容、自建应用凭证和目标云盘目录。',true);
  DRIVE_SYNC.credential=credential;DRIVE_SYNC.folder=folder;dsInvalidate();const seq=DRIVE_SYNC.seq;dsMessage('正在核对云端同路径文件并生成计划（不会上传）…');
  try{const plan=await dsApi('preview',{credential,folder,entries:DRIVE_SYNC.entries});if(seq!==DRIVE_SYNC.seq)return;DRIVE_SYNC.plan=plan;dsPaint();dsMessage(plan.items.some(e=>e.action==='conflict')?'存在同名或类型冲突，请处理后重新预览，当前不可执行。':'预览完成。云端已有同名文件将跳过，其余新增上传；不删除云端其他文件。');}
  catch(e){if(seq===DRIVE_SYNC.seq)dsMessage(e.message,true);}
}
function dsNeedsAuthorization(message){return /99991679|尚未设置用户授权/.test(String(message||''));}
function dsRememberAuth(credential,data,state){
  if(typeof credAuth!=='undefined')credAuth.set(credential,{name:data.name||'',state:state||data.state,autoRefresh:!!data.auto_refresh,expiresAt:Date.now()+(data.expires_in||0)*1000,uat:''});
  if(typeof credNotifyChanged==='function')credNotifyChanged();
}
async function dsWaitAuthorization(state,popup,credential,seq){
  const start=Date.now();
  while(Date.now()-start<180000){
    if(seq!==DRIVE_SYNC.seq||dsEl('ds-credential')?.value!==credential)throw Error('凭证已切换，已停止等待，未改变当前凭证授权');
    const r=await apiGet('/api/auth/oauth/result?state='+encodeURIComponent(state),{cache:'no-store'});
    if(!r?.success)throw Error(r?.message||'无法读取补充授权结果');
    if(r.data?.status==='ok')return r.data;
    if(r.data?.status==='none'||popup.closed)throw Error('用户授权未完成，未开始同步');
    await new Promise(resolve=>setTimeout(resolve,1500));
  }
  throw Error('补充授权等待超时，请查看授权窗口；未开始同步');
}
async function dsAuthorizeMissing(){
  if(DRIVE_SYNC.busy||DRIVE_SYNC.authorizing||!DRIVE_SYNC.needsConsent)return;
  const credential=dsEl('ds-credential')?.value,selected=DRIVE_SYNC.credentials.find(c=>c.id===credential);if(!selected?.appId)return dsMessage('请先选择自建应用凭证',true);
  const popup=window.open('about:blank','_blank','width=560,height=720');if(!popup)return dsMessage('授权窗口被浏览器拦截，请允许弹出窗口后再试',true);
  DRIVE_SYNC.authorizing=true;dsPaint();let state='';const seq=DRIVE_SYNC.seq;
  try{
    const r=await apiPost('/api/auth/oauth/start',{app_id:selected.appId,cred_id:credential,scopes:['offline_access','drive:drive']});
    if(!r?.success)throw Error(r?.message||'无法发起补充授权');
    state=r.data?.state;const url=new URL(r.data?.url);
    if(!state||url.protocol!=='https:'||!['accounts.feishu.cn','accounts.larksuite.com'].includes(url.hostname)||url.pathname!=='/open-apis/authen/v1/authorize')throw Error('授权地址或请求不合法');
    if(seq!==DRIVE_SYNC.seq||dsEl('ds-credential')?.value!==credential)throw Error('凭证已切换，未打开授权');
    popup.location.href=url.href;dsMessage('请在授权窗口确认云盘读写权限；如提示权限未开通，请先到开放平台开通并发布。');
    const data=await dsWaitAuthorization(state,popup,credential,seq);dsRememberAuth(credential,data,state);
    DRIVE_SYNC.needsConsent=false;dsMessage('用户：'+(data.name||'已授权')+' · 补充授权已保存至凭证管理，后续自动复用。请点击立即同步，不会自动重复上一笔上传。');
  }catch(e){if(state){try{await apiPost('/api/auth/oauth/cancel',{state});}catch{}}dsMessage(e.message,true);}
  finally{try{popup.close();}catch{}DRIVE_SYNC.authorizing=false;dsPaint();}
}
async function dsCheckBackend(){
  let r;try{r=await apiGet('/api/tools/drive-sync/capabilities',{cache:'no-store'});}catch{}
  if(!r?.success||r.data?.protocol!==2||r.data?.identity!=='user'||r.data?.scoped_session!==true||r.data?.file_associations!==true)throw Error('当前仍是旧版云盘同步后端，请重启工作台程序后重试；已阻止无关联记录的同步，未创建或上传文件');
}
async function dsUserAuth(credential){
  const selected=DRIVE_SYNC.credentials.find(c=>c.id===credential);
  if(!selected?.appId)throw Error('所选凭证不存在或未加载，请刷新凭证后重试');
  const response=await apiGet('/api/auth/oauth/session?app_id='+encodeURIComponent(selected.appId),{cache:'no-store'});
  if(!response?.success)throw Error(response?.message||'用户授权读取失败，请检查凭证管理，未回退应用身份');
  const data=response.data;
  if(data?.status!=='ok'||!data.state)throw Error('所选凭证尚未设置用户授权，请在凭证管理中完成用户授权后同步；不会使用应用身份');
  if(data.app_id&&data.app_id!==selected.appId)throw Error('用户授权与所选凭证不匹配，未开始同步');
  dsRememberAuth(credential,data,data.state);
  return {state:data.state,name:data.name||'已授权用户'};
}
async function dsPauseBoundary(done,total){
  if(!DRIVE_SYNC.pauseRequested||DRIVE_SYNC.stop)return;
  if(!DRIVE_SYNC.paused){DRIVE_SYNC.paused=true;dsPaint();dsMessage('同步已暂停 · 已完成 '+done+' / '+total+' 项；已上传文件和本地关联保留，点击继续同步处理剩余项。');}
  await new Promise(resolve=>{DRIVE_SYNC.resumeWaiters.push(resolve);});
}
// 并发池：最多 limit 个在途任务；遇错或停止后不再派发新任务，等在途任务结束后抛出首个错误。
// boundary 在领取下一个任务前调用，使暂停在途任务跑完后生效，恢复后继续派发。
async function dsPool(items,limit,worker,boundary){
  let idx=0;const reasons=[];
  const runners=Array.from({length:Math.max(1,Math.min(limit,items.length))},async()=>{
    while(!DRIVE_SYNC.stop&&!reasons.length){
      if(boundary)await boundary();
      if(DRIVE_SYNC.stop||reasons.length)return;
      const i=idx++;if(i>=items.length)return;
      try{await worker(items[i],i);}catch(e){reasons.push(e);}
    }
  });
  await Promise.all(runners);
  if(reasons.length)throw reasons[0];
}
function dsPauseToggle(){
  if(!DRIVE_SYNC.busy||DRIVE_SYNC.stop)return;
  if(DRIVE_SYNC.paused){if(!DRIVE_SYNC.pauseRequested)return;DRIVE_SYNC.pauseRequested=false;dsPaint();dsMessage('正在继续原同步任务，已完成文件不会再次上传…');const waiters=DRIVE_SYNC.resumeWaiters.splice(0);DRIVE_SYNC.paused=false;waiters.forEach(w=>w());return;}
  DRIVE_SYNC.pauseRequested=true;dsPaint();dsMessage('已请求暂停：等待当前文件完成并保存关联后暂停，不中断正在上传的文件。');
}
async function dsExecute(){if(DRIVE_SYNC.busy||DRIVE_SYNC.authorizing||DRIVE_SYNC.demo)return;
  const credential=dsEl('ds-credential')?.value,folder=dsToken(dsEl('ds-folder')?.value);
  if(!credential||!folder||(!DRIVE_SYNC.entries.length&&!DRIVE_SYNC.handle&&!DRIVE_SYNC.localName))return dsMessage('请选择凭证、本地文件夹，并填写有效云盘文件夹地址。',true);
  dsSaveConfig();
  // Lock before the read-only planning request so repeated clicks cannot start transfers.
  DRIVE_SYNC.busy=true;DRIVE_SYNC.stop=false;DRIVE_SYNC.pauseRequested=false;DRIVE_SYNC.paused=false;DRIVE_SYNC.resumeWaiters=[];DRIVE_SYNC.credential=credential;DRIVE_SYNC.folder=dsEl('ds-folder').value.trim();DRIVE_SYNC.statuses.clear();DRIVE_SYNC.plan=null;DRIVE_SYNC.lastPlan=null;dsPaint();dsMessage('正在读取所选凭证的用户授权…');
  let plan,updates=[],done=0,currentPath='';
  const operation=(path,operation)=>dsApi('operation',{session:plan.session,path,operation,confirmed_overwrite:updates.length>0});
  try{
    await dsCheckBackend();
    await dsPauseBoundary(0,0);
    dsMessage('正在读取本地文件夹的最新内容…');await dsPrepareLocal();
    await dsPauseBoundary(0,DRIVE_SYNC.entries.length);if(DRIVE_SYNC.stop)return;
    const auth=await dsUserAuth(credential);
    await dsPauseBoundary(0,DRIVE_SYNC.entries.length);
    if(DRIVE_SYNC.stop){dsMessage('已停止，尚未上传文件。');return;}
    dsMessage('用户：'+auth.name+' · 正在以用户身份核对目标目录…');
    plan=await dsApi('preview',{credential,state:auth.state,folder,entries:DRIVE_SYNC.entries});
    if(!plan||!plan.session||!Array.isArray(plan.items))throw Error('同步计划无效，未上传文件');
    DRIVE_SYNC.plan=plan;DRIVE_SYNC.lastPlan=plan;dsPaint();
    if(DRIVE_SYNC.stop){dsMessage('已停止，尚未上传文件。');return;}
    if(plan.items.some(e=>e.action==='conflict')){dsMessage('目标目录存在冲突，或上次上传结果/本地关联尚待核对，未执行上传；请核对云盘文件，避免重复上传。',true);return;}
    updates=plan.items.filter(e=>e.action==='overwrite');
    if(updates.length&&!confirm('将更新云端 '+updates.length+' 个同路径文件：\n'+updates.map(e=>e.path).join('\n')+'\n不会删除其他文件。云端若不支持原地覆盖，将明确失败，不自动删除重建。是否继续？')){dsMessage('已取消执行，未上传或覆盖文件。');return;}
    try{localStorage.setItem('drive-sync-root:'+credential,folder);}catch{}
    dsMessage('开始同步 · 0 / '+plan.items.length+' 项');
    const sorted=[...plan.items].sort((a,b)=>a.path.split('/').length-b.path.split('/').length||(a.kind==='folder'?-1:1));
    // 阶段一：目录按深度波次创建，保证父目录先于子项就绪；同深度最多 4 路并发。
    const folders=sorted.filter(e=>e.kind==='folder');
    const depthMap=new Map();
    for(const f of folders){const d=f.path.split('/').length;if(!depthMap.has(d))depthMap.set(d,[]);depthMap.get(d).push(f);}
    for(const depth of [...depthMap.keys()].sort((a,b)=>a-b)){
      if(DRIVE_SYNC.stop)break;
      await dsPool(depthMap.get(depth),DS_CONCURRENCY,async entry=>{
        await dsPauseBoundary(done,plan.items.length);if(DRIVE_SYNC.stop)return;
        currentPath=entry.path;DRIVE_SYNC.statuses.set(entry.path,'正在同步…');dsPaint();
        if(entry.action==='skip'){DRIVE_SYNC.statuses.set(entry.path,'已跳过');done++;return;}
        const r=await operation(entry.path,'folder');DRIVE_SYNC.statuses.set(entry.path,DS_ACTIONS[r.action]||r.action);done++;dsPaint();
      },()=>dsPauseBoundary(done,plan.items.length));
    }
    // 阶段二：文件并发上传（最多 4 路）；单个文件内部 prepare → 分块 → finish 仍按序串行。
    if(!DRIVE_SYNC.stop){
      const files=sorted.filter(e=>e.kind==='file');
      await dsPool(files,DS_CONCURRENCY,async entry=>{
        await dsPauseBoundary(done,plan.items.length);if(DRIVE_SYNC.stop)return;
        currentPath=entry.path;DRIVE_SYNC.statuses.set(entry.path,'正在同步…');dsPaint();
        if(entry.action==='skip'){DRIVE_SYNC.statuses.set(entry.path,'已跳过');done++;return;}
        const file=DRIVE_SYNC.files.get(entry.path);
        if(!file && !entry.abs)throw Error('本地文件已变化，请重新选择：'+entry.path);
        if(file && file.size!==entry.size)throw Error('本地文件已变化，请重新选择：'+entry.path);
        const p=await operation(entry.path,'prepare');
        for(let i=0;i<p.block_num;i++){
          if(DRIVE_SYNC.stop)return;
          const blob=file?file.slice(i*p.block_size,Math.min(file.size,(i+1)*p.block_size)):undefined;
          const url='/api/tools/drive-sync/part?session='+encodeURIComponent(plan.session)+'&path='+encodeURIComponent(entry.path)+'&seq='+i;
          const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),120000);let r;
          try{const response=await fetch(API_BASE+url,{method:'POST',headers:blob?{'Content-Type':'application/octet-stream'}:{},body:blob,signal:controller.signal});try{r=await response.json();}catch{throw Error('上传接口响应无法解析，结果未知，请核对云端，不要重复提交');}if(!response.ok||!r?.success)throw Error(r?.message||'文件块上传失败');}finally{clearTimeout(timer);}
          DRIVE_SYNC.statuses.set(entry.path,`上传块 ${i+1} / ${p.block_num}`);dsPaint();
        }
        if(DRIVE_SYNC.stop)return;
        const r=await operation(entry.path,'finish');if(r.association_saved!==true||r.verified!==true)throw Error('文件上传结果或本地关联未确认，已停止，请核对云盘，勿重复上传');
        DRIVE_SYNC.statuses.set(entry.path,(DS_ACTIONS[r.action]||r.action)+' · 本地关联已保存');done++;dsPaint();
      },()=>dsPauseBoundary(done,plan.items.length));
    }
    const skipped=plan.items.filter(e=>e.kind==='file'&&e.action==='skip').length;
    dsMessage(DRIVE_SYNC.stop?'已停止后续上传；已完成项及本地关联保留，未完成项请重新核对。':'同步完成，处理 '+done+' 项，跳过 '+skipped+' 个云端同名文件；成功文件的本地关联已保存，未删除云端其他内容。');
  }catch(e){DRIVE_SYNC.needsConsent=dsNeedsAuthorization(e.message);if(currentPath)DRIVE_SYNC.statuses.set(currentPath,'失败 / 结果待核对：'+e.message);dsMessage('同步停止：'+e.message+(DRIVE_SYNC.needsConsent?'。请先开通并发布云盘读写权限，点击下方补充用户授权后重新同步。':'。已完成项保留，请核对云端清单后重新同步。'),true);}
  finally{DRIVE_SYNC.busy=false;DRIVE_SYNC.pauseRequested=false;DRIVE_SYNC.paused=false;const waiters=DRIVE_SYNC.resumeWaiters.splice(0);waiters.forEach(w=>w());DRIVE_SYNC.plan=null;DRIVE_SYNC.lastPlan=null;dsPaint();}
}
function dsStop(){DRIVE_SYNC.stop=true;DRIVE_SYNC.pauseRequested=false;const waiters=DRIVE_SYNC.resumeWaiters.splice(0);waiters.forEach(w=>w());dsMessage('正在等待当前请求完成，将停止后续上传；不回滚已完成内容。');}
function dsDemo(){if(DRIVE_SYNC.busy)return;DRIVE_SYNC.entries=[{path:'示例资料',kind:'folder',size:0},{path:'示例资料/空目录',kind:'folder',size:0},{path:'示例资料/说明.txt',kind:'file',size:32},{path:'示例资料/明细.xlsx',kind:'file',size:2048}];DRIVE_SYNC.files=new Map();dsInvalidate();DRIVE_SYNC.demo=true;DRIVE_SYNC.plan={items:DRIVE_SYNC.entries.map(e=>({...e,action:e.kind==='folder'?'create_folder':'upload'}))};dsPaint();dsMessage('模拟计划：1个根目录、1个空子目录、2个文件，不连接云端或上传。');}
