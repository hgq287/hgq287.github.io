import BlogHeader from '../../components/BlogHeader';
import { Metadata } from 'next';
import Link from 'next/link';
import { SystemsRepository } from '../../../data/systems.repository';
import { OPS_SLUGS_MOVED_FROM_SYSTEMS, OpsRepository } from '../../../data/ops.repository';
import { buildArticleJsonLd } from '../../../lib/json-ld';
import { OG_IMAGE_PATH, SITE_ORIGIN } from '../../../lib/site-config';
import ArticleMarkdown from '../../components/ArticleMarkdown';
import ArticleMiniMap from '../../components/ArticleMiniMap';
import BlogSidebar from '../../components/BlogSidebar';
import PostMeta from '../../components/PostMeta';
import SiteFooter from '../../components/SiteFooter';
import { JsonLd } from '../../components/JsonLd';
import SeriesNav from '../../components/SeriesNav';
import { loadSeriesNavigation } from '../../../data/series-navigation';

interface PageProps {
  params: Promise<{ slug: string }>;
}

function isMovedToOps(slug: string): boolean {
  return (OPS_SLUGS_MOVED_FROM_SYSTEMS as readonly string[]).includes(slug);
}

export async function generateStaticParams() {
  const list = await SystemsRepository.getAllPostsMetadata();
  const moved = OPS_SLUGS_MOVED_FROM_SYSTEMS.map((slug) => ({ slug }));
  return [...list.map((item) => ({ slug: item.slug })), ...moved];
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;

  if (isMovedToOps(slug)) {
    const post = await OpsRepository.getPostBySlug(slug);
    const path = `/ops/${slug}`;
    return {
      title: post?.title ?? 'Moved to Ops',
      description: post?.excerpt ?? 'This note now lives under Ops.',
      alternates: { canonical: path },
      robots: { index: false, follow: true },
    };
  }

  const post = await SystemsRepository.getPostBySlug(slug);
  if (!post) return { title: "Article not found | Hg's Portfolio" };

  const path = `/systems/${post.slug}`;
  const publishedTime = new Date(post.date).toISOString();
  const ogImage = {
    url: OG_IMAGE_PATH,
    width: 1200,
    height: 630,
    alt: post.title,
  };

  return {
    title: post.title,
    description: post.excerpt,
    keywords: post.tags,
    alternates: {
      canonical: path,
    },
    openGraph: {
      type: 'article',
      url: path,
      siteName: "Hg's Portfolio",
      title: post.title,
      description: post.excerpt,
      publishedTime,
      tags: post.tags,
      images: [ogImage],
    },
    twitter: {
      card: 'summary_large_image',
      title: post.title,
      description: post.excerpt,
      images: [OG_IMAGE_PATH],
    },
  };
}

export default async function SystemsPostPage({ params }: PageProps) {
  const { slug } = await params;

  if (isMovedToOps(slug)) {
    const post = await OpsRepository.getPostBySlug(slug);
    const href = `/ops/${slug}`;
    return (
      <div className="blog-page">
        <BlogHeader title="Moved to Ops" headline="This cloud note now lives under Ops." />
        <div className="blog-layout">
          <main className="blog-main">
            <h1 className="blog-article-title">Moved to Ops</h1>
            <p className="blog-prose" style={{ marginTop: '1rem' }}>
              {post ? (
                <>
                  <strong>{post.title}</strong> is now an Ops article.
                </>
              ) : (
                <>This note moved to the Ops section.</>
              )}
            </p>
            <Link href={href} className="blog-prose" style={{ marginTop: '1rem', display: 'inline-block' }}>
              Continue to {href} &rarr;
            </Link>
          </main>
        </div>
        <SiteFooter />
      </div>
    );
  }

  const currentPost = await SystemsRepository.getPostBySlug(slug);

  if (!currentPost) {
    return (
      <div className="blog-page">
        <BlogHeader title="Systems" headline="Article not found" />
        <div className="blog-layout">
          <main className="blog-main">
            <h1 className="blog-article-title">404</h1>
            <p className="blog-prose" style={{ marginTop: '1rem' }}>Page not found.</p>
            <Link href="/systems" className="blog-prose" style={{ marginTop: '1rem', display: 'inline-block' }}>
              &larr; Back to Systems
            </Link>
          </main>
        </div>
        <SiteFooter />
      </div>
    );
  }

  const allMetadata = await SystemsRepository.getAllPostsMetadata();

  const seriesNavigation = await loadSeriesNavigation('systems', currentPost.slug);

  const articleUrl = `${SITE_ORIGIN}/systems/${currentPost.slug}`;
  const articleJsonLd = buildArticleJsonLd({
    headline: currentPost.title,
    description: currentPost.excerpt,
    url: articleUrl,
    datePublished: new Date(currentPost.date).toISOString(),
    sectionLabel: 'Systems',
    sectionPath: '/systems',
  });

  return (
    <div className="blog-page">
      <JsonLd data={articleJsonLd} />
      <BlogHeader title={currentPost.title} headline={currentPost.excerpt} />
      <div className="blog-layout">
        <BlogSidebar
          allPostsMetadata={allMetadata}
          activeSlug={currentPost.slug}
          basePath="/systems"
          sidebarTitle="All Articles"
          variant="desktop"
        />
        <main className="blog-main">
          <BlogSidebar
            allPostsMetadata={allMetadata}
            activeSlug={currentPost.slug}
            basePath="/systems"
            sidebarTitle="All Articles"
            variant="mobile"
          />
          <article>
            <h1 className="blog-article-title">{currentPost.title}</h1>
            <div className="blog-article-meta">
              <PostMeta date={currentPost.date} tags={currentPost.tags} tagBasePath="/systems" />
            </div>
            {seriesNavigation ? <SeriesNav navigation={seriesNavigation} /> : null}
            <div className="blog-prose">
              <ArticleMarkdown content={currentPost.content} />
            </div>
          </article>
        </main>
        <ArticleMiniMap content={currentPost.content} />
      </div>
      <SiteFooter />
    </div>
  );
}
