import csv, sys, random, statistics as st
from collections import defaultdict
random.seed(7)
R = list(csv.DictReader(open(sys.argv[1])))
MODELS = ["ecmwf_ifs025", "gfs_seamless", "icon_seamless", "gem_seamless"]
SHORT = dict(zip(MODELS, ["ECMWF", "GFS", "ICON", "GEM"]))
def f(x):
    return None if x in ("", "None", None) else float(x)
for r in R:
    for k in list(r):
        if k not in ("station", "name", "region", "start", "day_rises"): r[k] = f(r[k])

def flags(r):
    fl = []
    if r["obs_mm"] is None: fl.append("no_value")
    if r["jumps150"] and r["jumps150"] > 0: fl.append("glitch_jump")
    g = r["gauge_mm"]; o = r["obs_mm"]; tm = r["obs_tmean"]; tx = r["obs_tmax"]
    tw = [r[f"twet_{m}"] for m in MODELS if r[f"twet_{m}"] is not None]
    twm = st.mean(tw) if tw else None
    temp = tm if tm is not None else twm
    if g is not None and g >= 10 and temp is not None and temp > 0.5: fl.append("rain_on_snow")
    if o is not None and g is not None and o >= 100 and g < 3: fl.append("wind_load")
    if o is not None and g is not None and g >= 20 and temp is not None and temp < -2 and o < 20: fl.append("scour_or_no_gain")
    return fl

def q(xs, p):
    xs = sorted(xs); i = (len(xs) - 1) * p; lo = int(i); hi = min(lo + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (i - lo)

def summ(rows, key="fc_mean_mm"):
    rs = [r["obs_mm"] / r[key] for r in rows if r["obs_mm"] is not None and r.get(key)]
    if not rs: return None
    med = st.median(rs)
    agg = sum(r["obs_mm"] for r in rows if r["obs_mm"] is not None and r.get(key)) / sum(r[key] for r in rows if r["obs_mm"] is not None and r.get(key))
    boots = sorted(st.median(random.choices(rs, k=len(rs))) for _ in range(1000))
    return dict(n=len(rs), median=med, agg=agg, p10=q(rs, .1), p25=q(rs, .25), p75=q(rs, .75), p90=q(rs, .9),
                ci=(boots[50], boots[949]), hit06=sum(1 for x in rs if x >= 0.6) / len(rs),
                zero=sum(1 for x in rs if x < 0.05) / len(rs))

def line(label, s):
    if not s: return f"| {label} | 0 | | | | | |"
    return (f"| {label} | {s['n']} | {s['median']:.2f} ({s['ci'][0]:.2f}–{s['ci'][1]:.2f}) | {s['agg']:.2f} | "
            f"{s['p10']:.2f}–{s['p90']:.2f} | {s['p25']:.2f}–{s['p75']:.2f} | {100*s['hit06']:.0f}% | {100*s['zero']:.0f}% |")
HDR = "| group | n | median factor (90% CI) | total÷total | 10–90% range | 25–75% range | obs ≥ 0.6×fc | ~zero gain |\n|---|---|---|---|---|---|---|---|"

def sel(n=3, lead=1, clean=False):
    out = []
    for r in R:
        if r["n_days"] != n or r["lead"] != lead or r["name"] == "Paradise": continue
        fl = flags(r)
        if r["obs_mm"] is None: continue
        if clean and ("glitch_jump" in fl): continue
        out.append(r)
    return out

P = print
base = sel()
P("## A. Pooled, 3-day windows, forecast issued 1 day before (all windows with a value; Paradise excluded: 59 of 67 had none)\n"); P(HDR)
P(line("ALL stations", summ(base)))
for reg in sorted({r["region"] for r in base}):
    P(line(reg, summ([r for r in base if r["region"] == reg])))
P("\n## B. Per station (3-day, lead 1)\n"); P(HDR)
for sid in dict.fromkeys(r["station"] for r in base):
    rr = [r for r in base if r["station"] == sid]
    P(line(f"{rr[0]['name']} ({rr[0]['region']}, {int(rr[0]['elev'])} m)", summ(rr)))
P("\n## C. Per model: obs ÷ that model's forecast (3-day, lead 1)\n"); P(HDR)
for m in MODELS: P(line(SHORT[m], summ(base, f"fc_{m}_mm")))
P("\n### C2. Per model by region (median factor, n)\n")
P("| region | " + " | ".join(SHORT[m] for m in MODELS) + " | model-mean |\n|---|---|---|---|---|---|")
for reg in sorted({r["region"] for r in base}):
    rr = [r for r in base if r["region"] == reg]
    cells = []
    for k in [f"fc_{m}_mm" for m in MODELS] + ["fc_mean_mm"]:
        s = summ(rr, k); cells.append("–" if not s else f"{s['median']:.2f} (n {s['n']})")
    P(f"| {reg} | " + " | ".join(cells) + " |")
P("\n### C3. Model wetness: each model's forecast ÷ the 4-model mean (median, 3-day lead 1)\n")
P("| region | " + " | ".join(SHORT[m] for m in MODELS) + " |\n|---|---|---|---|---|")
for reg in ["ALL"] + sorted({r["region"] for r in base}):
    rr = base if reg == "ALL" else [r for r in base if r["region"] == reg]
    cells = []
    for m in MODELS:
        xs = [r[f"fc_{m}_mm"] / r["fc_mean_mm"] for r in rr if r[f"fc_{m}_mm"] is not None and r["fc_mean_mm"]]
        cells.append(f"{st.median(xs):.2f}" if xs else "–")
    P(f"| {reg} | " + " | ".join(cells) + " |")

def twet(r):
    tw = [r[f"twet_{m}"] for m in MODELS if r[f"twet_{m}"] is not None]
    return st.mean(tw) if tw else None
P("\n## D. By model temperature during precipitation (mean of models, °C at station height)\n"); P(HDR)
for lo, hi, lab in [(-99, -8, "colder than −8"), (-8, -4, "−8 to −4"), (-4, -1.5, "−4 to −1.5"), (-1.5, 0.5, "−1.5 to +0.5"), (0.5, 99, "warmer than +0.5")]:
    P(line(lab, summ([r for r in base if twet(r) is not None and lo <= twet(r) < hi])))
P("\n## E. By storm size (4-model mean forecast for the window)\n"); P(HDR)
for lo, hi in [(100, 200), (200, 350), (350, 600), (600, 9999)]:
    P(line(f"{lo/10:.0f}–{hi/10:.0f} cm" if hi < 9999 else f"> {lo/10:.0f} cm", summ([r for r in base if lo <= r["fc_mean_mm"] < hi])))
P("\n## F. By window length and lead time (all stations)\n"); P(HDR)
for n in (2, 3, 4):
    for lead in (0, 1, 2):
        P(line(f"{n}-day, lead {lead} {'(analysis-like)' if lead == 0 else ''}", summ(sel(n, lead))))
P("\n## G. By season\n"); P(HDR)
for s in sorted({r["season"] for r in base}):
    P(line(f"winter {int(s)}/{int(s)+1-2000}", summ([r for r in base if r["season"] == s])))

# Outliers
P("\n## H. Outliers (3-day, lead 1, all windows incl. no-value)\n")
allw = [r for r in R if r["n_days"] == 3 and r["lead"] == 1]
cnt = defaultdict(int); ex = defaultdict(list)
for r in allw:
    for fl in flags(r): cnt[fl] += 1; ex[fl].append(f"{r['name']} {r['start']}")
P(f"windows: {len(allw)}")
for k, v in sorted(cnt.items(), key=lambda x: -x[1]):
    P(f"- {k}: {v} ({100*v/len(allw):.0f}%) e.g. {', '.join(ex[k][:4])}")
P("\nFactor with and without rain-on-snow windows:")
P(HDR)
P(line("all clean", summ(base)))
P(line("excluding rain_on_snow", summ([r for r in base if "rain_on_snow" not in flags(r)])))
P(line("only rain_on_snow", summ([r for r in base if "rain_on_snow" in flags(r)])))
P(line("only wind_load", summ([r for r in base if "wind_load" in flags(r)])))

# Water vs conversion split (SNOTEL gauge)
P("\n## I. Where the shortfall comes from (SNOTEL gauge; 3-day lead 1, gauge ≥ 5 mm)\n")
P("| region | n | gauge water ÷ model precip (median) | depth gain cm per 10 mm gauge water (median) | model cm per 10 mm (Open-Meteo, ~7 when all snow) |\n|---|---|---|---|---|")
for reg in ["ALL"] + sorted({r["region"] for r in base}):
    rr = [r for r in (base if reg == "ALL" else [x for x in base if x["region"] == reg]) if r["gauge_mm"] and r["gauge_mm"] >= 5]
    if not rr: continue
    def mp(r):
        xs = [r[f"pr_{m}_mm"] for m in MODELS if r[f"pr_{m}_mm"] is not None]; return st.mean(xs) if xs else None
    wr = [r["gauge_mm"] / mp(r) for r in rr if mp(r)]
    slr = [r["obs_mm"] / r["gauge_mm"] for r in rr]
    msl = [r["fc_mean_mm"] / mp(r) for r in rr if mp(r)]
    P(f"| {reg} | {len(rr)} | {st.median(wr):.2f} | {st.median(slr):.1f} | {st.median(msl):.1f} |")

# Probability calibration check: if line = k * fc_mean, P(YES) historically
P("\n## J. If the line is k × the model mean, how often did YES win? (3-day lead 1, all clean windows)\n")
P("| k | " + " | ".join(sorted({r['region'] for r in base})) + " | ALL |\n|---|" + "---|" * (len({r['region'] for r in base}) + 1))
for k in (0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1.0):
    cells = []
    for reg in sorted({r["region"] for r in base}) + ["ALL"]:
        rr = base if reg == "ALL" else [r for r in base if r["region"] == reg]
        cells.append(f"{100*sum(1 for r in rr if r['obs_mm'] >= k*r['fc_mean_mm'])/len(rr):.0f}%")
    P(f"| {k} | " + " | ".join(cells) + " |")

# K. Split: (a) water amount bias, (b) depth per unit water (settling + density)
P("\n## K. Two effects separated (SNOTEL only, 3-day lead 1, snow-water gain ≥ 5 mm)\n")
P("(a) water: snow-water gained at the station (WTEQ end − start) ÷ the model's snow water (snowfall cm ÷ 0.7 → mm). >1 = model too dry.")
P("(b) depth per water: depth gain (§20) ÷ snow-water gain. Open-Meteo assumes 7 (7 cm of snow per 10 mm of water). Settling and dense snow push it lower; cold dry snow higher.\n")
P("| region | n | (a) water: ALL-mean | ECMWF | GFS | ICON | GEM | (b) mm depth per mm water, median (25–75%) | factor implied (a)×(b)/7 |\n|---|---|---|---|---|---|---|---|---|")
for reg in ["ALL"] + sorted({r["region"] for r in base}):
    rr = [r for r in (base if reg == "ALL" else [x for x in base if x["region"] == reg]) if r["swe_net_mm"] is not None and r["swe_net_mm"] >= 5]
    if len(rr) < 3: continue
    a = st.median(r["swe_net_mm"] / (r["fc_mean_mm"] * 0.1 / 0.7) for r in rr)
    am = []
    for m in MODELS:
        xs = [r["swe_net_mm"] / (r[f"fc_{m}_mm"] * 0.1 / 0.7) for r in rr if r[f"fc_{m}_mm"]]
        am.append(f"{st.median(xs):.2f}" if xs else "–")
    b = [r["obs_mm"] / r["swe_net_mm"] for r in rr]
    P(f"| {reg} | {len(rr)} | {a:.2f} | " + " | ".join(am) + f" | {st.median(b):.1f} ({q(b,.25):.1f}–{q(b,.75):.1f}) | {a*st.median(b)/7:.2f} |")
P("\n### K2. Settling vs storm length (b), and vs temperature")
for n in (2, 3, 4):
    rr = [r for r in sel(n, 1) if r["swe_net_mm"] is not None and r["swe_net_mm"] >= 5]
    if rr: P(f"- {n}-day windows: depth per water median {st.median(r['obs_mm']/r['swe_net_mm'] for r in rr):.1f} (n {len(rr)})")
for lo, hi, lab in [(-99, -6, "obs mean temp < −6 °C"), (-6, -2, "−6 to −2 °C"), (-2, 0, "−2 to 0 °C"), (0, 99, "> 0 °C")]:
    rr = [r for r in base if r["swe_net_mm"] is not None and r["swe_net_mm"] >= 5 and r["obs_tmean"] is not None and lo <= r["obs_tmean"] < hi]
    if rr: P(f"- {lab}: depth per water {st.median(r['obs_mm']/r['swe_net_mm'] for r in rr):.1f}, water ratio {st.median(r['swe_net_mm']/(r['fc_mean_mm']*0.1/0.7) for r in rr):.2f} (n {len(rr)})")

P("\n## L. Headline: share of windows where the station got MORE than the model mean (ratio > 1)\n")
for reg in ["ALL"] + sorted({r["region"] for r in base}):
    rr = base if reg == "ALL" else [r for r in base if r["region"] == reg]
    P(f"- {reg}: {100*sum(1 for r in rr if r['obs_mm'] > r['fc_mean_mm'])/len(rr):.0f}% of {len(rr)}")
