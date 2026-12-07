// docs/oracle.md §20.23 "Decompression (own, size-capped, no node:zlib)": the pure gunzip in depth-readers.ts.
// Checked against node:zlib (an independent implementation) on generated data at every level and strategy, on the
// real files, and against hostile inputs: truncation at every length, flipped CRC / length, trailing bytes, a second
// member, reserved flags, bad block types, a gzip bomb (the output cap stops it while inflating). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { constants, crc32, deflateRawSync, gzipSync } from "node:zlib";
import {
  LWD_SMET_MAX_GZ_BYTES,
  LWD_SMET_MAX_TEXT_BYTES,
  gunzipCapped,
  lwdSmetGunzip,
} from "../../../src/depth-readers.ts";
import { REAL, gzFixture, textFixture } from "../../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

/** Deterministic pseudo-random bytes (xorshift), `alphabet` distinct values. */
function noise(n: number, alphabet: number, seed = 12345): Buffer {
  const b = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = (x >>> 0) % alphabet;
  }
  return b;
}
const text = (n: number): Buffer => {
  const words = ["snow", "depth", "0.795", "2026-12-04T07:00:00Z", "-777", "HS", "\n", " "];
  const out: string[] = [];
  const r = noise(n, words.length, 99);
  for (let i = 0; i < n / 3; i++) out.push(words[r[i]! % words.length]!);
  return Buffer.from(out.join(" ").slice(0, n));
};
const same = (a: Uint8Array, b: Uint8Array): boolean =>
  Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

describe("§20.23 gunzip: equals node:zlib", () => {
  const inputs: [string, Buffer][] = [
    ["empty", Buffer.alloc(0)],
    ["one byte", Buffer.from("x")],
    ["short text", Buffer.from("SMET 1.2 ASCII\n[HEADER]\n")],
    ["text 10 KB", text(10_000)],
    ["text 300 KB", text(300_000)],
    ["zeros 70 KB (long matches, distance 1)", Buffer.alloc(70_000)],
    ["noise 70000 (incompressible, stored blocks)", noise(70_000, 256)],
    ["noise 5000 over 4 symbols", noise(5000, 4)],
    ["noise 200 KB over 40 symbols", noise(200_000, 40)],
  ];
  const levels = [0, 1, 4, 6, 9];
  for (const [name, data] of inputs)
    for (const level of levels)
      it(`${name}, level ${String(level)}`, () => {
        const gz = gzipSync(data, { level });
        assert.ok(same(gunzipCapped(gz, 10_000_000), data));
      });
  for (const [label, strategy] of [
    ["Z_FIXED (fixed Huffman blocks)", constants.Z_FIXED],
    ["Z_HUFFMAN_ONLY", constants.Z_HUFFMAN_ONLY],
    ["Z_RLE", constants.Z_RLE],
    ["Z_FILTERED", constants.Z_FILTERED],
  ] as const)
    it(`strategy ${label}`, () => {
      for (const data of [text(20_000), noise(3000, 7), Buffer.from("abcabcabcabcabcabc")]) {
        const gz = gzipSync(data, { strategy });
        assert.ok(same(gunzipCapped(gz, 10_000_000), data));
      }
    });
  it("a stream cut into many deflate blocks (small chunk size, flush)", () => {
    const data = text(150_000);
    const gz = gzipSync(data, { chunkSize: 64, level: 3, memLevel: 1 });
    assert.ok(same(gunzipCapped(gz, 10_000_000), data));
  });
  it("optional header fields: FEXTRA, FNAME, FCOMMENT and FHCRC are skipped", () => {
    const data = text(5000);
    const raw = deflateRawSync(data);
    const trailer = Buffer.alloc(8);
    trailer.writeUInt32LE(crc32(data), 0);
    trailer.writeUInt32LE(data.length, 4);
    const extra = Buffer.from([0x41, 0x42, 3, 0, 1, 2, 3]); // subfield "AB", length 3
    const head = Buffer.concat([
      Buffer.from([0x1f, 0x8b, 8, 0x02 | 0x04 | 0x08 | 0x10, 1, 2, 3, 4, 0, 3]),
      Buffer.from([extra.length, 0]),
      extra,
      Buffer.from("name.smet\0"),
      Buffer.from("a comment\0"),
    ]);
    const hcrc = Buffer.alloc(2);
    hcrc.writeUInt16LE(crc32(head) & 0xffff, 0);
    const gz = Buffer.concat([head, hcrc, raw, trailer]);
    assert.ok(same(gunzipCapped(gz, 1_000_000), data));
  });
  it("every real file inflates to exactly the node:zlib text", () => {
    for (const r of REAL) {
      const got = Buffer.from(gunzipCapped(gzFixture(r.id), LWD_SMET_MAX_TEXT_BYTES)).toString(
        "utf8",
      );
      assert.equal(got, textFixture(r.id), r.id);
    }
  });
});

describe("§20.23 gunzip: refusals", () => {
  const data = text(20_000);
  const good = gzipSync(data);
  const refuses = (b: Uint8Array, cap = 1_000_000): void => {
    assert.throws(() => gunzipCapped(b, cap), /depth reader: /);
  };
  it("the control inflates", () => {
    assert.ok(same(gunzipCapped(good, 1_000_000), data));
  });
  it("not gzip: wrong magic, empty input, 9 bytes", () => {
    refuses(Buffer.from("PK\x03\x04 not gzip at all, a zip"));
    refuses(Buffer.alloc(0));
    refuses(good.subarray(0, 9));
    const b = Buffer.from(good);
    b[0] = 0x1e;
    refuses(b);
  });
  it("method other than 8, reserved flag bits set", () => {
    const m = Buffer.from(good);
    m[2] = 7;
    refuses(m);
    for (const bit of [0x20, 0x40, 0x80]) {
      const f = Buffer.from(good);
      f[3] = bit;
      refuses(f);
    }
  });
  it("truncated at any length short of the whole file", () => {
    const small = gzipSync(text(3000));
    for (let n = 0; n < small.length; n++) refuses(small.subarray(0, n));
  });
  it("CRC-32 flipped, ISIZE flipped, ISIZE too large", () => {
    const c = Buffer.from(good);
    c[c.length - 8]! ^= 1;
    refuses(c);
    const l = Buffer.from(good);
    l[l.length - 4]! ^= 1;
    refuses(l);
    const l2 = Buffer.from(good);
    l2.writeUInt32LE(data.length + 1, l2.length - 4);
    refuses(l2);
  });
  it("a body byte flipped (data or CRC fails)", () => {
    const small = gzipSync(text(3000));
    for (let i = 10; i < small.length; i += 7) {
      const b = Buffer.from(small);
      b[i]! ^= 0x55;
      try {
        const out = gunzipCapped(b, 1_000_000);
        // a flip can only pass when it changes nothing observable; the CRC makes that impossible
        assert.fail(`byte ${String(i)} flipped but inflated ${String(out.length)} bytes`);
      } catch (e) {
        assert.match(String(e), /depth reader: /);
      }
    }
  });
  it("trailing bytes after the member, and a second member, are refused", () => {
    refuses(Buffer.concat([good, Buffer.from([0])]));
    refuses(Buffer.concat([good, good]));
    refuses(Buffer.concat([good, Buffer.alloc(8)]));
  });
  it("an invalid block type (3), a stored block with LEN != ~NLEN", () => {
    // BFINAL=1, BTYPE=3 in the first deflate byte
    const head = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
    refuses(Buffer.concat([head, Buffer.from([0x07]), Buffer.alloc(8)]));
    const stored = Buffer.concat([
      head,
      Buffer.from([0x01, 0x05, 0x00, 0x05, 0x00]), // LEN 5, NLEN 5 (should be 0xfffa)
      Buffer.from("hello"),
      Buffer.alloc(8),
    ]);
    refuses(stored);
  });
  it("a match distance before the start of the output is refused", () => {
    // fixed-Huffman block: literal 'a' (0x61), then length 3 distance 5 (> 1 byte of output)
    const bits: number[] = [];
    const put = (v: number, n: number): void => {
      for (let i = 0; i < n; i++) bits.push((v >> i) & 1);
    };
    const huff = (code: number, n: number): void => {
      for (let i = n - 1; i >= 0; i--) bits.push((code >> i) & 1); // Huffman codes are packed MSB first
    };
    put(1, 1); // BFINAL
    put(1, 2); // BTYPE fixed
    huff(0x30 + 0x61, 8); // literal 0x61
    huff(257 - 256, 7); // length code 257 = length 3
    huff(4, 5); // distance code 4 = base 5, 1 extra bit
    put(0, 1);
    huff(0, 7); // end of block
    while (bits.length % 8 !== 0) bits.push(0);
    const bytes: number[] = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v |= bits[i + j]! << j;
      bytes.push(v);
    }
    const trailer = Buffer.alloc(8);
    refuses(
      Buffer.concat([
        Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]),
        Buffer.from(bytes),
        trailer,
      ]),
    );
  });
  it("an over-subscribed dynamic code is refused (garbage dynamic header)", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const junk = noise(200, 256, seed);
      junk[0] = (junk[0]! & 0xf8) | 0x05; // BFINAL=1, BTYPE=2 (dynamic)
      const b = Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]), junk]);
      assert.throws(() => gunzipCapped(b, 1_000_000), /depth reader: /, String(seed));
    }
  });
});

describe("§20.23 gunzip: the output cap (gzip bomb)", () => {
  it("a 200 MB zero stream (about 200 KB gzipped) stops at the cap, quickly", () => {
    const bomb = gzipSync(Buffer.alloc(200_000_000), { level: 9 });
    assert.ok(bomb.length < LWD_SMET_MAX_GZ_BYTES, `bomb is ${String(bomb.length)} bytes`);
    const t0 = Date.now();
    assert.throws(
      () => gunzipCapped(bomb, LWD_SMET_MAX_TEXT_BYTES),
      /depth reader: .*(cap|larger|exceed)/i,
    );
    assert.ok(Date.now() - t0 < 2000, `took ${String(Date.now() - t0)} ms`);
  });
  it("exactly at the cap passes, one byte over refuses", () => {
    const at = gzipSync(Buffer.alloc(5000));
    assert.equal(gunzipCapped(at, 5000).length, 5000);
    assert.throws(() => gunzipCapped(at, 4999), /depth reader: /);
  });
  it("the cap is 1 MiB and the compressed limit 256 KiB", () => {
    assert.equal(LWD_SMET_MAX_TEXT_BYTES, 1_048_576);
    assert.equal(LWD_SMET_MAX_GZ_BYTES, 262_144);
  });
  it("lwdSmetGunzip refuses a compressed body over 256 KiB without reading it", () => {
    const big = noise(LWD_SMET_MAX_GZ_BYTES + 1, 256);
    assert.throws(() => lwdSmetGunzip(big), /depth reader: .*256 KiB/);
  });
  it("lwdSmetGunzip refuses text that is not UTF-8 and a leading BOM is kept (not stripped)", () => {
    assert.throws(() => lwdSmetGunzip(gzipSync(Buffer.from([0x53, 0xff, 0xfe]))), /depth reader: /);
    const bom = lwdSmetGunzip(gzipSync(Buffer.from("﻿SMET 1.2 ASCII\n", "utf8")));
    assert.equal(bom.charCodeAt(0), 0xfeff);
  });
});
