/* Shared, pure logistics table rules for inert HTML and Excel workers. */
(function(scope){
  'use strict';
  const base=['DN','套号','IDC','送货单号','地址','联系人','电话'];
  const norm=v=>String(v??'').replace(/\s/g,'');
  const alias=v=>({dn:'DN',idc:'IDC','套号':'套号','送货单号':'送货单号','送货单号编号':'送货单号','地址':'地址','收货地址':'地址','送货地址':'地址','联系人':'联系人','收货人':'联系人','电话':'电话','联系电话':'电话','手机':'电话'}[norm(v).toLowerCase()]||String(v??''));
  const delivery=v=>alias(v)==='送货单号';
  function unique(values){const list=[...new Set(values.filter(v=>String(v??'').trim()))];return list.length===1?list[0]:'';}
  function addressParts(value){
    const raw=String(value??'');const ky=[...raw.matchAll(/\bKY\d+\b/gi)].map(m=>m[0]);
    const boxes=[...raw.matchAll(/\d+\s*箱/g)].map(m=>m[0]);
    const phones=[...raw.matchAll(/(?<!\d)1[3-9]\d{9}(?!\d)/g)];
    const phone=unique(phones.map(m=>m[0]));let contact='';
    if(phones.length===1){const before=raw.slice(0,phones[0].index);const m=before.match(/(?:联系人\s*[:：]?\s*|[\s，,；;])([\p{Script=Han}]{2,4})\s*$/u);if(m)contact=m[1];}
    // Preserve the original address string; extracted fields supplement, never rewrite it.
    return {raw,phone,contact,ky:unique(ky),boxes:unique(boxes)};
  }
  function flatten(matrix){
    const populated=[...matrix].sort((a,b)=>a[0]-b[0]).filter(([,cells])=>[...cells.values()].some(v=>String(v??'').trim()));
    if(!populated.length)return null;
    const header=populated.find(([,cells])=>[...cells.values()].some(delivery));
    const cols=[...new Set(populated.flatMap(([,cells])=>[...cells.keys()]))].sort((a,b)=>a-b);
    let fields,records,headerless=false;
    if(header){fields=cols.map(c=>alias(header[1].get(c)||'未命名列 '+(c+1)));records=populated.filter(([r,c])=>r>header[0]&&![...c.values()].some(delivery));}
    else {
      // Only the explicit seven-column no-header shipping layout; never classify arbitrary rows.
      if(cols.length<7)return null;
      const candidates=populated.filter(([,c])=>/^\d+$/.test(String(c.get(cols[0])??'').trim())&&/^DSPOXS\d+$/i.test(String(c.get(cols[3])??'').trim())&&/[\p{Script=Han}]/u.test(String(c.get(cols[2])??''))&&(!String(c.get(cols[1])??'').trim()||/^IIV\w+$/i.test(String(c.get(cols[1])).trim())));
      if(!candidates.length)return null;
      headerless=true;fields=cols.map((_,i)=>base[i]||'未命名列 '+(i+1));records=candidates;
    }
    const rows=records.map(([r,c])=>({line:r+1,values:cols.map(col=>String(c.get(col)??''))}));
    if(!rows.length)return null;
    const firstIndex=label=>fields.indexOf(label);
    let address=firstIndex('地址'),contact=firstIndex('联系人'),phone=firstIndex('电话');
    if(headerless){
      const sharedAddress=unique(rows.map(r=>r.values[address]).filter(v=>/[\p{Script=Han}]/u.test(v)&&!/^\s*\d+\s*箱\s*$/.test(v)));
      const sharedContact=unique(rows.map(r=>r.values[contact]).filter(v=>/^[\p{Script=Han}]{2,4}$/u.test(v.trim())));
      const sharedPhone=unique(rows.map(r=>r.values[phone]).filter(v=>/^\s*1[3-9]\d{9}\s*$/.test(v)));
      for(const row of rows){if(!row.values[address].trim())row.values[address]=sharedAddress;if(!/^[\p{Script=Han}]{2,4}$/u.test(row.values[contact].trim()))row.values[contact]=sharedContact;if(!/^\s*1[3-9]\d{9}\s*$/.test(row.values[phone]))row.values[phone]=sharedPhone;}
    }
    const details=address>=0?rows.map(r=>addressParts(r.values[address])):[];
    function add(label,values){if(!values.some(v=>v!==''))return;let col=firstIndex(label);if(col<0){col=fields.length;fields.push(label);for(const row of rows)row.values.push('');}rows.forEach((row,i)=>{if(!row.values[col].trim())row.values[col]=values[i];});}
    if(details.length){add('联系人',details.map(d=>d.contact));add('电话',details.map(d=>d.phone));add('物流单号',details.map(d=>d.ky));add('箱数',details.map(d=>d.boxes));}
    return {fields,rows:rows.map(r=>({source:0,line:r.line,cells:r.values.map((v,i)=>[i,v])})),headerless};
  }
  scope.MLLogistics={flatten,deliveryField:delivery,alias,addressParts};
})(globalThis);
