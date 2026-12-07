// Port of programs/pow_markets/src/math.rs (SPEC §3). All amounts are bigint base units. Every function
// returns null where math.rs returns None (overflow, division by zero, empty result). Arguments are u64:
// a negative value or one above U64_MAX gives null. No floats, no number arithmetic on amounts.

export const BPS = 10_000n;
export const MIN_LIQUIDITY = 1_000n;
export const U64_MAX = 18_446_744_073_709_551_615n;
const U128_MAX = (1n << 128n) - 1n;

export interface BuyQuote {
  fee: bigint;
  out: bigint;
  new_reserve_bought: bigint;
  new_reserve_other: bigint;
}
export interface SellQuote {
  fee: bigint;
  gross: bigint;
  tokens_in: bigint;
  new_reserve_sold: bigint;
  new_reserve_other: bigint;
}
export interface BuySplitQuote extends BuyQuote {
  lp_fee: bigint;
  protocol_fee: bigint;
}
export interface SellSplitQuote extends SellQuote {
  lp_fee: bigint;
  protocol_fee: bigint;
}
export interface AddLiquidityQuote {
  shares: bigint;
  add_yes: bigint;
  add_no: bigint;
  yes_returned: bigint;
  no_returned: bigint;
}
export interface RemoveLiquidityQuote {
  yes_out: bigint;
  no_out: bigint;
}

const isU64 = (...xs: bigint[]): boolean => xs.every((x) => x >= 0n && x <= U64_MAX);
const toU64 = (x: bigint | null): bigint | null =>
  x !== null && x >= 0n && x <= U64_MAX ? x : null;
const m128 = (a: bigint, b: bigint): bigint | null => (a * b > U128_MAX ? null : a * b);
const a128 = (a: bigint, b: bigint): bigint | null => (a + b > U128_MAX ? null : a + b);
const a64 = (a: bigint, b: bigint): bigint | null => (a + b > U64_MAX ? null : a + b);
function ceilDiv(num: bigint, den: bigint): bigint | null {
  if (den === 0n) return null;
  const q = num / den;
  return num % den === 0n ? q : q + 1n;
}

export function seedReserves(
  amount: bigint,
  pBps: bigint,
): [bigint, bigint, bigint, bigint] | null {
  if (!isU64(amount, pBps)) return null;
  if (amount <= MIN_LIQUIDITY || pBps < 100n || pBps > 9_900n) return null;
  const q = BPS - pBps;
  if (pBps >= 5_000n) {
    const prod = m128(amount, q);
    if (prod === null) return null;
    const y = toU64(prod / pBps);
    if (y === null || y === 0n) return null;
    return [y, amount, amount - y, 0n];
  }
  const prod = m128(amount, pBps);
  if (prod === null) return null;
  const n = toU64(prod / q);
  if (n === null || n === 0n) return null;
  return [amount, n, 0n, amount - n];
}

export function quoteBuy(
  amountIn: bigint,
  reserveBought: bigint,
  reserveOther: bigint,
  feeBps: bigint,
): BuyQuote | null {
  if (!isU64(amountIn, reserveBought, reserveOther, feeBps)) return null;
  if (amountIn === 0n || reserveBought === 0n || reserveOther === 0n || feeBps >= BPS) return null;
  const y1 = a64(reserveBought, amountIn);
  const n1 = a64(reserveOther, amountIn);
  if (y1 === null || n1 === null) return null;
  const m = m128(amountIn, feeBps);
  if (m === null) return null;
  const fee = toU64(ceilDiv(m, BPS));
  if (fee === null) return null;
  const yf = a128(reserveBought, fee);
  const nf = a128(reserveOther, fee);
  if (yf === null || nf === null) return null;
  const k = m128(yf, nf);
  if (k === null) return null;
  const y2 = ceilDiv(k, n1);
  if (y2 === null || y1 < y2) return null;
  const out = toU64(y1 - y2);
  if (out === null || out === 0n) return null;
  const nb = toU64(y2);
  const no = toU64(n1);
  if (nb === null || no === null) return null;
  return { fee, out, new_reserve_bought: nb, new_reserve_other: no };
}

export function quoteSell(
  amountOut: bigint,
  reserveSold: bigint,
  reserveOther: bigint,
  feeBps: bigint,
): SellQuote | null {
  if (!isU64(amountOut, reserveSold, reserveOther, feeBps)) return null;
  if (amountOut === 0n || reserveSold === 0n || reserveOther === 0n || feeBps >= BPS) return null;
  const k = m128(reserveSold, reserveOther);
  if (k === null) return null;
  const m = m128(amountOut, BPS);
  if (m === null) return null;
  const gross = ceilDiv(m, BPS - feeBps);
  if (gross === null) return null;
  const fee = gross - amountOut;
  if (gross >= reserveOther) return null;
  const n1 = reserveOther - gross;
  const y2 = ceilDiv(k, n1);
  if (y2 === null) return null;
  const s = a128(y2, gross);
  if (s === null || s < reserveSold) return null;
  const tokensIn = toU64(s - reserveSold);
  if (tokensIn === null || tokensIn === 0n) return null;
  const fee64 = toU64(fee);
  const gross64 = toU64(gross);
  const ns = a128(y2, fee);
  const no = a128(n1, fee);
  if (fee64 === null || gross64 === null || ns === null || no === null) return null;
  const ns64 = toU64(ns);
  const no64 = toU64(no);
  if (ns64 === null || no64 === null) return null;
  return {
    fee: fee64,
    gross: gross64,
    tokens_in: tokensIn,
    new_reserve_sold: ns64,
    new_reserve_other: no64,
  };
}

export function splitFee(fee: bigint, protocolShareBps: bigint): [bigint, bigint] | null {
  if (!isU64(fee, protocolShareBps)) return null;
  if (protocolShareBps > BPS) return null;
  const m = m128(fee, protocolShareBps);
  if (m === null) return null;
  const pf = toU64(m / BPS);
  if (pf === null || fee < pf) return null;
  return [fee - pf, pf];
}

export function quoteBuySplit(
  a: bigint,
  y: bigint,
  n: bigint,
  feeBps: bigint,
  shareBps: bigint,
): BuySplitQuote | null {
  if (!isU64(a, y, n, feeBps, shareBps)) return null;
  if (a === 0n || y === 0n || n === 0n || feeBps >= BPS || shareBps > BPS) return null;
  const ya = a64(y, a);
  const na = a64(n, a);
  if (ya === null || na === null) return null;
  const m = m128(a, feeBps);
  if (m === null) return null;
  const fee = toU64(ceilDiv(m, BPS));
  if (fee === null) return null;
  const sp = splitFee(fee, shareBps);
  if (sp === null) return null;
  const [lpFee, protocolFee] = sp;
  const yl = a128(y, lpFee);
  const nl = a128(n, lpFee);
  if (yl === null || nl === null) return null;
  const k = m128(yl, nl);
  if (k === null) return null;
  if (ya < protocolFee || na < protocolFee) return null;
  const y1 = ya - protocolFee;
  const n1 = na - protocolFee;
  const y2 = ceilDiv(k, n1);
  if (y2 === null || y1 < y2) return null;
  const out = toU64(y1 - y2);
  if (out === null || out === 0n) return null;
  const nb = toU64(y2);
  if (nb === null) return null;
  return {
    fee,
    lp_fee: lpFee,
    protocol_fee: protocolFee,
    out,
    new_reserve_bought: nb,
    new_reserve_other: n1,
  };
}

export function quoteSellSplit(
  r: bigint,
  y: bigint,
  n: bigint,
  feeBps: bigint,
  shareBps: bigint,
): SellSplitQuote | null {
  if (!isU64(r, y, n, feeBps, shareBps)) return null;
  const q = quoteSell(r, y, n, feeBps);
  if (q === null) return null;
  if (shareBps > BPS) return null;
  const sp = splitFee(q.fee, shareBps);
  if (sp === null) return null;
  const [lpFee, protocolFee] = sp;
  if (q.new_reserve_sold < protocolFee || q.new_reserve_other < protocolFee) return null;
  return {
    fee: q.fee,
    lp_fee: lpFee,
    protocol_fee: protocolFee,
    gross: q.gross,
    tokens_in: q.tokens_in,
    new_reserve_sold: q.new_reserve_sold - protocolFee,
    new_reserve_other: q.new_reserve_other - protocolFee,
  };
}

export function quoteAddLiquidity(
  amount: bigint,
  y: bigint,
  n: bigint,
  totalShares: bigint,
): AddLiquidityQuote | null {
  if (!isU64(amount, y, n, totalShares)) return null;
  if (amount === 0n || y === 0n || n === 0n || totalShares === 0n) return null;
  const [max, min] = y >= n ? [y, n] : [n, y];
  const m = m128(amount, min);
  if (m === null) return null;
  const c = toU64(ceilDiv(m, max));
  if (c === null) return null;
  const [addYes, addNo] = y >= n ? [amount, c] : [c, amount];
  const ms = m128(amount, totalShares);
  if (ms === null) return null;
  const shares = toU64(ms / max);
  if (shares === null || shares === 0n) return null;
  if (a64(y, addYes) === null || a64(n, addNo) === null || a64(totalShares, shares) === null)
    return null;
  if (amount < addYes || amount < addNo) return null;
  return {
    shares,
    add_yes: addYes,
    add_no: addNo,
    yes_returned: amount - addYes,
    no_returned: amount - addNo,
  };
}

export function quoteRemoveLiquidity(
  shares: bigint,
  y: bigint,
  n: bigint,
  totalShares: bigint,
): RemoveLiquidityQuote | null {
  if (!isU64(shares, y, n, totalShares)) return null;
  if (shares === 0n || y === 0n || n === 0n || totalShares === 0n) return null;
  if (totalShares < MIN_LIQUIDITY) return null;
  if (shares > totalShares - MIN_LIQUIDITY) return null;
  const my = m128(shares, y);
  const mn = m128(shares, n);
  if (my === null || mn === null) return null;
  const yesOut = toU64(my / totalShares);
  const noOut = toU64(mn / totalShares);
  if (yesOut === null || noOut === null) return null;
  if (yesOut === 0n && noOut === 0n) return null;
  return { yes_out: yesOut, no_out: noOut };
}

/** floor(n·10000/(y+n)) in bps; null if y+n = 0. Safe above u64 (bigint). */
export function priceYesBps(y: bigint, n: bigint): number | null {
  if (!isU64(y, n)) return null;
  const t = y + n;
  if (t === 0n) return null;
  return Number((n * BPS) / t);
}
