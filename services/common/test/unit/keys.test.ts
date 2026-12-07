// docs/services.md §1.2: refuse to start (exit 2) if a key file is missing, unreadable or
// group/world-readable. Key files are solana-keygen JSON (64 numbers).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { loadKeypairFile, ownershipOk } from "../../src/keys.ts";
import { RefusalError } from "../../src/refusal.ts";
import { makeTmpDir } from "../helpers/tmp.ts";
import { writeKeypair } from "../helpers/keys.ts";

const dir = makeTmpDir("keys");

function refusedKey(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
    assert.equal(e.code, "key");
    assert.equal(e.exitCode, 2);
    return true;
  });
}

describe("loadKeypairFile", () => {
  for (const mode of [0o600, 0o400]) {
    it(`loads a key with mode ${mode.toString(8)}`, () => {
      const kf = writeKeypair(dir, `ok-${mode.toString(8)}`, Keypair.generate(), mode);
      const kp = loadKeypairFile(kf.path);
      assert.ok(kp.publicKey.equals(kf.keypair.publicKey));
    });
  }

  for (const mode of [0o640, 0o604, 0o660, 0o644, 0o666, 0o610, 0o601]) {
    it(`refuses a group/world-readable or -accessible key (mode ${mode.toString(8)})`, () => {
      const kf = writeKeypair(dir, `bad-${mode.toString(8)}`, Keypair.generate(), mode);
      refusedKey(() => loadKeypairFile(kf.path));
    });
  }

  it("refuses a missing key file", () => {
    refusedKey(() => loadKeypairFile(join(dir, "missing.json")));
  });

  it("refuses an unreadable key file", { skip: process.getuid?.() === 0 }, () => {
    const kf = writeKeypair(dir, "unreadable", Keypair.generate(), 0o600);
    chmodSync(kf.path, 0o000);
    refusedKey(() => loadKeypairFile(kf.path));
  });

  it("refuses a malformed key file", () => {
    const p = join(dir, "malformed.json");
    writeFileSync(p, "[1,2,3]", { mode: 0o600 });
    chmodSync(p, 0o600);
    refusedKey(() => loadKeypairFile(p));
  });

  it("refuses a key file whose public half does not match its secret", () => {
    const a = Keypair.generate();
    const b = Keypair.generate();
    const bytes = Uint8Array.from([...a.secretKey.slice(0, 32), ...b.publicKey.toBytes()]);
    const p = join(dir, "mismatch.json");
    writeFileSync(p, JSON.stringify(Array.from(bytes)), { mode: 0o600 });
    chmodSync(p, 0o600);
    refusedKey(() => loadKeypairFile(p));
  });

  it("error messages never contain the secret key bytes", () => {
    const kf = writeKeypair(dir, "secret-check", Keypair.generate(), 0o644);
    try {
      loadKeypairFile(kf.path);
      assert.fail("should refuse");
    } catch (e) {
      assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
      const text = `${e.message} ${e.stack ?? ""}`;
      assert.ok(!text.includes(JSON.stringify(Array.from(kf.keypair.secretKey))));
      assert.ok(!text.includes(Array.from(kf.keypair.secretKey).slice(0, 8).join(",")));
    }
  });
});

describe("ownershipOk (systemd system credentials)", () => {
  it("accepts a key owned by the service user anywhere", () => {
    assert.equal(ownershipOk(1000, 0o600, false, 1000), true);
  });
  // F18 (review 3): the duplicate 0440 assertion is merged here and the misleading "service group"
  // name is gone (systemd grants read with an ACL, not a group).
  it("accepts root:root 0440 inside the credentials dir (systemd grants read via ACL)", () => {
    assert.equal(ownershipOk(0, 0o440, true, 61234), true);
  });
  it("F17: refuses a root-owned 0400 credential inside the credentials dir (root branch is 0440 only)", () => {
    assert.equal(ownershipOk(0, 0o400, true, 61234), false);
  });
  it("F17: refuses a root-owned 0600 key inside the credentials dir", () => {
    assert.equal(ownershipOk(0, 0o600, true, 61234), false);
  });
  it("refuses a root-owned key outside the credentials dir", () => {
    assert.equal(ownershipOk(0, 0o440, false, 61234), false);
    assert.equal(ownershipOk(0, 0o400, false, 61234), false);
  });
  it("refuses a root-owned credential with a looser mode", () => {
    assert.equal(ownershipOk(0, 0o640, true, 61234), false);
    assert.equal(ownershipOk(0, 0o444, true, 61234), false);
  });
  it("refuses a key owned by another non-root user", () => {
    assert.equal(ownershipOk(1001, 0o440, true, 61234), false);
  });
});
