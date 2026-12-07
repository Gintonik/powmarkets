// docs/oracle.md §12 (backtests on recorded files; ≥ 3 winters), §11.2 (`jma-etrn@1`; Nozawa Onsen prec 48
// block 0393, Yuzawa prec 54 block 0544), §12.3 item 4 (determinism), O3, O5. Fixtures: REAL JMA etrn
// monthly pages (Dec–Mar of 2023/24, 2024/25, 2025/26, plus the live Nov and Dec 2026 pages and one s1
// page) recorded once on 2026-11-30 (test/fixtures/sources/jma/README.md). Expected values come from an
// independent reference reader in this file (regexes over the rows, no code under test) and from golden
// month totals computed with a separate Python script at recording time.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DayValue, ParseResult } from "../../../src/adapter.ts";
import { engine, parse } from "../../../src/engines/jma-etrn/v1.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { ORACLE_SRC } from "../../helpers/paths.ts";
import { installOfflineFetch, sha256hex } from "../../helpers/readers.ts";
import {
  JMA_FIXTURES,
  jmaResponse,
  naganoS1Entry,
  nozawaEntry,
  yuzawaEntry,
} from "../../helpers/readers-r2a.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

// [file, sha256, [days, final, not final, missing, final sum mm, not-final sum mm]] (Python goldens;
// R2a review: `n )` and `n ]` are both not final, recomputed 2026-12-01)
type Golden = [number, number, number, number, number, number];
const PAGES: [string, string, Golden][] = [
  [
    "daily_a1_48_0393_2023_12.html",
    "1aaae82d8407a1a1258b782106cb5c61cebc008ac1d68131b746d1da0e7008ef",
    [31, 31, 0, 0, 1080, 0],
  ],
  [
    "daily_a1_48_0393_2024_01.html",
    "94f55b88e6d2273b8807eaf299dd08a2211a25add150b9f66b78bf9b8d34dc33",
    [31, 31, 0, 0, 2400, 0],
  ],
  [
    "daily_a1_48_0393_2024_02.html",
    "b66efb17a64930d222deef10881e375c9441f5a1dfb116ba515f68fb78290f3b",
    [29, 29, 0, 0, 1540, 0],
  ],
  [
    "daily_a1_48_0393_2024_03.html",
    "31aeaec5bc333bb3aed780f86fa75a45fe4fb08771b61ed929c74dc24b2e1e80",
    [31, 31, 0, 0, 2120, 0],
  ],
  [
    "daily_a1_48_0393_2024_12.html",
    "b149b7a9c1f1654840f1c3834f1e4767444201f876b2c4f651d151ceb3e98190",
    [31, 31, 0, 0, 3090, 0],
  ],
  [
    "daily_a1_48_0393_2025_01.html",
    "6590b5325bbacb17671716cbab9923fecbceb18df7d4b762017167b09ed84aee",
    [31, 31, 0, 0, 2160, 0],
  ],
  [
    "daily_a1_48_0393_2025_02.html",
    "171041eadb9788d8d509bb6767261bf83059573fc44505e6cde1a88015661fa6",
    [28, 28, 0, 0, 3500, 0],
  ],
  [
    "daily_a1_48_0393_2025_03.html",
    "27e886c909e00c82dfea58df24bcc65611e9589217fa2e199b0ee3e84dfd66ed",
    [31, 31, 0, 0, 1040, 0],
  ],
  [
    "daily_a1_48_0393_2025_12.html",
    "2494b053580da88233c71eba0f745f5a31cc65749c188c0b8c4ed7a2ada72668",
    [31, 29, 2, 0, 1300, 0],
  ],
  [
    "daily_a1_48_0393_2026_01.html",
    "411819714a3b4fbf1bf5093d7d80f3f2729ab2913726d0a1b0ad8912068de714",
    [31, 31, 0, 0, 3820, 0],
  ],
  [
    "daily_a1_48_0393_2026_02.html",
    "15e64307010c76829934d38cb2cae12a1382c004e7e3bd67188f1da66b8b4e36",
    [28, 28, 0, 0, 1120, 0],
  ],
  [
    "daily_a1_48_0393_2026_03.html",
    "57b84934003c3528a30baf803fd5f9453efc64340688a66935b5fcc6dd866e3e",
    [31, 31, 0, 0, 350, 0],
  ],
  [
    "daily_a1_48_0393_2026_11.html",
    "c28e9c2d4762be6443ee734950fdfcf4aa37f5bc612b78d3fa442bc2f2839b6d",
    [30, 30, 0, 0, 220, 0],
  ],
  [
    "daily_a1_48_0393_2026_12.html",
    "d82dd191629365d9618e96063b242ad076c3a6ef6cfb3a9294b3d04623a03a4e",
    [31, 0, 0, 31, 0, 0],
  ],
  [
    "daily_a1_54_0544_2023_12.html",
    "66c9090eb664df5e8606a70de26aff9671298209130da8d4b1c2e830d20d73c1",
    [31, 30, 1, 0, 1160, 0],
  ],
  [
    "daily_a1_54_0544_2024_01.html",
    "65cd53aea130418663bdd4da7341a8325819e57b7299b4f8a151d1998d00491f",
    [31, 29, 2, 0, 2330, 0],
  ],
  [
    "daily_a1_54_0544_2024_02.html",
    "5e1d13285dbcb389467516caa649c690848756984bb6660cfb4d7a98ac6695a9",
    [29, 21, 8, 0, 1040, 30],
  ],
  [
    "daily_a1_54_0544_2024_03.html",
    "f551ca5841d923312f300c4bd0af12fcb5845733a3c2352f54b1a7aa39aa371b",
    [31, 22, 9, 0, 1270, 360],
  ],
  [
    "daily_a1_54_0544_2024_12.html",
    "4e1ab11b67fb6ae7962ef248e93059abcb95826da4d0f4510afdbd4b22e6fcfa",
    [31, 25, 6, 0, 3110, 150],
  ],
  [
    "daily_a1_54_0544_2025_01.html",
    "0e7a215a3e26b082a7bcfa25e3395376d0434db8b3f8504b7dfcd075fd11b51b",
    [31, 22, 9, 0, 2570, 240],
  ],
  [
    "daily_a1_54_0544_2025_02.html",
    "aa0b0650dcd8b55b33fadaed019050aeea85bc5df31f35f1f21ba3c8f2f3f623",
    [28, 13, 15, 0, 2560, 1510],
  ],
  [
    "daily_a1_54_0544_2025_03.html",
    "76e91d9ec0e56a818bb27e4eaa1e6dd6ec6a609c8f7f23156d70fbab3e072456",
    [31, 9, 22, 0, 330, 330],
  ],
  [
    "daily_a1_54_0544_2025_12.html",
    "2d8e30fe3399906854da085065658c527980402ea4f230520978b43d91b65e79",
    [31, 20, 11, 0, 1030, 370],
  ],
  [
    "daily_a1_54_0544_2026_01.html",
    "7e7543225aadc447a7c7ea7ef12bed4f1a5a2377df308f310858d68a892e3404",
    [31, 11, 20, 0, 2210, 2200],
  ],
  [
    "daily_a1_54_0544_2026_02.html",
    "06bb8a01bd33cb500c6bfd6baa01e7e17ac1a9a272bb2dbd8c6980cf76cd35f7",
    [28, 10, 18, 0, 710, 440],
  ],
  [
    "daily_a1_54_0544_2026_03.html",
    "fe5dbba12c920260fff3c95722424a575d6552fbb0b9980b47958ea546450411",
    [31, 17, 14, 0, 70, 290],
  ],
  [
    "daily_a1_54_0544_2026_12.html",
    "71139efbf766c0679a2dd81c04a622568f800eba4cacf0d81a3071d5d47b7552",
    [31, 0, 0, 31, 0, 0],
  ],
  [
    "daily_s1_48_47610_2026_01.html",
    "eeb06f4f80e8db69ad2d4ea3cf0b82b7a6343a748bcf1d7756d2a623e4479bbe",
    [31, 31, 0, 0, 300, 0],
  ],
];

const entryFor = (file: string): SourceEntry =>
  file.startsWith("daily_s1_")
    ? naganoS1Entry()
    : file.includes("_54_0544_")
      ? yuzawaEntry()
      : nozawaEntry();
const bytes = (f: string) => new Uint8Array(readFileSync(join(JMA_FIXTURES, f)));
const raw = (f: string) =>
  jmaResponse(bytes(f), { fetched_at_ms: Date.parse("2026-11-30T21:56:00Z") });
const ymOf = (f: string) => {
  const m = /_(\d{4})_(\d\d)\.html$/.exec(f)!;
  return [Number(m[1]), Number(m[2])] as const;
};

type Ref = { day: string; mm: number | null; final: boolean };

/** Independent reference reader: regex over the data rows; legend markers by hand. */
function reference(f: string): Ref[] {
  const html = Buffer.from(bytes(f)).toString("utf8");
  const col = f.startsWith("daily_s1_") ? 17 : 16;
  const [y, m] = ymOf(f);
  const out: Ref[] = [];
  const rows = [...html.matchAll(/<tr class="mtx" style="text-align:right;">(.*?)<\/tr>/g)].map(
    (x) => x[1]!,
  );
  rows.forEach((row, i) => {
    const tds = [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((x) => x[1]!);
    const day = `${y}-${String(m).padStart(2, "0")}-${String(i + 1).padStart(2, "0")}`;
    const v = tds[col]!;
    const mk = /^(\d+|--)( [)\]])?$/.exec(v);
    if (mk === null) {
      assert.equal(v, "///", `${f} ${day}: only /// is missing in these pages`);
      out.push({ day, mm: null, final: false });
      return;
    }
    out.push({ day, mm: mk[1] === "--" ? 0 : Number(mk[1]) * 10, final: mk[2] === undefined });
  });
  return out;
}

function totals(items: Ref[]): Golden {
  const g: Golden = [items.length, 0, 0, 0, 0, 0];
  for (const x of items) {
    if (x.mm === null) g[3]++;
    else if (x.final) {
      g[1]++;
      g[4] += x.mm;
    } else {
      g[2]++;
      g[5] += x.mm;
    }
  }
  return g;
}

function okDays(r: ParseResult): DayValue[] {
  assert.ok(r.ok, `expected ok, got ${JSON.stringify(r).slice(0, 300)}`);
  return r.days;
}

function asRef(days: DayValue[]): Ref[] {
  return days.map((d) => {
    if ("missing" in d) {
      assert.equal(d.reason, "not_measured", d.day);
      return { day: d.day, mm: null, final: false };
    }
    return { day: d.day, mm: d.mm, final: d.final };
  });
}

describe("JMA fixtures are the recorded pages", () => {
  for (const [f, sha, golden] of PAGES)
    it(`${f}: sha256 and Python goldens`, () => {
      assert.equal(sha256hex(bytes(f)), sha, "fixture changed");
      assert.deepEqual(totals(reference(f)), golden, "reference reader vs Python goldens");
    });

  it("each station has Dec–Mar of 3 winters (2023/24, 2024/25, 2025/26)", () => {
    for (const st of ["48_0393", "54_0544"])
      for (const w of [2023, 2024, 2025])
        for (const [y, m] of [
          [w, 12],
          [w + 1, 1],
          [w + 1, 2],
          [w + 1, 3],
        ] as const) {
          const f = `daily_a1_${st}_${y}_${String(m).padStart(2, "0")}.html`;
          assert.ok(
            PAGES.some(([p]) => p === f),
            f,
          );
        }
  });
});

describe("jma-etrn@1 backtest on the recorded pages (§12)", () => {
  for (const [f, , golden] of PAGES)
    it(`${f}: every day exactly as the reference; goldens`, () => {
      const got = asRef(okDays(parse(raw(f), entryFor(f))));
      const want = reference(f);
      assert.equal(got.length, want.length);
      for (let i = 0; i < want.length; i++) assert.deepEqual(got[i], want[i], `${f} day ${i + 1}`);
      assert.deepEqual(totals(got), golden);
    });

  for (const st of ["48_0393", "54_0544"])
    for (const w of [2023, 2024, 2025])
      it(`${st} winter ${w}/${w + 1}: Dec–Mar in one parse (four responses) = the four pages`, () => {
        const files = [`${w}_12`, `${w + 1}_01`, `${w + 1}_02`, `${w + 1}_03`].map(
          (s) => `daily_a1_${st}_${s}.html`,
        );
        const days = okDays(
          engine.create({ field: "降雪の深さの合計" }).parse(entryFor(files[0]!), files.map(raw)),
        );
        assert.equal(days.length, 31 + 31 + (w + 1 === 2024 ? 29 : 28) + 31);
        assert.deepEqual(asRef(days), files.flatMap(reference));
      });

  it("spot checks (hand-read from the pages)", () => {
    const by = (f: string) => new Map(okDays(parse(raw(f), entryFor(f))).map((d) => [d.day, d]));
    const noz11 = by("daily_a1_48_0393_2026_11.html");
    assert.deepEqual(noz11.get("2026-11-29"), { day: "2026-11-29", mm: 160, final: true }); // 16
    assert.deepEqual(noz11.get("2026-11-30"), { day: "2026-11-30", mm: 0, final: true }); // 0
    const noz12 = by("daily_a1_48_0393_2025_12.html");
    assert.deepEqual(noz12.get("2025-12-27"), { day: "2025-12-27", mm: 0, final: false }); // "0 ]"
    const yuz = by("daily_a1_54_0544_2025_02.html");
    assert.deepEqual(yuz.get("2025-02-18"), { day: "2025-02-18", mm: 500, final: false }); // "50 )": R2a review, not final
    assert.deepEqual(yuz.get("2025-02-25"), { day: "2025-02-25", mm: 0, final: false }); // "0 ]"
    const yuz12 = by("daily_a1_54_0544_2025_12.html");
    assert.deepEqual(yuz12.get("2025-12-27"), { day: "2025-12-27", mm: 80, final: false }); // "8 ]"
    const nag = by("daily_s1_48_47610_2026_01.html");
    assert.deepEqual(nag.get("2026-01-11"), { day: "2026-01-11", mm: 90, final: true }); // 9
    assert.deepEqual(nag.get("2026-01-01"), { day: "2026-01-01", mm: 0, final: true }); // --
  });

  it("the live December 2026 pages (day 1 in progress, no day links): 31 days missing, never 0", () => {
    for (const f of ["daily_a1_48_0393_2026_12.html", "daily_a1_54_0544_2026_12.html"]) {
      const days = okDays(parse(raw(f), entryFor(f)));
      assert.equal(days.length, 31);
      for (const d of days)
        assert.deepEqual(d, { day: d.day, missing: true, reason: "not_measured" });
    }
  });

  it("a page read for the other station fails whole (schema)", () => {
    const r = parse(raw("daily_a1_48_0393_2026_01.html"), yuzawaEntry());
    assert.ok(!r.ok && r.error === "schema");
  });

  it("a truncated recorded page is refused, never read in part", () => {
    const b = bytes("daily_a1_54_0544_2026_01.html");
    const cut = Buffer.from(b).toString("utf8");
    const at = cut.indexOf('<tr class="mtx" style="text-align:right;">') + 5000;
    const r = parse(jmaResponse(cut.slice(0, at)), yuzawaEntry());
    assert.ok(!r.ok && r.error === "format", JSON.stringify(r).slice(0, 200));
  });

  it("the legend page (値欄の記号の説明) documents every marker the engine accepts", () => {
    const legend = Buffer.from(bytes("remark.html")).toString("utf8");
    for (const s of ["--", ")", "]", "×", "///", "空白", "#", "準正常値", "資料不足値"])
      assert.ok(legend.includes(s), s);
  });
});

describe("jma-etrn@1 determinism (§12.3 item 4, O5)", () => {
  const digest = (r: ParseResult) => createHash("sha256").update(JSON.stringify(r)).digest("hex");
  const F = "daily_a1_54_0544_2026_02.html";

  it("twice in one process: byte-identical results", () => {
    assert.equal(digest(parse(raw(F), yuzawaEntry())), digest(parse(raw(F), yuzawaEntry())));
  });

  it("in a fresh process: the same result", () => {
    const here = digest(parse(raw(F), yuzawaEntry()));
    const mod = pathToFileURL(join(ORACLE_SRC, "engines", "jma-etrn", "v1.ts")).href;
    const helper = new URL("../../helpers/readers-r2a.ts", import.meta.url).href;
    const script = `
      import { readFileSync } from "node:fs";
      import { createHash } from "node:crypto";
      const { parse } = await import(${JSON.stringify(mod)});
      const { jmaResponse, yuzawaEntry } = await import(${JSON.stringify(helper)});
      const body = new Uint8Array(readFileSync(${JSON.stringify(join(JMA_FIXTURES, F))}));
      const r = parse(jmaResponse(body, { fetched_at_ms: ${Date.parse("2026-11-30T21:56:00Z")} }), yuzawaEntry());
      process.stdout.write(createHash("sha256").update(JSON.stringify(r)).digest("hex"));
    `;
    const p = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, TZ: "America/St_Johns", LANG: "ja_JP.UTF-8" },
    });
    assert.equal(p.status, 0, p.stderr);
    assert.equal(p.stdout, here);
  });
});
