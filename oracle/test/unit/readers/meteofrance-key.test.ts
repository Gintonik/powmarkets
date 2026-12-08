// docs/oracle.md §20.22 "How processes get it": the process reads $CREDENTIALS_DIRECTORY/meteofrance-apikey once at
// start: an `eyJ` JWT of 100-4096 characters (strict allowlist; a trailing newline is stripped); anything else → the network is
// disabled in that process (meteofrance_key_invalid); no credential → meteofrance_key_missing (no request). The value
// is never printed: a failure result names the reason, never the bytes it read. THROWAWAY values only.
// ASSUMED INTERFACE (see test/helpers/meteofrance-obs.ts): a reader taking the process env, returning the key (string
// or {key}) or a failure that names "missing" / "invalid" (e.g. {error: "meteofrance_key_missing"}); it does not
// throw for a missing or invalid credential (the process keeps running with the network disabled).
// Not decided by the spec and so NOT tested: how a credential that is a directory or a symlink is classed.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MF_CRED_NAME,
  holdsKey,
  mfKeyReader,
  throwawayKey,
} from "../../helpers/meteofrance-obs.ts";
import { KEY_ACCEPTED, KEY_REFUSED, syntheticJwt } from "../../helpers/mf-key-table.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

function credDir(content: string | Buffer | null): string {
  const d = makeTmpDir("mf-cred");
  if (content !== null) {
    const p = join(d, MF_CRED_NAME);
    writeFileSync(p, content);
    chmodSync(p, 0o400);
  }
  return d;
}
async function readWith(content: string | Buffer | null) {
  const f = await mfKeyReader();
  return f({ CREDENTIALS_DIRECTORY: credDir(content) });
}
async function accepted(content: string | Buffer, want: string): Promise<void> {
  const r = await readWith(content);
  assert.ok(r.ok, `refused: ${r.ok ? "" : r.why}`);
  assert.equal(r.key, want);
}
async function invalid(content: string | Buffer): Promise<void> {
  const r = await readWith(content);
  assert.ok(!r.ok, "accepted an invalid credential");
  assert.match(r.why, /invalid/i, r.why);
  const text = Buffer.isBuffer(content) ? content.toString("latin1") : content;
  if (text.trim().length >= 8)
    assert.ok(!r.raw.includes(text.trim()), "the failure result holds the bytes it read");
}

describe("§20.22 the key file: a strict allowlist (an eyJ JWT of 100-4096 characters, = padding allowed per part)", () => {
  for (const c of KEY_ACCEPTED)
    it(`accepted: ${c.label}`, async () => {
      await accepted(c.value, c.value);
      await accepted(`${c.value}\n`, c.value);
    });
  it("a throwaway key of the tests is read as is", async () => {
    const k = throwawayKey();
    await accepted(k, k);
  });
  it("the NAME=value-looking rows are accepted: first part padded with only letters and digits", async () => {
    const k = syntheticJwt(1530, ["==", "=", ""]);
    assert.match(k, /^eyJ[A-Za-z0-9]+==\.[A-Za-z0-9_-]+=\.[A-Za-z0-9_-]+$/);
    await accepted(k, k);
  });
  it("a real-shaped key: 1530 characters, 2 dots, eyJ first, exactly 4 = signs", async () => {
    const k = syntheticJwt(1530, ["==", "=", "="]);
    assert.equal(k.length, 1530);
    assert.equal(k.split(".").length, 3);
    assert.equal(k.split("=").length - 1, 4);
    await accepted(k, k);
  });
});

describe("§20.22 anything else is invalid (the network is disabled in that process)", () => {
  for (const c of KEY_REFUSED)
    it(`${c.label}: invalid`, async () => {
      await invalid(c.value);
      await invalid(`${c.value}\n`);
    });
  for (const [label, content] of [
    ["empty", ""],
    ["only a newline", "\n"],
    ["15 characters", "A".repeat(15)],
    ["8192 characters", "C".repeat(8192)],
    ["two trailing newlines", `${throwawayKey()}\n\n`],
    ["a newline inside", `${throwawayKey()}\n${throwawayKey()}`],
    ["CR LF at the end", `${throwawayKey()}\r\n`],
    ["a NUL byte", `${throwawayKey()}\u0000`],
    ["DEL (0x7F)", `${throwawayKey()}\u007f`],
    ["a non-ASCII letter (é)", `${throwawayKey()}é`],
    ["a trailing space", `${throwawayKey()} `],
    ["a tab", `${throwawayKey()}\t`],
    ["a UTF-8 BOM before the key", `\ufeff${throwawayKey()}`],
  ] as const)
    it(`${label}: invalid`, async () => {
      await invalid(content);
    });
  it("invalid bytes (0xFF 0xFE ...): invalid", async () => {
    await invalid(Buffer.from([0xff, 0xfe, ...Buffer.from(throwawayKey())]));
  });
});

describe("§20.22 no credential → missing (no request is ever sent; see fetch-meteofrance-obs.test.ts)", () => {
  it("CREDENTIALS_DIRECTORY unset: missing", async () => {
    const f = await mfKeyReader();
    const r = f({});
    assert.ok(!r.ok);
    assert.match(r.why, /missing/i, r.why);
  });
  it("CREDENTIALS_DIRECTORY set, no meteofrance-apikey in it: missing", async () => {
    const r = await readWith(null);
    assert.ok(!r.ok);
    assert.match(r.why, /missing/i, r.why);
  });
  it("another credential name only (oracle-ipc-token-a): missing", async () => {
    const d = makeTmpDir("mf-cred-other");
    writeFileSync(join(d, "oracle-ipc-token-a"), "ab".repeat(32));
    const r = (await mfKeyReader())({ CREDENTIALS_DIRECTORY: d });
    assert.ok(!r.ok);
    assert.match(r.why, /missing/i, r.why);
  });
  it("the key is read from $CREDENTIALS_DIRECTORY only: a file of that name in the cwd or HOME is ignored", async () => {
    const home = makeTmpDir("mf-home");
    writeFileSync(join(home, MF_CRED_NAME), throwawayKey());
    mkdirSync(join(home, "credstore"), { recursive: true });
    writeFileSync(join(home, "credstore", MF_CRED_NAME), throwawayKey());
    const r = (await mfKeyReader())({ HOME: home, PWD: home });
    assert.equal(r.ok, false);
  });
  it("never from an environment variable (METEOFRANCE_APIKEY / APIKEY set, no credential): missing", async () => {
    const k = throwawayKey();
    const r = (await mfKeyReader())({ METEOFRANCE_APIKEY: k, APIKEY: k, METEOFRANCE_KEY: k });
    assert.ok(!r.ok);
    assert.ok(!holdsKey(r.raw, k));
  });
});
