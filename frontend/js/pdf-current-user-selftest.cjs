/* Actual bridge and manual PDF/Word handlers; no real parent, files or network. */
const fs=require('fs'),vm=require('vm'),assert=require('node:assert/strict'),{webcrypto}=require('crypto');
const pdf=fs.readFileSync(__dirname+'/pdf.js','utf8'),bridge=fs.readFileSync(__dirname+'/pdf-message.js','utf8');
function fixture(){
 let listener,packets=[],saved=0,mode='ok',name='张三',timers=new Map(),next=0,notes=[];
 const parent={postMessage(packet,origin){packets.push({packet,origin});if(packet.type==='getCurrentUser'&&mode!=='hold')queueMicrotask(()=>reply(packet.requestId,mode==='bad'?{success:true,data:{user:{name:''}}}:mode==='fail'?{success:false,error:{code:'NOT_LOGGED_IN',message:'未登录'}}:{success:true,data:{user:{name}}}));}};
 const input={value:'手动评注内容'},wordInput={value:'Word评注'};
 const ctx=vm.createContext({console,URL,URLSearchParams,crypto:webcrypto,localStorage:{getItem:()=> '旧作者'},window:{parent,addEventListener:(n,f)=>{if(n==='message')listener=f}},location:{origin:'http://127.0.0.1:8899',search:'?postMessageOrigin=https%3A%2F%2Fhost.example'},setTimeout:(f,ms)=>{const id=++next;timers.set(id,f);return id},clearTimeout:id=>timers.delete(id),document:{addEventListener(){},getElementById:id=>id==='pd-cm-input'?wordInput:null,querySelector:s=>s.includes('textarea')?input:null},API_BASE:''});
 vm.runInContext(pdf,ctx);vm.runInContext(bridge,ctx);
 const run=s=>vm.runInContext(s,ctx);
 Object.assign(ctx,{trackSave:()=>saved++,trackToast:s=>notes.push(s)});
 run("Object.assign(PDFV,{cur:{id:'doc'},ver:1,kind:'pdf',doc:{numPages:1},annots:[{id:'draft',draft:true,note:'',page:1,rects:[{x:.1,y:.1,w:.2,h:.2}],text:'原文'}]});pdDrawAllAnnots=()=>{};pdScheduleSave=trackSave;pdSaveDocxEdits=trackSave;pdToast=trackToast;pdRenderDocxAgain=()=>{};pdRenderCmDraft=()=>{};pdRenderSideWord=()=>{};");
 function reply(id,result,source=parent,origin='https://host.example',version=1){listener({source,origin,data:{channel:'platform.pdf',version,type:'currentUserResult',requestId:id,...result}})}
 return {run,reply,packets,input,wordInput,timers,notes,setMode:v=>mode=v,setName:v=>name=v,saved:()=>saved,ctx,parent};
}
(async()=>{let n=0,f=fixture();
 assert.equal(f.run('PDFV.author'),'');await f.run("pdCommit('draft')");assert.equal(f.packets[0].packet.type,'getCurrentUser');assert.equal(f.packets[0].origin,'https://host.example');assert.equal(f.packets[0].packet.payload.purpose,'manualAnnotation');assert.equal(f.run('PDFV.annots[0].author'),'张三');assert.equal(f.run('PDFV.annots[0].draft'),undefined);assert.equal(f.run('PDFV.annots[0].text'),'原文');assert.equal(f.saved(),1);n++;
 f.setName('李四');f.run("PDFV.annots.push({id:'second',draft:true,note:''})");await f.run("pdCommit('second')");assert.equal(f.run('PDFV.annots[1].author'),'李四');assert.equal(f.packets.length,2);n++;
 for(const mode of ['bad','fail']){f=fixture();f.setMode(mode);await f.run("pdCommit('draft')");assert.equal(f.run('PDFV.annots[0].draft'),true);assert.equal(f.run('PDFV.annots[0].note'),'手动评注内容');assert.equal(f.saved(),0);assert.equal(f.run('PDFV.manualUserBusy'),false);n++;}
 f=fixture();f.setMode('hold');let done=false;const pending=f.run("pdCommit('draft')").then(()=>done=true);const id=f.packets[0].packet.requestId;
 f.reply(id,{success:true,data:{user:{name:'伪造'}}},{},'https://host.example');f.reply(id,{success:true,data:{user:{name:'伪造'}}},f.parent,'https://evil.example');f.reply(id,{success:true,data:{user:{name:'伪造'}}},f.parent,'https://host.example',2);await Promise.resolve();assert.equal(done,false);await f.run("pdCommit('draft')");assert.equal(f.packets.length,1);f.reply(id,{success:true,data:{user:{name:'正确用户'}}});await pending;assert.equal(f.run('PDFV.annots[0].author'),'正确用户');n++;
 f=fixture();f.setMode('hold');const timeout=f.run("pdCommit('draft')");[...f.timers.values()][0]();await timeout;assert.equal(f.run('PDFV.annots[0].draft'),true);assert.equal(f.saved(),0);f.reply(f.packets[0].packet.requestId,{success:true,data:{user:{name:'迟到回执'}}});assert.equal(f.run('PDFV.author'),'');n++;
 for(const change of ["PDFV.cur={id:'other'};PDFV.openSeq++","PDFV.externalVersionId='new-version'","PDFV.annots=[]"]){f=fixture();f.setMode('hold');const action=f.run("pdCommit('draft')");f.run(change);f.reply(f.packets[0].packet.requestId,{success:true,data:{user:{name:'张三'}}});await action;assert.equal(f.saved(),0);n++;}
 f=fixture();f.run("PDFV.kind='docx';PDFV.doc=null;PDFV.docxModel={};PDFV.docxCmDraft={hits:[{rid:1,s:0,e:2}],quote:'原文'};PDFV.docxComments=[]");await f.run('pdDocxCommentSave()');assert.equal(f.run('PDFV.docxComments[0].author'),'张三');assert.equal(f.run('PDFV.docxComments[0].text'),'Word评注');assert.equal(f.saved(),1);n++;
 f=fixture();f.setMode('fail');f.run("PDFV.kind='docx';PDFV.doc=null;PDFV.docxCmDraft={hits:[{rid:1,s:0,e:2}],quote:'原文'}");await f.run('pdDocxCommentSave()');assert.equal(f.run('PDFV.docxCmDraft.text'),'Word评注');assert.equal(f.run('PDFV.docxComments.length'),0);assert.equal(f.saved(),0);n++;
 f=fixture();f.ctx.location.search='';await f.run("pdCommit('draft')");assert.equal(f.packets.length,0);assert.equal(f.run('PDFV.annots[0].draft'),true);n++;
 f=fixture();f.run('pdEditAuthor()');assert.equal(f.packets.length,0);assert.equal(f.run('PDFV.author'),'');n++;
 const badge={},badgeText={},draftName={},avatar={};f.ctx.document.getElementById=id=>id==='pd-who'?badge:id==='pd-who-t'?badgeText:null;badge.querySelector=()=>null;f.ctx.document.querySelector=s=>s.includes('.pd-card')?{querySelector:k=>k==='.pd-card-who'?draftName:avatar}:null;
 await f.run('pdRefreshParentUser()');assert.equal(f.packets.length,1);assert.equal(badgeText.textContent,'张三');assert.equal(draftName.textContent,'张三');assert.equal(f.saved(),0);n++;
 f=fixture();f.ctx.document.getElementById=id=>id==='pd-who'?badge:id==='pd-who-t'?badgeText:null;f.setMode('fail');await f.run('pdRefreshParentUser()');assert.ok(badgeText.textContent.includes('查询失败'));assert.equal(f.run('PDFV.author'),'');n++;
 console.log(`${n}/${n} manual author query tests passed; actual PDF/Word handlers and postMessage; mocked parent only`);
})().catch(e=>{console.error(e);process.exitCode=1});
