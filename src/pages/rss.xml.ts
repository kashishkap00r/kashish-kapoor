import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { getNotes } from '../lib/notes';
import { noteFeedItem } from '../lib/notes-feed';

// Everything on the site that has a date: every note (personal posts included),
// newest first. scripts/check-site.mjs checks the item count equals the notes.
export async function GET(context: APIContext) {
  const notes = await getNotes();
  return rss({
    title: 'Kashish Kapoor',
    description: 'Finance writing, notes on what I read, and a little bit of fitness.',
    site: context.site!,
    items: notes.map(noteFeedItem),
  });
}
