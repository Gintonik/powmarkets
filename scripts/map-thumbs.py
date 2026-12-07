#!/usr/bin/env python3
"""Map thumbnails for the market pages.

For every market with a resort point, opens the live POW Map centred on the RESORT (the API's resort_point; the
station stays hidden until Finalized), hides the map's own controls and panels, and saves a WebP to
<out>/<market_id>.webp. The market page shows it as a link to the map, with the map's attribution under it.

Stdlib only. Drives the headless Chromium shell over the DevTools protocol. Meant for cron (hourly is plenty; the
snow layer changes a few times a day):

  python3 scripts/map-thumbs.py --out /srv/pow-map/data/thumbs

A market whose render fails keeps its previous image; the page hides the image when there is none. Images of
markets that are no longer listed (hidden, see services/web/data/hidden-markets.txt) are deleted.
"""
import argparse
import base64
import glob
import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request

# Everything on the map page except the map canvas and the market pins.
HIDE_UI = (
    "header.brand,#key,#status,#panel,.bottom,.maplibregl-control-container{display:none!important}"
    ".mkt-pin{pointer-events:none}"
)


def find_shell() -> str:
    found = sorted(glob.glob(os.path.expanduser("~/.cache/ms-playwright/chromium_headless_shell-*/chrome-linux/headless_shell")))
    if not found:
        sys.exit("no headless_shell under ~/.cache/ms-playwright; pass --shell")
    return found[-1]


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Page:
    """A minimal DevTools-protocol client (one page, text frames only)."""

    def __init__(self, port: int):
        deadline = time.time() + 20
        while True:
            try:
                pages = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2))
                ws = next(p["webSocketDebuggerUrl"] for p in pages if p.get("type") == "page")
                break
            except Exception:
                if time.time() > deadline:
                    raise
                time.sleep(0.3)
        path = "/" + ws.split("/", 3)[3]
        self.s = socket.create_connection(("127.0.0.1", port), timeout=60)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall(
            (f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
             f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.s.recv(4096)
        self.rest = buf.split(b"\r\n\r\n", 1)[1]
        self.nid = 0

    def _recvn(self, n: int) -> bytes:
        while len(self.rest) < n:
            chunk = self.s.recv(1 << 20)
            if not chunk:
                raise EOFError("devtools closed")
            self.rest += chunk
        d, self.rest = self.rest[:n], self.rest[n:]
        return d

    def _send(self, obj) -> None:
        data = json.dumps(obj).encode()
        n = len(data)
        hdr = bytes([0x81])
        if n < 126:
            hdr += bytes([0x80 | n])
        elif n < 65536:
            hdr += bytes([0x80 | 126]) + struct.pack(">H", n)
        else:
            hdr += bytes([0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        self.s.sendall(hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _recv(self):
        msg = b""
        while True:
            b1, b2 = self._recvn(2)
            n = b2 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._recvn(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._recvn(8))[0]
            msg += self._recvn(n)
            if b1 & 0x80:
                return json.loads(msg)

    def call(self, method: str, params=None):
        self.nid += 1
        self._send({"id": self.nid, "method": method, "params": params or {}})
        while True:
            m = self._recv()
            if m.get("id") == self.nid:
                if "error" in m:
                    raise RuntimeError(f"{method}: {m['error']}")
                return m.get("result", {})

    def js(self, expr: str):
        r = self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True})
        return r.get("result", {}).get("value")


def map_url(base: str, zoom: float, lat: float, lon: float) -> str:
    """The view only, no ?market= (that would open the market's card over the map)."""
    return f"{base.rstrip('/')}/#view={zoom:g}/{lat:.4f}/{lon:.4f}"


def resort_points(api: str):
    d = json.load(urllib.request.urlopen(api, timeout=20))
    out = []
    for m in d.get("markets", []):
        p = m.get("resort_point")
        mid = str(m.get("market_id", ""))
        if not mid.isdigit() or not isinstance(p, dict):
            continue
        lat, lon = p.get("lat"), p.get("lon")
        if isinstance(lat, (int, float)) and isinstance(lon, (int, float)) and -90 <= lat <= 90 and -180 <= lon <= 180:
            out.append((mid, float(lat), float(lon)))
    return out


def render(page: Page, url: str, w: int, h: int, scale: float, settle_s: float) -> bytes:
    page.call("Emulation.setDeviceMetricsOverride", {"width": w, "height": h, "deviceScaleFactor": scale, "mobile": False})
    page.call("Page.navigate", {"url": url})
    deadline = time.time() + 40
    while not page.js("!!document.querySelector('canvas.maplibregl-canvas') && !!document.querySelector('.mkt-pin')"):
        if time.time() > deadline:  # the map is up once the market pins are drawn
            raise RuntimeError("the map did not draw")
        time.sleep(0.5)
    page.js(f"document.head.insertAdjacentHTML('beforeend', {json.dumps('<style>' + HIDE_UI + '</style>')}); true")
    time.sleep(settle_s)  # terrain tiles and the snow frame
    shot = page.call("Page.captureScreenshot", {"format": "webp", "quality": 80})
    return base64.b64decode(shot["data"])


def close_browser(proc, page) -> None:
    """Leaves no browser process behind, on success or error (2026-12-04: terminate() ended only the parent, and
    the renderer and GPU processes piled up on the PC this ran on). Ask it to quit, then kill its process group."""
    try:
        if page is not None:
            page.call("Browser.close")
    except Exception:
        pass
    try:
        proc.wait(5)
    except subprocess.TimeoutExpired:
        pass
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)  # its own session (start_new_session): the whole tree
        else:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        proc.wait(10)
    except subprocess.TimeoutExpired:
        pass


def render_one(shell: str, url: str, a) -> bytes:
    port = free_port()
    profile = tempfile.mkdtemp(prefix="map-thumbs-")
    proc = subprocess.Popen(
        [shell, "--headless", f"--remote-debugging-port={port}", f"--user-data-dir={profile}",
         "--no-sandbox", "--hide-scrollbars", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
         "--lang=en-GB", f"--window-size={a.width},{a.height}", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    page = None
    try:
        page = Page(port)
        page.call("Page.enable")
        img = render(page, url, a.width, a.height, a.scale, a.settle)
        if len(img) < 8000:  # a blank frame is ~3 KB
            raise RuntimeError(f"image looks blank ({len(img)} bytes)")
        return img
    finally:
        close_browser(proc, page)
        shutil.rmtree(profile, ignore_errors=True)


def prune(out: str, keep: set) -> list:
    """Deletes <id>.webp of markets no longer listed (hidden in services/web/data/hidden-markets.txt, or gone).
    Never on an empty list: an API that answers with no markets leaves every image in place."""
    if not keep:
        return []
    removed = []
    for name in sorted(os.listdir(out)):
        stem, ext = os.path.splitext(name)
        if ext == ".webp" and stem.isdigit() and stem not in keep:
            os.remove(os.path.join(out, name))
            removed.append(stem)
    return removed


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--api", default="http://127.0.0.1:8789/api/markets")
    ap.add_argument("--map", default="https://map.pow.markets")
    ap.add_argument("--out", required=True)
    ap.add_argument("--shell", default=None)
    ap.add_argument("--zoom", type=float, default=9)
    ap.add_argument("--width", type=int, default=640)
    ap.add_argument("--height", type=int, default=280)
    ap.add_argument("--scale", type=float, default=2)
    ap.add_argument("--settle", type=float, default=6)
    a = ap.parse_args()

    os.makedirs(a.out, exist_ok=True)
    shell = a.shell or find_shell()
    points = resort_points(a.api)
    ok = 0
    for mid, lat, lon in points:  # a fresh browser per market: one bad render can't spoil the next
        try:
            img = render_one(shell, map_url(a.map, a.zoom, lat, lon), a)
            tmp = os.path.join(a.out, f".{mid}.webp.tmp")
            with open(tmp, "wb") as f:
                f.write(img)
            os.chmod(tmp, 0o644)
            os.replace(tmp, os.path.join(a.out, f"{mid}.webp"))
            ok += 1
        except Exception as e:  # keep the previous image
            print(f"market {mid}: {e}", file=sys.stderr)
    removed = prune(a.out, {mid for mid, _, _ in points})
    if removed:
        print(f"removed thumbs of unlisted markets: {', '.join(removed)}")
    print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} map thumbs: {ok}/{len(points)}")
    if points and ok == 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
