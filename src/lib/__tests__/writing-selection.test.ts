import { toWritingItems, type WritingItem, type WritingSource } from '../writing-item';
import {
  buildRecentEntries,
  formatShortDate,
  getSeriesNavigation,
  groupByYear,
  postsInRecentEntries,
  selectFeatured,
  selectTopicPosts,
  truncateText,
} from '../writing-selection';
import type { PostMetadata } from '../../types/post.types';

function post(
  slug: string,
  date: string,
  extra: Partial<PostMetadata> = {}
): PostMetadata {
  return { slug, title: extra.title ?? slug, date, excerpt: '', tags: [], ...extra };
}

function items(source: WritingSource, posts: PostMetadata[]): WritingItem[] {
  return toWritingItems(posts, source);
}

const systems = items('systems', [
  post('leaf-4', '2026-12-12', { series: 'snifleaf', seriesOrder: 4 }),
  post('leaf-3', '2026-12-10', { series: 'snifleaf', seriesOrder: 3 }),
  post('leaf-2', '2026-12-08', { series: 'snifleaf', seriesOrder: 2 }),
  post('leaf-1', '2026-12-06', { series: 'snifleaf', seriesOrder: 1 }),
  post('tauri', '2026-08-21'),
  post('kafka', '2026-07-02', { featured: true }),
]);
const ops = items('ops', [
  post('n8n', '2026-11-14'),
  post('profiles', '2026-09-16'),
  post('costs', '2026-09-04'),
]);
const blog = items('blog', [post('oauth', '2025-05-11', { featured: true })]);
const all = [...systems, ...ops, ...blog];

describe('buildRecentEntries', () => {
  it('collapses a series into one slot dated by its newest part, with parts in order', () => {
    const entries = buildRecentEntries(all, 5);
    expect(entries.map((e) => (e.kind === 'series' ? `series:${e.seriesId}` : e.post.slug))).toEqual([
      'series:snifleaf',
      'n8n',
      'profiles',
      'costs',
      'tauri',
    ]);
    const series = entries[0];
    if (series.kind !== 'series') throw new Error('expected a series entry');
    expect(series.date).toBe('2026-12-12');
    expect(series.title).toBe('SnifLeaf: designing a native macOS HTTP inspector');
    expect(series.parts.map((p) => p.slug)).toEqual(['leaf-1', 'leaf-2', 'leaf-3', 'leaf-4']);
  });

  it('counts slots, not posts, when applying the limit', () => {
    expect(buildRecentEntries(all, 2)).toHaveLength(2);
    expect(buildRecentEntries(all, 0)).toEqual([]);
  });

  it('orders parts by seriesOrder even when dates disagree, and falls back to date', () => {
    const mixed = items('systems', [
      post('b', '2026-01-01', { series: 'x', seriesOrder: 2 }),
      post('a', '2026-03-01', { series: 'x', seriesOrder: 1 }),
      post('c', '2026-02-01', { series: 'x' }),
    ]);
    const [entry] = buildRecentEntries(mixed, 5);
    if (entry.kind !== 'series') throw new Error('expected a series entry');
    expect(entry.parts.map((p) => p.slug)).toEqual(['a', 'b', 'c']);
    // Unknown series id: title falls back to the first part.
    expect(entry.title).toBe('a');
  });

  it('places an older series by its newest part', () => {
    const posts = items('ops', [
      post('new', '2026-06-01'),
      post('s1', '2026-01-01', { series: 'snifleaf', seriesOrder: 1 }),
      post('s2', '2026-05-01', { series: 'snifleaf', seriesOrder: 2 }),
    ]);
    const entries = buildRecentEntries(posts, 5);
    expect(entries.map((e) => e.kind)).toEqual(['post', 'series']);
  });
});

describe('selectFeatured', () => {
  it('returns featured posts, newest first', () => {
    expect(selectFeatured(all).map((p) => p.slug)).toEqual(['kafka', 'oauth']);
  });

  it('returns an empty list when nothing is featured', () => {
    expect(selectFeatured(ops)).toEqual([]);
  });
});

describe('selectTopicPosts', () => {
  it('skips posts already shown in recent writing or start here', () => {
    const recent = buildRecentEntries(all, 5);
    const shown = new Set([
      ...selectFeatured(all).map((p) => `${p.source}/${p.slug}`),
      ...postsInRecentEntries(recent).map((p) => `${p.source}/${p.slug}`),
    ]);
    // Every systems post except kafka (start here) is either in the series or tauri (recent).
    expect(selectTopicPosts(all, 'systems', shown, 3)).toEqual([]);
    expect(selectTopicPosts(all, 'ops', shown, 3)).toEqual([]);
    expect(selectTopicPosts(all, 'blog', shown, 3)).toEqual([]);
  });

  it('returns newest first, limited to count, and only from the section', () => {
    const picks = selectTopicPosts(all, 'systems', new Set(['systems/leaf-4']), 2);
    expect(picks.map((p) => p.slug)).toEqual(['leaf-3', 'leaf-2']);
  });
});

describe('getSeriesNavigation', () => {
  it('returns part number, previous, and next', () => {
    const nav = getSeriesNavigation(all, { source: 'systems', slug: 'leaf-2' });
    expect(nav?.partNumber).toBe(2);
    expect(nav?.parts).toHaveLength(4);
    expect(nav?.previous?.slug).toBe('leaf-1');
    expect(nav?.next?.slug).toBe('leaf-3');
  });

  it('has no previous on the first part and no next on the last', () => {
    expect(getSeriesNavigation(all, { source: 'systems', slug: 'leaf-1' })?.previous).toBeNull();
    expect(getSeriesNavigation(all, { source: 'systems', slug: 'leaf-4' })?.next).toBeNull();
  });

  it('returns null for posts outside a series and for a series with one part', () => {
    expect(getSeriesNavigation(all, { source: 'ops', slug: 'n8n' })).toBeNull();
    const single = items('ops', [post('only', '2026-01-01', { series: 'solo', seriesOrder: 1 })]);
    expect(getSeriesNavigation(single, { source: 'ops', slug: 'only' })).toBeNull();
  });
});

describe('groupByYear', () => {
  it('groups by year, newest year first and newest post first', () => {
    const groups = groupByYear(all);
    expect(groups.map((g) => g.year)).toEqual(['2026', '2025']);
    expect(groups[0].posts[0].slug).toBe('leaf-4');
    expect(groups[1].posts.map((p) => p.slug)).toEqual(['oauth']);
  });
});

describe('formatting', () => {
  it('formats short dates in UTC', () => {
    expect(formatShortDate('2026-12-12T00:00:00.000Z')).toBe('Dec 12, 2026');
  });

  it('truncates at a word boundary', () => {
    const text = 'one two three four five six seven eight nine ten';
    expect(truncateText(text, 20)).toBe('one two three four...');
    expect(truncateText('short', 20)).toBe('short');
  });
});
