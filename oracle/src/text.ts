// Shared string and host checks for text that can reach a rules text (docs/oracle.md §3.9 Text and
// Hosts, §4.6). rules.ts must import only node:crypto, so it carries an identical inline copy of
// `textProblem` and `urlProblem` (without the forbidden-host list): change both together.

// Cc, Cf, Co, Cn, Cs, Zl, Zp, any space other than U+0020, the Hangul fillers, the braille blank
// and the combining grapheme joiner.
const BAD_CHARS =
  /(?:(?!\u0020)\p{Zs}|[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}]|\u115F|\u1160|\u3164|\uFFA0|\u2800|\u034F)/u;

/** Why `s` may not appear in a rules text, or null. Does not check length or emptiness. */
export function textProblem(s: string): string | null {
  if (s.normalize("NFC") !== s) return "is not NFC";
  if (BAD_CHARS.test(s)) return "contains an invisible, control, private or unassigned character";
  if (s.startsWith(" ") || s.endsWith(" ")) return "has leading or trailing space";
  return null;
}

export const normalizeHost = (h: string): string => {
  const l = h.toLowerCase();
  return l.endsWith(".") ? l.slice(0, -1) : l;
};

/** Why a (normalised) host is refused, or null. */
export function hostProblem(host: string, forbidden: readonly string[] = []): string | null {
  if (host.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return `IP literal ${host}`;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  )
    return `local host ${host}`;
  for (const bad of forbidden)
    if (host === bad || host.endsWith(`.${bad}`)) return `forbidden host ${host}`;
  return null;
}

/** Why an https:// URL is refused (userinfo, port, host), or null. Returns the host on success. */
export function urlProblem(
  url: string,
  forbidden: readonly string[] = [],
): { problem: string } | { host: string } {
  const authority = url.slice("https://".length).split(/[/?#\\]/, 1)[0] ?? "";
  if (authority.includes("@")) return { problem: "has userinfo" };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { problem: "is not a valid URL" };
  }
  if (u.username !== "" || u.password !== "") return { problem: "has userinfo" };
  if (u.port !== "" && u.port !== "443") return { problem: `uses port ${u.port}` };
  const host = normalizeHost(u.hostname);
  const p = hostProblem(host, forbidden);
  return p === null ? { host } : { problem: p };
}

/**
 * Why a request URL (the first one or a redirect hop) may not be fetched, or null: only https:,
 * no userinfo, no port other than 443 (the URL parser drops an explicit :443) and a host that is in
 * `allowed` (normalised hosts). Shared by fetch.ts for every hop; `kind` tells scheme from host.
 */
/**
 * Hosts nothing may fetch, exactly (not their subdomains: weather.prod.avalanche.ca is the one Avalanche Canada data
 * host, §20.30): the public site and the web API of Avalanche Canada are not consented sources.
 */
export const NEVER_FETCH_HOSTS: readonly string[] = [
  "avalanche.ca",
  "www.avalanche.ca",
  "api.avalanche.ca",
];

export function fetchUrlProblem(
  u: URL,
  allowed: ReadonlySet<string>,
): { kind: "scheme" | "host"; why: string } | null {
  if (u.protocol !== "https:") return { kind: "scheme", why: `${u.protocol} is not https:` };
  if (u.username !== "" || u.password !== "") return { kind: "host", why: "userinfo in URL" };
  if (u.port !== "") return { kind: "host", why: `port ${u.port} is not 443` };
  if (NEVER_FETCH_HOSTS.includes(normalizeHost(u.hostname)))
    return { kind: "host", why: `host ${u.hostname} is never fetched (§20.30)` };
  if (!allowed.has(normalizeHost(u.hostname)))
    return { kind: "host", why: `host ${u.hostname} is not in allowed_hosts` };
  return null;
}
