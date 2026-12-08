// The rows of one Meteo-France round, from the archive (docs/oracle.md §20.22 rulings 10 and 12). A round is made of
// the accepted answer of each hour of the anchor window, some fetched in an earlier slot of the same local day: the
// newest reading, else the newest answer without one (`sss: null`, `[]`, a record for another time); a failed call
// or a refused body is never in it. The checker service builds a round this way as it fetches; the crash re-ingest
// (pins.ts) and the evidence bundle (signer/evidence.ts) rebuild exactly the same set from the archived rows, so all
// three agree on the fetch ids a round used. Pure apart from reading the archive.
import type { RawResponse } from "./adapter.ts";
import type { Archive, FetchRow } from "./archive.ts";
import {
  meteofranceObsClassify,
  meteofranceObsPick,
  meteofranceObsSlotIsFinal,
} from "./depth-snapshots.ts";
import type { MeteofranceObsCandidate } from "./depth-snapshots.ts";

export interface MeteofranceObsRound {
  /** The accepted answers in URL order (oldest hour first). */
  members: (MeteofranceObsCandidate<RawResponse> & { row: FetchRow })[];
  /**
   * The capture of the round: the latest fetch of this slot (any answer) or of a member; a slot with an attempt is
   * captured at the slot itself at least (finality follows the slot: a final round whose every call failed with no
   * response still counts as made).
   */
  capture_ms: number;
  /**
   * The row that carries the round's parse (a row of this slot if there is one), or undefined. Undefined too when the
   * slot is tainted: any row or attempt of the slot has a bad clock check, so the live checker refused the round and
   * no re-ingest or evidence bundle may pin it (a bad-clock slot never pins, §20.22 round 3).
   */
  first: { id: number; row: FetchRow } | undefined;
}

/**
 * The round of `slotMs` (its `urls` from the engine) as it stood when the slot's last row was archived: candidates
 * are the source's rows up to that row, status 200, body present, and a clock that was good (a row with clock_ok
 * false never joins a round: its hour is asked again, ruling 10). One function for the checker, the crash re-ingest
 * and the evidence bundle, so the three cannot drift. Everything it reads is in the archive (rows, attempts and their
 * clock checks): a pin the live checker makes from a round is one the re-ingest and the evidence bundle rebuild
 * identically, so the checker never publishes a pin its evidence cannot back (a slot with no attempt on file is
 * never ingested live, §20.22 round 6).
 */
export function meteofranceObsRoundFor(
  archive: Archive,
  sourceId: number,
  stationId: string,
  tz: string,
  slotMs: number,
  urls: readonly string[],
): MeteofranceObsRound {
  const rows = archive.listFetches(sourceId);
  // the round as it stood when the slot's last row was archived; a slot that has no row (every call failed with no
  // response) sees every row of the earlier slots
  let maxId = -1;
  for (const r of rows) if (r.slot_ms !== null && r.slot_ms <= slotMs && r.id > maxId) maxId = r.id;
  const want = new Set(urls);
  const cands: (MeteofranceObsCandidate<RawResponse> & { row: FetchRow })[] = [];
  for (const r of rows) {
    if (
      r.id > maxId ||
      !want.has(r.url) ||
      r.status !== 200 ||
      r.body_deleted_at_ms !== null ||
      r.clock_ok === false
    )
      continue;
    const body = archive.readBody(r.body_sha256);
    if (body === null) continue;
    const response: RawResponse = {
      url: r.url,
      final_url: r.final_url,
      status: r.status,
      headers: r.headers,
      body,
      body_sha256: r.body_sha256,
      fetched_at_ms: r.fetched_at_ms,
    };
    const atFinal = meteofranceObsSlotIsFinal(tz, r.slot_ms ?? slotMs);
    cands.push({
      id: r.id,
      response,
      kind: meteofranceObsClassify(stationId, response, atFinal),
      row: r,
    });
  }
  const members = meteofranceObsPick(urls, cands).map((m) => {
    const c = cands.find((x) => x.id === m.id);
    return c as MeteofranceObsCandidate<RawResponse> & { row: FetchRow };
  });
  let capture = 0;
  for (const m of members) capture = Math.max(capture, m.row.fetched_at_ms);
  for (const r of rows) if (r.slot_ms === slotMs) capture = Math.max(capture, r.fetched_at_ms);
  if (archive.hasAttempt(sourceId, slotMs)) capture = Math.max(capture, slotMs);
  // The row that carries the round's parse, in this order: a member fetched in this slot, else any row of this slot
  // (a refused or failed-http one), else a member whose parse is this round's (same capture), else a member without a
  // parse (a final round that added nothing). A row that carries the parse of ANOTHER round (another capture: the
  // 11:00 round) is never chosen, so a final round never overwrites it.
  const own = (r: FetchRow): boolean => {
    if (r.clock_ok === false) return false; // a bad-clock row never carries a round
    const p = r.parse;
    return p === null || !p.ok || p.depth === undefined || p.depth.capture_ms === capture;
  };
  // a clock_bad gap over the slot is the trace of a late bad clock whose mark in the attempts could not be written
  const tainted =
    rows.some((r) => r.slot_ms === slotMs && r.clock_ok === false) ||
    archive.attemptClockBad(sourceId, slotMs) ||
    archive
      .gaps(sourceId)
      .some((g) => g.reason === "clock_bad" && g.from_ms < slotMs && g.to_ms >= slotMs);
  const first = tainted
    ? undefined
    : (members.find((m) => m.row.slot_ms === slotMs && own(m.row))?.row ??
      rows.find((r) => r.slot_ms === slotMs && own(r)) ??
      members.find((m) => m.row.parse?.ok === true && own(m.row))?.row ??
      members.find((m) => m.row.parse === null && own(m.row))?.row);
  return {
    members,
    capture_ms: capture,
    first: first === undefined ? undefined : { id: first.id, row: first },
  };
}

/**
 * The responses of a round as the engine reads them: the round is captured at its LATEST fetch (the slot's, even when
 * its answers were refused or failed), so the final 13:00 round is recognised as final (ruling 10). Only the last
 * response is stamped with that time (a copy; the stored rows are untouched).
 */
export function meteofranceObsRoundInput(
  responses: readonly RawResponse[],
  captureMs: number,
): RawResponse[] {
  return responses.map((r, i) =>
    i === responses.length - 1 ? { ...r, fetched_at_ms: Math.max(r.fetched_at_ms, captureMs) } : r,
  );
}
