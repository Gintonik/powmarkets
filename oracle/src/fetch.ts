// The only network module of the oracle (docs/oracle.md §3.5 fetch rules, §3.6, D27, O12, "R1 review
// additions"). HTTPS only, fixed honest User-Agent, no cookies or credentials, hosts limited to the
// entry's allowed_hosts (also for every redirect hop), robots.txt honoured, 30 s timeout per request
// and one 60 s deadline per get(), 5 MiB body cap, at most 3 redirects, resolved addresses checked
// (private, loopback, link-local and unique-local addresses are refused). The fetch function, the
// clock and the DNS lookup are injected.
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { request as httpsRequest } from "node:https";
import { isIPv4, isIPv6 } from "node:net";
import { Readable } from "node:stream";
import { DEFAULT_CIPHERS } from "node:tls";
import type { FetchRequest, RawResponse } from "./adapter.ts";
import { meteofranceKeyValid } from "./meteofrance-key.ts";
import { fetchUrlProblem, normalizeHost } from "./text.ts";

export const USER_AGENT = "PowMarketsOracle/1.0 (+https://pow.markets)" as const;
export const FETCH_TIMEOUT_MS = 30000 as const; // per request, including its body
export const GET_DEADLINE_MS = 60000 as const; // per get(): lookups, robots, every hop, bodies
export const MAX_BODY_BYTES = 5242880 as const; // 5 MiB
/** Hosts with their own body cap: a larger one for the BC ASWS SD.csv (§20.26: a whole water year, under 5 MB, the reader refuses > 8 MiB), a smaller one for Avalanche Canada (§20.30). */
export const HOST_MAX_BYTES: Readonly<Record<string, number>> = Object.freeze({
  "www.env.gov.bc.ca": 8 * 1024 * 1024,
  // §20.30: an Avalanche Canada measurements body is small (the real 168-row, 7-day body is about 33 KB); the reader refuses more than 256 KiB
  "weather.prod.avalanche.ca": 256 * 1024,
  // §20.22: one DPObs hourly body is one record (about 1 KB); the reader refuses more than 64 KiB
  "public-api.meteofrance.fr": 64 * 1024,
});
/** The own-property cap of a host, or undefined (a host named like an Object.prototype key has none). */
const hostCap = (host: string): number | undefined =>
  Object.hasOwn(HOST_MAX_BYTES, host) ? HOST_MAX_BYTES[host] : undefined;
export const MAX_REDIRECTS = 3 as const;
export const ROBOTS_TTL_MS = 86400000 as const; // a good robots.txt (200, or a 4xx other than 429 = none, RFC 9309) is kept 24 h
export const ROBOTS_FAIL_TTL_MS = 600000 as const; // an unreachable robots.txt (429, 5xx, no answer) blocks at most 10 min
/** Ends the detail text of a refusal that comes from a robots.txt failure remembered earlier (the structured flag is `cached`). */
const ROBOTS_CACHED_MARK = ", cached)" as const;
export const ROBOTS_MAX_REDIRECTS = 5 as const;

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
export type LookupFn = (hostname: string) => Promise<string[]>; // resolved IP addresses

export interface RobotsEntry {
  fetched_at_ms: number;
  status: number; // 0 = unreachable (network error, timeout, redirect refused)
  body: string;
  error?: "timeout" | "network"; // set on failed entries
  answered?: true; // the host answered although the entry failed (5xx, 429, a refused robots redirect)
}
export interface RobotsCache {
  get(host: string): RobotsEntry | undefined;
  set(host: string, e: RobotsEntry): void;
}
export function memoryRobotsCache(): RobotsCache {
  const m = new Map<string, RobotsEntry>();
  return {
    get: (host) => m.get(host),
    set: (host, e) => {
      m.set(host, e);
    },
  };
}

export type FetchErrorKind =
  | "scheme"
  | "host"
  | "robots"
  | "redirect"
  | "timeout"
  | "too_large"
  | "network"
  | "address"
  | "consent_missing"
  | "key_missing"
  | "cancelled"; // the caller stopped while the call waited for the host pacer: nothing was sent

export type FetchOutcome =
  | { ok: true; response: RawResponse }
  /**
   * `cached: true`: a robots.txt failure remembered from an earlier request, so no request was sent for this call.
   * `answered: true`: the host did answer (a robots.txt of any status, a refused redirect, a body too large, a robots
   * disallow), so the failure is no sign that the host is down. Timeouts and connect failures never carry it.
   */
  | {
      ok: false;
      error: FetchErrorKind;
      detail: string;
      url: string;
      cached?: true;
      answered?: true;
    };

export interface Fetcher {
  /**
   * `opts.consent` (§20.18): true only for a source that carries the owner's recorded consent. A request to
   * a host that needs it (nwac.us, api-la-dok.bayern.de, api.arpa.veneto.it, wiski.tirol.gv.at, lawinen.at, weather.prod.avalanche.ca) without it is refused with `consent_missing` before any network use.
   */
  get(
    req: FetchRequest,
    allowedHosts: readonly string[],
    opts?: { consent?: boolean; cancelled?: () => boolean },
  ): Promise<FetchOutcome>;
}

/** Hosts whose publisher allows automated use only with its consent (§20.18 NWAC, §20.23 LWD SMET, §20.24 Lawinenwarndienst Bayern, §20.25 ARPAV, §20.30 Avalanche Canada): the hosts of CONSENT_NETWORKS (a test ties them). */
export const CONSENT_HOSTS: readonly string[] = [
  "nwac.us",
  "api-la-dok.bayern.de",
  "api.arpa.veneto.it",
  "wiski.tirol.gv.at",
  "lawinen.at",
  "weather.prod.avalanche.ca",
];
/**
 * Hosts whose redirects are never followed (§20.30): the first 3xx is returned as it is (status 3xx, final_url = url),
 * with no follow-up request; the engines refuse a non-200 status.
 */
const NO_FOLLOW_HOSTS: readonly string[] = ["weather.prod.avalanche.ca"];
const noFollow = (host: string): boolean => {
  const h = normalizeHost(host);
  return NO_FOLLOW_HOSTS.some((c) => h === c || h.endsWith(`.${c}`));
};
const needsConsent = (host: string): boolean => {
  const h = normalizeHost(host);
  return CONSENT_HOSTS.some((c) => h === c || h.endsWith(`.${c}`));
};

/**
 * Hosts with a published request rate limit, and the least gap (ms) between two requests to them from ONE process
 * (§20.20: GeoSphere allows 5 requests per second per client address; 4 processes at 1 s apart stay at 4 per second).
 */
const PACED_HOSTS: ReadonlyMap<string, number> = new Map([
  ["dataset.api.hub.geosphere.at", 1000],
  // §20.22 ruling 11: the quota (100 calls a minute) is per KEY and the key is shared by 3 checkers and the display
  // recorder: 4 processes x 700 ms = at least 2800 ms between two requests of ONE process (about 21 a minute each,
  // 86 for the four at most)
  ["public-api.meteofrance.fr", 2800],
]);

/** Next free instant (monotonic ms) per paced host, shared by every fetcher of the process using the real clock. */
const SHARED_PACER = new Map<string, number>();
const CLOCK_PACERS = new WeakMap<object, Map<string, number>>();
function pacerFor(mono: () => number): Map<string, number> {
  let m = CLOCK_PACERS.get(mono);
  if (m === undefined) {
    m = new Map();
    CLOCK_PACERS.set(mono, m);
  }
  return m;
}

/**
 * Météo-France (§20.22): the only host that gets the API key, and the only URLs on it that are ever requested. Redirects
 * are never followed for this host (a 3xx is a failed call), so the `apikey` header cannot reach another host.
 */
const MF_HOST = "public-api.meteofrance.fr";
const MF_ENDPOINT =
  /^https:\/\/public-api\.meteofrance\.fr\/public\/DPObs\/v2\/station\/horaire\?id_station=[0-9]{8}&format=json(?:&date=\d{4}-\d{2}-\d{2}T\d{2}:00:00Z)?$/;
const isMfHost = (host: string): boolean => {
  const h = normalizeHost(host);
  return h === MF_HOST || h.endsWith(`.${MF_HOST}`);
};

// ---------------------------------------------------------------- addresses

function ipv4Octets(ip: string): number[] | null {
  if (!isIPv4(ip)) return null;
  return ip.split(".").map((p) => radixValue(p, 10));
}

function publicIPv4(o: readonly number[]): boolean {
  const [a = 0, b = 0, c = 0] = o;
  if (a === 0 || a === 10 || a === 127) return false; // 0/8, 10/8, loopback
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16/12
  if (a === 192 && b === 168) return false; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT 100.64/10
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking 198.18/15
  if (a >= 224) return false; // multicast and reserved
  return true;
}

/** The eight 16-bit groups of an IPv6 literal, or null. */
function ipv6Groups(ip: string): number[] | null {
  if (!isIPv6(ip) || ip.includes("%")) return null;
  let text = ip;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const o = ipv4Octets(tail);
    if (o === null) return null;
    const hex = (x: number, y: number): string => (x * 256 + y).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hex(o[0] ?? 0, o[1] ?? 0)}:${hex(o[2] ?? 0, o[3] ?? 0)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string): number[] =>
    s === "" ? [] : s.split(":").map((g) => radixValue(g, 16));
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - rest.length;
  if (fill < 0) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...rest];
}
function radixValue(text: string, radix: number): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.toLowerCase().charCodeAt(i);
    n = n * radix + (code >= 97 ? code - 87 : code - 48);
  }
  return n;
}

/** True only for an IPv4/IPv6 literal that is a public unicast address (DNS-rebinding guard). */
export function isPublicAddress(ip: string): boolean {
  const v4 = ipv4Octets(ip);
  if (v4 !== null) return publicIPv4(v4);
  const g = ipv6Groups(ip);
  if (g === null) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0)
    return publicIPv4([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]); // SIIT ::ffff:0:a.b.c.d
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
    if (g5 === 0xffff) return publicIPv4([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]); // IPv4-mapped
    return false; // ::, ::1 and the deprecated IPv4-compatible forms
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)
    return publicIPv4([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]); // NAT64 64:ff9b::/96
  if (g0 === 0x2002) return publicIPv4([g1 >> 8, g1 & 255, g2 >> 8, g2 & 255]); // 6to4
  if ((g0 & 0xffc0) === 0xfec0) return false; // deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((g0 & 0xfe00) === 0xfc00) return false; // unique-local fc00::/7
  if ((g0 & 0xff00) === 0xff00) return false; // multicast
  return true;
}

/**
 * Production DNS lookup: every address of the host (A and AAAA).
 */
export const systemLookup: LookupFn = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true }, (err, addrs) => {
      if (err !== null) reject(err);
      else resolve(addrs.map((a) => a.address));
    });
  });

/**
 * Production FetchFn that pins the connection to the addresses that were checked (connect-time
 * guard against DNS rebinding). Built on node:https instead of the global fetch so that the socket's
 * own `lookup` is ours: the hostname is resolved again at connect time, every returned address must
 * pass `isPublicAddress`, and only those addresses are connected to (so a name that resolved to a
 * public address when `createFetcher` checked it cannot be re-pointed to a private one in between).
 * TLS verification is the default (certificate checked against the host name, system-default CAs);
 * no agent, no proxy, no redirects (the fetcher follows them itself). Not unit-tested (no network in
 * unit tests); `lookup` is replaceable for tests.
 */
export function createPinnedFetch(
  lookup: LookupFn = systemLookup,
  // Test-only knobs; production never passes them (system CA, port 443, isPublicAddress).
  opts: {
    ca?: string | Buffer;
    port?: number;
    isAllowed?: (ip: string) => boolean;
  } = {},
): FetchFn {
  const isAllowed = opts.isAllowed ?? isPublicAddress;
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const u = new URL(url);
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => {
        headers[k] = v;
      });
      const req = httpsRequest(
        {
          protocol: "https:",
          hostname: u.hostname,
          port: opts.port ?? 443,
          ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
          path: u.pathname + u.search,
          method: "GET",
          headers,
          agent: false,
          servername: u.hostname,
          ...(init.signal ? { signal: init.signal } : {}),
          lookup: (hostname, options, cb) => {
            lookup(hostname).then(
              (addrs) => {
                if (addrs.length === 0 || !addrs.every(isAllowed)) {
                  cb(new Error(`address of ${hostname} is not public`), "", 4);
                  return;
                }
                const list = addrs.map((address) => ({ address, family: isIPv6(address) ? 6 : 4 }));
                if (options.all === true) cb(null, list);
                else cb(null, list[0]?.address ?? "", list[0]?.family ?? 4);
              },
              (e: unknown) => {
                cb(e instanceof Error ? e : new Error(String(e)), "", 4);
              },
            );
          },
        },
        (res) => {
          // Nothing may throw inside this callback (it would crash the process): any problem
          // building the Response (e.g. a status outside 200-599, which `new Response` rejects
          // with a RangeError) destroys the socket and rejects the promise, so get() says network.
          try {
            const status = res.statusCode ?? 0;
            if (status < 200 || status > 599)
              throw new Error(`HTTP status ${status} is out of range`);
            const h = new Headers();
            for (const [k, v] of Object.entries(res.headers))
              if (Array.isArray(v)) for (const x of v) h.append(k, x);
              else if (v !== undefined) h.set(k, v);
            const noBody = status === 204 || status === 205 || status === 304;
            if (noBody) res.resume();
            resolve(
              new Response(noBody ? null : Readable.toWeb(res), {
                status,
                headers: h,
              }),
            );
          } catch (e) {
            res.destroy();
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        },
      );
      req.on("error", reject);
      req.end();
    });
}

// ---------------------------------------------------------------- robots.txt (RFC 9309)

interface Group {
  agents: string[];
  rules: { allow: boolean; pattern: string }[];
}

/** The product token of a User-agent value: its text up to the first `/` or space, lower-cased. */
const productToken = (v: string): string => (v.split(/[\s/]/, 1)[0] ?? "").toLowerCase();

function parseGroups(txt: string): Group[] {
  const groups: Group[] = [];
  let cur: Group | null = null;
  let collecting = false; // the previous line was a user-agent line
  for (const rawLine of txt.split(/\r\n|\n|\r/)) {
    const hash = rawLine.indexOf("#");
    const line = (hash < 0 ? rawLine : rawLine.slice(0, hash)).trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const k = line.slice(0, colon).trim().toLowerCase();
    const v = line.slice(colon + 1).trim();
    if (k === "user-agent") {
      if (cur === null || !collecting) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(v === "*" ? "*" : productToken(v));
      collecting = true;
    } else if (k === "allow" || k === "disallow") {
      collecting = false;
      if (cur !== null && v !== "") cur.rules.push({ allow: k === "allow", pattern: v });
    } else {
      collecting = false;
    }
  }
  return groups;
}

/** `*` matches any run; a final `$` anchors the end; otherwise a prefix match. No regex. */
function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const p = anchored ? pattern.slice(0, -1) : pattern;
  const parts = p.split("*");
  const head = parts[0] ?? "";
  if (parts.length === 1) return anchored ? path === head : path.startsWith(head);
  if (!path.startsWith(head)) return false;
  let pos = head.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i] ?? "";
    const idx = path.indexOf(part, pos);
    if (idx < 0) return false;
    pos = idx + part.length;
  }
  const last = parts[parts.length - 1] ?? "";
  if (anchored) return path.length - last.length >= pos && path.endsWith(last);
  return path.indexOf(last, pos) >= 0;
}

export function robotsAllowed(
  robotsTxt: string,
  pathAndQuery: string,
  userAgent: string = USER_AGENT,
): boolean {
  const token = productToken(userAgent);
  const groups = parseGroups(robotsTxt);
  let chosen = groups.filter((g) => g.agents.includes(token));
  if (chosen.length === 0) chosen = groups.filter((g) => g.agents.includes("*"));
  let best: { len: number; allow: boolean } | null = null;
  for (const g of chosen)
    for (const r of g.rules) {
      if (!patternMatches(r.pattern, pathAndQuery)) continue;
      const len = r.pattern.length;
      if (best === null || len > best.len || (len === best.len && r.allow && !best.allow))
        best = { len, allow: r.allow };
    }
  return best === null ? true : best.allow;
}

// ---------------------------------------------------------------- fetcher

class Refusal extends Error {
  readonly kind: FetchErrorKind;
  readonly deadline: boolean;
  readonly cached: boolean;
  readonly answered: boolean; // the host answered (see FetchOutcome.answered)
  constructor(
    kind: FetchErrorKind,
    detail: string,
    deadline = false,
    cached = false,
    answered = false,
  ) {
    super(detail);
    this.kind = kind;
    this.deadline = deadline;
    this.cached = cached;
    this.answered = answered;
  }
}

const KEPT_HEADERS = ["content-type", "content-length", "date", "last-modified", "etag"] as const;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

interface Ctx {
  allowed: ReadonlySet<string>;
  /** Rejects with a timeout Refusal when the get() deadline passes. */
  deadline: Promise<never>;
  signal: AbortSignal;
  consent: boolean;
  /** True once the caller stopped: checked after the pacing wait, before the send (§20.22). */
  cancelled?: () => boolean;
}

/**
 * The key in every form a leak could take, for scrubbing: text, hex, base64, base64url, each also JSON-escaped
 * (`/` as `\/`, quotes and backslashes escaped) and percent-encoded.
 */
function formsOf(key: string): string[] {
  const b = Buffer.from(key, "utf8");
  const base = [key, b.toString("hex"), b.toString("base64"), b.toString("base64url")];
  const out = new Set<string>();
  for (const f of base) {
    out.add(f);
    out.add(JSON.stringify(f).slice(1, -1));
    out.add(JSON.stringify(f).slice(1, -1).split("/").join("\\/"));
    out.add(f.split("/").join("\\/"));
    out.add(encodeURIComponent(f));
    out.add(encodeURI(f));
  }
  return [...out].filter((f) => f !== "");
}

/**
 * The key and each `.`-separated part of it of 20 or more characters (an error page may quote one part of a token), in
 * every form of formsOf.
 */
function keyForms(key: string): string[] {
  const parts = key.split(".").filter((p) => p.length >= 20 && p !== key);
  // a part echoed without its `=` padding (a decoder drops it) is scrubbed too
  const bare = parts.map((p) => p.replace(/=+$/, "")).filter((p) => p.length >= 20);
  return [...new Set([...formsOf(key), ...parts.flatMap(formsOf), ...bare.flatMap(formsOf)])];
}

/** §20.22 ruling 11: a request to the Météo-France host times out after this long. */
export const MF_TIMEOUT_MS = 10_000 as const;

export function createFetcher(opts: {
  fetch: FetchFn;
  now: () => number;
  robots: RobotsCache;
  lookup: LookupFn; // required: tests inject it, production passes systemLookup
  timeoutMs?: number; // per request, default FETCH_TIMEOUT_MS
  deadlineMs?: number; // per get(), default GET_DEADLINE_MS
  maxBytes?: number;
  /** Pacing clock (monotonic ms) and wait; default `performance.now` and a timer. Tests may inject both. */
  mono?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * §20.22: the Météo-France API key, read once at process start (src/meteofrance-key.ts). Absent, null or invalid
   * means no request to public-api.meteofrance.fr at all. It is sent only as the `apikey` header of a request whose
   * URL passed the host and endpoint checks, and is removed from every message and body this fetcher returns.
   */
  meteofranceKey?: string | null;
}): Fetcher {
  const mfKey =
    typeof opts.meteofranceKey === "string" && meteofranceKeyValid(opts.meteofranceKey)
      ? opts.meteofranceKey
      : null;
  const mfForms = mfKey === null ? [] : keyForms(mfKey);
  const scrub = (s: string): string => {
    let out = s;
    for (const f of mfForms) out = out.split(f).join("[key]");
    return out;
  };
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const deadlineMs = opts.deadlineMs ?? GET_DEADLINE_MS;
  const capFor = (host: string): number =>
    opts.maxBytes ?? hostCap(normalizeHost(host)) ?? MAX_BODY_BYTES;
  const mono = opts.mono ?? ((): number => performance.now());
  const sleep =
    opts.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }));
  // process-wide per host: every fetcher of this process shares one pacer (the recorder makes a fetcher per bookmark
  // fetch). Tests that inject their own clock get one pacer per clock function, so fake and real time never mix.
  const nextFree = opts.mono === undefined ? SHARED_PACER : pacerFor(opts.mono);

  /** Keeps the gap between two requests to a paced host (every request, robots.txt and redirect hop included). */
  async function pace(ctx: Ctx, host: string): Promise<void> {
    const gap = PACED_HOSTS.get(normalizeHost(host));
    if (gap === undefined) return;
    const key = normalizeHost(host);
    const now = mono();
    const at = Math.max(now, nextFree.get(key) ?? 0); // reserved before waiting: concurrent calls queue up
    nextFree.set(key, at + gap);
    if (at > now) await Promise.race([sleep(at - now), ctx.deadline]);
  }

  /** Resolve and check the host's addresses before a request: network on failure, address if private. */
  async function checkAddress(ctx: Ctx, host: string): Promise<void> {
    let addrs: string[];
    try {
      addrs = await Promise.race([opts.lookup(normalizeHost(host)), ctx.deadline]);
    } catch (e) {
      if (e instanceof Refusal) throw e;
      throw new Refusal(
        "network",
        `lookup of ${host} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (addrs.length === 0) throw new Refusal("network", `lookup of ${host} returned no address`);
    const bad = addrs.find((a) => !isPublicAddress(a));
    if (bad !== undefined)
      throw new Refusal("address", `${host} resolves to non-public address ${bad}`);
  }

  /** One GET; the per-request timeout and the get() deadline both cover the body. Throws Refusal. */
  async function request(
    ctx: Ctx,
    url: string,
    accept: string | undefined,
    withKey = false,
  ): Promise<{ status: number; headers: Headers; body: Uint8Array; sentAt: number }> {
    // every request, robots.txt and redirect hop included: no consent, no contact with the host (§20.18)
    if (!ctx.consent && needsConsent(new URL(url).hostname))
      throw new Refusal(
        "consent_missing",
        `${new URL(url).hostname} needs the owner's recorded consent for this source`,
      );
    // §20.22: no key, no contact with the Météo-France host (robots.txt included)
    if (mfKey === null && isMfHost(new URL(url).hostname))
      throw new Refusal(
        "key_missing",
        "no Météo-France API key is loaded: nothing is sent to its host",
      );
    const mfCall = isMfHost(new URL(url).hostname);
    const reqTimeout = mfCall ? Math.min(timeoutMs, MF_TIMEOUT_MS) : timeoutMs;
    await checkAddress(ctx, new URL(url).hostname);
    await pace(ctx, new URL(url).hostname);
    // a call queued behind the pacer is not sent after the caller stopped (§20.22): nothing reaches the host
    if (ctx.cancelled?.() === true)
      throw new Refusal("cancelled", "the caller stopped while the call waited: nothing was sent");
    const ctrl = new AbortController();
    const onDeadline = (): void => {
      ctrl.abort();
    };
    ctx.signal.addEventListener("abort", onDeadline, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(new Refusal("timeout", `no complete answer within ${reqTimeout} ms`));
      }, reqTimeout);
    });
    timedOut.catch(() => undefined); // never an unhandled rejection
    const headers: Record<string, string> = { "user-agent": USER_AGENT };
    if (accept !== undefined) headers["accept"] = accept;
    // the key goes only with the request the caller marked (the endpoint URL on the pinned host), never anywhere else
    if (withKey && mfKey !== null && isMfHost(new URL(url).hostname)) headers["apikey"] = mfKey;
    let res: Response | undefined;
    try {
      const sentAt = opts.now();
      res = await Promise.race([
        opts.fetch(url, { method: "GET", redirect: "manual", headers, signal: ctrl.signal }),
        timedOut,
        ctx.deadline,
      ]);
      const maxBytes = capFor(new URL(url).hostname);
      const cl = res.headers.get("content-length");
      if (cl !== null && /^[0-9]+$/.test(cl) && BigInt(cl) > BigInt(maxBytes))
        throw new Refusal(
          "too_large",
          `content-length ${cl} exceeds ${maxBytes} bytes`,
          false,
          false,
          true,
        );
      let body = new Uint8Array(0);
      if (res.body !== null) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const chunk: { done: boolean; value?: Uint8Array } = await Promise.race([
            reader.read(),
            timedOut,
            ctx.deadline,
          ]);
          const value = chunk.value;
          if (chunk.done || value === undefined) break;
          total += value.length;
          if (total > maxBytes) {
            void reader.cancel().catch(() => undefined);
            throw new Refusal("too_large", `body exceeds ${maxBytes} bytes`, false, false, true);
          }
          chunks.push(value);
        }
        body = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          body.set(c, off);
          off += c.length;
        }
        // a server that echoes the key back (an error page naming the header) never gets it stored
        if (withKey && mfForms.some((f) => Buffer.from(body).includes(f))) body = new Uint8Array(0);
      }
      return { status: res.status, headers: res.headers, body, sentAt };
    } catch (e) {
      if (res?.body && !res.bodyUsed) void res.body.cancel().catch(() => undefined);
      if (e instanceof Refusal) throw e;
      if (ctx.signal.aborted) throw new Refusal("timeout", `get() deadline passed`, true);
      if (ctrl.signal.aborted) throw new Refusal("timeout", `aborted after ${reqTimeout} ms`);
      throw new Refusal("network", scrub(e instanceof Error ? e.message : String(e)));
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onDeadline);
    }
  }

  /** Fetch robots.txt following up to ROBOTS_MAX_REDIRECTS hops within allowed_hosts. */
  async function fetchRobots(ctx: Ctx, host: string): Promise<{ status: number; body: string }> {
    let current = new URL(`https://${host}/robots.txt`);
    for (let hops = 0; ; hops++) {
      const r = await request(ctx, current.href, undefined);
      if (!REDIRECTS.has(r.status))
        return {
          status: r.status,
          body: r.status === 200 ? new TextDecoder("utf-8").decode(r.body) : "",
        };
      const loc = r.headers.get("location");
      if (loc === null || loc === "")
        throw new Refusal("network", "robots.txt redirect without location", false, false, true);
      if (hops >= ROBOTS_MAX_REDIRECTS)
        throw new Refusal("network", "too many robots.txt redirects", false, false, true);
      let target: URL;
      try {
        target = new URL(loc, current);
      } catch {
        throw new Refusal("network", `bad robots.txt redirect location ${loc}`, false, false, true);
      }
      const bad = fetchUrlProblem(target, ctx.allowed);
      if (bad !== null)
        throw new Refusal("network", `robots.txt redirect refused: ${bad.why}`, false, false, true);
      current = target;
    }
  }

  /** A usable robots answer: the file (200) or its absence (a 4xx, RFC 9309; 429 = rate limited and 5xx are unreachable). */
  const robotsGood = (status: number): boolean =>
    status === 200 || (status >= 400 && status <= 499 && status !== 429);

  async function robotsOk(ctx: Ctx, u: URL): Promise<void> {
    const hostKey = normalizeHost(u.hostname);
    let entry = opts.robots.get(hostKey);
    let cached = true; // false once this call asked the host for robots.txt
    const ttl =
      entry === undefined ? 0 : robotsGood(entry.status) ? ROBOTS_TTL_MS : ROBOTS_FAIL_TTL_MS;
    if (entry === undefined || opts.now() - entry.fetched_at_ms >= ttl) {
      const stale = entry;
      cached = false;
      const at = opts.now();
      try {
        const r = await fetchRobots(ctx, u.hostname);
        if (robotsGood(r.status)) {
          entry = { fetched_at_ms: at, status: r.status, body: r.body };
          opts.robots.set(hostKey, entry);
        } else if (stale !== undefined && robotsGood(stale.status)) {
          // the last good copy keeps being used; the failed refresh is tried again in 10 minutes
          entry = { ...stale, fetched_at_ms: at - (ROBOTS_TTL_MS - ROBOTS_FAIL_TTL_MS) };
          opts.robots.set(hostKey, entry);
        } else {
          entry = {
            fetched_at_ms: at,
            status: r.status,
            body: "",
            error: "network",
            answered: true,
          };
          opts.robots.set(hostKey, entry);
        }
      } catch (e) {
        if (
          !(e instanceof Refusal) ||
          e.kind === "address" ||
          e.kind === "consent_missing" ||
          e.kind === "cancelled" || // a stop while robots.txt waited on the pacer is not a robots failure: not cached
          e.deadline
        )
          throw e;
        if (stale !== undefined && robotsGood(stale.status)) {
          entry = { ...stale, fetched_at_ms: at - (ROBOTS_TTL_MS - ROBOTS_FAIL_TTL_MS) };
          opts.robots.set(hostKey, entry);
        } else {
          const error = e.kind === "timeout" ? "timeout" : "network";
          entry = {
            fetched_at_ms: at,
            status: 0,
            body: "",
            error,
            ...(e.answered ? { answered: true as const } : {}),
          };
          opts.robots.set(hostKey, entry);
        }
      }
    }
    if (entry.status === 200) {
      if (!robotsAllowed(entry.body, u.pathname + u.search))
        throw new Refusal("robots", `robots.txt disallows ${u.href}`, false, false, true);
      return;
    }
    if (robotsGood(entry.status)) return;
    throw new Refusal(
      entry.error ?? "network",
      `robots.txt of ${hostKey} is unreachable (status ${String(entry.status)}${cached ? ROBOTS_CACHED_MARK : ")"}`,
      false,
      cached,
      entry.answered ?? entry.status > 0, // a robots.txt that did answer (5xx, 429, refused redirect) is no silent host
    );
  }

  async function run(ctx: Ctx, req: FetchRequest): Promise<RawResponse> {
    let current: URL;
    try {
      current = new URL(req.url);
    } catch {
      throw new Refusal("scheme", `not a URL: ${req.url}`);
    }
    const first = fetchUrlProblem(current, ctx.allowed);
    if (first !== null) throw new Refusal(first.kind, first.why);
    // §20.22: on the Météo-France host only the DPObs endpoint is ever requested (and only that request carries the key)
    const mfFirst = isMfHost(current.hostname);
    if (mfFirst && !MF_ENDPOINT.test(current.href))
      throw new Refusal("host", "not the Météo-France DPObs endpoint: nothing is sent");
    if (mfFirst && mfKey === null)
      throw new Refusal("key_missing", "no Météo-France API key is loaded: nothing is sent");

    for (let followed = 0; ; followed++) {
      await robotsOk(ctx, current);
      const r = await request(ctx, current.href, req.accept, mfFirst && followed === 0);
      if (mfFirst && REDIRECTS.has(r.status))
        throw new Refusal(
          "redirect",
          "redirects are not followed for this host (a 3xx is a failed call)",
        );
      if (REDIRECTS.has(r.status) && !noFollow(current.hostname)) {
        const loc = r.headers.get("location");
        if (loc === null || loc === "")
          throw new Refusal("redirect", "redirect without location", false, false, true);
        if (followed >= MAX_REDIRECTS)
          throw new Refusal("redirect", "too many redirects", false, false, true);
        let target: URL;
        try {
          target = new URL(loc, current);
        } catch {
          throw new Refusal("redirect", `bad redirect location ${loc}`, false, false, true);
        }
        const bad = fetchUrlProblem(target, ctx.allowed);
        if (bad !== null)
          throw new Refusal("redirect", `redirect refused: ${bad.why}`, false, false, true);
        if (isMfHost(target.hostname))
          throw new Refusal(
            "redirect",
            "a redirect into the Météo-France API host is refused",
            false,
            false,
            true,
          );
        current = target;
        continue;
      }
      const headers: Record<string, string> = {};
      for (const name of KEPT_HEADERS) {
        const v = r.headers.get(name);
        // a kept header that carries the key (in any form) is dropped, never stored
        if (v !== null && !mfForms.some((f) => v.includes(f))) headers[name] = v;
      }
      return {
        url: req.url,
        final_url: current.href,
        status: r.status,
        headers,
        body: r.body,
        body_sha256: createHash("sha256").update(r.body).digest("hex"),
        fetched_at_ms: r.sentAt,
      };
    }
  }

  return {
    async get(req, allowedHosts, getOpts) {
      const dctl = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          dctl.abort();
          reject(new Refusal("timeout", `get() exceeded ${deadlineMs} ms`, true));
        }, deadlineMs);
      });
      deadline.catch(() => undefined);
      const ctx: Ctx = {
        allowed: new Set(allowedHosts.map(normalizeHost)),
        deadline,
        signal: dctl.signal,
        consent: getOpts?.consent === true,
        ...(getOpts?.cancelled === undefined ? {} : { cancelled: getOpts.cancelled }),
      };
      try {
        return { ok: true, response: await run(ctx, req) };
      } catch (e) {
        if (e instanceof Refusal)
          return {
            ok: false,
            error: e.kind,
            detail: scrub(e.message),
            url: req.url,
            ...(e.cached ? { cached: true as const } : {}),
            ...(e.answered ? { answered: true as const } : {}),
          };
        return {
          ok: false,
          error: "network",
          detail: scrub(e instanceof Error ? e.message : String(e)),
          url: req.url,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

const TLS_FLAGS = [
  "--use-openssl-ca",
  "--use-system-ca",
  "--use-bundled-ca",
  "--tls-min-v1.0",
  "--tls-min-v1.1",
  "--tls-cipher-list",
  "--tls-keylog",
];

/**
 * Refuse a process environment or command line that weakens TLS validation or routes through a
 * proxy. `execArgv` defaults to this process's own flags; NODE_OPTIONS is checked as well.
 */
export function assertTlsEnv(
  env: Record<string, string | undefined>,
  execArgv: readonly string[] = process.execArgv,
): void {
  const reject = env["NODE_TLS_REJECT_UNAUTHORIZED"];
  if (reject !== undefined && reject !== "1")
    throw new Error("NODE_TLS_REJECT_UNAUTHORIZED must be unset or 1");
  if (env["NODE_EXTRA_CA_CERTS"] !== undefined)
    throw new Error("NODE_EXTRA_CA_CERTS must not be set");
  const tokens = [...execArgv, ...(env["NODE_OPTIONS"] ?? "").split(/\s+/)];
  for (const t of tokens) {
    // node's own test runner passes Node's default cipher list down explicitly: that is no weakening.
    if (t === `--tls-cipher-list=${DEFAULT_CIPHERS}`) continue;
    for (const flag of TLS_FLAGS)
      if (t.startsWith(flag)) throw new Error(`${flag} must not be used (TLS validation)`);
  }
  for (const name of [
    "NODE_USE_SYSTEM_CA",
    "NODE_USE_ENV_PROXY",
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
  ])
    if (env[name] !== undefined) throw new Error(`${name} must not be set`);
}
