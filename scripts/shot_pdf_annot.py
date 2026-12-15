#!/usr/bin/env python3
"""PDF 批注模块截图：打开页面 → 选中一句 → 写批注 → 截图。

用法：python3 scripts/shot_pdf_annot.py [out.png]
依赖：本机 8899 已在跑（./target/debug/platform），Chrome 在默认路径。
"""
import base64
import json
import os
import socket
import struct
import subprocess
import sys
import time
import urllib.request

CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
PORT = 9366
BASE = "http://127.0.0.1:8899"
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "shots", "pdf-annot.png")
W, H = 1500, 980


class WS:
    def __init__(self, url):
        hostport, path = url.split("://", 1)[1].split("/", 1)
        path = "/" + path
        host, port = hostport.split(":")
        self.sock = socket.create_connection((host, int(port)), timeout=30)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (f"GET {path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\n"
               f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
               "Sec-WebSocket-Version: 13\r\n\r\n")
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.sock.recv(4096)
        self.buf = b""

    def send(self, obj):
        data = json.dumps(obj).encode()
        head = bytearray([0x81])
        n, mask = len(data), os.urandom(4)
        if n < 126:
            head.append(0x80 | n)
        elif n < 65536:
            head.append(0x80 | 126)
            head += struct.pack(">H", n)
        else:
            head.append(0x80 | 127)
            head += struct.pack(">Q", n)
        head += mask
        self.sock.sendall(bytes(head) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise EOFError
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv(self):
        b1, b2 = self._read(2)
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack(">H", self._read(2))[0]
        elif length == 127:
            length = struct.unpack(">Q", self._read(8))[0]
        data = self._read(length)
        if (b1 & 0x0F) == 0x8:
            raise EOFError
        return data.decode("utf-8", "replace")

    def call(self, mid, method, params=None):
        self.send({"id": mid, "method": method, "params": params or {}})
        while True:
            msg = json.loads(self.recv())
            if msg.get("id") == mid:
                return msg


SELECT_JS = r"""
(() => {
  const sheet = document.querySelector('.pd-sheet[data-page="1"]');
  if (!sheet) return 'no sheet';
  const walker = document.createTreeWalker(sheet.querySelector('.textLayer'), NodeFilter.SHOW_TEXT);
  let all = '', map = [], n;
  while ((n = walker.nextNode())) { map.push({ node: n, start: all.length }); all += n.nodeValue; }
  let i0 = all.indexOf('PCR');
  if (i0 < 0) i0 = all.indexOf('变更背景');
  if (i0 < 0) i0 = 0;
  const i1 = Math.min(all.length, i0 + 40);
  const find = (idx) => {
    for (let k = map.length - 1; k >= 0; k--) {
      if (map[k].start <= idx) return { node: map[k].node, off: idx - map[k].start };
    }
    return null;
  };
  const a = find(i0), b = find(i1);
  if (!a || !b) return 'no node';
  const r = document.createRange();
  r.setStart(a.node, a.off); r.setEnd(b.node, b.off);
  const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
  document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  return 'selected: ' + r.toString().slice(0, 30);
})()
"""

NOTE_JS = r"""
(() => {
  if (!PDFV.annots.length) return 'no annot';
  const a = PDFV.annots[0];
  a.note = '注意变更内容';
  a.author = '李延平';
  a.time = pdNow();
  PDFV.activeId = a.id;
  pdDrawAllAnnots();
  pdScheduleSave();
  return JSON.stringify({ id: a.id, page: a.page, rects: a.rects.length });
})()
"""


def main():
    proc = subprocess.Popen(
        [CHROME, "--headless=new", f"--remote-debugging-port={PORT}",
         "--user-data-dir=/tmp/pd-shot-profile", "--disable-gpu", "--no-first-run",
         f"--window-size={W},{H}", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        target = None
        for _ in range(60):
            try:
                req = urllib.request.Request(
                    f"http://127.0.0.1:{PORT}/json/new?about:blank", method="PUT")
                target = json.loads(urllib.request.urlopen(req, timeout=2).read())
                break
            except Exception:
                time.sleep(0.25)
        if not target:
            print("Chrome 没起来")
            return 1
        ws = WS(target["webSocketDebuggerUrl"])
        ws.call(1, "Page.enable")
        ws.call(2, "Emulation.setDeviceMetricsOverride",
               {"width": W, "height": H, "deviceScaleFactor": 1, "mobile": False})
        ws.call(3, "Page.navigate", {"url": BASE + "/?page=pdf"})
        time.sleep(9)
        print(ws.call(4, "Runtime.evaluate", {"expression": SELECT_JS, "returnByValue": True})
              ["result"]["result"].get("value"))
        time.sleep(1.2)
        print(ws.call(5, "Runtime.evaluate", {"expression": NOTE_JS, "returnByValue": True})
              ["result"]["result"].get("value"))
        time.sleep(1.6)
        res = ws.call(6, "Page.captureScreenshot", {"format": "png"})
        os.makedirs(os.path.dirname(OUT), exist_ok=True)
        open(OUT, "wb").write(base64.b64decode(res["result"]["data"]))
        print("written", OUT)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except Exception:
            proc.kill()


if __name__ == "__main__":
    sys.exit(main())
