// Display-only data loader (docs/oracle.md §13.3, D34). Signers never import this module; it never
// feeds rules text, pins or reports.
import { readFileSync } from "node:fs";
import { isMap, isScalar, parseDocument } from "yaml";

export interface DisplayEntry {
  name: string;
  url: string;
  field_label: string;
  place: string;
  region: string;
  lat: number;
  lon: number;
  elevation_m: number;
  units_hint: "us" | "metric";
  /** Optional: `resorts/<source_id>.(svg|png|webp)`, display only. */
  logo?: string;
  /** Optional: plain text, at most 200 characters (a note about the station), display only. */
  station_note?: string;
}

const KEYS: readonly string[] = [
  "name",
  "url",
  "field_label",
  "place",
  "region",
  "lat",
  "lon",
  "elevation_m",
  "units_hint",
];
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

function text(id: number, key: string, v: unknown, max: number): string {
  if (typeof v !== "string") throw new Error(`source ${id}: ${key} must be a string`);
  if (v.length === 0) throw new Error(`source ${id}: ${key} must not be empty`);
  if (FORBIDDEN_CHARS.test(v))
    throw new Error(`source ${id}: ${key} contains a control or format character`);
  if (Array.from(v).length > max)
    throw new Error(`source ${id}: ${key} longer than ${max} characters`);
  return v;
}

function num(id: number, key: string, v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
    throw new Error(`source ${id}: ${key} must be a number in ${min}..${max}`);
  return v;
}

export function loadDisplay(
  path: string,
  opts: { sources: ReadonlySet<number> },
): Map<number, DisplayEntry> {
  const doc = parseDocument(readFileSync(path, "utf8"));
  const firstError = doc.errors[0];
  if (firstError !== undefined) throw new Error(`display: ${path}: ${firstError.message}`);
  const top = doc.contents;
  if (!isMap(top)) throw new Error("display: top level must be a mapping");

  let version: unknown;
  let sources: unknown;
  for (const pair of top.items) {
    const k = isScalar(pair.key) ? pair.key.value : undefined;
    if (k === "version" && version === undefined) version = pair.value;
    else if (k === "sources" && sources === undefined) sources = pair.value;
    else throw new Error(`display: unexpected top-level key ${String(k)}`);
  }
  if (!isScalar(version) || version.value !== 1)
    throw new Error("display: version must be the number 1");
  if (!isMap(sources)) throw new Error("display: sources must be a mapping");

  const out = new Map<number, DisplayEntry>();
  for (const pair of sources.items) {
    if (!isScalar(pair.key)) throw new Error("display: source key must be a scalar");
    // Numbers are judged by their written form, so 07, 0x7, 7.0 and 1e1 are all refused.
    const raw =
      typeof pair.key.value === "string"
        ? pair.key.value
        : String(pair.key.source ?? pair.key.value);
    if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw)))
      throw new Error(`display: source key ${JSON.stringify(raw)} is not a canonical decimal`);
    const id = Number(raw);
    if (out.has(id)) throw new Error(`display: duplicate source ${id}`);
    if (!opts.sources.has(id)) throw new Error(`display: source ${id} is not a known source`);
    const node = pair.value;
    if (!isMap(node)) throw new Error(`source ${id}: entry must be a mapping`);
    const e = node.toJS(doc) as Record<string, unknown>;
    for (const k of Object.keys(e))
      if (!KEYS.includes(k) && k !== "logo" && k !== "station_note")
        throw new Error(`source ${id}: unknown key ${k}`);
    for (const k of KEYS)
      if (!Object.hasOwn(e, k)) throw new Error(`source ${id}: missing key ${k}`);

    const url = text(id, "url", e["url"], 300);
    if (!url.startsWith("https://") || /\s/u.test(url))
      throw new Error(`source ${id}: url must start with https:// and contain no spaces`);
    // §20.12: the region is a free label; a name outside regions.yaml is an open label
    const region = text(id, "region", e["region"], 64);
    if (region !== region.trim())
      throw new Error(`source ${id}: region must not have leading or trailing spaces`);
    const hint = e["units_hint"];
    if (hint !== "us" && hint !== "metric")
      throw new Error(`source ${id}: units_hint must be "us" or "metric"`);
    const elevation = num(id, "elevation_m", e["elevation_m"], -500, 9000);
    if (!Number.isInteger(elevation))
      throw new Error(`source ${id}: elevation_m must be an integer`);

    let logo: string | undefined;
    if (Object.hasOwn(e, "logo")) {
      const v = e["logo"];
      const m = typeof v === "string" ? /^resorts\/([0-9]{1,5})\.(?:svg|png|webp)$/.exec(v) : null;
      if (m?.[1] !== String(id))
        throw new Error(`source ${id}: logo must be resorts/${String(id)}.svg, .png or .webp`);
      logo = v as string;
    }

    out.set(id, {
      name: text(id, "name", e["name"], 100),
      url,
      field_label: text(id, "field_label", e["field_label"], 100),
      place: text(id, "place", e["place"], 100),
      region,
      lat: num(id, "lat", e["lat"], -90, 90),
      lon: num(id, "lon", e["lon"], -180, 180),
      elevation_m: elevation,
      units_hint: hint,
      ...(logo === undefined ? {} : { logo }),
      ...(Object.hasOwn(e, "station_note")
        ? { station_note: text(id, "station_note", e["station_note"], 200) }
        : {}),
    });
  }
  return out;
}
