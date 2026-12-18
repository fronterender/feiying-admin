/* Offline check for PDF external version dropdown rendering and selection notification. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const sent=[];const elements={
  'pd-ver':{style:{display:'none'},textContent:'',title:'',classList:{toggle(){}},getBoundingClientRect:()=>({left:10,bottom:20})},
  'pd-vermenu':{style:{display:'none'},getBoundingClientRect:()=>({left:10,bottom:20})},
  'pd-vermenu-list':{innerHTML:''}
};
const parent={};const window={parent,innerWidth:1000,addEventListener(){},getSelection:()=>null,PDFMessageBridge:{selectVersion(v){sent.push(v);return true;}}};
const context=vm.createContext({window,console,location:{origin:'http://127.0.0.1:8899',search:''},localStorage:{getItem:()=>null},document:{addEventListener(){},getElementById:id=>elements[id]||null,querySelector:()=>null},setTimeout:(fn)=>{fn();return 0;},clearTimeout(){},escapeHtml:s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),Date,Math,JSON,Number,String,Array,Object,Map,Set});
vm.runInContext(fs.readFileSync(path.join(__dirname,'pdf.js'),'utf8'),context);
vm.runInContext("Object.assign(PDFV,{cur:{id:'doc-internal'},doc:{numPages:1},files:[],kind:'pdf',ver:1,readonly:false,unsaved:false});pdToast=()=>{};",context);
let n=0;
const out=vm.runInContext("pdSetExternalVersions([{id:'v1',label:'初稿'},{id:'v2',label:'复核版'}],'v2')",context);
assert.equal(out.count,2);assert.equal(out.currentId,'v2');assert.equal(elements['pd-ver'].style.display,'');assert.equal(elements['pd-ver'].textContent,'复核版 ▾');assert.equal(elements['pd-ver'].title,'切换外部容器提供的版本');n++;
vm.runInContext('pdVerMenu()',context);
assert.equal(elements['pd-vermenu'].style.display,'');assert.ok(elements['pd-vermenu-list'].innerHTML.includes('初稿'));assert.ok(elements['pd-vermenu-list'].innerHTML.includes('复核版'));assert.ok(elements['pd-vermenu-list'].innerHTML.includes('pdSelectExternalVersion(0)'));assert.ok(elements['pd-vermenu-list'].innerHTML.includes('on'));n++;
vm.runInContext('pdSelectExternalVersion(0)',context);
assert.equal(sent.length,1);assert.equal(JSON.stringify(sent[0]),JSON.stringify({id:'v1',label:'初稿'}));assert.equal(elements['pd-ver'].textContent,'初稿 ▾');assert.equal(elements['pd-vermenu'].style.display,'none');assert.equal(vm.runInContext('PDFV.externalVersionId',context),'v1');n++;
vm.runInContext("pdSetExternalVersions([],undefined)",context);
assert.equal(elements['pd-ver'].style.display,'');assert.equal(elements['pd-ver'].textContent,'v1 ▾');assert.equal(vm.runInContext('PDFV.externalVersions',context),null);n++;
console.log(`${n} / ${n} PDF external version UI checks passed; no real files or network writes`);
