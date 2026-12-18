/* Actual Excel worker encoding tests. No real mail/files/cloud I/O. */
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const ctx=vm.createContext({console,TextEncoder,TextDecoder,Uint8Array,ArrayBuffer,DataView,Blob,DecompressionStream,self:{postMessage(){}},importScripts(){}});
vm.runInContext(fs.readFileSync(__dirname+'/../vendor/xlsx.full.min.js','utf8'),ctx);
vm.runInContext(fs.readFileSync(__dirname+'/mail-excel-worker.js','utf8'),ctx);
const x=ctx.XLSX,read=b=>{ctx.bytes=b instanceof ArrayBuffer?b:b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength);return vm.runInContext('readExcel(bytes)',ctx);};
const value=(w)=>JSON.parse(JSON.stringify(x.utils.sheet_to_json(w.Sheets[w.SheetNames[0]],{header:1})));
const expected=[['SN码','需求单号','箱号','数量','MPN','联系人'],['SN001','NPA001','箱1',1,'60GB10001A','张三']];let n=0;
for(const kind of ['xlsx','xls']){let w=x.utils.book_new();x.utils.book_append_sheet(w,x.utils.aoa_to_sheet(expected),'数据');assert.deepEqual(value(read(x.write(w,{bookType:kind,type:'array'}))),expected);n++;}
const text=expected.map(r=>r.join(',')).join('\n');assert.deepEqual(value(read(new TextEncoder().encode(text))),expected);n++;
const gbk=new Uint8Array(ctx.cptable.utils.encode(936,text));assert.deepEqual(value(read(gbk)),expected);n++;
const utf16=new Uint8Array(2+text.length*2);utf16.set([255,254]);const view=new DataView(utf16.buffer);for(let i=0;i<text.length;i++)view.setUint16(2+i*2,text.charCodeAt(i),true);assert.deepEqual(value(read(utf16)),expected);n++;
const html='<html><head><meta charset="gbk"></head><body><table><tr><td>SN码</td><td>需求单号</td></tr><tr><td>SN01</td><td>NPA01</td></tr></table></body></html>';assert.deepEqual(value(read(new Uint8Array(ctx.cptable.utils.encode(936,html)))),[['SN码','需求单号'],['SN01','NPA01']]);n++;
const htmlUtf='<html><head><meta charset="utf-8"></head><body><table><tr><td>箱号</td><td>数量</td></tr><tr><td>箱1</td><td>1</td></tr></table></body></html>';assert.deepEqual(value(read(new TextEncoder().encode(htmlUtf))),[['箱号','数量'],['箱1',1]]);n++;
const book=read(gbk);ctx.sheet=book.Sheets[book.SheetNames[0]];ctx.MLLogistics={flatten:()=>null};ctx.MLLingyun={flatten:()=>null};const data=vm.runInContext('sheetData("测试",sheet,{cells:0,text:0})',ctx);assert.deepEqual(Array.from(data.fields),expected[0]);assert.equal(data.sn,true);assert.equal(data.rows[0].cells.find(c=>c[0]===1)[1],'NPA001');n++;
const malformed=new TextEncoder().encode('<meta charset="unsupported-charset"><table><tr><td>A</td></tr></table>');assert.throws(()=>read(malformed),/编码无法正确读取/);n++;
const source=fs.readFileSync(__dirname+'/mail-cache.js','utf8');const start=source.indexOf('  const EXCEL_PARSE_VERSION=19;'),end=source.indexOf('  const DB =',start);vm.runInContext(source.slice(start,end),ctx);
ctx.old={counts:{excel_files:1},errors:[]};assert.equal(vm.runInContext('validParsedBundle(old)',ctx),false);ctx.good={counts:{excel_files:1},errors:[],excelParseVersion:19};assert.equal(vm.runInContext('validParsedBundle(good)',ctx),true);ctx.body={counts:{excel_files:0},errors:[]};assert.equal(vm.runInContext('validParsedBundle(body)',ctx),true);ctx.bad={counts:{excel_files:1},errors:[{}],excelParseVersion:19};assert.equal(vm.runInContext('validParsedBundle(bad)',ctx),false);n++;
console.log(`${n}/${n} Excel encoding and cache tests passed; real parser, no mail access`);
