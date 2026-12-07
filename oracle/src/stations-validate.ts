// The sandboxed validator of `sync-stations` (docs/oracle.md §21.5 step 2): run as pow-display under the recorder's
// whole hardening block, on the root-owned staging folder `/var/lib/pow-display-stations/.staging-<n>`. It reads the
// RELEASE's formats, sources.yaml, lock and regions.yaml, runs the §21.4 checks (stations.ts) on every staged
// `9nnnnn.json` and prints one verdict per file:
//   ok <file> <sha256>
//   refused <file>: <reason>: <detail>
//   warning <file>: <detail>           (then also an ok line: an unreachable robots.txt is not a refusal)
// Root never parses bookmark JSON and never talks to the network: this does. Display only (O42): no pins, settle or
// signer code. Entry: `display-recorder-main.js --validate-stations <staging dir>`.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFetcher,
  createPinnedFetch,
  memoryRobotsCache,
  robotsAllowed,
  systemLookup,
} from "./fetch.ts";
import type { FetchFn, LookupFn } from "./fetch.ts";
import { loadSources } from "./sources.ts";
import {
  checkBookmark,
  expectedDataUrl,
  probeUrl,
  loadFormats,
  retiredIds,
  safeText,
} from "./stations.ts";
import type { Bookmark } from "./stations.ts";

export interface ValidateDeps {
  fetchFn?: FetchFn;
  lookup?: LookupFn;
  now?: () => number;
  log?: (line: string) => void;
}

const MAX_FILES = 400;

/** Runs the validator on `dir`; returns the exit code (0 even when files are refused; 2 on a setup failure). */
export async function validateStations(
  dir: string,
  env: Record<string, string | undefined>,
  deps: ValidateDeps = {},
): Promise<number> {
  const out = deps.log ?? ((l: string): void => void process.stdout.write(`${l}\n`));
  const log = (l: string): void => {
    out(safeText(l, 200));
  };
  try {
    const oracle = fileURLToPath(new URL("../../../", import.meta.url)); // <release>/oracle/ (from dist/oracle/src)
    const formats = loadFormats(env["RECORDER_FORMATS_DIR"] ?? join(oracle, "station-formats"));
    const sources = loadSources(
      env["RECORDER_SOURCES"] ?? join(oracle, "sources.yaml"),
      env["RECORDER_SOURCES_LOCK"] ?? join(oracle, "sources.lock.json"),
    );
    const now = deps.now ?? ((): number => Date.now());
    const cache = memoryRobotsCache();
    const fetcher = createFetcher({
      fetch: deps.fetchFn ?? createPinnedFetch(systemLookup),
      lookup: deps.lookup ?? systemLookup,
      robots: cache,
      now,
    });

    const retired = new Set<number>();
    const rp = join(dir, "retired.json");
    if (existsSync(rp)) {
      // an unusable retired.json would let a retired id come back: the whole sync refuses (nothing installed)
      let ids: number[] | string;
      try {
        ids = lstatSync(rp).isFile() ? retiredIds(readFileSync(rp, "utf8")) : "not a regular file";
      } catch (e) {
        ids = e instanceof Error ? e.message : String(e);
      }
      if (typeof ids === "string") {
        log(`error: retired.json is unusable (${ids}): nothing is installed`);
        return 2;
      }
      for (const id of ids) retired.add(id);
    }

    // robots.txt per host, once: the verdict for a path
    const robots = new Map<string, { body: string | null; why: string | null }>();
    const robotsFor = async (
      host: string,
    ): Promise<{ body: string | null; why: string | null }> => {
      const have = robots.get(host);
      if (have !== undefined) return have;
      // fetch.ts reads robots.txt into the cache before every request, so the cached entry is the answer even when
      // the request itself is refused (a robots.txt that disallows everything also disallows /robots.txt)
      await fetcher.get({ url: `https://${host}/robots.txt` }, [host]);
      const e = cache.get(host);
      let r: { body: string | null; why: string | null };
      if (e === undefined) r = { body: null, why: "no answer" };
      else if (e.status === 200) r = { body: e.body, why: null };
      else if (e.status >= 400 && e.status <= 499) r = { body: "", why: null };
      else r = { body: null, why: e.error ?? `status ${String(e.status)}` };
      robots.set(host, r);
      return r;
    };

    const names = readdirSync(dir)
      .filter((n) => /^9[0-9]{5}\.json$/.test(n))
      .sort();
    if (names.length > MAX_FILES) {
      log(
        `error: ${String(names.length)} files in the staging folder (limit ${String(MAX_FILES)})`,
      );
      return 2;
    }
    const accepted: Bookmark[] = [];
    for (const name of names) {
      const p = join(dir, name);
      if (!lstatSync(p).isFile()) {
        log(`refused ${name}: name: not a regular file`);
        continue;
      }
      const bytes = new Uint8Array(readFileSync(p));
      const v = checkBookmark(bytes, {
        file: name,
        formats,
        sourceIds: new Set(sources.keys()),
        retired,
        accepted,
        settleHashes: new Map(),
      });
      if (!v.ok) {
        log(`refused ${name}: ${v.reason}: ${v.detail}`);
        continue;
      }
      const f = formats.get(v.bookmark.format);
      let warn: string | null = null;
      if (f !== undefined) {
        const url = new URL(probeUrl(expectedDataUrl(f, v.bookmark.station_id)));
        const r = await robotsFor(url.hostname);
        if (r.body === null) warn = `robots: robots.txt unreachable (${r.why ?? "unknown"})`;
        else if (!robotsAllowed(r.body, url.pathname + url.search)) {
          log(
            `refused ${name}: robots: robots.txt disallows ${url.pathname} for the oracle's user agent`,
          );
          continue;
        }
      }
      if (warn !== null) log(`warning ${name}: ${warn}`);
      accepted.push(v.bookmark);
      log(`ok ${name} ${v.sha256}`);
    }
    return 0;
  } catch (e) {
    log(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}
