// Offline selftest for SAP field mapping: current connection + current table isolation and localStorage persistence.
(async function runHanaMappingSelftest(){
  let pass=0,total=0;
  function check(name,fn){total++;const li=document.createElement('li');try{if(!fn())throw Error('assertion failed');pass++;li.className='pass';li.textContent='通过 · '+name;}catch(e){li.className='fail';li.textContent='失败 · '+name+'：'+e.message;}document.getElementById('results').append(li);}
  const tick=()=>new Promise(r=>setTimeout(r,20));
  const waitClosed=async()=>{for(let i=0;i<100;i++){if(!document.querySelector('.hana-alias-dialog'))return;await new Promise(r=>setTimeout(r,10));}throw Error('dialog did not close');};
  const setField=(id,v)=>{const el=document.getElementById(id);if(el)el.value=v;};
  function setContext(connId,connName,host,schema,table,cols){
    HANA_DEMO=false;HANA_CONNS=[{id:connId,name:connName,host,port:30015,user:'USER'}];HANA_EDIT_ID=connId;
    setField('hana-host',host);setField('hana-port','30015');setField('hana-user','USER');setField('hana-pwd','secret');setField('hana-tls','off');
    HANA_SCHEMA=schema;HANA_TABLE=table;HANA_COLUMNS=cols.map(name=>({name,type:'NVARCHAR'}));HANA_LAST_DATA=null;HANA_RESULT_TABLE=table;
    document.getElementById('hana-schema').value=schema;
  }
  const open=()=>{hanaFieldMapping();return document.querySelector('.hana-alias-dialog');};
  const inputFor=(d,n)=>d.querySelector('input[data-name="'+n+'"]');
  const setInput=(d,n,v)=>{const i=inputFor(d,n);i.value=v;i.dispatchEvent(new Event('input',{bubbles:true}));};
  const saveDialog=async d=>{const btn=d.querySelector('button[type="submit"]');btn.click();await waitClosed();return {exists:!!document.querySelector('.hana-alias-dialog'),err:d.querySelector('[data-error]')?.textContent,saved:d.querySelector('[data-saved]')?.textContent,form:!!d.querySelector('form'),btn:!!btn};};
  try{
    try{localStorage.clear();}catch{}
    const cols=['COL1','COL2'];
    const keyA1=()=>JSON.stringify(['hana-field-alias-v1','connA','S1','T1']);
    const keyA2=()=>JSON.stringify(['hana-field-alias-v1','connA','S1','T2']);
    const keyB1=()=>JSON.stringify(['hana-field-alias-v1','connB','S1','T1']);
    const stored=key=>{try{return JSON.parse(localStorage.getItem(key)||'{}');}catch{return{};}};
    setContext('connA','测试连接A','hostA','S1','T1',cols);
    let d=open();
    check('字段映射弹窗标明当前连接、当前模式与当前表',()=>!!d&&d.querySelector('h3').textContent.includes('字段映射 · T1')&&d.textContent.includes('当前连接「测试连接A」')&&d.textContent.includes('模式 S1')&&d.textContent.includes('表 T1')&&d.textContent.includes('不会应用到其他表'));
    check('当前表初始没有保存过别名时输入为空',()=>inputFor(d,'COL1').value===''&&inputFor(d,'COL2').value==='');
    setInput(d,'COL1','编号一');
    check('修改后立即自动保存到当前连接当前表并提示',()=>stored(keyA1()).COL1==='编号一'&&d.querySelector('[data-saved]').textContent.includes('已自动保存到当前连接当前表')&&d.querySelector('[data-saved]').textContent.includes('S1.T1')&&hanaAliases().COL1==='编号一');
    const info=await saveDialog(d);
    check('保存关闭后当前结果区立即使用当前表别名且弹窗已移除',()=>{if(!document.querySelector('.hana-alias-dialog')&&document.getElementById('hana-result').textContent.includes('编号一')&&hanaColumnLabel('COL1')==='编号一')return true;throw Error(JSON.stringify({info,result:document.getElementById('hana-result').textContent,label:hanaColumnLabel('COL1'),storage:localStorage.getItem(keyA1())}));});
    setContext('connA','测试连接A','hostA','S1','T2',cols);
    d=open();
    check('同一连接切换到另一张表时不继承其他表别名',()=>inputFor(d,'COL1').value===''&&d.textContent.includes('表 T2'));
    setInput(d,'COL1','编号二');
    await saveDialog(d);
    check('两张表的映射分别保存互不影响',()=>stored(keyA1()).COL1==='编号一'&&stored(keyA2()).COL1==='编号二'&&hanaAliases('T1').COL1==='编号一'&&hanaAliases('T2').COL1==='编号二');
    setContext('connB','测试连接B','hostB','S1','T1',cols);
    d=open();
    check('不同连接的同名模式下同名表不继承其他连接别名',()=>inputFor(d,'COL1').value===''&&d.textContent.includes('当前连接「测试连接B」'));
    setInput(d,'COL1','B编号');
    await saveDialog(d);
    check('不同连接的映射键隔离保存',()=>stored(keyB1()).COL1==='B编号'&&stored(keyA1()).COL1==='编号一'&&hanaAliases().COL1==='B编号'&&hanaAliases('T1').COL1==='B编号');
    setContext('connA','测试连接A','hostA','S1','T1',cols);
    d=open();
    check('切回原连接原表可恢复本地保存的专有映射',()=>inputFor(d,'COL1').value==='编号一'&&inputFor(d,'COL2').value===''&&d.textContent.includes('当前连接「测试连接A」'));
    const before=localStorage.getItem(keyA1());
    setInput(d,'COL1','临时修改');
    check('取消前修改已自动写入当前表',()=>stored(keyA1()).COL1==='临时修改');
    d.querySelector('[data-cancel]').click();await waitClosed();
    check('点击取消恢复打开前该表映射且不影响其他表',()=>localStorage.getItem(keyA1())===before&&hanaAliases().COL1==='编号一'&&stored(keyA2()).COL1==='编号二'&&stored(keyB1()).COL1==='B编号'&&document.getElementById('hana-result').textContent.includes('编号一'));
    const beforeA1=localStorage.getItem(keyA1()),beforeA2=localStorage.getItem(keyA2());
    d=open();
    HANA_TABLE='T2';
    setInput(d,'COL1','泄漏值');
    check('弹窗打开期间连接或表变化时阻止写入其他表并提示',()=>d.querySelector('[data-error]').textContent.includes('当前连接或表已改变')&&localStorage.getItem(keyA1())===beforeA1&&localStorage.getItem(keyA2())===beforeA2);
    HANA_TABLE='T1';d.querySelector('[data-cancel]').click();await waitClosed();
    const indexKeyA1=()=>JSON.stringify(['hana-index-v1','connA','S1','T1']);
    const indexKeyA2=()=>JSON.stringify(['hana-index-v1','connA','S1','T2']);
    const indexBoxes=d=>[...d.querySelectorAll('input[data-index]')];
    const checkIndex=(d,code,on)=>{const box=d.querySelector('input[data-index="'+code+'"]');if(!box)throw Error('缺少索引勾选框 '+code);box.checked=on;box.dispatchEvent(new Event('change',{bubbles:true}));};
    d=open();
    check('字段映射弹窗提供联合索引勾选框且默认未勾选',()=>!!d.querySelector('input[data-index]')&&!indexBoxes(d).some(b=>b.checked)&&d.textContent.includes('联合唯一索引'));
    checkIndex(d,'COL1',true);
    check('勾选索引字段后立即保存为数组到当前连接当前表',()=>{const v=JSON.parse(localStorage.getItem(indexKeyA1())||'null');return Array.isArray(v)&&v[0]==='COL1'&&hanaIndexColumns().includes('COL1')&&hanaIndexColumn()==='COL1'&&d.querySelector('[data-saved]').textContent.includes('已设置索引字段 COL1');});
    await saveDialog(d);
    setContext('connA','测试连接A','hostA','S1','T2',cols);
    d=open();
    check('切换到另一张表时不继承其他表索引勾选',()=>!indexBoxes(d).some(b=>b.checked));
    checkIndex(d,'COL2',true);await saveDialog(d);
    check('不同表的索引设置隔离保存',()=>{const a=JSON.parse(localStorage.getItem(indexKeyA1())||'null'),b=JSON.parse(localStorage.getItem(indexKeyA2())||'null');return a[0]==='COL1'&&b[0]==='COL2';});
    setContext('connA','测试连接A','hostA','S1','T1',cols);
    d=open();
    check('切回原表恢复已勾选索引字段',()=>d.querySelector('input[data-index="COL1"]').checked&&hanaIndexColumn()==='COL1');
    checkIndex(d,'COL2',true);
    check('取消前索引临时修改已自动写入',()=>{const v=JSON.parse(localStorage.getItem(indexKeyA1())||'null');return v.includes('COL1')&&v.includes('COL2');});
    d.querySelector('[data-cancel]').click();await waitClosed();
    check('取消后恢复打开前的索引设置且保留其他表',()=>{const a=JSON.parse(localStorage.getItem(indexKeyA1())||'null'),b=JSON.parse(localStorage.getItem(indexKeyA2())||'null');return a[0]==='COL1'&&b[0]==='COL2'&&hanaIndexColumn()==='COL1';});
    d=open();d.querySelector('[data-reset]').click();await saveDialog(d);
    check('恢复默认映射会同时清除当前表索引设置',()=>localStorage.getItem(indexKeyA1())===null&&hanaIndexColumn()===''&&JSON.parse(localStorage.getItem(indexKeyA2())||'null')[0]==='COL2');
    document.getElementById('summary').textContent=pass+' / '+total+' 项通过';
  }catch(e){document.getElementById('summary').textContent='自测未完成：'+e.message;}
})();
