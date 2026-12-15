// Every note's words for the search box on /notes (fetched once, when the box is first used).
// Public data only: what the note pages already show.
import { getNotes, noteFull } from '../../lib/notes';
import { proseText } from '../../lib/notes-core.mjs';

export async function GET() {
  const notes = await getNotes();
  return new Response(JSON.stringify(notes.map((n) => ({
    u: n.url,
    t: n.title,
    d: noteFull(n.date),
    k: n.kindLabel,
    p: n.topics.map((t) => t.name).join(', '),
    x: [proseText(n.entry.body), n.entry.data.quote?.text ?? ''].join(' ').replace(/\s+/g, ' ').trim(),
  }))), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}
