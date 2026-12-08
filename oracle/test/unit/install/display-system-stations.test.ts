// scripts/devnet-display-system.sh §21 additions (docs/oracle.md §21.3, §21.5, §21.7 `verify --station`, O46): the
// `sync-stations` subcommand (root-owned synced folder, sandboxed validator as pow-display, verdict + sha256,
// generations with MANIFEST.json, atomic `current` swap, three generations kept, refusals reported), `check` proving
// pow-display cannot write the synced folder, `install` shipping the formats and the two new env lines.
// Same fake repo / fake system root as ./display-system.test.ts (../../helpers/display-install.ts); the validator is
// the systemd-run stub's sync-stations mode (../../fixtures/install/display-stubs/systemd-run.sh). Written from the
// spec only.
//
// ASSUMED INTERFACE (§21.5 fixes what the validator does, not how it prints): the validator prints one line per
// file, `ok <file> <sha256>`, `refused <file>: <reason>: <detail>` or `warning <file>: <detail>`, and is any command
// run through systemd-run that names the staging folder /var/lib/pow-display-stations/.staging-<n>.
// `sync-stations` prints the refusals in the §21.4 form `refused <file>: <reason>: <detail>` and names removed
// bookmarks with the word "removed".
import { after, before, describe, it } from "node:test";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  hardeningBlock,
  sdrunCommand,
  sdrunProperties,
  sudoTarget,
} from "../../../../services/common/test/helpers/fake-repo.ts";
import {
  UNIT_NAME,
  buildDisplayRepo,
  ls,
  ownerOf,
  recorderState,
  snapshot,
  type DisplayRepo,
  type RunResult,
  type StubCall,
} from "../../helpers/display-install.ts";
import {
  bookmarkText,
  formatYaml,
  sha256,
  slfFormat,
  snotelBookmark,
  snotelFormat,
} from "../../helpers/stations.ts";

// ---------------------------------------------------------------- helpers

function show(r: RunResult): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)} signal ${String(r.signal)}\n--- output\n${r.output}\n--- calls\n${calls}`;
}
function assertOk(r: RunResult): void {
  assert.equal(r.signal, null, `timed out / killed\n${show(r)}`);
  assert.equal(r.status, 0, show(r));
}
function assertFailed(r: RunResult): void {
  assert.equal(r.signal, null, `timed out / killed\n${show(r)}`);
  assert.ok(r.status !== null && r.status !== 0, `expected a non-zero exit\n${show(r)}`);
  assert.doesNotMatch(
    r.output,
    /absolute path to a stubbed command|unprefixed system path/,
    show(r),
  );
}
const by = (calls: StubCall[], cmd: string) => calls.filter((c) => c.cmd === cmd);
const read = (p: string) => readFileSync(p, "utf8");
const mode = (p: string) => statSync(p).mode & 0o777;
const sudoIs = (c: StubCall, name: string) =>
  c.cmd === "sudo" && sudoTarget(c)[0]?.split("/").pop() === name;
const MUTATING = new Set([
  "start",
  "stop",
  "restart",
  "try-restart",
  "reload",
  "reload-or-restart",
  "enable",
  "disable",
  "kill",
]);

const ST = (repo: DisplayRepo) => join(repo.sysRoot, "var/lib/pow-display-stations");
const current = (repo: DisplayRepo) => readlinkSync(join(ST(repo), "current"));
const gens = (repo: DisplayRepo) => ls(ST(repo)).filter((n) => n.startsWith("gen-"));
const GEN_RE = /^gen-\d{8}T\d{6}Z-\d+$/;

const ATWATER = () =>
  snotelBookmark({
    bookmark_id: 900002,
    station_id: "1308:UT:SNTL",
    name: "Atwater",
    lat: 40.59124,
    lon: -111.63765,
    elevation_m: 2733,
  });
const BRIGHTON = () =>
  snotelBookmark({
    bookmark_id: 900003,
    station_id: "366:UT:SNTL",
    name: "Brighton",
    lat: 40.59936,
    lon: -111.58167,
    elevation_m: 2667,
    resort: "Brighton",
    resort_lat: 40.598,
    resort_lon: -111.583,
  });

/** A fake repo with formats and three bookmarks (+ retired.json), installed. */
function stationsRepo(): DisplayRepo {
  const repo = buildDisplayRepo();
  repo.write("oracle/station-formats/snotel.yaml", formatYaml(snotelFormat()));
  repo.write("oracle/station-formats/slf-imis.yaml", formatYaml(slfFormat()));
  for (const b of [snotelBookmark(), ATWATER(), BRIGHTON()])
    repo.write(`oracle/stations/${String(b.bookmark_id)}.json`, bookmarkText(b));
  repo.write("oracle/stations/retired.json", '{"v":1,"ids":[]}\n');
  const r = repo.run(["install"]);
  assertOk(r);
  return repo;
}
function verdicts(repo: DisplayRepo, lines: [string, "refused" | "warning", string][]): void {
  writeFileSync(`${repo.log}.verdicts`, lines.map((l) => l.join("\t")).join("\n") + "\n");
}
const repoFile = (repo: DisplayRepo, f: string) => join(repo.root, "oracle/stations", f);

// ---------------------------------------------------------------- sync-stations: the main run

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(removeTmpDirs);

describe("sync-stations: a normal run", () => {
  let repo: DisplayRepo;
  let r: RunResult;
  before(() => {
    repo = stationsRepo();
    verdicts(repo, [["900003.json", "refused", "url: rule 3: user name or password in data_url"]]);
    // Entries root must skip (name rule: regular files ^9[0-9]{5}\.json$ <= 4 KiB, no symlinks) and report.
    repo.write("oracle/stations/notes.md", "operator notes\n");
    symlinkSync("../../keys/relay.json", repoFile(repo, "900009.json"));
    repo.write(
      "oracle/stations/900010.json",
      bookmarkText(snotelBookmark({ bookmark_id: 900010 })).replace(
        "{\n",
        `{\n${" ".repeat(4200)}\n`,
      ),
    );
    mkdirSync(repoFile(repo, "900011.json"));
    r = repo.run(["sync-stations"]);
  });

  it("succeeds and swaps `current` to a plain gen-<UTC stamp>-<n> folder beside it", () => {
    assertOk(r);
    assert.match(current(repo), GEN_RE);
    assert.ok(lstatSync(join(ST(repo), "current")).isSymbolicLink());
  });

  it("the generation holds exactly the ok files, byte for byte, plus MANIFEST.json", () => {
    const g = join(ST(repo), current(repo));
    assert.deepEqual(ls(g), ["900001.json", "900002.json", "MANIFEST.json"]);
    for (const f of ["900001.json", "900002.json"])
      assert.equal(read(join(g, f)), read(repoFile(repo, f)), f);
  });

  it("MANIFEST.json: {v:1, generation, files sorted by name with sha256 and bytes}", () => {
    const g = current(repo);
    const m = JSON.parse(read(join(ST(repo), g, "MANIFEST.json"))) as Record<string, unknown>;
    assert.deepEqual(m, {
      v: 1,
      generation: g,
      files: ["900001.json", "900002.json"].map((f) => ({
        name: f,
        sha256: sha256(read(repoFile(repo, f))),
        bytes: Buffer.byteLength(read(repoFile(repo, f))),
      })),
    });
  });

  it("§21.3: root-owned, folders 0755, files 0644", () => {
    const g = join(ST(repo), current(repo));
    for (const d of [ST(repo), g]) {
      assert.equal(mode(d), 0o755, d);
      assert.equal(ownerOf(repo, d), "root:root", d);
    }
    for (const f of ls(g)) {
      assert.equal(mode(join(g, f)), 0o644, f);
      assert.equal(ownerOf(repo, join(g, f)), "root:root", f);
    }
  });

  it("reports the refused bookmark in the §21.4 form and never installs it", () => {
    assert.match(r.output, /refused 900003\.json: url: rule 3/);
    assert.ok(!existsSync(join(ST(repo), current(repo), "900003.json")));
  });

  it("reports every file root skipped (name, symlink, > 4 KiB, directory) and copies none of them", () => {
    for (const n of ["notes.md", "900009.json", "900010.json", "900011.json"]) {
      assert.ok(r.output.includes(n), `${n} not reported\n${r.output}`);
      assert.ok(!existsSync(join(ST(repo), current(repo), n)), `${n} installed`);
    }
  });

  it("G7: root never opens a path under keys/ and no key byte reaches the synced folder", () => {
    for (const c of by(r.calls, "sudo")) {
      const t = sudoTarget(c);
      const b = (t[0] ?? "").split("/").pop();
      if (b === "systemd-run") continue;
      for (const a of t)
        if (!a.includes("*"))
          assert.ok(!/(^|\/)keys(\/|$)/.test(a), `root opens a key path: sudo ${t.join(" ")}`);
    }
    const key = read(join(repo.root, "keys/relay.json")).slice(1, 40);
    for (const e of readdirSync(ST(repo), { recursive: true }).map(String)) {
      const p = join(ST(repo), e);
      if (lstatSync(p).isFile()) assert.ok(!read(p).includes(key), `${e} holds key bytes`);
    }
  });

  it("step 2: the validator runs as pow-display under the recorder's whole hardening block, on the staging folder", () => {
    const runs = by(r.calls, "systemd-run").filter((c) =>
      sdrunCommand(c.args).join(" ").includes("/var/lib/pow-display-stations/.staging-"),
    );
    assert.equal(runs.length, 1, `expected one validator run\n${show(r)}`);
    // round 9: a failed validator leaves no failed transient unit behind
    assert.ok(
      runs[0]!.args.includes("--collect"),
      `validator probe without --collect: ${runs[0]!.args.join(" ")}`,
    );
    const props = sdrunProperties(runs[0]!.args);
    assert.ok(props.includes("User=pow-display"), props.join(" "));
    assert.ok(!props.includes("DynamicUser=yes"));
    const blk = hardeningBlock(read(join(repo.root, "services/systemd/system", UNIT_NAME)))!;
    for (const l of blk) assert.ok(props.includes(l), `validator lacks ${l}`);
    const cmd = sdrunCommand(runs[0]!.args).join(" ");
    assert.ok(cmd.includes("/opt/pow-display/"), `validator not run from the release: ${cmd}`);
    assert.ok(!cmd.includes(repo.root), `validator reads the repo: ${cmd}`);
  });

  it("step 2: root never parses bookmark JSON and never talks to the network", () => {
    assertOk(r);
    assert.deepEqual(by(r.calls, "curl"), []);
    for (const c of by(r.calls, "sudo")) {
      const b = (sudoTarget(c)[0] ?? "").split("/").pop() ?? "";
      assert.ok(
        !["node", "jq", "python3", "python", "curl", "wget"].includes(b),
        `root ran ${sudoTarget(c).join(" ")}`,
      );
    }
  });

  it("step 4: the staging folder is removed", () => {
    assertOk(r);
    assert.ok(existsSync(ST(repo)), "no synced folder");
    assert.deepEqual(
      ls(ST(repo)).filter((n) => n.startsWith(".staging")),
      [],
    );
  });

  it("step 3: the swap is atomic: a new link renamed over `current` with mv -T in the same folder", () => {
    const dest = join(ST(repo), "current");
    const mv = by(r.calls, "sudo").find((c) => {
      if (!sudoIs(c, "mv")) return false;
      const t = sudoTarget(c);
      return (
        t.includes("-T") &&
        t[t.length - 1] === dest &&
        (t[t.length - 2] ?? "").startsWith(ST(repo) + "/")
      );
    });
    assert.ok(mv, `no mv -T <new link> ${dest}\n${show(r)}`);
  });

  it("hot reload: the recorder is not restarted and the release and unit are untouched", () => {
    assertOk(r);
    for (const c of by(r.calls, "systemctl")) {
      const w = c.args.filter((a) => !a.startsWith("-"));
      assert.ok(!MUTATING.has(w[0] ?? ""), `systemctl ${c.args.join(" ")}`);
    }
    assert.ok(
      !by(r.calls, "sudo").some((c) =>
        sudoTarget(c).some((a) => a.startsWith(repo.sys.opt) || a.startsWith(repo.sys.units)),
      ),
    );
    assert.equal(recorderState(repo), "active");
  });
});

// ---------------------------------------------------------------- sync-stations: faults and later runs

describe("sync-stations: faults", () => {
  it("§21.12: a staged file changed after its verdict is not installed (the others are)", () => {
    const repo = stationsRepo();
    const r = repo.run(["sync-stations"], { STUB_SDRUN_TAMPER: "900002.json" });
    assertOk(r);
    const g = join(ST(repo), current(repo));
    assert.ok(existsSync(join(g, "900001.json")));
    assert.ok(
      !existsSync(join(g, "900002.json")),
      "a file whose bytes no longer match its verdict was installed",
    );
    assert.ok(r.output.includes("900002.json"), `not reported\n${r.output}`);
  });

  it("§21.12: a crash before the link swap leaves the old generation intact and current on it", () => {
    const repo = stationsRepo();
    assertOk(repo.run(["sync-stations"]));
    const old = current(repo);
    const before = snapshot(join(ST(repo), old));
    writeFileSync(
      repoFile(repo, "900001.json"),
      bookmarkText(snotelBookmark({ name: "Snowbird SNOTEL renamed" })),
    );
    const r = repo.run(["sync-stations"], { STUB_MV_FAIL_DEST: join(ST(repo), "current") });
    assertFailed(r);
    assert.equal(current(repo), old);
    assert.deepEqual(snapshot(join(ST(repo), old)), before);
  });

  it("an unreachable robots.txt is a warning, not a refusal: the bookmark is installed and the warning printed", () => {
    const repo = stationsRepo();
    verdicts(repo, [["900001.json", "warning", "robots: robots.txt unreachable (timeout)"]]);
    const r = repo.run(["sync-stations"]);
    assertOk(r);
    assert.match(r.output, /warning.*900001\.json|900001\.json.*warning/i);
    assert.ok(existsSync(join(ST(repo), current(repo), "900001.json")));
  });

  it("a robots disallow is a refusal (D11)", () => {
    const repo = stationsRepo();
    verdicts(repo, [["900002.json", "refused", "robots: disallowed for PowMarketsOracle"]]);
    const r = repo.run(["sync-stations"]);
    assertOk(r);
    assert.match(r.output, /refused 900002\.json: robots/);
    assert.ok(!existsSync(join(ST(repo), current(repo), "900002.json")));
  });

  it("the validator itself failing installs nothing new", () => {
    const repo = stationsRepo();
    assertOk(repo.run(["sync-stations"]));
    const old = current(repo);
    const r = repo.run(["sync-stations"], { STUB_SYSTEMD_RUN_EXIT: "1" });
    assertFailed(r);
    assert.equal(current(repo), old);
  });

  it("review M3: a validator that refuses to run (e.g. an unreadable retired.json, exit 2) installs nothing", () => {
    const repo = stationsRepo();
    assertOk(repo.run(["sync-stations"]));
    const old = current(repo);
    const before = snapshot(join(ST(repo), old));
    writeFileSync(repoFile(repo, "retired.json"), '{"v":1,"ids":[900004,');
    const r = repo.run(["sync-stations"], { STUB_SDRUN_VALIDATOR_EXIT: "2" });
    assertFailed(r);
    assert.equal(current(repo), old);
    assert.deepEqual(snapshot(join(ST(repo), old)), before);
    assert.deepEqual(gens(repo), [old]);
  });

  it("--dry-run prints the verdicts and changes nothing", () => {
    const repo = stationsRepo();
    assertOk(repo.run(["sync-stations"]));
    verdicts(repo, [["900003.json", "refused", "distance: 31.2 km > 30"]]);
    const before = snapshot(ST(repo));
    const r = repo.run(["sync-stations", "--dry-run"]);
    assertOk(r);
    assert.match(r.output, /refused 900003\.json: distance/);
    assert.match(r.output, /900001\.json/);
    assert.deepEqual(snapshot(ST(repo)), before);
  });
});

describe("sync-stations: later runs", () => {
  it("removed bookmarks are reported and leave the new generation", () => {
    const repo = stationsRepo();
    assertOk(repo.run(["sync-stations"]));
    rmSync(repoFile(repo, "900002.json"));
    const r = repo.run(["sync-stations"]);
    assertOk(r);
    assert.match(r.output, /removed[^\n]*900002|900002[^\n]*removed/i);
    assert.ok(!existsSync(join(ST(repo), current(repo), "900002.json")));
  });

  it("an empty result is allowed: all stations removed → an empty generation", () => {
    const repo = stationsRepo();
    assertOk(repo.run(["sync-stations"]));
    for (const f of ["900001.json", "900002.json", "900003.json"]) rmSync(repoFile(repo, f));
    const r = repo.run(["sync-stations"]);
    assertOk(r);
    const g = current(repo);
    assert.deepEqual(ls(join(ST(repo), g)), ["MANIFEST.json"]);
    assert.deepEqual(
      (JSON.parse(read(join(ST(repo), g, "MANIFEST.json"))) as { files: unknown[] }).files,
      [],
    );
  });

  it("keeps the three newest generations and deletes older ones; current is the newest", () => {
    const repo = stationsRepo();
    for (let i = 0; i < 5; i++) {
      writeFileSync(
        repoFile(repo, "900001.json"),
        bookmarkText(snotelBookmark({ name: `Snowbird SNOTEL ${String(i)}` })),
      );
      assertOk(repo.run(["sync-stations"]));
    }
    const g = gens(repo);
    assert.equal(g.length, 3, g.join(" "));
    for (const n of g) assert.match(n, GEN_RE);
    assert.ok(g.includes(current(repo)));
    assert.equal(
      (JSON.parse(read(join(ST(repo), current(repo), "900001.json"))) as { name: unknown }).name,
      "Snowbird SNOTEL 4",
    );
  });

  it("a bookmark file changed in the repo is re-validated and the new bytes installed", () => {
    const repo = stationsRepo();
    assertOk(repo.run(["sync-stations"]));
    const text = bookmarkText(snotelBookmark({ name: "Snowbird SNOTEL (upper)" }));
    writeFileSync(repoFile(repo, "900001.json"), text);
    assertOk(repo.run(["sync-stations"]));
    assert.equal(read(join(ST(repo), current(repo), "900001.json")), text);
  });
});

// ---------------------------------------------------------------- install, unit and check

describe("install and the unit (§21.3, §21.5)", () => {
  let repo: DisplayRepo;
  before(() => {
    repo = stationsRepo();
  });
  it("the release ships oracle/station-formats/ (root-owned), never oracle/stations/", () => {
    for (const f of ["snotel.yaml", "slf-imis.yaml"]) {
      const p = join(repo.sys.opt, "oracle/station-formats", f);
      assert.ok(existsSync(p), `${p} missing`);
      assert.equal(read(p), read(join(repo.root, "oracle/station-formats", f)));
    }
    assert.ok(
      !existsSync(join(repo.sys.opt, "oracle/stations")),
      "bookmarks shipped in the release",
    );
  });
  it("the installed unit sets RECORDER_STATIONS_DIR and RECORDER_FORMATS_DIR (release paths)", () => {
    const u = read(repo.sys.unit);
    assert.match(u, /^Environment=RECORDER_STATIONS_DIR=\/var\/lib\/pow-display-stations$/m);
    assert.match(
      u,
      /^Environment=RECORDER_FORMATS_DIR=\/opt\/pow-display\/oracle\/station-formats$/m,
    );
  });
  it("the unit source never makes the synced folder writable", () => {
    const u = read(join(repo.root, "services/systemd/system", UNIT_NAME));
    assert.match(u, /^Environment=RECORDER_STATIONS_DIR=\/var\/lib\/pow-display-stations$/m);
    for (const l of u
      .split("\n")
      .filter((x) => /^(ReadWritePaths|StateDirectory|BindPaths)=/.test(x)))
      assert.ok(!l.includes("pow-display-stations"), l);
  });
  it("check proves pow-display cannot write /var/lib/pow-display-stations (passes on a correct unit)", () => {
    assertOk(repo.run(["sync-stations"]));
    const r = repo.run(["check"]);
    assertOk(r);
    const probes = by(r.calls, "systemd-run").map((c) => sdrunCommand(c.args).join(" "));
    assert.ok(
      probes.some((p) => p.includes("/var/lib/pow-display-stations")),
      `no probe of the synced folder\n${show(r)}`,
    );
  });
  it("check fails when pow-display could write the synced folder", () => {
    const r = repo.run(["check"], { STUB_SDRUN_STATIONS_RW: "1" });
    assertFailed(r);
    assert.match(r.output, /pow-display-stations/);
  });
});

// ---------------------------------------------------------------- verify --station

describe("verify --station (§21.7)", () => {
  let repo: DisplayRepo;
  before(() => {
    repo = stationsRepo();
    assertOk(repo.run(["sync-stations"]));
  });
  const iso = (minAgo: number) =>
    new Date(Date.now() - minAgo * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  function writeStation(
    o: {
      ageMin?: number;
      depth?: Record<string, unknown> | null;
      text?: string;
      err?: string | null;
    } = {},
  ): void {
    const age = o.ageMin ?? 5;
    const b = snotelBookmark();
    const file = {
      v: 1,
      display_only: true,
      verified: false,
      label: "unverified station, display only",
      bookmark_id: 900001,
      format: "snotel@1",
      measures: "depth",
      name: b.name,
      network: b.network,
      station_id: b.station_id,
      resort: b.resort,
      region: b.region,
      lat: b.lat,
      lon: b.lon,
      elevation_m: b.elevation_m,
      distance_km: b.distance_km,
      page_url: b.page_url,
      anchor_tz: b.anchor_tz,
      depth:
        o.depth === undefined
          ? {
              mm: 1828,
              text: "182 cm",
              at_utc: iso(age + 20),
              stamp_as_printed: "2026-12-01 06:00",
              fetched_at: iso(age),
              mm_24h_ago: 1778,
            }
          : o.depth,
      new_snow: null,
      last_error_kind: o.err === undefined ? null : o.err,
      last_checked_at: iso(age),
      generated_at: iso(age),
      setup_sha256: sha256(bookmarkText(b)),
    };
    const dir = join(repo.sys.feed, "stations");
    mkdirSync(dir, { recursive: true });
    const index = {
      v: 1,
      display_only: true,
      generated_at: iso(age),
      generation: current(repo),
      stations: [
        {
          bookmark_id: 900001,
          file: "900001.json",
          name: b.name,
          resort: b.resort,
          region: b.region,
          label: "unverified station, display only",
        },
      ],
    };
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
    writeFileSync(join(dir, "900001.json"), o.text ?? JSON.stringify(file));
    const t = new Date(Date.now() - age * 60_000);
    utimesSync(join(dir, "index.json"), t, t);
    utimesSync(join(dir, "900001.json"), t, t);
  }

  it("prints the latest value and its reading time; touches nothing", () => {
    writeStation();
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["verify", "--station", "900001"]);
    assertOk(r);
    assert.ok(r.stdout.includes("1828") || r.stdout.includes("182 cm"), r.stdout);
    assert.deepEqual(snapshot(repo.sysRoot), before);
    assert.deepEqual(by(r.calls, "curl"), []);
  });
  it("no reading yet: says so with the reason", () => {
    writeStation({ depth: null, err: "robots" });
    const r = repo.run(["verify", "--station", "900001"]);
    assertOk(r);
    assert.match(r.stdout, /no reading yet/i);
    assert.match(r.stdout, /robots/);
  });
  it("fails on a missing station file", () => {
    rmSync(join(repo.sys.feed, "stations", "900001.json"), { force: true });
    assertFailed(repo.run(["verify", "--station", "900001"]));
  });
  it("fails on a malformed station file", () => {
    writeStation({ text: '{"v":1,' });
    assertFailed(repo.run(["verify", "--station", "900001"]));
  });
  it("fails on a stale file (> 2 × its every_min 60 schedule)", () => {
    writeStation({ ageMin: 150 });
    assertFailed(repo.run(["verify", "--station", "900001"]));
  });
  it("refuses a station id that is not a bookmark id", () => {
    writeStation();
    for (const id of ["12", "../900001", "900001.json", "abc"])
      assertFailed(repo.run(["verify", "--station", id]));
  });

  // The four ways the station file can be unusable are told apart (one message each, never a generic error).
  const STATION = () => join(repo.sys.feed, "stations", "900001.json");
  const MISSING = /missing|no such file|not found|does not exist/i;
  const LINK = /symlink|symbolic link|\blink\b/i;
  const UNREADABLE = /not readable|unreadable|cannot be read|permission denied/i;
  const NOT_REGULAR = /not a regular file/i;
  function verifyFails(): string {
    const r = repo.run(["verify", "--station", "900001"]);
    assertFailed(r);
    return r.output;
  }
  it("missing file (ENOENT): says it is missing, not unreadable", () => {
    writeStation();
    rmSync(STATION(), { force: true });
    const out = verifyFails();
    assert.match(out, MISSING, out);
    assert.doesNotMatch(out, UNREADABLE, out);
  });
  it("a symlink in place of the file: refused as a link, never followed", () => {
    writeStation();
    const target = join(repo.sys.feed, "stations", "elsewhere.json");
    writeFileSync(target, read(STATION()));
    rmSync(STATION());
    symlinkSync(target, STATION());
    try {
      const out = verifyFails();
      assert.match(out, LINK, out);
      assert.doesNotMatch(out, /1828|182 cm/, "the link was followed");
    } finally {
      rmSync(STATION(), { force: true });
      rmSync(target, { force: true });
    }
  });
  it("an unreadable file (EACCES): says it is not readable (not missing)", () => {
    writeStation();
    chmodSync(STATION(), 0o000);
    try {
      const out = verifyFails();
      assert.match(out, UNREADABLE, out);
      assert.doesNotMatch(out, MISSING, out);
    } finally {
      chmodSync(STATION(), 0o644);
    }
  });
  it("not a regular file (a directory): says so", () => {
    writeStation();
    rmSync(STATION());
    mkdirSync(STATION());
    try {
      const out = verifyFails();
      assert.match(out, NOT_REGULAR, out);
      assert.doesNotMatch(out, MISSING, out);
    } finally {
      rmSync(STATION(), { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- audit M1 (terminal escapes in output)

describe("audit M1: sync-stations prints no raw control bytes, and keeps UTF-8 names intact", () => {
  it("a verdict detail with ESC/OSC/BEL/DEL is printed without them; a Japanese station name survives", () => {
    const repo = stationsRepo();
    const name = "層雲峡 (Sounkyo) 黒岳";
    verdicts(repo, [
      [
        "900003.json",
        "refused",
        `format: unknown format "snotel@1\u001b]0;pwned\u0007\u001b[2J\u007f" for ${name}`,
      ],
      ["900002.json", "warning", `robots: unreachable \u001b[31m${name}\u001b[0m`],
    ]);
    const r = repo.run(["sync-stations"]);
    assertOk(r);
    const bytes = Buffer.from(r.output, "utf8");
    const bad = [...bytes.entries()].filter(([, b]) => (b < 0x20 && b !== 0x0a) || b === 0x7f);
    assert.deepEqual(
      bad.map(([i, b]) => `0x${b.toString(16)} at ${String(i)}`),
      [],
      `raw control bytes in the output\n${JSON.stringify(r.output)}`,
    );
    assert.ok(r.output.includes(name), `the Japanese name did not survive\n${r.output}`);
    assert.match(r.output, /refused 900003\.json: format/);
  });
});
