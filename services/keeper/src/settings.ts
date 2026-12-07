import { homedir } from "node:os";
import { join } from "node:path";
import type { Cluster } from "../../common/src/config.ts";
import { checkLogLevel } from "../../common/src/log.ts";
import { repoRoot } from "../../common/src/paths.ts";
import { RefusalError } from "../../common/src/refusal.ts";

export interface KeeperSettings {
  rpcUrl: string | undefined;
  configPath: string;
  idlPath: string;
  logLevel: string;
  keypairPath: string;
  dbPath: string;
  intervalS: number;
  notifier: "log";
  observationSource: "none" | "fixture" | "signers";
  fixturePath?: string;
  oracleKeypairPaths: string[];
  /** KEEPER_SIGNERS (docs/oracle.md §19.3): index letter -> checker socket; null unless source is signers. */
  signerSockets: SignerPaths | null;
  /** KEEPER_SIGNER_TOKENS: index letter -> IPC token credential file. */
  signerTokenPaths: SignerPaths | null;
  signerTimeoutMs: number;
  cuPriceMicroLamports: number;
}

export type SignerPaths = Partial<Record<"a" | "b" | "c", string>>;

/** "a=/x,b=/y": letters a|b|c, each once, absolute paths. */
function parseLetterMap(name: string, raw: string | undefined): SignerPaths {
  if (raw === undefined)
    throw envError(`${name} is required with KEEPER_OBSERVATION_SOURCE=signers`);
  const out: SignerPaths = {};
  for (const part of raw.split(",")) {
    const m = /^([a-z])=(.+)$/.exec(part.trim());
    if (m === null) throw envError(`${name} must look like a=/path,b=/path,c=/path`);
    const letter = m[1] as string;
    const path = m[2] as string;
    if (letter !== "a" && letter !== "b" && letter !== "c")
      throw envError(`${name}: unknown signer letter (only a, b, c)`);
    if (out[letter] !== undefined) throw envError(`${name}: signer ${letter} is given twice`);
    if (!path.startsWith("/"))
      throw envError(`${name}: the path of signer ${letter} must be absolute`);
    out[letter] = path;
  }
  if (Object.keys(out).length === 0) throw envError(`${name} names no signer`);
  return out;
}

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

function envError(msg: string): RefusalError {
  return new RefusalError("env", msg);
}

export function parseKeeperEnv(env: Record<string, string | undefined>): KeeperSettings {
  const REPO_ROOT = repoRoot();
  const intervalRaw = nonEmpty(env.KEEPER_INTERVAL_S) ?? "120";
  if (!/^[0-9]+$/.test(intervalRaw)) throw envError("KEEPER_INTERVAL_S must be an integer");
  const intervalS = Number(intervalRaw);
  if (intervalS < 15 || intervalS > 3600) throw envError("KEEPER_INTERVAL_S must be 15..3600");

  const notifier = nonEmpty(env.KEEPER_NOTIFIER) ?? "log";
  if (notifier !== "log") throw envError("KEEPER_NOTIFIER must be log");

  const source = nonEmpty(env.KEEPER_OBSERVATION_SOURCE) ?? "none";
  if (source !== "none" && source !== "fixture" && source !== "signers")
    throw envError("KEEPER_OBSERVATION_SOURCE must be none, fixture or signers");
  // §19.2 rate limits: with signers one keeper must never trip the per-market 60 s rule by itself.
  if (source === "signers" && intervalS < 60)
    throw envError("KEEPER_INTERVAL_S must be at least 60 with KEEPER_OBSERVATION_SOURCE=signers");
  const fixturePath = nonEmpty(env.KEEPER_FIXTURE_PATH);
  if (source === "fixture" && fixturePath === undefined)
    throw envError("KEEPER_OBSERVATION_SOURCE=fixture needs KEEPER_FIXTURE_PATH");

  const cuRaw = nonEmpty(env.KEEPER_CU_PRICE_MICROLAMPORTS) ?? "0";
  if (!/^[0-9]+$/.test(cuRaw) || !Number.isSafeInteger(Number(cuRaw)) || Number(cuRaw) > 1_000_000)
    throw envError("KEEPER_CU_PRICE_MICROLAMPORTS must be an integer 0..1000000");

  let signerSockets: SignerPaths | null = null;
  let signerTokenPaths: SignerPaths | null = null;
  let signerTimeoutMs = 10_000;
  if (source === "signers") {
    // O31: the keeper never loads an oracle key in this mode.
    if (nonEmpty(env.KEEPER_ORACLE_KEYPAIRS) !== undefined)
      throw envError("KEEPER_ORACLE_KEYPAIRS must be empty with KEEPER_OBSERVATION_SOURCE=signers");
    signerSockets = parseLetterMap("KEEPER_SIGNERS", nonEmpty(env.KEEPER_SIGNERS));
    signerTokenPaths = parseLetterMap("KEEPER_SIGNER_TOKENS", nonEmpty(env.KEEPER_SIGNER_TOKENS));
    const a = Object.keys(signerSockets).sort().join("");
    const b = Object.keys(signerTokenPaths).sort().join("");
    if (a !== b)
      throw envError("KEEPER_SIGNERS and KEEPER_SIGNER_TOKENS must name the same signers");
    const t = nonEmpty(env.KEEPER_SIGNER_TIMEOUT_MS);
    if (t !== undefined) {
      if (!/^[0-9]{1,5}$/.test(t) || Number(t) < 1000 || Number(t) > 30_000)
        throw envError("KEEPER_SIGNER_TIMEOUT_MS must be an integer 1000..30000");
      signerTimeoutMs = Number(t);
    }
  }

  const oracleKeypairPaths =
    source === "none" || source === "signers"
      ? []
      : (nonEmpty(env.KEEPER_ORACLE_KEYPAIRS) ?? "")
          .split(",")
          .map((p) => p.trim())
          .filter((p) => p !== "");

  const out: KeeperSettings = {
    rpcUrl: nonEmpty(env.KEEPER_RPC_URL) ?? env.RPC_URL,
    configPath: nonEmpty(env.POW_CONFIG) ?? join(REPO_ROOT, "config/devnet.json"),
    idlPath: nonEmpty(env.POW_IDL) ?? join(REPO_ROOT, "target/idl/pow_markets.json"),
    logLevel: checkLogLevel(env.LOG_LEVEL),
    keypairPath: nonEmpty(env.KEEPER_KEYPAIR) ?? join(REPO_ROOT, "keys/keeper.json"),
    dbPath: nonEmpty(env.KEEPER_DB) ?? join(homedir(), ".local/state/pow-markets/keeper.sqlite"),
    intervalS,
    notifier,
    observationSource: source,
    oracleKeypairPaths,
    signerSockets,
    signerTokenPaths,
    signerTimeoutMs,
    cuPriceMicroLamports: Number(cuRaw),
  };
  if (fixturePath !== undefined) out.fixturePath = fixturePath;
  return out;
}

/** S6: the fixture source never runs on devnet. */
export function assertObservationSourceAllowed(
  source: "none" | "fixture" | "signers",
  cluster: Cluster,
): void {
  if (source === "fixture" && cluster === "devnet")
    throw envError("the fixture observation source is refused on devnet");
}

/** intervalS seconds plus 0-10% jitter, in ms. */
export function cycleDelayMs(intervalS: number, random: () => number = Math.random): number {
  return intervalS * 1000 * (1 + 0.1 * random());
}
