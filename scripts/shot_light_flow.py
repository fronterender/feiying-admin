#!/usr/bin/env python3
"""灯控「先扫描再添加」流程截图（v4.32）。

截三张：设备列表空态、扫描弹窗空清单提示、扫到设备后的「添加」按钮。
用法：先起 8899，再 `python3 scripts/shot_light_flow.py`。
"""
import base64
import os
import socket
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shot_liman_login import CHROME, CDP, http_json, ws_connect  # noqa: E402

PORT = 9335
BASE = "http://127.0.0.1:8899"
OUT_DIR = "/Users/bytedance/projects/platform/shots"


def local_subnet():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = "192.168.0.7"
    finally:
        s.close()
    return ip.rsplit(".", 1)[0]


def shoot(cdp, name):
    shot = cdp.call("Page.captureScreenshot", {"format": "png"})
    path = os.path.join(OUT_DIR, name)
    os.makedirs(OUT_DIR, exist_ok=True)
    with open(path, "wb") as f:
        f.write(base64.b64decode(shot["data"]))
    print("截图:", path)
    return path


def main():
    profile = "/tmp/cdp-light-flow"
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

    print("设备空态:", cdp.eval(
        "(() => { const b=document.querySelector('#lt-devs .lt-empty'); return b ? b.innerText : 'n/a'; })()"
    ))
    shoot(cdp, "light-empty-v432.png")

    print("打开设备检测:", cdp.eval("(() => { ltOpenScan(); return true; })()"))
    time.sleep(0.4)
    print("空清单提示:", cdp.eval(
        "(() => { const b=document.querySelector('.lt-scan-empty'); return b ? b.innerText : 'n/a'; })()"
    ))
    shoot(cdp, "light-scan-empty-v432.png")

    sub = local_subnet()
    print("网段:", sub, "→ 扫 8899（本机自己在开，保证能扫到一台）")
    cdp.eval(
        "(() => { const s=document.getElementById('lts-subnet'); if(s) s.value='%s';"
        " const p=document.getElementById('lts-port'); if(p) p.value='8899'; ltScan(); return 'go'; })()" % sub
    )
    for _ in range(30):
        time.sleep(1)
        txt = cdp.eval("(() => { const h=document.getElementById('lts-hint'); return h ? h.innerText : ''; })()") or ""
        if txt and "扫描中" not in txt:
            print("扫描结果:", txt)
            break
    rows = cdp.eval(
        "(() => Array.from(document.querySelectorAll('#lts-list .lt-scan-row')).slice(0,3)"
        ".map(r => r.innerText.replace(/\\s+/g,' ')).join(' || '))()"
    )
    print("行:", rows)
    time.sleep(0.4)
    shoot(cdp, "light-scan-add-v432.png")
    proc.kill()
    return 0


if __name__ == "__main__":
    sys.exit(main())
