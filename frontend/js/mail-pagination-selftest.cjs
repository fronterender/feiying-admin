/* Test actual collection pagination handlers offline: no browser accounts or network. */
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const src=fs.readFileSync(__dirname+'/mail.js','utf8');
const helpers=src.slice(src.indexOf('  const currentRows='),src.indexOf('  function paint() {',src.indexOf('  const currentRows=')));
const jump=src.slice(src.indexOf('  function jumpToPage(){'),src.indexOf('  exportButton.onclick=',src.indexOf('  function jumpToPage(){')));
const buttons=src.slice(src.indexOf('  pager.querySelectorAll("[data-step]")'),src.indexOf('  const changed=',src.indexOf('  pager.querySelectorAll("[data-step]")')));
const input={value:'',max:'',validity:{valid:true},setCustomValidity(v){this.validity.valid=!v},reportValidity(){},setAttribute(){}};
const prev={dataset:{step:'-1'},disabled:false},next={dataset:{step:'1'},disabled:false},label={textContent:''},jumpButton={};
const pager={hidden:true,querySelector:s=>s==='span'?label:s.includes('-1')?prev:next,querySelectorAll:()=>[prev,next]};
const context=vm.createContext({jumpInput:input,jumpButton,jump:{hidden:true},pager,console});
const rows=n=>Array.from({length:n},(_,i)=>({marker:i+1}));context.fixture={sn:rows(81),shipping:rows(121),logistics:rows(41),lingyun:[...rows(81).map(r=>({...r,group:'contains'})),...rows(41).map(r=>({...r,group:'other'}))]};
vm.runInContext(`let key='sn',busy=false,lingyunFilter='contains';const size=40,pages={sn:0,shipping:0,logistics:0},lingyunPages={contains:0,other:0},titles={sn:'SN',shipping:'发货',logistics:'物流',lingyun:'凌云'};const projectForKey=k=>k==='sn'||k==='shipping'?'shipping_sn':k;const states={shipping_sn:{report:{sn:{rows:fixture.sn},shipping:{rows:fixture.shipping}}},logistics:{report:{logistics:{rows:fixture.logistics}}},lingyun:{report:{lingyun:{rows:fixture.lingyun}}}};let visible=[];${helpers}\nfunction paint(){setPage(currentPage());visible=currentRows().slice(currentPage()*size,(currentPage()+1)*size);paintPager(currentRows().length);}\n${jump}\n${buttons}\npaint();`,context);
const run=s=>vm.runInContext(s,context);let n=0;
for(const k of ['sn','shipping','logistics','lingyun']){
 run(`key='${k}';paint()`);assert.equal(input.value,'1');assert.equal(prev.disabled,true);assert.equal(next.disabled,false);next.onclick();assert.equal(input.value,'2');assert.equal(run('visible[0].marker'),41);prev.onclick();assert.equal(input.value,'1');n++;
 input.value=input.max;jumpButton.onclick();const last=Number(input.max);assert.equal(next.disabled,true);const snapshot=run('JSON.stringify(visible)');next.onclick();assert.equal(run('JSON.stringify(visible)'),snapshot);assert.equal(run('currentPage()'),last-1);n++;
 input.value='999';jumpButton.onclick();assert.equal(input.validity.valid,false);assert.equal(run('currentPage()'),last-1);input.value='0';jumpButton.onclick();assert.equal(input.validity.valid,false);input.value='1.5';jumpButton.onclick();assert.equal(input.validity.valid,false);n++;
 input.value='1';input.oninput();input.onkeydown({key:'Enter',preventDefault(){}});assert.equal(input.validity.valid,true);assert.equal(prev.disabled,true);assert.equal(run('visible[0].marker'),1);input.value=input.max;jumpButton.onclick();n++;
}
run("key='sn';paint()");assert.equal(input.value,'3');run("key='shipping';paint()");assert.equal(input.value,'4');run("key='lingyun';lingyunFilter='other';paint()");assert.equal(input.max,'2');assert.equal(input.value,'1');next.onclick();assert.equal(input.value,'2');run("lingyunFilter='contains';paint()");assert.equal(input.value,'3');n++;
run("key='sn';busy=true;paint()");const before=run('currentPage()');input.value='1';jumpButton.onclick();prev.onclick();assert.equal(run('currentPage()'),before);assert.equal(prev.disabled,true);assert.equal(next.disabled,true);n++;
run("busy=false;states.shipping_sn.report.sn.rows=fixture.sn.slice(0,1);paint()");assert.equal(input.value,'1');assert.equal(input.max,'1');assert.equal(prev.disabled,true);assert.equal(next.disabled,true);assert.equal(pager.hidden,false);n++;
run("states.shipping_sn.report.sn.rows=[];paint()");assert.equal(input.disabled,true);assert.equal(jumpButton.disabled,true);n++;
assert.ok(src.includes('data-collect-page'));assert.ok(src.includes('data-collect-jump'));assert.ok(src.includes('paintPager(table.rows.length)'));assert.ok(src.includes('paintPager(filtered.length)'));n++;
console.log(`${n}/${n} collection pagination tests passed; actual pagination handlers, no network`);
