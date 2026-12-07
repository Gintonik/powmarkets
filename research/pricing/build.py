# Build the calibration dataset: one row per (station, storm window).
# Observed = docs/oracle.md §20 daily depth gain (08:00 local anchors, lower median of readings
# 06:00-10:00 i.e. ±120 min (§20.10), >=3 valid, half within 100 mm, day rise <20 mm -> 0, >1000 mm -> no value).
# Forecast = Open-Meteo previous-runs snowfall (cm, Open-Meteo's own 7:1 conversion), lead-consistent:
# the market opens LEAD days before window start; hour start+h uses previous_day{LEAD + (h-1)//24}.
import json, csv, os, sys, re, glob, statistics, datetime as dt
sys.path.insert(0, os.path.dirname(__file__))
from stations import STATIONS, MODELS

DATA = sys.argv[1]
OUT = sys.argv[2]
DERIVE_ECMWF = len(sys.argv) < 4 or sys.argv[3] != "noderive"
STA = list(STATIONS) + [("12471", "JMA-1049", "Sounkyo", "Hokkaido", 43.7533, 142.93, 540, 9)]

def load_snotel(sid, shift_h=0):
    # SNOTEL CSV times are in the station's NRCS dataTimeZone (fixed; UTC-8 for all lower-48 stations here,
    # UTC-9 Alaska), NOT the resort's standard time; shift_h = local standard offset - data offset.
    obs = {}  # local naive datetime -> (depth_mm or None, tC or None, prec_cum_mm or None)
    for f in sorted(glob.glob(f"{DATA}/snotel_{sid}_*.csv")):
        lines = [l for l in open(f, encoding="utf-8", errors="replace") if not l.startswith("#")]
        for r in list(csv.reader(lines))[1:]:
            if len(r) < 4: continue
            try: t = dt.datetime.strptime(r[0], "%Y-%m-%d %H:%M")
            except ValueError: continue
            def num(x):
                try: return float(x)
                except ValueError: return None
            d, tf, p = num(r[1]), num(r[2]), num(r[3])
            t = t + dt.timedelta(hours=shift_h)
            obs[t] = (None if d is None else int(d * 254) // 10,  # whole inches -> mm, floor
                      None if tf is None else (tf - 32) / 1.8,
                      None if p is None else p * 25.4)
    return obs

def load_wteq(sid, shift_h=0):
    w = {}
    for f in sorted(glob.glob(f"{DATA}/wteq_{sid}_*.csv")):
        lines = [l for l in open(f, encoding="utf-8", errors="replace") if not l.startswith("#")]
        for r in list(csv.reader(lines))[1:]:
            if len(r) < 2: continue
            try: w[dt.datetime.strptime(r[0], "%Y-%m-%d %H:%M") + dt.timedelta(hours=shift_h)] = float(r[1]) * 25.4
            except ValueError: pass
    return w

def swe_anchor(w, day):
    t0 = dt.datetime.combine(day, dt.time(8))
    v = sorted(w[t0 + dt.timedelta(hours=k)] for k in range(-2, 3) if (t0 + dt.timedelta(hours=k)) in w)
    return v[(len(v) - 1) // 2] if len(v) >= 3 else None

def load_jma():
    obs = {}
    for f in sorted(glob.glob(f"{DATA}/jma1049_*.html")):
        day = dt.date.fromisoformat(re.search(r"(\d{4}-\d{2}-\d{2})", f).group(1))
        h = open(f, encoding="utf-8").read()
        rows = re.findall(r'<tr class="mtx"[^>]*>(.*?)</tr>', h, re.S)
        for r in rows[2:]:
            c = [re.sub("<[^>]+>", "", x).strip() for x in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", r, re.S)]
            if len(c) < 11 or not c[0].isdigit(): continue
            t = dt.datetime.combine(day, dt.time()) + dt.timedelta(hours=int(c[0]))
            def num(x):
                x = x.replace(")", "").strip()
                try: return float(x)
                except ValueError: return None
            dep = c[10]
            d = None if (not dep or "]" in dep or "/" in dep or "×" in dep) else num(dep)
            if dep == "--": d = 0.0
            p = num(c[1]) if c[1] not in ("--",) else 0.0
            obs[t] = (None if d is None else int(d * 10), None, p)  # precip hourly (not cumulative)
    return obs

def anchor(obs, day):
    """Depth (mm) at 08:00 local on `day` per §20.3, or None."""
    t0 = dt.datetime.combine(day, dt.time(8))
    vals = []
    for k in range(-2, 3):  # hourly data: 06:00..10:00 are inside ±120 min (rule as of §20.10)
        v = obs.get(t0 + dt.timedelta(hours=k))
        if v is None or v[0] is None: continue
        x = v[0]
        if -50 <= x <= 0: x = 0
        if x < -50: continue
        vals.append(x)
    if len(vals) < 3: return None
    vals.sort(); med = vals[(len(vals) - 1) // 2]
    if sum(1 for x in vals if abs(x - med) <= 100) * 2 < len(vals): return None
    return med

def rise(a, b):
    if a is None or b is None: return None
    g = max(0, b - a)
    if g > 1000: return None
    return g if g >= 20 else 0

def load_fc(sid, off_h):
    """hour (UTC naive, end of accumulation hour) -> dict var_model -> value"""
    fc = {}
    for f in sorted(glob.glob(f"{DATA}/fc_{sid}_*.json")):
        d = json.load(open(f))
        h = d.get("hourly", {})
        ts = [dt.datetime.fromisoformat(x) for x in h.get("time", [])]
        for k, v in h.items():
            if k == "time": continue
            for t, x in zip(ts, v):
                fc.setdefault(t, {})[k] = x
    return fc

def fc_window(fc, start_utc, n_days, lead, model):
    """Sum of snowfall cm (lead-consistent), precip mm, precip-weighted temp; None if any hour missing."""
    sn = pr = 0.0; tw = 0.0; tn = 0.0
    for h in range(1, 24 * n_days + 1):
        t = start_utc + dt.timedelta(hours=h)  # Open-Meteo value at t = preceding hour
        row = fc.get(t)
        if row is None: return None
        if lead == 0:
            s = row.get(f"snowfall_{model}"); p = row.get(f"precipitation_{model}")
        else:
            L = lead + (h - 1) // 24
            s = None
            for LL in range(min(L, 4), 0, -1):  # ECMWF has no day4: fall back to the nearest shorter lead
                s = row.get(f"snowfall_previous_day{LL}_{model}")
                if s is not None: break
            p = None
            for LL in range(min(L, 3), 0, -1):
                p = row.get(f"precipitation_previous_day{LL}_{model}")
                if p is not None: break
        tt = row.get(f"temperature_2m_previous_day1_{model}") if lead else row.get(f"temperature_2m_{model}")
        if s is None and model == "ecmwf_ifs025" and p is not None and tt is not None and DERIVE_ECMWF:
            # past ECMWF runs carry no snowfall field: rebuild it the way Open-Meteo does live
            # (7 cm per 10 mm water when the precipitation falls as snow), snow when T2m < 0 °C (checked: matches live ECMWF snowfall within 0.2% on Nov 2025 and Nov 2026)
            s = 0.7 * p if tt < 0.0 else 0.0
        if s is None: return None
        sn += s; pr += (p or 0)
        if p and tt is not None: tw += p * tt; tn += p
    return dict(snow_cm=sn, precip_mm=pr, t_wet=(tw / tn if tn else None))

rows = []
for sid, trip, name, reg, lat, lon, el, off in STA:
    DATA_OFF = -9 if trip.endswith(":AK:SNTL") else -8  # NRCS dataTimeZone (AWDB station metadata)
    shift = 0 if sid == "12471" else off - DATA_OFF
    obs = load_jma() if sid == "12471" else load_snotel(sid, shift)
    fc = load_fc(sid, off)
    if not obs or not fc: print("skip", sid, len(obs), len(fc)); continue
    days = sorted({t.date() for t in obs})
    anchors = {d: anchor(obs, d) for d in days}
    wq = load_wteq(sid, shift) if sid != "12471" else {}
    for n in (1, 2, 3, 4):
        for lead in (1, 2, 0):
            cands = []
            for d0 in days:
                d_end = d0 + dt.timedelta(days=n)
                if d_end not in anchors: continue
                start_utc = dt.datetime.combine(d0, dt.time(8)) - dt.timedelta(hours=off)
                per = {m: fc_window(fc, start_utc, n, lead, m) for m in MODELS}
                got = [per[m]["snow_cm"] for m in MODELS if per[m]]
                if len(got) < 3: continue
                mean = sum(got) / len(got)
                cands.append((mean, d0, per))
            # storm windows = forecast-selected (how markets get opened): forecast mean >= 10 cm,
            # greedy by size, non-overlapping
            cands.sort(key=lambda x: -x[0]); taken = set();
            for mean, d0, per in cands:
                if mean < 10: break
                span = {d0 + dt.timedelta(days=i) for i in range(n)}
                if span & taken: continue
                taken |= span
                rs = [rise(anchors.get(d0 + dt.timedelta(days=i)), anchors.get(d0 + dt.timedelta(days=i + 1))) for i in range(n)]
                t0 = dt.datetime.combine(d0, dt.time(8)); t1 = t0 + dt.timedelta(days=n)
                hrs = [obs.get(t0 + dt.timedelta(hours=h)) for h in range(0, 24 * n + 1)]
                temps = [x[1] for x in hrs if x and x[1] is not None]
                if sid == "12471":
                    gauge = sum(x[2] for x in hrs[1:] if x and x[2] is not None)
                else:
                    p0 = next((x[2] for x in hrs if x and x[2] is not None), None)
                    p1 = next((x[2] for x in reversed(hrs) if x and x[2] is not None), None)
                    gauge = None if p0 is None or p1 is None else max(0.0, p1 - p0)
                deps = [x[0] for x in hrs if x and x[0] is not None]
                # glitch probe: hour-to-hour jumps >= 150 mm
                jumps = sum(1 for a, b in zip(hrs, hrs[1:]) if a and b and a[0] is not None and b[0] is not None and abs(b[0] - a[0]) >= 150)
                row = dict(station=sid, name=name, region=reg, elev=el, n_days=n, lead=lead, start=str(d0),
                           season=(d0.year if d0.month >= 9 else d0.year - 1),
                           fc_mean_mm=round(mean * 10, 1),
                           obs_mm=(None if any(r is None for r in rs) else sum(rs)),
                           day_rises=";".join("NA" if r is None else str(r) for r in rs),
                           obs_tmean=(round(statistics.mean(temps), 2) if temps else None),
                           obs_tmax=(round(max(temps), 2) if temps else None),
                           gauge_mm=(None if gauge is None else round(gauge, 1)),
                           depth_start=anchors.get(d0), depth_peak=(max(deps) if deps else None),
                           swe_net_mm=(None if swe_anchor(wq, d0) is None or swe_anchor(wq, d0 + dt.timedelta(days=n)) is None
                                       else round(swe_anchor(wq, d0 + dt.timedelta(days=n)) - swe_anchor(wq, d0), 1)),
                           jumps150=jumps, n_hours=sum(1 for x in hrs if x and x[0] is not None))
                for m in MODELS:
                    p = per[m]
                    row[f"fc_{m}_mm"] = None if not p else round(p["snow_cm"] * 10, 1)
                    row[f"pr_{m}_mm"] = None if not p else round(p["precip_mm"], 1)
                    row[f"twet_{m}"] = None if not p or p["t_wet"] is None else round(p["t_wet"], 2)
                rows.append(row)
    print(sid, name, "obs hours", len(obs), "fc hours", len(fc), flush=True)

keys = list(rows[0].keys())
with open(OUT, "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=keys); w.writeheader(); w.writerows(rows)
print("rows", len(rows))
