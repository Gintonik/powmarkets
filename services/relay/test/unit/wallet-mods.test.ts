// docs/relay.md §13.3 ruling 30 (benign wallet additions) and ruling 9 as amended:
//  - Compute Budget: at most one SetComputeUnitLimit (≤ 1 400 000) and one SetComputeUnitPrice
//    (≤ RELAY_MAX_CU_PRICE) anywhere; RequestHeapFrame / SetLoadedAccountsDataSizeLimit refused;
//  - Lighthouse (L2TExMFK…): asserts only (discriminators 2–15, lighthouse-sdk 3.0.0), accounts
//    read-only and non-signer, the relay key allowed; MemoryWrite/MemoryClose/unknown refused;
//    at most 8; instruction cap 20; 1232 bytes still applies;
//  - fee payer, blockhash and the user signer unchanged in role; exactly two signers;
//  - max_cost uses the submitted limit × price.
// Plus the shared app↔relay vector file test/fixtures/wallet-mods.json (ruling 31).
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, TransactionInstruction, VersionedMessage } from "@solana/web3.js";
import { assertError, startTestRelay } from "../helpers/relay.ts";
import {
  CONFIG_PDA,
  EXTERNAL,
  LH,
  LH_ALLOWED,
  MA,
  MB,
  MEMO_PROGRAM_ID,
  POOL_A,
  RELAY,
  RENT_165,
  USDC_MINT,
  allAtas,
  ata,
  ataCreate,
  b64,
  bound,
  checkContext,
  cu,
  flow,
  ix,
  isRefusal,
  lh,
  quoteBuy,
  userSigned,
} from "../helpers/tx.ts";
import {
  VECTORS_FILE,
  VRELAY,
  buildWalletModFile,
  signVectorAfter,
  vectorsJson,
  type WalletModFile,
} from "../helpers/wallet-mods.ts";
import * as check from "../../src/check.ts";
import { RELAY_DEFAULTS } from "../../src/settings.ts";

const U = EXTERNAL;
const UP = U.publicKey;
const buyIx = () =>
  ix.buy(
    UP,
    MA,
    "yes",
    20_000_000n,
    bound.buyMinOut(quoteBuy(POOL_A, "yes", 20_000_000n)!.out, 500),
  );
/** The app's shape (ruling 29): CB limit, CB price, then the buy. */
const app = (limit = 200_000, price = 1_000) => [cu.limit(limit), cu.price(price), buyIx()];
const newRo = () => ({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false });

async function verdict(ixs: TransactionInstruction[], o: { payer?: typeof UP } = {}) {
  return check.checkStatic(userSigned(ixs, U, o), await checkContext());
}
async function pass(ixs: TransactionInstruction[]) {
  const r = await verdict(ixs);
  assert.ok(!isRefusal(r), `expected a pass, got ${JSON.stringify(r)}`);
  return r;
}
async function refuse(
  ixs: TransactionInstruction[],
  error = "not_allowed",
  o: { payer?: typeof UP } = {},
) {
  const r = await verdict(ixs, o);
  assert.ok(isRefusal(r), "expected a refusal, got a pass");
  assert.equal(r.status, 400);
  assert.equal(r.error, error, JSON.stringify(r));
}

describe("ruling 30: Compute Budget changed by the wallet", () => {
  it("limit raised 200 000 → 234 380 → accepted (cuLimit = 234 380)", async () => {
    const r = await pass(app(234_380));
    assert.equal(r.cuLimit, 234_380);
  });
  it("limit 1 400 000 accepted; 1 400 001 refused", async () => {
    await pass(app(1_400_000));
    await refuse(app(1_400_001));
  });
  it("price at the cap (5 000) accepted; 5 001 refused", async () => {
    const r = await pass(app(200_000, 5_000));
    assert.equal(r.cuPrice, 5_000);
    await refuse(app(200_000, 5_001));
  });
  it("CB instructions moved: after the buy, split around it, reversed", async () => {
    await pass([buyIx(), cu.limit(200_000), cu.price(1_000)]);
    await pass([cu.price(1_000), buyIx(), cu.limit(200_000)]);
    await pass([cu.price(1_000), cu.limit(200_000), buyIx()]);
  });
  it("two limits or two prices → refused", async () => {
    await refuse([...app(), cu.limit(300_000)]);
    await refuse([...app(), cu.price(1)]);
  });
  it("RequestHeapFrame / SetLoadedAccountsDataSizeLimit → refused", async () => {
    await refuse([cu.heap(256 * 1024), ...app()]);
    await refuse([...app(), cu.loadedAccounts(64 * 1024)]);
  });
});

describe("ruling 30: Lighthouse asserts", () => {
  for (const d of LH_ALLOWED) {
    const name = Object.entries(LH).find(([, v]) => v === d)?.[0];
    it(`assert discriminator ${d} (${name}) naming a read-only account → accepted`, async () => {
      await pass([...app(), lh.disc(d, [newRo()])]);
    });
  }
  it("Phantom's AssertAccountInfoMulti on the relay key (System-owned, no data) → accepted", async () => {
    await pass([...app(), lh.systemOwnedNoData(RELAY.publicKey)]);
  });
  it("asserts with no accounts (AssertSysvarClock) and on read-only app accounts (Config PDA) → accepted", async () => {
    await pass([...app(), lh.slotAtMost(10n ** 12n), lh.lamportsAtLeast(CONFIG_PDA, 1n)]);
  });
  it("x402-style: limit raised plus 4 asserts → accepted", async () => {
    const r = await pass([
      ...app(260_000),
      lh.systemOwnedNoData(RELAY.publicKey),
      lh.slotAtMost(10n ** 12n),
      lh.lamportsAtLeast(CONFIG_PDA, 1n),
      lh.tokenOwner(Keypair.generate().publicKey, UP),
    ]);
    assert.equal(r.cuLimit, 260_000);
  });
  it("asserts before the app instructions → accepted", async () => {
    await pass([lh.slotAtMost(1n), ...app()]);
  });
  it("8 Lighthouse instructions accepted; 9 refused", async () => {
    const eight = Array.from({ length: 8 }, (_, i) => lh.slotAtMost(BigInt(i + 1)));
    await pass([...app(), ...eight]);
    await refuse([...app(), ...eight, lh.slotAtMost(99n)]);
  });
  for (const [label, d] of [
    ["MemoryWrite (0)", LH.MemoryWrite],
    ["MemoryClose (1)", LH.MemoryClose],
    ["AssertMerkleTreeAccount (16, not on the list)", LH.AssertMerkleTreeAccount],
    ["AssertBubblegumTreeConfigAccount (17, not on the list)", LH.AssertBubblegumTreeConfigAccount],
    ["unknown 18", 18],
    ["unknown 255", 255],
  ] as const) {
    it(`${label} with read-only accounts → refused`, async () => {
      await refuse([...app(), lh.disc(d, [newRo()])]);
    });
  }
  it("asserts naming accounts already in the message keep their roles → accepted (user signer, user's writable USDC ATA, relay)", async () => {
    await pass([
      ...app(),
      lh.lamportsAtLeast(UP, 1n),
      lh.tokenOwner(ata(UP, USDC_MINT), UP),
      lh.systemOwnedNoData(RELAY.publicKey),
    ]);
  });
  it("an assert that makes an existing read-only account writable (Config PDA) → refused", async () => {
    await refuse([
      ...app(),
      lh.disc(LH.AssertAccountInfo, [{ pubkey: CONFIG_PDA, isSigner: false, isWritable: true }]),
    ]);
  });
  it("an assert that makes the read-only user signer writable → refused", async () => {
    await refuse([
      ...app(),
      lh.disc(LH.AssertAccountInfo, [{ pubkey: UP, isSigner: true, isWritable: true }]),
    ]);
  });
  it("MemoryWrite and MemoryClose with their real account layouts → refused", async () => {
    await refuse([...app(), lh.memoryWrite(UP, CONFIG_PDA)]);
    await refuse([...app(), lh.memoryClose(UP)]);
  });
  it("AssertMerkleTreeAccount (16) with its real layout → refused", async () => {
    await refuse([...app(), lh.merkleVerifyLeaf(MB.address, MB.vault)]);
  });
  it("empty Lighthouse data → refused", async () => {
    await refuse([...app(), lh.raw([])]);
  });
  it("an assert naming a new writable account → refused", async () => {
    await refuse([
      ...app(),
      lh.disc(LH.AssertAccountInfo, [
        { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
      ]),
    ]);
  });
  it("an assert naming a new signer (a third signer) → refused (invalid_transaction)", async () => {
    const extra = Keypair.generate();
    const t = userSigned(
      [
        ...app(),
        lh.disc(LH.AssertAccountInfo, [
          { pubkey: extra.publicKey, isSigner: true, isWritable: false },
        ]),
      ],
      U,
    );
    const r = check.checkStatic(t, await checkContext());
    assert.ok(isRefusal(r));
    assert.equal(r.error, "invalid_transaction");
  });
});

describe("ruling 30: roles and other programs", () => {
  it("fee payer changed to the user → refused (signers)", async () => {
    const r = await verdict(app(), { payer: UP });
    assert.ok(isRefusal(r));
    assert.equal(r.error, "invalid_transaction");
    assert.equal(r.reason, "signers");
  });
  it("any other new program (memo, an unknown program) → refused", async () => {
    await refuse([
      ...app(),
      new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [], data: Buffer.from("x") }),
    ]);
    await refuse([
      ...app(),
      new TransactionInstruction({
        programId: Keypair.generate().publicKey,
        keys: [],
        data: Buffer.from([1]),
      }),
    ]);
  });
});

describe("ruling 30: instruction cap 20 with Lighthouse; 1232 bytes still applies", () => {
  const merges = (k: number) =>
    Array.from({ length: k }, (_, i) => ix.mergeSet(UP, MA, BigInt(i + 1)));
  const userCreates = [USDC_MINT, MA.yesMint, MA.noMint, MA.lpMint].map((m) =>
    ataCreate(UP, UP, m),
  );
  const clocks = (k: number) => Array.from({ length: k }, (_, i) => lh.slotAtMost(BigInt(i + 1)));

  it("12 app instructions + 8 asserts = 20 → accepted", async () => {
    const ixs = [cu.limit(400_000), cu.price(1), ...merges(6), ...userCreates, ...clocks(8)];
    assert.equal(ixs.length, 20);
    const size = userSigned(ixs, U).serialize().length;
    assert.ok(size <= 1232, `precondition: ${size} bytes`);
    await pass(ixs);
  });
  it("21 instructions (13 app + 8 asserts) → refused", async () => {
    // 2 CB + 6 pow_markets (5 on A, 1 on B) + 5 user-paid creates + 8 asserts
    const ixs = [
      cu.limit(400_000),
      cu.price(1),
      ...merges(5),
      ix.mergeSet(UP, MB, 1n),
      ...userCreates,
      ataCreate(UP, UP, MB.yesMint),
      ...Array.from({ length: 8 }, () => lh.disc(LH.AssertSysvarClock)), // minimal bytes to fit 1232
    ];
    assert.equal(ixs.length, 21);
    const size = userSigned(ixs, U).serialize().length;
    assert.ok(size <= 1232, `precondition: ${size} bytes`);
    await refuse(ixs);
  });
  it("asserts that push the transaction over 1232 bytes → refused at decode (invalid_transaction)", () => {
    const ixs = [
      ...app(),
      ...Array.from({ length: 8 }, () => lh.tokenOwner(Keypair.generate().publicKey, UP)),
    ];
    const raw = userSigned(ixs, U).serialize();
    assert.ok(raw.length > 1232, `precondition: ${raw.length} bytes`);
    const r = check.decodeSubmitted(b64(raw));
    assert.ok(isRefusal(r));
    assert.equal(r.error, "invalid_transaction");
  });
});

describe("ruling 9 as amended: max_cost uses the submitted limit × price (HTTP)", () => {
  it("x402-style tx with limit 1 400 000 and price 5 000 + relay-paid ATA → 200, max_cost = fee incl. priority + rent", async () => {
    const t = await startTestRelay();
    try {
      const ixs = [
        cu.limit(1_400_000),
        cu.price(5_000),
        ...flow.buy(UP, MA, POOL_A, "yes", 20_000_000n), // side ATA missing: relay-paid create
        lh.systemOwnedNoData(RELAY.publicKey),
        lh.slotAtMost(10n ** 12n),
        lh.lamportsAtLeast(CONFIG_PDA, 1n),
        lh.tokenOwner(Keypair.generate().publicKey, UP),
      ];
      const tx = userSigned(ixs, U);
      const fee = t.chain.feeFor(tx.message);
      assert.equal(fee, 10_000 + 7_000, "precondition: 5_000 µL × 1_400_000 CU = 7_000 lamports");
      const r = await t.submit(tx);
      assert.equal(r.status, 200, r.text);
      assert.equal(t.rows()[0]!.max_cost_lamports, fee + RENT_165);
      assert.equal(t.chain.sent.length, 1);
    } finally {
      await t.close();
    }
  });
  it("the default cap is 100000: a wallet price of exactly 100000 is accepted", async () => {
    assert.equal(RELAY_DEFAULTS.maxCuPrice, 100_000);
    const ctx = await checkContext({
      relay: VRELAY.publicKey,
      maxCuPrice: RELAY_DEFAULTS.maxCuPrice,
    });
    const v = buildWalletModFile().vectors.find((x) => x.name === "price raised to the cap 100000");
    assert.ok(v);
    const r = check.checkStatic(signVectorAfter(v.after_b64), ctx);
    assert.ok(!isRefusal(r), JSON.stringify(r));
  });
  it("a wallet price above the cap is refused over HTTP and never simulated", async () => {
    const t = await startTestRelay();
    try {
      const have = allAtas(UP);
      t.chain.addExistingAtas(have, UP);
      const tx = userSigned(
        [
          cu.limit(200_000),
          cu.price(100_001), // default RELAY_MAX_CU_PRICE is 100 000
          ...flow.buy(UP, MA, POOL_A, "yes", 20_000_000n, { existing: have }),
        ],
        U,
      );
      assertError(await t.submit(tx), 400, "not_allowed");
      assert.equal(t.chain.count("simulateTransaction"), 0);
    } finally {
      await t.close();
    }
  });
});

describe("shared vectors test/fixtures/wallet-mods.json (app ↔ relay)", () => {
  const file = JSON.parse(readFileSync(VECTORS_FILE, "utf8")) as WalletModFile;
  it("the committed file equals the generator's output", () => {
    assert.equal(readFileSync(VECTORS_FILE, "utf8"), vectorsJson());
    assert.ok(file.vectors.length >= 20);
    assert.ok(
      file.vectors.some((v) => v.expect === "accept") &&
        file.vectors.some((v) => v.expect === "refuse"),
    );
  });
  it("every message decodes; before_b64 is the app's ruling-29 shape (CB limit, CB price first)", () => {
    for (const v of file.vectors) {
      const b = VersionedMessage.deserialize(Buffer.from(v.before_b64, "base64"));
      VersionedMessage.deserialize(Buffer.from(v.after_b64, "base64"));
      const pid = (k: number) =>
        b.staticAccountKeys[b.compiledInstructions[k]!.programIdIndex]!.toBase58();
      assert.equal(pid(0), "ComputeBudget111111111111111111111111111111", v.name);
      assert.equal(pid(1), "ComputeBudget111111111111111111111111111111", v.name);
    }
  });
  for (const v of buildWalletModFile().vectors) {
    it(`relay: ${v.name} → ${v.expect}${v.relay_error ? ` (${v.relay_error})` : ""}`, async () => {
      const ctx = await checkContext({
        relay: VRELAY.publicKey,
        maxCuPrice: RELAY_DEFAULTS.maxCuPrice,
      });
      const r = check.checkStatic(signVectorAfter(v.after_b64), ctx);
      if (v.expect === "accept") assert.ok(!isRefusal(r), `${v.name}: ${JSON.stringify(r)}`);
      else {
        assert.ok(isRefusal(r), `${v.name}: expected a refusal`);
        assert.equal(r.error, v.relay_error, `${v.name}: ${JSON.stringify(r)}`);
        // the app passes these on and retries user-paid only on this reason (chain.ts)
        if (v.app_expect) assert.match(r.reason ?? "", /cu_price_too_high/, v.name);
      }
    });
  }
});
