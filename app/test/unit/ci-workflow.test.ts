// .github/workflows/web-e2e.yml rules (docs/webapp.md §9(e), design decision 11; app/TEST-CONTRACT.md "CI"):
// no secrets and no keys, no devnet / internet Solana RPC, no Open-Meteo, third-party actions pinned by full
// commit SHA, read-only permissions, one job on ubuntu-latest with a 30-minute timeout, per-branch concurrency.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";

const FILE = new URL("../../../.github/workflows/web-e2e.yml", import.meta.url);
let text = "";
let wf: Record<string, any> = {};
before(() => {
  assert.ok(existsSync(FILE), ".github/workflows/web-e2e.yml is missing");
  text = readFileSync(FILE, "utf8");
  wf = parse(text) as Record<string, any>;
});

const jobs = () => Object.values((wf.jobs ?? {}) as Record<string, any>);
const steps = () => jobs().flatMap((j) => (j.steps ?? []) as Record<string, any>[]);

describe("web-e2e workflow", () => {
  it("parses as a workflow with exactly one job on ubuntu-latest, timeout 30 minutes", () => {
    assert.equal(typeof wf, "object");
    assert.equal(jobs().length, 1);
    const j = jobs()[0]!;
    assert.equal(j["runs-on"], "ubuntu-latest");
    assert.equal(j["timeout-minutes"], 30);
  });
  it("triggers: pull_request on the web paths and workflow_dispatch; never pull_request_target", () => {
    const on = (wf.on ?? wf[true as never]) as Record<string, any>; // YAML 1.1 may read `on` as true
    assert.ok(on && typeof on === "object", "on: must be a map");
    assert.ok("workflow_dispatch" in on);
    assert.ok(!("pull_request_target" in on), "pull_request_target would expose the repo to forks");
    const paths: string[] = on.pull_request?.paths ?? [];
    for (const p of ["app/**", "services/web/**", "services/caddy/**", "docs/webapp.md"])
      assert.ok(paths.includes(p), `pull_request.paths lacks ${p}`);
    assert.ok(
      paths.some((p) => p.startsWith("oracle/src/")),
      "pull_request.paths lacks the oracle rules/display/days files",
    );
  });
  it("permissions are contents: read only (workflow or job level), and concurrency is set", () => {
    const perms = wf.permissions ?? jobs()[0]!.permissions;
    assert.deepEqual(perms, { contents: "read" });
    for (const j of jobs())
      if (j.permissions) assert.deepEqual(j.permissions, { contents: "read" });
    assert.ok(wf.concurrency ?? jobs()[0]!.concurrency, "concurrency per branch");
    assert.match(
      JSON.stringify(wf.concurrency ?? jobs()[0]!.concurrency),
      /github\.(ref|head_ref)/,
    );
  });
  it("no secrets, keys, .env, Helius or Privy App ID anywhere in the file", () => {
    assert.ok(!/secrets\./.test(text), "references secrets.*");
    assert.ok(!/helius/i.test(text), "mentions Helius");
    assert.ok(!/(^|[\s"'/])keys\//m.test(text), "touches keys/");
    assert.ok(!/(^|[\s"'/])\.env\b/m.test(text), "touches .env");
    assert.ok(!/privyAppId|PRIVY_APP_ID(?!_PLACEHOLDER)/.test(text), "sets a Privy App ID");
  });
  it("never contacts devnet, mainnet or any internet Solana RPC, nor Open-Meteo", () => {
    assert.ok(!/api\.(devnet|testnet|mainnet-beta)\.solana\.com/i.test(text));
    assert.ok(!/rpcpool|quiknode|alchemy|ankr|triton/i.test(text));
    assert.ok(!/open-meteo\.com/i.test(text));
    assert.ok(/WEB_OPEN_METEO['"]?\s*[:=]\s*['"]?0\b/.test(text), "WEB_OPEN_METEO=0 must be set");
    assert.ok(
      /POW_APP_ALLOW_LOCALNET['"]?\s*[:=]\s*['"]?1\b/.test(text),
      "the build uses the localnet test config",
    );
    assert.ok(/gen-config\.mjs/.test(text) && /csp\.mjs/.test(text));
  });
  it("third-party actions are pinned by full commit SHA", () => {
    const uses = steps()
      .map((s) => s.uses)
      .filter((u): u is string => typeof u === "string");
    assert.ok(uses.length > 0);
    for (const u of uses) {
      if (u.startsWith("./")) continue;
      assert.match(u, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `not pinned by SHA: ${u}`);
    }
  });
  it("installs only with npm ci --ignore-scripts", () => {
    const runs = steps()
      .map((s) => String(s.run ?? ""))
      .join("\n");
    for (const line of runs.split("\n")) {
      if (/\bnpm (ci|install|i)\b/.test(line))
        assert.match(line, /npm ci\b.*--ignore-scripts/, line.trim());
    }
    assert.ok(/npm ci[^\n]*--ignore-scripts/.test(runs));
  });
});
