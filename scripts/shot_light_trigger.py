#!/usr/bin/env python3
"""灯控「消息触发」卡片截图（v4.32）：滚到页面底部截一张。

用法：先起 8899，再 `python3 scripts/shot_light_trigger.py`。
"""
import base64
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shot_liman_login import CHROME, CDP, http_json, ws_connect  # noqa: E402

PORT = 9336
BASE = "http://127.0.0.1:8899"
OUT_DIR = "/Users/bytedance/projects/platform/shots"


def shoot(cdp, name):
    shot = cdp.call("Page.captureScreenshot", {"format": "png"})
    path = os.path.join(OUT_DIR, name)
    with open(path, "wb") as f:
        f.write(base64.b64decode(shot["data"]))
    print("截图:", path)


def main():
    profile = "/tmp/cdp-light-trigger"
    subprocess.run(["/bin/rm", "-rf", profile])
    proc = subprocess.Popen(
        [CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
         f"--remote-debugging-port={PORT}", f"--user-data-dir={profile}",
         "--window-size=1560,1100", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    ws_url = None
    for _ in range(40):
        try:
            pages = [t for t in http_json("/json/list") if t.get("type") == "page"]
            if pages:
                ws_url = pages[0]["webSocketDebuggerUrl"]
                break
        except Exception:
            pass
        time.sleep(0.3)
    if not ws_url:
        print("CDP 起不来")
        proc.kill()
        return 1

    cdp = CDP(ws_connect(ws_url))
    cdp.call("Page.enable")
    cdp.call("Runtime.enable")
    cdp.call("Page.navigate", {"url": f"{BASE}/?page=light"})
    time.sleep(2.5)
    print("提示文案:", cdp.eval(
        "(() => { const e=document.getElementById('lt-trigger-tip'); return e ? e.innerText : 'n/a'; })()"
    ))
    cdp.eval("(() => { window.scrollTo(0, document.body.scrollHeight); return scrollY; })()")
    time.sleep(0.6)
    # 页面滚动容器不是 window，直接把视口拉高，整页一次截完
    cdp.call("Emulation.setDeviceMetricsOverride", {
        "width": 1560, "height": 2400, "deviceScaleFactor": 1, "mobile": False,
    })
    time.sleep(0.8)
    shoot(cdp, "light-trigger-v432.png")
    proc.kill()
    return 0


if __name__ == "__main__":
    sys.exit(main())
