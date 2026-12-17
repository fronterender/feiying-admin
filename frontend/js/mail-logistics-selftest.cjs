/* Reproduce the actual Excel worker without network or production mail. */
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const dir=__dirname;
async function parse(rows,merges,file='物流测试.xlsx'){
  let done;const result=new Promise(r=>done=r);
  const context=vm.createContext({TextEncoder,Uint8Array,ArrayBuffer,DataView,Blob,DecompressionStream,console,self:{postMessage:done}});
  context.importScripts=(...files)=>files.forEach(f=>vm.runInContext(fs.readFileSync(path.resolve(dir,f.split('?')[0]),'utf8'),context,{filename:f}));
  vm.runInContext(fs.readFileSync(path.join(dir,'mail-excel-worker.js'),'utf8'),context);
  const sheet=context.XLSX.utils.aoa_to_sheet(rows);sheet['!merges']=merges||[];
  const book=context.XLSX.utils.book_new();context.XLSX.utils.book_append_sheet(book,sheet,'明细');
  const bytes=context.XLSX.write(book,{type:'array',bookType:'xlsx',compression:false});
  await context.self.onmessage({data:{bytes,file,folder:'Root/Child',uid:1,subject:'仅本地测试',sent_at:'2026-01-01'}});
  const reply=await result;assert.equal(reply.success,true,reply.message);return reply.data;
}
const value=(data,row,field)=>new Map(row.cells).get(data.tables.fields.indexOf(field));
(async()=>{
  let count=0;
  const noHeader=await parse([
    ['000001','IIV1','测试机房','DSPOXS0001','','陈乙','13800000001'],
    ['000002','IIV2','测试机房','DSPOXS0002','测试地址 KY400000000001 15箱'],
    ['000003',null,'测试机房','DSPOXS0003']
  ],[{s:{r:1,c:1},e:{r:2,c:1}},{s:{r:1,c:4},e:{r:2,c:6}}],'物流模板.xltx');
  assert.equal(noHeader.table_match_version,6);assert.equal(noHeader.tables.rows.length,3);
  assert.equal(value(noHeader,noHeader.tables.rows[0],'dn'),'000001');
  for(const row of noHeader.tables.rows){assert.equal(value(noHeader,row,'联系人'),'陈乙');assert.equal(value(noHeader,row,'电话'),'13800000001');assert.equal(value(noHeader,row,'地址'),'测试地址');}
  assert.equal(value(noHeader,noHeader.tables.rows[2],'套号'),'IIV2');count++;
  const four=await parse([['DN','IDC','送货单号','地址'],['0001','测试DC','DSPOXS001','测试地址 陈乙 13800000001 KY400000000002 5箱'],['0002','测试DC']], [{s:{r:1,c:2},e:{r:2,c:2}},{s:{r:1,c:3},e:{r:2,c:3}}]);
  assert.equal(four.tables.rows.length,2);assert.equal(value(four,four.tables.rows[1],'送货单号'),'DSPOXS001');assert.equal(value(four,four.tables.rows[1],'电话'),'13800000001');assert.equal(value(four,four.tables.rows[1],'箱数'),'5');assert.equal(value(four,four.tables.rows[1],'地址'),'测试地址');assert.equal(value(four,four.tables.rows[1],'联系人'),'陈乙');assert.equal(value(four,four.tables.rows[1],'运单号'),'KY400000000002');count++;
  const seven=await parse([['DN','套号','IDC','送货单号','地址','联系人','电话','原字段'],['0001','IIV1','DC1','DSPOXS01','测试地址 KY400000000003 8箱','陈乙','13800000001',' 原样 '],['0002','IIV2','DC2','DSPOXS02','其他地址','林甲','13800000002','其他']]);
  assert.equal(seven.tables.rows.length,2);assert.equal(value(seven,seven.tables.rows[0],'原字段'),' 原样 ');assert.equal(value(seven,seven.tables.rows[1],'电话'),'13800000002');count++;
  const unrelated=await parse([['A','B','C','D','E','F','G'],['1','2','3','4','5','6','7']]);assert.equal(unrelated.sources[0].delivery_table,false);count++;
  const wrapped=await parse([['DN','IDC','送货单号','地址'],['0001','测试DC','DSPOXS001','广东省测试市曲江区工业大道b6区万国数据1号楼 张立\n明 13800000001 ky400000000004 12箱']]);
  assert.equal(value(wrapped,wrapped.tables.rows[0],'联系人'),'张立明');assert.equal(value(wrapped,wrapped.tables.rows[0],'地址'),'广东省测试市曲江区工业大道b6区万国数据1号楼');assert.equal(value(wrapped,wrapped.tables.rows[0],'运单号'),'ky400000000004');assert.equal(value(wrapped,wrapped.tables.rows[0],'箱数'),'12');count++;
  const named=await parse([['DN','送货单号','收货地址','收货人','联系电话','物流单号','箱数','备注','备注'],['001','DSPOXS001','测试区数据中心2号楼 陈乙 13800000001 KY400000000005 6箱','','','','','A','B']]);
  assert.equal(value(named,named.tables.rows[0],'收货地址'),'测试区数据中心2号楼');assert.equal(value(named,named.tables.rows[0],'收货人'),'陈乙');assert.equal(value(named,named.tables.rows[0],'联系电话'),'13800000001');assert.equal(value(named,named.tables.rows[0],'物流单号'),'KY400000000005');assert.equal(value(named,named.tables.rows[0],'箱数'),'6');assert.equal(value(named,named.tables.rows[0],'备注'),'A\nB');assert.equal(named.tables.fields.filter(f=>f==='备注').length,1);assert.ok(!named.tables.fields.includes('姓名'));assert.ok(!named.tables.fields.includes('运单号'));assert.ok(!named.tables.fields.includes('地址'));count++;
  const shared=await parse(Array.from({length:12},(_,i)=>i===0?['000'+i,'IIV'+i,'测试机房','DSPOXS000'+(i%3),'','陈乙','13800000001']:['000'+i,'IIV'+i,'测试机房','DSPOXS000'+(i%3),i===1?'15箱\n广东省测试市南海区测试街4号\nKY400000000001 15箱':null]),[{s:{r:1,c:4},e:{r:11,c:6}}]);
  assert.equal(shared.tables.fields.join('|'),'dn|套号|idc|送货单号|地址|联系人|电话|运单号|箱数');assert.equal(shared.tables.rows.length,12);
  for(const row of shared.tables.rows){assert.equal(value(shared,row,'地址'),'广东省测试市南海区测试街4号');assert.equal(value(shared,row,'联系人'),'陈乙');assert.equal(value(shared,row,'电话'),'13800000001');assert.equal(value(shared,row,'运单号'),'KY400000000001');assert.equal(value(shared,row,'箱数'),'15');}assert.equal(value(shared,shared.tables.rows[0],'dn'),'0000');assert.equal(value(shared,shared.tables.rows[3],'送货单号'),'DSPOXS0000');count++;
  const labelled=await parse([['DN','IDC','发货单号','姓名'],['001','测试DC','DSPOXS001','陈乙']]);assert.equal(labelled.tables.fields.join('|'),'DN|IDC|发货单号|姓名');assert.equal(labelled.tables.rows.length,1);count++;
  const context=vm.createContext({});vm.runInContext(fs.readFileSync(path.join(dir,'mail-logistics.js'),'utf8'),context);
  const view=context.MLLogistics.resultTable({fields:['dn','idc','送货单号','姓名','联系人','送货人','机房','未命名列 8','电话','运单号','箱数'],rows:[{source:0,line:1,cells:[[0,'0001'],[1,'保留IDC机房内容'],[2,'DSPOXS001'],[3,'陈乙'],[4,'陈乙'],[5,'不能当联系人'],[6,'隐藏'],[7,'隐藏'],[8,'13800000001'],[9,'KY400000000001'],[10,'15']]}]});assert.equal(view.fields.join('|'),'dn|idc|送货单号|联系人|电话|运单号|箱数');assert.equal(new Map(view.rows[0].cells).get(3),'陈乙');assert.equal(new Map(view.rows[0].cells).get(1),'保留IDC机房内容');count++;
  console.log(`${count} / ${count} Excel worker tests passed (no network, no production data)`);
})().catch(e=>{console.error(e);process.exitCode=1;});
