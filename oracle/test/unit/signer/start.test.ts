// Milestone S, checker start (docs/oracle.md §19.1 "Start order" steps 1, 2, 5, 8, 9; §14.2 env; §19.3 "Test
// seams"; O29). The first two steps are checked on a real child process (`node oracle/src/signer/main.ts`, clean
// env, no network): exit 2, exactly one `signer_refused` line, nothing listened on, no secret echoed. The env rules
// that need the cluster are checked on `signer/settings.ts`.
//
// ASSUMED INTERFACE:
//   // oracle/src/signer/settings.ts (refusals are RefusalError from services/common/src/refusal.ts, exitCode 2)
//   export function assertNoKeyInEnv(env: Record<string, string | undefined>): void;   // code "env_key"
//   export function parseSignerEnv(env: Record<string, string | undefined>): SignerSettings; // code "env" | "key"
//   export function assertTestSeamsAllowed(s: SignerSettings, cluster: "devnet" | "localnet"): void; // code "env"
//   export function loadIpcToken(path: string): Uint8Array;  // 32 bytes from 64 lowercase hex (+ one optional LF)
//   interface SignerSettings { index: 0 | 1 | 2; letter: "a" | "b" | "c"; marketScanS: number; httpTimeoutMs: number;
//     listen: { kind: "systemd" } | { kind: "path"; path: string }; fetchFixtures: string | null;
//     testNowOffsetMs: number | null; keydSocket: string; tokenPath: string; stateDir: string; ... }
//   Required env: RPC_URL, ORACLE_SIGNER_INDEX, ORACLE_IPC_TOKEN, ORACLE_LISTEN, ORACLE_KEYD_SOCKET.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { load, makeKey, makeToken } from "../../helpers/signer.ts";

const MAIN = join(ORACLE_SRC, "signer", "main.ts");

interface Settings {
  index: number;
  letter: string;
  marketScanS: number;
  httpTimeoutMs: number;
  listen: { kind: string; path?: string };
  fetchFixtures: string | null;
}
interface SettingsModule {
  assertNoKeyInEnv: (env: Record<string, string | undefined>) => void;
  parseSignerEnv: (env: Record<string, string | undefined>) => Settings;
  assertTestSeamsAllowed: (s: Settings, cluster: "devnet" | "localnet") => void;
  loadIpcToken: (path: string) => Uint8Array;
}
const settings = (): Promise<SettingsModule> =>
  load<SettingsModule>(new URL("../../../src/signer/settings.ts", import.meta.url));

function runMain(env: Record<string, string | undefined>): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [MAIN], {
    env: { PATH: process.env.PATH, ...env },
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 20_000,
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}
const refusedLines = (out: string): string[] =>
  out.split("\n").filter((l) => l.includes("signer_refused"));

const KEY_SHAPES: [string, () => string][] = [
  ["a JSON array of 64 integers", () => makeKey().fileText],
  ["88 base58 characters", () => "5K".repeat(44)],
  ["128 hex characters", () => "c3".repeat(64)],
];

describe("signer main: start order steps 1–2 on a real process (exit 2, one signer_refused line)", () => {
  it("1: a TLS-weakening env is refused first, even when the env also holds a key", () => {
    const listen = join(makeTmpDir("pow-start"), "s.sock");
    const secret = makeKey().fileText;
    const r = runMain({ NODE_TLS_REJECT_UNAUTHORIZED: "0", LEAK: secret, ORACLE_LISTEN: listen });
    assert.equal(r.status, 2, r.out);
    const lines = refusedLines(r.out);
    assert.equal(lines.length, 1, r.out);
    assert.ok(lines[0]!.includes("NODE_TLS_REJECT_UNAUTHORIZED"), lines[0]);
    assert.ok(
      !lines[0]!.includes("env_key"),
      "TLS (step 1) must be checked before the key scan (step 2)",
    );
    assert.ok(!r.out.includes(secret), "the key value was echoed");
    assert.equal(existsSync(listen), false, "listened despite the refusal");
  });
  it("1: a proxy variable is refused (assertTlsEnv)", () => {
    const r = runMain({ HTTPS_PROXY: "http://127.0.0.1:3128" });
    assert.equal(r.status, 2, r.out);
    assert.equal(refusedLines(r.out).length, 1, r.out);
    assert.ok(refusedLines(r.out)[0]!.includes("HTTPS_PROXY"));
  });
  for (const [shape, value] of KEY_SHAPES)
    it(`2: an env value that is ${shape} → env_key, the value never printed`, () => {
      const v = value();
      const listen = join(makeTmpDir("pow-start"), "s.sock");
      const r = runMain({ SOME_SETTING: v, ORACLE_LISTEN: listen });
      assert.equal(r.status, 2, r.out);
      const lines = refusedLines(r.out);
      assert.equal(lines.length, 1, r.out);
      assert.ok(lines[0]!.includes("env_key"), lines[0]);
      assert.ok(!r.out.includes(v), "the key-shaped value was echoed");
      assert.equal(existsSync(listen), false);
    });
});

describe("signer settings: env key scan (§19.1 step 2)", () => {
  for (const [shape, value] of KEY_SHAPES)
    it(`${shape} → env_key`, async () => {
      const { assertNoKeyInEnv } = await settings();
      assert.throws(
        () => {
          assertNoKeyInEnv({ RPC_URL: "https://api.devnet.solana.com", X: value() });
        },
        (e: unknown) => (e as { code?: string }).code === "env_key",
      );
    });
  it("ordinary values pass: URLs, paths, indexes, a 63-integer array", async () => {
    const { assertNoKeyInEnv } = await settings();
    assertNoKeyInEnv({
      RPC_URL: "https://api.devnet.solana.com",
      ORACLE_SIGNER_INDEX: "0",
      ORACLE_IPC_TOKEN: "/run/credentials/pow-oracle-signer@a.service/oracle-ipc-token-a",
      ORACLE_STATE_DIR: "/var/lib/pow-oracle-signer-a",
      PATH: "/usr/bin:/bin",
      ARR63: JSON.stringify(Array.from({ length: 63 }, (_, i) => i)),
    });
  });
});

describe("signer settings: env (§14.2, §19.1 steps 5, 8, 9; §19.3 test seams)", () => {
  const base = (
    over: Record<string, string | undefined> = {},
  ): Record<string, string | undefined> => ({
    RPC_URL: "http://127.0.0.1:8899",
    ORACLE_SIGNER_INDEX: "0",
    ORACLE_IPC_TOKEN: "/run/credentials/pow-oracle-signer@a.service/oracle-ipc-token-a",
    ORACLE_LISTEN: "systemd",
    ORACLE_KEYD_SOCKET: "/run/pow-oracle-key-a/key.sock",
    ORACLE_STATE_DIR: "/var/lib/pow-oracle-signer-a",
    ...over,
  });
  const refuses = async (env: Record<string, string | undefined>, code: string): Promise<void> => {
    const { parseSignerEnv } = await settings();
    assert.throws(
      () => parseSignerEnv(env),
      (e: unknown) =>
        (e as { code?: string; exitCode?: number }).code === code &&
        (e as { exitCode?: number }).exitCode === 2,
    );
  };
  it("defaults: scan 600 s, HTTP timeout 30000 ms; index 0 → letter a", async () => {
    const s = (await settings()).parseSignerEnv(base());
    assert.equal(s.marketScanS, 600);
    assert.equal(s.httpTimeoutMs, 30_000);
    assert.equal(s.index, 0);
    assert.equal(s.letter, "a");
    assert.deepEqual(s.listen, { kind: "systemd" });
  });
  it("ORACLE_SIGNER_KEYPAIR set at all → refusal key (the checker loads no key)", async () => {
    await refuses(base({ ORACLE_SIGNER_KEYPAIR: "/run/credentials/x/oracle-signer-a-key" }), "key");
  });
  it("ORACLE_SIGNER_INDEX must be 0, 1 or 2", async () => {
    for (const v of ["3", "-1", "a", "", "01"])
      await refuses(base({ ORACLE_SIGNER_INDEX: v }), "env");
    const { parseSignerEnv } = await settings();
    assert.equal(parseSignerEnv(base({ ORACLE_SIGNER_INDEX: "2" })).letter, "c");
  });
  it("ORACLE_MARKET_SCAN_S 60–3600; ORACLE_HTTP_TIMEOUT_MS 5000–60000", async () => {
    const { parseSignerEnv } = await settings();
    assert.equal(parseSignerEnv(base({ ORACLE_MARKET_SCAN_S: "60" })).marketScanS, 60);
    assert.equal(parseSignerEnv(base({ ORACLE_MARKET_SCAN_S: "3600" })).marketScanS, 3600);
    await refuses(base({ ORACLE_MARKET_SCAN_S: "59" }), "env");
    await refuses(base({ ORACLE_MARKET_SCAN_S: "3601" }), "env");
    assert.equal(parseSignerEnv(base({ ORACLE_HTTP_TIMEOUT_MS: "5000" })).httpTimeoutMs, 5000);
    await refuses(base({ ORACLE_HTTP_TIMEOUT_MS: "4999" }), "env");
    await refuses(base({ ORACLE_HTTP_TIMEOUT_MS: "60001" }), "env");
  });
  it("ORACLE_LISTEN: systemd or an absolute path; a relative path is refused", async () => {
    const { parseSignerEnv } = await settings();
    assert.deepEqual(parseSignerEnv(base({ ORACLE_LISTEN: "/tmp/s.sock" })).listen, {
      kind: "path",
      path: "/tmp/s.sock",
    });
    await refuses(base({ ORACLE_LISTEN: "s.sock" }), "env");
    await refuses(base({ ORACLE_LISTEN: undefined }), "env");
  });
  it("test seams are refused on devnet, accepted on localnet: fixtures, path listener, now offset", async () => {
    const { parseSignerEnv, assertTestSeamsAllowed } = await settings();
    const seams = [
      { ORACLE_FETCH_FIXTURES: "/tmp/fixtures" },
      { ORACLE_LISTEN: "/tmp/s.sock" },
      { ORACLE_TEST_NOW_OFFSET_MS: "301000" },
    ];
    for (const over of seams) {
      const s = parseSignerEnv(base(over));
      assertTestSeamsAllowed(s, "localnet");
      assert.throws(
        () => {
          assertTestSeamsAllowed(s, "devnet");
        },
        (e: unknown) => (e as { exitCode?: number }).exitCode === 2,
        JSON.stringify(over),
      );
    }
    assertTestSeamsAllowed(parseSignerEnv(base()), "devnet"); // production settings pass
  });
});

describe("signer settings: the IPC token credential (§19.1 'The IPC token')", () => {
  const write = (text: string, mode = 0o400): string => {
    const p = join(makeTmpDir("pow-token"), "oracle-ipc-token-a");
    writeFileSync(p, text);
    chmodSync(p, mode);
    return p;
  };
  it("64 lowercase hex, with or without one final LF → the 32 bytes", async () => {
    const { loadIpcToken } = await settings();
    const t = makeToken();
    assert.deepEqual(Buffer.from(loadIpcToken(write(t.fileText))), t.bytes);
    assert.deepEqual(Buffer.from(loadIpcToken(write(t.hex))), t.bytes);
  });
  it("uppercase, 63/65 hex, CRLF, two LFs, spaces, mode 0644 → refused (exit 2), token never in the message", async () => {
    const { loadIpcToken } = await settings();
    const t = makeToken();
    for (const [text, mode] of [
      [t.hex.toUpperCase(), 0o400],
      [t.hex.slice(1), 0o400],
      [t.hex + "a", 0o400],
      [t.hex + "\r\n", 0o400],
      [t.hex + "\n\n", 0o400],
      [` ${t.hex}`, 0o400],
      [t.fileText, 0o644],
    ] as const)
      assert.throws(
        () => loadIpcToken(write(text, mode)),
        (e: unknown) =>
          (e as { exitCode?: number }).exitCode === 2 && !String(e).includes(t.hex.slice(0, 16)),
        JSON.stringify(text.slice(0, 8)),
      );
  });
});
