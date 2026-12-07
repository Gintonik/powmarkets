// O42 (station display isolation, extends O18/O24) and O24 for §21 (docs/oracle.md §21.4, §21.11): static import
// graph and a run-time check. stations.ts and stations-cli.ts import no pins, settle, signer, keyd or keeper module;
// stations.ts imports only adapter.ts, the engines, sources.ts and text.ts (plus node: built-ins); no signer,
// key-holder, keeper, settle or admin module reaches the stations code or names the synced folder or the station
// feed. Written from the spec only (same closure walker as ../display-recorder/o24.test.ts).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parserFor } from "../../../src/adapter.ts";
import { ORACLE_ROOT, ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch, zerEntry } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

function allTs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? allTs(p) : p.endsWith(".ts") ? [p] : [];
  });
}
function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const re =
    /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/gs;
  return [...text.matchAll(re)].map((m) => (m[1] ?? m[2] ?? m[3])!);
}
function closure(file: string): Set<string> {
  const seen = new Set<string>();
  const stack = [file];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const s of specifiers(f)) {
      if (!s.startsWith(".")) continue;
      const t = resolve(dirname(f), s);
      if (existsSync(t)) stack.push(t);
    }
  }
  return seen;
}
const rel = (f: string): string => relative(REPO_ROOT, f).split("\\").join("/");
const SETTLEMENT = (n: string): boolean =>
  n === "oracle/src/pins.ts" ||
  n === "oracle/src/settle.ts" ||
  n.startsWith("oracle/src/signer/") ||
  n.startsWith("oracle/src/keyd/") ||
  n.startsWith("services/keeper/");
const STATIONS = (n: string): boolean =>
  n === "oracle/src/stations.ts" || n === "oracle/src/stations-cli.ts";
const STATIONS_TS = join(ORACLE_SRC, "stations.ts");
const CLI_TS = join(ORACLE_SRC, "stations-cli.ts");

describe("O42 static: the stations code reaches no settlement code", () => {
  for (const f of [STATIONS_TS, CLI_TS])
    it(`${rel(f)} never reaches pins, settle, signer, keyd or keeper code`, () => {
      assert.ok(existsSync(f), `${rel(f)} is missing`);
      assert.deepEqual([...closure(f)].map(rel).filter(SETTLEMENT), []);
    });

  it("stations.ts imports only adapter.ts, the engines, sources.ts and text.ts (and node: built-ins)", () => {
    assert.ok(existsSync(STATIONS_TS), "oracle/src/stations.ts is missing");
    const bad: string[] = [];
    for (const s of specifiers(STATIONS_TS)) {
      if (s.startsWith("node:")) continue;
      if (!s.startsWith(".")) {
        bad.push(s);
        continue;
      }
      const t = rel(resolve(ORACLE_SRC, s));
      if (
        t === "oracle/src/adapter.ts" ||
        t === "oracle/src/sources.ts" ||
        t === "oracle/src/text.ts" ||
        t.startsWith("oracle/src/engines/")
      )
        continue;
      bad.push(t);
    }
    assert.deepEqual(bad, []);
  });

  it("stations.ts is pure: no network, no file writes (no fetch, http, net, dns, or fs write call)", () => {
    const t = readFileSync(STATIONS_TS, "utf8");
    for (const re of [
      /\bfetch\s*\(/,
      /from\s+["']node:(https?|net|tls|dns|dgram|child_process)["']/,
      /\b(writeFileSync|appendFileSync|renameSync|unlinkSync|rmSync|mkdirSync|symlinkSync|openSync|createWriteStream|writeFile|appendFile)\b/,
    ])
      assert.doesNotMatch(t, re);
  });

  it("no pins, settle, signer, keyd, keeper or admin module reaches stations.ts or stations-cli.ts", () => {
    const roots = [
      join(ORACLE_SRC, "pins.ts"),
      join(ORACLE_SRC, "settle.ts"),
      ...allTs(join(ORACLE_SRC, "signer")),
      ...allTs(join(ORACLE_SRC, "keyd")),
      ...allTs(join(ORACLE_SRC, "admin")),
      ...allTs(join(REPO_ROOT, "services/keeper/src")),
    ];
    for (const r of roots) {
      const bad = [...closure(r)].map(rel).filter(STATIONS);
      assert.deepEqual(bad, [], rel(r));
    }
  });

  it("no signer, keyd, keeper, settle, pins or admin file names the synced folder or the station feed", () => {
    const files = [
      join(ORACLE_SRC, "pins.ts"),
      join(ORACLE_SRC, "settle.ts"),
      ...allTs(join(ORACLE_SRC, "signer")),
      ...allTs(join(ORACLE_SRC, "keyd")),
      ...allTs(join(ORACLE_SRC, "admin")),
      ...allTs(join(REPO_ROOT, "services/keeper/src")),
    ];
    for (const f of files) {
      const t = readFileSync(f, "utf8");
      for (const w of [
        "pow-display-stations",
        "pow-oracle-feed-display",
        "RECORDER_STATIONS_DIR",
        "station-formats",
      ])
        assert.ok(!t.includes(w), `${rel(f)} names ${w}`);
    }
  });

  it("the stations code names no pin store, signer socket, key or credential", () => {
    for (const f of [STATIONS_TS, CLI_TS])
      for (const m of closure(f)) {
        const t = readFileSync(m, "utf8");
        for (const w of [
          "pins.sqlite",
          "/run/pow-oracle",
          "ORACLE_SIGNER_KEYPAIR",
          "LoadCredential",
          "keys/",
        ])
          assert.ok(!t.includes(w), `${rel(m)} names ${w}`);
      }
  });

  it("the display recorder still reaches no settlement code with the stations code added", () => {
    const f = join(ORACLE_SRC, "display-recorder-main.ts");
    const c = [...closure(f)].map(rel);
    assert.ok(
      c.includes("oracle/src/stations.ts"),
      "the recorder does not use stations.ts (§21.5 re-runs its checks)",
    );
    assert.deepEqual(c.filter(SETTLEMENT), []);
  });
});

describe("O42 run time: checking a bookmark loads no settlement module", () => {
  it("every module stations.ts loads, recorded by a resolve hook in a child process", () => {
    const dir = makeTmpDir("pow-o42");
    const log = join(dir, "loaded.txt");
    const u = (p: string): string => pathToFileURL(p).href;
    const script = `
import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";
registerHooks({ resolve(spec, ctx, next) { const r = next(spec, ctx); appendFileSync(${JSON.stringify(log)}, r.url + "\\n"); return r; } });
globalThis.fetch = () => { throw new Error("network in an offline test"); };
const s = await import(${JSON.stringify(u(STATIONS_TS))});
const h = await import(${JSON.stringify(u(join(ORACLE_ROOT, "test/helpers/stations.ts")))});
const formats = s.loadFormats(h.writeFormats());
const text = h.bookmarkText(h.snotelBookmark());
const v = s.checkBookmark(h.bytesOf(text), { file: "900001.json", formats, sourceIds: new Set(), retired: new Set(), regions: h.REGION_NAMES, accepted: [], settleHashes: new Map() });
const e = s.stationEntry(formats.get("snotel@1"), v.bookmark);
console.log(JSON.stringify({ ok: v.ok, endpoint: e.endpoint }));
`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: ORACLE_ROOT,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split("\n").pop()!) as { ok: boolean };
    assert.equal(out.ok, true);
    const loaded = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("file:"))
      .map((l) => rel(new URL(l).pathname));
    assert.deepEqual(loaded.filter(SETTLEMENT), []);
    assert.deepEqual(
      loaded.filter((n) => n.startsWith("oracle/src/inbox/") || n.startsWith("oracle/src/admin/")),
      [],
    );
  });
});

describe("audit M2: the station depth engines are display-only", () => {
  const STATION_DEPTH = (n: string): boolean => n.startsWith("oracle/src/engines/station-depth/");

  it("static: adapter.ts, signer/, pins.ts and settle.ts have no import path to engines/station-depth", () => {
    assert.ok(
      existsSync(join(ORACLE_SRC, "engines/station-depth")),
      "engines/station-depth is missing",
    );
    const roots = [
      join(ORACLE_SRC, "adapter.ts"),
      join(ORACLE_SRC, "pins.ts"),
      join(ORACLE_SRC, "settle.ts"),
      ...allTs(join(ORACLE_SRC, "signer")),
    ];
    for (const r of roots) {
      assert.ok(existsSync(r), `${rel(r)} is missing`);
      assert.deepEqual([...closure(r)].map(rel).filter(STATION_DEPTH), [], rel(r));
    }
  });

  for (const engine of ["depth-nrcs-snotel@1", "depth-jma-amedas@1"])
    it(`runtime: parserFor (the settlement registry) refuses ${engine}`, () => {
      const e = zerEntry({ parser: { engine: engine as never, extract: { field: "SNWD" } } });
      assert.throws(() => parserFor(e));
    });
});
