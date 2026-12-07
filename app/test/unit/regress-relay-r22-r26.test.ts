// Regression, docs/relay.md §13.2 rulings 22 and 26 (app side).
// R22: a relay `400 blockhash_expired` is answered by rebuilding with a fresh blockhash, re-signing and submitting
//      to the relay once more — never a user-paid fallback.
// R26: the app never falls back to a user-paid send when the refusal carries `program_error`; it shows that
//      error's plain text (docs/webapp.md §5.8 texts).
//
// NEW CONTRACT HOOKS (src/lib/send.ts, next to relayFallbackAllowed):
//   export function relayRetryWithFreshBlockhash(answer: RelayAnswer): boolean;   // only 400 + error "blockhash_expired"
//   export function relayRefusalText(answer: RelayAnswer): { name: string | null; text: string } | null;
//     // program_error present → that error's §5.8 text (name = program_error); otherwise null
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

type Send = typeof import("../../src/lib/send.ts");
let sd: Send;
before(async () => {
  sd = await import("../../src/lib/send.ts");
});

const GENERIC = "That didn't go through. Nothing changed.";
const simFailed = (program_error: string) => ({
  status: 400,
  body: { error: "simulation_failed", program_error },
});
const sendRejected = (program_error: string) => ({
  status: 422,
  body: { error: "send_rejected", program_error },
});
const expired = { status: 400, body: { error: "blockhash_expired" } };

describe("R26: no user-paid fallback when the refusal carries program_error", () => {
  for (const pe of ["Paused", "SlippageExceeded", "InvalidState", "QuoteFailed"]) {
    it(`400 simulation_failed / ${pe}`, () => {
      assert.equal(sd.relayFallbackAllowed(simFailed(pe) as never), false);
    });
    it(`422 send_rejected / ${pe}`, () => {
      assert.equal(sd.relayFallbackAllowed(sendRejected(pe) as never), false);
    });
  }
  it("even a 503 or 429 refusal is no fallback if it names a program error", () => {
    assert.equal(
      sd.relayFallbackAllowed({
        status: 503,
        body: { error: "rpc_unavailable", program_error: "Paused" },
      } as never),
      false,
    );
  });
  it("plain refusals without program_error still allow it (no over-correction)", () => {
    assert.equal(
      sd.relayFallbackAllowed({ status: 503, body: { error: "relay_unavailable" } } as never),
      true,
    );
  });
});

describe("R26: relayRefusalText shows the program error's plain words", () => {
  it("Paused", () => {
    assert.deepEqual(sd.relayRefusalText(simFailed("Paused") as never), {
      name: "Paused",
      text: "Betting is paused right now.",
    });
  });
  it("SlippageExceeded", () => {
    assert.deepEqual(sd.relayRefusalText(sendRejected("SlippageExceeded") as never), {
      name: "SlippageExceeded",
      text: "The price moved before your bet went through. Nothing happened; try again.",
    });
  });
  it("InvalidState and DisputeWindowClosed", () => {
    assert.equal(
      sd.relayRefusalText(simFailed("InvalidState") as never)!.text,
      "This market just closed.",
    );
    assert.equal(
      sd.relayRefusalText(simFailed("DisputeWindowClosed") as never)!.text,
      "The challenge window just closed.",
    );
  });
  it("any other program error: generic text, name kept for the small print", () => {
    assert.deepEqual(sd.relayRefusalText(simFailed("QuoteFailed") as never), {
      name: "QuoteFailed",
      text: GENERIC,
    });
  });
  it("no program_error → null (the caller decides)", () => {
    assert.equal(sd.relayRefusalText(expired as never), null);
    assert.equal(
      sd.relayRefusalText({ status: 503, body: { error: "relay_unavailable" } } as never),
      null,
    );
    assert.equal(sd.relayRefusalText({ error: new TypeError("fetch failed") } as never), null);
  });
});

describe("R22: blockhash_expired → rebuild, re-sign, resubmit to the relay; never user-paid", () => {
  it("relayFallbackAllowed is false for blockhash_expired", () => {
    assert.equal(sd.relayFallbackAllowed(expired as never), false);
  });
  it("relayRetryWithFreshBlockhash only for 400 blockhash_expired", () => {
    assert.equal(sd.relayRetryWithFreshBlockhash(expired as never), true);
    for (const a of [
      { status: 200, body: { signature: "5".repeat(88) } },
      { status: 503, body: { error: "relay_unavailable" } },
      { status: 400, body: { error: "simulation_failed", program_error: "Paused" } },
      { status: 400, body: { error: "not_allowed", reason: "ix 1" } },
      { status: 422, body: { error: "send_rejected" } },
      { status: 422, body: { error: "blockhash_expired" } },
      { status: 400, body: "blockhash_expired" },
      { error: new TypeError("fetch failed") },
    ])
      assert.equal(sd.relayRetryWithFreshBlockhash(a as never), false, JSON.stringify(a));
  });
});
