// Storm watch, step S1 (docs/components/storm-watch.md): prints the resorts we can settle (enabled entries of
// sources.yaml, grouped by `resort`) as a JSON array for scripts/storm-watch.py.
//
//   node oracle/tools/storm-watch/resorts.ts --sources <path>      (lock: sources.lock.json beside it)
//
// stdout: the JSON array and a newline, exit 0. A loadSources refusal: its message on stderr, nothing on
// stdout, exit 1. A bad command line: a message on stderr, exit 2.
import { dirname, join } from "node:path";
import { loadSources, type SourceEntry } from "../../src/sources.ts";

export interface WatchResort {
  resort: string;
  region: string;
  lat: number | null;
  lon: number | null;
  tz: string;
  source_ids: number[]; // ascending
  auto: boolean;
}

/**
 * Pure: the enabled entries grouped by `resort`. region and tz come from the lowest id; tz is the entry tz (the resort
 * zone), not day.tz (docs/components/storm-watch.md, Decision 15).
 */
export function resortsFromSources(entries: ReadonlyMap<number, SourceEntry>): WatchResort[] {
  const groups = new Map<string, SourceEntry[]>();
  for (const e of entries.values()) {
    if (e.status !== "enabled") continue;
    const group = groups.get(e.resort);
    if (group === undefined) groups.set(e.resort, [e]);
    else group.push(e);
  }
  const out: WatchResort[] = [];
  for (const [resort, group] of groups) {
    group.sort((a, b) => a.id - b.id);
    const first = group[0];
    if (first === undefined) continue;
    // coordinates: the lowest id that has both of them
    const located = group.find((e) => e.resort_lat !== undefined && e.resort_lon !== undefined);
    out.push({
      resort,
      region: first.region,
      lat: located?.resort_lat ?? null,
      lon: located?.resort_lon ?? null,
      tz: first.tz,
      source_ids: group.map((e) => e.id),
      auto: group.some((e) => e.kind === "station" && e.settlement === "auto"),
    });
  }
  return out;
}

function main(argv: string[]): number {
  if (argv.length !== 2 || argv[0] !== "--sources" || argv[1] === undefined || argv[1] === "") {
    process.stderr.write("usage: resorts.ts --sources <path>\n");
    return 2;
  }
  const sourcesPath = argv[1];
  try {
    const entries = loadSources(sourcesPath, join(dirname(sourcesPath), "sources.lock.json"));
    process.stdout.write(`${JSON.stringify(resortsFromSources(entries))}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
