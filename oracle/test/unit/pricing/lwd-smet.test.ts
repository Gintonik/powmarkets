// docs/pricing.md A27 for the lwd-smet network (docs/oracle.md §20.23): the plan (two hosts, key pattern, units, gz,
// consent), the generic round check (one URL = the entry endpoint, fetched once for all three anchors, gunzipped by
// the oracle's reader), anchors equal to the independent script, a rejected body gives no_data, and the station key.
// Saved bodies only; no network. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { NETWORK_PLANS, planOf } from "../../../tools/opening-odds/networks.ts";
import { STATION_KEY_RE } from "../../../tools/opening-odds/schema.ts";
import {
  roundCheck,
  roundNetwork,
  roundUrls,
  type Getter,
} from "../../../tools/opening-odds/station.ts";
import { decodeStationBody } from "../../../tools/opening-odds/util.ts";
import { CONSENT_NETWORKS, DEPTH_ONLY_NETWORKS } from "../../../src/sources.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  ANCHORS,
  OOE,
  SBG,
  TIROL,
  VOR,
  endpointOf,
  gzFixture,
  textFixture,
} from "../../helpers/lwd-smet.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const DAY = { tz: "Europe/Vienna", ends_at: "08:00", label: "end" as const };
const NOW = Date.parse("2026-12-05T04:00:00Z");
const input = (id: string, endpoint: string) => ({
  stationId: id,
  units: "cm" as const,
  day: DAY,
  dataTz: null,
  nowMs: NOW,
  maxHsMm: 4000,
  network: roundNetwork("lwd-smet"),
  endpoint,
  mscId: undefined,
});
const noSleep = () => Promise.resolve();

describe("A27 lwd-smet: the plan", () => {
  it("covers the oracle's depth network list (completeness) with both hosts, cm, gz, consent", () => {
    assert.ok(DEPTH_ONLY_NETWORKS.includes("lwd-smet"));
    const p = planOf("lwd-smet")!;
    assert.deepEqual([...p.hosts!], ["wiski.tirol.gv.at", "lawinen.at"]);
    assert.deepEqual([...p.units], ["cm"]);
    assert.equal(p.check, "round");
    assert.equal(p.gz, true);
    assert.equal(p.consent, true);
    assert.deepEqual(Object.keys(NETWORK_PLANS).sort(), [...DEPTH_ONLY_NETWORKS].sort());
    assert.ok(Object.isFrozen(p));
  });
  it("the consent flag is the plan's and follows sources.ts CONSENT_NETWORKS (the one list): every consent network carries it, the others do not", () => {
    for (const n of Object.keys(NETWORK_PLANS))
      assert.equal(
        planOf(n)!.consent === true,
        CONSENT_NETWORKS.some((c) => c === n),
        n,
      );
    assert.deepEqual([...CONSENT_NETWORKS].sort(), [
      "arpav",
      "avalanche-canada",
      "lwd-bayern",
      "lwd-smet",
      "nwac",
    ]);
  });
  it("the station key lwd-smet:<ID> (4-5 letters and a digit) is valid, others are not", () => {
    for (const k of ["lwd-smet:SAUL2", "lwd-smet:ZURS1", "lwd-smet:AXLIZ1"])
      assert.ok(STATION_KEY_RE.test(k), k);
    for (const k of [
      "lwd-smet:saul2",
      "lwd-smet:SAU2",
      "lwd-smet:SAULLL2",
      "lwd-smet:",
      "lwd-smet:SAUL2x",
    ])
      assert.ok(!STATION_KEY_RE.test(k), k);
  });
  it("the plan's hosts are the hosts of the oracle's endpoint builder", () => {
    const hosts = [TIROL, VOR, SBG, OOE].map((s) => new URL(endpointOf(s, "SAUL2")).host);
    for (const h of hosts) assert.ok(planOf("lwd-smet")!.hosts!.includes(h), h);
  });
});

describe("A27 lwd-smet: round URLs and the check on real files", () => {
  it("one URL (the entry endpoint) for every anchor; another host, http or a foreign URL is refused", () => {
    for (const [svc, id] of [
      [TIROL, "SAUL2"],
      [VOR, "ZURS1"],
      [SBG, "ZWOE1"],
      [OOE, "KATR1"],
    ] as const) {
      const ep = endpointOf(svc, id);
      assert.deepEqual(roundUrls(input(id, ep), Date.parse("2026-12-04T07:00:00Z")), [ep]);
    }
    for (const bad of [
      "http://wiski.tirol.gv.at/lawine/grafiken/smet/woche/SAUL2.smet.gz",
      "https://example.org/smet/woche/SAUL2.smet.gz",
      "https://user@lawinen.at/smet/vor/woche/ZURS1.smet.gz",
    ])
      assert.throws(
        () => roundUrls(input("SAUL2", bad), Date.parse("2026-12-04T07:00:00Z")),
        /round URL|host/,
      );
  });
  for (const id of ["SAUL2", "SGIG2", "ZURS1", "KATR1"]) {
    it(`${id}: anchors of the newest three mornings equal the independent script, with ONE request`, async () => {
      const svc = id === "ZURS1" ? VOR : id === "KATR1" ? OOE : TIROL;
      const ep = endpointOf(svc, id);
      const urls: string[] = [];
      const get: Getter = (_n, url) => {
        urls.push(url);
        return Promise.resolve({ status: 200, text: decodeStationBody(gzFixture(id), true) });
      };
      const sc = await roundCheck(get, noSleep, input(id, ep));
      assert.deepEqual(urls, [ep]);
      const want = new Map(ANCHORS[id]!.map(([d, mm]) => [d, mm]));
      assert.equal(sc.anchors.length, 3);
      for (const a of sc.anchors) {
        assert.equal(a.why, null, JSON.stringify(a));
        assert.equal(a.mm, want.get(a.local.slice(0, 10)), `${id} ${a.local}`);
      }
    });
  }
  it("LECH1 (dead sensor, all nodata): every morning is no data, never 0", async () => {
    const ep = endpointOf(VOR, "LECH1");
    const get: Getter = () =>
      Promise.resolve({ status: 200, text: decodeStationBody(gzFixture("LECH1"), true) });
    const sc = await roundCheck(get, noSleep, input("LECH1", ep));
    assert.ok(
      sc.anchors.every((a) => a.mm === null),
      JSON.stringify(sc.anchors),
    );
  });
  it("a rejected body (not gzip, a 404, another station's file) makes the anchors no_data", async () => {
    const ep = endpointOf(TIROL, "SAUL2");
    for (const res of [
      { status: 200, text: decodeStationBody(Buffer.from("SMET 1.2 ASCII\n"), true) },
      { status: 404, text: null },
      { status: 200, text: textFixture("SGIG2") },
    ]) {
      const sc = await roundCheck(() => Promise.resolve(res), noSleep, input("SAUL2", ep));
      assert.ok(
        sc.anchors.every((a) => a.mm === null),
        JSON.stringify(sc.anchors),
      );
    }
  });
  it("decodeStationBody: gz bodies decode only with gz = true; a bomb gives null", () => {
    assert.equal(decodeStationBody(gzFixture("SAUL2"), true), textFixture("SAUL2"));
    assert.equal(decodeStationBody(Buffer.from("not gzip"), true), null);
  });
});
