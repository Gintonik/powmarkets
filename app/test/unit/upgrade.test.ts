// /approve-update/: the BPF Upgradeable Loader's Upgrade instruction the authority's wallet signs, the account
// readers and the plain-words checks (security finding H1).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import {
  BUFFER_HEADER,
  PROGRAMDATA_HEADER,
  SYSVAR_CLOCK,
  SYSVAR_RENT,
  UPGRADEABLE_LOADER,
  UPGRADE_DATA,
  parseAddress,
  programDataAddress,
  readBuffer,
  readProgram,
  readProgramData,
  upgradeInstruction,
  upgradeTransaction,
  upgradeVerdict,
  type UpgradeFacts,
} from "../../src/lib/upgrade.ts";
import { chainOf, standardSender, type StdAccount } from "../../src/lib/standard-sign.ts";

const read = (p: string) => readFileSync(join(import.meta.dirname, "../..", p), "utf8");

// The devnet test program deployed for this (2026-12-07): a 544-byte no-op, upgrade authority = the owner's wallet.
const PROGRAM = new PublicKey("7AQSUC9P7szd8VorgBxdDdm7RHaspff5ZzoDNNPEwZHg");
const PROGRAMDATA = "7Piekc9chgPj1F8FYkdmRLuqs8Z4RxC5WZawc2nNAFsK";
const OWNER = "4pT6ESaMQTgpMs2ZZ81pFF8BieGtY9x4CCK2z6aoYoe4";
const DEV = "ELjCRCx2hygLWdxWnHjvQCB4vzuds28H2dwdDwuweHa3"; // the dev wallet: "not the owner"
// Its programdata header as getAccountInfo returned it (dataSlice 0..45, 2026-12-07).
const PD_HEADER = Buffer.from("AwAAACzxnh8AAAAAATi62+1r2gIAtUsaZb/qDthQZMu2WkK/vH8y91jCxXD1", "base64");
const BUFFER = new PublicKey("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"); // any address

function programAcc(pd: string): Uint8Array {
  const d = new Uint8Array(36);
  d[0] = 2;
  d.set(new PublicKey(pd).toBytes(), 4);
  return d;
}
function bufferHeader(authority: string | null): Uint8Array {
  const d = new Uint8Array(BUFFER_HEADER);
  d[0] = 1;
  if (authority) {
    d[4] = 1;
    d.set(new PublicKey(authority).toBytes(), 5);
  }
  return d;
}
const facts = (over: Partial<UpgradeFacts> = {}): UpgradeFacts => ({
  program: PROGRAM.toBase58(),
  programAcc: programAcc(PROGRAMDATA),
  programDataAcc: { header: PD_HEADER, space: PROGRAMDATA_HEADER + 544 },
  bufferAcc: { header: bufferHeader(OWNER), space: BUFFER_HEADER + 544 },
  wallet: OWNER,
  ...over,
});

describe("approve-update: the Upgrade instruction", () => {
  it("programdata is the program's PDA under the loader (as on chain)", () => {
    assert.equal(programDataAddress(PROGRAM).toBase58(), PROGRAMDATA);
  });
  it("data is the u32 variant 3, accounts in the loader's order with the right flags", () => {
    assert.deepEqual(UPGRADE_DATA, [3, 0, 0, 0]);
    const ix = upgradeInstruction({ program: PROGRAM, buffer: BUFFER, authority: new PublicKey(OWNER) });
    assert.equal(ix.programId.toBase58(), "BPFLoaderUpgradeab1e11111111111111111111111");
    assert.deepEqual([...ix.data], [3, 0, 0, 0]);
    assert.deepEqual(
      ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
      [
        [PROGRAMDATA, false, true], // 0 programdata
        [PROGRAM.toBase58(), false, true], // 1 program
        [BUFFER.toBase58(), false, true], // 2 buffer
        [OWNER, false, true], // 3 spill: the buffer's rent goes back to the approving wallet
        ["SysvarRent111111111111111111111111111111111", false, false], // 4 rent
        ["SysvarC1ock11111111111111111111111111111111", false, false], // 5 clock
        [OWNER, true, false], // 6 authority
      ],
    );
    assert.equal(SYSVAR_RENT.toBase58(), "SysvarRent111111111111111111111111111111111");
    assert.equal(SYSVAR_CLOCK.toBase58(), "SysvarC1ock11111111111111111111111111111111");
  });
  it("the transaction: the authority pays and is the only signer; one instruction; nothing else", () => {
    const bh = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";
    const tx = upgradeTransaction({ program: PROGRAM, buffer: BUFFER, authority: new PublicKey(OWNER), blockhash: bh });
    const m = tx.message;
    assert.equal(m.version, 0);
    assert.equal(m.recentBlockhash, bh);
    assert.equal(m.addressTableLookups.length, 0);
    assert.deepEqual(m.header, { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 3 });
    const keys = m.staticAccountKeys.map((k) => k.toBase58());
    assert.equal(keys[0], OWNER);
    assert.equal(m.compiledInstructions.length, 1);
    const ix = m.compiledInstructions[0]!;
    assert.equal(keys[ix.programIdIndex], UPGRADEABLE_LOADER.toBase58());
    assert.deepEqual([...ix.data], [3, 0, 0, 0]);
    assert.deepEqual(
      ix.accountKeyIndexes.map((i) => keys[i]),
      [PROGRAMDATA, PROGRAM.toBase58(), BUFFER.toBase58(), OWNER, SYSVAR_RENT.toBase58(), SYSVAR_CLOCK.toBase58(), OWNER],
    );
    // writable: authority (signer), programdata, program, buffer; read-only: rent, clock, the loader
    for (const k of [PROGRAMDATA, PROGRAM.toBase58(), BUFFER.toBase58()]) assert.ok(m.isAccountWritable(keys.indexOf(k)), k);
    for (const k of [SYSVAR_RENT.toBase58(), SYSVAR_CLOCK.toBase58(), UPGRADEABLE_LOADER.toBase58()])
      assert.ok(!m.isAccountWritable(keys.indexOf(k)), k);
    assert.equal(keys.length, 7);
    assert.ok(tx.serialize().length < 400);
  });
});

describe("approve-update: reading the loader accounts", () => {
  it("programdata header: slot and authority (the test program on devnet)", () => {
    assert.deepEqual(readProgramData(PD_HEADER), { slot: 530510124n, authority: OWNER });
    const none = Uint8Array.from(PD_HEADER);
    none[12] = 0;
    assert.equal(readProgramData(none)?.authority, null);
    assert.equal(readProgramData(PD_HEADER.subarray(0, 44)), null);
    assert.equal(readProgramData(bufferHeader(OWNER)), null);
  });
  it("program and buffer", () => {
    assert.deepEqual(readProgram(programAcc(PROGRAMDATA)), { programData: PROGRAMDATA });
    assert.equal(readProgram(PD_HEADER), null);
    assert.deepEqual(readBuffer(bufferHeader(OWNER)), { authority: OWNER });
    assert.deepEqual(readBuffer(bufferHeader(null)), { authority: null });
    assert.equal(readBuffer(PD_HEADER), null);
    const bad = bufferHeader(OWNER);
    bad[4] = 7;
    assert.equal(readBuffer(bad), null);
  });
  it("addresses from the link", () => {
    assert.equal(parseAddress(OWNER)?.toBase58(), OWNER);
    for (const v of [undefined, "", "abc", ["x"], OWNER + "1", "0".repeat(44)]) assert.equal(parseAddress(v), null, String(v));
  });
});

describe("approve-update: who can approve, in plain words", () => {
  it("the owner's wallet, everything in order: ready", () => {
    assert.deepEqual(upgradeVerdict(facts()), { kind: "ready", authority: OWNER });
  });
  it("any buffer handed to the authority passes: the SHA-256 is the owner's check, not the verdict", () => {
    // SetAuthority needs only the old authority's signature, so a buffer someone else wrote looks the same here
    assert.equal(upgradeVerdict(facts({ bufferAcc: { header: bufferHeader(OWNER), space: BUFFER_HEADER + 100 } })).kind, "ready");
  });
  it("signed out: connect the authority's wallet", () => {
    assert.deepEqual(upgradeVerdict(facts({ wallet: null })), { kind: "connect", authority: OWNER });
  });
  it("another wallet: says which one is needed", () => {
    assert.deepEqual(upgradeVerdict(facts({ wallet: DEV })), { kind: "wrong_wallet", authority: OWNER, wallet: DEV });
  });
  const blocked = (f: UpgradeFacts): string => {
    const v = upgradeVerdict(f);
    assert.equal(v.kind, "blocked");
    return v.kind === "blocked" ? v.text : "";
  };
  it("the buffer was used (or closed)", () => {
    assert.match(blocked(facts({ bufferAcc: null })), /already used, or its buffer is gone\. Nothing to approve\./);
  });
  it("the buffer belongs to someone else", () => {
    assert.match(blocked(facts({ bufferAcc: { header: bufferHeader(DEV), space: 581 } })), /belongs to ELjC…eHa3, not to the program's authority 4pT6…Yoe4/);
    assert.match(blocked(facts({ bufferAcc: { header: bufferHeader(null), space: 581 } })), /belongs to nobody/);
  });
  it("an empty buffer", () => {
    assert.match(blocked(facts({ bufferAcc: { header: bufferHeader(OWNER), space: BUFFER_HEADER } })), /The buffer is empty/);
  });
  it("too big for the program's room", () => {
    assert.match(blocked(facts({ bufferAcc: { header: bufferHeader(OWNER), space: BUFFER_HEADER + 545 } })), /\(545 bytes\) is bigger than the room this program has \(544 bytes\)/);
  });
  it("no authority, not a program, wrong programdata", () => {
    const none = Uint8Array.from(PD_HEADER);
    none[12] = 0;
    assert.match(blocked(facts({ programDataAcc: { header: none, space: 589 } })), /can't be updated any more/);
    assert.match(blocked(facts({ programAcc: null })), /isn't an updatable program/);
    assert.match(blocked(facts({ programAcc: programAcc(OWNER) })), /isn't where the loader keeps it/);
    assert.match(blocked(facts({ programDataAcc: null })), /can't be read/);
  });
});

describe("approve-update: the wallet sends it (signAndSendTransaction, chain named)", () => {
  const CHAIN = chainOf("devnet");
  const acct = (features: string[]): StdAccount => ({ address: OWNER, chains: ["solana:devnet"], features });
  const SEND = "solana:signAndSendTransaction";
  it("passes the bytes, the account and solana:devnet; returns the signature", async () => {
    const seen: unknown[] = [];
    const sig = new Uint8Array(64).fill(7);
    const a = acct(["solana:signTransaction", SEND]);
    const w = {
      accounts: [a],
      features: {
        [SEND]: {
          signAndSendTransaction: async (...inputs: unknown[]) => {
            seen.push(...inputs);
            return [{ signature: sig }];
          },
        },
      },
    };
    const send = standardSender(w, OWNER, CHAIN);
    assert.ok(send);
    const tx = Uint8Array.from([1, 2, 3]);
    assert.deepEqual(await send(tx), sig);
    assert.deepEqual(seen, [{ account: a, transaction: tx, chain: "solana:devnet", options: { preflightCommitment: "confirmed" } }]);
  });
  it("null when the wallet or the account can't; a refusal keeps the wallet's words", async () => {
    assert.equal(standardSender({ accounts: [acct([SEND])], features: {} }, OWNER, CHAIN), null);
    const f = { [SEND]: { signAndSendTransaction: async () => [] } };
    assert.equal(standardSender({ accounts: [acct(["solana:signTransaction"])], features: f }, OWNER, CHAIN), null);
    assert.equal(standardSender({ accounts: [acct([SEND])], features: f }, DEV, CHAIN), null);
    await assert.rejects(standardSender({ accounts: [acct([SEND])], features: f }, OWNER, CHAIN)!(new Uint8Array(1)), {
      name: "WalletSendTransactionError",
      message: "The wallet returned no signature.",
    });
    const sim = { [SEND]: { signAndSendTransaction: async () => Promise.reject(new Error("Simulation failed: custom program error: 0x1")) } };
    await assert.rejects(standardSender({ accounts: [acct([SEND])], features: sim }, OWNER, CHAIN)!(new Uint8Array(1)), {
      name: "WalletSendTransactionError",
      message: "Simulation failed: custom program error: 0x1",
    });
  });
});

describe("approve-update: unlisted, and only the wallet sends", () => {
  const page = read("src/pages/approve-update/index.tsx");
  it("noindex, not in the sitemap, the nav or the docs", () => {
    assert.match(page, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.doesNotMatch(read("public/sitemap.xml"), /approve-update/);
    for (const f of ["src/components/TopBar.tsx", "src/components/Layout.tsx", "src/docs/content.tsx", "src/components/Docs.tsx"]) {
      let s = "";
      try {
        s = read(f);
      } catch {
        continue;
      }
      assert.doesNotMatch(s, /approve-update/, f);
    }
  });
  it("the page sends through the wallet (never /api/rpc's sendTransaction, never Privy)", () => {
    assert.match(page, /sig = await session\.signAndSend\(tx\);/);
    assert.match(page, /if \(load\.s !== "ok" \|\| load\.chain\.program !== program\.toBase58\(\)\) return;/);
    assert.match(page, /This is not the POW Markets program/);
    assert.doesNotMatch(page, /"sendTransaction"|signTransaction\(|privy/i);
    const root = read("src/client/WalletRoot.tsx");
    assert.match(root, /signAndSend: active !== null && active === direct && sender \?/);
    assert.match(read("src/client/session.tsx"), /signAndSend: null,/);
  });
});
