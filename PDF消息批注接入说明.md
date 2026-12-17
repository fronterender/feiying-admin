# PDF postMessage 批注接入说明

## 能力

当前PDF页面可接收父页面或打开它的窗口发送的消息，新增指定页面/区域的批注，保留已有批注，并返回保存结果。消息不会自动切换文档、读取任意URL或执行脚本。坐标是页面左上角为原点的0–1归一化比例，不受缩放影响。

- `channel`：固定 `platform.pdf`
- `version`：固定 `1`（通信协议版本）
- `type`：`getStatus` 或 `addAnnotation`
- `requestId`：每个请求唯一的字母/数字/下划线/连字符，长度1–96。重试同一消息必须沿用原requestId，不重复追加。

## 1. 打开页面并设置可信来源

系统地址示例：`http://127.0.0.1:8899/?page=pdf&mode=content&id=123456`。

同源父页面无需额外参数。跨源调用时必须显式添加`postMessageOrigin`，值是发送页面的精确origin（协议+主机+端口，无路径），例如：

```javascript
const systemOrigin = 'http://127.0.0.1:8899';
const url = new URL('/', systemOrigin);
url.searchParams.set('page', 'pdf');
url.searchParams.set('mode', 'content');
url.searchParams.set('id', '123456');
url.searchParams.set('postMessageOrigin', window.location.origin);
// 可选：新文档自动加载在线PDF，URLSearchParams会执行一次正确编码。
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

iframe的load或打开窗口后不等于PDF加载完成。先调用getStatus，确认`ready === true`且docId是你希望批注的文档；`NOT_READY`时等待用户完成打开/加载后再请求。

```javascript
const state = await pdfRequest('getStatus');
console.log(state);
// { ready:true, docId:'123456', documentVersion:1, pages:3,
//   readonly:false, rendering:false, annotationCount:2 }
```

## 3. 新增批注

```javascript
const state = await pdfRequest('getStatus');
if (!state.ready || state.docId !== '123456') throw new Error('目标PDF尚未就绪');
const requestId = crypto.randomUUID(); // 如需重试，保存并复用此值和完全相同payload。
const payload = {
  docId: state.docId,
  documentVersion: state.documentVersion, // 文档版本，不是协议version
  page: 1,                              // 页码从1开始
  rects: [{ x: 0.10, y: 0.20, w: 0.25, h: 0.04 }],
  text: '联系人',                       // 可选引用原文；按纯文本展示
  note: '请补充联系人和电话',             // 必填，1–10000字符
  author: '业务系统'                     // 可选作者显示名，1–100字符
};
const result = await pdfRequest('addAnnotation', payload, requestId);
console.log(result);
// { annotationId:'pm-...', docId:'123456', documentVersion:1, page:1, saved:true }
```

`x/y/w/h`都必须是有限数字，x/y不小于0，w/h大于0，x+w和y+h不大于1。每条批注1–200个矩形，支持多行区域；不会从请求引用文字重新搜索并扩选无关内容。`text`最多10000字符，可不提供；author不提供时使用页面当前审阅人。

成功回执仅在服务端确认保存且目标版本一致后返回。纯文本note不会执行HTML/JavaScript。新增批注可在页面查看，按原导出功能生成带批注PDF；原文件和历史版本不因消息改写。

## 4. 失败与重试

- `NOT_READY`：未打开PDF/正在加载/未保存新文档/历史版本只读/对比视图。不会自动换文档。
- `DOCUMENT_MISMATCH`、`DOCUMENT_CHANGED`：文档ID或版本不匹配/已切换。
- `INVALID_PAGE`、`INVALID_RECTS`、`INVALID_NOTE`等：字段不合法，未添加。
- `REQUEST_ID_CONFLICT`：同一requestId携带了不同内容，拒绝重复请求。
- `SAVE_FAILED`：服务器明确拒绝，新增标记从当前界面移除，已有批注保留。
- `SAVE_UNKNOWN`：网络/响应/版本确认异常，可能已写入。标记保留供核对，同一requestId重发会返回原结果，不再次追加；不要换ID重发。
- `REQUEST_LIMIT`：每次打开页面最多处理500个新增批注请求，核对后可重新打开。

requestId去重只在当前页面生命周期有效，刷新或重新打开后应先核对已有批注，不能依赖跨刷新去重。未允许origin/source的消息无回执；优先检查白名单、targetOrigin、父页面/opener和是否仍使用原窗口引用。

## 5. 版本部署

接收逻辑在frontend/js/pdf-message.js，由首页在pdf.js之后加载。后端增加对保存URL中v参数的版本校验；需要运行更新后的后端，老后端若未返回匹配版本会给SAVE_UNKNOWN，不冒称已保存。测试在独立模拟环境完成，不会修改生产PDF。
