// RSS items for notes (shared by /notes/rss.xml and the site-wide /rss.xml).
import type { RSSFeedItem } from '@astrojs/rss';
import { plainText } from './notes-core.mjs';
import type { Note } from './notes';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function noteFeedItem(n: Note): RSSFeedItem {
  const d = n.entry.data;
  const parts: string[] = [];
  if (d.quote) parts.push(`<blockquote><p>${esc(d.quote.text)}</p>${d.quote.by ? `<p>— ${esc(d.quote.by)}</p>` : ''}</blockquote>`);
  const take = plainText(n.entry.body);
  if (take) parts.push(...take.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`));
  if (d.link) parts.push(`<p>Source: <a href="${esc(d.link.url)}">${esc(d.link.title || d.link.url)}</a></p>`);
  return {
    title: n.title,
    pubDate: n.date,
    link: n.url,
    description: n.excerpt || n.title,
    content: parts.join('\n'),
    categories: n.topics.map((t) => t.name),
  };
}
