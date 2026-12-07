import { readFileSync } from "node:fs";
import type { PublicKey } from "@solana/web3.js";
import type { Logger } from "../../common/src/log.ts";
import type { Observation } from "./decide.ts";

export interface ObservationMarket {
  address: PublicKey;
  market_id: bigint;
  source_id: number;
  rules_hash: Uint8Array;
  window_start: bigint;
  window_end: bigint;
  threshold_mm: number;
}

export interface ObservationSource {
  get(m: ObservationMarket): Promise<Observation | null>;
}

export class NoneObservationSource implements ObservationSource {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- interface signature, no data source
  get(_m: ObservationMarket): Promise<Observation | null> {
    return Promise.resolve(null);
  }
}

const HEX32 = /^[0-9a-f]{64}$/;

/** Test data only (localnet): a JSON file keyed by market_id. Re-read on every call. */
export class FixtureObservationSource implements ObservationSource {
  readonly #path: string;
  readonly #logger: Logger;
  constructor(path: string, logger: Logger) {
    this.#path = path;
    this.#logger = logger;
  }

  get(m: ObservationMarket): Promise<Observation | null> {
    let file: Record<string, unknown>;
    try {
      file = JSON.parse(readFileSync(this.#path, "utf8")) as Record<string, unknown>;
    } catch {
      this.#logger.error("fixture_unreadable", { market_id: m.market_id });
      return Promise.resolve(null);
    }
    const e = file[m.market_id.toString()] as Record<string, unknown> | null | undefined;
    if (e === undefined || e === null) return Promise.resolve(null);
    const bad = (reason: string): null => {
      this.#logger.error("fixture_entry_rejected", { market_id: m.market_id, reason });
      return null;
    };
    if (e.source_id !== m.source_id) return Promise.resolve(bad("source_id mismatch"));
    if (
      typeof e.rules_hash !== "string" ||
      !HEX32.test(e.rules_hash) ||
      e.rules_hash !== Buffer.from(m.rules_hash).toString("hex")
    )
      return Promise.resolve(bad("rules_hash mismatch"));
    if (typeof e.raw_data_hash !== "string" || !HEX32.test(e.raw_data_hash))
      return Promise.resolve(bad("raw_data_hash malformed"));
    if (
      typeof e.value_mm !== "number" ||
      !Number.isInteger(e.value_mm) ||
      e.value_mm < 0 ||
      e.value_mm > 0xffff_ffff
    )
      return Promise.resolve(bad("value_mm malformed"));
    if (typeof e.observed_until !== "number" || !Number.isSafeInteger(e.observed_until))
      return Promise.resolve(bad("observed_until malformed"));
    return Promise.resolve({
      value_mm: e.value_mm,
      observed_until: BigInt(e.observed_until),
      raw_data_hash: Uint8Array.from(Buffer.from(e.raw_data_hash, "hex")),
    });
  }
}
