// docs/pricing.md §11.4.7, §11.4.8, §11.6 and §11.10 tests 13 and 14: the station gap check (P6)
// through `price` (SNOTEL one request, JMA morning walk with ≥ 1 s between requests), the
// station_gap and near_max blocks, request hosts and fetch options (PO2), all offline.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  H,
  HOSTS,
  UA,
  alyeska,
  assertPricing,
  assertRefused,
  eligibleAnchors,
  fakeNet,
  filesUnder,
  jstDate,
  makeEnv,
  priceArgv,
  pricingFile,
  refPricing,
  runCli,
  runPrice,
  snotelUrlSuffix,
  sounkyo,
  urlParts,
  detUrl,
  ensUrl,
  ENS_MODELS,
  SRC,
  NWAC_SRC,
  type RunResult,
  type Scenario,
  snotelCsv,
} from "../../helpers/pricing.ts";

// The NWAC hosts test names nwac.us: no real request from this file (docs/oracle.md §20.18 test rule).
installOfflineFetch();

async function priced(sc: Scenario) {
  const e = makeEnv();
  const ref = await refPricing(sc, e.tableBytes);
  const r = await runPrice(e, sc);
  assert.equal(r.code, ref.exit, r.all);
  const j = pricingFile(e).json;
  assertPricing(j, ref.file);
  return { e, r, j, ref };
}
const jmaReqs = (r: RunResult) => r.net.reqs.filter((q) => new URL(q.url).hostname === HOSTS.jma);

describe("helper self-check: the reference gap check gives the hand values of test 14", () => {
  const tb = () => makeEnv().tableBytes;
  it("JMA: 16 names 09/06 newest first; 404 on the 5th → 4 held; on the 3rd → 2; near_max limits", async () => {
    const all = await refPricing(sounkyo(), tb());
    assert.deepEqual(all.names.slice(0, 7), [
      "det",
      "ens:ecmwf_ifs025",
      "ens:gfs025",
      "ens:icon_seamless",
      "ens:gem_global",
      "jma:20261201_09",
      "jma:20261201_06",
    ]);
    assert.equal(all.names.length, 21);
    assert.equal(all.names[20], "jma:20261124_06");
    const five = await refPricing(sounkyo({ jmaHeldAfter: "20261127" }), tb());
    assert.equal(five.file.station_check.anchors.length, 4);
    assert.equal(five.file.station_check.held_back_to, "2026-11-27");
    const three = await refPricing(sounkyo({ jmaHeldAfter: "20261129" }), tb());
    assert.equal(three.file.station_check.anchors.length, 2);
    assert.equal(
      (await refPricing(sounkyo({ jma: () => [369.9, 0] }), tb())).file.station_check.latest_mm,
      3699,
    );
  });
  it("SNOTEL: 14 anchors at ALYESKA_NOW, 5 readings each", async () => {
    const r = await refPricing(alyeska(), tb());
    assert.equal(r.file.station_check.anchors.length, 14);
    assert.ok(r.file.station_check.anchors.every((a) => a.n_valid === 5 && a.mm !== null));
  });
});

describe("test 14: SNOTEL gap check", () => {
  it("one GET of the Report Generator CSV; URL ends /-340,0/SNWD::value", async () => {
    const { r } = await priced(alyeska());
    const st = r.net.reqs.filter((q) => new URL(q.url).hostname === HOSTS.snotel);
    assert.equal(st.length, 1);
    const u = st[0]!.url;
    assert.ok(u.endsWith("/-340,0/SNWD::value"), u);
    const p = decodeURIComponent(new URL(u).pathname);
    assert.equal(
      p,
      `/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/1103:AK:SNTL${decodeURIComponent(snotelUrlSuffix)}`,
    );
    assert.equal(new URL(u).protocol, "https:");
  });
  it("a 14-day fixture with 5 readings at each anchor → 14 depths newest first, no block", async () => {
    const { j } = await priced(alyeska());
    const a = j.station_check.anchors;
    assert.equal(a.length, 14);
    assert.equal(a[0]!.local, "2026-11-30 08:00");
    assert.equal(a[0]!.at, "1796058000");
    assert.equal(a[13]!.local, "2026-11-17 08:00");
    for (const x of a) {
      assert.equal(x.n_valid, 5);
      assert.equal(x.why, null);
      assert.ok(x.mm !== null && x.mm >= 762 && x.mm <= 812);
    }
    assert.equal(j.station_check.held_back_to, null);
    assert.equal(j.station_check.latest_mm, a[0]!.mm);
    assert.equal(j.station_check.max_hs_mm, 6000);
    assert.deepEqual(j.blocks, []);
  });
  it("13 anchors when the oldest is more than 14 days back", async () => {
    const now = Date.parse("2026-12-01T18:03:26Z");
    assert.equal(eligibleAnchors(SRC[410]!, now).length, 13);
    const { j } = await priced(alyeska({ nowMs: now }));
    assert.equal(j.station_check.anchors.length, 13);
  });
  it("an anchor 180 min old is eligible, 179 min is not", async () => {
    const a = Date.UTC(2026, 11, 1, 17); // 2026-12-01 08:00 AKST
    const x = await priced(alyeska({ nowMs: a + 180 * 60_000 }));
    assert.equal(x.j.station_check.anchors[0]!.local, "2026-12-01 08:00");
    const y = await priced(alyeska({ nowMs: a + 179 * 60_000 }));
    assert.equal(y.j.station_check.anchors[0]!.local, "2026-11-30 08:00");
  });
  it("one anchor with only 2 readings → why few, block station_gap, exit 3, file written", async () => {
    const a3 = Date.UTC(2026, 10, 28, 17); // the 3rd anchor, 2026-11-28 08:00 AKST
    const sc = alyeska({
      snotel: (at) => (at >= a3 - 2 * H && at <= a3 ? "" : String(30 + (Math.floor(at / H) % 3))),
    });
    const { r, j } = await priced(sc);
    assert.equal(r.code, 3);
    const x = j.station_check.anchors[2]!;
    assert.deepEqual([x.local, x.mm, x.n_valid, x.why], ["2026-11-28 08:00", null, 2, "few"]);
    assert.deepEqual(
      j.blocks.map((b) => b.code),
      ["station_gap"],
    );
    assert.match(j.blocks[0]!.text, /^station has no depth at .*2026-11-28 08:00.*\(.*few.*\)/);
  });
  it("a failed station request is not a run failure: every anchor no_data, block, exit 3, file written", async () => {
    for (const fail of [
      () => new Response("err", { status: 500 }),
      () => new TypeError("fetch failed"),
      () => new Response("garbage,that,is,not,the,csv\n1,2,3\n"),
    ]) {
      const sc = alyeska({ respond: (n) => (n === "snotel" ? fail() : undefined) });
      const e = makeEnv();
      const r = await runPrice(e, sc);
      assert.equal(r.code, 3, r.all);
      const j = pricingFile(e).json;
      assert.ok(j.station_check.anchors.length >= 13);
      for (const x of j.station_check.anchors) assert.deepEqual([x.mm, x.why], [null, "no_data"]);
      assert.equal(j.station_check.latest_mm, null);
      assert.deepEqual(
        j.blocks.map((b) => b.code),
        ["station_gap"],
      );
    }
  });
  it("a station response is hashed and listed even when it fails the reader or the status", async () => {
    const sc = alyeska({
      respond: (n) => (n === "snotel" ? new Response("err", { status: 503 }) : undefined),
    });
    const { j } = await priced(sc);
    const last = j.responses[j.responses.length - 1]!;
    assert.equal(last.status, 503);
    assert.equal(new URL(last.url).hostname, HOSTS.snotel);
  });
});

describe("§11.14 A8: SNOTEL depth header (regression)", () => {
  const withHeader = (header: string) =>
    alyeska({
      respond: (n) => {
        if (n !== "snotel") return undefined;
        const body = snotelCsv(alyeska()).replace("Date,Snow Depth (in)", header);
        return new Response(body);
      },
    });
  it("`Snow Depth (cm)` on an `in` source → body rejected: every anchor no_data, station_gap, exit 3", async () => {
    const e = makeEnv();
    const r = await runPrice(e, withHeader("Date,Snow Depth (cm)"));
    assert.equal(r.code, 3, r.all);
    const j = pricingFile(e).json;
    for (const x of j.station_check.anchors) assert.deepEqual([x.mm, x.why], [null, "no_data"]);
    assert.deepEqual(
      j.blocks.map((b) => b.code),
      ["station_gap"],
    );
  });
  it("`SNWD` and `Snow Depth (in)` headers are accepted on an `in` source", async () => {
    const a = await priced(withHeader("Date,SNWD"));
    assert.deepEqual(a.j.blocks, []);
    const b = await priced(alyeska());
    assert.deepEqual(b.j.blocks, []);
  });
});

describe("test 14: JMA gap check (Sounkyo)", () => {
  it("8 held mornings → 16 requests, `09` then `06` per date, newest first; ≥ 1 s apart; no block", async () => {
    const { r, j } = await priced(sounkyo());
    const q = jmaReqs(r);
    assert.equal(q.length, 16);
    const want: string[] = [];
    for (let d = 0; d < 8; d++) {
      const date = jstDate(Date.UTC(2026, 10, 30, 23) - d * 24 * H);
      want.push(`${date}_09`, `${date}_06`);
    }
    assert.deepEqual(
      q.map((x) => /(\d{8}_\d{2})\.json$/.exec(x.url)?.[1]),
      want,
    );
    assert.equal(want[0], "20261201_09");
    for (let k = 1; k < q.length; k++)
      assert.ok(
        q[k]!.t - q[k - 1]!.t >= 1000,
        `JMA requests ${k - 1}→${k}: ${q[k]!.t - q[k - 1]!.t} ms`,
      );
    assert.equal(j.station_check.anchors.length, 8);
    assert.equal(j.station_check.anchors[0]!.local, "2026-12-01 08:00");
    for (const x of j.station_check.anchors) assert.equal(x.n_valid, 5);
    assert.equal(j.station_check.held_back_to, null);
    assert.deepEqual(j.blocks, []);
    assert.ok(r.net.reqs.length <= 5 + 16);
  });
  it("a 404 on the 5th morning stops the walk: 4 checked, held_back_to = that date, no block", async () => {
    const fifth = jstDate(Date.UTC(2026, 10, 30, 23) - 4 * 24 * H); // 20261127
    const { r, j } = await priced(sounkyo({ jmaHeldAfter: fifth }));
    assert.equal(jmaReqs(r).length, 9);
    assert.equal(j.station_check.anchors.length, 4);
    assert.equal(j.station_check.held_back_to, "2026-11-27");
    assert.deepEqual(j.blocks, []);
    assert.equal(r.code, 0);
  });
  // §11.14 A16.1 supersedes the block code: fewer than 3 mornings checked blocks as `no_data`
  it("a 404 on the 3rd morning → 2 checked → block `no_data`", async () => {
    const third = jstDate(Date.UTC(2026, 10, 30, 23) - 2 * 24 * H);
    const { r, j } = await priced(sounkyo({ jmaHeldAfter: third }));
    assert.equal(r.code, 3);
    assert.equal(j.station_check.anchors.length, 2);
    assert.deepEqual(
      j.blocks.map((b) => b.code),
      ["no_data"],
    );
  });
  it("a 500 on one block → that anchor no_data, block, exit 3, file written, the 500 listed", async () => {
    const second = jstDate(Date.UTC(2026, 10, 30, 23) - 24 * H);
    const sc = sounkyo({
      respond: (n) =>
        n === `jma:${second}_06` ? new Response("oops", { status: 500 }) : undefined,
    });
    const { r, j } = await priced(sc);
    assert.equal(r.code, 3);
    assert.equal(jmaReqs(r).length, 16, "a 500 does not stop the walk");
    const x = j.station_check.anchors[1]!;
    assert.deepEqual([x.mm, x.why], [null, "no_data"]);
    assert.deepEqual(
      j.blocks.map((b) => b.code),
      ["station_gap"],
    );
    assert.ok(j.responses.some((y) => y.status === 500));
  });
  it("near_max: latest_mm = max_hs_mm − 300 → block; − 301 → none", async () => {
    const a = await priced(sounkyo({ jma: () => [370, 0] }));
    assert.equal(a.j.station_check.latest_mm, 3700);
    assert.deepEqual(a.j.blocks, [
      {
        code: "near_max",
        text: "snow depth 3700 mm is within 300 mm of the sensor maximum 4000 mm",
      },
    ]);
    assert.equal(a.r.code, 3);
    const b = await priced(sounkyo({ jma: () => [369.9, 0] }));
    assert.equal(b.j.station_check.latest_mm, 3699);
    assert.deepEqual(b.j.blocks, []);
  });
  // A16.1: the station_gap here now comes from a gap in the last 3 mornings (a 500 on the 2nd), not
  // from a 404 on the 3rd morning (which is `no_data` now)
  it("PO7: every block is listed, in the §11.4.8 order (warm, small, station_gap, near_max)", async () => {
    const second = jstDate(Date.UTC(2026, 10, 30, 23) - 24 * H);
    const sc = sounkyo({
      respond: (n) =>
        n === `jma:${second}_06` ? new Response("oops", { status: 500 }) : undefined,
      jma: () => [380, 0],
      det: {
        ecmwf_ifs025: { snow: () => 0.01, precip: () => 1, temp: () => 2 },
        gfs_seamless: { snow: () => 0.01, precip: () => 1, temp: () => 2 },
        icon_seamless: { snow: () => 0.01, precip: () => 1, temp: () => 2 },
        gem_seamless: { snow: () => 0.01, precip: () => 1, temp: () => 2 },
      },
    });
    const { r, j } = await priced(sc);
    assert.equal(r.code, 3);
    // §11.14 A20.3: the two fair-line blocks are appended after these (this tiny warm forecast has both)
    assert.deepEqual(
      j.blocks.map((b) => b.code),
      ["warm", "small", "station_gap", "near_max", "fair_line_off", "fair_line_under_10cm"],
    );
    assert.equal(j.decision, "do_not_open");
    for (const c of ["warm", "small", "station_gap", "near_max"])
      assert.ok(r.out[0]!.includes(c), r.out[0]);
  });
});

describe("test 13 / PO2: hosts, https only, fetch options", () => {
  const check = (r: RunResult, station: string) => {
    const allowed = [HOSTS.det, HOSTS.ens, station];
    for (const q of r.net.reqs) {
      const u = new URL(q.url);
      assert.ok(allowed.includes(u.hostname), `host ${u.hostname}`);
      assert.equal(u.protocol, "https:");
      assert.equal(u.port, "");
      assert.equal(u.username + u.password, "");
      const init: RequestInit = q.init ?? {};
      assert.equal(init.redirect, "error", "redirect: error");
      assert.ok(init.method === undefined || init.method === "GET");
      assert.ok(init.signal instanceof AbortSignal, "a timeout signal");
      const h = new Headers(init.headers);
      assert.equal(h.get("user-agent"), UA);
      assert.equal(h.get("cookie"), null);
      assert.equal(init.body ?? null, null);
    }
  };
  it("SNOTEL run: det, 4 ensembles (fixed order), station; only the three hosts", async () => {
    const { r } = await priced(alyeska());
    check(r, HOSTS.snotel);
    const s = SRC[410]!;
    assert.equal(r.net.reqs.length, 6);
    assert.deepEqual(urlParts(r.net.reqs[0]!.url), urlParts(detUrl(s, "2026-12-02", "2026-12-05")));
    ENS_MODELS.forEach((m, k) => {
      assert.deepEqual(
        urlParts(r.net.reqs[1 + k]!.url),
        urlParts(ensUrl(s, m, "2026-12-02", "2026-12-05")),
      );
    });
  });
  it("JMA run: only api.open-meteo.com, ensemble-api.open-meteo.com, www.jma.go.jp", async () => {
    const { r } = await priced(sounkyo());
    check(r, HOSTS.jma);
  });
  it("NWAC run (§11.14 A21): det, 4 ensembles, one nwac.us request; the file equals the reference; only api.open-meteo.com, ensemble-api.open-meteo.com, nwac.us", async () => {
    const e = makeEnv(undefined, "sources-nwac.yaml");
    const sc = alyeska({
      source: NWAC_SRC[412]!,
      wsLocal: "2026-12-06 08:00",
      weLocal: "2026-12-08 08:00",
      nowMs: Date.UTC(2026, 11, 4, 22, 30),
    });
    const ref = await refPricing(sc, e.tableBytes, { region: "PNW" });
    const r = await runPrice(e, sc, ["--region", "PNW"]);
    assert.equal(r.code, ref.exit, r.all);
    assertPricing(pricingFile(e).json, ref.file);
    check(r, HOSTS.nwac);
    assert.equal(r.net.reqs.length, 6);
    assert.equal(new URL(r.net.reqs[5]!.url).hostname, HOSTS.nwac);
  });
  it("a source whose allowed_hosts lacks the station host → refused before any request", async () => {
    // The sources loader itself pins nrcs-snotel to wcc.sc.egov.usda.gov, so such an entry is refused
    // as `config: …`; either refusal is fine, as long as no request is made.
    const e = makeEnv(undefined, "sources-badhost.yaml");
    const sc = alyeska();
    const r = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: sc.nowMs });
    const line = assertRefused(r, "");
    assert.ok(
      /host wcc\.sc\.egov\.usda\.gov is not in allowed_hosts of source 410|config: /.test(line),
      line,
    );
    assert.equal(r.net.reqs.length, 0);
    assert.deepEqual(filesUnder(e.records), []);
  });
});
