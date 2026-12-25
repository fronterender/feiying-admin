# 理文 LMBUS 数据助手

Edge / Chrome Manifest V3 扩展，独立运行，不参与 platform.exe 编译。

## 功能

### Supplier 自动更新

扩展后台连接：

```text
ws://127.0.0.1:8899/api/modules/lmbus/ws
```

注册客户端名称为 `LMBUS Edge 扩展`。LMBUS 页面加载后会通知后台检测该 WebSocket；`onopen` 表示服务存在并自动完成连接、客户端注册和心跳。如果已经连接或正在连接则直接复用，服务暂不可用时按既有机制每 5 秒重试。此过程不会发起采购费用查询。

收到 platform 发来的 Supplier `update_request` 后，以查询名称 **Supplier_PurchaseInvoiceQuery** 调用：

```text
POST https://lmbusuat.leemanpaper.com/lmbusapi/purchase-service/rest/commonQueryRest/query
query = PurchaseInvoiceQuery
```

- 按第一页响应的 `data.pagingInfo.totalPages` 逐页查询，每页 20 条。
- 合并所有页的 `data.dataList`，字段名保持英文原样，不翻译。
- 将合并后的原始 `data` 推回 platform，携带 `table=Supplier`、原 `request_id` 和 `query_name`。
- 任一页失败则不推送不完整结果；扩展弹窗显示失败原因。
- 断线后每 5 秒重连，已连接时每 20 秒发送心跳。
- 多次更新请求按顺序执行，避免分页结果相互覆盖。

除分页页码外，请求体只修改两个 `approveTime.fieldStringValue`，分别取 WebSocket 服务端 `filters.approve_date_from` 和 `filters.approve_date_to`。`status=A103`、其他查询条件、字段内容和字段顺序均保持固定，不受其他筛选参数影响。

未传日期时使用默认区间 `2026-08-01` 至 `2026-09-30`；对应用户示例中的：

```text
approveTime >= 2026-07-31T23:00:00.000Z
approveTime <= 2026-09-29T23:00:00.000Z
```

传入 `YYYY-MM-DD` 时按 `Europe/London` 当地日期零点转换为 UTC；如果服务端直接传递完整 ISO 时间，则原值规范化为 ISO 后使用，不再推断日期。

### 原采购费用查询

保留 `PurchaseApplyCostQuery` 单页手动查询、结果预览、复制以及 JSON / CSV 导出功能。LMBUS 页面加载和扩展默认加载均不会自动发起该查询，只有点击扩展弹窗中的“手动查询”按钮才执行。

## 安装或更新

1. 打开 `edge://extensions/`。
2. 开启“开发人员模式”。
3. 首次安装选择“加载解压缩的扩展”，选中本目录。
4. 已安装旧版时点击该扩展卡片上的“重新加载”，确保版本为 **2.2.0**。
5. 登录 `https://lmbusuat.leemanpaper.com`，保持登录状态；查询请求使用页面登录 Cookie。
6. 启动本机 platform，打开扩展弹窗可查看 WebSocket 状态、查询名称和最近一次结果。
7. 在 platform 的 LMBUS / Supplier 页签点击“更新数据”。

## 目录

- `manifest.json`：扩展配置。
- `background.js`：WebSocket、Supplier 分页查询、结果合并及回推。
- `content.js`：LMBUS 页面加载后通知后台检测并连接 platform WebSocket，不发送业务查询。
- `popup.html` / `popup.js` / `popup.css`：连接状态与查询结果界面。
