// D39 / O24: the display recorder never reaches settlement code, and settlement code never reaches it (static
// import closure, type imports included, and a run-time check of every module a replay loads); plus the static
// check of its systemd unit (docs/oracle.md §13.3a: DynamicUser, no LoadCredential, outbound HTTPS only with
// loopback denied, its own state directory, the keeper's hardening block).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ORACLE_ROOT, ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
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
  n.startsWith("services/keeper/");
const RECORDER = (n: string): boolean =>
  n === "oracle/src/display-recorder.ts" || n === "oracle/src/display-parsers.ts";

describe("O24 static: no import path between the recorder and settlement code", () => {
  for (const m of ["display-recorder.ts", "display-parsers.ts"])
    it(`${m} never reaches pins, settle, signer or keeper code`, () => {
      const f = join(ORACLE_SRC, m);
      assert.ok(existsSync(f), `${m} is missing`);
      const bad = [...closure(f)].map(rel).filter(SETTLEMENT);
      assert.deepEqual(bad, []);
    });

  it("pins, settle and signer code never reach the recorder (none back)", () => {
    const roots = [
      join(ORACLE_SRC, "pins.ts"),
      join(ORACLE_SRC, "settle.ts"),
      ...allTs(join(ORACLE_SRC, "signer")),
    ];
    for (const r of roots) {
      assert.ok(existsSync(r), `${rel(r)} is missing`);
      const bad = [...closure(r)].map(rel).filter(RECORDER);
      assert.deepEqual(bad, [], rel(r));
    }
  });

  it("the recorder names no pin store, signer socket or key", () => {
    for (const f of closure(join(ORACLE_SRC, "display-recorder.ts"))) {
      const t = readFileSync(f, "utf8");
      for (const word of [
        "pins.sqlite",
        "/run/pow-oracle",
        "ORACLE_SIGNER_KEYPAIR",
        "LoadCredential",
      ])
        assert.ok(!t.includes(word), `${rel(f)} names ${word}`);
    }
  });
});

describe("O24 run time: a replay loads no settlement module and writes no pin store", () => {
  it("every module the recorder loads, recorded by a resolve hook in a child process", () => {
    const dir = makeTmpDir("pow-o24");
    const log = join(dir, "loaded.txt");
    const state = join(dir, "state");
    const u = (p: string): string => pathToFileURL(p).href;
    const script = `
import { registerHooks } from "node:module";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
registerHooks({ resolve(spec, ctx, next) { const r = next(spec, ctx); appendFileSync(${JSON.stringify(log)}, r.url + "\\n"); return r; } });
globalThis.fetch = () => { throw new Error("network in an offline test"); };
const { createRecorder } = await import(${JSON.stringify(u(join(ORACLE_SRC, "display-recorder.ts")))});
const { loadDisplayParsers } = await import(${JSON.stringify(u(join(ORACLE_SRC, "display-parsers.ts")))});
const h = await import(${JSON.stringify(u(join(ORACLE_ROOT, "test/helpers/display-recorder.ts")))});
const c = await import(${JSON.stringify(u(join(ORACLE_ROOT, "test/helpers/checker.ts")))});
const sources = h.manualSources();
const parsers = loadDisplayParsers(h.writeParsers(h.parsersYaml({ "100": null, "117": null, "200": null })), { sources });
let now = c.utc(2026, 12, 1, 12, 45);
const rec = createRecorder({ stateDir: ${JSON.stringify(state)}, feedDir: ${JSON.stringify(join(dir, "feed"))}, sources, parsers,
  display: new Map([[101, { name: "Snowbird", place: "Snowbird", region: "Rockies" }]]), markets: () => [],
  fetcher: h.fakeFetcher(() => now, () => c.snowbirdSnapshot("2026-12-01 05:30:00", "3", 0)), now: () => now });
const t = await rec.tick();
now += 15 * 86400000;
const p = await rec.prune();
rec.close();
console.log(JSON.stringify({ fetched: t.fetched.length, deleted: p.deleted.length, pins: existsSync(${JSON.stringify(join(state, "pins.sqlite"))}),
  feed: JSON.parse(readFileSync(${JSON.stringify(join(dir, "feed", "101.json"))}, "utf8")).latest.mm }));
`;
    const file = join(dir, "replay.mjs");
    writeFileSync(file, script);
    const res = spawnSync(process.execPath, [file], { encoding: "utf8", cwd: ORACLE_ROOT });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim().split("\n").pop()!) as Record<string, unknown>;
    assert.deepEqual(out, { fetched: 1, deleted: 1, pins: false, feed: 76 });
    const loaded = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("file://"))
      .map((l) => rel(new URL(l).pathname));
    assert.ok(loaded.includes("oracle/src/display-recorder.ts"));
    assert.deepEqual(loaded.filter(SETTLEMENT), [], "a settlement module was loaded");
  });
});

describe("unit file services/systemd/system/pow-display-recorder.service", () => {
  const UNIT = join(REPO_ROOT, "services/systemd/system/pow-display-recorder.service");
  const KEEPER = join(REPO_ROOT, "services/systemd/system/pow-keeper.service");
  const lines = (p: string): string[] =>
    readFileSync(p, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("#"));
  const unit = (): string[] => {
    assert.ok(existsSync(UNIT), "pow-display-recorder.service is missing");
    return lines(UNIT);
  };
  const values = (key: string): string[] =>
    unit()
      .filter((l) => l.startsWith(`${key}=`))
      .map((l) => l.slice(key.length + 1));

  it("the static user pow-display (§4.8), no DynamicUser, no credentials", () => {
    assert.deepEqual(values("User"), ["pow-display"]);
    assert.deepEqual(values("DynamicUser"), []);
    assert.deepEqual(
      unit().filter((l) =>
        /^(LoadCredential|LoadCredentialEncrypted|SetCredential|SetCredentialEncrypted|ImportCredential)=/.test(
          l,
        ),
      ),
      [],
    );
  });

  it("outbound HTTPS allowed, loopback denied (DNS stub only), IPv4/IPv6 sockets only", () => {
    const deny = values("IPAddressDeny").flatMap((v) => v.split(/\s+/));
    assert.ok(deny.includes("localhost"), "IPAddressDeny=localhost");
    assert.ok(!deny.includes("any"), "outbound must stay allowed");
    const allow = values("IPAddressAllow").flatMap((v) => v.split(/\s+/));
    assert.ok(
      allow.every((a) => a === "127.0.0.53" || a === "127.0.0.54"),
      allow.join(" "),
    );
    assert.deepEqual(values("RestrictAddressFamilies"), ["AF_INET AF_INET6"]);
  });

  it("its own StateDirectory", () => {
    const s = values("StateDirectory");
    assert.equal(s.length, 1);
    assert.match(s[0]!, /^[a-z0-9-]+$/);
    assert.notEqual(s[0], "pow-keeper");
  });

  it("the keeper's hardening block, line for line", () => {
    const k = lines(KEEPER);
    const from = k.indexOf("NoNewPrivileges=yes");
    const to = k.findIndex((l) => l.startsWith("UMask="));
    assert.ok(from >= 0 && to > from, "keeper hardening block found");
    const block = k
      .slice(from, to + 1)
      .filter((l) => !/^(RestrictAddressFamilies|IPAddressDeny|IPAddressAllow)=/.test(l));
    const u = new Set(unit());
    assert.deepEqual(
      block.filter((l) => !u.has(l)),
      [],
    );
  });

  it("names no signer socket, credential store or key (outside comments)", () => {
    // The one allowed mention hides the credential store (§14.7 review 1); it grants nothing.
    const t = unit()
      .filter((l) => l !== "TemporaryFileSystem=/etc/credstore:ro")
      .join(" ");
    for (const w of ["/run/pow-oracle", "credstore", "KEYPAIR"]) assert.ok(!t.includes(w), w);
  });
});

describe("unit file: §4.8 review additions", () => {
  const UNIT = join(REPO_ROOT, "services/systemd/system/pow-display-recorder.service");
  const unit = (): string[] =>
    readFileSync(UNIT, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("#"));
  const values = (key: string): string[] =>
    unit()
      .filter((l) => l.startsWith(`${key}=`))
      .map((l) => l.slice(key.length + 1));

  it("IPAddressDeny covers the private ranges", () => {
    const deny = new Set(values("IPAddressDeny").flatMap((v) => v.split(/\s+/)));
    for (const r of [
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "100.64.0.0/10",
      "fc00::/7",
      "fe80::/10",
    ])
      assert.ok(deny.has(r), r);
  });

  it("MemoryMax=512M and TasksMax=64", () => {
    assert.deepEqual(values("MemoryMax"), ["512M"]);
    assert.deepEqual(values("TasksMax"), ["64"]);
  });

  it("its feed directory is /var/lib/pow-oracle-feed-display, never the checkers' feed", () => {
    const t = unit().join("\n");
    assert.ok(t.includes("/var/lib/pow-oracle-feed-display"));
    assert.ok(
      !/\/var\/lib\/pow-oracle-feed(\/|\s|$)/m.test(t),
      "the checkers' /var/lib/pow-oracle-feed/",
    );
  });
});
