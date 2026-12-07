// Review round 1 regressions for the keeper (services/REVIEW-1-DECISIONS.md, docs/services.md §7(d)).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Keypair, SendTransactionError, SolanaJSONRPCError } from "@solana/web3.js";
import { classifyFailure } from "../../src/classify.ts";
import { parseKeeperEnv } from "../../src/settings.ts";
import { startKeeper } from "../../src/keeper.ts";
import { ALERT_RECLAIM_MS, AlertOutbox } from "../../src/alerts.ts";
import type { Alert, Notifier } from "../../src/notifier.ts";
import { createCoder, loadIdl } from "../../../common/src/idl.ts";
import { createLogger } from "../../../common/src/log.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { GENESIS, IDL_PATH, PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { errorCode } from "../../../common/test/helpers/program.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeConfigFile, writeJson } from "../../../common/test/helpers/misc.ts";
import {
  genesisOnly,
  RpcFailure,
  startStubRpc,
  type StubRpc,
} from "../../../common/test/helpers/rpc-stub.ts";

const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
const base = { RPC_URL: "http://127.0.0.1:8899" };
const ACTIONS = ["finalize", "void_market", "void_stale_dispute", "propose_resolution"] as const;

function refusedEnv(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => e instanceof RefusalError && e.code === "env");
}

describe("D2: RPC / network failures on send or confirm are transient, never error", () => {
  const cases: [string, () => unknown][] = [
    [
      "fetch failed (TypeError, cause ECONNRESET)",
      () =>
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        }),
    ],
    ["ECONNRESET", () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    [
      "ETIMEDOUT",
      () => Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:443"), { code: "ETIMEDOUT" }),
    ],
    [
      "request timeout (TimeoutError)",
      () => new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    ],
    ["aborted (AbortError)", () => new DOMException("This operation was aborted", "AbortError")],
    [
      "HTTP 429 from getLatestBlockhash",
      () =>
        new Error(
          'failed to get recent blockhash: Error: 429 Too Many Requests:  {"error":"rate limited"}',
        ),
    ],
    ["HTTP 503 from sendRawTransaction", () => new Error("503 Service Unavailable: upstream down")],
    [
      "HTTP 500 from getSignatureStatuses",
      () => new Error("failed to get signature status: Error: 500 Internal Server Error: boom"),
    ],
    [
      "HTTP 502 from getBlockHeight",
      () => new Error("failed to get block height information: Error: 502 Bad Gateway: x"),
    ],
    [
      "JSON-RPC -32603 Internal error (SolanaJSONRPCError)",
      () =>
        new SolanaJSONRPCError(
          { code: -32603, message: "Internal error" },
          "failed to get signature status",
        ),
    ],
    [
      "JSON-RPC -32005 node unhealthy (SolanaJSONRPCError)",
      () =>
        new SolanaJSONRPCError(
          { code: -32005, message: "Node is behind by 42 slots" },
          "failed to get recent blockhash",
        ),
    ],
    [
      "sendTransaction JSON-RPC -32603 wrapped as SendTransactionError (no simulation result)",
      () =>
        new SendTransactionError({
          action: "simulate",
          signature: "",
          transactionMessage: "Internal error",
        }),
    ],
    [
      "sendTransaction JSON-RPC 'Node is unhealthy' wrapped as SendTransactionError",
      () =>
        new SendTransactionError({
          action: "send",
          signature: "",
          transactionMessage: "Node is unhealthy",
        }),
    ],
  ];
  for (const action of ACTIONS) {
    for (const [label, make] of cases) {
      it(`D2: ${action} + ${label} → transient`, () => {
        assert.equal(classifyFailure(action, make(), coder).kind, "transient");
      });
    }
  }

  it("D2: control — a program error from simulation stays benign/error, not transient", () => {
    const e = new SendTransactionError({
      action: "simulate",
      signature: "",
      transactionMessage: `Transaction simulation failed: Error processing Instruction 0: custom program error: 0x${errorCode("WrongSource").toString(16)}`,
      logs: [],
    });
    assert.equal(classifyFailure("propose_resolution", e, coder).kind, "error");
  });
});

describe("D4: fixture-on-devnet is refused right after the guard, before any key file or other RPC call", () => {
  const stubs: StubRpc[] = [];
  after(async () => {
    for (const s of stubs) await s.close();
  });

  it("D4: missing keeper key file + fixture on devnet → env refusal, only getGenesisHash was called", async () => {
    const dir = makeTmpDir("d4");
    const s = await startStubRpc((method) => {
      if (method === "getGenesisHash") return GENESIS.devnet;
      return new RpcFailure(-32601, `stub: ${method}`);
    });
    stubs.push(s);
    const cfg = writeConfigFile(dir, {
      cluster: "devnet",
      powusdMint: Keypair.generate().publicKey,
      powusdMintAuthority: Keypair.generate().publicKey,
      admin: Keypair.generate().publicKey,
      oracleSigners: [Keypair.generate().publicKey, Keypair.generate().publicKey],
      oracleThreshold: 2,
    });
    await assert.rejects(
      startKeeper(
        {
          RPC_URL: s.url,
          POW_CONFIG: cfg,
          POW_IDL: IDL_PATH,
          KEEPER_KEYPAIR: join(dir, "missing-keeper.json"),
          KEEPER_DB: join(dir, "k.sqlite"),
          KEEPER_OBSERVATION_SOURCE: "fixture",
          KEEPER_FIXTURE_PATH: writeJson(dir, "fx.json", {}),
          KEEPER_ORACLE_KEYPAIRS: `${join(dir, "missing-o1.json")},${join(dir, "missing-o2.json")}`,
        },
        { logger: createLogger({ write: () => undefined }) },
      ),
      (e: unknown) => {
        assert.ok(e instanceof RefusalError, String(e));
        assert.equal(
          e.code,
          "env",
          `expected the fixture refusal first, got ${e.code}: ${e.message}`,
        );
        return true;
      },
    );
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["getGenesisHash"],
    );
  });
});

describe("D5: KEEPER_RPC_URL overrides RPC_URL", () => {
  const stubs: StubRpc[] = [];
  after(async () => {
    for (const s of stubs) await s.close();
  });

  it("D5: parseKeeperEnv uses KEEPER_RPC_URL when set, RPC_URL otherwise", () => {
    assert.equal(
      parseKeeperEnv({ RPC_URL: "http://a.test", KEEPER_RPC_URL: "http://b.test" }).rpcUrl,
      "http://b.test",
    );
    assert.equal(parseKeeperEnv({ RPC_URL: "http://a.test" }).rpcUrl, "http://a.test");
  });

  it("D5: the cluster guard checks KEEPER_RPC_URL, and RPC_URL is never contacted", async () => {
    const a = await startStubRpc(genesisOnly(GENESIS.testnet));
    const b = await startStubRpc(genesisOnly(GENESIS.testnet));
    stubs.push(a, b);
    const dir = makeTmpDir("d5");
    const cfg = writeConfigFile(dir, {
      cluster: "localnet",
      powusdMint: Keypair.generate().publicKey,
      powusdMintAuthority: Keypair.generate().publicKey,
      admin: Keypair.generate().publicKey,
      oracleSigners: [Keypair.generate().publicKey],
      oracleThreshold: 1,
    });
    await assert.rejects(
      startKeeper(
        { RPC_URL: a.url, KEEPER_RPC_URL: b.url, POW_CONFIG: cfg, POW_IDL: IDL_PATH },
        { logger: createLogger({ write: () => undefined }) },
      ),
      (e: unknown) => e instanceof RefusalError && e.code === "cluster_guard",
    );
    assert.equal(a.calls.length, 0, "RPC_URL was contacted");
    assert.deepEqual(
      b.calls.map((c) => c.method),
      ["getGenesisHash"],
    );
  });
});

describe("D11: KEEPER_CU_PRICE_MICROLAMPORTS ≤ 1_000_000", () => {
  it("D11: 1_000_000 accepted", () => {
    assert.equal(
      parseKeeperEnv({ ...base, KEEPER_CU_PRICE_MICROLAMPORTS: "1000000" }).cuPriceMicroLamports,
      1_000_000,
    );
  });
  it("D11: 1_000_001 refused (env)", () => {
    refusedEnv(() => parseKeeperEnv({ ...base, KEEPER_CU_PRICE_MICROLAMPORTS: "1000001" }));
  });
});

describe("D12: invalid LOG_LEVEL refuses start (keeper)", () => {
  for (const lvl of ["debug", "info", "warn", "error"]) {
    it(`D12: LOG_LEVEL=${lvl} accepted`, () => {
      assert.equal(parseKeeperEnv({ ...base, LOG_LEVEL: lvl }).logLevel, lvl);
    });
  }
  for (const lvl of ["verbose", "trace", "INFO", "warning"]) {
    it(`D12: LOG_LEVEL=${lvl} refused (env)`, () => {
      refusedEnv(() => parseKeeperEnv({ ...base, LOG_LEVEL: lvl }));
    });
  }
});

describe("D13: outbox reclaims a claim only when strictly older than 10 min", () => {
  class Rec implements Notifier {
    sent: Alert[] = [];
    hang = false;
    async notify(a: Alert): Promise<void> {
      if (this.hang) return new Promise<void>(() => undefined);
      this.sent.push(a);
      await Promise.resolve();
    }
  }
  const alert = { subject: "M-D13", kind: "dispute_new" as const, market: "M-D13", text: "x" };
  const T = 1_800_000_000_000;

  it("D13: at exactly claimed_at + 600_000 ms → not reclaimed; at + 600_001 ms → reclaimed and sent", async () => {
    const p = join(makeTmpDir("d13"), "k.sqlite");
    const crashed = new AlertOutbox(p, { now: () => T });
    const h = new Rec();
    h.hang = true;
    void crashed.deliver(alert, h);
    await new Promise((r) => setTimeout(r, 20));
    let now = T + ALERT_RECLAIM_MS;
    const other = new AlertOutbox(p, { now: () => now });
    const n = new Rec();
    assert.equal(await other.deliver(alert, n), "claimed_elsewhere");
    assert.equal(await other.retryPending(n), 0);
    assert.equal(n.sent.length, 0);
    now = T + ALERT_RECLAIM_MS + 1;
    assert.equal(await other.retryPending(n), 1);
    assert.equal(n.sent.length, 1);
    const db = new DatabaseSync(p);
    const row = db.prepare("SELECT state FROM alerts").get() as { state: string };
    db.close();
    assert.equal(row.state, "sent");
    other.close();
  });
});
