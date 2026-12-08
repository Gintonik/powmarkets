// scripts/devnet-inbox-system.sh, the pow-inbox installer (docs/oracle.md §14.6, with §14.4, §14.5
// and services/systemd/system/pow-inbox.service), run inside a temporary fake repo and fake system
// root (../../helpers/inbox-install.ts): POW_SYS_ROOT + POW_TEST_ALLOW_SYS_ROOT=1, a temp HOME/TMPDIR
// and recording stubs for sudo, systemctl, systemd-run, nsenter, curl, npm, install, chown,
// journalctl and sleep. No sudo, no systemd, no network, no real .env or keys.
import { after, before, describe, it } from "node:test";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  hardeningBlock,
  sdrunCommand,
  sdrunProperties,
  sudoTarget,
} from "../../../../services/common/test/helpers/fake-repo.ts";
import {
  CRED_NAMES,
  DOTENV_MARKER,
  FAKE_API_KEY,
  RELAY_KEY_CONTENT,
  RELEASE_LINE,
  SCRIPT,
  SOURCE_ROOT,
  buildInboxRepo,
  inboxState,
  ls,
  snapshot,
  walk,
  type InboxRepo,
  type RunResult,
  type StubCall,
} from "../../helpers/inbox-install.ts";

// ---------------------------------------------------------------- helpers

function show(r: RunResult): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)} signal ${String(r.signal)}\n--- output\n${r.output}\n--- calls\n${calls}\n--- requests\n${r.requests.join("\n")}`;
}

function assertOk(r: RunResult): void {
  assert.equal(r.signal, null, `timed out / killed\n${show(r)}`);
  assert.equal(r.status, 0, show(r));
}

/** A real refusal: non-zero, not a crash on a real system path or a stub misuse. */
function assertRefused(r: RunResult, why?: RegExp): void {
  assert.equal(r.signal, null, `timed out / killed (not a refusal)\n${show(r)}`);
  assert.ok(r.status !== null && r.status !== 0, `expected a non-zero exit\n${show(r)}`);
  assert.ok(
    !/Permission denied|Operation not permitted|absolute path to a stubbed command|unprefixed system path|No such file or directory.*devnet-inbox-system/i.test(
      // The sandbox stub itself prints connect errors (bash /dev/tcp, curl): not a real-system failure.
      r.output
        .split("\n")
        .filter((l) => !/\/dev\/tcp\/|^bash: connect:|^curl: \(7\)/.test(l))
        .join("\n"),
    ),
    `failed on a real system path or a stub misuse, not a refusal\n${show(r)}`,
  );
  if (why) assert.match(r.output, why, show(r));
}

const by = (calls: StubCall[], cmd: string) => calls.filter((c) => c.cmd === cmd);
const mode = (p: string) => statSync(p).mode & 0o777;
const read = (p: string) => readFileSync(p, "utf8");
const sha256hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const B64URL_43 = /^[A-Za-z0-9_-]{43}$/;
/** Every standalone 43-char base64url string (32 bytes, unpadded) in a text. */
const b64Tokens = (text: string) =>
  [...text.matchAll(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_=-])/g)].map((m) => m[0]);
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

/** A file holding exactly one value and at most one trailing newline. */
function oneValue(path: string): string {
  const t = read(path);
  assert.ok(!t.endsWith("\n\n"), `${path}: more than one trailing newline`);
  const v = t.endsWith("\n") ? t.slice(0, -1) : t;
  assert.ok(!/\s/.test(v), `${path}: whitespace inside the value`);
  return v;
}

/** 32 random bytes as canonical base64url without padding. */
function assert32B64url(v: string, what: string): void {
  assert.match(v, B64URL_43, `${what}: not 43 base64url characters without padding`);
  const b = Buffer.from(v, "base64url");
  assert.equal(b.length, 32, `${what}: does not decode to 32 bytes`);
  assert.equal(b.toString("base64url"), v, `${what}: not canonical base64url`);
}

interface Creds {
  secret: string;
  nonceKey: string;
  hash: string;
  token: string;
  url: string;
  handoffText: string;
}

/** Reads and checks the three credentials and the hand-off file (§14.6 `secrets`). */
function readCreds(repo: InboxRepo): Creds {
  const cs = repo.sys.credstore;
  for (const n of CRED_NAMES) {
    const p = join(cs, n);
    assert.ok(existsSync(p), `/etc/credstore/${n} missing`);
    assert.equal(mode(p), 0o600, `/etc/credstore/${n} mode ${mode(p).toString(8)} (want 600)`);
  }
  const secret = oneValue(join(cs, "inbox-secret"));
  assert32B64url(secret, "inbox-secret");
  const nonceKey = oneValue(join(cs, "inbox-nonce-key"));
  assert32B64url(nonceKey, "inbox-nonce-key");
  const tokensText = read(join(cs, "inbox-tokens"));
  const m = /^powscout ([0-9a-f]{64})\n?$/.exec(tokensText);
  assert.ok(m, `inbox-tokens is not exactly one line 'powscout <64 lowercase hex>': ${tokensText}`);
  const hash = m[1]!;

  assert.ok(existsSync(repo.sys.handoff), "/root/pow-inbox-handoff.txt missing");
  assert.equal(mode(repo.sys.handoff), 0o600, "hand-off file mode (want 600)");
  const handoffText = read(repo.sys.handoff);
  const url = `https://pow.markets/in/${secret}/report`;
  assert.equal(count(handoffText, url), 1, `hand-off file must hold the URL ${url} once`);
  const urls = handoffText.match(/https?:\/\/\S+/g) ?? [];
  assert.deepEqual(urls, [url], "hand-off file holds another URL");
  const candidates = b64Tokens(handoffText).filter((t) => t !== secret);
  const tokens = candidates.filter((t) => sha256hex(t) === hash);
  assert.equal(
    tokens.length,
    1,
    `hand-off file must hold exactly one token whose sha256 is ${hash}`,
  );
  const token = tokens[0]!;
  assert32B64url(token, "PowScout token");
  assert.equal(count(handoffText, token), 1, "token written more than once");
  assert.deepEqual(
    candidates.filter((t) => t !== token),
    [],
    "hand-off file holds another secret-looking value",
  );
  assert.ok(!handoffText.includes(nonceKey), "hand-off file holds the nonce key");
  assert.ok(!handoffText.includes(hash), "hand-off file holds the token hash");

  assert.equal(
    new Set([secret, nonceKey, token]).size,
    3,
    "secret, nonce key and token not distinct",
  );
  return { secret, nonceKey, hash, token, url, handoffText };
}

/** None of the values reach stdout/stderr, any stub's argv (ps), or a curl request. */
function assertNoLeak(r: RunResult, values: string[], label: string): void {
  for (const v of values) {
    assert.ok(!r.stdout.includes(v), `${label}: a secret value in stdout\n${show(r)}`);
    assert.ok(!r.stderr.includes(v), `${label}: a secret value in stderr\n${show(r)}`);
    for (const c of r.calls) {
      assert.ok(
        !c.args.some((a) => a.includes(v)),
        `${label}: a secret value in the argv of ${c.cmd} (visible in ps)`,
      );
    }
    assert.ok(!r.requests.some((q) => q.includes(v)), `${label}: a secret value in a request`);
  }
}
const credValues = (c: Creds) => [c.secret, c.nonceKey, c.token, c.hash];
const argvValues = (c: Creds) => [c.secret, c.nonceKey, c.token];

function assertNoLeakAll(r: RunResult, c: Creds, label: string): void {
  // stdout/stderr: none of the four; argv/requests: the secret, nonce key and token.
  assertNoLeak(r, argvValues(c), label);
  for (const v of credValues(c)) {
    assert.ok(!r.output.includes(v), `${label}: a credential value printed\n${show(r)}`);
  }
}

/** Writes the three credentials directly (for tests that need them but not via `secrets`). */
function plantCreds(repo: InboxRepo, only: readonly string[] = CRED_NAMES): void {
  const vals: Record<string, string> = {
    "inbox-secret": "Q".repeat(43),
    "inbox-nonce-key": "N".repeat(43),
    "inbox-tokens": `powscout ${"a".repeat(64)}`,
  };
  for (const n of only) repo.writeSys(`/etc/credstore/${n}`, `${vals[n]!}\n`);
}

const MUTATING = new Set([
  "start",
  "stop",
  "restart",
  "try-restart",
  "reload",
  "reload-or-restart",
  "reload-or-try-restart",
  "enable",
  "disable",
  "mask",
  "unmask",
  "kill",
  "reenable",
]);
/** systemctl never starts/stops/enables/... any unit other than pow-inbox. */
function assertOnlyInboxUnitTouched(calls: StubCall[]): void {
  for (const c of by(calls, "systemctl")) {
    const words = c.args.filter((a) => !a.startsWith("-"));
    if (!MUTATING.has(words[0] ?? "")) continue;
    for (const u of words.slice(1)) {
      assert.ok(
        u === "pow-inbox" || u === "pow-inbox.service",
        `systemctl ${c.args.join(" ")} acts on a unit other than pow-inbox`,
      );
    }
  }
}
const inboxVerb = (calls: StubCall[], verbs: string[]) =>
  by(calls, "systemctl").some((c) => {
    const words = c.args.filter((a) => !a.startsWith("-"));
    return verbs.includes(words[0] ?? "") && words.some((w) => /^pow-inbox(\.service)?$/.test(w));
  });

/** No sudo'd command names /opt/pow-markets or /opt/pow-web (probes inside a unit excepted). */
function assertOtherOptUntouchedInArgv(calls: StubCall[]): void {
  for (const c of by(calls, "sudo")) {
    const t = sudoTarget(c);
    const b = (t[0] ?? "").split("/").pop();
    if (b === "systemd-run" || b === "nsenter") continue;
    for (const a of t) {
      assert.ok(
        !/\/opt\/pow-(markets|web)(\/|$|\.)/.test(a),
        `sudo ${t.join(" ")} names /opt/pow-markets or /opt/pow-web`,
      );
    }
  }
}

/** No command argv names the repo's key directory or a .env file. */
function assertNoKeysOrEnvInArgv(repo: InboxRepo, calls: StubCall[]): void {
  for (const c of calls) {
    for (const a of c.args) {
      if (a.includes("*")) continue; // a find/grep pattern is not a path
      assert.ok(
        !a.startsWith(join(repo.root, "keys")) && !/(^|\/)keys\/[^/]+\.json$/.test(a),
        `${c.cmd} argv names a key path: ${c.args.join(" ")}`,
      );
    }
  }
}

/** The release allowlist (§14.6 install). */
const ALLOW = [
  /^node\//,
  /^oracle\/src\/inbox\//,
  /^oracle\/package\.json$/,
  /^oracle\/node_modules\//,
  /^config\/regions\.yaml$/,
];

const UNIT_SRC = (repo: InboxRepo) => join(repo.root, "services/systemd/system/pow-inbox.service");
const meaningful = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith(";"));

function freshWithCreds(): { repo: InboxRepo; creds: Creds } {
  const repo = buildInboxRepo();
  const r = repo.run(["secrets"]);
  assertOk(r);
  return { repo, creds: readCreds(repo) };
}

function freshInstalled(): { repo: InboxRepo; creds: Creds } {
  const x = freshWithCreds();
  const r = x.repo.run(["install"]);
  assertOk(r);
  assert.equal(inboxState(x.repo), "active");
  return x;
}

// ---------------------------------------------------------------- the script itself

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(removeTmpDirs);

describe("devnet-inbox-system.sh: the file", () => {
  it("exists, is executable, and never turns on shell tracing (set -x / xtrace / set -v)", () => {
    const p = join(SOURCE_ROOT, SCRIPT);
    assert.ok(existsSync(p), `${SCRIPT} is missing`);
    assert.ok((statSync(p).mode & 0o111) !== 0, `${SCRIPT} is not executable`);
    const code = read(p)
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    assert.doesNotMatch(code, /\bset\s+[-+]?[a-wyz]*x|\bset\s+-o\s+xtrace|\bset\s+-[a-z]*v\b/);
    assert.doesNotMatch(code, /BASH_XTRACEFD/);
  });
});

// ---------------------------------------------------------------- arguments

describe("arguments: every subcommand exists, anything else is refused", () => {
  it("check, secrets, install, status, stop, rotate --confirm-rotate and handoff-done all run (exit 0)", () => {
    const repo = buildInboxRepo();
    for (const args of [
      ["check"],
      ["secrets"],
      ["install"],
      ["status"],
      ["stop"],
      ["rotate", "--confirm-rotate"],
      ["handoff-done"],
    ]) {
      const r = repo.run(args);
      assert.equal(r.status, 0, `${args.join(" ")}\n${show(r)}`);
      assert.doesNotMatch(r.output, /usage:/i, `${args.join(" ")} printed the usage`);
    }
  });

  for (const args of [
    [],
    ["bogus"],
    ["INSTALL"],
    ["install", "--bogus"],
    ["install", "extra"],
    ["secrets", "extra"],
    ["secrets", "--confirm-rotate"],
    ["rotate", "--confirm"],
    ["rotate", "--yes"],
    ["rotate", "--confirm-rotate", "extra"],
    ["handoff-done", "now"],
    ["status", "--all"],
    ["stop", "pow-keeper"],
    ["check", "--skip"],
  ]) {
    it(`refuses ${JSON.stringify(args)} with the usage and touches nothing`, () => {
      const repo = buildInboxRepo();
      const before = snapshot(repo.sysRoot);
      const r = repo.run(args);
      assertRefused(r, /usage/i);
      assert.deepEqual(snapshot(repo.sysRoot), before, "the system root changed");
      for (const cmd of ["sudo", "systemctl", "systemd-run", "npm", "curl"]) {
        assert.deepEqual(by(r.calls, cmd), [], `${cmd} ran on a usage error`);
      }
    });
  }

  it("POW_SYS_ROOT without POW_TEST_ALLOW_SYS_ROOT=1 is refused before anything runs", () => {
    const repo = buildInboxRepo();
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["secrets"], { POW_TEST_ALLOW_SYS_ROOT: undefined });
    assertRefused(r, /POW_TEST_ALLOW_SYS_ROOT/);
    assert.deepEqual(snapshot(repo.sysRoot), before);
    assert.deepEqual(by(r.calls, "sudo"), []);
  });
});

// ---------------------------------------------------------------- secrets

describe("secrets: a first run", () => {
  let repo: InboxRepo;
  let r: RunResult;
  let creds: Creds;
  before(() => {
    repo = buildInboxRepo();
    r = repo.run(["secrets"]);
    assertOk(r);
    creds = readCreds(repo);
  });

  it("creates inbox-secret and inbox-nonce-key (32 random bytes, base64url, no padding), mode 0600", () => {
    assert32B64url(creds.secret, "inbox-secret");
    assert32B64url(creds.nonceKey, "inbox-nonce-key");
    for (const n of CRED_NAMES) assert.equal(mode(join(repo.sys.credstore, n)), 0o600, n);
  });

  it("inbox-tokens is the one line `powscout <sha256 hex of the token>`", () => {
    assert.equal(
      read(join(repo.sys.credstore, "inbox-tokens")).replace(/\n$/, ""),
      `powscout ${sha256hex(creds.token)}`,
    );
  });

  it("the hand-off file holds exactly the URL https://pow.markets/in/<secret>/report and the token, mode 0600", () => {
    assert.equal(creds.url, `https://pow.markets/in/${creds.secret}/report`);
    assert.ok(creds.handoffText.includes(creds.token));
    assert.equal(mode(repo.sys.handoff), 0o600);
    assert.deepEqual(ls(repo.sys.rootHome), ["pow-inbox-handoff.txt"], "other files in /root");
  });

  it("the plain token is never in the credstore", () => {
    for (const n of ls(repo.sys.credstore)) {
      assert.ok(!read(join(repo.sys.credstore, n)).includes(creds.token), `token in ${n}`);
    }
  });

  it("no credential value (secret, nonce key, token, token hash) in stdout or stderr; none in any argv", () => {
    assertNoLeakAll(r, creds, "secrets");
  });

  it("writes atomically: the credstore holds the three files plus the existing relay-key, no temp files", () => {
    assert.deepEqual(ls(repo.sys.credstore), [...CRED_NAMES, "relay-key"].sort());
    assert.equal(read(join(repo.sys.credstore, "relay-key")), RELAY_KEY_CONTENT);
  });

  it("installs nothing and starts nothing", () => {
    assert.ok(!existsSync(repo.sys.opt) && !existsSync(repo.sys.optNew));
    assert.ok(!existsSync(repo.sys.unit));
    assert.ok(!inboxVerb(r.calls, ["start", "restart", "enable", "reload-or-restart"]));
    assert.equal(inboxState(repo), "inactive");
  });

  it("a second `secrets` is refused and changes nothing (no new values, no new hand-off)", () => {
    const before = snapshot(repo.sysRoot);
    const r2 = repo.run(["secrets"]);
    assertRefused(r2);
    assert.deepEqual(snapshot(repo.sysRoot), before);
    assertNoLeakAll(r2, creds, "second secrets");
  });

  it("values are random: another fresh run gets a different secret, nonce key and token", () => {
    const other = freshWithCreds().creds;
    assert.notEqual(other.secret, creds.secret);
    assert.notEqual(other.nonceKey, creds.nonceKey);
    assert.notEqual(other.token, creds.token);
  });
});

describe("secrets: refuses when any of the three credentials already exists", () => {
  for (const name of CRED_NAMES) {
    it(`/etc/credstore/${name} exists: refused, nothing written, no hand-off file`, () => {
      const repo = buildInboxRepo();
      plantCreds(repo, [name]);
      const before = snapshot(repo.sysRoot);
      const r = repo.run(["secrets"]);
      assertRefused(r);
      assert.deepEqual(snapshot(repo.sysRoot), before, "the system root changed");
      assert.ok(!existsSync(repo.sys.handoff));
    });
  }
});

// ---------------------------------------------------------------- rotate

describe("rotate", () => {
  it("without --confirm-rotate: refused, the three credentials and the hand-off file unchanged", () => {
    const { repo, creds } = freshWithCreds();
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["rotate"]);
    assertRefused(r, /--confirm-rotate/);
    assert.deepEqual(snapshot(repo.sysRoot), before);
    assertNoLeakAll(r, creds, "rotate (refused)");
  });

  it("--confirm-rotate replaces all three; the old secret, token and hash are gone; a new hand-off file", () => {
    const { repo, creds: old } = freshWithCreds();
    const r = repo.run(["rotate", "--confirm-rotate"]);
    assertOk(r);
    const now = readCreds(repo);
    assert.notEqual(now.secret, old.secret, "inbox-secret not replaced");
    assert.notEqual(now.nonceKey, old.nonceKey, "inbox-nonce-key not replaced");
    assert.notEqual(now.token, old.token, "token not replaced");
    assert.notEqual(now.hash, old.hash, "inbox-tokens not replaced");
    for (const n of ls(repo.sys.credstore)) {
      const t = read(join(repo.sys.credstore, n));
      for (const v of [...credValues(old), now.token]) {
        assert.ok(!t.includes(v), `/etc/credstore/${n} still holds an old value or the new token`);
      }
    }
    for (const v of credValues(old)) {
      assert.ok(!now.handoffText.includes(v), "the hand-off file holds an old value");
    }
    assert.deepEqual(ls(repo.sys.credstore), [...CRED_NAMES, "relay-key"].sort());
    assert.equal(read(join(repo.sys.credstore, "relay-key")), RELAY_KEY_CONTENT);
    assertNoLeakAll(r, old, "rotate (old values)");
    assertNoLeakAll(r, now, "rotate (new values)");
  });

  it("after handoff-done, rotate writes a new hand-off file", () => {
    const { repo } = freshWithCreds();
    assertOk(repo.run(["handoff-done"]));
    assert.ok(!existsSync(repo.sys.handoff));
    assertOk(repo.run(["rotate", "--confirm-rotate"]));
    readCreds(repo);
  });

  it("restarts pow-inbox when it is installed (old URL and token stop working)", () => {
    const { repo } = freshInstalled();
    const r = repo.run(["rotate", "--confirm-rotate"]);
    assertOk(r);
    const now = readCreds(repo);
    assert.ok(
      inboxVerb(r.calls, ["restart", "try-restart", "reload-or-restart"]) ||
        (inboxVerb(r.calls, ["stop"]) && inboxVerb(r.calls, ["start"])),
      `pow-inbox not restarted\n${show(r)}`,
    );
    assert.equal(inboxState(repo), "active");
    assertOnlyInboxUnitTouched(r.calls);
    assertNoLeakAll(r, now, "rotate (installed)");
  });
});

// ---------------------------------------------------------------- handoff-done

describe("handoff-done", () => {
  it("shreds the hand-off file and leaves the credentials alone", () => {
    const { repo, creds } = freshWithCreds();
    const credsBefore = snapshot(repo.sys.credstore);
    const r = repo.run(["handoff-done"]);
    assertOk(r);
    assert.ok(!existsSync(repo.sys.handoff), "hand-off file still there");
    assert.deepEqual(ls(repo.sys.rootHome), []);
    assert.ok(
      by(r.calls, "sudo").some((c) => sudoTarget(c)[0]?.split("/").pop() === "shred"),
      `not shredded\n${show(r)}`,
    );
    assert.deepEqual(snapshot(repo.sys.credstore), credsBefore);
    assertNoLeakAll(r, creds, "handoff-done");
  });
});

// ---------------------------------------------------------------- install

describe("install: refuses without the three credentials (run `secrets` first)", () => {
  const cases: [string, readonly string[]][] = [
    ["none of them", []],
    ["inbox-secret missing", ["inbox-tokens", "inbox-nonce-key"]],
    ["inbox-tokens missing", ["inbox-secret", "inbox-nonce-key"]],
    ["inbox-nonce-key missing", ["inbox-secret", "inbox-tokens"]],
  ];
  for (const [label, present] of cases) {
    it(`${label}: refused, nothing installed or started`, () => {
      const repo = buildInboxRepo();
      plantCreds(repo, present);
      const before = snapshot(repo.sysRoot);
      const r = repo.run(["install"]);
      assertRefused(r, /secrets/);
      assert.deepEqual(snapshot(repo.sysRoot), before, "the system root changed");
      assert.ok(!inboxVerb(r.calls, ["start", "restart", "enable"]));
      assert.equal(inboxState(repo), "inactive");
    });
  }
});

describe("install: a healthy first install", () => {
  let repo: InboxRepo;
  let creds: Creds;
  let r: RunResult;
  let otherBefore: Record<string, Record<string, string>>;
  let credsBefore: Record<string, string>;
  before(() => {
    ({ repo, creds } = freshWithCreds());
    otherBefore = {
      markets: snapshot(repo.sys.optMarkets),
      web: snapshot(repo.sys.optWeb),
    };
    credsBefore = snapshot(repo.sys.credstore);
    r = repo.run(["install"]);
  });

  it("exits 0 and pow-inbox ends up enabled and active", () => {
    assertOk(r);
    assert.equal(inboxState(repo), "active");
    assert.ok(inboxVerb(r.calls, ["enable"]), "pow-inbox not enabled");
    assert.ok(inboxVerb(r.calls, ["restart", "start", "enable"]));
  });

  it("the release holds the allowlist only (node/, oracle/src/inbox/**, oracle/package.json, oracle/node_modules, config/regions.yaml)", () => {
    const files = walk(repo.sys.opt).filter((e) => e.kind !== "dir");
    const extra = files.filter((e) => !ALLOW.some((re) => re.test(e.rel))).map((e) => e.rel);
    assert.deepEqual(extra, [], "files outside the allowlist");
    const rels = new Set(files.map((e) => e.rel));
    for (const need of [
      "node/bin/node",
      "oracle/src/inbox/main.ts",
      "oracle/src/inbox/server.ts",
      "oracle/src/inbox/store.ts",
      "oracle/src/inbox/powscout.ts",
      "oracle/src/inbox/regions.ts",
      "oracle/src/inbox/cli.ts",
      "oracle/package.json",
      "oracle/node_modules/yaml/package.json",
      "config/regions.yaml",
    ]) {
      assert.ok(rels.has(need), `release lacks ${need}`);
    }
    assert.equal(
      read(join(repo.sys.opt, "oracle/src/inbox/main.ts")),
      read(join(repo.root, "oracle/src/inbox/main.ts")),
    );
  });

  it("no keys/, no .env, no src/admin, no services/, no sources.yaml, no tests, no dev dependencies, no symlinks", () => {
    const all = walk(repo.sys.opt);
    const rels = all.map((e) => e.rel);
    for (const bad of [
      /(^|\/)keys(\/|$)/,
      /(^|\/)\.env/,
      /^oracle\/src\/admin(\/|$)/,
      /^oracle\/src\/(settle|rules)\.ts$/,
      /^services(\/|$)/,
      /(^|\/)sources\.(yaml|lock\.json)$/,
      /(^|\/)display\.yaml$/,
      /^oracle\/test(\/|$)/,
      /^oracle\/scripts(\/|$)/,
      /^oracle\/package-lock\.json$/,
      /^app(\/|$)/,
      /^oracle\/node_modules\/(typescript|eslint|\.bin)(\/|$)/,
    ]) {
      const hit = rels.filter((x) => bad.test(x));
      assert.deepEqual(hit, [], `release holds ${String(bad)}`);
    }
    assert.deepEqual(
      all.filter((e) => e.kind === "link").map((e) => e.rel),
      [],
      "symlinks in the release",
    );
    for (const e of all.filter((x) => x.kind === "file")) {
      const t = read(e.abs);
      assert.ok(!t.includes(DOTENV_MARKER), `${e.rel} carries .env content`);
      assert.ok(!t.includes(FAKE_API_KEY), `${e.rel} carries the RPC API key`);
    }
  });

  it("no /opt/pow-inbox.new is left behind", () => {
    assert.ok(!existsSync(repo.sys.optNew));
  });

  it("installs pow-inbox.service with every path rewritten from /opt/pow-markets to /opt/pow-inbox, nothing else changed", () => {
    assert.ok(existsSync(repo.sys.unit), "unit not installed");
    const installed = read(repo.sys.unit);
    assert.doesNotMatch(installed, /\/opt\/pow-markets/);
    assert.ok(!installed.includes(repo.sysRoot), "the unit names the POW_SYS_ROOT test prefix");
    const want = meaningful(read(UNIT_SRC(repo)).replaceAll("/opt/pow-markets", "/opt/pow-inbox"));
    assert.deepEqual(meaningful(installed), want);
    const lines = meaningful(installed);
    assert.ok(
      lines.includes(
        "ExecStart=/opt/pow-inbox/node/bin/node --max-old-space-size=192 /opt/pow-inbox/oracle/src/inbox/main.ts",
      ),
      "ExecStart",
    );
    assert.ok(lines.includes("WorkingDirectory=/opt/pow-inbox/oracle"), "WorkingDirectory");
    assert.ok(
      lines.includes("Environment=INBOX_REGIONS=/opt/pow-inbox/config/regions.yaml"),
      "INBOX_REGIONS",
    );
    assert.ok(lines.includes("StateDirectory=pow-inbox"), "StateDirectory");
    assert.deepEqual(hardeningBlock(installed), hardeningBlock(read(UNIT_SRC(repo))));
  });

  it("never touches /opt/pow-markets, /opt/pow-web, their units or any other credstore entry", () => {
    assert.deepEqual(snapshot(repo.sys.optMarkets), otherBefore.markets);
    assert.deepEqual(snapshot(repo.sys.optWeb), otherBefore.web);
    for (const u of ["pow-keeper.service", "pow-faucet.service", "pow-web.service"]) {
      assert.equal(
        read(join(repo.sys.units, u)),
        `# installed ${u}\n[Service]\nExecStart=/bin/true\n`,
        u,
      );
    }
    assert.ok(!existsSync(join(repo.sys.units, "pow-relay.service")));
    assertOtherOptUntouchedInArgv(r.calls);
    assertOnlyInboxUnitTouched(r.calls);
  });

  it("leaves the three credentials exactly as they were", () => {
    assert.deepEqual(snapshot(repo.sys.credstore), credsBefore);
  });

  it("probes the new release in a transient unit with pow-inbox's whole hardening block", () => {
    const block = hardeningBlock(read(UNIT_SRC(repo)));
    assert.ok(block && block.length > 0, "pow-inbox.service has no hardening block");
    const runs = by(r.calls, "systemd-run");
    assert.ok(runs.length > 0, "no sandbox probe");
    for (const c of runs) {
      const props = sdrunProperties(c.args);
      // a failed probe must not stay behind as a failed transient unit
      if (c.args.includes("--wait"))
        assert.ok(c.args.includes("--collect"), `probe without --collect: ${c.args.join(" ")}`);
      for (const l of block) assert.ok(props.includes(l), `probe lacks ${l}: ${c.args.join(" ")}`);
    }
  });

  it("checks health on 127.0.0.1:8788: `/` and `/in/<wrong>/report`, never with the real secret", () => {
    const urls = r.requests.map((q) => q.split(" ")[1] ?? "");
    assert.ok(
      urls.some((u) => u === "http://127.0.0.1:8788/" || u === "http://127.0.0.1:8788"),
      `no health request to /\n${r.requests.join("\n")}`,
    );
    const inReqs = urls.filter((u) => /^http:\/\/127\.0\.0\.1:8788\/in\/[^/]+\/report$/.test(u));
    assert.ok(
      inReqs.length > 0,
      `no health request to /in/<wrong>/report\n${r.requests.join("\n")}`,
    );
    for (const u of urls) {
      assert.match(u, /^http:\/\/127\.0\.0\.1:8788(\/|$)/, `a request off the box: ${u}`);
    }
  });

  it("no credential value printed, in any argv or in any request; no key or .env path in any argv", () => {
    assertNoLeakAll(r, creds, "install");
    assertNoKeysOrEnvInArgv(repo, r.calls);
  });
});

describe("install: scans the staged release", () => {
  it("a 64-byte key array under oracle/src/inbox is refused before anything reaches /opt", () => {
    const { repo } = freshWithCreds();
    repo.write(
      "oracle/src/inbox/leak.json",
      JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 7 + 3) % 256)),
    );
    const r = repo.run(["install"]);
    assertRefused(r);
    assert.ok(!existsSync(repo.sys.opt), "/opt/pow-inbox written");
    assert.ok(!existsSync(repo.sys.optNew), "/opt/pow-inbox.new left behind");
    assert.ok(!existsSync(repo.sys.unit), "unit installed");
    assert.equal(inboxState(repo), "inactive");
  });
});

describe("install: rolls back when the health check fails", () => {
  const firstInstallFails: [string, Record<string, string>][] = [
    ["`/` answers 502", { STUB_INBOX_ROOT_CODE: "502" }],
    ["`/` answers 200 instead of 404", { STUB_INBOX_ROOT_CODE: "200" }],
    ["`/in/<wrong>/report` answers 200 instead of 404", { STUB_INBOX_IN_CODE: "200" }],
    ["nothing listens on 127.0.0.1:8788", { STUB_INBOX_DOWN: "1" }],
  ];
  for (const [label, env] of firstInstallFails) {
    it(`first install, ${label}: non-zero exit, no release, no unit, pow-inbox not running, credentials kept`, () => {
      const { repo, creds } = freshWithCreds();
      const credsBefore = snapshot(repo.sys.credstore);
      const marketsBefore = snapshot(repo.sys.optMarkets);
      const r = repo.run(["install"], env);
      assertRefused(r);
      assert.ok(!existsSync(repo.sys.opt), "/opt/pow-inbox left installed");
      assert.ok(!existsSync(repo.sys.optNew), "/opt/pow-inbox.new left behind");
      assert.ok(!existsSync(repo.sys.unit), "unit left installed");
      assert.notEqual(inboxState(repo), "active", "pow-inbox left running");
      assert.deepEqual(snapshot(repo.sys.credstore), credsBefore, "credentials changed");
      assert.deepEqual(snapshot(repo.sys.optMarkets), marketsBefore);
      assertOnlyInboxUnitTouched(r.calls);
      assertNoLeakAll(r, creds, `rollback (${label})`);
    });
  }

  it("upgrade, new release unhealthy: the old release and unit come back and pow-inbox runs again", () => {
    const { repo, creds } = freshInstalled();
    const unitBefore = read(repo.sys.unit);
    const credsBefore = snapshot(repo.sys.credstore);
    const main = join(repo.root, "oracle/src/inbox/main.ts");
    writeFileSync(main, read(main).replace(RELEASE_LINE("v1"), RELEASE_LINE("v2")));
    const r = repo.run(["install"], {
      STUB_FAULT_WHEN_FILE: join(repo.sys.opt, "oracle/src/inbox/main.ts"),
      STUB_FAULT_WHEN_TEXT: RELEASE_LINE("v2"),
      STUB_INBOX_ROOT_CODE: "502",
    });
    assertRefused(r);
    assert.ok(
      read(join(repo.sys.opt, "oracle/src/inbox/main.ts")).includes(RELEASE_LINE("v1")),
      "/opt/pow-inbox does not hold the old release",
    );
    assert.ok(!existsSync(repo.sys.optNew), "/opt/pow-inbox.new left behind");
    assert.equal(read(repo.sys.unit), unitBefore, "unit not restored");
    assert.equal(inboxState(repo), "active", "old release not running again");
    assert.deepEqual(snapshot(repo.sys.credstore), credsBefore);
    assertNoLeakAll(r, creds, "upgrade rollback");
  });

  it("upgrade, new release healthy: /opt/pow-inbox holds the new release", () => {
    const { repo } = freshInstalled();
    const main = join(repo.root, "oracle/src/inbox/main.ts");
    writeFileSync(main, read(main).replace(RELEASE_LINE("v1"), RELEASE_LINE("v2")));
    const r = repo.run(["install"]);
    assertOk(r);
    assert.ok(read(join(repo.sys.opt, "oracle/src/inbox/main.ts")).includes(RELEASE_LINE("v2")));
    assert.equal(inboxState(repo), "active");
  });
});

// ---------------------------------------------------------------- status and stop

describe("status and stop", () => {
  let repo: InboxRepo;
  let creds: Creds;
  before(() => {
    ({ repo, creds } = freshInstalled());
  });

  it("status: exit 0, shows pow-inbox's state, its recent log and a local health probe, no secrets", () => {
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["status"]);
    assertOk(r);
    assert.match(r.output, /pow-inbox/);
    assert.ok(
      by(r.calls, "journalctl").some((c) => c.args.some((a) => /^pow-inbox(\.service)?$/.test(a))),
      `no journalctl -u pow-inbox\n${show(r)}`,
    );
    assert.ok(
      r.requests.some((q) => q.includes("http://127.0.0.1:8788")),
      "no health probe in status",
    );
    assertOnlyInboxUnitTouched(r.calls);
    assert.ok(!inboxVerb(r.calls, [...MUTATING]), "status changed pow-inbox");
    assert.deepEqual(snapshot(repo.sysRoot), before, "status changed the system");
    assertNoLeakAll(r, creds, "status");
  });

  it("stop: stops pow-inbox only; release, unit and credentials stay", () => {
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["stop"]);
    assertOk(r);
    assert.ok(inboxVerb(r.calls, ["stop"]), "no systemctl stop pow-inbox");
    assert.equal(inboxState(repo), "inactive");
    assertOnlyInboxUnitTouched(r.calls);
    assert.deepEqual(snapshot(repo.sysRoot), before, "stop changed files");
    assertNoLeakAll(r, creds, "stop");
  });
});

// ---------------------------------------------------------------- check

describe("check: the sandbox probe", () => {
  const assertProbesUseHardening = (repo: InboxRepo, r: RunResult) => {
    const block = hardeningBlock(read(UNIT_SRC(repo)))!;
    const runs = by(r.calls, "systemd-run");
    assert.ok(runs.length > 0, `no systemd-run probe\n${show(r)}`);
    for (const c of runs) {
      const props = sdrunProperties(c.args);
      for (const l of block) assert.ok(props.includes(l), `probe lacks ${l}: ${c.args.join(" ")}`);
    }
    return runs.map((c) => sdrunCommand(c.args).join(" "));
  };

  it("passes on a fresh server (before `secrets`), writes nothing, and probes $HOME and /opt/pow-markets", () => {
    const repo = buildInboxRepo();
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["check"]);
    assertOk(r);
    const cmds = assertProbesUseHardening(repo, r);
    assert.ok(
      cmds.some((c) => c.includes(repo.home)),
      `no probe of $HOME\n${cmds.join("\n")}`,
    );
    assert.ok(
      cmds.some((c) => c.includes("/opt/pow-markets")),
      `no probe of /opt/pow-markets\n${cmds.join("\n")}`,
    );
    assert.deepEqual(snapshot(repo.sysRoot), before, "check changed the system");
    assert.equal(inboxState(repo), "inactive");
  });

  it("passes with the credentials in place and never puts their values in argv", () => {
    const { repo, creds } = freshWithCreds();
    const r = repo.run(["check"]);
    assertOk(r);
    assertProbesUseHardening(repo, r);
    assertNoLeakAll(r, creds, "check");
  });

  const failures: [string, Record<string, string>][] = [
    ["the probe can see $HOME", { STUB_SDRUN_HOME: "0" }],
    ["the probe can see /opt/pow-markets", { STUB_SDRUN_OTHER_OPT: "0" }],
    ["the probe can open an outbound connection", { STUB_SDRUN_NET: "0" }],
    ["systemd-run itself fails", { STUB_SYSTEMD_RUN_EXIT: "1" }],
  ];
  for (const [label, env] of failures) {
    it(`refuses (non-zero) when ${label}`, () => {
      const repo = buildInboxRepo();
      const r = repo.run(["check"], env);
      assertRefused(r);
      assert.equal(inboxState(repo), "inactive");
    });
  }

  it("with credentials present, refuses when $HOME is visible", () => {
    const { repo } = freshWithCreds();
    assertRefused(repo.run(["check"], { STUB_SDRUN_HOME: "0" }));
  });

  it("with credentials present, refuses when another credstore entry is visible", () => {
    const { repo } = freshWithCreds();
    assertRefused(repo.run(["check"], { STUB_SDRUN_CREDSTORE: "0" }));
  });
});
