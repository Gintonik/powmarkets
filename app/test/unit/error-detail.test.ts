// A failed action shows its plain words plus a short "Details" line, and logs the raw error (2026-12-03, Solflare
// report). Our own WalletChangedError keeps its own words (it is named like an adapter Wallet...Error).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { errorDetail } from "../../src/lib/error-detail.ts";
import { isWalletError } from "../../src/lib/wallet-errors.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("error detail", () => {
  it("name and message, rpc code, http status and the cause chain", () => {
    assert.equal(errorDetail(new Error("Sign in first")), "Error: Sign in first");
    assert.equal(errorDetail(new TypeError("x is undefined")), "TypeError: x is undefined");
    const rpc = Object.assign(new Error("Blockhash not found"), { name: "RpcError", rpc: { code: -32002 } });
    assert.equal(errorDetail(rpc), "RpcError: Blockhash not found · rpc -32002");
    const api = Object.assign(new Error("bad gateway"), { name: "ApiFail", status: 502 });
    assert.equal(errorDetail(api), "ApiFail: bad gateway · http 502");
    const wrapped = Object.assign(new Error("Unexpected error"), { name: "WalletSignTransactionError", error: new Error("fee payer mismatch") });
    assert.equal(errorDetail(wrapped), "WalletSignTransactionError: Unexpected error · <- Error: fee payer mismatch");
    assert.equal(errorDetail("plain"), "plain");
    assert.equal(errorDetail({ InstructionError: [1, { Custom: 6001 }] }), '{"InstructionError":[1,{"Custom":6001}]}');
    assert.equal(errorDetail(null), "");
  });
  it("our WalletChangedError looks like an adapter error by name, so explainError checks it first", () => {
    const changed = Object.assign(new Error("This wallet changed the transaction; nothing was sent."), { name: "WalletChangedError" });
    assert.equal(isWalletError(changed), true); // the trap
    const c = read("src/client/errors.ts");
    assert.ok(c.indexOf("if (e instanceof WalletChangedError) return") < c.indexOf("if (isWalletError(e))"));
    assert.match(c, /console\.error\("\[pow\] action failed:", e\);/);
    assert.match(c, /return \{ \.\.\.explain\(e\), detail: errorDetail\(e\) \};/);
  });
  it("the trade panel shows the detail behind a Details toggle", () => {
    assert.match(read("src/components/TradePanel.tsx"), /\{err\?\.detail && \(\s*<details className="err-detail">\s*<summary>Details<\/summary>\s*<code>\{err\.detail\}<\/code>/);
  });
});

describe("busy network (several open tabs tripped pow-web's per-IP limit while a bet was placed)", () => {
  it("rpc retries an instant 'busy' once (never a send); busy or rate-limited reads as plain words", () => {
    const a = read("src/client/api.ts");
    assert.match(a, /if \(body\.error\.code === RPC_BUSY && !retried && method !== "sendTransaction"\) \{/);
    const c = read("src/client/errors.ts");
    assert.match(c, /export const BUSY_TEXT = "The network is busy\. Try again in a few seconds\.";/);
    assert.match(c, /e\.rpc\.code === RPC_BUSY \|\| e\.rpc\.code === RPC_RATE_LIMITED/);
  });
  it("no polling from a hidden tab; it catches up when shown", () => {
    const d = read("src/client/data.ts");
    assert.match(d, /if \(hidden\(\)\) return;/);
    assert.match(d, /document\.addEventListener\("visibilitychange", onShow\)/);
  });
});

