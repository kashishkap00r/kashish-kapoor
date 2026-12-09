// Small list for the admin's "All notes" screen and topic picker. Public data only
// (the same titles and dates the /notes pages show).
import { getNotes, allTopicNames } from '../../lib/notes';

export async function GET() {
  const notes = await getNotes();
  return new Response(JSON.stringify({
    topics: allTopicNames(notes),
    notes: notes.map((n) => ({ slug: n.slug, title: n.title, date: n.entry.data.date, kind: n.kind, id: n.entry.id })),
  }), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}
