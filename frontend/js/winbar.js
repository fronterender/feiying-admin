// 标题栏窗口按钮：最大化 / 取消最大化 合并为同一个按钮，图标随窗口状态切换
(function () {
  const ICON_MAX =
    '<svg viewBox="0 0 16 16"><rect x="3.7" y="3.7" width="8.6" height="8.6" rx="0.6" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
  // 还原态：两个叠放的方框
  const ICON_RESTORE =
    '<svg viewBox="0 0 16 16">' +
    '<rect x="2.6" y="5.4" width="7.6" height="7.6" rx="0.6" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
    '<path d="M5.4 5.4V3.9a0.7 0.7 0 0 1 .7-.7h6.4a0.7 0.7 0 0 1 .7 .7v6.4a0.7 0.7 0 0 1-.7.7H11" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
    "</svg>";

  const btn = document.getElementById("win-max");
  if (!btn) return;

  const isMax = () => !!document.fullscreenElement;

  function sync() {
    const max = isMax();
    btn.innerHTML = max ? ICON_RESTORE : ICON_MAX;
    const label = max ? "取消最大化" : "最大化";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.setAttribute("aria-pressed", String(max));
    btn.classList.toggle("is-max", max);
  }

  btn.addEventListener("click", async () => {
    try {
      if (isMax()) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen({ navigationUI: "hide" });
    } catch (e) {
      if (typeof toast === "function") toast("当前窗口不支持脚本最大化，请用系统窗口按钮");
    }
    sync();
  });

  document.addEventListener("fullscreenchange", sync);

  // 关闭：只关这个标签/窗口，不结束程序。真正关闭只走左下角「设置 → 关闭程序」。
  // 服务常驻，刷新页面、关标签都不影响，重开即用。
  const closeBtn = document.getElementById("win-close");
  if (closeBtn) {
    closeBtn.title = "关闭本窗口（程序继续运行）";
    closeBtn.addEventListener("click", () => {
      if (typeof toast === "function") toast("程序继续运行，重开页面即可继续使用；关闭整个系统请用左下角「设置 → 关闭程序」");
      setTimeout(() => { window.close(); }, 600);
    });
  }

  sync();
})();
