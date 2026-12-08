// docs/oracle.md §20.22 ruling 14 (round 3, audit Low): `verify` normalises unit text before it checks it: backslash
// continuations are joined, whitespace around `=` is stripped, indented directives still count, comments do not.
// FAST test: the helper functions are cut out of scripts/devnet-oracle-system.sh (by name) and run under bash on
// text fixtures; the slow suites run the whole script.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
function run(fns: string[], call: string, input: string): string {
  const code = `${fns.map(fn).join("\n")}\n${call}\n`;
  const r = spawnSync("bash", ["-c", code], { input, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const forbidden = (t: string): string[] =>
  run(["unit_normalize", "unit_forbidden_lines"], "unit_forbidden_lines", t)
    .split("\n")
    .filter((l) => l !== "");
const paths = (t: string): string[] =>
  run(["unit_normalize", "unit_path_lines"], "unit_path_lines", t)
    .split("\n")
    .filter((l) => l !== "");
const names = (t: string, letter = "a"): string[] =>
  run(["unit_normalize", "unit_load_values"], `unit_load_values ${letter}`, t)
    .split("\n")
    .filter((l) => l !== "");

describe("unit_normalize: continuations joined, whitespace around = stripped, indentation dropped", () => {
  const norm = (t: string): string => run(["unit_normalize"], "unit_normalize", t);
  it("strips whitespace around the first =", () => {
    assert.equal(norm("LoadCredential = name:path\n"), "LoadCredential=name:path\n");
    assert.equal(norm("LoadCredential =name\n"), "LoadCredential=name\n");
    assert.equal(norm("LoadCredential= name\n"), "LoadCredential=name\n");
  });
  it("drops leading whitespace (spaces and tabs)", () => {
    assert.equal(norm("   SetCredential=x:y\n"), "SetCredential=x:y\n");
    assert.equal(norm("\t\tSetCredential=x:y\n"), "SetCredential=x:y\n");
  });
  it("joins a backslash continuation", () => {
    assert.equal(norm("LoadCredential=\\\n  name:path\n"), "LoadCredential=name:path\n");
  });
  it("leaves a plain line alone", () => {
    assert.equal(norm("[Service]\nUser=x\n"), "[Service]\nUser=x\n");
  });
});

describe("verify refuses LoadCredentialEncrypted=, SetCredential=, SetCredentialEncrypted= and ImportCredential= in any spelling", () => {
  for (const [label, text] of [
    ["SetCredentialEncrypted=", "[Service]\nSetCredentialEncrypted=mf:AAAA\n"],
    ["SetCredential=", "[Service]\nSetCredential=mf:probe\n"],
    ["LoadCredentialEncrypted=", "[Service]\nLoadCredentialEncrypted=mf:/etc/x\n"],
    ["ImportCredential=", "[Service]\nImportCredential=mf-*\n"],
    ["an indented SetCredentialEncrypted=", "[Service]\n   SetCredentialEncrypted=mf:AAAA\n"],
    ["a tab-indented SetCredential=", "[Service]\n\tSetCredential=mf:probe\n"],
    ["SetCredential = (spaces around =)", "[Service]\nSetCredential = mf:probe\n"],
    ["a continuation line", "[Service]\nSetCredential=\\\n   mf:probe\n"],
  ] as const)
    it(label, () => {
      assert.equal(forbidden(text).length, 1, `not found in: ${JSON.stringify(text)}`);
    });
  it("a comment, an unrelated line and a plain LoadCredential= are not flagged", () => {
    assert.deepEqual(
      forbidden(
        "# SetCredential=x:y\n; ImportCredential=z\nLoadCredential=meteofrance-apikey\nUser=a\n",
      ),
      [],
    );
  });
});

describe("verify refuses a LoadCredential= with a :path in any spelling", () => {
  for (const [label, text] of [
    ["LoadCredential = name:path (spaces around =)", "[Service]\nLoadCredential = name:/etc/x\n"],
    ["a continuation line", "[Service]\nLoadCredential=\\\n  name:/etc/x\n"],
    ["an indented LoadCredential=", "[Service]\n    LoadCredential=name:/etc/x\n"],
    ["a tab-indented LoadCredential =", "[Service]\n\tLoadCredential\t=\tname:/etc/x\n"],
  ] as const)
    it(label, () => {
      assert.equal(paths(text).length, 1, `not found in: ${JSON.stringify(text)}`);
    });
  it("a plain LoadCredential=name and other directives are not flagged", () => {
    assert.deepEqual(paths("LoadCredential=name\nEnvironment=A=b:c\nExecStart=/x:y\n"), []);
  });
});

describe("the credential names are read from the normalised text", () => {
  it("an indented, spaced and a continued LoadCredential= all name their credential (%i replaced)", () => {
    assert.deepEqual(
      names(
        "LoadCredential=oracle-ipc-token-%i\n  LoadCredential = meteofrance-apikey\nLoadCredential=\\\n  other\n",
      ),
      ["oracle-ipc-token-a", "meteofrance-apikey", "other"],
    );
  });
});

describe("a comment line is dropped BEFORE the continuation test (systemd order): a trailing backslash on a comment swallows nothing", () => {
  const BS = String.fromCharCode(92);
  it("a # comment ending in a backslash, then LoadCredential=name:path: the path line is caught", () => {
    const t = `# note ${BS}\nLoadCredential=meteofrance-apikey:/etc/credstore/other\n`;
    assert.equal(paths(t).length, 1);
  });
  it("a ; comment ending in a backslash, then ImportCredential=*: caught", () => {
    assert.equal(forbidden(`; note ${BS}\nImportCredential=*\n`).length, 1);
  });
  it("an indented comment with a backslash swallows nothing either", () => {
    assert.equal(forbidden(`   # note ${BS}\n  SetCredential=a:b\n`).length, 1);
  });
  it("a comment line INSIDE a continuation is dropped and the continuation goes on", () => {
    assert.deepEqual(forbidden(`SetCredential=${BS}\n# a comment\n mf:probe\n`), [
      "SetCredential=mf:probe",
    ]);
  });
  it("render_unit refuses an indented, spaced SetCredential = line (it runs the text through the normaliser)", () => {
    const text =
      "[Service]\nExecStart=/n /x/main.js\nEnvironmentFile=/e\nLimitCORE=0\nDynamicUser=yes\n   SetCredential = a:b\n";
    const dir = fakeBin({
      "u.service": text,
      "clean.service": text.replace(/ {3}SetCredential.*\n/, ""),
    });
    const run = (name: string): string => {
      const code = [
        'die() { echo "DIE: $*"; exit 1; }',
        "NODE_IN_UNIT=/n",
        ...["unit_normalize", "unit_forbidden_lines", "render_unit"].map(fn),
        `render_unit ${join(dir, name)} '/x/main\\.js' /e`,
        "echo RENDERED",
      ].join("\n");
      return spawnSync("bash", ["-c", code], { encoding: "utf8" }).stdout;
    };
    assert.match(run("u.service"), /DIE: .*SetCredential is not allowed/);
    assert.match(run("clean.service"), /RENDERED/);
  });
});

describe("round 5 (1a): a continuation needs an ODD run of trailing backslashes", () => {
  const BS = String.fromCharCode(92);
  it("`Environment=A=foo` + two backslashes, then ImportCredential=*: the second line is a line of its own and is caught", () => {
    assert.equal(forbidden(`Environment=A=foo${BS}${BS}\nImportCredential=*\n`).length, 1);
  });
  it("three backslashes still continue (and the joined line hides nothing the unit does not hide)", () => {
    assert.deepEqual(forbidden(`Environment=A=foo${BS}${BS}${BS}\nImportCredential=*\n`), []);
  });
  it("one backslash continues as before: SetCredential=, backslash, a:b is one line", () => {
    assert.deepEqual(forbidden(`SetCredential=${BS}\na:b\n`), ["SetCredential=a:b"]);
  });
  it("two backslashes join nothing", () => {
    const t = `Description=x${BS}${BS}\nSetCredential=a:b\n`;
    assert.deepEqual(forbidden(t), ["SetCredential=a:b"]);
  });
});

// the fake bin dirs of the tests below are removed when the test process ends
const fakeDirs: string[] = [];
after(() => {
  for (const d of fakeDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fakeBin(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "fakesc-"));
  fakeDirs.push(dir);
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, name), body, { mode: 0o755 });
  return dir;
}

describe("round 5 (1b) + round 6 (4): verify fails on any CR, NUL or UTF-8 BOM byte of the raw `systemctl cat` bytes, and on a failed `systemctl cat`", () => {
  const fake = (printfArg: string, rc = 0): { out: string; status: number } => {
    const dir = fakeBin({
      systemctl: `#!/bin/bash\nprintf '%b' "$FAKE_PRINTF"\nexit "\${FAKE_RC:-0}"\n`,
    });
    const code = `${fn("unit_odd_bytes")}\nunit_odd_bytes some.service\necho "rc=$?"\n`;
    const r = spawnSync("bash", ["-c", code], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env["PATH"] ?? ""}`,
        FAKE_PRINTF: printfArg,
        FAKE_RC: String(rc),
      },
    });
    assert.equal(r.status, 0, r.stderr);
    const m = /^(.*)\nrc=(\d+)\n$/s.exec(r.stdout);
    assert.ok(m, r.stdout);
    return { out: m[1]!.trim(), status: Number(m[2]) };
  };
  it("a clean unit counts 0", () => {
    assert.deepEqual(fake("[Service]\\nUser=a\\n"), { out: "0", status: 0 });
  });
  it("Description=x CR SetCredential=a:b (a mid-line carriage return) counts 1", () => {
    assert.equal(fake("Description=x\\rSetCredential=a:b\\n").out, "1");
  });
  it("a UTF-8 BOM before ImportCredential=* counts 1 (its 0xEF byte)", () => {
    assert.equal(fake("\\357\\273\\277ImportCredential=*\\n").out, "1");
  });
  it("a NUL byte counts 1", () => {
    assert.equal(fake("A=b\\000C=d\\n").out, "1");
  });
  it("a failed `systemctl cat` (rc 1, clean-looking empty output) is a failure of the function, not a count of 0", () => {
    assert.notEqual(fake("", 1).status, 0);
  });
});

/** A fake systemctl (cat) and busctl printing the real systemd 259.9 shapes; knobs are environment variables. */
const FAKE_BUSCTL = `#!/bin/bash
case "$1" in
  call)
    [ -z "\${FAKE_CALL_RC:-}" ] || exit "$FAKE_CALL_RC"
    case "$5" in
      GetUnit) exit 1 ;;
      LoadUnit) echo 'o "/org/freedesktop/systemd1/unit/some_2eservice"' ;;
      *) exit 1 ;;
    esac ;;
  get-property)
    [ -z "\${FAKE_RC:-}" ] || exit "$FAKE_RC"
    prop="$5"; var="FAKE_$prop"
    if [ -n "\${!var+x}" ]; then printf '%s\\n' "\${!var}"; exit 0; fi
    case "$prop" in
      SetCredential|SetCredentialEncrypted) echo 'a(say) 0' ;;
      LoadCredentialEncrypted|ImportCredentialEx) echo 'a(ss) 0' ;;
      ImportCredential) echo 'as 0' ;;
      LoadCredential) echo 'a(ss) 1 "oracle-ipc-token-a" "oracle-ipc-token-a"' ;;
    esac ;;
esac
`;
const FAKE_CAT = `#!/bin/bash
printf '%b' "\${FAKE_UNIT:-[Service]\\\\nLoadCredential=oracle-ipc-token-%i\\\\n}"
`;
function bus(call: string, fns: string[], env: Record<string, string> = {}): string {
  const dir = fakeBin({ busctl: FAKE_BUSCTL, systemctl: FAKE_CAT });
  const code = `${fns.map(fn).join("\n")}\n${call}\n`;
  const r = spawnSync("bash", ["-c", code], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env["PATH"] ?? ""}`, ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const FORBID = [
  "unit_busctl_path",
  "busctl_service_prop",
  "unit_busctl_prop",
  "unit_busctl_forbidden",
];

describe("round 6 (1): the never-allowed credential properties are read through busctl (systemctl show prints [unprintable] on 259)", () => {
  it("a clean unit (the real 259.9 shapes) reports nothing", () => {
    assert.equal(bus("unit_busctl_forbidden some.service", FORBID), "");
  });
  for (const [prop, val] of [
    ["SetCredential", 'a(say) 1 "x" 3 1 2 3'],
    ["SetCredentialEncrypted", 'a(say) 1 "x" 1 0'],
    ["LoadCredentialEncrypted", 'a(ss) 1 "x" "/y"'],
    ["ImportCredentialEx", 'a(ss) 1 "x" "y"'],
    ["ImportCredential", 'as 1 "*"'],
  ] as const) {
    it(`a non-empty ${prop} is reported by name`, () => {
      const out = bus("unit_busctl_forbidden some.service", FORBID, { [`FAKE_${prop}`]: val });
      assert.match(out, new RegExp(prop));
    });
  }
  it("busctl failing (rc 1, empty stdout) is reported: fail closed", () => {
    assert.notEqual(bus("unit_busctl_forbidden some.service", FORBID, { FAKE_RC: "1" }), "");
  });
  it("LoadUnit failing (rc 1) is reported: fail closed", () => {
    assert.notEqual(bus("unit_busctl_forbidden some.service", FORBID, { FAKE_CALL_RC: "1" }), "");
  });
  it("an empty answer with rc 0 is reported: fail closed", () => {
    assert.notEqual(
      bus("unit_busctl_forbidden some.service", FORBID, { FAKE_ImportCredential: "" }),
      "",
    );
  });
  it("an answer of an unexpected shape is reported", () => {
    assert.notEqual(
      bus("unit_busctl_forbidden some.service", FORBID, { FAKE_SetCredential: "a(say) 0 extra" }),
      "",
    );
  });
});

describe("round 6 (1): the effective LoadCredential of systemd must equal what the unit text check allows", () => {
  const LOAD = [
    "unit_normalize",
    "unit_load_values",
    "unit_credentials",
    "unit_busctl_path",
    "busctl_service_prop",
    "unit_busctl_prop",
    "unit_effective_load",
    "unit_load_problem",
  ];
  const problem = (env: Record<string, string> = {}): string =>
    bus("unit_load_problem pow-oracle-signer@a.service a", LOAD, env);
  it("the name and path systemd reports equal the plain name of the text: nothing is reported", () => {
    assert.equal(problem(), "");
  });
  it("an unexpected path is reported", () => {
    assert.notEqual(
      problem({ FAKE_LoadCredential: 'a(ss) 1 "oracle-ipc-token-a" "/etc/passwd"' }),
      "",
    );
  });
  it("an unexpected name is reported", () => {
    assert.notEqual(
      problem({ FAKE_LoadCredential: 'a(ss) 1 "oracle-signer-a-key" "oracle-signer-a-key"' }),
      "",
    );
  });
  it("an extra credential systemd knows and the text does not name is reported", () => {
    assert.notEqual(
      problem({
        FAKE_LoadCredential:
          'a(ss) 2 "oracle-ipc-token-a" "oracle-ipc-token-a" "keeper-key" "keeper-key"',
      }),
      "",
    );
  });
  it("a credential the text names and systemd does not report is reported", () => {
    assert.notEqual(problem({ FAKE_LoadCredential: "a(ss) 0" }), "");
  });
  it("a malformed answer (count and fields disagree) is reported", () => {
    assert.notEqual(problem({ FAKE_LoadCredential: 'a(ss) 2 "oracle-ipc-token-a"' }), "");
  });
  it("busctl failing is reported: fail closed", () => {
    assert.notEqual(problem({ FAKE_RC: "1" }), "");
  });
  it("two names in any order, as in the real checker unit with the network credential", () => {
    const unit =
      "[Service]\\nLoadCredential=oracle-ipc-token-%i\\nLoadCredential=meteofrance-apikey\\n";
    assert.equal(
      problem({
        FAKE_UNIT: unit,
        FAKE_LoadCredential:
          'a(ss) 2 "meteofrance-apikey" "meteofrance-apikey" "oracle-ipc-token-a" "oracle-ipc-token-a"',
      }),
      "",
    );
  });
});

describe("round 6 (5): render_all_units reads the LoadCredential lines the way systemd does", () => {
  const render = (signer: string, key: string): { status: number | null; out: string } => {
    const dir = fakeBin({ "signer.service": signer, "key.service": key });
    const code = [
      'die() { echo "DIE: $*"; exit 1; }',
      'render_unit() { cat "$1"; }',
      "sudo() { return 1; }",
      "NET_CRED_NAMES=()",
      `SIGNER_SRC=${join(dir, "signer.service")}`,
      `KEY_SRC=${join(dir, "key.service")}`,
      "OPT_REAL=/opt/x",
      ...["unit_normalize", "render_all_units"].map(fn),
      "render_all_units",
      "echo OK",
    ].join("\n");
    const r = spawnSync("bash", ["-c", code], { encoding: "utf8" });
    return { status: r.status, out: r.stdout };
  };
  const SIGNER = "[Service]\nLoadCredential=oracle-ipc-token-%i\n";
  const KEY =
    "[Service]\nLoadCredential=oracle-signer-%i-key\nPrivateNetwork=yes\nExecStart=/usr/bin/node /x/main.ts\n";
  it("the clean templates render", () => {
    assert.match(render(SIGNER, KEY).out, /OK/);
  });
  it("an extra INDENTED LoadCredential= line in the checker template is refused", () => {
    const r = render(`${SIGNER}  LoadCredential=keeper-key\n`, KEY);
    assert.match(r.out, /DIE/);
  });
  it("an extra `LoadCredential = x` (spaces around =) line in the key holder template is refused", () => {
    const r = render(SIGNER, `${KEY}LoadCredential = keeper-key\n`);
    assert.match(r.out, /DIE/);
  });
});

describe("round 7 (5): the network credentials are inserted after the allowed line in any spelling of it", () => {
  const KEYUNIT =
    "[Service]\nLoadCredential=oracle-signer-%i-key\nPrivateNetwork=yes\nExecStart=/usr/bin/node /x/main.ts\n";
  const render = (signer: string): { status: number | null; out: string } => {
    const dir = fakeBin({ "signer.service": signer, "key.service": KEYUNIT });
    const code = [
      'die() { echo "DIE: $*"; exit 1; }',
      'render_unit() { cat "$1"; }',
      'sudo() { [ "$1" = test ] && return 0; return 1; }',
      "NET_CRED_NAMES=(meteofrance-apikey)",
      "NET_CRED_LABELS=(key)",
      "NET_CRED_FLAGS=(--meteofrance-key)",
      "CREDSTORE=/c",
      `SIGNER_SRC=${join(dir, "signer.service")}`,
      `KEY_SRC=${join(dir, "key.service")}`,
      "OPT_REAL=/opt/x",
      ...["unit_normalize", "render_all_units"].map(fn),
      "render_all_units",
      'echo OK; printf "%s\\n" "$RENDERED_SIGNER"',
    ].join("\n");
    const r = spawnSync("bash", ["-c", code], { encoding: "utf8" });
    return { status: r.status, out: r.stdout };
  };
  it("the plain allowed line gets the network credential", () => {
    const r = render("[Service]\nLoadCredential=oracle-ipc-token-%i\n");
    assert.match(r.out, /OK/);
    assert.match(r.out, /^LoadCredential=meteofrance-apikey$/m);
  });
  it("a spaced copy of the allowed line (`LoadCredential = oracle-ipc-token-%i`, indented) still gets it", () => {
    const r = render("[Service]\n  LoadCredential = oracle-ipc-token-%i\n");
    assert.match(r.out, /OK/, r.out);
    assert.match(r.out, /^LoadCredential=meteofrance-apikey$/m);
  });
});
