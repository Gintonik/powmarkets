// Shared assertions for the scripts/devnet-oracle-system.sh tests (oracle/test/unit/install/oracle-system-*.test.ts).
// Every run goes through run() below, which also checks, on EVERY subcommand: G7 (root never names a keys/ path),
// and that nothing key-shaped is ever printed (a 128-hex string, a 64-integer array, an IPC token, the .env).
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { KEY_ARRAY_RE, sudoTarget } from "../../../services/common/test/helpers/fake-repo.ts";
import {
  DOTENV_MARKER,
  FAKE_API_KEY,
  INSTANCES,
  type OracleRepo,
  type RunResult,
  type StubCall,
} from "./oracle-install.ts";

export function show(r: RunResult): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)} signal ${String(r.signal)}\n--- output\n${r.output}\n--- calls\n${calls}`;
}
export function assertOk(r: RunResult): void {
  assert.equal(r.signal, null, `timed out / killed\n${show(r)}`);
  assert.equal(r.status, 0, show(r));
}
export function assertRefused(r: RunResult, why?: RegExp): void {
  assert.equal(r.signal, null, `timed out / killed (not a refusal)\n${show(r)}`);
  assert.ok(r.status !== null && r.status !== 0, `expected a non-zero exit\n${show(r)}`);
  const real = r.output
    .split("\n")
    .filter(
      (l) => !/\/dev\/tcp\/|^bash: connect:|^curl: \((7|28)\)|connect: Permission denied/.test(l),
    )
    .join("\n");
  assert.ok(
    !/Operation not permitted|absolute path to a stubbed command|unprefixed system path|npm stub:|STUB_BIN is not set/i.test(
      real,
    ),
    `failed on a real system path or a stub misuse, not a refusal\n${show(r)}`,
  );
  if (why) assert.match(r.output, why, show(r));
}
export const by = (calls: StubCall[], cmd: string) => calls.filter((c) => c.cmd === cmd);
export const read = (p: string) => readFileSync(p, "utf8");
export const mode = (p: string) => statSync(p).mode & 0o777;
export const sudoBase = (c: StubCall) => (sudoTarget(c)[0] ?? "").split("/").pop() ?? "";

/** The IPC tokens now in the fake credstore (to prove they are never printed or passed in argv). */
export function tokens(repo: OracleRepo): string[] {
  const out: string[] = [];
  for (const i of INSTANCES) {
    const p = join(repo.sys.credstore, `oracle-ipc-token-${i}`);
    if (existsSync(p)) out.push(read(p).trim());
  }
  return out;
}

/** Nothing key-shaped in the output; no token, no .env value, no key bytes. */
export function assertNoKeyShapes(repo: OracleRepo, r: RunResult, extra: string[] = []): void {
  assert.doesNotMatch(r.output, /[0-9a-fA-F]{128}/, `printed a 128-hex string\n${show(r)}`);
  assert.doesNotMatch(r.output, KEY_ARRAY_RE, `printed a 64-integer array\n${show(r)}`);
  for (const v of [DOTENV_MARKER, FAKE_API_KEY, ...tokens(repo), ...extra])
    assert.ok(
      v === "" || !r.output.includes(v),
      `printed a secret value (${v.slice(0, 8)}…)\n${show(r)}`,
    );
  for (const i of INSTANCES) {
    const k = repo.signers[i];
    assert.ok(!r.output.includes(k.json.slice(1, 60)), `printed key bytes of signer ${i}`);
    assert.ok(
      !r.output.includes(Buffer.from(k.secret.slice(0, 32)).toString("hex")),
      `printed signer ${i}'s seed`,
    );
  }
}

/** G7: no command run through sudo names a path under keys/, and none runs inside keys/. */
export function assertRootNeverOpensKeys(repo: OracleRepo, calls: StubCall[]): void {
  const keyDir = join(repo.root, "keys");
  for (const c of by(calls, "sudo")) {
    assert.ok(!c.cwd.startsWith(keyDir), `sudo ran inside keys/: ${c.args.join(" ")}`);
    const t = sudoTarget(c);
    const b = (t[0] ?? "").split("/").pop();
    if (b === "systemd-run" || b === "nsenter") continue; // in-sandbox probes of keys/ invisibility
    for (const a of t) {
      if (a.includes("*")) continue; // a find pattern for key-like files, not a path
      assert.ok(
        !a.startsWith(keyDir) && !/(^|[\s/'"=])keys(\/|$)/.test(a),
        `root opens a key path: sudo ${t.join(" ")}`,
      );
    }
  }
}

/**
 * Guardrail (§19.5): syscalls of the whole process tree (strace, run with { trace: true }) that open, stat, list,
 * rename or unlink keys/oracle-*, or open the keys/ directory for listing. execve lines (argv text) do not count.
 */
export function keysTouched(r: RunResult): string[] {
  assert.ok(r.trace.length > 0, "no strace output (run with { trace: true })");
  return r.trace.filter(
    (l) =>
      !/\bexecve(at)?\(/.test(l) &&
      (/"[^"]*keys\/oracle-[^"]*"/.test(l) || /"(?:[^"]*\/)?keys\/?",[^)]*O_DIRECTORY/.test(l)),
  );
}
export function keeperInstallerCalls(r: RunResult): StubCall[] {
  return by(r.calls, "devnet-services-system.sh");
}

/** Runs a subcommand and checks the every-run rules (G7, nothing key-shaped printed). */
export function run(
  repo: OracleRepo,
  args: string[],
  env: Record<string, string | undefined> = {},
  opts: { trace?: boolean; timeoutMs?: number; cwd?: string } = {},
): RunResult {
  const r = repo.run(args, env, opts);
  assertNoKeyShapes(repo, r);
  assertRootNeverOpensKeys(repo, r.calls);
  // The keeper installer is never run as root (it uses sudo itself and must see the user's repo and HOME).
  for (const c of by(r.calls, "sudo"))
    assert.ok(
      !/devnet-services-system/.test(sudoTarget(c).join(" ")),
      `keeper installer run through sudo`,
    );
  // The chain read runs as the user, never through sudo.
  for (const c of by(r.calls, "sudo"))
    assert.ok(!/open-manual\.(ts|js)/.test(sudoTarget(c).join(" ")), `chain read run through sudo`);
  return r;
}

export function assertNothingInstalled(repo: OracleRepo): void {
  assert.ok(!existsSync(repo.sys.opt), "/opt/pow-oracle left installed");
  assert.ok(!existsSync(repo.sys.optNew), "/opt/pow-oracle.new left behind");
  for (const u of [
    "pow-oracle-signer@.service",
    "pow-oracle-signer@.socket",
    "pow-oracle-key@.service",
    "pow-oracle-key@.socket",
  ])
    assert.ok(!existsSync(join(repo.sys.units, u)), `${u} left installed`);
  for (const k of ["signer", "key", "signersock", "keysock"])
    for (const i of INSTANCES) {
      const p = `${repo.log}.state.${k}_${i}`;
      const st = existsSync(p) ? read(p).trim() : "inactive";
      assert.notEqual(st, "active", `${k}_${i} left running`);
    }
}

/** creds (tokens) then creds --oracle-keys --confirm: the six credentials, as the run steps do. */
export function withCredentials(repo: OracleRepo): void {
  assertOk(run(repo, ["creds"]));
  assertOk(run(repo, ["creds", "--oracle-keys", "--confirm"]));
}
