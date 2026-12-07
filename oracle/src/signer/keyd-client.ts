// The checker's client of its key holder (docs/oracle.md §19.1a wire, §19.1 step 13, O26). It sends the exact
// §19.1a lines and verifies every signature it gets back against the configured public key and the exact report
// bytes before anything is used. Transport failure, garbage, an over-long reply or a bad signature all become
// `{ refused: "keyd" }`.
import { createPublicKey, verify } from "node:crypto";
import { createConnection } from "node:net";

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MAX_REPLY = 8192;

export type KeydSignResult = { signature: Uint8Array } | { refused: string };
export interface KeydClient {
  hello(): Promise<{ pubkey_hex: string; state: string; reason: unknown }>;
  sign(r: {
    report: Uint8Array;
    series_text: string;
    window_start_s: bigint;
    chain_s: bigint;
  }): Promise<KeydSignResult>;
}

function exchange(
  path: string,
  line: string,
  timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const c = createConnection(path);
    const finish = (v: Record<string, unknown> | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      c.destroy();
      resolve(v);
    };
    const parse = (): Record<string, unknown> | null => {
      const text = Buffer.concat(chunks).toString("utf8");
      const nl = text.indexOf("\n");
      if (nl < 0) return null;
      try {
        const o: unknown = JSON.parse(text.slice(0, nl));
        return typeof o === "object" && o !== null && !Array.isArray(o)
          ? (o as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    };
    const timer = setTimeout(() => {
      finish(null);
    }, timeoutMs);
    c.on("connect", () => {
      c.write(line);
    });
    c.on("data", (d: Buffer) => {
      size += d.length;
      if (size > MAX_REPLY) finish(null);
      else chunks.push(d);
    });
    c.on("end", () => {
      finish(parse());
    });
    c.on("close", () => {
      finish(parse());
    });
    c.on("error", () => {
      finish(null);
    });
  });
}

export function createKeydClient(o: {
  path: string;
  pubkey: Uint8Array;
  timeoutMs?: number;
}): KeydClient {
  const timeoutMs = o.timeoutMs ?? 5000;
  const key = createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(o.pubkey)]),
    format: "der",
    type: "spki",
  });
  return {
    async hello() {
      const r = await exchange(o.path, JSON.stringify({ op: "hello" }) + "\n", timeoutMs);
      if (r === null || typeof r["pubkey_hex"] !== "string" || typeof r["state"] !== "string")
        throw new Error("keyd: no usable hello");
      return { pubkey_hex: r["pubkey_hex"], state: r["state"], reason: r["reason"] ?? null };
    },
    async sign(r) {
      const line =
        JSON.stringify({
          op: "sign",
          report_hex: Buffer.from(r.report).toString("hex"),
          series_text: r.series_text,
          window_start_s: Number(r.window_start_s),
          chain_s: Number(r.chain_s),
        }) + "\n";
      const reply = await exchange(o.path, line, timeoutMs);
      if (reply === null) return { refused: "keyd" };
      const refused = reply["refused"];
      if (typeof refused === "string" && reply["signature_hex"] === undefined)
        return { refused: /^[a-z_]{1,32}$/.test(refused) ? refused : "keyd" };
      const sig = reply["signature_hex"];
      if (typeof sig !== "string" || !/^[0-9a-f]{128}$/.test(sig)) return { refused: "keyd" };
      const bytes = Uint8Array.from(Buffer.from(sig, "hex"));
      if (!verify(null, r.report, key, bytes)) return { refused: "keyd" };
      return { signature: bytes };
    },
  };
}
