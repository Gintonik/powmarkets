// docs/webapp.md §3.3 and W9: the rules check states. rulesCheck(m, md) calls the oracle's own
// buildRulesText/rulesHash (imported, never copied); the expected hashes here come from the same
// imported module, so these tests fail until oracle/src/rules.ts exists.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { rulesCheck } from "../../src/rules.ts";
import { SERVICES_ROOT } from "../../../common/test/helpers/env.ts";
import {
  hashFor,
  marketAccount,
  marketFields,
  metadata,
  oracleRules,
  rulesInputOf,
  source,
  type TestSource,
} from "../helpers/web.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** A market whose rules_hash was built with `hashSource`, checked against `src` in the metadata. */
async function setup(src: TestSource = source(7), hashSource: TestSource = source(7)) {
  const f = marketFields(12n);
  f.rulesHash = await hashFor(f, hashSource);
  const m = await marketAccount(12n, f);
  return { f, m, md: metadata(new Map([[src.id, src]])) as never };
}

describe("rulesCheck", () => {
  it("ok: the hash matches → status ok with the oracle's rules text", async () => {
    const { f, m, md } = await setup();
    const r = rulesCheck(m, md);
    assert.equal(r.status, "ok");
    assert.equal(r.text, (await oracleRules()).buildRulesText(rulesInputOf(f, source(7))));
    assert.equal(r.hashHex, hex(m.rules_hash));
    assert.match(r.hashHex, /^[0-9a-f]{64}$/);
  });

  it("tz changed in sources.yaml to another real zone (America/Boise) → mismatch, text null", async () => {
    const { m, md } = await setup(source(7, { tz: "America/Boise" }));
    const r = rulesCheck(m, md);
    assert.equal(r.status, "mismatch");
    assert.equal(r.text, null);
    assert.equal(r.hashHex, hex(m.rules_hash));
  });

  it("changed rules name or url → mismatch", async () => {
    for (const over of [{ name: "Other" }, { url: "https://example.test/alta-7x" }]) {
      const { m, md } = await setup(source(7, over));
      assert.equal(rulesCheck(m, md).status, "mismatch", JSON.stringify(over));
    }
  });

  it("display.yaml values never enter the rules text (a different display name/url still ok)", async () => {
    const f = marketFields(12n);
    f.rulesHash = await hashFor(f, source(7));
    const m = await marketAccount(12n, f);
    const { display } = await import("../helpers/web.ts");
    const md = metadata(
      new Map([[7, source(7)]]),
      new Map([[7, display({ name: "Something else", url: "https://elsewhere.example" })]]),
    );
    assert.equal(rulesCheck(m, md as never).status, "ok");
  });

  it("all-zero rules_hash → mismatch", async () => {
    const m = await marketAccount(12n, { rulesHash: new Uint8Array(32) });
    assert.equal(rulesCheck(m, metadata() as never).status, "mismatch");
  });

  it("unknown source_id → unknown_source, text null", async () => {
    const { m } = await setup();
    const r = rulesCheck(m, metadata(new Map([[8, source(8)]])));
    assert.equal(r.status, "unknown_source");
    assert.equal(r.text, null);
  });

  it("source status recording → source_not_enabled, text null (even when the hash would match)", async () => {
    const { m, md } = await setup(source(7, { status: "recording" }));
    const r = rulesCheck(m, md);
    assert.equal(r.status, "source_not_enabled");
    assert.equal(r.text, null);
  });

  it("retired source with a matching hash → ok; with a different one → mismatch", async () => {
    assert.equal(
      rulesCheck(
        (await setup(source(7, { status: "retired" }))).m,
        (await setup(source(7, { status: "retired" }))).md,
      ).status,
      "ok",
    );
    const r = await setup(source(7, { status: "retired", tz: "Europe/Rome" }));
    assert.equal(rulesCheck(r.m, r.md).status, "mismatch");
  });
});

// v3 rules: a source with a backup source. pow-web tries the v3 text first, then v2 (accepted fallback for
// markets created before the backup was added), and returns only the text whose hash matches.
describe("rulesCheck v3 (backup source) with v2 fallback", () => {
  const main = source(7, { backup_id: 9 });
  const backup = source(9, {
    name: "Alta backup station",
    url: "https://example.test/alta-backup",
  });
  const all = new Map([
    [7, main],
    [9, backup],
  ]);
  const md = () => metadata(all) as never;

  it("v3 input carries the backup's id, rules name and URL", () => {
    assert.deepEqual(rulesInputOf(marketFields(12n), main, { all }).backup, {
      sourceId: 9,
      sourceName: "Alta backup station",
      sourceUrl: "https://example.test/alta-backup",
    });
    assert.equal(rulesInputOf(marketFields(12n), main, { all, v2: true }).backup, undefined);
  });

  it("a market hashed with the v3 text → ok, text is the v3 text", async () => {
    const f = marketFields(12n);
    f.rulesHash = await hashFor(f, main, { all });
    const r = rulesCheck(await marketAccount(12n, f), md());
    assert.equal(r.status, "ok");
    assert.equal(r.text, (await oracleRules()).buildRulesText(rulesInputOf(f, main, { all })));
  });

  it("a market whose on-chain hash is the v2 text still matches, and shows the v2 text", async () => {
    const f = marketFields(13n);
    f.rulesHash = await hashFor(f, main, { all, v2: true });
    const r = rulesCheck(await marketAccount(13n, f), md());
    assert.equal(r.status, "ok");
    const rules = await oracleRules();
    assert.equal(r.text, rules.buildRulesText(rulesInputOf(f, main, { all, v2: true })));
    assert.notEqual(r.text, rules.buildRulesText(rulesInputOf(f, main, { all })));
  });

  it("a hash matching neither text → mismatch", async () => {
    const f = marketFields(14n);
    f.rulesHash = await hashFor(f, source(7, { backup_id: 9, tz: "Europe/Rome" }), { all });
    assert.equal(rulesCheck(await marketAccount(14n, f), md()).status, "mismatch");
  });
});

// pow-web has no "older markets" candidates of its own (text built from the on-chain resort name): it shows "ok"
// exactly when the signers' matchRules accepts the rules, so the page never calls rules fine that the checkers
// would refuse.
describe("rulesCheck uses only the oracle's matchRules", () => {
  it("a hash built from the on-chain resort name, while the source entry names the resort differently → mismatch", async () => {
    const f = marketFields(12n);
    f.rulesHash = await hashFor(f, source(7)); // the text says "Alta" (the on-chain resort)
    const m = await marketAccount(12n, f);
    const md = metadata(new Map([[7, source(7, { resort: "Alta Ski Area" })]])) as never;
    const r = rulesCheck(m, md);
    assert.equal(r.status, "mismatch");
    assert.equal(r.text, null);
  });
});

describe("the rules builder is imported, never copied", () => {
  const src = resolve(SERVICES_ROOT, "web/src");
  const files = (d: string): string[] =>
    readdirSync(d).flatMap((n) => {
      const p = join(d, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  it("web/src imports the oracle's rules-input.ts (which uses rules.ts) and defines no buildRulesText of its own", () => {
    const all = files(src).map((f) => [f, readFileSync(f, "utf8")] as const);
    assert.ok(
      all.some(([, t]) => /import\(\s*["'][./]*oracle\/src\/rules-input(\.ts|\.js)?["']/.test(t)),
      "no import of oracle/src/rules-input.ts",
    );
    for (const [f, t] of all) {
      assert.ok(!/function\s+buildRulesText\b/.test(t), `${f} defines buildRulesText`);
      assert.ok(!/function\s+rulesHash\b/.test(t), `${f} defines rulesHash`);
    }
  });
});
