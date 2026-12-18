/* =========================================================
   MD 邮箱本地邮件缓存
   - 建立连接后后台并发仅缓存显示文件夹的目录层级与邮件KEY列表（不加载附件）
   - 数据收集按KEY查询本地解析缓存，未命中时按需并发解析邮件表格并回写缓存
   ========================================================= */
(function (scope) {
  'use strict';

  const runtime = () => { try { return typeof ML !== 'undefined' ? ML : null; } catch (e) { return null; } };
  const apiBase = () => { try { return typeof API_BASE === 'string' ? API_BASE : ''; } catch (e) { return ''; } };

  const DB = 'platform-mail-cache', VERSION = 'v1';
  const STORE_META = 'meta', STORE_MAILS = 'mails', STORE_INVENTORY = 'inventory', STORE_ATTACHMENT = 'attachments', STORE_KEYLISTS = 'keylists', STORE_PARSED = 'parsed';
  const STORES = [STORE_META, STORE_MAILS, STORE_INVENTORY, STORE_ATTACHMENT, STORE_KEYLISTS, STORE_PARSED];
  const LIST_LIMIT = 200, ATTACHMENT_CONCURRENCY = 6, KEY_CACHE_CONCURRENCY = 4, MAIL_COLLECT_CONCURRENCY = 4;
  const activeSyncs = new Map(), keySyncs = new Map();
  const parsedLocks = new Map(), keyListLocks = new Map();
  function withLock(map, lockKey, fn) {
    const previous = map.get(lockKey) || Promise.resolve();
    const current = previous.catch(() => {}).then(fn);
    const guard = current.catch(() => {});
    map.set(lockKey, guard);
    return current.finally(() => { if (map.get(lockKey) === guard) map.delete(lockKey); });
  }
  const withParsedKeyLock = (account, key, fn) => withLock(parsedLocks, parsedKey(account, key), fn);
  const withKeyListLock = (account, fn) => withLock(keyListLocks, accountKey(account), fn);
  const statuses = new Map();
  const logs = new Map(), LOG_LIMIT = 3000, logListeners = new Set();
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
  function mailKeyOf(mail) {
    const subject = String(mail?.subject ?? '').trim();
    const time = normalizeSentAt(mail?.date ?? mail?.sent_at ?? mail?.received_at ?? '');
    const from = String(mail?.from ?? mail?.from_addr ?? '').trim();
    return JSON.stringify([subject, time, from]);
  }
  function keyMailEntry(m) {
    return { uid: m.uid, subject: m.subject || '', date: m.date || '', from: m.from || '', key: mailKeyOf(m),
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
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error || Error('读取本地邮件缓存失败'));
    });
  }

  async function dbPut(db, store, key, value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      try { tx.objectStore(store).put(value, key); } catch (e) { return reject(e); }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || Error('写入本地邮件缓存失败'));
      tx.onabort = () => reject(tx.error || Error('写入本地邮件缓存被中止（可能本机存储空间不足）'));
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

  async function syncMessage(db, account, folder, mail) {
    const uid = Number(mail?.uid);
    if (!Number.isSafeInteger(uid) || uid < 1) throw Error('邮件缺少有效 UID');
    const fp = mailFingerprint(mail);
    const oldInv = await dbGet(db, STORE_INVENTORY, inventoryKey(account, folder, uid));
    let data = null, inventoryError = '', refetched = false;
    const inlineBlobs = new Map();
    if (oldInv?.data && oldInv.complete && oldInv.fingerprint === fp) {
      data = oldInv.data;
      if (!Array.isArray(data.files) || !Array.isArray(data.body_html)) { data = null; refetched = true; }
    } else refetched = true;
    if (!data) {
      try {
        const url = absoluteUrl('/api/modules/mail/file-inventory?' + new URLSearchParams({
          account, folder, uid: String(uid), tables: 'true', business: 'true', blobs: 'true'
        }));
        const fetched = await responseJson(url, '邮件内容缓存', BLOB_TIMEOUT_MS);
        if (!Array.isArray(fetched?.files) || !Array.isArray(fetched?.body_html)) throw Error('邮件内容缓存返回的附件/正文清单不完整');
        const cleanFiles = fetched.files.map(file => {
          const copy = { ...file };
          if (typeof copy.blob_b64 === 'string') inlineBlobs.set(Number(copy.index), copy.blob_b64);
          delete copy.blob_b64; delete copy.blob_error;
          return copy;
        });
        data = { ...fetched, files: cleanFiles };
      } catch (e) {
        inventoryError = e.message;
        if (oldInv?.data && Array.isArray(oldInv.data.files) && Array.isArray(oldInv.data.body_html)) data = oldInv.data;
      }
    }
    if (!data) {
      const record = { version: VERSION, account, folder, uid, fingerprint: fp, data: null, complete: false, errors: [{ file: '邮件内容', message: inventoryError }], updatedAt: Date.now() };
      await dbPut(db, STORE_INVENTORY, inventoryKey(account, folder, uid), record);
      return { errors: [{ folder, uid, subject: mail.subject || '', file: '邮件内容', message: '本地缓存失败：' + inventoryError }], attachments: 0 };
    }
    const files = Array.isArray(data.files) ? data.files : [];
    const fileErrors = [];
    let cachedAttachments = 0;
    for (const file of files) {
      const index = Number(file?.index);
      if (!Number.isSafeInteger(index) || index < 0 || index > 10000) {
        fileErrors.push({ file: file?.name || ('附件 ' + index), message: '附件编号不合法，未缓存' });
        continue;
      }
      const key = attachmentKey(account, folder, uid, index);
      const old = await dbGet(db, STORE_ATTACHMENT, key);
      let blob = old?.blob && old.name === (file.name || old.name) && Number(old.size) === Number(file.size) ? old.blob : null;
      if (!blob) {
        try {
          if (inlineBlobs.has(index)) {
            const bin = atob(inlineBlobs.get(index));
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            blob = new Blob([bytes], { type: 'application/octet-stream' });
          } else {
            const url = absoluteUrl('/api/modules/mail/attachment?' + new URLSearchParams({
              account, folder, uid: String(uid), index: String(index)
            }));
            blob = await fetchBlob(url);
          }
          const record = { version: VERSION, account, folder, uid, index, name: file.name || '', size: Number(file.size) || 0, type: blob.type || 'application/octet-stream', blob, updatedAt: Date.now() };
          try { await dbPut(db, STORE_ATTACHMENT, key, record); } catch (e) { throw Error('附件写入本地缓存失败：' + e.message); }
        } catch (e) {
          fileErrors.push({ file: file.name || ('附件 ' + (index + 1)), message: e.message });
          continue;
        }
      }
      cachedAttachments++;
    }
    const complete = fileErrors.length === 0 && !inventoryError;
    const record = { version: VERSION, account, folder, uid, fingerprint: fp, data, complete, errors: fileErrors, updatedAt: Date.now() };
    await dbPut(db, STORE_INVENTORY, inventoryKey(account, folder, uid), record);
    const errors = fileErrors.map(item => ({ folder, uid, subject: mail.subject || '', file: item.file, message: '附件缓存失败：' + item.message }));
    if (inventoryError) errors.push({ folder, uid, subject: mail.subject || '', file: '邮件内容', message: '刷新缓存失败，沿用上次缓存：' + inventoryError });
    return { errors, attachments: cachedAttachments };
  }

  async function fetchAllMails(account, folder) {
    const items = [];
    let offset = 0, total = null, guard = 0;
    while (true) {
      if (++guard > 100000) throw Error('邮件列表分页过多，已停止');
      const url = absoluteUrl('/api/modules/mail/list?' + new URLSearchParams({ folder, offset: String(offset), limit: String(LIST_LIMIT), q: '' }));
      const data = await responseJson(url, '邮件列表缓存');
      const pageItems = data?.items;
      if (!Array.isArray(pageItems) || typeof data?.has_more !== 'boolean') throw Error('邮件列表或分页信息不完整');
      if (data.has_more && !pageItems.length) throw Error('邮件分页未返回记录');
      items.push(...pageItems);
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

  async function cleanupStale(db, account, allowedFolders, validInv, validAtt) {
    for (const [store, valid] of [[STORE_MAILS, null], [STORE_INVENTORY, validInv], [STORE_ATTACHMENT, validAtt]]) {
      const keys = await dbKeys(db, store);
      for (const key of keys) {
        let parsed;
        try { parsed = JSON.parse(key); } catch (e) { continue; }
        if (!Array.isArray(parsed) || parsed[0] !== VERSION || parsed[1] !== account) continue;
        if (store === STORE_MAILS) {
          if (!allowedFolders.has(parsed[2])) await dbDelete(db, store, key);
        } else if (!valid.has(key)) await dbDelete(db, store, key);
      }
    }
  }

  async function doSync(account, options = {}) {
    const db = await openDb();
    const isActive = typeof options.isActive === 'function' ? options.isActive : () => { const m = runtime(); return !m?.active || m.active === account; };
    const progress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    let sourceFolders = Array.isArray(options.folders) ? options.folders : (Array.isArray(runtime()?.folders) ? runtime().folders : []);
    const display = Array.isArray(options.displayFolders) ? options.displayFolders.slice() : (Array.isArray(runtime()?.displayFolders) ? runtime().displayFolders.slice() : null);
    if (Array.isArray(display)) {
      const visible = folder => display.some(root => folder.name === root || (folder.delimiter && folder.name.startsWith(root + folder.delimiter)));
      sourceFolders = sourceFolders.filter(visible);
    }
    if (!sourceFolders.length) throw Error('尚未设置显示文件夹，无法缓存邮件');
    if (!isActive()) throw Error('邮箱账号已切换，已停止缓存');
    const tree = buildFolderTree(sourceFolders, display);
    const allowedFolders = new Set(tree.nodes.map(n => n.name));
    const selectable = tree.nodes.filter(n => n.selectable !== false);
    emitLog(account, '开始同步本地邮件缓存 · '+selectable.length+' 个可读取文件夹', { kind: 'cache' });
    const errors = [], mailRecords = new Map();
    let totalMails = 0, doneMails = 0, attachmentCount = 0, doneFolders = 0;
    const startedAt = Date.now();
    emitStatus(account, { phase: 'syncing', text: '正在缓存邮件 0/… · 读取目录列表', title: '正在把显示文件夹下的全部邮件缓存到本机' }, true);

    // Stage 1: cache every message's list metadata first (so folder counts and
    // hierarchy are updated even if a later attachment/content fetch fails).
    for (const folder of selectable) {
      if (!isActive()) throw Error('邮箱账号已切换，已停止缓存');
      try {
        const rec = await fetchAllMails(account, folder.name);
        mailRecords.set(folder.name, rec);
        totalMails += rec.items.length;
        emitLog(account, '读取目录列表 · '+folder.name+' · '+rec.items.length+' 封邮件', { kind: 'folder', folder: folder.name });
      } catch (e) {
        emitLog(account, '读取目录列表失败 · '+folder.name+' · '+e.message, { kind: 'folder', status: 'error', folder: folder.name });
        const old = await dbGet(db, STORE_MAILS, mailKey(account, folder.name));
        if (old) {
          mailRecords.set(folder.name, old);
          totalMails += Array.isArray(old.items) ? old.items.length : 0;
        }
        errors.push({ folder: folder.name, file: '邮件列表', message: '缓存列表失败：' + e.message });
      }
    }
    if (!isActive()) throw Error('邮箱账号已切换，已停止缓存');
    progress(`正在缓存邮件 0/${totalMails} · 读取邮件内容和附件…`);
    emitStatus(account, { phase: 'syncing', text: `正在缓存邮件 0/${totalMails} · 0/${selectable.length} 个文件夹`, title: '正在读取邮件内容、正文与全部附件' }, true);

    // Stage 2: cache full read-only inventory + attachment bytes for each mail.
    const validInv = new Set(), validAtt = new Set();
    for (const folder of selectable) {
      const rec = mailRecords.get(folder.name);
      if (!rec) continue;
      const items = Array.isArray(rec.items) ? rec.items : [];
      await runPool(items, ATTACHMENT_CONCURRENCY, async mail => {
        if (!isActive()) throw Error('邮箱账号已切换，已停止缓存');
        emitLog(account, '读取邮件 · '+folder.name+' · UID '+mail.uid+' · '+(mail.subject || '（无主题）'), { kind: 'mail', status: 'reading', folder: folder.name, uid: mail.uid, subject: mail.subject || '' });
        try {
          const result = await syncMessage(db, account, folder.name, mail);
          if (result.errors?.length) errors.push(...result.errors);
          attachmentCount += result.attachments || 0;
          validInv.add(inventoryKey(account, folder.name, mail.uid));
          const inv = await dbGet(db, STORE_INVENTORY, inventoryKey(account, folder.name, mail.uid));
          for (const file of inv?.data?.files || []) {
            const idx = Number(file.index);
            if (Number.isSafeInteger(idx) && idx >= 0) validAtt.add(attachmentKey(account, folder.name, mail.uid, idx));
          }
        } catch (e) {
          errors.push({ folder: folder.name, uid: mail.uid, subject: mail.subject || '', file: '邮件缓存', message: e.message });
          emitLog(account, '缓存邮件失败 · '+folder.name+' · UID '+mail.uid+' · '+e.message, { kind: 'mail', status: 'error', folder: folder.name, uid: mail.uid, subject: mail.subject || '' });
        }
        doneMails++;
        progress(`正在缓存邮件 ${doneMails}/${totalMails} · ${attachmentCount} 个附件…`);
        emitStatus(account, {
          phase: 'syncing', done: doneMails, total: totalMails, foldersDone: doneFolders, foldersTotal: selectable.length, attachments: attachmentCount,
          text: `正在缓存邮件 ${doneMails}/${totalMails} · ${doneFolders}/${selectable.length} 个文件夹 · ${attachmentCount} 个附件`,
          title: '正在把显示文件夹下的全部邮件和附件缓存到本机'
        });
      });
      if (!isActive()) throw Error('邮箱账号已切换，已停止缓存');
      // Do not replace a previously complete list with an empty record when list fetching failed before any cache existed.
      if (rec || mailRecords.has(folder.name)) {
        let saved = rec;
        if (!saved) saved = { items: [], total: 0, updatedAt: Date.now(), error: '' };
        await dbPut(db, STORE_MAILS, mailKey(account, folder.name), { version: VERSION, account, folder: folder.name, ...saved });
      }
      doneFolders++;
      emitStatus(account, { phase: 'syncing', done: doneMails, total: totalMails, foldersDone: doneFolders, foldersTotal: selectable.length, attachments: attachmentCount, text: `正在缓存邮件 ${doneMails}/${totalMails} · ${doneFolders}/${selectable.length} 个文件夹 · ${attachmentCount} 个附件`, title: '正在把显示文件夹下的全部邮件和附件缓存到本机' });
    }
    if (!isActive()) throw Error('邮箱账号已切换，已停止缓存');

    if (!errors.length) {
      try { await cleanupStale(db, account, allowedFolders, validInv, validAtt); }
      catch (e) { errors.push({ folder: '', file: '缓存清理', message: '旧缓存清理失败：' + e.message }); }
    }

    const countedNodes = tree.nodes.map(node => {
      const rec = mailRecords.get(node.name);
      return { ...node, count: node.selectable === false ? null : (rec ? (Array.isArray(rec.items) ? rec.items.length : 0) : node.count) };
    });
    const countedTree = buildFolderTree(countedNodes, display);
    const meta = {
      version: VERSION, account, display_folders: display,
      folders: countedTree.nodes, hierarchy: countedTree.hierarchy, roots: countedTree.roots,
      syncedAt: Date.now(), startedAt, status: errors.length ? 'partial' : 'ready',
      totalMails, totalFolders: selectable.length, totalFoldersInTree: countedTree.nodes.length,
      attachmentCount, errors: errors.slice(0, 200)
    };
    await dbPut(db, STORE_META, accountKey(account), meta);
    const keyFolders = selectable.map(folder => { const rec = mailRecords.get(folder.name); const items = Array.isArray(rec?.items) ? rec.items : []; return { name: folder.name, delimiter: folder.delimiter || '', selectable: true, mails: items.map(keyMailEntry) }; });
    await dbPut(db, STORE_KEYLISTS, accountKey(account), { version: VERSION, account, syncedAt: Date.now(), displayFolders: display, folders: keyFolders, totalMails, keys: keyFolders.flatMap(f => f.mails.map(m => m.key)) });
    if (errors.length) {
      emitStatus(account, {
        phase: 'partial', text: `本地缓存部分完成 · ${totalMails} 封邮件 · ${errors.length} 项失败`, title: `上次缓存：${statusTime(meta.syncedAt)}；部分邮件/附件缓存失败，点击刷新账号重试。首项：${errors[0]?.message || ''}`
      }, true);
    } else {
      emitStatus(account, {
        phase: 'ready', text: `本地缓存已就绪 · ${totalMails} 封邮件${attachmentCount ? ' · ' + attachmentCount + ' 个附件' : ''}`, title: `显示文件夹 ${selectable.length} 个（目录层级共 ${countedTree.nodes.length} 个节点），最后更新：${statusTime(meta.syncedAt)}；数据收集只读取此本地缓存`
      }, true);
    }
    return meta;
  }

  function syncInBackground(account, options = {}) {
    if (!account) return Promise.resolve(null);
    return syncKeyListInBackground(account, options).catch(e => {
      emitStatus(account, { phase: 'error', text: '邮件KEY缓存失败 · ' + e.message, title: e.message }, true);
      throw e;
    });
  }

  async function readMeta(account) {
    const db = await openDb();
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

  async function ensureSynced(account, options = {}) {
    const progress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    progress('正在后台并发缓存邮件KEY列表（不加载附件）…');
    await syncKeyListInBackground(account, options);
    const rec = await dbGet(await openDb(), STORE_KEYLISTS, accountKey(account));
    if (!rec) throw Error('本地邮件KEY缓存尚未完成，请刷新账号后重试');
    return rec;
  }

  async function scopesFor(account, roots) {
    const db = await openDb();
    const rec = await dbGet(db, STORE_KEYLISTS, accountKey(account));
    const meta = rec ? null : await readMeta(account);
    const folders = Array.isArray(rec?.folders) ? rec.folders : meta?.folders;
    if (!folders || !Array.isArray(folders) || !folders.length) return null;
    if (!Array.isArray(roots) || !roots.length) return [];
    return folderScope(folders, roots);
  }

  function issueOf(folder, mail, file, message) {
    return { folder, uid: mail?.uid, subject: mail?.subject || '', file, message };
  }

  async function supplementKeyList(account, db, scopeNodes, onProgress = () => {}) {
    const accountChanged = () => { const m = runtime(); return !!(m && m.active && m.active !== account); };
    let keyRecord = await dbGet(db, STORE_KEYLISTS, accountKey(account));
    let keyFolders = Array.isArray(keyRecord?.folders) ? keyRecord.folders.slice() : [];
    let keyMap = new Map(keyFolders.map(f => [f.name, f]));
    const missing = scopeNodes.filter(node => node.selectable !== false && !keyMap.has(node.name));
    if (!missing.length) return { keyRecord, keyFolders, keyMap };
    let aborted = false;
    const fetched = new Array(missing.length);
    await runPool(missing, KEY_CACHE_CONCURRENCY, async (node, idx) => {
      if (accountChanged()) { aborted = true; fetched[idx] = { aborted: true }; return; }
      onProgress('本地邮件KEY列表缺少目录，正在读取 ' + node.name + ' 邮件信息（不加载附件）…');
      try {
        const rec = await fetchAllMails(account, node.name);
        const mails = rec.items.map(keyMailEntry);
        fetched[idx] = { name: node.name, entry: { name: node.name, delimiter: node.delimiter || '', selectable: true, mails } };
        emitLog(account, '补充邮件KEY列表 · ' + node.name + ' · ' + mails.length + ' 封（未加载附件）', { kind: 'key-cache', folder: node.name });
      } catch (e) { fetched[idx] = { name: node.name, error: e.message }; }
    });
    if (aborted || accountChanged()) throw Error('邮箱账号已切换，已停止收集');
    const failure = fetched.find(x => x?.error);
    if (failure) throw Error('读取目录 ' + failure.name + ' 邮件信息失败：' + failure.error);
    await withKeyListLock(account, async () => {
      const latest = await dbGet(db, STORE_KEYLISTS, accountKey(account));
      const folders = Array.isArray(latest?.folders) ? latest.folders.slice() : keyFolders.slice();
      const map = new Map(folders.map(f => [f.name, f]));
      for (const item of fetched) if (item?.entry && !map.has(item.entry.name)) { folders.push(item.entry); map.set(item.entry.name, item.entry); }
      folders.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      const rec = { ...(latest || {}), version: VERSION, account, syncedAt: Date.now(),
        displayFolders: latest?.displayFolders ?? runtime()?.displayFolders ?? null, folders,
        ...(latest?.hierarchy ? { hierarchy: latest.hierarchy } : {}),
        totalMails: folders.reduce((n, f) => n + (f.mails?.length || 0), 0),
        keys: folders.flatMap(f => (f.mails || []).map(m => m.key)) };
      await dbPut(db, STORE_KEYLISTS, accountKey(account), rec);
      keyRecord = rec; keyFolders = folders; keyMap = map;
    });
    return { keyRecord, keyFolders, keyMap };
  }

  async function syncKeyListInBackground(account, options = {}) {
    if (!account) return Promise.resolve(null);
    if (keySyncs.has(account)) return keySyncs.get(account);
    const promise = (async () => {
      const db = await openDb();
      const isActive = typeof options.isActive === 'function' ? options.isActive : () => { const m = runtime(); return !m?.active || m.active === account; };
      let folders = Array.isArray(options.folders) ? options.folders.slice() : (Array.isArray(runtime()?.folders) ? runtime().folders.slice() : []);
      const display = Array.isArray(options.displayFolders) ? options.displayFolders.slice() : (Array.isArray(runtime()?.displayFolders) ? runtime().displayFolders.slice() : null);
      if (Array.isArray(display)) {
        const visible = folder => display.some(root => folder.name === root || (folder.delimiter && folder.name.startsWith(root + folder.delimiter)));
        folders = folders.filter(visible);
      }
      if (!folders.length) throw Error('尚未设置显示文件夹，无法缓存邮件索引');
      if (!isActive()) throw Error('邮箱账号已切换，已停止缓存');
      const tree = buildFolderTree(folders, display);
      const selectable = tree.nodes.filter(n => n.selectable !== false);
      const results = new Array(selectable.length);
      let done = 0, total = 0, aborted = false;
      emitStatus(account, { phase: 'syncing', text: '正在并发缓存邮件KEY索引 0/' + selectable.length + ' 个文件夹 · 不加载附件', title: '后台并发缓存邮件名、收件时间、发件人KEY列表（不加载附件）' }, true);
      emitLog(account, '开始后台并发缓存邮件KEY列表 · ' + selectable.length + ' 个文件夹 · 并发 ' + Math.min(KEY_CACHE_CONCURRENCY, selectable.length) + '（仅邮件名/时间/发件人，不加载附件）', { kind: 'key-cache' });
      await runPool(selectable, KEY_CACHE_CONCURRENCY, async (folder, index) => {
        if (!isActive()) { aborted = true; results[index] = { aborted: true }; return; }
        let result;
        try {
          const rec = await fetchAllMails(account, folder.name);
          const mails = rec.items.map(keyMailEntry);
          result = { folder, mails };
          emitLog(account, '缓存邮件KEY列表 · ' + folder.name + ' · ' + mails.length + ' 封邮件（未加载附件）', { kind: 'key-cache', folder: folder.name });
        } catch (e) {
          result = { folder, error: e.message };
          emitLog(account, '缓存邮件KEY列表失败 · ' + folder.name + ' · ' + e.message, { kind: 'key-cache', status: 'error', folder: folder.name });
        }
        results[index] = result;
        done++;
        total += result.mails ? result.mails.length : 0;
        emitStatus(account, { phase: 'syncing', text: '正在并发缓存邮件KEY索引 ' + done + '/' + selectable.length + ' 个文件夹 · ' + total + ' 封邮件', title: '后台并发缓存邮件KEY列表，不加载附件' });
      });
      if (aborted || !isActive()) throw Error('邮箱账号已切换，已停止缓存');
      const keyFolders = [], errors = [];
      for (let i = 0; i < selectable.length; i++) {
        const folder = selectable[i], result = results[i];
        if (!result) continue;
        if (result.mails) keyFolders.push({ name: folder.name, delimiter: folder.delimiter || '', selectable: true, mails: result.mails });
        else if (result.error) errors.push({ folder: folder.name, message: result.error });
      }
      const record = { version: VERSION, account, syncedAt: Date.now(), displayFolders: display, folders: keyFolders, hierarchy: tree.hierarchy, totalMails: total, keys: keyFolders.flatMap(f => f.mails.map(m => m.key)), errors };
      await withKeyListLock(account, async () => { await dbPut(db, STORE_KEYLISTS, accountKey(account), record); });
      emitStatus(account, { phase: errors.length ? 'partial' : 'ready', text: (errors.length ? '邮件KEY索引部分完成' : '邮件KEY索引已就绪') + ' · ' + total + ' 封邮件（未加载附件）', title: '仅缓存邮件名、收件时间、发件人KEY列表，不加载附件；数据收集命中缓存时直接使用解析结果' }, true);
      emitLog(account, '邮件KEY列表缓存完成 · ' + total + ' 封邮件' + (errors.length ? ' · ' + errors.length + ' 个文件夹失败' : '') + ' · 并发 ' + Math.min(KEY_CACHE_CONCURRENCY, selectable.length), { kind: 'key-cache', status: errors.length ? 'error' : 'done' });
      return record;
    })();
    keySyncs.set(account, promise);
    promise.catch(() => {}).finally(() => { if (keySyncs.get(account) === promise) keySyncs.delete(account); });
    return promise;
  }

  async function collectSubtree(account, root, onProgress = () => {}, logistics = false) {
    const accountChanged = () => { const m = runtime(); return !!(m && m.active && m.active !== account); };
    if (accountChanged()) throw Error('邮箱账号已切换，已停止收集');
    const roots = Array.isArray(root) ? root : [root];
    if (!roots.length) throw Error('请至少选择一个文件夹');
    const db = await openDb();
    let keyRecordInit = await dbGet(db, STORE_KEYLISTS, accountKey(account));
    const allFolders = runtime()?.folders?.length ? runtime().folders : (keyRecordInit?.folders || (await readMeta(account))?.folders || []);
    const scopeNodes = folderScope(allFolders, roots);
    const { keyRecord, keyFolders, keyMap } = await supplementKeyList(account, db, scopeNodes, onProgress);
    emitLog(account, '开始并发扫描所选文件夹 · ' + roots.join('、') + ' · 共 ' + scopeNodes.length + ' 个目录 · 并发 ' + MAIL_COLLECT_CONCURRENCY, { kind: 'scan', roots });
    const issues = [];
    const scopeStates = scopeNodes.map(node => {
      const state = { folder: node.name, selectable: node.selectable !== false, count: 0, bad: false, status: '', missing: false, items: [] };
      if (node.selectable === false) { state.status = 'container'; return state; }
      const entry = keyMap.get(node.name);
      if (!entry) {
        state.status = 'failed'; state.missing = true; state.bad = true;
        issues.push(issueOf(node.name, null, '本地缓存', '该目录尚未缓存邮件信息'));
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
    let completed = 0, aborted = false;
    await runPool(tasks, MAIL_COLLECT_CONCURRENCY, async (task, idx) => {
      if (accountChanged()) { aborted = true; results[idx] = { aborted: true }; return; }
      const { folder: name, mail } = task;
      const key = mail.key || mailKeyOf(mail);
      const mailLog = { kind: 'scan-mail', folder: name, uid: mail.uid, subject: mail.subject || '', key };
      let bundle, hit;
      try {
        const got = await withParsedKeyLock(account, key, async () => {
          let parsedRecord = await dbGet(db, STORE_PARSED, parsedKey(account, key));
          let b = parsedRecord?.generic;
          if (b) return { bundle: b, hit: true };
          b = await parseMailBundle(account, name, mail, 'generic', db, onProgress);
          const updated = { ...(parsedRecord || {}), key, updatedAt: Date.now(), subject: mail.subject || '', date: mail.date || '', from: mail.from || '', generic: b };
          await dbPut(db, STORE_PARSED, parsedKey(account, key), updated);
          return { bundle: b, hit: false };
        });
        bundle = got.bundle; hit = got.hit;
      } catch (e) { throw e; }
      if (accountChanged()) { aborted = true; results[idx] = { aborted: true }; return; }
      results[idx] = { folder: name, mail, bundle, hit, key, mailLog };
      completed++;
      const counts = bundle.counts || {};
      const qualifying = (Number(counts.excel_files) || 0) > 0 || (Number(counts.body_table_count) || 0) > 0;
      const outcome = hit ? '命中KEY缓存，直接返回解析结果' : 'KEY缓存不存在，已解析并更新缓存';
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
    const merged = mlMergeCollections(parts);
    merged.scope = folderReports;
    merged.issues = issues;
    merged.issue_count = issues.length;
    merged.matching_mail = scanned;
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

  async function collectLingyun(account, roots, onProgress = () => {}, rawRange = null) {
    if (typeof MLLingyun === 'undefined') throw Error('凌云商务规则未加载，请刷新页面');
    const accountChanged = () => { const m = runtime(); return !!(m && m.active && m.active !== account); };
    if (accountChanged()) throw Error('邮箱账号已切换');
    const range = mlNormalizeTimeRange(rawRange);
    const rootList = Array.isArray(roots) ? roots : [roots];
    const db = await openDb();
    let keyRecordInit = await dbGet(db, STORE_KEYLISTS, accountKey(account));
    const allFolders = runtime()?.folders?.length ? runtime().folders : (keyRecordInit?.folders || (await readMeta(account))?.folders || []);
    const scopeNodes = folderScope(allFolders, rootList);
    const { keyRecord, keyFolders, keyMap } = await supplementKeyList(account, db, scopeNodes, onProgress);
    const issues = [];
    const scopeStates = scopeNodes.map(node => {
      const state = { folder: node.name, selectable: node.selectable !== false, count: 0, bad: false, status: '', missing: false, items: [] };
      if (node.selectable === false) { state.status = 'container'; return state; }
      const entry = keyMap.get(node.name);
      if (!entry) {
        state.status = 'failed'; state.missing = true; state.bad = true;
        issues.push(issueOf(node.name, null, '本地缓存', '该目录尚未缓存邮件信息'));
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
    let aborted = false;
    await runPool(tasks, MAIL_COLLECT_CONCURRENCY, async (task, idx) => {
      if (accountChanged()) { aborted = true; results[idx] = { aborted: true }; return; }
      const { folder: name, mail, key, lingLog, info: baseInfo } = task;
      let got;
      try {
        got = await withParsedKeyLock(account, key, async () => {
          let parsedRecord = await dbGet(db, STORE_PARSED, parsedKey(account, key));
          let b = parsedRecord?.business;
          if (b) return { bundle: b, hit: true };
          b = await parseMailBundle(account, name, mail, 'business', db, onProgress);
          const updated = { ...(parsedRecord || {}), key, updatedAt: Date.now(), subject: mail.subject || '', date: mail.date || '', from: mail.from || '', business: b };
          await dbPut(db, STORE_PARSED, parsedKey(account, key), updated);
          return { bundle: b, hit: false };
        });
      } catch (e) { throw e; }
      if (accountChanged()) { aborted = true; results[idx] = { aborted: true }; return; }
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

  async function parseMailBundle(account, folderName, mail, mode, db, onProgress = () => {}) {
    const sent_at = normalizeSentAt(mail.date);
    let data = null, inventoryError = '';
    const oldInv = await dbGet(db, STORE_INVENTORY, inventoryKey(account, folderName, mail.uid));
    if (oldInv?.data && Array.isArray(oldInv.data.files) && Array.isArray(oldInv.data.body_html)) data = oldInv.data;
    if (!data) {
      try {
        const url = absoluteUrl('/api/modules/mail/file-inventory?' + new URLSearchParams({ account, folder: folderName, uid: String(mail.uid), tables: 'true', business: 'true', blobs: 'true' }));
        data = await responseJson(url, '邮件内容缓存', BLOB_TIMEOUT_MS);
      } catch (e) { inventoryError = e.message; }
    }
    const errors = [], attachments = [], parts = [], bodyTables = [];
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
    if (mode === 'business') {
      for (const html of htmlBodies) {
        try { const part = mlHtmlTableData(html, info, false, true); if (part.tables?.rows?.length) parts.push(part); }
        catch (e) { errors.push({ file: '邮件正文表格', message: e.message }); }
      }
    } else {
      for (const html of htmlBodies) if (/<table/i.test(String(html || ''))) bodyTables.push({ uid: mail.uid, subject: mail.subject || '', sent_at, html });
    }
    const files = Array.isArray(data.files) ? data.files : [];
    for (const file of files) {
      attachmentCount++;
      const index = Number(file?.index), fileName = file?.name || ('附件 ' + (Number(index) + 1));
      const diag = { index, name: fileName, inline: !!file?.inline, status: 'unsupported', message: '已扫描普通/内嵌附件：非 Excel 格式，未纳入汇总' };
      attachments.push(diag);
      if (!mlIsExcelFile(fileName)) continue;
      excelFiles++;
      if (!Number.isSafeInteger(index) || index < 0 || index > 10000) { diag.status = 'failed'; diag.message = '附件编号不合法，未解析'; errors.push({ file: fileName, message: diag.message }); continue; }
      try {
        let bytes = null;
        if (typeof file.blob_b64 === 'string') bytes = base64ToBytes(file.blob_b64).buffer;
        else {
          const oldAtt = await dbGet(db, STORE_ATTACHMENT, attachmentKey(account, folderName, mail.uid, index));
          if (oldAtt?.blob) bytes = await oldAtt.blob.arrayBuffer();
          else {
            const url = absoluteUrl('/api/modules/mail/attachment?' + new URLSearchParams({ account, folder: folderName, uid: String(mail.uid), index: String(index) }));
            const blob = await fetchBlob(url); bytes = await blob.arrayBuffer();
          }
        }
        if (!bytes?.byteLength) throw Error('缺少附件数据');
        onProgress('正在解析邮件表格：' + folderName + ' · ' + fileName + '…');
        const part = await mlParseExcelInWorker(bytes, { ...info, file: fileName, business: mode === 'business' });
        parts.push(part); parsedFiles++; diag.status = 'parsed'; diag.message = mode === 'business' ? '已解析 Excel 商务字段' : '已解析 Excel 表格';
      } catch (e) { diag.status = 'failed'; diag.message = e.message; errors.push({ file: fileName, message: e.message }); }
    }
    return { meta, parts, bodyTables, attachments, errors, counts: { excel_files: excelFiles, parsed_files: parsedFiles, attachment_count: attachmentCount, body_table_count: bodyTables.length } };
  }

  function getLogs(account) { return (logs.get(String(account || '')) || []).slice(); }
  function onLog(fn) { if (typeof fn !== 'function') return () => {}; logListeners.add(fn); return () => logListeners.delete(fn); }
  function clearLogs(account) { logs.delete(String(account || '')); }

  async function deleteAccount(account) {
    if (!account) return;
    const db = await openDb();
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
    collectSubtree, collectLingyun, deleteAccount, readMeta,
    syncKeyListInBackground, mailKeyOf,
    getKeyList: async account => await dbGet(await openDb(), STORE_KEYLISTS, accountKey(account)),
    getParsedMail: async (account, key) => await dbGet(await openDb(), STORE_PARSED, parsedKey(account, key)),
    log: emitLog, getLogs, onLog, clearLogs,
    paintStatus, statusOf: account => statuses.get(String(account || '')) || null
  };
})(globalThis);
