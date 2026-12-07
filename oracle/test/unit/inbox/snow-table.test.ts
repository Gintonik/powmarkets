// docs/oracle.md Appendix A.11 "SNOW_TABLE block" (v3.2; display and triage only).
// Written from the spec only (the feature is being built in parallel). Conventions: powscout-v3.test.ts
// (report3, pick3) and powscout-alert.test.ts (intake with a recording notifier).
//
// Assumptions where the wording is not fixed (say so in review if they are wrong):
// - Errors on a value are reported on that key's line with that key (as A.2/A.4 errors); a missing key and a
//   second SNOW_TABLE are only checked as "rejected, with an error naming the key / the type".
// - "all required" means `unknown` is not accepted for a required key (A.2 + A.5 rule).
// - A SNOW_TABLE in a `POWSCOUT REPORT v2` report is an error ("in any v3 submission"; the v2 `type` enum).
// - The stored fields keep the entries' names in the given order, and a dropped trailing `...` leaves no `...`
//   in them; the exact stored shape of a list is not fixed, so tests look at JSON.stringify(fields).
// - A.11 (amended) lets a list value be up to 1000 characters.
// - Unknown keys follow the parser's R9 convention: error on the key's line with key null, name never echoed.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { INBOX_SRC, ORACLE_ROOT } from "../../helpers/paths.ts";
import { parsePowscout, type ParseResult } from "../../../src/inbox/powscout.ts";
import { submit, retryPending, type IntakeDeps } from "../../../src/inbox/intake.ts";
import type { InboxAlert, Notifier } from "../../../src/inbox/notify.ts";
import { openInboxStore, type InboxStore } from "../../../src/inbox/store.ts";
import {
  HOUR,
  MINUTE,
  NOW,
  REGIONS,
  RUN,
  assertErrorAt,
  assertOk,
  assertRejected,
  blockText,
  ctx,
  edit,
  lineOf,
  pickFields,
  report,
  utcMinute,
  type Fields,
} from "../../helpers/powscout.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const parse = (text: string, over: Parameters<typeof ctx>[0] = {}): ParseResult =>
  parsePowscout(text, ctx(over));

const V3 = "POWSCOUT REPORT v3";
function report3(...blocks: Fields[]): string {
  return [V3, blocks.map(blockText).join("\n\n"), "END"].join("\n");
}

const CCS = [
  "CH",
  "FR",
  "AT",
  "IT",
  "JP",
  "US",
  "CA",
  "NZ",
  "CL",
  "AR",
  "NO",
  "SE",
  "DE",
  "ES",
  "AD",
];

/** n entries `<name> <CC> <cm>`; names are `<prefix>NN`, cm from 0 to 999 at the ends. */
function entries(prefix: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => {
    const cm = i === 0 ? 0 : i === n - 1 ? 999 : i * 7;
    return `${prefix}${String(i + 1).padStart(2, "0")} ${CCS[i % CCS.length]!} ${cm}`;
  });
}
const list = (prefix: string, n: number): string => entries(prefix, n).join("; ");

const L03 = list("Aa", 15);
const L36 = list("Bb", 15);
const L69 = list("Cc", 15);
const SOURCE = "snow-forecast.com top resorts, summit";

function table(): Fields {
  return [
    ["type", "SNOW_TABLE"],
    ["run_time_utc", RUN],
    ["source", SOURCE],
    ["next_0_3_days", L03],
    ["next_3_6_days", L36],
    ["next_6_9_days", L69],
    ["notes", "copied from the site's top-20 page"],
  ];
}

/** The A.10 Zermatt PICK at RUN (as powscout-v3.test.ts pick3, one station). */
function pick3(): Fields {
  return [
    ["type", "PICK"],
    ["run_time_utc", RUN],
    ["storm_id", "ALPS-20261204-zermatt"],
    ["rank", "1"],
    ["region", "Alps"],
    ["resort", "Zermatt"],
    ["country", "CH"],
    ["resort_lat_lon", "45.9763, 7.6586"],
    ["resort_timezone", "Europe/Zurich"],
    ["resort_top_m", "3883"],
    ["storm_window_local", "2026-12-04T00:00+01:00/2026-12-07T00:00+01:00"],
    ["storm_window_utc", "2026-12-03T23:00Z/2026-12-06T23:00Z"],
    ["models_cm", "ICON-EU=45, IFS=38, GFS=30, GEM=unknown"],
    ["confidence", "medium - models agree on timing, ICON wetter"],
    ["station_1_name", "Gornergrat"],
    ["station_1_network", "SLF IMIS"],
    ["station_1_id", "ZER2"],
  ];
}

function assertKeyError(text: string, key: string): void {
  assertErrorAt(parse(text), lineOf(text, `${key}: `), key);
}

/** Rejected with some error that names `key` (as the error key or in the message). */
function assertNames(r: ParseResult, key: string): void {
  assertRejected(r);
  assert.ok(
    r.errors.some((e) => e.key === key || e.message.includes(key)),
    `expected an error naming ${key}; got ${JSON.stringify(r.errors, null, 1)}`,
  );
}

class Rec implements Notifier {
  sent: InboxAlert[] = [];
  notify(alert: InboxAlert): Promise<void> {
    this.sent.push(alert);
    return Promise.resolve();
  }
}

function setup(): { deps: IntakeDeps; store: InboxStore; n: Rec } {
  const n = new Rec();
  const store = openInboxStore(join(makeTmpDir("inbox-snow-table"), "inbox.sqlite"));
  return { deps: { store, regions: REGIONS, notifier: n, now: () => NOW }, store, n };
}
const send = (deps: IntakeDeps, body: string) =>
  submit(deps, { sender: "powscout", source: "json", form: "report", body });

const LISTS = ["next_0_3_days", "next_3_6_days", "next_6_9_days"] as const;

// ---------------------------------------------------------------------------------------------
describe("A.11 a valid SNOW_TABLE", () => {
  it("15 entries in each list are accepted as one SNOW_TABLE block", () => {
    const r = parse(report3(table()));
    assertOk(r);
    assert.equal(r.reports.length, 1);
    assert.equal(r.reports[0]!.blocks.length, 1);
    assert.equal(r.reports[0]!.blocks[0]!.type, "SNOW_TABLE");
    assert.equal(r.reports[0]!.blocks[0]!.fields["source"], SOURCE);
  });

  it("is stored as a blocks row of type SNOW_TABLE, storm_id and resort empty, rank null", async () => {
    const { deps, store } = setup();
    const res = await send(deps, report3(table()));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    assert.equal(res.blocks, 1);
    const rows = store.listBlocks();
    assert.equal(rows.length, 1);
    const b = rows[0]!;
    assert.equal(b.type, "SNOW_TABLE");
    assert.equal(b.storm_id, "");
    assert.equal(b.resort, "");
    assert.equal(b.rank, null);
    assert.equal(b.run_time_utc, RUN);
    assert.equal(b.received_at, NOW);
    assert.equal(b.fields["source"], SOURCE);
    // entries kept in the given order, all 45 present
    const s = JSON.stringify(b.fields);
    for (const [p, key] of [
      ["Aa", "next_0_3_days"],
      ["Bb", "next_3_6_days"],
      ["Cc", "next_6_9_days"],
    ] as const) {
      assert.ok(key in b.fields, `${key} stored`);
      let last = -1;
      for (const e of entries(p, 15)) {
        const name = e.split(" ")[0]!;
        const at = s.indexOf(name);
        assert.ok(at > last, `${name} missing or out of order in ${s}`);
        last = at;
      }
    }
    assert.equal(
      store.lastSeen(),
      NOW,
      "an accepted SNOW_TABLE submission counts as seen (heartbeat rule)",
    );
    store.close();
  });

  it("notes is optional; notes of 300 characters accepted", () => {
    assertOk(parse(report3(edit(table(), { notes: null }))));
    assertOk(parse(report3(edit(table(), { notes: "n".repeat(300) }))));
  });

  it("names: 1 and 48 characters, spaces, apostrophes and accents accepted", () => {
    const v = [
      "X CH 1",
      `${"N".repeat(48)} FR 2`,
      "Val d'Isère FR 30",
      "Hakuba Happo-one JP 120",
    ].join("; ");
    for (const key of LISTS) assertOk(parse(report3(edit(table(), { [key]: v }))));
  });

  it("a list over 300 characters (A.11 amended: ≤ 1000) is accepted: 15 entries with 48-character names", () => {
    // 15 × 55 + 14 × 2 = 853, the longest valid list; with `; ...` 858. 1000 itself cannot be reached by
    // valid entries, so the upper edge is checked as "1001 refused" below.
    const big = Array.from(
      { length: 15 },
      (_, i) => `${String(i).padStart(2, "0")}${"N".repeat(46)} CH 999`,
    ).join("; ");
    assert.equal(big.length, 853);
    for (const key of LISTS) {
      assertOk(parse(report3(edit(table(), { [key]: big }))));
      assertOk(parse(report3(edit(table(), { [key]: `${big}; ...` }))));
    }
  });

  it("a list value of 1001 characters is refused", () => {
    // 17 entries of 54 joined by "; " (950), padded to 1001 (also over 15 entries; any rule refuses it)
    const v = Array.from(
      { length: 17 },
      (_, i) => `${String(i).padStart(2, "0")}${"N".repeat(45)} CH 999`,
    ).join("; ");
    const v1001 = v + "N".repeat(1001 - v.length);
    assert.equal(v1001.length, 1001);
    assertKeyError(report3(edit(table(), { next_0_3_days: v1001 })), "next_0_3_days");
  });

  it("source of 120 characters accepted", () => {
    assertOk(parse(report3(edit(table(), { source: "s".repeat(120) }))));
  });

  it("`none` is accepted for each list, and for all three", () => {
    for (const key of LISTS) assertOk(parse(report3(edit(table(), { [key]: "none" }))));
    assertOk(
      parse(
        report3(
          edit(table(), { next_0_3_days: "none", next_3_6_days: "none", next_6_9_days: "none" }),
        ),
      ),
    );
  });

  it("a trailing `; ...` or ` ...` is tolerated and dropped (also after 15 entries)", async () => {
    for (const tail of ["; ...", " ..."]) {
      const { deps, store } = setup();
      const t = edit(table(), {
        next_0_3_days: `${L03}${tail}`,
        next_3_6_days: `Zermatt CH 45; Tignes FR 30${tail}`,
      });
      assertOk(parse(report3(t)));
      const res = await send(deps, report3(t));
      assert.equal(res.status, "accepted", JSON.stringify(res.errors));
      const f = store.listBlocks()[0]!.fields;
      assert.ok(
        !JSON.stringify(f).includes("..."),
        `the trailing ... should be dropped: ${JSON.stringify(f)}`,
      );
      assert.ok(JSON.stringify(f).includes("Tignes"), "the last real entry stays");
      assert.ok(JSON.stringify(f).includes("Aa15"), "the 15th entry stays");
      store.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.11 list values refused", () => {
  const bad: [string, string][] = [
    ["16 entries", list("Dd", 16)],
    ["16 entries then ; ...", `${list("Dd", 16)}; ...`],
    ["CC lower-case three letters (usa)", "Alta usa 30"],
    ["CC three letters (USA)", "Alta USA 30"],
    ["CC lower-case (us)", "Alta us 30"],
    ["CC one letter", "Alta U 30"],
    ["CC with a digit", "Alta U1 30"],
    ["cm 1000", "Alta US 1000"],
    ["cm negative", "Alta US -1"],
    ["cm decimal", "Alta US 12.5"],
    ["cm with unit", "Alta US 30cm"],
    ["cm missing", "Alta US"],
    ["empty name", "US 30"],
    ["empty name among entries", "Zermatt CH 45; US 30"],
    ["49-character name", `${"N".repeat(49)} US 30`],
    ["empty entry", "Zermatt CH 45; ; Alta US 30"],
    ["none mixed with entries", "none; Alta US 30"],
    ["unknown", "unknown"],
  ];
  for (const [why, v] of bad) {
    for (const key of LISTS) {
      it(`${key}: ${why}`, () => {
        assertKeyError(report3(edit(table(), { [key]: v })), key);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.11 A.2 character rule in names, source and notes", () => {
  const hidden: [string, string][] = [
    ["TAB", "\t"],
    ["U+200B zero-width space (Cf)", "​"],
    ["U+00AD soft hyphen (Cf)", "­"],
    ["U+202E right-to-left override (Cf)", "‮"],
    ["U+FEFF BOM (Cf)", "﻿"],
    ["U+2028 line separator (Zl)", " "],
    ["U+2029 paragraph separator (Zp)", " "],
    ["U+0085 NEL (Cc)", "\u0085"],
  ];
  for (const [why, c] of hidden) {
    it(`name with ${why} refused`, () => {
      const r = parse(report3(edit(table(), { next_3_6_days: `Zer${c}matt CH 45` })));
      assertRejected(r);
    });
    it(`source with ${why} refused`, () => {
      assertRejected(parse(report3(edit(table(), { source: `snow${c}forecast` }))));
    });
    it(`notes with ${why} refused`, () => {
      assertRejected(parse(report3(edit(table(), { notes: `copied${c}here` }))));
    });
  }
  it("name with a control character (U+0007) refused", () => {
    assertRejected(parse(report3(edit(table(), { next_0_3_days: "Zer\u0007matt CH 45" }))));
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.11 keys", () => {
  /** R9: unknown key → error on its line, key null, its name not echoed. */
  function assertUnknownKey(text: string, key: string): void {
    const r = parse(text);
    assertErrorAt(r, lineOf(text, `${key}: `), null);
    for (const e of r.errors) assert.ok(!e.message.includes(key), e.message);
  }

  it("an unknown key is an error (R9: key null, not echoed)", () => {
    assertUnknownKey(report3(edit(table(), { colour: "blue" })), "colour");
  });

  it("next_9_12_days is an unknown key (R9: key null, not echoed)", () => {
    assertUnknownKey(report3(edit(table(), { next_9_12_days: "Alta US 3" })), "next_9_12_days");
  });

  for (const [k, v] of [
    ["storm_id", "ALPS-20261204-zermatt"],
    ["rank", "1"],
    ["resort", "Zermatt"],
    ["region", "Alps"],
    ["models_cm", "ICON-EU=45, IFS=38"],
    ["confidence", "medium - x"],
    ["station_1_name", "Gornergrat"],
  ] as const) {
    it(`${k} is refused in a SNOW_TABLE`, () => {
      assertKeyError(report3(edit(table(), { [k]: v })), k);
    });
  }

  for (const k of ["run_time_utc", "source", ...LISTS]) {
    it(`missing ${k} is an error`, () => {
      assertNames(parse(report3(edit(table(), { [k]: null }))), k);
    });
  }

  it("duplicate key is an error", () => {
    const text = report3([...table(), ["source", "again"]]);
    assertRejected(parse(text));
  });

  it("source over 120 characters is an error", () => {
    assertKeyError(report3(edit(table(), { source: "s".repeat(121) })), "source");
  });

  it("source `unknown` is an error (required)", () => {
    assertKeyError(report3(edit(table(), { source: "unknown" })), "source");
  });

  it("notes over 300 characters is an error", () => {
    assertKeyError(report3(edit(table(), { notes: "n".repeat(301) })), "notes");
  });

  it("run_time_utc bad syntax, in the future, or more than 6 h old is an error", () => {
    for (const v of ["2026-12-01 04:00", utcMinute(NOW + 10 * MINUTE), utcMinute(NOW - 7 * HOUR)]) {
      assertKeyError(report3(edit(table(), { run_time_utc: v })), "run_time_utc");
    }
  });

  it("a SNOW_TABLE in a v4 report is accepted (A.12) and stored", async () => {
    const text = report3(table()).replace(V3, "POWSCOUT REPORT v4");
    assertOk(parse(text));
    const { deps, store } = setup();
    const res = await send(deps, text);
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    assert.equal(store.listBlocks()[0]!.type, "SNOW_TABLE");
    store.close();
  });

  it("a v3 and a v4 report each with a SNOW_TABLE in one submission → error (one per submission)", () => {
    const text = [report3(table()), report3(table()).replace(V3, "POWSCOUT REPORT v4")].join(
      "\n\n",
    );
    assertNames(parse(text), "SNOW_TABLE");
  });

  it("a SNOW_TABLE in a v2 report is an error", () => {
    assertRejected(parse(report(table())));
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.11 at most one SNOW_TABLE per submission", () => {
  it("two in one report → error", () => {
    const second = edit(table(), { source: "another site" });
    assertNames(parse(report3(table(), second)), "SNOW_TABLE");
  });

  it("two in two reports of one submission → error", () => {
    const text = [report3(table()), report3(edit(table(), { source: "another site" }))].join(
      "\n\n",
    );
    assertNames(parse(text), "SNOW_TABLE");
  });

  it("a rejected submission stores no blocks", async () => {
    const { deps, store } = setup();
    const res = await send(deps, report3(table(), table()));
    assert.equal(res.status, "rejected");
    assert.equal(store.listBlocks().length, 0);
    store.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.11 together with PICK blocks", () => {
  it("SNOW_TABLE and a PICK in one v3 report: accepted, both stored", async () => {
    const text = report3(pick3(), table());
    assertOk(parse(text));
    const { deps, store } = setup();
    const res = await send(deps, text);
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    assert.equal(res.blocks, 2);
    const rows = store.listBlocks();
    const types = rows.map((b) => b.type as string).sort();
    assert.deepEqual(types, ["PICK", "SNOW_TABLE"]);
    const p = rows.find((b) => b.type === "PICK")!;
    assert.equal(p.storm_id, "ALPS-20261204-zermatt");
    assert.equal(p.resort, "Zermatt");
    assert.equal(p.rank, 1);
    assert.equal(store.currentPick("ALPS-20261204-zermatt", 1)?.resort, "Zermatt");
    store.close();
  });

  it("SNOW_TABLE before two PICKs in one v3 report: accepted", () => {
    const p2 = edit(pick3(), { rank: "2", resort: "Saas-Fee" });
    assertOk(parse(report3(table(), pick3(), p2)));
  });

  it("a v2 report of PICKs plus a v3 report with the SNOW_TABLE: accepted", () => {
    assertOk(parse([report(pickFields()), report3(table())].join("\n\n")));
  });

  it("a SNOW_TABLE with a different run_time_utc than the PICK in its report → error", () => {
    const t = edit(table(), {
      run_time_utc: utcMinute(Date.parse("2026-12-01T04:00:00Z") + MINUTE),
    });
    assertRejected(parse(report3(pick3(), t)));
  });

  it("an error in the SNOW_TABLE rejects the PICK too", () => {
    const r = parse(report3(pick3(), edit(table(), { next_0_3_days: "Alta usa 30" })));
    assertRejected(r);
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.11 never creates an alert", () => {
  it("a SNOW_TABLE submission sends no alert and leaves none pending", async () => {
    const { deps, store, n } = setup();
    const res = await send(deps, report3(table()));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    await retryPending(deps);
    assert.deepEqual(n.sent, [], `no alert expected, got ${JSON.stringify(n.sent)}`);
    assert.deepEqual(store.pendingAlerts(), []);
    store.close();
  });

  it("with a PICK, no alert mentions the table (only the PICK's own alerts)", async () => {
    const { deps, store, n } = setup();
    const res = await send(deps, report3(pick3(), table()));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    await retryPending(deps);
    const all = JSON.stringify(n.sent) + JSON.stringify(store.pendingAlerts());
    for (const s of ["SNOW_TABLE", "snow-forecast", "Aa01", "Bb01", "Cc01"]) {
      assert.ok(!all.includes(s), `an alert mentions ${s}: ${all}`);
    }
    store.close();
  });
});

// ---------------------------------------------------------------------------------------------
// §14.6 `recent`: an accepted block prints `  <type> storm_id=<q> resort=<q> rank=<n or -> line=<n>`.
describe("A.11 `inbox recent` lists a SNOW_TABLE row", () => {
  it('as `SNOW_TABLE storm_id="" resort="" rank=- line=<n>`, next to a PICK', async () => {
    const dir = makeTmpDir("inbox-snow-table-recent");
    const path = join(dir, "inbox.sqlite");
    const store = openInboxStore(path);
    const deps: IntakeDeps = { store, regions: REGIONS, notifier: new Rec(), now: () => NOW };
    const res = await send(deps, report3(pick3(), table()));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    store.close();
    const r = spawnSync(
      process.execPath,
      [join(INBOX_SRC, "recent.ts"), "--db", path, "--limit", "5"],
      {
        cwd: ORACLE_ROOT,
        encoding: "utf8",
        timeout: 30_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C", LC_ALL: "C", TZ: "UTC" },
      },
    );
    const show = `exit ${String(r.status)}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;
    assert.equal(r.status, 0, show);
    const text = report3(pick3(), table());
    assert.match(r.stdout, /^#\d+ \S.* accepted sender="powscout"$/m, show);
    assert.match(
      r.stdout,
      /^ {2}PICK storm_id="ALPS-20261204-zermatt" resort="Zermatt" rank=1 line=2$/m,
      show,
    );
    assert.match(
      r.stdout,
      new RegExp(
        `^ {2}SNOW_TABLE storm_id="" resort="" rank=- line=${lineOf(text, "type: SNOW_TABLE")}$`,
        "m",
      ),
      show,
    );
    assert.ok(!r.stdout.includes("Aa01"), `recent never prints the body\n${show}`);
  });
});
