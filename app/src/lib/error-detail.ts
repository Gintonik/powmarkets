// One short line about what actually failed (2026-12-03, the Solflare report): the error's name and message, the RPC
// code or HTTP status when there is one, and its cause. Shown behind "Details" under a failed action and logged to the
// console, so a plain "That didn't go through" can be traced. Pure; never includes transaction bytes or keys.

const MAX = 300;

export function errorDetail(e: unknown, depth = 0): string {
  if (depth > 3 || e === undefined || e === null) return "";
  if (e instanceof Error) {
    const x = e as Error & { cause?: unknown; error?: unknown; rpc?: { code?: unknown }; status?: unknown; reason?: unknown };
    const parts = [`${e.name}: ${e.message}`.slice(0, MAX)];
    if (typeof x.reason === "string" && x.reason) parts.push(x.reason.slice(0, MAX));
    if (x.rpc && typeof x.rpc.code === "number") parts.push(`rpc ${x.rpc.code}`);
    if (typeof x.status === "number") parts.push(`http ${x.status}`);
    const inner = x.cause ?? x.error;
    if (inner !== undefined && inner !== e) {
      const d = errorDetail(inner, depth + 1);
      if (d) parts.push(`<- ${d}`);
    }
    return parts.join(" · ");
  }
  if (typeof e === "string") return e.slice(0, MAX);
  try {
    return JSON.stringify(e).slice(0, MAX);
  } catch {
    return String(e).slice(0, MAX);
  }
}
