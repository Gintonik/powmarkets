// Milestone S: services/common/src/ipc-envelope.ts, the one implementation of the §19.2 envelope (docs/oracle.md
// §19.2), shared by the signer and the keeper. Every expected MAC is computed here with node:crypto from the
// spec's strings; domain separation from reports (§19.1 "What it signs") is checked on bytes.
//
// ASSUMED INTERFACE:
//   export const IPC_VERSION: 2;
//   export function requestMac(token: Uint8Array, op: string, signer: string, id: string, ts: number, arg: string): string;
//   export function responseMac(token: Uint8Array, response: Record<string, unknown>): string; // every field but mac
//   export function macEqual(a: string, b: string): boolean;          // constant time; false on length mismatch
//   export function encodeRequest(token: Uint8Array, r: { op: "observe" | "sign" | "health"; signer: "a" | "b" | "c";
//     id: string; ts: number; body: Record<string, string> }): string; // one JSON line, LF-terminated
//   `arg` = body.market (observe), body.report (sign), "" (health).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";

interface Envelope {
  IPC_VERSION: number;
  requestMac(t: Uint8Array, op: string, s: string, id: string, ts: number, arg: string): string;
  responseMac(t: Uint8Array, response: Record<string, unknown>): string;
  macEqual(a: string, b: string): boolean;
  encodeRequest(
    t: Uint8Array,
    r: { op: string; signer: string; id: string; ts: number; body: Record<string, string> },
  ): string;
}
const env = async (): Promise<Envelope> => {
  const href: string = new URL("../../src/ipc-envelope.ts", import.meta.url).href;
  return (await import(href)) as Envelope;
};

const TOKEN = Buffer.from("0f".repeat(32), "hex");
const ID = "00112233445566778899aabbccddeeff";
const TS = 1796969000123;
const MARKET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const hmac = (k: Uint8Array, s: string): string =>
  createHmac("sha256", k).update(Buffer.from(s, "utf8")).digest("hex");

describe("ipc-envelope: MAC strings (§19.2)", () => {
  it("IPC_VERSION is 2", async () => {
    assert.equal((await env()).IPC_VERSION, 2);
  });
  it("request MAC = HMAC(token, 'POW_ORACLE_IPC_REQ/2' LF op LF signer LF id LF ts LF arg)", async () => {
    const e = await env();
    assert.equal(
      e.requestMac(TOKEN, "observe", "a", ID, TS, MARKET),
      hmac(TOKEN, `POW_ORACLE_IPC_REQ/2\nobserve\na\n${ID}\n${String(TS)}\n${MARKET}`),
    );
    assert.equal(
      e.requestMac(TOKEN, "health", "c", ID, TS, ""),
      hmac(TOKEN, `POW_ORACLE_IPC_REQ/2\nhealth\nc\n${ID}\n${String(TS)}\n`),
    );
    assert.match(e.requestMac(TOKEN, "health", "c", ID, TS, ""), /^[0-9a-f]{64}$/);
  });
  it("response MAC covers every field but mac (§19.7a item 7; ASSUMED encoding: RESP/2 LF compact JSON)", async () => {
    const e = await env();
    const ok = { v: 2, id: ID, ok: true, result: { signature: "5a".repeat(64) } };
    assert.equal(
      e.responseMac(TOKEN, ok),
      hmac(TOKEN, `POW_ORACLE_IPC_RESP/2\n${JSON.stringify(ok)}`),
    );
    const refused = { v: 2, id: ID, ok: false, error: "refused", check: "outcome_lock" };
    assert.notEqual(
      e.responseMac(TOKEN, refused),
      e.responseMac(TOKEN, { ...refused, check: "nonce" }),
    );
    const limited = { v: 2, id: ID, ok: false, error: "rate_limited", retry_after_s: 30 };
    assert.notEqual(
      e.responseMac(TOKEN, limited),
      e.responseMac(TOKEN, { ...limited, retry_after_s: 1 }),
    );
    assert.equal(
      e.responseMac(TOKEN, { ...ok, mac: "ff".repeat(32) }),
      e.responseMac(TOKEN, ok),
      "mac is excluded",
    );
  });
  it("a request MAC is never a valid response MAC (different domain strings)", async () => {
    const e = await env();
    assert.notEqual(
      e.requestMac(TOKEN, "health", "a", ID, TS, ""),
      e.responseMac(TOKEN, { v: 2, id: ID, ok: true, result: {} }),
    );
  });
  it("each signer's token gives a different MAC", async () => {
    const e = await env();
    const other = randomBytes(32);
    assert.notEqual(
      e.requestMac(TOKEN, "observe", "a", ID, TS, MARKET),
      e.requestMac(other, "observe", "a", ID, TS, MARKET),
    );
  });
});

describe("ipc-envelope: encodeRequest and macEqual", () => {
  it("encodeRequest: exactly the 7 keys, v 2, LF-terminated, MAC over the body's arg", async () => {
    const e = await env();
    const line = e.encodeRequest(TOKEN, {
      op: "sign",
      signer: "b",
      id: ID,
      ts: TS,
      body: { report: "ab".repeat(175) },
    });
    assert.ok(line.endsWith("\n") && !line.slice(0, -1).includes("\n"));
    const o = JSON.parse(line) as Record<string, unknown>;
    assert.deepEqual(Object.keys(o).sort(), ["body", "id", "mac", "op", "signer", "ts", "v"]);
    assert.equal(o["v"], 2);
    assert.equal(
      o["mac"],
      hmac(TOKEN, `POW_ORACLE_IPC_REQ/2\nsign\nb\n${ID}\n${String(TS)}\n${"ab".repeat(175)}`),
    );
    assert.ok(!line.includes(TOKEN.toString("hex")), "the token crossed into the request");
    assert.ok(Buffer.byteLength(line) <= 4096);
  });
  it("macEqual: equal → true; one hex digit off, other length, uppercase → false", async () => {
    const e = await env();
    const m = hmac(TOKEN, "x");
    assert.equal(e.macEqual(m, m), true);
    assert.equal(e.macEqual(m, m.slice(0, -1) + (m.endsWith("0") ? "1" : "0")), false);
    assert.equal(e.macEqual(m, m.slice(0, -2)), false);
    assert.equal(e.macEqual(m, ""), false);
    assert.equal(e.macEqual(m, m.toUpperCase()), m === m.toUpperCase());
  });
  it("no envelope line is a 175-byte report (§19.1 domain separation)", async () => {
    const e = await env();
    const line = e.encodeRequest(TOKEN, { op: "health", signer: "a", id: ID, ts: TS, body: {} });
    assert.notEqual(Buffer.byteLength(line), 175);
    assert.ok(!line.startsWith("POW_MARKETS_RPT1"));
  });
});
