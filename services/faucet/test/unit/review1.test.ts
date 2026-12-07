// Review round 1 regressions for the faucet that need no validator
// (services/REVIEW-1-DECISIONS.md, docs/services.md §3.1–3.2, §7(d)).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createServer } from "../../src/server.ts";
import { clientIp } from "../../src/ip.ts";
import { parseFaucetEnv } from "../../src/settings.ts";
import { loadConfig } from "../../../common/src/config.ts";
import { createLogger } from "../../../common/src/log.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeConfigFile } from "../../../common/test/helpers/misc.ts";
import { RpcFailure, startStubRpc, type StubRpc } from "../../../common/test/helpers/rpc-stub.ts";
import { claimFrom, http, TestClock } from "../helpers/client.ts";

const DEAD_RPC = "http://127.0.0.1:1";
const dir = makeTmpDir("faucet-review1");
const mintAuthority = Keypair.generate();
const faucetWallet = Keypair.generate();
const admin = Keypair.generate().publicKey;
const powusdMint = Keypair.generate().publicKey;
const configPath = writeConfigFile(dir, {
  cluster: "localnet",
  powusdMint,
  powusdMintAuthority: mintAuthority.publicKey,
  admin,
  oracleSigners: [Keypair.generate().publicKey],
  oracleThreshold: 1,
});

let n = 0;
async function start(rpcUrl: string, clock = new TestClock()) {
  const dbPath = join(dir, `f-${n++}.sqlite`);
  const server = createServer({
    connection: new Connection(rpcUrl, "confirmed"),
    cluster: "localnet",
    config: loadConfig(configPath),
    mintAuthority,
    faucetWallet,
    dbPath,
    now: clock.now,
    trustProxy: true,
    logger: createLogger({ write: () => undefined }),
    confirmTimeoutMs: 2_000,
    sweepIntervalMs: 0,
  });
  const port = await server.listen(0);
  return { server, port, dbPath, clock };
}

let ipN = 0;
const ip = () => `198.18.${Math.floor(++ipN / 250)}.${(ipN % 250) + 1}`;

describe("D7: /health uses the 60 s balance cache and is rate-limited", () => {
  let stub: StubRpc;
  let getBalance = 0;
  before(async () => {
    stub = await startStubRpc((method) => {
      switch (method) {
        case "getBalance":
          getBalance++;
          return { context: { slot: 1 }, value: 5_000_000_000 };
        case "getHealth":
          return "ok";
        case "getSlot":
        case "getBlockHeight":
          return 1;
        case "getVersion":
          return { "solana-core": "3.1.10", "feature-set": 0 };
        case "getAccountInfo":
          return { context: { slot: 1 }, value: null };
        default:
          return new RpcFailure(-32601, `stub: ${method}`);
      }
    });
  });
  after(async () => {
    await stub.close();
  });

  it("D7: 1000 /health requests (distinct clients) → all 200, at most one getBalance", async () => {
    const f = await start(stub.url);
    getBalance = 0;
    for (let batch = 0; batch < 20; batch++) {
      const replies = await Promise.all(
        Array.from({ length: 50 }, () =>
          http(f.port, "GET", "/health", undefined, { "x-forwarded-for": ip() }),
        ),
      );
      for (const r of replies) assert.equal(r.status, 200, r.text);
    }
    assert.ok(getBalance <= 1, `getBalance called ${getBalance} times for 1000 /health requests`);
    f.clock.advanceSeconds(61);
    await http(f.port, "GET", "/health", undefined, { "x-forwarded-for": ip() });
    assert.ok(getBalance <= 2, `after 61 s: ${getBalance}`);
    await f.server.close();
  });

  it("D7/E3: /health is rate-limited by its own bucket (60 requests per 600 s from one client; the 61st → 429)", async () => {
    const f = await start(stub.url);
    const me = { "x-forwarded-for": "198.51.100.200" };
    for (let i = 0; i < 60; i++)
      assert.equal(
        (await http(f.port, "GET", "/health", undefined, me)).status,
        200,
        `request ${i + 1}`,
      );
    const r = await http(f.port, "GET", "/health", undefined, me);
    assert.equal(r.status, 429, r.text);
    assert.equal(r.body.error, "too_many_requests");
    await f.server.close();
  });
});

describe("D8 superseded by /48 (review-4 R1): IPv6 clients are grouped by /48", () => {
  const key = (a: string) => clientIp(a, undefined, false);
  it("R1: 2001:db8:1:: and 2001:db8:1:ffff:ffff:: share a /48", () => {
    assert.equal(key("2001:db8:1::1"), key("2001:db8:1:ffff:ffff:ffff:ffff:ffff"));
  });
  it("R1: 2001:db8:1:2:: and 2001:db8:1:3:: (different /64, same /48) share a key", () => {
    assert.equal(key("2001:db8:1:2::1"), key("2001:db8:1:3::1"));
  });
  it("R1: 2001:db8:1:ff:: and 2001:db8:1:100:: (adjacent /56s, same /48) now share a key", () => {
    assert.equal(key("2001:db8:1:ff::1"), key("2001:db8:1:100::1"));
  });
  it("R1: 2001:db8:1:: and 2001:db8:2:: (adjacent /48s) differ", () => {
    assert.notEqual(key("2001:db8:1:ffff::1"), key("2001:db8:2::1"));
  });
  it('R1: the key is exactly "2001:db8:1::/48" (same as the website relay)', () => {
    assert.equal(key("2001:0db8:0001:0203::5"), "2001:db8:1::/48");
    assert.equal(key("2001:db8:1:203::5"), "2001:db8:1::/48");
    assert.equal(key("2001:db8:1:203::192.0.2.5"), "2001:db8:1::/48");
  });
  it("R1: grouping applies to the trusted XFF client too", () => {
    assert.equal(
      clientIp("127.0.0.1", "2001:db8:9:10::1", true),
      clientIp("::1", "2001:db8:9:ff1f::2", true),
    );
    assert.equal(clientIp("::1", "2001:db8:9:ff1f::2", true), "2001:db8:9::/48");
  });
  it("R1: IPv4 is still per-address", () => {
    assert.notEqual(key("198.51.100.1"), key("198.51.100.2"));
    assert.equal(key("::ffff:198.51.100.1"), key("198.51.100.1"));
  });
  it("R1: the rate limit shares one budget across a /48", async () => {
    const f = await start(DEAD_RPC);
    try {
      for (let i = 0; i < 20; i++)
        await claimFrom(f.port, "bad", `2001:db8:77:${(0x100 * i).toString(16)}::1`);
      const r = await claimFrom(f.port, "bad", "2001:db8:77:ffff::9");
      assert.equal(r.status, 429, r.text);
      const other = await claimFrom(f.port, "bad", "2001:db8:78::1");
      assert.equal(other.status, 400, "a neighbouring /48 is not affected");
    } finally {
      // close even when an assertion fails, so a failing run reports instead of hanging
      await f.server.close();
    }
  });
});

describe("D9: check 3 refuses configured and well-known addresses (no RPC call)", () => {
  const listed: [string, PublicKey][] = [
    ["config powusdMint", powusdMint],
    ["config programId", PROGRAM_ID],
    ["config admin", admin],
    ["System program", new PublicKey("11111111111111111111111111111111")],
    ["SPL Token", new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")],
    ["Token-2022", new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb")],
    ["Associated Token Account", new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")],
    ["Compute Budget", new PublicKey("ComputeBudget111111111111111111111111111111")],
    ["ed25519 precompile", new PublicKey("Ed25519SigVerify111111111111111111111111111")],
    ["Clock sysvar", new PublicKey("SysvarC1ock11111111111111111111111111111111")],
    ["Rent sysvar", new PublicKey("SysvarRent111111111111111111111111111111111")],
    ["Instructions sysvar", new PublicKey("Sysvar1nstructions1111111111111111111111111")],
    ["EpochSchedule sysvar", new PublicKey("SysvarEpochSchedu1e111111111111111111111111")],
    ["SlotHashes sysvar", new PublicKey("SysvarS1otHashes111111111111111111111111111")],
    ["StakeHistory sysvar", new PublicKey("SysvarStakeHistory1111111111111111111111111")],
    ["RecentBlockhashes sysvar", new PublicKey("SysvarRecentB1ockHashes11111111111111111111")],
    ["SlotHistory sysvar", new PublicKey("SysvarS1otHistory11111111111111111111111111")],
    ["Fees sysvar", new PublicKey("SysvarFees111111111111111111111111111111111")],
    ["Rewards sysvar", new PublicKey("SysvarRewards111111111111111111111111111111")],
    ["EpochRewards sysvar", new PublicKey("SysvarEpochRewards1111111111111111111111111")],
    ["LastRestartSlot sysvar", new PublicKey("SysvarLastRestartS1ot1111111111111111111111")],
  ];
  let f: Awaited<ReturnType<typeof start>>;
  before(async () => {
    f = await start(DEAD_RPC);
  });
  after(async () => {
    await f.server.close();
  });

  it("D9: control — the config admin is an on-curve key, so only the address list can refuse it", () => {
    assert.ok(PublicKey.isOnCurve(admin.toBytes()));
    assert.ok(PublicKey.isOnCurve(powusdMint.toBytes()));
  });

  for (const [label, key] of listed) {
    it(`D9: ${label} → 400 invalid_wallet without touching the RPC (dead RPC here)`, async () => {
      const r = await claimFrom(f.port, key.toBase58(), ip());
      assert.equal(r.status, 400, `${label}: ${r.text}`);
      assert.equal(r.body.error, "invalid_wallet");
    });
  }

  it("D9: none of them created a claim row", () => {
    const db = new DatabaseSync(f.dbPath);
    const c = db.prepare("SELECT COUNT(*) AS c FROM claims").get() as { c: number };
    db.close();
    assert.equal(c.c, 0);
  });
});

describe("§7(d): a check-4 RPC failure → 503 rpc_unavailable", () => {
  it("valid wallet, RPC down → 503 rpc_unavailable (not faucet_unavailable), no claim row", async () => {
    const f = await start(DEAD_RPC);
    const r = await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), ip());
    assert.equal(r.status, 503, r.text);
    assert.equal(r.body.error, "rpc_unavailable");
    const db = new DatabaseSync(f.dbPath);
    const c = db.prepare("SELECT COUNT(*) AS c FROM claims").get() as { c: number };
    db.close();
    assert.equal(c.c, 0);
    await f.server.close();
  });
});

describe("D12 + FAUCET_TRUST_PROXY parsing", () => {
  const env = { RPC_URL: "http://127.0.0.1:8899" };
  for (const lvl of ["verbose", "trace", "INFO"]) {
    it(`D12: faucet LOG_LEVEL=${lvl} refused (env)`, () => {
      assert.throws(
        () => parseFaucetEnv({ ...env, LOG_LEVEL: lvl }),
        (e: unknown) => e instanceof RefusalError && e.code === "env",
      );
    });
  }
  it("D12: faucet LOG_LEVEL=warn accepted", () => {
    assert.equal(parseFaucetEnv({ ...env, LOG_LEVEL: "warn" }).logLevel, "warn");
  });
  it("FAUCET_TRUST_PROXY= (empty) counts as unset → trust off, no refusal", () => {
    assert.equal(parseFaucetEnv({ ...env, FAUCET_TRUST_PROXY: "" }).trustProxy, false);
  });
});
