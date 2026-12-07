// excludedWallets(): role wallets plus config.excludedWallets are kept off the lists (§4.5).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import type { PowConfig } from "../../../common/src/config.ts";
import { excludedWallets } from "../../src/indexer/indexer.ts";

const k = () => Keypair.generate().publicKey;

describe("excludedWallets", () => {
  const base: PowConfig = {
    cluster: "devnet",
    programId: k(),
    powusdMint: k(),
    powusdMintAuthority: k(),
    admin: k(),
    oracleSigners: [k(), k(), k()],
    oracleThreshold: 2,
  };

  it("holds the role wallets when no extra list is configured", () => {
    const s = excludedWallets(base);
    assert.equal(s.size, 5);
    assert.ok(s.has(base.admin.toBase58()));
  });

  it("adds every wallet from config.excludedWallets", () => {
    const extra = [k(), k()];
    const s = excludedWallets({ ...base, excludedWallets: extra });
    assert.equal(s.size, 7);
    for (const e of extra) assert.ok(s.has(e.toBase58()));
  });
});
