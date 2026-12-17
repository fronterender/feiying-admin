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
  assert.equal(noHeader.table_match_version,2);assert.equal(noHeader.tables.rows.length,3);
  assert.equal(value(noHeader,noHeader.tables.rows[0],'DN'),'000001');
  for(const row of noHeader.tables.rows){assert.equal(value(noHeader,row,'联系人'),'陈乙');assert.equal(value(noHeader,row,'电话'),'13800000001');assert.equal(value(noHeader,row,'地址'),'测试地址 KY400000000001 15箱');}
  assert.equal(value(noHeader,noHeader.tables.rows[2],'套号'),'IIV2');count++;
  const four=await parse([['DN','IDC','送货单号','地址'],['0001','测试DC','DSPOXS001','测试地址 陈乙 13800000001 KY400000000002 5箱'],['0002','测试DC']], [{s:{r:1,c:2},e:{r:2,c:2}},{s:{r:1,c:3},e:{r:2,c:3}}]);
  assert.equal(four.tables.rows.length,2);assert.equal(value(four,four.tables.rows[1],'送货单号'),'DSPOXS001');assert.equal(value(four,four.tables.rows[1],'电话'),'13800000001');assert.equal(value(four,four.tables.rows[1],'箱数'),'5箱');count++;
  const seven=await parse([['DN','套号','IDC','送货单号','地址','联系人','电话','原字段'],['0001','IIV1','DC1','DSPOXS01','测试地址 KY400000000003 8箱','陈乙','13800000001',' 原样 '],['0002','IIV2','DC2','DSPOXS02','其他地址','林甲','13800000002','其他']]);
  assert.equal(seven.tables.rows.length,2);assert.equal(value(seven,seven.tables.rows[0],'原字段'),' 原样 ');assert.equal(value(seven,seven.tables.rows[1],'电话'),'13800000002');count++;
  const unrelated=await parse([['A','B','C','D','E','F','G'],['1','2','3','4','5','6','7']]);assert.equal(unrelated.sources[0].delivery_table,false);count++;
  console.log(`${count} / ${count} Excel worker tests passed (no network, no production data)`);
})().catch(e=>{console.error(e);process.exitCode=1;});
