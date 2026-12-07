// docs/oracle.md §20.26 / §20.27 hardening (review and audit of 2026-12-04): one byte decoding everywhere (BOM), one
// scan per shared body, the capture-relative window, loud evidence, the verify-evidence branches, the checker service on
// one slot with two bc-asws sources, the recorder's :20 slot and its restart rebuild.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "../../src/admin/solana.ts";
import type { FetchRequest, RawResponse } from "../../src/adapter.ts";
import { openArchive } from "../../src/archive.ts";
import {
  bcAswsCacheClear,
  bcAswsDepth,
  bcAswsExtract,
  bcAswsScanCount,
  decodeBody,
} from "../../src/depth-readers.ts";
import { bcAswsSlot, createRecorder } from "../../src/display-recorder.ts";
import { observe } from "../../src/settle.ts";
import { createChainClock } from "../../src/signer/chain.ts";
import { writeEvidence } from "../../src/signer/evidence.ts";
import { createSignerService } from "../../src/signer/service.ts";
import { loadSources, type SourceEntry } from "../../src/sources.ts";
import { makeMarket } from "../helpers/admin.ts";
import { lockFor, writeDepthSources } from "../helpers/depth.ts";
import {
  checkerRound,
  freshChecker,
  lookup,
  sec,
  v4Spec,
  type Checker,
} from "../helpers/depth-auto.ts";
import { fakeFetcher } from "../helpers/display-recorder.ts";
import {
  ASWS_ENDPOINT,
  HOUR,
  MIN,
  TAIL,
  TAIL_FETCHED,
  aswsAutoEntry,
  aswsEntry,
  aswsText,
  bcDoc,
  rawResponse,
  tranAutoEntry,
  tranName,
  tranPublished,
  tranText,
  utc,
} from "../helpers/bc.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import {
  FILE_61690SF,
  bodyForUrl,
  rawResponse as suedResponse,
  suedtirolAutoEntry,
} from "../helpers/suedtirol.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const doc = bcDoc([
  aswsAutoEntry({ id: 921 }),
  aswsAutoEntry({ id: 922, sid: "2F10P" }),
  aswsEntry({ id: 923 }),
  aswsEntry({ id: 924, sid: "2F10P" }),
  tranAutoEntry({ id: 925 }),
  suedtirolAutoEntry({ id: 926 }),
]);
const files = writeDepthSources(makeTmpDir("bc-hard-src"), doc, lockFor(doc));
const ALL = loadSources(files.sources, files.lock);
const WHISTLER = ALL.get(921)!;
const tail = aswsText(TAIL);
const sha = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");

describe("one byte decoding: decodeBody strips a BOM, refuses malformed UTF-8", () => {
  it("BOM stripped; bad bytes refused", () => {
    assert.equal(decodeBody(Buffer.from("﻿DATE(UTC)", "utf8")), "DATE(UTC)");
    assert.throws(() => decodeBody(Uint8Array.from([0xff, 0xfe, 0x41])));
  });
});

describe("one scan per shared body and capture; refusal before any split", () => {
  it("5 stations on one body: one scan; another capture: one more", () => {
    bcAswsCacheClear();
    const n0 = bcAswsScanCount();
    const h = sha(tail);
    for (const id of ["3A20P", "2F10P", "2C09Q", "2F05P", "1D16P"])
      bcAswsDepth(() => tail, { stationId: id, capturedMs: TAIL_FETCHED, sha256: h });
    assert.equal(bcAswsScanCount() - n0, 1);
    bcAswsDepth(tail, { stationId: "3A20P", capturedMs: TAIL_FETCHED }); // no hash given: scanned afresh, never cached
    assert.equal(bcAswsScanCount() - n0, 2);
    bcAswsDepth(tail, { stationId: "3A20P", capturedMs: TAIL_FETCHED + HOUR, sha256: h });
    assert.equal(bcAswsScanCount() - n0, 3);
  });
  it("an 8 MiB body of newlines is refused fast (row count before the split)", () => {
    const t0 = Date.now();
    assert.throws(
      () =>
        bcAswsDepth("\n".repeat(8 * 1024 * 1024), { stationId: "3A20P", capturedMs: TAIL_FETCHED }),
      /more rows than a water year/,
    );
    assert.ok(Date.now() - t0 < 1000, `${String(Date.now() - t0)} ms`);
  });
});

describe("the window ends at the newest row at or before the capture", () => {
  const lines = tail.split("\r\n");
  const row18 = lines.find((l) => l.startsWith("2026-12-04 18:00"))!;
  const withRows = (...times: string[]): string =>
    tail.trimEnd() + "\r\n" + times.map((t) => `${t}${row18.slice(16)}`).join("\r\n") + "\r\n";
  const base = bcAswsDepth(tail, { stationId: "3A20P", capturedMs: TAIL_FETCHED });
  it("a far-future row and a row +3 h after the capture change nothing (ignored)", () => {
    const t = withRows("2026-12-04 22:00", "2099-01-01 00:00");
    const p = bcAswsDepth(t, { stationId: "3A20P", capturedMs: TAIL_FETCHED });
    assert.deepEqual(p, base);
    assert.equal(p.through_ms, utc(2026, 12, 4, 18));
  });
  it("without the cap the same rows would move the window (control: a later capture sees them)", () => {
    const t = withRows("2026-12-04 22:00");
    const p = bcAswsDepth(t, { stationId: "3A20P", capturedMs: utc(2026, 12, 4, 23) });
    assert.equal(p.through_ms, utc(2026, 12, 4, 22));
  });
  it("every row after the capture: refused", () => {
    assert.throws(
      () => bcAswsDepth(tail, { stationId: "3A20P", capturedMs: utc(2026, 11, 1) }),
      /no row at or before the capture/,
    );
  });
  it("an extract made for a capture reads the same at that capture", () => {
    const t = withRows("2099-01-01 00:00");
    const x = bcAswsExtract(t, { stationId: "3A20P", capturedMs: TAIL_FETCHED });
    assert.ok(!x.includes("2099"));
    assert.deepEqual(bcAswsDepth(x, { stationId: "3A20P", capturedMs: TAIL_FETCHED }), base);
  });
});

describe("loader: a consent key is refused on bc-asws and swob-bc-tran", () => {
  for (const [label, e] of [
    ["bc-asws", aswsAutoEntry({ id: 931 })],
    ["swob-bc-tran", tranAutoEntry({ id: 932 })],
  ] as const)
    it(label, () => {
      const x = structuredClone(e);
      x["consent"] = { date: "2026-12-04", ref: "x" };
      const d = bcDoc([x]);
      const f = writeDepthSources(makeTmpDir("bc-consent"), d, lockFor(d));
      assert.throws(
        () => loadSources(f.sources, f.lock),
        /consent.*only allowed for networks nwac, lwd-bayern, arpav, lwd-smet and avalanche-canada/,
      );
    });
});

// ---------------------------------------------------------------- evidence and verify-evidence

const MARKET = "EvBc1111111111111111111111111111111111111111";
function bundle(c: Checker, src: SourceEntry, ws: number, we: number, threshold = 100): string {
  const r = observe(v4Spec(src, ws, we, threshold), lookup(c.pins), we + 6 * HOUR);
  const o = r.observation;
  return writeEvidence({
    stateDir: c.stateDir,
    market: MARKET,
    onchain: {
      market_id: "9",
      status: "Disputed",
      source_id: src.id,
      report_value_mm: o?.value_mm ?? null,
      report_observed_until: o === null ? null : o.observed_until.toString(),
      report_raw_data_hash: o?.raw_data_hash ?? null,
      dispute_deadline: "0",
    },
    rulesText: null,
    entry: src,
    backup: null,
    observation: o,
    verdict: "agree",
    archive: c.archive,
    pins: c.pins,
    sinceMs: ws - 86_400_000,
    window: { start_s: sec(ws), end_s: sec(we) },
  });
}
const verify = (dir: string) =>
  spawnSync(process.execPath, [join(ORACLE_ROOT, "scripts", "verify-evidence.ts"), dir], {
    cwd: ORACLE_ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });

// tz 2026e: British Columbia is UTC-7 all year from 2026, so the day ends 08:00 MST = 15:00Z (not 16:00Z of tz 2025b), the
// anchor window 06:00-10:00 is 13Z..17Z and an anchor needs its cell at 17Z (anchor + 120 min).
describe("evidence of a bc-asws entry (with a BOM in the served body) and verify-evidence", () => {
  const bom = (u: string, at: number): RawResponse => rawResponse("﻿" + tail, u, at);
  it("engine ok on a BOM body, the bundle holds the extract (no BOM), verify-evidence reproduces the anchors", () => {
    const c = freshChecker("bc-evidence");
    const r = checkerRound(c, WHISTLER, utc(2026, 12, 4, 19), {
      web: (u) => bom(u, TAIL_FETCHED),
    });
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
    assert.equal(c.pins.getAnchor(921, utc(2026, 12, 4, 15))?.mm, 220);
    const d = bundle(c, WHISTLER, utc(2026, 12, 2, 15), utc(2026, 12, 4, 15));
    const names = readdirSync(join(d, "depth"));
    assert.equal(names.length, 1, names.join(" "));
    assert.match(names[0]!, /^\d{8}T\d{6}Z_bc-asws-3A20P\.csv$/);
    const x = readFileSync(join(d, "depth", names[0]!), "utf8");
    assert.ok(!x.startsWith("﻿") && x.startsWith("DATE(UTC),3A20P "));
    assert.equal(x.split("\r\n")[0]!.split(",").length, 2);
    const v = verify(d);
    assert.equal(v.status, 0, v.stdout + v.stderr);
    assert.ok(!/^FAIL/m.test(v.stdout), v.stdout);
    const csv = readFileSync(join(d, "anchors.csv"), "utf8");
    for (const mm of ["90", "230", "220"]) assert.ok(csv.includes(`,${mm},`), csv);
  });
  it("a tampered extract reading: verify-evidence exits 1", () => {
    const c = freshChecker("bc-evidence-tamper");
    checkerRound(c, WHISTLER, utc(2026, 12, 4, 19), { web: (u) => bom(u, TAIL_FETCHED) });
    const d = bundle(c, WHISTLER, utc(2026, 12, 2, 15), utc(2026, 12, 4, 15));
    const p = join(d, "depth", readdirSync(join(d, "depth"))[0]!);
    const t = readFileSync(p, "utf8").replace(/2026-12-04 1[3-7]:00,\d+\.\d/g, (m) =>
      m.replace(/,\d+/, ",31"),
    );
    assert.notEqual(t, readFileSync(p, "utf8"));
    writeFileSync(p, t);
    assert.equal(verify(d).status, 1);
  });
  it("an extract that cannot be made is loud: a reason file in depth/, never a silent skip", () => {
    const c = freshChecker("bc-evidence-loud");
    const good = checkerRound(c, WHISTLER, utc(2026, 12, 4, 19), {
      web: (u) => rawResponse(tail, u, TAIL_FETCHED),
    });
    assert.ok(good.result.ok);
    // the archived body of the pinning round is replaced by malformed bytes under its own row
    const bad = Uint8Array.from([0xff, 0xfe, 0x41]);
    const c2 = freshChecker("bc-evidence-loud2");
    const resp: RawResponse = {
      ...rawResponse("x", ASWS_ENDPOINT, TAIL_FETCHED),
      body: bad,
      body_sha256: sha(bad),
    };
    const id = c2.archive.recordFetch({
      source_id: 921,
      response: resp,
      slot_ms: utc(2026, 12, 4, 19),
      clock_ok: true,
    });
    c2.archive.setParse(id, good.result, null);
    const d = bundle(c2, WHISTLER, utc(2026, 12, 2, 15), utc(2026, 12, 4, 15));
    const names = readdirSync(join(d, "depth"));
    assert.equal(names.length, 1, names.join(" "));
    assert.match(names[0]!, /\.extract-failed\.txt$/);
    assert.match(readFileSync(join(d, "depth", names[0]!), "utf8"), /failed/);
  });
});

describe("verify-evidence branches: swob-bc-tran and suedtirol-meteo", () => {
  it("swob-bc-tran: Southridge 12-03 -> 12-04 (710 and 710 mm) verifies; file names <capture>_<YYYYMMDD>_<HH>.xml", () => {
    const c = freshChecker("bc-evidence-tran");
    const src = ALL.get(925)!;
    const web = (u: string, at: number): RawResponse => {
      const m = /\/(\d{4})-(\d\d)-(\d\d)-(\d\d)00-bc-tran-31321-AUTO-swob\.xml$/.exec(u)!;
      if (!tranPublished(utc(+m[1]!, +m[2]!, +m[3]!, +m[4]!), at))
        return rawResponse("Not Found", u, at, "text/html", 404);
      try {
        return rawResponse(
          tranText(tranName("31321", +m[1]!, +m[2]!, +m[3]!, +m[4]!)),
          u,
          at,
          "application/xml",
        );
      } catch {
        return rawResponse("Not Found", u, at, "text/html", 404);
      }
    };
    // rounds at 18:07Z ask 13Z..18Z; 18Z is not published yet (404), the anchors (15Z, window 13Z..17Z) need no later hour
    for (const slot of [utc(2026, 12, 3, 18, 7), utc(2026, 12, 4, 18, 7)])
      assert.ok(checkerRound(c, src, slot, { web }).result.ok);
    const d = bundle(c, src, utc(2026, 12, 3, 15), utc(2026, 12, 4, 15));
    assert.ok(
      readdirSync(join(d, "depth")).every((n) => /^\d{8}T\d{6}Z_\d{8}_\d{2}\.xml$/.test(n)),
    );
    const v = verify(d);
    assert.equal(v.status, 0, v.stdout + v.stderr);
  });
  it("suedtirol-meteo: Piz La Ila 12-03 -> 12-04 verifies (the branch exists; before it fell to the SWOB reader)", () => {
    const c = freshChecker("bc-evidence-sued");
    const src = ALL.get(926)!;
    const A3 = utc(2026, 12, 3, 7);
    const A4 = utc(2026, 12, 4, 7);
    for (const slot of [A3 + 2 * HOUR, A4 + 2 * HOUR])
      assert.ok(
        checkerRound(c, src, slot, {
          web: (u, at) => suedResponse(bodyForUrl(u, at, FILE_61690SF), u, at),
          lagMs: 7 * MIN,
        }).result.ok,
      );
    const d = bundle(c, src, A3, A4, 100);
    assert.ok(readdirSync(join(d, "depth")).every((n) => /_suedtirol-61690SF\.json$/.test(n)));
    const v = verify(d);
    assert.equal(v.status, 0, v.stdout + v.stderr);
    assert.ok(!/^FAIL/m.test(v.stdout), v.stdout);
  });
});

// ---------------------------------------------------------------- the checker service

describe("checker service: two bc-asws sources on one slot", () => {
  const sources = new Map([
    [921, ALL.get(921)!],
    [922, ALL.get(922)!],
  ]);
  function rig(ok: boolean) {
    const c = freshChecker("bc-svc");
    const wall = { now: utc(2026, 12, 4, 19, 30) };
    const calls: { url: string; at: number }[] = [];
    const address = new PublicKey(new Uint8Array(32).fill(5));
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
        listen: { kind: "path", path: join(c.stateDir, "sock") },
        fetchFixtures: null,
        testNowOffsetMs: null,
        keydSocket: "",
        tokenPath: "",
        stateDir: c.stateDir,
        build: "test",
        quotaBytes: null,
      },
      config: { programId: new PublicKey(new Uint8Array(32).fill(7)) } as never,
      sources,
      archive: c.archive,
      pins: c.pins,
      chain: {
        readClock: () => Promise.resolve(BigInt(Math.floor(wall.now / 1000))),
        readConfig: () => Promise.reject(new Error("not used")),
        readMarket: () => Promise.resolve(null),
        scanMarkets: () =>
          Promise.resolve([
            {
              address,
              account: makeMarket({
                market_id: 9n,
                source_id: 921,
                threshold_mm: 300,
                window_start: sec(utc(2026, 12, 5, 15)),
                window_end: sec(utc(2026, 12, 6, 15)),
                status: "Trading",
              }),
            },
          ]),
      },
      clock: createChainClock({ wallNow: () => wall.now, monoNow: () => wall.now }),
      keyd: {
        hello: () => Promise.resolve({ pubkey_hex: "00", state: "ok", reason: null }),
        sign: () => Promise.resolve({ refused: "test" }),
      },
      fetcher: {
        get: (req: FetchRequest) => {
          calls.push({ url: req.url, at: wall.now });
          if (!ok)
            return Promise.resolve({
              ok: false as const,
              error: "network" as const,
              detail: "down",
              url: req.url,
            });
          const at = wall.now + 2000;
          return Promise.resolve({
            ok: true as const,
            response: rawResponse(tail, req.url, Math.max(at, TAIL_FETCHED)),
          });
        },
      },
      ownPubkey: new PublicKey(new Uint8Array(32).fill(3)),
      wallNow: () => wall.now,
      log: () => undefined,
    });
    return {
      c,
      calls,
      async runTo(to: number) {
        for (; wall.now <= to; wall.now += MIN) await svc.tick().then(() => svc.idle());
      },
    };
  }
  it("one fetcher.get per slot for both sources; a row archived per source", async () => {
    const r = rig(true);
    await r.runTo(utc(2026, 12, 4, 21, 30));
    assert.ok(r.calls.length >= 2, String(r.calls.length));
    const rows921 = r.c.archive.listFetches(921).filter((x) => x.slot_ms !== null);
    const rows922 = r.c.archive.listFetches(922).filter((x) => x.slot_ms !== null);
    assert.equal(rows921.length, r.calls.length);
    assert.equal(rows922.length, r.calls.length);
    for (const c of r.calls) assert.equal(c.url, ASWS_ENDPOINT);
    assert.deepEqual(
      rows921.map((x) => x.slot_ms),
      rows922.map((x) => x.slot_ms),
    );
  });
  it("a shared failure marks a gap for each source", async () => {
    const r = rig(false);
    await r.runTo(utc(2026, 12, 4, 21, 30));
    assert.ok(r.calls.length >= 2);
    const g921 = r.c.archive.gaps(921);
    const g922 = r.c.archive.gaps(922);
    assert.ok(g921.length >= 1 && g922.length >= 1);
    assert.equal(g921.length, g922.length);
    assert.equal(r.calls.length, g921.length);
  });
});

// ---------------------------------------------------------------- the display recorder

describe("display recorder: :20 slot, one request for N sources, restart rebuild scans each body once", () => {
  it("bcAswsSlot is the latest :20 UTC at or before the time", () => {
    assert.equal(bcAswsSlot(utc(2026, 12, 4, 20, 19, 59)), utc(2026, 12, 4, 19, 20));
    assert.equal(bcAswsSlot(utc(2026, 12, 4, 20, 20)), utc(2026, 12, 4, 20, 20));
  });
  function rig(stateDir: string, start: number) {
    const clock = { now: start };
    const fetcher = fakeFetcher(
      () => clock.now,
      (u): RawResponse => rawResponse(tail, u, clock.now),
    );
    const srcs = new Map([
      [923, ALL.get(923)!],
      [924, ALL.get(924)!],
    ]);
    const rec = createRecorder({
      stateDir,
      feedDir: join(makeTmpDir("bc-hard-feed"), "feed"),
      sources: srcs,
      parsers: new Map(),
      display: new Map(
        [...srcs].map(([id, s]) => [id, { name: s.resort, place: s.resort, region: s.region }]),
      ),
      markets: () => [],
      fetcher,
      now: () => clock.now,
    });
    return {
      calls: fetcher.calls,
      clock,
      async runTo(to: number) {
        for (; clock.now <= to; clock.now += MIN) await rec.tick();
      },
      close: () => {
        rec.close();
      },
    };
  }
  it("started at 20:30: one request for both sources; then only at :20 (21:20, 22:20)", async () => {
    const r = rig(makeTmpDir("bc-hard-state"), utc(2026, 12, 4, 20, 30));
    await r.runTo(utc(2026, 12, 4, 22, 40));
    assert.deepEqual(
      r.calls.map((c) => new Date(c.at).toISOString().slice(11, 16)),
      ["20:30", "21:20", "22:20"],
    );
    r.close();
  });
  it("a restart rebuilds N=2 sources from the archive: one scan per archived round, not per source", async () => {
    const dir = makeTmpDir("bc-hard-rebuild");
    const r = rig(dir, utc(2026, 12, 4, 20, 30));
    await r.runTo(utc(2026, 12, 4, 22, 40));
    r.close();
    const a = openArchive(dir);
    const rounds = new Set(a.listFetches(923).map((x) => x.slot_ms));
    a.close();
    assert.equal(rounds.size, 3);
    bcAswsCacheClear();
    const n0 = bcAswsScanCount();
    const r2 = rig(dir, utc(2026, 12, 4, 22, 41));
    assert.equal(bcAswsScanCount() - n0, rounds.size);
    r2.close();
  });
});
