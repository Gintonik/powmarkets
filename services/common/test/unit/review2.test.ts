// Review round 2 regressions in common (services/REVIEW-2-DECISIONS.md): E1 systemd filesystem view,
// E4 credential-directory key modes, E7 repo root not found → refusal (exit 2), not a crash.
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Keypair } from "@solana/web3.js";
import { loadKeypairFile } from "../../src/keys.ts";
import { RefusalError } from "../../src/refusal.ts";
import { SERVICES_ROOT } from "../helpers/env.ts";
import { makeTmpDir } from "../helpers/tmp.ts";
import { writeKeypair } from "../helpers/keys.ts";
import { credOpts, loadKeypairWithOpts } from "../helpers/key-opts.ts";

// ---------------------------------------------------------------- E1

interface Unit {
  all(key: string): string[];
  one(key: string): string | undefined;
}

function parseUnit(path: string): Unit {
  const entries: { key: string; value: string }[] = [];
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";") || line.startsWith("["))
      continue;
    const i = line.indexOf("=");
    if (i > 0) entries.push({ key: line.slice(0, i).trim(), value: line.slice(i + 1).trim() });
  }
  const all = (key: string) => entries.filter((e) => e.key === key).map((e) => e.value);
  return { all, one: (key) => all(key).at(-1) };
}

const words = (vs: string[]) => vs.flatMap((v) => v.split(/\s+/)).filter((w) => w !== "");
const bare = (p: string) => p.replace(/^-/, "").split(":")[0]!;

// Review round 3 F14/F16: retargeted from the (deleted) user units to the system units
// services/systemd/system/pow-*.service. ProtectHome=tmpfs + BindReadOnlyPaths -> ProtectHome=yes
// with DynamicUser; %h paths -> no /home at all.
for (const name of ["keeper", "faucet"] as const) {
  describe(`E1: pow-${name}.service filesystem view (system unit, F16)`, () => {
    const path = join(SERVICES_ROOT, `systemd/system/pow-${name}.service`);
    const u = parseUnit(path);
    const text = readFileSync(path, "utf8");
    const exec = (u.one("ExecStart") ?? "").split(/\s+/);

    it(`E1/F16: ${name}: ProtectHome=yes, DynamicUser=yes, PrivateUsers=yes, ProtectSystem=strict`, () => {
      assert.equal(u.one("ProtectHome"), "yes");
      assert.equal(u.one("DynamicUser"), "yes");
      assert.equal(u.one("PrivateUsers"), "yes");
      assert.equal(u.one("ProtectSystem"), "strict");
    });

    it(`E1/F16: ${name}: ExecStart is /opt/pow-markets/node/bin/node running the ${name} dist; no binds into /home`, () => {
      assert.equal(exec[0]!.replace(/^[-@:+!]+/, ""), "/opt/pow-markets/node/bin/node");
      assert.equal(exec[1], `/opt/pow-markets/services/${name}/dist/${name}/src/main.js`);
      const binds = words([...u.all("BindReadOnlyPaths"), ...u.all("BindPaths")]).map(bare);
      assert.ok(
        !binds.some((b) => b.startsWith("/home") || b.startsWith("%h")),
        `bind into /home: ${binds.join(" ")}`,
      );
      assert.deepEqual(u.all("BindPaths"), [], "no read-write binds");
    });

    it(`E1/F16: ${name}: the only writable place is its StateDirectory`, () => {
      assert.equal(u.one("StateDirectory"), `pow-${name}`);
      for (const p of words(u.all("ReadWritePaths")).map(bare)) {
        assert.equal(p, `/var/lib/pow-${name}`, `extra writable path ${p}`);
      }
    });

    it(`E1/F16: ${name}: keys/, .env, target/deploy and test-ledger are unreachable (no %h, no /home)`, () => {
      assert.ok(!text.includes("%h"), "unit uses %h");
      assert.ok(!text.includes("/home"), "unit names /home");
    });
  });
}

// ---------------------------------------------------------------- E4

describe("E4: 0440 is accepted only for a resolved path inside $CREDENTIALS_DIRECTORY", () => {
  function withCreds<T>(dir: string | undefined, fn: () => T): T {
    const saved = process.env.CREDENTIALS_DIRECTORY;
    if (dir === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = dir;
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = saved;
    }
  }

  it("E4: 0440 in CREDENTIALS_DIRECTORY loads; the same file is refused when the variable is unset", () => {
    const cred = makeTmpDir("e4-cred");
    const kf = writeKeypair(cred, "faucet-wallet", Keypair.generate(), 0o440);
    // F18: the temp dir is a credentials directory only through the opts seam.
    withCreds(cred, () => {
      assert.ok(
        loadKeypairWithOpts(kf.path, credOpts(cred)).publicKey.equals(kf.keypair.publicKey),
      );
    });
    withCreds(undefined, () => {
      assert.throws(
        () => loadKeypairFile(kf.path),
        (e: unknown) => e instanceof RefusalError && e.code === "key",
      );
    });
  });

  it("E4: a symlink inside CREDENTIALS_DIRECTORY to a 0440 file outside it is refused (resolved path)", () => {
    const cred = makeTmpDir("e4-cred-link");
    const outside = writeKeypair(makeTmpDir("e4-outside"), "k", Keypair.generate(), 0o440);
    const link = join(cred, "keeper.json");
    symlinkSync(outside.path, link);
    withCreds(cred, () => {
      assert.throws(
        () => loadKeypairWithOpts(link, credOpts(cred)),
        (e: unknown) => e instanceof RefusalError && e.code === "key",
      );
    });
  });

  it("E4: 0600 and 0400 load anywhere when CREDENTIALS_DIRECTORY is unset", () => {
    const d = makeTmpDir("e4-plain");
    for (const mode of [0o600, 0o400]) {
      const kf = writeKeypair(d, `k${mode.toString(8)}`, Keypair.generate(), mode);
      withCreds(undefined, () => {
        assert.ok(loadKeypairFile(kf.path).publicKey.equals(kf.keypair.publicKey));
      });
    }
  });
});

// ---------------------------------------------------------------- E7

describe("E7: repo root not found → RefusalError (exit 2) at env-parse time, not a crash at load", () => {
  const copy = join(makeTmpDir("e7"), "services");

  before(() => {
    const npm = join(dirname(process.execPath), "npm");
    const r = spawnSync(npm, ["run", "build"], {
      cwd: SERVICES_ROOT,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` },
    });
    assert.equal(r.status, 0, `npm run build failed:\n${r.stdout}\n${r.stderr}`);
    // A copy of the built services outside the repo checkout (node_modules linked, not copied).
    for (const pkg of ["keeper", "faucet"]) {
      cpSync(join(SERVICES_ROOT, pkg, "dist"), join(copy, pkg, "dist"), { recursive: true });
      cpSync(join(SERVICES_ROOT, pkg, "package.json"), join(copy, pkg, "package.json"));
    }
    symlinkSync(join(SERVICES_ROOT, "node_modules"), join(copy, "node_modules"));
    assert.ok(existsSync(join(copy, "keeper/dist/keeper/src/settings.js")));
  });

  for (const [pkg, fn] of [
    ["keeper", "parseKeeperEnv"],
    ["faucet", "parseFaucetEnv"],
  ] as const) {
    it(`E7: importing ${pkg} settings outside the repo works; ${fn}({}) refuses with exit code 2`, async () => {
      // HOME points elsewhere too, so no fallback can find ~/pow-markets.
      const savedHome = process.env.HOME;
      process.env.HOME = makeTmpDir("e7-home-inproc");
      try {
        const mod = (await import(
          pathToFileURL(join(copy, `${pkg}/dist/${pkg}/src/settings.js`)).href
        )) as Record<string, (e: Record<string, string | undefined>) => unknown>;
        const parse = mod[fn]!;
        assert.throws(
          () => parse({ RPC_URL: "http://127.0.0.1:1" }),
          (e: unknown) => {
            const x = e as { exitCode?: unknown; name?: unknown; code?: unknown };
            assert.equal(x.exitCode, 2, `expected a refusal (exit 2), got ${String(e)}`);
            assert.equal(typeof x.code, "string");
            return true;
          },
        );
      } finally {
        process.env.HOME = savedHome;
      }
    });

    it(`E7: ${pkg} main.js run outside the repo exits 2 (refused), not 1 (crash)`, () => {
      const r = spawnSync(process.execPath, [join(copy, `${pkg}/dist/${pkg}/src/main.js`)], {
        cwd: copy,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: makeTmpDir("e7-home"),
          RPC_URL: "http://127.0.0.1:1",
        },
        timeout: 30_000,
      });
      assert.equal(r.status, 2, `exit ${String(r.status)}\n${r.stdout}\n${r.stderr}`);
    });
  }
});
