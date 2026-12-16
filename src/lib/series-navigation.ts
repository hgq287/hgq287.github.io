import { toWritingItems, type WritingSource } from './writing-item';
import { getSeriesNavigation, type SeriesNavigation } from './writing-selection';
import type { PostMetadata } from '../types/post.types';

/**
 * series navigation for a post shown inside a section
 * index page, using only that section's posts.
 */
export function seriesNavigationWithinSection(
  posts: PostMetadata[],
  source: WritingSource,
  slug: string
): SeriesNavigation | null {
  return getSeriesNavigation(toWritingItems(posts, source), { source, slug });
}
