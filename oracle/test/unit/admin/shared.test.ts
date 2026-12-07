// docs/oracle.md §18.2–§18.3, §3.7, SPEC §6.3, §7.1: oracle/src/admin/shared.ts. Flag parsing (every
// refusal, --yes/--dry-run, terminal rule), toWholeMm goldens (rounding down once), localToInstant
// (DST gap and fold refused), seriesText POWOBS/1 and /2 goldens (hash by sha256sum), rulesResort,
// atomic JSON writes, and the create_market / seed_liquidity builders against the harness reference.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AdminRefusal,
  buildCreateMarketIxs,
  buildSeedIxs,
  localToInstant,
  parseCreateArgs,
  parseSettleArgs,
  rulesResort,
  seriesText,
  toWholeMm,
  writeJsonAtomic,
  type Unit,
} from "../../../src/admin/shared.ts";
import { loadSources } from "../../../src/sources.ts";
import { createCoder, loadIdl } from "../../../../services/common/src/idl.ts";
import {
  ataOf,
  ixCreateMarket,
  ixSeedLiquidity,
  pdas,
} from "../../../../services/common/test/helpers/program.ts";
import { seededKeypair } from "../../../../services/common/test/helpers/keys.ts";
import {
  ADMIN_GOLDEN,
  ATA_PROGRAM_ID,
  G1,
  IDL_PATH,
  PROGRAM_ID,
  sha256hex,
  writeAdminSources,
  type Ix,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

function refusedFlags(fn: () => unknown, frag?: string | RegExp): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof AdminRefusal, `expected AdminRefusal, got ${String(e)}`);
    assert.equal(e.check, "flags");
    assert.equal(e.exitCode, 2);
    assert.ok(e.message.startsWith("refused:"), e.message);
    if (frag !== undefined)
      assert.ok(
        typeof frag === "string" ? e.message.includes(frag) : frag.test(e.message),
        `message should name ${String(frag)}: ${e.message}`,
      );
    return true;
  });
}

// ---------------------------------------------------------------- flags

const COMMON = ["--config", "c.json", "--idl", "idl.json", "--records-dir", "rec"];
const CREATE: string[] = [
  ...COMMON,
  "--admin-key",
  "admin.json",
  "--source",
  "7",
  "--resort",
  "Zermatt",
  "--window-start",
  "2026-12-03 07:00",
  "--window-end",
  "2026-12-06 07:00",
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
];
const SETTLE: string[] = [
  ...COMMON,
  "--market",
  pdas.market(123n)[0].toBase58(),
  "--day",
  "2026-12-03=12.5cm",
  "--evidence",
  "page.html",
  "--oracle-key",
  "o1.json",
  "--oracle-key",
  "o2.json",
  "--fee-payer",
  "keeper.json",
];
const TTY = { isTTY: true };

/** argv with flag `name` (and its value) removed. */
function without(argv: string[], name: string, bare = false): string[] {
  const i = argv.indexOf(name);
  assert.ok(i >= 0, name);
  const out = [...argv];
  out.splice(i, bare ? 1 : 2);
  return out;
}
/** argv with the value of flag `name` replaced. */
function withValue(argv: string[], name: string, value: string): string[] {
  const i = argv.indexOf(name);
  assert.ok(i >= 0, name);
  const out = [...argv];
  out[i + 1] = value;
  return out;
}

describe("parseCreateArgs (§18.3, §18.4 flags)", () => {
  it("parses a complete argv with defaults", () => {
    const a = parseCreateArgs(CREATE, TTY);
    assert.equal(a.config, "c.json");
    assert.equal(a.idl, "idl.json");
    assert.equal(a.recordsDir, "rec");
    assert.ok(a.sources.endsWith("oracle/sources.yaml"), a.sources);
    assert.ok(a.regions.endsWith("config/regions.yaml"), a.regions);
    assert.equal(a.cuPrice, 0);
    assert.equal(a.dryRun, false);
    assert.equal(a.yes, false);
    assert.equal(a.adminKey, "admin.json");
    assert.equal(a.source, 7);
    assert.equal(a.backup, null);
    assert.equal(a.resort, "Zermatt");
    assert.equal(a.windowStart, "2026-12-03 07:00");
    assert.equal(a.windowEnd, "2026-12-06 07:00");
    assert.equal(a.thresholdMm, 250);
    assert.equal(a.marketId, "next");
    assert.equal(a.openingPBps, 5000);
    assert.equal(a.lowConfidence, false);
    assert.equal(a.seed, 100_000_000n);
  });
  it("parses the optional and defaulted flags when given", () => {
    const a = parseCreateArgs(
      [
        ...withValue(withValue(CREATE, "--market-id", "17"), "--low-confidence", "true"),
        "--backup",
        "8",
        "--sources",
        "/x/s.yaml",
        "--regions",
        "/x/r.yaml",
        "--cu-price",
        "1000000",
        "--dry-run",
      ],
      { isTTY: false },
    );
    assert.equal(a.marketId, 17n);
    assert.equal(a.lowConfidence, true);
    assert.equal(a.backup, 8);
    assert.equal(a.sources, "/x/s.yaml");
    assert.equal(a.regions, "/x/r.yaml");
    assert.equal(a.cuPrice, 1_000_000);
    assert.equal(a.dryRun, true);
  });
  it("u64 seed and market id are exact bigints", () => {
    const a = parseCreateArgs(
      withValue(
        withValue(CREATE, "--seed", "18446744073709551615"),
        "--market-id",
        "9007199254740993",
      ),
      TTY,
    );
    assert.equal(a.seed, 18_446_744_073_709_551_615n);
    assert.equal(a.marketId, 9_007_199_254_740_993n);
  });
  it("an unknown flag is refused and named", () => {
    refusedFlags(() => parseCreateArgs([...CREATE, "--rpc-url", "x"], TTY), "--rpc-url");
    refusedFlags(() => parseCreateArgs([...CREATE, "--yess"], TTY), "--yess");
    refusedFlags(() => parseCreateArgs([...CREATE, "stray"], TTY));
  });
  it("RPC is never a flag (--rpc refused)", () => {
    refusedFlags(() => parseCreateArgs([...CREATE, "--rpc", "http://127.0.0.1:8899"], TTY));
  });
  for (const f of ["--seed", "--source", "--resort", "--admin-key", "--config", "--dry-run"]) {
    it(`a repeated single flag ${f} is refused`, () => {
      const i = CREATE.indexOf(f);
      const extra = f === "--dry-run" ? ["--dry-run", "--dry-run"] : [f, CREATE[i + 1]!];
      refusedFlags(() => parseCreateArgs([...CREATE, ...extra], TTY), f);
    });
  }
  it("a flag at the end without its value is refused", () => {
    refusedFlags(() => parseCreateArgs([...without(CREATE, "--seed"), "--seed"], TTY), "--seed");
  });
  for (const f of [
    "--config",
    "--idl",
    "--records-dir",
    "--admin-key",
    "--source",
    "--resort",
    "--window-start",
    "--window-end",
    "--threshold-mm",
    "--market-id",
    "--opening-p-bps",
    "--low-confidence",
    "--seed",
    "--storm-id",
  ]) {
    it(`a missing required ${f} is refused`, () => {
      refusedFlags(() => parseCreateArgs(without(CREATE, f), TTY), f);
    });
  }
  const malformed: [string, string][] = [
    ["--threshold-mm", "abc"],
    ["--threshold-mm", "25.0"],
    ["--threshold-mm", "-5"],
    ["--threshold-mm", ""],
    ["--seed", "1.5"],
    ["--seed", "1e9"],
    ["--seed", "18446744073709551616"],
    ["--opening-p-bps", "50%"],
    ["--market-id", "last"],
    ["--market-id", "-1"],
    ["--low-confidence", "yes"],
    ["--low-confidence", "True"],
    ["--source", "x"],
    ["--source", "65536"],
  ];
  for (const [f, v] of malformed) {
    it(`a malformed ${f} ${JSON.stringify(v)} is refused as a flag error`, () => {
      refusedFlags(() => parseCreateArgs(withValue(CREATE, f, v), TTY));
    });
  }
  it("--backup must be a source id", () => {
    refusedFlags(() => parseCreateArgs([...CREATE, "--backup", "eight"], TTY));
  });
  for (const v of ["1000001", "-1", "1.5", "x"]) {
    it(`--cu-price ${v} is refused (0..1_000_000)`, () => {
      refusedFlags(() => parseCreateArgs([...CREATE, "--cu-price", v], TTY), "--cu-price");
    });
  }
  it("--cu-price 0 is accepted", () => {
    assert.equal(parseCreateArgs([...CREATE, "--cu-price", "0"], TTY).cuPrice, 0);
  });
  it("range checks are not flag errors: --seed 1000, --opening-p-bps 2999, --threshold-mm 0 parse", () => {
    const a = parseCreateArgs(
      withValue(
        withValue(withValue(CREATE, "--seed", "1000"), "--opening-p-bps", "2999"),
        "--threshold-mm",
        "0",
      ),
      TTY,
    );
    assert.equal(a.seed, 1000n);
    assert.equal(a.openingPBps, 2999);
    assert.equal(a.thresholdMm, 0);
  });
  it("--yes together with --dry-run is refused", () => {
    refusedFlags(() => parseCreateArgs([...CREATE, "--yes", "--dry-run"], TTY));
    refusedFlags(() => parseCreateArgs([...CREATE, "--dry-run", "--yes"], { isTTY: false }));
  });
  it("no terminal and no --yes is refused (a send would need the typed yes)", () => {
    refusedFlags(() => parseCreateArgs(CREATE, { isTTY: false }));
  });
  it("no terminal with --yes is accepted", () => {
    assert.equal(parseCreateArgs([...CREATE, "--yes"], { isTTY: false }).yes, true);
  });
  it("no terminal with --dry-run is accepted (a dry run never prompts)", () => {
    assert.equal(parseCreateArgs([...CREATE, "--dry-run"], { isTTY: false }).dryRun, true);
  });
});

describe("parseSettleArgs (§18.5 flags)", () => {
  it("parses a complete argv", () => {
    const a = parseSettleArgs(
      [...SETTLE, "--day", "2026-12-04=0cm", "--day", "2026-12-05=3.5in@8", "--evidence", "b.csv"],
      TTY,
    );
    assert.equal(a.market, pdas.market(123n)[0].toBase58());
    assert.deepEqual(a.days, [
      { date: "2026-12-03", typed: "12.5cm", value: "12.5", unit: "cm", sourceId: null },
      { date: "2026-12-04", typed: "0cm", value: "0", unit: "cm", sourceId: null },
      { date: "2026-12-05", typed: "3.5in", value: "3.5", unit: "in", sourceId: 8 },
    ]);
    assert.deepEqual(a.evidence, ["page.html", "b.csv"]);
    assert.deepEqual(a.oracleKeys, ["o1.json", "o2.json"]);
    assert.equal(a.feePayer, "keeper.json");
    assert.equal(a.cuPrice, 0);
  });
  it("every unit is accepted: mm cm m in", () => {
    for (const u of ["mm", "cm", "m", "in"]) {
      const a = parseSettleArgs(withValue(SETTLE, "--day", `2026-12-03=1${u}`), TTY);
      assert.equal(a.days[0]!.unit, u);
    }
  });
  const badDays = [
    "2026-12-03=12.5",
    "2026-12-03=12.5 cm",
    "2026-12-03=1.2345cm",
    "2026-12-03=1234567mm",
    "2026-12-03=-1cm",
    "2026-12-03=1,5cm",
    "2026-12-03=.5cm",
    "2026-12-03=5.cm",
    "2026-12-03=12.5km",
    "2026-12-03=12.5CM",
    "2026-12-03=+1cm",
    "2026-13-01=1cm",
    "2026-02-30=1cm",
    "2026-12-3=1cm",
    "12/03/2026=1cm",
    "2026-12-03",
    "2026-12-03=1cm@",
    "2026-12-03=1cm@x",
    "2026-12-03=1cm@65536",
    "2026-12-03=T",
    "",
  ];
  for (const d of badDays) {
    it(`--day ${JSON.stringify(d)} is refused`, () => {
      refusedFlags(() => parseSettleArgs(withValue(SETTLE, "--day", d), TTY));
    });
  }
  it("--oracle-key given once is refused", () => {
    refusedFlags(() => parseSettleArgs(without(SETTLE, "--oracle-key"), TTY), "--oracle-key");
  });
  it("--oracle-key given three times is refused", () => {
    refusedFlags(
      () => parseSettleArgs([...SETTLE, "--oracle-key", "o3.json"], TTY),
      "--oracle-key",
    );
  });
  it("no --evidence is refused", () => {
    refusedFlags(() => parseSettleArgs(without(SETTLE, "--evidence"), TTY), "--evidence");
  });
  it("no --day is refused", () => {
    refusedFlags(() => parseSettleArgs(without(SETTLE, "--day"), TTY), "--day");
  });
  for (const f of ["--market", "--fee-payer", "--config", "--idl", "--records-dir"]) {
    it(`a missing ${f} is refused`, () => {
      refusedFlags(() => parseSettleArgs(without(SETTLE, f), TTY), f);
    });
    it(`a repeated ${f} is refused`, () => {
      const i = SETTLE.indexOf(f);
      refusedFlags(() => parseSettleArgs([...SETTLE, f, SETTLE[i + 1]!], TTY), f);
    });
  }
  it("a malformed --market address is refused as a flag error", () => {
    refusedFlags(() => parseSettleArgs(withValue(SETTLE, "--market", "not-base58!"), TTY));
  });
  it("create-only flags are unknown to settle-manual", () => {
    refusedFlags(() => parseSettleArgs([...SETTLE, "--seed", "5"], TTY), "--seed");
    refusedFlags(() => parseSettleArgs([...SETTLE, "--admin-key", "a.json"], TTY), "--admin-key");
  });
  it("--yes with --dry-run refused; no terminal without --yes refused; dry run needs none", () => {
    refusedFlags(() => parseSettleArgs([...SETTLE, "--yes", "--dry-run"], TTY));
    refusedFlags(() => parseSettleArgs(SETTLE, { isTTY: false }));
    assert.equal(parseSettleArgs([...SETTLE, "--dry-run"], { isTTY: false }).dryRun, true);
    assert.equal(parseSettleArgs([...SETTLE, "--yes"], { isTTY: false }).yes, true);
  });
});

// ---------------------------------------------------------------- units (§3.7)

describe("toWholeMm (§3.7: rounding down once, decimal point only)", () => {
  const goldens: [string, Unit, number][] = [
    ["12.5", "cm", 125],
    ["0.3", "cm", 3],
    ["3.5", "in", 88],
    ["0.1", "in", 2],
    ["1", "in", 25],
    ["0.04", "in", 1],
    // more boundaries
    ["0", "cm", 0],
    ["0", "in", 0],
    ["0.039", "in", 0],
    ["19.72", "in", 500],
    ["19.73", "in", 501],
    ["7.9", "mm", 7],
    ["1.999", "mm", 1],
    ["0.019", "cm", 0],
    ["0.099", "cm", 0],
    ["0.1", "cm", 1],
    ["1.25", "m", 1250],
    ["0.012", "m", 12],
    ["0.001", "m", 1],
    ["999999.999", "cm", 9_999_999],
    ["999999", "mm", 999_999],
    ["999999.999", "in", 25_399_999],
  ];
  for (const [text, unit, mm] of goldens) {
    it(`${text} ${unit} → ${mm} mm`, () => {
      assert.equal(toWholeMm(text, unit), mm);
    });
  }
  for (const bad of [
    "1,5",
    "-1",
    "1.2345",
    "1234567",
    "1e3",
    "",
    ".5",
    "5.",
    "+5",
    "1.5.0",
    "0x10",
    "١٢",
  ]) {
    it(`${JSON.stringify(bad)} throws`, () => {
      assert.throws(() => toWholeMm(bad, "cm"));
    });
  }
});

// ---------------------------------------------------------------- local time

describe("localToInstant (§18.2: YYYY-MM-DD HH:MM in tz; gap and fold refused)", () => {
  const utc = (y: number, mo: number, d: number, h: number, mi = 0) =>
    BigInt(Date.UTC(y, mo - 1, d, h, mi) / 1000);
  it("G1 window start and end", () => {
    assert.equal(localToInstant("2026-12-03 07:00", "Europe/Zurich"), G1.windowStart);
    assert.equal(localToInstant("2026-12-06 07:00", "Europe/Zurich"), G1.windowEnd);
  });
  it("UTC+0 zones and a southern-hemisphere summer offset", () => {
    assert.equal(localToInstant("2026-12-03 00:00", "Africa/Abidjan"), utc(2026, 12, 3, 0));
    assert.equal(localToInstant("2026-12-03 05:00", "America/Denver"), utc(2026, 12, 3, 12));
    assert.equal(localToInstant("2027-01-10 06:00", "Pacific/Auckland"), utc(2027, 1, 9, 17));
  });
  it("around the autumn fold: 01:59 and 03:00 convert, 02:00 and 02:30 (twice) are refused", () => {
    assert.equal(localToInstant("2026-10-25 01:59", "Europe/Zurich"), utc(2026, 10, 24, 23, 59));
    assert.equal(localToInstant("2026-10-25 03:00", "Europe/Zurich"), utc(2026, 10, 25, 2));
    assert.throws(() => localToInstant("2026-10-25 02:30", "Europe/Zurich"));
    assert.throws(() => localToInstant("2026-10-25 02:00", "Europe/Zurich"));
    assert.throws(() => localToInstant("2026-10-25 01:30", "Europe/London"));
  });
  it("around the spring gap: 01:59 and 03:00 convert, 02:00 and 02:30 (missing) are refused", () => {
    assert.equal(localToInstant("2027-03-28 01:59", "Europe/Zurich"), utc(2027, 3, 28, 0, 59));
    assert.equal(localToInstant("2027-03-28 03:00", "Europe/Zurich"), utc(2027, 3, 28, 1));
    assert.throws(() => localToInstant("2027-03-28 02:30", "Europe/Zurich"));
    assert.throws(() => localToInstant("2027-03-28 02:00", "Europe/Zurich"));
    assert.throws(() => localToInstant("2027-03-28 01:30", "Europe/London"));
  });
  for (const bad of [
    "2026-12-03T07:00",
    "2026-12-03 7:00",
    "2026-12-03 07:00:00",
    "2026-02-30 07:00",
    "2026-12-03 24:00",
    "2026-12-03 07:60",
    "03.12.2026 07:00",
    "",
  ]) {
    it(`malformed ${JSON.stringify(bad)} throws`, () => {
      assert.throws(() => localToInstant(bad, "Europe/Zurich"));
    });
  }
  it("does not depend on process.env.TZ", () => {
    const saved = process.env.TZ;
    try {
      process.env.TZ = "Pacific/Kiritimati";
      assert.equal(localToInstant("2026-12-03 07:00", "Europe/Zurich"), G1.windowStart);
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});

// ---------------------------------------------------------------- series text (SPEC §6.3)

describe("seriesText goldens (SPEC §6.3; raw_data_hash by sha256sum)", () => {
  const g1Hash = Buffer.from(G1.hash(), "hex");
  const g2Hash = Buffer.from(G1.hashV3(), "hex");
  it("POWOBS/1 equals the committed golden, whose sha256sum is the raw_data_hash", () => {
    const text = seriesText({
      format: "POWOBS/1",
      sourceId: 7,
      rulesHash: g1Hash,
      days: [
        { day: "2026-12-03", mm: 125, sourceId: 7 },
        { day: "2026-12-04", mm: 0, sourceId: 7 },
        { day: "2026-12-05", mm: 140, sourceId: 7 },
      ],
    });
    const golden = readFileSync(join(ADMIN_GOLDEN, "powobs1.txt"), "utf8");
    assert.equal(text, golden);
    assert.equal(
      text,
      `POWOBS/1\nsource_id=7\nrules_hash=${G1.hash()}\n2026-12-03,125\n2026-12-04,0\n2026-12-05,140\n`,
    );
    const expected = readFileSync(join(ADMIN_GOLDEN, "powobs1.sha256"), "utf8").slice(0, 64);
    assert.equal(sha256hex(text), expected);
  });
  it("POWOBS/2 names each day's source; source_id= stays the primary", () => {
    const text = seriesText({
      format: "POWOBS/2",
      sourceId: 7,
      rulesHash: g2Hash,
      days: [
        { day: "2026-12-03", mm: 125, sourceId: 7 },
        { day: "2026-12-04", mm: 50, sourceId: 8 },
        { day: "2026-12-05", mm: 140, sourceId: 7 },
      ],
    });
    const golden = readFileSync(join(ADMIN_GOLDEN, "powobs2.txt"), "utf8");
    assert.equal(text, golden);
    assert.equal(
      text,
      `POWOBS/2\nsource_id=7\nrules_hash=${G1.hashV3()}\n2026-12-03,125,7\n2026-12-04,50,8\n2026-12-05,140,7\n`,
    );
    const expected = readFileSync(join(ADMIN_GOLDEN, "powobs2.sha256"), "utf8").slice(0, 64);
    assert.equal(sha256hex(text), expected);
  });
  it("POWOBS/2 is used even when every day came from the primary", () => {
    const text = seriesText({
      format: "POWOBS/2",
      sourceId: 7,
      rulesHash: g2Hash,
      days: [{ day: "2026-12-03", mm: 300, sourceId: 7 }],
    });
    assert.ok(text.startsWith("POWOBS/2\n"));
    assert.ok(text.endsWith("\n2026-12-03,300,7\n"));
  });
});

// ---------------------------------------------------------------- rules resort (§4.6)

describe("rulesResort (§4.6)", () => {
  const dir = makeTmpDir("admin-shared");
  const f = writeAdminSources(dir);
  const m = loadSources(f.sources, f.lock);
  it("a resort-named source uses the entry's resort", () => {
    assert.equal(rulesResort(m.get(1)!), "Cervinia");
    assert.equal(rulesResort(m.get(30)!), "Testberg");
  });
  it("a D21 station uses d21Resort(resort, station.name)", () => {
    assert.equal(rulesResort(m.get(7)!), "Zermatt (MeteoSwiss Zermatt ZER, valley measurement)");
  });
});

// ---------------------------------------------------------------- atomic writes

describe("writeJsonAtomic (§18.2, §18.6)", () => {
  it("writes 2-space JSON, replaces an existing file and leaves no temp file", () => {
    const dir = makeTmpDir("admin-atomic");
    const p = join(dir, "r.json");
    writeFileSync(p, "old");
    writeJsonAtomic(p, { a: "1", b: [1, 2] });
    const text = readFileSync(p, "utf8");
    assert.ok(
      text === JSON.stringify({ a: "1", b: [1, 2] }, null, 2) ||
        text === `${JSON.stringify({ a: "1", b: [1, 2] }, null, 2)}\n`,
    );
    assert.deepEqual(readdirSync(dir), ["r.json"]);
  });
});

// ---------------------------------------------------------------- instruction builders

describe("buildCreateMarketIxs / buildSeedIxs (SPEC §7.1, §7.3 account order)", () => {
  const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
  const admin = seededKeypair(11).publicKey;
  const usdcMint = seededKeypair(12).publicKey;
  const rulesHash = Buffer.from(G1.hash(), "hex");
  const same = (a: Ix, b: Ix) => {
    assert.ok(a.programId.equals(b.programId));
    assert.deepEqual(
      a.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
      b.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
    );
    assert.deepEqual(Buffer.from(a.data), Buffer.from(b.data));
  };
  it("create_market equals the harness reference encoder", () => {
    const args = {
      marketId: 123n,
      resort: "Zermatt",
      thresholdMm: 250,
      windowStart: G1.windowStart,
      windowEnd: G1.windowEnd,
      sourceId: 7,
      rulesHash,
      openingPBps: 5_000,
      lowConfidence: true,
    };
    const ixs = buildCreateMarketIxs(coder, { admin, usdcMint, ...args });
    assert.equal(ixs.length, 1);
    same(ixs[0]!, ixCreateMarket(admin, usdcMint, args));
  });
  it("seed: three ATA CreateIdempotent (YES, NO, LP; payer admin) then seed_liquidity", () => {
    const market = pdas.market(123n)[0];
    const ixs = buildSeedIxs(coder, { admin, usdcMint, market, amount: 100_000_000n });
    assert.equal(ixs.length, 4);
    const mints = [pdas.yesMint(market)[0], pdas.noMint(market)[0], pdas.lpMint(market)[0]];
    mints.forEach((mint, i) => {
      const ix = ixs[i]!;
      assert.ok(ix.programId.equals(ATA_PROGRAM_ID), `ix ${i} is an ATA instruction`);
      assert.deepEqual([...ix.data], [1], "CreateIdempotent");
      assert.ok(ix.keys[0]!.pubkey.equals(admin), "payer = admin");
      assert.ok(ix.keys[1]!.pubkey.equals(ataOf(admin, mint)), "the admin's ATA");
      assert.ok(ix.keys[2]!.pubkey.equals(admin), "owner = admin");
      assert.ok(ix.keys[3]!.pubkey.equals(mint));
    });
    same(
      ixs[3]!,
      ixSeedLiquidity(
        admin,
        market,
        {
          adminUsdc: ataOf(admin, usdcMint),
          adminYes: ataOf(admin, mints[0]!),
          adminNo: ataOf(admin, mints[1]!),
          adminLp: ataOf(admin, mints[2]!),
        },
        100_000_000n,
      ),
    );
  });
});
