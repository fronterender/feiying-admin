/* Pure Lingyun business rules. No mail/network access or mutation of other tasks. */
(function(scope){
'use strict';
const company='凌云光技术股份有限公司',keyword='凌云光技术股份有限公',target='amyliang@tencent.com',labels=['收件人','抄送人','送货机房'],resultFields=['收件人','抄送人','主题','送货机房'];
function matchesSubject(subject){return String(subject||'').includes(keyword);}
const norm=v=>String(v??'').replace(/\s/g,'').replace(/[:：]$/,'').toLowerCase();
function role(v){return ({'收件人':0,'收件':0,'to':0,'送货人':0,'抄送人':1,'抄送':1,'cc':1,'送货机房':2,'idc':2,'机房':2,'地址':2,'送货地址':2,'收货地址':2,'交付地址':2,'送达地址':2})[norm(v)]??-1;}
function addresses(text){return [...String(text??'').matchAll(/[A-Za-z0-9.!#$%&'*+\-/=?^_`{|}~]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?/g)].map(m=>m[0].toLowerCase());}
function contains(text){return addresses(text).includes(target);}
const joined=values=>[...new Set(values.map(v=>String(v??'')).filter(v=>v.trim()))].join('\n');
function textFields(text){const values=[[],[],[]];const lines=String(text??'').split(/\r?\n/);for(const line of lines){const pattern=/(?:^|[\s;；])(?:收件人|收件|送货人|抄送人|抄送|送货机房|IDC)\s*[:：]/gi;const matches=[...line.matchAll(pattern)];matches.forEach((m,i)=>{const label=m[0].trim().replace(/\s*[:：]$/,'');const key=role(label);if(key>=0)values[key].push(line.slice(m.index+m[0].length,matches[i+1]?.index??line.length).trim());});}return values.map((v,i)=>i===2?firstRoom(v):joined(v));}
function roomValue(value){const text=String(value??'').trim(),key=norm(text);if(!text||role(text)>=0||/^(送货单号|发货单号|运单号|订单号|单号|dn|套号|套号编码|型号|产品型号|物料|物料描述|数量|箱数|备注|合计|总计|说明|联系人|联系电话|电话|日期|交付日期|送货日期|发件人|主题)$/.test(key)||/^(?:ds[p]?oxs|ky|tn)\d{4,}$/i.test(key)||/^\d+$/.test(key)||addresses(text).length)return '';return text;}
// Each table cell is one candidate (including address line breaks). Do not
// concatenate candidates or split a single address into several room values.
function firstRoom(values){for(const value of values){const room=roomValue(value);if(room)return room;}return '';}
function roomColumns(mapped){const primary=mapped.filter(([,v])=>/^(送货机房|机房|idc)$/.test(norm(v)));const cols=new Set(primary.map(([col])=>col));return cols.size?mapped.filter(([col,v])=>role(v)!==2||cols.has(col)):mapped;}
function flatten(matrix){
// Forwarded envelope tables are metadata, not business tables; nested tables
// are extracted independently by the caller and remain eligible.
const fields=[...matrix.values()].flatMap(c=>[...c.values()].map(norm));
const meta=new Set(fields.filter(v=>/^(发件人|收件人|日期|发送时间|发送日期|主题|from|to|date|sent|subject)$/.test(v)));
if(meta.size>=2&&!fields.some(v=>/^(送货人|送货机房|机房|idc|地址|送货地址|收货地址|交付地址|送达地址|dn|送货单号|发货单号)$/.test(v)))return null;
const rows=[...matrix].sort((a,b)=>a[0]-b[0]).filter(([,c])=>[...c.values()].some(v=>String(v??'').trim()));if(!rows.length)return null;
let header=null;const otherHeader=v=>/^(送货日期|交付日期|日期|发货日期|订单号|型号|产品型号|dn|套号|套号编码|送货单号|发货单号|运单号|数量|箱数|联系人|电话|联系电话|地址|收货地址|备注)$/.test(norm(v));for(const [r,c] of rows){const mapped=roomColumns([...c].filter(([,v])=>role(v)>=0));const roles=new Set(mapped.map(([,v])=>role(v)));const single=roles.size===1&&(mapped.length===1||roles.has(2))&&[...c.values()].filter(v=>String(v??'').trim()).every(v=>role(v)>=0||otherHeader(v));if(roles.size<2&&!single)continue;
const following=rows.filter(([rr])=>rr>r);if(following.some(([,values])=>mapped.filter(([col])=>String(values.get(col)??'').trim()&&role(values.get(col))<0).length>=(single?1:2))){header=[r,mapped];break;}}
if(header){const result=[];for(const [line,c] of rows.filter(([r])=>r>header[0])){if(header[1].every(([col,label])=>role(c.get(col))===role(label)))continue;const values=[[],[],[]];for(const [col,label] of header[1])values[role(label)].push(c.get(col));const flat=values.map(joined);flat[2]=firstRoom(values[2]);if(flat.some(v=>v.trim()))result.push({source:0,line:line+1,cells:flat.map((v,i)=>[i,v])});}if(result.length)return {fields:labels.slice(),rows:result};return null;}
const values=[[],[],[]];for(const [,c] of rows){const cells=[...c].sort((a,b)=>a[0]-b[0]);for(let i=0;i<cells.length;i++){const [col,text]=cells[i],key=role(text);if(key>=0){const next=cells[i+1];if(next&&next[0]===col+1&&role(next[1])<0){const value=key===2?roomValue(next[1]):next[1];if(value)values[key].push(value);}}else{const extracted=textFields(text);extracted.forEach((v,k)=>{if(v)values[k].push(v);});}}}
const flat=values.map(joined);flat[2]=firstRoom(values[2]);return flat.some(v=>v.trim())?{fields:labels.slice(),rows:[{source:0,line:rows[0][0]+1,cells:flat.map((v,i)=>[i,v])}]}:null;
}
function emailText(value){return [...new Set(addresses(value))].join('; ');}
function classify(records,sources){
const byMail=new Map();let rawCount=0;
for(const record of records){const source=sources[record.source];if(!source||!matchesSubject(source.subject))continue;
const values=new Map(record.cells),identified=!!source.folder&&Number.isSafeInteger(source.uid)&&source.uid>0;
// Never merge different mails just because they have the same title or room.
const key=identified?JSON.stringify([source.folder,source.uid]):'source:'+record.source;
let mail=byMail.get(key);if(!mail){mail={source:record.source,sources:[],line:record.line,folder:source.folder||'',uid:source.uid,subject:String(source.subject||''),to:[],cc:[],rooms:[],rows:0,headerTo:false,headerCc:false};byMail.set(key,mail);}
mail.sources.push(record.source);mail.rows++;rawCount++;
const toKnown=Array.isArray(source.to_addresses)||typeof source.to==='string',ccKnown=Array.isArray(source.cc_addresses)||typeof source.cc==='string';
if(toKnown){if(!mail.headerTo)mail.to=[];mail.headerTo=true;mail.to.push(Array.isArray(source.to_addresses)?source.to_addresses.join('; '):source.to);}else if(!mail.headerTo)mail.to.push(values.get(0)||'');
if(ccKnown){if(!mail.headerCc)mail.cc=[];mail.headerCc=true;mail.cc.push(Array.isArray(source.cc_addresses)?source.cc_addresses.join('; '):source.cc);}else if(!mail.headerCc)mail.cc.push(values.get(1)||'');
const room=roomValue(values.get(2));if(room)mail.rooms.push(room);
}
const yes=[],no=[];
for(const mail of byMail.values()){
const recipients=emailText(mail.to.join('; ')),cc=emailText(mail.cc.join('; ')),rooms=firstRoom(mail.rooms);
const group=contains(cc)?'contains':'other';
const row={source:mail.source,sources:[...new Set(mail.sources)],line:mail.line,folder:mail.folder,uid:mail.uid,group,detail_count:mail.rows,cells:[[0,recipients],[1,cc],[2,mail.subject],[3,rooms]]};
(group==='contains'?yes:no).push(row);
}
return {fields:resultFields.slice(),rows:[...yes,...no],raw_count:rawCount,merged_count:rawCount-byMail.size,classified_count:byMail.size,groups:[{key:'contains',name:'抄送人包含 '+target,count:yes.length},{key:'other',name:'无抄送人或不包含 '+target,count:no.length}],record_count:byMail.size};
}

scope.MLLingyun={company,keyword,target,labels,resultFields,matchesSubject,role,addresses,emailText,roomValue,firstRoom,contains,textFields,flatten,classify};
})(globalThis);
