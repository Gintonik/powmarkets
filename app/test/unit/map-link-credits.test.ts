// Worldwide launch: every market page links to the POW Map at the resort, and the docs credit
// every data network we read (switched on one by one as readers go live).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mapLinkFor, mapThumbFor } from "../../src/lib/map-link.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const BASE = "https://map.pow.markets";

describe("POW Map link on the market page", () => {
  it("opens the market's card at the resort point, zoom 10", () => {
    const m = { market_id: "3", phase: "open", resort_point: { lat: 47.745, lon: -121.089 } };
    assert.equal(mapLinkFor(BASE, m), "https://map.pow.markets/?market=3#view=10/47.7450/-121.0890");
  });
  it("finished markets keep the link; a called-off one only centres the view (it is not drawn on the map)", () => {
    const p = { lat: 43.6, lon: 142.9 };
    assert.equal(mapLinkFor(BASE, { market_id: "2", phase: "settled_yes", resort_point: p }), `${BASE}/?market=2#view=10/43.6000/142.9000`);
    assert.equal(mapLinkFor(BASE, { market_id: "2", phase: "called_off", resort_point: p }), `${BASE}/#view=10/43.6000/142.9000`);
  });
  it("no resort point (rules not confirmed): no link", () => {
    assert.equal(mapLinkFor(BASE, { market_id: "9", phase: "open", resort_point: null }), null);
    assert.equal(mapLinkFor(BASE, { market_id: "9", phase: "open" }), null);
  });
  it("the page uses the resort point only (never the station), in a new tab, on every phase", () => {
    const p = read("src/pages/m/index.tsx");
    assert.match(p, /const mapHref = m\.listed === false \? null : mapLinkFor\(MAP_URL, m\);/);
    // the map card further down is the page's map link; the top box has none (cluttered)
    assert.match(p, /\{mapHref && mapThumb && <MapThumb key=\{mapThumb\} href=\{mapHref\} /);
    assert.doesNotMatch(p, /See it on the POW Map/);
    const l = read("src/lib/map-link.ts");
    assert.match(l, /m\.resort_point/);
    assert.doesNotMatch(l, /\.station\b/);
  });
});

describe("map thumbnail on the market page", () => {
  it("the server-rendered picture at the resort; a new URL each hour; none without a resort point", () => {
    const m = { market_id: "3", resort_point: { lat: 47.745, lon: -121.089 } };
    assert.equal(mapThumbFor(BASE, m, 1_796_392_800), "https://map.pow.markets/data/thumbs/3.webp?h=498998");
    assert.equal(mapThumbFor(BASE, m, 1_796_392_800 + 3599), "https://map.pow.markets/data/thumbs/3.webp?h=498998");
    assert.equal(mapThumbFor(BASE, { ...m, resort_point: null }, 0), null);
    assert.equal(mapThumbFor(BASE, { ...m, market_id: "../x" }, 0), null);
  });
  it("links to the map, hides itself when the file is missing, and carries the map's credits", () => {
    const t = read("src/components/MapThumb.tsx");
    assert.match(t, /<a href=\{href\} target="_blank" rel="noopener noreferrer"/);
    assert.match(t, /onError=\{\(\) => setFailed\(true\)\}/);
    assert.match(t, /if \(failed\) return null;/);
    // eager, in a box sized before it loads (a lazy one was never fetched on the live site)
    assert.doesNotMatch(t, /loading=/);
    assert.match(t, /width=\{1280\} height=\{560\}/);
    assert.match(read("src/styles/pow.css"), /\.map-thumb>a\{[^}]*aspect-ratio:1280\/560/);
    for (const credit of ["OpenFreeMap", "© OpenMapTiles", "© OpenStreetMap contributors", "OpenSkiMap", "Mapzen", "ECMWF"])
      assert.ok(t.includes(credit), credit);
    const p = read("src/pages/m/index.tsx");
    assert.match(p, /const mapThumb = mapThumbFor\(MAP_URL, m, clockS\);/);
    assert.match(p, /\{mapHref && mapThumb && <MapThumb key=\{mapThumb\} href=\{mapHref\} src=\{mapThumb\} resort=\{n\.name\} \/>\}/);
  });
  it("the site's CSP allows images from the map", () => {
    assert.match(read("scripts/csp.mjs"), /"img-src 'self' data: blob: https:\/\/map\.pow\.markets"/);
  });
  it("the renderer centres on the resort point, never a station, and hides the map's own UI", () => {
    const r = readFileSync(APP + "../scripts/map-thumbs.py", "utf8");
    assert.match(r, /p = m\.get\("resort_point"\)/);
    assert.doesNotMatch(r, /station"\)|\["station"\]/);
    assert.match(r, /#view=\{zoom:g\}\/\{lat:\.4f\}\/\{lon:\.4f\}/);
    assert.match(r, /header\.brand,#key,#status,#panel,\.bottom,\.maplibregl-control-container\{display:none!important\}/);
    assert.match(r, /os\.replace\(tmp,/);
    // images of markets no longer listed (hidden) are deleted, never on an empty list
    // never leaves a browser behind: its own process group, Browser.close, then kill the group (2026-12-04)
    assert.match(r, /start_new_session=True/);
    assert.match(r, /os\.killpg\(proc\.pid, signal\.SIGKILL\)/);
    assert.match(r, /finally:\s+close_browser\(proc, page\)/);
    assert.match(r, /def prune\(out: str, keep: set\) -> list:/);
    assert.match(r, /if not keep:\s+return \[\]/);
  });
});
