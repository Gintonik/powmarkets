// Regression, docs/webapp.md §13 ruling 1 (uncertain sends, §5.8). Once a transaction has a signature, any
// error other than a decoded on-chain `err` (RPC 429/502/503, timeout, a poll failure) never reads "Nothing
// changed": the app keeps polling until lastValidBlockHeight and then says "We couldn't confirm it yet. Check
// My bets before trying again." The relay fallback to a user-paid send happens only on the relay's own submit
// answer saying it was not sent (a refusal code), never after a signature exists.
//
// NEW CONTRACT HOOK (src/client/chain.ts runTx/waitConfirmed are browser-only; this is their pure core):
//   src/lib/send.ts
//   export const UNCONFIRMED_TEXT: "We couldn't confirm it yet. Check My bets before trying again.";
//   export type StatusPoll = "pending" | "confirmed" | { err: unknown };   // one getSignatureStatuses answer
//   export function pollUntilKnown(deps: { getStatus(): Promise<StatusPoll>; getBlockHeight(): Promise<number>;
//     sleep(ms: number): Promise<void> }, lastValidBlockHeight: number):
//     Promise<{ kind: "confirmed" } | { kind: "failed"; err: unknown } | { kind: "unknown" }>;
//     // getStatus / getBlockHeight may throw (429, 502, 503, timeout): keep polling; "unknown" only once a
//     // block height > lastValidBlockHeight has been read.
//   export function sendErrorText(err: unknown, signed: boolean, coder: PowCoder): { name: string | null; text: string };
//   export type RelayAnswer = { status: number; body: unknown } | { error: unknown };  // HTTP answer or network failure
//   export function relayFallbackAllowed(answer: RelayAnswer): boolean;
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as X from "../helpers/chain.ts";

type Send = typeof import("../../src/lib/send.ts");
let sd: Send;
before(async () => {
  sd = await import("../../src/lib/send.ts");
});

const coder = X.testCoder();
const UNCONFIRMED = "We couldn't confirm it yet. Check My bets before trying again.";
const NOTHING = /Nothing changed|Nothing happened/;
const httpErr = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const rpc429 = { code: -32029, message: "rate limited" };
const timeout = Object.assign(new Error("The operation was aborted due to timeout"), {
  name: "TimeoutError",
});
const slippage = { InstructionError: [1, { Custom: 6005 }] };

/** Scripted deps: each call takes the next item; an Error/object item with `throw` is thrown. */
function script(statuses: unknown[], heights: unknown[]) {
  const calls = { status: 0, height: 0, sleep: 0 };
  const take = (xs: unknown[], i: number) => {
    const v = xs[Math.min(i, xs.length - 1)];
    if (v instanceof Error || (v && typeof v === "object" && "throw" in (v as object))) throw v;
    return v;
  };
  return {
    calls,
    deps: {
      getStatus: async () => take(statuses, calls.status++) as never,
      getBlockHeight: async () => take(heights, calls.height++) as number,
      sleep: async () => {
        calls.sleep++;
      },
    },
  };
}
const thrown = (e: unknown) => ({ throw: true, e });

describe("R1: the confirmation copy", () => {
  it("UNCONFIRMED_TEXT is exactly the ruling's sentence", () => {
    assert.equal(sd.UNCONFIRMED_TEXT, UNCONFIRMED);
  });
});

describe("R1: pollUntilKnown keeps polling through RPC failures", () => {
  it("429 / 502 / 503 / timeout on getSignatureStatuses, then confirmed → confirmed", async () => {
    const s = script(
      [httpErr(429), httpErr(502), httpErr(503), timeout, "pending", "confirmed"],
      [100],
    );
    assert.deepEqual(await sd.pollUntilKnown(s.deps, 1_000), { kind: "confirmed" });
    assert.equal(s.calls.status, 6, "every failure was followed by another poll");
  });
  it("an on-chain err is the only 'failed'", async () => {
    const s = script([httpErr(502), { err: slippage }], [100]);
    const r = await sd.pollUntilKnown(s.deps, 1_000);
    assert.equal(r.kind, "failed");
    assert.deepEqual((r as { err: unknown }).err, slippage);
  });
  it("status polls keep failing until the blockhash expires → unknown (never throws, never failed)", async () => {
    const s = script([httpErr(503)], [990, 995, 1_000, 1_001]);
    const r = await sd.pollUntilKnown(s.deps, 1_000);
    assert.deepEqual(r, { kind: "unknown" });
    assert.ok(s.calls.status >= 3, `kept polling (${s.calls.status} polls)`);
  });
  it("a failing getBlockHeight is not an expiry: keeps polling until a real height > lastValidBlockHeight", async () => {
    const s = script(["pending"], [thrown(httpErr(429)), timeout, httpErr(502), 1_001]);
    assert.deepEqual(await sd.pollUntilKnown(s.deps, 1_000), { kind: "unknown" });
    assert.ok(s.calls.height >= 4);
  });
  it("a JSON-RPC rate-limit envelope thrown by the proxy is also just a retry", async () => {
    const s = script([Object.assign(new Error("rate limited"), rpc429), "confirmed"], [10]);
    assert.deepEqual(await sd.pollUntilKnown(s.deps, 1_000), { kind: "confirmed" });
  });
  it("pending at height == lastValidBlockHeight is still in time; only > ends it", async () => {
    const s = script(["pending", "pending", "confirmed"], [1_000, 1_000, 1_000]);
    assert.deepEqual(await sd.pollUntilKnown(s.deps, 1_000), { kind: "confirmed" });
  });
  it("sleeps between polls (no hot loop)", async () => {
    const s = script(["pending", "pending", "pending", "confirmed"], [1]);
    await sd.pollUntilKnown(s.deps, 1_000);
    assert.ok(s.calls.sleep >= 3);
  });
});

describe("R1: sendErrorText — after a signature exists, only an on-chain err may say 'nothing changed'", () => {
  const offChain: [string, unknown][] = [
    ["HTTP 429", httpErr(429)],
    ["HTTP 502", httpErr(502)],
    ["HTTP 503", httpErr(503)],
    ["timeout", timeout],
    ["JSON-RPC rate limit", rpc429],
    ["network", new TypeError("fetch failed")],
    ["blockhash expired without a status", new Error("TxExpired")],
  ];
  for (const [name, e] of offChain) {
    it(`signed + ${name} → the couldn't-confirm text`, () => {
      const r = sd.sendErrorText(e, true, coder);
      assert.equal(r.text, UNCONFIRMED);
      assert.ok(!NOTHING.test(r.text));
    });
  }
  it("signed + a decoded on-chain err → the program's plain words", () => {
    assert.deepEqual(sd.sendErrorText(slippage, true, coder), {
      name: "SlippageExceeded",
      text: "The price moved before your bet went through. Nothing happened; try again.",
    });
  });
  it("not signed yet (e.g. preflight or wallet refusal) → the usual friendly text", () => {
    assert.equal(
      sd.sendErrorText(httpErr(502), false, coder).text,
      "That didn't go through. Nothing changed.",
    );
  });
});

describe("R1: relay fallback only on the relay's own 'not sent' refusal", () => {
  it("a relay refusal (503 / 429 with an error code) allows the user-paid fallback", () => {
    assert.equal(
      sd.relayFallbackAllowed({ status: 503, body: { error: "relay_unavailable" } }),
      true,
    );
    assert.equal(
      sd.relayFallbackAllowed({ status: 429, body: { error: "too_many_requests" } }),
      true,
    );
  });
  it("never when the relay sent it (200 with a signature)", () => {
    assert.equal(
      sd.relayFallbackAllowed({ status: 200, body: { signature: "5".repeat(88) } }),
      false,
    );
  });
  it("never when the answer is unknown: network error, timeout, 500, 502, 504, non-JSON, 200 without signature", () => {
    for (const a of [
      { error: new TypeError("fetch failed") },
      { error: timeout },
      { status: 500, body: { error: "internal" } },
      { status: 502, body: "<html>Bad gateway</html>" },
      { status: 504, body: null },
      { status: 503, body: "Service Unavailable" },
      { status: 200, body: {} },
    ])
      assert.equal(
        sd.relayFallbackAllowed(a as never),
        false,
        JSON.stringify(a, (_k, v) => (v instanceof Error ? v.message : v)),
      );
  });
});
