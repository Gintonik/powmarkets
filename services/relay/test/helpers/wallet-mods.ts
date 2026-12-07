// Shared app↔relay vectors for wallet-modified transactions (docs/relay.md §13.3, rulings 29–31).
// `buildWalletModFile()` is deterministic (seeded keys, fixed blockhash); the committed file
// test/fixtures/wallet-mods.json must equal its output (checked by wallet-mods.test.ts), and the
// app's sign.ts tests read the same file. Each vector: the message the app built (`before_b64`,
// ruling 29: SetComputeUnitLimit and SetComputeUnitPrice first), the message the wallet returned
// (`after_b64`), and one verdict that the relay (ruling 30) and the app (ruling 31) must both give.
// Regenerate: node services/relay/test/helpers/wallet-mods.ts --write
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Keypair,
  TransactionInstruction,
  TransactionMessage,
  VersionedMessage,
  VersionedTransaction,
  type AccountMeta,
  type PublicKey,
} from "@solana/web3.js";
import {
  BLOCKHASH,
  CONFIG_PDA,
  LIGHTHOUSE_PROGRAM_ID,
  MA,
  MB,
  MEMO_PROGRAM_ID,
  POOL_A,
  USDC_MINT,
  allAtas,
  ata,
  cu,
  flow,
  lh,
  signDetached,
} from "./tx.ts";

/** Throwaway, seeded test keys (never funded, never used outside tests). */
export const VUSER = Keypair.fromSeed(new Uint8Array(32).fill(0x11));
export const VRELAY = Keypair.fromSeed(new Uint8Array(32).fill(0x22));
export const VEXTRA = Keypair.fromSeed(new Uint8Array(32).fill(0x33));
export const VECTORS_FILE = fileURLToPath(new URL("../fixtures/wallet-mods.json", import.meta.url));

export interface WalletModVector {
  name: string;
  before_b64: string; // serialized v0 message (no lookup tables), as the app built it
  after_b64: string; // serialized message as the wallet returned it
  expect: "accept" | "refuse";
  /** The app's verdict when it differs from the relay's: a price above the cap is the relay's to refuse (ruling 31). */
  app_expect?: "accept";
  reason?: string;
  /** For a refusal: the error the relay's checkStatic returns. */
  relay_error?: "not_allowed" | "invalid_transaction";
}
export interface WalletModFile {
  _header: Record<string, unknown>;
  vectors: WalletModVector[];
}

const U = VUSER.publicKey;
const R = VRELAY.publicKey;

function msg(ixs: TransactionInstruction[], payer: PublicKey = R): string {
  const m = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: BLOCKHASH,
    instructions: ixs,
  }).compileToV0Message();
  return Buffer.from(m.serialize()).toString("base64");
}
const buyOnly = () =>
  flow.buy(U, MA, POOL_A, "yes", 20_000_000n, { existing: allAtas(U), payer: R });
/** The app's transaction (ruling 29): CB limit + CB price first, then a $20 YES buy (ATAs exist). */
const appIxs = (limit = 200_000, price = 1_000) => [cu.limit(limit), cu.price(price), ...buyOnly()];
const ro = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });

export function buildWalletModFile(): WalletModFile {
  const before = msg(appIxs());
  const phantom = lh.systemOwnedNoData(R);
  // real-encoded asserts (lighthouse-sdk 3.0.0 layouts)
  const asserts = [
    phantom,
    lh.slotAtMost(1_000_000_000n),
    lh.lamportsAtLeast(CONFIG_PDA, 1n),
    lh.tokenOwner(ata(U, USDC_MINT), U), // the user's USDC ATA: already writable because of the buy
    lh.mintSupplyAtLeast(MB.yesMint, 1n),
    lh.lamportsAtLeast(U, 1n), // the user: already a signer because of the buy
    lh.tokenOwner(ata(U, MB.yesMint), U),
    lh.slotAtMost(2_000_000_000n),
    lh.slotAtMost(3_000_000_000n),
  ];
  const ok = (name: string, after: string, reason: string): WalletModVector => ({
    name,
    before_b64: before,
    after_b64: after,
    expect: "accept",
    reason,
  });
  const no = (
    name: string,
    after: string,
    relay_error: WalletModVector["relay_error"],
    reason: string,
  ): WalletModVector => ({
    name,
    before_b64: before,
    after_b64: after,
    expect: "refuse",
    reason,
    relay_error,
  });
  /** Only the price is above the relay's cap: the relay refuses (cu_price_too_high), the app passes it on (ruling 31). */
  const priceOnly = (name: string, after: string): WalletModVector => ({
    ...no(name, after, "not_allowed", "CB price above RELAY_MAX_CU_PRICE (the relay's to refuse)"),
    app_expect: "accept",
  });
  const lhAccount = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) =>
    new TransactionInstruction({
      programId: LIGHTHOUSE_PROGRAM_ID,
      keys: [{ pubkey, isSigner, isWritable }],
      data: lh.lamportsAtLeast(pubkey, 1n).data,
    });
  const memo = new TransactionInstruction({
    programId: MEMO_PROGRAM_ID,
    keys: [],
    data: Buffer.from("hi"),
  });
  const vectors = [
    ok("unchanged", before, "no change"),
    ok("limit raised 200000 -> 234380", msg(appIxs(234_380)), "CB limit within 1 400 000"),
    ok(
      "price raised to the cap 100000",
      msg(appIxs(200_000, 100_000)),
      "CB price within RELAY_MAX_CU_PRICE",
    ),
    ok("limit and price lowered", msg(appIxs(150_000, 0)), "CB within caps"),
    ok(
      "CB moved after the buy, reversed",
      msg([...buyOnly(), cu.price(1_000), cu.limit(200_000)]),
      "CB position is free",
    ),
    // Wallet profiles (2026-12-03, the Solflare report): how each wallet returns a transaction it was asked to sign.
    ok("wallet profile: Backpack (returns it unchanged)", before, "no change"),
    ok(
      "wallet profile: Solflare (replaces our compute budget with its own priority fee)",
      // realistic: a live Solflare bet on devnet (2026-12-03) carried a fee above 5000 and landed once the cap was 100000
      msg([cu.limit(300_000), cu.price(50_000), ...buyOnly()]),
      "CB replaced within the caps",
    ),
    ok(
      "wallet profile: Phantom (raises the compute budget, appends Lighthouse asserts)",
      msg([
        cu.limit(250_000),
        cu.price(3_000),
        ...buyOnly(),
        phantom,
        lh.slotAtMost(1_000_000_000n),
      ]),
      "CB within the caps; read-only asserts",
    ),
    priceOnly(
      "wallet profile: Solflare with a priority fee above the cap",
      msg([cu.limit(300_000), cu.price(150_000), ...buyOnly()]),
    ),
    ok(
      "Phantom assert on the relay fee payer (System-owned, no data)",
      msg([...appIxs(), phantom]),
      "assert naming an account already in the message",
    ),
    ok(
      "x402-style: limit raised + 4 asserts (incl. the relay)",
      msg([...appIxs(260_000), ...asserts.slice(0, 4)]),
      "CB within caps + asserts",
    ),
    ok(
      "assert on the user's writable USDC ATA and on the user",
      msg([...appIxs(), asserts[3]!, asserts[5]!]),
      "existing accounts keep their roles",
    ),
    ok("8 Lighthouse asserts", msg([...appIxs(), ...asserts.slice(0, 8)]), "8 is the maximum"),
    no(
      "9 Lighthouse asserts",
      msg([...appIxs(), ...asserts.slice(0, 9)]),
      "not_allowed",
      "more than 8 Lighthouse instructions",
    ),
    priceOnly("price above the cap (100001)", msg(appIxs(200_000, 100_001))),
    no("limit above 1 400 000", msg(appIxs(1_400_001)), "not_allowed", "CB limit above 1 400 000"),
    no(
      "RequestHeapFrame added",
      msg([cu.heap(256 * 1024), ...appIxs()]),
      "not_allowed",
      "RequestHeapFrame",
    ),
    no(
      "Lighthouse MemoryWrite (real layout)",
      msg([...appIxs(), lh.memoryWrite(U, CONFIG_PDA)]),
      "not_allowed",
      "MemoryWrite (0)",
    ),
    no(
      "Lighthouse MemoryClose (real layout)",
      msg([...appIxs(), lh.memoryClose(U)]),
      "not_allowed",
      "MemoryClose (1)",
    ),
    no(
      "Lighthouse AssertMerkleTreeAccount (16)",
      msg([...appIxs(), lh.merkleVerifyLeaf(MB.address, MB.vault)]),
      "not_allowed",
      "16 is not an allowed assert",
    ),
    no(
      "Lighthouse unknown discriminator 18",
      msg([...appIxs(), lh.disc(18, [ro(MB.address)])]),
      "not_allowed",
      "unknown Lighthouse instruction",
    ),
    no(
      "assert introduces a new writable account",
      msg([
        ...appIxs(),
        lhAccount(Keypair.fromSeed(new Uint8Array(32).fill(0x44)).publicKey, false, true),
      ]),
      "not_allowed",
      "new account must be read-only",
    ),
    no(
      "assert introduces a new signer",
      msg([...appIxs(), lhAccount(VEXTRA.publicKey, true, false)]),
      "invalid_transaction",
      "new account must not sign (3 signers)",
    ),
    no(
      "assert makes the Config PDA writable",
      msg([...appIxs(), lhAccount(CONFIG_PDA, false, true)]),
      "not_allowed",
      "existing account's flags changed",
    ),
    no(
      "assert makes the user writable",
      msg([...appIxs(), lhAccount(U, true, true)]),
      "not_allowed",
      "existing account's flags changed",
    ),
    no(
      "fee payer changed to the user",
      msg(appIxs(), U),
      "invalid_transaction",
      "fee payer changed",
    ),
    no(
      "memo program added",
      msg([...appIxs(), memo]),
      "not_allowed",
      "not ComputeBudget or a Lighthouse assert",
    ),
  ];
  return {
    _header: {
      about:
        "Wallet-modified transactions (docs/relay.md §13.3, rulings 29–31). before_b64 = what the app built; after_b64 = what the wallet returned; the relay gives `expect`, and the app (sign.ts) gives `app_expect` when present, else `expect` (a price above the cap is the relay's to refuse, ruling 31). The relay runs these with RELAY_MAX_CU_PRICE at its default, 100000.",
      lighthouse_program: LIGHTHOUSE_PROGRAM_ID.toBase58(),
      lighthouse_discriminators:
        "1-byte u8, verified in lighthouse-sdk 3.0.0 (npm, Codama-generated) and the Rust crate lighthouse-sdk 3.0.0 (src/generated/instructions): 0 MemoryWrite, 1 MemoryClose, 2 AssertAccountData, 3 AssertAccountDataMulti, 4 AssertAccountDelta, 5 AssertAccountInfo, 6 AssertAccountInfoMulti, 7 AssertMintAccount, 8 AssertMintAccountMulti, 9 AssertTokenAccount, 10 AssertTokenAccountMulti, 11 AssertStakeAccount, 12 AssertStakeAccountMulti, 13 AssertUpgradeableLoaderAccount, 14 AssertUpgradeableLoaderAccountMulti, 15 AssertSysvarClock, 16 AssertMerkleTreeAccount, 17 AssertBubblegumTreeConfigAccount",
      allowed_by_ruling_30:
        "2–15 (16 and 17 are not on its list; 0 and 1 and anything else are refused)",
      keys: { user: U.toBase58(), relay: R.toBase58(), blockhash: BLOCKHASH },
      message_format: "VersionedMessage.serialize() (v0, no address lookup tables), base64",
    },
    vectors,
  };
}

/** Signs `after_b64` as the user (only the user's slot; every other slot stays zero). */
export function signVectorAfter(after: string): VersionedTransaction {
  const tx = new VersionedTransaction(VersionedMessage.deserialize(Buffer.from(after, "base64")));
  const keys = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);
  const i = keys.findIndex((k) => k.equals(U));
  if (i >= 0) tx.signatures[i] = signDetached(tx.message.serialize(), VUSER);
  return tx;
}

export function vectorsJson(): string {
  return `${JSON.stringify(buildWalletModFile(), null, 2)}\n`;
}

if (process.argv.includes("--write") && process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(VECTORS_FILE, vectorsJson());
  console.log(`wrote ${VECTORS_FILE}`);
}
