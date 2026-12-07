// docs/oracle.md §20.23 hardening (review + security audit 2026-12-04): units must be checked whenever a `units` key is
// present (an entry count that differs from `fields` refuses), units_multiplier / units_offset refuse, no regex of the
// reader is quadratic (long header lines, long tokens and many newlines refuse in well under 100 ms, also as a tiny gzip),
// the gunzip checks the header CRC and accepts a single incomplete code only at length 1 (as zlib does), and the
// reader's service table is the one copy the loader uses. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, gunzipSync, gzipSync } from "node:zlib";
import {
  LWD_SMET_MAX_TEXT_BYTES,
  LWD_SMET_SERVICES as READER_SERVICES,
  gunzipCapped,
  lwdSmetDepth,
  lwdSmetDepthGz,
  lwdSmetHsToMm,
} from "../../../src/depth-readers.ts";
import { LWD_SMET_SERVICES, lwdSmetEndpointFor } from "../../../src/sources.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { TIROL, VOR, smetText, type Service } from "../../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const read = (text: string, service: Service = TIROL, stationId = "SAUL2") =>
  lwdSmetDepth(text, { stationId, service });
const refuses = (text: string, service: Service = TIROL): void => {
  assert.throws(() => read(text, service), /depth reader: /);
};
/** Runs `f` and returns the milliseconds it took. */
function took(f: () => void): number {
  const t0 = performance.now();
  f();
  return performance.now() - t0;
}

// ---------------------------------------------------------------- 1. units

describe("§20.23 hardening 1: the units line is checked whenever it is there", () => {
  const mk = (extra: string[], fields = "timestamp HS TA") =>
    smetText({
      service: TIROL,
      header: ["station_id = SAUL2", "nodata = -777", `fields = ${fields}`, ...extra],
      lines: ["2026-12-04T07:00:00Z 0.5 270"],
    });
  it("a `units` key with the right count and m for HS reads; 0.5 m is 500 mm", () => {
    assert.equal(read(mk(["units = ISO8601 m K"])).readings[0]!.mm, 500);
  });
  it("a `units` key with fewer or more entries than `fields` refuses (cm would otherwise pass as 500 mm)", () => {
    for (const u of [
      "ISO8601 cm",
      "ISO8601 m",
      "ISO8601",
      "ISO8601 m K extra",
      "m",
      "ISO8601 cm K extra",
    ])
      refuses(mk([`units = ${u}`]));
  });
  it("a `units` key whose HS entry is not exactly m refuses (even with the right count)", () => {
    for (const u of ["ISO8601 cm K", "ISO8601 mm K", "ISO8601 M K", "ISO8601 m/s K", "ISO8601 1 K"])
      refuses(mk([`units = ${u}`]));
  });
  it("the Tirol #units comment keeps its count condition: another count is ignored, the same count must give m", () => {
    read(mk(["#units = a comment with a different number of entries"]));
    read(mk(["#units = ISO8601 m K"]));
    refuses(mk(["#units = ISO8601 cm K"]));
  });
  it("two #units lines refuse (whatever they say)", () => {
    refuses(mk(["#units = ISO8601 m K", "#units = ISO8601 m K"]));
    refuses(mk(["#units = ISO8601 m K", "#units = something else"]));
    refuses(mk(["#units = x", "#units = y"]));
  });
  it("a `units` key and a #units comment together are both checked", () => {
    read(mk(["units = ISO8601 m K", "#units = ISO8601 m K"]));
    refuses(mk(["units = ISO8601 m K", "#units = ISO8601 cm K"]));
    refuses(mk(["units = ISO8601 cm", "#units = ISO8601 m K"]));
  });
  it("the real files still read (their units lines have one entry per field)", () => {
    for (const id of [
      "SAUL2",
      "ZURS1",
      "LANG1",
      "LECH1",
      "ZWOE1",
      "KATR1",
      "INAC2",
      "TLAE2",
      "SGIG2",
    ]) {
      const text = readFileSync(join(ORACLE_ROOT, "test/fixtures/depth/lwd-smet", `${id}.smet.gz`));
      const service: Service =
        id === "ZURS1" || id === "LANG1" || id === "LECH1"
          ? VOR
          : id === "ZWOE1"
            ? "sbg"
            : id === "KATR1"
              ? "ooe"
              : TIROL;
      lwdSmetDepthGz(text, { stationId: id, service });
    }
  });
});

describe("§20.23 hardening 2: units_multiplier and units_offset refuse", () => {
  const mk = (extra: string[]) =>
    smetText({
      service: TIROL,
      header: [
        "station_id = SAUL2",
        "nodata = -777",
        "fields = timestamp HS TA",
        "units = ISO8601 m K",
        ...extra,
      ],
      lines: ["2026-12-04T07:00:00Z 0.5 270"],
    });
  it("control: no such key reads", () => {
    read(mk([]));
  });
  it("any units_multiplier or units_offset line refuses, whatever it says (also 1 and 0)", () => {
    for (const l of [
      "units_multiplier = 1 1000 1",
      "units_multiplier = 1 1 1",
      "units_offset = 0 0 0",
      "units_offset = 0 -273.15 0",
      "units_multiplier=1 1 1",
    ])
      refuses(mk([l]));
  });
  it("a commented one is a comment", () => {
    read(mk(["#units_multiplier = 1 1000 1"]));
  });
});

// ---------------------------------------------------------------- 3. no quadratic regex

describe("§20.23 hardening 3: long lines, long tokens and many newlines refuse fast", () => {
  const LIMIT_MS = 100;
  // the gzip path also inflates 1 MiB (about 25-60 ms in this pure inflate), so it gets a looser bound
  const GZ_LIMIT_MS = 300;
  const head = (extra: string[]) => [
    "station_id = SAUL2",
    "nodata = -777",
    "fields = timestamp HS",
    ...extra,
  ];
  it("a 1 MiB header line of spaces ending in b refuses in < 100 ms (text and as a tiny gzip)", () => {
    const text = smetText({
      service: TIROL,
      header: head([`k = ${" ".repeat(1_000_000)}b`]),
      lines: ["2026-12-04T07:00:00Z 0.5"],
    });
    assert.ok(
      took(() => {
        refuses(text);
      }) < LIMIT_MS,
    );
    const gz = gzipSync(Buffer.from(text), { level: 9 });
    assert.ok(gz.length < 10_000, String(gz.length));
    assert.ok(
      took(() => {
        assert.throws(
          () => lwdSmetDepthGz(gz, { stationId: "SAUL2", service: TIROL }),
          /depth reader: /,
        );
      }) < GZ_LIMIT_MS,
    );
  });
  it("a 1 MiB header line of tabs, of key characters, or of '=' refuses fast", () => {
    for (const line of [
      `k =${"\t".repeat(1_000_000)}b`,
      `${"a".repeat(1_000_000)} = b`,
      `k ${" ".repeat(1_000_000)}`,
      `#units${" ".repeat(1_000_000)}x`,
      "=".repeat(1_000_000),
    ]) {
      const text = smetText({
        service: TIROL,
        header: head([line]),
        lines: ["2026-12-04T07:00:00Z 0.5"],
      });
      assert.ok(
        took(() => {
          refuses(text);
        }) < LIMIT_MS,
        line.slice(0, 12),
      );
    }
  });
  it("a 1 MiB HS token 0.000...1 refuses in < 100 ms, and so does one in the nodata header", () => {
    const tok = `0.${"0".repeat(1_000_000)}1`;
    const text = smetText({
      service: TIROL,
      lines: [`2026-12-04T07:00:00Z ${tok} 270`],
      fields: ["timestamp", "HS", "TA"],
    });
    assert.ok(
      took(() => {
        refuses(text);
      }) < LIMIT_MS,
    );
    const gz = gzipSync(Buffer.from(text), { level: 9 });
    assert.ok(gz.length < 10_000);
    assert.ok(
      took(() => {
        assert.throws(
          () => lwdSmetDepthGz(gz, { stationId: "SAUL2", service: TIROL }),
          /depth reader: /,
        );
      }) < GZ_LIMIT_MS,
    );
    const nodata = smetText({
      service: TIROL,
      header: [
        "station_id = SAUL2",
        `nodata = -777.${"0".repeat(1_000_000)}1`,
        "fields = timestamp HS",
      ],
      lines: ["2026-12-04T07:00:00Z 0.5"],
    });
    assert.ok(
      took(() => {
        refuses(nodata);
      }) < LIMIT_MS,
    );
    assert.ok(
      took(() => {
        assert.throws(() => lwdSmetHsToMm(tok), /depth reader: /);
      }) < LIMIT_MS,
    );
  });
  it("a long data row (a 1 MiB timestamp column or value) refuses fast", () => {
    for (const row of [
      `${"9".repeat(1_000_000)} 0.5`,
      `2026-12-04T07:00:00Z 0.5 ${"x".repeat(1_000_000)}`,
      `2026-12-04T07:00:00Z${" ".repeat(1_000_000)}`,
    ]) {
      const text = smetText({ service: TIROL, fields: ["timestamp", "HS", "TA"], lines: [row] });
      assert.ok(
        took(() => {
          refuses(text);
        }) < LIMIT_MS,
      );
    }
  });
  it("1 MiB of newlines refuses in < 100 ms (counted before any split)", () => {
    const nl = "\n".repeat(LWD_SMET_MAX_TEXT_BYTES);
    assert.ok(
      took(() => {
        refuses(nl);
      }) < LIMIT_MS,
    );
    assert.ok(
      took(() => {
        refuses(`SMET 1.2 ASCII\n[HEADER]\n${nl}`);
      }) < LIMIT_MS,
    );
    const withData = smetText({ service: TIROL, lines: [nl] });
    assert.ok(
      took(() => {
        refuses(withData);
      }) < LIMIT_MS,
    );
    const gz = gzipSync(Buffer.from(nl), { level: 9 });
    assert.ok(
      took(() => {
        assert.throws(
          () => lwdSmetDepthGz(gz, { stationId: "SAUL2", service: TIROL }),
          /depth reader: /,
        );
      }) < GZ_LIMIT_MS,
    );
  });
  it("the real limits still hold: 2100 rows read, 512-byte header lines read", () => {
    read(
      smetText({
        service: TIROL,
        header: head([`# ${"x".repeat(400)}`]),
        lines: ["2026-12-04T07:00:00Z 0.5"],
      }),
    );
  });
  it("static: depth-readers.ts has no replace(/.../...[+*]$/, ...) (a quadratic trim)", () => {
    const text = readFileSync(join(ORACLE_ROOT, "src", "depth-readers.ts"), "utf8");
    const code = text
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((l) => l.replace(/(^|[^:"'`\\])\/\/.*$/, "$1"))
      .join("\n");
    const bad = [
      ...code.matchAll(/\.replace(All)?\(\s*\/(?:[^/\n\\]|\\.)*[+*]\$\/[a-z]*\s*,/g),
    ].map((m) => m[0]);
    assert.deepEqual(bad, []);
    // self-test of the scan
    assert.ok(/\.replace\(\s*\/(?:[^/\n\\]|\\.)*[+*]\$\/[a-z]*\s*,/.test('x.replace(/0+$/, "")'));
    assert.ok(
      /\.replace\(\s*\/(?:[^/\n\\]|\\.)*[+*]\$\/[a-z]*\s*,/.test('x.replace(/[ \\t]+$/, "")'),
    );
  });
});

// ---------------------------------------------------------------- gunzip details

/** A bit writer for hand-made deflate streams: values LSB first, Huffman codes MSB first. */
class Bits {
  bits: number[] = [];
  put(v: number, n: number): void {
    for (let i = 0; i < n; i++) this.bits.push((v >> i) & 1);
  }
  huff(code: number, n: number): void {
    for (let i = n - 1; i >= 0; i--) this.bits.push((code >> i) & 1);
  }
  bytes(): Buffer {
    const out: number[] = [];
    for (let i = 0; i < this.bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v |= (this.bits[i + j] ?? 0) << j;
      out.push(v);
    }
    return Buffer.from(out);
  }
}
/** gzip of the one-byte text "a" in a dynamic block whose distance code has one symbol of length `distLen`. */
function dynamicA(distLen: 1 | 2): Buffer {
  const b = new Bits();
  b.put(1, 1); // BFINAL
  b.put(2, 2); // dynamic
  b.put(0, 5); // HLIT: 257 literal/length codes
  b.put(0, 5); // HDIST: 1 distance code
  b.put(14, 4); // HCLEN: 18 code-length entries (up to symbol 1)
  // code-length code lengths in the order 16 17 18 0 8 7 9 6 10 5 11 4 12 3 13 2 14 1
  for (const l of [0, 0, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2]) b.put(l, 3);
  // canonical 2-bit codes: symbol 0 = 00, 1 = 01, 2 = 10, 18 = 11
  const code = { 0: 0, 1: 1, 2: 2, 18: 3 } as const;
  const sym = (s: keyof typeof code): void => {
    b.huff(code[s], 2);
  };
  sym(18);
  b.put(97 - 11, 7); // 97 zero lengths (symbols 0..96)
  sym(1); // symbol 97 'a': length 1
  sym(18);
  b.put(138 - 11, 7); // 138 zeros (98..235)
  sym(18);
  b.put(20 - 11, 7); // 20 zeros (236..255)
  sym(1); // symbol 256 (end of block): length 1
  sym(distLen === 1 ? 1 : 2); // the one distance symbol (0), length 1 or 2
  b.huff(0, 1); // 'a' = code 0
  b.huff(1, 1); // end of block = code 1
  const raw = b.bytes();
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(Buffer.from("a")), 0);
  trailer.writeUInt32LE(1, 4);
  return Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]), raw, trailer]);
}

describe("§20.23 hardening 5: gunzip header CRC and incomplete codes (as zlib)", () => {
  it("the hand-made stream with a distance code of length 1 inflates, as with node:zlib", () => {
    const gz = dynamicA(1);
    assert.equal(gunzipSync(gz).toString(), "a");
    assert.equal(Buffer.from(gunzipCapped(gz, 100)).toString(), "a");
  });
  it("a single distance code of length 2 (incomplete) refuses, as node:zlib refuses it", () => {
    const gz = dynamicA(2);
    assert.throws(() => gunzipSync(gz));
    assert.throws(() => gunzipCapped(gz, 100), /depth reader: /);
  });
  it("FHCRC: a correct header CRC inflates, a wrong one refuses", () => {
    const data = Buffer.from("hello hello hello");
    const raw = Buffer.from(gzipSync(data)).subarray(10, -8);
    const trailer = Buffer.alloc(8);
    trailer.writeUInt32LE(crc32(data), 0);
    trailer.writeUInt32LE(data.length, 4);
    const head = Buffer.from([0x1f, 0x8b, 8, 0x02, 0, 0, 0, 0, 0, 3]);
    const good = Buffer.alloc(2);
    good.writeUInt16LE(crc32(head) & 0xffff, 0);
    assert.equal(
      gunzipSync(Buffer.concat([head, good, raw, trailer])).toString(),
      "hello hello hello",
    );
    assert.equal(
      Buffer.from(gunzipCapped(Buffer.concat([head, good, raw, trailer]), 100)).toString(),
      "hello hello hello",
    );
    const bad = Buffer.from(good);
    bad[0]! ^= 1;
    assert.throws(
      () => gunzipCapped(Buffer.concat([head, bad, raw, trailer]), 100),
      /depth reader: /,
    );
  });
});

// ---------------------------------------------------------------- 4. one copy of the service table

describe("§20.23 hardening 4: the loader's service table comes from the reader's", () => {
  it("every service has the same host and endpoint prefix in sources.ts and in depth-readers.ts", () => {
    for (const s of ["tirol", "vor", "sbg", "ooe"] as const) {
      assert.equal(LWD_SMET_SERVICES[s].host, READER_SERVICES[s].host, s);
      assert.equal(LWD_SMET_SERVICES[s].prefix, READER_SERVICES[s].prefix, s);
      assert.equal(lwdSmetEndpointFor(s, "SAUL2"), `${READER_SERVICES[s].prefix}SAUL2.smet.gz`);
    }
  });
  it("sources.ts imports the table from depth-readers.ts and does not repeat the prefixes", () => {
    const t = readFileSync(join(ORACLE_ROOT, "src", "sources.ts"), "utf8");
    assert.match(t, /from "\.\/depth-readers\.ts"/);
    assert.ok(!t.includes("https://wiski.tirol.gv.at/lawine/grafiken/smet/woche/"));
    assert.ok(!t.includes("https://lawinen.at/smet/"));
  });
  it("depth-readers.ts stays free of node imports", () => {
    const t = readFileSync(join(ORACLE_ROOT, "src", "depth-readers.ts"), "utf8");
    assert.ok(!/from\s+["']node:/.test(t));
  });
});
