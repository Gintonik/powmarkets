// Harness for the relay HTTP tests: a FakeChain behind a stub RPC whose URL carries a secret path
// and query (like a Helius URL), a manual clock, captured logs, and helpers to submit and to
// inspect the `txs` table (docs/relay.md §6).
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Connection, type Keypair, type VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { loadConfig } from "../../../common/src/config.ts";
import { createLogger } from "../../../common/src/log.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import {
  captureLog,
  configJson,
  writeJson,
  type CapturedLog,
} from "../../../common/test/helpers/misc.ts";
import { http, TestClock, type Reply } from "../../../faucet/test/helpers/client.ts";
import { startFakeChain, type FakeChain } from "./fake-chain.ts";
import {
  ADMIN,
  FAUCET_WALLET,
  KEEPER,
  MINT_AUTHORITY,
  ORACLE1,
  ORACLE2,
  RELAY,
  USDC_MINT,
  b64,
  coder,
} from "./tx.ts";
import type { MarketFields } from "../../../common/test/fixtures/builder.ts";
import * as serverMod from "../../src/server.ts";

export { http, TestClock, serverMod, type Reply };

export type ServerModule = typeof serverMod;

/** Secret parts of the RPC URL: never in a log line, error body or thrown message. */
export const RPC_SECRET_PATH = "rpcsecretpathZQ7";
export const RPC_SECRET_QUERY = "apikeysecretXK93";

export interface RelaySettingsOver {
  maxCuPrice?: number;
  maxSlippageBps?: number;
  minLamports?: number;
  dailyCapLamports?: number;
  walletTxPerDay?: number;
  walletAtaPerDay?: number;
  ipTxPerDay?: number;
  ipAtaPerDay?: number;
  /** §13 ruling 16 (field names chosen by the tests; env RELAY_IP_REFUSED_PER_DAY etc.) */
  ipRefusedPerDay?: number;
  walletRefusedPerDay?: number;
  globalSubmitsPer10s?: number;
}

export interface TestRelay {
  port: number;
  chain: FakeChain;
  clock: TestClock;
  log: CapturedLog;
  dbPath: string;
  rpcUrl: string;
  server: { close(): Promise<void>; sweep(): Promise<void> };
  submit(tx: VersionedTransaction | string, ip?: string): Promise<Reply>;
  rows(): TxRow[];
  close(): Promise<void>;
}

export interface TxRow {
  id: number;
  created_at: number;
  wallet: string;
  ip: string;
  status: string;
  signature: string | null;
  last_valid_block_height: number | null;
  ix_names: string | null;
  ata_creates: number | null;
  max_cost_lamports: number | null;
  actual_cost_lamports: number | null;
  error: string | null;
}

export function writeRelayConfig(dir: string, extra: Record<string, string> = {}): string {
  return writeJson(dir, `cfg-${Math.random().toString(36).slice(2)}.json`, {
    ...configJson({
      cluster: "localnet",
      powusdMint: USDC_MINT,
      powusdMintAuthority: MINT_AUTHORITY.publicKey,
      admin: ADMIN.publicKey,
      oracleSigners: [ORACLE1.publicKey, ORACLE2.publicKey],
      oracleThreshold: 2,
      faucetWallet: FAUCET_WALLET.publicKey,
      keeper: KEEPER.publicKey,
    }),
    ...extra,
  });
}

let counter = 0;

export async function startTestRelay(
  o: {
    settings?: RelaySettingsOver;
    clock?: TestClock;
    markets?: MarketFields[];
    chain?: FakeChain;
    dbPath?: string;
    relay?: Keypair;
    log?: CapturedLog;
  } = {},
): Promise<TestRelay> {
  const dir = makeTmpDir("relay-http");
  const chain = o.chain ?? (await startFakeChain(o.markets));
  const clock = o.clock ?? new TestClock();
  const log = o.log ?? captureLog();
  const dbPath = o.dbPath ?? join(dir, `relay-${counter++}.sqlite`);
  const rpcUrl = `${chain.stub.url}/${RPC_SECRET_PATH}?api-key=${RPC_SECRET_QUERY}`;
  chain.errorEcho = rpcUrl;
  const server = serverMod.createRelayServer({
    connection: new Connection(rpcUrl, "confirmed"),
    cluster: "localnet",
    config: loadConfig(writeRelayConfig(dir)),
    coder,
    relay: o.relay ?? RELAY,
    dbPath,
    now: clock.now,
    trustProxy: true,
    logger: createLogger({ level: "debug", write: log.write }),
    sweepIntervalMs: 0,
    settings: o.settings ?? {},
  });
  const port = await server.listen(0, "127.0.0.1");
  return {
    port,
    chain,
    clock,
    log,
    dbPath,
    rpcUrl,
    server,
    submit: (tx, ip = "203.0.113.10") =>
      http(port, "POST", "/submit", JSON.stringify({ tx: typeof tx === "string" ? tx : b64(tx) }), {
        "content-type": "application/json",
        "x-forwarded-for": ip,
      }),
    rows: () => {
      const db = new DatabaseSync(dbPath);
      try {
        return db.prepare("SELECT * FROM txs ORDER BY id").all() as unknown as TxRow[];
      } finally {
        db.close();
      }
    },
    close: async () => {
      await server.close();
      if (!o.chain) await chain.stub.close();
    },
  };
}

export const COUNTED = new Set(["reserved", "pending", "landed", "failed_onchain"]);

export function assertError(
  r: { status: number; body: Record<string, unknown>; text: string },
  status: number,
  code: string,
  reason?: string,
): void {
  assert.equal(r.status, status, r.text);
  assert.equal(r.body.error, code, r.text);
  assert.equal(typeof r.body.message, "string", r.text);
  assert.ok((r.body.message as string).length > 0, r.text);
  if (reason !== undefined) assert.equal(r.body.reason, reason, r.text);
}

/** Every textual form of a secret key that could leak (docs/relay.md §5). */
export function secretForms(kp: Keypair): string[] {
  const sk = Buffer.from(kp.secretKey);
  const seed = sk.subarray(0, 32);
  return [
    bs58.encode(sk),
    sk.toString("base64"),
    sk.toString("hex"),
    bs58.encode(seed),
    seed.toString("base64"),
    seed.toString("hex"),
    Array.from(sk.subarray(0, 12)).join(","),
    Array.from(sk.subarray(0, 12)).join(", "),
  ];
}

/** Fails when any text contains the relay secret or the RPC URL path/query. */
export function assertNoSecrets(texts: string[], kp: Keypair = RELAY): void {
  const forms = [...secretForms(kp), RPC_SECRET_PATH, RPC_SECRET_QUERY];
  for (const t of texts)
    for (const f of forms)
      assert.ok(!t.includes(f), `secret leaked (${f.slice(0, 6)}…) in: ${t.slice(0, 300)}`);
}
