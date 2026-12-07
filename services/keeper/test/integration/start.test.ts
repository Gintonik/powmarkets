// docs/services.md §1, §1.1, §1.2, §2.1, §2.5, S6, S7: keeper start checks, in order: cluster
// guard (before anything else, including keys), config, keys, IDL, program, observation source.
// Refusal → RefusalError (exit code 2 from main). Runs against a local validator; the devnet case
// uses a stub RPC on 127.0.0.1 that answers with the devnet genesis hash (no outside network).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { startKeeper } from "../../src/keeper.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { createLogger } from "../../../common/src/log.ts";
import {
  GENESIS,
  IDL_PATH,
  LAMPORTS_PER_SOL,
  PROGRAM_ID,
} from "../../../common/test/helpers/env.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../common/test/helpers/validator.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeKeypair } from "../../../common/test/helpers/keys.ts";
import {
  captureLog,
  writeConfigFile,
  writeJson,
  safely,
} from "../../../common/test/helpers/misc.ts";
import {
  genesisOnly,
  startStubRpc,
  RpcFailure,
  type StubRpc,
} from "../../../common/test/helpers/rpc-stub.ts";
import { World } from "../../../common/test/fixtures/world.ts";
import { writeWorldConfig } from "../helpers/setup.ts";

const MAIN = fileURLToPath(new URL("../../src/main.ts", import.meta.url));

describe("keeper start checks", () => {
  let v: TestValidator;
  let world: World;
  const dir = makeTmpDir("keeper-start");
  const admin = writeKeypair(dir, "admin");
  const mintAuthority = writeKeypair(dir, "mint-authority");
  const oracle = [
    writeKeypair(dir, "oracle-0"),
    writeKeypair(dir, "oracle-1"),
    writeKeypair(dir, "oracle-2"),
  ];
  const keeperKey = writeKeypair(dir, "keeper");
  let configPath: string;
  let fixturePath: string;
  const stubs: StubRpc[] = [];

  before(async () => {
    const t0 = nowSeconds();
    world = new World({
      t0,
      admin: admin.keypair.publicKey,
      usdcMintAuthority: mintAuthority.keypair.publicKey,
      oracleSigners: oracle.map((o) => o.keypair.publicKey),
    });
    world.addMarket({ status: "Trading", windowStart: t0 - 3_600n, windowEnd: t0 + 86_400n });
    world.addSystemAccount(keeperKey.keypair.publicKey, LAMPORTS_PER_SOL);
    v = await startValidator({ accounts: await world.build(), t0, label: "keeper-start" });
    configPath = writeWorldConfig(dir, world);
    fixturePath = writeJson(dir, "fixture.json", {});
  });

  after(() => safely(...stubs.map((s) => () => s.close()), () => v.stop()));

  function env(over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    return {
      RPC_URL: v.rpcUrl,
      POW_CONFIG: configPath,
      POW_IDL: IDL_PATH,
      KEEPER_KEYPAIR: keeperKey.path,
      KEEPER_DB: join(dir, `k-${Math.random().toString(36).slice(2)}.sqlite`),
      LOG_LEVEL: "debug",
      ...over,
    };
  }

  const quiet = () => ({ logger: createLogger({ write: () => undefined }) });

  async function refused(p: Promise<unknown>, code: string): Promise<void> {
    await assert.rejects(p, (e: unknown) => {
      assert.ok(e instanceof RefusalError, `expected RefusalError(${code}), got ${String(e)}`);
      assert.equal(e.code, code);
      assert.equal(e.exitCode, 2);
      return true;
    });
  }

  it("valid localnet setup starts (source none)", async () => {
    const k = await startKeeper(env(), quiet());
    k.close();
  });

  it("valid localnet setup starts with the fixture source and two oracle keys", async () => {
    const k = await startKeeper(
      env({
        KEEPER_OBSERVATION_SOURCE: "fixture",
        KEEPER_FIXTURE_PATH: fixturePath,
        KEEPER_ORACLE_KEYPAIRS: `${oracle[0]!.path},${oracle[1]!.path}`,
      }),
      quiet(),
    );
    k.close();
  });

  it("S7: refuses when the keeper key is the admin key", async () => {
    await refused(startKeeper(env({ KEEPER_KEYPAIR: admin.path }), quiet()), "key");
  });

  it("refuses when the keeper key is the powUSD mint authority", async () => {
    await refused(startKeeper(env({ KEEPER_KEYPAIR: mintAuthority.path }), quiet()), "key");
  });

  it("refuses when the keeper key is an oracle signer", async () => {
    await refused(startKeeper(env({ KEEPER_KEYPAIR: oracle[2]!.path }), quiet()), "key");
  });

  it("refuses when the keeper key equals config.faucetWallet (present)", async () => {
    const cfg = writeConfigFile(makeTmpDir("keeper-start-fw"), {
      cluster: "localnet",
      powusdMint: world.usdcMint,
      powusdMintAuthority: mintAuthority.keypair.publicKey,
      admin: admin.keypair.publicKey,
      oracleSigners: world.oracleSigners,
      oracleThreshold: 2,
      faucetWallet: keeperKey.keypair.publicKey,
    });
    await refused(startKeeper(env({ POW_CONFIG: cfg }), quiet()), "key");
  });

  it("starts when config.faucetWallet is present and differs from the keeper key", async () => {
    const cfg = writeConfigFile(makeTmpDir("keeper-start-fw-ok"), {
      cluster: "localnet",
      powusdMint: world.usdcMint,
      powusdMintAuthority: mintAuthority.keypair.publicKey,
      admin: admin.keypair.publicKey,
      oracleSigners: world.oracleSigners,
      oracleThreshold: 2,
      faucetWallet: Keypair.generate().publicKey,
    });
    const k = await startKeeper(env({ POW_CONFIG: cfg }), quiet());
    k.close();
  });

  it("refuses when an oracle key file is the admin key (fixture source)", async () => {
    await refused(
      startKeeper(
        env({
          KEEPER_OBSERVATION_SOURCE: "fixture",
          KEEPER_FIXTURE_PATH: fixturePath,
          KEEPER_ORACLE_KEYPAIRS: `${oracle[0]!.path},${admin.path}`,
        }),
        quiet(),
      ),
      "key",
    );
  });

  it("refuses a group/world-readable or missing keeper key file", async () => {
    const loose = writeKeypair(dir, "keeper-loose", Keypair.generate(), 0o644);
    await refused(startKeeper(env({ KEEPER_KEYPAIR: loose.path }), quiet()), "key");
    await refused(startKeeper(env({ KEEPER_KEYPAIR: join(dir, "missing.json") }), quiet()), "key");
  });

  it("with source none, oracle key paths are never loaded (an unloadable admin key there is ignored)", async () => {
    const looseAdmin = writeKeypair(dir, "admin-loose", admin.keypair, 0o644);
    const k = await startKeeper(env({ KEEPER_ORACLE_KEYPAIRS: looseAdmin.path }), quiet());
    k.close();
  });

  it("refuses a malformed config", async () => {
    const bad = writeJson(dir, "bad-config.json", { cluster: "localnet" });
    await refused(startKeeper(env({ POW_CONFIG: bad }), quiet()), "config");
  });

  it("refuses an IDL whose address differs from programId", async () => {
    const idl = JSON.parse(readFileSync(IDL_PATH, "utf8")) as { address: string };
    idl.address = Keypair.generate().publicKey.toBase58();
    const p = join(dir, "other-idl.json");
    writeFileSync(p, JSON.stringify(idl));
    await refused(startKeeper(env({ POW_IDL: p }), quiet()), "idl");
  });

  it("refuses when no executable program is at programId", async () => {
    const other = Keypair.generate().publicKey;
    const idl = JSON.parse(readFileSync(IDL_PATH, "utf8")) as { address: string };
    idl.address = other.toBase58();
    const idlPath = join(dir, "moved-idl.json");
    writeFileSync(idlPath, JSON.stringify(idl));
    const cfg = writeConfigFile(
      dir,
      {
        cluster: "localnet",
        programId: other,
        powusdMint: world.usdcMint,
        powusdMintAuthority: mintAuthority.keypair.publicKey,
        admin: admin.keypair.publicKey,
        oracleSigners: world.oracleSigners,
        oracleThreshold: 2,
      },
      "moved-config.json",
    );
    await refused(startKeeper(env({ POW_IDL: idlPath, POW_CONFIG: cfg }), quiet()), "program");
  });

  it("refuses KEEPER_INTERVAL_S outside 15–3600", async () => {
    await refused(startKeeper(env({ KEEPER_INTERVAL_S: "14" }), quiet()), "env");
    await refused(startKeeper(env({ KEEPER_INTERVAL_S: "3601" }), quiet()), "env");
  });

  it("config cluster devnet against this local validator → cluster guard refusal", async () => {
    const cfg = writeWorldConfig(makeTmpDir("keeper-start-devcfg"), world, "devnet");
    await refused(startKeeper(env({ POW_CONFIG: cfg }), quiet()), "cluster_guard");
  });

  it("the guard runs before keys: a refused cluster wins over a missing key file", async () => {
    const s = await startStubRpc(genesisOnly(GENESIS.mainnetBeta));
    stubs.push(s);
    await refused(
      startKeeper(env({ RPC_URL: s.url, KEEPER_KEYPAIR: join(dir, "missing.json") }), quiet()),
      "cluster_guard",
    );
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["getGenesisHash"],
      "nothing but the genesis check before the refusal",
    );
  });

  it("S6: the fixture source is refused on devnet (stub RPC with the devnet genesis on 127.0.0.1)", async () => {
    // The stub answers like devnet for the start checks, so the refusal must come from the source rule.
    const programInfo = await v.connection.getAccountInfo(PROGRAM_ID);
    const s = await startStubRpc((method, params) => {
      if (method === "getGenesisHash") return GENESIS.devnet;
      if (method === "getAccountInfo" && params[0] === PROGRAM_ID.toBase58()) {
        return {
          context: { slot: 1 },
          value: {
            data: [programInfo!.data.toString("base64"), "base64"],
            executable: true,
            lamports: programInfo!.lamports,
            owner: programInfo!.owner.toBase58(),
            rentEpoch: 0,
            space: programInfo!.data.length,
          },
        };
      }
      if (method === "getAccountInfo") return { context: { slot: 1 }, value: null };
      if (method === "getBalance") return { context: { slot: 1 }, value: LAMPORTS_PER_SOL };
      return new RpcFailure(-32601, `stub: ${method}`);
    });
    stubs.push(s);
    const devCfg = writeWorldConfig(makeTmpDir("keeper-start-dev"), world, "devnet");
    await refused(
      startKeeper(
        env({
          RPC_URL: s.url,
          POW_CONFIG: devCfg,
          KEEPER_OBSERVATION_SOURCE: "fixture",
          KEEPER_FIXTURE_PATH: fixturePath,
          KEEPER_ORACLE_KEYPAIRS: `${oracle[0]!.path},${oracle[1]!.path}`,
        }),
        quiet(),
      ),
      "env",
    );
  });

  it("main exits 2 with one cluster_guard_refused log line on stdout when the guard refuses", async () => {
    const s = await startStubRpc(genesisOnly(GENESIS.testnet));
    stubs.push(s);
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawn(process.execPath, [MAIN], {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          ...env({ RPC_URL: `${s.url}/secret-path?k=SECRETKEY` }),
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
    assert.ok(!r.out.includes("SECRETKEY") && !r.out.includes("secret-path"));
  });

  it("main exits 2 when the keeper key is the admin key", async () => {
    const code = await new Promise<number | null>((resolve) => {
      const c = spawn(process.execPath, [MAIN], {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          ...env({ KEEPER_KEYPAIR: admin.path }),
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
