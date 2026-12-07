// oracle/src/admin/open-manual.ts (docs/oracle.md §19.5 guardrails and build rulings): the read-only scan the
// installer runs before every cutover step. Exit 0: no market on a manual source is Created/Trading/Proposed/Disputed;
// exit 1: some are (listed); exit 2: any error. A market whose source id is unknown to sources.yaml counts as OPEN;
// a failed chain read REFUSES (exit 2), never "none open". It sends no transaction.
//
// Run as a real process against an in-test JSON-RPC server (127.0.0.1, ephemeral port) that serves Market accounts
// encoded with the real IDL; the real config/devnet.json, sources.yaml and lock. No network, no keys.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { autoDoc, hybridDoc, lockOf } from "../../helpers/auto-sources.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const TOOL = join(REPO_ROOT, "oracle/src/admin/open-manual.ts");
const IDL_PATH = join(REPO_ROOT, "target/idl/pow_markets.json");
const ARGS = [
  "--config",
  join(REPO_ROOT, "config/devnet.json"),
  "--sources",
  join(REPO_ROOT, "oracle/sources.yaml"),
  "--lock",
  join(REPO_ROOT, "oracle/sources.lock.json"),
  "--idl",
  IDL_PATH,
];
/** A source id that sources.yaml lists with `settlement: manual` (checked below). */
const MANUAL_ID = 100;
const UNKNOWN_ID = 65000;

const req = createRequire(join(REPO_ROOT, "services/common/package.json"));
const anchor = req("@anchor-lang/core") as {
  BorshCoder: new (idl: unknown) => {
    accounts: { encode(n: string, v: unknown): Promise<Buffer> };
  };
  BN: new (n: number | string) => unknown;
};
const web3 = req("@solana/web3.js") as {
  PublicKey: { default: unknown };
  Keypair: { generate(): { publicKey: { toBase58(): string } } };
};
interface IdlType {
  name: string;
  type: { kind: string; fields?: { name: string; type: unknown }[]; variants?: { name: string }[] };
}
const idl = JSON.parse(readFileSync(IDL_PATH, "utf8")) as { address: string; types: IdlType[] };
const types = new Map(idl.types.map((t) => [t.name, t]));
function dflt(t: unknown): unknown {
  if (typeof t === "string") {
    if (["u64", "i64", "u128", "i128"].includes(t)) return new anchor.BN(0);
    if (t === "string") return "Alta";
    if (t === "bool") return false;
    if (t === "pubkey") return web3.PublicKey.default;
    return 0;
  }
  const o = t as {
    array?: [unknown, number];
    option?: unknown;
    vec?: unknown;
    defined?: { name: string };
  };
  if (o.array) return Array.from({ length: o.array[1] }, () => 0);
  if (o.option !== undefined) return null;
  if (o.vec !== undefined) return [];
  if (o.defined) {
    const d = types.get(o.defined.name)!;
    if (d.type.kind === "enum") return { [d.type.variants![0]!.name]: {} };
    return Object.fromEntries(d.type.fields!.map((f) => [f.name, dflt(f.type)]));
  }
  throw new Error(`unknown IDL type ${JSON.stringify(t)}`);
}
async function marketAccount(id: number, status: string, sourceId: number): Promise<Buffer> {
  const m = Object.fromEntries(
    types.get("Market")!.type.fields!.map((f) => [f.name, dflt(f.type)]),
  );
  m["market_id"] = new anchor.BN(id);
  m["source_id"] = sourceId;
  m["status"] = { [status]: {} };
  return new anchor.BorshCoder(idl).accounts.encode("Market", m);
}

// ---------------------------------------------------------------- fake RPC

interface Rpc {
  url: string;
  methods: string[];
  /** Accounts served to getProgramAccounts; "fail" answers HTTP 500. */
  accounts: Buffer[] | "fail";
  server: Server;
}
async function startRpc(): Promise<Rpc> {
  const rpc: Rpc = { url: "", methods: [], accounts: [], server: undefined as unknown as Server };
  rpc.server = createServer((rq, rs) => {
    let body = "";
    rq.on("data", (c: Buffer) => (body += c.toString("utf8")));
    rq.on("end", () => {
      const msgs = JSON.parse(body) as
        { id: unknown; method: string } | { id: unknown; method: string }[];
      const one = (m: { id: unknown; method: string }) => {
        rpc.methods.push(m.method);
        if (m.method === "getProgramAccounts") {
          if (rpc.accounts === "fail") return null;
          return {
            jsonrpc: "2.0",
            id: m.id,
            result: rpc.accounts.map((d) => ({
              pubkey: web3.Keypair.generate().publicKey.toBase58(),
              account: {
                data: [d.toString("base64"), "base64"],
                executable: false,
                lamports: 3_000_000,
                owner: idl.address,
                rentEpoch: 0,
                space: d.length,
              },
            })),
          };
        }
        if (m.method === "getGenesisHash")
          return {
            jsonrpc: "2.0",
            id: m.id,
            result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
          };
        return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } };
      };
      const out = Array.isArray(msgs) ? msgs.map(one) : one(msgs);
      if (out === null || (Array.isArray(out) && out.includes(null))) {
        rs.writeHead(500).end("internal error");
        return;
      }
      rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  await new Promise<void>((res) => rpc.server.listen(0, "127.0.0.1", res));
  const addr = rpc.server.address() as { port: number };
  rpc.url = `http://127.0.0.1:${String(addr.port)}`;
  return rpc;
}
function runTool(
  env: Record<string, string | undefined>,
  args: string[] = ARGS,
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((res, rej) => {
    const e: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/",
    };
    for (const [k, v] of Object.entries(env)) if (v !== undefined) e[k] = v;
    const p = spawn(process.execPath, [TOOL, ...args], {
      env: e,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    p.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    const t = setTimeout(() => p.kill("SIGKILL"), 60_000);
    p.on("error", rej);
    p.on("close", (code) => {
      clearTimeout(t);
      res({ code, out, err });
    });
  });
}

describe("open-manual", () => {
  let rpc: Rpc;
  before(async () => {
    rpc = await startRpc();
  });
  after(() => {
    rpc.server.close();
  });
  const scan = async (accounts: Buffer[] | "fail") => {
    rpc.accounts = accounts;
    rpc.methods = [];
    return runTool({ RPC_URL: rpc.url });
  };

  it(`(fixture check) source ${String(MANUAL_ID)} is manual and ${String(UNKNOWN_ID)} is not in sources.yaml`, () => {
    const y = readFileSync(join(REPO_ROOT, "oracle/sources.yaml"), "utf8");
    assert.match(
      y,
      new RegExp(`- id: ${String(MANUAL_ID)}\\n(?:(?!  - id:)[\\s\\S])*?settlement: manual`),
    );
    assert.doesNotMatch(y, new RegExp(`- id: ${String(UNKNOWN_ID)}\\b`));
  });

  it("no markets: exit 0", async () => {
    const r = await scan([]);
    assert.equal(r.code, 0, r.err);
  });

  for (const s of ["Created", "Trading", "Proposed", "Disputed"]) {
    it(`a market on a manual source that is ${s}: exit 1 and it is listed`, async () => {
      const r = await scan([await marketAccount(41, s, MANUAL_ID)]);
      assert.equal(r.code, 1, r.err);
      assert.match(r.out, /\b41\b/);
      assert.match(r.out, new RegExp(s));
    });
  }

  it("a Finalized market on a manual source: exit 0", async () => {
    const r = await scan([await marketAccount(42, "Finalized", MANUAL_ID)]);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
  });

  it("a Trading market whose source id is unknown to sources.yaml counts as OPEN (exit 1)", async () => {
    const r = await scan([await marketAccount(43, "Trading", UNKNOWN_ID)]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.out, /\b43\b/);
  });

  it("a Finalized market on an unknown source: exit 0", async () => {
    const r = await scan([await marketAccount(44, "Finalized", UNKNOWN_ID)]);
    assert.equal(r.code, 0, r.err);
  });

  // docs/oracle.md §20.15: hybrid (auto + hand_fallback) and pure-auto markets are not hand markets: they never
  // block switch-keeper or retire-hand-keys. The real sources.yaml with 410 made hybrid and 411 made pure auto.
  it("§20.15: Trading markets on a hybrid source (410) and a pure-auto source (411) do not count: exit 0", async () => {
    const d = makeTmpDir("open-manual-hybrid");
    const real = parseYaml(readFileSync(join(REPO_ROOT, "oracle/sources.yaml"), "utf8")) as {
      sources: Record<string, unknown>[];
    };
    const doc = autoDoc(hybridDoc(real, [410]), [411]);
    writeFileSync(join(d, "sources.yaml"), toYaml(doc));
    writeFileSync(join(d, "sources.lock.json"), JSON.stringify(lockOf(doc)));
    const args = [...ARGS];
    args[args.indexOf("--sources") + 1] = join(d, "sources.yaml");
    args[args.indexOf("--lock") + 1] = join(d, "sources.lock.json");
    rpc.accounts = [
      await marketAccount(61, "Trading", 410),
      await marketAccount(62, "Proposed", 411),
    ];
    const r = await runTool({ RPC_URL: rpc.url }, args);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    // control: with the same file a manual market still counts
    rpc.accounts = [
      await marketAccount(63, "Trading", MANUAL_ID),
      await marketAccount(61, "Trading", 410),
    ];
    const r2 = await runTool({ RPC_URL: rpc.url }, args);
    assert.equal(r2.code, 1, `${r2.out}${r2.err}`);
    assert.match(r2.out, /\b63\b/);
    assert.doesNotMatch(r2.out, /\b61\b/);
  });

  it("several markets: every open one is listed, the closed one is not", async () => {
    const r = await scan([
      await marketAccount(51, "Trading", MANUAL_ID),
      await marketAccount(52, "Finalized", MANUAL_ID),
      await marketAccount(53, "Disputed", UNKNOWN_ID),
    ]);
    assert.equal(r.code, 1);
    assert.match(r.out, /\b51\b/);
    assert.match(r.out, /\b53\b/);
    assert.doesNotMatch(r.out, /\b52\b/);
  });

  it("audit: an account with the Market discriminator that does not decode: exit 2 (refuse), even next to valid ones", async () => {
    const disc = Buffer.from(
      (
        JSON.parse(readFileSync(IDL_PATH, "utf8")) as {
          accounts: { name: string; discriminator: number[] }[];
        }
      ).accounts.find((a) => a.name === "Market")!.discriminator,
    );
    const garbage = Buffer.concat([disc, Buffer.from([1, 2, 3])]); // truncated: cannot be a Market
    const r = await scan([await marketAccount(71, "Finalized", MANUAL_ID), garbage]);
    assert.equal(r.code, 2, `${r.out}${r.err}`);
  });

  it("the chain read fails (HTTP 500): exit 2, never 0", async () => {
    const r = await scan("fail");
    assert.equal(r.code, 2, `${r.out}${r.err}`);
  });

  it("the RPC is unreachable: exit 2", async () => {
    const r = await runTool({ RPC_URL: "http://127.0.0.1:9" });
    assert.equal(r.code, 2, `${r.out}${r.err}`);
  });

  it("RPC_URL unset: exit 2", async () => {
    const r = await runTool({ RPC_URL: undefined });
    assert.equal(r.code, 2);
  });

  it("read-only: only reads are sent (no sendTransaction, no airdrop)", async () => {
    await scan([await marketAccount(61, "Trading", MANUAL_ID)]);
    assert.ok(rpc.methods.includes("getProgramAccounts"), rpc.methods.join(","));
    for (const m of rpc.methods)
      assert.doesNotMatch(m, /^(send|simulate|requestAirdrop)/, `open-manual sent ${m}`);
  });
});
