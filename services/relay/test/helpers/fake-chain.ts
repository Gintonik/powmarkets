// In-memory chain behind a JSON-RPC stub on 127.0.0.1 (no network). The relay gets a real web3.js
// Connection pointed at it, so the tests do not depend on which Connection methods the relay uses.
// It serves exactly the calls docs/relay.md §3 implies: getMultipleAccounts / getAccountInfo
// (Config, markets, ATAs, the relay), getBalance, isBlockhashValid, getFeeForMessage,
// getMinimumBalanceForRentExemption, simulateTransaction, sendTransaction, getSignatureStatuses,
// getTransaction, getBlockHeight, getLatestBlockhash, getGenesisHash.
import {
  ComputeBudgetProgram,
  PublicKey,
  VersionedMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  HANG,
  HttpFailure,
  RpcFailure,
  type StubRpc,
} from "../../../common/test/helpers/rpc-stub.ts";
import { rentExempt, tokenAccount } from "../../../common/test/fixtures/builder.ts";
import { ATA_PROGRAM_ID, PROGRAM_ID, SYSTEM_PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import {
  BLOCKHASH,
  CONFIG_PDA,
  FIELDS_A,
  FIELDS_B,
  RELAY,
  RENT_165,
  USDC_MINT,
  ata,
  configData,
  marketData,
} from "./tx.ts";
import { pdas } from "../../../common/test/helpers/program.ts";
import type { MarketFields } from "../../../common/test/fixtures/builder.ts";

export const LIGHTHOUSE_PROGRAM = new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");
export const LIGHTHOUSE_PROGRAMDATA = new PublicKey("CJ5WEjifs4d77pEA9DpewppByFjHcAkNv3YYSuSoDk7c");
export const LIGHTHOUSE_REVIEWED_SLOT = 331_168_540n;
export const LOCAL_GENESIS = "LocalGenesis1111111111111111111111111111111";
export const SIG_FEE = 5_000;
export const LAMPORTS_PER_SOL = 1_000_000_000;

export interface Acct {
  lamports: number;
  owner: PublicKey;
  data: Buffer;
  executable?: boolean;
}

export type SimMode =
  | { kind: "ok"; units?: number | null; extraDrain?: number }
  | { kind: "err"; err: unknown; logs?: string[]; units?: number }
  /** The result has no account for the fee payer (§13 ruling 27). */
  | { kind: "no_account" }
  /** A result web3.js cannot parse. */
  | { kind: "malformed" };

export type Failure = "rpc" | "http" | "hang";

export interface SentTx {
  raw: Buffer;
  tx: VersionedTransaction;
  signature: string;
}

export interface SimCall {
  raw: Buffer;
  tx: VersionedTransaction;
  config: Record<string, unknown>;
}

export interface LandedStatus {
  err: unknown;
  slot: number;
  /** Lamports the relay actually lost (meta pre − post of account 0). Default: the fee. */
  relayCost?: number;
}

export class FakeChain {
  accounts = new Map<string, Acct>();
  validBlockhashes = new Set<string>([BLOCKHASH]);
  blockHeight = 1_000;
  slot = 5_000;
  genesis = LOCAL_GENESIS;
  relayLamports = 10 * LAMPORTS_PER_SOL;
  sim: SimMode = { kind: "ok" };
  /** sendTransaction behaviour: accept, reject definitively (preflight), or fail ambiguously. */
  send: "ok" | "preflight_reject" | "preflight_blockhash" | "http_500" = "ok";
  /** Simulation results consumed one per call before `sim` applies (e.g. fail once, then ok). */
  simQueue: SimMode[] = [];
  /** isBlockhashValid answers consumed one per call before `validBlockhashes` applies. */
  blockhashAnswers: (boolean | null)[] = [];
  /** Delay (ms) before answering a method. */
  delayMs = new Map<string, number>();
  /** Called once before a method is answered (then removed). */
  before = new Map<string, () => void>();
  /** Calls of a method currently being answered, and the most seen at once. */
  inFlight = new Map<string, number>();
  maxInFlight = new Map<string, number>();
  fail = new Map<string, Failure>();
  /** Text placed in every RPC error message (to check the relay never echoes it). */
  errorEcho = "";
  sent: SentTx[] = [];
  simulated: SimCall[] = [];
  /** Landed transactions by signature; absent = not found. */
  landed = new Map<string, LandedStatus>();
  stub!: StubRpc;

  async init(markets: MarketFields[] = [FIELDS_A, FIELDS_B]): Promise<this> {
    this.accounts.set(CONFIG_PDA.toBase58(), {
      lamports: rentExempt(265),
      owner: PROGRAM_ID,
      data: await configData(),
    });
    for (const f of markets) await this.putMarket(f);
    this.setLighthouse({});
    this.accounts.set(PROGRAM_ID.toBase58(), {
      lamports: 1,
      owner: new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
      data: Buffer.alloc(36),
      executable: true,
    });
    return this;
  }

  /**
   * The Lighthouse program and its programdata (§13 ruling 34), upgradeable-loader layouts:
   * Program = u32 tag 2 ‖ programdata address; ProgramData = u32 tag 3 ‖ u64 deploy slot ‖
   * Option<authority> ‖ ELF. Defaults: the real devnet ids and the reviewed slot 331168540.
   */
  setLighthouse(o: { slot?: bigint; owner?: PublicKey; programData?: PublicKey }): void {
    const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
    const pointsAt = o.programData ?? LIGHTHOUSE_PROGRAMDATA;
    const prog = Buffer.alloc(36);
    prog.writeUInt32LE(2, 0);
    pointsAt.toBuffer().copy(prog, 4);
    this.accounts.set(LIGHTHOUSE_PROGRAM.toBase58(), {
      lamports: 1_141_440,
      owner: o.owner ?? loader,
      data: prog,
      executable: true,
    });
    const pd = Buffer.alloc(45 + 64);
    pd.writeUInt32LE(3, 0);
    pd.writeBigUInt64LE(o.slot ?? LIGHTHOUSE_REVIEWED_SLOT, 4);
    pd.writeUInt8(0, 12); // upgrade authority: None
    for (const key of new Set([LIGHTHOUSE_PROGRAMDATA.toBase58(), pointsAt.toBase58()]))
      this.accounts.set(key, { lamports: 2_000_000, owner: loader, data: Buffer.from(pd) });
  }

  async putMarket(f: MarketFields): Promise<void> {
    this.accounts.set(pdas.market(f.marketId)[0].toBase58(), {
      lamports: rentExempt(275),
      owner: PROGRAM_ID,
      data: await marketData(f),
    });
  }

  /** Mark token accounts as existing (ATAs of owner for each mint). */
  addAtas(owner: PublicKey, mints: PublicKey[]): void {
    for (const mint of mints) {
      const address = ata(owner, mint);
      const f = tokenAccount(address, { mint, owner, amount: 1_000_000_000n });
      this.accounts.set(address.toBase58(), { lamports: f.lamports, owner: f.owner, data: f.data });
    }
  }

  addExistingAtas(set: Set<string>, owner: PublicKey): void {
    for (const a of set)
      this.accounts.set(a, {
        lamports: RENT_165,
        owner: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
        data: tokenAccount(new PublicKey(a), { mint: USDC_MINT, owner, amount: 0n }).data,
      });
  }

  methods(): string[] {
    return this.stub.calls.map((c) => c.method);
  }

  count(method: string): number {
    return this.stub.calls.filter((c) => c.method === method).length;
  }

  /** Fee the chain charges for this message: 5000 per signature + ceil(price × limit / 1e6). */
  feeFor(msg: VersionedMessage): number {
    let limit: number | null = null;
    let price = 0n;
    let nonCb = 0;
    const keys = msg.staticAccountKeys;
    for (const ci of msg.compiledInstructions) {
      const pid = keys[ci.programIdIndex];
      if (pid && pid.equals(ComputeBudgetProgram.programId)) {
        const d = Buffer.from(ci.data);
        if (d[0] === 2 && d.length >= 5) limit = d.readUInt32LE(1);
        if (d[0] === 3 && d.length >= 9) price = d.readBigUInt64LE(1);
      } else nonCb++;
    }
    const lim = BigInt(limit ?? Math.min(200_000 * nonCb, 1_400_000));
    const prio = (price * lim + 999_999n) / 1_000_000n;
    return SIG_FEE * msg.header.numRequiredSignatures + Number(prio);
  }

  /** Relay-paid CreateIdempotents whose ATA does not exist in the chain. */
  relayPaidMissingAtas(msg: VersionedMessage): number {
    const keys = msg.staticAccountKeys;
    const seen = new Set<string>();
    for (const ci of msg.compiledInstructions) {
      const pid = keys[ci.programIdIndex];
      if (!pid || !pid.equals(ATA_PROGRAM_ID)) continue;
      if (ci.accountKeyIndexes[0] !== 0) continue;
      const a = keys[ci.accountKeyIndexes[1] ?? -1];
      if (a && !this.accounts.has(a.toBase58())) seen.add(a.toBase58());
    }
    return seen.size;
  }

  private acctJson(k: string): unknown {
    if (k === RELAY.publicKey.toBase58())
      return {
        lamports: this.relayLamports,
        owner: SYSTEM_PROGRAM_ID.toBase58(),
        data: ["", "base64"],
        executable: false,
        rentEpoch: 0,
        space: 0,
      };
    const a = this.accounts.get(k);
    if (!a) return null;
    return {
      lamports: a.lamports,
      owner: a.owner.toBase58(),
      data: [a.data.toString("base64"), "base64"],
      executable: a.executable ?? false,
      rentEpoch: 0,
      space: a.data.length,
    };
  }

  private failure(method: string): unknown {
    const f = this.fail.get(method);
    if (!f) return undefined;
    if (f === "hang") return HANG;
    if (f === "http") return new HttpFailure(500);
    return new RpcFailure(-32603, `stub: ${method} failed ${this.errorEcho}`);
  }

  async handle(method: string, params: unknown[]): Promise<unknown> {
    const n = (this.inFlight.get(method) ?? 0) + 1;
    this.inFlight.set(method, n);
    this.maxInFlight.set(method, Math.max(n, this.maxInFlight.get(method) ?? 0));
    try {
      const d = this.delayMs.get(method);
      if (d) await new Promise((r) => setTimeout(r, d));
      const hook = this.before.get(method);
      if (hook) {
        this.before.delete(method);
        hook();
      }
      return await this.answer(method, params);
    } finally {
      this.inFlight.set(method, (this.inFlight.get(method) ?? 1) - 1);
    }
  }

  private async answer(method: string, params: unknown[]): Promise<unknown> {
    await Promise.resolve(); // handlers are async so tests can wrap them
    const failed = this.failure(method);
    if (failed !== undefined) return failed;
    const context = { slot: this.slot };
    switch (method) {
      case "getGenesisHash":
        return this.genesis;
      case "getSlot":
        return this.slot;
      case "getBlockHeight":
        return this.blockHeight;
      case "getLatestBlockhash":
        return {
          context,
          value: { blockhash: BLOCKHASH, lastValidBlockHeight: this.blockHeight + 150 },
        };
      case "isBlockhashValid":
        if (this.blockhashAnswers.length > 0)
          return { context, value: this.blockhashAnswers.shift() ?? null };
        return { context, value: this.validBlockhashes.has(params[0] as string) };
      case "getBalance":
        return {
          context,
          value:
            params[0] === RELAY.publicKey.toBase58()
              ? this.relayLamports
              : (this.accounts.get(params[0] as string)?.lamports ?? 0),
        };
      case "getAccountInfo":
        return { context, value: this.acctJson(params[0] as string) };
      case "getMultipleAccounts":
        return { context, value: (params[0] as string[]).map((k) => this.acctJson(k)) };
      case "getMinimumBalanceForRentExemption":
        return rentExempt(Number(params[0]));
      case "getFeeForMessage": {
        const msg = VersionedMessage.deserialize(Buffer.from(params[0] as string, "base64"));
        return { context, value: this.feeFor(msg) };
      }
      case "simulateTransaction": {
        const raw = Buffer.from(params[0] as string, "base64");
        const tx = VersionedTransaction.deserialize(raw);
        const config = (params[1] ?? {}) as Record<string, unknown>;
        this.simulated.push({ raw, tx, config });
        const sim = this.simQueue.shift() ?? this.sim;
        if (sim.kind === "malformed") return { context, value: "not a simulation result" };
        const fee = this.feeFor(tx.message);
        const rent = RENT_165 * this.relayPaidMissingAtas(tx.message);
        const extra = sim.kind === "ok" ? (sim.extraDrain ?? 0) : 0;
        const after = this.relayLamports - fee - rent - extra;
        return {
          context,
          value: {
            err: sim.kind === "err" ? sim.err : null,
            logs: sim.kind === "err" ? (sim.logs ?? []) : ["Program log: ok"],
            accounts:
              sim.kind === "no_account"
                ? [null]
                : [
                    {
                      lamports: after,
                      owner: SYSTEM_PROGRAM_ID.toBase58(),
                      data: ["", "base64"],
                      executable: false,
                      rentEpoch: 0,
                    },
                  ],
            ...(sim.kind !== "no_account" && sim.units === null
              ? {}
              : { unitsConsumed: (sim.kind === "no_account" ? undefined : sim.units) ?? 50_000 }),
            returnData: null,
          },
        };
      }
      case "sendTransaction": {
        const raw = Buffer.from(params[0] as string, "base64");
        const tx = VersionedTransaction.deserialize(raw);
        const signature = bs58.encode(tx.signatures[0]!);
        if (this.send === "preflight_blockhash")
          return new RpcFailureWithData(
            -32002,
            "Transaction simulation failed: Blockhash not found",
            {
              err: "BlockhashNotFound",
              logs: [],
              accounts: null,
              unitsConsumed: 0,
              returnData: null,
            },
          );
        if (this.send === "preflight_reject")
          // the shape a real RPC returns for a preflight failure (code, message and data)
          return new RpcFailureWithData(
            -32002,
            `Transaction simulation failed: Error processing Instruction 0: custom program error: 0x1775 ${this.errorEcho}`,
            {
              err: { InstructionError: [0, { Custom: 6005 }] },
              logs: [
                "Program log: AnchorError occurred. Error Code: SlippageExceeded. Error Number: 6005.",
              ],
              accounts: null,
              unitsConsumed: 40_000,
              returnData: null,
            },
          );
        this.sent.push({ raw, tx, signature });
        if (this.send === "http_500") return new HttpFailure(500);
        return signature;
      }
      case "getSignatureStatuses": {
        const sigs = params[0] as string[];
        return {
          context,
          value: sigs.map((s) => {
            const l = this.landed.get(s);
            return l
              ? {
                  slot: l.slot,
                  confirmations: null,
                  err: l.err,
                  confirmationStatus: "confirmed",
                  status: l.err ? { Err: l.err } : { Ok: null },
                }
              : null;
          }),
        };
      }
      case "getTransaction":
        return this.transactionJson(params[0] as string, params[1] ?? {});
      default:
        return new RpcFailure(-32601, `stub: method ${method} not implemented`);
    }
  }

  private transactionJson(sig: string, cfg: { encoding?: string }): unknown {
    const l = this.landed.get(sig);
    const s = this.sent.find((x) => x.signature === sig);
    if (!l || !s) return null;
    const msg = s.tx.message;
    const fee = this.feeFor(msg);
    const cost = l.relayCost ?? fee;
    const keys = msg.staticAccountKeys.map((k) => k.toBase58());
    const pre = keys.map((_, i) => (i === 0 ? this.relayLamports : 1_000_000));
    const post = pre.map((v, i) => (i === 0 ? v - cost : v));
    const parsed = cfg.encoding === "jsonParsed";
    const header = msg.header;
    const nSigned = header.numRequiredSignatures;
    const writable = (i: number) =>
      i < nSigned
        ? i < nSigned - header.numReadonlySignedAccounts
        : i < keys.length - header.numReadonlyUnsignedAccounts;
    return {
      slot: l.slot,
      blockTime: 1_800_000_000,
      version: msg.version,
      transaction: {
        signatures: s.tx.signatures.map((x) => bs58.encode(x)),
        message: parsed
          ? {
              accountKeys: keys.map((k, i) => ({
                pubkey: k,
                signer: i < nSigned,
                writable: writable(i),
                source: "transaction",
              })),
              recentBlockhash: msg.recentBlockhash,
              instructions: msg.compiledInstructions.map((ci) => ({
                programId: keys[ci.programIdIndex],
                accounts: ci.accountKeyIndexes.map((i) => keys[i]),
                data: bs58.encode(ci.data),
                stackHeight: null,
              })),
              addressTableLookups: msg.version === 0 ? [] : undefined,
            }
          : {
              header,
              accountKeys: keys,
              recentBlockhash: msg.recentBlockhash,
              instructions: msg.compiledInstructions.map((ci) => ({
                programIdIndex: ci.programIdIndex,
                accounts: ci.accountKeyIndexes,
                data: bs58.encode(ci.data),
                stackHeight: null,
              })),
              ...(msg.version === 0 ? { addressTableLookups: [] } : {}),
            },
      },
      meta: {
        err: l.err,
        status: l.err ? { Err: l.err } : { Ok: null },
        fee,
        preBalances: pre,
        postBalances: post,
        innerInstructions: [],
        logMessages: [],
        preTokenBalances: [],
        postTokenBalances: [],
        rewards: [],
        loadedAddresses: { writable: [], readonly: [] },
        computeUnitsConsumed: 50_000,
      },
    };
  }

  /** Mark every sent transaction as landed (err null by default). */
  landAll(err: unknown = null, relayCost?: number): void {
    for (const s of this.sent)
      this.landed.set(s.signature, {
        err,
        slot: this.slot,
        ...(relayCost !== undefined ? { relayCost } : {}),
      });
  }
}

/** An RPC error with a `data` member (like a real preflight failure). */
export class RpcFailureWithData {
  readonly code: number;
  readonly message: string;
  readonly data: unknown;
  constructor(code: number, message: string, data: unknown) {
    this.code = code;
    this.message = message;
    this.data = data;
  }
}

/** JSON-RPC stub on 127.0.0.1 (as common's rpc-stub, plus errors carrying `data`). */
async function startStub(
  handler: (method: string, params: unknown[]) => Promise<unknown>,
): Promise<StubRpc> {
  const calls: StubRpc["calls"] = [];
  const hanging: ServerResponse[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      void (async () => {
        type Req = { id?: unknown; method?: string; params?: unknown[] };
        let parsed: Req | Req[];
        try {
          parsed = JSON.parse(body) as Req | Req[];
        } catch {
          res.writeHead(400).end();
          return;
        }
        const one = async (r: Req): Promise<unknown> => {
          const method = r.method ?? "";
          const params = r.params ?? [];
          calls.push({ method, params, path: req.url ?? "" });
          const out = await handler(method, params);
          if (out === HANG || out instanceof HttpFailure) return out;
          if (out instanceof RpcFailure)
            return { jsonrpc: "2.0", id: r.id, error: { code: out.code, message: out.message } };
          if (out instanceof RpcFailureWithData)
            return {
              jsonrpc: "2.0",
              id: r.id,
              error: { code: out.code, message: out.message, data: out.data },
            };
          return { jsonrpc: "2.0", id: r.id, result: out };
        };
        const results = Array.isArray(parsed)
          ? await Promise.all(parsed.map(one))
          : [await one(parsed)];
        if (results.some((x) => x === HANG)) {
          hanging.push(res);
          return;
        }
        if (results.some((x) => x instanceof HttpFailure)) {
          res.writeHead(500, { "content-type": "text/plain" }).end("stub failure");
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(Array.isArray(parsed) ? results : results[0]));
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    calls,
    close: async () => {
      for (const h of hanging) h.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) =>
        server.close(() => {
          r();
        }),
      );
    },
  };
}

/** Starts the fake chain behind its stub RPC. */
export async function startFakeChain(markets?: MarketFields[]): Promise<FakeChain> {
  const chain = await new FakeChain().init(markets);
  chain.stub = await startStub((m, p) => chain.handle(m, p));
  return chain;
}
