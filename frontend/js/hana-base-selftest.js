// Deliberately isolated mocks. Unexpected requests fail instead of touching production.
const API_BASE='';let HANA_DEMO=false,HANA_QUERY_BUSY=false,HANA_LAST_DATA={columns:['BELNR','AMOUNT','HIDDEN'],rows:[['0000000001','12.25','secret'],['0000000002','18.20','secret']]},HANA_RESULT_TABLE='ZBSEGAI';
let HANA_COLUMNS=[{name:'BELNR',type:'NVARCHAR'},{name:'AMOUNT',type:'DECIMAL'}];let writes=0,previews=0,offsets=[],tableCalls=[],missingScope=false,authStarts=0,authScopes=[],failStart=false,lastTestPreview=null,slowTables=null,holdExecute=false,releaseExecute=null,execStarted=false,lastToast='';function toast(msg){lastToast=String(msg||'');}
const escapeHtml=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const hanaColumnLabel=n=>({BELNR:'会计凭证编号',AMOUNT:'金额'}[n]||n);
let HANA_TABLE='ZBSEGAI',HANA_SCHEMA='DEMO_SAP',HANA_EDIT_ID='conn-a',queryCalls=0,lastQueryOptions=null;function hanaQueryTable(options={}){queryCalls++;lastQueryOptions=options;HANA_LAST_DATA={columns:['BELNR','AMOUNT','HIDDEN'],rows:[['0000000001','12.25','secret'],['0000000002','18.20','secret']]};HANA_RESULT_TABLE='ZBSEGAI';}
function hanaDetectDateFieldFormat(field){const samples={POSTING_DATE:['2026-12-01','2026-12-15'],CREATED_AT:['2026-12-01 09:30:00','2026-12-01 18:45:30'],AMOUNT:['12.25','18.20'],BELNR:['0000000001']};return Promise.resolve(hanaBaseDetectDateFormat(samples[field]||[]));}
async function credSync(){return true}function credAll(){return [{id:'fixture',appId:'cli_fixture',name:'测试应用（模拟）',kind:'app',hasSecret:true}]}
async function apiGet(url){if(url.startsWith('/api/auth/oauth/result?')){missingScope=false;return {success:true,data:{status:'ok',state:'new-user-state',name:'模拟用户',auto_refresh:true}};}if(!url.startsWith('/api/auth/oauth/session?'))throw Error('Unexpected real request');return {success:true,data:{status:'ok',state:'mockstate',name:url.includes('cli_second')?'第二用户':'模拟用户'}}}
async function apiPost(url,body){if(url!=='/api/auth/oauth/start')throw Error('Mock must not write real user');authStarts++;authScopes=body.scopes;if(failStart)return {success:false,message:'模拟授权窗口失败'};return {success:true,data:{state:'new-user-state',url:'https://accounts.feishu.cn/open-apis/authen/v1/authorize?state=mock'}};}
window.fetch=async(url,options)=>{const body=JSON.parse(options.body),path=String(url).split('/').pop();let data;
 if(path==='discover')throw Error('输入连接模式不应自动读取云盘列表');
 if(path==='tables'){
   tableCalls.push(body.base);
   if(body.base==='slowbase'&&slowTables)await new Promise(resolve=>{slowTables.resolve=resolve});
   if(missingScope)return {ok:true,status:200,json:async()=>({success:false,message:'飞书接口失败 code 99991679 required drive:drive:readonly'})};
   data={items:[{table_id:'tblfixture',name:'账务数据'}],app:{app_token:body.base,name:body.base==='secondbase'?'第二同名表':'模拟SAP同步表'}};
 }
 else if(path==='preview'){previews++;if(body.test_data)lastTestPreview=body;if(body.columns.length!==3||body.rows[0][0]!=='0000000001'||body.rows[0].length!==3)throw Error('Snapshot lost leading zero or columns');data={ready:true,session:'fixture-session',row_count:2,new_fields:2,skipped:[],mappings:[{source:'BELNR',label:'会计凭证编号',target:'会计凭证编号',type:1,action:'match'},{source:'AMOUNT',label:'金额',target:'金额',type:2,action:'create'},{source:'HIDDEN',label:'HIDDEN',target:'HIDDEN',type:1,action:'match'}],sample:[{fields:{会计凭证编号:'0000000001',金额:12.25,HIDDEN:'secret'}}]};}
 else if(path==='execute'){writes++;offsets.push(body.offset);if(holdExecute){holdExecute=false;execStarted=true;await new Promise(resolve=>{releaseExecute=resolve;});}data={synced:body.offset+1,total:2,new_fields:1,done:body.offset===1};}
 else if(path==='history')data=body.session?{item:{context:{base_name:'模拟SAP同步表',table_name:'账务数据'},synced:2,total:2,new_fields:1},events:[{at:1700000000,kind:'started',message:'用户确认开始同步',rows:0,synced:0},{at:1700000001,kind:'batch_completed',message:'本批确认追加2行',rows:2,synced:2}]}:{items:[{session:'historyfixture',created:1700000000,context:{base_name:'模拟SAP同步表',table_name:'账务数据',credential_name:'测试应用'},state:'completed',total:2,synced:2,remaining:0,new_fields:1}],total:1,next_offset:1,has_more:false,unreadable:0};
 else if(path==='note')data={ok:true};
 else throw Error('Unexpected real request '+path);
 return {ok:true,status:200,json:async()=>({success:true,data})};};
async function runHanaBaseSelftest(){
 let pass=0,total=0;function check(name,fn){total++;const li=document.createElement('li');try{if(!fn())throw Error('assertion failed');pass++;li.className='pass';li.textContent='通过 · '+name;}catch(e){li.className='fail';li.textContent='失败 · '+name+'：'+e.message+' · '+(document.querySelector('.hana-base-dialog [data-status]')?.textContent||'');}document.getElementById('results').append(li);}
 const settle=async pred=>{for(let i=0;i<200;i++){if(pred())return;await new Promise(r=>setTimeout(r,10));}throw Error('Test timeout')};
 try{
 check('快照包含全部查询字段并保留编号前导零，未别名字段回退原名',()=>{const s=hanaBaseSnapshot();return s.columns.length===3&&s.rows.length===2&&s.rows[0][0]==='0000000001'&&s.rows[0][1]==='12.25'&&s.rows[0][2]==='secret'&&s.skipped.length===0&&s.columns.find(c=>c.name==='HIDDEN').label==='HIDDEN'});
 const dateCols=[{name:'POSTING_DATE',type:'DATE',label:'过账日期'},{name:'CREATED_AT',type:'TIMESTAMP',label:'创建时间'},{name:'AMOUNT',type:'DECIMAL',label:'金额'}];
 check('过滤字段不限制数据库类型并列出全部映射字段',()=>{const f=hanaBaseDateFields(dateCols);return f.length===3&&f.some(c=>c.name==='AMOUNT')});
 check('根据字段内容识别紧凑字符串日期并生成同格式SQL',()=>{const d=hanaBaseDetectDateFormat(['20261201','20261215']);const w=hanaBaseDateFilterWhere({field:'POSTING_DATE',kind:d.kind,style:d.style,minute:d.minute,start:'2026-12-01',end:'2026-12-31'},[{name:'POSTING_DATE',type:'NVARCHAR'}]);return d.kind==='date'&&d.style==='compact'&&w==='"POSTING_DATE" >= \'20261201\' AND "POSTING_DATE" <= \'20261231\'';});
 check('根据字段内容识别斜杠日期时间并生成同精度SQL',()=>{const d=hanaBaseDetectDateFormat(['2026/12/01 08:30','2026/12/01 18:45']);const w=hanaBaseDateFilterWhere({field:'CREATED_AT',kind:d.kind,style:d.style,minute:d.minute,start:'2026-12-01T08:30',end:'2026-12-01T18:45'},[{name:'CREATED_AT',type:'NVARCHAR'}]);return d.kind==='datetime'&&d.style==='slash'&&d.minute&&w==='"CREATED_AT" >= \'2026/12/01 08:30\' AND "CREATED_AT" <= \'2026/12/01 18:45\'';});
 check('日期过滤生成包含起止日的源表SQL条件',()=>hanaBaseDateFilterWhere({field:'POSTING_DATE',start:'2026-12-01',end:'2026-12-31'},dateCols)==='"POSTING_DATE" >= \'2026-12-01\' AND "POSTING_DATE" <= \'2026-12-31\'');
 check('日期时间过滤转换为秒并生成起止条件',()=>hanaBaseDateFilterWhere({field:'CREATED_AT',start:'2026-12-01T08:30',end:'2026-12-01 18:45:30'},dateCols)==='"CREATED_AT" >= \'2026-12-01 08:30:00\' AND "CREATED_AT" <= \'2026-12-01 18:45:30\'');
 check('日期过滤拒绝缺失结束值和倒置范围',()=>{try{hanaBaseNormalizeDateFilter({field:'POSTING_DATE',start:'2026-12-01',end:''},dateCols);return false;}catch(e){if(!e.message.includes('开始和结束'))return false;}try{hanaBaseNormalizeDateFilter({field:'POSTING_DATE',start:'2026-12-31',end:'2026-12-01'},dateCols);return false;}catch(e){return e.message.includes('不能晚于');}});
 check('同步快照按日期范围过滤并排除空值',()=>{const s=hanaBaseApplyDateFilter({columns:[{name:'POSTING_DATE',label:'过账日期',hana_type:'DATE'}],rows:[['2026-12-01'],['2026-12-15'],['2026-12-31'],[null]]},{field:'POSTING_DATE',start:'2026-12-10',end:'2026-12-31'});return s.rows.length===2&&s.rows[0][0]==='2026-12-15'&&s.rows[1][0]==='2026-12-31'&&s.date_filter.kind==='date';});
 HANA_COLUMNS.push({name:'POSTING_DATE',type:'DATE'},{name:'CREATED_AT',type:'TIMESTAMP'});
 HANA_DEMO=true;check('测试数据无需二次确认，默认同步快照保留数据及标记',()=>{const s=hanaBaseSnapshot();return s.test_data===true&&s.simulation===false&&s.rows.length===2&&s.rows[0][0]==='0000000001'});check('测试快照显式允许参数保持兼容',()=>{const s=hanaBaseSnapshot({allowTest:true});return s.test_data===true&&s.rows.length===2});HANA_DEMO=false;
 check('飞书链接解析不接受外部网站',()=>{try{hanaBaseToken('https://evil.example/base/foo');return false}catch{return hanaBaseToken('https://example.feishu.cn/base/basefixture?table=x')==='basefixture'}});
 localStorage.removeItem('platform.sap.base.target.v1:conn-a');localStorage.removeItem('platform.sap.base.target.v1:conn-b');localStorage.removeItem('platform.sap.base.target.v1:demo');
 await hanaBaseOpen();const d=document.querySelector('.hana-base-dialog'),el=s=>d.querySelector('[data-'+s+']');
 check('弹窗显示凭证下拉和连接输入框，未授权不能写入或检测',()=>el('credential').options.length===2&&!!el('base-input')&&!el('base-trigger')&&!el('base-menu')&&el('base-input').disabled&&el('base-input').placeholder.includes('多维表格链接')&&el('start').disabled&&writes===0);
 check('SAP 直连弹窗不渲染邮件专用“同步”按钮，两条链路隔离',()=>!el('mail-sync'));
 check('日期过滤默认关闭且列出全部映射字段',()=>el('date-filter-field').options.length===5&&el('date-filter-field').value===''&&el('date-filter-start').disabled&&el('date-filter-start-wrap').hidden&&Array.from(el('date-filter-field').options).some(o=>o.value==='AMOUNT'));
 check('弹窗没有临时测试数据且日期过滤只有一行',()=>!d.querySelector('[data-temp-date-filter-demo]')&&d.querySelectorAll('.hb-date-filter-field').length===1);
 check('查询数量已迁移到多维表格弹窗',()=>!!el('query-limit')&&el('query-limit').value==='20000'&&el('query-limit').type==='number');
 el('date-filter-field').value='POSTING_DATE';el('date-filter-field').dispatchEvent(new Event('change',{bubbles:true}));await settle(()=>!el('date-filter-start').disabled);
 check('字段内容为日期时同行显示开始和结束日期选择器',()=>el('date-filter-start').type==='date'&&el('date-filter-end').type==='date'&&!el('date-filter-start-wrap').hidden);
 check('字段下拉与起止时间保持三列同一行',()=>{const row=d.querySelector('.hb-date-filter'),items=[el('date-filter-field'),el('date-filter-start-wrap'),el('date-filter-end-wrap')],tops=items.map(node=>Math.round(node.getBoundingClientRect().top));return getComputedStyle(row).display==='grid'&&getComputedStyle(row).gridTemplateColumns.split(' ').length===3&&new Set(tops).size===1;});
 el('date-filter-start').value='2026-12-01';el('date-filter-start').dispatchEvent(new Event('change',{bubbles:true}));
 check('日期范围不完整时不能开始同步并给出提示',()=>el('start').disabled&&el('status').textContent.includes('开始和结束日期'));
 el('date-filter-end').value='2026-12-31';el('date-filter-end').dispatchEvent(new Event('change',{bubbles:true}));
 el('date-filter-field').value='CREATED_AT';el('date-filter-field').dispatchEvent(new Event('change',{bubbles:true}));await settle(()=>!el('date-filter-start').disabled);
 check('字段内容为日期时间时切换为带日期的时间选择器',()=>el('date-filter-start').type==='datetime-local'&&el('date-filter-end').type==='datetime-local');
 el('date-filter-field').value='AMOUNT';el('date-filter-field').dispatchEvent(new Event('change',{bubbles:true}));await settle(()=>el('status').textContent.includes('不能按日期过滤'));
 check('非日期内容不允许按日期过滤',()=>el('date-filter-start').disabled&&el('date-filter-start-wrap').hidden&&el('start').disabled);
 el('date-filter-field').value='';el('date-filter-field').dispatchEvent(new Event('change',{bubbles:true}));
 check('清除日期过滤后隐藏并禁用范围控件',()=>el('date-filter-start').disabled&&el('date-filter-end').disabled&&el('date-filter-start-wrap').hidden&&el('status').textContent==='');
 el('credential').value='fixture';await el('credential').onchange();
 check('已有授权复用后启用连接输入，不自动扫描云盘',()=>tableCalls.length===0&&!el('base-input').disabled&&el('base').value===''&&el('identity').textContent.includes('模拟用户')&&el('auth').hidden&&el('identity').textContent.includes('无需重复授权')&&el('table').innerHTML.includes('先输入并检测'));
 check('连接输入为空时显示输入提示',()=>!el('base-detected').hidden&&el('base-detected').textContent.includes('自动检测名称')&&el('table').disabled);
 el('base-input').value='https://evil.example/base/foo';el('base-input').dispatchEvent(new Event('change',{bubbles:true}));
 check('非法连接不请求后端并提示链接错误',()=>tableCalls.length===0&&el('base').value===''&&el('table').disabled&&el('base-detected').textContent.includes('请输入飞书多维表格链接')&&!!el('base-detected').classList.contains('bad'));
 el('base-input').value='https://example.feishu.cn/base/basefixture?table=tblfixture';el('base-input').dispatchEvent(new Event('input',{bubbles:true}));
 await settle(()=>!el('table').disabled&&el('base').value==='basefixture');
 check('输入连接后自动检测多维表格名称并加载数据表',()=>tableCalls.length===1&&tableCalls[0]==='basefixture'&&el('base').value==='basefixture'&&el('base-detected').textContent.includes('已识别多维表格：模拟SAP同步表')&&el('base-detected').classList.contains('ok')&&!!el('base-detected').querySelector('.hb-base-found-icon svg')&&el('base-detected').querySelector('.hb-base-found-name')?.textContent==='模拟SAP同步表'&&el('table').options.length===2&&el('status').textContent.includes('已检测到多维表格「模拟SAP同步表」')&&writes===0);
 check('多维表格内必须选择目标数据表',()=>el('table').value===''&&el('start').disabled&&!el('base-input').disabled);
 el('table').value='tblfixture';el('table').onchange();await el('preview-button').onclick();
 check('SAP预览仅展示统计与索引提示，不展示字段映射表且不自动写入',()=>previews===1&&writes===0&&!el('start').disabled&&el('preview').textContent.includes('缺少字段')&&!el('preview').querySelector('.hb-map-wrap')&&!el('preview').querySelector('table.hana-grid'));
 check('SAP预览不再展示转换后的前5行样例',()=>!el('preview').textContent.includes('转换后的前5行预览')&&!el('preview').textContent.includes('0000000001')&&!el('preview').textContent.includes('12.25'));
 el('query-limit').value='0';el('query-limit').dispatchEvent(new Event('change',{bubbles:true}));
 check('查询数量必须为正整数且无效时禁止同步',()=>el('start').disabled&&el('status').textContent.includes('查询数量必须是正整数'));
 el('query-limit').value='123';el('query-limit').dispatchEvent(new Event('change',{bubbles:true}));
 await el('start').onclick();check('确认后串行追加并更新进度',()=>writes===2&&JSON.stringify(offsets)==='[0,1]'&&el('status').textContent.includes('同步完成')&&el('status').textContent.includes('2 / 2'));
 check('同步按弹窗查询数量重新读取源表',()=>lastQueryOptions?.queryLimit===123);
 check('结束后禁止重复点击同一同步',()=>el('start').disabled);
 check('弹窗有同步数据和同步历史两个页签',()=>!!el('tab-history')&&el('history-panel').hidden&&!el('sync-panel').hidden);
 await el('tab-history').onclick();
 check('历史仅展示一次同步时间和同步数据量',()=>!el('history-panel').hidden&&el('sync-panel').hidden&&el('history-list').textContent.includes('模拟SAP同步表')&&el('history-list').textContent.includes('已同步 2 / 2 行')&&!el('history-list').textContent.includes('新增字段'));
 await el('history-list').querySelector('button').onclick();
 check('可查看同步事件和每次确认的数据量',()=>el('history-detail').textContent.includes('用户确认开始同步')&&el('history-detail').textContent.includes('本事件 2 行')&&el('history-detail').textContent.includes('累计 2 行'));
 el('tab-sync').onclick();check('切回同步页保留原目标与表单',()=>!el('sync-panel').hidden&&el('history-panel').hidden&&el('table').value==='tblfixture'&&writes===2);
 const beforeClear=tableCalls.length;el('credential').value='';await el('credential').onchange();check('清空凭证清空连接输入和旧目标',()=>tableCalls.length===beforeClear&&el('base-input').disabled&&el('base-input').value===''&&el('base').value===''&&el('table').disabled&&el('base-detected').textContent.includes('请选择应用凭证'));
 el('credential').value='fixture';await el('credential').onchange();
 missingScope=true;el('base-input').value='https://example.feishu.cn/base/missingbase';el('base-input').dispatchEvent(new Event('change',{bubbles:true}));await settle(()=>!el('auth').hidden);
 check('已有授权缺少云盘scope时显示补授权而非反复开通',()=>!el('auth').hidden&&el('auth').textContent==='补充用户授权'&&el('identity').textContent.includes('应用权限已开通时')&&authStarts===0&&el('base').value===''&&el('table').disabled);
 const oldOpen=window.open,oldInterval=window.setInterval;let poll;window.open=()=>({close(){},location:{href:''}});window.setInterval=fn=>{poll=fn;return 123456};
 try{failStart=true;await el('auth').onclick();check('补授权发起失败保留原用户授权和连接输入',()=>authStarts===1&&el('status').textContent.includes('原有用户授权未撤销')&&!el('auth').hidden&&!el('base-input').disabled&&el('base-input').value.includes('missingbase'));
   failStart=false;await el('auth').onclick();
   check('补授权请求包含正确scope且不复用旧缺权会话',()=>authStarts===2&&authScopes.includes('drive:drive:readonly')&&authScopes.includes('offline_access')&&!authScopes.includes('drive:drive.metadata:readonly'));
   if(poll)await poll();await settle(()=>!el('table').disabled&&el('base').value==='missingbase');
   check('补授权成功后按原连接重新检测名称并加载数据表',()=>el('auth').hidden&&!el('base-input').disabled&&el('base').value==='missingbase'&&el('base-detected').textContent.includes('已识别多维表格：模拟SAP同步表')&&el('table').options.length===2&&authStarts===2);
 }finally{window.open=oldOpen;window.setInterval=oldInterval;failStart=false;missingScope=false;}
 const beforeSecond=tableCalls.length;const oldCred=credAll,oldGet=apiGet;
 try{credAll=()=>[...oldCred(),{id:'second',appId:'cli_second',name:'第二凭证',kind:'app',hasSecret:true}];el('credential').add(new Option('第二凭证','second'));slowTables={resolve:null};el('credential').value='fixture';await el('credential').onchange();
   el('base-input').value='slowbase';el('base-input').dispatchEvent(new Event('change',{bubbles:true}));await settle(()=>!!slowTables.resolve);
   check('检测期间输入框禁止编辑并显示检测状态',()=>el('base-input').disabled&&el('base-detected').textContent.includes('正在检测多维表格名称')&&el('status').textContent.includes('正在检测多维表格名称'));
   el('credential').value='second';await el('credential').onchange();slowTables.resolve();slowTables=null;await new Promise(r=>setTimeout(r,50));
   check('快速切换凭证后旧检测请求不污染当前输入和提示',()=>el('identity').textContent.includes('第二用户')&&el('auth').hidden&&el('base-input').value===''&&el('base').value===''&&el('table').disabled&&el('base-detected').textContent.includes('自动检测名称')&&tableCalls.length===beforeSecond+1);
 }finally{credAll=oldCred;apiGet=oldGet;}
 d.close();d.dispatchEvent(new Event('close'));
 const beforeBg=writes;
 localStorage.removeItem('platform.sap.base.target.v1:conn-a');
 await hanaBaseOpen();
 const bgd=document.querySelector('.hana-base-dialog'),be=s=>bgd.querySelector('[data-'+s+']');
 be('credential').value='fixture';await be('credential').onchange();
 be('base-input').value='https://example.feishu.cn/base/basefixture';be('base-input').dispatchEvent(new Event('change',{bubbles:true}));await settle(()=>!be('table').disabled);
 be('table').value='tblfixture';await be('table').onchange();
 check('弹窗只保留立即同步主按钮且目标就绪后可直接点击',()=>be('preview-button').hidden&&be('start').textContent.includes('立即同步')&&!be('start').disabled);
 holdExecute=true;execStarted=false;releaseExecute=null;lastToast='';
 const runPromise=be('start').onclick();
 await settle(()=>!!releaseExecute);
 check('同步进行中关闭按钮仍然可点击',()=>be('close').disabled===false&&be('history-close').disabled===false);
 be('close').click();
 check('同步中关闭立即移除弹窗并提示后台继续',()=>!document.querySelector('.hana-base-dialog')&&lastToast.includes('同步将在后台继续'));
 check('关闭后当前同步请求仍处于后台执行',()=>writes===beforeBg+1&&execStarted);
 await hanaBaseOpen();const pg=document.querySelector('.hana-base-progress');
 check('同步进行中再次点击同步仅显示进度且不开启新同步',()=>!!pg&&pg.querySelector('[data-progress-line]')?.textContent.includes('同步中')&&!pg.querySelector('[data-start]')&&writes===beforeBg+1);
 if(pg)pg.querySelector('[data-progress-close]')?.click();
 releaseExecute();await runPromise;
 check('关闭后同步继续完成全部批次且不丢失进度',()=>writes===beforeBg+2&&JSON.stringify(offsets.slice(-2))==='[0,1]'&&lastToast.includes('后台同步完成')&&lastToast.includes('2 / 2')&&localStorage.getItem('hana-base-selftest-session-v1')===null);
 await hanaBaseOpen();
 const qd=document.querySelector('.hana-base-dialog'),qe=s=>qd.querySelector('[data-'+s+']');
 qe('credential').value='fixture';await qe('credential').onchange();
 qe('base-input').value='https://example.feishu.cn/base/basefixture';qe('base-input').dispatchEvent(new Event('change',{bubbles:true}));await settle(()=>!qe('table').disabled);
 qe('table').value='tblfixture';await qe('table').onchange();
 HANA_LAST_DATA={columns:['OLD'],rows:[['旧数据']]};HANA_RESULT_TABLE='ZBSEGAI';queryCalls=0;const beforeImmediate=writes,previewsBefore=previews;
 await qe('start').onclick();
 check('立即同步始终按查询数量重新读取最新表并直接增量写入，不复用旧查询结果',()=>queryCalls===1&&previews===previewsBefore+1&&writes===beforeImmediate+2&&qe('status').textContent.includes('同步完成')&&qe('preview-button').hidden);
 qd.close();qd.dispatchEvent(new Event('close'));
 HANA_EDIT_ID='conn-a';localStorage.removeItem('platform.sap.base.target.v1:conn-a');localStorage.removeItem('platform.sap.base.target.v1:conn-b');
 await hanaBaseOpen();let cd=document.querySelector('.hana-base-dialog');const ce=s=>cd.querySelector('[data-'+s+']');
 ce('credential').value='fixture';await ce('credential').onchange();
 ce('base-input').value='https://example.feishu.cn/base/basefixture';ce('base-input').dispatchEvent(new Event('change',{bubbles:true}));await settle(()=>!ce('table').disabled);
 ce('table').value='tblfixture';await ce('table').onchange();
 check('SAP同步目标按当前连接缓存凭证、多维表格和数据表',()=>{const v=JSON.parse(localStorage.getItem('platform.sap.base.target.v1:conn-a')||'{}');return v.credential==='fixture'&&v.base==='basefixture'&&v.base_input==='https://example.feishu.cn/base/basefixture'&&v.table==='tblfixture';});
 cd.close();cd.dispatchEvent(new Event('close'));
 await hanaBaseOpen();cd=document.querySelector('.hana-base-dialog');const rd=s=>cd.querySelector('[data-'+s+']');
 await settle(()=>rd('credential').value==='fixture'&&rd('table').options.length===2&&rd('base').value==='basefixture');
 check('重新打开弹窗默认填充当前连接历史凭证、多维表格和数据表',()=>rd('credential').value==='fixture'&&rd('base-input').value==='https://example.feishu.cn/base/basefixture'&&rd('base').value==='basefixture'&&rd('table').value==='tblfixture'&&!rd('start').disabled);
 cd.close();cd.dispatchEvent(new Event('close'));
 HANA_EDIT_ID='conn-b';await hanaBaseOpen();cd=document.querySelector('.hana-base-dialog');const ob=s=>cd.querySelector('[data-'+s+']');await new Promise(r=>setTimeout(r,50));
 check('不同连接不使用其他连接的历史目标',()=>ob('credential').value===''&&ob('base-input').value===''&&ob('base').value===''&&ob('table').disabled);
 cd.close();cd.dispatchEvent(new Event('close'));HANA_EDIT_ID='conn-a';
 localStorage.removeItem('platform.sap.base.target.v1:demo');
 HANA_DEMO=true;await hanaBaseOpen();const testDialog=document.querySelector('.hana-base-dialog'),te=s=>testDialog.querySelector('[data-'+s+']');const oldWrites=writes;te('credential').value='fixture';await te('credential').onchange();te('base-input').value='https://example.feishu.cn/base/basefixture';te('base-input').dispatchEvent(new Event('change',{bubbles:true}));await settle(()=>!te('table').disabled);te('table').value='tblfixture';await te('table').onchange();await te('preview-button').onclick();check('测试弹窗已移除确认复选框并可无需二次确认预览',()=>!te('test-consent')&&!te('allow-test')&&!te('start').disabled&&writes===oldWrites&&te('preview').textContent.includes('本次 2 行')&&lastTestPreview?.test_data===true&&lastTestPreview?.context?.source.includes('[测试数据]'));
 await te('start').onclick();check('测试数据默认直接追加到多维表格',()=>writes===oldWrites+2&&te('status').textContent.includes('同步完成')&&te('status').textContent.includes('2 / 2'));testDialog.close();HANA_DEMO=false;
 document.getElementById('summary').textContent=pass+' / '+total+' 项通过';
 }catch(e){document.getElementById('summary').textContent='自测未完成：'+e.message;}
}
