// The home page hero: "Trade the storm*" over a loop of the POW Map's snow forecast, rendered on
// the server by scripts/hero-loop.py (see src/lib/hero.ts). The light poster is in the page's HTML (1x or 2x by
// srcset), so it paints first; hero.json and the loop load after the page has loaded: a muted WebM video sized for
// the screen (AV1, else VP9), else the animated WebP. With prefers-reduced-motion the sharp still shows instead; with
// Save-Data the poster stays. Clicking the map (outside the text and buttons) opens the POW Map at the same region; the market pins open
// their market on the map. No hero files yet (or a failed load): the hero keeps its plain night background.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { MAP_URL } from "./ProfileCard.tsx";
import {
  HERO_JSON,
  HERO_POSTER,
  HERO_POSTER_2X,
  HERO_POSTER_PHONE,
  HERO_WIDE_W,
  PHONE_MAX,
  clearOfCard,
  cueBox,
  cueOffTag,
  drawnPx,
  frameAt,
  frameLabel,
  heroLayout,
  mapViewHref,
  parseHero,
  pinBoxes,
  pinHref,
  heroMode,
  pickVideo,
  setFor,
  stillFor,
  tagSpot,
  PIN_TAIL,
  type Box,
  type Hero,
  type HeroMode,
  type Rect,
} from "../lib/hero.ts";

type Conn = { saveData?: boolean };
/** What the tag's place is worked out from, read from the page (px, relative to the hero box): the text, the page
 * column's edges, the top of the card that overlaps the hero's foot, and the tag's own size. */
type Geo = { copy: Rect; colLeft: number; colRight: number; cardTop: number; tag: Box };
const sameGeo = (a: Geo | null, b: Geo) => a !== null && JSON.stringify(a) === JSON.stringify(b);
/** What goes over the poster: the loop video, or a picture (the WebP loop, or the still). */
type Over = { kind: "video" | "img"; src: string };

/** Whether this browser plays a video type ("maybe" counts: a file that then fails falls back to the WebP). */
function canPlay(type: string): boolean {
  return document.createElement("video").canPlayType(type) !== "";
}

/** One line of tiny plain text at the map's foot: the forecast time of the frame on show, then the map's credits (the
 * OpenStreetMap credit always shows: its licence). Placed by tagSpot; hidden until its place is known. */
function ForecastTag({ valid, tagRef, at }: { valid: string; tagRef: Ref<HTMLDivElement>; at: { left: number; top: number; corner: string } | null }) {
  return (
    <div
      className={`storm-tag${at?.corner.endsWith("left") ? " storm-tag-left" : ""}`}
      ref={tagRef}
      style={at ? { left: at.left, top: at.top } : { visibility: "hidden" }}
    >
      <span className="storm-time">Forecast {frameLabel(valid)}</span> ·{" "}
      <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">
        © OpenStreetMap
      </a>{" "}
      · OpenFreeMap · ECMWF
    </div>
  );
}

// One fetch per page load: the page draws the hero again when the viewer's units are read.
let heroOnce: Promise<Hero | null> | null = null;
function loadHero(): Promise<Hero | null> {
  heroOnce ??= fetch(HERO_JSON, { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : null))
    .then((j: unknown) => parseHero(j))
    .catch(() => null);
  return heroOnce;
}

/** What goes over the poster, from prefers-reduced-motion and Save-Data. "poster" until known: nothing moves (and
 * nothing more loads) before we know. */
function useMode(): HeroMode {
  const [mode, setMode] = useState<HeroMode>("poster");
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const save = (navigator as Navigator & { connection?: Conn }).connection?.saveData;
    const update = () => setMode(heroMode(mq.matches, save));
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return mode;
}

export function StormHero({ title, live }: { title: ReactNode; live: string | null | undefined }) {
  const media = useRef<HTMLDivElement>(null);
  const poster = useRef<HTMLImageElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const section = useRef<HTMLElement>(null);
  const copyEl = useRef<HTMLDivElement>(null);
  const tagEl = useRef<HTMLDivElement>(null);
  const [geo, setGeo] = useState<Geo | null>(null);
  const [hero, setHero] = useState<Hero | null>(null);
  const [posterOk, setPosterOk] = useState(true);
  const [box, setBox] = useState<Box | null>(null);
  // What goes over the light poster: the loop, or the sharp still for less motion. It fades in once it shows.
  const [over, setOver] = useState<Over | null>(null);
  const [overOn, setOverOn] = useState(false);
  const [frame, setFrame] = useState<number | null>(null);
  const mode = useMode();

  // A poster that failed before the page was interactive fired its error event unheard.
  useEffect(() => {
    const img = poster.current;
    if (img && img.complete && img.naturalWidth === 0) setPosterOk(false);
  }, []);

  useEffect(() => {
    let gone = false;
    loadHero().then((h) => {
      if (!gone) setHero(h);
    });
    return () => {
      gone = true;
    };
  }, []);

  useEffect(() => {
    const el = media.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Only once the page has loaded, so it never competes with the first paint; nothing more with Save-Data.
  useEffect(() => {
    setOver(null);
    setOverOn(false);
    if (!hero || mode === "poster" || !posterOk) return;
    let off = false;
    let idle = 0;
    const ric = typeof window.requestIdleCallback === "function";
    const go = () => {
      const el = media.current;
      if (off || !el) return;
      const b = { w: el.clientWidth, h: el.clientHeight };
      const set = setFor(hero, b.w);
      const px = drawnPx(set, heroLayout(b, set), window.devicePixelRatio);
      if (mode === "still") return setOver({ kind: "img", src: stillFor(set, px) });
      const v = pickVideo(set.videos, px, canPlay);
      setOver(v ? { kind: "video", src: v.src } : { kind: "img", src: set.loop });
    };
    const later = () => {
      idle = ric ? window.requestIdleCallback(go, { timeout: 1500 }) : window.setTimeout(go, 200);
    };
    if (document.readyState === "complete") later();
    else window.addEventListener("load", later, { once: true });
    return () => {
      off = true;
      window.removeEventListener("load", later);
      if (ric) window.cancelIdleCallback(idle);
      else window.clearTimeout(idle);
    };
  }, [hero, mode, posterOk]);

  // A video that cannot play (no autoplay, as in iOS Low Power Mode, or a decode error): the animated WebP instead.
  const toWebp = useCallback(() => {
    if (!hero) return;
    setOverOn(false);
    setOver({ kind: "img", src: setFor(hero, media.current?.clientWidth ?? 0).loop });
  }, [hero]);
  useEffect(() => {
    const v = video.current;
    if (!v || over?.kind !== "video") return;
    v.muted = true; // before play(): only a muted video may start by itself
    v.play().catch((e: unknown) => {
      if (!(e instanceof DOMException && e.name === "AbortError")) toWebp();
    });
  }, [over, toWebp]);

  // The time tag follows the loop: the video's own clock, or (the WebP) the time since its first frame showed, each
  // frame for its own duration. The poster and the still are the poster's frame.
  const onOver = useCallback(() => setOverOn(true), []);
  const looping = overOn && mode === "loop";
  const isVideo = over?.kind === "video";
  useEffect(() => {
    if (!hero) return;
    if (!looping) {
      setFrame(hero.posterFrame);
      return;
    }
    const total = hero.frames.reduce((s, f) => s + f.ms, 0);
    const t0 = performance.now();
    let timer = 0;
    const tick = () => {
      const v = video.current;
      const elapsed = isVideo && v ? v.currentTime * 1000 : performance.now() - t0;
      const i = frameAt(hero.frames, elapsed);
      setFrame(i);
      let end = Math.floor(elapsed / total) * total;
      for (let k = 0; k <= i; k++) end += hero.frames[k]!.ms;
      const rate = isVideo && v && v.playbackRate > 0 ? v.playbackRate : 1;
      timer = window.setTimeout(tick, Math.max(16, (end - elapsed) / rate + 5));
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [hero, looping, isVideo]);

  const set = hero && box ? setFor(hero, box.w) : null;
  // The picture as framed, then moved so no pin label is cut by the card that overlaps the hero's foot.
  const framed = set && box ? heroLayout(box, set) : null;
  const clear = set && box && framed && geo ? clearOfCard(framed, set, box, geo.cardTop) : null;
  const layout = clear ? clear.cover : framed;
  const place = layout ? { objectPosition: `${layout.x}px ${layout.y}px` } : undefined;
  const fade = clear?.fade ?? null;
  const mediaStyle =
    fade !== null ? { maskImage: `linear-gradient(180deg,#000 ${fade}px,transparent ${fade + 1}px)`, WebkitMaskImage: `linear-gradient(180deg,#000 ${fade}px,transparent ${fade + 1}px)` } : undefined;
  const pins = set && layout && box ? pinBoxes(set.pins, layout, box).filter((p) => fade === null || p.top + p.height <= fade) : [];
  // On wide screens the cue goes where the renderer found the fewest map labels, right of the text.
  const cueAt = hero && set === hero.wide && layout && box ? cueBox(set.cue, layout, box, box.w * 0.55) : null;
  // The page's pieces the tag's place depends on, read again when the box, the text or the tag's text changes.
  const shownValid = hero && frame !== null ? hero.frames[frame]?.valid : undefined;
  useLayoutEffect(() => {
    const el = tagEl.current;
    const m = media.current;
    const c = copyEl.current;
    const s = section.current;
    if (!el || !m || !c || !s || el.offsetWidth === 0) return;
    const mb = m.getBoundingClientRect();
    const cb = c.getBoundingClientRect();
    const inb = (c.offsetParent ?? s).getBoundingClientRect();
    const next = s.nextElementSibling?.getBoundingClientRect();
    const copy = { left: cb.left - mb.left, top: cb.top - mb.top, width: cb.width, height: cb.height };
    const inset = cb.left - inb.left; // the text's distance from the column's edge, the same on the right
    const g: Geo = {
      copy: { left: Math.round(copy.left), top: Math.round(copy.top), width: Math.round(copy.width), height: Math.round(copy.height) },
      colLeft: Math.round(copy.left),
      colRight: Math.round(inb.right - mb.left - inset),
      cardTop: next && next.height > 0 ? Math.round(Math.min(mb.height, next.top - mb.top)) : Math.round(mb.height),
      tag: { w: el.offsetWidth, h: el.offsetHeight },
    };
    setGeo((o) => (sameGeo(o, g) ? o : g));
  }, [box, shownValid, hero]);
  // The map's visible area: right of the text (wide), or under it (phone, where the text spans the column); above the
  // card; inside the page column. The tag takes a corner of it clear of the pins.
  let tagAt: { left: number; top: number; corner: string } | null = null;
  let cue = cueAt;
  if (geo && box) {
    const stacked = geo.copy.width > box.w * 0.6;
    const left = stacked ? geo.colLeft : Math.max(geo.colLeft, geo.copy.left + geo.copy.width + 24);
    const top = stacked ? geo.copy.top + geo.copy.height + 24 : 16;
    const bottom = Math.min(box.h, geo.cardTop) - 4; // flush with the map's foot, just above the card
    const right = box.w - 8; // the map's own right edge, like a map's credits
    const area = { left, top, width: Math.max(geo.tag.w, right - left), height: Math.max(geo.tag.h, bottom - top) };
    // the line keeps clear of the pins (and their pointers), then the hover cue moves off it
    const spot = tagSpot(geo.tag, area, pins.map((p) => ({ ...p, height: p.height + PIN_TAIL })));
    tagAt = spot;
    if (cueAt && set?.cue) cue = cueOffTag(cueAt, { w: set.cue.w, h: set.cue.h }, { left: spot.left, top: spot.top, width: geo.tag.w, height: geo.tag.h }, box);
  }
  const mapHref = hero ? mapViewHref(MAP_URL, hero.mapView) : `${MAP_URL}/`;
  const where = hero?.region.name ? ` at ${hero.region.name}` : "";
  const shown = hero && frame !== null ? hero.frames[frame] : null;

  return (
    <section className={`storm${posterOk ? "" : " storm-bare"}`} ref={section}>
      <div className="storm-media" ref={media} style={mediaStyle}>
        {posterOk && (
          <picture>
            <source media={`(max-width: ${PHONE_MAX}px)`} srcSet={HERO_POSTER_PHONE} />
            <img
              ref={poster}
              className="storm-poster"
              src={HERO_POSTER}
              srcSet={`${HERO_POSTER} ${HERO_WIDE_W}w, ${HERO_POSTER_2X} ${HERO_WIDE_W * 2}w`}
              sizes="100vw"
              alt=""
              fetchPriority="high"
              style={place}
              onError={(e) => {
                // No 2x poster (yet): the 1x one; no poster at all: the plain night background.
                const img = e.currentTarget;
                if (img.currentSrc.includes("poster-2x")) img.srcset = "";
                else setPosterOk(false);
              }}
            />
          </picture>
        )}
        {over?.kind === "video" && (
          <video
            ref={video}
            key={over.src}
            className={`storm-over${overOn ? " on" : ""}`}
            src={over.src}
            muted
            loop
            playsInline
            autoPlay
            preload="auto"
            disablePictureInPicture
            aria-hidden="true"
            style={place}
            onPlaying={onOver}
            onError={toWebp}
          />
        )}
        {over?.kind === "img" && (
          <img key={over.src} className={`storm-over${overOn ? " on" : ""}`} src={over.src} alt="" decoding="async" style={place} onLoad={onOver} />
        )}
      </div>
      <div className="storm-shade" aria-hidden="true" />
      <div className="storm-in wrap">
        <div className="storm-copy" ref={copyEl}>
          {title}
          <p className="storm-sub">Snowfall prediction markets on Solana. Watch the storm roll in, then call it.</p>
          <div className="storm-ctas">
            <a className="btn btn-cta storm-cta" href="#live-markets">
              See live markets
            </a>
            <a className="btn storm-cta storm-cta-2" href={`${MAP_URL}/`} target="_blank" rel="noopener noreferrer">
              Explore the live map →
            </a>
          </div>
          <p className="storm-live" aria-live="polite">
            {live ? (
              <>
                <span className="storm-dot" aria-hidden="true" />
                {live}
              </>
            ) : (
              live === null && "New markets open as storms line up"
            )}
          </p>
          <p className="home-note">Running on Solana devnet</p>
        </div>
      </div>
      {shown && <ForecastTag valid={shown.valid} tagRef={tagEl} at={tagAt} />}
      {/* The map's links come after the text in the page (keyboard and screen readers reach the headline and the
          buttons first) but sit under it: clicks outside the text and buttons reach them. */}
      <div className="storm-hit">
        <a className="storm-open" href={mapHref} target="_blank" rel="noopener noreferrer" aria-label={`Open the POW Map${where} (opens in a new tab)`}>
          <span className="storm-cue" aria-hidden="true" style={cue ? { left: cue.left, top: cue.top, right: "auto" } : undefined}>
            Open map ↗
          </span>
        </a>
        {pins.map((p) => (
          <a
            key={p.ids.join(",")}
            className="storm-pin"
            href={pinHref(MAP_URL, p)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${p.label || "Market"} on the POW Map (opens in a new tab)`}
            style={{ left: p.left, top: p.top, width: p.width, height: p.height }}
          />
        ))}
      </div>
    </section>
  );
}
