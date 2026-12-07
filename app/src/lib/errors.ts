// Program errors in plain words (docs/webapp.md §5.8).
import type { PowCoder } from "./coder.ts";

const GENERIC = "That didn't go through. Nothing changed.";
const TEXTS: Record<string, string> = {
  SlippageExceeded: "The price moved before your bet went through. Nothing happened; try again.",
  Paused: "Betting is paused right now.",
  InvalidState: "This market just closed.",
  DisputeWindowClosed: "The challenge window just closed.",
};

/** Find the custom program error code in a status error, a preflight error or an Error message. */
function customCode(err: unknown, depth = 0): number | null {
  if (err === null || typeof err !== "object" || depth > 4) return null;
  const o = err as Record<string, unknown>;
  const ie = o.InstructionError;
  if (Array.isArray(ie)) {
    const d = ie[1] as Record<string, unknown> | string | undefined;
    if (d && typeof d === "object" && typeof d.Custom === "number") return d.Custom;
  }
  for (const k of ["err", "data", "cause"]) {
    const c = customCode(o[k], depth + 1);
    if (c !== null) return c;
  }
  if (typeof o.message === "string") {
    const m = /custom program error: 0x([0-9a-fA-F]+)/.exec(o.message);
    if (m) return parseInt(m[1] as string, 16);
  }
  return null;
}

export function friendlyError(
  err: unknown,
  coder: PowCoder,
): { name: string | null; text: string } {
  const code = customCode(err);
  const name = code === null ? null : coder.errorName(code);
  if (!name) return { name: null, text: GENERIC };
  return { name, text: TEXTS[name] ?? GENERIC };
}
