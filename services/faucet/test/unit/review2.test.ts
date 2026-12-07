// Review round 2 faucet unit regressions (services/REVIEW-2-DECISIONS.md): E3 /health has its own rate
// bucket (60 / 600 s per client key), separate from the claim budget; E8 key paths inside
// $CREDENTIALS_DIRECTORY.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { createServer, startFaucet } from "../../src/server.ts";
import { loadConfig } from "../../../common/src/config.ts";
import { createLogger } from "../../../common/src/log.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { IDL_PATH } from "../../../common/test/helpers/env.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { hostCredentialsDir } from "../../../common/test/helpers/key-opts.ts";
import { writeKeypair } from "../../../common/test/helpers/keys.ts";
import { writeConfigFile } from "../../../common/test/helpers/misc.ts";
import { RpcFailure, startStubRpc, type StubRpc } from "../../../common/test/helpers/rpc-stub.ts";
import { claimFrom, http, TestClock } from "../helpers/client.ts";

const dir = makeTmpDir("faucet-review2");
const mintAuthority = Keypair.generate();
const faucetWallet = Keypair.generate();
const configPath = writeConfigFile(dir, {
  cluster: "localnet",
  powusdMint: Keypair.generate().publicKey,
  powusdMintAuthority: mintAuthority.publicKey,
  admin: Keypair.generate().publicKey,
  oracleSigners: [Keypair.generate().publicKey],
  oracleThreshold: 1,
});

describe("E3: /health has its own rate bucket (60 / 600 s), separate from claims", () => {
  let stub: StubRpc;
  before(async () => {
    stub = await startStubRpc((method) => {
      if (method === "getBalance") return { context: { slot: 1 }, value: 5_000_000_000 };
      if (method === "getHealth") return "ok";
      if (method === "getSlot" || method === "getBlockHeight") return 1;
      if (method === "getAccountInfo") return { context: { slot: 1 }, value: null };
      return new RpcFailure(-32601, `stub: ${method}`);
    });
  });
  after(async () => {
    await stub.close();
  });

  let n = 0;
  async function start(clock = new TestClock()) {
    const server = createServer({
      connection: new Connection(stub.url, "confirmed"),
      cluster: "localnet",
      config: loadConfig(configPath),
      mintAuthority,
      faucetWallet,
      dbPath: join(dir, `e3-${n++}.sqlite`),
      now: clock.now,
      trustProxy: true,
      logger: createLogger({ write: () => undefined }),
      confirmTimeoutMs: 2_000,
      sweepIntervalMs: 0,
    });
    return { server, port: await server.listen(0), clock };
  }
  const health = (port: number, ip: string) =>
    http(port, "GET", "/health", undefined, { "x-forwarded-for": ip });

  it("E3: 25 /health requests from one key, then POST /faucet from the same key still passes check 2", async () => {
    const f = await start();
    for (let i = 0; i < 25; i++)
      assert.equal((await health(f.port, "198.51.100.31")).status, 200, `health ${i + 1}`);
    const r = await claimFrom(f.port, "not-a-wallet", "198.51.100.31");
    assert.equal(r.status, 400, `claim blocked by health polling: ${r.text}`);
    assert.equal(r.body.error, "invalid_wallet");
    await f.server.close();
  });

  it("E3: the /health bucket is 60 per 600 s: the 61st is 429, and it frees after 600 s", async () => {
    const f = await start();
    for (let i = 0; i < 60; i++)
      assert.equal((await health(f.port, "198.51.100.32")).status, 200, `health ${i + 1}`);
    const r = await health(f.port, "198.51.100.32");
    assert.equal(r.status, 429, r.text);
    assert.equal(r.body.error, "too_many_requests");
    f.clock.advanceSeconds(599);
    assert.equal((await health(f.port, "198.51.100.32")).status, 429);
    f.clock.advanceSeconds(1);
    assert.equal((await health(f.port, "198.51.100.32")).status, 200);
    await f.server.close();
  });

  it("E3: an exhausted claim budget (20) does not block /health, and an exhausted /health bucket does not block claims", async () => {
    const f = await start();
    for (let i = 0; i < 20; i++) await claimFrom(f.port, "not-a-wallet", "198.51.100.33");
    assert.equal((await claimFrom(f.port, "not-a-wallet", "198.51.100.33")).status, 429);
    assert.equal((await health(f.port, "198.51.100.33")).status, 200, "health still served");
    for (let i = 0; i < 70; i++) await health(f.port, "198.51.100.34");
    assert.equal(
      (await claimFrom(f.port, "not-a-wallet", "198.51.100.34")).status,
      400,
      "claims still pass check 2",
    );
    await f.server.close();
  });
});

const NOT_CREDS = "CREDENTIALS_DIRECTORY is not a systemd credentials directory";
const OUTSIDE = "outside CREDENTIALS_DIRECTORY";
const HOST_CREDS = hostCredentialsDir();

describe("E8: with CREDENTIALS_DIRECTORY set, every faucet key path must be inside it", () => {
  const stubs: StubRpc[] = [];
  after(async () => {
    for (const s of stubs) await s.close();
  });

  async function run(cred: string | undefined, ma: string, fw: string): Promise<unknown> {
    const s = await startStubRpc((method) =>
      method === "getGenesisHash"
        ? "CXjLQVEQBy4NJJAqf3Q4ic8LG2BtuPBciT6btbeGGjQZ"
        : new RpcFailure(-32601, method),
    );
    stubs.push(s);
    const env = {
      RPC_URL: s.url,
      POW_CONFIG: configPath,
      POW_IDL: IDL_PATH,
      FAUCET_MINT_AUTHORITY_KEYPAIR: ma,
      FAUCET_WALLET_KEYPAIR: fw,
      FAUCET_DB: join(dir, `e8-${Math.random().toString(36).slice(2)}.sqlite`),
      FAUCET_HOST: "127.0.0.1",
      FAUCET_PORT: "0",
      CREDENTIALS_DIRECTORY: cred,
    };
    const saved = process.env.CREDENTIALS_DIRECTORY;
    if (cred === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = cred;
    try {
      const f = await startFaucet(env, {
        logger: createLogger({ write: () => undefined }),
        sweepIntervalMs: 0,
      });
      await f.close();
      return null;
    } catch (e) {
      return e;
    } finally {
      if (saved === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = saved;
    }
  }

  // G10: with a temp CREDENTIALS_DIRECTORY the refusal hit is the credentials-directory check
  // (F17 step 1), not E8 containment; the tests say so. E8 containment itself is reached below with
  // a real systemd credentials directory of this host, and the wiring of both key paths through
  // loadKeypairFile is proven without CREDENTIALS_DIRECTORY (mode 0644 → refuse).
  it("E8/G10: faucet-wallet key outside a temp CREDENTIALS_DIRECTORY (mode 0600) → refuse (key) at the credentials-directory check", async () => {
    const cred = makeTmpDir("e8f-cred");
    const ma = writeKeypair(cred, "powusd-mint-authority", mintAuthority, 0o400);
    const fw = writeKeypair(makeTmpDir("e8f-out"), "faucet-wallet", faucetWallet, 0o600);
    const e = await run(cred, ma.path, fw.path);
    assert.ok(e instanceof RefusalError, String(e));
    assert.equal(e.code, "key", e.message);
    assert.ok(e.message.includes(NOT_CREDS), e.message);
  });

  it("E8/G10: mint-authority key outside a temp CREDENTIALS_DIRECTORY → refuse (key) at the credentials-directory check", async () => {
    const cred = makeTmpDir("e8f-cred2");
    const ma = writeKeypair(makeTmpDir("e8f-out2"), "powusd-mint-authority", mintAuthority, 0o600);
    const fw = writeKeypair(cred, "faucet-wallet", faucetWallet, 0o400);
    const e = await run(cred, ma.path, fw.path);
    assert.ok(e instanceof RefusalError, String(e));
    assert.equal(e.code, "key", e.message);
    assert.ok(e.message.includes(NOT_CREDS), e.message);
  });

  it(
    "E8/G10: mint-authority key outside a real systemd CREDENTIALS_DIRECTORY → refuse (key): outside CREDENTIALS_DIRECTORY",
    {
      skip: HOST_CREDS === undefined ? "no root-owned /run/credentials/<unit> on this host" : false,
    },
    async () => {
      const d = makeTmpDir("e8f-host");
      const ma = writeKeypair(d, "powusd-mint-authority", mintAuthority, 0o600);
      const fw = writeKeypair(d, "faucet-wallet", faucetWallet, 0o600);
      const e = await run(HOST_CREDS, ma.path, fw.path);
      assert.ok(e instanceof RefusalError, String(e));
      assert.equal(e.code, "key", e.message);
      assert.ok(e.message.includes(OUTSIDE), e.message);
      assert.ok(e.message.includes(ma.path), e.message);
    },
  );

  // Review round 3 F17/F18: a temp dir is no longer accepted as CREDENTIALS_DIRECTORY by the
  // services (only /run/credentials/<unit>, root-owned; the opts seam is for loader tests and no
  // src passes it). The "inside passes" control moved to common/test/unit/review3-keys.test.ts
  // (loadKeypairFile with opts); here the control is the same start without CREDENTIALS_DIRECTORY.
  it("E8/F17: both keys inside a temp CREDENTIALS_DIRECTORY (0440) → refuse (key): not a systemd credentials directory", async () => {
    const cred = makeTmpDir("e8f-cred3");
    const ma = writeKeypair(cred, "powusd-mint-authority", mintAuthority, 0o440);
    const fw = writeKeypair(cred, "faucet-wallet", faucetWallet, 0o440);
    const e = await run(cred, ma.path, fw.path);
    assert.ok(e instanceof RefusalError, String(e));
    assert.equal(e.code, "key", e.message);
    assert.ok(
      e.message.includes("CREDENTIALS_DIRECTORY is not a systemd credentials directory"),
      e.message,
    );
  });

  it("E8: control — the same start without CREDENTIALS_DIRECTORY (keys 0600) passes the key stage", async () => {
    const d = makeTmpDir("e8f-plain");
    const ma = writeKeypair(d, "powusd-mint-authority", mintAuthority, 0o600);
    const fw = writeKeypair(d, "faucet-wallet", faucetWallet, 0o600);
    const e = await run(undefined, ma.path, fw.path);
    assert.ok(
      !(e instanceof RefusalError && e.code === "key"),
      `refused at the key stage: ${String(e)}`,
    );
  });

  // G10 wiring: without CREDENTIALS_DIRECTORY, each key path is loaded by loadKeypairFile (a 0644
  // key is refused with code key, and the message names that file).
  for (const which of ["mint-authority", "faucet-wallet"] as const) {
    it(`G10: wiring — the ${which} key at mode 0644, no CREDENTIALS_DIRECTORY → refuse (key) naming that file`, async () => {
      const d = makeTmpDir("g10f");
      const ma = writeKeypair(
        d,
        "powusd-mint-authority",
        mintAuthority,
        which === "mint-authority" ? 0o644 : 0o600,
      );
      const fw = writeKeypair(
        d,
        "faucet-wallet",
        faucetWallet,
        which === "faucet-wallet" ? 0o644 : 0o600,
      );
      const e = await run(undefined, ma.path, fw.path);
      assert.ok(e instanceof RefusalError, String(e));
      assert.equal(e.code, "key", e.message);
      const bad = which === "mint-authority" ? ma.path : fw.path;
      assert.ok(e.message.includes(bad), e.message);
      assert.match(e.message, /644/);
    });
  }
});
