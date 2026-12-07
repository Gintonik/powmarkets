import { homedir } from "node:os";
import { join } from "node:path";
import { checkLogLevel } from "../../common/src/log.ts";
import { repoRoot } from "../../common/src/paths.ts";
import { RefusalError } from "../../common/src/refusal.ts";

/** docs/webapp.md §7. */
export interface WebSettings {
  rpcUrl: string | undefined;
  configPath: string;
  idlPath: string;
  logLevel: string;
  host: string;
  port: number;
  origin: string;
  trustProxy: boolean;
  sourcesPath: string;
  displayPath: string;
  regionsPath: string;
  /** Directory of the oracle's snow-so-far feed files (`WEB_FEED_DIR`, §3.7). */
  feedDir: string;
  /** Directory of the display recorder's feed for hand-settled sources (`WEB_FEED_DISPLAY_DIR`, D39). */
  feedDisplayDir: string;
  dbDir: string;
  pollS: number;
  indexer: boolean;
  indexS: number;
  indexRps: number;
  openMeteo: boolean;
  forecastRefreshS: number;
  relayEnabled: boolean;
  blockedWordsPath: string;
  /** Market ids kept off the lists (services/web/data/hidden-markets.txt). */
  hiddenMarketsPath: string;
}

const ORIGIN_RE = /^(https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1:[0-9]{1,5})$/;

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

function flag(env: Record<string, string | undefined>, name: string, dflt: boolean): boolean {
  const v = nonEmpty(env[name]);
  if (v === undefined) return dflt;
  if (v !== "0" && v !== "1") throw new RefusalError("env", `${name} must be unset, 0 or 1`);
  return v === "1";
}

function intIn(
  env: Record<string, string | undefined>,
  name: string,
  dflt: number,
  min: number,
  max: number,
): number {
  const v = nonEmpty(env[name]);
  if (v === undefined) return dflt;
  if (!/^[0-9]{1,9}$/.test(v)) throw new RefusalError("env", `${name} must be an integer`);
  const n = Number(v);
  if (n < min || n > max) throw new RefusalError("env", `${name} must be ${min}..${max}`);
  return n;
}

/** Defaults and ranges exactly docs/webapp.md §7. Any invalid value → RefusalError("env"). */
export function parseWebEnv(env: Record<string, string | undefined>): WebSettings {
  const host = nonEmpty(env.WEB_HOST) ?? "127.0.0.1";
  if (host !== "127.0.0.1")
    throw new RefusalError("env", "WEB_HOST must be 127.0.0.1 (pow-web binds loopback only)");
  const port = intIn(env, "WEB_PORT", 8789, 0, 65_535);
  const origin = env.WEB_ORIGIN;
  if (origin === undefined || !ORIGIN_RE.test(origin))
    throw new RefusalError(
      "env",
      "WEB_ORIGIN must be https://<host> (lowercase, no port or path) or http://127.0.0.1:<port>",
    );
  if (origin.startsWith("http://") && Number(origin.slice(origin.lastIndexOf(":") + 1)) > 65_535)
    throw new RefusalError("env", "WEB_ORIGIN port out of range");
  const logLevel = checkLogLevel(env.LOG_LEVEL);
  const trustProxy = flag(env, "WEB_TRUST_PROXY", false);
  // §13 ruling 6: behind Caddy (an https origin) the client IP comes only from X-Forwarded-For.
  if (origin.startsWith("https://") && !trustProxy)
    throw new RefusalError("env", "an https WEB_ORIGIN requires WEB_TRUST_PROXY=1");
  const pollS = intIn(env, "WEB_POLL_S", 10, 5, 60);
  const indexer = flag(env, "WEB_INDEXER", true);
  const indexS = intIn(env, "WEB_INDEX_S", 20, 10, 300);
  const indexRps = intIn(env, "WEB_INDEX_RPS", 5, 1, 20);
  const openMeteo = flag(env, "WEB_OPEN_METEO", true);
  const forecastRefreshS = intIn(env, "WEB_FORECAST_REFRESH_S", 3600, 900, 21_600);
  const relayEnabled = flag(env, "WEB_RELAY_ENABLED", false);

  const root = repoRoot();
  return {
    rpcUrl: env.RPC_URL,
    configPath: nonEmpty(env.POW_CONFIG) ?? join(root, "config/devnet.json"),
    idlPath: nonEmpty(env.POW_IDL) ?? join(root, "target/idl/pow_markets.json"),
    logLevel,
    host,
    port,
    origin,
    trustProxy,
    sourcesPath: nonEmpty(env.WEB_SOURCES) ?? join(root, "oracle/sources.yaml"),
    displayPath: nonEmpty(env.WEB_DISPLAY) ?? join(root, "oracle/display.yaml"),
    regionsPath: nonEmpty(env.WEB_REGIONS) ?? join(root, "config/regions.yaml"),
    feedDir: nonEmpty(env.WEB_FEED_DIR) ?? "/var/lib/pow-oracle-feed",
    feedDisplayDir: nonEmpty(env.WEB_FEED_DISPLAY_DIR) ?? "/var/lib/pow-oracle-feed-display",
    dbDir: nonEmpty(env.WEB_DB_DIR) ?? join(homedir(), ".local/state/pow-markets/web"),
    pollS,
    indexer,
    indexS,
    indexRps,
    openMeteo,
    forecastRefreshS,
    relayEnabled,
    blockedWordsPath:
      nonEmpty(env.WEB_BLOCKED_WORDS) ?? join(root, "services/web/data/blocked-words.txt"),
    hiddenMarketsPath:
      nonEmpty(env.WEB_HIDDEN_MARKETS) ?? join(root, "services/web/data/hidden-markets.txt"),
  };
}
