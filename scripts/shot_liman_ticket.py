import base64, json, os, socket, struct, subprocess, time, urllib.request, sys

CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
PORT = 9333

def http_json(path, method="GET"):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", method=method)
    return json.load(urllib.request.urlopen(req, timeout=10))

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
        header.append(0x80 | 126); header += struct.pack(">H", n)
    else:
        header.append(0x80 | 127); header += struct.pack(">Q", n)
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

profile = "/tmp/cdp-liman-profile"
subprocess.run(["/bin/rm", "-rf", profile])
proc = subprocess.Popen([CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
                         f"--remote-debugging-port={PORT}", f"--user-data-dir={profile}",
                         "--window-size=1360,1200", "about:blank"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

ws_url = None
for _ in range(40):
    try:
        targets = http_json("/json/list")
        pages = [t for t in targets if t.get("type") == "page"]
        if pages:
            ws_url = pages[0]["webSocketDebuggerUrl"]
            break
    except Exception:
        pass
    time.sleep(0.3)

if not ws_url:
    print("CDP 起不来")
    proc.kill()
    sys.exit(1)

cdp = CDP(ws_connect(ws_url))
cdp.call("Page.enable")
cdp.call("Runtime.enable")
cdp.call("Page.navigate", {"url": "http://127.0.0.1:8899/?page=liman"})
time.sleep(2.5)

script = """
(() => {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set('lm-url', 'http://127.0.0.1:8899/api/modules/liman/demo/login.html');
  set('lm-account', 'liyanping');
  set('lm-password', 'demo-pass');
  set('lm-ticket-no', 'LMIT2026120001');
  lmTicket();
  return 'started';
})()
"""
print("evaluate:", cdp.call("Runtime.evaluate", {"expression": script, "returnByValue": True}).get("result", {}).get("value"))
text = ""
for _ in range(60):
    time.sleep(1)
    text = cdp.call("Runtime.evaluate", {
        "expression": "document.getElementById('lm-ticket') ? document.getElementById('lm-ticket').innerText.slice(0,320) : ''",
        "returnByValue": True}).get("result", {}).get("value") or ""
    if "已返回第一条" in text or "没查到" in text or "失败" in text:
        break
print("--- 查询结果区 ---")
print(text)

shot = cdp.call("Page.captureScreenshot", {"format": "png", "captureBeyondViewport": True})
with open("/Users/bytedance/projects/platform/shots/liman-ticket-browser-v4.22.png", "wb") as f:
    f.write(base64.b64decode(shot["data"]))
print("shot saved")

proc.kill()
subprocess.run(["/bin/rm", "-rf", profile])
