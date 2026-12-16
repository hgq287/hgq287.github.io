export interface PostMetadata {
  slug: string;
  title: string;
  date: string;
  excerpt: string;
  tags: string[];
  /** When true, pinned in the "Start here" block on the home page. */
  featured?: boolean;
  /** Series id shared by the parts of a multi-part series, e.g. `snifleaf`. */
  series?: string;
  /** Position of this post in its series, starting at 1. */
  seriesOrder?: number;
}

export interface Post extends PostMetadata {
  content: string;
}

export interface TableOfContentsItem {
  text: string;
  slug: string;
  level: number;
}