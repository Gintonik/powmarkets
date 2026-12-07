// docs/oracle.md §18.8b: the admin-resolve tool (the project lead's ruling on a dispute). Flags --market,
// --outcome yes|no|void, --reason (1–300 characters, no control or format characters), --evidence
// (repeatable, optional), --admin-key (= config.admin), --dry-run; typed yes (§18.3). Status must be
// Disputed; now < disputed_at + 604800 else the void_stale_dispute message; the summary in plain words;
// admin_resolve(outcome) signed and paid by the admin; read back Finalized with that outcome; the ruling
// record admin-records/<cluster>/rulings/<market_id>.json pending at signing and landed after the
// read-back; a read-back mismatch exits 1. FakeChain applies admin_resolve with the program's checks.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  FakeChain,
  G1,
  GENESIS,
  IDL_PATH,
  chainConfig,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  spyFs,
  writeAdminConfig,
  writeAdminSources,
  writeFileIn,
  type RunResult,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const tool = async (): Promise<(io: AdminIo) => Promise<number>> =>
  (
    (await import("../../../src/admin/admin-resolve.ts")) as unknown as {
      runAdminResolve: (io: AdminIo) => Promise<number>;
    }
  ).runAdminResolve;

const roles = makeRoles("admin-resolve-keys");
const ADMIN = roles.admin.keypair.publicKey;
const DISPUTER = roles.stranger.keypair.publicKey;
const ID = 123n;
const ADDR = pdas.market(ID)[0];
const WE = G1.windowEnd;
const DISPUTED_AT = WE + 7_200n;
const NOW = DISPUTED_AT + 3_600n;
const TIMEOUT = 604_800n;
const REASON = "The saved station CSV shows 18 cm, not 25 cm; the proposal misread a column";
const RAW = Buffer.alloc(32, 0xab);
const STALE =
  "refused: the ruling deadline has passed; only void_stale_dispute works (the keeper does it)";

function disputed(over: Partial<MarketAccount> = {}): MarketAccount {
  return makeMarket({
    market_id: ID,
    source_id: 7,
    resort: "Zermatt",
    window_start: G1.windowStart,
    window_end: WE,
    threshold_mm: 250,
    rules_hash: Buffer.from(G1.hash(), "hex"),
    dispute_window: G1.disputeWindow,
    dispute_bond: G1.disputeBond,
    status: "Disputed",
    report_outcome: "Yes",
    report_value_mm: 312,
    report_observed_until: WE - 86_400n,
    report_raw_data_hash: RAW,
    disputer: DISPUTER,
    disputed_at: DISPUTED_AT,
    ...over,
  });
}

interface Env {
  dir: string;
  rec: string;
  chain: FakeChain;
  ev: string[];
  argv: (extra?: string[], over?: Record<string, string | null>) => string[];
}
function env(
  o: { market?: MarketAccount; now?: bigint; cluster?: string; configName?: string } = {},
): Env {
  const d = makeTmpDir("admin-resolve");
  const cfg = writeAdminConfig(d, roles, {
    ...(o.cluster === undefined ? {} : { cluster: o.cluster }),
    ...(o.configName === undefined ? {} : { name: o.configName }),
  });
  const rec = join(d, "records");
  const ev = [
    writeFileIn(join(d, "saved"), "station.csv", "date,hns\n2026-12-03,18\n"),
    writeFileIn(join(d, "saved"), "page.html", "<html>Neuschnee 18 cm</html>"),
  ];
  const c = new FakeChain(chainConfig(roles), o.now ?? NOW);
  c.putMarket(o.market ?? disputed(), ADDR);
  c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  // admin_resolve may pay the bond back to the disputer: their powUSD account must exist.
  c.tokens.set(ataOf(DISPUTER, roles.usdcMint).toBase58(), 0n);
  // The disputer's bond sits in the market's bond escrow; the fee vault starts empty.
  c.tokens.set(pdas.bond(ADDR)[0].toBase58(), G1.disputeBond);
  c.tokens.set(pdas.feeVault()[0].toBase58(), 0n);
  const base: Record<string, string> = {
    "--config": cfg,
    "--idl": IDL_PATH,
    // The source's entry gives observed_until's local time zone (§18.8b item 3).
    "--sources": writeAdminSources(d).sources,
    "--records-dir": rec,
    "--market": ADDR.toBase58(),
    "--outcome": "no",
    "--reason": REASON,
    "--admin-key": roles.admin.path,
  };
  return {
    dir: d,
    rec,
    chain: c,
    ev,
    argv: (extra = [], over = {}) => {
      const flags = { ...base, ...over };
      const out: string[] = [];
      for (const [k, v] of Object.entries(flags)) if (v !== null) out.push(k, v);
      for (const p of ev) out.push("--evidence", p);
      return [...out, ...extra];
    },
  };
}
async function run(
  e: Env,
  extra: string[] = [],
  o: {
    over?: Record<string, string | null>;
    answers?: (string | null)[];
    isTTY?: boolean;
    genesis?: string;
  } = {},
): Promise<RunResult> {
  return runTool(await tool(), e.argv(extra, o.over ?? {}), {
    chain: e.chain,
    answers: o.answers ?? [],
    isTTY: o.isTTY ?? true,
    ...(o.genesis === undefined ? {} : { genesis: o.genesis }),
  });
}
const rulingPath = (e: Env) => join(e.rec, "rulings", `${ID}.json`);
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
function refusedRun(e: Env, r: RunResult, frag?: string): string {
  assert.equal(r.code, 2, r.all);
  const line = refusedLine(r);
  if (frag !== undefined) assert.ok(line.includes(frag), `"${frag}" not in: ${line}`);
  assert.equal(e.chain.sends.length, 0, "nothing sent");
  assert.equal(existsSync(rulingPath(e)), false, "no ruling record");
  return line;
}
const yes = { answers: ["yes"] as (string | null)[] };

// ---------------------------------------------------------------- flags

describe("admin-resolve flags (§18.8b)", () => {
  for (const flag of ["--market", "--outcome", "--reason", "--admin-key"]) {
    it(`a missing ${flag} is refused (exit 2)`, async () => {
      const e = env();
      refusedRun(e, await run(e, [], { ...yes, over: { [flag]: null } }));
    });
  }
  for (const v of ["YES", "No", "maybe", "yes ", "1", ""]) {
    it(`--outcome ${JSON.stringify(v)} is refused`, async () => {
      const e = env();
      refusedRun(e, await run(e, [], { ...yes, over: { "--outcome": v } }));
    });
  }
  for (const [label, reason] of [
    ["empty", ""],
    ["301 characters", "r".repeat(301)],
    ["a newline", "misread\ncolumn"],
    ["a tab", "misread\tcolumn"],
    ["NUL", "misread\u0000"],
    ["DEL", "misread\u007f"],
    ["NEL (C1)", "misread\u0085"],
    ["U+200B (Cf)", "misread​"],
    ["U+202E (Cf)", "misread‮"],
    ["U+FEFF (Cf)", "﻿misread"],
  ] as const) {
    it(`--reason with ${label} is refused`, async () => {
      const e = env();
      refusedRun(e, await run(e, [], { ...yes, over: { "--reason": reason } }));
    });
  }
  for (const [label, reason] of [
    ["1 character", "x"],
    ["300 characters", "r".repeat(300)],
    ["non-ASCII", "Le relevé indique 18 cm — la proposition est fausse"],
  ] as const) {
    it(`--reason of ${label} is accepted`, async () => {
      const e = env();
      const r = await run(e, [], { ...yes, over: { "--reason": reason } });
      assert.equal(r.code, 0, r.all);
      assert.equal(readJson(rulingPath(e))["reason"], reason);
    });
  }
  it("--evidence is optional (no evidence: evidence [])", async () => {
    const e = env();
    e.ev.length = 0;
    const r = await run(e, [], yes);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(readJson(rulingPath(e))["evidence"], []);
  });
  it("a missing --evidence file is refused", async () => {
    const e = env();
    e.ev.push(join(e.dir, "nope.csv"));
    refusedRun(e, await run(e, [], yes));
  });
  it("--yes with a devnet config is refused (a person types yes on devnet)", async () => {
    const e = env({ cluster: "devnet", configName: "devnet.json" });
    const r = await run(e, ["--yes"], { isTTY: false, genesis: GENESIS.devnet });
    assert.equal(r.code, 2, r.all);
    assert.equal(e.chain.sends.length, 0);
  });
  it("no terminal and no --yes: exit 2, nothing sent", async () => {
    const e = env();
    const r = await run(e, [], { isTTY: false });
    assert.equal(r.code, 2, r.all);
    assert.equal(e.chain.sends.length, 0);
  });
  it("an unknown flag is refused", async () => {
    const e = env();
    refusedRun(e, await run(e, ["--force"], yes));
  });
});

// ---------------------------------------------------------------- guard and checks

describe("admin-resolve: cluster guard first, then the checks (§18.8b items 1–2)", () => {
  for (const [name, genesis] of [
    ["mainnet-beta", GENESIS.mainnetBeta],
    ["testnet", GENESIS.testnet],
    ["devnet with a localnet config", GENESIS.devnet],
  ] as const) {
    it(`${name} genesis: exit 2 with a cluster refusal, the admin key never touched, no chain`, async () => {
      const e = env();
      const spy = spyFs();
      let r: RunResult;
      try {
        r = await run(e, [], { ...yes, genesis });
      } finally {
        spy.restore();
      }
      assert.equal(r.code, 2, r.all);
      assert.ok(refusedLine(r).includes("cluster"), refusedLine(r));
      assert.ok(!spy.touched.includes(roles.admin.path), "the admin key was touched");
      assert.equal(r.chainCreated, false);
    });
  }
  for (const status of ["Created", "Trading", "Proposed", "Finalized"] as const) {
    it(`status ${status} → refused: market is ${status}, not disputed`, async () => {
      const e = env({ market: disputed({ status }) });
      refusedRun(e, await run(e, [], yes), `refused: market is ${status}, not disputed`);
    });
  }
  it("now == disputed_at + 604801 → the void_stale_dispute refusal (the program allows ≤ +604800)", async () => {
    const e = env({ now: DISPUTED_AT + TIMEOUT + 1n });
    refusedRun(e, await run(e, [], yes), STALE);
  });
  it("now > disputed_at + 604800 → the same refusal", async () => {
    const e = env({ now: DISPUTED_AT + TIMEOUT + 3_600n });
    refusedRun(e, await run(e, [], yes), STALE);
  });
  it("now == disputed_at + 604800 (the deadline itself) is still in time: sent", async () => {
    const e = env({ now: DISPUTED_AT + TIMEOUT });
    const r = await run(e, [], yes);
    assert.equal(r.code, 0, r.all);
  });
  it("--admin-key not equal to config.admin is refused", async () => {
    const e = env();
    refusedRun(e, await run(e, [], { ...yes, over: { "--admin-key": roles.stranger.path } }));
  });
  it("an unknown market address is refused", async () => {
    const e = env();
    const r = await run(e, [], { ...yes, over: { "--market": pdas.market(999n)[0].toBase58() } });
    assert.notEqual(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 0);
  });
});

// ---------------------------------------------------------------- summary and dry run

describe("admin-resolve: the summary (§18.8b item 3) and --dry-run", () => {
  it("prints the market, the proposal, the disputer and bond, the reason and each evidence SHA-256", async () => {
    const e = env();
    const r = await run(e, ["--dry-run"], { isTTY: false });
    assert.equal(r.code, 0, r.all);
    const out = r.all;
    assert.ok(out.includes(ADDR.toBase58()), "market address");
    assert.match(out, /\bYES\b|\bYes\b/, "the proposed outcome");
    assert.ok(out.includes("312"), "value_mm");
    assert.ok(out.includes(RAW.toString("hex")), "raw_data_hash");
    assert.ok(
      out.includes("2026-12-05T06:00:00Z") || out.includes("2026-12-05 06:00"),
      "observed_until UTC",
    );
    assert.ok(out.includes("2026-12-05 07:00"), "observed_until local (Europe/Zurich)");
    assert.ok(out.includes(DISPUTER.toBase58()), "the disputer");
    assert.match(out, /\b5(\.0+)?\b|5000000/, "the bond");
    assert.ok(out.includes(REASON), "the reason");
    for (const p of e.ev) assert.ok(out.includes(sha(p)), `sha256 of ${p}`);
  });
  it("VOID: the consequence in plain words: each YES and NO share pays 50¢", async () => {
    const e = env();
    const r = await run(e, ["--dry-run"], { isTTY: false, over: { "--outcome": "void" } });
    assert.equal(r.code, 0, r.all);
    // The meaning, in plain words: both sides pay half a dollar per share; never called a refund.
    const ruling = r.all.split("\n").filter((l) => /VOID/.test(l) && /50(¢| cents)|0\.5/.test(l));
    assert.ok(ruling.length > 0, `no plain-words VOID consequence:\n${r.all}`);
    assert.ok(
      ruling.some((l) => /YES/.test(l) && /NO/.test(l)),
      ruling.join("\n"),
    );
    assert.doesNotMatch(r.all, /refund/i, "VOID is never called a refund");
  });
  for (const outcome of ["yes", "no"] as const) {
    it(`${outcome.toUpperCase()}: winners get $1 per share`, async () => {
      const e = env();
      const r = await run(e, ["--dry-run"], { isTTY: false, over: { "--outcome": outcome } });
      assert.equal(r.code, 0, r.all);
      // Winners get $1 per share, the other side 0.
      assert.match(r.all, /\$1\b[^\n]*(per share|\(1 powUSD\))|each \w+ share pays \$1/, r.all);
      assert.match(r.all, new RegExp(`each ${outcome.toUpperCase()} share pays \\$1`), r.all);
    });
  }
  it("the bond: upheld proposal (YES on a YES proposal) → forfeited to the treasury", async () => {
    const e = env();
    const r = await run(e, ["--dry-run"], { isTTY: false, over: { "--outcome": "yes" } });
    assert.match(r.all, /treasury|forfeit/i, r.all);
  });
  it("the bond: overturned proposal (NO on a YES proposal) → returned to the disputer", async () => {
    const e = env();
    const r = await run(e, ["--dry-run"], { isTTY: false, over: { "--outcome": "no" } });
    assert.match(r.all, /return/i, r.all);
  });
  it("--dry-run sends nothing, never prompts and writes no ruling record", async () => {
    const e = env();
    const r = await run(e, ["--dry-run"], { isTTY: false });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 0);
    assert.equal(r.prompts, 0);
    assert.equal(existsSync(join(e.rec, "rulings")), false);
  });
  for (const answer of ["no", "y", "YES", "", null]) {
    it(`typed ${JSON.stringify(answer)} instead of yes: nothing sent, no record`, async () => {
      const e = env();
      const r = await run(e, [], { answers: [answer] });
      assert.notEqual(r.code, 0, r.all);
      assert.equal(e.chain.sends.length, 0);
      assert.equal(existsSync(rulingPath(e)), false);
    });
  }
});

// ---------------------------------------------------------------- send, records, read-back

describe("admin-resolve: the ruling, its record and the read-back (§18.8b item 4)", () => {
  const REQUIRED = ["at", "evidence", "kind", "market", "market_id", "outcome", "reason", "tx"];
  const ALLOWED = new Set([...REQUIRED, "state", "last_valid_block_height"]);
  function shape(rec: Record<string, unknown>, e: Env, outcome: string): void {
    for (const k of REQUIRED) assert.ok(k in rec, `ruling record lacks ${k}`);
    for (const k of Object.keys(rec)) assert.ok(ALLOWED.has(k), `unexpected key ${k}`);
    assert.equal(rec["kind"], "pow.admin-resolve/1");
    assert.equal(rec["market"], ADDR.toBase58());
    assert.equal(rec["market_id"], String(ID));
    assert.equal(String(rec["outcome"]).toLowerCase(), outcome);
    assert.equal(rec["reason"], REASON);
    assert.deepEqual(
      (rec["evidence"] as { path: string; sha256: string }[]).map((x) => ({
        sha256: x.sha256,
        base: x.path.split("/").pop(),
      })),
      e.ev.map((p) => ({ sha256: sha(p), base: p.split("/").pop() })),
    );
    assert.equal(rec["tx"], e.chain.sends[0]!.signature);
  }
  for (const [flag, onChain] of [
    ["yes", "Yes"],
    ["no", "No"],
    ["void", "Void"],
  ] as const) {
    it(`--outcome ${flag}: one admin_resolve signed and paid by the admin; Finalized ${onChain}`, async () => {
      const e = env();
      const r = await run(e, [], { ...yes, over: { "--outcome": flag } });
      assert.equal(r.code, 0, r.all);
      assert.equal(r.prompts, 1);
      assert.equal(e.chain.sends.length, 1);
      const tx = e.chain.sends[0]!;
      assert.deepEqual(tx.names, ["admin_resolve"]);
      assert.deepEqual(tx.signers, [ADMIN.toBase58()]);
      assert.deepEqual(e.chain.rulings, [{ outcome: onChain, admin: ADMIN.toBase58() }]);
      const m = e.chain.getMarket(ADDR);
      assert.equal(m.status, "Finalized");
      assert.equal(m.outcome, onChain);
    });
  }
  it("the record is pending at signing and landed after the read-back, with the §18.8b shape", async () => {
    const e = env();
    let atSend: Record<string, unknown> | null = null;
    e.chain.beforeSend = () => {
      atSend = existsSync(rulingPath(e)) ? readJson(rulingPath(e)) : null;
    };
    const r = await run(e, [], yes);
    assert.equal(r.code, 0, r.all);
    const pending = atSend as Record<string, unknown> | null;
    assert.ok(pending, "the ruling record exists before the transaction is sent");
    assert.equal(pending["state"], "pending");
    shape(pending, e, "no");
    const landed = readJson(rulingPath(e));
    assert.equal(landed["state"], "landed");
    shape(landed, e, "no");
    assert.ok(!Number.isNaN(Date.parse(landed["at"] as string)));
  });
  it("the record is written as 2-space JSON under rulings/<market_id>.json", async () => {
    const e = env();
    assert.equal((await run(e, [], yes)).code, 0);
    const text = readFileSync(rulingPath(e), "utf8");
    assert.ok(text.startsWith('{\n  "'), "2-space indent");
  });
  it("a read-back with another outcome: loud mismatch, exit 1, record not landed, nothing else sent", async () => {
    const e = env();
    e.chain.afterSend = () => {
      Object.assign(e.chain.getMarket(ADDR), { outcome: "Yes" });
    };
    const r = await run(e, [], yes);
    assert.equal(r.code, 1, r.all);
    assert.equal(e.chain.sends.length, 1);
    assert.notEqual(readJson(rulingPath(e))["state"], "landed");
  });
  it("a read-back still Disputed: exit 1", async () => {
    const e = env();
    e.chain.afterSend = () => {
      Object.assign(e.chain.getMarket(ADDR), { status: "Disputed", outcome: null });
    };
    const r = await run(e, [], yes);
    assert.equal(r.code, 1, r.all);
    assert.equal(e.chain.sends.length, 1);
  });
  it("the output never contains the admin's secret key", async () => {
    const e = env();
    const r = await run(e, [], yes);
    assert.equal(r.code, 0, r.all);
    const secret = Buffer.from(roles.admin.keypair.secretKey).toString("hex");
    assert.ok(!r.all.includes(secret));
    assert.ok(!readFileSync(rulingPath(e), "utf8").includes(secret));
  });
});

// ---------------------------------------------------------------- review: safety rails

describe("review: the bond moves under the program's rule (balances, not text)", () => {
  const bal = (e: Env, key: string) => e.chain.tokens.get(key) ?? 0n;
  const ESCROW = pdas.bond(ADDR)[0].toBase58();
  const VAULT = pdas.feeVault()[0].toBase58();
  const DISPUTER_ATA = ataOf(DISPUTER, roles.usdcMint).toBase58();
  for (const [flag, to] of [
    ["yes", "vault"],
    ["no", "disputer"],
    ["void", "disputer"],
  ] as const) {
    it(`--outcome ${flag} on a YES proposal: the bond goes to the ${to === "vault" ? "fee vault (upheld)" : "disputer (overturned)"}`, async () => {
      const e = env();
      const r = await run(e, [], { ...yes, over: { "--outcome": flag } });
      assert.equal(r.code, 0, r.all);
      assert.equal(bal(e, ESCROW), 0n, "escrow emptied");
      assert.equal(bal(e, VAULT), to === "vault" ? G1.disputeBond : 0n);
      assert.equal(bal(e, DISPUTER_ATA), to === "disputer" ? G1.disputeBond : 0n);
    });
  }
  it("--outcome no on a NO proposal is upheld: the bond goes to the fee vault", async () => {
    const e = env({ market: disputed({ report_outcome: "No" }) });
    const r = await run(e, [], { ...yes, over: { "--outcome": "no" } });
    assert.equal(r.code, 0, r.all);
    assert.equal(bal(e, VAULT), G1.disputeBond);
    assert.equal(bal(e, DISPUTER_ATA), 0n);
  });
});

describe("review: NO before window_end is refused (the program allows NO only once the window ended)", () => {
  const early = () => disputed({ disputed_at: WE - 7_200n, report_observed_until: WE - 86_400n });
  it("--outcome no with now < window_end → refused, nothing sent, no record", async () => {
    const e = env({ market: early(), now: WE - 60n });
    refusedRun(e, await run(e, [], { ...yes, over: { "--outcome": "no" } }));
  });
  it("--outcome no at now == window_end is allowed", async () => {
    const e = env({ market: early(), now: WE });
    const r = await run(e, [], { ...yes, over: { "--outcome": "no" } });
    assert.equal(r.code, 0, r.all);
  });
  for (const flag of ["yes", "void"] as const) {
    it(`--outcome ${flag} before window_end is allowed`, async () => {
      const e = env({ market: early(), now: WE - 60n });
      const r = await run(e, [], { ...yes, over: { "--outcome": flag } });
      assert.equal(r.code, 0, r.all);
    });
  }
});

describe("review: pending and failed ruling records", () => {
  it("a leftover pending ruling (sent, not confirmed, blockhash still valid) refuses a rerun", async () => {
    const e = env();
    e.chain.confirmFails = () => "lands-later";
    const first = await run(e, [], yes);
    assert.notEqual(first.code, 0, first.all);
    assert.equal(readJson(rulingPath(e))["state"], "pending");
    e.chain.confirmFails = null;
    e.chain.height = e.chain.lastValid; // the transaction can still land
    const again = await run(e, [], { ...yes, over: { "--outcome": "void" } });
    assert.equal(again.code, 2, again.all);
    refusedLine(again);
    assert.equal(e.chain.sends.length, 1, "no second ruling sent");
  });
  it("a send rejected before transmission marks the record failed with the reason; a rerun is allowed", async () => {
    const e = env();
    e.chain.failSend = (names) => (names.includes("admin_resolve") ? "RulingTimeoutPassed" : null);
    const first = await run(e, [], yes);
    assert.notEqual(first.code, 0, first.all);
    const rec = readJson(rulingPath(e));
    assert.equal(rec["state"], "failed");
    // The reason is recorded (field name not fixed by the spec): the program error appears in it.
    assert.match(JSON.stringify(rec), /RulingTimeoutPassed/, JSON.stringify(rec));
    e.chain.failSend = null;
    const again = await run(e, [], yes);
    assert.equal(again.code, 0, again.all);
    assert.equal(readJson(rulingPath(e))["state"], "landed");
    assert.equal(e.chain.getMarket(ADDR).status, "Finalized");
  });
  it("blockhash expired with no landed signature: the record becomes failed with the reason, then a rerun lands", async () => {
    const e = env();
    e.chain.confirmFails = () => "lands-later";
    assert.notEqual((await run(e, [], yes)).code, 0);
    e.chain.confirmFails = null;
    e.chain.height = e.chain.lastValid + 1n; // expired; the signature never landed
    let r = await run(e, [], yes);
    if (r.code !== 0) {
      const rec = readJson(rulingPath(e));
      assert.equal(rec["state"], "failed", r.all);
      assert.match(JSON.stringify(rec), /expire|blockhash/i);
      r = await run(e, [], yes);
    }
    assert.equal(r.code, 0, r.all);
    assert.equal(readJson(rulingPath(e))["state"], "landed");
    assert.equal(e.chain.rulings.length, 1, "exactly one ruling applied");
  });
});
