// docs/oracle.md §3.1 (D21 stations), §3.4 (day, item-2 keys), §3.5 (fetch_at, fixed user agent),
// §3.9 (sources.yaml keys, YAML, hosts, text, refusals, backup status, frozen fields, lock), §4.7,
// §15 O13, §16. oracle/src/sources.ts: loadSources(sourcesPath, lockPath) → Map<id, SourceEntry>.
// Every refusal test changes exactly one thing in a valid document and checks that the message
// names that thing, so a refusal for another reason does not count.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadSources, lockHash } from "../../src/sources.ts";
import { FIXTURES } from "../helpers/paths.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

type Obj = Record<string, unknown>;
type Doc = { version: unknown; sources: Obj[] } & Obj;
type Lock = {
  version: 1;
  entries: Record<string, { sha256: string; parser_hash: string | null }>;
};

const FIXTURE = join(FIXTURES, "sources", "sources.yaml");
const FIXTURE_TEXT = readFileSync(FIXTURE, "utf8");
const dir = makeTmpDir("sources");
let n = 0;

function base(): Doc {
  return parseYaml(FIXTURE_TEXT) as Doc;
}
function entry(doc: Doc, id: number): Obj {
  const e = doc.sources.find((x) => x["id"] === id);
  assert.ok(e, `no entry ${id}`);
  return e;
}
function sub(o: Obj, key: string): Obj {
  return o[key] as Obj;
}

/** Canonical JSON (§3.9): keys sorted, no whitespace, UTF-8. Written here, independent of src. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Obj;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}
function parserHash(e: Obj): string {
  return createHash("sha256").update(canon(e["parser"]), "utf8").digest("hex");
}

/** The lock for every enabled or retired entry of `doc` (sha256 by the module's lockHash). */
function lockFor(doc: Doc): Lock {
  const entries: Lock["entries"] = {};
  for (const e of doc.sources) {
    if (e["status"] !== "enabled" && e["status"] !== "retired") continue;
    entries[String(e["id"])] = {
      sha256: lockHash(e),
      parser_hash: e["settlement"] === "manual" ? null : parserHash(e),
    };
  }
  return { version: 1, entries };
}
function files(doc: Doc | string, lock: Lock | string | null): { yaml: string; lock: string } {
  const i = n++;
  const yaml = join(dir, `s${i}.yaml`);
  const lockPath = join(dir, `s${i}.lock.json`);
  writeFileSync(yaml, typeof doc === "string" ? doc : stringifyYaml(doc));
  if (lock !== null)
    writeFileSync(lockPath, typeof lock === "string" ? lock : JSON.stringify(lock));
  return { yaml, lock: lockPath };
}
function ok(doc: Doc | string, lock: Lock = lockFor(typeof doc === "string" ? base() : doc)) {
  const f = files(doc, lock);
  return loadSources(f.yaml, f.lock);
}
/**
 * Refused with an Error whose message starts with `config: ` and contains every fragment.
 * The lock defaults to one that agrees with `doc`, so only the change under test can refuse.
 */
function bad(frags: (string | RegExp)[], doc: Doc | string, lock?: Lock | string | null): void {
  const defaultLock = typeof doc === "string" ? lockFor(base()) : lockFor(doc);
  const f = files(doc, lock === undefined ? defaultLock : lock);
  assert.throws(
    () => loadSources(f.yaml, f.lock),
    (e: unknown) => {
      assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
      assert.ok(e.message.startsWith("config: "), `not a config refusal: ${e.message}`);
      for (const fr of frags)
        assert.ok(
          // "source 1" must not match "source 12": a bare "source <id>" ends at a word boundary.
          typeof fr === "string"
            ? /^source \d+$/.test(fr)
              ? new RegExp(`${fr}\\b`).test(e.message)
              : e.message.includes(fr)
            : fr.test(e.message),
          `message should contain ${String(fr)}: ${e.message}`,
        );
      return true;
    },
  );
}
/** A valid doc with one change applied. */
function changed(fn: (d: Doc) => void): Doc {
  const d = base();
  fn(d);
  return d;
}
const drop = (o: Obj, k: string): boolean => Reflect.deleteProperty(o, k);

describe("loadSources: the valid fixture", () => {
  it("loads into a Map keyed by numeric source_id", () => {
    const m = loadSources(FIXTURE, files(base(), lockFor(base())).lock);
    assert.ok(m instanceof Map);
    assert.deepEqual(
      [...m.keys()].sort((a, b) => a - b),
      [1, 7, 8, 12],
    );
    const c = m.get(1)!;
    assert.equal(c.key, "cervinia-report");
    assert.equal(c.status, "enabled");
    assert.equal(c.kind, "resort_report");
    assert.equal(c.name, "Breuil-Cervinia official snow report");
    assert.equal(c.url, "https://example.org/snow-report");
    assert.equal(c.tz, "Europe/Rome");
    assert.deepEqual(c.day, { tz: "Europe/Rome", ends_at: "08:00", label: "end" });
    assert.equal(c.report!.field, "value");
    assert.equal(c.report!.stamp, "stamp");
    assert.equal(c.report!.tz, "Europe/Rome");
    const z = m.get(7)!;
    assert.equal(z.backup_id, 8);
    assert.deepEqual(z.fetch_at, ["08:30Z", "12:30Z"]);
    assert.equal(z.named_by_resort, false);
    assert.equal(z.history, true);
    assert.equal(z.publish_lag_min, 150);
    assert.equal(z.resort_lat, 46.0207);
    assert.equal(z.resort_lon, 7.7491);
    assert.equal(z.resort_base_m, 1620);
    assert.equal(z.resort_top_m, 3883);
    assert.equal(z.station!.name, "MeteoSwiss Zermatt ZER");
    assert.equal(z.station!.network, "meteoswiss");
    assert.equal(m.get(12)!.status, "recording");
  });

  it("recording entries need no lock entry and may change freely", () => {
    const d = changed((x) => {
      entry(x, 12)["name"] = "Snowbird, renamed while recording";
    });
    assert.equal(ok(d, lockFor(base())).get(12)!.name, "Snowbird, renamed while recording");
  });

  it("a source with only recording entries loads with an empty lock", () => {
    const d = base();
    d.sources = [entry(d, 12)];
    assert.equal(ok(d, { version: 1, entries: {} }).size, 1);
  });

  it("a local-midnight day (00:00 America/Denver) is DST-safe", () => {
    const d = changed((x) => {
      sub(entry(x, 12), "day")["ends_at"] = "00:00";
      delete entry(x, 12)["report"]; // only the DST check is under test here (stamp-window rule, R2b review)
    });
    assert.equal(ok(d).get(12)!.day.ends_at, "00:00");
  });

  it("report.stamp_kind: date-only is accepted on a recording source", () => {
    const d = changed((x) => {
      sub(entry(x, 12), "report")["stamp_kind"] = "date-only";
    });
    assert.equal(ok(d).get(12)!.report!.stamp_kind, "date-only");
  });

  it("a legacy zone name Intl knows (Asia/Calcutta) and its modern name are accepted as tz", () => {
    for (const tz of ["Asia/Kolkata", "Asia/Calcutta"]) {
      const d = changed((x) => (entry(x, 12)["tz"] = tz));
      assert.equal(ok(d).get(12)!.tz, tz);
    }
  });
});

describe("loadSources: document refusals", () => {
  it("a missing sources file", () => {
    const f = files(base(), lockFor(base()));
    assert.throws(() => loadSources(join(dir, "nope.yaml"), f.lock));
  });
  it("malformed YAML", () => {
    bad([".yaml"], "version: 1\nsources:\n  - id: [1\n", { version: 1, entries: {} });
  });
  it("version 2", () => {
    bad(
      ["version"],
      changed((d) => (d.version = 2)),
    );
  });
  it("no sources list", () => {
    bad(["sources"], "version: 1\n", { version: 1, entries: {} });
  });
  it("an unknown top-level key", () => {
    bad(
      ["defaults"],
      changed((d) => (d["defaults"] = {})),
    );
  });
  it("a duplicate id", () => {
    bad(
      ["source 1", "duplicate id"],
      changed((d) => (entry(d, 12)["id"] = 1)),
    );
  });
  it("a duplicate key", () => {
    bad(
      ["duplicate key"],
      changed((d) => (entry(d, 12)["key"] = "cervinia-report")),
    );
  });
  for (const id of [65536, -1, 1.5, "13"]) {
    it(`id ${JSON.stringify(id)}`, () => {
      bad(
        [".id"],
        changed((d) => (entry(d, 12)["id"] = id)),
      );
    });
  }
});

describe("loadSources: YAML is plain only (§3.9 YAML)", () => {
  const NOTES = "    notes: page updated ~07:30\n";
  const NAME = "    name: Breuil-Cervinia official snow report\n";
  const MISSING = '    markers: { zero: [], trace: [], missing: ["-", ""], not_final: [] }\n';
  assert.ok(FIXTURE_TEXT.includes(NOTES) && FIXTURE_TEXT.includes(NAME));
  assert.ok(FIXTURE_TEXT.includes(MISSING));
  const text = (from: string, to: string) => {
    const t = FIXTURE_TEXT.replace(from, to);
    assert.notEqual(t, FIXTURE_TEXT);
    return t;
  };
  for (const [label, t] of [
    ["!!binary", text(NOTES, "    notes: !!binary aGVsbG8=\n")],
    ["!!timestamp", text(NAME, "    name: !!timestamp 2026-11-30\n")],
    [
      "!!set",
      text(
        MISSING,
        "    markers: { zero: [], trace: [], missing: !!set { a, b }, not_final: [] }\n",
      ),
    ],
    [
      "!!omap",
      text(
        MISSING,
        "    markers: { zero: [], trace: [], missing: !!omap [ { a: 1 } ], not_final: [] }\n",
      ),
    ],
    ["!!str (any tag)", text(NOTES, "    notes: !!str page updated\n")],
    ["a custom tag (parser warning)", text(NOTES, "    notes: !foo page updated\n")],
    ["an unsupported %YAML directive (parser warning)", `%YAML 1.3\n---\n${FIXTURE_TEXT}`],
  ] as const) {
    it(`${label} is refused`, () => {
      bad([/tag|warning|directive|yaml/i], t);
    });
  }
  it("the untouched fixture text loads (guard for the cases above)", () => {
    assert.equal(ok(FIXTURE_TEXT).size, 4);
  });
});

describe("loadSources: key refusals", () => {
  for (const key of ["colour", "user_agent", "snapshot_interval_min", "burst_interval_min"]) {
    it(`the key ${key} is refused`, () => {
      bad(
        ["source 1", key],
        changed((d) => (entry(d, 1)[key] = key === "user_agent" ? "Mozilla/5.0" : 15)),
      );
    });
  }
  for (const key of [
    "id",
    "key",
    "status",
    "kind",
    "resort",
    "region",
    "name",
    "publisher",
    "url",
    "metric",
    "tz",
    "day",
    "units",
    "markers",
    "allowed_hosts",
    "endpoint",
    "parser",
  ]) {
    it(`a missing ${key} is refused`, () => {
      bad(
        [`missing key ${key}`],
        changed((d) => drop(entry(d, 12), key)),
      );
    });
  }
  it("a resort_report without listing is refused", () => {
    bad(
      ["source 12", "listing"],
      changed((d) => drop(entry(d, 12), "listing")),
    );
  });
  it("an unknown key inside day is refused", () => {
    bad(
      ["source 12", "offset"],
      changed((d) => (sub(entry(d, 12), "day")["offset"] = "+01:00")),
    );
  });
});

describe("loadSources: value refusals", () => {
  const cases: [string, string[], (d: Doc) => void][] = [
    ["status paused", ["status"], (d) => (entry(d, 12)["status"] = "paused")],
    ["kind aggregator", ["kind"], (d) => (entry(d, 12)["kind"] = "aggregator")],
    ["metric DEPTH", ["metric"], (d) => (entry(d, 12)["metric"] = "DEPTH")],
    ["units ft", ["units"], (d) => (entry(d, 12)["units"] = "ft")],
    ["day.label middle", ["label"], (d) => (sub(entry(d, 12), "day")["label"] = "middle")],
    ["day.ends_at 5:00", ["ends_at"], (d) => (sub(entry(d, 12), "day")["ends_at"] = "5:00")],
    ["day.ends_at 24:00", ["ends_at"], (d) => (sub(entry(d, 12), "day")["ends_at"] = "24:00")],
    ["day.ends_at 05:60", ["ends_at"], (d) => (sub(entry(d, 12), "day")["ends_at"] = "05:60")],
    ["day.tz Mars/Base", ["day.tz"], (d) => (sub(entry(d, 12), "day")["tz"] = "Mars/Base")],
    ["tz Mars/Base", ["source 12.tz"], (d) => (entry(d, 12)["tz"] = "Mars/Base")],
    ["tz +01:00", ["source 12.tz"], (d) => (entry(d, 12)["tz"] = "+01:00")],
    ["tz UTC (no rules text can carry it)", ["source 12.tz"], (d) => (entry(d, 12)["tz"] = "UTC")],
    [
      "tz America/denver (case variant)",
      ["source 12.tz"],
      (d) => (entry(d, 12)["tz"] = "America/denver"),
    ],
    [
      "tz AMERICA/DENVER (case variant)",
      ["source 12.tz"],
      (d) => (entry(d, 12)["tz"] = "AMERICA/DENVER"),
    ],
    [
      "tz America/DENVER (case variant)",
      ["source 12.tz"],
      (d) => (entry(d, 12)["tz"] = "America/DENVER"),
    ],
    [
      "unknown engine xpath@1",
      ["engine"],
      (d) => (sub(entry(d, 12), "parser")["engine"] = "xpath@1"),
    ],
    ["parser without extract", ["extract"], (d) => drop(sub(entry(d, 12), "parser"), "extract")],
    [
      "listing.snapshot_sha256 not 64 hex",
      ["snapshot_sha256"],
      (d) => (sub(entry(d, 12), "listing")["snapshot_sha256"] = "abc"),
    ],
    [
      "url http://",
      ["source 12.url"],
      (d) => (entry(d, 12)["url"] = "http://www.snowbird.com/report"),
    ],
    [
      "endpoint http://",
      ["endpoint"],
      (d) => (entry(d, 12)["endpoint"] = "http://www.snowbird.com/agent-friendly/snow-reports"),
    ],
    [
      "max_daily_mm 2001 (only lower than 2000)",
      ["max_daily_mm"],
      (d) => (entry(d, 12)["max_daily_mm"] = 2001),
    ],
    ["max_daily_mm -1", ["max_daily_mm"], (d) => (entry(d, 12)["max_daily_mm"] = -1)],
    [
      "report.stamp_kind partial",
      ["stamp_kind"],
      (d) => (sub(entry(d, 12), "report")["stamp_kind"] = "partial"),
    ],
  ];
  for (const [label, frags, fn] of cases) {
    it(label, () => {
      bad(frags, changed(fn));
    });
  }

  for (const [tz, at] of [
    ["Europe/Rome", "02:30"], // spring gap
    ["Europe/Zurich", "02:00"], // gap in March, fold in October
    ["America/Denver", "02:00"], // spring gap
    ["America/Santiago", "00:00"], // Chile changes at midnight
    // guards for weekly offset sampling: transitions on other weekdays and half-hour shifts must still be found
    ["Africa/Cairo", "00:30"], // spring gap 00:00-01:00 on a Friday (last Friday of April)
    ["Africa/Cairo", "23:30"], // autumn fold 23:00-24:00 on a Thursday (last Thursday of October)
    ["Australia/Lord_Howe", "02:15"], // 30-minute gap 02:00-02:30 (first Sunday of October)
    ["Australia/Lord_Howe", "01:45"], // 30-minute fold 01:30-02:00 (first Sunday of April)
    ["America/Havana", "00:30"], // gap 00:00-01:00 (second Sunday of March)
  ] as const) {
    it(`DST-unsafe day ${at} in ${tz}`, () => {
      bad(
        ["ends_at"],
        changed((d) => {
          const e = entry(d, 12);
          e["tz"] = tz;
          e["day"] = { tz, ends_at: at, label: "end" };
          delete e["report"]; // only the DST check is under test here (stamp-window rule, R2b review)
        }),
      );
    });
  }

  for (const [tz, at] of [
    ["Africa/Cairo", "06:00"],
    ["Australia/Lord_Howe", "06:00"],
    ["America/Havana", "06:00"],
  ] as const)
    it(`guard: ${at} in ${tz} (no transition at that time) is DST-safe`, () => {
      const d = changed((x) => {
        const e = entry(x, 12);
        e["tz"] = tz;
        e["day"] = { tz, ends_at: at, label: "end" };
        delete e["report"];
      });
      assert.equal(ok(d).get(12)!.day.ends_at, at);
    });
});

describe("loadSources: the §3.4 item-2 keys (v0.9 review)", () => {
  it("publish_lag_min 0 and 2160 are accepted", () => {
    for (const v of [0, 2160])
      assert.equal(
        ok(changed((d) => (entry(d, 12)["publish_lag_min"] = v))).get(12)!.publish_lag_min,
        v,
      );
  });
  for (const v of [2161, -1, 1.5, "60", null]) {
    it(`publish_lag_min ${JSON.stringify(v)} is refused`, () => {
      bad(
        ["publish_lag_min"],
        changed((d) => (entry(d, 12)["publish_lag_min"] = v)),
      );
    });
  }
  it("report.field and report.stamp naming parser.extract keys are accepted", () => {
    const d = changed((x) => {
      const r = sub(entry(x, 12), "report");
      r["field"] = "value";
      r["stamp"] = "stamp";
      r["tz"] = "America/Denver";
    });
    const r = ok(d).get(12)!.report!;
    assert.equal(r.field, "value");
    assert.equal(r.stamp, "stamp");
    assert.equal(r.tz, "America/Denver");
  });
  for (const [key, v] of [
    ["field", "newSnow"],
    ["field", 5],
    ["stamp", "updated"],
    ["tz", "Mars/Base"],
    ["tz", "UTC"],
    ["tz", "america/denver"],
  ] as const) {
    it(`report.${key} ${JSON.stringify(v)} is refused`, () => {
      bad(
        [`report.${key}`],
        changed((d) => (sub(entry(d, 12), "report")[key] = v)),
      );
    });
  }
  for (const v of [["04:00"], ["04:00", "09:00", "10:00"], ["4:00", "09:00"], "04:00-09:00"]) {
    it(`report.stamp_window ${JSON.stringify(v)} is refused`, () => {
      bad(
        ["stamp_window"],
        changed((d) => (sub(entry(d, 12), "report")["stamp_window"] = v)),
      );
    });
  }
});

describe("loadSources: hosts (§3.9 Hosts, D28)", () => {
  const FORBIDDEN = [
    "snow-forecast.com",
    "www.snow-forecast.com",
    "www.snow-forecast.com.",
    "snowly.eu",
    "www.snowly.eu",
    "synopticdata.com",
    "api.synopticdata.com",
    "mesowest.utah.edu",
    "api.open-meteo.com",
    "open-meteo.com.",
  ];
  for (const host of FORBIDDEN) {
    it(`${host} in allowed_hosts is refused`, () => {
      bad(
        ["source 12", "forbidden host"],
        changed((d) => (entry(d, 12)["allowed_hosts"] = ["www.snowbird.com", host])),
      );
    });
    it(`${host} as the endpoint is refused`, () => {
      bad(
        ["source 12", "forbidden host"],
        changed((d) => {
          const e = entry(d, 12);
          e["endpoint"] = `https://${host}/snow`;
          e["allowed_hosts"] = [host];
        }),
      );
    });
    it(`${host} as the human url is refused`, () => {
      bad(
        ["source 12.url", "forbidden host"],
        changed((d) => (entry(d, 12)["url"] = `https://${host}/resorts/Snowbird`)),
      );
    });
    it(`${host} as listing.url is refused`, () => {
      bad(
        ["listing.url", "forbidden host"],
        changed((d) => (sub(entry(d, 12), "listing")["url"] = `https://${host}/x`)),
      );
    });
  }

  for (const host of [
    "127.0.0.1",
    "10.0.0.1",
    "0x7f000001",
    "2130706433",
    "127.1",
    "[::1]",
    "[2001:db8::1]",
    "localhost",
    "localhost.",
    "printer.local",
    "db.internal",
    "app.localhost",
  ]) {
    it(`the endpoint host ${host} is refused (even when listed in allowed_hosts)`, () => {
      bad(
        ["source 12", /endpoint|allowed_hosts/],
        changed((d) => {
          const e = entry(d, 12);
          e["endpoint"] = `https://${host}/agent-friendly/snow-reports`;
          e["allowed_hosts"] = [host.replace(/^\[|\]$/g, "")];
        }),
      );
    });
    it(`listing.url host ${host} is refused`, () => {
      bad(
        ["listing.url"],
        changed((d) => (sub(entry(d, 12), "listing")["url"] = `https://${host}/x`)),
      );
    });
    it(`the url host ${host} is refused`, () => {
      bad(
        ["source 12.url"],
        changed((d) => (entry(d, 12)["url"] = `https://${host}/report`)),
      );
    });
  }
  for (const host of [
    "127.0.0.1",
    "::1",
    "0x7f000001",
    "localhost",
    "printer.local",
    "db.internal",
  ]) {
    it(`allowed_hosts ${host} is refused`, () => {
      bad(
        ["allowed_hosts"],
        changed((d) => (entry(d, 12)["allowed_hosts"] = ["www.snowbird.com", host])),
      );
    });
  }

  it("a port other than 443 is refused; an explicit :443 is allowed", () => {
    bad(
      ["endpoint"],
      changed(
        (d) =>
          (entry(d, 12)["endpoint"] = "https://www.snowbird.com:8443/agent-friendly/snow-reports"),
      ),
    );
    bad(
      ["source 12.url"],
      changed((d) => (entry(d, 12)["url"] = "https://www.snowbird.com:80/report")),
    );
    const d = changed(
      (x) =>
        (entry(x, 12)["endpoint"] = "https://www.snowbird.com:443/agent-friendly/snow-reports"),
    );
    assert.ok(ok(d).has(12));
  });

  for (const u of [
    "https://user@www.snowbird.com/x",
    "https://user:pw@www.snowbird.com/x",
    "https://@www.snowbird.com/x",
  ]) {
    it(`userinfo is refused: ${u}`, () => {
      bad(
        ["endpoint"],
        changed((d) => (entry(d, 12)["endpoint"] = u)),
      );
      bad(
        ["source 12.url"],
        changed((d) => (entry(d, 12)["url"] = u)),
      );
    });
  }

  it("the endpoint host must be in allowed_hosts", () => {
    bad(
      ["endpoint"],
      changed((d) => (entry(d, 12)["allowed_hosts"] = ["snowbird.com"])),
    );
    bad(
      ["endpoint"],
      changed((d) => (entry(d, 12)["endpoint"] = "https://api.snowbird.com/x")),
    );
  });

  it("one trailing dot is stripped before comparing (endpoint www.snowbird.com. is allowed)", () => {
    const d = changed(
      (x) => (entry(x, 12)["endpoint"] = "https://www.snowbird.com./agent-friendly/snow-reports"),
    );
    assert.ok(ok(d).has(12));
  });
});

describe("loadSources: rules-text strings (§3.9 Text)", () => {
  const BAD: [string, string][] = [
    ["NBSP U+00A0", "\u00a0"],
    ["EM SPACE U+2003", "\u2003"],
    ["IDEOGRAPHIC SPACE U+3000", "\u3000"],
    ["Hangul filler U+115F", "\u115f"],
    ["Hangul filler U+1160", "\u1160"],
    ["Hangul filler U+3164", "\u3164"],
    ["Hangul filler U+FFA0", "\uffa0"],
    ["braille blank U+2800", "\u2800"],
    ["CGJ U+034F", "\u034f"],
    ["private use U+E000 (Co)", "\ue000"],
    ["unassigned U+0378 (Cn)", "\u0378"],
    ["ZWSP U+200B (Cf)", "\u200b"],
    ["U+2028 (Zl)", "\u2028"],
    ["TAB (Cc)", "\t"],
  ];
  const targets: [string, string, (d: Doc, v: string) => unknown][] = [
    ["resort", "source 12.resort", (d, v) => (entry(d, 12)["resort"] = v)],
    ["name", "source 12.name", (d, v) => (entry(d, 12)["name"] = v)],
    ["station.name", "station.name", (d, v) => (sub(entry(d, 7), "station")["name"] = v)],
  ];
  for (const [field, frag, set] of targets) {
    for (const [label, ch] of BAD) {
      it(`${field} containing ${label} is refused`, () => {
        bad(
          [frag],
          changed((d) => set(d, `Snow${ch}bird`)),
        );
      });
    }
    it(`${field} not in NFC (e + U+0301) is refused`, () => {
      bad(
        [frag],
        changed((d) => set(d, "Val d'Ise\u0300re")),
      );
    });
    it(`${field} in NFC with non-ASCII letters is accepted`, () => {
      assert.ok(ok(changed((d) => set(d, "Val d'Isère"))).size > 0);
    });
  }
  it("url containing NBSP is refused", () => {
    bad(
      ["source 12.url"],
      changed((d) => (entry(d, 12)["url"] = "https://www.snowbird.com/a\u00a0b")),
    );
  });
});

describe("loadSources: fetch_at (D24)", () => {
  it("one entry is accepted", () => {
    assert.deepEqual(ok(changed((d) => (entry(d, 7)["fetch_at"] = ["07:30Z"]))).get(7)!.fetch_at, [
      "07:30Z",
    ]);
  });
  const cases: [string, number, (d: Doc) => void][] = [
    ["missing on a history station", 8, (d) => drop(entry(d, 8), "fetch_at")],
    ["present on a resort source", 12, (d) => (entry(d, 12)["fetch_at"] = ["13:00Z"])],
    ["an empty list", 7, (d) => (entry(d, 7)["fetch_at"] = [])],
    ["three entries", 7, (d) => (entry(d, 7)["fetch_at"] = ["06:30Z", "08:30Z", "12:30Z"])],
    ["a duplicate", 7, (d) => (entry(d, 7)["fetch_at"] = ["08:30Z", "08:30Z"])],
    ["no Z", 7, (d) => (entry(d, 7)["fetch_at"] = ["08:30"])],
    ["one-digit hour", 7, (d) => (entry(d, 7)["fetch_at"] = ["8:30Z"])],
    ["24:00Z", 7, (d) => (entry(d, 7)["fetch_at"] = ["24:00Z"])],
    ["08:60Z", 7, (d) => (entry(d, 7)["fetch_at"] = ["08:60Z"])],
    ["a string, not a list", 7, (d) => (entry(d, 7)["fetch_at"] = "08:30Z")],
  ];
  for (const [label, id, fn] of cases) {
    it(`refused: ${label}`, () => {
      bad([`source ${id}`, "fetch_at"], changed(fn));
    });
  }
});

describe("loadSources: D21 stations (§3.1 rules 1–3 and 5)", () => {
  const R = 6371.0088;
  /** Great-circle distance (haversine, mean Earth radius), written here independently of src. */
  function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const rad = Math.PI / 180;
    const a =
      Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  /** Put the station `km` due north of the resort point, with a correct declared distance. */
  const north = (km: number) => (d: Doc) => {
    const e = entry(d, 7);
    const st = sub(e, "station");
    st["lat"] = Number(((e["resort_lat"] as number) + (km / R) * (180 / Math.PI)).toFixed(5));
    st["lon"] = e["resort_lon"];
    st["distance_km"] = Number(
      haversine(
        e["resort_lat"] as number,
        e["resort_lon"] as number,
        st["lat"] as number,
        st["lon"] as number,
      ).toFixed(3),
    );
  };
  const station = (k: string, v: unknown) => (d: Doc) => (sub(entry(d, 7), "station")[k] = v);
  const top = (k: string, v: unknown) => (d: Doc) => (entry(d, 7)[k] = v);

  it("the fixture's declared distance is within 0.05 km of the true one (guard)", () => {
    const e = entry(base(), 7);
    const st = sub(e, "station");
    const real = haversine(
      e["resort_lat"] as number,
      e["resort_lon"] as number,
      st["lat"] as number,
      st["lon"] as number,
    );
    assert.ok(Math.abs(real - (st["distance_km"] as number)) <= 0.05, String(real));
  });

  // §20.12 supersedes the 5 km D21 rule: ≤ 25 km without a placement_waiver.
  it("4.999 km and 5.01 km (the old limit) are accepted", () => {
    assert.ok(ok(changed(north(4.999))).has(7));
    assert.ok(ok(changed(north(5.01))).has(7));
  });
  it("§20.12: 24.9 km is accepted", () => {
    assert.ok(ok(changed(north(24.9))).has(7));
  });
  it("§20.12: 25.1 km is refused without a placement_waiver", () => {
    bad(["source 7", "distance"], changed(north(25.1)));
  });
  it("a declared distance_km 0.04 km off is accepted, 0.06 km off is refused", () => {
    const real = (st: Obj, e: Obj) =>
      haversine(
        e["resort_lat"] as number,
        e["resort_lon"] as number,
        st["lat"] as number,
        st["lon"] as number,
      );
    const off = (delta: number) => (d: Doc) => {
      const e = entry(d, 7);
      const st = sub(e, "station");
      st["distance_km"] = Number((real(st, e) + delta).toFixed(3));
    };
    assert.ok(ok(changed(off(0.04))).has(7));
    assert.ok(ok(changed(off(-0.04))).has(7));
    bad(["source 7", "distance_km"], changed(off(0.06)));
    bad(["source 7", "distance_km"], changed(off(-0.06)));
  });
  it("resort coordinates equal to the station's with a declared distance > 0 are refused", () => {
    const same = (dist: number) => (d: Doc) => {
      const e = entry(d, 7);
      const st = sub(e, "station");
      e["resort_lat"] = st["lat"];
      e["resort_lon"] = st["lon"];
      st["distance_km"] = dist;
    };
    bad(["source 7"], changed(same(0.04)));
    bad(["source 7"], changed(same(0.99)));
    assert.ok(ok(changed(same(0))).has(7));
  });

  it("elevation base − 300 m, top and top + 300 m are accepted (§20.12, D21 band to top + 300 since 2026-12-03)", () => {
    assert.ok(ok(changed(station("elevation_m", 1320))).has(7));
    assert.ok(ok(changed(station("elevation_m", 3883))).has(7));
    assert.ok(ok(changed(station("elevation_m", 4183))).has(7));
  });
  it("elevation base − 301 m is refused", () => {
    bad(["source 7", "elevation"], changed(station("elevation_m", 1319)));
  });
  it("elevation top + 301 m is refused", () => {
    bad(["source 7", "elevation"], changed(station("elevation_m", 4184)));
  });
  it("no history: true is refused", () => {
    bad(
      ["source 7", "history"],
      changed((d) => drop(entry(d, 7), "history")),
    );
  });
  it("named_by_resort: false without station is refused", () => {
    bad(
      ["source 7", "station"],
      changed((d) => drop(entry(d, 7), "station")),
    );
  });
  for (const k of ["resort_lat", "resort_lon", "resort_base_m", "resort_top_m"]) {
    it(`a D21 entry without top-level ${k} is refused`, () => {
      bad(
        ["source 7", k],
        changed((d) => drop(entry(d, 7), k)),
      );
    });
    it(`${k} inside station (the old place) is refused`, () => {
      bad(
        ["source 7", k],
        changed((d) => {
          const e = entry(d, 7);
          sub(e, "station")[k] = e[k];
        }),
      );
    });
  }
  it("resort_lat 90.1 is refused", () => {
    bad(["resort_lat"], changed(top("resort_lat", 90.1)));
  });
  it("resort_base_m 1500.5 is refused", () => {
    bad(["resort_base_m"], changed(top("resort_base_m", 1500.5)));
  });
  it("a missing station field is refused", () => {
    bad(
      ["source 7", "station_id"],
      changed((d) => drop(sub(entry(d, 7), "station"), "station_id")),
    );
  });
  it("an unknown station field is refused", () => {
    bad(["source 7", "height_m"], changed(station("height_m", 1638)));
  });
  for (const nw of ["SNOTEL", "slf-imis", "MeteoSwiss", "noaa", "ec"]) {
    it(`network ${JSON.stringify(nw)} is refused`, () => {
      bad(["source 7", "network"], changed(station("network", nw)));
    });
  }

  // Rule 1: each network is pinned to one host, one engine and one field; `parser.extract` has
  // exactly `field` (plus `flag` and `flag_ok` for meteofrance). Re-check: a generic engine with a
  // decoy key could otherwise read another value.
  const NETWORKS: [network: string, host: string, engine: string, field: string, extra: Obj][] = [
    ["meteoswiss", "data.geo.admin.ch", "meteoswiss-nime@1", "hns000d0", {}],
    ["geosphere", "dataset.api.hub.geosphere.at", "geosphere-klima@1", "shneu_manu", {}],
    [
      "meteofrance",
      "meteofrance.s3.sbg.io.cloud.ovh.net",
      "meteofrance-quot@1",
      "HNEIGEF",
      { flag: "QHNEIGEF", flag_ok: [0, 1] },
    ],
    ["jma", "www.data.jma.go.jp", "jma-etrn@1", "降雪の深さの合計", {}],
    ["noaa-acis", "data.rcc-acis.org", "acis-stndata@1", "snow", {}],
    ["eccc", "api.weather.gc.ca", "eccc-climate-daily@1", "TOTAL_SNOW", {}],
  ];
  const asNetwork =
    (network: string, host: string, engine: string, field: string, extra: Obj) => (d: Doc) => {
      const e = entry(d, 7);
      sub(e, "station")["network"] = network;
      e["endpoint"] = `https://${host}/station/data`;
      e["allowed_hosts"] = [host];
      e["parser"] = { engine, extract: { field, ...extra } };
    };
  for (const [network, host, engine, field, extra] of NETWORKS) {
    it(`${network}: ${host} with ${field} is accepted`, () => {
      assert.equal(
        ok(changed(asNetwork(network, host, engine, field, extra))).get(7)!.station!.network,
        network,
      );
    });
    it(`${network}: another host is refused`, () => {
      const d = changed(asNetwork(network, "example.org", engine, field, extra));
      bad(["source 7"], d);
    });
    it(`${network}: another field is refused`, () => {
      bad(["source 7", "field"], changed(asNetwork(network, host, engine, `${field}_x`, extra)));
    });
    it(`${network}: no field is refused`, () => {
      const d = changed(asNetwork(network, host, engine, field, extra));
      drop(sub(sub(entry(d, 7), "parser"), "extract"), "field");
      bad(["source 7", "field"], d);
    });
    for (const other of ["json-path@1", "csv-columns@1", "html-fields@1", "text-regex@1"]) {
      it(`${network}: the generic engine ${other} is refused`, () => {
        bad(["source 7", "engine"], changed(asNetwork(network, host, other, field, extra)));
      });
    }
    const wrongPinned = NETWORKS.find(([nw]) => nw !== network)![2];
    it(`${network}: another network's engine (${wrongPinned}) is refused`, () => {
      bad(["source 7", "engine"], changed(asNetwork(network, host, wrongPinned, field, extra)));
    });
    for (const [k, v] of [
      ["value", "$.properties.SNOW_ON_GROUND"],
      ["station", "X1"],
      ["column", "SNOW_ON_GROUND"],
      ["anchors", { a: "b" }],
    ] as const) {
      it(`${network}: an extra extract key ${k} is refused`, () => {
        bad(
          ["source 7", "extract"],
          changed(asNetwork(network, host, engine, field, { ...extra, [k]: v })),
        );
      });
    }
    if (network !== "meteofrance") {
      it(`${network}: flag/flag_ok (meteofrance only) are refused`, () => {
        bad(
          ["source 7", "extract"],
          changed(asNetwork(network, host, engine, field, { flag: "QHNEIGEF", flag_ok: [0, 1] })),
        );
      });
    }
  }
  it("the eccc decoy (json-path@1 with field TOTAL_SNOW but value SNOW_ON_GROUND) is refused", () => {
    bad(
      ["source 7"],
      changed((d) => {
        const e = entry(d, 7);
        sub(e, "station")["network"] = "eccc";
        e["endpoint"] = "https://api.weather.gc.ca/collections/climate-daily/items";
        e["allowed_hosts"] = ["api.weather.gc.ca"];
        e["parser"] = {
          engine: "json-path@1",
          extract: { field: "TOTAL_SNOW", value: "$.properties.SNOW_ON_GROUND" },
        };
      }),
    );
  });
  it("meteoswiss with json-path@1 is refused", () => {
    bad(
      ["source 7", "engine"],
      changed((d) => {
        sub(entry(d, 7), "parser")["engine"] = "json-path@1";
      }),
    );
  });
  it("eccc reading Snow on Grnd (depth) is refused", () => {
    for (const f of ["SNOW_ON_GROUND", "Snow on Grnd (cm)"])
      bad(
        ["source 7", "field"],
        changed(asNetwork("eccc", "api.weather.gc.ca", "eccc-climate-daily@1", f, {})),
      );
  });
  it("meteofrance without the QHNEIGEF 0/1 flag rule is refused", () => {
    const mf = (extra: Obj) =>
      changed(
        asNetwork(
          "meteofrance",
          "meteofrance.s3.sbg.io.cloud.ovh.net",
          "meteofrance-quot@1",
          "HNEIGEF",
          extra,
        ),
      );
    bad(["source 7"], mf({}));
    bad(["source 7"], mf({ flag: "QHNEIGEF", flag_ok: [0, 1, 2] }));
    bad(["source 7"], mf({ flag: "QHNEIGEF", flag_ok: [0, 1, 9] }));
    bad(["source 7"], mf({ flag: "QNEIGE", flag_ok: [0, 1] }));
  });
  it("SLF IMIS HN_1D is refused (modelled)", () => {
    bad(
      ["source 7"],
      changed((d) => {
        const e = entry(d, 7);
        sub(e, "station")["network"] = "slf-imis";
        e["endpoint"] = "https://measurement-api.slf.ch/public/api/imis/station/FNH2/daily-snow";
        e["allowed_hosts"] = ["measurement-api.slf.ch"];
        e["parser"] = { engine: "json-path@1", extract: { field: "HN_1D", value: "$.HN_1D" } };
      }),
    );
  });

  // Rule 5: `{resort}` = d21Resort(resort, station.name) ≤ 120 characters, checked at load.
  it("a {resort} text of exactly 120 characters is accepted, 121 refused", () => {
    // "<resort> (MeteoSwiss Zermatt ZER, valley measurement)" = resort + 45 characters
    const suffix = " (MeteoSwiss Zermatt ZER, valley measurement)";
    assert.equal(suffix.length, 45);
    assert.ok(
      ok(
        changed((d) => {
          entry(d, 7)["resort"] = "Z".repeat(75);
          entry(d, 8)["resort"] = "Z".repeat(75); // the backup keeps the same resort
        }),
      ).has(7),
    );
    bad(
      ["source 7", "resort"],
      changed((d) => {
        entry(d, 7)["resort"] = "Z".repeat(76);
        entry(d, 8)["resort"] = "Z".repeat(76); // the backup keeps the same resort
      }),
    );
  });
});

describe("loadSources: backup_id (D22, §4.7, backup status rules)", () => {
  const cases: [string, (d: Doc) => void][] = [
    ["the backup entry is missing", (d) => (entry(d, 7)["backup_id"] = 99)],
    ["backup_id equals id", (d) => (entry(d, 7)["backup_id"] = 7)],
    ["a chained backup (the backup has its own backup_id)", (d) => (entry(d, 8)["backup_id"] = 7)],
    [
      "the backup is recording while its primary is enabled",
      (d) => (entry(d, 8)["status"] = "recording"),
    ],
    [
      "the backup is retired while its primary is enabled",
      (d) => (entry(d, 8)["status"] = "retired"),
    ],
    ["the backup lacks history: true", (d) => drop(entry(d, 8), "history")],
    ["the days differ", (d) => (sub(entry(d, 8), "day")["ends_at"] = "07:00")],
    ["the backup is for another resort", (d) => (entry(d, 8)["resort"] = "Täsch")],
    ["the primary is recording", (d) => (entry(d, 7)["status"] = "recording")],
  ];
  for (const [label, fn] of cases) {
    it(`refused: ${label}`, () => {
      bad(["backup_id"], changed(fn));
    });
  }
  it("refused: the primary lacks history: true", () => {
    // Entry 1 gets 8 as its backup with an equal day; only the missing history can refuse.
    bad(
      ["source 1", "backup_id"],
      changed((d) => {
        const e = entry(d, 1);
        e["backup_id"] = 8;
        e["resort"] = "Zermatt";
        e["day"] = { tz: "UTC", ends_at: "06:00", label: "start" };
      }),
    );
  });
  it("a retired primary lets its backup be retired (or stay enabled)", () => {
    const both = changed((d) => {
      entry(d, 7)["status"] = "retired";
      entry(d, 8)["status"] = "retired";
    });
    assert.equal(ok(both).get(8)!.status, "retired");
    assert.equal(ok(changed((d) => (entry(d, 7)["status"] = "retired"))).get(8)!.status, "enabled");
  });
  it("backup_id: null is accepted and means no backup", () => {
    const d = changed((x) => (entry(x, 7)["backup_id"] = null));
    assert.ok(ok(d).has(7));
  });
});

describe("sources.lock.json (§3.9 frozen fields, O13)", () => {
  it("lockHash is 64 lowercase hex and ignores the fields that may change", () => {
    const a = entry(base(), 1);
    const h = lockHash(a);
    assert.match(h, /^[0-9a-f]{64}$/);
    for (const [k, v] of [
      ["notes", "different"],
      ["fixtures", "oracle/fixtures/other"],
      ["allowed_hosts", ["example.org", "cdn.example.org"]],
      ["status", "retired"],
    ] as const)
      assert.equal(lockHash({ ...a, [k]: v }), h, k);
    assert.notEqual(lockHash({ ...a, name: "Another name" }), h);
  });

  const frozen: [string, number, (d: Doc) => void][] = [
    ["name", 1, (d) => (entry(d, 1)["name"] = "Cervinia snow report")],
    ["url", 1, (d) => (entry(d, 1)["url"] = "https://example.org/snow-report-2")],
    ["publisher", 1, (d) => (entry(d, 1)["publisher"] = "Cervino SpA")],
    ["tz", 1, (d) => (entry(d, 1)["tz"] = "Europe/Zurich")],
    ["day.ends_at", 1, (d) => (sub(entry(d, 1), "day")["ends_at"] = "07:00")],
    [
      "report.stamp_window",
      1,
      (d) => (sub(entry(d, 1), "report")["stamp_window"] = ["07:30", "10:00"]),
    ],
    ["report.stamp_kind added", 1, (d) => (sub(entry(d, 1), "report")["stamp_kind"] = "date-only")],
    ["units", 1, (d) => (entry(d, 1)["units"] = "mm")],
    ["decimal_comma", 1, (d) => (entry(d, 1)["decimal_comma"] = false)],
    ["markers", 1, (d) => (sub(entry(d, 1), "markers")["missing"] = ["-", "", "n/a"])],
    ["listing.quote", 1, (d) => (sub(entry(d, 1), "listing")["quote"] = "Neve fresca")],
    ["station.elevation_m", 7, (d) => (sub(entry(d, 7), "station")["elevation_m"] = 1700)],
    ["station.station_id", 7, (d) => (sub(entry(d, 7), "station")["station_id"] = "ZE2")],
    // v0.9 review additions
    ["resort", 1, (d) => (entry(d, 1)["resort"] = "Breuil-Cervinia")],
    ["region", 1, (d) => (entry(d, 1)["region"] = "Balkans")],
    ["resort_lat", 7, (d) => (entry(d, 7)["resort_lat"] = 46.0208)],
    ["resort_lon", 7, (d) => (entry(d, 7)["resort_lon"] = 7.7492)],
    ["resort_base_m", 7, (d) => (entry(d, 7)["resort_base_m"] = 1610)],
    ["resort_top_m", 7, (d) => (entry(d, 7)["resort_top_m"] = 3800)],
    ["endpoint", 1, (d) => (entry(d, 1)["endpoint"] = "https://example.org/api/v2/snow.json")],
    ["max_daily_mm lowered", 1, (d) => (entry(d, 1)["max_daily_mm"] = 1000)],
    ["publish_lag_min", 7, (d) => (entry(d, 7)["publish_lag_min"] = 160)],
    [
      "parser extract",
      1,
      (d) => (sub(sub(entry(d, 1), "parser"), "extract")["value"] = "$.report.new24"),
    ],
  ];
  for (const [label, id, fn] of frozen) {
    it(`a change to frozen ${label} of an enabled entry is refused`, () => {
      bad([`source ${id}`, "frozen"], changed(fn), lockFor(base()));
    });
  }

  it("backup_id is frozen, null included: adding, changing or removing it is refused", () => {
    // Locked without a backup, then a backup appears.
    const noBackup = changed((d) => drop(entry(d, 7), "backup_id"));
    bad(["source 7", "frozen"], base(), lockFor(noBackup));
    const nullBackup = changed((d) => (entry(d, 7)["backup_id"] = null));
    bad(["source 7", "frozen"], base(), lockFor(nullBackup));
    // Locked with backup 8, then removed or set to null.
    bad(["source 7", "frozen"], noBackup, lockFor(base()));
    bad(["source 7", "frozen"], nullBackup, lockFor(base()));
  });

  const free: [string, (d: Doc) => void][] = [
    [
      "allowed_hosts (endpoint host kept)",
      (d) => (entry(d, 1)["allowed_hosts"] = ["example.org", "cdn.example.org"]),
    ],
    ["notes", (d) => (entry(d, 1)["notes"] = "edited")],
    ["fixtures", (d) => (entry(d, 1)["fixtures"] = "oracle/fixtures/cervinia-report-v2")],
    ["fetch_at", (d) => (entry(d, 7)["fetch_at"] = ["09:00Z"])],
    ["status → retired", (d) => (entry(d, 1)["status"] = "retired")],
  ];
  for (const [label, fn] of free) {
    it(`a change to ${label} is accepted`, () => {
      assert.equal(ok(changed(fn), lockFor(base())).size, 4);
    });
  }
  it("allowed_hosts that drop the endpoint host are refused", () => {
    bad(
      ["source 1", "endpoint"],
      changed((d) => (entry(d, 1)["allowed_hosts"] = ["cdn.example.org"])),
      lockFor(base()),
    );
  });

  it("parser_hash is sha256 of the canonical JSON of the parser block", () => {
    // The test computes it independently; a lock with it loads, a different one is refused.
    assert.equal(ok(base(), lockFor(base())).size, 4);
    const lock = lockFor(base());
    lock.entries["1"]!.parser_hash = createHash("sha256")
      .update(JSON.stringify(entry(base(), 1)["parser"]))
      .digest("hex");
    assert.notEqual(
      lock.entries["1"]!.parser_hash,
      lockFor(base()).entries["1"]!.parser_hash,
      "precondition",
    );
    bad(["source 1", "parser_hash"], base(), lock);
  });
  it("a parser change is refused even when the lock's sha256 would allow it", () => {
    const d = changed(
      (x) => (sub(sub(entry(x, 1), "parser"), "extract")["unit"] = "$.report.units"),
    );
    const lock = lockFor(d);
    lock.entries["1"]!.parser_hash = lockFor(base()).entries["1"]!.parser_hash;
    bad(["source 1", "parser_hash"], d, lock);
  });

  it("a lock entry in the old format (max_daily_mm, backup_id) is refused", () => {
    const lock = lockFor(base()) as unknown as { version: 1; entries: Record<string, Obj> };
    lock.entries["1"] = { ...lock.entries["1"], max_daily_mm: 2000, backup_id: null };
    bad(["lock"], base(), lock as unknown as Lock);
  });
  it("a lock entry without parser_hash is refused", () => {
    const lock = lockFor(base()) as unknown as { version: 1; entries: Record<string, Obj> };
    drop(lock.entries["1"]!, "parser_hash");
    bad(["lock"], base(), lock as unknown as Lock);
  });
  it("a locked entry that vanished is refused", () => {
    const lock = lockFor(base());
    bad(
      ["lock", "1"],
      changed((d) => (d.sources = d.sources.filter((e) => e["id"] !== 1))),
      lock,
    );
  });
  it("an enabled entry missing from the lock is refused", () => {
    const lock = lockFor(base());
    drop(lock.entries, "1");
    bad(["source 1", "lock"], base(), lock);
  });
  it("a wrong hash in the lock is refused", () => {
    const lock = lockFor(base());
    lock.entries["1"]!.sha256 = "0".repeat(64);
    bad(["source 1", "frozen"], base(), lock);
  });
  it("a missing lock file is refused while entries are enabled", () => {
    bad(["lock"], base(), null);
  });
  it("a malformed lock file is refused", () => {
    bad(["lock"], base(), "{not json");
  });
});

describe("settlement: manual | auto (D38, §3.9, O23)", () => {
  /** Make entry `id` a manual source: no parser, no fetch_at, no report keys naming extract keys. */
  const manual = (d: Doc, id: number): true => {
    const e = entry(d, id);
    e["settlement"] = "manual";
    drop(e, "parser");
    drop(e, "fetch_at");
    const r = e["report"] as Obj | undefined;
    if (r !== undefined) {
      drop(r, "field");
      drop(r, "stamp");
    }
    return true;
  };

  it("every fixture entry is settlement: auto (guard)", () => {
    for (const e of base().sources) assert.equal(e["settlement"], "auto", String(e["id"]));
  });
  it("the loaded entries carry settlement: auto", () => {
    const m = ok(base());
    for (const id of [1, 7, 8, 12]) assert.equal(m.get(id)!.settlement, "auto");
  });

  it("a recording manual entry without parser loads", () => {
    const e = ok(changed((d) => manual(d, 12))).get(12)!;
    assert.equal(e.settlement, "manual");
    assert.equal(e.parser, undefined);
  });
  it("an enabled manual entry loads with parser_hash null in the lock", () => {
    const d = changed((x) => manual(x, 1));
    const lock = lockFor(d);
    assert.equal(lock.entries["1"]!.parser_hash, null);
    assert.equal(ok(d, lock).get(1)!.settlement, "manual");
  });
  it("an enabled manual entry with a non-null parser_hash in the lock is refused", () => {
    const d = changed((x) => manual(x, 1));
    const lock = lockFor(d);
    lock.entries["1"]!.parser_hash = parserHash(entry(base(), 1));
    bad(["source 1", "parser_hash"], d, lock);
  });
  it("an enabled auto entry with parser_hash null in the lock is refused", () => {
    const lock = lockFor(base());
    lock.entries["1"]!.parser_hash = null;
    bad(["source 1", "parser_hash"], base(), lock);
  });

  it("a missing settlement is refused", () => {
    bad(
      ["source 12", "missing key settlement"],
      changed((d) => drop(entry(d, 12), "settlement")),
    );
  });
  for (const v of ["Manual", "AUTO", "semi", "", true, null]) {
    it(`settlement ${JSON.stringify(v)} is refused`, () => {
      bad(
        ["source 12", "settlement"],
        changed((d) => (entry(d, 12)["settlement"] = v)),
      );
    });
  }
  it("manual with a parser block is refused", () => {
    bad(
      ["source 12", "parser"],
      changed((d) => {
        manual(d, 12);
        entry(d, 12)["parser"] = entry(base(), 12)["parser"];
      }),
    );
  });
  it("manual with fetch_at is refused", () => {
    bad(
      ["source 8", "fetch_at"],
      changed((d) => {
        manual(d, 8);
        entry(d, 8)["fetch_at"] = ["08:30Z"];
        manual(d, 7);
      }),
    );
  });
  it("auto without a parser block is refused", () => {
    bad(
      ["source 12", "parser"],
      changed((d) => drop(entry(d, 12), "parser")),
    );
  });

  it("manual entries are still validated: a forbidden host is refused", () => {
    bad(
      ["source 12", "forbidden host"],
      changed((d) => {
        manual(d, 12);
        entry(d, 12)["url"] = "https://www.snow-forecast.com/resorts/Snowbird";
      }),
    );
  });
  it("a manual D21 station keeps its pinned host", () => {
    const both = (d: Doc) => {
      manual(d, 7);
      manual(d, 8);
    };
    assert.equal(ok(changed(both)).get(7)!.settlement, "manual");
    bad(
      ["source 7"],
      changed((d) => {
        both(d);
        entry(d, 7)["endpoint"] = "https://example.org/zer.csv";
        entry(d, 7)["allowed_hosts"] = ["example.org"];
      }),
    );
  });

  it("a backup must have the same settlement as its primary", () => {
    bad(
      ["source 7", "backup_id"],
      changed((d) => manual(d, 8)),
    );
    bad(
      ["source 7", "backup_id"],
      changed((d) => manual(d, 7)),
    );
  });

  it("settlement is frozen: manual → auto on a locked entry is refused (a new id is needed)", () => {
    const lockedManual = lockFor(changed((d) => manual(d, 1)));
    bad(["source 1"], base(), lockedManual);
  });
  it("settlement is frozen: auto → manual on a locked entry is refused", () => {
    bad(
      ["source 1"],
      changed((d) => manual(d, 1)),
      lockFor(base()),
    );
  });
  it("lockHash covers settlement", () => {
    const a = entry(base(), 12);
    assert.notEqual(lockHash({ ...a, settlement: "manual" }), lockHash(a));
  });
});
