// docs/services.md §1.1, §1.2, §3.1 start checks, S6/S7: cluster guard; key rules (start refused
// when either key equals the admin, when the two keys are equal, when the mint-authority key ≠
// powusdMintAuthority, or a key file is missing / group- or world-readable); mint exists,
// decimals 6, no freeze authority, mint authority == loaded key; FAUCET_HOST must be 127.0.0.1.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { startFaucet } from "../../src/server.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { createLogger } from "../../../common/src/log.ts";
import { GENESIS, IDL_PATH, LAMPORTS_PER_SOL } from "../../../common/test/helpers/env.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../common/test/helpers/validator.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeKeypair, type KeyFile } from "../../../common/test/helpers/keys.ts";
import {
  captureLog,
  lamports,
  writeConfigFile,
  safely,
} from "../../../common/test/helpers/misc.ts";
import { genesisOnly, startStubRpc, type StubRpc } from "../../../common/test/helpers/rpc-stub.ts";
import { mintAccount } from "../../../common/test/fixtures/builder.ts";
import { World } from "../../../common/test/fixtures/world.ts";
import { health } from "../helpers/client.ts";

const MAIN = fileURLToPath(new URL("../../src/main.ts", import.meta.url));

describe("faucet start checks", () => {
  let v: TestValidator;
  let world: World;
  const dir = makeTmpDir("faucet-start");
  const admin = writeKeypair(dir, "admin");
  const mintAuthority = writeKeypair(dir, "mint-authority");
  const faucetWallet = writeKeypair(dir, "faucet-wallet");
  const otherKey = writeKeypair(dir, "other");
  const mintDec9 = Keypair.generate().publicKey;
  const mintFreeze = Keypair.generate().publicKey;
  const mintOtherAuthority = Keypair.generate().publicKey;
  const stubs: StubRpc[] = [];

  before(async () => {
    const t0 = nowSeconds();
    world = new World({
      t0,
      admin: admin.keypair.publicKey,
      usdcMintAuthority: mintAuthority.keypair.publicKey,
      oracleSigners: [Keypair.generate().publicKey],
      threshold: 1,
    });
    world.addSystemAccount(faucetWallet.keypair.publicKey, 10 * LAMPORTS_PER_SOL);
    world.addAccount(
      mintAccount(mintDec9, {
        mintAuthority: mintAuthority.keypair.publicKey,
        supply: 0n,
        decimals: 9,
      }),
    );
    world.addAccount(
      mintAccount(mintFreeze, {
        mintAuthority: mintAuthority.keypair.publicKey,
        supply: 0n,
        freezeAuthority: admin.keypair.publicKey,
      }),
    );
    world.addAccount(
      mintAccount(mintOtherAuthority, { mintAuthority: otherKey.keypair.publicKey, supply: 0n }),
    );
    v = await startValidator({ accounts: await world.build(), t0, label: "faucet-start" });
  });

  after(() => safely(...stubs.map((s) => () => s.close()), () => v.stop()));

  function config(
    o: {
      mint?: PublicKey;
      mintAuthority?: PublicKey;
      admin?: PublicKey;
      cluster?: string;
      faucetWallet?: PublicKey;
    } = {},
  ): string {
    return writeConfigFile(
      dir,
      {
        cluster: o.cluster ?? "localnet",
        powusdMint: o.mint ?? world.usdcMint,
        powusdMintAuthority: o.mintAuthority ?? mintAuthority.keypair.publicKey,
        admin: o.admin ?? admin.keypair.publicKey,
        oracleSigners: world.oracleSigners,
        oracleThreshold: 1,
        ...(o.faucetWallet ? { faucetWallet: o.faucetWallet } : {}),
      },
      `cfg-${Math.random().toString(36).slice(2)}.json`,
    );
  }

  function env(over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    return {
      RPC_URL: v.rpcUrl,
      POW_CONFIG: config(),
      POW_IDL: IDL_PATH,
      FAUCET_MINT_AUTHORITY_KEYPAIR: mintAuthority.path,
      FAUCET_WALLET_KEYPAIR: faucetWallet.path,
      FAUCET_DB: join(dir, `f-${Math.random().toString(36).slice(2)}.sqlite`),
      FAUCET_HOST: "127.0.0.1",
      FAUCET_PORT: "0",
      ...over,
    };
  }

  const quiet = () => ({ logger: createLogger({ write: () => undefined }), sweepIntervalMs: 0 });

  async function refused(p: Promise<unknown>, code: string): Promise<void> {
    await assert.rejects(p, (e: unknown) => {
      assert.ok(e instanceof RefusalError, `expected RefusalError(${code}), got ${String(e)}`);
      assert.equal(e.code, code);
      assert.equal(e.exitCode, 2);
      return true;
    });
  }

  it("valid setup starts on 127.0.0.1 and /health is 200", async () => {
    const f = await startFaucet(env(), quiet());
    const h = await health(f.port);
    assert.equal(h.status, 200, h.text);
    assert.equal(h.body.ok, true);
    assert.equal(h.body.cluster, "localnet");
    assert.equal(h.body.mint, world.usdcMint.toBase58());
    assert.equal(h.body.mint_authority, mintAuthority.keypair.publicKey.toBase58());
    assert.equal(h.body.faucet_wallet, faucetWallet.keypair.publicKey.toBase58());
    assert.equal(
      Number(h.body.faucet_wallet_lamports),
      await lamports(v.connection, faucetWallet.keypair.publicKey),
    );
    assert.equal(h.body.claims_24h, 0);
    assert.equal(h.body.daily_cap, 50);
    assert.equal(
      (f.server.address() as AddressInfo).address,
      "127.0.0.1",
      "bound to loopback only",
    );
    await f.close();
  });

  for (const host of ["0.0.0.0", "192.168.1.10", "localhost", "::1"]) {
    it(`refuses FAUCET_HOST=${host}`, async () => {
      await refused(startFaucet(env({ FAUCET_HOST: host }), quiet()), "env");
    });
  }

  it("S7: refuses when the mint-authority key is the admin key", async () => {
    await refused(
      startFaucet(
        env({
          FAUCET_MINT_AUTHORITY_KEYPAIR: admin.path,
          POW_CONFIG: config({ mintAuthority: admin.keypair.publicKey }),
        }),
        quiet(),
      ),
      "key",
    );
  });

  it("S7: refuses when the faucet wallet key is the admin key", async () => {
    await refused(startFaucet(env({ FAUCET_WALLET_KEYPAIR: admin.path }), quiet()), "key");
  });

  it("refuses when the two keys are equal", async () => {
    await refused(startFaucet(env({ FAUCET_WALLET_KEYPAIR: mintAuthority.path }), quiet()), "key");
  });

  it("refuses when the loaded faucet-wallet key ≠ config.faucetWallet (present)", async () => {
    await refused(
      startFaucet(
        env({ POW_CONFIG: config({ faucetWallet: otherKey.keypair.publicKey }) }),
        quiet(),
      ),
      "key",
    );
  });

  it("starts when config.faucetWallet equals the loaded faucet-wallet key", async () => {
    const f = await startFaucet(
      env({ POW_CONFIG: config({ faucetWallet: faucetWallet.keypair.publicKey }) }),
      quiet(),
    );
    assert.equal((await health(f.port)).status, 200);
    await f.close();
  });

  for (const v of ["true", "yes", "2", "01"]) {
    it(`refuses FAUCET_TRUST_PROXY=${v} (only unset, 0 or 1)`, async () => {
      await refused(startFaucet(env({ FAUCET_TRUST_PROXY: v }), quiet()), "env");
    });
  }

  it("refuses when the mint-authority key ≠ config.powusdMintAuthority", async () => {
    await refused(
      startFaucet(env({ FAUCET_MINT_AUTHORITY_KEYPAIR: otherKey.path }), quiet()),
      "key",
    );
  });

  it("refuses a missing or group/world-readable key file", async () => {
    const loose: KeyFile = writeKeypair(dir, "faucet-wallet-loose", faucetWallet.keypair, 0o640);
    await refused(startFaucet(env({ FAUCET_WALLET_KEYPAIR: loose.path }), quiet()), "key");
    await refused(
      startFaucet(env({ FAUCET_WALLET_KEYPAIR: join(dir, "missing.json") }), quiet()),
      "key",
    );
  });

  it("refuses a mint that does not exist", async () => {
    await refused(
      startFaucet(env({ POW_CONFIG: config({ mint: Keypair.generate().publicKey }) }), quiet()),
      "mint",
    );
  });

  it("refuses a mint with decimals ≠ 6", async () => {
    await refused(startFaucet(env({ POW_CONFIG: config({ mint: mintDec9 }) }), quiet()), "mint");
  });

  it("refuses a mint with a freeze authority", async () => {
    await refused(startFaucet(env({ POW_CONFIG: config({ mint: mintFreeze }) }), quiet()), "mint");
  });

  it("refuses a mint whose on-chain mint authority is not the loaded key", async () => {
    await refused(
      startFaucet(env({ POW_CONFIG: config({ mint: mintOtherAuthority }) }), quiet()),
      "mint",
    );
  });

  it("refuses a devnet config against this local validator (cluster guard)", async () => {
    await refused(
      startFaucet(env({ POW_CONFIG: config({ cluster: "devnet" }) }), quiet()),
      "cluster_guard",
    );
  });

  it("the guard runs before keys: refused cluster wins over a missing key", async () => {
    const s = await startStubRpc(genesisOnly(GENESIS.mainnetBeta));
    stubs.push(s);
    await refused(
      startFaucet(
        env({ RPC_URL: s.url, FAUCET_WALLET_KEYPAIR: join(dir, "missing.json") }),
        quiet(),
      ),
      "cluster_guard",
    );
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["getGenesisHash"],
    );
  });

  it("main exits 2 with one cluster_guard_refused line when the guard refuses", async () => {
    const s = await startStubRpc(genesisOnly(GENESIS.testnet));
    stubs.push(s);
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawn(process.execPath, [MAIN], {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          ...env({ RPC_URL: `${s.url}/p/SECRETPATH?api-key=SECRETKEY` }),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      c.stdout.on("data", (d: Buffer) => (out += d.toString()));
      c.on("exit", (code) => {
        resolve({ code, out });
      });
    });
    assert.equal(r.code, 2);
    const log = captureLog();
    log.write(r.out);
    assert.equal(log.byMsg("cluster_guard_refused").length, 1);
    assert.ok(!r.out.includes("SECRETKEY") && !r.out.includes("SECRETPATH"));
  });

  it("main exits 2 on a non-loopback FAUCET_HOST", async () => {
    const code = await new Promise<number | null>((resolve) => {
      const c = spawn(process.execPath, [MAIN], {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          ...env({ FAUCET_HOST: "0.0.0.0" }),
        },
        stdio: "ignore",
      });
      c.on("exit", (cd) => {
        resolve(cd);
      });
    });
    assert.equal(code, 2);
  });
});
