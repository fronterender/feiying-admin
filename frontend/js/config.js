/* =========================================================
   全局配置：运行状态、图标字典
   ========================================================= */

// 视图状态："square"（模块广场）| "module"（模块工作台）
let view = "square";
let currentModule = null;
let modules = [];
let chatHistory = [];

/**
 * 后端地址（前后端分离的关键）。
 * 优先级：地址栏 ?api=http://host:port → 全局 __API_BASE__ → 自动推断。
 * 自动推断：通过服务器 IP/域名打开时连接同源后端；本机独立前端或 file:// 连接本机 8899。
 */
const DEFAULT_API_BASE = "http://127.0.0.1:8899";
const API_BASE = (() => {
  const q = new URLSearchParams(location.search).get("api");
  if (q) return q.replace(/\/$/, "");
  if (typeof window.__API_BASE__ === "string" && window.__API_BASE__) {
    return window.__API_BASE__.replace(/\/$/, "");
  }
  if (location.protocol === "file:") return DEFAULT_API_BASE;
  const localHost = ['127.0.0.1', 'localhost', '[::1]', '::1', ''].includes(location.hostname);
  // A remote device must never call its own loopback for the server's APIs/SSE.
  if (!localHost && ['http:', 'https:'].includes(location.protocol)) return '';
  if (localHost && (location.port === '8899' || location.port === '')) return '';
  return DEFAULT_API_BASE;
})();

// 应用审计页状态
const audit = {
  apps: [],
  summary: { total: 0, enabled: 0, disabled: 0 },
  elapsed: 0,
  queriedAt: "",
  tab: "all",       // all | enabled | disabled
  keyword: "",
  sort: "default",  // default | name | status
  page: 1,
  pageSize: 8,     // 首屏先占位，渲染后按可用高度自适应
  loaded: false,
  pages: 0,        // 接口翻页次数
  error: "",       // 最近一次查询错误
};

// 文件查看页状态
const files = {
  items: [],
  summary: { total: 0, drive: 0, wiki: 0, personal: 0 },
  warnings: [],     // 权限不足 / 接口错误提示
  scopes: [],       // 上游返回的缺失 scope（拼成开发者后台可导入的 JSON）
  warnHidden: false, // 用户手动关闭了提示卡（折叠为一行，可重新展开）
  querying: false,   // 查询进行中（按钮显示耗时、列表显示进度提示）
  progressFiles: 0,  // 实时进度：已检索到的文件条数
  progressReqs: 0,   // 实时进度：已发出的上游请求数
  identity: "",     // token 对应用户
  filtered: 0,      // 因“所有者不是当前用户”被过滤掉的条数
  elapsed: 0,
  queriedAt: "",
  tab: "all",       // all | drive | wiki | personal
  keyword: "",
  sort: "default",  // default | name
  page: 1,
  pageSize: 8,
  loaded: false,
  error: "",
  checkpoint: "",   // 断点位置描述（后端返回）
  queryId: "",      // 本次查询 ID（断点文件同名保存）
  cacheExpires: "", // 断点缓存到期时刻（HH:MM）
  resumed: 0,       // 本次续查时断点里已有的条数
  cached: false,    // 是否直接复用上次完整结果
  aborting: false,  // 正在中止
  gen: 0,           // 查询代次：中止后让挂起的请求结果作废
};

// ----- 模块图标（线性 SVG） -----
const ICONS = {
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/></svg>',
  monitor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4M7 10l2.5 2.5L12 9l2 2 3-3"/></svg>',
  chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 018 0v3"/></svg>',
  bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 10-12 0c0 7-3 8-3 8h18s-3-1-3-8M10.3 21a2 2 0 003.4 0"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6l-5 6 5 6M16 6l5 6-5 6M13 4l-3 16"/></svg>',
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H7a2 2 0 00-2 2v16a2 2 0 002 2h10a2 2 0 002-2V7z"/><path d="M14 2v5h5M9 13h6M9 17h6"/></svg>',
  apps: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/></svg>',
  cross: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-7 7M8.5 8.5l7 7"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
  gift: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4" rx="1"/><path d="M5 12v8a1 1 0 001 1h12a1 1 0 001-1v-8M12 8v13"/><path d="M12 8S10.5 3 8 3a2.5 2.5 0 000 5h4zM12 8s1.5-5 4-5a2.5 2.5 0 010 5h-4z"/></svg>',
  liman: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5v14h6"/><path d="M13.2 19V5l3.4 8 3.4-8v14"/></svg>',
  mail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2.8" y="5" width="18.4" height="14" rx="2.4"/><path d="M3.4 6.4l8.6 6.2 8.6-6.2"/></svg>',
  bolt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L4.5 13.5H11l-1 8.5 8.5-11.5H12z"/></svg>',
};

// ----- 文件类型图标（与飞书云文档一致的配色与造型） -----
const FILE_KIND_ICONS = {
  文档: '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#3370FF"/><path d="M11.5 6.5h5l3.5 3.5v11a2 2 0 0 1-2 2h-6.5a2 2 0 0 1-2-2V8.5a2 2 0 0 1 2-2z" fill="#fff"/><path d="M13 13.5h6M13 16.5h6M13 19.5h4" stroke="#BBD0FF" stroke-width="1.3" stroke-linecap="round"/></svg>',
  多维表格: '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#7C5CFF"/><path d="M14 6.5 16.5 9 14 11.5 11.5 9z" fill="#fff"/><path d="M14 16.5 16.5 19 14 21.5 11.5 19z" fill="#fff"/><path d="M9 11.5 11.5 14 9 16.5 6.5 14z" fill="#fff"/><path d="M19 11.5 21.5 14 19 16.5 16.5 14z" fill="#fff"/></svg>',
  表格: '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#34C724"/><rect x="6" y="6" width="16" height="16" rx="2" fill="#fff"/><path d="M6 14h16M14 6v16" stroke="#34C724" stroke-width="1.4"/></svg>',
  思维笔记: '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#3FA9F5"/><circle cx="8.5" cy="9" r="2.2" fill="#fff"/><circle cx="19.5" cy="14" r="2.2" fill="#fff"/><circle cx="19.5" cy="20.5" r="2.2" fill="#fff"/><path d="M10.7 9h3.3a3 3 0 0 1 3 3v.2M10.7 9v7.5a4 4 0 0 0 4 4h2.6" stroke="#fff" stroke-width="1.5" fill="none"/></svg>',
  幻灯片: '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#FF9F0A"/><rect x="6" y="7.5" width="16" height="11" rx="1.8" fill="#fff"/><path d="M10 18.5v3h8v-3" stroke="#fff" stroke-width="1.6" fill="none"/><path d="M12 11.5h8M12 14.5h6" stroke="#FFD9A0" stroke-width="1.2" stroke-linecap="round"/></svg>',
  文件: '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#8F959E"/><path d="M11 6h5l3.5 3.5V22a1.6 1.6 0 0 1-1.6 1.6H11a1.6 1.6 0 0 1-1.6-1.6V7.6A1.6 1.6 0 0 1 11 6z" fill="#fff"/><path d="M16 6v3.5H19.5" stroke="#C9CDD4" stroke-width="1.2" fill="none"/></svg>',
  文件夹: '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#FFB400"/><path d="M7 9.5a2 2 0 0 1 2-2h3.6l2 2.2H21a2 2 0 0 1 2 2v8.2a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2z" fill="#fff"/></svg>',
  知识库: '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#13A8A8"/><path d="M7.5 7.5h5.2a1.6 1.6 0 0 1 1.3.7v11.6a4.6 4.6 0 0 0-3-1.3H7.5z" fill="#fff"/><path d="M20.5 7.5h-5.2a1.6 1.6 0 0 0-1.3.7v11.6a4.6 4.6 0 0 1 3-1.3h3.5z" fill="#E6F7F5"/></svg>',
};

// ----- 云盘“文件”按扩展名取图标（与飞书客户端一致的彩色格式图标） -----
const SVG_BASE = 'viewBox="0 0 28 28"';
const extIcon = (color, text) =>
  `<svg ${SVG_BASE}><rect x="1" y="1" width="26" height="26" rx="6" fill="${color}"/><text x="14" y="17.6" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif" font-size="${text.length > 3 ? 7.2 : 8.6}" font-weight="600" fill="#fff">${text}</text></svg>`;

const FILE_EXT_ICONS = {
  pdf: extIcon("#E54545", "PDF"),
  doc: extIcon("#3370FF", "DOC"),
  docx: extIcon("#3370FF", "DOC"),
  xls: extIcon("#2AA53A", "XLS"),
  xlsx: extIcon("#2AA53A", "XLS"),
  csv: extIcon("#2AA53A", "CSV"),
  ppt: extIcon("#FF8A0A", "PPT"),
  pptx: extIcon("#FF8A0A", "PPT"),
  key: extIcon("#FF8A0A", "KEY"),
  zip: extIcon("#6E7780", "ZIP"),
  rar: extIcon("#6E7780", "RAR"),
  "7z": extIcon("#6E7780", "7Z"),
  tar: extIcon("#6E7780", "TAR"),
  gz: extIcon("#6E7780", "GZ"),
  png: '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#7C5CFF"/><rect x="7" y="8" width="14" height="12" rx="1.6" fill="#fff"/><circle cx="11" cy="12" r="1.6" fill="#7C5CFF"/><path d="M8.2 18l4-4.2 2.6 2.6 2.4-2.4 2.6 4z" fill="#7C5CFF"/></svg>',
};

// 简化：同族扩展名复用同一图标
["jpg", "jpeg", "gif", "webp", "bmp", "svg", "heic", "heif"].forEach((k) => { FILE_EXT_ICONS[k] = FILE_EXT_ICONS.png; });
FILE_EXT_ICONS.mp4 = '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#2B3343"/><rect x="6.5" y="8" width="15" height="12" rx="2" fill="#fff" opacity="0.9"/><path d="M12 11.2v5.6l4.6-2.8z" fill="#2B3343"/></svg>';
["mov", "avi", "mkv", "webm", "m4v", "flv", "wmv"].forEach((k) => { FILE_EXT_ICONS[k] = FILE_EXT_ICONS.mp4; });
FILE_EXT_ICONS.mp3 = '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#14B8A6"/><circle cx="11.4" cy="19" r="2.3" fill="#fff"/><circle cx="18.6" cy="17.4" r="2.3" fill="#fff"/><path d="M13.7 19V11.6l7.2-1.6v5.4" stroke="#fff" stroke-width="1.5" fill="none" stroke-linejoin="round"/></svg>';
["wav", "m4a", "aac", "flac", "ogg", "amr"].forEach((k) => { FILE_EXT_ICONS[k] = FILE_EXT_ICONS.mp3; });
FILE_EXT_ICONS.txt = '<svg viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="6" fill="#8F959E"/><rect x="8" y="7" width="12" height="14" rx="1.6" fill="#fff"/><path d="M10.5 11h7M10.5 14h7M10.5 17h4.5" stroke="#8F959E" stroke-width="1.2" stroke-linecap="round"/></svg>';
["md", "markdown", "log", "json", "xml", "yml", "yaml", "ini", "conf"].forEach((k) => { FILE_EXT_ICONS[k] = FILE_EXT_ICONS.txt; });

// ----- 应用图标（审计表格行内） -----
const APP_ICONS = {
  shop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9h18l-1.5 11h-15z"/><path d="M8 9V7a4 4 0 018 0v2"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20s-7-4.5-7-9.5A4 4 0 0112 7a4 4 0 017 3.5C19 15.5 12 20 12 20z"/></svg>',
  gift: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="9" width="18" height="11" rx="2"/><path d="M12 9v11M3 13h18M12 9c2-4 5-2 3 0M12 9c-2-4-5-2-3 0"/></svg>',
  user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0114 0"/></svg>',
  grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="8" rx="1"/><rect x="3" y="13" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/></svg>',
  bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 10-12 0c0 7-3 8-3 8h18s-3-1-3-8M10.3 21a2 2 0 003.4 0"/></svg>',
  cart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4h2l2.5 11h11l2-8H6"/><circle cx="9" cy="19" r="1.5"/><circle cx="17" cy="19" r="1.5"/></svg>',
  ticket: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h18v3a2 2 0 000 4v3H3v-3a2 2 0 000-4z"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 4v10l-8 4-8-4V7z"/><path d="M4 7l8 4 8-4M12 11v10"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6"/><path d="M16 16l4 4"/></svg>',
  store: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h16v11H4z"/><path d="M3 9l2-5h14l2 5M9 20v-6h6v6"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4l2.5 5 5.5.8-4 4 1 5.5-5 2.7-5-2.7 1-5.5-4-4 5.5-.8z"/></svg>',
  robot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="11" rx="3"/><circle cx="9" cy="13" r="1.5"/><circle cx="15" cy="13" r="1.5"/><path d="M12 8V4M8 19v2M16 19v2"/></svg>',
  comment: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>',
  wrench: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4a5 5 0 016 6l-9 9-3-3z"/><path d="M6 20l-2-2 6-6 3 3z"/></svg>',
  truck: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="1.5"/><circle cx="17" cy="18" r="1.5"/></svg>',
  pay: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M3 10h18"/></svg>',
  invoice: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/></svg>',
  sms: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 17l-1 4 5-4M8 9h8M8 13h5"/></svg>',
  sync: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 8a8 8 0 00-14-3M4 16a8 8 0 0014 3"/><path d="M20 4v4h-4M4 20v-4h4"/></svg>',
  chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H7a2 2 0 00-2 2v16a2 2 0 002 2h10a2 2 0 002-2V7z"/><path d="M14 2v5h5"/></svg>',
  people: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3"/><path d="M3 19a6 6 0 0112 0M16 5a3 3 0 010 6M18 19a5 5 0 00-2-4"/></svg>',
  flow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="7" height="6" rx="1.5"/><rect x="14" y="14" width="7" height="6" rx="1.5"/><path d="M10 7h4a3 3 0 013 3v4"/></svg>',
  globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 4 3 14 0 18M12 3c-3 4-3 14 0 18"/></svg>',
  api: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="8" cy="12" r="1.5"/><circle cx="16" cy="12" r="1.5"/></svg>',
  apps: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
  template: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>',
};

// ----- 图标配色 -----
const ICON_BG = {
  blue:   { bg: "#e8f0fe", fg: "#2f6bff" },
  orange: { bg: "#fff3e0", fg: "#f59e0b" },
  purple: { bg: "#f1ecfd", fg: "#8b5cf6" },
  cyan:   { bg: "#e3f4fd", fg: "#0ea5e9" },
  pink:   { bg: "#fdeef3", fg: "#ec4899" },
  green:  { bg: "#e9f9ef", fg: "#22c55e" },
  teal:   { bg: "#e0f7f4", fg: "#14b8a6" },
  gray:   { bg: "#f1f3f5", fg: "#9aa3b2" },
};
