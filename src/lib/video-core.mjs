// The video calendar's shared rules: captions, slot times, what the posting job does next.
// Pure functions only (no DOM, no network), used by the admin page, the admin API and the job.
//
// A video record (Cloudflare KV, key video:<id>; never in this public repo; the calendar fields
// are described at "The calendar" below). The posting job's fields:
//   { file: { drive (Drive file id), name, size, type, uploaded } | null (set on Approve),
//     time: 'HH:MM' (India time, on the video's day),
//     captions: { youtubeTitle, youtube, instagram, linkedin, x },
//     at: ms when it goes out (0 = not scheduled), scheduledAt,
//     posts: { YouTube|Instagram|LinkedIn|X: { state, since, url, error, stage } } }
// A post's state: waiting → working → staged → posted, or failed.
//   waiting  scheduled, nothing sent yet
//   working  a step is running (a lock: a second run leaves it alone)
//   staged   the video is with the platform, not public yet (YouTube: uploaded with a
//            publish time; others: uploaded or processing, posted at the slot)
//   posted   public, with its link
//   failed   stopped, with the reason; Retry puts it back to waiting
//   skipped  left out (not connected, or an old carousel's YouTube post); counts as done

import { xLength, X_LIMIT, X_LONG_LIMIT } from './notes-core.mjs';

export const VIDEO_PLATFORMS = ['YouTube', 'Instagram', 'LinkedIn', 'X'];
/**
 * What a day holds: a video, or a carousel (swipe post). Same calendar, same Approve; only the
 * output differs. Carousels go to Instagram (10 slides at most), LinkedIn (a swipeable PDF) and X
 * (one post with every slide: X takes 20 pictures a post since 12 Nov 2026). YouTube is not posted: Google keeps picture posts to launch partners
 * (404 "Method not found", 16 Dec 2026), so the laptop makes square copies and he posts them by hand.
 */
export const KINDS = ['video', 'carousel'];
export const kindOf = (rec) => (rec?.kind === 'carousel' ? 'carousel' : 'video');
export const CAROUSEL_PLATFORMS = ['Instagram', 'LinkedIn', 'X'];
export const PLATFORMS = { video: VIDEO_PLATFORMS, carousel: CAROUSEL_PLATFORMS };
/** His call (18 Dec 2026): every video Reel goes to Instagram twice, a normal Reel and a trial Reel
 * that never graduates by itself. The trial is its own line in the posting job, so it retries on its
 * own and a hiccup there can never send the normal Reel twice. It rides on the Instagram login. */
export const IG_TRIAL = 'Instagram trial';
/** Every line the posting job runs, in the order it runs them for one slot (the normal Reel before the trial). */
export const JOB_PLATFORMS = [...VIDEO_PLATFORMS, IG_TRIAL];
export const SLIDES_MIN = 7;
export const SLIDES_MAX = 15;
export const IG_MAX = 10; // Instagram's API takes at most 10 pictures in one carousel
export const X_PER_POST = 20; // X takes 20 pictures a post since 12 Nov 2026 (it was 4)
export const X_OLD_PER_POST = 4; // the old limit: if X ever refuses a big post, the carousel goes as a thread of 4s
/** Every day is a slot: one post a day, out at 11 am India time (his call, 24 Dec 2026; it was 6 pm). */
export const DEFAULT_TIME = '11:00';
/** The slot before 24 Dec 2026. Posts approved for 6 pm move to 11 am (see toNewSlot). */
export const OLD_TIME = '18:00';
export const MAX_VIDEO_BYTES = 300 * 1024 * 1024; // Instagram takes Reels up to 300 MB through its API
export const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
/**
 * How long before the slot the job starts uploading to Instagram, LinkedIn and X: early, so a
 * problem shows up hours ahead, not at the slot. Instagram and X keep an upload only 24 hours;
 * 16 h + LATE_MS (6 h) stays inside that. Publishing still waits for the slot.
 */
export const PREP_MS = 16 * 3600 * 1000;
/** A step that has said "working" this long was cut off; it fails rather than risk a double post. */
export const STUCK_MS = 20 * 60 * 1000;
/** After this long past the slot, a post that still can't go out fails instead of going out late. */
export const LATE_MS = 6 * 3600 * 1000;
/** Processing checks wait this long between tries. */
export const CHECK_EVERY_MS = 30 * 1000;
export const MIN_LEAD_MS = 15 * 60 * 1000; // the job runs every 5 minutes, and GitHub can run it late

export const LIMITS = { youtubeTitle: 100, youtube: 5000, instagram: 2200, linkedin: 3000, x: X_LONG_LIMIT };
/**
 * The X and LinkedIn post (the same words on both, his call 17 Dec 2026) can run as long as LinkedIn
 * takes: X takes 25,000 with X Premium (his since 28 Dec 2026), so LinkedIn's 3,000 is the real limit.
 * His call, 28 Dec 2026: a carousel's post explains the story, "not merely a tease"; a Reel's stays short.
 */
export const XLI_POST_MAX = LIMITS.linkedin;
const KEY_OF = { YouTube: 'youtube', Instagram: 'instagram', LinkedIn: 'linkedin', X: 'x' };
export const captionKey = (p) => KEY_OF[p];

const ID = /^[a-z0-9]{4,40}$/;
export const isId = (s) => ID.test(String(s || ''));
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class VideoError extends Error {}

/* ─── Times ─── */
export const isTime = (s) => TIME.test(String(s || ''));
/** ms of a day and time in India (UTC+05:30). */
export function slotAt(ymd, time = DEFAULT_TIME) {
  if (!YMD.test(String(ymd || '')) || !isTime(time)) return 0;
  const t = Date.parse(`${ymd}T${time}:00+05:30`);
  return Number.isNaN(t) ? 0 : t;
}
export const ist = (ms) => new Date(ms + 5.5 * 3600e3).toISOString().replace('T', ' ').slice(0, 16);

/* ─── Captions ─── */
const text = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
const oneLine = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Cleans captions as they come in. Over-long text is kept (so nothing is lost) and reported by captionProblems. */
export function cleanCaptions(raw = {}) {
  return {
    youtubeTitle: oneLine(raw.youtubeTitle, 300),
    youtube: text(raw.youtube, 6000),
    instagram: text(raw.instagram, 3000),
    linkedin: text(raw.linkedin, 4000),
    x: text(raw.x, X_LONG_LIMIT),
  };
}
export const captionLength = (key, s) => (key === 'x' ? xLength(s) : [...String(s || '')].length);

/** What stops these captions from going out on these platforms: a list of plain sentences. */
export function captionProblems(c, platforms) {
  const out = [];
  for (const p of platforms) {
    const k = captionKey(p);
    if (p === 'YouTube') {
      if (!c.youtubeTitle) out.push('YouTube needs a title.');
      else if (captionLength('youtubeTitle', c.youtubeTitle) > LIMITS.youtubeTitle) out.push(`The YouTube title is over ${LIMITS.youtubeTitle} characters.`);
      if (/[<>]/.test(c.youtubeTitle + c.youtube)) out.push('YouTube does not allow < or > in the title or description.');
    }
    if (p !== 'YouTube' && !c[k]) out.push(`${p} needs a caption.`);
    if (captionLength(k, c[k]) > LIMITS[k]) out.push(`The ${p} caption is over ${LIMITS[k]} characters.`);
    if (p === 'Instagram' && (c.instagram.match(/#[^\s#]+/g) || []).length > 30) out.push('Instagram allows at most 30 hashtags.');
  }
  return out;
}

/* ─── Records ─── */
/** Cloudflare sends at most 100 MB in one request: a bigger file can't reach YouTube, Instagram, LinkedIn or X. */
export const POST_MAX_BYTES = 95_000_000;
export const BRIEF_MAX = 6000; // the owner's angle for a video: links + how he is thinking about it
export const emptyRecord = () => ({ id: '', kind: 'video', day: '', noteSlug: '', title: '', brief: '', caption: '', xPost: '', scriptEdit: '', scriptFinal: false, approved: null, notYet: [], rawPick: null, retryEdit: 0, created: 0, file: null, time: DEFAULT_TIME, captions: cleanCaptions(), at: 0, scheduledAt: 0, posts: {} });
export function readRecord(raw) {
  if (!raw) return emptyRecord();
  try {
    const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return {
      // The calendar's fields (admin-owned video:<id>, see the calendar section below).
      id: oneLine(r.id, 40),
      kind: kindOf(r),
      day: oneLine(r.day, 10),
      noteSlug: oneLine(r.noteSlug, 120),
      title: oneLine(r.title, 200),
      brief: text(r.brief, BRIEF_MAX),
      caption: text(r.caption, 3000),
      // A video's X and LinkedIn post (empty: the caption). A carousel's lives in xthread:<id>.
      xPost: text(r.xPost, X_LONG_LIMIT),
      scriptEdit: text(r.scriptEdit, 20000),
      scriptFinal: r.scriptFinal === true,
      // His notes to Claude on the script (Scripts page): each one asks for a rewrite (see pendingAsk).
      scriptAsks: cleanAsks(r.scriptAsks),
      approved: r.approved && typeof r.approved === 'object' ? r.approved : null,
      notYet: Array.isArray(r.notYet) ? r.notYet : [],
      // A Drive Raw/ file he picked as this day's footage (its name did not say the day).
      rawPick: cleanPick(r.rawPick),
      // When he pressed Retry now on a failed edit (the laptop tries again at once, even after giving up).
      retryEdit: Number(r.retryEdit) || 0,
      created: Number(r.created) || 0,
      // The posting job's fields.
      file: r.file && typeof r.file === 'object' ? r.file : null,
      // The time it goes out: the scheduled slot's own time, else today's slot time.
      time: Number(r.at) > 0 && isTime(r.time) && slotAt(oneLine(r.day, 10), r.time) === Number(r.at) ? r.time : DEFAULT_TIME,
      captions: cleanCaptions(r.captions || {}),
      at: Number(r.at) || 0,
      scheduledAt: Number(r.scheduledAt) || 0,
      posts: r.posts && typeof r.posts === 'object' ? r.posts : {},
    };
  } catch { return emptyRecord(); }
}

export const SCRIPT_ASKS_MAX = 10;
export const SCRIPT_NOTE_MAX = 2000;
function cleanAsks(list) {
  return (Array.isArray(list) ? list : [])
    .filter((n) => n && typeof n === 'object' && String(n.note || '').trim() && Number(n.at) > 0)
    .map((n) => ({ note: text(n.note, SCRIPT_NOTE_MAX), at: Number(n.at), base: text(n.base, 20000) }))
    .slice(-SCRIPT_ASKS_MAX);
}

/**
 * His script notes Claude has not answered yet, oldest first: every note newer than the askAt
 * the laptop's newest script carries (worker PUT script). Empty when there is nothing to rewrite.
 */
export function pendingAsks(video, work) {
  const answered = Number(work?.script?.askAt) || 0;
  return (video?.scriptAsks || []).filter((n) => n.at > answered).sort((a, b) => a.at - b.at);
}

function cleanPick(p) {
  if (!p || typeof p !== 'object' || !/^[A-Za-z0-9_-]{10,200}$/.test(String(p.driveId || ''))) return null;
  return { driveId: String(p.driveId), name: oneLine(p.name, 200), at: Number(p.at) || 0 };
}

/**
 * Does a footage file belong to this day? The same rule as the laptop (worker.py matches_video):
 * the name has the note slug, or the day year-first (2026-12-17, 20261217) or day-first the way
 * he saves files (17-12-2026, 17_12_2026, 17.12.2026, 17122026).
 */
export function footageMatches(name, day, slug) {
  const n = String(name || '');
  const [y, m, d] = String(day || '').split('-');
  if (!y || !m || !d) return false;
  const days = [`${y}-${m}-${d}`, `${y}${m}${d}`, `${d}-${m}-${y}`, `${d}_${m}_${y}`, `${d}.${m}.${y}`, `${d}${m}${y}`];
  return (!!slug && n.toLowerCase().includes(String(slug).toLowerCase())) || days.some((x) => n.includes(x));
}

/** A short form of a record for the calendar (no captions). */
export function summary(rec) {
  return {
    file: !!rec.file,
    at: rec.at || 0,
    time: rec.time,
    posts: Object.fromEntries(Object.entries(rec.posts || {}).map(([p, s]) => [p, s.state])),
  };
}

/** True when nothing has gone out and nothing is mid-step: the schedule can still be taken back cleanly. */
export const anyGoneOut = (rec) => Object.values(rec.posts || {}).some((s) => s.state === 'posted' || s.state === 'working');
/** A post that is finished: out, or skipped (a carousel's optional platform that was not available). */
export const isDone = (s) => s?.state === 'posted' || s?.state === 'skipped';
export const allDone = (rec) => rec.at > 0 && Object.keys(rec.posts).length > 0 && Object.values(rec.posts).every(isDone);

/* ─── The posting job's choices ─── */

/**
 * What the job should do for one platform now: 'start' (send the video), 'check' (look at a
 * staged post, publish it when due), 'stuck' (a step never finished), 'late' (too late to go
 * out) or null (nothing yet).
 */
export function nextStep(platform, post, at, now) {
  if (!post || !at) return null;
  if (post.state === 'working') return now - (post.since || 0) > STUCK_MS ? 'stuck' : null;
  // A Retry after the slot sends it at once, rather than calling it late again.
  const late = now > at + LATE_MS && !(post.retry && now - post.retry < LATE_MS);
  if (post.state === 'waiting') {
    if (now - (post.checked || 0) < CHECK_EVERY_MS) return null;
    if (late) return 'late';
    // YouTube holds the video itself until its publish time, so it goes up as soon as it's scheduled.
    return platform === 'YouTube' || now >= at - PREP_MS ? 'start' : null;
  }
  if (post.state === 'staged') {
    if (platform === 'YouTube') return now >= at && now - (post.stage?.checked || 0) >= CHECK_EVERY_MS ? 'check' : null;
    if (late) return 'late';
    if (now - (post.stage?.checked || 0) < CHECK_EVERY_MS) return null;
    // Before the slot, only look at processing (so it is ready); publishing waits for the slot.
    return post.stage?.ready && now < at ? null : 'check';
  }
  return null;
}

/** Every (id, platform, step) the job could do now, soonest slot first. */
export function dueWork(index, records, now) {
  const out = [];
  for (const id of Object.keys(index || {})) {
    const rec = records[id];
    if (!rec?.at) continue;
    for (const p of JOB_PLATFORMS) {
      const step = nextStep(p, rec.posts[p], rec.at, now);
      if (step) out.push({ id, platform: p, step, at: rec.at });
    }
  }
  return out.sort((a, b) => a.at - b.at || JOB_PLATFORMS.indexOf(a.platform) - JOB_PLATFORMS.indexOf(b.platform));
}

/* ─── Signed links to the file (Instagram fetches the video itself) ─── */
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
}
/** A Google Drive file id (the video's file lives in Drive). */
export const FILE_KEY = /^[A-Za-z0-9_-]{10,200}$/;
export async function signFile(secret, key, exp) {
  return hmac(secret, `file:${key}:${exp}`);
}
/** Constant-time string compare (both sides hashed first, so length leaks nothing). */
export async function sameSecret(a, b) {
  const [x, y] = await Promise.all([hmac('cmp', String(a)), hmac('cmp', String(b))]);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.min(x.length, y.length); i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
export async function checkFileSig(secret, key, exp, sig, now = Date.now()) {
  if (!secret || !FILE_KEY.test(String(key || '')) || !/^\d{10,14}$/.test(String(exp || '')) || Number(exp) < now) return false;
  return sameSecret(await signFile(secret, key, exp), sig || '');
}

/** Parses a Range header against a size: { offset, length } or null (whole file) or false (unsatisfiable). */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  let start = m[1] === '' ? NaN : Number(m[1]);
  let end = m[2] === '' ? NaN : Number(m[2]);
  if (Number.isNaN(start)) { if (Number.isNaN(end) || end === 0) return false; start = Math.max(0, size - end); end = size - 1; }
  if (Number.isNaN(end) || end >= size) end = size - 1;
  if (start > end || start >= size) return false;
  return { offset: start, length: end - start + 1 };
}

const TYPE_OF_EXT = { mp4: 'video/mp4', mov: 'video/quicktime' };
/** The file type from the name, when Drive's own is not a video one. */
export const typeOf = (name, given) => (VIDEO_TYPES[given] ? given : TYPE_OF_EXT[/\.(mp4|mov)$/i.exec(String(name || ''))?.[1]?.toLowerCase()] || 'video/mp4');

/* ─── The calendar: days, filling, approving (content machine) ───
 * Every calendar day is a slot for at most one video, out at DEFAULT_TIME India time.
 * Two records per video, each with one writer (PRD eng review D4):
 *   video:<id>  written by the admin: { id, kind ('video' | 'carousel'), day, noteSlug, title, brief (his angle; noteSlug may be empty then), caption, scriptEdit, scriptFinal,
 *               approved: { v, driveId, at } | null, notYet: [{ v, note, at }], at, posts }
 *   work:<id>   written by the laptop: { script: { text, visuals: [{ claim, source, kind }] },
 *               raw: 'none' | 'in', drafts: [{ v, driveId, at }],
 *               problem: { text, final, v, at } | absent (the laptop could not make it) }
 *   A carousel's draft is { v, driveId (the PDF), slides: [driveId], ig: [driveId] | null,
 *   yt: [driveId] | null (square 1080x1080 copies he posts on YouTube by hand),
 *   x: [{ n, text }] | null (Claude's X thread, see "X threads"), caption, at },
 *   and its approval also keeps slides + ig + yt + x.
 * Pure functions only, so the admin, the laptop routes and the posting job agree.
 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/**
 * Notes whose title (or address) has every word typed, newest first: the "find any note" box
 * on an empty day. `notes` is the site's /notes/list.json list ({ slug, title, date }).
 */
export function findNotes(notes, query, limit = 8) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return (notes || [])
    .filter((n) => n?.slug && n?.title && words.every((w) => `${n.title} ${n.slug}`.toLowerCase().includes(w)))
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, limit);
}

export const isDay = (s) => DAY.test(String(s || '')) && slotAt(s) > 0 && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
export function addDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Today's date in India. */
export const todayIST = (now = Date.now()) => new Date(now + 5.5 * 3600e3).toISOString().slice(0, 10);

/** A day can take a new video when its slot is at least MIN_LEAD_MS away and no video has it. taken: Set of days. */
export const canFill = (day, taken, now = Date.now()) => isDay(day) && !taken.has(day) && slotAt(day) >= now + MIN_LEAD_MS;

/**
 * Two days trade places (drag and drop in /admin). Returns both records with their days swapped.
 * Neither may be approved (his yes was for that day), and both days must still be open: a post
 * can't be handed a day that has passed or is under MIN_LEAD_MS away.
 */
export function swapDays(a, b, now = Date.now()) {
  if (a.approved || b.approved) throw new VideoError('One of them is approved. Take it back first, then swap them.');
  const none = new Set();
  if (!canFill(a.day, none, now) || !canFill(b.day, none, now)) throw new VideoError('One of those days has passed, or it is too close to its 11 am slot. Nothing was moved.');
  return [{ ...a, day: b.day }, { ...b, day: a.day }];
}

/** The first day from `day` on that can take a video (looks ahead up to a year). */
export function nextFreeDay(day, taken, now = Date.now()) {
  let d = isDay(day) && day > todayIST(now) ? day : todayIST(now);
  for (let i = 0; i < 366; i++, d = addDays(d, 1)) if (canFill(d, taken, now)) return d;
  return '';
}

/**
 * A carousel draft from the laptop, checked in one place (the laptop route and Approve both use it).
 * { slides: [driveId] (7-15), ig: [driveId] (2-10, only when there are more than 10 slides), pdf: driveId,
 *   yt: [driveId] (optional, 2-10 square copies of the short cut, for his YouTube post),
 *   igSlides: [n] (optional, which slides the cut keeps, from 1, when ig is its own drawings),
 *   x: [{ n, text }] (optional, Claude's X thread over every slide), caption }
 *   -> the clean draft fields, or throws VideoError with the reason.
 */
export function readCarouselDraft(d, isDriveId) {
  const ids = (a) => (Array.isArray(a) ? a.map(String) : null);
  const slides = ids(d?.slides);
  if (!slides || slides.length < SLIDES_MIN || slides.length > SLIDES_MAX) throw new VideoError(`A carousel has ${SLIDES_MIN} to ${SLIDES_MAX} slides.`);
  if (!slides.every(isDriveId)) throw new VideoError('A slide has a bad Google Drive id.');
  let ig = null;
  if (slides.length > IG_MAX) {
    ig = ids(d?.ig);
    if (!ig || ig.length < 2 || ig.length > IG_MAX) throw new VideoError(`With more than ${IG_MAX} slides, send an Instagram cut of 2 to ${IG_MAX}.`);
    if (!ig.every(isDriveId)) throw new VideoError('An Instagram slide has a bad Google Drive id.');
  } else if (d?.ig != null && !(Array.isArray(d.ig) && d.ig.length === 0)) throw new VideoError(`An Instagram cut is only for more than ${IG_MAX} slides.`);
  const pdf = String(d?.pdf || '');
  if (!isDriveId(pdf)) throw new VideoError('The PDF needs a Google Drive id.');
  // YouTube shows picture posts square, so the laptop sends square copies of the short cut for him to post.
  let yt = null;
  if (d?.yt != null && !(Array.isArray(d.yt) && d.yt.length === 0)) {
    yt = ids(d.yt);
    if (!yt || yt.length < 2 || yt.length > IG_MAX) throw new VideoError(`The square YouTube copies are 2 to ${IG_MAX} slides.`);
    if (!yt.every(isDriveId)) throw new VideoError('A square YouTube slide has a bad Google Drive id.');
  }
  // Which slides the Instagram cut keeps (from 1), now that the laptop draws the cut as its own
  // files (renumbered, signposts re-chained) rather than reusing the slides. Optional.
  const igSlides = ig && keptSlides(d?.igSlides, ig.length, slides.length);
  // Claude's X post for these slides; a bad one is dropped (the caption goes instead), never a refusal.
  return { driveId: pdf, slides, ig, igSlides: igSlides || null, yt, x: readThread(d?.x, slides.length), caption: text(d?.caption, 2200) };
}

/* ─── X (carousels) ───
 * A carousel goes to X as ONE post carrying every slide (X takes 20 pictures a post since 12 Nov 2026;
 * Kashish, 17 Dec 2026: no more threads). It is still stored as a thread of one, [{ n, text }]
 * (n = every slide, text = the post's words), so older records read the same. The words go to LinkedIn
 * too, so they stop at LinkedIn's 3,000 (XLI_POST_MAX); X takes long posts with X Premium (28 Dec 2026).
 * Claude writes the words with the slides (the draft's x). He can change them until X posts; his
 * version lives in its own key, xthread:<id> = { v, thread, at }, written only by the admin (so it can
 * change after Approve without racing the posting job's writes to video:<id>), and counts only for
 * the version it was written for. An older thread of several tweets keeps its first tweet's words.
 */
/** The caption as the X and LinkedIn post: whole, unless it runs past LinkedIn's 3,000 (then cut at the last full sentence, or word, that fits). */
export function fitX(caption, max = XLI_POST_MAX) {
  const c = String(caption || '').trim();
  if (captionLength('x', c) <= max && [...c].length <= max) return c;
  const room = c.slice(0, max - 10);
  const end = Math.max(room.lastIndexOf('. '), room.lastIndexOf('? '), room.lastIndexOf('! '));
  if (end > 80) return room.slice(0, end + 1);
  return `${room.slice(0, room.lastIndexOf(' ')).trim()}…`;
}
/** A clean thread that covers exactly `count` slides, or null. Over-long words are kept (threadProblems reports them). */
export function readThread(raw, count) {
  if (!Array.isArray(raw) || !raw.length || raw.length > count) return null;
  const out = raw.map((t) => ({ n: Number(t?.n), text: text(t?.text, X_LONG_LIMIT) }));
  if (!out.every((t) => Number.isInteger(t.n) && t.n >= 1 && t.n <= X_PER_POST)) return null;
  return out.reduce((a, t) => a + t.n, 0) === count ? out : null;
}
/** Every slide in one post, its words empty (it then posts the caption). */
export const defaultThread = (count) => (count ? [{ n: count, text: '' }] : []);
/** Any thread as the one post: every slide, with its first tweet's words. */
const onePost = (thread, count) => [{ n: count, text: thread[0]?.text || '' }];
/**
 * The thread for one version: his saved one (same version), else Claude's, else the default.
 * draft: { v, slides: [..], x }. -> { thread, by: 'you' | 'claude' | 'auto' }
 */
export function threadFor(saved, draft) {
  const count = (draft?.slides || []).length;
  const mine = saved && Number(saved.v) === Number(draft?.v) ? readThread(saved.thread, count) : null;
  if (mine) return { thread: onePost(mine, count), by: 'you' };
  const claude = readThread(draft?.x, count);
  return claude ? { thread: onePost(claude, count), by: 'claude' } : { thread: defaultThread(count), by: 'auto' };
}
/** The words each tweet posts: its own, else (first) the caption, else "2/3". */
export const threadTexts = (thread, first) => thread.map((t, i) => t.text || (i === 0 ? first : `${i + 1}/${thread.length}`));
/**
 * What stops a thread from going out: plain sentences. The one post goes to LinkedIn too, so it stops
 * at LinkedIn's 3,000; an older thread of several tweets keeps X's 280 a tweet.
 */
export function threadProblems(thread, first) {
  if (thread.length <= 1) {
    const t = threadTexts(thread, first)[0] || '';
    return Math.max(captionLength('x', t), [...t].length) > XLI_POST_MAX ? [`The X and LinkedIn post is over ${XLI_POST_MAX.toLocaleString('en-US')} characters (LinkedIn's limit).`] : [];
  }
  return threadTexts(thread, first).flatMap((t, i) => (xLength(t) > X_LIMIT ? [`Tweet ${i + 1} on X is over ${X_LIMIT} characters.`] : []));
}
/** Can the X thread still change? Not once any of it is sending or out. post: the record's posts.X */
export const threadOpen = (post) => !post || (['waiting', 'staged', 'failed'].includes(post.state) && !post.stage?.posted?.length);
/** Can a carousel's X words still change? They go to LinkedIn too, so not once either has started going out. */
export const xWordsOpen = (posts) => threadOpen(posts?.X) && threadOpen(posts?.LinkedIn);

/** count slide numbers from 1 to `of`, in order, no repeats; else null. */
function keptSlides(raw, count, of) {
  if (!Array.isArray(raw) || raw.length !== count) return null;
  return raw.every((k, i) => Number.isInteger(k) && k >= 1 && k <= of && (i === 0 || k > raw[i - 1])) ? raw : null;
}
/** The slide numbers (from 1) an Instagram cut leaves out. */
export function droppedSlides(d) {
  if (!d?.ig) return [];
  const slides = d.slides || [];
  if (d.igSlides) return slides.map((_, i) => i + 1).filter((k) => !d.igSlides.includes(k));
  return slides.map((x, i) => (d.ig.includes(x) ? 0 : i + 1)).filter(Boolean);
}

/** The slides that go to Instagram and YouTube (10 at most): the cut, else all of them. */
export const shortSlides = (a) => (a?.ig?.length ? a.ig : a?.slides || []);

/** The newest draft the laptop has made, or null. */
export const latestDraft = (work) => (work?.drafts || []).reduce((a, d) => (!a || d.v > a.v ? d : a), null);

/** A script counts as ready only when every number in it has a source (PRD D8: proof numbers from day one). */
export function scriptReady(script) {
  const text = String(script?.text || '').trim();
  if (!text) return false;
  const visuals = Array.isArray(script.visuals) ? script.visuals : [];
  const numbers = text.match(/\d[\d,.]*\s*(%|per ?cent|crore|lakh|billion|million|bn|mn|k)?/gi) || [];
  if (!numbers.length) return true;
  return visuals.length > 0 && visuals.every((v) => String(v?.source || '').trim());
}

/**
 * Approving draft v of a video (PRD D4/D5, design DR6). Returns the new admin record.
 * Refuses a version that isn't the newest, a missing draft, or a video already approved;
 * a day that has passed (or is under MIN_LEAD_MS away) slides to the next free day.
 * taken: days used by OTHER videos.
 */
export function approve(video, work, v, taken, now = Date.now()) {
  if (video.approved) throw new VideoError('Already approved.');
  const newest = latestDraft(work);
  const draft = (work?.drafts || []).find((d) => d.v === Number(v));
  if (!draft) throw new VideoError('That cut is not there any more. Reload and watch the newest one.');
  if (newest && newest.v > draft.v) throw new VideoError(`A newer cut (v${newest.v}) just arrived. Watch it first.`);
  const day = canFill(video.day, taken, now) ? video.day : nextFreeDay(video.day, taken, now);
  if (!day) throw new VideoError('No free day in the next year.');
  const approved = { v: draft.v, driveId: draft.driveId, at: now };
  if (kindOf(video) === 'carousel') Object.assign(approved, { slides: draft.slides || [], ig: draft.ig || null, yt: draft.yt || null, x: draft.x || null });
  return { ...video, day, approved, at: slotAt(day) };
}

/**
 * Moving to the 11 am slot (24 Dec 2026): a post approved for its day's old 6 pm slot moves to
 * 11 am that day, when nothing of it has gone out or is mid-step and 11 am is still at least
 * MIN_LEAD_MS away. Otherwise it keeps 6 pm, so nothing goes out early or twice.
 * Returns the moved record, or null when it stays as it is.
 */
export function toNewSlot(rec, now = Date.now()) {
  if (!rec?.at || !isDay(rec.day) || rec.at !== slotAt(rec.day, OLD_TIME)) return null;
  if (anyGoneOut(rec)) return null;
  const at = slotAt(rec.day, DEFAULT_TIME);
  if (at === rec.at || at < now + MIN_LEAD_MS) return null;
  return { ...rec, time: DEFAULT_TIME, at };
}

/** Taking an approval back (design DR7): only while nothing has gone out or is mid-step. */
export function takeBack(video) {
  if (!video.approved) throw new VideoError('This video is not approved.');
  if (anyGoneOut(video)) throw new VideoError('It has started going out, so it can no longer be taken back.');
  return { ...video, approved: null, at: 0, posts: {} };
}

/**
 * The one word a calendar day shows (design DR8), from both records:
 * 'script' (being written), 'shoot' (script ready, no footage), 'editing', 'approve',
 * 'ready' (approved), 'posted', 'retry' (a platform failed), 'stuck' (the laptop gave up).
 * A carousel shows 'making' instead of script/shoot/editing.
 */
/** He pressed Retry now after the laptop's last problem report: the problem is old news. */
export const retriedSince = (video, work) => (Number(video?.retryEdit) || 0) > (Number(work?.problem?.at) || 0);

export function dayWord(video, work) {
  const posts = Object.values(video.posts || {});
  if (posts.some((p) => p.state === 'failed')) return 'retry';
  if (video.approved) return posts.length && posts.every(isDone) ? 'posted' : 'ready';
  const newest = latestDraft(work);
  const asked = (video.notYet || []).some((n) => newest && n.v === newest.v);
  if (newest && !asked) return 'approve';
  // The laptop gave up (it says why on the card); a Not yet note or a new draft starts it again.
  // A script note sent after it gave up starts it again, like a Not yet note.
  const asks = kindOf(video) === 'carousel' ? [] : pendingAsks(video, work);
  const askedSince = asks.some((n) => n.at > (Number(work?.problem?.at) || 0));
  if (work?.problem?.final && !retriedSince(video, work) && !askedSince) return 'stuck';
  if (kindOf(video) === 'carousel') return 'making';
  // Claude is rewriting the script with his note (the edit waits for the new script).
  if (!newest && asks.length) return 'script';
  if (newest || work?.raw === 'in') return 'editing';
  const script = video.scriptEdit ? { ...work?.script, text: video.scriptEdit } : work?.script;
  return scriptReady(script) ? 'shoot' : 'script';
}

/**
 * The ids in the video index whose day is no more than `days` days in the past. Old, finished
 * videos stay in the index for the record, but nothing that runs every few minutes reads them,
 * so the KV reads stay flat as the calendar grows. Entries without a valid day are skipped.
 */
export function recentIds(index, now, days) {
  const from = addDays(todayIST(now), -days);
  // An entry without a real day is left over from the old planner-era calendar (D7: start
  // fresh, no migration): nothing reads it.
  return Object.keys(index || {}).filter((id) => isDay(index[id]?.day) && index[id].day >= from);
}
