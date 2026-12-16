import { PostMetadata } from '../types/post.types';

type OptionalPostFields = Pick<PostMetadata, 'series' | 'seriesOrder'>;

/**
 * Reads the optional `series` and `seriesOrder` front matter fields.
 * Missing or invalid values are left out, so a post without them behaves as before.
 */
export function readOptionalPostFields(data: Record<string, unknown>): OptionalPostFields {
  const fields: OptionalPostFields = {};

  if (typeof data.series === 'string' && data.series.trim()) {
    fields.series = data.series.trim();
  }

  const order = data.seriesOrder;
  if (typeof order === 'number' && Number.isFinite(order)) {
    fields.seriesOrder = order;
  } else if (typeof order === 'string' && order.trim() && Number.isFinite(Number(order))) {
    fields.seriesOrder = Number(order);
  }

  return fields;
}
