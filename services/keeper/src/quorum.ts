// The keeper's observation source in `signers` mode (docs/oracle.md §19.3 round steps 1-3 and 5, §4.4, O19, O31,
// D26): ask every checker for its observation, take the group of exact agreement that reaches Config.threshold,
// and later collect verified signatures from that group only. A signer problem is never a chain error: nothing
// here throws to the keeper's error handling, and nothing about a report or a signature is logged or stored.
import { createHash } from "node:crypto";
import type { PublicKey } from "@solana/web3.js";
import type { Logger } from "../../common/src/log.ts";
import { proposalFor, type Observation } from "./decide.ts";
import type { ObservationMarket, ObservationSource } from "./observation.ts";
import { RemoteRefusal, type ObserveReply, type RemoteSigner } from "./remote-signer.ts";
import type { ReportSigner } from "./signers.ts";

export type AlertFn = (kind: string, subject: string) => void;

export interface QuorumObservation extends Observation {
  outcome: 0 | 1;
  /** The whole agreeing group, in Config order. */
  members: RemoteSigner[];
}

/** Consecutive cycles (get() calls) in which one signer was unreachable before the alert. */
const UNREACHABLE_CYCLES = 5;

const utcDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

export class SignerQuorumObservationSource implements ObservationSource {
  readonly #signers: RemoteSigner[];
  readonly #config: { oracle_signers: PublicKey[]; oracle_signer_count: number; threshold: number };
  readonly #alert: AlertFn;
  readonly #now: () => number;
  readonly #logger: Logger | undefined;
  readonly #failures = new Map<string, number>();
  readonly #alerted = new Set<string>();
  /** Per-cycle mode (§19.7b item 10): set by the first beginCycle(); until then every get() is one cycle. */
  #cycleMode = false;
  readonly #cycle = new Map<string, boolean>(); // letter -> failed in this cycle

  constructor(o: {
    signers: RemoteSigner[];
    config: { oracle_signers: PublicKey[]; oracle_signer_count: number; threshold: number };
    alert: AlertFn;
    now?: () => number;
    logger?: Logger;
  }) {
    this.#signers = o.signers;
    this.#config = o.config;
    this.#alert = o.alert;
    this.#now = o.now ?? Date.now;
    this.#logger = o.logger;
  }

  #raise(kind: string, subject: string): void {
    if (this.#alerted.has(subject)) return;
    this.#alerted.add(subject);
    this.#alert(kind, subject);
  }

  /** Config order (§19.3 step 2); a signer the Config does not list goes last. */
  #configOrder(s: RemoteSigner): number {
    const i = this.#config.oracle_signers
      .slice(0, this.#config.oracle_signer_count)
      .findIndex((k) => k.equals(s.publicKey));
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  }

  /** The keeper calls this once at the start of each cycle: `signer_unreachable` counts cycles, not markets. */
  beginCycle(): void {
    if (this.#cycleMode) this.#commitCycle();
    this.#cycleMode = true;
  }

  #commitCycle(): void {
    const day = utcDate(this.#now());
    for (const [letter, failed] of this.#cycle) this.#note(letter, failed, day);
    this.#cycle.clear();
  }

  #note(letter: string, failed: boolean, day: string): void {
    if (!failed) {
      this.#failures.set(letter, 0);
      return;
    }
    const n = (this.#failures.get(letter) ?? 0) + 1;
    this.#failures.set(letter, n);
    if (n >= UNREACHABLE_CYCLES)
      this.#raise("signer_unreachable", `signer_unreachable:${letter}:${day}`);
  }

  async get(m: ObservationMarket): Promise<QuorumObservation | null> {
    try {
      return await this.#round(m);
    } catch (e) {
      // Never an error for the keeper's chain handling (§19.3 "Retries"): no proposal this cycle.
      this.#logger?.warn("quorum_failed", { error: e instanceof Error ? e.message : "unknown" });
      return null;
    }
  }

  async #round(m: ObservationMarket): Promise<QuorumObservation | null> {
    const replies: [RemoteSigner, ObserveReply][] = await Promise.all(
      this.#signers.map(async (s): Promise<[RemoteSigner, ObserveReply]> => [
        s,
        await s.observe(m.address),
      ]),
    );
    const day = utcDate(this.#now());
    const groups = new Map<string, { members: RemoteSigner[]; obs: Observation; outcome: 0 | 1 }>();
    const hashes: string[] = [];
    for (const [s, r] of replies) {
      // Failures: transport, bad MAC or id, and the gate refusals unauthorized, stale and wrong_signer.
      const failed =
        r.kind === "unreachable" ||
        (r.kind === "error" &&
          (r.error === "unauthorized" || r.error === "stale" || r.error === "wrong_signer"));
      if (this.#cycleMode)
        this.#cycle.set(s.letter, (this.#cycle.get(s.letter) ?? false) || failed);
      else this.#note(s.letter, failed, day);
      if (r.kind === "unreachable") continue;
      if (r.kind === "error" && r.error === "unsupported_version")
        this.#raise("signer_version", `signer_version:${s.letter}:${day}`);
      if (r.kind !== "observation") continue;
      const o = r.observation;
      const key = [o.outcome, o.value_mm, o.observed_until, hex(o.raw_data_hash)].join("|");
      hashes.push(hex(o.raw_data_hash));
      const g = groups.get(key);
      if (g === undefined)
        groups.set(key, {
          members: [s],
          outcome: o.outcome,
          obs: {
            value_mm: o.value_mm,
            observed_until: o.observed_until,
            raw_data_hash: o.raw_data_hash,
          },
        });
      else g.members.push(s);
    }
    let best: { members: RemoteSigner[]; obs: Observation; outcome: 0 | 1 } | null = null;
    for (const g of groups.values())
      if (
        g.members.length >= this.#config.threshold &&
        (best === null || g.members.length > best.members.length)
      )
        best = g;
    if (best === null) {
      if (groups.size >= 2) {
        const set = createHash("sha256")
          .update([...hashes].sort().join(","))
          .digest("hex");
        this.#raise("signer_disagreement", `signer_disagreement:${m.address.toBase58()}:${set}`);
      }
      return null;
    }
    const members = [...best.members].sort((x, y) => this.#configOrder(x) - this.#configOrder(y));
    return { ...best.obs, outcome: best.outcome, members };
  }
}

/**
 * §19.3 step 3: proposalFor must give the same outcome the group reported. null = no proposal; a different
 * outcome is a bug signal (`observation_inconsistent:<market>`), never fixed here.
 */
export function consistentOutcome(
  market: { address: PublicKey; threshold_mm: number; window_start: bigint; window_end: bigint },
  chainNow: bigint,
  obs: { outcome: 0 | 1; value_mm: number; observed_until: bigint; raw_data_hash: Uint8Array },
  alert: AlertFn,
): { outcome: 0 | 1 } | null {
  const p = proposalFor(market, chainNow, obs);
  if (p === null) return null;
  if (p.outcome !== obs.outcome) {
    alert("observation_inconsistent", `observation_inconsistent:${market.address.toBase58()}`);
    return null;
  }
  return p;
}

/**
 * §19.3 step 5: ask only the group's members, in order, until `threshold` verified signatures exist. A refusal,
 * a transport failure or a bad signature is skipped. null = fewer than threshold (nothing is kept).
 */
export async function collectSignatures(
  report: Uint8Array,
  members: readonly ReportSigner[],
  threshold: number,
  onRefused?: (member: ReportSigner, check: string) => void,
): Promise<{ publicKey: PublicKey; signature: Uint8Array }[] | null> {
  const out: { publicKey: PublicKey; signature: Uint8Array }[] = [];
  for (const m of members) {
    if (out.length >= threshold) break;
    try {
      out.push({ publicKey: m.publicKey, signature: await m.sign(report) });
    } catch (e) {
      if (e instanceof RemoteRefusal) onRefused?.(m, e.check);
    }
  }
  return out.length >= threshold ? out.slice(0, threshold) : null;
}
