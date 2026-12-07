// docs/relay.md §7 env table and §1 (RELAY_HOST must be 127.0.0.1) through parseRelayEnv;
// refusals are RefusalError("env") with exit code 2. Ranges are inclusive as written in §7.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RefusalError } from "../../../common/src/refusal.ts";
import * as settings from "../../src/settings.ts";

const base = { RELAY_RPC_URL: "http://127.0.0.1:8899" };

function refusedEnv(env: Record<string, string | undefined>): void {
  assert.throws(
    () => settings.parseRelayEnv({ ...base, ...env }),
    (e: unknown) => {
      assert.ok(e instanceof RefusalError, `expected RefusalError(env), got ${String(e)}`);
      assert.equal(e.code, "env");
      assert.equal(e.exitCode, 2);
      return true;
    },
  );
}

describe("parseRelayEnv defaults (§7)", () => {
  it("every default", () => {
    const s = settings.parseRelayEnv(base);
    assert.equal(s.rpcUrl, "http://127.0.0.1:8899");
    assert.equal(s.host, "127.0.0.1");
    assert.equal(s.port, 8790);
    assert.equal(s.trustProxy, false);
    assert.equal(s.maxCuPrice, 100_000);
    assert.equal(s.maxSlippageBps, 500);
    assert.equal(s.minLamports, 50_000_000);
    assert.equal(s.dailyCapLamports, 2_000_000_000);
    assert.equal(s.walletTxPerDay, 300);
    assert.equal(s.walletAtaPerDay, 10);
    assert.equal(s.ipTxPerDay, 1_000);
    assert.equal(s.ipAtaPerDay, 30);
    assert.ok(s.keypairPath.endsWith("keys/relay.json"), s.keypairPath);
    assert.ok(s.dbPath.endsWith(".local/state/pow-markets/relay.sqlite"), s.dbPath);
    assert.ok(s.configPath.endsWith("config/devnet.json"), s.configPath);
    assert.ok(s.idlPath.endsWith("target/idl/pow_markets.json"), s.idlPath);
  });
  it("RELAY_RPC_URL unset is not an env refusal (the cluster guard refuses it)", () => {
    assert.equal(settings.parseRelayEnv({}).rpcUrl, undefined);
  });
  it("uses RELAY_RPC_URL, not RPC_URL", () => {
    assert.equal(settings.parseRelayEnv({ RPC_URL: "http://127.0.0.1:1" }).rpcUrl, undefined);
  });
  it("paths and values passed through", () => {
    const s = settings.parseRelayEnv({
      ...base,
      RELAY_KEYPAIR: "/run/credentials/pow-relay.service/relay-key",
      RELAY_DB: "/var/lib/pow-relay/relay.sqlite",
      POW_CONFIG: "/etc/pow-markets/devnet.json",
      POW_IDL: "/opt/idl.json",
      RELAY_TRUST_PROXY: "1",
      RELAY_PORT: "9001",
    });
    assert.equal(s.keypairPath, "/run/credentials/pow-relay.service/relay-key");
    assert.equal(s.dbPath, "/var/lib/pow-relay/relay.sqlite");
    assert.equal(s.configPath, "/etc/pow-markets/devnet.json");
    assert.equal(s.idlPath, "/opt/idl.json");
    assert.equal(s.trustProxy, true);
    assert.equal(s.port, 9001);
  });
});

describe("RELAY_HOST must be 127.0.0.1", () => {
  for (const h of [
    "0.0.0.0",
    "localhost",
    "::1",
    "::",
    "127.0.0.2",
    "192.168.1.5",
    "example.test",
  ]) {
    it(`${JSON.stringify(h)} → env`, () => {
      refusedEnv({ RELAY_HOST: h });
    });
  }
});

describe("RELAY_TRUST_PROXY only 0 or 1", () => {
  for (const v of ["true", "yes", "2", "01", "on"])
    it(`${JSON.stringify(v)} → env`, () => {
      refusedEnv({ RELAY_TRUST_PROXY: v });
    });
});

describe("LOG_LEVEL invalid → env", () => {
  it("verbose", () => {
    refusedEnv({ LOG_LEVEL: "verbose" });
  });
});

// [env var, field, min, max | null]
const RANGES: [string, string, number, number | null][] = [
  ["RELAY_MAX_CU_PRICE", "maxCuPrice", 0, 100_000],
  ["RELAY_MAX_SLIPPAGE_BPS", "maxSlippageBps", 50, 500], // ruling 28: the 5 % cap
  ["RELAY_DAILY_CAP_LAMPORTS", "dailyCapLamports", 100_000_000, null],
  ["RELAY_WALLET_TX_PER_DAY", "walletTxPerDay", 1, 10_000],
  ["RELAY_WALLET_ATA_PER_DAY", "walletAtaPerDay", 0, 1_000],
  ["RELAY_IP_TX_PER_DAY", "ipTxPerDay", 1, 100_000],
  ["RELAY_IP_ATA_PER_DAY", "ipAtaPerDay", 0, 10_000],
  ["RELAY_PORT", "port", 1024, 65_535], // §13 ruling 13
];

for (const [name, field, min, max] of RANGES) {
  describe(`${name} range ${min}–${max ?? "∞"}`, () => {
    it(`${min} accepted`, () => {
      assert.equal(
        (
          settings.parseRelayEnv({ ...base, [name]: String(min) }) as unknown as Record<
            string,
            number
          >
        )[field],
        min,
      );
    });
    it(`${min - 1} → env`, () => {
      refusedEnv({ [name]: String(min - 1) });
    });
    if (max !== null) {
      it(`${max} accepted`, () => {
        assert.equal(
          (
            settings.parseRelayEnv({ ...base, [name]: String(max) }) as unknown as Record<
              string,
              number
            >
          )[field],
          max,
        );
      });
      it(`${max + 1} → env`, () => {
        refusedEnv({ [name]: String(max + 1) });
      });
    }
    for (const bad of ["abc", "1.5", "-1", "1e3", " 5", "0x10"]) {
      it(`${JSON.stringify(bad)} → env`, () => {
        refusedEnv({ [name]: bad });
      });
    }
  });
}

describe("§13 ruling 13: an empty value means unset (the default applies)", () => {
  const s = () =>
    settings.parseRelayEnv({
      RELAY_RPC_URL: "",
      RELAY_HOST: "",
      RELAY_PORT: "",
      RELAY_TRUST_PROXY: "",
      RELAY_KEYPAIR: "",
      RELAY_DB: "",
      POW_CONFIG: "",
      POW_IDL: "",
      LOG_LEVEL: "",
      RELAY_MAX_CU_PRICE: "",
      RELAY_MAX_SLIPPAGE_BPS: "",
      RELAY_MIN_LAMPORTS: "",
      RELAY_DAILY_CAP_LAMPORTS: "",
      RELAY_WALLET_TX_PER_DAY: "",
      RELAY_WALLET_ATA_PER_DAY: "",
      RELAY_IP_TX_PER_DAY: "",
      RELAY_IP_ATA_PER_DAY: "",
    });
  it("every variable empty gives the defaults", () => {
    const v = s();
    const d = settings.parseRelayEnv({});
    assert.deepEqual(v, d);
    assert.equal(v.rpcUrl, undefined);
    assert.equal(v.port, 8790);
    assert.equal(v.host, "127.0.0.1");
    assert.equal(v.trustProxy, false);
  });
  it("RELAY_PORT 0 → env (ruling 13: 1024–65535)", () => {
    refusedEnv({ RELAY_PORT: "0" });
  });
});

describe("RELAY_MIN_LAMPORTS", () => {
  it("parsed", () => {
    assert.equal(
      settings.parseRelayEnv({ ...base, RELAY_MIN_LAMPORTS: "60000000" }).minLamports,
      60_000_000,
    );
  });
  for (const bad of ["abc", "1.5", "-1"])
    it(`${bad} → env`, () => {
      refusedEnv({ RELAY_MIN_LAMPORTS: bad });
    });
});
