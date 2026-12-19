/* =========================================================
   MD 邮箱本地邮件缓存
   - 后台只扫描数据收集指定目录；定时/收信更新目录结果，执行仅读取结果
   - 邮件KEY/value逻辑不变，命中后复用成功解析（含不符合条件）结果
   ========================================================= */
(function (scope) {
  'use strict';

  const runtime = () => { try { return typeof ML !== 'undefined' ? ML : null; } catch (e) { return null; } };
  const apiBase = () => { try { return typeof API_BASE === 'string' ? API_BASE : ''; } catch (e) { return ''; } };

  const EXCEL_PARSE_VERSION=19;
  function validParsedBundle(bundle){
    if(!bundle||bundle.errors?.length)return false;
    // Reparse only old Excel-bearing results; keep successful body-only caches.
    return !(Number(bundle.counts?.excel_files)>0)||(bundle.excelParseVersion===EXCEL_PARSE_VERSION);
  }
  const DB = 'platform-mail-cache', VERSION = 'v1';
  const STORE_META = 'meta', STORE_MAILS = 'mails', STORE_INVENTORY = 'inventory', STORE_ATTACHMENT = 'attachments', STORE_KEYLISTS = 'keylists', STORE_PARSED = 'parsed';
  const STORES = [STORE_META, STORE_MAILS, STORE_INVENTORY, STORE_ATTACHMENT, STORE_KEYLISTS, STORE_PARSED];
  const LIST_LIMIT = 200, ATTACHMENT_CONCURRENCY = 6, KEY_CACHE_CONCURRENCY = 4, MAIL_COLLECT_CONCURRENCY = 4;
  const parsedLocks = new Map();
  function withLock(map, lockKey, fn) {
    const previous = map.get(lockKey) || Promise.resolve();
    const current = previous.catch(() => {}).then(fn);
    const guard = current.catch(() => {});
    map.set(lockKey, guard);
    return current.finally(() => { if (map.get(lockKey) === guard) map.delete(lockKey); });
  }
  const withParsedKeyLock = (account, key, fn) => withLock(parsedLocks, parsedKey(account, key), fn);
  const statuses = new Map();
  const logs = new Map(), LOG_LIMIT = 20000, logListeners = new Set();
  let operationSeq=0;
  async function diagnostic(account,label,extra,task){
    const operation='op-'+(++operationSeq),start=Date.now();
    emitLog(account,'开始 · '+label,{...extra,status:'start',operation,phase:'start'});
    const timer=setInterval(()=>emitLog(account,'等待 · '+label+' · 已等待 '+Math.round((Date.now()-start)/1000)+' 秒',{...extra,status:'wait',operation,phase:'wait',elapsed:Date.now()-start}),10000);
    try{const result=await task();emitLog(account,'完成 · '+label+' · 耗时 '+(Date.now()-start)+' ms',{...extra,status:'done',operation,phase:'end',elapsed:Date.now()-start});return result;}
    catch(e){emitLog(account,'失败 · '+label+' · '+(e?.message||String(e))+' · 耗时 '+(Date.now()-start)+' ms',{...extra,status:'error',operation,phase:'end',elapsed:Date.now()-start});throw e;}
    finally{clearInterval(timer);}
  }
  function emitLog(account, message, extra = {}) {
    const key = String(account || '');
    const rec = { at: Date.now(), message: String(message || ''), ...extra };
    const list = logs.get(key) || [];
    list.push(rec);
    if (list.length > LOG_LIMIT) list.splice(0, list.length - LOG_LIMIT);
    logs.set(key, list);
    for (const fn of logListeners) { try { fn(rec, key); } catch (e) {} }
  }
  let dbPromise = null, lastPaintAt = 0;

  const accountKey = account => JSON.stringify([VERSION, String(account || '')]);
  const parsedKey = (account, key) => JSON.stringify([VERSION, String(account || ''), String(key || '')]);
  function mailKeyParts(mail){
    const subject=String(mail?.subject??'').trim();
    const from=String(mail?.from||mail?.from_addr||'').trim();
    // list.date is the decoded Date header (sending time), never INTERNALDATE/received_at.
    const rawTime=String(mail?.sent_at||mail?.date||'').trim(),ms=Date.parse(rawTime);
    const time=rawTime&&Number.isFinite(ms)?new Date(ms).toISOString():rawTime;
    return [subject,from,time];
  }
  function mailKeyOf(mail) {return JSON.stringify(mailKeyParts(mail));}
  function legacyParsedKey(mail){const [subject,from,time]=mailKeyParts(mail);return JSON.stringify([subject,time,from]);}
  function canCacheMail(mail){const [subject,from,time]=mailKeyParts(mail);return !!(subject&&from&&time);}
  async function readParsedMail(db,account,key,mail){
    let value=await dbGet(db,STORE_PARSED,parsedKey(account,key));
    if(!value&&canCacheMail(mail)){
      const old=await dbGet(db,STORE_PARSED,parsedKey(account,legacyParsedKey(mail)));
      if(old&&mailKeyOf(old)===key){value={...old,key};await dbPut(db,STORE_PARSED,parsedKey(account,key),value);}
    }
    return value;
  }
  function keyMailEntry(m) {
    return { uid: m.uid, subject: m.subject || '', date: m.sent_at || m.date || '', from: m.from || m.from_addr || '', key: mailKeyOf(m),
      ...(Array.isArray(m.to_addresses) ? { to_addresses: m.to_addresses } : typeof m.to === 'string' ? { to: m.to } : {}),
      ...(Array.isArray(m.cc_addresses) ? { cc_addresses: m.cc_addresses } : typeof m.cc === 'string' ? { cc: m.cc } : {}) };
  }
  const base64ToBytes = value => {
    const bin = atob(String(value || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };
  const mailKey = (account, folder) => JSON.stringify([VERSION, String(account || ''), String(folder || '')]);
  const inventoryKey = (account, folder, uid) => JSON.stringify([VERSION, String(account || ''), String(folder || ''), Number(uid)]);
  const attachmentKey = (account, folder, uid, index) => JSON.stringify([VERSION, String(account || ''), String(folder || ''), Number(uid), Number(index)]);

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(Error('当前浏览器不支持本地邮件缓存'));
      let req;
      try { req = indexedDB.open(DB, 2); } catch (e) { return reject(e); }
      req.onupgradeneeded = () => {
        for (const name of STORES) if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; reject(req.error || Error('无法打开本地邮件缓存')); };
      req.onblocked = () => { dbPromise = null; reject(Error('本地邮件缓存被其他页面占用，请关闭其他邮箱页面后重试')); };
    });
    dbPromise.catch(() => { dbPromise = null; });
    return dbPromise;
  }

  async function dbGet(db, store, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly'), req = tx.objectStore(store).get(key);
      let settled=false;const finish=(fn,v)=>{if(settled)return;settled=true;clearTimeout(timer);fn(v);};
      const timer=setTimeout(()=>{try{tx.abort();}catch{}finish(reject,Error('读取本地邮件缓存超时（15秒），请检查浏览器存储是否被占用'));},15000);
      req.onsuccess = () => finish(resolve,req.result ?? null);
      req.onerror = () => finish(reject,req.error || Error('读取本地邮件缓存失败'));
      tx.onabort=()=>finish(reject,tx.error||Error('读取本地邮件缓存中止'));
    });
  }

  async function dbPut(db, store, key, value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');let settled=false;
      const finish=(fn,v)=>{if(settled)return;settled=true;clearTimeout(timer);fn(v);};
      const timer=setTimeout(()=>{try{tx.abort();}catch{}finish(reject,Error('保存本地邮件解析缓存超时（15秒），本次未确认保存'));},15000);
      try { tx.objectStore(store).put(value, key); } catch (e) { return finish(reject,e); }
      tx.oncomplete = () => finish(resolve);
      tx.onerror = () => finish(reject,tx.error || Error('写入本地邮件缓存失败'));
      tx.onabort = () => finish(reject,tx.error || Error('写入本地邮件缓存被中止（可能本机存储空间不足）'));
    });
  }

  async function dbDelete(db, store, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      try { tx.objectStore(store).delete(key); } catch (e) { return reject(e); }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || Error('清理本地邮件缓存失败'));
    });
  }

  async function dbKeys(db, store) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly'), req = tx.objectStore(store).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error || Error('读取本地缓存索引失败'));
    });
  }

  const JSON_TIMEOUT_MS = 60000, BLOB_TIMEOUT_MS = 120000;
  async function withTimeout(task, ms, label) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer = 0;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { if (controller) controller.abort(); } catch (e) {}
        reject(Error(label + '请求超时（' + Math.round(ms / 1000) + '秒）'));
      }, ms);
    });
    try { return await Promise.race([task(controller ? controller.signal : undefined), timeout]); }
    finally { clearTimeout(timer); }
  }

  async function responseJson(url, label, timeoutMs = JSON_TIMEOUT_MS) {
    let response = null, payload = null;
    await withTimeout(async signal => {
      response = await fetch(url, { cache: 'no-store', ...(signal ? { signal } : {}) });
      if (response && response.ok === false) return;
      try { payload = await response.json(); } catch (e) { throw Error(label + '返回内容无法解析'); }
    }, timeoutMs, label);
    if (response && response.ok === false) throw Error(label + '失败（HTTP ' + (response.status || '错误') + '）');
    if (!payload || !payload.success) throw Error(payload?.message || (label + '失败'));
    return payload.data;
  }

  async function fetchBlob(url) {
    let response = null, blob = null;
    await withTimeout(async signal => {
      response = await fetch(url, { cache: 'no-store', ...(signal ? { signal } : {}) });
      if (response && response.ok === false) return;
      if (typeof response.blob === 'function') blob = await response.blob();
      else if (typeof response.arrayBuffer === 'function') blob = new Blob([await response.arrayBuffer()]);
      else throw Error('附件响应不完整');
    }, BLOB_TIMEOUT_MS, '附件下载');
    if (response && response.ok === false) {
      let message = '';
      try { message = await response.text(); } catch (e) {}
      throw Error(message || ('附件下载失败（HTTP ' + (response.status || '错误') + '）'));
    }
    return blob;
  }

  function absoluteUrl(path) {
    const base = apiBase();
    return base + path;
  }

  function inferDelimiter(folder) {
    if (folder && typeof folder.delimiter === 'string' && folder.delimiter) return folder.delimiter;
    if (folder && /[/.]/.test(folder.name || '')) return folder.name.includes('/') ? '/' : '.';
    return folder?.delimiter ?? '';
  }

  function resolveRoot(name, display, delimiter) {
    for (const root of display || []) {
      if (name === root || (delimiter && name.startsWith(root + delimiter))) return root;
    }
    return '';
  }

  // Save both node-level parent/children and explicit roots, so the full folder
  // hierarchy can be reconstructed without asking IMAP again.
  function buildFolderTree(input, displayFolders) {
    const display = Array.isArray(displayFolders) ? displayFolders.slice() : [];
    const nodes = new Map();
    for (const raw of input || []) {
      if (!raw || typeof raw.name !== 'string' || !raw.name) continue;
      if (nodes.has(raw.name)) continue;
      const delimiter = inferDelimiter(raw);
      const name = raw.name;
      const root = raw.root || resolveRoot(name, display, delimiter) || '';
      let parent = typeof raw.parent === 'string' ? raw.parent : null;
      if (parent === null || parent === undefined) {
        if (delimiter && name.includes(delimiter)) parent = name.slice(0, name.lastIndexOf(delimiter));
        else parent = '';
      }
      nodes.set(name, {
        name, root, parent, depth: Number.isInteger(raw.depth) ? raw.depth : null,
        delimiter, selectable: raw.selectable !== false,
        role: raw.role || (name.toUpperCase() === 'INBOX' ? 'inbox' : ''),
        count: Number.isInteger(raw.count) ? raw.count : null,
        children: []
      });
    }
    for (const node of nodes.values()) {
      if (node.parent && !nodes.has(node.parent)) node.parent = '';
      if (!node.root) node.root = resolveRoot(node.name, display, node.delimiter) || node.root;
    }
    const depthOf = (node, seen = new Set()) => {
      if (Number.isInteger(node.depth)) return node.depth;
      if (!node.parent || !nodes.has(node.parent) || seen.has(node.name)) return 0;
      seen.add(node.name);
      node.depth = depthOf(nodes.get(node.parent), seen) + 1;
      return node.depth;
    };
    const roots = [];
    for (const node of nodes.values()) {
      depthOf(node);
      if (node.parent && nodes.has(node.parent)) nodes.get(node.parent).children.push(node.name);
      else roots.push(node.name);
    }
    for (const node of nodes.values()) node.children.sort((a, b) => a.localeCompare(b));
    roots.sort((a, b) => a.localeCompare(b));
    const ordered = [...nodes.values()].sort((a, b) => a.name.localeCompare(b.name));
    return {
      roots,
      nodes: ordered,
      hierarchy: ordered.map(n => ({ name: n.name, parent: n.parent || null, depth: n.depth, root: n.root || '', children: n.children.slice() }))
    };
  }

  function folderScope(folders, roots) {
    const all = Array.isArray(folders) ? folders : [];
    const result = new Map();
    for (const root of [...new Set(roots || [])]) {
      const selected = all.find(f => f.name === root);
      if (!selected) throw Error('缓存目录不存在：' + root);
      const delimiter = inferDelimiter(selected);
      const nodes = all.filter(f => f.name === root || (delimiter && f.name.startsWith(root + delimiter)))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const node of nodes) if (!result.has(node.name)) result.set(node.name, node);
    }
    return [...result.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function normalizeSentAt(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(raw)) return raw.slice(0, 16).replace('T', ' ');
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) return raw;
    const d = new Date(ms), p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function mailFingerprint(mail) {
    const attachments = Array.isArray(mail?.attachments) ? mail.attachments.map(a => [a?.name || '', Number(a?.size) || 0, !!a?.inline]) : [];
    return JSON.stringify([mail?.uid, mail?.subject || '', mail?.from || '', mail?.date || '', mail?.to || '', attachments]);
  }

  function statusTime(ms) {
    if (!Number.isFinite(ms)) return '';
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  }

  function emitStatus(account, status, forcePaint = false) {
    statuses.set(String(account || ''), status);
    const now = Date.now();
    if (!forcePaint && now - lastPaintAt < 120) return;
    lastPaintAt = now;
    paintStatus(account);
  }

  function paintStatus(account = runtime()?.active) {
    const el = typeof document !== 'undefined' ? document.getElementById('ml-cache-status') : null;
    if (!el) return;
    const status = statuses.get(String(account || ''));
    if (!status) { el.textContent = ''; el.title = ''; el.classList.remove('warn', 'busy'); return; }
    el.textContent = status.text || '';
    el.title = status.title || status.text || '';
    el.classList.toggle('warn', status.phase === 'partial' || status.phase === 'error');
    el.classList.toggle('busy', status.phase === 'syncing');
  }

  async function fetchAllMails(account, folder) {
    const items = [];
    let offset = 0, total = null, guard = 0;const seenUids=new Set();
    while (true) {
      if (++guard > 100000) throw Error('邮件列表分页过多，已停止');
      const url = absoluteUrl('/api/modules/mail/list?' + new URLSearchParams({ folder, offset: String(offset), limit: String(LIST_LIMIT), q: '' }));
      const data = await diagnostic(account,'读取邮件列表 · '+folder+' · 第 '+guard+' 页（偏移 '+offset+'）',{kind:'list-page',folder,page:guard},()=>responseJson(url,'邮件列表 · '+folder+' · 第 '+guard+' 页'));
      const pageItems = data?.items;
      if (!Array.isArray(pageItems) || typeof data?.has_more !== 'boolean') throw Error('邮件列表或分页信息不完整');
      if (data.has_more && !pageItems.length) throw Error('邮件分页未返回记录');
      let added=0;for(const item of pageItems){if(!Number.isSafeInteger(Number(item.uid))||Number(item.uid)<1)throw Error('邮件列表返回无效UID · '+folder);if(!seenUids.has(Number(item.uid))){seenUids.add(Number(item.uid));items.push(item);added++;}}
      emitLog(account,'邮件列表已读取 · '+folder+' · 第 '+guard+' 页 '+pageItems.length+' 封 · 新邮件 '+added+' 封 · 累计 '+items.length+' 封',{kind:'list-page-result',folder,status:'progress'});
      if(pageItems.length&&!added&&data.has_more)throw Error('邮件列表分页重复，没有前进 · '+folder+' · 偏移 '+offset);
      if (Number.isInteger(data.total)) total = data.total;
      if (!data.has_more) break;
      offset += LIST_LIMIT;
    }
    const unique = [...new Map(items.map(item => [item.uid, item])).values()].sort((a, b) => Number(b.uid) - Number(a.uid));
    return { items: unique, total: total ?? unique.length, updatedAt: Date.now(), error: '' };
  }

  async function runPool(items, limit, worker) {
    let next = 0, firstError = null;
    const count = Math.min(Math.max(1, Number(limit) || 1), items.length);
    const runners = Array.from({ length: count }, async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        try { await worker(items[i], i); } catch (e) { if (!firstError) firstError = e; }
      }
    });
    await Promise.all(runners);
    if (firstError) throw firstError;
  }

  // Compatibility only: retired background calls never access the mailbox or storage.
  function syncInBackground() { return Promise.resolve(null); }

  async function readMeta(account) {
    const db = await diagnostic(account,'打开本地解析缓存',{kind:'cache-open'},()=>withTimeout(()=>openDb(),15000,'打开本地解析缓存'));
    return await dbGet(db, STORE_META, accountKey(account));
  }

  function sameStrings(a, b) {
    const x = [...new Set(Array.isArray(a) ? a.map(String) : [])].sort();
    const y = [...new Set(Array.isArray(b) ? b.map(String) : [])].sort();
    return x.length === y.length && x.every((v, i) => v === y[i]);
  }

  function sameFolderNames(a, b) {
    return sameStrings((a || []).map(f => typeof f === 'string' ? f : f?.name), (b || []).map(f => typeof f === 'string' ? f : f?.name));
  }

  function ensureSynced() { return Promise.resolve(null); }

  async function scopesFor(account, roots) {
    if (runtime()?.active && runtime().active !== account) throw Error('邮箱账号已切换');
    const folders = runtime()?.folders || [];
    if (!folders.length) return null;
    if (!Array.isArray(roots) || !roots.length) return [];
    return folderScope(folders, roots);
  }

  function issueOf(folder, mail, file, message) {
    return { folder, uid: mail?.uid, subject: mail?.subject || '', file, message };
  }

  function shippingKey(mail){return JSON.stringify(['from-subject-size-date-v2',String(mail?.from||mail?.from_addr||'').trim(),String(mail?.subject??'').trim(),Number(mail?.size),mailKeyParts(mail)[2]]);}
  function shippingKeyValid(mail){return !!String(mail?.from||mail?.from_addr||'').trim()&&!!String(mail?.subject??'').trim()&&Number.isSafeInteger(Number(mail?.size))&&Number(mail.size)>0&&!!mailKeyParts(mail)[2];}
  function shippingBundle(bundle){
    if(!bundle)return bundle;
    // One KEY stores both tables and their shared source references, even if either is empty.
    if(!bundle.result||!Array.isArray(bundle.result.sn?.rows)||!Array.isArray(bundle.result.shipping?.rows)){
      const merged=mlMergeCollections((bundle.parts||[]).map(data=>({folder:'',data})));
      bundle.result={sources:merged.sources||[],sn:merged.sn||{fields:[],rows:[]},shipping:merged.shipping||{fields:[],rows:[]}};
    }
    bundle.sn_count=bundle.result.sn.rows.length;bundle.shipping_count=bundle.result.shipping.rows.length;
    bundle.match_state=bundle.errors?.length?'failed':bundle.sn_count||bundle.shipping_count?'matched':'not_matched';return bundle;
  }
  function shippingMailResult(account,folder,mail,bundle,hit=false,state=''){
    const b=bundle?shippingBundle(bundle):null;
    const row={folder,uid:mail.uid,key:shippingKey(mail),from:mail.from||'',subject:mail.subject||'（无主题）',date:mail.date||'',sn_count:b?b.sn_count:null,shipping_count:b?b.shipping_count:null,state:state||b?.match_state||'pending',cache_hit:hit,error:b?.errors?.map(e=>e.message).join('；')||''};
    emitLog(account,'扫描邮件结果 · '+row.subject+' · SN '+(row.sn_count??'待处理')+' 行 · 发货 '+(row.shipping_count??'待处理')+' 行 · '+row.state,{kind:'shipping-mail-result',status:row.state==='failed'?'error':'progress',mail_result:row});return row;
  }
  async function batchRequest(account,operation,body={}){
    return diagnostic(account,'IMAP批量 '+operation+' · '+(body.folder||body.session||''),{kind:'imap-batch',folder:body.folder||'',batch:body.uids?.length||0},()=>withTimeout(async signal=>{
      const response=await fetch(absoluteUrl('/api/modules/mail/batch-collect'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({account,operation,...body}),signal,cache:'no-store'});
      if(!response.ok)throw Error('批量读取后端不可用（HTTP '+response.status+'），请重启新版服务');const r=await response.json();if(!r.success)throw Error(r.message||'批量读取失败');return r.data;
    },120000,'IMAP批量 '+operation));
  }
  async function batchMailList(account,folder,sessions){
    const opened=await batchRequest(account,'open',{folder});if(!opened?.session)throw Error('批量会话未返回标识');sessions.set(folder,opened.session);
    let offset=0;const items=[],seen=new Set();
    while(true){const page=await batchRequest(account,'list',{session:opened.session,folder,offset});if(!Array.isArray(page.items)||typeof page.has_more!=='boolean')throw Error('批量邮件列表不完整');
      let added=0;for(const mail of page.items)if(!seen.has(mail.uid)){seen.add(mail.uid);items.push(mail);added++;}
      emitLog(account,'长连接列表 · '+folder+' · '+page.items.length+' 封 · 累计 '+items.length,{kind:'batch-list',folder,status:'progress'});
      if(!page.has_more)break;if(!added)throw Error('批量邮件列表重复，未继续');offset+=200;
    }return {items,total:opened.total};
  }
  function contentChunks(items){const chunks=[];let batch=[],bytes=0;for(const item of items){const size=Number(item.mail.size)||0;if(batch.length&&(batch.length>=8||bytes+size>16*1024*1024)){chunks.push(batch);batch=[];bytes=0;}batch.push(item);bytes+=size;}if(batch.length)chunks.push(batch);return chunks;}
  async function supplementKeyList(account, db, scopeNodes, onProgress = () => {},batchSessions=null) {
    // Each execution reads CURRENT selected-folder headers. Never preload or save
    // a full-account KEY inventory; only successfully parsed KEY/value pairs persist.
    const fetched = new Array(scopeNodes.length);
    await runPool(scopeNodes, KEY_CACHE_CONCURRENCY, async (node, index) => {
      if (runtime()?.active && runtime().active !== account) throw Error('邮箱账号已切换，已停止收集');
      if (node.selectable === false) { fetched[index] = { ...node, mails: [] }; return; }
      onProgress('读取所选文件夹邮件列表 · ' + node.name + '（仅邮件信息，未加载附件）');
      try {
        const rec = batchSessions?await batchMailList(account,node.name,batchSessions):await fetchAllMails(account, node.name);
        fetched[index] = { ...node, mails: rec.items.map(m=>({...keyMailEntry(m),size:m.size,server_size:m.size})) };
        emitLog(account, '读取最新邮件列表 · ' + node.name + ' · ' + rec.items.length + ' 封', { kind: 'scan-list', folder: node.name });
      } catch (e) { fetched[index] = { ...node, mails: [], error: e.message };emitLog(account,'目录读取失败 · '+node.name+' · '+e.message,{kind:'scan-list',folder:node.name,status:'error'}); }
    });
    if (runtime()?.active && runtime().active !== account) throw Error('邮箱账号已切换，已停止收集');
    return { keyMap: new Map(fetched.filter(Boolean).map(f => [f.name, f])) };
  }

  // Retired background entry points intentionally do no reads and no writes.
  // Old integrations cannot re-enable login-time whole-mailbox caching.
  function syncKeyListInBackground() { return Promise.resolve(null); }

  function rebindBundle(bundle, account, folder, mail) {
    const copy = typeof structuredClone === 'function' ? structuredClone(bundle) : JSON.parse(JSON.stringify(bundle));
    const info = { folder, uid: mail.uid, subject: mail.subject || '', from: mail.from || '', sent_at: normalizeSentAt(mail.date) };
    for (const part of copy.parts || []) {
      for (const source of part.sources || []) Object.assign(source, info);
    }
    for (const body of copy.bodyTables || []) {
      Object.assign(body, info);
      for (const source of body.data?.sources || []) Object.assign(source, info);
    }
    if(copy.result){for(const source of copy.result.sources||[])Object.assign(source,info);}
    return copy;
  }

  async function collectSubtree(account, root, onProgress = () => {}, logistics = false,options={}) {
    const batchSessions=options.batchSessions||null,shipping=!!options.shipping;
    const keyFor=m=>shipping?shippingKey(m):(m.key||mailKeyOf(m));
    const canCache=m=>shipping?shippingKeyValid(m):canCacheMail(m);
    const accountChanged = () => { const m = runtime(); return !!(m && m.active && m.active !== account); };
    if (accountChanged()) throw Error('邮箱账号已切换，已停止收集');
    const roots = Array.isArray(root) ? root : [root];
    if (!roots.length) throw Error('请至少选择一个文件夹');
    const db = await diagnostic(account,'打开本地解析缓存',{kind:'cache-open'},()=>withTimeout(()=>openDb(),15000,'打开本地解析缓存'));
    const allFolders = runtime()?.folders || [];
    const scopeNodes = options.scopeNodes||folderScope(allFolders, roots);
    if(!scopeNodes.length)throw Error('所选目录不在当前邮件列表中，请刷新目录后重试');
    const { keyMap } = options.keyMap?{keyMap:options.keyMap}:await supplementKeyList(account, db, scopeNodes, onProgress,batchSessions);
    emitLog(account, '开始并发扫描所选文件夹 · ' + roots.join('、') + ' · 共 ' + scopeNodes.length + ' 个目录 · 并发 ' + MAIL_COLLECT_CONCURRENCY, { kind: 'scan', roots });
    const issues = [];
    const scopeStates = scopeNodes.map(node => {
      const state = { folder: node.name, selectable: node.selectable !== false, count: 0, bad: false, status: '', missing: false, items: [] };
      if (node.selectable === false) { state.status = 'container'; return state; }
      const entry = keyMap.get(node.name);
      if (!entry || entry.error) {
        state.status = 'failed'; state.missing = true; state.bad = true;
        issues.push(issueOf(node.name, null, '邮件列表', entry?.error || '未返回所选目录的邮件列表'));
        return state;
      }
      state.items = Array.isArray(entry.mails) ? entry.mails : [];
      return state;
    });
    const tasks = [];
    for (const state of scopeStates) {
      if (state.selectable === false || state.missing) continue;
      for (const mail of state.items) tasks.push({ folder: state.folder, mail });
    }
    const results = new Array(tasks.length);
    const mailResults=new Array(tasks.length);
    if(shipping)tasks.forEach((t,i)=>{mailResults[i]=shippingMailResult(account,t.folder,t.mail,null);});
    const supplied=new Map(),freshlyParsed=new Set();
    if(batchSessions){
      const missing=[];await runPool(tasks,4,async(task,idx)=>{const key=keyFor(task.mail);const old=canCache(task.mail)?await dbGet(db,STORE_PARSED,parsedKey(account,key)):null;if(!validParsedBundle(old?.shipping))missing.push({task,idx});});
      const groups=new Map();for(const item of missing){const list=groups.get(item.task.folder)||[];list.push({mail:item.task.mail,idx:item.idx});groups.set(item.task.folder,list);}
      await runPool([...groups],4,async([folder,items])=>{const session=batchSessions.get(folder);if(!session)throw Error('目录批量连接未就绪：'+folder);
        for(const chunk of contentChunks(items)){const valid=chunk.filter(item=>Number(item.mail.size)>0&&Number(item.mail.size)<=48*1024*1024);for(const item of chunk.filter(x=>!valid.includes(x)))supplied.set(item.idx,{files:[],body_html:[],error:'邮件大小未知或超过48MiB，未读取'});
          if(!valid.length)continue;onProgress('长连接批量读取 · '+folder+' · '+valid.map(x=>x.mail.subject||'无主题').join('、'));
          const data=await batchRequest(account,'content',{session,folder,uids:valid.map(x=>x.mail.uid)});if(!Array.isArray(data.items))throw Error('批量内容响应不完整');
          for(const item of valid){const row=data.items.find(r=>r.uid===item.mail.uid);const inventory=row?.data||{files:[],body_html:[],error:row?.error||'批量未返回邮件内容'};
            const key=keyFor(item.mail);await withParsedKeyLock(account,key,async()=>{const old=canCache(item.mail)?await dbGet(db,STORE_PARSED,parsedKey(account,key)):null;if(validParsedBundle(old?.shipping))return;
              const b=shippingBundle(await parseMailBundle(account,folder,item.mail,'shipping',db,onProgress,inventory));
              mailResults[item.idx]=shippingMailResult(account,folder,item.mail,b,false);
              if(!b.errors?.length&&canCache(item.mail)){await dbPut(db,STORE_PARSED,parsedKey(account,key),{...old,key,from:item.mail.from,subject:item.mail.subject,size:item.mail.size,date:item.mail.date,shipping:b});freshlyParsed.add(item.idx);emitLog(account,'保存结果缓存 · '+item.mail.subject+' · '+(b.match_state==='matched'?'符合条件':'不符合条件，下次跳过解析'),{folder,file:'',status:'done'});}else supplied.set(item.idx,{bundle:b});
            });
          }
        }
      });
    }
    let completed = 0, aborted = false;
    await runPool(tasks, MAIL_COLLECT_CONCURRENCY, async (task, idx) => {
      if (accountChanged()) { aborted = true; results[idx] = { aborted: true }; return; }
    const { folder: name, mail } = task;
      const key = keyFor(mail);
      const mailLog = { kind: 'scan-mail', folder: name, uid: mail.uid, subject: mail.subject || '', key };
      let bundle, hit;
      try {
        const got = await diagnostic(account,'扫描邮件 '+(idx+1)+' / '+tasks.length+' · '+name+' · '+(mail.subject||'（无主题）'),mailLog,()=>withParsedKeyLock(account, key, async () => {
          let parsedRecord = await diagnostic(account,'查询邮件KEY缓存 · '+name+' · '+(mail.subject||'（无主题）'),{kind:'cache-read',folder:name,subject:mail.subject||''},()=>canCache(mail)?(shipping?dbGet(db,STORE_PARSED,parsedKey(account,key)):readParsedMail(db,account,key,mail)):Promise.resolve(null));
          let b = shipping?parsedRecord?.shipping:parsedRecord?.generic;
          if(shipping&&validParsedBundle(b)){const needs=!b.result;shippingBundle(b);if(needs)await dbPut(db,STORE_PARSED,parsedKey(account,key),{...parsedRecord,shipping:b});}
          emitLog(account,(validParsedBundle(b)?'缓存命中，直接读取解析结果':'缓存未命中，开始读取正文及附件')+' · '+name+' · '+(mail.subject||'（无主题）'),{...mailLog,status:'progress'});
          if (validParsedBundle(b)) {
            if ((b.bodyTables || []).some(body => !body.data && body.html)) {
              const upgraded = structuredClone(b);
              for (const body of upgraded.bodyTables || []) if (!body.data && body.html) {
                body.data = mlHtmlTableData(body.html, { ...body, folder: name, uid: mail.uid }, true);
                delete body.html;
              }
              b = upgraded;
              await dbPut(db, STORE_PARSED, parsedKey(account, key), { ...parsedRecord, [shipping?'shipping':'generic']: b });
            }
            return { bundle: rebindBundle(b, account, name, mail), hit: !freshlyParsed.has(idx) };
          }
          b = supplied.get(idx)?.bundle||await parseMailBundle(account, name, mail, shipping?'shipping':'generic', db, onProgress,supplied.get(idx));
          if(shipping)shippingBundle(b);
          if (!b.errors?.length&&canCache(mail)) {
            const updated = { ...(parsedRecord || {}), key, updatedAt: Date.now(), subject: mail.subject || '', date: mail.date || '', from: mail.from || '',size:mail.size, [shipping?'shipping':'generic']: b };
            await diagnostic(account,'保存邮件解析缓存 · '+(mail.subject||'（无主题）'),{kind:'cache-write',folder:name,subject:mail.subject||''},()=>dbPut(db, STORE_PARSED, parsedKey(account, key), updated));
          }
          return { bundle: b, hit: false };
        }));
        bundle = got.bundle; hit = got.hit;
      } catch (e) {if(shipping)mailResults[idx]=shippingMailResult(account,name,mail,{parts:[],errors:[{message:e.message}]},false,'failed');emitLog(account,'邮件扫描失败 · '+name+' · '+(mail.subject||'（无主题）')+' · '+e.message,{...mailLog,status:'error'});completed++;onProgress('邮件扫描 '+completed+' / '+tasks.length+' · 失败：'+(mail.subject||'（无主题）'));throw e; }
      if (accountChanged()) { aborted = true; results[idx] = { aborted: true }; return; }
      if(shipping)mailResults[idx]=shippingMailResult(account,name,mail,bundle,hit);
      results[idx] = { folder: name, mail, bundle, hit, key, mailLog };
      completed++;
      onProgress('邮件扫描 '+completed+' / '+tasks.length+' · '+(mail.subject||'（无主题）')+' · '+(hit?'缓存命中':'解析完成'));
      const counts = bundle.counts || {};
      const qualifying = (Number(counts.excel_files) || 0) > 0 || (Number(counts.body_table_count) || 0) > 0;
      const outcome = hit ? '命中KEY缓存，直接返回解析结果' : bundle.errors?.length?'解析未完整，未保存有效缓存':!canCache(mail)?'缓存KEY信息不完整，已解析但未缓存，避免误命中':bundle.match_state==='not_matched'?'不符合发货/SN条件，结果已缓存':'KEY缓存不存在，已解析并更新缓存';
      emitLog(account, '读取邮件 · ' + name + ' · UID ' + mail.uid + ' · ' + (mail.subject || '（无主题）') + ' · ' + outcome + ' · ' + (!qualifying ? '不符合（无 Excel/正文表格）' : '符合候选条件（Excel ' + (Number(counts.excel_files) || 0) + ' 个，正文表格 ' + (Number(counts.body_table_count) || 0) + ' 份）'), { ...mailLog, status: qualifying ? (bundle.errors?.length ? 'error' : 'candidate') : 'skip' });
    });
    if (aborted || accountChanged()) throw Error('邮箱账号已切换，已停止收集');
    const parts = [], attachments = [], bodyTables = [];
    let scanned = 0, excelFiles = 0, parsedFiles = 0, attachmentCount = 0;
    const stateByName = new Map(scopeStates.map(st => [st.folder, st]));
    for (const result of results) {
      if (!result || result.aborted) continue;
      const state = stateByName.get(result.folder);
      if (state) state.count++;
      scanned++;
      const bundle = result.bundle;
      if (bundle.errors?.length && state) state.bad = true;
      for (const part of bundle.parts || []) parts.push({ folder: result.folder, data: part });
      for (const bt of bundle.bodyTables || []) bodyTables.push({ ...bt, folder: result.folder });
      for (const diag of bundle.attachments || []) attachments.push({ ...diag, folder: result.folder, uid: result.mail.uid, subject: result.mail.subject || '' });
      for (const er of bundle.errors || []) issues.push(issueOf(result.folder, result.mail, er.file || '邮件内容', er.message || '解析失败'));
      const counts = bundle.counts || {};
      excelFiles += Number(counts.excel_files) || 0; parsedFiles += Number(counts.parsed_files) || 0; attachmentCount += Number(counts.attachment_count) || 0;
    }
    const folderReports = scopeStates.map(state => state.selectable === false
      ? { folder: state.folder, selectable: false, scanned_mail: 0, status: 'container' }
      : state.missing ? { folder: state.folder, selectable: true, scanned_mail: 0, status: 'failed' }
      : { folder: state.folder, selectable: true, scanned_mail: state.count, status: state.bad ? 'partial' : 'scanned' });
    if (accountChanged()) throw Error('邮件账号已切换，已停止收集');
    emitLog(account,'合并扫描结果 · '+completed+' / '+tasks.length+' 封',{kind:'merge',status:'start'});
    const merged = mlMergeCollections(parts);
    merged.scope = folderReports;
    merged.issues = issues;
    merged.issue_count = issues.length;
    merged.mail_results=mailResults.filter(Boolean);
    merged.matching_mail = scanned;
    merged.cache_hits=results.filter(r=>r?.hit).length;
    merged.cache_misses=results.filter(r=>r&&!r.aborted&&!r.hit).length;
    merged.excel_files = excelFiles;
    merged.parsed_files = parsedFiles;
    merged.attachment_count = attachmentCount;
    merged.attachments = attachments;
    merged.body_tables = bodyTables;
    if (!logistics) return merged;
    const result = mlLogisticsCollection(merged);
    result.issues = [...(merged.issues || []), ...(result.issues || []).slice(merged.issues?.length || 0)];
    result.issue_count = result.issues.length;
    return result;
  }

  async function collectShipping(account,roots,onProgress=()=>{}){
    const nodes=folderScope(runtime()?.folders||[],Array.isArray(roots)?roots:[roots]),reports=new Array(nodes.length);
    await runPool(nodes,4,async(node,idx)=>{const batchSessions=new Map();try{reports[idx]=await collectSubtree(account,[node.name],onProgress,false,{shipping:true,batchSessions,scopeNodes:[node]});}
      finally{await Promise.all([...batchSessions].map(async([folder,session])=>{try{await batchRequest(account,'close',{session,folder});}catch(e){emitLog(account,'连接释放失败 · '+folder+' · '+e.message,{status:'error',folder});}}));}
    });
    const merged=mlMergeCollections(reports.filter(Boolean).map(data=>({folder:'',data})));merged.scope=reports.flatMap(r=>r?.scope||[]);merged.issues=reports.flatMap(r=>r?.issues||[]);merged.issue_count=merged.issues.length;merged.attachments=reports.flatMap(r=>r?.attachments||[]);merged.body_tables=reports.flatMap(r=>r?.body_tables||[]);merged.mail_results=reports.flatMap(r=>r?.mail_results||[]);
    for(const key of ['matching_mail','excel_files','parsed_files','attachment_count','cache_hits','cache_misses'])merged[key]=reports.reduce((n,r)=>n+(Number(r?.[key])||0),0);return merged;
  }
  async function collectLingyun(account, roots, onProgress = () => {}, rawRange = null, options={}) {
    if (typeof MLLingyun === 'undefined') throw Error('凌云商务规则未加载，请刷新页面');
    const accountChanged = () => { const m = runtime(); return !!(m && m.active && m.active !== account); };
    if (accountChanged()) throw Error('邮箱账号已切换');
    const range = mlNormalizeTimeRange(rawRange);
    const rootList = Array.isArray(roots) ? roots : [roots];
    const db = await diagnostic(account,'打开本地解析缓存',{kind:'cache-open'},()=>withTimeout(()=>openDb(),15000,'打开本地解析缓存'));
    const allFolders = runtime()?.folders || [];
    const scopeNodes = options.scopeNodes||folderScope(allFolders, rootList);
    const { keyMap } = options.keyMap?{keyMap:options.keyMap}:await supplementKeyList(account, db, scopeNodes, onProgress);
    const issues = [];
    const scopeStates = scopeNodes.map(node => {
      const state = { folder: node.name, selectable: node.selectable !== false, count: 0, bad: false, status: '', missing: false, items: [] };
      if (node.selectable === false) { state.status = 'container'; return state; }
      const entry = keyMap.get(node.name);
      if (!entry || entry.error) {
        state.status = 'failed'; state.missing = true; state.bad = true;
        issues.push(issueOf(node.name, null, '邮件列表', entry?.error || '未返回所选目录的邮件列表'));
        return state;
      }
      state.items = Array.isArray(entry.mails) ? entry.mails : [];
      return state;
    });
    const tasks = [];
    let scanned = 0, matched = 0;
    for (const state of scopeStates) {
      if (state.selectable === false || state.missing) continue;
      const name = state.folder;
      for (const mail of state.items) {
        if (accountChanged()) throw Error('邮箱账号已切换');
        if (!Number.isSafeInteger(mail.uid) || mail.uid < 1) {
          state.bad = true; issues.push(issueOf(name, mail, '邮件信息', '缺少UID，未读取')); continue;
        }
        state.count++; scanned++;
        const lingLog = { kind: 'scan-mail', folder: name, uid: mail.uid, subject: mail.subject || '', key: mail.key || mailKeyOf(mail) };
        if (range && !mlMailInTimeRange(mail.date, range)) {
          emitLog(account, '读取邮件 · ' + name + ' · UID ' + mail.uid + ' · ' + (mail.subject || '（无主题）') + ' · 不符合（时间筛选外）', { ...lingLog, status: 'skip' }); continue;
        }
        if (!MLLingyun.matchesSubject(mail.subject)) {
          emitLog(account, '读取邮件 · ' + name + ' · UID ' + mail.uid + ' · ' + (mail.subject || '（无主题）') + ' · 不符合（标题不含“凌云光技术股份有限公司”）', { ...lingLog, status: 'skip' }); continue;
        }
        matched++;
        onProgress('本地缓存 · 凌云商务 · 扫描 ' + name + ' · 已检查 ' + scanned + ' 封 · 标题匹配 ' + matched + ' 封');
        const info = { folder: name, uid: mail.uid, subject: mail.subject || '', sent_at: normalizeSentAt(mail.date), from: mail.from || '',
          ...(Array.isArray(mail.to_addresses) ? { to_addresses: mail.to_addresses } : typeof mail.to === 'string' ? { to: mail.to } : {}),
          ...(Array.isArray(mail.cc_addresses) ? { cc_addresses: mail.cc_addresses } : typeof mail.cc === 'string' ? { cc: mail.cc } : {}) };
        tasks.push({ folder: name, mail, key: mail.key || mailKeyOf(mail), lingLog, info });
      }
    }
    const results = new Array(tasks.length);
    let aborted = false,completed=0;
    await runPool(tasks, MAIL_COLLECT_CONCURRENCY, async (task, idx) => {
      if (accountChanged()) { aborted = true; results[idx] = { aborted: true }; return; }
      const { folder: name, mail, key, lingLog, info: baseInfo } = task;
      let got;
      try {
        got = await diagnostic(account,'扫描凌云邮件 '+(idx+1)+' / '+tasks.length+' · '+name+' · '+(mail.subject||'（无主题）'),lingLog,()=>withParsedKeyLock(account, key, async () => {
          let parsedRecord = await diagnostic(account,'查询邮件KEY缓存 · '+name+' · '+(mail.subject||'（无主题）'),{kind:'cache-read',folder:name,subject:mail.subject||''},()=>canCacheMail(mail)?readParsedMail(db,account,key,mail):Promise.resolve(null));
          let b = parsedRecord?.business;
          emitLog(account,(validParsedBundle(b)?'缓存命中，直接读取解析结果':'缓存未命中，开始读取正文及附件')+' · '+name+' · '+(mail.subject||'（无主题）'),{...lingLog,status:'progress'});
          if (validParsedBundle(b)) return { bundle: rebindBundle(b, account, name, mail), hit: true };
          b = await parseMailBundle(account, name, mail, 'business', db, onProgress);
          if (!b.errors?.length&&canCacheMail(mail)) {
            const updated = { ...(parsedRecord || {}), key, updatedAt: Date.now(), subject: mail.subject || '', date: mail.date || '', from: mail.from || '', business: b };
            await diagnostic(account,'保存邮件解析缓存 · '+(mail.subject||'（无主题）'),{kind:'cache-write',folder:name,subject:mail.subject||''},()=>dbPut(db, STORE_PARSED, parsedKey(account, key), updated));
          }
          return { bundle: b, hit: false };
        }));
      } catch (e) {emitLog(account,'凌云邮件扫描失败 · '+name+' · '+(mail.subject||'（无主题）')+' · '+e.message,{...lingLog,status:'error'});throw e; }
      if (accountChanged()) { aborted = true; results[idx] = { aborted: true }; return; }
      completed++;onProgress('凌云商务解析 '+completed+' / '+tasks.length+' · '+(mail.subject||'（无主题）'));
      const bundle = got.bundle;
      const info = { ...baseInfo, ...(bundle.meta || {}) };
      const metadataMissing = !(Array.isArray(info.to_addresses) || typeof info.to === 'string') || !(Array.isArray(info.cc_addresses) || typeof info.cc === 'string');
      const errs = bundle.errors || [];
      const mailRows = (bundle.parts || []).reduce((n, part) => n + (Array.isArray(part?.tables?.rows) ? part.tables.rows.length : 0), 0);
      const localParts = [];
      if (mailRows === 0) localParts.push({ folder: name, data: { matching_mail: 1, excel_files: 0, parsed_files: 0, attachment_count: 0, issue_count: 0, issues: [], sources: [{ ...info }], sn: { fields: [], rows: [] }, shipping: { fields: [], rows: [] }, tables: { fields: [], rows: [{ source: 0, line: 1, cells: [] }] } } });
      for (const part of bundle.parts || []) localParts.push({ folder: name, data: part });
      const localAttachments = (bundle.attachments || []).map(diag => ({ ...diag, folder: name, uid: mail.uid, subject: mail.subject || '', ...info }));
      const counts = bundle.counts || {};
      results[idx] = { folder: name, mail, bundle, hit: got.hit, info, metadataMissing, errors: errs, parts: localParts, attachments: localAttachments, counts, lingLog };
      emitLog(account, '读取邮件 · ' + name + ' · UID ' + mail.uid + ' · ' + (mail.subject || '（无主题）') + ' · ' + (got.hit ? '命中KEY缓存，直接返回解析结果' : 'KEY缓存不存在，已解析并更新缓存') + ' · 符合（标题匹配）', { ...lingLog, status: 'candidate' });
    });
    if (aborted || accountChanged()) throw Error('邮箱账号已切换');
    const parts = [], attachments = [], folderStates = scopeStates;
    let excelFiles = 0, parsedFiles = 0, metadataMissing = 0;
    const stateByName = new Map(scopeStates.map(st => [st.folder, st]));
    for (const result of results) {
      if (!result || result.aborted) continue;
      const state = stateByName.get(result.folder);
      if (result.errors?.length) {
        if (state) state.bad = true;
        for (const er of result.errors) issues.push(issueOf(result.folder, result.mail, er.file || '正文/附件扫描', er.message || '解析失败'));
      }
      for (const part of result.parts || []) parts.push(part);
      for (const diag of result.attachments || []) attachments.push(diag);
      if (result.metadataMissing) metadataMissing++;
      const counts = result.counts || {};
      excelFiles += Number(counts.excel_files) || 0; parsedFiles += Number(counts.parsed_files) || 0;
    }
    const folderReports = folderStates.map(state => state.selectable === false
      ? { folder: state.folder, selectable: false, scanned_mail: 0, status: 'container' }
      : state.missing ? { folder: state.folder, selectable: true, scanned_mail: 0, status: 'failed' }
      : { folder: state.folder, selectable: true, scanned_mail: state.count, status: state.bad ? 'partial' : 'scanned' });
    emitLog(account,'合并扫描结果 · '+completed+' / '+tasks.length+' 封',{kind:'merge',status:'start'});
    const merged = mlMergeCollections(parts);
    merged.scope = folderReports; merged.issues = issues; merged.issue_count = issues.length;
    const records = merged.tables.rows.map(row => {
      const c = new Map((row.cells || []).map(([i, v]) => [i, String(v ?? '')]));
      return { source: row.source, folder: row.folder, uid: row.uid, subject: row.subject, sent_at: row.sent_at, ...row, cells: MLLingyun.labels.map((field, i) => [i, c.get(merged.tables.fields.indexOf(field)) || '']) };
    });
    const lingyun = MLLingyun.classify(records, merged.sources);
    lingyun.matched_mail_count = matched;
    return { ...merged, matching_mail: scanned, matched_mail: matched, excel_files: excelFiles, parsed_files: parsedFiles,
      attachment_count: attachments.length, attachments, scope: folderReports, issues, issue_count: issues.length,
      metadata_missing: metadataMissing, lingyun, ...(range ? { time_filters: { lingyun: range } } : {}) };
  }

  async function parseMailBundle(account, folderName, mail, mode, db, onProgress = () => {}, suppliedInventory) {
    const sent_at = normalizeSentAt(mail.date);
    let data = suppliedInventory || null, inventoryError = '';
    // No UID-based raw-mail/attachment cache fallback: a new KEY must read the
    // current mail once, then persist only the successfully parsed result.
    if (!data) {
      try {
        const url = absoluteUrl('/api/modules/mail/file-inventory?' + new URLSearchParams({ account, folder: folderName, uid: String(mail.uid), tables: 'true', business: 'true', blobs: 'true' }));
        data = await diagnostic(account,'读取邮件正文与附件清单 · '+folderName+' · '+(mail.subject||'（无主题）'),{kind:'inventory',folder:folderName,subject:mail.subject||'',uid:mail.uid},()=>responseJson(url,'邮件内容 · '+folderName+' · '+(mail.subject||'（无主题）'), BLOB_TIMEOUT_MS));
      } catch (e) { inventoryError = e.message; }
    }
    const errors = [], attachments = [], parts = [], bodyTables = [];
    if(suppliedInventory?.error){errors.push({file:'邮件内容',message:suppliedInventory.error});return {errors,parts,bodyTables,attachments,counts:{excel_files:0,parsed_files:0,attachment_count:0,body_table_count:0}};}
    let excelFiles = 0, parsedFiles = 0, attachmentCount = 0;
    if (!data) {
      errors.push({ file: '邮件内容', message: '获取邮件内容失败：' + (inventoryError || '未返回数据') });
      return { meta: {}, parts, bodyTables, attachments, errors, counts: { excel_files: 0, parsed_files: 0, attachment_count: 0, body_table_count: 0 } };
    }
    if (inventoryError) errors.push({ file: '邮件内容', message: '获取邮件内容失败：' + inventoryError });
    const meta = {
      ...(typeof data.to === 'string' ? { to: data.to } : {}),
      ...(Array.isArray(data.to_addresses) ? { to_addresses: data.to_addresses } : {}),
      ...(typeof data.cc === 'string' ? { cc: data.cc } : {}),
      ...(Array.isArray(data.cc_addresses) ? { cc_addresses: data.cc_addresses } : {})
    };
    const listMeta = {
      ...(Array.isArray(mail.to_addresses) ? { to_addresses: mail.to_addresses } : typeof mail.to === 'string' ? { to: mail.to } : {}),
      ...(Array.isArray(mail.cc_addresses) ? { cc_addresses: mail.cc_addresses } : typeof mail.cc === 'string' ? { cc: mail.cc } : {})
    };
    const info = { folder: folderName, uid: mail.uid, subject: mail.subject || '', sent_at, from: mail.from || '', ...listMeta, ...meta };
    const htmlBodies = Array.isArray(data.body_html) ? data.body_html : [];
    const detail={kind:'parse-content',folder:folderName,subject:mail.subject||'',uid:mail.uid};
    emitLog(account,'邮件内容已读取 · '+folderName+' · '+(mail.subject||'（无主题）')+' · 正文 '+htmlBodies.length+' 份 · 附件 '+(Array.isArray(data.files)?data.files.length:0)+' 个',{...detail,status:'progress'});
    if (mode === 'business') {
      for (const [bodyIndex,html] of htmlBodies.entries()) {
        emitLog(account,'解析正文表格 · '+(mail.subject||'（无主题）')+' · 第 '+(bodyIndex+1)+' 份',{...detail,status:'start'});
        try { const part = mlHtmlTableData(html, info, false, true); if (part.tables?.rows?.length) parts.push(part); }
        catch (e) { errors.push({ file: '邮件正文表格', message: e.message }); }
      }
    } else {
      for (const html of htmlBodies) if (/<table/i.test(String(html || ''))) {
        try {
          emitLog(account,'解析正文表格 · '+(mail.subject||'（无主题）')+' · 长度 '+String(html).length,{...detail,status:'start'});
          const parsed = mlHtmlTableData(html, info, true);
          bodyTables.push({ ...info, data: parsed });
          if(mode==='shipping'){const table=mlHtmlTableData(html,info,false);if(table.sn?.rows?.length||table.shipping?.rows?.length)parts.push(table);}
        } catch (e) { errors.push({ file: '邮件正文表格', message: e.message }); }
      }
    }
    const files = Array.isArray(data.files) ? data.files : [];
    for (const file of files) {
      attachmentCount++;
      const index = Number(file?.index), fileName = file?.name || ('附件 ' + (Number(index) + 1));
      const diag = { index, name: fileName, inline: !!file?.inline, status: 'unsupported', message: '已扫描普通/内嵌附件：非 Excel 格式，未纳入汇总' };
      attachments.push(diag);
      emitLog(account,'扫描附件 · '+(mail.subject||'（无主题）')+' · 文件 '+fileName+' · '+(mlIsExcelFile(fileName)?'Excel，准备读取':'非Excel，跳过'),{...detail,kind:'scan-file',file:fileName,status:mlIsExcelFile(fileName)?'start':'skip'});
      if (!mlIsExcelFile(fileName)) continue;
      excelFiles++;
      if (!Number.isSafeInteger(index) || index < 0 || index > 10000) { diag.status = 'failed'; diag.message = '附件编号不合法，未解析'; errors.push({ file: fileName, message: diag.message }); continue; }
      try {
        let bytes = null;
        if (typeof file.blob_b64 === 'string') bytes = base64ToBytes(file.blob_b64).buffer;
        else {
          const url = absoluteUrl('/api/modules/mail/attachment?' + new URLSearchParams({ account, folder: folderName, uid: String(mail.uid), index: String(index) }));
          const blob = await diagnostic(account,'下载附件 · '+(mail.subject||'（无主题）')+' · '+fileName,{...detail,kind:'read-file',file:fileName},()=>fetchBlob(url)); bytes = await blob.arrayBuffer();
        }
        if (!bytes?.byteLength) throw Error('缺少附件数据');
        onProgress('正在解析邮件表格：' + folderName + ' · ' + fileName + '…');
        const part = await diagnostic(account,'解析Excel · '+(mail.subject||'（无主题）')+' · '+fileName+' · '+bytes.byteLength+' 字节',{...detail,kind:'parse-file',file:fileName},()=>mlParseExcelInWorker(bytes, { ...info, file: fileName, business: mode === 'business' }));
        emitLog(account,'Excel结果 · '+fileName+' · SN '+(part.sn?.rows?.length||0)+' 行 · 发货 '+(part.shipping?.rows?.length||0)+' 行 · 表格 '+(part.tables?.rows?.length||0)+' 行',{...detail,kind:'file-result',file:fileName,status:'done'});
        parts.push(part); parsedFiles++; diag.status = 'parsed'; diag.message = mode === 'business' ? '已解析 Excel 商务字段' : '已解析 Excel 表格';
      } catch (e) { emitLog(account,'附件失败 · '+(mail.subject||'（无主题）')+' · '+fileName+' · '+e.message,{...detail,kind:'file-result',file:fileName,status:'error'});diag.status = 'failed'; diag.message = e.message; errors.push({ file: fileName, message: e.message }); }
    }
    return { excelParseVersion:EXCEL_PARSE_VERSION, meta, parts, bodyTables, attachments, errors, counts: { excel_files: excelFiles, parsed_files: parsedFiles, attachment_count: attachmentCount, body_table_count: bodyTables.length } };
  }

  function getLogs(account) { return (logs.get(String(account || '')) || []).slice(); }
  function onLog(fn) { if (typeof fn !== 'function') return () => {}; logListeners.add(fn); return () => logListeners.delete(fn); }
  function clearLogs(account) { logs.delete(String(account || '')); }

  async function clearProject(account,project){
    const field={shipping_sn:'shipping',lingyun:'business',logistics:'generic'}[project];
    if(!account||!field)throw Error('清空缓存的账号或项目无效');
    if(runtime()?.active!==account)throw Error('邮箱账号已变化，未清理缓存');
    if(parsedLocks.size)throw Error('有邮件正在解析或写入缓存，请执行完成后再清理');
    const db=await withTimeout(()=>openDb(),15000,'打开解析缓存');
    const count=await new Promise((resolve,reject)=>{
      const tx=db.transaction(STORE_PARSED,'readwrite'),store=tx.objectStore(STORE_PARSED),request=store.openCursor();let count=0,settled=false;
      const done=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timer);fn(value);};
      const timer=setTimeout(()=>{try{tx.abort();}catch{}done(reject,Error('清空解析缓存超时，未确认完成'));},15000);
      request.onsuccess=()=>{const cursor=request.result;if(!cursor)return;let key;try{key=JSON.parse(cursor.key);}catch{cursor.continue();return;}
        if(Array.isArray(key)&&key[1]===account&&cursor.value&&Object.prototype.hasOwnProperty.call(cursor.value,field)){
          const value={...cursor.value};delete value[field];count++;
          if(['generic','shipping','business'].some(k=>Object.prototype.hasOwnProperty.call(value,k)))cursor.update(value);else cursor.delete();
        }cursor.continue();
      };
      request.onerror=()=>done(reject,request.error||Error('无法遍历解析缓存'));tx.oncomplete=()=>done(resolve,count);tx.onerror=tx.onabort=()=>done(reject,tx.error||Error('清空解析缓存未完成'));
    });emitLog(account,'已清空项目解析缓存 · '+project+' · '+count+' 条',{kind:'cache-clear',status:'done'});return {count};
  }
  async function deleteAccount(account) {
    if (!account) return;
    const db = await diagnostic(account,'打开本地解析缓存',{kind:'cache-open'},()=>withTimeout(()=>openDb(),15000,'打开本地解析缓存'));
    for (const store of STORES) {
      const keys = await dbKeys(db, store);
      for (const key of keys) {
        let parsed; try { parsed = JSON.parse(key); } catch (e) { continue; }
        if (Array.isArray(parsed) && parsed[1] === account) await dbDelete(db, store, key);
      }
    }
    statuses.delete(String(account));
    const el = typeof document !== 'undefined' ? document.getElementById('ml-cache-status') : null;
    if (el && runtime()?.active === account) { el.textContent = ''; el.title = ''; }
  }

  scope.MLMailCache = {
    DB, VERSION, buildFolderTree, folderScope, normalizeSentAt, mailFingerprint,
    syncInBackground, ensureSynced, syncNow: syncInBackground, scopesFor,
    collectSubtree, collectShipping,shippingKey,collectLingyun, clearProject,deleteAccount, readMeta, batchRequest, fetchAllMails,keyMailEntry,
    syncKeyListInBackground, mailKeyOf, validParsedBundle,
    getKeyList: async account => await dbGet(await openDb(), STORE_KEYLISTS, accountKey(account)),
    getParsedMail: async (account, key) => await dbGet(await openDb(), STORE_PARSED, parsedKey(account, key)),
    log: emitLog, getLogs, onLog, clearLogs,
    paintStatus, statusOf: account => statuses.get(String(account || '')) || null
  };
})(globalThis);
