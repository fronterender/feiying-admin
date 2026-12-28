// Synthetic SAP data unit tests. No SAP/cloud request or real account state.
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const nodes=new Map();const ctx=vm.createContext({console,document:{getElementById:id=>{if(!nodes.has(id))nodes.set(id,{value:'',textContent:'',innerHTML:'',className:''});return nodes.get(id);}},location:{pathname:'/'},localStorage:{getItem:()=>null},toast:()=>{}});
for(const f of ['tools.js','hana-base-sync.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,f),'utf8'),ctx);
let n=0;const evalIn=s=>vm.runInContext(s,ctx);
const all=evalIn('hanaDemoRows()');assert.equal(all.length,11);assert.ok(all.every(r=>r.SGTXT.startsWith('[测试数据] ')&&r.NAME1.includes('（模拟）')));n++;
assert.equal(new Set(all.map(r=>r.BELNR)).size,11);assert.ok(all.every(r=>r.BELNR.length===10&&r.BUZEI==='001'));n++;
evalIn("HANA_COLUMNS=Object.keys(HANA_ZBSEGAI_ALIASES).map(name=>({name,type:'NVARCHAR'}))");assert.equal(evalIn("hanaDemoQuery(100).rows.length"),11);assert.equal(evalIn("hanaDemoQuery(3).rows.length"),3);n++;
assert.equal("matchingCount" in evalIn("hanaDemoQuery(100)"),false);n++;
let query=0;ctx.hanaResetBrowse=()=>evalIn('HANA_LAST_DATA=null;HANA_DEMO=false');ctx.hanaRenderTables=()=>{};ctx.hanaUpdateActions=()=>{};ctx.hanaQueryTable=()=>{query++;evalIn("HANA_LAST_DATA={...hanaDemoQuery(100)}");};
ctx.hanaStartDemo();assert.equal(query,1);assert.equal(evalIn('HANA_LAST_DATA.rows.length'),11);assert.equal(evalIn('HANA_DEMO'),true);assert.equal(nodes.has('hana-demo-toggle'),false);assert.doesNotMatch(fs.readFileSync(path.join(__dirname,'tools.js'),'utf8'),/加载测试数据|hana-demo-toggle/);n++;
assert.equal(evalIn('HANA_COLUMNS.length'),66);n++;
assert.throws(()=>ctx.hanaBaseSnapshot(),/明确勾选/);n++;
const snapshot=ctx.hanaBaseSnapshot({allowTest:true});assert.equal(snapshot.test_data,true);assert.equal(snapshot.simulation,false);assert.equal(snapshot.rows.length,11);assert.equal(snapshot.columns.length,66);assert.equal(snapshot.skipped.length,0);assert.equal(snapshot.columns[0].label,'参考键值');assert.equal(snapshot.rows[0][0],'1000012026');const belnrAt=snapshot.columns.findIndex(c=>c.name==='BELNR');assert.ok(belnrAt>=0);assert.equal(snapshot.rows[0][belnrAt],'0000100001');n++;
ctx.hanaToggleDemo();assert.equal(evalIn('HANA_DEMO'),false);assert.equal(evalIn('HANA_LAST_DATA'),null);assert.equal(query,1);n++;
console.log(`${n}/${n} SAP test data/snapshot checks passed; no SAP or Feishu writes`);
