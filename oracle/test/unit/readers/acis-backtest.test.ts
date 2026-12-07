// docs/oracle.md §12 (backtests on recorded files; ≥ 3 winters), §11.2 (`acis-stndata@1`; Brighton 427846,
// Alyeska 500243), §3.7 (inches, exact, floor once), §12.3 item 4 (determinism), O3, O5. Fixtures: the REAL
// ACIS StnData replies (snow with add "t", 2022-10-01 to 2026-11-30) recorded once on 2026-11-30
// (test/fixtures/sources/acis/README.md). Expected values come from an independent reference reader in
// this file (JSON.parse + digit arithmetic, no code under test) and from golden winter totals computed with
// a separate Python script at recording time.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DayValue, ParseResult } from "../../../src/adapter.ts";
import { parse, parseBacktest } from "../../../src/engines/acis-stndata/v1.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { ORACLE_SRC } from "../../helpers/paths.ts";
import { installOfflineFetch, sha256hex } from "../../helpers/readers.ts";
import {
  ACIS_FIXTURES,
  acisResponse,
  alyeskaEntry,
  brightonEntry,
} from "../../helpers/readers-r2a.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

type Season = [string, number, number, number, number, number]; // [season, days, M, T, sum mm, max mm]
interface Fixture {
  file: string;
  sha256: string;
  fetchedAt: string;
  entry: (over?: Partial<SourceEntry>) => SourceEntry;
  sid: string;
  obsHour: number; // the hour reported for Nov 2026 (earlier rows: 0, not recorded)
  seasons: Season[];
}

const FIXTURES: Fixture[] = [
  {
    file: "StnData_427846_2022-10-01_2026-11-30.json",
    sha256: "ed6913332f180ff698da2dd3644099bfad601ec08df9eabbf5d3ac7d761f6219",
    fetchedAt: "2026-11-30T21:59:10Z",
    entry: brightonEntry,
    sid: "427846",
    obsHour: 10,
    seasons: [
      ["2022/2023", 151, 4, 7, 11180, 510],
      ["2023/2024", 152, 2, 9, 7387, 342],
      ["2024/2025", 151, 2, 3, 5934, 383],
      ["2025/2026", 151, 1, 9, 3941, 411],
    ],
  },
  {
    file: "StnData_500243_2022-10-01_2026-11-30.json",
    sha256: "aaec97c7adefb11ba59fda45e763b4eb2b08129be6d10529b92f69fcd7b8793f",
    fetchedAt: "2026-11-30T21:59:14Z",
    entry: alyeskaEntry,
    sid: "500243",
    obsHour: 6,
    seasons: [
      ["2022/2023", 151, 0, 0, 3784, 355],
      ["2023/2024", 152, 0, 0, 4810, 406],
      ["2024/2025", 151, 2, 0, 1801, 406],
      ["2025/2026", 151, 0, 0, 2174, 254],
    ],
  },
];

const bytes = (f: Fixture) => new Uint8Array(readFileSync(join(ACIS_FIXTURES, f.file)));
const raw = (f: Fixture) => acisResponse(bytes(f), { fetched_at_ms: Date.parse(f.fetchedAt) });

type Ref = { day: string; mm: number | null; trace: boolean; obs: number };

/** Independent reference reader: JSON.parse, then inches text → mm via integer tenths × 254 / 100. */
function reference(f: Fixture): Ref[] {
  const j = JSON.parse(Buffer.from(bytes(f)).toString("utf8")) as {
    meta: { sids: string[]; name: string };
    data: [string, [string, number]][];
  };
  assert.deepEqual(Object.keys(j), ["meta", "data"]);
  assert.ok(j.meta.sids.includes(`${f.sid} 2`));
  return j.data.map(([day, [v, obs]]) => {
    if (v === "M") return { day, mm: null, trace: false, obs };
    if (v === "T") return { day, mm: 0, trace: true, obs };
    const m = /^(\d+)\.(\d)$/.exec(v);
    assert.ok(m, `unexpected value ${v}`);
    const tenths = BigInt(m[1]!) * 10n + BigInt(m[2]!);
    return { day, mm: Number((tenths * 254n) / 100n), trace: false, obs };
  });
}

function season(day: string): string | null {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  if (m === 12) return `${y}/${y + 1}`;
  if (m <= 4) return `${y - 1}/${y}`;
  return null;
}

function table(items: Ref[]): Season[] {
  const acc = new Map<string, number[]>();
  for (const x of items) {
    const s = season(x.day);
    if (s === null) continue;
    const a = acc.get(s) ?? [0, 0, 0, 0, 0];
    a[0]!++;
    if (x.mm === null) a[1]!++;
    else if (x.trace) a[2]!++;
    else {
      a[3]! += x.mm;
      a[4] = Math.max(a[4]!, x.mm);
    }
    acc.set(s, a);
  }
  return [...acc.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([s, a]) => [s, a[0]!, a[1]!, a[2]!, a[3]!, a[4]!]);
}

function okDays(r: ParseResult): DayValue[] {
  assert.ok(r.ok, `expected ok, got ${JSON.stringify(r).slice(0, 300)}`);
  return r.days;
}

describe("ACIS fixtures are the recorded replies", () => {
  for (const f of FIXTURES)
    it(`${f.file}: sha256, 1522 days, obs hours, Python goldens`, () => {
      assert.equal(sha256hex(bytes(f)), f.sha256, "fixture changed");
      const ref = reference(f);
      assert.equal(ref.length, 1522);
      assert.equal(ref[0]!.day, "2022-10-01");
      assert.equal(ref[ref.length - 1]!.day, "2026-11-30");
      assert.deepEqual(
        [...new Set(ref.map((x) => x.obs))].sort((a, b) => a - b),
        [0, f.obsHour],
      );
      assert.equal(ref.filter((x) => x.obs === f.obsHour).length, 30, "Nov 2026 carries the hour");
      assert.ok(ref.filter((x) => x.obs === f.obsHour).every((x) => x.day.startsWith("2026-11-")));
      assert.deepEqual(table(ref), f.seasons, "reference reader vs Python goldens");
      assert.ok(table(ref).filter(([, n]) => n >= 151).length >= 3, "≥ 3 full winters");
    });
});

describe("acis-stndata@1 backtest on the recorded replies (§12)", () => {
  for (const f of FIXTURES) {
    it(`${f.file}: backtest-only parser (§12.1, obs 0 history accepted): every day as the reference`, () => {
      const got = okDays(parseBacktest(raw(f), f.entry()));
      const want = reference(f);
      assert.equal(got.length, want.length);
      for (let i = 0; i < want.length; i++) {
        const w = want[i]!;
        const expect: DayValue =
          w.mm === null
            ? { day: w.day, missing: true, reason: "not_measured" }
            : { day: w.day, mm: w.mm, final: true };
        assert.deepEqual(got[i], expect, `${f.file} ${w.day}`);
      }
    });

    it(`${f.file}: golden winter totals (Python) = parser`, () => {
      const ref = reference(f);
      const got = okDays(parseBacktest(raw(f), f.entry())).map((d, i): Ref => ({
        day: d.day,
        mm: "missing" in d ? null : d.mm,
        trace: ref[i]!.trace,
        obs: ref[i]!.obs,
      }));
      assert.deepEqual(table(got), f.seasons);
    });

    it(`${f.file}: R2a review: the live parser flags the obs-0 history and keeps the Nov 2026 values (obs ${f.obsHour})`, () => {
      const got = okDays(parse(raw(f), f.entry()));
      const ref = reference(f);
      assert.equal(got.length, ref.length);
      got.forEach((d, i) => {
        const w = ref[i]!;
        if (w.mm === null)
          assert.deepEqual(d, { day: w.day, missing: true, reason: "not_measured" });
        else if (w.obs === 0) assert.deepEqual(d, { day: w.day, missing: true, reason: "flagged" });
        else assert.deepEqual(d, { day: w.day, mm: w.mm, final: true });
      });
      assert.ok(got.some((d) => d.day.startsWith("2026-11-") && "mm" in d));
    });

    it(`${f.file}: backtest parser with sources.yaml's assumed 08:00: the Nov 2026 days (obs ${f.obsHour}) are flagged, history (obs 0) is not`, () => {
      const e = f.entry({ day: { ...f.entry().day, ends_at: "08:00" } });
      const got = okDays(parseBacktest(raw(f), e));
      const ref = reference(f);
      got.forEach((d, i) => {
        const w = ref[i]!;
        if (w.mm === null)
          assert.deepEqual(d, { day: w.day, missing: true, reason: "not_measured" });
        else if (w.obs === f.obsHour)
          assert.deepEqual(d, { day: w.day, missing: true, reason: "flagged" });
        else assert.deepEqual(d, { day: w.day, mm: w.mm, final: true });
      });
    });
  }

  it("spot checks (hand-read from the replies)", () => {
    const b = new Map(
      okDays(parseBacktest(raw(FIXTURES[0]!), brightonEntry())).map((d) => [d.day, d]),
    );
    assert.deepEqual(b.get("2023-02-22"), { day: "2023-02-22", mm: 482, final: true }); // "19.0",0
    assert.deepEqual(b.get("2026-11-14"), { day: "2026-11-14", mm: 116, final: true }); // "4.6",10
    assert.deepEqual(b.get("2022-11-04"), { day: "2022-11-04", mm: 0, final: true }); // "T",0
    const a = new Map(
      okDays(parseBacktest(raw(FIXTURES[1]!), alyeskaEntry())).map((d) => [d.day, d]),
    );
    assert.deepEqual(a.get("2025-02-04"), {
      day: "2025-02-04",
      missing: true,
      reason: "not_measured",
    }); // "M",0
    assert.deepEqual(a.get("2025-03-06"), {
      day: "2025-03-06",
      missing: true,
      reason: "not_measured",
    }); // "M",0
  });

  it("a reply read for the other station fails whole (schema)", () => {
    const r = parse(raw(FIXTURES[0]!), alyeskaEntry());
    assert.ok(!r.ok && r.error === "schema");
  });

  it("a truncated recorded reply is refused (format), never read in part", () => {
    const full = bytes(FIXTURES[1]!);
    const r = parse(acisResponse(full.slice(0, full.length - 30)), alyeskaEntry());
    assert.ok(!r.ok && r.error === "format", JSON.stringify(r).slice(0, 200));
  });
});

describe("acis-stndata@1 determinism (§12.3 item 4, O5)", () => {
  const digest = (r: ParseResult) => createHash("sha256").update(JSON.stringify(r)).digest("hex");

  it("twice in one process: byte-identical results", () => {
    const f = FIXTURES[0]!;
    assert.equal(digest(parse(raw(f), f.entry())), digest(parse(raw(f), f.entry())));
  });

  it("in a fresh process: the same result", () => {
    const f = FIXTURES[0]!;
    const here = digest(parse(raw(f), f.entry()));
    const mod = pathToFileURL(join(ORACLE_SRC, "engines", "acis-stndata", "v1.ts")).href;
    const helper = new URL("../../helpers/readers-r2a.ts", import.meta.url).href;
    const script = `
      import { readFileSync } from "node:fs";
      import { createHash } from "node:crypto";
      const { parse } = await import(${JSON.stringify(mod)});
      const { acisResponse, brightonEntry } = await import(${JSON.stringify(helper)});
      const body = new Uint8Array(readFileSync(${JSON.stringify(join(ACIS_FIXTURES, f.file))}));
      const r = parse(acisResponse(body, { fetched_at_ms: ${Date.parse(f.fetchedAt)} }), brightonEntry());
      process.stdout.write(createHash("sha256").update(JSON.stringify(r)).digest("hex"));
    `;
    const p = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, TZ: "America/Denver", LANG: "en_US.UTF-8" },
    });
    assert.equal(p.status, 0, p.stderr);
    assert.equal(p.stdout, here);
  });
});
