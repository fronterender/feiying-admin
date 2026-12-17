/* Pure Lingyun business rules. No mail/network access or mutation of other tasks. */
(function(scope){
'use strict';
const company='凌云光技术股份有限公司',target='amyliang@tencent.com',labels=['送货人','抄送人','送货机房'];
const norm=v=>String(v??'').replace(/\s/g,'').replace(/[:：]$/,'').toLowerCase();
function role(v){return ({'送货人':0,'抄送人':1,'抄送':1,'cc':1,'送货机房':2,'idc':2})[norm(v)]??-1;}
function addresses(text){return [...String(text??'').matchAll(/[A-Za-z0-9.!#$%&'*+\-/=?^_`{|}~]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?/g)].map(m=>m[0].toLowerCase());}
function contains(text){return addresses(text).includes(target);}
const joined=values=>[...new Set(values.map(v=>String(v??'')).filter(v=>v.trim()))].join('\n');
function textFields(text){const values=[[],[],[]];const lines=String(text??'').split(/\r?\n/);for(const line of lines){const pattern=/(?:^|[\s;；])(?:送货人|抄送人|抄送|送货机房|IDC)\s*[:：]/gi;const matches=[...line.matchAll(pattern)];matches.forEach((m,i)=>{const label=m[0].trim().replace(/\s*[:：]$/,'');const key=role(label);if(key>=0)values[key].push(line.slice(m.index+m[0].length,matches[i+1]?.index??line.length).trim());});}return values.map(joined);}
function flatten(matrix){
const rows=[...matrix].sort((a,b)=>a[0]-b[0]).filter(([,c])=>[...c.values()].some(v=>String(v??'').trim()));if(!rows.length)return null;
let header=null;for(const [r,c] of rows){const mapped=[...c].filter(([,v])=>role(v)>=0);const roles=new Set(mapped.map(([,v])=>role(v)));if(roles.size<2)continue;
const following=rows.filter(([rr])=>rr>r);if(following.some(([,values])=>mapped.filter(([col])=>String(values.get(col)??'').trim()&&role(values.get(col))<0).length>=2)){header=[r,mapped];break;}}
if(header){const result=[];for(const [line,c] of rows.filter(([r])=>r>header[0])){if([...c.values()].filter(v=>role(v)>=0).length>=2)continue;const values=[[],[],[]];for(const [col,label] of header[1])values[role(label)].push(c.get(col));const flat=values.map(joined);if(flat[0]||flat[2])result.push({source:0,line:line+1,cells:flat.map((v,i)=>[i,v])});}if(result.length)return {fields:labels.slice(),rows:result};}
const values=[[],[],[]];for(const [,c] of rows){const cells=[...c].sort((a,b)=>a[0]-b[0]);for(let i=0;i<cells.length;i++){const [col,text]=cells[i],key=role(text);if(key>=0){const next=cells.slice(i+1).find(([cc,v])=>cc>col&&role(v)!==key);if(next&&role(next[1])<0)values[key].push(next[1]);}else{const extracted=textFields(text);extracted.forEach((v,k)=>{if(v)values[k].push(v);});}}}
const flat=values.map(joined);return flat[0]||flat[2]?{fields:labels.slice(),rows:[{source:0,line:rows[0][0]+1,cells:flat.map((v,i)=>[i,v])}]}:null;
}
function classify(records,sources){const yes=[],no=[];for(const record of records){const source=sources[record.source];if(!source||!String(source.subject||'').includes(company))continue;const values=new Map(record.cells);const sender=String(values.get(0)||''),room=String(values.get(2)||'');if(!sender.trim()&&!room.trim())continue;
// Explicit table/body CC takes precedence. Otherwise use the actual parsed Cc header,
// never To/From/body mentions or a substring of another address.
const tableCc=String(values.get(1)||'');const hasTableCc=!!tableCc.trim();const cc=hasTableCc?tableCc:String(source.cc||'');const matches=hasTableCc?contains(cc):Array.isArray(source.cc_addresses)?source.cc_addresses.some(a=>String(a).toLowerCase()===target):contains(cc);
(matches?yes:no).push({...record,cells:[[0,sender],[1,cc],[2,room]]});}
const fields=[...labels.map(f=>f+'（含 '+target+'）'),...labels.map(f=>f+'（不含 '+target+'）')];const rows=[];for(let i=0;i<Math.max(yes.length,no.length);i++){const left=yes[i],right=no[i];rows.push({source:left?.source??right?.source,line:left?.line??right?.line,left_source:left?.source,right_source:right?.source,left_line:left?.line,right_line:right?.line,cells:[...(left?left.cells:[[0,''],[1,''],[2,'']]),...(right?right.cells.map(([col,v])=>[col+3,v]):[[3,''],[4,''],[5,'']])]});}
return {fields,rows,groups:[{name:'抄送人包含 '+target,count:yes.length},{name:'抄送人不包含 '+target,count:no.length}],record_count:yes.length+no.length};
}
scope.MLLingyun={company,target,labels,role,addresses,contains,textFields,flatten,classify};
})(globalThis);
