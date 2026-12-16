import MainHeader from './components/MainHeader';
import Link from 'next/link';
import type { Metadata } from 'next';
import { getAllWriting } from '../data/writing';
import { postKey, type WritingItem, type WritingSource } from '../lib/writing-item';
import {
  buildRecentEntries,
  countBySource,
  formatShortDate,
  postsInRecentEntries,
  selectFeatured,
  selectTopicPosts,
  truncateText,
  type RecentEntry,
} from '../lib/writing-selection';
import { IntroRepository } from '../data/intro.repository';
import { AUTHOR_NAME, AUTHOR_ROLE, homePageMetadata } from '../lib/site-config';
import SiteFooter from './components/SiteFooter';

export const metadata: Metadata = homePageMetadata;

const RECENT_SLOTS = 5;
const EXCERPT_MAX = 140;
const TOPIC_POSTS_PER_CARD = 3;

const TOPIC_CARDS: { source: WritingSource; label: string; description: string; href: string }[] = [
  { source: 'systems', label: 'Systems', description: 'System design notes', href: '/systems' },
  { source: 'ops', label: 'Ops', description: 'Running and paying for infra', href: '/ops' },
  { source: 'blog', label: 'Blog', description: 'Other notes', href: '/blog' },
];

function SourceLabel({ post }: { post: WritingItem }) {
  return (
    <span className={`home-post-source home-post-source--${post.source}`}>
      {post.sourceLabel}
    </span>
  );
}

function RecentEntryItem({ entry }: { entry: RecentEntry }) {
  if (entry.kind === 'series') {
    const section = entry.parts[0];
    const sameSection = entry.parts.every((p) => p.source === section.source);
    return (
      <li className="home-post-item home-series-item">
        <div className="home-post-meta">
          <span className="home-post-date">{formatShortDate(entry.date)}</span>
          {sameSection ? <SourceLabel post={section} /> : null}
          <span className="home-series-badge">
            Series, {entry.parts.length} {entry.parts.length === 1 ? 'part' : 'parts'}
          </span>
        </div>
        <p className="home-series-title">{entry.title}</p>
        <ol className="home-series-parts">
          {entry.parts.map((part) => (
            <li key={postKey(part)}>
              <Link href={part.href}>{part.title}</Link>
            </li>
          ))}
        </ol>
      </li>
    );
  }

  const { post } = entry;
  return (
    <li className="home-post-item">
      <div className="home-post-meta">
        <span className="home-post-date">{formatShortDate(post.date)}</span>
        <SourceLabel post={post} />
      </div>
      <Link href={post.href} className="home-post-link">
        {post.title}
      </Link>
      {post.excerpt ? (
        <p className="home-post-excerpt">{truncateText(post.excerpt, EXCERPT_MAX)}</p>
      ) : null}
    </li>
  );
}

export default async function Home() {
  const intro = IntroRepository.getIntro();
  const all = await getAllWriting();

  const featured = selectFeatured(all);
  const recent = buildRecentEntries(all, RECENT_SLOTS);

  const shown = new Set<string>([
    ...featured.map(postKey),
    ...postsInRecentEntries(recent).map(postKey),
  ]);

  return (
    <>
      <MainHeader minimal />
      <div className="home-page">
        <div className="home-layout">
          <main className="home-page-main">
            <article>
              <header className="home-heading">
                <h1 className="home-title">{AUTHOR_NAME}</h1>
                <p className="home-role">{AUTHOR_ROLE}</p>
              </header>
              {intro?.intro && (
                <div className="home-intro">
                  {intro.intro
                    .split(/\n\n+/)
                    .filter((s) => s.trim())
                    .map((paragraph, i) => (
                      <p key={i}>{paragraph.trim()}</p>
                    ))}
                </div>
              )}

              {featured.length > 0 && (
                <section className="home-section home-start" aria-labelledby="home-start-title">
                  <h2 id="home-start-title" className="home-section-title">Start here</h2>
                  <ol className="home-start-list">
                    {featured.map((post) => (
                      <li key={postKey(post)} className="home-start-item">
                        <Link href={post.href} className="home-start-link">
                          {post.title}
                        </Link>
                        <SourceLabel post={post} />
                      </li>
                    ))}
                  </ol>
                </section>
              )}

              <section className="home-section home-writing" aria-labelledby="home-writing-title">
                <div className="home-section-head">
                  <h2 id="home-writing-title" className="home-writing-title">Recent writing</h2>
                  <Link href="/archive" className="home-section-more">All writing</Link>
                </div>

                {recent.length === 0 ? (
                  <p className="text-sm">No posts yet.</p>
                ) : (
                  <ul className="home-posts">
                    {recent.map((entry) => (
                      <RecentEntryItem
                        key={entry.kind === 'series' ? `series-${entry.seriesId}` : postKey(entry.post)}
                        entry={entry}
                      />
                    ))}
                  </ul>
                )}
              </section>

              <section className="home-section home-topics" aria-labelledby="home-topics-title">
                <h2 id="home-topics-title" className="home-section-title">Browse by topic</h2>
                <div className="home-topic-grid">
                  {TOPIC_CARDS.map((card) => {
                    const count = countBySource(all, card.source);
                    const picks = selectTopicPosts(all, card.source, shown, TOPIC_POSTS_PER_CARD);
                    return (
                      <div key={card.source} className="home-topic-card">
                        <div className="home-topic-head">
                          <h3 className="home-topic-name">
                            <Link href={card.href}>{card.label}</Link>
                          </h3>
                          <span className="home-topic-count">{count}</span>
                        </div>
                        <p className="home-topic-desc">{card.description}</p>
                        {picks.length > 0 && (
                          <ul className="home-topic-list">
                            {picks.map((post) => (
                              <li key={postKey(post)}>
                                <Link href={post.href}>{post.title}</Link>
                              </li>
                            ))}
                          </ul>
                        )}
                        <Link href={card.href} className="home-topic-all">
                          All {count}
                        </Link>
                      </div>
                    );
                  })}
                </div>
              </section>
            </article>
          </main>
        </div>
        <SiteFooter />
      </div>
    </>
  );
}
