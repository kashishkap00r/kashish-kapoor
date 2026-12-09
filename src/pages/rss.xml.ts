import rss from '@astrojs/rss';
import { getCollection } from 'astro:content';
import type { APIContext } from 'astro';
import { getNotes } from '../lib/notes';
import { noteFeedItem } from '../lib/notes-feed';

// Everything: personal posts + every note, newest first.
// scripts/check-site.mjs checks the item count equals posts + notes.
export async function GET(context: APIContext) {
  const posts = await getCollection('writings', ({ data }) => !data.draft);
  const notes = await getNotes();
  const items = [
    ...posts.map((post) => ({ title: post.data.title, pubDate: post.data.date, link: `/writings/${post.slug}/` })),
    ...notes.map(noteFeedItem),
  ].sort((a, b) => b.pubDate!.valueOf() - a.pubDate!.valueOf());
  return rss({
    title: 'Kashish Kapoor',
    description: 'Finance writing, notes on what I read, and a little bit of fitness.',
    site: context.site!,
    items,
  });
}
