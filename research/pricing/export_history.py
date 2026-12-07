# One-off (provenance only): dataset.csv -> oracle/tools/opening-odds/data/history.json v3 (docs/pricing.md §11.3.3).
# Rows: forecast lead 1 day, every window length 1..4, Paradise WA excluded (no value in 59 of 67 storms).
import csv, json, statistics as st, sys, os
sys.path.insert(0, os.path.dirname(__file__))
from stations import STATIONS
M = ["ecmwf_ifs025", "gfs_seamless", "icon_seamless", "gem_seamless"]
KEY = {s[0]: "nrcs-snotel:" + s[1] for s in STATIONS}; KEY["12471"] = "jma-amedas:12471"
def band(t): return "warm" if t >= 0.5 else ("mild" if t >= -1.5 else "cold")
rows = []
for r in csv.DictReader(open(sys.argv[1])):
    if r["lead"] != "1" or r["obs_mm"] in ("", "None") or r["name"] == "Paradise": continue
    if int(r["n_days"]) not in (1, 2, 3, 4): continue
    tw = [float(r["twet_" + m]) for m in M if r["twet_" + m] not in ("", "None")]
    t = st.mean(tw) if tw else 0.0  # mean of each model's own precipitation-weighted temperature (§11.4.3)
    rows.append({"origin": "research", "key": KEY[r["station"]], "region": r["region"], "start": r["start"],
                 "n_days": int(r["n_days"]), "band": band(t), "fc_mean_mm": round(float(r["fc_mean_mm"]), 1),
                 "obs_mm": int(float(r["obs_mm"])), "partial": False})
rows.sort(key=lambda x: (x["n_days"], x["key"], x["start"]))
json.dump({"format": "pow.pricing-history/1", "version": 3, "fitted_on": "2026-12-03", "rows": rows},
          open(sys.argv[2], "w"), indent=2, ensure_ascii=True)
print(len(rows))
