// The SPEC §6.3 observation series (POWOBS/1, POWOBS/2 and the depth-gain POWOBS/3 of docs/oracle.md §20.3): the one implementation, used by settle.ts and the
// admin tools. Pure.

/** SPEC §6.3 observation series; the source id is printed on each day line only in POWOBS/2. */
export function seriesText(s: {
  format: "POWOBS/1" | "POWOBS/2" | "POWOBS/3";
  /** §20.17: 10 for a 10 mm-floor depth market (a `floor_mm=10` header line); absent = 20. */
  floorMm?: 10 | 20;
  sourceId: number;
  rulesHash: Uint8Array;
  days: { day: string; mm: number; sourceId: number; startMm?: number; endMm?: number }[];
}): string {
  // §20.17: a POWOBS/3 header line floor_mm=10 follows rules_hash when the floor is 10; absent means 20
  if (s.floorMm !== undefined && (s.format !== "POWOBS/3" || s.floorMm !== 10))
    throw new Error("floor_mm is only written as 10, in POWOBS/3");
  const floorLine = s.floorMm === 10 ? "floor_mm=10\n" : "";
  const head = `${s.format}\nsource_id=${s.sourceId}\nrules_hash=${Buffer.from(s.rulesHash).toString("hex")}\n${floorLine}`;
  const lines = s.days.map((d) => {
    if (s.format === "POWOBS/3") {
      if (d.startMm === undefined || d.endMm === undefined)
        throw new Error("POWOBS/3 needs the start and end depth of every day");
      // {date},{day value mm},{source_id},{start depth mm},{end depth mm}
      return `${d.day},${d.mm},${d.sourceId},${d.startMm},${d.endMm}`;
    }
    return s.format === "POWOBS/2" ? `${d.day},${d.mm},${d.sourceId}` : `${d.day},${d.mm}`;
  });
  return `${head}${lines.map((l) => `${l}\n`).join("")}`;
}
