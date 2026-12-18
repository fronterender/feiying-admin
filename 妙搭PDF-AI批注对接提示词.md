# 妙搭 PDF iframe AI 批注对接提示词

把以下内容直接交给妙搭实施。当前 PDF 工作台已实现接收和回执，不需要在 iframe 内注入脚本，也不要读取 iframe DOM。

---

请在当前妙搭项目实现“AI 审阅结果 → 内嵌 PDF 批注”功能，遵循以下协议。不要改写 PDF 工作台端代码，不要发送 docId 或 URL 查询参数 id；批注作用于 iframe 当前打开的 PDF。

## 1. iframe 地址和可信来源

使用现有 iframe 地址，保留 page=pdf、mode=content 和 url。用 URL/URLSearchParams 设置参数，避免重复编码：

```javascript
const viewer = new URL(existingIframeUrl);
viewer.searchParams.set('page', 'pdf');
viewer.searchParams.set('mode', 'content');
viewer.searchParams.set('url', pdfUrl); // 原始PDF地址，不预先encodeURIComponent
viewer.searchParams.delete('id');
viewer.searchParams.set('postMessageOrigin', window.location.origin);
iframe.src = viewer.toString();
const viewerOrigin = viewer.origin;
```

postMessageOrigin 只包含父页面的协议+域名+端口，不含路径和末尾斜杠。浏览器会在 toString 时编码查询值。发送 targetOrigin 必须为 viewerOrigin，不要用星号。

本地 127.0.0.1 地址要求最终用户电脑上的工作台服务正在运行。若妙搭通过 HTTPS 嵌入 HTTP 地址受到浏览器限制，应改用可访问的 HTTPS 工作台地址；不要关闭浏览器安全设置。

## 2. 建立消息监听并等待 ready

先安装 message 监听器，再加载 iframe。监听只处理 event.source === iframe.contentWindow、event.origin === viewerOrigin、channel === 'platform.pdf'、version === 1 的消息。不能只靠 iframe 的 load 判定 PDF 已经加载。

iframe 加载后发送 getStatus，每次使用新的 requestId；最多等待60秒，每500毫秒检查一次，只在 data.ready === true 时发送批注。超时显示错误并允许用户手动重试，不无限轮询。data.documentVersion 是当前内部版本，可显示在界面，但不要强制传给批注接口，除非已经确认这就是目标版本。当前页面保存中/只读/比对中不可写。

状态请求：

```json
{"channel":"platform.pdf","version":1,"type":"getStatus","requestId":"status_001"}
```

状态回执：

```json
{"channel":"platform.pdf","version":1,"type":"result","requestId":"status_001","action":"getStatus","success":true,"data":{"ready":true,"documentVersion":1,"pages":4,"coordinateSystem":"normalized","coordinateOrigin":"top-left","capabilities":{"addAiAnnotations":true,"annotationTime":true,"annotationRole":true,"autoSaveLocalVersion":true}}}
```

回执可能包含额外字段，接收方忽略即可。

## 3. 整理AI结果并发送一批批注

每次审阅使用同一 batchId。可用多条 addAiAnnotations 消息推送，每条1–200条批注；每条使用不同requestId。全部消息成功后，发送 completeAiAnnotations（payload.batchId相同），工作台只保存一个新版本。

显式批次中的 addAiAnnotations 返回 saved=false、savePending=true，表示添加完成但整批尚未保存，不能当失败或立即重新发送。completeAiAnnotations 返回 saved=true/localSaved=true 才代表本机新版本已保存。示例结束包：

{"channel":"platform.pdf","version":1,"type":"completeAiAnnotations","requestId":"finish_001","payload":{"batchId":"review_001"}}

旧版未提供batchId的消息仍支持：收到消息且队列全部完成后等待1200ms没有新消息则合并保存一次，addAiAnnotations的最终回执返回本机保存结果。时间间隔不能证明全部消息到齐，推荐明确batchId+结束消息；不要逐条等待旧协议保存回执再继续发送。

固定字段：channel='platform.pdf'，version=1（消息协议版本，不是PDF文件版本），type='addAiAnnotations'。requestId 使用 crypto.randomUUID()，必须为1–96位字母数字/下划线/连字符。

payload 支持批次默认 author（姓名，1–100字符）、time（带时区 ISO 8601 或毫秒时间戳）、role（角色，1–40字符）；每条 annotations 可以覆盖这三个字段。time 缺失时工作台使用接收时间，author 缺失时默认AI助手。建议妙搭完整提供人员与时间。

每条批注必须有：
- page：1开始的页码。
- note：非空纯文本批注，最多10000字符。不是HTML，不执行脚本。
- rects：1–200个 {x,y,w,h} 区域。
- text：选中的原文，可选，最多10000字符，不会替换/删除原文。
- author、time、role：可选，优先于批次默认值。

区域坐标采用“PDF显示页面”的左上角为原点，x向右、y向下，均为0–1归一化值，不含工具栏、边框、空白、滚动偏移。区域宽高必须大于0，x+w<=1、y+h<=1。一条批注的全部rects属于同一页；跨页应拆成多条。

AI/OCR如返回像素框，必须在妙搭侧转换：x=left/pageWidth，y=top/pageHeight，w=width/pageWidth，h=height/pageHeight。pageWidth/pageHeight必须是同一页图像的实际尺寸，且页面方向必须与工作台显示一致（包括PDF自带旋转）。如果只有原文而无可靠区域，提示无法定位，要求重新识别或人工选择区域；不要伪造坐标、不要把所有批注都放在左上角。工作台不会仅根据text自动查找位置。

发送示例（区域仅用于说明格式，正式使用AI真实定位值）：

```javascript
const requestId = crypto.randomUUID();
const packet = {
  channel: 'platform.pdf',
  version: 1,
  type: 'addAiAnnotations',
  requestId,
  payload: {
    batchId: 'review_001',
    coordinateSystem: 'normalized',
    author: '合同审阅助手',
    time: new Date().toISOString(),
    role: 'AI 审阅',
    annotations: [
      {
        page: 1,
        rects: [{ x: 0.12, y: 0.28, w: 0.35, h: 0.04 }],
        text: '本条所引用的合同原文',
        note: '建议补充付款期限和逾期处理条款。',
        author: '合同审阅员',
        time: new Date().toISOString(),
        role: '法务审阅'
      }
    ]
  }
};
iframe.contentWindow.postMessage(packet, viewerOrigin);
```

发送前保存完整packet到父项目的任务状态，用于原样重试。提交后禁止重复点击；同一iframe同时只提交一个AI批次，不切换PDF地址或版本直到有回执。

## 4. 收到回执后更新父容器UI

接收 type='result'、action='addAiAnnotations' 或 'completeAiAnnotations'、requestId匹配的结果。显式批次添加回执只表示已加入当前页面，全部成功后发送结束消息；结束回执 success=true 且 data.localSaved=true 时显示“本机已保存新版本”，以 data.currentVersion 更新展示。工作台还发送 type='aiAnnotationsSaved'（payload包含batchId、success、data/error）作为批次状态通知，父端按batchId去重。

不要把 data.parentSaved=false 当成本机保存失败。本机成功、父存储未确认时，仅补偿原savePdf消息的父端上传，不能再次创建本机版本。批次保存失败重试同一batchId，工作台复用同一快照与保存请求编号。

成功示例：

```json
{"channel":"platform.pdf","version":1,"type":"result","requestId":"同请求编号","action":"addAiAnnotations","success":true,"data":{"saved":true,"added":1,"previousVersion":1,"currentVersion":2,"version":2,"annotations":[{"annotationId":"工作台生成的批注标识","page":1,"rects":[{"x":0.12,"y":0.28,"w":0.35,"h":0.04}],"text":"引用原文","note":"审阅建议","author":"合同审阅员","time":"2026-12-18T08:22:33.000Z","source":"ai","role":"法务审阅"}]}}
```

失败示例：

```json
{"channel":"platform.pdf","version":1,"type":"result","requestId":"同请求编号","action":"addAiAnnotations","success":false,"error":{"code":"INVALID_RECTS","message":"区域使用页内0–1归一化坐标，不可越界"}}
```

处理：
- INVALID_PAGE / INVALID_RECTS / INVALID_TIME / INVALID_NOTE：修正内容；新内容使用新requestId。
- NOT_READY / READONLY / PENDING_VERSION / DRAFT_PENDING：提示用户等待或切回可编辑版本、处理待确认版本/草稿；只在就绪后重试。
- DOCUMENT_CHANGED / DOCUMENT_MISMATCH：已切换文档或版本，先核对目标，不自动向新文档重发。
- SAVE_UNKNOWN 或父容器等待90秒仍无结果：结果未知，不显示成功，不生成新requestId；保持同一iframe，使用相同requestId和完整原packet重试核对。不要重新计算time、改动内容，避免形成不同请求。
- REQUEST_ID_CONFLICT：同requestId已用于不同内容；停止自动重试，核对任务记录。

同一iframe会对相同requestId及内容去重；刷新/重建iframe前先核对结果，不能依赖内存去重跨页面无限持续。

## 5. 保存边界（重要）

显式批次 completeAiAnnotations 的成功回执，或旧消息 addAiAnnotations 的最终成功回执，代表工作台本地新版本已保存，例如v1→v2；不代表文件已写入妙搭云存储。

若需要在妙搭中保存PDF二进制，保留/实现工作台现有“保存”桥接：父容器先发送 registerParent，监听工作台 savePdf（payload.blob为PDF Blob，另有filename/mimeType/size/documentVersion），上传到妙搭存储成功后回传 savePdfResult，data.saved=true。不得在上传完成前确认成功；按requestId去重，收到重复包先查原任务结果。

```json
{"channel":"platform.pdf","version":1,"type":"registerParent","requestId":"register_001"}
```

父容器保存成功回传：

```json
{"channel":"platform.pdf","version":1,"type":"savePdfResult","requestId":"savePdf消息中的原requestId","success":true,"data":{"saved":true}}
```

保存失败回传：

```json
{"channel":"platform.pdf","version":1,"type":"savePdfResult","requestId":"savePdf消息中的原requestId","success":false,"error":{"code":"PARENT_SAVE_FAILED","message":"云端保存失败说明"}}
```

整批本机保存成功后，如果父端已发送registerParent，工作台会自动发送savePdf二进制。妙搭上传成功后必须按原requestId回复savePdfResult。工作台回执分别包含localSaved和parentSaved；云端未确认时保留本机版本并提供parentError，不要在父端要求再次生成新版本。

## 6. 验收

1. PDF就绪后，以同一batchId用三条消息发送AI批注（不同页、人员/时间/角色），分别接收添加回执，最后completeAiAnnotations；只生成一个下一版本，页面显示完整批注，原文保留。
2. 只创建一个下一版本；原样重发同requestId不增加批注、不增加版本。
3. 越界区域、无效时间不保存版本，父项目显示具体错误。
4. 同时阻止重复点击；若用户切换文件，旧请求不写入新文档。
5. 未获成功回执不显示完成；本地版本保存与妙搭云文件保存分开显示。

---

工作台已实现：批次默认/逐条覆盖人员时间角色、标准化时间、区域校验、可信父来源校验、消息串行处理、相同请求去重、自动本地新版本及明确回执。当前验收为模拟回归，不代表已在你的妙搭项目完成真实跨域联调。
