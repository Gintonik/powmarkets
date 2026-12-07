// docs/oracle.md §20.30 with §13.3b: the display recorder's depth feed for an `avalanche-canada` DEPTH_GAIN source.
//  - a source WITHOUT consent is skipped (runtime guard: never a request to weather.prod.avalanche.ca);
//  - with consent: hourly (at :07 UTC), one request per station, the station's round URL (window ending at the hour),
//    allowed_hosts [the host], the consent flag passed to the fetcher; readings by the same reader (depth_now = the
//    newest valid reading);
//  - a response whose final_url is not the request URL, a body of another station, and a text value are skipped;
//  - the request cap: the attempt is recorded before sending, at most 2 per 60 minutes (rate_cap).
// Source 90 (manual, station 20) and 92 (manual, station 21) of test/helpers/avalanche-canada.ts, loaded by the real loader
// with consent; the no-consent copies are those loaded entries with `consent` removed (the loader would refuse them, so
// this is the runtime guard). The fake station answers with the real saved rows published by the fetch time.
// Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchRequest, RawResponse } from "../../../src/adapter.ts";
import { openArchive } from "../../../src/archive.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import type { FetchOutcome, Fetcher } from "../../../src/fetch.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { writeDepthSources, type Obj } from "../../helpers/depth.ts";
import {
  AV_ID,
  HOST,
  HOUR,
  MIN,
  avDoc,
  avEntry,
  parsedRows,
  FILE_DEFAULT,
  rawResponse,
  roundUrlOf,
  serveBody,
  utc,
} from "../../helpers/avalanche-canada.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const ID21 = 92;
const files = writeDepthSources(
  makeTmpDir("avcan-display-src"),
  avDoc([avEntry(), avEntry({ id: ID21, sid: "21" })]),
);
const ALL = loadSources(files.sources, files.lock);
const withConsent = (id: number): SourceEntry => {
  const e = ALL.get(id);
  assert.ok(e, `entry ${String(id)} loaded`);
  return e;
};
const withoutConsent = (id: number): SourceEntry => {
  const e = structuredClone(withConsent(id)) as unknown as Obj;
  Reflect.deleteProperty(e, "consent");
  return e as unknown as SourceEntry;
};

interface Call {
  url: string;
  allowedHosts: string[];
  at: number;
  consent: boolean | undefined;
}
/** The station answers station 20's rows to station 20's URL and rows relabelled 21 to station 21's URL. */
function answer(req: FetchRequest, at: number): RawResponse {
  const sid = /stations\/(\d+)\/measurements/.exec(req.url)?.[1] ?? "20";
  const body =
    sid === "20"
      ? serveBody(req.url, at)
      : serveBody(req.url, at).replaceAll('"stationId":20,', `"stationId":${sid},`);
  return rawResponse(body, req.url, at);
}
function rig(
  start: number,
  sources: Map<number, SourceEntry>,
  tweak: (r: RawResponse) => RawResponse = (r) => r,
  stateDir = makeTmpDir("avcan-display-state"),
) {
  const clock = { now: start };
  const calls: Call[] = [];
  const fetcher: Fetcher = {
    get(
      req: FetchRequest,
      allowedHosts: readonly string[],
      opts?: { consent?: boolean },
    ): Promise<FetchOutcome> {
      calls.push({
        url: req.url,
        allowedHosts: [...allowedHosts],
        at: clock.now,
        consent: opts?.consent,
      });
      return Promise.resolve({ ok: true, response: tweak(answer(req, clock.now)) });
    },
  };
  const feedDir = join(makeTmpDir("avcan-display-out"), "feed");
  const rec = createRecorder({
    stateDir,
    feedDir,
    sources,
    parsers: new Map(),
    display: new Map(
      [...sources.values()].map((s) => [
        s.id,
        { name: s.resort, place: s.resort, region: s.region },
      ]),
    ),
    markets: () => [],
    fetcher,
    now: () => clock.now,
  });
  return {
    calls,
    stateDir,
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feedText: (id: number) => readFileSync(join(feedDir, `${String(id)}.json`), "utf8"),
    close: () => {
      rec.close();
    },
  };
}

// 2026-12-05 08:30Z .. 10:50Z: inside the saved rows (newest 10:00Z), away from any date change
const START = utc(2026, 12, 5, 8, 30);
const END = utc(2026, 12, 5, 10, 50);

describe("§20.30 display recorder: a source without consent is skipped", () => {
  it("over 2 h 20 min of ticks: not one request to the API", async () => {
    const r = rig(START, new Map([[AV_ID, withoutConsent(AV_ID)]]));
    await r.runTo(END);
    assert.deepEqual(
      r.calls.map((c) => c.url),
      [],
    );
    r.close();
  });
  it("beside a consented source: only the consented station (20) is requested, never station 21", async () => {
    const r = rig(
      START,
      new Map([
        [AV_ID, withConsent(AV_ID)],
        [ID21, withoutConsent(ID21)],
      ]),
    );
    await r.runTo(END);
    assert.ok(r.calls.length > 0, "station 20 was requested");
    for (const c of r.calls) assert.ok(c.url.includes("/stations/20/"), c.url);
    r.close();
  });
});

describe("§20.30 display recorder with consent: hourly, one request per station, the round URL", () => {
  it("every request is the station's window URL ending at the request hour, allowed_hosts [host], consent true", async () => {
    const r = rig(START, new Map([[AV_ID, withConsent(AV_ID)]]));
    await r.runTo(END);
    assert.ok(r.calls.length >= 2, `only ${String(r.calls.length)} requests in 2 h 20 min`);
    for (const c of r.calls) {
      assert.equal(c.url, roundUrlOf(20, c.at));
      assert.deepEqual(c.allowedHosts, [HOST]);
      assert.equal(c.consent, true);
    }
    r.close();
  });
  it("hourly at :07 UTC: at most one request per UTC hour per station, and one in each full hour", async () => {
    const r = rig(START, new Map([[AV_ID, withConsent(AV_ID)]]));
    await r.runTo(END);
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
      assert.equal(new Date(c.at).getUTCMinutes() >= 7, true, new Date(c.at).toISOString());
    }
    for (const [h, n] of perHour) assert.equal(n, 1, new Date(h).toISOString());
    for (const h of [9, 10])
      assert.ok(perHour.has(utc(2026, 12, 5, h)), `no request in ${String(h)}Z`);
    r.close();
  });
  it("two stations: one request each per hour", async () => {
    const r = rig(
      START,
      new Map([
        [AV_ID, withConsent(AV_ID)],
        [ID21, withConsent(ID21)],
      ]),
    );
    await r.runTo(END);
    for (const sid of ["20", "21"]) {
      const perHour = new Map<number, number>();
      for (const c of r.calls.filter((x) => x.url.includes(`/stations/${sid}/`))) {
        const h = Math.floor(c.at / HOUR) * HOUR;
        perHour.set(h, (perHour.get(h) ?? 0) + 1);
      }
      for (const n of perHour.values()) assert.equal(n, 1, sid);
      assert.ok(perHour.size >= 2, sid);
    }
    r.close();
  });
  it("depth_now = the newest saved reading published at the last request (cm x 10 of the real row)", async () => {
    const r = rig(START, new Map([[AV_ID, withConsent(AV_ID)]]));
    await r.runTo(END);
    const last = r.calls.at(-1)!;
    const rows = parsedRows(FILE_DEFAULT)
      .filter((x) => Date.parse(x["measurementDateTime"] as string) <= last.at - 45 * MIN)
      .sort((a, b) =>
        (a["measurementDateTime"] as string).localeCompare(b["measurementDateTime"] as string),
      );
    const newest = rows.at(-1)!;
    const f = JSON.parse(r.feedText(AV_ID)) as Obj;
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], {
      mm: (newest["snowHeight"] as number) * 10,
      at: newest["measurementDateTime"],
    });
    r.close();
  });
});

describe("§20.30 display recorder: responses that are not the station's own are skipped", () => {
  const none = (f: Obj): void => {
    assert.ok(
      f["depth_now"] === undefined || f["depth_now"] === null,
      JSON.stringify(f["depth_now"]),
    );
  };
  it("a response whose final_url is another station's URL (a redirect): no depth_now", async () => {
    const r = rig(START, new Map([[AV_ID, withConsent(AV_ID)]]), (x) => ({
      ...x,
      final_url: x.url.replace("/stations/20/", "/stations/21/"),
    }));
    await r.runTo(END);
    assert.ok(r.calls.length >= 2);
    none(JSON.parse(r.feedText(AV_ID)) as Obj);
    r.close();
  });
  it("a body of another station (rows with stationId 21) answered to the station 20 URL: no depth_now", async () => {
    const r = rig(START, new Map([[AV_ID, withConsent(AV_ID)]]), (x) =>
      rawResponse(
        Buffer.from(x.body).toString("utf8").replaceAll('"stationId":20,', '"stationId":21,'),
        x.url,
        x.fetched_at_ms,
      ),
    );
    await r.runTo(END);
    assert.ok(r.calls.length >= 2);
    none(JSON.parse(r.feedText(AV_ID)) as Obj);
    r.close();
  });
  it("a body that is not application/json (text/plain, text/html, none): no depth_now", async () => {
    for (const contentType of ["text/plain", "text/html; charset=utf-8", "application/jsonx", ""]) {
      const r = rig(START, new Map([[AV_ID, withConsent(AV_ID)]]), (x) => ({
        ...rawResponse(Buffer.from(x.body).toString("utf8"), x.url, x.fetched_at_ms, {
          contentType,
        }),
      }));
      await r.runTo(END);
      assert.ok(r.calls.length >= 2, contentType);
      none(JSON.parse(r.feedText(AV_ID)) as Obj);
      r.close();
    }
  });
  it("a body with a text snowHeight in every row: no depth_now", async () => {
    const r = rig(START, new Map([[AV_ID, withConsent(AV_ID)]]), (x) =>
      rawResponse(
        Buffer.from(x.body)
          .toString("utf8")
          .replace(/"snowHeight":(\d+)/g, '"snowHeight":"$1"'),
        x.url,
        x.fetched_at_ms,
      ),
    );
    await r.runTo(END);
    none(JSON.parse(r.feedText(AV_ID)) as Obj);
    r.close();
  });
});

describe("§20.30 display recorder: the request cap (2 attempts per station in 60 minutes), attempt written first", () => {
  it("the attempt is on record in the archive when the request is sent", async () => {
    const stateDir = makeTmpDir("avcan-cap-before");
    const clock = { now: START };
    let seen: number | null | undefined;
    const fetcher: Fetcher = {
      get(req: FetchRequest): Promise<FetchOutcome> {
        const probe = openArchive(stateDir);
        seen = probe.lastAttemptMs(AV_ID);
        probe.close();
        return Promise.resolve({ ok: true, response: answer(req, clock.now) });
      },
    };
    const rec = createRecorder({
      stateDir,
      feedDir: join(makeTmpDir("avcan-cap-feed"), "feed"),
      sources: new Map([[AV_ID, withConsent(AV_ID)]]),
      parsers: new Map(),
      display: new Map([[AV_ID, { name: "x", place: "x", region: "x" }]]),
      markets: () => [],
      fetcher,
      now: () => clock.now,
    });
    await rec.tick();
    assert.ok(seen !== undefined && seen !== null, "no attempt recorded when the request was sent");
    rec.close();
  });
  it("2 attempts on record within the hour: the next hourly slot is refused (rate_cap), nothing sent; later it fetches again", async () => {
    const stateDir = makeTmpDir("avcan-cap-two");
    const a = openArchive(stateDir);
    assert.equal(
      a.tryAttempt(AV_ID, utc(2026, 12, 5, 8, 50), utc(2026, 12, 5, 8, 50), HOUR, 2),
      true,
    );
    assert.equal(
      a.tryAttempt(AV_ID, utc(2026, 12, 5, 8, 55), utc(2026, 12, 5, 8, 55), HOUR, 2),
      true,
    );
    a.close();
    const r = rig(utc(2026, 12, 5, 9), new Map([[AV_ID, withConsent(AV_ID)]]), (x) => x, stateDir);
    await r.runTo(utc(2026, 12, 5, 9, 55));
    assert.deepEqual(
      r.calls.map((c) => new Date(c.at).toISOString()),
      [],
      "sent inside the cap",
    );
    await r.runTo(utc(2026, 12, 5, 10, 50));
    assert.ok(r.calls.length >= 1, "never fetched again");
    r.close();
  });
});
