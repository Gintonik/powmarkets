// Regression tests for docs/webapp.md §13 (review + security audit rulings, 2026-11-30):
// R2 snow-so-far `latest` fields, R3 called-off variants (server side), R6 proxy trust and per-IP
// in-flight cap, R7 robustness (streamed Open-Meteo cap, per-market rules isolation), R12 nickname
// prefix/suffix rule and rn/4/7 mappings, R13 Caddy default logger and the W1 import-graph scan.
// R4 and R5 (indexer, leaderboard) are in review1-indexer.test.ts.
//
// INVENTED names (contract to align):
// - MarketSummary.called_off: { reason: "void_market" | "void_stale_dispute"; never_reported_day: string | null } | null
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Keypair } from "@solana/web3.js";
import { parseFeedFile, snowSoFar } from "../../src/readings.ts";
import { createNicknameStore, skeleton } from "../../src/nickname.ts";
import { startWeb } from "../../src/server.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { createLogger } from "../../../common/src/log.ts";
import { openDb } from "../../../common/src/db.ts";
import { SERVICES_ROOT } from "../../../common/test/helpers/env.ts";
import { pdas, signDetached } from "../../../common/test/helpers/program.ts";
import { redirectingFetch } from "../../../common/test/helpers/rpc-stub.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import bs58 from "bs58";
import {
  RPC_URL_WITH_KEY,
  T0,
  TestClock,
  baseEnv,
  display,
  http,
  plainChain,
  postJson,
  source,
  startChainStub,
  startFakeUpstream,
  startTestWeb,
  type Reply,
} from "../helpers/web.ts";

// ---------------------------------------------------------------- R2

const M12 = pdas.market(12n)[0].toBase58();
const NOW = Date.UTC(2026, 11, 3, 14) / 1000;
type Feed = Record<string, unknown> & { latest: Record<string, unknown> | null };
function feed(mut: (f: Feed) => void = () => undefined): Feed {
  const raw = readFileSync(new URL("../fixtures/feed-7.json", import.meta.url), "utf8").replace(
    "MARKET_12_PUBKEY",
    M12,
  );
  const f = JSON.parse(raw) as Feed;
  mut(f);
  return f;
}
function pins(f: Feed): { days: { day: string; status: string }[] } {
  return (f.pins_by_market as Record<string, { days: { day: string; status: string }[] }>)[M12]!;
}
function latestOf(f: Feed): Record<string, unknown> {
  const parsed = parseFeedFile(f, 7);
  if (parsed === null) assert.fail("fixture must pass the schema");
  const v = snowSoFar(
    {
      phase: "open",
      source_id: 7,
      address: M12,
      market_id: "12",
      window_days: [{ date: "2026-12-02" }, { date: "2026-12-03" }, { date: "2026-12-04" }],
    },
    "Alta official snow report 7",
    parsed,
    NOW,
  );
  if (v.latest === null) assert.fail("latest expected");
  return v.latest;
}

describe("R2: snow-so-far latest carries value_text, stamp_as_printed and not_locked", () => {
  it("value_text and stamp_as_printed verbatim from the feed", () => {
    const l = latestOf(feed());
    assert.equal(l.value_text, '4.7"');
    assert.equal(l.stamp_as_printed, "Updated 6:02 AM MST");
  });
  it("not_locked true when the latest day's pin is pending", () => {
    assert.equal(latestOf(feed()).not_locked, true);
  });
  it("not_locked true when the latest day's pin is disagree", () => {
    assert.equal(
      latestOf(
        feed((f) => {
          pins(f).days[1]!.status = "disagree";
        }),
      ).not_locked,
      true,
    );
  });
  it("not_locked false when the latest day's pin is locked", () => {
    assert.equal(
      latestOf(
        feed((f) => {
          pins(f).days[1]!.status = "locked";
        }),
      ).not_locked,
      false,
    );
  });
  it("not_locked true when the latest day is absent from pins_by_market", () => {
    assert.equal(
      latestOf(
        feed((f) => {
          f.pins_by_market = {};
        }),
      ).not_locked,
      true,
    );
    assert.equal(
      latestOf(
        feed((f) => {
          pins(f).days.pop();
        }),
      ).not_locked,
      true,
    );
  });
});

// ---------------------------------------------------------------- R3

describe("R3: called off, server side (no result value; void_market vs void_stale_dispute)", () => {
  it("both variants: phase called_off, no report value, the variant is named", async () => {
    const disputer = Keypair.generate().publicKey;
    const chain = await plainChain([
      { marketId: 30n, status: "Finalized", outcome: "Void" },
      {
        marketId: 31n,
        status: "Finalized",
        outcome: "Void",
        reportOutcome: "Yes",
        reportValueMm: 250,
        reportObservedUntil: T0 - 86_400n,
        proposedAt: T0 - 9n * 86_400n,
        disputeDeadline: T0 - 9n * 86_400n + 43_200n,
        disputer,
        disputedAt: T0 - 8n * 86_400n,
      },
    ]);
    const t = await startTestWeb({ chain });
    try {
      await t.web.pollOnce();
      const r = await get(t.port, "/api/markets?all=1");
      assert.equal(r.status, 200, r.text);
      const ms = r.body.markets as Record<string, unknown>[];
      const by = (id: string) => ms.find((m) => m.market_id === id)!;
      for (const id of ["30", "31"]) {
        const m = by(id);
        assert.equal(m.phase, "called_off");
        const report = m.report as Record<string, unknown> | null;
        assert.ok(
          report === null || report.value_mm === undefined || report.value_mm === null,
          `market ${id} shows a result value: ${JSON.stringify(report)}`,
        );
        assert.ok(!r.text.includes('"value_mm":250'), "the challenged report value never appears");
      }
      const c30 = by("30").called_off as Record<string, unknown> | null;
      const c31 = by("31").called_off as Record<string, unknown> | null;
      assert.ok(c30 !== null && typeof c30 === "object", JSON.stringify(by("30")));
      assert.ok(c31 !== null && typeof c31 === "object", JSON.stringify(by("31")));
      assert.equal(c30.reason, "void_market");
      assert.equal(c31.reason, "void_stale_dispute");
      assert.ok("never_reported_day" in c30);
      // the single-market route too
      const one = await get(t.port, "/api/markets/31");
      assert.equal((one.body.called_off as Record<string, unknown>).reason, "void_stale_dispute");
      assert.ok(!one.text.includes('"value_mm":250'));
    } finally {
      await t.close();
    }
  });
  it("not called off → called_off null", async () => {
    const t = await startTestWeb({ chain: await plainChain() });
    try {
      await t.web.pollOnce();
      const m = (await get(t.port, "/api/markets?all=1")).body.markets as Record<string, unknown>[];
      assert.equal(m[0]!.called_off, null);
    } finally {
      await t.close();
    }
  });
});

// ---------------------------------------------------------------- R6

describe("R6: an https WEB_ORIGIN requires WEB_TRUST_PROXY=1", () => {
  for (const trust of [undefined, "", "0"]) {
    it(`WEB_TRUST_PROXY=${JSON.stringify(trust)} with https origin → startWeb refuses (exit 2), no RPC call`, async () => {
      const dir = makeTmpDir("web-r6");
      const stub = await startChainStub(await plainChain());
      try {
        const env: Record<string, string | undefined> = {
          ...baseEnv(dir, { RPC_URL: stub.url, WEB_ORIGIN: "https://pow.markets" }),
          WEB_TRUST_PROXY: trust,
        };
        await assert.rejects(
          startWeb(env, { logger: createLogger({ write: () => undefined }), timers: false }),
          (e: unknown) => {
            assert.ok(e instanceof RefusalError, String(e));
            assert.equal(e.exitCode, 2);
            return true;
          },
        );
        assert.deepEqual(
          stub.calls.map((c) => c.method),
          [],
        );
      } finally {
        await stub.close();
      }
    });
  }
  it("main.ts exits 2 before any RPC call (live stub chain, so no later check can be the cause)", async () => {
    const dir = makeTmpDir("web-r6-main");
    const stub = await startChainStub(await plainChain());
    try {
      const env = baseEnv(dir, { RPC_URL: stub.url, WEB_ORIGIN: "https://pow.markets" });
      delete env.WEB_TRUST_PROXY;
      const child = spawn(process.execPath, [resolve(SERVICES_ROOT, "web/src/main.ts")], {
        env: { PATH: process.env.PATH ?? "", HOME: dir, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      const code = await new Promise<number | null>((r) => {
        child.on("exit", (c) => {
          r(c);
        });
      });
      clearTimeout(timer);
      assert.equal(code, 2, out);
      assert.deepEqual(
        stub.calls.map((c) => c.method),
        [],
        "refused before the cluster guard's RPC call",
      );
    } finally {
      await stub.close();
    }
  });
});

describe("R6: at most 6 in-flight upstream calls per client IP (16 total; 2026-12-03, room for several tabs)", () => {
  it("a seventh call from one IP is refused while other IPs are still served", async () => {
    const up = await startFakeUpstream();
    up.reply = () => ({ kind: "hang" });
    const t = await startTestWeb({
      chain: await plainChain(),
      env: { RPC_URL: RPC_URL_WITH_KEY },
      rpcFetch: redirectingFetch(up.url),
    });
    const call = (ip: string, id: number) =>
      postJson(
        t.port,
        "/api/rpc",
        { jsonrpc: "2.0", id, method: "getSlot" },
        { "x-forwarded-for": ip },
      );
    const pending: Promise<Reply>[] = [];
    try {
      for (let k = 0; k < 6; k++)
        pending.push(call("198.18.0.1", 1 + k), call("198.18.0.2", 10 + k));
      for (let i = 0; i < 300 && up.requests.length < 12; i++)
        await new Promise((r) => setTimeout(r, 10));
      assert.equal(up.requests.length, 12);
      const seventh = await call("198.18.0.1", 50);
      assert.notEqual(seventh.status, 200, seventh.text);
      assert.equal(up.requests.length, 12, "the seventh call from one IP was not forwarded");
      // a third IP still reaches the upstream
      up.reply = (r) => ({ kind: "json", body: { jsonrpc: "2.0", id: r.id, result: 7 } });
      const other = await call("198.18.0.3", 60);
      assert.equal(other.status, 200, other.text);
    } finally {
      up.releaseHanging();
      await Promise.allSettled(pending);
      await t.close();
      await up.close();
    }
  });
});

// ---------------------------------------------------------------- R7

describe("R7: robustness", () => {
  it("a 10 MB Open-Meteo body is cut off while streaming (≤ 4 MiB read), forecast unavailable", async () => {
    const MiB = 1024 * 1024;
    let pulled = 0;
    let calls = 0;
    const fetchBig: typeof globalThis.fetch = () => {
      calls++;
      const chunk = new Uint8Array(64 * 1024).fill(0x20);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent === 0) {
            c.enqueue(new TextEncoder().encode('{"hourly":{"x":"'));
          }
          if (sent >= 10 * MiB) {
            c.enqueue(new TextEncoder().encode('"}}'));
            c.close();
            return;
          }
          sent += chunk.length;
          pulled += chunk.length;
          c.enqueue(chunk);
        },
      });
      return Promise.resolve(
        new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
      );
    };
    const chain = await plainChain([
      { marketId: 12n, windowStart: T0 + 3_600n, windowEnd: T0 + 86_400n },
    ]);
    const t = await startTestWeb({
      chain,
      env: { WEB_OPEN_METEO: "1" },
      fetch: fetchBig,
      display: new Map([[7, display()]]),
    });
    try {
      await t.web.pollOnce();
      await t.web.refreshForecasts();
      assert.ok(calls >= 1, "precondition: the forecast refresh fetched Open-Meteo");
      assert.ok(pulled <= 4 * MiB + 128 * 1024, `read ${pulled} bytes of a 10 MiB body`);
      const r = await get(t.port, "/api/markets/12/forecast");
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.status, "unavailable");
    } finally {
      await t.close();
    }
  });

  it("one market whose rules/metadata build throws → that market mismatch + error, off the list; no route 500s", async () => {
    const boom = source(8);
    Object.defineProperty(boom, "name", {
      get() {
        throw new Error("boom: bad source entry");
      },
    });
    Object.defineProperty(boom, "tz", {
      get() {
        throw new Error("boom: bad source entry");
      },
    });
    const chain = await plainChain([{ marketId: 12n }, { marketId: 21n, sourceId: 8 }]);
    const t = await startTestWeb({
      chain,
      sources: new Map([
        [7, source(7)],
        [8, boom],
      ]),
    });
    try {
      await t.web.pollOnce();
      // off the default list; still in ?all=1 for its holders
      const listed = await get(t.port, "/api/markets");
      assert.equal(listed.status, 200, listed.text);
      assert.ok(
        !(listed.body.markets as Record<string, unknown>[]).some((m) => m.market_id === "21"),
        listed.text,
      );
      const all = await get(t.port, "/api/markets?all=1");
      assert.equal(all.status, 200, all.text);
      const ms = all.body.markets as Record<string, unknown>[];
      assert.deepEqual(
        ms.map((m) => m.market_id),
        ["12", "21"],
      );
      assert.equal(ms.find((m) => m.market_id === "21")!.rules_status, "mismatch");
      for (const p of [
        "/api/markets/12",
        "/api/markets/21",
        "/api/health",
        "/api/config",
        "/api/markets/21/forecast",
      ]) {
        const r = await get(t.port, p);
        assert.notEqual(r.status, 500, `${p}: ${r.text}`);
        assert.ok(r.status < 500 || r.status === 503, `${p}: ${r.status} ${r.text}`);
      }
      assert.ok(
        t.log.records().some((l) => l.level === "error" && l.msg === "market_metadata_failed"),
        "an error log for the failing market",
      );
    } finally {
      await t.close();
    }
  });
});

// ---------------------------------------------------------------- R12

describe("R12: nickname prefix/suffix rule and the rn/4/7 mappings", () => {
  it("skeleton maps rn→m, 4→a, 7→t", () => {
    assert.equal(skeleton("Adrnin"), skeleton("Admin"));
    assert.equal(skeleton("4dmin"), skeleton("admin"));
    assert.equal(skeleton("7eam"), skeleton("team"));
  });
  function store() {
    const clock = new TestClock();
    const s = createNicknameStore(openDb(join(makeTmpDir("nick-r12"), "web.sqlite")), {
      now: clock.now,
      blockedWords: ["badword"],
      roleKeys: [],
      domain: "pow.markets",
      cluster: "devnet",
    });
    const set = (name: string) => {
      const kp = Keypair.generate();
      const msg = Buffer.from(
        `pow.markets nickname v1\ndomain: pow.markets\ncluster: devnet\nwallet: ${kp.publicKey.toBase58()}\nnickname: ${name}\nissued_at: ${clock.s}\n`,
      );
      return s.set({
        wallet: kp.publicKey.toBase58(),
        nickname: name,
        issued_at: clock.s,
        signature: bs58.encode(signDetached(msg, kp)),
      });
    };
    return { set };
  }
  for (const name of [
    "powsupport",
    "powadmin",
    "theadmin",
    "officialpow",
    "TeamPow",
    "adminpow",
    "1Admin",
    "Adrnin",
    "4dmin",
    "7eamSnow",
  ]) {
    it(`${name} → reserved_name`, () => {
      const r = store().set(name);
      if (r.ok) assert.fail(`${name} was accepted`);
      assert.equal(r.error, "reserved_name");
    });
  }
  for (const name of [
    "PowderHound",
    "SteamBoat",
    "Modern",
    "Admiral",
    "Steam3",
    "Teamwork",
    "teampow",
  ]) {
    it(`${name} → allowed`, () => {
      assert.deepEqual(store().set(name), { ok: true, nickname: name });
    });
  }
});

// ---------------------------------------------------------------- R13

const strip = (s: string) =>
  s
    .split("\n")
    .map((l) => l.replace(/(^|\s)#.*$/, "").trimEnd())
    .filter((l) => l.trim() !== "")
    .join("\n");
function blockAt(s: string, start: number): string {
  const open = s.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "{") depth++;
    if (s[i] === "}" && --depth === 0) return s.slice(open + 1, i);
  }
  throw new Error("unbalanced braces");
}

describe("R13: Caddy logs", () => {
  const text = () => strip(readFileSync(resolve(SERVICES_ROOT, "caddy/Caddyfile"), "utf8"));
  it("the global default logger deletes request>uri outright (no regexp there)", () => {
    const s = text();
    const global = blockAt(s, 0);
    const def = blockAt(global, global.indexOf("log default"));
    assert.match(def, /request>uri delete/);
    assert.ok(!/request>uri regexp/.test(def), "no regexp in the default logger");
  });
  it("the site access log keeps the redaction regexp, and /in/* keeps log_skip", () => {
    const s = text();
    const site = blockAt(s, s.indexOf("\npow.markets {"));
    const log = blockAt(site, site.indexOf("log {"));
    assert.match(log, /request>uri regexp .*"\/in\/\[redacted\]"/);
    const inbox = blockAt(site, site.indexOf("handle /in/*"));
    assert.match(inbox, /^\s*log_skip$/m);
  });
});

describe("R13: W1 walks the import graph from main.ts (dynamic imports included) and bans socket APIs", () => {
  const SPEC_RE = [
    /\b(?:import|export)\s[^'";]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  ];
  // node:net is allowed only for its address helpers (the faucet's isIP), never for sockets.
  const NET_HELPERS = new Set(["isIP", "isIPv4", "isIPv6"]);
  const BANNED_MODULES = [
    "node:dgram",
    "dgram",
    "node:tls",
    "tls",
    "ws",
    "node:child_process",
    "child_process",
  ];
  const BANNED_TEXT = [
    /common\/src\/keys(\.ts|\.js)?["']/,
    /\bloadKeypairFile\b/,
    /Keypair\.fromSecretKey/,
    /Keypair\.fromSeed/,
    /\.secretKey\b/,
    /\bnew\s+WebSocket\b/,
    /\bcreateConnection\s*\(/,
    /\bnet\.connect\s*\(/,
  ];
  function walk(): {
    files: string[];
    bare: Map<string, string>;
    missing: string[];
    opaque: string[];
  } {
    const start = resolve(SERVICES_ROOT, "web/src/main.ts");
    const seen = new Set<string>();
    const bare = new Map<string, string>();
    const missing: string[] = [];
    const opaque: string[] = [];
    const queue = [start];
    while (queue.length > 0) {
      const f = queue.pop()!;
      if (seen.has(f)) continue;
      if (!existsSync(f)) {
        missing.push(f);
        continue;
      }
      seen.add(f);
      const src = readFileSync(f, "utf8");
      // a dynamic import of a non-literal cannot be followed: report it
      for (const m of src.matchAll(/\bimport\(\s*([^"'\s)][^)]*)\)/g))
        opaque.push(`${f}: import(${m[1]})`);
      for (const re of SPEC_RE)
        for (const m of src.matchAll(re)) {
          const spec = m[1]!;
          if (spec.startsWith(".")) {
            const p = resolve(dirname(f), spec.replace(/\.js$/, ".ts"));
            queue.push(p);
          } else bare.set(spec, f);
        }
    }
    return { files: [...seen], bare, missing, opaque };
  }
  it("the graph is complete and reaches beyond main.ts", () => {
    const g = walk();
    assert.deepEqual(g.missing, [], "imports that do not resolve to a file");
    assert.deepEqual(
      g.opaque,
      [],
      "dynamic imports with a non-literal specifier cannot be checked",
    );
    assert.ok(g.files.length > 5, g.files.join("\n"));
    assert.ok(g.files.some((f) => f.endsWith("web/src/server.ts")));
  });
  it("no file in the graph imports a key loader or a socket API", () => {
    const g = walk();
    // One exception (2026-12-02, profile pictures): picture.ts runs the image re-encoder in a separate process
    // so a decoder crash or out-of-memory kill never takes pow-web down. Checked file by file below.
    const CHILD_OK = resolve(SERVICES_ROOT, "web/src/picture.ts");
    for (const [spec, from] of g.bare)
      if (!(spec.endsWith("child_process") && from === CHILD_OK))
        assert.ok(!BANNED_MODULES.includes(spec), `${from} imports ${spec}`);
    for (const f of g.files)
      if (f !== CHILD_OK)
        assert.doesNotMatch(
          readFileSync(f, "utf8"),
          /["'](?:node:)?child_process["']/,
          `${f} imports child_process`,
        );
    // picture.ts: only spawn, only the Node binary itself, the fixed worker path, no shell, an empty environment
    const pic = readFileSync(CHILD_OK, "utf8");
    assert.match(pic, /import \{ spawn \} from "node:child_process";/);
    assert.equal((pic.match(/\bspawn\(/g) ?? []).length, 1);
    assert.match(pic, /spawn\(process\.execPath, \["--max-old-space-size=96", workerPath\], \{/);
    assert.match(pic, /env: \{\},/);
    assert.doesNotMatch(pic, /shell\s*:|(?<!db\.)exec\(|execSync|execFile|fork\(/); // db.exec is SQLite
    for (const f of g.files) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/\bimport\s+([^;]*?)\s+from\s*["'](?:node:)?net["']/g)) {
        const named = /^\{([^}]*)\}$/.exec(m[1]!.trim());
        if (named === null)
          assert.fail(`${f}: only named node:net helpers may be imported (${m[1]!})`);
        for (const n of named[1]!.split(",").map((x) => x.trim().split(/\s+as\s+/)[0]!))
          if (n !== "") assert.ok(NET_HELPERS.has(n), `${f} imports ${n} from node:net`);
      }
      assert.ok(
        !/\bimport\(\s*["'](?:node:)?net["']\s*\)/.test(text),
        `${f} dynamically imports node:net`,
      );
      for (const re of BANNED_TEXT) assert.ok(!re.test(text), `${f} matches ${re}`);
    }
  });
});

// ---------------------------------------------------------------- helpers

function get(port: number, path: string): Promise<Reply> {
  return http(port, "GET", path, undefined, { "x-forwarded-for": "203.0.113.50" });
}
