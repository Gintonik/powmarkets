// Review round 1 regressions (services/REVIEW-1-DECISIONS.md, docs/services.md §7(d)) that live in
// common: D1 repo-root paths from dist/, D14 optional `keeper` in the config, D15 credential-file
// key modes and the systemd unit directives.
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Keypair } from "@solana/web3.js";
import { loadConfig } from "../../src/config.ts";
import { loadKeypairFile } from "../../src/keys.ts";
import { RefusalError } from "../../src/refusal.ts";
import { REPO_ROOT, SERVICES_ROOT } from "../helpers/env.ts";
import { configJson } from "../helpers/misc.ts";
import { makeTmpDir } from "../helpers/tmp.ts";
import { writeKeypair } from "../helpers/keys.ts";
import { credOpts, loadKeypairWithOpts } from "../helpers/key-opts.ts";

const KEEPER_DIST = join(SERVICES_ROOT, "keeper/dist/keeper/src/settings.js");
const FAUCET_DIST = join(SERVICES_ROOT, "faucet/dist/faucet/src/settings.js");

const expected = {
  config: join(REPO_ROOT, "config/devnet.json"),
  idl: join(REPO_ROOT, "target/idl/pow_markets.json"),
  keeperKey: join(REPO_ROOT, "keys/keeper.json"),
  mintAuthority: join(REPO_ROOT, "keys/powusd-mint-authority.json"),
  faucetWallet: join(REPO_ROOT, "keys/faucet-wallet.json"),
};

interface PathSettings {
  configPath: string;
  idlPath: string;
  keypairPath?: string;
  mintAuthorityPath?: string;
  walletPath?: string;
}

describe("D1: default paths resolve to the repo root from dist/ (after npm run build)", () => {
  before(() => {
    const npm = join(dirname(process.execPath), "npm");
    const r = spawnSync(npm, ["run", "build"], {
      cwd: SERVICES_ROOT,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` },
    });
    assert.equal(r.status, 0, `npm run build failed:\n${r.stdout}\n${r.stderr}`);
    assert.ok(existsSync(KEEPER_DIST), `${KEEPER_DIST} missing after build`);
    assert.ok(existsSync(FAUCET_DIST), `${FAUCET_DIST} missing after build`);
  });

  it("D1: dist parseKeeperEnv({}) gives <repo>/config/devnet.json, target/idl, keys/keeper.json", async () => {
    const m = (await import(pathToFileURL(KEEPER_DIST).href)) as {
      parseKeeperEnv: (e: Record<string, string | undefined>) => PathSettings;
    };
    const s = m.parseKeeperEnv({});
    assert.equal(s.configPath, expected.config);
    assert.equal(s.idlPath, expected.idl);
    assert.equal(s.keypairPath, expected.keeperKey);
  });

  it("D1: dist parseFaucetEnv({}) gives <repo>/config/devnet.json, target/idl and the two key paths", async () => {
    const m = (await import(pathToFileURL(FAUCET_DIST).href)) as {
      parseFaucetEnv: (e: Record<string, string | undefined>) => PathSettings;
    };
    const s = m.parseFaucetEnv({});
    assert.equal(s.configPath, expected.config);
    assert.equal(s.idlPath, expected.idl);
    assert.equal(s.mintAuthorityPath, expected.mintAuthority);
    assert.equal(s.walletPath, expected.faucetWallet);
  });

  it("D1: the dist defaults do not depend on the working directory", () => {
    const script = join(makeTmpDir("d1"), "print.mjs");
    writeFileSync(
      script,
      `const k = await import(${JSON.stringify(pathToFileURL(KEEPER_DIST).href)});\n` +
        `const f = await import(${JSON.stringify(pathToFileURL(FAUCET_DIST).href)});\n` +
        `const a = k.parseKeeperEnv({}); const b = f.parseFaucetEnv({});\n` +
        `console.log(JSON.stringify([a.configPath, a.idlPath, a.keypairPath, b.configPath, b.mintAuthorityPath, b.walletPath]));\n`,
    );
    const r = spawnSync(process.execPath, [script], { cwd: tmpdir(), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.trim()), [
      expected.config,
      expected.idl,
      expected.keeperKey,
      expected.config,
      expected.mintAuthority,
      expected.faucetWallet,
    ]);
  });

  it("D1: the source (type-stripped) defaults are the same absolute paths", async () => {
    const k = await import("../../../keeper/src/settings.ts");
    const f = await import("../../../faucet/src/settings.ts");
    assert.equal(k.parseKeeperEnv({}).configPath, expected.config);
    assert.equal(k.parseKeeperEnv({}).keypairPath, expected.keeperKey);
    assert.equal(f.parseFaucetEnv({}).walletPath, expected.faucetWallet);
  });
});

describe("D14: optional public `keeper` in the config", () => {
  const dir = makeTmpDir("d14");
  const good = configJson({
    cluster: "localnet",
    powusdMint: Keypair.generate().publicKey,
    powusdMintAuthority: Keypair.generate().publicKey,
    admin: Keypair.generate().publicKey,
    oracleSigners: [Keypair.generate().publicKey],
    oracleThreshold: 1,
  });
  let n = 0;
  const write = (v: unknown): string => {
    const p = join(dir, `c${n++}.json`);
    writeFileSync(p, JSON.stringify(v));
    return p;
  };

  it("D14: config.keeper absent → undefined", () => {
    assert.equal(loadConfig(write(good)).keeper, undefined);
  });

  it("D14: config.keeper present → parsed as a public key", () => {
    const k = Keypair.generate().publicKey;
    assert.ok(loadConfig(write({ ...good, keeper: k.toBase58() })).keeper?.equals(k));
  });

  it("D14: a malformed config.keeper refuses (config)", () => {
    assert.throws(
      () => loadConfig(write({ ...good, keeper: "not-a-key-0OIl" })),
      (e: unknown) => e instanceof RefusalError && e.code === "config",
    );
  });
});

describe("D15: credential files (systemd LoadCredential): 0400 anywhere, 0440 only in CREDENTIALS_DIRECTORY", () => {
  const dir = makeTmpDir("d15-keys");
  it("D15: key file mode 400 loads", () => {
    const kf = writeKeypair(dir, "cred-400", Keypair.generate(), 0o400);
    assert.ok(loadKeypairFile(kf.path).publicKey.equals(kf.keypair.publicKey));
  });

  // E4 (review 2): 0440 only inside $CREDENTIALS_DIRECTORY. F18 (review 3): the temp dir is
  // accepted as a credentials directory only through the loadKeypairFile opts seam.
  it("D15/E4: key file mode 440 inside a dir set as CREDENTIALS_DIRECTORY loads", () => {
    const credDir = makeTmpDir("d15-creddir");
    const kf = writeKeypair(credDir, "keeper", Keypair.generate(), 0o440);
    const saved = process.env.CREDENTIALS_DIRECTORY;
    process.env.CREDENTIALS_DIRECTORY = credDir;
    try {
      assert.ok(
        loadKeypairWithOpts(kf.path, credOpts(credDir)).publicKey.equals(kf.keypair.publicKey),
      );
    } finally {
      if (saved === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = saved;
    }
  });

  it("D15/E4: key file mode 440 outside CREDENTIALS_DIRECTORY is refused", () => {
    const credDir = makeTmpDir("d15-creddir-other");
    const kf = writeKeypair(dir, "cred-440", Keypair.generate(), 0o440);
    const saved = process.env.CREDENTIALS_DIRECTORY;
    try {
      for (const value of [undefined, credDir]) {
        if (value === undefined) delete process.env.CREDENTIALS_DIRECTORY;
        else process.env.CREDENTIALS_DIRECTORY = value;
        assert.throws(
          () => loadKeypairWithOpts(kf.path, value === undefined ? {} : credOpts(value)),
          (e: unknown) => e instanceof RefusalError && e.code === "key",
          `CREDENTIALS_DIRECTORY=${String(value)}`,
        );
      }
    } finally {
      if (saved === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = saved;
    }
  });
  for (const mode of [0o640, 0o444, 0o404]) {
    it(`D15: mode ${mode.toString(8)} is still refused`, () => {
      const kf = writeKeypair(dir, `bad-${mode.toString(8)}`, Keypair.generate(), mode);
      assert.throws(
        () => loadKeypairFile(kf.path),
        (e: unknown) => e instanceof RefusalError && e.code === "key",
      );
    });
  }
});

// ---------------------------------------------------------------- D15 systemd units
// Review round 3 F14/F16: retargeted from the (deleted) user units services/systemd/pow-*.service to
// the system units services/systemd/system/pow-*.service. Every assertion that still applies is
// kept; each user-unit-only assertion is replaced by its system equivalent.

interface Unit {
  text: string;
  entries: { key: string; value: string }[];
  all(key: string): string[];
  one(key: string): string | undefined;
  env(): Map<string, string>;
}

function parseUnit(path: string): Unit {
  const text = readFileSync(path, "utf8");
  const entries: { key: string; value: string }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";") || line.startsWith("["))
      continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    entries.push({ key: line.slice(0, i).trim(), value: line.slice(i + 1).trim() });
  }
  const all = (key: string) => entries.filter((e) => e.key === key).map((e) => e.value);
  return {
    text,
    entries,
    all,
    one: (key) => all(key).at(-1),
    env: () => {
      const m = new Map<string, string>();
      for (const v of all("Environment")) {
        for (const tok of v.match(/"[^"]*"|\S+/g) ?? []) {
          const t = tok.replace(/^"|"$/g, "");
          const j = t.indexOf("=");
          if (j > 0) m.set(t.slice(0, j), t.slice(j + 1));
        }
      }
      return m;
    },
  };
}

function words(values: string[]): string[] {
  return values.flatMap((v) => v.split(/\s+/)).filter((w) => w !== "");
}

const UNITS = {
  keeper: join(SERVICES_ROOT, "systemd/system/pow-keeper.service"),
  faucet: join(SERVICES_ROOT, "systemd/system/pow-faucet.service"),
};

describe("D15 / D5: systemd unit files (system units, F16)", () => {
  const units = { keeper: parseUnit(UNITS.keeper), faucet: parseUnit(UNITS.faucet) };

  for (const [name, u] of Object.entries(units)) {
    it(`D15: ${name}: hardening directives of §5 are present`, () => {
      assert.equal(u.one("ProtectProc"), "invisible");
      assert.equal(u.one("ProtectClock"), "yes");
      assert.equal(u.one("ProtectHostname"), "yes");
      assert.equal(u.one("ProtectKernelLogs"), "yes");
      assert.equal(u.one("RestrictNamespaces"), "yes");
      assert.ok(
        words(u.all("SystemCallFilter")).includes("@system-service"),
        "SystemCallFilter=@system-service",
      );
      assert.equal(u.one("SystemCallArchitectures"), "native");
      assert.equal(u.one("NoNewPrivileges"), "yes");
      assert.equal(u.one("ProtectSystem"), "strict");
      assert.equal(u.one("Restart"), "on-failure");
      assert.equal(u.one("RestartSec"), "30");
      assert.ok(words(u.all("RestartPreventExitStatus")).includes("2"));
      // F16: the user-unit ReadWritePaths=%h/.local/state/pow-markets -> StateDirectory.
      assert.equal(u.one("StateDirectory"), `pow-${name}`);
    });

    it(`D15/F16: ${name}: other keys, the repo .env and ~/.config/solana are out of reach (no /home at all)`, () => {
      // System equivalent of InaccessiblePaths=%h/pow-markets/{keys,.env} and %h/.config/solana:
      // a throwaway user that cannot see /home.
      assert.equal(u.one("ProtectHome"), "yes");
      assert.equal(u.one("DynamicUser"), "yes");
      assert.equal(u.one("PrivateUsers"), "yes");
      assert.equal(u.one("ProtectSystem"), "strict");
      const active = u.entries.map((e) => `${e.key}=${e.value}`).join("\n");
      assert.ok(!active.includes("%h"), "a directive uses %h");
      assert.ok(!u.text.includes("/home"), "the unit names /home");
    });

    it(`D5/F16: ${name}: EnvironmentFile is /etc/pow-markets/${name}.env`, () => {
      assert.deepEqual(
        u.all("EnvironmentFile").map((v) => v.replace(/^-/, "")),
        [`/etc/pow-markets/${name}.env`],
      );
    });

    it(`D15: ${name}: no unit names dev-wallet.json or an oracle key`, () => {
      const active = u.entries.map((e) => `${e.key}=${e.value}`).join("\n");
      assert.ok(!/dev-wallet\.json/.test(u.text), "dev-wallet.json named");
      assert.ok(!/dev-wallet/.test(active), "dev-wallet named in a directive");
      assert.ok(!/oracle/i.test(active), "an oracle key is named in a directive");
      assert.ok(!/id\.json/.test(active), "the Solana CLI wallet is named");
    });
  }

  /** F13: LoadCredential=<name> (credstore lookup, no path). */
  function credentials(u: Unit): Set<string> {
    const s = new Set<string>();
    for (const v of u.all("LoadCredential")) {
      assert.ok(!v.includes(":") && !v.includes("/"), `LoadCredential=${v} has a source path`);
      s.add(v);
    }
    return s;
  }

  it("D15/F13: keeper loads exactly its own key via LoadCredential=keeper-key and KEEPER_KEYPAIR points at %d/keeper-key", () => {
    const creds = credentials(units.keeper);
    assert.deepEqual([...creds], ["keeper-key"]);
    assert.equal(units.keeper.env().get("KEEPER_KEYPAIR"), "%d/keeper-key");
  });

  it("D15/F13: faucet loads exactly the mint authority and the faucet wallet; env paths point at %d/<name>", () => {
    const creds = credentials(units.faucet);
    assert.deepEqual([...creds].sort(), ["faucet-wallet-key", "mint-authority-key"]);
    const env = units.faucet.env();
    assert.equal(env.get("FAUCET_MINT_AUTHORITY_KEYPAIR"), "%d/mint-authority-key");
    assert.equal(env.get("FAUCET_WALLET_KEYPAIR"), "%d/faucet-wallet-key");
  });

  it("D15: the faucet sets LimitNOFILE", () => {
    const v = units.faucet.one("LimitNOFILE");
    assert.ok(v !== undefined && /^\d+(:\d+)?$/.test(v), `LimitNOFILE=${String(v)}`);
  });
});
