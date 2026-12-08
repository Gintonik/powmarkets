// The most requests the recorder's own sources can make to one host in any rolling hour, for the station fetches
// (display-stations.ts hostHasRoom): the bookmarks get what the limit leaves after this and the spare.
//
// Depth sources: a round is run when the source was last tried before the latest :07 / :37 UTC slot, and the try that
// runs it is the new last try, so a source runs at most one round in each slot interval (DEPTH_SLOT_EVERY_MS) and a
// rolling hour touches at most DEPTH_ROUNDS_PER_HOUR of those intervals. A restart keeps that: the recorder seeds
// the last try of every depth source from its archive (display-recorder.ts), so a restart does not add a round in a
// slot that was already run (a source with nothing archived still runs at once). A round makes 1 request per source,
// 2 for a JMA source (JMA_ROUND_BACKS blocks), SWOB_HOURS for a SWOB source, 5 (MF_OBS_OFFSETS) for a Meteo-France
// obs source. Manual (display-parser) sources run on
// the schedule of schedule.ts: at most one fetch per quarter hour (QUARTER_MS, in a learned window; otherwise per
// hour) and the try that runs one is the new last try, so a rolling hour touches at most MANUAL_FETCHES_PER_HOUR of
// those intervals; a fetch makes as many requests as its parser lists. Redirect hops of the other sources and
// robots.txt requests are not counted here (robots.txt is not logged either); the station set stops bookmarks on a
// host for an hour after a redirect to a depth or manual request there.
import { JMA_ROUND_BACKS, MF_OBS_OFFSETS, SWOB_HOURS } from "./depth-snapshots.ts";
import { QUARTER_MS } from "./schedule.ts";
import { isSwobNetwork } from "./sources.ts";
import type { SourceEntry } from "./sources.ts";

const HOUR_MS = 3_600_000;
/** The :07 / :37 UTC slots of the depth rounds are this far apart (display-recorder.ts depthSlot). */
export const DEPTH_SLOT_EVERY_MS = 1_800_000;
/**
 * Depth rounds that can fall in one rolling hour: one per slot interval, and an hour touches its own two whole
 * intervals plus a part of one more (a window that starts mid-interval).
 */
export const DEPTH_ROUNDS_PER_HOUR = Math.ceil(HOUR_MS / DEPTH_SLOT_EVERY_MS) + 1;
/** Manual fetches that can fall in one rolling hour: one per quarter hour interval, 4 whole ones plus a part of one. */
export const MANUAL_FETCHES_PER_HOUR = Math.ceil(HOUR_MS / QUARTER_MS) + 1;

/** Requests one depth round of `src` makes. */
export function depthRequestsPerRound(src: Pick<SourceEntry, "station">): number {
  const network = src.station?.network;
  if (network === "jma-amedas") return JMA_ROUND_BACKS.length;
  if (isSwobNetwork(network)) return SWOB_HOURS;
  if (network === "meteofrance-obs") return MF_OBS_OFFSETS.length;
  return 1;
}

/**
 * Worst case of the requests per rolling hour the recorder's own sources make to `host`: the enabled DEPTH_GAIN
 * sources that are not manual ones, and the manual sources (`requests` per fetch), each on its allowed hosts.
 */
export function otherRequestsPerHour(
  host: string,
  sources: Iterable<SourceEntry>,
  manual: Iterable<{ src: Pick<SourceEntry, "id" | "allowed_hosts">; requests: number }>,
): number {
  let total = 0;
  const manualIds = new Set<number>();
  for (const m of manual) {
    manualIds.add(m.src.id);
    if (m.src.allowed_hosts.includes(host)) total += MANUAL_FETCHES_PER_HOUR * m.requests;
  }
  for (const src of sources)
    if (
      src.metric === "DEPTH_GAIN" &&
      src.status === "enabled" &&
      !manualIds.has(src.id) &&
      src.allowed_hosts.includes(host)
    )
      total += DEPTH_ROUNDS_PER_HOUR * depthRequestsPerRound(src);
  return total;
}
