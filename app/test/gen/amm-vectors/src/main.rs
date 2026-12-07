//! Golden vectors for `app/src/lib/amm.ts` (docs/webapp.md §5.1, §9(a); invariant W5).
//!
//! The math is the program's own `math.rs`, included by path (never copied), so the vectors always
//! describe the code that runs on chain. Output: a JSON array on stdout, one case per line:
//! `{"fn":"quote_buy","args":["…",…],"result":null|{"field":"…",…}}` (all integers as decimal strings).
//! Deterministic: a fixed seed, so re-running gives byte-identical output.

#[allow(dead_code)]
#[path = "../../../../../programs/pow_markets/src/math.rs"]
mod math;

use math::*;

const MAX: u64 = u64::MAX;

struct Rng(u64);
impl Rng {
    // splitmix64
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        match (hi - lo).checked_add(1) {
            Some(span) => lo + self.below(span),
            None => self.next(), // the full u64 range
        }
    }
    /// Log-uniform over the whole u64 range (every bit length equally likely), plus a few edges.
    fn wide(&mut self) -> u64 {
        match self.below(40) {
            0 => 0,
            1 => 1,
            2 => MAX,
            3 => MAX - self.below(1_000),
            _ => {
                let bits = self.range(1, 64) as u32;
                let v = self.next() >> (64 - bits);
                v | (1u64 << (bits - 1))
            }
        }
    }
    /// Realistic devnet magnitudes: $0.000001 .. $10M in base units.
    fn real(&mut self) -> u64 {
        let bits = self.range(1, 44) as u32; // 2^43 ≈ 8.8e12 base units ≈ $8.8M
        let v = self.next() >> (64 - bits);
        (v | (1u64 << (bits - 1))).max(1)
    }
    fn amt(&mut self) -> u64 {
        if self.below(2) == 0 {
            self.real()
        } else {
            self.wide()
        }
    }
    fn pick(&mut self, xs: &[u64]) -> u64 {
        xs[self.below(xs.len() as u64) as usize]
    }
}

const FEES: [u64; 5] = [0, 50, 200, 1_000, 9_999];
const BAD_FEES: [u64; 4] = [10_000, 10_001, 65_535, MAX];
const SHARES: [u64; 4] = [0, 2_500, 5_000, 10_000];
const BAD_SHARES: [u64; 3] = [10_001, 20_000, MAX];

struct Out {
    first: bool,
    count: usize,
}
impl Out {
    fn case(&mut self, f: &str, args: &[u64], result: Option<Vec<(&str, u64)>>) {
        let a: Vec<String> = args.iter().map(|x| format!("\"{x}\"")).collect();
        let r = match result {
            None => "null".to_string(),
            Some(fields) => {
                let fs: Vec<String> = fields.iter().map(|(k, v)| format!("\"{k}\":\"{v}\"")).collect();
                format!("{{{}}}", fs.join(","))
            }
        };
        let sep = if self.first { "" } else { ",\n" };
        self.first = false;
        self.count += 1;
        print!("{sep}{{\"fn\":\"{f}\",\"args\":[{}],\"result\":{r}}}", a.join(","));
    }
}

fn seed(o: &mut Out, a: u64, p: u64) {
    let r = seed_reserves(a, p).map(|(y, n, yr, nr)| {
        vec![("yes_reserve", y), ("no_reserve", n), ("yes_returned", yr), ("no_returned", nr)]
    });
    o.case("seed_reserves", &[a, p], r);
}
fn buy(o: &mut Out, a: u64, y: u64, n: u64, f: u64) {
    let r = quote_buy(a, y, n, f).map(|q| {
        vec![("fee", q.fee), ("out", q.out), ("new_reserve_bought", q.new_reserve_bought), ("new_reserve_other", q.new_reserve_other)]
    });
    o.case("quote_buy", &[a, y, n, f], r);
}
fn sell(o: &mut Out, r: u64, y: u64, n: u64, f: u64) {
    let q = quote_sell(r, y, n, f).map(|q| {
        vec![
            ("fee", q.fee),
            ("gross", q.gross),
            ("tokens_in", q.tokens_in),
            ("new_reserve_sold", q.new_reserve_sold),
            ("new_reserve_other", q.new_reserve_other),
        ]
    });
    o.case("quote_sell", &[r, y, n, f], q);
}
fn split(o: &mut Out, fee: u64, s: u64) {
    let r = split_fee(fee, s).map(|(lp, pf)| vec![("lp_fee", lp), ("protocol_fee", pf)]);
    o.case("split_fee", &[fee, s], r);
}
fn buy_split(o: &mut Out, a: u64, y: u64, n: u64, f: u64, s: u64) {
    let r = quote_buy_split(a, y, n, f, s).map(|q| {
        vec![
            ("fee", q.fee),
            ("lp_fee", q.lp_fee),
            ("protocol_fee", q.protocol_fee),
            ("out", q.out),
            ("new_reserve_bought", q.new_reserve_bought),
            ("new_reserve_other", q.new_reserve_other),
        ]
    });
    o.case("quote_buy_split", &[a, y, n, f, s], r);
}
fn sell_split(o: &mut Out, r: u64, y: u64, n: u64, f: u64, s: u64) {
    let q = quote_sell_split(r, y, n, f, s).map(|q| {
        vec![
            ("fee", q.fee),
            ("lp_fee", q.lp_fee),
            ("protocol_fee", q.protocol_fee),
            ("gross", q.gross),
            ("tokens_in", q.tokens_in),
            ("new_reserve_sold", q.new_reserve_sold),
            ("new_reserve_other", q.new_reserve_other),
        ]
    });
    o.case("quote_sell_split", &[r, y, n, f, s], q);
}
fn add(o: &mut Out, a: u64, y: u64, n: u64, t: u64) {
    let r = quote_add_liquidity(a, y, n, t).map(|q| {
        vec![
            ("shares", q.shares),
            ("add_yes", q.add_yes),
            ("add_no", q.add_no),
            ("yes_returned", q.yes_returned),
            ("no_returned", q.no_returned),
        ]
    });
    o.case("quote_add_liquidity", &[a, y, n, t], r);
}
fn remove(o: &mut Out, s: u64, y: u64, n: u64, t: u64) {
    let r = quote_remove_liquidity(s, y, n, t).map(|q| vec![("yes_out", q.yes_out), ("no_out", q.no_out)]);
    o.case("quote_remove_liquidity", &[s, y, n, t], r);
}

/// Largest `r` with gross(r) < n, i.e. the last `r` a sell can quote against `n` (ignoring tokens_in).
fn r_edge(n: u64, f: u64) -> u64 {
    // gross = ceil(r·BPS/(BPS−f)) < n  ⇔  r·BPS ≤ (n−1)·(BPS−f)
    let num = u128::from(n.saturating_sub(1)) * u128::from(BPS - f);
    u64::try_from(num / u128::from(BPS)).unwrap_or(MAX)
}

fn main() {
    let mut rng = Rng(0x0070_6F77_6D61_726B); // "powmark"
    let mut o = Out { first: true, count: 0 };
    print!("[\n");

    // ---------- seed_reserves ----------
    let seed_amounts = [0, 1, 999, 1_000, 1_001, 1_002, 9_999, 10_000, 10_001, 1_000_000, 100_000_000, 1u64 << 63, MAX - 1, MAX];
    let seed_ps = [0, 1, 99, 100, 101, 2_999, 3_000, 3_333, 4_999, 5_000, 5_001, 6_667, 7_000, 7_001, 9_899, 9_900, 9_901, 9_999, 10_000, 10_001, MAX];
    for &a in &seed_amounts {
        for &p in &seed_ps {
            seed(&mut o, a, p);
        }
    }
    for _ in 0..700 {
        let a = rng.amt();
        let p = if rng.below(4) == 0 { rng.range(0, 10_100) } else { rng.range(100, 9_900) };
        seed(&mut o, a, p);
    }

    // ---------- split_fee ----------
    let fees_in = [0, 1, 2, 3, 4, 9_999, 10_000, 10_001, 123_456_789, MAX - 1, MAX];
    let shares_in = [0, 1, 2_500, 3_333, 5_000, 9_999, 10_000, 10_001, MAX];
    for &f in &fees_in {
        for &s in &shares_in {
            split(&mut o, f, s);
        }
    }
    for _ in 0..300 {
        let f = rng.amt();
        let s = if rng.below(5) == 0 { rng.wide() } else { rng.range(0, 10_000) };
        split(&mut o, f, s);
    }

    // ---------- quote_buy / quote_buy_split ----------
    // Zero and bad-fee edges, u64 bounds and y + a / n + a overflow.
    let edge_buys: Vec<[u64; 4]> = vec![
        [0, 1_000_000, 1_000_000, 200],
        [1, 0, 1_000_000, 200],
        [1, 1_000_000, 0, 200],
        [1, 1, 1, 0],
        [1, 1, 1, 200],
        [2, 1, 1, 0],
        [1_000_000, 1_000_000, 1_000_000, 9_999],
        [MAX, 1, 1, 200],
        [MAX - 1, 1, 1, 0],
        [MAX - 1, 1, 1, 200],
        [1, MAX, 1, 200],
        [1, 1, MAX, 200],
        [1, MAX - 1, 1, 0],
        [1, 1, MAX - 1, 0],
        [1, MAX - 1, MAX - 1, 0],
        [1, MAX - 1, MAX - 1, 200],
        [1_000, MAX - 1_000, MAX - 1_000, 200],
        [1_000_000, 1u64 << 32, 1u64 << 32, 200],
        [1u64 << 62, 1u64 << 62, 1u64 << 62, 200],
        [1u64 << 63, (1u64 << 63) - 1, (1u64 << 63) - 1, 1_000],
        [100, 1_000_000_000_000, 1, 200],
        [100, 1, 1_000_000_000_000, 200],
        [10, 1_000_000, 1_000_000, 200],
        [49, 1_000_000, 1_000_000, 200],
        [50, 1_000_000, 1_000_000, 200],
        [51, 1_000_000, 1_000_000, 200],
    ];
    for c in &edge_buys {
        buy(&mut o, c[0], c[1], c[2], c[3]);
        for &s in SHARES.iter().chain(BAD_SHARES.iter()) {
            buy_split(&mut o, c[0], c[1], c[2], c[3], s);
        }
    }
    for &f in &BAD_FEES {
        buy(&mut o, 1_000_000, 50_000_000, 50_000_000, f);
        buy_split(&mut o, 1_000_000, 50_000_000, 50_000_000, f, 2_500);
    }
    for _ in 0..800 {
        let (a, y, n) = (rng.amt(), rng.amt(), rng.amt());
        let f = if rng.below(10) == 0 { rng.range(0, 10_001) } else { rng.pick(&FEES) };
        buy(&mut o, a, y, n, f);
    }
    for _ in 0..1_000 {
        let (a, y, n) = (rng.amt(), rng.amt(), rng.amt());
        let f = if rng.below(10) == 0 { rng.range(0, 10_001) } else { rng.pick(&FEES) };
        let s = if rng.below(10) == 0 { rng.range(0, 10_002) } else { rng.pick(&SHARES) };
        buy_split(&mut o, a, y, n, f, s);
    }

    // ---------- quote_sell / quote_sell_split ----------
    let edge_sells: Vec<[u64; 4]> = vec![
        [0, 1_000_000, 1_000_000, 200],
        [1, 0, 1_000_000, 200],
        [1, 1_000_000, 0, 200],
        [1, 1, 1, 0],
        [1, 1, 2, 0],
        [1, 1, 2, 200],
        [1, 2, 2, 0],
        [1, 1_000_000, 1_000_000, 9_999],
        [MAX, MAX, MAX, 0],
        [MAX - 1, MAX, MAX, 0],
        [1, MAX, MAX, 0],
        [1, MAX, MAX, 200],
        [1, MAX, 2, 0],
        [1, MAX, 3, 200],
        [1_000_000, MAX - 5, 1_000_001, 0],
        [1u64 << 62, 1u64 << 62, MAX, 9_999],
        [999_999, 1_000_000, 1_000_000, 0],
        [1_000_000, 1_000_000, 1_000_000, 0],
    ];
    for c in &edge_sells {
        sell(&mut o, c[0], c[1], c[2], c[3]);
        for &s in SHARES.iter().chain(BAD_SHARES.iter()) {
            sell_split(&mut o, c[0], c[1], c[2], c[3], s);
        }
    }
    for &f in &BAD_FEES {
        sell(&mut o, 1_000_000, 50_000_000, 50_000_000, f);
        sell_split(&mut o, 1_000_000, 50_000_000, 50_000_000, f, 2_500);
    }
    // gross just below / at / above the other reserve.
    for _ in 0..150 {
        let bits = rng.range(2, 62);
        let n = rng.range(2, 1u64 << bits);
        let y = rng.amt().max(1);
        let f = rng.pick(&FEES);
        let s = rng.pick(&SHARES);
        let e = r_edge(n, f);
        for r in [e.saturating_sub(1), e, e.saturating_add(1), e.saturating_add(2)] {
            sell(&mut o, r, y, n, f);
            sell_split(&mut o, r, y, n, f, s);
        }
    }
    for _ in 0..700 {
        let (y, n) = (rng.amt(), rng.amt());
        let r = if rng.below(2) == 0 { rng.amt() } else { rng.range(0, n.max(1)) };
        let f = if rng.below(10) == 0 { rng.range(0, 10_001) } else { rng.pick(&FEES) };
        sell(&mut o, r, y, n, f);
    }
    for _ in 0..900 {
        let (y, n) = (rng.amt(), rng.amt());
        let r = if rng.below(2) == 0 { rng.amt() } else { rng.range(0, n.max(1)) };
        let f = if rng.below(10) == 0 { rng.range(0, 10_001) } else { rng.pick(&FEES) };
        let s = if rng.below(10) == 0 { rng.range(0, 10_002) } else { rng.pick(&SHARES) };
        sell_split(&mut o, r, y, n, f, s);
    }

    // ---------- quote_add_liquidity ----------
    let edge_adds: Vec<[u64; 4]> = vec![
        [0, 1_000, 1_000, 1_000],
        [1, 0, 1_000, 1_000],
        [1, 1_000, 0, 1_000],
        [1, 1_000, 1_000, 0],
        [1, 1_000, 1_000, 1_000],
        [1, 1_001, 1_000, 1_000],
        [1, 2_000, 1_000, 1_000],
        [1, 1_000, 2_000, 1_000],
        [1_000_000, 1_000_000, 1_000_000, 1_000_000],
        [1_000_000, 3_000_000, 1_000_000, 2_000_000],
        [1_000_000, 1_000_000, 3_000_000, 2_000_000],
        [MAX, 1, 1, 1],
        [1, MAX, MAX, MAX],
        [MAX, MAX, MAX, MAX],
        [1, MAX, 1, MAX],
        [2, MAX - 1, MAX - 1, MAX - 1],
        [1, MAX - 1, MAX - 1, MAX - 1],
        [1, MAX - 1, 1, MAX - 1],
        [1, 1, MAX - 1, 1],
        [1, 2, 1, MAX],
        [2, 2, 1, MAX],
        [MAX, 2, 1, 1],
    ];
    for c in &edge_adds {
        add(&mut o, c[0], c[1], c[2], c[3]);
    }
    for _ in 0..800 {
        let (a, y, n) = (rng.amt(), rng.amt(), rng.amt());
        let t = if rng.below(2) == 0 { rng.amt() } else { y.max(n).saturating_add(rng.below(3)) };
        add(&mut o, a, y, n, t);
    }

    // ---------- quote_remove_liquidity ----------
    let edge_removes: Vec<[u64; 4]> = vec![
        [0, 1_000, 1_000, 2_000],
        [1, 0, 1_000, 2_000],
        [1, 1_000, 0, 2_000],
        [1, 1_000, 1_000, 0],
        [1, 1_000, 1_000, 999],
        [1, 1_000, 1_000, 1_000],
        [1, 1_000, 1_000, 1_001],
        [2, 1_000, 1_000, 1_001],
        [1_000, 1_000, 1_000, 2_000],
        [1_001, 1_000, 1_000, 2_000],
        [999, 1_000, 1_000, 2_000],
        [1, 1, 1, 2_000],
        [1, 2_000, 1, 2_000],
        [1, 1, 2_000, 2_000],
        [1, 1_999, 1_999, 2_000],
        [MAX - 1_000, MAX, MAX, MAX],
        [MAX - 999, MAX, MAX, MAX],
        [MAX - 1_000, 1, 1, MAX],
        [MAX, MAX, MAX, MAX],
        [1, MAX, MAX, MAX],
    ];
    for c in &edge_removes {
        remove(&mut o, c[0], c[1], c[2], c[3]);
    }
    for _ in 0..800 {
        let (y, n) = (rng.amt(), rng.amt());
        let t = rng.amt();
        let s = match rng.below(4) {
            0 => rng.amt(),
            1 => t.saturating_sub(MIN_LIQUIDITY).saturating_sub(rng.below(2)),
            2 => t.saturating_sub(MIN_LIQUIDITY).saturating_add(1),
            _ => rng.range(0, t.max(1)),
        };
        remove(&mut o, s, y, n, t);
    }

    print!("\n]\n");
    eprintln!("amm-vectors: {} cases", o.count);
}
