// docs/oracle.md §20.23 "fast station setup (§21): lwd-smet-tirol.yaml, lwd-smet-vorarlberg.yaml, lwd-smet-salzburg.yaml,
// lwd-smet-oberoesterreich.yaml, parser id depth-lwd-smet@1": the four shipped formats load beside the others, each pins
// exactly its host and endpoint template, the station-depth engine reads a real file like the settlement engine, and
// station setup never fetches (the fetch guard needs consent). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { STATION_DEPTH_ENGINES } from "../../../src/engines/station-depth/v1.ts";
import { expandUrls, loadFormats } from "../../../src/stations.ts";
import { loadSources } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  OOE,
  REAL_FETCHED_AT,
  SBG,
  TIROL,
  TIROL_AUTO_ID,
  VOR,
  endpointOf,
  gzFixture,
  lwdAutoEntry,
  lwdDoc,
  mmOfM,
  parseSmet,
  rawResponse,
  textFixture,
  type Service,
} from "../../helpers/lwd-smet.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

type Fmt = Record<string, unknown>;
const formats = loadFormats(join(ORACLE_ROOT, "station-formats")) as unknown as Map<string, Fmt>;
const BY: [Service, string, string, string, string][] = [
  [TIROL, "lwd-smet-tirol", "wiski.tirol.gv.at", "SAUL2", "LWD Tirol"],
  [VOR, "lwd-smet-vorarlberg", "lawinen.at", "ZURS1", "LWD Vorarlberg"],
  [SBG, "lwd-smet-salzburg", "lawinen.at", "ZWOE1", "LWD Salzburg"],
  [OOE, "lwd-smet-oberoesterreich", "lawinen.at", "KATR1", "LWD Oberösterreich"],
];

describe("§20.23 the shipped station formats", () => {
  it("all four load beside the others", () => {
    const names = [...formats.values()].map((f) => f["name"]);
    for (const [, n] of BY) assert.ok(names.includes(n), String(names));
    for (const n of ["nwac", "suedtirol-meteo", "slf-imis", "snotel"]) assert.ok(names.includes(n));
  });
  for (const [svc, name, host, id, alias] of BY) {
    const f = (): Fmt => [...formats.values()].find((x) => x["name"] === name)!;
    it(`${name}: engine, units, one host, id pattern, data_url = the endpoint`, () => {
      assert.equal(f()["engine"], "depth-lwd-smet@1");
      assert.equal(f()["measures"], "depth");
      assert.equal(f()["units"], "cm");
      assert.deepEqual(f()["hosts"], [host]);
      assert.equal(f()["settle_ok"], false);
      assert.deepEqual(f()["time"], { payload: "utc" });
      assert.ok((f()["networks"] as string[]).includes(alias));
      assert.deepEqual(
        expandUrls(String(f()["data_url"]), { id, tz: "Europe/Vienna", now_ms: REAL_FETCHED_AT }),
        [endpointOf(svc, id)],
      );
      const sid = f()["station_id"] as { pattern: string; max_len: number };
      assert.ok(new RegExp(sid.pattern).test(id));
      for (const bad of ["saul2", "SAU2", "SAULLL2", "SAUL2x"])
        assert.ok(!new RegExp(sid.pattern).test(bad));
    });
  }
  it("network aliases are unique across the four files", () => {
    const seen = new Set<string>();
    for (const [, name] of BY) {
      const f = [...formats.values()].find((x) => x["name"] === name)!;
      for (const n of f["networks"] as string[]) {
        const k = n.trim().toLowerCase();
        assert.ok(!seen.has(k), k);
        seen.add(k);
      }
    }
  });
});

describe("§20.23 the station-depth engine reads a real file like settlement", () => {
  const d = lwdDoc([lwdAutoEntry("tirol")]);
  const w = writeDepthSources(makeTmpDir("lwd-station-src"), d, lockFor(d));
  const src = loadSources(w.sources, w.lock).get(TIROL_AUTO_ID)!;
  const eng = STATION_DEPTH_ENGINES.get("depth-lwd-smet@1");
  it("registered; extract must be exactly { field: HS }", () => {
    assert.ok(eng);
    assert.throws(() => eng.create({ field: "snow" }), /extract/);
    assert.throws(() => eng.create({}), /extract/);
  });
  it("SAUL2: the newest reading is the last valid row, in whole mm", () => {
    const p = eng!.create({ field: "HS" });
    const r = p.parse(src, [rawResponse(gzFixture("SAUL2"), src.endpoint, REAL_FETCHED_AT)]);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.ok);
    const last = parseSmet(textFixture("SAUL2")).rows.at(-1)!;
    const day = r.days[0];
    assert.ok(day !== undefined && "mm" in day);
    assert.equal(day.mm, mmOfM(last.hs));
  });
  it("a response for another URL than the entry endpoint fails (a valid file of the same service, another station's URL)", () => {
    const p = eng!.create({ field: "HS" });
    const other = endpointOf(TIROL, "SGIG2");
    assert.equal(p.parse(src, [rawResponse(gzFixture("SAUL2"), other, REAL_FETCHED_AT)]).ok, false);
    assert.equal(
      p.parse(src, [rawResponse(gzFixture("SAUL2"), src.endpoint, REAL_FETCHED_AT)]).ok,
      true,
    );
  });
  it("a redirect, a wrong content type and a plain body fail, never a value", () => {
    const p = eng!.create({ field: "HS" });
    const gz = gzFixture("SAUL2");
    assert.equal(
      p.parse(src, [
        rawResponse(gz, src.endpoint, REAL_FETCHED_AT, { finalUrl: endpointOf(TIROL, "SGIG2") }),
      ]).ok,
      false,
    );
    assert.equal(
      p.parse(src, [
        rawResponse(gz, src.endpoint, REAL_FETCHED_AT, { contentType: "application/json" }),
      ]).ok,
      false,
    );
    assert.equal(
      p.parse(src, [rawResponse(Buffer.from(textFixture("SAUL2")), src.endpoint, REAL_FETCHED_AT)])
        .ok,
      false,
    );
    assert.equal(
      p.parse(src, [rawResponse(gz, src.endpoint, REAL_FETCHED_AT, { status: 404 })]).ok,
      false,
    );
  });
  it("LECH1 (all nodata) is empty, not zero", () => {
    const d2 = lwdDoc([lwdAutoEntry("vor")]);
    const w2 = writeDepthSources(makeTmpDir("lwd-station-src2"), d2, lockFor(d2));
    const e2 = [...loadSources(w2.sources, w2.lock).values()].find(
      (e) => e.station?.network === "lwd-smet",
    )!;
    const e3 = {
      ...e2,
      station: { ...e2.station!, station_id: "LECH1" },
      endpoint: endpointOf(VOR, "LECH1"),
    };
    const r = eng!
      .create({ field: "HS" })
      .parse(e3, [rawResponse(gzFixture("LECH1"), e3.endpoint, REAL_FETCHED_AT)]);
    assert.equal(r.ok, false);
  });
});
