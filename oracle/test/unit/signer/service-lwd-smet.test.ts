// docs/oracle.md §20.23 through the REAL checker service (createSignerService), fakes only at its edges: lwd-smet
// rounds happen at the two daily slots (11:00 and 13:00 Europe/Vienna), each request carries the entry's consent, a
// round parses the gzip file, and the persistent request cap of §20.18 holds (restarts, crash after recording).
// "Sent" = a call reaching the injected fetcher. Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { PublicKey } from "../../../src/admin/solana.ts";
import type { FetchRequest } from "../../../src/adapter.ts";
import type { FetchOutcome } from "../../../src/fetch.ts";
import { rulesInputFor } from "../../../src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import { createChainClock } from "../../../src/signer/chain.ts";
import { createSignerService } from "../../../src/signer/service.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { makeMarket } from "../../helpers/admin.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import {
  MIN,
  OOE_AUTO_ID,
  TIROL_AUTO_ID,
  lwdAutoEntry,
  lwdDoc,
  gzFixture,
  rawResponse,
  utc,
} from "../../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

installOfflineFetch();

const d = lwdDoc([lwdAutoEntry("tirol"), lwdAutoEntry("ooe")]);
const paths = writeDepthSources(makeTmpDir("lwd-svc-src"), d, lockFor(d));
const LOADED = loadSources(paths.sources, paths.lock);
const TIROL: SourceEntry = LOADED.get(TIROL_AUTO_ID)!;
const OOE_SRC: SourceEntry = LOADED.get(OOE_AUTO_ID)!;
const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));
const iso = (ms: number) => new Date(ms).toISOString();

function v4Account(src: SourceEntry, ws: number, we: number) {
  const text = buildRulesText(
    rulesInputFor({
      marketId: 9n,
      entry: src,
      backup: null,
      thresholdMm: 300,
      windowStart: sec(ws),
      windowEnd: sec(we),
      disputeWindow: 43_200n,
      disputeBond: 5_000_000n,
    }),
  );
  return makeMarket({
    market_id: 9n,
    source_id: src.id,
    threshold_mm: 300,
    window_start: sec(ws),
    window_end: sec(we),
    dispute_window: 43_200n,
    dispute_bond: 5_000_000n,
    rules_hash: rulesHash(text),
    status: "Trading",
  });
}

type Checker = ReturnType<typeof freshChecker>;
type Send = (req: FetchRequest, now: number) => Promise<FetchOutcome>;
interface Sent {
  url: string;
  at: number;
  consent: boolean | undefined;
}
const failWith =
  (error: "timeout" | "network"): Send =>
  (req) =>
    Promise.resolve({ ok: false, error, detail: "fake reset", url: req.url });
const serve =
  (id: string): Send =>
  (req, now) =>
    Promise.resolve({ ok: true, response: rawResponse(gzFixture(id), req.url, now + 2000) });

function startChecker(o: {
  c: Checker;
  src: SourceEntry;
  at: number;
  send: Send;
  sent: Sent[];
  win: [number, number];
}) {
  const wall = { now: o.at };
  const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
  const address = new PublicKey(new Uint8Array(32).fill(5));
  const clock = createChainClock({ wallNow: () => wall.now, monoNow: () => wall.now });
  const svc = createSignerService({
    settings: {
      index: 0,
      letter: "a",
      rpcUrl: "http://127.0.0.1:1",
      configPath: "",
      idlPath: "",
      sourcesPath: "",
      lockPath: "",
      marketScanS: 60,
      httpTimeoutMs: 1000,
      listen: { kind: "path", path: join(o.c.stateDir, "sock") },
      fetchFixtures: null,
      testNowOffsetMs: null,
      keydSocket: "",
      tokenPath: "",
      stateDir: o.c.stateDir,
      build: "test",
      quotaBytes: null,
    },
    config: { programId: new PublicKey(new Uint8Array(32).fill(7)) } as never,
    sources: new Map([[o.src.id, o.src]]),
    archive: o.c.archive,
    pins: o.c.pins,
    chain: {
      readClock: () => Promise.resolve(BigInt(Math.floor(wall.now / 1000))),
      readConfig: () => Promise.reject(new Error("not used")),
      readMarket: () => Promise.resolve(null),
      scanMarkets: () =>
        Promise.resolve([{ address, account: v4Account(o.src, o.win[0], o.win[1]) }]),
    },
    clock,
    keyd: {
      hello: () => Promise.resolve({ pubkey_hex: "00", state: "ok", reason: null }),
      sign: () => Promise.resolve({ refused: "test" }),
    },
    fetcher: {
      get: (req: FetchRequest, _hosts: readonly string[], opts?: { consent?: boolean }) => {
        o.sent.push({ url: req.url, at: wall.now, consent: opts?.consent });
        return o.send(req, wall.now);
      },
    },
    ownPubkey: new PublicKey(new Uint8Array(32).fill(3)),
    wallNow: () => wall.now,
    log: (msg, fields) => logs.push({ msg, ...(fields === undefined ? {} : { fields }) }),
  });
  return {
    wall,
    logs,
    async runTo(to: number) {
      for (; wall.now <= to; wall.now += MIN) {
        try {
          await svc.tick().then(() => svc.idle());
        } catch {
          // only the chain side of tick() can throw here: a source round that throws is logged as source_failed inside its lane and never reaches the tick
        }
      }
    },
  };
}
const maxPer60 = (sent: Sent[]): number => {
  const ts = sent.map((s) => s.at).sort((a, b) => a - b);
  let best = 0;
  for (let i = 0; i < ts.length; i++) {
    let n = 0;
    for (let j = i; j < ts.length && ts[j]! - ts[i]! < 60 * MIN; j++) n++;
    best = Math.max(best, n);
  }
  return best;
};
const show = (sent: Sent[]) => sent.map((s) => `${iso(s.at)} ${s.url}`).join("\n");

// 2026-12-05 (CET, UTC+1): slots 11:00 = 10:00Z, 13:00 = 12:00Z; market 08:00 12-05 -> 12-07 (07:00Z)
const WIN: [number, number] = [utc(2026, 12, 5, 7), utc(2026, 12, 7, 7)];
const S11 = utc(2026, 12, 5, 10);
const S13 = utc(2026, 12, 5, 12);

describe("§20.23 checker: two daily slots, consent passed, one request per slot", () => {
  it("a day of ticks from 08:00Z: requests only at 10:00Z and 12:00Z, to the entry endpoint, with consent: true", async () => {
    const c = freshChecker("lwd-svc-day");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: TIROL,
      at: utc(2026, 12, 5, 8),
      send: serve("SAUL2"),
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 5, 20));
    assert.deepEqual(
      sent.map((s) => s.at),
      [S11, S13],
      show(sent),
    );
    for (const s of sent) {
      assert.equal(s.url, TIROL.endpoint);
      assert.equal(s.consent, true);
    }
    assert.ok(!p.logs.some((l) => l.msg === "rate_cap"), "no cap hit in normal operation");
  });
  it("Oberösterreich (lawinen.at, ooe) works the same", async () => {
    const c = freshChecker("lwd-svc-ooe");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: OOE_SRC,
      at: utc(2026, 12, 5, 8),
      send: serve("KATR1"),
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 5, 13));
    assert.deepEqual(
      sent.map((s) => s.at),
      [S11, S13],
      show(sent),
    );
    assert.equal(sent[0]!.url, OOE_SRC.endpoint);
  });
  it("a good round is archived and parsed (no parser_drift alert)", async () => {
    const c = freshChecker("lwd-svc-parse");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: TIROL,
      at: utc(2026, 12, 5, 9),
      send: serve("SAUL2"),
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 5, 10, 5));
    const rows = c.archive.listFetches(TIROL_AUTO_ID);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, 200);
    assert.equal(rows[0]!.parse?.ok, true, JSON.stringify(rows[0]!.parse));
    assert.ok(
      !p.logs.some(
        (l) => l.msg === "alert" && String(l.fields?.["subject"]).includes("parser_drift"),
      ),
    );
  });
  it("a body that is not gzip fails the round (parse not ok), never a value", async () => {
    const c = freshChecker("lwd-svc-bad");
    const sent: Sent[] = [];
    const bad: Send = (req, now) =>
      Promise.resolve({
        ok: true,
        response: rawResponse(Buffer.from("SMET 1.2 ASCII\n"), req.url, now),
      });
    const p = startChecker({ c, src: TIROL, at: utc(2026, 12, 5, 9), send: bad, sent, win: WIN });
    await p.runTo(utc(2026, 12, 5, 10, 5));
    const rows = c.archive.listFetches(TIROL_AUTO_ID);
    assert.equal(rows[0]?.parse?.ok, false);
  });
});

describe("§20.23 cap: restarts with failing fetches never exceed 2 requests per 60 minutes", () => {
  for (const error of ["timeout", "network"] as const)
    it(`${error}: at most one request for the 11:00 slot over five restarts; the 13:00 slot once`, async () => {
      const c = freshChecker("lwd-cap-a");
      const sent: Sent[] = [];
      for (let k = 0; k < 5; k++) {
        const at = utc(2026, 12, 5, 10, 30 + 2 * k);
        const p = startChecker({ c, src: TIROL, at, send: failWith(error), sent, win: WIN });
        await p.runTo(at + MIN);
      }
      assert.ok(sent.length <= 1, show(sent));
      const last = startChecker({
        c,
        src: TIROL,
        at: utc(2026, 12, 5, 10, 41),
        send: failWith(error),
        sent,
        win: WIN,
      });
      await last.runTo(utc(2026, 12, 5, 13, 30));
      assert.ok(maxPer60(sent) <= 2, show(sent));
      assert.equal(sent.filter((s) => s.at >= S13 && s.at < S13 + 60 * MIN).length, 1, show(sent));
    });
  it("a crash right after the attempt is recorded: a restart sends nothing for that slot", async () => {
    const c = freshChecker("lwd-cap-b");
    const sent: Sent[] = [];
    const crash: Send = () => {
      throw new Error("process killed during the request");
    };
    const p1 = startChecker({ c, src: TIROL, at: S11 + 30 * MIN, send: crash, sent, win: WIN });
    await p1.runTo(S11 + 30 * MIN);
    const before = sent.length;
    const p2 = startChecker({
      c,
      src: TIROL,
      at: S11 + 31 * MIN,
      send: serve("SAUL2"),
      sent,
      win: WIN,
    });
    await p2.runTo(S13 - MIN);
    assert.ok(before <= 1);
    assert.equal(sent.length, before, show(sent));
  });
  it("the attempt is in the archive before the fetcher is called", async () => {
    const c = freshChecker("lwd-cap-c");
    const sent: Sent[] = [];
    let seen: boolean | null = null;
    const probe: Send = (req, now) => {
      seen = c.archive.hasAttempt(TIROL_AUTO_ID, S11);
      return serve("SAUL2")(req, now);
    };
    const p = startChecker({ c, src: TIROL, at: S11, send: probe, sent, win: WIN });
    await p.runTo(S11 + MIN);
    assert.equal(seen, true);
  });
  it("source_down after 2 consecutive failed slot rounds (not 4)", async () => {
    const c = freshChecker("lwd-down");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: TIROL,
      at: utc(2026, 12, 5, 9),
      send: failWith("network"),
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 5, 13));
    assert.equal(sent.length, 2, show(sent));
    const alerts = p.logs
      .filter((l) => l.msg === "alert")
      .map((l) => String(l.fields?.["subject"]));
    assert.ok(
      alerts.some((a) => a.startsWith("source_down")),
      alerts.join(","),
    );
  });
});
