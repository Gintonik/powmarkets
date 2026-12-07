// docs/webapp.md §3.6 (W3): the /api/rpc method allow-list and parameter limits, every allowed method
// passes at its limit and fails one past it; batches refused; the program filter; and (W2)
// redactUpstream. Pure functions only; the HTTP side is in rpc-route.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import {
  RPC_METHODS,
  checkRpcRequest,
  redactUpstream,
  txPassesProgramFilter,
} from "../../src/rpcproxy.ts";
import { PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import {
  USER,
  ataIx,
  cuIx,
  legacyTx,
  messageB64,
  powIx,
  systemIx,
  tokenIx,
  v0Tx,
} from "../helpers/tx.ts";

const PK = Keypair.generate().publicKey.toBase58();
const pks = (n: number) => Array.from({ length: n }, () => Keypair.generate().publicKey.toBase58());
const SIG = bs58.encode(new Uint8Array(64).fill(3));
const sigs = (n: number) =>
  Array.from({ length: n }, (_, i) => bs58.encode(new Uint8Array(64).fill(i + 1)));
const TOKENKEG = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PE9n9i5ga7f1ALT";

function req(method: string, params?: unknown, id: unknown = 1): Record<string, unknown> {
  return params === undefined
    ? { jsonrpc: "2.0", id, method }
    : { jsonrpc: "2.0", id, method, params };
}
function ok(body: unknown, method?: string): void {
  const r = checkRpcRequest(body, PROGRAM_ID);
  if (!r.ok) assert.fail(`expected ok, got ${JSON.stringify(r)}`);
  if (method !== undefined) assert.equal(r.method, method);
}
function refused(body: unknown): void {
  const r = checkRpcRequest(body, PROGRAM_ID);
  assert.equal(r.ok, false, `expected refusal for ${JSON.stringify(body).slice(0, 200)}`);
}
function methodNotAllowed(body: unknown): void {
  const r = checkRpcRequest(body, PROGRAM_ID);
  if (r.ok) assert.fail(`expected refusal for ${JSON.stringify(body).slice(0, 200)}`);
  assert.equal(r.status, 400);
  assert.equal(r.code, -32601);
}

describe("RPC_METHODS is exactly the §3.6 table", () => {
  it("same set", () => {
    assert.deepEqual(
      [...RPC_METHODS].sort(),
      [
        "getAccountInfo",
        "getBalance",
        "getBlockHeight",
        "getFeeForMessage",
        "getGenesisHash",
        "getLatestBlockhash",
        "getMinimumBalanceForRentExemption",
        "getMultipleAccounts",
        "getSignatureStatuses",
        "getSlot",
        "getTokenAccountsByOwner",
        "sendTransaction",
        "simulateTransaction",
      ].sort(),
    );
  });
});

describe("envelope", () => {
  it("batch (array) refused with 400", () => {
    const r = checkRpcRequest([req("getSlot")], PROGRAM_ID);
    if (r.ok) assert.fail("batch accepted");
    assert.equal(r.status, 400);
  });
  it("empty batch refused", () => {
    refused([]);
  });
  it("jsonrpc must be 2.0", () => {
    refused({ jsonrpc: "1.0", id: 1, method: "getSlot" });
  });
  it("id: number and string ≤ 64 chars ok; 65 chars and objects refused", () => {
    ok(req("getSlot", undefined, 7));
    ok(req("getSlot", undefined, "a".repeat(64)));
    refused(req("getSlot", undefined, "a".repeat(65)));
    refused(req("getSlot", undefined, { x: 1 }));
    refused(req("getSlot", undefined, [1]));
  });
  it("non-object bodies refused", () => {
    for (const b of [null, 1, "getSlot", true]) refused(b);
  });
  for (const m of [
    "getProgramAccounts",
    "requestAirdrop",
    "getTransaction",
    "getSignaturesForAddress",
    "getVersion",
    "minimumLedgerSlot",
    "",
    "getslot",
  ]) {
    it(`method ${JSON.stringify(m)} → 400 -32601`, () => {
      methodNotAllowed(req(m, []));
    });
  }
});

describe("getGenesisHash / getSlot / getBlockHeight: none or {commitment}", () => {
  for (const m of ["getGenesisHash", "getSlot", "getBlockHeight"]) {
    it(`${m} without params / with [] / with {commitment}`, () => {
      ok(req(m), m);
      ok(req(m, []), m);
      if (m !== "getGenesisHash") ok(req(m, [{ commitment: "confirmed" }]), m);
    });
    it(`${m} extra positional or config key refused`, () => {
      methodNotAllowed(req(m, ["x"]));
      methodNotAllowed(req(m, [{ commitment: "confirmed", minContextSlot: 1, extra: 1 }]));
    });
  }
});

describe("getLatestBlockhash", () => {
  it("no params, confirmed, finalized ok", () => {
    ok(req("getLatestBlockhash"));
    ok(req("getLatestBlockhash", [{ commitment: "confirmed" }]));
    ok(req("getLatestBlockhash", [{ commitment: "finalized" }]));
  });
  it("processed refused", () => {
    methodNotAllowed(req("getLatestBlockhash", [{ commitment: "processed" }]));
  });
});

describe("getSignatureStatuses ≤ 20 base58 signatures", () => {
  it("20 ok, with searchTransactionHistory bool ok", () => {
    ok(req("getSignatureStatuses", [sigs(20)]));
    ok(req("getSignatureStatuses", [[SIG], { searchTransactionHistory: true }]));
  });
  it("21 refused", () => {
    methodNotAllowed(req("getSignatureStatuses", [sigs(21)]));
  });
  it("non-base58 refused", () => {
    methodNotAllowed(req("getSignatureStatuses", [["0OIl"]]));
  });
  it("searchTransactionHistory not bool refused", () => {
    methodNotAllowed(req("getSignatureStatuses", [[SIG], { searchTransactionHistory: "yes" }]));
  });
  it("not an array refused", () => {
    methodNotAllowed(req("getSignatureStatuses", [SIG]));
  });
});

describe("getBalance one pubkey", () => {
  it("ok with and without {commitment}", () => {
    ok(req("getBalance", [PK]));
    ok(req("getBalance", [PK, { commitment: "confirmed" }]));
  });
  it("bad pubkey / two pubkeys / missing refused", () => {
    methodNotAllowed(req("getBalance", ["notakey"]));
    methodNotAllowed(req("getBalance", [PK, PK]));
    methodNotAllowed(req("getBalance", []));
  });
});

describe("getAccountInfo", () => {
  it("base64 and jsonParsed ok", () => {
    ok(req("getAccountInfo", [PK, { encoding: "base64" }]));
    ok(req("getAccountInfo", [PK, { encoding: "jsonParsed", commitment: "confirmed" }]));
  });
  it("base58 and base64+zstd encodings refused", () => {
    methodNotAllowed(req("getAccountInfo", [PK, { encoding: "base58" }]));
    methodNotAllowed(req("getAccountInfo", [PK, { encoding: "base64+zstd" }]));
  });
  it("dataSlice length 4096 ok, 4097 refused", () => {
    ok(req("getAccountInfo", [PK, { encoding: "base64", dataSlice: { offset: 0, length: 4096 } }]));
    methodNotAllowed(
      req("getAccountInfo", [PK, { encoding: "base64", dataSlice: { offset: 0, length: 4097 } }]),
    );
  });
  it("bad pubkey refused", () => {
    methodNotAllowed(req("getAccountInfo", ["x", { encoding: "base64" }]));
  });
});

describe("getMultipleAccounts ≤ 20", () => {
  it("20 ok", () => {
    ok(req("getMultipleAccounts", [pks(20), { encoding: "base64" }]));
  });
  it("21 refused", () => {
    methodNotAllowed(req("getMultipleAccounts", [pks(21), { encoding: "base64" }]));
  });
  it("one bad key refused", () => {
    methodNotAllowed(req("getMultipleAccounts", [[...pks(2), "bad"], { encoding: "base64" }]));
  });
});

describe("getTokenAccountsByOwner", () => {
  it("{mint} and {programId: Tokenkeg} ok", () => {
    ok(req("getTokenAccountsByOwner", [PK, { mint: PK }, { encoding: "jsonParsed" }]));
    ok(req("getTokenAccountsByOwner", [PK, { programId: TOKENKEG }, { encoding: "base64" }]));
  });
  it("Token-2022 programId refused", () => {
    methodNotAllowed(
      req("getTokenAccountsByOwner", [PK, { programId: TOKEN_2022 }, { encoding: "jsonParsed" }]),
    );
  });
  it("base58 encoding refused", () => {
    methodNotAllowed(req("getTokenAccountsByOwner", [PK, { mint: PK }, { encoding: "base58" }]));
  });
  it("bad owner refused", () => {
    methodNotAllowed(
      req("getTokenAccountsByOwner", ["x", { mint: PK }, { encoding: "jsonParsed" }]),
    );
  });
});

describe("getMinimumBalanceForRentExemption integer 0–10_000", () => {
  it("0 and 10000 ok", () => {
    ok(req("getMinimumBalanceForRentExemption", [0]));
    ok(req("getMinimumBalanceForRentExemption", [10_000]));
  });
  for (const v of [10_001, -1, 1.5, "165"]) {
    it(`${JSON.stringify(v)} refused`, () => {
      methodNotAllowed(req("getMinimumBalanceForRentExemption", [v]));
    });
  }
});

describe("getFeeForMessage base64 ≤ 1232 bytes", () => {
  it("a real message ok", () => {
    ok(req("getFeeForMessage", [messageB64([powIx()])]));
  });
  it("1232 bytes ok, 1233 refused", () => {
    ok(req("getFeeForMessage", [Buffer.alloc(1232, 1).toString("base64")]));
    methodNotAllowed(req("getFeeForMessage", [Buffer.alloc(1233, 1).toString("base64")]));
  });
  it("not base64 refused", () => {
    methodNotAllowed(req("getFeeForMessage", ["!!!"]));
  });
});

for (const m of ["sendTransaction", "simulateTransaction"] as const) {
  describe(`${m} (program filter)`, () => {
    const cfg = { encoding: "base64" };
    it("pow_markets + ATA + Compute Budget, legacy and v0 without lookups → ok", () => {
      const r1 = checkRpcRequest(req(m, [legacyTx([cuIx(), ataIx(), powIx()]), cfg]), PROGRAM_ID);
      if (!r1.ok) assert.fail(`expected ok, got ${JSON.stringify(r1)}`);
      assert.equal(r1.isSend, m === "sendTransaction");
      assert.equal(r1.isSimulate, m === "simulateTransaction");
      ok(req(m, [v0Tx([cuIx(), powIx()]), cfg]));
    });
    it("System transfer top-level refused", () => {
      methodNotAllowed(req(m, [legacyTx([powIx(), systemIx()]), cfg]));
    });
    it("SPL Token transfer top-level refused", () => {
      methodNotAllowed(req(m, [legacyTx([tokenIx()]), cfg]));
    });
    it("12 instructions ok, 13 refused", () => {
      ok(req(m, [legacyTx(Array.from({ length: 12 }, () => powIx())), cfg]));
      methodNotAllowed(req(m, [legacyTx(Array.from({ length: 13 }, () => powIx())), cfg]));
    });
    it("address lookup table refused", () => {
      const x = Keypair.generate().publicKey;
      const ix = new TransactionInstruction({
        programId: PROGRAM_ID,
        keys: [
          { pubkey: USER.publicKey, isSigner: true, isWritable: true },
          { pubkey: x, isSigner: false, isWritable: true },
        ],
        data: Buffer.alloc(8, 1),
      });
      methodNotAllowed(req(m, [v0Tx([ix], [x]), cfg]));
    });
    it("decoded > 1232 bytes refused", () => {
      methodNotAllowed(req(m, [Buffer.alloc(1233, 0).toString("base64"), cfg]));
    });
    it("encoding missing or base58 refused", () => {
      methodNotAllowed(req(m, [legacyTx([powIx()])]));
      methodNotAllowed(req(m, [legacyTx([powIx()]), { encoding: "base58" }]));
    });
    it("garbage base64 refused", () => {
      methodNotAllowed(req(m, [Buffer.from("garbage").toString("base64"), cfg]));
    });
  });
}

describe("sendTransaction options", () => {
  const tx = legacyTx([powIx()]);
  it("skipPreflight false ok, true refused", () => {
    ok(req("sendTransaction", [tx, { encoding: "base64", skipPreflight: false }]));
    methodNotAllowed(req("sendTransaction", [tx, { encoding: "base64", skipPreflight: true }]));
  });
  it("maxRetries 5 ok, 6 refused", () => {
    ok(req("sendTransaction", [tx, { encoding: "base64", maxRetries: 5 }]));
    methodNotAllowed(req("sendTransaction", [tx, { encoding: "base64", maxRetries: 6 }]));
  });
});

describe("txPassesProgramFilter", () => {
  it("allowed programs only", () => {
    assert.equal(txPassesProgramFilter(legacyTx([cuIx(), ataIx(), powIx()]), PROGRAM_ID), true);
    assert.equal(txPassesProgramFilter(legacyTx([systemIx()]), PROGRAM_ID), false);
    assert.equal(txPassesProgramFilter(legacyTx([tokenIx(), powIx()]), PROGRAM_ID), false);
  });
  it("another program id is not pow_markets", () => {
    assert.equal(
      txPassesProgramFilter(legacyTx([powIx()]), new PublicKey(Keypair.generate().publicKey)),
      false,
    );
  });
  it("garbage is false, never throws", () => {
    assert.equal(txPassesProgramFilter("%%%", PROGRAM_ID), false);
    assert.equal(txPassesProgramFilter("", PROGRAM_ID), false);
  });
});

describe("redactUpstream (W2)", () => {
  const url = "https://devnet.helius-rpc.example/?api-key=SECRETKEY123abc";
  it("replaces the key, the host and 'api-key'", () => {
    const out = redactUpstream(
      "error at https://devnet.helius-rpc.example/?api-key=SECRETKEY123abc: key SECRETKEY123abc host devnet.helius-rpc.example api-key bad",
      url,
    );
    assert.ok(!out.includes("SECRETKEY123abc"), out);
    assert.ok(!out.includes("devnet.helius-rpc.example"), out);
    assert.ok(!out.includes("api-key"), out);
    assert.ok(out.includes("[redacted]"), out);
  });
  it("leaves unrelated text alone", () => {
    assert.equal(
      redactUpstream("Transaction simulation failed", url),
      "Transaction simulation failed",
    );
  });
});
