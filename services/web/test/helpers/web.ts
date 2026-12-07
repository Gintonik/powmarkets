// Shared helpers for services/web tests: IDL coder, market/config fixtures, a stub chain RPC that
// answers what the snapshot poller needs, a fake upstream for /api/rpc, and a test server builder.
// No real network: every server listens on 127.0.0.1 and every fetch is injected.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createCoder, loadIdl, type PowCoder } from "../../../common/src/idl.ts";
import { loadConfig, type PowConfig } from "../../../common/src/config.ts";
import type { MarketAccount } from "../../../common/src/types.ts";
import { createLogger, type Logger } from "../../../common/src/log.ts";
import { IDL_PATH, PROGRAM_ID, CLOCK_SYSVAR_ID } from "../../../common/test/helpers/env.ts";
import {
  encodeConfig,
  encodeMarket,
  type MarketFields,
} from "../../../common/test/fixtures/builder.ts";
import { pdas } from "../../../common/test/helpers/program.ts";
import { startStubRpc, RpcFailure, type StubRpc } from "../../../common/test/helpers/rpc-stub.ts";
import {
  captureLog,
  writeConfigFile,
  type CapturedLog,
} from "../../../common/test/helpers/misc.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";

export const coder: PowCoder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
export const USDC_MINT = new PublicKey("7FvZntAm1rzddBjZwfuKRwG63AnynFyFRE5mKcjrhPNU");

/** A manually driven clock (ms). Starts at 2026-12-01T00:00:00Z. */
export class TestClock {
  ms: number;
  constructor(startMs = Date.UTC(2026, 11, 1)) {
    this.ms = startMs;
  }
  now = (): number => this.ms;
  get s(): number {
    return Math.floor(this.ms / 1000);
  }
  advanceSeconds(s: number): void {
    this.ms += s * 1000;
  }
}

// ---------------------------------------------------------------- rules (imported from the oracle)

/** Shape of oracle/src/rules.ts `RulesInput` (2026-11-30). */
export interface RulesInput {
  marketId: bigint;
  resort: string;
  thresholdMm: number;
  windowStart: bigint;
  windowEnd: bigint;
  tz: string;
  sourceId: number;
  sourceName: string;
  sourceUrl: string;
  disputeWindowS: bigint;
  disputeBond: bigint;
  /** v3 rules (source with a backup source): the backup's id, rules name and URL. Absent → v2 text. */
  backup?: { sourceId: number; sourceName: string; sourceUrl: string };
}

/**
 * The oracle's own pure builder (imported, never copied: docs/webapp.md §3.3). Loaded lazily so test
 * files that do not need it still load while oracle/src/rules.ts is missing.
 */
export async function oracleRules(): Promise<typeof import("../../../../oracle/src/rules.ts")> {
  return import("../../../../oracle/src/rules.ts");
}

// ---------------------------------------------------------------- sources and display

export interface TestSource {
  id: number;
  key: string;
  status: "recording" | "enabled" | "retired";
  kind: "resort_report" | "station";
  resort: string;
  region: string;
  name: string;
  publisher: string;
  url: string;
  tz: string;
  units: "cm" | "in";
  day: { tz: string; ends_at: string; label: "end" | "start" };
  /** sources.yaml id of this source's backup (v3 rules). */
  backup_id?: number;
}

export function source(id: number, over: Partial<TestSource> = {}): TestSource {
  return {
    id,
    key: `src-${id}`,
    status: "enabled",
    kind: "resort_report",
    resort: "Alta",
    region: "Utah",
    name: `Alta official snow report ${id}`,
    publisher: "Alta Ski Area",
    url: `https://example.test/alta-${id}`,
    tz: "America/Denver",
    units: "in",
    day: { tz: "America/Denver", ends_at: "06:00", label: "end" },
    ...over,
  };
}

/** oracle/display.yaml entry (design update): keyed by source_id. */
export interface TestDisplay {
  name: string;
  url: string;
  field_label: string | null;
  place: string | null;
  region: string | null;
  lat: number | null;
  lon: number | null;
  elevation_m: number | null;
  units_hint: "us" | "metric";
}

export function display(over: Partial<TestDisplay> = {}): TestDisplay {
  return {
    name: "Alta",
    url: "https://example.test/alta",
    field_label: '"New snow 24 hrs" at the Alta snow study plot',
    place: "Utah, USA",
    region: "Utah",
    lat: 40.588,
    lon: -111.638,
    elevation_m: 3200,
    units_hint: "us",
    ...over,
  };
}

// ---------------------------------------------------------------- markets

export const T0 = 1_796_083_200n; // 2026-12-01T00:00:00Z
/** 2026-12-02T13:00:00Z = 06:00 MST, a measuring-day boundary of source 7. */
export const WINDOW0 = T0 + 86_400n + 13n * 3_600n;

export function marketFields(id: bigint, over: Partial<MarketFields> = {}): MarketFields {
  return {
    marketId: id,
    resort: "Alta",
    thresholdMm: 300,
    // aligned to source 7's measuring day (ends 06:00 America/Denver = 13:00Z in December), so the
    // oracle's windowDays gives three days
    windowStart: WINDOW0,
    windowEnd: WINDOW0 + 3n * 86_400n,
    sourceId: 7,
    rulesHash: new Uint8Array(32),
    openingPBps: 4600,
    lowConfidence: false,
    feeBps: 200,
    protocolFeeShareBps: 2500,
    disputeWindow: 43_200n,
    disputeBond: 5_000_000n,
    status: "Trading",
    y: 1_000_000_000n,
    n: 852_000_000n,
    totalShares: 1_000_000_000n,
    outcome: null,
    reportOutcome: null,
    reportValueMm: 0,
    reportObservedUntil: 0n,
    reportRawDataHash: new Uint8Array(32),
    lastReportNonce: 0n,
    proposedAt: 0n,
    disputeDeadline: 0n,
    disputer: PublicKey.default,
    disputedAt: 0n,
    bumps: {
      bump: 255,
      yesMint: 255,
      noMint: 255,
      lpMint: 255,
      vault: 255,
      poolYes: 255,
      poolNo: 255,
      bondEscrow: 255,
    },
    ...over,
  };
}

/** Same market as a decoded `MarketAccount` (for pure functions). */
export async function marketAccount(
  id: bigint,
  over: Partial<MarketFields> = {},
): Promise<MarketAccount> {
  return coder.decodeMarket(await encodeMarket(marketFields(id, over)));
}

/**
 * RulesInput for a market and its sources.yaml entry. When the source has a `backup_id`, the backup
 * (looked up in `all`, else the default fixture `source(id)`) is passed, giving v3 rules text; with
 * `{ v2: true }` it is left out, giving the v2 text of a market created before the backup existed.
 */
export function rulesInputOf(
  f: MarketFields,
  s: TestSource,
  o: { all?: Map<number, TestSource>; v2?: boolean } = {},
): RulesInput {
  const input: RulesInput = {
    marketId: f.marketId,
    resort: f.resort,
    thresholdMm: f.thresholdMm,
    windowStart: f.windowStart,
    windowEnd: f.windowEnd,
    tz: s.tz,
    sourceId: f.sourceId,
    sourceName: s.name,
    sourceUrl: s.url,
    disputeWindowS: f.disputeWindow,
    disputeBond: f.disputeBond,
  };
  if (s.backup_id !== undefined && o.v2 !== true) {
    const b = o.all?.get(s.backup_id) ?? source(s.backup_id);
    input.backup = { sourceId: b.id, sourceName: b.name, sourceUrl: b.url };
  }
  return input;
}

/** The rules hash the oracle's builder gives for this market and source (v3 when it has a backup). */
export async function hashFor(
  f: MarketFields,
  s: TestSource,
  o: { all?: Map<number, TestSource>; v2?: boolean } = {},
): Promise<Uint8Array> {
  const r = await oracleRules();
  return r.rulesHash(r.buildRulesText(rulesInputOf(f, s, o)));
}

/**
 * Seasonal region fixture (docs/webapp.md §3.8; config/regions.yaml field, final 2026-11-30):
 * `season: { from: "MM-DD", to: "MM-DD" }`, UTC dates, inclusive at both ends, from > to wraps the year,
 * no `season` key = in season all year. How regions reach `Metadata` (`regions` here) is assumed.
 */
export interface TestRegion {
  code: string;
  name: string;
  season?: { from: string; to: string };
}
export const REGIONS: TestRegion[] = [
  { code: "alps", name: "Alps", season: { from: "11-01", to: "04-30" } },
  { code: "rockies", name: "Rockies", season: { from: "11-01", to: "04-30" } },
  { code: "andes", name: "Andes", season: { from: "06-01", to: "10-15" } },
  { code: "nowhere", name: "Always" /* no season key: all year */ },
];

/** `Metadata` (TEST-CONTRACT metadata.ts) plus the ASSUMED `regions` list for GET /api/regions. */
export function metadata(
  sources: Map<number, TestSource> = new Map([[7, source(7)]]),
  displays: Map<number, TestDisplay> = new Map([[7, display()]]),
  regions: TestRegion[] = REGIONS,
): { sources: Map<number, TestSource>; display: Map<number, TestDisplay>; regions: TestRegion[] } {
  return { sources, display: displays, regions };
}

/** A readings reader stand-in: `current(sourceId)` returns the injected parsed feed (or null). */
export function fakeReadings(feeds: Map<number, unknown> = new Map()) {
  return {
    refresh: () => undefined,
    current: (sourceId: number) => feeds.get(sourceId) ?? null,
  };
}

// ---------------------------------------------------------------- stub chain RPC

export interface ChainState {
  chainNow: bigint;
  slot: number;
  paused: boolean;
  /** Raw market account datas (already encoded), keyed by address. */
  markets: { address: PublicKey; data: Buffer }[];
  /** Fail every getProgramAccounts call. */
  failPrograms?: boolean;
  /** Program account executable (start check). */
  programExecutable?: boolean;
  genesis?: string;
  /** Indexer view (§4.3): finalized slot, program signatures oldest first, jsonParsed txs, token holdings. */
  finalizedSlot?: number;
  sigs?: { signature: string; slot: number; err: unknown }[];
  /** jsonParsed transactions by signature (PublicKey values serialise to base58 through toJSON). */
  txs?: Map<string, unknown>;
  /** token accounts per mint (base58): owner and amount; served for getProgramAccounts(Token program). */
  holdings?: Map<string, { owner: PublicKey; amount: bigint }[]>;
  holdingsSlot?: number;
}

/** 165-byte SPL token account: mint, owner, amount (u64 LE at 64), state initialized. */
export function tokenAccountData(mint: PublicKey, owner: PublicKey, amount: bigint): Buffer {
  const b = Buffer.alloc(165);
  mint.toBuffer().copy(b, 0);
  owner.toBuffer().copy(b, 32);
  b.writeBigUInt64LE(amount, 64);
  b[108] = 1;
  return b;
}
const TOKEN_PROGRAM_B58 = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

function acct(data: Buffer, owner: PublicKey, executable = false) {
  return {
    data: [data.toString("base64"), "base64"],
    executable,
    lamports: 1_000_000_000,
    owner: owner.toBase58(),
    rentEpoch: 0,
    space: data.length,
  };
}

export function clockData(chainNow: bigint, slot: number): Buffer {
  const b = Buffer.alloc(40);
  b.writeBigUInt64LE(BigInt(slot), 0);
  b.writeBigInt64LE(chainNow - 1000n, 8);
  b.writeBigUInt64LE(700n, 16);
  b.writeBigUInt64LE(701n, 24);
  b.writeBigInt64LE(chainNow, 32);
  return b;
}

export async function configData(paused: boolean): Promise<Buffer> {
  return encodeConfig({
    admin: ADMIN.publicKey,
    usdcMint: USDC_MINT,
    feeBps: 200,
    protocolFeeShareBps: 2500,
    oracleSigners: [ORACLE1.publicKey, ORACLE2.publicKey],
    threshold: 2,
    disputeWindow: 43_200n,
    disputeBond: 5_000_000n,
    paused,
    nextMarketId: 100n,
    bump: 255,
    feeVaultBump: 255,
  });
}

export const ADMIN = Keypair.generate();
export const ORACLE1 = Keypair.generate();
export const ORACLE2 = Keypair.generate();
export const FAUCET_WALLET = Keypair.generate();
export const KEEPER = Keypair.generate();
export const MINT_AUTHORITY = Keypair.generate();

/** A stub RPC on 127.0.0.1 serving the chain state; `state` may be mutated between polls. */
export async function startChainStub(state: ChainState): Promise<StubRpc & { state: ChainState }> {
  const stub = await startStubRpc(async (method, params) => {
    const ctx = { slot: state.slot };
    switch (method) {
      case "getGenesisHash":
        return state.genesis ?? "LocalGenesis1111111111111111111111111111111";
      case "getSlot": {
        const c = params[0] as { commitment?: string } | undefined;
        return c?.commitment === "finalized" ? (state.finalizedSlot ?? state.slot) : state.slot;
      }
      case "getSignaturesForAddress": {
        const o = (params[1] ?? {}) as { limit?: number; before?: string; until?: string };
        const newestFirst = [...(state.sigs ?? [])].reverse();
        let start = 0;
        if (o.before !== undefined)
          start = newestFirst.findIndex((x) => x.signature === o.before) + 1;
        const out = [];
        for (let i = start; i < newestFirst.length && out.length < (o.limit ?? 1000); i++) {
          const x = newestFirst[i]!;
          if (x.signature === o.until) break;
          out.push({
            signature: x.signature,
            slot: x.slot,
            err: x.err,
            memo: null,
            blockTime: 1_796_000_000,
            confirmationStatus: "finalized",
          });
        }
        return out;
      }
      case "getTransaction": {
        const t = state.txs?.get(params[0] as string);
        return t === undefined ? null : JSON.parse(JSON.stringify(t));
      }
      case "getProgramAccounts": {
        if (state.failPrograms) return new RpcFailure(-32603, "stub: internal error");
        if (params[0] === TOKEN_PROGRAM_B58) {
          const cfg = params[1] as { filters?: { memcmp?: { offset: number; bytes: string } }[] };
          const mint = cfg.filters?.find((f) => f.memcmp?.offset === 0)?.memcmp?.bytes ?? "";
          const value = (state.holdings?.get(mint) ?? []).map((h) => ({
            pubkey: Keypair.generate().publicKey.toBase58(),
            account: acct(
              tokenAccountData(new PublicKey(mint), h.owner, h.amount),
              new PublicKey(TOKEN_PROGRAM_B58),
            ),
          }));
          return { context: { slot: state.holdingsSlot ?? state.slot }, value };
        }
        const list = state.markets.map((m) => ({
          pubkey: m.address.toBase58(),
          account: acct(m.data, PROGRAM_ID),
        }));
        const cfg = params[1] as { withContext?: boolean } | undefined;
        return cfg?.withContext ? { context: ctx, value: list } : list;
      }
      case "getMultipleAccounts": {
        const keys = params[0] as string[];
        const value = await Promise.all(keys.map((k) => accountFor(k)));
        return { context: ctx, value };
      }
      case "getAccountInfo":
        return { context: ctx, value: await accountFor(params[0] as string) };
      default:
        return new RpcFailure(-32601, `stub: method ${method} not implemented`);
    }
  });
  async function accountFor(k: string): Promise<unknown> {
    if (k === CLOCK_SYSVAR_ID.toBase58())
      return acct(
        clockData(state.chainNow, state.slot),
        new PublicKey("Sysvar1111111111111111111111111111111111111"),
      );
    if (k === pdas.config()[0].toBase58()) return acct(await configData(state.paused), PROGRAM_ID);
    if (k === PROGRAM_ID.toBase58())
      return state.programExecutable === false
        ? null
        : acct(
            Buffer.alloc(36),
            new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
            true,
          );
    const m = state.markets.find((x) => x.address.toBase58() === k);
    return m ? acct(m.data, PROGRAM_ID) : null;
  }
  return Object.assign(stub, { state });
}

export async function encodedMarket(id: bigint, over: Partial<MarketFields> = {}) {
  return { address: pdas.market(id)[0], data: await encodeMarket(marketFields(id, over)) };
}

// ---------------------------------------------------------------- config file

export function writeLocalConfig(dir: string, cluster = "localnet"): string {
  return writeConfigFile(
    dir,
    {
      cluster,
      powusdMint: USDC_MINT,
      powusdMintAuthority: MINT_AUTHORITY.publicKey,
      admin: ADMIN.publicKey,
      oracleSigners: [ORACLE1.publicKey, ORACLE2.publicKey],
      oracleThreshold: 2,
      faucetWallet: FAUCET_WALLET.publicKey,
      keeper: KEEPER.publicKey,
    },
    `web-${cluster}.json`,
  );
}

// ---------------------------------------------------------------- fake upstream (for /api/rpc)

export type UpstreamReply =
  | { kind: "json"; status?: number; body: unknown; headers?: Record<string, string> }
  | { kind: "raw"; status: number; text: string; headers?: Record<string, string> }
  | { kind: "hang" };

export interface FakeUpstream {
  url: string;
  requests: { path: string; body: string; headers: IncomingMessage["headers"] }[];
  reply: (req: { method: string; id: unknown; body: unknown }) => UpstreamReply;
  releaseHanging(): void;
  close(): Promise<void>;
}

export async function startFakeUpstream(): Promise<FakeUpstream> {
  const hanging: ServerResponse[] = [];
  const up: FakeUpstream = {
    url: "",
    requests: [],
    reply: (r) => ({
      kind: "json",
      body: { jsonrpc: "2.0", id: r.id, result: "ok-from-upstream" },
    }),
    releaseHanging: () => {
      for (const h of hanging.splice(0))
        h.writeHead(200, { "content-type": "application/json" }).end(
          '{"jsonrpc":"2.0","id":1,"result":1}',
        );
    },
    close: async () => {
      for (const h of hanging.splice(0)) h.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) =>
        server.close(() => {
          r();
        }),
      );
    },
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      up.requests.push({ path: req.url ?? "", body, headers: req.headers });
      let parsed: { method?: string; id?: unknown } = {};
      try {
        parsed = JSON.parse(body) as typeof parsed;
      } catch {
        /* keep {} */
      }
      const r = up.reply({ method: parsed.method ?? "", id: parsed.id, body: parsed });
      if (r.kind === "hang") {
        hanging.push(res);
        return;
      }
      if (r.kind === "raw") {
        res.writeHead(r.status, { "content-type": "text/plain", ...(r.headers ?? {}) }).end(r.text);
        return;
      }
      res
        .writeHead(r.status ?? 200, { "content-type": "application/json", ...(r.headers ?? {}) })
        .end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  up.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return up;
}

// ---------------------------------------------------------------- HTTP client

export interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
  json: unknown;
  text: string;
}

export async function http(
  port: number,
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d.toString()));
        res.on("end", () => {
          let json: unknown = null;
          try {
            json = text ? (JSON.parse(text) as unknown) : null;
          } catch {
            json = null;
          }
          const body =
            json !== null && typeof json === "object" && !Array.isArray(json)
              ? (json as Record<string, unknown>)
              : {};
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json, text });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function postJson(
  port: number,
  path: string,
  value: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return http(port, "POST", path, JSON.stringify(value), {
    "content-type": "application/json",
    ...headers,
  });
}

export function assertErrorShape(
  r: Reply,
  status: number,
  code: string,
  assertEq: (a: unknown, b: unknown, m?: string) => void,
): void {
  assertEq(r.status, status, r.text);
  assertEq(r.body.error, code, r.text);
  assertEq(typeof r.body.message, "string", r.text);
}

// ---------------------------------------------------------------- test web server

export const SECRET_KEY = "SECRETKEY123abc";
export const UPSTREAM_HOST = "devnet.helius-rpc.example";
export const RPC_URL_WITH_KEY = `https://${UPSTREAM_HOST}/?api-key=${SECRET_KEY}`;

export interface TestWebOptions {
  chain: ChainState;
  clock?: TestClock;
  env?: Record<string, string>;
  sources?: Map<number, TestSource>;
  display?: Map<number, TestDisplay>;
  regions?: TestRegion[];
  readings?: ReturnType<typeof fakeReadings>;
  fetch?: typeof globalThis.fetch;
  rpcFetch?: typeof globalThis.fetch;
  blockedWords?: string[];
}

export interface TestWeb {
  port: number;
  web: {
    server: import("node:http").Server;
    pollOnce(): Promise<void>;
    refreshForecasts(): Promise<void>;
    indexer: { runCycle(): Promise<unknown> } | null;
    close(): Promise<void>;
  };
  stub: StubRpc & { state: ChainState };
  log: CapturedLog;
  clock: TestClock;
  dir: string;
  close(): Promise<void>;
}

/** Base env for parseWebEnv in tests (DB in a temp dir, port 0, indexer and Open-Meteo off). */
export function baseEnv(dir: string, over: Record<string, string> = {}): Record<string, string> {
  const words = join(dir, "blocked-words.txt");
  writeFileSync(words, "badword\n");
  const hidden = join(dir, "hidden-markets.txt");
  writeFileSync(hidden, "# none\n");
  return {
    RPC_URL: RPC_URL_WITH_KEY,
    POW_CONFIG: writeLocalConfig(dir),
    POW_IDL: IDL_PATH,
    WEB_ORIGIN: "https://pow.markets",
    WEB_DB_DIR: dir,
    WEB_PORT: "0",
    WEB_INDEXER: "0",
    WEB_OPEN_METEO: "0",
    WEB_BLOCKED_WORDS: words,
    WEB_HIDDEN_MARKETS: hidden,
    WEB_FEED_DIR: dir,
    // §13 ruling 6: an https WEB_ORIGIN requires WEB_TRUST_PROXY=1 (pow-web sits behind Caddy).
    WEB_TRUST_PROXY: "1",
    ...over,
  };
}

/**
 * Builds the server through `createWebServer` with injected `metadata` (sources + display + the assumed
 * `regions`) and a fake `readings` reader, as services/web/TEST-CONTRACT.md `WebDeps`.
 */
export async function startTestWeb(o: TestWebOptions): Promise<TestWeb> {
  const { createWebServer } = await import("../../src/server.ts");
  const { parseWebEnv } = await import("../../src/settings.ts");
  const dir = makeTmpDir("web");
  const clock = o.clock ?? new TestClock();
  const log = captureLog();
  const stub = await startChainStub(o.chain);
  const env = baseEnv(dir, o.env ?? {});
  if (o.blockedWords) writeFileSync(env.WEB_BLOCKED_WORDS!, o.blockedWords.join("\n") + "\n");
  const settings = parseWebEnv(env);
  const config: PowConfig = loadConfig(env.POW_CONFIG!);
  const logger: Logger = createLogger({ level: "debug", write: log.write });
  const web = createWebServer({
    connection: new Connection(stub.url, "confirmed"),
    cluster: "localnet",
    config,
    coder,
    metadata: metadata(o.sources, o.display, o.regions),
    readings: o.readings ?? fakeReadings(),
    settings,
    fetch: o.fetch ?? (() => Promise.reject(new Error("no network in unit tests"))),
    rpcFetch: o.rpcFetch ?? (() => Promise.reject(new Error("no network in unit tests"))),
    now: clock.now,
    logger,
    timers: false,
  } as never) as TestWeb["web"] & { listen(port: number, host?: string): Promise<number> };
  const port = await web.listen(0, "127.0.0.1");
  return {
    port,
    web,
    stub,
    log,
    clock,
    dir,
    close: async () => {
      await web.close();
      await stub.close();
    },
  };
}

/** A default chain: three markets (ids 3, 12, 5) in different states, all with matching rules. */
export async function defaultChain(over: Partial<ChainState> = {}): Promise<ChainState> {
  const s7 = source(7);
  const f12 = marketFields(12n);
  const f3 = marketFields(3n, {
    status: "Finalized",
    outcome: "Yes",
    reportOutcome: "Yes",
    reportValueMm: 410,
  });
  const f5 = marketFields(5n, { status: "Created", y: 0n, n: 0n, totalShares: 0n });
  for (const f of [f12, f3, f5]) f.rulesHash = await hashFor(f, s7);
  return {
    chainNow: T0,
    slot: 312_345_678,
    paused: false,
    markets: await Promise.all(
      [f12, f3, f5].map(async (f) => ({
        address: pdas.market(f.marketId)[0],
        data: await encodeMarket(f),
      })),
    ),
    ...over,
  };
}

export const FOREVER = 1_000_000;

/** Like defaultChain but without the oracle's rules hash (rules_status mismatch); no oracle import. */
export async function plainChain(
  fields: Partial<MarketFields>[] = [{ marketId: 12n }],
  over: Partial<ChainState> = {},
): Promise<ChainState> {
  return {
    chainNow: T0,
    slot: 312_345_678,
    paused: false,
    markets: await Promise.all(
      fields.map(async (f) => {
        const m = marketFields(f.marketId ?? 12n, f);
        return { address: pdas.market(m.marketId)[0], data: await encodeMarket(m) };
      }),
    ),
    ...over,
  };
}
