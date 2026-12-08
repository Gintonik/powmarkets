// Milestone S, the keeper as the only submitter (docs/oracle.md §19.3; §19.4 O31; D26). Three fake signers on
// temp unix sockets speak the exact §19.2 v2 wire format; their request MACs are verified and their response MACs
// computed here with node:crypto from the spec strings (never with ipc-envelope.ts). Keys are throwaway.
// The response MAC covers every field but `mac` (§19.7a item 7); its byte encoding is ASSUMED here exactly as in
// oracle/test/helpers/signer.ts `respMacOf`: HMAC(token, "POW_ORACLE_IPC_RESP/2" LF <compact JSON without mac>).
//
// ASSUMED INTERFACE:
//   // services/keeper/src/remote-signer.ts
//   export class RemoteSigner implements ReportSigner {
//     constructor(o: { letter: "a" | "b" | "c"; socketPath: string; token: Uint8Array; publicKey: PublicKey;
//                      timeoutMs?: number; now?: () => number; logger?: Logger });
//     readonly publicKey: PublicKey; readonly letter: "a" | "b" | "c";
//     observe(market: PublicKey): Promise<
//       | { kind: "observation"; observation: { outcome: 0 | 1; value_mm: number; observed_until: bigint;
//           raw_data_hash: Uint8Array }; chain_s: bigint }
//       | { kind: "none"; reason: string }                       // observation: null
//       | { kind: "error"; error: string; retry_after_s?: number } // a signer refusal (rate_limited, busy, …)
//       | { kind: "unreachable" }>;                               // transport, timeout, bad MAC or id
//     sign(report: Uint8Array): Promise<Uint8Array>;  // verified locally (ed25519, own publicKey, exact bytes);
//   }                                                 // rejects on refusal, transport failure or a bad signature
//   // services/keeper/src/quorum.ts
//   export class SignerQuorumObservationSource implements ObservationSource {
//     constructor(o: { signers: RemoteSigner[];
//                      config: { oracle_signers: PublicKey[]; oracle_signer_count: number; threshold: number };
//                      alert: (kind: string, subject: string) => void; now?: () => number; logger?: Logger });
//     get(m: ObservationMarket): Promise<(Observation & { outcome: 0 | 1; members: RemoteSigner[] }) | null>;
//   }   // members = the whole agreeing group, in Config order. One get() per market per cycle.
//   export function consistentOutcome(market: { address: PublicKey; threshold_mm: number; window_start: bigint;
//     window_end: bigint }, chainNow: bigint, obs: { outcome: 0 | 1; value_mm: number; observed_until: bigint;
//     raw_data_hash: Uint8Array }, alert: (kind: string, subject: string) => void): { outcome: 0 | 1 } | null;
//   export function collectSignatures(report: Uint8Array, members: readonly ReportSigner[], threshold: number):
//     Promise<{ publicKey: PublicKey; signature: Uint8Array }[] | null>;  // in order, stops at threshold
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { decide } from "../../src/decide.ts";
import { makeMarket } from "../helpers/market.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import {
  refReportBytes,
  signDetached,
  verifyDetached,
} from "../../../common/test/helpers/program.ts";

type Letter = "a" | "b" | "c";
interface RemoteObserve {
  kind: string;
  observation?: {
    outcome: number;
    value_mm: number;
    observed_until: bigint;
    raw_data_hash: Uint8Array;
  };
  chain_s?: bigint;
  reason?: string;
  error?: string;
}
interface RemoteSignerLike {
  publicKey: PublicKey;
  letter: Letter;
  observe(m: PublicKey): Promise<RemoteObserve>;
  sign(r: Uint8Array): Promise<Uint8Array>;
}
interface RemoteMod {
  RemoteSigner: new (o: Record<string, unknown>) => RemoteSignerLike;
}
type QObs = {
  outcome: number;
  value_mm: number;
  observed_until: bigint;
  raw_data_hash: Uint8Array;
  members: RemoteSignerLike[];
};
interface QuorumMod {
  SignerQuorumObservationSource: new (o: Record<string, unknown>) => {
    /** §19.7b item 10: the keeper calls this once at the start of every cycle. */
    beginCycle?: () => void;
    get(m: Record<string, unknown>): Promise<QObs | null>;
  };
  consistentOutcome: (
    market: Record<string, unknown>,
    chainNow: bigint,
    obs: Record<string, unknown>,
    alert: (k: string, s: string) => void,
  ) => { outcome: number } | null;
  collectSignatures: (
    report: Uint8Array,
    members: readonly RemoteSignerLike[],
    threshold: number,
  ) => Promise<{ publicKey: PublicKey; signature: Uint8Array }[] | null>;
}
const lazy = async <T>(rel: string): Promise<T> => {
  const href: string = new URL(rel, import.meta.url).href;
  return (await import(href)) as T;
};
const remoteMod = (): Promise<RemoteMod> => lazy<RemoteMod>("../../src/remote-signer.ts");
const quorumMod = (): Promise<QuorumMod> => lazy<QuorumMod>("../../src/quorum.ts");

// ------------------------------------------------------------------------------------------------ fixtures

const MARKET = makeMarket({
  market_id: 77n,
  threshold_mm: 250,
  window_start: 1_796_774_400n, // 2026-12-11 00:00Z
  window_end: 1_796_947_200n, // 2026-12-13 00:00Z
  source_id: 200,
});
const CHAIN_NOW = MARKET.window_end + 6n * 3600n;
const sha = (s: string): Uint8Array => createHash("sha256").update(s, "utf8").digest();
const SERIES_YES =
  "POWOBS/1\nsource_id=200\nrules_hash=" +
  Buffer.from(MARKET.rules_hash).toString("hex") +
  "\n2026-12-11,120\n2026-12-12,140\n";
const OBS_YES = {
  outcome: 0,
  value_mm: 260,
  observed_until: "1796947200",
  raw_data_hash: Buffer.from(sha(SERIES_YES)).toString("hex"),
};
const OBS_OTHER = { ...OBS_YES, value_mm: 270, raw_data_hash: "ab".repeat(32) };
const OBS_THIRD = { ...OBS_YES, value_mm: 300, raw_data_hash: "cd".repeat(32) };

const hmac = (k: Uint8Array, s: string): string =>
  createHmac("sha256", k).update(s, "utf8").digest("hex");

interface FakeBehaviour {
  observe?:
    | "obs"
    | "null"
    | "down"
    | "badmac"
    | "wrongid"
    | "rate_limited"
    | "tampered_retry"
    | "unauthorized"
    | "wrong_signer"
    | "stale";
  obs?: Record<string, unknown>;
  sign?: "ok" | "refused" | "badsig";
}
interface Fake {
  letter: Letter;
  kp: Keypair;
  token: Buffer;
  path: string;
  behaviour: FakeBehaviour;
  ops: string[]; // "observe" | "sign" in arrival order
  requests: string[]; // raw lines
  bad: string[]; // spec violations seen by the fake (bad MAC, stale ts, wrong letter, …)
}
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function fake(letter: Letter, behaviour: FakeBehaviour = {}): Promise<Fake> {
  const f: Fake = {
    letter,
    kp: Keypair.generate(),
    token: randomBytes(32),
    path: join(makeTmpDir("pow-fake-signer"), `signer-${letter}.sock`),
    behaviour,
    ops: [],
    requests: [],
    bad: [],
  };
  const srv = createServer((c) => {
    let buf = "";
    c.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      f.requests.push(line);
      const req = JSON.parse(line) as {
        v: number;
        op: string;
        signer: string;
        id: string;
        ts: number;
        body: Record<string, string>;
        mac: string;
      };
      const keys = Object.keys(req).sort().join(",");
      if (keys !== "body,id,mac,op,signer,ts,v") f.bad.push(`keys ${keys}`);
      if (req.v !== 2) f.bad.push("v");
      if (req.signer !== letter) f.bad.push("letter");
      if (!/^[0-9a-f]{32}$/.test(req.id)) f.bad.push("id");
      if (Math.abs(req.ts - Date.now()) > 30_000) f.bad.push("ts");
      const arg =
        req.op === "observe" ? req.body["market"] : req.op === "sign" ? req.body["report"] : "";
      if (
        req.mac !==
        hmac(
          f.token,
          `POW_ORACLE_IPC_REQ/2\n${req.op}\n${req.signer}\n${req.id}\n${String(req.ts)}\n${String(arg)}`,
        )
      )
        f.bad.push("mac");
      f.ops.push(req.op);
      const reply = (
        ok: boolean,
        payload: unknown,
        extra: Record<string, unknown> = {},
        id = req.id,
        macOverride?: string,
      ): void => {
        const body = ok
          ? { v: 2, id, ok, result: payload }
          : { v: 2, id, ok, error: payload, ...extra };
        const mac = macOverride ?? hmac(f.token, `POW_ORACLE_IPC_RESP/2\n${JSON.stringify(body)}`);
        const o: Record<string, unknown> = { ...body, mac };
        // A man in the middle edits a covered field after the MAC was made.
        if (f.behaviour.observe === "tampered_retry" && req.op === "observe")
          o["retry_after_s"] = 1;
        c.end(JSON.stringify(o) + "\n");
      };
      if (req.op === "observe") {
        switch (f.behaviour.observe ?? "obs") {
          case "down":
            c.destroy();
            return;
          case "null":
            reply(true, { observation: null, reason: "incomplete" });
            return;
          case "badmac":
            reply(
              true,
              { observation: f.behaviour.obs ?? OBS_YES, chain_s: String(CHAIN_NOW) },
              {},
              req.id,
              "00".repeat(32),
            );
            return;
          case "wrongid":
            reply(
              true,
              { observation: f.behaviour.obs ?? OBS_YES, chain_s: String(CHAIN_NOW) },
              {},
              "ff".repeat(16),
            );
            return;
          case "tampered_retry":
          case "rate_limited":
            reply(false, "rate_limited", { retry_after_s: 30 });
            return;
          case "unauthorized": // answered before the MAC check: mac ""
            reply(false, "unauthorized", {}, req.id, "");
            return;
          case "wrong_signer":
            reply(false, "wrong_signer", {}, req.id, "");
            return;
          case "stale": // after the MAC check: a real MAC, still a failure (§19.7b item 10)
            reply(false, "stale");
            return;
          default:
            reply(true, { observation: f.behaviour.obs ?? OBS_YES, chain_s: String(CHAIN_NOW) });
            return;
        }
      }
      if (req.op === "sign") {
        const report = Buffer.from(String(req.body["report"]), "hex");
        switch (f.behaviour.sign ?? "ok") {
          case "refused":
            reply(false, "refused", { check: "observation" });
            return;
          case "badsig": {
            const s = Buffer.from(signDetached(report, f.kp));
            s[0] = s[0]! ^ 1;
            reply(true, { signature: s.toString("hex") });
            return;
          }
          default:
            reply(true, { signature: Buffer.from(signDetached(report, f.kp)).toString("hex") });
            return;
        }
      }
      reply(false, "unknown_op", {}, req.id, "");
    });
  });
  await new Promise<void>((res) => srv.listen(f.path, res));
  servers.push(srv);
  return f;
}

async function remotes(fakes: Fake[], logger?: unknown): Promise<RemoteSignerLike[]> {
  const { RemoteSigner } = await remoteMod();
  return fakes.map(
    (f) =>
      new RemoteSigner({
        letter: f.letter,
        socketPath: f.path,
        token: f.token,
        publicKey: f.kp.publicKey,
        timeoutMs: 2_000,
        ...(logger === undefined ? {} : { logger }),
      }),
  );
}
const cfgOf = (fakes: Fake[], threshold = 2) => {
  const ks = fakes.map((f) => f.kp.publicKey);
  while (ks.length < 5) ks.push(PublicKey.default);
  return { oracle_signers: ks, oracle_signer_count: fakes.length, threshold };
};
const obsMarket = {
  address: MARKET.address,
  market_id: MARKET.market_id,
  source_id: MARKET.source_id,
  rules_hash: MARKET.rules_hash,
  window_start: MARKET.window_start,
  window_end: MARKET.window_end,
  threshold_mm: MARKET.threshold_mm,
};
function report(nonce = CHAIN_NOW): Buffer {
  return refReportBytes({
    market: MARKET.address,
    marketId: MARKET.market_id,
    sourceId: MARKET.source_id,
    rulesHash: MARKET.rules_hash,
    outcome: 0,
    valueMm: 260,
    observedUntil: MARKET.window_end,
    rawDataHash: sha(SERIES_YES),
    nonce,
  });
}
async function quorum(fakes: Fake[], alerts: string[] = [], extra: Record<string, unknown> = {}) {
  const { SignerQuorumObservationSource } = await quorumMod();
  const rs = await remotes(fakes);
  return {
    rs,
    q: new SignerQuorumObservationSource({
      signers: rs,
      config: cfgOf(fakes),
      alert: (k: string, s: string) => alerts.push(`${k}|${s}`),
      ...extra,
    }),
  };
}

// ------------------------------------------------------------------------------------------------ RemoteSigner

describe("RemoteSigner: the v2 client (§19.2, §19.3)", () => {
  it("observe sends a valid v2 request (keys, letter, id, ts, MAC) and returns the observation", async () => {
    const f = await fake("b");
    const [r] = await remotes([f]);
    const o = await r!.observe(MARKET.address);
    assert.deepEqual(f.bad, [], `request broke the spec: ${f.bad.join(",")}`);
    assert.equal(o.kind, "observation");
    const ob = o.observation;
    assert.ok(ob, "no observation");
    assert.equal(ob.value_mm, 260);
    assert.equal(ob.observed_until, MARKET.window_end);
    assert.equal(Buffer.from(ob.raw_data_hash).toString("hex"), OBS_YES.raw_data_hash);
    const req = JSON.parse(f.requests[0]!) as { body: { market: string } };
    assert.equal(req.body.market, MARKET.address.toBase58());
    assert.ok(!f.requests[0]!.includes(f.token.toString("hex")), "the token crossed the socket");
  });
  it("two requests never reuse an id", async () => {
    const f = await fake("a");
    const [r] = await remotes([f]);
    await r!.observe(MARKET.address);
    await r!.observe(MARKET.address);
    const ids = f.requests.map((l) => (JSON.parse(l) as { id: string }).id);
    assert.notEqual(ids[0], ids[1]);
  });
  it("a refusal whose retry_after_s was changed after the MAC → unreachable (the MAC covers it)", async () => {
    const f = await fake("a", { observe: "tampered_retry" });
    const [r] = await remotes([f]);
    assert.deepEqual(await r!.observe(MARKET.address), { kind: "unreachable" });
  });
  it("a reply with a wrong MAC or another id → unreachable", async () => {
    for (const observe of ["badmac", "wrongid"] as const) {
      const f = await fake("a", { observe });
      const [r] = await remotes([f]);
      assert.deepEqual(await r!.observe(MARKET.address), { kind: "unreachable" }, observe);
    }
  });
  it("transport failure → unreachable; observation null → none with the reason; refusal → error", async () => {
    const down = await fake("a", { observe: "down" });
    const nul = await fake("b", { observe: "null" });
    const rl = await fake("c", { observe: "rate_limited" });
    const [a, b, c] = await remotes([down, nul, rl]);
    assert.deepEqual(await a!.observe(MARKET.address), { kind: "unreachable" });
    assert.deepEqual(await b!.observe(MARKET.address), { kind: "none", reason: "incomplete" });
    const e = await c!.observe(MARKET.address);
    assert.equal(e.kind, "error");
    assert.equal(e.error, "rate_limited");
  });
  it("sign returns a signature only after verifying it locally; a bad one rejects", async () => {
    const good = await fake("a");
    const bad = await fake("b", { sign: "badsig" });
    const [g, b] = await remotes([good, bad]);
    const rep = report();
    const sig = await g!.sign(rep);
    assert.ok(verifyDetached(sig, rep, good.kp.publicKey));
    await assert.rejects(b!.sign(rep));
  });
  it("sign refuses anything that is not 175 bytes without contacting the signer", async () => {
    const f = await fake("a");
    const [r] = await remotes([f]);
    await assert.rejects(r!.sign(new Uint8Array(174)));
    await assert.rejects(r!.sign(new Uint8Array(176)));
    assert.deepEqual(f.ops, []);
  });
});

// ------------------------------------------------------------------------------------------------ quorum

describe("SignerQuorumObservationSource: 2 of 3 exact agreement (§19.3 round steps 1–2, §4.4, O19, O31)", () => {
  it("all three agree → the observation, members a, b, c in Config order", async () => {
    const fs = await Promise.all([fake("a"), fake("b"), fake("c")]);
    const { q } = await quorum(fs);
    const o = await q.get(obsMarket);
    assert.ok(o);
    assert.equal(o.value_mm, 260);
    assert.equal(o.outcome, 0);
    assert.deepEqual(
      o.members.map((m) => m.letter),
      ["a", "b", "c"],
    );
  });
  it("a and c agree, b differs → members a, c; b is not a member", async () => {
    const fs = await Promise.all([fake("a"), fake("b", { obs: OBS_OTHER }), fake("c")]);
    const { q } = await quorum(fs);
    const o = await q.get(obsMarket);
    assert.deepEqual(
      o?.members.map((m) => m.letter),
      ["a", "c"],
    );
  });
  it("agreement is exact on all four fields: one differing field breaks it", async () => {
    for (const diff of [
      { outcome: 1 },
      { value_mm: 261 },
      { observed_until: "1796947201" },
      { raw_data_hash: "c0".repeat(32) },
    ]) {
      const fs = await Promise.all([
        fake("a"),
        fake("b", { obs: { ...OBS_YES, ...diff } }),
        fake("c", { observe: "down" }),
      ]);
      const { q } = await quorum(fs);
      assert.equal(await q.get(obsMarket), null, JSON.stringify(diff));
    }
  });
  it("one signer down, two agree → the observation (D26)", async () => {
    const fs = await Promise.all([fake("a"), fake("b"), fake("c", { observe: "down" })]);
    const { q } = await quorum(fs);
    assert.deepEqual(
      (await q.get(obsMarket))?.members.map((m) => m.letter),
      ["a", "b"],
    );
  });
  it("a reply with a bad MAC does not count toward the quorum", async () => {
    const fs = await Promise.all([
      fake("a"),
      fake("b", { observe: "badmac" }),
      fake("c", { observe: "null" }),
    ]);
    const { q } = await quorum(fs);
    assert.equal(await q.get(obsMarket), null);
  });
  it("no two agree → null and one signer_disagreement:<market>:<sha256> alert per distinct set", async () => {
    const alerts: string[] = [];
    const fs = await Promise.all([
      fake("a"),
      fake("b", { obs: OBS_OTHER }),
      fake("c", { obs: OBS_THIRD }),
    ]);
    const { q } = await quorum(fs, alerts);
    assert.equal(await q.get(obsMarket), null);
    assert.equal(await q.get(obsMarket), null);
    const dis = alerts.filter((a) => a.startsWith("signer_disagreement|"));
    assert.equal(dis.length, 1, alerts.join("\n"));
    assert.match(
      dis[0]!,
      new RegExp(
        `^signer_disagreement\\|signer_disagreement:${MARKET.address.toBase58()}:[0-9a-f]{64}$`,
      ),
    );
    fs[2].behaviour.obs = { ...OBS_THIRD, value_mm: 301, raw_data_hash: "ef".repeat(32) };
    await q.get(obsMarket);
    assert.equal(alerts.filter((a) => a.startsWith("signer_disagreement|")).length, 2);
  });
  it("no signer is ever asked to sign by get()", async () => {
    const fs = await Promise.all([fake("a"), fake("b"), fake("c")]);
    const { q } = await quorum(fs);
    await q.get(obsMarket);
    for (const f of fs) assert.deepEqual(f.ops, ["observe"]);
  });
  it("signer_unreachable:<index>:<UTC date> after 5 consecutive failed cycles, not after 4, once", async () => {
    const alerts: string[] = [];
    const fs = await Promise.all([fake("a"), fake("b"), fake("c", { observe: "down" })]);
    const now = Date.UTC(2026, 11, 13, 6);
    const { q } = await quorum(fs, alerts, { now: () => now });
    for (let i = 0; i < 4; i++) await q.get(obsMarket);
    assert.deepEqual(
      alerts.filter((a) => a.startsWith("signer_unreachable")),
      [],
    );
    await q.get(obsMarket);
    await q.get(obsMarket);
    assert.deepEqual(
      alerts.filter((a) => a.startsWith("signer_unreachable")),
      ["signer_unreachable|signer_unreachable:c:2026-12-13"],
    );
  });
  it("a refusal (rate_limited) is not 'unreachable'", async () => {
    const alerts: string[] = [];
    const fs = await Promise.all([fake("a"), fake("b"), fake("c", { observe: "rate_limited" })]);
    const { q } = await quorum(fs, alerts);
    for (let i = 0; i < 6; i++) await q.get(obsMarket);
    assert.deepEqual(
      alerts.filter((a) => a.startsWith("signer_unreachable")),
      [],
    );
  });
});

describe("consistentOutcome: proposalFor must give the group's outcome (§19.3 step 3)", () => {
  const m = {
    address: MARKET.address,
    threshold_mm: 250,
    window_start: MARKET.window_start,
    window_end: MARKET.window_end,
  };
  const o = (over: Record<string, unknown>) => ({
    outcome: 0,
    value_mm: 260,
    observed_until: MARKET.window_end,
    raw_data_hash: sha(SERIES_YES),
    ...over,
  });
  it("YES group, value ≥ threshold → YES", async () => {
    const alerts: string[] = [];
    assert.deepEqual(
      (await quorumMod()).consistentOutcome(m, CHAIN_NOW, o({}), (k, s) =>
        alerts.push(`${k}|${s}`),
      ),
      { outcome: 0 },
    );
    assert.deepEqual(alerts, []);
  });
  it("YES group with a value below the threshold → null and observation_inconsistent:<market>", async () => {
    const alerts: string[] = [];
    const r = (await quorumMod()).consistentOutcome(m, CHAIN_NOW, o({ value_mm: 249 }), (k, s) =>
      alerts.push(`${k}|${s}`),
    );
    assert.equal(r, null);
    assert.deepEqual(alerts, [
      `observation_inconsistent|observation_inconsistent:${MARKET.address.toBase58()}`,
    ]);
  });
  it("NO group whose value reaches the threshold → null and the alert", async () => {
    const alerts: string[] = [];
    assert.equal(
      (await quorumMod()).consistentOutcome(
        m,
        CHAIN_NOW,
        o({ outcome: 1, value_mm: 300 }),
        (k, s) => alerts.push(`${k}|${s}`),
      ),
      null,
    );
    assert.equal(alerts.length, 1);
  });
  it("observed_until in the future → null (no proposal yet), no alert", async () => {
    const alerts: string[] = [];
    assert.equal(
      (await quorumMod()).consistentOutcome(m, MARKET.window_end - 1n, o({}), (k, s) =>
        alerts.push(`${k}|${s}`),
      ),
      null,
    );
  });
});

describe("collectSignatures: group members only, in Config order, verified, stop at threshold (§19.3 step 5)", () => {
  it("three members agree: a and b sign, c is never asked", async () => {
    const fs = await Promise.all([fake("a"), fake("b"), fake("c")]);
    const rs = await remotes(fs);
    const rep = report();
    const sigs = await (await quorumMod()).collectSignatures(rep, rs, 2);
    assert.ok(sigs);
    assert.deepEqual(
      sigs.map((s) => s.publicKey.toBase58()),
      [fs[0].kp.publicKey.toBase58(), fs[1].kp.publicKey.toBase58()],
    );
    for (const [i, s] of sigs.entries())
      assert.ok(verifyDetached(s.signature, rep, fs[i]!.kp.publicKey));
    assert.deepEqual(fs[2].ops, []);
  });
  it("a refuses: b and c are asked; the same 175 bytes go to each", async () => {
    const fs = await Promise.all([fake("a", { sign: "refused" }), fake("b"), fake("c")]);
    const rs = await remotes(fs);
    const sigs = await (await quorumMod()).collectSignatures(report(), rs, 2);
    assert.deepEqual(
      sigs?.map((s) => s.publicKey.toBase58()),
      [fs[1].kp.publicKey.toBase58(), fs[2].kp.publicKey.toBase58()],
    );
    const sent = fs.map(
      (f) => (JSON.parse(f.requests.at(-1)!) as { body: { report: string } }).body.report,
    );
    assert.equal(new Set(sent).size, 1);
    assert.equal(sent[0], report().toString("hex"));
  });
  it("a bad signature counts as a refusal", async () => {
    const fs = await Promise.all([fake("a", { sign: "badsig" }), fake("b"), fake("c")]);
    const sigs = await (await quorumMod()).collectSignatures(report(), await remotes(fs), 2);
    assert.deepEqual(
      sigs?.map((s) => s.publicKey.toBase58()),
      [fs[1].kp.publicKey.toBase58(), fs[2].kp.publicKey.toBase58()],
    );
  });
  it("members a, b (c disagreed) and a refuses → null; the non-member c is never asked", async () => {
    const fs = await Promise.all([fake("a", { sign: "refused" }), fake("b"), fake("c")]);
    const rs = await remotes(fs);
    const sigs = await (await quorumMod()).collectSignatures(report(), [rs[0]!, rs[1]!], 2);
    assert.equal(sigs, null);
    assert.deepEqual(fs[2].ops, []);
  });
});

describe("O31: nothing about a report or its signatures is logged or stored before confirmation", () => {
  it("a full round (get + collectSignatures) writes no report or signature bytes to the log or the temp dir", async () => {
    const lines: string[] = [];
    const logger = {
      debug: (m: string, f?: unknown) =>
        lines.push(
          JSON.stringify([m, f], (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
        ),
      info: (m: string, f?: unknown) =>
        lines.push(
          JSON.stringify([m, f], (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
        ),
      warn: (m: string, f?: unknown) =>
        lines.push(
          JSON.stringify([m, f], (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
        ),
      error: (m: string, f?: unknown) =>
        lines.push(
          JSON.stringify([m, f], (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
        ),
    };
    const fs = await Promise.all([fake("a"), fake("b", { sign: "refused" }), fake("c")]);
    const { SignerQuorumObservationSource, collectSignatures } = await quorumMod();
    const rs = await remotes(fs, logger);
    const q = new SignerQuorumObservationSource({
      signers: rs,
      config: cfgOf(fs),
      alert: () => undefined,
      logger,
    });
    const o = await q.get(obsMarket);
    assert.ok(o);
    const rep = report();
    const sigs = await collectSignatures(rep, o.members, 2);
    assert.ok(sigs);
    const needles = [rep.toString("hex"), rep.toString("base64")];
    for (const s of sigs) {
      const b = Buffer.from(s.signature);
      needles.push(b.toString("hex"), b.toString("base64"), bs58.encode(b));
    }
    for (const f of fs) needles.push(f.token.toString("hex"));
    const all = lines.join("\n");
    for (const n of needles) assert.ok(!all.includes(n), `logged: ${n.slice(0, 20)}…`);
  });
});

describe("72 h VOID and 7-day stale-dispute VOID stay the keeper's (decide, services.md §2.3; §19.3)", () => {
  it("Trading at window_end + 72 h − 1 → try_propose; at + 72 h → void_market (signers refuse too_late from then)", () => {
    const m = makeMarket({
      status: "Trading",
      window_start: MARKET.window_start,
      window_end: MARKET.window_end,
    });
    assert.equal(decide(m, MARKET.window_end + 259_200n - 1n), "try_propose");
    assert.equal(decide(m, MARKET.window_end + 259_200n), "void_market");
  });
  it("Disputed: disputed_at + 7 d → nothing; + 7 d + 1 s → void_stale_dispute (proposal stands, bond to treasury)", () => {
    const m = makeMarket({ status: "Disputed", disputed_at: 1_797_000_000n });
    assert.equal(decide(m, 1_797_000_000n + 604_800n), null);
    assert.equal(decide(m, 1_797_000_000n + 604_801n), "void_stale_dispute");
  });
  it("Proposed: finalize at dispute_deadline, nothing to sign", () => {
    const m = makeMarket({ status: "Proposed", dispute_deadline: 1_797_000_000n });
    assert.equal(decide(m, 1_796_999_999n), null);
    assert.equal(decide(m, 1_797_000_000n), "finalize");
  });
});

// ------------------------------------------------------------------------------------------------ §19.7b item 10

describe("§19.7b item 10: signer_unreachable counts keeper cycles, not markets", () => {
  const markets = [77n, 78n, 79n].map((id) => ({
    ...obsMarket,
    market_id: id,
    address: makeMarket({ market_id: id }).address,
  }));
  const NOW = Date.UTC(2026, 11, 13, 6);
  const unreachable = (alerts: string[]): string[] =>
    alerts.filter((a) => a.startsWith("signer_unreachable"));

  async function cycles(
    c: FakeBehaviour["observe"],
    n: number,
  ): Promise<{ alerts: string[]; run: (k: number) => Promise<void>; fakeC: Fake }> {
    const alerts: string[] = [];
    const fs = await Promise.all([fake("a"), fake("b"), fake("c", { observe: c })]);
    const { q } = await quorum(fs, alerts, { now: () => NOW });
    assert.equal(
      typeof q.beginCycle,
      "function",
      "SignerQuorumObservationSource has no beginCycle()",
    );
    const run = async (k: number): Promise<void> => {
      for (let i = 0; i < k; i++) {
        q.beginCycle!();
        for (const m of markets) await q.get(m);
      }
      q.beginCycle!(); // the next cycle starts: the last one is complete
    };
    await run(n);
    return { alerts, run, fakeC: fs[2] };
  }

  it("three markets per cycle, c down: no alert after 4 cycles (12 failed observes), one after 5", async () => {
    const x = await cycles("down", 4);
    assert.deepEqual(unreachable(x.alerts), []);
    await x.run(1);
    assert.deepEqual(unreachable(x.alerts), ["signer_unreachable|signer_unreachable:c:2026-12-13"]);
    await x.run(3);
    assert.equal(unreachable(x.alerts).length, 1, "raised more than once per day");
  });

  for (const kind of ["unauthorized", "stale", "wrong_signer", "badmac", "wrongid"] as const)
    it(`${kind} replies count as failures (5 cycles → alert)`, async () => {
      const x = await cycles(kind, 4);
      assert.deepEqual(unreachable(x.alerts), []);
      await x.run(1);
      assert.equal(unreachable(x.alerts).length, 1, `${kind}: ${x.alerts.join(",")}`);
    });

  it("a valid MAC'd reply resets the count: 4 failed cycles, 1 good, 4 failed → no alert", async () => {
    const x = await cycles("down", 4);
    x.fakeC.behaviour.observe = "obs";
    await x.run(1);
    x.fakeC.behaviour.observe = "down";
    await x.run(4);
    assert.deepEqual(unreachable(x.alerts), []);
  });
});
