/* Offline tests for 发货清单总表 matching 跨越物流截图 and waybill metadata enrichment. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
let calls=[];let mode='ok';
const ctx=vm.createContext({
  console,TextEncoder,URLSearchParams,Date,Math,JSON,Map,Set,Array,Object,String,Number,Boolean,RegExp,Promise,setTimeout,clearTimeout,
  document:{getElementById:()=>null,querySelector:()=>null,addEventListener(){},body:{append(){}}},
  localStorage:{getItem:()=>null,setItem(){},removeItem(){}},
  location:{origin:'http://127.0.0.1:8899',search:''},
  window:{addEventListener(){},innerWidth:1000},
  toast:()=>{},
  apiPost:async(url,body)=>{calls.push({url,body});if(mode==='fail')return {success:false,message:'模拟接口失败'};
    const list=(body.waybills||[]).map(w=>({waybillNumber:w,mailingTime:'2026-12-15 10:20:30',receiveDate:w==='KY4001115201407'?'2026-12-17 15:40:00':'',exteriorRouteList:w==='KY4001115201407'?[{routeStep:'签收完毕',uploadDate:'2026-12-17 15:40:00'}]:[{routeStep:'运输途中',uploadDate:'2026-12-16 08:00:00'}]}));
    return {success:true,data:{result:{data:{esWaybill:list}}}};}
});
for(const f of ['mail-logistics.js','mail.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,f),'utf8'),ctx,{filename:f});
const cell=(row,fields,name)=>new Map(row.cells).get(fields.indexOf(name));
const logistics={fields:['DN','套号','IDC','送货单号','地址','运单号'],rows:[
  {source:0,line:2,cells:[[0,'20530494'],[1,'IIV12942'],[2,'梅山DC1号'],[3,' dspoxs2026120600065 '],[4,'地址1'],[5,'KY4001115201407']]},
  {source:0,line:3,cells:[[0,'20530509'],[1,'IIV12959'],[2,'梅山DC1号'],[3,'DSPOXS2026120600069'],[4,'地址2'],[5,'KY4001115201408']]}
]};
const report={sources:[],shipping:{fields:['DN','套号','IDC','送货单号','地址'],rows:[
  {source:0,line:2,cells:[[0,'20530494'],[1,'IIV12942'],[2,'梅山DC1号'],[3,'DSPOXS2026120600065'],[4,'地址1']]},
  {source:0,line:3,cells:[[0,'20530509'],[1,'IIV12959'],[2,'梅山DC1号'],[3,'DSPOXS2026120600069'],[4,'地址2']]},
  {source:0,line:4,cells:[[0,'20530510'],[1,'IIV12960'],[2,'梅山DC1号'],[3,'DSPOXS-NOT-FOUND'],[4,'地址3']]}
]}};
(async()=>{
  let n=0;
  const out=await ctx.mlEnrichShippingWithKy(report,logistics);
  const f=out.report.shipping.fields;
  assert.deepEqual(f,['DN','套号','IDC','送货单号','地址','快递单号','发货日期','收件日期','状态','跨越运单号','跨越发出日期','跨越签收日期']);n++;
  assert.equal(calls.length,1);assert.deepEqual(Array.from(calls[0].body.waybills).sort(),['KY4001115201407','KY4001115201408']);n++;
  assert.equal(cell(out.report.shipping.rows[0],f,'快递单号'),'KY4001115201407');assert.equal(cell(out.report.shipping.rows[0],f,'发货日期'),'2026-12-15');assert.equal(cell(out.report.shipping.rows[0],f,'收件日期'),'2026-12-17');assert.equal(cell(out.report.shipping.rows[0],f,'状态'),'签收完毕');n++;
  assert.equal(cell(out.report.shipping.rows[1],f,'快递单号'),'KY4001115201408');assert.equal(cell(out.report.shipping.rows[1],f,'收件日期'),'');assert.equal(cell(out.report.shipping.rows[1],f,'状态'),'运输途中');n++;
  assert.equal(cell(out.report.shipping.rows[2],f,'快递单号'),'');assert.equal(cell(out.report.shipping.rows[2],f,'状态'),'');n++;
  assert.equal(out.stats.matched,2);assert.equal(out.stats.queried,2);assert.equal(out.stats.logisticsAvailable,true);n++;
  const again=await ctx.mlEnrichShippingWithKy(out.report,logistics);assert.equal(again.report.shipping.fields.length,12);assert.equal(cell(again.report.shipping.rows[0],again.report.shipping.fields,'快递单号'),'KY4001115201407');n++;
  calls=[];mode='fail';const failed=await ctx.mlEnrichShippingWithKy(report,logistics);assert.equal(cell(failed.report.shipping.rows[0],failed.report.shipping.fields,'快递单号'),'KY4001115201407');assert.equal(cell(failed.report.shipping.rows[0],failed.report.shipping.fields,'发货日期'),'');assert.ok(failed.stats.error.includes('模拟接口失败'));n++;
  mode='ok';calls=[];const none=await ctx.mlEnrichShippingWithKy(report,null);assert.equal(none.report.shipping.fields.length,12);assert.equal(cell(none.report.shipping.rows[0],none.report.shipping.fields,'快递单号'),'');assert.equal(calls.length,0);assert.equal(none.stats.logisticsAvailable,false);n++;
  const snReport={shipping:{fields:['NPA','LU-PO'],rows:[
    {source:0,line:2,cells:[[0,'REQ-001'],[1,'450001']]},
    {source:0,line:3,cells:[[0,'REQ-002'],[1,'450002']]}
  ]},sn:{fields:['SN码','需求单号'],rows:[
    {source:0,line:2,cells:[[0,'SN001'],[1,'REQ-001']]},
    {source:0,line:3,cells:[[0,'SN002'],[1,'REQ-002']]},
    {source:0,line:4,cells:[[0,'SN003'],[1,'REQ-999']]}
  ]}};
  const poOut=ctx.mlEnrichSnWithShippingPo(snReport);const snf=poOut.report.sn.fields;
  assert.deepEqual(snf,['SN码','需求单号','LU-PO']);n++;
  assert.equal(cell(poOut.report.sn.rows[0],snf,'LU-PO'),'450001');assert.equal(cell(poOut.report.sn.rows[1],snf,'LU-PO'),'450002');assert.equal(cell(poOut.report.sn.rows[2],snf,'LU-PO'),'');n++;
  assert.equal(poOut.stats.matched,2);assert.equal(poOut.stats.total,3);assert.equal(poOut.stats.shippingAvailable,true);n++;
  const poAgain=ctx.mlEnrichSnWithShippingPo(poOut.report);assert.equal(poAgain.report.sn.fields.length,3);assert.equal(cell(poAgain.report.sn.rows[0],poAgain.report.sn.fields,'LU-PO'),'450001');n++;
  const poNone=ctx.mlEnrichSnWithShippingPo({sn:snReport.sn});assert.deepEqual(poNone.report.sn.fields,['SN码','需求单号','LU-PO']);assert.equal(cell(poNone.report.sn.rows[0],poNone.report.sn.fields,'LU-PO'),'');n++;
  const datedSources=[{sent_at:'2026-12-10 15:25',subject:'主题中的旧日期2020-01-01'},{sent_at:'2026-12-11T23:40:00+08:00'}];
  const dated={...logistics,rows:logistics.rows.map((r,i)=>({...r,source:i}))};
  const pickup=ctx.mlEnrichShippingPickup(report,dated,datedSources),pf=pickup.report.shipping.fields;
  assert.equal(cell(pickup.report.shipping.rows[0],pf,'提货日期'),'2026-12-10');assert.equal(cell(pickup.report.shipping.rows[1],pf,'提货日期'),'2026-12-11');assert.equal(cell(pickup.report.shipping.rows[2],pf,'提货日期'),'');assert.equal(pickup.stats.matched,2);n++;
  const repeated=ctx.mlEnrichShippingPickup(pickup.report,dated,datedSources);assert.equal(repeated.report.shipping.fields.filter(f=>f==='提货日期').length,1);assert.equal(repeated.report.shipping.rows.length,3);n++;
  for(const [raw,date]of [['2026-12-10 15:25','2026-12-10'],['2026-12-10T00:05:00+08:00','2026-12-10'],['2026-02-30 12:00',''],['无日期',''],['2026-12-10','2026-12-10']]){assert.equal(ctx.mlShippingPickupDate(raw),date);n++;}
  const conflict={...dated,rows:[dated.rows[0],{...dated.rows[0],source:1}]},bad=ctx.mlEnrichShippingPickup(report,conflict,datedSources);assert.equal(cell(bad.report.shipping.rows[0],bad.report.shipping.fields,'提货日期'),'');assert.equal(bad.stats.conflict,1);n++;
  const emptyPickup=ctx.mlEnrichShippingPickup(pickup.report,null,[]);assert.equal(cell(emptyPickup.report.shipping.rows[0],emptyPickup.report.shipping.fields,'提货日期'),'');n++;
  const sameDate=ctx.mlEnrichShippingPickup(report,conflict,[datedSources[0],{sent_at:'2026-12-10 17:00'}]);assert.equal(cell(sameDate.report.shipping.rows[0],sameDate.report.shipping.fields,'提货日期'),'2026-12-10');n++;
  const exportReport={...pickup.report,sources:[]};assert.ok(ctx.mlPanelExcelData(exportReport,'shipping').headers.includes('提货日期'));assert.ok(ctx.mlBaseSnapshot(exportReport,'shipping','发货清单总表',false).columns.some(c=>c.label==='提货日期'));n++;
  const wrong={shipping:{fields:['送货单号','快递单号','跨越运单号','运单号'],rows:[{cells:[[0,'D1'],[1,'19650277'],[2,'19650277'],[3,'19650277']]}]}},correct={fields:['送货单号','运单号','DN'],rows:[{cells:[[0,'D1'],[1,'KY123456'],[2,'19650277']]}]};
  const fixed=await ctx.mlEnrichShippingWithKy(wrong,correct);assert.equal(cell(fixed.report.shipping.rows[0],fixed.report.shipping.fields,'跨越运单号'),'KY123456');assert.equal(cell(fixed.report.shipping.rows[0],fixed.report.shipping.fields,'快递单号'),'KY123456');n++;
  const otherCells={fields:['送货单号','DN','电话'],rows:[{cells:[[0,'D1'],[1,'19650277'],[2,'13900139000']]}]};calls=[];const noFallback=await ctx.mlEnrichShippingWithKy(wrong,otherCells);assert.equal(cell(noFallback.report.shipping.rows[0],noFallback.report.shipping.fields,'跨越运单号'),'');assert.equal(calls.length,0);n++;
  const duplicate={fields:['送货单号','运单号'],rows:[{cells:[[0,'D1'],[1,'KY111']]},{cells:[[0,'D1'],[1,'KY222']]}]};calls=[];const duplicateOut=await ctx.mlEnrichShippingWithKy(wrong,duplicate);assert.equal(duplicateOut.stats.conflict,1);assert.equal(cell(duplicateOut.report.shipping.rows[0],duplicateOut.report.shipping.fields,'跨越运单号'),'');assert.equal(calls.length,0);n++;
  const same={...duplicate,rows:[duplicate.rows[0],duplicate.rows[0]]};const sameOut=await ctx.mlEnrichShippingWithKy(wrong,same);assert.equal(cell(sameOut.report.shipping.rows[0],sameOut.report.shipping.fields,'跨越运单号'),'KY111');n++;
  const indexed=ctx.mlEnrichShippingWithLookup(fixed.report,null).report;assert.equal(cell(indexed.shipping.rows[0],indexed.shipping.fields,'跨越运单号'),'KY123456');n++;
  calls=[];await ctx.mlKyQueryWaybills(Array.from({length:45},(_,i)=>'KY'+(1000+i)));assert.deepEqual(calls.map(c=>c.body.waybills.length),[20,20,5]);n++;
  console.log(`${n}/${n} 发货清单跨越关联、提货日期与信息回填测试通过；无真实接口或文件写入`);
})().catch(e=>{console.error(e);process.exitCode=1;});
