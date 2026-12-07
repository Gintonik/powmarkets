// Docs search (pure, unit-tested): titles and section headings only, every typed word must appear.

export interface DocIndexEntry {
  /** The page title or section heading. */
  title: string;
  /** The page it is on. */
  page: string;
  href: string;
}

export function searchDocs(index: readonly DocIndexEntry[], q: string, limit = 8): DocIndexEntry[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const hits = index.filter((e) => words.every((w) => `${e.title} ${e.page}`.toLowerCase().includes(w)));
  // headings that match on their own words first, then the rest
  const own = (e: DocIndexEntry) => words.every((w) => e.title.toLowerCase().includes(w));
  return [...hits.filter(own), ...hits.filter((e) => !own(e))].slice(0, limit);
}

/** Previous / next page in reading order. */
export function neighbours<T extends { slug: string }>(pages: readonly T[], slug: string): { prev: T | null; next: T | null } {
  const i = pages.findIndex((p) => p.slug === slug);
  if (i < 0) return { prev: null, next: null };
  return { prev: pages[i - 1] ?? null, next: pages[i + 1] ?? null };
}
