#!/usr/bin/env python3
"""灯控「音量」区截图（v4.34）：保存值回显 + 锁定勾选 + 校验状态。

用法：先起 8899，再 `python3 scripts/shot_light_volume.py`。
需要页面上已有一台设备（脚本不做增删，避免动用户配置）。
"""
import base64
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shot_liman_login import CHROME, CDP, http_json, ws_connect  # noqa: E402

PORT = 9338
BASE = "http://127.0.0.1:8899"
OUT_DIR = "/Users/bytedance/projects/platform/shots"


def main():
    profile = "/tmp/cdp-light-vol"
    subprocess.run(["/bin/rm", "-rf", profile])
    proc = subprocess.Popen(
        [CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
         f"--remote-debugging-port={PORT}", f"--user-data-dir={profile}",
         "--window-size=1440,1000", "about:blank"],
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
    time.sleep(3.2)
    print("音量输入:", cdp.eval("(() => { const e=document.getElementById('ltp-set_vol-vol'); return e ? e.value : 'n/a'; })()"))
    print("状态文案:", cdp.eval("(() => { const e=document.getElementById('lt-vol-tip'); return e ? e.innerText : 'n/a'; })()"))
    print("锁定勾选:", cdp.eval("(() => { const e=document.getElementById('lt-vol-lock'); return e ? e.checked : 'n/a'; })()"))
    box = cdp.eval(
        "(() => { const it=document.querySelector('.lt-pitem-vol'); if(!it) return null;"
        " const sec=it.closest('.lt-sec'); const r=(sec||it).getBoundingClientRect();"
        " return {x:Math.max(0,r.x-8),y:Math.max(0,r.y-8),width:r.width+16,height:r.height+16}; })()"
    )
    if not box:
        print("页面上没有音量行（可能没有设备）")
        proc.kill()
        return 2
    shot = cdp.call("Page.captureScreenshot", {"format": "png", "clip": dict(box, scale=2)})
    path = os.path.join(OUT_DIR, "light-volume-v434.png")
    with open(path, "wb") as f:
        f.write(base64.b64decode(shot["data"]))
    print("截图:", path)
    proc.kill()
    return 0


if __name__ == "__main__":
    sys.exit(main())
