/* Full child/parent postMessage bridge with actual PDF preparation and helper; all I/O mocked. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');
const dir=__dirname;
const pause=ms=>new Promise(r=>setTimeout(r,ms));
function fixture({handler,register=true}={}){
  const childListeners=[],parentListeners=[],packets=[],toasts=[];let routes=[],saveCount=0,blob=new Blob(['%PDF-1.7\nfixture\n%%EOF'],{type:'application/pdf'}),fetchMode='ok',saveMode='ok';
  const parentWindow={location:{origin:'https://host.example',href:'https://host.example/app'},addEventListener:(n,f)=>{if(n==='message')parentListeners.push(f);},removeEventListener:(n,f)=>{const i=parentListeners.indexOf(f);if(i>=0)parentListeners.splice(i,1);}};
  const childWindow={parent:parentWindow,opener:null,addEventListener:(n,f)=>{if(n==='message')childListeners.push(f);},getSelection:()=>null};
  childWindow.postMessage=(data,origin)=>{assert.equal(origin,'https://viewer.example');queueMicrotask(()=>childListeners.forEach(f=>f({data,origin:'https://host.example',source:parentWindow})));};
  parentWindow.postMessage=(data,origin)=>{assert.equal(origin,'https://host.example');if(data.type==='savePdf')packets.push(data);queueMicrotask(()=>parentListeners.forEach(f=>f({data,origin:'https://viewer.example',source:childWindow})));};
  class Frame {constructor(){this.src='https://viewer.example/?page=pdf&mode=content&id=real-doc&url=https%3A%2F%2Fpdf.example%2Fa.pdf&postMessageOrigin=https%3A%2F%2Fhost.example';this.contentWindow=childWindow;}getAttribute(n){return n==='src'?this.src:null;}addEventListener(){}removeEventListener(){}}
  const frame=new Frame(),button={disabled:false,isConnected:true,textContent:'保存'};
  const child=vm.createContext({window:childWindow,document:{addEventListener(){},querySelector:s=>s==='.pd-root'?{}:null,getElementById:s=>s==='pd-save-parent'?button:null},location:{origin:'https://viewer.example',search:'?postMessageOrigin=https%3A%2F%2Fhost.example'},localStorage:{getItem:()=>null},console,Blob,File,TextDecoder,TextEncoder,URL,URLSearchParams,crypto:webcrypto,setTimeout:(fn,ms)=>setTimeout(fn,ms===60000?80:ms),clearTimeout,API_BASE:'',fetch:async (url,options)=>{routes.push(url);if(url.includes('/revision/')){const p=JSON.parse(options.body);return {ok:true,status:200,json:async()=>({success:true,data:{current:p.base_version+1,saved:true,requestId:p.request_id,version:{v:p.base_version+1}}})};}if(fetchMode==='network')throw Error('offline');if(fetchMode==='changed')vm.runInContext("PDFV.cur.id='other'",child);return {ok:true,headers:{get:()=> 'application/pdf'},blob:async()=>blob};}});
  vm.runInContext(fs.readFileSync(path.join(dir,'pdf.js'),'utf8'),child);
  child.mockSave=async o=>{saveCount++;assert.equal(o.strict,true);if(saveMode==='failed')throw Error('save failed');if(saveMode==='changed')vm.runInContext("PDFV.cur.id='other'",child);};child.mockToast=s=>toasts.push(s);
  vm.runInContext("Object.assign(PDFV,{cur:{id:'real-doc',pdfName:'合同.pdf'},doc:{numPages:1},kind:'pdf',ver:2,rendering:false,readonly:false,unsaved:false,cmp:false,annots:[],fileDrop:[]});pdSaveNow=mockSave;pdToast=mockToast",child);
  vm.runInContext(fs.readFileSync(path.join(dir,'pdf-message.js'),'utf8'),child);
  const parent=vm.createContext({window:parentWindow,console,HTMLIFrameElement:Frame,Blob,File,TextDecoder,TextEncoder,URL,crypto:webcrypto,setTimeout,clearTimeout});
  vm.runInContext(fs.readFileSync(path.resolve(dir,'../../妙搭PDF批注接入.js'),'utf8'),parent);
  parent.frame=frame;parent.saveCallback=handler|| (async()=>({saved:true,storage:'mock'}));parent.logError=()=>{};
  const bridge=register?vm.runInContext('createMiaodaPdfBridge(frame,{onSavePdf:saveCallback,onSaveError:logError})',parent):null;
  return {child,parent,frame,bridge,packets,toasts,button,routes,get saveCount(){return saveCount;},childListeners,parentWindow,childWindow,setFetchMode:v=>fetchMode=v,setSaveMode:v=>saveMode=v,setBlob:v=>blob=v,save:()=>vm.runInContext('window.PDFMessageBridge.saveToParent()',child)};
}
(async()=>{let n=0;
let f=fixture({register:false});await assert.rejects(f.save(),/注册/);assert.equal(f.packets.length,0);n++;
f=fixture();await pause(5);let result=await f.save();assert.equal(result.saved,true);assert.equal(f.packets.length,1);assert.equal(f.routes[0],'/api/modules/pdf/file/real-doc?v=2');assert.equal(f.packets[0].payload.filename,'合同.pdf');assert.equal(f.packets[0].payload.blob.size,22);assert.equal(f.saveCount,0);n++;
f=fixture();await pause(5);vm.runInContext("PDFV.annots=[{id:'a',note:'批注'}]",f.child);await f.save();assert.equal(f.routes[0],'/api/modules/pdf/export/real-doc?v=2');assert.equal(f.packets[0].payload.annotationCount,1);n++;
f=fixture();await pause(5);assert.ok(f.frame.src.includes('id=real-doc'));assert.ok(f.frame.src.includes('url=https%3A%2F%2Fpdf.example%2Fa.pdf'));assert.equal(new URL(f.frame.src).searchParams.get('postMessageOrigin'),'https://host.example');n++;
let release;f=fixture({handler:()=>new Promise(r=>release=r)});await pause(5);let settled=false;const pending=f.save().then(r=>{settled=true;return r;});await pause(15);assert.equal(settled,false);release({saved:true});await pending;assert.equal(settled,true);n++;
f=fixture();await pause(5);f.setFetchMode('network');await assert.rejects(f.save(),/offline/);assert.equal(f.packets.length,0);n++;
f=fixture();await pause(5);f.setFetchMode('changed');await assert.rejects(f.save(),/切换/);assert.equal(f.packets.length,0);n++;
f=fixture();await pause(5);vm.runInContext("PDFV.annots=[{draft:true}]",f.child);await assert.rejects(f.save(),/未确认/);assert.equal(f.packets.length,0);n++;
f=fixture();await pause(5);f.setBlob(new Blob(['not pdf'],{type:'application/pdf'}));await assert.rejects(f.save(),/不是PDF/);assert.equal(f.packets.length,0);n++;
let persist=0;release=null;f=fixture({handler:()=>{persist++;return new Promise(r=>release=r)}});await pause(5);await assert.rejects(f.save(),/超时/);const id=f.packets[0].requestId;release({saved:true});await pause(10);await f.save();assert.equal(f.packets[1].requestId,id);assert.equal(persist,1);assert.equal(f.saveCount,0);n++;
f=fixture({handler:async()=>{throw Object.assign(Error('storage unknown'),{code:'PARENT_SAVE_UNKNOWN'})}});await pause(5);await assert.rejects(f.save(),/storage unknown/);const old=f.packets[0].requestId;await assert.rejects(f.save(),/storage unknown/);assert.equal(f.packets[1].requestId,old);n++;
f=fixture();await pause(5);vm.runInContext('PDFV.readonly=true',f.child);await f.save();assert.equal(f.saveCount,0);assert.equal(f.routes[0],'/api/modules/pdf/file/real-doc?v=2');n++;
f=fixture();await pause(5);await vm.runInContext('pdSaveToParent()',f.child);assert.equal(f.toasts.at(-1),'已保存为 v3，父网页已确认保存');assert.equal(f.button.disabled,false);n++;
f=fixture({handler:async()=>({saved:false})});await pause(5);await vm.runInContext('pdSaveToParent()',f.child);assert.ok(!f.toasts.some(t=>t.includes('父网页已确认保存')));n++;
let commitRelease;f=fixture({handler:()=>new Promise(r=>commitRelease=r)});await pause(5);await vm.runInContext('pdSaveNewVersion()',f.child);assert.equal(vm.runInContext('PDFV.ver',f.child),3);assert.ok(f.toasts.at(-1).includes('本机已保存为 v3'));const packet=f.packets[0].requestId;commitRelease({saved:true});await pause(10);await vm.runInContext('pdSaveNewVersion()',f.child);assert.equal(f.routes.filter(r=>r.includes('/revision/')).length,1);assert.equal(f.packets[1].requestId,packet);assert.equal(vm.runInContext('PDFV.ver',f.child),3);n++;
f=fixture({register:false});f.childListeners[0]({source:{},origin:'https://host.example',data:{channel:'platform.pdf',version:1,type:'registerParent',requestId:'evil'}});await assert.rejects(f.save(),/注册/);n++;
f=fixture();await pause(5);vm.runInContext("PDFV.annots=[];PDFV.fileDrop=['1|Text|40.0,50.0,60.0,70.0']",f.child);await vm.runInContext('pdSaveNewVersion()',f.child);assert.equal(vm.runInContext('PDFV.ver',f.child),3);assert.equal(f.routes.filter(r=>r.includes('/revision/')).length,1);assert.equal(f.routes[1],'/api/modules/pdf/export/real-doc?v=3');assert.equal(f.packets[0].payload.annotationCount,0);assert.equal(f.packets[0].payload.documentVersion,3);assert.equal(f.toasts.at(-1),'已保存为 v3，父网页已确认保存');n++;
f=fixture();await pause(5);vm.runInContext('PDFV.annots=[];PDFV.fileDrop=[]',f.child);await vm.runInContext('pdSaveNewVersion()',f.child);assert.equal(f.routes[1],'/api/modules/pdf/file/real-doc?v=3');assert.equal(f.packets[0].payload.annotationCount,0);assert.equal(f.packets[0].payload.documentVersion,3);n++;
console.log(`${n}/${n} PDF parent-save integration checks passed; no real files, server or cloud writes`);
})().catch(e=>{console.error(e);process.exitCode=1});
