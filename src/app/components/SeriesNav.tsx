import Link from 'next/link';
import type { SeriesNavigation } from '../../lib/writing-selection';

/** "Part X of N" box shown on articles that belong to a series. */
export default function SeriesNav({ navigation }: { navigation: SeriesNavigation }) {
  const { title, partNumber, parts, previous, next } = navigation;

  return (
    <nav className="series-nav" aria-label={`Series: ${title}`}>
      <p className="series-nav-kicker">
        Part {partNumber} of {parts.length}
      </p>
      <p className="series-nav-title">{title}</p>
      <ol className="series-nav-list">
        {parts.map((part, i) => {
          const isCurrent = i === partNumber - 1;
          return (
            <li key={`${part.source}-${part.slug}`} className="series-nav-item">
              {isCurrent ? (
                <span aria-current="page">{part.title}</span>
              ) : (
                <Link href={part.href}>{part.title}</Link>
              )}
            </li>
          );
        })}
      </ol>
      {(previous || next) && (
        <div className="series-nav-links">
          {previous ? (
            <Link href={previous.href} rel="prev" className="series-nav-prev">
              Previous: {previous.title}
            </Link>
          ) : (
            <span />
          )}
          {next ? (
            <Link href={next.href} rel="next" className="series-nav-next">
              Next: {next.title}
            </Link>
          ) : null}
        </div>
      )}
    </nav>
  );
}
