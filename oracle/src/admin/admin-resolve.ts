// `admin-resolve` (docs/oracle.md §18.8b, devnet/localnet, the project lead's ruling on a dispute): the admin rules
// YES, NO or VOID on a `Disputed` market with the program's `admin_resolve` (programs/pow_markets/src/
// instructions/admin_resolve.rs). Run by the operator only. Order: flags, config, cluster guard (no key
// file before it), admin key, chain; nothing is sent without the typed yes. The bond goes to the treasury
// when the ruling equals the proposal (the dispute is rejected), else back to the disputer.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { loadConfig, type PowConfig } from "../../../services/common/src/config.ts";
import { assertAllowedCluster } from "../../../services/common/src/cluster.ts";
import { createCoder, loadIdl, type PowCoder } from "../../../services/common/src/idl.ts";
import { loadKeypairFile } from "../../../services/common/src/keys.ts";
import { assertDistinctFromRoles } from "../../../services/common/src/roles.ts";
import type { MarketAccount, OutcomeName } from "../../../services/common/src/types.ts";
import { loadSources } from "../sources.ts";
import {
  AdminRefusal,
  AdminTxError,
  adminUsdcAta,
  cliMain,
  createAdminChain,
  describeIxs,
  formatPowusd,
  instantToLocal,
  LocalRecordError,
  lockPathFor,
  priorityIxs,
  pendingTxIsDead,
  readRecordFile,
  rpcHost,
  sendFailureIsDefinite,
  utcStamp,
  writeJsonAtomic,
  type AdminChain,
  type AdminIo,
} from "./shared.ts";
import { PublicKey, TOKEN_PROGRAM_ID, TransactionInstruction, type Keypair } from "./solana.ts";

const RULING_TIMEOUT_S = 604_800n;
const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;
const MIN_ADMIN_LAMPORTS = 10_000_000n; // 0.01 SOL

export type RulingOutcome = "yes" | "no" | "void";

export interface AdminResolveArgs {
  config: string;
  idl: string;
  recordsDir: string;
  sources: string;
  cuPrice: number;
  dryRun: boolean;
  yes: boolean;
  market: string;
  outcome: RulingOutcome;
  reason: string;
  evidence: string[];
  adminKey: string;
}

const flagRefusal = (m: string): AdminRefusal => new AdminRefusal("flags", m);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

export function parseAdminResolveArgs(
  argv: readonly string[],
  io: { isTTY: boolean },
): AdminResolveArgs {
  const single = [
    "--config",
    "--idl",
    "--records-dir",
    "--sources",
    "--cu-price",
    "--market",
    "--outcome",
    "--reason",
    "--admin-key",
  ];
  const got = new Map<string, string>();
  const evidence: string[] = [];
  let dryRun = false;
  let yes = false;
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i] ?? "";
    if (name === "--dry-run" || name === "--yes") {
      if (name === "--dry-run" ? dryRun : yes) throw flagRefusal(`${name} was given twice`);
      if (name === "--dry-run") dryRun = true;
      else yes = true;
      continue;
    }
    if (name !== "--evidence" && !single.includes(name)) {
      throw flagRefusal(
        name.startsWith("--")
          ? `unknown flag ${name}`
          : `unexpected argument ${JSON.stringify(name)}`,
      );
    }
    const value = argv[i + 1];
    if (value === undefined) throw flagRefusal(`${name} needs a value`);
    i += 1;
    if (name === "--evidence") evidence.push(value);
    else if (got.has(name)) throw flagRefusal(`${name} was given twice`);
    else got.set(name, value);
  }
  const one = (n: string): string => {
    const v = got.get(n);
    if (v === undefined) throw flagRefusal(`missing required flag ${n}`);
    return v;
  };
  if (dryRun && yes) throw flagRefusal("--yes together with --dry-run is not allowed");
  if (!dryRun && !yes && !io.isTTY)
    throw flagRefusal("no terminal: a send needs the typed yes (or --yes where allowed)");
  const outcome = one("--outcome");
  if (outcome !== "yes" && outcome !== "no" && outcome !== "void")
    throw flagRefusal("--outcome must be yes, no or void");
  const reason = one("--reason");
  if (
    Array.from(reason).length < 1 ||
    Array.from(reason).length > 300 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason)
  )
    throw flagRefusal("--reason must be 1-300 characters with no control or format characters");
  const market = one("--market");
  try {
    new PublicKey(market);
  } catch {
    throw flagRefusal("--market is not a valid address");
  }
  let cuPrice = 0;
  const cu = got.get("--cu-price");
  if (cu !== undefined) {
    if (!/^\d+$/.test(cu) || Number(cu) > 1_000_000)
      throw flagRefusal("--cu-price must be 0..1000000");
    cuPrice = Number(cu);
  }
  return {
    config: one("--config"),
    idl: one("--idl"),
    recordsDir: one("--records-dir"),
    sources: got.get("--sources") ?? "oracle/sources.yaml",
    cuPrice,
    dryRun,
    yes,
    market,
    outcome,
    reason,
    evidence,
    adminKey: one("--admin-key"),
  };
}

const NAME: Record<RulingOutcome, OutcomeName> = { yes: "Yes", no: "No", void: "Void" };

/** The `admin_resolve(outcome)` instruction: accounts as in the IDL. */
export function buildAdminResolveIxs(
  coder: PowCoder,
  a: {
    admin: PublicKey;
    usdcMint: PublicKey;
    market: PublicKey;
    disputer: PublicKey;
    outcome: RulingOutcome;
  },
): TransactionInstruction[] {
  const programId = coder.programId;
  const pda = (seeds: Uint8Array[]): PublicKey =>
    PublicKey.findProgramAddressSync(seeds, programId)[0];
  const ascii = (s: string): Uint8Array => Buffer.from(s, "ascii");
  const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({
    pubkey,
    isSigner,
    isWritable,
  });
  const variant = { yes: { Yes: {} }, no: { No: {} }, void: { Void: {} } }[a.outcome];
  return [
    new TransactionInstruction({
      programId,
      keys: [
        meta(a.admin, true, false),
        meta(pda([ascii("config")]), false, false),
        meta(a.market, false, true),
        meta(pda([ascii("bond"), a.market.toBytes()]), false, true),
        meta(pda([ascii("fees")]), false, true),
        meta(adminUsdcAta(a.disputer, a.usdcMint), false, true),
        meta(TOKEN_PROGRAM_ID, false, false),
      ],
      data: Buffer.from(coder.encodeInstruction("admin_resolve", { outcome: variant })),
    }),
  ];
}

/** What the program does with the bond for this ruling (admin_resolve.rs). */
export function bondFate(m: MarketAccount, outcome: RulingOutcome): "treasury" | "disputer" {
  return m.report_outcome === NAME[outcome] ? "treasury" : "disputer";
}

function consequence(outcome: RulingOutcome): string {
  if (outcome === "void")
    return "VOID: each YES share and each NO share pays 50 cents (0.5 powUSD)";
  return `${outcome.toUpperCase()}: each ${outcome.toUpperCase()} share pays $1 (1 powUSD), the other side pays 0`;
}

interface EvidenceFile {
  path: string;
  sha256: string;
  bytes: number;
}

function readEvidence(paths: string[]): EvidenceFile[] | string {
  const out: EvidenceFile[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    let data: Buffer;
    try {
      const st = statSync(p);
      if (!st.isFile()) return `evidence ${p} is not a regular file`;
      if (st.size > MAX_EVIDENCE_BYTES) return `evidence ${p} is larger than 20 MiB`;
      data = readFileSync(p);
    } catch {
      return `evidence ${p} is missing or unreadable`;
    }
    let real = p;
    try {
      real = realpathSync(p);
    } catch {
      // read above succeeded: keep p
    }
    if (real.split(sep).includes("keys")) return `evidence ${p} is under a keys directory`;
    try {
      const j: unknown = JSON.parse(data.toString("utf8"));
      if (Array.isArray(j) && j.length === 64 && j.every((n) => Number.isInteger(n)))
        return `evidence ${p} looks like a key file; never archive key material`;
    } catch {
      // not JSON: fine
    }
    const sha = createHash("sha256").update(data).digest("hex");
    if (seen.has(sha)) return `evidence ${p} has the same content as another evidence file`;
    seen.add(sha);
    out.push({ path: p, sha256: sha, bytes: data.length });
  }
  return out;
}

/** Runs the tool; resolves to the exit code (0 done or dry run, 1 cancelled or failed, 2 refused). */
export async function runAdminResolve(io: AdminIo): Promise<0 | 1 | 2> {
  const out = (l: string): void => {
    io.stdout(l);
  };
  const refuseLine = (m: string): 2 => {
    io.stderr(m.startsWith("refused: ") ? m : `refused: ${m}`);
    return 2;
  };
  let args: AdminResolveArgs;
  try {
    args = parseAdminResolveArgs(io.argv, io.prompt);
  } catch (e) {
    if (e instanceof AdminRefusal) return refuseLine(e.message);
    throw e;
  }

  // 1: config, then the cluster guard (before any key file)
  let config: PowConfig;
  try {
    config = loadConfig(args.config);
    if (config.cluster === "devnet" && args.yes)
      return refuseLine("--yes is not allowed on devnet; type yes at the prompt");
    await assertAllowedCluster({
      rpcUrl: io.env.RPC_URL,
      configCluster: config.cluster,
      ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
    });
  } catch (e) {
    return refuseLine(message(e));
  }
  const rpcUrl = io.env.RPC_URL ?? "";
  out(`cluster: ${config.cluster} (RPC host ${rpcHost(rpcUrl)})`);

  // the admin key: config.admin, distinct from every other role
  let admin: Keypair;
  try {
    admin = loadKeypairFile(args.adminKey);
    assertDistinctFromRoles("admin", admin.publicKey, [
      ["the powUSD mint authority", config.powusdMintAuthority],
      ["the faucet wallet", config.faucetWallet],
      ["the keeper", config.keeper],
      ...config.oracleSigners.map((k, n): [string, PublicKey] => [
        `oracle signer ${(n + 1).toString()}`,
        k,
      ]),
    ]);
  } catch (e) {
    return refuseLine(message(e));
  }
  if (!admin.publicKey.equals(config.admin)) return refuseLine("the admin key is not config.admin");

  let coder: PowCoder;
  try {
    coder = createCoder(loadIdl(args.idl, config.programId));
  } catch (e) {
    return refuseLine(message(e));
  }
  const evidence = readEvidence(args.evidence);
  if (typeof evidence === "string") return refuseLine(evidence);

  // chain reads
  const chain: AdminChain = (io.chain ?? createAdminChain)(rpcUrl, coder);
  const marketAddress = new PublicKey(args.market);
  let now: bigint;
  let m: MarketAccount | null;
  let lamports: bigint;
  try {
    if (!(await chain.programExecutable()))
      return refuseLine("the program account is not executable");
    now = await chain.clock();
    await chain.config();
    m = await chain.market(marketAddress);
    lamports = await chain.lamports(admin.publicKey);
  } catch (e) {
    io.stderr(`error: could not read the chain: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }

  // 2: the market must be Disputed and within the ruling deadline
  if (m === null) return refuseLine(`no Market account at ${marketAddress.toBase58()}`);
  if (m.status !== "Disputed") return refuseLine(`market is ${m.status}, not disputed`);
  if (now > m.disputed_at + RULING_TIMEOUT_S)
    return refuseLine(
      "the ruling deadline has passed; only void_stale_dispute works (the keeper does it)",
    );
  const chosen = args.outcome;
  if (chosen === "no" && now < m.window_end)
    return refuseLine("NO is only allowed once the market window has ended");
  if (lamports < MIN_ADMIN_LAMPORTS) return refuseLine("the admin holds less than 0.01 SOL");
  const recordPath = join(args.recordsDir, "rulings", `${m.market_id.toString()}.json`);
  let previous: Record<string, unknown> | null;
  try {
    previous = readRecordFile(recordPath);
  } catch (e) {
    if (e instanceof LocalRecordError) return refuseLine(e.message);
    throw e;
  }
  if (previous !== null && previous["state"] === "pending") {
    if (await pendingTxIsDead(chain, previous)) {
      // its blockhash expired and the signature never landed: it can never land, a rerun may go ahead
      writeJsonAtomic(recordPath, {
        ...previous,
        state: "failed",
        reason: "the blockhash expired and the signature is not on chain",
        at: new Date(io.wallNowMs?.() ?? Date.now()).toISOString(),
      });
    } else
      return refuseLine(
        `an earlier ruling transaction is pending (${typeof previous["tx"] === "string" ? previous["tx"] : "unknown"}); check the chain and the market before anything else`,
      );
  }
  // the market's source gives the local time zone of the summary: no source, no ruling
  let sourceTz: string;
  try {
    const entry = loadSources(args.sources, lockPathFor(args.sources)).get(m.source_id);
    if (entry === undefined)
      return refuseLine(`source ${m.source_id.toString()} not in sources.yaml`);
    sourceTz = entry.tz;
  } catch (e) {
    return refuseLine(message(e));
  }
  let disputerUsdc: bigint | null;
  try {
    disputerUsdc = await chain.tokenBalance(adminUsdcAta(m.disputer, config.powusdMint));
  } catch (e) {
    io.stderr(`error: could not read the chain: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }
  if (disputerUsdc === null)
    return refuseLine("the disputer has no powUSD token account (the program needs it)");

  // 3: print
  const tz = sourceTz;
  const fate = bondFate(m, chosen);
  out(`market ${m.market_id.toString()} (${m.resort}) at ${marketAddress.toBase58()}`);
  out(`proposed outcome: ${m.report_outcome ?? "none"}; value_mm: ${m.report_value_mm.toString()}`);
  out(
    `observed_until: ${utcStamp(m.report_observed_until)} UTC (${instantToLocal(m.report_observed_until, tz)} ${tz})`,
  );
  out(`raw_data_hash: ${hex(m.report_raw_data_hash)}`);
  out(
    `disputer: ${m.disputer.toBase58()}; bond: ${formatPowusd(m.dispute_bond)} powUSD (${m.dispute_bond.toString()} base units)`,
  );
  out(`ruling: ${chosen.toUpperCase()}: ${consequence(chosen)}`);
  out(
    fate === "treasury"
      ? `bond: the ruling equals the proposal, so the dispute is rejected and the bond (${formatPowusd(m.dispute_bond)} powUSD) goes to the treasury`
      : `bond: the ruling differs from the proposal, so the bond (${formatPowusd(m.dispute_bond)} powUSD) is returned to the disputer`,
  );
  out(`reason: ${JSON.stringify(args.reason)}`);
  for (const f of evidence)
    out(`evidence ${f.path}: sha256 ${f.sha256} (${f.bytes.toString()} bytes)`);
  const ixs = buildAdminResolveIxs(coder, {
    admin: admin.publicKey,
    usdcMint: config.powusdMint,
    market: marketAddress,
    disputer: m.disputer,
    outcome: chosen,
  });
  out("instructions (names and accounts only):");
  for (const l of describeIxs(coder, [...priorityIxs(args.cuPrice), ...ixs])) out(l);
  if (args.dryRun) {
    out("dry run: nothing was sent and nothing was written");
    return 0;
  }

  // 4: the typed yes
  if (!args.yes) {
    out("Type yes to send, anything else cancels:");
    const answer = await io.prompt.readLine();
    if (answer !== "yes") {
      out("cancelled, nothing sent");
      return 1;
    }
  }
  const at = (): string => new Date(io.wallNowMs?.() ?? Date.now()).toISOString();
  const base = {
    kind: "pow.admin-resolve/1",
    market: marketAddress.toBase58(),
    market_id: m.market_id.toString(),
    outcome: chosen,
    reason: args.reason,
    evidence: evidence.map((f) => ({ path: f.path, sha256: f.sha256 })),
  };
  let sig: string;
  let pending: Record<string, unknown> | null = null;
  try {
    sig = await chain.send([...priorityIxs(args.cuPrice), ...ixs], [admin], {
      // the signature is on record before anything is transmitted (a confirmation timeout keeps it)
      onSigned: ({ signature, lastValidBlockHeight }) => {
        pending = {
          ...base,
          state: "pending",
          tx: signature,
          last_valid_block_height: lastValidBlockHeight.toString(),
          at: at(),
        };
        writeJsonAtomic(recordPath, pending);
      },
    });
  } catch (e) {
    if (e instanceof AdminTxError) {
      const signed = pending as Record<string, unknown> | null;
      const tx = typeof signed?.["tx"] === "string" ? signed["tx"] : null;
      if (await sendFailureIsDefinite(e, chain, tx)) {
        // definite: it is not on chain and cannot land; a rerun may go ahead
        if (signed !== null)
          writeJsonAtomic(recordPath, { ...signed, state: "failed", reason: e.message, at: at() });
        io.stderr(`transaction failed: ${e.idlName ?? e.message}`);
      } else {
        io.stderr(
          `transaction outcome unknown (${e.message}); the record stays pending. Check the chain: ${tx ?? "no signature"}`,
        );
      }
      return 1;
    }
    io.stderr(`error: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }
  out(`admin_resolve sent: ${sig}`);

  // read back: Finalized with the ruling's outcome
  let after: MarketAccount | null;
  try {
    after = await chain.market(marketAddress);
  } catch (e) {
    io.stderr(`error: could not read the market back: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }
  if (after === null || after.status !== "Finalized" || after.outcome !== NAME[chosen]) {
    io.stderr(
      `MISMATCH: the market is ${after?.status ?? "missing"} with outcome ${after?.outcome ?? "none"}, not Finalized ${NAME[chosen]}. The record stays pending.`,
    );
    return 1;
  }
  try {
    writeJsonAtomic(recordPath, { ...base, state: "landed", tx: sig, at: at() });
  } catch (e) {
    io.stderr(`error: the ruling landed but the record was not written: ${message(e)}`);
    return 1;
  }
  out(
    `market ${m.market_id.toString()} is Finalized ${NAME[chosen]}; the bond went ${fate === "treasury" ? "to the treasury" : "back to the disputer"}; record: ${recordPath}`,
  );
  return 0;
}

if (import.meta.main) await cliMain(runAdminResolve);
