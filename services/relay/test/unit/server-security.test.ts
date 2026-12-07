// Adversarial submissions through the real HTTP path (docs/relay.md §3, §4, §8, R1–R3): each is
// refused with the spec's error code, and the relay never simulates, signs or sends it, and never
// counts it against limits. Key hygiene (§5): the relay key bytes and the RPC URL path/query never
// appear in any log line, error body or thrown message; logs never contain the full transaction
// bytes before landing.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AddressLookupTableAccount,
  Keypair,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  createCloseAccountInstruction,
  createSetAuthorityInstruction,
  AuthorityType,
} from "@solana/spl-token";
import bs58 from "bs58";
import {
  assertError,
  assertNoSecrets,
  http,
  startTestRelay,
  type TestRelay,
} from "../helpers/relay.ts";
import {
  ADMIN,
  CONFIG_PDA,
  FIELDS_A,
  MGHOST,
  ataCreate,
  cu,
  poolOf,
  BLOCKHASH,
  EXTERNAL,
  FAUCET_WALLET,
  MA,
  MB,
  OTHER,
  POOL_A,
  RELAY,
  USDC_MINT,
  allAtas,
  ata,
  b64,
  bound,
  flow,
  ix,
  powIx,
  quoteBuy,
  quoteSell,
  signDetached,
  unsigned,
  userSigned,
} from "../helpers/tx.ts";
import { pdas } from "../../../common/test/helpers/program.ts";

const U = EXTERNAL;
const UP = U.publicKey;
const buy = () => flow.buy(UP, MA, POOL_A, "yes", 20_000_000n);

function assertUntouched(t: TestRelay): void {
  assert.equal(t.chain.count("simulateTransaction"), 0, "never simulated");
  assert.equal(t.chain.count("sendTransaction"), 0, "never sent");
  assert.equal(t.chain.sent.length, 0);
  assert.equal(
    t.rows().filter((r) => ["reserved", "pending", "landed", "failed_onchain"].includes(r.status))
      .length,
    0,
  );
}

const CASES: [string, () => VersionedTransaction | string, number, string, string?][] = [
  [
    "System transfer from the relay appended",
    () =>
      userSigned(
        [
          ...buy(),
          SystemProgram.transfer({
            fromPubkey: RELAY.publicKey,
            toPubkey: OTHER.publicKey,
            lamports: 1_000_000,
          }),
        ],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "System nonce advance first",
    () =>
      userSigned(
        [
          SystemProgram.nonceAdvance({
            noncePubkey: Keypair.generate().publicKey,
            authorizedPubkey: UP,
          }),
          ...buy(),
        ],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "SPL CloseAccount with rent to the relay",
    () =>
      userSigned(
        [...buy(), createCloseAccountInstruction(ata(UP, USDC_MINT), RELAY.publicKey, UP)],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "SPL SetAuthority to another wallet",
    () =>
      userSigned(
        [
          ...buy(),
          createSetAuthorityInstruction(
            ata(UP, USDC_MINT),
            UP,
            AuthorityType.AccountOwner,
            OTHER.publicKey,
          ),
        ],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "admin instruction set_paused",
    () =>
      userSigned(
        [powIx("set_paused", { paused: true }, { admin: UP, config: pdas.config()[0] })],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "keeper instruction finalize",
    () => userSigned([powIx("finalize", {}, { market: MA.address }), ix.mergeSet(UP, MA, 1n)], U),
    400,
    "not_allowed",
  ],
  [
    "buy whose proceeds go to another wallet's ATA",
    () =>
      userSigned(
        [
          ix.buy(
            UP,
            MA,
            "yes",
            20_000_000n,
            bound.buyMinOut(quoteBuy(POOL_A, "yes", 20_000_000n)!.out, 100),
            { replace: { user_outcome: ata(OTHER.publicKey, MA.yesMint) } },
          ),
        ],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "relay key in a buy slot (user_usdc)",
    () =>
      userSigned(
        [
          ix.buy(
            UP,
            MA,
            "yes",
            20_000_000n,
            bound.buyMinOut(quoteBuy(POOL_A, "yes", 20_000_000n)!.out, 100),
            { replace: { user_usdc: RELAY.publicKey } },
          ),
        ],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "buy with min_out 0 (guard off)",
    () => userSigned([ix.buy(UP, MA, "yes", 20_000_000n, 0n)], U),
    400,
    "not_allowed",
  ],
  [
    "buy with min_out 6% below the quote",
    () =>
      userSigned(
        [
          ix.buy(
            UP,
            MA,
            "yes",
            20_000_000n,
            (quoteBuy(POOL_A, "yes", 20_000_000n)!.out * 94n) / 100n,
          ),
        ],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "sell with max_in 6% above the quote",
    () =>
      userSigned(
        [
          ix.sell(
            UP,
            MA,
            "no",
            9_000_000n,
            (quoteSell(POOL_A, "no", 9_000_000n)!.tokens_in * 106n) / 100n,
          ),
        ],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "remove_liquidity with both guards 0",
    () => userSigned([ix.removeLiquidity(UP, MA, 10_000_000n, 0n, 0n)], U),
    400,
    "not_allowed",
  ],
  [
    "dispute paid by another disputer slot",
    () =>
      userSigned(
        [ix.dispute(UP, MB, { replace: { disputer_usdc: ata(OTHER.publicKey, USDC_MINT) } })],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "v0 with an address lookup table",
    () => {
      const ixs = buy();
      const table = new AddressLookupTableAccount({
        key: Keypair.generate().publicKey,
        state: {
          deactivationSlot: BigInt("18446744073709551615"),
          lastExtendedSlot: 0,
          lastExtendedSlotStartIndex: 0,
          addresses: [MA.vault, MA.poolYes, MA.poolNo],
        },
      });
      const tx = new VersionedTransaction(
        new TransactionMessage({
          payerKey: RELAY.publicKey,
          recentBlockhash: BLOCKHASH,
          instructions: ixs,
        }).compileToV0Message([table]),
      );
      tx.sign([U]);
      return tx;
    },
    400,
    "invalid_transaction",
    "lookup_tables",
  ],
  [
    "three signers",
    () => {
      const extra = Keypair.generate();
      const m = ix.mergeSet(UP, MA, 1n);
      m.keys.push({ pubkey: extra.publicKey, isSigner: true, isWritable: false });
      const tx = unsigned([...buy(), m]);
      tx.sign([U, extra]);
      return tx;
    },
    400,
    "invalid_transaction",
    "signers",
  ],
  ["user signature missing", () => unsigned(buy()), 400, "invalid_transaction", "signature"],
  [
    "user signature over a changed byte",
    () => {
      const tx = unsigned(buy());
      const m = Buffer.from(tx.message.serialize());
      m.writeUInt8(m.readUInt8(m.length - 2) ^ 0x10, m.length - 2);
      tx.addSignature(UP, signDetached(m, U));
      return tx;
    },
    400,
    "invalid_transaction",
    "signature",
  ],
  [
    "relay slot pre-filled with a valid relay signature",
    () => {
      const tx = userSigned(buy(), U);
      tx.signatures[0] = signDetached(tx.message.serialize(), RELAY);
      return tx;
    },
    400,
    "invalid_transaction",
    "signature",
  ],
  [
    "user is the admin key",
    () => userSigned(flow.buy(ADMIN.publicKey, MA, POOL_A, "yes", 20_000_000n), ADMIN),
    400,
    "invalid_transaction",
    "signers",
  ],
  [
    "user is the faucet wallet (config role)",
    () =>
      userSigned(flow.buy(FAUCET_WALLET.publicKey, MA, POOL_A, "yes", 20_000_000n), FAUCET_WALLET),
    400,
    "invalid_transaction",
    "signers",
  ],
  [
    "user pays the fee (relay at index 1)",
    () => {
      const ixs = buy();
      ixs[0]!.keys.push({ pubkey: RELAY.publicKey, isSigner: true, isWritable: false });
      const tx = unsigned(ixs, { payer: UP });
      tx.sign([U]);
      return tx;
    },
    400,
    "invalid_transaction",
    "signers",
  ],
  [
    "two SetComputeUnitLimit",
    () => userSigned([cu.limit(200_000), cu.limit(200_000), ...buy()], U),
    400,
    "not_allowed",
  ],
  ["RequestHeapFrame", () => userSigned([cu.heap(64 * 1024), ...buy()], U), 400, "not_allowed"],
  [
    "ATA Create (non-idempotent) paid by the relay",
    () =>
      userSigned(
        [ataCreate(RELAY.publicKey, UP, USDC_MINT, { data: Buffer.from([0]) }), ...buy()],
        U,
      ),
    400,
    "not_allowed",
  ],
  [
    "ATA for another owner paid by the relay",
    () => userSigned([ataCreate(RELAY.publicKey, OTHER.publicKey, USDC_MINT), ...buy()], U),
    400,
    "not_allowed",
  ],
  [
    "relay as an extra account of a Compute Budget instruction",
    () => {
      const c = cu.limit(200_000);
      c.keys.push({ pubkey: RELAY.publicKey, isSigner: false, isWritable: true });
      return userSigned([c, ...buy()], U);
    },
    400,
    "not_allowed",
  ],
  [
    "trailing garbage after the transaction",
    () =>
      Buffer.concat([
        Buffer.from(userSigned(buy(), U).serialize()),
        Buffer.from([1, 2, 3]),
      ]).toString("base64"),
    400,
    "bad_request",
  ],
];

describe("adversarial submissions are refused with the spec's code and never simulated, signed or sent", () => {
  for (const [label, make, status, code, reason] of CASES) {
    it(label, async () => {
      const t = await startTestRelay();
      try {
        const tx = make();
        assertError(await t.submit(tx), status, code, reason);
        assertUntouched(t);
      } finally {
        await t.close();
      }
    });
  }

  it("CU price above RELAY_MAX_CU_PRICE (settings value 100) → not_allowed", async () => {
    const t = await startTestRelay({ settings: { maxCuPrice: 100 } });
    try {
      const tx = userSigned([cu.price(101), ...buy()], U);
      assertError(await t.submit(tx), 400, "not_allowed");
      assertUntouched(t);
    } finally {
      await t.close();
    }
  });

  it("guard looser than RELAY_MAX_SLIPPAGE_BPS (settings 100): 2% below the quote → not_allowed", async () => {
    const t = await startTestRelay({ settings: { maxSlippageBps: 100 } });
    try {
      const q = quoteBuy(POOL_A, "yes", 20_000_000n)!;
      const tx = userSigned([ix.buy(UP, MA, "yes", 20_000_000n, (q.out * 98n) / 100n)], U);
      assertError(await t.submit(tx), 400, "not_allowed");
      assertUntouched(t);
    } finally {
      await t.close();
    }
  });

  // §13 ruling 3: Market (and Config) accounts must be owned by programId and decode → else 400 unknown_market
  const unknownMarket: [string, (t: TestRelay) => void, () => VersionedTransaction][] = [
    [
      "a market that does not exist on chain",
      () => undefined,
      () => userSigned([ix.mergeSet(UP, MGHOST, 1n)], U),
    ],
    [
      "a market account owned by another program (valid Market bytes)",
      (t) => {
        const a = t.chain.accounts.get(MA.address.toBase58())!;
        t.chain.accounts.set(MA.address.toBase58(), { ...a, owner: Keypair.generate().publicKey });
      },
      () => userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_000n), U),
    ],
    [
      "a market account owned by the program that does not decode as Market",
      (t) => {
        const a = t.chain.accounts.get(MA.address.toBase58())!;
        t.chain.accounts.set(MA.address.toBase58(), { ...a, data: Buffer.alloc(a.data.length, 7) });
      },
      () => userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_000n), U),
    ],
    [
      "a market account that is too short",
      (t) => {
        const a = t.chain.accounts.get(MA.address.toBase58())!;
        t.chain.accounts.set(MA.address.toBase58(), { ...a, data: a.data.subarray(0, 40) });
      },
      () => userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_000n), U),
    ],
    [
      "the Config account owned by another program",
      (t) => {
        const k = CONFIG_PDA.toBase58();
        const a = t.chain.accounts.get(k)!;
        t.chain.accounts.set(k, { ...a, owner: Keypair.generate().publicKey });
      },
      () => userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_000n), U),
    ],
    [
      "the Config account missing",
      (t) => {
        t.chain.accounts.delete(CONFIG_PDA.toBase58());
      },
      () => userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_000n), U),
    ],
  ];
  for (const [label, setup, make] of unknownMarket) {
    it(`${label} → 400 unknown_market, never simulated`, async () => {
      const t = await startTestRelay();
      try {
        setup(t);
        assertError(await t.submit(make()), 400, "unknown_market");
        assertUntouched(t);
      } finally {
        await t.close();
      }
    });
  }

  it("guards are checked against the reserves read now, not the app's older quote", async () => {
    const t = await startTestRelay();
    try {
      // the app quoted on the fixture reserves (1 % guard); meanwhile YES got much cheaper, so the
      // app's min_out is now far looser than the fresh quote widened by 5 %
      const tx = userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_000n), U);
      const moved = { ...FIELDS_A, y: FIELDS_A.y * 2n, n: FIELDS_A.n / 2n };
      const appMinOut = bound.buyMinOut(quoteBuy(POOL_A, "yes", 20_000_000n)!.out, 100);
      const fresh = bound.buyMinOut(quoteBuy(poolOf(moved), "yes", 20_000_000n)!.out, 500);
      assert.ok(appMinOut < fresh, "precondition");
      await t.chain.putMarket(moved);
      assertError(await t.submit(tx), 400, "not_allowed");
      assertUntouched(t);
    } finally {
      await t.close();
    }
  });
});

describe("key hygiene: no secret in any log line, error body or thrown message", () => {
  it("a mixed session (accept, refusals, RPC failures echoing the URL, preflight reject) leaks nothing", async () => {
    const t = await startTestRelay();
    const bodies: string[] = [];
    const submitted: string[] = [];
    try {
      const send = async (tx: VersionedTransaction | string, ip?: string) => {
        const s = typeof tx === "string" ? tx : b64(tx);
        submitted.push(s);
        const r = await t.submit(s, ip);
        bodies.push(r.text);
        return r;
      };
      const have = allAtas(UP);
      t.chain.addExistingAtas(have, UP);
      assert.equal(
        (await send(userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_000n), U))).status,
        200,
      );
      await send(unsigned(buy()));
      await send("AAAA");
      t.chain.sim = {
        kind: "err",
        err: { InstructionError: [0, { Custom: 6005 }] },
        logs: [`Program log: ${t.rpcUrl}`],
      };
      await send(userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_001n), U));
      t.chain.sim = { kind: "ok" };
      t.chain.fail.set("getFeeForMessage", "rpc");
      await send(userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_002n), U));
      t.chain.fail.clear();
      t.chain.fail.set("getMultipleAccounts", "rpc");
      t.chain.fail.set("getAccountInfo", "rpc");
      await send(userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_003n), U));
      t.chain.fail.clear();
      t.chain.send = "preflight_reject";
      await send(userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_004n), U));
      t.chain.send = "http_500";
      await send(userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_005n), U));
      t.chain.send = "ok";
      t.chain.fail.set("isBlockhashValid", "http");
      await send(userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_006n), U));
      t.chain.fail.clear();
      t.chain.fail.set("getSignatureStatuses", "rpc");
      t.chain.fail.set("getTransaction", "rpc");
      t.chain.fail.set("getBlockHeight", "rpc");
      // §13 ruling 14: sweep() swallows RPC errors and logs them redacted
      const before = t.log.lines.length;
      await assert.doesNotReject(t.server.sweep());
      assert.ok(t.log.lines.length > before, "the swallowed sweep error is logged");
      t.chain.fail.clear();
      bodies.push((await http(t.port, "GET", "/health")).text);
      bodies.push((await http(t.port, "GET", "/info")).text);

      assert.ok(t.log.lines.length > 0, "the relay logs something");
      for (const l of t.log.lines) JSON.parse(l); // JSON lines
      assertNoSecrets([...t.log.lines, ...bodies]);
      // §5: the full transaction bytes never appear in logs before landing
      for (const s of submitted.filter((x) => x.length > 100))
        for (const l of t.log.lines) assert.ok(!l.includes(s), "submitted tx bytes in a log line");
      for (const s of t.chain.sent)
        for (const l of t.log.lines) {
          assert.ok(
            !l.includes(s.raw.toString("base64")),
            "signed tx bytes (base64) in a log line",
          );
          assert.ok(!l.includes(bs58.encode(s.raw)), "signed tx bytes (base58) in a log line");
        }
    } finally {
      await t.close();
    }
  });

  it("RPC fully down: the 5xx body and logs contain neither the URL path nor the query", async () => {
    const t = await startTestRelay();
    try {
      for (const m of [
        "getMultipleAccounts",
        "getAccountInfo",
        "getBalance",
        "isBlockhashValid",
        "getFeeForMessage",
        "simulateTransaction",
        "sendTransaction",
        "getLatestBlockhash",
      ])
        t.chain.fail.set(m, "rpc");
      const r = await t.submit(userSigned(flow.buy(UP, MA, POOL_A, "yes", 20_000_000n), U));
      assertError(r, 503, "rpc_unavailable");
      assert.equal(t.chain.sent.length, 0);
      assertNoSecrets([r.text, ...t.log.lines]);
    } finally {
      await t.close();
    }
  });
});
