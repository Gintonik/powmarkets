// docs/oracle.md §12 (backtests on recorded files; ≥ 3 winters), §11.2 (`geosphere-klima@1`, Obergurgl 66),
// §12.3 item 4 (determinism, twice and in a fresh process), O3, O5. The fixtures are the REAL GeoSphere
// klima-v2-1d CSV replies recorded once on 2026-11-30 (test/fixtures/sources/geosphere/README.md).
// Expected values come from an independent reference reader in this file (plain string handling, no code
// under test) and from golden winter totals computed with a separate Python script at recording time.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DayValue, ParseResult } from "../../../src/adapter.ts";
import { parse } from "../../../src/engines/geosphere-klima/v1.ts";
import { ORACLE_SRC } from "../../helpers/paths.ts";
import { installOfflineFetch, sha256hex } from "../../helpers/readers.ts";
import { GS_FIXTURES, gsResponse, obergurglEntry } from "../../helpers/readers-r2a.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const MAIN = "klima-v2-1d_66_2022-10-01_2026-11-30.csv";
const NOFLAG = "klima-v2-1d_66_noflag_2026-11-20_2026-11-30.csv";
const FIX = {
  [MAIN]: {
    sha256: "78d5d788f45eb36432390e830e653e4afd689fcbe23cde341f946e7bcb4ea667",
    fetchedAt: "2026-11-30T21:52:42Z",
    rows: 1522,
    first: "2022-10-01",
    last: "2026-11-30",
    blanks: 11,
  },
  [NOFLAG]: {
    sha256: "69252fbebe43b279c16bc24ac71435cd83058703c0b2339380cf2ba1733fea63",
    fetchedAt: "2026-11-30T21:53:07Z",
    rows: 11,
    first: "2026-11-20",
    last: "2026-11-30",
    blanks: 1,
  },
} as const;

/** [season, days, blanks, "-1" zero markers, sum mm, max mm] (Dec–Apr by END-label date; Python). */
const SEASONS: [string, number, number, number, number, number][] = [
  ["2022/2023", 151, 0, 92, 2790, 300],
  ["2023/2024", 152, 0, 85, 5430, 830],
  ["2024/2025", 151, 0, 109, 2110, 280],
  ["2025/2026", 151, 0, 108, 2480, 300],
];

const bytes = (f: string) => new Uint8Array(readFileSync(join(GS_FIXTURES, f)));
const raw = (f: keyof typeof FIX) =>
  gsResponse(bytes(f), { fetched_at_ms: Date.parse(FIX[f].fetchedAt) });

type Ref = { day: string; mm: number | null; zero: boolean };

/** Independent reference reader: split on LF and commas, cm text → mm by digit shifting. */
function reference(f: string): Ref[] {
  const lines = Buffer.from(bytes(f)).toString("latin1").split("\n");
  assert.ok(
    lines[0] === "time,station,shneu_manu,shneu_manu_flag,substation" ||
      lines[0] === "time,station,shneu_manu,substation",
  );
  assert.equal(lines[lines.length - 1], "", "the file ends with LF");
  const out: Ref[] = [];
  for (const line of lines.slice(1, -1)) {
    const c = line.split(",");
    assert.equal(c[1], "66");
    const m = /^(\d{4}-\d\d-\d\d)T00:00\+00:00$/.exec(c[0]!);
    assert.ok(m, line);
    const v = c[2]!;
    if (v === "") out.push({ day: m[1]!, mm: null, zero: false });
    else if (v === "-1" || v === "-1.0") out.push({ day: m[1]!, mm: 0, zero: true });
    else {
      const dm = /^(\d+)\.(\d)$/.exec(v);
      assert.ok(dm, `unexpected value ${v}`);
      out.push({ day: m[1]!, mm: Number(dm[1]) * 10 + Number(dm[2]), zero: false });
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

function table(items: Ref[]): [string, number, number, number, number, number][] {
  const acc = new Map<string, [number, number, number, number, number]>();
  for (const x of items) {
    const s = season(x.day);
    if (s === null) continue;
    const a = acc.get(s) ?? [0, 0, 0, 0, 0];
    a[0]++;
    if (x.mm === null) a[1]++;
    else {
      if (x.zero) a[2]++;
      a[3] += x.mm;
      a[4] = Math.max(a[4], x.mm);
    }
    acc.set(s, a);
  }
  return [...acc.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([s, a]) => [s, ...a]);
}

function okDays(r: ParseResult): DayValue[] {
  assert.ok(r.ok, `expected ok, got ${JSON.stringify(r).slice(0, 300)}`);
  return r.days;
}

/** Parser output joined with the reference's zero flag (the parser itself reports -1 as plain 0). */
function asRef(days: DayValue[], ref: Ref[]): Ref[] {
  assert.equal(days.length, ref.length);
  return days.map((d, i) => {
    if ("missing" in d) {
      assert.equal(d.reason, "blank", d.day);
      return { day: d.day, mm: null, zero: false };
    }
    assert.equal(d.final, true);
    assert.ok(Number.isSafeInteger(d.mm) && d.mm >= 0);
    return { day: d.day, mm: d.mm, zero: ref[i]!.zero };
  });
}

describe("GeoSphere fixtures are the recorded files", () => {
  for (const f of [MAIN, NOFLAG] as const)
    it(`${f}: sha256, rows and range as recorded`, () => {
      assert.equal(sha256hex(bytes(f)), FIX[f].sha256, "fixture changed");
      const ref = reference(f);
      assert.equal(ref.length, FIX[f].rows);
      assert.equal(ref[0]!.day, FIX[f].first);
      assert.equal(ref[ref.length - 1]!.day, FIX[f].last);
      assert.equal(ref.filter((x) => x.mm === null).length, FIX[f].blanks);
    });

  it("the main file holds at least 3 full winters (Dec–Apr), 2022/23 to 2025/26", () => {
    const full = table(reference(MAIN)).filter(([, n]) => n >= 151);
    assert.ok(full.length >= 3);
    assert.deepEqual(table(reference(MAIN)), SEASONS, "reference reader vs Python goldens");
  });
});

describe("geosphere-klima@1 backtest on the recorded files (§12)", () => {
  for (const f of [MAIN, NOFLAG] as const)
    it(`${f}: every day exactly as the reference, no gaps, blanks still missing`, () => {
      const ref = reference(f);
      const got = asRef(okDays(parse(raw(f), obergurglEntry())), ref);
      for (let i = 0; i < ref.length; i++) assert.deepEqual(got[i], ref[i], `row ${i + 2}`);
    });

  it("golden winter totals: parser = reference = Python", () => {
    const ref = reference(MAIN);
    assert.deepEqual(table(asRef(okDays(parse(raw(MAIN), obergurglEntry())), ref)), SEASONS);
  });

  it("the no-flag recording agrees with the main recording on the shared days", () => {
    const main = new Map(okDays(parse(raw(MAIN), obergurglEntry())).map((d) => [d.day, d]));
    for (const d of okDays(parse(raw(NOFLAG), obergurglEntry())))
      assert.deepEqual(d, main.get(d.day), d.day);
  });

  it("spot checks (hand-read from the file)", () => {
    const by = new Map(okDays(parse(raw(MAIN), obergurglEntry())).map((d) => [d.day, d]));
    assert.deepEqual(by.get("2024-03-06"), { day: "2024-03-06", mm: 830, final: true }); // 66,83.0,20
    assert.deepEqual(by.get("2022-11-20"), { day: "2022-11-20", mm: 0, final: true }); // 66,0.0,20
    assert.deepEqual(by.get("2022-10-01"), { day: "2022-10-01", mm: 0, final: true }); // 66,-1.0,20
    assert.deepEqual(by.get("2026-11-27"), { day: "2026-11-27", mm: 190, final: true }); // 66,19.0,10
    assert.deepEqual(by.get("2026-11-30"), { day: "2026-11-30", missing: true, reason: "blank" }); // 66,,0
    assert.deepEqual(by.get("2026-09-24"), { day: "2026-09-24", missing: true, reason: "blank" }); // 66,,10
  });

  it("the recorded file parsed for another station fails whole (schema)", () => {
    const e = obergurglEntry({ station: { ...obergurglEntry().station!, station_id: "15001" } });
    const r = parse(raw(MAIN), e);
    assert.ok(!r.ok && r.error === "schema");
  });

  it("a truncated recorded file is refused (format), never read in part", () => {
    const full = bytes(MAIN);
    const r = parse(gsResponse(full.slice(0, full.length - 9)), obergurglEntry());
    assert.ok(!r.ok && r.error === "format", JSON.stringify(r).slice(0, 200));
  });
});

describe("geosphere-klima@1 determinism (§12.3 item 4, O5)", () => {
  const digest = (r: ParseResult) => createHash("sha256").update(JSON.stringify(r)).digest("hex");

  it("twice in one process: byte-identical results", () => {
    assert.equal(
      digest(parse(raw(MAIN), obergurglEntry())),
      digest(parse(raw(MAIN), obergurglEntry())),
    );
  });

  it("in a fresh process: the same result", () => {
    const here = digest(parse(raw(MAIN), obergurglEntry()));
    const mod = pathToFileURL(join(ORACLE_SRC, "engines", "geosphere-klima", "v1.ts")).href;
    const helper = new URL("../../helpers/readers-r2a.ts", import.meta.url).href;
    const script = `
      import { readFileSync } from "node:fs";
      import { createHash } from "node:crypto";
      const { parse } = await import(${JSON.stringify(mod)});
      const { gsResponse, obergurglEntry } = await import(${JSON.stringify(helper)});
      const body = new Uint8Array(readFileSync(${JSON.stringify(join(GS_FIXTURES, MAIN))}));
      const r = parse(gsResponse(body, { fetched_at_ms: ${Date.parse(FIX[MAIN].fetchedAt)} }), obergurglEntry());
      process.stdout.write(createHash("sha256").update(JSON.stringify(r)).digest("hex"));
    `;
    const p = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, TZ: "Asia/Tokyo", LANG: "de_AT.UTF-8" },
    });
    assert.equal(p.status, 0, p.stderr);
    assert.equal(p.stdout, here);
  });
});
