// One request per round for sources that read the same body (docs/oracle.md §20.26: every `bc-asws` entry is a column
// of the one SD.csv). The first caller of a key sends the request; every other caller with the same key awaits the same
// outcome, a failure included. Only the newest key is kept, so a later round never sees an older answer and memory does
// not grow. Pure bookkeeping: no clock, no network of its own.
export interface RoundShare<T> {
  /** The shared outcome of `key`; `make` runs only for the first caller of the key. */
  get(key: string, make: () => Promise<T>): Promise<T>;
}

export function createRoundShare<T>(): RoundShare<T> {
  let key: string | null = null;
  let value: Promise<T> | null = null;
  return {
    get(k, make) {
      if (key === k && value !== null) return value;
      key = k;
      value = make();
      return value;
    },
  };
}
