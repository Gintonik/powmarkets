// Snow amounts (docs/webapp.md §5.9): mm / 10 cm, one decimal only when not whole; US resorts also show inches.

export type UnitsHint = "us" | "metric";

function cmText(mm: number): string {
  return mm % 10 === 0 ? `${mm / 10}` : `${Math.floor(mm / 10)}.${mm % 10}`;
}

/** Tenths of an inch, rounded half up (exact integer rule): 254 mm -> 100. */
function inchTenths(mm: number): number {
  return Math.floor((mm * 100 + 127) / 254);
}

/** One unit at a time (toggle, 2026-12-01): "us" -> "11.8 in" (one decimal only when not whole),
 *  otherwise "30 cm". The rules text keeps its own units; this is display only. */
export function snowLabel(mm: number, hint: UnitsHint | null): string {
  // Non-breaking space: "25 cm" never splits across lines.
  if (hint !== "us") return `${cmText(mm)}\u00A0cm`;
  const t = inchTenths(mm);
  // Whole only when the amount is a whole number of inches (254 mm); 253 mm reads 10.0, never a rounded 10.
  const whole = (mm * 10) % 254 === 0;
  return `${whole ? `${(mm * 10) / 254}` : `${Math.floor(t / 10)}.${t % 10}`}\u00A0in`;
}

/** A chart / table number in the viewer's unit from whole or fractional cm (one decimal for inches). */
export function snowNum(cm: number, hint: UnitsHint | null): number {
  return hint === "us" ? Math.round((cm / 2.54) * 10) / 10 : cm;
}

export function snowUnit(hint: UnitsHint | null): "in" | "cm" {
  return hint === "us" ? "in" : "cm";
}

/** "540 m" or "1,772 ft". */
export function elevLabel(m: number, hint: UnitsHint | null): string {
  return hint === "us" ? `${Math.round(m * 3.28084).toLocaleString("en-US")}\u00A0ft` : `${m.toLocaleString("en-US")}\u00A0m`;
}

/** Same as snowLabel (kept for callers that want the short form). */
export function snowShort(mm: number, hint: UnitsHint | null): string {
  return snowLabel(mm, hint);
}
