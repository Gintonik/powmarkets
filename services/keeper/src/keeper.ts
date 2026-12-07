import {
  Connection,
  PublicKey,
  Transaction,
  TransactionExpiredBlockheightExceededError,
  TransactionExpiredTimeoutError,
  type Keypair,
  type TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { assertAllowedCluster } from "../../common/src/cluster.ts";
import { loadConfig, type PowConfig } from "../../common/src/config.ts";
import { createCoder, loadIdl, type PowCoder } from "../../common/src/idl.ts";
import { loadIpcTokenFile, loadKeypairFile } from "../../common/src/keys.ts";
import { createLogger, parseLogLevel, redactRpcUrl, type Logger } from "../../common/src/log.ts";
import { RefusalError } from "../../common/src/refusal.ts";
import { assertDistinctFromRoles } from "../../common/src/roles.ts";
import type { MarketAccount } from "../../common/src/types.ts";
import { AlertOutbox } from "./alerts.ts";
import { classifyFailure } from "./classify.ts";
import { readChainNow } from "./clock.ts";
import {
  alertsDue,
  decide,
  noDataAlertsDue,
  NO_DATA_TIMEOUT,
  proposalFor,
  RULING_TIMEOUT,
  type AlertKind,
} from "./decide.ts";
import { LogNotifier, type Alert, type Notifier } from "./notifier.ts";
import {
  FixtureObservationSource,
  NoneObservationSource,
  type ObservationSource,
} from "./observation.ts";
import {
  collectSignatures,
  consistentOutcome,
  SignerQuorumObservationSource,
  type QuorumObservation,
} from "./quorum.ts";
import { RemoteSigner } from "./remote-signer.ts";
import { buildReport, reportNonce } from "./report.ts";
import { assertObservationSourceAllowed, cycleDelayMs, parseKeeperEnv } from "./settings.ts";
import { loadLocalSigners, selectSigners, type ReportSigner } from "./signers.ts";
import {
  buildFinalizeIxs,
  buildProposeIxs,
  buildVoidMarketIxs,
  buildVoidStaleDisputeIxs,
  KEEPER_INSTRUCTIONS,
  type TxContext,
} from "./tx.ts";

export type KeeperInstruction = (typeof KEEPER_INSTRUCTIONS)[number];

export interface ActionRecord {
  market: string;
  market_id: bigint;
  action: KeeperInstruction;
  result: "ok" | "benign" | "transient" | "error" | "skipped";
  signature?: string;
  error?: string | null;
}

export interface CycleSummary {
  chain_now: bigint;
  markets_seen: number;
  actions_sent: number;
  benign_failures: number;
  errors: number;
  fee_payer_lamports: number;
  actions: ActionRecord[];
}

export interface KeeperDeps {
  connection: Connection;
  config: PowConfig;
  coder: PowCoder;
  payer: Keypair;
  notifier: Notifier;
  observationSource: ObservationSource;
  signers: ReportSigner[];
  /** Signers mode (docs/oracle.md §19.3): where the quorum source's alerts go; createKeeper fills `handler`. */
  signerAlertSink?: SignerAlertSink;
  dbPath: string;
  logger?: Logger;
  now?: () => number;
  cuPriceMicroLamports?: number;
}

export interface SignerAlertSink {
  handler: (kind: string, subject: string) => void;
}

export interface Keeper {
  runCycle(): Promise<CycleSummary>;
  start(intervalS: number): void;
  stop(): Promise<void>;
  close(): void;
}

const LOW_SOL_LAMPORTS = 50_000_000;
/** After an `error` in cycle c the market is skipped in c+1..c+10 and tried again in c+11. */
const ERROR_BACKOFF_CYCLES = 10;
const CONFIRM_TIMEOUT_MS = 60_000;
const POLL_MS = 400;
/** D10: after a benign InvalidReport/StaleReport the market is not proposed for 5 cycles. */
const PROPOSE_BACKOFF_CYCLES = 5;
/** E5: this many consecutive transient results (or failed market fetches) raise one alert. */
const TRANSIENT_STREAK_ALERT = 5;
/** E6: in the final hour before the NO_DATA_TIMEOUT void, proposals are never backed off. */
const FINAL_HOUR_S = 3_600n;

interface MarketRow {
  address: PublicKey;
  m: MarketAccount;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function shortMessage(err: unknown): string {
  const msg =
    err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
  return msg.replaceAll(/\s+/g, " ").slice(0, 300);
}

export function createKeeper(deps: KeeperDeps): Keeper {
  const { connection, config, coder, payer } = deps;
  const logger = deps.logger ?? createLogger();
  const now = deps.now ?? Date.now;
  const outbox = new AlertOutbox(deps.dbPath, { now });
  const txCtx: TxContext = {
    coder,
    payer: payer.publicKey,
    cuPriceMicroLamports: deps.cuPriceMicroLamports ?? 0,
  };
  const configPda = PublicKey.findProgramAddressSync([Buffer.from("config")], config.programId)[0];

  let cycleNo = 0;
  /** market address -> last cycle in which an action on it ended in `error`. */
  const errorCycle = new Map<string, number>();
  const proposeBackoff = new Map<string, number>();
  /** "market:action" -> consecutive transient results. */
  const transientStreak = new Map<string, number>();
  let fetchFailStreak = 0;
  let running: Promise<CycleSummary> | null = null;
  let timer: NodeJS.Timeout | null = null;
  let loopActive = false;
  let closed = false;

  async function deliver(alert: Alert & { subject: string }): Promise<void> {
    try {
      await outbox.deliver(alert, deps.notifier);
    } catch (e) {
      logger.error("alert_delivery_failed", { kind: alert.kind, error: shortMessage(e) });
    }
  }

  // §19.3: signer alerts (kind, subject) go through the same deduplicating outbox; they never touch chain-error
  // handling (no skip, no back-off, no streak).
  const signerAlert = (kind: string, subject: string): void => {
    void deliver({
      subject,
      kind: kind as AlertKind,
      text: `Oracle signers: ${subject}`,
    });
  };
  if (deps.signerAlertSink !== undefined) deps.signerAlertSink.handler = signerAlert;
  const signersMode = deps.observationSource instanceof SignerQuorumObservationSource;

  /** Sends one transaction and waits for `confirmed` by polling (no WebSocket). */
  async function sendAndConfirm(ixs: TransactionInstruction[]): Promise<{ signature: string }> {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const tx = new Transaction();
    tx.add(...ixs);
    tx.feePayer = payer.publicKey;
    tx.recentBlockhash = blockhash;
    tx.sign(payer);
    const signature = await connection.sendRawTransaction(tx.serialize(), {
      preflightCommitment: "confirmed",
    });
    const started = Date.now();
    for (;;) {
      const st = (await connection.getSignatureStatuses([signature])).value[0];
      if (st?.err)
        throw new Error(`Transaction ${signature} failed (${JSON.stringify({ err: st.err })})`);
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"))
        return { signature };
      if ((await connection.getBlockHeight("confirmed")) > lastValidBlockHeight)
        throw new TransactionExpiredBlockheightExceededError(signature);
      if (Date.now() - started > CONFIRM_TIMEOUT_MS)
        throw new TransactionExpiredTimeoutError(signature, CONFIRM_TIMEOUT_MS / 1000);
      await sleep(POLL_MS);
    }
  }

  async function marketAlerts(row: MarketRow, chainNow: bigint): Promise<void> {
    const { address, m } = row;
    if (signersMode)
      for (const kind of noDataAlertsDue(m, chainNow))
        await deliver({
          subject: `${kind}:${address.toBase58()}`,
          kind,
          market: address.toBase58(),
          market_id: m.market_id,
          resort: m.resort,
          text: `Market ${m.market_id} (${m.resort}) still has no proposal (${kind}).`,
        });
    for (const kind of alertsDue(m, chainNow)) {
      const rulingDeadline = m.disputed_at + RULING_TIMEOUT;
      await deliver({
        subject: address.toBase58(),
        kind,
        market: address.toBase58(),
        market_id: m.market_id,
        resort: m.resort,
        disputed_at: m.disputed_at,
        ruling_deadline: rulingDeadline,
        text:
          kind === "dispute_new"
            ? `Market ${m.market_id} (${m.resort}) was disputed. The admin must rule before the ruling deadline (${rulingDeadline}), or the market is voided.`
            : `Reminder: market ${m.market_id} (${m.resort}) has been disputed for 5 days. The ruling deadline is ${rulingDeadline}.`,
      });
    }
  }

  async function alertError(
    row: MarketRow,
    action: KeeperInstruction,
    name: string | null,
    detail: string,
  ): Promise<void> {
    const kind: AlertKind = "keeper_error";
    const market = row.address.toBase58();
    await deliver({
      subject: `keeper_error:${market}:${name ?? "unknown"}`,
      kind,
      market,
      market_id: row.m.market_id,
      resort: row.m.resort,
      text: `Keeper error on market ${row.m.market_id} (${row.m.resort}), action ${action}: ${name ?? "unknown"} ${detail}`,
    });
  }

  /**
   * Signers mode (§19.3 steps 3-6). Everything that goes wrong with a signer ends in `null` (no transaction,
   * nothing kept); only chain reads and the send itself can throw into the chain-error handling.
   */
  async function planFromQuorum(
    row: MarketRow,
    cfg: ReturnType<PowCoder["decodeConfig"]>,
    chainNow: bigint,
    obs: QuorumObservation | null,
  ): Promise<{ name: KeeperInstruction; ixs: TransactionInstruction[] } | null> {
    const { address, m } = row;
    if (obs === null) return null;
    if (consistentOutcome({ ...m, address }, chainNow, obs, signerAlert) === null) return null;
    // D10: re-read the chain time right before the report is built; it drives the check and the nonce.
    const signNow = await readChainNow(connection);
    const final = consistentOutcome({ ...m, address }, signNow, obs, signerAlert);
    if (final === null) return null;
    const report = buildReport({
      programId: config.programId,
      market: address,
      market_id: m.market_id,
      source_id: m.source_id,
      rules_hash: m.rules_hash,
      outcome: final.outcome,
      value_mm: obs.value_mm,
      observed_until: obs.observed_until,
      raw_data_hash: obs.raw_data_hash,
      nonce: reportNonce(signNow, m.last_report_nonce),
    });
    const day = new Date(now()).toISOString().slice(0, 10);
    const signatures = await collectSignatures(report, obs.members, cfg.threshold, (member) => {
      const letter = member instanceof RemoteSigner ? member.letter : "?";
      signerAlert("sign_refused", `sign_refused:${address.toBase58()}:${letter}:${day}`);
    });
    if (signatures === null) return null; // the report and any signature are dropped here
    return {
      name: "propose_resolution",
      ixs: buildProposeIxs(txCtx, { market: address, report, signatures }),
    };
  }

  /** Builds the instructions for the due action; null = nothing to send. */
  async function plan(
    row: MarketRow,
    action: ReturnType<typeof decide>,
    cfg: ReturnType<PowCoder["decodeConfig"]>,
    chainNow: bigint,
  ): Promise<{ name: KeeperInstruction; ixs: TransactionInstruction[] } | null | "no_signers"> {
    const { address, m } = row;
    switch (action) {
      case "finalize":
        return { name: "finalize", ixs: buildFinalizeIxs(txCtx, address) };
      case "void_market":
        return { name: "void_market", ixs: buildVoidMarketIxs(txCtx, address) };
      case "void_stale_dispute":
        return {
          name: "void_stale_dispute",
          ixs: buildVoidStaleDisputeIxs(txCtx, {
            market: address,
            disputer: m.disputer,
            usdcMint: cfg.usdc_mint,
          }),
        };
      case "try_propose": {
        const obs = await deps.observationSource.get({
          address,
          market_id: m.market_id,
          source_id: m.source_id,
          rules_hash: m.rules_hash,
          window_start: m.window_start,
          window_end: m.window_end,
          threshold_mm: m.threshold_mm,
        });
        if (deps.observationSource instanceof SignerQuorumObservationSource)
          return planFromQuorum(row, cfg, chainNow, obs as QuorumObservation | null);
        const proposal = proposalFor(m, chainNow, obs);
        if (proposal === null || obs === null) return null;
        const chosen = selectSigners(cfg, deps.signers);
        if (chosen === null) return "no_signers";
        // D10: re-read the chain time right before signing; it drives the check and the nonce.
        const signNow = await readChainNow(connection);
        const final = proposalFor(m, signNow, obs);
        if (final === null) return null;
        const report = buildReport({
          programId: config.programId,
          market: address,
          market_id: m.market_id,
          source_id: m.source_id,
          rules_hash: m.rules_hash,
          outcome: final.outcome,
          value_mm: obs.value_mm,
          observed_until: obs.observed_until,
          raw_data_hash: obs.raw_data_hash,
          nonce: reportNonce(signNow, m.last_report_nonce),
        });
        const signatures: { publicKey: PublicKey; signature: Uint8Array }[] = [];
        for (const s of chosen)
          signatures.push({ publicKey: s.publicKey, signature: await s.sign(report) });
        return {
          name: "propose_resolution",
          ixs: buildProposeIxs(txCtx, { market: address, report, signatures }),
        };
      }
      case null:
        return null;
    }
  }

  async function cycle(): Promise<CycleSummary> {
    cycleNo += 1;
    if (deps.observationSource instanceof SignerQuorumObservationSource)
      deps.observationSource.beginCycle();
    let chainNow: bigint;
    let cfg: ReturnType<PowCoder["decodeConfig"]>;
    let accounts: Awaited<ReturnType<Connection["getProgramAccounts"]>>;
    try {
      chainNow = await readChainNow(connection);
      const cfgInfo = await connection.getAccountInfo(configPda, "confirmed");
      if (!cfgInfo) throw new Error("Config account not found");
      cfg = coder.decodeConfig(cfgInfo.data);
      accounts = await connection.getProgramAccounts(config.programId, {
        commitment: "confirmed",
        filters: [
          { memcmp: { offset: 0, bytes: bs58.encode(coder.accountDiscriminator("Market")) } },
        ],
      });
      fetchFailStreak = 0;
    } catch (e) {
      // E5: repeated failures to read the chain raise one alert (deduped by its subject).
      fetchFailStreak += 1;
      if (fetchFailStreak === TRANSIENT_STREAK_ALERT) {
        outbox.beginCycle();
        await deliver({
          subject: "keeper_error:cycle:transient_streak",
          kind: "keeper_error",
          text: `Keeper: ${TRANSIENT_STREAK_ALERT} cycles in a row could not read the chain.`,
        });
      }
      throw e;
    }
    const rows: MarketRow[] = [];
    for (const a of accounts) {
      try {
        rows.push({ address: a.pubkey, m: coder.decodeMarket(a.account.data) });
      } catch (e) {
        logger.error("market_decode_failed", {
          market: a.pubkey.toBase58(),
          error: shortMessage(e),
        });
      }
    }
    rows.sort((x, y) =>
      x.m.market_id < y.m.market_id ? -1 : x.m.market_id > y.m.market_id ? 1 : 0,
    );

    outbox.beginCycle();
    try {
      await outbox.retryPending(deps.notifier);
    } catch (e) {
      logger.error("alert_retry_failed", { error: shortMessage(e) });
    }

    const summary: CycleSummary = {
      chain_now: chainNow,
      markets_seen: rows.length,
      actions_sent: 0,
      benign_failures: 0,
      errors: 0,
      fee_payer_lamports: 0,
      actions: [],
    };

    for (const row of rows) {
      const market = row.address.toBase58();
      const marketId = row.m.market_id;
      await marketAlerts(row, chainNow);
      const action = decide(row.m, chainNow);
      if (action === null) continue;
      const due: KeeperInstruction = action === "try_propose" ? "propose_resolution" : action;

      const lastErr = errorCycle.get(market);
      if (lastErr !== undefined && cycleNo - lastErr <= ERROR_BACKOFF_CYCLES) {
        summary.actions.push({ market, market_id: marketId, action: due, result: "skipped" });
        continue;
      }

      const lastProp = proposeBackoff.get(market);
      const finalHour = chainNow >= row.m.window_end + NO_DATA_TIMEOUT - FINAL_HOUR_S;
      if (
        action === "try_propose" &&
        !finalHour &&
        lastProp !== undefined &&
        cycleNo - lastProp <= PROPOSE_BACKOFF_CYCLES
      ) {
        summary.actions.push({ market, market_id: marketId, action: due, result: "skipped" });
        continue;
      }

      let name: KeeperInstruction = due;
      try {
        const p = await plan(row, action, cfg, chainNow);
        if (p === null) continue;
        if (p === "no_signers") {
          logger.error("not_enough_signers", { market, threshold: cfg.threshold });
          await alertError(row, "propose_resolution", "NotEnoughLocalSigners", "");
          continue;
        }
        name = p.name;
        const sent = await sendAndConfirm(p.ixs);
        summary.actions_sent += 1;
        transientStreak.delete(`${market}:${name}`);
        summary.actions.push({
          market,
          market_id: marketId,
          action: name,
          result: "ok",
          signature: sent.signature,
        });
        logger.info("action_ok", { market, action: name, signature: sent.signature });
      } catch (e) {
        const c = classifyFailure(name, e, coder);
        if (c.kind !== "transient") transientStreak.delete(`${market}:${name}`);
        if (c.kind === "benign") {
          summary.benign_failures += 1;
          if (
            name === "propose_resolution" &&
            !finalHour &&
            (c.name === "InvalidReport" || c.name === "StaleReport")
          )
            proposeBackoff.set(market, cycleNo);
          logger.info("action_benign", { market, action: name, error: c.name });
        } else if (c.kind === "transient") {
          logger.warn("action_transient", { market, action: name });
          const key = `${market}:${name}`;
          const n = (transientStreak.get(key) ?? 0) + 1;
          transientStreak.set(key, n);
          if (n === TRANSIENT_STREAK_ALERT)
            await deliver({
              subject: `keeper_error:${market}:transient_streak`,
              kind: "keeper_error",
              market,
              market_id: marketId,
              resort: row.m.resort,
              text: `Keeper: ${TRANSIENT_STREAK_ALERT} network failures in a row for market ${marketId}, action ${name}.`,
            });
        } else {
          summary.errors += 1;
          errorCycle.set(market, cycleNo);
          logger.error("action_failed", {
            market,
            action: name,
            error: c.name,
            message: shortMessage(e),
          });
          await alertError(row, name, c.name, shortMessage(e));
        }
        summary.actions.push({
          market,
          market_id: marketId,
          action: name,
          result: c.kind,
          error: c.name ?? (c.kind === "error" ? shortMessage(e) : null),
        });
      }
    }

    summary.fee_payer_lamports = await connection.getBalance(payer.publicKey, "confirmed");
    if (summary.fee_payer_lamports < LOW_SOL_LAMPORTS) {
      const day = new Date(now()).toISOString().slice(0, 10);
      await deliver({
        subject: `low_sol:${day}`,
        kind: "low_sol",
        text: `Keeper fee payer is low on SOL: ${summary.fee_payer_lamports} lamports.`,
      });
    }
    logger.info("cycle", {
      chain_now: chainNow,
      markets_seen: summary.markets_seen,
      actions_sent: summary.actions_sent,
      benign_failures: summary.benign_failures,
      errors: summary.errors,
      fee_payer_lamports: summary.fee_payer_lamports,
    });
    return summary;
  }

  function runCycle(): Promise<CycleSummary> {
    if (closed) return Promise.reject(new Error("keeper is closed"));
    if (running) return running;
    const p = cycle().finally(() => {
      running = null;
    });
    running = p;
    return p;
  }

  function schedule(intervalS: number): void {
    if (!loopActive) return;
    timer = setTimeout(() => {
      timer = null;
      runCycle()
        .catch((e: unknown) => {
          logger.error("cycle_failed", { error: shortMessage(e) });
        })
        .finally(() => {
          schedule(intervalS);
        });
    }, cycleDelayMs(intervalS));
  }

  return {
    runCycle,
    start(intervalS: number): void {
      if (loopActive) return;
      loopActive = true;
      // First cycle at once, then every interval (+ jitter); cycles never overlap.
      runCycle()
        .catch((e: unknown) => {
          logger.error("cycle_failed", { error: shortMessage(e) });
        })
        .finally(() => {
          schedule(intervalS);
        });
    },
    async stop(): Promise<void> {
      loopActive = false;
      if (timer) clearTimeout(timer);
      timer = null;
      if (running) await running.catch(() => undefined);
    },
    close(): void {
      if (closed) return;
      closed = true;
      loopActive = false;
      if (timer) clearTimeout(timer);
      timer = null;
      outbox.close();
    },
  };
}

/** All start checks in the order of the contract; does not start the timer. */
export async function startKeeper(
  env: Record<string, string | undefined>,
  overrides: {
    logger?: Logger;
    fetch?: typeof globalThis.fetch;
    notifier?: Notifier;
    now?: () => number;
  } = {},
): Promise<Keeper> {
  const s = parseKeeperEnv(env);
  const logger = overrides.logger ?? createLogger({ level: parseLogLevel(s.logLevel) });
  const config = loadConfig(s.configPath);

  // 1. Cluster guard: the first and only RPC use before the checks below pass.
  const cluster = await assertAllowedCluster({
    rpcUrl: s.rpcUrl,
    configCluster: config.cluster,
    fetch: overrides.fetch,
    logger,
  });

  // 2. Observation source against the cluster (D4): before any key file or further RPC call.
  assertObservationSourceAllowed(s.observationSource, cluster);

  // 3. Keys (docs/services.md §1.2, D14): each differs from every other role key in the config.
  const payer = loadKeypairFile(s.keypairPath);
  assertDistinctFromRoles("keeper", payer.publicKey, [
    ["admin", config.admin],
    ["the powUSD mint authority", config.powusdMintAuthority],
    ["the faucet wallet", config.faucetWallet],
    ...config.oracleSigners.map((k): [string, PublicKey] => ["an oracle signer", k]),
  ]);
  if (config.keeper && !payer.publicKey.equals(config.keeper))
    throw new RefusalError("key", "the keeper key is not config.keeper");
  // O31: with the signers source no oracle key is ever loaded (the env parser already refused a key list).
  const signers =
    s.observationSource !== "signers" && s.oracleKeypairPaths.length > 0
      ? loadLocalSigners(s.oracleKeypairPaths.join(","))
      : [];
  for (const sg of signers)
    assertDistinctFromRoles("oracle", sg.publicKey, [
      ["admin", config.admin],
      ["the powUSD mint authority", config.powusdMintAuthority],
      ["the faucet wallet", config.faucetWallet],
      ["the keeper", config.keeper],
      ["the keeper fee payer", payer.publicKey],
    ]);

  // 4. IDL, 5. program.
  const idl = loadIdl(s.idlPath, config.programId);
  const coder = createCoder(idl);
  const connection = new Connection(s.rpcUrl as string, {
    commitment: "confirmed",
    fetch: overrides.fetch,
  });
  let program;
  try {
    program = await connection.getAccountInfo(config.programId, "confirmed");
  } catch {
    throw new RefusalError(
      "program",
      `cannot read the program account from ${redactRpcUrl(s.rpcUrl as string)}`,
    );
  }
  if (!program?.executable) throw new RefusalError("program", "no executable account at programId");

  // 6. The observation source itself.
  let observationSource: ObservationSource;
  let signerAlertSink: SignerAlertSink | undefined;
  if (s.observationSource === "signers") {
    // IPC tokens are credentials, loaded like keys (services.md §1.2); the public keys come from the Config.
    const sockets = s.signerSockets ?? {};
    const tokenPaths = s.signerTokenPaths ?? {};
    const remotes: RemoteSigner[] = [];
    for (const [letter, socketPath] of Object.entries(sockets)) {
      const index = "abc".indexOf(letter);
      const publicKey = config.oracleSigners[index];
      const tokenPath = tokenPaths[letter as "a" | "b" | "c"];
      if (index < 0 || publicKey === undefined || tokenPath === undefined)
        throw new RefusalError(
          "env",
          `KEEPER_SIGNERS names signer ${letter}, which the config lacks`,
        );
      remotes.push(
        new RemoteSigner({
          letter: letter as "a" | "b" | "c",
          socketPath,
          token: loadIpcTokenFile(tokenPath),
          publicKey,
          timeoutMs: s.signerTimeoutMs,
          logger,
        }),
      );
    }
    const configPda = PublicKey.findProgramAddressSync(
      [Buffer.from("config")],
      config.programId,
    )[0];
    let chainConfig: ReturnType<PowCoder["decodeConfig"]>;
    try {
      const info = await connection.getAccountInfo(configPda, "confirmed");
      if (info === null) throw new Error("no Config account");
      chainConfig = coder.decodeConfig(info.data);
    } catch {
      throw new RefusalError("config", "cannot read the Config account (signer threshold)");
    }
    signerAlertSink = { handler: () => undefined };
    const sink = signerAlertSink;
    observationSource = new SignerQuorumObservationSource({
      signers: remotes,
      config: chainConfig,
      alert: (kind, subject) => {
        sink.handler(kind, subject);
      },
      logger,
    });
  } else
    observationSource =
      s.observationSource === "fixture" && s.fixturePath !== undefined
        ? new FixtureObservationSource(s.fixturePath, logger)
        : new NoneObservationSource();

  return createKeeper({
    connection,
    config,
    coder,
    payer,
    notifier: overrides.notifier ?? new LogNotifier(logger),
    observationSource,
    signers,
    ...(signerAlertSink === undefined ? {} : { signerAlertSink }),
    dbPath: s.dbPath,
    logger,
    now: overrides.now,
    cuPriceMicroLamports: s.cuPriceMicroLamports,
  });
}
