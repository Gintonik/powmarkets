// Review round 1 keeper regressions that need a validator (services/REVIEW-1-DECISIONS.md):
// D2 — RPC and network failures during send/confirm are `transient` (never `error`, never an alert,
//      never the 10-cycle skip), for getLatestBlockhash, sendTransaction and getSignatureStatuses;
// D14 — key cross-checks against every role key in the config, including the optional `keeper`.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { startKeeper } from "../../src/keeper.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { createLogger } from "../../../common/src/log.ts";
import { IDL_PATH, LAMPORTS_PER_SOL, NO_DATA_TIMEOUT } from "../../../common/test/helpers/env.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../common/test/helpers/validator.ts";
import {
  sendTouches,
  startRpcProxy,
  type RpcProxy,
} from "../../../common/test/helpers/rpc-proxy.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeKeypair } from "../../../common/test/helpers/keys.ts";
import { safely, writeConfigFile, writeJson } from "../../../common/test/helpers/misc.ts";
import { World, type MarketHandle } from "../../../common/test/fixtures/world.ts";
import { makeKeeper, RecordingNotifier, resultsFor, writeWorldConfig } from "../helpers/setup.ts";
import type { Keeper } from "../../src/keeper.ts";

describe("review-1 keeper regressions (D2, D14)", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let keeper: Keeper;
  /** A fresh keeper for the send-failure cycles, so no state from cycle 1 can mask them. */
  let keeper2: Keeper;
  let configPath: string;
  const notifier = new RecordingNotifier();
  const dir = makeTmpDir("keeper-r1");
  const payer = writeKeypair(dir, "keeper");
  const admin = writeKeypair(dir, "admin");
  const mintAuthority = writeKeypair(dir, "mint-authority");
  const oracle = [writeKeypair(dir, "o0"), writeKeypair(dir, "o1")];
  const m: Record<string, MarketHandle> = {};

  before(async () => {
    const t0 = nowSeconds();
    world = new World({
      t0,
      admin: admin.keypair.publicKey,
      usdcMintAuthority: mintAuthority.keypair.publicKey,
      oracleSigners: oracle.map((o) => o.keypair.publicKey),
      threshold: 2,
      disputeWindow: 10n,
    });
    const passed = t0 - 120n;
    const voidSpec = {
      windowStart: passed - NO_DATA_TIMEOUT - 86_400n,
      windowEnd: passed - NO_DATA_TIMEOUT,
    };
    const proposed = () =>
      world.addMarket({
        status: "Proposed",
        windowStart: passed - 5n * 86_400n,
        windowEnd: passed + 86_400n,
        report: { outcome: "Yes", valueMm: 400, observedUntil: passed - 4n * 86_400n },
        disputeDeadline: passed,
      });
    m.a = world.addMarket({ status: "Trading", ...voidSpec });
    m.b = proposed();
    m.c = proposed();
    m.d = world.addMarket({ status: "Created", ...voidSpec });
    m.e = proposed();
    world.addSystemAccount(payer.keypair.publicKey, 10 * LAMPORTS_PER_SOL);
    v = await startValidator({ accounts: await world.build(), t0, label: "keeper-r1" });
    proxy = await startRpcProxy(v.rpcPort);
    keeper = makeKeeper({
      rpcUrl: proxy.url,
      configPath: (configPath = writeWorldConfig(dir, world)),
      payer: payer.keypair,
      dbPath: join(dir, "keeper.sqlite"),
      notifier,
    });
    keeper2 = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer: payer.keypair,
      dbPath: join(dir, "keeper2.sqlite"),
      notifier,
    });
  });

  after(() =>
    safely(
      () => {
        keeper.close();
      },
      () => {
        keeper2.close();
      },
      () => proxy.close(),
      () => v.stop(),
    ),
  );

  const due = () => [m.a!, m.b!, m.c!, m.d!, m.e!];

  it("D2: getLatestBlockhash failing (HTTP 500) → every due action is transient, no error, no alert", async () => {
    const remove = proxy.on("getLatestBlockhash", () => ({ action: "http_error", status: 500 }));
    const s = await keeper.runCycle();
    remove();
    for (const h of due())
      assert.deepEqual(resultsFor(s, h.address), [`${actionOf(h)}:transient`], `market ${h.id}`);
    assert.equal(s.errors, 0);
    assert.equal(notifier.of("keeper_error").length, 0);
  });

  it("D2: send failures (HTTP 503, JSON-RPC -32603, forwarded-then-502, connection reset) → transient, no alert", async () => {
    const hooks = [
      proxy.on("sendTransaction", (req) =>
        sendTouches(req, m.a!.address.toBase58())
          ? { action: "http_error", status: 503 }
          : { action: "forward" },
      ),
      proxy.on("sendTransaction", (req) =>
        sendTouches(req, m.b!.address.toBase58())
          ? { action: "error", code: -32603, message: "Internal error" }
          : { action: "forward" },
      ),
      proxy.on("sendTransaction", (req) =>
        sendTouches(req, m.c!.address.toBase58())
          ? { action: "forward_then_http_error", status: 502 }
          : { action: "forward" },
      ),
      proxy.on("sendTransaction", (req) =>
        sendTouches(req, m.d!.address.toBase58()) ? { action: "reset" } : { action: "forward" },
      ),
    ];
    const fired = { status: false };
    hooks.push(
      proxy.on("getSignatureStatuses", (req) => {
        const sigE = proxy.sent.find((x) =>
          x.tx.message.staticAccountKeys.some((k) => k.equals(m.e!.address)),
        )?.signature;
        if (sigE && JSON.stringify(req.params ?? []).includes(sigE)) {
          fired.status = true;
          return { action: "http_error", status: 500 };
        }
        return { action: "forward" };
      }),
    );
    const s = await keeper2.runCycle();
    for (const rm of hooks) rm();
    for (const h of [m.a!, m.b!, m.c!, m.d!]) {
      assert.deepEqual(resultsFor(s, h.address), [`${actionOf(h)}:transient`], `market ${h.id}`);
    }
    if (fired.status)
      assert.deepEqual(resultsFor(s, m.e!.address), ["finalize:transient"], "confirm failure");
    assert.equal(s.errors, 0);
    assert.equal(notifier.of("keeper_error").length, 0, "no alert for RPC failures");
  });

  it("D2: the next cycle simply retries (no 10-cycle skip) and the actions land", async () => {
    const s = await keeper2.runCycle();
    for (const h of [m.a!, m.b!, m.d!])
      assert.deepEqual(resultsFor(s, h.address), [`${actionOf(h)}:ok`], `market ${h.id}`);
    for (const h of [m.c!, m.e!]) {
      const r = resultsFor(s, h.address);
      assert.ok(
        r.every((x) => x.endsWith(":benign") || x.endsWith(":ok")),
        `market ${h.id}: ${r.join(",")}`,
      );
    }
    assert.ok(s.actions.every((x) => x.result !== "skipped" && x.result !== "error"));
    assert.equal(notifier.of("keeper_error").length, 0);
  });

  // ---------------------------------------------------------------- D14

  async function refusedKey(env: Record<string, string | undefined>): Promise<void> {
    await assert.rejects(
      startKeeper(env, { logger: createLogger({ write: () => undefined }) }),
      (e: unknown) => {
        assert.ok(e instanceof RefusalError, String(e));
        assert.equal(e.code, "key", e.message);
        return true;
      },
    );
  }

  function cfg(extra: { keeper?: PublicKey; faucetWallet?: PublicKey }): string {
    return writeConfigFile(makeTmpDir("keeper-r1-cfg"), {
      cluster: "localnet",
      powusdMint: world.usdcMint,
      powusdMintAuthority: mintAuthority.keypair.publicKey,
      admin: admin.keypair.publicKey,
      oracleSigners: world.oracleSigners,
      oracleThreshold: 2,
      ...extra,
    });
  }

  function env(over: Record<string, string | undefined>): Record<string, string | undefined> {
    return {
      RPC_URL: v.rpcUrl,
      POW_IDL: IDL_PATH,
      KEEPER_KEYPAIR: payer.path,
      KEEPER_DB: join(dir, `s-${Math.random().toString(36).slice(2)}.sqlite`),
      ...over,
    };
  }

  it("D14: config.keeper present and ≠ the loaded keeper key → refuse (key)", async () => {
    await refusedKey(env({ POW_CONFIG: cfg({ keeper: Keypair.generate().publicKey }) }));
  });

  it("D14: config.keeper equal to the loaded keeper key → starts", async () => {
    const k = await startKeeper(env({ POW_CONFIG: cfg({ keeper: payer.keypair.publicKey }) }), {
      logger: createLogger({ write: () => undefined }),
    });
    k.close();
  });

  it("D14: an oracle key equal to powusdMintAuthority → refuse (key)", async () => {
    await refusedKey(
      env({
        POW_CONFIG: cfg({}),
        KEEPER_OBSERVATION_SOURCE: "fixture",
        KEEPER_FIXTURE_PATH: writeJson(dir, "fx.json", {}),
        KEEPER_ORACLE_KEYPAIRS: `${oracle[0]!.path},${mintAuthority.path}`,
      }),
    );
  });

  it("D14: an oracle key equal to config.faucetWallet → refuse (key)", async () => {
    await refusedKey(
      env({
        POW_CONFIG: cfg({ faucetWallet: oracle[1]!.keypair.publicKey }),
        KEEPER_OBSERVATION_SOURCE: "fixture",
        KEEPER_FIXTURE_PATH: writeJson(dir, "fx2.json", {}),
        KEEPER_ORACLE_KEYPAIRS: `${oracle[0]!.path},${oracle[1]!.path}`,
      }),
    );
  });

  it("D14: control — the same oracle keys with no conflicting role start fine", async () => {
    const k = await startKeeper(
      env({
        POW_CONFIG: cfg({
          faucetWallet: Keypair.generate().publicKey,
          keeper: payer.keypair.publicKey,
        }),
        KEEPER_OBSERVATION_SOURCE: "fixture",
        KEEPER_FIXTURE_PATH: writeJson(dir, "fx3.json", {}),
        KEEPER_ORACLE_KEYPAIRS: `${oracle[0]!.path},${oracle[1]!.path}`,
      }),
      { logger: createLogger({ write: () => undefined }) },
    );
    k.close();
  });

  function actionOf(h: MarketHandle): string {
    return h.fields.status === "Proposed" ? "finalize" : "void_market";
  }
});
