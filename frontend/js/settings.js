/* =========================================================
   左下角「设置」菜单：唯一真正关闭程序的入口
   - 关浏览器标签、刷新页面、点标题栏 ✕ 都不会结束服务
   - 只有这里「关闭程序」才调 /api/shutdown
   ========================================================= */

function toggleSettingsMenu(ev) {
  if (ev && ev.stopPropagation) ev.stopPropagation();
  const menu = document.getElementById("settings-menu");
  if (!menu) return;
  const open = menu.style.display === "block";
  menu.style.display = open ? "none" : "block";
  const caret = document.querySelector(".settings-entry .settings-caret");
  if (caret) caret.innerText = open ? "‹" : "›";
}

function closeSettingsMenu() {
  const menu = document.getElementById("settings-menu");
  if (menu) menu.style.display = "none";
  const caret = document.querySelector(".settings-entry .settings-caret");
  if (caret) caret.innerText = "‹";
}

document.addEventListener("click", (e) => {
  const menu = document.getElementById("settings-menu");
  if (!menu || menu.style.display !== "block") return;
  if (e.target.closest && (e.target.closest("#settings-menu") || e.target.closest("#settings-entry"))) return;
  closeSettingsMenu();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSettingsMenu();
});

/** 关闭程序：确认后通知本地服务结束进程，页面随之不可用。 */function quitApp() {
  closeSettingsMenu();
  openModal(
    "关闭程序",
    `<div style="font-size:13px;line-height:1.8;color:#646a73">
       当前操作是关闭整个服务系统，系统关闭后，无法直接打开。<br/>
       如果您是需要本次退出，可以关闭浏览器标签即可。
     </div>
     <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:18px">
       <button class="btn btn-light" style="height:36px;background:#f1f3f5;color:#646a73" onclick="closeModal()">取消</button>
       <button class="btn btn-primary" style="height:36px;background:#d54941;border-color:#d54941" onclick="confirmQuitApp()">确认关闭</button>
     </div>`
  );
}

async function confirmQuitApp() {
  closeModal();
  try {
    await apiPost("/api/shutdown", {});
    toast("系统已关闭，可关闭浏览器标签");
    setTimeout(() => {
      try { window.close(); } catch (e) { /* 忽略 */ }
      document.body.innerHTML =
        '<div style="height:100vh;display:flex;align-items:center;justify-content:center;' +
        'font-family:-apple-system,\'PingFang SC\',sans-serif;color:#646a73;font-size:14px;text-align:center;line-height:1.8">' +
        '<div>系统已关闭<br/><span style="color:#8f959e;font-size:12px">下次使用请重新启动飞鹰服务管理端</span></div></div>';
    }, 500);
  } catch (e) {
    toast("退出请求失败：本地服务可能已不在运行");
  }
}

/* =========================================================
   「数据目录」：回答“我换了一份 exe，为什么以前的凭证/设备都没了”
   数据根目录跟着 exe 走，先把程序此刻真正认的路径摊开给你看。
   ========================================================= */

async function showDataDir() {
  closeSettingsMenu();
  let d = null;
  try {
    const r = await apiGet("/api/system/paths");
    d = (r && r.data) || null;
  } catch (e) {
    /* 统一在下面提示 */
  }
  if (!d) {
    toast("读不到路径信息：本地服务可能已经停下");
    return;
  }
  window.__dataRootPath = d.data_root || "";

  const row = (k, v) =>
    `<div style="display:flex;gap:10px;padding:6px 0;font-size:12.5px;line-height:1.6;border-bottom:1px solid #f2f3f5">
       <span style="flex:0 0 88px;color:#8f959e">${escapeHtml(k)}</span>
       <span style="flex:1;color:#1f2329;overflow-wrap:anywhere">${escapeHtml(v || "—")}</span>
     </div>`;

  const writable = d.writable
    ? "可写"
    : "不可写，数据存不下来";
  const writableHtml = d.writable
    ? `<span style="color:#2ea121">${writable}</span>`
    : `<span style="color:#d54941">${writable}</span>`;

  const legacy = (d.legacy_dirs || []).length
    ? `<div style="margin-top:10px;padding:9px 11px;background:#fff8e6;border:1px solid #ffe4ba;border-radius:6px;
         font-size:12px;line-height:1.75;color:#8a5a00">
         exe 旁边还留着旧命名的目录：<b>${escapeHtml((d.legacy_dirs || []).join("、"))}</b>（没有点开头）。
         那是老版本放的，当前程序读的是上面的隐藏目录。重开一次程序会把里面的文件补进来；
         也可以在它旁边新建 <b>data-path.txt</b>，写一行旧目录的完整路径，让程序直接去那里读。
       </div>`
    : "";

  openModal(
    "数据目录",
    `<div style="font-size:12.5px;line-height:1.85;color:#646a73">
        数据是跟着 exe 走的：默认写在 exe 同级的 <b>.data</b>（凭证与密钥）和
        <b>.platform_data</b>（灯控等模块配置）。换了一份 exe、或把 exe 挪了位置，
        它认的就是新位置，旧目录里的东西不会自动跟过来。
     </div>
     <div style="margin:12px 0 0">
       ${row("当前程序", d.exe)}
       ${row("exe 目录", d.exe_dir)}
       ${row("数据根目录", d.data_root)}
       ${row("路径来源", d.data_root_source)}
       ${row("凭证文件", d.credentials ? "已找到 credentials.json" : "没有 credentials.json")}
       ${row("灯控配置", d.light_config ? "已找到 light_config.json" : "没有 light_config.json")}
     </div>
     <div style="display:flex;gap:10px;padding:6px 0;font-size:12.5px;line-height:1.6;border-bottom:1px solid #f2f3f5">
       <span style="flex:0 0 88px;color:#8f959e">写入状态</span>
       <span style="flex:1">${writableHtml}</span>
     </div>
     ${legacy}
     <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:18px">
       <button class="btn btn-light" style="height:34px;background:#f1f3f5;color:#646a73" onclick="closeModal()">关闭</button>
       <button class="btn btn-primary" style="height:34px" onclick="copyDataRoot()">复制数据目录</button>
     </div>`
  );
}

function copyDataRoot() {
  const p = window.__dataRootPath || "";
  if (!p) return;
  const done = () => toast("已复制数据目录");
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(p).then(done).catch(() => toast("复制失败，可手动选中文本"));
    return;
  }
  toast("复制失败，可手动选中文本");
}
