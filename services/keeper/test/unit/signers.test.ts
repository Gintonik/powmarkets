// docs/services.md §2.5: ReportSigner { publicKey; sign(report /*175*/) → 64-byte signature };
// LocalKeypairSigner from KEEPER_ORACLE_KEYPAIRS (comma-separated paths, key-file rules of §1.2);
// signer selection: keys in Config.oracle_signers[0..count], in Config order, distinct, exactly
// Config.threshold; fewer → null (no transaction, keeper_error alert).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { LocalKeypairSigner, loadLocalSigners, selectSigners } from "../../src/signers.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeKeypair } from "../../../common/test/helpers/keys.ts";
import { verifyDetached } from "../../../common/test/helpers/program.ts";

const dir = makeTmpDir("signers");
const report = new Uint8Array(175).fill(9);

function cfg(signers: PublicKey[], threshold: number) {
  const padded = [...signers];
  while (padded.length < 5) padded.push(PublicKey.default);
  return { oracle_signers: padded, oracle_signer_count: signers.length, threshold };
}

describe("LocalKeypairSigner", () => {
  it("signs the 175-byte report with a valid ed25519 signature", async () => {
    const kp = Keypair.generate();
    const s = new LocalKeypairSigner(kp);
    assert.ok(s.publicKey.equals(kp.publicKey));
    const sig = await s.sign(report);
    assert.equal(sig.length, 64);
    assert.ok(verifyDetached(sig, report, kp.publicKey));
  });

  it("refuses to sign anything that is not a 175-byte report", async () => {
    const s = new LocalKeypairSigner(Keypair.generate());
    assert.equal((await s.sign(report)).length, 64); // control
    await assert.rejects(s.sign(new Uint8Array(174)));
    await assert.rejects(s.sign(new Uint8Array(32)));
  });

  it("loadLocalSigners reads comma-separated key paths", () => {
    const a = writeKeypair(dir, "o1");
    const b = writeKeypair(dir, "o2");
    const list = loadLocalSigners(`${a.path},${b.path}`);
    assert.deepEqual(
      list.map((x) => x.publicKey.toBase58()),
      [a.keypair.publicKey.toBase58(), b.keypair.publicKey.toBase58()],
    );
  });

  it("loadLocalSigners applies the key-file rules (group-readable → refuse)", () => {
    const a = writeKeypair(dir, "o3", Keypair.generate(), 0o644);
    assert.throws(
      () => loadLocalSigners(a.path),
      (e: unknown) => e instanceof RefusalError && e.code === "key",
    );
  });

  it("loadLocalSigners refuses a missing file in the list", () => {
    const a = writeKeypair(dir, "o4");
    assert.throws(
      () => loadLocalSigners(`${a.path},${dir}/nope.json`),
      (e: unknown) => e instanceof RefusalError && e.code === "key",
    );
  });
});

describe("selectSigners", () => {
  const ks = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const signer = (k: Keypair) => new LocalKeypairSigner(k);
  const config = cfg(
    ks.map((k) => k.publicKey),
    2,
  );

  it("returns exactly `threshold` signers in Config order, whatever the available order", () => {
    const out = selectSigners(config, [signer(ks[2]!), signer(ks[1]!), signer(ks[0]!)]);
    assert.ok(out);
    assert.deepEqual(
      out.map((s) => s.publicKey.toBase58()),
      [ks[0]!.publicKey.toBase58(), ks[1]!.publicKey.toBase58()],
    );
  });

  it("skips available signers that are not configured", () => {
    const stranger = Keypair.generate();
    const out = selectSigners(config, [signer(stranger), signer(ks[2]!), signer(ks[1]!)]);
    assert.ok(out);
    assert.deepEqual(
      out.map((s) => s.publicKey.toBase58()),
      [ks[1]!.publicKey.toBase58(), ks[2]!.publicKey.toBase58()],
    );
  });

  it("counts a duplicated key once → fewer than threshold → null", () => {
    assert.equal(selectSigners(config, [signer(ks[0]!), signer(ks[0]!)]), null);
  });

  it("fewer than threshold available → null", () => {
    assert.equal(selectSigners(config, [signer(ks[1]!)]), null);
    assert.equal(selectSigners(config, []), null);
  });

  it("only oracle_signers[0..count] count (entries past count are ignored)", () => {
    const c = cfg([ks[0]!.publicKey], 1);
    c.oracle_signers[1] = ks[1]!.publicKey; // stale entry beyond count
    const out = selectSigners({ ...c, threshold: 1 }, [signer(ks[1]!)]);
    assert.equal(out, null);
  });

  it("threshold 3 of 3 needs all three", () => {
    const c3 = cfg(
      ks.map((k) => k.publicKey),
      3,
    );
    assert.equal(selectSigners(c3, [signer(ks[0]!), signer(ks[1]!)]), null);
    assert.equal(selectSigners(c3, ks.map(signer))?.length, 3);
  });
});
