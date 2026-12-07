// Seasonal region filter (docs/webapp.md §3.8): in-season regions are chips, off-season ones sit under one
// collapsed "Off-season" entry and show settled markets only. No "no markets because" card for them.

export interface Region {
  name: string;
  code: string;
  in_season: boolean;
  season_label: string;
}

export interface RegionFilterModel {
  chips: { code: string; name: string; selected: boolean }[];
  offSeason: { code: string; name: string; season_label: string; selected: boolean }[];
  offSeasonOpen: boolean;
  settledOnly: boolean;
}

export function regionFilterModel(regions: Region[], selected: string | null): RegionFilterModel {
  const sel = selected === null ? null : (regions.find((r) => r.code === selected) ?? null);
  const offSelected = sel !== null && !sel.in_season;
  const allSelected = sel === null;
  return {
    chips: [
      { code: "all", name: "All", selected: allSelected },
      ...regions
        .filter((r) => r.in_season)
        .map((r) => ({ code: r.code, name: r.name, selected: sel?.code === r.code })),
    ],
    offSeason: regions
      .filter((r) => !r.in_season)
      .map((r) => ({
        code: r.code,
        name: r.name,
        season_label: r.season_label,
        selected: sel?.code === r.code,
      })),
    offSeasonOpen: offSelected,
    settledOnly: offSelected,
  };
}

export function regionEmptyState(region: Region | null, openMarkets: number): string | null {
  if (region !== null && !region.in_season) return null;
  if (openMarkets > 0) return null;
  return "No storms here right now. We open a market when one lines up.";
}
