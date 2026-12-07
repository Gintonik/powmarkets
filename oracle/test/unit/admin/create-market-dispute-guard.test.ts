// SPEC §7.7 and docs/oracle.md §18.4a: create-market and the dispute window.
//  - the lock it shares with set-dispute-window (per program, taken after the config load and cluster guard);
//  - the re-read of Config.dispute_window just before create_market;
//  - L1: the new market is read back BEFORE seeding (its own window and bond must be those of the rules text);
//  - L2: Config.dispute_window against `disputeWindow` in the config file, `--dispute-window-ok`;
//  - a resume of an existing market looks at the market's own values, not at Config.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { runCreateMarket } from "../../../src/admin/create-market.ts";
import { configLockPath } from "../../../src/admin/shared.ts";
import type { ConfigAccount } from "../../../../services/common/src/types.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  FakeChain,
  G1,
  GENESIS,
  IDL_PATH,
  PROGRAM_ID,
  chainConfig,
  makeMarket,
  makeRoles,
  refusedLine,
  runTool,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
  type RunResult,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { writeAutoAdminSources } from "../../helpers/auto-sources.ts";

const roles = makeRoles("admin-dwguard-keys");
const ADMIN = roles.admin.keypair.publicKey;
const DAY = 86_400n;

/** Counts config() reads; from the `changeAt`-th read on the chain says 7200 s; `throwAt` makes a read fail. */
class RacingChain extends FakeChain {
  reads = 0;
  changeAt = Infinity;
  throwAt = Infinity;
  override config(): Promise<ConfigAccount> {
    this.reads += 1;
    if (this.reads === this.throwAt) return Promise.reject(new Error("rpc down"));
    if (this.reads >= this.changeAt) this.cfg = { ...this.cfg, dispute_window: 7_200n };
    return super.config();
  }
}

function env(o: { cluster?: "devnet"; chainWindow?: bigint } = {}) {
  const d = makeTmpDir("admin-dwguard-run");
  const f = writeAutoAdminSources(d);
  const rec = join(d, "records");
  const cfg = writeAdminConfig(
    d,
    roles,
    o.cluster === undefined ? {} : { cluster: o.cluster, name: "devnet.json", disputeWindow: null },
  );
  const c = new RacingChain(
    chainConfig(roles, o.chainWindow === undefined ? {} : { dispute_window: o.chainWindow }),
    G1.windowStart - DAY,
  );
  c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
  c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  const flags: Record<string, string> = {
    "--config": cfg,
    "--idl": IDL_PATH,
    "--sources": f.sources,
    "--records-dir": rec,
    "--regions": writeAdminRegions(d),
    "--display": writeAdminDisplay(d),
    "--admin-key": roles.admin.path,
    "--source": "7",
    "--resort": "Zermatt",
    "--window-start": G1.windowStartLocal,
    "--window-end": G1.windowEndLocal,
    "--threshold-mm": "250",
    "--market-id": "next",
    "--opening-p-bps": "5000",
    "--low-confidence": "false",
    "--seed": "100000000",
    "--storm-id": "ALPS-20261203-zermatt",
  };
  const lockDir = join(d, "locks");
  return {
    dir: d,
    rec,
    cfg,
    lockDir,
    lock: configLockPath(PROGRAM_ID, lockDir),
    chain: c,
    argv: (extra: string[] = []) => [
      ...Object.entries(flags).flatMap(([k, v]) => [k, v]),
      ...extra,
    ],
  };
}
type Env = ReturnType<typeof env>;
interface More {
  genesis?: string;
  answers?: string[];
  isTTY?: boolean;
  lockDir?: string;
}
function go(e: Env, extra: string[] = [], more: More = {}): Promise<RunResult> {
  return runTool(runCreateMarket, e.argv(extra), {
    chain: e.chain,
    answers: more.answers ?? ["yes"],
    lockDir: more.lockDir ?? e.lockDir,
    ...(more.genesis === undefined ? {} : { genesis: more.genesis }),
    ...(more.isTTY === undefined ? {} : { isTTY: more.isTTY }),
  });
}

/** Sets a key in the config file the way the tools write it (string value). */
function setCfg(e: Env, key: string, value: string): void {
  const j = JSON.parse(readFileSync(e.cfg, "utf8")) as Record<string, unknown>;
  j[key] = value;
  writeFileSync(e.cfg, `${JSON.stringify(j, null, 2)}\n`);
}
const LIVE = (tool: string) =>
  JSON.stringify({ tool, pid: process.pid, host: hostname(), started: "T0", token: "other" });
const names = (e: Env) => e.chain.sends.map((s) => s.names.filter((n) => n !== "?").join("+"));

describe("create-market: the lock shared with set-dispute-window", () => {
  it("control: an unchanged Config sends create_market and seed, and frees the lock", async () => {
    const e = env();
    const r = await go(e);
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 2);
    assert.equal(existsSync(e.lock), false);
  });
  it("holds the lock during both sends", async () => {
    const e = env();
    const during: boolean[] = [];
    e.chain.beforeSend = () => {
      during.push(existsSync(e.lock));
    };
    const r = await go(e);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(during, [true, true]);
  });
  it("releases the lock when the run throws", async () => {
    const e = env();
    await assert.rejects(go(e, [], { answers: [] })); // the prompt throws: "unexpected prompt"
    assert.equal(existsSync(e.lock), false);
  });
  it("refuses while set-dispute-window holds it: exit 2, no send, the other lock untouched", async () => {
    const e = env();
    mkdirSync(e.lockDir, { recursive: true });
    writeFileSync(e.lock, LIVE("set-dispute-window"));
    const r = await go(e);
    assert.equal(r.code, 2, r.all);
    const line = refusedLine(r);
    assert.ok(line.includes("set-dispute-window") && line.includes("delete that one file"), line);
    assert.ok(!line.includes("create-market lock"));
    assert.equal(e.chain.sends.length, 0);
    assert.equal(readFileSync(e.lock, "utf8"), LIVE("set-dispute-window"));
  });
  it("is taken after the config load and cluster guard: a bad cluster refuses without the lock", async () => {
    const e = env();
    mkdirSync(e.lockDir, { recursive: true });
    writeFileSync(e.lock, LIVE("set-dispute-window"));
    const r = await go(e, [], { genesis: GENESIS.devnet }); // localnet config, devnet chain
    assert.equal(r.code, 2, r.all);
    assert.ok(!refusedLine(r).includes("holds the lock"), refusedLine(r));
  });
  it("a dry run takes no lock and works even while it is held", async () => {
    const e = env();
    mkdirSync(e.lockDir, { recursive: true });
    writeFileSync(e.lock, LIVE("set-dispute-window"));
    const r = await go(e, ["--dry-run"], { isTTY: false });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 0);
  });
  it("an unusable lock folder is a clean refusal (exit 2), nothing sent", async () => {
    const e = env();
    const blocker = join(e.dir, "a-file");
    writeFileSync(blocker, "x");
    const r = await go(e, [], { lockDir: join(blocker, "locks") });
    assert.equal(r.code, 2, r.all);
    assert.ok(refusedLine(r).includes("lock folder"));
    assert.equal(e.chain.sends.length, 0);
  });
});

describe("create-market: re-read of Config.dispute_window before create_market", () => {
  it("control: exactly two Config reads (plan, then the re-read)", async () => {
    const e = env();
    const r = await go(e);
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.reads, 2);
  });
  it("a change between the plan and the send refuses (exit 2), nothing sent; the re-read really happened", async () => {
    const e = env();
    e.chain.changeAt = 2;
    const r = await go(e);
    assert.equal(r.code, 2, r.all);
    assert.ok(
      refusedLine(r).includes("dispute_window changed from 43200 s to 7200 s"),
      refusedLine(r),
    );
    assert.equal(e.chain.reads, 2, "the re-read is the second read");
    assert.equal(e.chain.sends.length, 0);
    assert.equal(existsSync(e.lock), false);
  });
  it("a failing re-read is exit 1 and nothing is sent", async () => {
    const e = env();
    e.chain.throwAt = 2;
    const r = await go(e);
    assert.equal(r.code, 1, r.all);
    assert.ok(r.err.join("\n").includes("could not re-read Config"));
    assert.equal(e.chain.sends.length, 0);
  });
});

describe("create-market: L1, the new market is read back before it is seeded", () => {
  for (const [field, tamper] of [
    ["dispute_window", { dispute_window: 7_200n }],
    ["dispute_bond", { dispute_bond: 1n }],
  ] as const) {
    it(`a market whose ${field} differs from the rules text: no seed, exit 1, MISMATCH`, async () => {
      const e = env();
      e.chain.afterSend = (tx) => {
        if (tx.names.includes("create_market"))
          for (const m of e.chain.marketsByAddr.values()) Object.assign(m.account, tamper);
      };
      const r = await go(e);
      assert.equal(r.code, 1, r.all);
      const err = r.err.join("\n");
      assert.ok(err.includes("MISMATCH") && err.includes(field), err);
      assert.ok(err.includes("Do not announce this market"), err);
      assert.deepEqual(names(e), ["create_market"], "only create_market was sent");
      assert.equal(existsSync(e.lock), false);
    });
  }
  it("a market that cannot be read back is exit 1 and is not seeded", async () => {
    const e = env();
    e.chain.afterSend = (tx) => {
      if (tx.names.includes("create_market")) e.chain.marketsByAddr.clear();
    };
    const r = await go(e);
    assert.equal(r.code, 1, r.all);
    assert.deepEqual(names(e), ["create_market"]);
  });
});

describe("create-market: resume-seed looks at the market's own values, not at Config", () => {
  it("Config changed after create_market landed: the seed still goes, using the market's own window", async () => {
    const e = env({ chainWindow: 7_200n });
    e.chain.cfg = { ...e.chain.cfg, next_market_id: 124n };
    const account = makeMarket({
      market_id: 123n,
      resort: "Zermatt",
      source_id: 7,
      window_start: G1.windowStart,
      window_end: G1.windowEnd,
      threshold_mm: G1.thresholdMm,
      opening_p_bps: 5_000,
      low_confidence: false,
      rules_hash: Buffer.from(G1.hash(), "hex"),
      dispute_window: G1.disputeWindow, // 43200: what the rules text states
      dispute_bond: G1.disputeBond,
      status: "Created",
      y: 0n,
      n: 0n,
      total_shares: 0n,
    });
    e.chain.putMarket(account, pdas.market(123n)[0]);
    setCfg(e, "disputeWindow", "43200"); // the config file disagrees with the chain too: a resume ignores it
    const r = await go(e);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(names(e), ["seed_liquidity"]);
    assert.equal(e.chain.reads, 1, "no re-read on a resume");
  });
});

describe("create-market: L2, Config.dispute_window against disputeWindow in the config file", () => {
  it("a mismatch refuses (exit 2) with both values and the flag, nothing sent", async () => {
    const e = env();
    setCfg(e, "disputeWindow", "7200");
    const r = await go(e);
    assert.equal(r.code, 2, r.all);
    const line = refusedLine(r);
    assert.ok(line.includes("43200") && line.includes("7200"), line);
    assert.ok(line.includes("--dispute-window-ok 43200"), line);
    assert.equal(e.chain.sends.length, 0);
    assert.equal(existsSync(e.lock), false);
  });
  it("a dry run refuses on a mismatch too", async () => {
    const e = env();
    setCfg(e, "disputeWindow", "7200");
    const r = await go(e, ["--dry-run"], { isTTY: false });
    assert.equal(r.code, 2, r.all);
  });
  it("--dispute-window-ok with exactly the on-chain value proceeds", async () => {
    const e = env();
    setCfg(e, "disputeWindow", "7200");
    const r = await go(e, ["--dispute-window-ok", "43200"]);
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 2);
    assert.ok(r.out.join("\n").includes("continuing because of --dispute-window-ok 43200"));
  });
  it("--dispute-window-ok with any other value (even the file's) is refused", async () => {
    for (const v of ["7200", "1", "99"]) {
      const e = env();
      setCfg(e, "disputeWindow", "7200");
      const r = await go(e, ["--dispute-window-ok", v]);
      assert.equal(r.code, 2, r.all);
      assert.ok(refusedLine(r).includes(`--dispute-window-ok ${v} is not the on-chain`));
      assert.equal(e.chain.sends.length, 0);
    }
  });
  it("--dispute-window-ok out of range or not a number is a flag refusal", async () => {
    for (const v of ["0", "604801", "x", "-1"]) {
      const e = env();
      const r = await go(e, ["--dispute-window-ok", v]);
      assert.equal(r.code, 2, `${v}: ${r.all}`);
      assert.equal(r.chainCreated, false);
    }
  });
  it("a matching file value proceeds without the flag", async () => {
    const e = env();
    setCfg(e, "disputeWindow", "43200");
    const r = await go(e);
    assert.equal(r.code, 0, r.all);
  });
  it("a missing key on localnet means no check", async () => {
    const e = env();
    const r = await go(e, ["--dry-run"], { isTTY: false });
    assert.equal(r.code, 0, r.all);
  });
  it("a missing key on devnet refuses and prints the command that records the current value", async () => {
    const e = env({ cluster: "devnet" });
    const r = await go(e, [], { genesis: GENESIS.devnet });
    assert.equal(r.code, 2, r.all);
    const line = refusedLine(r);
    assert.ok(line.includes("scripts/devnet-set-dispute-window.sh --seconds 43200"), line);
    assert.equal(e.chain.sends.length, 0);
  });
  it("a malformed key refuses", async () => {
    const e = env();
    setCfg(e, "disputeWindow", "two hours");
    const r = await go(e);
    assert.equal(r.code, 2, r.all);
    assert.ok(refusedLine(r).includes("disputeWindow"));
  });
  it("leaves no stray files in the lock folder after refusing", async () => {
    const e = env();
    setCfg(e, "disputeWindow", "7200");
    await go(e);
    assert.deepEqual(existsSync(e.lockDir) ? readdirSync(e.lockDir) : [], []);
  });
});
