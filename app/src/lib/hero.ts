// The storm-loop hero on the home page. scripts/hero-loop.py renders a loop of the POW Map's snow
// forecast over the snowiest region (WebM video at 1x and 2x, an animated WebP fallback), light posters, sharp stills
// and hero.json, served at /hero/*. This file is the pure part: reading hero.json, which file suits the screen,
// placing the picture, the pins and the "Open map" cue in the hero box, the frame on show at a given time, the map
// links and the "N markets live" line.

/** The rendered set, as served at HERO_BASE (scripts/hero-loop.py). File names in hero.json are relative to it. */
export const HERO_BASE = "/hero/";
export const HERO_POSTER = `${HERO_BASE}poster.webp`;
export const HERO_POSTER_2X = `${HERO_BASE}poster-2x.webp`;
export const HERO_POSTER_PHONE = `${HERO_BASE}poster-phone.webp`;
/** The wide set's CSS width: the 1x poster is this wide, the 2x one twice that (keep in step with hero-loop.py). */
export const HERO_WIDE_W = 1440;
export const HERO_JSON = `${HERO_BASE}hero.json`;
/** Below this width the phone set is shown (the text sits above the map); keep in step with night.css. */
export const PHONE_MAX = 759;
/** At this zoom a market group on the map splits into its markets. */
export const GROUP_ZOOM = 9;

export type View = { zoom: number; lat: number; lon: number };
export type HeroPin = { ids: string[]; lat: number; lon: number; label: string; group: boolean; x: number; y: number; w: number; h: number };
export type HeroFrame = { valid: string; ms: number };
/** A loop video: its file, its MIME type with the codec (for canPlayType) and its pixel size. */
export type HeroVideo = { src: string; type: string; w: number; h: number };
export type CueSpot = { x: number; y: number; w: number; h: number };
/** One framing of the loop: sizes, pin boxes and the cue's spot in the set's CSS px. `loop` is the animated WebP (the
 * fallback); `videos` in the order the renderer prefers them. */
export type HeroSet = {
  size: { w: number; h: number };
  focus: { x: number; y: number };
  loop: string;
  videos: HeroVideo[];
  still: string;
  still2x: string | null;
  pins: HeroPin[];
  cue: CueSpot | null;
};
export type Hero = {
  stamp: string;
  region: { name: string; lat: number; lon: number };
  mapView: View;
  frames: HeroFrame[];
  posterFrame: number;
  wide: HeroSet;
  phone: HeroSet | null;
};

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === "string";
const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// A file name the renderer writes, with its ?v= stamp; nothing else is ever put into a URL.
const FILE = /^[a-z0-9-]+\.webp\?v=[0-9A-Z]+$/;
const VIDEO_FILE = /^[a-z0-9-]+\.webm\?v=[0-9A-Z]+$/;
const VIDEO_TYPE = /^video\/webm; codecs="(av01\.\d\.\d\d[MH]\.\d\d|vp09\.\d\d\.\d\d\.\d\d)"$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const lat = (v: unknown): v is number => num(v) && v >= -90 && v <= 90;
const lon = (v: unknown): v is number => num(v) && v >= -180 && v <= 180;

function parsePins(v: unknown): HeroPin[] {
  const pins: HeroPin[] = [];
  for (const p of Array.isArray(v) ? v : []) {
    if (!obj(p) || !Array.isArray(p.ids) || p.ids.length === 0 || !p.ids.every((i) => str(i) && /^\d+$/.test(i))) continue;
    if (!lat(p.lat) || !lon(p.lon) || !num(p.x) || !num(p.y) || !num(p.w) || !num(p.h) || p.w <= 0 || p.h <= 0) continue;
    pins.push({ ids: p.ids as string[], lat: p.lat, lon: p.lon, label: str(p.label) ? p.label : "", group: p.group === true, x: p.x, y: p.y, w: p.w, h: p.h });
  }
  return pins;
}

function parseVideos(v: unknown): HeroVideo[] {
  const out: HeroVideo[] = [];
  for (const x of Array.isArray(v) ? v : []) {
    if (!obj(x) || !str(x.src) || !VIDEO_FILE.test(x.src) || !str(x.type) || !VIDEO_TYPE.test(x.type)) continue;
    if (!num(x.w) || !num(x.h) || x.w <= 0 || x.h <= 0) continue;
    out.push({ src: HERO_BASE + x.src, type: x.type, w: x.w, h: x.h });
  }
  return out;
}

function parseCue(v: unknown, size: { w: number; h: number }): CueSpot | null {
  if (!obj(v) || !num(v.x) || !num(v.y) || !num(v.w) || !num(v.h) || v.w <= 0 || v.h <= 0) return null;
  if (v.x < 0 || v.y < 0 || v.x + v.w > size.w || v.y + v.h > size.h) return null;
  return { x: v.x, y: v.y, w: v.w, h: v.h };
}

function parseSet(v: unknown): HeroSet | null {
  if (!obj(v) || !str(v.loop) || !FILE.test(v.loop) || !str(v.still) || !FILE.test(v.still)) return null;
  const { size, focus } = v;
  if (!obj(size) || !num(size.w) || !num(size.h) || size.w <= 0 || size.h <= 0) return null;
  if (!obj(focus) || !num(focus.x) || !num(focus.y) || focus.x < 0 || focus.x > 1 || focus.y < 0 || focus.y > 1) return null;
  const sz = { w: size.w, h: size.h };
  return {
    size: sz,
    focus: { x: focus.x, y: focus.y },
    loop: HERO_BASE + v.loop,
    videos: parseVideos(v.videos),
    still: HERO_BASE + v.still,
    still2x: str(v.still2x) && FILE.test(v.still2x) ? HERO_BASE + v.still2x : null,
    pins: parsePins(v.pins),
    cue: parseCue(v.cue, sz),
  };
}

/** hero.json, checked field by field. Null when anything the page needs is missing or odd: the page keeps the poster. */
export function parseHero(j: unknown): Hero | null {
  if (!obj(j) || j.version !== 2 || !str(j.stamp)) return null;
  const { region, map_view: mv, frames, sets } = j;
  if (!obj(region) || !str(region.name) || !lat(region.lat) || !lon(region.lon)) return null;
  if (!obj(mv) || !num(mv.zoom) || !lat(mv.lat) || !lon(mv.lon)) return null;
  if (!Array.isArray(frames) || frames.length === 0) return null;
  const fr: HeroFrame[] = [];
  for (const f of frames) {
    if (!obj(f) || !str(f.valid) || !ISO.test(f.valid) || !num(f.ms) || f.ms <= 0) return null;
    fr.push({ valid: f.valid, ms: f.ms });
  }
  const wide = obj(sets) ? parseSet(sets.wide) : null;
  if (!wide || !obj(sets)) return null;
  const pf = j.poster_frame;
  return {
    stamp: j.stamp,
    region: { name: region.name, lat: region.lat, lon: region.lon },
    mapView: { zoom: mv.zoom, lat: mv.lat, lon: mv.lon },
    frames: fr,
    posterFrame: num(pf) && Number.isInteger(pf) && pf >= 0 && pf < fr.length ? pf : 0,
    wide,
    phone: parseSet(sets.phone),
  };
}

/** The set for a hero box of this width: the phone framing on a narrow screen when there is one. */
export function setFor(h: Hero, width: number): HeroSet {
  return width <= PHONE_MAX && h.phone ? h.phone : h.wide;
}

/** The POW Map at a view (MapLibre's #view=zoom/lat/lon hash). */
export function mapViewHref(base: string, v: View): string {
  return `${base}/#view=${+v.zoom.toFixed(2)}/${v.lat.toFixed(4)}/${v.lon.toFixed(4)}`;
}

/** A pin opens its market's card on the map; a group pin opens the map where the group splits into its markets. */
export function pinHref(base: string, p: HeroPin): string {
  if (!p.group && p.ids.length === 1) return `${base}/?market=${encodeURIComponent(p.ids[0]!)}`;
  return mapViewHref(base, { zoom: GROUP_ZOOM, lat: p.lat, lon: p.lon });
}

export type Box = { w: number; h: number };
export type Cover = { scale: number; x: number; y: number };

/**
 * object-fit: cover, with the image point `at` (image px) put at `to` (fractions of the box), as far as the image
 * still covers the box. Returns the scale and the image's top-left corner in the box.
 */
export function coverLayout(box: Box, img: Box, at: { x: number; y: number }, to: { x: number; y: number }): Cover {
  const scale = Math.max(box.w / img.w, box.h / img.h);
  const clamp = (v: number, min: number) => Math.min(0, Math.max(min, v));
  return {
    scale,
    x: clamp(to.x * box.w - at.x * scale, box.w - img.w * scale),
    y: clamp(to.y * box.h - at.y * scale, box.h - img.h * scale),
  };
}

/** Where the picture sits: the region where the renderer framed it, as far as the picture still covers the box. */
export function heroLayout(box: Box, set: HeroSet): Cover {
  return coverLayout(box, set.size, { x: set.focus.x * set.size.w, y: set.focus.y * set.size.h }, set.focus);
}

/** The pins' boxes in the hero box; a pin less than 3/4 on screen is left out (half a pill is not a target). */
export function pinBoxes(pins: HeroPin[], c: Cover, box: Box): (HeroPin & { left: number; top: number; width: number; height: number })[] {
  return pins
    .map((p) => ({ ...p, left: c.x + p.x * c.scale, top: c.y + p.y * c.scale, width: p.w * c.scale, height: p.h * c.scale }))
    .filter((p) => {
      const vw = Math.min(p.left + p.width, box.w) - Math.max(p.left, 0);
      const vh = Math.min(p.top + p.height, box.h) - Math.max(p.top, 0);
      return vw > 0 && vh > 0 && vw * vh >= 0.75 * p.width * p.height;
    });
}

/** How many device pixels wide the picture is drawn: the set's width at the cover scale, times the screen's DPR. */
export function drawnPx(set: HeroSet, c: Cover, dpr: number): number {
  return set.size.w * c.scale * Math.max(1, dpr || 1);
}

/** The loop video for this screen: the first codec family (in the renderer's order) the browser plays, then the
 * smallest of its files at least ~90% as wide as drawn, else its largest. Null when none plays (the WebP then). */
export function pickVideo(videos: HeroVideo[], px: number, canPlay: (type: string) => boolean): HeroVideo | null {
  const first = videos.find((v) => canPlay(v.type));
  if (!first) return null;
  const family = first.type.includes("av01") ? "av01" : "vp09";
  const same = videos.filter((v) => v.type.includes(family) && canPlay(v.type)).sort((a, b) => a.w - b.w);
  return same.find((v) => v.w >= px * 0.9) ?? same[same.length - 1]!;
}

/** The sharp still for this screen: the 2x one when the 1x one would be drawn more than 15% larger than it is. */
export function stillFor(set: HeroSet, px: number): string {
  return set.still2x && px > set.size.w * 1.15 ? set.still2x : set.still;
}

/** The "Open map" cue where the renderer found the fewest map labels, kept inside the hero box and right of the
 * text (from `minLeft`). Null without a spot: the stylesheet's corner then. */
export function cueBox(cue: CueSpot | null, c: Cover, box: Box, minLeft: number): { left: number; top: number } | null {
  if (!cue) return null;
  const left = c.x + cue.x * c.scale;
  const top = c.y + cue.y * c.scale;
  return {
    left: Math.round(Math.min(Math.max(left, minLeft, 16), box.w - cue.w - 16)),
    top: Math.round(Math.min(Math.max(top, 12), box.h - cue.h - 12)),
  };
}

export type Rect = { left: number; top: number; width: number; height: number };
const hits = (a: Rect, b: Rect, gap: number) =>
  a.left < b.left + b.width + gap && b.left < a.left + a.width + gap && a.top < b.top + b.height + gap && b.top < a.top + a.height + gap;

const overlap = (a: Rect, b: Rect, gap: number) =>
  Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left) + gap) *
  Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top) + gap);

/** Gap (px) between a pin label and the edge of the card that overlaps the hero foot: room for the label pointer and the resort dot below it. */
export const CARD_GAP = 20;

/**
 * The picture moved (within what still covers the box) so that no pin label is cut by the edge of the card that
 * overlaps the hero's foot (`cardTop`, px from the box's top): each label either shows whole above the card, or
 * sits wholly under it. Up first (the label shows), else down (it hides under the card).
 * When no move does it, `fade` is where the map fades out above the card, so the cut label is hidden instead.
 */
export function clearOfCard(c: Cover, set: HeroSet, box: Box, cardTop: number): { cover: Cover; fade: number | null } {
  if (cardTop >= box.h || set.pins.length === 0) return { cover: c, fade: null };
  const minY = box.h - set.size.h * c.scale;
  const tops = (y: number) => set.pins.map((p) => ({ top: y + p.y * c.scale, bottom: y + (p.y + p.h) * c.scale }));
  // cut: a label that reaches into the gap above the card and is not wholly under it; or one cut by the box's top
  const cut = (y: number) => tops(y).filter((p) => (p.top < cardTop && p.bottom > cardTop - CARD_GAP) || (p.top < 4 && p.bottom > 0));
  const now = cut(c.y);
  if (now.length === 0) return { cover: c, fade: null };
  const tries: number[] = [];
  let up = c.y;
  let down = c.y;
  for (let i = 0; i < 6; i++) {
    const u = cut(up).filter((p) => p.top < cardTop);
    if (u.length) up -= Math.max(...u.map((p) => p.bottom - (cardTop - CARD_GAP))) + 1;
    const d = cut(down).filter((p) => p.top < cardTop);
    if (d.length) down += Math.max(...d.map((p) => cardTop - p.top)) + 1;
  }
  for (const y of [up, down]) if (y >= minY && y <= 0 && cut(y).length === 0) tries.push(y);
  if (tries.length) return { cover: { ...c, y: tries[0]! }, fade: null };
  return { cover: c, fade: Math.max(0, Math.floor(Math.min(...now.map((p) => p.top)) - 6)) };
}

export type Corner = "top-right" | "bottom-right" | "bottom-left" | "top-left";
/** The forecast line goes where map libraries put their credits: the map's foot, right; left when a pin is there. */
export const LINE_CORNERS: Corner[] = ["bottom-right", "bottom-left"];
/** Below a pin's label box: its pointer and the resort dot (px), which the credits line keeps clear of too. */
export const PIN_TAIL = 12;

/**
 * The forecast and credits line in a corner of the map's visible area (tiny plain text at the
 * map's foot, like a map's attribution; never mid-map, never by the headline). The first corner, in order, where it
 * covers no pin; else the corner where it covers the least of them.
 */
export function tagSpot(tag: Box, area: Rect, avoid: Rect[], corners: Corner[] = LINE_CORNERS, gap = 2): { left: number; top: number; corner: Corner } {
  const at = (k: Corner) => ({
    left: Math.round(k.endsWith("right") ? area.left + area.width - tag.w : area.left),
    top: Math.round(k.startsWith("bottom") ? area.top + area.height - tag.h : area.top),
    width: tag.w,
    height: tag.h,
  });
  let best: { left: number; top: number; corner: Corner } | null = null;
  let least = Infinity;
  for (const k of corners) {
    const r = at(k);
    const cover = avoid.reduce((s, a) => s + overlap(r, a, gap), 0);
    if (cover === 0) return { left: r.left, top: r.top, corner: k };
    if (cover < least) {
      least = cover;
      best = { left: r.left, top: r.top, corner: k };
    }
  }
  return best!;
}

/** The "Open map" cue moved below the tag when they would meet. */
export function cueOffTag(cue: { left: number; top: number }, size: Box, tag: Rect, box: Box): { left: number; top: number } {
  const r = { left: cue.left, top: cue.top, width: size.w, height: size.h };
  if (!hits(r, tag, 8)) return cue;
  const below = tag.top + tag.height + 10;
  if (below + size.h <= box.h - 12) return { left: cue.left, top: below };
  return { left: cue.left, top: Math.max(12, tag.top - size.h - 10) };
}

/** The frame on show `elapsed` ms after the loop started (it repeats; each frame has its own duration). */
export function frameAt(frames: HeroFrame[], elapsed: number): number {
  const total = frames.reduce((s, f) => s + f.ms, 0);
  if (total <= 0) return 0;
  let t = ((elapsed % total) + total) % total;
  for (let i = 0; i < frames.length; i++) {
    if (t < frames[i]!.ms) return i;
    t -= frames[i]!.ms;
  }
  return frames.length - 1;
}

/** "Sat 12:00" in the viewer's time zone, like the map's own timeline. */
export function frameLabel(iso: string, locale?: string, timeZone?: string): string {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone }).format(d);
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(d);
  return `${day} ${time}`;
}

/** "3 markets live · Pacific NW, Alaska, Alps": regions by number of live markets, then by name. Null with none. */
export function liveLine(markets: { phase: string; region: string | null }[]): string | null {
  const live = markets.filter((m) => m.phase === "open" || m.phase === "paused");
  if (live.length === 0) return null;
  const by = new Map<string, number>();
  for (const m of live) if (m.region) by.set(m.region, (by.get(m.region) ?? 0) + 1);
  const regions = [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([r]) => r);
  const n = `${live.length} ${live.length === 1 ? "market" : "markets"} live`;
  return regions.length ? `${n} · ${regions.join(", ")}` : n;
}

/** What goes over the light first-paint poster: the loop; the sharp still for less motion; nothing more with
 * Save-Data (the poster stays). */
export type HeroMode = "loop" | "still" | "poster";
export function heroMode(reducedMotion: boolean, saveData: boolean | undefined): HeroMode {
  if (saveData === true) return "poster";
  return reducedMotion ? "still" : "loop";
}
