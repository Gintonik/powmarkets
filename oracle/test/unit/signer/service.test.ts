// Milestone S, checker plumbing (docs/oracle.md §19.1 "The loop" steps 6–7, "Per-signer evidence directories",
// §19.1c clock checks, O32): the chain clock reference, the pinMarkets union handed to runPrune, the evidence-body
// prune after 30 days of `final`, and the health file. Real pins.sqlite / prune.sqlite in temp dirs.
//
// ASSUMED INTERFACE:
//   // oracle/src/signer/chain.ts
//   export function createChainClock(o: { wallNow: () => number; monoNow: () => number }): {
//     record(chainS: number): "ok" | "rpc_stale";  // a fresh Clock read; > 120 s below the highest seen → rpc_stale,
//                                                  // and the reference is not moved back
//     estimateS(): number | null;                  // chain_s + (mono − mono_ref)/1000; null when none or ref > 15 min old
//     skewS(): number | null;                      // wall − estimate, in s; null when unknown
//     clockOk(): boolean;                          // known and |skew| ≤ 300 s
//   };
//   // oracle/src/signer/service.ts
//   export function signerPinMarkets(pins: { seriesMarkets(): string[] }, stateDir: string): string[]; // sorted union
//   export function writeHealth(stateDir: string, h: SignerHealth): void;  // <state>/health.json, atomic, 0600
//   // oracle/src/signer/evidence.ts
//   export function pruneEvidenceBodies(o: { stateDir: string; chainNowS: bigint }): string[]; // markets whose bodies/ went
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openPinStore } from "../../../src/pins.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { load } from "../../helpers/signer.ts";

interface ChainClock {
  record(chainS: number): "ok" | "rpc_stale";
  estimateS(): number | null;
  skewS(): number | null;
  clockOk(): boolean;
}
const chainMod = (): Promise<{
  createChainClock: (o: { wallNow: () => number; monoNow: () => number }) => ChainClock;
}> => load(new URL("../../../src/signer/chain.ts", import.meta.url));
const serviceMod = (): Promise<{
  signerPinMarkets: (p: { seriesMarkets(): string[] }, stateDir: string) => string[];
  writeHealth: (stateDir: string, h: Record<string, unknown>) => void;
}> => load(new URL("../../../src/signer/service.ts", import.meta.url));
const evidenceMod = (): Promise<{
  pruneEvidenceBodies: (o: { stateDir: string; chainNowS: bigint }) => string[];
}> => load(new URL("../../../src/signer/evidence.ts", import.meta.url));

const C = 1796969000; // chain seconds (2026-12-13)

describe("§19.1c chain clock (O32)", () => {
  async function clock(wallS = C): Promise<{ c: ChainClock; t: { wall: number; mono: number } }> {
    const t = { wall: wallS * 1000, mono: 5_000_000 };
    const { createChainClock } = await chainMod();
    return { c: createChainClock({ wallNow: () => t.wall, monoNow: () => t.mono }), t };
  }
  it("no Clock read yet: unknown, not ok", async () => {
    const { c } = await clock();
    assert.equal(c.estimateS(), null);
    assert.equal(c.clockOk(), false);
  });
  it("between reads the estimate runs on the monotonic clock", async () => {
    const { c, t } = await clock();
    assert.equal(c.record(C), "ok");
    t.mono += 5_000;
    t.wall += 5_000;
    assert.equal(c.estimateS(), C + 5);
    assert.equal(c.skewS(), 0);
    assert.equal(c.clockOk(), true);
  });
  it("skew 300 s ok, 301 s not (both directions)", async () => {
    for (const [d, ok] of [
      [300, true],
      [-300, true],
      [301, false],
      [-301, false],
    ] as const) {
      const { c } = await clock(C + d);
      c.record(C);
      assert.equal(c.clockOk(), ok, `skew ${String(d)}`);
    }
  });
  it("the reference is valid for 15 min; older → unknown", async () => {
    const { c, t } = await clock();
    c.record(C);
    t.mono += 900_000;
    t.wall += 900_000;
    assert.equal(c.clockOk(), true);
    t.mono += 1;
    t.wall += 1;
    assert.equal(c.estimateS(), null);
    assert.equal(c.clockOk(), false);
  });
  it("a read 120 s below the highest seen is accepted; 121 s → rpc_stale, reference not moved back", async () => {
    const { c } = await clock();
    assert.equal(c.record(C), "ok");
    assert.equal(c.record(C - 120), "ok");
    const { c: c2, t: t2 } = await clock();
    c2.record(C);
    assert.equal(c2.record(C - 121), "rpc_stale");
    assert.equal(c2.estimateS(), C);
    t2.mono += 1000;
    assert.equal(c2.estimateS(), C + 1);
  });
  it("the wall clock never moves the estimate (only Clock reads and the monotonic clock do)", async () => {
    const { c, t } = await clock();
    c.record(C);
    t.wall += 3_600_000;
    assert.equal(c.estimateS(), C);
    assert.equal(c.clockOk(), false);
  });
});

describe("§19.1 loop step 6: pinMarkets = series markets ∪ evidence directories", () => {
  it("the union of pinStore.seriesMarkets() and every directory under <state>/evidence/", async () => {
    const state = makeTmpDir("pow-svc");
    const store = openPinStore(state, { signerIndex: 0, now: () => 0 });
    store.putSeries({
      raw_data_hash: "aa".repeat(32),
      market: "MktSeries1",
      series_text: "POWOBS/1\n",
      fetch_ids: [1],
    });
    store.putSeries({
      raw_data_hash: "bb".repeat(32),
      market: "MktBoth",
      series_text: "POWOBS/1\n",
      fetch_ids: [2],
    });
    for (const m of ["MktBoth", "MktEvidenceOnly"])
      mkdirSync(join(state, "evidence", m), { recursive: true });
    writeFileSync(join(state, "evidence", "README.txt"), "a file, not a market\n");
    const { signerPinMarkets } = await serviceMod();
    assert.deepEqual(signerPinMarkets(store, state), ["MktBoth", "MktEvidenceOnly", "MktSeries1"]);
    store.close();
  });
  it("no evidence directory yet → just the series markets", async () => {
    const state = makeTmpDir("pow-svc");
    const { signerPinMarkets } = await serviceMod();
    assert.deepEqual(signerPinMarkets({ seriesMarkets: () => ["M1"] }, state), ["M1"]);
  });
});

describe("§19.1 loop step 6: evidence bodies go 30 days after final_seen; text files stay (D23)", () => {
  function setup(finalAtMs: number | null): string {
    const state = makeTmpDir("pow-evid");
    const dir = join(state, "evidence", "MktA");
    mkdirSync(join(dir, "bodies"), { recursive: true });
    writeFileSync(join(dir, "bodies", "ab".repeat(32)), "<html>body</html>");
    writeFileSync(join(dir, "series.txt"), "POWOBS/1\n");
    writeFileSync(join(dir, "sign-log.csv"), "nonce,report_sha256,outcome\n");
    const db = new DatabaseSync(join(state, "prune.sqlite"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS final_seen (market TEXT PRIMARY KEY, at_ms INTEGER NOT NULL)",
    );
    if (finalAtMs !== null)
      db.prepare("INSERT INTO final_seen VALUES (?, ?)").run("MktA", finalAtMs);
    db.close();
    return state;
  }
  const F = Date.UTC(2026, 10, 1); // final seen at
  const D30 = 30n * 86_400n;
  it("chain now = final_seen + 30 d − 1 s: kept; = final_seen + 30 d: bodies deleted, text kept", async () => {
    const { pruneEvidenceBodies } = await evidenceMod();
    const s1 = setup(F);
    assert.deepEqual(
      pruneEvidenceBodies({ stateDir: s1, chainNowS: BigInt(F / 1000) + D30 - 1n }),
      [],
    );
    assert.ok(existsSync(join(s1, "evidence", "MktA", "bodies")));
    assert.deepEqual(pruneEvidenceBodies({ stateDir: s1, chainNowS: BigInt(F / 1000) + D30 }), [
      "MktA",
    ]);
    assert.ok(!existsSync(join(s1, "evidence", "MktA", "bodies")));
    assert.deepEqual(readdirSync(join(s1, "evidence", "MktA")).sort(), [
      "series.txt",
      "sign-log.csv",
    ]);
  });
  it("a market never seen final keeps its bodies", async () => {
    const { pruneEvidenceBodies } = await evidenceMod();
    const s = setup(null);
    assert.deepEqual(
      pruneEvidenceBodies({ stateDir: s, chainNowS: BigInt(F / 1000) + 10n * D30 }),
      [],
    );
    assert.ok(existsSync(join(s, "evidence", "MktA", "bodies")));
  });
});

describe("§19.1 loop step 7: health.json", () => {
  const health = {
    index: "a",
    pubkey: "7pXh8Qx3W1TzZ3qYb5VjK3fZ8d2ZkqgJ9n4m6sYv1aBc",
    build: "r42",
    sources_ok: [200, 101],
    sources_failing: [],
    last_scan_chain_s: "1796969000",
    clock_skew_s: 2,
    markets: [
      {
        market_id: "7",
        status: "Trading",
        observation: {
          outcome: 0,
          value_mm: 260,
          observed_until: "1796947200",
          raw_data_hash: "c0".repeat(32),
        },
        reason: null,
      },
    ],
  };
  it("written atomically as <state>/health.json with mode 0600, the listed fields only", async () => {
    const state = makeTmpDir("pow-health");
    const { writeHealth } = await serviceMod();
    writeHealth(state, health);
    const p = join(state, "health.json");
    assert.equal(statSync(p).mode & 0o777, 0o600);
    const got = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(got).sort(), Object.keys(health).sort());
    assert.deepEqual(readdirSync(state), ["health.json"], "a temp file was left behind");
  });
  it("extra fields (a token, a signature, a path, an RPC URL) are never written", async () => {
    const state = makeTmpDir("pow-health");
    const { writeHealth } = await serviceMod();
    writeHealth(state, {
      ...health,
      token: "0f".repeat(32),
      signature: "5a".repeat(64),
      key_path: "/run/credentials/x/oracle-signer-a-key",
      rpc_url: "https://api.devnet.solana.com/?api-key=secret",
    });
    const text = readFileSync(join(state, "health.json"), "utf8");
    for (const n of ["0f".repeat(32), "5a".repeat(64), "/run/credentials", "api-key", "https://"])
      assert.ok(!text.includes(n), `health.json holds ${n}`);
  });
});
