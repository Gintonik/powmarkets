// src/lib/errors.ts — docs/webapp.md §5.8: program errors by IDL name in plain words; texts exact.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as X from "../helpers/chain.ts";

type Er = typeof import("../../src/lib/errors.ts");
let er: Er;
before(async () => {
  er = await import("../../src/lib/errors.ts");
});

const coder = X.testCoder();
const GENERIC = "That didn't go through. Nothing changed.";
const code = (name: string) => X.IDL.errors.find((e) => e.name === name)!.code;
// Shape returned by getSignatureStatuses / a confirmed tx's meta.err.
const statusErr = (c: number, ix = 1) => ({ InstructionError: [ix, { Custom: c }] });
// Shape of the JSON-RPC error from sendTransaction preflight via /api/rpc.
const preflightErr = (c: number) => ({
  code: -32002,
  message: `Transaction simulation failed: Error processing Instruction 1: custom program error: 0x${c.toString(16)}`,
  data: { err: statusErr(c), logs: [] },
});

describe("friendlyError", () => {
  const named: [string, string][] = [
    [
      "SlippageExceeded",
      "The price moved before your bet went through. Nothing happened; try again.",
    ],
    ["Paused", "Betting is paused right now."],
    ["InvalidState", "This market just closed."],
    ["DisputeWindowClosed", "The challenge window just closed."],
  ];
  for (const [name, text] of named) {
    it(`${name} (status error shape)`, () =>
      assert.deepEqual(er.friendlyError(statusErr(code(name)), coder), { name, text }));
    it(`${name} (sendTransaction preflight shape)`, () =>
      assert.deepEqual(er.friendlyError(preflightErr(code(name)), coder), { name, text }));
  }
  it("any other program error: generic text, IDL name for the small print", () => {
    assert.deepEqual(er.friendlyError(statusErr(code("QuoteFailed")), coder), {
      name: "QuoteFailed",
      text: GENERIC,
    });
    assert.deepEqual(er.friendlyError(statusErr(code("ZeroAmount"), 0), coder), {
      name: "ZeroAmount",
      text: GENERIC,
    });
  });
  it("non-program errors: generic text, no name", () => {
    assert.deepEqual(er.friendlyError(statusErr(1), coder), { name: null, text: GENERIC }); // SPL Token InsufficientFunds
    assert.deepEqual(er.friendlyError("BlockhashNotFound", coder), { name: null, text: GENERIC });
    assert.deepEqual(er.friendlyError(new Error("fetch failed"), coder), {
      name: null,
      text: GENERIC,
    });
    assert.deepEqual(er.friendlyError(undefined, coder), { name: null, text: GENERIC });
    assert.deepEqual(er.friendlyError({ InstructionError: [0, "InvalidAccountData"] }, coder), {
      name: null,
      text: GENERIC,
    });
  });
});
