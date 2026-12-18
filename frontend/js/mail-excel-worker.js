/* Local fallback for older servers' incorrect ZIP size-unknown rejection. */
importScripts('../vendor/xlsx.full.min.js','mail-logistics.js?v=5','mail-lingyun.js?v=10');
const MAX_EXPANDED=96*1024*1024,MAX_CELLS=500000,MAX_TEXT=24*1024*1024;
function excelInput(bytes){
 const raw=new Uint8Array(bytes);
 // XLSX/XLTX ZIP and XLS compound binary have their own Unicode/codepage
 // records; never decode those bytes as a plain-text document.
 if((raw[0]===0x50&&raw[1]===0x4b)||(raw[0]===0xd0&&raw[1]===0xcf&&raw[2]===0x11&&raw[3]===0xe0)||((raw[0]===9||raw[0]===0)&&[0,2,4,8].includes(raw[1])))return {data:bytes,type:'array'};
 let encoding='';
 if(raw[0]===0xef&&raw[1]===0xbb&&raw[2]===0xbf)encoding='utf-8';
 else if(raw[0]===0xff&&raw[1]===0xfe)encoding='utf-16le';
 else if(raw[0]===0xfe&&raw[1]===0xff)encoding='utf-16be';
 else if(raw.length>=8){
   const pairs=Math.min(128,Math.floor(raw.length/2));let le=0,be=0;
   for(let i=0;i<pairs;i++){if(raw[i*2+1]===0&&raw[i*2]>=9&&raw[i*2]<128)le++;if(raw[i*2]===0&&raw[i*2+1]>=9&&raw[i*2+1]<128)be++;}
   if(le/pairs>.85)encoding='utf-16le';else if(be/pairs>.85)encoding='utf-16be';
 }
 if(!encoding) {
   // Charset declarations are ASCII and can be inspected without misdecoding content.
   const prefix=Array.from(raw.subarray(0,8192),b=>b<128?String.fromCharCode(b):' ').join('');
   const declared=prefix.match(/(?:charset\s*=\s*["']?([A-Za-z0-9_-]+)|<\?xml[^>]*encoding\s*=\s*["']([^"']+))/i);
   encoding=declared?.[1]||declared?.[2]||'';
 }
 let text;
 if(encoding){try{text=new TextDecoder(encoding,{fatal:true}).decode(raw);}catch{throw Error('Excel文本附件声明的编码无法正确读取：'+encoding);}}
 else {try{text=new TextDecoder('utf-8',{fatal:true}).decode(raw);}catch{try{text=new TextDecoder('gb18030',{fatal:true}).decode(raw);}catch{throw Error('Excel文本附件编码无法识别，请另存为UTF-8或标准XLSX后重新发送');}}}
 if(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text))return {data:bytes,type:'array'};
 return {data:text.replace(/^\uFEFF/,''),type:'string'};
}
function readExcel(bytes){
 const input=excelInput(bytes);
 if(typeof cptable!=='undefined'&&typeof XLSX.set_cptable==='function')XLSX.set_cptable(cptable);
 return XLSX.read(input.data,{type:input.type,dense:false,cellFormula:true,cellText:true});
}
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
function deliveryField(s){return String(s).replace(/\s/g,'')==='送货单号';}
function sheetData(name,sheet,budget,business=false){const rows=new Map();
 for(const [ref,cell] of Object.entries(sheet)){if(ref[0]==='!'||!cell||cell.t==='z')continue;const pos=XLSX.utils.decode_cell(ref);const text=cell.w??(cell.v==null?(cell.f?'='+cell.f:''):String(cell.v));if(text==='')continue;
  budget.cells++;budget.text+=new TextEncoder().encode(text).length;if(budget.cells>MAX_CELLS||budget.text>MAX_TEXT)throw Error('Excel数据量超过单次安全范围');
  if(!rows.has(pos.r))rows.set(pos.r,new Map());rows.get(pos.r).set(pos.c,text);
 }const sorted=[...rows].sort((a,b)=>a[0]-b[0]);if(!sorted.length)return null;
 let header=sorted[0][0],sn=false;
 const hasSn=(r,cells)=>[...cells].some(([col,value])=>snField(value)&&sorted.some(([line,values])=>line>r&&values.has(col)&&values.get(col).trim()&&!snField(values.get(col))&&!/^(—|-|n\/a|na|无|不适用)$/i.test(values.get(col).trim())&&!/^[#=]/.test(values.get(col))));
 for(const [r,cells] of sorted.slice(0,20))if(hasSn(r,cells)){header=r;sn=true;break;}
 if(!sn&&sorted[0][1].size===1&&sorted[1]?.[1].size>1&&[...sorted[1][1].values()].every(v=>/\p{L}/u.test(v)&&!/[0-9]/.test(v)))header=sorted[1][0];
 const deliveryRows=new Map([...rows].map(([r,c])=>[r,new Map(c)]));
 for(const merge of sheet['!merges']||[]){const value=rows.get(merge.s.r)?.get(merge.s.c);if(value===undefined)continue;const cells=(merge.e.r-merge.s.r+1)*(merge.e.c-merge.s.c+1);if(!Number.isSafeInteger(cells)||cells<1||cells>MAX_CELLS||merge.e.r<merge.s.r||merge.e.c<merge.s.c)throw Error('Excel合并范围超过安全范围');for(let r=merge.s.r;r<=merge.e.r;r++){if(!deliveryRows.has(r))deliveryRows.set(r,new Map());for(let c=merge.s.c;c<=merge.e.c;c++){if(!deliveryRows.get(r).has(c)){deliveryRows.get(r).set(c,value);if(++budget.cells>MAX_CELLS||(budget.text+=new TextEncoder().encode(value).length)>MAX_TEXT)throw Error('Excel合并格展开超过安全范围');}}}}
 const flat=business?MLLingyun.flatten(deliveryRows):MLLogistics.flatten(deliveryRows);
 if(business)return flat?{name,sn:false,fields:flat.fields,rows:flat.rows,all_fields:flat.fields,all_rows:flat.rows,original_fields:flat.fields,delivery_table:false}:null;
 const deliveryHeader=sorted.find(([,cells])=>[...cells.values()].some(deliveryField))?.[0];
 const cols=[...new Set(sorted.flatMap(([,cells])=>[...cells.keys()]))].sort((a,b)=>a-b),fields=cols.map(col=>rows.get(header).get(col)||'未命名列 '+(col+1));
 const allHeader=deliveryHeader??header;
 return {original_fields:flat?flat.original_fields:cols.map(col=>rows.get(allHeader).get(col)||'未命名列 '+(col+1)),name,sn,fields,delivery_table:!!flat,all_fields:flat?flat.fields:cols.map(col=>rows.get(allHeader).get(col)||'未命名列 '+(col+1)),all_rows:flat?flat.rows:sorted.filter(([r])=>deliveryHeader!==undefined?r>allHeader:r!==allHeader).map(([r,values])=>({source:0,line:r+1,cells:cols.flatMap((col,i)=>values.has(col)?[[i,values.get(col)]]:[])})),rows:sorted.filter(([r])=>r!==header).map(([r,values])=>({source:0,line:r+1,cells:cols.flatMap((col,i)=>values.has(col)?[[i,values.get(col)]]:[])}))};
}
function shippingLookup(book){
 const wanted=['需求单号','CRM合同号','SAP订单号','签单客户名称'],records=[],budget={cells:0,text:0};let tables=0;
 for(const name of book.SheetNames){const sheet=book.Sheets[name],rows=new Map();
  for(const [ref,cell]of Object.entries(sheet)){if(ref[0]==='!'||!cell||cell.t==='z')continue;const p=XLSX.utils.decode_cell(ref),value=String(cell.w??cell.v??'');if(!value)continue;
   if(++budget.cells>MAX_CELLS||(budget.text+=new TextEncoder().encode(value).length)>MAX_TEXT)throw Error('关联Excel数据超过安全范围');
   if(!rows.has(p.r))rows.set(p.r,new Map());rows.get(p.r).set(p.c,value);
  }
  const sorted=[...rows].sort((a,b)=>a[0]-b[0]);let header=null,cols;
  for(const [r,cells]of sorted.slice(0,50)){const candidates=wanted.map(label=>[...cells].filter(([,v])=>String(v).replace(/\s/g,'').toUpperCase()===label.toUpperCase()));if(candidates.every(a=>a.length===1)){header=r;cols=candidates.map(a=>a[0][0]);break;}}
  if(header===null)continue;tables++;
  // Expand merges only in the four used columns, with bounded iteration.
  for(const m of sheet['!merges']||[]){const value=rows.get(m.s.r)?.get(m.s.c);if(value===undefined)continue;const count=m.e.r-m.s.r+1;if(count<1||count>MAX_CELLS)throw Error('关联Excel合并范围无效');
   for(const col of cols.filter(c=>c>=m.s.c&&c<=m.e.c))for(let r=Math.max(header+1,m.s.r);r<=m.e.r;r++){if(++budget.cells>MAX_CELLS)throw Error('关联Excel合并范围过大');if(!rows.has(r))rows.set(r,new Map());if(!rows.get(r).has(col))rows.get(r).set(col,value);}
  }
  for(const [r,cells]of [...rows].sort((a,b)=>a[0]-b[0])){if(r<=header)continue;const key=String(cells.get(cols[0])||'').trim();if(!key||key==='需求单号')continue;records.push({key,values:cols.slice(1).map(c=>String(cells.get(c)||'')),sheet:name,line:r+1});}
 }
 if(!tables)throw Error('未找到同时包含需求单号、CRM合同号、SAP订单号、签单客户名称的表头');
 if(!records.length)throw Error('关联Excel没有有效需求单号数据');
 return {records,tables};
}
self.onmessage=async event=>{try{const {bytes,file,uid,folder,subject,sent_at,business,to,to_addresses,cc,cc_addresses,cc_known}=event.data;
 if(bytes.byteLength>32*1024*1024)throw Error('附件超过32MiB');const raw=new Uint8Array(bytes);if(raw[0]===0x50&&raw[1]===0x4b)await verifyZip(bytes);
 const book=readExcel(bytes);if(event.data.mode==='shipping-lookup'){self.postMessage({success:true,data:shippingLookup(book)});return;}const budget={cells:0,text:0};const sheets=book.SheetNames.map(name=>sheetData(name,book.Sheets[name],budget,business)).filter(Boolean),sn=sheets.some(s=>s.sn);
 const data={matching_mail:0,excel_files:0,parsed_files:1,attachment_count:0,issue_count:0,issues:[],sources:[],sn:{fields:[],rows:[]},shipping:{fields:[],rows:[]},tables:{fields:[],rows:[]},table_match_version:6};
 const table=data[sn?'sn':'shipping'],mapping=new Map();
 for(const sheet of sheets){const seen=new Map(),indices=sheet.fields.map(label=>{const n=(seen.get(label)||0)+1;seen.set(label,n);const key=JSON.stringify([label,n]);if(!mapping.has(key)){mapping.set(key,table.fields.length);table.fields.push(label);}return mapping.get(key);});
  const source=data.sources.length;data.sources.push({file,folder,uid,subject,sent_at,to,to_addresses,cc,cc_addresses,cc_known,sheet:sheet.name,delivery_table:sheet.delivery_table,fields:sheet.all_fields,original_fields:sheet.original_fields});table.rows.push(...sheet.rows.map(r=>({...r,source,cells:r.cells.map(([col,value])=>[indices[col],value])})));
  const all=data.tables,occurrences=new Map();if(!data.all_mapping)data.all_mapping=new Map();const allIndices=sheet.all_fields.map(label=>{const count=(occurrences.get(label)||0)+1;occurrences.set(label,count);const key=JSON.stringify([label,count]);if(!data.all_mapping.has(key)){data.all_mapping.set(key,all.fields.length);all.fields.push(label);}return data.all_mapping.get(key);});all.rows.push(...sheet.all_rows.map(r=>({...r,source,cells:r.cells.map(([col,value])=>[allIndices[col],value])})));
 }delete data.all_mapping;self.postMessage({success:true,data});
 }catch(e){self.postMessage({success:false,message:e.message});}};
