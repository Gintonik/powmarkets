// D39, display-parsers.ts: oracle/display-parsers.yaml (docs/oracle.md §13.3a). Keyed by a MANUAL, enabled
// source id; a parser block in the auto format; refused like an auto entry would be; endpoint host inside the
// source's allowed_hosts; unknown keys refused; not in the lock and never touching sources.yaml fields.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { parserFor } from "../../../src/adapter.ts";
import { effectiveEntry, loadDisplayParsers } from "../../../src/display-parsers.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import {
  AUTO,
  manualOf,
  manualSources,
  parserBlock,
  parsersYaml,
  writeParsers,
} from "../../helpers/display-recorder.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { recorded } from "../../helpers/readers-r2b.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const load = (text: string, sources = manualSources()) =>
  loadDisplayParsers(writeParsers(text), { sources });
function refused(text: string, re: RegExp, sources = manualSources()): void {
  assert.throws(
    () => load(text, sources),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /^config: display-parsers/);
      assert.match(e.message, re);
      return true;
    },
  );
}
const SB = (): Record<string, unknown> => parserBlock(AUTO.snowbird());

describe("display-parsers: a valid file", () => {
  it("loads the four manual sources with their former auto parsers", () => {
    const m = load(parsersYaml());
    assert.deepEqual(
      [...m.keys()].sort((a, b) => a - b),
      [100, 101, 117, 200],
    );
    const sb = m.get(101)!;
    assert.equal(sb.source_id, 101);
    assert.equal(sb.endpoint, AUTO.snowbird().endpoint);
    assert.deepEqual(sb.parser, AUTO.snowbird().parser);
    assert.deepEqual(sb.report, { field: "value", stamp: "stamp" });
    assert.deepEqual(m.get(200)!.fetch_at, AUTO.zer().fetch_at);
  });

  it("effectiveEntry: an auto copy; the frozen report keys stay the source's", () => {
    const sources = manualSources();
    const m = load(parsersYaml(), sources);
    const src = sources.get(101)!;
    const e = effectiveEntry(src, m.get(101)!);
    assert.equal(e.settlement, "auto");
    assert.deepEqual(e.parser, AUTO.snowbird().parser);
    assert.deepEqual(e.report, { ...src.report, field: "value", stamp: "stamp" });
    assert.equal(e.id, 101);
    assert.equal(src.settlement, "manual", "the source entry itself is not changed");
    assert.equal(src.parser, undefined);
    // The effective entry parses the real recording exactly as the R2b automatic entry did.
    assert.deepEqual(parserFor(e)!.parse(e, [recorded("snowbird-report").raw]), {
      ok: true,
      days: [{ day: "2026-11-30", mm: 0, final: true, stamp: "2026-11-30 05:30:00" }],
      stamp: "2026-11-30 05:30:00",
    });
    assert.deepEqual(effectiveEntry(sources.get(200)!, m.get(200)!).fetch_at, ["08:30Z", "12:30Z"]);
  });

  it("needs no lock file and writes nothing next to the YAML", () => {
    const p = writeParsers(parsersYaml());
    loadDisplayParsers(p, { sources: manualSources() });
    assert.deepEqual(readdirSync(dirname(p)), ["display-parsers.yaml"]);
  });

  it("an endpoint on another allowed host of the source is accepted and used", () => {
    const ep = "https://www.snowbird.com/agent-friendly/snow-reports";
    const m = load(parsersYaml({ "101": { ...SB(), endpoint: ep } }));
    assert.equal(m.get(101)!.endpoint, ep);
    assert.equal(effectiveEntry(manualSources().get(101)!, m.get(101)!).endpoint, ep);
  });
});

describe("display-parsers: refusals", () => {
  it("an automatic source id", () => {
    const s = manualSources();
    s.set(101, { ...AUTO.snowbird(), status: "enabled" });
    refused(parsersYaml(), /101.*manual|manual.*101/, s);
  });
  it("a manual source that is not enabled (recording, retired)", () => {
    for (const status of ["recording", "retired"] as const) {
      const s = manualSources();
      s.set(101, manualOf(AUTO.snowbird(), { status }));
      refused(parsersYaml(), /enabled/, s);
    }
  });
  it("an id that is not a source, or not decimal", () => {
    refused(parsersYaml({ "999": SB() }), /999/);
    refused(parsersYaml({ "0x65": SB() }), /0x65/);
    refused(parsersYaml({ "0101": SB() }), /0101/);
  });
  it("an endpoint host outside the source's allowed_hosts, or not https", () => {
    refused(
      parsersYaml({ "101": { ...SB(), endpoint: "https://evil.example.org/x" } }),
      /allowed_hosts/,
    );
    refused(
      parsersYaml({ "101": { ...SB(), endpoint: "https://api.alta.com/x" } }),
      /allowed_hosts/,
    );
    refused(parsersYaml({ "101": { ...SB(), endpoint: "http://api.snowbird.com/x" } }), /101/);
  });
  it("unknown keys at every level", () => {
    refused(parsersYaml({ "101": { ...SB(), notes: "x" } }), /notes/);
    refused(
      parsersYaml({ "101": { ...SB(), report: { field: "value", stamp: "stamp", tz: "UTC" } } }),
      /tz/,
    );
    refused(parsersYaml({ "101": { ...SB(), status: "enabled" } }), /status/);
    refused(parsersYaml().replace("version: 1", "version: 1\nextra: 1"), /extra/);
    refused(parsersYaml().replace("version: 1", "version: 2"), /version/);
  });
  it("a missing parser block", () => {
    refused(parsersYaml({ "101": { report: { field: "value", stamp: "stamp" } } }), /parser/);
  });
  it("an unknown or unregistered engine", () => {
    for (const engine of ["nope@1", "csv-columns@1"])
      refused(parsersYaml({ "101": { parser: { engine, extract: {} } } }), /engine/);
  });
  it("an extract the engine refuses (unanchored pattern)", () => {
    const b = SB();
    const p = structuredClone(b.parser) as {
      engine: string;
      extract: { value: { pattern: string } };
    };
    p.extract.value.pattern = "24 Hour Total: (\\S*) inches";
    refused(parsersYaml({ "101": { ...b, parser: p } }), /extract/);
  });
  it("report.field / report.stamp not naming an extract key", () => {
    refused(
      parsersYaml({ "101": { ...SB(), report: { field: "amount", stamp: "stamp" } } }),
      /report|field/,
    );
  });
  it("fetch_at on a resort page; no fetch_at on a history station", () => {
    refused(parsersYaml({ "101": { ...SB(), fetch_at: ["08:30Z"] } }), /fetch_at/);
    const z = parserBlock(AUTO.zer());
    delete z.fetch_at;
    refused(parsersYaml({ "200": z }), /fetch_at/);
  });
  it("a D21 station with another network's engine or field", () => {
    const z = parserBlock(AUTO.zer());
    refused(
      parsersYaml({
        "200": { ...z, parser: { engine: "geosphere-klima@1", extract: { field: "shneu_manu" } } },
      }),
      /engine|extract/,
    );
    refused(
      parsersYaml({
        "200": { ...z, parser: { engine: "meteoswiss-nime@1", extract: { field: "hto000d0" } } },
      }),
      /extract|field/,
    );
  });
  it("YAML tags are refused", () => {
    refused(parsersYaml().replace("version: 1", "version: !!int 1"), /tag|YAML/i);
  });
  it("loadDisplayParsers never accepts a parser for a source it cannot see as manual (O23 both ways)", () => {
    const s = new Map<number, SourceEntry>([[101, manualSources().get(101)!]]);
    refused(parsersYaml(), /100|117|200/, s);
  });
});
