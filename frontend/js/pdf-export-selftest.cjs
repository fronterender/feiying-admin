/* Actual draft export frontend; every network/download operation is mocked. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');let calls=[],downloads=0,mode='ok',messages=[];
const ctx=vm.createContext({window:{addEventListener(){},getSelection:()=>null},document:{addEventListener(){},getElementById:()=>null,createElement:()=>({click(){downloads++;}})},localStorage:{getItem:()=>null},console,crypto:webcrypto,Blob,TextDecoder,setTimeout:()=>0,clearTimeout(){},URL:{createObjectURL:()=> 'blob:fixture',revokeObjectURL(){}},API_BASE:'',fetch:async(url,options)=>{calls.push({url,options});assert.ok(url.endsWith('/fixture?v=2'));if(mode==='changed')vm.runInContext("PDFV.cur.id='changed'",ctx);if(mode==='error')return {ok:false,headers:{get:()=> 'application/json'},json:async()=>({message:'export failed'})};return {ok:true,headers:{get:()=> 'application/pdf'},blob:async()=>new Blob([mode==='invalid'?'not pdf':'%PDF-1.7 fixture'],{type:'application/pdf'})};}});
vm.runInContext(fs.readFileSync(path.join(__dirname,'pdf.js'),'utf8'),ctx);ctx.mockToast=t=>messages.push(t);vm.runInContext('pdToast=mockToast',ctx);
function reset(){calls=[];downloads=0;messages=[];mode='ok';vm.runInContext("Object.assign(PDFV,{cur:{id:'fixture',pdfName:'合同.pdf'},doc:{numPages:1},kind:'pdf',ver:2,rendering:false,remoteLoading:false,cmp:false,readonly:false,unsaved:false,annots:[{id:'one',page:1,rects:[{x:.1,y:.2,w:.2,h:.05}],note:'note'}],annotsLoadError:'',revisionBusy:false,fileDrop:[],saveTimer:0})",ctx);}
(async()=>{let n=0;
reset();await vm.runInContext('pdExportPdf()',ctx);assert.equal(calls.length,1);assert.equal(downloads,1);assert.equal(calls[0].options.method,'POST');assert.equal(JSON.parse(calls[0].options.body).annots[0].note,'note');assert.ok(calls.every(x=>!x.url.includes('revision')&&x.options.method!=='PUT'));n++;
reset();vm.runInContext('PDFV.annots=[]',ctx);await vm.runInContext('pdExportPdf()',ctx);assert.ok(calls[0].url.includes('/file/'));assert.equal(downloads,1);n++;
reset();mode='changed';await vm.runInContext('pdExportPdf()',ctx);assert.equal(downloads,0);assert.ok(messages.at(-1).includes('切换'));n++;
reset();vm.runInContext('PDFV.readonly=true',ctx);await vm.runInContext('pdExportPdf()',ctx);assert.equal(calls.length,1);assert.equal(downloads,1);n++;
reset();mode='error';await vm.runInContext('pdExportPdf()',ctx);assert.equal(downloads,0);assert.ok(messages.at(-1).includes('export failed'));n++;
reset();vm.runInContext('PDFV.unsaved=true',ctx);await vm.runInContext('pdExportPdf()',ctx);assert.equal(calls.length,0);n++;
reset();mode='invalid';await vm.runInContext('pdExportPdf()',ctx);assert.equal(downloads,0);n++;
reset();vm.runInContext('PDFV.annots[0].draft=true',ctx);await vm.runInContext('pdExportPdf()',ctx);assert.equal(calls.length,0);n++;
reset();vm.runInContext("PDFV.annotsLoadError='读取失败'",ctx);await vm.runInContext('pdExportPdf()',ctx);assert.equal(calls.length,0);n++;
reset();vm.runInContext("PDFV.annots=[];PDFV.fileDrop=['1|Text|40.0,50.0,60.0,70.0']",ctx);await vm.runInContext('pdExportPdf()',ctx);assert.equal(downloads,1);assert.ok(calls[0].url.includes('/export/'));assert.equal(JSON.parse(calls[0].options.body).annots.length,0);assert.equal(JSON.parse(calls[0].options.body).file_drop.length,1);assert.ok(!messages.some(s=>s.includes('没有批注')));n++;
reset();vm.runInContext("PDFV.fileDrop=['1|Text|40.0,50.0,60.0,70.0']",ctx);await vm.runInContext('pdExportPdf()',ctx);assert.equal(downloads,1);assert.equal(JSON.parse(calls[0].options.body).annots.length,1);assert.equal(JSON.parse(calls[0].options.body).file_drop.length,1);n++;
reset();vm.runInContext('PDFV.revisionBusy=true',ctx);await vm.runInContext('pdExportPdf()',ctx);assert.equal(calls.length,0);assert.equal(downloads,0);assert.ok(messages.at(-1).includes('等待'));n++;
console.log(`${n}/${n} PDF draft-export checks passed; no real files or network writes`);
})().catch(e=>{console.error(e);process.exitCode=1;});
