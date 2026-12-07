// Review round 3 (services/REVIEW-3-DECISIONS.md F17, F18): loadKeypairFile(path, opts) load
// sequence — credentials directory validation, open once (O_RDONLY | O_NONBLOCK) + fstat, real
// path from /proc/self/fd, E8 containment, modes and owners — tested through loadKeypairFile with
// the opts seam (credentialsDirPattern, credentialsDirOwner, getuid).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, chownSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { Keypair } from "@solana/web3.js";
import { RefusalError } from "../../src/refusal.ts";
import { SERVICES_ROOT } from "../helpers/env.ts";
import { writeKeypair } from "../helpers/keys.ts";
import { credOpts, loadKeypairWithOpts, withCredsDir } from "../helpers/key-opts.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const NOT_CREDS = "CREDENTIALS_DIRECTORY is not a systemd credentials directory";
const NOT_REGULAR = "not a regular file";
const uid = process.getuid?.() ?? 0;
const isRoot = uid === 0;

function refused(fn: () => unknown, msg?: string): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
    assert.equal(e.code, "key");
    assert.equal(e.exitCode, 2);
    if (msg !== undefined) assert.ok(e.message.includes(msg), `message: ${e.message}`);
    return true;
  });
}

function loads(path: string, kp: Keypair, opts = {}): void {
  assert.ok(loadKeypairWithOpts(path, opts).publicKey.equals(kp.publicKey));
}

// ---------------------------------------------------------------- 1. credentials directory

describe("F17 step 1: CREDENTIALS_DIRECTORY must be a systemd credentials directory", () => {
  it("F18: CREDENTIALS_DIRECTORY=/ is refused (even though every path is inside /)", () => {
    const kf = writeKeypair(makeTmpDir("f18-root"), "k", Keypair.generate(), 0o600);
    withCredsDir("/", () => {
      refused(() => loadKeypairWithOpts(kf.path), NOT_CREDS);
    });
  });

  it("F18: CREDENTIALS_DIRECTORY=/etc is refused", () => {
    const kf = writeKeypair(makeTmpDir("f18-etc"), "k", Keypair.generate(), 0o600);
    withCredsDir("/etc", () => {
      refused(() => loadKeypairWithOpts(kf.path), NOT_CREDS);
    });
  });

  it("F18: a relative CREDENTIALS_DIRECTORY is refused (default pattern and a permissive pattern)", () => {
    const cred = makeTmpDir("f18-rel");
    const kf = writeKeypair(cred, "k", Keypair.generate(), 0o600);
    const rel = relative(process.cwd(), cred);
    assert.ok(!rel.startsWith("/"), rel);
    withCredsDir(rel, () => {
      refused(() => loadKeypairWithOpts(kf.path), NOT_CREDS);
      refused(
        () =>
          loadKeypairWithOpts(kf.path, { credentialsDirPattern: /.*/, credentialsDirOwner: uid }),
        NOT_CREDS,
      );
    });
  });

  it("F18: a dir that does not match /run/credentials/<unit> is refused without opts, even with the key inside", () => {
    const cred = makeTmpDir("f18-nomatch");
    const kf = writeKeypair(cred, "k", Keypair.generate(), 0o600);
    withCredsDir(cred, () => {
      refused(() => loadKeypairWithOpts(kf.path), NOT_CREDS);
    });
  });

  for (const bad of [
    "/run/credentials",
    "/run/credentials/",
    "/run/credentials/a/b",
    "/run/credentialsX/a",
  ]) {
    it(`F17: default pattern refuses ${bad}`, () => {
      const kf = writeKeypair(makeTmpDir("f18-pat"), "k", Keypair.generate(), 0o600);
      withCredsDir(bad, () => {
        refused(() => loadKeypairWithOpts(kf.path), NOT_CREDS);
      });
    });
  }

  it("F17: a CREDENTIALS_DIRECTORY reached through a symlink is refused (realpath must equal itself)", () => {
    const real = makeTmpDir("f18-real");
    writeKeypair(real, "k", Keypair.generate(), 0o600);
    const link = join(makeTmpDir("f18-linkdir"), "creds");
    symlinkSync(real, link);
    withCredsDir(link, () => {
      refused(() => loadKeypairWithOpts(join(link, "k.json"), credOpts(link)), NOT_CREDS);
    });
  });

  for (const m of [0o770, 0o720, 0o702, 0o777, 0o730]) {
    it(`F18: a group- or world-writable credentials directory (mode ${m.toString(8)}) is refused`, () => {
      const cred = makeTmpDir("f18-wdir");
      const kf = writeKeypair(cred, "k", Keypair.generate(), 0o600);
      chmodSync(cred, m);
      withCredsDir(cred, () => {
        refused(() => loadKeypairWithOpts(kf.path, credOpts(cred)), NOT_CREDS);
      });
    });
  }

  it("F17: a credentials directory not owned by credentialsDirOwner is refused (default owner is root)", () => {
    const cred = makeTmpDir("f18-owner");
    const kf = writeKeypair(cred, "k", Keypair.generate(), 0o600);
    withCredsDir(cred, () => {
      refused(
        () => loadKeypairWithOpts(kf.path, credOpts(cred, { credentialsDirOwner: uid + 1 })),
        NOT_CREDS,
      );
      if (!isRoot) {
        const { credentialsDirPattern } = credOpts(cred);
        refused(() => loadKeypairWithOpts(kf.path, { credentialsDirPattern }), NOT_CREDS);
      }
    });
  });

  it("F17: a CREDENTIALS_DIRECTORY that is a file is refused", () => {
    const d = makeTmpDir("f18-file");
    const kf = writeKeypair(d, "k", Keypair.generate(), 0o600);
    withCredsDir(kf.path, () => {
      refused(() => loadKeypairWithOpts(kf.path, credOpts(kf.path)), NOT_CREDS);
    });
  });

  it("F17: control — a valid credentials dir (via opts) loads 0600, 0400 and 0440 keys of the service user inside it", () => {
    const cred = makeTmpDir("f18-ok");
    withCredsDir(cred, () => {
      for (const m of [0o600, 0o400, 0o440]) {
        const kf = writeKeypair(cred, `k${m.toString(8)}`, Keypair.generate(), m);
        loads(kf.path, kf.keypair, credOpts(cred));
      }
    });
  });

  it("F17: an empty CREDENTIALS_DIRECTORY counts as unset", () => {
    const kf = writeKeypair(makeTmpDir("f18-empty"), "k", Keypair.generate(), 0o600);
    withCredsDir("", () => {
      loads(kf.path, kf.keypair);
    });
  });
});

// ---------------------------------------------------------------- 2. open once, regular files only

describe("F17 step 2: open once with O_NONBLOCK, fstat, regular files only", () => {
  it("F18: a FIFO is refused promptly (no hang)", () => {
    const d = makeTmpDir("f18-fifo");
    const fifo = join(d, "keeper.json");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    const keysUrl = pathToFileURL(join(SERVICES_ROOT, "common/src/keys.ts")).href;
    const script =
      `const { loadKeypairFile } = await import(${JSON.stringify(keysUrl)});\n` +
      `try { loadKeypairFile(${JSON.stringify(fifo)}); console.log(JSON.stringify({ loaded: true })); }\n` +
      `catch (e) { console.log(JSON.stringify({ code: e.code, exitCode: e.exitCode, message: String(e.message) })); }\n`;
    const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 15_000,
      env,
    });
    assert.equal(r.signal, null, `loadKeypairFile hung on a FIFO (killed after 15 s)\n${r.stderr}`);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as {
      code?: string;
      exitCode?: number;
      message?: string;
      loaded?: boolean;
    };
    assert.equal(out.loaded, undefined, "a FIFO loaded");
    assert.equal(out.code, "key");
    assert.equal(out.exitCode, 2);
    assert.ok(out.message?.includes(NOT_REGULAR), `message: ${String(out.message)}`);
  });

  it("F17: a directory as key path is refused as not a regular file", () => {
    const d = makeTmpDir("f18-dirkey");
    const sub = join(d, "keeper.json");
    mkdirSync(sub, { mode: 0o700 });
    chmodSync(sub, 0o700);
    refused(() => loadKeypairWithOpts(sub), NOT_REGULAR);
  });

  it("F17: a character device as key path is refused as not a regular file", () => {
    refused(() => loadKeypairWithOpts("/dev/null"), NOT_REGULAR);
  });
});

// ---------------------------------------------------------------- 3/4. real path, E8

describe("F17 steps 3–4: real path from the open fd must be inside the credentials dir (E8)", () => {
  it("E8/F18: a key outside a valid credentials dir is refused", () => {
    const cred = makeTmpDir("f18-e8");
    const kf = writeKeypair(makeTmpDir("f18-e8-out"), "k", Keypair.generate(), 0o600);
    withCredsDir(cred, () => {
      refused(() => loadKeypairWithOpts(kf.path, credOpts(cred)));
    });
  });

  for (const m of [0o600, 0o400, 0o440]) {
    it(`F18: a symlink inside the credentials dir pointing outside it (target mode ${m.toString(8)}) is refused`, () => {
      const cred = makeTmpDir("f18-link");
      const outside = writeKeypair(makeTmpDir("f18-link-out"), "k", Keypair.generate(), m);
      const link = join(cred, "keeper-key");
      symlinkSync(outside.path, link);
      withCredsDir(cred, () => {
        refused(() => loadKeypairWithOpts(link, credOpts(cred)));
      });
    });
  }

  it("F17: control — a symlink inside the credentials dir to a file inside it loads", () => {
    const cred = makeTmpDir("f18-link-in");
    const kf = writeKeypair(cred, "real", Keypair.generate(), 0o600);
    const link = join(cred, "keeper-key");
    symlinkSync(kf.path, link);
    withCredsDir(cred, () => {
      loads(link, kf.keypair, credOpts(cred));
    });
  });
});

// ---------------------------------------------------------------- 5. owners and modes

describe("F17 step 5: owner and mode, with getuid stubbed", () => {
  it("F18 wiring: a key owned by the test user but seen as foreign (stubbed getuid) is refused", () => {
    const kf = writeKeypair(makeTmpDir("f18-foreign"), "k", Keypair.generate(), 0o600);
    withCredsDir(undefined, () => {
      refused(() => loadKeypairWithOpts(kf.path, { getuid: () => uid + 1 }));
      loads(kf.path, kf.keypair, { getuid: () => uid });
    });
  });

  it("F18 wiring: a foreign 0440 key inside the credentials dir is refused (it is not root-owned)", () => {
    const cred = makeTmpDir("f18-foreign-cred");
    const kf = writeKeypair(cred, "k", Keypair.generate(), 0o440);
    withCredsDir(cred, () => {
      refused(() => loadKeypairWithOpts(kf.path, credOpts(cred, { getuid: () => uid + 1 })));
      loads(kf.path, kf.keypair, credOpts(cred, { getuid: () => uid }));
    });
  });

  it("F17: a service-user 0440 key outside any credentials dir is refused", () => {
    const kf = writeKeypair(makeTmpDir("f18-440-out"), "k", Keypair.generate(), 0o440);
    withCredsDir(undefined, () => {
      refused(() => loadKeypairWithOpts(kf.path, { getuid: () => uid }));
    });
  });

  // Root-owned files can only be made by root; the pure rule is covered by ownershipOk in
  // keys.test.ts. As root these run end to end with getuid stubbed to a DynamicUser uid.
  const rootOnly = { skip: isRoot ? false : "needs root to create a root-owned key file" };
  for (const [m, ok] of [
    [0o600, false],
    [0o400, false],
    [0o440, true],
  ] as const) {
    it(
      `F18: root-owned ${m.toString(8)} inside the credentials dir is ${ok ? "accepted" : "refused"}`,
      rootOnly,
      () => {
        const cred = makeTmpDir("f18-root-owned");
        const kf = writeKeypair(cred, "k", Keypair.generate(), m);
        chownSync(kf.path, 0, 0);
        const opts = {
          credentialsDirPattern: credOpts(cred).credentialsDirPattern,
          getuid: () => 61234,
        };
        withCredsDir(cred, () => {
          if (ok) loads(kf.path, kf.keypair, opts);
          else refused(() => loadKeypairWithOpts(kf.path, opts));
        });
      },
    );
  }
});

// ---------------------------------------------------------------- opts are tests-only

describe("F17: opts is a test seam only", () => {
  function srcFiles(dir: string): string[] {
    const out: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) out.push(...srcFiles(p));
      else if (/\.(ts|js|mts|cts)$/.test(e.name)) out.push(p);
    }
    return out;
  }

  /** Top-level argument count of each loadKeypairFile( ... ) call (definitions excluded). */
  function callArgCounts(text: string): number[] {
    const counts: number[] = [];
    const re = /loadKeypairFile\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const before = text.slice(Math.max(0, m.index - 20), m.index);
      if (/function\s+$/.test(before)) continue;
      let depth = 1;
      let i = m.index + m[0].length;
      let args = 0;
      let sawToken = false;
      let quote: string | null = null;
      for (; i < text.length && depth > 0; i++) {
        const c = text[i]!;
        if (quote !== null) {
          if (c === "\\") i++;
          else if (c === quote) quote = null;
          continue;
        }
        if (c === '"' || c === "'" || c === "`") {
          quote = c;
          sawToken = true;
        } else if ("([{".includes(c)) {
          depth++;
          sawToken = true;
        } else if (")]}".includes(c)) {
          depth--;
        } else if (c === "," && depth === 1) {
          args++;
          sawToken = false;
        } else if (!/\s/.test(c)) {
          sawToken = true;
        }
      }
      counts.push(sawToken ? args + 1 : args);
    }
    return counts;
  }

  it("F17: the call parser counts arguments (self-check)", () => {
    assert.deepEqual(
      callArgCounts("loadKeypairFile(a); loadKeypairFile(f(x, y), { a: 1 });"),
      [1, 2],
    );
    assert.deepEqual(
      callArgCounts("export function loadKeypairFile(path: string, opts = {}) {}"),
      [],
    );
    assert.deepEqual(callArgCounts("loadKeypairFile(\n  p,\n)"), [1]);
  });

  it("F17: no file under services/*/src passes a second argument to loadKeypairFile", () => {
    const offenders: string[] = [];
    let calls = 0;
    for (const pkg of ["common", "keeper", "faucet"]) {
      for (const f of srcFiles(join(SERVICES_ROOT, pkg, "src"))) {
        const counts = callArgCounts(readFileSync(f, "utf8"));
        calls += counts.length;
        if (counts.some((n) => n > 1)) offenders.push(relative(SERVICES_ROOT, f));
      }
    }
    assert.ok(calls > 0, "no loadKeypairFile call found under src (parser broken?)");
    assert.deepEqual(offenders, []);
  });
});
