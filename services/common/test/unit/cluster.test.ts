// docs/services.md §1.1 cluster guard and §7(c) "Guard" scenarios.
//
// Two layers are tested:
// 1. `detectCluster(hostname, genesis)`: the pure decision (rules 3–5).
// 2. `assertAllowedCluster(...)`: the whole guard against a real stub JSON-RPC server on
//    127.0.0.1. For a non-local hostname (e.g. rpc.example.test) the guard is given an injected
//    `fetch` that delivers the request to the same stub, so the URL's hostname is non-local while
//    no DNS or outside network is ever used.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import {
  assertAllowedCluster,
  detectCluster,
  GENESIS_HASHES,
  GENESIS_TIMEOUT_MS,
} from "../../src/cluster.ts";
import { RefusalError } from "../../src/refusal.ts";
import { createLogger } from "../../src/log.ts";
import { GENESIS } from "../helpers/env.ts";
import { captureLog } from "../helpers/misc.ts";
import {
  genesisOnly,
  HANG,
  HttpFailure,
  RpcFailure,
  redirectingFetch,
  startStubRpc,
  type StubRpc,
} from "../helpers/rpc-stub.ts";

const UNKNOWN = "CXjLQVEQBy4NJJAqf3Q4ic8LG2BtuPBciT6btbeGGjQZ"; // a local test-validator genesis

const stubs: StubRpc[] = [];
after(async () => {
  for (const s of stubs) await s.close();
});

async function stub(result: unknown): Promise<StubRpc> {
  const s = await startStubRpc(genesisOnly(result));
  stubs.push(s);
  return s;
}

async function refused(p: Promise<unknown>): Promise<void> {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
    assert.equal(e.code, "cluster_guard");
    assert.equal(e.exitCode, 2);
    return true;
  });
}

describe("genesis constants", () => {
  it("match docs/services.md §1.1 and scripts/devnet/lib.sh", () => {
    assert.equal(GENESIS_HASHES.devnet, GENESIS.devnet);
    assert.equal(GENESIS_HASHES.testnet, GENESIS.testnet);
    assert.equal(GENESIS_HASHES.mainnetBeta, GENESIS.mainnetBeta);
  });

  it("getGenesisHash timeout is 10 s", () => {
    assert.equal(GENESIS_TIMEOUT_MS, 10_000);
  });
});

describe("detectCluster (pure rules 3–5)", () => {
  const cases: [string, string, "devnet" | "localnet" | null][] = [
    ["api.devnet.solana.com", GENESIS.devnet, "devnet"],
    ["127.0.0.1", GENESIS.devnet, "devnet"],
    ["localhost", GENESIS.devnet, "devnet"],
    ["127.0.0.1", UNKNOWN, "localnet"],
    ["localhost", UNKNOWN, "localnet"],
    ["rpc.example.test", UNKNOWN, null],
    ["127.0.0.2", UNKNOWN, null],
    ["[::1]", UNKNOWN, null],
    ["::1", UNKNOWN, null],
    ["0.0.0.0", UNKNOWN, null],
    ["localhost.example.test", UNKNOWN, null],
    ["127.0.0.1.nip.io", UNKNOWN, null],
    ["127.0.0.1", GENESIS.testnet, null],
    ["localhost", GENESIS.testnet, null],
    ["rpc.example.test", GENESIS.testnet, null],
    ["127.0.0.1", GENESIS.mainnetBeta, null],
    ["localhost", GENESIS.mainnetBeta, null],
    ["rpc.example.test", GENESIS.mainnetBeta, null],
  ];
  for (const [host, genesis, expected] of cases) {
    it(`${host} + ${genesis.slice(0, 6)}… → ${String(expected)}`, () => {
      assert.equal(detectCluster(host, genesis), expected);
    });
  }
});

describe("assertAllowedCluster against a stub RPC", () => {
  const matrix: {
    name: string;
    genesis: string;
    host: "127.0.0.1" | "localhost" | "rpc.example.test";
    config: string;
    expect: "devnet" | "localnet" | "refuse";
  }[] = [
    {
      name: "devnet on 127.0.0.1",
      genesis: GENESIS.devnet,
      host: "127.0.0.1",
      config: "devnet",
      expect: "devnet",
    },
    {
      name: "devnet on a non-local host",
      genesis: GENESIS.devnet,
      host: "rpc.example.test",
      config: "devnet",
      expect: "devnet",
    },
    {
      name: "unknown genesis on 127.0.0.1",
      genesis: UNKNOWN,
      host: "127.0.0.1",
      config: "localnet",
      expect: "localnet",
    },
    {
      name: "unknown genesis on localhost",
      genesis: UNKNOWN,
      host: "localhost",
      config: "localnet",
      expect: "localnet",
    },
    {
      name: "unknown genesis on a non-local host",
      genesis: UNKNOWN,
      host: "rpc.example.test",
      config: "localnet",
      expect: "refuse",
    },
    {
      name: "testnet on 127.0.0.1",
      genesis: GENESIS.testnet,
      host: "127.0.0.1",
      config: "localnet",
      expect: "refuse",
    },
    {
      name: "testnet on a non-local host",
      genesis: GENESIS.testnet,
      host: "rpc.example.test",
      config: "devnet",
      expect: "refuse",
    },
    {
      name: "main cluster on 127.0.0.1 (config localnet)",
      genesis: GENESIS.mainnetBeta,
      host: "127.0.0.1",
      config: "localnet",
      expect: "refuse",
    },
    {
      name: "main cluster on 127.0.0.1 (config devnet)",
      genesis: GENESIS.mainnetBeta,
      host: "127.0.0.1",
      config: "devnet",
      expect: "refuse",
    },
    {
      name: "main cluster on a non-local host",
      genesis: GENESIS.mainnetBeta,
      host: "rpc.example.test",
      config: "devnet",
      expect: "refuse",
    },
    {
      name: "config cluster mismatch: devnet genesis, localnet config",
      genesis: GENESIS.devnet,
      host: "127.0.0.1",
      config: "localnet",
      expect: "refuse",
    },
    {
      name: "config cluster mismatch: local genesis, devnet config",
      genesis: UNKNOWN,
      host: "127.0.0.1",
      config: "devnet",
      expect: "refuse",
    },
  ];

  for (const c of matrix) {
    it(`${c.name} → ${c.expect}`, async () => {
      const s = await stub(c.genesis);
      const rpcUrl = `http://${c.host}:${s.port}/`;
      const opts = {
        rpcUrl,
        configCluster: c.config,
        fetch: c.host === "rpc.example.test" ? redirectingFetch(s.url) : undefined,
        logger: createLogger({ write: () => undefined }),
      };
      if (c.expect === "refuse") await refused(assertAllowedCluster(opts));
      else assert.equal(await assertAllowedCluster(opts), c.expect);
      assert.equal(
        s.calls.filter((x) => x.method === "getGenesisHash").length,
        1,
        "exactly one call, no retry",
      );
    });
  }

  for (const rpcUrl of [
    undefined,
    "",
    "not a url",
    "ws://127.0.0.1:8900",
    "file:///etc/passwd",
    "ftp://127.0.0.1/",
  ]) {
    it(`refuses RPC_URL ${JSON.stringify(rpcUrl)} (must be http/https)`, async () => {
      await refused(
        assertAllowedCluster({
          rpcUrl,
          configCluster: "localnet",
          logger: createLogger({ write: () => undefined }),
        }),
      );
    });
  }

  it("refuses when the RPC is down (connection refused)", async () => {
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    await new Promise<void>((r) =>
      srv.close(() => {
        r();
      }),
    );
    await refused(
      assertAllowedCluster({
        rpcUrl: `http://127.0.0.1:${port}`,
        configCluster: "localnet",
        logger: createLogger({ write: () => undefined }),
      }),
    );
  });

  it("refuses on timeout (no retry)", async () => {
    const s = await startStubRpc(() => HANG);
    stubs.push(s);
    const t = Date.now();
    await refused(
      assertAllowedCluster({
        rpcUrl: s.url,
        configCluster: "localnet",
        timeoutMs: 300,
        logger: createLogger({ write: () => undefined }),
      }),
    );
    assert.ok(Date.now() - t < 5_000, "timeout honoured");
    assert.equal(s.calls.length, 1);
  });

  for (const [name, result] of [
    ["a number", 42],
    ["null", null],
    ["an object", { hash: GENESIS.devnet }],
  ] as const) {
    it(`refuses a non-string genesis result (${name})`, async () => {
      const s = await stub(result);
      await refused(
        assertAllowedCluster({
          rpcUrl: s.url,
          configCluster: "localnet",
          logger: createLogger({ write: () => undefined }),
        }),
      );
    });
  }

  it("refuses a JSON-RPC error", async () => {
    const s = await startStubRpc(() => new RpcFailure(-32000, "boom"));
    stubs.push(s);
    await refused(
      assertAllowedCluster({
        rpcUrl: s.url,
        configCluster: "localnet",
        logger: createLogger({ write: () => undefined }),
      }),
    );
  });

  it("refuses an HTTP 500", async () => {
    const s = await startStubRpc(() => new HttpFailure(500));
    stubs.push(s);
    await refused(
      assertAllowedCluster({
        rpcUrl: s.url,
        configCluster: "localnet",
        logger: createLogger({ write: () => undefined }),
      }),
    );
  });

  it("refusal logs exactly one cluster_guard_refused line with hostname and genesis only", async () => {
    const s = await stub(GENESIS.mainnetBeta);
    const log = captureLog();
    const secretPath = "/v1/SECRET-PATH-TOKEN";
    const rpcUrl = `http://127.0.0.1:${s.port}${secretPath}?api-key=SECRET-QUERY-KEY`;
    await refused(
      assertAllowedCluster({
        rpcUrl,
        configCluster: "localnet",
        logger: createLogger({ write: log.write }),
      }),
    );
    const lines = log.byMsg("cluster_guard_refused");
    assert.equal(lines.length, 1);
    const line = lines[0]!;
    assert.equal(line.hostname, "127.0.0.1");
    assert.equal(line.genesis, GENESIS.mainnetBeta);
    assert.equal(typeof line.reason, "string");
    const all = log.lines.join("\n");
    assert.ok(!all.includes("SECRET-PATH-TOKEN"), "RPC path never logged");
    assert.ok(!all.includes("SECRET-QUERY-KEY"), "RPC query never logged");
    // The path and query still reach the RPC (they may carry the API key).
    assert.equal(s.calls[0]?.path, `${secretPath}?api-key=SECRET-QUERY-KEY`);
  });

  it("the refusal error message itself never contains the RPC path or query", async () => {
    const s = await stub(GENESIS.testnet);
    try {
      await assertAllowedCluster({
        rpcUrl: `http://127.0.0.1:${s.port}/k/TOPSECRET?x=ALSOSECRET`,
        configCluster: "localnet",
        logger: createLogger({ write: () => undefined }),
      });
      assert.fail("should refuse");
    } catch (e) {
      assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
      const text = e.message;
      assert.ok(!text.includes("TOPSECRET") && !text.includes("ALSOSECRET"));
    }
  });
});
