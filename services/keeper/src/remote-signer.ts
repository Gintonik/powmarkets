// The keeper's client of one checker (docs/oracle.md §19.2, §19.3, O31). It speaks protocol v2 over the checker's
// unix socket: observe / sign only. Every reply is verified (id echoed, response MAC over every field but `mac`);
// every signature is verified locally with node:crypto against the Config public key and the exact report bytes
// before it is returned. A report, a signature or the token is never logged, stored or put in an error text.
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { createConnection } from "node:net";
import type { PublicKey } from "@solana/web3.js";
import {
  encodeRequest,
  IPC_MAX_LINE,
  IPC_VERSION,
  macEqual,
  responseMac,
  type IpcOp,
  type SignerLetter,
} from "../../common/src/ipc-envelope.ts";
import type { Logger } from "../../common/src/log.ts";
import { REPORT_LEN } from "./report.ts";
import type { ReportSigner } from "./signers.ts";

export interface RemoteObservation {
  outcome: 0 | 1;
  value_mm: number;
  observed_until: bigint;
  raw_data_hash: Uint8Array;
}
export type ObserveReply =
  | { kind: "observation"; observation: RemoteObservation; chain_s: bigint }
  | { kind: "none"; reason: string }
  | { kind: "error"; error: string; retry_after_s?: number }
  | { kind: "unreachable" };

interface Reply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  check?: string;
  retry_after_s?: number;
}

// Errors the checker sends before it has checked the MAC; they carry mac "" and are only ever used for an alert.
const PRE_MAC_ERRORS = new Set([
  "bad_request",
  "too_large",
  "unsupported_version",
  "unknown_op",
  "wrong_signer",
  "stale",
  "unauthorized",
]);

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const HEX32 = /^[0-9a-f]{64}$/;
const DEC = /^(0|[1-9][0-9]{0,19})$/;

export class RemoteSigner implements ReportSigner {
  readonly publicKey: PublicKey;
  readonly letter: SignerLetter;
  readonly #socketPath: string;
  readonly #token: Uint8Array;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #logger: Logger | undefined;

  constructor(o: {
    letter: SignerLetter;
    socketPath: string;
    token: Uint8Array;
    publicKey: PublicKey;
    timeoutMs?: number;
    now?: () => number;
    logger?: Logger;
  }) {
    this.letter = o.letter;
    this.#socketPath = o.socketPath;
    this.#token = Uint8Array.from(o.token);
    this.publicKey = o.publicKey;
    this.#timeoutMs = o.timeoutMs ?? 10_000;
    this.#now = o.now ?? Date.now;
    this.#logger = o.logger;
  }

  /** One request, one reply line; null = transport failure, timeout, wrong id or wrong MAC. */
  async #call(op: IpcOp, body: Record<string, string>): Promise<Reply | null> {
    const id = randomBytes(16).toString("hex");
    const line = encodeRequest(this.#token, {
      op,
      signer: this.letter,
      id,
      ts: this.#now(),
      body,
    });
    const text = await new Promise<string | null>((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const c = createConnection(this.#socketPath);
      const finish = (v: string | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        c.destroy();
        resolve(v);
      };
      const timer = setTimeout(() => {
        finish(null);
      }, this.#timeoutMs);
      c.on("connect", () => {
        c.write(line);
      });
      c.on("data", (d: Buffer) => {
        size += d.length;
        if (size > IPC_MAX_LINE) {
          finish(null);
          return;
        }
        chunks.push(d);
      });
      c.on("end", () => {
        finish(Buffer.concat(chunks).toString("utf8"));
      });
      c.on("close", () => {
        finish(Buffer.concat(chunks).toString("utf8"));
      });
      c.on("error", () => {
        finish(null);
      });
    });
    if (text === null) return null;
    const nl = text.indexOf("\n");
    if (nl < 0 || nl !== text.length - 1) return null;
    let o: unknown;
    try {
      o = JSON.parse(text.slice(0, nl));
    } catch {
      return null;
    }
    if (typeof o !== "object" || o === null || Array.isArray(o)) return null;
    const r = o as Record<string, unknown>;
    if (r["v"] !== IPC_VERSION || typeof r["ok"] !== "boolean" || typeof r["mac"] !== "string")
      return null;
    const ok = r["ok"];
    const error = r["error"];
    if (r["mac"] === "") {
      // An error before the checker's MAC check (it has no MAC to give). No value flows from it.
      if (ok || typeof error !== "string" || !PRE_MAC_ERRORS.has(error)) return null;
      return { ok: false, error };
    }
    if (r["id"] !== id) return null;
    if (!macEqual(r["mac"], responseMac(this.#token, r))) return null;
    const reply: Reply = { ok };
    if (ok) {
      const res = r["result"];
      if (typeof res !== "object" || res === null || Array.isArray(res)) return null;
      reply.result = res as Record<string, unknown>;
    } else {
      if (typeof error !== "string") return null;
      reply.error = error;
      if (typeof r["check"] === "string") reply.check = r["check"];
      const ra = r["retry_after_s"];
      if (typeof ra === "number" && Number.isSafeInteger(ra) && ra >= 0) reply.retry_after_s = ra;
    }
    return reply;
  }

  async observe(market: PublicKey): Promise<ObserveReply> {
    const r = await this.#call("observe", { market: market.toBase58() });
    if (r === null) return { kind: "unreachable" };
    if (!r.ok) {
      const e: ObserveReply = { kind: "error", error: r.error ?? "unknown" };
      if (r.retry_after_s !== undefined) e.retry_after_s = r.retry_after_s;
      return e;
    }
    const res = r.result ?? {};
    const ob = res["observation"];
    if (ob === null) {
      return {
        kind: "none",
        reason: typeof res["reason"] === "string" ? res["reason"] : "unknown",
      };
    }
    if (typeof ob !== "object" || Array.isArray(ob)) return { kind: "unreachable" };
    const o = ob as Record<string, unknown>;
    const outcome = o["outcome"];
    const mm = o["value_mm"];
    const until = o["observed_until"];
    const hash = o["raw_data_hash"];
    const chain = res["chain_s"];
    if (
      (outcome !== 0 && outcome !== 1) ||
      typeof mm !== "number" ||
      !Number.isInteger(mm) ||
      mm < 0 ||
      mm > 0xffff_ffff ||
      typeof until !== "string" ||
      !DEC.test(until) ||
      typeof hash !== "string" ||
      !HEX32.test(hash) ||
      typeof chain !== "string" ||
      !DEC.test(chain)
    )
      return { kind: "unreachable" };
    return {
      kind: "observation",
      observation: {
        outcome,
        value_mm: mm,
        observed_until: BigInt(until),
        raw_data_hash: Uint8Array.from(Buffer.from(hash, "hex")),
      },
      chain_s: BigInt(chain),
    };
  }

  /** The signature over exactly these 175 bytes, verified here; rejects on a refusal or a bad signature. */
  async sign(report: Uint8Array): Promise<Uint8Array> {
    if (report.length !== REPORT_LEN) throw new Error("remote signer: not a 175-byte report");
    const r = await this.#call("sign", { report: Buffer.from(report).toString("hex") });
    if (r === null) throw new Error(`signer ${this.letter}: unreachable`);
    if (!r.ok) {
      this.#logger?.warn("sign_refused", { signer: this.letter, error: r.error, check: r.check });
      throw new RemoteRefusal(this.letter, r.check ?? r.error ?? "unknown");
    }
    const sig = r.result?.["signature"];
    if (typeof sig !== "string" || !/^[0-9a-f]{128}$/.test(sig))
      throw new Error(`signer ${this.letter}: malformed signature`);
    const bytes = Uint8Array.from(Buffer.from(sig, "hex"));
    const key = createPublicKey({
      key: Buffer.concat([SPKI_ED25519_PREFIX, this.publicKey.toBuffer()]),
      format: "der",
      type: "spki",
    });
    if (!verify(null, report, key, bytes))
      throw new Error(`signer ${this.letter}: signature does not verify`);
    return bytes;
  }
}

/** A signer that named a check it failed (docs/oracle.md §19.1); not a chain error. */
export class RemoteRefusal extends Error {
  readonly letter: SignerLetter;
  readonly check: string;
  constructor(letter: SignerLetter, check: string) {
    super(`signer ${letter} refused: ${check}`);
    this.name = "RemoteRefusal";
    this.letter = letter;
    this.check = check;
  }
}
