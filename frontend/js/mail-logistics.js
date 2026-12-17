/* Shared, pure logistics table rules for inert HTML and Excel workers.
 * Header matching uses semantic keys only; output retains original header text.
 */
(function(scope){
  'use strict';
  const base=['dn','套号','idc','送货单号','地址','联系人','电话'];
  const norm=v=>String(v??'').replace(/\s/g,'');
  const kind=v=>({dn:'DN',idc:'IDC','套号':'套号','送货单号':'送货单号','送货单号编号':'送货单号','发货单号':'送货单号','地址':'地址','收货地址':'地址','送货地址':'地址','姓名':'姓名','联系人':'姓名','收货人':'姓名','收件人':'姓名','收货人姓名':'姓名','联系人姓名':'姓名','电话':'电话','联系电话':'电话','手机':'电话','手机号码':'电话','电话号码':'电话','运单号':'运单号','物流单号':'运单号','快递单号':'运单号','跨越运单号':'运单号','箱数':'箱数','箱数量':'箱数'}[norm(v).toLowerCase()]||'');
  const delivery=v=>kind(v)==='送货单号';
  function unique(values){const list=[...new Set(values.filter(v=>String(v??'').trim()))];return list.length===1?list[0]:'';}
  function addressParts(value){
    const raw=String(value??'');
    const kyMatches=[...raw.matchAll(/(?<![A-Za-z0-9])KY[ \t]*\d+(?![A-Za-z0-9])/gi)];
    const boxMatches=[...raw.matchAll(/(?<!\d)(\d+)\s*箱/g)];
    const phones=[...raw.matchAll(/(?<!\d)1[3-9]\d{9}(?!\d)/g)];
    const phone=unique(phones.map(m=>m[0])),ky=unique(kyMatches.map(m=>m[0])),boxes=unique(boxMatches.map(m=>m[1]));
    let contact='',contactSpan=null;
    // The name may be wrapped across lines, e.g. 张立\n明. Match before the phone,
    // not arbitrary Chinese words in an address; unresolved cases stay in the address.
    if(phone&&phones.length===1){
      const before=raw.slice(0,phones[0].index);
      const labelled=before.match(/(?:联系人|收货人|收件人|姓名)\s*[:：]\s*([\p{Script=Han}·](?:[ \t\r\n]*[\p{Script=Han}·]){1,11})\s*$/u);
      const plain=before.match(/(?:^|[\s，,；;])([\p{Script=Han}]{1,4}(?:[ \t]*\r?\n[ \t]*[\p{Script=Han}]{1,3})?)\s*$/u);
      const m=labelled||plain,name=m?norm(m[1]):'';
      if(name&&(labelled||name.length>=2&&name.length<=4&&!/(?:省|市|区|县|路|街|巷|楼|栋|号|室|中心|园区|机房|大道|地址)$/.test(name))){
        contact=name;contactSpan=[m.index,m.index+m[0].length];
      }
    }
    const spans=[];
    if(contactSpan)spans.push(contactSpan);
    if(phone)for(const m of phones)spans.push([m.index,m.index+m[0].length]);
    if(ky)for(const m of kyMatches)spans.push([m.index,m.index+m[0].length]);
    if(boxes)for(const m of boxMatches)spans.push([m.index,m.index+m[0].length]);
    spans.sort((a,b)=>a[0]-b[0]);let cursor=0,address='';
    for(const [start,end] of spans){if(start>cursor)address+=raw.slice(cursor,start);cursor=Math.max(cursor,end);}
    address+=raw.slice(cursor);
    if(spans.length)address=address.replace(/^[\s，,；;]+|[\s，,；;]+$/g,'');
    return {raw,address,phone,contact,ky,boxes};
  }
  // Same-name duplicate columns are one field. Distinct nonempty values are all
  // retained on separate lines, never dropped or renamed as “field (2)”.
  function prepareTable(table,originalFields=table.fields){
    const originals=new Map();for(const label of originalFields||[])if(!originals.has(norm(label)))originals.set(norm(label),label);
    const originalRoles=new Map();for(const label of originals.values())if(kind(label)&&!originalRoles.has(kind(label)))originalRoles.set(kind(label),label);
    const fields=[],mapping=new Map(),indices=table.fields.map(label=>{
      const role=kind(label),target=!originals.has(norm(label))&&originalRoles.has(role)?originalRoles.get(role):label;
      const key=norm(target);if(!mapping.has(key)){mapping.set(key,fields.length);fields.push(target);}return mapping.get(key);
    });
    const rows=table.rows.map(row=>{const values=fields.map(()=>[]);for(const [col,v] of row.cells){const i=indices[col];if(i===undefined)continue;const text=String(v??'');if(text.trim()&&!values[i].includes(text))values[i].push(text);}return {...row,values:values.map(v=>v.join('\n'))};});
    const columns=role=>fields.flatMap((f,i)=>kind(f)===role?[i]:[]);
    const addresses=columns('地址');
    const details=rows.map(row=>addresses.map(i=>({i,...addressParts(row.values[i])})));
    function add(role,values){if(!values.some(v=>v!==''))return;let col=columns(role)[0];if(col===undefined){col=fields.length;fields.push(role==='姓名'?'联系人':role);for(const row of rows)row.values.push('');}rows.forEach((row,i)=>{if(!row.values[col].trim())row.values[col]=values[i];});}
    add('姓名',details.map(d=>unique(d.map(p=>p.contact))));
    add('电话',details.map(d=>unique(d.map(p=>p.phone))));
    add('运单号',details.map(d=>unique(d.map(p=>p.ky))));
    add('箱数',details.map(d=>unique(d.map(p=>p.boxes))));
    rows.forEach((row,i)=>{
      for(const part of details[i])if(part.address!==part.raw){
        row.address_original=row.address_original||[];
        if(!row.address_original.some(p=>p.field===fields[part.i]))row.address_original.push({field:fields[part.i],value:part.raw});
        row.values[part.i]=part.address;
      }
    });
    return {fields,rows:rows.map(({values,...row})=>({...row,cells:values.map((v,i)=>[i,v])}))};
  }
  function flatten(matrix){
    const populated=[...matrix].sort((a,b)=>a[0]-b[0]).filter(([,cells])=>[...cells.values()].some(v=>String(v??'').trim()));
    if(!populated.length)return null;
    const header=populated.find(([,cells])=>[...cells.values()].some(delivery));
    const cols=[...new Set(populated.flatMap(([,cells])=>[...cells.keys()]))].sort((a,b)=>a-b);
    let fields,records,headerless=false;
    if(header){fields=cols.map(c=>String(header[1].get(c)||'未命名列 '+(c+1)));records=populated.filter(([r,c])=>r>header[0]&&![...c.values()].some(delivery));}
    else {
      if(cols.length<7)return null;
      const candidates=populated.filter(([,c])=>/^\d+$/.test(String(c.get(cols[0])??'').trim())&&/^DSPOXS\d+$/i.test(String(c.get(cols[3])??'').trim())&&/[\p{Script=Han}]/u.test(String(c.get(cols[2])??''))&&(!String(c.get(cols[1])??'').trim()||/^IIV\w+$/i.test(String(c.get(cols[1])).trim())));
      if(!candidates.length)return null;
      headerless=true;fields=cols.map((_,i)=>base[i]||'未命名列 '+(i+1));records=candidates;
    }
    const rows=records.map(([r,c])=>({line:r+1,values:cols.map(col=>String(c.get(col)??''))}));
    if(!rows.length)return null;
    const firstIndex=role=>fields.findIndex(f=>kind(f)===role);
    const address=firstIndex('地址'),contact=firstIndex('姓名'),phone=firstIndex('电话');
    if(headerless){
      const sharedAddress=unique(rows.map(r=>r.values[address]).filter(v=>/[\p{Script=Han}]/u.test(v)&&!/^\s*\d+\s*箱\s*$/.test(v)));
      const sharedContact=unique(rows.map(r=>r.values[contact]).filter(v=>/^[\p{Script=Han}]{2,4}$/u.test(v.trim())));
      const sharedPhone=unique(rows.map(r=>r.values[phone]).filter(v=>/^\s*1[3-9]\d{9}\s*$/.test(v)));
      for(const row of rows){if(!row.values[address].trim())row.values[address]=sharedAddress;if(!/^[\p{Script=Han}]{2,4}$/u.test(row.values[contact].trim()))row.values[contact]=sharedContact;if(!/^\s*1[3-9]\d{9}\s*$/.test(row.values[phone]))row.values[phone]=sharedPhone;}
    }
    const original_fields=headerless?[]:[...fields];
    const prepared=prepareTable({fields,rows:rows.map(r=>({source:0,line:r.line,cells:r.values.map((v,i)=>[i,v])}))});
    return {...prepared,original_fields,headerless};
  }
  // Final logistics view/sync uses only the requested business fields. Original
  // sources and parsed tables remain available for tracing; unrelated modules untouched.
  function resultTable(table,originalFields=table.fields){
    const prepared=prepareTable(table,originalFields);
    const roles=['DN','套号','IDC','送货单号','地址','姓名','电话','运单号','箱数'];
    const fields=[],indices=new Map();
    for(const role of roles){const cols=prepared.fields.flatMap((f,i)=>kind(f)===role?[i]:[]);if(!cols.length)continue;
      const col=fields.length;fields.push(role==='姓名'?'联系人':prepared.fields[cols[0]]);for(const i of cols)indices.set(i,col);
    }
    const rows=prepared.rows.map(row=>{const values=fields.map(()=>[]);for(const [i,value] of row.cells){const col=indices.get(i);if(col===undefined)continue;const text=String(value??'');if(text.trim()&&!values[col].includes(text))values[col].push(text);}return {...row,cells:values.map((v,i)=>[i,v.join('\n')])};});
    return {fields,rows};
  }
  scope.MLLogistics={flatten,deliveryField:delivery,fieldKind:kind,prepareTable,resultTable,addressParts};
})(globalThis);
