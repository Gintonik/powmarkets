#!/usr/bin/env python3
# POW brand kit generator (brand sheet "Glacier Navy"). Run from app/:
#   python3 scripts/brand/gen.py glyphs <Rubik-900.ttf>   # once: outlines of P, O, W -> scripts/brand/glyphs.json
#   python3 scripts/brand/gen.py svg                       # SVGs + src/lib/wordmark.ts + tokens copy
#   node scripts/brand/png.mjs                             # PNGs (sharp)
#   python3 scripts/brand/gen.py zip                       # public/brand/pow-brand-kit.zip (fixed dates)
# The font file is not committed: Rubik Black (static instance) from Google Fonts, SIL OFL 1.1. glyphs.json holds
# only the three outlines the wordmark needs, so the SVGs never depend on the font being installed.
# Layout follows the kit: "POW" at letter-spacing -0.04em, then the flake as a full stop, bottom-aligned to the
# line box (line-height 1) with the kit's pad and gap (at 110 px: flake 34, pad 9, gap 4).
import json
import os
import struct
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.abspath(os.path.join(HERE, "..", ".."))
OUT = os.path.join(APP, "public", "brand")
GLYPHS = os.path.join(HERE, "glyphs.json")

NAVY, GLACIER, ICE, WHITE = "#0E2A47", "#3FA9F5", "#EAF2F8", "#FFFFFF"
FLAKE_LINES = [(20, 4, 20, 36), (6.1, 12, 33.9, 28), (6.1, 28, 33.9, 12)]
# flake visual box in its 40-unit viewBox, round caps of radius 3.5 included
FLAKE_BOX = (6.1 - 3.5, 4 - 3.5, 33.9 + 3.5, 36 + 3.5)


# ------------------------------------------------------------------ TrueType outlines (glyf, no dependencies)
def read_glyphs(ttf_path, chars="POW"):
    d = open(ttf_path, "rb").read()
    num = struct.unpack(">H", d[4:6])[0]
    tables = {}
    for i in range(num):
        tag, _, off, ln = struct.unpack(">4sIII", d[12 + 16 * i: 28 + 16 * i])
        tables[tag.decode()] = (off, ln)
    assert "fvar" not in tables, "expected a static instance"
    head = tables["head"][0]
    upm = struct.unpack(">H", d[head + 18: head + 20])[0]
    loca_fmt = struct.unpack(">h", d[head + 50: head + 52])[0]
    hhea = tables["hhea"][0]
    asc, desc = struct.unpack(">hh", d[hhea + 4: hhea + 8])
    n_hm = struct.unpack(">H", d[hhea + 34: hhea + 36])[0]
    os2 = tables["OS/2"][0]
    typo_asc, typo_desc = struct.unpack(">hh", d[os2 + 68: os2 + 72])
    win_asc, win_desc = struct.unpack(">HH", d[os2 + 74: os2 + 78])
    # cmap: a format 4 subtable (BMP)
    cm = tables["cmap"][0]
    n_sub = struct.unpack(">H", d[cm + 2: cm + 4])[0]
    gid_of = {}
    for i in range(n_sub):
        pid, eid, off = struct.unpack(">HHI", d[cm + 4 + 8 * i: cm + 12 + 8 * i])
        st = cm + off
        if struct.unpack(">H", d[st: st + 2])[0] != 4:
            continue
        segx2 = struct.unpack(">H", d[st + 6: st + 8])[0]
        seg = segx2 // 2
        ends = struct.unpack(">%dH" % seg, d[st + 14: st + 14 + segx2])
        starts = struct.unpack(">%dH" % seg, d[st + 16 + segx2: st + 16 + 2 * segx2])
        deltas = struct.unpack(">%dh" % seg, d[st + 16 + 2 * segx2: st + 16 + 3 * segx2])
        ro_at = st + 16 + 3 * segx2
        ros = struct.unpack(">%dH" % seg, d[ro_at: ro_at + segx2])
        for ch in chars:
            c = ord(ch)
            for k in range(seg):
                if starts[k] <= c <= ends[k]:
                    if ros[k] == 0:
                        g = (c + deltas[k]) & 0xFFFF
                    else:
                        a = ro_at + 2 * k + ros[k] + 2 * (c - starts[k])
                        g = struct.unpack(">H", d[a: a + 2])[0]
                        if g:
                            g = (g + deltas[k]) & 0xFFFF
                    gid_of[ch] = g
                    break
        if len(gid_of) == len(chars):
            break
    loca, glyf, hmtx = tables["loca"][0], tables["glyf"][0], tables["hmtx"][0]

    def goff(g):
        if loca_fmt == 0:
            return 2 * struct.unpack(">H", d[loca + 2 * g: loca + 2 * g + 2])[0]
        return struct.unpack(">I", d[loca + 4 * g: loca + 4 * g + 4])[0]

    out = {}
    for ch, g in gid_of.items():
        adv = struct.unpack(">H", d[hmtx + 4 * min(g, n_hm - 1): hmtx + 4 * min(g, n_hm - 1) + 2])[0]
        p = glyf + goff(g)
        nc, xmin, ymin, xmax, ymax = struct.unpack(">hhhhh", d[p: p + 10])
        assert nc > 0, "composite glyph " + ch
        ends = struct.unpack(">%dH" % nc, d[p + 10: p + 10 + 2 * nc])
        npts = ends[-1] + 1
        q = p + 10 + 2 * nc
        il = struct.unpack(">H", d[q: q + 2])[0]
        q += 2 + il
        flags = []
        while len(flags) < npts:
            f = d[q]
            q += 1
            flags.append(f)
            if f & 8:
                r = d[q]
                q += 1
                flags.extend([f] * r)
        xs, ys = [], []
        v = 0
        for f in flags:
            if f & 2:
                dv = d[q]
                q += 1
                v += dv if f & 16 else -dv
            elif not f & 16:
                v += struct.unpack(">h", d[q: q + 2])[0]
                q += 2
            xs.append(v)
        v = 0
        for f in flags:
            if f & 4:
                dv = d[q]
                q += 1
                v += dv if f & 32 else -dv
            elif not f & 32:
                v += struct.unpack(">h", d[q: q + 2])[0]
                q += 2
            ys.append(v)
        contours, s = [], 0
        for e in ends:
            contours.append([[xs[i], ys[i], flags[i] & 1] for i in range(s, e + 1)])
            s = e + 1
        out[ch] = {"adv": adv, "bbox": [xmin, ymin, xmax, ymax], "contours": contours}
    return {"upm": upm, "hhea": [asc, desc], "typo": [typo_asc, typo_desc], "win": [win_asc, win_desc], "glyphs": out}


def contour_path(pts, dx, sy):
    """Quadratic TrueType contour -> SVG path (y flipped: y_svg = -y * sy)."""
    n = len(pts)
    # start on an on-curve point (or the midpoint of two off-curve points)
    k = next((i for i, p in enumerate(pts) if p[2]), None)
    if k is None:
        a, b = pts[0], pts[1]
        start = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, 1]
        seq = pts[1:] + pts[:1]
    else:
        start = pts[k]
        seq = pts[k + 1:] + pts[:k]
    f = lambda x, y: "%s %s" % (num(x + dx), num(-y * sy))
    out = ["M" + f(start[0], start[1])]
    prev_off = None
    for p in seq + [start]:
        if p[2]:
            out.append(("Q%s %s" % (f(*prev_off), f(p[0], p[1]))) if prev_off else "L" + f(p[0], p[1]))
            prev_off = None
        else:
            if prev_off:
                mx, my = (prev_off[0] + p[0]) / 2, (prev_off[1] + p[1]) / 2
                out.append("Q%s %s" % (f(*prev_off), f(mx, my)))
            prev_off = (p[0], p[1])
    out.append("Z")
    return "".join(out)


def num(v):
    s = ("%.2f" % v).rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


# ------------------------------------------------------------------ wordmark geometry (font units, y down)
def wordmark(g):
    upm = g["upm"]
    asc, desc = g["hhea"][0], -g["hhea"][1]
    ls = -0.04 * upm
    x, parts = 0.0, []
    for ch in "POW":
        gl = g["glyphs"][ch]
        parts.append("".join(contour_path(c, x, 1) for c in gl["contours"]))
        x += gl["adv"] + ls
    text_end = x  # CSS adds letter-spacing after the last letter too
    # line-height 1: the line box is upm tall, centred on the content area (asc + desc)
    box_bottom = (desc - asc + upm) / 2  # below the baseline (y down)
    fs = 34 / 110 * upm
    pad = 9 / 110 * upm
    gap = 4 / 110 * upm
    # The brief: the flake is the full stop, ON the baseline (its visual bottom at y = 0). (The kit's CSS box
    # alignment would hang it ~7% of the em below the baseline with Rubik's metrics; box_bottom/pad kept for the
    # record.)
    del box_bottom, pad
    flake = {"x": text_end + gap, "y": -FLAKE_BOX[3] / 40 * fs, "size": fs}
    # visual bounds
    xmin = g["glyphs"]["P"]["bbox"][0]
    ymin = -max(g["glyphs"][c]["bbox"][3] for c in "POW")
    ymax = max(-min(g["glyphs"][c]["bbox"][1] for c in "POW"), flake["y"] + FLAKE_BOX[3] / 40 * fs)
    xmax = flake["x"] + FLAKE_BOX[2] / 40 * fs
    return {"d": "".join(parts), "flake": flake, "box": [xmin, ymin, xmax - xmin, ymax - ymin], "upm": upm}


def flake_g(color, x, y, size):
    s = size / 40
    lines = "".join('<line x1="%s" y1="%s" x2="%s" y2="%s"/>' % tuple(num(v) for v in l) for l in FLAKE_LINES)
    return ('<g transform="translate(%s %s) scale(%s)" stroke="%s" stroke-width="7" stroke-linecap="round" fill="none">%s</g>'
            % (num(x), num(y), num(s), color, lines))


def wordmark_g(w, text, flake, x, y, scale):
    """The wordmark with its visual box's top-left at (x, y), scaled from font units."""
    bx, by = w["box"][0], w["box"][1]
    f = w["flake"]
    return ('<g transform="translate(%s %s) scale(%s) translate(%s %s)"><path fill="%s" d="%s"/>%s</g>'
            % (num(x), num(y), "%.6f" % scale, num(-bx), num(-by), text, w["d"], flake_g(flake, f["x"], f["y"], f["size"])))


def svg(wd, ht, body, title):
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %s %s" width="%s" height="%s" role="img"><title>%s</title>%s</svg>\n'
            % (num(wd), num(ht), num(wd), num(ht), title, body))


LOGOS = [  # file, label, text colour, flake colour, card background (preview only)
    ("pow-logo-primary", "Primary · navy on ice", NAVY, GLACIER, ICE),
    ("pow-logo-reversed", "Reversed · white on navy", WHITE, GLACIER, NAVY),
    ("pow-logo-mono-navy", "Mono · navy", NAVY, NAVY, WHITE),
    ("pow-logo-mono-white", "Mono · white on glacier", WHITE, WHITE, GLACIER),
]


def build_svgs(g):
    os.makedirs(OUT, exist_ok=True)
    w = wordmark(g)
    files = {}
    # logos: tight, transparent, 1000 px wide
    k = 1000 / w["box"][2]
    hgt = w["box"][3] * k
    for name, label, text, flake, _ in LOGOS:
        files[name + ".svg"] = svg(1000, hgt, wordmark_g(w, text, flake, 0, 0, k), "POW Markets logo, " + label)
    # stand-alone flake icons and the app icon (1024)
    sq = 1024
    fl = 0.55 * sq
    files["pow-icon-navy.svg"] = svg(sq, sq, '<rect width="%d" height="%d" fill="%s"/>' % (sq, sq, NAVY) + flake_g(GLACIER, (sq - fl) / 2, (sq - fl) / 2, fl), "POW flake, navy")
    files["pow-icon-ice.svg"] = svg(sq, sq, '<rect width="%d" height="%d" fill="%s"/>' % (sq, sq, ICE) + flake_g(NAVY, (sq - fl) / 2, (sq - fl) / 2, fl), "POW flake, ice")
    fa = 64 / 120 * sq
    app_icon = '<rect width="%d" height="%d" rx="%s" fill="%s"/>' % (sq, sq, num(0.233 * sq), NAVY) + flake_g(WHITE, (sq - fa) / 2, (sq - fa) / 2, fa)
    files["pow-app-icon.svg"] = svg(sq, sq, app_icon, "POW app icon")
    files["pow-flake.svg"] = svg(40, 40, flake_g(GLACIER, 0, 0, 40), "POW flake")
    # wallpapers 1290 x 2796 (top third clear for the clock)
    W_, H_ = 1290, 2796
    s = 0.56 * W_ / w["box"][2]
    ww, wh = w["box"][2] * s, w["box"][3] * s
    files["pow-wallpaper-navy.svg"] = svg(W_, H_, '<rect width="%d" height="%d" fill="%s"/>' % (W_, H_, NAVY)
                                          + wordmark_g(w, WHITE, GLACIER, (W_ - ww) / 2, 0.56 * H_ - wh / 2, s), "POW wallpaper, navy")
    fw = 0.44 * W_
    files["pow-wallpaper-flake.svg"] = svg(W_, H_, '<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="%s"/>'
                                           '<stop offset="1" stop-color="%s"/></linearGradient></defs><rect width="%d" height="%d" fill="url(#g)"/>' % (WHITE, ICE, W_, H_)
                                           + flake_g(GLACIER, (W_ - fw) / 2, 0.58 * H_ - fw / 2, fw), "POW wallpaper, flake")
    # X header 1500 x 500 (bottom left clear for the avatar)
    XW, XH = 1500, 500
    s = 0.36 * XW / w["box"][2]
    ww, wh = w["box"][2] * s, w["box"][3] * s
    files["pow-x-header.svg"] = svg(XW, XH, '<rect width="%d" height="%d" fill="%s"/>' % (XW, XH, NAVY)
                                    + wordmark_g(w, WHITE, GLACIER, XW - 93 - ww, (XH - wh) / 2, s), "POW X header")
    for n, s in files.items():
        open(os.path.join(OUT, n), "w", encoding="utf8", newline="\n").write(s)
    # favicon (app icon) at the site root
    open(os.path.join(APP, "public", "favicon.svg"), "w", encoding="utf8", newline="\n").write(files["pow-app-icon.svg"])
    open(os.path.join(APP, "public", "pow-logo.svg"), "w", encoding="utf8", newline="\n").write(files["pow-app-icon.svg"])
    # the site's wordmark component data
    bx, by, bw, bh = w["box"]
    f = w["flake"]
    ts = ("// Generated by scripts/brand/gen.py from Rubik Black (SIL OFL 1.1): the POW wordmark outlined, in font units\n"
          "// (y down). Do not edit by hand.\n"
          "export const WORDMARK = {\n"
          '  viewBox: "%s %s %s %s",\n  aspect: %s,\n  d: "%s",\n  flake: { x: %s, y: %s, size: %s },\n} as const;\n'
          % (num(bx), num(by), num(bw), num(bh), "%.5f" % (bw / bh), w["d"], num(f["x"]), num(f["y"]), num(f["size"])))
    open(os.path.join(APP, "src", "lib", "wordmark.ts"), "w", encoding="utf8", newline="\n").write(ts)
    # the tokens file travels with the kit
    tok = open(os.path.join(APP, "src", "styles", "tokens.css"), encoding="utf8").read()
    open(os.path.join(OUT, "pow-tokens.css"), "w", encoding="utf8", newline="\n").write(tok)
    print("svg ok", len(files), "files")


README = """POW Markets brand kit (Glacier Navy)

Logo: "POW" in Rubik Black (900), letter-spacing -4%, with the snowflake as its full stop. The SVG wordmarks are
outlined: no font needed. Always on a flat background; never stretched, never outlined.
Stand-alone: the flake (favicon, avatar, app icon: white flake on a navy rounded square, radius 23%).

Colours
  Navy     #0E2A47  logo, headings, text (the dark site's background)
  Glacier  #3FA9F5  the flake, the one accent
  Ice      #EAF2F8  panels, hero, fills
  White    #FFFFFF  background
  Slate    #4A5B70  body and secondary text (light surfaces only)
  Line     #D6E2EC  borders and dividers
  Yes      #1FA67A  YES / long, price up
  No       #E5484D  NO / short, price down
Green and red appear only on market actions and price moves.

Type: Rubik 900 for display (tracking -3 to -4%), Rubik 400/500/700 for text, JetBrains Mono 500 for numbers only
(prices, odds, snow depth, countdowns). Both are free on Google Fonts (SIL OFL 1.1).

System: cards 20 px radius (hero 28), pill buttons, thin lines, no heavy shadows, one idea per card.
pow-tokens.css holds the kit colours and the dark-site tokens derived from them.

Wallpapers 1290 x 2796 (top third clear for the clock). X header 1500 x 500 (bottom left clear for the avatar).
"""


def build_zip():
    names = sorted(n for n in os.listdir(OUT) if n.endswith((".svg", ".png", ".css")))
    dest = os.path.join(OUT, "pow-brand-kit.zip")
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as z:
        def add(name, data):
            zi = zipfile.ZipInfo("pow-brand-kit/" + name, date_time=(2026, 12, 2, 0, 0, 0))
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            z.writestr(zi, data)
        add("README.txt", README)
        for n in names:
            add(n, open(os.path.join(OUT, n), "rb").read())
    print("zip ok", len(names) + 1, "files")


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "glyphs":
        g = read_glyphs(sys.argv[2])
        json.dump(g, open(GLYPHS, "w", encoding="utf8"), separators=(",", ":"))
        print("glyphs ok", g["upm"], g["hhea"], g["typo"], g["win"], {k: v["adv"] for k, v in g["glyphs"].items()})
    elif cmd == "svg":
        build_svgs(json.load(open(GLYPHS, encoding="utf8")))
    elif cmd == "zip":
        build_zip()
