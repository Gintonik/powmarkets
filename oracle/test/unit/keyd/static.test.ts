// Milestone S static checks (docs/oracle.md §19.1, §19.1a, §19.4 O26, O29, O34, O36; D45): the key holder imports
// only node:* and its own files, only lock.ts imports key.ts, keyd/report.ts carries the same tag and layout as
// services/common/src/report.ts, the signer and key-holder trees never build or send a transaction, and the four
// unit files have the isolation lines §19.1a/§19.4 require.
//
// ASSUMED FILE LOCATIONS: the unit templates live with the others in services/systemd/system/ as
//   pow-oracle-key@.service, pow-oracle-key@.socket, pow-oracle-signer@.service, pow-oracle-signer@.socket.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";

const KEYD = join(ORACLE_SRC, "keyd");
const SIGNER = join(ORACLE_SRC, "signer");
const UNITS = join(REPO_ROOT, "services/systemd/system");

function tsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** Every module specifier: static imports/exports, dynamic import(), require(). */
function specifiers(src: string): string[] {
  const out: string[] = [];
  const res = [
    /\bimport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bexport\s+[^'"`;]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
    /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  ];
  for (const re of res) for (const m of src.matchAll(re)) out.push(m[1]!);
  return out;
}

const read = (p: string): string => readFileSync(p, "utf8");

describe("O36: the key holder imports only node:* and oracle/src/keyd/ files", () => {
  const files = ["main.ts", "key.ts", "report.ts", "lock.ts", "series.ts"].map((f) =>
    join(KEYD, f),
  );

  it("the five modules of §19.1 exist", () => {
    for (const f of files) assert.ok(existsSync(f), `missing ${relative(REPO_ROOT, f)}`);
  });

  it("every import is node:* or a relative path that stays inside keyd/", () => {
    const all = tsFiles(KEYD);
    assert.ok(all.length >= 5, "oracle/src/keyd/ has no modules yet");
    for (const f of all)
      for (const s of specifiers(read(f))) {
        if (s.startsWith("node:")) continue;
        assert.ok(s.startsWith("./"), `${relative(REPO_ROOT, f)} imports ${s}`);
        assert.ok(!s.includes(".."), `${relative(REPO_ROOT, f)} leaves keyd/: ${s}`);
      }
  });

  it("no dynamic code loading or network module: no eval, new Function, node:net TCP, http(s), dgram, dns", () => {
    assert.ok(tsFiles(KEYD).length > 0, "oracle/src/keyd/ has no modules yet");
    for (const f of tsFiles(KEYD)) {
      const src = read(f);
      assert.ok(!/\beval\s*\(/.test(src), `${f}: eval`);
      assert.ok(!/\bnew\s+Function\b/.test(src), `${f}: new Function`);
      for (const s of specifiers(src))
        assert.ok(
          !["node:http", "node:https", "node:http2", "node:dgram", "node:dns", "node:tls"].includes(
            s,
          ),
          `${relative(REPO_ROOT, f)} imports ${s}`,
        );
      assert.ok(!/\bfetch\s*\(/.test(src), `${f}: fetch(`);
    }
  });
});

describe("O26: inside the key holder only lock.ts imports key.ts", () => {
  it("no other module (and no test seam in src) imports key.ts", () => {
    const all = tsFiles(KEYD);
    assert.ok(all.length > 0, "oracle/src/keyd/ has no modules yet");
    for (const f of all) {
      const imports = specifiers(read(f)).filter((s) => /(^|\/)key(\.ts|\.js)?$/.test(s));
      if (f.endsWith(`/lock.ts`)) assert.ok(imports.length > 0, "lock.ts must use key.ts");
      else assert.deepEqual(imports, [], `${relative(REPO_ROOT, f)} imports key.ts`);
    }
    for (const f of tsFiles(SIGNER))
      assert.ok(
        !specifiers(read(f)).some((s) => s.includes("keyd/key")),
        `${relative(REPO_ROOT, f)} imports keyd/key`,
      );
  });
});

describe("§19.1: keyd/report.ts is the one allowed second reader of the §5.1 layout (golden vs common)", () => {
  const COMMON = join(REPO_ROOT, "services/common/src/report.ts");
  it("services/common/src/report.ts exists and exports parseReport", () => {
    assert.ok(existsSync(COMMON), "services/common/src/report.ts missing (the moved codec, §19.1)");
    assert.match(read(COMMON), /export\s+(?:function|const)\s+parseReport\b/);
  });
  it("both hold the tag POW_MARKETS_RPT1 and the length 175", () => {
    const keydReport = join(KEYD, "report.ts");
    assert.ok(existsSync(keydReport), "oracle/src/keyd/report.ts missing");
    for (const f of [keydReport, COMMON]) {
      const src = read(f);
      assert.ok(src.includes("POW_MARKETS_RPT1"), `${f}: no tag literal`);
      assert.match(src, /\b175\b/, `${f}: no 175`);
    }
  });
  it("the program's constants agree (programs/pow_markets/src/constants.rs)", () => {
    const rs = read(join(REPO_ROOT, "programs/pow_markets/src/constants.rs"));
    assert.match(rs, /REPORT_LEN:\s*usize\s*=\s*175;/);
    assert.match(rs, /REPORT_DOMAIN_TAG:\s*&\[u8;\s*16\]\s*=\s*b"POW_MARKETS_RPT1";/);
  });
  it("no other file under oracle/src outside keyd/ holds the tag literal (§1 no duplicated report code)", () => {
    const offenders = tsFiles(ORACLE_SRC).filter(
      (f) => !f.startsWith(KEYD + "/") && read(f).includes("POW_MARKETS_RPT1"),
    );
    assert.deepEqual(
      offenders.map((f) => relative(REPO_ROOT, f)),
      [],
    );
  });
});

describe("O34: signer and key holder never build or send a transaction", () => {
  it("no module under signer/ or keyd/ imports the keeper's tx builder, web3 Transaction, or sends one", () => {
    const all = [...tsFiles(SIGNER), ...tsFiles(KEYD)];
    assert.ok(all.length > 0, "oracle/src/signer/ and keyd/ have no modules yet");
    for (const f of all) {
      const src = read(f);
      const rel = relative(REPO_ROOT, f);
      for (const s of specifiers(src)) {
        assert.ok(!/keeper\/src\/tx(\.ts)?$/.test(s), `${rel} imports the keeper tx builder`);
        assert.ok(!/\/admin\//.test(s), `${rel} imports an admin tool`);
        assert.ok(!/@solana\/spl-token/.test(s), `${rel} imports spl-token`);
      }
      for (const word of [
        "sendRawTransaction",
        "sendTransaction",
        "sendAndConfirm",
        "new Transaction(",
        "VersionedTransaction",
        "TransactionMessage",
        "requestAirdrop",
        "KEEPER_KEYPAIR",
        "keeper-key",
      ])
        assert.ok(!src.includes(word), `${rel} contains ${word}`);
    }
  });
  it("the checker reads no key file: no loadKeypairFile, ORACLE_SIGNER_KEYPAIR only as a refusal", () => {
    assert.ok(tsFiles(SIGNER).length > 0, "oracle/src/signer/ has no modules yet");
    for (const f of tsFiles(SIGNER)) {
      const src = read(f);
      assert.ok(!src.includes("loadKeypairFile"), `${relative(REPO_ROOT, f)} loads a key file`);
      assert.ok(
        !/Keypair\.fromSecretKey|fromSeed\(/.test(src),
        `${relative(REPO_ROOT, f)} builds a key`,
      );
    }
  });
});

describe("O36 / O29: unit files (§19.1a, §19.2, §19.4 rev. 1 'Key holder isolation')", () => {
  const unit = (name: string): string[] => {
    const p = join(UNITS, name);
    assert.ok(existsSync(p), `missing services/systemd/system/${name}`);
    return read(p)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("#"));
  };
  const has = (lines: string[], l: string, name: string): void => {
    assert.ok(lines.includes(l), `${name} lacks: ${l}`);
  };

  it("pow-oracle-key@.service: no network, AF_UNIX only, its own key credential only", () => {
    const n = "pow-oracle-key@.service";
    const u = unit(n);
    for (const l of [
      "DynamicUser=yes",
      "PrivateNetwork=yes",
      "IPAddressDeny=any",
      "RestrictAddressFamilies=AF_UNIX",
      "MemoryMax=128M",
      "TasksMax=16",
      "LoadCredential=oracle-signer-%i-key",
      "StateDirectory=pow-oracle-key-%i pow-oracle-key-%i-hwm",
      "ProtectClock=yes",
      "NoNewPrivileges=yes",
      "PrivateUsers=yes",
      "CapabilityBoundingSet=",
    ])
      has(u, l, n);
    const creds = u.filter((l) =>
      /^(LoadCredential|LoadCredentialEncrypted|SetCredential|ImportCredential)=/.test(l),
    );
    assert.deepEqual(creds, ["LoadCredential=oracle-signer-%i-key"]);
    assert.ok(!u.some((l) => /^IPAddressAllow=/.test(l)), `${n} allows an address`);
    // The key arrives only as a credential: no Environment=/EnvironmentFile= line names the key file.
    assert.ok(
      !u.some((l) => /^(Environment|EnvironmentFile)=/.test(l) && /oracle-signer|keys\//.test(l)),
      `${n} passes the key through the environment`,
    );
    assert.ok(
      !u.some((l) => /^SupplementaryGroups=.*pow-oracle-ipc/.test(l)),
      `${n} is in the IPC group`,
    );
  });

  it("pow-oracle-key@.socket: /run/pow-oracle-key-%i/key.sock, group pow-oracle-key-%i, 0660", () => {
    const n = "pow-oracle-key@.socket";
    const u = unit(n);
    has(u, "ListenStream=/run/pow-oracle-key-%i/key.sock", n);
    has(u, "SocketGroup=pow-oracle-key-%i", n);
    has(u, "SocketMode=0660", n);
  });

  it("pow-oracle-signer@.service: no key credential, only its IPC token; in its own key group only", () => {
    const n = "pow-oracle-signer@.service";
    const u = unit(n);
    const creds = u.filter((l) =>
      /^(LoadCredential|LoadCredentialEncrypted|SetCredential)=/.test(l),
    );
    assert.deepEqual(creds, ["LoadCredential=oracle-ipc-token-%i"]);
    has(u, "SupplementaryGroups=pow-oracle-key-%i", n);
    has(u, "ProtectClock=yes", n);
    assert.ok(
      !u.some((l) => l.includes("oracle-signer-%i-key") || l.includes("ORACLE_SIGNER_KEYPAIR")),
      n,
    );
  });

  it("pow-oracle-signer@.socket: group pow-oracle-ipc, 0660, no DirectoryMode=0755 (§19.2 replaces §14.3)", () => {
    const n = "pow-oracle-signer@.socket";
    const u = unit(n);
    has(u, "ListenStream=/run/pow-oracle/signer-%i.sock", n);
    has(u, "SocketUser=root", n);
    has(u, "SocketGroup=pow-oracle-ipc", n);
    has(u, "SocketMode=0660", n);
    has(u, "Accept=no", n);
    assert.ok(!u.includes("DirectoryMode=0755"), `${n} keeps the 0755 directory`);
    assert.ok(!u.some((l) => /^SocketMode=0?666$/.test(l)), `${n}: 0666 fallback`);
  });

  it("no other unit names an oracle-signer-* credential; the keeper is in no key group", () => {
    assert.ok(existsSync(join(UNITS, "pow-oracle-key@.service")), "key-holder unit missing");
    for (const f of readdirSync(UNITS)) {
      if (f === "pow-oracle-key@.service") continue;
      const text = read(join(UNITS, f));
      assert.ok(!/oracle-signer-[%a-z]+-key/.test(text), `${f} names an oracle key credential`);
      if (f === "pow-keeper.service")
        assert.ok(!/pow-oracle-key-/.test(text), "the keeper unit is in a key-holder group");
    }
  });
});

// ------------------------------------------------------------------------------------------------ §19.7b 15, 17, 18

describe("§19.7b items 15, 17, 18: key holder from source, no core dumps, EnvironmentFile name", () => {
  const lines = (name: string): string[] =>
    read(join(UNITS, name))
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("#"));

  it("15: pow-oracle-key@.service ExecStart runs node on a .ts path under oracle/src/keyd (never dist/)", () => {
    const exec = lines("pow-oracle-key@.service").filter((l) => l.startsWith("ExecStart="));
    assert.equal(exec.length, 1, exec.join("\n"));
    const words = exec[0]!.slice("ExecStart=".length).split(/\s+/);
    assert.match(words[0]!, /\/node$/, "ExecStart does not run node");
    assert.ok(
      words.slice(1).some((w) => /\/oracle\/src\/keyd\/main\.ts$/.test(w)),
      `not a .ts path under src/keyd: ${exec[0]!}`,
    );
    assert.ok(!exec[0]!.includes("/dist/"), "the key holder runs from a build");
    assert.ok(
      !/--(experimental-)?(strip-types|transform-types|no-experimental-strip-types)/.test(exec[0]!),
    );
  });

  it("15: oracle/src/keyd/FILES.sha256 lists exactly the keyd .ts files with their sha256", () => {
    const listed = new Map<string, string>();
    for (const l of read(join(KEYD, "FILES.sha256")).split("\n")) {
      if (l.trim() === "") continue;
      const m = /^([0-9a-f]{64}) [ *]?(\S+)$/.exec(l);
      assert.ok(m, `not a sha256sum line: ${JSON.stringify(l)}`);
      const name = m[2]!.split("/").pop()!;
      assert.ok(!listed.has(name), `listed twice: ${name}`);
      listed.set(name, m[1]!);
    }
    const files = readdirSync(KEYD)
      .filter((f) => f.endsWith(".ts"))
      .sort();
    assert.deepEqual([...listed.keys()].sort(), files);
    for (const f of files)
      assert.equal(
        listed.get(f),
        createHash("sha256")
          .update(readFileSync(join(KEYD, f)))
          .digest("hex"),
        `FILES.sha256 is stale for ${f}`,
      );
  });

  it("15: every relative import inside keyd/ names a .ts file (runs under plain type stripping)", () => {
    for (const f of tsFiles(KEYD))
      for (const s of specifiers(read(f)))
        if (!s.startsWith("node:"))
          assert.match(s, /\.ts$/, `${relative(REPO_ROOT, f)} imports ${s}`);
  });

  it("17: LimitCORE=0 in both service units", () => {
    for (const n of ["pow-oracle-key@.service", "pow-oracle-signer@.service"])
      assert.ok(lines(n).includes("LimitCORE=0"), `${n} lacks LimitCORE=0`);
  });

  it("18: the checker's EnvironmentFile is /etc/pow-markets/oracle-signer-%i.env", () => {
    const env = lines("pow-oracle-signer@.service").filter((l) => l.startsWith("EnvironmentFile="));
    assert.deepEqual(env, ["EnvironmentFile=/etc/pow-markets/oracle-signer-%i.env"]);
  });
});
