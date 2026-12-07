// The one implementation of the signer <-> keeper IPC envelope, protocol v2 (docs/oracle.md §19.2 as amended by
// §19.7a items 6-7). Imported by the checker (oracle/src/signer/ipc.ts) and the keeper (remote-signer.ts).
// Only node:crypto; no key material, no I/O. The token is the HMAC key and never crosses the socket.
//
//   request  mac = HMAC-SHA256(token, "POW_ORACLE_IPC_REQ/2"  LF op LF signer LF id LF ts LF arg)
//   response mac = HMAC-SHA256(token, "POW_ORACLE_IPC_RESP/2" LF J), J = compact JSON.stringify of the response
//                  without `mac`, keys in the order sent (v, id, ok, result | error, then retry_after_s / check).
// A request line can never be a 175-byte report (it is JSON, not "POW_MARKETS_RPT1..."), and a MAC string
// cannot be a report either: the two domain strings differ from the report tag.
import { createHmac, timingSafeEqual } from "node:crypto";

export const IPC_VERSION = 2 as const;
export const IPC_REQ_DOMAIN = "POW_ORACLE_IPC_REQ/2";
export const IPC_RESP_DOMAIN = "POW_ORACLE_IPC_RESP/2";
export const IPC_MAX_LINE = 4096;

export type IpcOp = "observe" | "sign" | "health";
export type SignerLetter = "a" | "b" | "c";

const hmacHex = (token: Uint8Array, text: string): string =>
  createHmac("sha256", token).update(Buffer.from(text, "utf8")).digest("hex");

export function requestMac(
  token: Uint8Array,
  op: string,
  signer: string,
  id: string,
  ts: number,
  arg: string,
): string {
  return hmacHex(token, `${IPC_REQ_DOMAIN}\n${op}\n${signer}\n${id}\n${String(ts)}\n${arg}`);
}

/** The MAC over every field of a response except `mac` itself (§19.7a item 7). */
export function responseMac(token: Uint8Array, response: Record<string, unknown>): string {
  const rest = Object.fromEntries(Object.entries(response).filter(([k]) => k !== "mac"));
  return hmacHex(token, `${IPC_RESP_DOMAIN}\n${JSON.stringify(rest)}`);
}

/** Constant-time comparison of two MAC strings; false on a length mismatch. */
export function macEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The argument the request MAC covers: the market address, the report hex, or empty for `health`. */
export function requestArg(op: string, body: Record<string, unknown>): string {
  if (op === "observe") return typeof body["market"] === "string" ? body["market"] : "";
  if (op === "sign") return typeof body["report"] === "string" ? body["report"] : "";
  return "";
}

/** One request line (LF-terminated): exactly the seven keys of §19.2, the MAC over the body's argument. */
export function encodeRequest(
  token: Uint8Array,
  r: { op: IpcOp; signer: SignerLetter; id: string; ts: number; body: Record<string, string> },
): string {
  const mac = requestMac(token, r.op, r.signer, r.id, r.ts, requestArg(r.op, r.body));
  return (
    JSON.stringify({
      v: IPC_VERSION,
      op: r.op,
      signer: r.signer,
      id: r.id,
      ts: r.ts,
      body: r.body,
      mac,
    }) + "\n"
  );
}

/**
 * One response line (LF-terminated). `fields` are the response's fields in wire order (v, id, ok, result|error,
 * ...); the MAC is added last, or "" when `mac` is false (an error before the MAC check).
 */
export function encodeResponse(
  token: Uint8Array,
  fields: Record<string, unknown>,
  withMac = true,
): string {
  const mac = withMac ? responseMac(token, fields) : "";
  return JSON.stringify({ ...fields, mac }) + "\n";
}
