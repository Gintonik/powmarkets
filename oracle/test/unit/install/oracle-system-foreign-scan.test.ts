// docs/oracle.md section 23 (rounds 8 and 9): the pure parts of the scan of the other units of the host, and the
// runtime-credential listing. FAST test: the functions are cut out of scripts/devnet-oracle-system.sh (by name) and run
// under bash; the slow suites run the whole script through `verify`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../scripts/devnet-oracle-system.sh",
);
const TEXT = readFileSync(SCRIPT, "utf8");

/** The text of the top-level bash function `name` (from `name() {` to the first line that is `}`). */
function fn(name: string): string {
  const lines = TEXT.split("\n");
  const a = lines.findIndex((l) => l.startsWith(`${name}() {`));
  assert.ok(a >= 0, `${name}() is not in the script`);
  const b = lines.findIndex((l, i) => i > a && l === "}");
  assert.ok(b > a, `${name}() has no end`);
  return lines.slice(a, b + 1).join("\n");
}
const PRE = [
  "set -euo pipefail",
  "KEEPER_CRED_NAME=keeper-key",
  "NET_CRED_NAMES=(meteofrance-apikey)",
  "CRED_NAMES=(oracle-ipc-token-a oracle-signer-a-key oracle-ipc-token-b oracle-signer-b-key)",
  'OWN_CREDS=("${NET_CRED_NAMES[@]}" "${CRED_NAMES[@]}" "$KEEPER_CRED_NAME")',
].join("\n");
function bash(
  fns: string[],
  call: string,
  opts: string[] = [],
): { out: string; status: number | null } {
  const code = `${PRE}\n${fns.map(fn).join("\n")}\n${call}\n`;
  const r = spawnSync("bash", [...opts, "-c", code], { encoding: "utf8" });
  return { out: r.stdout, status: r.status };
}
const norm = (p: string): string => bash(["path_norm"], `path_norm '${p}'`).out.trim();
const problem = (id: string, path: string): string =>
  bash(
    ["is_own_cred", "path_norm", "cred_path_problem"],
    `cred_path_problem '${id}' '${path}'`,
  ).out.trim();
const FNS = ["is_own_cred", "path_norm", "cred_path_problem"];

describe("path_norm: string normalisation only", () => {
  it("drops //, . and resolves .. without reading anything", () => {
    assert.equal(norm("/etc//credstore/./x"), "/etc/credstore/x");
    assert.equal(norm("/etc/foo/../credstore/x"), "/etc/credstore/x");
    assert.equal(norm("/run/credentials/a/../../../etc"), "/etc");
    assert.equal(norm("/a/b/.."), "/a");
  });
  it("/.. is /, and a path that cancels out is /", () => {
    assert.equal(norm("/.."), "/");
    assert.equal(norm("/../../etc"), "/etc");
    assert.equal(norm("/a/.."), "/");
    assert.equal(norm("/"), "/");
  });
  it("a trailing slash goes", () => {
    assert.equal(norm("/etc/credstore/"), "/etc/credstore");
  });
});

describe("cred_path_problem: which (id, path) pairs of a foreign unit reach our credentials", () => {
  it("one of our ids is a problem whatever the path", () => {
    for (const id of [
      "meteofrance-apikey",
      "oracle-ipc-token-a",
      "oracle-signer-b-key",
      "keeper-key",
    ])
      assert.equal(problem(id, "/somewhere/else"), id);
  });
  it("an id that is not in the lists is not (no family guess)", () => {
    assert.equal(problem("oracle-signer-q-key", "/somewhere/else"), "");
    assert.equal(problem("mint-authority-key", "mint-authority-key"), "");
  });
  it("every credential store, and anything below it, is a problem", () => {
    for (const root of [
      "/etc/credstore",
      "/etc/credstore.encrypted",
      "/run/credstore",
      "/run/credstore.encrypted",
      "/usr/lib/credstore",
      "/usr/lib/credstore.encrypted",
      "/run/credentials",
    ]) {
      assert.equal(problem("x", root), `path ${root}`);
      assert.equal(problem("x", `${root}/foo/bar`), `path ${root}/foo/bar`);
    }
  });
  it("`.` and `..` segments and doubled slashes do not hide a store", () => {
    assert.match(problem("x", "/etc/foo/../credstore/k"), /^path /);
    assert.match(problem("x", "/etc//credstore/./k"), /^path /);
    assert.match(problem("x", "/tmp/../run/credentials/u.service/k"), /^path /);
  });
  it("a parent of a store is a problem: /, /etc, /run, /usr, /usr/lib", () => {
    for (const p of ["/", "/etc", "/run", "/usr", "/usr/lib", "/etc/", "/run/../etc"])
      assert.match(problem("x", p), /^path .* \(a parent of /, p);
  });
  it("unrelated paths and siblings of a store are not", () => {
    for (const p of [
      "/etc/hosts",
      "/etc/credstore-other/x",
      "/etc/credstoreX",
      "/var/lib/x",
      "/usr/lib/systemd/x",
      "/run/user/1000/x",
      "/run/credentialsX",
    ])
      assert.equal(problem("x", p), "", p);
  });
  it("a non-absolute path is a credential name looked up in the stores: ours is a problem", () => {
    assert.equal(problem("MF_KEY", "meteofrance-apikey"), "path meteofrance-apikey");
    assert.equal(problem("MF_KEY", "sub/keeper-key"), "path sub/keeper-key");
    assert.equal(problem("MF_KEY", "other-name"), "");
  });
  it("set -e safe: a clean pair returns 0", () => {
    const r = bash(FNS, "cred_path_problem x /var/lib/x; echo reached");
    assert.equal(r.status, 0);
    assert.match(r.out, /reached/);
  });
});

describe("unit_runtime_problem: safe under errexit on its own, and told apart", () => {
  // sudo is a function: `test -e` / `test -d` answer by TEST_E / TEST_D, `find` by FIND_RC and FIND_OUT
  const harness = (env: string, text = "[Service]\nExecStart=/x\n"): string =>
    [
      'SYS=""',
      "systemctl() { echo running; }",
      'unit_load_values() { cat > /dev/null; if [ -n "${WANT:-}" ]; then echo "$WANT"; fi; }',
      "sudo() {",
      '  case "$1" in',
      '    test) if [ "$2" = -e ]; then return "${TEST_E:-0}"; fi; return "${TEST_D:-0}" ;;',
      '    find) printf "${FIND_OUT:-}"; return "${FIND_RC:-0}" ;;',
      "  esac",
      "}",
      env,
      `unit_runtime_problem u.service a '${text}' active`,
      "echo reached",
    ].join("\n");
  const go = (env: string, opts: string[] = []) =>
    bash(["unit_runtime_problem"], harness(env), opts);
  it("a failing find is reported and the function returns (also with inherit_errexit)", () => {
    for (const opts of [[], ["-O", "inherit_errexit"]]) {
      const r = go("FIND_RC=3", opts);
      assert.match(r.out, /its runtime credentials cannot be listed/, JSON.stringify(opts));
      assert.match(r.out, /reached/, JSON.stringify(opts));
    }
  });
  it("an existing directory that cannot be listed is a problem even when the unit names nothing", () => {
    const r = go("FIND_RC=1; WANT=''");
    assert.match(r.out, /its runtime credentials cannot be listed/);
  });
  it("a missing directory of a unit that names nothing is fine; of one that names a credential it is not", () => {
    const none = go("TEST_E=1; WANT=''");
    assert.equal(none.out.replace("reached", "").trim(), "");
    const some = go("TEST_E=1; WANT=meteofrance-apikey");
    assert.match(some.out, /lacks credentials its unit names: meteofrance-apikey/);
    assert.match(some.out, /ActiveState active/);
  });
  it("a sudo that does not work at all (the parent cannot be tested either) is `cannot be listed`", () => {
    const r = go("TEST_E=1; TEST_D=1; WANT=meteofrance-apikey");
    assert.match(r.out, /its runtime credentials cannot be listed/);
  });
  it("a name with a newline-free odd character is refused, an extra and a missing name are told apart", () => {
    const odd = go("FIND_OUT='a b\\0'");
    assert.match(odd.out, /name outside \[A-Za-z0-9_\.-\]/);
    const extra = go("FIND_OUT='.k\\0'; WANT=''");
    assert.match(extra.out, /holds credentials its unit does not name: \.k/);
    const miss = go("FIND_OUT=''; WANT=need-it");
    assert.match(
      miss.out,
      /lacks credentials its unit names: need-it \(is the file in \/etc\/credstore/,
    );
  });
});
