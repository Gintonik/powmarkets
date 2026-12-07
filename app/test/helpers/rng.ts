// Seeded generator for property tests (splitmix64 over bigint). Same seed → same cases, so a failure
// is reproducible: every property test prints its seed and case index in the assertion message.

const MASK = (1n << 64n) - 1n;

export class Rng {
  private s: bigint;
  constructor(seed: bigint) {
    this.s = seed & MASK;
  }
  next(): bigint {
    this.s = (this.s + 0x9e3779b97f4a7c15n) & MASK;
    let z = this.s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
    return z ^ (z >> 31n);
  }
  /** Uniform in [lo, hi]. */
  range(lo: bigint, hi: bigint): bigint {
    return lo + (this.next() % (hi - lo + 1n));
  }
  /** Log-uniform in [lo, hi] (every bit length about equally likely). */
  log(lo: bigint, hi: bigint): bigint {
    const bits = BigInt(hi.toString(2).length);
    for (;;) {
      const b = this.range(1n, bits);
      const v = (this.next() >> (64n - b)) | (1n << (b - 1n));
      if (v >= lo && v <= hi) return v;
    }
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Number(this.next() % BigInt(xs.length))] as T;
  }
}
