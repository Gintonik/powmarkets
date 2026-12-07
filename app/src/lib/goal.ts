// The goal bar: "4 cm fallen" against "15 cm needed", one bar filling from 0 to the line,
// and the forecasts as one quiet line. Neutral: no median, no "likely", no single-number pick. Pure.

export interface ModelTotal {
  model: string;
  cm: number;
}

/** Share of the line reached so far, 0..1 (capped once the line is reached). */
export function goalFill(soFarMm: number | null, thresholdMm: number): number {
  if (soFarMm === null || soFarMm <= 0 || thresholdMm <= 0) return 0;
  return Math.min(1, soFarMm / thresholdMm);
}

export const goalReached = (soFarMm: number | null, thresholdMm: number): boolean =>
  soFarMm !== null && thresholdMm > 0 && soFarMm >= thresholdMm;

/** The models with a total, smallest first ("ECMWF 12 cm · ICON 18 cm · …"): a list, not a pick. */
export function forecastList(models: readonly { model: string; total_cm: number | null }[] | undefined): ModelTotal[] {
  return (models ?? [])
    .filter((x): x is { model: string; total_cm: number } => typeof x.total_cm === "number" && Number.isFinite(x.total_cm) && x.total_cm >= 0)
    .map((x) => ({ model: x.model, cm: x.total_cm }))
    .sort((a, b) => a.cm - b.cm || (a.model < b.model ? -1 : 1));
}
