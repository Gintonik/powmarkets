"""Tests for scripts/hero-loop.py (the home page's storm loop, 2026-12-05).

Run from the repository root (offline: no browser, no network, no Pillow needed, never /srv):
    python3 -I -m unittest discover -s scripts/test -p 'test_*.py'
"""
import importlib.util
import json
import os
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("hero_loop", os.path.join(HERE, "..", "hero-loop.py"))
hero = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hero)

NOW = 1_796_479_200  # 2026-12-05T12:00:00Z


def resort(lat, lon, cm, name="R", t0=NOW):
    """A resort with `cm` of snow spread over the first 5 days (40 three-hour blocks), in two models."""
    blocks = [cm / 40] * 40 + [50.0] * 16  # snow after the 5 days must not count
    return {"name": name, "cc": "XX", "lat": lat, "lon": lon, "t0": t0, "snow": {"ECMWF": blocks, "GFS": blocks}}


def doc(resorts):
    return {"blockHours": 3, "resorts": {f"r{i}": r for i, r in enumerate(resorts)}}


GEO = {"features": []}


class SnowNext(unittest.TestCase):
    def test_counts_the_next_hours_only_mean_of_models(self):
        r = resort(47, 11, 80)
        self.assertAlmostEqual(hero.snow_next(r, NOW, 120, 3), 80)
        r["snow"]["GFS"] = [0] * 56
        self.assertAlmostEqual(hero.snow_next(r, NOW, 120, 3), 40)
        self.assertAlmostEqual(hero.snow_next(resort(47, 11, 80), NOW + 60 * 3600, 60, 3), 40)  # the last 20 blocks
        self.assertEqual(hero.snow_next({"t0": None}, NOW, 120, 3), 0)


class PickRegion(unittest.TestCase):
    def test_a_snowier_storm_beats_a_denser_region(self):
        dense = [resort(46 + i * 0.01, 10, 20) for i in range(60)]  # 60 resorts, 20 cm each
        storm = [resort(49 + i * 0.05, -122, 100 + i) for i in range(5)]  # 5 resorts, 100+ cm
        r = hero.pick_region(doc(dense + storm), GEO, [], NOW)
        self.assertGreater(r["lat"], 48)
        self.assertEqual(r["markets"], [])

    def test_a_region_with_a_live_market_wins_with_half_the_snow_or_more(self):
        alps = [resort(47 + i * 0.05, 11, 60) for i in range(10)]
        bc = [resort(50 + i * 0.05, -122, 100) for i in range(10)]
        mk = [{"market_id": "5", "phase": "open", "resort_point": {"lat": 47.68, "lon": 14.17}, "source": {"region": "Alps"}}]
        r = hero.pick_region(doc(alps + bc), GEO, mk, NOW)
        self.assertEqual((r["name"], r["markets"]), ("Alps", ["5"]))
        alps_dry = [resort(47 + i * 0.05, 11, 40) for i in range(10)]
        r = hero.pick_region(doc(alps_dry + bc), GEO, mk, NOW)
        self.assertGreater(r["lat"], 49)  # under half the snow: the storm wins

    def test_settled_markets_do_not_count_and_the_name_falls_back_to_the_resorts_region(self):
        geo = {"features": [{"properties": {"id": f"r{i}", "region": "British Columbia", "country": "Canada"}} for i in range(3)]}
        mk = [{"market_id": "2", "phase": "settled_yes", "resort_point": {"lat": 50, "lon": -122}, "source": {"region": "Pacific NW"}}]
        r = hero.pick_region(doc([resort(50, -122, 90), resort(50.1, -122, 80), resort(50.2, -122, 70)]), geo, mk, NOW)
        self.assertEqual(r["name"], "British Columbia")
        self.assertEqual(r["markets"], [])

    def test_centre_is_between_the_storm_and_its_live_markets(self):
        storm = [resort(49.5, -123, 100)]
        mk = [{"market_id": "3", "phase": "open", "resort_point": {"lat": 48.0, "lon": -122}, "source": {"region": "Pacific NW"}}]
        r = hero.pick_region(doc(storm), GEO, mk, NOW)
        self.assertAlmostEqual(r["lat"], 48.75, places=3)
        self.assertAlmostEqual(r["lon"], -122.5, places=3)

    def test_no_snow_anywhere_uses_a_live_market_and_nothing_at_all_fails(self):
        mk = [{"market_id": "1", "phase": "open", "resort_point": {"lat": 61, "lon": -149}, "resort": "Alyeska", "source": {"region": "Alaska"}}]
        self.assertEqual(hero.pick_region(doc([resort(47, 11, 0)]), GEO, mk, NOW)["name"], "Alaska")
        with self.assertRaises(RuntimeError):
            hero.pick_region(doc([]), GEO, [], NOW)


class Projection(unittest.TestCase):
    def test_the_region_lands_at_the_focus(self):
        v = hero.view_for(48.56, -122.22, 6, 1440, 760, (0.66, 0.45))
        x, y = hero.project(48.56, -122.22, v, 1440, 760)
        self.assertAlmostEqual(x, 0.66 * 1440, delta=0.5)
        self.assertAlmostEqual(y, 0.45 * 760, delta=0.5)

    def test_across_the_antimeridian(self):
        v = hero.view_for(61, 179.5, 6, 1440, 760, (0.5, 0.5))
        x, _ = hero.project(61, -179.5, v, 1440, 760)
        self.assertAlmostEqual(x, 720 + 512 * 64 / 360, delta=1)


class ClearView(unittest.TestCase):
    """Pins kept out of the strip the featured card covers."""

    def ys(self, view, pts, w=1440, h=760):
        return [hero.project(lat, lon, view, w, h)[1] for lat, lon in pts]

    def test_a_low_pin_moves_up_into_the_band(self):
        v = hero.view_for(47.5, -121.5, 6, 1440, 760, (0.66, 0.45))
        low = [(45.6, -121.5)]  # low in the frame, under the card
        self.assertGreater(self.ys(v, low)[0], 0.74 * 760)
        moved = hero.clear_view(v, low, 1440, 760, hero.PIN_BAND[""])
        self.assertAlmostEqual(self.ys(moved, low)[0], 0.74 * 760, delta=1)

    def test_no_move_when_every_pin_is_inside(self):
        v = hero.view_for(47.5, -121.5, 6, 1440, 760, (0.66, 0.45))
        self.assertEqual(hero.clear_view(v, [(47.75, -121.09)], 1440, 760, hero.PIN_BAND[""]), v)

    def test_the_highest_pin_stays_inside_the_top(self):
        v = hero.view_for(47.5, -121.5, 6, 1440, 760, (0.66, 0.45))
        pts = [(45.6, -121.5), (48.7, -121.0)]
        moved = hero.clear_view(v, pts, 1440, 760, hero.PIN_BAND[""])
        self.assertGreaterEqual(min(self.ys(moved, pts)), 0.18 * 760 - 1)

    def test_pins_outside_the_frame_do_not_count(self):
        v = hero.view_for(47.5, -121.5, 6, 1440, 760, (0.66, 0.45))
        self.assertEqual(hero.clear_view(v, [(47.0, -100.0)], 1440, 760, hero.PIN_BAND[""]), v)


class StaleBrowsers(unittest.TestCase):
    def test_sweeps_old_profiles_and_their_browser(self):
        import subprocess
        import sys
        with tempfile.TemporaryDirectory() as tmp:
            prof = os.path.join(tmp, hero.PROFILE_PREFIX + "old")
            os.mkdir(prof)
            other = os.path.join(tmp, "keep-me")
            os.mkdir(other)
            # a stand-in for a left-over browser: a sleeping process in its own session with the profile flag
            p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", f"--user-data-dir={prof}"],
                                 start_new_session=True)
            try:
                if os.path.isdir("/proc"):
                    self.assertEqual(hero.sweep_stale_browsers(tmp), 1)
                    self.assertEqual(p.wait(5), -9)
                else:
                    hero.sweep_stale_browsers(tmp)
                self.assertFalse(os.path.exists(prof))
                self.assertTrue(os.path.exists(other))
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait()


class Pins(unittest.TestCase):
    def test_pins_get_their_market_ids(self):
        v = {"zoom": 6, "lat": 48.29, "lon": -124.75}
        live = [{"id": "3", "lat": 47.745, "lon": -121.089}, {"id": "4", "lat": 46.9282, "lon": -121.522}]
        pins = []
        for m in live:
            x, y = hero.project(m["lat"], m["lon"], v, 1440, 760)
            pins.append({"x": x - 58, "y": y - 6 - 27, "w": 116, "h": 27, "label": "p", "group": False, "live": True})
        out = hero.match_pins(pins, live, v, 1440, 760)
        self.assertEqual([p["ids"] for p in out], [["3"], ["4"]])
        self.assertEqual((out[0]["lat"], out[0]["lon"]), (47.745, -121.089))

    def test_a_group_pin_takes_its_members_and_a_cut_off_pin_is_dropped(self):
        v = {"zoom": 4, "lat": 47, "lon": -121}
        live = [{"id": "3", "lat": 47.745, "lon": -121.089}, {"id": "4", "lat": 46.9282, "lon": -121.522}]
        x, y = hero.project(47.34, -121.3, v, 1440, 760)
        grp = {"x": x - 40, "y": y - 33, "w": 80, "h": 27, "label": "Pacific NW", "group": True, "live": True}
        out = hero.match_pins([grp], live, v, 1440, 760)
        self.assertEqual(sorted(out[0]["ids"]), ["3", "4"])
        self.assertTrue(out[0]["group"])
        edge = dict(grp, x=1400)
        self.assertEqual(hero.match_pins([edge], live, v, 1440, 760), [])


class Frames(unittest.TestCase):
    def test_consecutive_frames_from_now(self):
        frames = [{"h": 6 * (i + 1), "valid": f"2026-12-{5 + (12 + 6 * (i + 1)) // 24:02d}T{(12 + 6 * (i + 1)) % 24:02d}:00:00Z"} for i in range(40)]
        idx = hero.pick_frames({"frames": frames}, NOW, 120, 18)
        self.assertEqual(idx, list(range(18)))
        self.assertEqual(len(hero.pick_frames({"frames": frames}, NOW, 24, 18)), 4)


class LastGoodSetStays(unittest.TestCase):
    def test_a_failed_render_leaves_the_files_alone(self):
        with tempfile.TemporaryDirectory() as out:
            for n in ("hero.json", "loop.webp", "poster.webp"):
                with open(os.path.join(out, n), "w") as f:
                    f.write("good")
            argv = ["hero-loop.py", "--out", out, "--lock", os.path.join(out, "lock"), "--api", "http://127.0.0.1:9/none",
                    "--forecast", out, "--resorts", "/nonexistent"]
            with mock.patch("sys.argv", argv), self.assertRaises(Exception):
                hero.main()
            for n in ("hero.json", "loop.webp", "poster.webp"):
                with open(os.path.join(out, n)) as f:
                    self.assertEqual(f.read(), "good")

    def test_publish_writes_json_last_and_drops_old_pictures(self):
        with tempfile.TemporaryDirectory() as out:
            with open(os.path.join(out, "loop-780.webp"), "w") as f:
                f.write("old layout")
            order = []
            real = os.replace
            with open(os.path.join(out, "loop-h264.webm"), "w") as f:
                f.write("old video")
            with mock.patch.object(hero.os, "replace", side_effect=lambda a, b: (order.append(os.path.basename(b)), real(a, b))):
                hero.publish(out, {"loop.webp": b"L", "loop-av1.webm": b"V", "poster.webp": b"P"}, {"version": 2})
            self.assertEqual(order[-1], "hero.json")
            self.assertEqual(sorted(os.listdir(out)), ["hero.json", "loop-av1.webm", "loop.webp", "poster.webp"])
            with open(os.path.join(out, "hero.json")) as f:
                self.assertEqual(json.load(f), {"version": 2})


def ebml(data, i=0, end=None):
    """Reads EBML elements: [(id, payload start, payload end)]."""
    end = len(data) if end is None else end
    out = []
    while i < end:
        n = 8 - data[i].bit_length() + 1  # an ID's length is in its first byte's leading zeros
        eid = int.from_bytes(data[i:i + n], "big")
        i += n
        m = 8 - data[i].bit_length() + 1
        size = int.from_bytes(data[i:i + m], "big") & ((1 << (7 * m)) - 1)
        i += m
        out.append((eid, i, i + size))
        i += size
    return out


def child(data, parent, eid):
    return next((c for c in ebml(data, parent[1], parent[2]) if c[0] == eid), None)


class WebM(unittest.TestCase):
    """The muxer: a file a browser's <video loop> can play (checked for real by the renderer in its browser)."""

    def mux(self, n=3, last_ms=1650):
        frames = [(i == 0, i * 550, bytes([i]) * (10 + i)) for i in range(n)]
        return hero.webm(frames, "V_VP9", 2880, 1520, 550 * (n - 1) + last_ms), frames

    def test_header_track_and_duration(self):
        import struct
        data, _ = self.mux()
        top = ebml(data)
        self.assertEqual([t[0] for t in top], [0x1A45DFA3, 0x18538067])
        self.assertEqual(data[child(data, top[0], 0x4282)[1]:child(data, top[0], 0x4282)[2]], b"webm")
        seg = top[1]
        self.assertEqual(seg[2], len(data))
        self.assertEqual([c[0] for c in ebml(data, seg[1], seg[2])], [0x1549A966, 0x1654AE6B, 0x1C53BB6B, 0x1F43B675])
        dur = child(data, child(data, seg, 0x1549A966), 0x4489)
        self.assertEqual(struct.unpack(">d", data[dur[1]:dur[2]])[0], 2750.0)
        entry = child(data, child(data, seg, 0x1654AE6B), 0xAE)
        cid = child(data, entry, 0x86)
        self.assertEqual(data[cid[1]:cid[2]], b"V_VP9")
        video = child(data, entry, 0xE0)
        w, h = child(data, video, 0xB0), child(data, video, 0xBA)
        self.assertEqual((int.from_bytes(data[w[1]:w[2]], "big"), int.from_bytes(data[h[1]:h[2]], "big")), (2880, 1520))

    def test_cue_points_at_the_cluster_and_the_last_frame_is_held(self):
        data, frames = self.mux()
        seg = ebml(data)[1]
        cues = child(data, seg, 0x1C53BB6B)
        pos = child(data, child(data, child(data, cues, 0xBB), 0xB7), 0xF1)
        cluster = child(data, seg, 0x1F43B675)
        header_start = next(i for i in range(seg[1], cluster[1]) if data[i:i + 4] == bytes.fromhex("1F43B675"))
        self.assertEqual(int.from_bytes(data[pos[1]:pos[2]], "big"), header_start - seg[1])
        blocks = [c for c in ebml(data, cluster[1], cluster[2]) if c[0] in (0xA3, 0xA0)]
        self.assertEqual([b[0] for b in blocks], [0xA3, 0xA3, 0xA0])
        first = blocks[0]
        self.assertEqual(data[first[1]:first[1] + 4], b"\x81\x00\x00\x80")  # track 1, at 0, a key frame
        self.assertEqual(data[first[1] + 4:first[2]], frames[0][2])
        group = blocks[2]
        dur = child(data, group, 0x9B)
        self.assertEqual(int.from_bytes(data[dur[1]:dur[2]], "big"), 1650)
        self.assertIsNotNone(child(data, group, 0xFB))  # it refers back: not a key frame

    def test_refuses_what_a_loop_cannot_start_from(self):
        with self.assertRaises(ValueError):
            hero.webm([(False, 0, b"x")], "V_AV1", 10, 10, 100)
        with self.assertRaises(ValueError):
            hero.webm([(True, 0, b"x"), (False, 40000, b"y")], "V_AV1", 10, 10, 41000)

    def test_sizes_take_the_shortest_form(self):
        self.assertEqual(hero._vint(5), b"\x85")
        self.assertEqual(hero._vint(126), b"\xfe")
        self.assertEqual(hero._vint(127), b"\x40\x7f")  # all ones in one byte means "unknown"
        self.assertEqual(hero._uint(0), b"\x00")
        self.assertEqual(hero._uint(1520), b"\x05\xf0")


class AV1(unittest.TestCase):
    TD = bytes([0x12, 0x00])  # temporal delimiter, size 0
    SEQ = bytes([0x0A, 0x03, 0x00, 0x00, 0x00])  # sequence header, size 3
    FRAME = bytes([0x32, 0x02, 0xAB, 0xCD])  # frame, size 2

    def test_splits_obus(self):
        self.assertEqual([t for t, _ in hero.obus(self.TD + self.SEQ + self.FRAME)], [2, 1, 6])

    def test_drops_temporal_delimiters_and_builds_av1c(self):
        frames, private = hero.av1_for_webm([(True, 0, self.TD + self.SEQ + self.FRAME), (False, 550, self.TD + self.FRAME)], 12)
        self.assertEqual(frames, [(True, 0, self.SEQ + self.FRAME), (False, 550, self.FRAME)])
        self.assertEqual(private, bytes([0x81, 12, 0x0C, 0x00]) + self.SEQ)

    def test_no_sequence_header_is_an_error(self):
        with self.assertRaises(RuntimeError):
            hero.av1_for_webm([(True, 0, self.TD + self.FRAME)], 8)


try:
    import PIL  # noqa: F401 (the cue spot needs Pillow: run under the data-job venv to test it)
    HAVE_PIL = True
except ImportError:
    HAVE_PIL = False


@unittest.skipUnless(HAVE_PIL, "Pillow")
class CueSpot(unittest.TestCase):
    def picture(self, labels):
        from PIL import Image, ImageDraw
        img = Image.new("RGB", (1440, 760), (30, 40, 55))
        d = ImageDraw.Draw(img)
        for x, y in labels:
            d.text((x, y), "VANCOUVER BELLINGHAM", fill=(230, 235, 240))
        return img

    def test_finds_the_quiet_spot_in_the_part_every_screen_shows(self):
        busy = [(x, y) for x in range(800, 1300, 130) for y in range(150, 460, 14) if not (1100 <= x <= 1300 and 300 <= y <= 400)]
        spot = hero.cue_spot(self.picture(busy), (1440, 760), [])
        self.assertGreaterEqual(spot["x"], 1440 * 0.58)
        self.assertLessEqual(spot["x"] + spot["w"], 1440 * 0.9)
        self.assertGreaterEqual(spot["y"], 760 * 0.2)
        self.assertLessEqual(spot["y"] + spot["h"], 760 * 0.6)
        self.assertTrue(1100 <= spot["x"] and 290 <= spot["y"] <= 400, spot)

    def test_never_on_a_pin(self):
        pin = {"x": 1000, "y": 160, "w": 300, "h": 120}
        spot = hero.cue_spot(self.picture([]), (1440, 760), [pin])
        overlap = spot["x"] < pin["x"] + pin["w"] and pin["x"] < spot["x"] + spot["w"] and spot["y"] < pin["y"] + pin["h"] and pin["y"] < spot["y"] + spot["h"]
        self.assertFalse(overlap, spot)


if __name__ == "__main__":
    unittest.main()
