// docs/oracle.md §13.3 (v0.9, D34), §15 O18, §16: oracle/src/display.ts loads the display-only
// data in oracle/display.yaml, strictly. Signers never import it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { loadDisplay } from "../../src/display.ts";
import { FIXTURES, ORACLE_SRC } from "../helpers/paths.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const SAMPLE = join(FIXTURES, "display", "display.yaml");
const REGIONS: ReadonlySet<string> = new Set(["Alps", "Rockies", "Japan"]);
const ID = 4711;
const SOURCES: ReadonlySet<number> = new Set([7, 12, ID]);
const opts = { sources: SOURCES, regions: REGIONS };

const dir = makeTmpDir("display");
let n = 0;
function file(text: string): string {
  const p = join(dir, `d${n++}.yaml`);
  writeFileSync(p, text);
  return p;
}

/** A YAML double-quoted scalar with every non-printable-ASCII character escaped. */
function q(s: string): string {
  return JSON.stringify(s).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
type Value = string | number | null;
function entry(over: Record<string, Value | undefined> = {}): Record<string, Value> {
  const e: Record<string, Value | undefined> = {
    name: "Example station",
    url: "https://example.org/snow",
    field_label: "New snow 24h",
    place: "Example village",
    region: "Alps",
    lat: 46.02,
    lon: 7.75,
    elevation_m: 1638,
    units_hint: "metric",
    ...over,
  };
  const out: Record<string, Value> = {};
  for (const [k, v] of Object.entries(e)) if (v !== undefined) out[k] = v;
  return out;
}
function entryYaml(e: Record<string, Value>, indent = "    "): string {
  return Object.entries(e)
    .map(
      ([k, v]) =>
        `${indent}${k}: ${typeof v === "string" ? q(v) : v === null ? "null" : String(v)}`,
    )
    .join("\n");
}
/** A whole display.yaml with the given entries (raw YAML keys). */
function doc(entries: [string, Record<string, Value>][], head = "version: 1\n"): string {
  return `${head}sources:\n${entries.map(([k, e]) => `  ${k}:\n${entryYaml(e)}`).join("\n")}\n`;
}
const one = (over: Record<string, Value | undefined> = {}) =>
  file(doc([[String(ID), entry(over)]]));

function refused(path: string, ...mentions: string[]): void {
  assert.throws(
    () => loadDisplay(path, opts),
    (e: unknown) => {
      assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
      for (const m of mentions)
        assert.ok(e.message.includes(m), `message should name ${m}: ${JSON.stringify(e.message)}`);
      return true;
    },
  );
}

describe("loadDisplay: a valid file", () => {
  it("loads the sample fixture into a Map keyed by numeric source_id", () => {
    const m = loadDisplay(SAMPLE, opts);
    assert.ok(m instanceof Map);
    assert.deepEqual(
      [...m.keys()].sort((a, b) => a - b),
      [7, 12],
    );
    const z = m.get(7)!;
    assert.equal(z.name, "MeteoSwiss Zermatt (ZER)");
    assert.equal(
      z.url,
      "https://www.meteoswiss.admin.ch/services-and-publications/applications/measurement-values.html",
    );
    assert.equal(z.field_label, "Fresh snow, daily (hns000d0)");
    assert.equal(z.place, "Zermatt village");
    assert.equal(z.region, "Alps");
    assert.equal(z.lat, 46.0293);
    assert.equal(z.lon, 7.7525);
    assert.equal(z.elevation_m, 1638);
    assert.equal(z.units_hint, "metric");
    assert.equal(m.get(12)!.units_hint, "us");
    assert.equal(m.get(12)!.lon, -111.6556);
  });

  it("a file listing a subset of opts.sources is fine", () => {
    assert.equal(loadDisplay(one(), opts).size, 1);
  });

  it("boundary values load: lat ±90, lon ±180, elevation −500 and 9000, 100/300-char strings", () => {
    const p = file(
      doc([
        [
          "7",
          entry({
            lat: 90,
            lon: 180,
            elevation_m: -500,
            name: "n".repeat(100),
            field_label: "f".repeat(100),
            place: "p".repeat(100),
            url: `https://e.org/${"a".repeat(300 - 14)}`,
          }),
        ],
        ["12", entry({ lat: -90, lon: -180, elevation_m: 9000, units_hint: "us" })],
      ]),
    );
    const m = loadDisplay(p, opts);
    assert.equal(m.get(7)!.lat, 90);
    assert.equal(m.get(12)!.lon, -180);
    assert.equal(m.get(7)!.elevation_m, -500);
    assert.equal(m.get(12)!.elevation_m, 9000);
  });

  it("non-ASCII text is fine (only Cc/Cf/Zl/Zp are refused)", () => {
    const m = loadDisplay(one({ name: "Val d'Isère — 新雪", place: "Niseko 山頂" }), opts);
    assert.equal(m.get(ID)!.name, "Val d'Isère — 新雪");
  });
});

describe("loadDisplay: refusals (§13.3)", () => {
  it("a missing file throws", () => {
    refused(join(dir, "nope.yaml"));
  });
  it("malformed YAML throws", () => {
    refused(file("version: 1\nsources:\n  7: [unclosed\n"));
  });

  for (const [label, head] of [
    ["no version", ""],
    ["version 2", "version: 2\n"],
    ["version 0", "version: 0\n"],
    ['version "1" (a string)', 'version: "1"\n'],
  ] as const) {
    it(`${label} throws`, () => {
      refused(file(doc([[String(ID), entry()]], head)));
    });
  }
  it("no sources map throws", () => {
    refused(file("version: 1\n"));
  });
  it("sources as a list throws", () => {
    refused(file(`version: 1\nsources:\n  - ${q("x")}\n`));
  });
  it("an unknown top-level key throws", () => {
    refused(file(doc([[String(ID), entry()]], "version: 1\nfeed: /tmp\n")));
  });
  it("an entry that is not a map throws, naming the source_id", () => {
    refused(file(`version: 1\nsources:\n  ${ID}: Zermatt\n`), String(ID));
  });

  it("an unknown key throws, naming the source_id and the key", () => {
    refused(one({ notes: "extra" }), String(ID), "notes");
  });
  for (const key of [
    "name",
    "url",
    "field_label",
    "place",
    "region",
    "lat",
    "lon",
    "elevation_m",
    "units_hint",
  ]) {
    it(`a missing ${key} throws, naming the source_id and the key`, () => {
      refused(one({ [key]: undefined }), String(ID), key);
    });
    it(`${key}: null throws`, () => {
      refused(one({ [key]: null }), String(ID), key);
    });
  }

  it("a source_id not in opts.sources throws, naming it", () => {
    refused(file(doc([["4712", entry()]])), "4712");
  });

  for (const key of [
    '"0x7"',
    '"07"',
    '"-7"',
    '"+7"',
    '"7.0"',
    "7.5",
    '"1e1"',
    '"abc"',
    '" 7"',
    '""',
  ]) {
    it(`a non-decimal source key ${key} throws`, () => {
      refused(file(doc([[key, entry()]])));
    });
  }
  it("a duplicate source key (7 twice) throws", () => {
    refused(
      file(
        doc([
          ["7", entry()],
          ["7", entry()],
        ]),
      ),
    );
  });
  it('a duplicate source key (7 and "7") throws', () => {
    refused(
      file(
        doc([
          ["7", entry()],
          ['"7"', entry()],
        ]),
      ),
    );
  });

  // §20.12: region is a free label (1–64 printable characters, no control characters, trimmed);
  // a name outside opts.regions is an open label and loads.
  for (const region of ["Pyrenees", "alps", "Quebec", "Québec", "Q", "R".repeat(64)]) {
    it(`§20.12: the open region label ${JSON.stringify(region)} loads`, () => {
      const m = loadDisplay(one({ region }), opts);
      assert.equal((m.get(ID) as { region?: unknown } | undefined)?.region, region);
    });
  }

  for (const [label, region] of [
    ["empty", ""],
    ["65 characters", "R".repeat(65)],
    ["a control character", "Que\u0007bec"],
    ["a tab", "Que\tbec"],
    ["a newline", "Que\nbec"],
  ] as const) {
    it(`§20.12: a region label with ${label} throws`, () => {
      refused(one({ region }), String(ID), "region");
    });
  }

  it("§20.12 'trimmed': a region with outer spaces either throws or loads trimmed, never with the spaces", () => {
    for (const region of [" Quebec", "Quebec "]) {
      let m: Map<number, unknown> | undefined;
      try {
        m = loadDisplay(one({ region }), opts);
      } catch {
        continue;
      }
      assert.equal((m.get(ID) as { region?: unknown } | undefined)?.region, "Quebec");
    }
  });

  it("url: http://, no scheme, a space or 301 characters throw", () => {
    refused(one({ url: "http://example.org/snow" }), String(ID), "url");
    refused(one({ url: "example.org/snow" }), String(ID), "url");
    refused(one({ url: "https://example.org/new snow" }), String(ID), "url");
    refused(one({ url: `https://e.org/${"a".repeat(301 - 14)}` }), String(ID), "url");
  });

  for (const key of ["name", "field_label", "place"]) {
    it(`${key}: 101 characters throw`, () => {
      refused(one({ [key]: "x".repeat(101) }), String(ID), key);
    });
    it(`${key}: a number instead of text throws`, () => {
      refused(one({ [key]: 5 }), String(ID), key);
    });
  }

  for (const [label, v] of [
    ["90.00001", 90.00001],
    ["-90.00001", -90.00001],
    ["a string", "45.9"],
    [".nan", Number.NaN],
    [".inf", Infinity],
  ] as const) {
    it(`lat ${label} throws`, () => {
      const yamlValue = typeof v === "number" && !Number.isFinite(v) ? null : v;
      const p =
        yamlValue === null
          ? file(
              doc([[String(ID), entry({ lat: 0 })]]).replace(
                "lat: 0",
                Number.isNaN(v) ? "lat: .nan" : "lat: .inf",
              ),
            )
          : one({ lat: yamlValue });
      refused(p, String(ID), "lat");
    });
  }
  it("lon 180.00001 and -180.00001 throw", () => {
    refused(one({ lon: 180.00001 }), String(ID), "lon");
    refused(one({ lon: -180.00001 }), String(ID), "lon");
  });
  for (const v of [-501, 9001, 1638.5]) {
    it(`elevation_m ${v} throws`, () => {
      refused(one({ elevation_m: v }), String(ID), "elevation_m");
    });
  }
  it('elevation_m "1638" (a string) throws', () => {
    refused(one({ elevation_m: "1638" }), String(ID), "elevation_m");
  });
  for (const v of ["US", "imperial", "Metric", ""]) {
    it(`units_hint ${JSON.stringify(v)} throws`, () => {
      refused(one({ units_hint: v }), String(ID), "units_hint");
    });
  }

  for (const [name, ch] of [
    ["U+200B", "\u200b"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
    ["TAB", "\t"],
    ["LF", "\n"],
    ["NEL (C1)", "\u0085"],
    ["BEL", "\u0007"],
    ["U+FEFF", "\ufeff"],
    ["U+202E", "\u202e"],
    ["U+00AD", "\u00ad"],
  ] as const) {
    for (const key of ["name", "field_label", "place", "url"]) {
      it(`${key} containing ${name} throws, naming the source_id and the key`, () => {
        const good = key === "url" ? "https://example.org/snow" : "Example";
        refused(one({ [key]: `${good}${ch}x` }), String(ID), key);
      });
    }
  }
});

describe("O18 display-only isolation (static)", () => {
  function walk(d: string): string[] {
    if (!existsSync(d)) return [];
    const out: string[] = [];
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) out.push(...walk(p));
      else if (/\.(ts|js|mjs|cjs|mts|cts)$/.test(name)) out.push(p);
    }
    return out;
  }

  it("nothing under oracle/src/signer/ imports display.ts or names display.yaml or the feed dir", () => {
    for (const p of walk(join(ORACLE_SRC, "signer"))) {
      const src = readFileSync(p, "utf8");
      assert.doesNotMatch(src, /["'][^"']*\/display(\.ts|\.js)?["']/, `${p} imports display`);
      assert.doesNotMatch(src, /display\.ya?ml/, `${p} names display.yaml`);
      assert.doesNotMatch(src, /pow-oracle-feed/, `${p} names the feed directory`);
    }
  });

  it("rules.ts does not import display.ts", () => {
    const p = join(ORACLE_SRC, "rules.ts");
    assert.ok(existsSync(p), "oracle/src/rules.ts does not exist yet");
    assert.doesNotMatch(readFileSync(p, "utf8"), /["'][^"']*\/display(\.ts|\.js)?["']/);
  });
});

describe("review: O18 import graph (no module but display.ts reaches display.ts)", () => {
  function walkAll(d: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) out.push(...walkAll(p));
      else if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(name)) out.push(p);
    }
    return out;
  }
  /** Relative specifiers of static imports, re-exports, dynamic import() and require(). */
  function relativeImports(src: string): string[] {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
    const out: string[] = [];
    const res = [
      /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s*)?["']([^"']+)["']/g,
      /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
      /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    ];
    for (const re of res)
      for (const m of code.matchAll(re)) if (m[1]!.startsWith(".")) out.push(m[1]!);
    return out;
  }

  it("walks oracle/src: display.ts is reachable from no other module", () => {
    const all = walkAll(ORACLE_SRC).map((p) => resolve(p));
    const DISPLAY = resolve(join(ORACLE_SRC, "display.ts"));
    assert.ok(all.includes(DISPLAY), "oracle/src/display.ts exists");
    const edges = new Map<string, string[]>();
    for (const p of all) {
      edges.set(
        p,
        relativeImports(readFileSync(p, "utf8")).map((spec) => {
          const target = resolve(dirname(p), spec);
          return target.endsWith(".js") && !existsSync(target)
            ? target.replace(/\.js$/, ".ts")
            : target;
        }),
      );
    }
    for (const startFile of all) {
      if (startFile === DISPLAY) continue;
      const seen = new Set<string>();
      const stack = [startFile];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const next of edges.get(cur) ?? []) {
          assert.notEqual(
            next,
            DISPLAY,
            `${relative(ORACLE_SRC, startFile)} reaches display.ts via ${relative(ORACLE_SRC, cur)}`,
          );
          stack.push(next);
        }
      }
    }
  });
});

describe("logo (display only, optional)", () => {
  for (const ext of ["svg", "png", "webp"]) {
    it(`resorts/<source_id>.${ext} is accepted`, () => {
      const m = loadDisplay(one({ logo: `resorts/${ID}.${ext}` }), opts);
      assert.equal(m.get(ID)!.logo, `resorts/${ID}.${ext}`);
    });
  }
  it("a logo is optional (absent → undefined)", () => {
    assert.equal(loadDisplay(one(), opts).get(ID)!.logo, undefined);
  });
  it("each entry's logo carries its own id (7 and 12 in one file)", () => {
    const p = file(
      doc([
        ["7", entry({ logo: "resorts/7.png" })],
        ["12", entry({ logo: "resorts/12.webp" })],
      ]),
    );
    const m = loadDisplay(p, opts);
    assert.equal(m.get(7)!.logo, "resorts/7.png");
    assert.equal(m.get(12)!.logo, "resorts/12.webp");
  });
  for (const v of [
    `resorts/${ID + 1}.svg`, // another source's id
    "resorts/7.svg",
    `resorts/0${ID}.svg`, // must be written exactly as the source_id
    `https://example.org/resorts/${ID}.svg`,
    `http://example.org/resorts/${ID}.svg`,
    `//cdn.example.org/resorts/${ID}.svg`,
    `/resorts/${ID}.svg`,
    `../resorts/${ID}.svg`,
    `resorts/../${ID}.svg`,
    `resorts/../resorts/${ID}.svg`,
    `resorts\\${ID}.svg`,
    `resorts/${ID}.SVG`,
    `resorts/${ID}.Png`,
    `resorts/${ID}.WEBP`,
    `resorts/${ID}.jpg`,
    `resorts/${ID}.gif`,
    `resorts/${ID}.svgz`,
    `resorts/${ID}`,
    `resorts/${ID}.svg?v=2`,
    `resorts/${ID}.svg `,
    `logos/${ID}.svg`,
    "resorts/123456.svg",
    "",
    5,
    true,
  ]) {
    it(`logo ${JSON.stringify(v)} is refused, naming the source_id and logo`, () => {
      refused(one({ logo: v as unknown as Value }), String(ID), "logo");
    });
  }
  it("logo: null is refused", () => {
    refused(one({ logo: null }), String(ID), "logo");
  });
});
