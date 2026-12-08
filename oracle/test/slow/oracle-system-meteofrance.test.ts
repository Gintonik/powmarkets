// Slow suite: not in the pre-commit unit run; `npm run test:slow` (the hook runs it when installer files change).
// scripts/devnet-oracle-system.sh and the Météo-France key (docs/oracle.md §20.22 "The API key", §19.5):
//  - install writes LoadCredential=meteofrance-apikey into the checker template unit ONLY if
//    /etc/credstore/meteofrance-apikey exists at install time (under POW_SYS_ROOT); otherwise it omits the line and
//    prints that the Météo-France key is not installed; a key installed later takes effect at the next install;
//  - never on a key holder or the keeper (or any other unit);
//  - verify accepts exactly this extra credential on the checkers (when the line is present) and refuses it on a key
//    holder or the keeper; its journal scan also looks for the key's value (read by root, compared, never printed);
//  - creds --meteofrance-key <file> copies the operator's file into the credstore with the F10/G7 user-fd copy rules
//    (regular file owned by the user, mode 600/400, ≤ 4096 bytes; root never opens the path; the value never printed;
//    refuses if the credential exists).
// THROWAWAY key values only (test/helpers/meteofrance-obs.ts); never a real key. Written from the spec only.
// ASSUMED: `creds --meteofrance-key <file>` needs no --confirm (the spec says "owner's go" but names no flag).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { sudoTarget } from "../../../services/common/test/helpers/fake-repo.ts";
import {
  INSTANCES,
  allOracleStates,
  buildOracleRepo,
  disposeRepos,
  ls,
  ownerOf,
  snapshot,
  writeHealth,
  type OracleRepo,
  type RunResult,
} from "../helpers/oracle-install.ts";
import {
  assertNoKeyShapes,
  assertOk,
  assertRefused,
  by,
  keysTouched,
  mode,
  read,
  run,
  show,
  sudoBase,
  withCredentials,
} from "../helpers/oracle-install-asserts.ts";
import { KEY_ACCEPTED, KEY_REFUSED } from "../helpers/mf-key-table.ts";
import { filesHoldingKey, throwawayKey } from "../helpers/meteofrance-obs.ts";
import { installOfflineFetch } from "../helpers/readers.ts";

// No test here may reach the network (the host appears only inside a leak string).
const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});
after(disposeRepos);

const CRED = "/etc/credstore/meteofrance-apikey";
const LINE = "LoadCredential=meteofrance-apikey";
const SIGNER = "pow-oracle-signer@.service";
const KEYU = "pow-oracle-key@.service";
const NOT_INSTALLED =
  /m[ée]t[ée]o-?france[^\n]*not installed|not installed[^\n]*m[ée]t[ée]o-?france/i;

const unitText = (repo: OracleRepo, n: string) => read(join(repo.sys.units, n));
const credLines = (t: string) =>
  t
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^LoadCredential=/.test(l))
    .sort();
const meaningful = (t: string) =>
  t
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith(";"));
/** The [Service] section's lines of a unit. */
function serviceSection(t: string): string[] {
  const out: string[] = [];
  let inS = false;
  for (const l of meaningful(t)) {
    if (/^\[.*\]$/.test(l)) inS = l === "[Service]";
    else if (inS) out.push(l);
  }
  return out;
}
function installKey(repo: OracleRepo, key: string): void {
  repo.writeSys(CRED, `${key}\n`, 0o400);
}
function allActive(repo: OracleRepo): void {
  for (const [k, v] of Object.entries(allOracleStates(repo)))
    assert.equal(v, "active", `${k} is ${v}`);
}
/** Every file under the fake system root, the repo, HOME and TMPDIR that holds the key, minus the allowed places. */
function keyCopies(repo: OracleRepo, key: string): string[] {
  const allowed = (p: string) =>
    p === repo.S(CRED) ||
    /\/run\/credentials\/pow-oracle-signer@[abc]\.service\/meteofrance-apikey$/.test(p) ||
    p.startsWith(repo.log); // the stub logs record what the stubs saw, not what the script wrote
  return [repo.sysRoot, repo.root, repo.home, repo.tmp]
    .flatMap((d) => filesHoldingKey(d, key))
    .filter((p) => !allowed(p));
}

// ---------------------------------------------------------------- install without the key

describe("install without /etc/credstore/meteofrance-apikey: no line, a note", () => {
  let repo: OracleRepo;
  let r: RunResult;
  before(() => {
    repo = buildOracleRepo();
    withCredentials(repo);
    r = run(repo, ["install"]);
  });
  it("exits 0; every checker and key holder is active", () => {
    assertOk(r);
    allActive(repo);
  });
  it("prints that the Météo-France key is not installed", () => {
    assert.match(r.output, NOT_INSTALLED, show(r));
  });
  it("no installed unit names meteofrance-apikey; the checker keeps only its own IPC token", () => {
    for (const f of ls(repo.sys.units).filter((x) => /\.(service|socket)$/.test(x)))
      assert.doesNotMatch(read(join(repo.sys.units, f)), /meteofrance/i, f);
    assert.deepEqual(credLines(unitText(repo, SIGNER)), ["LoadCredential=oracle-ipc-token-%i"]);
  });
  it("verify passes", () => {
    assertOk(run(repo, ["verify"]));
  });
  it("verify still passes after the key file appears (no line rendered yet: nothing extra loaded)", () => {
    installKey(repo, throwawayKey());
    try {
      assertOk(run(repo, ["verify"]));
    } finally {
      rmSync(repo.S(CRED), { force: true });
    }
  });
});

// ---------------------------------------------------------------- install with the key

describe("install with /etc/credstore/meteofrance-apikey: the line on the checker template only", () => {
  let repo: OracleRepo;
  let r: RunResult;
  let key: string;
  let noKeySigner: string;
  before(() => {
    const plain = buildOracleRepo();
    withCredentials(plain);
    assertOk(run(plain, ["install"]));
    noKeySigner = unitText(plain, SIGNER);
    repo = buildOracleRepo();
    withCredentials(repo);
    key = throwawayKey();
    installKey(repo, key);
    r = run(repo, ["install"]);
  });
  it("exits 0; every checker and key holder is active (systemd finds the credential)", () => {
    assertOk(r);
    allActive(repo);
    assert.doesNotMatch(r.output, NOT_INSTALLED);
  });
  it("the checker template's credentials are exactly its IPC token and meteofrance-apikey, in [Service]", () => {
    const t = unitText(repo, SIGNER);
    assert.deepEqual(credLines(t), [
      "LoadCredential=meteofrance-apikey",
      "LoadCredential=oracle-ipc-token-%i",
    ]);
    assert.ok(serviceSection(t).includes(LINE), "the line is not in [Service]");
  });
  it("otherwise the checker unit is exactly what an install without the key renders", () => {
    assert.deepEqual(
      meaningful(unitText(repo, SIGNER)).filter((l) => l !== LINE),
      meaningful(noKeySigner),
    );
  });
  it("the key holder template, the keeper and every other unit never name it", () => {
    for (const f of ls(repo.sys.units).filter((x) => /\.(service|socket)$/.test(x) && x !== SIGNER))
      assert.doesNotMatch(read(join(repo.sys.units, f)), /meteofrance/i, f);
    assert.doesNotMatch(read(repo.sys.keeperUnit), /meteofrance/i);
  });
  it("the key's value is never printed, never in any command's argv, never copied anywhere else", () => {
    assertNoKeyShapes(repo, r, [key]);
    for (const c of r.calls) assert.ok(!c.args.join(" ").includes(key), `key in argv: ${c.cmd}`);
    assert.deepEqual(keyCopies(repo, key), []);
  });
  it("the credential itself is untouched (root 0400, same bytes)", () => {
    assert.equal(read(repo.S(CRED)), `${key}\n`);
    assert.equal(mode(repo.S(CRED)), 0o400);
  });
  it("verify passes with the extra credential on the checkers", () => {
    assertOk(run(repo, ["verify"]));
  });
});

// ---------------------------------------------------------------- verify refuses it elsewhere

describe("verify: meteofrance-apikey is accepted on checkers only", () => {
  let repo: OracleRepo;
  let key: string;
  before(() => {
    repo = buildOracleRepo();
    withCredentials(repo);
    key = throwawayKey();
    installKey(repo, key);
    assertOk(run(repo, ["install"]));
  });
  const withEdit = (p: string, edit: (t: string) => string, fn: () => void) => {
    const orig = read(p);
    writeFileSync(p, edit(orig));
    try {
      fn();
    } finally {
      writeFileSync(p, orig);
    }
  };
  const add = (line: string) => (t: string) => t.replace(/^\[Service\]$/m, `[Service]\n${line}`);
  const reload = (file: string) => {
    repo.stub("systemctl", ["daemon-reload"]);
    if (file.includes("@."))
      for (const i of INSTANCES) repo.stub("systemctl", ["restart", file.replace("@.", `@${i}.`)]);
    else repo.stub("systemctl", ["restart", file]);
    for (const i of INSTANCES) writeHealth(repo, i);
  };
  for (const [file, label] of [
    [KEYU, "a key holder"],
    ["pow-keeper.service", "the keeper"],
  ] as const)
    it(`fails when ${label} loads meteofrance-apikey, and never prints the key`, () => {
      const p = join(repo.sys.units, file);
      withEdit(p, add(LINE), () => {
        reload(file);
        const r = run(repo, ["verify"]);
        assertRefused(r);
        assert.ok(!r.output.includes(key));
      });
      reload(file);
      assertOk(run(repo, ["verify"]));
    });
  it("fails when a checker loads meteofrance-apikey twice", () => {
    const p = join(repo.sys.units, SIGNER);
    withEdit(p, add(LINE), () => {
      reload(SIGNER);
      assertRefused(run(repo, ["verify"]));
    });
    reload(SIGNER);
  });
  it("fails when a checker loads another credential beside it (meteofrance-apikey-2)", () => {
    repo.writeSys("/etc/credstore/meteofrance-apikey-2", `${throwawayKey()}\n`, 0o400);
    const p = join(repo.sys.units, SIGNER);
    withEdit(p, add("LoadCredential=meteofrance-apikey-2"), () => {
      reload(SIGNER);
      assertRefused(run(repo, ["verify"]));
    });
    rmSync(repo.S("/etc/credstore/meteofrance-apikey-2"));
    reload(SIGNER);
  });
  for (const [label, leak] of [
    ["the bare value", (k: string) => k],
    ["an `apikey: <key>` header line", (k: string) => `request header apikey: ${k}`],
    [
      "a URL with ?apikey=<key>",
      (k: string) => `GET https://public-api.meteofrance.fr/x?apikey=${k}`,
    ],
  ] as const)
    it(`fails when the journal holds the key (${label}), and does not print it`, () => {
      const r = run(repo, ["verify"], { STUB_JOURNAL_LEAK: leak(key) });
      assertRefused(r);
      assert.ok(!r.output.includes(key), "verify printed the key");
      for (const c of r.calls) assert.ok(!c.args.join(" ").includes(key), `key in argv: ${c.cmd}`);
    });
  it("control: a journal line naming meteofrance without the value passes", () => {
    assertOk(run(repo, ["verify"], { STUB_JOURNAL_LEAK: "meteofrance_key_missing" }));
  });
});

// ---------------------------------------------------------------- the next install

describe("the key takes effect at the next install, and goes with the file", () => {
  it("installed without, key added, install again: the line appears and all stay active; key removed, install: gone", () => {
    const repo = buildOracleRepo();
    withCredentials(repo);
    assertOk(run(repo, ["install"]));
    assert.ok(!credLines(unitText(repo, SIGNER)).includes(LINE));
    const key = throwawayKey();
    installKey(repo, key);
    const r2 = run(repo, ["install"]);
    assertOk(r2);
    assert.ok(credLines(unitText(repo, SIGNER)).includes(LINE), show(r2));
    allActive(repo);
    assertNoKeyShapes(repo, r2, [key]);
    rmSync(repo.S(CRED));
    const r3 = run(repo, ["install"]);
    assertOk(r3);
    assert.ok(
      !credLines(unitText(repo, SIGNER)).includes(LINE),
      "line left after the key was removed",
    );
    assert.match(r3.output, NOT_INSTALLED);
    allActive(repo);
  });
});

// ---------------------------------------------------------------- creds --meteofrance-key

describe("creds --meteofrance-key <file>: the user-fd copy into the credstore", () => {
  let repo: OracleRepo;
  let key: string;
  let src: string;
  let r: RunResult;
  let before_: Record<string, string>;
  before(() => {
    repo = buildOracleRepo();
    key = throwawayKey();
    src = join(repo.home, "meteofrance-key.txt");
    writeFileSync(src, `${key}\n`, { mode: 0o600 });
    before_ = snapshot(repo.sys.credstore);
    r = run(repo, ["creds", "--meteofrance-key", src], {}, { trace: true });
  });
  it("exits 0; /etc/credstore/meteofrance-apikey holds the file's bytes, root:root 0400", () => {
    assertOk(r);
    const p = repo.S(CRED);
    assert.ok(existsSync(p), show(r));
    assert.equal(read(p), `${key}\n`);
    assert.equal(mode(p), 0o400);
    assert.equal(ownerOf(repo, p), "root:root");
  });
  it("the value is never printed, never in argv, never left in TMPDIR", () => {
    assertNoKeyShapes(repo, r, [key]);
    for (const c of r.calls) assert.ok(!c.args.join(" ").includes(key), `key in argv: ${c.cmd}`);
    assert.deepEqual(filesHoldingKey(repo.tmp, key), []);
  });
  it("G7: root never names the operator's path; the bytes reach root on a descriptor (stdin)", () => {
    for (const c of by(r.calls, "sudo"))
      assert.ok(
        !sudoTarget(c).some((a) => a.includes(src)),
        `root names the path: sudo ${sudoTarget(c).join(" ")}`,
      );
    assert.ok(
      by(r.calls, "sudo").some(
        (c) =>
          sudoTarget(c).includes("/dev/stdin") ||
          ["tee", "dd", "cat", "install"].includes(sudoBase(c)),
      ),
      `no user-fd copy\n${show(r)}`,
    );
  });
  it("touches nothing else: other credentials unchanged, no token made, keys/ never opened, the source file kept", () => {
    const after_ = snapshot(repo.sys.credstore);
    for (const [k, v] of Object.entries(before_))
      assert.equal(after_[k], v, `credstore ${k} changed`);
    for (const i of INSTANCES)
      assert.ok(!existsSync(join(repo.sys.credstore, `oracle-ipc-token-${i}`)));
    assert.deepEqual(keysTouched(r), []);
    assert.equal(readFileSync(src, "utf8"), `${key}\n`);
  });
  it("a second run refuses (the credential exists) and changes nothing", () => {
    const other = join(repo.home, "other-key.txt");
    writeFileSync(other, `${throwawayKey()}\n`, { mode: 0o600 });
    const snap = snapshot(repo.sys.credstore);
    assertRefused(run(repo, ["creds", "--meteofrance-key", other]));
    assert.deepEqual(snapshot(repo.sys.credstore), snap);
  });
  it("a file of mode 0400 is accepted too", () => {
    const repo2 = buildOracleRepo();
    const k = throwawayKey();
    const p = join(repo2.home, "k400");
    writeFileSync(p, k, { mode: 0o400 });
    const r2 = run(repo2, ["creds", "--meteofrance-key", p]);
    assertOk(r2);
    assert.equal(read(repo2.S(CRED)), k);
    assertNoKeyShapes(repo2, r2, [k]);
  });
});

describe("creds --meteofrance-key: refusals (nothing written to the credstore, the value never printed)", () => {
  function refusedWith(prep: (repo: OracleRepo, key: string) => string[]): void {
    const repo = buildOracleRepo();
    const key = throwawayKey();
    const args = prep(repo, key);
    const snap = snapshot(repo.sys.credstore);
    const r = run(repo, args);
    assertRefused(r);
    assert.deepEqual(snapshot(repo.sys.credstore), snap, "credstore changed on a refusal");
    assert.ok(!existsSync(repo.S(CRED)) || snap["meteofrance-apikey"] !== undefined);
    assertNoKeyShapes(repo, r, [key]);
  }
  const file = (repo: OracleRepo, key: string, m: number, name = "k.txt", text = `${key}\n`) => {
    const p = join(repo.home, name);
    writeFileSync(p, text, { mode: m });
    chmodSync(p, m);
    return p;
  };
  it("no path given", () => {
    refusedWith(() => ["creds", "--meteofrance-key"]);
  });
  it("a path that does not exist", () => {
    refusedWith((repo) => ["creds", "--meteofrance-key", join(repo.home, "nope")]);
  });
  for (const m of [0o644, 0o640, 0o604, 0o660, 0o666, 0o700])
    it(`a file of mode ${m.toString(8)}`, () => {
      refusedWith((repo, k) => ["creds", "--meteofrance-key", file(repo, k, m)]);
    });
  it("a file over 8192 bytes", () => {
    refusedWith((repo, k) => [
      "creds",
      "--meteofrance-key",
      file(repo, k, 0o600, "big", `${k}${"a".repeat(8200)}\n`),
    ]);
  });
  it("a value of 4097 characters", () => {
    refusedWith((repo, k) => [
      "creds",
      "--meteofrance-key",
      file(repo, k, 0o600, "long", `${k}${"a".repeat(4097 - k.length)}\n`),
    ]);
  });
  for (const c of KEY_ACCEPTED)
    it(`the strict allowlist accepts ${c.label}`, () => {
      const repo = buildOracleRepo();
      const r = run(repo, ["creds", "--meteofrance-key", file(repo, c.value, 0o600)]);
      assertOk(r);
      assert.equal(read(repo.S(CRED)), `${c.value}\n`);
      assertNoKeyShapes(repo, r, [c.value]);
    });
  it("a real path under any */pow-markets*/keys/ is refused (another checkout of the repo)", () => {
    refusedWith((repo, k) => {
      const d = join(repo.home, "pow-markets-other", "keys");
      mkdirSync(d, { recursive: true, mode: 0o700 });
      const p = join(d, "mf.txt");
      writeFileSync(p, k, { mode: 0o600 });
      return ["creds", "--meteofrance-key", p];
    });
  });
  it("a file under $HOME/pow-markets/keys is refused", () => {
    refusedWith((repo, k) => {
      const d = join(repo.home, "pow-markets", "keys");
      mkdirSync(d, { recursive: true, mode: 0o700 });
      const p = join(d, "mf.txt");
      writeFileSync(p, k, { mode: 0o600 });
      return ["creds", "--meteofrance-key", p];
    });
  });
  for (const c of KEY_REFUSED)
    it(`the strict allowlist refuses ${c.label} and creates nothing`, () => {
      refusedWith((repo, k) => [
        "creds",
        "--meteofrance-key",
        file(repo, k, 0o600, "shape.txt", `${c.value}\n`),
      ]);
    });
  it("a refused value is not printed in any form", () => {
    const repo = buildOracleRepo();
    const c = KEY_REFUSED[0]!;
    const r = run(repo, [
      "creds",
      "--meteofrance-key",
      file(repo, "x", 0o600, "p.txt", `${c.value}\n`),
    ]);
    assertRefused(r);
    assertNoKeyShapes(repo, r, [c.value]);
  });
  it("a directory", () => {
    refusedWith((repo) => {
      const d = join(repo.home, "kdir");
      mkdirSync(d, { mode: 0o700 });
      return ["creds", "--meteofrance-key", d];
    });
  });
  it("a symlink to a 0600 key file (not a regular file)", () => {
    refusedWith((repo, k) => {
      const target = file(repo, k, 0o600, "real-key");
      const l = join(repo.home, "link-key");
      symlinkSync(target, l);
      return ["creds", "--meteofrance-key", l];
    });
  });
  it("the credential already exists (made by hand)", () => {
    refusedWith((repo, k) => {
      repo.writeSys(CRED, `${throwawayKey()}\n`, 0o400);
      return ["creds", "--meteofrance-key", file(repo, k, 0o600)];
    });
  });
  it("a path under keys/ is refused (audit HIGH), and never opened by root", () => {
    refusedWith((repo, k) => {
      const p = join(repo.root, "keys", "mf.txt");
      writeFileSync(p, k, { mode: 0o600 });
      return ["creds", "--meteofrance-key", p];
    });
  });
  it("a path under keys/ reached through a directory symlink is refused too (the real path counts)", () => {
    refusedWith((repo, k) => {
      writeFileSync(join(repo.root, "keys", "mf2.txt"), k, { mode: 0o600 });
      const l = join(repo.home, "keys-link");
      symlinkSync(join(repo.root, "keys"), l);
      return ["creds", "--meteofrance-key", join(l, "mf2.txt")];
    });
  });
  it("a file under ~/.config/solana is refused", () => {
    refusedWith((repo, k) => {
      const d = join(repo.home, ".config", "solana");
      mkdirSync(d, { recursive: true, mode: 0o700 });
      const p = join(d, "id.json");
      writeFileSync(p, k, { mode: 0o600 });
      return ["creds", "--meteofrance-key", p];
    });
  });
  it("a file under /etc/credstore is refused", () => {
    refusedWith((repo, k) => {
      const p = repo.S("/etc/credstore/some-other-file");
      writeFileSync(p, k, { mode: 0o600 });
      return ["creds", "--meteofrance-key", p];
    });
  });
  // a Solana keypair file: JSON array of 64 byte values, 32-and-more values in the shape ^\[[0-9]{1,3}(,[0-9]{1,3}){31,}\]$
  const keypairJson = (n: number): string =>
    `[${Array.from({ length: n }, (_, i) => String((i * 37 + 11) % 256)).join(",")}]`;
  for (const [label, text] of [
    ["a Solana keypair file (64 byte values)", `${keypairJson(64)}\n`],
    ["a Solana keypair file without a newline", keypairJson(64)],
    ["a JSON byte array of 32 values", `${keypairJson(32)}\n`],
  ] as const)
    it(`${label} is refused and creates nothing`, () => {
      refusedWith((repo, k) => [
        "creds",
        "--meteofrance-key",
        file(repo, k, 0o600, "kp.json", text),
      ]);
    });
  it("a value equal to a file already in the credstore is refused (with or without the final newline)", () => {
    for (const text of ["", "\n"])
      refusedWith((repo, k) => {
        repo.writeSys("/etc/credstore/oracle-signer-a-key", `${k}${text}`, 0o400);
        return ["creds", "--meteofrance-key", file(repo, k, 0o600)];
      });
  });
  it("a different value next to other credstore files is still accepted (control)", () => {
    const repo = buildOracleRepo();
    withCredentials(repo);
    const k = throwawayKey();
    assertOk(run(repo, ["creds", "--meteofrance-key", file(repo, k, 0o600)]));
    assert.equal(read(repo.S(CRED)), `${k}\n`);
  });
  // audit L3: bash drops NUL bytes from `$(...)`, so the byte count is taken without bash
  for (const [label, mk] of [
    ["a NUL byte inside", (k: string) => `${k.slice(0, 20)}\u0000${k.slice(20)}\n`],
    ["a NUL byte at the end", (k: string) => `${k}\u0000`],
    ["a NUL byte before the final newline", (k: string) => `${k}\u0000\n`],
    ["a NUL byte as the only difference after a newline", (k: string) => `${k}\n\u0000`],
  ] as const)
    it(`a key file with ${label} is refused`, () => {
      refusedWith((repo, k) => [
        "creds",
        "--meteofrance-key",
        file(repo, k, 0o600, "nul.txt", mk(k)),
      ]);
    });
  it("a relative path is resolved against where the operator stands, not against the repo root", () => {
    const repo = buildOracleRepo();
    const k = throwawayKey();
    const d = join(repo.home, "work");
    mkdirSync(d, { mode: 0o700 });
    writeFileSync(join(d, "rel-key.txt"), `${k}\n`, { mode: 0o600 });
    // from the repo root the same relative name is a file that does not exist
    assertRefused(run(repo, ["creds", "--meteofrance-key", "rel-key.txt"]));
    assert.ok(!existsSync(repo.S(CRED)));
    const r = run(repo, ["creds", "--meteofrance-key", "rel-key.txt"], {}, { cwd: d });
    assertOk(r);
    assert.equal(read(repo.S(CRED)), `${k}\n`);
    assertNoKeyShapes(repo, r, [k]);
  });
});
