// docs/services.md §2.2 interval + jitter, §2.5 observation source rules, §5 env defaults.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertObservationSourceAllowed,
  cycleDelayMs,
  parseKeeperEnv,
} from "../../src/settings.ts";
import { RefusalError } from "../../../common/src/refusal.ts";

const base = { RPC_URL: "http://127.0.0.1:8899" };

function refusedEnv(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
    assert.equal(e.code, "env");
    assert.equal(e.exitCode, 2);
    return true;
  });
}

describe("parseKeeperEnv defaults (§5)", () => {
  const s = parseKeeperEnv(base);
  it("interval 120 s", () => {
    assert.equal(s.intervalS, 120);
  });
  it("notifier log", () => {
    assert.equal(s.notifier, "log");
  });
  it("observation source none", () => {
    assert.equal(s.observationSource, "none");
  });
  it("CU price 0", () => {
    assert.equal(s.cuPriceMicroLamports, 0);
  });
  it("log level info", () => {
    assert.equal(s.logLevel, "info");
  });
  it("POW_CONFIG config/devnet.json", () => {
    assert.ok(s.configPath.endsWith("config/devnet.json"));
  });
  it("POW_IDL target/idl/pow_markets.json", () => {
    assert.ok(s.idlPath.endsWith("target/idl/pow_markets.json"));
  });
  it("KEEPER_KEYPAIR keys/keeper.json", () => {
    assert.ok(s.keypairPath.endsWith("keys/keeper.json"));
  });
  it("KEEPER_DB ~/.local/state/pow-markets/keeper.sqlite", () => {
    assert.ok(s.dbPath.endsWith(".local/state/pow-markets/keeper.sqlite"));
  });
  it("no oracle keypairs", () => {
    assert.deepEqual(s.oracleKeypairPaths, []);
  });
  it("RPC_URL passed through", () => {
    assert.equal(s.rpcUrl, base.RPC_URL);
  });
});

describe("parseKeeperEnv: KEEPER_INTERVAL_S allowed 15–3600", () => {
  for (const v of ["15", "16", "120", "3599", "3600"]) {
    it(`${v} accepted`, () => {
      assert.equal(parseKeeperEnv({ ...base, KEEPER_INTERVAL_S: v }).intervalS, Number(v));
    });
  }
  for (const v of ["14", "0", "-120", "3601", "abc", "12.5"]) {
    it(`${JSON.stringify(v)} refused`, () => {
      refusedEnv(() => parseKeeperEnv({ ...base, KEEPER_INTERVAL_S: v }));
    });
  }
});

describe("parseKeeperEnv: other values", () => {
  it("KEEPER_NOTIFIER other than log is refused", () => {
    refusedEnv(() => parseKeeperEnv({ ...base, KEEPER_NOTIFIER: "telegram" }));
  });
  it("KEEPER_OBSERVATION_SOURCE other than none/fixture is refused", () => {
    refusedEnv(() => parseKeeperEnv({ ...base, KEEPER_OBSERVATION_SOURCE: "station" }));
  });
  it("fixture without KEEPER_FIXTURE_PATH is refused", () => {
    refusedEnv(() => parseKeeperEnv({ ...base, KEEPER_OBSERVATION_SOURCE: "fixture" }));
  });
  it("fixture with a path and oracle keys parses", () => {
    const s = parseKeeperEnv({
      ...base,
      KEEPER_OBSERVATION_SOURCE: "fixture",
      KEEPER_FIXTURE_PATH: "/tmp/f.json",
      KEEPER_ORACLE_KEYPAIRS: "/tmp/a.json,/tmp/b.json",
    });
    assert.equal(s.observationSource, "fixture");
    assert.equal(s.fixturePath, "/tmp/f.json");
    assert.deepEqual(s.oracleKeypairPaths, ["/tmp/a.json", "/tmp/b.json"]);
  });
  it("KEEPER_ORACLE_KEYPAIRS is ignored (not even listed) when the source is none", () => {
    const s = parseKeeperEnv({ ...base, KEEPER_ORACLE_KEYPAIRS: "/tmp/a.json" });
    assert.deepEqual(s.oracleKeypairPaths, []);
  });
  it("KEEPER_CU_PRICE_MICROLAMPORTS is parsed", () => {
    assert.equal(
      parseKeeperEnv({ ...base, KEEPER_CU_PRICE_MICROLAMPORTS: "2500" }).cuPriceMicroLamports,
      2_500,
    );
  });
  it("LOG_LEVEL is passed through", () => {
    assert.equal(parseKeeperEnv({ ...base, LOG_LEVEL: "warn" }).logLevel, "warn");
  });
  it("explicit paths are used as given", () => {
    const s = parseKeeperEnv({
      ...base,
      POW_CONFIG: "/x/c.json",
      POW_IDL: "/x/i.json",
      KEEPER_KEYPAIR: "/x/k.json",
      KEEPER_DB: "/x/k.sqlite",
    });
    assert.equal(s.configPath, "/x/c.json");
    assert.equal(s.idlPath, "/x/i.json");
    assert.equal(s.keypairPath, "/x/k.json");
    assert.equal(s.dbPath, "/x/k.sqlite");
  });
});

describe("assertObservationSourceAllowed (S6: fixture never runs on devnet)", () => {
  it("fixture on devnet → refused", () => {
    refusedEnv(() => {
      assertObservationSourceAllowed("fixture", "devnet");
    });
  });
  it("fixture on localnet → ok", () => {
    assertObservationSourceAllowed("fixture", "localnet");
  });
  it("none on devnet → ok", () => {
    assertObservationSourceAllowed("none", "devnet");
  });
  it("none on localnet → ok", () => {
    assertObservationSourceAllowed("none", "localnet");
  });
});

describe("cycleDelayMs: interval plus 0–10% jitter", () => {
  it("random 0 → exactly the interval", () => {
    assert.equal(
      cycleDelayMs(120, () => 0),
      120_000,
    );
  });
  it("random 0.5 → +5%", () => {
    assert.equal(
      cycleDelayMs(120, () => 0.5),
      126_000,
    );
  });
  it("random just below 1 → below +10%", () => {
    const d = cycleDelayMs(120, () => 0.999_999);
    assert.ok(d >= 120_000 && d <= 132_000);
  });
  it("default random stays within [interval, interval × 1.1]", () => {
    for (let i = 0; i < 1_000; i++) {
      const d = cycleDelayMs(15);
      assert.ok(d >= 15_000 && d <= 16_500, String(d));
    }
  });
});
