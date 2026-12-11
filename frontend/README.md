# frontend（前端，可独立部署）

纯静态 HTML/CSS/JS，无需构建工具，任何静态服务器都能托管；后端只提供 `/api/*`，两侧通过 CORS 通信。

## 目录

```
frontend/
├── index.html            页面骨架
├── css/  base / layout / square / module / audit
└── js/   config / api / ui / nav / square / workspace / audit / main
```

## 与后端对接

后端地址由 `js/config.js` 的 `API_BASE` 决定，优先级：

1. 地址栏参数 `?api=http://host:port`
2. 页面提前赋值 `window.__API_BASE__ = "http://host:port"`
3. 自动推断：
   - 同源、端口 8899（或同源无端口）→ 直连同源；
   - 其它情况（独立端口 / `file://`）→ 连本机 `http://127.0.0.1:8899`。

后端已开启 CORS（允许任意来源的 GET/POST/OPTIONS + `content-type`），因此独立端口直接可用。

## 本地开发

```bash
# 1. 启动后端（默认 8899，同时也会托管这份目录）
./target/debug/platform

# 2. 另开一个终端，独立起前端（改前端文件刷新即生效）
python3 -m http.server 5173 --directory frontend
# 打开 http://127.0.0.1:5173/
```

只想看 UI、不想起后端时，也能直接双击 `index.html`（`file://` 场景会自动连 8899）。

## 约定

- 后端返回统一结构 `{ success, message, data }`，`data` 内是各模块自己的字段。
- 模块元数据全部来自 `GET /api/modules`，前端不硬编码模块清单。
- 页面每 2s `GET /api/ping`，后端 15s 收不到心跳会退出进程（本地单机模式）。

## 应用审计的数据来源

- 真实查询：后端用 AppID / AppSecret 换 `tenant_access_token`，再 `GET /open-apis/application/v6/applications?page_size=50` 循环翻页直到 `has_more=false`，前端表格上方显示「飞书开放平台 · 循环 N 页」。
- 前提：调用凭证所属应用需开通「获取企业内全部应用的信息」权限并发布版本，否则返回 `211006` 权限缺失。
- 页面只走真实接口，没有演示数据兜底：进入页面时表格为空，填好凭证点「查询」才拉取。
- 「创建时间」列表接口不返回，展示为 `—`；启停请到开放平台管理后台操作。
- 布局：审计页撑满内容区且不出现纵向滚动条，表格行数按可用高度自适应（`fitAuditRows()`），窗口尺寸变化时重算。

## 文件查看的数据来源

- 输入 `user_access_token`（`u-` 开头），以该用户身份遍历三类来源：云盘（我的云空间，逐层递归子文件夹）、可见的知识空间、我的文档库（`my_library`）。
- 权限不足、目录不存在等失败会被跳过，原因汇总成提示条展示在列表上方（如 `1061004` 云盘目录无权、`131006` 知识库无权限），其余结果照常返回。
- 结果按来源分 Tab 筛选（全部 / 云盘 / 知识库 / 我的文档库），支持搜索、导出 CSV。
- 页面同样撑满内容区、不出现纵向滚动条，行数按可用高度自适应（`fitFileRows()`）。
- 缺少用户身份权限时（错误码 99991679），提示条会列出本次缺失的 scope，并提供「复制权限 JSON」按钮，复制结果为开发者后台「权限管理 → 批量导入/导出权限」可直接粘贴的格式：
  `{"scopes": {"user": ["wiki:wiki", ...]}}`。
