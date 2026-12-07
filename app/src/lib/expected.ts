// A bet that just landed shows at once (docs/relay.md section 13.3, ruling 33): until the balance read catches up, the
// shares we know we got (or sold) are shown instead of the older chain read.
export interface Expectation {
  side: "yes" | "no";
  /** The balance we expect on that side after the trade. */
  amount: bigint;
  /** "min": a buy, show at least this much. "max": a sale, show at most this much. */
  kind: "min" | "max";
  /** Epoch milliseconds after which the chain read is trusted again. */
  until: number;
}

export interface Held {
  yes: bigint;
  no: bigint;
  lp: bigint;
}

export function expectHolding(store: Map<string, Expectation[]>, market: string, e: Expectation): void {
  store.set(market, [...(store.get(market) ?? []).filter((x) => x.side !== e.side), e]);
}

/** Drop expired entries. */
export function pruneExpected(store: Map<string, Expectation[]>, nowMs: number): void {
  for (const [k, list] of store) {
    const keep = list.filter((x) => nowMs <= x.until);
    if (keep.length === 0) store.delete(k);
    else if (keep.length !== list.length) store.set(k, keep);
  }
}

export function applyExpected(store: Map<string, Expectation[]>, market: string, h: Held, nowMs: number): Held {
  const out = { ...h };
  for (const e of store.get(market) ?? []) {
    if (nowMs > e.until) continue;
    const cur = out[e.side];
    out[e.side] = e.kind === "min" ? (cur > e.amount ? cur : e.amount) : cur < e.amount ? cur : e.amount;
  }
  return out;
}

/** What the "Bet placed" sheet says. */
export function placedSummary(a: { word: string; shares: string; payout: string }): { title: string; lines: string[] } {
  return { title: "Bet placed", lines: [`You got about ${a.shares} of ${a.word}`, `Pays ${a.payout} if ${a.word}`] };
}
