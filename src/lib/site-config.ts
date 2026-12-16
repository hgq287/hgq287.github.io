import type { Metadata } from 'next';

export const SITE_ORIGIN = 'https://hgq287.github.io';

export const SITE_NAME = "Hg's Portfolio";

/** Default `<title>` and OG title (aligned with intro: Systems + Principal AI). */
export const SITE_TITLE_DEFAULT =
  'Hung Q. Truong | Systems Architect & Principal AI Engineer';

/** ~155 chars: portfolio + positioning for snippets. */
export const SITE_DESCRIPTION =
  'Systems Architect, 15+ years. Shared engines in Rust, Swift, and C++. Edge AI, on-device inference, and delivery on GCP and GitHub Actions.';

export const AUTHOR_NAME = 'Hung Q. Truong';

/** Role line shown under the name on the home page (same wording as SITE_TITLE_DEFAULT). */
export const AUTHOR_ROLE = 'Systems Architect & Principal AI Engineer';

export const AUTHOR_SAME_AS = [
  'https://www.linkedin.com/in/hgq287',
  'https://github.com/hgq287',
  'https://stackoverflow.com/users/12345813/hgq287',
] as const;

/** Shared OG / Twitter preview (1200×630; PNG generated from og-default.svg via `npm run generate-og`). */
export const OG_IMAGE_PATH = '/og-default.png';

const metadataBase = new URL(SITE_ORIGIN);

const ogImageEntry = {
  url: OG_IMAGE_PATH,
  width: 1200,
  height: 630,
  alt: `${AUTHOR_NAME} | ${SITE_NAME}`,
};

/** Google Search Console HTML-tag ownership. Env overrides; default is the public verification token. */
const googleSiteVerification =
  process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION?.trim() ||
  'OHqTl_CUC6UNI90uBoGk9FSiU9orGMSq7dWROOccWms';

export const rootMetadata = {
  metadataBase,
  title: {
    default: SITE_TITLE_DEFAULT,
    template: `%s | ${SITE_NAME}`,
  },
  description: SITE_DESCRIPTION,
  openGraph: {
    type: 'website',
    locale: 'en_US',
    url: '/',
    siteName: SITE_NAME,
    title: SITE_TITLE_DEFAULT,
    description: SITE_DESCRIPTION,
    images: [ogImageEntry],
  },
  twitter: {
    card: 'summary_large_image' as const,
    title: SITE_TITLE_DEFAULT,
    description: SITE_DESCRIPTION,
    images: [OG_IMAGE_PATH],
  },
  ...(googleSiteVerification
    ? { verification: { google: googleSiteVerification } }
    : {}),
} satisfies Metadata;

export const homePageMetadata = {
  title: SITE_TITLE_DEFAULT,
  description: SITE_DESCRIPTION,
  alternates: {
    canonical: '/',
  },
  openGraph: {
    title: SITE_TITLE_DEFAULT,
    description: SITE_DESCRIPTION,
    url: '/',
    images: [ogImageEntry],
  },
  twitter: {
    title: SITE_TITLE_DEFAULT,
    description: SITE_DESCRIPTION,
    images: [OG_IMAGE_PATH],
  },
} satisfies Metadata;

export const blogIndexMetadata = {
  title: 'Blog',
  description:
    'Engineering notes: architecture, patterns, OAuth, Next.js, and tooling. Same voice as the systems blueprints: practical and stack-specific where it helps.',
  alternates: {
    canonical: '/blog',
  },
  openGraph: {
    title: `Blog | ${SITE_NAME}`,
    description:
      'Engineering notes on architecture, security, Next.js, OAuth, and patterns.',
    url: '/blog',
    images: [ogImageEntry],
  },
  twitter: {
    card: 'summary_large_image' as const,
    title: `Blog | ${SITE_NAME}`,
    description:
      'Engineering notes on architecture, security, Next.js, OAuth, and patterns.',
    images: [OG_IMAGE_PATH],
  },
} satisfies Metadata;

export const systemsIndexMetadata = {
  title: 'Systems',
  description:
    'Systems notes and playbooks: edge AI, desktop engines, Kafka, gRPC, Docker — written to run, not to present.',
  alternates: {
    canonical: '/systems',
  },
  openGraph: {
    title: `Systems | ${SITE_NAME}`,
    description: 'Edge AI, desktop (Tauri/Rust), Kafka, gRPC, and Docker notes.',
    url: '/systems',
    images: [ogImageEntry],
  },
  twitter: {
    card: 'summary_large_image' as const,
    title: `Systems | ${SITE_NAME}`,
    description: 'Edge AI, desktop (Tauri/Rust), Kafka, gRPC, and Docker notes.',
    images: [OG_IMAGE_PATH],
  },
} satisfies Metadata;

export const opsIndexMetadata = {
  title: 'Ops',
  description:
    'Cloud operations notes: AWS cost floors, ECS Express Mode, Cloud Run, Terraform, and delivery on GCP.',
  alternates: {
    canonical: '/ops',
  },
  openGraph: {
    title: `Ops | ${SITE_NAME}`,
    description: 'AWS, GCP, Cloud Run, ECS, and cloud delivery notes.',
    url: '/ops',
    images: [ogImageEntry],
  },
  twitter: {
    card: 'summary_large_image' as const,
    title: `Ops | ${SITE_NAME}`,
    description: 'AWS, GCP, Cloud Run, ECS, and cloud delivery notes.',
    images: [OG_IMAGE_PATH],
  },
} satisfies Metadata;

export const archivePageMetadata = {
  title: 'All writing',
  description:
    'Every post on this site, from Systems, Ops, and Blog, listed by year.',
  alternates: {
    canonical: '/archive',
  },
  openGraph: {
    title: `All writing | ${SITE_NAME}`,
    description: 'Every post on this site, from Systems, Ops, and Blog, listed by year.',
    url: '/archive',
    images: [ogImageEntry],
  },
  twitter: {
    card: 'summary_large_image' as const,
    title: `All writing | ${SITE_NAME}`,
    description: 'Every post on this site, from Systems, Ops, and Blog, listed by year.',
    images: [OG_IMAGE_PATH],
  },
} satisfies Metadata;
