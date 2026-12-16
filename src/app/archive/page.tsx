import MainHeader from '../components/MainHeader';
import Link from 'next/link';
import type { Metadata } from 'next';
import { getAllWriting } from '../../data/writing';
import { postKey } from '../../lib/writing-item';
import { formatShortDate, groupByYear } from '../../lib/writing-selection';
import { archivePageMetadata } from '../../lib/site-config';
import SiteFooter from '../components/SiteFooter';

export const metadata: Metadata = archivePageMetadata;

export default async function ArchivePage() {
  const all = await getAllWriting();
  const years = groupByYear(all);

  return (
    <>
      <MainHeader minimal />
      <div className="home-page">
        <div className="home-layout">
          <main className="home-page-main">
            <article>
              <h1 className="home-title">All writing</h1>
              <p className="home-archive-lede">
                {all.length} {all.length === 1 ? 'post' : 'posts'} across Systems, Ops, and Blog, newest first.{' '}
                <Link href="/">Back to home</Link>
              </p>

              {years.map(({ year, posts }) => (
                <section key={year} className="home-archive-year" aria-labelledby={`archive-${year}`}>
                  <h2 id={`archive-${year}`} className="home-archive-year-title">{year}</h2>
                  <ul className="home-archive-list">
                    {posts.map((post) => (
                      <li key={postKey(post)} className="home-archive-item">
                        <span className="home-post-date home-archive-date">{formatShortDate(post.date)}</span>
                        <span className={`home-post-source home-post-source--${post.source}`}>
                          {post.sourceLabel}
                        </span>
                        <Link href={post.href} className="home-archive-link">
                          {post.title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </article>
          </main>
        </div>
        <SiteFooter />
      </div>
    </>
  );
}
