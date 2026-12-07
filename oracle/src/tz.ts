// Area/City time-zone names for rules text and sources.yaml `tz` (used exactly as written; no
// canonicalisation, because the rules hash depends on the string). rules.ts must import only
// node:crypto, so it carries an identical inline copy of this check: change both together.
const LISTED = new Map<string, string>(
  Intl.supportedValuesOf("timeZone").map((z) => [z.toLowerCase(), z]),
);
const SEGMENT = /^[A-Z][a-z0-9]*(?:[_-][A-Z][a-z0-9]*)*$/;

export function isAreaCityZone(tz: unknown): tz is string {
  if (typeof tz !== "string") return false;
  if (!/^[A-Z][A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/.test(tz) || tz.startsWith("Etc/")) return false;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return false;
  }
  // A case variant of a real zone is refused (Intl accepts it, the rules hash would differ).
  if (resolved !== tz && resolved.toLowerCase() === tz.toLowerCase()) return false;
  const listed = LISTED.get(tz.toLowerCase());
  if (listed !== undefined) return listed === tz;
  // Not in ICU's list (a modern alias such as Asia/Kolkata): every segment must be capitalised.
  return tz.split("/").every((s) => SEGMENT.test(s));
}
