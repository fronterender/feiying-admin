# 模块代码独立性解耦方案（SAP HANA 直连 / 邮件归集 / 灯控）

> 状态：进行中。本文记录解耦目标、现状盘点、代码落点、接入步骤与回归命令，供分批实施与 POC 方案撰写使用。
> 最近核对基线：后端 `cargo check --bin platform` 通过（仅既有 warning）；前端各 JS `node --check` 通过；生产链路仍由旧共用文件服役，新副本尚未接入，运行未受影响。

## 1. 目标

- 所有业务模块代码各自独立，不跨业务模块复用。
- “同步多维表格”能力按两条业务线物理拆成两份独立代码：**SAP HANA 直连** 一份、**邮件归集（发货清单总表）** 一份；前端、后端各自复制完整同步实现，业务代码完全不复用。
- 解耦灯控配置结构被其他模块引用的问题。

## 2. 可保留为公共基础设施的部分（非业务复用）

以下属跨模块通用底座，按“基础设施”保留，不算业务代码复用：

- 前端：`config / api / ui / nav / credentials / connections / authz / identity` 等通用模块。
- 后端：`credentials / secure_store / token_cache / ws_relay / state / config / error / oauth / tools / push` 等；模块框架 `src/modules/mod.rs`（`ModuleContext / ModuleError / ModuleMeta / WorkModule`）。

## 3. 实际跨业务复用点（本次待拆）

| 编号 | 位置 | 现状 | 处置 |
| --- | --- | --- | --- |
| A | 前端 `frontend/js/hana-base-sync.js`（613 行） | SAP 与邮件共用同步弹窗/状态机/preview/execute，内部约 56 处 `isMail / configOnly` 分支 | 物理拆为 SAP、邮件两份独立文件 |
| B | 后端 `src/hana_base_sync.rs`（2616 行） | 同一套 Session/字段映射/分批写入，靠 `q.module=="mail"` 区分 SAP 索引 upsert 与邮件追加；会话前缀 `mail-`；历史目录 `mail-base-sync` vs `hana`；`mail_cache` handler | 物理拆为独立 SAP 表同步模块与邮件追加同步模块 |
| C | 后端灯控配置结构 | `light.rs` 的 `LightConfig / RegionSyncConfig / LightDevice` 被 `region_base_sync.rs`、`liman_alarm.rs`、`light_base_sync.rs` `use` 引用 | 各模块内联/定义所需配置结构，保持序列化兼容 |

## 4. 前端拆分现状

### 4.1 文件清单

| 文件 | 状态 | 说明 |
| --- | --- | --- |
| `frontend/js/hana-base-sync.js` | 服役中（旧共用） | 613 行；当前被 `index.html` 与两个自测页引用，运行链路完整 |
| `frontend/js/sap-base-sync.js` | **SAP 独立副本（已裁剪，语法通过，未接入）** | 488 行；已删除邮件专属函数与分支 |
| `frontend/js/mail-base-sync.js` | **邮件独立副本（原始副本，待裁剪，未接入）** | 613 行；当前与旧文件一致，尚未反向固化邮件分支 |

### 4.2 SAP 副本已清除的邮件专属内容

- 删除函数：`hanaBaseMailConfigValue`、`hanaBaseRunMailSaved`、`hanaBaseManualMailSync`；删除 `HANA_MAIL_BASE_ACTIVE` Map。
- open 内固化 SAP 分支：状态只写 `HANA_BASE_ACTIVE`；完成分支走 `localStorage` pending 标记；移除 `configOnly` 保存配置整段；移除 `mail-sync` 按钮绑定；`ensureSapDataForSync` 去掉邮件短路；恢复草稿只走 localStorage（`sapTargetKey()`）。
- 残留关键字已清零：`isMail / configOnly / cacheKey / HANA_MAIL / localPending / mailSyncBusy / syncButton / mail-sync / manualMailSync / MailConfigValue / RunMailSaved / module:'mail'`。

### 4.3 邮件副本待裁剪清单（反向固化）

**保留**（邮件专属/调用契约需要）：
- `hanaBaseRequest`（`mail-auto-collect.js:70` 调用）
- `hanaBaseRunMailSaved`（`mail-auto-collect.js:84` 调用）
- `hanaBaseManualMailSync`、`hanaBaseMailConfigValue`、`HANA_MAIL_BASE_ACTIVE`
- `configOnly` 保存配置、`cacheKey` 后端缓存键、`module:'mail'` 追加模式、`mail-sync` 按钮、`mlCollectCacheGet/Put/Delete` 链路

**移除**（SAP 专属）：
- `hanaBaseSnapshot`（读 `HANA_LAST_DATA`）、查询数量控件、日期过滤全套（`hanaBaseDateKind/Fields/ParseDate/DetectDateFormat/DateText/DateLiteral/NormalizeDateFilter/DateFilterWhere/ApplyDateFilter`）、`ensureSapDataForSync`、`sapTargetKey`、`HANA_BASE_ACTIVE`、`HANA_BASE_SESSION_KEY`、索引 upsert 文案依赖。

### 4.4 对外函数契约（拆分后名字保持不变，避免改调用方）

SAP 侧 `frontend/js/tools.js` 引用：
- `hanaBaseOpen()`（按钮 `onclick="hanaBaseOpen()"`）
- `hanaBaseUpdateAction()`
- `hanaBaseDetectDateFormat(values)`
- `hanaBaseDateFilterWhere(filter, HANA_COLUMNS)`

邮件侧引用：
- `frontend/js/mail.js:2162`：`hanaBaseOpen({module:'mail', configOnly:true, account, check, source, cacheKey, snapshot})`
- `frontend/js/mail-auto-collect.js:70`：`hanaBaseRequest`；`:84`：`hanaBaseRunMailSaved`

### 4.5 前端脚本加载点（接入时切换，当前不动）

- `frontend/index.html:130`：`<script src="js/hana-base-sync.js?v=37">`
- `frontend/hana-base-selftest.html`：加载 `hana-base-sync.js` + `hana-base-selftest.js`
- `frontend/mail-base-selftest.html`：加载 `hana-base-sync.js` + `mail-base-selftest.js`

接入目标：index/SAP 自测页指向 `sap-base-sync.js`；邮件自测页指向 `mail-base-sync.js`；旧文件在两份新文件自测通过后移除。

## 5. 后端拆分落点（#163，尚未开始）

### 5.1 注册与挂载

- `src/main.rs:10`：`mod hana_base_sync;`
- `src/http/mod.rs:121-154`：路由 `/api/tools/hana/base/` 下
  `discover / tables / preview / execute / check(status) / history / note / cache(mail_cache)`。

### 5.2 当前 module 分支交织点（行号以现状为准）

- `src/hana_base_sync.rs:286`：请求结构 `module: String`
- `:984-989`：索引列与 `plan_indexed(..., q.module!="mail")`；邮件无索引列
- `:988`：SAP 必须有索引字段的校验
- `:999`：会话 id 前缀 `mail-` vs `uuid()`
- `:1000`：`Session` 字段 `upsert: q.module!="mail"`
- `:1438`：`mail-` 前缀且无索引列的判定
- `:1518`：请求结构 `module: String`
- `:1543-1559`：状态/历史目录按 mail 分支；目录 `mail-base-sync` / hana
- `:1584`：`mail-` 前缀与 mail 标记一致性校验
- `:1657-1670`：`mail_cache` handler，目录 `mail-base-sync`
- `:2186`：测试 `mail_and_sap_journals_are_separate`（拆分后保留“两业务线历史目录隔离”语义）

### 5.3 拆分要求

- 拆为两个独立模块：SAP 表同步（索引 upsert、历史目录 hana、会话无前缀）与邮件追加同步（append、`mail-` 前缀、`mail-base-sync` 目录、`mail_cache`）。
- 各自拥有独立 Session / handler / 路由 / 历史目录 / 会话前缀；不再通过 `module=="mail"` 参数在同一引擎内分支。
- 路由在 `src/http/mod.rs` 同步调整；保持前端调用路径兼容（或前后端同步改路径）。
- 保留基线测试语义：邮件与 SAP 历史目录隔离；邮件标量字段保留 id 与额外列。

### 5.4 后端拆分风险提示

- 主体 `Session / plan_indexed / 分批写入 / 字段补建 / 历史事件日志` 是同步引擎，两条业务线都依赖。物理双份复制意味着同步引擎修复需改两处，需评估双重维护成本。
- 幂等与历史隔离约束：会话前缀、历史目录、`pending` 标记、`acknowledged` 状态必须保持原语义，避免重复追加或漏同步。

## 6. 灯控配置结构解耦落点（#164，尚未开始）

### 6.1 结构定义（`src/modules/light.rs`）

- `:100 LightDevice`、`:171 BaseSyncConfig`、`:235 RegionSyncConfig`、`:294 ReconnectConfig`、`:322 LightConfig`。

### 6.2 引用现状

- `region_base_sync.rs:11` `use light::LightConfig`；`:153 ensure_subscribed(cfg:&LightConfig)`。
- `liman_alarm.rs:14` `use light::{LightConfig, RegionSyncConfig}`；`RegionSyncConfig` 贯穿约几十处函数签名、内部状态与测试构造（`:66/68/78/91/115/119/127/131/390/431/462/499/540/597/938/972/1142/1143/1262/1270/1359/1383/1392/1422/1432/1453/1468/1730/2066/2114/2119`）。
- `light_base_sync.rs:15` `use light::{LightConfig, LightDevice}`；`:770/806/955/970/1005/1022/1353/1493/1728/1730/1731`。

### 6.3 解耦要求与约束

- 各模块内联所需配置结构，不再 `use light.rs` 的 `LightConfig / RegionSyncConfig / LightDevice`。
- **序列化兼容**：`serde` 字段名、默认值、磁盘已存配置格式必须保持一致，避免升级后旧配置读不出来或字段丢失。
- `RegionSyncConfig` 在 `liman_alarm.rs` 贯穿深，复制结构体时需逐字段核对，不要遗漏 `default()` 与派生 trait。

## 7. 回归命令

```bash
# 前置 PATH（macOS）
export PATH="/bin:/usr/bin:/Users/bytedance/.nvm/versions/node/v22.22.3/bin:/Users/bytedance/.rustup/toolchains/stable-aarch64-apple-darwin/bin:$HOME/.cargo/bin"

# 后端编译
cargo check --bin platform

# 后端测试（基线：175 passed + 1 基线失败 + 4 ignored）
cargo test --bin platform drive
cargo test --bin platform

# 前端语法检查（依赖浏览器 window 的 .js 用 node --check；.cjs 用 node 跑）
node --check frontend/js/sap-base-sync.js
node --check frontend/js/mail-base-sync.js
```

### 基线已知失败（非本轮回归，勿修）

- `drive_sync::tests::ambiguous_completion_cannot_be_resent`：断言源码字符串漂移导致。
- `hana-base-selftest.js / hana-mapping-selftest.js / pdf-parent-save-selftest.cjs`：依赖浏览器 window 或本地文件，Node 下不可跑。

## 8. 建议实施批次

1. **前端 SAP 副本收尾**（当前已就绪）→ 邮件副本反向裁剪 → 两份前端自测通过后再切换 html 引用、移除旧文件。
2. **后端模块拆分**：先拆邮件追加链路（`mail_cache`、`mail-` 前缀、`mail-base-sync` 目录、append 模式），再固化 SAP 索引 upsert 链路；每步 `cargo check` + `cargo test`。
3. **灯控配置解耦**：按 `light_base_sync → region_base_sync → liman_alarm` 顺序，逐模块内联结构并核对序列化兼容。
4. 全部完成后整体回归：编译、后端测试、前端自测、SAP 同步与邮件同步两条链路手动联调。
