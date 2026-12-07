// Milestone S, the checker's keeper-facing socket `oracle/src/signer/ipc.ts` (docs/oracle.md §19.2; §19.4 O27,
// O28; D42). Real unix sockets; requests and their MACs are built by hand from the §19.2 strings (test helper),
// never with services/common/src/ipc-envelope.ts. The handlers are spies: a request that fails any gate must
// never reach them (O28: no DB write, no chain read, no key use).
//
// ASSUMED INTERFACE:
//   // oracle/src/signer/ipc.ts
//   export interface IpcHandlers {
//     observe(market: string): Promise<Record<string, unknown>>;            // the `result` object
//     sign(reportHex: string): Promise<{ signature: string } | { refused: string }>; // refused → error "refused", check
//     health(): Promise<Record<string, unknown>>;
//   }
//   export function createIpcServer(o: {
//     letter: "a" | "b" | "c"; index: 0 | 1 | 2; token: Uint8Array /* 32 bytes */;
//     handlers: IpcHandlers;
//     now?: () => number;                                   // wall ms: ts window, replay window, rate windows
//     alert?: (kind: string, subject: string) => void;      // e.g. ipc_unauthorized
//   }): { listen(t: { path: string } | { fd: number }): Promise<void>; close(): Promise<void> };
//   export function peerCheck(socket: import("node:net").Socket): "ok" | "refused";   // "ok" in v1 (D42)
//   Replies are compact JSON (JSON.stringify), one line, LF. The response MAC covers every field but `mac`
//   (§19.7a item 7), ASSUMED encoding in helpers/signer.ts `respMacOf`. Check order (§19.7a item 6): version, size,
//   keys, MAC, timestamp, replay; then rate limits (a rate-limited id is not recorded, item 8). Alert subjects use
//   the letter (`ipc_unauthorized:a:<date>`).
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  firstLine,
  freshId,
  load,
  makeToken,
  reqMac,
  request,
  respMacOf,
  talk,
} from "../../helpers/signer.ts";

interface IpcServer {
  listen(t: { path: string } | { fd: number }): Promise<void>;
  close(): Promise<void>;
}
interface IpcModule {
  createIpcServer: (o: Record<string, unknown>) => IpcServer;
  peerCheck: (s: Socket) => "ok" | "refused";
}
const ipc = (): Promise<IpcModule> =>
  load<IpcModule>(new URL("../../../src/signer/ipc.ts", import.meta.url));

const MARKET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const REPORT_HEX = "50" + "ab".repeat(174); // 350 hex; the handler is a spy, so content is not checked here
const NOW = Date.UTC(2026, 11, 13, 6);
const OBS_RESULT = {
  observation: {
    outcome: 0,
    value_mm: 260,
    observed_until: "1796947200",
    raw_data_hash: "c0".repeat(32),
  },
  chain_s: "1796969000",
};

interface Rig {
  path: string;
  token: Buffer;
  other: Buffer;
  clock: { now: number };
  calls: string[];
  alerts: string[];
  server: IpcServer;
}
const servers: IpcServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close().catch(() => undefined);
});

async function rig(
  over: { sign?: (r: string) => Promise<{ signature: string } | { refused: string }> } = {},
): Promise<Rig> {
  const { createIpcServer } = await ipc();
  const tok = makeToken();
  const r = {
    path: join(makeTmpDir("pow-ipc"), "signer-a.sock"),
    token: tok.bytes,
    other: makeToken().bytes,
    clock: { now: NOW },
    calls: [] as string[],
    alerts: [] as string[],
  } as Omit<Rig, "server"> as Rig;
  r.server = createIpcServer({
    letter: "a",
    index: 0,
    token: r.token,
    now: () => r.clock.now,
    alert: (kind: string, subject: string) => r.alerts.push(`${kind}|${subject}`),
    handlers: {
      observe: (m: string) => {
        r.calls.push(`observe:${m}`);
        return Promise.resolve(OBS_RESULT);
      },
      sign:
        over.sign ??
        ((h: string) => {
          r.calls.push(`sign:${h.slice(0, 8)}`);
          return Promise.resolve({ signature: "5a".repeat(64) });
        }),
      health: () => {
        r.calls.push("health");
        return Promise.resolve({
          index: "a",
          pubkey: "7pXh8Qx3W1TzZ3qYb5VjK3fZ8d2ZkqgJ9n4m6sYv1aBc",
          build: "r42",
          ok: true,
          last_scan_chain_s: "1796969000",
          clock_skew_s: 1,
        });
      },
    },
  });
  await r.server.listen({ path: r.path });
  servers.push(r.server);
  return r;
}

const obsLine = (r: Rig, o = {}): string =>
  request(r.token, "a", "observe", MARKET, { ts: r.clock.now, ...o });
async function send(r: Rig, line: string | Buffer): Promise<Record<string, unknown>> {
  const t = await talk(r.path, line, 9_000);
  return firstLine(t.text);
}
function errorIs(res: Record<string, unknown>, code: string, preMac: boolean): void {
  assert.equal(res["ok"], false, JSON.stringify(res));
  assert.equal(res["error"], code, JSON.stringify(res));
  assert.equal(res["v"], 2);
  if (preMac)
    assert.equal(res["mac"], "", `an error before the MAC check carries mac "" (${code})`);
}

// ------------------------------------------------------------------------------------------------ happy path

describe("ipc v2: valid requests (§19.2 Response)", () => {
  it("observe: ok, the request's id echoed, result passed through, response MAC verifies", async () => {
    const r = await rig();
    const id = freshId();
    const t = await talk(r.path, obsLine(r, { id }));
    const res = firstLine(t.text);
    assert.equal(res["v"], 2);
    assert.equal(res["id"], id);
    assert.equal(res["ok"], true);
    assert.deepEqual(res["result"], OBS_RESULT);
    assert.equal(res["mac"], respMacOf(r.token, res));
    assert.ok(
      t.text.endsWith("\n") && t.text.indexOf("\n") === t.text.length - 1,
      "exactly one line",
    );
    assert.ok(Buffer.byteLength(t.text) <= 4096);
    assert.deepEqual(r.calls, [`observe:${MARKET}`]);
  });

  it("health: ok with MAC; sign: ok with {signature} and MAC", async () => {
    const r = await rig();
    const id = freshId();
    const h = await send(r, request(r.token, "a", "health", "", { id, ts: r.clock.now }));
    assert.equal(h["ok"], true);
    assert.equal(h["mac"], respMacOf(r.token, h));
    const id2 = freshId();
    const s = await send(
      r,
      request(r.token, "a", "sign", REPORT_HEX, { id: id2, ts: r.clock.now }),
    );
    assert.equal(s["ok"], true);
    assert.deepEqual(s["result"], { signature: "5a".repeat(64) });
    assert.equal(s["mac"], respMacOf(r.token, s));
  });

  it("sign refused by a check → ok:false, error refused, check named; the response MAC covers check (§19.7a)", async () => {
    const r = await rig({ sign: () => Promise.resolve({ refused: "outcome_lock" }) });
    const id = freshId();
    const s = await send(r, request(r.token, "a", "sign", REPORT_HEX, { id, ts: r.clock.now }));
    assert.equal(s["ok"], false);
    assert.equal(s["error"], "refused");
    assert.equal(s["check"], "outcome_lock");
    assert.equal(s["mac"], respMacOf(r.token, s));
    assert.notEqual(
      s["mac"],
      respMacOf(r.token, { ...s, check: "observation" }),
      "check is not covered",
    );
  });

  it("peerCheck returns ok in v1 (D42 seam)", async () => {
    const { peerCheck } = await ipc();
    const r = await rig();
    const sock = createConnection(r.path);
    await new Promise((res) => sock.once("connect", res));
    assert.equal(peerCheck(sock), "ok");
    sock.destroy();
  });
});

// ------------------------------------------------------------------------------------------------ framing

describe("ipc v2: framing and size (§19.2 Connection rules)", () => {
  it("a request of exactly 4096 bytes including LF is processed", async () => {
    const r = await rig();
    const line = obsLine(r);
    const padded = "{" + " ".repeat(4096 - Buffer.byteLength(line)) + line.slice(1);
    assert.equal(Buffer.byteLength(padded), 4096);
    const res = await send(r, padded);
    assert.equal(res["ok"], true, JSON.stringify(res));
  });

  it('4097 bytes → too_large, mac "", no effect', async () => {
    const r = await rig();
    const line = obsLine(r);
    const padded = "{" + " ".repeat(4097 - Buffer.byteLength(line)) + line.slice(1);
    assert.equal(Buffer.byteLength(padded), 4097);
    errorIs(await send(r, padded), "too_large", true);
    assert.deepEqual(r.calls, []);
  });

  it("§19.7b item 14: an over-long v1 line → too_large (size before version; never parsed)", async () => {
    const r = await rig();
    const v1 =
      JSON.stringify({
        v: 1,
        op: "observe",
        token: "0f".repeat(32),
        market: MARKET,
        pad: "x".repeat(5000),
      }) + "\n";
    assert.ok(Buffer.byteLength(v1) > 4096);
    errorIs(await send(r, v1), "too_large", true);
    // an over-long line that is not even JSON is too_large too
    errorIs(await send(r, "{" + "x".repeat(5000) + "\n"), "too_large", true);
    assert.deepEqual(r.calls, []);
  });

  it("bytes after the LF → bad_request, no effect", async () => {
    const r = await rig();
    errorIs(await send(r, obsLine(r) + obsLine(r)), "bad_request", true);
    errorIs(await send(r, obsLine(r) + "x"), "bad_request", true);
    assert.deepEqual(r.calls, []);
  });

  it("nothing sent: closed 5 s after accept with no reply and no effect", async () => {
    const r = await rig();
    const t = await talk(r.path, null, 9_000);
    assert.equal(t.timedOut, false, "the signer kept an idle connection open");
    assert.ok(t.closedAfterMs >= 4_500 && t.closedAfterMs <= 7_000, String(t.closedAfterMs));
    assert.deepEqual(r.calls, []);
  });

  it("a fifth concurrent connection is closed at once, with nothing written", async () => {
    const r = await rig();
    const idle: Socket[] = [];
    for (let i = 0; i < 4; i++) {
      const s = createConnection(r.path);
      await new Promise((res) => s.once("connect", res));
      idle.push(s);
    }
    const fifth = await talk(r.path, null, 3_000);
    for (const s of idle) s.destroy();
    assert.equal(fifth.timedOut, false, "the fifth connection was kept open");
    assert.equal(fifth.text, "", "busy must not even be written");
  });
});

// ------------------------------------------------------------------------------------------------ envelope

describe("ipc v2: envelope checks, each with no effect (§19.2 Checks, O28)", () => {
  const raw = (
    r: Rig,
    f: (o: Record<string, unknown>) => Record<string, unknown> | string,
  ): string => {
    const o = JSON.parse(obsLine(r)) as Record<string, unknown>;
    const x = f(o);
    return (typeof x === "string" ? x : JSON.stringify(x)) + "\n";
  };

  it("not JSON, not an object → bad_request", async () => {
    const r = await rig();
    for (const l of ["hello\n", "[]\n", "null\n", "\n", '{"v":2\n'])
      errorIs(await send(r, l), "bad_request", true);
    assert.deepEqual(r.calls, []);
  });

  it("an extra, a missing, a duplicate or a wrongly typed key → bad_request", async () => {
    const r = await rig();
    const cases = [
      raw(r, (o) => ({ ...o, extra: 1 })),
      raw(r, (o) => ({ ...o, token: "00".repeat(32) })),
      raw(r, (o) => {
        const c = { ...o };
        delete c["id"];
        return c;
      }),
      raw(r, (o) => JSON.stringify(o).replace('"v":2,', '"v":2,"v":2,')),
      raw(r, (o) => ({ ...o, ts: String(o["ts"]) })),
      raw(r, (o) => ({ ...o, ts: (o["ts"] as number) + 0.5 })),
      raw(r, (o) => ({ ...o, id: "AB".repeat(16) })),
      raw(r, (o) => ({ ...o, id: "ab".repeat(15) })),
      raw(r, (o) => ({ ...o, mac: (o["mac"] as string).toUpperCase() })),
      raw(r, (o) => ({ ...o, body: { market: MARKET, x: 1 } })),
      raw(r, (o) => ({ ...o, body: [] })),
    ];
    for (const c of cases) errorIs(await send(r, c), "bad_request", true);
    assert.deepEqual(r.calls, []);
  });

  it("v ≠ 2 → unsupported_version with supported [2]", async () => {
    const r = await rig();
    for (const v of [1, 3]) {
      const res = await send(r, obsLine(r, { v }));
      errorIs(res, "unsupported_version", true);
      assert.deepEqual(res["supported"], [2]);
    }
    assert.deepEqual(r.calls, []);
  });

  it("an op other than observe, sign, health → unknown_op (pins, latest, reset, export)", async () => {
    const r = await rig();
    for (const op of ["pins", "latest", "reset", "export_key", "force_sign", "debug"]) {
      const id = freshId();
      const ts = r.clock.now;
      const line = JSON.stringify({
        v: 2,
        op,
        signer: "a",
        id,
        ts,
        body: {},
        mac: reqMac(r.token, op, "a", id, ts, ""),
      });
      errorIs(await send(r, line + "\n"), "unknown_op", false);
    }
    assert.deepEqual(r.calls, []);
  });

  it("another signer's letter → wrong_signer", async () => {
    const r = await rig();
    errorIs(await send(r, obsLine(r, { signer: "b" })), "wrong_signer", false);
    errorIs(await send(r, obsLine(r, { signer: "d" })), "bad_request", true);
    assert.deepEqual(r.calls, []);
  });

  it("ts: ±30 s accepted, ±31 s → stale", async () => {
    const r = await rig();
    assert.equal((await send(r, obsLine(r, { ts: NOW - 30_000 })))["ok"], true);
    assert.equal((await send(r, obsLine(r, { ts: NOW + 30_000 })))["ok"], true);
    // stale comes after the MAC check (§19.7a item 6), so it carries a real response MAC
    for (const ts of [NOW - 31_000, NOW + 31_000]) {
      const res = await send(r, obsLine(r, { ts }));
      errorIs(res, "stale", false);
      assert.equal(res["mac"], respMacOf(r.token, res));
    }
    assert.equal(r.calls.length, 2);
  });

  it('MAC off by one bit, or made with another signer\'s token → unauthorized after ≥ 1 s, mac ""', async () => {
    const r = await rig();
    const good = JSON.parse(obsLine(r)) as Record<string, string>;
    const flipped = (parseInt(good["mac"]!.slice(-1), 16) ^ 1).toString(16);
    const bad1 = JSON.stringify({ ...good, mac: good["mac"]!.slice(0, -1) + flipped }) + "\n";
    const bad2 = obsLine(r, { macToken: r.other });
    const t0 = Date.now();
    const [a, b] = await Promise.all([send(r, bad1), send(r, bad2)]);
    assert.ok(Date.now() - t0 >= 950, "unauthorized must be answered after a fixed 1 s delay");
    errorIs(a, "unauthorized", true);
    errorIs(b, "unauthorized", true);
    // Never hint at the right MAC.
    assert.ok(!JSON.stringify(a).includes(good["mac"]!));
    assert.deepEqual(r.calls, []);
  });

  it("the same id again within 120 s → replay (the handler runs once); after 120 s it is accepted", async () => {
    const r = await rig();
    const id = freshId();
    assert.equal((await send(r, obsLine(r, { id })))["ok"], true);
    r.clock.now += 20_000;
    const rp = await send(r, obsLine(r, { id }));
    errorIs(rp, "replay", false);
    assert.equal(rp["mac"], respMacOf(r.token, rp));
    assert.equal(r.calls.length, 1);
    r.clock.now += 101_000;
    assert.equal((await send(r, obsLine(r, { id })))["ok"], true);
  });

  it("check order (§19.7a item 6): version first, then size, keys, MAC, timestamp, replay", async () => {
    const r = await rig();
    // v first: a v1-shaped request (it carried the token, so it has other keys) → unsupported_version
    const v1 = await send(
      r,
      JSON.stringify({ v: 1, op: "observe", token: "0f".repeat(32), market: MARKET }) + "\n",
    );
    errorIs(v1, "unsupported_version", true);
    assert.deepEqual(v1["supported"], [2]);
    errorIs(
      await send(r, obsLine(r, { v: 1, macToken: r.other, ts: NOW - 60_000 })),
      "unsupported_version",
      true,
    );
    // keys before MAC
    const extra = JSON.parse(obsLine(r, { macToken: r.other })) as Record<string, unknown>;
    errorIs(await send(r, JSON.stringify({ ...extra, x: 1 }) + "\n"), "bad_request", true);
    // MAC before timestamp: stale and a bad MAC → unauthorized
    errorIs(
      await send(r, obsLine(r, { ts: NOW - 60_000, macToken: r.other })),
      "unauthorized",
      true,
    );
    // MAC before replay
    const id = freshId();
    await send(r, obsLine(r, { id }));
    errorIs(await send(r, obsLine(r, { id, macToken: r.other })), "unauthorized", true);
    // timestamp before replay: a seen id with a stale ts → stale
    errorIs(await send(r, obsLine(r, { id, ts: NOW - 60_000 })), "stale", false);
    assert.equal(r.calls.length, 1);
  });
});

// ------------------------------------------------------------------------------------------------ rates

describe("ipc v2: rate limits per 60 s sliding window (§19.2 Rate limits)", () => {
  async function burst(
    r: Rig,
    op: "observe" | "sign" | "health",
    n: number,
  ): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    const arg = op === "observe" ? MARKET : op === "sign" ? REPORT_HEX : "";
    for (let i = 0; i < n; i++)
      out.push(await send(r, request(r.token, "a", op, arg, { ts: r.clock.now })));
    return out;
  }
  const limited = (r: Rig, res: Record<string, unknown>): void => {
    assert.equal(res["error"], "rate_limited", JSON.stringify(res));
    assert.ok(Number.isInteger(res["retry_after_s"]) && (res["retry_after_s"] as number) > 0);
    assert.equal(res["mac"], respMacOf(r.token, res), "the response MAC covers retry_after_s");
  };

  it("observe: 240 per minute pass, the 241st → rate_limited; 60 s later it passes again", async () => {
    const r = await rig();
    const res = await burst(r, "observe", 241);
    assert.ok(res.slice(0, 240).every((x) => x["ok"] === true));
    limited(r, res[240]!);
    assert.equal(r.calls.length, 240);
    r.clock.now += 60_001;
    assert.equal((await burst(r, "observe", 1))[0]!["ok"], true);
  });
  it("a rate-limited request's id is not recorded: the same id retried after the window → ok, not replay", async () => {
    const r = await rig();
    await burst(r, "health", 12);
    const id = freshId();
    const first = await send(r, request(r.token, "a", "health", "", { id, ts: r.clock.now }));
    limited(r, first);
    r.clock.now += 60_001;
    const again = await send(r, request(r.token, "a", "health", "", { id, ts: r.clock.now }));
    assert.equal(again["ok"], true, JSON.stringify(again));
  });
  it("sign: 20 per minute pass, the 21st → rate_limited (the handler is not called)", async () => {
    const r = await rig();
    const res = await burst(r, "sign", 21);
    assert.ok(res.slice(0, 20).every((x) => x["ok"] === true));
    limited(r, res[20]!);
    assert.equal(r.calls.length, 20);
  });
  it("health: 12 per minute pass, the 13th → rate_limited", async () => {
    const r = await rig();
    const res = await burst(r, "health", 13);
    assert.ok(res.slice(0, 12).every((x) => x["ok"] === true));
    limited(r, res[12]!);
  });
  it("more than 20 wrong_signer/replay/unauthorized in a minute → one ipc_unauthorized alert per day", async () => {
    const r = await rig();
    for (let i = 0; i < 20; i++) await send(r, obsLine(r, { signer: "b" }));
    assert.deepEqual(
      r.alerts.filter((a) => a.startsWith("ipc_unauthorized")),
      [],
    );
    for (let i = 0; i < 10; i++) await send(r, obsLine(r, { signer: "c" }));
    const al = r.alerts.filter((a) => a.startsWith("ipc_unauthorized"));
    assert.equal(al.length, 1, r.alerts.join(","));
    assert.match(al[0]!, /^ipc_unauthorized\|ipc_unauthorized:a:2026-12-13$/);
  });
});

// ------------------------------------------------------------------------------------------------ O27

describe("ipc v2: no key material, token, path or RPC URL in any reply (O27)", () => {
  it("a small fuzzer of malformed and valid requests: no reply contains the token or a path", async () => {
    const r = await rig();
    const replies: string[] = [];
    const seeds = [
      obsLine(r),
      obsLine(r, { v: 1 }),
      obsLine(r, { signer: "b" }),
      obsLine(r, { macToken: r.other }),
      request(r.token, "a", "health", "", { ts: NOW }),
      request(r.token, "a", "sign", REPORT_HEX, { ts: NOW }),
    ];
    const lines: string[] = [];
    for (let i = 0; i < 24; i++) {
      const base = seeds[i % seeds.length]!;
      const j = (i * 7919) % (base.length - 1);
      lines.push(
        i < seeds.length
          ? base
          : base.slice(0, j) + String.fromCharCode(33 + ((i * 37) % 90)) + base.slice(j + 1),
      );
    }
    // Four at a time (the connection cap); unauthorized replies take 1 s each.
    for (let i = 0; i < lines.length; i += 4)
      replies.push(
        ...(await Promise.all(lines.slice(i, i + 4).map((l) => talk(r.path, l, 9_000)))).map(
          (t) => t.text,
        ),
      );
    const needles = [
      r.token.toString("hex"),
      r.token.toString("base64"),
      r.path,
      "/run/",
      "credentials",
      "http://",
      "https://",
    ];
    for (const t of replies) {
      assert.ok(Buffer.byteLength(t) <= 4096);
      for (const n of needles) assert.ok(!t.includes(n), `reply leaks ${n}: ${t}`);
    }
  });
});
