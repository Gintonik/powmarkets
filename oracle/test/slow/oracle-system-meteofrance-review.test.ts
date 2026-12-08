// Slow suite. scripts/devnet-oracle-system.sh verify and the Météo-France key (docs/oracle.md §20.22 ruling 14): verify
// also refuses an `ImportCredential=` line naming the key on ANY unit (a checker, a key holder, the keeper), and never
// prints the key. THROWAWAY key values only. Written from the spec only.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  INSTANCES,
  buildOracleRepo,
  disposeRepos,
  writeHealth,
  type OracleRepo,
} from "../helpers/oracle-install.ts";
import {
  assertOk,
  assertRefused,
  read,
  run,
  withCredentials,
} from "../helpers/oracle-install-asserts.ts";
import { throwawayKey } from "../helpers/meteofrance-obs.ts";

after(disposeRepos);

const CRED = "/etc/credstore/meteofrance-apikey";
const SIGNER = "pow-oracle-signer@.service";
const KEYU = "pow-oracle-key@.service";

describe("verify refuses ImportCredential= naming the Météo-France key on any unit", () => {
  let repo: OracleRepo;
  let key: string;
  before(() => {
    repo = buildOracleRepo();
    withCredentials(repo);
    key = throwawayKey();
    repo.writeSys(CRED, `${key}\n`, 0o400);
    assertOk(run(repo, ["install"]));
  });
  const reload = (file: string) => {
    repo.stub("systemctl", ["daemon-reload"]);
    if (file.includes("@."))
      for (const i of INSTANCES) repo.stub("systemctl", ["restart", file.replace("@.", `@${i}.`)]);
    else repo.stub("systemctl", ["restart", file]);
    for (const i of INSTANCES) writeHealth(repo, i);
  };
  for (const [file, label] of [
    [SIGNER, "a checker"],
    [KEYU, "a key holder"],
    ["pow-keeper.service", "the keeper"],
  ] as const)
    it(`fails when ${label} has ImportCredential=meteofrance-apikey, and never prints the key`, () => {
      const p = join(repo.sys.units, file);
      const orig = read(p);
      writeFileSync(
        p,
        orig.replace(/^\[Service\]$/m, "[Service]\nImportCredential=meteofrance-apikey"),
      );
      try {
        reload(file);
        const r = run(repo, ["verify"]);
        assertRefused(r);
        assert.ok(!r.output.includes(key));
      } finally {
        writeFileSync(p, orig);
        reload(file);
      }
      assertOk(run(repo, ["verify"]));
    });
});

describe("verify refuses any ImportCredential= and any LoadCredential= with a :path (audit L2)", () => {
  let repo: OracleRepo;
  before(() => {
    repo = buildOracleRepo();
    withCredentials(repo);
    repo.writeSys(CRED, `${throwawayKey()}\n`, 0o400);
    assertOk(run(repo, ["install"]));
  });
  const reload = (file: string) => {
    repo.stub("systemctl", ["daemon-reload"]);
    if (file.includes("@."))
      for (const i of INSTANCES) repo.stub("systemctl", ["restart", file.replace("@.", `@${i}.`)]);
    else repo.stub("systemctl", ["restart", file]);
    for (const i of INSTANCES) writeHealth(repo, i);
  };
  const broken = (file: string, edit: (t: string) => string, again: boolean): void => {
    const p = join(repo.sys.units, file);
    const orig = read(p);
    const text = edit(orig);
    assert.notEqual(text, orig, "the edit changed nothing");
    writeFileSync(p, text);
    try {
      reload(file);
      assertRefused(run(repo, ["verify"]));
    } finally {
      writeFileSync(p, orig);
      reload(file);
    }
    if (again) assertOk(run(repo, ["verify"]));
  };
  for (const [file, label] of [
    [SIGNER, "a checker"],
    [KEYU, "a key holder"],
    ["pow-keeper.service", "the keeper"],
  ] as const)
    it(`fails when ${label} has an ImportCredential= line of any name`, () => {
      broken(
        file,
        (t) => t.replace(/^\[Service\]$/m, "[Service]\nImportCredential=some.other.*"),
        true,
      );
    });
  for (const directive of [
    "LoadCredentialEncrypted=meteofrance-apikey:/etc/credstore.encrypted/x",
    "SetCredential=meteofrance-apikey:throwaway",
    "SetCredentialEncrypted=meteofrance-apikey:AAAA",
    "ImportCredential=meteofrance-*",
  ])
    for (const [file, label] of [
      [SIGNER, "a checker"],
      [KEYU, "a key holder"],
      ["pow-keeper.service", "the keeper"],
    ] as const)
      it(`fails when ${label} has ${directive.split("=")[0]!}=`, () => {
        broken(
          file,
          (t) =>
            t.replace(
              /^\[Service\]$/m,
              `[Service]
${directive}`,
            ),
          true,
        );
      });
  for (const directive of ["ImportCredential=some.other.*", "SetCredential=x:y"])
    it(`fails when a checker has an INDENTED ${directive.split("=")[0]!}= line`, () => {
      broken(
        SIGNER,
        (t) =>
          t.replace(
            /^\[Service\]$/m,
            `[Service]
  ${directive}`,
          ),
        true,
      );
    });
  it("fails when a checker's own token line is indented and has a :path", () => {
    broken(
      SIGNER,
      (t) =>
        t.replace(
          /^LoadCredential=oracle-ipc-token-%i$/m,
          "  LoadCredential=oracle-ipc-token-%i:/etc/credstore/elsewhere",
        ),
      true,
    );
  });
  it("fails when a checker's own token line has a :path", () => {
    broken(
      SIGNER,
      (t) => t.replace(/^LoadCredential=oracle-ipc-token-%i$/m, "$&:/etc/credstore/elsewhere"),
      true,
    );
  });
  it("fails when a key holder's key line has a :path", () => {
    broken(
      KEYU,
      (t) => t.replace(/^LoadCredential=oracle-signer-%i-key$/m, "$&:/etc/credstore/elsewhere"),
      true,
    );
  });
  it("fails when the Météo-France line has a :path", () => {
    broken(
      SIGNER,
      (t) =>
        t.replace(
          /^LoadCredential=meteofrance-apikey$/m,
          "LoadCredential=meteofrance-apikey:/etc/credstore/oracle-signer-a-key",
        ),
      true,
    );
  });
});

describe("generic network credentials: a checker with two listed credentials passes install and verify", () => {
  const SECOND = "frost-test-id";
  it("meteofrance-apikey plus a throwaway second listed credential: both lines on the checker template only, verify passes, a duplicate is refused", () => {
    const repo = buildOracleRepo();
    withCredentials(repo);
    repo.writeSys(CRED, `${throwawayKey()}\n`, 0o400);
    repo.writeSys(`/etc/credstore/${SECOND}`, `${throwawayKey()}\n`, 0o400);
    const env = { POW_TEST_NET_CREDS: SECOND };
    assertOk(run(repo, ["install"], env));
    const lines = (f: string) =>
      read(join(repo.sys.units, f))
        .split("\n")
        .filter((l) => l.startsWith("LoadCredential="))
        .sort();
    assert.deepEqual(lines(SIGNER), [
      `LoadCredential=${SECOND}`,
      "LoadCredential=meteofrance-apikey",
      "LoadCredential=oracle-ipc-token-%i",
    ]);
    assert.ok(!read(join(repo.sys.units, KEYU)).includes(SECOND));
    assertOk(run(repo, ["verify"], env));
    // the same credential twice on a checker is refused
    const p = join(repo.sys.units, SIGNER);
    const orig = read(p);
    writeFileSync(p, orig.replace(/^\[Service\]$/m, `[Service]\nLoadCredential=${SECOND}`));
    try {
      repo.stub("systemctl", ["daemon-reload"]);
      for (const i of INSTANCES)
        repo.stub("systemctl", ["restart", `pow-oracle-signer@${i}.service`]);
      for (const i of INSTANCES) writeHealth(repo, i);
      assertRefused(run(repo, ["verify"], env));
    } finally {
      writeFileSync(p, orig);
    }
  });
});
