// Test-only reference port of programs/pow_markets/src/math.rs, used as an independent oracle by the
// trade.ts tests. It is NOT the implementation under test (that is src/lib/amm.ts). It is itself
// checked against the Rust golden vectors in amm.vectors.test.ts, so a mistake here cannot hide.

export const BPS = 10_000n;
export const MIN_LIQUIDITY = 1_000n;
export const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;

export interface BuySplit {
  fee: bigint;
  lp_fee: bigint;
  protocol_fee: bigint;
  out: bigint;
  new_reserve_bought: bigint;
  new_reserve_other: bigint;
}
export interface SellSplit {
  fee: bigint;
  lp_fee: bigint;
  protocol_fee: bigint;
  gross: bigint;
  tokens_in: bigint;
  new_reserve_sold: bigint;
  new_reserve_other: bigint;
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

export function seedReserves(amount: bigint, p: bigint): [bigint, bigint, bigint, bigint] | null {
  if (!isU64(amount, p)) return null;
  if (amount <= MIN_LIQUIDITY || p < 100n || p > 9_900n) return null;
  const q = BPS - p;
  if (p >= 5_000n) {
    const prod = m128(amount, q);
    if (prod === null) return null;
    const y = toU64(prod / p);
    if (y === null || y === 0n) return null;
    return [y, amount, amount - y, 0n];
  }
  const prod = m128(amount, p);
  if (prod === null) return null;
  const n = toU64(prod / q);
  if (n === null || n === 0n) return null;
  return [amount, n, 0n, amount - n];
}

export function quoteBuy(a: bigint, y: bigint, n: bigint, f: bigint) {
  if (!isU64(a, y, n, f)) return null;
  if (a === 0n || y === 0n || n === 0n || f >= BPS) return null;
  const y1 = a64(y, a);
  const n1 = a64(n, a);
  if (y1 === null || n1 === null) return null;
  const m = m128(a, f);
  if (m === null) return null;
  const fee = toU64(ceilDiv(m, BPS));
  if (fee === null) return null;
  const yf = a128(y, fee);
  const nf = a128(n, fee);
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

export function quoteSell(r: bigint, y: bigint, n: bigint, f: bigint) {
  if (!isU64(r, y, n, f)) return null;
  if (r === 0n || y === 0n || n === 0n || f >= BPS) return null;
  const k = m128(y, n);
  if (k === null) return null;
  const m = m128(r, BPS);
  if (m === null) return null;
  const gross = ceilDiv(m, BPS - f);
  if (gross === null) return null;
  const fee = gross - r;
  if (gross >= n) return null;
  const n1 = n - gross;
  const y2 = ceilDiv(k, n1);
  if (y2 === null) return null;
  const s = a128(y2, gross);
  if (s === null || s < y) return null;
  const tokens_in = toU64(s - y);
  if (tokens_in === null || tokens_in === 0n) return null;
  const fee64 = toU64(fee);
  const gross64 = toU64(gross);
  const ns = a128(y2, fee);
  const no = a128(n1, fee);
  if (fee64 === null || gross64 === null || ns === null || no === null) return null;
  const ns64 = toU64(ns);
  const no64 = toU64(no);
  if (ns64 === null || no64 === null) return null;
  return { fee: fee64, gross: gross64, tokens_in, new_reserve_sold: ns64, new_reserve_other: no64 };
}

export function splitFee(fee: bigint, s: bigint): [bigint, bigint] | null {
  if (!isU64(fee, s)) return null;
  if (s > BPS) return null;
  const m = m128(fee, s);
  if (m === null) return null;
  const pf = toU64(m / BPS);
  if (pf === null || fee < pf) return null;
  return [fee - pf, pf];
}

export function quoteBuySplit(
  a: bigint,
  y: bigint,
  n: bigint,
  f: bigint,
  s: bigint,
): BuySplit | null {
  if (!isU64(a, y, n, f, s)) return null;
  if (a === 0n || y === 0n || n === 0n || f >= BPS || s > BPS) return null;
  const ya = a64(y, a);
  const na = a64(n, a);
  if (ya === null || na === null) return null;
  const m = m128(a, f);
  if (m === null) return null;
  const fee = toU64(ceilDiv(m, BPS));
  if (fee === null) return null;
  const sp = splitFee(fee, s);
  if (sp === null) return null;
  const [lp_fee, protocol_fee] = sp;
  const yl = a128(y, lp_fee);
  const nl = a128(n, lp_fee);
  if (yl === null || nl === null) return null;
  const k = m128(yl, nl);
  if (k === null) return null;
  if (ya < protocol_fee || na < protocol_fee) return null;
  const y1 = ya - protocol_fee;
  const n1 = na - protocol_fee;
  const y2 = ceilDiv(k, n1);
  if (y2 === null || y1 < y2) return null;
  const out = toU64(y1 - y2);
  if (out === null || out === 0n) return null;
  const nb = toU64(y2);
  if (nb === null) return null;
  return { fee, lp_fee, protocol_fee, out, new_reserve_bought: nb, new_reserve_other: n1 };
}

export function quoteSellSplit(
  r: bigint,
  y: bigint,
  n: bigint,
  f: bigint,
  s: bigint,
): SellSplit | null {
  if (!isU64(r, y, n, f, s)) return null;
  const q = quoteSell(r, y, n, f);
  if (q === null) return null;
  if (s > BPS) return null;
  const sp = splitFee(q.fee, s);
  if (sp === null) return null;
  const [lp_fee, protocol_fee] = sp;
  if (q.new_reserve_sold < protocol_fee || q.new_reserve_other < protocol_fee) return null;
  return {
    fee: q.fee,
    lp_fee,
    protocol_fee,
    gross: q.gross,
    tokens_in: q.tokens_in,
    new_reserve_sold: q.new_reserve_sold - protocol_fee,
    new_reserve_other: q.new_reserve_other - protocol_fee,
  };
}

export function quoteAddLiquidity(amount: bigint, y: bigint, n: bigint, t: bigint) {
  if (!isU64(amount, y, n, t)) return null;
  if (amount === 0n || y === 0n || n === 0n || t === 0n) return null;
  const [max, min] = y >= n ? [y, n] : [n, y];
  const m = m128(amount, min);
  if (m === null) return null;
  const c = toU64(ceilDiv(m, max));
  if (c === null) return null;
  const [add_yes, add_no] = y >= n ? [amount, c] : [c, amount];
  const ms = m128(amount, t);
  if (ms === null) return null;
  const shares = toU64(ms / max);
  if (shares === null || shares === 0n) return null;
  if (a64(y, add_yes) === null || a64(n, add_no) === null || a64(t, shares) === null) return null;
  if (amount < add_yes || amount < add_no) return null;
  return { shares, add_yes, add_no, yes_returned: amount - add_yes, no_returned: amount - add_no };
}

export function quoteRemoveLiquidity(s: bigint, y: bigint, n: bigint, t: bigint) {
  if (!isU64(s, y, n, t)) return null;
  if (s === 0n || y === 0n || n === 0n || t === 0n) return null;
  if (t < MIN_LIQUIDITY) return null;
  if (s > t - MIN_LIQUIDITY) return null;
  const my = m128(s, y);
  const mn = m128(s, n);
  if (my === null || mn === null) return null;
  const yes_out = toU64(my / t);
  const no_out = toU64(mn / t);
  if (yes_out === null || no_out === null) return null;
  if (yes_out === 0n && no_out === 0n) return null;
  return { yes_out, no_out };
}

/** `math.rs` name → reference function, for the vector self-check. */
export const REF: Record<string, (...a: bigint[]) => unknown> = {
  seed_reserves: seedReserves as (...a: bigint[]) => unknown,
  quote_buy: quoteBuy as (...a: bigint[]) => unknown,
  quote_sell: quoteSell as (...a: bigint[]) => unknown,
  split_fee: splitFee as (...a: bigint[]) => unknown,
  quote_buy_split: quoteBuySplit as (...a: bigint[]) => unknown,
  quote_sell_split: quoteSellSplit as (...a: bigint[]) => unknown,
  quote_add_liquidity: quoteAddLiquidity as (...a: bigint[]) => unknown,
  quote_remove_liquidity: quoteRemoveLiquidity as (...a: bigint[]) => unknown,
};
