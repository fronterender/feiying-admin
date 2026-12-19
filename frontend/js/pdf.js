/* =========================================================
   PDF 批注 —— 仿 WPS「批注」模式
   pdf.js 渲染页面 + 透明文本层，区域框选确认后标记，右侧虚线引到批注卡。
   批注坐标存归一化比例（0~1），所以缩放后仍然对得上。
   ========================================================= */

const PDFV = {
  revisionRequest: null, revisionBusy: false, parentRevision: null, annotsLoadError: '', savedAnnots: [], savedFileDrop: [],
  remoteUrl: null, remoteError: '', remoteLoading: false,
  requestedId: null, requestedIdError: '', openSeq: 0, filesError: '',
  lib: null,          // pdfjsLib
  doc: null,          // PDFDocumentProxy
  cur: null,          // 当前文档 {id, name, size}
  annots: [],         // 全部批注（本系统写的）
  fileAnnots: [],     // PDF 文件里自带的批注（WPS / Adobe 加的，只读）
  pages: {},          // 页码 -> {sheet, width, height}
  zoom: 1.15,
  tool: "annot",      // 只有批注这一种标注方式
  annotMode: true,    // 批注模式：选中文字直接写批注
  hideAnnots: false,
  side: false,
  author: window.parent!==window ? "" : (localStorage.getItem("pd-author") || "李延平"),
  manualUser: null, manualUserBusy: false, userLookupBusy:false, userLookupError:'',
  docxIns: {},         // 本地插入：{ rid: [{ pos, text, at }] }
  docxComments: [],    // 本地批注：[{ id, rid, start, end, text, quote, author, at }]
  docxCaret: null,     // 光标：{ rid, pos, afterIns }
  docxTypingAt: 0,
  saveTimer: 0,
  rendering: false,
  pageNo: 1,
  demoPlaced: false,
  files: [],          // 文档列表（含 versions / current / pending）
  ver: 1,             // 当前打开的版本号
  pending: null,      // 待确认版本 {v, size, at}
  viewVer: null,      // 正在查看的历史版本（null = 当前版本）
  readonly: false,    // 查看历史版本时只读
  cmp: false,         // 是否处在比对视图
  cmpA: null,         // 比对左（旧版本）PDFDocumentProxy
  cmpB: null,         // 比对右（待确认）PDFDocumentProxy
  cmpZoom: 1,
  diff: [],           // 差异块
  externalVersions: null, // 父网页通过 postMessage 提供的版本列表 [{id,label}]
  externalVersionId: null, // 外部版本列表中当前选中项的 id
};

/* ---------------- 页面骨架 ---------------- */

function renderPdf() {
  const params = new URLSearchParams(location.search);
  // External query IDs are ignored. Only a backend-issued ID may scope a document.
  PDFV.requestedId=null;PDFV.requestedIdError='';
  // URLSearchParams already decodes encodeURIComponent once. Do not decode again:
  // signed source links may themselves contain % escapes.
  PDFV.remoteUrl = params.has('url') ? params.get('url') : null;
  PDFV.remoteError = ''; PDFV.remoteLoading = false;
  ++PDFV.openSeq;
  const content = document.getElementById("content");
  content.classList.add("pdf-mode");
  content.innerHTML = `
  <div class="pd-root">
    <input type="file" id="pd-first-file" class="pd-file-input" accept=".pdf,.docx,application/pdf" onchange="pdOnFirstFile(this)">
    <div class="pd-work" id="pd-work">
    <div class="pd-bar">
      <select class="pd-doc-switch" id="pd-doc-switch" aria-label="切换文档" onchange="pdOpenProject(this.value)"><option value="">未打开文档</option></select>
      <label class="pd-tool" id="pd-upload-version" for="pd-first-file" title="上传第一份文档">
        <svg viewBox="0 0 24 24"><path d="M12 16.4V4.6"/><path d="M8 8.6l4-4 4 4"/><path d="M4.6 19.4h14.8"/></svg>
        <span id="pd-upload-version-t">上传文档</span>
      </label>
      <input type="file" id="pd-ver-file" class="pd-file-input" accept=".pdf,.docx,application/pdf" onchange="pdOnVersionFile(this)">
      <span class="pd-ver" id="pd-ver" style="display:none" onclick="pdVerMenu()" title="切换版本查看">v1</span>
      <div class="pd-vermenu" id="pd-vermenu" style="display:none">
        <div class="pd-vermenu-hd">历史版本</div>
        <div id="pd-vermenu-list"></div>
      </div>
      <div class="pd-gap"></div>
      <div class="pd-pager">
        <button class="pd-tool" onclick="pdGoto(PDFV.pageNo-1)" title="上一页">‹</button>
        <input id="pd-pageno" value="1" onchange="pdGoto(parseInt(this.value,10))">
        <span>/ <b id="pd-pagetotal">1</b></span>
        <button class="pd-tool" onclick="pdGoto(PDFV.pageNo+1)" title="下一页">›</button>
      </div>
      <div class="pd-gap"></div>
      <div class="pd-zoom">
        <button class="pd-tool" onclick="pdZoom(-1)">−</button>
        <span class="pd-zoom-val" id="pd-zoomval">115%</span>
        <button class="pd-tool" onclick="pdZoom(1)">+</button>
      </div>
      <div class="pd-gap"></div>
      <div class="pd-annot-tools" role="group" aria-label="批注工具">
      <button class="pd-tool on" id="pd-t-annot" onclick="pdTool('annot')" title="拖框选择页面区域，确认后标记并批注">
        <svg viewBox="0 0 24 24"><path d="M20 12.5V19a1.6 1.6 0 0 1-1.6 1.6H5.6A1.6 1.6 0 0 1 4 19V5.6A1.6 1.6 0 0 1 5.6 4h6.9"/><path d="M15.6 4.4l4 4-7 7H8.6v-4l7-7z"/></svg>
        区域批注
      </button>
      <button class="pd-tool" id="pd-t-hide" onclick="pdToggleHide()" title="显示/隐藏全部批注">
        <svg viewBox="0 0 24 24"><path d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.6"/></svg>
        隐藏批注
      </button>
      <button class="pd-tool" id="pd-t-side" onclick="pdToggleSide()" title="批注管理">
        <svg viewBox="0 0 24 24"><path d="M4 5.6h16M4 12h10M4 18.4h7"/></svg>
        <span id="pd-side-lbl">批注管理</span> <b id="pd-count" style="font-weight:600">0</b>
      </button>
      <button class="pd-tool" id="pd-t-cm" onclick="pdDocxAddComment()" title="选中正文里的文字，给它写一条批注">
        <svg viewBox="0 0 24 24"><path d="M4 5.4h16v11.2H12l-4.4 3.4v-3.4H4z"/><path d="M8.4 9.4h7.2M8.4 12.6h4.6"/></svg>
        加批注
      </button>
      </div>
      <div class="pd-spacer"></div>
      <button type="button" class="pd-tool" id="pd-save-current" onclick="pdSaveCurrentVersion()" title="保存当前版本，版本号不变">保存</button>
      <button type="button" class="pd-tool" id="pd-save-new" onclick="pdSaveVersionAction('newVersion')" title="创建下一版本并切换到新版本">保存为新版本</button>
      <button class="pd-tool" onclick="pdExportPdf()" title="导出当前 PDF（包含当前批注及删除修改，无批注也可导出）">
        <svg viewBox="0 0 24 24"><path d="M12 3.6v11"/><path d="M8 10.6l4 4 4-4"/><path d="M4.6 17v2.4h14.8V17"/></svg>
        导出
      </button>
    </div>
    <div id="pd-ai-save-status" hidden role="status" aria-live="polite" style="padding:8px 16px;background:#f5f7fa;font-size:12px"><span data-ai-save-text></span> <button type="button" class="pd-tool" data-ai-save-retry hidden onclick="pdRetryAiSave()">重试保存</button></div>
    <div class="pd-verbar" id="pd-verbar" style="display:none">
      <b id="pd-verbar-t">待确认新版本</b>
      <span id="pd-verbar-s"></span>
      <div class="pd-spacer"></div>
      <button class="pd-tool" onclick="pdCompare()" id="pd-b-cmp">比对差异</button>
      <button class="pd-tool" onclick="pdDiscardVersion()">放弃</button>
    </div>
    <div class="pd-body">
      <div class="pd-stage" id="pd-stage" onscroll="pdOnScroll()">
        <div class="pd-empty" id="pd-empty">
          <div class="ic">PDF</div>
          <b>打开文档开始审阅</b>
          <div class="sub">支持 PDF 和 Word（.docx），上传后可批注并管理版本。</div>
          <button class="pd-tool primary" onclick="pdUploadFirst(null)">打开文档</button>
        </div>
        <div class="pd-doc" id="pd-doc" style="display:none"></div>
      </div>
      <aside class="pd-side" id="pd-side">
        <div class="pd-side-hd"><span id="pd-side-title">批注管理</span> <span class="n" id="pd-side-n">0 条</span>
          <button class="x" onclick="pdToggleSide(false)" title="收起">✕</button></div>
        <div class="pd-side-q-wrap" id="pd-side-q-wrap">
          <input class="pd-side-q" id="pd-side-q" placeholder="按关键字筛选批注和修订" oninput="pdFilterSide()">
        </div>
        <div id="pd-side-draft"></div>
        <div class="pd-list" id="pd-list"></div>
      </aside>
      <div class="pd-cmp" id="pd-cmp" style="display:none">
        <div class="pd-cmp-col">
          <div class="pd-cmp-hd"><b id="pd-cmp-a-t">旧版本</b><span id="pd-cmp-a-s"></span></div>
          <div class="pd-cmp-scroll" id="pd-cmp-a" onscroll="pdSyncScroll('a')"></div>
        </div>
        <div class="pd-cmp-col">
          <div class="pd-cmp-hd"><b id="pd-cmp-b-t">新版本</b><span id="pd-cmp-b-s"></span></div>
          <div class="pd-cmp-scroll" id="pd-cmp-b" onscroll="pdSyncScroll('b')"></div>
        </div>
        <aside class="pd-diff" id="pd-diff">
          <div class="pd-diff-hd">
            内容差异 <span id="pd-diff-n">0 处</span>
            <button class="x" onclick="pdCloseCompare()" title="退出比对">✕</button>
          </div>
          <div class="pd-diff-list" id="pd-diff-list"></div>
        </aside>
      </div>
    </div>
    </div>
  </div>`;
  pdInitLib();
  pdBlankDocument();
  pdSyncWho();void pdRefreshParentUser();
  if(PDFV.externalVersions?.length)pdVerBadge();
  const seq = PDFV.openSeq;
  pdLoadFiles().then(() => { if (seq === PDFV.openSeq && document.getElementById('pd-work')) return pdAfterLoad(); });
}

/* ---------------- pdf.js ---------------- */

function pdInitLib() {
  if (PDFV.lib || typeof pdfjsLib === "undefined") return;
  pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.js";
  PDFV.lib = pdfjsLib;
}

/* ---------------- 项目列表（第一层：项目 → 一份 PDF → 多个版本） ---------------- */

function pdShowHome() { pdShowWork(); pdShowEmpty(); }

function pdShowWork() {
  const home = document.getElementById("pd-home");
  const work = document.getElementById("pd-work");
  if (home) home.style.display = "none";
  if (work) work.style.display = "";
}

function pdBackHome() {
  if(PDFV.revisionBusy){pdToast('正在保存新版本，请稍候');return;}
  pdCloseCompare(true);
  PDFV.activeId = "";
  PDFV.cur = null;
  PDFV.doc = null;
  PDFV.annots = [];
  PDFV.pages = {};
  PDFV.pending = null;
  pdSyncUploadControl();const backCmp=document.getElementById('pd-t-cmp');if(backCmp)backCmp.style.display='none';
  pdShowWork();
  pdShowHome();
  pdLoadFiles().then(pdRenderHome);
}

function pdSyncUploadControl() {
  const ctl = document.getElementById("pd-upload-version");
  if (!ctl) return;
  const hasDoc = !!PDFV.cur;
  if (ctl.tagName === "LABEL") ctl.htmlFor = hasDoc ? "pd-ver-file" : "pd-first-file";
  ctl.title = hasDoc ? "上传当前文档的新版本" : "上传第一份文档";
  const label = document.getElementById("pd-upload-version-t");
  if (label) label.textContent = hasDoc ? "上传新版本" : "上传文档";
}

function pdBlankDocument() {
  pdMarqClear();
  Object.assign(PDFV,{hist:[],undoing:false,revisionRequest:null,annotsLoadError:'',savedAnnots:[],savedFileDrop:[],fileDrop:[],cur:null,doc:null,kind:'pdf',annots:[],fileAnnots:[],pages:{},pending:null,viewVer:null,readonly:false,unsaved:false,ver:0,docxModel:null,docxEdits:{},docxIns:{},docxComments:[],docxCaret:null,activeId:'',diff:[]});
  pdShowWork();pdShowEmpty();
  const doc=document.getElementById('pd-doc');if(doc)doc.innerHTML='';
  for(const id of ['pd-ver','pd-verbar','pd-vermenu','pd-side','pd-doc-switch']) { const el=document.getElementById(id);if(el)el.style.display='none'; }
  const bar=document.querySelector('.pd-bar');if(bar)bar.classList.remove('dx-mode','readonly');
  for(const id of ['pd-name','pd-fname','pd-list','pd-side-draft']) {const el=document.getElementById(id);if(el){el.textContent='';el.title='';}}
  const count=document.getElementById('pd-count');if(count)count.textContent='0';
  pdSyncUploadControl();const cmpBtn=document.getElementById('pd-t-cmp');if(cmpBtn)cmpBtn.style.display='none';
  const empty=document.getElementById('pd-empty');
  if(empty && PDFV.remoteError)empty.innerHTML=`<b>在线文档 加载失败</b><div class="sub">${escapeHtml(PDFV.remoteError)}</div><button type="button" class="pd-tool primary" onclick="pdLoadRemotePdf()">重新加载</button><button type="button" class="pd-tool" onclick="pdUploadFirst(null)">上传文档</button>`;
  else if(empty && PDFV.requestedId !== null)empty.innerHTML='<b>尚未上传文档</b><div class="sub">请上传 PDF 或 Word 文档。</div><button type="button" class="pd-tool primary" onclick="pdUploadFirst(null)">上传文档</button>';
}
/** Remote URL is authoritative; external query IDs never select local documents. */
async function pdAfterLoad() {
  pdRenderHome();
  if(PDFV.remoteUrl!==null)return pdLoadRemotePdf();
  if(PDFV.filesError){pdBlankDocument();pdToast(PDFV.filesError);return;}
  const openable=(PDFV.files||[]).filter(f=>(f.versions||[]).length || f.pending);
  const last=localStorage.getItem('pd-last');
  const selected=openable.find(f=>f.id===last)||openable[0];
  if(selected)return pdOpenProject(selected.id);
  pdBlankDocument();
}
async function pdImportResponse(response){
  const raw=await response.text();let result;
  try{result=JSON.parse(raw);}catch{
    if(response.status===422&&/Failed to deserialize[\s\S]*missing field [`'"]id[`'"]/.test(raw))return {legacyIdRequired:true};
    if(response.status===401||response.status===403)throw Error('PDF导入接口拒绝访问（HTTP '+response.status+'）');
    if(response.status===404||response.status===405)throw Error('当前运行服务不支持在线PDF导入，请手动运行新版后端');
    if(response.status===422)throw Error('PDF导入请求未通过参数校验（HTTP 422），请更新前后端，不是PDF内容错误');
    throw Error('PDF导入接口返回了非JSON响应（HTTP '+response.status+'），导入结果未确认，请核对服务；未自动重复导入');
  }
  if(!result||typeof result!=='object'||typeof result.success!=='boolean')throw Error('PDF导入响应结构不完整，结果未确认；未自动重复导入');
  if(!response.ok||!result.success)throw Error(result.message||'PDF导入失败（HTTP '+response.status+'）');
  return result;
}
async function pdRemoteInternalId(source){
  // Compatible with the new backend source ID. Never use external id/ID.
  if(!globalThis.crypto?.subtle)throw Error('旧后端需要内部来源标识，请手动运行新版后端');
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(source));
  return 'url-'+Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('').slice(0,60);
}
async function pdLoadRemotePdf() {
  if(PDFV.remoteLoading)return;
  const source=PDFV.remoteUrl,seq=PDFV.openSeq;
  try {
    const address=new URL(source);
    if(!['http:','https:'].includes(address.protocol)||address.username||address.password)throw Error('在线文档 地址必须是 HTTP(S) 文件链接');
  } catch(e) {PDFV.remoteError=e.message||'在线文档 地址无效';pdBlankDocument();return;}
  PDFV.remoteLoading=true;
  const empty=document.getElementById('pd-empty');if(empty)empty.innerHTML='<b>正在加载在线文档…</b><div class="sub">文件加载完成后自动显示，不会跳转页面。</div>';
  try {
    let response=await fetch(API_BASE+'/api/modules/pdf/import-url',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:source}),cache:'no-store'});
    let result=await pdImportResponse(response);
    if(seq!==PDFV.openSeq||source!==PDFV.remoteUrl||!document.getElementById('pd-work'))return;
    if(result.legacyIdRequired){
      // 422 deserialize failure proves the first request never entered the write handler.
      const internalId=await pdRemoteInternalId(source);
      if(seq!==PDFV.openSeq||source!==PDFV.remoteUrl)return;
      response=await fetch(API_BASE+'/api/modules/pdf/import-url',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:internalId,url:source}),cache:'no-store'});
      result=await pdImportResponse(response);
      if(seq!==PDFV.openSeq||source!==PDFV.remoteUrl)return;
      if(result.legacyIdRequired)throw Error('旧后端参数不兼容，请手动运行新版后端');
    }
    const id=result.data?.id;if(typeof id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(id))throw Error('未收到系统生成的文档标识，未打开其他文档');
    PDFV.requestedId=id;
    await pdLoadFiles();
    if(seq!==PDFV.openSeq||source!==PDFV.remoteUrl||id!==PDFV.requestedId)return;
    if(PDFV.filesError)throw Error(PDFV.filesError);
    const doc=(PDFV.files||[]).find(d=>d.id===id);
    if(!doc)throw Error('在线文档 已请求导入，但未读取到文档，请重新加载');
    PDFV.remoteLoading=false;
    return pdOpenProject(id);
  } catch(e) {
    if(seq===PDFV.openSeq && source===PDFV.remoteUrl){PDFV.remoteError=e.message;pdBlankDocument();pdToast('在线文档 加载失败：'+e.message);}
  } finally {if(seq===PDFV.openSeq && source===PDFV.remoteUrl)PDFV.remoteLoading=false;}
}
function pdRenderHome() {
  const select = document.getElementById('pd-doc-switch');
  if (!select) return;
  if(PDFV.requestedId !== null) { select.style.display='none';select.innerHTML='';return; }
  const files = (PDFV.files || []).filter(f => (f.versions || []).length || f.pending);
  select.innerHTML = '<option value="">切换文档</option>' + files.map(f => `<option value="${escapeHtml(f.id)}">${escapeHtml(f.pdf_name || f.name || '未命名文档')}</option>`).join('');
  select.value = PDFV.cur?.id || '';
  select.style.display = files.length ? '' : 'none';
}

// Legacy call compatibility: document upload no longer asks for a project name.
function pdNewProject() { pdUploadFirst(null); }

function pdOpenProject(id) {
  if(PDFV.requestedId!==null && id!==PDFV.requestedId)return;
  const f = (PDFV.files || []).find((x) => x.id === id);
  if (!f) { pdToast("文档不存在，请刷新后重试"); return; }
  // 有 pending 说明文件已经传上来了（只是还没点保存），直接打开预览
  if (!(f.versions || []).length && !f.pending) { pdUploadFirst(id); return; }
  pdShowWork();
  return pdOpenDoc(id, f.name, false);
}

/** 项目还没有 PDF：选一个文件，作为这个项目的 v1。 */
function pdUploadFirst(id) {
  if(PDFV.remoteLoading)return pdToast('正在加载在线文档，请稍候');
  if(PDFV.requestedIdError)return pdToast(PDFV.requestedIdError);
  if(PDFV.filesError)return pdToast('文档信息尚未读取成功，请刷新后再上传');
  if(PDFV.requestedId !== null) {
    if(PDFV.cur) {pdPickVersion();return;}
    id=PDFV.requestedId;
  }
  PDFV.firstFor = id;
  const el = document.getElementById("pd-first-file");
  if (el) { el.value = ""; el.click(); }
}

function pdAcceptable(f) {
  if (!f) return false;
  const n = String(f.name || "").toLowerCase();
  if (n.endsWith(".doc")) return false;
  return n.endsWith(".pdf") || n.endsWith(".docx");
}

async function pdOnFirstFile(input) {
  const f = input && input.files && input.files[0];
  let id = PDFV.firstFor;
  PDFV.firstFor = null;
  if (input) input.value = "";
  if (!f) return;
  if (!pdAcceptable(f)) { pdToast("只支持 PDF 和 Word（.docx）；老的 .doc 请先在 Word 里另存为 .docx"); return; }
  if (f.size > 200 * 1024 * 1024) { pdToast("文件超过 200MB"); return; }
  pdToast("上传中…");
  try {
    const r = await fetch(
      API_BASE + (id && (PDFV.files||[]).some(d=>d.id===id) ? "/api/modules/pdf/doc/" + encodeURIComponent(id) + "/file" : "/api/modules/pdf/upload") + "?name=" + encodeURIComponent(f.name) + (id ? '&id='+encodeURIComponent(id) : '') + "&operator=" + encodeURIComponent(PDFV.author || "") + "&role=" + encodeURIComponent("申请人"),
      { method: "POST", headers: { "Content-Type": "application/pdf" }, body: f },
    );
    const j = await r.json();
    if (!j.success) { pdToast(j.message || "上传失败"); return; }
    id = id || j.data?.id;
    if (!id) { pdToast("上传结果缺少文档信息，请刷新后查看"); return; }
    await pdLoadFiles();
    pdRenderHome();
    const meta = (PDFV.files || []).find((x) => x.id === id);
    pdShowWork();
    pdOpenDoc(id, meta ? meta.name : f.name, false);
    pdToast("已上传：" + f.name);
  } catch (e) {
    pdToast("上传失败：" + e.message);
  }
}

async function pdRenameProject(id) {
  const f = (PDFV.files || []).find((x) => x.id === id);
  const raw = prompt("新的文档名称", f ? f.name : "");
  if (raw === null) return;
  const name = raw.trim();
  if (!name) { pdToast("文档名称不能为空"); return; }
  try {
    const r = await fetch(API_BASE + "/api/modules/pdf/project/" + id, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name }),
    });
    const j = await r.json();
    if (!j.success) { pdToast(j.message || "改名失败"); return; }
    await pdLoadFiles();
    pdRenderHome();
    pdToast("已改名");
  } catch (e) {
    pdToast("改名失败：" + e.message);
  }
}

async function pdDelProject(id) {
  const f = (PDFV.files || []).find((x) => x.id === id);
  if (!confirm("删除文档「" + ((f && f.name) || "") + "」？PDF 和历史版本都会被删掉，不能恢复。")) return;
  try {
    const r = await fetch(API_BASE + "/api/modules/pdf/file/" + id, { method: "DELETE" });
    const j = await r.json();
    if (!j.success) { pdToast(j.message || "删除失败"); return; }
    await pdLoadFiles();
    pdRenderHome();
    pdToast("已删除");
  } catch (e) {
    pdToast("删除失败：" + e.message);
  }
}

/* ---------------- 项目列表 / 打开文档 ---------------- */

async function pdLoadFiles() {
  PDFV.filesError='';
  try {
    const scoped=PDFV.requestedId!==null?'?id='+encodeURIComponent(PDFV.requestedId):'';
    const res=await fetch(API_BASE+'/api/modules/pdf/files'+scoped,{cache:'no-store'});
    const j=await res.json();
    if(!j.success)throw Error(j.message||'文档信息读取失败');
    PDFV.files=j.data.files||[];
  } catch(e) {PDFV.files=[];PDFV.filesError='文档信息读取失败：'+e.message;}
}

function pdShowEmpty() {
  const e = document.getElementById("pd-empty");
  const d = document.getElementById("pd-doc");
  if (e) e.style.display = "";
  if (d) d.style.display = "none";
}

async function pdOpenDoc(id, name, fresh, viewVer) {
  if(typeof pdAiBeforeSwitch==='function'&&!await pdAiBeforeSwitch())return;
  if(PDFV.revisionBusy){pdToast('正在保存新版本，请等待保存结果后切换');return;}
  pdMarqClear();
  if(PDFV.requestedId!==null && id!==PDFV.requestedId)return;
  const seq=++PDFV.openSeq;
  // 上一个文档还没落盘的批注先按它自己的 id 写回去，再切换，免得串到新文档上
  await pdFlushDocxEdits();
  if(seq!==PDFV.openSeq)return;
  pdCloseCompare(true);
  const empty = document.getElementById("pd-empty");
  const docEl = document.getElementById("pd-doc");
  if (empty) empty.style.display = "none";
  if (docEl) { docEl.style.display = ""; docEl.innerHTML = ""; }
  PDFV.pages = {};PDFV.doc=null;PDFV.hist=[];PDFV.undoing=false;PDFV.activeId='';
  PDFV.annots = [];PDFV.revisionRequest=null;PDFV.savedAnnots=[];PDFV.savedFileDrop=[];PDFV.fileDrop=[];PDFV.annotsLoadError='正在读取已保存的批注';
  if(PDFV.saveTimer){clearTimeout(PDFV.saveTimer);PDFV.saveTimer=0;}
  PDFV.docxModel = null;
  // 换文档一律清干净：上一篇的批注/修订不能留在这里，否则读失败时会顶上来
  PDFV.docxEdits = {};
  PDFV.docxIns = {};
  PDFV.docxComments = [];
  PDFV.docxCaret = null;
  PDFV.docxHist = [];
  _sideWordData = [];
  PDFV.diff = null;
  const meta = (PDFV.files || []).find((f) => f.id === id);
  const pdfName = (meta && meta.pdf_name) || "";
  PDFV.cur = { id: id, name: name, pdfName: pdfName };
  PDFV.aiSaveStatus='';PDFV.aiSaveError='';const aiStatus=document.getElementById('pd-ai-save-status');if(aiStatus)aiStatus.hidden=true;
  PDFV.kind = (meta && meta.kind) === "docx" ? "docx" : "pdf";
  // 换文档就把侧栏的筛选词清掉，免得上一篇的关键字把这一篇的批注全过滤没了
  const _sq = document.getElementById("pd-side-q");
  if (_sq) {
    _sq.value = "";
    _sq.placeholder = PDFV.kind === "docx" ? "按关键字筛选批注和修订" : "按关键字筛选批注（内容 / 作者 / 页码）";
  }
  const curV = (meta && meta.current) || 1;
  PDFV.viewVer = viewVer && viewVer !== curV ? viewVer : null;
  PDFV.readonly = !!PDFV.viewVer||!!PDFV.externalHistoryView;
  PDFV.ver = PDFV.viewVer || curV;
  PDFV.pending = (meta && meta.pending) || null;
  // 还没点过「保存」的项目：文件只在 pending 位，current = 0
  PDFV.unsaved = !!(meta && meta.pending && !meta.current);
  PDFV.pageNo = 1;
  PDFV.demoPlaced = false;
  localStorage.setItem("pd-last", id);
  pdSyncUploadControl();
  const nm = document.getElementById("pd-name");
  if (nm) { nm.textContent = ''; nm.title = ''; nm.style.display='none'; }
  pdRenderHome();
  const fn = document.getElementById("pd-fname");
  if (fn) {
    fn.textContent = '';fn.title = '';fn.style.display = 'none';
  }
  const tb = document.querySelector(".pd-bar");
  if (tb) {
    tb.classList.toggle("dx-mode", PDFV.kind === "docx");
    tb.classList.toggle("readonly", !!PDFV.readonly);
  }
  pdSyncWho();
  pdVerBadge();
  pdVerBar();
  pdHideLabel();
  pdSetLoading(true);
  try {
    if (PDFV.kind === "docx") {
      await pdOpenDocxView();
    } else {
      pdInitLib();
      if (!PDFV.lib) throw new Error("pdf.js 没加载起来");
      const src = PDFV.unsaved ? "pending" : PDFV.ver;
      const loaded=await PDFV.lib.getDocument({ url: API_BASE + "/api/modules/pdf/file/" + id + "?v=" + src }).promise;
      if(seq!==PDFV.openSeq||PDFV.cur?.id!==id){loaded.destroy?.();return;}PDFV.doc=loaded;
      document.getElementById("pd-pagetotal").textContent = PDFV.doc.numPages;
      await pdLoadAnnots(id);if(seq!==PDFV.openSeq)return;
      await pdRenderAll();
    }
    if(!PDFV.readonly&&!PDFV.pending&&!PDFV.unsaved&&typeof pdEnsureAiVersion==='function'){try{await pdEnsureAiVersion();if(typeof pdSyncAiInitialParent==='function')await pdSyncAiInitialParent();}catch(e){pdToast('初始AI版本保存未完成：'+e.message);}}
    if (fresh) pdToast("已打开：" + name);
  } catch (e) {
    pdToast("打开失败：" + (e && e.message ? e.message : e));
    if(seq===PDFV.openSeq){PDFV.doc=null;pdShowEmpty();}
  } finally {
    if(seq===PDFV.openSeq){pdSetLoading(false);void pdRefreshParentUser();}
  }
}

/* ---------------- Word（.docx）预览 ---------------- */

async function pdFetchBytes(id, v) {
  const r = await fetch(API_BASE + "/api/modules/pdf/file/" + id + "?v=" + v);
  if (!r.ok) throw new Error("读取文件失败（" + r.status + "）");
  return r.arrayBuffer();
}

async function pdLoadDocxEdits() {
  if (!PDFV.cur) return;
  const want = PDFV.cur.id;
  try {
    if(!PDFV.readonly){const r = await fetch(API_BASE + "/api/modules/pdf/docx-edit/" + want);const j = await r.json();
      if (PDFV.cur?.id !== want) return;const d=(j&&j.success&&j.data)||{};
      PDFV.docxEdits=d.edits&&typeof d.edits==='object'?d.edits:{};PDFV.docxIns=d.ins&&typeof d.ins==='object'?d.ins:{};PDFV.docxComments=Array.isArray(d.comments)?d.comments:[];PDFV.docxEditVersion=d.version;PDFV.docxEditUpdated=d.updated;
    }
    const side=await fetch(API_BASE+'/api/modules/pdf/annots/'+encodeURIComponent(want)+'?v='+PDFV.ver,{cache:'no-store'});const saved=await side.json();
    if(PDFV.cur?.id!==want)return;
    if((PDFV.readonly||PDFV.docxEditVersion!==PDFV.ver||saved.data?.currentSaveId&&Date.parse(saved.data.updated)>=Date.parse(PDFV.docxEditUpdated||'1970-01-01'))&&saved.success&&Array.isArray(saved.data?.annots)&&(saved.data.docxEdits||saved.data.annots.some(a=>a.rid))){PDFV.docxComments=saved.data.annots.filter(a=>a.rid);}
    if((PDFV.readonly||PDFV.docxEditVersion!==PDFV.ver||saved.data?.currentSaveId&&Date.parse(saved.data.updated)>=Date.parse(PDFV.docxEditUpdated||'1970-01-01'))&&saved.success&&Array.isArray(saved.data?.annots)){
      if(saved.data.docxEdits&&typeof saved.data.docxEdits==='object')PDFV.docxEdits=saved.data.docxEdits;
      if(saved.data.docxIns&&typeof saved.data.docxIns==='object')PDFV.docxIns=saved.data.docxIns;
      for(const a of saved.data.annots){if(a.rid&&!PDFV.docxComments.some(c=>c.id===a.id))PDFV.docxComments.push(a);}
    }
  } catch (e) { /* 没有就当成空 */ }
}

let _docxSaveTimer = null;
// 待落盘的快照：带上当时的 id。切文档后定时器如果还按 PDFV.cur.id 取，就会把
// A 文档的批注写到 B 文档里（右侧「批注与修订」串成别的项目，就是这么来的）。
let _docxSaveTarget = null;

// 立刻落盘。切文档、保存新版本、关页面前都先调它，保证顺序确定。
function pdFlushDocxEdits() {
  if (_docxSaveTimer) { clearTimeout(_docxSaveTimer); _docxSaveTimer = null; }
  const t = _docxSaveTarget;
  _docxSaveTarget = null;
  if (!t || !t.id) return Promise.resolve();
  return fetch(API_BASE + "/api/modules/pdf/docx-edit/" + t.id, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    keepalive: true,
    body: JSON.stringify({
      version:t.version,
      edits: t.edits || {},
      ins: t.ins || {},
      comments: t.comments || [],
      author: t.author || "",
    }),
  }).catch(() => {});
}

function pdSaveDocxEdits() {
  if (!PDFV.cur) return;
  _docxSaveTarget = {
    id: PDFV.cur.id,
    version:PDFV.ver,
    edits: PDFV.docxEdits || {},
    ins: PDFV.docxIns || {},
    comments: PDFV.docxComments || [],
    author: PDFV.author,
  };
  if (_docxSaveTimer) clearTimeout(_docxSaveTimer);
  _docxSaveTimer = setTimeout(() => { pdFlushDocxEdits(); }, 500);
}

window.addEventListener("beforeunload", () => { pdFlushDocxEdits(); });

/* ---------------- 审阅人（批注 / 删除修订的署名） ---------------- */

const PD_WHO_ICON =
  '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.4"/><path d="M5.4 20c0-3.4 3-5.6 6.6-5.6s6.6 2.2 6.6 5.6"/></svg>';

async function pdManualAnnotationUser(){
  if(window.parent===window)return {name:PDFV.author||'审阅人'};
  PDFV.manualUser=null;pdSyncWho();
  const bridge=window.PDFMessageBridge;if(typeof bridge?.getCurrentUser!=='function')throw Error('父容器人员查询组件未加载，评注草稿已保留，请刷新页面');
  const user=await bridge.getCurrentUser();
  if(!user||typeof user.name!=='string'||!user.name.trim())throw Error('尚未取得父容器登录用户姓名，评注草稿已保留');
  return {name:user.name.trim()};
}
function pdManualAnnotationContext(){return {id:PDFV.cur?.id,version:PDFV.ver||1,seq:PDFV.openSeq,doc:PDFV.doc,kind:PDFV.kind,externalVersionId:PDFV.externalVersionId};}
function pdManualAnnotationCheck(c){
  if(!c.id||PDFV.cur?.id!==c.id||(PDFV.ver||1)!==c.version||PDFV.openSeq!==c.seq||PDFV.doc!==c.doc||PDFV.kind!==c.kind||PDFV.externalVersionId!==c.externalVersionId||PDFV.readonly||PDFV.cmp||PDFV.revisionBusy)throw Error('查询人员期间文档或版本已变化，未提交评注，请在当前文档重新操作');
}
function pdUseManualUser(user){PDFV.manualUser=user;PDFV.author=user.name;PDFV.userLookupError='';pdSyncWho();
  // Update draft headers only: rebuilding cards would lose focus or typed content.
  for(const a of PDFV.annots||[])if(a.draft&&!a.author){const card=document.querySelector('.pd-card[data-id="'+a.id+'"]');const who=card?.querySelector('.pd-card-who'),avatar=card?.querySelector('.pd-avatar');if(who)who.textContent=user.name;if(avatar)avatar.textContent=user.name.slice(0,1);}
}
async function pdRefreshParentUser(){
  // Toolbar author badge is intentionally omitted; annotation authors still resolve from the parent.
  if(window.parent===window||PDFV.userLookupBusy||typeof window.PDFMessageBridge?.getCurrentUser!=='function')return;
  const seq=PDFV.openSeq;PDFV.userLookupBusy=true;PDFV.userLookupError='';pdSyncWho();
  try{const user=await window.PDFMessageBridge.getCurrentUser();if(seq===PDFV.openSeq)pdUseManualUser(user);}
  catch(e){if(seq===PDFV.openSeq){PDFV.userLookupError=e.message;PDFV.manualUser=null;pdSyncWho();}}
  finally{PDFV.userLookupBusy=false;pdSyncWho();if(seq!==PDFV.openSeq&&PDFV.cur)void pdRefreshParentUser();}
}
function pdSyncWho() {
  const b = document.getElementById("pd-who");
  if (!b || b.querySelector("input")) return;
  let t = document.getElementById("pd-who-t");
  if (!t) {
    b.innerHTML = PD_WHO_ICON + '<span id="pd-who-t"></span>';
    t = document.getElementById("pd-who-t");
  }
  const embedded=window.parent!==window;
  t.textContent = embedded?(PDFV.manualUser?.name||(PDFV.userLookupBusy?'正在查询登录用户…':PDFV.userLookupError?'用户查询失败，点击重试':'待查询登录用户')):(PDFV.author||'审阅人');
  b.title = embedded?(PDFV.userLookupError||'文档打开时自动查询父容器登录用户，提交评注时再次核对；点击可重新查询'):'审阅人：'+(PDFV.author||'')+'\n批注和删除修订都记在这个名字下，点击可改';
}

function pdEditAuthor() {
  if(window.parent!==window){void pdRefreshParentUser();return;}
  const b = document.getElementById("pd-who");
  if (!b || b.querySelector("input")) return;
  const old = PDFV.author || "";
  b.textContent = "";
  b.innerHTML = PD_WHO_ICON;
  const inp = document.createElement("input");
  inp.className = "pd-who-in";
  inp.maxLength = 24;
  inp.value = old;
  inp.placeholder = "审阅人姓名";
  b.appendChild(inp);
  b.classList.add("editing");
  inp.focus();
  inp.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const v = save ? String(inp.value || "").trim().slice(0, 24) : old;
    PDFV.author = v || old || "李延平";
    try { localStorage.setItem("pd-author", PDFV.author); } catch (e) { /* 隐私模式忽略 */ }
    b.classList.remove("editing");
    b.innerHTML = PD_WHO_ICON + '<span id="pd-who-t"></span>';
    pdSyncWho();
    // 已有的删除标记重新落一次，让服务端记录的署名也跟上
    if (save && PDFV.kind === "docx" && PDFV.cur && Object.keys(PDFV.docxEdits || {}).length) pdSaveDocxEdits();
    if (save) pdToast("审阅人已改为：" + PDFV.author);
  };
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
    e.stopPropagation();
  });
  inp.addEventListener("blur", () => finish(true));
}

function pdRenderDocxAgain() {
  const box = document.getElementById("pd-doc");
  if (!box || !PDFV.docxModel) return;
  // 重渲染会把整篇 DOM 换掉，先记住焦点在这儿，否则打完一个字焦点就丢了
  const ae = document.activeElement;
  const hadFocus = !!(ae && ae.closest && ae.closest("#pd-doc"));
  const out = DOCX.render(box, PDFV.docxModel, PDFV.docxEdits, PDFV.docxIns, PDFV.author, PDFV.docxComments);
  if (PDFV.hideAnnots) out.wrap.classList.add("dx-hide");
  pdDocxEditable();
  if (hadFocus) pdDocxPlaceCaret(PDFV.docxCaret);
  if (PDFV.side) pdRenderSideWord(true);
  const cnt = document.getElementById("pd-count");
  if (cnt) {
    try { cnt.textContent = String(pdSideWordCollect().length); }
    catch (e) { cnt.textContent = String(out.count); }
  }
}

function pdOffsetIn(el, container, offset) {
  const r = document.createRange();
  r.selectNodeContents(el);
  try { r.setEnd(container, offset); } catch (e) { return (el.textContent || "").length; }
  return r.toString().length;
}

/** 选中正文里的一段文字，按 Delete：就地标成删除（红删除线），并记到服务端 */
function pdDocxDeleteSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
  const paper = document.querySelector("#pd-doc .dx-paper");
  if (!paper) return false;
  const range = sel.getRangeAt(0);
  if (!paper.contains(range.startContainer) && !paper.contains(range.endContainer)) return false;

  const edits = PDFV.docxEdits || (PDFV.docxEdits = {});
  const snap = JSON.stringify({ edits: JSON.parse(JSON.stringify(edits)), ins: PDFV.docxIns || {} });
  let firstRid = -1, firstPos = 0;
  let touched = 0;
  for (const el of paper.querySelectorAll(".dx-r")) {
    if (el.getAttribute("data-deldoc") === "1") continue;
    if (!range.intersectsNode(el)) continue;
    const rid = Number(el.getAttribute("data-rid"));
    const src = pdDocxRunSrc(rid);
    if (!rid || !src.length) continue;
    const box = document.createRange();
    box.selectNodeContents(el);
    const coversStart = range.compareBoundaryPoints(Range.START_TO_START, box) <= 0;
    const coversEnd = range.compareBoundaryPoints(Range.END_TO_END, box) >= 0;
    const s = coversStart ? 0 : pdDocxShowToModel(rid, pdOffsetIn(el, range.startContainer, range.startOffset)).pos;
    if (firstRid < 0) { firstRid = rid; firstPos = s; }
    const e = coversEnd ? src.length : pdDocxShowToModel(rid, pdOffsetIn(el, range.endContainer, range.endOffset)).pos;
    if (e <= s) continue;
    (edits[rid] || (edits[rid] = [])).push([s, e, new Date().toISOString()]);
    touched++;
  }
  if (!touched) return false;
  if (!Array.isArray(PDFV.docxHist)) PDFV.docxHist = [];
  PDFV.docxHist.push(snap);
  PDFV.docxTypingAt = 0;
  if (PDFV.docxHist.length > 40) PDFV.docxHist.shift();
  sel.removeAllRanges();
  if (firstRid > 0) PDFV.docxCaret = { rid: firstRid, pos: firstPos, afterIns: false };
  pdRenderDocxAgain();
  pdSaveDocxEdits();
  pdToast("已删除（红删除线），导出后在 Word/WPS 里也是修订");
  return true;
}

/* ---------------- Word：直接在正文里新增内容（插入修订） ---------------- */

function pdDocxEditable() {
  const paper = document.querySelector("#pd-doc .dx-paper");
  if (!paper) return;
  if (PDFV.kind === "docx" && !PDFV.hideAnnots && !PDFV.readonly) {
    paper.setAttribute("contenteditable", "true");
    paper.setAttribute("spellcheck", "false");
  } else {
    paper.removeAttribute("contenteditable");
    paper.removeAttribute("spellcheck");
  }
}

function pdDocxRunSrc(rid) {
  const m = PDFV.docxModel;
  if (!m || !m.runText) return "";
  return m.runText.get(Number(rid)) || "";
}

/** 这个 run 现在应该显示成什么样（插入的加上、被删的仍留着） */
function pdDocxShown(rid) {
  const src = pdDocxRunSrc(rid);
  const cuts = (PDFV.docxEdits || {})[rid] || [];
  const adds = (PDFV.docxIns || {})[rid] || [];
  return DOCX.layoutRun(src, cuts, adds).map((x) => x.t).join("");
}

/** 显示出来的第 disp 个字 → 原文里的位置 */
function pdDocxShowToModel(rid, disp) {
  const src = pdDocxRunSrc(rid);
  const parts = DOCX.layoutRun(
    src,
    (PDFV.docxEdits || {})[rid] || [],
    (PDFV.docxIns || {})[rid] || [],
  );
  let acc = 0, model = 0;
  for (const p of parts) {
    const len = p.t.length;
    if (disp <= acc + len) {
      if (p.k === "ins") return { pos: model, afterIns: true };
      return { pos: model + (disp - acc), afterIns: false };
    }
    acc += len;
    if (p.k !== "ins") model += len;
  }
  return { pos: model, afterIns: true };
}

function pdDocxSpot(el, node, off) {
  const rr = document.createRange();
  rr.selectNodeContents(el);
  let disp = 0;
  try { rr.setEnd(node, off); disp = rr.toString().length; } catch (e) { return null; }
  const rid = Number(el.getAttribute("data-rid"));
  if (!rid) return null;
  const m = pdDocxShowToModel(rid, disp);
  return { rid, pos: m.pos, afterIns: m.afterIns };
}

function pdDocxCaretFromSelection() {
  const sel = window.getSelection();
  const paper = document.querySelector("#pd-doc .dx-paper");
  if (!sel || !sel.rangeCount || !paper) return null;
  const r = sel.getRangeAt(0);
  if (!paper.contains(r.startContainer)) return null;
  const host = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer;
  const el = host && host.closest ? host.closest(".dx-r") : null;
  if (el) return pdDocxSpot(el, r.startContainer, r.startOffset);
  const runs = [...paper.querySelectorAll(".dx-r")];
  if (!runs.length) return null;
  const next = runs.find((x) => x.compareDocumentPosition(r.startContainer) & Node.DOCUMENT_POSITION_FOLLOWING);
  const pick = next || runs[runs.length - 1];
  return { rid: Number(pick.getAttribute("data-rid")), pos: 0, afterIns: false };
}

function pdDocxCaretDom(el, pos, afterIns) {
  // 先单独找 pos 这个位置上的插入片段：afterIns 时要把光标放到插入文字的末尾，
  // 不能等到主循环里按原文长度判断，否则永远停在插入片段的前面（打完字光标跳回开头）
  if (afterIns) {
    const wk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let counted0 = 0, n0 = null;
    while ((n0 = wk.nextNode())) {
      const isIns0 = !!(n0.parentElement && n0.parentElement.closest(".dx-ins"));
      if (isIns0) {
        if (counted0 === pos) return [n0, n0.nodeValue.length];
        continue;
      }
      counted0 += n0.nodeValue.length;
    }
  }
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let counted = 0, node = null, head = null;
  while ((node = walker.nextNode())) {
    const isIns = !!(node.parentElement && node.parentElement.closest(".dx-ins"));
    const len = node.nodeValue.length;
    if (isIns) continue;
    if (len > 0 && counted + len >= pos) return [node, pos - counted];
    counted += len;
    if (!head && counted === pos) head = [node, len];
  }
  if (head) return head;
  return [el, el.childNodes.length];
}

function pdDocxPlaceCaret(c) {
  if (!c) return;
  const paper = document.querySelector("#pd-doc .dx-paper");
  if (paper && paper.getAttribute("contenteditable") === "true" && document.activeElement !== paper) {
    paper.focus({ preventScroll: true });
  }
  const el = document.querySelector(`#pd-doc .dx-r[data-rid="${c.rid}"]`);
  if (!el) return;
  const spot = pdDocxCaretDom(el, c.pos | 0, !!c.afterIns);
  if (!spot) return;
  try {
    const sel = window.getSelection();
    const r = document.createRange();
    r.setStart(spot[0], spot[1]);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  } catch (e) { /* 位置失效就算了 */ }
}

function pdDocxPushUndo() {
  if (!Array.isArray(PDFV.docxHist)) PDFV.docxHist = [];
  const now = Date.now();
  // 连续打字算一步，别一下攒出几十步
  if (PDFV.docxTypingAt && now - PDFV.docxTypingAt < 1200) return;
  PDFV.docxHist.push(JSON.stringify({
    edits: JSON.parse(JSON.stringify(PDFV.docxEdits || {})),
    ins: JSON.parse(JSON.stringify(PDFV.docxIns || {})),
  }));
  if (PDFV.docxHist.length > 60) PDFV.docxHist.shift();
  PDFV.docxTypingAt = now;
}

function pdDocxInsertText(text) {
  const c = PDFV.docxCaret;
  if (!c || !text) return false;
  const rid = Number(c.rid);
  if (!rid) return false;
  const src = pdDocxRunSrc(rid);
  const pos = Math.max(0, Math.min(src.length, c.pos | 0));
  pdDocxPushUndo();
  const ins = PDFV.docxIns || (PDFV.docxIns = {});
  const arr = ins[rid] || (ins[rid] = []);
  const hit = arr.find((x) => (x.pos | 0) === pos);
  if (hit) hit.text += text;
  else arr.push({ pos, text, at: new Date().toISOString() });
  PDFV.docxCaret = { rid, pos, afterIns: true };
  pdRenderDocxAgain();
  pdDocxPlaceCaret(PDFV.docxCaret);
  pdSaveDocxEdits();
  return true;
}

function pdDocxBackspace() {
  const c = PDFV.docxCaret;
  if (!c) return;
  const rid = Number(c.rid);
  const arr = (PDFV.docxIns || {})[rid] || [];
  const hit = arr.find((x) => (x.pos | 0) === (c.pos | 0) && x.text);
  if (hit) {
    pdDocxPushUndo();
    hit.text = hit.text.slice(0, -1);
    if (!hit.text) {
      const list = PDFV.docxIns[rid];
      list.splice(list.indexOf(hit), 1);
      if (!list.length) delete PDFV.docxIns[rid];
    }
    PDFV.docxCaret = { rid, pos: c.pos | 0, afterIns: true };
    pdRenderDocxAgain();
    pdDocxPlaceCaret(PDFV.docxCaret);
    pdSaveDocxEdits();
    return;
  }
  if ((c.pos | 0) <= 0) return;
  const delEl = document.querySelector(`#pd-doc .dx-r[data-rid="${rid}"]`);
  if (delEl && delEl.getAttribute("data-deldoc") === "1") return;   // 文档里本来就删掉了，别再叠一层
  pdDocxPushUndo();
  const edits = PDFV.docxEdits || (PDFV.docxEdits = {});
  (edits[rid] || (edits[rid] = [])).push([c.pos - 1, c.pos, new Date().toISOString()]);
  PDFV.docxCaret = { rid, pos: (c.pos | 0) - 1, afterIns: false };
  pdRenderDocxAgain();
  pdDocxPlaceCaret(PDFV.docxCaret);
  pdSaveDocxEdits();
}

function pdDocxDeleteForward() {
  const c = PDFV.docxCaret;
  if (!c) return;
  const rid = Number(c.rid);
  const arr = (PDFV.docxIns || {})[rid] || [];
  const hit = arr.find((x) => (x.pos | 0) === (c.pos | 0) && x.text);
  if (hit) {
    pdDocxPushUndo();
    hit.text = hit.text.slice(1);
    if (!hit.text) {
      const list = PDFV.docxIns[rid];
      list.splice(list.indexOf(hit), 1);
      if (!list.length) delete PDFV.docxIns[rid];
    }
    PDFV.docxCaret = { rid, pos: c.pos | 0, afterIns: true };
    pdRenderDocxAgain();
    pdDocxPlaceCaret(PDFV.docxCaret);
    pdSaveDocxEdits();
    return;
  }
  const src = pdDocxRunSrc(rid);
  if ((c.pos | 0) >= src.length) return;
  const delEl = document.querySelector(`#pd-doc .dx-r[data-rid="${rid}"]`);
  if (delEl && delEl.getAttribute("data-deldoc") === "1") return;
  pdDocxPushUndo();
  const edits = PDFV.docxEdits || (PDFV.docxEdits = {});
  (edits[rid] || (edits[rid] = [])).push([c.pos, c.pos + 1, new Date().toISOString()]);
  PDFV.docxCaret = { rid, pos: c.pos | 0, afterIns: false };
  pdRenderDocxAgain();
  pdDocxPlaceCaret(PDFV.docxCaret);
  pdSaveDocxEdits();
}

/** 浏览器把字插进 DOM 之后：跟模型比一比，把多出来的字记成插入修订 */
function pdDocxAfterInput() {
  const paper = document.querySelector("#pd-doc .dx-paper");
  if (!paper) return;
  const spot = pdDocxCaretFromSelection();
  const c = spot || PDFV.docxCaret;
  if (!c) return;
  const el = paper.querySelector(`.dx-r[data-rid="${c.rid}"]`);
  if (!el) return;
  const actual = el.textContent || "";
  const expected = pdDocxShown(c.rid);
  if (actual === expected) return;
  const minLen = Math.min(actual.length, expected.length);
  let p = 0;
  while (p < minLen && actual[p] === expected[p]) p++;
  let suf = 0;
  while (suf < minLen - p && actual[actual.length - 1 - suf] === expected[expected.length - 1 - suf]) suf++;
  const added = actual.slice(p, actual.length - suf);
  const gone = expected.slice(p, expected.length - suf);
  if (!added && !gone) return;
  if (!added) {
    // 只少不多（输入法里的退格之类）：按原样恢复
    pdRenderDocxAgain();
    pdDocxPlaceCaret(PDFV.docxCaret);
    return;
  }
  const base = pdDocxShowToModel(c.rid, p);
  // 选中一段直接打字 = 替换：被覆盖的原文标成删除
  if (gone) {
    const tail = pdDocxShowToModel(c.rid, expected.length - suf);
    if (tail.pos > base.pos) {
      pdDocxPushUndo();
      const edits = PDFV.docxEdits || (PDFV.docxEdits = {});
      (edits[c.rid] || (edits[c.rid] = [])).push([base.pos, tail.pos, new Date().toISOString()]);
    }
  }
  PDFV.docxCaret = { rid: c.rid, pos: base.pos, afterIns: base.afterIns };
  pdDocxInsertText(added);
}

/* ---------------- 悬停看修订是谁改的（仿 WPS 提示） ---------------- */

function pdTipShow(el) {
  let tip = document.getElementById("dx-tip");
  if (!tip) {
    tip = document.createElement("div");
    tip.id = "dx-tip";
    tip.className = "dx-tip";
    document.body.appendChild(tip);
  }
  const kind = el.classList.contains("dx-ins") ? "插入" : "删除";
  const who = el.getAttribute("data-who") || PDFV.author || "审阅人";
  const at = el.getAttribute("data-at") || "";
  const when = at ? DOCX.fmtDate(at) : "";
  tip.innerHTML =
    `<div class="dx-tip-h"><b>${escapeHtml(who)}</b>${when ? " " + escapeHtml(when) : ""} ${kind}:</div>` +
    `<div class="dx-tip-b">${escapeHtml(el.textContent || "")}</div>`;
  tip.style.display = "block";
  const r = el.getBoundingClientRect();
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  let left = r.left;
  if (left + tw > window.innerWidth - 12) left = window.innerWidth - tw - 12;
  left = Math.max(8, left);
  let top = r.bottom + 6;
  if (top + th > window.innerHeight - 8) top = Math.max(8, r.top - th - 6);
  tip.style.left = left + "px";
  tip.style.top = top + "px";
}

function pdTipHide() {
  const tip = document.getElementById("dx-tip");
  if (tip) tip.style.display = "none";
}

function pdCmTipShow(el) {
  const id = (el.getAttribute("data-cm") || "").split(",")[0].trim();
  if (!id) return;
  const mine = (PDFV.docxComments || []).find((c) => c.id === id);
  const c = mine || ((PDFV.docxModel && PDFV.docxModel.comments && PDFV.docxModel.comments.get(String(id))) || null);
  if (!c) return;
  let tip = document.getElementById("dx-tip");
  if (!tip) {
    tip = document.createElement("div");
    tip.id = "dx-tip";
    tip.className = "dx-tip";
    document.body.appendChild(tip);
  }
  const who = c.author || PDFV.author || "审阅人";
  const at = c.at || c.date || "";
  const when = at ? DOCX.fmtDate(at) : "";
  tip.innerHTML =
    `<div class="dx-tip-h"><b>${escapeHtml(who)}</b>${when ? " " + escapeHtml(when) : ""} 批注:</div>` +
    `<div class="dx-tip-b">${escapeHtml(c.text || "（无内容）")}</div>`;
  tip.style.display = "block";
  const r = el.getBoundingClientRect();
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  let left = r.left;
  if (left + tw > window.innerWidth - 12) left = window.innerWidth - tw - 12;
  left = Math.max(8, left);
  let top = r.bottom + 6;
  if (top + th > window.innerHeight - 8) top = Math.max(8, r.top - th - 6);
  tip.style.left = left + "px";
  tip.style.top = top + "px";
}

document.addEventListener("mouseover", (e) => {
  if (PDFV.kind !== "docx") return;
  const t = e.target;
  const cmr = t && t.closest ? t.closest(".dx-cmr") : null;
  if (cmr && !t.closest(".dx-ins, .dx-del")) { pdCmTipShow(cmr); return; }
  const hit = t && t.closest ? t.closest(".dx-ins, .dx-del") : null;
  if (hit) pdTipShow(hit);
  else pdTipHide();
}, true);
document.addEventListener("scroll", pdTipHide, true);

document.addEventListener("selectionchange", () => {
  if (PDFV.kind !== "docx" || !PDFV.docxModel) return;
  const c = pdDocxCaretFromSelection();
  if (c) PDFV.docxCaret = c;
  if (PDFV.hideAnnots) return;
  const tip = document.getElementById("dx-tip");
  if (tip && tip.style.display === "block") {
    const t = window.getSelection();
    if (!t || !t.anchorNode) pdTipHide();
  }
});

document.addEventListener("beforeinput", (e) => {
  if (PDFV.kind !== "docx") return;
  const t = e.target;
  if (!t || !t.closest || !t.closest("#pd-doc .dx-paper")) return;
  const it = e.inputType || "";
  if (e.isComposing && it.indexOf("Composition") >= 0) return;   // 输入法组字放行
  if (it === "insertParagraph" || it === "insertLineBreak" || it.indexOf("format") === 0) {
    e.preventDefault();
    return;
  }
  if (it === "insertFromPaste" || it === "insertFromDrop" || it === "insertFromPasteAsQuotation") {
    e.preventDefault();
    const txt = e.dataTransfer ? (e.dataTransfer.getData("text/plain") || "") : "";
    if (txt) pdDocxInsertText(txt.replace(/\r/g, "").replace(/\n+/g, " "));
    return;
  }
  if (it.indexOf("delete") === 0) {
    e.preventDefault();
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) { pdDocxDeleteSelection(); return; }
    const c = pdDocxCaretFromSelection() || PDFV.docxCaret;
    if (!c) return;
    PDFV.docxCaret = c;
    if (it === "deleteWordBackward" || it === "deleteSoftLineBackward") pdDocxBackspace();
    else if (it === "deleteContentBackward") pdDocxBackspace();
    else pdDocxDeleteForward();
  }
}, true);

document.addEventListener("input", (e) => {
  if (PDFV.kind !== "docx" || e.isComposing) return;
  const t = e.target;
  if (!t || !t.closest || !t.closest("#pd-doc .dx-paper")) return;
  pdDocxAfterInput();
}, true);

// 输入法整句上屏时，input 事件都发生在组字期间（isComposing=true）被跳过，
// 组字结束浏览器不会再补一次 input，字就只在 DOM 里、没进修订记录。这里补吸收一次。
document.addEventListener("compositionend", (e) => {
  if (PDFV.kind !== "docx" || !PDFV.docxModel) return;
  const t = e.target;
  if (!t || !t.closest || !t.closest("#pd-doc .dx-paper")) return;
  setTimeout(() => { if (PDFV.kind === "docx" && PDFV.docxModel) pdDocxAfterInput(); }, 0);
}, true);

// 点到正文外面（工具栏、批注栏）也算说完一句话，把 DOM 里还没记账的字收进模型
document.addEventListener("focusout", (e) => {
  if (PDFV.kind !== "docx" || !PDFV.docxModel) return;
  const t = e.target;
  if (!t || !t.closest || !t.closest("#pd-doc .dx-paper")) return;
  setTimeout(() => {
    const ae = document.activeElement;
    if (ae && ae.closest && ae.closest("#pd-doc")) return;
    if (PDFV.kind === "docx") pdDocxSweepDom();
  }, 0);
}, true);

function pdDocxUndo() {
  if (!PDFV.docxHist || !PDFV.docxHist.length) { pdToast("没有可撤销的修改"); return; }
  let snap = {};
  try { snap = JSON.parse(PDFV.docxHist.pop()); } catch (e) { snap = {}; }
  if (snap && (snap.edits !== undefined || snap.ins !== undefined)) {
    PDFV.docxEdits = snap.edits || {};
    PDFV.docxIns = snap.ins || {};
  } else {
    PDFV.docxEdits = snap || {};   // 旧格式：只有 edits
    PDFV.docxIns = {};
  }
  PDFV.docxTypingAt = 0;
  pdRenderDocxAgain();
  pdSaveDocxEdits();
  pdToast("已撤销");
}

/** 导出前兜底：万一有输入没被 input 事件捕获（DOM 里有、模型里没有），先吸收进模型 */
function pdDocxSweepDom() {
  const paper = document.querySelector("#pd-doc .dx-paper");
  if (!paper || !PDFV.docxModel) return 0;
  let n = 0;
  for (const el of paper.querySelectorAll(".dx-r")) {
    const rid = Number(el.getAttribute("data-rid"));
    if (!rid || el.getAttribute("data-deldoc") === "1") continue;
    const actual = el.textContent || "";
    const expected = pdDocxShown(rid);
    if (actual === expected) continue;
    const minLen = Math.min(actual.length, expected.length);
    let p = 0;
    while (p < minLen && actual[p] === expected[p]) p++;
    let suf = 0;
    while (suf < minLen - p && actual[actual.length - 1 - suf] === expected[expected.length - 1 - suf]) suf++;
    const added = actual.slice(p, actual.length - suf);
    const gone = expected.slice(p, expected.length - suf);
    const src = pdDocxRunSrc(rid);
    if (added) {
      const pos = Math.max(0, Math.min(src.length, pdDocxShowToModel(rid, p).pos | 0));
      const ins = PDFV.docxIns || (PDFV.docxIns = {});
      const arr = ins[rid] || (ins[rid] = []);
      const hit = arr.find((x) => (x.pos | 0) === pos);
      if (hit) hit.text += added;
      else arr.push({ pos, text: added, at: new Date().toISOString() });
      n++;
    }
    if (gone) {
      const a = pdDocxShowToModel(rid, p).pos;
      const b = pdDocxShowToModel(rid, expected.length - suf).pos;
      if (b > a) {
        const edits = PDFV.docxEdits || (PDFV.docxEdits = {});
        (edits[rid] || (edits[rid] = [])).push([a, b, new Date().toISOString()]);
        n++;
      }
    }
  }
  if (n) {
    pdRenderDocxAgain();
    pdSaveDocxEdits();
  }
  return n;
}

/** 导出：把界面上的删除写成 Word 的 w:del 修订，WPS 打开能看到修订 */
async function pdExportDocxFile() {
  if (!PDFV.cur) return;
  try {
    pdDocxSweepDom();
    const v = PDFV.unsaved ? "pending" : PDFV.ver;
    const buf = PDFV.docxBuf || (await pdFetchBytes(PDFV.cur.id, v));
    const bytes = await DOCX.exportBytes(buf, PDFV.docxEdits || {}, PDFV.author, PDFV.docxIns || {}, PDFV.docxComments || []);
    const blob = new Blob([bytes], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = ((PDFV.cur.pdfName || "文档").replace(/\.docx$/i, "") || "文档") + "-带修订.docx";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    pdToast("已导出：WPS 里「显示标记」能看到删除/插入修订和批注");
  } catch (e) {
    pdToast("导出失败：" + (e && e.message ? e.message : e));
  }
}

function pdCountRevisions(model) {
  let ins = 0, del = 0;
  for (const b of model.blocks) {
    if (b.type !== "p") continue;
    for (const r of b.runs) {
      if (r.k === "ins") ins++;
      else if (r.k === "del") del++;
    }
  }
  return { ins, del };
}

// 文件自带批注 与 系统里记的批注 是同一句时，只留文件里的那份（作者时间都是原始信息）
function pdDropDupDocxComments(model) {
  const mine = PDFV.docxComments || [];
  const cm = model && model.comments;
  if (!mine.length || !cm || !cm.size) return 0;
  const norm = (s) => String(s || "").replace(/\s+/g, "");
  const fileTexts = new Set();
  cm.forEach((c) => { const t = norm(c && c.text); if (t) fileTexts.add(t); });
  if (!fileTexts.size) return 0;
  const keep = mine.filter((c) => !fileTexts.has(norm(c && c.text)));
  const drop = mine.length - keep.length;
  if (drop > 0) {
    PDFV.docxComments = keep;
    pdSaveDocxEdits();
  }
  return drop;
}

async function pdOpenDocxView() {
  if (!PDFV.cur) return;
  const v = PDFV.unsaved ? "pending" : PDFV.ver;
  const buf = await pdFetchBytes(PDFV.cur.id, v);
  PDFV.docxBuf = buf;
  const model = await DOCX.load(buf);
  PDFV.docxModel = model;
  PDFV.docxEdits = {};
  PDFV.docxIns = {};
  PDFV.docxComments = [];
  PDFV.docxCaret = null;
  PDFV.docxHist = [];
  await pdLoadDocxEdits();
  // 文件里已经带着同一句批注（这份是从本系统导出的，或在 WPS 里加的），
  // 系统这边又记了一遍：去掉系统里那份，否则右侧和正文各出现两条
  if (!PDFV.readonly) pdDropDupDocxComments(model);
  // 上次留下的删除：Ctrl+Z 一次撤回到原稿（栈里先放一个空状态）
  if (Object.keys(PDFV.docxEdits || {}).length || Object.keys(PDFV.docxIns || {}).length) {
    PDFV.docxHist.push(JSON.stringify({ edits: {}, ins: {} }));
  }
  const box = document.getElementById("pd-doc");
  if (box) { box.style.display = ""; box.innerHTML = ""; }
  const out = DOCX.render(box, model, PDFV.docxEdits, PDFV.docxIns, PDFV.author, PDFV.docxComments);
  if (PDFV.hideAnnots) out.wrap.classList.add("dx-hide");
  pdDocxEditable();
  const rev = pdCountRevisions(model);
  PDFV.docxRev = rev;
  if (!PDFV.side) pdToggleSide(true); else pdRenderSide();
  const cnt = document.getElementById("pd-count");
  if (cnt) {
    try { cnt.textContent = String(pdSideWordCollect().length); }
    catch (e) { cnt.textContent = String(out.count); }
  }
  const total = document.getElementById("pd-pagetotal");
  if (total) total.textContent = "1";
}

/* ---------------- 版本徽标 / 待确认条 ---------------- */


function pdVersionTimeText(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function pdVersionMetaText(v) {
  if (!v) return "";
  const role = String(v.role || "").trim();
  const operator = String(v.operator || v.createdBy || "").trim();
  const time = pdVersionTimeText(v.createdAt || v.created_at || v.at || "");
  const parts = [];
  if (role) parts.push(role);
  if (operator && operator !== role) parts.push(operator);
  if (time) parts.push(time);
  return parts.join(" · ");
}
function pdVersionMetaHtml(v) {
  const text = pdVersionMetaText(v);
  return text ? '<span class="pd-vermenu-meta">' + escapeHtml(text) + '</span>' : "";
}
function pdExternalVersions() {
  return Array.isArray(PDFV.externalVersions) && PDFV.externalVersions.length ? PDFV.externalVersions : [];
}
function pdExternalSelected() {
  const list = pdExternalVersions();
  return list.find((it) => String(it.id) === String(PDFV.externalVersionId)) || list[0] || null;
}
function pdSetExternalVersions(versions, currentId,historyView) {
  if(historyView!==undefined){PDFV.externalHistoryView=historyView;PDFV.readonly=historyView||!!PDFV.viewVer;}
  const list = Array.isArray(versions) ? versions.map((it) => {
    const v = {id: it.id, label: it.label};
    for (const k of ['createdAt', 'operator', 'role','versionNumber']) if (it[k]) v[k] = it[k];
    return v;
  }) : [];
  if (!list.length) {
    PDFV.externalVersions = null; PDFV.externalVersionId = null;
    pdVerMenuClose(); pdVerBadge();
    return {count: 0, currentId: null};
  }
  const prev = PDFV.externalVersionId;
  let chosen = currentId !== undefined && currentId !== null ? list.find((it) => String(it.id) === String(currentId)) : null;
  if (!chosen && prev !== null && prev !== undefined) chosen = list.find((it) => String(it.id) === String(prev));
  if (!chosen) chosen = list[0];
  PDFV.externalVersions = list;
  PDFV.externalVersionId = chosen.id;
  pdVerMenuClose(); pdVerBadge();
  return {count: list.length, currentId: chosen.id};
}
async function pdSelectExternalVersion(index) {
  if(typeof pdAiBeforeSwitch==='function'&&!await pdAiBeforeSwitch())return;
  const item = pdExternalVersions()[index];
  if (!item) return;
  pdVerMenuClose();
  const bridge=window.PDFMessageBridge;if(!bridge?.selectVersion){pdToast('父容器版本加载组件未就绪');return;}
  const old=PDFV.externalVersionId;PDFV.externalVersionId = item.id;
  try{bridge.selectVersion(item);}catch(e){PDFV.externalVersionId=old;pdToast('版本切换通知失败：'+e.message);return;}
  PDFV.externalHistoryView=item.versionNumber===1;PDFV.readonly=!!PDFV.externalHistoryView;
  pdVerBadge();pdToast('已请求父容器加载版本：'+item.label);
  return;
}

/* 版本下拉：父网页提供版本列表时优先展示外部版本；否则列本机历史版本，点一个只读查看 */
function pdVerMenu() {
  const m = document.getElementById("pd-vermenu");
  const btn = document.getElementById("pd-ver");
  if (!m || !btn) return;
  if (m.style.display !== "none") { m.style.display = "none"; return; }
  const ext = pdExternalVersions();
  if (ext.length) {
    const active = pdExternalSelected();
    const rows = ext.map((it, index) => {
      const on = !!active && String(active.id) === String(it.id);
      const metaHtml = pdVersionMetaHtml(it);
      return '<div class="pd-vermenu-i' + (on ? " on" : "") + '" data-ext-index="' + index + '" onclick="pdSelectExternalVersion(' + index + ')">' +
        '<span class="pd-vermenu-main"><span class="pd-vermenu-title"><b>' + escapeHtml(it.label) + '</b></span>' + metaHtml + '</span>' +
        '<span class="tag">' + (on ? "已选" : "") + '</span>' +
        '</div>';
    }).join("");
    document.getElementById("pd-vermenu-list").innerHTML = rows;
    const r = btn.getBoundingClientRect();
    m.style.display = "";
    m.style.left = Math.round(Math.min(r.left, window.innerWidth - 260)) + "px";
    m.style.top = Math.round(r.bottom + 6) + "px";
    setTimeout(() => document.addEventListener("click", pdVerMenuClose, { once: true }), 0);
    return;
  }
  if (PDFV.unsaved) return;
  const meta = (PDFV.files || []).find((f) => f.id === (PDFV.cur || {}).id);
  if (!meta) return;
  const curV = meta.current || 1;
  const view = PDFV.viewVer || curV;
  const rows = (meta.versions || []).slice().reverse().map((it) => {
    const on = it.v === view;
    const label = it.label ? '<span class="lb">' + escapeHtml(it.label) + "</span>" : "";
    const metaHtml = pdVersionMetaHtml(it);
    return '<div class="pd-vermenu-i' + (on ? " on" : "") + '" onclick="pdViewVer(' + it.v + ')">' +
      '<span class="pd-vermenu-main"><span class="pd-vermenu-title"><b>v' + it.v + '</b>' + label + '</span>' + metaHtml + '</span>' +
      '<span class="tag">' + (it.v === curV ? "当前" : (on ? "正在查看" : "")) + "</span>" +
      "</div>";
  }).join("");
  document.getElementById("pd-vermenu-list").innerHTML = rows || '<div class="pd-vermenu-i">还没有版本</div>';
  const r = btn.getBoundingClientRect();
  m.style.display = "";
  m.style.left = Math.round(Math.min(r.left, window.innerWidth - 260)) + "px";
  m.style.top = Math.round(r.bottom + 6) + "px";
  setTimeout(() => document.addEventListener("click", pdVerMenuClose, { once: true }), 0);
}

function pdVerMenuClose() {
  const m = document.getElementById("pd-vermenu");
  if (m) m.style.display = "none";
}

async function pdViewVer(n) {
  if(typeof pdAiBeforeSwitch==='function'&&!await pdAiBeforeSwitch())return;
  pdVerMenuClose();
  if (!PDFV.cur) return;
  const meta = (PDFV.files || []).find((f) => f.id === PDFV.cur.id);
  if (!meta) return;
  const curV = meta.current || 1;
  const name = PDFV.cur.name;
  if ((PDFV.viewVer || curV) === n && !(n === curV && !PDFV.viewVer)) return;
  await pdOpenDoc(meta.id, name, false, n === curV ? null : n);
  pdToast(n === curV ? "回到当前版本 v" + n : "正在查看 v" + n + "（只读，不会改动当前版本）");
}

function pdPdfDirty(){if(PDFV.kind!=='pdf')return false;const p=pdRevisionPayload('dirty-check');return JSON.stringify(p.annots)!==JSON.stringify(PDFV.savedAnnots)||JSON.stringify(p.file_drop)!==JSON.stringify(PDFV.savedFileDrop);}
function pdVerBadge() {
  const el = document.getElementById("pd-ver");
  if (!el) return;
  const ext = pdExternalVersions();
  if (ext.length) {
    const sel = pdExternalSelected();
    const meta = pdVersionMetaText(sel);
    el.style.display = ""; el.classList.toggle("ro", !!PDFV.readonly);
    el.textContent = (sel ? sel.label : "版本") + (meta ? " · " + meta : "") + " ▾";
    el.title = "切换外部容器提供的版本" + (meta ? "：" + meta : "");
    return;
  }
  if (!PDFV.cur) { el.style.display = "none"; return; }
  el.style.display = "";
  el.classList.toggle("ro", !!PDFV.readonly);
  const meta = (PDFV.files || []).find((f) => f.id === (PDFV.cur || {}).id);
  const verInfo = meta && (meta.versions || []).find((v) => v.v === PDFV.ver);
  const metaText = pdVersionMetaText(verInfo);
  if (PDFV.unsaved) {
    el.textContent = "待保存";
    el.title = "新上传的文件，点「保存为 v1」才会成为一个版本";
  } else if (PDFV.readonly) {
    el.textContent = "v" + PDFV.ver + (metaText ? " · " + metaText : "") + " ▾";
    el.title = "只读查看历史版本 v" + PDFV.ver + (metaText ? "（" + metaText + "）" : "") + "，点此切换";
  } else {
    el.textContent = "v" + PDFV.ver + (pdPdfDirty()?" · 未保存":"") + (metaText ? " · " + metaText : "") + " ▾";
    el.title = "当前版本 v" + PDFV.ver + (metaText ? "（" + metaText + "）" : "") + "；修改仅在本页，点击“保存”更新当前版本，或点击“保存为新版本”创建下一版本";
  }
}

function pdVerBar() {
  const bar = document.getElementById("pd-verbar");
  if (!bar) return;
  if (!PDFV.pending || !PDFV.cur) { bar.style.display = "none"; const toolbarCmp = document.getElementById("pd-t-cmp"); if (toolbarCmp) toolbarCmp.style.display = "none"; return; }
  bar.style.display = "";
  const t = document.getElementById("pd-verbar-t");
  const s = document.getElementById("pd-verbar-s");
  const first = !!PDFV.unsaved;
  if (t) t.textContent = first ? "新上传的文件（尚未保存）" : "待确认新版本 v" + PDFV.pending.v;
  if (s) {
    const kb = Math.round((PDFV.pending.size || 0) / 1024);
    s.textContent = kb + " KB · " + pdShortTime(PDFV.pending.at) + (first ? "，确认无误后保存为 v1" : "，比对确认后才会成为新版本");
  }
  const cmpBtn = document.getElementById("pd-b-cmp");
  if (cmpBtn) cmpBtn.style.display = first ? "none" : "";
  const toolbarCmp = document.getElementById("pd-t-cmp");
  if (toolbarCmp) toolbarCmp.style.display = first ? "none" : "";
}

function pdShortTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ---------------- 上传新版本 / 提交 / 放弃 ---------------- */

function pdPickVersion() {
  if (!PDFV.cur) { pdUploadFirst(null); return; }
  const el = document.getElementById("pd-ver-file");
  if (el) el.click();
}

async function pdOnVersionFile(input) {
  const f = input && input.files && input.files[0];
  if (!f || !PDFV.cur) return;
  if (input) input.value = "";
  if (!pdAcceptable(f)) {
    pdToast("只支持 PDF 和 Word（.docx）");
    return;
  }
  if (PDFV.pending && !confirm("已有待确认的新版本，重新上传会覆盖它，继续？")) return;
  const control = document.getElementById("pd-upload-version");
  if (control) control.classList.add("disabled");
  pdToast("上传新版本中…");
  try {
    const r = await fetch(API_BASE + "/api/modules/pdf/version/" + PDFV.cur.id + "?operator=" + encodeURIComponent(PDFV.author || "") + "&role=" + encodeURIComponent("审核人"), {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: f,
    });
    const j = await r.json();
    if (!j.success) { pdToast(j.message || "上传失败"); return; }
    await pdLoadFiles();
    const meta = (PDFV.files || []).find((x) => x.id === PDFV.cur.id);
    PDFV.pending = (meta && meta.pending) || j.data.pending;
    pdVerBar();
    pdToast("新版本已就绪，点「对比差异」看看改了什么");
  } catch (e) {
    pdToast("上传失败：" + e.message);
  } finally {
    if (control) control.classList.remove("disabled");
  }
}

// 新上传的这份文件里是不是已经自带 Word 修订（等于本系统导出的那份）。
// 是 → 提交时请后端清掉系统里的修订记录，避免正文重复；
// 否 → 保留，别把用户刚做的修订抹掉。
// 顺带把「文件里已经有同样内容的批注」找出来：导出件回传时，系统里那一条
// 和文件里那一条是同一个批注，留着就成了两份。
async function pdPendingSelfReview() {
  const out = { hasRev: false, dupCm: [] };
  if (!PDFV.cur || !PDFV.pending) return out;
  try {
    const buf = await pdFetchBytes(PDFV.cur.id, "pending");
    const model = await DOCX.load(buf);
    const r = pdCountRevisions(model);
    out.hasRev = (r.ins || 0) + (r.del || 0) > 0;
    const fileCm = model && model.comments ? [...model.comments.values()] : [];
    if (fileCm.length && (PDFV.docxComments || []).length) {
      const norm = (s) => String(s || "").replace(/\s+/g, "").trim();
      for (const c of PDFV.docxComments) {
        const t = norm(c.text);
        if (t && fileCm.some((f) => norm(f.text) === t)) out.dupCm.push(c.id);
      }
    }
  } catch (e) { /* 判断不出来就按“不带修订”处理，宁可不清 */ }
  return out;
}

// Word 项目：没有待确认的文件时，「保存」= 把当前这份文档（连同这边的批注和修订）
// 存成一个新版本。以前这里直接 return，用户点了「保存」什么也不会发生，
// 重开就以为「批注丢了」。
// 注意：批注/修订本来就存在项目自己的记录里，不是存在 .docx 里，所以这里不重新
// 生成文件、也不清记录——原样存一版即可，重开一定还在；要交给 WPS 的带修订文件走「导出」。
async function pdSaveDocxAsVersion() {
  if (!PDFV.cur || PDFV.readonly) return;
  pdDocxSweepDom();
  const dirty = Object.keys(PDFV.docxEdits || {}).length ||
    Object.keys(PDFV.docxIns || {}).length ||
    (PDFV.docxComments || []).length;
  if (!dirty) {
    // 批注/修订本来就是文件自带的话，没有必要再存一版一模一样的
    let shown = 0;
    try { shown = pdSideWordCollect().length; } catch (e) { shown = 0; }
    pdToast(shown
      ? "这份 Word 的批注和修订都在文件里，不用再保存"
      : "这份 Word 还没有批注或修订要保存");
    return;
  }
  const meta = (PDFV.files || []).find((f) => f.id === PDFV.cur.id) || {};
  const nextV = Math.max(meta.current || 0, ...((meta.versions || []).map((v) => v.v)), 0) + 1;
  if (!confirm("把当前的批注和修订保存为 v" + nextV + "？保存后成为当前版本。")) return;
  await pdFlushDocxEdits();
  pdSetLoading(true);
  try {
    const buf = PDFV.docxBuf || (await pdFetchBytes(PDFV.cur.id, PDFV.ver));
    const name = (PDFV.cur.pdfName || "文档").replace(/\.pdf$/i, ".docx");
    let r = await fetch(API_BASE + "/api/modules/pdf/version/" + PDFV.cur.id + "?name=" + encodeURIComponent(name) + "&operator=" + encodeURIComponent(PDFV.author || "") + "&role=" + encodeURIComponent("审核人"), {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: buf,
    });
    let j = await r.json();
    if (!j.success) { pdToast(j.message || "保存失败"); return; }
    // 不带 clear：批注和修订留在这个项目里，重开还在
    r = await fetch(API_BASE + "/api/modules/pdf/version/" + PDFV.cur.id + "/commit", { method: "POST" });
    j = await r.json();
    if (!j.success) { pdToast(j.message || "保存失败"); return; }
    pdToast("已保存为 v" + j.data.current + "，批注和修订都保留着");
    await pdLoadFiles();
    await pdOpenDoc(PDFV.cur.id, PDFV.cur.name, false);
  } catch (e) {
    pdToast("保存失败：" + (e && e.message ? e.message : e));
  } finally {
    pdSetLoading(false);
  }
}

async function pdCommitVersion() {
  if (!PDFV.cur) return;
  if (!PDFV.pending) {
    if (PDFV.kind === "docx" && !PDFV.readonly) return pdSaveDocxAsVersion();
    return;
  }
  if (!confirm("把待确认的内容保存为 v" + PDFV.pending.v + "？保存后成为当前版本。")) return;
  // 先把自己这边的批注落盘，再提交：提交会清掉已经被写进新文件的修订记录，
  // 顺序反了就会出现「刚加的批注被旧数据盖回去 / 修订整个没了」
  await pdFlushDocxEdits();
  try {
    const rev = await pdPendingSelfReview();
    if (rev.dupCm.length) {
      // 文件里已经带着这些批注了，系统里那份去掉，右侧就不会出现两条一样的
      PDFV.docxComments = (PDFV.docxComments || []).filter((c) => rev.dupCm.indexOf(c.id) < 0);
      await pdFlushDocxEdits();
    }
    const url = API_BASE + "/api/modules/pdf/version/" + PDFV.cur.id + "/commit" + (rev.hasRev ? "?clear=1" : "");
    const r = await fetch(url, { method: "POST" });
    const j = await r.json();
    if (!j.success) { pdToast(j.message || "保存失败"); return; }
    pdToast("已保存为 v" + j.data.current);
    pdCloseCompare(true);
    await pdLoadFiles();
    await pdOpenDoc(PDFV.cur.id, PDFV.cur.name, false);
  } catch (e) {
    pdToast("保存失败：" + e.message);
  }
}

async function pdDiscardVersion() {
  if (!PDFV.cur || !PDFV.pending) return;
  if (!confirm("放弃这个待确认的新版本？文件会被删除。")) return;
  try {
    const r = await fetch(API_BASE + "/api/modules/pdf/version/" + PDFV.cur.id, { method: "DELETE" });
    const j = await r.json();
    if (!j.success) { pdToast(j.message || "取消失败"); return; }
    PDFV.pending = null;
    await pdLoadFiles();
    pdCloseCompare(true);
    pdVerBar();
    pdToast("已放弃");
  } catch (e) {
    pdToast("取消失败：" + e.message);
  }
}

async function pdLoadAnnots(id) {
  const version=PDFV.ver||1,seq=PDFV.openSeq;
  const r=await fetch(API_BASE+'/api/modules/pdf/annots/'+encodeURIComponent(id)+'?v='+version,{cache:'no-store'});
  const j=await r.json();
  if(PDFV.cur?.id!==id||(PDFV.ver||1)!==version||PDFV.openSeq!==seq)throw Error('文档或版本已切换，未加载其他版本批注');
  if(!r.ok||!j.success||j.data?.v!==version||!Array.isArray(j.data?.annots)||!Array.isArray(j.data?.fileDrop)){
    PDFV.annotsLoadError=j.message||'已保存批注未读取成功，请重新打开后再保存';throw Error(PDFV.annotsLoadError);
  }
  PDFV.fileAnnots=[];PDFV.fileDrop=j.data.fileDrop;PDFV.annots=j.data.annots;PDFV.annotsLoadError='';
  PDFV.savedAnnots=pdRevisionPayload('loaded').annots;PDFV.savedFileDrop=[...PDFV.fileDrop];
  pdCountRefresh();pdVerBadge();
}

/* ---------------- 渲染 ---------------- */

function pdSetLoading(on) {
  const stage = document.getElementById("pd-stage");
  if (!stage) return;
  let bar = stage.querySelector(".pd-loading");
  if (on && !bar) {
    bar = document.createElement("div");
    bar.className = "pd-loading";
    stage.appendChild(bar);
  } else if (!on && bar) {
    bar.remove();
  }
}

async function pdRenderAll() {
  const docEl = document.getElementById("pd-doc");
  if (!docEl || !PDFV.doc) return;
  PDFV.rendering = true;
  docEl.innerHTML = "";
  const stageW = document.getElementById("pd-stage").clientWidth;
  // 首次进入按舞台宽度选一个舒服的缩放：整页能看全 + 右侧留批注轨
  const p1 = await PDFV.doc.getPage(1);
  const base = p1.getViewport({ scale: 1 });
  const target = Math.min(base.width * 1.25, Math.max(520, stageW - 340));
  PDFV.zoom = Math.max(0.5, Math.min(2.4, target / base.width));
  pdZoomLabel();

  for (let n = 1; n <= PDFV.doc.numPages; n++) {
    const wrap = document.createElement("div");
    wrap.className = "pd-sheet";
    wrap.dataset.page = String(n);
    wrap.innerHTML = `<canvas></canvas><div class="textLayer"></div><div class="pd-hl-layer"></div>
      <svg class="pd-leads"><g></g></svg><div class="pd-cards"></div>`;
    docEl.appendChild(wrap);
    PDFV.pages[n] = { sheet: wrap };
    await pdRenderPage(n);
    await pdDrawPageAnnots(n);
  }
  pdLayoutDocWidth();
  PDFV.rendering = false;
  pdOnScroll();
}

async function pdRenderPage(n) {
  const page = await PDFV.doc.getPage(n);
  const viewport = page.getViewport({ scale: PDFV.zoom });
  const rec = PDFV.pages[n];
  if (!rec) return;
  const sheet = rec.sheet;
  const canvas = sheet.querySelector("canvas");
  const textLayer = sheet.querySelector(".textLayer");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  sheet.classList.toggle("mode-annot", !!PDFV.annotMode);

  sheet.style.width = viewport.width + "px";
  sheet.style.height = viewport.height + "px";
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  canvas.style.width = viewport.width + "px";
  canvas.style.height = viewport.height + "px";

  const ctx = canvas.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  try {
    await page.render({
      canvasContext: ctx,
      viewport,
      transform: dpr === 1 ? [1, 0, 0, 1, 0, 0] : [dpr, 0, 0, dpr, 0, 0],
    }).promise;
  } catch (e) {
    sheet.dataset.err = String((e && e.message) || e);
    console.error("pd render", e);
  }

  textLayer.innerHTML = "";
  textLayer.style.width = viewport.width + "px";
  textLayer.style.height = viewport.height + "px";
  try {
    const tc = await page.getTextContent();
    const task = PDFV.lib.renderTextLayer({
      textContentSource: tc,
      textContent: tc,
      container: textLayer,
      viewport,
      textDivs: [],
    });
    if (task && task.promise) await task.promise;
  } catch (e) { /* 文本层失败不影响看图 */ }

  rec.width = viewport.width;
  rec.height = viewport.height;
  await pdLoadPdfAnnots(n, page, viewport);
}

/* ---------------- 文件里自带的批注（WPS / Adobe 加过的高亮、便签） ---------------- */

/** 本系统写的批注 + PDF 文件里自带的批注，界面上一视同仁地显示 */
function pdAllAnnots() {
  const drop = PDFV.fileDrop || [];
  const fa = (PDFV.fileAnnots || []).filter(
    (a) => !a.dupOfSystem && (!a.fkey || drop.indexOf(a.fkey) < 0)
  );
  return [].concat(PDFV.annots || [], fa);
}

/* ---------------- 一条批注别显示两遍 ---------------- */

/** 两个归一化矩形的重合度（交并比）。 */
function pdRectIoU(a, b) {
  if (!a || !b) return 0;
  const ax2 = a.x + a.w, ay2 = a.y + a.h;
  const bx2 = b.x + b.w, by2 = b.y + b.h;
  const iw = Math.min(ax2, bx2) - Math.max(a.x, b.x);
  const ih = Math.min(ay2, by2) - Math.max(a.y, b.y);
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  const uni = a.w * a.h + b.w * b.h - inter;
  return uni > 0 ? inter / uni : 0;
}

/** 文件自带的那条，和本系统某条是不是同一处、同一句话的批注。 */
function pdLookSameAnnot(fa, sys) {
  if (!fa || !sys || fa.page !== sys.page) return false;
  const n1 = (fa.note || "").trim();
  const n2 = (sys.note || "").trim();
  if (!n1 || n1 !== n2) return false;
  const fr = fa.rects || [];
  const sr = sys.rects || [];
  for (let i = 0; i < fr.length; i++) {
    for (let j = 0; j < sr.length; j++) {
      if (pdRectIoU(fr[i], sr[j]) >= 0.3) return true;
    }
  }
  return false;
}

/** 本系统导出过的 PDF 里已经带着我们写进去的 /Highlight，再传回来时
 *  文件批注和系统批注会是同一批 —— 只留系统那条（可改可删），
 *  文件那条记进 fileDrop，导出时也不会重复写进 PDF。 */
function pdMergeFileAnnotDup() {
  const sys = PDFV.annots || [];
  if (!sys.length || !(PDFV.fileAnnots || []).length) return;
  let hit = 0;
  PDFV.fileAnnots.forEach((fa) => {
    if (fa.dupOfSystem || !fa.fkey) return;
    if (!sys.some((s) => pdLookSameAnnot(fa, s))) return;
    fa.dupOfSystem = true;
    hit++;
    if (PDFV.readonly) return;
    PDFV.fileDrop = PDFV.fileDrop || [];
    if (PDFV.fileDrop.indexOf(fa.fkey) < 0) PDFV.fileDrop.push(fa.fkey);
  });
  if (hit && !PDFV.readonly) pdScheduleSave();
}

/* 删除 PDF 文件里自带的批注：记进 fileDrop，界面隐藏，导出时从 /Annots 里摘掉 */
function pdDeleteFileAnnot(fkey, id) {
  if(PDFV.readonly||PDFV.cmp){pdToast('当前视图不可修改批注');return;}
  if (!fkey) { pdToast("这条批注缺少定位信息，删不了"); return; }
  PDFV.fileDrop = PDFV.fileDrop || [];
  if (PDFV.fileDrop.indexOf(fkey) >= 0) return;
  PDFV.fileDrop.push(fkey);
  pdPushHist({ type: "undrop", key: fkey });
  if (PDFV.activeId === id) PDFV.activeId = "";
  pdDrawAllAnnots();
  if (PDFV.side) pdRenderSide();
  pdScheduleSave();
  pdToast("已移除这条文件批注；点击保存新版本保留修改，也可直接导出");
}

/** 文件批注的稳定键：页号 + 类型 + 原始 /Rect（保留 1 位小数），
 *  前端隐藏和 Rust 导出时删 /Annots 用的是同一个键。 */
function pdFileAnnotKey(page, sub, rect) {
  const r = (Array.isArray(rect) ? rect : []).slice(0, 4)
    .map((v) => (Math.round(Number(v) * 10) / 10).toFixed(1));
  return page + "|" + sub + "|" + r.join(",");
}

function pdPdfAnnotDate(v) {
  if (!v) return "";
  const m = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?/.exec(String(v));
  if (!m) return String(v);
  return m[1] + "-" + m[2] + "-" + m[3] + (m[4] ? " " + m[4] + ":" + (m[5] || "00") : "");
}

async function pdLoadPdfAnnots(n, page, viewport) {
  let list = [];
  try {
    list = (await page.getAnnotations({ intent: "display" })) || [];
  } catch (e) { return; }
  const keep = ["Highlight", "Underline", "StrikeOut", "Squiggly", "Text", "FreeText",
                "Ink", "Square", "Circle", "Stamp", "Caret"];
  const W = viewport.width, H = viewport.height;
  const out = [];
  list.forEach((a, i) => {
    if (!a || keep.indexOf(a.subtype) < 0) return;
    const boxes = [];
    const qp = a.quadPoints;
    if (Array.isArray(qp) && qp.length >= 8) {
      for (let k = 0; k + 7 < qp.length; k += 8) {
        const xs = [qp[k], qp[k + 2], qp[k + 4], qp[k + 6]];
        const ys = [qp[k + 1], qp[k + 3], qp[k + 5], qp[k + 7]];
        boxes.push([Math.min.apply(null, xs), Math.min.apply(null, ys),
                    Math.max.apply(null, xs), Math.max.apply(null, ys)]);
      }
    } else if (Array.isArray(a.rect) && a.rect.length === 4) {
      boxes.push(a.rect);
    }
    const rects = [];
    boxes.forEach((r) => {
      let v = null;
      try { v = viewport.convertToViewportRectangle(r); } catch (e) { return; }
      if (!v) return;
      rects.push({
        left: Math.min(v[0], v[2]), top: Math.min(v[1], v[3]),
        right: Math.max(v[0], v[2]), bottom: Math.max(v[1], v[3]),
        width: Math.abs(v[2] - v[0]), height: Math.abs(v[3] - v[1]),
      });
    });
    const norm = pdNormRects(rects, { left: 0, top: 0, width: W, height: H });
    if (!norm.length) return;
    const note = ((a.contentsObj && a.contentsObj.str) || a.contents || "").trim();
    const who = ((a.titleObj && a.titleObj.str) || a.title || "").trim();
    const col = Array.isArray(a.color) && a.color.length >= 3
      ? "rgb(" + a.color.map((x) => Math.round(x * 255)).join(",") + ")" : "";
    out.push({
      id: "fa" + n + "_" + i,
      page: n,
      rects: norm,
      text: "",
      note: note,
      author: who || "文件批注",
      time: pdPdfAnnotDate(a.modificationDate || a.modDate),
      fileAnnot: true,
      sub: a.subtype,
      color: col,
      fkey: pdFileAnnotKey(n, a.subtype, a.rect),
    });
  });
  PDFV.fileAnnots = (PDFV.fileAnnots || []).filter((x) => x.page !== n).concat(out);
  pdMergeFileAnnotDup();
  pdCountText();
}

/** 只改数字，不重排页面（加载每页批注后调，避免反复 fitWidth） */
function pdCountText() {
  const n = pdAllAnnots().length;
  const c = document.getElementById("pd-count");
  const s = document.getElementById("pd-side-n");
  if (c) c.textContent = n;
  if (s) s.textContent = n + " 条";
  if (PDFV.side) pdRenderSide();
}

function pdLayoutDocWidth() {
  const docEl = document.getElementById("pd-doc");
  if (!docEl) return;
  const first = PDFV.pages[1];
  if (!first || !first.width) return;
  docEl.style.width = (first.width + 300) + "px";
}

/* ---------------- 批注绘制 ---------------- */

/** 把逐字符的小矩形并成整行：pdf.js 对子集字体的 PDF 会一个字符一个 rect，
 *  不合并的话高亮会变成一串小方块，卡片也找不到合适的锚点。 */
function pdMergeRects(rects) {
  const lines = [];
  rects.slice()
    .sort((a, b) => (a.top - b.top) || (a.left - b.left))
    .forEach((r) => {
      // Join neighboring glyphs only; never bridge the gap between columns/cells.
      const line = lines.find((l) => Math.abs(l.top - r.top) < Math.max(2.5, r.height * 0.5)
        && r.left <= l.right + Math.max(2, r.height * 0.6) && r.left + r.width >= l.left - 2);
      if (line) {
        line.left = Math.min(line.left, r.left);
        line.right = Math.max(line.right, r.right ?? (r.left+r.width));
        line.height = Math.max(line.height, r.height);
      } else {
        lines.push({ top: r.top, left: r.left, right: r.right ?? (r.left+r.width), height: r.height });
      }
    });
  return lines.map((l) => ({
    left: l.left,
    top: l.top,
    width: Math.max(1, l.right - l.left),
    height: Math.max(1, l.height),
  }));
}

function pdNormRects(rects, pageRect) {
  rects = pdMergeRects(rects);
  return rects.map((r) => ({
    x: (r.left - pageRect.left) / pageRect.width,
    y: (r.top - pageRect.top) / pageRect.height,
    w: r.width / pageRect.width,
    h: r.height / pageRect.height,
  }));
}

function pdDrawPageAnnots(n) {
  const rec = PDFV.pages[n];
  if (!rec) return;
  const sheet = rec.sheet;
  const hlLayer = sheet.querySelector(".pd-hl-layer");
  const cards = sheet.querySelector(".pd-cards");
  const svgG = sheet.querySelector(".pd-leads g");
  // Keep draft textarea nodes alive: rebuilding a focused editor destroys its
  // selection, undo history and IME composition even when the model has the text.
  const drafts = new Map();
  for (const card of cards.querySelectorAll('.pd-card')) {
    const annot = PDFV.annots.find(a => a.id === card.dataset.id && a.draft && a.page === n);
    const textarea = card.querySelector('textarea');
    if (annot && textarea && !PDFV.hideAnnots) {
      annot.note = textarea.value;
      drafts.set(annot.id, card);
    } else card.remove();
  }
  hlLayer.innerHTML = "";
  svgG.innerHTML = "";
  if (PDFV.hideAnnots) { svgG.style.display = "none"; return; }
  svgG.style.display = "";

  const W = rec.width || 0;
  const H = rec.height || 0;
  if (!W || !H) return;
  const list = pdAllAnnots().filter((a) => a.page === n).sort((a, b) => pdTop(a) - pdTop(b));

  // 卡片按真实高度依次避让：先建出来量高度，再从上往下排，避免后一条盖住前一条的按钮
  const built = list
    .filter((a) => a.note || a.draft)
    .map((a) => {
      const el = drafts.get(a.id) || pdCardEl(a, 0);
      el.classList.toggle('active', PDFV.activeId === a.id);
      if (el.parentNode !== cards) cards.appendChild(el);
      return { a, el };
    });
  const yOf = {};
  let cursor = 6;
  built.forEach(({ a, el }) => {
    const top = pdTop(a) * H;
    const y = Math.max(top - 10, cursor);
    el.style.top = y + "px";
    yOf[a.id] = y;
    cursor = y + el.offsetHeight + 10;
  });

  list.forEach((a) => {
    const y = yOf[a.id] || 0;
    // 高亮
    (a.rects || []).forEach((r) => {
      const d = document.createElement("div");
      d.className = "pd-hl" + (PDFV.activeId === a.id ? " active" : "");
      d.style.left = r.x * W + "px";
      d.style.top = r.y * H + "px";
      d.style.width = Math.max(1, r.w * W) + "px";
      d.style.height = Math.max(1, r.h * H) + "px";
      d.dataset.id = a.id;
      if (a.fileAnnot) {
        d.classList.add("from-file");
        if (["Ink", "Square", "Circle", "Line"].indexOf(a.sub) >= 0) d.classList.add("stroke");
        if (a.color) { d.style.background = a.color; d.style.opacity = "0.38"; }
      }
      d.onclick = (ev) => { ev.stopPropagation(); pdOpenCard(a.id); };
      hlLayer.appendChild(d);
    });

    // 没有内容的纯高亮：不画卡片、不画引线
    if (!a.note && !a.draft) return;

    const first = (a.rects || [])[0];
    if (!first) return;
    const ax = (first.x + first.w) * W;
    const ay = first.y * H + (first.h * H) / 2;
    const cx = W + 26;
    const cy = y + 20;

    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", `M ${ax.toFixed(1)} ${ay.toFixed(1)} H ${(W + 8).toFixed(1)} L ${cx.toFixed(1)} ${cy.toFixed(1)}`);
    svgG.appendChild(p);
    const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    c.setAttribute("cx", ax.toFixed(1));
    c.setAttribute("cy", ay.toFixed(1));
    c.setAttribute("r", "2.1");
    svgG.appendChild(c);
  });

  const svg = sheet.querySelector(".pd-leads");
  svg.setAttribute("width", W + 300);
  svg.setAttribute("height", H);
  cards.style.height = H + "px";
}

function pdTop(a) {
  const r = (a.rects || [])[0];
  return r ? r.y : 0;
}

function pdCardEl(a, y) {
  const el = document.createElement("div");
  el.className = "pd-card" + (a.fileAnnot ? " from-file" : "") + (PDFV.activeId === a.id ? " active" : "");
  el.style.top = y + "px";
  el.dataset.id = a.id;
  const time = a.source==='ai' ? pdShortTime(a.time || "") : a.time || "";
  const who = a.author || (a.draft&&window.parent!==window?(PDFV.manualUser?.name||'待查询登录用户'):'我');
  el.innerHTML = `
    <div class="pd-card-hd">
      <span class="pd-avatar">${escapeHtml(who.slice(0, 1))}</span>
      <span class="pd-card-who">${escapeHtml(who)}</span>
      <span class="pd-card-time">${escapeHtml(time)}</span>
      ${a.fileAnnot ? `<span class="pd-card-tag">来自文件</span>` : a.source==='ai' ? `<span class="pd-card-tag">${escapeHtml(a.role||'AI 审阅')}</span>` : ""}
      <button class="pd-card-del" title="删除批注" onclick="event.stopPropagation();${
        a.fileAnnot ? `pdDeleteFileAnnot('${a.fkey || ""}','${a.id}')` : `pdDelete('${a.id}')`
      }">✕</button>
    </div>
    <div class="pd-card-body" ${a.draft ? 'style="display:none"' : ""}>${escapeHtml(a.note || "")}</div>
    ${a.draft ? `<textarea placeholder="写批注…" oninput="pdDraftInput('${a.id}',this.value)"
        onkeydown="if(!event.isComposing&&(event.metaKey||event.ctrlKey)&&event.key==='Enter'){event.preventDefault();event.stopPropagation();pdCommit('${a.id}')}" >${escapeHtml(a.note || '')}</textarea>
      <div class="pd-card-ft">
        <button class="pd-mini" onclick="pdDiscard('${a.id}')">取消</button>
        <button class="pd-mini primary" onclick="pdCommit('${a.id}')">批注</button>
      </div>` : ""}
    ${a.text ? `<div class="pd-card-quote">${escapeHtml(a.text)}</div>` : ""}`;
  el.onclick = (event) => {
    const target = event.target;
    if (target?.closest?.('textarea,input,button,select,[contenteditable="true"]')) return;
    if (PDFV.activeId === a.id) return;
    PDFV.activeId = a.id;
    pdDrawAllAnnots();
  };
  if (a.draft) {
    setTimeout(() => {
      const ta = el.querySelector("textarea");
      if (ta && el.isConnected && PDFV.activeId === a.id && !document.activeElement?.matches?.('input,textarea,[contenteditable="true"]')) ta.focus();
    }, 30);
  }
  return el;
}

function pdDrawAllAnnots() {
  Object.keys(PDFV.pages).forEach((n) => pdDrawPageAnnots(parseInt(n, 10)));
  pdCountRefresh();
}

/* ---------------- 划词 → 高亮 / 批注 ---------------- */

function pdOnMouseUp() {
  // PDF annotations are explicit spatial selections. Native DOM ranges can
  // contain unrelated interleaved columns; the region controller handles marking.
}

function pdAddAnnot(pageNo, normRects, text) {
  // 上一张还没写字的草稿：连同它的高亮一起收走，不给留第二张空卡
  PDFV.annots = PDFV.annots.filter((x) => !(x.draft && !x.note));
  const a = {
    id: "a" + Date.now().toString(36) + Math.floor(Math.random() * 99),
    page: pageNo,
    rects: normRects,
    text,
    note: "",
    author: window.parent!==window?(PDFV.manualUser?.name||''):PDFV.author,
    time: pdNow(),
    draft: true,
  };
  PDFV.annots.push(a);
  pdPushHist({ type: "add", a: a });
  PDFV.activeId = a.id;
  pdDrawAllAnnots();
  if (a.draft) pdFocusCard(a.id);
  if (!a.draft) pdScheduleSave();
  return a;
}

// 卡片可能在纸张右侧、视口外：滚进来并把光标放进输入框
function pdFocusCard(id) {
  const ta = document.querySelector(`.pd-card[data-id="${id}"] textarea`);
  if (!ta) return;
  ta.scrollIntoView({ block: "nearest", inline: "nearest" });
  ta.focus();
}

function pdDraftInput(id, v) {
  const a = PDFV.annots.find((x) => x.id === id);
  if (a) a.note = v;
}

async function pdCommit(id) {
  if(PDFV.manualUserBusy||PDFV.readonly||PDFV.cmp||PDFV.revisionBusy)return;
  const a = PDFV.annots.find((x) => x.id === id);
  if (!a) return;
  const ta = document.querySelector(`.pd-card[data-id="${id}"] textarea`);
  if (ta) a.note = ta.value.trim();
  if (!a.note) { pdDiscard(id); return; }
  const context=pdManualAnnotationContext();PDFV.manualUserBusy=true;
  try{
    pdToast(window.parent!==window?'正在查询父容器当前登录用户…':'正在提交评注…');
    const user=await pdManualAnnotationUser();pdManualAnnotationCheck(context);
    if(!PDFV.annots.includes(a)||!a.draft)throw Error('评注草稿已取消或发生变化，未提交');
    pdUseManualUser(user);a.author=user.name;
    delete a.draft;
    a.time = pdNow();
    PDFV.activeId = a.id;
    pdDrawAllAnnots();
    pdScheduleSave();
    pdToast('已添加批注 · '+user.name);
  }catch(e){pdToast('评注未提交：'+e.message);}
  finally{PDFV.manualUserBusy=false;}
}

function pdDiscard(id) {
  PDFV.annots = PDFV.annots.filter((x) => x.id !== id);
  if (PDFV.activeId === id) PDFV.activeId = "";
  pdDrawAllAnnots();
  pdScheduleSave();
}

// 撤销栈：只记「加一条」「删一条」，Cmd/Ctrl+Z 回退最近一步
function pdPushHist(op) {
  if (PDFV.undoing) return;
  PDFV.hist = PDFV.hist || [];
  PDFV.hist.push(op);
  if (PDFV.hist.length > 50) PDFV.hist.shift();
}

function pdUndo() {
  if(PDFV.readonly||PDFV.cmp){pdToast('当前视图不可修改批注');return;}
  const op = (PDFV.hist || []).pop();
  if (!op) { pdToast("没有可撤销的操作"); return; }
  PDFV.undoing = true;
  if (op.type === "undrop") {
    PDFV.fileDrop = (PDFV.fileDrop || []).filter((k) => k !== op.key);
    pdToast("已恢复这条文件批注");
  } else if (op.type === "add") {
    PDFV.annots = PDFV.annots.filter((x) => x.id !== op.a.id);
    if (PDFV.activeId === op.a.id) PDFV.activeId = "";
    pdToast("已撤销这次标注");
  } else if (op.type === "update") {
    const idx=PDFV.annots.findIndex(a=>a.id===op.a.id);
    if(idx>=0)PDFV.annots[idx]=op.a;
    PDFV.activeId=op.a.id;pdToast("已撤销批注修改");
  } else {
    const arr = PDFV.annots.slice();
    arr.splice(Math.min(op.idx, arr.length), 0, op.a);
    PDFV.annots = arr;
    PDFV.activeId = op.a.id;
    pdToast("已恢复");
  }
  PDFV.undoing = false;
  pdDrawAllAnnots();
  if (PDFV.side) pdRenderSide();
  pdScheduleSave();
}

function pdDelete(id) {
  if (PDFV.readonly) { pdToast("正在查看历史版本，不能修改批注"); return; }
  const idx = PDFV.annots.findIndex((x) => x.id === id);
  const a = idx >= 0 ? PDFV.annots[idx] : null;
  const hadNote = !!(a && a.note);
  if (a) pdPushHist({ type: "del", a: JSON.parse(JSON.stringify(a)), idx });
  PDFV.annots = PDFV.annots.filter((x) => x.id !== id);
  if (PDFV.activeId === id) PDFV.activeId = "";
  pdDrawAllAnnots();
  if (PDFV.side) pdRenderSide();
  pdScheduleSave();
  pdToast(hadNote ? "已删除批注" : "已取消高亮");
}

function pdOpenCard(id) {
  const a = pdAllAnnots().find((x) => x.id === id);
  if (!a) return;
  PDFV.activeId = id;
  // 文件里自带的批注只能看，不改
  if (!a.fileAnnot && (PDFV.annotMode || a.draft)) a.draft = true;
  pdDrawAllAnnots();
  pdRenderSide();
}

/* ---------------- 工具条状态 ---------------- */

function pdTool(t) {
  if (t !== "annot") return;
  pdMarqClear();
  PDFV.annotMode = !PDFV.annotMode;
  const an = document.getElementById("pd-t-annot");
  if (an) an.classList.toggle("on", PDFV.annotMode);
  pdToast(PDFV.annotMode ? "区域批注：拖框选择范围，再点击标记并批注" : "已关闭区域批注，可以自由复制文字");
  Object.values(PDFV.pages).forEach((p) => {
    if (p.sheet) p.sheet.classList.toggle("mode-annot", PDFV.annotMode);
  });
}

function pdHideLabel() {
  const btn = document.getElementById("pd-t-hide");
  if (!btn || !btn.lastChild) return;
  const word = PDFV.kind === "docx";
  btn.lastChild.textContent = PDFV.hideAnnots
    ? (word ? "显示标记" : "显示批注")
    : (word ? "隐藏标记" : "隐藏批注");
}

function pdToggleHide() {
  PDFV.hideAnnots = !PDFV.hideAnnots;
  const btn = document.getElementById("pd-t-hide");
  if (btn) btn.classList.toggle("on", PDFV.hideAnnots);
  pdHideLabel();
  if (PDFV.kind === "docx") {
    // Word：隐藏标记 = 只看最终稿（删除的文字、批注气泡一起收起来）
    const wrap = document.querySelector("#pd-doc .dx-wrap");
    if (wrap) wrap.classList.toggle("dx-hide", PDFV.hideAnnots);
    pdDocxEditable();
    return;
  }
  pdDrawAllAnnots();
}

function pdToggleSide(force) {
  PDFV.side = typeof force === "boolean" ? force : !PDFV.side;
  const side = document.getElementById("pd-side");
  const btn = document.getElementById("pd-t-side");
  if (side) side.classList.toggle("open", PDFV.side);
  if (btn) btn.classList.toggle("on", PDFV.side);
  if (PDFV.side) {
    pdRenderSide();
  }
  setTimeout(pdFitWidth, 80);
}

/* 一条批注是否命中关键字：内容、批注原文、作者、页码、来源 */
function pdAnnotHit(a, q) {
  const hay = [
    a.note || "",
    a.text || "",
    a.author || "",
    "p" + (a.page || ""),
    "第" + (a.page || "") + "页",
    a.fileAnnot ? "文件" : "本系统",
  ].join(" ").toLowerCase();
  return hay.indexOf(q) >= 0;
}

function pdRenderSide() {
  const list = document.getElementById("pd-list");
  if (!list) return;
  if (PDFV.kind === "docx") { pdRenderSideWord(); return; }
  // 从 Word 切回 PDF：把审阅栏还原成批注列表
  const t0 = document.getElementById("pd-side-title");
  if (t0) t0.textContent = "批注管理";
  const lb = document.getElementById("pd-side-lbl");
  if (lb) lb.textContent = "批注管理";
  const qw0 = document.getElementById("pd-side-q-wrap");
  if (qw0) qw0.style.display = "";
  const qi = document.getElementById("pd-side-q");
  if (qi) qi.placeholder = "按关键字筛选批注（内容 / 作者 / 页码）";
  const dr0 = document.getElementById("pd-side-draft");
  if (dr0) dr0.innerHTML = "";
  const all = pdAllAnnots()
    .slice()
    .sort((a, b) => (a.page - b.page) || (pdTop(a) - pdTop(b)));
  const q = (((qi || {}).value) || "").trim().toLowerCase();
  const items = q ? all.filter((a) => pdAnnotHit(a, q)) : all;
  const sn0 = document.getElementById("pd-side-n");
  if (sn0) sn0.textContent = q ? items.length + " / " + all.length + " 条" : all.length + " 条";
  if (!all.length) {
    list.innerHTML = `<div class="pd-empty-list">还没有批注<br>选中文字即可添加</div>`;
    return;
  }
  if (!items.length) {
    list.innerHTML = `<div class="pd-empty-list">没有匹配「${escapeHtml(q)}」的批注</div>`;
    return;
  }
  list.innerHTML = items.map((a) => `
    <div class="pd-item ${PDFV.activeId === a.id ? "active" : ""}" onclick="pdJump('${a.id}')">
      <div class="pd-item-hd">
        <span class="pd-item-page">P${a.page}</span>
        <span class="pd-item-who">${escapeHtml(a.author || "")}</span>
        <span class="pd-item-time">${escapeHtml(a.source==='ai' ? pdShortTime(a.time || "") : a.time || "")}</span>
        ${a.source==='ai' ? `<span class="pd-card-tag">${escapeHtml(a.role||'AI 审阅')}</span>` : ""}
        ${a.fileAnnot ? `<span class="pd-item-tag">文件</span>` : ""}
        <button class="pd-item-del" title="删除" onclick="event.stopPropagation();${
          a.fileAnnot ? `pdDeleteFileAnnot('${a.fkey || ""}','${a.id}')` : `pdDelete('${a.id}')`
        }">✕</button>
      </div>
      <div class="pd-item-txt">${escapeHtml(a.note || (a.draft ? "（未填写内容）" : "（纯高亮）"))}</div>
      ${a.text ? `<div class="pd-item-quote">${escapeHtml(a.text)}</div>` : ""}
    </div>`).join("");
}

/* ---------------- Word：右侧审阅栏（批注 + 修订，可筛选） ---------------- */

let _sideWordData = [];

function pdSideWordCollect() {
  const out = [];
  const paper = document.querySelector("#pd-doc .dx-paper");
  if (!paper) return out;
  // 批注：文档自带（comments.xml）+ 本系统新加的，按正文出现顺序列出
  const cmById = new Map();
  const model = PDFV.docxModel;
  if (model && model.comments) {
    model.comments.forEach((c, k) => {
      cmById.set(String(k), { who: c.author || "", at: c.date || "", text: c.text || "", mine: false });
    });
  }
  for (const c of PDFV.docxComments || []) {
    cmById.set(String(c.id), { who: c.author || PDFV.author || "", at: c.at || "", text: c.text || "", mine: true });
  }
  const cmEl = new Map();   // 批注 id -> 正文里的元素（用于跳转/悬停）
  const cmOrder = [];
  document.querySelectorAll("#pd-doc .dx-cmr, #pd-doc .dx-anchor").forEach((el) => {
    (el.getAttribute("data-cm") || "").split(",").forEach((raw) => {
      const id = raw.trim();
      if (!id) return;
      if (!cmEl.has(id)) cmEl.set(id, el);
      if (!cmOrder.includes(id)) cmOrder.push(id);
    });
  });
  const cmIds = cmOrder.concat([...cmById.keys()].filter((id) => !cmOrder.includes(id)));
  for (const id of cmIds) {
    const c = cmById.get(id);
    if (!c) continue;
    out.push({
      kind: "cm",
      who: c.who,
      time: DOCX.fmtDate(c.at),
      text: c.text,
      cm: id,
      mine: c.mine,
      el: cmEl.get(id) || null,
    });
  }
  // 修订：按文档顺序把删除 / 插入片段列出来
  paper.querySelectorAll(".dx-del, .dx-ins").forEach((el) => {
    out.push({
      kind: el.classList.contains("dx-del") ? "del" : "ins",
      who: el.getAttribute("data-who") || "",
      time: DOCX.fmtDate(el.getAttribute("data-at") || "") || "",
      text: el.textContent || "",
      el,
    });
  });
  return out;
}

function pdRenderSideWord(keepDraft) {
  const list = document.getElementById("pd-list");
  if (!list) return;
  const title = document.getElementById("pd-side-title");
  if (title) title.textContent = "批注与修订";
  const lbl = document.getElementById("pd-side-lbl");
  if (lbl) lbl.textContent = "审阅";
  const qw = document.getElementById("pd-side-q-wrap");
  if (qw) qw.style.display = "";
  if (!keepDraft) pdRenderCmDraft();

  _sideWordData = pdSideWordCollect();
  const q = ((document.getElementById("pd-side-q") || {}).value || "").trim().toLowerCase();
  const rows = _sideWordData
    .map((x, i) => ({ ...x, i }))
    .filter((x) => {
      if (!q) return true;
      const tag = x.kind === "cm" ? "批注" : x.kind === "del" ? "删除" : "插入";
      return ((x.text || "") + " " + (x.who || "") + " " + tag).toLowerCase().indexOf(q) >= 0;
    });

  const nAll = _sideWordData.length;
  const sn = document.getElementById("pd-side-n");
  if (sn) sn.textContent = q ? rows.length + " / " + nAll + " 条" : nAll + " 条";
  const c = document.getElementById("pd-count");
  if (c) c.textContent = String(nAll);

  if (!rows.length) {
    list.innerHTML = `<div class="pd-empty-list">${q ? "没有匹配的批注或修订" : "还没有批注和修订<br>选中正文里的文字，点「加批注」"}</div>`;
    return;
  }
  list.innerHTML = rows.map((x) => {
    const tag = x.kind === "cm" ? "批注" : x.kind === "del" ? "删除" : "插入";
    const cls = x.kind === "cm" ? "cm" : x.kind === "del" ? "del" : "ins";
    // 正文里找不到锚点（批注圈的字已经被删掉之类）也要照样列出来，不能整块崩掉
    if (x.el) x.el.dataset.side = "s" + x.i;
    return `<div class="pd-item pd-item-k-${cls}" onclick="pdJumpSide(${x.i})">
      <div class="pd-item-hd">
        <span class="pd-tag ${cls}">${tag}</span>
        <span class="pd-item-who">${escapeHtml(x.who || "")}</span>
        <span class="pd-item-time">${escapeHtml(x.time || "")}</span>
      </div>
      <div class="pd-item-txt">${escapeHtml(x.text || "（无内容）")}</div>
    </div>`;
  }).join("");
}

function pdFilterSide() {
  if (PDFV.kind === "docx") pdRenderSideWord(true);
  else pdRenderSide();
}

function pdJumpSide(i) {
  const it = _sideWordData[i];
  if (!it) return;
  if (!it.el && it.cm) {
    it.el = document.querySelector('#pd-doc [data-cm*="' + it.cm + '"]');
  }
  if (!it.el) return;
  it.el.scrollIntoView({ block: "center", behavior: "smooth" });
  it.el.classList.add("dx-flash");  setTimeout(() => it.el.classList.remove("dx-flash"), 1600);
}

/* 选中文字 → 加一条批注（右侧出输入框） */

function pdRenderCmDraft() {
  const box = document.getElementById("pd-side-draft");
  if (!box) return;
  const d = PDFV.docxCmDraft;
  if (!d) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="pd-cm-draft">
      <div class="pd-cm-quote">${escapeHtml(d.quote || "")}</div>
      <textarea id="pd-cm-input" placeholder="写批注…">${escapeHtml(d.text||'')}</textarea>
      <div class="pd-cm-ft">
        <button class="pd-mini" onclick="pdDocxCommentCancel()">取消</button>
        <button class="pd-mini primary" onclick="pdDocxCommentSave()">批注</button>
      </div>
    </div>`;
  const ta = document.getElementById("pd-cm-input");
  if (ta) {
    ta.oninput=()=>{if(PDFV.docxCmDraft===d)d.text=ta.value;};
    ta.focus();
    ta.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") pdDocxCommentSave();
      else if (e.key === "Escape") pdDocxCommentCancel();
      e.stopPropagation();
    });
  }
}

function pdDocxAddComment() {
  if (PDFV.readonly) { pdToast("正在查看历史版本，不能加批注"); return; }
  if (PDFV.kind !== "docx" || !PDFV.docxModel) { pdToast("只有 Word 文档能加批注"); return; }
  const sel = window.getSelection();
  const paper = document.querySelector("#pd-doc .dx-paper");
  if (!paper) return;
  if (!sel || sel.isCollapsed || !sel.rangeCount) { pdToast("先在正文里选中要批注的文字"); return; }
  const range = sel.getRangeAt(0);
  if (!paper.contains(range.startContainer) || !paper.contains(range.endContainer)) {
    pdToast("先在正文里选中文字");
    return;
  }
  const hits = [];
  for (const el of paper.querySelectorAll(".dx-r")) {
    if (!el.getAttribute("data-rid")) continue;
    if (!range.intersectsNode(el)) continue;
    const rid = Number(el.getAttribute("data-rid"));
    const src = pdDocxRunSrc(rid);
    if (!src.length) continue;
    const box = document.createRange();
    box.selectNodeContents(el);
    const coversStart = range.compareBoundaryPoints(Range.START_TO_START, box) <= 0;
    const coversEnd = range.compareBoundaryPoints(Range.END_TO_END, box) >= 0;
    const s = coversStart ? 0 : pdDocxShowToModel(rid, pdOffsetIn(el, range.startContainer, range.startOffset)).pos;
    const e = coversEnd ? src.length : pdDocxShowToModel(rid, pdOffsetIn(el, range.endContainer, range.endOffset)).pos;
    if (e > s) hits.push({ rid, s, e });
  }
  if (!hits.length) { pdToast("这段文字没法批注（表格或图片里暂时不支持）"); return; }
  const quote = range.toString().replace(/\s+/g, " ").trim().slice(0, 300);
  PDFV.docxCmDraft = { hits, quote };
  pdToggleSide(true);
  pdRenderCmDraft();
  sel.removeAllRanges();
}

function pdDocxCommentCancel() {
  PDFV.docxCmDraft = null;
  pdRenderCmDraft();
}

async function pdDocxCommentSave() {
  if(PDFV.manualUserBusy||PDFV.readonly||PDFV.cmp||PDFV.revisionBusy)return;
  const ta = document.getElementById("pd-cm-input");
  const text = ((ta && ta.value) || "").trim();
  const d = PDFV.docxCmDraft;
  if (!d || !d.hits || !d.hits.length) { PDFV.docxCmDraft = null; pdRenderCmDraft(); return; }
  if (!text) { pdToast("写点批注内容再保存"); if (ta) ta.focus(); return; }
  d.text=text;
  const context=pdManualAnnotationContext();PDFV.manualUserBusy=true;
  try{
    pdToast(window.parent!==window?'正在查询父容器当前登录用户…':'正在提交评注…');
    const user=await pdManualAnnotationUser();pdManualAnnotationCheck(context);
    if(PDFV.docxCmDraft!==d)throw Error('评注草稿已取消或变化，未提交');
    pdUseManualUser(user);
  const h = d.hits[0];
  const last = d.hits[d.hits.length - 1];
  const endPos = h.rid === last.rid ? last.e : h.e;
  const dup = (PDFV.docxComments || []).find(
    (c) => Number(c.rid) === h.rid && Number(c.start) === h.s && Number(c.end) === endPos);
  if (dup) {
    dup.text = text;
    dup.quote = d.quote;
    dup.author = PDFV.author;
    dup.at = new Date().toISOString();
    PDFV.docxCmDraft = null;
    pdRenderDocxAgain();
    pdSaveDocxEdits();
    pdRenderCmDraft();
    pdRenderSideWord(true);
    pdToast("这处已有批注，已更新内容");
    return;
  }
  const id = "c" + Date.now().toString(36) + Math.floor(Math.random() * 89 + 10);
  (PDFV.docxComments || (PDFV.docxComments = [])).push({
    id,
    rid: h.rid,
    start: h.s,
    end: h.rid === last.rid ? last.e : h.e,
    text,
    quote: d.quote,
    author: PDFV.author,
    at: new Date().toISOString(),
  });
  PDFV.docxCmDraft = null;
  pdRenderDocxAgain();
  pdSaveDocxEdits();
  pdRenderCmDraft();
  pdRenderSideWord(true);
  pdToast("批注已加上");
  }catch(e){pdToast('评注未提交：'+e.message);}
  finally{PDFV.manualUserBusy=false;}
}

document.addEventListener("click", (e) => {
  const b = e.target && e.target.closest ? e.target.closest(".dx-b-del") : null;
  if (!b) return;
  e.stopPropagation();
  const id = b.getAttribute("data-cm");
  PDFV.docxComments = (PDFV.docxComments || []).filter((c) => c.id !== id);
  pdRenderDocxAgain();
  pdSaveDocxEdits();
  pdRenderSideWord(true);
  pdToast("批注已删除");
}, true);

function pdJump(id) {
  const a = pdAllAnnots().find((x) => x.id === id);
  if (!a) return;
  PDFV.activeId = id;
  const rec = PDFV.pages[a.page];
  if (rec) {
    const y = pdTop(a) * (rec.height || 800) - 80;
    document.getElementById("pd-stage").scrollTo({ top: rec.sheet.offsetTop + y, behavior: "smooth" });
  }
  pdDrawAllAnnots();
  pdRenderSide();
  const hl = document.querySelector(`.pd-hl[data-id="${id}"]`);
  if (hl) { hl.classList.add("flash"); setTimeout(() => hl.classList.remove("flash"), 1900); }
}

function pdCountRefresh() {
  pdCountText();
  setTimeout(pdFitWidth, 80);
}

function pdOnScroll() {
  const stage = document.getElementById("pd-stage");
  if (!stage || !PDFV.doc) return;
  const top = stage.scrollTop + 80;
  let cur = 1;
  Object.keys(PDFV.pages).forEach((n) => {
    const rec = PDFV.pages[n];
    if (rec && rec.sheet && rec.sheet.offsetTop <= top) cur = parseInt(n, 10);
  });
  PDFV.pageNo = cur;
  const inp = document.getElementById("pd-pageno");
  if (inp && document.activeElement !== inp) inp.value = cur;
}

function pdGoto(n) {
  if (!PDFV.doc) return;
  const p = Math.max(1, Math.min(PDFV.doc.numPages, n || 1));
  const rec = PDFV.pages[p];
  if (rec && rec.sheet) {
    document.getElementById("pd-stage").scrollTo({ top: rec.sheet.offsetTop - 16, behavior: "smooth" });
  }
}

async function pdRerender() {
  pdMarqClear();
  if (!PDFV.doc) return;
  PDFV.rendering = true;
  for (let n = 1; n <= PDFV.doc.numPages; n++) {
    await pdRenderPage(n);
    await pdDrawPageAnnots(n);
  }
  pdLayoutDocWidth();
  PDFV.rendering = false;
}

async function pdZoom(dir) {
  if (!PDFV.doc || PDFV.rendering) return;
  const old = PDFV.zoom;
  PDFV.zoom = Math.max(0.4, Math.min(3, old * (dir > 0 ? 1.15 : 1 / 1.15)));
  if (Math.abs(PDFV.zoom - old) < 0.001) return;
  pdZoomLabel();
  const stage = document.getElementById("pd-stage");
  const keep = stage.scrollTop / Math.max(1, stage.scrollHeight);
  await pdRerender();
  stage.scrollTop = keep * stage.scrollHeight;
  pdOnScroll();
}

/** 舞台变窄/变宽（开关批注面板、窗口缩放）时，自动选一个「纸张 + 批注轨」都放得下的缩放。 */
async function pdFitWidth() {
  if (!PDFV.doc || PDFV.rendering || PDFV.cmp) return;
  const stage = document.getElementById("pd-stage");
  if (!stage) return;
  if (!stage.clientWidth) return;
  const base = (await PDFV.doc.getPage(1)).getViewport({ scale: 1 }).width;
  const target = Math.max(360, Math.min(base * 1.3, stage.clientWidth - 352));
  const z = Math.max(0.4, Math.min(2.4, target / base));
  if (Math.abs(z - PDFV.zoom) < 0.03) return;
  PDFV.zoom = z;
  pdZoomLabel();
  await pdRerender();
}

function pdZoomLabel() {
  const el = document.getElementById("pd-zoomval");
  if (el) el.textContent = Math.round(PDFV.zoom * 100) + "%";
}


/* ---------------- 导出 XFDF（WPS / Adobe 可导入） ---------------- */

// 选中一条高亮后，Delete / Backspace 直接取消
document.addEventListener("keydown", (e) => {
  if (!document.querySelector(".pd-root")) return;
  const tag = ((e.target && e.target.tagName) || "").toLowerCase();
  if (tag === "input" || tag === "textarea") return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    if (PDFV.kind === "docx") pdDocxUndo();
    else pdUndo();
    return;
  }
  if (e.key === "Escape") {
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
    if (PDFV.activeId) {
      PDFV.activeId = "";
      pdDrawAllAnnots();
      if (PDFV.side) pdRenderSide();
    }
    return;
  }
  if (e.key === "Delete" || e.key === "Backspace") {
    if (PDFV.kind === "docx") {
      if (pdDocxDeleteSelection()) e.preventDefault();
      return;
    }
    if (PDFV.activeId) {
      e.preventDefault();
      pdDelete(PDFV.activeId);
    }
  }
});

// 点到别处（纸张空白、正文、工具栏）就取消选中：让下一次拖选干净开始
document.addEventListener("mousedown", (e) => {
  const work = document.getElementById("pd-work");
  if (!work || work.style.display === "none" || !PDFV.activeId) return;
  const t = e.target;
  if (!t || !t.closest) return;
  if (t.closest(".pd-hl") || t.closest(".pd-card")
      || t.closest(".pd-item") || t.closest(".pd-side") || t.closest(".pd-toolbar")
      || t.closest(".pd-verbar") || t.closest(".pd-pending")) return;
  PDFV.activeId = "";
  pdDrawAllAnnots();
  if (PDFV.side) pdRenderSide();
});

async function pdExportPdf() {
  if(PDFV.kind==='docx'){await pdExportDocxFile();return;}
  try{pdToast('正在生成PDF…');const file=await pdCurrentPdfFile();const a=document.createElement('a');a.href=URL.createObjectURL(file.blob);a.download=file.filename.replace(/\.pdf$/i,'-带批注.pdf');a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);pdToast('已导出当前PDF，未覆盖已保存版本');}catch(e){pdToast('导出失败：'+e.message);}
}

/** Snapshot includes draft edits but never writes them into a saved sidecar. */
function pdRevisionPayload(requestId=crypto.randomUUID()) {
  return {base_version:PDFV.ver||1,request_id:requestId,annots:JSON.parse(JSON.stringify(PDFV.annots.filter(a=>!a.draft).map(a=>({id:a.id,page:a.page,rects:a.rects,text:a.text,note:a.note,author:a.author,time:a.time,...(a.source==='ai'?{source:'ai',role:a.role||'AI 审阅'}:{})})))),file_drop:[...(PDFV.fileDrop||[])]};
}
async function pdCurrentPdfFile(snapshot=null) {
  if(PDFV.revisionBusy&&!snapshot)throw Error('正在保存新版本，请等待保存结果后导出');
  if(!snapshot&&PDFV.manualSave)throw Error('有手动保存未确认，请先核对');
  if(!PDFV.cur||!PDFV.doc||PDFV.kind==='docx'||PDFV.rendering||PDFV.remoteLoading||PDFV.cmp)throw Error('请先打开PDF并等待加载完成');
  if(PDFV.unsaved)throw Error('请先保存当前文档版本');
  if(!snapshot&&PDFV.annots.some(a=>a.draft))throw Error('请先完成或取消未确认的批注');
  if(PDFV.annotsLoadError)throw Error(PDFV.annotsLoadError);
  const docId=PDFV.cur.id,documentVersion=PDFV.ver||1,payload=snapshot?{...snapshot,base_version:PDFV.ver||1}:pdRevisionPayload();
  const filename=(PDFV.cur.pdfName||PDFV.cur.name||'文档.pdf').replace(/\.pdf$/i,'')+'.pdf';
  const annotationCount=payload.annots.length;
  const edited=annotationCount>0||payload.file_drop.length;
  const url=API_BASE+'/api/modules/pdf/'+(edited?'export/':'file/')+encodeURIComponent(docId)+'?v='+documentVersion;
  const response=await fetch(url,edited?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),cache:'no-store'}:{cache:'no-store'});
  if(response.status===404||response.status===405)throw Error('当前运行的后端尚未支持PDF修改导出，请手动运行新版程序；删除修改仍保留在本页');
  if(!response.ok||!(response.headers.get('content-type')||'').includes('application/pdf')){const failure=await response.json().catch(()=>({}));throw Error(failure.message||'无法生成当前PDF，请确认使用更新后的后端');}
  const blob=await response.blob();if(!blob.size||blob.size>200*1024*1024)throw Error('PDF文件为空或超过200MiB');
  if(new TextDecoder().decode(await blob.slice(0,5).arrayBuffer())!=='%PDF-')throw Error('返回内容不是PDF文件');
  if(PDFV.cur?.id!==docId||(PDFV.ver||1)!==documentVersion)throw Error('文档或版本已切换，未发送文件');
  return {blob,filename,mimeType:'application/pdf',size:blob.size,docId,documentVersion,annotationCount};
}
function pdAiStableToken(seed){
  const text=String(seed??'');let a=2166136261>>>0,b=5381>>>0;
  for(let i=0;i<text.length;i++){const c=text.charCodeAt(i);a=Math.imul(a^c,16777619)>>>0;b=((Math.imul(b,33)>>>0)^c)>>>0;}
  return a.toString(36)+b.toString(36);
}
async function pdApplyAiWordAnnotations(annotations,options={}){
  const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
  if(!PDFV.cur||!PDFV.docxModel||PDFV.rendering||PDFV.remoteLoading||PDFV.readonly||PDFV.cmp||PDFV.pending||PDFV.revisionBusy)fail('NOT_READY','请等待当前Word文档加载完成或退出只读/比对');
  if(PDFV.manualSave)fail('SAVE_UNKNOWN','手动保存尚未确认，请先重试原保存按钮');
  const seed=options.requestId||crypto.randomUUID(),pending=[];
  for(const [index,a]of annotations.entries()){
    let rid=a.rid,start=a.start,end=a.end;
    if(rid===undefined){
      const quote=String(a.text||'');if(!quote)fail('INVALID_WORD_ANCHOR','Word批注需提供引用原文text或rid/start/end');
      const matches=[];for(const [id,text]of PDFV.docxModel.runText||[]){let at=String(text).indexOf(quote);while(at>=0){matches.push({rid:Number(id),start:at,end:at+quote.length});at=String(text).indexOf(quote,at+1);}}
      if(matches.length!==1)fail('WORD_ANCHOR_NOT_UNIQUE','引用原文未匹配或匹配多处，请提供明确rid/start/end');
      ({rid,start,end}=matches[0]);
    }
    const text=PDFV.docxModel.runText.get(rid);if(typeof text!=='string'||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||end>text.length)fail('INVALID_WORD_ANCHOR','Word批注锚点范围无效');
    pending.push({id:'ai-'+pdAiStableToken(seed+':'+index),rid,start,end,text:a.note,quote:text.slice(start,end),author:a.author||'AI 助手',at:a.time||pdNow(),source:'ai',role:a.role||'AI 审阅'});
  }
  const fresh=[];for(const a of pending){const old=PDFV.docxComments.find(c=>c.id===a.id);if(old){if(old.rid!==a.rid||old.start!==a.start||old.end!==a.end||old.text!==a.text)fail('REQUEST_ID_CONFLICT','同一Word批注请求对应不同内容');}else fresh.push(a);}PDFV.docxComments.push(...fresh);
  pdRenderDocxAgain();if(PDFV.side)pdRenderSideWord(true);
  return {docId:PDFV.cur.id,saved:false,draft:true,added:fresh.length,currentVersion:PDFV.ver,version:PDFV.ver,documentType:'docx',annotations:pending.map(a=>({annotationId:a.id,...a}))};
}
async function pdCurrentWordFile(snapshot=null){
  if(!PDFV.cur||!PDFV.docxModel||PDFV.rendering||PDFV.remoteLoading||PDFV.cmp)throw Error('请等待Word文档加载完成');
  const id=PDFV.cur.id,version=PDFV.ver,buf=PDFV.docxBuf||await pdFetchBytes(id,version),bytes=await DOCX.exportBytes(buf,snapshot?.docx_edits||PDFV.docxEdits||{},snapshot?.operator||PDFV.author,snapshot?.docx_ins||PDFV.docxIns||{},snapshot?.annots||PDFV.docxComments||[]);
  if(PDFV.cur?.id!==id||PDFV.ver!==version)throw Error('Word文档已切换，未发送文件');
  const mimeType='application/vnd.openxmlformats-officedocument.wordprocessingml.document';return {blob:new Blob([bytes],{type:mimeType}),filename:(PDFV.cur.pdfName||'文档.docx').replace(/\.(?:pdf|docx)$/i,'')+'.docx',mimeType,size:bytes.byteLength,docId:id,documentVersion:version,documentType:'docx',annotationCount:PDFV.docxComments.length};
}
async function pdApplyAiAnnotationsAndSave(annotations,options={}){
  if(PDFV.kind==='docx')return pdApplyAiWordAnnotations(annotations,options);
  const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
  if(!PDFV.cur||!PDFV.doc||PDFV.kind!=='pdf')fail('NOT_READY','请先打开PDF并等待加载完成');
  if(PDFV.revisionBusy)fail('NOT_READY','当前正在保存新版本，请稍后重试');
  if(PDFV.readonly)fail('READONLY','当前为只读历史版本，无法添加AI批注');
  if(PDFV.cmp)fail('NOT_READY','当前处于版本比对视图，请退出比对后再添加AI批注');
  if(PDFV.rendering||PDFV.remoteLoading)fail('NOT_READY','PDF仍在加载，请稍后重试');
  if(PDFV.annotsLoadError)fail('NOT_READY',PDFV.annotsLoadError);
  if(PDFV.unsaved)fail('NOT_READY','当前文档尚未保存正式版本，请先保存版本后再添加AI批注');
  if(PDFV.pending)fail('PENDING_VERSION','请先确认或放弃待定版本后再添加AI批注');
  if(PDFV.manualSave)fail('SAVE_UNKNOWN','手动保存尚未确认，请先重试原保存按钮');
  if(PDFV.revisionRequest||PDFV.parentRevision)fail('SAVE_UNKNOWN','上次版本保存尚未确认，请先核对后再添加AI批注');
  if((PDFV.annots||[]).some(a=>a.draft))fail('DRAFT_PENDING','当前有未确认的批注草稿，请先完成或取消后再添加AI批注');
  if(!Array.isArray(annotations)||!annotations.length)fail('INVALID_ANNOTATIONS','缺少AI批注内容');
  const id=PDFV.cur.id,base=PDFV.ver||1,openSeq=PDFV.openSeq,doc=PDFV.doc;
  for(const a of annotations)if(!Number.isSafeInteger(a.page)||a.page<1||a.page>doc.numPages||!PDFV.pages[a.page])fail('INVALID_PAGE','批注页码不存在或页面尚未加载');
  const seed=String(options.requestId||crypto.randomUUID());
  const now=pdNow();
  const additions=annotations.map((it,index)=>({
    id:('ai-'+pdAiStableToken(seed+':'+index)).slice(0,64),
    page:it.page,rects:it.rects.map(r=>({x:r.x,y:r.y,w:r.w,h:r.h})),text:it.text||'',note:it.note,author:it.author||PDFV.author||'AI 助手',time:it.time||now,source:'ai',role:it.role||'AI 审阅'
  }));
  // Compatibility name retained; incoming AI annotations never create a revision.
  const existing=new Map((PDFV.annots||[]).map(a=>[a.id,a]));
  const fresh=[];for(const a of additions){const old=existing.get(a.id);if(old){if(JSON.stringify(old.rects)!==JSON.stringify(a.rects)||old.note!==a.note||old.page!==a.page)fail('REQUEST_ID_CONFLICT','同一批注请求已用于不同内容');}else fresh.push(a);}
  if(PDFV.cur?.id!==id||(PDFV.ver||1)!==base||PDFV.openSeq!==openSeq||PDFV.doc!==doc)fail('DOCUMENT_CHANGED','当前文档已变化，未添加批注');
  PDFV.annots.push(...fresh);if(fresh.length)PDFV.activeId=fresh.at(-1).id;
  for(const a of fresh)pdPushHist({type:'add',a});
  pdDrawAllAnnots();if(PDFV.side)pdRenderSide();pdVerBadge();
  if(typeof pdToast==='function')pdToast('已添加 '+fresh.length+' 条AI批注，正在自动保存当前版本，不创建新版本');
  return {docId:id,saved:false,draft:true,added:fresh.length,previousVersion:base,currentVersion:base,version:base,annotations:additions.map(a=>({annotationId:a.id,page:a.page,rects:a.rects.map(r=>({...r})),text:a.text,note:a.note,author:a.author,time:a.time,source:'ai',role:a.role||'AI 审阅'}))};
}
/** Legacy entry now only acknowledges an applied batch; it never saves or increments a version. */
async function pdCommitAiAnnotationBatch(job){
  if(PDFV.cur?.id!==job.id||PDFV.doc!==job.doc||PDFV.openSeq!==job.seq||(PDFV.ver||1)!==job.base)throw Object.assign(Error('批次对应文档已变化'),{code:'DOCUMENT_CHANGED'});
  return {applied:true,saved:false,localSaved:false,parentSaved:false,versionCreated:false,added:job.added,batchId:job.batchId,currentVersion:job.base,version:job.base};
}
async function pdSaveCurrentVersion(){if(typeof pdAiHasPendingSave==='function'&&pdAiHasPendingSave())return pdRetryAiSave();return pdSaveVersionAction('current');}
async function pdSaveVersionAction(saveMode){
  if(PDFV.aiStorageBusy){pdToast('正在保存AI批注，请等待后再手动保存');return;}
  if(PDFV.manualUserBusy){pdToast('正在查询评注人员，请等待评注提交完成后保存');return;}
  if(!['current','newVersion'].includes(saveMode)||PDFV.revisionBusy)return;
  if(saveMode==='newVersion'&&PDFV.pending&&PDFV.cur){
    const id=PDFV.cur.id,base=PDFV.ver,next=PDFV.pending.v;await pdCommitVersion();
    if(PDFV.cur?.id===id&&!PDFV.pending&&PDFV.ver===next){try{if(window.PDFMessageBridge?.canSave())await window.PDFMessageBridge.saveToParent(null,{saveMode:'newVersion',previousVersion:base,currentVersion:next,externalVersionId:PDFV.externalVersionId||null,operator:PDFV.author,savedAt:new Date().toISOString()});}catch(e){pdToast('本机已保存上传版本，妙搭保存未确认：'+e.message);}}return;
  }
  if(!PDFV.cur||(PDFV.kind==='docx'?!PDFV.docxModel:!PDFV.doc)||PDFV.readonly||PDFV.cmp||PDFV.rendering||PDFV.remoteLoading||PDFV.pending||PDFV.unsaved){pdToast('请打开当前可编辑的正式版本，并处理待定版本');return;}
  if(PDFV.annotsLoadError||(PDFV.annots||[]).some(a=>a.draft)){pdToast(PDFV.annotsLoadError||'请先完成或取消批注草稿');return;}
  if(PDFV.revisionRequest||PDFV.parentRevision){pdToast('之前的批次或版本保存尚未确认，请先核对');return;}
  const buttons=['pd-save-current','pd-save-new'].map(id=>document.getElementById(id)).filter(Boolean);
  PDFV.revisionBusy=true;buttons.forEach(b=>b.disabled=true);
  let localSaved=false;
  try{
    if(PDFV.manualSave&&PDFV.manualSave.mode!==saveMode)throw Error('上次保存未确认，请点击原保存按钮重试，不能切换保存方式');
    if(!PDFV.manualSave){
      if(window.PDFMessageBridge?.retryPending())throw Error('此前父容器保存结果尚未确认，请先重试原批次保存');
      if(PDFV.kind==='docx'){pdDocxSweepDom();await pdFlushDocxEdits();}
      const id=PDFV.cur.id,base=PDFV.ver;
      const payload=PDFV.kind==='docx'?{base_version:base,request_id:crypto.randomUUID(),annots:JSON.parse(JSON.stringify(PDFV.docxComments||[])),file_drop:[],docx_edits:JSON.parse(JSON.stringify(PDFV.docxEdits||{})),docx_ins:JSON.parse(JSON.stringify(PDFV.docxIns||{})),operator:PDFV.author,role:'审核人'}:{...pdRevisionPayload(),operator:PDFV.author,role:'审核人'};
      PDFV.manualSave={id,base,mode:saveMode,payload,externalVersionId:PDFV.externalVersionId||null,local:null};
    }
    const job=PDFV.manualSave;
    if(job.id!==PDFV.cur.id||PDFV.ver!==(job.local?.current||job.base)||job.externalVersionId!==(PDFV.externalVersionId||null))throw Error('文档或版本已切换，未保存其他文档');
    if(!job.local){
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),45000);
      let response;try{response=await fetch(API_BASE+'/api/modules/pdf/'+(saveMode==='current'?'save-current/':'revision/')+encodeURIComponent(job.id),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(job.payload),cache:'no-store',signal:controller.signal});}finally{clearTimeout(timer);}
      if(response.status===404||response.status===405)throw Error('当前运行后端未支持此保存接口，需要加载新版后端；本页修改仍保留');
      const result=await response.json();
      if(!response.ok||!result.success)throw Error(result.message||'保存未确认');
      const expected=job.base+(saveMode==='newVersion'?1:0),data=result.data;
      if(data?.saved!==true||data.requestId!==job.payload.request_id||data.current!==expected||data.version?.v!==expected||(data.latestCurrent!==undefined&&data.latestCurrent!==expected))throw Error('保存回执不匹配，请核对，未重复创建版本');
      if(PDFV.cur?.id!==job.id||PDFV.ver!==job.base||job.externalVersionId!==(PDFV.externalVersionId||null))throw Error('本机已保存但页面已切换，请重新打开原文档');
      job.local=data;PDFV.ver=expected;PDFV.viewVer=null;
      const meta=PDFV.files.find(f=>f.id===job.id);if(meta){meta.current=expected;if(saveMode==='newVersion'&&!meta.versions.some(v=>v.v===expected))meta.versions.push(data.version);}
      PDFV.savedAnnots=JSON.parse(JSON.stringify(job.payload.annots));PDFV.savedFileDrop=[...job.payload.file_drop];pdVerBadge();
    }
    localSaved=true;
    if(window.PDFMessageBridge?.canSave()){
      await window.PDFMessageBridge.saveToParent(job.payload,{saveMode:job.mode,previousVersion:job.base,currentVersion:job.local.current,externalVersionId:job.externalVersionId,operator:job.payload.operator,savedAt:new Date().toISOString()});
    }
    const completion={saveMode:job.mode,previousVersion:job.base,currentVersion:job.local.current,externalVersionId:job.externalVersionId,localSaved:true,parentSaved:!!window.PDFMessageBridge?.canSave()};
    PDFV.manualSave=null;window.PDFMessageBridge?.notifySaved?.(completion);pdVerBadge();pdToast((saveMode==='current'?'已保存当前版本 v':'已保存并切换到新版本 v')+PDFV.ver+(window.PDFMessageBridge?.canSave()?'，妙搭已确认保存':'（本机保存，妙搭未注册接收器）'));
  }catch(e){pdToast((localSaved?'本机已保存，妙搭保存未确认：':'保存未确认：')+e.message+'；重试原按钮将复用同一请求');}
  finally{PDFV.revisionBusy=false;buttons.forEach(b=>b.disabled=false);}
}
async function pdSaveNewVersion(){
  if(PDFV.kind==='docx')return pdSaveDocxAsVersion();
  const button=document.getElementById('pd-save-parent');if(PDFV.revisionBusy||button?.disabled)return;
  if(!PDFV.cur||!PDFV.doc||PDFV.kind!=='pdf'||PDFV.readonly||PDFV.cmp||PDFV.rendering||PDFV.unsaved){pdToast('请打开当前可编辑的已保存PDF版本');return;}
  PDFV.revisionBusy=true;if(button){button.disabled=true;button.textContent='保存中…';}
  let savedVersion=null,parentStage=false;
  try{
    // A parent-save timeout retries the same file, never creates another revision.
    if(PDFV.parentRevision){
      const p=PDFV.parentRevision;if(p.id!==PDFV.cur.id||p.v!==PDFV.ver)throw Error('上次父网页保存尚未确认，请先核对原文档');
      savedVersion=p.v;parentStage=true;await window.PDFMessageBridge.saveToParent(p.payload);PDFV.parentRevision=null;pdToast('父网页已确认保存上次的新版本 v'+p.v);return;
    }
    if(window.PDFMessageBridge?.retryPending()){await window.PDFMessageBridge.saveToParent();pdToast('父网页已确认保存上次的文件');return;}
    const id=PDFV.cur.id;
    if(PDFV.pending)throw Error('请先确认或放弃上传的待定版本');
    if(PDFV.annots.some(a=>a.draft))throw Error('请先完成或取消未确认批注');
    if(PDFV.annotsLoadError)throw Error(PDFV.annotsLoadError);
    if(!PDFV.revisionRequest)PDFV.revisionRequest={id,payload:{...pdRevisionPayload(),operator:PDFV.author||'',role:'审核人'}};
    const request=PDFV.revisionRequest;if(request.id!==id||request.payload.base_version!==(PDFV.ver||1))throw Error('上次版本保存结果未确认，请核对后重新打开');
    let response,result;try{response=await fetch(API_BASE+'/api/modules/pdf/revision/'+encodeURIComponent(id),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request.payload),cache:'no-store'});if(response.status!==404&&response.status!==405)result=await response.json();}catch{throw Error('新版本保存结果未知，请核对。再次点击只重发同一保存请求');}
    if(response.status===404||response.status===405){PDFV.revisionRequest=null;throw Error('当前后端不支持保存新版本，请手动运行新版程序');}
    if(!response.ok||!result.success){if(response.status<500&&!/未确认|核对|已存在/.test(result.message||''))PDFV.revisionRequest=null;throw Error(result.message||'保存失败，未确认新版本');}
    const v=result.data?.current;if(result.data?.saved!==true||result.data?.requestId!==request.payload.request_id||!Number.isSafeInteger(v)||v!==request.payload.base_version+1||result.data.version?.v!==v)throw Error('未收到有效版本确认，请核对后不要重复创建');
    savedVersion=v;
    if(PDFV.cur?.id!==id||(PDFV.ver||1)!==request.payload.base_version)throw Error('版本已保存，但页面已切换；请重新打开原文档查看');
    if(result.data.latestCurrent!==undefined&&result.data.latestCurrent!==v)throw Error('此保存请求已完成，但服务器已有更新版本，请重新打开查看，不会倒退当前版本');
    const existing=PDFV.files.find(d=>d.id===id);if(existing){existing.current=v;existing.versions=existing.versions||[];if(!existing.versions.some(x=>x.v===v))existing.versions.push(result.data.version);}
    // Keep edits made while the request was in flight as unsaved memory edits.
    PDFV.savedAnnots=JSON.parse(JSON.stringify(request.payload.annots));PDFV.savedFileDrop=[...request.payload.file_drop];
    PDFV.ver=v;PDFV.viewVer=null;PDFV.revisionRequest=null;pdVerBadge();
    if(window.PDFMessageBridge?.canSave()){
      parentStage=true;PDFV.parentRevision={id,v,payload:request.payload};
      await window.PDFMessageBridge.saveToParent(request.payload);PDFV.parentRevision=null;
      pdToast('已保存为 v'+v+'，父网页已确认保存');
    }else pdToast('已保存为 v'+v+'；父网页未注册接收器，本机版本已保存');
  }catch(error){pdToast((savedVersion?'本机已保存为 v'+savedVersion+(parentStage?'，父网页保存未确认：':'；'):'')+error.message);}
  finally{PDFV.revisionBusy=false;if(button?.isConnected){button.disabled=false;button.textContent='保存新版本';}}
}
// Kept for existing integrations: explicit toolbar saving now creates a revision.
async function pdSaveToParent(){return pdSaveVersionAction('newVersion');}

/* ---------------- 保存 / 导出 ---------------- */

function pdScheduleSave() {
  pdCountRefresh();
  clearTimeout(PDFV.saveTimer);
  if(PDFV.kind==='pdf'){PDFV.saveTimer=0;pdVerBadge();return;}
  PDFV.saveTimer = setTimeout(pdSaveNow, 600);
}

let pdPersistQueue=Promise.resolve();
async function pdSaveNow(options={}) {
  if(PDFV.kind==='pdf'){if(options.strict)throw Object.assign(Error('请点击“保存新版本”，不会覆盖已保存版本'),{code:'EXPLICIT_SAVE_REQUIRED'});return {saved:false,draft:true};}
  const docId=PDFV.cur?.id,version=PDFV.ver||1;
  if(!docId||PDFV.readonly){const error=Error('当前文档不可保存');if(options.strict)throw error;return {saved:false};}
  const job=async()=>{
    if(PDFV.cur?.id!==docId||(PDFV.ver||1)!==version||PDFV.readonly){const error=Error('文档或版本已切换，未写入其他文档');error.code='DOCUMENT_CHANGED';throw error;}
    const payload=PDFV.annots.filter(a=>!a.draft).map(a=>({id:a.id,page:a.page,rects:a.rects,text:a.text,note:a.note,author:a.author,time:a.time,...(a.source==='ai'?{source:'ai',role:a.role||'AI 审阅'}:{})}));
    let response;
    try{response=await fetch(API_BASE+'/api/modules/pdf/annots/'+encodeURIComponent(docId)+'?v='+version,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({annots:payload,fileDrop:PDFV.fileDrop||[]})});}catch{const error=Error('保存请求中断，结果未知，请核对后不要重复追加');error.code='SAVE_UNKNOWN';throw error;}
    let result;try{result=await response.json();}catch{const error=Error('保存响应无法解析，结果未知');error.code='SAVE_UNKNOWN';throw error;}
    if(!response.ok&&response.status>=500){const error=Error(result.message||'服务器保存中断，结果未知');error.code='SAVE_UNKNOWN';throw error;}
    if(!response.ok||!result.success){const error=Error(result.message||'批注保存失败');error.code='SAVE_FAILED';throw error;}
    if(options.strict&&result.data?.v!==version){const error=Error('服务器未确认目标版本，保存结果需核对');error.code='SAVE_UNKNOWN';throw error;}
    return {saved:true,docId,version};
  };
  const pending=pdPersistQueue.then(job,job);pdPersistQueue=pending.catch(()=>{});
  try{return await pending;}catch(error){if(options.strict)throw error;pdToast(error.message);return {saved:false,error:error.message};}
}


/* ---------------- 版本比对（正文 + 批注） ---------------- */

async function pdCompare() {
  pdMarqClear();
  if (!PDFV.cur) { pdToast("先打开一份文档"); return; }
  if (!PDFV.pending) { pdToast("先上传一个新版本"); return; }
  if (PDFV.kind === "docx") { pdCompareDocx(); return; }
  pdInitLib();
  const cmp = document.getElementById("pd-cmp");
  const stage = document.getElementById("pd-stage");
  const side = document.getElementById("pd-side");
  if (cmp) cmp.style.display = "";
  if (stage) stage.style.display = "none";
  if (side) side.style.display = "none";
  PDFV.cmp = true;
  PDFV.cmpRev = null;PDFV.annotationDiff={added:[],deleted:[],modified:[]};PDFV.diff=[];PDFV.diffFilter='all';
  const at = document.getElementById("pd-cmp-a-t");
  const bt = document.getElementById("pd-cmp-b-t");
  if (at) at.textContent = "旧版本 v" + PDFV.ver + "（当前）";
  if (bt) bt.textContent = "新版本 v" + PDFV.pending.v + "（待确认）";
  pdToast("正在比对…");
  try {
    const url = API_BASE + "/api/modules/pdf/file/" + PDFV.cur.id + "?v=";
    const [a, b] = await Promise.all([
      PDFV.lib.getDocument({ url: url + PDFV.ver }).promise,
      PDFV.lib.getDocument({ url: url + "pending" }).promise,
    ]);
    PDFV.cmpA = a;
    PDFV.cmpB = b;
    const as = document.getElementById("pd-cmp-a-s");
    const bs = document.getElementById("pd-cmp-b-s");
    if (as) as.textContent = a.numPages + " 页";
    if (bs) bs.textContent = b.numPages + " 页";
    await pdRenderCmp();
    const [ta, tb, aa, ab] = await Promise.all([pdExtractText(a), pdExtractText(b),pdComparisonAnnots(a,{system:PDFV.annots.filter(x=>!x.draft),drop:PDFV.fileDrop||[]}),pdComparisonAnnots(b)]);
    PDFV.diff = pdBuildDiff(ta, tb);PDFV.annotationDiff=pdAnnotationChanges(aa,ab);
    pdRenderDiff();pdDrawCmpAnnotChanges();
    const changes=PDFV.diff.length+PDFV.annotationDiff.added.length+PDFV.annotationDiff.deleted.length+(PDFV.annotationDiff.modified?.length||0);
    pdToast(changes?"正文差异 "+PDFV.diff.length+" 处 · 新增批注 "+PDFV.annotationDiff.added.length+" 条 · 删除批注 "+PDFV.annotationDiff.deleted.length+" 条 · 修改批注 "+(PDFV.annotationDiff.modified?.length||0)+" 条":"正文与批注均一致");
  } catch (e) {
    pdToast("比对失败：" + (e && e.message ? e.message : e));
    const list=document.getElementById('pd-diff-list');if(list)list.textContent='比对未完成：'+(e?.message||e)+'。无法据此判断批注一致。';
  }
}

/* Word 的比对：两栏各自渲染一版，差异列表还是走同一套文本 diff */
async function pdCompareDocx() {
  const cmp = document.getElementById("pd-cmp");
  const stage = document.getElementById("pd-stage");
  const side = document.getElementById("pd-side");
  if (cmp) cmp.style.display = "";
  if (stage) stage.style.display = "none";
  if (side) side.style.display = "none";
  PDFV.cmp = true;PDFV.diffFilter='all';
  const at = document.getElementById("pd-cmp-a-t");
  const bt = document.getElementById("pd-cmp-b-t");
  if (at) at.textContent = "旧版本 v" + PDFV.ver + "（当前）";
  if (bt) bt.textContent = "新版本 v" + PDFV.pending.v + "（待确认）";
  pdToast("正在比对…");
  try {
    const [ba, bb] = await Promise.all([
      pdFetchBytes(PDFV.cur.id, PDFV.ver),
      pdFetchBytes(PDFV.cur.id, "pending"),
    ]);
    const [ma, mb] = await Promise.all([DOCX.load(ba), DOCX.load(bb)]);
    pdRenderCmpDocx(ma, mb);
    // 比对用「看到的文字」：旧版里被划掉的字也保留，
    // 否则会把旧版自己删掉的字算成新版本「新增」，两头对不上。
    const ta = { text: DOCX.blocksText(ma.blocks, { final: false }).join("\n"), marks: [{ page: 0, start: 0 }] };
    const tb = { text: DOCX.blocksText(mb.blocks, { final: false }).join("\n"), marks: [{ page: 0, start: 0 }] };
    PDFV.cmpRev = { del: pdRevTexts(ma), ins: pdRevTexts(mb, "ins") };
    PDFV.diff = pdBuildDiff(ta, tb).map((d) => ({ ...d, page: 0 }));
    pdRenderDiff();
    pdToast(PDFV.diff.length ? "找到 " + PDFV.diff.length + " 处内容差异" : "两份内容一致");
  } catch (e) {
    pdToast("比对失败：" + (e && e.message ? e.message : e));
    const list=document.getElementById('pd-diff-list');if(list)list.textContent='比对未完成：'+(e?.message||e)+'。无法据此判断批注一致。';
  }
}

function pdRenderCmpDocx(ma, mb) {
  const host = document.getElementById("pd-cmp");
  const colW = Math.max(300, (host ? host.clientWidth - 268 - 32 : 700) / 2);
  for (const [key, model] of [["a", ma], ["b", mb]]) {
    const box = document.getElementById("pd-cmp-" + key);
    if (!box) continue;
    box.innerHTML = "";
    const holder = document.createElement("div");
    holder.className = "dx-cmp-scale";
    box.appendChild(holder);
    const out = DOCX.render(holder, model);
    const k = Math.min(1, (colW - 10) / 794);
    out.wrap.style.transform = "scale(" + k + ")";
    holder.style.height = Math.ceil(out.paper.offsetHeight * k) + "px";
    const s = document.getElementById("pd-cmp-" + key + "-s");
    if (s) s.textContent = "Word · " + model.blocks.filter((b) => b.type === "p").length + " 段";
  }
}

function pdCloseCompare(silent) {
  if (!PDFV.cmp) return;
  PDFV.cmp = false;
  PDFV.cmpA = null;
  PDFV.cmpB = null;
  PDFV.cmpRev = null;PDFV.annotationDiff=null;
  const cmp = document.getElementById("pd-cmp");
  const stage = document.getElementById("pd-stage");
  const side = document.getElementById("pd-side");
  if (cmp) { cmp.style.display = "none"; }
  if (stage) stage.style.display = "";
  if (side) side.style.display = "";
  ["pd-cmp-a", "pd-cmp-b"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = "";
  });
  if (!silent) pdToast("已退出比对");
}

async function pdRenderCmp() {
  const host = document.getElementById("pd-cmp");
  if (!host) return;
  const colW = Math.max(300, (host.clientWidth - 268 - 32) / 2);
  const p1 = await PDFV.cmpA.getPage(1);
  const base = p1.getViewport({ scale: 1 });
  PDFV.cmpZoom = Math.max(0.35, Math.min(1.4, (colW - 28) / base.width));
  for (const key of ["a", "b"]) {
    const doc = key === "a" ? PDFV.cmpA : PDFV.cmpB;
    const box = document.getElementById("pd-cmp-" + key);
    if (!box || !doc) continue;
    box.innerHTML = "";
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const vp = page.getViewport({ scale: PDFV.cmpZoom });
      const wrap = document.createElement("div");
      wrap.className = "pd-cmp-page";
      wrap.dataset.page = String(n);
      const cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.floor(vp.width));
      cv.height = Math.max(1, Math.floor(vp.height));
      wrap.appendChild(cv);
      const tag = document.createElement("div");
      tag.className = "pd-cmp-tag";
      tag.textContent = "第 " + n + " 页";
      wrap.appendChild(tag);
      box.appendChild(wrap);
      await page.render({ canvasContext: cv.getContext("2d"), viewport: vp }).promise;
    }
  }
}

function pdSyncScroll(from) {
  const a = document.getElementById("pd-cmp-a");
  const b = document.getElementById("pd-cmp-b");
  if (!a || !b) return;
  const src = from === "a" ? a : b;
  const dst = from === "a" ? b : a;
  const sa = src.scrollHeight - src.clientHeight;
  const da = dst.scrollHeight - dst.clientHeight;
  if (sa <= 0 || da <= 0) return;
  dst.scrollTop = (src.scrollTop / sa) * da;
}

async function pdExtractText(doc) {
  let text = "";
  const marks = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const tc = await page.getTextContent();
    const rows = [];
    tc.items.forEach((it) => {
      if (!it.str || !it.str.trim()) return;
      const y = it.transform[5];
      const h = Math.abs(it.transform[3]) || 10;
      let row = rows.find((r) => Math.abs(r.y - y) < Math.max(3, h * 0.5));
      if (!row) { row = { y: y, parts: [] }; rows.push(row); }
      row.parts.push({ x: it.transform[4], s: it.str });
    });
    rows.sort((p, q) => q.y - p.y);
    marks.push({ page: n, start: text.length });
    rows.forEach((r) => {
      r.parts.sort((p, q) => p.x - q.x);
      let s = "";
      r.parts.forEach((p) => { s += p.s; });
      // NFKC：PDF 里有些字取到康熙部首码位（⼈ / ⽉），归一成正常汉字
      s = s.normalize("NFKC").replace(/\s+/g, "");
      // 页码会随版本变，直接抠掉这段，而不是整行丢掉——页脚有时会和标题挤在一行
      s = s.replace(/第?\d+[页⻚]\/?共\d+[页⻚]/g, "").replace(/^\d+\/\d+$/, "");
      if (s) text += s;
    });
  }
  return { text: text, marks: marks };
}


/** Myers 差分（diff-match-patch 的 bisect 实现），返回 [[0,同],[-1,删],[1,增]] 序列。 */
function pdDiffMain(a, b) {
  if (a === b) return a ? [[0, a]] : [];
  if (!a.length) return [[1, b]];
  if (!b.length) return [[-1, a]];
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const pre = a.slice(0, i);
  const suf = j ? a.slice(a.length - j) : "";
  const mid = pdDiffBisect(a.slice(i, a.length - j), b.slice(i, b.length - j));
  const out = [];
  if (pre) out.push([0, pre]);
  for (let k = 0; k < mid.length; k++) out.push(mid[k]);
  if (suf) out.push([0, suf]);
  return out;
}

function pdDiffBisect(a, b) {
  const n = a.length;
  const m = b.length;
  const maxD = Math.ceil((n + m) / 2);
  const off = maxD;
  const len = 2 * maxD + 2;
  const v1 = new Int32Array(len).fill(-1);
  const v2 = new Int32Array(len).fill(-1);
  v1[off + 1] = 0;
  v2[off + 1] = 0;
  const delta = n - m;
  const front = delta % 2 !== 0;
  let k1start = 0;
  let k1end = 0;
  let k2start = 0;
  let k2end = 0;
  for (let d = 0; d < maxD; d++) {
    for (let k1 = -d + k1start; k1 <= d - k1end; k1 += 2) {
      const k1off = off + k1;
      let x1 = (k1 === -d || (k1 !== d && v1[k1off - 1] < v1[k1off + 1])) ? v1[k1off + 1] : v1[k1off - 1] + 1;
      let y1 = x1 - k1;
      while (x1 < n && y1 < m && a[x1] === b[y1]) { x1++; y1++; }
      v1[k1off] = x1;
      if (x1 > n) k1end += 2;
      else if (y1 > m) k1start += 2;
      else if (front) {
        const k2off = off + delta - k1;
        if (k2off >= 0 && k2off < len && v2[k2off] !== -1) {
          const x2 = n - v2[k2off];
          if (x1 >= x2) return pdDiffSplit(a, b, x1, y1);
        }
      }
    }
    for (let k2 = -d + k2start; k2 <= d - k2end; k2 += 2) {
      const k2off = off + k2;
      let x2 = (k2 === -d || (k2 !== d && v2[k2off - 1] < v2[k2off + 1])) ? v2[k2off + 1] : v2[k2off - 1] + 1;
      let y2 = x2 - k2;
      while (x2 < n && y2 < m && a[n - x2 - 1] === b[m - y2 - 1]) { x2++; y2++; }
      v2[k2off] = x2;
      if (x2 > n) k2end += 2;
      else if (y2 > m) k2start += 2;
      else if (!front) {
        const k1off = off + delta - k2;
        if (k1off >= 0 && k1off < len && v1[k1off] !== -1) {
          const x1 = v1[k1off];
          const y1 = off + x1 - k1off;
          if (x1 >= n - x2) return pdDiffSplit(a, b, x1, y1);
        }
      }
    }
  }
  return [[-1, a], [1, b]];
}

function pdDiffSplit(a, b, x, y) {
  return pdDiffMain(a.slice(0, x), b.slice(0, y)).concat(pdDiffMain(a.slice(x), b.slice(y)));
}

/** 字符级差异块：{pos, del, add} */
function pdDiffGroups(a, b) {
  const ops = pdDiffMain(a, b);
  const groups = [];
  let pos = 0;
  let i = 0;
  while (i < ops.length) {
    if (ops[i][0] === 0) { pos += ops[i][1].length; i++; continue; }
    const at = pos;
    let dels = "";
    let adds = "";
    while (i < ops.length && ops[i][0] !== 0) {
      if (ops[i][0] === -1) { dels += ops[i][1]; pos += ops[i][1].length; }
      else { adds += ops[i][1]; }
      i++;
    }
    groups.push({ pos: at, del: dels, add: adds });
  }
  return groups;
}

/** 字符级差异块，同时记住它在两版里的位置。
 *  换行只是段落划分，不算内容改动（段数变了不该冒出一条差异）。 */
function pdDiffGroupsBoth(a, b) {
  const ops = pdDiffMain(a, b);
  const out = [];
  let pa = 0;
  let pb = 0;
  let i = 0;
  while (i < ops.length) {
    if (ops[i][0] === 0) { pa += ops[i][1].length; pb += ops[i][1].length; i++; continue; }
    const sA = pa;
    const sB = pb;
    let dels = "";
    let adds = "";
    while (i < ops.length && ops[i][0] !== 0) {
      if (ops[i][0] === -1) { dels += ops[i][1]; pa += ops[i][1].length; }
      else { adds += ops[i][1]; pb += ops[i][1].length; }
      i++;
    }
    const del = dels.replace(/\n/g, "");
    const add = adds.replace(/\n/g, "");
    if (!del && !add) continue;          // 纯换行差异，丢掉
    if (del && del === add) continue;    // 抖动，等于没改
    out.push({ startA: sA, endA: pa, startB: sB, endB: pb, del: del, add: add });
  }
  return out;
}

/** 只把「同一处替换」的两段并起来：中间最多隔 1 个字，再多就是两处改动，各列一条。 */
function pdDiffMergeNear(a, b, groups) {
  const out = [];
  groups.forEach((g) => {
    const last = out[out.length - 1];
    if (last) {
      const gapA = g.startA - last.endA;
      const gapB = g.startB - last.endB;
      const bothRepl = last.del && last.add && g.del && g.add;
      const tight = gapA === 0 && gapB === 0;
      if ((tight || (bothRepl && gapA <= 1 && gapB <= 1)) && gapA >= 0 && gapB >= 0) {
        last.del += a.slice(last.endA, g.startA) + g.del;
        last.add += b.slice(last.endB, g.startB) + g.add;
        last.endA = g.endA;
        last.endB = g.endB;
        return;
      }
    }
    out.push({ startA: g.startA, endA: g.endA, startB: g.startB, endB: g.endB, del: g.del, add: g.add });
  });
  return out;
}

function pdPageOf(marks, pos) {
  let page = 1;
  for (let i = 0; i < marks.length; i++) {
    if (pos >= marks[i].start) page = marks[i].page;
  }
  return page;
}

function pdClip(t, max) {
  const lim = max || 70;
  const s = (t || "").trim();
  if (!s) return "";
  return s.length > lim ? s.slice(0, lim - 1) + "…" : s;
}

/** 取一组段落里自带修订的文字（旧版被划掉的字），用来解释「为什么正文有红线」。 */
function pdRevTexts(model, kind) {
  const want = kind || "del";
  const out = [];
  const one = (p) => {
    let s = "";
    (p.runs || []).forEach((r) => { if (r.k === want && r.t) s += r.t; });
    if (s.trim()) out.push(s);
  };
  (model.blocks || []).forEach((b) => {
    if (b.type === "p") one(b);
    else if (b.type === "table") b.rows.forEach((row) => row.forEach((cell) => cell.forEach(one)));
  });
  return out;
}

/** 第 pos 个字落在第几段（按换行数），用于定位。 */
function pdSegOf(text, pos) {
  let n = 1;
  for (let i = 0; i < pos && i < text.length; i++) if (text[i] === "\n") n++;
  return n;
}

function pdBuildDiff(ta, tb) {
  const A = ta.text || "";
  const B = tb.text || "";
  const hasLine = A.indexOf("\n") >= 0 || B.indexOf("\n") >= 0;
  const groups = pdDiffMergeNear(A, B, pdDiffGroupsBoth(A, B));
  const PRE = 14;
  const POST = 10;
  // 上下文不跨段：段落边界在哪就断在哪，否则一条改动会带到隔壁段的字
  const back = (t, pos) => {
    const seg = t.slice(Math.max(0, pos - PRE), pos);
    const k = seg.lastIndexOf("\n");
    if (k >= 0) return { s: seg.slice(k + 1), cut: false };
    return { s: seg, cut: pos > PRE };
  };
  const fore = (t, pos) => {
    const seg = t.slice(pos, pos + POST);
    const k = seg.indexOf("\n");
    if (k >= 0) return { s: seg.slice(0, k), cut: false };
    return { s: seg, cut: pos + POST < t.length };
  };
  return groups.map((g) => {
    const bA = back(A, g.startA);
    const fA = fore(A, g.endA);
    const bB = back(B, g.startB);
    const fB = fore(B, g.endB);
    return {
      kind: g.del && g.add ? "mod" : (g.add ? "add" : "del"),
      page: pdPageOf(ta.marks || [], g.startA),
      seg: hasLine ? pdSegOf(A, g.startA) : 0,
      segB: hasLine ? pdSegOf(B, g.startB) : 0,
      oldText: g.del,
      newText: g.add,
      beforeA: (bA.cut ? "…" : "") + bA.s,
      afterA: fA.s + (fA.cut ? "…" : ""),
      beforeB: (bB.cut ? "…" : "") + bB.s,
      afterB: fB.s + (fB.cut ? "…" : ""),
    };
  });
}

function pdAnnotationSignature(a){
  const rects=(a.rects||[]).map(r=>[r.x,r.y,r.w,r.h].map(v=>Math.round(Number(v)*10000)/10000)).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return JSON.stringify([Number(a.page),String(a.note||'').replace(/\r\n/g,'\n').trim(),String(a.author||'').trim(),rects]);
}
function pdAnnotationChanges(oldList,newList){
  const pool=new Map();newList.forEach((a,i)=>{const k=pdAnnotationSignature(a),list=pool.get(k)||[];list.push(i);pool.set(k,list);});const used=new Set(),deleted=[];
  for(const a of oldList){const ids=pool.get(pdAnnotationSignature(a));if(ids?.length)used.add(ids.shift());else deleted.push(a);}
  const added=newList.filter((_,i)=>!used.has(i)),modified=[],paired=new Set();
  const anchor=a=>JSON.stringify([Number(a.page),String(a.author||'').trim(),pdAnnotationSignature({...a,note:''})]);
  const remaining=deleted.filter(old=>{const candidates=added.map((a,i)=>({a,i})).filter(({a,i})=>!paired.has(i)&&anchor(a)===anchor(old));
    if(candidates.length!==1||deleted.filter(a=>anchor(a)===anchor(old)).length!==1)return true;
    const {a,i}=candidates[0];paired.add(i);modified.push({before:old,after:a});return false;
  });
  return {deleted:remaining,added:added.filter((_,i)=>!paired.has(i)),modified};
}
async function pdComparisonAnnots(doc,{system=[],drop=[]}={}){
  const keep=new Set(['Highlight','Underline','StrikeOut','Squiggly','Text','FreeText','Ink','Square','Circle','Stamp','Caret']);const out=system.map(a=>({...a,sub:'Highlight'}));
  for(let n=1;n<=doc.numPages;n++){
    const page=await doc.getPage(n),vp=page.getViewport({scale:1}),annotations=await page.getAnnotations({intent:'display'});
    for(const a of annotations||[]){if(!keep.has(a.subtype)||drop.includes(pdFileAnnotKey(n,a.subtype,a.rect)))continue;const boxes=[];
      if(a.quadPoints?.length>=8){for(let i=0;i+7<a.quadPoints.length;i+=8){const q=a.quadPoints,x=[q[i],q[i+2],q[i+4],q[i+6]],y=[q[i+1],q[i+3],q[i+5],q[i+7]];boxes.push([Math.min(...x),Math.min(...y),Math.max(...x),Math.max(...y)]);}}
      else if(Array.isArray(a.rect)&&a.rect.length===4)boxes.push(a.rect);
      const rects=boxes.map(r=>{const v=vp.convertToViewportRectangle(r);return {x:Math.min(v[0],v[2])/vp.width,y:Math.min(v[1],v[3])/vp.height,w:Math.abs(v[2]-v[0])/vp.width,h:Math.abs(v[3]-v[1])/vp.height};}).filter(r=>r.w>0&&r.h>0);
      const note=String(a.contentsObj?.str||a.contents||'').trim(),author=String(a.titleObj?.str||a.title||'').trim();
      const item={page:n,rects,note,author,time:pdPdfAnnotDate(a.modificationDate||a.creationDate),sub:a.subtype};
      // Exported highlights also exist in our sidecar: count them only once.
      if(system.some(s=>pdLookSameAnnot({...item,author:author||'文件批注'},s)))continue;
      out.push(item);
    }
  }return out;
}
function pdDiffFilter(kind){if(!['all','add','mod','del'].includes(kind))return;PDFV.diffFilter=kind;pdRenderDiff();}
function pdDiffTabs(annotation,items){
  const counts={add:items.filter(d=>d.kind==='add').length+(annotation?.added.length||0),del:items.filter(d=>d.kind==='del').length+(annotation?.deleted.length||0),mod:items.filter(d=>d.kind==='mod').length+(annotation?.modified?.length||0)};counts.all=counts.add+counts.del+counts.mod;
  const active=PDFV.diffFilter||'all';return '<div class="pd-diff-tabs" role="tablist" aria-label="差异分类">'+[['all','全部'],['add','新增'],['mod','修改'],['del','删除']].map(([key,title])=>'<button type="button" role="tab" aria-selected="'+(active===key)+'" aria-controls="pd-diff-results" class="'+(active===key?'on':'')+'" onclick="pdDiffFilter(\''+key+'\')">'+title+'（'+counts[key]+'）</button>').join('')+'</div>';
}
function pdAnnotationDiffHtml(diff,filter='all'){
  const modified=(filter==='all'||filter==='mod')?'<section class="pd-annot-diff-group"><h4>修改批注（'+(diff.modified?.length||0)+'）</h4>'+((diff.modified||[]).map((m,i)=>'<button type="button" class="pd-diff-item mod" onclick="pdJumpAnnotationDiff(\'modified\','+i+')"><div class="pd-diff-h"><span class="t mod">第 '+m.after.page+' 页 · 修改批注</span></div><div class="pd-diff-line del"><b>旧</b>'+escapeHtml(m.before.note||'（无批注文字）')+'</div><div class="pd-diff-line add"><b>新</b>'+escapeHtml(m.after.note||'（无批注文字）')+'</div></button>').join('')||'<p class="pd-annot-diff-none">无修改批注</p>')+'</section>':'';
  return modified+[['deleted','删除批注','del'],['added','新增批注','add']].filter(([, ,cls])=>filter==='all'||filter===cls).map(([key,title,cls])=>'<section class="pd-annot-diff-group"><h4>'+title+'（'+diff[key].length+'）</h4>'+(!diff[key].length?'<p class="pd-annot-diff-none">无'+title+'</p>':diff[key].map((a,i)=>'<button type="button" class="pd-diff-item '+cls+'" onclick="pdJumpAnnotationDiff(\''+key+'\','+i+')"><div class="pd-diff-h"><span class="t '+cls+'">第 '+a.page+' 页</span><span class="p">'+escapeHtml(a.author||'未标注人员')+'</span></div><div class="pd-diff-line '+cls+'">'+escapeHtml(a.note||'（无批注文字）')+'</div><small>'+escapeHtml(a.time||'')+'</small></button>').join(''))+'</section>').join('');
}
function pdJumpAnnotationDiff(kind,index){const a=PDFV.annotationDiff?.[kind]?.[index];if(a)pdJumpCmpPage(a.after?.page||a.page);}
function pdDrawCmpAnnotChanges(){
  for(const [kind,column]of [['deleted','a'],['added','b'],['modified-old','a'],['modified-new','b']])for(const a of kind.startsWith('modified')?(PDFV.annotationDiff?.modified||[]).map(m=>kind==='modified-old'?m.before:m.after):PDFV.annotationDiff?.[kind]||[]){const sheet=document.querySelector('#pd-cmp-'+column+' .pd-cmp-page[data-page="'+a.page+'"]');if(!sheet)continue;
    for(const r of a.rects||[]){const el=document.createElement('div');el.className='pd-cmp-annot-change '+kind;el.style.left=r.x*100+'%';el.style.top=r.y*100+'%';el.style.width=r.w*100+'%';el.style.height=r.h*100+'%';el.title=(kind.startsWith('modified')?'修改批注：':kind==='added'?'新增批注：':'删除批注：')+(a.note||'');sheet.append(el);}
  }
}
function pdRenderDiff() {
  const list = document.getElementById("pd-diff-list");
  const cnt = document.getElementById("pd-diff-n");
  if (!list) return;
  const items = PDFV.diff || [],annotation=PDFV.kind==='pdf'&&PDFV.annotationDiff?PDFV.annotationDiff:null;
  const annotationCount=annotation?annotation.added.length+annotation.deleted.length+(annotation.modified?.length||0):0;
  const filter=PDFV.diffFilter||'all',tabs=pdDiffTabs(annotation,items),prefix=tabs+'<div id="pd-diff-results" role="tabpanel">',suffix='</div>';
  const visible=items.map((d,i)=>({d,i})).filter(({d})=>filter==='all'||d.kind===filter);
  if (cnt) cnt.textContent = items.length + " 处正文 · "+annotationCount+" 条批注";
  if (!items.length) {
    list.innerHTML = prefix+(annotation?pdAnnotationDiffHtml(annotation,filter):'')+'<div class="pd-diff-empty">'+(filter==='all'?'正文内容一致'+(annotation&&!annotationCount?'，批注也一致':''):'此分类没有正文差异')+'</div>'+suffix;
    return;
  }
  const nd = items.filter((d) => d.kind === "del").length;
  const na = items.filter((d) => d.kind === "add").length;
  const nm = items.filter((d) => d.kind === "mod").length;
  const parts = [];
  if (nm) parts.push("修改 " + nm);
  if (nd) parts.push("删除 " + nd);
  if (na) parts.push("新增 " + na);
  const rev = PDFV.cmpRev || null;
  const revNote = rev && rev.del.length
    ? '<div class="pd-diff-note">旧版本自带 ' + rev.del.length + " 处删除修订（" +
      rev.del.map((t) => pdClip(t, 10)).join("、") + "），是旧版文件里就有的，不算版本差异</div>"
    : "";
  const sum = '<div class="pd-diff-sum">新版本共 ' + items.length + " 处改动（" + parts.join(" · ") + "），点任一条定位</div>" + revNote;
  list.innerHTML = prefix+(annotation?pdAnnotationDiffHtml(annotation,filter):'')+sum+(visible.length?'':'<div class="pd-diff-empty">此分类没有正文差异</div>') + visible.map(({d,i}) => {
    const cls = d.kind === "mod" ? "mod" : d.kind === "add" ? "add" : "del";
    const head = d.kind === "mod" ? "修改" : d.kind === "add" ? "新增" : "删除";
    const where = d.page ? "第 " + d.page + " 页" : (d.seg ? "第 " + d.seg + " 段" : "全文");
    const oldRow = d.oldText
      ? '<div class="pd-diff-line del"><b>旧</b>' + escapeHtml(d.beforeA) + "<mark>" + escapeHtml(pdClip(d.oldText, 120)) + "</mark>" + escapeHtml(d.afterA) + "</div>"
      : '<div class="pd-diff-line ctx"><b>旧</b>' + escapeHtml(d.beforeA + d.afterA) + "</div>";
    const newRow = d.newText
      ? '<div class="pd-diff-line add"><b>新</b>' + escapeHtml(d.beforeB) + "<mark>" + escapeHtml(pdClip(d.newText, 120)) + "</mark>" + escapeHtml(d.afterB) + "</div>"
      : '<div class="pd-diff-line ctx"><b>新</b>' + escapeHtml(d.beforeB + d.afterB) + "</div>";
    return '<div class="pd-diff-item ' + cls + '" onclick="pdJumpDiff(' + i + ')">' +
      '<div class="pd-diff-h"><span class="t ' + cls + '">' + head + '</span><span class="p">' + where + " · " + (i + 1) + "/" + items.length + "</span></div>" +
      oldRow + newRow +
      "</div>";
  }).join("")+suffix;
}

/** 点差异条目：PDF 跳到那一页，Word 滚到那一段并闪一下。 */
function pdJumpDiff(i) {
  const d = (PDFV.diff || [])[i];
  if (!d) return;
  if (d.page) { pdJumpCmpPage(d.page); return; }
  ["a", "b"].forEach((k) => {
    const box = document.getElementById("pd-cmp-" + k);
    if (!box) return;
    const seg = k === "a" ? d.seg : (d.segB || d.seg);
    if (!seg) return;
    const el = box.querySelectorAll(".dx-p")[seg - 1];
    if (!el) return;
    const r1 = el.getBoundingClientRect();
    const r2 = box.getBoundingClientRect();
    box.scrollTo({ top: box.scrollTop + (r1.top - r2.top) - 24, behavior: "smooth" });
    el.classList.remove("dx-flash");
    void el.offsetWidth;
    el.classList.add("dx-flash");
    setTimeout(() => el.classList.remove("dx-flash"), 1600);
  });
}

function pdJumpCmpPage(n) {
  ["a", "b"].forEach((k) => {
    const box = document.getElementById("pd-cmp-" + k);
    if (!box) return;
    const el = box.querySelector('.pd-cmp-page[data-page="' + n + '"]');
    if (el) box.scrollTo({ top: el.offsetTop - 10, behavior: "smooth" });
  });
}

function pdNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

let pdToastTimer = 0;
function pdToast(msg) {
  let el = document.getElementById("pd-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "pd-toast";
    el.className = "pd-toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.display = "";
  clearTimeout(pdToastTimer);
  pdToastTimer = setTimeout(() => { el.style.display = "none"; }, 2000);
}

/* ---------------- 事件绑定 ---------------- */

document.addEventListener("mouseup", (e) => {
  if (!document.querySelector(".pd-root")) return;
  if (e.target && e.target.closest && e.target.closest(".pd-side, .pd-bar, .pd-proj")) return;
  setTimeout(pdOnMouseUp, 10);
});

(function pdDrag() {
  document.addEventListener("dragover", (e) => {
    const stage = document.getElementById("pd-stage");
    if (!stage) return;
    const inStage = stage.contains(e.target);
    if (!inStage) return;
    e.preventDefault();
    stage.classList.add("dragover");
  });
  document.addEventListener("dragleave", (e) => {
    const stage = document.getElementById("pd-stage");
    if (!stage) return;
    if (e.target === stage) stage.classList.remove("dragover");
  });
  document.addEventListener("drop", (e) => {
    const stage = document.getElementById("pd-stage");
    if (!stage || !stage.contains(e.target)) return;
    e.preventDefault();
    stage.classList.remove("dragover");
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) pdOnVersionFile({ files: [f], value: "" });
  });
})();


/* ---------------- Spatial area selection -> explicit marking ---------------- */
let pdMarq=null,pdRegionPending=null;
function pdMarqClear(){
  if(pdMarq?.sheet)pdMarq.sheet.querySelector('.pd-marquee')?.remove();
  if(pdRegionPending?.sheet){pdRegionPending.sheet.querySelector('.pd-marquee')?.remove();pdRegionPending.sheet.querySelector('.pd-region-actions')?.remove();}
  pdMarq=null;pdRegionPending=null;
}
function pdRegionRect(sheet,box){const r=sheet.getBoundingClientRect();const x=Math.max(0,Math.min(r.width,box.left)),y=Math.max(0,Math.min(r.height,box.top));return {left:r.left+x,top:r.top+y,width:Math.max(0,Math.min(box.w,r.width-x)),height:Math.max(0,Math.min(box.h,r.height-y)),right:r.left+Math.min(r.width,x+box.w),bottom:r.top+Math.min(r.height,y+box.h)};}
function pdRegionHits(sheet,box){
  const bounds=pdRegionRect(sheet,box),hits=[];
  // Glyph-level ranges avoid selecting an entire wide span when only a few
  // characters are inside the box; DOM order does not define selected columns.
  for(const span of sheet.querySelectorAll('.textLayer span')){
    if(span.children.length)continue;const sr=span.getBoundingClientRect();
    if(sr.right<bounds.left||sr.left>bounds.right||sr.bottom<bounds.top||sr.top>bounds.bottom)continue;
    const walker=document.createTreeWalker(span,NodeFilter.SHOW_TEXT);let node;
    while(node=walker.nextNode()){let offset=0;for(const ch of node.data){const range=document.createRange();range.setStart(node,offset);offset+=ch.length;range.setEnd(node,offset);const rect=range.getBoundingClientRect();if(rect.width<0.1||rect.height<0.1)continue;
      const cx=rect.left+rect.width/2,cy=rect.top+rect.height/2;
      if(cx<bounds.left||cx>bounds.right||cy<bounds.top||cy>bounds.bottom)continue;
      const left=Math.max(rect.left,bounds.left),top=Math.max(rect.top,bounds.top),right=Math.min(rect.right,bounds.right),bottom=Math.min(rect.bottom,bounds.bottom);
      if(right>left&&bottom>top)hits.push({left,top,right,bottom,width:right-left,height:bottom-top,text:ch});
    }}
  }
  return hits.sort((a,b)=>Math.abs(a.top-b.top)<Math.min(a.height,b.height)*.5?a.left-b.left:a.top-b.top);
}
function pdRegionQuote(hits){let text='',previous=null;for(const h of hits){if(previous){if(Math.abs(h.top-previous.top)>Math.min(h.height,previous.height)*.5)text+='\n';else if(h.left-previous.right>Math.max(2,h.height*.6))text+=' ';}text+=h.text;previous=h;}return text.trim();}
function pdPrepareRegion(sheet,box){
  if(!PDFV.doc||PDFV.kind==='docx'||PDFV.cmp||PDFV.readonly||PDFV.rendering||!PDFV.annotMode)return;
  const rect=sheet.getBoundingClientRect();if(box.w<3||box.h<3)return;
  const hits=pdRegionHits(sheet,box),area=pdRegionRect(sheet,box);
  const rects=hits.length?pdNormRects(hits,rect):[{x:(area.left-rect.left)/rect.width,y:(area.top-rect.top)/rect.height,w:area.width/rect.width,h:area.height/rect.height}];
  const text=pdRegionQuote(hits)||'所选页面区域（无可提取文本）';
  pdRegionPending={sheet,box,rects,text,doc:PDFV.cur?.id,ver:PDFV.ver,page:parseInt(sheet.dataset.page,10)};
  let mark=sheet.querySelector('.pd-marquee');if(!mark){mark=document.createElement('div');mark.className='pd-marquee';sheet.append(mark);}Object.assign(mark.style,{left:box.left+'px',top:box.top+'px',width:box.w+'px',height:box.h+'px'});
  const actions=document.createElement('div');actions.className='pd-region-actions';actions.setAttribute('role','group');actions.setAttribute('aria-label','区域选择确认');
  const ax=Math.min(230,rect.width);actions.style.maxWidth=Math.max(0,rect.width-4)+'px';actions.style.left=Math.max(0,Math.min(rect.width-ax,box.left))+'px';actions.style.top=Math.max(0,Math.min(rect.height-40,box.top+box.h+4))+'px';
  const label=document.createElement('span');label.textContent='已选区域';const confirm=document.createElement('button');confirm.type='button';confirm.textContent='标记并批注';confirm.onclick=()=>pdConfirmRegion();const cancel=document.createElement('button');cancel.type='button';cancel.textContent='取消';cancel.onclick=pdMarqClear;actions.append(label,confirm,cancel);sheet.append(actions);
  window.getSelection()?.removeAllRanges();
}
function pdConfirmRegion(){const pending=pdRegionPending;if(!pending)return;
  if(PDFV.cmp||PDFV.readonly||PDFV.rendering||!PDFV.annotMode||!pending.sheet.isConnected||pending.doc!==PDFV.cur?.id||pending.ver!==PDFV.ver){pdMarqClear();return;}
  const {page,rects,text}=pending;pdMarqClear();return pdAddAnnot(page,rects,text);
}
document.addEventListener('mousedown',e=>{
  if(e.button!==0||!PDFV.doc||PDFV.kind==='docx'||PDFV.cmp||PDFV.readonly||PDFV.rendering||!PDFV.annotMode)return;
  const t=e.target;if(!t?.closest||t.closest('.pd-region-actions,.pd-card,.pd-side,.pd-bar'))return;
  const sheet=t.closest('.pd-sheet');if(!sheet||!sheet.closest('#pd-doc'))return;
  pdMarqClear();e.preventDefault();window.getSelection()?.removeAllRanges();
  const r=sheet.getBoundingClientRect();pdMarq={sheet,x0:Math.max(0,Math.min(r.width,e.clientX-r.left)),y0:Math.max(0,Math.min(r.height,e.clientY-r.top)),moved:false,box:null};
},true);
document.addEventListener('mousemove',e=>{
  if(!pdMarq)return;if(!pdMarq.sheet.isConnected||PDFV.readonly||!PDFV.annotMode){pdMarqClear();return;}
  e.preventDefault();const r=pdMarq.sheet.getBoundingClientRect(),x=Math.max(0,Math.min(r.width,e.clientX-r.left)),y=Math.max(0,Math.min(r.height,e.clientY-r.top));
  const w=Math.abs(x-pdMarq.x0),h=Math.abs(y-pdMarq.y0);if(!pdMarq.moved&&w<3&&h<3)return;pdMarq.moved=true;
  pdMarq.box={left:Math.min(x,pdMarq.x0),top:Math.min(y,pdMarq.y0),w,h};
  let mark=pdMarq.sheet.querySelector('.pd-marquee');if(!mark){mark=document.createElement('div');mark.className='pd-marquee';pdMarq.sheet.append(mark);}Object.assign(mark.style,{left:pdMarq.box.left+'px',top:pdMarq.box.top+'px',width:w+'px',height:h+'px'});
},true);
document.addEventListener('mouseup',()=>{if(!pdMarq)return;const st=pdMarq;pdMarq=null;if(!st.moved||!st.box||st.box.w<3||st.box.h<3){st.sheet.querySelector('.pd-marquee')?.remove();pdMarqClear();return;}pdPrepareRegion(st.sheet,st.box);});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&(pdMarq||pdRegionPending)){e.preventDefault();e.stopPropagation();pdMarqClear();}},true);
window.addEventListener('blur',()=>{if(pdMarq)pdMarqClear();});
function pdMarqueeToAnnot(sheet,box){return pdPrepareRegion(sheet,box);}

window.addEventListener("resize", () => {
  if (!document.querySelector(".pd-root") || !PDFV.doc) return;
  pdLayoutDocWidth();
});
