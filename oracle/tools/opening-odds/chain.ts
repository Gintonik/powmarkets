// The chain side of `learn` (docs/pricing.md A19, item 6 erratum to §11 / PO1). Read-only: no key, no
// transaction. Loaded by learn.ts with a dynamic import, so no other command reaches these modules.
// Holds every services/common import of the tool: config, idl, cluster, solana, types.
import { loadConfig } from "../../../services/common/src/config.ts";
import { createCoder, loadIdl, type PowCoder } from "../../../services/common/src/idl.ts";
import { assertAllowedCluster } from "../../../services/common/src/cluster.ts";
import { Connection, PublicKey } from "../../../services/common/src/solana.ts";
import { Refused, type ToolIo } from "./args.ts";
import type { ChainMarket, ChainRaw } from "./learn.ts";

/** An RPC failure with a message that carries no URL and no response body. */
export class ChainReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChainReadError";
  }
}

const READ_BATCH = 100;
const CLUSTERS = ["devnet", "mainnet-beta"];

/** `RPC request failed (HTTP 503)` or `(ErrorClass)`: never the body, never the URL. */
function rpcFailure(e: unknown): ChainReadError {
  const text = e instanceof Error ? e.message : "";
  const status = /\b([45]\d\d)\b/.exec(text)?.[1];
  const cls = e instanceof Error ? e.name : "error";
  return new ChainReadError(
    `RPC request failed (${status === undefined ? cls : `HTTP ${status}`})`,
  );
}

export interface Chain {
  cluster: string;
  programId: string;
  assertCluster: NonNullable<ToolIo["assertCluster"]>;
  /** Reads in batches of at most 100; the answer is index-aligned with `addresses`. */
  read: (addresses: string[]) => Promise<(ChainRaw | null)[]>;
  /** The PDA ["market", id u64 LE] under the program. */
  pda: (id: bigint) => string;
  /** The address itself when it is canonical base58 of a public key, else null. */
  address: (v: unknown) => string | null;
  /** The Market account decoded, or null when it is not this program's Market. */
  decode: (acct: ChainRaw) => ChainMarket | null;
}

/** Config, IDL and the two hooks (the ToolIo ones, or the production ones built from RPC_URL). */
export function openChain(io: ToolIo, configPath: string, idlPath: string): Chain {
  let programId: PublicKey;
  let cluster: string;
  let coder: PowCoder;
  try {
    const cfg = loadConfig(configPath);
    programId = cfg.programId;
    cluster = cfg.cluster;
    coder = createCoder(loadIdl(idlPath, programId));
  } catch (e) {
    throw new Refused(e instanceof Error ? e.message : String(e));
  }
  if (!CLUSTERS.includes(cluster))
    throw new Refused(`config cluster ${cluster} is not devnet or mainnet-beta`);
  const rpc = process.env.RPC_URL;
  if (
    (io.assertCluster === undefined || io.readMarkets === undefined) &&
    (rpc === undefined || rpc === "")
  )
    throw new Refused("RPC_URL is not set (learn reads the chain)");
  let conn: Connection | null = null;
  const readMarkets: NonNullable<ToolIo["readMarkets"]> =
    io.readMarkets ??
    (async (addresses) => {
      conn ??= new Connection(rpc as string, "finalized");
      let infos;
      try {
        infos = await conn.getMultipleAccountsInfo(
          addresses.map((a) => new PublicKey(a)),
          "finalized",
        );
      } catch (e) {
        throw rpcFailure(e);
      }
      return infos.map((i) => (i === null ? null : { owner: i.owner.toBase58(), data: i.data }));
    });
  const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
  return {
    cluster,
    programId: programId.toBase58(),
    assertCluster:
      io.assertCluster ??
      (async (configCluster) => {
        await assertAllowedCluster({ rpcUrl: rpc, configCluster });
      }),
    async read(addresses) {
      const all: (ChainRaw | null)[] = [];
      for (let i = 0; i < addresses.length; i += READ_BATCH) {
        const batch = addresses.slice(i, i + READ_BATCH);
        let got;
        try {
          got = await readMarkets(batch);
        } catch (e) {
          // only an error of our own or of the cluster guard carries a message safe to print
          if (e instanceof Error && (e.name === "RefusalError" || e.name === "ChainReadError"))
            throw e;
          throw new ChainReadError(
            `chain reader failed (${e instanceof Error ? e.name : "error"})`,
          );
        }
        if (got.length !== batch.length)
          throw new ChainReadError("the chain reader answered a wrong count");
        all.push(...got);
      }
      return all;
    },
    pda(id) {
      const le = Buffer.alloc(8);
      le.writeBigUInt64LE(id);
      return PublicKey.findProgramAddressSync([Buffer.from("market"), le], programId)[0].toBase58();
    },
    address(v) {
      if (typeof v !== "string") return null;
      try {
        return new PublicKey(v).toBase58() === v ? v : null;
      } catch {
        return null;
      }
    },
    decode(acct) {
      if (acct.owner !== programId.toBase58()) return null;
      try {
        const m = coder.decodeMarket(acct.data);
        return {
          market_id: m.market_id,
          source_id: m.source_id,
          threshold_mm: m.threshold_mm,
          window_start: m.window_start,
          window_end: m.window_end,
          rules_hash: hex(m.rules_hash),
          metric: m.metric,
          status: m.status,
          outcome: m.outcome,
          report_outcome: m.report_outcome,
          report_value_mm: m.report_value_mm,
          report_observed_until: m.report_observed_until,
          report_raw_data_hash: hex(m.report_raw_data_hash),
          disputed: m.disputed_at !== 0n || !m.disputer.equals(PublicKey.default),
        };
      } catch {
        return null;
      }
    },
  };
}
