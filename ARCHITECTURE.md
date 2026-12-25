# 飞鹰服务辅助平台 — 架构设计

## 1. 背景与目标

本地桌面工具：用户双击 Rust 二进制 → 后台启动本地 HTTP 服务 → 自动打开浏览器访问页面。平台包含两种使用模式：

- **AI 模式**：用户提问，平台通过大模型通道给出智能回答（预留知识增强能力）。
- **工作模式**：以功能模块为单位开通和使用，每个模块提供对应的 Demo 工具。示例：**应用审计模块**——输入 `app_id` / `app_secret`，查询名下应用清单及各应用开启 / 关闭状态。

设计目标：

1. 模块可插拔：新增功能模块不改动框架代码，只实现一个模块 trait 并注册。
2. AI 通道可替换：模型提供方（内部网关 / OpenAI 兼容中转）通过接口抽象隔离。
3. 单用户本地部署：只监听 `127.0.0.1`，无多租户体系，不做服务端授权门槛。
4. 前后端分离：前端是独立纯静态目录 `frontend/`（html/css/js 分层、零构建），后端只做 `/api/*` + CORS；本地运行由后端顺带托管该目录，保证双击即用。

## 2. 总体架构

### 2.1 进程模型

```
┌─────────────────────────────── 单个 Rust 二进制 ───────────────────────────────┐
│                                                                                  │
│  main.rs                                                                         │
│  ├─ 绑定 0.0.0.0:8899 (axum + tokio)                                          │
│  ├─ webbrowser::open 延迟打开默认浏览器                                          │
│  ├─ 生命周期：常驻运行，仅 /api/shutdown 或手动结束进程才退出                      │
│  └─ 装配 Router：静态页面 + /api/* 路由                                          │
│                                                                                  │
│  ┌────────────── 前端（内嵌 index.html，浏览器内运行）──────────────┐           │
│  │  模式切换：AI 助手 / 工作台                                       │           │
│  │  · AI 视图：聊天面板，SSE 流式接收回答                            │           │
│  │  · 工作台视图：模块目录 → 已开通模块 → 通用表单 → 结果表格/卡片    │           │
│  └─────────────────────────────────────────────────────────────────┘           │
│                                  │ HTTP / SSE                                    │
│  ┌────────────── 后端分层（src/）───────────────────────────────────┐           │
│  │  http/        路由装配、中间件、统一响应、错误处理                  │           │
│  │  modules/     工作模块 trait + 注册表 + 各模块实现                 │           │
│  │  ai/          AI Provider trait + 模型调用 + 上下文组装            │           │
│  │  services/   上游开放接口封装（鉴权换 token、应用查询等）          │           │
│  │  store/       本地配置、开通状态、凭证存储                         │           │
│  └──────────────────────────────────────────────────────────────────┘           │
│                                  │ reqwest                                        │
│                  上游：内部开放接口 / 飞书开放接口 / 模型网关                       │
└────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 关键决策

| 决策点 | 选择 | 说明 |
|---|---|---|
| HTTP 框架 | axum 0.7 + tokio | 沿用现有骨架 |
| 前端形态 | 独立静态目录 `frontend/`，后端 `ServeDir` 托管 + CORS | 前后端可分别部署；改前端刷新即生效 |
| 模块扩展 | Rust trait + 静态注册表 | 新模块实现 trait、加入注册列表即可 |
| AI 通道 | `AiProvider` trait 抽象 | 配置切换模型提供方，业务代码不感知 |
| 本地存储 | 第一版 JSON 文件，后续可换 SQLite | 存配置、开通状态；凭证优先不落盘 |
| 网络暴露 | 仅 `127.0.0.1` | 不监听局域网，不做服务端鉴权 |

## 3. 后端目录结构

```
src/
├── main.rs                 # 启动入口：端口（已被占用则复用已有实例）、开浏览器、装配路由
├── config.rs               # 本地配置加载/保存（端口、AI 通道、开通模块）
├── state.rs               # AppState：注册表、配置、HTTP 客户端、AI 客户端
│
├── http/
│   ├── mod.rs              # Router 装配、共享中间件
│   ├── response.rs         # 统一响应包装 ApiResponse<T>、错误转换
│   ├── health.rs           # GET /api/ping 心跳
│   ├── module.rs          # 模块目录、开通、执行
│   ├── ai.rs               # POST /api/ai/chat（SSE 流式）
│   └── settings.rs         # 配置读写
│
├── modules/
│   ├── mod.rs              # WorkModule trait、ModuleMeta、FieldSpec
│   ├── registry.rs         # 模块注册表（启动时静态注册）
│   └── audit_app/          # 示例：应用审计模块
│       ├── mod.rs          # WorkModule 实现
│       ├── schema.rs       # 输入/输出 DTO
│       └── client.rs       # 上游接口调用（换 token、查应用列表）
│
├── ai/
│   ├── mod.rs              # AiProvider trait、ChatRequest/AiEvent
│   ├── provider_openapi.rs # OpenAI 兼容通道实现（可接内部网关）
│   ├── client.rs           # reqwest 调用、SSE 解析与转发
│   └── prompt.rs           # 系统提示词、上下文组装（预留检索增强）
│
├── services/
│   └── feishu.rs           # 上游开放接口公共封装（tenant token 等）
│
└── store/
    ├── mod.rs
    ├── config_store.rs     # JSON 配置读写
    └── credentials.rs      # 凭证存取（短期缓存 / 后续接系统 keyring）
```

现有 `src/api.rs` 中的零散接口应按上表拆分：通用响应进 `http/response.rs`，飞书查询逻辑迁入对应模块，不再在 `api.rs` 里堆业务代码。

## 4. 核心抽象一：工作模块插件化

### 4.1 元数据与表单描述

模块的标题、描述、输入表单字段由后端元数据驱动，前端据此通用渲染，新增模块不必改前端框架代码：

```rust
/// 表单字段描述
#[derive(Serialize, Deserialize, Clone)]
pub struct FieldSpec {
    pub key: String,            // 字段名，如 "app_secret"
    pub label: String,          // 展示名
    pub field_type: FieldType,  // Text / Password / Textarea / Select
    pub required: bool,
    pub placeholder: Option<String>,
    pub default: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct ModuleMeta {
    pub key: String,            // 稳定标识，如 "audit_app"
    pub title: String,
    pub description: String,
    pub icon: String,
    pub version: String,
    pub inputs: Vec<FieldSpec>,
    pub has_demo: bool,         // 是否提供内置示例数据（当前模块均为 false）
}
```

### 4.2 模块 trait

```rust
#[async_trait::async_trait]
pub trait WorkModule: Send + Sync {
    fn meta(&self) -> ModuleMeta;

    /// 执行模块 Demo。input 为表单提交的原始 JSON；
    /// ctx 提供 HTTP 客户端、配置、凭证存储等共享能力。
    async fn run(
        &self,
        input: serde_json::Value,
        ctx: &ModuleContext,
    ) -> Result<serde_json::Value, ModuleError>;

    /// 模块内行级操作（如应用启停）。默认不支持，模块按需覆写。
    async fn act(
        &self,
        action: &str,
        input: serde_json::Value,
        ctx: &ModuleContext,
    ) -> Result<serde_json::Value, ModuleError> {
        Err(ModuleError::InvalidInput(format!("该模块不支持操作：{action}")))
    }
}
```

- `ModuleContext`：持有共享 `reqwest::Client`、配置句柄、日志记录器。
- `ModuleError` 分类：`InvalidInput(String)` / `UpstreamAuthFailed` / `UpstreamError(String)` / `NetworkError(String)`，统一转换为前端可读的错误消息，内部细节不外泄。
- 注册表在启动时构造：

```rust
pub struct Registry {
    modules: Vec<Box<dyn WorkModule>>,
}

impl Registry {
    pub fn new() -> Self {
        Self {
            modules: vec![
                Box::new(audit_app::AuditAppModule::new()),
                // 后续新模块在此追加一行
            ],
        }
    }
    pub fn get(&self, key: &str) -> Option<&dyn WorkModule> { ... }
    pub fn list(&self) -> &[Box<dyn WorkModule>] { ... }
}
```

### 4.3 模块执行链路

```
前端 POST /api/modules/{key}/run  { 字段 key: value ... }
  → http/module.rs 查表找到模块实例
  → 按 FieldSpec 校验必填/类型
  → 调用 module.run(input, ctx)
  → 统一包装为 ApiResponse<Value> 返回
```

## 5. 核心抽象二：AI 通道

### 5.1 Provider trait

```rust
pub struct ChatRequest {
    pub message: String,
    pub history: Vec<ChatMessage>,
    /// 可选的检索增强上下文（后续接入知识库召回后填充）
    pub context: Option<String>,
}

pub enum AiEvent {
    Delta(String),          // 增量文本
    Done,
    Error(String),
}

#[async_trait::async_trait]
pub trait AiProvider: Send + Sync {
    async fn chat_stream(
        &self,
        req: ChatRequest,
        tx: tokio::sync::mpsc::Sender<AiEvent>,
    ) -> Result<(), AiError>;
}
```

### 5.2 链路预留

第一版 AI 模式为「纯模型对话 + 系统提示词」。后续若要答内部问题，按可插拔方式扩展：

```
用户提问
  → Retriever（可选 trait：本地索引 / ByteRAG / 知识库 API）
  → 组装上下文（问题 + 召回片段 + 引用标记）
  → AiProvider.chat_stream
  → SSE 增量回传前端
```

模型接入点走 OpenAI 兼容协议（`base_url` / `api_key` / `model` 由本地配置填写）；内部使用时优先接公司合规模型网关，密钥只保存在后端，不下发给前端。

## 6. HTTP API 设计

统一响应包装：

```json
{ "success": true, "message": "ok", "data": { } }
```

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 前端首页（`frontend/index.html`） |
| GET | `/css/*`、`/js/*` | 前端静态资源（文件系统直出，按扩展名回 Content-Type） |
| GET | `/api/ping` | 心跳，前端定时上报；仅记录最后心跳时间，默认不据此退出 |
| POST | `/api/auth/tenant_token` | 应用身份换 tenant_access_token，进程内按 app_id 缓存到过期前 2 分钟 |
| POST | `/api/shutdown` | 唯一退出入口：左下角「设置 → 退出程序」调用，400ms 后结束进程 |
| GET | `/api/modules` | 模块目录：元数据 + 各自开通状态 |
| POST | `/api/modules/{key}/enable` | 开通模块（写入本地配置） |
| POST | `/api/modules/{key}/run` | 执行模块 Demo，body 为模块输入 JSON |
| POST | `/api/modules/{key}/act` | 模块内行级操作，body 形如 `{ "action": "toggle", "app_id": "..." }` |
| GET | `/api/modules/blessing/config` | 读祝福卡片配置（模板 / 成员数据 / 场景开关 / 自动发送），不含密钥 |
| POST·PUT | `/api/modules/blessing/config` | 整份覆盖保存祝福卡片配置，写 `.platform_data/blessing_config.json` |
| GET | `/api/modules/blessing/history` | 发送历史（`days`/`limit`），读 `.platform_data/blessing_history.json` |
| POST | `/api/modules/blessing/recall` | 撤回一条已发卡片（按 `message_id`），成功后历史状态改为 recalled |
| GET | `/api/modules/blessing/chats` | 机器人已加入的群列表（`app_id`），节日祝福选群用 |
| POST | `/api/ai/chat` | AI 对话，SSE 流式返回 |
| GET | `/api/config` | 读取本地配置（不含密钥明文） |
| POST | `/api/config` | 保存配置（AI 通道参数等） |

错误响应同样走统一包装：`success: false`，`message` 为用户可读信息；HTTP 状态码区分 400（参数）/ 401（授权）/ 502（上游）/ 500（内部）。

## 7. 示例模块：应用审计

### 7.1 输入

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `app_id` | Text | 是 | 应用 AppID |
| `app_secret` | Password | 是 | 应用 Secret |

### 7.2 处理流程

1. 前端只传 `app_id`（App Secret 在「凭证管理」里录过一次），后端用 `credentials::secret_for(app_id)` 兜底取密钥；取不到才报「这条凭证还没有保存 App Secret…」；
2. `POST {base}/open-apis/auth/v3/tenant_access_token/internal` 换取 tenant_access_token（仅本次查询使用，不落盘、不打日志）；
3. `GET {base}/open-apis/application/v6/applications?lang=zh_cn&page_size=50` 循环翻页：每页读取 `data.app_list`，按 `data.has_more` / `data.page_token` 继续，直到没有更多页（硬上限 200 页防死循环）；
4. 归一化：`status=1` 视为已开启，`0`（停用）/`2`（未启用）视为已关闭；`avatar_url` 作为头像下发；
5. 所有者与来源：列表项里的 `owner.type` 直接给出所有者类型（`0` 飞书科技 / `1` 飞书合作伙伴 / `2` 企业内成员）。**不传 `owner_type` 参数时接口不返回 `create_source`**（第一页全是商店应用时尤其明显），所以发现有「企业内成员」且来源为空的应用，再按 `owner_type=2` 补拉一遍并按 `app_id` 回填；补拉失败不影响主结果（这些行的来源显示「—」）。
6. 汇总开启 / 关闭数量，返回翻页次数 `pages`。

### 7.2.2 查询进度（异步任务 + 轮询）

查询一次约 60–70 秒，界面不能干等，所以改成「启动任务 + 轮询进度」：

- `POST /api/modules/audit_app/start` — 校验凭证后立刻返回 `{started:true}`，真正的拉取在 tokio 后台任务里跑；同一时刻只允许一个任务（重复启动返回「上一次查询还在进行中，请稍候」）。
- `GET /api/modules/audit_app/progress` — 返回 `{running, done, count, pages, elapsedSec, phase, message, data}`：
  - `count` / `pages` 由翻页循环每页累加，前端显示「已获取 N 个应用 · 第 P 页 · 已用 T 秒」；
  - `phase` 在补拉「企业内成员」结果阶段会切到「补全创建来源」；
  - `done=true` 时，`message` 非空即为失败原因，否则 `data` 直接带 `apps` / `summary` / `pages` / `elapsed_ms` / `queried_at`，前端一次渲染完，不再单独请求 `/run`。
- 前端 `runAuditQuery()`：先查一次 progress，若已有任务在跑就直接接上进度，否则 start；随后每 1.2 秒轮询，期间按钮置「查询中…」、状态卡上方显示不定进度条。

### 7.2.3 本地缓存与事件刷新

查询不再每次打开放平台：结果落本地加密缓存（`.data/audit_cache.json`，AES-256-GCM，0600），页面查询只读缓存。

- `GET /api/modules/audit_app/cache?app_id=…` — 命中返回 `{hit:true, updated_at, updated_by, data}`（约 0.19 秒返回 2011 条）；未命中返回 `{hit:false}`。指定 `app_id` 时要求缓存属于同一条凭证，避免切企业看到旧数据。
- 缓存字段：原查询结果 + `app_id`（归属凭证）+ `updated_at`（更新时间）+ `updated_by`（`query` 首次建立 / `event` 事件刷新）。
- 更新只在收到「应用创建」事件时发生：`ws_relay` 收到 `application.application.created_v6`（或旧版 `application.application.created`）后调用 `audit_app::ingest_event` → `refresh_bg` 在 tokio 后台全量重拉并覆盖缓存。事件按「合并串行」处理：同一时刻只跑一轮全量，刷新期间再来事件记一个 pending，跑完自动补跑一轮，不会丢；前台查询在跑时跳过（它自己会把新数据写进缓存）。
- 首次（缓存为空）点查询仍走 `start` + 进度轮询把全量拉一遍建缓存；之后都是缓存直出。
- 事件来源是应用长连接，所以缓存自动刷新的前提是：凭证已连上长连接，且在开放平台「事件订阅」里勾选了 `application.application.created_v6`。

### 7.2.1 分类映射

| 字段 | 原始值 → 展示 |
|---|---|
| `scene_type` | 0 自建应用 / 1 应用商店应用 / 2 个人应用商店应用 / 3 未知应用类型 |
| `owner.type` | 0 飞书科技 / 1 飞书合作伙伴 / 2 企业内成员 |
| `create_source` | `developer_console` 开发者后台 / `base` 多维表格自动化流程创建的应用 / `app_engine` 飞书 aPaaS / `bot_builder` 机器人助手 / `aily` aily(智能伙伴搭建平台) / `unknown` 未知来源 |
| `status` | 0 停用状态 / 1 启用状态 / 2 未启用状态 / 其它未知状态 |
| `mobile_default_ability`、`pc_default_ability` | `gadget` 小程序 / `web_app` 网页应用 / 其余（含空）机器人 |

列表按「应用类型、所有者类型、创建来源、状态」成列展示，顶部分类 tab 与状态下拉按 `status` 三态（启用 / 停用 / 未启用）过滤；移动端与 PC 端默认能力放在详情弹窗；导出 CSV 带全部分类列。

上游地址默认 `https://open.feishu.cn`，可用环境变量 `FEISHU_OPEN_BASE` 覆盖（联调/私有化场景）。

权限与错误：该接口要求应用具备「获取企业内全部应用的信息」权限并已发布版本。错误码映射到可读提示——`10003/10014/99991663` → 凭证无效；`211006` → 权限缺失；`99991663/99991661`（列表阶段）→ token 失效；其余原样回传 code/msg。

只保留真实接口，无演示数据兜底；应用启停不在本平台执行，操作列统一展示「后台启停」提示，引导到开放平台管理后台操作。

### 7.2.4 文件查看：并发遍历

文件查看一次要翻几百页，原来是「队列串行 + 断点续查」：每轮取队首目录拉一页，把子目录推回队尾。现在是同一套队列、多个 worker 并行消费：

- worker 数量 = CPU 核数，`clamp(3, 5)`，即 3–5 个文件夹同时在被查询（日志会打印「并发线程数 N（CPU X 核）」）。
- 每个 worker 的处理粒度是「一个文件夹的一页」：按 `page_token` 翻页，还有下一页就把同目录带新 token 放回队列，谁空闲谁接着翻。
- 发现子文件夹就推回队列，等价于当前 worker 继续往下一层递归，但其他 worker 可以同时处理别的分支。
- 用 `in_flight` 计数防止提前收尾（队列空但还有请求在飞时不算完成）；云盘队列清空、且没有在飞的请求时，由一个 worker 拉知识空间列表并切到知识库阶段。
- 断点保存按 900ms 节流，阶段切换 / 达到上限 / 完成时强制保存；`visited` 去重和队列操作都在锁内，不会重复拉同一个目录。
- 频率控制沿用「预约槽位」：云盘 100ms 一次、知识库 600ms 一次，多个 worker 共享槽位排队，不会超过飞书接口限制。

### 7.3 输出 DTO

```rust
#[derive(Serialize, Clone)]
pub struct AppEntry {
    pub app_id: String,
    pub name: String,
    pub enabled: bool,           // 开启 / 关闭（status=1 为开启）
    pub created_at: String,      // 列表接口不返回，展示「—」
    pub icon: String,            // 前端图标 key
    pub color: String,           // 图标配色 key
    pub avatar: Option<String>,  // 飞书返回的应用头像
    pub owner_type: i32,         // 0 飞书科技 / 1 飞书合作伙伴 / 2 企业内成员（缺失为 -1）
    pub create_source: String,   // developer_console / base / aily … 缺失为空串
    pub status_code: i32,        // 0 停用 / 1 启用 / 2 未启用
    pub scene_type: i32,         // 0 自建 / 1 应用商店 / 2 个人应用商店 / 3 未知
    pub mobile_ability: String,  // gadget / web_app / 其它（前端映射成小程序/网页应用/机器人）
    pub pc_ability: String,      // 同上
}

#[derive(Serialize)]
pub struct AuditAppOutput {
    pub apps: Vec<AppEntry>,
    pub summary: AppSummary,
    pub elapsed_ms: u64,         // 查询耗时
    pub queried_at: String,      // 查询时刻
    pub pages: u32,              // 接口翻页次数
}

#[derive(Serialize, Clone)]
pub struct AppSummary {
    pub total: usize,
    pub enabled: usize,
    pub disabled: usize,
}
```

前端按 `AuditAppOutput` 渲染查询凭证卡、带状态筛选与搜索的应用表格及分页，表格上方标明数据来源（「飞书开放平台 · 循环 N 页 · X ms」）；状态用圆点区分开启 / 关闭，行内「详情」弹窗展示应用信息，启停列只提示到开放平台后台操作。查询失败时在凭证卡下方展示红色错误条（含错误码与排查建议）。审计页整体撑满内容区、不出现纵向滚动条：表格卡按可用高度计算每页条数（`fitAuditRows()`），窗口尺寸变化时重算重渲染，卡片底边与内容区底部对齐并留白。

### 7.4 模块：文件查看（file_view）

输入 `user_access_token`（`u-` 开头，代表具体用户），以该用户身份遍历三个来源，单个来源失败不影响其余结果。

| 来源 | 接口 | 说明 |
|---|---|---|
| 云盘（我的云空间） | `GET /open-apis/drive/v1/files` | `folder_token` 为空取根目录，每页 200 条；接口不递归，逐层对 `type=folder` 继续翻页递归（同层 8 并发、单目录最多 10 页），深度上限 12；文件夹只用于下钻，不作为结果行展示 |
| 知识库 | `GET /open-apis/wiki/v2/spaces` + `GET /open-apis/wiki/v2/spaces/:space_id/nodes` | 先列出可见空间（每页 50），再按 `parent_node_token` 递归子节点（`has_child=true`） |
| 我的文档库 | `GET /open-apis/wiki/v2/spaces/my_library/nodes` | `space_id` 可直接写 `my_library`（空间列表接口本身不返回我的文档库） |

身份与提示：`GET /open-apis/authen/v1/user_info` 取当前用户名称与 `open_id` 用于页面标识（失败仅记提示）。单来源失败按错误码翻译成中文提示收集到 `warnings`，前端在列表上方集中展示，例如 `1061004` 云盘目录无权访问、`131006` 知识库缺少空间/节点权限、`131005` 资源不存在；token 级失效（`99991663/99991661`）直接作为整体错误抛到凭证卡下方。

所有者过滤：云盘文件按 `owner_id` 与当前用户 `open_id`（`authen/v1/user_info`）比对，只保留“我是所有者”的文件，别人创建/共享给我的会被丢弃并在 `summary.filtered` 计数、页面标签显示「仅本人所有 · 过滤 N 条他人文件」。`owner_id` 依赖「获取用户 ID」字段权限，缺失时为空，这部分文件按保留处理并给出提示（避免把全部文件误杀）。知识库与「我的文档库」的节点同样解析 `owner`（open_id），与当前用户比对，非本人所有的节点丢弃并计入同一个 `summary.filtered`；`owner` 为空时回退 `creator`，两者都为空则保留并提示「未返回所有者信息」。

限制：结果最多 3000 条、请求最多 400 次，超出会追加截断提示；云盘与知识库只读，不提供启停/移动操作。
频控：`src/ratelimit.rs` 提供进程内唯一的全局发送槽 `GLOBAL_SLOT`（70ms 一个，约 14 次/秒，严格低于飞书 15 次/秒）：文件查看的云盘 / 知识库 / 空间列表 / 重试直接走它（知识库另叠加 100 次/分钟独立槽，取较晚时刻），通讯录、审计、授权、祝福等所有经 `api_log::send` 发出的请求，以及工具页「测试接口」调用、MCP 代理转发，都在入口处排队，因此任何模块的并发都不会把总速率顶过上限；命中 429 / 99991400 时回退全局槽并按 Retry-After 重试。
超时：单次上游请求 25s 超时（连接 8s）；**整次查询不设时间上限**，靠条数上限（5000）与请求数上限（1000）兜底，递归与分页（`page_token`）正常跑完。前端不设整次请求超时（`timeout: 0`），查询期间按钮显示「查询中… Ns · 已检索到 N 个文件」。

输出 `FileViewOutput { files, summary{total,drive,wiki,personal}, warnings, required_scopes, identity, elapsed_ms, queried_at }`，`FileItem` 含 `name / kind / source / source_name / path / modified_at / url`。

权限补全：当上游返回 `99991679`（用户身份缺少 scope）时，其 `msg` 会形如
`required one of these privileges under the user identity: [wiki:wiki, wiki:wiki.readonly, wiki:space:retrieve]`，
后端用 `extract_scopes()` 汇总去重成 `required_scopes`，前端把缺失项渲染成标签，并提供「复制权限 JSON」按钮，生成开发者后台「权限管理 → 批量导入/导出权限」可直接粘贴的结构：

```json
{
  "scopes": {
    "user": ["wiki:wiki", "wiki:wiki.readonly", "wiki:space:retrieve"]
  }
}
```

凭证卡另提供「复制权限清单」，给的是文件查看模块的完整用户身份权限（`drive:drive` / `wiki:wiki` / `authen:user_info`，只读场景可换成 `drive:drive.readonly` / `wiki:wiki.readonly`）。

## 8. 前端结构

前端是独立的纯静态目录 `frontend/`（按「页面骨架 / 样式 / 脚本」分层，零构建工程），后端只提供 `/api/*` 并开启 CORS。前后端可分别部署：前端任意静态服务器 / 本机开发端口，后端 8899；本地运行时为了「双击即用」，后端顺带用 `ServeDir` 托管这份目录。

```
frontend/
├── index.html                 页面骨架：标题栏 + 侧边栏 + 主区 + 全局挂载点
├── css/
│   ├── base.css               设计变量、重置、按钮、输入、弹窗、Toast
│   ├── layout.css             标题栏、侧边栏、主区、面包屑
│   ├── square.css             欢迎横幅、模块卡片、占位卡
│   ├── module.css             通用工作台（work-panel / config-grid）
│   ├── audit.css              应用审计：凭证卡、表格、Tab、分页、状态、操作
│   └── files.css              文件查看：单行凭证卡、来源提示条、类型/来源标签
└── js/
    ├── config.js              视图状态 + 图标字典
    ├── api.js                 apiGet/apiPost/loadModules/enableModule/runModuleApi/actModuleApi
    ├── ui.js                  escapeHtml/toast/openModal/iconBox/iconGlyph
    ├── nav.js                 侧边栏、顶栏、视图切换、进入模块
    ├── square.js              模块广场（横幅 + 已开通 / 可开通卡片）
    ├── workspace.js           通用模块工作台（按元数据渲染表单并执行）
    ├── audit.js               应用审计视图（查询 / 筛选 / 分页 / 详情 / 导出）
    ├── files.js               文件查看视图（token 查询 / 来源筛选 / 提示条 / 导出）
    └── main.js                启动入口：心跳保活 + 首屏渲染（支持 ?module=key 深链）
```

前后端契约：

- 后端 `src/http/static_files.rs` 只做文件系统托管（`GET /` → `index.html`，其余路径 → 目录内文件），不再 `include_str!` 内嵌；前端目录按 `PLATFORM_FRONTEND` → 可执行文件同级 → 源码根的顺序查找。
- `src/http/mod.rs` 在外层加 CORS（`allow_origin(Any)`、GET/POST/OPTIONS、`content-type`），独立端口的页面可直接调用接口。
- 前端 `js/config.js` 的 `API_BASE`：`?api=` 参数 > `window.__API_BASE__` > 自动推断（同源 8899 用同源，其他端口 / `file://` 指向 `http://127.0.0.1:8899`）。
- 独立起前端：`python3 -m http.server 5173 --directory frontend`，打开 `http://127.0.0.1:5173/` 即可。

视图分层：

```
工作台（默认）
├── 顶栏：模块广场标题 + 全局搜索 + 通知
├── 内容区：欢迎横幅（统计）→ 已开通模块卡 → 可开通模块卡 + 占位卡
└── 进入模块后
    ├── 顶栏：面包屑「工作台 › 模块名」+ 使用说明
    └── audit_app：凭证卡 → 表格卡（Tab / 搜索 / 导出 → 分页）
        其余模块：通用工作台（元数据驱动表单 + 结果 JSON）
```

要点：

- 模块元数据以后端 `/api/modules` 为准，前端不硬编码模块清单；`frontend/js/nav.js` 的 `openModule()` 只做「专属视图 vs 通用工作台」的映射。
- 通用表单渲染器：遍历 `inputs` 生成输入项，提交时按字段 key 组装 JSON。
- 未开通模块只展示卡片和开通入口；开通后进入侧边栏导航。
- 生命周期：前端每 2 秒 `GET /api/ping` 只用于标记存活。**刷新页面、关闭标签、点标题栏 ✕ 都不会让服务退出**；
  只有两种方式真正退出：左下角「设置 → 退出程序」（设置菜单里仅这一项）调 `POST /api/shutdown`，或手动结束进程。
  标题栏 ✕ 只 `window.close()` 关掉当前窗口并提示「程序继续运行」。
  如需“空闲自动退出”，启动时设 `PLATFORM_IDLE_EXIT_SECS=15` 即可恢复。
- 重复启动：端口 8899 已被占用且 `/api/ping` 可达时，新进程直接打开页面并退出（不会 panic，也不会起第二个实例）。
- 前端改动无需重新编译后端（文件系统托管，刷新即生效）；仅改 Rust 侧才需 `cargo build`。

## 9. 配置、开通状态与存储

### 9.1 本地配置文件

第一版存 JSON（如 `~/.config/platform/config.json` 或可执行文件同级目录）：

```json
{
  "port": 8899,
  "enabled_modules": ["audit_app"],
  "ai": {
    "provider": "openapi",
    "base_url": "...",
    "model": "...",
    "api_key_ref": "..."
  }
}
```

### 9.2 凭证处理

- `app_secret`、模型 `api_key` 属于敏感信息：默认仅本次请求使用，不写日志、不回显到前端；
- 确需持久化时，第一版可本地加密文件，后续接入系统 keyring；
- 上游 token 做短期内存缓存，过期自动刷新。

## 10. 安全与健壮性

- 服务只绑定 `127.0.0.1`，不开放局域网访问；
- 上游请求设置超时与重试上限，避免页面长时间挂起；
- 上游错误信息剥离内部堆栈/细节，前端只展示可读提示；
- 所有模块入参做服务端校验，不信任前端传来的字段类型；
- 日志中对 secret、token 做脱敏。

## 11. 现有代码对照与重构动作

| 现状 | 目标 |
|---|---|
| `api.rs` 集中放接口与飞书解析逻辑 | 拆到 `http/` 与 `modules/audit_app/`；通用响应进 `http/response.rs` |
| `main.rs` 路由仅 do_action / ping | 按第 6 节路由表装配模块、AI、配置路由 |
| 前端 `Modules` 硬编码模块 | 元数据由后端下发，前端保留渲染器映射 |
| 无统一错误类型 | 引入 `ModuleError` / `AiError`，统一转 HTTP 响应 |

### 需补充的 Cargo 依赖（按需）

- `async-trait`：异步 trait 定义；
- `uuid`：模块/请求标识；
- `keyring`（可选）：系统钥匙串存凭证；
- `sqlx`（可选，后期）：替换 JSON 文件存储。

## 7.5 凭证管理（系统配置）

- 左侧栏新增「系统配置」分组，下设「凭证管理」页（`js/credentials.js` + `css/credentials.css`），顶栏面包屑为「工作台 › 凭证管理」。
- 落盘只存 `{ id, name, appId, createdAt }`（`localStorage` 键 `platform.credentials.v1`），`id` 由 `crypto.randomUUID` 生成，是内部唯一标识。
- **真实 App Secret 永不落盘、永不显示**：只放在页面内存的 `credSecrets`（Map），刷新页面即清空。列表里密钥列固定显示 `********`，没有「显示明文」入口；内存里没有密钥时该行出现「填写密钥」，用 `prompt` 补填，同样只进内存。
- 每行可复制、删除（删除走 `confirm`，同时清掉内存中的密钥与授权）。
- 列表新增「用户身份」列：点 `👤 用户授权` 用这条凭证发起飞书 OAuth，授权完成后该行显示 `● 姓名` 和「退出」。uat 同样只存内存（`credAuth`，key 为凭证 id），刷新页面即失效。密钥不在内存时会先提示补填 App Secret。
- 读到旧数据里残留的明文 `appSecret` 时，加载时搬进内存并立刻从 `localStorage` 重写剥离。
- 复制写入剪贴板的是加密载荷：`{ "__platform_credential": 2, id, page, ts, alg, data }`。名称/AppID/AppSecret 用 Web Crypto 的 AES-GCM-256 加密后放在 `data`（`base64(iv).base64(密文)`），剪贴板里看不到任何凭证明文。
- 加解密密钥是首次使用时随机生成的 32 字节，存在 `localStorage` 的 `platform.credentials.key`，同浏览器所有页面共用；换浏览器或把内容发到别的机器上则解不开（会提示无法解密）。`crypto.subtle` 不可用（非安全上下文）时降级为 XOR-B64 混淆，同样不落明文。
- `id` 与 `page` 保持明文：前者用于「本机是否已有同一条凭证」，后者用于判断「是不是当前页面自己复制的」。
- 识别规则：`page` 与当前页 id 相同 → 视为「当前页面自己复制的」，不提示也不允许添加；`page` 不同且本机没有同 `id` 的记录 → 顶部弹出「检测到您有凭证可以添加」+「一键添加」。
- 触发时机：窗口 `focus`、`visibilitychange`、页面内 `paste`、以及停留在该页时每 3s 轮询；`navigator.clipboard.readText()` 无权限时静默失败，另提供「检测剪贴板」按钮供用户手动触发授权。
- 一键添加沿用来源页的 `id`，便于追溯同一条凭证；若同 id 已存在则只提示「该凭证已存在」。

## 7.6 身份选择（应用身份 / 用户身份）

应用审计与文件查看共用一套身份条（`js/identity.js` + `css/identity.css`），位于两个页面的凭证卡片顶部。**密钥只在「凭证管理」录入一次**：其他页面只传 `app_id`（不传 `app_secret`），后端按 AppID 从本机加密存储解密取密钥；同一 appId 的 token 走 `token_cache` 共用，改名、多条同 appId 凭证都不会重复换 token。没选过凭证时自动落到第一条。两种身份的区别只在于用哪个 token 调上游：

| 身份 | token 来源 | 适用 |
| --- | --- | --- |
| 应用身份 | `POST /open-apis/auth/v3/tenant_access_token/internal` 现场换取，仅内存 | 应用审计拉取企业应用列表；文件查看查应用被授权的资源 |
| 用户身份 | 飞书 OAuth 授权后换 `user_access_token`，仅内存 | 以本人身份读云盘 / 知识库 / 我的文档库 |

### 交互形态

- 页面不再有 AppID / AppSecret 输入框，也不再接受手工粘贴 uat，**也不再就地填密钥或发起授权**：身份条只剩「应用身份 / 用户身份」两个切换按钮 + 一条凭证下拉（内容来自「系统配置 → 凭证管理」）+ 一个状态点（绿＝当前身份已就绪，灰＝未就绪，点一下跳凭证管理）+ 一句「密钥 / 授权在凭证管理里设置」。密钥补填与用户授权统一在凭证管理页完成。
- 未选凭证或还没添加过凭证时，身份条改为提示「还没有凭证，先去凭证管理添加一条」+「＋ 新增凭证」，点按钮直接跳转凭证管理页。
- 查询时若密钥不在内存或凭证未授权，直接提示并跳到凭证管理页，不在本地弹输入框。
- 布局是「左切换、右内容」：左侧固定两个身份按钮，右侧放凭证下拉与就绪状态点，切身份即整块替换。
- 右侧紧跟一枚 token 胶囊：**应用身份自动显示 TAT**（用凭证换 `tenant_access_token`，后端按 `app_id` 缓存），**用户身份自动显示 UAT**（取自分页已授权会话）。两者都脱敏展示（前 10 位 + … + 末 4 位）并带剩余有效期，点一下复制完整值；未就绪时胶囊变成灰色入口「密钥未载入 · 去凭证管理填写」/「未授权 · 去凭证管理发起」。
- 查询 / 重置按钮单独一行右对齐（`.id-actions`），与身份区分离。
- 取值来源：AppID 直接读所选凭证对象，AppSecret 读内存 `credSecrets`（由凭证管理页的「填写密钥」写入，`platform-credentials-changed` 事件会通知身份条刷新状态点）；uat 来自凭证管理页完成的授权，跨页面由后端会话回查同步。

### 请求参数

- 应用身份：`{ identity: "app", app_id, app_secret }`
- 用户身份：`{ identity: "user", user_access_token }`
- `audit_app` 与 `file_view` 的 `meta.inputs` 都改为非必填，改由 `run` 内部按身份校验，缺字段时返回可读提示。

### 用户授权流程（`src/http/oauth.rs`）

1. `POST /api/auth/oauth/start`：body `{ app_id, app_secret }`，后端生成一次性 `state`（时间纳秒 + 自增序号），把凭证挂在内存里 30 分钟，拼出授权页 URL 返回：
   `{accounts_base}/open-apis/authen/v1/authorize?client_id=…&redirect_uri=…&state=…&scope=offline_access`
2. 前端 `window.open` 打开该 URL，用户扫码/登录确认授权。
3. 飞书跳回 **`http://127.0.0.1:8899/?code=&state=`**（默认 redirect_uri 就是平台根地址）。侧栏页面启动时 `main.js` 的 `handleOAuthCallback()` 识别 query 里的 code/state，带着它们 `POST /api/auth/oauth/exchange` 换 token；后端调 `authen/v2/oauth/token` 拿 `access_token` / `refresh_token`，再调 `authen/v1/user_info` 取姓名与 open_id，会话（含 refresh_token 与其过期时间）**加密落盘到 `.data/user_auth.json`**，页面显示「授权成功：某某」并在 1.6 秒后尝试关闭本窗口。
5. 兼容保留 `GET /api/auth/oauth/callback`（旧地址，返回 HTML 结果页，不含任何 token）。
6. 前端轮询 `GET /api/auth/oauth/result?state=`：`pending` / `ok`（带 uat、姓名、剩余有效期、`auto_refresh`）/ `none`。
7. `POST /api/auth/oauth/revoke` 可清掉某个 state / app_id 的会话，并同步把 `.data/user_auth.json` 里的记录删除。

可配置环境变量：`FEISHU_OPEN_BASE`（默认 `https://open.feishu.cn`）、`FEISHU_ACCOUNTS_BASE`（默认 `https://accounts.feishu.cn`）、`PLATFORM_REDIRECT_URI`（默认 `http://127.0.0.1:8899`）。**该回调地址必须登记在开放平台「安全设置 → 重定向 URL」白名单里，否则授权页会拒绝跳转。**

### 授权状态的跨页面同步与自动续期

授权会话（uat + refresh_token + 过期时间）AES-256-GCM 加密保存在 `.data/user_auth.json`，服务启动时 `restore_from_disk()` 装回内存，**重启服务、刷新页面都不需要重新授权**：

- 后台任务每 5 分钟调一次 `auto_refresh()`：剩余有效期不足 15 分钟的会话用 refresh_token 换新 uat（`grant_type=refresh_token`），成功后覆盖内存与磁盘，失败只记日志、不影响已有 token（2 小时内仍可用）。
- `GET /api/auth/oauth/session?app_id=…` 在返回前会检查剩余时间，不足 5 分钟就先续期再返回，所以任何页面取 uat 都是无感的。
- 没拿到 refresh_token（应用没开通 `offline_access` 权限）时，会话仍会保存，但只能用到 uat 过期，凭证页会在「用户身份」列标出是否自动续期。
- `POST /api/auth/oauth/persist` 把当前内存会话立即落盘（平滑升级用）。

- `GET /api/auth/oauth/session?app_id=…`：按凭证 App ID 取回最近一条未过期会话（含 `state` / 姓名 / 剩余有效期），没有则 `status: "none"`。
- `GET /api/auth/oauth/sessions`：当前进程内全部有效会话列表，凭证管理页用它恢复每行的「用户身份」列。
- 前端 `js/identity.js` 的 `idHydrate(scope)` 在身份条每次渲染后按当前凭证回查，命中就直接渲染成「● 姓名（约 N 分钟）+ 退出」；窗口重新获得焦点（`focus`）、页面重新可见（`visibilitychange`）、以及 `localStorage` 凭证变化（`storage`）时都会重新对齐。
- `js/credentials.js` 的 `credSyncSessions()` 在凭证页加载和重新聚焦时把后端会话回填到「用户身份」列；授权成功、退出授权时两个页面互相刷新。
- `POST /api/auth/oauth/revoke` 支持 `{ state }` 或 `{ app_id }`（后者清掉该应用的全部会话），刷新后拿不到 `state` 时也能退出。

### 凭证信息下方的高级筛选卡

应用审计与文件查看在身份卡下面各放一张**独立卡片**（`.filter-card`，白底+边框+圆角+轻阴影，与身份卡分开），所有条件与按钮**同一行**：左侧是「高级筛选」标签加条件控件，右侧是「🔍 查询 / 重置」；`flex-wrap: nowrap` 保证不换行，窗口过窄时卡片内部横向滚动而不是折行。

- 应用审计：状态（全部 / 已开启 / 已关闭）、关键词（应用名称或 AppID）、排序（默认 / 名称 A→Z / 已开启优先）。
- 文件查看：来源（全部 / 云盘 / 知识库 / 我的文档库）、关键词（名称、路径或知识库名）、排序（默认 / 名称 A→Z / 按来源）。
- 条件即时生效（`oninput` / `onchange` 直接重绘表格，只作用于已拉取的结果，不发新请求）；「查询」才向后端拉数据。
- 表格卡头部的「全部 / 已开启 / 已关闭」等胶囊改为只读统计，不再承担切换职责；原来表格右上角的搜索框已并入筛选卡关键词，避免两处入口。
- 名称排序用 `nameSortKey()`（`ui.js`）：英文/数字开头排在前面按字母序，中文排在后面按拼音，避免 ICU 把中文整体排在最前。

### 断点指纹

文件查看的断点按身份区分：应用身份用 `app:{app_id}:{TAT 哈希}`，用户身份用 `uat` 的哈希。指纹带上 token 哈希是有意为之——凭证换了应用或重新授权、TAT/UAT 更新后就是另一个身份，旧断点直接作废；同一 TAT（后端缓存到过期前 2 分钟）期间仍可续查。

## 12. 分阶段落地路线

**阶段一：MVP 骨架**
1. 目录重构，落地 `AppState`、注册表、统一响应；
2. 模块目录接口；
3. 应用审计模块跑通（换 token → 查应用 → 状态表格）；
4. AI 纯对话通道（OpenAI 兼容，SSE 流式）。

**阶段二：产品化**
1. 配置持久化、模块开通状态管理；
2. 凭证安全存储与脱敏；
3. 模块表单/结果通用渲染器完善；
4. 错误处理、超时、日志规范。

**阶段三：能力增强**
1. AI 知识增强：接入检索（本地索引或 ByteRAG），回答带出处；
2. 对话历史、反馈入口；
3. 新模块按 trait 持续扩充；
4. 打包发布为各平台单二进制，评估自动更新。

### 7.4.1 我的文档库（my_library）拉取

- 接口 `GET /open-apis/wiki/v2/spaces/my_library/nodes`，space_id 直接用 `my_library`（官方文档明确支持 My Document Library）。
- 分页 `page_size=50`；因权限过滤可能返回空列表但 `has_more=true`，因此以 `has_more` 决定是否继续翻页，不以 items 为空判断结束。
- `has_child=true` 的节点按 `parent_node_token` 继续下钻（个人库最多两层）；`obj_type` 为 `folder`/`catalog`（数字枚举 9/10）时只下钻不展示。
- `obj_type` 实际返回字符串（`doc`/`docx`/`sheet`/`bitable`/`mindnote`/`file`/`slides`/`folder`/`catalog`），解析时同时兼容数字枚举，避免类型判断丢失导致误当作文件。
- 该来源展示名统一为「我的文档库」，与飞书客户端一致；若拉取为空且无权限报错，提示卡会说明“个人库为空或 token 缺 wiki:wiki”。

### 7.4.2 接口频控（限速与重试）

- 云盘列表 `GET /open-apis/drive/v1/files` 官方限速 20 次/秒，代码按 10 次/秒（`DRIVE_INTERVAL_MS=100`）排队，留 50% 余量。
- 知识库节点 `GET /open-apis/wiki/v2/spaces/:space_id/nodes` 官方限速 100 次/分钟，代码按 100 次/分钟（`WIKI_INTERVAL_MS=600`）排队。
- 两个通道各自维护一个「下一个可用发送时刻」（`DRIVE_SLOT` / `WIKI_SLOT`），并发请求先预约时间槽再并行等待，不会互相阻塞。
- 命中限流（HTTP 429 或业务码 `99991400`）时最多重试 3 次：优先按响应头 `Retry-After` 退避，无该头则 800ms 指数退避；同时把该通道的槽位整体后移，避免其余请求继续撞墙。
- 触发次数通过原子计数 `THROTTLE_HITS` 汇总，写入提示卡（“本次查询触发飞书接口频控 N 次…”）。
- 不再设置整次查询时间预算，也**不再设单轮请求次数上限**：飞书频控按时间窗口（每秒 / 每分钟）重置，本地 `ratelimit` 全局槽已把速率压在 15 次/秒以内，累计请求数再多也只是耗时更长。仅保留结果条数上限 `MAX_FILES=5000`；前端请求不设超时（`timeout: 0`，不挂 AbortController）。查询按钮在查询中变为「⏹ 中止查询」，不再只是禁用。历史断点里由旧版 1000 次预算产生的提示在输出时被过滤掉，不再展示。

### 7.4.3 断点续查与中止

- 断点落在可执行文件同级新建的 `.platform_data/file_view_checkpoint.json`（debug 版同样落盘，否则进程重启无法续查），不受启动目录影响；该目录不可写时回退 `~/.platform/`。文件经 `secure_store` 加密，只存 uat 的指纹（`DefaultHasher` 16 位十六进制），不落 token 明文。
- 断点内容：`query_id`（查询 ID）、`created_at_ts` / `updated_at_ts`（unix 秒）、`stage`（drive / wiki / done）、`drive_queue`（每个待遍历目录的 `folder_token`、`page`、`page_token`）、`wiki_queue`（每个待遍历位置的 `space_id`、`parent_node_token`、`page`、`page_token`）、已收集的 `items`、`filtered` / `missing_owner` / `wiki_missing` / `requests` / `warnings` / `scopes`。
- 查询 ID：每次新查询（或断点失效后重扫）生成 `q{月日时分秒}-{4 位随机}`，写入断点并保存在进程静态 `ACTIVE_QUERY_ID`；续查沿用原 ID，输出里回传 `query_id`，前端在来源标签行显示「查询 q… · 缓存至 HH:MM」。
- 缓存期 2 小时（`CACHE_TTL_SECS=7200`）：每次保存刷新 `updated_at_ts`（滑动窗口）。`load_checkpoint` 读到超过 2 小时的断点会直接删除并按新查询处理；`progress` 与输出都返回 `cache_ttl_secs` / `cache_expires_at`，页面常驻一行提示「断点缓存 2 小时」，空态文案说明「期间关机或关闭页面，再次查询会接着剩余部分继续」。
- 抓取改为「一次一页」的单步推进：`drive_page`、`wiki_page` 只请求一页并回传 `has_more` 与 `next_page_token`，由 `run` 的循环更新队列游标。每抓完一页就把断点落盘（先写 `.tmp` 再 `rename`，原子替换），因此中断点即当前目录/节点的第几页与下一页 `page_token`。
- 恢复规则：指纹一致则读回断点继续（`resumed_files` 为开始时已有条数）；指纹不一致（换了 uat / TAT）、断点超出 2 小时缓存期或显式 `rescan=true` 就丢弃重来；`complete=true` 的结果直接复用，返回 `cached=true`，不再请求上游。
- 中止：`POST /api/modules/file_view/abort` 置 `CANCEL`、删除断点并清零进度；`run` 循环每步检查 `CANCEL` 后退出，返回 `aborted=true` 与空结果。`save_checkpoint` 在 `CANCEL` 置位时直接返回，避免把已清空的记录又写回去。前端「重置」也会调用该接口清断点。

- token 变更即失效：前端窗口聚焦 / 页面切换时强制回查一次身份（`idHydrate(scope, true)`、`idSyncToken(scope, true)`），一旦发现 uat 或 TAT 与上次不同，`idOnTokenChanged` 会先 `POST /api/modules/file_view/abort` 清掉后端断点，再由 `filesDropCache()` 清空界面上的旧结果并提示「查询身份已更新，已清空上次的缓存结果，请重新查询」。

### 7.4.4 实时进度

- `GET /api/modules/file_view/progress` 返回 `{ running, files, requests, query_id, cache_ttl_secs, cache_expires_at }`。
- 后端用原子计数：`PROGRESS_RUNNING`（查询进行中）、`PROGRESS_FILES`（已解析到的文件条数，云盘逐页累加、知识库逐节点累加）、`PROGRESS_REQUESTS`（已发出的上游请求数）。
- 前端查询期间每 800ms 轮询一次，按钮文字保持「查询」（仅禁用），列表空态与来源标签显示「已检索到 N 个文件（已请求 M 次）」；查询结束由 `finally` 重渲染，标签恢复为耗时与所有者信息。

## 7.7 模块：祝福卡片（blessing）

面向人文关怀场景，已纳入默认开通的模块（`enabled_modules` 含 `blessing`），在「模块广场 → 已开通模块」里以 🎁 卡片呈现。

### 四类场景

| 场景 | 触发时机与数据来源 | 收件人 |
|---|---|---|
| `onboard` 入职祝福 | 飞书「成员入职」事件（`contact.user.created_v3`）经长连接收到后，写入 `.platform_data/blessing_onboard_queue.json` 暂存，等人点「发送选中」 | 本人（按事件里的 open_id） |
| `birthday` 生日祝福 | 通讯录「出生日期」自定义字段（TEXT）。成员名单不能只取根部门：`find_by_department` 只返回该部门**直属**成员，必须「根部门 + 全部子部门」逐个拉（`GET /contact/v3/departments?parent_department_id=0&fetch_child=true&page_size=50` 拿到 1007 个部门，跳掉 `member_count=0` 的，32 路并发拉成员，去重后 560 人，首次约 20s，之后长期命中缓存（见下「通讯录名单缓存（按凭证）」）；`page_size` ≤ 50），字段值用批量接口 `GET /contact/v3/users/batch?user_ids=a&user_ids=b&user_id_type=open_id&department_id_type=open_department_id`（`user_ids` 必须重复传，一次 50 人，237 人约 5s），从 `data.items[].custom_attrs` 里按 id 取值，`value` 是对象形如 `{ "text": "2026-12-06" }`；没返回 `custom_attrs` 说明该人没填，直接忽略。MM-DD 等于今天 | 本人 |
| `festival` 节日祝福 | 无需「本人 / 上级」，发到选定的目标：人员、部门（展开为部门里每一个人）、机器人所在群组 | 人员按 `open_id`，群按 `chat_id` |

目标选择器（弹窗）的三个页签都带头像：人员取 `GET .../org/users` 返回的 `avatar`，群组取 `GET .../chats` 返回的 `avatar`（后端从 `user.avatar.avatar_72` / 应用或群的 `avatar` 字段取，均走 `https://s1-imfile.feishucdn.com/...`，无值或加载失败时退回名字首字的文字头像）；部门无头像字段，固定用文字头像（名字首字）。
| `anniversary` 入职周年 | 通讯录 `join_time` 同年同月同日、且工龄 ≥ `yearsMin` | 本人 |

数据来源说明：入职来自长连接事件（需在飞书开发者后台订阅「成员入职」事件）；生日与周年来自通讯录接口（`/contact/v3/users/find_by_department` 与 `/contact/v3/users/:id`，生日字段取决于企业「人员档案」是否维护、以及应用是否被授予对应权限）；节日目标由页面上的选择器决定，人员/部门来自通讯录，群组来自机器人已加入的群。

### 通讯录名单缓存（按凭证）

- 位置 `.platform_data/blessing_org_members_{app_id}.json`（AES-256-GCM，0600），每个凭证各自一份，结构 `{ts, appId, items}`。旧版单文件 `blessing_org_members.json` 只在首次读取时按 `appId` 匹配搬到新路径，之后不再写入，切换凭证互不覆盖。
- **不按时间过期**：只在收到「成员入职 `contact.user.created_v3` / 离职 `contact.user.deleted_v3`」事件时更新。`ws_relay` 带着事件所属的 `app_id` 调 `blessing::ingest_event(app_id, …)` → `request_refresh(app_id)` 记进待刷新集合，后台 `spawn_refresh_loop` 3 秒轮询、单次失败 60 秒退避，按凭证逐个重拉；重拉失败或拿到 0 人会还原旧缓存，页面不会突然变空。
- **统一入口**：所有需要人员名单的地方（AI 用量查询的成员选择器、祝福目标选择器、节日目标）都走 `GET /api/modules/blessing/org/users?app_id=…`，命中缓存约 0.06s；只有该凭证第一次没有缓存时才走「根部门 + 全部子部门」全量扫（562 人约 13s，609 人约 13s）。
- 状态查看：`GET /api/modules/blessing/org/meta?app_id=…` 返回该凭证缓存的更新时间与人数。

「今日待发」不再使用配置里写死的名册：入职只列事件队列、生日/周年只列通讯录里命中的人、节日只列选中的目标；三类都为空时会在列表里说明各自缺什么。

每类场景独立开关（`scenes[key].enabled`）、独立「同时通知直属上级」开关（`scenes[key].toLeader`）、入职场景另有 `scenes.onboard.overlay`（入职当天撞上生日/周年是否一起发，关掉就只发入职卡）、周年还有起始年数（`yearsMin`，默认 1；口径是「满 N 年及以上」，之后每年入职日都会发）。上级版本用单独模板，文案面向管理者。

### 配置与存储

- 位置：可执行文件同级 `.platform_data/blessing_config.json`（不可写回退 `~/.platform/`），debug 也落盘，因为这是用户配置而不是缓存；写入走 `.tmp` + `rename` 原子替换。
- 结构：`{ version, auto:{enabled,time,lastRun}, identity:{mode,credId,appId}, scenes:{...}, festival:{name,chatId,chatName,members}, roster:[{id,name,empNo,openId,joinDate,birthday,leader,leaderOpenId,dept}], templates:{场景:{self,leader}} }`。
- **配置里没有任何密钥**：`identity` 只记用哪条凭证，密钥仍只在凭证管理的加密存储里、内存中解密。
- 迁移：`load_config` 里 `migrate()` 把 v1 配置升级到 v2（补节日场景、成员工号 `empNo`、节日群信息与新版模板），只覆盖 `templates/scenes/roster/festival`，身份与自动发送设置不动。
- 首次使用（没有配置文件）时后端生成一份默认配置，成员的入职 / 生日 / 周年日期按「今天」生成，打开就有待发事件。页面不提供名册编辑界面，成员数据只存在配置里。

### 卡片 JSON 与所见即所得

- 单张卡片就是一个飞书消息卡片对象：`{ "config": {"wide_screen_mode": true}, "header": {"template": "blue", "title": {...}, "sub": {"tag":"plain_text","content":"DAY 1　{join_date} · {dept}"}}, "elements": [...] }`；`header.sub` 是标题下的副行。
- 默认模板 8 份存 `src/modules/blessing_templates.json`（`include_str!` 编进二进制）：标题 → 正文 → 两块灰底信息块（`column_set` + `background_style:"grey"`）→ 寄语 → 双按钮 → 落款 `note`；配色生日 `orange` / 入职 `blue` / 节日 `orange` / 周年 `purple`，`header` 支持 `bg`、`color` 自定义浅底同色系标题。
- 前端 `blessing.js` 自带渲染器 `blCardHtml`，把 JSON 直接画成卡片：`header`（含 `sub` 副行、8 种 template 配色）、`div`（lark_md）、`hr`、`note`、`action`、`image`、`fields`、`column_set`。
- 编辑器是「textarea + 语法高亮镜像层」：textarea 文字透明、`pre` 层按 key / string / number 着色，两层同字号同 padding、滚动同步；输入 220ms 防抖解析，合法就写入 `cfg.templates[场景][版本]` 并立即重绘预览；非法只标红提示，保留上一次有效预览。
- 变量：`{name}` `{leader}` `{join_date}` `{emp_no}` `{years}` `{date}` `{birthday}` `{company}` `{dept}` `{festival}` `{members}` `{chat_name}`；预览用「预览变量」网格（可直接编辑），发送时用该收件人真实数据替换——预览与实发同一套替换函数。

### 发送与历史

- 前端 `blToken()` 取发送凭证：应用身份用 `POST /api/auth/tenant_token`（密钥来自后端加密存储），用户身份用 `GET /api/auth/oauth/session?app_id=` 里已授权的 uat。
- `POST /api/modules/blessing/run`，body `{ tenant_access_token | user_access_token, messages: [{open_id|chat_id, name, scene, to, title, identity, appId, card}], dry_run? }`；有 `chat_id` 走 `receive_id_type=chat_id`，否则走 `open_id`；`msg_type=interactive`。每条结果（成功 / 失败 / 网络错误）都写一条历史，返回 `{total, sent, failed, items}`。
- 选群：`GET /api/modules/blessing/chats?app_id=` 用该凭证的密钥换 TAT 后调 `GET /open-apis/im/v1/chats?page_size=100`，只返回机器人已加入的群 `{chatId,name,members,description}`。
- 历史存 `.platform_data/blessing_history.json`，最多 200 条，字段 `{t, time, message_id, receive_id, scene, to, name, title, identity, appId, status(sent|failed|recalled), message, card}`；`GET /api/modules/blessing/history?days=7&limit=120` 返回 `{items, counts, days, path}`。
- 撤回：`POST /api/modules/blessing/recall` `{message_id, tenant_access_token|user_access_token}` → `DELETE {base}/open-apis/im/v1/messages/:message_id`，成功后把历史状态改成 `recalled`；页面**不做本地时限拦截**，按钮一直可点，能不能撤回以飞书接口返回为准。
- 页面「今日待发」按成员、场景列出当天事件（勾选 / 类型徽章 / 副标题 / 本人·上级版·群聊标签 / 预览），「发送选中」批量发送；底部「历史发送记录」表格列 `msg_id / 类型 / 收件人 / 卡片标题 / 发送时间 / 状态 / 凭证 / 操作`，支持查看卡片、随时撤回、失败重发，表头显示「近 N 天 M 条 · 送达率」。
- 自动发送：`auto.enabled=true` 且已到 `auto.time`、`auto.lastRun` 不是今天、且有待发事件时，页面打开 1.8s 后自动发送一次并写回 `lastRun`——限定「程序开着且页面在时」才发。

## 飞书长连接（WebSocket）与事件日志

### 后端直连（`src/ws_relay.rs`）

- **由 Rust 后端自己建立并持有连接**，不依赖外部进程；页面关掉、浏览器退出都不影响连接，只有进程退出或点「断开」才会断。
- 取地址：`POST {FEISHU_OPEN_BASE 或 https://open.feishu.cn}/callback/ws/endpoint`，header `locale: zh`，body `{"AppID":..,"AppSecret":..}`；成功返回 `data.URL`（wss，query 里带 `device_id`、`service_id`）与 `data.ClientConfig{PingInterval, ReconnectInterval, ...}`。
- 协议帧自行编解码 `pbbp2.Frame`（手写 protobuf，不引第三方 crate）：`1 SeqID` `2 LogID` `3 service` `4 method` `5 headers(key,value)` `6 payloadEncoding` `7 payloadType` `8 payload` `9 LogIDNew`。
  - `method=0` 控制帧（header `type=ping/pong`）：连上立即发一次 ping，之后每 `PingInterval` 秒一次；收到 pong 用其 `PingInterval` 覆盖心跳间隔。
  - `method=1` 数据帧（header `type=event`）：payload 是事件 JSON；`sum>1` 时按 `seq` 分片缓存、按 `message_id` 合并（10 秒窗口）。
  - 每个事件都**先回 ack 再落盘**：复制原帧的 seq/log/service/method/headers 并追加 `biz_rt`（实测收到的毫秒数），payload 为 `{"code":0}`。飞书要求 3 秒内回包，否则开放平台事件日志记「推送失败」并重推，所以 ack 走最短路径。
  - ack 之后才做业务：解析 JSON、落盘、入职入队全部扔进 `tokio::task::spawn_blocking`，接收循环不写文件、不跑业务，避免写到磁盘慢时把后续事件的 ack 拖过 3 秒。
  - 分片（`sum>1`）没凑齐时**先不 ack**（提前确认等于把事件丢了）；凑齐后合并、一次 ack。
  - 重推去重：按 `header.event_id` 保留最近 2000 条，飞书因未收到 ack 而重推的同一事件只处理一次，日志与入职队列不会出现重复条目。
- 断线按 `ReconnectInterval` 自动重连；取地址失败置 `failed` 并把错误信息带到前端。
- **每个应用只允许一条长连接**：连接表以 `appId` 为键，新的连接注册时同 AppID 的旧连接被顶掉并 `abort`；已处于 `connected` 的应用再次调用 `connect` 直接返回现状，不会打断正在收事件的那条。
- 前端 WebSocket 列只显示状态（`已连接 / 连接中 / 重连中 / 连接失败 / 未连接`），不再显示「已建立 N 条」——一个应用就只有一条。
- **在线条数取飞书侧真值**：`GET /open-apis/event/v1/connection`（Bearer tenant_access_token）返回 `data.online_instance_cnt`，即该应用当前所有客户端连上的长连接总数（10 次/秒限流、无需权限）。后端 `/api/ws/status` 每项带 `online`，本地缓存 5 秒（前端 3 秒轮询）。列里显示成 `已连接 · 在线 1`；`online > 1` 时变红，说明除了平台这条还有别的客户端在连同一应用。未连接的凭证也在 `items` 里（`state=idle`），这样「平台没连但飞书侧有 1 条」也能看出来。
- 接口：`POST /api/ws/connect`（`{appId, appSecret, name, credId}`，secret 只在内存传一次）、`POST /api/ws/disconnect`（`{appId}`）、`GET /api/ws/status`（`{total, items:[{appId,name,credId,state,count,attempt,message}]}`，`count` 恒为 0/1）。

### 事件落盘与日志检索

- 事件落到**程序同级 `.data/`**：`.data/ws-events-YYYY-MM-DD.jsonl`，一天一个文件，每行 `{t, time, appId, appName, credId, event, payload}`。
- `GET /api/logs/ws?app_id=&event=&from=&to=&limit=&offset=`，倒序分页，返回 `{total, items, dir, files}`；`GET /api/logs/ws/meta` 返回 `{apps, events, dir}` 给筛选下拉用。
- 前端 `frontend/js/logs.js`：单行筛选卡（应用 / 开始时间 / 结束时间 / event_key）+ 事件表（时间、应用、event_key、摘要），点行展开原始 JSON；模块广场里的「日志检索」（key `log`）默认开通。
- 三个列表（事件 / 报错 / 推送）统一按可视高度分页：`logFitLimit()` 用「视口剩余高度 − 表头 − 分页器」算每页条数（最少 8 行、行高 40px），`logPagerHtml()` 输出与文件查看一致的页码式分页器（‹ 1 2 3 … n › + 「1–10 / 共 N 条 · 第 x / y 页」），先带 `limit` 再分页，页内不出现纵向滚动条。
- 日志页整体布局：`.content.log-mode` 为 `display:flex` 纵向，`.log-page` / `.log-panel` 用 `flex:1 1 auto; min-height:0` 撑满内容区，只有列表区内部可滚。

## 凭证存储（加密落盘）

- 位置：程序同级 `.data/credentials.json`；加密密钥 `.data/.credkey`（32 字节随机，权限 0600）。两个文件权限都是 0600。
- 算法：AES-256-GCM，每条凭证独立随机 nonce；文件里每项只有 `{id, createdAt, nonce, ct}`，名称 / AppID / AppSecret 全在密文里，没有明文。

### tenant_access_token 缓存（`src/token_cache.rs`）

- 三级来源：内存 HashMap → 本地 `.data/token_cache.json`（0600，重启后直接复用）→ 现换。
- 刷新策略：离过期还剩 **不足 5 分钟**（或已过期）才换新的，换完同时写内存和本地；飞书 token 有效期 2 小时，正常一天只换几次。
- 凭证侧联动：新建凭证、改密钥时先 `invalidate(app_id)` 清掉旧 token，新建时再异步预热一次，页面第一次用不用等换 token。
- 所有取 token 的地方（祝福卡片、日志检索、`/api/auth/tenant_token`）都走这一个入口，不再各自现换。
- 长连接联动：服务启动时对已保存凭证自动 `connect` 恢复 WebSocket；新建 / 覆盖凭证、改密钥时也会重建连接，页面不会停在「0 条未连接」。

### 通讯录读取进度

- 后端在 `org_users` 里维护全局进度（`PG_ACTIVE / PG_STAGE / PG_DONE / PG_TOTAL / PG_USERS`），分两个阶段：`members`（逐个部门拉，`done/total` = 部门数，`users` = 已去重人数）、`birthday`（每 50 人一批读自定义字段，`done/total` = 批数，`users` = 已解析出日期的人数）。
- 页面轮询 `GET /api/modules/blessing/org/progress`（600ms），卡头「今日待发」后面的计数会变成 `97/304 · 251 人`，列表空态同时显示「正在读取通讯录：第 X/Y 个部门，已读到 N 人…」；读完自动停止轮询、恢复成「N 条」。
- 并发保护：`org_users` 用一把 `tokio::sync::Mutex` 串行化，两个请求同时进来时第二个等第一个跑完直接吃缓存（不是各拉一遍 40s+）。
- 后端启动后首次访问整表解密进内存；前端拿到的只有 `{id, name, appId, createdAt, hasSecret}`，**不再持有、也不再传明文密钥**。
- 接口：`GET /api/credentials`、`POST /api/credentials`（同名 AppID 覆盖旧的，未带新密钥时保留原密钥）、`PUT /api/credentials/:id/secret`、`DELETE /api/credentials/:id`（该 AppID 下已无带密钥的凭证时才断开长连接）、`GET /api/credentials/:id/reveal`（仅本机前端复制用，返回密钥或 token）。
- 密钥使用方：`/api/ws/connect`、`/api/auth/tenant_token`、`/api/auth/oauth/start` 在请求未带 `app_secret` 时，统一按 AppID 从内存表取。
- 迁移：老版本存在 localStorage 的凭证，首次打开页面时自动 `POST` 到后端（不含密钥）并清掉 localStorage。

### Token 类凭证（TAT / UAT）

除了「AppID + AppSecret」的应用凭证，凭证页还能直接录 `tenant_access_token` / `user_access_token`：

- 字段：凭证名称、App ID、类型（TAT / UAT）、Token、过期时间（可空）。不需要密钥；`kind` 取 `tat` / `uat`，与 `app` 区分。
- 存储：和密钥一样整体加密进 `.data/credentials.json`（`{kind, token, expireAt}` 在密文体里），页面上 token 只显示 `********`。
- 互不干扰：token 类凭证不覆盖同 AppID 的应用凭证，也不清 token 缓存；`secret_for` / `saved_brief` 只认带密钥的条目，所以不会被 `t-xxx` 挤掉。同一条 token 重复导入直接返回 `duplicate: true`，不再存第二份。
- 过期：`expireAt` 存毫秒，列表按当前时间显示 `有效至 MM-DD HH:mm` / `已过期 · MM-DD HH:mm` / `未设置`。
- 复制给别人：明文载荷 `{"__platform_token":1,"kind":"tat","name":"…","appId":"…","token":"…","expireAt":0}` 写进剪贴板，对方凭证页粘贴即可导入（token 本来就对外，没走加密）。
- 剪贴板识别：`credParse` 认三种输入——上面这种载荷、裸 token（`^[tu]-[A-Za-z0-9_-]{20,}$`，首字母定 TAT/UAT）、以及原有的加密凭证 JSON。识别到后顶部提示条可「一键添加」；裸 token 缺 AppID，会先填进表单让人补齐。表单右上角「从剪贴板填充」也能直接把剪贴板内容填进各字段。

### 授权管理（系统配置 · 内嵌飞书账号安全中心）

- 侧栏「系统配置」下新增「授权管理」，`openAuthz()` 把内容区整块换成 iframe，直接加载 `https://accounts.feishu.cn/accounts/security/page/apply_authorization`，就是飞书客户端「账号安全中心 › 应用授权管理」的网页版：能看到自己授权过的应用、也能解除授权。
- 地址栏 `?page=authz` 直达；`.content.authz-mode` 去掉内边距并锁滚动，iframe 撑满；其它页面入口（`switchSquare` / `openModule` / `openCredentials`）会移除该 class。
- 该页依赖浏览器里的飞书登录态（第三方 cookie）。没登录或第三方 cookie 被拦时 iframe 里是空白，右上角「新窗口打开」可跳系统浏览器打开同一页面。
- 飞书没有「查询用户已授权应用」「撤销应用授权」的开放 API，这个页只是官方页面内嵌，不是我们自己的实现。

## 本地数据加密

`src/secure_store.rs` 提供统一的本地存储加解密：AES-256-GCM，密文包格式 `{"v":"enc1","nonce":"…","ct":"…"}`，文件权限 0600，密钥复用 `.data/.credkey`（首次自动生成）。

- 已加密：`blessing_config.json`、`blessing_templates.json`、`blessing_history.json`、`blessing_onboard_queue.json`、`blessing_birthdays.json`、`blessing_org_members.json`（均在 `.platform_data/`）、`token_cache.json`（在 `.data/`）。
- 读兼容历史明文，写入一律加密；启动时对上述文件各做一次就地迁移（`migrate_file`），已加密的跳过。
- `.data/ws-events-YYYY-MM-DD.jsonl` 事件日志按行加密（每行一个密文包，旧明文行仍可读）；`file_view_checkpoint.json` 断点同样走该层。
- `credentials.json` 自带加密结构，不经过该层。
- 密钥在 `.data/.credkey`，丢失后历史密文不可恢复，重装/迁移前建议先备份。

## 刷新策略：人员增减事件驱动

通讯录（成员名单 + 出生日期）不再按固定 TTL 定时全量重拉，改为**人员有增有减时才刷新**：

- `ws_relay` 收到事件 → `blessing::ingest_event`：
  - `contact.user.created_v3`（入职）：进待发队列 + 置位 `REQ_REFRESH`；
  - `contact.user.deleted_v3` / `employee.resigned`（离职）：只置位 `REQ_REFRESH`，不进队列；
  - 两份数据（生日名单、入职周年）共用同一份成员缓存，一次刷新同时生效；
- 后台 `spawn_refresh_loop` 每 3 秒看一眼开关，置位就清掉成员缓存、全量重拉一次（含生日补齐），日志 `[refresh]`；失败 60 秒后重试；
- **部门缓存单独驱动**：`contact.department.created_v3` / `deleted_v3` / `updated_v3` 只置位 `REQ_DEPT`，循环里单独调 `sync_departments` 重拉部门树（不碰成员名单）；部门批量调整时常连发多次事件，60 秒内合并成一次。人员入职 / 离职**不**刷新部门缓存；
- WS 断线重连成功时补刷一次，避免断线期间漏掉的入职事件；首次连接不刷，直接读本地缓存；
- 缓存只按 `appId` 校验，不再随时间失效，页面请求不会触发全量拉取（只有缓存为空时才会现场拉）；
- 入职待发队列仍是实时事件写入，不经过刷新链路。

## 节日祝福的目标选择

目标选择器四个页签，全部支持多选（勾选式）：

- **人员**：直接用成员名单缓存（与生日、入职周年同一份 `blessing_org_members.json`），不额外请求通讯录；
- 节日祝福是群发口径，没有「本人 / 直属上级」之分，页面不显示该切换；
- **部门**：来自 `contact/v3/departments`（`parent_department_id=0` + `fetch_child=true` 全量 1007 个，缓存到 `blessing_depts.json`，仅在部门新建 / 删除 / 信息变化时刷新），选择器里按 `parentId` 组装成**可逐级展开的树**（▸/▾ 三角点击展开，根节点「全公司」，自动隐藏人 0 且无下级的空部门）；选中某部门时，成员 = 该部门**及其所有下级部门**成员，从成员名单缓存按 `deptIds` 过滤（`GET /api/modules/blessing/org/dept/members`），不再走全公司列表。`deptIds` 由拉取成员时**所用的部门 id** 决定（飞书返回的 `department_ids` 对部分成员只给 `"0"`，不可靠），同一个人出现在多个部门时合并归属；
- **群组**：机器人所在的群（`im/v1/chats`），按群发；
- **用户组**：用户组列表缓存在 `blessing_user_groups.json`（加密），页面直接读缓存（首次约 1.2s 拉取并落盘，之后约 10ms）；只有入职 / 离职刷新通讯录时才重新拉取（`sync_user_groups`）。成员按需展开 `GET /api/modules/blessing/user_group/members`（`contact/v3/user_groups/:id/members`）。

人员 / 部门两类会重叠，生成待发条目时按 `openId` 去重，同一个人只发一条；配置保存在 `festival.targets = { persons, depts, chats, groups }`。

部门成员为空时仍保留一行并标注「部门 · 没有可见成员」，不会静默消失；发送前若全部目标都展开不出成员则直接拦下提示，不发空请求。

**部门与用户组在「今日待发」里都是整组占一行**（选择器里也只列部门 / 用户组本身，不铺开成员）；点发送时才把 `memberList` 展开成每人一条卡片逐条发送，失败统计也按人粒度。

## 开放平台报错日志（日志检索 · 报错日志）

所有对 `open.feishu.cn` 的调用都经过 `api_log::send`（内部记录 method / url / 请求体 / 状态码 / 响应体），**只落盘 HTTP 非 200 或响应 `code` 非 0 的调用**，成功的一律不记。目前接入 11 处：通讯录（api_get / users·batch）、凭证换 token、群列表、发送消息、撤回、应用审计、文件预览、用户授权（换 uat / 读 user_info）。

- 数据：`.data/api-errors.jsonl`，逐行 AES-GCM 加密，文件权限 0600，最多保留 1000 条；一行误写成整文件加密会套两层，写文件必须用 `fs::write` 而不是 `secure_store::write_text`。
- 脱敏：URL 里 `tenant_access_token` / `user_access_token` / `access_token` / `app_secret` 打码；请求体里键名带 secret / token 的值打码。
- 接口：`GET /api/logs/api_errors?q=&limit=&offset=`，返回 `items / total / dir`，`q` 在接口路径、错误信息、请求体、响应体里做不区分大小写的包含匹配。
- 页面：日志检索顶部三个页签「事件日志 / 报错日志（数量标红）/ 推送日志」，报错行显示时间、来源模块、方法与接口、`状态 · code`、错误信息，点开可看请求 URL、请求体、响应体；`?page=logs&tab=err` 可直接打开。

## 内容分发（事件 HTTP 推送）

长连接收到的飞书事件，除了落事件日志、进祝福卡片队列，还可以按规则再 HTTP POST 一份到用户自己的地址（`src/push.rs`）。

- 入口：凭证管理列表里每条应用凭证的「内容分发」按钮，弹层内选事件、填地址、点添加；规则可停用 / 删除。
- 内置事件：`contact.user.created_v3`（新员工入职）、`contact.user.deleted_v3`、`contact.user.updated_v3`、`contact.department.created_v3`、`contact.department.deleted_v3`、`im.message.receive_v1`；接口也接受其它 event_key。
- 触发：`ws_relay` 解析事件后调用 `push::dispatch(app_id, event_key, &event)`，命中启用规则时每规则起一个 `tokio::spawn`，8 秒超时，不阻塞接包线程（`spawn_blocking` 里不能用 await，所以必须再 spawn）。
- 请求：`POST` 原始飞书事件体，Content-Type `application/json`，额外带 `X-Feishu-Event` / `X-Event-Id` / `X-App-Id` 三个头。
- 数据：规则 `.data/ws_push.json`（加密，0600，内存一份）；日志 `.data/push-logs.jsonl`（逐行密文，0600，最多 1000 条，成功失败都记，含请求体与响应体，各截 4000 字）。
- 接口：`GET /api/push/rules?appId=`（返回 items / events / dir）、`POST /api/push/rules`（`{appId,eventKey,url,enabled?,id?}`，id 空即新增）、`DELETE /api/push/rules/{id}`、`POST /api/push/rules/{id}/toggle`（`{enabled}`）、`GET /api/logs/push?q=&limit=&offset=`。
- 页面：日志检索第三个页签「推送日志」，行显示时间、事件、推送地址、`HTTP 状态`、耗时，点开看失败原因、请求体、响应体；`?page=logs&tab=push` 直达。

## 工具页（侧栏「工具」）

`?page=tools`（子页 `&tab=mcp|miaoda|hana|proxy|test`），`frontend/js/tools.js` + `src/tools.rs` + `src/mcp_proxy.rs`。侧栏放在工作台分组（模块广场、日志检索之后）。

**MCP 连接测试**（`POST /api/tools/mcp/probe`，body `{url, headers}`）：向 streamable HTTP 端点发一次 JSON-RPC `initialize`（`protocolVersion=2025-06-18`，clientInfo `feiying-platform`），`Accept: application/json, text/event-stream`；响应为 SSE 时逐行取 `data:` 里的 JSON。成功后返回 `server.name/version`、`protocolVersion`、`mcp-session-id`、耗时与传输类型，页面显示「握手成功 + 服务/协议/耗时/传输/会话」；失败返回 `ok:false` 与原因（超时、HTTP 状态、非 JSON-RPC、JSON-RPC error），并附截断的原始响应。只验连通性，不做 `tools/list` 或调用。

**妙搭数据库连接**（`GET/POST /api/tools/miaoda/conns`、`DELETE /api/tools/miaoda/conns/{id}`）：字段 `kind(mysql|postgres)/name/host/port/db/user/password/note`，整文件加密保存；表单可粘贴整串连接地址（`postgresql://user:pass@host:5432/db`、`mysql://...`、`jdbc:` 前缀或裸 `host:5432/db`）自动解析出各字段，切换类型时端口在 3306/5432 之间跟随。

**测试连接**（`POST /api/tools/miaoda/test`，body `{id?, kind, host, port, db, user, password?}`）：真实握手 + 查版本。PostgreSQL 走 `tokio-postgres` + rustls TLS（`sslmode=require`，`select version()`），MySQL 走 `mysql_async`（`SELECT VERSION()`），整体 10 秒超时。表单上的「测试连接」用当前填写的值（不必先保存），列表行上的「测试」传 `id`，密码由后端从已存配置补齐。成功返回 `{ok, ms, version}`，失败 `{ok:false, ms, error}`（连接被拒/超时/认证失败/TLS 证书不受信都转成中文提示）。妙搭的 PG 网关强制 SSL，明文握手会被拒（`invalid value for parameter "ssl": "required"`），所以 PG 侧固定先发 SSLRequest 再走 TLS，根证书取自系统钥匙串。。整文件 `.data/miaoda_conns.json` 加密落盘（0600），列表只回 `hasPassword`，密码不出现在页面上；编辑时密码留空表示不改动。前端三列表单，列表行支持编辑 / 删除。

**SAP HANA 租户数据库**（`src/tools.rs`，`hdbconnect` 驱动）：表单字段 `name/host/port(默认 30015)/user/password/tls(off|insecure)/note`，配置整文件加密存 `.data/hana_conns.json`（0600），列表只回 `hasPassword`，编辑时密码留空表示不改动。接口：`GET/POST /api/tools/hana/conns`、`DELETE /api/tools/hana/conns/{id}`；`POST /api/tools/hana/test`（握手 + `SELECT VERSION FROM M_DATABASE`，失败兜底 `DUMMY`，再读 `CURRENT_SCHEMA` 与 `SYS.SCHEMAS` 模式列表）；`POST /api/tools/hana/tables`（`SYS.TABLES` + `SYS.VIEWS` 合并去重排序）；`POST /api/tools/hana/columns`（`SYS.TABLE_COLUMNS`，空结果回退 `SYS.VIEW_COLUMNS`）；`POST /api/tools/hana/query`（只读：只放行 `SELECT / WITH / EXPLAIN`，多语句拦截，行数默认 200、上限 1000，超出标记截断）。驱动是同步实现，包在 `spawn_blocking` + 超时里跑（连接/元数据 15–20 秒，查询 30 秒）；请求表单值优先，缺的字段（尤其密码）按 `id` 从已存配置补齐；认证失败、连接被拒、超时、DNS 解析、TLS 握手都翻成中文提示。前端：模式（Schema）下拉 + 表名筛选 + 左侧表/视图列表 + 右侧字段 chips 与结果表格 + SQL 输入框；点表自动跑 `SELECT TOP 100 * FROM "SCHEMA"."TABLE"`。

**MCP 转发**（`src/mcp_proxy.rs`）：平台自己当一个 MCP 网关，对外暴露 `http://127.0.0.1:8899/api/mcp`，把客户端的 JSON-RPC 原样转发给一个上游 MCP 服务。

- 配置 `GET/POST /api/tools/mcp/proxy`：`{enabled, upstream, headers}`，整文件 `.data/mcp_proxy.json` 加密落盘（0600）。`headers` 用来给上游带鉴权（如 `Authorization: Bearer xxx`、租户头），客户端不用各自保存凭据。
- 转发端点 `POST/GET/DELETE /api/mcp`：POST 转发 JSON-RPC（initialize / tools/list / tools/call…），GET 转发 SSE 通道，DELETE 转发会话终止。透传 `Mcp-Session-Id`、`Mcp-Protocol-Version`、`Accept`、`Content-Type`，把上游的 `Mcp-Session-Id` 写回响应头，所以多轮会话在客户端侧照常工作。上游响应（含 SSE 的 `text/event-stream`）按原状态码、内容类型、字节流回传；超时 60 秒。
- 失败语义：未启用 → 503 + JSON-RPC error `-32000`；上游连不上/超时 → 502 + `-32001`（带具体原因），客户端能直接看到，不是静默失败。
- 转发日志 `GET /api/tools/mcp/proxy/logs`（`q/limit/offset`）：`.data/mcp_proxy_logs.jsonl` 逐行密文，最多 200 条，记录时间、method、HTTP 状态、耗时、上游、错误、请求/响应（各截 3000 字）。页面「最近转发」按时间倒序列出，点一行展开请求与响应原文。

**测试 MCP**（`src/test_mcp.rs`）：给协作方临时造一个能直接调用的 MCP，验证客户端链路用。

- 创建 `POST /api/tools/mcp/test`：`{name, tools[], hours}`，`tools` 从 echo（回显）/ add（两数相加）/ now（当前时间）里选，`hours` 0 表示永久，默认 24 小时。**创建响应直接带 `script`**：一段三段 curl（initialize / tools/list / tools/call）的 bash，粘到终端即可跑出结果，页面创建后立即展示并可一键复制。
- 列表 `GET /api/tools/mcp/test`、删除 `DELETE /api/tools/mcp/test/{id}`、脚本 `GET /api/tools/mcp/test/{id}/script`（返回拼好的 bash）。
- MCP 端点 `POST /api/mcp/test/{id}`：实现 `initialize` / `tools/list` / `tools/call` / `ping`，notification 返回 202。鉴权用 `Authorization: Bearer <token>` 或 `?token=`，token 为 32 位随机串；实例过期或删除后一律 401。
- 总开关 `POST /api/tools/mcp/test/enable`：`{enabled}`。**默认关闭**，关闭状态下 `POST /api/mcp/test/{id}` 一律 403（`-32001`「测试 MCP 未开启」），实例、token、调用次数都保留，只是不对外服务；在工具页勾「开启测试 MCP」才放行，点「创建」也会自动置为开启。开关状态随 `.data/test_mcps.json` 的 `enabled` 字段持久化，重启保持。
- 每个实例记调用次数与最后调用时间；列表页只保留名称、启用工具、剩余有效期和「复制脚本 / 删除」，地址与 token 不再铺在页面上（都收在脚本里）。配置存 `.data/test_mcps.json`（加密 0600）。
- 对外访问：测试 MCP 与主服务**共用同一个端口**，默认监听 `0.0.0.0:8899`（`PLATFORM_HOST` / `PLATFORM_PORT` 可改，只想本机时设 `PLATFORM_HOST=127.0.0.1`），路由仍是 `/api/mcp/test/{id}`，不再单独监听 8900。由于默认就绑所有网卡，平台其余接口（含凭证页）对同网段可见，只在受控内网使用。地址里的 IP 取本机局域网地址（UDP connect 探测，失败回退 127.0.0.1）。

## 发送 / 撤回的 token

页面在前端留一份 token（`BL_TK`，按 `appId` 记，30 分钟内复用），发送和撤回都不再每次去换；换失败时区分两种情况——请求没回来提示「本地服务未响应」，业务失败直接显示后端原因（缺 secret、凭证失效等）。撤回走 `DELETE /open-apis/im/v1/messages/{msg_id}`，飞书只允许发消息的应用在 2 分钟内撤回，超时/非本应用发的会带具体原因返回（并进报错日志）。页面不再按 2 分钟倒计时或置灰，点撤回就直接请求，失败按后端原因提示。

## 地址栏标识（祝福卡片）

地址栏始终反映当前视图：`?page=blessing&scene=onboard|birthday|festival|anniversary`，上级视角追加 `&target=leader`。切换场景页签、切换本人 / 上级都即时改写（`history.replaceState`，不新增历史）；打开页面时读 `scene` / `target` 参数直接回到对应场景，渲染完成后统一规范一次地址。

## 数据更新节律（页面展示）

`GET /api/modules/blessing/org/meta` 返回各缓存最后一次写入的 `ts` 与 `nextAt`（`ts + TTL`），页面在「今日待发」卡片下方固定展示一行节律文案，每 20 秒按当前时间重算倒计时：

- 生日 / 入职周年：`上次 16:05 更新 · 入职 / 离职时刷新`（刷新进行中会追加「正在刷新…」）
- 入职：`实时 · 事件推送`
- 节日 / 入职周年：`即时生效 · 按当天日期筛选`

## AI 用量查询（模块 `ai_usage`）

模块广场卡片「AI 用量查询 / AI Usage」（分类「数据分析」、icon `chart`、purple 底），默认已开通。页面 `?page=usage&tab=`（`usage` → `ai_usage`），前端 `frontend/js/ai-usage.js`，后端 `src/modules/ai_usage.rs`，一个模块承载两个模式：

| 模式 | 上游 | 数据时效 |
| --- | --- | --- |
| 用量统计（tab=detail） | `POST https://open.feishu.cn/open-apis/admin/v1/ai_usage_detail/query` | T-1 |
| 用量日志（tab=log） | `POST https://open.feishu.cn/open-apis/admin/v1/ai_usage_log/query` | 准实时 |

`POST /api/modules/ai_usage/run`，输入：`app_id`（凭证，密钥由 `credentials::secret_for` 从凭证存储取）、`action`（detail|log）、`subject_type`（1 成员 / 2 部门 / 3 应用）、`entity_type`（成员 1 user_id / 2 open_id / 4 union_id；部门 1；应用 5 企业应用 / 6 aily 工作流 / 7 aPaaS / 8 aily 智能体 / 10 飞书项目 / 13 CodeM 沙箱）、`entity_ids`（数组或逗号分隔字符串，≤100 个，部门 ≤1）、`date_start` / `date_end`（`YYYY-MM-DD` 按本地时区取 00:00:00 / 23:59:59，也接受 Unix 秒）、`page_size`（≤100）、`page_token`、可选 `feature_key`（1~8 额度类型）、`usage_type`（1 企业付费 / 2 试用免费）。

- 身份：只接受 tenant_access_token（`token_cache::tenant_token`），用户身份会被上游拒成 `user access token not support`。
- 请求形态：`page_size` / `page_token` / `user_id_type`（跟随 entity_type）/ `department_id_type`（部门维度；`entity_ids=0` 自动切成 `department_id`）走 query string，其余走 JSON body；日志模式必带 `locale=zh-CN`。
- 校验：`entity_type` 必须落在 `subject_type` 允许范围内；日志接口没有部门维度（`subject_type=2` 直接拦下）。
- 返回：`{mode, data:{items, has_more, page_token}, elapsed_ms, request}`，前端按 `entity_type`（1 部门 / 2 成员 / 4 用户组 / 5~13 各类应用）与 `feature_key` 映射表转中文标签。
- 错误提示收敛：上游 `99991672 / 99991679 / 99991664` 提炼成「应用缺少权限 admin:ai_usage_detail:read，请在开放平台给该应用申请后发布版本（code …）」，不再把整段带链接的 msg 甩到页面上；完整响应仍进 `api-errors.jsonl`。`99991663 / 99991668` 提示应用身份校验失败。
- 页面：筛选卡一行（凭证 / 维度 / ID 类型 / 主体选择 + 查询 / 重置，字段间距 22px，不带左侧标签），日期范围与额度、用量类型三个下拉收在表格卡右上方；成员 + `open_id` 时主体是通讯录选择器（数据复用祝福模块 `/api/modules/blessing/org/users` 的成员缓存，可多选、搜索姓名 / open_id、选中显示姓名 chip），选不到人时可在面板里切「直接粘贴 open_id」；面板用 `position: fixed` 跟随选择框，因为筛选卡 `overflow-x: auto` 会裁剪绝对定位浮层；表格统计 7 列（主体 / AI 通用额度 / 智能纪要 / 飞书 aily / CodeM 专用 / 团队订阅席位 / 团队订阅共享），日志 6 列（时间 / 主体 / 额度类型 / 用量类型 / 消耗 / 备注）；页脚「第 N 页 · 本页 X 条 · 耗时」+ 上一页/下一页（`has_more` + `page_token` 栈，1 QPS 逐页翻）。切换模式时重置日期（统计默认昨天，日志默认今天）。
- 单测：日期字符串按本地零点换算、Unix 秒透传、`entity_type`/`subject_type` 组合校验（含日志不支持部门）。

## 模块：飞书灯控（模块 `light`）

模块广场卡片「飞书灯控 / Feishu Light Control」（分类「运维告警」、icon `bolt`、orange 底），默认已开通。页面 `?page=light`，前端 `frontend/js/light.js` + `frontend/css/light.css`，后端 `src/modules/light.rs`。

支持多台设备：一台设备 = 一套「名称 + 串口服务器地址 + 端口 + 超时 + 自动熄灭」，可随时增删改，指令与飞书触发都按设备下发。

链路：页面按钮或飞书群关键词 → `light::send_action(device_id, action)` → 该设备的常连接（连接池）→ USR-K6（TCP Server）→ TTL↔RS485 转接板 → YX02S 声光报警器。程序只做 Client，设备侧不需要改参数；要搬到云端时把 K6 改成 TCP Client 主动出站即可，业务代码不动。

**连接模型（v1.2 起）**：每台设备最多一条常连接，存在进程内连接池 `type SharedConn = Arc<Mutex<LiveConn>>`（`LiveConn{read,write,addr,since}`，`HashMap<device_id, SharedConn>`，`OnceLock` 初始化）。

- 新建连接 `connect_device`：已连返回 `already:true`，不会重复建；上层页面按钮走 `POST /device/connect`。
- 断开连接 `disconnect_device`：从池里摘掉后 `AsyncWriteExt::shutdown` 发 FIN；未连接返回「当前未连接」。
- 删除设备：**必须先断开**。`light_device_delete` 先查 `is_connected`，还连着就直接拒绝，配置不动。
- 单发 `send_action`：先 `ensure_connected`（没连自动建连并保持），再 `write_frame`。
- 批量 `send_batch(device_ids, action)`：`device_ids` 为空即全部设备；`tokio::task::JoinSet` 并发下发，返回 `{ok,total,ok_count,fail_count,items[]}`，每项含 `device_id/device/ok/frame/ms/reply|error`。
- 断链自愈：`write_frame` 写失败会摘掉连接、重连并重试一次；仍失败才记 `ok:false` 日志。

帧格式：`7E FF LEN CMD [FB] 参数… CHK_H CHK_L EF`。`LEN` = 地址 + 长度字节 + 命令 + 反馈 + 参数 的字节数（不含 `7E`/`EF` 与校验）；`CHK = 0x10000 - 上述字节之和`，高字节在前；`FB`（反馈字节）= 0，即设备不回应答、播放完有上报；组合播放 `0x21/0x22` 没有反馈字节，`LEN` 随段数变化。

**指令表（说明书 V1.3 全量，共 37 条）**，分五组渲染：

| 组 | 指令（CMD / 参数） |
| --- | --- |
| 灯光 | 爆闪 `C2 03`、慢闪 `C2 04`、常亮 `C2 05`、熄灭 `C2 06` |
| 播放 | 继续 `0D`、暂停 `0E`、停止 `16`、上一首 `02`、下一首 `01`、随机 `18`、全部循环开/关 `11 01/00`、单曲循环开/关 `19 00/01`、选中 FLASH `09 04`、复位 `0C` |
| 指定内容 | 文件夹曲目 `0F 文件夹 曲目`、文件夹曲目循环 `10 …`、指定曲目 `03 DH DL`（1–3000）、指定曲目循环 `08 00 曲目`、指定文件夹循环 `17 00 文件夹`、插播 `25 ADVERT文件夹 曲目`（1–9）、组合播放 `21`/`22`（多段「文件夹 曲目」，最多 30 段） |
| 设置 | 音量 + `04`、音量 − `05`、设定音量 `06 00 0-30`、设定波特率 `0B 00 代号`（1=9600 2=19200 3=38400 4=57600 5=115200 6=256000 7=35250 9=4800）、设定地址 `C0 00 1-247` |
| 查询 | 声光状态 `70`、在线设备 `3F`、播放状态 `42`、当前音量 `43`、文件总数 `49`、当前曲目 `4D`、文件夹曲目数 `4E`、文件夹总数 `4F`、软件版本 `FE` |

参数校验和组帧都在后端：`ActionSpec.shape`（`None`/`OneByte`/`Byte16`/`FolderTrack`/`Pairs`）决定参数怎么落进帧，`ParamSpec` 的 `min/max/default` 同时给前端渲染输入框、给后端做校验，越界直接返回「音量 要在 0-30 之间」这类提示。`/config` 的 `actions[]` 带 `key/name/group/desc/cmd/params`，前端按组合渲染，带参数的指令内联输入框，波特率用下拉。

查询回包解析（`parse_reply`）：先看帧类型 —— `0x41` 应答、`0x40` 错误（忙/接收错误/校验错/超范围/未找到文件/规则不符）、`0x3E` 曲目播放结束；否则按命令解析：`42` 停止/播放/暂停、`43` 音量、`49` 文件数、`4D` 当前曲目、`4E/4F` 文件夹数、`70` 播报曲目 + 灯态（随播放/一直 × 爆闪/慢闪/常亮/关闭）、`FE` 原样回显。设备会主动上报 `0x3E`，所以读取时先收集若干帧、优先取命令字匹配的那一帧，避免把上一条的通知当成结果。

| 接口 | 说明 |
| --- | --- |
| `GET /api/modules/light/config` | 返回 `{config:{devices[], base_sync, region_sync, reconnect}, connected, actions[]}`；每台设备带 `connected` 与建连时间 `since` |
| `POST /api/modules/light/config` | 只改全局设置：`base_sync`、`region_sync`、`reconnect` |
| `POST /api/modules/light/device` | 新增或修改设备：带 `id` 是改，不带是新增；字段 `name`、`host`、`port`、`timeout_ms`、`auto_off_secs` |
| `POST /api/modules/light/device/connect` | 新建连接：`{id}`；已连返回 `already:true` |
| `POST /api/modules/light/device/disconnect` | 断开连接：`{id}`；未连接返回失败 |
| `POST /api/modules/light/device/delete` | 删设备：`{id}`；**已连接时拒绝**，需先断开；指令记录保留 |
| `POST /api/modules/light/cmd` | 单发：`{device_id, action, params?}`，`params` 是数组（按定义顺序）或对象（按 key）；组合播放传 `pairs: "01-02,02-03"` |
| `POST /api/modules/light/batch` | 批量下发：`{action, device_ids[]}`，只允许无参数指令 |
| `POST /api/modules/light/probe` | 一次性探测：`{id}` 测已存设备，或直接给 `host`/`port`/`timeout_ms` 测表单里未保存的地址（探完即断，不影响常连接） |
| `POST /api/modules/light/scan` | 扫描局域网找设备：`{subnet?, port?, timeout_ms?}`，返回 `{subnet, port, scanned, ms, items:[{host,port,ms,mac,known_id}]}`；`mac` 取自系统 ARP 表（取不到是空串），`known_id` 非空表示该地址已在清单里 |
| `GET /api/modules/light/logs?limit=&device_id=` | 下发记录，倒序，可按设备过滤 |
| `POST /api/modules/light/enable` | 开通模块 |

数据落在 `<exe 同级>/.platform_data/`：`light_config.json`（`devices` 数组 + 全局开关，每台设备字段 `id/name/host/port/timeout_ms/auto_off_secs/mac`，`mac` 可为空）、`light_log.jsonl`（每次下发一行，含 `device_id`、`device`、`addr`、`frame`、`ms`、`reply`，失败也记）。旧版单设备扁平配置（顶层 `host`/`port`）在读到时自动折成一条设备并立即回写，设备 id 保持稳定。连接池只在内存里，进程重启即全部断开。

校验：名称非空且 ≤40 字；地址非空、不含空格；端口 1–65535；超时 200–15000ms；自动熄灭 ≤3600s（0 表示不自动）。删除只删设备，历史记录留着。

飞书触发：`ws_relay::append_event` 在 `im.message.receive_v1` 事件里调 `light::on_message`。要求 `feishu_enabled=true` 且群 `chat_id` 在 `allow_chats` 白名单（留空表示不限群）。**界面上「群内触发」开关与白名单输入框已按需求移除**（v4.03），后端能力与配置字段保留不动，`feishu_enabled` 当前为 `false`，即实际不会触发；要启用只能直接改 `light_config.json` 或调 `POST /api/modules/light/config`。关键词映射：常亮/开灯/报警/亮灯 → on，爆闪/紧急 → flash，慢闪/提醒 → slow，熄灭/关灯/解除/取消报警 → off，停止播放/停播 → stop，暂停 → pause，继续播放/恢复播放 → play，下一首/下一个 → next，上一首/上一个 → prev。消息里带某台设备的名称就发给它，否则发给列表第一台。按 `message_id` 去重（容量 1000），避免长连接重推重复下发。设备自己的 `auto_off_secs > 0` 时下发后延时补一帧熄灭（同样复用常连接）。

排障顺序：页面「测试」→ 看下发记录里的帧字节 → K6 串口参数是否为 `9600 / 8N1 / NO` → TTL↔485 转接板是否单独供电并共地 → YX02S 的 A/B 是否接反。设备侧如果持续吐 `00 00 00`，说明串口 RX 被拉低，按后三项查硬件。

扫描发现设备（页面「设备列表 → 扫描设备」）：`scan_subnet` 对 `subnet.1` 到 `subnet.254` 并发 `TcpStream::connect`（`JoinSet`，`timeout_ms` 夹在 80–3000、默认 300），连上立刻 `drop`，不占用常连接名额，也不写日志；结果按 IP 升序返回。`subnet` 不给时 `default_subnet` 先取配置里第一台设备 IP 的前三段，取不到再用本机出口地址（UDP connect `8.8.8.8`，不发包）的前三段，兜底 `192.168.0`。发现不等于信任：只有 TCP 能连通就列出来，页面按 `known_id` 区分「已在清单」与「添加」，添加后再由用户手动点「连接」——不自动建连，避免把别的开 23 端口的设备误当报警灯。多网卡的机器请手动改网段再扫，一次只扫一个 /24。

MAC 获取：扫到之后按 IP 读系统 ARP 表（macOS `arp -n <ip>`，Linux `ip neigh show <ip>`，两者输出都走 `pick_mac` 归一化成 `aa:bb:cc:dd:ee:ff` 并补前导零）。同网段的设备在建 TCP 连接时内核必然做过 ARP 解析，条目一般已在；偶尔没有就用 `wake_arp` 发一个 UDP 包逼一次 ARP 再等 180ms 复查。跨网段（经网关/三层）拿不到目标 MAC，返回空串，页面显示「MAC 未取到」。扫描结果里 MAC 点一下即复制，添加设备时会把这个 MAC 一起存进配置，清单里地址下方的小字 MAC 同样点击可复制。

已验证（本机 `127.0.0.1:18899` / `18900` 两个假设备）：37 条指令逐条下发全部成功，收到的帧与说明书 3.2 指令表逐条一致（含变长的组合播放 `7E FF 09 21 0102 0203 0104 FECA EF`）；参数越界（音量 99、地址 300、曲目 3001、文件夹 0）与组合播放格式错误都被拦下并给出中文提示；8 条查询的回包分别解析为「FLASH 在线 / 正在播放 / 音量 30 / FLASH 共 7 个文件 / 当前第 2 曲 / 文件夹 3 个 / 播报第 1 曲 · 警灯随播放常亮」；连接、断开、批量、断开后删除、断链自动重连均已验证。扫描：扫 `127.0.0` 网段（254 个地址）约 210ms 返回 `127.0.0.1:18899`，已在清单时标 `known_id`，未在清单时页面「添加」后进清单、再点「连接」成功并可下发爆闪与声光状态查询。

## 按功能模块裁剪打包

每个功能模块对应一个 cargo feature（名字 = 模块 key），默认 `default = ["all-modules"]` 全量。

| feature | 模块 | 说明 |
| --- | --- | --- |
| `light` | 飞书灯控 | 设备常连接、37 条指令、扫描发现 |
| `blessing` | 祝福卡片 | 节日/生日卡片、模板、目标选择 |
| `audit_app` | 应用审计 | 应用清单与启停 |
| `file_view` | 文件查看 | |
| `ai_usage` | AI 用量 | |
| `logs` | 日志检索 | 长连接事件留痕 |
| `stubs` | 占位卡片 | 数据报表 / 权限管理 / 消息通知 / 接口调试 |

裁剪点只有两处，都在 Rust 侧：
- `src/modules/registry.rs`：`#[cfg(feature = "...")]` 决定模块是否进入 `Registry`；没进注册表的模块，`/api/modules` 不返回、前端广场不显示、`/api/modules/:key/*` 直接落到静态兜底。
- `src/http/mod.rs`：每个模块的专属路由收进 `light_routes` / `blessing_routes` / `audit_app_routes` / `file_view_routes` 四个函数，各带一个 `#[cfg(not(feature))]` 的空实现，`with_state` 之前串起来。

打包命令（`scripts/pack.sh`）：

```bash
bash scripts/pack.sh                    # 全量
bash scripts/pack.sh light              # 只打灯控
bash scripts/pack.sh light,blessing     # 多个模块
bash scripts/pack.sh light --debug      # debug 构建，不打 tar（自测用）
bash scripts/pack.sh light --app        # 额外产出 macOS .app
```

产物：`dist/platform-<模块串>/`（二进制 + `frontend/` + `README.txt`）和 `dist/platform-<模块串>-<平台>.tar.gz`。`full` 表示全量。前端目录是整份带的——js 之间互相 `typeof` 引用，缺文件会 404，而「哪个模块可见」由后端 `/api/modules` 决定，所以前端无需裁剪。

已验证：`--features light` 编出的二进制启动后 `/api/modules` 只返回 `["light"]`，`/api/modules/light/config` 200，`/api/modules/blessing/config` 落到静态兜底（404/405）；打包产物 `dist/platform-light/` 单独启动同样只有灯控；不带参数的全量构建不受影响。

## 在 Windows 上打包成 exe

Rust 侧跨平台，Windows 上装好 Rust（MSVC 工具链）后直接 `cargo build --release` 就能出 `platform.exe`，但要配好脚本才顺手。

**1. 打包脚本** `scripts/pack.ps1`（PowerShell，用法与 `pack.sh` 对齐）：

```powershell
.\scripts\pack.ps1                    # 全量，dist\platform-full\ + zip
.\scripts\pack.ps1 light              # 只打飞书灯控
.\scripts\pack.ps1 light,blessing     # 多个模块
.\scripts\pack.ps1 light -Single      # 单个 exe（前端编进二进制）
.\scripts\pack.ps1 light -Debug       # debug 构建，不打 zip
```

产物：`dist\platform-<模块串>\platform.exe`（非单文件模式还带 `frontend\`）和 `dist\platform-<模块串>-windows-x64.zip`。

**2. 单文件模式（`-Single` / `pack.sh --single`）**

启用 `embed-frontend` feature，用 `rust-embed` 把 `frontend/` 编进二进制，产物只有一个可执行文件，拷走就能跑。查找顺序不变：磁盘上有 `frontend/`（或设了 `PLATFORM_FRONTEND`）就用磁盘的，改完刷新即生效；没有才用内嵌副本。实现见 `src/http/static_files.rs` 的 `mount()` 与 `embedded` 模块。

**Windows 平台差异**（`src/modules/light.rs`）：

- 取 MAC：Windows 走 `arp -a <ip>`，输出里的 `aa-bb-cc-dd-ee-ff` 由 `pick_mac` 统一成冒号形式；macOS 仍用 `/usr/sbin/arp -n`，Linux 用 `ip neigh show`。
- 数据目录：`current_exe()` 同级的 `.platform_data\`，所以 exe 不要放 `C:\Program Files`（无写权限），放用户目录或桌面。
- 首次启动 Windows 防火墙会弹「允许访问」，选允许（同网段设备才能访问管理端）。
- `credentials.rs` 的 `0o600` 权限设置只作用于 unix，Windows 上跳过。

已验证（macOS 上等价验证单文件逻辑）：`--features light,embed-frontend` 的二进制单独放进空目录运行，首页 200，首页引用的 33 个 css/js 全部 200，`/api/modules` 只返回 `["light"]`；不带 `embed-frontend` 的全量构建行为不变。

## 灯控的消息触发（绑定凭证）

场景：值班群里有人 @机器人 发「爆闪」，灯就爆闪。实现不依赖公网回调，走飞书**长连接**：

`ws_relay` 收到事件 → `light::on_message(app_id, payload)` → 判定（开关 / 凭证绑定 / 关键词）→ 异步下发一帧。

配置项（`light_config.json`）：

| 字段 | 含义 |
|---|---|
| `feishu_enabled` | 消息触发总开关，对应界面上「启用 / 停用」 |
| `trigger_app_id` | 绑定的应用 AppID，只有这个应用的长连接收到消息才生效 |
| `allow_chats` | 旧版群白名单，界面已不维护，留空=不限群 |

判定逻辑在 `resolve_trigger(enabled, bound_apps: &[String], app_id, text)`，纯函数、有单测覆盖（7 个）：
开关关闭 / 一个凭证都没勾 / 事件来自没勾选的应用 → 一律不触发。可以同时勾多个凭证，任意一个机器人发来的消息都算。

配置字段是 `trigger_app_ids: Vec<String>`；旧配置里的单值 `trigger_app_id` 在读取时自动折成一条，不用手工迁移。
没勾选的应用连记录都不写（`on_message` 先按 app_id 过滤），避免别的机器人的聊天刷进下发记录。

关键词（`match_action`，`contains` 匹配，带 @前缀也能命中）：

| 文本包含 | 动作 |
|---|---|
| 爆闪 / 紧急 | flash（0xC2 参数 00 03） |
| 慢闪 / 提醒 | slow（0xC2 参数 00 04） |
| 常亮 / 开灯 / 报警 / 亮灯 | on（0xC2 参数 00 05） |
| 熄灭 / 关灯 / 解除 / 取消报警 | off（0xC2 参数 00 06） |
| 暂停 / 继续播放 / 上一首 / 下一首 / 停止播报 | 对应播放指令 |

目标设备：消息里包含设备名（如「报警灯 爆闪」）就发给那台，否则发第一台。同一条 `message_id` 只处理一次（防飞书重推）。

飞书后台需要配三样，否则长连接收不到消息：

1. 事件订阅方式选「长连接」（不是 Webhook）
2. 订阅事件 `im.message.receive_v1`
3. 权限：群内 @机器人 需要 `im:message.group_at_msg:readonly`，私聊需要 `im:message.p2p_msg:readonly`

界面上「消息触发」卡片：选凭证（只列带密钥的应用凭证）→ 点启用 → 状态变绿。换凭证或清空会自动停用，避免误触发。凭证本身要先在「凭证管理」点「连接」，否则消息进不来。

凭证改成**多选**：点按钮弹出勾选面板（`ltCredOpen` → `ltRefreshCredList`），每次打开都重新拉凭证列表，刚在「凭证管理」里加完的立刻能勾；勾几个就是几个机器人一起监听。没有 App Secret 的 TAT / UAT 凭证也能勾，但会标「缺 App Secret」，提示里也会说明这些不会触发。


### 消息原文进下发记录

收到消息先记账、再判定执行，顺序在 `on_message` 里固定：

1. 提取 `content.text`（含 `@_user_1` 前缀）→ `mark_seen(message_id)` 去重
2. `resolve_trigger` 没命中 → `log_recv(text, "", "未匹配", "消息里没有指令词，未下发")` 后返回
3. 没设备可下发 → `log_recv(text, action, "无设备", "灯控里没有可下发的设备，先添加报警灯")` 后返回
4. 命中且有设备 → 组 `TriggerCtx { text, hit }`，随 `send_action(..., Some(ctx))` 透传到 `send_dev` → `write_frame`，把 `source="message"`、`text`、`hit` 写进同一条下发记录

参数链：`send_action(device_id, action, values, pairs, ctx: Option<TriggerCtx>)` → `send_dev(dev, spec, params, ctx)` → `write_frame(dev, spec, params, ctx)`。非消息触发的调用（HTTP 单发/批量、模块 run、自动熄灭）统一传 `None`。

记录字段：成功行有 `text` / `hit` / `source`；未执行行 `device_id`、`frame` 为空，`name="收到消息"`，`note` 是短标签（未匹配 / 无设备），`error` 是完整原因，`text` 保留原文。

前端「下发记录」8 列：时间、消息、设备、指令、帧、耗时、回包、结果。结果列优先显示 `note`（灰色），`ok=false` 才显示「失败」（红色），鼠标悬停看 `error` 全文。

记录区自动刷新：进页面起每 2 秒拉一次 `/logs?limit=20`，把时间+消息+结果拼成签名比对，**内容没变不重绘**（避免打断悬停）；页面切到别的模块或标签页隐藏时自动停/跳过。「刷新」按钮保留，用于手动强制重绘。


### 长连接一律手动建立

凭证的飞书长连接不再自动拉起，只有用户在「凭证管理」里点「连接」才建连：

- `credentials::create` 保存后只做 token 预热，不再调 `ws_relay::connect`
- `main.rs` 启动时也不再遍历凭证恢复连接，进程起来所有凭证都是 `idle`
- 前端新增凭证、保存密钥、启用消息触发都不自动连，toast 提示「点「连接」建立长连接」
- 断线重连（`ReconnectInterval`）保留，那属于已连接状态的维持；点「断开」会置 `stop` 彻底停掉

凭证列表状态：灰点「未连接 · 在线 0」配蓝字「连接」；连上后绿点「已连接 · 在线 N」配红字「断开」。

### 设备 id 必须稳定（否则删不掉）

`load_config()` 读不到 `light_config.json` 时，以前只返回内存里的默认灯（`LightDevice::default()` 里 `id: new_id()`）。结果每读一次配置就换一次设备 id：列表看着有一台灯，点「删除」带过去的却是上一秒的 id，后端 `retain(|d| d.id != id)` 命中不了 → 提示「设备不存在，可能已被删除」，刷新后又是新 id 的同一台，永远删不掉。

现在走 `first_run_config()`：首次生成默认灯后**立刻落盘**，把 id 固定下来；落盘失败（目录只读等）就返回空列表 —— 宁可没有设备，也不给一台删不掉的幽灵灯。实测：连续两次 GET 同一 id → 删除成功 → 列表为空 → 重启仍为空。

### 指令下发的前置校验

设备没连上时点指令不再干等 3 秒超时：`ltCmd` 先看 `d.connected`，没连就立刻提示「xxx 还没连接，先在设备列表点「连接」」（3.5 秒时长）。`LT.busy` 加了 `LT.busyAt`，超过 6 秒自动放行，连点时给「上一条指令还在下发，稍等」而不是静默丢弃；失败提示统一延长到 4 秒。音量 +/− 下发成功后把「设定音量」输入框的数字跟着 ±1（0–30 夹紧），失败不动，toast 里带上新值。

消息触发卡片带出所选凭证的连接状态：勾了但一个都没连上时提示「这些凭证还没连接，去「凭证管理」点「连接」，消息才会进来」；多选面板每行右侧标「已连接 / 未连接」。

## 模块：理文提单（模块 `liman`）

定位：把「登录理文行政办公系统」这一步交给平台，AI 拿到会话后自动填写行政申请单。模块自带一个 MCP 服务，平台既是页面也是 MCP server。

**两件事，两个入口**

| 入口 | 用途 |
| --- | --- |
| `POST /api/modules/liman/run` | 页面用。传 `url` / `account` / `password` / `org_code`，跑一遍登录并返回过程。 |
| `POST /api/liman/mcp` | AI 用。JSON-RPC 2.0，`initialize` / `tools/list` / `tools/call`，工具名 `liman_login`。 |

`/api/liman/mcp` 的 `tools/call` 返回标准 MCP 结构 `{content:[{type:"text",text:"<结果 JSON>"}], isError}`，登录失败时 `isError=true` 但仍是 200，避免 MCP 客户端把业务失败当协议错误。

**登录方式为什么不写死接口**

理文登录页的提交逻辑在外部 `js/login.min.js` 里，看不到固定 POST 端点。所以流程是「拉登录页 → 读表单」：

1. `GET url`，取回 HTML；不是 HTML（比如直接给了接口地址）就退化为对同一地址 POST。
2. 用字符串扫描找出第一个 `<form>` 的 `action`，相对路径按页面 URL 解析成绝对地址；`action` 为空或 `#` 时退回页面 URL 本身。
3. 扫描所有 `<input>` 的 `name` / `type` / `value`：`type=hidden` 的字段（csrf / token）原样带回；再覆盖写入 `username`、`password`，页面有 `orgCode` 才写组织编码，有 `loginMethod` 才写登录方式。
4. 提交 `application/x-www-form-urlencoded`，带 `Referer` 和已收到的 cookie；响应 `Set-Cookie` 手工解析累积成 `Cookie` 头（`reqwest` 没开 `cookies` feature）。
5. 判成功：状态码 < 400、响应里没有再出现 `password` 输入框（没被踢回登录页）、没有 `"success":false`。

登录方式固定为 **LM 账号**：`loginMethod=false`（`true` 是域账号）。密码不回显，结果里只给长度/掩码。

**示例登录页**

真实系统还没接进来，所以模块自带一页结构一致的示例页（`GET /api/modules/liman/demo/login.html`，提交到 `POST /api/modules/liman/demo/login`），字段名与理文一致：`username` / `password` / `orgCode` / `loginMethod`。页面上的「打开示例登录页」和默认填入的地址都指向它，用于端到端验证「自动填入账号密码 → 提交 → 判定成功」这条链路；正式接入时把地址换成真实登录页即可，解析与提交代码不用改。

**MCP 工具签名**

```
liman_login(url, account, password, org_code?, login_method?)   # login_method: lm(默认) | domain
```

**开通与裁剪**

`liman` 已进 `AppConfig::default().enabled_modules`（模块广场默认可见），并加进 `Cargo.toml` 的 `liman` feature、`all-modules`、`scripts/pack.ps1` / `pack.sh` 的模块清单与 GitHub Actions 的 `$allowed`。打包：`.\scripts\pack.ps1 liman` 或 `light,liman`。

### 专属模块与专属图标

`liman` 是第一个按「专属模块」呈现的模块：卡片用 LM 字标图标（`ICONS.liman`）、青绿品牌色（`icon_bg: teal`）、标题旁多一个「专属」标，卡片左侧一条青绿→蓝的竖条；模块页顶部是一条品牌头（理文行政办公系统 / Lee & Man Office Suite）。

前端只需在 `frontend/js/square.js` 的 `SOLE_MODULES` 里加一行就多一个专属模块，样式类 `.m-card.sole` / `.badge.sole` 在 `frontend/css/square.css`。图标在 `frontend/js/config.js` 的 `ICONS` 里按名字加 SVG，后端 `meta.icon` 写这个名字即可。

### 服务单查询：无头浏览器真实点击（v4.22，`src/modules/liman_browser.rs`）

不猜接口，直接开一个 headless Chrome/Edge，用 CDP 在页面上点：

1. `--headless=new --remote-debugging-port=0` 起浏览器，端口从 `user-data-dir/DevToolsActivePort` 读，profile 用完即删；
2. `Page.navigate` 打开登录页，等 `readyState=complete`；
3. `Runtime.evaluate` 填账号密码（`input[type=password]` + `name/id` 含 user/account 的框，组织编码选填），点「登录」按钮（找不到按钮才 `form.submit()`）；
4. 轮询页面状态，等到「密码框消失 + 出现 IT服务支持/基础服务支持 或 BasicServiceSupports iframe」才算进系统；
5. 点菜单：已有 `BasicServiceSupports` iframe 就跳过，否则点「基础服务支持」，没有就先点「IT服务支持」展开；
6. `Page.getFrameTree` 找该 iframe，`Page.createIsolatedWorld` 拿独立执行上下文（跨域 iframe 也能操作）；
7. 在 frame 里填「服务单号」（按标签文本 `服务单号/工单号/单号` 匹配最近的输入框），点「查询」；
8. 轮询表格：EasyUI `.datagrid-btable tr.datagrid-row` 或普通 `table tbody tr`，出现「没有数据/共 0 条」也提前结束；
9. 读第一条：EasyUI 用 `.datagrid-header .datagrid-cell` 当列名、`.datagrid-row` 首行当值；普通表格用 `thead th` + `tbody tr` 首行；
10. 顺手 `Page.captureScreenshot` 存档到 `.platform_data/liman-shots/`（只留最近 30 张），路径放在结果的 `shot` 里。

浏览器探测顺序：`LIMAN_BROWSER` 环境变量 → Windows 的 Chrome/Edge（Program Files、Program Files (x86)、LOCALAPPDATA）→ macOS 的 Chrome/Edge/Chromium → Linux 的 google-chrome/chromium/microsoft-edge。Windows 启动带 `CREATE_NO_WINDOW`，不弹黑框。

没有浏览器时才退回 HTTP 探测（`ticket_http`：拉首页找 iframe → 找 datagrid 的 `url:` → 提交 `page/rows/单号`）。结果里的 `engine` 字段写明 `browser` 还是 `http`，页面会显示「无头浏览器执行 / HTTP 探测」。

入口：MCP 工具 `liman_ticket(service_no, url, account, password, org_code?, login_method?)`、页面接口 `POST /api/modules/liman/ticket`、示例系统 `/api/modules/liman/demo/index.html`。

实测（本机 Chrome headless + 示例系统）：命中 4–5 秒，查不到 4 秒（早期空等 25 秒的问题已修，`wait_for` 拿到非空结果立即返回）。

## 设备指令 GDGJ（群消息 → 播报）

群里发一条 `GDGJ-曲目-次数`，机器人就往设备下发对应播报，例如 `GDGJ-1-3` = 第 1 首播 3 遍。

**解析**（`light::parse_gdgj`）：大小写不敏感，分隔符接受 `-` `_` `／` 空格与中文标点，`@机器人` 前缀不影响；取 GDGJ 之后的前 2 或 3 个数字。

| 写法 | 含义 |
| --- | --- |
| `GDGJ-1-3` | 第 1 首，播 3 遍（文件夹按 01） |
| `GDGJ-1-1` | 第 1 首，播 1 遍 |
| `GDGJ-2-7-2` | 02 文件夹第 7 首，播 2 遍 |

**下发**（`light::gdgj_action`）：

- 次数 = 1 → 发「指定曲目」`03 DH DL`，按物理顺序播一遍，不受文件夹限制；
- 次数 ≥ 2 → 展开成「组合播放」`21`，段列表 = 同一曲重复 N 次（`01-01,01-01,01-01`），一帧搞定，设备按列表连播 N 遍后自动停，不是三条独立指令（那条路会互相覆盖）；
- 次数上限 30（组合播放最多 30 段），多遍时曲目号上限 255（组合播放段里曲目是 1 字节）。

`GDGJ` 优先级高于关键词：文本里出现 GDGJ 就不再走「爆闪/慢闪/常亮/熄灭」那套匹配。解析失败、无设备、参数不支持都会写进下发记录（`未匹配 / 格式不对 / 无设备 / 参数不支持`），不会被静默丢掉。

实测（假设备）：`GDGJ-1-3` → `7E FF 09 21 01 01 01 01 01 01 FE D1 EF`；`GDGJ-1-1` → `7E FF 06 03 00 00 01 FE F7 EF`。

### 指令面板：用「曲目」输入指令（v4.17）

页面上的指令分组从「灯光 / 播放 / 指定内容 / 设置 / 查询」精简为「灯光 / 曲目 / 设置 / 查询」。

- 「播放」12 条与「指定内容」6 条不再出现在面板上，批量下拉也一并过滤（`a.group !== "play" && a.group !== "media"`）；
- 新增「曲目」区：一个输入框 + 「下发」，填 `GDGJ-1-3` 这种指令直接发到当前设备，输入框下有一行格式提示；
- 走新接口 `POST /api/modules/light/gdgj`，body `{device_id?, text:"GDGJ-1-3"}`，内部复用 `parse_gdgj` + `gdgj_action`，和群消息触发同一条逻辑；
- 协议层没删：`ACTIONS` 里 37 条指令仍在，`/api/modules/light/cmd` 仍可直接发 `play / play_track / combo_play` 等，只是页面不再摆出来。

实测：`GDGJ-1-3` → `7EFF0921010101010101FED1EF`、`GDGJ-1-1` → `7EFF0603000001FEF7EF`、`GDGJ-2-7-2` → `7EFF072102070207FEC7EF`；`GDGJ-0-5` 被拦下并提示「指令格式不对，写成 GDGJ-曲目-次数」。

## 端口占用：交给用户决定（v4.25）

双击 exe 时 8899 上常常还挂着上一次启动的实例。**程序不再自己动手**：不自动结束、也不自动换端口，
先在窗口里列出占用者，给三个选择，等用户按。

```
⚠️  端口 8899 已被占用，没有自动处理，请你决定怎么走。
   占用进程：D:\Temp\platform.exe  (pid 1234)
   判断：是本程序之前启动、还没退出的实例
   [1] 结束这个进程，接管 8899（只结束进程，不删文件）
   [2] 不结束它，改用下一个空闲端口启动
   [3] 退出，我自己处理
30 秒内不选就退出。请输入 1 / 2 / 3：
```

- 判活靠 `GET /api/ping` 回来的 `{app:"platform", pid}`；老版本没这个字段时退回进程名比较。
- 选 1 → `taskkill /PID /F`（Windows）或 `kill -9`，最多等 6 秒重新 bind，接管原端口；
  结束失败会打印原因并提示去任务管理器处理 pid。
- 选 2 → 8899 → 8900 → … → 8909 找空端口，窗口打印「✅ 本地服务已启动: http://127.0.0.1:<真实端口>」。
- 不选 / 回车 / 超时 → 直接退出，不打开浏览器、不残留进程。等待秒数可用 `PLATFORM_CONFLICT_WAIT` 调，默认 30。
- stdin 不是终端（服务化/重定向运行）时按「退出」处理，避免卡住无人值守的进程。
- 跨平台定位进程：Windows 用 `netstat -ano -p tcp` + `tasklist` / PowerShell + `taskkill`；
  macOS / Linux 用 `lsof` + `ps -o comm=`。全部走 `resolve_cmd`（绝对路径优先）——
  双击启动时 PATH 很干净，直接 `Command::new("kill")` 会 `No such file or directory`。

实测（pty 模拟真终端）：按 1 → 旧 pid 被杀、新实例接管 8896；按 2 → 旧实例不动、新实例起在 8897；
不选 → 打印「等太久了，退出」，退出码 0，原实例继续服务。

## 发布产物：默认单文件 exe（v4.24）

交付形态从「platform.exe + frontend\ 两件套」改为**默认单文件**：前端用 `rust-embed` 编进二进制，
解压出来只有 `platform.exe`（+ 一份 README.txt），双击即开，不再依赖旁边有没有 `frontend\`。
两件套（改前端不用重编）仍保留：把 `SINGLE_FILE` 改成 false / `pack.ps1 light` 不带 `-Single`。

- `.github/workflows/build-windows.yml`：`SINGLE_FILE: true`（feature 追加 `embed-frontend`），
  artifact 路径仍是 `dist/platform-<TAG>/*`，解压后没有 `dist\`、没有内层 zip。
- `scripts/pack.ps1`：zip 用 `Compress-Archive -Path $Out\*`，压目录内容而不是目录本身，解压出来直接是 exe。
- 注意 `rust-embed` 的 debug 行为：**debug 构建不把前端编进二进制，运行时读磁盘 `frontend/`**，
  只有 release 才真正内嵌。所以验证单文件必须用 `--release`，debug 版把 `frontend/` 移走会 404（这是预期，不是 bug）。
- 实测（release，light,liman,embed-frontend）：把 exe 单拷到空目录、同时移走源码 `frontend/`，启动日志打印
  「📦 前端目录: 已编进二进制（内嵌）」，首页 4441 字节、`/css/base.css` 200 正常返回；macOS aarch64 体积 5.8 MB。

## 理文提单「开始登录」：登录 + 抓页面内容（v4.26）

`POST /api/modules/liman/run` 之前只在注释里写过、**路由没注册**，所以点「开始登录」其实打不到后端。
现在补上了，并且走无头浏览器真实登录：

1. `liman_browser::login_probe()`：开 headless Chrome/Edge → 打开登录地址 → 填账号密码（`loginMethod=false` 即 LM 账号）→ 点登录。
2. 等进系统（菜单出现「IT服务支持」或出现 `BasicServiceSupports` 的 iframe），再顺手点进「IT服务支持 → 基础服务支持」。
3. 抓两份快照返回：顶层页面（`finalUrl` / `title` / `pageText` / `menus` / `iframes`）和列表页 iframe
   （`frame.url` / `frame.title` / `frame.text` / `frame.inputs` / `frame.buttons`），外加 `shot`（PNG 的 data URL）、
   `steps`（每步耗时）、`submitted`（提交字段，密码只写「已提交」）、`cookies`（`document.cookie` 的键名）。
4. 登录失败也照样抓当前页面 + 截图返回，能直接看出卡在哪个画面（比如「账号或密码错误」的提示）。
5. 本机没有 Chrome/Edge 时退回 HTTP 探测版（`engine: "http"`），只是看不到页面内容。

前端「执行结果」卡片按这个结构渲染：横幅、地址/标题/执行方式/cookie、可点放大的截图、菜单 chips、
iframe 列表、列表页输入框与按钮、列表页正文、顶层正文、过程步骤、提交字段。

实测（示例系统）：点「开始登录」2.9s 返回「登录成功，已进入 IT服务支持 / 基础服务支持」，
抓到菜单 `IT服务支持 / 基础服务支持`、iframe 的 `serviceNo` 输入框与「查询」按钮；
接着点「查询」，`LMIT2026120001` → 返回 1 条，字段为服务单号 / 标题 / 状态 / 申请人。
截图：`shots/liman-debug-login-ticket.png`。

## 灯控：停止 / 静音，凭证在线数（v4.27）

- 「音量」分区标题右侧加了两个一键操作：**停止**（`stop`，0x16，取消当前播放，这颗芯片停止时会顺带关灯）、
  **静音**（`set_vol` 参数 0，0x06，音量直接归 0）。静音成功后把「设定音量」输入框同步成 0，
  恢复就在那里改回去或点「音量 +」。协议表里本来就有这两个动作，这次只是把它们提到面板上。
- 凭证侧之前已经满足「随便加凭证、同一凭证只能一条长连接」：`ws_relay::connect` 里先查飞书侧
  `GET /open-apis/event/v1/connection` 的实例数，≥1 就拒绝并提示先断开/强制接管；
  同 AppID 的新连接会把旧连接顶掉（`stop` + `task.abort()`）。
- 连接数展示本来就有：`GET /api/ws/status` 会给**每个已保存凭证**（含本机没连的）查一次
  `online`，凭证页显示「已连接 · 在线 N」。这次补的是「添加后立刻查一次」——
  `credAdd` 成功后直接 `credWsRefresh(true)`，不用等 3 秒轮询；未连接时的 title 也从
  「平台只持有其中 1 条」改成「飞书侧有 N 条长连接，本机没连」，避免误导。
- 前端版本 4.27。截图：`shots/light-stop-mute-v427.png`。


## 理文提单：可切有界面浏览器调试（v4.28）

调试阶段不用无头：理文页「自动登录」卡片下多了 **显示浏览器窗口** 开关（默认勾选），勾上就走有界面 Chrome，能看着它一路点；关掉即后台无头执行。

- 后端：`liman_browser::launch_with(headless)` → 有头时去掉 `--headless=new`、加 `--window-position=80,60 --new-window`；`login_probe(.., headless)` / `run(.., headless)` 透传。
- 窗口停留：`Browser.hold`（有头 12 秒、无头 0）。`Drop` 里有头时把子进程丢给后台线程 `sleep(hold)` 再 kill + 删 profile，不阻塞 tokio 线程，也保证接口先回包、窗口还能看。
- 接口：`POST /api/modules/liman/run`、`/api/modules/liman/ticket` 都认 `headless` 字段（`false`/`"false"`/`"0"` = 有头），缺省 `true`。
- MCP（`liman_login` / `liman_ticket`）固定无头 —— AI 调用不需要弹窗。
- 实测（demo）：有头登录 3.7 s、有头查单 5.2 s，均 `engine:"browser"`；`ticket.ticket` 返回第一条记录 `{服务单号, 标题, 状态, 申请人}`。

## 灯控：设备检测 + 手填 IP（v4.29 → v4.30）

原来的「扫描设备」只能把扫到的地址**新增**成一台灯；同一台灯换了 IP 只能删了再加。现在扫描弹窗升级为 **设备检测**，并且 IP 由用户自己填：

- 弹窗标题「设备检测」，上面是网段/端口/开始扫描，下面一块「设给设备 + 地址 + 端口 + 设置 IP」。
- `设给设备` 下拉列出所有灯及当前地址；切换下拉时「地址/端口」输入框自动回填成那台灯现在的值。
- 地址栏**手填**：可以直接敲 `192.168.8.166`，也可以点检测结果行尾的「填入」把扫到的地址带进来，确认后再点「设置 IP」。
- 写回走既有 `POST /api/modules/light/device`（只传 `id`/`host`/`port`，后端 `read_device` 用旧值兜底，名称/超时/自动熄灭/其它字段都不动）。前端校验地址字符集（IP 或主机名）与端口 1–65535，与当前地址相同则提示「这台已经是该地址」。
- 设备清单为空时弹窗直接提示「先在列表里添加设备，再回来检测和设 IP」——没有目标设备时设 IP 没有意义。
- 前端函数：`ltOpenScan`（弹窗 + 下拉）、`ltScanTargetId`、`ltScanTargetChange`、`ltFillAddr`、`ltApplyAddr`；CSS：`.lt-scan-set`（灰底块）、`.lt-scan-set .lt-f-label`（52px 对齐）、`.lt-modal-scan` 560px。
- 实测（v4.30）：报警灯 1 = 192.168.0.7:23 → 扫本机网段出现 `10.233.107.17:8899` → 点「填入」输入框变成该地址、toast「已填入…确认后点设置 IP」→ 手改成 `192.168.8.166:4001` → 点「设置 IP」→ 设备表变 `192.168.8.166:4001`。测试设备已删除。
- 截图脚本：`scripts/shot_light_scan.py`（复用 `shot_liman_login.py` 的极简 CDP，端口 9334）。

## 设备检测的网段与可达性（v4.31）

- 扫描实现：对 `网段.1`–`网段.254` **并发 TCP connect**（单个超时默认 300ms，可调 80–3000），能建连就记为发现，连上立刻断开不占设备的单连接名额。本机实测 /24 全扫约 0.35–0.9 s。
- 能不能扫到只看三件事：**同一 /24 段**、**设备 TCP 端口与填的一致**（串口服务器常见 23，也有 4001 等）、**路径上没有劫持**（代理/VPN 的 TUN 会重写内网流量，Wi-Fi 客户端隔离会挡二层互通）。
- 默认网段：`/api/modules/light/config` 现在多返回 `local_ip` / `local_subnet` / `default_subnet`（`light::local_ip()` 用 UDP connect 取出口 IP，`subnet_of()` 取前三段，`default_subnet()` = 已有设备网段 → 本机网段 → `192.168.0`）。前端 `ltOpenScan` 按 设备首台网段 → `LT.localSubnet` → `192.168.0` 取值，并在提示里显示「本机 x.x.x.x」。
- 扫不到时的前端提示（`.lt-scan-empty`）：设备是否上电联网、端口是否一致、有无代理/VPN 的 TUN、Wi-Fi 客户端隔离、新设备出厂 IP 常见 `192.168.0.7` 需先把电脑改到同段。
- 注意：扫到只代表「这台机器该端口开着 TCP」，同一网段里的打印机、路由管理口也会命中；确认是不是灯要在设备列表点「测试」（会发一条查询帧看回应）。

## 灯控：停止 / 静音挪到曲目行（v4.32）

- 位置：从「音量」标题右侧移到「曲目」下发同一行的最右端（`lt-grid-line` + `margin-left:auto`），与输入框同高（30px）成一条线。
- 原因：停止（0x16）和静音（0x06 + 0）都是对「当前正在播的东西」动手，跟曲目下发同一条线更顺手；音量区只留音量本身的操作。
- 前端：`light.js` 的 `ltRenderCmds()` 把这两个按钮做成 `soundOps` 常量放进 gdgj 分支，setting 组不再有 `headOps`；`light.css` 新增 `.lt-grid-line` / `.lt-sec-ops-inline`。`ltStop` / `ltMute` 只依赖 `ltCur()`，换位置不用改逻辑。

### 同版修正：设备按「扫描 → 添加」走
- 问题：清单为空时扫描弹窗写着「先在列表里添加设备，再回来检测」，而视觉上「添加设备」是主按钮，等于把用户赶去手填 IP，跳过扫描。
- 现在：`扫描设备` 为主按钮、`添加设备` 降为次要；空态文案与扫描弹窗提示都改成「先扫，扫到的点行尾『添加』进清单」。
- `ltScanAdd()` 成功后不再 `closeModal()`，改为重建弹窗 + 重扫，扫过的行变成「已在清单」，可以接着加下一台。
- 流程截图脚本：`scripts/shot_light_flow.py`（CDP 9335），产出 `light-empty-v432.png` / `light-scan-empty-v432.png` / `light-scan-add-v432.png`。

## 灯控：GDGJ 曲目指令与消息触发（v4.32 修正）

- 指令语义：`GDGJ-曲目-次数`（`GDGJ-2-4` = 第 2 曲播 4 遍）；要指定文件夹写 `GDGJ-文件夹-曲目-次数`。
- 映射：1 遍 → `play_track(0x03)` 带曲目号；多遍 → `combo_play(0x21)`，把 `01-02` 重复 times 次（如 `01-02,01-02,01-02,01-02`），播完自动停。
- **已修 bug**：`gdgj_action` 早先用 `{:02X}` 生成段号，曲目/文件夹 ≥10 会变成 `0A` 这类十六进制文本，而 `parse_pairs` 按十进制 `parse::<u32>()` 解析，导致该段被丢弃——`GDGJ-10-2` 实际只播 1 遍甚至报参数错。现改为 `{:02}`，并加单测锁住 `01-10,01-10`。
- 两条入口共用同一套解析：界面「曲目」下发走 `POST /api/modules/light/gdgj`；群里消息走 `ws_relay` 的 `message.receive` → `light::on_message`。两者都经 `parse_gdgj` + `gdgj_action` + `send_action`。
- 消息触发不要求先手动「连接」：`send_dev` 里的 `ensure_connected` 会按需建立短连接。但要求 `feishu_enabled=true`、凭证 `trigger_app_ids` 非空且长连接在 `connected`、且至少有一台设备；未命中会写一条 `log_recv` 记录说明原因。
- 截图：`scripts/shot_light_trigger.py`（CDP 9336，把视口拉到 2400 高整页截）→ `shots/light-trigger-v432.png`。

## 数据目录：换了 exe 读不到旧数据（v4.33）

- 现象：只把新 exe 拷进旧项目目录，启动后「凭证管理」显示 0 条、灯控设备 0 台。
- 定位口径：数据根 = `PLATFORM_DATA` → exe 同级 `data-path.txt` → exe 同级目录（开发态 exe 在 `target/debug|release` 时回退项目根）。凭证在 `<root>/.data/credentials.json`，灯控在 `<root>/.platform_data/light_config.json`。**exe 本身不含任何数据**，只拷 exe 等于换了个空壳。
- 修复 1（真 bug）：`migrate_legacy_dirs()` 原来只在「新隐藏目录不存在」时把 `data/` → `.data/` 改名；一旦隐藏目录已存在（上一版建过空的），旧目录里的凭证就被永久挡住、界面一直 0 条。现改为先试改名，失败或新目录已存在时走 `copy_missing()` 逐个补缺（含子目录，已有文件不覆盖）。
- 修复 2：`data_root()` 增加第二优先级「exe 同级 `data-path.txt`」，里面写一行目录路径（`#` 开头为注释），用于 exe 换位置后仍沿用旧数据；解析结果用 `OnceLock` 缓存，进程内只算一次。
- 新增接口 `GET /api/system/paths`：返回 `exe` / `exe_dir` / `data_root` / `data_root_source` / `writable`（真实试写一次）/ `credentials` 与 `light_config` 是否存在 / `legacy_dirs`（exe 旁残留的旧命名目录）。
- 新增界面：左下角「设置 → 数据目录」弹窗，把上述路径摊开显示并可一键复制；不可写或发现旧命名目录时直接给红/黄提示与处理办法。
- 版本：前端 4.32 → 4.33；截图脚本 `scripts/shot_data_dir.py`（CDP 9337）→ `shots/settings-data-dir-v433.png`。

## 灯控：音量保存与校验（v4.34）

- 需求：设定音量下发成功后就该记住，重开界面还是这个值，并且后续要能校验设备是否仍按这个值在工作。
- 存放：`LightDevice` 新增 `volume: Option<u8>`（0-30，未设过为 null）与 `volume_lock: bool`，落在 `.platform_data/light_config.json` 的设备条目里，跟设备走。
- 写入：`set_vol` / `vol_up` / `vol_down` 下发成功后由 `remember_volume()` 回写配置（加减以已保存值为基准；无基准只动设备不动配置），响应里带 `volume` 便于前端回显。
- 校验：`query_volume()` 发 `0x43` 读回包索引 6 的真实音量；`POST /api/modules/light/vol_check` 返回 `{current, saved, match, lock}`。
- 锁定：`volume_lock=true` 时，`send_action()` 在下发播放/灯光类指令前调 `fix_volume()`，读到的音量与保存值不同就先按保存值重下一次，结果挂在该条记录的 `vol_fix` 字段上（不额外插一条「设定音量」记录）。
- 静默查询：`write_frame()` 增加 `silent` 参数，自动校验/自动纠正的帧不写下发记录，避免日志被刷屏；用户手点「当前音量」仍会记录。
- 界面：音量行 `ltCmdNode()` 特判 `set_vol`——输入框回显该设备保存值、右侧「锁定」勾选、状态文字（`已保存 30 · 锁定` / `设备当前 25，保存 30 · 不一致`）。`ltSyncVol()` 在 `ltLoad` / `ltSelect` / 音量命令成功后回填，并触发一次校验。
- 新接口：`POST /api/modules/light/device/volume`（`{device_id, volume?, lock?}`，部分更新）。
- 版本：前端 4.33 → 4.34；截图脚本 `scripts/shot_light_volume.py`（CDP 9338）→ `shots/light-volume-v434.png`。

## 灯控：批量「全部停止」（v4.36）

- 需求：增加一个停止命令的下发入口。
- 单台：曲目行右侧原就有「停止」（`0x16`，停止播放并顺手关灯）。
- 批量：新增「全部停止」按钮（`ltStopAll()`），对所有设备一次性发 `0x16`，不看勾选；结果写到「批量下发」结果行（`已停止 N 台` / `成功 x/y，n 台失败`）。
- 批量下拉原来把 `play`/`media` 组整体挡掉，导致「停止」选不到；现改为播放/曲目类只保留 `stop`，其余仍挡（带参数与 `combo_play` 依旧不进批量）。
- 后端无改动：`send_batch()` 本来就支持任意无参数指令，`stop` 的 `fixed` 是 `[0x00,0x00]`。
- 版本：前端 4.35 → 4.36；截图脚本 `scripts/shot_light_batch_stop.py`（CDP 9339）→ `shots/light-batch-stop-v436.png`。

## 灯控：停止要真的停下来（v4.37）

- 现象：点「停止」没反应；群里发「停止」也不下发。
- 原因 1（界面）：`ltCmd()` 开头有「未连接就直接 return」，而停止是应急动作——设备没连上时按钮等于失效。现加 `AUTO_CONNECT` 白名单（`stop`/`off`/`pause`/`set_vol`/`vol_up`/`vol_down`）放行，由后端 `send_dev()` 的 `ensure_connected` 按需建连；`ltMute()` 同样去掉连接前置拦截。
- 原因 2（消息）：`match_action()` 只认「停止播放 / 停播 / 停止播报」，现场发「停止」两个字匹配不到，落到「未匹配」只记一条日志。关键词扩为 `停止播放 / 停播 / 停止播报 / 停止声音 / 停止播报声音 / 停止 / 停一下 / 先停 / 别响 / 别播了`；`关灯/熄灭/取消报警` 仍走 `off`，`开灯/报警` 仍走 `on`（顺序不变，不会被「停止」抢走）。
- 顺带修正：`stop`/`off`/`pause` 这类收场指令，消息里没点名设备时改为**全场下发**（点名了只发那台），每台各自建连、各自写一条下发记录，`hit` 标成 `stop（2 台）`。
- 单测：`trigger_tests::stop_words_are_recognized` 锁住关键词与优先级。
- 验证：本地模拟设备，设备未手动连接时直接 `POST /cmd {action:"stop"}` → 成功且实际收到 `7E FF 06 16 00 00 00 FE E5 EF`（0x16 停止帧）。
- 版本：前端 4.37。

---

## 凭证互相串台：点第二条却连了第一条 (v4.38)

**现象**：新建凭证后，点第二条的「连接」，起来的是第一条的长连接；或者点了完全没反应。

**根因**：`credentials::random_bytes()` 只读 `/dev/urandom`。Windows 上没有这个文件，函数一律返回
`None`，`create()` 里的 `format!("cred-{}", hex_enc(&random_bytes(6).unwrap_or_default()))`
就退化成 `"cred-"`——**所有凭证的 id 完全相同**。前端 `credAll().find(x => x.id === id)` 永远命中
第一条，于是点第二条实际发出的是第一条的 AppID；`.credkey` 也生成不了，凭证连存都存不下（这正是
之前"换了 exe 读不到以前数据 / 凭证 0 条"的另一半原因）。

**改法**：

1. `random_bytes()` 改成跨平台：unix 读 `/dev/urandom`，Windows 直接调系统 `BCryptGenRandom`
   （`#[link(name = "bcrypt")]`，不加新依赖），都没有时用「时间 + 进程号 + 原子计数器」混合兜底，
   不再返回空。
2. `load_from_disk()` 加载后扫一遍 id：空串、`"cred-"`、重复的，全部重新分配并立即写回磁盘——
   老数据里已经撞车的凭证，升级后第一次启动就自动修好。
3. `/api/ws/connect` 取密钥改成「前端点的是哪条就只用哪条」：新增
   `credentials::secret_for_cred(cred_id, app_id)`（同时校验该凭证确实属于这个 AppID），
   `credId` 为空才回退到按 AppID 找。以前只按 AppID 取第一条，同一个 App 下两条凭证会串用密钥。
4. 前端 `credWsBtnHtml()`：同一个 App ID 下有多条凭证时，只让「持有连接的那条」显示连接/断开，
   其余显示灰色「共用连接」并禁用——飞书一个应用只允许一条长连接，从界面上就不给点错的机会。
5. 前端 `credWsConnect()` 找不到凭证时不再静默 return，改为提示并重新拉列表。
6. `tools.rs` / `push.rs` / `test_mcp.rs` 里各自的 `hex_id()` / `rand_hex()` 同样改走统一随机源
   （旧写法在 Windows 上会让推送规则、测试令牌的 id 全是 `000000000000`，同样会串台）。

**验证**：临时数据目录起两个实例——新建两条凭证 id 不同（`cred-6995a3332cb5` / `cred-8d922a76fce7`）；
把 `credentials.json` 里两条 id 都改成 `cred-` 后重启，变成 `cred-e1631b88b48d` / `cred-68afdd667cc6`；
同 App ID 两条凭证的界面里，第二条显示「共用连接」（截图 `shots/cred-isolation-v438.png`）。
`cargo test` 24 passed。

---

## 换了 exe 却读不到旧凭证：诊断与自动救援 (v4.39)

**现象**：把新 exe 拷进旧项目文件夹，凭证页还是「已保存凭证 0 条」。

**为什么以前看不出原因**：`load_from_disk()` 遇到文件不存在、JSON 坏、密钥不对，全都静默 `return Vec::new()`，
界面上只剩一句「还没有凭证」。用户无法判断是「没文件」「文件是空的」还是「解不开」。

**改动**：

1. **读盘诊断**：`load_from_disk()` 现在把过程写成 `diag`，随 `/api/credentials` 返回：
   `dataRoot`（数据根）、`store`/`storeExists`（凭证文件）、`stores`（所有找到的凭证文件及条数）、
   `keys`（所有找到的密钥文件）、`items`/`maxItems`（解出几条 / 文件里几条）、`usedStore`/`usedKey`、
   `recovered`、`parseErrors`、`hint`（一句人话结论）。
2. **凭证页照着说**：空列表时直接显示 `hint` + 数据目录 + 找到的凭证文件（含条数）+ 找到的密钥文件。
   三种结论分别覆盖「没找到文件」「文件里 0 条」「有 N 条但解不开」。
3. **自动救援**：读盘时在多个位置找 `credentials.json`（当前 `.data/`、exe 同级 `data/`、`platform_data/`、
   `backup/`、数据根下 `data/`）和 `.credkey`（含 `.credkey.bak-*` 之类的备份），
   把「文件 × 密钥」全组合试一遍，取解出条数最多的一组；成功后把该密钥写回当前 `.data/.credkey`
   （旧密钥先备份成 `.credkey.bak-时间`），并把旧目录的 `credentials.json` 复制到当前目录。
   `key()` 优先用 `PICKED` 里记住的那把，保证同一次运行读写同一密钥。
4. **不越界**：用 `PLATFORM_DATA` 明确指定数据目录时，不再扫描/搬迁 exe 同级的旧数据
   （以前会把构建目录里的残留 `.data` 搬进来）。
5. `key()` 支持被读盘阶段选中的密钥覆盖；新增单测 `random_bytes_varies`（连取两次必须不同）。

**实测四种场景**：

| 场景 | 结果 |
|---|---|
| 正常目录（凭证 + 密钥） | 2 条 |
| 只有 `credentials.json`、没有 `.credkey` | 0 条，提示「有 2 条但试了 1 把密钥都解不开」 |
| 凭证和密钥都在旧的 `data/` 里 | 自动恢复 2 条，密钥写回 `.data/.credkey` |
| 空目录 | 0 条，提示「没找到凭证文件」+ 当前数据目录 |

截图：`shots/cred-empty-diag-v439.png`。`cargo test` 25 passed。

---

## GDGJ 的「没在播」误报 (v4.40)

**现象**：下发 `GDGJ-5-2`，设备确实响了两遍，界面却弹「已下发，但设备没在播报」。

**原因**：v4.35 加的在播确认靠 `0x70`（声光状态）回包的 `DH`（播报曲目）。
但**部分机型组合播放（0x21）时 `DH` 恒为 0**，只是不回曲目号，并不代表没播。
只采样两次、且把 `DH=0` 当成「没播」，必然误报。

**改法**：

1. 采样从 2 次改成 3 次（约 0.7s / 1.5s / 2.6s），任一时刻 `DH>0` 即判定在播并停止采样。
2. 返回值改成三态：`playing` = `true`（确认在播）/ `false`（有回包但 DH=0）/ `null`（根本没问到），
   另加 `playing_known`。**只有 `true` 才说「正在播」**；`false`/`null` 一律中性提示
   「已下发，设备没回报曲目号（组合播放部分机型不上报，听到声音就是正常的）」。
3. `DH>0` 但与目标曲目不一致时，明确提示「设备当前播报第 M 曲，不是第 N 曲」。
4. 音量过低（≤3）只作为附加提示，不再被当作「没响」的理由。

**验证**（本地 TCP mock）：`DH=0` → `playing=false, known=true, track=0, vol=30`；
`DH=5` → `playing=true, track=5`。`cargo test` 25 passed。

---

## GDGJ-5-1 有声音、GDGJ-5-2 没声音 (v4.41)

**现象**：`GDGJ-5-1` 正常响，`GDGJ-5-2` 完全没声音。

**原因**：1 遍走 `0x03 指定曲目`（16 位**全局**曲目号，1–3000），2 遍走 `0x21 组合播放`
（每段是 `文件夹 + 曲目` 两个字节）。两段式 `GDGJ-x-y` 早先把文件夹默认成 `1`，
于是发出去的是「文件夹 1 的第 5 首」。现场设备的音频多数平铺在根目录，
`0x03` 按全局序号能找到第 5 首，而 `0x21` 去找「文件夹 1 第 5 首」根本不存在——
设备不会报错，就是不播。

**改法**：

1. 两段式 `GDGJ-曲目-次数` 的段改成 **文件夹 0（根目录）**：`GDGJ-5-2` → `7E FF 07 21 00 05 00 05 …`。
2. `parse_gdgj` / `parse_pairs` 允许文件夹 0（`0-99`，0 = 根目录），要按文件夹播就写三段
   `GDGJ-文件夹-曲目-次数`。
3. 在播判定加 `0x42`（播放状态，0 停 / 1 播 / 2 暂停）：有的机型 `0x70` 的曲目号恒为 0，
   但 `0x42` 会如实给「正在播放」，两者任一确认即算在播。返回里多一个 `play_state`。
4. 前端提示按三态细化：确认在播（分「报了曲目号」/「不报曲目号」）、设备回报停止
   （提示改用三段式指定文件夹）、没回报状态。

**验证**（本地 TCP mock）：`GDGJ-5-2` 抓到的帧为 `7EFF072100050005FECFEF`（段 = 00-05 ×2）；
`0x42=1 & 0x70=0` → `playing=true, play_state=1`；`0x42=0 & 0x70=5` → `playing=true, track=5`；
`0x42=0 & 0x70=0` → `playing=false`。

---

## GDGJ-4-1 播不停 / 一直循环 (v4.42)

**现象**：`GDGJ-4-1`（1 遍）发下去，设备一直循环播第 4 首，不会自己停。

**原因**：1 遍走的是 `0x03 指定曲目`。协议表里它写着「指定曲目」，但**不少报警器固件把它实现成循环播放**
（等价于 `0x08`），要手动发停止才会停。只有组合播放 `0x21` 是「把列出的这几段播完就停」。

**改法**：

1. `gdgj_action()`：**1 遍也走组合播放** `0x21`（1 段 `00-曲目`），「播 N 遍」的语义才严格。
   仅当曲目号 >255（组合播放的段里曲目是 1 字节）时，才退回 `0x03`。
2. **自动回退**：组合播放发出去后采样 3 次仍无「在播」迹象（`0x70` 曲目号 0 且 `0x42` 报停止），
   说明这台设备不认 `0x21`，自动补发一次 `0x03`，并在返回里标 `fallback: "play_track"`；
   前端据此提示「已退回指定曲目，该指令在部分机型上是循环，播完请点停止」。
3. 采样逻辑抽成 `sample_playing()`，`light_gdgj` 复用两次（主路径 + 回退后各一次）。

**验证**（本地 TCP mock）：

| 场景 | 发出帧 | 结果 |
|---|---|---|
| 设备认组合播放 | `7EFF05210004FED7EF`（0x21，段 `00-04` ×1） | `playing=true, fallback=""` |
| 设备不认组合播放 | 先 `…21 00 04…`，再补 `7EFF0603000004FEF4EF`（0x03 曲目 4） | `playing=true, fallback="play_track"` |

`cargo test` 25 passed。

---

## 设备档案：MAC / 音量跨「删了再加」保留 (v4.43)

**问题**：音量、音量锁定是存在 `light_config.json` 的 `devices[]` 里的，跟着**条目**走。
把设备删掉再加回来（或换目录重装、换数据根），这些都归零；设备那边断电重启 / 恢复出厂
把音量重置了，程序也不会主动写回。用户要的是「这份设置跟着**设备**走」。

**做法**：加一层与设备清单解耦的档案 `.platform_data/light_profiles.json`。

```json
{"profiles":[{"key":"mac:F4700C7622F6","mac":"F4700C7622F6","name":"报警灯",
  "hosts":["192.168.0.7:23","10.0.0.8:23"],"volume":25,"volume_lock":true,
  "first_seen":1797043148,"last_seen":1797043148}]}
```

- **指纹**：`norm_mac()` 归一化（`f4:70:0c:76:22:f6` / `F4-70-…` / `f4700c7622f6` 都是
  `F4700C7622F6`）→ `mac:…`；没有 MAC 就 `ip:host:port`，并保留 `hosts[]` 历史地址。
  **先按 MAC 找，再退回地址**：换 IP 能认出来；换了 IP 又没有 MAC 就当新设备，
  绝不把别人的档案套上去（IP 是 DHCP 租的，会易主）。
  ⚠️ 23 端口协议里**没有「读 MAC」指令**：MAC 只能来自扫描时的 ARP 表（同网段才有）
  或用户手填，跨网段设备这里天生为空，此时靠地址兜底。
- **写**：连上设备（`bind_mac_if_missing` 补 MAC）、设音量 / 切锁定、读音量校验
  （`check_volume` 把实测值记进档案）都会 upsert 一次；按 `last_seen` 排序，最多 200 条。
- **读**：`load_config()` 末尾 `adopt_profiles()`，**只补空缺不覆盖**（MAC 空才补、
  `volume` 为 None 才补、`volume_lock` 为 false 才补 true），补了就回写配置。
  新建设备时 `adopt_device()` 同样处理，响应带 `adopted: {fields:[...], volume, ...}`。
- **回写设备**：`restore_saved_volume()` —— 读 `0x43` 拿当前音量，跟档案不一致就发
  `0x06 设音量`（帧 `7E FF 06 06 00 00 19 …`）。挂在**连接**上（`light_device_connect`），
  连接响应带 `restored: "已按档案恢复音量 25（设备原来是 5）"`，前端 toast 里显示。

**验证**（本地 TCP mock）：

| 场景 | 结果 |
|---|---|
| 新加设备（无档案） | `volume=None`，不下发任何帧 |
| 设 25 + 锁定 → 连接（设备实际 5） | 发 `7EFF0606000019FEDCEF`，设备变 25，`restored` 有值，`vol_check` 报 `match=true` |
| 删掉再加同一地址 | `volume=25, volume_lock=true, adopted.fields=["音量","锁定"]` |
| 删掉再加，档案有 MAC | `fields=["MAC","音量","锁定"]`，MAC 自动填回 |
| 换 IP、带同一 MAC 新增 | `volume=25, lock=true`，认出来了 |

`cargo test` **27 passed**（新增 `normalizes_mac_written_in_any_way`、
`matches_by_mac_even_when_ip_changed`）。

---

## GDGJ 指令重新定义：第 3 段 = 模式（0 循环 / 1 播一遍） (v4.44)

**新语义**（现场语音/群里发的写法）：

| 写法 | 含义 | 实际下发 |
|---|---|---|
| `GDGJ-2-0` | 第 2 曲**循环**（一直播到「停止」） | `0x19` 参数 `00`（开单曲循环）→ `0x03` 曲目 2 |
| `GDGJ-2-1` | 第 2 曲**播一遍**，播完自己停 | `0x19` 参数 `01`（关循环）→ `0x21` 单段 `00-02` |
| `GDGJ-2-3` | 第 2 曲播 3 遍（兼容旧写法） | `0x19 01` → `0x21` 三段 `00-02` |
| `GDGJ-2-5-0` | 02 文件夹第 5 首循环 | `0x19 00` → `0x03` 曲目 5 |

- `parse_gdgj`：第 3 段范围 `0..=30`（原来 `1..=30`，`GDGJ-1-0` 会被拒）。
- `gdgj_action`：`times == 0` 返回 `("loop_track", "")`；`times >= 1` 仍是组合播放。
- `send_action` 新增 `loop_track` 分支（两帧，ACTIONS 里一帧装不下）：
  先 `set_single_loop(dev, true)`（`0x19` 参数 00）再 `play_track`。
- **播 N 遍前先关循环**：`combo_play` / `play_track` 之前发 `0x19` 参数 `01`。
  这一步顺带治了「让它播一遍它一直循环」——上一轮循环留下的开关会把 0x03 变成死循环。
- **停止同时关循环**：`stop`（单发 `send_action` 与批量 `send_batch`）之后补发 `0x19 01`，
  否则设备还挂在循环模式上，下次一播又停不下来。
- 响应新增 `want_loop`；前端按它显示「第 N 曲正在循环播，点「停止」才会停」。
- 消息触发（`on_message`）走的是同一个 `parse_gdgj`/`gdgj_action`，日志 `hit` 文案改为
  「GDGJ 第 N 曲 循环 / 播一遍 / 播 N 遍」。

**验证**（本地 TCP mock，逐帧核对）：

| 指令 | 帧序列 | 设备状态 |
|---|---|---|
| `GDGJ-2-0` | `7EFF0619000000FEE2EF` → `7EFF0603000002FEF6EF` | loop=1 play=1，`want_loop=true` |
| `GDGJ-2-1` | `7EFF0619000001FEE1EF` → `7EFF05210002FED9EF` | loop=0 play=1，`fallback=""` |
| `GDGJ-2-3` | `7EFF0619000001FEE1EF` → `7EFF0921000200020002F…` | 三段组合播放 |
| `GDGJ-4-0` | `7EFF0619000000FEE2EF` → `7EFF0603000004FEF4EF` | loop=1 play=1 |
| 停止 | `7EFF0616000000FEE5EF` → `7EFF0619000001FEE1EF` | loop=0 play=0 |
| `GDGJ-2-31` | 不下发 | 报「模式 0-30」 |

`cargo test` **28 passed**（新增 `zero_means_loop_and_one_means_play_once`）。

### 收严：第 3 段只允许 0 / 1 (v4.45)

上一版为了兼容旧写法保留了 `2–30 = 播几遍`，现场反馈「只要两种」。现在**严格执行**：

- `parse_gdgj_detail(text) -> Result<GdgjCmd, String>`：第 3 段 `>1` 直接报错，并把正确写法回给用户：
  `第 3 段只能写 0（循环）或 1（播一遍），收到的是 2；想循环写 GDGJ-2-0，想播一遍写 GDGJ-2-1`。
- `parse_gdgj()` 变成 `parse_gdgj_detail().ok()`，内部/单测仍能用。
- `gdgj_action()` 删掉多段展开：`times==0` → `loop_track`；`times==1` → `combo_play` 单段（曲目 >255 退回 `0x03`）；其它值报错兜底。
- 消息触发（`on_message`）与界面接口（`light_gdgj`）都用 detail 版，**报错进下发记录**，
  现场能自己看出是格式写错还是设备问题。

### 只取紧挨着 GDGJ 的数字 (v4.45)

原来的解析是「把 GDGJ 后面所有数字都收进来取前 3 个」。现场消息常带一句人话，会把参数读歪：

| 消息 | 旧解析 | 现在 |
|---|---|---|
| `GDGJ-4-0 请循环第 4 首` | `[4,0,4]` → 文件夹 4、曲目 0 → 判非法 | `[4,0]` → 第 4 曲循环 |
| `GDGJ-2-1 播 3 次` | `[2,1,3]` → 模式 3 → 判非法 | `[2,1]` → 第 2 曲播一遍 |

`leading_numbers()`：跳过开头的分隔符，然后循环「数字块 → 分隔符 → 数字块」，最多 3 个；
**分隔符后面不是数字就停**（说明指令已经结束）。分隔符含 `- _ － — / ／ 空格 制表 , ，、 : ：`。

**验证**（本地 mock）：

| 指令 | 结果 |
|---|---|
| `GDGJ-2-0` | `0x19 00` → `0x03 02`，loop=1 |
| `GDGJ-2-1` | `0x19 01` → `0x21 00-02`，loop=0 |
| `GDGJ-2-2` / `GDGJ-3-30` | **拒绝，一帧都不发**，报错说明只能写 0/1 |
| `GDGJ-2-7-1` | `0x21` 段 `02-07`（文件夹 2） |
| `GDGJ-4-0 请循环第 4 首` | 第 4 曲循环，参数没被后面的数字带歪 |

`cargo test` **29 passed**（新增 `only_zero_and_one_are_accepted`、`maps_folder_and_big_track`）。

### 「组合播放没生效」误判，导致重播 + 假报错 (v4.46)

**现象**：发 `GDGJ-2-1`（播一遍），弹「这台设备不支持「组合播放」，已退回「指定曲目」——部分机型这条指令会一直循环」，
而且实际又响了一遍。

**原因**：回退条件是 `!confirmed`，而 `confirmed` 只看「采样时是否正在播」。
提示音常常一两秒就播完，第一次采样落在 700ms、后面 1.5s/2.6s，很容易全是「已停止」
→ 误判成「设备不认 0x21」→ 补发 0x03 → 二次播放（还带循环）。

**改法**：

1. `sample_playing` 返回值加第 5 项 `heard`：只要 `0x70` / `0x42` / `0x43` 任一项回过值就算
   「设备看到了这条指令」，第一站采样从 700ms 提前到 **250ms**（短提示音也能抓到在播）。
2. 回退条件改成 `!confirmed && !heard`——**一个回包都没有**才补发 0x03。
   有回包但报停止 = 已经播完了，不再补。
3. 响应加 `heard`；前端文案改准：报停止时说「提示音短的已经播完了，听到过就不用管」，
   不再用「不支持组合播放」这种断言式措辞。

**验证**（本地 mock）：

| 场景 | 结果 |
|---|---|
| 有回包但 `0x42=0`（短提示音已播完） | 只发 `0x19 01` + `0x21 00-02`，**不补 0x03**，`heard=true, fallback=""` |
| 一个包都不回（真不认 0x21） | 采样 3 次后补 `0x19 01` + `0x03 02`，`heard=false, fallback="play_track"` |

`cargo test` 29 passed。

### v4.47（默认文件夹回到 1 + 找不到文件自动换文件夹）

- **两段式默认文件夹改回 1**：`GDGJ-2-1` 现在下发的 `0x21` 段是 `01-02`（文件夹 1）。v4.41 曾把默认改成 0（根目录），恰好他设备的音频在文件夹 1，于是「循环有声、播一遍没声」——`0x03` 不看文件夹，`0x21` 要看。要显式走根目录写 `GDGJ-0-2-1`。
- **`0x21` 之后回头看 160ms**：`write_frame` 原先只对 `group == "query"` 读回包，组合播放「不带反馈」就完全不读。设备若找不到文件回一帧 `0x40/06`，那帧会积在 socket 里，把紧随其后的 `0x70` 查询糊掉 → 界面只剩一句「设备当前报停止」。现在 `ArgLayout::Pairs` 也会读一小会儿（160ms，正常设备不吭声），并在挑帧时优先「本次命令字 → 0x40 错误码 → 第一帧」。
- **自动换文件夹重发**：`light_gdgj` 若发现回包含「未找到」/`0x40`，用另一个 folder（0↔1）再发一次 `combo_play`，响应 `fallback="folder"`，`missed_file` 透传。
- **前端只报真问题**：`fallback==="folder"` → 「这首不在原来的文件夹里，已自动换个文件夹重发」；只有 `playing===false && missed_file` 才提示「设备说找不到这首，平铺在根目录就写 GDGJ-0-N-1」；其余只弹 2.2 秒「已下发 · 已播完 / 循环已开」。
- mock 三场景验证：文件在文件夹 1 → 一次 `01-02` 成功 `playing=true`；文件在根目录 → `01-02` 被 `0x40` 拒后自动 `00-02` 成功、`fallback=folder`；两种都没有 → 两次被拒、`playing=false`、`missed_file=true`。29 passed。

### v4.48（"发了没反应"：按「真没响过」判定补发）

- 现场 `GDGJ-2-1` 完全没动静。解析没问题：`GDGJ-2-1` → 数字 `[2,1]` → 两段式 → `folder=1, track=2, times=1` → `combo_play "01-02"` → 帧 `7EFF0619000001FEE1EF`（关循环）+ `7EFF05210102FED8EF`（0x21 文件夹1 第2首）。
- 真正的问题是**判定**：设备收下了 `0x21`、却一路把 `0x42` 回 `0`（听见了不播）。v4.46 用 `!confirmed && !heard` 决定要不要补 `0x03`，这里 `heard=true`，于是既不补发、也不报错，前端只弹 2.2 秒「已下发 · 已播完」——看起来就是"没有任何反应"。
- 改判据：`sample_playing` 新增第 6 项 `ever_playing`（采到过 `0x70` 曲目号 > 0 或 `0x42 = 1` 才算真响过）。回退条件改为 `!confirmed && !ever`：
  - 真播过再停 → 是播完了，绝不补发（避免"又响一遍"）。
  - 从头到尾都是 0 → 补 `0x19 01` + `0x03 曲目`（全局曲目号，跨文件夹都能找到），`fallback="play_track"`，前端提示「这条它没播，已改用指定曲目重发」。
- 响应新增 `ever_playing`。mock 验证：正常播 → 只发 0x19+0x21、`ever=true` 不补发；收下不出声 → 补 `0x03 2`、`fallback=play_track`。29 passed。

### v4.49（指令简化：GDGJ-曲目 = 循环）

- **新主格式**：`GDGJ-1` = 第 1 首**循环**。少写一位，群里手打不容易错。
- 解析（`parse_gdgj_detail`）按数字个数分流：
  - 1 段 → `(folder=1, track=N, mode=0)` 循环 —— **新增**
  - 2 段 → `(1, track, mode)`，mode 只能 0/1
  - 3 段 → `(folder, track, mode)`
- `GDGJ-1` 的帧：`7E FF 06 19 00 00 00 FE E2 EF`（开单曲循环）+ `7E FF 06 03 00 00 01 FE F7 EF`（0x03 第 1 曲）。**走 `0x03` 全局曲目号，不看文件夹**——这正是最早"一按就响"的那条路，所以循环模式下文件夹写错也不会没声。
- **修了一个只在群消息里出现的 bug**：`on_message` 拼 `values` 时只给 `play_track` 传曲目号，`loop_track` 传空 → 后端 `unwrap_or(1)` 兜到第 1 首。群里发 `GDGJ-3` 其实在播第 1 首。现在两种 action 都传。
- 前端：placeholder 改 `GDGJ-1`，曲目区说明改「GDGJ-曲目 = 循环 / GDGJ-曲目-1 = 播一遍」，触发说明与提示条同步。
- 验证：`GDGJ-1` → `19 00` + `03 00 01`，`want_loop=true, playing=true`；`GDGJ-3` → `03 00 03`；`GDGJ-2-1` → `19 01` + `21 01-02`（不播则补 `03 00 02`）；`GDGJ-2-2` 仍被拒。29 passed。

### v4.50（曲目区改回「选曲目 + 选模式」下拉）

- 曲目区不再让人手打指令：`[第 N 首 ▾] [循环 / 播一遍 ▾] [下发]`，右侧仍是「停止 / 静音」。
- 选择器记住上次的值（`LT.gdgjSel`），界面每次重绘不会跳回第 1 首；曲目列表 1–60。
- 前端拼指令：模式「循环」→ `GDGJ-{曲目}`；「播一遍」→ `GDGJ-{曲目}-1`，仍走同一个 `/api/modules/light/gdgj`，后端不必改。群里发文本指令的行为完全不变。
- 截图为 1440×760 下实际渲染效果，验证下拉宽度 86/74px 不挤、hint 单行不折。

### v4.51（确保能播：循环改走固件原生 0x08 + 三级兜底）

- **根因**：指令表里本来就有「指定曲目循环 `0x08 00 曲目`」，但 `send_action` 早先把这个 key 劫持成自己拼的「`0x19 00` 开单曲循环 + `0x03` 指定曲目」两帧。v4.49/v4.50 现场都播不出来，就是这条自造路线不通。
- **改成**：`GDGJ-1` → 只发一帧 `7EFF0608000001FEF2EF`（`08 00 01`），设备自己循环。曲目 >255（`0x08` 参数只有 1 字节）才退回两帧走 `0x03`。
- **三级兜底**（`light_gdgj`，每一级都采样确认"真的响过"才停）：
  1. 循环：`0x08 曲目` → 不响 → `0x19 01` + `0x21 文件夹-曲目` → 还不响 → `0x19 01` + `0x03 曲目`
  2. 播一遍：`0x19 01` + `0x21 文件夹-曲目` → 不响 → `0x03 曲目`
- mock 四场景全通：只认 `0x08` → 一帧就播；不认 `0x08` 认 `0x21` → 自动补，`fallback=combo`；只认 `0x03` → 三路走完播出，`fallback=play_track`；播一遍认 `0x21` → 一次成功。四例 `playing=true, ever_playing=true`。
- 前端 `fallback` 提示统一成「这条指令它没播，已改用『组合播放/指定曲目』重发」。

### v4.52（理文提单：固定无头浏览器 + 逐步执行记录）

- **提单统一走无头浏览器**：`lmTicket` 请求固定 `headless: true`，查询不再弹 Chrome 窗口；「显示浏览器窗口」勾选只作用于「开始登录」。后端不变（`ticket_opt` 早就接 `headless` 参数）。
- **执行记录区**：提单卡片结果下方新增「执行记录」，把后端 `steps[]` 逐步摊开——序号、步骤名、该步耗时，以及这一步实际取到的东西（地址、页面标题、列表页 iframe、菜单状态、单号字段名、`HTTP 状态`、结果行数、表格类型、失败原因、后端 message）。失败步骤标红。生成函数 `lmStepsLog()` / `lmStepBits()`，样式 `.lm-log*`。
- **执行中**：请求返回前显示「无头浏览器执行中… 已用 x.x s」并每 200ms 刷新，避免十几秒毫无反馈。
- **顺带修**：ticket 截图原先只回本地文件路径，前端当 `src` 会空图；现同时回 `shot`（`data:image/png;base64,…`）与 `shotPath`（落盘留档，仍只留最近 30 张）。结果页截图现在能直接显示，点击放大。
- 验证：mock 七步数据渲染截图正常；`node --check` 通过；29 passed。

### v4.53（理文登录：组织下拉必须选 + 失败可自证）

- **现象**：点「开始登录」返回「登录失败 / 账号或密码没通过，页面还停在登录页」，最终地址是 `login.html?to=...&authCode=...`，截图是个空白登录页。
- **根因（两处叠加）**：
  1. 登录页的「组织」是**下拉选择**（Element 风格的只读 input + 弹层），旧脚本只往 `input[name*=org]` 塞值——只读框塞不进去，等于没选，服务端一律回“账号或密码错误”。前端字段又叫「组织编码（选填）」，用户自然没填。
  2. 成功判定只认菜单文字 `IT服务支持|基础服务支持`，菜单改名就误判成“密码错”。
- **改法**：
  - 抽 `build_login_js()`，登录/提单两处共用。组织走「点开下拉 → 在弹层里按文本匹配 → 点中」，精确匹配优先、双向包含次之；文本框才直接填。账号/密码用原生 value setter 触发 `input/change`，兼容 Vue/React 的双向绑定。
  - 账号类型按**可见文字**点「LM账号」，不再猜 `value`。
  - 提交前 dump 真实表单值（`account / pwdLen / org / orgPicked / method`）进 `steps[]`，执行记录里直接能看到“组织没选中”“账号框是空的”。
  - 组织匹配失败时，把下拉里的候选文本带回来（`orgOptions`），用户照着填。
  - 失败时抓页面 toast（`.el-message` / `.layui-layer-content` / `[class*=error]` 等）回 `pageErrors`，前端单独一栏展示。
  - `HOME_JS` 改为**离开登录页即成功**（`location.href` 不含 `login.html` 且无密码框），菜单只做加分项。
- 前端：字段改为「组织」（必填，提示填下拉里的公司名），登录/提单都加必填校验；`lmStepBits()` 增加账号框/密码长度/组织/是否选中/登录方式/提示/可选项；登录失败横幅下增加「页面上的报错提示」。
- 验证：mock 登录页（只读 input + 弹层选项 + 域账号/LM账号 radio）跑真实注入脚本，输出 `acc=LM036531, pwdLen=7, org=广东理文造纸有限公司, method=false`，四项全中；`node --check` 通过；29 passed；8899 已重启。

### v4.54 / v4.55（理文登录：账号触发单位自动带出，不再硬选组织）

- **现场补充**：登录页填完账号后，系统会**自动带出单位**（组织），不需要人去下拉里选。
- **v4.54**：登录失败时把登录表单的 HTML（去 script/style、截 6KB）回传 `formHtml`，前端放在「登录页结构」折叠块里可复制——解决内网环境开发侧看不到页面、只能按截图猜选择器的问题。
- **v4.55（关键）**：
  1. 填完账号立即 dispatch `blur`（Element 的自动带出是在 blur/change 后发请求），然后**轮询等组织框出现值，最多 3.5 秒**，带出来了就以它为准，不再去点下拉。
  2. 组织逻辑改成三档：自动带出且与手填一致/手填为空 → 直接用；自动带出但手填不一致 → 试着下拉改选，选不到保留自动值并记 note；完全没带出 → 才走下拉手选。
  3. 提交前再等 250ms，确保单位回填落到模型里。
  4. 前端「组织」改为**可留空**（标签「组织（自动带出）」），去掉必填校验；只有自动带出不对时才需要手动覆盖。
- 验证：mock 页模拟「blur 后 600ms 才回填单位」，注入真实脚本跑出 `acc=LM036531, pwdLen=7, org=广东理文造纸有限公司, method=false`——说明它会等回填、不会提前提交；29 passed；8899 已用新二进制重启（旧进程 SIGTERM 不退出，需 SIGKILL）。

### v4.56（理文执行结果：一键复制的诊断信息）

- 登录结果与提单结果底部各加一块「诊断信息」，右上角「复制诊断信息」按钮写入剪贴板（不可用时自动选中文本让用户 Ctrl+C）。
- 文本内容按顺序：版本/时间/执行方式/耗时/成败/stage → 说明 → 最终地址与标题 → **表单实测值**（account / pwdLen / org / orgPicked / method）→ 页面报错原文 → 提示（notes，含「单位自动带出：xxx」「组织没匹配到」）→ 下拉可选项 → 逐步记录（每步 ok/ms 与关键字段）→ **登录页元素清单** → 页面正文截断。
- lmFormOutline() 把 6KB 的 formHtml 用 DOMParser 压成一行一条的元素清单（如 [input] id=account placeholder=请输入账号 class=el-input__inner），内网环境开发侧看不到页面时，靠这段就能确定选择器；比整段 HTML 好读，也方便直接粘贴。
- 目的：用户点一次、复制一段，就能把现场（字段是否进去、单位有没有带出、页面报什么错、DOM 长什么样）完整带回来，不用反复描述。

### v4.57（理文登录：等页面真加载完 + 真实键盘输入 + 抓登录接口）

**真机诊断（v4.56）把范围收窄了**：表单四项全对（`account=LM036531 pwdLen=6 org=广东理文造纸有限公司 orgPicked=true method=LM账号`），但 27s 后仍回到 `login.html?to=...&authCode=...`，页面正文还是登录表单。也就是**填是对的、提交没被服务端接受**，问题在“怎么填/怎么点”，不在“填了什么”。

三处改法：

1. **等页面真正就绪**：新增 `LOGIN_READY_JS`（readyState=complete + 密码框可见 + 登录按钮可见），新增 `open_login_page()`——先等落到 `login.html`（配置里写 `index.html` 时会被服务端 302 到 login.html?to=...&authCode=...，旧代码在重定向中途就开填），再**静置 1.5s** 让 Vue 挂载、事件绑定、首屏接口跑完。这一步直接对应“抢在跳转中间填表”的隐患。
2. **密码改用 CDP 真实键盘输入**：`build_login_prep_js()` 只负责清空并 `focus()` 密码框，字符由 `Input.insertText` 输入，再用 `PWD_LEN_JS` 读回长度校验；长度不符才退回原生 setter（`pwdVia` 记录走了哪条）。原来的 `setVal` 对账号有效（能触发单位带出），但对受控的密码组件可能只改了 DOM、没进模型——这类“DOM 有、state 空”的失败，服务端只会回“账号或密码错误”。
3. **点登录更稳**：`LOGIN_SUBMIT_JS` 优先点**表单内**文本为「登录/登陆/提交」的元素（旧版按文本长度排序取第一个，可能点到 tab 或标题），回传按钮信息（tag/class/文本/是否在表单内/坐标）；点完 2s 还没离开登录页，就用 `Input.dispatchMouseEvent` 在按钮坐标**补一次真实鼠标点击**（有些框架忽略合成 click）。

配套诊断增强（内网环境开发侧连不上理文，只能靠现场回传）：

- **登录接口记录**：prep 阶段给 `fetch` / `XMLHttpRequest` 挂钩子，把 URL、方法、状态码、请求体、响应体记进 `window.__LM_NET__`，随失败结果回传 `netLog`。请求体里 `password` 值被替换成 `***`，只保留“是否含密码字段”和 body 长度。**这条能一眼区分“密码真错”和“请求根本没带密码”**——前者看服务端 `code/message`，后者看 `pwd` 与长度。
- **账号类型读回真实状态**：点完「LM账号」后遍历 `input[type=radio]`，报告实际 `checked` 的那个值（`true`=域账号、`false`=LM账号），不再只记录“我点过”。
- **验证码检测**：有 `验证码/captcha` 输入框或验证码图片时明确提示“无头方式过不去”，避免继续在密码上打转。
- 诊断文本与结果页都加「登录接口请求」块（默认展开），文案为：“判断是凭证错，还是根本没提交”。

验证：

- `LOGIN_READY_JS` / `LOGIN_SUBMIT_JS` / `PWD_LEN_JS` / prep 四段脚本抽出后用 `node --check` 全通过。
- 新增 `#[cfg(test)] mod live_check`（`#[ignore]`）：起本地 mock 服务（账号 blur 后 700ms 回填单位、radio 默认不选、点登录发 XHR 且不跳转），跑**真实 `login_probe`**，断言 `account/pwdLen=6/pwdVia=keyboard/method=LM账号/org 自动带出`、失败分支 `state=login`、`netLog` 里有 `/api/login` 且 `status=200`、`bodyLen>0`、`resp` 含 `code`。跑法：`cargo test mock_login_flow -- --ignored --nocapture`。
- 29 passed（live_check 默认 ignore）；8899 已用新二进制重启，`/js/liman.js` 含 v4.57。

**未验证项**：真机（Windows exe）仍需重新打包跑一次。若新版仍失败，诊断里现在能直接看到：`pwdVia`（密码怎么进去的）、`登录按钮`（点到哪个元素）、`登录接口`（服务端返回的 `code/message`）——按这三点即可判定是凭证问题、还是页面交互问题。

## v4.58（理文登录：只认可见密码框 + 三档输入 + 空密码自愈）

真机 v4.57 诊断的决定性信息有三条，指向同一个根因：

- `pwdVia=setVal` + `密码框没拿到焦点` —— 真实键盘输入没落到框里；
- 页面正文出现 **「密码不能为空」** —— 这是页面自己的表单校验，说明 Vue state 里密码是空的；
- `--- 登录接口 ---` 里**只有** `getUserOrganizationList`（带出单位），**没有任何 `/login` 请求** —— 提交被前端校验拦住，请求根本没发出；
- 另外 `打开登录页 ms=32234`（等满 30s 才“就绪”），说明 `LOGIN_READY_JS` 判就绪用的密码框选错了对象。

结论：页面上不止一个 `input[type=password]`（「单点登入」区块里那个是隐藏的），`querySelector` 按文档顺序取到了隐藏框——密码填进隐藏框、就绪判断永远为假、可见框始终为空。

改法：

- **所有密码框选择统一改成「可见优先」**：`PWS.find(i => i.offsetParent !== null) || PWS[0]`，涉及 `LOGIN_READY_JS`、`LOGIN_SUBMIT_JS`、`PWD_LEN_JS`、prep 与 setVal 兜底共 5 处；prep 回传 `pwCount/pwVisible/pwRect`。
- **密码输入改三档兜底**：真实鼠标点密码框坐标（`click_point`，用 `pwRect`）→ `Input.insertText` → 长度不符就清空后**逐字符 keyDown/keyUp**（`type_text`，能覆盖只监听键盘事件的自研校验）→ 仍不符才用原生 setter。`pwdVia` 记录 `keyboard / keys / setVal`。
- **空密码自愈**：提交后 2s 若仍不在首页，且页面文本出现「密码不能为空 / 请输入密码」之类（`PAGE_HINT_JS`），就清空重敲密码再提交一次，`pwdVia=keys-retry`，再等 2.2s 复查。
- **诊断增强**：`pageHint` 回传页面自己弹的校验文案；失败信息直接写「登录没通过：页面提示「密码不能为空」」；诊断文本新增 `密码框: 共 N 个，可见 M 个`、步骤里带 `ready/pwCount/pwVisible/pwdVia/hint`。
- `open_login_page` 的步骤回传 `pw`（`{count, visible}`），一眼看出页面到底几个密码框。

验证：`cargo check` / `cargo build` 通过；mock 流程测试 `pwdLen=6`、`pwdVia=keyboard`、`ready=true`、`pwCount=1`、`pwVisible=true`、`netLog` 有 `/api/login` 且 200；`cargo test` 29 passed；8899 已重启（pid 变更），`/js/liman.js` 含 v4.58，`/` 35 处 `?v=4.58`。

**未验证项**：真机仍需重新打包 exe 跑一次。若仍失败，诊断里 `密码框: 共 N 个，可见 M 个` 与 `pageHint` 能直接区分两种情况——M=0（页面上没有可见密码框，选择器还要再改）或 `pageHint` 为空且 `netLog` 有 `/login`（那就是凭证真错）。

## PDF 批注（仿 WPS「批注」模式）

模块 key `pdf`，cargo feature `pdf`，前端入口 `?page=pdf`。

**范围**：只做批注，不做 PDF 编辑。打开、翻页、缩放、划词高亮、批注卡、批注模式、隐藏批注、批注管理、导出。

**渲染**：前端 `pdf.js 3.11.174`（`frontend/vendor/pdfjs/`，本地文件，不依赖 CDN，单文件 exe 也能用）。
每页一个 `.pd-sheet`：底层 `<canvas>`（`devicePixelRatio` 上限 2，避免 4K 屏爆内存）+ 透明 `textLayer`（划词用）+ 高亮层 + 引线 SVG + 卡片容器。

**坐标**：批注存的是**归一化比例**（0~1，相对页宽/页高），缩放、换设备都不会偏。
`pdMergeRects` 先把 pdf.js 的逐字符矩形并成整行——子集字体的 PDF 会一个字符一个 rect，不合并高亮会变成一串小方块。

**交互**：

- 「高亮文本」：选中文字即加黄色高亮，不建卡片（纯标注）。
- 「批注模式」：选中文字直接建卡并聚焦输入框，`Cmd/Ctrl+Enter` 提交。
- 点已有高亮 → 展开/补写批注；右侧虚线引线从高亮右端连到卡片，卡片同一列自动避让。
- 隐藏批注：高亮、卡片、引线一起隐藏（`PDFV.hideAnnots`）。
- 批注管理：右侧 296px 面板，按页排序，点条目跳转并闪烁定位。
- 开关面板 / 窗口变化时 `pdFitWidth()` 自动选缩放，保证「纸张 + 批注轨」都放得下。

**存储**（sidecar，不动原 PDF）：

- 文件：`<数据根>/.platform_data/pdf/{id}.pdf`，索引 `index.json`。
- 批注：`{id}.annots.json`，结构 `[{id, page, rects[], text, note, author, time}]`。
- 接口：`POST /upload?name=`（body 直接是字节）、`GET /files`、`GET /file/:id`、`DELETE /file/:id`、`GET|PUT /annots/:id`。
- 单文件上限 200MB（`DefaultBodyLimit`），批注 JSON 20MB。
- 选择 sidecar 而不是写 PDF 标注：原件不被改坏、签名不失效、一份 PDF 可以多轮批注；代价是「WPS/Adobe 直接打开看不到批注」，要那种效果得另做导出（写 `/Highlight`、`/Text` 标准 annotation）。

**示例文档**：`frontend/vendor/sample.pdf`（Chrome `--print-to-pdf` 生成的中文两页文档），首次进入自动上传并打开，空库时也有东西可看。

**截图验证的坑**：`chrome --headless --screenshot` 会卡在 `page.render()`——pdf.js 的分片渲染靠 `requestAnimationFrame`，无头环境的 rAF 不推进。`index.html` 里加了 `?pddebug=1` 时把 rAF 换成 `setTimeout` 的补丁；正式截图走 `scripts/shot_pdf_annot.py`（CDP + 真实等待），不要用 `--screenshot`。

**验证**：`cargo check/build` 通过；截图 `shots/pdf-annot.png`（两行高亮 + 引线 + 卡片）、批注管理面板、模块广场卡片均正常；刷新后批注从 sidecar 读回。

### 导出 XFDF（与 WPS / Adobe 互通）

WPS 的「导入批注」只认 **FDF / XFDF**，不认 TXT，所以工具栏「导出批注」做成两项：XFDF（给阅读器）和 TXT（给人看）。

转换要点：

- **坐标系**：本模块存归一化比例（0~1，左上原点），XFDF 要 PDF 用户空间（pt、左下原点）。`pw = rec.width / zoom` 就是页面 pt 宽（A4 实测 594.96×841.92）。
- **页码**：XFDF `page` 是 0 基，页面上是 1 基，导出时减 1。
- **QuadPoints**：`coords` 必须是 8 个数，顺序 左上、右上、左下、右下；`rect` 是 `left,bottom,right,top`。
- **日期**：`D:YYYYMMDDHHmmSS+08'00'`，带时区，否则 WPS 里时间会显示成 UTC。
- **中文**：文件按 UTF-8 写，`<contents>` 直接放中文，需要做 XML 转义。

已知限制：

- 跨行批注会拆成多条 `<highlight>`（PDF 单条注释只有一组 QuadPoints，Adobe 自己也这么拆），内容重复。
- 页面带 `/Rotate 90/180` 时坐标会偏——pdf.js 的 viewport 已经旋转，而 XFDF 要未旋转的页面空间，目前没做逆变换。
- 只导高亮+内容，不导「引线卡片」——那是阅读器 UI，PDF 标准里没有。

### v4.60（导出「带批注的 PDF」：WPS 打开即见，无需导入）

XFDF 要用户手工「导入批注」多一步，v4.60 加了一条直接把批注写进 PDF 本体的路：工具栏「导出批注 ▾」第一项「带批注的 PDF」。

实现（`src/modules/pdf.rs` 的 `export_annotated` / `build_annotated`，路由 `GET /api/modules/pdf/export/:id`）：

1. 读原件字节 + sidecar 批注 JSON；
2. `lopdf::Document::load_mem` 解析（加密/损坏直接报错，不产出半成品）；
3. 每条批注生成两样东西：
   - **高亮** `/Subtype /Highlight`：`/QuadPoints` 放**所有行的四边形**（每 8 个数一组），`/Rect` 取并集 → 跨行批注在 WPS 里是一条，不是两三条；`/C [1 0.839 0]` + `/CA 0.45`（#FFD600 半透明）；`/T` 作者、`/Contents` 批注内容、`/M` 日期、`/NM` 唯一名、`/F 4` 可打印；
   - **红色虚线引线 + 右侧便签图标**：都画进页面内容流（`q … RG 1 w [3 2] 0 d … m … l S Q` 画线，黄色小矩形 + 三条白线画便签）。**便签是图形，不是注释**——早先写成 `/Subtype /Text` 注释，WPS 把它和高亮当成两条批注，一条批注显示成两个卡片。同页多条按纵向错开，不叠在一起。
4. `doc.add_object()` 拿到对象 id，push 进页面字典的 `/Annots`（原来是间接引用也展开成直接数组）；
5. `save_to()` 输出到内存，以 `application/pdf` + `Content-Disposition: attachment` 返回。

关键细节：

- **中文必须 UTF-16BE + BOM**（`Object::String(bytes, StringFormat::Hexadecimal)`），否则 WPS/Adobe 里是乱码。
- **不写 `/AP` 外观流**：PDF 规范要求阅读器按 `/QuadPoints` + `/C` 自行绘制高亮，实测 Chrome(PDFium) 正常显示，因此不生成外观流。
- **坐标**：`pw = CropBox 宽`，`x = x0 + r.x*pw`，`y = y0 + ph - (r.y+r.h)*ph`，即归一化比例 → 用户空间 pt。
- **引线的坑（重要）**：Skia 生成的 PDF，页面内容流开头有一个**全局 `cm`**（`.24 0 0 -.24 0 841.92 cm`，0.24 倍缩放 + 垂直翻转），它不在 `q` 里，`Q` 撤不掉。`/Contents` 是数组时所有流按一条流拼接，追加的流会继承这个 CTM，直接按 pt 画线会缩到页面左上角。解决：`initial_ctm_inverse()` 解出首条流的 `cm` 求逆（这份文档是 `4.1667 0 0 -4.1667 0 3508`），追加流开头先 `Q Q Q Q` 清栈再乘这个逆矩阵，然后才用标准页面坐标画。若首条流不是以 `cm` 开头（cm 在 `q` 内），则不补偿。
- **`/Rotate ≠ 0` 直接拒绝**：前端坐标是"已经旋转后的显示坐标"，逆变换没做，宁可报错（提示改用 XFDF）也不产出位置偏移的文件。
- **原文件不动**：导出是重写一份新 PDF，已签名的原件不会失效。

验证数据（示例文档「项目变更说明」）：

- 原件 258,795 B → 带批注 245,581 B；
- Chrome(PDFium) 打开：`PCR变更之后总人力：…` 两行黄色高亮 + 红色虚线连到右侧黄色便签图标，位置与界面完全对应（`shots/pdf-annotated-chrome.png`）；
- 一条批注只产生一个注释对象：页面 `/Annots` 只有 1 个引用，文件里 `/Subtype/Highlight` 1 个、`/Subtype/Text` 0 个（便签是画上去的图形）；
- pdf.js 解析到 1 条注解：`Highlight`，`contents=注意变更内容`、`title=李延平`、`color=255,214,0`、`rect=[63,302.3,511.3,341.6]`；
- QuickLook(PDFKit) 不画任何注释（连高亮都不画），不能用于验证注释渲染。

界面截图：`shots/pdf-export-menu.png`（导出下拉三项：带批注的 PDF / XFDF / TXT）。

已知限制：WPS 里卡片文字仍是它自己的批注气泡样式——PDF 里写中文文字必须内嵌字体，卡片的圆角/头像/多行排版做不到 1:1；要像素级一致只能把卡片在浏览器渲染成 PNG 再贴图。

### v4.62（版本管理与 PDF 文档比对）

一份文档变成一条版本线：上传的新文件先落成「待确认版本」，比对确认后才转正。

**数据模型**

```text
PdfDoc     { id, name, versions: [PdfVersion], current, pending, size, annots, updated }
PdfVersion { v, file, size, at, label }
```

- 文件命名：v1 沿用 `{id}.pdf`（老数据不用搬），v>=2 是 `{id}.v{n}.pdf`，待确认的是 `{id}.pending.pdf`；
- 批注随版本：v1 是 `{id}.annots.json`，v>=2 是 `{id}.v{n}.annots.json`；
- `load_index()` 会把只有 `size/name` 的老记录就地补成 `versions:[{v:1}], current:1`，升级后数据不用迁移。

**接口**

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/api/modules/pdf/version/:id` | 上传待确认版本（不覆盖当前版） |
| POST | `/api/modules/pdf/version/:id/commit` | 转正：`v = max(versions, current) + 1`，成为当前版 |
| DELETE | `/api/modules/pdf/version/:id` | 放弃待确认版本 |
| GET | `/api/modules/pdf/file/:id?v=n` / `?v=pending` | 取指定版本 / 待确认版本 |
| GET / PUT | `/api/modules/pdf/annots/:id?v=n` | 指定版本的批注 |

提交时会用 `std::fs::copy` 把上一版的批注复制给新版本。批注坐标是归一化的，版式变化不大时位置仍然对得上；不复制的话用户会以为批注丢了。

**比对（纯前端，`frontend/js/pdf.js`）**

1. 两栏：左当前版、右待确认版，各自用 pdf.js 渲染整份 PDF，按可滚动高度比例做页面级同步滚动；右侧 268px 固定差异面板；
2. 取文字 `pdExtractText()`：每页按 y 聚行、按 x 排序拼行，然后去空白（断行/字号/行距不同都不产生差异）、`normalize("NFKC")`（PDF 里有些字取到康熙部首码位如 `⼈` `⽉`，归一后才能与普通文本对齐）、抠掉页码片段（`第n页/共m页`）；
3. 差分：全文当成一条字符串，用 Myers（diff-match-patch 的 bisect 实现）求字符级差异，间隔 ≤ 6 的相邻差异合并成一条；
4. 兜底核查：某条差异若「删掉的文字在新文件里仍然存在」（`indexOf >= 0`），视为算法次优，不报；
5. 展示：每条差异给出旧/新两行，变化片段包 `<mark>`（红底=旧、绿底=新），标注页码，点击跳到对应页。

**为什么按文字不按版式**：先做过「段落块」比较，段落切分靠行距阈值，而阈值随文档行高（1.5 / 1.95 / 2.0）漂移，同一篇文档报出 23 条伪差异。改成字符级对齐后降到 6 处，再补上合并与兜底核查，最后只剩真改动。

**踩过的坑**

- 页脚和标题会挤在同一行（`position: fixed` 在分页处错位），整行剔除会把标题一起删掉，所以只能抠页码片段；
- 正则里写「页」匹配不到「⻚」（U+2EDA，部首补充区，NFKC 不转），要用字符集；
- 行级 LCS 会把「一行拆成两行」当成两处改动，必须再做「组内拼接后相等就跳过」的判定；
- Myers 输出不保证最小，第 2 页标题被误报过一次「删除」，靠第 4 步挡掉。

**验证数据**（示例文档「项目变更说明」，2 页）

- v1 → v2：改副标题、测试线加 2 名、新增数据线、两周→三周、测试 5→6 人月、新增数据 2 人月 → 报 6 处，全部命中，无伪差异；
- v3 → v4：提前三周→四周、测试 6→7 人月 → 报 2 处（`shots/pdf-compare.png`）；
- 提交 v4 后：徽标 `v4`、待确认条消失、批注从上一版继承 1 条且位置仍对得上（`shots/pdf-version-saved.png`）。

**已知限制**：扫描件（没有文字层）比不出内容，只能靠两栏图肉眼对比；加密 PDF 打不开；只比文字，不比图片、表格线和批注。

### v4.63（加一层项目：项目 → 一份 PDF → 多个版本）

原来的列表直接把 PDF 当顶层，一份文档一条版本线。实际用起来对不上：一个客户/一次上线是一个项目，项目里的那份 PDF 会反复改。现在结构是三层。

**模型**：`PdfDoc` 就是项目，加一个 `pdf_name` 字段区分「项目名」和「PDF 文件名」，`versions` 仍是这个项目的版本线。一个项目只放一份 PDF，所以 `versions` 最多一条线，不需要第二层文档 id。

- 新建项目时 `versions` 为空、`current` 为 0，卡片显示「待上传」；
- 给空项目传 PDF（`POST /api/modules/pdf/doc/:id/file`）就是它的 v1，之后换文件一律走「上传新版本」；
- 老数据迁移：只有 `size > 0` 且没有 `versions` 的记录才补 v1，空项目不会被补出假版本（这一条一开始漏了，结果新建项目立刻变成「已经有 PDF」）。

**接口**

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/api/modules/pdf/project` | 新建项目（只给名字） |
| PUT | `/api/modules/pdf/project/:id` | 改项目名 |
| POST | `/api/modules/pdf/doc/:id/file?name=x.pdf` | 往空项目传第一份 PDF（= v1） |
| DELETE | `/api/modules/pdf/file/:id` | 删项目（连同所有版本文件与批注） |

**界面**

- 进 PDF 模块先看到项目列表（`frontend/js/pdf.js` 的 `pdRenderHome`）：项目名、`vN` 徽标、`PDF 文件名 · 大小 · 更新时间 · 批注数`；没传文件的项目显示「待上传」，有待确认版本的项目多一个橙色「待确认 vN」标记；
- 卡片 hover 出「改名 / 删除」，点卡片进工作台；
- 工作台左上角是「‹ 项目」返回，标题显示项目名，后面跟浅灰色 PDF 文件名；版本徽标、上传新版本、比对、批注全部不变；
- 空项目点卡片直接弹文件选择器，选完就进工作台。

这样「先建项目、再放 PDF、再攒版本」的顺序和实际操作一致，删项目也能一次清掉所有版本文件。

验证：建「招商银行 · 上线」→ 传 `需求说明书.pdf`（v1）→ 上传新版本比对报 2 处 → 放弃待确认版本，项目回到 v1（`shots/pdf-projects.png`、`shots/pdf-project-work.png`、`shots/pdf-compare.png`）。


## v4.64 取消高亮（2026-12-15）

问题：划出高亮后找不到取消入口。原因有两层——(1) 原来单点高亮就把它转成 draft（弹出批注输入卡），想取消得先"取消"卡片；(2) 窄窗口下批注卡片渲染在纸张右侧 `W + 26` 处，会被裁到视口之外，用户看不到任何删除按钮。

改动（都在前端，后端无接口变化）：

- **单击纯高亮＝选中，不再自动进编辑态**：`pdOpenCard` 去掉"非批注模式也强制 draft"，只有批注模式（`PDFV.annotMode`）下单击才继续写批注；
- **选中的高亮右上角挂 ✕**：`pdDrawPageAnnots` 里只在第一个 rect（`ri === 0`）挂 `<b class="pd-hl-x">`，绝对定位 `right/top:-9px`、17px 红圆白叉，`z-index:6` 压住文字层；
- **底部浮出操作条**：新增 `pdSelBar()`，在 `pdDrawAllAnnots` 末尾调用，`position:fixed` 贴视口底部居中，显示「高亮/批注 · 第 N 页 + ✕ 取消高亮（删除批注）」。这是窄窗口下的主入口——它不跟纸张走，永远在视口内；
- **键盘删除**：`document keydown` 里 Delete / Backspace 删除当前 `PDFV.activeId`，输入框和 textarea 内不拦截；
- **侧栏批注管理**：每条 hover 出 ✕（`.pd-item-del`）；
- `pdDelete` 补 toast（有正文说「已删除批注」，纯高亮说「已取消高亮」）并刷新侧栏；
- `pdBackHome` 清 `activeId` 并移除操作条；`pdSelBar` 自身也检查 `#pd-work` 是否可见，避免切模块后残留。

顺手修的：`pdCommit` 里选 textarea 用的 `.pd-proj[data-id]` 是之前全局改名事故留下的，已改回 `.pd-card[data-id]`；批注卡片容器 `pd-projs` 也改回 `.pd-cards`（否则批注卡样式全丢）。

验证：项目 `sap`（`1a277cb2c369461`，pdf `______  副本.pdf`，v1）里那条"副本"高亮，选中后底部出现「高亮 · 第 1 页 / ✕ 取消高亮」（880×760 窄窗口同样可见，`shots/pdf-unhighlight.png`；宽窗口选中态见 `shots/pdf-hl-selected.png`）；点删除后 `PDFV.annots` 归零、`GET /annots/...?v=1` 返回 0 条，确认已落盘（测试后已用备份数据还原）。

已知限制：批注卡片本身仍按 `W + 26` 定位，极窄窗口下会被裁出视口；取消/删除已不依赖卡片，但编辑长批注仍建议拉宽窗口。


## v4.65 批注模式下划不了词（2026-12-15）

现象：打开「批注模式」后，在 PDF 上拖选文字没有任何反应，不出卡片、不出高亮。

根因有两个，都出在 `pdOnMouseUp` / 高亮层：

1. **空草稿把后续划词全挡住了**。原代码有一句 `if (PDFV.annots.some((a) => a.draft)) return;`——只要内存里存在一条没写完的草稿，之后每次划词都静默 return。而这条草稿恰恰是"点一下已有高亮"制造出来的（旧 `pdOpenCard` 会把纯高亮强制转成 draft），卡片又渲染在纸张右侧视口外，用户根本看不见它的存在，于是表现为"批注模式彻底失灵"。现在允许多条草稿并存（草稿本来就不落盘，`pdScheduleSave` 只在非 draft 时触发，刷新即消失），不再互相打断。
2. **高亮层吃掉了鼠标**。`.pd-hl` 是 `pointer-events: auto`，在有高亮的文字上按下鼠标时事件落在高亮 div 上，浏览器不会启动文本选择。现在 `.pd-sheet.mode-annot .pd-hl { pointer-events: none }`——批注模式下高亮不接鼠标，随便在高亮区域里继续划词；取消高亮改用底部操作条 / 侧栏 / Delete 键（v4.64 已有）。

配套：

- `pdOnMouseUp` 新建草稿后调 `pdFocusCard(id)`：把卡片 `scrollIntoView` 并聚焦 textarea。之前卡片在视口外，用户以为"点了没反应"；
- 批注模式下不再在高亮上画 ✕（此时高亮不接鼠标，画了也点不到，只会多一个红点）；
- 底部操作条文案分三态：`新批注 · 放弃这条` / `批注 · 删除批注` / `高亮 · 取消高亮`；
- `.pd-selbar` 的 `bottom` 从 26px 抬到 96px，避开 toast（原来两条黑色浮层叠在一起）。

验证（`/tmp/cdp_drag*.py`，CDP 真实鼠标事件，不靠脚本直接改 state）：在项目 `sap` 第 1 页开批注模式，从文字左端拖到右端，`PDFV.annots` 1→2、新条目 `draft=true`、卡片 `inView=true`；连续两次划词得到 2 张错开的卡片（`shots/pdf-annot-drag.png`）；在 textarea 里写「这里要跟采购确认单价」再点「批注」，落入 `annots` 的 note 字段、卡片转为正式批注（`shots/pdf-annot-commit.png`）。测试后已用备份还原用户原有批注。


## v4.66 撤销选中 / 撤销标注（2026-12-15）

问题：高亮模式下拖选生成高亮后，或者点中一条已有高亮后，**没有任何"退出来"的办法**——点空白处不清选中态，Esc 没绑，只能刷新页面。另外高亮是一划就落盘，划错了也没有回退。

改动（纯前端）：

- **Esc**：清空 `PDFV.activeId` + `window.getSelection().removeAllRanges()`，只取消选中，高亮本身保留；
- **点别处取消选中**：新增 `document mousedown` 监听，落点不在 `.pd-hl / .pd-card / .pd-selbar / .pd-item / .pd-side / .pd-toolbar / .pd-verbar / .pd-pending` 里就清 `activeId`。用 mousedown 而不是 click，是为了让下一次拖选在干净状态下开始；
- **Cmd/Ctrl+Z 撤销**：新增 `PDFV.hist` 栈（上限 50），只记两类操作——`pdOnMouseUp` 新建标注时压 `{type:"add", a}`，`pdDelete` 删除时压 `{type:"del", a, idx}`（`JSON` 深拷贝一份，防止撤销时引用的对象已被就地修改）。`pdUndo()` 反向执行：撤销 add 就是移除，撤销 del 就是插回原索引。`pdPushHist` 在 `PDFV.undoing` 为真时跳过，避免撤销动作自己被记进栈；
- 撤销后统一重绘 + `pdScheduleSave`，所以撤销本身也会落盘。

验证（`/tmp/cdp_undo2.py`、`/tmp/cdp_undo3.py`，走 CDP 真实鼠标/键盘事件）：高亮模式下在第 1 页拖选「变更之后总人力：PCR」那一行 → `annots` 1→2、底部条出现「高亮 · 第 1 页 ✕ 取消高亮」；按 Esc → `activeId` 清空、底部条消失、`annots` 仍是 2（高亮没被删）；按 Cmd+Z → `annots` 回 1、历史栈清空、再按提示「没有可撤销的操作」。另一路：`pdDelete` 删掉唯一一条（0 条），Cmd+Z 后原 `id` 与 `text` 都恢复（`shots/pdf-undo.png`）。


## v4.67 去掉底部操作条，只留 Ctrl+Z（2026-12-15）

用户反馈：底部那条「高亮 · 第 1 页 ✕ 取消高亮」浮层多余，"只需要 Ctrl+Z"。

改动：删除 `pdSelBar()` 及 `.pd-selbar*` 全部样式、`pdDrawAllAnnots` 里的调用、`pdBackHome` 里的清理、`mousedown` 白名单里的 `.pd-selbar`。取消标注重新收敛为「⌘/Ctrl+Z 撤销最近一步 + 高亮右上角小红叉就地删 + Delete 键」三条，界面不再有常驻浮层。

**踩到的坑（值得记）**：第一次删这坨代码时用 `s.index(注释起点)` 到 `s.index("function pdDelete")` 整段截掉，而 v4.66 的 `pdPushHist` / `pdUndo` 正好被插在 `pdDelete` 前面，于是连撤销函数一起删了。`node --check` 只查语法，查不出"函数未定义"，表现是划词后 `PDFV.annots` 加了但 `activeId` 没设、红叉不出现、Ctrl+Z 无效（`pdPushHist` 抛 ReferenceError 中断了后续语句）。已补回两个函数并复测：拖选 → 高亮 1→2、红叉出现、无浮层；Esc → 只清选中；⌘Z → 回落 1 条并提示；再按提示「没有可撤销的操作」。

回归数据：删代码那次测试在 `sap` 项目里留下 2 条垃圾高亮（`amxo79epp1` 副、`amxo7bfow25` 总人力），已用备份还原为原来的 1 条（`amxo5se072`）。


## v4.68 文本选择太难用（2026-12-15）

现象：高亮模式下划词命中率很低，尤其在这份脱敏 PDF 上（"XXXXXXXX"、"副本"这种大字、字距大），经常划半天选不上。

根因三条：

1. **高亮层吃鼠标**：`.pd-hl` 是 `pointer-events: auto`，在已有高亮的行上按下鼠标起不了选区。改成全局 `pointer-events: none`——高亮纯装饰，鼠标永远穿透到文字层；
2. **只有压到字形上才能起选**：pdf.js 的文本层是逐字 `<span>`（这份文档 41 个），span 之间有空隙，落在空隙或页面空白处时浏览器不会开始选择，所以"从哪开始拖"非常挑位置；
3. **横向拖一条线选不中**：如果按矩形框选，高度为 0 的框命中不了任何字。

改动：

- `.pd-hl { pointer-events: none }`，同时 `.pd-hl` 的 `cursor:pointer` 去掉，光标交回文字层（`text`）；
- **新增拖框选择**（`pdMarq` 三件套：mousedown / mousemove / mouseup）：在 `.pd-sheet` 上按住拖动会画一个蓝色选框（`.pd-marquee`），松手时把选框命中的字符（`textLayer span` 的 clientRect 与之求交）统一生成一条标注；
- **两条路并存**：从字形上起拖 → 走浏览器原生选区（精确到字符），`pdOnMouseUp` 保持原逻辑；从空白/字间起拖 → 走框选。mouseup 时以"有没有非空原生选区"判断该用哪条，不会重复建；
- 选框高度最小 16px、宽度最小 8px：横向拖一条线也能命中整行，且视觉上看得见；
- 抽出 `pdAddAnnot(pageNo, normRects, text)`，原生选区和框选共用建标注、入撤销栈、保存的逻辑；
- 高亮右上角的小红叉删除（高亮不接鼠标后它已点不到）；**侧栏「批注管理」改为列出全部标注**（含纯高亮，显示"（纯高亮）"），计数也改为全部标注数——删除任意一条改从这里删；
- 顺带发现：同一处反复标注会半透明叠加，叠到第三四条时底下的字几乎看不见。目前没做去重，属已知限制。

验证（`/tmp/cdp_marquee*.py`，CDP 真实鼠标拖动）：从行首左侧 18px 空白起拖到行尾 → 生成 "PCR变更之后总人力：" 高亮；在已有高亮 "XXXXXXXX" 上横向拖 → 生成一条新的 "XXXXXXXX" 高亮（证明高亮不再拦鼠标）（`shots/pdf-marquee.png`）。测试产生的标注已用备份还原，项目仍是原来的 1 条。


## v4.69 去掉「高亮文本」功能（2026-12-15）

用户要求：不再单独做"只高亮不写字"，标注只保留批注一种。

改动：

- 工具栏删除 `#pd-t-hl`「高亮文本」按钮；`pdTool` 只剩 `annot` 一个分支（toggle 批注模式）；
- `PDFV.annotMode` 默认改 `true`、`PDFV.tool` 改 `"annot"`：进文档就能直接划词写批注，「批注模式」按钮亮着；点一下关掉 = 纯阅读（`pdOnMouseUp` 开头 `if (!PDFV.annotMode) return`，此时可以正常拖选、复制文字）；
- `pdAddAnnot` 的 `draft` 恒为 `true`：划词一定出批注卡，写内容点「批注」保存，点「取消」则整条丢弃（黄块一起消失）；
- 新建批注前先清掉之前没写字的空草稿 `!(x.draft && !x.note)`，避免连划几次留下多张空卡；
- `pdRenderPage` 里给 sheet 加 `mode-annot`（默认开启时十字光标）；
- 旧数据里的纯高亮（`/Contents` 为空的那种）仍然会被渲染，也能在「批注管理」里删掉，只是新增不了。

验证（`/tmp/cdp_nohl2.py`）：项目 `sap`（新 id `1a277ff62f1f294`，用户中途重建过，旧 id `1a277cb2c369461` 已失效）里，`#pd-t-hl` 不存在、`annotMode=true`；拖选 "XXXXXXXX" → `annots` 0→1、`draft=true`、批注卡出现在视口内并聚焦（`shots/pdf-annot-only.png`）。草稿不落盘，服务端仍是 0 条。

注意：`/tmp/anno_backup.json` 备份的是已删除的旧项目，已无意义；当前项目由用户自建，测试未写入任何数据。


## v4.70 批注卡互相覆盖（2026-12-15）

现象：页面上先后加两条批注，第二条卡片盖住第一条底部的「取消 / 批注」按钮（截图里红箭头处）。

根因：`pdDrawPageAnnots` 排卡片纵坐标用的是**固定步进**——`cursor = y + 96`。而实际卡片高度是 115~170px（头部 + 正文 + footer + 引文块），96px 的假设直接导致后一张往前压。

改动：

- 排布改成**先建后量**：先把这一页所有"有卡片"的批注建出来 append 到 `.pd-cards`，再按 top 顺序逐个读 `offsetHeight` 定位，`cursor = y + el.offsetHeight + 10`；位置记进 `yOf[id]`，引线（`.pd-leads` 的 path/circle）在第二遍用同一份 y 画，保证线和卡对得上；
- `.pd-card textarea` 从 `min-height:54px; resize:vertical` 改成 `height:62px; resize:none; overflow:auto`——原来是用户随手一拖就把卡片撑高，撑高又不重排，下面的卡立刻被压。现在卡片高度可预测，写长批注在框内滚动，全文在右侧「批注管理」里看。

验证（`/tmp/cdp_stack.py`，往页面注入 3 条位置相近的批注，不落盘）：卡片 top/height 依次 306/115、431/95、937/95，相邻两卡间距 10px，`overlap=no`；第三条在页面底部（y=0.90），没有被前两条推下来（`shots/pdf-card-stack.png`）。


## v4.71 换一处批注时收走上一张空草稿（2026-12-15）

需求：划第一处 → 弹出批注框但没写字 → 再去划第二处时，第一处的空框和它的高亮要自动消失，不要留下两张空卡。

实现：把清理动作收进 `pdAddAnnot`（所有新建标注的唯一入口）最前面：

```js
PDFV.annots = PDFV.annots.filter((x) => !(x.draft && !x.note));
```

- 只有「草稿且一个字都没写」的才收走，写了内容还没点「批注」的不会被误删；
- 之前这句话只写在 `pdOnMouseUp`（原生选区那条路）里，框选走 `pdMarqueeToAnnot` → `pdAddAnnot` 就漏了，所以"从空白拖框"换位置时仍会留下旧空卡。现在统一到 `pdAddAnnot`，两条路一致，`pdOnMouseUp` 里那句删除。

验证（`/tmp/cdp_replace.py`，CDP 真实鼠标）：清空内存里的标注 → 在第一行拖框（不写字）→ `annots=1 / cards=1`；再把第二行拖框 → `annots` 仍是 1、文本只剩第二行的、`.pd-hl` 也只有 1 条（`shots/pdf-draft-replace.png`）。草稿不落盘，服务端仍是 0 条。


## v4.72 导出只留一个按钮（2026-12-15）

需求：不要下拉菜单（带批注的 PDF / XFDF / TXT 三项），只留一个「导出」，点下去默认就是带批注的 PDF。

改动：

- 工具栏 `div.pd-export` + `div#pd-export-menu` 三个条目 → 单个 `<button class="pd-tool" onclick="pdExportPdf()">导出</button>`；
- 删掉 `pdToggleExport`、菜单的 document click 关闭逻辑、`pdXmlEscape`、`pdXfdfDate`、`pdBuildXfdf`、`pdExportXfdf`、`pdExportText`（约 110 行），以及 CSS 的 `.pd-export` / `.pd-menu*`；
- `pdExportPdf` 里去掉菜单引用，仍是「先 `pdSaveNow()` 落盘 → GET `/api/modules/pdf/export/:id?v=n` → blob 下载 `<文件名>-带批注.pdf`」。

验证：工具栏只剩 1 个导出按钮、`#pd-export-menu` 不存在（`shots/pdf-export-single.png`）。后端链路自检（临时项目，测完已 DELETE）：建项目 → 传 `v1.pdf` → PUT 一条批注 → `GET /export/:id?v=1` 返回 `200 application/pdf`、245,383 B、文件头 `%PDF-1.4`、`/Highlight` 1 个、`/Subtype/Text` 0 个——一条批注在 WPS 里只显示一条，不会拆成"高亮 + 便签"两条。


## v4.73 上传后先「待保存」，点保存才成为 v1（2026-12-15）

需求：上传文件不要立刻变成 v1。先给一个「保存」按钮，点了才存成 v1；之后往同一项目再传新文件，保存后成为 v2；切回 v1 能看原来的版本。

后端（`src/modules/pdf.rs`）：

- `upload_into`（项目首次上传）不再直接写 `versions=[v1]`，而是落到 `pending`（`{id}.pending.pdf`，`d.pending = Some(PdfVersion{v:1})`），`size` / `pdf_name` 照常记，`current` 留在 0。返回体加 `pending: true`。
- `commit_version` 本来就按 `max(versions).max(current)+1` 算新版本号，`versions` 为空、`current=0` 时自然算出 1，所以「保存为 v1」不用改判断。
- 批注复制加了同路径保护：首版 `old_v=0`、`new_v=1`，而 `annot_path_v` 对 `v<=1` 都解析成同一个 `{id}.annots.json`，`std::fs::copy(a, a)` 会先截断再读、把文件清空。现在 `prev_annot == next_annot` 时跳过复制，只统计条数。
- `put_annots` 允许在 `current=0 && pending.is_some()` 时写入：版本号按 1 算、存在性校验看 pending 文件。这样「待保存」阶段加的批注，点保存后原地保留成 v1 的批注。
- `load_index` 的老数据迁移加了 `d.pending.is_none()` 条件——否则刚上传的（`versions` 空、`size>0`）会被当成老数据补出一个假 v1，`commit` 时直接跳到 v2。`current==0 且已有版本` 时取 `max(v)` 而不是硬写 1。
- `discard_version` 在 `versions` 为空时把项目退回「待上传」：清 `size`、`pdf_name`、`updated`。

前端（`frontend/js/pdf.js`）：

- 新增 `PDFV.unsaved = pending && !current`：打开项目时算一次。`pdOpenDoc` 的预览地址在 `unsaved` 时取 `?v=pending`，否则 `?v=<current>`。
- `pdVerBadge`：`unsaved` 显示「待保存」（title 说明点保存才成版本），否则 `vN`。
- `pdVerBar`：`unsaved` 时标题「新上传的文件（尚未保存）」、副标题「…确认无误后保存为 v1」、保存按钮文案「保存为 v1」、隐藏「比对差异」（没有旧版本可比）；有版本时维持「待确认新版本 vN / 保存为新版本」。
- `pdOpenProject`：`versions` 空但 `pending` 有文件时直接打开预览，不再弹文件选择框。
- `pdExportPdf`：`unsaved` 时提示「先点『保存为 v1』再导出」。
- 项目卡片：`versions` 空 + 有 `pending` 显示橙色「待保存」标签（原来只写「待上传」），有版本且有 `pending` 才显示「待确认 vN」。

验证（临时项目，测完已 DELETE）：建项目 → 传 `v1.pdf` → 列表 `current=0 / versions=0 / pending.v=1`，`?v=pending` 返回 200、258,795 B；`PUT /annots?v=1` 成功；`commit` → `v1`、258,795 B、1 条批注原地保留；再传 `v2.pdf` + `commit` → `v2`、266,825 B、批注继承 1 条；`?v=1` 仍返回 258,795 B（旧版可回看）。界面：`shots/pdf-unsaved.png`（待保存条 + 保存为 v1）、`shots/pdf-save-v1.png`（保存后徽标 v1、黄条消失）、`shots/pdf-pending-v2.png`（再传一版：待确认 v2 + 比对差异回归）、`shots/pdf-compare-v2.png`（两栏比对仍报 6 处差异）。


## v4.74 导入 Word（.docx）并显示修订与批注（2026-12-15）

需求：导入文件时也能导 Word；Word 里开了「以嵌入方式显示所有修订」的那种效果（插入带下划线、删除带删除线、批注用气泡贴在行右侧）在本系统也要照样显示。

后端（`src/modules/pdf.rs`）：

- `PdfDoc` 加 `kind`（`pdf` / `docx`，老数据为空按 pdf）。项目层的版本、待确认、批注条数全部复用，Word 走同一套。
- `detect_kind(&body)`：`%PDF` → pdf；`PK\x03\x04` 且包里能找到 `word/document.xml` 的字节串 → docx；其余拒收。三处上传（`upload` / `upload_into` / `upload_version`）都改用它，老 `.doc` 直接不收。
- `upload_into` / `upload_version` 加类型一致性校验：PDF 项目里不能混传 Word，反之亦然（提示「这个项目里是 PDF 文件，新版本也得是 PDF」）。
- `download` 按 kind 给 Content-Type（docx 用 `application/vnd.openxmlformats-officedocument.wordprocessingml.document`），否则浏览器会把 Word 当 PDF 下载。
- `export_annotated` 对 docx 直接返回 400「Word 文档暂不支持导出带批注的 PDF」，不做半成品。
- `strip_ext` 统一剥 `.pdf` / `.docx` 当默认项目名。

前端新增 `frontend/js/docx.js`（零依赖，不引 JSZip）：

- ZIP：自己读 EOCD → 中央目录 → 本地头，store 直取，deflate 用浏览器自带 `DecompressionStream("deflate-raw")`。
- XML：`DOMParser`，按 localName 走 `w:p` / `w:r` / `w:t` / `w:delText` / `w:tbl`，命名空间不参与判断。
- 修订：`<w:ins>` 里的 run 标 `ins`，`<w:del>` 里的（文字在 `w:delText`）标 `del`，其它标普通；`w:rPr` 取粗体/斜体/字号（sz 是半磅，≥28 才放大）。
- 批注：`w:commentRangeStart/End` 圈的范围记到范围内容上，`w:commentReference` 段末落一个 `.dx-anchor`；`word/comments.xml` 取作者、日期、内容。
- 渲染：`.dx-wrap` 两列 —— 左 `.dx-paper`（794px 白纸，A4 宽）/ 右 `.dx-rail`（气泡轨）。气泡按锚点的 y 定位，逐条往下排避免互相压住；锚点上标黄圈序号，和气泡一一对应。
- 「隐藏标记」= Word 的「无标记」：`.dx-hide` 下删除文字不显示、插入恢复黑字、气泡与序号一起收起。

前端 `frontend/js/pdf.js` 接入：

- `pdOpenDoc` 按 `meta.kind` 分派：docx 走 `pdOpenDocxView()`（取字节 → `DOCX.load` → `DOCX.render`），pdf 仍走 pdf.js；打开时给 `.pd-bar` 加/去 `dx-mode`，Word 模式下页码、缩放、批注模式、批注管理都隐藏，只留项目 / 上传新版本 / 版本徽标 / 隐藏标记 / 导出。
- 上传校验换成 `pdAcceptable(f)`（`.pdf` / `.docx`，`.doc` 明确拒绝并提示另存为 .docx），两个文件选择器的 accept 一并改。
- 导出的 tooltip 与提示在 Word 下改为「请直接在 Word 里查看/导出」。
- 比对：`pdCompare` 在 docx 时转 `pdCompareDocx()` —— 两版各自 `DOCX.load` + 渲染到栏内（`transform: scale` 塞进列宽，宿主高度按缩放后高度设），文本差异仍走原来那套 `pdBuildDiff`（取最终稿文本，批注不参与），差异项页码显示「全文」。
- 项目卡片副标题前面加 `Word · `，区分类型。

验证（`/tmp/mk_docx.py` 造的两份带修订 + 批注的 docx，测完项目已 DELETE）：
- 上传 `docx1.docx` → `kind=docx`、待保存 → 保存 v1，下载 `200` + Word 的 Content-Type、2,867 B。
- 打开：4 处插入、3 处删除、2 条批注，工具栏只剩 5 个控件（`shots/word-revisions.png`）。
- 点「隐藏标记」：删除的文字与气泡一起消失，插入变黑字，即最终稿（`shots/word-final.png`）。
- 传 `docx2.docx` → 两栏各自渲染，差异列表报 2 处（2 名→3 名、季度末→季度初），批注改动不计（`shots/word-compare.png`）。
- PDF 回归：`sap` 项目仍走 pdf.js，3 页正常、工具栏无 `dx-mode`（`shots/pdf-regress.png`）。


## v4.75 Word 里能删内容，导出后 WPS 里也是修订（2026-12-15）

需求：在系统里删掉一段文字，界面要像 WPS 那样显示成红色删除线；导出以后用 WPS 打开也要能看到这条删除修订（接受修订后文字消失）。

做法：把"删除"当成一次本地修订记下来，导出时写成标准的 `<w:del>`。

前端（`frontend/js/docx.js`）：

- 每个 `<w:r>` 按文档顺序发一个稳定 `rid`，渲染时包一层 `<span class="dx-r" data-rid>`，这样选区能落到具体的 run 上。
- `edits` 形如 `{ rid: [[start, end], ...] }`，偏移是相对该 run 的字符下标。`applyCuts` 把 run 文本按区间切成「保留 / 删除」两段，删除段套 `.dx-del`（`shots/word-delete.png`、`shots/word-delete2.png`）。
- 导出 `exportBytes()`：重新解析一份干净的 DOM（编号与界面一致），按 rid 找到 `<w:r>`，把删除区间拆成新的 run 节点 —— 删除段包 `<w:del w:id w:author w:date><w:r><w:delText>`，保留段仍是 `<w:t>`；其余 zip 部件原样带过去，只替换 `word/document.xml`。
- 写 zip 自己实现（store 模式 + CRC32 + 中央目录 + EOCD），不引压缩库；Word/WPS 认这种未压缩包。
- 顺手把 run 文本的 `xml:space="preserve"` 写上，否则首尾空格会被 Word 吃掉。

前端（`frontend/js/pdf.js`）：

- 打开 Word 时先 `GET /api/modules/pdf/docx-edit/:id` 取回上次的删除，再渲染。
- 选中正文按 `Delete` / `Backspace` → `pdDocxDeleteSelection()`：用 `Range.intersectsNode` 找受影响的 run，用 `Range.setEnd` 量出起止偏移，累到 `edits`，立刻重渲染（红删除线），500ms 防抖 `PUT` 回服务端。
- `Ctrl+Z` 在 Word 模式下走 `pdDocxUndo()`（`PDFV.docxHist` 存 `edits` 快照，上限 40）。重新打开时若已有删除，栈底放一个空状态，一次 Ctrl+Z 回到原稿（`shots/word-undo.png`：4 处 → 3 处）。
- 「导出」在 Word 模式下改为 `pdExportDocxFile()`：生成 `xxx-带修订.docx` 下载。

后端（`src/modules/pdf.rs`）：

- `GET/PUT /api/modules/pdf/docx-edit/:id`，存 `{id}.docx.edit.json`（`{edits, author, updated}`，上限 4MB，只允许 docx 项目）；`remove` 时一起清掉。

验证（`/tmp/docx1.docx`，测试项目已 DELETE）：
- 选中「测试与交付」的「测试」按 Delete → `edits={"8":[[0,2]]}`，界面 4 处删除（3 处文档自带 + 1 处新删）。
- 导出 6,449 B：`zipfile.testzip()` 通过、5 个部件齐全、`document.xml` 里 4 个 `<w:del>`，新增的是 `<w:del w:id="8001" w:author="在线审阅" w:date="…"><w:r><w:delText xml:space="preserve">测试</w:delText></w:r></w:del>`，`commentRangeStart/End` 位置原样保留；`xml.dom.minidom` 解析通过，`textutil -convert txt` 能读出全文（接受修订后「测试」已消失）。
- Ctrl+Z：`{8:[[0,2]]}` → `{}`，删除线从 4 处回到 3 处。
- 局限：含制表符/换行的 run 不拆（避免拆坏版式）；PDF 仍是高亮批注，不做这种"真删"。

## v4.76 审阅人姓名可改（批注 / 修订署名）

之前 Word 的删除修订固定署"在线审阅"，PDF 批注署"我"，都不能改。现在工具栏「导出」左边有一个小按钮：人形图标 + 名字（`shots/word-who.png`）。

- 点一下就地变输入框（`shots/word-who-edit.png`），回车或点别处保存，Esc 取消，最多 24 字。
- 默认值 `李延平`，改过的存在 `localStorage["pd-author"]`，下次打开还是它。
- 一个名字两处通用：Word 的 `<w:del w:author>` 和 PDF 批注的 `/T` 都取 `PDFV.author`。
- 改名时如果当前 Word 项目已经有删除标记，会立刻重新 PUT 一次 `docx-edit`，把服务端记录的署名一起换掉；导出也用当前名字，所以旧删除也会显示成新名字。
- 只影响"我"这一侧；文档里原本别人写的修订，导出时仍保留他们各自的名字（实测：`太阳是我搓圆的` 三条不变，新删的一条是 `王小明`）。

验证（`/tmp/docx1.docx`，测试项目已 DELETE）：工具栏显示 `李延平` → 改成 `王小明` → 选中「用例」按 Delete → 导出 6,489 B，zip 校验通过，4 条 `<w:del>` 里新增那条是 `<w:del w:id="8001" w:author="王小明" w:date="…"><w:r><w:delText xml:space="preserve">用例</w:delText>`。

## v4.77 Word 里能直接新增内容，悬停看是谁改的（对齐 WPS）

之前只能删、不能加。现在 Word 预览的正文是可直接编辑的：点一下正文定位，直接打字，新打的字立刻变成红色带下划线的「插入修订」（`shots/word-ins.png`）。鼠标停在红字或红删除线上，弹出和 WPS 一样的小提示框：谁、什么时候、插入还是删除、改了什么（`shots/word-ins-tip.png`）。

数据模型：`ins = { rid: [{ pos, text, at }] }`，`pos` 是相对该 run 原文的字符偏移，同一位置连续输入合并成一条。和删除一起存进 `{id}.docx.edit.json` 的 `ins` 字段。

渲染（`docx.js`）：`layoutRun()` 同时吃删除区间和插入点，按原文字符推进，遇到插入点先吐插入片段再吐原字符，产出 `{t, k:"txt"|"del"|"ins", at}` 序列；`.dx-ins` 红字 + 红下划线，`.dx-del` 红删除线，两者都带 `data-who` / `data-at` / `data-k` 供悬停提示用。

输入（`pdf.js`）：

- `.dx-paper` 在 Word 模式下 `contenteditable`，但输入不受浏览器摆布：`beforeinput` 里拦掉回车、格式、粘贴（转为纯文本），删除键自己处理；真正的字符让浏览器插进 DOM，然后 `input` 里拿「当前 DOM 文本」跟「模型期望文本」做一次前后缀 diff，多出来的部分就是新插入的字，落进 `ins` 后整篇重渲染，再把光标放回插入段末尾。
- 光标状态是 `{rid, pos, afterIns}`，`pos` 一律是原文偏移。显示偏移 ↔ 原文偏移的换算靠 `pdDocxShowToModel` / `pdDocxCaretDom`，所以点在被删的字、插入的字上都能定位到正确位置。
- 退格优先删自己新加的字（删空了就把这条插入去掉），再往前才把原文标成删除线。
- 选中一段直接打字 = 替换：被覆盖的原文标删除，新打的字标插入。
- 连续打字的撤销合并成一步（1.2 秒内的输入共用一次快照），`Ctrl+Z` 一次退回上一段状态。
- 「隐藏标记」时关掉 contenteditable，避免在最终稿上误改。

导出：`splitRun()` 现在同时生成 `<w:del>` 和 `<w:ins>`，`w:date` 用插入时记录的真实时间，`w:author` 用当前审阅人。其余部件原样带过。

验证（`/tmp/docx1.docx` 建的测试项目，已 DELETE）：中段插入「这是我新增的内容」→ `ins={"15":[{"pos":5,...}]}`，界面红下划线；段末插入「（新增一句）」→ `ins[17]`；连续输入「！好的」合并成一条；`Ctrl+Z` 两次分别回到「这是我新增的内容」和空；导出 6,785 B，zip 校验通过，`<w:ins w:author="王小明" w:date="…">` 两条、`<w:del w:author="王小明">用例` 一条，文档原有的 4 条插入、3 条删除署名不变；`textutil -convert txt` 读出的最终稿里新增文字都在、「用例」已消失。

局限：只能改文字，不能新增段落（回车被拦）、不能加粗斜体；含制表符或图片的 run 不参与拆分（导出时跳过）。

## v4.78 修：新增的内容要能一个字一个字删掉

**现象**：在正文里新加一段内容后按退格，整段新内容一次全没了，不能逐字改。

**原因**：每输入一个字就把整篇重新渲染一次（`box.innerHTML` 重来），重建后 `document.activeElement` 掉到了 `BODY`——键盘焦点不在文档上了。于是后续的退格不再产生 `beforeinput`，我们那套「逐字删」根本没被调用，浏览器按自己的规则处理，把整个 `.dx-ins` 段落一口吃掉。

**修法**：

- `pdRenderDocxAgain()` 在重建前记下焦点是否在 `#pd-doc` 里，重建后调用 `pdDocxPlaceCaret()` 把焦点和光标一起放回去（`paper.focus({preventScroll:true})` 再 `setStart/setEnd`，先聚焦再定位，否则 focus 会把光标顶到开头）。
- `pdDocxPlaceCaret()` 自己也先补一次聚焦，防止从别处调进来时光标没处落。
- 选区删除后把光标放回删除起点（`firstRid / firstPos`），删完能直接接着打字，不用再点一下。

**验证**（真实键盘事件，CDP `Input.dispatchKeyEvent` / `Input.insertText`，`shots/word-ins-backspace.png`）：
- 插入「，新增的重要内容」→ 焦点始终在 `.dx-paper`（`activeElement` = DIV）。
- 连按两次退格：`ins` 从「，新增的重要内容」→「，新增的重要内」→「，新增的重要」，一次一个字。
- 再往下按会先把新加的字删干净，然后才开始把原文标成删除线（注释：`ins` 条目删空即移除）。
- 输入「a」「b」「c」三个字符也各自合并进同一条插入，撤销仍是一步。


## v4.90 / v4.91 修：新增的内容在 WPS 里只剩第一个字

**现象**：系统里第二段显示「这是一片测试文档，新增的重要内容」整句红下划线，导出后用 WPS 打开只剩紫色的「，」，「新增的重要内容」整段不见。

**排查**：抓 `GET /api/modules/pdf/docx-edit/1a27824691a912d`，服务端存的 `ins` 只有 `{"3":[{"pos":8,"text":"，"}]}` —— 后面 8 个字从来没进过模型。也就是说问题不在导出，而在输入那一步：字进了 DOM（所以界面是红的），没进修订记录。

**根因**：`input` 事件里 `e.isComposing` 为真就直接 return（为了不打断输入法组字）。用中文输入法整句上屏时，这一句的所有 `input` 都发生在组字期间，全部被跳过；组字结束时浏览器不会再补一次 `input`，于是这一句只在 DOM 里。逗号之类直接按键输入的字符不受影响，这就是「只有第一个字进了记录」的原因。

**修法（v4.91）**：

- 新增 `compositionend` 监听：组字一结束就补一次 `pdDocxAfterInput()`（`setTimeout 0` 等 DOM 落地），把刚上屏的整句按前后缀 diff 吸收成插入修订。
- 新增 `focusout` 监听：光标离开正文（点工具栏、点右侧批注栏）时如果 DOM 和模型还有差异，调 `pdDocxSweepDom()` 收尾。无差异时不动 DOM，没有副作用。
- `pdDocxSweepDom()`（v4.90）保留作为导出前最后一道兜底：遍历所有 `.dx-r`，把 `textContent` 与 `pdDocxShown(rid)` 不一致的部分（多的算插入、少的算删除）吸收进模型，再重渲染并保存。

**验证**（用户文档副本 `测试文档.docx` 建的 `zz导出` 项目，已 DELETE）：

- 模拟输入法整句上屏（文字直接落进 DOM + 派发 `compositionend`）：`ins` 由 `{}` 变成 `{"3":[{"pos":8,"text":"，新增的重要内容"}]}`，服务端同步存上，界面整句红下划线（`shots/word-ins-ime.png`）。
- 模拟「字只在 DOM、模型没记」的现场再导出：`DOCX.exportBytes` 前被 sweep 吸收，导出 49,705 B，`zipfile.testzip()` 通过，`document.xml` 可被 `minidom` 解析。
- 导出包里有 `<w:ins w:author="李延平">，新增的重要内容`（整句），文档原有的 `<w:del w:author="太阳是我搓圆的">文档` 署名不变；`textutil -convert txt` 读出「这是一片测试文档，新增的重要内容」（`shots/word-ins-export.png`）。


## v4.92 修：打完字按回车，光标跳回输入的开头

**现象**：在段末新增内容后按回车，光标一下跳回这段新文字的**最前面**，接着打的新字就跑到句子开头去了。

**原因**：`pdDocxCaretDom(el, pos, afterIns)` 负责把「原文偏移 + 是否在插入片段后面」换算成 DOM 里的光标位置。它一趟遍历文本节点，`if (counted + len >= pos) return [node, pos - counted]` 这句在遇到插入片段**之前**就先命中了——原文长度为 8、`pos` 也是 8，第一个原文节点就 `8 + 8 >= 8` 成立，直接返回「原文第 8 个字之后」，也就是插入片段前面。`afterIns` 的 `tail` 分支永远走不到，因为循环已经 return 了。

回车只是把它暴露出来：回车时 `beforeinput` 的 `insertParagraph` 被拦掉（不支持新增段落），浏览器顺手把光标规整了一次，`selectionchange` 用错误的位置更新了 `PDFV.docxCaret`，随后任何一次重渲染都按这个位置放光标，于是光标留在插入片段的开头。

**修法**：

- `afterIns` 为真时先单独扫一遍，找到 `pos` 这个位置上的插入片段，直接返回该文本节点的末尾；找不到才退回原来的普通定位。
- 普通定位分支里跳过空文本节点（`len > 0` 才参与比较），避免光标落到空 `span` 上。

**验证**（`测试文档.docx` 副本建的 `zz回车` 项目，已 DELETE）：

| 步骤 | 光标显示偏移（段内） | `PDFV.docxCaret` |
| --- | --- | --- |
| 输入法整句上屏「，这是新增的一句」 | 16（段末，插入文字之后） | `{rid:3, pos:8, afterIns:true}` |
| 按回车 | 16，不动 | 同上 |
| 再打一个「好」 | 17 | 同上 |

`ins` 一直是 `{"3":[{"pos":8,"text":"，这是新增的一句好"}]}`，服务端同步；界面里新文字始终在段末（`shots/word-enter-fix.png`）。

顺带说明：段内任意位置（原文中间、删除线中间、插入片段中间）点一下再打字，定位仍走 `pdDocxCaretDom` 的普通分支，这次改动没有影响。


## v4.93 修：在被删除的文字上没法新增内容

**现象**：文档里本来就带删除线的字（Word 的 `w:del`，「测试文档」里的「试」「档」），点进去接着打字，界面一点反应都没有，看着像根本不能输入。

**排查**：抓服务端的数据，`ins` 其实已经写进去了（`{"2":[{"pos":1,"text":",asdf adsfnh"}]}`、`{"4":[{"pos":1,"text":",这是，阿斯顿…"}]}`）——**输入和保存都成功了，是渲染丢了**。`paraHtml()` 里对「文档里本来就删掉的 run」走的是 `if (baseDel) parts = [{t: r.t, k: "del"}]`，只输出删除文字，`ins` 里挂在这个 rid 上的插入内容根本没参与排版，所以屏幕上看不到，用户自然以为打不进去。

导出那条路同样断的：`splitRun()` 开头 `if (rEl.parentElement 是 w:del/w:ins) return null;`，这类 run 一律跳过，插入内容也不会出现在导出的 docx 里。

**修法**：

- 渲染（`docx.js` 的 `paraHtml`）：`baseDel` 也走 `layoutRun(r.t, [[0, len, 原删除时间]], adds)`，删除文字保持删除线，插入文字按 `pos` 插进对应位置，前后各生成一个 `.dx-del` 片段。这样「试」后面打出来的字就显示为红色下划线插入。
- 导出（新增 `splitDelRun`）：把原来那个 `w:del` 拆成「`w:del` 前半 + `w:ins` 新字 + `w:del` 后半」，正是 Word/WPS 自己保存这种编辑的方式；`w:del` 的作者、时间沿用原修订的（`getAttributeNS(NS_W, "author")`，注意不是 `"w:author"`，写错了会把原作者覆盖成当前审阅人）。如果那个 `w:del` 里除了这个 run 还混着别的东西，就不硬拆，只把 `w:ins` 挂到它后面，文字不丢。
- 编辑（`pdf.js`）：`pdDocxBackspace` / `pdDocxDeleteForward` 在 `data-deldoc="1"` 的 run 上不再叠一层删除记录（本来就删了，反复叠只会攒脏数据）。

**验证**（用用户那份新 `测试文档.docx` 副本，把用户当时的 `edits`/`ins` 原样灌回去，`zz插入` 项目，已 DELETE）：

| 检查项 | 结果 |
| --- | --- |
| 界面第一段 | 「测」+「试」(删除线) + 「,asdf adsfnh」(红色下划线插入) |
| 界面第二段 | 「这是一片测试文」「档」删除线 + 「,这是，阿斯顿…」红色下划线插入（`shots/word-deldoc-ins.png`） |
| 再往里打「ABC」 | `ins["4"].text` 追加成 `…asdfa"ABC`，渲染成一个 `.dx-ins`，服务端同步（`shots/word-deldoc-type.png`） |
| 导出 50,297 B | `zipfile.testzip()` 通过；`document.xml`：`<w:del w:author="太阳是我搓圆的">试</w:del>` + `<w:ins w:author="李延平">,asdf adsfnh</w:ins>`，第二段 `<w:del>这是一片测试文</w:del><w:del>档</w:del><w:ins>,这是…</w:ins>`；原作者一个没被覆盖，`minidom` 解析通过 |

**顺带的收益**：用户在这次修复前打进去、当时看不到的那些字，数据一直都在，刷新页面后就会正常显示出来，不用重打。


## v4.95 读文件自带的批注：WPS 里标过的，导进来也看得见

**现象**：在 WPS 里给 PDF 划了高亮、写了批注，上传成新版本（sap v3）后，系统里只有页面内容里压进去的那点痕迹（几个黄图标、红虚线），批注一条都列不出来，「批注管理 0」。

**原因**：系统只显示存在自己 `{id}.annots.json` 里的批注，**从来没读过 PDF 文件本身的注释**。WPS 加的批注写在 PDF 的 `/Annots` 里（这个文件有 3 个 `/Highlight`、2 个 `/Ink`、4 个 `/Popup`），pdf.js 渲染页面时默认不画注释层，我们也没去取，所以全丢。

**修法**（`pdf.js`，v4.95）：

- 每页渲染完调 `pdLoadPdfAnnots(n, page, viewport)`，用 `page.getAnnotations({intent:"display"})` 取注释，保留 `Highlight / Underline / StrikeOut / Squiggly / Text / FreeText / Ink / Square / Circle / Stamp / Caret`。
- 坐标：优先用 `quadPoints`（高亮一行可能有多个四边形），没有就用 `rect`，经 `viewport.convertToViewportRectangle()` 换成页面像素，再 `pdNormRects()` 归一化 —— 和本系统自己的批注同一套坐标，缩放后跟着页走。
- 内容：`contentsObj.str`（批注文字）、`titleObj.str`（作者）、`modificationDate`（`D:YYYYMMDDHHmm` 转成本地时间）。
- 数据放独立的 `PDFV.fileAnnots`，界面显示处统一走 `pdAllAnnots()`（本系统的 + 文件里的）：高亮层、右侧卡片、侧栏列表、计数、跳转都合并；**保存和导出只认 `PDFV.annots`**，文件里的批注不会被写回、也不会被当成自己的批注导出。
- 只读：卡片和列表上用「来自文件 / 文件」标签替掉删除按钮，点高亮只高亮不进入编辑态。
- 手绘类（`Ink / Square / Circle / Line`）用描边而不是填充，免得糊住下面的字。

**验证**（sap v3，`______  副本.pdf`，3 页）：

| 页 | 读到的批注 | 界面 |
| --- | --- | --- |
| P1 | Highlight「副本批注」，作者「我」，2026-12-15 12:48 | 「副本」上黄色高亮 + 右侧卡片（带「来自文件」） |
| P3 | Highlight 1 条 + Ink 2 条，作者「太阳是我搓圆的」，2026-12-14 21:53/21:54 | 「PCR变更之后总费用」黄高亮 + 两处手绘圈描边 |

顶部「批注管理」从 0 变 4，侧栏 4 条都在，滚动到 P3 位置正确（`shots/pdf-file-annots.png`）。

注意：`pdCountText()` 是给这种情况加的轻量计数刷新（只改数字，不重排页面），避免每页加载批注都触发 `pdFitWidth` 抖动。

## v5.0 Word 审阅：批注 + 修订一起进右侧栏，可按关键字筛

**这一版解决的问题**：Word 里以前只能删字、加字（修订），批注只能看文件自带的、看不了也没法写；批注和修订分散在「页面内气泡」和「右边什么都没有」两处，和 WPS 的审阅窗格完全对不上。

**改法**

- 后端（`src/modules/pdf.rs`）：`docx-edit` 的读写多一个 `comments` 字段（数组），和 `edits` / `ins` / `author` 一起存 `{id}.docx.edit.json`；校验：`edits`/`ins` 必须是对象、`comments` 必须是数组。
- 加批注（`pdf.js`）：工具栏「加批注」→ `pdDocxAddComment()` 读当前选区，按 `.dx-r[data-rid]` 逐个算位置（`pdOffsetIn` + `pdDocxShowToModel` 换算成原文偏移），右侧顶出草稿框（引用原文 + 输入框 + 取消/批注，⌘/Ctrl+Enter 提交）；`pdDocxCommentSave()` 写进 `PDFV.docxComments`，同一 rid 同一区间再写就是**改内容**（不会留一条看不见的重复批注）。
- 右侧审阅栏（`pdRenderSideWord` / `pdSideWordCollect`）：批注（文件自带的 + 本系统新加的）和修订（删除/插入）按正文顺序排在一起，每条带类型标签（批注 / 删除 / 插入，蓝/红/绿左边线）、作者、时间、内容；条目不在 `.dx-rail` 气泡 DOM 上做数据源了，直接读 `docxComments` + `model.comments`，气泡缺失也不会漏条。
- 筛选：侧栏搜索框 `#pd-side-q` 按关键字过滤，命中范围包括内容、作者、类型词（敲「删除」「插入」「批注」都能筛）；标题后面显示「命中 / 总数」。
- 悬停提示：正文里鼠标停在被删、被插、被批注的字上，出 `#dx-tip` 浮层「作者 时间 删除/插入/批注: 内容」——和 WPS 的悬停提示一致。
- 视觉对齐 WPS：批注范围 `.dx-cmr` 淡蓝底 + 蓝色虚线下划线；页面内的气泡列 `.dx-rail` 和序号锚点 `.dx-anchor` 停用（右侧栏已接手），否则字会被 15px 占位撑开。
- 导出（`docx.js`）：`DOCX.exportBytes` 多收 `comments`。没有 `comments.xml` 就新建，同时补 `word/_rels/document.xml.rels` 的 comments 关系和 `[Content_Types].xml` 的 Override；正文里按偏移把 run 拆成 前/中/后（`cmSplitRun`），中间那段两侧插 `commentRangeStart` / `commentRangeEnd` + `commentReference`；如果这个 run 同时被修订改写过，就退化成「圈住整段替换结果」，保证 WPS 里一定看得见这条批注。

**验证**（临时项目 `审阅批注测试` / `导出件回读`，都已 DELETE）

| 检查项 | 结果 |
| --- | --- |
| 打开文档 | 右侧审阅栏自动展开，标题「批注与修订」，工具栏「审阅 5」，与条目数一致 |
| 加批注 | 选中文字 → 加批注 → 输入保存，正文淡蓝底、侧栏多一条，服务端 `comments` 同步（`shots/word-review-rail.png`、`word-comment-draft.png`） |
| 筛选 | 「删除」2 条、「批注」3 条、「太阳」2 条、瞎打 0 条（`shots/word-side-filter.png`） |
| 悬停 | 批注「李延平 2026-12-15 16:08 批注: …」、删除「太阳是我搓圆的 2026-12-15 21:05 删除: 档」（`word-comment-tip.png`、`word-del-tip.png`） |
| 点条目 | 正文对应处滚动到视野并闪一下（`.dx-flash`） |
| 导出 51,057 B | `zipfile.testzip()` 通过；`comments.xml` 2 条（作者李延平、initials 李）；`document.xml` 有 2 组 `commentRangeStart/End/Reference`，精确圈住「测」；rels 与 Content-Types 都已补；`textutil` 能读出全文 |
| 回读导出件 | 重新上传后侧栏仍 4 条（2 批注 + 2 删除），正文批注范围照样显示（`shots/word-reimport-comments.png`）——导出链路闭环 |
| 旧项目回归 | 用户的 `word` 项目 5 条修订照常显示，插入红下划线、删除红删除线（`shots/word-real-review.png`） |

**已知边界**：同一段文字只能挂一条批注（同区间再加是改内容）；批注不能回复、不能解决/删除文件自带的批注（只读）；表格里的文字暂不支持加批注。

## v5.07 PDF 批注栏也能按关键字筛

**诉求**：Word 的审阅栏有搜索框，PDF 的「批注管理」列表没有，两个模块不一致。

**改法**（`pdf.js`）

- 搜索框 `#pd-side-q-wrap` 不再默认 `display:none`，PDF 侧栏也显示，占位文案按类型切换：「按关键字筛选批注（内容 / 作者 / 页码）」/「按关键字筛选批注和修订」。
- 新增 `pdAnnotHit(a, q)`：一条批注（本系统的 + 文件自带的都算）的匹配面 = 批注内容 `note`、被批注原文 `text`、作者 `author`、`P{n}` 与「第 n 页」、来源词「文件 / 本系统」。所以敲页码、敲人名、敲「文件」都能筛。
- `pdRenderSide()` 统一做过滤，标题显示「命中 / 总数 条」；没有命中时给「没有匹配「xxx」的批注」而不是空白。
- `pdFilterSide()` 不再只认 docx。
- 计数（工具栏「批注管理 4」）仍然是**总数**，不跟着筛选变，避免和顶部数字打架。
- 换文档时（`pdOpenDoc`）清空搜索词 —— 否则上一篇筛剩的关键字会让这一篇看起来「一条批注都没有」。

**验证**（sap，4 条文件批注）：`太阳` → 3 条、`副本` → 1 条、`P1` → 1 条、`文件` → 4 条、`zzz` → 0 条并提示（`shots/pdf-side-filter.png`）；回退清空恢复 4 条（`shots/pdf-side-all.png`）；从 PDF 切到别的文档再回来，搜索框已清空。

## v5.11 PDF 里文件自带的批注可以删了

**用户问的**：一张 WPS 带进来的批注卡片（「我 2026-12-15 12:48 来自文件 副本批注」），没有删除按钮，删不掉。

**为什么之前删不掉**：v4.95 把 PDF 的 `/Annots` 读进来时按「只读」处理 —— 卡片和侧栏给文件批注只挂「来自文件」标签，把删除按钮换掉了，怕误改原文件。

**现在怎么删**：

- 定位键 `pdFileAnnotKey(page, subtype, rect)` = `页号|Subtype|x0,y0,x1,y1`（/Rect 取 1 位小数）。前端记这个键，Rust 侧用同一个函数重算，两边逐字一致。
- 删除只记一份名单 `fileDrop`（存在 `{id}.annots.json` 里，跟着版本走），界面立刻隐藏、计数减一；`pdAllAnnots()` 统一过滤，卡片 / 侧栏 / 高亮层 / 筛选都自动跟着变。
- `Ctrl+Z` 可以撤销（历史里记 `undrop`）。
- 真删发生在导出：`build_annotated` 读 `fileDrop`，逐页把 `/Annots` 里匹配的引用摘掉再 `save_to`。原文件不动，导出件里那条批注彻底没有了（`Annots []`）。
- 只有删除、没有自己批注的文档也允许导出（以前 `annots` 为空直接报错）。

**验证**（sap v3，P1 的 Highlight「副本批注」）

| 检查项 | 结果 |
| --- | --- |
| 删除前 | 卡片右上 ✕ 常显（`.pd-card.from-file .pd-card-del`），侧栏 4 条都带 ✕ 和「文件」标签（`shots/pdf-file-annot-del-before.png`） |
| 点击删除 | 4 → 3 条，卡片消失，`fileDrop` 落盘（`shots/pdf-file-annot-del-after.png`） |
| Ctrl+Z | 回到 4 条，`fileDrop` 清空 |
| 导出 | 177,767 B；P1 的 `/Annots` 从 `[239 0 R]` 变 `[]`，P3 那 6 条注释原样保留；导出件重新导入后只剩 P3 的 3 条（`shots/pdf-export-dropped-clean.png`） |

**说明（不是 bug）**：WPS 存 PDF 时会把批注的引线（红虚线 + 黄便签图标）画进**页面内容流**里，那属于页面图形、不是注释，删注释去不掉这条线；WPS 自己删批注也一样留着。系统的做法是删掉注释本体（批注面板 / 列表里不再有这一条）。

## v5.12–v5.14 版本比对：改动逐条列全，不再压成一条

**现象**：Word 版本对比右侧只列「内容差异 1 处」，还把两段的字拼在一条里；用户指出实际有 3 处改动（段 1 末尾新增、段 2 删一字、段 2 末尾新增）。

**原因**：

1. `pdDiffGroupsMerged` 把「间隔 ≤ 6 个字」的差异块一律合并成一条 —— 三个彼此隔几个字的改动被并成了一条巨块。
2. 渲染时旧行、新行都用 **A 版（旧版）** 的索引取上下文，`b.slice(aPos)` 切出来的是错位文字，看着就是乱码。
3. 比对文字用 `blocksText` 默认口径（跳过 `<w:del>`），旧版被划掉的字等于不存在，于是「试」这种旧版自己删掉的字会被算成新版本「新增」，两头对不上。

**改法**：

| 位置 | 改动 |
| --- | --- |
| `pdDiffGroupsBoth` | 新的分组：同时记录 A/B 两侧位置；换行不算改动（段数变了不冒差异）；`del === add` 的抖动丢掉 |
| `pdDiffMergeNear` | 只在「紧邻」或「两侧都是替换且只隔 1 字」时合并，纯增/纯删一律各列一条 |
| `pdBuildDiff` | 每处产出 `{kind, page, seg, segB, oldText, newText, beforeA/afterA/beforeB/afterB}`；上下文按各自版本截取，**遇段落边界就断**，不串到隔壁段 |
| `pdRenderDiff` | 每条标「新增/删除/修改」+「第 N 段」+ `m/n`；纯增/纯删补一行灰色对面上下文；顶部汇总「共 N 处（修改 x · 删除 y · 新增 z）」；旧的 `del 在新文里还在就跳过` 的过滤去掉（它会静默吞改动） |
| `pdRevTexts` / `.pd-diff-note` | 统计旧版文件自带的删除修订，黄色说明条写明「是旧版文件里就有的，不算版本差异」 |
| `pdJumpDiff` | 点条目：Word 两栏滚到对应段并 `.dx-flash` 闪一下；PDF 仍按页跳 |

**验收**（用户真实项目 `word`，v1 vs 待确认 v2，只读比对、未提交）

- 前：`内容差异 1 处`，一条「修改 旧 …测 这是一片测试文档 / 新 …测 测试,asdf adsfnh档,16:35新增」。
- 后：`3 处`，汇总 `删除 1 · 新增 2`，黄条 `旧版本自带 2 处删除修订（试、档）`：
  1. 新增 · 第 1 段：`旧 测试` → `新 测试,asdf adsfnh`
  2. 删除 · 第 2 段：`旧 这是一片测试文档`（片）→ `新 这是一测试文档,16:35…`
  3. 新增 · 第 2 段：`旧 这是一片测试文档` → `新 这是一测试文档,16:35新增`
- 长文档回归（11 段、改 3 处）：`修改 2 · 删除 1`，分别是 `副本→正式版`（段 2）、`现有→目前`（段 4）、删 `自动化`（段 7），一条不多一条不少。
- 点条目两栏都滚动到该段，`.dx-flash` 命中 2 个（两栏各一）。
- 截图：`shots/word-diff-real.png`（真实项目）、`word-diff-list.png`（同场景放大）、`word-diff-multi.png`（长文档 3 处）。

**注意**：旧版栏里的红字（试、档）是旧版 docx 文件自带的 `<w:del>` 修订，渲染按修订样式显示，不参与版本差异；`PDFV.cmpRev` 只用于那条黄字说明。

## v5.15–v5.16 版本徽标可下拉，任选一版查看

**要的**：工具栏那个 `v2` 小蓝标点开能选版本，看历史版本长什么样。

**做法**：

- `#pd-ver` 由静态徽标变成可点（`pdVerMenu()`），文字带 `▾`；下拉用 `position:fixed` 贴按钮下方，避免被工具栏 `overflow` 裁掉。
- 菜单列 `meta.versions`（倒序）：`v3 2026/12/15 15:10 当前`、`v2 …`、`v1 … 初始版本`，当前项高亮。
- `pdViewVer(n)` → `pdOpenDoc(id, name, false, n)`：`pdOpenDoc` 新增第 4 参 `viewVer`，落到 `PDFV.viewVer / PDFV.readonly`，`PDFV.ver` 用被选中的版本，文件、批注、渲染全部走这个版本（`pdLoadAnnots` 本来就带 `?v=`）。
- 只读约束：`.pd-bar.readonly` 隐藏「批注模式」「加批注」；`pdDocxEditable()` 不给 `contenteditable`；`pdSaveNow()` 直接返回；`pdDelete / pdDeleteFileAnnot / pdDocxAddComment` 拦截并在底部提示；查看历史版 Word 时不叠加本系统的 `edits/ins`（`if (!PDFV.readonly) await pdLoadDocxEdits()`）。
- 徽标橙色（`.pd-ver.ro`）表示"正在看历史版本"，点回当前那一条即恢复。

**顺带修掉的重复显示**：把待确认版保存为新版本后，`{id}.docx.edit.json` 里的 `edits/ins` 还留着，正文又叠了一遍插入 —— 用户截图里 `测试,asdf adsfnh,asdf adsfnh`、`这是—测,16:35新增试文档,16:35新增` 就是这个。新增 `clear_docx_revisions(id)`：`commit_version` 成功存 index 后，docx 项目把 `edits/ins` 清空、`comments` 保留（批注不在文件里，要跟着走）。已按此清掉一次历史残留（备份 `/tmp/word_edit_backup.json`）。

**验收**：

| 项 | 结果 |
| --- | --- |
| PDF（sap，3 版） | 菜单 3 行、v3 标「当前」、v1 标「初始版本」；点 v1 → `ver=1 readonly=true`、徽标橙色 `v1 ▾`、批注模式/加批注 `display:none`、正文渲染 v1 内容与 v1 批注；回 v3 全部恢复 |
| Word 3 版夹具 | v3「这是第三版 最终内容」→ 点 v1 变「这是第一版 原始内容」、`contenteditable=null`；回 v3 恢复可编辑 |
| 用户真实项目 `word` | 菜单 `v2 当前 / v1 初始版本`；切 v1 显示旧版文字与旧版自带 2 条删除修订（只读）；回 v2 |
| 重复显示 | 清完 `edits/ins` 后 v2 正文 `测试,asdf adsfnh / 这是一测试文档,16:35新增`，不再重复；侧栏批注 1 条保留 |

截图：`shots/word-ver-menu2.png`、`word-ver-v1-real.png`、`pdf-ver-menu.png`、`pdf-ver-v1.png`、`word-v2-clean.png`。

## v5.17 模块广场卡片：描述改成 PDF + Word 双能力

原来只写「像 WPS 一样划词高亮、贴批注……批注模式、隐藏批注与批注管理」，完全没提 Word，可模块早就同时管 docx 的修订和批注了。

- `src/modules/pdf.rs` `meta()`：
  - `description`：`仿 WPS 的原位审阅：PDF 划词高亮、贴批注；Word 直接改字留修订（删除线 / 下划线），也能选中文字加批注。批注和修订统一列在右侧审阅栏，可按关键字筛选，多版本还能左右比对，导出的文件在 WPS 里显示一致。`
  - `subtitle`：`PDF Annotation` → `PDF & Word Review`
- `title` 仍是「PDF 批注」，`key` 仍是 `pdf`（路由 `/api/modules/pdf`、`openModule('pdf')`、数据目录 `.platform_data/pdf/` 都没动，避免动到已存数据）。
- 验收：工作台模块广场卡片 3 行描述完整显示，副标题已更新（`shots/module-card-desc.png`）。

## v5.18 修打包 workflow：模块白名单漏了 pdf

`.github/workflows/build-windows.yml` 的 `env.MODULE` 早就写着 `pdf`，但第 4 步的 `$allowed` 数组里没有 `pdf`，跑起来会直接 `throw "未知模块：pdf"` —— 等于这个 workflow 一直是坏的。

- `$allowed` 补上 `'pdf'`（现在 10 项：all/light/liman/blessing/audit_app/file_view/ai_usage/logs/stubs/pdf）。
- 头部注释「all 全量（上面七个）」改成「上面九个」。
- 只打 PDF 批注的写法：`MODULE: pdf` + `SINGLE_FILE: true` → feature 拼成 `pdf,embed-frontend`，产物 `platform.exe` 单文件，artifact `platform-pdf-windows-x64`。
- 本地等价验证：`cargo build --release --no-default-features --features pdf,embed-frontend`（dev 下已跑通）。`pdf` 是空 feature（`pdf = []`），不依赖 light/liman，可以单独出包。

## v5.19 新增「MD 邮箱」模块：账号密码登录，收件箱 / 读信 / 写信

模块 key `mail`，走标准邮箱协议（IMAP 收 / SMTP 发），不碰内部 HTTP 接口、不做假数据。账号密码用现有 `secure_store`（AES-256-GCM，密钥 `data/.credkey`）加密后存 `.platform_data/mail/accounts.json`，只在本机。

**后端** `src/modules/mail.rs`（feature `mail`）：

| 接口 | 作用 |
| --- | --- |
| `GET /api/modules/mail/accounts` | 已存账号（邮箱、服务器、端口、是否记住密码 `has_password`、当前 active） |
| `POST /login` | 先用 IMAP 真登录校验，成功才落库；服务器地址/端口不填则按域名猜 |
| `POST /logout` | 只清记住的密码（账号留着），下次登录重输 |
| `POST /remove` / `POST /activate` | 删账号 / 切换当前账号 |
| `GET /list?folder&q&limit` | 收件箱列表：`UID SEARCH` + `UID FETCH (ENVELOPE FLAGS RFC822.SIZE)`，倒序取前 N，`q` 走 `TEXT "kw"` |
| `GET /read?uid&folder` | 读全文：`UID FETCH (RFC822)` → mail-parser 解 html/text/附件，顺手 `+FLAGS (\\Seen)` |
| `POST /send` | lettre 组信投递，收件人/抄送支持 `, ; ， ；` 混排 |

- 自建 `imap_session()`：`TcpStream`（连 12s、读写 30s）→ `native_tls`（`ssl=true`）或明文，包成 `enum Stream{Tls,Plain}` 让 `imap::Client<T>` 统一；所有阻塞动作都在 `spawn_blocking`。
- 服务器猜测：`qq.com→imap.qq.com/smtp.qq.com`、`163/126`、`gmail`、`outlook/hotmail`、`aliyun`、`exmail`、`sina`、`139`；其余域名按 `imap.<域名>` / `smtp.<域名>`。
- SMTP 分支：`ssl=true` 且 465 走 `relay`（隐式 TLS），其它加密端口走 `starttls_relay`；`ssl=false` 走 `builder_dangerous` 明文（内网中继、本地验收用）。
- 依赖：`imap 2.4`(native-tls)、`lettre 0.11`(smtp-transport,native-tls,builder,hostname)、`mail-parser 1.0.5`、`native-tls 0.2`。

**前端** `frontend/js/mail.js` + `css/mail.css`（`nav.js` 里 `openModule('mail') → renderMail()`，`config.js` 的 `ICONS` 补了信封图标）：

- 登录页：邮箱、密码/授权码，折叠的「服务器设置」（IMAP/SMTP 地址 + 端口 + SSL 开关），记住密码，下面列本机存过的账号（可一键填入 / ✕ 删除）。
- 主界面：顶栏（账号、搜索、刷新、写信、退出）+ 左列表（收件箱 / 已发送、未读圆点、发件人、主题、时间）+ 右阅读区。
- 读信：HTML 正文塞进 `sandbox="allow-same-origin"` 的 iframe（禁脚本、可读高度自适应），纯文本走 `<pre>`；附件列名字和大小；「回复」预填收件人和 `回复：主题`。
- 写信：收件人 / 抄送 / 主题 / 正文 + 发送，草稿暂存在内存里切视图不丢。

**验收**（`/tmp/mailstub.py` 起本地 IMAP 1993 / SMTP 1025 桩，账号 `liyanping@example.com`，测完已删）：

| 项 | 结果 |
| --- | --- |
| 登录 | 桩上 `LOGIN` 成功 → 账号落库、`has_password=true` |
| 列表 | 3 封，主题解码 `本周周报 / 测试邮件 A / 发票已开好`，发件人 `王小明 <wangxm@example.com>`，时间 `12-11 11:35`，未读圆点在第 2 封 |
| 读信 | `UID FETCH (RFC822)` → 正文 HTML + 纯文本都出来，`\\Seen` 已打 |
| 发信 | `POST /send` 返回 `{ok:true}`，桩收到 `MAIL FROM/RCPT TO/DATA` |

截图：`shots/mail-login.png`、`mail-inbox.png`、`mail-read.png`、`mail-compose.png`。

坑与注意：`imap-proto` 解析 ENVELOPE 必须正好 10 项（date/subject/from/sender/reply-to/to/cc/bcc/in-reply-to/message-id），少一项整行 fetch 就报「Unable to parse status response」；`mail_parser::Address` 是 enum（Mailbox/Group），`AddressList::first()` 给的是 `Mailbox`，附件大小要用 `decoded_len()`。

## v5.20 修「同一处批注显示两遍」：文件自带批注与系统批注去重

现象：上传的 PDF 里已经带着我们写进去的 /Highlight（典型来源是本系统导出 → 在 WPS 里又存了一遍/又加了两条 → 再当新版本传回来），打开后同一处出现两条，一条标「来自文件」、一条没有。

- 根因：`pdAllAnnots()` 直接把 `PDFV.annots`（系统批注）和 `PDFV.fileAnnots`（pdf.js 从文件 /Annots 解析出来的）拼在一起，两边是同一批批注时不做任何识别。
- 修法（`frontend/js/pdf.js`）：
  - `pdRectIoU()` 算归一化矩形的交并比；`pdLookSameAnnot()` 判定「同页 + note 完全一致 + 任一 rect 的 IoU ≥ 0.3」为同一条；
  - `pdMergeFileAnnotDup()` 在每页 `pdLoadPdfAnnots()` 之后跑：命中的文件批注打 `dupOfSystem` 不再显示，并把它的 `fkey` 记进 `PDFV.fileDrop`——导出时按 fileDrop 从 /Annots 摘掉，避免导出件越滚越多；
  - `pdAllAnnots()` 过滤 `dupOfSystem`；只读版本只做内存隐藏，不写 fileDrop（不污染历史版本的 sidecar）。
- 保留的那条是系统批注（可改、可删、有选中原文），文件那条视为它的镜像。

**验收**（测试项目：2 条系统批注，把带同样 2 条批注的导出件当 v2 传回来）：

| 项 | 修复前 | 修复后 |
| --- | --- | --- |
| 工具栏「批注管理」计数 | 4 | 2 |
| 页面批注卡片 | 4（两处各叠两张） | 2 |
| `annots?v=2` 返回的 fileDrop | `[]` | 2 个 `1\|Highlight\|…` 键 |
| 再导出该版本 → 文件内 /Annots | 2 条文件批注 + 2 条新写 = 4 | 2（先按 fileDrop 摘掉重复的） |

回归：新建项目直接上传这份带批注的 PDF（系统批注为空）→ 仍是 2 条「来自文件」，没被误删（`shots/pdf-dup-fileonly.png`）。

截图：`shots/pdf-dup-before.png`（4 条）、`pdf-dup-after.png`（2 条）、`pdf-dup-fileonly.png`（纯文件批注不受影响）。


## v5.24 Word（.docx）审阅：保存后批注/修订消失 + 右侧串项目

**现象**：Word 项目里做完批注/修订，保存（新版本）后重新打开，正文和右侧「批注与修订」都空了；右侧有时显示的是别的项目的批注。

**根因（三处）**

1. **保存时无条件清修订**：`commit_version` 对 docx 一律调 `clear_docx_revisions`。可用户上传的新版本多半还是原件（不含 `w:del`/`w:ins`），清掉就等于把他刚做的修订全扔了。复现：删一段 → 上传同文件 → 保存为 v4，`edits 1→0`、条目 `13→11`、`dx-del 5→3`。
2. **防抖保存写错项目**：`pdSaveDocxEdits` 的 500 ms 定时器回调里读的是实时的 `PDFV.cur.id` 和实时数据。加完批注马上切项目，就会把 A 的批注写进 B 的项目记录——右侧「是别的项目的」。前端也从不 flush，保存/切文档时数据可能还没落盘。
3. **文件自带批注与系统批注重复**：导出的 docx 带 `word/comments.xml`，回传后文件里一套、sidecar 一套，同一条批注渲染两遍；且侧栏渲染时若某条批注在正文找不到锚点（`x.el` 为 null），`x.el.dataset` 直接抛异常，整个 docx 视图打不开——表现就是「保存后什么都看不到」。

**修法**

- 前端 `pdf.js`：
  - `pdSaveDocxEdits()` 改成先存快照 `_docxSaveTarget = {id, edits, ins, comments, author}`，定时器只负责 `pdFlushDocxEdits()`；flush 用快照里的 id 写，切项目后不会串到别人身上，`beforeunload` 也兜一刀。
  - `pdOpenDoc()` 开头 `await pdFlushDocxEdits()`（把上一个文档的改动按它自己的 id 写完），并清空 `docxEdits/docxIns/docxComments/docxHist/docxCaret/_sideWordData`，晚到的 `GET docx-edit` 响应按 id 丢弃。
  - `pdCommitVersion()` 提交前 `await pdFlushDocxEdits()`；提交前用 `pdPendingSelfReview()` 读一下 pending 字节：文件自带 `w:del/w:ins` 才带 `?clear=1`，自带同样文字的批注则先把 sidecar 里那条去掉（`dupCm`），避免导出件回传后重复。
  - 新增 `pdSaveDocxAsVersion()`：没有待确认文件时点「保存为新版本」，直接把当前文档存成一个版本（批注/修订留在这个项目里），不再静默 return；文件自带批注/修订时提示「都在文件里，不用再保存」。
  - 新增 `pdDropDupDocxComments(model)`：打开 docx 时，文件 `comments.xml` 里已有同样文字的批注，就把 sidecar 那条删掉并落盘。
  - `pdRenderSideWord()` 对 `x.el` 为 null 的条目不再写 dataset（照样列出来，点不动而已），修掉「一条批注找不到锚点就整页崩」。
- 后端 `pdf.rs`：`commit_version` 增加 `?clear=1` 才清修订，默认保留；`get/put_docx_edit` 不变。

**验收**（测试项目 Word测试，v5→v7）

| 项 | 修复前 | 修复后 |
| --- | --- | --- |
| 保存为新版本后条目 | 13 → 11（修订没了） | 13 → 13（v6、v7 均在） |
| 保存后批注 | 消失 / 视图打不开 | 4 条，一条不少 |
| 加批注后立刻切到别的 Word 项目 | 写进对方记录 | 各归各（`word` 项目仍是自己的 1 条） |
| 文件自带 + 系统重复批注 | 同一条列两遍（14 条） | 去重后 13 条 |

截图：`shots/word-v5-open.png`（修复前打开 v5 正常但重复）、`word-dedup-open.png`（去重后 12 条）、`word-final-saved.png`（v7 保存后 13 条全在）。


## v5.26 MD 邮箱：收/发服务器全部改成可填的表单

**改动**：登录页原来把 IMAP/SMTP 地址端口收在折叠区、且共用「用 SSL 加密」一个开关，实际用起来只能靠域名猜。现在两块分开、默认展开、各自独立：

- 收件 · IMAP：服务器地址 / 端口 / ☑ SSL/TLS
- 发件 · SMTP：服务器地址 / 端口 / ☑ SSL/TLS（465 直连、587 勾上走 STARTTLS、25 两样都不勾）
- 地址留空才回落到按域名自动猜；填了地址没填端口会直接提示，不发请求。
- 已存账号点一下会把 host/port/加密回填进表单，账号列表也带上 `imap:port → smtp:port` 一行。

**后端**（`src/modules/mail.rs`）

- `Account` 增加 `imap_ssl: Option<bool>` / `smtp_ssl: Option<bool>`，缺省跟随老的 `ssl`（老 accounts.json 不用迁移）。
- `imap_tls()` / `smtp_tls()` 分别取；`imap_session` 与 `smtp_send` 各用各的。
- `login` 接受 `imap_ssl` / `smtp_ssl`，端口缺省按各自的加密方式给（993/143、465/25）；老的 `ssl` 仅作兼容兜底。
- `send` 的 `to` / `cc` 现在同时接受字符串（`,` `;` `，` `；` 换行分隔）和数组。

**验收**（本地桩 IMAP 1993 明文 / SMTP 1025 明文，表单里如实填 127.0.0.1:1993、127.0.0.1:1025、两处 SSL 都不勾）

| 项 | 结果 |
| --- | --- |
| 登录 | 成功，桩日志可见 `a1 LOGIN "t1@example.com" "p1"` 落在 1993 |
| 发信 | 成功，桩收到完整 DATA 与 `QUIT` |
| 账号回填 | 重开登录页，地址/端口/SSL 勾选状态都在 |
| 清理 | 测试账号、桩进程、`.platform_data/mail` 已删 |

截图：`shots/mail-form.png`（表单）、`mail-form-inbox.png`（用表单配置登录后的收件箱）。


## v5.27 MD 邮箱进驻模块广场 + 开通状态落盘

**问题**：`AppConfig` 只活在内存里（`main.rs` 直接 `AppConfig::default()`），`POST /api/modules/:key/enable` 只改内存不写盘，重启后 MD 邮箱又回到「可开通」。表现就是「模块广场里没有 MD 邮箱」。

**修法**

- `src/config.rs`：`AppConfig` 增加 `load()` / `save()`，落 `.platform_data/config.json`；文件不存在时写一份默认（默认开通列表已加 `mail`），存在就一律以文件为准——用户自己关掉的模块也不会被默认值强行打开。
- `src/main.rs`：启动改用 `AppConfig::load()`。
- `src/http/module.rs`：`enable` 落盘后再返回。
- `src/modules/mail.rs`：卡片描述改成「IMAP 收、SMTP 发的服务器地址和端口登录时自己填，收件发件各管各的加密方式」，与 v5.26 的表单一致。

**验收**

| 操作 | 结果 |
| --- | --- |
| 新装机首次启动 | 生成 `config.json`，含 `mail`，广场「已开通 4 / 可开通 0」 |
| 手工从 config.json 删掉 mail → 重启 | `mail.enabled=false`，证明以文件为准而非硬编码默认 |
| `POST /api/modules/mail/enable` | `config.json` 立即写入 mail |
| 再重启 | 仍是 `enabled=true` |

截图：`shots/plaza-mail.png`（MD 邮箱在已开通模块里）、`mail-form.png`（从卡片进入工作台后的登录表单）。

## v5.29 邮箱登录：自签证书、加密方式下拉、端口留空

**问题一（端口）**：端口框里的 `993` / `465` 是灰色示例文字（placeholder），不是已经填好的值。用户填了地址、端口看着像有值，点登录却报「填了 IMAP 地址就把端口也填上」。

- 改成留空不拦人：按加密方式自动取默认（勾 SSL → IMAP 993 / SMTP 465；不勾 → 143 / 587；不加密 → 25），并在提示里写明「端口留空，按 IMAP 993、SMTP 465」。
- 示例文字改成 `留空即 993` / `留空即 465`，不再冒充已填值；「正在校验」由红色改灰色（`.ml-hint.busy`），别像报错。

**问题二（证书）**：内网服务器 `10.1.1.149` 用自签证书，而客户端按 IP 直连 → `TLS 握手失败：证书的 CN 名与传递的值不匹配（os error -2146762481）`。native-tls 默认校验证书链和主机名，自签证书必然过不去。

- `Account` 新增 `insecure`（跳过证书校验）：`imap_session` 走 `danger_accept_invalid_certs` + `danger_accept_invalid_hostnames`。
- `Account` 新增 `smtp_mode`：`auto`（465 → SSL 直连，其它 → STARTTLS）/ `ssl` / `starttls` / `none`。`smtp_send` 按它选择 `Tls::Wrapper` 或 `Tls::Required`，`insecure` 时同样带两个 dangerous 开关；纯 IP 主机名给 `localhost` 当 SNI 占位。
- 前端：SMTP 卡片的 SSL 复选框换成「加密方式」下拉（自动 / SSL 直连 / STARTTLS / 不加密），新增「跳过证书校验（内网服务器 / 自签证书 / 用 IP 地址登录时必须勾）」，默认勾选。

**验收**（自签证书桩：证书 CN=`mail.lusterinc.com`，客户端用 `127.0.0.1` 连，与线上报错同构）

| 场景 | 结果 |
| --- | --- |
| 不勾跳过证书校验 | `TLS 握手失败：The certificate was not trusted`（复现问题） |
| 勾上 + IMAP 9993 TLS | 登录成功，桩日志见 `LOGIN "t3@example.com"` |
| 勾上 + SMTP 9465 SSL 直连 | 发信成功，桩收到完整 DATA |
| 勾上 + SMTP 9587 STARTTLS | 发信成功（明文问候 → STARTTLS 升级 → AUTH → DATA） |

截图：`shots/mail-login-v529.png`（加密方式下拉 + 跳过证书校验）、`mail-port-ssl.png`、`mail-port-nossl.png`。

## v5.30 邮件主题乱码（8bit GBK 头）

**现象**：收件箱列表主题显示成一串 `�`（如 `��� lusterinc.com �����eT`），发件人和时间正常。

**根因**：`mail-parser` 默认 `features = []`，没开 `full_encoding`，只能解 UTF-8 等少数编码；而 MDaemon / 国内老邮件常把主题直接以 **未做 RFC2047 编码的 8bit GBK** 写进头里，`=?...?=` 里的 `gb2312` 同样解不了，于是逐字节被替换成 U+FFFD。

**修法**

- `Cargo.toml`：`mail-parser` 开 `features = ["full_encoding"]`（走 encoding_rs，覆盖 gb2312/gbk/big5/shift_jis 等），`encoding_rs = "0.8"` 提为直接依赖。
- `decode_header`：解析结果含 `�` 且原始字节不是纯 ASCII 时，走 `raw_header_text` 兜底 —— 严格 UTF-8 → GB18030 → WINDOWS-1252 → lossy 依次尝试。
- `imap_read`（读信页）：`msg.subject()` 含 `�` 时用新增的 `raw_header_value()` 从整封原始字节里抠出 `Subject:` 头（含续行拼接）重解。

**验收**（明文 IMAP 桩，一封主题为 GBK 原始字节 `测试主题中文` 的信）

| 位置 | 结果 |
| --- | --- |
| 列表 `GET /list` | `subject: 测试主题中文`、`from: MDaemon <MDaemon@mail.lusterinc.com>` |
| 读信 `GET /read` | `subject: 测试主题中文`，正文 `这是一封测试邮件。` |
| 解码单测探针 | RFC2047-UTF8 / RFC2047-GBK / 原始 UTF-8 / 原始 GBK / GBK 与 ASCII 混排 全部正确 |

## v5.31 邮箱端口串协议：直接说清楚，不再抛 TLS 底层报错

**现象**：收件端口填成 `25`、发件填成 `110`（都是别人的协议端口），勾着 SSL 点登录，报 `TLS 握手失败：给函数提供的标志无效 (os error -2146893048)` —— `0x80090308 / SEC_E_INVALID_TOKEN`，意思是「对端返回的字节不是 TLS」，即这个端口上跑的根本不是加密服务。

**修法**

- 前端 `mlDoLogin`：端口明显串协议时直接拦下并说明 —— 收件填 `25/110/465/587`、发件填 `110/143/993` 都会给出「哪个协议用哪个端口」的提示。
- 后端 `login`：同样的白名单校验做兜底（API 直连也拦得住），错误文案与前端一致。
- `imap_session` 的 TLS 错误细分：`invalid token / 标志无效 / -2146893048 / wrong version number / closed session / unexpected eof` 一律翻译成「这个端口上好像不是加密服务：要么端口填错，要么服务器不支持 SSL，取消勾选 SSL/TLS 再试」。

**验收**

| 操作 | 结果 |
| --- | --- |
| 收件端口 25 点登录 | `收件端口 25 不对：25/465/587 是发件（SMTP）用的，110 是 POP3。收件是 IMAP，一般填 993（勾 SSL/TLS）或 143（不勾）` |
| 发件端口 110（API 直连） | `发件端口 110 不对：110 是 POP3、143/993 是收件（IMAP）用的…` |
| 明文端口上勾 SSL（1993 桩） | `TLS 握手失败：server closed session…` + 「端口上好像不是加密服务」提示 |

截图：`shots/mail-port-wrong.png`。

## v5.32 去掉邮箱地址的格式校验

**改动**：登录不再判断地址里有没有 `@`。前端 `mlDoLogin` 与后端 `login` 都只要求「非空」，提示由「请填完整的邮箱地址」改成「请填邮箱账号」。内网用不带域名的账号（如 `feishu`）可以直接登录。

**保留的一处说明**：地址里没有 `@` 时猜不出域名，若同时没手填服务器地址，会提示「邮箱地址里没有 @，没法按域名猜服务器：请把收件 / 发件服务器地址填上」——这是「没法继续」的引导，不是格式拦截。

**注意**：发信仍要求发件地址是合法邮箱（SMTP 的 `From` 必须能解析），不合法时提示「发件地址不合法」，这条不能去掉。

**验收**：明文 IMAP 桩 + 账号 `feishu`（无 `@`）登录成功，进入收件箱显示「这个文件夹里没有邮件」。

截图：`shots/mail-no-format-check.png`（不再拦格式）、`shots/mail-no-format-inbox.png`（无 @ 账号已登录）。

## v5.33 邮箱分组：按发件人邮箱后缀自动归类

**功能**：收件箱上方新增分组标签。点「＋分组」可以新建分组，填分组名称 + 一组邮箱后缀（如 `@lusterinc.com`，多个用逗号隔开）。收件箱里**发件人地址**命中任一后缀的邮件，会自动出现在对应分组里（只是归类查看，原邮件仍在收件箱，不动服务器上的邮件）。

**实现**

- 存储：`.platform_data/mail/groups.json`（secure_store 加密），结构 `MailGroup{id,name,rules,account}`，按账号隔离；后缀入库前归一化（去 `@`、转小写、去重）。
- 接口（前缀 `/api/modules/mail`）：`GET /groups`、`POST /group/save`（`{id?,name,rules}`，重名/空后缀都会拦）、`POST /group/remove`；`GET /list` 新增 `group=<id>`，取收件箱最近 300 封信封后按发件人地址后缀过滤再截断到 limit。
- 匹配：从 `名字 <a@b.com>` / `a@b.com` 里取出地址，命中 `addr == suffix` 或 `addr` 以 `@suffix` 结尾。
- 前端 `mail.js`：`ML.group / ML.groups`，标签栏渲染分组 + 「＋分组」弹窗（改 / 删 / 新建）；分组时列表标题显示「分组名 N 封」；空分组提示规则内容。

**验收**（IMAP 桩 4 封：2 封 lusterinc、1 封 qq、1 封 other）：规则 `@LusterInc.com` → 2 封（101/102）；`qq.com，163.com` → 1 封（103）；空名称 / 空规则 / 重名均给出中文提示；界面截图 `shots/mail-group-tabs.png`、`shots/mail-group-view.png`、`shots/mail-group-mgr.png`、`shots/mail-group-mgr-added.png`。

## v5.34 邮箱列表滚动加载：看到全部邮件

**问题**：列表固定只取最近 40 封，更早的邮件看不到。

**改法**

- 后端 `imap_list(acc,pwd,folder,query,offset,limit,rules)`：按 UID 倒序分页，返回 `{items,total,offset,has_more}`；`GET /list` 新增 `offset` 参数，`limit` 默认 40（最大 200）。普通文件夹直接按 UID 切片（`uid_search` 结果就是全量 UID 列表，不额外扫信）。
- 分组分页：分组不再固定只扫 300 封，而是按 100 UID 一块往后扫，凑够 `offset+limit` 匹配再多看一封就停（`has_more=true`，此时 `total=null` 表示还有更多）；扫到底时返回精确 `total`。
- 前端 `mail.js`：`ML.hasMore / loadingMore / loadSeq / pageSize`；`#ml-list` 监听 `onscroll`，距底 120px 触发 `mlLoadMore()` 追加下一页（只 append，不重建列表，保持滚动位置）；首屏不足一屏自动续载；底部显示「下滑加载更多 / 正在加载更多… / 没有更多了 / 失败点此重试」。`mlOpen` 改走 `mlSyncItemState()` 局部更新选中/已读，不重绘列表。
- 计数文案：`95 封`（全部加载完）/ `95 封，已显示 40 封`；分组未扫完时 `「公司邮件」已显示 40 封`，扫到底显示 `「公司邮件」47 封`。

**验收**（IMAP 桩 95 封，其中 47 封 lusterinc）：接口 offset 0/40/80 → 40/40/15 封，has_more true/true/false；分组 offset 0/40 → 40/7 封、total null→47；无头浏览器滚动：40 → 80 → 95（底部「没有更多了」）；分组 40 → 47。截图 `shots/mail-scroll-all.png`、`shots/mail-scroll-group.png`。

## v5.35 工具页新增 SAP HANA 租户数据库

**需求**：在「工具」里加一个 SAP HANA 租户库工具，填用户名、密码、服务器地址、端口登录后查数据库和数据表。

**实现**

- 依赖：`Cargo.toml` 加 `hdbconnect = "0.33"`（纯 Rust rustls，默认带 sync/async）。
- 后端 `src/tools.rs`：`HanaConn` 配置存 `.data/hana_conns.json`（secure_store 加密 0600）；`HanaCredReq` 表单值优先、按 id 补已存密码；`hana_connect` 走 `ConnectParamsBuilder`，`tls=insecure` 时跳过证书校验。接口：连接配置增删查、`/test`（版本/当前模式/模式列表）、`/tables`、`/columns`、`/query`；同步驱动放 `spawn_blocking` 内并加超时；错误按认证失败/拒绝/超时/DNS/TLS 分类转中文。
- 查询安全：只允许 `SELECT / WITH / EXPLAIN`，拦截 `;` 多语句；SQL 字面量单引号转义；标识符双引号转义；结果行截断到上限。
- 前端 `tools.js`/`tools.css`：新增 `tool-tab-hana` 标签与面板；保存/编辑/删除/连接，测试成功自动加载模式与表；左侧表名筛选列表，右侧字段列表 + 结果表格（NULL 标记、截断提示、行计数与耗时），底部 SQL 框执行只读查询。

**验收**：本机无真实 HANA 环境——接口自检：空表单拦「请填写服务器地址」；不可达端口返回中文「连接被拒绝」提示；保存/列表/按 id 补密码取表/删除链路正常；`DELETE FROM T` 被拦「只支持查询语句」。无头浏览器：面板 11 个控件就位、函数绑定、无 JS 异常，失败连接红条提示正常。截图 `shots/hana-tab.png`、`shots/hana-test-fail.png`。真实库连通与表/字段/数据浏览需用客户 HANA 环境验收。
