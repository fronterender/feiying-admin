# PDF postMessage 批注接入说明

## 能力

当前PDF页面可接收父页面或打开它的窗口发送的消息，新增或修改当前打开文档的批注。外部容器无需传docId或documentVersion；系统在收到每条消息时绑定当前文档和内部版本，处理期间切换、重新加载或保存变更则拒绝，绝不自动寻找或打开另一份文档。仍支持旧调用方显式传内部docId/version，此时必须与当前文档一致。保留已有批注，并返回页面处理结果（saved:false、draft:true）。新增/修改消息只修改当前页面，不覆盖已保存版本；用户点击“保存新版本”才持久化。消息不会自动切换文档、读取任意URL或执行脚本。坐标是页面左上角为原点的0–1归一化比例，不受缩放影响。

- `channel`：固定 `platform.pdf`
- `version`：固定 `1`（通信协议版本）
- `type`：`getStatus`、`addAnnotation` 或 `updateAnnotation`
- `requestId`：每个请求唯一的字母/数字/下划线/连字符，长度1–96。重试同一消息必须沿用原requestId，不重复追加。

## 1. 打开页面并设置可信来源

系统地址示例：`http://127.0.0.1:8899/?page=pdf&mode=content`。外部地址中的`id`、`ID`均忽略，不选文档、不过滤本地列表、不用作上传标识；地址原样保留但不参与业务。内部docId仍用于隔离批注与版本，从getStatus获取。

提供`url`时由后端按完整解码一次的PDF来源地址生成内部标识并导入v1；相同完整地址再次打开恢复该来源已保存的最新版本，不重新下载/覆盖。签名参数变化属于新来源，不猜测合并，不使用文件名或其他文档作为回退。没有url时按原模块方式恢复上次打开的文档或手工上传，外部ID没有作用。

同源父页面无需额外参数。跨源调用时必须显式添加`postMessageOrigin`，值是发送页面的精确origin（协议+主机+端口，无路径），例如：

```javascript
const systemOrigin = 'http://127.0.0.1:8899';
const url = new URL('/', systemOrigin);
url.searchParams.set('page', 'pdf');
url.searchParams.set('mode', 'content');
// 不设置外部id；文档标识由PDF模块管理。
url.searchParams.set('postMessageOrigin', window.location.origin);
// 可选：自动加载在线PDF，URLSearchParams会执行一次正确编码。
// url.searchParams.set('url', 'https://example.com/contract.pdf');

const viewer = window.open(url.href, 'platformPdfViewer');
```

也可用iframe：

```javascript
const frame = document.createElement('iframe');
frame.src = url.href;
frame.style.width = '100%';
frame.style.height = '900px';
document.body.appendChild(frame);
const viewer = frame.contentWindow;
```

window.open必须保留opener，不加noopener/noreferrer。iframe不可使用使origin变为null的sandbox。禁止使用`'*'`作为发送targetOrigin。接收方只接受自己parent或opener的消息；任意其他窗口或未允许origin会被忽略。需要多个跨源来源时重复添加`postMessageOrigin`参数，每个都是精确HTTP(S) origin。不要把不信任的网站加进白名单。

## 2. 请求/结果封装

```javascript
const pending = new Map();
window.addEventListener('message', (event) => {
  if (event.origin !== systemOrigin || event.source !== viewer) return;
  const result = event.data;
  if (result?.channel !== 'platform.pdf' || result.version !== 1 || result.type !== 'result') return;
  const callback = pending.get(result.requestId);
  if (!callback) return;
  pending.delete(result.requestId);
  callback(result);
});

function pdfRequest(type, payload, requestId = crypto.randomUUID()) {
  if (!viewer || viewer.closed) throw new Error('PDF窗口未打开');
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('未收到回执；请核对状态。重试须使用同一个requestId，不要创建新请求重复追加。'));
    }, 30000);
    pending.set(requestId, result => {
      clearTimeout(timeout);
      if (result.success) resolve(result.data);
      else reject(Object.assign(new Error(result.error.message), result.error));
    });
    viewer.postMessage({ channel: 'platform.pdf', version: 1, type, requestId, payload }, systemOrigin);
  });
}
```

iframe的load或打开窗口后不等于PDF加载完成。可先调用getStatus确认`ready === true`，只需确认当前打开文件正确，无需取得ID再发送。`NOT_READY`时等待用户完成打开/加载后再请求，别自动切换文档。

```javascript
const state = await pdfRequest('getStatus');
console.log(state);
// { ready:true, docId:'系统返回的内部标识', documentVersion:1, pages:3,
//   readonly:false, rendering:false, annotationCount:2 }
```

## 3. 新增批注

```javascript
const state = await pdfRequest('getStatus');
if (!state.ready) throw new Error('当前PDF尚未就绪');
const requestId = crypto.randomUUID(); // 如需重试，保存并复用此值和完全相同payload。
const payload = {
  // 不传docId/documentVersion，接收时自动绑定当前打开的PDF。
  page: 1,                              // 页码从1开始
  rects: [{ x: 0.10, y: 0.20, w: 0.25, h: 0.04 }],
  text: '联系人',                       // 可选引用原文；按纯文本展示
  note: '请补充联系人和电话',             // 必填，1–10000字符
  author: '业务系统'                     // 可选作者显示名，1–100字符
};
const result = await pdfRequest('addAnnotation', payload, requestId);
console.log(result);
// { annotationId:'pm-...', docId:'系统返回的内部标识', documentVersion:1, page:1, saved:false, draft:true }
```

`x/y/w/h`都必须是有限数字，x/y不小于0，w/h大于0，x+w和y+h不大于1。每条批注1–200个矩形，支持多行区域；不会从请求引用文字重新搜索并扩选无关内容。`text`最多10000字符，可不提供；author不提供时使用页面当前审阅人。

成功回执表示批注已显示在当前页面，不表示已持久化。纯文本note不会执行HTML/JavaScript。用户点击“保存新版本”才保存当前完整批注快照；未保存刷新或重开恢复上次保存版本。导出可包含当前页面已确认修改，但不会覆盖已保存文件/批注。

### 修改当前文档已有批注

新增成功的回执会返回annotationId；保存该值用于修改同一条批注。这里不是docId，不能用note/text去猜另一条批注。缺失或已删除、原PDF文件自带只读批注、重复标识均明确失败，不自动新增。修改不带位置时保留当前页和矩形，可选page/rects/text/author仅覆盖提供的字段。note必填。

```javascript
const created = await pdfRequest('addAnnotation', {
  page: 1, rects: [{x:0.10,y:0.20,w:0.25,h:0.04}],
  note: '请补充联系人'
});
const updated = await pdfRequest('updateAnnotation', {
  annotationId: created.annotationId,
  note: '请补充联系人和联系电话'
});
// { annotationId, docId:系统内部标识, documentVersion, page,
//   updated:true, saved:false, draft:true }
```

外部文件用iframe现有url加载后，以上消息都只处理当前打开的这一份PDF，不另建文档。可选docId/documentVersion仅用于需要严格预先绑定的旧集成：传时必须匹配，不传完全可用。更新可在页面撤销，明确保存新版本才持久化，父网页接收完整PDF保存协议不变。

## 4. 失败与重试

- `NOT_READY`：未打开PDF/正在加载/未保存新文档/历史版本只读/对比视图。不会自动换文档。
- `ANNOTATION_NOT_FOUND`：当前文档中未找到唯一可修改批注，不自动新建。
- `DOCUMENT_MISMATCH`、`DOCUMENT_CHANGED`：显式内部文档ID或版本不匹配，或消息接收后文档已切换/重载。
- `INVALID_PAGE`、`INVALID_RECTS`、`INVALID_NOTE`等：字段不合法，未添加。
- `REQUEST_ID_CONFLICT`：同一requestId携带了不同内容，拒绝重复请求。
- 新增消息不触发服务器保存，故不返回旧版SAVE_FAILED/SAVE_UNKNOWN；页面成功与版本保存是两个独立步骤。
- `REQUEST_LIMIT`：每次打开页面最多处理500个新增批注请求，核对后可重新打开。

requestId去重只在当前页面生命周期有效，刷新或重新打开后应先核对已有批注，不能依赖跨刷新去重。未允许origin/source的消息无回执；优先检查白名单、targetOrigin、父页面/opener和是否仍使用原窗口引用。

## 5. 工具栏“保存新版本”：本机版本和父网页保存

每次明确点击先创建一个新版本（v1→v2→v3），独立保存原PDF副本、完整批注和删除标记；旧版本不被覆盖。未点击的修改仅在内存，刷新/重开恢复上次保存版本。版本菜单可只读查看历史；删除也算修改，即使删光系统或原PDF批注，也可保存新版本、导出，并按同协议交父网页保存。无批注不再要求先增加批注，删除标记随版本保存；导出仅生成当前快照，不自动保存版本。上传新文件原有待确认/保存为v1流程保持独立。

本机版本提交成功后，若父网页已注册接收器，仍按原协议传完整PDF Blob并等待父存储回执。两种结果分别提示：本机版本已保存不等于父网页已保存；父页失败不回滚本机历史，也不再创建重复版本。父页超时或失败再次点击只补送同版本快照，确认成功后的下一次明确点击才产生下一个新版本。未注册父接收器时只保存本机版本。

未确认草稿、未保存新文档、只读历史版本、比对、加载中和非PDF文档不创建此类新版本；批注未读取成功时阻止保存，避免把读取失败当空批注覆盖。父网页必须注册接收器并配置真实持久保存方法，不是只把文件存在JS变量中。

### 部署与兼容说明

此版本前后端必须一起更新。已构建但不会自动重启正在运行的服务；旧后端仍要求id，单刷新前端不够。原文档及内部ID/版本保留；旧索引没有来源映射时不猜测合并到某个已有文档，新来源首次导入为独立文档。11项URL前端、19项版本、12项导出、17项消息及27项PDF后端测试通过，1项原公开网络测试跳过，测试未写真实用户文档。

### 妙搭侧接入（不需要手工传docId）

历史独立helper文件当前工程中未找到，以下createMiaodaPdfBridge示例仅适用于已经在妙搭侧保存并加载过该helper的项目，不表示当前目录有可加载脚本。新接入请直接采用本说明第2/3节和下方原生消息协议。无论哪种方式，直接包含iframe的父页面都只需添加可信`postMessageOrigin`，保留原路径和url参数，外部id不参与文档业务；新增批注前自动getStatus取得实际ID与版本。

```javascript
const iframe = document.querySelector('#pdf-viewer'); // 换成实际iframe；React用ref.current
const bridge = createMiaodaPdfBridge(iframe, {
  // 不传systemUrl时复用已有iframe.src，不传docId。
  onSavePdf: saveMiaodaPdfToIndexedDB,
  onSaveError: error => console.error(error.message)
});
// iframe load后自动注册registerParent。脚本接入晚且iframe已加载也会尝试注册。
// 系统工具栏“保存新版本”本机提交后会把文件送入onSavePdf。
// 组件卸载：bridge.destroy();
```

`saveMiaodaPdfToIndexedDB`是提供的可用示例：保存完整File和元数据到父页面同源的浏览器IndexedDB，数据库`miaoda-pdf-files`、对象仓库`files`，requestId为主键。事务提交才返回saved:true；刷新页面仍可读取，清除站点数据会丢失，不同电脑/浏览器不共享，**不是妙搭云端或业务服务器保存**。

正式项目如需云端保存，用妙搭项目自己的文件上传API/SDK替换`onSavePdf`，例如：

```javascript
const bridge = createMiaodaPdfBridge(iframe, {
  onSavePdf: async ({file,requestId,filename,sha256,documentVersion}) => {
    // 调用你项目现有的上传API/SDK，这里不要填写占位API当作已实现。
    // await uploadYourProjectFile({file, idempotencyKey:requestId, filename, sha256});
    // 必须在确认持久存储成功后返回 {saved:true,fileId:真实返回的文件标识}。
    throw new Error('请替换为妙搭项目的真实持久保存方法');
  }
});
```

### 消息协议（自行实现父页面时）

1. 父页面在load后发送`{channel:'platform.pdf',version:1,type:'registerParent',requestId:'唯一请求编号'}`到`iframe.contentWindow`，targetOrigin是系统精确origin。注册返回`type:'result'`、`action:'registerParent'`、`success:true`。只接受直接parent，同源默认或跨源白名单；opener不能注册为保存父页面。不使用通配origin。
2. 点击工具栏保存，子页面发送：

```javascript
{
  channel: 'platform.pdf', version: 1, type: 'savePdf', requestId,
  payload: {
    blob,                         // Blob：完整PDF二进制，结构化克隆，无base64/临时URL
    filename: '合同.pdf', mimeType: 'application/pdf', size: blob.size,
    docId, documentVersion,        // 自动取得，妙搭业务侧不用手工管理
    annotationCount
  }
}
```

3. 父页面严格检查`event.source===iframe.contentWindow`和`event.origin===系统origin`，校验PDF签名、大小（上限200MiB）后持久保存。业务上传以requestId作为幂等键，重新加载后的去重也应由存储层维护。父网页保存后回复到`event.source`，targetOrigin用系统精确origin：

```javascript
{
  channel:'platform.pdf', version:1, type:'savePdfResult', requestId,
  success:true, data:{saved:true, fileId:'业务存储返回的标识'}
}
```

失败回传`success:false,error:{code,message}`。存储可能已经成功但无法确认时使用`PARENT_SAVE_UNKNOWN`，不能伪称成功或明确失败。页面只在成功回执且saved:true时提示“父网页已保存当前PDF”。传输60秒未回执提示未知；再次点击沿用原requestId和同一份文件，父网页复用原结果不重复存储。未知结果期间切换文档不发送另一文件，先核对父页面。刷新子页面会丢失当前重发状态，必须先核对已保存结果，不依赖跨刷新自动去重。

父网页关闭/监听未注册/来源不在白名单时不发送PDF，不自动上传或转发给其他网站。接口不会跨越到妙搭后端替你写文件，正式落存取决于你接入的onSavePdf。

父页面协议仍兼容现有helper；新增批注现在仅留页面内存（saved:false/draft:true），父页面保存仍以持久存储回执为准。所有联调在模拟I/O环境进行，未访问真实妙搭项目或业务文件服务器。

## 6. 版本部署

首页使用pdf5.46/message3。后端增加POST `/api/modules/pdf/revision/:id`（base_version/request_id/annots/file_drop）和POST `/api/modules/pdf/export/:id`只读快照导出；原GET导出仍保留。PDF旧PUT批注覆盖路径明确拒绝，Word原自动保存不改变。必须手动运行新构建后端，构建或刷新前端不等于服务已升级。保存网络结果未知时保留同请求编号及原快照，重试不重复创建；完整中断文件只允许匹配同一请求继续，部分文件需核对、不覆盖。测试只用独立临时目录或模拟I/O，未修改生产PDF或访问真实妙搭云端。
