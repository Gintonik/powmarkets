// docs/oracle.md §12 (backtests on recorded files; ≥ 3 winters), §11.2 (`meteofrance-quot@1`; Tignes
// 73296400, Chamonix 74056400; "body must fit 5 MiB"), §4.1 (06 UTC day, label start), §12.3 item 4
// (determinism, twice and in a fresh process), O3, O5. Fixtures: REAL Météo-France BASE/QUOT files recorded
// once on 2026-11-30 (test/fixtures/sources/meteofrance/README.md): the Q_73 latest file untouched, the
// others trimmed to one station (byte-identical lines, re-gzipped). Expected values come from an
// independent reference reader in this file (node:zlib + string handling, no code under test) and from
// golden winter totals computed with a separate Python script at recording time.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import type { DayValue, ParseResult } from "../../../src/adapter.ts";
import { engine, parse } from "../../../src/engines/meteofrance-quot/v1.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { ORACLE_SRC } from "../../helpers/paths.ts";
import { installOfflineFetch, sha256hex } from "../../helpers/readers.ts";
import {
  MF_FIXTURES,
  MF_HEADER,
  chamonixEntry,
  mfResponse,
  tignesEntry,
  valDisereEntry,
} from "../../helpers/readers-r2a.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

type Season = [string, number, number, number, number, number, number, number];
// [season, rows, blank, final (flag 0/1), final sum mm, final max mm, not final (2/9/blank flag), not-final sum]

interface Fixture {
  file: string;
  sha256: string;
  bytes: number;
  fetchedAt: string;
  entry: () => SourceEntry;
  rows: number;
  first: string;
  last: string;
  seasons: Season[];
}

const L73 = "Q_73_latest-2025-2026_autres-parametres.csv.gz";
const FIXTURES: Fixture[] = [
  {
    file: L73,
    sha256: "4c7b4edd00404576c4bf9b083815cab9388e5dbb8ddb59e90f4bda80ec9164bf",
    bytes: 427_383,
    fetchedAt: "2026-11-30T21:53:26Z",
    entry: tignesEntry,
    rows: 303,
    first: "2025-01-01",
    last: "2026-11-28",
    seasons: [
      ["2024/2025", 120, 1, 119, 4140, 990, 0, 0],
      ["2025/2026", 151, 0, 151, 5050, 500, 0, 0],
    ],
  },
  {
    file: L73,
    sha256: "4c7b4edd00404576c4bf9b083815cab9388e5dbb8ddb59e90f4bda80ec9164bf",
    bytes: 427_383,
    fetchedAt: "2026-11-30T21:53:26Z",
    entry: valDisereEntry,
    rows: 287,
    first: "2025-01-01",
    last: "2026-11-28",
    seasons: [
      ["2024/2025", 120, 2, 118, 3320, 880, 0, 0],
      ["2025/2026", 149, 9, 140, 4110, 440, 0, 0],
    ],
  },
  {
    file: "Q_73_previous-1950-2024_autres-parametres.trimmed.csv.gz",
    sha256: "310d9aad930cd6d49b5c43fc0441e0010262e1081d706121d5183199671637c1",
    bytes: 5_748,
    fetchedAt: "2026-11-30T21:53:31Z",
    entry: tignesEntry,
    rows: 388,
    first: "",
    last: "2024-12-31",
    seasons: [
      ["2022/2023", 151, 0, 151, 5020, 450, 0, 0],
      ["2023/2024", 152, 0, 152, 4990, 250, 0, 0],
      ["2024/2025", 31, 0, 31, 1260, 380, 0, 0],
    ],
  },
  {
    file: "Q_74_latest-2025-2026_autres-parametres.trimmed.csv.gz",
    sha256: "ff480eec991048a04eaf86e808138eba4377c7d5c9b3164553b837188790c164",
    bytes: 3_269,
    fetchedAt: "2026-11-30T21:53:28Z",
    entry: chamonixEntry,
    rows: 693,
    first: "2025-01-01",
    last: "2026-11-28",
    seasons: [
      ["2024/2025", 119, 0, 119, 810, 350, 0, 0],
      ["2025/2026", 151, 0, 145, 1660, 220, 6, 20],
    ],
  },
  {
    file: "Q_74_previous-1950-2024_autres-parametres.trimmed.csv.gz",
    sha256: "09fc81c8f409fd0d4030b7af1c1529fa54c22eb5df0eafdaf5dda8375b2dbbdb",
    bytes: 4_124,
    fetchedAt: "2026-11-30T21:53:34Z",
    entry: chamonixEntry,
    rows: 915,
    first: "",
    last: "2024-12-31",
    seasons: [
      ["2022/2023", 151, 2, 149, 1020, 240, 0, 0],
      ["2023/2024", 152, 0, 151, 780, 260, 1, 0],
      ["2024/2025", 31, 0, 31, 650, 230, 0, 0],
    ],
  },
];

const bytes = (f: Fixture) => new Uint8Array(readFileSync(join(MF_FIXTURES, f.file)));
const raw = (f: Fixture) => mfResponse(bytes(f), { fetched_at_ms: Date.parse(f.fetchedAt) });

type Ref = { day: string; mm: number | null; final: boolean };

/** Independent reference reader: gunzip, split on LF and `;`, columns 50/51, cm digits × 10. */
function reference(f: Fixture): Ref[] {
  const text = gunzipSync(bytes(f)).toString("latin1");
  const lines = text.split("\n");
  assert.equal(lines[0], MF_HEADER);
  assert.equal(lines[lines.length - 1], "");
  const id = f.entry().station!.station_id;
  const out: Ref[] = [];
  for (const line of lines.slice(1, -1)) {
    const c = line.split(";");
    assert.equal(c.length, 88);
    if (c[0] !== id) continue;
    const d = c[5]!;
    const day = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
    const v = c[50]!;
    const q = c[51]!;
    if (v === "") out.push({ day, mm: null, final: false });
    else {
      assert.match(v, /^\d+$/, `${day}: whole cm in these files`);
      out.push({ day, mm: Number(v) * 10, final: q === "0" || q === "1" });
    }
  }
  return out;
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
    const a = acc.get(s) ?? [0, 0, 0, 0, 0, 0, 0];
    a[0]!++;
    if (x.mm === null) a[1]!++;
    else if (x.final) {
      a[2]!++;
      a[3]! += x.mm;
      a[4] = Math.max(a[4]!, x.mm);
    } else {
      a[5]!++;
      a[6]! += x.mm;
    }
    acc.set(s, a);
  }
  return [...acc.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([s, a]) => [s, a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!, a[6]!]);
}

function okDays(r: ParseResult): DayValue[] {
  assert.ok(r.ok, `expected ok, got ${JSON.stringify(r).slice(0, 300)}`);
  return r.days;
}

/** The parser's rows (absent days dropped; they must be exactly the calendar gaps). */
function asRef(days: DayValue[]): Ref[] {
  const out: Ref[] = [];
  for (const d of days) {
    if ("missing" in d) {
      if (d.reason === "absent") continue;
      assert.equal(d.reason, "blank", d.day);
      out.push({ day: d.day, mm: null, final: false });
    } else out.push({ day: d.day, mm: d.mm, final: d.final });
  }
  return out;
}

describe("Météo-France fixtures are the recorded files", () => {
  for (const f of FIXTURES)
    it(`${f.file} (${f.entry().station!.station_id}): sha256, size, rows as recorded`, () => {
      const b = bytes(f);
      assert.equal(sha256hex(b), f.sha256, "fixture changed");
      assert.equal(b.length, f.bytes);
      const ref = reference(f);
      assert.equal(ref.length, f.rows);
      assert.equal(ref[ref.length - 1]!.day, f.last);
      if (f.first !== "") assert.equal(ref[0]!.day, f.first);
      assert.deepEqual(table(ref), f.seasons, "reference reader vs Python goldens");
    });

  it("the untouched latest file fits the 5 MiB fetch cap and inflates below MAX_INFLATED_BYTES", () => {
    const b = bytes(FIXTURES[0]!);
    assert.ok(b.length <= 5 * 1024 * 1024);
    const inflated = gunzipSync(b).length;
    assert.ok(inflated < 33_554_432);
    assert.equal(inflated, 6_273_149);
  });

  it("together the files hold at least 3 full winters per station (Dec–Apr)", () => {
    for (const id of ["73296400", "74056400"]) {
      const per = new Map<string, number>();
      for (const f of FIXTURES.filter((x) => x.entry().station!.station_id === id))
        for (const [s, n] of f.seasons) per.set(s, (per.get(s) ?? 0) + n);
      const full = [...per.entries()].filter(([, n]) => n >= 150).map(([s]) => s);
      assert.ok(full.length >= 3, `${id}: ${JSON.stringify([...per])}`);
    }
  });

  it("the requested file name equals the recorded latest file (not the previous-1950-… file)", () => {
    const p = engine.create({ field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: [0, 1] });
    assert.deepEqual(p.requests(tignesEntry(), "2026-11-28", "2026-11-28"), [
      { url: `https://meteofrance.s3.sbg.io.cloud.ovh.net/data/synchro_ftp/BASE/QUOT/${L73}` },
    ]);
  });
});

describe("meteofrance-quot@1 backtest on the recorded files (§12)", () => {
  for (const f of FIXTURES) {
    const label = `${f.file} (${f.entry().station!.station_id})`;
    it(`${label}: every row exactly as the reference; flags 0/1 final, others not`, () => {
      const got = asRef(okDays(parse(raw(f), f.entry())));
      const want = reference(f);
      assert.equal(got.length, want.length);
      for (let i = 0; i < want.length; i++) assert.deepEqual(got[i], want[i], `row ${i}`);
    });

    it(`${label}: golden winter totals (Python) = parser`, () => {
      assert.deepEqual(table(asRef(okDays(parse(raw(f), f.entry())))), f.seasons);
    });

    it(`${label}: days ascending and consecutive, gaps only as absent`, () => {
      const days = okDays(parse(raw(f), f.entry()));
      for (let i = 1; i < days.length; i++) {
        const a = Date.parse(`${days[i - 1]!.day}T00:00:00Z`);
        const b = Date.parse(`${days[i]!.day}T00:00:00Z`);
        assert.equal(b - a, 86_400_000, days[i]!.day);
      }
    });
  }

  it("spot checks (hand-read from the files)", () => {
    const by = (f: Fixture) => new Map(okDays(parse(raw(f), f.entry())).map((d) => [d.day, d]));
    const t = by(FIXTURES[0]!);
    assert.deepEqual(t.get("2025-01-02"), { day: "2025-01-02", mm: 290, final: true }); // 73296400;…;20250102;…;29;1
    assert.deepEqual(t.get("2025-04-16"), { day: "2025-04-16", mm: 990, final: true }); // 99;1
    assert.deepEqual(t.get("2026-01-15"), { day: "2026-01-15", mm: 0, final: true }); // 0;1
    assert.deepEqual(t.get("2026-05-01"), { day: "2026-05-01", missing: true, reason: "blank" }); // ;
    assert.deepEqual(t.get("2026-05-02"), { day: "2026-05-02", missing: true, reason: "absent" }); // no row
    const tp = by(FIXTURES[2]!);
    assert.deepEqual(tp.get("2023-03-10"), { day: "2023-03-10", mm: 450, final: true }); // 45;1
    const c = by(FIXTURES[3]!);
    assert.deepEqual(c.get("2026-02-09"), { day: "2026-02-09", mm: 10, final: false }); // 1;9
    assert.deepEqual(c.get("2026-02-13"), { day: "2026-02-13", mm: 0, final: false }); // 0;9
    assert.deepEqual(c.get("2026-11-28"), { day: "2026-11-28", mm: 0, final: true }); // 0;1
  });

  it("the Tignes file read for Chamonix (not in the 73 file) fails whole (schema)", () => {
    const r = parse(raw(FIXTURES[0]!), chamonixEntry());
    assert.ok(!r.ok && r.error === "schema");
  });

  it("a truncated recorded file is refused (format), never read in part", () => {
    const b = bytes(FIXTURES[0]!);
    const r = parse(mfResponse(b.slice(0, b.length - 1000)), tignesEntry());
    assert.ok(!r.ok && r.error === "format", JSON.stringify(r).slice(0, 200));
  });
});

describe("meteofrance-quot@1 determinism (§12.3 item 4, O5)", () => {
  const digest = (r: ParseResult) => createHash("sha256").update(JSON.stringify(r)).digest("hex");

  it("twice in one process: byte-identical results", () => {
    const f = FIXTURES[0]!;
    assert.equal(digest(parse(raw(f), f.entry())), digest(parse(raw(f), f.entry())));
  });

  it("in a fresh process: the same result", () => {
    const f = FIXTURES[0]!;
    const here = digest(parse(raw(f), f.entry()));
    const mod = pathToFileURL(join(ORACLE_SRC, "engines", "meteofrance-quot", "v1.ts")).href;
    const helper = new URL("../../helpers/readers-r2a.ts", import.meta.url).href;
    const script = `
      import { readFileSync } from "node:fs";
      import { createHash } from "node:crypto";
      const { parse } = await import(${JSON.stringify(mod)});
      const { mfResponse, tignesEntry } = await import(${JSON.stringify(helper)});
      const body = new Uint8Array(readFileSync(${JSON.stringify(join(MF_FIXTURES, f.file))}));
      const r = parse(mfResponse(body, { fetched_at_ms: ${Date.parse(f.fetchedAt)} }), tignesEntry());
      process.stdout.write(createHash("sha256").update(JSON.stringify(r)).digest("hex"));
    `;
    const p = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, TZ: "Pacific/Chatham", LANG: "fr_FR.UTF-8" },
    });
    assert.equal(p.status, 0, p.stderr);
    assert.equal(p.stdout, here);
  });
});
