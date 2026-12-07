// The viewer's units (cm or in), display only. Imperial by default for an en-US browser, else metric;
// remembered per viewer in localStorage (it may be blocked: every access is wrapped).
import type { UnitsHint } from "../lib/units.ts";

const KEY = "pow.units";
let current: UnitsHint = "metric";

export function defaultUnits(lang: string | undefined): UnitsHint {
  return lang === "en-US" ? "us" : "metric";
}

export function loadUnits(): UnitsHint {
  try {
    const v = window.localStorage.getItem(KEY);
    if (v === "us" || v === "metric") return v;
  } catch {
    /* no storage: use the default */
  }
  try {
    return defaultUnits(window.navigator.language);
  } catch {
    return "metric";
  }
}

export function saveUnits(u: UnitsHint): void {
  try {
    window.localStorage.setItem(KEY, u);
  } catch {
    /* not remembered; still applied */
  }
}

/** What every label uses right now (namesOf reads it). */
export function viewerUnits(): UnitsHint {
  return current;
}

export function setViewerUnits(u: UnitsHint): void {
  current = u;
}
