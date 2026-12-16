import { getAllWriting, type WritingSource } from './writing';
import { getSeriesNavigation, type SeriesNavigation } from '../lib/writing-selection';

/**
 * Series navigation for an article page. Looks across all sections, so a series
 * can span sections. Returns null when the post is not in a series.
 * Server only: reads content files.
 */
export async function loadSeriesNavigation(
  source: WritingSource,
  slug: string
): Promise<SeriesNavigation | null> {
  const all = await getAllWriting();
  return getSeriesNavigation(all, { source, slug });
}
