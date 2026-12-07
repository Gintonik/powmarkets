// docs/oracle.md §12.1–§12.3 for resort reports without history: the parser fixtures are our own recorded
// snapshots, and the expected values are hand-checked against the page as a person sees it, never produced by the
// parser (§12.1). §11.1 (first sources), §3.9 (report.field / report.stamp / report.tz / publish_lag_min accepted by
// the real loader), §3.8 (record before listing: one snapshot each, recorded 2026-11-30 ≈ 23:23 UTC with the honest
// UA; the 3-day recording happens on the signers), §12.3 item 4 (determinism, twice and in a fresh process), O5.
// Every value and stamp below was read by eye from the recorded bytes (see test/fixtures/sources/resorts/README.md).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ParseResult } from "../../../src/adapter.ts";
import { parserFor } from "../../../src/adapter.ts";
import { parseSourcesText, type SourceEntry } from "../../../src/sources.ts";
import { ORACLE_SRC } from "../../helpers/paths.ts";
import { installOfflineFetch, sha256hex } from "../../helpers/readers.ts";
import {
  R2B_YAML,
  edited,
  RESORT_FIXTURES,
  recorded,
  recordings,
  replaceOnce,
  resortEntries,
  resortEntry,
  withReport,
} from "../../helpers/readers-r2b.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

type Expect = ParseResult;
const v = (day: string, mm: number, stamp: string): Expect => ({
  ok: true,
  days: [{ day, mm, final: true, stamp }],
  stamp,
});
const intra = (stamp: string): Expect => ({ ok: true, days: [], intraday: true, stamp });

interface Fix {
  id: number;
  file: string;
  bytes: number;
  sha256: string;
  fetchedAt: string;
  engine: string;
  parserId: string;
  expect: Expect | "series" | "refused" | "schema";
}

/** The recordings, their pins and the hand-checked results (README.md has the same table). */
const FIX: Record<string, Fix> = {
  "alta-report": {
    id: 100,
    file: "20261130T232305Z-21105a90.html",
    bytes: 182857,
    sha256: "21105a90d9421262bec0f9b15b3c41e51a44ee78ed525e91b6cd5d6dfe162377",
    fetchedAt: "2026-11-30T23:23:05.211Z",
    engine: "json-path@1",
    parserId: "json-path@1#f837110b4caf",
    expect: "series",
  },
  "snowbird-report": {
    id: 101,
    file: "20261130T232314Z-dd31e563.txt",
    bytes: 1761,
    sha256: "dd31e56381ec47f91926ac19014df64d298b53a20431e403bd02c139666ed43c",
    fetchedAt: "2026-11-30T23:23:14.494Z",
    engine: "text-regex@1",
    parserId: "text-regex@1#cc7590fcb146",
    expect: v("2026-11-30", 0, "2026-11-30 05:30:00"),
  },
  "snowbasin-report": {
    id: 104,
    file: "20261130T232357Z-237b9737.html",
    bytes: 691130,
    sha256: "237b9737c9f8bdf4cf60eccc7638cba06ccb493492778e353ff33c724e441aa8",
    fetchedAt: "2026-11-30T23:23:57.672Z",
    engine: "html-fields@1",
    parserId: "html-fields@1#cf33ac989cd2",
    expect: v("2026-11-30", 25, "Nov 30 6:32 AM MT"),
  },
  "copper-report": {
    id: 110,
    file: "20261130T232324Z-5523bf67.txt",
    bytes: 1092,
    sha256: "5523bf6788a44a219b0719717c393af0a574dc3e8173c7de33d0c7710b6860f8",
    fetchedAt: "2026-11-30T23:23:24.515Z",
    engine: "text-regex@1",
    parserId: "text-regex@1#8dcd02b0f307",
    expect: v("2026-11-30", 0, "2026-11-30 05:00:38"),
  },
  "wolfcreek-report": {
    id: 112,
    file: "20261130T232403Z-6b2ec879.html",
    bytes: 134393,
    sha256: "6b2ec87936d6e14ef70f3540749db064c96b4947b4a11003787017928a022e01",
    fetchedAt: "2026-11-30T23:24:03.749Z",
    engine: "html-fields@1",
    parserId: "html-fields@1#e99a915d6356",
    expect: v("2026-11-30", 0, "Nov 30, 2026 - 06:11"),
  },
  "jacksonhole-report": {
    id: 113,
    file: "20261130T232310Z-f9e97717.json",
    bytes: 2952,
    sha256: "f9e97717da289b3e505d2984e059341b5206bddefffd298e516690017e36e1cd",
    fetchedAt: "2026-11-30T23:23:10.212Z",
    engine: "json-path@1",
    parserId: "json-path@1#63fe4d3e2adb",
    expect: v("2026-11-30", 25, "2026-11-30T06:15:00.000-07:00"),
  },
  "sunvalley-report": {
    id: 114,
    file: "20261130T232408Z-786ad167.html",
    bytes: 617760,
    sha256: "786ad16790b682b969c79f597d320a2529692341729811bd6e5c0caa9ba20485",
    fetchedAt: "2026-11-30T23:24:08.596Z",
    engine: "html-fields@1",
    parserId: "html-fields@1#a938a228619c",
    expect: intra("Nov 30, 12:47 PM MT"),
  },
  "stevens-report": {
    id: 115,
    file: "20261130T232334Z-dc7c8a99.html",
    bytes: 407111,
    sha256: "dc7c8a999d7f807d1b79c159b7fb4e62195093d991d3bcab9b97ec5d9f847608",
    fetchedAt: "2026-11-30T23:23:34.634Z",
    engine: "json-path@1",
    parserId: "json-path@1#e6c07969857f",
    expect: v("2026-11-29", 0, "Updated November 29, 2026 at 8:13 AM PST"),
  },
  "whistler-report": {
    id: 117,
    file: "20261130T232328Z-40a19a72.html",
    bytes: 498041,
    sha256: "40a19a72924e1dd39437e2b9ecda5eee74c100aa3cb3f7de47e60f56ab3470c0",
    fetchedAt: "2026-11-30T23:23:28.657Z",
    engine: "json-path@1",
    parserId: "json-path@1#e6c07969857f",
    // tz 2026e: Vancouver is UTC-7 all year from Nov 2026; the recorded "PST" stamp is a schema error (fail-closed)
    expect: "schema",
  },
  "lakelouise-report": {
    id: 120,
    file: "20261130T232413Z-fea46cac.html",
    bytes: 286689,
    sha256: "fea46cacd6e158facb893a8223d72ff3e8c9e67d832d2bf96c9cb2b4797179bc",
    fetchedAt: "2026-11-30T23:24:13.957Z",
    engine: "html-fields@1",
    parserId: "html-fields@1#9929c88de8f8",
    expect: v("2026-11-30", 0, "Monday, November 30, 2026 at 5:05 AM"),
  },
  "bachelor-report": {
    id: 121,
    file: "20261130T232319Z-166c3d74.txt",
    bytes: 1793,
    sha256: "166c3d74357d1b19077a3985ad8d3c6c49dfdf072563a5924baa6f2e449d3ec8",
    fetchedAt: "2026-11-30T23:23:19.399Z",
    engine: "text-regex@1",
    parserId: "text-regex@1#015495bb0d94",
    expect: v("2026-11-30", 0, "2026-11-30 07:00:00"),
  },
  "hirafu-report": {
    id: 300,
    file: "20261130T232340Z-6436abc1.html",
    bytes: 304576,
    sha256: "6436abc1be76dcfd8a2b473821a3a307c7d7f77d0ad094fe7e59f8786371b87f",
    fetchedAt: "2026-11-30T23:23:40.952Z",
    engine: "html-fields@1",
    parserId: "html-fields@1#cb436bcf88e8",
    expect: v("2026-12-01", 10, "2026-12-01T07:10"),
  },
  "tomamu-report": {
    id: 302,
    file: "20261130T232347Z-5f70d427.html",
    bytes: 69334,
    sha256: "5f70d4272b79ba739f0d6c8f6361ae384a7aefbcd29fe647fe0071984dbf1db3",
    fetchedAt: "2026-11-30T23:23:47.356Z",
    engine: "html-fields@1",
    parserId: "html-fields@1#9675ade1f027",
    // R2b review 1: refused (sources.refused.yaml). The page shows 24時間降雪 10 cm, stamp 2026.11.30 17:07 更新.
    expect: "refused",
  },
  "teine-report": {
    id: 303,
    file: "20261130T232352Z-cd41799a.html",
    bytes: 154466,
    sha256: "cd41799a822a5b88c3817ef4413bc64630d1658de3ff2495d77337f84afe0428",
    fetchedAt: "2026-11-30T23:23:52.479Z",
    engine: "html-fields@1",
    parserId: "html-fields@1#115d4bec6bcb",
    expect: v("2026-12-01", 0, "UPDATED 2026.12.01 7:56"),
  },
};
const KEYS = Object.keys(FIX);
/** The resorts whose entries are in sources.r2b.yaml (Tomamu was refused by R2b review 1). */
const LIVE = KEYS.filter((k) => FIX[k]!.expect !== "refused");

describe("R2b fixtures: recordings pinned (§12.1)", () => {
  for (const key of KEYS)
    it(`${key}: one snapshot, exact bytes and sha256, headers from the recording`, () => {
      const f = FIX[key]!;
      const all = recordings(key);
      assert.equal(all.length, 1);
      const r = all[0]!;
      assert.equal(r.file, f.file);
      assert.equal(r.bytes.length, f.bytes);
      assert.equal(sha256hex(r.bytes), f.sha256);
      assert.equal(r.file.slice(17, 25), f.sha256.slice(0, 8), "file name carries sha8");
      assert.equal(r.raw.status, 200);
      assert.equal(r.raw.fetched_at_ms, Date.parse(f.fetchedAt));
      assert.equal(r.raw.url, r.raw.final_url);
      assert.deepEqual(
        Object.keys(r.raw.headers).filter(
          (h) => !["content-type", "content-length", "date", "last-modified", "etag"].includes(h),
        ),
        [],
      );
    });

  it("the README lists every recording with its sha256 and says the backtest is snapshot-based", () => {
    const readme = readFileSync(join(RESORT_FIXTURES, "README.md"), "utf8");
    for (const f of Object.values(FIX)) {
      assert.ok(readme.includes(f.sha256), f.file);
      assert.ok(readme.includes(f.file), f.file);
    }
    assert.match(readme, /PowMarketsOracle\/1\.0 \(\+https:\/\/pow\.markets\)/);
    assert.match(readme, /snapshot-based/);
    assert.match(readme, /record before listing/i);
  });
});

describe("R2b fixtures: the test-only entries (§3.9 parser blocks for resort entries)", () => {
  const entries = resortEntries();
  it("sources.r2b.yaml loads with the real loader and holds exactly these ids", () => {
    assert.deepEqual(
      [...entries.keys()].sort((a, b) => a - b),
      LIVE.map((k) => FIX[k]!.id).sort((a, b) => a - b),
    );
  });
  for (const key of LIVE)
    it(`${key}: automatic, recording, ${FIX[key]!.engine}, parser id pinned`, () => {
      const f = FIX[key]!;
      const e = entries.get(f.id)!;
      assert.equal(e.key, key);
      assert.equal(e.settlement, "auto");
      assert.equal(e.status, "recording");
      assert.equal(e.kind, "resort_report");
      assert.equal(e.parser?.engine, f.engine);
      assert.equal(e.encoding, "utf8");
      const p = parserFor(e);
      assert.ok(p !== null);
      assert.equal(p.id, f.parserId);
      assert.deepEqual(p.requests(e, "2026-11-29", "2026-11-30"), [{ url: e.endpoint }]);
      if (f.expect === "series") {
        assert.equal(e.report, undefined);
        assert.equal(e.publish_lag_min, 540);
        assert.deepEqual(e.day, { tz: "America/Denver", ends_at: "00:00", label: "start" });
      } else {
        const rep = e.report;
        assert.ok(rep !== undefined);
        assert.equal(rep.field, "value");
        assert.equal(rep.stamp, "stamp");
        assert.equal(rep.tz, e.tz);
        assert.equal(rep.stamp_kind, "full");
        assert.equal(e.day.label, "end");
      }
    });
  it("the loader refuses report.field naming a key that is not in parser.extract", () => {
    const text = readFileSync(R2B_YAML, "utf8").replace(/field: value/, "field: new24");
    assert.throws(() => parseSourcesText(text), /not a key of parser\.extract/);
  });
});

describe("R2b fixtures: each recording parses to the hand-checked value and stamp (§12.3 item 1)", () => {
  for (const key of LIVE.filter((k) => FIX[k]!.expect !== "series"))
    it(`${key} → ${JSON.stringify(FIX[key]!.expect)}`, () => {
      const r = recorded(key);
      const e = resortEntry(key);
      const res = parserFor(e)!.parse(e, [r.raw]);
      if (FIX[key]!.expect === "schema") {
        assert.ok(!res.ok);
        assert.equal(res.error, "schema");
      } else assert.deepEqual(res, FIX[key]!.expect);
    });

  it("the two afternoon pages hold real values once the stamp is inside a window: Whistler (re-stamped MST or PDT, 2026e) 1 in, Sun Valley Bald 3 in", () => {
    const wide = (key: string) =>
      withReport(resortEntry(key), { stamp_window: ["00:00", "23:59"] });
    const w = wide("whistler-report");
    // the recorded page prints PST, which Vancouver no longer matches: schema, not a value
    const real = parserFor(w)!.parse(w, [recorded("whistler-report").raw]);
    assert.equal(!real.ok && real.error, "schema");
    for (const z of ["MST", "PDT"]) {
      const raw = edited(recorded("whistler-report").raw, (t) =>
        replaceOnce(
          t,
          '"LastUpdatedText":"Updated November 30, 2026 at 2:01 PM PST"',
          `"LastUpdatedText":"Updated November 30, 2026 at 2:01 PM ${z}"`,
        ),
      );
      assert.deepEqual(
        parserFor(w)!.parse(w, [raw]),
        v("2026-11-30", 25, `Updated November 30, 2026 at 2:01 PM ${z}`),
        z,
      );
    }
    const s = wide("sunvalley-report");
    assert.deepEqual(
      parserFor(s)!.parse(s, [recorded("sunvalley-report").raw]),
      v("2026-11-30", 76, "Nov 30, 12:47 PM MT"),
    );
  });
});

describe("R2b fixtures: Alta's embedded per-day history (§3.4 item 1, §11.1 item 2)", () => {
  const r = recorded("alta-report");
  const e = resortEntry("alta-report");
  const res = parserFor(e)!.parse(e, [r.raw]);
  const days = (() => {
    if (!res.ok) assert.fail(JSON.stringify(res));
    return res.days;
  })();

  /** Independent reference: the raw text's history rows, inches → mm by digit shifting (no engine code). */
  const reference = (() => {
    const text = Buffer.from(r.bytes).toString("utf8");
    const rows = [
      ...text.matchAll(/"reported_at":"(\d{4}-\d\d-\d\d)","new_snow":(\d+(?:\.\d)?)[,}]/g),
    ];
    return rows.map((m) => {
      const [int, frac = "0"] = m[2]!.split(".");
      const tenths = BigInt(int!) * 10n + BigInt(frac);
      return { day: m[1]!, mm: Number((tenths * 254n) / 100n), final: true };
    });
  })();

  it("a series: no stamp, intraday or undated keys", () => {
    assert.ok(res.ok);
    assert.deepEqual(Object.keys(res).sort(), ["days", "ok"]);
  });
  it("50 consecutive days 2026-10-11 … 2026-11-29 (the 30 Nov row is created only at 00:10 on 1 Dec)", () => {
    assert.equal(days.length, 50);
    assert.equal(days[0]!.day, "2026-10-11");
    assert.equal(days[49]!.day, "2026-11-29");
    assert.ok(
      days.every((d) => !("missing" in d)),
      "no gaps in this recording",
    );
  });
  it("hand-checked rows: 1.5 in on 22 Oct, 13.5 on 1 Nov, 19 on 17 Nov, 9.5 on 19 Nov, 11 on 20 Nov, 4 on 28 Nov, 0 on 29 Nov", () => {
    const at = (d: string) => days.find((x) => x.day === d);
    assert.deepEqual(at("2026-10-22"), { day: "2026-10-22", mm: 38, final: true });
    assert.deepEqual(at("2026-11-01"), { day: "2026-11-01", mm: 342, final: true });
    assert.deepEqual(at("2026-11-17"), { day: "2026-11-17", mm: 482, final: true });
    assert.deepEqual(at("2026-11-19"), { day: "2026-11-19", mm: 241, final: true });
    assert.deepEqual(at("2026-11-20"), { day: "2026-11-20", mm: 279, final: true });
    assert.deepEqual(at("2026-11-28"), { day: "2026-11-28", mm: 101, final: true });
    assert.deepEqual(at("2026-11-29"), { day: "2026-11-29", mm: 0, final: true });
    assert.deepEqual(at("2026-11-08"), { day: "2026-11-08", mm: 0, final: true });
  });
  it("equals the independent reference reader row by row", () => {
    assert.equal(reference.length, 50);
    assert.deepEqual(days, reference);
  });
  it("golden totals: 75.0 in over the season so far (= the page's ytd_snow 75), 1898 mm after rounding each day down", () => {
    assert.equal(
      days.reduce((s, d) => s + ("mm" in d ? d.mm : 0), 0),
      1898,
    );
    assert.equal(days.filter((d) => "mm" in d && d.mm > 0).length, 15);
  });
});

describe("R2b fixtures: determinism (§12.3 item 4, O5)", () => {
  const all = (): Record<string, ParseResult> => {
    const out: Record<string, ParseResult> = {};
    for (const key of LIVE) {
      const e: SourceEntry = resortEntry(key);
      out[key] = parserFor(e)!.parse(e, [recorded(key).raw]);
    }
    return out;
  };
  it("twice in this process, identical", () => {
    assert.deepEqual(all(), all());
  });
  it("in a fresh process (another TZ), identical", () => {
    const adapter = pathToFileURL(join(ORACLE_SRC, "adapter.ts")).href;
    const helper = pathToFileURL(join(RESORT_FIXTURES, "../../../helpers/readers-r2b.ts")).href;
    const code = `
      const { parserFor } = await import(${JSON.stringify(adapter)});
      const h = await import(${JSON.stringify(helper)});
      const out = {};
      for (const key of ${JSON.stringify(LIVE)}) {
        const e = h.resortEntry(key);
        out[key] = parserFor(e).parse(e, [h.recorded(key).raw]);
      }
      process.stdout.write(JSON.stringify(out));
    `;
    const p = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      encoding: "utf8",
      env: { ...process.env, TZ: "Asia/Kolkata" },
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(p.status, 0, p.stderr);
    assert.deepEqual(JSON.parse(p.stdout), JSON.parse(JSON.stringify(all())));
  });
});
