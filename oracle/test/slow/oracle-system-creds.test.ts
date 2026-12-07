// Slow suite: not in the pre-commit unit run; `npm run test:slow` (the hook runs it when installer files change).
// scripts/devnet-oracle-system.sh (docs/oracle.md §19.5 and its guardrails): `creds` (the three IPC tokens),
// `creds --oracle-keys --confirm` (the hand keys into the credstore, matched by PUBLIC KEY, by the user-fd copy: G7)
// and `retire-hand-keys --confirm` (preconditions, then shred). Throwaway keys made by the helper; never the real keys/.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sudoTarget } from "../../../services/common/test/helpers/fake-repo.ts";
import {
  HAND_KEY_FILES,
  INSTANCES,
  buildOracleRepo,
  derivedPubHex,
  ls,
  makeKey,
  ownerOf,
  snapshot,
  type ChainMarket,
  type OracleRepo,
  disposeRepos,
} from "../helpers/oracle-install.ts";
import {
  assertOk,
  assertRefused,
  by,
  keeperInstallerCalls,
  keysTouched,
  mode,
  read,
  run,
  show,
  sudoBase,
  tokens,
} from "../helpers/oracle-install-asserts.ts";

const tok = (repo: OracleRepo, i: string) => join(repo.sys.credstore, `oracle-ipc-token-${i}`);
const keyCred = (repo: OracleRepo, i: string) => join(repo.sys.credstore, `oracle-signer-${i}-key`);
const OPEN_STATES = ["Created", "Trading", "Proposed", "Disputed"] as const;
const manual = (status: ChainMarket["status"]): ChainMarket => ({
  market_id: "3",
  status,
  source_id: 12,
  settlement: "manual",
});
const handKeys = (repo: OracleRepo) =>
  ls(join(repo.root, "keys")).filter((f) => /^oracle-.*\.json$/.test(f));

// ---------------------------------------------------------------- creds: the IPC tokens

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(disposeRepos);

describe("creds: the three IPC tokens", () => {
  let repo: OracleRepo;
  let credBefore: Record<string, string>;
  let r: ReturnType<typeof run>;
  before(() => {
    repo = buildOracleRepo();
    credBefore = snapshot(repo.sys.credstore);
    r = run(repo, ["creds"], {}, { trace: true });
  });

  it("creates oracle-ipc-token-a|b|c: 64 lowercase hex (32 random bytes), distinct, root 0400", () => {
    assertOk(r);
    const seen = new Set<string>();
    for (const i of INSTANCES) {
      const p = tok(repo, i);
      assert.ok(existsSync(p), `oracle-ipc-token-${i} missing`);
      const t = read(p);
      assert.match(t, /^[0-9a-f]{64}\n?$/, `token ${i} is not 64 lowercase hex`);
      seen.add(t.trim());
      assert.equal(mode(p), 0o400, `token ${i} mode ${mode(p).toString(8)}`);
      assert.equal(ownerOf(repo, p), "root:root");
    }
    assert.equal(seen.size, 3, "tokens are not distinct");
  });

  it("never printed, never in any command's argv (visible in ps), never in a log", () => {
    for (const t of tokens(repo)) {
      assert.ok(!r.output.includes(t), "a token was printed");
      for (const c of r.calls) assert.ok(!c.args.join(" ").includes(t), `token in argv: ${c.cmd}`);
      for (const f of ls(repo.tmp))
        assert.ok(
          !existsSync(join(repo.tmp, f)) || !read(join(repo.tmp, f)).includes(t),
          `token left in TMPDIR/${f}`,
        );
    }
  });

  it("atomic: each token lands by a rename inside /etc/credstore", () => {
    for (const i of INSTANCES) {
      const mv = by(r.calls, "sudo").filter(
        (c) => sudoBase(c) === "mv" && sudoTarget(c).at(-1) === tok(repo, i),
      );
      assert.equal(mv.length, 1, `no single mv onto oracle-ipc-token-${i}\n${show(r)}`);
      const src = sudoTarget(mv[0]!).at(-2) ?? "";
      assert.ok(
        src.startsWith(repo.sys.credstore + "/"),
        `token ${i} renamed from outside the credstore: ${src}`,
      );
    }
  });

  it("touches nothing else: no key credential, other credstore entries unchanged, keys/ untouched, keeper untouched", () => {
    for (const i of INSTANCES)
      assert.ok(!existsSync(keyCred(repo, i)), `creds created oracle-signer-${i}-key`);
    const after = snapshot(repo.sys.credstore);
    for (const [k, v] of Object.entries(credBefore))
      assert.equal(after[k], v, `credstore ${k} changed`);
    assert.deepEqual(keysTouched(r), [], "creds (tokens) touched keys/oracle-*");
    assert.deepEqual(keeperInstallerCalls(r), [], "creds ran the keeper installer");
  });

  it("a second run refuses and changes no token", () => {
    const before = INSTANCES.map((i) => read(tok(repo, i)));
    assertRefused(run(repo, ["creds"]));
    assert.deepEqual(
      INSTANCES.map((i) => read(tok(repo, i))),
      before,
    );
  });

  it("refuses when any one token already exists; creates none of the others", () => {
    const repo2 = buildOracleRepo();
    repo2.writeSys("/etc/credstore/oracle-ipc-token-b", "ab".repeat(32) + "\n", 0o400);
    assertRefused(run(repo2, ["creds"]));
    assert.ok(
      !existsSync(tok(repo2, "a")) && !existsSync(tok(repo2, "c")),
      "created a token next to an existing one",
    );
    assert.equal(read(tok(repo2, "b")), "ab".repeat(32) + "\n");
  });
});

// ---------------------------------------------------------------- creds --oracle-keys

describe("creds --oracle-keys --confirm: the hand keys into the credstore, by public key", () => {
  let repo: OracleRepo;
  let keysBefore: Record<string, string>;
  let r: ReturnType<typeof run>;
  before(() => {
    repo = buildOracleRepo();
    keysBefore = snapshot(join(repo.root, "keys"));
    r = run(repo, ["creds", "--oracle-keys", "--confirm"]);
  });

  it("maps each keys/oracle-*.json to the index whose config.oracleSigners entry is its PUBLIC key (not its name)", () => {
    assertOk(r);
    for (const i of INSTANCES) {
      const p = keyCred(repo, i);
      assert.ok(existsSync(p), `oracle-signer-${i}-key missing\n${show(r)}`);
      const arr = JSON.parse(read(p)) as number[];
      assert.deepEqual(arr, repo.signers[i].secret, `oracle-signer-${i}-key holds the wrong key`);
      assert.equal(mode(p), 0o400);
      assert.equal(ownerOf(repo, p), "root:root");
    }
  });

  it("prints the public keys only", () => {
    for (const i of INSTANCES)
      assert.ok(r.output.includes(repo.signers[i].pubB58), `public key ${i} not printed`);
  });

  it("G7: root never names a keys/ path (the file is opened by the user and handed over on a descriptor)", () => {
    // (run() already asserts G7 on every sudo call.) The copy reaches root on stdin:
    const viaStdin = by(r.calls, "sudo").filter(
      (c) => sudoTarget(c).includes("/dev/stdin") || ["tee", "dd", "cat"].includes(sudoBase(c)),
    );
    assert.ok(viaStdin.length >= 3, `no user-fd copy (sudo ... /dev/stdin)\n${show(r)}`);
  });

  it("leaves keys/ exactly as it was; creates no token; does not run the keeper installer", () => {
    assert.deepEqual(snapshot(join(repo.root, "keys")), keysBefore);
    for (const i of INSTANCES)
      assert.ok(!existsSync(tok(repo, i)), "creds --oracle-keys created a token");
    assert.deepEqual(keeperInstallerCalls(r), []);
  });

  it("refuses a second time (a key credential exists) and changes none", () => {
    const before = snapshot(repo.sys.credstore);
    assertRefused(run(repo, ["creds", "--oracle-keys", "--confirm"]));
    assert.deepEqual(snapshot(repo.sys.credstore), before);
  });
});

describe("creds --oracle-keys: refusals (nothing written to the credstore)", () => {
  function refusedWith(
    prep: (repo: OracleRepo) => void,
    args = ["creds", "--oracle-keys", "--confirm"],
  ) {
    const repo = buildOracleRepo();
    prep(repo);
    const before = snapshot(repo.sys.credstore);
    const r = run(repo, args);
    assertRefused(r);
    assert.deepEqual(snapshot(repo.sys.credstore), before, "credstore changed on a refusal");
    return { repo, r };
  }

  it("without --confirm: refused, and keys/oracle-* never touched", () => {
    const repo = buildOracleRepo();
    const before = snapshot(repo.sys.credstore);
    const r = run(repo, ["creds", "--oracle-keys"], {}, { trace: true });
    assertRefused(r);
    assert.deepEqual(snapshot(repo.sys.credstore), before);
    assert.deepEqual(keysTouched(r), [], "read keys/oracle-* without --confirm");
  });

  it("any oracle-signer-*-key already exists", () => {
    refusedWith((repo) => {
      repo.writeSys("/etc/credstore/oracle-signer-b-key", repo.signers.b.json, 0o400);
    });
  });
  it("two files hold the same key (two files map to one index)", () => {
    refusedWith((repo) => {
      repo.write("keys/oracle-4.json", repo.signers.a.json, 0o600);
    });
  });
  it("an index is missing", () => {
    refusedWith((repo) => {
      rmSync(join(repo.root, "keys/oracle-3.json"));
    });
  });
  it("a file's key is not in config.oracleSigners", () => {
    refusedWith((repo) => {
      repo.write("keys/oracle-9.json", makeKey().json, 0o600);
    });
  });
  it("a forged file: bytes 32..63 claim signer b's public key, but its seed derives another", () => {
    refusedWith((repo) => {
      const other = makeKey();
      const forged = [...other.secret.slice(0, 32), ...repo.signers.b.secret.slice(32)];
      assert.notEqual(derivedPubHex(forged), repo.signers.b.pubHex);
      repo.write("keys/oracle-3.json", JSON.stringify(forged), 0o600);
    });
  });
  it("an embedded public half (bytes 32..63) that disagrees with the seed: seed is signer b's, half is another key's", () => {
    refusedWith((repo) => {
      const forged = [...repo.signers.b.secret.slice(0, 32), ...makeKey().secret.slice(32)];
      assert.equal(derivedPubHex(forged), repo.signers.b.pubHex);
      repo.write("keys/oracle-3.json", JSON.stringify(forged), 0o600);
    });
  });
  it("a key file with mode 0644", () => {
    refusedWith((repo) => {
      chmodSync(join(repo.root, "keys/oracle-2.json"), 0o644);
    });
  });
  it("a key file over 4096 bytes", () => {
    refusedWith((repo) => {
      repo.write("keys/oracle-2.json", repo.signers.a.json + " ".repeat(5000), 0o600);
    });
  });
  it("a directory named keys/oracle-5.json", () => {
    refusedWith((repo) => {
      mkdirSync(join(repo.root, "keys/oracle-5.json"));
    });
  });
  for (const s of OPEN_STATES) {
    it(`a market on a manual source is ${s}`, () => {
      const { r } = refusedWith((repo) => {
        repo.setChain([manual(s)]);
      });
      assert.ok(r.chainCalls.length > 0, "no chain read");
    });
  }
  it("the chain cannot be read (fails closed)", () => {
    refusedWith((repo) => {
      repo.setChain([], "rpc down");
    });
  });

  it("finished manual markets and running AUTO markets do not block it", () => {
    const repo = buildOracleRepo({
      chain: [
        manual("Finalized"),
        manual("Voided"),
        { ...manual("Trading"), settlement: "auto", source_id: 40 },
      ],
    });
    assertOk(run(repo, ["creds", "--oracle-keys", "--confirm"]));
  });
});

// ---------------------------------------------------------------- creds --oracle-keys --keep-hand-keys

// Decision: automatic settlement now, while hand markets on manual sources are still open. With
// --keep-hand-keys (devnet/localnet only) the open-manual check is a printed, recorded note, not a refusal.
describe("creds --oracle-keys --keep-hand-keys --confirm: open manual markets stay on hand settlement", () => {
  const ARGS = ["creds", "--oracle-keys", "--keep-hand-keys", "--confirm"];
  const klog = (repo: OracleRepo) => join(repo.sys.etc, "keep-hand-keys.log");
  const noKeyMaterial = (t: string, repo: OracleRepo) => {
    for (const i of INSTANCES) {
      assert.ok(!t.includes(repo.signers[i].json), "key material printed or logged");
      assert.ok(!t.includes(repo.signers[i].secret.join(",")), "key material printed or logged");
    }
  };

  it("proceeds while a manual market is open, prints the note with the ids, records it, keeps the hand keys", () => {
    const repo = buildOracleRepo();
    repo.setChain([manual("Trading"), { ...manual("Proposed"), market_id: "5" }]);
    const files = handKeys(repo);
    const r = run(repo, ARGS);
    assertOk(r);
    assert.match(r.output, /hand settlement/);
    assert.match(r.output, /market 3 is Trading/);
    assert.match(r.output, /market 5 is Proposed/);
    assert.ok(r.chainCalls.length > 0, "no chain read");
    for (const i of INSTANCES)
      assert.ok(existsSync(keyCred(repo, i)), `oracle-signer-${i}-key missing`);
    assert.deepEqual(handKeys(repo), files, "the hand key files must stay");
    assert.ok(existsSync(klog(repo)), "no durable record");
    const log = read(klog(repo));
    assert.match(log, /keep-hand-keys/);
    assert.match(log, /open_manual_markets=3,5/);
    noKeyMaterial(log + r.output, repo);
  });
  it("without --keep-hand-keys the same open market still refuses, nothing written", () => {
    const repo = buildOracleRepo();
    repo.setChain([manual("Trading")]);
    const before = snapshot(repo.sys.credstore);
    assertRefused(run(repo, ["creds", "--oracle-keys", "--confirm"]));
    assert.deepEqual(snapshot(repo.sys.credstore), before);
    assert.ok(!existsSync(klog(repo)));
  });
  it("refused on a mainnet-beta config even with the flag", () => {
    const repo = buildOracleRepo();
    repo.setChain([manual("Trading")]);
    const cfg = join(repo.root, "config/devnet.json");
    writeFileSync(cfg, read(cfg).replace(/"cluster":\s*"devnet"/, '"cluster": "mainnet-beta"'));
    const before = snapshot(repo.sys.credstore);
    const r = run(repo, ARGS);
    assertRefused(r);
    assert.match(r.output, /cluster must be devnet|devnet or localnet/);
    assert.deepEqual(snapshot(repo.sys.credstore), before);
  });
  it("refused on a chain-read failure even with the flag (fails closed)", () => {
    const repo = buildOracleRepo();
    repo.setChain([], "rpc down");
    const before = snapshot(repo.sys.credstore);
    assertRefused(run(repo, ARGS));
    assert.deepEqual(snapshot(repo.sys.credstore), before);
  });
  it("an open market on an UNKNOWN source still refuses with the flag, nothing written", () => {
    const repo = buildOracleRepo();
    repo.setChain([{ ...manual("Trading"), settlement: "unknown", source_id: 999 }]);
    const before = snapshot(repo.sys.credstore);
    const r = run(repo, ARGS);
    assertRefused(r);
    assert.match(r.output, /unknown source/);
    assert.deepEqual(snapshot(repo.sys.credstore), before);
    assert.ok(!existsSync(klog(repo)));
  });
  it("with the flag and no open manual market: ok, no note about markets", () => {
    const repo = buildOracleRepo();
    const r = run(repo, ARGS);
    assertOk(r);
    assert.doesNotMatch(r.output, /NOTE \(--keep-hand-keys\)/);
    assert.match(read(klog(repo)), /open_manual_markets=none/);
  });
  it("retire-hand-keys still refuses with an open manual market after such a creds run", () => {
    const repo = buildOracleRepo();
    assertOk(run(repo, ["creds"]));
    repo.setChain([manual("Trading")]);
    assertOk(run(repo, ARGS));
    const before = snapshot(join(repo.root, "keys"));
    assertRefused(run(repo, ["retire-hand-keys", "--confirm"]));
    assert.deepEqual(snapshot(join(repo.root, "keys")), before, "keys/ changed on a refusal");
  });
});

// ---------------------------------------------------------------- retire-hand-keys

describe("retire-hand-keys --confirm", () => {
  function ready(): OracleRepo {
    const repo = buildOracleRepo();
    assertOk(run(repo, ["creds"]));
    assertOk(run(repo, ["creds", "--oracle-keys", "--confirm"]));
    return repo;
  }
  function refusedKeepsKeys(repo: OracleRepo, args = ["retire-hand-keys", "--confirm"]) {
    const before = snapshot(join(repo.root, "keys"));
    const r = run(repo, args);
    assertRefused(r);
    assert.deepEqual(snapshot(join(repo.root, "keys")), before, "keys/ changed on a refusal");
    assert.deepEqual(by(r.calls, "shred"), [], "shred ran on a refusal");
    return r;
  }

  it("without --confirm: refused, nothing shredded", () => {
    refusedKeepsKeys(ready(), ["retire-hand-keys"]);
  });
  it("refuses while a key credential is missing", () => {
    const repo = ready();
    rmSync(keyCred(repo, "c"));
    refusedKeepsKeys(repo);
  });
  it("refuses when a credential's public key is not config.oracleSigners[i] (a and b swapped)", () => {
    const repo = ready();
    for (const [i, j] of [
      ["a", "b"],
      ["b", "a"],
    ] as const) {
      chmodSync(keyCred(repo, i), 0o600);
      writeFileSync(keyCred(repo, i), repo.signers[j].json);
      chmodSync(keyCred(repo, i), 0o400);
    }
    refusedKeepsKeys(repo);
  });
  for (const s of OPEN_STATES) {
    it(`refuses while a market on a manual source is ${s}`, () => {
      const repo = ready();
      repo.setChain([manual(s)]);
      refusedKeepsKeys(repo);
    });
  }
  it("refuses when the chain cannot be read", () => {
    const repo = ready();
    repo.setChain([], "rpc down");
    refusedKeepsKeys(repo);
  });

  describe("all preconditions hold", () => {
    let repo: OracleRepo;
    let others: Record<string, string>;
    let sysBefore: Record<string, string>;
    let r: ReturnType<typeof run>;
    before(() => {
      repo = ready();
      others = Object.fromEntries(
        ls(join(repo.root, "keys"))
          .filter((f) => !(f in HAND_KEY_FILES))
          .map((f) => [f, read(join(repo.root, "keys", f))]),
      );
      sysBefore = snapshot(repo.sysRoot);
      r = run(repo, ["retire-hand-keys", "--confirm"]);
    });

    it("exits 0; every keys/oracle-*.json is gone, shredded by the user (shred -u, never through sudo)", () => {
      assertOk(r);
      assert.deepEqual(handKeys(repo), []);
      const sh = by(r.calls, "shred");
      for (const f of Object.keys(HAND_KEY_FILES))
        assert.ok(
          sh.some((c) => c.args.includes("-u") || c.args.some((a) => /^-[a-z]*u/.test(a))) &&
            sh.some((c) => c.args.some((a) => a.endsWith(`keys/${f}`))),
          `keys/${f} not shredded with -u\n${show(r)}`,
        );
      assert.ok(!by(r.calls, "sudo").some((c) => sudoBase(c) === "shred"), "shred through sudo");
    });

    it("prints the credentials' public keys (derived by root), and no key bytes", () => {
      for (const i of INSTANCES)
        assert.ok(r.output.includes(repo.signers[i].pubB58), `public key ${i} not printed`);
    });

    it("writes nothing else: other keys and the whole system root unchanged", () => {
      for (const [f, t] of Object.entries(others))
        assert.equal(read(join(repo.root, "keys", f)), t, `keys/${f} changed`);
      assert.deepEqual(snapshot(repo.sysRoot), sysBefore);
      assert.deepEqual(keeperInstallerCalls(r), []);
    });
  });

  for (const [label, render] of [
    ["compact (as solana-keygen writes it)", (k: number[]) => JSON.stringify(k)],
    ["pretty-printed over 66 lines", (k: number[]) => JSON.stringify(k, null, 2)],
  ] as const) {
    it(`another copy of an oracle key in $HOME, ${label}: shreds keys/oracle-*, lists the copy, refuses to finish, leaves it`, () => {
      const repo = ready();
      const copy = join(repo.home, "old-backup/oracle-b-copy.json");
      mkdirSync(join(repo.home, "old-backup"), { recursive: true });
      writeFileSync(copy, render(repo.signers.b.secret), { mode: 0o600 });
      const wallet = join(repo.home, "wallet.json");
      writeFileSync(wallet, makeKey().json, { mode: 0o600 }); // a key, but no oracle signer
      const r = run(repo, ["retire-hand-keys", "--confirm"]);
      assertRefused(r);
      assert.ok(r.output.includes(copy), `the other copy is not listed\n${show(r)}`);
      assert.ok(!r.output.includes(wallet), "a non-oracle key file was listed");
      assert.ok(
        existsSync(copy),
        "the script removed the other copy itself (it writes nothing else)",
      );
      assert.deepEqual(handKeys(repo), [], "keys/oracle-*.json not shredded first");
      assert.ok(readFileSync(wallet, "utf8").length > 0);
    });
  }
});
