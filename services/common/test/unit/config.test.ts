// docs/services.md §1 "Config": public addresses from POW_CONFIG; required keys cluster, programId,
// powusdMint, powusdMintAuthority, admin, oracleSigners, oracleThreshold. Missing or malformed →
// refuse to start (RefusalError, exit code 2).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { loadConfig } from "../../src/config.ts";
import { RefusalError } from "../../src/refusal.ts";
import { makeTmpDir } from "../helpers/tmp.ts";
import { PROGRAM_ID, REPO_ROOT } from "../helpers/env.ts";
import { configJson } from "../helpers/misc.ts";

const dir = makeTmpDir("config");
const signers = [Keypair.generate(), Keypair.generate(), Keypair.generate()].map(
  (k) => k.publicKey,
);
const good = configJson({
  cluster: "localnet",
  powusdMint: Keypair.generate().publicKey,
  powusdMintAuthority: Keypair.generate().publicKey,
  admin: Keypair.generate().publicKey,
  oracleSigners: signers,
  oracleThreshold: 2,
});

let n = 0;
function write(value: unknown): string {
  const p = join(dir, `c${n++}.json`);
  writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value));
  return p;
}

function refusedConfig(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
    assert.equal(e.code, "config");
    assert.equal(e.exitCode, 2);
    return true;
  });
}

describe("loadConfig", () => {
  it("parses the real config/devnet.json format", () => {
    const c = loadConfig(join(REPO_ROOT, "config/devnet.json"));
    assert.equal(c.cluster, "devnet");
    assert.ok(c.programId.equals(PROGRAM_ID));
    assert.equal(c.oracleSigners.length, 3);
    assert.equal(c.oracleThreshold, 2);
  });

  it("parses a localnet test config with every field typed", () => {
    const c = loadConfig(write(good));
    assert.equal(c.cluster, "localnet");
    assert.equal(c.admin.toBase58(), good.admin);
    assert.equal(c.powusdMint.toBase58(), good.powusdMint);
    assert.equal(c.powusdMintAuthority.toBase58(), good.powusdMintAuthority);
    assert.deepEqual(
      c.oracleSigners.map((s) => s.toBase58()),
      signers.map((s) => s.toBase58()),
    );
    assert.equal(c.oracleThreshold, 2);
  });

  for (const key of [
    "cluster",
    "programId",
    "powusdMint",
    "powusdMintAuthority",
    "admin",
    "oracleSigners",
    "oracleThreshold",
  ]) {
    it(`refuses when "${key}" is missing`, () => {
      const c = Object.fromEntries(Object.entries(good).filter(([k]) => k !== key));
      refusedConfig(() => loadConfig(write(c)));
    });
  }

  for (const key of ["programId", "powusdMint", "powusdMintAuthority", "admin"]) {
    it(`refuses when "${key}" is not a base58 public key`, () => {
      refusedConfig(() => loadConfig(write({ ...good, [key]: "not-a-key-0OIl" })));
    });
  }

  for (const cluster of ["mainnet-beta", "testnet", "", "Devnet", "local"]) {
    it(`refuses cluster ${JSON.stringify(cluster)} (only devnet or localnet)`, () => {
      refusedConfig(() => loadConfig(write({ ...good, cluster })));
    });
  }

  it("refuses an empty oracleSigners list", () => {
    refusedConfig(() => loadConfig(write({ ...good, oracleSigners: "" })));
  });

  it("refuses a malformed signer inside oracleSigners", () => {
    refusedConfig(() =>
      loadConfig(write({ ...good, oracleSigners: `${signers[0]!.toBase58()},xyz` })),
    );
  });

  it("refuses duplicate oracle signers", () => {
    const s = signers[0]!.toBase58();
    refusedConfig(() => loadConfig(write({ ...good, oracleSigners: `${s},${s}` })));
  });

  for (const t of ["0", "-1", "x", "2.5", "4"]) {
    it(`refuses oracleThreshold ${JSON.stringify(t)} with 3 signers`, () => {
      refusedConfig(() => loadConfig(write({ ...good, oracleThreshold: t })));
    });
  }

  it("optional relay (the relay's fee payer, as in config/devnet.json): absent → undefined, present → a key", () => {
    assert.equal(loadConfig(write(good)).relay, undefined);
    const r = Keypair.generate().publicKey;
    assert.ok(loadConfig(write({ ...good, relay: r.toBase58() })).relay?.equals(r));
    refusedConfig(() => loadConfig(write({ ...good, relay: "not-a-key-0OIl" })));
  });

  it("optional faucetWallet absent → undefined (its checks are skipped)", () => {
    assert.equal(loadConfig(write(good)).faucetWallet, undefined);
  });

  it("optional faucetWallet present → parsed as a public key", () => {
    const fw = Keypair.generate().publicKey;
    const c = loadConfig(write({ ...good, faucetWallet: fw.toBase58() }));
    assert.ok(c.faucetWallet?.equals(fw));
  });

  for (const bad of ["not-a-key-0OIl", "", "123"]) {
    it(`refuses a malformed optional faucetWallet ${JSON.stringify(bad)}`, () => {
      refusedConfig(() => loadConfig(write({ ...good, faucetWallet: bad })));
    });
  }

  it("optional excludedWallets: absent → undefined, comma-separated → keys, malformed or non-string → refused", () => {
    assert.equal(loadConfig(write(good)).excludedWallets, undefined);
    assert.equal(loadConfig(write({ ...good, excludedWallets: "" })).excludedWallets, undefined);
    const a = Keypair.generate().publicKey;
    const b = Keypair.generate().publicKey;
    const c = loadConfig(write({ ...good, excludedWallets: `${a.toBase58()}, ${b.toBase58()}` }));
    assert.deepEqual(
      c.excludedWallets?.map((k) => k.toBase58()),
      [a.toBase58(), b.toBase58()],
    );
    refusedConfig(() =>
      loadConfig(write({ ...good, excludedWallets: `${a.toBase58()},not-a-key-0OIl` })),
    );
    refusedConfig(() => loadConfig(write({ ...good, excludedWallets: [a.toBase58()] })));
  });

  it("refuses a file that is not JSON", () => {
    refusedConfig(() => loadConfig(write("{ not json")));
  });

  it("refuses a missing file", () => {
    refusedConfig(() => loadConfig(join(dir, "does-not-exist.json")));
  });
});
