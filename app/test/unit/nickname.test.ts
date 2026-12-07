// src/lib/nickname.ts — docs/webapp.md §4.6: exact v1 bytes (UTF-8, LF, final LF); ^[A-Za-z0-9_]{3,20}$.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { REPO } from "../helpers/chain.ts";

type Nick = typeof import("../../src/lib/nickname.ts");
let nk: Nick;
before(async () => {
  nk = await import("../../src/lib/nickname.ts");
});

const W = "8GvFdXxAp1e867m63mLf3jdSpKXF2vLMRFoYDVeV4oNH";

describe("nicknameMessage", () => {
  it("exact bytes of the v1 message", () => {
    const got = nk.nicknameMessage({
      domain: "pow.markets",
      cluster: "devnet",
      wallet: W,
      nickname: "PowderHound",
      issuedAt: 1_764_522_000,
    });
    assert.ok(got instanceof Uint8Array);
    const want =
      "pow.markets nickname v1\n" +
      "domain: pow.markets\n" +
      "cluster: devnet\n" +
      `wallet: ${W}\n` +
      "nickname: PowderHound\n" +
      "issued_at: 1764522000\n";
    assert.deepEqual(Buffer.from(got).toString("hex"), Buffer.from(want, "utf8").toString("hex"));
  });
  it("uses the given domain and cluster (localnet test origin)", () => {
    const got = Buffer.from(
      nk.nicknameMessage({
        domain: "127.0.0.1:3000",
        cluster: "localnet",
        wallet: W,
        nickname: "a_b",
        issuedAt: 1,
      }),
    ).toString("utf8");
    assert.equal(
      got,
      `pow.markets nickname v1\ndomain: 127.0.0.1:3000\ncluster: localnet\nwallet: ${W}\nnickname: a_b\nissued_at: 1\n`,
    );
  });
  const shared = new URL("services/web/test/fixtures/nickname-v1.json", REPO);
  it("byte-identical to the shared golden vectors (services/web/test/fixtures/nickname-v1.json)", () => {
    assert.ok(existsSync(shared), "shared vector file missing");
    const { vectors } = JSON.parse(readFileSync(shared, "utf8")) as {
      vectors: {
        domain: string;
        cluster: string;
        wallet: string;
        nickname: string;
        issuedAt: number;
        message_utf8: string;
        message_hex: string;
      }[];
    };
    assert.ok(vectors.length >= 1);
    for (const v of vectors) {
      const got = Buffer.from(
        nk.nicknameMessage({
          domain: v.domain,
          cluster: v.cluster,
          wallet: v.wallet,
          nickname: v.nickname,
          issuedAt: v.issuedAt,
        }),
      );
      assert.equal(got.toString("hex"), v.message_hex, v.nickname);
      assert.equal(got.toString("utf8"), v.message_utf8, v.nickname);
    }
  });
});

describe("NICKNAME_RE", () => {
  const ok = ["abc", "PowderHound", "P0wder_Hound", "___", "a".repeat(20), "A1_"];
  const bad = [
    "ab",
    "a".repeat(21),
    "a b",
    "ab-c",
    "Pоwder",
    "émile",
    "abc\n",
    "\nabc",
    "abc😀",
    "",
    "ab.c",
    "ＡＢＣ",
  ];
  it("accepts", () => {
    for (const s of ok) assert.ok(nk.NICKNAME_RE.test(s), s);
  });
  it("refuses (ASCII only, 3–20, no spaces/look-alikes/emoji/newlines)", () => {
    for (const s of bad) assert.ok(!nk.NICKNAME_RE.test(s), JSON.stringify(s));
  });
  it("is stateless (no g/y flag: repeated .test calls agree)", () => {
    assert.ok(nk.NICKNAME_RE.test("PowderHound") && nk.NICKNAME_RE.test("PowderHound"));
    assert.ok(!/[gy]/.test(nk.NICKNAME_RE.flags));
  });
});
