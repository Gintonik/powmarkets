// docs/relay.md §2 POST /submit end to end against a fake chain (no network):
//  - happy paths: every allowed user action built exactly as docs/webapp.md §5 builds it, signed
//    by an embedded-style and an external-style wallet, legacy and v0;
//  - steps 8 (blockhash), 9 (fee payer balance), 11 (simulation), 12 (sign and send);
//  - nothing signed before step 11 (R1); replay / duplicate submissions never send twice.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { VersionedTransaction, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { assertError, startTestRelay, type TestRelay } from "../helpers/relay.ts";
import {
  EMBEDDED,
  EXTERNAL,
  MA,
  MB,
  OTHER_BLOCKHASH,
  POOL_A,
  POOL_B,
  RELAY,
  RENT_165,
  allAtas,
  ata,
  b64,
  cu,
  flow,
  userSigned,
  type Signer,
  type Version,
} from "../helpers/tx.ts";
import { errorCode } from "../../../common/test/helpers/program.ts";

const SIGNERS: [Signer, Keypair][] = [
  ["embedded", EMBEDDED],
  ["external", EXTERNAL],
];

/** Every app flow (docs/webapp.md §5), all ATAs present unless `missing` says otherwise. */
function flows(u: Keypair): [string, (existing: Set<string>) => TransactionInstruction[]][] {
  const p = u.publicKey;
  return [
    ["buy YES $20", (e) => flow.buy(p, MA, POOL_A, "yes", 20_000_000n, { existing: e })],
    [
      "buy NO $5 + auto-merge",
      (e) => flow.buy(p, MA, POOL_A, "no", 5_000_000n, { existing: e }, 100, 3_000_000n),
    ],
    [
      "sell 30 YES shares",
      (e) => flow.sell(p, MA, POOL_A, "yes", 30_000_000n, 40_000_000n, { existing: e }),
    ],
    [
      "sell all NO (max_in = balance)",
      (e) => flow.sell(p, MA, POOL_A, "no", 25_000_000n, 25_000_000n, { existing: e }, 0),
    ],
    ["mint_set", (e) => flow.mintSet(p, MA, 10_000_000n, { existing: e })],
    ["merge_set", (e) => flow.mergeSet(p, MA, 10_000_000n, { existing: e })],
    ["add_liquidity", (e) => flow.addLiquidity(p, MA, POOL_A, 40_000_000n, { existing: e })],
    [
      "remove_liquidity + merge",
      (e) => flow.removeLiquidity(p, MA, POOL_A, 50_000_000n, { existing: e }, 100, 1_000_000n),
    ],
    ["redeem", (e) => flow.redeem(p, MA, 7_000_000n, 2_000_000n, { existing: e })],
    [
      "claim (remove all LP + redeem)",
      (e) =>
        flow.claim(p, MA, POOL_A, { yes: 9_000_000n, no: 1n, lp: 20_000_000n }, { existing: e }),
    ],
    ["dispute (user pays escrow rent)", (e) => flow.dispute(p, MB, { existing: e })],
    [
      "buy with SetComputeUnitLimit",
      (e) => flow.buy(p, MB, POOL_B, "yes", 8_000_000n, { existing: e, cuLimit: 300_000 }),
    ],
  ];
}

function assertRelayedCopy(t: TestRelay, submitted: VersionedTransaction, signature: string): void {
  assert.equal(t.chain.sent.length, 1, "exactly one sendTransaction");
  const s = t.chain.sent[0]!;
  assert.equal(s.signature, signature);
  assert.deepEqual(
    Buffer.from(s.tx.message.serialize()),
    Buffer.from(submitted.message.serialize()),
    "message unchanged",
  );
  assert.deepEqual(
    Buffer.from(s.tx.signatures[1]!),
    Buffer.from(submitted.signatures[1]!),
    "user signature unchanged",
  );
  assert.ok(
    ed25519.verify(s.tx.signatures[0]!, s.tx.message.serialize(), RELAY.publicKey.toBytes()),
    "relay signed at index 0",
  );
  assert.equal(bs58.encode(s.tx.signatures[0]!), signature);
}

describe("happy paths: each allowed action, embedded and external wallets, legacy and v0", () => {
  for (const version of ["legacy", 0] as Version[]) {
    for (const [kind, user] of SIGNERS) {
      for (const [label, build] of flows(user)) {
        it(`${label} — ${kind}, ${version === 0 ? "v0" : "legacy"}`, async () => {
          const t = await startTestRelay();
          try {
            const have = allAtas(user.publicKey);
            t.chain.addExistingAtas(have, user.publicKey);
            const tx = userSigned(build(have), user, { version, signer: kind });
            const r = await t.submit(tx);
            assert.equal(r.status, 200, r.text);
            assert.equal(typeof r.body.signature, "string");
            assertRelayedCopy(t, tx, r.body.signature as string);
            const rows = t.rows();
            assert.equal(rows.length, 1);
            assert.equal(rows[0]!.status, "pending");
            assert.equal(rows[0]!.signature, r.body.signature);
            assert.equal(rows[0]!.wallet, user.publicKey.toBase58());
            assert.equal(rows[0]!.ip, "203.0.113.10");
            assert.equal(rows[0]!.ata_creates, 0);
            assert.ok(typeof rows[0]!.last_valid_block_height === "number");
          } finally {
            await t.close();
          }
        });
      }
    }
  }

  it("first bet in a market: relay pays the missing side ATA (ata_creates = 1); simulation allows fee + 1 rent", async () => {
    const t = await startTestRelay();
    try {
      const tx = userSigned(
        flow.buy(EMBEDDED.publicKey, MA, POOL_A, "yes", 20_000_000n),
        EMBEDDED,
        { signer: "embedded" },
      );
      const r = await t.submit(tx);
      assert.equal(r.status, 200, r.text);
      assert.equal(t.rows()[0]!.ata_creates, 1);
      assert.equal(
        t.rows()[0]!.max_cost_lamports,
        10_000 + RENT_165,
        "ruling 9: fee + rent × missing",
      );
    } finally {
      await t.close();
    }
  });

  it("claim with three missing ATAs paid by the relay", async () => {
    const t = await startTestRelay();
    try {
      const tx = userSigned(
        flow.claim(EXTERNAL.publicKey, MA, POOL_A, { yes: 5n, no: 5n, lp: 0n }),
        EXTERNAL,
      );
      const r = await t.submit(tx);
      assert.equal(r.status, 200, r.text);
      assert.equal(t.rows()[0]!.ata_creates, 3);
    } finally {
      await t.close();
    }
  });
});

describe("simulation call (§3 step 11) and R1: nothing signed before a successful simulation", () => {
  let t: TestRelay;
  before(async () => {
    t = await startTestRelay();
  });
  after(() => t.close());

  it("simulates the unsigned-by-relay tx with the spec's options, then sends it signed", async () => {
    const tx = userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 21_000_000n), EXTERNAL);
    const r = await t.submit(tx);
    assert.equal(r.status, 200, r.text);
    assert.equal(t.chain.simulated.length, 1);
    const sim = t.chain.simulated[0]!;
    assert.deepEqual(
      Buffer.from(sim.tx.signatures[0]!),
      Buffer.alloc(64),
      "relay slot empty while simulating",
    );
    assert.deepEqual(Buffer.from(sim.tx.message.serialize()), Buffer.from(tx.message.serialize()));
    assert.equal(sim.config.sigVerify, false);
    assert.equal(sim.config.replaceRecentBlockhash, false);
    assert.equal(sim.config.commitment, "confirmed");
    const accounts = sim.config.accounts as { addresses: string[]; encoding: string };
    assert.deepEqual(accounts.addresses, [RELAY.publicKey.toBase58()]);
    assert.equal(accounts.encoding, "base64");
    const methods = t.chain.methods();
    assert.ok(methods.lastIndexOf("simulateTransaction") < methods.indexOf("sendTransaction"));
  });
});

describe("step 8: recent blockhash must be valid", () => {
  it("unknown / expired blockhash → 400 blockhash_expired; no simulation, no send, nothing counted", async () => {
    const t = await startTestRelay();
    try {
      const tx = userSigned(
        flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n),
        EXTERNAL,
        { blockhash: OTHER_BLOCKHASH },
      );
      assertError(await t.submit(tx), 400, "blockhash_expired");
      assert.equal(t.chain.count("simulateTransaction"), 0);
      assert.equal(t.chain.sent.length, 0);
      assert.equal(t.rows().filter((x) => x.status !== "refused").length, 0);
    } finally {
      await t.close();
    }
  });

  it("a blockhash that was valid and then expired is refused on resubmission", async () => {
    const t = await startTestRelay();
    try {
      const tx = userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL);
      t.chain.validBlockhashes.clear();
      assertError(await t.submit(tx), 400, "blockhash_expired");
      assert.equal(t.chain.sent.length, 0);
    } finally {
      await t.close();
    }
  });
});

describe("step 9: fee payer balance ≥ RELAY_MIN_LAMPORTS", () => {
  it("exactly the minimum passes; one lamport below → 503 relay_unavailable, nothing sent", async () => {
    const t = await startTestRelay({ settings: { minLamports: 60_000_000 } });
    try {
      t.chain.relayLamports = 60_000_000;
      const ok = await t.submit(
        userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL),
      );
      assert.equal(ok.status, 200, ok.text);
    } finally {
      await t.close();
    }
    const t2 = await startTestRelay({ settings: { minLamports: 60_000_000 } });
    try {
      t2.chain.relayLamports = 59_999_999;
      assertError(
        await t2.submit(
          userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL),
        ),
        503,
        "relay_unavailable",
      );
      assert.equal(t2.chain.sent.length, 0);
      assert.equal(t2.chain.count("simulateTransaction"), 0);
    } finally {
      await t2.close();
    }
  });

  it("balance is cached at most 30 s: a drop is seen after 31 s", async () => {
    const t = await startTestRelay();
    try {
      assert.equal(
        (
          await t.submit(
            userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL),
          )
        ).status,
        200,
      );
      t.chain.relayLamports = 1;
      t.clock.advanceSeconds(31);
      assertError(
        await t.submit(
          userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_001n), EXTERNAL),
        ),
        503,
        "relay_unavailable",
      );
      assert.equal(t.chain.sent.length, 1);
    } finally {
      await t.close();
    }
  });

  it("order: an expired blockhash with a low balance answers blockhash_expired (8 before 9)", async () => {
    const t = await startTestRelay();
    try {
      t.chain.relayLamports = 1;
      const tx = userSigned(
        flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n),
        EXTERNAL,
        { blockhash: OTHER_BLOCKHASH },
      );
      assertError(await t.submit(tx), 400, "blockhash_expired");
    } finally {
      await t.close();
    }
  });
});

describe("step 11: simulation refusals (400 simulation_failed, row refused, nothing sent, not counted)", () => {
  const cases: [string, (t: TestRelay) => void, string | null][] = [
    [
      "program error SlippageExceeded",
      (t) =>
        (t.chain.sim = {
          kind: "err",
          err: { InstructionError: [0, { Custom: errorCode("SlippageExceeded") }] },
        }),
      "SlippageExceeded",
    ],
    [
      "program error Paused",
      (t) =>
        (t.chain.sim = {
          kind: "err",
          err: { InstructionError: [0, { Custom: errorCode("Paused") }] },
        }),
      "Paused",
    ],
    [
      "non-program error (InsufficientFundsForFee)",
      (t) => (t.chain.sim = { kind: "err", err: "InsufficientFundsForFee" }),
      null,
    ],
    [
      "units consumed above the CU limit",
      (t) => (t.chain.sim = { kind: "ok", units: 200_001 }),
      null,
    ],
    [
      "relay loses 1 lamport more than fee (drain)",
      (t) => (t.chain.sim = { kind: "ok", extraDrain: 1 }),
      null,
    ],
    [
      "relay pays rent although no ATA was missing",
      (t) => (t.chain.sim = { kind: "ok", extraDrain: RENT_165 }),
      null,
    ],
  ];
  for (const [label, setup, errName] of cases) {
    it(label, async () => {
      const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
      try {
        const have = allAtas(EXTERNAL.publicKey);
        t.chain.addExistingAtas(have, EXTERNAL.publicKey);
        setup(t);
        const tx = userSigned(
          flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n, { existing: have }),
          EXTERNAL,
        );
        const r = await t.submit(tx);
        assertError(r, 400, "simulation_failed");
        if (errName) assert.ok(r.text.includes(errName), `IDL error name ${errName} in ${r.text}`);
        assert.equal(t.chain.sent.length, 0);
        const rows = t.rows();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.status, "refused");
        // refused rows never count: the same wallet (limit 1) can still be served
        t.chain.sim = { kind: "ok" };
        const ok = await t.submit(
          userSigned(
            flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_001n, { existing: have }),
            EXTERNAL,
          ),
        );
        assert.equal(ok.status, 200, ok.text);
      } finally {
        await t.close();
      }
    });
  }

  it("an ATA that exists is not paid for: n_create counts only missing ATAs", async () => {
    const t = await startTestRelay();
    try {
      // user's YES ATA exists, the create is a no-op; the relay must only allow the fee
      t.chain.addAtas(EXTERNAL.publicKey, [MA.yesMint]);
      t.chain.sim = { kind: "ok", extraDrain: RENT_165 };
      const tx = userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL);
      assert.ok(
        tx.message.staticAccountKeys.some((k) => k.equals(ata(EXTERNAL.publicKey, MA.yesMint))),
      );
      assertError(await t.submit(tx), 400, "simulation_failed");
      assert.equal(t.chain.sent.length, 0);
    } finally {
      await t.close();
    }
  });
});

describe("step 12: sign and send", () => {
  it("ambiguous send error (HTTP 500 after the bytes left) → 202 {status: pending, signature}; row pending", async () => {
    const t = await startTestRelay();
    try {
      t.chain.send = "http_500";
      const tx = userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL);
      const r = await t.submit(tx);
      assert.equal(r.status, 202, r.text);
      assert.equal(r.body.status, "pending");
      const sig = r.body.signature as string;
      assert.equal(sig, bs58.encode(t.chain.sent[0]!.tx.signatures[0]!));
      const rows = t.rows();
      assert.equal(rows[0]!.status, "pending");
      assert.equal(rows[0]!.signature, sig);
    } finally {
      await t.close();
    }
  });

  it("RPC failure before signing (fee lookup fails) → 503 rpc_unavailable, row failed, not counted, nothing sent", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
    try {
      t.chain.fail.set("getFeeForMessage", "rpc");
      const r = await t.submit(
        userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL),
      );
      assertError(r, 503, "rpc_unavailable");
      assert.equal(t.chain.sent.length, 0);
      assert.ok(
        t.rows().every((x) => x.status === "failed" || x.status === "refused"),
        JSON.stringify(t.rows()),
      );
      t.chain.fail.clear();
      const ok = await t.submit(
        userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_001n), EXTERNAL),
      );
      assert.equal(ok.status, 200, ok.text);
    } finally {
      await t.close();
    }
  });

  it("the pending row with signature and last_valid_block_height exists before sendTransaction answers", async () => {
    const t = await startTestRelay();
    try {
      let seen: unknown[] = [];
      const orig = t.chain.handle.bind(t.chain);
      t.chain.handle = async (m, p) => {
        if (m === "sendTransaction") seen = t.rows();
        return orig(m, p);
      };
      const r = await t.submit(
        userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL),
      );
      assert.equal(r.status, 200, r.text);
      const row = (
        seen as { status: string; signature: string; last_valid_block_height: number }[]
      )[0]!;
      assert.equal(row.status, "pending");
      assert.equal(row.signature, r.body.signature);
      assert.equal(typeof row.last_valid_block_height, "number");
    } finally {
      await t.close();
    }
  });
});

describe("§13 rulings 4, 7, 9, 11", () => {
  const buyTx = (amount = 20_000_000n) =>
    userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", amount), EXTERNAL);
  const countedRows = (t: TestRelay) =>
    t.rows().filter((x) => ["reserved", "pending", "landed", "failed_onchain"].includes(x.status))
      .length;

  const steps: [string, string[]][] = [
    ["market/Config read (step 6)", ["getMultipleAccounts", "getAccountInfo"]],
    ["blockhash check (step 8)", ["isBlockhashValid"]],
    ["balance (step 9)", ["getBalance", "getAccountInfo"]],
    ["fee lookup", ["getFeeForMessage"]],
    ["simulation (step 11)", ["simulateTransaction"]],
  ];
  for (const [label, methods] of steps) {
    it(`ruling 4: RPC failure at the ${label} → 503 rpc_unavailable, nothing sent or counted`, async () => {
      const t = await startTestRelay();
      try {
        for (const m of methods) t.chain.fail.set(m, "rpc");
        assertError(await t.submit(buyTx()), 503, "rpc_unavailable");
        assert.equal(t.chain.sent.length, 0);
        assert.equal(countedRows(t), 0, JSON.stringify(t.rows()));
      } finally {
        await t.close();
      }
    });
  }

  it("ruling 4: a definitive preflight rejection → 422 send_rejected with program_error", async () => {
    const t = await startTestRelay();
    try {
      t.chain.send = "preflight_reject";
      const r = await t.submit(buyTx());
      assertError(r, 422, "send_rejected");
      assert.equal(r.body.program_error, "SlippageExceeded", r.text);
    } finally {
      await t.close();
    }
  });

  it("ruling 15 (replaces 7): a relay-paid create of an existing ATA still counts (ata_creates 1, max cost = fee + rent)", async () => {
    const t = await startTestRelay();
    try {
      t.chain.addAtas(EXTERNAL.publicKey, [MA.yesMint]);
      const r = await t.submit(buyTx()); // has a relay-paid create of the existing YES ATA
      assert.equal(r.status, 200, r.text);
      assert.equal(t.rows()[0]!.ata_creates, 1);
      assert.equal(t.rows()[0]!.max_cost_lamports, 10_000 + RENT_165);
    } finally {
      await t.close();
    }
  });

  it("ruling 9: with a priority fee, max cost = getFeeForMessage (incl. priority) + rent × missing", async () => {
    const t = await startTestRelay();
    try {
      const ixs = [
        cu.limit(300_000),
        cu.price(1_000),
        ...flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n),
      ];
      const tx = userSigned(ixs, EXTERNAL);
      const fee = t.chain.feeFor(tx.message);
      assert.equal(
        fee,
        10_000 + 300,
        "precondition: the fake fee includes ceil(1_000 × 300_000 / 1e6)",
      );
      const r = await t.submit(tx);
      assert.equal(r.status, 200, r.text);
      assert.equal(t.rows()[0]!.max_cost_lamports, fee + RENT_165);
    } finally {
      await t.close();
    }
  });

  it("ruling 11: a simulation without unitsConsumed is not refused", async () => {
    const t = await startTestRelay();
    try {
      t.chain.sim = { kind: "ok", units: null };
      const r = await t.submit(buyTx());
      assert.equal(r.status, 200, r.text);
      assert.equal(t.chain.sent.length, 1);
    } finally {
      await t.close();
    }
  });
});

describe("§13 ruling 5: duplicates — no second send, no second count, the first result", () => {
  const counted = (t: TestRelay) =>
    t.rows().filter((x) => ["reserved", "pending", "landed", "failed_onchain"].includes(x.status))
      .length;
  const tx1 = () =>
    b64(userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL));

  it("the same bytes twice in a row → 200 {status: pending, same signature}", async () => {
    const t = await startTestRelay();
    try {
      const tx = tx1();
      const a = await t.submit(tx);
      assert.equal(a.status, 200, a.text);
      const b = await t.submit(tx);
      assert.equal(b.status, 200, b.text);
      assert.equal(b.body.signature, a.body.signature);
      assert.equal(b.body.status, "pending");
      assert.equal(t.chain.sent.length, 1);
      assert.equal(counted(t), 1, JSON.stringify(t.rows()));
    } finally {
      await t.close();
    }
  });

  it("the same bytes after the first landed → 200 {status: landed, same signature}", async () => {
    const t = await startTestRelay();
    try {
      const tx = tx1();
      const a = await t.submit(tx);
      t.chain.landAll();
      await t.server.sweep();
      assert.equal(t.rows()[0]!.status, "landed");
      const b = await t.submit(tx);
      assert.equal(b.status, 200, b.text);
      assert.equal(b.body.signature, a.body.signature);
      assert.equal(b.body.status, "landed");
      assert.equal(t.chain.sent.length, 1);
      assert.equal(counted(t), 1);
    } finally {
      await t.close();
    }
  });

  it("from another IP → the same answer, one send, counted once", async () => {
    const t = await startTestRelay();
    try {
      const tx = tx1();
      const a = await t.submit(tx, "198.51.100.1");
      const b = await t.submit(tx, "198.51.100.2");
      assert.equal(b.status, 200, b.text);
      assert.equal(b.body.signature, a.body.signature);
      assert.equal(t.chain.sent.length, 1);
      assert.equal(counted(t), 1);
    } finally {
      await t.close();
    }
  });

  it("a duplicate of a refused transaction gets the original refusal (even if it would now pass)", async () => {
    const t = await startTestRelay();
    try {
      t.chain.sim = {
        kind: "err",
        err: { InstructionError: [0, { Custom: errorCode("SlippageExceeded") }] },
      };
      const tx = tx1();
      assertError(await t.submit(tx), 400, "simulation_failed");
      t.chain.sim = { kind: "ok" };
      assertError(await t.submit(tx), 400, "simulation_failed");
      assert.equal(t.chain.sent.length, 0);
      assert.equal(counted(t), 0);
    } finally {
      await t.close();
    }
  });

  it("5 identical submissions in parallel → one send, one count; every 200 has the same signature", async () => {
    // the answer while the first is still in flight (reserved, not yet sent) is not ruled; only
    // "no second send, no second count" is asserted for the concurrent case
    const t = await startTestRelay();
    try {
      const tx = tx1();
      const rs = await Promise.all(Array.from({ length: 5 }, () => t.submit(tx)));
      const ok = rs.filter((r) => r.status === 200);
      assert.ok(ok.length >= 1, rs.map((r) => r.text).join(" | "));
      for (const r of ok) assert.equal(r.body.signature, ok[0]!.body.signature);
      assert.equal(t.chain.sent.length, 1);
      assert.equal(counted(t), 1);
    } finally {
      await t.close();
    }
  });
});
