// docs/oracle.md §20.14 top note, "Rule: new markets are automatic": from the auto release on,
// create-market refuses a NEW market whose source is `settlement: manual` with
//   refused: source <id> is settled by hand; new markets must be settleable by the checkers;
//   the owner may approve an exception with --owner-exception "<reason>"
// The override is recorded in owner_exception.overrode as `manual_source` (like the §18.4 limits). A resume of an
// existing creation is not refused. Markets created before the release keep their rules. Written from the spec.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runCreateMarket } from "../../../src/admin/create-market.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  FakeChain,
  G1,
  IDL_PATH,
  chainConfig,
  makeRoles,
  readJson,
  runTool,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
  writeAdminSources,
} from "../../helpers/admin.ts";
import { D40, DEPTH_ID, depthDoc, writeDepthSources } from "../../helpers/depth.ts";
import { autoDoc, writeAutoAdminSources } from "../../helpers/auto-sources.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const roles = makeRoles("admin-create-manual-keys");
const ADMIN = roles.admin.keypair.publicKey;
const DAY = 86_400n;
const REASON = "Owner: last hand market before the switch";
const refusalText = (id: number): string =>
  `refused: source ${id} is settled by hand only; new markets must be settleable by the checkers
` + `the owner may approve an exception with --owner-exception "<reason>"`;

type Kind = "manual" | "auto";
function env(kind: Kind, o: { depth?: boolean } = {}) {
  const d = makeTmpDir("admin-create-manual");
  const f = o.depth
    ? writeDepthSources(d, kind === "auto" ? autoDoc(depthDoc(), [DEPTH_ID]) : depthDoc())
    : kind === "auto"
      ? writeAutoAdminSources(d)
      : writeAdminSources(d);
  const rec = join(d, "records");
  const ws = o.depth ? D40.windowStart : G1.windowStart;
  const c = new FakeChain(chainConfig(roles), ws - DAY);
  c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
  c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  const flags: Record<string, string> = {
    "--config": writeAdminConfig(d, roles),
    "--idl": IDL_PATH,
    "--sources": f.sources,
    "--records-dir": rec,
    "--regions": writeAdminRegions(d),
    "--display": writeAdminDisplay(d),
    "--admin-key": roles.admin.path,
    "--source": o.depth ? String(DEPTH_ID) : "7",
    "--resort": o.depth ? "Alyeska" : "Zermatt",
    "--window-start": o.depth ? D40.windowStartLocal : G1.windowStartLocal,
    "--window-end": o.depth ? D40.windowEndLocal : G1.windowEndLocal,
    "--threshold-mm": "250",
    "--market-id": "next",
    "--opening-p-bps": "5000",
    "--low-confidence": "false",
    "--seed": "100000000",
    "--storm-id": o.depth ? "TESTLAND-20261210-alyeska" : "ALPS-20261203-zermatt",
  };
  const argv = (extra: string[] = []) => [
    ...Object.entries(flags).flatMap(([k, v]) => [k, v]),
    ...extra,
  ];
  return {
    chain: c,
    record: () => readJson(join(rec, "markets", "123.json")),
    run: (extra: string[] = [], answers: (string | null)[] = ["yes"]) =>
      runTool(runCreateMarket, argv(extra), { chain: c, answers }),
  };
}

describe("rule: a new market on a manual source is refused", () => {
  for (const depth of [false, true])
    it(`${depth ? "DEPTH_GAIN source 40" : "HN_SUM source 7"}: exit 2, the exact spec text, nothing sent, no record`, async () => {
      const e = env("manual", { depth });
      const r = await e.run();
      assert.equal(r.code, 2, r.all);
      assert.ok(r.all.includes(refusalText(depth ? DEPTH_ID : 7)), `exact text missing:\n${r.all}`);
      assert.equal(e.chain.sends.length, 0);
      assert.throws(() => e.record());
    });
  it("--dry-run is refused the same way (exit 2)", async () => {
    const e = env("manual");
    const r = await e.run(["--dry-run"], []);
    assert.equal(r.code, 2, r.all);
    assert.ok(r.all.includes(refusalText(7)), r.all);
  });
});

describe("rule: --owner-exception overrides it, recorded as manual_source", () => {
  it("created; the summary names the override; owner_exception {reason, overrode: [manual_source]}", async () => {
    const e = env("manual");
    const r = await e.run(["--owner-exception", REASON]);
    assert.equal(r.code, 0, r.all);
    assert.ok(e.chain.sends.length >= 2, "create and seed sent");
    assert.ok(r.all.includes("source 7 is settled by hand"), `the override is printed:\n${r.all}`);
    const x = e.record()["owner_exception"] as { reason: string; overrode: string[] };
    assert.equal(x.reason, REASON);
    assert.deepEqual(x.overrode, ["manual_source"]);
  });
  it("a manual DEPTH_GAIN source (40) with --owner-exception: created, overrode [manual_source]", async () => {
    const e = env("manual", { depth: true });
    const r = await e.run(["--owner-exception", REASON]);
    assert.equal(r.code, 0, r.all);
    const x = e.record()["owner_exception"] as { overrode: string[] };
    assert.deepEqual(x.overrode, ["manual_source"]);
  });
});

describe("rule: a resume of an existing creation is not refused", () => {
  it("created with the exception, seed failed; the re-run without --owner-exception sends the seed only", async () => {
    const e = env("manual");
    e.chain.failSend = (names) => (names.includes("seed_liquidity") ? "InsufficientFunds" : null);
    const r1 = await e.run(["--owner-exception", REASON]);
    assert.equal(r1.code, 1, r1.all);
    assert.equal(e.record()["state"], "created");
    assert.equal(e.chain.getMarket(pdas.market(123n)[0]).status, "Created");
    e.chain.failSend = null;
    const before = e.chain.sends.length;
    const r2 = await e.run();
    assert.equal(r2.code, 0, r2.all);
    assert.ok(!r2.all.includes("is settled by hand; new markets"), r2.all);
    const sent = e.chain.sends.slice(before);
    assert.deepEqual(
      sent.map((t) => t.names),
      [["seed_liquidity"]],
    );
    assert.equal(e.record()["state"], "seeded");
    const x = e.record()["owner_exception"] as { overrode: string[] };
    assert.deepEqual(x.overrode, ["manual_source"], "the earlier owner_exception stays");
  });
});

describe("rule: an auto source is accepted", () => {
  for (const depth of [false, true])
    it(`${depth ? "auto DEPTH_GAIN twin of 40" : "auto twin of 7"}: created without --owner-exception, nothing overridden`, async () => {
      const e = env("auto", { depth });
      const r = await e.run();
      assert.equal(r.code, 0, r.all);
      assert.ok(!r.all.includes("settled by hand"), r.all);
      const x = e.record()["owner_exception"] as { overrode?: string[] } | undefined;
      if (x !== undefined) assert.ok(!(x.overrode ?? []).includes("manual_source"));
    });
});
