// docs/services.md §3.1 + §5: FAUCET_HOST must be 127.0.0.1 (anything else → refuse),
// FAUCET_PORT default 8787, env defaults.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseFaucetEnv } from "../../src/settings.ts";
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

describe("parseFaucetEnv defaults", () => {
  const s = parseFaucetEnv(base);
  it("host 127.0.0.1, port 8787", () => {
    assert.equal(s.host, "127.0.0.1");
    assert.equal(s.port, 8787);
  });
  it("trust proxy off, no CORS origin", () => {
    assert.equal(s.trustProxy, false);
    assert.equal(s.allowedOrigin, undefined);
  });
  it("key and DB paths", () => {
    assert.ok(s.mintAuthorityPath.endsWith("keys/powusd-mint-authority.json"));
    assert.ok(s.walletPath.endsWith("keys/faucet-wallet.json"));
    assert.ok(s.dbPath.endsWith(".local/state/pow-markets/faucet.sqlite"));
    assert.ok(s.configPath.endsWith("config/devnet.json"));
    assert.ok(s.idlPath.endsWith("target/idl/pow_markets.json"));
  });
});

describe("parseFaucetEnv FAUCET_HOST (non-loopback refused)", () => {
  it("127.0.0.1 accepted", () => {
    assert.equal(parseFaucetEnv({ ...base, FAUCET_HOST: "127.0.0.1" }).host, "127.0.0.1");
  });
  for (const h of [
    "0.0.0.0",
    "192.168.1.10",
    "10.0.0.1",
    "localhost",
    "::1",
    "::",
    "127.0.0.2",
    "example.test",
  ]) {
    it(`${h} refused`, () => {
      refusedEnv(() => parseFaucetEnv({ ...base, FAUCET_HOST: h }));
    });
  }
});

describe("parseFaucetEnv other values", () => {
  it("FAUCET_PORT parsed; 0 allowed (ephemeral, tests)", () => {
    assert.equal(parseFaucetEnv({ ...base, FAUCET_PORT: "9000" }).port, 9000);
    assert.equal(parseFaucetEnv({ ...base, FAUCET_PORT: "0" }).port, 0);
  });
  it("FAUCET_TRUST_PROXY=1 → true, 0 → false", () => {
    assert.equal(parseFaucetEnv({ ...base, FAUCET_TRUST_PROXY: "1" }).trustProxy, true);
    assert.equal(parseFaucetEnv({ ...base, FAUCET_TRUST_PROXY: "0" }).trustProxy, false);
  });
  for (const v of ["true", "yes", "2", "01", "on"]) {
    it(`FAUCET_TRUST_PROXY=${v} refused (only unset, 0 or 1)`, () => {
      refusedEnv(() => parseFaucetEnv({ ...base, FAUCET_TRUST_PROXY: v }));
    });
  }
  it("FAUCET_ALLOWED_ORIGIN passed through", () => {
    assert.equal(
      parseFaucetEnv({ ...base, FAUCET_ALLOWED_ORIGIN: "https://app.example.test" }).allowedOrigin,
      "https://app.example.test",
    );
  });
  it("FAUCET_DAILY_CAP: unset leaves the default; an integer 1..10000 is taken; anything else is refused", () => {
    assert.equal(parseFaucetEnv({}).dailyCap, undefined);
    assert.equal(parseFaucetEnv({ FAUCET_DAILY_CAP: "200" }).dailyCap, 200);
    for (const bad of ["0", "-1", "10001", "2.5", "abc"])
      assert.throws(() => parseFaucetEnv({ FAUCET_DAILY_CAP: bad }), /FAUCET_DAILY_CAP/);
  });
});
