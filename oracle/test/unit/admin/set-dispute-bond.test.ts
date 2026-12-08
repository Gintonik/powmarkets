// the set-dispute-bond admin tool. runSetDisputeBond with an injected fake chain:
// flags and bounds, the screen, the lock shared with create-market, the dry run (no key opened, nothing
// sent), the exact instruction bytes and account metas (built by hand: the IDL may predate the
// instruction), the DisputeBondSet event decode, the read-back mismatch, the record. Expected values
// are computed here from the spec, never from the tool.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { PublicKey } from "../../../src/admin/solana.ts";
import {
  DISPUTE_BOND_SET_DISC,
  SET_DISPUTE_BOND_DISC,
  buildSetDisputeBondIx,
  findDisputeBondSet,
  runSetDisputeBond,
} from "../../../src/admin/set-dispute-bond.ts";
import { AdminTxError, acquireConfigLock, configLockPath } from "../../../src/admin/shared.ts";
import {
  FakeChain,
  IDL_PATH,
  PROGRAM_ID,
  chainConfig,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  writeAdminConfig,
  type Ix,
  type RunResult,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const roles = makeRoles("admin-db-keys");
const ADMIN = roles.admin.keypair.publicKey;
const CURRENT = 5_000_000n;
const NEW = "50000000";
const sha8 = (t: string) => createHash("sha256").update(t).digest().subarray(0, 8);

/** FakeChain that understands set_dispute_bond (the test IDL has none) and serves tx logs. */
class DbChain extends FakeChain {
  logs: string[] | null = null;
  logsThrow = false;
  /** config() throws once a send has happened (the read-back fails). */
  readBackThrows = false;
  /** Tamper with what the config reads back after a send. */
  readBackOverride: bigint | null = null;
  override send(
    ixs: Ix[],
    signers: Parameters<FakeChain["send"]>[1],
    hooks?: Parameters<FakeChain["send"]>[2],
  ): Promise<string> {
    const signature = `DwSig${String(this.sends.length + 1).padStart(4, "0")}`;
    hooks?.onSigned?.({ signature, lastValidBlockHeight: this.lastValid });
    const tx = {
      ixs,
      signers: signers.map((s) => s.publicKey.toBase58()),
      names: [],
      signature,
    };
    this.sends.push(tx);
    this.beforeSend?.(tx);
    const fail = this.failSend?.([]) ?? null;
    if (fail !== null) {
      this.statuses.set(signature, "failed");
      return Promise.reject(new AdminTxError(`transaction failed: ${fail}`, fail));
    }
    const ix = ixs.find((i) => i.programId.equals(PROGRAM_ID));
    if (ix) {
      const old = this.cfg.dispute_bond;
      const now = ix.data.readBigUInt64LE(8);
      this.cfg.dispute_bond = this.readBackOverride ?? now;
      this.logs ??= [eventLine(old, now, ix.keys[0]!.pubkey)];
    }
    this.statuses.set(signature, "landed");
    return Promise.resolve(signature);
  }
  override config(): ReturnType<FakeChain["config"]> {
    if (this.readBackThrows && this.sends.length > 0) return Promise.reject(new Error("rpc down"));
    return super.config();
  }
  txLogs(): Promise<string[] | null> {
    if (this.logsThrow) return Promise.reject(new Error("rpc"));
    return Promise.resolve(this.logs);
  }
}

function eventData(oldS: bigint, newS: bigint, admin: PublicKey): Buffer {
  const b = Buffer.alloc(56);
  sha8("event:DisputeBondSet").copy(b, 0);
  b.writeBigUInt64LE(oldS, 8);
  b.writeBigUInt64LE(newS, 16);
  admin.toBuffer().copy(b, 24);
  return b;
}
const eventLine = (o: bigint, n: bigint, a: PublicKey) =>
  `Program data: ${eventData(o, n, a).toString("base64")}`;

interface Env {
  dir: string;
  cfg: string;
  lock: string;
  rec: string;
  chain: DbChain;
  argv: (extra?: string[], over?: Record<string, string>) => string[];
}
function env(o: { current?: bigint; lamports?: bigint } = {}): Env {
  const d = makeTmpDir("admin-db-run");
  const cfg = writeAdminConfig(d, roles);
  const rec = join(d, "records");
  const c = new DbChain(chainConfig(roles, { dispute_bond: o.current ?? CURRENT }), 1_000n);
  c.sol.set(ADMIN.toBase58(), o.lamports ?? 1_000_000_000n);
  const flags: Record<string, string> = {
    "--config": cfg,
    "--idl": IDL_PATH,
    "--records-dir": rec,
    "--admin-key": roles.admin.path,
    "--amount": NEW,
  };
  return {
    dir: d,
    cfg,
    lock: join(d, "locks"),
    rec,
    chain: c,
    argv: (extra = [], over = {}) => [
      ...Object.entries({ ...flags, ...over }).flatMap(([k, v]) => [k, v]),
      ...extra,
    ],
  };
}
async function run(
  e: Env,
  extra: string[] = [],
  o: { answers?: (string | null)[]; over?: Record<string, string>; isTTY?: boolean } = {},
): Promise<RunResult> {
  return runTool(runSetDisputeBond, e.argv(extra, o.over ?? {}), {
    chain: e.chain,
    answers: o.answers ?? [],
    isTTY: o.isTTY ?? true,
    lockDir: e.lock,
  });
}
const lockFile = (e: Env) => configLockPath(PROGRAM_ID, e.lock);
const recordFiles = (e: Env) => {
  const p = join(e.rec, "dispute-bond");
  return existsSync(p) ? readdirSync(p) : [];
};

describe("set-dispute-bond: wire format ", () => {
  it("discriminators are sha256(global:set_dispute_bond) and sha256(event:DisputeBondSet), 8 bytes", () => {
    assert.deepEqual(SET_DISPUTE_BOND_DISC, sha8("global:set_dispute_bond"));
    assert.deepEqual(DISPUTE_BOND_SET_DISC, sha8("event:DisputeBondSet"));
  });
  it("instruction: admin signer read-only, config PDA writable, data = disc || u64 LE", () => {
    const ix = buildSetDisputeBondIx(PROGRAM_ID, ADMIN, 50_000_000n);
    const config = PublicKey.findProgramAddressSync([Buffer.from("config")], PROGRAM_ID)[0];
    assert.equal(ix.programId.toBase58(), PROGRAM_ID.toBase58());
    assert.equal(ix.keys.length, 2);
    assert.deepEqual(
      ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
      [
        [ADMIN.toBase58(), true, false],
        [config.toBase58(), false, true],
      ],
    );
    assert.equal(ix.data.length, 16);
    assert.deepEqual(ix.data.subarray(0, 8), sha8("global:set_dispute_bond"));
    assert.equal(ix.data.readBigUInt64LE(8), 50_000_000n);
    assert.equal(ix.data.toString("hex").slice(16), "80f0fa0200000000");
  });
  it("event decode: 56 bytes, old, new, admin; ignores other lines and wrong sizes", () => {
    const logs = [
      "Program log: Instruction: SetDisputeBond",
      "Program data: AAAA",
      `Program data: ${Buffer.concat([sha8("event:Other"), Buffer.alloc(48)]).toString("base64")}`,
      eventLine(5_000_000n, 50_000_000n, ADMIN),
    ];
    const ev = findDisputeBondSet(logs);
    assert.ok(ev);
    assert.equal(ev.oldAmount, 5_000_000n);
    assert.equal(ev.newAmount, 50_000_000n);
    assert.equal(ev.admin.toBase58(), ADMIN.toBase58());
    assert.equal(findDisputeBondSet(logs.slice(0, 3)), null);
    const long = Buffer.concat([eventData(1n, 2n, ADMIN), Buffer.alloc(1)]);
    assert.equal(findDisputeBondSet([`Program data: ${long.toString("base64")}`]), null);
  });
});

describe("set-dispute-bond: flags and bounds (checked before anything else)", () => {
  for (const bad of [
    "0",
    "-1",
    "18446744073709551616",
    "1.5",
    "abc",
    "",
    "123456789012345678901",
    "0x10",
    "50 USDC",
  ]) {
    it(`--amount ${JSON.stringify(bad)} is refused with no chain contact`, async () => {
      const e = env();
      const r = await run(e, [], { over: { "--amount": bad } });
      assert.equal(r.code, 2, r.all);
      assert.ok(refusedLine(r).includes("--amount"));
      assert.equal(r.chainCreated, false);
      assert.equal(r.fetchCalls.length, 0);
    });
  }
  for (const good of ["1", "18446744073709551615"]) {
    it(`--amount ${good} passes (dry run)`, async () => {
      const e = env();
      const r = await run(e, ["--dry-run"], { over: { "--amount": good } });
      assert.equal(r.code, 0, r.all);
    });
  }
  it("missing --amount, unknown flag, --usdc and a twice-given flag are refused", async () => {
    const e = env();
    const argv = e.argv([], {});
    const noSeconds = argv.filter((_, i) => argv[i] !== "--amount" && argv[i - 1] !== "--amount");
    for (const a of [noSeconds, [...argv, "--usdc", "2"], [...argv, "--amount", "5"]]) {
      const r = await runTool(runSetDisputeBond, a, { chain: e.chain });
      assert.equal(r.code, 2, r.all);
      assert.equal(r.chainCreated, false);
    }
  });
  it("no terminal without --yes is refused", async () => {
    const e = env();
    const r = await run(e, [], { isTTY: false });
    assert.equal(r.code, 2, r.all);
  });
});

describe("set-dispute-bond: the screen and the dry run", () => {
  it("shows cluster, program, admin, current and new value, the scope rule, the fee; sends nothing", async () => {
    const e = env();
    const r = await run(e, ["--dry-run", "--cu-price", "5000"]);
    assert.equal(r.code, 0, r.all);
    const t = r.out.join("\n");
    assert.ok(t.includes("cluster: localnet"));
    assert.ok(t.includes(`program: ${PROGRAM_ID.toBase58()}`));
    assert.ok(t.includes(`admin: ${ADMIN.toBase58()}`));
    assert.ok(t.includes("current dispute bond: 5000000 base units (5 powUSD)"));
    assert.ok(t.includes("new dispute bond: 50000000 base units (50 powUSD)"));
    assert.ok(t.includes("only markets created after this change use the new bond"));
    assert.ok(t.includes("existing markets keep theirs"));
    assert.ok(t.includes("max priority fee: 5000 micro-lamports per compute unit"));
    assert.ok(t.includes("set_dispute_bond"));
    assert.ok(t.includes("dry run: nothing was sent"));
    assert.equal(e.chain.sends.length, 0);
    assert.equal(r.prompts, 0);
  });
  it("a dry run opens no admin key (a missing key file is fine), takes no lock, writes nothing", async () => {
    const e = env();
    const r = await run(e, ["--dry-run"], {
      over: { "--admin-key": join(e.dir, "does-not-exist.json") },
    });
    assert.equal(r.code, 0, r.all);
    assert.equal(existsSync(lockFile(e)), false);
    assert.equal(existsSync(e.rec), false);
  });
  it("new == current is allowed and says no change", async () => {
    const e = env();
    const r = await run(e, ["--dry-run"], { over: { "--amount": "5000000" } });
    assert.equal(r.code, 0, r.all);
    assert.ok(r.out.join("\n").includes("no change"));
  });
  it("devnet refuses --yes before any chain contact", async () => {
    const e = env();
    const d = makeTmpDir("admin-db-devnet");
    const cfg = writeAdminConfig(d, roles, { cluster: "devnet" });
    const r = await run(e, ["--yes"], { over: { "--config": cfg } });
    assert.equal(r.code, 2, r.all);
    assert.ok(refusedLine(r).includes("--yes is not allowed on devnet"));
    assert.equal(r.chainCreated, false);
  });
  it("refuses a devnet config against a non-devnet genesis before any key or chain read", async () => {
    const e = env();
    const d = makeTmpDir("admin-db-genesis");
    const cfg = writeAdminConfig(d, roles, { cluster: "devnet" });
    const r = await run(e, [], { over: { "--config": cfg } });
    assert.equal(r.code, 2, r.all);
    assert.equal(e.chain.sends.length, 0);
    assert.equal(r.chainCreated, false);
  });
  it("refuses when the admin holds too little SOL", async () => {
    const e = env({ lamports: 1_000n });
    const r = await run(e, ["--dry-run"]);
    assert.equal(r.code, 2, r.all);
    assert.ok(refusedLine(r).includes("0.01 SOL"));
  });
});

const LIVE = (tool = "create-market") =>
  JSON.stringify({ tool, pid: process.pid, host: hostname(), started: "T0", token: "other" });
const STALE = JSON.stringify({
  tool: "create-market",
  pid: 2_000_000_000,
  host: hostname(),
  started: "T0",
  token: "dead",
});
const putLock = (e: Env, text: string) => {
  mkdirSync(e.lock, { recursive: true });
  writeFileSync(lockFile(e), text);
};

describe("set-dispute-bond: the lock shared with create-market", () => {
  it("lives in the lock folder keyed on the program, not in --records-dir", () => {
    const e = env();
    assert.equal(lockFile(e), join(e.lock, `config-writer-${PROGRAM_ID.toBase58()}.lock`));
    assert.ok(!lockFile(e).startsWith(e.rec));
  });
  it("refuses while a live process holds it: names tool, pid, host, how to clear; sends nothing", async () => {
    const e = env();
    putLock(e, LIVE());
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 2, r.all);
    const line = refusedLine(r);
    assert.ok(line.includes("create-market") && line.includes(`process ${process.pid}`), line);
    assert.ok(line.includes(hostname()) && line.includes("delete that one file"), line);
    assert.equal(e.chain.sends.length, 0);
    assert.equal(r.prompts, 0);
    assert.equal(readFileSync(lockFile(e), "utf8"), LIVE());
  });
  it("an unreadable lock, and a lock of another host, count as held", async () => {
    for (const text of [
      "garbage",
      JSON.stringify({
        tool: "x",
        pid: 2_000_000_000,
        host: "elsewhere",
        started: "T",
        token: "t",
      }),
    ]) {
      const e = env();
      putLock(e, text);
      const r = await run(e, [], { answers: ["yes"] });
      assert.equal(r.code, 2, r.all);
      assert.equal(e.chain.sends.length, 0);
      assert.equal(readFileSync(lockFile(e), "utf8"), text);
    }
  });
  it("a stale lock (dead pid, this host) is taken over; no leftovers; lock gone after the run", async () => {
    const e = env();
    putLock(e, STALE);
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(readdirSync(e.lock), []);
  });
  it("stale takeover race: the lock replaced by a live run after the check is restored, we refuse", () => {
    const e = env();
    putLock(e, STALE);
    const got = acquireConfigLock(PROGRAM_ID, "set-dispute-bond", e.lock, {
      afterStaleCheck: (path) => {
        writeFileSync(path, LIVE("create-market"));
      },
    });
    assert.ok("refused" in got, "must refuse");
    assert.equal(
      readFileSync(lockFile(e), "utf8"),
      LIVE("create-market"),
      "the other lock is back",
    );
    assert.deepEqual(readdirSync(e.lock), [basename(lockFile(e))], "no leftover files");
  });
  it("two stale takers: only one gets the lock", () => {
    const e = env();
    putLock(e, STALE);
    const first = acquireConfigLock(PROGRAM_ID, "a", e.lock, {
      // while A is between check and rename, B runs its whole acquire
      afterStaleCheck: () => {
        const second = acquireConfigLock(PROGRAM_ID, "b", e.lock);
        assert.ok("release" in second, "B takes the stale lock first");
        // B's lock is live now; A's rename moves B's file, A sees different content and restores it
      },
    });
    assert.ok("refused" in first);
    assert.ok(existsSync(lockFile(e)), "B still holds it");
  });
  it("release removes only our own lock: a lock replaced mid-run by another pid is left alone", async () => {
    const e = env();
    e.chain.beforeSend = () => {
      writeFileSync(lockFile(e), LIVE("someone-else"));
    };
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.equal(readFileSync(lockFile(e), "utf8"), LIVE("someone-else"));
  });
  it("the lock is held during the send and released when the send fails or the run is cancelled", async () => {
    const e = env();
    let heldDuringSend = false;
    e.chain.beforeSend = () => {
      heldDuringSend = existsSync(lockFile(e));
    };
    e.chain.failSend = () => "Unauthorized";
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 1, r.all);
    assert.equal(existsSync(lockFile(e)), false);
    assert.equal(heldDuringSend, true);
    const e2 = env();
    const r2 = await run(e2, [], { answers: ["no"] });
    assert.equal(r2.code, 1, r2.all);
    assert.equal(existsSync(lockFile(e2)), false);
  });
  it("holds the lock while it prompts", async () => {
    const e = env();
    let held = false;
    const r = await runTool(runSetDisputeBond, e.argv(), {
      chain: e.chain,
      answers: ["no"],
      lockDir: e.lock,
      onPrompt: () => {
        held = existsSync(lockFile(e));
      },
    });
    assert.equal(r.code, 1, r.all);
    assert.equal(held, true);
  });
  it("an unusable lock folder is a clean refusal (exit 2), nothing sent", async () => {
    const e = env();
    const blocker = join(e.dir, "a-file");
    writeFileSync(blocker, "x");
    const r = await runTool(runSetDisputeBond, e.argv(), {
      chain: e.chain,
      answers: ["yes"],
      lockDir: join(blocker, "locks"),
    });
    assert.equal(r.code, 2, r.all);
    assert.ok(refusedLine(r).includes("lock folder"));
    assert.equal(e.chain.sends.length, 0);
  });
  it("an unusable records folder is a clean refusal before the prompt, nothing sent", async () => {
    const e = env();
    const blocker = join(e.dir, "a-file");
    writeFileSync(blocker, "x");
    const r = await run(e, [], { answers: ["yes"], over: { "--records-dir": join(blocker, "r") } });
    assert.equal(r.code, 2, r.all);
    assert.ok(refusedLine(r).includes("records folder"));
    assert.equal(r.prompts, 0);
    assert.equal(e.chain.sends.length, 0);
  });
});

describe("set-dispute-bond: typed yes, send, read-back, record", () => {
  it("anything but yes cancels and sends nothing", async () => {
    const e = env();
    const r = await run(e, [], { answers: ["y"] });
    assert.equal(r.code, 1, r.all);
    assert.ok(r.all.includes("cancelled, nothing sent"));
    assert.equal(e.chain.sends.length, 0);
    assert.deepEqual(recordFiles(e), []);
  });
  it("yes sends exactly one pow instruction, reads Config back, prints the event, writes the record", async () => {
    const e = env();
    const r = await run(e, ["--cu-price", "100"], { answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 1);
    const tx = e.chain.sends[0]!;
    assert.deepEqual(tx.signers, [ADMIN.toBase58()]);
    const pow = tx.ixs.filter((i) => i.programId.equals(PROGRAM_ID));
    assert.equal(pow.length, 1);
    assert.equal(pow[0]!.data.readBigUInt64LE(8), 50_000_000n);
    assert.equal(tx.ixs.length, 2, "priority fee + the instruction");
    assert.equal(e.chain.cfg.dispute_bond, 50_000_000n);
    assert.ok(r.all.includes("Config.dispute_bond is now 50000000 base units (50 powUSD)"));
    assert.ok(r.all.includes("event DisputeBondSet: old 5000000, new 50000000 base units"));
    const files = recordFiles(e);
    assert.deepEqual(files, [`${tx.signature}.json`]);
    const rec = readJson(join(e.rec, "dispute-bond", files[0]!));
    assert.equal(rec["state"], "landed");
    assert.equal(rec["old_amount"], "5000000");
    assert.equal(rec["new_amount"], "50000000");
    assert.equal(rec["tx"], tx.signature);
    assert.equal((rec["event"] as Record<string, string>)["new_amount"], "50000000");
  });
  it("new == current still sends (idempotent) and finishes 0", async () => {
    const e = env();
    const r = await run(e, [], { answers: ["yes"], over: { "--amount": "5000000" } });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 1);
  });
  it("read-back mismatch exits 1 and says so", async () => {
    const e = env();
    e.chain.readBackOverride = 5_000_000n;
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 1, r.all);
    assert.ok(r.err.join("\n").includes("reads 5000000 after the send, expected 50000000"));
  });
  it("no event in the logs is a note, not a failure; the record has event null", async () => {
    for (const mode of ["none", "throws"]) {
      const e = env();
      if (mode === "none") e.chain.logs = ["Program log: nothing here"];
      else e.chain.logsThrow = true;
      const r = await run(e, [], { answers: ["yes"] });
      assert.equal(r.code, 0, r.all);
      assert.ok(r.all.includes("no DisputeBondSet event was found"));
      const rec = readJson(join(e.rec, "dispute-bond", recordFiles(e)[0]!));
      assert.equal(rec["event"], null);
    }
  });
  it("a definite send failure exits 1 with the program error and marks the record failed", async () => {
    const e = env();
    e.chain.failSend = () => "InvalidDisputeBond";
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 1, r.all);
    assert.ok(r.err.join("\n").includes("InvalidDisputeBond"));
    assert.equal(e.chain.cfg.dispute_bond, CURRENT);
    const rec = readJson(join(e.rec, "dispute-bond", recordFiles(e)[0]!));
    assert.equal(rec["state"], "failed");
  });
  it("a key that is not config.admin is refused before the prompt", async () => {
    const e = env();
    const r = await run(e, [], { over: { "--admin-key": roles.stranger.path }, answers: ["yes"] });
    assert.equal(r.code, 2, r.all);
    assert.equal(r.prompts, 0);
    assert.equal(e.chain.sends.length, 0);
  });
  it("never prints the key file path contents or secret (smoke: output has no 64-number arrays)", async () => {
    const e = env();
    const r = await run(e, [], { answers: ["yes"] });
    assert.ok(!/\[\s*\d+(\s*,\s*\d+){31,}/.test(r.all));
  });
});

describe("set-dispute-bond: review nits", () => {
  it("a failing read-back after a landed send leaves a landed record with the error, exit 1", async () => {
    const e = env();
    e.chain.readBackThrows = true;
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 1, r.all);
    assert.ok(r.err.join("\n").includes("could not read Config back"));
    const rec = readJson(join(e.rec, "dispute-bond", recordFiles(e)[0]!));
    assert.equal(rec["state"], "landed");
    assert.ok(String(rec["error"]).includes("read-back failed"));
  });
  it("the read-back mismatch also leaves a landed record with the error", async () => {
    const e = env();
    e.chain.readBackOverride = 5_000_000n;
    await run(e, [], { answers: ["yes"] });
    const rec = readJson(join(e.rec, "dispute-bond", recordFiles(e)[0]!));
    assert.equal(rec["state"], "landed");
    assert.ok(String(rec["error"]).includes("read-back mismatch"));
  });
  it("an event that disagrees with what was sent (new value, or admin) is a warning, not a failure", async () => {
    for (const [newS, who] of [
      [9_999_999n, ADMIN],
      [50_000_000n, roles.stranger.keypair.publicKey],
    ] as const) {
      const e = env();
      e.chain.logs = [eventLine(5_000_000n, newS, who)];
      const r = await run(e, [], { answers: ["yes"] });
      assert.equal(r.code, 0, r.all);
      assert.ok(r.err.join("\n").includes("WARNING: the DisputeBondSet event does not match"));
    }
  });
});
