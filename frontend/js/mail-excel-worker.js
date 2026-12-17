/* Local fallback for older servers' incorrect ZIP size-unknown rejection. */
importScripts('../vendor/xlsx.full.min.js');
const MAX_EXPANDED=96*1024*1024,MAX_CELLS=500000,MAX_TEXT=24*1024*1024;
async function verifyZip(bytes){
 const view=new DataView(bytes),u8=new Uint8Array(bytes);if(view.byteLength<22||view.getUint32(0,true)!==0x04034b50)throw Error('文件不是有效的Excel压缩包');
 let end=-1;for(let i=view.byteLength-22;i>=Math.max(0,view.byteLength-65557);i--)if(view.getUint32(i,true)===0x06054b50){end=i;break;}
 if(end<0)throw Error('Excel压缩包目录损坏');const count=view.getUint16(end+10,true);if(count>10000)throw Error('Excel压缩成员过多');let p=view.getUint32(end+16,true),total=0;
 for(let i=0;i<count;i++){
  if(p+46>view.byteLength||view.getUint32(p,true)!==0x02014b50)throw Error('Excel压缩目录损坏');
  const flags=view.getUint16(p+8,true),method=view.getUint16(p+10,true),compressed=view.getUint32(p+20,true),size=view.getUint32(p+24,true),offset=view.getUint32(p+42,true);
  if(flags&1)throw Error('暂不支持加密Excel');if(total+size>MAX_EXPANDED)throw Error('Excel实际解压内容超过96MiB');
  if(offset+30>view.byteLength||view.getUint32(offset,true)!==0x04034b50)throw Error('Excel压缩成员损坏');
  const start=offset+30+view.getUint16(offset+26,true)+view.getUint16(offset+28,true);if(start+compressed>view.byteLength)throw Error('Excel附件不完整');
  let actual=0;
  if(method===0)actual=compressed;
  else if(method===8){const stream=new Blob([u8.subarray(start,start+compressed)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));const reader=stream.getReader();
   while(true){const part=await reader.read();if(part.done)break;actual+=part.value.length;if(total+actual>MAX_EXPANDED){await reader.cancel();throw Error('Excel实际解压内容超过96MiB');}}
  }else throw Error('不支持的Excel压缩方式');
  if(actual!==size)throw Error('Excel压缩成员大小不一致');total+=actual;p+=46+view.getUint16(p+28,true)+view.getUint16(p+30,true)+view.getUint16(p+32,true);
 }return total;
}
function snField(s){const key=String(s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');return /^(sn|sn码|sn号|sn编码|sn序列号|snno|sncode|snnumber|序列号|产品序列号|设备序列号|机器序列号|整机序列号|产品sn|设备sn|机器sn|整机sn|serial|serialno|serialnum|serialnumber|序列号sn|序列号serialnumber)$/.test(key);}
function sheetData(name,sheet,budget){const rows=new Map();
 for(const [ref,cell] of Object.entries(sheet)){if(ref[0]==='!'||!cell||cell.t==='z')continue;const pos=XLSX.utils.decode_cell(ref);const text=cell.w??(cell.v==null?(cell.f?'='+cell.f:''):String(cell.v));if(text==='')continue;
  budget.cells++;budget.text+=new TextEncoder().encode(text).length;if(budget.cells>MAX_CELLS||budget.text>MAX_TEXT)throw Error('Excel数据量超过单次安全范围');
  if(!rows.has(pos.r))rows.set(pos.r,new Map());rows.get(pos.r).set(pos.c,text);
 }const sorted=[...rows].sort((a,b)=>a[0]-b[0]);if(!sorted.length)return null;
 let header=sorted[0][0],sn=false;
 const hasSn=(r,cells)=>[...cells].some(([col,value])=>snField(value)&&sorted.some(([line,values])=>line>r&&values.has(col)&&values.get(col).trim()&&!snField(values.get(col))&&!/^(—|-|n\/a|na|无|不适用)$/i.test(values.get(col).trim())&&!/^[#=]/.test(values.get(col))));
 for(const [r,cells] of sorted.slice(0,20))if(hasSn(r,cells)){header=r;sn=true;break;}
 if(!sn&&sorted[0][1].size===1&&sorted[1]?.[1].size>1&&[...sorted[1][1].values()].every(v=>/\p{L}/u.test(v)&&!/[0-9]/.test(v)))header=sorted[1][0];
 const cols=[...new Set(sorted.flatMap(([,cells])=>[...cells.keys()]))].sort((a,b)=>a-b),fields=cols.map(col=>rows.get(header).get(col)||'未命名列 '+(col+1));
 return {name,sn,fields,rows:sorted.filter(([r])=>r!==header).map(([r,values])=>({source:0,line:r+1,cells:cols.flatMap((col,i)=>values.has(col)?[[i,values.get(col)]]:[])}))};
}
self.onmessage=async event=>{try{const {bytes,file,uid,folder,subject,sent_at}=event.data;
 if(bytes.byteLength>32*1024*1024)throw Error('附件超过32MiB');const raw=new Uint8Array(bytes);if(raw[0]===0x50&&raw[1]===0x4b)await verifyZip(bytes);
 const book=XLSX.read(bytes,{type:'array',dense:false,cellFormula:true,cellText:true});const budget={cells:0,text:0};const sheets=book.SheetNames.map(name=>sheetData(name,book.Sheets[name],budget)).filter(Boolean),sn=sheets.some(s=>s.sn);
 const data={matching_mail:0,excel_files:0,parsed_files:1,attachment_count:0,issue_count:0,issues:[],sources:[],sn:{fields:[],rows:[]},shipping:{fields:[],rows:[]}};
 const table=data[sn?'sn':'shipping'],mapping=new Map();
 for(const sheet of sheets){const seen=new Map(),indices=sheet.fields.map(label=>{const n=(seen.get(label)||0)+1;seen.set(label,n);const key=JSON.stringify([label,n]);if(!mapping.has(key)){mapping.set(key,table.fields.length);table.fields.push(label);}return mapping.get(key);});
  const source=data.sources.length;data.sources.push({file,folder,uid,subject,sent_at,sheet:sheet.name});table.rows.push(...sheet.rows.map(r=>({...r,source,cells:r.cells.map(([col,value])=>[indices[col],value])})));
 }self.postMessage({success:true,data});
 }catch(e){self.postMessage({success:false,message:e.message});}};
