// Review round 2 keeper unit regressions (services/REVIEW-2-DECISIONS.md): E5 permanent send-time
// rejections are `error`; E8 under systemd every key path must resolve inside $CREDENTIALS_DIRECTORY.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Keypair, SendTransactionError, SolanaJSONRPCError } from "@solana/web3.js";
import { classifyFailure } from "../../src/classify.ts";
import { startKeeper } from "../../src/keeper.ts";
import { createCoder, loadIdl } from "../../../common/src/idl.ts";
import { createLogger } from "../../../common/src/log.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { IDL_PATH, PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { hostCredentialsDir } from "../../../common/test/helpers/key-opts.ts";
import { writeKeypair } from "../../../common/test/helpers/keys.ts";
import { writeConfigFile, writeJson } from "../../../common/test/helpers/misc.ts";
import { RpcFailure, startStubRpc, type StubRpc } from "../../../common/test/helpers/rpc-stub.ts";

const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
const ACTIONS = ["finalize", "void_market", "void_stale_dispute", "propose_resolution"] as const;
const NOT_CREDS = "CREDENTIALS_DIRECTORY is not a systemd credentials directory";
const OUTSIDE = "outside CREDENTIALS_DIRECTORY";
const HOST_CREDS = hostCredentialsDir();

describe("E5: permanent send-time rejections are error, not transient", () => {
  const messages: [string, number, string][] = [
    ["signature verification failure", -32003, "Transaction signature verification failure"],
    [
      "precompile verification failure",
      -32006,
      "Transaction precompile verification failure InvalidSignature",
    ],
    [
      "transaction too large",
      -32602,
      "base64 encoded solana_transaction::versioned::VersionedTransaction too large: 1700 bytes (max: encoded/raw 1644/1232)",
    ],
    ["signature length mismatch", -32013, "Transaction signature length mismatch"],
    [
      "unsupported transaction version",
      -32602,
      "invalid transaction: Transaction version is unsupported",
    ],
  ];
  for (const action of ACTIONS) {
    for (const [label, code, message] of messages) {
      it(`E5: ${action} + ${label} (SolanaJSONRPCError ${code}) → error`, () => {
        const e = new SolanaJSONRPCError({ code, message }, "failed to send transaction");
        assert.equal(classifyFailure(action, e, coder).kind, "error");
      });
      it(`E5: ${action} + ${label} (SendTransactionError from sendRawTransaction) → error`, () => {
        const e = new SendTransactionError({
          action: "send",
          signature: "",
          transactionMessage: message,
        });
        assert.equal(classifyFailure(action, e, coder).kind, "error");
      });
    }
  }
  it("E5: control — JSON-RPC -32603 Internal error stays transient", () => {
    const e = new SolanaJSONRPCError(
      { code: -32603, message: "Internal error" },
      "failed to send transaction",
    );
    assert.equal(classifyFailure("finalize", e, coder).kind, "transient");
  });
});

describe("E8: with CREDENTIALS_DIRECTORY set, every keeper key path must be inside it", () => {
  const stubs: StubRpc[] = [];
  after(async () => {
    for (const s of stubs) await s.close();
  });

  async function run(env: Record<string, string | undefined>): Promise<unknown> {
    const saved = process.env.CREDENTIALS_DIRECTORY;
    if (env.CREDENTIALS_DIRECTORY === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = env.CREDENTIALS_DIRECTORY;
    try {
      await startKeeper(env, { logger: createLogger({ write: () => undefined }) });
      return null;
    } catch (e) {
      return e;
    } finally {
      if (saved === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = saved;
    }
  }

  async function setup() {
    // Unknown genesis on 127.0.0.1 → localnet; everything else fails, so a start that passes the key
    // stage stops later with a non-key refusal.
    const s = await startStubRpc((method) =>
      method === "getGenesisHash"
        ? "CXjLQVEQBy4NJJAqf3Q4ic8LG2BtuPBciT6btbeGGjQZ"
        : new RpcFailure(-32601, method),
    );
    stubs.push(s);
    const dir = makeTmpDir("e8k");
    const cred = makeTmpDir("e8k-cred");
    const oracle = [Keypair.generate(), Keypair.generate()];
    const cfg = writeConfigFile(dir, {
      cluster: "localnet",
      powusdMint: Keypair.generate().publicKey,
      powusdMintAuthority: Keypair.generate().publicKey,
      admin: Keypair.generate().publicKey,
      oracleSigners: oracle.map((k) => k.publicKey),
      oracleThreshold: 2,
    });
    const base = {
      RPC_URL: s.url,
      POW_CONFIG: cfg,
      POW_IDL: IDL_PATH,
      KEEPER_DB: join(dir, "k.sqlite"),
      CREDENTIALS_DIRECTORY: cred,
    };
    return { dir, cred, oracle, base, fixture: writeJson(dir, "fx.json", {}) };
  }

  // G10: with a temp CREDENTIALS_DIRECTORY the refusal hit is the credentials-directory check
  // (F17 step 1), not E8 containment; the tests say so. E8 containment itself is reached below with
  // a real systemd credentials directory of this host, and the wiring of every key path through
  // loadKeypairFile is proven without CREDENTIALS_DIRECTORY (mode 0644 → refuse).
  it("E8/G10: keeper key outside a temp CREDENTIALS_DIRECTORY (mode 0600) → refuse (key) at the credentials-directory check", async () => {
    const { dir, base } = await setup();
    const kf = writeKeypair(dir, "keeper", Keypair.generate(), 0o600);
    const e = await run({ ...base, KEEPER_KEYPAIR: kf.path });
    assert.ok(e instanceof RefusalError, String(e));
    assert.equal(e.code, "key", e.message);
    assert.ok(e.message.includes(NOT_CREDS), e.message);
  });

  it(
    "E8/G10: keeper key outside a real systemd CREDENTIALS_DIRECTORY → refuse (key): outside CREDENTIALS_DIRECTORY",
    {
      skip: HOST_CREDS === undefined ? "no root-owned /run/credentials/<unit> on this host" : false,
    },
    async () => {
      const { dir, base } = await setup();
      const kf = writeKeypair(dir, "keeper", Keypair.generate(), 0o600);
      const e = await run({ ...base, CREDENTIALS_DIRECTORY: HOST_CREDS, KEEPER_KEYPAIR: kf.path });
      assert.ok(e instanceof RefusalError, String(e));
      assert.equal(e.code, "key", e.message);
      assert.ok(e.message.includes(OUTSIDE), e.message);
      assert.ok(e.message.includes(kf.path), e.message);
    },
  );

  it("E8: an oracle key path outside CREDENTIALS_DIRECTORY → refuse (key)", async () => {
    const { dir, cred, oracle, base, fixture } = await setup();
    const kf = writeKeypair(cred, "keeper", Keypair.generate(), 0o400);
    const o0 = writeKeypair(cred, "o0", oracle[0], 0o400);
    const o1 = writeKeypair(dir, "o1", oracle[1], 0o600);
    const e = await run({
      ...base,
      KEEPER_KEYPAIR: kf.path,
      KEEPER_OBSERVATION_SOURCE: "fixture",
      KEEPER_FIXTURE_PATH: fixture,
      KEEPER_ORACLE_KEYPAIRS: `${o0.path},${o1.path}`,
    });
    assert.ok(e instanceof RefusalError, String(e));
    assert.equal(e.code, "key", e.message);
    // G10: the temp dir is refused as a credentials directory before any key is opened.
    assert.ok(e.message.includes(NOT_CREDS), e.message);
  });

  // Review round 3 F17/F18: a temp dir is no longer accepted as CREDENTIALS_DIRECTORY by the
  // services (only /run/credentials/<unit>, root-owned; the opts seam is for loader tests and no
  // src passes it). The "inside passes" control moved to common/test/unit/review3-keys.test.ts
  // (loadKeypairFile with opts); here the control is the same start without CREDENTIALS_DIRECTORY.
  it("E8/F17: keeper key inside a temp CREDENTIALS_DIRECTORY (0440) → refuse (key): not a systemd credentials directory", async () => {
    const { cred, base } = await setup();
    const kf = writeKeypair(cred, "keeper", Keypair.generate(), 0o440);
    const e = await run({ ...base, KEEPER_KEYPAIR: kf.path });
    assert.ok(e instanceof RefusalError, String(e));
    assert.equal(e.code, "key", e.message);
    assert.ok(
      e.message.includes("CREDENTIALS_DIRECTORY is not a systemd credentials directory"),
      e.message,
    );
  });

  it("E8: control — the same start without CREDENTIALS_DIRECTORY (key 0600) passes the key stage", async () => {
    const { dir, base } = await setup();
    const kf = writeKeypair(dir, "keeper", Keypair.generate(), 0o600);
    const e = await run({ ...base, CREDENTIALS_DIRECTORY: undefined, KEEPER_KEYPAIR: kf.path });
    assert.ok(
      !(e instanceof RefusalError && e.code === "key"),
      `refused at the key stage: ${String(e)}`,
    );
  });

  // G10 wiring: without CREDENTIALS_DIRECTORY, each key path is loaded by loadKeypairFile (a 0644
  // key is refused with code key, and the message names that file).
  it("G10: wiring — KEEPER_KEYPAIR at mode 0644, no CREDENTIALS_DIRECTORY → refuse (key) naming that file", async () => {
    const { dir, base } = await setup();
    const kf = writeKeypair(dir, "keeper", Keypair.generate(), 0o644);
    const e = await run({ ...base, CREDENTIALS_DIRECTORY: undefined, KEEPER_KEYPAIR: kf.path });
    assert.ok(e instanceof RefusalError, String(e));
    assert.equal(e.code, "key", e.message);
    assert.ok(e.message.includes(kf.path), e.message);
    assert.match(e.message, /644/);
  });

  for (const bad of [0, 1] as const) {
    it(`G10: wiring — oracle key ${String(bad + 1)} of 2 (KEEPER_ORACLE_KEYPAIRS) at mode 0644, no CREDENTIALS_DIRECTORY → refuse (key) naming that file`, async () => {
      const { dir, oracle, base, fixture } = await setup();
      const kf = writeKeypair(dir, "keeper", Keypair.generate(), 0o600);
      const paths = [0, 1].map(
        (i) => writeKeypair(dir, `o${String(i)}`, oracle[i], i === bad ? 0o644 : 0o600).path,
      );
      const e = await run({
        ...base,
        CREDENTIALS_DIRECTORY: undefined,
        KEEPER_KEYPAIR: kf.path,
        KEEPER_OBSERVATION_SOURCE: "fixture",
        KEEPER_FIXTURE_PATH: fixture,
        KEEPER_ORACLE_KEYPAIRS: paths.join(","),
      });
      assert.ok(e instanceof RefusalError, String(e));
      assert.equal(e.code, "key", e.message);
      assert.ok(e.message.includes(paths[bad]!), e.message);
      assert.match(e.message, /644/);
    });
  }

  it("G10: wiring control — keeper and both oracle keys at 0600, no CREDENTIALS_DIRECTORY → passes the key stage", async () => {
    const { dir, oracle, base, fixture } = await setup();
    const kf = writeKeypair(dir, "keeper", Keypair.generate(), 0o600);
    const paths = [0, 1].map((i) => writeKeypair(dir, `o${String(i)}`, oracle[i], 0o600).path);
    const e = await run({
      ...base,
      CREDENTIALS_DIRECTORY: undefined,
      KEEPER_KEYPAIR: kf.path,
      KEEPER_OBSERVATION_SOURCE: "fixture",
      KEEPER_FIXTURE_PATH: fixture,
      KEEPER_ORACLE_KEYPAIRS: paths.join(","),
    });
    assert.ok(
      !(e instanceof RefusalError && e.code === "key"),
      `refused at the key stage: ${String(e)}`,
    );
  });
});
