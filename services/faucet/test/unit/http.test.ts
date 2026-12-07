// docs/services.md §3.1/§3.2 checks 1–3 (route, method, body; per-IP rate limit; wallet
// validity), the error body shape and CORS. None of these need the RPC: the connection points at
// a closed port, so any RPC use before check 4 would show up as a failure here.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { createServer } from "../../src/server.ts";
import { loadConfig } from "../../../common/src/config.ts";
import { createLogger } from "../../../common/src/log.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeConfigFile } from "../../../common/test/helpers/misc.ts";
import { pdas } from "../../../common/test/helpers/program.ts";
import { claim, claimFrom, health, http, TestClock } from "../helpers/client.ts";

const DEAD_RPC = "http://127.0.0.1:1";

const dir = makeTmpDir("faucet-http");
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

let counter = 0;
async function start(
  opts: { trustProxy?: boolean; allowedOrigin?: string; clock?: TestClock } = {},
) {
  const dbPath = join(dir, `faucet-${counter++}.sqlite`);
  const server = createServer({
    connection: new Connection(DEAD_RPC, "confirmed"),
    cluster: "localnet",
    config: loadConfig(configPath),
    mintAuthority,
    faucetWallet,
    dbPath,
    now: (opts.clock ?? new TestClock()).now,
    trustProxy: opts.trustProxy ?? false,
    allowedOrigin: opts.allowedOrigin,
    logger: createLogger({ write: () => undefined }),
    confirmTimeoutMs: 2_000,
    sweepIntervalMs: 0,
  });
  const port = await server.listen(0);
  return { server, port, dbPath };
}

function assertError(
  r: { status: number; body: Record<string, unknown> },
  status: number,
  code: string,
): void {
  assert.equal(r.status, status, JSON.stringify(r.body));
  assert.equal(r.body.error, code);
  assert.equal(typeof r.body.message, "string");
  assert.ok((r.body.message as string).length > 0);
}

describe("check 1: route, method, JSON body", () => {
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => {
    s = await start();
  });
  after(async () => {
    await s.server.close();
  });

  it("unknown route → 404", async () => {
    assert.equal((await http(s.port, "GET", "/nope")).status, 404);
    assert.equal(
      (await http(s.port, "POST", "/faucet/extra", "{}", { "content-type": "application/json" }))
        .status,
      404,
    );
  });

  it("wrong method on /faucet → 405", async () => {
    assert.equal((await http(s.port, "GET", "/faucet")).status, 405);
    assert.equal(
      (await http(s.port, "PUT", "/faucet", "{}", { "content-type": "application/json" })).status,
      405,
    );
  });

  for (const [label, body, ctype] of [
    ["invalid JSON", "{wallet:", "application/json"],
    ["missing wallet", "{}", "application/json"],
    ["wallet is a number", '{"wallet":5}', "application/json"],
    ["wallet is null", '{"wallet":null}', "application/json"],
    ["body is an array", '["x"]', "application/json"],
    ["wrong content type", `{"wallet":"${Keypair.generate().publicKey.toBase58()}"}`, "text/plain"],
    [
      "body over 1 KB",
      JSON.stringify({ wallet: Keypair.generate().publicKey.toBase58(), pad: "x".repeat(1100) }),
      "application/json",
    ],
  ] as const) {
    it(`${label} → 400 bad_request`, async () => {
      assertError(
        await http(s.port, "POST", "/faucet", body, { "content-type": ctype }),
        400,
        "bad_request",
      );
    });
  }
});

describe("check 3: wallet validity → 400 invalid_wallet (no RPC, no DB row)", () => {
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => {
    s = await start();
  });
  after(async () => {
    await s.server.close();
  });

  const off = pdas.market(1n)[0];
  assert.equal(PublicKey.isOnCurve(off.toBytes()), false);
  for (const [label, wallet] of [
    ["bad base58 (0, O, I, l)", "0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl"],
    ["empty string", ""],
    ["31 bytes", bs58.encode(new Uint8Array(31).fill(7))],
    ["33 bytes", bs58.encode(new Uint8Array(33).fill(7))],
    ["off-curve PDA (a market address)", off.toBase58()],
    ["the faucet wallet itself", faucetWallet.publicKey.toBase58()],
    ["the mint authority", mintAuthority.publicKey.toBase58()],
  ] as const) {
    it(label, async () => {
      assertError(await claim(s.port, wallet), 400, "invalid_wallet");
    });
  }

  it("no claim rows were written for refused wallets", () => {
    const db = new DatabaseSync(s.dbPath);
    const c = db.prepare("SELECT COUNT(*) AS c FROM claims").get() as { c: number };
    db.close();
    assert.equal(c.c, 0);
  });
});

describe("check 2: ≤ 20 requests per IP per 10 min (any outcome), in memory, server clock", () => {
  const clock = new TestClock();
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => {
    s = await start({ clock, trustProxy: true });
  });
  after(async () => {
    await s.server.close();
  });

  it("20 requests pass check 2, the 21st → 429 too_many_requests", async () => {
    for (let i = 0; i < 20; i++)
      assertError(await claimFrom(s.port, "bad", "198.51.100.1"), 400, "invalid_wallet");
    assertError(await claimFrom(s.port, "bad", "198.51.100.1"), 429, "too_many_requests");
  });

  it("check 2 runs before check 3: a valid wallet from that IP is also 429", async () => {
    assertError(
      await claimFrom(s.port, Keypair.generate().publicKey.toBase58(), "198.51.100.1"),
      429,
      "too_many_requests",
    );
  });

  it("another IP is not affected", async () => {
    assertError(await claimFrom(s.port, "bad", "198.51.100.2"), 400, "invalid_wallet");
  });

  it("still limited at +599 s, free again at +600 s", async () => {
    clock.advanceSeconds(599);
    assertError(await claimFrom(s.port, "bad", "198.51.100.1"), 429, "too_many_requests");
    clock.advanceSeconds(1);
    assertError(await claimFrom(s.port, "bad", "198.51.100.1"), 400, "invalid_wallet");
  });

  it("IPv6 clients in one /48 share a budget (D8 superseded by /48, review-4 R1)", async () => {
    for (let i = 0; i < 20; i++)
      await claimFrom(s.port, "bad", `2001:db8:5:6::${(i + 1).toString(16)}`);
    assertError(await claimFrom(s.port, "bad", "2001:db8:5:6:ffff::1"), 429, "too_many_requests");
    assertError(await claimFrom(s.port, "bad", "2001:db8:5:7::1"), 429, "too_many_requests");
    assertError(await claimFrom(s.port, "bad", "2001:db8:5:106::1"), 429, "too_many_requests");
    assertError(await claimFrom(s.port, "bad", "2001:db8:5:ff00::1"), 429, "too_many_requests");
    assertError(await claimFrom(s.port, "bad", "2001:db8:6::1"), 400, "invalid_wallet");
    assertError(await claimFrom(s.port, "bad", "2001:db8:4:ffff::1"), 400, "invalid_wallet");
  });
});

describe("check 2 counts requests that reach it, not check-1 refusals", () => {
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => {
    s = await start({ trustProxy: true });
  });
  after(async () => {
    await s.server.close();
  });

  it("25 check-1 refusals (404, 405, 400) leave the full budget of 20", async () => {
    const ip = { "x-forwarded-for": "198.51.100.77" };
    for (let i = 0; i < 9; i++)
      assert.equal((await http(s.port, "GET", "/nope", undefined, ip)).status, 404);
    for (let i = 0; i < 8; i++)
      assert.equal((await http(s.port, "GET", "/faucet", undefined, ip)).status, 405);
    for (let i = 0; i < 8; i++) {
      const r = await http(s.port, "POST", "/faucet", "{bad", {
        "content-type": "application/json",
        ...ip,
      });
      assertError(r, 400, "bad_request");
    }
    for (let i = 0; i < 20; i++)
      assertError(await claimFrom(s.port, "bad", "198.51.100.77"), 400, "invalid_wallet");
    assertError(await claimFrom(s.port, "bad", "198.51.100.77"), 429, "too_many_requests");
  });

  it("invalid-wallet (check 3) requests do count", async () => {
    for (let i = 0; i < 20; i++)
      assertError(await claimFrom(s.port, "bad", "198.51.100.78"), 400, "invalid_wallet");
    assertError(
      await claimFrom(s.port, Keypair.generate().publicKey.toBase58(), "198.51.100.78"),
      429,
      "too_many_requests",
    );
  });
});

describe("XFF is ignored without FAUCET_TRUST_PROXY", () => {
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => {
    s = await start({ trustProxy: false });
  });
  after(async () => {
    await s.server.close();
  });

  it("20 requests with rotating XFF all count against 127.0.0.1", async () => {
    for (let i = 0; i < 20; i++) await claimFrom(s.port, "bad", `198.51.100.${i + 1}`);
    assertError(await claimFrom(s.port, "bad", "198.51.100.99"), 429, "too_many_requests");
  });
});

describe("CORS: only FAUCET_ALLOWED_ORIGIN", () => {
  it("unset → no Access-Control-Allow-Origin header", async () => {
    const s = await start();
    const r = await claim(s.port, "bad", { origin: "https://app.example.test" });
    assert.equal(r.headers["access-control-allow-origin"], undefined);
    await s.server.close();
  });

  it("set → echoed for that origin, never for another, never *", async () => {
    const s = await start({ allowedOrigin: "https://app.example.test" });
    const ok = await claim(s.port, "bad", { origin: "https://app.example.test" });
    assert.equal(ok.headers["access-control-allow-origin"], "https://app.example.test");
    const other = await claim(s.port, "bad", { origin: "https://evil.example.test" });
    assert.notEqual(other.headers["access-control-allow-origin"], "https://evil.example.test");
    assert.notEqual(other.headers["access-control-allow-origin"], "*");
    await s.server.close();
  });
});

describe("/health when the RPC fails", () => {
  it("503 {ok:false, reason}", async () => {
    const s = await start();
    const r = await health(s.port);
    assert.equal(r.status, 503);
    assert.equal(r.body.ok, false);
    assert.equal(typeof r.body.reason, "string");
    await s.server.close();
  });
});
