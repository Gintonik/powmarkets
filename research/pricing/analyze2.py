# Out-of-sample test of pricing methods (leave-one-STATION-out: a station's own windows never fit its factor).
import csv, sys, math, statistics as st
from collections import defaultdict
MODELS = ["ecmwf_ifs025", "gfs_seamless", "icon_seamless", "gem_seamless"]
R = []
for r in csv.DictReader(open(sys.argv[1])):
    if r["n_days"] != "3" or r["lead"] != "1" or r["obs_mm"] in ("", "None"): continue
    if r["name"] == "Paradise": continue  # 59 of 67 storm windows had no value: excluded
    for k in list(r):
        if k not in ("station", "name", "region", "start", "day_rises"):
            r[k] = None if r[k] in ("", "None") else float(r[k])
    R.append(r)
def twet(r):
    xs = [r[f"twet_{m}"] for m in MODELS if r[f"twet_{m}"] is not None]; return st.mean(xs) if xs else 0
def tband(r):
    t = twet(r); return "warm" if t >= 0.5 else ("mild" if t >= -1.5 else "cold")
EPS = 0.05
def lr(o, f): return math.log((o + 10) / (f + 10))  # +10 mm keeps zero gains finite
K = 15  # shrinkage strength (windows)

def fit(train, r):
    """factor for window r from training rows: region (shrunk to pooled) x temperature band."""
    pooled = st.median(lr(x["obs_mm"], x["fc_mean_mm"]) for x in train)
    reg = [lr(x["obs_mm"], x["fc_mean_mm"]) for x in train if x["region"] == r["region"]]
    g = pooled if not reg else (len(reg) * st.median(reg) + K * pooled) / (len(reg) + K)
    # temperature adjustment: band median minus pooled median (pooled across regions)
    band = [lr(x["obs_mm"], x["fc_mean_mm"]) for x in train if tband(x) == tband(r)]
    adj = (st.median(band) - pooled) if band else 0
    resid = [lr(x["obs_mm"], x["fc_mean_mm"]) - pooled for x in train]
    return g + adj, resid

def predict(method, train, r, L):
    if method == "fixed0.6_models":
        vals = [0.6 * r[f"fc_{m}_mm"] for m in MODELS if r[f"fc_{m}_mm"] is not None]
        return sum(1 for v in vals if v >= L) / len(vals)
    lf, resid = fit(train, r)
    if method == "fitted_point_models":  # point factor x each model (proxy for 'share of ensemble members')
        vals = [math.exp(lf) * (r[f"fc_{m}_mm"] + 10) - 10 for m in MODELS if r[f"fc_{m}_mm"] is not None]
        return sum(1 for v in vals if v >= L) / len(vals)
    if method == "fitted_spread":  # fitted factor + the historical spread of ratios
        vals = [math.exp(lf + e) * (r["fc_mean_mm"] + 10) - 10 for e in resid]
        return sum(1 for v in vals if v >= L) / len(vals)
    if method == "fitted_spread_models":  # members x historical spread (what we'd do with the ensemble)
        n = 0; hit = 0
        for m in MODELS:
            if r[f"fc_{m}_mm"] is None: continue
            for e in resid[::3]:
                n += 1; hit += (math.exp(lf + e) * (r[f"fc_{m}_mm"] + 10) - 10) >= L
        return hit / n
    if method == "climatology_50":
        return 0.5

methods = ["fixed0.6_models", "fitted_point_models", "fitted_spread", "fitted_spread_models", "climatology_50"]
score = defaultdict(list); rel = defaultdict(lambda: defaultdict(list))
for r in R:
    train = [x for x in R if x["station"] != r["station"]]
    for c in (0.5, 0.8, 1.0, 1.3):  # several possible lines per window
        L = max(50, c * r["fc_mean_mm"])
        y = 1 if r["obs_mm"] >= L else 0
        for m in methods:
            p = predict(m, train, r, L)
            score[m].append((p - y) ** 2)
            rel[m][min(4, int(p * 5))].append((p, y))
print("## M. Out-of-sample pricing test (leave-one-station-out, 3-day windows, forecast 1 day ahead)\n")
print(f"{len(R)} windows × 4 possible lines each. Brier score: lower is better; 0.25 = coin flip.\n")
print("| method | Brier |\n|---|---|")
for m in methods: print(f"| {m} | {st.mean(score[m]):.3f} |")
print("\nReliability (when the method said p, how often was it YES):\n")
print("| method | 0–20% | 20–40% | 40–60% | 60–80% | 80–100% |\n|---|---|---|---|---|---|")
for m in methods[:-1]:
    cells = []
    for b in range(5):
        xs = rel[m][b]
        cells.append(f"said {100*st.mean(p for p,_ in xs):.0f}% → {100*st.mean(y for _,y in xs):.0f}% (n {len(xs)})" if xs else "–")
    print(f"| {m} | " + " | ".join(cells) + " |")

# spread of log ratio by region
print("\n## N. How uncertain is one storm? spread of the ratio (log units) by region\n")
print("| region | n | median factor | typical miss (×/÷, IQR half-width) |\n|---|---|---|---|")
for reg in sorted({r['region'] for r in R}):
    xs = sorted(lr(r["obs_mm"], r["fc_mean_mm"]) for r in R if r["region"] == reg)
    q1 = xs[len(xs)//4]; q3 = xs[3*len(xs)//4]
    print(f"| {reg} | {len(xs)} | {math.exp(st.median(xs)):.2f} | ×/÷ {math.exp((q3-q1)/2):.2f} |")
# fitted factor table (all data, by region x band)
print("\n## O. Fitted factors on all data (region shrunk toward pooled, K=15) and temperature-band adjustment\n")
pooled = st.median(lr(x["obs_mm"], x["fc_mean_mm"]) for x in R)
print(f"pooled median factor {math.exp(pooled):.2f} (n {len(R)})")
for b in ("cold", "mild", "warm"):
    xs = [lr(x["obs_mm"], x["fc_mean_mm"]) for x in R if tband(x) == b]
    print(f"- band {b}: n {len(xs)}, multiplier ×{math.exp(st.median(xs)-pooled):.2f}")
print("\n| region | n | raw median | shrunk factor (all temps) | cold (<−1.5 °C) | mild (−1.5..+0.5) |\n|---|---|---|---|---|---|")
bandadj = {b: st.median([lr(x["obs_mm"], x["fc_mean_mm"]) for x in R if tband(x) == b]) - pooled for b in ("cold", "mild", "warm")}
for reg in sorted({r['region'] for r in R}):
    xs = [lr(x["obs_mm"], x["fc_mean_mm"]) for x in R if x["region"] == reg]
    g = (len(xs) * st.median(xs) + K * pooled) / (len(xs) + K)
    print(f"| {reg} | {len(xs)} | {math.exp(st.median(xs)):.2f} | {math.exp(g):.2f} | {math.exp(g+bandadj['cold']):.2f} | {math.exp(g+bandadj['mild']):.2f} |")
