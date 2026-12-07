#!/usr/bin/env python3
# Token images for wallets (token-labels, SPEC v0.10 §7.6): yes, no, lp, powusd. 512x512, brand tokens only: Navy
# ground, the Glacier flake, a pill naming the token in Rubik Black (outlined: no font needed). Everything sits inside
# the centred circle, because wallets usually show token icons cropped round.
#   python3 tokens.py <Rubik-900.ttf> <out dir>      (needs app/scripts/brand/gen.py next to it or on the path)
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__))))
import gen  # noqa: E402  (the brand kit generator: glyph reader, flake)

NAVY, GLACIER, WHITE, YES, NO = "#0E2A47", "#3FA9F5", "#FFFFFF", "#1FA67A", "#E5484D"
S = 512
TOKENS = [  # file, label, pill colour, text colour
    ("yes", "YES", YES, WHITE),
    ("no", "NO", NO, WHITE),
    ("lp", "LP", GLACIER, NAVY),
    ("powusd", "USD", WHITE, NAVY),
]


def text_path(g, label, size, cx, baseline):
    """Outlined label centred on cx, baseline at `baseline` (px)."""
    upm = g["upm"]
    k = size / upm
    ls = -0.02 * upm
    width = sum(g["glyphs"][c]["adv"] for c in label) + ls * (len(label) - 1)
    x0 = cx - width * k / 2
    x, parts = 0.0, []
    for c in label:
        gl = g["glyphs"][c]
        parts.append("".join(gen.contour_path(ct, x, 1) for ct in gl["contours"]))
        x += gl["adv"] + ls
    return f'<path transform="translate({gen.num(x0)} {gen.num(baseline)}) scale({k:.5f})" d="{"".join(parts)}"/>', width * k


def token_svg(g, label, pill, ink):
    fl = 200
    flake = gen.flake_g(GLACIER, (S - fl) / 2, 96, fl)
    size = 70
    cap = 700 / 1000 * size  # Rubik's cap height is about 0.7 em
    pill_h = 104
    pill_cy = 372
    txt, tw = text_path(g, label, size, S / 2, pill_cy + cap / 2)
    pill_w = tw + 2 * 44
    pill_rect = (f'<rect x="{gen.num(S / 2 - pill_w / 2)}" y="{gen.num(pill_cy - pill_h / 2)}" width="{gen.num(pill_w)}" '
                 f'height="{pill_h}" rx="{pill_h / 2}" fill="{pill}"/>')
    body = f'<rect width="{S}" height="{S}" fill="{NAVY}"/>{flake}{pill_rect}<g fill="{ink}">{txt}</g>'
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {S} {S}" width="{S}" height="{S}" role="img">'
            f'<title>POW Markets {label} token</title>{body}</svg>\n')


if __name__ == "__main__":
    g = gen.read_glyphs(sys.argv[1], "YESNOLPUD")
    out = sys.argv[2]
    os.makedirs(out, exist_ok=True)
    for f, label, pill, ink in TOKENS:
        open(os.path.join(out, f + ".svg"), "w", encoding="utf8", newline="\n").write(token_svg(g, label, pill, ink))
    print("svg ok")
