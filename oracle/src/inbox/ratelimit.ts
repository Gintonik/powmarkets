// Fixed-window rate limits, persisted in the store (docs/oracle.md §13): per sender per UTC day,
// per client IP per UTC hour. A request over the limit still counts.
import type { InboxStore } from "./store.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;

export interface RateLimits {
  perSenderPerDay: number;
  perIpPerHour: number;
}

export const DEFAULT_LIMITS: RateLimits = { perSenderPerDay: 80, perIpPerHour: 60 };

/** True when this request is within the limit. */
export function allowIp(store: InboxStore, ip: string, now: number, limit: number): boolean {
  return store.bumpCounter("ip_hour", ip, Math.floor(now / HOUR)) <= limit;
}

export function allowSender(
  store: InboxStore,
  sender: string,
  now: number,
  limit: number,
): boolean {
  return store.bumpCounter("sender_day", sender, Math.floor(now / DAY)) <= limit;
}

function parseGroups(text: string): number[] | undefined {
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const side = (part: string): number[] | undefined => {
    if (part === "") return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = side(halves[0] ?? "");
  const tail = halves.length === 2 ? side(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const zeros = 8 - head.length - tail.length;
  if (zeros < 1) return undefined;
  return [...head, ...Array.from({ length: zeros }, () => 0), ...tail];
}

/**
 * The rate-limit key of a client address (R11): IPv4 as is, IPv6 as its /64 in canonical form,
 * so one host cannot spread over 2^64 addresses. Anything unparseable is kept (bounded) as text.
 */
export function clientKey(addr: string): string {
  const a = (addr.split("%")[0] ?? "").trim().toLowerCase();
  if (!a.includes(":")) return a.slice(0, 64);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped) return mapped[1] ?? a.slice(0, 64);
  const g = parseGroups(a);
  if (g === undefined) return a.slice(0, 64);
  return `${g
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(":")}::/64`;
}
