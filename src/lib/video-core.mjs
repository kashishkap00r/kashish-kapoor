// The video calendar's shared rules: captions, slot times, what the posting job does next.
// Pure functions only (no DOM, no network), used by the admin page, the admin API and the job.
//
// A video record (Cloudflare KV, key video:<planner id>; never in this public repo):
//   { file: { drive (Drive file id), name, size, type, uploaded } | null,
//     time: 'HH:MM' (India time, on the planner's "Goes out" day),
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

import { xLength, X_LIMIT } from './notes-core.mjs';

export const VIDEO_PLATFORMS = ['YouTube', 'Instagram', 'LinkedIn', 'X'];
export const DEFAULT_TIME = '19:00';
export const MAX_VIDEO_BYTES = 300 * 1024 * 1024; // Instagram takes Reels up to 300 MB through its API
export const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
/** How long before the slot the job starts uploading to Instagram, LinkedIn and X. */
export const PREP_MS = 90 * 60 * 1000;
/** A step that has said "working" this long was cut off; it fails rather than risk a double post. */
export const STUCK_MS = 20 * 60 * 1000;
/** After this long past the slot, a post that still can't go out fails instead of going out late. */
export const LATE_MS = 6 * 3600 * 1000;
/** Processing checks wait this long between tries. */
export const CHECK_EVERY_MS = 30 * 1000;
export const MIN_LEAD_MS = 15 * 60 * 1000; // the job runs every 5 minutes, and GitHub can run it late

export const LIMITS = { youtubeTitle: 100, youtube: 5000, instagram: 2200, linkedin: 3000, x: X_LIMIT };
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
    x: text(raw.x, 1000),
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

/** Simple captions from the planner's title and one-liner, so nothing starts empty. */
export function defaultCaptions(item) {
  const title = oneLine(item?.title, 100);
  const line = oneLine(item?.line, 300);
  const body = line || title;
  return cleanCaptions({ youtubeTitle: title, youtube: body, instagram: body, linkedin: body, x: body.slice(0, 270) });
}

/* ─── Records ─── */
export const emptyRecord = () => ({ file: null, time: DEFAULT_TIME, captions: cleanCaptions(), at: 0, scheduledAt: 0, posts: {} });
export function readRecord(raw) {
  if (!raw) return emptyRecord();
  try {
    const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return {
      file: r.file && typeof r.file === 'object' ? r.file : null,
      time: isTime(r.time) ? r.time : DEFAULT_TIME,
      captions: cleanCaptions(r.captions || {}),
      at: Number(r.at) || 0,
      scheduledAt: Number(r.scheduledAt) || 0,
      posts: r.posts && typeof r.posts === 'object' ? r.posts : {},
    };
  } catch { return emptyRecord(); }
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
export const allDone = (rec) => rec.at > 0 && Object.keys(rec.posts).length > 0 && Object.values(rec.posts).every((s) => s.state === 'posted');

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
    for (const p of VIDEO_PLATFORMS) {
      const step = nextStep(p, rec.posts[p], rec.at, now);
      if (step) out.push({ id, platform: p, step, at: rec.at });
    }
  }
  return out.sort((a, b) => a.at - b.at || VIDEO_PLATFORMS.indexOf(a.platform) - VIDEO_PLATFORMS.indexOf(b.platform));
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

/* ─── Finding the edited file in Drive ─── */
/**
 * The name each planner video's file goes by in the Edited folder, less .mp4 or .mov: the
 * note's address (slug), or the video's id when it has no note or shares its note with another
 * video. items: the planner's items. Returns { [id]: stem }.
 */
export function fileStems(items) {
  const count = {};
  for (const it of items) if (it.slug) count[it.slug] = (count[it.slug] || 0) + 1;
  return Object.fromEntries(items.map((it) => [it.id, it.slug && count[it.slug] === 1 ? it.slug : it.id]));
}
/** A file name's stem when it is an MP4 or MOV ("Foxconn-AI-Servers.MP4" → "foxconn-ai-servers"), else ''. */
export function stemOf(name) {
  const m = /^(.+)\.(mp4|mov)$/i.exec(String(name || '').trim());
  return m ? m[1].trim().toLowerCase() : '';
}
const TYPE_OF_EXT = { mp4: 'video/mp4', mov: 'video/quicktime' };
/** The file type from the name, when Drive's own is not a video one. */
export const typeOf = (name, given) => (VIDEO_TYPES[given] ? given : TYPE_OF_EXT[/\.(mp4|mov)$/i.exec(String(name || ''))?.[1]?.toLowerCase()] || 'video/mp4');
/**
 * Pairs each stem with the newest file in the Edited folder that has that name.
 * files: [{ id, name, size, type, modified }] → { [stem]: file }
 */
export function newestByStem(files) {
  const out = {};
  for (const f of files) {
    const stem = stemOf(f.name);
    if (!stem || !FILE_KEY.test(f.id || '')) continue;
    if (!out[stem] || f.modified > out[stem].modified) out[stem] = f;
  }
  return out;
}

/* ─── Where a video stands (the planner's step tracker) ─── */

/** The four steps every video goes through, in order. */
export const STEPS = ['Script', 'Shoot', 'Drive', 'Schedule'];
const SHOT_OR_LATER = new Set(['Shot', 'Edited', 'Scheduled', 'Posted']);

/**
 * How many of the four steps a planner video has done, and what comes next.
 * item: the planner item; v: its short form from video/index ({ file, at, time, posts }) or undefined.
 * Returns { done: 0..4, next: 'script'|'shoot'|'edit'|'schedule'|'scheduled'|'posted'|'failed' }.
 */
export function stepOf(item, v = {}) {
  const posts = Object.values(v?.posts || {});
  if (v?.at > 0) {
    if (posts.length && posts.every((s) => s === 'posted')) return { done: 4, next: 'posted' };
    if (posts.includes('failed')) return { done: 4, next: 'failed' };
    return { done: 4, next: 'scheduled' };
  }
  if (v?.file) return { done: 3, next: 'schedule' };
  if (SHOT_OR_LATER.has(item?.status)) return { done: 2, next: 'edit' };
  if (item?.hasScript) return { done: 1, next: 'shoot' };
  return { done: 0, next: 'script' };
}
