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

/** 关闭程序：确认后通知本地服务结束进程，页面随之不可用。 */
function quitApp() {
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
