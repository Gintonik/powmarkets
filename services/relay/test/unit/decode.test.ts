// docs/relay.md §3 step 3 (`decodeSubmitted`): a VersionedTransaction (legacy or v0), serialized
// length ≤ 1232, v0 with no address-table lookups; refusals 400 invalid_transaction with reason
// "decode" or "lookup_tables". §8 "malformed bytes crashing the parser": strict decode, every
// refusal a 400, and a fuzz smoke (10_000 random byte strings, no throw escapes).
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  AddressLookupTableAccount,
  Keypair,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  BLOCKHASH,
  EXTERNAL,
  MA,
  POOL_A,
  PROGRAM_ID,
  RELAY,
  b64,
  flow,
  isRefusal,
  unsigned,
  userSigned,
} from "../helpers/tx.ts";
import * as check from "../../src/check.ts";

function refusedDecode(input: string, reason?: string): void {
  const r = check.decodeSubmitted(input);
  assert.ok(isRefusal(r), `expected a refusal, got a transaction`);
  assert.equal(r.status, 400);
  assert.equal(r.error, "invalid_transaction");
  if (reason !== undefined) assert.equal(r.reason, reason);
}

const buyIxs = () => flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n);

/** A legacy tx padded with one opaque instruction so its serialized length is exactly `len`. */
function txOfLength(len: number): VersionedTransaction {
  let pad = 200; // ≥ 128 so the compact-u16 data length is already 2 bytes
  for (;;) {
    const t = unsigned([
      new TransactionInstruction({ programId: PROGRAM_ID, keys: [], data: Buffer.alloc(pad) }),
    ]);
    const n = t.serialize().length;
    if (n === len) return t;
    if (n > len) throw new Error(`cannot hit ${len} exactly (got ${n})`);
    pad += len - n;
  }
}

describe("step 3: decodes legacy and v0 transactions", () => {
  it("legacy buy decodes to the same message bytes", () => {
    const tx = userSigned(buyIxs(), EXTERNAL);
    const r = check.decodeSubmitted(b64(tx));
    assert.ok(!isRefusal(r));
    assert.ok(r instanceof VersionedTransaction);
    assert.deepEqual(Buffer.from(r.message.serialize()), Buffer.from(tx.message.serialize()));
  });

  it("v0 buy without lookup tables decodes", () => {
    const tx = userSigned(buyIxs(), EXTERNAL, { version: 0 });
    const r = check.decodeSubmitted(b64(tx));
    assert.ok(!isRefusal(r));
    assert.equal(r.message.version, 0);
  });

  it("exactly 1232 bytes decodes; 1233 bytes → invalid_transaction", () => {
    const ok = txOfLength(1232);
    assert.equal(ok.serialize().length, 1232);
    assert.ok(!isRefusal(check.decodeSubmitted(b64(ok))));
    const big = txOfLength(1233);
    assert.equal(big.serialize().length, 1233);
    refusedDecode(b64(big));
  });
});

describe("step 3 refusals", () => {
  it("v0 with an address lookup table → invalid_transaction / lookup_tables", () => {
    const ixs = buyIxs();
    const looked = ixs[ixs.length - 1]!.keys.slice(1, 6).map((k) => k.pubkey);
    const table = new AddressLookupTableAccount({
      key: Keypair.generate().publicKey,
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        addresses: looked,
      },
    });
    const msg = new TransactionMessage({
      payerKey: RELAY.publicKey,
      recentBlockhash: BLOCKHASH,
      instructions: ixs,
    }).compileToV0Message([table]);
    assert.ok(msg.addressTableLookups.length > 0, "precondition: the message uses the table");
    const tx = new VersionedTransaction(msg);
    tx.sign([EXTERNAL]);
    refusedDecode(b64(tx), "lookup_tables");
  });

  it("v0 with a lookup entry that loads no index is still refused (lookup_tables)", () => {
    const tx = userSigned(buyIxs(), EXTERNAL, { version: 0 });
    const m = tx.message as unknown as {
      addressTableLookups: {
        accountKey: unknown;
        writableIndexes: number[];
        readonlyIndexes: number[];
      }[];
    };
    m.addressTableLookups.push({
      accountKey: Keypair.generate().publicKey,
      writableIndexes: [],
      readonlyIndexes: [],
    });
    refusedDecode(b64(new VersionedTransaction(tx.message, tx.signatures)), "lookup_tables");
  });

  it("valid transaction followed by one trailing byte → 400 bad_request (§13 ruling 12)", () => {
    const raw = Buffer.from(userSigned(buyIxs(), EXTERNAL).serialize());
    for (const tail of [[0], [1, 2, 3]]) {
      const r = check.decodeSubmitted(Buffer.concat([raw, Buffer.from(tail)]).toString("base64"));
      assert.ok(isRefusal(r), "trailing bytes must be refused");
      assert.equal(r.status, 400);
      assert.equal(r.error, "bad_request", JSON.stringify(r));
    }
  });

  it("a string that is not base64 → 400 bad_request (§13 ruling 12)", () => {
    for (const s of ["%$#@!", "abc def", "AAAA*AAA"]) {
      const r = check.decodeSubmitted(s);
      assert.ok(isRefusal(r), s);
      assert.equal(r.status, 400);
      assert.equal(r.error, "bad_request", JSON.stringify(r));
    }
  });

  it("truncated transaction → decode", () => {
    const raw = Buffer.from(userSigned(buyIxs(), EXTERNAL).serialize());
    refusedDecode(raw.subarray(0, raw.length - 1).toString("base64"), "decode");
    refusedDecode(raw.subarray(0, 64).toString("base64"), "decode");
  });

  it("unsupported message version (v1 prefix 0x81) → decode", () => {
    const raw = Buffer.from(userSigned(buyIxs(), EXTERNAL, { version: 0 }).serialize());
    // [compact sig count = 2][2 × 64 sig bytes][0x80 = v0 prefix] → 0x81
    assert.equal(raw[1 + 128], 0x80);
    raw[1 + 128] = 0x81;
    refusedDecode(raw.toString("base64"), "decode");
  });

  it("empty and tiny inputs → decode", () => {
    refusedDecode("", "decode");
    refusedDecode(Buffer.from([0]).toString("base64"), "decode");
    refusedDecode(Buffer.from([1, 2, 3]).toString("base64"), "decode");
  });

  it("signature count prefix larger than the bytes present → decode", () => {
    const raw = Buffer.from(userSigned(buyIxs(), EXTERNAL).serialize());
    raw[0] = 0x7f; // claims 127 signatures
    refusedDecode(raw.toString("base64"), "decode");
  });
});

describe("decoder fuzz smoke (§8): no throw escapes, every refusal is a 400", () => {
  it("10_000 random byte strings", () => {
    for (let i = 0; i < 10_000; i++) {
      const len = i % 3 === 0 ? i % 1300 : 1 + (i % 400);
      const s = randomBytes(len).toString("base64");
      let r: unknown;
      assert.doesNotThrow(
        () => {
          r = check.decodeSubmitted(s);
        },
        `input ${i}: ${s.slice(0, 40)}`,
      );
      if (isRefusal(r)) {
        assert.equal(r.status, 400);
        // a random string can be a valid tx plus trailing bytes (bad_request, ruling 12)
        assert.ok(["invalid_transaction", "bad_request"].includes(r.error), r.error);
      } else assert.ok(r instanceof VersionedTransaction);
    }
  });

  it("2_000 single-byte mutations of a valid v0 buy", () => {
    const raw = Buffer.from(userSigned(buyIxs(), EXTERNAL, { version: 0 }).serialize());
    for (let i = 0; i < 2_000; i++) {
      const m = Buffer.from(raw);
      m[i % m.length] = (m[i % m.length]! + 1 + (i % 254)) & 0xff;
      assert.doesNotThrow(() => check.decodeSubmitted(m.toString("base64")));
    }
  });
});
