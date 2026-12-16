/**
 * Display titles for series, keyed by the `series` id in post front matter.
 * A series without an entry here falls back to the title of its first part.
 */
export const SERIES_TITLES: Readonly<Record<string, string>> = {
  snifleaf: 'SnifLeaf: designing a native macOS HTTP inspector',
};

export function getSeriesTitle(seriesId: string, fallback: string): string {
  return SERIES_TITLES[seriesId] ?? fallback;
}
