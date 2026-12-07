// docs/relay.md §13.3 ruling 34 (audit MEDIUM-N2): Lighthouse is pinned to a reviewed deploy slot.
// For a submission with a Lighthouse instruction the relay reads the Lighthouse program account and
// its programdata in the getMultipleAccounts call it already makes; the program must be owned by the
// upgradeable loader and point at the programdata, whose deploy slot must equal
// RELAY_LIGHTHOUSE_DEPLOY_SLOT (default 331168540) — else 400 not_allowed `lighthouse_changed` and one
// `lighthouse_upgraded` alert log per change. Plain submissions are unaffected. At start a mismatch
// only logs a warning.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { RefusalError } from "../../../common/src/refusal.ts";
import { createLogger } from "../../../common/src/log.ts";
import { IDL_PATH } from "../../../common/test/helpers/env.ts";
import { captureLog, type CapturedLog } from "../../../common/test/helpers/misc.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeKeypair } from "../../../common/test/helpers/keys.ts";
import { freePortRun } from "../../../common/test/helpers/ports.ts";
import {
  LIGHTHOUSE_PROGRAM,
  LIGHTHOUSE_PROGRAMDATA,
  LIGHTHOUSE_REVIEWED_SLOT,
  startFakeChain,
} from "../helpers/fake-chain.ts";
import {
  assertError,
  http,
  serverMod,
  startTestRelay,
  writeRelayConfig,
  type TestRelay,
} from "../helpers/relay.ts";
import {
  CONFIG_PDA,
  EXTERNAL,
  MA,
  POOL_A,
  RELAY,
  allAtas,
  cu,
  flow,
  lh,
  userSigned,
} from "../helpers/tx.ts";
import * as settings from "../../src/settings.ts";

const UP = EXTERNAL.publicKey;
let n = 0;

/** x402/Phantom-style: wallet-raised limit, price, the buy (ATAs exist) and two asserts. */
function lighthouseTx(t: TestRelay) {
  const have = allAtas(UP);
  t.chain.addExistingAtas(have, UP);
  return userSigned(
    [
      cu.limit(260_000),
      cu.price(1_000),
      ...flow.buy(UP, MA, POOL_A, "yes", 20_000_000n + BigInt(n++), { existing: have }),
      lh.systemOwnedNoData(RELAY.publicKey),
      lh.lamportsAtLeast(CONFIG_PDA, 1n),
    ],
    EXTERNAL,
  );
}
/** The same transaction without Lighthouse. */
function plainTx(t: TestRelay) {
  const have = allAtas(UP);
  t.chain.addExistingAtas(have, UP);
  return userSigned(
    [
      cu.limit(260_000),
      cu.price(1_000),
      ...flow.buy(UP, MA, POOL_A, "yes", 20_000_000n + BigInt(n++), { existing: have }),
    ],
    EXTERNAL,
  );
}
/** `lighthouse_upgraded` alert lines (as msg, or as an ALERT line of that kind). */
const alerts = (log: CapturedLog) =>
  log
    .records()
    .filter(
      (r) =>
        r.msg === "lighthouse_upgraded" || (r.msg === "ALERT" && r.kind === "lighthouse_upgraded"),
    );

describe("ruling 34 (b): the reviewed deploy slot", () => {
  it("a Lighthouse-bearing submission is accepted when the programdata slot matches; no alert", async () => {
    const t = await startTestRelay();
    try {
      const r = await t.submit(lighthouseTx(t));
      assert.equal(r.status, 200, r.text);
      assert.equal(alerts(t.log).length, 0);
    } finally {
      await t.close();
    }
  });
});

describe("ruling 34 (a): a changed Lighthouse → 400 not_allowed lighthouse_changed, one alert per change", () => {
  const cases: [string, (t: TestRelay) => void][] = [
    [
      "programdata deploy slot ≠ RELAY_LIGHTHOUSE_DEPLOY_SLOT",
      (t) => {
        t.chain.setLighthouse({ slot: LIGHTHOUSE_REVIEWED_SLOT + 1n });
      },
    ],
    [
      "program account not owned by the upgradeable loader",
      (t) => {
        t.chain.setLighthouse({ owner: Keypair.generate().publicKey });
      },
    ],
    [
      "program points at a different programdata (with the reviewed slot)",
      (t) => {
        t.chain.setLighthouse({ programData: Keypair.generate().publicKey });
      },
    ],
  ];
  for (const [label, change] of cases) {
    it(`${label}: refused, never simulated; 3 requests → 1 alert`, async () => {
      const t = await startTestRelay();
      try {
        change(t);
        for (let i = 0; i < 3; i++)
          assertError(
            await t.submit(lighthouseTx(t), `198.51.105.${i + 1}`),
            400,
            "not_allowed",
            "lighthouse_changed",
          );
        assert.equal(t.chain.count("simulateTransaction"), 0);
        assert.equal(t.chain.sent.length, 0);
        assert.equal(alerts(t.log).length, 1, JSON.stringify(alerts(t.log)));
      } finally {
        await t.close();
      }
    });
  }

  it("a second, different change raises a second alert", async () => {
    const t = await startTestRelay();
    try {
      t.chain.setLighthouse({ slot: LIGHTHOUSE_REVIEWED_SLOT + 1n });
      assertError(
        await t.submit(lighthouseTx(t), "198.51.105.10"),
        400,
        "not_allowed",
        "lighthouse_changed",
      );
      assertError(
        await t.submit(lighthouseTx(t), "198.51.105.11"),
        400,
        "not_allowed",
        "lighthouse_changed",
      );
      t.chain.setLighthouse({ slot: LIGHTHOUSE_REVIEWED_SLOT + 2n });
      assertError(
        await t.submit(lighthouseTx(t), "198.51.105.12"),
        400,
        "not_allowed",
        "lighthouse_changed",
      );
      assert.equal(alerts(t.log).length, 2);
    } finally {
      await t.close();
    }
  });
});

describe("ruling 34 (c): plain transactions are unaffected by a mismatch", () => {
  it("slot mismatch: a plain buy is still served, and raises no alert", async () => {
    const t = await startTestRelay();
    try {
      t.chain.setLighthouse({ slot: LIGHTHOUSE_REVIEWED_SLOT + 1n });
      const r = await t.submit(plainTx(t));
      assert.equal(r.status, 200, r.text);
      assert.equal(alerts(t.log).length, 0);
    } finally {
      await t.close();
    }
  });
});

describe("ruling 34 (d): the programdata is read in the same getMultipleAccounts call", () => {
  const reads = (t: TestRelay) =>
    t.chain.stub.calls.filter(
      (c) => c.method === "getMultipleAccounts" || c.method === "getAccountInfo",
    );
  it("a Lighthouse submission makes no more account reads than the same plain one; one call names both accounts", async () => {
    const a = await startTestRelay();
    const b = await startTestRelay();
    try {
      assert.equal((await a.submit(plainTx(a))).status, 200);
      assert.equal((await b.submit(lighthouseTx(b))).status, 200);
      assert.equal(reads(b).length, reads(a).length, "no extra RPC call");
      assert.equal(
        b.chain.stub.calls.length,
        a.chain.stub.calls.length,
        "no extra RPC call of any kind",
      );
      const both = reads(b).filter((c) => {
        const keys = c.params[0] as string[] | string;
        const list = Array.isArray(keys) ? keys : [keys];
        return (
          list.includes(LIGHTHOUSE_PROGRAM.toBase58()) &&
          list.includes(LIGHTHOUSE_PROGRAMDATA.toBase58())
        );
      });
      assert.equal(both.length, 1, "program and programdata in one getMultipleAccounts call");
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe("ruling 34 (e): RELAY_LIGHTHOUSE_DEPLOY_SLOT", () => {
  type WithSlot = { lighthouseDeploySlot?: number | bigint };
  const slotOf = (env: Record<string, string | undefined>) =>
    (settings.parseRelayEnv(env) as unknown as WithSlot).lighthouseDeploySlot;
  it("default 331168540", () => {
    assert.equal(BigInt(slotOf({}) ?? -1), 331_168_540n);
  });
  it("a positive integer is parsed", () => {
    assert.equal(BigInt(slotOf({ RELAY_LIGHTHOUSE_DEPLOY_SLOT: "400000000" }) ?? -1), 400_000_000n);
  });
  for (const bad of ["0", "-1", "abc", "1.5", "1e9", " 5", "0x10"]) {
    it(`${JSON.stringify(bad)} → RefusalError env (exit 2)`, () => {
      assert.throws(
        () => settings.parseRelayEnv({ RELAY_LIGHTHOUSE_DEPLOY_SLOT: bad }),
        (e: unknown) => e instanceof RefusalError && e.code === "env",
      );
    });
  }
});

describe("ruling 34 (e, f): at start", () => {
  async function setup() {
    const dir = makeTmpDir("relay-lh-start");
    const chain = await startFakeChain();
    const key = writeKeypair(dir, "relay", Keypair.generate());
    const env = {
      RELAY_RPC_URL: chain.stub.url,
      POW_CONFIG: writeRelayConfig(dir, { cluster: "localnet" }),
      POW_IDL: IDL_PATH,
      RELAY_KEYPAIR: key.path,
      RELAY_DB: join(dir, "relay.sqlite"),
      RELAY_HOST: "127.0.0.1",
      RELAY_PORT: String(await freePortRun(1)),
    };
    return { chain, env };
  }
  const lhWarnings = (log: CapturedLog) =>
    log.records().filter((r) => r.level === "warn" && /lighthouse/i.test(JSON.stringify(r)));

  it("a bad RELAY_LIGHTHOUSE_DEPLOY_SLOT refuses start (env, exit 2) before any RPC call", async () => {
    const s = await setup();
    try {
      let outcome: unknown;
      try {
        // if start wrongly succeeds, close the server so the run cannot hang on it
        const r = await serverMod.startRelay(
          { ...s.env, RELAY_LIGHTHOUSE_DEPLOY_SLOT: "0" },
          { logger: createLogger({ write: () => undefined }) },
        );
        await r.close();
        outcome = "started";
      } catch (e) {
        outcome = e;
      }
      assert.ok(
        outcome instanceof RefusalError,
        `expected RefusalError(env), got ${String(outcome)}`,
      );
      assert.equal(outcome.code, "env");
      assert.equal(outcome.exitCode, 2);
      assert.deepEqual(s.chain.methods(), []);
    } finally {
      await s.chain.stub.close();
    }
  });

  it("a mismatch at start logs a warning, and the relay still starts and serves", async () => {
    const s = await setup();
    const log = captureLog();
    try {
      s.chain.setLighthouse({ slot: LIGHTHOUSE_REVIEWED_SLOT + 5n });
      const r = await serverMod.startRelay(s.env, { logger: createLogger({ write: log.write }) });
      try {
        assert.equal((await http(r.port, "GET", "/info")).status, 200);
        assert.ok(
          lhWarnings(log).length >= 1,
          `expected a Lighthouse warning in: ${log.lines.join("\n")}`,
        );
      } finally {
        await r.close();
      }
    } finally {
      await s.chain.stub.close();
    }
  });

  it("a matching slot at start logs no Lighthouse warning", async () => {
    const s = await setup();
    const log = captureLog();
    try {
      const r = await serverMod.startRelay(s.env, { logger: createLogger({ write: log.write }) });
      try {
        assert.equal(lhWarnings(log).length, 0, log.lines.join("\n"));
      } finally {
        await r.close();
      }
    } finally {
      await s.chain.stub.close();
    }
  });
});
