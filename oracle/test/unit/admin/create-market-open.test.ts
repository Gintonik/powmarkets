// docs/oracle.md §20.12 for create-market: an entry's placement_waiver is printed in the summary; an
// entry whose region is an open label (not in regions.yaml) is accepted; the rules text does not
// change. Base: the DEPTH_GAIN fixture entry 40 (helpers/depth.ts) with the create-depth golden.
// Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runCreateMarket } from "../../../src/admin/create-market.ts";
import { ataOf } from "../../../../services/common/test/helpers/program.ts";
import {
  FakeChain,
  G1,
  IDL_PATH,
  chainConfig,
  makeRoles,
  runTool,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
} from "../../helpers/admin.ts";
import {
  D40,
  DEPTH_ID,
  depthDoc,
  depthEntry,
  writeDepthSources,
  type Doc,
  type Obj,
} from "../../helpers/depth.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { autoDoc } from "../../helpers/auto-sources.ts";

const roles = makeRoles("admin-create-open-keys");
const ADMIN = roles.admin.keypair.publicKey;
const DAY = 86_400n;
const R = 6371.0088;

const WAIVER = {
  by: "owner",
  date: "2026-12-02",
  reason: "Nearest SNOTEL with hourly depth; approved 2026-12-02",
  rules: ["distance"],
};

/** Entry 40's station moved `km` due north of the resort point, declared distance recomputed. */
function moveNorth(d: Doc, km: number): void {
  const e = depthEntry(d, DEPTH_ID);
  const st = e["station"] as Obj;
  const lat1 = e["resort_lat"] as number;
  const lat2 = Number((lat1 + (km / R) * (180 / Math.PI)).toFixed(5));
  st["lat"] = lat2;
  st["lon"] = e["resort_lon"];
  st["distance_km"] = Number(((R * ((lat2 - lat1) * Math.PI)) / 180).toFixed(3));
}

function env(doc: Doc, stormId = "TESTLAND-20261210-alyeska") {
  const d = makeTmpDir("admin-create-open");
  // rule (§20.14 note): new markets need an auto source; these tests are about something else,
  // so the sources they create on are their auto twins (same id, name, url: rules text and goldens unchanged)
  const f = writeDepthSources(d, autoDoc(doc, [DEPTH_ID]));
  const regions = writeAdminRegions(d);
  const cfg = writeAdminConfig(d, roles);
  const c = new FakeChain(chainConfig(roles), D40.windowStart - DAY);
  c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
  c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  const argv = [
    "--config",
    cfg,
    "--idl",
    IDL_PATH,
    "--sources",
    f.sources,
    "--records-dir",
    join(d, "records"),
    "--regions",
    regions,
    "--display",
    writeAdminDisplay(d),
    "--admin-key",
    roles.admin.path,
    "--source",
    String(DEPTH_ID),
    "--resort",
    "Alyeska",
    "--window-start",
    D40.windowStartLocal,
    "--window-end",
    D40.windowEndLocal,
    "--threshold-mm",
    "250",
    "--market-id",
    "next",
    "--opening-p-bps",
    "5000",
    "--low-confidence",
    "false",
    "--seed",
    "100000000",
    "--storm-id",
    stormId,
  ];
  const rec = join(d, "records");
  return {
    chain: c,
    rec,
    /** --dry-run without a terminal (the default), or a real run answering `yes`. */
    run: (extra: string[] = [], real = false) =>
      real
        ? runTool(runCreateMarket, [...argv, ...extra], { chain: c, answers: ["yes"] })
        : runTool(runCreateMarket, [...argv, "--dry-run", ...extra], { chain: c, isTTY: false }),
  };
}

/** depthDoc() with entry 40's station 30 km away and an owner waiver for the distance. */
function waivedDoc(): Doc {
  const doc = depthDoc();
  moveNorth(doc, 30);
  depthEntry(doc, DEPTH_ID)["placement_waiver"] = WAIVER;
  return doc;
}
const OK = ["--waiver-ok", WAIVER.reason];

describe("§20.12 create-market prints the placement_waiver in its summary", () => {
  it("a waived entry (station 30 km away): exit 0, the summary shows by owner, the date and the reason", async () => {
    const e = env(waivedDoc());
    const r = await e.run(OK);
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 0);
    const lines = [...r.out, ...r.err];
    const line = lines.find((l) => l.includes(WAIVER.reason));
    assert.ok(line !== undefined, `the waiver reason is not printed:\n${r.all}`);
    assert.match(line, /waiver/i, line);
    assert.ok(r.all.includes(WAIVER.date), `the waiver date is not printed:\n${r.all}`);
    assert.match(r.all, /\bowner\b/, "the waiver's `by: owner` is printed");
  });
  it("the rules text and its hash are those of the unwaived golden (the waiver is not in the rules text)", async () => {
    const r = await env(waivedDoc()).run(OK);
    assert.equal(r.code, 0, r.all);
    for (const line of D40.textStands().trimEnd().split("\n"))
      assert.ok(r.all.includes(line), line);
    assert.ok(r.all.includes(D40.hashStands()), "rules SHA-256 unchanged");
  });
  it("an entry without a waiver prints no waiver (at most a line saying there is none)", async () => {
    const r = await env(depthDoc()).run();
    assert.equal(r.code, 0, r.all);
    for (const l of [...r.out, ...r.err].filter((x) => /waiver/i.test(x)))
      assert.match(l, /\b(none|no)\b/i, l);
    assert.ok(!r.all.includes(WAIVER.reason));
  });
});

describe("§20.12 create-market accepts an entry whose region is an open label", () => {
  it('region "Quebec" (not in regions.yaml) with storm id QUEBEC-20261210-alyeska: exit 0, no season warning', async () => {
    const doc = depthDoc();
    depthEntry(doc, DEPTH_ID)["region"] = "Quebec";
    const r = await env(doc, "QUEBEC-20261210-alyeska").run();
    assert.equal(r.code, 0, r.all);
    assert.ok(!r.all.includes("refused:"), r.all);
    assert.ok(!r.all.includes("outside its usual season"), r.all);
    assert.ok(
      !r.all.includes("warning: storm_id code"),
      "an open label never gets the code warning",
    );
    for (const line of D40.textStands().trimEnd().split("\n"))
      assert.ok(r.all.includes(line), line);
  });
});

// §20.12 "Owner confirmation at creation": a waived entry needs --waiver-ok "<reason as printed>"
// (exactly the waiver's reason), recorded with the creation; an empty-after-trim reason exits 2.
describe("§20.12 create-market --waiver-ok", () => {
  const refusedNothing = (e: ReturnType<typeof env>, r: { code: number; all: string }) => {
    assert.equal(r.code, 2, r.all);
    assert.ok(r.all.includes("refused:"), r.all);
    assert.equal(e.chain.sends.length, 0);
  };
  it("a waived entry without --waiver-ok is refused (exit 2, nothing sent), and the waiver is printed", async () => {
    const e = env(waivedDoc());
    const r = await e.run();
    refusedNothing(e, r);
    assert.ok(
      r.all.includes(WAIVER.reason),
      `the waiver is printed:
${r.all}`,
    );
  });
  it("a real run without --waiver-ok is refused too, before anything is sent", async () => {
    const e = env(waivedDoc());
    refusedNothing(e, await e.run([], true));
  });
  for (const [label, v] of [
    ["another reason", "approved"],
    ["the reason with a trailing space", `${WAIVER.reason} `],
    ["the reason in lower case", WAIVER.reason.toLowerCase()],
    ["the reason minus its last character", WAIVER.reason.slice(0, -1)],
  ] as const) {
    it(`--waiver-ok with ${label} is refused`, async () => {
      const e = env(waivedDoc());
      refusedNothing(e, await e.run(["--waiver-ok", v]));
    });
  }
  it("--waiver-ok with the exact reason: dry run exit 0", async () => {
    const r = await env(waivedDoc()).run(OK);
    assert.equal(r.code, 0, r.all);
  });
  it("--waiver-ok with the exact reason: created, and the record holds the confirmation", async () => {
    const e = env(waivedDoc());
    const r = await e.run(OK, true);
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 2);
    const files = readdirSync(join(e.rec, "markets"));
    assert.deepEqual(files, ["123.json"]);
    const text = readFileSync(join(e.rec, "markets", "123.json"), "utf8");
    assert.ok(
      text.includes(WAIVER.reason),
      `the waiver-ok reason is recorded:
${text}`,
    );
  });
  for (const [flag, v] of [
    ["--owner-exception", " "],
    ["--owner-exception", "   "],
    ["--waiver-ok", " "],
    ["--waiver-ok", "	"],
  ] as const) {
    it(`${flag} ${JSON.stringify(v)} (empty after trimming) exits 2, nothing sent`, async () => {
      const e = env(waivedDoc());
      const r = await e.run([...(flag === "--waiver-ok" ? [] : OK), flag, v]);
      assert.equal(r.code, 2, r.all);
      assert.equal(e.chain.sends.length, 0);
    });
  }
});

// Regression (re-check 2026-12-02): a --backup source carrying a placement_waiver could settle
// without owner confirmation. create-market step 4c refuses it:
// `--backup <id> carries a placement waiver; a backup source may not be waived`, even with --waiver-ok.
describe("§20.12 regression: a waived backup source is refused (step 4c)", () => {
  const BACKUP_WAIVER = { ...WAIVER, rules: ["distance"] };
  /** depthDoc() whose backup 8 of source 7 is a D21 station copied from 7 (another station id). */
  function backupDoc(waived: boolean): Doc {
    const doc = depthDoc();
    const primary = depthEntry(doc, 7);
    const i = doc.sources.findIndex((x) => x["id"] === 8);
    const b: Obj = JSON.parse(JSON.stringify(primary)) as Obj;
    b["id"] = 8;
    b["key"] = "meteoswiss-zer-backup";
    b["settlement"] = "manual";
    Reflect.deleteProperty(b, "backup_id");
    Reflect.deleteProperty(b, "parser");
    Reflect.deleteProperty(b, "fetch_at");
    Reflect.deleteProperty(b, "publish_lag_min");
    (b["station"] as Obj)["station_id"] = "ZE2";
    if (waived) b["placement_waiver"] = BACKUP_WAIVER;
    doc.sources[i] = b;
    return doc;
  }
  function g1Env(doc: Doc) {
    const d = makeTmpDir("admin-create-backup");
    const f = writeDepthSources(d, autoDoc(doc, [7, 8]));
    const c = new FakeChain(chainConfig(roles), G1.windowStart - DAY);
    c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
    c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
    const argv = [
      "--config",
      writeAdminConfig(d, roles),
      "--idl",
      IDL_PATH,
      "--sources",
      f.sources,
      "--records-dir",
      join(d, "records"),
      "--regions",
      writeAdminRegions(d),
      "--display",
      writeAdminDisplay(d),
      "--admin-key",
      roles.admin.path,
      "--source",
      "7",
      "--backup",
      "8",
      "--resort",
      "Zermatt",
      "--window-start",
      G1.windowStartLocal,
      "--window-end",
      G1.windowEndLocal,
      "--threshold-mm",
      "250",
      "--market-id",
      "next",
      "--opening-p-bps",
      "5000",
      "--low-confidence",
      "false",
      "--seed",
      "100000000",
      "--storm-id",
      "ALPS-20261203-zermatt",
      "--dry-run",
    ];
    return {
      chain: c,
      run: (extra: string[] = []) =>
        runTool(runCreateMarket, [...argv, ...extra], { chain: c, isTTY: false }),
    };
  }
  it("control: the same v3 market with an unwaived station backup plans (exit 0)", async () => {
    const r = await g1Env(backupDoc(false)).run();
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes("pow.markets rules v3"), r.all);
  });
  it("a waived backup is refused with the exact step-4c text, nothing sent", async () => {
    const e = g1Env(backupDoc(true));
    const r = await e.run();
    assert.equal(r.code, 2, r.all);
    assert.ok(
      r.all.includes(
        "refused: --backup 8 carries a placement waiver; a backup source may not be waived",
      ),
      r.all,
    );
    assert.equal(e.chain.sends.length, 0);
  });
  it("--waiver-ok with the backup's exact reason does not help", async () => {
    const e = g1Env(backupDoc(true));
    const r = await e.run(["--waiver-ok", BACKUP_WAIVER.reason]);
    assert.equal(r.code, 2, r.all);
    assert.ok(r.all.includes("a backup source may not be waived"), r.all);
    assert.equal(e.chain.sends.length, 0);
  });
});
