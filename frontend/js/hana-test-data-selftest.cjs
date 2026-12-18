// Synthetic SAP data unit tests. No SAP/cloud request or real account state.
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const nodes=new Map();const ctx=vm.createContext({console,document:{getElementById:id=>{if(!nodes.has(id))nodes.set(id,{value:'',textContent:'',innerHTML:'',className:''});return nodes.get(id);}},location:{pathname:'/'},localStorage:{getItem:()=>null},toast:()=>{}});
for(const f of ['tools.js','hana-base-sync.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,f),'utf8'),ctx);
let n=0;const evalIn=s=>vm.runInContext(s,ctx);
const all=evalIn('hanaDemoRows()');assert.equal(all.length,11);assert.ok(all.every(r=>r.SGTXT.startsWith('[测试数据] ')&&r.NAME1.includes('（模拟）')));n++;
assert.equal(new Set(all.map(r=>r.BELNR)).size,11);assert.ok(all.every(r=>r.BELNR.length===10&&r.BUZEI==='001'));n++;
evalIn("HANA_COLUMNS=Object.keys(HANA_ZBSEGAI_ALIASES).map(name=>({name,type:'NVARCHAR'}))");assert.equal(evalIn("hanaDemoQuery('2026-12',100).rows.length"),8);assert.equal(evalIn("hanaDemoQuery('2026-11',100).rows.length"),2);assert.equal(evalIn("hanaDemoQuery('2026-12',3).rows.length"),3);n++;
assert.equal(evalIn("hanaDemoQuery('',100).rows.length"),11);assert.equal(evalIn("hanaDemoQuery('2027-01',100).rows.length"),0);n++;
let query=0;ctx.hanaResetBrowse=()=>evalIn('HANA_LAST_DATA=null;HANA_DEMO=false');ctx.hanaRenderTables=()=>{};ctx.hanaUpdateActions=()=>{};ctx.hanaQueryTable=()=>{query++;evalIn("HANA_LAST_DATA={...hanaDemoQuery(hanaField('hana-month'),100),month:hanaField('hana-month')};HANA_RESULT_MONTH=hanaField('hana-month')");};
ctx.hanaStartDemo();assert.equal(query,1);assert.equal(nodes.get('hana-month').value,'2026-12');assert.equal(evalIn('HANA_LAST_DATA.rows.length'),8);assert.equal(evalIn('HANA_DEMO'),true);assert.equal(nodes.get('hana-demo-toggle').textContent,'清空测试数据');n++;
assert.equal(evalIn('HANA_VISIBLE_FIELDS.get(hanaAliasKey()).size'),12);n++;
assert.throws(()=>ctx.hanaBaseSnapshot(),/明确勾选/);n++;
const snapshot=ctx.hanaBaseSnapshot({allowTest:true});assert.equal(snapshot.test_data,true);assert.equal(snapshot.simulation,false);assert.equal(snapshot.rows.length,8);assert.equal(snapshot.columns.length,12);assert.equal(snapshot.columns[0].label,'会计凭证编号');assert.equal(snapshot.rows[0][0],'0000100004');n++;
nodes.get('hana-month').value='2026-11';assert.throws(()=>ctx.hanaBaseSnapshot({allowTest:true}),/重新查询/);nodes.get('hana-month').value='2026-12';n++;
ctx.hanaToggleDemo();assert.equal(evalIn('HANA_DEMO'),false);assert.equal(evalIn('HANA_LAST_DATA'),null);assert.equal(query,1);n++;
console.log(`${n}/${n} SAP test data/snapshot checks passed; no SAP or Feishu writes`);
