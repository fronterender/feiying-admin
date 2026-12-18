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
  assert.deepEqual(f,['DN','套号','IDC','送货单号','地址','快递单号','发货日期','收件日期','状态']);n++;
  assert.equal(calls.length,1);assert.deepEqual(Array.from(calls[0].body.waybills).sort(),['KY4001115201407','KY4001115201408']);n++;
  assert.equal(cell(out.report.shipping.rows[0],f,'快递单号'),'KY4001115201407');assert.equal(cell(out.report.shipping.rows[0],f,'发货日期'),'2026-12-15');assert.equal(cell(out.report.shipping.rows[0],f,'收件日期'),'2026-12-17');assert.equal(cell(out.report.shipping.rows[0],f,'状态'),'签收完毕');n++;
  assert.equal(cell(out.report.shipping.rows[1],f,'快递单号'),'KY4001115201408');assert.equal(cell(out.report.shipping.rows[1],f,'收件日期'),'');assert.equal(cell(out.report.shipping.rows[1],f,'状态'),'运输途中');n++;
  assert.equal(cell(out.report.shipping.rows[2],f,'快递单号'),'');assert.equal(cell(out.report.shipping.rows[2],f,'状态'),'');n++;
  assert.equal(out.stats.matched,2);assert.equal(out.stats.queried,2);assert.equal(out.stats.logisticsAvailable,true);n++;
  const again=await ctx.mlEnrichShippingWithKy(out.report,logistics);assert.equal(again.report.shipping.fields.length,9);assert.equal(cell(again.report.shipping.rows[0],again.report.shipping.fields,'快递单号'),'KY4001115201407');n++;
  calls=[];mode='fail';const failed=await ctx.mlEnrichShippingWithKy(report,logistics);assert.equal(cell(failed.report.shipping.rows[0],failed.report.shipping.fields,'快递单号'),'KY4001115201407');assert.equal(cell(failed.report.shipping.rows[0],failed.report.shipping.fields,'发货日期'),'');assert.ok(failed.stats.error.includes('模拟接口失败'));n++;
  mode='ok';calls=[];const none=await ctx.mlEnrichShippingWithKy(report,null);assert.equal(none.report.shipping.fields.length,9);assert.equal(cell(none.report.shipping.rows[0],none.report.shipping.fields,'快递单号'),'');assert.equal(calls.length,0);assert.equal(none.stats.logisticsAvailable,false);n++;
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
  console.log(`${n}/${n} 发货清单跨越快递关联与信息回填测试通过；无真实接口或文件写入`);
})().catch(e=>{console.error(e);process.exitCode=1;});
