#!/usr/bin/env python3
"""凭证页「为什么是空的」诊断截图（v4.39）。

场景：只带了 credentials.json，没带 .credkey（密钥文件）——凭证页会直接说明原因。
自己起 8897 + 临时数据目录，不动 8899 的真实数据。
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

APP_PORT = 8897
CDP_PORT = 9342
SRC = "/tmp/c_ok/.data"          # 上一步测试造好的正常数据
DATA = "/tmp/credshot-diag"
OUT = "/Users/bytedance/projects/platform/shots/cred-empty-diag-v439.png"


def wait(url, tries=80):
    for _ in range(tries):
        try:
            urllib.request.urlopen(url, timeout=1).read()
            return True
        except Exception:
            time.sleep(0.3)
    return False


def main():
    if not os.path.isdir(SRC):
        print("缺少样例数据，先跑一遍测试脚本")
        return 1
    shutil.rmtree(DATA, ignore_errors=True)
    os.makedirs(os.path.join(DATA, ".data"), exist_ok=True)
    # 只放凭证文件，故意不放 .credkey
    shutil.copy(os.path.join(SRC, "credentials.json"), os.path.join(DATA, ".data", "credentials.json"))

    env = dict(os.environ)
    env["PLATFORM_DATA"] = DATA
    env["PLATFORM_PORT"] = str(APP_PORT)
    srv = subprocess.Popen(["./target/debug/platform"], env=env, cwd=".",
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           start_new_session=True)
    wait(f"http://127.0.0.1:{APP_PORT}/api/credentials")

    S.PORT = CDP_PORT
    profile = "/tmp/cdp-cred-diag"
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
        chrome.kill()
        srv.send_signal(signal.SIGKILL)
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

    print("空态文案:", cdp.eval(
        "(() => { const el = document.querySelector('#cred-list .cred-empty');"
        " return el ? el.innerText.replace(/\\n+/g, ' | ') : 'n/a'; })()"
    ))
    box = cdp.eval(
        "(() => { const c = document.getElementById('cred-list');"
        " if (!c) return null;"
        " const card = c.closest('.card') || c;"
        " const r = card.getBoundingClientRect();"
        " return {x: Math.max(0, r.x - 12), y: Math.max(0, r.y - 12),"
        "         width: Math.min(r.width + 24, 1200), height: Math.min(r.height + 24, 720)}; })()"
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
