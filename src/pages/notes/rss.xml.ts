import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { getNotes } from '../../lib/notes';
import { noteFeedItem } from '../../lib/notes-feed';

export async function GET(context: APIContext) {
  const notes = await getNotes();
  return rss({
    title: 'Kashish Kapoor · Notes',
    description: 'Short notes on business, markets and whatever else I am reading.',
    site: context.site!,
    items: notes.slice(0, 50).map(noteFeedItem),
  });
}
