#!/usr/bin/env python3
"""Storm loop for the home page hero.

Picks the region with the most forecast snow over the next 5 days (the POW Map's summit forecast,
resort-summit-blocks.json), preferring one with live markets, opens the live POW Map there with its own UI hidden
(the market pins stay), steps the time slider through about 18 frames of the 6-hour snowfall and writes:

Wide screens get the region right of the text, 1440x760 CSS px rendered at 2x (2880x1520); phones get it below the
text, 390x660 CSS px rendered at 2x (780x1320). The loop is a muted WebM video, encoded by the same headless browser
(WebCodecs: AV1 and VP9; there is no H.264 encoder on the server), with the animated WebP as the fallback for
browsers that play neither:

  <out>/loop-av1-2x.webm      wide, AV1, 2880x1520 (<= 900 KB): 2x screens and screens wider than 1440 CSS px
  <out>/loop-av1.webm         wide, AV1, 1440x760 (<= 400 KB): 1x screens up to 1440 px
  <out>/loop-vp9-2x.webm      wide, VP9, 2880x1520 (<= 1100 KB): browsers without AV1 (Safari)
  <out>/loop.webp             wide, animated WebP, 1440x760 (<= 500 KB): browsers that play no WebM video
  <out>/loop-phone-av1.webm   phone, AV1, 780x1320 (<= 500 KB); loop-phone-vp9.webm, loop-phone.webp likewise
  <out>/poster.webp           the frame with the most snow, light (1x, low quality): the page's first paint
  <out>/poster-2x.webp        the same at 2x (<= 60 KB), for 2x and wide screens (srcset)
  <out>/poster-phone.webp     the same, phone framing (1x: it is the phone's LCP)
  <out>/still.webp            the same frame, sharp: for viewers who asked for less motion (loaded after the page)
  <out>/still-2x.webp         the same at 2x; still-phone.webp (2x) likewise
  <out>/hero.json             region name, the views, each frame's forecast time, per set the pins' screen positions
                              (CSS px of the set) with their market ids, the videos and where the "Open map" cue
                              covers the fewest map labels

Run after each POW Map forecast or summit data run (cron), under the map's data-job venv, which has Pillow:

  ~/pow-map/data-job/.venv/bin/python -I scripts/hero-loop.py --out /srv/pow-map/data/hero

Cron (installed by MAIN): after the map's forecast job (:40 at 01/07/13/19 UTC, plus the thumbnails at :50) and after
the summit fetches (08:20 and 20:20, stations at :30; tier B at 21:00). timeout -k: SIGTERM closes the browser first.

  10 2,8,14,20 * * * cd $HOME/pow-markets && timeout -k 30 600 $HOME/pow-map/data-job/.venv/bin/python -I scripts/hero-loop.py --out /srv/pow-map/data/hero >> $HOME/hero-loop.log 2>&1
  45 8,20 * * *      (the same command)
  20 21 * * *        (the same command)

One run at a time (flock on --lock, ~/.cache/hero-loop.lock). Everything is rendered in memory and checked first; a
failed run leaves the last good set in place, and hero.json is replaced last so it never points at a half-written set.
The site serves <out> at pow.markets/hero/ (Caddy, same origin: no extra connection before the first paint).
"""
import argparse
import calendar
import fcntl
import importlib.util
import io
import json
import math
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("map_thumbs", os.path.join(HERE, "map-thumbs.py"))
map_thumbs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(map_thumbs)  # the DevTools client and the browser clean-up, shared with the thumbnails

# Everything on the map page except the map itself; the market pins live inside #map and stay, with the resort name
# only: a price baked into the picture would go stale between runs (the cards under the hero show the live price).
# Their pulse is stopped so it does not flicker from frame to frame.
HIDE_UI = ("body > *:not(#map){display:none!important}.maplibregl-control-container{display:none!important}"
           ".mkt-yes,.mkt-state{display:none!important}.mkt-pulse::before{animation:none!important}")
TILE = 512  # MapLibre's world is 512 px wide at zoom 0
RADIUS_KM = 250  # a "region": the resorts within this distance of its centre
TOP_K = 10  # a region's score: the mean snow of its TOP_K snowiest resorts (a dense region is not a snowier one)
FOCUS = (0.66, 0.45)  # where the region's centre sits in the frame: right of the hero text
LIVE_PHASES = ("open", "paused")
PHONE = (390, 660)  # the phone set, CSS px (rendered at 2x)
POSTER_Q = (42, 34, 26, 20)  # the first-paint poster's WebP qualities, tried in turn
POSTER_MAX_KB = 28  # its budget: 14 KB on a phone paints at 0.86 s on fast 4G, 55 KB at 1.8 s
POSTER_2X_MAX_KB = 60  # the 2x poster (wide screens only; phones keep the light 1x one)
PHONE_FOCUS = (0.5, 0.72)  # below the hero text on a phone
# Where the market points may sit, as fractions of the frame's height (a pin label half hidden by
# the featured card). The card overlaps the hero's foot: on wide screens it covers the picture from ~0.78 of its height,
# on a 390 px phone from ~0.91; the phone's text covers it down to ~0.56. A pin's label sits just above its point.
PIN_BAND = {"": (0.18, 0.74), "-phone": (0.62, 0.86)}
# The loop videos, per set: (file suffix, codec family, size divisor of the 2x frames, KB budget). Listed in the order
# the page prefers them; it picks the first family the browser plays, then the smallest file sharp enough for the
# screen. Each is encoded at the lowest quantizer (best quality) that fits its budget.
VIDEOS = {
    "": (("av1-2x", "av1", 1, 900), ("av1", "av1", 2, 400), ("vp9-2x", "vp9", 1, 1100)),
    "-phone": (("av1", "av1", 1, 500), ("vp9", "vp9", 1, 600)),
}
QUANTIZERS = (10, 14, 18, 22, 28, 34, 40, 46)  # AV1/VP9 0-63, lower is sharper
# Per family: WebCodecs codec string by AV1/VP9 level (the larger picture needs level 5), the Matroska codec id.
CODECS = {
    "av1": {"big": "av01.0.12M.08", "small": "av01.0.08M.08", "id": "V_AV1"},
    "vp9": {"big": "vp09.00.50.08", "small": "vp09.00.40.08", "id": "V_VP9"},
}
CUE = (150, 44)  # room for the "Open map" cue pill (CSS px, with a margin): placed where it covers the fewest labels


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * 6371 * math.asin(min(1.0, math.sqrt(a)))


def snow_next(r: dict, now: float, hours: float, block_h: int) -> float:
    """cm of snow forecast at the resort from now over the next `hours`: the mean of the models that have data."""
    t0 = r.get("t0")
    if not isinstance(t0, (int, float)):
        return 0.0
    totals = []
    for series in (r.get("snow") or {}).values():
        if not isinstance(series, list) or not series:
            continue
        s = 0.0
        for i, v in enumerate(series):
            start = t0 + i * block_h * 3600
            if now <= start < now + hours * 3600 and isinstance(v, (int, float)) and v > 0:
                s += v
        totals.append(s)
    return sum(totals) / len(totals) if totals else 0.0


def live_markets(markets: list) -> list:
    out = []
    for m in markets:
        p = m.get("resort_point")
        mid = str(m.get("market_id", ""))
        if m.get("phase") in LIVE_PHASES and mid.isdigit() and isinstance(p, dict):
            lat, lon = p.get("lat"), p.get("lon")
            if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
                out.append({"id": mid, "lat": float(lat), "lon": float(lon), "resort": m.get("resort"),
                            "region": (m.get("source") or {}).get("region")})
    return out


def pick_region(blocks: dict, resorts_geo: dict, markets: list, now: float, hours: float = 120) -> dict:
    """The region with the most forecast snow in the next `hours`: around each of the snowiest resorts, the mean of
    the TOP_K snowiest resorts within RADIUS_KM (a storm, not one lucky summit, and not just many resorts). A region
    with a live market wins over a snowier one without, as long as it has at least half the snow. Its centre is
    the middle of the storm (the snow-weighted mean of those resorts) and the region's live markets."""
    block_h = int(blocks.get("blockHours") or 3)
    names = {f["properties"].get("id"): f["properties"] for f in resorts_geo.get("features", [])}
    pts = []
    for rid, r in (blocks.get("resorts") or {}).items():
        lat, lon = r.get("lat"), r.get("lon")
        if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
            continue
        cm = snow_next(r, now, hours, block_h)
        if cm > 0:
            pts.append((rid, float(lat), float(lon), cm))
    live = live_markets(markets)
    if not pts:
        if not live:
            raise RuntimeError("no forecast snow and no live market")
        m = live[0]
        return {"name": m["region"] or m["resort"] or "", "lat": m["lat"], "lon": m["lon"], "snow_cm": 0.0,
                "resorts": 0, "markets": [x["id"] for x in live if haversine_km(m["lat"], m["lon"], x["lat"], x["lon"]) <= RADIUS_KM]}
    pts.sort(key=lambda p: -p[3])
    cands = []
    for rid, lat, lon, _ in pts[:300]:  # the centre of a big storm is among the snowiest resorts
        near = [p for p in pts if abs(p[1] - lat) < 3 and haversine_km(lat, lon, p[1], p[2]) <= RADIUS_KM]
        mk = [m for m in live if haversine_km(lat, lon, m["lat"], m["lon"]) <= RADIUS_KM]
        top = sorted((p[3] for p in near), reverse=True)[:TOP_K]
        cands.append((sum(top) / len(top), near, mk))
    best = max(c[0] for c in cands)
    score, near, mk = max(cands, key=lambda c: (bool(c[2]) and c[0] >= 0.5 * best, c[0]))
    core = sorted(near, key=lambda p: -p[3])[:TOP_K]
    w = sum(p[3] for p in core)
    slat = sum(p[1] * p[3] for p in core) / w
    slon = sum(p[2] * p[3] for p in core) / w
    # Frame the storm and the region's live markets together: the middle of the box around them.
    lats, lons = [slat] + [m["lat"] for m in mk], [slon] + [m["lon"] for m in mk]
    lat, lon = (min(lats) + max(lats)) / 2, (min(lons) + max(lons)) / 2
    # The name: the markets' region (the site's own names), else the resorts' region (a state or province).
    name = Counter(m["region"] for m in mk if m["region"]).most_common(1)
    if not name:
        votes = Counter()
        for p in near:
            props = names.get(p[0]) or {}
            label = props.get("region") or props.get("country")
            if label:
                votes[label] += p[3]
        name = votes.most_common(1)
    return {"name": name[0][0] if name else "", "lat": round(lat, 4), "lon": round(lon, 4), "snow_cm": round(score, 1),
            "resorts": len(near), "markets": [m["id"] for m in mk]}


def world_xy(lat: float, lon: float, zoom: float) -> tuple:
    size = TILE * 2 ** zoom
    lat = max(-85.05, min(85.05, lat))
    s = math.sin(math.radians(lat))
    return (lon + 180) / 360 * size, (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * size


def from_world(x: float, y: float, zoom: float) -> tuple:
    size = TILE * 2 ** zoom
    lon = x / size * 360 - 180
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / size))))
    return lat, lon


def view_for(lat: float, lon: float, zoom: float, w: int, h: int, focus=FOCUS) -> dict:
    """The map centre that puts (lat, lon) at `focus` (fractions of the frame)."""
    x, y = world_xy(lat, lon, zoom)
    clat, clon = from_world(x - (focus[0] - 0.5) * w, y - (focus[1] - 0.5) * h, zoom)
    return {"zoom": zoom, "lat": round(clat, 4), "lon": round(((clon + 180) % 360) - 180, 4)}


def project(lat: float, lon: float, view: dict, w: int, h: int) -> tuple:
    cx, cy = world_xy(view["lat"], view["lon"], view["zoom"])
    x, y = world_xy(lat, lon, view["zoom"])
    size = TILE * 2 ** view["zoom"]
    dx = (x - cx + size / 2) % size - size / 2  # the short way round the antimeridian
    return w / 2 + dx, h / 2 + (y - cy)


def clear_view(view: dict, points: list, w: int, h: int, band: tuple) -> dict:
    """The view moved north or south (up to a fifth of the frame) so the market points in the frame sit inside the
    band (fractions of the height): the lowest one first, without pushing the highest out of the top of the band."""
    lo, hi = band[0] * h, band[1] * h
    ys = [y for x, y in (project(lat, lon, view, w, h) for lat, lon in points) if 0 <= x <= w and -0.2 * h <= y <= 1.2 * h]
    if not ys:
        return view
    d = 0.0
    if max(ys) > hi:
        d = min(max(ys) - hi, max(0.0, min(ys) - lo))  # positive: the map moves up (its centre south)
    elif min(ys) < lo:
        d = -min(lo - min(ys), max(0.0, hi - max(ys)))
    d = max(-0.2 * h, min(0.2 * h, d))
    if abs(d) < 0.5:
        return view
    cx, cy = world_xy(view["lat"], view["lon"], view["zoom"])
    lat, lon = from_world(cx, cy + d, view["zoom"])
    return {"zoom": view["zoom"], "lat": round(lat, 4), "lon": round(((lon + 180) % 360) - 180, 4)}


def match_pins(pins: list, markets: list, view: dict, w: int, h: int) -> list:
    """Gives each pin on screen the ids of the markets it stands for. A market pin sits just above its resort
    point (anchor bottom, 6 px up); a group pin sits at the mean of its members."""
    by_id = {m["id"]: m for m in markets}
    pts = {m["id"]: project(m["lat"], m["lon"], view, w, h) for m in markets}
    out, taken = [], set()
    for p in sorted(pins, key=lambda p: p.get("group", False)):  # single pins first
        ax, ay = p["x"] + p["w"] / 2, p["y"] + p["h"] + 6
        reach = 200 if p.get("group") else 24
        ids = [mid for mid, (x, y) in pts.items() if mid not in taken and math.hypot(x - ax, y - ay) <= reach]
        if not p.get("group"):
            ids = sorted(ids, key=lambda i: math.hypot(pts[i][0] - ax, pts[i][1] - ay))[:1]
        if not ids:
            continue
        if p["x"] < 0 or p["y"] < 0 or p["x"] + p["w"] > w or p["y"] + p["h"] > h:
            continue  # cut off at the edge: not a usable hotspot
        taken.update(ids)
        lat = sum(by_id[i]["lat"] for i in ids) / len(ids)
        lon = sum(by_id[i]["lon"] for i in ids) / len(ids)
        out.append({"ids": ids, "lat": round(lat, 4), "lon": round(lon, 4), "label": p.get("label", ""), "group": bool(p.get("group")), "live": bool(p.get("live")),
                    "x": round(p["x"]), "y": round(p["y"]), "w": round(p["w"]), "h": round(p["h"])})
    return out


def pick_frames(manifest: dict, now: float, hours: float, n: int) -> list:
    """Indices into manifest.frames (= the map's slider values): up to n consecutive frames from now, within hours."""
    def ts(iso: str) -> float:
        return calendar.timegm(time.strptime(iso, "%Y-%m-%dT%H:%M:%SZ"))
    frames = manifest.get("frames") or []
    idx = [i for i, f in enumerate(frames) if now - 6 * 3600 < ts(f["valid"]) <= now + hours * 3600]
    return idx[:n]  # consecutive frames: an even 6-hour step


def fetch_json(url: str):
    return json.load(urllib.request.urlopen(url, timeout=30))


PIN_JS = """Array.from(document.querySelectorAll('.mkt-pin')).map(el => { const r = el.getBoundingClientRect();
  return {x: r.left, y: r.top, w: r.width, h: r.height, group: el.classList.contains('mkt-group'),
          live: el.classList.contains('is-live'), label: (el.querySelector('.mkt-name') || {}).textContent || ''}; })"""


PROFILE_PREFIX = "hero-loop-"


def _die_with_parent() -> None:
    """In the browser's process, before it starts: the kernel kills it if this script dies without its `finally`
    (SIGKILL, or a crash), so a browser never outlives the run (Linux; elsewhere nothing)."""
    try:
        import ctypes
        ctypes.CDLL(None, use_errno=True).prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG
    except Exception:
        pass


def sweep_stale_browsers(tmp: str = tempfile.gettempdir()) -> int:
    """Kills browsers (whole process groups) and removes profiles left by an earlier run that died without closing
    them (6 headless_shell left). Only called while holding the run lock, so no live run owns one.
    Matches the exact profile folder prefix in each process's own command line; never a pattern match on others."""
    mark = f"--user-data-dir={os.path.join(tmp, PROFILE_PREFIX)}".encode()
    groups = set()
    for pid in os.listdir("/proc") if os.path.isdir("/proc") else []:
        if not pid.isdigit() or int(pid) == os.getpid():
            continue
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                args = f.read().split(b"\0")
        except OSError:
            continue
        if any(x.startswith(mark) for x in args):
            try:
                groups.add(os.getpgid(int(pid)))
            except OSError:
                pass
    for g in groups:
        if g != os.getpgrp():
            try:
                os.killpg(g, signal.SIGKILL)
            except OSError:
                pass
    for name in os.listdir(tmp):
        if name.startswith(PROFILE_PREFIX):
            shutil.rmtree(os.path.join(tmp, name), ignore_errors=True)
    return len(groups)


class Browser:
    """One headless browser for the whole run (the captures, then the video encodes), closed on exit."""

    def __init__(self, shell: str, w: int, h: int):
        self.port = map_thumbs.free_port()
        self.profile = tempfile.mkdtemp(prefix=PROFILE_PREFIX)
        self.proc = subprocess.Popen(
            [shell, "--headless", f"--remote-debugging-port={self.port}", f"--user-data-dir={self.profile}",
             "--no-sandbox", "--hide-scrollbars", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
             "--lang=en-GB", f"--window-size={w},{h}", "about:blank"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
            preexec_fn=_die_with_parent if sys.platform.startswith("linux") else None)
        self.page = None

    def __enter__(self):
        try:
            self.page = map_thumbs.Page(self.port)
            self.page.call("Page.enable")
        except BaseException:
            self.__exit__()
            raise
        return self.page

    def __exit__(self, *_):
        map_thumbs.close_browser(self.proc, self.page)
        shutil.rmtree(self.profile, ignore_errors=True)


def capture(page, base: str, passes: list, slider: list, a) -> list:
    """Opens the map once and, per pass {w, h, scale, view}, steps the slider: [([PNG bytes per frame], [pins])]."""
    out = []
    for n, ps in enumerate(passes):
        page.call("Emulation.setDeviceMetricsOverride", {"width": ps["w"], "height": ps["h"], "deviceScaleFactor": ps["scale"], "mobile": False})
        if n == 0:
            page.call("Page.navigate", {"url": base + view_hash(ps["view"])})
            deadline = time.time() + 60
            while not page.js("!!document.querySelector('canvas.maplibregl-canvas') && +(document.getElementById('tl-slider') || {}).max > 0"):
                if time.time() > deadline:
                    raise RuntimeError("the map or its timeline did not load")
                time.sleep(0.5)
            page.js(f"document.head.insertAdjacentHTML('beforeend', {json.dumps('<style>' + HIDE_UI + '</style>')}); true")
            deadline = time.time() + 90
            while (page.js("(document.getElementById('tl-loading') || {}).textContent || ''") or "").strip():
                if time.time() > deadline:  # every frame preloaded, so stepping never waits on the network
                    raise RuntimeError("the snow frames did not finish loading")
                time.sleep(0.5)
        else:
            page.js(f"location.hash = {json.dumps(view_hash(ps['view']))}; true")  # the map follows its hash
        time.sleep(a.settle)  # terrain tiles
        shots = []
        for v in slider:
            page.js(f"(() => {{ const s = document.getElementById('tl-slider'); s.value = '{v}';"
                    " s.dispatchEvent(new Event('input', {bubbles: true})); return true; })()")
            time.sleep(a.step)
            shots.append(map_thumbs.base64.b64decode(page.call("Page.captureScreenshot", {"format": "png"})["data"]))
        out.append((shots, page.js(PIN_JS) or []))
    return out


def view_hash(v: dict) -> str:
    return f"#view={v['zoom']:g}/{v['lat']:.4f}/{v['lon']:.4f}"


# --- WebM (Matroska) muxing: one video track, one cluster, a cue at 0 so a <video loop> seeks back cheaply ---------

def _vint(n: int) -> bytes:
    """An EBML element size: the shortest length whose all-ones value is not taken."""
    for length in range(1, 9):
        if n < (1 << (7 * length)) - 1:
            return ((1 << (7 * length)) | n).to_bytes(length, "big")
    raise ValueError("element too large")


def _uint(v: int) -> bytes:
    return v.to_bytes(max(1, (v.bit_length() + 7) // 8), "big")


def _el(eid: int, payload: bytes) -> bytes:
    return eid.to_bytes((eid.bit_length() + 7) // 8, "big") + _vint(len(payload)) + payload


def webm(frames: list, codec_id: str, w: int, h: int, total_ms: int, private: bytes = b"") -> bytes:
    """frames: [(key, start ms, data)], in order, the first a key frame. The last frame is a BlockGroup with its
    duration, so the loop holds it for its full time before starting again."""
    import struct
    if not frames or not frames[0][0] or frames[0][1] != 0:
        raise ValueError("a video starts with a key frame at 0")
    if total_ms > 32767 or any(t > 32767 for _, t, _ in frames):
        raise ValueError("one cluster holds 32.7 s")
    ebml = _el(0x1A45DFA3, _el(0x4286, _uint(1)) + _el(0x42F7, _uint(1)) + _el(0x42F2, _uint(4)) + _el(0x42F3, _uint(8))
               + _el(0x4282, b"webm") + _el(0x4287, _uint(4)) + _el(0x4285, _uint(2)))
    info = _el(0x1549A966, _el(0x2AD7B1, _uint(1_000_000)) + _el(0x4D80, b"pow hero-loop") + _el(0x5741, b"pow hero-loop")
               + _el(0x4489, struct.pack(">d", float(total_ms))))
    track = (_el(0xD7, _uint(1)) + _el(0x73C5, _uint(1)) + _el(0x83, _uint(1)) + _el(0x9C, _uint(0))
             + _el(0x86, codec_id.encode()) + (_el(0x63A2, private) if private else b"")
             + _el(0xE0, _el(0xB0, _uint(w)) + _el(0xBA, _uint(h))))
    tracks = _el(0x1654AE6B, _el(0xAE, track))
    blocks = b""
    for i, (key, t, data) in enumerate(frames):
        head = b"\x81" + struct.pack(">h", t)  # track 1, time from the cluster's
        if i < len(frames) - 1:
            blocks += _el(0xA3, head + bytes([0x80 if key else 0]) + data)  # SimpleBlock
        else:
            ref = b"" if key else _el(0xFB, struct.pack(">h", frames[i - 1][1] - t))  # ReferenceBlock: not a key frame
            blocks += _el(0xA0, _el(0xA1, head + b"\x00" + data) + _el(0x9B, _uint(total_ms - t)) + ref)
    cluster = _el(0x1F43B675, _el(0xE7, _uint(0)) + blocks)
    pos = 0
    for _ in range(3):  # the cue's own length moves the cluster it points at
        cues = _el(0x1C53BB6B, _el(0xBB, _el(0xB3, _uint(0)) + _el(0xB7, _el(0xF7, _uint(1)) + _el(0xF1, _uint(pos)))))
        pos = len(info) + len(tracks) + len(cues)
    return ebml + _el(0x18538067, info + tracks + cues + cluster)


def _leb128(data: bytes, i: int) -> tuple:
    v = n = 0
    while True:
        b = data[i + n]
        v |= (b & 0x7F) << (7 * n)
        n += 1
        if not b & 0x80:
            return v, n


def obus(data: bytes) -> list:
    """An AV1 temporal unit's OBUs: [(type, bytes)]."""
    out, i = [], 0
    while i < len(data):
        h = data[i]
        typ, ext, has_size = (h >> 3) & 0xF, (h >> 2) & 1, (h >> 1) & 1
        j = i + 1 + ext
        if has_size:
            size, n = _leb128(data, j)
            j += n
        else:
            size = len(data) - j
        out.append((typ, data[i:j + size]))
        i = j + size
    return out


def av1_for_webm(chunks: list, level: int) -> tuple:
    """Matroska's AV1 mapping: no temporal delimiters in the blocks, and the codec private data is an av1C record
    with the sequence header (WebCodecs gives none): ([(key, ms, data)], av1C)."""
    frames, seq = [], None
    for key, t, data in chunks:
        parts = obus(data)
        if seq is None:
            seq = next((o for typ, o in parts if typ == 1), None)
        frames.append((key, t, b"".join(o for typ, o in parts if typ != 2)))
    if seq is None:
        raise RuntimeError("no AV1 sequence header in the first frames")
    # av1C: marker+version, seq_profile (0, Main) and level, 8-bit 4:2:0 (subsampling x and y), then the config OBUs
    return frames, bytes([0x81, level & 0x1F, 0x0C, 0x00]) + seq


ENCODE_JS = """async ({codec, key, w, h, frames, ms, q}) => {
  const chunks = []; let err = null;
  const enc = new VideoEncoder({output: (c) => { const b = new Uint8Array(c.byteLength); c.copyTo(b);
    let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    chunks.push([c.type === 'key', Math.round(c.timestamp / 1000), btoa(s)]); }, error: (e) => { err = String(e); }});
  enc.configure({codec, width: w, height: h, bitrateMode: 'quantizer', framerate: 2, latencyMode: 'quality'});
  let t = 0;
  for (let i = 0; i < frames.length; i++) {
    const bmp = await createImageBitmap(await (await fetch(frames[i])).blob(), {resizeWidth: w, resizeHeight: h, resizeQuality: 'high'});
    const vf = new VideoFrame(bmp, {timestamp: t * 1000, duration: ms[i] * 1000}); bmp.close();
    enc.encode(vf, {keyFrame: i === 0, [key]: {quantizer: q}}); vf.close(); t += ms[i];
  }
  await enc.flush(); enc.close();
  if (err) throw new Error(err);
  return chunks;
}"""

# Does the muxed file play? Its size, its length, and a frame decoded in the middle and at the end.
CHECK_JS = """async (url) => {
  const v = document.createElement('video'); v.muted = true; v.preload = 'auto'; v.src = url;
  const once = (ev) => new Promise((ok, no) => { v.addEventListener(ev, ok, {once: true});
    v.addEventListener('error', () => no(new Error('video error ' + (v.error && v.error.code))), {once: true}); });
  await once('loadeddata');
  const out = {w: v.videoWidth, h: v.videoHeight, s: v.duration};
  for (const at of [v.duration / 2, v.duration - 0.05]) { v.currentTime = at; await once('seeked'); }
  out.ready = v.readyState; return out;
}"""


class Files:
    """Serves bytes to the browser from 127.0.0.1 (WebCodecs needs a secure context: http://localhost is one)."""

    def __init__(self):
        import http.server
        import threading
        self.files = {"/": (b"<!doctype html><title>encode</title>", "text/html")}
        files = self.files

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                body, ctype = files.get(self.path.split("?")[0], (None, None))
                if body is None:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://localhost:{self.srv.server_address[1]}"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


def run_js(page, fn: str, arg) -> object:
    r = page.call("Runtime.evaluate", {"expression": f"({fn})({json.dumps(arg)})", "awaitPromise": True, "returnByValue": True})
    if "exceptionDetails" in r:
        raise RuntimeError((r["exceptionDetails"].get("exception") or {}).get("description") or r["exceptionDetails"].get("text"))
    return r["result"].get("value")


def encode_video(page, files: Files, frame_urls: list, hold: list, family: str, w: int, h: int, max_kb: int) -> tuple:
    """The loop as a WebM file at the best quality within max_kb: (bytes, MIME type, quantizer)."""
    big = w * h > 2048 * 1152  # over AV1 level 4.0's picture size (VP9's level 4 likewise)
    codec = CODECS[family]["big" if big else "small"]
    total = sum(hold)
    for q in QUANTIZERS:
        chunks = run_js(page, ENCODE_JS, {"codec": codec, "key": family, "w": w, "h": h, "frames": frame_urls, "ms": hold, "q": q})
        chunks = [(k, t, map_thumbs.base64.b64decode(d)) for k, t, d in chunks]
        if len(chunks) != len(hold):
            raise RuntimeError(f"{family} {w}x{h}: {len(chunks)} frames out of {len(hold)}")
        if family == "av1":
            frames, private = av1_for_webm(chunks, 12 if big else 8)
        else:
            frames, private = chunks, b""
        data = webm(frames, CODECS[family]["id"], w, h, total, private)
        if len(data) <= max_kb * 1024:
            break
    else:
        raise RuntimeError(f"{family} {w}x{h} is {len(data) // 1024} KB even at q{q}")
    path = f"/check-{family}-{w}.webm"
    files.files[path] = (data, "video/webm")
    got = run_js(page, CHECK_JS, files.base + path)
    if got["w"] != w or got["h"] != h or abs(got["s"] * 1000 - total) > 100 or got["ready"] < 2:
        raise RuntimeError(f"{family} {w}x{h} does not play back right: {got}")
    del files.files[path]
    return data, f'video/webm; codecs="{codec}"', q


def cue_spot(img, size: tuple, pins: list, cue: tuple = CUE) -> dict:
    """Where the "Open map" cue covers the fewest map labels: in the part of the picture every wide screen shows (the
    hero is cropped to its box: from the sides on a 1024 px screen, from the top and bottom on a short 2560 px one),
    right of the text, above the forecast tag, off the pins; ties go to the top right. Labels are the sharp edges of
    the map (terrain and snow are soft). CSS px of the set."""
    from PIL import ImageFilter, ImageStat
    w, h = size
    edges = img.convert("L").resize((w, h)).filter(ImageFilter.FIND_EDGES).point(lambda v: 255 if v > 60 else 0)
    cw, ch = cue
    best = None
    for y in range(int(h * 0.2), int(h * 0.6) - ch, 8):
        for x in range(int(w * 0.58), int(w * 0.9) - cw, 8):
            if any(x < p["x"] + p["w"] + 8 and p["x"] - 8 < x + cw and y < p["y"] + p["h"] + 8 and p["y"] - 8 < y + ch for p in pins):
                continue
            labels = ImageStat.Stat(edges.crop((x, y, x + cw, y + ch))).mean[0] / 255
            far = ((w * 0.9 - cw - x) / w + y / h) * 0.02  # a gentle pull to the top right
            if best is None or labels + far < best[0]:
                best = (labels + far, x, y)
    if best is None:
        return {"x": int(w * 0.9) - cw, "y": int(h * 0.2), "w": cw, "h": ch}
    return {"x": best[1], "y": best[2], "w": cw, "h": ch}


def snowiness(img) -> float:
    """How much of the frame (right of the hero text) is coloured by the snow layer: the basemap is a dark grey,
    the snow layer is saturated blue to white."""
    from PIL import ImageStat
    w, h = img.size
    hsv = img.crop((int(w * 0.4), 0, w, h)).convert("HSV")
    s, v = ImageStat.Stat(hsv).mean[1:]
    return s + v


def encode(frames: list, durations: list, width: int, q: int) -> bytes:
    from PIL import Image
    imgs = [f if f.width == width else f.resize((width, round(f.height * width / f.width)), Image.LANCZOS) for f in frames]
    b = io.BytesIO()
    imgs[0].save(b, "WEBP", save_all=True, append_images=imgs[1:], duration=durations, loop=0, quality=q, method=5)
    return b.getvalue()


def still(img, width: int, q: int) -> bytes:
    from PIL import Image
    if img.width != width:
        img = img.resize((width, round(img.height * width / img.width)), Image.LANCZOS)
    b = io.BytesIO()
    img.save(b, "WEBP", quality=q, method=6)
    return b.getvalue()


def light_poster(img, width: int, max_kb: int = POSTER_MAX_KB, widths: tuple = ()) -> bytes:
    """The first-paint poster: under max_kb by lower quality (then, for the 2x one, fewer pixels: `widths`), never
    fewer pixels than the set's CSS size (a poster stretched over the hero counts as smaller for LCP, so the loop
    fading in over it became a later LCP)."""
    for wd in (width, *widths):
        for q in POSTER_Q:
            data = still(img, wd, q)
            if len(data) <= max_kb * 1024:
                return data
    print(f"poster at {wd} px is {len(data) // 1024} KB even at q{q}", file=sys.stderr)
    return data


def build(a, now: float) -> tuple:
    """Renders a full set into memory: ({file name: bytes}, the hero.json dict)."""
    from PIL import Image, ImageStat
    blocks = json.load(open(os.path.join(a.forecast, "resort-summit-blocks.json")))
    geo = json.load(open(a.resorts))
    markets = fetch_json(a.api).get("markets", [])
    region = pick_region(blocks, geo, markets, now, a.hours)
    manifest = fetch_json(a.map.rstrip("/") + "/data/forecast/manifest.json")
    slider = pick_frames(manifest, now, a.hours, a.frames)
    if len(slider) < 4:
        raise RuntimeError(f"only {len(slider)} forecast frames ahead")
    passes = [
        # wide screens: the region right of the text; at 2x, sharp on 2x screens and on screens wider than 1440 px
        {"name": "", "w": a.width, "h": a.height, "scale": 2, "focus": FOCUS},
        # phones: the text is on top, the map shows below it; at 2x likewise
        {"name": "-phone", "w": PHONE[0], "h": PHONE[1], "scale": 2, "focus": PHONE_FOCUS},
    ]
    points = [(m["lat"], m["lon"]) for m in live_markets(markets)]
    for ps in passes:
        ps["view"] = view_for(region["lat"], region["lon"], a.zoom, ps["w"], ps["h"], ps["focus"])
        ps["view"] = clear_view(ps["view"], points, ps["w"], ps["h"], PIN_BAND[ps["name"]])
    base = a.map.rstrip("/") + "/"
    shell = a.shell or map_thumbs.find_shell()
    hold = [a.frame_ms] * (len(slider) - 1) + [a.frame_ms * 3]  # rest on the last frame, like the map's player
    files, videos = {}, {}
    served = Files()
    try:
        with Browser(shell, passes[0]["w"], passes[0]["h"]) as page:
            shots = capture(page, base, passes, slider, a)
            for ps, (pngs, _) in zip(passes, shots):
                for i, png in enumerate(pngs):
                    served.files[f"/f{ps['name']}/{i}.png"] = (png, "image/png")
            page.call("Page.navigate", {"url": served.base + "/"})  # a secure context, for WebCodecs
            deadline = time.time() + 20
            while not page.js("typeof VideoEncoder === 'function' && document.readyState === 'complete'"):
                if time.time() > deadline:
                    raise RuntimeError("no WebCodecs in the browser")
                time.sleep(0.2)
            for ps in passes:
                urls = [f"{served.base}/f{ps['name']}/{i}.png" for i in range(len(slider))]
                out = videos[ps["name"]] = []
                for suffix, family, div, max_kb in VIDEOS[ps["name"]]:
                    w, h = ps["w"] * ps["scale"] // div, ps["h"] * ps["scale"] // div
                    data, mime, q = encode_video(page, served, urls, hold, family, w, h, max_kb)
                    name = f"loop{ps['name']}-{suffix}.webm"
                    files[name] = data
                    out.append({"src": f"{name}?v={{stamp}}", "type": mime, "w": w, "h": h, "q": q})
    finally:
        served.close()
    sets, peak = {}, None
    live = live_markets(markets)
    for ps, (pngs, pins_raw) in zip(passes, shots):
        imgs = [Image.open(io.BytesIO(p)).convert("RGB") for p in pngs]
        for i, im in enumerate(imgs):
            if ImageStat.Stat(im.convert("L")).stddev[0] < 6:
                raise RuntimeError(f"frame {i}{ps['name']} looks blank")
        # The animated WebP: for browsers that play no WebM video; 1x on wide screens (it is only a fallback).
        loop = f"loop{ps['name']}.webp"
        width = ps["w"] if ps["name"] == "" else imgs[0].width
        for q in (a.quality, a.quality - 10, a.quality - 20, a.quality - 30):  # step down until the loop fits
            files[loop] = encode(imgs, hold, width, q)
            if len(files[loop]) <= a.max_kb * 1024:
                break
        else:
            raise RuntimeError(f"{loop} is {len(files[loop]) // 1024} KB even at q{q}")
        if peak is None:  # the poster: the frame with the most snow on the wide picture, for both sets
            peak = max(range(len(imgs)), key=lambda i: snowiness(imgs[i]))
        # The poster is the page's first paint (its LCP): light, at 1x CSS px, so it lands with the page's first
        # bytes (a 55 KB poster took the phone LCP from 0.85 s to 1.8 s on fast 4G). Wide screens also get a 2x one
        # (srcset); phones keep the 1x one. The sharp stills are loaded after the page, for less motion.
        files[f"poster{ps['name']}.webp"] = light_poster(imgs[peak], ps["w"])
        if ps["name"] == "":
            files["poster-2x.webp"] = light_poster(imgs[peak], imgs[0].width, POSTER_2X_MAX_KB, (ps["w"] * 3 // 2,))
            files["still.webp"] = still(imgs[peak], ps["w"], 72)
            files["still-2x.webp"] = still(imgs[peak], imgs[0].width, 66)
        else:
            files[f"still{ps['name']}.webp"] = still(imgs[peak], imgs[0].width, 72)
        pins = match_pins(pins_raw, live, ps["view"], ps["w"], ps["h"])
        quiet = min(range(len(imgs)), key=lambda i: snowiness(imgs[i]))  # the labels show best with little snow
        sets[ps["name"].strip("-") or "wide"] = {
            "size": {"w": ps["w"], "h": ps["h"]},  # CSS px; the frames are scale times that
            "scale": ps["scale"],
            "view": ps["view"],  # the map view the frames were rendered at
            "focus": {"x": ps["focus"][0], "y": ps["focus"][1]},  # where the region's centre is in the frame
            "loop": f"{loop}?v={{stamp}}",  # the animated WebP: the fallback (and what older pages show)
            "videos": videos[ps["name"]],
            "poster": f"poster{ps['name']}.webp?v={{stamp}}",
            "still": f"still{ps['name']}.webp?v={{stamp}}",
            "still2x": "still-2x.webp?v={stamp}" if ps["name"] == "" else None,
            "pins": pins,
            "cue": cue_spot(imgs[quiet], (ps["w"], ps["h"]), pins),
        }
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(now))
    for st in sets.values():
        for k in ("loop", "poster", "still", "still2x"):
            if st[k]:
                st[k] = st[k].format(stamp=stamp)
        for v in st["videos"]:
            v["src"] = v["src"].format(stamp=stamp)
    frames = manifest["frames"]
    meta = {
        "version": 2,  # the video, 2x and cue fields are additions: a page that does not know them keeps working
        "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
        "stamp": stamp,
        "region": region,
        "map_view": {"zoom": a.zoom + 1, "lat": region["lat"], "lon": region["lon"]},  # for "open the map here"
        "mode": "rate",  # the map's 6-hour snowfall: frame i shows the snow falling in the 6 h up to its "valid"
        "forecast": {"run": manifest.get("runTime"), "source": manifest.get("source"), "attribution": manifest.get("attribution")},
        "frames": [{"slider": v, "valid": frames[v]["valid"], "ms": hold[i]} for i, v in enumerate(slider)],
        "poster_frame": peak,
        "sets": sets,
        "bytes": {k: len(v) for k, v in files.items()},
    }
    return files, meta


def publish(out: str, files: dict, meta: dict) -> None:
    """Writes the set: images first (each via a temp file + rename), hero.json last."""
    for name, data in files.items():
        tmp = os.path.join(out, f".{name}.tmp")
        with open(tmp, "wb") as f:
            f.write(data)
        os.chmod(tmp, 0o644)
        os.replace(tmp, os.path.join(out, name))
    tmp = os.path.join(out, ".hero.json.tmp")
    with open(tmp, "w") as f:
        json.dump(meta, f, separators=(",", ":"))
    os.chmod(tmp, 0o644)
    os.replace(tmp, os.path.join(out, "hero.json"))
    for name in os.listdir(out):  # pictures and videos of an older layout of the set
        if name.endswith((".webp", ".webm")) and name not in files:
            os.remove(os.path.join(out, name))


def on_term(*_) -> None:
    raise SystemExit("terminated")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", required=True)
    ap.add_argument("--api", default="http://127.0.0.1:8789/api/markets")
    ap.add_argument("--map", default="https://map.pow.markets")
    ap.add_argument("--forecast", default="/srv/pow-map/data/forecast")
    ap.add_argument("--resorts", default="/srv/pow-map/data/resorts.geojson")
    ap.add_argument("--shell", default=None)
    ap.add_argument("--zoom", type=float, default=6)
    ap.add_argument("--width", type=int, default=1440)
    ap.add_argument("--height", type=int, default=760)
    ap.add_argument("--frames", type=int, default=18)
    ap.add_argument("--hours", type=float, default=120)
    ap.add_argument("--frame-ms", type=int, default=550)
    ap.add_argument("--quality", type=int, default=74)
    ap.add_argument("--max-kb", type=int, default=500)
    ap.add_argument("--settle", type=float, default=6)
    ap.add_argument("--step", type=float, default=1.2)
    ap.add_argument("--lock", default=os.path.expanduser("~/.cache/hero-loop.lock"), help="one run at a time (flock)")
    ap.add_argument("--dry-run", action="store_true", help="print the region it would pick and stop")
    a = ap.parse_args()
    if a.dry_run:
        blocks = json.load(open(os.path.join(a.forecast, "resort-summit-blocks.json")))
        region = pick_region(blocks, json.load(open(a.resorts)), fetch_json(a.api).get("markets", []), time.time(), a.hours)
        print(json.dumps({"region": region, "view": view_for(region["lat"], region["lon"], a.zoom, a.width, a.height),
                          "phone_view": view_for(region["lat"], region["lon"], a.zoom, *PHONE, PHONE_FOCUS)}))
        return

    # `timeout` sends SIGTERM, a dropped ssh session SIGHUP: an exception, so the browser is closed in `finally`.
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGHUP, on_term)
    os.makedirs(a.out, exist_ok=True)
    os.makedirs(os.path.dirname(a.lock) or ".", exist_ok=True)
    lock = open(a.lock, "w")  # not in <out>: that folder is public (map.pow.markets/data/hero/ too)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("hero loop: another run holds the lock", file=sys.stderr)
        return
    stale = sweep_stale_browsers()
    if stale:
        print(f"hero loop: closed {stale} browser(s) left by an earlier run", file=sys.stderr)
    t = time.time()
    files, meta = build(a, t)
    publish(a.out, files, meta)
    sizes = ", ".join(f"{k} {v // 1024} KB" for k, v in meta["bytes"].items())
    print(f"{meta['generated']} hero loop: {meta['region']['name']} ({meta['region']['snow_cm']} cm), "
          f"{len(meta['frames'])} frames, {len(meta['sets']['wide']['pins'])} pins, {sizes}, {time.time() - t:.0f} s")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # the last good set stays
        print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} hero loop FAILED: {e}", file=sys.stderr)
        sys.exit(1)
