/* Offline check for PDF external version dropdown rendering and selection notification. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const sent=[];const elements={
  'pd-ver':{style:{display:'none'},textContent:'',title:'',classList:{toggle(){}},getBoundingClientRect:()=>({left:10,bottom:20})},
  'pd-vermenu':{style:{display:'none'},getBoundingClientRect:()=>({left:10,bottom:20})},
  'pd-vermenu-list':{innerHTML:''}
};
const parent={};const window={parent,innerWidth:1000,addEventListener(){},getSelection:()=>null,PDFMessageBridge:{selectVersion(v){sent.push(v);return true;}}};
const context=vm.createContext({window,console,location:{origin:'http://127.0.0.1:8899',search:''},localStorage:{getItem:()=>null},document:{addEventListener(){},getElementById:id=>elements[id]||null,querySelector:()=>null},setTimeout:(fn)=>{fn();return 0;},clearTimeout(){},escapeHtml:s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),Date,Math,JSON,Number,String,Array,Object,Map,Set});
const pdfSource=fs.readFileSync(path.join(__dirname,'pdf.js'),'utf8');
vm.runInContext(pdfSource,context);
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
vm.runInContext("pdSetExternalVersions([{id:'v3',label:'批注版',createdAt:'2026-12-18T13:51:00+08:00',operator:'唐杨',role:'审核人'},{id:'v2',label:'AI版',createdAt:'2026-12-18T13:49:00+08:00',role:'AI 自动生成'}],'v3')",context);
assert.ok(elements['pd-ver'].textContent.includes('审核人'));assert.ok(elements['pd-ver'].textContent.includes('唐杨'));assert.ok(elements['pd-ver'].textContent.includes('12-18 13:51'));assert.ok(elements['pd-ver'].textContent.endsWith('▾'));n++;
vm.runInContext('pdVerMenu()',context);
assert.ok(elements['pd-vermenu-list'].innerHTML.includes('AI 自动生成'));assert.ok(elements['pd-vermenu-list'].innerHTML.includes('12-18 13:49'));assert.ok(elements['pd-vermenu-list'].innerHTML.includes('pd-vermenu-meta'));n++;
vm.runInContext("pdSetExternalVersions([],undefined);Object.assign(PDFV,{cur:{id:'doc-local'},files:[{id:'doc-local',current:3,versions:[{v:1,label:'初始版本',at:'2026-12-18T13:48:00+08:00',created_at:'2026-12-18T13:48:00+08:00',role:'申请人',operator:'唐杨',source:'local'},{v:2,label:'AI 自动生成',at:'2026-12-18T13:49:00+08:00',created_at:'2026-12-18T13:49:00+08:00',role:'AI 自动生成',operator:'',source:'local'},{v:3,label:'保存新版本',at:'2026-12-18T13:51:00+08:00',created_at:'2026-12-18T13:51:00+08:00',role:'审核人',operator:'唐杨',source:'local'}]}],ver:3,viewVer:null,kind:'pdf',readonly:false,unsaved:false,annots:[]});pdVerBadge()",context);
assert.ok(elements['pd-ver'].textContent.includes('v3'));assert.ok(elements['pd-ver'].textContent.includes('审核人'));assert.ok(elements['pd-ver'].textContent.includes('唐杨'));assert.ok(elements['pd-ver'].textContent.includes('12-18 13:51'));n++;
vm.runInContext('pdVerMenu()',context);
assert.ok(elements['pd-vermenu-list'].innerHTML.includes('申请人'));assert.ok(elements['pd-vermenu-list'].innerHTML.includes('AI 自动生成'));assert.ok(elements['pd-vermenu-list'].innerHTML.includes('12-18 13:48'));n++;
assert.ok(pdfSource.includes('id="pd-save-current"'));assert.ok(pdfSource.includes('id="pd-save-new"'));assert.ok(pdfSource.includes("onclick=\"pdSaveVersionAction('newVersion')\""));
assert.ok(!pdfSource.includes('id="pd-b-save"'));assert.ok(!pdfSource.includes('getElementById("pd-b-save")'));assert.ok(!pdfSource.includes('id="pd-save-parent"'));assert.ok(pdfSource.includes('id="pd-b-cmp"'));assert.ok(pdfSource.includes('onclick="pdDiscardVersion()"'));n++;
elements['pd-verbar']={style:{display:'none'}};elements['pd-verbar-t']={textContent:''};elements['pd-verbar-s']={textContent:''};elements['pd-b-cmp']={style:{}};
vm.runInContext("Object.assign(PDFV,{pending:{v:4,size:1024,at:'2026-12-18T13:51:00+08:00'},cur:{id:'doc-local'},unsaved:false});pdVerBar()",context);
assert.equal(elements['pd-verbar'].style.display,'');assert.ok(elements['pd-verbar-t'].textContent.includes('v4'));assert.equal(elements['pd-b-cmp'].style.display,'');n++;
const annotationGroup=pdfSource.slice(pdfSource.indexOf('<div class="pd-annot-tools"'),pdfSource.indexOf('<button type="button" class="pd-tool" id="pd-t-cmp"'));
assert.ok(annotationGroup.indexOf('id="pd-t-annot"')<annotationGroup.indexOf('id="pd-t-hide"'));
assert.ok(annotationGroup.indexOf('id="pd-t-hide"')<annotationGroup.indexOf('id="pd-t-side"'));
assert.ok(annotationGroup.indexOf('id="pd-t-side"')<annotationGroup.indexOf('id="pd-t-cm"'));
assert.ok(annotationGroup.includes('role="group"'));n++;
assert.ok(!pdfSource.includes('id="pd-name"'));assert.ok(!pdfSource.includes('id="pd-fname"'));n++;
console.log(`${n} / ${n} PDF external version UI checks passed; no real files or network writes`);
