import { PostRepository } from './post.repository';
import { SystemsRepository } from './systems.repository';
import { OpsRepository } from './ops.repository';
import { compareByDateDesc, toWritingItems, type WritingItem } from '../lib/writing-item';

export type { WritingItem, WritingSource } from '../lib/writing-item';
export { postKey, toWritingItems, compareByDateDesc } from '../lib/writing-item';

/** All posts from Blog, Systems, and Ops, newest first. Server only: reads content files. */
export async function getAllWriting(): Promise<WritingItem[]> {
  const [blog, systems, ops] = await Promise.all([
    PostRepository.getAllPostsMetadata(),
    SystemsRepository.getAllPostsMetadata(),
    OpsRepository.getAllPostsMetadata(),
  ]);
  return [
    ...toWritingItems(blog, 'blog'),
    ...toWritingItems(systems, 'systems'),
    ...toWritingItems(ops, 'ops'),
  ].sort(compareByDateDesc);
}
