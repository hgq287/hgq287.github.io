import { PostMetadata } from '../types/post.types';
import { CONTENT_SECTION_LABEL, type ContentSection } from './content-sections';

export type WritingSource = ContentSection;

/** A post plus the section it belongs to and its URL. */
export type WritingItem = PostMetadata & {
  source: WritingSource;
  href: string;
  sourceLabel: string;
};

export function postKey(post: Pick<WritingItem, 'source' | 'slug'>): string {
  return `${post.source}/${post.slug}`;
}

/** Adds section and URL to posts that all come from one section. Safe for client components. */
export function toWritingItems(posts: PostMetadata[], source: WritingSource): WritingItem[] {
  return posts.map((p) => ({
    ...p,
    featured: p.featured === true,
    source,
    href: `/${source}/${p.slug}`,
    sourceLabel: CONTENT_SECTION_LABEL[source],
  }));
}

/** Newest first. Ties keep a stable order by title, then slug. */
export function compareByDateDesc(
  a: Pick<WritingItem, 'date' | 'title' | 'slug'>,
  b: Pick<WritingItem, 'date' | 'title' | 'slug'>
): number {
  const diff = new Date(b.date).getTime() - new Date(a.date).getTime();
  if (diff !== 0) return diff;
  return a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug);
}
