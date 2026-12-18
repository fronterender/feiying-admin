/* Default shipping source + actual start/execute handlers with mock service. */
const fs=require('fs'),vm=require('vm'),assert=require('node:assert/strict');const ui=fs.readFileSync(__dirname+'/mail.js','utf8'),bridge=fs.readFileSync(__dirname+'/hana-base-sync.js','utf8');
const c=vm.createContext({console,TextEncoder,window:{addEventListener(){}},document:{addEventListener(){}},localStorage:{getItem:()=>null},setTimeout,clearTimeout});vm.runInContext(ui,c);const run=s=>vm.runInContext(s,c),plain=v=>JSON.parse(JSON.stringify(v));let n=0;
c.report={sources:[],shipping:{fields:['NPA'],rows:Array.from({length:81},(_,i)=>({source:0,cells:[[0,'NPA'+i]]}))},sn:{fields:['SN'],rows:[{cells:[[0,'sn-other']]}]}};
let s=plain(run('mlShippingAppendSnapshot(report,false)'));assert.equal(s.rows.length,81);assert.equal(s.rows[80][1],'NPA80');assert.equal(s.sync_mode,'append');assert.equal(s.index_column,'');n++;
assert.throws(()=>run('mlShippingAppendSnapshot({sn:report.sn},false)'),/没有可同步数据/);n++;
assert.ok(ui.includes("const tab='shipping'"));assert.ok(ui.includes('snapshot:()=>mlShippingAppendSnapshot(states.shipping_sn?.report,demo)'));assert.ok(!ui.includes('const tab=key;try{if(busy||clearing)throw Error(\'正在执行或导入Excel'));n++;
const execute=bridge.slice(bridge.indexOf('  async function executeSession'),bridge.indexOf('  async function ensureSapDataForSync'));
const start=bridge.slice(bridge.indexOf("  el('start').onclick=async()=>"),bridge.indexOf("  el('stop').onclick=",bridge.indexOf("  el('start').onclick=async()=>")));
(async()=>{
let requests=[],choice=[],previews=0,release,mode='ok';const elements={start:{disabled:false},stop:{},status:{}};
c.el=k=>elements[k]||(elements[k]={});c.request=async(path,body)=>{requests.push({path,body});if(path==='execute'){if(mode==='hold')await new Promise(r=>release=r);return {synced:81,total:81,new_fields:0,inserted_rows:81,updated_rows:0,done:true};}throw Error(path);};c.persistChoice=async()=>choice.push(run('localPending'));c.text=()=>{};c.lock=on=>run('running='+on);c.backgroundNotify=()=>{};c.snapshotFor=()=>s;c.clearPendingFlag=async()=>{};c.lookupPending=async()=>({state:{done:true}});
run(`const isMail=true,configOnly=false,cacheKey='shipping';let running=false,starting=false,stop=false,closed=false,completed=false,localPending='',plan=null,signature='';const HANA_MAIL_BASE_ACTIVE=new Map();${execute}${start}`);
elements['preview-button']={onclick:async()=>{previews++;c.planId='new-'+previews;run('plan={ready:true,session:planId,row_count:81};signature=JSON.stringify(snapshotFor());');}};c.paintStart=()=>elements.start.disabled=run('running||starting||completed');
await elements.start.onclick();assert.equal(previews,1);assert.equal(requests.length,1);assert.equal(choice[0],'new-1');assert.equal(run('completed'),false);assert.equal(elements.start.disabled,false);n++;
await elements.start.onclick();assert.equal(previews,2);assert.equal(requests.length,2);assert.notEqual(requests[0].body.session,requests[1].body.session);assert.equal(requests[1].body.offset,0);n++;
mode='hold';const pending=elements.start.onclick();await new Promise(r=>setTimeout(r,5));await elements.start.onclick();assert.equal(requests.length,3);assert.equal(run('HANA_MAIL_BASE_ACTIVE.get(cacheKey).running'),true);release();await pending;n++;
assert.ok(bridge.includes("if(!configOnly&&isMail&&HANA_MAIL_BASE_ACTIVE.get(cacheKey)?.running)"));assert.ok(bridge.includes("index_column:'',sync_mode:'append'"));assert.ok(bridge.includes('这里只保存发货清单总表后续同步使用'));n++;
console.log(`${n}/${n} mail append sync tests passed; full shipping rows, repeat starts and in-flight guard, no real cloud writes`);
})().catch(e=>{console.error(e);process.exitCode=1});
