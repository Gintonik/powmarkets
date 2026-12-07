// docs/oracle.md §12 (backtests on recorded files; stations need ≥ 3 seasons), §11.2
// (`meteoswiss-nime@1`), §12.3 item 4 (determinism, twice and in a fresh process), O3 (blank stays
// missing), O5. The fixtures are the REAL MeteoSwiss ogd-nime files recorded once on 2026-11-30 (see
// test/fixtures/sources/meteoswiss/README.md). Expected values come from an independent reference
// reader in this file (plain string handling, no code under test) and from golden season totals
// computed with awk when the files were recorded.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DayValue, ParseResult } from "../../../src/adapter.ts";
import { parse } from "../../../src/engines/meteoswiss-nime/v1.ts";
import { ORACLE_SRC } from "../../helpers/paths.ts";
import {
  MS_FIXTURES,
  davEntry,
  installOfflineFetch,
  rawResponse,
  sha256hex,
  zerEntry,
} from "../../helpers/readers.ts";
import type { SourceEntry } from "../../../src/sources.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

interface Fixture {
  file: string;
  entry: SourceEntry;
  sha256: string; // of the committed (trimmed) file
  fetchedAt: string; // the recording's Date header
  rows: number;
  blanks: number;
  first: string;
  last: string;
  totalMm: number;
}

const FIXTURES: Fixture[] = [
  {
    file: "ogd-nime_zer_d_historical.csv",
    entry: zerEntry(),
    sha256: "82c9838093bc8481d646c0daf713fd15185e51d2d81eeb7dc1246f1e37aac1f3",
    fetchedAt: "2026-11-30T20:19:20Z",
    rows: 4263,
    blanks: 122,
    first: "2014-05-01",
    last: "2025-12-31",
    totalMm: 31340,
  },
  {
    file: "ogd-nime_dav_d_historical.csv",
    entry: davEntry(),
    sha256: "449006ca7e46d1bfc9e2fced352bc18338cef8c05ab7f0c38e550ffb640e2d0b",
    fetchedAt: "2026-11-30T20:19:22Z",
    rows: 1188,
    blanks: 0,
    first: "2022-10-01",
    last: "2025-12-31",
    totalMm: 9720,
  },
  {
    file: "ogd-nime_zer_d_recent.csv",
    entry: zerEntry(),
    sha256: "10092683a66f0811b54d4ac32cf991237f3c49ed93ade64bd2b5dcdf42e1995e",
    fetchedAt: "2026-11-30T20:19:25Z",
    rows: 333,
    blanks: 0,
    first: "2026-01-01",
    last: "2026-11-29",
    totalMm: 2270,
  },
];

/**
 * Golden winter totals (Dec 1 – Apr 30, by day label), computed with awk from the recorded files:
 * `awk -F';' 'NR>1{split($2,a,/[. ]/); m=a[2]+0; y=a[3]+0; if(m==12) s=y; else if(m<=4) s=y-1;
 * else next; k=s"/"(s+1); n[k]++; if($4=="") b[k]++; else t[k]+=$4*10} …'`.
 * [season, days, blanks, sum mm, max mm]
 */
const SEASONS: Record<string, [string, number, number, number, number][]> = {
  "ogd-nime_zer_d_historical.csv": [
    ["2014/2015", 151, 0, 1470, 230],
    ["2015/2016", 152, 0, 2780, 300],
    ["2016/2017", 151, 0, 1360, 260],
    ["2017/2018", 151, 0, 4060, 400],
    ["2018/2019", 151, 0, 2360, 400],
    ["2019/2020", 152, 0, 2680, 250],
    ["2020/2021", 151, 0, 2960, 700],
    ["2021/2022", 151, 0, 1630, 280],
    ["2022/2023", 151, 0, 1550, 500],
    ["2023/2024", 152, 0, 2810, 300],
    ["2024/2025", 151, 0, 2390, 550],
    ["2025/2026", 31, 0, 60, 50],
  ],
  "ogd-nime_dav_d_historical.csv": [
    ["2022/2023", 151, 0, 2210, 200],
    ["2023/2024", 152, 0, 3550, 550],
    ["2024/2025", 151, 0, 1450, 120],
    ["2025/2026", 31, 0, 100, 40],
  ],
  "ogd-nime_zer_d_recent.csv": [["2025/2026", 120, 0, 2070, 500]],
};

const bytes = (f: Fixture) => new Uint8Array(readFileSync(join(MS_FIXTURES, f.file)));
const raw = (f: Fixture) => {
  const abbr = f.entry.station!.station_id.toLowerCase();
  const kind = f.file.endsWith("_recent.csv") ? "recent" : "historical";
  return rawResponse(bytes(f), {
    url: `https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/${abbr}/ogd-nime_${abbr}_d_${kind}.csv`,
    headers: { "content-type": "text/csv" },
    fetched_at_ms: Date.parse(f.fetchedAt),
  });
};

type Ref = { day: string; mm: number | null };

/** Independent reference reader: string handling only, no code under test. */
function reference(f: Fixture): Ref[] {
  const text = Buffer.from(bytes(f)).toString("latin1");
  const lines = text.split("\r\n");
  assert.equal(lines[0], "station_abbr;reference_timestamp;rre150d0;hns000d0;hto000d0");
  assert.equal(lines[lines.length - 1], "", "the file ends with CRLF");
  const out: Ref[] = [];
  for (const line of lines.slice(1, -1)) {
    const cells = line.split(";");
    assert.equal(cells.length, 5, line);
    assert.equal(cells[0], f.entry.station!.station_id);
    const m = /^(\d\d)\.(\d\d)\.(\d{4}) 00:00$/.exec(cells[1]!);
    assert.ok(m, line);
    const day = `${m[3]}-${m[2]}-${m[1]}`;
    const v = cells[3]!;
    if (v === "") {
      out.push({ day, mm: null });
      continue;
    }
    const dm = /^(\d+)(?:\.(\d+))?$/.exec(v);
    assert.ok(dm, `unexpected value ${v}`);
    // cm → mm, rounded down: integer part · 10 + the first decimal digit
    const mm = BigInt(dm[1]!) * 10n + BigInt((dm[2] ?? "0")[0]!);
    out.push({ day, mm: Number(mm) });
  }
  return out;
}

function seasonOf(day: string): string | null {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  if (m === 12) return `${y}/${y + 1}`;
  if (m <= 4) return `${y - 1}/${y}`;
  return null;
}

function seasonTable(items: Ref[]): [string, number, number, number, number][] {
  const acc = new Map<string, [number, number, number, number]>();
  for (const { day, mm } of items) {
    const s = seasonOf(day);
    if (s === null) continue;
    const a = acc.get(s) ?? [0, 0, 0, 0];
    a[0]++;
    if (mm === null) a[1]++;
    else {
      a[2] += mm;
      a[3] = Math.max(a[3], mm);
    }
    acc.set(s, a);
  }
  return [...acc.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([s, a]) => [s, ...a]);
}

function asRef(days: DayValue[]): Ref[] {
  return days.map((d) => {
    if ("missing" in d) {
      assert.equal(d.reason, "blank", `${d.day}: only blanks are missing in these files`);
      return { day: d.day, mm: null };
    }
    assert.equal(d.final, true);
    assert.ok(Number.isSafeInteger(d.mm) && d.mm >= 0, `${d.day}: ${d.mm}`);
    return { day: d.day, mm: d.mm };
  });
}

function okDays(r: ParseResult): DayValue[] {
  assert.ok(r.ok, `expected ok, got ${JSON.stringify(r)}`);
  return r.days;
}

describe("MeteoSwiss fixtures are the recorded files", () => {
  for (const f of FIXTURES)
    it(`${f.file}: sha256, rows and range as recorded`, () => {
      assert.equal(sha256hex(bytes(f)), f.sha256, "fixture changed (line ends must stay CRLF)");
      const ref = reference(f);
      assert.equal(ref.length, f.rows);
      assert.equal(ref.filter((x) => x.mm === null).length, f.blanks);
      assert.equal(ref[0]!.day, f.first);
      assert.equal(ref[ref.length - 1]!.day, f.last);
      assert.equal(
        ref.reduce((s, x) => s + (x.mm ?? 0), 0),
        f.totalMm,
      );
    });

  it("the historical files hold at least the 3 most recent full winters (Dec–Apr)", () => {
    for (const f of FIXTURES.filter((x) => x.file.includes("historical"))) {
      const full = seasonTable(reference(f))
        .filter(([, n]) => n >= 151)
        .map(([s]) => s);
      for (const s of ["2022/2023", "2023/2024", "2024/2025"])
        assert.ok(full.includes(s), `${f.file} ${s}`);
    }
  });
});

describe("meteoswiss-nime@1 backtest on the recorded files (§12)", () => {
  for (const f of FIXTURES) {
    it(`${f.file}: every value exactly as integer mm, every blank still missing`, () => {
      const got = asRef(okDays(parse(raw(f), f.entry)));
      const want = reference(f);
      assert.equal(got.length, want.length);
      for (let i = 0; i < want.length; i++)
        assert.deepEqual(got[i], want[i], `row ${i + 2} of ${f.file}`);
    });

    it(`${f.file}: golden winter totals (awk) = reference = parser`, () => {
      const golden = SEASONS[f.file]!;
      assert.deepEqual(seasonTable(reference(f)), golden, "reference reader vs awk goldens");
      assert.deepEqual(
        seasonTable(asRef(okDays(parse(raw(f), f.entry)))),
        golden,
        "parser vs goldens",
      );
    });
  }

  it("ZER historical: the 122 summer blanks are missing, never 0 (O3)", () => {
    const f = FIXTURES[0]!;
    const got = okDays(parse(raw(f), f.entry));
    const blanks = got.filter((d) => "missing" in d);
    assert.equal(blanks.length, 122);
    for (const d of blanks) {
      assert.equal("mm" in d, false);
      const m = Number(d.day.slice(5, 7));
      assert.ok(m >= 5 && m <= 9, `blank outside summer: ${d.day}`);
    }
    // e.g. the whole of July 2014 is blank in the source
    const july = got.filter((d) => d.day.startsWith("2014-07"));
    assert.equal(july.length, 31);
    assert.ok(july.every((d) => "missing" in d));
  });

  it("spot checks from the files (hand-read)", () => {
    const byDay = (f: Fixture) =>
      new Map(asRef(okDays(parse(raw(f), f.entry))).map((x) => [x.day, x.mm]));
    const zer = byDay(FIXTURES[0]!);
    assert.equal(zer.get("2023-03-10"), 500); // ZER;10.03.2023 00:00;25.9;50;0
    assert.equal(zer.get("2025-04-16"), 550); // ZER;16.04.2025 00:00;106.3;55;0
    assert.equal(zer.get("2025-12-31"), 0); // ZER;31.12.2025 00:00;0;0;10
    assert.equal(zer.get("2014-09-29"), null); // ZER;29.09.2014 00:00;0;;
    const dav = byDay(FIXTURES[1]!);
    assert.equal(dav.get("2023-12-01"), 550); // DAV;01.12.2023 00:00;50.8;55;25
    assert.equal(dav.get("2025-12-30"), 10); // DAV;30.12.2025 00:00;0;1;17
    const rec = byDay(FIXTURES[2]!);
    assert.equal(rec.get("2026-11-29"), 0); // ZER;29.11.2026 00:00;0;0;5
  });

  it("the historical file parsed with the wrong station fails whole (schema)", () => {
    const r = parse(raw(FIXTURES[1]!), zerEntry());
    if (r.ok) assert.fail("parsed with the wrong station");
    assert.equal(r.error, "schema");
  });

  it("a truncated recorded file is refused (format), never read in part", () => {
    const f = FIXTURES[2]!;
    const full = bytes(f);
    const cut = full.slice(0, full.length - 7);
    const r = parse(rawResponse(cut), f.entry);
    if (r.ok) assert.fail("a truncated file parsed");
    assert.equal(r.error, "format");
  });
});

describe("meteoswiss-nime@1 determinism (§12.3 item 4, O5)", () => {
  const digest = (r: ParseResult) => createHash("sha256").update(JSON.stringify(r)).digest("hex");

  it("twice in one process: byte-identical results", () => {
    for (const f of FIXTURES)
      assert.equal(digest(parse(raw(f), f.entry)), digest(parse(raw(f), f.entry)));
  });

  it("in a fresh process: the same result", () => {
    const f = FIXTURES[2]!;
    const here = digest(parse(raw(f), f.entry));
    const mod = pathToFileURL(join(ORACLE_SRC, "engines", "meteoswiss-nime", "v1.ts")).href;
    const helper = new URL("../../helpers/readers.ts", import.meta.url).href;
    const script = `
      import { readFileSync } from "node:fs";
      import { createHash } from "node:crypto";
      const { parse } = await import(${JSON.stringify(mod)});
      const { rawResponse, zerEntry } = await import(${JSON.stringify(helper)});
      const body = new Uint8Array(readFileSync(${JSON.stringify(join(MS_FIXTURES, f.file))}));
      const r = parse(rawResponse(body, {
        url: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv",
        headers: { "content-type": "text/csv" },
        fetched_at_ms: ${Date.parse(f.fetchedAt)},
      }), zerEntry());
      process.stdout.write(createHash("sha256").update(JSON.stringify(r)).digest("hex"));
    `;
    const p = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, TZ: "Asia/Tokyo", LANG: "de_CH.UTF-8" },
    });
    assert.equal(p.status, 0, p.stderr);
    assert.equal(p.stdout, here);
  });
});
