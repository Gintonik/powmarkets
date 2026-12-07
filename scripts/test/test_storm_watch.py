"""Tests for scripts/storm-watch.py (docs/components/storm-watch.md), written from the spec before the script.

Run from the repository root:
    python3 -I -m unittest discover -s scripts/test -p 'test_*.py'

Offline: no network, no sudo, never the real scripts/devnet-inbox-system.sh, never /srv, ~/inbox-export or
~/storm-watch. HOME is pointed at a temp dir for every end-to-end run; the inbox script and the resorts command
are fakes written to a temp dir.

The script is loaded by path (its file name has a dash) as module `storm_watch`. It must expose exactly:

    RESORTS_CMD: list[str]
        The S1 command WITHOUT its `--sources <path>` tail, e.g.
        ["node", "<repo>/oracle/tools/storm-watch/resorts.ts"]. The script runs
        RESORTS_CMD + ["--sources", <sources path>] (no shell, stdin closed, TIMEOUT_S timeout) and parses
        stdout as the S1 JSON array. Tests replace it with a fake command.
    TIMEOUT_S: int | float = 120
        The subprocess timeout (S5.4, Security). Tests lower it to exercise the timeout path. Decision 22: on
        timeout SIGTERM to the process group, up to 10 s, then SIGKILL; one call returns within TIMEOUT_S + 15 s.
    MAX_BLOCKS_BYTES: int = 64 * 1024 * 1024
        Decision 18: a blocks file larger than this is refused (exit 1). Tests lower it.
    STATION_CMD: list[str]
        Decisions 32-36: the station helper WITHOUT its arguments. Every end-to-end run here replaces it with a fake
        (FAKE_STATION) that, by default, lists no station entries, so the tests in this file keep judging on the
        summit. The station-basis tests are in test_storm_watch_station.py.

    haversine_km(lat1, lon1, lat2, lon2) -> float              # earth radius 6371 km
    match_map(resorts: list[dict], blocks: dict, max_km=15.0) -> tuple[dict[str, dict], list[str]]
        resorts: S1 objects {resort, region, lat, lon, tz, source_ids, auto}; blocks: the whole
        resort-summit-blocks.json document. Returns ({sources resort name: the nearest map resort dict, a copy
        with added "id" (its key in blocks["resorts"]) and "km"}, [sources resort names with no map point within
        max_km]).
    best_window(snow: dict[str, list], t0: int, now: int, block_h=3, horizon_h=168) -> dict | None
        {"kind": "storm"|"close", "start": int, "end": int, "days": int, "mean": float, "min": float,
         "max": float, "models": {model: total}} (unix seconds; totals and mean rounded to 1 decimal;
        models holds only the covering models).
    open_markets(records_dir: str, notes: list[str] | None = None) -> list[dict]
        [{market_id, resort, start, end}] (all int; market_id is the file name's whole number, Decision 25).
        Decision 25: a missing markets/ dir, or an unreadable / malformed record (named by its file name), adds a
        Notes line to `notes` when a list is given; the record is skipped.
    parse_recent(text: str, now: int) -> tuple[set[int], list[str]]
        (ids of accepted submissions with now-24h <= time <= now, distinct valid PICK storm ids of those
        submissions in first-seen order); raises ValueError on output that does not parse.
    parse_pick(p: dict, now: int) -> dict | None
        `now` is needed for Decision 20 (window longer than 10 days, start before now-10d, end after now+14d:
        a bad field). p is one element of the export-pick JSON array, i.e. {submission_id, storm_id, rank, resort,
        run_time_utc, fields: {resort_lat_lon, storm_window_utc, ...}} (see oracle/src/inbox/export-pick.ts).
        Returns at least {resort, lat, lon, start, end} (start/end unix seconds), None when a field is bad.
    powscout_covered(resort: dict, map_name: str | None, window: dict, picks: list[dict], max_km=150.0) -> bool
        resort: an S1 object; window: a best_window result (only start/end used); picks: parse_pick results.
        Decision 19: map_name is no longer used. Decision 20: a name match counts only with the pick's point
        within 50 km. Decision 1: exactly 150.0 km is inside. Distances go through the module's haversine_km
        (tests patch it to hit 15.0 / 150.0 exactly).
    md_escape(s: str) -> str                              # Decision 11: also "\\"; never splits an escape pair
    render(report: dict) -> str                           # free-form; tested only through main
    main(argv: list[str]) -> int                          # argv WITHOUT the program name
        Options include --coords PATH (Decision 14; default scripts/storm-watch-coords.json). The end-to-end
        tests pass fixtures/storm-watch/coords-empty.json unless a test is about the table.

The fake inbox script mirrors scripts/devnet-inbox-system.sh: `recent 50` prints the recent.ts text on stdout;
`export-pick --storm X` writes $HOME/inbox-export/X.json and prints
"devnet-inbox-system: export-pick: wrote <path> (0600); delete it after use" on STDOUT (that is where the real
script prints it: `echo` without >&2 in cmd_export_pick).
"""

import calendar
import importlib.util
import io
import json
import math
import os
import re
import shutil
import stat
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
SCRIPT = REPO / "scripts" / "storm-watch.py"
FIX = HERE / "fixtures" / "storm-watch"

_MOD = None


def sw():
    """The module under test, loaded once by path."""
    global _MOD
    if _MOD is None:
        spec = importlib.util.spec_from_file_location("storm_watch", SCRIPT)
        if spec is None or spec.loader is None:
            raise FileNotFoundError(f"cannot load {SCRIPT}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules["storm_watch"] = mod
        spec.loader.exec_module(mod)
        _MOD = mod
    return _MOD


def ts(iso: str) -> int:
    """'2026-12-05T08:10Z' or '2026-12-05T08:10:00Z' -> unix seconds."""
    s = iso.rstrip("Z")
    fmt = "%Y-%m-%dT%H:%M:%S" if s.count(":") == 2 else "%Y-%m-%dT%H:%M"
    return calendar.timegm(time.strptime(s, fmt))


H = 3600
BLOCK = 3 * H
MODELS = ["ECMWF", "GFS", "ICON", "GEM"]
KM_PER_DEG = 6371.0 * math.pi / 180.0  # 111.19493 km per degree of latitude


def tmp_base() -> str:
    # /tmp on pow-dev is a small RAM tmpfs; same base as the oracle tests
    base = os.environ.get("POW_TEST_TMP_BASE") or os.path.join(os.path.expanduser("~"), ".cache", "pow-tests")
    os.makedirs(base, exist_ok=True)
    return base


def snow4(n=80, blocks=None, value=0.0):
    """Four models of n blocks, all `value`, with blocks[i] = [ECMWF, GFS, ICON, GEM] cm put in block i."""
    out = {m: [value] * n for m in MODELS}
    for i, vals in (blocks or {}).items():
        for m, v in zip(MODELS, vals):
            out[m][i] = v
    return out


class Base(unittest.TestCase):
    def setUp(self):
        self.sw = sw()


# ====================================================================== haversine and the 15 km match


class TestHaversine(Base):
    def test_one_degree_of_latitude(self):
        self.assertAlmostEqual(self.sw.haversine_km(0, 0, 1, 0), KM_PER_DEG, places=3)

    def test_one_degree_of_longitude_at_equator(self):
        self.assertAlmostEqual(self.sw.haversine_km(0, 0, 0, 1), KM_PER_DEG, places=3)

    def test_quarter_circle_uses_radius_6371(self):
        self.assertAlmostEqual(self.sw.haversine_km(0, 0, 90, 0), 6371.0 * math.pi / 2, places=2)

    def test_same_point_is_zero_and_symmetric(self):
        self.assertEqual(self.sw.haversine_km(47.1, 10.2, 47.1, 10.2), 0.0)
        a = self.sw.haversine_km(39.6, -106.35, 40.58, -111.65)
        b = self.sw.haversine_km(40.58, -111.65, 39.6, -106.35)
        self.assertAlmostEqual(a, b, places=9)

    def test_across_the_antimeridian(self):
        self.assertAlmostEqual(self.sw.haversine_km(0, 179.5, 0, -179.5), KM_PER_DEG, places=3)


def s1(name, lat, lon, region="Rockies", tz="America/Denver", ids=(100,), auto=False):
    return {"resort": name, "region": region, "lat": lat, "lon": lon, "tz": tz, "source_ids": list(ids), "auto": auto}


def map_resort(name, lat, lon, t0, snow, fetched):
    return {"name": name, "cc": "US", "lat": lat, "lon": lon, "top": 3000, "tier": "A", "fetched": fetched,
            "t0": t0, "snow": snow}


def blocks_doc(resorts, generated="2026-12-05T08:00:00Z"):
    return {"version": 1, "generated": generated,
            "modelRuns": {"ECMWF": "2026-12-04T18:00Z", "GFS": "2026-12-05T00:00Z"},
            "blockHours": 3, "models": list(MODELS), "snowRule": "test",
            "attribution": "Weather data by Open-Meteo.com (CC BY 4.0)", "resorts": resorts}


class TestMatchMap(Base):
    T0 = ts("2026-12-05T06:00Z")

    def doc(self, pts):
        return blocks_doc({rid: map_resort(n, la, lo, self.T0, snow4(8), self.T0) for rid, (n, la, lo) in pts.items()})

    def test_nearest_within_15_km_wins(self):
        d = self.doc({"far": ("Far", 40.0 + 5 / KM_PER_DEG, -106.0), "near": ("Near", 40.0 + 2 / KM_PER_DEG, -106.0)})
        got, none = self.sw.match_map([s1("Vail", 40.0, -106.0)], d)
        self.assertEqual(none, [])
        self.assertEqual(got["Vail"]["id"], "near")
        self.assertEqual(got["Vail"]["name"], "Near")
        self.assertAlmostEqual(got["Vail"]["km"], 2.0, delta=0.05)
        self.assertIn("snow", got["Vail"])

    def test_14_9_km_matches_15_1_km_does_not(self):
        d = self.doc({"a": ("A", 40.0 + 14.9 / KM_PER_DEG, -106.0)})
        got, none = self.sw.match_map([s1("Vail", 40.0, -106.0)], d)
        self.assertIn("Vail", got)
        self.assertEqual(none, [])
        d = self.doc({"a": ("A", 40.0 + 15.1 / KM_PER_DEG, -106.0)})
        got, none = self.sw.match_map([s1("Vail", 40.0, -106.0)], d)
        self.assertNotIn("Vail", got)
        self.assertEqual(none, ["Vail"])

    def test_max_km_parameter(self):
        d = self.doc({"a": ("A", 40.0 + 14.9 / KM_PER_DEG, -106.0)})
        got, none = self.sw.match_map([s1("Vail", 40.0, -106.0)], d, max_km=10.0)
        self.assertEqual(got, {})
        self.assertEqual(none, ["Vail"])

    def test_each_resort_independently_and_unmatched_listed_once(self):
        d = self.doc({"a": ("A", 40.0, -106.0), "b": ("B", 47.0, 11.0)})
        got, none = self.sw.match_map(
            [s1("Vail", 40.01, -106.0), s1("Lech", 47.0, 11.01, region="Alps"), s1("Lonely", 0.0, 0.0)], d)
        self.assertEqual(got["Vail"]["id"], "a")
        self.assertEqual(got["Lech"]["id"], "b")
        self.assertEqual(none, ["Lonely"])

    def test_does_not_mutate_the_map(self):
        d = self.doc({"a": ("A", 40.0, -106.0)})
        before = json.dumps(d, sort_keys=True)
        self.sw.match_map([s1("Vail", 40.0, -106.0)], d)
        self.assertEqual(json.dumps(d, sort_keys=True), before)


# ====================================================================== S3 window search


class TestBestWindow(Base):
    NOW = ts("2026-12-05T09:00Z")

    def bw(self, snow, t0=None, now=None):
        return self.sw.best_window(snow, self.NOW if t0 is None else t0, self.NOW if now is None else now)

    def test_no_snow_is_none(self):
        self.assertIsNone(self.bw(snow4()))

    def test_single_block_storm_shortest_then_earliest(self):
        # 24 cm per model in block 20: every window holding block 20 has mean 24; the 48 h one wins and the
        # earliest 48 h window holding it starts at block 5
        r = self.bw(snow4(blocks={20: [24, 24, 24, 24]}))
        self.assertEqual(r["kind"], "storm")
        self.assertEqual(r["start"], self.NOW + 5 * BLOCK)
        self.assertEqual(r["end"], self.NOW + 5 * BLOCK + 48 * H)
        self.assertEqual(r["days"], 2)
        self.assertEqual(r["mean"], 24.0)
        self.assertEqual(r["min"], 24.0)
        self.assertEqual(r["max"], 24.0)
        self.assertEqual(r["models"], {m: 24.0 for m in MODELS})

    def test_window_lengths_48_72_96(self):
        # 15 cm per model in blocks 10 and 30 (60 h apart): a 48 h window holds one (mean 15, close call),
        # 72 h holds both (mean 30, storm). Earliest 72 h window holding both starts at block 7.
        r = self.bw(snow4(blocks={10: [15] * 4, 30: [15] * 4}))
        self.assertEqual(r["kind"], "storm")
        self.assertEqual(r["days"], 3)
        self.assertEqual(r["end"] - r["start"], 72 * H)
        self.assertEqual(r["start"], self.NOW + 7 * BLOCK)
        self.assertEqual(r["mean"], 30.0)
        # 84 h apart: only the 96 h window holds both
        r = self.bw(snow4(blocks={2: [15] * 4, 30: [15] * 4}))
        self.assertEqual(r["days"], 4)
        self.assertEqual(r["end"] - r["start"], 96 * H)
        self.assertEqual(r["start"], self.NOW + 0 * BLOCK)
        self.assertEqual(r["mean"], 30.0)
        # 99 h apart: no window holds both (never a 120 h window); the earliest 48 h one holding block 2 wins
        r = self.bw(snow4(blocks={2: [15] * 4, 35: [15] * 4}))
        self.assertEqual(r["kind"], "close")
        self.assertEqual(r["mean"], 15.0)
        self.assertEqual(r["end"] - r["start"], 48 * H)
        self.assertEqual(r["start"], self.NOW)

    def test_start_at_or_after_now_only(self):
        # t0 6 h before now: blocks 0 and 1 start before now; snow there never counts
        t0 = self.NOW - 6 * H
        self.assertIsNone(self.bw(snow4(blocks={0: [50] * 4}), t0=t0))
        self.assertIsNone(self.bw(snow4(blocks={1: [50] * 4}), t0=t0))
        r = self.bw(snow4(blocks={2: [50] * 4}), t0=t0)
        self.assertEqual(r["start"], self.NOW)

    def test_now_not_on_a_block_start(self):
        # t0 4 h before now: block 1 covers [now-1h, now+2h) and starts before now, so it is excluded;
        # the first candidate start is block 2 = now + 2 h
        t0 = self.NOW - 4 * H
        self.assertIsNone(self.bw(snow4(blocks={1: [50] * 4}), t0=t0))
        r = self.bw(snow4(blocks={2: [50] * 4}), t0=t0)
        self.assertEqual(r["start"], self.NOW + 2 * H)

    def test_window_start_equal_to_now_is_allowed(self):
        r = self.bw(snow4(blocks={0: [30] * 4}))
        self.assertEqual(r["start"], self.NOW)

    def test_end_at_most_now_plus_168h(self):
        # block 55 ends exactly at now + 168 h: allowed (the 48 h window ends there)
        r = self.bw(snow4(blocks={55: [30] * 4}))
        self.assertIsNotNone(r)
        self.assertEqual(r["end"], self.NOW + 168 * H)
        self.assertEqual(r["start"], self.NOW + 168 * H - 48 * H)
        # block 56 ends beyond: never in any window
        self.assertIsNone(self.bw(snow4(blocks={56: [30] * 4})))

    def test_horizon_when_now_is_off_grid(self):
        # now = 09:00 + 1 h, t0 = 09:00: the last block must end at or before now+168h = t0+169h -> block 55
        # (ends t0+168h) is in, block 56 (ends t0+171h) is out
        now = self.NOW + H
        self.assertIsNotNone(self.bw(snow4(blocks={55: [30] * 4}), now=now))
        self.assertIsNone(self.bw(snow4(blocks={56: [30] * 4}), now=now))

    def test_null_block_drops_that_model(self):
        s = snow4(blocks={20: [21, 21, 21, 0]})
        s["GEM"][20] = None
        r = self.bw(s)
        # with GEM counted as 0 the mean would be 15.75 (a close call); it is dropped instead
        self.assertEqual(r["kind"], "storm")
        self.assertEqual(r["mean"], 21.0)
        self.assertEqual(set(r["models"]), {"ECMWF", "GFS", "ICON"})

    def test_missing_blocks_drop_that_model(self):
        s = snow4(blocks={20: [21, 21, 21, 0]})
        s["GEM"] = s["GEM"][:10]  # GEM's run ends before block 20
        r = self.bw(s)
        self.assertEqual(r["kind"], "storm")
        self.assertEqual(r["mean"], 21.0)
        self.assertNotIn("GEM", r["models"])

    def test_null_outside_the_window_keeps_the_model(self):
        s = snow4(blocks={20: [24, 24, 24, 24]})
        s["GEM"][70] = None  # far beyond any window holding block 20
        r = self.bw(s)
        self.assertEqual(set(r["models"]), set(MODELS))

    def test_fewer_than_3_covering_models_skips_the_window(self):
        s = snow4(blocks={20: [30, 30, 0, 0]})
        s["ICON"][20] = None
        s["GEM"][20] = None
        self.assertIsNone(self.bw(s))

    def test_exactly_3_covering_models_is_enough(self):
        s = snow4(blocks={20: [20, 20, 20, 0]})
        s["GEM"][20] = None
        r = self.bw(s)
        self.assertEqual(r["kind"], "storm")
        self.assertEqual(r["mean"], 20.0)

    def test_storm_edge_mean_19_9_vs_20_0(self):
        r = self.bw(snow4(blocks={20: [19.9] * 4}))
        self.assertEqual(r["kind"], "close")
        self.assertEqual(r["mean"], 19.9)
        r = self.bw(snow4(blocks={20: [20.0] * 4}))
        self.assertEqual(r["kind"], "storm")
        self.assertEqual(r["mean"], 20.0)

    def test_storm_edge_float_sum(self):
        # 4.6 + 11.7 + 3.7 = 19.999999999999996 in floating point; the total is a 1-decimal sum: 20.0
        self.assertLess(4.6 + 11.7 + 3.7, 20, "fixture: the float sum falls short")
        s = snow4(blocks={20: [4.6] * 4, 21: [11.7] * 4, 22: [3.7] * 4})
        r = self.bw(s)
        self.assertEqual(r["models"], {m: 20.0 for m in MODELS})
        self.assertEqual(r["kind"], "storm")

    def test_two_models_at_20_float_sum(self):
        # each model's 1-decimal total is 20.0 even though the float sum is 19.999999999999996
        s = snow4(blocks={20: [4.6, 4.6, 0, 0], 21: [11.7, 11.7, 0, 0], 22: [3.7, 3.7, 0, 0]})
        self.assertEqual(self.bw(s)["kind"], "storm")

    def test_storm_edge_mean_10_two_models_at_20(self):
        r = self.bw(snow4(blocks={20: [20, 20, 0, 0]}))
        self.assertEqual(r["kind"], "storm")
        self.assertEqual(r["mean"], 10.0)
        self.assertEqual(r["min"], 0.0)
        self.assertEqual(r["max"], 20.0)

    def test_mean_10_one_model_at_20_is_a_close_call(self):
        r = self.bw(snow4(blocks={20: [20, 10, 10, 0]}))
        self.assertEqual(r["kind"], "close")
        self.assertEqual(r["mean"], 10.0)
        r = self.bw(snow4(blocks={20: [20, 19.9, 0.1, 0]}))
        self.assertEqual(r["kind"], "close")

    def test_mean_under_10_is_nothing_even_with_a_model_at_20(self):
        # 19.6 + 20 = 39.6 / 4 = 9.9 < 10 (9.975 would depend on whether the rule reads the rounded mean)
        self.assertIsNone(self.bw(snow4(blocks={20: [19.6, 20, 0, 0]})))

    def test_close_call_mean_15_edge(self):
        r = self.bw(snow4(blocks={20: [15.0] * 4}))
        self.assertEqual(r["kind"], "close")
        self.assertIsNone(self.bw(snow4(blocks={20: [14.9] * 4})))

    def test_storm_beats_a_close_call_with_a_higher_mean(self):
        # block 2: a storm by the 2-model rule (mean 12.5); block 45: a close call with mean 19.5
        r = self.bw(snow4(blocks={2: [25, 25, 0, 0], 45: [19.5] * 4}))
        self.assertEqual(r["kind"], "storm")
        self.assertEqual(r["mean"], 12.5)
        self.assertEqual(r["start"], self.NOW)

    def test_two_blocks_within_48h_stay_48h(self):
        r = self.bw(snow4(blocks={10: [12] * 4, 20: [12] * 4}))
        self.assertEqual(r["mean"], 24.0)
        self.assertEqual(r["days"], 2)

    def test_tie_earlier_wins(self):
        # two equal storms far apart: same mean, same length; the earlier one wins
        r = self.bw(snow4(blocks={16: [25] * 4, 50: [25] * 4}))
        self.assertEqual(r["start"], self.NOW + 1 * BLOCK)
        self.assertEqual(r["days"], 2)

    def test_tie_shorter_wins_over_earlier(self):
        # block 16 holds the storm; a 96 h window starting at block 0 holds it with the same mean
        # (zeros elsewhere add nothing), as does the 48 h window starting at block 1. Shorter wins first.
        r = self.bw(snow4(blocks={16: [25] * 4}))
        self.assertEqual(r["days"], 2)
        self.assertEqual(r["start"], self.NOW + 1 * BLOCK)

    def test_close_call_chosen_the_same_way(self):
        r = self.bw(snow4(blocks={2: [8] * 4, 22: [8] * 4, 55: [17] * 4}))
        # 72 h and 96 h windows holding 2 and 22: mean 16; the 48 h window holding block 55: mean 17
        self.assertEqual(r["kind"], "close")
        self.assertEqual(r["mean"], 17.0)
        self.assertEqual(r["days"], 2)
        self.assertEqual(r["start"], self.NOW + 40 * BLOCK)

    def test_rounding_of_totals_and_mean(self):
        s = snow4(blocks={20: [10.04, 20.3, 20.0, 20.0], 21: [10.03, 0, 0, 0]})
        r = self.bw(s)
        self.assertEqual(r["models"]["ECMWF"], 20.1)
        self.assertEqual(r["mean"], 20.1)  # (20.1 + 20.3 + 20.0 + 20.0) / 4
        s = snow4(blocks={20: [20, 20, 21, 0]})
        s["GEM"][20] = None
        self.assertEqual(self.bw(s)["mean"], 20.3)  # 61 / 3 = 20.333...

    def test_result_shape(self):
        r = self.bw(snow4(blocks={20: [24, 24, 24, 24]}))
        for k in ("kind", "start", "end", "days", "mean", "min", "max", "models"):
            self.assertIn(k, r)
        self.assertIsInstance(r["start"], int)
        self.assertIsInstance(r["end"], int)


# ====================================================================== S4 open markets


def market_record(mid, resort, ws, we):
    return {"kind": "pow.create-market/1", "cluster": "devnet", "market_id": str(mid), "state": "seeded",
            "inputs": {"source_id": 100, "backup_source_id": None, "resort": resort, "tz": "UTC",
                       "window_start": str(ws), "window_end": str(we), "threshold_mm": 200,
                       "opening_p_bps": 5000}}


def write_records(root, markets, settled=()):
    os.makedirs(os.path.join(root, "markets"), exist_ok=True)
    os.makedirs(os.path.join(root, "settlements"), exist_ok=True)
    for mid, resort, ws, we in markets:
        with open(os.path.join(root, "markets", f"{mid}.json"), "w") as f:
            json.dump(market_record(mid, resort, ws, we), f)
    for mid in settled:
        with open(os.path.join(root, "settlements", f"{mid}.json"), "w") as f:
            json.dump({"market_id": str(mid), "outcome": "YES"}, f)


class TestOpenMarkets(Base):
    def setUp(self):
        super().setUp()
        self.dir = tempfile.mkdtemp(dir=tmp_base(), prefix="storm-watch-")
        self.addCleanup(shutil.rmtree, self.dir, True)

    def test_settled_market_ignored(self):
        write_records(self.dir, [(5, "Hinterstoder", 1000, 2000), (6, "Revelstoke", 3000, 4000)], settled=[6])
        got = self.sw.open_markets(self.dir)
        self.assertEqual(len(got), 1)
        m = got[0]
        self.assertEqual(m["market_id"], 5)  # Decision 25: the file name's whole number
        self.assertIsInstance(m["market_id"], int)
        self.assertEqual(m["resort"], "Hinterstoder")
        self.assertEqual(m["start"], 1000)
        self.assertEqual(m["end"], 2000)

    def test_no_markets(self):
        os.makedirs(os.path.join(self.dir, "markets"))
        self.assertEqual(self.sw.open_markets(self.dir), [])


# ====================================================================== S5.1 recent parsing

NOW_E2E = ts("2026-12-05T08:10Z")


class TestParseRecent(Base):
    def test_fixture(self):
        text = (FIX / "recent-main.txt").read_text()
        ids, storms = self.sw.parse_recent(text, NOW_E2E)
        # #13 rejected; #12 2 h old; #11 23 h old; #10 23 h 50 min old (no blocks); #9 24 h 1 min old;
        # #3 4 days old
        self.assertEqual(ids, {12, 11, 10})
        # bad id "bad id/../x" refused; MARKET_READING storm ids are not PICKs; #9's storm is too old
        self.assertEqual(storms, ["ALPS-20261206", "US-20261206", "IDAHO-sv"])

    def test_24h_boundary_and_future(self):
        now = NOW_E2E
        iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(t))
        text = (f'#3 {iso(now + 1)} json accepted sender="a"\n'
                f'  PICK storm_id="FUTURE" resort="X" rank=1 line=1\n'
                f'#2 {iso(now - 24 * H)} json accepted sender="a"\n'
                f'  PICK storm_id="EDGE" resort="X" rank=1 line=1\n'
                f'#1 {iso(now - 24 * H - 1)} json accepted sender="a"\n'
                f'  PICK storm_id="OLD" resort="X" rank=1 line=1\n')
        ids, storms = self.sw.parse_recent(text, now)
        self.assertEqual(ids, {2})
        self.assertEqual(storms, ["EDGE"])

    def test_rejected_dropped(self):
        text = ('#7 2026-12-05T08:00:00.000Z form rejected sender="x"\n'
                '  line 3, storm_id : "missing value"\n'
                '  line 4, - : "unknown block"\n')
        self.assertEqual(self.sw.parse_recent(text, NOW_E2E), (set(), []))

    def test_distinct_first_seen(self):
        text = ('#5 2026-12-05T08:00:00.000Z json accepted sender="p"\n'
                '  PICK storm_id="B" resort="X" rank=1 line=1\n'
                '  PICK storm_id="A" resort="Y" rank=2 line=9\n'
                '  heartbeat 2026-12-05T08:00:00.000Z\n'
                '#4 2026-12-05T07:00:00.000Z relayed accepted sender="p"\n'
                '  PICK storm_id="A" resort="Z" rank=1 line=1\n'
                '  PICK storm_id="C" resort="Z" rank=- line=5\n'
                '  SNOW_TABLE storm_id="T" resort="" rank=- line=40\n'
                '  AFTER_STORM storm_id="D" resort="Z" rank=- line=50\n')
        ids, storms = self.sw.parse_recent(text, NOW_E2E)
        self.assertEqual(ids, {5, 4})
        self.assertEqual(storms, ["B", "A", "C"])

    def test_bad_storm_ids_refused(self):
        bad = ["", "a b", "x/y", "../etc", "a;b", "a" * 101, "\\u00e9t\\u00e9", "a\\nb", "$(id)",
               ".hidden", "-rf", "_x"]  # Decision 7: the first character must be a letter or digit
        good = ["a" * 100, "A.b_c-9"]
        lines = ['#5 2026-12-05T08:00:00.000Z json accepted sender="p"']
        for i, s in enumerate(bad + good):
            lines.append(f'  PICK storm_id="{s}" resort="X" rank=1 line={i + 1}')
        ids, storms = self.sw.parse_recent("\n".join(lines) + "\n", NOW_E2E)
        self.assertEqual(ids, {5})
        self.assertEqual(storms, good)

    def test_empty_output_is_no_submissions(self):
        self.assertEqual(self.sw.parse_recent("", NOW_E2E), (set(), []))

    def test_unparseable_raises(self):
        for text in [
            "hello world\n",
            "#x 2026-12-05T08:00:00.000Z json accepted sender=\"p\"\n",
            "#5 not-a-time json accepted sender=\"p\"\n",
            "<html>502 Bad Gateway</html>\n",
        ]:
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    self.sw.parse_recent(text, NOW_E2E)


# ====================================================================== S5.2 parse_pick


def pick(sub, storm, resort, latlon, window, rank=1):
    return {"submission_id": sub, "storm_id": storm, "rank": rank, "resort": resort,
            "run_time_utc": "2026-12-05T06:00Z",
            "fields": {"run_time_utc": "2026-12-05T06:00Z", "storm_id": storm, "rank": str(rank), "region": "R",
                       "resort": resort, "country": "AT", "resort_lat_lon": latlon,
                       "resort_timezone": "Europe/Vienna", "storm_window_local": "-",
                       "storm_window_utc": window, "models_cm": "-", "confidence": "high"}}


class TestParsePick(Base):
    def test_good(self):
        r = self.sw.parse_pick(pick(12, "S", "Lech", "47.2087, 10.1418", "2026-12-06T00:00Z/2026-12-08T12:00Z"),
                               NOW_E2E)
        self.assertEqual(r["resort"], "Lech")
        self.assertAlmostEqual(r["lat"], 47.2087)
        self.assertAlmostEqual(r["lon"], 10.1418)
        self.assertEqual(r["start"], ts("2026-12-06T00:00Z"))
        self.assertEqual(r["end"], ts("2026-12-08T12:00Z"))

    def test_negative_coordinates(self):
        r = self.sw.parse_pick(pick(12, "S", "Vail", "39.6403, -106.3742", "2026-12-06T00:00Z/2026-12-08T00:00Z"),
                               NOW_E2E)
        self.assertAlmostEqual(r["lon"], -106.3742)

    def test_bad_fields(self):
        good_ll, good_w = "47.2, 10.1", "2026-12-06T00:00Z/2026-12-08T00:00Z"
        cases = {
            "one number": ("Lech", "47.2", good_w),
            "words": ("Lech", "abc, 10.1", good_w),
            "lat out of range": ("Lech", "95.0, 10.1", good_w),
            "lon out of range": ("Lech", "47.2, 200.0", good_w),
            "empty latlon": ("Lech", "", good_w),
            "window not a pair": ("Lech", good_ll, "2026-12-06T00:00Z"),
            "window garbage": ("Lech", good_ll, "soon/later"),
            "window three parts": ("Lech", good_ll, "2026-12-06T00:00Z/2026-12-07T00:00Z/2026-12-08T00:00Z"),
            "window end before start": ("Lech", good_ll, "2026-12-08T00:00Z/2026-12-06T00:00Z"),
            "empty resort": ("", good_ll, good_w),
        }
        for label, (resort, ll, w) in cases.items():
            with self.subTest(label):
                self.assertIsNone(self.sw.parse_pick(pick(12, "S", resort, ll, w), NOW_E2E))

    def test_missing_or_wrong_types(self):
        p = pick(12, "S", "Lech", "47.2, 10.1", "2026-12-06T00:00Z/2026-12-08T00:00Z")
        for mutate in [
            lambda q: q.pop("fields"),
            lambda q: q["fields"].pop("resort_lat_lon"),
            lambda q: q["fields"].pop("storm_window_utc"),
            lambda q: q["fields"].__setitem__("resort_lat_lon", [47.2, 10.1]),
            lambda q: q["fields"].__setitem__("storm_window_utc", None),
            lambda q: q.__setitem__("fields", "not an object"),
        ]:
            q = json.loads(json.dumps(p))
            mutate(q)
            with self.subTest(q=q):
                self.assertIsNone(self.sw.parse_pick(q, NOW_E2E))


# ====================================================================== S5.3 coverage


class TestPowscoutCovered(Base):
    W = {"kind": "storm", "start": ts("2026-12-05T09:00Z"), "end": ts("2026-12-07T09:00Z")}
    R = s1("Lech am Arlberg", 47.2087, 10.1418, region="Alps", tz="Europe/Vienna")

    def p(self, resort, lat, lon, start, end):
        return {"resort": resort, "lat": lat, "lon": lon, "start": ts(start), "end": ts(end)}

    FAR = (0.0, 0.0)  # thousands of km away

    def test_by_sources_name_case_and_spaces_needs_a_point_within_50_km(self):
        # Decision 20: a name match alone no longer covers; the pick's point must be within 50 km
        far = [self.p("LECH  am   ARLBERG", *self.FAR, "2026-12-06T00:00Z", "2026-12-08T00:00Z")]
        self.assertFalse(self.sw.powscout_covered(self.R, None, self.W, far))
        near = [self.p("LECH  am   ARLBERG", self.R["lat"] + 40 / KM_PER_DEG, self.R["lon"],
                       "2026-12-06T00:00Z", "2026-12-08T00:00Z")]
        self.assertTrue(self.sw.powscout_covered(self.R, None, self.W, near))

    def test_map_name_no_longer_covers(self):
        # Decision 19: map point names are not used for coverage
        picks = [self.p("lech  ski area", *self.FAR, "2026-12-06T00:00Z", "2026-12-08T00:00Z")]
        self.assertFalse(self.sw.powscout_covered(self.R, "Lech Ski Area", self.W, picks))
        self.assertFalse(self.sw.powscout_covered(self.R, None, self.W, picks))

    def test_exactly_150_km_is_inside(self):
        # Decision 1, through the module's haversine_km
        picks = [self.p("Other", 1.0, 1.0, "2026-12-06T00:00Z", "2026-12-08T00:00Z")]
        with mock.patch.object(self.sw, "haversine_km", lambda *a: 150.0):
            self.assertTrue(self.sw.powscout_covered(self.R, None, self.W, picks))
        with mock.patch.object(self.sw, "haversine_km", lambda *a: 150.0 + 1e-9):
            self.assertFalse(self.sw.powscout_covered(self.R, None, self.W, picks))

    def test_by_150_km(self):
        lat, lon = self.R["lat"], self.R["lon"]
        near = [self.p("Other", lat + 149 / KM_PER_DEG, lon, "2026-12-06T00:00Z", "2026-12-08T00:00Z")]
        far = [self.p("Other", lat + 151 / KM_PER_DEG, lon, "2026-12-06T00:00Z", "2026-12-08T00:00Z")]
        self.assertTrue(self.sw.powscout_covered(self.R, None, self.W, near))
        self.assertFalse(self.sw.powscout_covered(self.R, None, self.W, far))
        self.assertTrue(self.sw.powscout_covered(self.R, None, self.W, far, max_km=200.0))

    def test_date_overlap_required_by_name(self):
        # adjacent (half-open): the pick starts exactly when the window ends
        adj = [self.p("Lech am Arlberg", self.R["lat"], self.R["lon"], "2026-12-07T09:00Z", "2026-12-09T00:00Z")]
        self.assertFalse(self.sw.powscout_covered(self.R, None, self.W, adj))
        before = [self.p("Lech am Arlberg", self.R["lat"], self.R["lon"], "2026-12-03T00:00Z", "2026-12-05T09:00Z")]
        self.assertFalse(self.sw.powscout_covered(self.R, None, self.W, before))
        three_h = [self.p("Lech am Arlberg", self.R["lat"], self.R["lon"], "2026-12-07T06:00Z", "2026-12-09T00:00Z")]
        self.assertTrue(self.sw.powscout_covered(self.R, None, self.W, three_h))

    def test_date_overlap_required_by_distance(self):
        lat, lon = self.R["lat"], self.R["lon"]
        later = [self.p("Other", lat + 0.1, lon, "2026-12-08T00:00Z", "2026-12-10T00:00Z")]
        self.assertFalse(self.sw.powscout_covered(self.R, None, self.W, later))

    def test_any_pick_suffices_and_empty_is_false(self):
        picks = [self.p("Nope", *self.FAR, "2026-12-06T00:00Z", "2026-12-08T00:00Z"),
                 self.p("Lech am Arlberg", self.R["lat"], self.R["lon"], "2026-12-06T00:00Z", "2026-12-08T00:00Z")]
        self.assertTrue(self.sw.powscout_covered(self.R, None, self.W, picks))
        self.assertFalse(self.sw.powscout_covered(self.R, None, self.W, []))
        self.assertFalse(self.sw.powscout_covered(self.R, None, self.W, picks[:1]))


# ====================================================================== escaping


class TestMdEscape(Base):
    def test_each_control_character(self):
        for c in "`*_[]<>#|":
            with self.subTest(c=c):
                self.assertEqual(self.sw.md_escape(f"a{c}b"), f"a\\{c}b")

    def test_all_together(self):
        self.assertEqual(self.sw.md_escape("[x](y) *b* _i_ `c` <h> #1 |t|"),
                         "\\[x\\](y) \\*b\\* \\_i\\_ \\`c\\` \\<h\\> \\#1 \\|t\\|")

    def test_newlines_removed(self):
        self.assertEqual(self.sw.md_escape("a\nb"), "ab")
        self.assertEqual(self.sw.md_escape("a\r\nb\r"), "ab")
        self.assertNotIn("\n", self.sw.md_escape("x\n# Injected"))

    def test_plain_text_unchanged(self):
        self.assertEqual(self.sw.md_escape("Val d'Isère (Espace Killy) - 2"), "Val d'Isère (Espace Killy) - 2")

    def test_backslash_escaped(self):
        # Decision 11
        self.assertEqual(self.sw.md_escape("a\\b"), "a\\\\b")
        self.assertEqual(self.sw.md_escape("\\*"), "\\\\\\*")  # \* -> \\\* (not an active *)

    def test_cut_never_splits_an_escape_pair(self):
        # Decision 11: escape first, then cut to at most 80 without splitting a pair
        self.assertEqual(self.sw.md_escape("*" * 100), "\\*" * 40)
        self.assertEqual(self.sw.md_escape("a" + "*" * 100), "a" + "\\*" * 39)
        self.assertEqual(self.sw.md_escape("a" * 79 + "*"), "a" * 79)
        self.assertEqual(self.sw.md_escape("a" * 78 + "*"), "a" * 78 + "\\*")
        self.assertEqual(self.sw.md_escape("a" * 79 + "\\"), "a" * 79)
        for s in ["x" * k + "_" * 60 for k in range(0, 4)] + ["\\" * 50, "a\\" * 40]:
            out = self.sw.md_escape(s)
            self.assertLessEqual(len(out), 80)
            trailing = len(out) - len(out.rstrip("\\"))
            self.assertEqual(trailing % 2, 0, f"a lone backslash at the end: {out!r}")

    def test_at_most_80_characters(self):
        self.assertEqual(self.sw.md_escape("a" * 100), "a" * 80)
        self.assertEqual(self.sw.md_escape("a" * 80), "a" * 80)
        self.assertLessEqual(len(self.sw.md_escape("*" * 100)), 80)
        self.assertLessEqual(len(self.sw.md_escape("ab\n" * 60)), 80)


# ====================================================================== end to end

FAKE_INBOX = r"""#!/bin/sh
# Fake scripts/devnet-inbox-system.sh for the storm-watch tests. Logs its argv (fields separated by 0x1f).
D="$(dirname "$0")"
{ for a in "$@"; do printf '%s\037' "$a"; done; printf '\n'; } >> "$D/argv.log"
case "$1" in
  recent)
    if [ -f "$D/recent.sleep" ]; then exec sleep "$(cat "$D/recent.sleep")"; fi
    if [ -f "$D/recent.trap" ]; then
      # Decision 22: a cleanup trap that must get to run on timeout
      trap 'touch "$D/termed"; exit 143' TERM
      sleep 60 &
      wait
      exit 0
    fi
    if [ -f "$D/recent.ignore" ]; then
      trap '' TERM
      sleep 60 &
      wait
      wait
      exit 0
    fi
    if [ -f "$D/recent.txt" ]; then cat "$D/recent.txt"; fi
    if [ -f "$D/recent.rc" ]; then
      echo "devnet-inbox-system: recent: failed" >&2
      exit "$(cat "$D/recent.rc")"
    fi
    exit 0 ;;
  export-pick)
    if [ "$2" != "--storm" ] || [ $# -ne 3 ]; then echo "fake: usage" >&2; exit 2; fi
    src="$D/picks/$3.json"
    if [ ! -f "$src" ]; then echo "devnet-inbox-system: export-pick: no PICK for storm $3" >&2; exit 1; fi
    if [ -f "$D/export.elsewhere" ]; then dir="$(cat "$D/export.elsewhere")"; else dir="$HOME/inbox-export"; fi
    mkdir -p "$dir"
    if [ -f "$D/export.symlink" ]; then
      # Decision 21: the export path turns out to be a symlink (O_NOFOLLOW must refuse it)
      cp "$src" "$D/symlink-target-$3.json"
      ln -sf "$D/symlink-target-$3.json" "$dir/$3.json"
    else
      cp "$src" "$dir/$3.json"
      chmod 600 "$dir/$3.json"
    fi
    echo "devnet-inbox-system: export-pick: wrote $dir/$3.json (0600); delete it after use"
    exit 0 ;;
esac
echo "fake: usage" >&2
exit 2
"""

FAKE_RESORTS = r"""import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(here, "resorts-argv.log"), "a") as f:
    f.write(json.dumps(sys.argv[1:]) + "\n")
args = sys.argv[1:]
if len(args) != 2 or args[0] != "--sources":
    sys.stderr.write("fake resorts: usage\n")
    sys.exit(2)
refuse = os.path.join(here, "resorts.refuse")
if os.path.exists(refuse):
    with open(refuse) as f:
        msg = f.read() or "sources.yaml: source 7: a frozen field changed (sha256 differs from the lock)\n"
    sys.stderr.write(msg)
    sys.exit(1)
with open(args[1]) as f:
    sys.stdout.write(f.read())
"""

# Fake station helper (Decisions 32-36): STATION_CMD + ["--sources", S, "--table", T, "--now", N]. Logs its argv to
# station-argv.log. Its behaviour comes from station.json beside it (absent: no station entries, so every resort is
# judged on the summit as before the station basis):
#   {"sources": {...}, "unavailable": {...}}   the output's two maps (format and now filled in from the argv)
#   "override": {...}                         top-level keys replaced after that (e.g. a wrong "now" or "format")
#   "raw": "<text>"                           printed instead of the JSON
#   "pad": n                                  n spaces appended after the JSON (stdout size limit)
#   "rc": n, "stderr": "<text>", "sleep": s   exit code, stderr text, a sleep before printing
FAKE_STATION = r"""import json, os, sys, time
here = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(here, "station-argv.log"), "a") as f:
    f.write(json.dumps(sys.argv[1:]) + "\n")
args = sys.argv[1:]
if len(args) != 6 or args[0::2] != ["--sources", "--table", "--now"]:
    sys.stderr.write("fake station: usage\n")
    sys.exit(2)
cfg = {}
p = os.path.join(here, "station.json")
if os.path.exists(p):
    with open(p) as f:
        cfg = json.load(f)
if cfg.get("sleep"):
    time.sleep(cfg["sleep"])
if "stderr" in cfg:
    sys.stderr.write(cfg["stderr"])
if "raw" in cfg:
    sys.stdout.write(cfg["raw"])
else:
    out = {"format": "pow.storm-watch-station/1", "now": int(args[5]),
           "sources": cfg.get("sources", {}), "unavailable": cfg.get("unavailable", {})}
    out.update(cfg.get("override", {}))
    sys.stdout.write(json.dumps(out) + " " * cfg.get("pad", 0) + "\n")
sys.stdout.flush()
sys.exit(cfg.get("rc", 0))
"""

T0 = ts("2026-12-05T06:00Z")  # map blocks: block i starts 06:00Z + 3 h * i; block 1 = 09:00Z is the first >= now


def off(lat, km):
    return lat + km / KM_PER_DEG


# name, region, tz, ids, auto, lat, lon, storm {block: [4 values]}, map name override, fetched override
WORLD = [
    ("Vail", "Rockies", "America/Denver", [100, 101], True, 39.6403, -106.3742, {10: [12.0, 30.2, 38.4, 15.8]}),
    ("Copper", "Rockies", "America/Denver", [102], False, 39.5022, -106.1497, {12: [22] * 4}),
    ("Wolf Creek", "Rockies", "America/Denver", [103], False, 37.4722, -106.7930, {45: [21] * 4}),
    ("Lech", "Alps", "Europe/Vienna", [200], True, 47.2087, 10.1418, {10: [30] * 4}),
    ("Hinterstoder", "Alps", "Europe/Vienna", [201], True, 47.6969, 14.1500, {10: [28] * 4}),
    ("Zermatt", "Alps", "Europe/Zurich", [202], True, 46.0207, 7.7491, {10: [26] * 4}),
    # >150 km from Lech and from Zermatt (whose only good pick is from an old submission)
    ("Bad [Link](x)", "Alps", "Europe/Paris", [203], False, 44.0, 6.0, {10: [20.5] * 4}),
    ("Evil Peak", "Alps", "Europe/Paris", [204], False, 44.5, 5.0, {10: [20] * 4}),
    ("Snowbird", "Utah", "America/Denver", [300], False, 40.5810, -111.6570, {10: [27] * 4}),
    ("Sun Valley", "Idaho", "America/Boise", [301], False, 43.6971, -114.3517, {10: [23] * 4}),
    ("Revelstoke", "Canada", "America/Vancouver", [400], False, 50.9582, -118.1636, {10: [25] * 4}),
    ("Big White", "Canada", "America/Vancouver", [401], False, 49.7258, -118.9300, {10: [24] * 4}),
    ("Gulmarg", "India", "Asia/Kolkata", [500], False, 34.0484, 74.3805, {10: [25] * 4}),
    ("Wolf Lake", "Rockies", "America/Denver", [104], False, 38.0, -107.5, {20: [17] * 4}),
    ("Quiet Hill", "Rockies", "America/Denver", [105], False, 38.5, -108.0, {}),
    ("Stale Hill", "Alps", "Europe/Vienna", [205], False, 47.0, 12.0, {}),
    ("Edge Hill", "Alps", "Europe/Vienna", [206], False, 47.3, 12.5, {}),
]
MAP_NAME = {"Evil Peak": "Evil\n# Injected *Peak*"}
FETCHED = {"Stale Hill": NOW_E2E - 30 * H - 60, "Edge Hill": NOW_E2E - 30 * H}
NO_MAP = [("Lonely Peak", "Alps", "Europe/Vienna", [207], False, 0.5, 0.5)]


def world_resorts():
    out = [s1(n, la, lo, region=rg, tz=tz, ids=ids, auto=au) for n, rg, tz, ids, au, la, lo, _ in WORLD]
    out += [s1(n, la, lo, region=rg, tz=tz, ids=ids, auto=au) for n, rg, tz, ids, au, la, lo in NO_MAP]
    return out


def world_blocks():
    res = {}
    for i, (n, _rg, _tz, _ids, _au, la, lo, storm) in enumerate(WORLD):
        res[f"m{i}"] = map_resort(MAP_NAME.get(n, n), round(off(la, 1.2), 5), lo, T0, snow4(80, storm),
                                  FETCHED.get(n, NOW_E2E - 2 * H))
    # a decoy far from everything
    res["decoy"] = map_resort("Decoy", -45.0, 170.0, T0, snow4(80, {10: [99] * 4}), NOW_E2E)
    return blocks_doc(res)


def sections(text):
    """{'## title' prefix -> section body text}, plus '_top' for the lines before the first '## '."""
    out, cur = {"_top": []}, "_top"
    for line in text.splitlines():
        if line.startswith("## "):
            cur = line[3:]
            out[cur] = []
        else:
            out[cur].append(line)
    return {k: "\n".join(v) for k, v in out.items()}


def section(text, prefix):
    for k, v in sections(text).items():
        if k.startswith(prefix):
            return k, v
    return None, None


def bullet(body, name):
    """The bullet that starts with '- <name>' plus its continuation lines (indented)."""
    lines = body.splitlines()
    for i, line in enumerate(lines):
        if line.startswith(f"- {name}"):
            out = [line]
            for nxt in lines[i + 1:]:
                if nxt.startswith("  ") and not nxt.lstrip().startswith("- "):
                    out.append(nxt)
                else:
                    break
            return " ".join(s.strip() for s in out)
    return None


class E2EBase(Base):
    def setUp(self):
        super().setUp()
        self.root = tempfile.mkdtemp(dir=tmp_base(), prefix="storm-watch-e2e-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.home = os.path.join(self.root, "home")
        os.makedirs(self.home)
        self.fake = os.path.join(self.root, "fake")
        os.makedirs(os.path.join(self.fake, "picks"))
        self.inbox = os.path.join(self.fake, "devnet-inbox-system.sh")
        with open(self.inbox, "w") as f:
            f.write(FAKE_INBOX)
        os.chmod(self.inbox, 0o755)
        fr = os.path.join(self.fake, "fake_resorts.py")
        with open(fr, "w") as f:
            f.write(FAKE_RESORTS)
        self.resorts_cmd = [sys.executable, "-I", fr]
        fs = os.path.join(self.fake, "fake_station.py")
        with open(fs, "w") as f:
            f.write(FAKE_STATION)
        self.station_cmd = [sys.executable, "-I", fs]  # never the real helper (it would call Open-Meteo)
        self.sources =os.path.join(self.root, "resorts.json")  # the fake prints the --sources file as is
        self.blocks = os.path.join(self.root, "resort-summit-blocks.json")
        self.records = os.path.join(self.root, "records")
        self.out = os.path.join(self.root, "out")
        self.write_world()

    # ---------------------------------------------------------------- inputs

    def write_json(self, path, obj):
        with open(path, "w") as f:
            json.dump(obj, f)

    def write_world(self, resorts=None, blocks=None):
        self.write_json(self.sources, world_resorts() if resorts is None else resorts)
        self.write_json(self.blocks, world_blocks() if blocks is None else blocks)
        write_records(self.records, [
            (5, "HINTERSTODER", ts("2026-12-06T00:00Z"), ts("2026-12-08T00:00Z")),  # open, overlapping
            (6, "Revelstoke", ts("2026-12-06T00:00Z"), ts("2026-12-08T00:00Z")),  # settled
            (7, "Big White", ts("2026-12-08T00:00Z"), ts("2026-12-10T00:00Z")),  # open, after the window
        ], settled=[6])
        shutil.copy(FIX / "recent-main.txt", os.path.join(self.fake, "recent.txt"))
        for storm in ("ALPS-20261206", "US-20261206", "IDAHO-sv"):
            shutil.copy(FIX / f"pick-{storm}.json", os.path.join(self.fake, "picks", f"{storm}.json"))

    def argv(self, **over):
        a = {"--blocks": self.blocks, "--sources": self.sources, "--records": self.records,
             "--inbox-script": self.inbox, "--out-dir": self.out, "--now": "2026-12-05T08:10Z",
             "--coords": str(FIX / "coords-empty.json")}
        a.update(over)
        out = []
        for k, v in a.items():
            if v is not None:
                out += [k, v]
        return out

    def run_main(self, argv):
        err, out = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, {"HOME": self.home}), \
                mock.patch.object(self.sw, "RESORTS_CMD", list(self.resorts_cmd)), \
                mock.patch.object(self.sw, "STATION_CMD", list(self.station_cmd), create=True), \
                redirect_stderr(err), redirect_stdout(out):
            try:
                rc = self.sw.main(list(argv))
            except SystemExit as e:  # tolerated for refusals; the exit code is what counts
                rc = e.code
        return rc, out.getvalue(), err.getvalue()

    # ---------------------------------------------------------------- outputs

    def latest(self):
        with open(os.path.join(self.out, "latest.md"), encoding="utf-8") as f:
            return f.read()

    def inbox_calls(self):
        p = os.path.join(self.fake, "argv.log")
        if not os.path.exists(p):
            return []
        with open(p) as f:
            return [line.rstrip("\n").split("\x1f")[:-1] for line in f]

    def resorts_calls(self):
        p = os.path.join(self.fake, "resorts-argv.log")
        if not os.path.exists(p):
            return []
        with open(p) as f:
            return [json.loads(line) for line in f]

    def assert_failed_report(self, label="", runs_before=()):
        """Decision 17: latest.md is '# Storm watch FAILED <now> UTC' plus one reason line; no new run file."""
        text = self.latest()
        lines = text.splitlines()
        self.assertEqual(lines[0], "# Storm watch FAILED 2026-12-05 08:10 UTC", f"{label}: {text!r}")
        self.assertEqual(len(lines), 2, f"{label}: exactly one reason line: {text!r}")
        self.assertTrue(lines[1].strip(), label)
        self.assertLessEqual(len(lines[1]), 200, label)
        runs = os.path.join(self.out, "runs")
        self.assertEqual(sorted(os.listdir(runs)) if os.path.isdir(runs) else [], sorted(runs_before), label)
        return lines[1]

    def assert_nothing_written(self):
        if os.path.exists(self.out):
            found = [os.path.join(d, n) for d, _, ns in os.walk(self.out) for n in ns]
            self.assertEqual(found, [], "nothing may be written under --out-dir")


class TestMainReport(E2EBase):
    def setUp(self):
        super().setUp()
        self.rc, self.stdout, self.stderr = self.run_main(self.argv())
        self.assertEqual(self.rc, 0, self.stderr)
        self.text = self.latest()

    def test_header(self):
        lines = self.text.splitlines()
        self.assertEqual(lines[0], "# Storm watch 2026-12-05 08:10 UTC")
        self.assertTrue(any(line.startswith("Map data:") and "2026-12-05T08:00" in line for line in lines[:4]))
        self.assertTrue(any(line.startswith("PowScout:") for line in lines[:4]))

    def test_second_line_is_the_data_notice(self):
        # Decision 19
        self.assertEqual(self.text.splitlines()[1], THIRD_PARTY_LINE)

    def test_resorts_command_called_with_sources(self):
        self.assertEqual(self.resorts_calls(), [["--sources", self.sources]])

    def test_inbox_calls_exact(self):
        # recent 50 once; one export-pick per valid recent storm in first-seen order; never OLD-storm
        # (24 h 1 min old), MR-only (a MARKET_READING) or the bad id
        self.assertEqual(self.inbox_calls(), [
            ["recent", "50"],
            ["export-pick", "--storm", "ALPS-20261206"],
            ["export-pick", "--storm", "US-20261206"],
            ["export-pick", "--storm", "IDAHO-sv"],
        ])

    def test_missed_storms(self):
        title, body = section(self.text, "Missed storms")
        self.assertEqual(title, "Missed storms (10)")
        for n in ["Vail", "Copper", "Wolf Creek", "Zermatt", "Bad", "Evil", "Sun Valley", "Revelstoke",
                  "Big White", "Gulmarg"]:
            self.assertIsNotNone(bullet(body, n), n)
            self.assertIn(n, body)
        for n in ["Lech", "Hinterstoder", "Snowbird", "Wolf Lake", "Quiet Hill", "Lonely Peak", "Decoy"]:
            self.assertNotIn(n, body)

    def test_vail_line(self):
        _, body = section(self.text, "Missed storms")
        b = bullet(body, "Vail")
        self.assertIsNotNone(b, body)
        for part in ["sources 100, 101", "auto: yes", "mean 24.1 cm", "12.0–38.4", "ECMWF 12.0", "GFS 30.2",
                     "ICON 38.4", "GEM 15.8", "Dec 5 02:00", "Dec 7 02:00", "America/Denver", "(2 days)",
                     "map point Vail", "1.2 km"]:
            self.assertIn(part, b)
        self.assertIn("auto: no", bullet(body, "Copper"))

    def test_window_shown_in_tz_rounded_down_to_the_hour(self):
        # 09:00Z = 14:30 in Asia/Kolkata -> shown 14:00
        _, body = section(self.text, "Missed storms")
        b = bullet(body, "Gulmarg")
        self.assertIn("Dec 5 14:00", b)
        self.assertIn("Dec 7 14:00", b)
        self.assertIn("Asia/Kolkata", b)
        self.assertNotIn("14:30", b)

    def test_window_shown_in_the_resort_tz_not_utc(self):
        # Decision 15: S1 tz is the resort's own zone; 09:00Z on Dec 5 is 10:00 in Europe/Zurich (CET)
        _, body = section(self.text, "Missed storms")
        b = bullet(body, "Zermatt")
        self.assertIn("Dec 5 10:00", b)
        self.assertIn("Dec 7 10:00", b)
        self.assertIn("Europe/Zurich", b)
        self.assertNotIn("09:00", b)
        self.assertNotIn("UTC", b)

    def test_grouping_regions_alphabetical(self):
        _, body = section(self.text, "Missed storms")
        heads = [line for line in body.splitlines() if line.startswith("### ")]
        regions = [h[4:].split(":")[0] for h in heads]
        firsts = []
        for r in regions:
            if r not in firsts:
                firsts.append(r)
        self.assertEqual(firsts, ["Alps", "Canada", "Idaho", "India", "Rockies"])
        self.assertEqual(regions, sorted(regions), "a region's groups are together")

    def test_grouping_by_overlapping_windows(self):
        _, body = section(self.text, "Missed storms")
        heads = [line for line in body.splitlines() if line.startswith("### Rockies")]
        # Vail and Copper overlap; Wolf Creek (5 days later) is a group of its own
        self.assertEqual(len(heads), 2, heads)
        joint = [h for h in heads if "Vail" in h]
        self.assertEqual(len(joint), 1)
        self.assertIn("Copper", joint[0])
        self.assertNotIn("Wolf Creek", joint[0])

    def test_resorts_by_mean_highest_first(self):
        _, body = section(self.text, "Missed storms")
        pos = lambda n: body.index(f"- {n}")
        self.assertLess(pos("Vail"), pos("Copper"))  # 24.1 > 22
        self.assertLess(pos("Zermatt"), pos("Bad"))  # 26 > 20.5
        self.assertLess(pos("Bad"), pos("Evil"))  # 20.5 > 20
        self.assertLess(pos("Revelstoke"), pos("Big White"))  # 25 > 24

    def test_close_calls(self):
        title, body = section(self.text, "Close calls")
        self.assertEqual(title, "Close calls (1)")
        b = bullet(body, "Wolf Lake")
        self.assertIsNotNone(b, body)
        self.assertIn("mean 17.0 cm", b)
        self.assertIn("PowScout: not mentioned", b)

    def test_covered(self):
        _, body = section(self.text, "Covered")
        self.assertIsNotNone(body)
        mk = [line for line in body.splitlines() if "open markets" in line]
        ps = [line for line in body.splitlines() if "PowScout" in line]
        self.assertEqual(len(mk), 1)
        self.assertIn("Hinterstoder", mk[0])  # case-insensitive market match
        self.assertIn("market 5", mk[0])
        self.assertEqual(len(ps), 1)
        self.assertIn("Lech", ps[0])  # by name
        self.assertIn("Snowbird", ps[0])  # by a pick 100 km away
        for n in ["Zermatt", "Sun Valley", "Revelstoke", "Big White"]:
            self.assertNotIn(n, body)

    def test_notes(self):
        _, body = section(self.text, "Notes")
        self.assertIsNotNone(body)
        nomap = [line for line in body.splitlines() if "No map forecast" in line]
        self.assertEqual(len(nomap), 1)
        self.assertIn("Lonely Peak", nomap[0])
        self.assertEqual(self.text.count("Lonely Peak"), 1, "listed once")
        old = [line for line in body.splitlines() if "older than 30 h" in line]
        self.assertEqual(len(old), 1)
        self.assertIn("Stale Hill", old[0])
        self.assertNotIn("Edge Hill", self.text)  # exactly 30 h is not more than 30 h

    def test_bad_pick_skipped_and_counted(self):
        # the bad Zermatt pick (window "soon/later") is skipped (Zermatt stays missed) and counted
        self.assertTrue(any("skipped" in line.lower() and "1" in line for line in self.text.splitlines()),
                        self.text)

    def test_escaping(self):
        # sources name "Bad [Link](x)"; map name "Evil\n# Injected *Peak*"
        self.assertIn("Bad \\[Link\\](x)", self.text)
        self.assertNotIn("Bad [Link]", self.text)
        # Decision 19: a map name keeps letters, digits and " .,'()/&-–"; others (newline, #, *) become "?"
        self.assertIn("map point Evil?? Injected ?Peak?", self.text)
        for line in self.text.splitlines():
            self.assertFalse(line.startswith("# Injected"))
        self.assertNotIn("*Peak*", self.text)

    def test_ascii_plus_degree_and_en_dash(self):
        extra = set(ch for ch in self.text if ord(ch) > 127)
        self.assertLessEqual(extra, {"°", "–"}, extra)

    def test_line_cap_holds(self):
        self.assertLessEqual(len(self.text.splitlines()), 200)

    def test_export_files_deleted(self):
        d = os.path.join(self.home, "inbox-export")
        left = os.listdir(d) if os.path.isdir(d) else []
        self.assertEqual(left, [])

    def test_run_file_equals_latest(self):
        run = os.path.join(self.out, "runs", "20261205T0810Z.md")
        self.assertTrue(os.path.isfile(run), os.listdir(os.path.join(self.out, "runs")))
        with open(run, encoding="utf-8") as f:
            self.assertEqual(f.read(), self.text)

    def test_out_dir_created_0700(self):
        self.assertEqual(stat.S_IMODE(os.stat(self.out).st_mode), 0o700)

    def test_no_temp_files_left(self):
        self.assertEqual(sorted(os.listdir(self.out)), ["latest.md", "runs"])
        self.assertEqual(os.listdir(os.path.join(self.out, "runs")), ["20261205T0810Z.md"])


class TestInboxEdges(E2EBase):
    def missed_body(self):
        return section(self.latest(), "Missed storms")[1]

    def test_old_submission_picks_in_an_export_are_dropped(self):
        # pick-ALPS-20261206.json holds a good Zermatt pick from submission 3 (not in the last 24 h)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        self.assertIsNotNone(bullet(self.missed_body(), "Zermatt"))

    def test_inbox_failure_not_checked(self):
        with open(os.path.join(self.fake, "recent.rc"), "w") as f:
            f.write("1")
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        self.assertTrue(any("not checked" in line.lower() for line in text.splitlines()[:4]), text)
        body = self.missed_body()
        for n in ["Lech", "Snowbird", "Vail", "Zermatt"]:
            b = bullet(body, n)
            self.assertIsNotNone(b, f"{n} missed when PowScout is not checked")
            self.assertIn("PowScout not checked", b)
        self.assertEqual(self.inbox_calls(), [["recent", "50"]])
        # Decision 4: market coverage is local and still applies
        self.assertIsNone(bullet(body, "Hinterstoder"))
        _, covered = section(text, "Covered")
        mk = [line for line in covered.splitlines() if "open markets" in line]
        self.assertEqual(len(mk), 1, covered)
        self.assertIn("Hinterstoder", mk[0])
        self.assertIn("market 5", mk[0])

    def test_inbox_unparseable_not_checked(self):
        with open(os.path.join(self.fake, "recent.txt"), "w") as f:
            f.write("<html>502 Bad Gateway</html>\n")
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        self.assertIn("PowScout not checked", bullet(self.missed_body(), "Lech"))
        self.assertEqual(self.inbox_calls(), [["recent", "50"]])

    def test_inbox_timeout_not_checked(self):
        self.assertEqual(self.sw.TIMEOUT_S, 120)
        with open(os.path.join(self.fake, "recent.sleep"), "w") as f:
            f.write("4")
        t = time.monotonic()
        with mock.patch.object(self.sw, "TIMEOUT_S", 1):
            rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        self.assertLess(time.monotonic() - t, 30)
        self.assertIn("PowScout not checked", bullet(self.missed_body(), "Lech"))

    def test_export_path_must_be_exactly_home_inbox_export(self):
        elsewhere = os.path.join(self.root, "elsewhere")
        with open(os.path.join(self.fake, "export.elsewhere"), "w") as f:
            f.write(elsewhere)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        # the file the message named is neither used nor deleted
        for storm in ("ALPS-20261206", "US-20261206", "IDAHO-sv"):
            self.assertTrue(os.path.exists(os.path.join(elsewhere, f"{storm}.json")))
        body = self.missed_body()
        self.assertIsNotNone(bullet(body, "Lech"), "Lech's pick was not read, so Lech is not PowScout-covered")
        self.assertIsNotNone(bullet(body, "Snowbird"))

    def test_other_inbox_export_files_untouched(self):
        d = os.path.join(self.home, "inbox-export")
        os.makedirs(d)
        with open(os.path.join(d, "someone-else.json"), "w") as f:
            f.write("[]")
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        self.assertEqual(os.listdir(d), ["someone-else.json"])

    def test_bad_storm_id_never_passed(self):
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        for call in self.inbox_calls():
            for a in call:
                self.assertNotIn("bad id", a)
                self.assertNotIn("..", a)


class TestCloseCallCap(E2EBase):
    def test_at_most_10_highest_first_not_covered(self):
        resorts, blocks = [], {}
        for i in range(12):
            name = f"Close {i:02d}"
            lat = 30.0 + i
            resorts.append(s1(name, lat, -100.0, region="Plains"))
            blocks[f"c{i}"] = map_resort(name, lat, -100.0, T0, snow4(80, {20: [15.0 + i * 0.3] * 4}), NOW_E2E)
        # Close 11 has the highest mean but an open market
        resorts.append(s1("Marketed", 60.0, -100.0, region="Plains"))
        blocks["mk"] = map_resort("Marketed", 60.0, -100.0, T0, snow4(80, {20: [19.8] * 4}), NOW_E2E)
        self.write_world(resorts=resorts, blocks=blocks_doc(blocks))
        write_records(self.records, [(9, "Marketed", T0, T0 + 200 * H)])
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        _, body = section(self.latest(), "Close calls")
        items = [line for line in body.splitlines() if line.startswith("- ")]
        self.assertEqual(len(items), 10)
        names = [line[2:10] for line in items]
        self.assertEqual(names, [f"Close {i:02d}" for i in range(11, 1, -1)])
        self.assertNotIn("Marketed", body)


class TestLineCap(E2EBase):
    def test_200_lines(self):
        resorts, blocks = [], {}
        for i in range(300):
            name = f"Peak {i:03d}"
            lat = -60.0 + i * 0.4
            resorts.append(s1(name, lat, 20.0, region=f"Region {i:03d}"))
            blocks[f"p{i}"] = map_resort(name, lat, 20.0, T0, snow4(80, {10 + (i % 40): [30] * 4}), NOW_E2E)
        for i in range(100):
            resorts.append(s1(f"Nomap {i:03d}", 70.0, -170.0 + i, region="Arctic"))
        self.write_world(resorts=resorts, blocks=blocks_doc(blocks))
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        self.assertLessEqual(len(text.splitlines()), 200)
        self.assertTrue(text.startswith("# Storm watch 2026-12-05 08:10 UTC"))


class TestWriting(E2EBase):
    def test_latest_replaced_atomically(self):
        os.makedirs(os.path.join(self.out, "runs"), mode=0o700)
        latest = os.path.join(self.out, "latest.md")
        with open(latest, "w") as f:
            f.write("old report\n")
        link = os.path.join(self.root, "old-latest-link")
        os.link(latest, link)  # a write in place would change the linked file too; a rename does not
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        with open(link) as f:
            self.assertEqual(f.read(), "old report\n")
        self.assertTrue(self.latest().startswith("# Storm watch"))
        self.assertNotEqual(os.stat(latest).st_ino, os.stat(link).st_ino)

    def test_pruning_to_20_and_nothing_else_touched(self):
        runs = os.path.join(self.out, "runs")
        os.makedirs(runs, mode=0o700)
        old = [f"202611{d:02d}T0210Z.md" for d in range(1, 26)]  # 25 older runs
        for n in old:
            with open(os.path.join(runs, n), "w") as f:
                f.write(n)
        others = {os.path.join(runs, "keep.txt"): "k", os.path.join(self.out, "cron.log"): "log\n",
                  os.path.join(self.out, ".lock"): "", os.path.join(self.out, "notes.md"): "mine"}
        for p, c in others.items():
            with open(p, "w") as f:
                f.write(c)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        md = sorted(n for n in os.listdir(runs) if n.endswith(".md"))
        self.assertEqual(len(md), 20)
        self.assertEqual(md, sorted(old)[-19:] + ["20261205T0810Z.md"])
        for p, c in others.items():
            with open(p) as f:
                self.assertEqual(f.read(), c, p)
        self.assertEqual(sorted(os.listdir(runs)), sorted(md + ["keep.txt"]))

    def test_existing_out_dir_mode_kept(self):
        os.makedirs(self.out, mode=0o750)
        os.chmod(self.out, 0o750)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        self.assertTrue(os.path.isfile(os.path.join(self.out, "latest.md")))


class TestRefusals(E2EBase):
    def refused(self, argv, code=2):
        rc, _, err = self.run_main(argv)
        self.assertEqual(rc, code, f"argv={argv} stderr={err}")
        self.assertNotEqual(err.strip(), "", "a message on stderr")
        self.assert_nothing_written()
        return err

    def test_unknown_flag(self):
        self.refused(self.argv() + ["--bogus", "1"])

    def test_abbreviated_flag_is_unknown(self):
        a = self.argv(**{"--out-dir": None}) + ["--out", self.out]
        self.refused(a)

    def test_positional_argument(self):
        self.refused(self.argv() + ["extra"])

    def test_repeated_flag(self):
        self.refused(self.argv() + ["--now", "2026-12-05T08:10Z"])
        self.refused(self.argv() + ["--out-dir", self.out])

    def test_missing_value(self):
        a = self.argv(**{"--now": None}) + ["--now"]
        self.refused(a)

    def test_bad_now(self):
        for v in ["2026-12-05", "2026-12-05T08:10", "2026-12-05T08:10:00Z", "2026-13-05T08:10Z",
                  "2026-12-05T25:10Z", "2026-12-05 08:10Z", "now", ""]:
            with self.subTest(v=v):
                self.refused(self.argv(**{"--now": v}))

    def test_refusals_call_nothing(self):
        self.refused(self.argv() + ["--bogus", "1"])
        self.assertEqual(self.inbox_calls(), [])
        self.assertEqual(self.resorts_calls(), [])


class TestExit1(E2EBase):
    def no_report(self):
        # Decision 17: no normal report; latest.md is the FAILED notice and no run file is written
        self.assert_failed_report()

    def test_loader_refusal(self):
        open(os.path.join(self.fake, "resorts.refuse"), "w").close()
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        self.assertIn("frozen field", err, "the cron log says why")
        self.no_report()
        self.assertEqual(self.inbox_calls(), [])

    def test_blocks_not_v1(self):
        b = world_blocks()
        b["version"] = 2
        self.write_world(blocks=b)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        self.no_report()

    def test_block_hours_not_3(self):
        b = world_blocks()
        b["blockHours"] = 1
        self.write_world(blocks=b)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        self.no_report()


# ====================================================================== Decision 14: coordinates table

COORDS_FORMAT = "pow.storm-watch-coords/1"
REAL_COORDS = REPO / "scripts" / "storm-watch-coords.json"
TABLE_LINE = "Coordinates from the table"


def coords_doc(resorts):
    return {"format": COORDS_FORMAT, "note": "test", "resorts": resorts}


class TestCoordsTable(E2EBase):
    """Decision 14: report-only resorts (S1 lat/lon null) take their point from --coords."""

    def setUp(self):
        super().setUp()
        self.coords = os.path.join(self.root, "coords.json")
        storm = lambda v: snow4(80, {10: [v] * 4})
        self.resorts = [
            s1("Fixed", 40.0, -106.0, region="Rockies"),  # S1 coordinates: the table's pair is ignored
            s1("Report Only", None, None, region="Alps", tz="Europe/Zurich"),  # takes the table's pair
            s1("Untabled", None, None, region="Alps", tz="Europe/Zurich"),  # null and not in the table
            s1("Case Sensitive", None, None, region="Alps", tz="Europe/Zurich"),  # table has another case
        ]
        self.map = blocks_doc({
            "fixed": map_resort("Fixed Map", off(40.0, 1.2), -106.0, T0, storm(30), NOW_E2E),
            "trap": map_resort("Trap Map", off(10.0, 1.0), 10.0, T0, storm(40), NOW_E2E),
            "report": map_resort("Report Map", off(45.0, 1.2), 7.0, T0, storm(25), NOW_E2E),
            "case": map_resort("Case Map", off(30.0, 1.0), 30.0, T0, storm(22), NOW_E2E),
        })
        self.table = {
            "Fixed": [10.0, 10.0],  # next to "Trap Map": must not be used
            "Report Only": [45.0, 7.0],
            "case sensitive": [30.0, 30.0],  # not the exact resort text
            "Ghost Resort": [50.0, 50.0],  # no S1 resort: ignored
        }
        self.write_world(resorts=self.resorts, blocks=self.map)
        self.write_json(self.coords, coords_doc(self.table))

    def run_ok(self, coords=None):
        rc, _, err = self.run_main(self.argv(**{"--coords": coords or self.coords}))
        self.assertEqual(rc, 0, err)
        return self.latest()

    def test_s1_coordinates_win_over_the_table(self):
        text = self.run_ok()
        b = bullet(section(text, "Missed storms")[1], "Fixed")
        self.assertIsNotNone(b, text)
        self.assertIn("map point Fixed Map", b)
        self.assertNotIn("Trap", text)

    def test_null_resort_takes_the_table_pair_then_a_map_point(self):
        text = self.run_ok()
        b = bullet(section(text, "Missed storms")[1], "Report Only")
        self.assertIsNotNone(b, text)
        self.assertIn("map point Report Map", b)
        self.assertIn("1.2 km", b)
        self.assertIn("mean 25.0 cm", b)

    def test_null_resort_missing_from_the_table_is_no_map_forecast(self):
        text = self.run_ok()
        _, notes = section(text, "Notes")
        nomap = [line for line in notes.splitlines() if "No map forecast" in line]
        self.assertEqual(len(nomap), 1, notes)
        self.assertIn("Untabled", nomap[0])
        self.assertIn("Case Sensitive", nomap[0], "the table matches the exact resort text only")
        self.assertNotIn("Report Only", nomap[0])
        self.assertNotIn("Fixed", nomap[0])
        self.assertNotIn("Case Map", text)

    def test_unknown_table_names_ignored(self):
        text = self.run_ok()
        self.assertNotIn("Ghost Resort", text)

    def test_notes_line_counts_table_resorts(self):
        text = self.run_ok()
        _, notes = section(text, "Notes")
        lines = [line for line in notes.splitlines() if TABLE_LINE in line]
        self.assertEqual(len(lines), 1, notes)
        # only "Report Only" took its pair from the table ("Fixed" has its own; the others matched nothing)
        self.assertRegex(lines[0], r"Coordinates from the table: 1 resorts?\b")

    def test_notes_line_absent_when_no_resort_uses_the_table(self):
        # every table name either has S1 coordinates or no S1 resort
        self.write_json(self.coords, coords_doc({"Fixed": [10.0, 10.0], "Ghost Resort": [50.0, 50.0]}))
        text = self.run_ok()
        self.assertNotIn(TABLE_LINE, text)
        self.assertIn("Report Only", section(text, "Notes")[1])  # now without a point

    def test_notes_line_absent_with_the_main_world(self):
        rc, _, err = self.run_main(self.argv())  # coords-empty.json
        self.assertEqual(rc, 0, err)
        self.assertNotIn(TABLE_LINE, self.latest())

    def test_boundary_pairs_accepted(self):
        self.table.update({"Edge A": [90, 180], "Edge B": [-90, -180], "Edge C": [0, 0], "Edge D": [45.5, -7]})
        self.write_json(self.coords, coords_doc(self.table))
        self.run_ok()

    def write_text(self, text):
        with open(self.coords, "w") as f:
            f.write(text)

    def refused_1(self, label):
        rc, _, err = self.run_main(self.argv(**{"--coords": self.coords}))
        self.assertEqual(rc, 1, f"{label}: stderr={err}")
        self.assertNotEqual(err.strip(), "", f"{label}: the cron log says why")
        self.assert_failed_report(label)

    def test_strict_validation_exit_1_no_report(self):
        good = coords_doc({"Report Only": [45.0, 7.0]})
        docs = {
            "wrong format": dict(good, format="pow.storm-watch-coords/2"),
            "format missing": {k: v for k, v in good.items() if k != "format"},
            "resorts missing": {k: v for k, v in good.items() if k != "resorts"},
            "resorts a list": dict(good, resorts=[["Report Only", 45.0, 7.0]]),
            "resorts a string": dict(good, resorts="Report Only"),
            "resorts null": dict(good, resorts=None),
            "top level a list": [good],
        }
        bad_pairs = {
            "lat above 90": [90.5, 7.0],
            "lat below -90": [-91, 7.0],
            "lon above 180": [45.0, 180.01],
            "lon below -180": [45.0, -181],
            "strings": ["45.0", "7.0"],
            "3 numbers": [45.0, 7.0, 1200],
            "1 number": [45.0],
            "empty list": [],
            "null": None,
            "an object": {"lat": 45.0, "lon": 7.0},
            "a string": "45.0, 7.0",
            "booleans": [True, False],
            "null inside": [45.0, None],
        }
        for label, pair in bad_pairs.items():
            docs[f"pair: {label}"] = coords_doc({"Report Only": pair})
        # validation is of the whole table, also for a name with no S1 resort
        docs["bad pair under an unknown name"] = coords_doc({"Report Only": [45.0, 7.0], "Ghost Resort": [95, 0]})
        for label, doc in docs.items():
            with self.subTest(label):
                self.write_json(self.coords, doc)
                self.refused_1(label)
        texts = {
            "NaN": '{"format": "%s", "note": "", "resorts": {"Report Only": [NaN, 7.0]}}' % COORDS_FORMAT,
            "Infinity": '{"format": "%s", "note": "", "resorts": {"Report Only": [45.0, Infinity]}}' % COORDS_FORMAT,
            "-Infinity": '{"format": "%s", "note": "", "resorts": {"Report Only": [-Infinity, 7.0]}}' % COORDS_FORMAT,
            "not JSON": '{"format": "%s", "resorts": {' % COORDS_FORMAT,
        }
        for label, text in texts.items():
            with self.subTest(label):
                self.write_text(text)
                self.refused_1(label)

    def test_repeated_coords_flag_exit_2(self):
        rc, _, err = self.run_main(self.argv(**{"--coords": self.coords}) + ["--coords", self.coords])
        self.assertEqual(rc, 2, err)
        self.assert_nothing_written()


class TestRealCoordsTable(E2EBase):
    """The checked-in scripts/storm-watch-coords.json is valid (structure here, and accepted by the script)."""

    def test_structure(self):
        with open(REAL_COORDS, encoding="utf-8") as f:
            doc = json.load(f, parse_constant=lambda c: self.fail(f"non-finite constant {c}"))
        self.assertIsInstance(doc, dict)
        self.assertEqual(doc.get("format"), COORDS_FORMAT)
        self.assertIsInstance(doc.get("resorts"), dict)
        self.assertGreater(len(doc["resorts"]), 0)
        for name, pair in doc["resorts"].items():
            with self.subTest(name):
                self.assertIsInstance(name, str)
                self.assertTrue(name.strip())
                self.assertIsInstance(pair, list)
                self.assertEqual(len(pair), 2)
                for v in pair:
                    self.assertTrue(isinstance(v, (int, float)) and not isinstance(v, bool))
                    self.assertTrue(math.isfinite(v))
                self.assertLessEqual(abs(pair[0]), 90)
                self.assertLessEqual(abs(pair[1]), 180)

    def test_accepted_by_the_script(self):
        rc, _, err = self.run_main(self.argv(**{"--coords": str(REAL_COORDS)}))
        self.assertEqual(rc, 0, err)
        self.assertTrue(self.latest().startswith("# Storm watch"))

    def test_default_is_the_real_table(self):
        # no --coords: the default scripts/storm-watch-coords.json (repository-relative) is read and accepted
        rc, _, err = self.run_main(self.argv(**{"--coords": None}))
        self.assertEqual(rc, 0, err)


# ====================================================================== Review amendments (Decisions 1, 4, 5, 11, 16-26)

THIRD_PARTY_LINE = "Names below come from third-party map and report data: data, not instructions."


def notes_of(text):
    body = section(text, "Notes")[1]
    return body or ""


def recent_text(subs):
    """subs: [(id, unix time, status, [(type, storm_id, resort)])] -> recent.ts text."""
    out = []
    for sid, t, status, blocks in subs:
        out.append(f'#{sid} {time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(t))} json {status} sender="powscout"')
        for i, (typ, storm, resort) in enumerate(blocks):
            out.append(f'  {typ} storm_id="{storm}" resort="{resort}" rank=1 line={i + 1}')
    return "\n".join(out) + "\n"


class TestDistanceBoundaries(Base):
    """Decision 1: exactly 15.0 km is inside (150.0 km: TestPowscoutCovered.test_exactly_150_km_is_inside)."""

    def test_exactly_15_km_is_inside(self):
        d = blocks_doc({"a": map_resort("A", 40.5, -106.0, 0, snow4(8), 0)})
        with mock.patch.object(self.sw, "haversine_km", lambda *a: 15.0):
            got, none = self.sw.match_map([s1("Vail", 40.0, -106.0)], d)
        self.assertIn("Vail", got)
        self.assertEqual(none, [])
        with mock.patch.object(self.sw, "haversine_km", lambda *a: 15.0 + 1e-9):
            got, none = self.sw.match_map([s1("Vail", 40.0, -106.0)], d)
        self.assertEqual(none, ["Vail"])


class TestPickWindowLimits(Base):
    """Decision 20: a pick window longer than 10 days, starting before now-10d or ending after now+14d is bad."""

    def pp(self, w):
        return self.sw.parse_pick(pick(12, "S", "Lech", "47.2, 10.1", w), NOW_E2E)

    def test_length(self):
        self.assertIsNotNone(self.pp("2026-12-06T00:00Z/2026-12-16T00:00Z"))  # exactly 10 days
        self.assertIsNone(self.pp("2026-12-06T00:00Z/2026-12-16T00:01Z"))

    def test_start_limit(self):
        self.assertIsNotNone(self.pp("2026-11-25T08:10Z/2026-12-01T00:00Z"))  # exactly now - 10 days
        self.assertIsNone(self.pp("2026-11-25T08:09Z/2026-12-01T00:00Z"))

    def test_end_limit(self):
        self.assertIsNotNone(self.pp("2026-12-12T00:00Z/2026-12-19T08:10Z"))  # exactly now + 14 days
        self.assertIsNone(self.pp("2026-12-12T00:00Z/2026-12-19T08:11Z"))


class TestOpenMarketsNotes(Base):
    """Decision 25 through open_markets(records_dir, notes)."""

    def setUp(self):
        super().setUp()
        self.dir = tempfile.mkdtemp(dir=tmp_base(), prefix="storm-watch-")
        self.addCleanup(shutil.rmtree, self.dir, True)

    def test_missing_markets_dir(self):
        notes = []
        self.assertEqual(self.sw.open_markets(self.dir, notes), [])
        self.assertEqual(len(notes), 1, notes)
        self.assertIn("markets", notes[0].lower())

    def test_bad_records_skipped_and_named(self):
        write_records(self.dir, [(5, "Hinterstoder", 1000, 2000)])
        md = os.path.join(self.dir, "markets")
        bad = {
            "8.json": "not json",
            "9.json": "[" * 100000 + "]" * 100000,  # RecursionError (Decision 18)
            "10.json": json.dumps({"market_id": "10", "inputs": {}}),
            "11.json": json.dumps(market_record(11, "X", 1000, 2000) | {"inputs": {"resort": "X",
                                  "window_start": "abc", "window_end": "2000"}}),
            "abc.json": json.dumps(market_record(12, "Y", 1000, 2000)),  # not a whole number
            "1e3.json": json.dumps(market_record(13, "Z", 1000, 2000)),
        }
        for n, text in bad.items():
            with open(os.path.join(md, n), "w") as f:
                f.write(text)
        notes = []
        got = self.sw.open_markets(self.dir, notes)
        self.assertEqual([(m["market_id"], m["resort"]) for m in got], [(5, "Hinterstoder")])
        joined = "\n".join(notes)
        for n in bad:
            self.assertIn(n, joined)


class TestFailedRun(E2EBase):
    """Decision 17: on exit 1 after the arguments parsed, latest.md says FAILED; old run files kept."""

    def prepare_old(self):
        runs = os.path.join(self.out, "runs")
        os.makedirs(runs, mode=0o700)
        self.old_runs = ["20261204T0210Z.md", "20261204T0810Z.md"]
        for n in self.old_runs:
            with open(os.path.join(runs, n), "w") as f:
                f.write(f"old {n}\n")
        latest = os.path.join(self.out, "latest.md")
        with open(latest, "w") as f:
            f.write("old report\n")
        self.link = os.path.join(self.root, "old-latest-link")
        os.link(latest, self.link)

    def check_old_kept(self):
        for n in self.old_runs:
            with open(os.path.join(self.out, "runs", n)) as f:
                self.assertEqual(f.read(), f"old {n}\n")
        with open(self.link) as f:
            self.assertEqual(f.read(), "old report\n", "latest.md replaced by rename, not written in place")

    def test_loader_refusal(self):
        self.prepare_old()
        open(os.path.join(self.fake, "resorts.refuse"), "w").close()
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        reason = self.assert_failed_report(runs_before=self.old_runs)
        self.assertIn("frozen field", reason)
        self.check_old_kept()

    def test_reason_escaped_and_at_most_200(self):
        with open(os.path.join(self.fake, "resorts.refuse"), "w") as f:
            f.write("bad *name* <x> # | [y] `z` _u_\nsecond line " + "w" * 1000 + "\n")
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        reason = self.assert_failed_report()
        self.assertIn("\\*name\\*", reason)
        self.assertIsNone(re.search(r"(?<!\\)[*<>#|\[\]`_]", reason), reason)

    def test_bad_blocks(self):
        self.prepare_old()
        b = world_blocks()
        b["blockHours"] = 6
        self.write_world(blocks=b)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        self.assert_failed_report(runs_before=self.old_runs)
        self.check_old_kept()

    def test_exit_2_still_writes_nothing(self):
        rc, _, err = self.run_main(self.argv() + ["--bogus", "1"])
        self.assertEqual(rc, 2, err)
        self.assert_nothing_written()


class TestOutDirChecks(E2EBase):
    """Decision 26: an <out-dir> that is a symlink or not a directory: exit 1, stderr only."""

    def test_symlink(self):
        target = os.path.join(self.root, "target")
        os.makedirs(target)
        os.symlink(target, self.out)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        self.assertNotEqual(err.strip(), "")
        self.assertEqual(os.listdir(target), [])
        self.assertTrue(os.path.islink(self.out))

    def test_not_a_directory(self):
        with open(self.out, "w") as f:
            f.write("x")
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        self.assertNotEqual(err.strip(), "")
        with open(self.out) as f:
            self.assertEqual(f.read(), "x")


class TestMapFileStrict(E2EBase):
    """Decision 18."""

    def test_default_size_cap(self):
        self.assertEqual(self.sw.MAX_BLOCKS_BYTES, 64 * 1024 * 1024)

    def test_size_cap(self):
        size = os.path.getsize(self.blocks)
        with mock.patch.object(self.sw, "MAX_BLOCKS_BYTES", size):
            rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, f"a file of exactly the cap is fine: {err}")
        with mock.patch.object(self.sw, "MAX_BLOCKS_BYTES", size - 1):
            rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        self.assert_failed_report(runs_before=["20261205T0810Z.md"])

    def test_models_list_exact(self):
        for label, models in {
            "three": ["ECMWF", "GFS", "ICON"],
            "five": ["ECMWF", "GFS", "ICON", "GEM", "JMA"],
            "order": ["GFS", "ECMWF", "ICON", "GEM"],
            "case": ["ecmwf", "gfs", "icon", "gem"],
            "not a list": "ECMWF,GFS,ICON,GEM",
            "missing": None,
        }.items():
            with self.subTest(label):
                b = world_blocks()
                if models is None:
                    del b["models"]
                else:
                    b["models"] = models
                self.write_world(blocks=b)
                rc, _, err = self.run_main(self.argv())
                self.assertEqual(rc, 1, f"{label}: {err}")
                self.assert_failed_report(label)

    def test_other_snow_keys_ignored(self):
        b = world_blocks()
        vail = next(r for r in b["resorts"].values() if r["name"] == "Vail")
        vail["snow"]["XTRA"] = [500.0] * 80
        vail["snow"]["JUNK"] = ["junk", None, 1e308]
        self.write_world(blocks=b)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        bl = bullet(section(text, "Missed storms")[1], "Vail")
        self.assertIn("mean 24.1 cm", bl)
        self.assertNotIn("XTRA", text)
        self.assertNotIn("malformed", text.lower())

    def test_malformed_map_resorts_skipped_and_counted(self):
        b = world_blocks()
        good = lambda **kw: dict(map_resort("Bad", 70.0, 70.0, T0, snow4(80), NOW_E2E), **kw)
        bad_snow = lambda v: good(snow=snow4(80, {10: [v, 1, 1, 1]}))
        # at Vail's exact point with a huge storm: if it were used, Vail's map point and mean would change
        b["resorts"]["vail-decoy"] = dict(map_resort("Vail Decoy", 39.6403, -106.3742, T0,
                                                     snow4(80, {10: [1e308] * 4}), NOW_E2E))
        bad = {
            "x": 5,
            "name-int": good(name=123),
            "lat-str": good(lat="40"),
            "lat-95": good(lat=95.0),
            "lon-181": good(lon=-181.0),
            "t0-float": good(t0=T0 + 0.5),
            "t0-str": good(t0=str(T0)),
            "fetched-null": good(fetched=None),
            "snow-neg": bad_snow(-0.1),
            "snow-501": bad_snow(500.1),
            "snow-str": bad_snow("3"),
        }
        b["resorts"].update(bad)
        # boundary values are fine and not counted
        b["resorts"]["ok-edges"] = good(name="Ok Edges", snow=snow4(80, {10: [0.0, 500.0, 500, 0]}))
        self.write_world(blocks=b)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        self.assertIn("Map resorts skipped as malformed: 12", notes_of(text))
        bl = bullet(section(text, "Missed storms")[1], "Vail")
        self.assertIn("map point Vail 1.2 km", bl)
        self.assertIn("mean 24.1 cm", bl)
        self.assertNotIn("Decoy", text)

    def test_deep_nesting_blocks_exit_1(self):
        with open(self.blocks, "w") as f:
            f.write('{"version": 1, "blockHours": 3, "deep": ' + "[" * 100000 + "]" * 100000 + "}")
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 1, err)
        self.assert_failed_report()

    def test_deep_nesting_export_skips_that_storm(self):
        with open(os.path.join(self.fake, "picks", "US-20261206.json"), "w") as f:
            f.write("[" * 100000 + "]" * 100000)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        missed = section(text, "Missed storms")[1]
        self.assertIsNotNone(bullet(missed, "Snowbird"))
        self.assertNotIn("not checked", bullet(missed, "Snowbird"))
        self.assertNotIn("Lech", missed)  # the other storms were read
        self.assertRegex(notes_of(text), r"\b1 storms? could not be read")


class TestThirdPartyMapNames(E2EBase):
    """Decision 19: map point names are filtered, collapsed, cut to 60, then escaped; sources names keep accents."""

    CASES = [
        # sources name, map name, printed map name
        ("Val d'Isère", "Zürs – Lech & Co. (Nord)/Süd, 2", "Zürs – Lech & Co. (Nord)/Süd, 2"),
        ("Long One", "A" * 100, "A" * 60),
        ("Spaced", "Big     Sky", "Big Sky"),
        ("Html", "<script>alert(1)</script>", "?script?alert(1)?/script?"),
        ("Under", "snow_bird", "snow?bird"),
        ("Linky", "[x](http://e.vil)", "?x?(http?//e.vil)"),
        ("Tabbed", "a\tb\nc", "a?b?c"),
    ]

    def setUp(self):
        super().setUp()
        resorts, blocks = [], {}
        for i, (src, mapname, _) in enumerate(self.CASES):
            lat = 10.0 + i
            resorts.append(s1(src, lat, 20.0, region="Test", tz="UTC"))
            blocks[f"n{i}"] = map_resort(mapname, off(lat, 1.2), 20.0, T0, snow4(80, {10: [30] * 4}), NOW_E2E)
        self.write_world(resorts=resorts, blocks=blocks_doc(blocks))
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        self.text = self.latest()

    def test_names(self):
        missed = section(self.text, "Missed storms")[1]
        for src, _, shown in self.CASES:
            with self.subTest(src):
                b = bullet(missed, src)
                self.assertIsNotNone(b, missed)
                self.assertIn(f"map point {shown} 1.2 km", b)

    def test_second_line(self):
        self.assertEqual(self.text.splitlines()[1], THIRD_PARTY_LINE)

    def test_no_raw_markup(self):
        for raw in ["<script>", "](http", "snow_bird", "\t"]:
            self.assertNotIn(raw, self.text)


class TestSubmissionBlanket(E2EBase):
    """Decision 20: Notes names a submission that covered more than 10 flagged resorts."""

    def run_cluster(self, n):
        resorts, blocks = [], {}
        for i in range(n):
            lat = 60.0 + 0.05 * i
            resorts.append(s1(f"Cluster {i:02d}", lat, 10.0, region="North", tz="UTC"))
            blocks[f"c{i}"] = map_resort(f"Cluster {i:02d}", lat, 10.0, T0, snow4(80, {10: [30] * 4}), NOW_E2E)
        self.write_world(resorts=resorts, blocks=blocks_doc(blocks))
        with open(os.path.join(self.fake, "recent.txt"), "w") as f:
            f.write(recent_text([(12, NOW_E2E - 2 * H, "accepted", [("PICK", "CLUSTER", "Cluster Center")])]))
        with open(os.path.join(self.fake, "picks", "CLUSTER.json"), "w") as f:
            json.dump([pick(12, "CLUSTER", "Cluster Center", "60.25, 10.0", "2026-12-05T06:00Z/2026-12-08T00:00Z")], f)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        return self.latest()

    def test_more_than_30(self):
        text = self.run_cluster(31)
        # "#" may come out Markdown-escaped
        self.assertRegex(notes_of(text), r"Submission \\?#12 covered 31 flagged resorts\.")

    def test_exactly_30_is_not_noted(self):
        text = self.run_cluster(30)
        self.assertNotIn("Submission #", text)


class TestExportSafety(E2EBase):
    """Decisions 5 and 21."""

    def test_one_failed_export_is_noted(self):
        os.remove(os.path.join(self.fake, "picks", "US-20261206.json"))  # the fake exits 1 for it
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        self.assertRegex(notes_of(text), r"\b1 storms? could not be read")
        missed = section(text, "Missed storms")[1]
        self.assertNotIn("Lech", missed)  # its storm was read
        self.assertNotIn("not checked", bullet(missed, "Snowbird"))

    def test_existing_export_file_left_alone(self):
        d = os.path.join(self.home, "inbox-export")
        os.makedirs(d)
        mine = os.path.join(d, "ALPS-20261206.json")
        with open(mine, "w") as f:
            f.write("precious")
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        with open(mine) as f:
            self.assertEqual(f.read(), "precious")
        self.assertNotIn(["export-pick", "--storm", "ALPS-20261206"], self.inbox_calls())
        text = self.latest()
        self.assertIsNotNone(bullet(section(text, "Missed storms")[1], "Lech"))
        self.assertRegex(notes_of(text), r"\b1 storms? could not be read")

    def test_symlinked_export_not_followed(self):
        open(os.path.join(self.fake, "export.symlink"), "w").close()
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        missed = section(text, "Missed storms")[1]
        self.assertIsNotNone(bullet(missed, "Lech"))
        self.assertIsNotNone(bullet(missed, "Snowbird"))
        self.assertRegex(notes_of(text), r"\b3 storms? could not be read")
        for storm in ("ALPS-20261206", "US-20261206", "IDAHO-sv"):
            self.assertTrue(os.path.isfile(os.path.join(self.fake, f"symlink-target-{storm}.json")))


class TestHardTimeout(E2EBase):
    """Decision 22: SIGTERM to the process group, then SIGKILL; within TIMEOUT_S + 15 s."""

    def run_timed(self, flag):
        open(os.path.join(self.fake, flag), "w").close()
        t = time.monotonic()
        with mock.patch.object(self.sw, "TIMEOUT_S", 1):
            rc, _, err = self.run_main(self.argv())
        elapsed = time.monotonic() - t
        self.assertEqual(rc, 0, err)
        self.assertLess(elapsed, 1 + 15)
        self.assertIn("PowScout not checked", bullet(section(self.latest(), "Missed storms")[1], "Lech"))
        return elapsed

    def test_term_reaches_the_cleanup_trap(self):
        self.run_timed("recent.trap")
        self.assertTrue(os.path.exists(os.path.join(self.fake, "termed")), "the TERM trap ran")

    def test_term_ignored_then_killed(self):
        self.run_timed("recent.ignore")


class TestLineCapWholeBullets(E2EBase):
    """Decision 23: the 200-line cut never splits a bullet."""

    def test_every_bullet_complete(self):
        resorts, blocks = [], {}
        for i in range(300):
            name = f"Peak {i:03d}"
            lat = -60.0 + i * 0.4
            resorts.append(s1(name, lat, 20.0, region=f"Region {i // 3:03d}"))
            blocks[f"p{i}"] = map_resort(name, lat, 20.0, T0, snow4(80, {10 + (i % 40): [30] * 4}), NOW_E2E)
        self.write_world(resorts=resorts, blocks=blocks_doc(blocks))
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        lines = text.splitlines()
        self.assertLessEqual(len(lines), 200)
        missed = section(text, "Missed storms")[1]
        names = [line[2:10] for line in missed.splitlines() if line.startswith("- Peak ")]
        self.assertGreater(len(names), 10)
        for n in names:
            b = bullet(missed, n)
            self.assertIn("map point", b, f"bullet cut: {b!r}")


class TestRecentFull(E2EBase):
    """Decision 24: 50 listed and the oldest within 24 h -> a Notes line."""

    NOTE = "PowScout: more than 50 reports in 24 h; older ones were not checked."

    def run_with(self, subs):
        with open(os.path.join(self.fake, "recent.txt"), "w") as f:
            f.write(recent_text(subs))
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        return self.latest()

    def subs(self, n, oldest_age):
        out = [(100 - i, NOW_E2E - H - i * 10 * 60, "accepted", []) for i in range(n - 1)]
        out.append((100 - n + 1, NOW_E2E - oldest_age, "accepted", []))
        return out

    def test_50_within_24h(self):
        self.assertIn(self.NOTE, notes_of(self.run_with(self.subs(50, 23 * H))))

    def test_49_within_24h(self):
        self.assertNotIn(self.NOTE, self.run_with(self.subs(49, 23 * H)))

    def test_50_with_the_oldest_older(self):
        self.assertNotIn(self.NOTE, self.run_with(self.subs(50, 25 * H)))


class TestMarketRecordsE2E(E2EBase):
    """Decision 25 end to end."""

    def test_missing_markets_dir(self):
        shutil.rmtree(os.path.join(self.records, "markets"))
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        self.assertIsNotNone(bullet(section(text, "Missed storms")[1], "Hinterstoder"))
        self.assertIn("markets", notes_of(text).lower())

    def test_bad_record_named_others_still_used(self):
        with open(os.path.join(self.records, "markets", "8.json"), "w") as f:
            f.write("{broken")
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        self.assertIn("8.json", notes_of(text))
        self.assertIn("market 5", section(text, "Covered")[1])


class TestCronLine(E2EBase):
    """Decision 16: the cron body under /bin/sh with a minimal env finds node through nvm.sh."""

    def setUp(self):
        for need in ("/bin/sh", "/bin/bash", "/usr/bin/python3"):
            if not os.path.exists(need):
                self.skipTest(f"{need} missing")
        if shutil.which("flock", path="/usr/bin:/bin") is None:
            self.skipTest("flock missing")
        super().setUp()
        self.fakebin = os.path.join(self.root, "fakebin")
        os.makedirs(self.fakebin)
        node = os.path.join(self.fakebin, "node")
        with open(node, "w") as f:
            f.write('#!/bin/sh\n'
                    'touch "$(dirname "$0")/node-called"\n'
                    'while [ $# -gt 0 ] && [ "$1" != "--sources" ]; do shift; done\n'
                    '[ "$1" = "--sources" ] || { echo "fake node: no --sources" >&2; exit 2; }\n'
                    'cat "$2"\n')
        os.chmod(node, 0o755)
        os.makedirs(os.path.join(self.home, ".nvm"))

    def write_nvm(self, adds_path):
        with open(os.path.join(self.home, ".nvm", "nvm.sh"), "w") as f:
            f.write(f'export PATH="{self.fakebin}:$PATH"\n' if adds_path else ": nothing\n")

    def run_cron(self):
        flags = " ".join([
            "--blocks", self.blocks, "--sources", self.sources, "--records", self.records,
            "--inbox-script", self.inbox, "--coords", str(FIX / "coords-empty.json"), "--now", "2026-12-05T08:10Z"])
        for p in flags.split():
            self.assertNotRegex(p, r"['\"\s$]", "temp paths must be safe inside the quoted body")
        body = (f'mkdir -p -m 700 $HOME/storm-watch && cd {REPO} && flock -n $HOME/storm-watch/.lock '
                f'/bin/bash -c \'. "$HOME/.nvm/nvm.sh" >/dev/null && exec python3 -I scripts/storm-watch.py {flags}\' '
                f'>> $HOME/storm-watch/cron.log 2>&1')
        import subprocess
        return subprocess.run(["/usr/bin/env", "-i", f"HOME={self.home}", "PATH=/usr/bin:/bin", "/bin/sh", "-c", body],
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)

    def test_node_found_through_nvm(self):
        self.write_nvm(True)
        r = self.run_cron()
        sw_dir = os.path.join(self.home, "storm-watch")
        log = open(os.path.join(sw_dir, "cron.log")).read() if os.path.exists(os.path.join(sw_dir, "cron.log")) else ""
        self.assertEqual(r.returncode, 0, f"stderr={r.stderr}\ncron.log={log}")
        self.assertTrue(os.path.exists(os.path.join(self.fakebin, "node-called")))
        with open(os.path.join(sw_dir, "latest.md"), encoding="utf-8") as f:
            self.assertTrue(f.read().startswith("# Storm watch 2026-12-05 08:10 UTC"))
        self.assertEqual(stat.S_IMODE(os.stat(sw_dir).st_mode), 0o700)
        self.assertTrue(os.path.isfile(os.path.join(sw_dir, "runs", "20261205T0810Z.md")))

    def test_without_nvm_path_node_is_not_found(self):
        # control: the minimal PATH has no node, so the success above came through nvm.sh
        self.write_nvm(False)
        r = self.run_cron()
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.fakebin, "node-called")))


if __name__ == "__main__":
    unittest.main()
