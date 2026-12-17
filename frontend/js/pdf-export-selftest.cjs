/* Actual export frontend with mocked I/O; no production writes or downloads. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
let exportCalls=0,downloads=0,saveCalls=0,mode='ok',messages=[];
const ctx=vm.createContext({window:{addEventListener(){},getSelection:()=>null},document:{addEventListener(){},createElement:()=>({click(){downloads++;}})},localStorage:{getItem:()=>null},console,setTimeout:()=>0,clearTimeout(){},URL:{createObjectURL:()=> 'blob:fixture',revokeObjectURL(){}},API_BASE:'',fetch:async(url)=>{exportCalls++;assert.ok(url.endsWith('/fixture?v=2'));if(mode==='error')return {ok:false,headers:{get:()=> 'application/json'},json:async()=>({message:'export failed'})};return {ok:true,headers:{get:()=> 'application/pdf'},blob:async()=>({})};}});
vm.runInContext(fs.readFileSync(path.join(__dirname,'pdf.js'),'utf8'),ctx);
ctx.mockToast=t=>messages.push(t);ctx.mockSave=async options=>{saveCalls++;assert.equal(options.strict,true);if(mode==='savefailed')throw Error('save failure');if(mode==='changed')vm.runInContext("PDFV.cur.id='changed'",ctx);};
vm.runInContext('pdToast=mockToast;pdSaveNow=mockSave;',ctx);
function reset(){exportCalls=downloads=saveCalls=0;messages=[];mode='ok';vm.runInContext("Object.assign(PDFV,{cur:{id:'fixture',pdfName:'合同.pdf'},kind:'pdf',ver:2,readonly:false,unsaved:false,annots:[{id:'one',note:'note'}],saveTimer:0})",ctx);}
(async()=>{let n=0;
reset();await vm.runInContext('pdExportPdf()',ctx);assert.equal(exportCalls,1);assert.equal(downloads,1);assert.equal(saveCalls,1);n++;
reset();mode='savefailed';await vm.runInContext('pdExportPdf()',ctx);assert.equal(exportCalls,0);assert.equal(downloads,0);assert.ok(messages.at(-1).includes('save failure'));n++;
reset();mode='changed';await vm.runInContext('pdExportPdf()',ctx);assert.equal(exportCalls,0);assert.equal(downloads,0);n++;
reset();vm.runInContext('PDFV.readonly=true',ctx);await vm.runInContext('pdExportPdf()',ctx);assert.equal(exportCalls,1);assert.equal(saveCalls,0);assert.equal(downloads,1);n++;
reset();mode='error';await vm.runInContext('pdExportPdf()',ctx);assert.equal(downloads,0);assert.equal(messages.at(-1),'export failed');n++;
reset();vm.runInContext('PDFV.unsaved=true',ctx);await vm.runInContext('pdExportPdf()',ctx);assert.equal(exportCalls,0);assert.equal(saveCalls,0);n++;
console.log(`${n}/${n} PDF export frontend checks passed; no real files or network writes`);
})().catch(e=>{console.error(e);process.exitCode=1;});
