import { compareByDateDesc, postKey, type WritingItem, type WritingSource } from './writing-item';
import { getSeriesTitle } from '../data/series';

export type RecentPostEntry = {
  kind: 'post';
  /** Date used for sorting: the post date. */
  date: string;
  post: WritingItem;
};

export type RecentSeriesEntry = {
  kind: 'series';
  /** Date used for sorting: the newest part. */
  date: string;
  seriesId: string;
  title: string;
  /** Parts in reading order (`seriesOrder`, then date). */
  parts: WritingItem[];
};

export type RecentEntry = RecentPostEntry | RecentSeriesEntry;

export type SeriesNavigation = {
  seriesId: string;
  title: string;
  /** 1-based position of the current post in `parts`. */
  partNumber: number;
  parts: WritingItem[];
  previous: WritingItem | null;
  next: WritingItem | null;
};

export type ArchiveYear = {
  year: string;
  posts: WritingItem[];
};

function time(date: string): number {
  return new Date(date).getTime();
}

/** Reading order inside a series: `seriesOrder` first, then date (oldest first), then title. */
export function compareSeriesParts(a: WritingItem, b: WritingItem): number {
  const ao = a.seriesOrder ?? Number.POSITIVE_INFINITY;
  const bo = b.seriesOrder ?? Number.POSITIVE_INFINITY;
  if (ao !== bo) return ao - bo;
  const diff = time(a.date) - time(b.date);
  if (diff !== 0) return diff;
  return a.title.localeCompare(b.title);
}

function seriesIdOf(post: WritingItem): string | null {
  const id = post.series?.trim();
  return id ? id : null;
}

/** Groups posts by series id. Posts without a series are not included. */
export function groupSeriesParts(posts: WritingItem[]): Map<string, WritingItem[]> {
  const groups = new Map<string, WritingItem[]>();
  for (const post of posts) {
    const id = seriesIdOf(post);
    if (!id) continue;
    const list = groups.get(id);
    if (list) list.push(post);
    else groups.set(id, [post]);
  }
  for (const list of groups.values()) list.sort(compareSeriesParts);
  return groups;
}

function newestDate(posts: WritingItem[]): string {
  return posts.reduce((latest, p) => (time(p.date) > time(latest) ? p.date : latest), posts[0].date);
}

/**
 * Builds the "Recent writing" entries: each series becomes one entry, dated by its
 * newest part, and every other post is its own entry. Newest first, cut to `limit`.
 */
export function buildRecentEntries(posts: WritingItem[], limit: number): RecentEntry[] {
  const groups = groupSeriesParts(posts);
  const entries: RecentEntry[] = [];

  for (const [seriesId, parts] of groups) {
    entries.push({
      kind: 'series',
      date: newestDate(parts),
      seriesId,
      title: getSeriesTitle(seriesId, parts[0].title),
      parts,
    });
  }

  for (const post of posts) {
    if (seriesIdOf(post)) continue;
    entries.push({ kind: 'post', date: post.date, post });
  }

  entries.sort((a, b) => {
    const diff = time(b.date) - time(a.date);
    if (diff !== 0) return diff;
    return entryTitle(a).localeCompare(entryTitle(b));
  });

  return entries.slice(0, Math.max(0, limit));
}

export function entryTitle(entry: RecentEntry): string {
  return entry.kind === 'series' ? entry.title : entry.post.title;
}

/** Every post shown in a list of recent entries, including all parts of a shown series. */
export function postsInRecentEntries(entries: RecentEntry[]): WritingItem[] {
  return entries.flatMap((e) => (e.kind === 'series' ? e.parts : [e.post]));
}

/** Posts pinned with `featured: true`, newest first. */
export function selectFeatured(posts: WritingItem[]): WritingItem[] {
  return posts.filter((p) => p.featured === true).sort(compareByDateDesc);
}

/**
 * Newest posts from one section, skipping posts whose key is in `exclude`, up to `count`.
 */
export function selectTopicPosts(
  posts: WritingItem[],
  source: WritingSource,
  exclude: ReadonlySet<string>,
  count: number
): WritingItem[] {
  return posts
    .filter((p) => p.source === source && !exclude.has(postKey(p)))
    .sort(compareByDateDesc)
    .slice(0, Math.max(0, count));
}

export function countBySource(posts: WritingItem[], source: WritingSource): number {
  return posts.filter((p) => p.source === source).length;
}

/**
 * Series navigation for one post, or null when the post is not part of a series
 * or is the only published part.
 */
export function getSeriesNavigation(
  allPosts: WritingItem[],
  current: Pick<WritingItem, 'source' | 'slug'>
): SeriesNavigation | null {
  const key = postKey(current);
  const post = allPosts.find((p) => postKey(p) === key);
  const seriesId = post ? seriesIdOf(post) : null;
  if (!seriesId) return null;

  const parts = groupSeriesParts(allPosts).get(seriesId) ?? [];
  const index = parts.findIndex((p) => postKey(p) === key);
  if (index < 0 || parts.length < 2) return null;

  return {
    seriesId,
    title: getSeriesTitle(seriesId, parts[0].title),
    partNumber: index + 1,
    parts,
    previous: index > 0 ? parts[index - 1] : null,
    next: index < parts.length - 1 ? parts[index + 1] : null,
  };
}

/** All posts grouped by year, newest year first, newest post first within a year. */
export function groupByYear(posts: WritingItem[]): ArchiveYear[] {
  const byYear = new Map<string, WritingItem[]>();
  for (const post of [...posts].sort(compareByDateDesc)) {
    const year = String(new Date(post.date).getUTCFullYear());
    const list = byYear.get(year);
    if (list) list.push(post);
    else byYear.set(year, [post]);
  }
  return [...byYear.entries()]
    .sort(([a], [b]) => Number(b) - Number(a))
    .map(([year, yearPosts]) => ({ year, posts: yearPosts }));
}

/** Short date like "Dec 12, 2026". Formatted in UTC so the day never shifts by time zone. */
export function formatShortDate(date: string): string {
  return new Date(date).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** Cuts text to about `max` characters at a word boundary and adds an ellipsis. */
export function truncateText(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base.replace(/[\s,;:.]+$/, '')}...`;
}
