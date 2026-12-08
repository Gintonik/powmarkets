// docs/webapp.md §3.5: fetch Open-Meteo per market (≤ 2 requests per market per refresh, ≤ 1 request
// per second overall, 15 s timeout, no retry), store snapshots for 7 days, serve the newest.
import type { DatabaseSync } from "node:sqlite";
import { silentLogger, type Logger } from "../../common/src/log.ts";
import {
  forecastStatus,
  forecastUrls,
  previousBlend,
  summarizeForecast,
  type ForecastSummary,
} from "./forecast.ts";

const TIMEOUT_MS = 15_000;
const MIN_GAP_MS = 1_000;
const KEEP_S = 7 * 86_400;
const MAX_BODY = 4 * 1024 * 1024;

export interface ForecastTarget {
  marketId: bigint;
  point: { lat: number; lon: number; elevation_m: number | null };
  windowStart: number;
  windowEnd: number;
  thresholdMm: number;
  tz: string;
}

const EMPTY: ForecastSummary = {
  models: [],
  ensemble: null,
  blend_cm: null,
  moved_24h_cm: null,
  day_parts: [],
  steps: [],
};

export function createForecastStore(deps: {
  db: DatabaseSync;
  fetch: typeof globalThis.fetch;
  refreshS: number;
  now: () => number;
  logger?: Logger;
}) {
  const { db, refreshS, now } = deps;
  const logger = deps.logger ?? silentLogger;
  db.exec(`CREATE TABLE IF NOT EXISTS forecast_snapshots (
    market_id TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    payload TEXT NOT NULL,
    blend_cm INTEGER
  );
  CREATE INDEX IF NOT EXISTS forecast_snapshots_market ON forecast_snapshots(market_id, fetched_at);`);
  let lastRequestMs = 0;
  let lastOkAt: number | null = null;

  async function getJson(url: string): Promise<unknown> {
    const wait = lastRequestMs + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestMs = Date.now();
    const res = await deps.fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // §13 ruling 7: streamed with a hard cap; never buffered beyond MAX_BODY.
    if (!res.body) throw new Error("empty body");
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = (await reader.read()) as { done: boolean; value?: Uint8Array };
      if (done || !value) break;
      size += value.length;
      if (size >= MAX_BODY) {
        await reader.cancel().catch(() => undefined);
        throw new Error("response too large");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  }

  function newest(marketId: bigint): { fetched_at: number; payload: string } | undefined {
    return db
      .prepare(
        "SELECT fetched_at, payload FROM forecast_snapshots WHERE market_id = ? ORDER BY fetched_at DESC LIMIT 1",
      )
      .get(marketId.toString()) as { fetched_at: number; payload: string } | undefined;
  }

  function hasEnsemble(payload: string): boolean {
    try {
      return (JSON.parse(payload) as ForecastSummary).ensemble !== null;
    } catch {
      return false;
    }
  }

  /** Refreshes one market if due. Never throws (failures are logged and leave no snapshot). */
  async function refresh(t: ForecastTarget): Promise<void> {
    const nowS = Math.floor(now() / 1000);
    const last = newest(t.marketId);
    if (last && nowS - last.fetched_at < refreshS) return;
    const urls = forecastUrls(t.point, t.windowStart, t.windowEnd);
    let det: unknown;
    try {
      det = await getJson(urls.deterministic);
    } catch (e) {
      logger.warn("forecast_fetch_failed", {
        market_id: t.marketId,
        kind: "deterministic",
        error: e instanceof Error ? e.message.slice(0, 120) : "error",
      });
      return;
    }
    let ens: unknown = null;
    try {
      ens = await getJson(urls.ensemble);
    } catch (e) {
      logger.warn("forecast_fetch_failed", {
        market_id: t.marketId,
        kind: "ensemble",
        error: e instanceof Error ? e.message.slice(0, 120) : "error",
      });
      // A one-off ensemble failure must not replace a complete snapshot with one that has no range:
      // the chart needs the ensemble. Keep serving the last complete one (it turns stale after 3 refreshes)
      // and try again on the next pass, since this one stays due.
      if (last && hasEnsemble(last.payload)) return;
    }
    const snaps = db
      .prepare("SELECT fetched_at, blend_cm FROM forecast_snapshots WHERE market_id = ?")
      .all(t.marketId.toString()) as { fetched_at: number; blend_cm: number | null }[];
    const summary = summarizeForecast(det, ens, {
      windowStart: t.windowStart,
      windowEnd: t.windowEnd,
      thresholdMm: t.thresholdMm,
      tz: t.tz,
      nowS,
      previousBlendCm: previousBlend(
        snaps.map((s) => ({ fetchedAt: s.fetched_at, blendCm: s.blend_cm })),
        nowS,
      ),
    });
    if (summary.models.every((m) => m.total_cm === null)) {
      logger.warn("forecast_bad_data", { market_id: t.marketId });
      return;
    }
    db.prepare(
      "INSERT INTO forecast_snapshots (market_id, fetched_at, payload, blend_cm) VALUES (?, ?, ?, ?)",
    ).run(t.marketId.toString(), nowS, JSON.stringify(summary), summary.blend_cm);
    db.prepare("DELETE FROM forecast_snapshots WHERE market_id = ? AND fetched_at < ?").run(
      t.marketId.toString(),
      nowS - KEEP_S,
    );
    lastOkAt = nowS;
  }

  return {
    async refreshAll(targets: ForecastTarget[]): Promise<void> {
      for (const t of targets) {
        try {
          await refresh(t);
        } catch (e) {
          logger.warn("forecast_refresh_failed", {
            market_id: t.marketId,
            error: e instanceof Error ? e.name : "error",
          });
        }
      }
    },
    /** The route body: status, fetched_at and the newest summary. */
    view(marketId: bigint, hasPoint: boolean): Record<string, unknown> {
      const nowS = Math.floor(now() / 1000);
      const last = hasPoint ? newest(marketId) : undefined;
      const status = forecastStatus(last?.fetched_at ?? null, nowS, refreshS, hasPoint);
      const summary = last ? (JSON.parse(last.payload) as ForecastSummary) : EMPTY;
      return { status, fetched_at: last?.fetched_at ?? null, ...summary };
    },
    lastOkAt: (): number | null => lastOkAt,
  };
}

export type ForecastStore = ReturnType<typeof createForecastStore>;
