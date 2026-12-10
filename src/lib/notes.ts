// Build-time notes: loads the collection, applies the shared rules (a bad
// note fails the build with a plain message) and derives what pages need.
import { getCollection, type CollectionEntry } from 'astro:content';
import {
  validateNote, deriveKind, urlSlug, topicSlug, proseText, clipWords, teaser, readMinutes,
  KIND_LABEL, KIND_PLURAL, KINDS, SEED_TOPICS,
} from './notes-core.mjs';

export type Kind = 'note' | 'link' | 'quote' | 'image' | 'video';
export interface Note {
  entry: CollectionEntry<'notes'>;
  slug: string;
  url: string;
  title: string;
  date: Date;
  kind: Kind;
  kindLabel: string;
  topics: { name: string; slug: string }[];
  excerpt: string;
  /** Opening paragraphs for the stream when the note is long, else null (shown whole). */
  teaser: string[] | null;
  readMin: number;
}

export const PAGE_SIZE = 12;
export { KIND_LABEL, KIND_PLURAL, KINDS };

let cache: Note[] | null = null;

export async function getNotes(): Promise<Note[]> {
  if (cache) return cache;
  const entries = await getCollection('notes');
  const seen = new Map<string, string>();
  const notes = entries.map((entry) => {
    const slug = urlSlug(entry.slug);
    const errs = validateNote(entry.data, slug);
    if (errs.length) throw new Error(`Note ${entry.id} is not valid:\n  - ${errs.join('\n  - ')}`);
    if (seen.has(slug)) throw new Error(`Two notes share the address /notes/${slug}/: ${seen.get(slug)} and ${entry.id}`);
    seen.set(slug, entry.id);
    const kind = deriveKind(entry.data) as Kind;
    return {
      entry,
      slug,
      url: `/notes/${slug}/`,
      title: entry.data.title,
      date: new Date(entry.data.date),
      kind,
      kindLabel: KIND_LABEL[kind],
      topics: (entry.data.topics ?? []).map((name) => ({ name, slug: topicSlug(name) })),
      excerpt: clipWords(proseText(entry.body).replace(/\s+/g, ' '), 180),
      teaser: teaser(entry.body),
      readMin: readMinutes((entry.body + ' ' + (entry.data.quote?.text ?? '')).split(/\s+/).filter(Boolean).length),
    };
  });
  cache = notes.sort((a, b) => b.date.valueOf() - a.date.valueOf());
  return cache;
}

/** Topics in use, most-used first, with counts. */
export function topicCounts(notes: Note[]) {
  const m = new Map<string, { name: string; slug: string; count: number }>();
  for (const n of notes) for (const t of n.topics) {
    const cur = m.get(t.slug) ?? { ...t, count: 0 };
    cur.count++;
    m.set(t.slug, cur);
  }
  return [...m.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export const kindCounts = (notes: Note[]) =>
  Object.fromEntries(KINDS.map((k: string) => [k, notes.filter((n) => n.kind === k).length])) as Record<Kind, number>;

/** Every topic the admin can offer: the seed list plus topics in use. */
export const allTopicNames = (notes: Note[]) => {
  const names = new Map<string, string>();
  for (const t of SEED_TOPICS) names.set(topicSlug(t), t);
  for (const t of topicCounts(notes)) if (!names.has(t.slug)) names.set(t.slug, t.name);
  return [...names.values()];
};

const IST = { timeZone: 'Asia/Kolkata' } as const;
export const noteDay = (d: Date) => d.toLocaleDateString('en-GB', { ...IST, day: 'numeric', month: 'short' });
export const noteYear = (d: Date) => d.toLocaleDateString('en-GB', { ...IST, year: 'numeric' });
export const noteFull = (d: Date) => d.toLocaleDateString('en-GB', { ...IST, day: 'numeric', month: 'short', year: 'numeric' });
export const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
// Where an imported note first appeared, in words ("LinkedIn", "Rainmatter forum"), else the bare host.
const ORIGIN_LABEL: Record<string, string> = { linkedin: 'LinkedIn', rainmatter: 'Rainmatter forum' };
export const originLabel = (o: { site?: string; url: string }) => ORIGIN_LABEL[o.site ?? ''] || hostOf(o.url);
