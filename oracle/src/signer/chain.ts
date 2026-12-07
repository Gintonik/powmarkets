// Read-only chain access of the checker and its clock checks (docs/oracle.md §19.1c, O32). Nothing here sends
// a transaction (O34). Chain time is the time for every chain decision; wall time only stamps fetches.
import type { Connection, PublicKey } from "../../../services/common/src/solana.ts";
import { PublicKey as Pk } from "../../../services/common/src/solana.ts";
import type { PowCoder } from "../../../services/common/src/idl.ts";
import type { ConfigAccount, MarketAccount } from "../../../services/common/src/types.ts";

export const REFERENCE_VALID_MS = 900_000; // 15 min
export const SKEW_MAX_S = 300;
export const REGRESSION_MAX_S = 120;

export interface ChainClock {
  /** A fresh Clock read; more than 120 s below the highest seen is `rpc_stale` and changes nothing. */
  record(chainS: number): "ok" | "rpc_stale";
  /** chain_s + (monotonic now - mono at the read) / 1000; null when there is none or it is over 15 min old. */
  estimateS(): number | null;
  /** wall - estimate, in seconds; null when the clock is unknown. */
  skewS(): number | null;
  clockOk(): boolean;
}

export function createChainClock(o: {
  wallNow: () => number; // ms
  monoNow: () => number; // ms, monotonic
}): ChainClock {
  let ref: { chainS: number; mono: number } | null = null;
  let highest: number | null = null;
  const estimateS = (): number | null => {
    if (ref === null) return null;
    const age = o.monoNow() - ref.mono;
    if (age > REFERENCE_VALID_MS) return null;
    return Math.floor(ref.chainS + age / 1000);
  };
  return {
    record(chainS) {
      if (highest !== null && chainS < highest - REGRESSION_MAX_S) return "rpc_stale";
      highest = highest === null ? chainS : Math.max(highest, chainS);
      // The estimate never runs backwards: a read a little behind the estimate leaves the reference as it is.
      const est = estimateS();
      if (est === null || chainS >= est) ref = { chainS, mono: o.monoNow() };
      else ref = { chainS: est, mono: o.monoNow() };
      return "ok";
    },
    estimateS,
    skewS() {
      const e = estimateS();
      return e === null ? null : o.wallNow() / 1000 - e;
    },
    clockOk() {
      const s = this.skewS();
      return s !== null && Math.abs(s) <= SKEW_MAX_S;
    },
  };
}

const CLOCK_SYSVAR = new Pk("SysvarC1ock11111111111111111111111111111111");

export interface MarketRow {
  address: PublicKey;
  account: MarketAccount;
}
export interface ChainReader {
  readClock(): Promise<bigint>;
  readConfig(): Promise<ConfigAccount>;
  readMarket(address: PublicKey): Promise<MarketAccount | null>;
  scanMarkets(): Promise<MarketRow[]>;
}

/** All reads at `confirmed`. */
export function createChainReader(connection: Connection, coder: PowCoder): ChainReader {
  const programId = coder.programId;
  const configPda = Pk.findProgramAddressSync([Buffer.from("config")], programId)[0];
  const marketDisc = Buffer.from(coder.accountDiscriminator("Market"));
  return {
    async readClock() {
      const info = await connection.getAccountInfo(CLOCK_SYSVAR, "confirmed");
      if (info === null || info.data.length < 40) throw new Error("clock sysvar unreadable");
      return Buffer.from(info.data).readBigInt64LE(32);
    },
    async readConfig() {
      const info = await connection.getAccountInfo(configPda, "confirmed");
      if (info === null) throw new Error("the Config account does not exist");
      return coder.decodeConfig(info.data);
    },
    async readMarket(address) {
      const info = await connection.getAccountInfo(address, "confirmed");
      if (info === null || !info.owner.equals(programId)) return null;
      try {
        return coder.decodeMarket(info.data);
      } catch {
        return null;
      }
    },
    async scanMarkets() {
      const accounts = await connection.getProgramAccounts(programId, {
        commitment: "confirmed",
        filters: [{ memcmp: { offset: 0, bytes: base58(marketDisc) } }],
      });
      const out: MarketRow[] = [];
      for (const a of accounts) {
        try {
          out.push({ address: a.pubkey, account: coder.decodeMarket(a.account.data) });
        } catch {
          // not a decodable market: ignored
        }
      }
      return out;
    },
  };
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** base58 of a short byte string (an account discriminator); no dependency. */
function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = (ALPHABET[Number(n % 58n)] as string) + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}
