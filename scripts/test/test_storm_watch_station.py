"""Storm watch, station basis (docs/components/storm-watch.md, Decisions 31-39): tests for scripts/storm-watch.py,
written from the spec before the code.

Run from the repository root:
    python3 -I -m unittest discover -s scripts/test -p 'test_*.py'

Offline: the station helper is never the real node tool (it would call Open-Meteo). Every run goes through
test_storm_watch.E2EBase, which points STATION_CMD at FAKE_STATION; a test writes fake/station.json to choose what
the fake prints (see FAKE_STATION in test_storm_watch.py).

What these tests assume of scripts/storm-watch.py beyond the names the spec gives:
    STATION_CMD: list[str]      ["node", "<repo>/oracle/tools/storm-watch/station.ts"]; the script runs
                                STATION_CMD + ["--sources", <its --sources>, "--table",
                                "<repo>/oracle/tools/opening-odds/data/factors.json", "--now", "<unix s>"]
                                (in that order) once per run, through run_cmd.
    STATION_TIMEOUT_S = 180     run_cmd(args, timeout) takes the timeout as its second argument (positional or
                                keyword `timeout`).
    Report text (Decision 34): a station-judged bullet replaces the numbers after "<name> (...): " with
        station <judged mean> cm at <station>, <elevation_m> m (models <F_cm> cm, f <f, 2 decimals>, <band>,
        <T, U+2212 for minus, 1 decimal> °C; ECMWF <adj>, GFS <adj>, ICON <adj>, GEM <adj>) · summit [≈]<x> cm
    and keeps the rest of the line (the window, days, map point, PowScout part). A summit-judged bullet has
    "summit " in front of today's "mean ..." text; a fallback one "summit (station forecast unavailable) ".
    Notes lines are bullets ("- ..."), as today.
"""

import json
import os
import re
import time
import unittest
from pathlib import Path
from unittest import mock

from test_storm_watch import (
    E2EBase,
    H,
    MODELS,
    NOW_E2E,
    T0,
    blocks_doc,
    bullet,
    map_resort,
    off,
    recent_text,
    s1,
    section,
    snow4,
    ts,
    write_records,
)

REPO = Path(__file__).resolve().parent.parent.parent
FACTORS = str(REPO / "oracle" / "tools" / "opening-odds" / "data" / "factors.json")
HORIZON = 168 * H
STATION_FAILED = re.compile(r"^- Station forecasts unavailable \(.+\): judged on the summit\.$")
JUDGED = re.compile(r"^- Judged at the settlement station for (\d+) resorts?, on the summit for (\d+)\.$")
HIDDEN = "Summit storms not seen at the station: "
DROPPED = re.compile(r"Station windows dropped as malformed: (\d+)")


# ---------------------------------------------------------------- building helper output


def win(start, end, adj, models=None, days=None, F=None, expected=None, T=-2.0, band="cold", f=1.0512,
        region="Rockies-UT", note=None):
    """One station window of the helper's output (Decision 32). adj and models: [ECMWF, GFS, ICON, GEM] cm."""
    models = adj if models is None else models
    s, e = ts(start), ts(end)
    w = {"start": s, "end": e, "days": (e - s) // (24 * H) if days is None else days,
         "F_cm": round(sum(models) / 4, 1) if F is None else F,
         "expected_cm": round(sum(adj) / 4, 1) if expected is None else expected,
         "models_cm": dict(zip(MODELS, models)), "adj_models_cm": dict(zip(MODELS, adj)),
         "T_c": T, "band": band, "f": f, "region": region}
    if note is not None:
        w["region_note"] = note
    return w


def src(windows, station="Snowbird SNOTEL 766", key="nrcs-snotel:766:UT:SNTL", elev=2938):
    return {"station": station, "key": key, "elevation_m": elev, "windows": list(windows)}


HOOD_WIN = win("2026-12-06T16:00Z", "2026-12-09T16:00Z", [13.3, 32.7, 13.3, 0.4], models=[15.1, 37.0, 15.1, 0.6],
               F=16.9, expected=14.9, T=-0.5, band="mild", f=0.8889, region="PNW")
HOOD_SRC = src([HOOD_WIN], station="Mt Hood Test Site SNOTEL 651", key="nrcs-snotel:651:OR:SNTL", elev=1640)
HOOD_TEXT = ("station 14.9 cm at Mt Hood Test Site SNOTEL 651, 1640 m (models 16.9 cm, f 0.89, mild, −0.5 °C; "
             "ECMWF 13.3, GFS 32.7, ICON 13.3, GEM 0.4)")


def resort(name, lat, lon, ids, region="Rockies", tz="America/Denver", auto=False, summit=None, gaps=False,
           mapped=True):
    """A sources resort and its map point (1.2 km north) with summit snow {block: [4 values]}."""
    return {"name": name, "lat": lat, "lon": lon, "ids": list(ids), "region": region, "tz": tz, "auto": auto,
            "summit": summit or {}, "gaps": gaps, "mapped": mapped}


HOOD = resort("Mt. Hood", 45.33457, -121.71429, [435], region="Pacific NW", tz="America/Los_Angeles", auto=True,
              summit={20: [111] * 4})
PLAIN = resort("Plainhill", 36.0, -106.0, [704], summit={10: [22] * 4})


class StationBase(E2EBase):
    def put(self, resorts, sources=None, unavailable=None, markets=(), subs=(), picks=None, **cfg):
        """Writes the S1 resorts, the map, the fake helper's output, open markets and PowScout's inbox."""
        s1s, blocks = [], {}
        for i, r in enumerate(resorts):
            s1s.append(s1(r["name"], r["lat"], r["lon"], region=r["region"], tz=r["tz"], ids=r["ids"],
                          auto=r["auto"]))
            if r["mapped"]:
                snow = snow4(80, r["summit"])
                if r["gaps"]:
                    snow["GFS"] = [None] * 80
                    snow["ICON"] = [None] * 80
                blocks[f"m{i}"] = map_resort(r["name"], round(off(r["lat"], 1.2), 5), r["lon"], T0, snow,
                                             NOW_E2E - 2 * H)
        self.write_world(resorts=s1s, blocks=blocks_doc(blocks))
        # this world's own markets and PowScout reports (none unless a test adds them)
        for d in ("markets", "settlements"):
            for n in os.listdir(os.path.join(self.records, d)):
                os.remove(os.path.join(self.records, d, n))
        write_records(self.records, list(markets))
        with open(os.path.join(self.fake, "recent.txt"), "w") as f:
            f.write(recent_text(list(subs)) if subs else "")
        for storm, items in (picks or {}).items():
            self.write_json(os.path.join(self.fake, "picks", f"{storm}.json"), items)
        conf = dict(cfg)
        conf["sources"] = {str(k): v for k, v in (sources or {}).items()}
        conf["unavailable"] = {str(k): v for k, v in (unavailable or {}).items()}
        self.write_json(os.path.join(self.fake, "station.json"), conf)

    def station_conf(self, **cfg):
        """Replaces the fake helper's behaviour (keeps nothing of put's sources)."""
        self.write_json(os.path.join(self.fake, "station.json"), cfg)

    def run_ok(self, **patches):
        with mock.patch.multiple(self.sw, **patches) if patches else _null():
            rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        return self.latest()

    def station_calls(self):
        p = os.path.join(self.fake, "station-argv.log")
        if not os.path.exists(p):
            return []
        with open(p) as f:
            return [json.loads(line) for line in f]

    # ---------------------------------------------------------------- report parts

    def notes(self, text):
        return [ln for ln in (section(text, "Notes")[1] or "").splitlines() if ln.strip()]

    def missed(self, text):
        return section(text, "Missed storms")[1] or ""

    def close(self, text):
        return section(text, "Close calls")[1] or ""

    def covered(self, text):
        return section(text, "Covered")[1] or ""

    def assert_summit_for_all(self, text, label=""):
        """Every resort judged on the summit: Mt. Hood is a missed storm with its summit numbers."""
        b = bullet(self.missed(text), "Mt. Hood")
        self.assertIsNotNone(b, f"{label}: {text}")
        self.assertIn("summit mean 111.0 cm", b, label)
        self.assertNotIn("station 14.9", text, label)
        failed = [ln for ln in self.notes(text) if STATION_FAILED.match(ln)]
        self.assertEqual(len(failed), 1, f"{label}: {self.notes(text)}")


class _null:
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


# ====================================================================== the call


class TestStationCall(StationBase):
    def test_constants(self):
        self.assertEqual(self.sw.STATION_TIMEOUT_S, 180)
        self.assertEqual(self.sw.STATION_CMD,
                         ["node", os.path.join(str(REPO), "oracle", "tools", "storm-watch", "station.ts")])

    def test_called_once_with_sources_default_table_and_now(self):
        self.put([HOOD, PLAIN], sources={435: HOOD_SRC})
        self.run_ok()
        self.assertEqual(self.station_calls(),
                         [["--sources", self.sources, "--table", FACTORS, "--now", str(NOW_E2E)]])

    def test_through_run_cmd_with_its_own_timeout(self):
        self.put([HOOD, PLAIN], sources={435: HOOD_SRC})
        real = self.sw.run_cmd
        seen = []

        def spy(args, *a, **k):
            seen.append((list(args), a, k))
            return real(args, *a, **k)

        with mock.patch.object(self.sw, "run_cmd", spy):
            self.run_ok()
        station = [(a, k) for args, a, k in seen if args[:len(self.station_cmd)] == self.station_cmd]
        self.assertEqual(len(station), 1, seen)
        a, k = station[0]
        self.assertEqual(k.get("timeout", a[0] if a else None), 180)

    def test_no_new_flag(self):
        # Decision 32: no new storm-watch flag; --table is refused like any unknown flag
        rc, _, _ = self.run_main(self.argv() + ["--table", FACTORS])
        self.assertEqual(rc, 2)
        self.assert_nothing_written()


# ====================================================================== judging at the station


class TestStationWorld(StationBase):
    """One world with every case side by side (Decisions 33-35, 38)."""

    SNOWBASE = resort("Snowbase", 40.0, -111.0, [430], region="Utah")
    WARM = resort("Warmhill", 41.0, -111.0, [700], region="Utah")
    DOWN = resort("Downhill", 39.0, -106.0, [701], summit={10: [25] * 4})
    EMPTY = resort("Emptyhill", 38.0, -106.0, [702], summit={12: [26] * 4})
    HIDDEN = resort("Hiddenhill", 37.0, -106.0, [703], summit={10: [30] * 4})
    TWIN = resort("Twinhill", 35.0, -106.0, [705, 706])
    MARKETED = resort("Marketed", 34.0, -106.0, [708], summit={10: [25] * 4})
    PICKED = resort("Pickhill", 33.0, -106.0, [709], summit={10: [25] * 4})
    NOMAP = resort("Nomaphill", -10.0, 0.0, [710], region="Nowhere", mapped=False)
    GAP = resort("Gaphill", 32.0, -106.0, [711], gaps=True, summit={10: [40] * 4})

    def setUp(self):
        super().setUp()
        storm25 = win("2026-12-09T15:00Z", "2026-12-11T15:00Z", [25.0] * 4)
        self.put(
            [HOOD, self.SNOWBASE, self.WARM, self.DOWN, self.EMPTY, self.HIDDEN, PLAIN, self.TWIN, self.MARKETED,
             self.PICKED, self.NOMAP, self.GAP],
            sources={
                435: HOOD_SRC,
                430: src([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [24.0, 22.0, 26.0, 20.0],
                              models=[21.0, 19.0, 23.0, 17.0], F=20.0, expected=22.8)]),
                700: src([win("2026-12-07T15:00Z", "2026-12-09T15:00Z", [30.0] * 4, T=1.2, band="warm")],
                         station="Warm Flat SNOTEL 3"),
                702: src([]),
                703: src([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [5.0] * 4)], station="Hidden SNOTEL 4"),
                705: src([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [20.0, 20.0, 0.0, 0.0])],
                         station="Twin North SNOTEL 1"),
                706: src([win("2026-12-07T15:00Z", "2026-12-09T15:00Z", [19.0] * 4)], station="Twin South SNOTEL 2"),
                708: src([storm25], station="Market SNOTEL 8"),
                709: src([storm25], station="Pick SNOTEL 9"),
                710: src([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [21.0] * 4)], station="Far SNOTEL 10"),
                711: src([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [22.0] * 4)], station="Gap SNOTEL 11"),
            },
            unavailable={701: "deterministic request failed: status 500"},
            # an open market on the station window only (the summit window is Dec 5 09:00Z - Dec 7 09:00Z)
            markets=[(9, "Marketed", ts("2026-12-10T15:00Z"), ts("2026-12-11T15:00Z"))],
            # a pick on the station window only
            subs=[(21, NOW_E2E - 2 * H, "accepted", [("PICK", "ST-1", "Pickhill")])],
            picks={"ST-1": [{
                "submission_id": 21, "storm_id": "ST-1", "rank": 1, "resort": "Pickhill",
                "run_time_utc": "2026-12-05T06:00Z",
                "fields": {"resort_lat_lon": "33.0, -106.0",
                           "storm_window_utc": "2026-12-10T00:00Z/2026-12-11T00:00Z"}}]},
        )
        self.text = self.run_ok()

    def test_missed_and_close_sets(self):
        missed, close = self.missed(self.text), self.close(self.text)
        for n in ["Snowbase", "Downhill", "Emptyhill", "Plainhill", "Twinhill", "Nomaphill", "Gaphill"]:
            self.assertIsNotNone(bullet(missed, n), f"{n} missed:\n{self.text}")
        for n in ["Mt. Hood", "Warmhill"]:
            self.assertIsNotNone(bullet(close, n), f"{n} close call:\n{self.text}")
            self.assertIsNone(bullet(missed, n), n)
        for n in ["Hiddenhill", "Marketed", "Pickhill"]:
            self.assertIsNone(bullet(missed, n), n)
            self.assertIsNone(bullet(close, n), n)
        self.assertEqual(section(self.text, "Missed storms")[0], "Missed storms (7)")

    def test_station_basis_decides_mt_hood(self):
        # summit 111 cm is a storm; at the station the adjusted totals are a close call (mean 14.9, GFS >= 20)
        b = bullet(self.close(self.text), "Mt. Hood")
        self.assertIn(HOOD_TEXT, b)
        self.assertIn(" · summit", b)
        # the station window starts at 16:00Z, off the 3-hour grid: blocks inside cover 69 of 72 h
        self.assertRegex(b, r"summit ≈ ?111\.0 cm")
        self.assertIn("(3 days)", b)
        self.assertIn("PowScout: not mentioned", b)
        self.assertNotIn("summit mean", b)

    def test_station_storm_line(self):
        b = bullet(self.missed(self.text), "Snowbase")
        self.assertIn("Snowbase (sources 430; auto: no): station 23.0 cm at Snowbird SNOTEL 766, 2938 m "
                      "(models 20.0 cm, f 1.05, cold, −2.0 °C; ECMWF 24.0, GFS 22.0, ICON 26.0, GEM 20.0) "
                      "· summit 0.0 cm", b)
        self.assertNotIn("≈", b, "the window lies on the 3-hour grid")
        self.assertNotIn("22.8", b, "the first figure is the judged mean, not expected_cm")
        # the window is the station window, in the resort's tz
        for part in ["Dec 6 08:00", "Dec 8 08:00", "America/Denver", "(2 days)", "map point Snowbase", "1.2 km"]:
            self.assertIn(part, b)

    def test_warm_storm_is_a_close_call(self):
        b = bullet(self.close(self.text), "Warmhill")
        self.assertIn("warm at the station", b)
        self.assertIn("station 30.0 cm at Warm Flat SNOTEL 3", b)
        self.assertRegex(b, r"warm, \+?1\.2 °C;")

    def test_fallback_label_unavailable(self):
        b = bullet(self.missed(self.text), "Downhill")
        self.assertIn("summit (station forecast unavailable)", b)
        self.assertIn("mean 25.0 cm", b)
        self.assertNotIn("station 25", b)

    def test_fallback_label_no_window(self):
        b = bullet(self.missed(self.text), "Emptyhill")
        self.assertIn("summit (station forecast unavailable)", b)
        self.assertIn("mean 26.0 cm", b)

    def test_summit_only_resort(self):
        b = bullet(self.missed(self.text), "Plainhill")
        self.assertIn("Plainhill (sources 704; auto: no): summit mean 22.0 cm (22.0–22.0;", b)
        self.assertNotIn("station forecast unavailable", b)

    def test_storm_beats_a_higher_close_call_over_entries(self):
        # 705: storm by the 2-model rule (mean 10.0); 706: close call with mean 19.0
        b = bullet(self.missed(self.text), "Twinhill")
        self.assertIn("station 10.0 cm at Twin North SNOTEL 1", b)
        self.assertNotIn("Twin South", b)
        self.assertIn("(sources 705, 706;", b)

    def test_station_resort_without_a_map_point(self):
        b = bullet(self.missed(self.text), "Nomaphill")
        self.assertIn("station 21.0 cm at Far SNOTEL 10", b)
        self.assertIn("summit n/a", b)

    def test_summit_with_fewer_than_3_models_is_na(self):
        b = bullet(self.missed(self.text), "Gaphill")
        self.assertIn("station 22.0 cm at Gap SNOTEL 11", b)
        self.assertIn("summit n/a", b)

    def test_market_coverage_on_the_station_window(self):
        mk = [ln for ln in self.covered(self.text).splitlines() if "open markets" in ln]
        self.assertEqual(len(mk), 1)
        self.assertIn("Marketed (market 9)", mk[0])

    def test_powscout_coverage_on_the_station_window(self):
        ps = [ln for ln in self.covered(self.text).splitlines() if "By PowScout" in ln]
        self.assertEqual(len(ps), 1)
        self.assertIn("Pickhill", ps[0])

    def test_hidden_summit_storm_noted(self):
        # Decision 38: judged at the station, not listed anywhere, but a missed storm on the summit numbers
        lines = [ln for ln in self.notes(self.text) if HIDDEN in ln]
        self.assertEqual(len(lines), 1, self.notes(self.text))
        self.assertEqual(lines[0], f"- {HIDDEN}Hiddenhill.")
        self.assertEqual(self.text.count("Hiddenhill"), 1)

    def test_first_notes_line_counts(self):
        notes = self.notes(self.text)
        m = JUDGED.match(notes[0])
        self.assertIsNotNone(m, notes)
        # station: Hood, Snowbase, Warmhill, Hiddenhill, Twinhill, Marketed, Pickhill, Nomaphill, Gaphill
        # summit: Downhill (unavailable), Emptyhill (no window), Plainhill (no station entry)
        self.assertEqual((int(m.group(1)), int(m.group(2))), (9, 3))

    def test_no_station_failure_note(self):
        self.assertFalse(any(STATION_FAILED.match(ln) for ln in self.notes(self.text)))
        self.assertFalse(any(DROPPED.search(ln) for ln in self.notes(self.text)))

    def test_characters(self):
        extra = set(ch for ch in self.text if ord(ch) > 127)
        self.assertLessEqual(extra, {"°", "–", "·", "−", "≈"}, extra)

    def test_line_cap(self):
        self.assertLessEqual(len(self.text.splitlines()), 200)


class TestStationRules(StationBase):
    """Decision 33 at its edges, one resort at a time."""

    R = resort("Edgehill", 40.0, -111.0, [430], region="Utah")

    def judge(self, windows, ids=(430,), sources=None):
        r = dict(self.R, ids=list(ids))
        self.put([r], sources=sources or {430: src(windows)})
        text = self.run_ok()
        return text, bullet(self.missed(text), "Edgehill"), bullet(self.close(text), "Edgehill")

    def test_mean_20_0_is_a_storm(self):
        _, m, _ = self.judge([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [20.0] * 4)])
        self.assertIsNotNone(m)
        self.assertIn("station 20.0 cm", m)

    def test_mean_19_9_is_a_close_call(self):
        text, m, c = self.judge([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [19.9] * 4)])
        self.assertIsNone(m)
        self.assertIsNotNone(c, text)
        self.assertIn("station 19.9 cm", c)

    def test_exact_mean_not_the_rounded_one(self):
        # 19.9 x 3 + 20.1: exact mean 19.95 (printed 20.0) is under 20 and only one model is at 20: a close call
        text, m, c = self.judge([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [19.9, 19.9, 19.9, 20.1])])
        self.assertIsNone(m, text)
        self.assertIsNotNone(c, text)

    def test_two_models_at_20_with_mean_10(self):
        _, m, _ = self.judge([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [20.0, 20.0, 0.0, 0.0])])
        self.assertIsNotNone(m)

    def test_one_model_at_20_with_mean_10_is_close(self):
        text, m, c = self.judge([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [20.0, 19.9, 0.1, 0.0])])
        self.assertIsNone(m)
        self.assertIsNotNone(c, text)

    def test_below_the_line_is_not_listed(self):
        text, m, c = self.judge([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [9.9] * 4)])
        self.assertIsNone(m)
        self.assertIsNone(c)
        self.assertNotIn("Edgehill", text.replace(HIDDEN, ""), "no summit storm: not in the hidden note either")

    def test_judged_on_adjusted_totals_not_models(self):
        # raw models a storm (30 cm), adjusted totals not (12 cm)
        text, m, c = self.judge([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [12.0] * 4, models=[30.0] * 4)])
        self.assertIsNone(m)
        self.assertIsNone(c, text)

    def test_highest_mean_wins(self):
        _, m, _ = self.judge([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [21.0] * 4),
                              win("2026-12-08T15:00Z", "2026-12-10T15:00Z", [25.0] * 4)])
        self.assertIn("station 25.0 cm", m)
        self.assertIn("Dec 8 08:00", m)

    def test_tie_shorter_then_earlier(self):
        _, m, _ = self.judge([win("2026-12-06T15:00Z", "2026-12-09T15:00Z", [22.0] * 4),
                              win("2026-12-09T15:00Z", "2026-12-11T15:00Z", [22.0] * 4),
                              win("2026-12-07T15:00Z", "2026-12-09T15:00Z", [22.0] * 4)])
        self.assertIn("(2 days)", m)
        self.assertIn("Dec 7 08:00", m)

    def test_tie_lowest_source_id(self):
        w = win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [22.0] * 4)
        _, m, _ = self.judge([], ids=(721, 720), sources={721: src([w], station="Station B"),
                                                          720: src([w], station="Station A")})
        self.assertIn("at Station A,", m)

    def test_window_beyond_any_summit_block(self):
        # a late station window (ending 2026-12-11T15:00Z, inside now + 168 h; the summit storm grid has nothing
        # there) is shown as given, not moved onto a summit window
        _, m, _ = self.judge([win("2026-12-09T15:00Z", "2026-12-11T15:00Z", [21.0] * 4)])
        self.assertIn("Dec 9 08:00", m)
        self.assertIn("Dec 11 08:00", m)

    def test_region_note(self):
        _, m, _ = self.judge([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [21.0] * 4, region="none",
                                  note="the proxy nrcs-snotel:1:WA:SNTL of nwac:27 is not a station of the table")])
        self.assertIn("; region none: price would refuse (the proxy nrcs-snotel:1:WA:SNTL of nwac:27 is not a "
                      "station of the table)", m)

    def test_station_names_and_notes_escaped(self):
        w = win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [21.0] * 4, region="none", note="bad *note* [x]")
        text, m, _ = self.judge([], sources={430: src([w], station="Evil *Stn* [x](y) #1")})
        self.assertIn("Evil \\*Stn\\* \\[x\\](y) \\#1", m)
        self.assertIn("bad \\*note\\* \\[x\\]", m)
        self.assertNotIn("*Stn*", text)

    def test_long_station_name_cut_to_80(self):
        name = "S" * 120
        _, m, _ = self.judge([], sources={430: src([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [21.0] * 4)],
                                                   station=name)})
        self.assertIn("at " + "S" * 80 + ",", m)
        self.assertNotIn("S" * 81, m)


# ====================================================================== the helper fails


class TestHelperFailure(StationBase):
    """Decision 35: the run does not fail; every resort on the summit and one Notes line."""

    def setUp(self):
        super().setUp()
        self.put([HOOD, PLAIN], sources={435: HOOD_SRC})

    def failing(self, label, **cfg):
        self.station_conf(**cfg)
        text = self.run_ok()
        self.assert_summit_for_all(text, label)
        return text

    def test_control_the_good_output_judges_at_the_station(self):
        text = self.run_ok()
        self.assertIn(HOOD_TEXT, bullet(self.close(text), "Mt. Hood"))
        self.assertFalse(any(STATION_FAILED.match(ln) for ln in self.notes(text)))

    def test_exit_1(self):
        self.failing("exit 1", rc=1, raw="", stderr="sources.yaml: refused\n")

    def test_exit_2(self):
        self.failing("exit 2", rc=2, raw="")

    def test_nonzero_exit_with_good_json(self):
        self.failing("exit 1 with JSON", rc=1, sources={"435": HOOD_SRC})

    def test_not_json(self):
        self.failing("not JSON", raw="not json\n")

    def test_empty(self):
        self.failing("empty", raw="")

    def test_nan(self):
        good = json.dumps({"format": "pow.storm-watch-station/1", "now": NOW_E2E,
                           "sources": {"435": HOOD_SRC}, "unavailable": {}})
        self.failing("NaN", raw=good.replace('"f": 0.8889', '"f": NaN'))

    def test_deep_nesting(self):
        self.failing("deep", raw="[" * 100000 + "]" * 100000)

    def test_over_1_mib(self):
        self.failing("1 MiB", sources={"435": HOOD_SRC}, pad=1024 * 1024)

    def test_just_under_1_mib_is_fine(self):
        self.station_conf(sources={"435": HOOD_SRC}, pad=1024 * 1024 - 4096)
        text = self.run_ok()
        self.assertIn(HOOD_TEXT, text)

    def test_wrong_format(self):
        self.failing("format", sources={"435": HOOD_SRC}, override={"format": "pow.storm-watch-station/2"})

    def test_wrong_now(self):
        self.failing("now", sources={"435": HOOD_SRC}, override={"now": NOW_E2E + 60})

    def test_now_as_text(self):
        self.failing("now text", sources={"435": HOOD_SRC}, override={"now": str(NOW_E2E)})

    def test_not_an_object(self):
        self.failing("array", raw="[]\n")

    def test_missing_unavailable(self):
        self.failing("no unavailable", raw=json.dumps({"format": "pow.storm-watch-station/1", "now": NOW_E2E,
                                                        "sources": {"435": HOOD_SRC}}))

    def test_id_not_in_s1(self):
        self.failing("unknown id", sources={"435": HOOD_SRC, "999": HOOD_SRC})

    def test_unavailable_id_not_in_s1(self):
        self.failing("unknown unavailable id", sources={"435": HOOD_SRC}, unavailable={"998": "x"})

    def test_id_not_an_integer(self):
        self.failing("id text", sources={"435": HOOD_SRC, "4x5": HOOD_SRC})

    def test_id_with_spaces_or_sign(self):
        self.failing("id +435", sources={"+435": HOOD_SRC})

    def test_reason_not_text(self):
        self.failing("reason", sources={"435": HOOD_SRC}, unavailable={"704": 5})

    def test_station_not_text(self):
        bad = dict(HOOD_SRC, station=651)
        self.failing("station", sources={"435": bad})

    def test_key_not_text(self):
        bad = dict(HOOD_SRC, key=None)
        self.failing("key", sources={"435": bad})

    def test_windows_not_a_list(self):
        bad = dict(HOOD_SRC, windows={"0": HOOD_WIN})
        self.failing("windows", sources={"435": bad})

    def test_timeout(self):
        self.station_conf(sources={"435": HOOD_SRC}, sleep=30)
        t = time.monotonic()
        text = self.run_ok(STATION_TIMEOUT_S=1)
        self.assertLess(time.monotonic() - t, 1 + 15)
        self.assert_summit_for_all(text, "timeout")

    def test_command_missing(self):
        with mock.patch.object(self, "station_cmd", [os.path.join(self.root, "no-such-helper")]):
            text = self.run_ok()
        self.assert_summit_for_all(text, "missing command")

    def test_reason_line_escaped_and_short(self):
        self.station_conf(rc=1, raw="", stderr="*boom* [x] " + "y" * 400 + "\n")
        text = self.run_ok()
        line = [ln for ln in self.notes(text) if STATION_FAILED.match(ln)][0]
        self.assertNotIn("*boom*", line)
        self.assertLessEqual(len(line), 400)


class TestMalformedWindows(StationBase):
    """Decision 35: a bad window is dropped and counted; the rest is used."""

    GOOD = win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [21.0] * 4)

    def bad_windows(self):
        g = self.GOOD
        out = []

        def v(**kw):
            w = json.loads(json.dumps(g))
            for k, val in kw.items():
                w[k] = val
            out.append(w)

        def adj(model, val):
            w = json.loads(json.dumps(g))
            w["adj_models_cm"][model] = val
            out.append(w)

        adj("GFS", 500.1)  # over 500
        adj("GFS", -0.1)  # negative
        adj("GFS", 21.05)  # two decimals
        adj("GFS", "21.0")  # text
        adj("GFS", True)  # bool
        w = json.loads(json.dumps(g))
        del w["adj_models_cm"]["GEM"]  # a model missing
        out.append(w)
        w = json.loads(json.dumps(g))
        del w["models_cm"]["ICON"]
        out.append(w)
        v(expected_cm=600.0)
        v(F_cm=-1.0)
        v(f=0)  # f > 0
        v(f=-0.5)
        v(days=1)
        v(days=5)
        v(end=g["start"])  # start < end
        v(start=g["end"] + 3600)
        v(end=NOW_E2E + HORIZON + 3600)  # after now + 168 h
        v(band="hot")
        v(T_c="cold")
        v(start=float(g["start"]) + 0.5)
        # Decision 40 (f)
        v(start=NOW_E2E, end=NOW_E2E + 48 * H)  # start > now
        v(start=NOW_E2E - 3600, end=NOW_E2E - 3600 + 48 * H)
        v(days=3)  # 48 h is under 3 x 20 h
        v(end=g["start"] + 53 * H)  # 53 h is over 2 x 26 h
        v(end=g["start"] + 39 * H)  # 39 h is under 2 x 20 h
        v(f=10)  # f < 10
        v(f=12.5)
        v(T_c=-60.1)
        v(T_c=50.1)
        return out

    def test_dropped_and_counted_the_good_one_used(self):
        bad = self.bad_windows()
        self.put([HOOD, PLAIN, resort("Okhill", 40.0, -111.0, [430], region="Utah")],
                 sources={430: src(bad + [self.GOOD]), 435: HOOD_SRC})
        text = self.run_ok()
        counts = [int(m.group(1)) for ln in self.notes(text) for m in [DROPPED.search(ln)] if m]
        self.assertEqual(counts, [len(bad)], self.notes(text))
        self.assertIn("station 21.0 cm", bullet(self.missed(text), "Okhill"))
        self.assertIn(HOOD_TEXT, text)
        self.assertFalse(any(STATION_FAILED.match(ln) for ln in self.notes(text)))

    def test_band_null_and_t_null_are_fine(self):
        w = win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [21.0] * 4, T=None, band=None)
        self.put([resort("Okhill", 40.0, -111.0, [430], region="Utah")], sources={430: src([w])})
        text = self.run_ok()
        self.assertIn("station 21.0 cm", bullet(self.missed(text), "Okhill"))
        self.assertFalse(any(DROPPED.search(ln) for ln in self.notes(text)))

    def test_all_windows_dropped_falls_back_to_the_summit(self):
        bad = self.bad_windows()[:2]
        self.put([resort("Okhill", 40.0, -111.0, [430], region="Utah", summit={10: [27] * 4})],
                 sources={430: src(bad)})
        text = self.run_ok()
        b = bullet(self.missed(text), "Okhill")
        self.assertIn("summit (station forecast unavailable)", b)
        self.assertIn("mean 27.0 cm", b)
        self.assertTrue(any("dropped as malformed: 2" in ln for ln in self.notes(text)))


# ====================================================================== Decision 38


class TestHiddenNote(StationBase):
    def test_at_most_10_names(self):
        rs, srcs = [], {}
        for i in range(12):
            rs.append(resort(f"Hide {i:02d}", 30.0 + i, -100.0, [800 + i], summit={10: [30] * 4}))
            srcs[800 + i] = src([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [1.0] * 4)])
        self.put(rs, sources=srcs)
        text = self.run_ok()
        lines = [ln for ln in self.notes(text) if HIDDEN in ln]
        self.assertEqual(len(lines), 1)
        names = re.findall(r"Hide \d\d", lines[0])
        self.assertEqual(len(names), 10)
        self.assertIn("(+2 more)", lines[0])

    def test_absent_when_nothing_is_hidden(self):
        self.put([HOOD, PLAIN], sources={435: HOOD_SRC})
        text = self.run_ok()
        self.assertFalse(any(HIDDEN in ln for ln in self.notes(text)), "Mt. Hood is listed as a close call")

    def test_summit_storm_covered_by_a_market_is_not_hidden(self):
        r = resort("Coveredhill", 40.0, -111.0, [430], region="Utah", summit={10: [30] * 4})
        self.put([r], sources={430: src([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [1.0] * 4)])},
                 markets=[(3, "Coveredhill", ts("2026-12-05T00:00Z"), ts("2026-12-08T00:00Z"))])
        text = self.run_ok()
        self.assertFalse(any(HIDDEN in ln for ln in self.notes(text)), "would not have been a missed storm")

    def test_summit_close_call_is_not_hidden(self):
        r = resort("Closehill", 40.0, -111.0, [430], region="Utah", summit={10: [17] * 4})
        self.put([r], sources={430: src([win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [1.0] * 4)])})
        text = self.run_ok()
        self.assertNotIn("Closehill", text, "only summit storms are mentioned")


# ====================================================================== the main world, all on the summit


class TestMainWorldOnTheSummit(StationBase):
    """The default fake lists no station entries: the old report with the summit label (Decision 34)."""

    def setUp(self):
        super().setUp()
        self.text = self.run_ok()

    def test_summit_label_on_storm_lines(self):
        b = bullet(self.missed(self.text), "Vail")
        self.assertIn("Vail (sources 100, 101; auto: yes): summit mean 24.1 cm (12.0–38.4;", b)
        self.assertNotIn("station forecast unavailable", b)

    def test_summit_label_on_close_calls(self):
        b = bullet(self.close(self.text), "Wolf Lake")
        self.assertIn("Wolf Lake (Rockies): summit mean 17.0 cm", b)

    def test_first_notes_line(self):
        m = JUDGED.match(self.notes(self.text)[0])
        self.assertIsNotNone(m, self.notes(self.text))
        self.assertEqual(m.group(1), "0")

    def test_helper_called_once(self):
        self.assertEqual(len(self.station_calls()), 1)

    def test_no_failure_or_hidden_note(self):
        notes = self.notes(self.text)
        self.assertFalse(any(STATION_FAILED.match(ln) or HIDDEN in ln for ln in notes), notes)


# ====================================================================== Decision 40


class TestScriptBytes(unittest.TestCase):
    def test_no_carriage_return(self):
        # Decision 40 (a): LF line endings
        data = (REPO / "scripts" / "storm-watch.py").read_bytes()
        self.assertNotIn(b"\r", data)


class TestDecision40(StationBase):
    OK = resort("Okhill", 40.0, -111.0, [430], region="Utah")

    def test_window_check_edges_accepted(self):
        # (f) the edges that are inside: 20 h and 26 h per day, f just under 10, T at -60 and +50
        ws = [win("2026-12-06T15:00Z", "2026-12-08T07:00Z", [21.0] * 4, days=2, T=-60.0),  # 40 h
              win("2026-12-06T15:00Z", "2026-12-08T19:00Z", [21.0] * 4, days=2, T=50.0, band="warm"),  # 52 h
              win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [22.0] * 4, f=9.9999)]
        self.put([self.OK], sources={430: src(ws)})
        text = self.run_ok()
        self.assertFalse(any(DROPPED.search(ln) for ln in self.notes(text)), self.notes(text))
        self.assertIn("station 22.0 cm", bullet(self.missed(text), "Okhill"))

    def test_elevation_out_of_range_not_used(self):
        # (f) 0 <= elevation_m < 9000: the source is not used at the station (dropped or a helper failure)
        for elev in (9000, -1):
            bad = dict(HOOD_SRC, elevation_m=elev)
            self.put([HOOD, PLAIN], sources={435: bad})
            rc, _, err = self.run_main(self.argv())
            self.assertEqual(rc, 0, err)
            text = self.latest()
            self.assertNotIn("FAILED", text.splitlines()[0])
            self.assertNotIn("station 14.9", text, elev)

    def test_elevation_edges_accepted(self):
        for elev in (0, 8999):
            self.put([HOOD, PLAIN], sources={435: dict(HOOD_SRC, elevation_m=elev)})
            text = self.run_ok()
            self.assertIn("station 14.9 cm at Mt Hood Test Site SNOTEL 651", text, elev)

    def test_huge_integer_is_a_helper_failure_not_a_failed_run(self):
        # (f) a 400-digit integer: an OverflowError while checking is a helper failure (summit + Notes), exit 0
        good = json.dumps({"format": "pow.storm-watch-station/1", "now": NOW_E2E,
                           "sources": {"435": HOOD_SRC}, "unavailable": {}})
        raw = good.replace('"F_cm": 16.9', '"F_cm": ' + "9" * 400)
        self.assertNotEqual(raw, good)
        self.put([HOOD, PLAIN])
        self.station_conf(raw=raw)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        text = self.latest()
        self.assertNotIn("FAILED", text.splitlines()[0])
        self.assert_summit_for_all(text, "400 digits")
        line = [ln for ln in self.notes(text) if STATION_FAILED.match(ln)][0]
        self.assertTrue(line.startswith("- Station forecasts unavailable (the helper output failed its checks"),
                        line)

    def test_huge_integer_as_a_window_start(self):
        good = json.dumps({"format": "pow.storm-watch-station/1", "now": NOW_E2E,
                           "sources": {"435": HOOD_SRC}, "unavailable": {}})
        raw = good.replace(f'"start": {HOOD_WIN["start"]}', '"start": ' + "9" * 400)
        self.assertNotEqual(raw, good)
        self.put([HOOD, PLAIN])
        self.station_conf(raw=raw)
        rc, _, err = self.run_main(self.argv())
        self.assertEqual(rc, 0, err)
        self.assertNotIn("FAILED", self.latest().splitlines()[0])
        self.assertNotIn("station 14.9", self.latest())

    def test_oserror_without_strerror_prints_its_text(self):
        # (f) an OSError with strerror None: its str() is the reason
        self.put([HOOD, PLAIN], sources={435: HOOD_SRC})
        real = self.sw.run_cmd

        def spy(args, *a, **k):
            if list(args[:len(self.station_cmd)]) == self.station_cmd:
                raise OSError("custom helper boom")
            return real(args, *a, **k)

        with mock.patch.object(self.sw, "run_cmd", spy):
            text = self.run_ok()
        self.assert_summit_for_all(text, "OSError")
        line = [ln for ln in self.notes(text) if STATION_FAILED.match(ln)][0]
        self.assertIn("custom helper boom", line)
        self.assertNotIn("None", line)

    def test_warm_close_call_anyway_says_warm(self):
        # (e) mean 16 is a close call on its own; its warm band is still said
        w = win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [16.0] * 4, T=0.8, band="warm")
        self.put([self.OK], sources={430: src([w])})
        text = self.run_ok()
        b = bullet(self.close(text), "Okhill")
        self.assertIsNotNone(b, text)
        self.assertIn("warm at the station", b)
        self.assertEqual(text.count("warm at the station"), 1)

    def test_mild_close_call_does_not_say_warm(self):
        w = win("2026-12-06T15:00Z", "2026-12-08T15:00Z", [16.0] * 4, T=-0.5, band="mild")
        self.put([self.OK], sources={430: src([w])})
        text = self.run_ok()
        self.assertNotIn("warm at the station", text)

    def test_unavailable_reasons_note(self):
        # (c) one Notes line with the count and the first id and reason
        reason = "deterministic request failed: status 500 (Open-Meteo error: *x* [y])"
        self.put([HOOD, PLAIN, resort("Downhill", 39.0, -106.0, [701, 799], summit={10: [25] * 4})],
                 sources={435: HOOD_SRC}, unavailable={701: reason, 799: "time budget"})
        text = self.run_ok()
        lines = [ln for ln in self.notes(text) if ln.startswith("- Station forecasts unavailable for ")]
        self.assertEqual(len(lines), 1, self.notes(text))
        self.assertEqual(lines[0], "- Station forecasts unavailable for 2 sources (first: 701: "
                         "deterministic request failed: status 500 (Open-Meteo error: \\*x\\* \\[y\\])).")

    def test_unavailable_reason_cut_to_80(self):
        reason = "r" * 70 + "*" * 20
        self.put([PLAIN, resort("Downhill", 39.0, -106.0, [701], summit={10: [25] * 4})],
                 unavailable={701: reason})
        text = self.run_ok()
        lines = [ln for ln in self.notes(text) if ln.startswith("- Station forecasts unavailable for ")]
        self.assertEqual(len(lines), 1, self.notes(text))
        m = re.fullmatch(r"- Station forecasts unavailable for 1 sources? \(first: 701: (.*)\)\.", lines[0])
        self.assertIsNotNone(m, lines[0])
        self.assertEqual(m.group(1), "r" * 70 + "\\*" * 5)

    def test_no_unavailable_note_when_none(self):
        self.put([HOOD, PLAIN], sources={435: HOOD_SRC})
        text = self.run_ok()
        self.assertFalse(any(ln.startswith("- Station forecasts unavailable for ") for ln in self.notes(text)))


if __name__ == "__main__":
    unittest.main()
