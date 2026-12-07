// Storm-loop hero on the home page: src/lib/hero.ts, components/StormHero.tsx, pages/index.tsx.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  GROUP_ZOOM,
  HERO_POSTER,
  HERO_POSTER_2X,
  HERO_POSTER_PHONE,
  HERO_WIDE_W,
  PHONE_MAX,
  CARD_GAP,
  PIN_TAIL,
  clearOfCard,
  coverLayout,
  cueBox,
  cueOffTag,
  drawnPx,
  frameAt,
  frameLabel,
  heroLayout,
  liveLine,
  mapViewHref,
  parseHero,
  pinBoxes,
  pinHref,
  heroMode,
  pickVideo,
  setFor,
  stillFor,
  tagSpot,
  type HeroPin,
  type HeroSet,
  type HeroVideo,
} from "../../src/lib/hero.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const BASE = "https://map.pow.markets";

const pin = (o: Partial<HeroPin> = {}): HeroPin => ({ ids: ["3"], lat: 47.745, lon: -121.089, label: "Stevens Pass", group: false, x: 995, y: 421, w: 116, h: 27, ...o });
const AV1_2X = 'video/webm; codecs="av01.0.12M.08"';
const AV1 = 'video/webm; codecs="av01.0.08M.08"';
const VP9_2X = 'video/webm; codecs="vp09.00.50.08"';
const V = "?v=20261205T143348Z";
// A hero.json as scripts/hero-loop.py writes it (2026-12-05 run, trimmed).
const sample = () => ({
  version: 2,
  generated: "2026-12-05T14:33:48Z",
  stamp: "20261205T143348Z",
  region: { name: "Pacific NW", lat: 48.5641, lon: -122.2165, snow_cm: 108.8, resorts: 12, markets: ["3"] },
  map_view: { zoom: 7, lat: 48.5641, lon: -122.2165 },
  mode: "rate",
  frames: [
    { slider: 0, valid: "2026-12-05T18:00:00Z", ms: 550 },
    { slider: 1, valid: "2026-12-06T00:00:00Z", ms: 550 },
    { slider: 2, valid: "2026-12-06T06:00:00Z", ms: 1650 },
  ],
  poster_frame: 1,
  sets: {
    wide: {
      size: { w: 1440, h: 760 },
      scale: 2,
      view: { zoom: 6, lat: 48.3, lon: -124.7 },
      focus: { x: 0.66, y: 0.45 },
      loop: "loop.webp" + V,
      videos: [
        { src: "loop-av1-2x.webm" + V, type: AV1_2X, w: 2880, h: 1520, q: 28 },
        { src: "loop-av1.webm" + V, type: AV1, w: 1440, h: 760, q: 22 },
        { src: "loop-vp9-2x.webm" + V, type: VP9_2X, w: 2880, h: 1520, q: 34 },
      ],
      poster: "poster.webp" + V,
      still: "still.webp" + V,
      still2x: "still-2x.webp" + V,
      pins: [pin(), pin({ ids: ["4"], label: "Crystal Mountain", x: 946, y: 530, w: 137 })],
      cue: { x: 1102, y: 200, w: 150, h: 44 },
    },
    phone: {
      size: { w: 390, h: 660 },
      scale: 2,
      view: { zoom: 6, lat: 49.5, lon: -122.2 },
      focus: { x: 0.5, y: 0.72 },
      loop: "loop-phone.webp" + V,
      videos: [{ src: "loop-phone-av1.webm" + V, type: AV1, w: 780, h: 1320, q: 22 }],
      poster: "poster-phone.webp" + V,
      still: "still-phone.webp" + V,
      still2x: null,
      pins: [pin({ x: 240, y: 501 })],
      cue: { x: 214, y: 16, w: 150, h: 44 },
    },
  },
});

describe("hero.json", () => {
  it("reads the renderer's file: region, link view, frames, both sets with their pins", () => {
    const h = parseHero(sample())!;
    assert.equal(h.region.name, "Pacific NW");
    assert.deepEqual(h.mapView, { zoom: 7, lat: 48.5641, lon: -122.2165 });
    assert.equal(h.frames.length, 3);
    assert.equal(h.posterFrame, 1);
    assert.equal(h.wide.loop, "/hero/loop.webp?v=20261205T143348Z");
    assert.equal(h.phone!.loop, "/hero/loop-phone.webp?v=20261205T143348Z");
    assert.equal(h.phone!.still, "/hero/still-phone.webp?v=20261205T143348Z");
    assert.equal(h.wide.pins.length, 2);
    assert.deepEqual(h.wide.focus, { x: 0.66, y: 0.45 });
  });
  it("refuses anything odd rather than show a broken hero (the poster stays)", () => {
    const bad = (f: (j: ReturnType<typeof sample>) => void) => {
      const j = sample();
      f(j);
      return parseHero(j);
    };
    assert.equal(parseHero(null), null);
    assert.equal(parseHero("x"), null);
    assert.equal(bad((j) => (j.version = 1)), null);
    assert.equal(bad((j) => (j.frames = [])), null);
    assert.equal(bad((j) => (j.frames[0]!.valid = "tomorrow")), null);
    assert.equal(bad((j) => (j.frames[0]!.ms = 0)), null);
    assert.equal(bad((j) => (j.region.lat = 99)), null);
    assert.equal(bad((j) => (j.map_view.lon = Number.NaN)), null);
    // file names: only the renderer's own names reach a URL
    assert.equal(bad((j) => (j.sets.wide.loop = "https://evil.example/x.webp?v=1")), null);
    assert.equal(bad((j) => (j.sets.wide.loop = "../loop.webp?v=1")), null);
    assert.equal(bad((j) => (j.sets.wide.loop = "loop.gif?v=1")), null);
    assert.equal(bad((j) => (j.sets.wide.focus = { x: 2, y: 0.5 })), null);
    assert.equal(bad((j) => (j.sets.wide.still = "still.webp")), null);
  });
  it("a broken phone set falls back to the wide one; a bad pin is dropped, not the hero", () => {
    const j = sample();
    j.sets.phone.loop = "javascript:alert(1)";
    j.sets.wide.pins.push({ ...pin(), ids: ["x1"] }, { ...pin(), w: Number.NaN });
    j.poster_frame = 7;
    const h = parseHero(j)!;
    assert.equal(h.phone, null);
    assert.equal(setFor(h, 390), h.wide);
    assert.equal(h.wide.pins.length, 2);
    assert.equal(h.posterFrame, 0);
  });
  it("reads the videos, the 2x still and the cue spot; refuses a file or a type it does not expect", () => {
    const h = parseHero(sample())!;
    assert.deepEqual(h.wide.videos.map((v) => [v.src, v.w]), [
      ["/hero/loop-av1-2x.webm" + V, 2880],
      ["/hero/loop-av1.webm" + V, 1440],
      ["/hero/loop-vp9-2x.webm" + V, 2880],
    ]);
    assert.equal(h.wide.still2x, "/hero/still-2x.webp" + V);
    assert.equal(h.phone!.still2x, null);
    assert.deepEqual(h.wide.cue, { x: 1102, y: 200, w: 150, h: 44 });
    const j = sample();
    j.sets.wide.videos[0]!.src = "https://elsewhere.example/x.webm" + V;
    j.sets.wide.videos[1]!.type = "video/mp4";
    (j.sets.wide as { cue: unknown }).cue = { x: 1400, y: 0, w: 150, h: 44 }; // off the picture
    const k = parseHero(j)!;
    assert.deepEqual(k.wide.videos.map((v) => v.w), [2880]);
    assert.equal(k.wide.cue, null);
    // an older hero.json (WebP only, no cue) still works: no videos, the WebP loop
    const old = sample() as Record<string, unknown> & ReturnType<typeof sample>;
    for (const st of [old.sets.wide, old.sets.phone] as Record<string, unknown>[]) {
      delete st.videos;
      delete st.still2x;
      delete st.cue;
    }
    const o = parseHero(old)!;
    assert.deepEqual(o.wide.videos, []);
    assert.equal(o.wide.still2x, null);
    assert.equal(o.wide.loop, "/hero/loop.webp" + V);
  });
  it("phones (up to 759 px, as in the stylesheet) get the phone framing", () => {
    const h = parseHero(sample())!;
    assert.equal(setFor(h, 375), h.phone);
    assert.equal(setFor(h, PHONE_MAX), h.phone);
    assert.equal(setFor(h, PHONE_MAX + 1), h.wide);
    assert.match(read("src/styles/night.css"), new RegExp(`@media \\(max-width:${PHONE_MAX}px\\)\\{\\n  \\.storm\\{`));
  });
});

describe("map links", () => {
  it("the hero opens the map at the region (MapLibre's #view hash)", () => {
    assert.equal(mapViewHref(BASE, { zoom: 7, lat: 48.5641, lon: -122.2165 }), "https://map.pow.markets/#view=7/48.5641/-122.2165");
  });
  it("a pin opens its market's card; a group pin opens the map where the group splits", () => {
    assert.equal(pinHref(BASE, pin()), "https://map.pow.markets/?market=3");
    assert.equal(pinHref(BASE, pin({ ids: ["3", "4"], group: true, lat: 47.3, lon: -121.3 })), `https://map.pow.markets/#view=${GROUP_ZOOM}/47.3000/-121.3000`);
  });
});

describe("placing the picture and the pins", () => {
  it("cover: the focus point lands where asked, as long as the picture still covers the box", () => {
    const img = { w: 1440, h: 760 };
    const c = coverLayout({ w: 1440, h: 760 }, img, { x: 950, y: 342 }, { x: 0.66, y: 0.45 });
    assert.equal(c.scale, 1);
    assert.deepEqual([c.x, c.y], [0, 0]);
    const wide = coverLayout({ w: 1920, h: 700 }, img, { x: 950, y: 342 }, { x: 0.66, y: 0.45 });
    assert.ok(Math.abs(wide.scale - 1920 / 1440) < 1e-9);
    assert.equal(wide.x, 0); // as wide as the box: nothing to move sideways
    assert.ok(Math.abs(wide.y - (0.45 * 700 - 342 * wide.scale)) < 1e-9);
    const edge = coverLayout({ w: 400, h: 760 }, img, { x: 1430, y: 380 }, { x: 0.5, y: 0.5 });
    assert.equal(edge.x, 400 - 1440); // clamped: the right edge of the picture, no gap
  });
  it("the region stays where the renderer framed it", () => {
    const h = parseHero(sample())!;
    const box = { w: 1424, h: 726 };
    const c = heroLayout(box, h.wide);
    assert.ok(Math.abs(c.x + 0.66 * 1440 * c.scale - 0.66 * box.w) < 1e-6);
  });
  it("pins follow the picture; a pin mostly off screen is not a target", () => {
    const c = { scale: 0.5, x: -100, y: 0 };
    const [a, b] = pinBoxes([pin({ x: 400, y: 100, w: 100, h: 20 }), pin({ ids: ["4"], x: 940, y: 100, w: 100, h: 20 })], c, { w: 400, h: 400 });
    assert.deepEqual([a!.left, a!.top, a!.width, a!.height], [100, 50, 50, 10]);
    assert.equal(b, undefined); // 370..420 on a 400 px box: 60% shown
  });
});

describe("sharp on every screen, no bigger than needed", () => {
  const h = () => parseHero(sample())!;
  const all = () => true;
  it("draws at the set's width times the cover scale times the screen's DPR", () => {
    const w = h().wide;
    assert.equal(drawnPx(w, heroLayout({ w: 1440, h: 760 }, w), 1), 1440);
    assert.equal(drawnPx(w, heroLayout({ w: 1440, h: 760 }, w), 2), 2880);
    assert.equal(Math.round(drawnPx(w, heroLayout({ w: 2000, h: 700 }, w), 1)), 2000); // a wide screen scales it up
    assert.equal(drawnPx(w, heroLayout({ w: 1440, h: 760 }, w), 0), 1440); // no DPR reported: 1
  });
  it("AV1 when the browser plays it, the 1x file for a 1x laptop, the 2x one for 2x or wide screens", () => {
    const v = h().wide.videos;
    assert.equal(pickVideo(v, 1440, all)!.w, 1440);
    assert.equal(pickVideo(v, 1280, all)!.w, 1440);
    assert.equal(pickVideo(v, 1500, all)!.w, 1440); // within 10%
    assert.equal(pickVideo(v, 2000, all)!.src, "/hero/loop-av1-2x.webm" + V);
    assert.equal(pickVideo(v, 2880, all)!.src, "/hero/loop-av1-2x.webm" + V);
    assert.equal(pickVideo(v, 4000, all)!.w, 2880); // the largest there is
  });
  it("VP9 where AV1 does not play (Safari); nothing (the WebP) where no WebM plays", () => {
    const v = h().wide.videos;
    const noAv1 = (t: string) => !t.includes("av01");
    assert.equal(pickVideo(v, 1440, noAv1)!.src, "/hero/loop-vp9-2x.webm" + V);
    assert.equal(pickVideo(v, 1440, () => false), null);
    assert.equal(pickVideo([] as HeroVideo[], 1440, all), null);
  });
  it("the sharp still: 2x only when the 1x one would be drawn larger than it is", () => {
    const w = h().wide;
    assert.equal(stillFor(w, 1440), "/hero/still.webp" + V);
    assert.equal(stillFor(w, 2880), "/hero/still-2x.webp" + V);
    assert.equal(stillFor(h().phone!, 1170), "/hero/still-phone.webp" + V); // the phone still is 2x already
  });
  it("the 2x poster is offered by width (srcset); phones keep the light 1x one", () => {
    assert.equal(HERO_POSTER_2X, "/hero/poster-2x.webp");
    assert.equal(HERO_WIDE_W, 1440);
    const c = read("src/components/StormHero.tsx");
    assert.match(c, /srcSet=\{`\$\{HERO_POSTER\} \$\{HERO_WIDE_W\}w, \$\{HERO_POSTER_2X\} \$\{HERO_WIDE_W \* 2\}w`\}\s*sizes="100vw"/);
    assert.match(c, /if \(img\.currentSrc\.includes\("poster-2x"\)\) img\.srcset = "";/); // no 2x file yet: the 1x one
  });
  it("the loop is a muted inline video that starts by itself; a video that cannot play gives way to the WebP", () => {
    const c = read("src/components/StormHero.tsx");
    assert.match(c, /<video[\s\S]*?\bmuted\b[\s\S]*?\bloop\b[\s\S]*?\bplaysInline\b[\s\S]*?\bautoPlay\b[\s\S]*?onError=\{toWebp\}/);
    assert.match(c, /v\.play\(\)\.catch\(/);
    assert.match(c, /const elapsed = isVideo && v \? v\.currentTime \* 1000 : performance\.now\(\) - t0;/); // the tag follows the video's clock
  });
});

describe("the Open map cue", () => {
  const w = () => parseHero(sample())!.wide;
  it("sits where the renderer found the fewest labels, moved with the picture", () => {
    const box = { w: 1440, h: 760 };
    assert.deepEqual(cueBox(w().cue, heroLayout(box, w()), box, box.w * 0.55), { left: 1102, top: 200 });
    const big = { w: 2000, h: 700 };
    const c = heroLayout(big, w());
    const at = cueBox(w().cue, c, big, big.w * 0.55)!;
    assert.equal(at.left, Math.round(c.x + 1102 * c.scale));
    assert.equal(at.top, Math.round(c.y + 200 * c.scale));
    assert.ok(at.top > 12); // the spot is in the part every wide screen shows
  });
  it("never under the text, never off the hero; no spot: the stylesheet's corner", () => {
    const box = { w: 900, h: 600 };
    const at = cueBox({ x: 10, y: -50, w: 150, h: 44 }, { scale: 1, x: 0, y: 0 }, box, 495)!;
    assert.deepEqual(at, { left: 495, top: 12 });
    const right = cueBox({ x: 1400, y: 900, w: 150, h: 44 }, { scale: 1, x: 0, y: 0 }, box, 495)!;
    assert.deepEqual(right, { left: 900 - 150 - 16, top: 600 - 44 - 12 });
    assert.equal(cueBox(null, { scale: 1, x: 0, y: 0 }, box, 495), null);
  });
});

describe("the forecast and credits: one tiny line at the map's foot, clear of the pins", () => {
  // the map right of the text at 1510x674, its foot just above the card (no boxes over the map; at
  // the bottom edge like a map's attribution)
  const area = { left: 785, top: 16, width: 1502 - 785, height: 582 - 16 };
  const line = { w: 300, h: 14 };
  it("bottom right, flush with the map's edge and foot", () => {
    assert.deepEqual(tagSpot(line, area, [{ left: 1041, top: 451, width: 122, height: 28 }]), { left: 1502 - 300, top: 582 - 14, corner: "bottom-right" });
  });
  it("bottom left (right of the text) when a pin is there; never mid-map or up top", () => {
    const pin = { left: 1300, top: 540, width: 120, height: 28 + PIN_TAIL };
    assert.deepEqual(tagSpot(line, area, [pin]), { left: 785, top: 582 - 14, corner: "bottom-left" });
  });
  it("the corner covering the least when both have a pin", () => {
    const pins = [
      { left: 1400, top: 560, width: 100, height: 20 },
      { left: 790, top: 540, width: 200, height: 40 },
    ];
    assert.equal(tagSpot(line, area, pins).corner, "bottom-right");
  });
  it("the Open map cue moves off the tag", () => {
    const box = { w: 1510, h: 674 };
    const t = { left: 1093, top: 16, width: 236, height: 52 };
    assert.deepEqual(cueOffTag({ left: 1150, top: 30 }, { w: 150, h: 44 }, t, box), { left: 1150, top: 78 });
    assert.deepEqual(cueOffTag({ left: 1150, top: 300 }, { w: 150, h: 44 }, t, box), { left: 1150, top: 300 });
  });
  it("one tag, placed by the page; no fixed corner or under-the-text copy in the stylesheet", () => {
    const tsx = read("src/components/StormHero.tsx");
    assert.equal((tsx.match(/<ForecastTag /g) ?? []).length, 1);
    assert.match(tsx, /tagSpot\(geo\.tag, area, pins\.map/);
    const css = read("src/styles/night.css");
    assert.doesNotMatch(css, /storm-tag-corner|storm-tag-in|storm-credit/);
    const line = css.match(/\.storm-tag\{[^}]*\}/)![0];
    assert.match(line, /font-size:10px/);
    assert.doesNotMatch(line, /background|border|padding/); // plain text, no box
    assert.match(tsx, /Forecast \{frameLabel\(valid\)\}/);
    assert.match(tsx, /openstreetmap\.org\/copyright/); // the licence credit always shows
  });
});

describe("no pin label is cut by the card over the hero's foot", () => {
  const set = (pins: HeroPin[], h = 760): HeroSet => ({
    size: { w: 1440, h },
    focus: { x: 0.66, y: 0.45 },
    loop: "",
    videos: [],
    still: "",
    still2x: null,
    pins,
    cue: null,
  });
  const box = { w: 1510, h: 674 };
  const cover = { scale: 1.0486, x: 0, y: -55 };
  const cutBy = (c: { y: number; scale: number }, p: HeroPin, top: number) => {
    const t = c.y + p.y * c.scale;
    const b = c.y + (p.y + p.h) * c.scale;
    return t < top && b > top - CARD_GAP;
  };
  it("no change when every label clears the card", () => {
    const s = set([pin({ y: 300 })]);
    assert.deepEqual(clearOfCard(cover, s, box, 586), { cover, fade: null });
  });
  it("moves the picture up so a label at the card's edge shows whole (Crystal Mountain)", () => {
    const p = pin({ label: "Crystal Mountain", y: 590, h: 28 });
    const r = clearOfCard(cover, set([p]), box, 586);
    assert.equal(r.fade, null);
    assert.ok(r.cover.y < cover.y && r.cover.y >= box.h - 760 * cover.scale);
    assert.equal(cutBy(r.cover, p, 586), false);
  });
  it("moves it down when there is no room to move it up (the label hides under the card)", () => {
    const p = pin({ y: 650, h: 28 }); // mostly under the card already; the picture is near its top limit
    const c = { scale: 1.0486, x: 0, y: -100 };
    const r = clearOfCard(c, set([p]), box, 586);
    assert.ok(r.cover.y > c.y);
    assert.ok(r.cover.y + p.y * c.scale >= 586);
  });
  it("fades the map above the card when no move does it (no room: the picture fits the box exactly)", () => {
    const p = pin({ y: 560, h: 28 });
    const c = { scale: 1, x: 0, y: 0 };
    const r = clearOfCard(c, set([p], 674), { w: 1440, h: 674 }, 586);
    assert.equal(r.cover, c);
    assert.equal(r.fade, 560 - 6);
  });
  it("no card over the hero: nothing moves", () => {
    const s = set([pin({ y: 650 })]);
    assert.deepEqual(clearOfCard(cover, s, box, 674), { cover, fade: null });
  });
});

describe("short wide screens", () => {
  it("short wide screens: the text ends above the cards (taller screens unchanged)", () => {
    const css = read("src/styles/night.css");
    assert.match(css, /@media \(min-width:760px\) and \(max-height:820px\)\{[^@]*\.storm \.home-h\{font-size:clamp\(56px,min\(6\.6vw,10\.5vh\),96px\)\}/);
  });
});

describe("the time tag follows the loop", () => {
  const frames = [{ valid: "2026-12-05T18:00:00Z", ms: 550 }, { valid: "2026-12-06T00:00:00Z", ms: 550 }, { valid: "2026-12-06T06:00:00Z", ms: 1650 }];
  it("each frame for its own time, the last one held longer, then round again", () => {
    assert.equal(frameAt(frames, 0), 0);
    assert.equal(frameAt(frames, 549), 0);
    assert.equal(frameAt(frames, 550), 1);
    assert.equal(frameAt(frames, 1100), 2);
    assert.equal(frameAt(frames, 2749), 2);
    assert.equal(frameAt(frames, 2750), 0);
    assert.equal(frameAt(frames, 2750 * 40 + 600), 1);
  });
  it("says the day and the time, like the map's own timeline", () => {
    assert.equal(frameLabel("2026-12-06T06:00:00Z", "en-GB", "UTC"), "Sun 06:00");
    assert.equal(frameLabel("2026-12-06T06:00:00Z", "en-GB", "America/Los_Angeles"), "Sat 22:00");
  });
});

describe("live line", () => {
  it("counts the open markets and names their regions, the busiest first", () => {
    const m = (phase: string, region: string | null) => ({ phase, region });
    assert.equal(
      liveLine([m("open", "Alaska"), m("open", "Pacific NW"), m("paused", "Pacific NW"), m("open", "Alps"), m("settled_yes", "Japan")]),
      "4 markets live · Pacific NW, Alaska, Alps",
    );
    assert.equal(liveLine([m("open", "Alps")]), "1 market live · Alps");
    assert.equal(liveLine([m("open", null)]), "1 market live");
    assert.equal(liveLine([m("settled_no", "Alps")]), null);
  });
});

describe("motion and data", () => {
  it("the loop; the sharp still for less motion; with Save-Data only the light poster", () => {
    assert.equal(heroMode(false, undefined), "loop");
    assert.equal(heroMode(true, undefined), "still");
    assert.equal(heroMode(false, true), "poster");
    assert.equal(heroMode(true, true), "poster");
  });
  it("the light poster is in the page's HTML at fixed paths; the loop or the still only after the page has loaded", () => {
    assert.equal(HERO_POSTER, "/hero/poster.webp");
    assert.equal(HERO_POSTER_PHONE, "/hero/poster-phone.webp");
    const c = read("src/components/StormHero.tsx");
    assert.match(c, /<source media=\{`\(max-width: \$\{PHONE_MAX\}px\)`\} srcSet=\{HERO_POSTER_PHONE\} \/>/);
    assert.match(c, /className="storm-poster"\s*src=\{HERO_POSTER\}[\s\S]*?fetchPriority="high"/);
    assert.match(c, /if \(!hero \|\| mode === "poster" \|\| !posterOk\) return;/);
    assert.match(c, /if \(mode === "still"\) return setOver\(\{ kind: "img", src: stillFor\(set, px\) \}\);/);
    assert.match(c, /setOver\(v \? \{ kind: "video", src: v\.src \} : \{ kind: "img", src: set\.loop \}\);/);
    assert.match(c, /if \(document\.readyState === "complete"\) later\(\);\s*else window\.addEventListener\("load", later, \{ once: true \}\);/);
    // nothing moves (or loads) until we know: "poster" until matchMedia has been read
    assert.match(c, /const \[mode, setMode\] = useState<HeroMode>\("poster"\);/);
    assert.match(c, /window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)/);
    assert.match(c, /connection\?\.saveData/);
  });
});

describe("the hero on the home page", () => {
  const c = read("src/components/StormHero.tsx");
  const p = read("src/pages/index.tsx");
  const css = read("src/styles/night.css");
  it("the approved copy: subline, buttons, live line", () => {
    assert.match(c, /<p className="storm-sub">Snowfall prediction markets on Solana\. Watch the storm roll in, then call it\.<\/p>/);
    assert.match(c, /<a className="btn btn-cta storm-cta" href="#live-markets">\s*See live markets\s*<\/a>/);
    assert.match(c, /href=\{`\$\{MAP_URL\}\/`\} target="_blank" rel="noopener noreferrer">\s*Explore the live map →\s*<\/a>/);
    assert.match(p, /<div id="live-markets" className="home-live">/);
    assert.match(p, /live=\{loaded \? liveLine\(open\.map\(\(m\) => \(\{ phase: m\.phase, region: namesOf\(m\)\.region \}\)\)\) : undefined\}/);
    assert.doesNotMatch(c + p, /\bmoney\b|\badmin\b/i);
  });
  it("the map behind is one link to the map at the region, with a hover cue and a focus ring; pins are their own links", () => {
    assert.match(c, /<a className="storm-open" href=\{mapHref\} target="_blank" rel="noopener noreferrer" aria-label=\{`Open the POW Map\$\{where\} \(opens in a new tab\)`\}>/);
    assert.match(c, /Open map ↗/);
    assert.match(css, /\.storm-open:hover \.storm-cue,\.storm-open:focus-visible \.storm-cue\{opacity:1/);
    assert.match(css, /\.storm-open:focus-visible\{box-shadow:inset 0 0 0 3px var\(--pow-accent\)\}/);
    assert.match(c, /className="storm-pin"\s*href=\{pinHref\(MAP_URL, p\)\}/);
    // the text and buttons take their own clicks; the rest of the text column lets clicks through to the map
    assert.match(css, /\.storm-in\{[^}]*pointer-events:none\}/);
    assert.match(css, /\.storm-copy > \*\{pointer-events:auto\}/);
    assert.match(css, /\.storm-shade\{[^}]*pointer-events:none/);
  });
  it("a dark fade from the left behind the text (from the top on phones); the cards overlap the faded bottom", () => {
    assert.match(css, /linear-gradient\(90deg,rgba\(10,18,34,\.95\) 0,rgba\(10,18,34,\.9\) 30%/);
    assert.match(css, /\.storm-copy::before\{[^}]*background:linear-gradient\(180deg,rgba\(10,18,34,\.95\) 0,rgba\(10,18,34,\.92\) calc\(100% - 64px\)/);
    assert.match(css, /\.storm\{[^}]*margin-bottom:-88px/);
    assert.match(css, /\.home-live\{position:relative;z-index:5\}/);
  });
  it("the map's credits are shown with the picture", () => {
    assert.match(c, /© OpenStreetMap[\s\S]*· OpenFreeMap · ECMWF/);
  });
});
