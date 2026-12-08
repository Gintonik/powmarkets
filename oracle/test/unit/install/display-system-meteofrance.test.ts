// scripts/devnet-display-system.sh and the Météo-France key (docs/oracle.md §20.22 "Installers": "install does the
// same for the recorder unit, and its verify step the same check"): LoadCredential=meteofrance-apikey is written into
// the recorder unit ONLY if /etc/credstore/meteofrance-apikey exists at install time (under POW_SYS_ROOT); otherwise
// the line is omitted and the installer prints that the Météo-France key is not installed; a key installed later
// takes effect at the next install. The recorder still gets no other credential and no env file. Run inside the fake
// repo and fake system root of ../../helpers/display-install.ts. THROWAWAY key values only. Written from the spec.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import {
  UNIT_NAME,
  buildDisplayRepo,
  recorderState,
  type DisplayRepo,
  type RunResult,
} from "../../helpers/display-install.ts";
import { filesHoldingKey, throwawayKey } from "../../helpers/meteofrance-obs.ts";

after(removeTmpDirs);

const CRED = "/etc/credstore/meteofrance-apikey";
const LINE = "LoadCredential=meteofrance-apikey";
const NOT_INSTALLED =
  /m[ée]t[ée]o-?france[^\n]*not installed|not installed[^\n]*m[ée]t[ée]o-?france/i;

const show = (r: RunResult) =>
  `exit ${String(r.status)}\n--- output\n${r.output}\n--- calls\n${r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n")}`;
const read = (p: string) => readFileSync(p, "utf8");
const meaningful = (t: string) =>
  t
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith(";"));
const credLines = (t: string) =>
  meaningful(t).filter((l) =>
    /^(LoadCredential|SetCredential|LoadCredentialEncrypted|ImportCredential)=/.test(l),
  );
const unitSrc = (repo: DisplayRepo) => join(repo.root, "services/systemd/system", UNIT_NAME);
function assertOk(r: RunResult): void {
  assert.equal(r.signal, null, `timed out\n${show(r)}`);
  assert.equal(r.status, 0, show(r));
}
function serviceSection(t: string): string[] {
  const out: string[] = [];
  let inS = false;
  for (const l of meaningful(t)) {
    if (/^\[.*\]$/.test(l)) inS = l === "[Service]";
    else if (inS) out.push(l);
  }
  return out;
}
const installKey = (repo: DisplayRepo, key: string) => {
  repo.writeSys(CRED, `${key}\n`, 0o400);
};

describe("display install without the key: no credential, a note", () => {
  it("exits 0, active, no LoadCredential at all, and prints that the Météo-France key is not installed", () => {
    const repo = buildDisplayRepo();
    const r = repo.run(["install"]);
    assertOk(r);
    assert.equal(recorderState(repo), "active");
    assert.deepEqual(credLines(read(repo.sys.unit)), []);
    assert.match(r.output, NOT_INSTALLED, show(r));
  });
});

describe("display install with the key: exactly LoadCredential=meteofrance-apikey on the recorder", () => {
  it("one credential line, in [Service]; the rest is what an install without the key renders; active; key never printed or copied", () => {
    const plain = buildDisplayRepo();
    assertOk(plain.run(["install"]));
    const plainUnit = read(plain.sys.unit);

    const repo = buildDisplayRepo();
    const key = throwawayKey();
    installKey(repo, key);
    const r = repo.run(["install"]);
    assertOk(r);
    assert.equal(recorderState(repo), "active");
    const t = read(repo.sys.unit);
    assert.deepEqual(credLines(t), [LINE]);
    assert.ok(serviceSection(t).includes(LINE), "the line is not in [Service]");
    assert.deepEqual(
      meaningful(t).filter((l) => l !== LINE),
      meaningful(plainUnit),
    );
    assert.doesNotMatch(r.output, NOT_INSTALLED);
    assert.ok(!r.output.includes(key), "printed the key");
    for (const c of r.calls) assert.ok(!c.args.join(" ").includes(key), `key in argv: ${c.cmd}`);
    const copies = [repo.sysRoot, repo.root, repo.home, repo.tmp]
      .flatMap((d) => filesHoldingKey(d, key))
      .filter((p) => p !== join(repo.sysRoot, CRED) && !/\/run\/credentials\//.test(p));
    assert.deepEqual(copies, [], "the key was copied somewhere");
    assert.equal(read(join(repo.sysRoot, CRED)), `${key}\n`);
  });
  it("other units in the fake system are untouched (no other unit gains the line)", () => {
    const repo = buildDisplayRepo();
    installKey(repo, throwawayKey());
    assertOk(repo.run(["install"]));
    for (const u of [
      "pow-keeper.service",
      "pow-faucet.service",
      "pow-web.service",
      "pow-inbox.service",
    ])
      assert.doesNotMatch(read(join(repo.sys.units, u)), /meteofrance/i, u);
  });
  it("a repo unit that carries another credential is still refused, key or not", () => {
    const repo = buildDisplayRepo();
    installKey(repo, throwawayKey());
    const p = unitSrc(repo);
    writeFileSync(p, read(p).replace(/^\[Service\]$/m, "[Service]\nLoadCredential=relay-key"));
    const r = repo.run(["install"]);
    assert.ok(r.status !== 0, `installed a recorder with relay-key\n${show(r)}`);
  });
});

describe("display: the key takes effect at the next install, and goes with the file", () => {
  it("installed without, key added: next install adds the line; key removed: next install drops it", () => {
    const repo = buildDisplayRepo();
    assertOk(repo.run(["install"]));
    assert.deepEqual(credLines(read(repo.sys.unit)), []);
    installKey(repo, throwawayKey());
    assertOk(repo.run(["install"]));
    assert.deepEqual(credLines(read(repo.sys.unit)), [LINE]);
    assert.equal(recorderState(repo), "active");
    rmSync(join(repo.sysRoot, CRED));
    const r = repo.run(["install"]);
    assertOk(r);
    assert.deepEqual(credLines(read(repo.sys.unit)), []);
    assert.match(r.output, NOT_INSTALLED);
  });
});
