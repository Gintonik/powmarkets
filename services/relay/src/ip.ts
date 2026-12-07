// Client IP key for the per-IP limits (docs/relay.md §2, as docs/webapp.md §1.3): the rule of
// services/faucet/src/ip.ts (rightmost X-Forwarded-For only behind a loopback proxy), except that
// IPv6 addresses are grouped by /48 (§13 ruling 17). A drift test compares both behaviours.
import { isIP } from "node:net";

function isLoopback(addr: string): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/** Expands an IPv6 address into 8 hextets (numbers); null when malformed. */
function hextets(addr: string): number[] | null {
  let a = addr;
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  // Embedded IPv4 tail (e.g. ::ffff:1.2.3.4) becomes two hextets.
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (tail) {
    const [b0, b1, b2, b3] = [tail[1], tail[2], tail[3], tail[4]].map(Number) as [
      number,
      number,
      number,
      number,
    ];
    a =
      a.slice(0, tail.index) + ((b0 << 8) | b1).toString(16) + ":" + ((b2 << 8) | b3).toString(16);
  }
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] === "" || halves[0] === undefined ? [] : halves[0].split(":");
  const rest =
    halves.length === 2 ? (halves[1] === "" ? [] : (halves[1] as string).split(":")) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array<string>(fill).fill("0"), ...rest].map((h) => parseInt(h, 16));
  return all.length === 8 && all.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)
    ? all
    : null;
}

/** Rate-limit key of one address: IPv4 as is, IPv6 as its /48 prefix. */
function keyOf(addr: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (mapped?.[1]) return mapped[1];
  if (isIP(addr) === 6) {
    const h = hextets(addr);
    if (h) {
      // /48: the first three hextets.
      const [h0, h1, h2] = h as [number, number, number, ...number[]];
      return `${h0.toString(16)}:${h1.toString(16)}:${h2.toString(16)}::/48`;
    }
  }
  return addr;
}

/**
 * The rate-limit key: the peer, or the rightmost X-Forwarded-For entry when `trustProxy` and the
 * peer is loopback (docs/services.md §3.1).
 */
export function clientIp(
  peer: string,
  xForwardedFor: string | undefined,
  trustProxy: boolean,
): string {
  if (trustProxy && isLoopback(peer) && xForwardedFor !== undefined) {
    const parts = xForwardedFor
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p !== "");
    const last = parts[parts.length - 1];
    if (last !== undefined && isIP(last) !== 0) return keyOf(last);
  }
  return keyOf(peer);
}
