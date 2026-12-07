// docs/relay.md §1 start order: env → config → cluster guard (docs/services.md §1.1 on
// RELAY_RPC_URL) → key → IDL → program check → Config read → DB → listen; every refusal is a
// RefusalError with exit code 2, and main.ts exits 2. R6: never anything but devnet/localnet, never
// a key read before the guard passed, never a key equal to another role key (§1, §5).
// All RPC goes to a stub on loopback; non-local hostnames are exercised by an injected fetch that
// delivers to the stub (the URL hostname stays non-local), and by a stub bound to 127.0.0.2.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { RefusalError } from "../../../common/src/refusal.ts";
import { createLogger } from "../../../common/src/log.ts";
import { GENESIS, IDL_PATH, PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { captureLog } from "../../../common/test/helpers/misc.ts";
import { writeKeypair } from "../../../common/test/helpers/keys.ts";
import { freePortRun } from "../../../common/test/helpers/ports.ts";
import { redirectingFetch } from "../../../common/test/helpers/rpc-stub.ts";
import { startFakeChain, type FakeChain } from "../helpers/fake-chain.ts";
import { assertNoSecrets, http, serverMod, writeRelayConfig } from "../helpers/relay.ts";
import { ADMIN, FAUCET_WALLET, KEEPER, MINT_AUTHORITY, ORACLE1, ORACLE2 } from "../helpers/tx.ts";

const MAIN = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
const SECRET_PATH = "rpcsecretpathZQ7";
const SECRET_QUERY = "apikeysecretXK93";

interface Setup {
  dir: string;
  chain: FakeChain;
  key: { path: string; keypair: Keypair };
  env: Record<string, string | undefined>;
}

async function setup(
  o: {
    genesis?: string;
    cluster?: string;
    keypair?: Keypair;
    configExtra?: Record<string, string>;
  } = {},
): Promise<Setup> {
  const dir = makeTmpDir("relay-start");
  const chain = await startFakeChain();
  if (o.genesis) chain.genesis = o.genesis;
  const key = writeKeypair(dir, "relay", o.keypair ?? Keypair.generate());
  const env = {
    RELAY_RPC_URL: chain.stub.url,
    POW_CONFIG: writeRelayConfig(dir, {
      cluster: o.cluster ?? "localnet",
      ...(o.configExtra ?? {}),
    }),
    POW_IDL: IDL_PATH,
    RELAY_KEYPAIR: key.path,
    RELAY_DB: join(dir, "relay.sqlite"),
    RELAY_HOST: "127.0.0.1",
    RELAY_PORT: String(await freePortRun(1)), // ruling 13: 1024–65535, no ephemeral 0
  };
  return { dir, chain, key, env };
}

async function refused(
  p: Promise<unknown>,
  code: string,
  log?: ReturnType<typeof captureLog>,
  secrets: Keypair[] = [],
): Promise<void> {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof RefusalError, `expected RefusalError(${code}), got ${String(e)}`);
    assert.equal(e.code, code, e.message);
    assert.equal(e.exitCode, 2);
    for (const kp of secrets) assertNoSecrets([e.message, e.stack ?? ""], kp);
    if (log) for (const kp of secrets) assertNoSecrets(log.lines, kp);
    return true;
  });
}

function quiet(log = captureLog(), fetch?: typeof globalThis.fetch) {
  return { logger: createLogger({ write: log.write }), ...(fetch ? { fetch } : {}) };
}

describe("startRelay: a valid localnet setup starts and serves /info", () => {
  it("starts on 127.0.0.1 with the loaded key as fee payer", async () => {
    const s = await setup();
    try {
      const r = await serverMod.startRelay(s.env, quiet());
      try {
        const info = await http(r.port, "GET", "/info");
        assert.equal(info.status, 200, info.text);
        assert.equal(info.body.fee_payer, s.key.keypair.publicKey.toBase58());
        assert.equal(info.body.cluster, "localnet");
      } finally {
        await r.close();
      }
    } finally {
      await s.chain.stub.close();
    }
  });

  it("config.relay equal to the loaded key → starts", async () => {
    const kp = Keypair.generate();
    const s = await setup({ keypair: kp, configExtra: { relay: kp.publicKey.toBase58() } });
    try {
      const r = await serverMod.startRelay(s.env, quiet());
      await r.close();
    } finally {
      await s.chain.stub.close();
    }
  });
});

describe("cluster guard refuses before any key is read (exit 2)", () => {
  // RELAY_KEYPAIR points at a missing file: reading it first would refuse with "key" instead.
  const cases: [string, { genesis: string; url?: string; cluster?: string }][] = [
    ["mainnet genesis on 127.0.0.1", { genesis: GENESIS.mainnetBeta }],
    ["testnet genesis on 127.0.0.1", { genesis: GENESIS.testnet }],
    [
      "mainnet genesis on a non-local hostname",
      {
        genesis: GENESIS.mainnetBeta,
        url: `https://api.mainnet-beta.solana.com/${SECRET_PATH}?api-key=${SECRET_QUERY}`,
      },
    ],
    [
      "testnet genesis on a non-local hostname",
      { genesis: GENESIS.testnet, url: "https://api.testnet.solana.com" },
    ],
    [
      "unknown genesis on a non-local hostname",
      {
        genesis: "Unknown1111111111111111111111111111111111111",
        url: `https://rpc.example.test/${SECRET_PATH}?api-key=${SECRET_QUERY}`,
      },
    ],
    ["devnet genesis but config cluster localnet", { genesis: GENESIS.devnet }],
    [
      "localnet (unknown genesis on 127.0.0.1) but config cluster devnet",
      { genesis: "Unknown1111111111111111111111111111111111111", cluster: "devnet" },
    ],
  ];
  for (const [label, c] of cases) {
    it(label, async () => {
      const s = await setup({ genesis: c.genesis, cluster: c.cluster });
      const log = captureLog();
      try {
        const env = {
          ...s.env,
          RELAY_KEYPAIR: join(s.dir, "missing-key.json"),
          ...(c.url ? { RELAY_RPC_URL: c.url } : {}),
        };
        await refused(
          serverMod.startRelay(env, quiet(log, redirectingFetch(s.chain.stub.url))),
          "cluster_guard",
        );
        assert.deepEqual(
          s.chain.methods(),
          ["getGenesisHash"],
          "only the genesis call before refusing",
        );
        assert.equal(log.byMsg("cluster_guard_refused").length, 1);
        assertNoSecrets(log.lines);
      } finally {
        await s.chain.stub.close();
      }
    });
  }

  it("RELAY_RPC_URL empty (= unset, ruling 13) with RPC_URL set → cluster_guard, RPC_URL never called", async () => {
    const s = await setup();
    try {
      const env = {
        ...s.env,
        RELAY_RPC_URL: "",
        RPC_URL: s.chain.stub.url,
        RELAY_KEYPAIR: join(s.dir, "missing.json"),
      };
      await refused(serverMod.startRelay(env, quiet()), "cluster_guard");
      assert.deepEqual(s.chain.methods(), []);
    } finally {
      await s.chain.stub.close();
    }
  });

  it("RELAY_RPC_URL unset → cluster_guard (RPC_URL is not used)", async () => {
    const s = await setup();
    try {
      const env = {
        ...s.env,
        RELAY_RPC_URL: undefined,
        RPC_URL: s.chain.stub.url,
        RELAY_KEYPAIR: join(s.dir, "missing.json"),
      };
      await refused(serverMod.startRelay(env, quiet()), "cluster_guard");
      assert.deepEqual(s.chain.methods(), []);
    } finally {
      await s.chain.stub.close();
    }
  });

  it("RPC down → cluster_guard", async () => {
    const s = await setup();
    try {
      s.chain.fail.set("getGenesisHash", "http");
      await refused(
        serverMod.startRelay({ ...s.env, RELAY_KEYPAIR: join(s.dir, "missing.json") }, quiet()),
        "cluster_guard",
      );
    } finally {
      await s.chain.stub.close();
    }
  });

  it("devnet genesis on a non-local hostname with a devnet config passes the guard (then the missing key refuses)", async () => {
    const s = await setup({ genesis: GENESIS.devnet, cluster: "devnet" });
    try {
      const env = {
        ...s.env,
        RELAY_RPC_URL: "https://api.devnet.solana.com",
        RELAY_KEYPAIR: join(s.dir, "missing.json"),
      };
      await refused(
        serverMod.startRelay(env, quiet(captureLog(), redirectingFetch(s.chain.stub.url))),
        "key",
      );
    } finally {
      await s.chain.stub.close();
    }
  });

  it("RELAY_MAX_SLIPPAGE_BPS 501 → env (exit 2), before any RPC call (ruling 28: ≤ 500)", async () => {
    const s = await setup();
    try {
      await refused(
        serverMod.startRelay({ ...s.env, RELAY_MAX_SLIPPAGE_BPS: "501" }, quiet()),
        "env",
      );
      assert.deepEqual(s.chain.methods(), []);
    } finally {
      await s.chain.stub.close();
    }
  });

  it("RELAY_HOST 0.0.0.0 → env, before any RPC call", async () => {
    const s = await setup();
    try {
      await refused(serverMod.startRelay({ ...s.env, RELAY_HOST: "0.0.0.0" }, quiet()), "env");
      assert.deepEqual(s.chain.methods(), []);
    } finally {
      await s.chain.stub.close();
    }
  });
});

describe("key rules (§1, §5, R6): refuse with code key, never leaking the key", () => {
  const roles: [string, Keypair][] = [
    ["admin", ADMIN],
    ["powusdMintAuthority", MINT_AUTHORITY],
    ["faucetWallet", FAUCET_WALLET],
    ["keeper", KEEPER],
    ["oracle signer 1", ORACLE1],
    ["oracle signer 2", ORACLE2],
  ];
  for (const [name, kp] of roles) {
    it(`relay key = ${name} → key`, async () => {
      const s = await setup({ keypair: kp });
      const log = captureLog();
      try {
        await refused(serverMod.startRelay(s.env, quiet(log)), "key", log, [kp]);
        assert.equal(
          s.chain.count("getMultipleAccounts") + s.chain.count("getAccountInfo"),
          0,
          "no chain reads after a key refusal",
        );
      } finally {
        await s.chain.stub.close();
      }
    });
  }

  it("config.relay present and different from the loaded key → key", async () => {
    const kp = Keypair.generate();
    const s = await setup({
      keypair: kp,
      configExtra: { relay: Keypair.generate().publicKey.toBase58() },
    });
    const log = captureLog();
    try {
      await refused(serverMod.startRelay(s.env, quiet(log)), "key", log, [kp]);
    } finally {
      await s.chain.stub.close();
    }
  });

  it("key file group/world readable (0644) → key", async () => {
    const s = await setup();
    try {
      const k = writeKeypair(s.dir, "loose", Keypair.generate(), 0o644);
      await refused(
        serverMod.startRelay({ ...s.env, RELAY_KEYPAIR: k.path }, quiet()),
        "key",
        undefined,
        [k.keypair],
      );
    } finally {
      await s.chain.stub.close();
    }
  });

  it("key file missing → key", async () => {
    const s = await setup();
    try {
      await refused(
        serverMod.startRelay({ ...s.env, RELAY_KEYPAIR: join(s.dir, "nope.json") }, quiet()),
        "key",
      );
    } finally {
      await s.chain.stub.close();
    }
  });

  it("malformed key file → key (message does not echo the file content)", async () => {
    const s = await setup();
    try {
      const kp = Keypair.generate();
      const p = join(s.dir, "bad.json");
      writeFileSync(p, JSON.stringify(Array.from(kp.secretKey).slice(0, 63)), { mode: 0o600 });
      await refused(
        serverMod.startRelay({ ...s.env, RELAY_KEYPAIR: p }, quiet()),
        "key",
        undefined,
        [kp],
      );
    } finally {
      await s.chain.stub.close();
    }
  });
});

describe("IDL and program checks after the key", () => {
  it("IDL address ≠ programId → idl", async () => {
    const s = await setup();
    try {
      const idl = JSON.parse(readFileSync(IDL_PATH, "utf8")) as { address: string };
      idl.address = Keypair.generate().publicKey.toBase58();
      const p = join(s.dir, "idl.json");
      writeFileSync(p, JSON.stringify(idl));
      await refused(serverMod.startRelay({ ...s.env, POW_IDL: p }, quiet()), "idl");
    } finally {
      await s.chain.stub.close();
    }
  });

  it("no executable account at programId → program", async () => {
    const s = await setup();
    try {
      s.chain.accounts.delete(PROGRAM_ID.toBase58());
      await refused(serverMod.startRelay(s.env, quiet()), "program");
    } finally {
      await s.chain.stub.close();
    }
  });
});

describe("ruling 20: IDL discriminators checked at start (exit 2, code idl)", () => {
  type IdlIx = { name: string; discriminator: number[] };
  async function withIdl(mutate: (ixs: IdlIx[]) => void): Promise<void> {
    const s = await setup();
    try {
      const idl = JSON.parse(readFileSync(IDL_PATH, "utf8")) as { instructions: IdlIx[] };
      mutate(idl.instructions);
      const p = join(s.dir, "idl-mutated.json");
      writeFileSync(p, JSON.stringify(idl));
      await refused(serverMod.startRelay({ ...s.env, POW_IDL: p }, quiet()), "idl");
    } finally {
      await s.chain.stub.close();
    }
  }
  const find = (ixs: IdlIx[], name: string) => {
    const x = ixs.find((i) => i.name === name);
    if (!x) throw new Error(`no ${name} in the IDL`);
    return x;
  };
  it("buy's discriminator ≠ sha256('global:buy')[0..8] → idl", async () => {
    await withIdl((ixs) => {
      const b = find(ixs, "buy");
      b.discriminator = b.discriminator.map((v, i) => (i === 0 ? v ^ 0xff : v));
    });
  });
  it("redeem's discriminator ≠ sha256('global:redeem')[0..8] → idl", async () => {
    await withIdl((ixs) => {
      const b = find(ixs, "redeem");
      b.discriminator = [1, 2, 3, 4, 5, 6, 7, 8];
    });
  });
  it("two allowed instructions share a discriminator (sell := buy) → idl", async () => {
    await withIdl((ixs) => {
      find(ixs, "sell").discriminator = [...find(ixs, "buy").discriminator];
    });
  });
  it("a non-allowed instruction duplicates an allowed one's discriminator (finalize := buy) → idl", async () => {
    await withIdl((ixs) => {
      find(ixs, "finalize").discriminator = [...find(ixs, "buy").discriminator];
    });
  });
});

describe("ruling 21: https unless loopback; redacted start and crash logs", () => {
  it("http: on a non-loopback host → refused (exit 2) before any RPC call", async () => {
    const s = await setup({ genesis: GENESIS.devnet, cluster: "devnet" });
    try {
      const env = {
        ...s.env,
        RELAY_RPC_URL: "http://rpc.example.test/",
        RELAY_KEYPAIR: join(s.dir, "missing.json"),
      };
      await assert.rejects(
        serverMod.startRelay(env, quiet(captureLog(), redirectingFetch(s.chain.stub.url))),
        (e: unknown) => {
          assert.ok(e instanceof RefusalError, `expected a RefusalError, got ${String(e)}`);
          assert.equal(e.exitCode, 2);
          return true;
        },
      );
      assert.deepEqual(s.chain.methods(), []);
    } finally {
      await s.chain.stub.close();
    }
  });

  it("a crash after the guard (RPC errors echoing the URL) logs and throws nothing of the URL's secret parts", async () => {
    const secrets = ["uSeRnAmE7", "pAsSwOrD7", "mykey123abc", "secretpath9", "SECRETQ9"];
    const url =
      "https://uSeRnAmE7:pAsSwOrD7@mykey123abc.rpc-provider.example/secretpath9?api-key=SECRETQ9";
    const s = await setup({ genesis: GENESIS.devnet, cluster: "devnet" });
    const log = captureLog();
    try {
      s.chain.errorEcho = url;
      for (const m of ["getAccountInfo", "getMultipleAccounts", "getBalance"])
        s.chain.fail.set(m, "rpc");
      let thrown = "";
      try {
        const r = await serverMod.startRelay(
          { ...s.env, RELAY_RPC_URL: url },
          quiet(log, redirectingFetch(s.chain.stub.url)),
        );
        await r.close();
        assert.fail("start should not succeed with the program check failing");
      } catch (e) {
        thrown = `${String(e)}\n${(e as Error).stack ?? ""}`;
      }
      assert.ok(s.chain.methods().includes("getGenesisHash"), "precondition: the guard ran");
      for (const t of [thrown, ...log.lines])
        for (const x of secrets) assert.ok(!t.includes(x), `"${x}" leaked in: ${t.slice(0, 300)}`);
    } finally {
      await s.chain.stub.close();
    }
  });
});

describe("main.ts exit codes", () => {
  function runMain(
    env: Record<string, string | undefined>,
  ): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MAIN], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.on("error", reject);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, out });
      });
    });
  }

  it("mainnet genesis on 127.0.0.1 → exit 2, key never read", async () => {
    const s = await setup({ genesis: GENESIS.mainnetBeta });
    try {
      const r = await runMain({
        ...s.env,
        RELAY_RPC_URL: `${s.chain.stub.url}/${SECRET_PATH}?api-key=${SECRET_QUERY}`,
        RELAY_KEYPAIR: join(s.dir, "missing.json"),
      });
      assert.equal(r.code, 2, r.out);
      assert.ok(r.out.includes("cluster_guard_refused"), r.out);
      assertNoSecrets([r.out]);
    } finally {
      await s.chain.stub.close();
    }
  });

  it("testnet genesis on 127.0.0.1 → exit 2", async () => {
    const s = await setup({ genesis: GENESIS.testnet });
    try {
      const r = await runMain({ ...s.env, RELAY_KEYPAIR: join(s.dir, "missing.json") });
      assert.equal(r.code, 2, r.out);
    } finally {
      await s.chain.stub.close();
    }
  });

  it("unknown genesis on a non-localhost address (127.0.0.2) → exit 2", async () => {
    const srv = createServer((req, res) => {
      let b = "";
      req.on("data", (d: Buffer) => (b += d.toString()));
      req.on("end", () => {
        const id = (JSON.parse(b) as { id?: unknown }).id ?? 1;
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: "Unknown1111111111111111111111111111111111111",
          }),
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.2", r));
    const port = (srv.address() as AddressInfo).port;
    const s = await setup();
    try {
      const r = await runMain({
        ...s.env,
        RELAY_RPC_URL: `http://127.0.0.2:${port}/${SECRET_PATH}?api-key=${SECRET_QUERY}`,
        RELAY_KEYPAIR: join(s.dir, "missing.json"),
      });
      assert.equal(r.code, 2, r.out);
      assertNoSecrets([r.out]);
    } finally {
      srv.close();
      await s.chain.stub.close();
    }
  });

  it("relay key = admin → exit 2 and the output never contains the key", async () => {
    const s = await setup({ keypair: ADMIN });
    try {
      const r = await runMain(s.env);
      assert.equal(r.code, 2, r.out);
      assertNoSecrets([r.out], ADMIN);
    } finally {
      await s.chain.stub.close();
    }
  });
});
