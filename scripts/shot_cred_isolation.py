#!/usr/bin/env python3
"""「凭证互相串台」修复后的截图（v4.38）。

场景：同一个 App ID 存两条凭证（甲/乙），再存一条不同 App ID 的（丙）。
修复前所有 id 都是 "cred-"，点第二条会启动第一条的连接；现在第二条显示「共用连接」。

用法：`python3 scripts/shot_cred_isolation.py`（自己起 8898 + 临时数据目录，不动 8899 的真实数据）。
"""
import base64
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
import signal

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import shot_liman_login as S  # noqa: E402

APP_PORT = 8898
CDP_PORT = 9341
DATA = "/tmp/credshot"
OUT = "/Users/bytedance/projects/platform/shots/cred-isolation-v438.png"


def post(path, body):
    req = urllib.request.Request(
        f"http://127.0.0.1:{APP_PORT}{path}",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())


def main():
    shutil.rmtree(DATA, ignore_errors=True)
    os.makedirs(DATA, exist_ok=True)
    env = dict(os.environ)
    env["PLATFORM_DATA"] = DATA
    env["PLATFORM_PORT"] = str(APP_PORT)
    srv = subprocess.Popen(["./target/debug/platform"], env=env, cwd=".",
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           start_new_session=True)
    for _ in range(80):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{APP_PORT}/api/credentials", timeout=1).read()
            break
        except Exception:
            time.sleep(0.3)

    post("/api/credentials", {"name": "甲·生产", "appId": "cli_a1b2c3", "appSecret": "aaaa1111"})
    post("/api/credentials", {"name": "乙·测试", "appId": "cli_a1b2c3", "appSecret": "bbbb2222"})
    post("/api/credentials", {"name": "丙·另一个应用", "appId": "cli_x9y8z7", "appSecret": "cccc3333"})

    S.PORT = CDP_PORT
    profile = "/tmp/cdp-cred-iso"
    shutil.rmtree(profile, ignore_errors=True)
    chrome = subprocess.Popen(
        [S.CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
         f"--remote-debugging-port={CDP_PORT}", f"--user-data-dir={profile}",
         "--window-size=1280,900", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    ws_url = None
    for _ in range(50):
        try:
            pages = [t for t in S.http_json("/json/list") if t.get("type") == "page"]
            if pages:
                ws_url = pages[0]["webSocketDebuggerUrl"]
                break
        except Exception:
            pass
        time.sleep(0.3)
    if not ws_url:
        print("CDP 起不来")
        chrome.kill(); srv.send_signal(signal.SIGKILL)
        return 1

    cdp = S.CDP(S.ws_connect(ws_url))
    cdp.call("Page.enable")
    cdp.call("Runtime.enable")
    cdp.call("Page.navigate", {"url": f"http://127.0.0.1:{APP_PORT}/?api=http://127.0.0.1:{APP_PORT}"})
    time.sleep(3)
    cdp.eval("(() => { if (typeof openCredentials === 'function') openCredentials(); return 1; })()")
    time.sleep(1.5)
    cdp.eval("(() => { credSync().then(() => credRenderList()); return 1; })()")
    time.sleep(2.0)

    rows = cdp.eval(
        "(() => Array.from(document.querySelectorAll('#cred-list .cred-row, #cred-list > div'))"
        ".slice(0,6).map(e => e.innerText.replace(/\\s+/g,' ').trim().slice(0,90)))()"
    )
    print("列表:", rows)
    print("CRED_ITEMS:", cdp.eval("(() => (typeof CRED_ITEMS !== 'undefined' ? CRED_ITEMS.length : -1))()"))
    cdp.eval("(() => { window.__f=null; fetch('/api/credentials').then(r=>r.json()).then(d=>window.__f=d).catch(e=>window.__f={err:String(e)}); return 1; })()")
    time.sleep(1.5)
    print("fetch:", cdp.eval("(() => JSON.stringify(window.__f||null).slice(0,260))()"))
    btns = cdp.eval(
        "(() => Array.from(document.querySelectorAll('#cred-list button'))"
        ".map(b => (b.innerText||'').trim() + (b.disabled ? '(禁用)' : '')).filter(t => t))()"
    )
    print("按钮:", btns)

    box = cdp.eval(
        "(() => { const c = document.getElementById('cred-list');"
        " if (!c) return null;"
        " const card = c.closest('.card') || c;"
        " const r = card.getBoundingClientRect();"
        " return {x: Math.max(0, r.x - 12), y: Math.max(0, r.y - 12),"
        "         width: Math.min(r.width + 24, 1200), height: Math.min(r.height + 24, 860)}; })()"
    )
    shot = cdp.call("Page.captureScreenshot", {"format": "png", "clip": dict(box, scale=1)})
    with open(OUT, "wb") as f:
        f.write(base64.b64decode(shot["data"]))
    print("截图:", OUT)

    chrome.kill()
    srv.send_signal(signal.SIGKILL)
    return 0


if __name__ == "__main__":
    sys.exit(main())
