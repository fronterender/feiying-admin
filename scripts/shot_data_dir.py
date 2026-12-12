#!/usr/bin/env python3
"""「设置 → 数据目录」弹窗截图（v4.33）：排查换 exe 后读不到旧数据。

用法：先起 8899，再 `python3 scripts/shot_data_dir.py`。
"""
import base64
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shot_liman_login import CHROME, CDP, http_json, ws_connect  # noqa: E402

PORT = 9337
BASE = "http://127.0.0.1:8899"
OUT_DIR = "/Users/bytedance/projects/platform/shots"


def shoot(cdp, name, clip=None):
    args = {"format": "png"}
    if clip:
        args["clip"] = dict(clip, scale=1)
    shot = cdp.call("Page.captureScreenshot", args)
    path = os.path.join(OUT_DIR, name)
    with open(path, "wb") as f:
        f.write(base64.b64decode(shot["data"]))
    print("截图:", path)


def main():
    profile = "/tmp/cdp-data-dir"
    subprocess.run(["/bin/rm", "-rf", profile])
    proc = subprocess.Popen(
        [CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
         f"--remote-debugging-port={PORT}", f"--user-data-dir={profile}",
         "--window-size=1280,900", "about:blank"],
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
    cdp.call("Page.navigate", {"url": f"{BASE}/"})
    time.sleep(3)
    cdp.eval("(() => { showDataDir(); return 1; })()")
    time.sleep(1.2)
    print("弹窗标题:", cdp.eval(
        "(() => { const e=document.querySelector('.modal-head .t'); return e ? e.innerText : 'n/a'; })()"
    ))
    print("数据根目录:", cdp.eval(
        "(() => { const t=document.querySelectorAll('.modal-body div'); return t.length; })()"
    ))
    box = cdp.eval(
        "(() => { const m=document.querySelector('.modal'); if(!m) return null;"
        " const r=m.getBoundingClientRect();"
        " return {x:Math.max(0,r.x-16),y:Math.max(0,r.y-16),width:r.width+32,height:r.height+32}; })()"
    )
    shoot(cdp, "settings-data-dir-v433.png", box)
    proc.kill()
    return 0


if __name__ == "__main__":
    sys.exit(main())
