// docs/oracle.md §20.15a: the on-chain `resort` is the resort's name only. create-market refuses a
// `--resort` that contains the source's station id, or the station name when that name is not itself part of the
// entry's `resort` (case-insensitive, after NFKC; whole tokens delimited by anything that is not a letter or digit, so
// an id "ZER" does not match "Zermatt"), with `refused: --resort must be the resort's name only; the station stays in
// the rules text`; it warns when `--resort` is not a prefix of the entry's `resort`. Existing markets are unchanged (a
// resume is not re-checked). Sources: the admin fixture 7 (station ZER "MeteoSwiss Zermatt ZER", resort Zermatt) and
// depth fixture 40 (station 1103:AK:SNTL "NRCS SNOTEL Example Mid", resort Alyeska), as their auto twins.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { runCreateMarket } from "../../../src/admin/create-market.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  ADMIN_FIXTURES,
  FakeChain,
  G1,
  IDL_PATH,
  chainConfig,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
} from "../../helpers/admin.ts";
import { D40, DEPTH_ID, depthDoc, writeDepthSources, type Obj } from "../../helpers/depth.ts";
import { autoDoc, writeAutoAdminSources } from "../../helpers/auto-sources.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const roles = makeRoles("admin-create-resort-keys");
const ADMIN = roles.admin.keypair.publicKey;
const DAY = 86_400n;
const REFUSAL =
  "refused: --resort must be the resort's name only; the station stays in the rules text";

function fixture7(mut: (e: Obj) => void = () => undefined): { sources: Obj[] } {
  const doc = parseYaml(readFileSync(join(ADMIN_FIXTURES, "sources.yaml"), "utf8")) as {
    sources: Obj[];
  };
  mut(doc.sources.find((e) => e["id"] === 7)!);
  return doc;
}

function env(
  o: { depth?: boolean; mut7?: (e: Obj) => void; dir?: string; chain?: FakeChain } = {},
) {
  const d = o.dir ?? makeTmpDir("admin-create-resort");
  const f = o.depth
    ? writeDepthSources(d, autoDoc(depthDoc(), [DEPTH_ID]))
    : writeAutoAdminSources(d, [7, 8], fixture7(o.mut7));
  const rec = join(d, "records");
  const ws = o.depth ? D40.windowStart : G1.windowStart;
  const c = o.chain ?? new FakeChain(chainConfig(roles), ws - DAY);
  if (o.chain === undefined) {
    c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
    c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  }
  const flags = (resort: string): string[] => [
    "--config",
    writeAdminConfig(d, roles),
    "--idl",
    IDL_PATH,
    "--sources",
    f.sources,
    "--records-dir",
    rec,
    "--regions",
    writeAdminRegions(d),
    "--display",
    writeAdminDisplay(d),
    "--admin-key",
    roles.admin.path,
    "--source",
    o.depth ? String(DEPTH_ID) : "7",
    "--resort",
    resort,
    "--window-start",
    o.depth ? D40.windowStartLocal : G1.windowStartLocal,
    "--window-end",
    o.depth ? D40.windowEndLocal : G1.windowEndLocal,
    "--threshold-mm",
    "250",
    "--market-id",
    "next",
    "--opening-p-bps",
    "5000",
    "--low-confidence",
    "false",
    "--seed",
    "100000000",
    "--storm-id",
    o.depth ? "TESTLAND-20261210-alyeska" : "ALPS-20261203-zermatt",
  ];
  return {
    dir: d,
    chain: c,
    record: () => readJson(join(rec, "markets", "123.json")),
    run: (resort: string, extra: string[] = []) =>
      runTool(runCreateMarket, [...flags(resort), ...extra], { chain: c, answers: ["yes"] }),
  };
}
async function refused(e: ReturnType<typeof env>, resort: string): Promise<void> {
  const r = await e.run(resort);
  assert.equal(r.code, 2, r.all);
  assert.equal(refusedLine(r), REFUSAL, r.all);
  assert.equal(e.chain.sends.length, 0);
}
async function created(e: ReturnType<typeof env>, resort: string): Promise<string> {
  const r = await e.run(resort);
  assert.equal(r.code, 0, r.all);
  assert.ok(!r.all.includes("refused:"), r.all);
  return r.all;
}

describe("§20.15a --resort containing the station id (a whole token) is refused with the exact text", () => {
  for (const resort of ["Zermatt ZER", "zermatt zer", "ZER-Zermatt", "Zermatt (ZER)"])
    it(`source 7 (id ZER): ${JSON.stringify(resort)}`, async () => {
      await refused(env(), resort);
    });
  for (const resort of ["Alyeska 1103:AK:SNTL", "Alyeska (1103:ak:sntl)"])
    it(`source 40 (id 1103:AK:SNTL): ${JSON.stringify(resort)}`, async () => {
      await refused(env({ depth: true }), resort);
    });
  it("full-width (NFKC) ＺＥＲ counts as ZER", async () => {
    await refused(env(), "Zermatt ＺＥＲ");
  });
});

describe("§20.15a --resort containing the station name (not part of the entry's resort) is refused", () => {
  it("source 40: 'Alyeska NRCS SNOTEL Example Mid'", async () => {
    await refused(env({ depth: true }), "Alyeska NRCS SNOTEL Example Mid");
  });
  it("source 7: 'MeteoSwiss Zermatt ZER' (name and id)", async () => {
    await refused(env(), "MeteoSwiss Zermatt ZER");
  });
});

describe("§20.15a accepted names", () => {
  it("an id 'ZER' inside 'Zermatt' is not a token: 'Zermatt' is created", async () => {
    await created(env(), "Zermatt");
  });
  it("a station named 'Zermatt' with the resort 'Zermatt': 'Zermatt' is created", async () => {
    await created(
      env({
        mut7: (e) => {
          (e["station"] as Obj)["name"] = "Zermatt";
        },
      }),
      "Zermatt",
    );
  });
  it("'Alyeska' on source 40 is created", async () => {
    await created(env({ depth: true }), "Alyeska");
  });
});

describe("§20.15a a --resort that is not a prefix of the entry's resort: warning, exit 0", () => {
  it("'Matterhorn' for the entry resort 'Zermatt': created, with a warning", async () => {
    const out = await created(env(), "Matterhorn");
    assert.match(out, /^warning: .*resort/im, out);
  });
  it("a prefix ('Zermatt' itself) gives no such warning", async () => {
    const out = await created(env(), "Zermatt");
    assert.doesNotMatch(out, /^warning: .*--resort/im, out);
  });
});

describe("§20.15a a resume is not re-checked", () => {
  it("a Created market whose --resort would now be refused (the station id became one of its tokens) resumes", async () => {
    const first = env();
    first.chain.failSend = (names) =>
      names.includes("seed_liquidity") ? "InsufficientFunds" : null;
    const r1 = await first.run("Zermatt Rif");
    assert.notEqual(r1.code, 0, r1.all);
    assert.equal(first.chain.getMarket(pdas.market(123n)[0]).status, "Created");
    first.chain.failSend = null;
    // the same creation (station_id is not in the rules text), with station id RIF now a token of "Zermatt Rif"
    const again = env({
      dir: first.dir,
      chain: first.chain,
      mut7: (e) => {
        (e["station"] as Obj)["station_id"] = "RIF";
      },
    });
    const before = first.chain.sends.length;
    const r2 = await again.run("Zermatt Rif");
    assert.equal(r2.code, 0, r2.all);
    assert.ok(!r2.all.includes(REFUSAL), r2.all);
    assert.deepEqual(
      first.chain.sends.slice(before).map((t) => t.names),
      [["seed_liquidity"]],
    );
    assert.equal(first.chain.getMarket(pdas.market(123n)[0]).status, "Trading");
  });
  it("control: a NEW creation with that --resort and station id is refused", async () => {
    await refused(
      env({
        mut7: (e) => {
          (e["station"] as Obj)["station_id"] = "RIF";
        },
      }),
      "Zermatt Rif",
    );
  });
});
