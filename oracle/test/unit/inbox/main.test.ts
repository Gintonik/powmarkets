// docs/oracle.md §14.4: start order env → secrets → regions → DB → listen; refusal exits 2.
// INBOX_HOST must be 127.0.0.1; secret files mode ≤ 0600 (or a systemd credential); never logged.
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startInbox } from "../../../src/inbox/main.ts";
import { RefusalError } from "../../../src/inbox/refusal.ts";
import { createLogger } from "../../../src/inbox/log.ts";
import { HOUR, NOW, ORIGIN, fullReport, heartbeat } from "../../helpers/powscout.ts";
import { ORACLE_ROOT, REGIONS_YAML } from "../../helpers/paths.ts";
import { RecordingNotifier, request, sha256hex } from "../../helpers/http.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

interface Setup {
  dir: string;
  env: Record<string, string | undefined>;
  secret: string;
  token: string;
  nonceKey: string;
  files: { secret: string; tokens: string; nonce: string };
  logs: string[];
  overrides: Parameters<typeof startInbox>[1];
}

function writeSecret(path: string, content: string, mode = 0o600): void {
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
}

function setup(): Setup {
  const dir = makeTmpDir("inbox-main");
  const secret = randomBytes(32).toString("base64url");
  const token = randomBytes(32).toString("base64url");
  const nonceKey = randomBytes(32).toString("base64url");
  const files = {
    secret: join(dir, "inbox-secret"),
    tokens: join(dir, "inbox-tokens"),
    nonce: join(dir, "inbox-nonce-key"),
  };
  writeSecret(files.secret, `${secret}\n`);
  writeSecret(files.tokens, `powscout ${sha256hex(token)}\n`);
  writeSecret(files.nonce, `${nonceKey}\n`);
  const logs: string[] = [];
  return {
    dir,
    secret,
    token,
    nonceKey,
    files,
    logs,
    env: {
      INBOX_HOST: "127.0.0.1",
      INBOX_PORT: "0",
      INBOX_ORIGIN: ORIGIN,
      INBOX_DB: join(dir, "inbox.sqlite"),
      INBOX_SECRET_FILE: files.secret,
      INBOX_TOKENS_FILE: files.tokens,
      INBOX_NONCE_KEY_FILE: files.nonce,
      INBOX_REGIONS: REGIONS_YAML,
      INBOX_NOTIFIER: "log",
    },
    overrides: {
      logger: createLogger({ level: "debug", write: (l) => logs.push(l) }),
      notifier: new RecordingNotifier(),
      now: () => NOW,
      silenceCheckIntervalMs: 0,
    },
  };
}

async function refused(s: Setup, code: string): Promise<RefusalError> {
  let caught: unknown;
  try {
    const srv = await startInbox(s.env, s.overrides);
    await srv.close();
  } catch (e) {
    caught = e;
  }
  assert.ok(
    caught instanceof RefusalError,
    `expected RefusalError(${code}), got ${String(caught)}`,
  );
  assert.equal(caught.code, code);
  assert.equal(caught.exitCode, 2);
  assertNoSecrets(s, `${caught.message}\n${caught.stack ?? ""}`);
  assertNoSecrets(s, s.logs.join("\n"));
  return caught;
}

function assertNoSecrets(s: Setup, text: string): void {
  for (const [name, v] of [
    ["path secret", s.secret],
    ["token", s.token],
    ["token hash", sha256hex(s.token)],
    ["nonce key", s.nonceKey],
  ] as const) {
    assert.ok(!text.includes(v), `${name} leaked: ${text.slice(0, 300)}`);
  }
}

async function started(t: TestContext, s: Setup) {
  const srv = await startInbox(s.env, s.overrides);
  t.after(() => srv.close());
  return srv;
}

describe("startInbox: a good start", () => {
  it("listens on 127.0.0.1 and serves the secret path with the token from the files", async (t) => {
    const s = setup();
    const srv = await started(t, s);
    assert.ok(srv.port > 0);
    const page = await request({ port: srv.port, path: `/in/${s.secret}/report` });
    assert.equal(page.status, 200);
    const r = await request({
      port: srv.port,
      method: "POST",
      path: `/in/${s.secret}/report`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: s.token, report: heartbeat(NOW - HOUR) }),
    });
    assert.equal(r.status, 200);
    assertNoSecrets(s, s.logs.join("\n"));
  });

  it("accepts 0400 secret files", async (t) => {
    const s = setup();
    for (const f of Object.values(s.files)) chmodSync(f, 0o400);
    await started(t, s);
  });

  it("accepts 0440 secret files inside $CREDENTIALS_DIRECTORY (systemd credentials)", async (t) => {
    const s = setup();
    const creds = join(s.dir, "creds");
    mkdirSync(creds);
    const names = { secret: "inbox-secret", tokens: "inbox-tokens", nonce: "inbox-nonce-key" };
    writeSecret(join(creds, names.secret), `${s.secret}\n`, 0o440);
    writeSecret(join(creds, names.tokens), `powscout ${sha256hex(s.token)}\n`, 0o440);
    writeSecret(join(creds, names.nonce), `${s.nonceKey}\n`, 0o440);
    s.env["CREDENTIALS_DIRECTORY"] = creds;
    s.env["INBOX_SECRET_FILE"] = join(creds, names.secret);
    s.env["INBOX_TOKENS_FILE"] = join(creds, names.tokens);
    s.env["INBOX_NONCE_KEY_FILE"] = join(creds, names.nonce);
    await started(t, s);
  });

  it("INBOX_REGIONS defaults to config/regions.yaml", async (t) => {
    const s = setup();
    delete s.env["INBOX_REGIONS"];
    await started(t, s);
  });

  it("the tokens file may hold several senders", async (t) => {
    const s = setup();
    const other = randomBytes(32).toString("base64url");
    writeSecret(s.files.tokens, `powscout ${sha256hex(s.token)}\nsnowbot ${sha256hex(other)}\n`);
    const srv = await started(t, s);
    const r = await request({
      port: srv.port,
      method: "POST",
      path: `/in/${s.secret}/report`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: other, report: fullReport() }),
    });
    assert.equal(r.status, 200);
  });
});

describe("startInbox: refusals (RefusalError, exit 2)", () => {
  for (const host of ["0.0.0.0", "::", "::1", "localhost", "127.0.0.2", "", "127.0.0.1 "]) {
    it(`INBOX_HOST=${JSON.stringify(host)} is refused`, async () => {
      const s = setup();
      s.env["INBOX_HOST"] = host;
      await refused(s, "env");
    });
  }

  for (const port of ["abc", "65536", "-1", "80.5", ""]) {
    it(`INBOX_PORT=${JSON.stringify(port)} is refused`, async () => {
      const s = setup();
      s.env["INBOX_PORT"] = port;
      await refused(s, "env");
    });
  }

  for (const key of [
    "INBOX_ORIGIN",
    "INBOX_DB",
    "INBOX_SECRET_FILE",
    "INBOX_TOKENS_FILE",
    "INBOX_NONCE_KEY_FILE",
  ]) {
    it(`a missing ${key} is refused`, async () => {
      const s = setup();
      s.env[key] = undefined;
      await refused(s, "env");
    });
  }

  it("INBOX_NOTIFIER other than log is refused", async () => {
    const s = setup();
    s.env["INBOX_NOTIFIER"] = "telegram";
    await refused(s, "env");
  });

  for (const which of ["secret", "tokens", "nonce"] as const) {
    for (const mode of [0o644, 0o640, 0o604, 0o660, 0o440, 0o700, 0o601, 0o610]) {
      it(`the ${which} file with mode ${mode.toString(8)} is refused`, async () => {
        const s = setup();
        chmodSync(s.files[which], mode);
        await refused(s, "secret");
      });
    }

    it(`a missing ${which} file is refused`, async () => {
      const s = setup();
      s.env[
        { secret: "INBOX_SECRET_FILE", tokens: "INBOX_TOKENS_FILE", nonce: "INBOX_NONCE_KEY_FILE" }[
          which
        ]
      ] = join(s.dir, "does-not-exist");
      await refused(s, "secret");
    });
  }

  for (const [label, content] of [
    ["too short", "abc"],
    ["not base64url", "+".repeat(43)],
    ["empty", ""],
    ["24 bytes", randomBytes(24).toString("base64url")],
  ] as const) {
    it(`a path secret that is ${label} is refused`, async () => {
      const s = setup();
      writeSecret(s.files.secret, content);
      await refused(s, "secret");
    });
    it(`a nonce key that is ${label} is refused`, async () => {
      const s = setup();
      writeSecret(s.files.nonce, content);
      await refused(s, "secret");
    });
  }

  for (const [label, content] of [
    ["empty", ""],
    ["a short hash", (s: Setup) => `powscout ${sha256hex(s.token).slice(1)}\n`],
    ["an upper-case hash", (s: Setup) => `powscout ${sha256hex(s.token).toUpperCase()}\n`],
    ["no sender", (s: Setup) => `${sha256hex(s.token)}\n`],
    ["the raw token instead of its hash", (s: Setup) => `powscout ${s.token}\n`],
    [
      "a duplicate sender",
      (s: Setup) => `powscout ${sha256hex(s.token)}\npowscout ${sha256hex("x")}\n`,
    ],
    ["a sender with spaces", (s: Setup) => `pow scout ${sha256hex(s.token)}\n`],
  ] as const) {
    it(`a tokens file with ${label} is refused`, async () => {
      const s = setup();
      writeSecret(s.files.tokens, typeof content === "string" ? content : content(s));
      await refused(s, "secret");
    });
  }

  it("a 0440 file outside $CREDENTIALS_DIRECTORY is refused even when the variable is set", async () => {
    const s = setup();
    const creds = join(s.dir, "creds");
    mkdirSync(creds);
    s.env["CREDENTIALS_DIRECTORY"] = creds;
    chmodSync(s.files.secret, 0o440);
    await refused(s, "secret");
  });

  for (const [label, content] of [
    ["malformed YAML", "regions:\n  - name: [Alps\n"],
    [
      "a duplicate code",
      "regions:\n  - name: Alps\n    code: ALPS\n  - name: Alps 2\n    code: ALPS\n",
    ],
    ["a bad code", "regions:\n  - name: Alps\n    code: alps\n"],
  ] as const) {
    it(`a regions file with ${label} is refused`, async () => {
      const s = setup();
      const p = join(s.dir, "regions.yaml");
      writeFileSync(p, content);
      s.env["INBOX_REGIONS"] = p;
      await refused(s, "regions");
    });
  }

  it("a missing regions file is refused", async () => {
    const s = setup();
    s.env["INBOX_REGIONS"] = join(s.dir, "nope.yaml");
    await refused(s, "regions");
  });

  it("main.ts run as a script exits 2 on a refusal and prints no secret", () => {
    const s = setup();
    const r = spawnSync(process.execPath, [join(ORACLE_ROOT, "src/inbox/main.ts")], {
      env: { PATH: process.env["PATH"] ?? "", ...s.env, INBOX_HOST: "0.0.0.0" },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assertNoSecrets(s, `${r.stdout}\n${r.stderr}`);
  });

  it("main.ts run as a script exits 2 on a too-permissive secret file and prints no secret", () => {
    const s = setup();
    chmodSync(s.files.secret, 0o644);
    const r = spawnSync(process.execPath, [join(ORACLE_ROOT, "src/inbox/main.ts")], {
      env: { PATH: process.env["PATH"] ?? "", ...s.env },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assertNoSecrets(s, `${r.stdout}\n${r.stderr}`);
  });
});
