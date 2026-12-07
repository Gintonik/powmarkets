// docs/services.md §2.5: ONE ed25519 instruction with N = threshold entries. Data: [N u8][0 u8],
// N × 14-byte offset records (all *_instruction_index = 0xFFFF, message_data_size = 175, every
// record pointing at the same message offset), then per signer pubkey(32) ‖ signature(64), then
// the 175-byte message once. Golden-tested; the reference encoder (common/test/helpers/program.ts)
// is itself accepted by the real program on a validator (golden-builder.test.ts).
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Ed25519Program } from "@solana/web3.js";
import { buildEd25519Instruction } from "../../src/ed25519.ts";
import { ED25519_PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { seededKeypair } from "../../../common/test/helpers/keys.ts";
import {
  refEd25519Data,
  signDetached,
  verifyDetached,
} from "../../../common/test/helpers/program.ts";

const message = new Uint8Array(175).map((_, i) => (i * 7 + 3) & 0xff);
const keys = [seededKeypair(1), seededKeypair(2), seededKeypair(3)];
const entries = keys.map((k) => ({ publicKey: k.publicKey, signature: signDetached(message, k) }));

describe("buildEd25519Instruction", () => {
  it("targets the ed25519 precompile with no accounts", () => {
    const ix = buildEd25519Instruction(entries.slice(0, 2), message);
    assert.ok(ix.programId.equals(ED25519_PROGRAM_ID));
    assert.deepEqual(ix.keys, []);
  });

  for (const n of [1, 2, 3]) {
    it(`N = ${n}: equals the SPEC reference layout byte for byte`, () => {
      const ix = buildEd25519Instruction(entries.slice(0, n), message);
      assert.deepEqual(Buffer.from(ix.data), refEd25519Data(entries.slice(0, n), message));
    });
  }

  it("N = 2: exact offsets (header 2, records 28, signers 192, message 175 → 397 bytes)", () => {
    const d = Buffer.from(buildEd25519Instruction(entries.slice(0, 2), message).data);
    assert.equal(d.length, 2 + 2 * 14 + 2 * 96 + 175);
    assert.equal(d[0], 2);
    assert.equal(d[1], 0);
    const rec = (i: number, f: number) => d.readUInt16LE(2 + 14 * i + 2 * f);
    // record fields: sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_size, msg_ix
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6].map((f) => rec(0, f)),
      [62, 0xffff, 30, 0xffff, 222, 175, 0xffff],
    );
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6].map((f) => rec(1, f)),
      [158, 0xffff, 126, 0xffff, 222, 175, 0xffff],
    );
    assert.deepEqual(d.subarray(30, 62), keys[0]!.publicKey.toBuffer());
    assert.deepEqual(d.subarray(62, 126), Buffer.from(entries[0]!.signature));
    assert.deepEqual(d.subarray(126, 158), keys[1]!.publicKey.toBuffer());
    assert.deepEqual(d.subarray(158, 222), Buffer.from(entries[1]!.signature));
    assert.deepEqual(d.subarray(222), Buffer.from(message));
  });

  it("every record's signature verifies over the shared message", () => {
    const d = Buffer.from(buildEd25519Instruction(entries, message).data);
    const n = d[0]!;
    for (let i = 0; i < n; i++) {
      const r = 2 + 14 * i;
      const sigOff = d.readUInt16LE(r);
      const pkOff = d.readUInt16LE(r + 4);
      const msgOff = d.readUInt16LE(r + 8);
      const msgLen = d.readUInt16LE(r + 10);
      const pk = keys[i]!.publicKey;
      assert.deepEqual(d.subarray(pkOff, pkOff + 32), pk.toBuffer());
      assert.ok(
        verifyDetached(d.subarray(sigOff, sigOff + 64), d.subarray(msgOff, msgOff + msgLen), pk),
      );
    }
  });

  it("N = 1 matches web3.js Ed25519Program.createInstructionWithPublicKey exactly", () => {
    const ours = buildEd25519Instruction(entries.slice(0, 1), message);
    const theirs = Ed25519Program.createInstructionWithPublicKey({
      publicKey: keys[0]!.publicKey.toBytes(),
      message,
      signature: entries[0]!.signature,
    });
    assert.deepEqual(Buffer.from(ours.data), Buffer.from(theirs.data));
  });

  describe("rejections", () => {
    // Control: valid input is accepted, so each rejection is a real check.
    beforeEach(() => {
      assert.equal(buildEd25519Instruction(entries.slice(0, 2), message).data.length, 397);
    });
    it("rejects zero entries (inside the group)", () => {
      assert.throws(() => buildEd25519Instruction([], message));
    });
    it("rejects a 174- or 176-byte message", () => {
      assert.throws(() => buildEd25519Instruction(entries.slice(0, 1), new Uint8Array(174)));
      assert.throws(() => buildEd25519Instruction(entries.slice(0, 1), new Uint8Array(176)));
    });
    it("rejects a 63-byte signature", () => {
      assert.throws(() =>
        buildEd25519Instruction(
          [{ publicKey: keys[0]!.publicKey, signature: new Uint8Array(63) }],
          message,
        ),
      );
    });
    it("rejects duplicate signer keys", () => {
      assert.throws(() => buildEd25519Instruction([entries[0]!, entries[0]!], message));
    });
  });
});
