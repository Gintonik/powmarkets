// pow-web: the keyless web API (docs/webapp.md §2.2, §3, §4.6, §4.7). Holds no key (W1).
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { Connection, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { GENESIS_HASHES, assertAllowedCluster } from "../../common/src/cluster.ts";
import { loadConfig, type Cluster, type PowConfig } from "../../common/src/config.ts";
import { openDb } from "../../common/src/db.ts";
import { createCoder, loadIdl, type PowCoder } from "../../common/src/idl.ts";
import { createLogger, parseLogLevel, silentLogger, type Logger } from "../../common/src/log.ts";
import { RefusalError } from "../../common/src/refusal.ts";
import type { MarketAccount } from "../../common/src/types.ts";
import { createForecastStore, type ForecastTarget } from "./forecast-store.ts";
import { isFinalized, publicResort, publicSoFar, publicSource } from "./redact.ts";
import {
  HttpError,
  RateLimiter,
  isJsonContentType,
  readBody,
  readBodyBytes,
  sendJson,
} from "./http.ts";
import {
  PICTURE_MAX_BYTES,
  createPictureStore,
  reencodeInWorker,
  type PictureError,
} from "./picture.ts";
import { createIndexer, excludedWallets } from "./indexer/indexer.ts";
import { knownWallet, powusdHeld } from "./known-wallet.ts";
import { parseSeasonId, rankRows, seasonOf, walletTag } from "./indexer/ledger.ts";
import { clientIp, ipHash } from "./ip.ts";
import {
  loadMetadata,
  lockPathFor,
  sourceBlockOf,
  windowDaysOf,
  resortPointOf,
  forecastPointOf,
  type Metadata,
  type SourceBlock,
} from "./metadata.ts";
import { createNicknameStore, type NicknameError } from "./nickname.ts";
import { phaseOf, type Phase } from "./phase.ts";
import { createReadingsReader, neverReportedDay, snowSoFar, type FeedFile } from "./readings.ts";
import { regionRows } from "./regions.ts";
import { checkRpcRequest, redactUpstream } from "./rpcproxy.ts";
import { rulesCheck, type RulesStatus } from "./rules.ts";
import { parseWebEnv, type WebSettings } from "./settings.ts";
import {
  createSnapshotPoller,
  firstPriceAfter,
  priceHistory,
  pricePoints,
  priceYesBps,
  type ChainSnapshot,
} from "./snapshot.ts";

const STALE_MS = 60_000;
const RULING_TIMEOUT_S = 604_800n;
const MAX_HISTORY = 500;
const LEADERBOARD_ROWS = 100;
const RPC_MAX_INFLIGHT_PER_IP = 6; // 3-4 tabs polling balances (2 calls each) plus a bet
const RPC_MAX_BODY = 8 * 1024;
const NICK_MAX_BODY = 1024;
const RPC_TIMEOUT_MS = 10_000;
const RPC_MAX_INFLIGHT = 16;
const RPC_MAX_REPLY = 1024 * 1024;
const RELAY_INFO_URL = "http://127.0.0.1:8790/info";
/** The relay probe's own timer: well inside the 60 s freshness /api/config requires. */
const RELAY_PROBE_MS = 15_000;
const FORECAST_PHASES: readonly Phase[] = ["open", "paused", "waiting", "opening"];

export interface WebDeps {
  connection: Connection;
  cluster: Cluster;
  config: PowConfig;
  coder: PowCoder;
  metadata: Metadata;
  readings: { refresh(): void; current(sourceId: number): FeedFile | null };
  settings: WebSettings;
  /** Open-Meteo and the relay probe. */
  fetch?: typeof globalThis.fetch;
  /** The /api/rpc upstream. */
  rpcFetch?: typeof globalThis.fetch;
  /** Tests: replaces the picture re-encoding worker. */
  reencodePicture?: (input: Buffer) => Promise<Buffer | null>;
  now?: () => number;
  logger?: Logger;
  /** default true; false = tests drive pollOnce/runCycle */
  timers?: boolean;
}

export interface WebServer {
  readonly server: http.Server;
  listen(port: number, host?: string): Promise<number>;
  pollOnce(): Promise<void>;
  /** One probe of the fee relay (its own 15 s timer; exposed for tests). */
  probeRelay(): Promise<void>;
  refreshForecasts(): Promise<void>;
  indexer: ReturnType<typeof createIndexer> | null;
  /** SIGHUP: swap in freshly loaded metadata. */
  setMetadata(md: Metadata): void;
  close(): Promise<void>;
}

interface MarketView {
  rules: { status: RulesStatus; text: string | null; hashHex: string };
  source: SourceBlock | null;
  windowDays: { date: string; start: number; end: number }[] | null;
  /** the rules (sources.yaml) name, for "Snow so far" */
  sourceName: string;
}

const NICK_STATUS: Record<NicknameError, number> = {
  bad_request: 400,
  bad_origin: 403,
  too_many_requests: 429,
  invalid_wallet: 400,
  invalid_nickname: 400,
  stale_message: 400,
  bad_signature: 400,
  hidden_wallet: 403,
  reserved_name: 403,
  blocked_name: 403,
  nickname_taken: 409,
  change_cooldown: 429,
};
const NICK_MESSAGE: Record<NicknameError, string> = {
  bad_request: "Bad request.",
  bad_origin: "Wrong origin.",
  too_many_requests: "Too many requests. Slow down.",
  invalid_wallet: "That is not a valid wallet address.",
  invalid_nickname: "Nicknames are 3–20 plain letters, digits or _.",
  stale_message: "The signed message is too old or was already used. Sign again.",
  bad_signature: "The signature does not match this wallet and message.",
  hidden_wallet: "This wallet can't set a nickname.",
  reserved_name: "That name is reserved.",
  blocked_name: "That name is not allowed.",
  nickname_taken: "That name is taken.",
  change_cooldown: "You can change your nickname once a day.",
};

function readBlockedWords(path: string): string[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new RefusalError("config", `blocked words file ${path} is missing`);
  }
  return text
    .split("\n")
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/** Why a market is off the site, for the operator's log only (never sent to players). */
const RULES_REASON: Record<Exclude<RulesStatus, "ok">, string> = {
  mismatch:
    "the rules text rebuilt from the chain fields does not match the market's stored rules hash (check the metadata entry and the node's time zone data)",
  unknown_source: "the market's source id is not in the metadata",
  source_not_enabled: "the market's source is not enabled in the metadata",
};

/** Hidden market ids (owner-editable list). Missing file or a bad line: refuse to start, like the blocked words. */
export function readHiddenMarkets(path: string): Set<string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new RefusalError("config", `hidden markets file ${path} is missing`);
  }
  const ids = new Set<string>();
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (l === "" || l.startsWith("#")) continue;
    if (!/^(0|[1-9]\d{0,19})$/.test(l))
      throw new RefusalError("config", `hidden markets file ${path}: "${l}" is not a market id`);
    ids.add(l);
  }
  return ids;
}

function isWallet(s: string): boolean {
  try {
    return s.length <= 64 && bs58.decode(s).length === 32;
  } catch {
    return false;
  }
}

function thin<T>(xs: T[], max: number): T[] {
  if (xs.length <= max) return xs;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(xs[Math.round((i * (xs.length - 1)) / (max - 1))] as T);
  return out;
}

const U64_MAX = 18_446_744_073_709_551_615n;
function parseMarketId(s: string): bigint | null {
  if (!/^(0|[1-9][0-9]{0,19})$/.test(s)) return null;
  const v = BigInt(s);
  return v <= U64_MAX ? v : null;
}

export function createWebServer(deps: WebDeps): WebServer {
  const { connection, config, coder, settings, readings } = deps;
  const now = deps.now ?? Date.now;
  const nowS = (): number => Math.floor(now() / 1000);
  const logger = deps.logger ?? silentLogger;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const rpcFetch = deps.rpcFetch ?? globalThis.fetch;
  const timers = deps.timers ?? true;
  let metadata = deps.metadata;
  const salt = randomBytes(32);

  const db: DatabaseSync = openDb(join(settings.dbDir, "web.sqlite"));
  // Off the lists, still reachable by id (Alta, the old mock market)
  const hiddenMarkets = readHiddenMarkets(settings.hiddenMarketsPath);
  const roleKeys = [...excludedWallets(config)].map((k) => new PublicKey(k));
  const houseWallets = excludedWallets(config);
  const nicknames = createNicknameStore(db, {
    now,
    blockedWords: readBlockedWords(settings.blockedWordsPath),
    roleKeys,
    domain: new URL(settings.origin).host,
    cluster: deps.cluster,
  });
  // Profile pictures: re-encoded by a short-lived worker next to this file (.ts in tests, .js when built).
  const pictureWorker = fileURLToPath(
    new URL(
      import.meta.url.endsWith(".ts") ? "./picture-worker.ts" : "./picture-worker.js",
      import.meta.url,
    ),
  );
  const pictures = createPictureStore(db, {
    dir: join(settings.dbDir, "pictures"),
    domain: new URL(settings.origin).host,
    cluster: deps.cluster,
    roleKeys,
    now,
    isHidden: (w) => nicknames.isHidden(w),
    reencode: deps.reencodePicture ?? ((b: Buffer) => reencodeInWorker(b, pictureWorker)),
  });
  pictures.sweep();
  const poller = createSnapshotPoller({ connection, config, coder, db, now, logger });
  const forecasts = createForecastStore({
    db,
    fetch: fetchFn,
    refreshS: settings.forecastRefreshS,
    now,
    logger,
  });
  const indexer = settings.indexer
    ? createIndexer({
        connection,
        config,
        coder,
        dbPath: join(settings.dbDir, "index.sqlite"),
        rps: settings.indexRps,
        now,
        logger,
        snapshot: () => poller.current(),
      })
    : null;

  // Only wallets that have used the site may set a first picture (security review M2): seen by the indexer (a trade
  // or a claim), or holding powUSD, which covers a player who has only got the free powUSD (a faucet mint is no flow).
  if (indexer) {
    const known = knownWallet({
      joinedAt: (w) => indexer.joinedAt(w),
      powusd: (w) => powusdHeld(connection, config.powusdMint, w),
    });
    pictures.setKnown(async (w) => {
      try {
        return await known(w);
      } catch (e) {
        // redact the whole text first, then cut (a cut could split a secret so it no longer matches)
        const msg = settings.rpcUrl ? redactUpstream(String(e), settings.rpcUrl) : String(e);
        logger.warn("picture_known_check_failed", { error: msg.slice(0, 300) });
        throw e;
      }
    });
  } else logger.warn("pictures_without_indexer", { note: "any wallet can set a first picture" });
  let picUploads = 0; // uploads being read or decoded right now (security review H1)
  const picByIp = new Set<string>(); // one upload per IP at a time (re-check medium)
  const MAX_PIC_UPLOADS = 2;
  const getLimit = new RateLimiter(240, 60_000);
  const nickLimit = new RateLimiter(10, 3_600_000);
  const picLimit = new RateLimiter(20, 3_600_000);
  const rpcAll = new RateLimiter(900, 300_000);
  const rpcSend = new RateLimiter(30, 600_000);
  const rpcSim = new RateLimiter(60, 600_000);
  let rpcInflight = 0;
  const rpcInflightByIp = new Map<string, number>();
  let relay: {
    feePayer: string;
    at: number;
    maxCuPrice: number | null;
    maxCuLimit: number | null;
  } | null = null;
  let genesisHash: string | null = deps.cluster === "devnet" ? GENESIS_HASHES.devnet : null;

  // ---- per-market metadata view (rules check, source block, window days), rebuilt per poll
  let views = new Map<bigint, MarketView>();
  const warnedRules = new Set<string>();
  const warnedDisplay = new Set<number>();

  /**
   * One rules check per market; any throw (a bad metadata entry, a missing oracle module) is isolated
   * to that market: rules_status "mismatch", no source, one error log (§13 ruling 7).
   */
  function viewOf(m: MarketAccount): MarketView {
    const fallbackName = `source ${m.source_id}`;
    try {
      const rules = rulesCheck(m, metadata);
      const ok = rules.status === "ok";
      return {
        rules,
        source: ok ? sourceBlockOf(m, metadata) : null,
        windowDays: ok ? windowDaysOf(m, metadata) : null,
        sourceName: metadata.sources.get(m.source_id)?.name ?? fallbackName,
      };
    } catch (e) {
      const key = `meta:${m.market_id.toString()}`;
      if (!warnedRules.has(key)) {
        warnedRules.add(key);
        logger.error("market_metadata_failed", {
          market_id: m.market_id,
          error: e instanceof Error ? e.message.slice(0, 200) : "error",
        });
      }
      return {
        rules: {
          status: "mismatch",
          text: null,
          hashHex: Buffer.from(m.rules_hash).toString("hex"),
        },
        source: null,
        windowDays: null,
        sourceName: fallbackName,
      };
    }
  }
  function rebuildViews(s: ChainSnapshot): void {
    const next = new Map<bigint, MarketView>();
    for (const [id, { account }] of s.markets) {
      const v = viewOf(account);
      next.set(id, v);
      // A market whose rules don't check is off the site for players: off every list and the map, its page only for holders.
      // Loud, once per market and status per process start: the reason is for the operator only (this log).
      const warnKey = `${id.toString()}:${v.rules.status}`;
      if (v.rules.status !== "ok" && !warnedRules.has(warnKey)) {
        warnedRules.add(warnKey);
        logger.error("rules_check_failed", {
          market_id: id,
          status: v.rules.status,
          hidden: true,
          reason: RULES_REASON[v.rules.status],
        });
      }
      try {
        const d = metadata.display.get(account.source_id);
        const src = metadata.sources.get(account.source_id);
        if (d && src && d.url !== src.url && !warnedDisplay.has(account.source_id)) {
          warnedDisplay.add(account.source_id);
          logger.warn("display_url_differs", { source_id: account.source_id });
        }
      } catch {
        /* reported by viewOf */
      }
    }
    views = next;
  }
  const view = (id: bigint, m: MarketAccount): MarketView => views.get(id) ?? viewOf(m);
  /** On the lists and the map: not hidden by hand, and its rules check. */
  const listed = (m: MarketAccount): boolean =>
    !hiddenMarkets.has(m.market_id.toString()) && view(m.market_id, m).rules.status === "ok";

  function snapshotOr503(): ChainSnapshot {
    const s = poller.current();
    if (!s)
      throw new HttpError(503, "chain_unavailable", "Can't reach the test network right now.");
    return s;
  }
  const stale = (s: ChainSnapshot): boolean => now() - s.fetchedAtMs > STALE_MS;

  function summary(
    s: ChainSnapshot,
    address: PublicKey,
    m: MarketAccount,
    volumes: Map<bigint, bigint> | null,
  ) {
    const v = view(m.market_id, m);
    const phase = phaseOf(m, s.chainNow, s.paused);
    const feed = readings.current(m.source_id);
    // The settlement station stays private until the market is Finalized (src/redact.ts).
    const finalized = isFinalized(m.status);
    const snowMarket = {
      phase,
      source_id: m.source_id,
      address: address.toBase58(),
      market_id: m.market_id.toString(),
      window_days: v.windowDays,
    };
    const soFar = snowSoFar(snowMarket, v.sourceName, feed, Number(s.chainNow));
    // §13 ruling 3: a called-off market never shows a result value.
    const calledOff = phase === "called_off";
    const hasReport =
      !calledOff && m.report_outcome !== null && m.status !== "Trading" && m.status !== "Created";
    return {
      market_id: m.market_id.toString(),
      address: address.toBase58(),
      resort: finalized ? m.resort : publicResort(m.resort),
      status: m.status,
      phase,
      outcome: m.outcome,
      threshold_mm: m.threshold_mm,
      window_start: Number(m.window_start),
      window_end: Number(m.window_end),
      // The window's first and last measuring days as the source labels them (by start or by end date).
      first_day: v.windowDays?.[0]?.date ?? null,
      last_day: v.windowDays?.at(-1)?.date ?? null,
      source_id: finalized ? m.source_id : null,
      opening_p_bps: m.opening_p_bps,
      low_confidence: m.low_confidence,
      fee_bps: m.fee_bps,
      protocol_fee_share_bps: m.protocol_fee_share_bps,
      dispute_window: Number(m.dispute_window),
      dispute_bond: m.dispute_bond.toString(),
      y: m.y.toString(),
      n: m.n.toString(),
      total_shares: m.total_shares.toString(),
      price_yes_bps: priceYesBps(m.y, m.n),
      report: hasReport
        ? {
            outcome: m.report_outcome,
            value_mm: m.report_value_mm,
            observed_until: Number(m.report_observed_until),
            proposed_at: Number(m.proposed_at),
            dispute_deadline: Number(m.dispute_deadline),
          }
        : null,
      dispute:
        m.disputed_at > 0n
          ? {
              disputer: m.disputer.toBase58(),
              disputed_at: Number(m.disputed_at),
              ruling_deadline: Number(m.disputed_at + RULING_TIMEOUT_S),
            }
          : null,
      volume_usdc: volumes ? (volumes.get(m.market_id) ?? 0n).toString() : null,
      rules_status: v.rules.status,
      source: finalized ? v.source : publicSource(v.source),
      // the market's map pin (public facts, read-only); null unless the rules check is ok
      resort_point:
        v.rules.status === "ok"
          ? finalized
            ? resortPointOf(m, metadata)
            : resortOnlyPoint(m)
          : null,
      called_off: calledOff
        ? {
            reason: m.disputed_at > 0n ? "void_stale_dispute" : "void_market",
            never_reported_day: neverReportedDay(snowMarket, feed),
          }
        : null,
      snow_so_far: finalized ? soFar : publicSoFar(soFar),
    };
  }

  /** An open market's map pin: the resort's own point; the display point only when the source has no station (for a
   *  station source the display point is the station itself, which stays private until Finalized). */
  function resortOnlyPoint(m: MarketAccount): { lat: number; lon: number } | null {
    const src = metadata.sources.get(m.source_id);
    const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    if (src && ok(src.resort_lat) && ok(src.resort_lon))
      return { lat: src.resort_lat, lon: src.resort_lon };
    return src?.station ? null : resortPointOf(m, metadata);
  }

  function marketOr404(s: ChainSnapshot, raw: string) {
    const id = parseMarketId(raw);
    if (id === null) throw new HttpError(400, "bad_request", "Market id must be a decimal u64.");
    const m = s.markets.get(id);
    if (!m) throw new HttpError(404, "not_found", "No such market.");
    return { id, ...m };
  }

  /** Where the forecast is taken: the station for a depth-gain market (that is where the number is measured),
   *  else the display.yaml point, else the station when there is no display entry. */
  function forecastPoint(m: MarketAccount) {
    try {
      return forecastPointOf(m, metadata);
    } catch {
      return null; // a broken entry: no forecast for that market only
    }
  }

  // ---- routes
  type Reply = { status: number; body: unknown; cache?: string };

  function getRoute(path: string, url: URL): Reply {
    if (path === "/api/health") {
      const s = poller.current();
      if (!s) return { status: 503, body: { ok: false, reason: "chain_unavailable" } };
      const through = indexer?.indexedThroughSlot() ?? null;
      return {
        status: 200,
        body: {
          ok: true,
          cluster: deps.cluster,
          program_id: config.programId.toBase58(),
          slot: s.slot,
          chain_now: Number(s.chainNow),
          stale: stale(s),
          indexer: {
            enabled: indexer !== null,
            indexed_through_slot: through,
            lag_s: through === null ? null : Math.max(0, Math.round((s.slot - through) * 0.4)),
          },
          forecast: { last_ok_at: forecasts.lastOkAt() },
        },
      };
    }
    if (path === "/api/config") {
      const s = snapshotOr503();
      const feeVault = PublicKey.findProgramAddressSync([Buffer.from("fees")], config.programId)[0];
      const relayKey = config.relay;
      const relayOn =
        settings.relayEnabled &&
        relay !== null &&
        now() - relay.at <= 60_000 &&
        relayKey !== undefined &&
        relay.feePayer === relayKey.toBase58();
      return {
        status: 200,
        cache: "public, max-age=30",
        body: {
          cluster: deps.cluster,
          genesis_hash: genesisHash,
          program_id: config.programId.toBase58(),
          usdc_mint: config.powusdMint.toBase58(),
          fee_vault: feeVault.toBase58(),
          config: {
            fee_bps: s.config.fee_bps,
            protocol_fee_share_bps: s.config.protocol_fee_share_bps,
            dispute_window: Number(s.config.dispute_window),
            dispute_bond: s.config.dispute_bond.toString(),
            paused: s.config.paused,
          },
          relay: {
            enabled: relayOn,
            fee_payer: relayOn ? (relay?.feePayer ?? null) : null,
            // Caps the relay accepts on wallet-set compute budget (docs/relay.md ruling 30).
            ...(relayOn && relay?.maxCuPrice != null
              ? { max_cu_price_micro_lamports: relay.maxCuPrice }
              : {}),
            ...(relayOn && relay?.maxCuLimit != null ? { max_cu_limit: relay.maxCuLimit } : {}),
          },
        },
      };
    }
    if (path === "/api/regions")
      return {
        status: 200,
        cache: "public, max-age=300",
        body: regionRows(metadata.regions, nowS()),
      };
    if (path === "/api/markets") {
      const s = snapshotOr503();
      const volumes = indexer?.volumes() ?? null;
      // ?all=1 (My bets, profiles) keeps hidden markets so holders can still sell and claim; the lists, the map and
      // the map thumbnails use the default, without them: hidden by hand, or rules that don't check.
      const all = url.searchParams.get("all") === "1";
      const list = [...s.markets.values()]
        .filter((x) => all || listed(x.account))
        .sort((a, b) => (a.account.market_id < b.account.market_id ? -1 : 1))
        .map((x) => summary(s, x.address, x.account, volumes));
      return {
        status: 200,
        cache: "public, max-age=5",
        body: {
          chain_now: Number(s.chainNow),
          slot: s.slot,
          paused: s.paused,
          stale: stale(s),
          markets: list,
        },
      };
    }
    let m = /^\/api\/markets\/([^/]+)\/forecast$/.exec(path);
    if (m) {
      const s = snapshotOr503();
      const x = marketOr404(s, m[1] as string);
      return {
        status: 200,
        cache: "public, max-age=300",
        body: forecasts.view(x.id, forecastPoint(x.account) !== null),
      };
    }
    m = /^\/api\/markets\/([^/]+)$/.exec(path);
    if (m) {
      const s = snapshotOr503();
      const x = marketOr404(s, m[1] as string);
      const v = view(x.id, x.account);
      const points = pricePoints(db, x.id);
      const openedAt = indexer?.openingTradeAt(x.id) ?? null;
      const history = priceHistory(
        points,
        points[0]?.[0] ?? Number(s.chainNow),
        x.account.opening_p_bps,
        openedAt === null
          ? null
          : {
              at: openedAt,
              bps:
                firstPriceAfter(db, x.id, openedAt) ??
                priceYesBps(x.account.y, x.account.n) ??
                x.account.opening_p_bps,
            },
      );
      return {
        status: 200,
        cache: "public, max-age=5",
        body: {
          ...summary(s, x.address, x.account, indexer?.volumes() ?? null),
          // the market page's clock (challenge countdown and button); without it the page had none (2026-12-04)
          chain_now: Number(s.chainNow),
          // false for a hidden market (by hand, or rules that don't check): unlisted (no map link or thumbnail,
          // noindex); the page shows a rules-failed market to its holders only
          listed: listed(x.account),
          stale: stale(s),
          rules_text: isFinalized(x.account.status) ? v.rules.text : null,
          rules_hash: v.rules.hashHex,
          window_days: v.windowDays,
          price_history: thin(history, MAX_HISTORY),
        },
      };
    }
    m = /^\/api\/nickname\/([^/]+)$/.exec(path);
    if (m) {
      const wallet = m[1] as string;
      if (!isWallet(wallet))
        throw new HttpError(400, "bad_request", "That is not a wallet address.");
      return {
        status: 200,
        body: { wallet, nickname: nicknames.get(wallet), picture: pictures.url(wallet) },
      };
    }
    if (path === "/api/leaderboard") return leaderboard(url);
    m = /^\/api\/wallets\/([^/]+)$/.exec(path);
    if (m) return walletRoute(m[1] as string);
    throw new HttpError(404, "not_found", "No such route.");
  }

  type BoardRow = {
    picture: string | null;
    rank: number;
    display_name: string;
    nickname: string | null;
    wallet_tag: string;
    wallet: string;
    profit_usdc: string;
    powder_cm: number;
    bets: number;
    right: number;
  };
  /** Ranked rows per season and board, rebuilt only after an indexer cycle or a nickname change. */
  const boardCache = new Map<string, { rows: BoardRow[]; computedAt: number | null }>();
  let nickVersion = 0;

  function rankedBoard(seasonId: string, board: "profit" | "powder") {
    if (!indexer) throw new Error("indexer disabled");
    const key = `${seasonId}|${board}|${indexer.generation()}|${nickVersion}`;
    const hit = boardCache.get(key);
    if (hit) return hit;
    const raw = indexer.leaderboard(seasonId);
    const rows = raw.map((r) => {
      const nickname = nicknames.get(r.owner);
      return { ...r, nickname, wallet: r.owner, displayName: nickname ?? walletTag(r.owner) };
    });
    // §13 ruling 5: powder ranks on the displayed whole cm.
    const ranked = rankRows(rows, (r) =>
      board === "profit" ? r.profit : BigInt(Math.floor(r.powderMm / 10)),
    ).map((r): BoardRow => ({
      rank: r.rank,
      display_name: r.displayName,
      nickname: r.nickname,
      wallet_tag: walletTag(r.wallet),
      picture: pictures.url(r.wallet),
      wallet: r.wallet,
      profit_usdc: r.profit.toString(),
      powder_cm: Math.floor(r.powderMm / 10),
      bets: r.bets,
      right: r.right,
    }));
    const out = { rows: ranked, computedAt: raw[0]?.computedAt ?? null };
    if (boardCache.size > 64) boardCache.clear();
    boardCache.set(key, out);
    return out;
  }

  function leaderboard(url: URL): Reply {
    if (!indexer) throw new HttpError(503, "indexer_disabled", "The leaderboard is turned off.");
    const board = url.searchParams.get("board") ?? "profit";
    if (board !== "profit" && board !== "powder")
      throw new HttpError(400, "bad_request", "board must be profit or powder.");
    const wallet = url.searchParams.get("wallet");
    if (wallet !== null && !isWallet(wallet))
      throw new HttpError(400, "bad_request", "That is not a wallet address.");
    const sid = url.searchParams.get("season");
    const s = poller.current();
    const season = sid === null ? seasonOf(s ? Number(s.chainNow) : nowS()) : parseSeasonId(sid);
    if (!season) throw new HttpError(400, "bad_request", "Unknown season.");
    const ranked = rankedBoard(season.id, board);
    const ids = new Set([...indexer.seasons(), season.id]);
    const seasons = [...ids]
      .map((id) => parseSeasonId(id))
      .filter((x) => x !== null)
      .sort((a, b) => b.startsAt - a.startsAt)
      .map((x) => ({ id: x.id, label: x.label }));
    return {
      status: 200,
      cache: wallet === null ? "public, max-age=30" : "no-store",
      body: {
        season: season.id,
        label: season.label,
        starts_at: season.startsAt,
        ends_at: season.endsAt,
        board,
        computed_at: ranked.computedAt,
        indexed_through_slot: indexer.indexedThroughSlot(),
        seasons,
        rows: ranked.rows.slice(0, LEADERBOARD_ROWS),
        wallet_row: wallet === null ? null : (ranked.rows.find((r) => r.wallet === wallet) ?? null),
      },
    };
  }

  function walletRoute(wallet: string): Reply {
    if (!indexer) throw new HttpError(503, "indexer_disabled", "The leaderboard is turned off.");
    if (!isWallet(wallet)) throw new HttpError(400, "bad_request", "That is not a wallet address.");
    // House wallets (admin, faucet, keeper, relay, signers) have no public profile (§4.5).
    if (houseWallets.has(wallet)) throw new HttpError(404, "not_found", "No such profile.");
    const s = poller.current();
    const season = seasonOf(s ? Number(s.chainNow) : nowS());
    const row = indexer.leaderboard(season.id).find((r) => r.owner === wallet);
    const ms = indexer.wallet(wallet, s);
    const seasonOfMarket = (id: bigint): string | null => {
      const m = s?.markets.get(id)?.account;
      return m ? seasonOf(Number(m.window_end)).id : null;
    };
    // Realized P&L: settled markets (the ledger's profit). Open positions are valued by the app from the
    // wallet's token balances at the current price (as on My bets).
    const realized = ms.reduce((t, x) => t + (x.settled && x.profit !== null ? x.profit : 0n), 0n);
    return {
      status: 200,
      body: {
        wallet,
        nickname: nicknames.get(wallet),
        picture: pictures.url(wallet),
        joined_at: indexer.joinedAt(wallet),
        realized_usdc: realized.toString(),
        indexed_through_slot: indexer.indexedThroughSlot(),
        season: {
          id: season.id,
          label: season.label,
          profit_usdc: (row?.profit ?? 0n).toString(),
          powder_cm: Math.floor((row?.powderMm ?? 0) / 10),
          bets: row?.bets ?? 0,
          right: row?.right ?? 0,
        },
        markets: ms.map((x) => ({
          market_id: x.marketId.toString(),
          paid_usdc: x.paid.toString(),
          received_usdc: x.received.toString(),
          settled: x.settled,
          profit_usdc: x.profit === null ? null : x.profit.toString(),
          held_yes_at_settlement: x.heldYes,
          season_id: seasonOfMarket(x.marketId),
        })),
      },
    };
  }

  function checkPost(req: http.IncomingMessage): void {
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== settings.origin)
      throw new HttpError(403, "bad_origin", "Requests must come from the site itself.");
  }

  async function postNickname(req: http.IncomingMessage, ip: string): Promise<Reply> {
    const body = await readBody(req, NICK_MAX_BODY);
    if (!isJsonContentType(req))
      throw new HttpError(400, "bad_request", "Content-Type must be application/json.");
    if (body.tooLarge) throw new HttpError(400, "bad_request", "Request body is too large.");
    checkPost(req);
    if (!nickLimit.take(ip, now()))
      throw new HttpError(429, "too_many_requests", NICK_MESSAGE.too_many_requests);
    let p: unknown;
    try {
      p = JSON.parse(body.text);
    } catch {
      throw new HttpError(400, "bad_request", "Body must be valid JSON.");
    }
    const o = (typeof p === "object" && p !== null && !Array.isArray(p) ? p : {}) as Record<
      string,
      unknown
    >;
    if (
      typeof o.wallet !== "string" ||
      typeof o.nickname !== "string" ||
      typeof o.issued_at !== "number" ||
      !Number.isSafeInteger(o.issued_at) ||
      typeof o.signature !== "string"
    )
      throw new HttpError(
        400,
        "bad_request",
        "Body must be {wallet, nickname, issued_at, signature}.",
      );
    const r = nicknames.set({
      wallet: o.wallet,
      nickname: o.nickname,
      issued_at: o.issued_at,
      signature: o.signature,
    });
    if (!r.ok)
      throw new HttpError(NICK_STATUS[r.error], r.error, NICK_MESSAGE[r.error], r.retry_after_s);
    nickVersion++;
    logger.info("nickname_set", { ip: ipHash(ip, salt) });
    return { status: 200, body: { wallet: o.wallet, nickname: r.nickname } };
  }

  const PIC_STATUS: Record<PictureError, number> = {
    invalid_wallet: 400,
    unknown_wallet: 403,
    stale_message: 400,
    bad_signature: 401,
    hidden_wallet: 403,
    bad_image: 400,
    too_many_uploads: 429,
    storage_full: 507,
    busy: 503,
    check_failed: 503,
  };
  const PIC_MESSAGE: Record<PictureError, string> = {
    invalid_wallet: "That wallet can't set a picture.",
    // true also in the minute before a new bet is indexed (all powUSD spent, not yet seen)
    unknown_wallet:
      "Place a bet or get your free powUSD first, then you can add a picture. If you just did, try again in a minute.",
    stale_message: "That took too long. Try again.",
    bad_signature: "Your wallet's signature didn't check out. Try again.",
    hidden_wallet: "This wallet can't set a picture.",
    bad_image: "Use a PNG, JPEG or WebP picture under 2 MB.",
    too_many_uploads: "You can change your picture 5 times a day.",
    storage_full: "Pictures are full right now. Try again later.",
    busy: "Another picture is being processed. Try again in a moment.",
    check_failed: "We couldn't check your wallet just now. Try again in a minute.",
  };
  async function postPicture(req: http.IncomingMessage, ip: string): Promise<Reply> {
    // Everything that can be checked without the body is checked first; the body is read last (review H1).
    const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (type !== "image/png" && type !== "image/jpeg" && type !== "image/webp")
      throw new HttpError(
        400,
        "bad_request",
        "Content-Type must be image/png, image/jpeg or image/webp.",
      );
    const len = Number(req.headers["content-length"] ?? NaN);
    if (!Number.isSafeInteger(len) || len < 1 || len > PICTURE_MAX_BYTES)
      throw new HttpError(413, "too_large", PIC_MESSAGE.bad_image);
    checkPost(req);
    if (!picLimit.take(ip, now()))
      throw new HttpError(429, "too_many_requests", "Too many requests. Slow down.");
    if (picUploads >= MAX_PIC_UPLOADS || picByIp.has(ip))
      throw new HttpError(503, "busy", PIC_MESSAGE.busy);
    picUploads++;
    picByIp.add(ip);
    // a body that trickles in is cut off after 15 s, so slow uploads can't hold the slots
    const deadline = setTimeout(() => req.destroy(), 15_000);
    try {
      return await readAndStorePicture(req, ip);
    } finally {
      clearTimeout(deadline);
      picUploads--;
      picByIp.delete(ip);
    }
  }
  async function readAndStorePicture(req: http.IncomingMessage, ip: string): Promise<Reply> {
    const body = await readBodyBytes(req, PICTURE_MAX_BYTES);
    if (body.tooLarge) throw new HttpError(413, "too_large", PIC_MESSAGE.bad_image);
    const h = (n: string) => {
      const v = req.headers[n];
      return typeof v === "string" ? v : "";
    };
    const issuedAt = Number(h("x-pow-issued-at"));
    const r = await pictures.set({
      wallet: h("x-pow-wallet"),
      issuedAt: Number.isSafeInteger(issuedAt) ? issuedAt : NaN,
      signature: h("x-pow-signature"),
      bytes: body.bytes,
    });
    if (!r.ok) throw new HttpError(PIC_STATUS[r.error], r.error, PIC_MESSAGE[r.error]);
    nickVersion++;
    logger.info("picture_set", { ip: ipHash(ip, salt) });
    return { status: 200, body: { wallet: h("x-pow-wallet"), picture: r.url } };
  }

  // ---- /api/rpc
  const envelope = (id: unknown, code: number, message: string) => ({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });

  async function postRpc(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    ip: string,
  ): Promise<void> {
    const started = Date.now();
    let method = "-";
    const done = (status: number, body: unknown): void => {
      sendJson(res, status, body);
      logger.info("rpc", { method, status, ms: Date.now() - started, ip: ipHash(ip, salt) });
    };
    const body = await readBody(req, RPC_MAX_BODY);
    if (!isJsonContentType(req))
      throw new HttpError(400, "bad_request", "Content-Type must be application/json.");
    if (body.tooLarge) throw new HttpError(400, "bad_request", "Request body is too large.");
    checkPost(req);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      done(400, envelope(null, -32700, "parse error"));
      return;
    }
    const rawId = (parsed as { id?: unknown } | null)?.id;
    const id =
      typeof rawId === "number" || (typeof rawId === "string" && rawId.length <= 64) ? rawId : null;
    const check = checkRpcRequest(parsed, config.programId);
    if (!check.ok) {
      done(check.status, envelope(id, check.code, check.message));
      return;
    }
    method = check.method;
    const t = now();
    const buckets = [
      rpcAll,
      ...(check.isSend ? [rpcSend] : []),
      ...(check.isSimulate ? [rpcSim] : []),
    ];
    if (!buckets.every((b) => b.allows(ip, t))) {
      done(429, envelope(id, -32029, "rate limited"));
      return;
    }
    for (const b of buckets) b.record(ip, t);
    const mine = rpcInflightByIp.get(ip) ?? 0;
    if (rpcInflight >= RPC_MAX_INFLIGHT || mine >= RPC_MAX_INFLIGHT_PER_IP) {
      done(503, envelope(id, -32005, "busy"));
      return;
    }
    rpcInflight++;
    rpcInflightByIp.set(ip, mine + 1);
    let text: string | null = null;
    try {
      text = await forwardRpc(JSON.stringify(parsed));
    } finally {
      rpcInflight--;
      const left = (rpcInflightByIp.get(ip) ?? 1) - 1;
      if (left <= 0) rpcInflightByIp.delete(ip);
      else rpcInflightByIp.set(ip, left);
    }
    if (text === null) {
      done(502, envelope(id, -32000, "upstream unavailable"));
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": String(Buffer.byteLength(text)),
    });
    res.end(text);
    logger.info("rpc", { method, status: 200, ms: Date.now() - started, ip: ipHash(ip, salt) });
  }

  /** The upstream reply text, or null for any failure (never an upstream detail). */
  async function forwardRpc(payload: string): Promise<string | null> {
    const rpcUrl = settings.rpcUrl;
    if (!rpcUrl) return null;
    try {
      const res = await rpcFetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = (await reader.read()) as { done: boolean; value?: Uint8Array };
        if (done || !value) break;
        size += value.length;
        if (size > RPC_MAX_REPLY) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null) return null;
      return Object.hasOwn(parsed, "error") ? redactUpstream(text, rpcUrl) : text;
    } catch {
      return null;
    }
  }

  // ---- dispatcher
  const GET_ROUTES = [
    /^\/api\/health$/,
    /^\/api\/config$/,
    /^\/api\/regions$/,
    /^\/api\/markets$/,
    /^\/api\/markets\/[^/]+$/,
    /^\/api\/markets\/[^/]+\/forecast$/,
    /^\/api\/leaderboard$/,
    /^\/api\/wallets\/[^/]+$/,
    /^\/api\/nickname\/[^/]+$/,
    /^\/api\/picture\/[^/]+$/,
  ];
  const POST_ROUTES = ["/api/rpc", "/api/nickname", "/api/picture"];

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const isGet = GET_ROUTES.some((r) => r.test(path));
    const isPost = POST_ROUTES.includes(path);
    if (!isGet && !isPost) throw new HttpError(404, "not_found", "No such route.");
    if ((isGet && method !== "GET") || (isPost && method !== "POST"))
      throw new HttpError(405, "method_not_allowed", isGet ? "Use GET." : "Use POST.");
    const xff = req.headers["x-forwarded-for"];
    const ip = clientIp(
      req.socket.remoteAddress ?? "unknown",
      Array.isArray(xff) ? xff.join(",") : xff,
      settings.trustProxy,
    );
    if (isGet) {
      if (!getLimit.take(ip, now()))
        throw new HttpError(429, "too_many_requests", "Too many requests. Slow down.");
      const pm = /^\/api\/picture\/([^/]+)$/.exec(path);
      if (pm) {
        // Only the re-encoded WebP is ever served, as an inline image that can't be sniffed as anything else.
        const wallet = pm[1] as string;
        const bytes = isWallet(wallet) ? pictures.read(wallet) : null;
        if (!bytes) throw new HttpError(404, "not_found", "No picture.");
        res.writeHead(200, {
          "content-type": "image/webp",
          "content-length": String(bytes.length),
          "content-disposition": "inline",
          "x-content-type-options": "nosniff",
          "cache-control": "public, max-age=300",
          "content-security-policy": "default-src 'none'; sandbox",
        });
        res.end(bytes);
        return;
      }
      const r = getRoute(path, url);
      sendJson(res, r.status, r.body, r.cache ?? "no-store");
      return;
    }
    if (path === "/api/rpc") {
      await postRpc(req, res, ip);
      return;
    }
    const r = path === "/api/picture" ? await postPicture(req, ip) : await postNickname(req, ip);
    sendJson(res, r.status, r.body);
  }

  const inflight = new Set<Promise<unknown>>();
  const server = http.createServer((req, res) => {
    const p = handle(req, res)
      .catch((e: unknown) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (e instanceof HttpError) {
          sendJson(res, e.status, {
            error: e.code,
            message: e.message,
            ...(e.retryAfterS !== undefined ? { retry_after_s: e.retryAfterS } : {}),
          });
          return;
        }
        logger.error("internal_error", { error: e instanceof Error ? e.name : "error" });
        sendJson(res, 500, { error: "internal_error", message: "Something went wrong." });
      })
      .finally(() => {
        inflight.delete(p);
      });
    inflight.add(p);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  // ---- background work
  let relayProbeOk = true; // log a failure once, then again only after a success
  async function probeRelay(): Promise<void> {
    if (!settings.relayEnabled) return;
    const failed = (reason: string): void => {
      if (relayProbeOk) logger.warn("relay_probe_failed", { reason });
      relayProbeOk = false;
    };
    try {
      const r = await fetchFn(RELAY_INFO_URL, { signal: AbortSignal.timeout(5_000) });
      const body = (await r.json()) as {
        fee_payer?: unknown;
        max_cu_price_micro_lamports?: unknown;
        max_cu_limit?: unknown;
      };
      const int = (v: unknown): number | null =>
        typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
      if (r.ok && typeof body.fee_payer === "string") {
        relay = {
          feePayer: body.fee_payer,
          at: now(),
          maxCuPrice: int(body.max_cu_price_micro_lamports),
          maxCuLimit: int(body.max_cu_limit),
        };
        if (!relayProbeOk) logger.info("relay_probe_ok", {});
        relayProbeOk = true;
      } else failed(r.ok ? "no_fee_payer" : `http_${r.status}`);
    } catch (e) {
      /* relay down: stays disabled */
      failed(e instanceof Error ? e.name : "error");
    }
  }

  async function pollOnce(): Promise<void> {
    let s: ChainSnapshot;
    try {
      s = await poller.pollOnce();
    } catch (e) {
      logger.warn("chain_poll_failed", { error: e instanceof Error ? e.name : "error" });
      throw e;
    }
    if (genesisHash === null) {
      try {
        genesisHash = await connection.getGenesisHash();
      } catch {
        /* retried on the next poll */
      }
    }
    readings.refresh();
    rebuildViews(s);
  }

  async function refreshForecasts(): Promise<void> {
    if (!settings.openMeteo) return;
    const s = poller.current();
    if (!s) return;
    const t = Number(s.chainNow);
    const targets: ForecastTarget[] = [];
    for (const [id, { account }] of s.markets) {
      const phase = phaseOf(account, s.chainNow, s.paused);
      if (!FORECAST_PHASES.includes(phase) || t >= Number(account.window_end) + 86_400) continue;
      try {
        const point = forecastPoint(account);
        if (!point) continue;
        targets.push({
          marketId: id,
          point,
          windowStart: Number(account.window_start),
          windowEnd: Number(account.window_end),
          thresholdMm: account.threshold_mm,
          tz: metadata.sources.get(account.source_id)?.tz ?? "UTC",
        });
      } catch (e) {
        logger.warn("forecast_target_failed", {
          market_id: id,
          error: e instanceof Error ? e.message.slice(0, 200) : "error",
        });
      }
    }
    try {
      await forecasts.refreshAll(targets);
    } catch (e) {
      logger.warn("forecast_refresh_failed", { error: e instanceof Error ? e.name : "error" });
    }
  }

  const loops: NodeJS.Timeout[] = [];
  let closed = false;
  function loop(everyMs: number, f: () => Promise<void>, first = everyMs): void {
    const run = (): void => {
      if (closed) return;
      void f()
        .catch(() => undefined)
        .finally(() => {
          if (!closed) loops.push(setTimeout(run, everyMs));
        });
    };
    loops.push(setTimeout(run, first));
  }

  return {
    server,
    indexer,
    async listen(port: number, host = "127.0.0.1"): Promise<number> {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (timers) {
        loop(settings.pollS * 1000, pollOnce, 0);
        loop(RELAY_PROBE_MS, probeRelay, 0);
        loop(60_000, refreshForecasts, 15_000);
        indexer?.start(settings.indexS);
      }
      const addr = server.address();
      return typeof addr === "object" && addr !== null ? addr.port : port;
    },
    pollOnce,
    probeRelay,
    refreshForecasts,
    setMetadata(md: Metadata): void {
      metadata = md;
      const s = poller.current();
      if (s) rebuildViews(s);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const t of loops) clearTimeout(t);
      await indexer?.stop();
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
          server.closeAllConnections();
        });
      }
      await Promise.allSettled([...inflight]);
      indexer?.close();
      db.close();
    },
  };
}

/** docs/webapp.md §2.2 start order: env → config → cluster guard → IDL → program → metadata → DBs → listen. */
export async function startWeb(
  env: Record<string, string | undefined>,
  overrides: {
    logger?: Logger;
    fetch?: typeof globalThis.fetch;
    rpcFetch?: typeof globalThis.fetch;
    now?: () => number;
    timers?: boolean;
  } = {},
): Promise<WebServer & { port: number }> {
  const s = parseWebEnv(env);
  const logger = overrides.logger ?? createLogger({ level: parseLogLevel(s.logLevel) });
  const config = loadConfig(s.configPath);
  const cluster = await assertAllowedCluster({
    rpcUrl: s.rpcUrl,
    configCluster: config.cluster,
    fetch: overrides.rpcFetch,
    logger,
  });
  const coder = createCoder(loadIdl(s.idlPath, config.programId));
  const connection = new Connection(s.rpcUrl as string, {
    commitment: "confirmed",
    fetch: overrides.rpcFetch,
  });
  let program;
  try {
    program = await connection.getAccountInfo(config.programId, "confirmed");
  } catch {
    throw new RefusalError("program", "cannot read the program account");
  }
  if (!program?.executable) throw new RefusalError("program", "no executable account at programId");
  const metadata = loadMetadata({
    sourcesPath: s.sourcesPath,
    lockPath: lockPathFor(s.sourcesPath),
    displayPath: s.displayPath,
    regionsPath: s.regionsPath,
  });
  const readings = createReadingsReader(
    [
      { dir: s.feedDir, kind: "checkers" },
      { dir: s.feedDisplayDir, kind: "recorder" },
    ],
    { now: overrides.now, logger },
  );
  const web = createWebServer({
    connection,
    cluster,
    config,
    coder,
    metadata,
    readings,
    settings: s,
    fetch: overrides.fetch,
    rpcFetch: overrides.rpcFetch,
    now: overrides.now,
    logger,
    timers: overrides.timers,
  });
  const port = await web.listen(s.port, s.host);
  return Object.assign(web, { port });
}

/** SIGHUP reload: new metadata, or keep the old on any error. */
export function reloadMetadata(web: WebServer, s: WebSettings, logger: Logger): void {
  try {
    web.setMetadata(
      loadMetadata({
        sourcesPath: s.sourcesPath,
        lockPath: lockPathFor(s.sourcesPath),
        displayPath: s.displayPath,
        regionsPath: s.regionsPath,
      }),
    );
    logger.info("metadata_reloaded");
  } catch (e) {
    logger.error("metadata_reload_failed", { error: e instanceof Error ? e.message : String(e) });
  }
}
