// docs/webapp.md §2.2 start order: env → config → cluster guard (on RPC_URL) → IDL → program check →
// sources → DBs → listen. Every refusal is a RefusalError (exit 2) and comes before any later step's
// I/O. W1: no key loader anywhere in web/src. main.ts exits 2 on a refusal.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Keypair } from "@solana/web3.js";
import { startWeb } from "../../src/server.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { createLogger } from "../../../common/src/log.ts";
import { GENESIS, IDL_PATH, SERVICES_ROOT } from "../../../common/test/helpers/env.ts";
import { captureLog } from "../../../common/test/helpers/misc.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { baseEnv, defaultChain, startChainStub, writeLocalConfig } from "../helpers/web.ts";

async function refused(
  envOver: (dir: string, stubUrl: string) => Record<string, string | undefined>,
  code: string,
  chainOver: Parameters<typeof defaultChain>[0] = {},
) {
  const dir = makeTmpDir("web-start");
  const stub = await startChainStub(await defaultChain(chainOver));
  const log = captureLog();
  try {
    const env = { ...baseEnv(dir, { RPC_URL: stub.url }), ...envOver(dir, stub.url) };
    await assert.rejects(
      startWeb(env, { logger: createLogger({ write: log.write }), timers: false }),
      (e: unknown) => {
        assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
        assert.equal(e.code, code, e.message);
        assert.equal(e.exitCode, 2);
        return true;
      },
    );
    return { calls: stub.calls.map((c) => c.method), log };
  } finally {
    await stub.close();
  }
}

describe("startWeb refusals, in order", () => {
  it("WEB_HOST 0.0.0.0 → env, before any RPC call", async () => {
    const r = await refused(() => ({ WEB_HOST: "0.0.0.0" }), "env");
    assert.deepEqual(r.calls, []);
  });
  it("missing config file → config, before any RPC call", async () => {
    const r = await refused((d) => ({ POW_CONFIG: join(d, "missing.json") }), "config");
    assert.deepEqual(r.calls, []);
  });
  it("RPC_URL missing → cluster_guard", async () => {
    await refused(() => ({ RPC_URL: undefined }), "cluster_guard");
  });
  it("mainnet genesis (even on 127.0.0.1) → cluster_guard with one cluster_guard_refused log line", async () => {
    const r = await refused(() => ({}), "cluster_guard", { genesis: GENESIS.mainnetBeta });
    assert.deepEqual(r.calls, ["getGenesisHash"]);
    assert.equal(r.log.byMsg("cluster_guard_refused").length, 1);
  });
  it("testnet genesis → cluster_guard", async () => {
    await refused(() => ({}), "cluster_guard", { genesis: GENESIS.testnet });
  });
  it("config cluster devnet against a local unknown genesis → cluster_guard (mismatch)", async () => {
    await refused((d) => ({ POW_CONFIG: writeLocalConfig(d, "devnet") }), "cluster_guard");
  });
  it("IDL address ≠ programId → idl, before the program check", async () => {
    const r = await refused((d) => {
      const idl = JSON.parse(readFileSync(IDL_PATH, "utf8")) as Record<string, unknown>;
      idl.address = Keypair.generate().publicKey.toBase58();
      const p = join(d, "idl.json");
      writeFileSync(p, JSON.stringify(idl));
      return { POW_IDL: p };
    }, "idl");
    assert.deepEqual(r.calls, ["getGenesisHash"]);
  });
  it("program account missing → program", async () => {
    await refused(() => ({}), "program", { programExecutable: false });
  });
  it("sources file missing → config, after the program check", async () => {
    const r = await refused((d) => ({ WEB_SOURCES: join(d, "missing-sources.yaml") }), "config");
    assert.ok(r.calls.includes("getGenesisHash"));
    assert.ok(
      r.calls.includes("getAccountInfo") || r.calls.includes("getMultipleAccounts"),
      r.calls.join(","),
    );
  });
  it("a refusal never logs the RPC URL's path or query", async () => {
    const r = await refused(
      (_d, url) => ({ RPC_URL: `${url}/v1/?api-key=SECRETKEY777` }),
      "cluster_guard",
      { genesis: GENESIS.mainnetBeta },
    );
    for (const l of r.log.lines) assert.ok(!l.includes("SECRETKEY777"), l);
  });
});

describe("W1: web/src never loads a key", () => {
  const src = resolve(SERVICES_ROOT, "web/src");
  function files(d: string): string[] {
    return readdirSync(d).flatMap((n) => {
      const p = join(d, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  }
  it("no import of common keys.ts, no loadKeypairFile, no secret-key constructors, no signing", () => {
    const all = files(src);
    assert.ok(all.length > 0, "web/src has no .ts files");
    for (const f of all) {
      const text = readFileSync(f, "utf8");
      for (const bad of [
        /common\/src\/keys(\.ts|\.js)?["']/,
        /loadKeypairFile/,
        /Keypair\.fromSecretKey/,
        /Keypair\.fromSeed/,
        /\.secretKey\b/,
        /\.sign\(/,
      ]) {
        assert.ok(!bad.test(text), `${f} matches ${bad}`);
      }
    }
  });
});

describe("main.ts exit codes", () => {
  it("exit 2 on a refusal (WEB_HOST 0.0.0.0)", () => {
    const dir = makeTmpDir("web-main");
    const r = spawnSync(process.execPath, [resolve(SERVICES_ROOT, "web/src/main.ts")], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        ...baseEnv(dir, { RPC_URL: "http://127.0.0.1:1", WEB_HOST: "0.0.0.0" }),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
  });
});
