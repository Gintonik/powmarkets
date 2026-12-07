// docs/webapp.md §7 env table and services/web/TEST-CONTRACT.md `parseWebEnv`: defaults, ranges and
// refusals (RefusalError "env", exit 2). Same conventions as faucet/test/unit/settings.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseWebEnv } from "../../src/settings.ts";
import { RefusalError } from "../../../common/src/refusal.ts";

// An https WEB_ORIGIN needs WEB_TRUST_PROXY=1 (§13 ruling 6), so the base uses the localnet origin form.
const base = { RPC_URL: "http://127.0.0.1:8899", WEB_ORIGIN: "http://127.0.0.1:3000" };

function refusedEnv(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
    assert.equal(e.code, "env");
    assert.equal(e.exitCode, 2);
    return true;
  });
}

describe("parseWebEnv defaults (§7)", () => {
  it("host 127.0.0.1, port 8789", () => {
    const s = parseWebEnv(base);
    assert.equal(s.host, "127.0.0.1");
    assert.equal(s.port, 8789);
  });
  it("trust proxy off, relay off, indexer on, Open-Meteo on", () => {
    const s = parseWebEnv(base);
    assert.equal(s.trustProxy, false);
    assert.equal(s.relayEnabled, false);
    assert.equal(s.indexer, true);
    assert.equal(s.openMeteo, true);
  });
  it("intervals: poll 10, index 20, index rps 5, forecast refresh 3600", () => {
    const s = parseWebEnv(base);
    assert.equal(s.pollS, 10);
    assert.equal(s.indexS, 20);
    assert.equal(s.indexRps, 5);
    assert.equal(s.forecastRefreshS, 3600);
  });
  it("paths: config, IDL, sources, display, regions, feed dir (WEB_FEED_DIR, setting feedDir), DB dir, blocked words", () => {
    const s = parseWebEnv(base);
    assert.ok(s.configPath.endsWith("config/devnet.json"), s.configPath);
    assert.ok(s.idlPath.endsWith("target/idl/pow_markets.json"), s.idlPath);
    assert.ok(s.sourcesPath.endsWith("oracle/sources.yaml"), s.sourcesPath);
    assert.ok(s.displayPath.endsWith("oracle/display.yaml"), s.displayPath);
    assert.ok(s.regionsPath.endsWith("config/regions.yaml"), s.regionsPath);
    assert.equal(s.feedDir, "/var/lib/pow-oracle-feed");
    assert.equal(s.feedDisplayDir, "/var/lib/pow-oracle-feed-display");
    assert.ok(s.dbDir.endsWith(".local/state/pow-markets/web"), s.dbDir);
    assert.ok(
      s.blockedWordsPath.endsWith("services/web/data/blocked-words.txt"),
      s.blockedWordsPath,
    );
    assert.ok(
      s.hiddenMarketsPath.endsWith("services/web/data/hidden-markets.txt"),
      s.hiddenMarketsPath,
    );
  });
  it("origin and RPC URL passed through", () => {
    const s = parseWebEnv(base);
    assert.equal(s.origin, "http://127.0.0.1:3000");
    assert.equal(s.rpcUrl, "http://127.0.0.1:8899");
  });
  it("log level default info", () => {
    assert.equal(parseWebEnv(base).logLevel, "info");
  });
  it("RPC_URL missing is left to the cluster guard (not an env refusal)", () => {
    assert.equal(parseWebEnv({ WEB_ORIGIN: "http://127.0.0.1:3000" }).rpcUrl, undefined);
  });
});

describe("parseWebEnv WEB_HOST (anything but 127.0.0.1 refused, §2.2)", () => {
  it("127.0.0.1 accepted", () => {
    assert.equal(parseWebEnv({ ...base, WEB_HOST: "127.0.0.1" }).host, "127.0.0.1");
  });
  for (const h of [
    "0.0.0.0",
    "::",
    "::1",
    "localhost",
    "127.0.0.2",
    "192.168.1.10",
    "pow.markets",
  ]) {
    it(`${h} refused`, () => {
      refusedEnv(() => parseWebEnv({ ...base, WEB_HOST: h }));
    });
  }
});

describe("parseWebEnv WEB_PORT", () => {
  it("parsed; 0 allowed (ephemeral, tests)", () => {
    assert.equal(parseWebEnv({ ...base, WEB_PORT: "9001" }).port, 9001);
    assert.equal(parseWebEnv({ ...base, WEB_PORT: "0" }).port, 0);
  });
  for (const v of ["-1", "65536", "80a", "1.5", "abc"]) {
    it(`${v} refused`, () => {
      refusedEnv(() => parseWebEnv({ ...base, WEB_PORT: v }));
    });
  }
});

describe("parseWebEnv WEB_ORIGIN (required, ^https://[a-z0-9.-]+$ or http://127.0.0.1:<port>)", () => {
  it("missing refused", () => {
    refusedEnv(() => parseWebEnv({ RPC_URL: base.RPC_URL }));
  });
  it("empty refused", () => {
    refusedEnv(() => parseWebEnv({ ...base, WEB_ORIGIN: "" }));
  });
  for (const ok of ["https://pow.markets", "https://www.pow.markets", "http://127.0.0.1:3000"]) {
    it(`${ok} accepted`, () => {
      assert.equal(parseWebEnv({ ...base, WEB_ORIGIN: ok, WEB_TRUST_PROXY: "1" }).origin, ok);
    });
  }
  for (const bad of [
    "http://pow.markets",
    "https://pow.markets/",
    "https://pow.markets/path",
    "https://POW.markets",
    "https://pow.markets:443",
    "https://user@pow.markets",
    "pow.markets",
    "http://localhost:3000",
    "http://127.0.0.1",
    "http://127.0.0.1:3000/",
    "https://pow.markets?x=1",
    "*",
  ]) {
    it(`${JSON.stringify(bad)} refused`, () => {
      refusedEnv(() => parseWebEnv({ ...base, WEB_ORIGIN: bad }));
    });
  }
});

describe("parseWebEnv WEB_TRUST_PROXY (only 0/1/empty)", () => {
  it("1 → true, 0 → false, empty → false", () => {
    assert.equal(parseWebEnv({ ...base, WEB_TRUST_PROXY: "1" }).trustProxy, true);
    assert.equal(parseWebEnv({ ...base, WEB_TRUST_PROXY: "0" }).trustProxy, false);
    assert.equal(parseWebEnv({ ...base, WEB_TRUST_PROXY: "" }).trustProxy, false);
  });
  for (const v of ["true", "yes", "2", "01", "on", " 1"]) {
    it(`${JSON.stringify(v)} refused`, () => {
      refusedEnv(() => parseWebEnv({ ...base, WEB_TRUST_PROXY: v }));
    });
  }
});

// Range edges: each min and max accepted, one past refused, non-integers refused.
const RANGES: [string, keyof ReturnType<typeof parseWebEnv>, number, number][] = [
  ["WEB_POLL_S", "pollS", 5, 60],
  ["WEB_INDEX_S", "indexS", 10, 300],
  ["WEB_INDEX_RPS", "indexRps", 1, 20],
  ["WEB_FORECAST_REFRESH_S", "forecastRefreshS", 900, 21_600],
];
for (const [name, field, min, max] of RANGES) {
  describe(`parseWebEnv ${name} (${min}–${max})`, () => {
    it(`${min} and ${max} accepted`, () => {
      assert.equal(parseWebEnv({ ...base, [name]: String(min) })[field], min);
      assert.equal(parseWebEnv({ ...base, [name]: String(max) })[field], max);
    });
    for (const v of [String(min - 1), String(max + 1), `${min}.5`, "x", "-5"]) {
      it(`${JSON.stringify(v)} refused`, () => {
        refusedEnv(() => parseWebEnv({ ...base, [name]: v }));
      });
    }
  });
}

// Boolean flags follow the WEB_TRUST_PROXY rule (only 0/1).
for (const [name, field] of [
  ["WEB_INDEXER", "indexer"],
  ["WEB_OPEN_METEO", "openMeteo"],
  ["WEB_RELAY_ENABLED", "relayEnabled"],
] as const) {
  describe(`parseWebEnv ${name}`, () => {
    it("0 → false, 1 → true", () => {
      assert.equal(parseWebEnv({ ...base, [name]: "0" })[field], false);
      assert.equal(parseWebEnv({ ...base, [name]: "1" })[field], true);
    });
    for (const v of ["true", "2", "yes"]) {
      it(`${v} refused`, () => {
        refusedEnv(() => parseWebEnv({ ...base, [name]: v }));
      });
    }
  });
}

describe("parseWebEnv LOG_LEVEL (D12)", () => {
  for (const ok of ["debug", "info", "warn", "error"]) {
    it(`${ok} accepted`, () => {
      assert.equal(parseWebEnv({ ...base, LOG_LEVEL: ok }).logLevel, ok);
    });
  }
  for (const bad of ["verbose", "INFO", "trace"]) {
    it(`${bad} refused`, () => {
      refusedEnv(() => parseWebEnv({ ...base, LOG_LEVEL: bad }));
    });
  }
});

describe("parseWebEnv overrides", () => {
  it("paths from env", () => {
    const s = parseWebEnv({
      ...base,
      POW_CONFIG: "/x/c.json",
      POW_IDL: "/x/i.json",
      WEB_SOURCES: "/x/s.yaml",
      WEB_DISPLAY: "/x/d.yaml",
      WEB_REGIONS: "/x/r.yaml",
      WEB_FEED_DIR: "/x/feed",
      WEB_FEED_DISPLAY_DIR: "/x/feed-display",
      WEB_DB_DIR: "/x/db",
      WEB_BLOCKED_WORDS: "/x/w.txt",
    });
    assert.equal(s.configPath, "/x/c.json");
    assert.equal(s.idlPath, "/x/i.json");
    assert.equal(s.sourcesPath, "/x/s.yaml");
    assert.equal(s.displayPath, "/x/d.yaml");
    assert.equal(s.regionsPath, "/x/r.yaml");
    assert.equal(s.feedDir, "/x/feed");
    assert.equal(s.feedDisplayDir, "/x/feed-display");
    assert.equal(s.dbDir, "/x/db");
    assert.equal(s.blockedWordsPath, "/x/w.txt");
  });
  it("a refusal message never contains the RPC URL's path or query", () => {
    try {
      parseWebEnv({
        RPC_URL: "https://h.example/?api-key=SECRETKEY999",
        WEB_HOST: "0.0.0.0",
        WEB_ORIGIN: "https://pow.markets",
      });
      assert.fail("expected refusal");
    } catch (e) {
      assert.ok(e instanceof RefusalError);
      assert.ok(!e.message.includes("SECRETKEY999"), e.message);
    }
  });
});
