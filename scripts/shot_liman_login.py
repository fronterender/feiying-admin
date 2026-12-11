import base64
import json
import socket
import struct
import os
import subprocess
import sys
import time
import urllib.request

# 复用 shot_liman_ticket.py 里的极简 CDP 客户端思路
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

PORT = 9333
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
SHOT = "/Users/bytedance/projects/platform/shots/liman-debug-login-ticket.png"
BASE = "http://127.0.0.1:8899"


def http_json(path):
    with urllib.request.urlopen(f"http://127.0.0.1:{PORT}{path}", timeout=3) as r:
        return json.loads(r.read())


def ws_connect(url):
    rest = url[5:]
    hostport, path = rest.split("/", 1)
    path = "/" + path
    host, port = hostport.split(":")
    s = socket.create_connection((host, int(port)), timeout=15)
    key = base64.b64encode(os.urandom(16)).decode()
    req = (f"GET {path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\n"
           f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
    s.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += s.recv(4096)
    return s


def ws_send(s, text):
    data = text.encode()
    mask = os.urandom(4)
    header = bytearray([0x81])
    n = len(data)
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126)
        header += struct.pack(">H", n)
    else:
        header.append(0x80 | 127)
        header += struct.pack(">Q", n)
    header += mask
    s.sendall(bytes(header) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))


def ws_recv(s):
    def rd(n):
        out = b""
        while len(out) < n:
            c = s.recv(n - len(out))
            if not c:
                raise EOFError("socket closed")
            out += c
        return out

    while True:
        h = rd(2)
        op = h[0] & 0x0F
        ln = h[1] & 0x7F
        if ln == 126:
            ln = struct.unpack(">H", rd(2))[0]
        elif ln == 127:
            ln = struct.unpack(">Q", rd(8))[0]
        payload = rd(ln)
        if op == 1:
            return payload.decode()
        if op == 8:
            raise EOFError("closed by peer")


class CDP:
    def __init__(self, ws):
        self.s = ws
        self.n = 0

    def call(self, method, params=None):
        self.n += 1
        mid = self.n
        ws_send(self.s, json.dumps({"id": mid, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(ws_recv(self.s))
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})

    def eval(self, expr):
        r = self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True})
        return r.get("result", {}).get("value")


def main():
    profile = "/tmp/cdp-liman-login"
    subprocess.run(["/bin/rm", "-rf", profile])
    proc = subprocess.Popen(
        [CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
         f"--remote-debugging-port={PORT}", f"--user-data-dir={profile}",
         "--window-size=1360,900", "about:blank"],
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
    cdp.call("Page.navigate", {"url": f"{BASE}/?page=liman"})
    time.sleep(2.5)

    start = """
    (() => {
      const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
      set('lm-url', 'http://127.0.0.1:8899/api/modules/liman/demo/login.html');
      set('lm-account', 'liyanping');
      set('lm-password', 'demo-pass');
      lmLogin();
      return 'started';
    })()
    """
    print("点击开始登录:", cdp.eval(start))

    done = False
    for _ in range(40):
        time.sleep(1)
        state = cdp.eval(
            "(() => { const b = document.querySelector('#lm-result .lm-banner');"
            " return b ? b.className + '|' + b.innerText.replace(/\\s+/g,' ') : ''; })()"
        )
        if state:
            print("结果:", state)
            done = True
            break
    if not done:
        print("等结果超时")

    # 接着点「查询」，确认单号能拿到内容
    print("点击查询:", cdp.eval("(() => { const el = document.getElementById('lm-ticket-no'); if (el) el.value = 'LMIT2026120001'; lmTicket(); return 'started'; })()"))
    ticket_text = ""
    for _ in range(40):
        time.sleep(1)
        ticket_text = cdp.eval(
            "(() => { const b = document.getElementById('lm-ticket');"
            " return b ? b.innerText.replace(/\\s+/g,' ').slice(0, 400) : ''; })()"
        ) or ""
        if ticket_text and ("已返回第一条" in ticket_text or "没查到" in ticket_text or "失败" in ticket_text):
            break
    print("查询结果:", ticket_text)

    # 截整个结果区域：先把窗口调高一点
    cdp.call("Emulation.setDeviceMetricsOverride",
             {"width": 1360, "height": 2600, "deviceScaleFactor": 1, "mobile": False})
    time.sleep(0.6)
    cdp.eval("document.querySelector('#lm-result').scrollIntoView({block:'start'})")
    time.sleep(0.4)
    shot = cdp.call("Page.captureScreenshot", {"format": "png"})
    os.makedirs(os.path.dirname(SHOT), exist_ok=True)
    with open(SHOT, "wb") as f:
        f.write(base64.b64decode(shot["data"]))
    print("截图:", SHOT)
    proc.kill()
    return 0


if __name__ == "__main__":
    sys.exit(main())
