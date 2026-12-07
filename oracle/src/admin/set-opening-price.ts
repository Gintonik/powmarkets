// `set-opening-price` (docs/oracle.md §18.8a, devnet, product policy 2026-12-01): the program opens a pool at
// 30-70 % only, so for a lower or higher approved opening price the admin makes ONE trade right
// after seeding. The tool computes the smallest buy whose price lands within +-1 percentage point of the
// target, using the program's own integer math (programs/pow_markets/src/math.rs `seed_reserves` and
// `quote_buy_split`, with `buy.rs` around it), and sends `buy(side, amount_in, min_out)` with min_out the
// exact computed output. Run by the operator only, only on devnet or localnet. Order: flags, config,
// cluster guard (no key file before it), admin key, chain; nothing is sent without the typed yes.
import { join } from "node:path";
import { loadConfig, type PowConfig } from "../../../services/common/src/config.ts";
import { assertAllowedCluster } from "../../../services/common/src/cluster.ts";
import { createCoder, loadIdl, type PowCoder } from "../../../services/common/src/idl.ts";
import { loadKeypairFile } from "../../../services/common/src/keys.ts";
import { assertDistinctFromRoles } from "../../../services/common/src/roles.ts";
import {
  AdminRefusal,
  AdminTxError,
  adminUsdcAta,
  cliMain,
  createAdminChain,
  describeIxs,
  formatPowusd,
  LocalRecordError,
  marketPda,
  parseSetPriceArgs,
  priorityIxs,
  pendingTxIsDead,
  readRecordFile,
  rpcHost,
  sendFailureIsDefinite,
  writeJsonAtomic,
  type AdminChain,
  type AdminIo,
  type SetPriceArgs,
} from "./shared.ts";
import {
  TOKEN_PROGRAM_ID,
  TransactionInstruction,
  PublicKey,
  bn,
  createAssociatedTokenAccountIdempotentInstruction,
  type Keypair,
} from "./solana.ts";

const MIN_ADMIN_LAMPORTS = 10_000_000n; // 0.01 SOL
const BPS = 10_000n;
const MIN_LIQUIDITY = 1_000n;
const U64_MAX = (1n << 64n) - 1n;
const BAND_BPS = 100n; // +-1 percentage point

export type Side = "Yes" | "No";

// ---------------------------------------------------------------- the program's math (math.rs)

function ceilDiv(num: bigint, den: bigint): bigint {
  const q = num / den;
  return num % den === 0n ? q : q + 1n;
}

/** `math::seed_reserves`: (yes reserve, no reserve, yes returned, no returned), or null. */
export function seedReserves(
  amount: bigint,
  pBps: bigint,
): { y: bigint; n: bigint; yesReturned: bigint; noReturned: bigint } | null {
  if (amount <= MIN_LIQUIDITY || pBps < 100n || pBps > 9_900n) return null;
  const q = BPS - pBps;
  if (pBps >= 5_000n) {
    const y = (amount * q) / pBps;
    if (y === 0n || y > U64_MAX) return null;
    return { y, n: amount, yesReturned: amount - y, noReturned: 0n };
  }
  const n = (amount * pBps) / q;
  if (n === 0n || n > U64_MAX) return null;
  return { y: amount, n, yesReturned: 0n, noReturned: amount - n };
}

export interface BuyQuote {
  fee: bigint;
  lpFee: bigint;
  protocolFee: bigint;
  out: bigint;
  newReserveBought: bigint;
  newReserveOther: bigint;
}

/** `math::quote_buy_split`, bit for bit; null where the program returns None (QuoteFailed). */
export function quoteBuySplit(
  amountIn: bigint,
  reserveBought: bigint,
  reserveOther: bigint,
  feeBps: bigint,
  protocolShareBps: bigint,
): BuyQuote | null {
  if (
    amountIn <= 0n ||
    reserveBought <= 0n ||
    reserveOther <= 0n ||
    feeBps >= BPS ||
    protocolShareBps > BPS ||
    amountIn > U64_MAX
  )
    return null;
  const yPlusA = reserveBought + amountIn;
  const nPlusA = reserveOther + amountIn;
  if (yPlusA > U64_MAX || nPlusA > U64_MAX) return null;
  const fee = ceilDiv(amountIn * feeBps, BPS);
  const protocolFee = (fee * protocolShareBps) / BPS;
  const lpFee = fee - protocolFee;
  const k = (reserveBought + lpFee) * (reserveOther + lpFee);
  if (protocolFee > yPlusA || protocolFee > nPlusA) return null;
  const y1 = yPlusA - protocolFee;
  const n1 = nPlusA - protocolFee;
  if (n1 === 0n) return null;
  const y2 = ceilDiv(k, n1);
  if (y1 < y2) return null;
  const out = y1 - y2;
  if (out === 0n || y2 > U64_MAX || n1 > U64_MAX) return null;
  return { fee, lpFee, protocolFee, out, newReserveBought: y2, newReserveOther: n1 };
}

/** The reserves after a buy of `side` (buy.rs: the bought side is the first reserve of the quote). */
export function afterBuy(side: Side, y: bigint, n: bigint, q: BuyQuote): { y: bigint; n: bigint } {
  return side === "Yes"
    ? { y: q.newReserveBought, n: q.newReserveOther }
    : { y: q.newReserveOther, n: q.newReserveBought };
}

/** The YES price in basis points, rounded down (n / (y + n)). */
export function yesPriceBps(y: bigint, n: bigint): bigint {
  return (n * BPS) / (y + n);
}

/** True when n / (y + n) is within +-1 percentage point of `targetPct` (exact, no rounding). */
export function inBand(y: bigint, n: bigint, targetPct: bigint): boolean {
  const total = y + n;
  const diff = n * BPS - targetPct * 100n * total;
  return (diff < 0n ? -diff : diff) <= BAND_BPS * total;
}

export interface OpeningTrade {
  side: Side;
  amountIn: bigint;
  quote: BuyQuote;
  after: { y: bigint; n: bigint };
  finalYesBps: bigint;
}

/**
 * Side and the `amount_in` whose post-trade price (the program's exact buy math) is within the
 * band of `targetPct`; or a refusal text. NO when the target is below the current price, YES above.
 */
export function planTrade(
  m: { y: bigint; n: bigint; fee_bps: number; protocol_fee_share_bps: number },
  targetPct: bigint,
): OpeningTrade | string {
  if (inBand(m.y, m.n, targetPct))
    return "the pool is already within 1 percentage point of the target";
  const below = m.n * BPS < targetPct * 100n * (m.y + m.n); // current price below the target: buy YES
  const side: Side = below ? "Yes" : "No";
  const feeBps = BigInt(m.fee_bps);
  const share = BigInt(m.protocol_fee_share_bps);
  const trade = (a: bigint): { q: BuyQuote; after: { y: bigint; n: bigint } } | null => {
    const q =
      side === "Yes"
        ? quoteBuySplit(a, m.y, m.n, feeBps, share)
        : quoteBuySplit(a, m.n, m.y, feeBps, share);
    return q === null ? null : { q, after: afterBuy(side, m.y, m.n, q) };
  };
  // "reached": the price has moved at least up to (YES) / down to (NO) exactly the target
  const edge = targetPct * 100n;
  const reached = (a: bigint): boolean => {
    const t = trade(a);
    if (t === null) return false;
    const total = t.after.y + t.after.n;
    return side === "Yes" ? t.after.n * BPS >= edge * total : t.after.n * BPS <= edge * total;
  };
  let hi = 1n;
  while (!reached(hi)) {
    hi *= 2n;
    if (hi > U64_MAX / 4n) return "the target price cannot be reached with one trade";
  }
  let lo = 0n; // reached(lo) is false (amount 0 buys nothing)
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (reached(mid)) hi = mid;
    else lo = mid;
  }
  // rounding can make the price step non-monotone by a unit: take the smallest reaching amount nearby
  let first = hi;
  for (let a = hi - 1n; a >= 1n && a >= hi - 64n; a--) if (reached(a)) first = a;
  // the closest price to the target is at `first` (just reached) or one unit before (just short of it);
  // a tie goes to the smaller amount
  let best = first;
  const tFirst = trade(first);
  const tPrev = first > 1n ? trade(first - 1n) : null;
  if (tFirst !== null && tPrev !== null) {
    const dist = (x: { y: bigint; n: bigint }): { num: bigint; den: bigint } => {
      const total = x.y + x.n;
      const d = x.n * BPS - edge * total;
      return { num: d < 0n ? -d : d, den: total };
    };
    const a = dist(tFirst.after);
    const b = dist(tPrev.after);
    if (b.num * a.den <= a.num * b.den) best = first - 1n;
  }
  const t = trade(best);
  if (t === null) return "the target price cannot be reached with one trade";
  if (!inBand(t.after.y, t.after.n, targetPct))
    return "no buy lands within 1 percentage point of the target (the price steps over the band)";
  return {
    side,
    amountIn: best,
    quote: t.q,
    after: t.after,
    finalYesBps: yesPriceBps(t.after.y, t.after.n),
  };
}

// ---------------------------------------------------------------- the instruction

function pda(seeds: Uint8Array[], programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(seeds, programId)[0];
}
const ascii = (s: string): Uint8Array => Buffer.from(s, "ascii");

/** [ATA create idempotent for the bought side's token account, buy(side, amount_in, min_out)]. */
export function buildBuyIxs(
  coder: PowCoder,
  a: {
    user: PublicKey;
    usdcMint: PublicKey;
    market: PublicKey;
    side: Side;
    amountIn: bigint;
    minOut: bigint;
  },
): TransactionInstruction[] {
  const programId = coder.programId;
  const of = (name: string): PublicKey => pda([ascii(name), a.market.toBytes()], programId);
  const yes = of("yes");
  const no = of("no");
  const ata = (mint: PublicKey): PublicKey => adminUsdcAta(a.user, mint);
  const sideMint = a.side === "Yes" ? yes : no;
  const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({
    pubkey,
    isSigner,
    isWritable,
  });
  return [
    createAssociatedTokenAccountIdempotentInstruction(a.user, ata(sideMint), a.user, sideMint),
    new TransactionInstruction({
      programId,
      keys: [
        meta(a.user, true, false),
        meta(pda([ascii("config")], programId), false, false),
        meta(a.market, false, true),
        meta(yes, false, true),
        meta(no, false, true),
        meta(of("vault"), false, true),
        meta(of("pool_yes"), false, true),
        meta(of("pool_no"), false, true),
        meta(pda([ascii("fees")], programId), false, true),
        meta(ata(a.usdcMint), false, true),
        meta(ata(sideMint), false, true),
        meta(TOKEN_PROGRAM_ID, false, false),
      ],
      data: Buffer.from(
        coder.encodeInstruction("buy", {
          side: a.side === "Yes" ? { Yes: {} } : { No: {} },
          amount_in: bn(a.amountIn),
          min_out: bn(a.minOut),
        }),
      ),
    }),
  ];
}

// ---------------------------------------------------------------- the tool

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const pct = (bps: bigint): string =>
  `${(bps / 100n).toString()}.${(bps % 100n).toString().padStart(2, "0")} %`;

/** Runs the tool; resolves to the exit code (0 done or dry run, 1 cancelled or failed, 2 refused). */
export async function runSetOpeningPrice(io: AdminIo): Promise<0 | 1 | 2> {
  const out = (l: string): void => {
    io.stdout(l);
  };
  const refuseLine = (m: string): 2 => {
    io.stderr(m.startsWith("refused: ") ? m : `refused: ${m}`);
    return 2;
  };
  let args: SetPriceArgs;
  try {
    args = parseSetPriceArgs(io.argv, io.prompt);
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

  // the admin key: must be config.admin and distinct from every other role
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

  // the local record of the market's creation (inputs.seed, inputs.opening_p_bps)
  const recordPath = join(args.recordsDir, "markets", `${args.market.toString()}.json`);
  let record: Record<string, unknown> | null;
  try {
    record = readRecordFile(recordPath);
  } catch (e) {
    if (e instanceof LocalRecordError) return refuseLine(e.message);
    throw e;
  }
  if (record === null)
    return refuseLine(`no local record for market ${args.market.toString()} (${recordPath})`);
  const inputs = record["inputs"];
  const seedText = (inputs as { seed?: unknown } | null)?.seed;
  const openingText = (inputs as { opening_p_bps?: unknown } | null)?.opening_p_bps;
  if (
    typeof seedText !== "string" ||
    !/^\d{1,20}$/.test(seedText) ||
    typeof openingText !== "number" ||
    !Number.isInteger(openingText)
  )
    return refuseLine("the local record has no usable inputs.seed / inputs.opening_p_bps");
  const recordedSeed = BigInt(seedText);

  // chain reads
  const chain: AdminChain = (io.chain ?? createAdminChain)(rpcUrl, coder);
  const earlier = record["opening_trade"] as
    { state?: unknown; tx?: unknown; last_valid_block_height?: unknown } | undefined;
  if (earlier?.state === "pending") {
    if (await pendingTxIsDead(chain, earlier)) {
      // its blockhash expired and the signature never landed: it can never land, a rerun may go ahead
      writeJsonAtomic(recordPath, {
        ...record,
        opening_trade: {
          ...earlier,
          state: "failed",
          reason: "the blockhash expired and the signature is not on chain",
        },
      });
    } else
      return refuseLine(
        `an earlier opening trade is pending (transaction ${typeof earlier.tx === "string" ? earlier.tx : "unknown"}); check the chain and the market before anything else`,
      );
  }
  const marketAddress = marketPda(coder.programId, args.market);
  let now: bigint;
  let market: Awaited<ReturnType<AdminChain["market"]>>;
  let powusd: bigint | null;
  let lamports: bigint;
  let yesBal: bigint | null;
  let noBal: bigint | null;
  const sideMints = (): { yes: PublicKey; no: PublicKey } => ({
    yes: pda([ascii("yes"), marketAddress.toBytes()], coder.programId),
    no: pda([ascii("no"), marketAddress.toBytes()], coder.programId),
  });
  try {
    if (!(await chain.programExecutable()))
      return refuseLine("the program account is not executable");
    now = await chain.clock();
    market = await chain.market(marketAddress);
    powusd = await chain.tokenBalance(adminUsdcAta(admin.publicKey, config.powusdMint));
    lamports = await chain.lamports(admin.publicKey);
    const mints = sideMints();
    yesBal = await chain.tokenBalance(adminUsdcAta(admin.publicKey, mints.yes));
    noBal = await chain.tokenBalance(adminUsdcAta(admin.publicKey, mints.no));
  } catch (e) {
    io.stderr(`error: could not read the chain: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }

  // 1: the market
  if (market === null) return refuseLine(`market ${args.market.toString()} does not exist`);
  if (market.market_id !== args.market)
    return refuseLine("the market_id does not derive this address");
  if (market.status !== "Trading") return refuseLine(`the market is ${market.status}, not Trading`);
  if (now >= market.window_end) return refuseLine("the market window has ended");

  // 2: untouched pool only
  const seeded = seedReserves(recordedSeed, BigInt(openingText));
  if (
    seeded === null ||
    openingText !== market.opening_p_bps ||
    market.y !== seeded.y ||
    market.n !== seeded.n ||
    market.total_shares !== recordedSeed
  )
    return refuseLine("the pool has trades already");

  // 3-4: side and the smallest amount
  const target = BigInt(args.yesPct);
  const plan = planTrade(market, target);
  if (typeof plan === "string") return refuseLine(plan);
  const minOut = plan.quote.out;

  // 5: funds
  if (powusd === null || powusd < plan.amountIn)
    return refuseLine(
      `the admin holds ${formatPowusd(powusd ?? 0n)} powUSD, needs ${formatPowusd(plan.amountIn)}; mint first`,
    );
  if (lamports < MIN_ADMIN_LAMPORTS) return refuseLine("the admin holds less than 0.01 SOL");

  // 6: print
  const yesAfter = (yesBal ?? 0n) + (plan.side === "Yes" ? plan.quote.out : 0n);
  const noAfter = (noBal ?? 0n) + (plan.side === "No" ? plan.quote.out : 0n);
  out(`market ${args.market.toString()}: ${marketAddress.toBase58()}`);
  out(
    `current YES price: ${pct(yesPriceBps(market.y, market.n))}; target: ${args.yesPct.toString()} % (+-1 point)`,
  );
  out(`side: ${plan.side === "Yes" ? "YES" : "NO"}`);
  out(`amount_in: ${formatPowusd(plan.amountIn)} powUSD (${plan.amountIn.toString()} base units)`);
  out(
    `fee: ${plan.quote.fee.toString()} base units (to the treasury ${plan.quote.protocolFee.toString()}, to the pool ${plan.quote.lpFee.toString()})`,
  );
  out(
    `expected shares out: ${plan.quote.out.toString()} base units; min_out: ${minOut.toString()}`,
  );
  out(`expected final YES price: ${pct(plan.finalYesBps)}`);
  out(`admin position after: YES ${yesAfter.toString()}, NO ${noAfter.toString()} (base units)`);
  const ixs = buildBuyIxs(coder, {
    user: admin.publicKey,
    usdcMint: config.powusdMint,
    market: marketAddress,
    side: plan.side,
    amountIn: plan.amountIn,
    minOut,
  });
  out("instructions (names and accounts only):");
  for (const l of describeIxs(coder, [...priorityIxs(args.cuPrice), ...ixs])) out(l);
  if (args.dryRun) {
    out("dry run: nothing was sent and nothing was written");
    return 0;
  }

  // 7: the typed yes
  if (!args.yes) {
    out("Type yes to send, anything else cancels:");
    const answer = await io.prompt.readLine();
    if (answer !== "yes") {
      out("cancelled, nothing sent");
      return 1;
    }
  }
  let sig: string;
  let pending: Record<string, unknown> | null = null;
  try {
    sig = await chain.send([...priorityIxs(args.cuPrice), ...ixs], [admin], {
      // the signature is on record before anything is transmitted (a confirmation timeout keeps it)
      onSigned: ({ signature, lastValidBlockHeight }) => {
        pending = {
          tx: signature,
          side: plan.side === "Yes" ? "YES" : "NO",
          amount_in: plan.amountIn.toString(),
          expected_out: plan.quote.out.toString(),
          last_valid_block_height: lastValidBlockHeight.toString(),
          state: "pending",
        };
        writeJsonAtomic(recordPath, { ...record, opening_trade: pending });
      },
    });
  } catch (e) {
    if (e instanceof AdminTxError) {
      const signed = pending as Record<string, unknown> | null;
      const tx = typeof signed?.["tx"] === "string" ? signed["tx"] : null;
      if (await sendFailureIsDefinite(e, chain, tx)) {
        // definite: it is not on chain and cannot land; a rerun may go ahead
        if (signed !== null)
          writeJsonAtomic(recordPath, {
            ...record,
            opening_trade: { ...signed, state: "failed", reason: e.message },
          });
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
  out(`buy sent: ${sig}`);

  // read back
  let after: Awaited<ReturnType<AdminChain["market"]>>;
  try {
    after = await chain.market(marketAddress);
  } catch (e) {
    io.stderr(`error: could not read the market back: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }
  if (after === null) {
    io.stderr("error: the market account is missing after the trade");
    return 1;
  }
  const finalBps = yesPriceBps(after.y, after.n);
  out(`final YES price: ${pct(finalBps)}; cost: ${formatPowusd(plan.amountIn)} powUSD`);
  try {
    writeJsonAtomic(recordPath, {
      ...record,
      opening_trade: {
        side: plan.side === "Yes" ? "YES" : "NO",
        amount_in: plan.amountIn.toString(),
        shares_out: plan.quote.out.toString(),
        final_yes_bps: Number(finalBps),
        tx: sig,
        state: "landed",
        at: new Date(io.wallNowMs?.() ?? Date.now()).toISOString(),
      },
    });
  } catch (e) {
    io.stderr(`error: the trade landed but the record was not written: ${message(e)}`);
    return 1;
  }
  if (!inBand(after.y, after.n, target)) {
    io.stderr(
      `WARNING: the final price ${pct(finalBps)} is outside the band of ${args.yesPct.toString()} % +-1 point. Nothing else was sent.`,
    );
    return 1;
  }
  return 0;
}

if (import.meta.main) await cliMain(runSetOpeningPrice);
