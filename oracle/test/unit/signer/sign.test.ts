// Milestone S, the checker's `sign` path (docs/oracle.md §19.1 "sign checks" steps 3, 5, 7, 8, 9 and 13; §19.1a
// client side; O26). Steps 3–9 that need no network are tested through a pure `preflight`; the key-holder client
// is tested against a fake key holder on a temp unix socket that answers exactly the §19.1a wire format.
//
// ASSUMED INTERFACE:
//   // oracle/src/signer/sign.ts — the pure part of steps 3, 5, 7, 8, 9, in the §19.1 order; null = passes
//   export function preflight(reportHex: string, ctx: {
//     programId: PublicKey;                 // config.programId
//     ownPubkey: PublicKey;                 // config.oracleSigners[index]
//     chainNowS: bigint;                    // fresh Clock (step 4 already passed)
//     config: { oracle_signers: PublicKey[]; oracle_signer_count: number };
//     market: { address: PublicKey; market_id: bigint; source_id: number; rules_hash: Uint8Array;
//               status: string; window_end: bigint; last_report_nonce: bigint } | null; // Market at the report's `market`
//   }): null | "report" | "market" | "not_trading" | "too_late" | "nonce" | "not_configured";
//
//   // oracle/src/signer/keyd-client.ts
//   export function createKeydClient(o: { path: string; pubkey: Uint8Array; timeoutMs?: number }): {
//     hello(): Promise<{ pubkey_hex: string; state: string; reason: unknown }>;
//     sign(r: { report: Uint8Array; series_text: string; window_start_s: bigint; chain_s: bigint }):
//       Promise<{ signature: Uint8Array } | { refused: string }>;   // transport / bad signature → { refused: "keyd" }
//   };
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { pdas } from "../../../../services/common/test/helpers/program.ts";
import { PROGRAM_ID } from "../../../../services/common/test/helpers/env.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  bytes32,
  load,
  makeKey,
  powobs,
  reportBytes,
  RULES_HASH,
  RULES_HEX,
  sha256hex,
  signBytes,
  type ReportSpec,
} from "../../helpers/signer.ts";

type Check = null | string;
interface SignModule {
  preflight: (reportHex: string, ctx: Record<string, unknown>) => Check;
}
interface KeydClient {
  hello(): Promise<{ pubkey_hex: string; state: string; reason: unknown }>;
  sign(r: {
    report: Uint8Array;
    series_text: string;
    window_start_s: bigint;
    chain_s: bigint;
  }): Promise<{ signature: Uint8Array } | { refused: string }>;
}
interface ClientModule {
  createKeydClient: (o: { path: string; pubkey: Uint8Array; timeoutMs?: number }) => KeydClient;
}
const signMod = (): Promise<SignModule> =>
  load<SignModule>(new URL("../../../src/signer/sign.ts", import.meta.url));
const clientMod = (): Promise<ClientModule> =>
  load<ClientModule>(new URL("../../../src/signer/keyd-client.ts", import.meta.url));

// web3's PublicKey, taken from a services helper value (oracle/ has no @solana dependency of its own).
type PublicKey = typeof PROGRAM_ID;
const PublicKey = PROGRAM_ID.constructor as new (b: Uint8Array) => PublicKey;

const ID = 4242n;
const [ADDR] = pdas.market(ID);
const WE = 1796947200n; // 2026-12-13 00:00Z
const NOW = WE + 6n * 3600n;
const signers = [makeKey(), makeKey(), makeKey()].map((k) => new PublicKey(k.pub));

function rep(over: Partial<ReportSpec> = {}): string {
  const series = powobs(1, 200, RULES_HEX, [["2026-12-12", 260]]);
  return reportBytes({
    programId: PROGRAM_ID.toBuffer(),
    market: ADDR.toBuffer(),
    marketId: ID,
    sourceId: 200,
    rulesHash: RULES_HASH,
    outcome: 0,
    valueMm: 260,
    observedUntil: WE,
    rawDataHash: Buffer.from(sha256hex(series), "hex"),
    nonce: NOW,
    ...over,
  }).toString("hex");
}
function ctx(
  over: Record<string, unknown> = {},
  market: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    programId: PROGRAM_ID,
    ownPubkey: signers[0],
    chainNowS: NOW,
    config: { oracle_signers: signers, oracle_signer_count: 3 },
    market: {
      address: ADDR,
      market_id: ID,
      source_id: 200,
      rules_hash: RULES_HASH,
      status: "Trading",
      window_end: WE,
      last_report_nonce: 0n,
      ...market,
    },
    ...over,
  };
}

describe("signer preflight: §19.1 sign steps 3, 5, 7, 8, 9 at their boundaries", () => {
  it("a valid report passes", async () => {
    assert.equal((await signMod()).preflight(rep(), ctx()), null);
  });
  it("3 `report`: not 350 lowercase hex, wrong tag, another program id, outcome 2", async () => {
    const { preflight } = await signMod();
    assert.equal(preflight(rep().slice(0, 348), ctx()), "report");
    assert.equal(preflight(rep().toUpperCase(), ctx()), "report");
    assert.equal(
      preflight(Buffer.from("POW_MARKETS_RPT0").toString("hex") + rep().slice(32), ctx()),
      "report",
    );
    assert.equal(preflight(rep({ programId: bytes32(3) }), ctx()), "report");
    assert.equal(preflight(rep({ outcome: 2 }), ctx()), "report");
  });
  it("5 `market`: market not the PDA of market_id; market_id, source_id or rules_hash differ", async () => {
    const { preflight } = await signMod();
    const [other] = pdas.market(ID + 1n);
    assert.equal(
      preflight(rep({ market: other.toBuffer() }), ctx({}, { address: other })),
      "market",
    );
    assert.equal(preflight(rep(), ctx({}, { market_id: ID + 1n })), "market");
    assert.equal(preflight(rep(), ctx({}, { source_id: 201 })), "market");
    assert.equal(preflight(rep(), ctx({}, { rules_hash: bytes32(1) })), "market");
    assert.equal(preflight(rep(), ctx({ market: null })), "market");
  });
  it("5 `not_trading`: Created, Proposed, Disputed, Finalized", async () => {
    const { preflight } = await signMod();
    for (const status of ["Created", "Proposed", "Disputed", "Finalized"])
      assert.equal(preflight(rep(), ctx({}, { status })), "not_trading", status);
  });
  it("7 `too_late`: now = window_end + 72 h − 1 passes; = window_end + 72 h refuses", async () => {
    const { preflight } = await signMod();
    const limit = WE + 259_200n;
    assert.equal(preflight(rep({ nonce: limit - 1n }), ctx({ chainNowS: limit - 1n })), null);
    assert.equal(preflight(rep({ nonce: limit }), ctx({ chainNowS: limit })), "too_late");
  });
  it("8 `nonce`: observed_until ≤ now; last < nonce ≤ now + 60; nonce ≥ now − 3600", async () => {
    const { preflight } = await signMod();
    assert.equal(preflight(rep({ observedUntil: NOW }), ctx()), null);
    assert.equal(preflight(rep({ observedUntil: NOW + 1n }), ctx()), "nonce");
    assert.equal(preflight(rep({ nonce: NOW + 60n }), ctx()), null);
    assert.equal(preflight(rep({ nonce: NOW + 61n }), ctx()), "nonce");
    assert.equal(preflight(rep({ nonce: NOW - 3600n }), ctx()), null);
    assert.equal(preflight(rep({ nonce: NOW - 3601n }), ctx()), "nonce");
    assert.equal(preflight(rep({ nonce: NOW }), ctx({}, { last_report_nonce: NOW })), "nonce");
    assert.equal(preflight(rep({ nonce: NOW }), ctx({}, { last_report_nonce: NOW - 1n })), null);
  });
  it("9 `not_configured`: own key not within oracle_signers[0..count]", async () => {
    const { preflight } = await signMod();
    assert.equal(preflight(rep(), ctx({ ownPubkey: signers[2] })), null);
    assert.equal(
      preflight(
        rep(),
        ctx({ ownPubkey: signers[2], config: { oracle_signers: signers, oracle_signer_count: 2 } }),
      ),
      "not_configured",
    );
    assert.equal(
      preflight(rep(), ctx({ ownPubkey: new PublicKey(makeKey().pub) })),
      "not_configured",
    );
  });
  it("order: the first failing check wins (report before market before too_late before nonce)", async () => {
    const { preflight } = await signMod();
    assert.equal(preflight(rep({ outcome: 2 }), ctx({ market: null })), "report");
    assert.equal(
      preflight(rep(), ctx({ chainNowS: WE + 400_000n }, { status: "Finalized" })),
      "not_trading",
    );
    assert.equal(preflight(rep({ nonce: 1n }), ctx({ chainNowS: WE + 400_000n })), "too_late");
  });
});

// ------------------------------------------------------------------------------------------------ keyd client

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
/** A fake key holder: answers each request line with `reply(request)`. Records the requests. */
async function fakeKeyd(
  reply: (req: Record<string, unknown>) => unknown,
): Promise<{ path: string; seen: Record<string, unknown>[] }> {
  const path = join(makeTmpDir("pow-fake-keyd"), "key.sock");
  const seen: Record<string, unknown>[] = [];
  const srv = createServer((c) => {
    let buf = "";
    c.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      seen.push(req);
      const r = reply(req);
      c.end(typeof r === "string" ? r : JSON.stringify(r) + "\n");
    });
  });
  await new Promise<void>((res) => srv.listen(path, res));
  servers.push(srv);
  return { path, seen };
}

describe("keyd-client: the checker verifies every signature from its key holder (§19.1 step 13)", () => {
  const key = makeKey();
  const report = Buffer.from(rep(), "hex");
  const series = powobs(1, 200, RULES_HEX, [["2026-12-12", 260]]);
  const req = { report, series_text: series, window_start_s: WE - 86_400n, chain_s: NOW };

  it("a valid signature over the exact bytes is returned; the wire request is the §19.1a sign line", async () => {
    const k = await fakeKeyd(() => ({ signature_hex: signBytes(key, report).toString("hex") }));
    const c = (await clientMod()).createKeydClient({ path: k.path, pubkey: key.pub });
    const r = await c.sign(req);
    assert.ok("signature" in r, JSON.stringify(r));
    assert.equal(Buffer.from(r.signature).toString("hex"), signBytes(key, report).toString("hex"));
    assert.deepEqual(k.seen[0], {
      op: "sign",
      report_hex: report.toString("hex"),
      series_text: series,
      window_start_s: Number(WE - 86_400n),
      chain_s: Number(NOW),
    });
  });
  it("a signature by another key → refused keyd", async () => {
    const k = await fakeKeyd(() => ({
      signature_hex: signBytes(makeKey(), report).toString("hex"),
    }));
    const c = (await clientMod()).createKeydClient({ path: k.path, pubkey: key.pub });
    assert.deepEqual(await c.sign(req), { refused: "keyd" });
  });
  it("a valid signature over other bytes → refused keyd", async () => {
    const other = Buffer.from(rep({ nonce: NOW + 1n }), "hex");
    const k = await fakeKeyd(() => ({ signature_hex: signBytes(key, other).toString("hex") }));
    const c = (await clientMod()).createKeydClient({ path: k.path, pubkey: key.pub });
    assert.deepEqual(await c.sign(req), { refused: "keyd" });
  });
  it("the key holder's own refusal is passed on by name", async () => {
    const k = await fakeKeyd(() => ({ refused: "outcome_lock" }));
    const c = (await clientMod()).createKeydClient({ path: k.path, pubkey: key.pub });
    assert.deepEqual(await c.sign(req), { refused: "outcome_lock" });
  });
  it("key holder down, garbage or an over-long reply → refused keyd", async () => {
    const { createKeydClient } = await clientMod();
    const gone = createKeydClient({
      path: join(makeTmpDir("pow-nokeyd"), "none.sock"),
      pubkey: key.pub,
    });
    assert.deepEqual(await gone.sign(req), { refused: "keyd" });
    const g = await fakeKeyd(() => "not json\n");
    assert.deepEqual(await createKeydClient({ path: g.path, pubkey: key.pub }).sign(req), {
      refused: "keyd",
    });
    const big = await fakeKeyd(() => JSON.stringify({ signature_hex: "ab".repeat(5000) }) + "\n");
    assert.deepEqual(await createKeydClient({ path: big.path, pubkey: key.pub }).sign(req), {
      refused: "keyd",
    });
  });
  it("hello returns the key holder's public key and state", async () => {
    const k = await fakeKeyd(() => ({ pubkey_hex: key.pubHex, state: "ok", reason: null }));
    const h = await (await clientMod()).createKeydClient({ path: k.path, pubkey: key.pub }).hello();
    assert.equal(h.pubkey_hex, key.pubHex);
    assert.equal(h.state, "ok");
    assert.deepEqual(k.seen[0], { op: "hello" });
  });
});
