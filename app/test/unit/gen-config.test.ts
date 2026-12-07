// app/scripts/gen-config.mjs — docs/webapp.md §1.5, W4: build-time refusals exit 2; public config only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { DEVNET, DEVNET_GENESIS } from "../helpers/chain.ts";

const SCRIPT = fileURLToPath(new URL("../../scripts/gen-config.mjs", import.meta.url));
const WEB = {
  siteOrigin: "https://pow.markets",
  privyAppId: "PRIVY_APP_ID_PLACEHOLDER",
  relayFeePayer: null,
  walletConnect: false,
};

function run(config: object, web: object, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gen-config-"));
  const c = join(dir, "devnet.json"),
    w = join(dir, "web-devnet.json"),
    out = join(dir, "config.ts");
  writeFileSync(c, JSON.stringify(config));
  writeFileSync(w, JSON.stringify(web));
  const { POW_APP_ALLOW_LOCALNET: _drop, ...base } = process.env;
  const r = spawnSync(process.execPath, [SCRIPT, "--config", c, "--web", w, "--out", out], {
    env: { ...base, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: r.status, out, stderr: r.stderr };
}

async function load(out: string): Promise<Record<string, unknown>> {
  const mod = (await import(pathToFileURL(out).href + `?t=${Date.now()}`)) as Record<
    string,
    unknown
  >;
  const cands = Object.values(mod).filter(
    (v) => v && typeof v === "object" && "programId" in (v as object),
  );
  assert.equal(cands.length >= 1, true, "config.ts must export an object with the §1.5 fields");
  return cands[0] as Record<string, unknown>;
}

describe("gen-config.mjs: happy path", () => {
  it("writes the §1.5 shape from config/devnet.json + config/web-devnet.json", async () => {
    const r = run(DEVNET, WEB);
    assert.equal(r.status, 0, r.stderr);
    const c = await load(r.out);
    assert.equal(c.cluster, "devnet");
    assert.equal(c.genesisHash, DEVNET_GENESIS);
    assert.equal(c.programId, DEVNET.programId);
    assert.equal(c.usdcMint, DEVNET.powusdMint);
    assert.equal(c.admin, DEVNET.admin);
    assert.equal(c.faucetWallet, DEVNET.faucetWallet);
    assert.equal(c.keeper, DEVNET.keeper);
    assert.equal(c.relayFeePayer, null);
    assert.equal(c.privyAppId, null, "placeholder Privy ID → null (email/Google login hidden)");
    assert.equal(c.siteOrigin, "https://pow.markets");
    assert.ok(
      JSON.stringify(c.oracleSigners).includes("8GvFdXxAp1e867m63mLf3jdSpKXF2vLMRFoYDVeV4oNH"),
    );
    const text = readFileSync(r.out, "utf8");
    assert.ok(
      !/helius|api-key|\[\s*\d+\s*(,\s*\d+\s*){63}\]/i.test(text),
      "nothing secret in the output",
    );
  });
  it("a real Privy App ID passes through; a missing one is null", async () => {
    let r = run(DEVNET, { ...WEB, privyAppId: "cmabc123def456" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal((await load(r.out)).privyAppId, "cmabc123def456");
    const { privyAppId: _p, ...noPrivy } = WEB;
    r = run(DEVNET, noPrivy);
    assert.equal(r.status, 0, r.stderr);
    assert.equal((await load(r.out)).privyAppId, null);
  });
});

describe("gen-config.mjs: refusals exit 2 and write nothing", () => {
  const cases: [string, object, object, Record<string, string>?][] = [
    ["cluster mainnet-beta", { ...DEVNET, cluster: "mainnet-beta" }, WEB],
    ["cluster testnet", { ...DEVNET, cluster: "testnet" }, WEB],
    ["cluster localnet without POW_APP_ALLOW_LOCALNET=1", { ...DEVNET, cluster: "localnet" }, WEB],
    ["cluster missing", (({ cluster: _c, ...r }) => r)(DEVNET), WEB],
    ["programId not base58", { ...DEVNET, programId: "0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl" }, WEB],
    ["programId 31 bytes", { ...DEVNET, programId: "1111111111111111111111111111111" }, WEB],
    ["usdc mint not base58", { ...DEVNET, powusdMint: "not-a-key" }, WEB],
    ["admin not base58", { ...DEVNET, admin: "xyz!" }, WEB],
    [
      "an oracle signer not base58",
      { ...DEVNET, oracleSigners: `${DEVNET.oracleSigners},bad!` },
      WEB,
    ],
    ["relayFeePayer not base58", DEVNET, { ...WEB, relayFeePayer: "nope" }],
    ["siteOrigin http://", DEVNET, { ...WEB, siteOrigin: "http://pow.markets" }],
    [
      "siteOrigin localhost http on devnet",
      DEVNET,
      { ...WEB, siteOrigin: "http://127.0.0.1:3000" },
    ],
    ["siteOrigin not a URL", DEVNET, { ...WEB, siteOrigin: "pow.markets" }],
  ];
  for (const [name, c, w, env] of cases) {
    it(name, () => {
      const r = run(c, w, env);
      assert.equal(r.status, 2, `${name}: exit ${r.status} ${r.stderr}`);
      assert.ok(!existsSync(r.out), "must not write config.ts on refusal");
    });
  }
});
