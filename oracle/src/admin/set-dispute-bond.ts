// `set-dispute-bond` (devnet): changes Config.dispute_bond with the program's `set_dispute_bond(amount)`.
// The amount is in USDC base units (6 decimals; powUSD on devnet). Only markets created AFTER the change
// copy the new bond; existing markets keep theirs. Race: `create-market` builds the rules text (whose hash
// goes on chain) from Config.dispute_bond, so the two tools take the same lock (shared.ts
// acquireConfigLock) and never overlap. Order: flags, config, devnet --yes refusal, cluster guard, lock,
// reads, screen, dry-run return, only then the admin key, typed yes, send, read-back. Run by the operator
// only. There is no approved-bond field in the config file, so nothing is written back to it.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { loadConfig, type PowConfig } from "../../../services/common/src/config.ts";
import { assertAllowedCluster } from "../../../services/common/src/cluster.ts";
import { createCoder, loadIdl, type PowCoder } from "../../../services/common/src/idl.ts";
import { loadKeypairFile } from "../../../services/common/src/keys.ts";
import { assertDistinctFromRoles } from "../../../services/common/src/roles.ts";
import {
  acquireConfigLock,
  AdminRefusal,
  AdminTxError,
  cliMain,
  createAdminChain,
  describeIxs,
  formatPowusd,
  ensureDir,
  parseSetDisputeBondArgs,
  priorityIxs,
  rpcHost,
  sendFailureIsDefinite,
  writeJsonAtomic,
  type AdminChain,
  type AdminIo,
  type SetDisputeBondArgs,
} from "./shared.ts";
import { PublicKey, TransactionInstruction, type Keypair } from "./solana.ts";

const MIN_ADMIN_LAMPORTS = 10_000_000n; // 0.01 SOL

const sha8 = (text: string): Buffer => createHash("sha256").update(text).digest().subarray(0, 8);
/** Anchor instruction discriminator of `set_dispute_bond`: sha256("global:set_dispute_bond")[..8]. */
export const SET_DISPUTE_BOND_DISC: Buffer = sha8("global:set_dispute_bond");
/** Anchor event discriminator: sha256("event:DisputeBondSet")[..8]. */
export const DISPUTE_BOND_SET_DISC: Buffer = sha8("event:DisputeBondSet");

/** Instruction data: discriminator, then amount as u64 little-endian (16 bytes). */
export function encodeSetDisputeBond(amount: bigint): Buffer {
  const data = Buffer.alloc(16);
  SET_DISPUTE_BOND_DISC.copy(data, 0);
  data.writeBigUInt64LE(amount, 8);
  return data;
}

/** [admin (signer, read-only), config (writable)] per SPEC §7.8. Built by hand: the IDL may predate it. */
export function buildSetDisputeBondIx(
  programId: PublicKey,
  admin: PublicKey,
  amount: bigint,
): TransactionInstruction {
  const config = PublicKey.findProgramAddressSync([Buffer.from("config", "ascii")], programId)[0];
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: false },
      { pubkey: config, isSigner: false, isWritable: true },
    ],
    data: encodeSetDisputeBond(amount),
  });
}

export interface DisputeBondSetEvent {
  oldAmount: bigint;
  newAmount: bigint;
  admin: PublicKey;
}

/** The first `DisputeBondSet` event in program log lines ("Program data: <base64>"), or null. */
export function findDisputeBondSet(logs: readonly string[]): DisputeBondSetEvent | null {
  for (const line of logs) {
    const m = /^Program data: ([A-Za-z0-9+/]+={0,2})$/.exec(line);
    if (m === null) continue;
    const data = Buffer.from(m[1] ?? "", "base64");
    if (data.length !== 56 || !data.subarray(0, 8).equals(DISPUTE_BOND_SET_DISC)) continue;
    return {
      oldAmount: data.readBigUInt64LE(8),
      newAmount: data.readBigUInt64LE(16),
      admin: new PublicKey(data.subarray(24, 56)),
    };
  }
  return null;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const nowIso = (io: AdminIo): string => new Date(io.wallNowMs?.() ?? Date.now()).toISOString();

/** Runs the tool; resolves to the exit code (0 done or dry run, 1 cancelled or failed, 2 refused). */
export async function runSetDisputeBond(io: AdminIo): Promise<0 | 1 | 2> {
  const out = (l: string): void => {
    io.stdout(l);
  };
  const refuseLine = (m: string): 2 => {
    io.stderr(m.startsWith("refused: ") ? m : `refused: ${m}`);
    return 2;
  };
  let args: SetDisputeBondArgs;
  try {
    args = parseSetDisputeBondArgs(io.argv, io.prompt);
  } catch (e) {
    if (e instanceof AdminRefusal) return refuseLine(e.message);
    throw e;
  }

  // config, devnet --yes refusal, then the cluster guard (before any key file)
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

  let coder: PowCoder;
  try {
    coder = createCoder(loadIdl(args.idl, config.programId));
  } catch (e) {
    return refuseLine(message(e));
  }

  // the lock shared with create-market, for the whole run (a dry run sends nothing: no lock)
  let release = (): void => {};
  if (!args.dryRun) {
    const lock = acquireConfigLock(config.programId, "set-dispute-bond", io.lockDir);
    if ("refused" in lock) return refuseLine(lock.refused);
    release = () => {
      lock.release();
    };
  }
  try {
    return await locked(io, args, config, coder, rpcUrl, out, refuseLine);
  } finally {
    release();
  }
}

async function locked(
  io: AdminIo,
  args: SetDisputeBondArgs,
  config: PowConfig,
  coder: PowCoder,
  rpcUrl: string,
  out: (l: string) => void,
  refuseLine: (m: string) => 2,
): Promise<0 | 1 | 2> {
  const scrub = (e: unknown): string => message(e).split(rpcUrl).join("the RPC");
  const chain: AdminChain = (io.chain ?? createAdminChain)(rpcUrl, coder);
  let current: bigint;
  let chainAdmin: PublicKey;
  let lamports: bigint;
  try {
    if (!(await chain.programExecutable()))
      return refuseLine("the program account is not executable");
    const cfg = await chain.config();
    current = cfg.dispute_bond;
    chainAdmin = cfg.admin;
    lamports = await chain.lamports(cfg.admin);
  } catch (e) {
    io.stderr(`error: could not read the chain: ${scrub(e)}`);
    return 1;
  }
  if (!chainAdmin.equals(config.admin))
    return refuseLine("the on-chain Config.admin differs from the config file");
  if (lamports < MIN_ADMIN_LAMPORTS) return refuseLine("the admin holds less than 0.01 SOL");

  // the screen
  const amount = args.amount;
  out(`program: ${coder.programId.toBase58()}`);
  out(`admin: ${chainAdmin.toBase58()}`);
  out(`current dispute bond: ${current.toString()} base units (${formatPowusd(current)} powUSD)`);
  out(`new dispute bond: ${amount.toString()} base units (${formatPowusd(amount)} powUSD)`);
  if (amount === current) out("no change: the new value equals the current one");
  out(
    "rule: only markets created after this change use the new bond; existing markets keep theirs",
  );
  out(
    `max priority fee: ${args.cuPrice === 0 ? "none" : `${args.cuPrice.toString()} micro-lamports per compute unit`}`,
  );
  const ix = buildSetDisputeBondIx(coder.programId, chainAdmin, amount);
  out("instructions (names and accounts only):");
  for (const l of describeIxs(coder, [...priorityIxs(args.cuPrice), ix]))
    out(l.replace(/^( {2}\d+\. )program instruction$/, "$1set_dispute_bond"));
  if (args.dryRun) {
    out("dry run: nothing was sent and nothing was written");
    return 0;
  }

  // only now the admin key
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
  if (!admin.publicKey.equals(chainAdmin)) return refuseLine("the admin key is not config.admin");

  // the records folder must be usable before anything is sent (the pending record is written first)
  const recordDir = join(args.recordsDir, "dispute-bond");
  try {
    ensureDir(recordDir);
  } catch (e) {
    return refuseLine(`cannot create the records folder ${recordDir}: ${message(e)}`);
  }

  if (!args.yes) {
    out("Type yes to send, anything else cancels:");
    const answer = await io.prompt.readLine();
    if (answer !== "yes") {
      out("cancelled, nothing sent");
      return 1;
    }
  }

  const sent: { path: string | null; pending: Record<string, unknown> | null } = {
    path: null,
    pending: null,
  };
  const base = {
    kind: "pow.set-dispute-bond/1",
    cluster: config.cluster,
    program_id: coder.programId.toBase58(),
    admin: admin.publicKey.toBase58(),
    old_amount: current.toString(),
    new_amount: amount.toString(),
  };
  let sig: string;
  try {
    sig = await chain.send([...priorityIxs(args.cuPrice), ix], [admin], {
      onSigned: ({ signature, lastValidBlockHeight }) => {
        const path = join(recordDir, `${signature}.json`);
        const pending = {
          ...base,
          tx: signature,
          last_valid_block_height: lastValidBlockHeight.toString(),
          state: "pending",
          written_at: nowIso(io),
        };
        writeJsonAtomic(path, pending);
        sent.path = path;
        sent.pending = pending;
      },
    });
  } catch (e) {
    if (e instanceof AdminTxError) {
      const tx = sent.pending?.["tx"];
      const txText = typeof tx === "string" ? tx : null;
      if (await sendFailureIsDefinite(e, chain, txText)) {
        if (sent.path !== null && sent.pending !== null)
          writeJsonAtomic(sent.path, {
            ...sent.pending,
            state: "failed",
            reason: e.message,
          });
        io.stderr(`transaction failed: ${e.idlName ?? e.message}`);
      } else
        io.stderr(
          `transaction outcome unknown (${e.message}); the record stays pending. Check the chain: ${txText ?? "no signature"}`,
        );
      return 1;
    }
    io.stderr(`error: ${scrub(e)}`);
    return 1;
  }
  out(`set_dispute_bond sent: ${sig}`);

  // read back: Config is the truth. The transaction has landed whatever the read-back says, so the
  // record is `landed` in every case (with the error, if any).
  const landed = (extra: Record<string, unknown>): string | null => {
    try {
      writeJsonAtomic(join(recordDir, `${sig}.json`), {
        ...base,
        tx: sig,
        state: "landed",
        ...extra,
        written_at: nowIso(io),
      });
      return null;
    } catch (e) {
      return message(e);
    }
  };
  const failLanded = (text: string, extra: Record<string, unknown>): 1 => {
    io.stderr(text);
    const w = landed({ ...extra, event: null });
    if (w !== null) io.stderr(`error: the record was not written either: ${w}`);
    return 1;
  };
  let after: bigint;
  try {
    after = (await chain.config()).dispute_bond;
  } catch (e) {
    return failLanded(
      `error: could not read Config back: ${scrub(e)}. The transaction ${sig} landed; check Config.dispute_bond before anything else`,
      { error: `read-back failed: ${scrub(e)}` },
    );
  }
  if (after !== amount)
    return failLanded(
      `error: Config.dispute_bond reads ${after.toString()} after the send, expected ${amount.toString()}`,
      { error: `read-back mismatch: ${after.toString()}, expected ${amount.toString()}` },
    );
  out(`Config.dispute_bond is now ${after.toString()} base units (${formatPowusd(after)} powUSD)`);

  // the event (a record for people; logs may be missing, so no event is a note, not a failure)
  let event: DisputeBondSetEvent | null = null;
  try {
    const logs = (await chain.txLogs?.(sig)) ?? null;
    if (logs !== null) event = findDisputeBondSet(logs);
  } catch {
    event = null;
  }
  if (event === null)
    out("note: no DisputeBondSet event was found in the transaction logs (Config is the truth)");
  else {
    out(
      `event DisputeBondSet: old ${event.oldAmount.toString()}, new ${event.newAmount.toString()} base units, admin ${event.admin.toBase58()}`,
    );
    if (event.newAmount !== amount || !event.admin.equals(admin.publicKey))
      io.stderr(
        "WARNING: the DisputeBondSet event does not match what was sent (new value or admin differ); Config itself reads correctly",
      );
  }
  const recordError = landed({
    event:
      event === null
        ? null
        : {
            old_amount: event.oldAmount.toString(),
            new_amount: event.newAmount.toString(),
            admin: event.admin.toBase58(),
          },
  });
  if (recordError !== null) {
    io.stderr(`error: the change landed but the record was not written: ${recordError}`);
    return 1;
  }

  return 0;
}

if (import.meta.main) await cliMain(runSetDisputeBond);
