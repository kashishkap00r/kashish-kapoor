// The video planner's shared rules, used by the admin page and the admin API.
// Pure functions only (no DOM, no network), so both sides agree and tests are simple.
//
// A board is a list of video items. Each item is one video idea, usually from a note:
//   { id, slug, title, line, status, post, shoot, platforms, notes, order, hasScript, updated }
// post and shoot are plain days (YYYY-MM-DD, India time). Scripts are stored apart
// from the board (one per item) so the board stays small.
//
// Planning data is private: it lives in Cloudflare KV, never in this public repo.

export const STATUSES = ['Idea', 'Shortlisted', 'Picked', 'Scripted', 'Shot', 'Edited', 'Scheduled', 'Posted'];
export const PLATFORMS = ['YouTube', 'Instagram', 'LinkedIn', 'X'];
export const MAX_ITEMS = 400;
export const MAX_SCRIPT = 20000;
export const MAX_GUIDE = 20000;
export const WEEK_SLOTS = [1, 3, 5]; // Tue, Thu, Sat (days after Monday)
export const WEEK_COUNT = 3;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ID = /^[a-z0-9]{4,40}$/;

/* ─── Days ─── */
const toDate = (ymd) => new Date(`${ymd}T00:00:00Z`);
export const isDay = (s) => typeof s === 'string' && YMD.test(s) && !Number.isNaN(toDate(s).getTime()) && toDate(s).toISOString().slice(0, 10) === s;
export function addDays(ymd, n) {
  const d = toDate(ymd);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** 0 = Monday … 6 = Sunday */
export const weekday = (ymd) => (toDate(ymd).getUTCDay() + 6) % 7;
export const weekStart = (ymd) => addDays(ymd, -weekday(ymd));
export const weekDays = (ymd) => Array.from({ length: 7 }, (_, i) => addDays(weekStart(ymd), i));
export const todayIST = (now = Date.now()) => new Date(now + 5.5 * 3600e3).toISOString().slice(0, 10);
/** You shoot on the Saturday before the week the video goes out. */
export const shootDayFor = (post) => addDays(weekStart(post), -2);

/* ─── Status ─── */
export const rankOf = (s) => STATUSES.indexOf(s);
export const atLeast = (s, floor) => (rankOf(s) >= rankOf(floor) ? s : floor);

/* ─── Cleaning what comes in ─── */
const line = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const text = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max);

export class PlannerError extends Error {}

export function cleanItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlannerError('A video item is not valid.');
  const id = String(raw.id ?? '');
  if (!ID.test(id)) throw new PlannerError('A video item has a bad id.');
  const title = line(raw.title, 200);
  if (!title) throw new PlannerError('Every video needs a title.');
  const slug = line(raw.slug, 120).toLowerCase();
  if (slug && !SLUG.test(slug)) throw new PlannerError(`"${slug}" is not a note address.`);
  const day = (v) => {
    const s = line(v, 10);
    if (s && !isDay(s)) throw new PlannerError(`"${s}" is not a date.`);
    return s;
  };
  return {
    id,
    slug,
    title,
    line: line(raw.line, 300),
    status: STATUSES.includes(raw.status) ? raw.status : 'Idea',
    post: day(raw.post),
    shoot: day(raw.shoot),
    platforms: PLATFORMS.filter((p) => Array.isArray(raw.platforms) && raw.platforms.includes(p)),
    notes: text(raw.notes, 4000),
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : 0,
    hasScript: !!raw.hasScript,
    updated: Number.isFinite(Number(raw.updated)) ? Number(raw.updated) : 0,
  };
}

export const cleanScript = (v) => {
  const s = text(v, MAX_SCRIPT + 1);
  if (s.length > MAX_SCRIPT) throw new PlannerError('That script is too long.');
  return s;
};

export const emptyBoard = () => ({ items: [], updated: 0 });

/** Applies upserts and removals to a board; returns the new board. Throws PlannerError on bad input. */
export function applyChanges(board, { upsert = [], remove = [] } = {}, now = Date.now()) {
  if (!Array.isArray(upsert) || !Array.isArray(remove)) throw new PlannerError('Changes must be lists.');
  const byId = new Map(board.items.map((i) => [i.id, i]));
  for (const id of remove) byId.delete(String(id));
  for (const raw of upsert) {
    const it = cleanItem(raw);
    // hasScript is the server's to set (it knows whether a script is stored).
    it.hasScript = byId.get(it.id)?.hasScript || false;
    it.updated = now;
    byId.set(it.id, it);
  }
  if (byId.size > MAX_ITEMS) throw new PlannerError(`The planner holds at most ${MAX_ITEMS} videos.`);
  return { items: sortItems([...byId.values()]), updated: now };
}

export const sortItems = (items) => [...items].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));

/* ─── Planning a week ─── */

/**
 * Fills the week's empty Tue/Thu/Sat slots (up to WEEK_COUNT videos that week) from the
 * Picked videos first, then the Shortlisted ones, in list order. Returns the changed items.
 */
export function planWeek(items, ymd, { count = WEEK_COUNT, slots = WEEK_SLOTS } = {}) {
  const ws = weekStart(ymd);
  const inWeek = items.filter((i) => i.post && weekStart(i.post) === ws);
  const free = slots.map((o) => addDays(ws, o)).filter((d) => !inWeek.some((i) => i.post === d));
  const need = Math.max(0, count - inWeek.length);
  const pref = (s) => (s === 'Picked' ? 0 : s === 'Shortlisted' ? 1 : 9);
  const candidates = items
    .filter((i) => !i.post && pref(i.status) < 9)
    .sort((a, b) => pref(a.status) - pref(b.status) || a.order - b.order);
  const n = Math.min(need, free.length, candidates.length);
  return candidates.slice(0, n).map((it, k) => ({
    ...it,
    post: free[k],
    shoot: it.shoot || shootDayFor(free[k]),
    status: atLeast(it.status, 'Picked'),
  }));
}

/** What a drop onto a day means for an item. */
export function placeOn(item, day) {
  // Keep a shoot day you set yourself if it still comes before the new day (within the week before it).
  const keep = item.shoot && item.shoot < day && item.shoot >= addDays(weekStart(day), -7);
  return { ...item, post: day, shoot: keep ? item.shoot : shootDayFor(day), status: atLeast(item.status, 'Picked') };
}

/** What a drop back onto the shortlist means. */
export function unplace(item) {
  return { ...item, post: '', shoot: '', status: item.status === 'Picked' ? 'Shortlisted' : item.status };
}

/* ─── Import ─── */

/** Accepts a list of rows (from a JSON file) and turns them into new items, skipping notes already on the board. */
export function importRows(rows, board, newId, startOrder = 0) {
  if (!Array.isArray(rows)) throw new PlannerError('The import must be a list of videos.');
  const have = new Set(board.items.map((i) => i.slug).filter(Boolean));
  const out = [];
  rows.forEach((r, k) => {
    if (!r || typeof r !== 'object') return;
    const slug = String(r.slug || '').toLowerCase();
    if (slug && have.has(slug)) return;
    if (slug) have.add(slug);
    out.push(cleanItem({ ...r, id: newId(), order: startOrder + k, hasScript: false }));
  });
  return out;
}
