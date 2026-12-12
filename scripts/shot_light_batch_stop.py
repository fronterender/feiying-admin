#!/usr/bin/env python3
"""灯控「批量下发」区截图（v4.36）：新增「全部停止」+ 下拉可选「停止播放」。

用法：先起 8899，再 `python3 scripts/shot_light_batch_stop.py`。
"""
import base64
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shot_liman_login import CHROME, CDP, http_json, ws_connect  # noqa: E402

PORT = 9339
BASE = "http://127.0.0.1:8899"
OUT_DIR = "/Users/bytedance/projects/platform/shots"


def main():
    profile = "/tmp/cdp-light-batch"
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
    print("下拉选项:", cdp.eval(
        "(() => { const s=document.getElementById('lt-batch-act');"
        " return s ? [...s.options].map(o=>o.text).join(' / ') : 'n/a'; })()"
    ))
    cdp.eval("(() => { const s=document.getElementById('lt-batch-act'); if(s) s.value='stop'; return 1; })()")
    time.sleep(0.3)
    box = cdp.eval(
        "(() => { const t=[...document.querySelectorAll('.lt-card')]"
        ".find(c => c.innerText.includes('批量下发')); if(!t) return null;"
        " const r=t.getBoundingClientRect();"
        " return {x:Math.max(0,r.x-8),y:Math.max(0,r.y-8),width:r.width+16,height:r.height+16}; })()"
    )
    if not box:
        print("没找到批量下发卡片")
        proc.kill()
        return 2
    shot = cdp.call("Page.captureScreenshot", {"format": "png", "clip": dict(box, scale=2)})
    path = os.path.join(OUT_DIR, "light-batch-stop-v436.png")
    with open(path, "wb") as f:
        f.write(base64.b64decode(shot["data"]))
    print("截图:", path)
    proc.kill()
    return 0


if __name__ == "__main__":
    sys.exit(main())
