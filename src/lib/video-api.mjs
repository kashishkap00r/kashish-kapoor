// The Videos tab's server side (content machine): the calendar where every day is a slot for
// one video at 11 am India time, your yes, and the posting job that sends each video out.
//
// Two records per video, each with one writer (PRD eng review D4):
//   video:<id>  written here (the admin) and, for its `posts`, by the posting job
//   work:<id>   written only by the laptop (worker-api.mjs): script, raw footage, drafts
// The calendar rules themselves are pure functions in video-core.mjs.
//
// Admin routes (behind the same login gate as the rest of /admin/api, see notes-api.mjs):
//   GET  video/calendar       every video, the ideas to pick from, when the laptop was last seen
//   GET  video?id=            one video with its script and drafts
//   GET  video/file?id=&v=    a draft from Drive, to watch (byte ranges)
//   GET  video/scripts        every ready script, for the Scripts page
//   POST video/script         saves your script; final: true also has the laptop learn from your edit
//   POST video/scriptnote     a note to Claude on the script: the laptop rewrites it with the note (and learns from it)
//   POST video/fill           puts an idea on a free day
//   POST video/approve        your yes for one exact draft: it goes out at 11 am on its day
//   POST video/takeback       takes the yes back, while nothing has gone out
//   POST video/notyet         sends a fix note to the laptop
//   POST video/caption        caption = Instagram and YouTube, one line; xpost = a video's X and LinkedIn post
//   POST video/xthread        a carousel's X post: its words, which LinkedIn posts too (until either posts)
//   POST video/script         your edits to the script (until a draft exists)
//   POST video/footage        looks in his Drive Raw folder for this day's footage now, and wakes the laptop
//   POST video/footage/use    this Raw/ file is the day's footage (when its name doesn't say the day)
//   POST video/retryedit      Retry now: the laptop makes the failed cut again at once (even after giving up)
//   POST video/clear          empties a day (not once approved)
//   POST video/move           puts a post on another free day (not once approved)
//   POST video/swap           two posts trade days (drag and drop on the calendar; neither approved)
//   POST video/retry          puts failed posts back in line
//   POST ideas/dismiss, ideas/undo
//   GET  drive/*, youtube/*, instagram/*   connect once (LinkedIn and X use the notes' logins)
// Public routes (functions/api/*), no login:
//   POST /api/video-tick      the posting job; needs "Authorization: Bearer <VIDEO_SECRET>"
//   GET  /api/video-file      the file, on a signed link that lasts a few hours (Instagram fetches it)
//   /api/worker/*             the laptop (worker-api.mjs), with its own secret
//
// Env (Cloudflare Pages → Settings):
//   ADMIN_KV      video:<id>, work:<id>, xthread:<id>, video:index, ideas, ideas:dismissed, laptop:seen
//   VIDEO_SECRET  a long random string; the same value as the GitHub secret the job workflow uses
//   The files live in your Google Drive (Drafts folder, written by the laptop); see drive.mjs.
//   YouTube and Instagram: see youtube.mjs and instagram.mjs
import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN } from './notes-core.mjs';
import {
  VIDEO_PLATFORMS, IG_TRIAL, VIDEO_TYPES, DEFAULT_TIME, LATE_MS, LIMITS, FILE_KEY, recentIds,
  readRecord, swapDays, toNewSlot, BRIEF_MAX, POST_MAX_BYTES, cleanCaptions, captionProblems, captionKey, isId, ist,
  anyGoneOut, allDone, dueWork, signFile, checkFileSig, sameSecret, parseRange, typeOf,
  todayIST, canFill, footageMatches, retriedSince, latestDraft, scriptReady, pendingAsks, SCRIPT_NOTE_MAX, approve, takeBack, dayWord, VideoError,
  kindOf, PLATFORMS, shortSlides, X_OLD_PER_POST,
  fitX, threadFor, threadTexts, threadProblems, xWordsOpen, readThread, droppedSlides,
} from './video-core.mjs';
import { runNudges, sendTestMail, ownSlug } from './worker-api.mjs';
import * as linkedin from './linkedin.mjs';
import * as xapi from './x.mjs';
import * as youtube from './youtube.mjs';
import * as instagram from './instagram.mjs';
import * as drive from './drive.mjs';

const INDEX_KEY = 'video:index';
// How far back the posting job (failed posts keep retrying) and the calendar look.
const TICK_DAYS = 14;
const CALENDAR_DAYS = 35;
const recKey = (id) => `video:${id}`;
const workKey = (id) => `work:${id}`;
const threadKey = (id) => `xthread:${id}`; // his X thread for a carousel, written only here (video-core: X threads)
const IDEAS_KEY = 'ideas';
const DISMISSED_KEY = 'ideas:dismissed';
const SEEN_KEY = 'laptop:seen';
const WAKE_KEY = 'laptop:wake'; // when he last asked the laptop to look now (it checks every 30 s while idle)
const FILE_LINK_MS = 6 * 3600 * 1000;
const YT_PRIVATE_GRACE_MS = 30 * 60 * 1000;

/* ─── Storage ─── */
function kv(env) {
  if (!env.ADMIN_KV) throw new HttpError(503, 'The Videos tab needs the ADMIN_KV storage binding in Cloudflare.');
  return env.ADMIN_KV;
}
async function readJsonKey(env, key, fallback) {
  try { return JSON.parse((await kv(env).get(key)) || 'null') ?? fallback; } catch { return fallback; }
}
const getRecord = async (env, id) => ({ ...readRecord(await kv(env).get(recKey(id))), id });
const getWork = async (env, id) => (await readJsonKey(env, workKey(id), {})) || {};
async function readIndex(env) {
  const idx = await readJsonKey(env, INDEX_KEY, {});
  return idx && typeof idx === 'object' ? idx : {};
}
const indexRow = (rec) => ({ day: rec.day, at: rec.at || 0, noteSlug: rec.noteSlug || '' });
async function putRecord(env, id, rec) {
  await kv(env).put(recKey(id), JSON.stringify(rec));
  const index = await readIndex(env);
  index[id] = indexRow(rec);
  await kv(env).put(INDEX_KEY, JSON.stringify(index));
}
async function dropRecord(env, id) {
  await kv(env).delete(recKey(id));
  await kv(env).delete(workKey(id));
  await kv(env).delete(threadKey(id));
  const index = await readIndex(env);
  if (index[id]) { delete index[id]; await kv(env).put(INDEX_KEY, JSON.stringify(index)); }
}
/** The days other videos already hold. */
const takenDays = (index, except = '') => new Set(Object.entries(index).filter(([i]) => i !== except).map(([, v]) => v?.day).filter(Boolean));
async function requireVideo(env, id) {
  if (!isId(id)) throw new HttpError(400, 'Which video?');
  const index = await readIndex(env);
  if (!index[id]) throw new HttpError(404, 'That day is empty now. Reload the calendar.');
  return getRecord(env, id);
}

/** A stream of the file's bytes, with the length set (Cloudflare needs it to send a body upstream). */
function sized(stream, size) {
  if (typeof FixedLengthStream === 'undefined') return stream;
  // eslint-disable-next-line no-undef
  const { readable, writable } = new FixedLengthStream(size);
  stream.pipeTo(writable).catch(() => {});
  return readable;
}
/** The file from Google Drive (all of it, or range: { offset, length }), as Drive's response. */
async function fileBody(env, rec, range) {
  if (!rec.file?.drive) throw new HttpError(409, 'There is no approved cut to post. Approve a cut first.');
  return drive.read(env, await drive.requireLogin(env), rec.file.drive, range);
}
const reader = (env, rec, as) => async (offset, length) => {
  const r = await fileBody(env, rec, { offset, length });
  return as === 'bytes' ? r.arrayBuffer() : sized(r.body, length);
};

/* ─── Connections ─── */
const MODULES = { YouTube: youtube, Instagram: instagram, LinkedIn: linkedin, X: xapi };
export async function connections(env) {
  const out = {};
  for (const p of VIDEO_PLATFORMS) {
    try { out[p] = await MODULES[p].loginStatus(env); } catch { out[p] = { setup: false, connected: false }; }
  }
  return out;
}

/* ─── The posting job ─── */

const TEMPORARY = new Set([429, 503, 504]);
/** Runs one step for one platform. Returns the new post state (never throws for a platform's own errors). */
async function step(env, id, rec, p, kind, now) {
  const post = { ...(rec.posts[p] || {}) };
  delete post.error; // an old "busy, trying again" note; a new error is added below
  if (kind === 'stuck') return { ...post, state: 'failed', error: `This post was cut off midway. Check ${p} before you retry, so it doesn't go out twice.` };
  if (kind === 'late') return { ...post, state: 'failed', error: `It was not out by ${ist(rec.at + LATE_MS)} (6 hours after its slot), so it was stopped. Retry sends it now.` };
  const c = rec.captions;
  const st = post.stage || {};
  // From here on a failure may mean it went out anyway, so it is never retried by itself.
  let posting = false;
  try {
    if (kindOf(rec) === 'carousel') return await carouselStep(env, rec, p, kind, post, st, now, () => { posting = true; });
    if (p === 'YouTube') {
      const login = await youtube.requireLogin(env);
      if (kind === 'start') {
        const file = await fileBody(env, rec);
        posting = true;
        const up = await youtube.upload(env, login, { body: sized(file.body, rec.file.size), size: rec.file.size, type: rec.file.type, title: c.youtubeTitle, description: c.youtube, at: rec.at }, now);
        return up.publishAt ? { state: 'staged', url: up.url, stage: { id: up.id, checked: now } } : { state: 'posted', url: up.url, at: now, stage: { id: up.id } };
      }
      const seen = await youtube.privacy(env, login, st.id);
      if (seen === 'public') return { ...post, state: 'posted', at: now };
      if (seen === 'gone') return { ...post, state: 'failed', error: 'The video was deleted on YouTube. Retry uploads it again.', stage: {} };
      if (now > rec.at + YT_PRIVATE_GRACE_MS) {
        return { ...post, state: 'failed', error: 'YouTube kept the video private after its publish time. Google keeps videos uploaded through an unaudited API project private; the audit steps are in the admin guide. You can make it public in YouTube Studio.' };
      }
      return { ...post, stage: { ...st, checked: now } };
    }
    if (p === 'Instagram' || p === IG_TRIAL) {
      // The normal Reel and the trial Reel: the same video and caption, each its own container and post.
      const login = await instagram.requireLogin(env);
      if (kind === 'start') {
        if (!env.VIDEO_SECRET) throw new HttpError(503, 'Instagram needs VIDEO_SECRET in Cloudflare, to make a private link to the video.');
        const exp = now + FILE_LINK_MS;
        const link = `${ADMIN_ORIGIN}/api/video-file?${new URLSearchParams({ k: rec.file.drive, e: String(exp), s: await signFile(env.VIDEO_SECRET, rec.file.drive, exp) })}`;
        const container = await instagram.startReel(env, login, { videoUrl: link, caption: c.instagram, trial: p === IG_TRIAL });
        return { state: 'staged', stage: { container, checked: now } };
      }
      const ready = (await instagram.reelState(env, login, st.container)) === 'ready';
      if (!ready || now < rec.at) return { ...post, stage: { ...st, ready, checked: now } };
      posting = true;
      return { state: 'posted', url: await instagram.publishReel(env, login, st.container, p === IG_TRIAL ? 'trial Reel' : 'Reel'), at: now };
    }
    if (p === 'LinkedIn') {
      const login = await linkedin.requireLogin(env);
      if (kind === 'start') {
        const video = await linkedin.uploadVideo(env, login, { size: rec.file.size, read: reader(env, rec) });
        return { state: 'staged', stage: { video, checked: now } };
      }
      const ready = (await linkedin.videoState(env, login, st.video)) === 'ready';
      if (!ready || now < rec.at) return { ...post, stage: { ...st, ready, checked: now } };
      posting = true;
      return { state: 'posted', url: await linkedin.postVideo(env, login, { text: c.linkedin, video: st.video, title: c.youtubeTitle }), at: now };
    }
    if (p === 'X') {
      const login = await xapi.requireLogin(env);
      if (kind === 'start') {
        const mediaId = await xapi.uploadVideo(env, login, { size: rec.file.size, type: rec.file.type, read: reader(env, rec, 'bytes') });
        return { state: 'staged', stage: { mediaId, checked: now } };
      }
      const ready = (await xapi.videoState(env, login, st.mediaId)) === 'ready';
      if (!ready || now < rec.at) return { ...post, stage: { ...st, ready, checked: now } };
      posting = true;
      return { state: 'posted', url: await xapi.postVideo(env, login, { text: c.x, mediaId: st.mediaId }), at: now };
    }
    throw new HttpError(400, `No posting for ${p}.`);
  } catch (e) {
    if (e.stageWith) post.stage = { ...st, ...e.stageWith };
    if (!(e instanceof HttpError)) { console.error('video job', p, e); e = new HttpError(502, `Something went wrong sending to ${p}: ${e.message || e}`); }
    const busyNow = TEMPORARY.has(e.status) || / error 5\d\d\b/.test(e.message);
    if (posting && !(e.status === 503 && /too many/i.test(e.message))) {
      return { ...post, state: 'failed', error: `${e.message} Check ${p} before you retry, in case it went out anyway.` };
    }
    // A busy platform: keep the place in line and try again on a later run.
    if (busyNow) return { ...post, checked: now, error: e.message, stage: st.container || st.video || st.mediaId || st.id ? { ...st, checked: now } : st };
    return { ...post, state: 'failed', error: e.message };
  }
}

/** A slide's JPEG bytes from Drive. */
async function slideBytes(env, driveId) {
  return (await drive.read(env, await drive.requireLogin(env), driveId)).arrayBuffer();
}
/** A signed link to one Drive file that lasts a few hours (Instagram fetches the slides itself). */
async function signedLink(env, key, now) {
  if (!env.VIDEO_SECRET) throw new HttpError(503, 'Instagram needs VIDEO_SECRET in Cloudflare, to make private links to the slides.');
  const exp = now + FILE_LINK_MS;
  return `${ADMIN_ORIGIN}/api/video-file?${new URLSearchParams({ k: key, e: String(exp), s: await signFile(env.VIDEO_SECRET, key, exp) })}`;
}
/**
 * A carousel's X post: every uploaded picture (in slide order) with its words: his, else Claude's,
 * else the caption. -> { text, mediaIds }
 */
export function xPost(saved, approved, mediaIds, first) {
  const { thread } = threadFor(saved, approved);
  return { text: threadTexts(thread, first)[0], mediaIds };
}
/** The old way, kept as a fallback: the same post as a thread, 4 pictures a tweet ("2/3" on the rest). */
export function oldThread({ text, mediaIds }) {
  const groups = Array.from({ length: Math.ceil(mediaIds.length / X_OLD_PER_POST) }, (_, i) => mediaIds.slice(i * X_OLD_PER_POST, (i + 1) * X_OLD_PER_POST));
  return groups.map((ids, i) => ({ text: i === 0 ? text : `${i + 1}/${groups.length}`, mediaIds: ids }));
}

/**
 * One step of a carousel post. Uploading happens at 'start' (before the slot) and posting at the
 * slot ('check'), so no single run needs more than Cloudflare's 50 outside calls.
 *   Instagram  the short cut (10 at most) as a carousel
 *   LinkedIn   the PDF as a swipeable document, with the X post's words (his call, 17 Dec 2026)
 *   X          every slide in one post: his words (xthread:<id>), else Claude's, else the caption.
 *              If X refuses that many pictures in one post, it goes as the old thread of 4s instead.
 *   YouTube    not posted (he posts the square copies by hand); an old record's waiting post is skipped
 */
async function carouselStep(env, rec, p, kind, post, st, now, posting) {
  const c = rec.captions;
  const a = rec.approved || {};
  const short = shortSlides(a);
  // Carousels approved before 16 Dec 2026 still carry a YouTube post: let it go without sending anything.
  if (p === 'YouTube') return { state: 'skipped', error: 'You post the square pictures on YouTube yourself.' };
  if (p === 'Instagram') {
    const login = await instagram.requireLogin(env);
    if (kind === 'start') {
      const imageUrls = [];
      for (const id of short) imageUrls.push(await signedLink(env, id, now));
      const container = await instagram.startCarousel(env, login, { imageUrls, caption: c.instagram });
      return { state: 'staged', stage: { container, checked: now } };
    }
    const ready = (await instagram.carouselState(env, login, st.container)) === 'ready';
    if (!ready || now < rec.at) return { ...post, stage: { ...st, ready, checked: now } };
    posting();
    return { state: 'posted', url: await instagram.publishReel(env, login, st.container, 'carousel'), at: now };
  }
  if (p === 'LinkedIn') {
    const login = await linkedin.requireLogin(env);
    if (kind === 'start') {
      const bytes = await (await fileBody(env, rec)).arrayBuffer();
      const document = await linkedin.uploadPdf(env, login, bytes);
      return { state: 'staged', stage: { document, ready: true, checked: now } };
    }
    if (now < rec.at) return { ...post, stage: { ...st, checked: now } };
    posting();
    const { text } = xPost(await readJsonKey(env, threadKey(rec.id), null), a, [], c.x);
    return { state: 'posted', url: await linkedin.postPdf(env, login, { text, document: st.document, title: rec.title }), at: now };
  }
  if (p === 'X') {
    const login = await xapi.requireLogin(env);
    if (kind === 'start') {
      const media = [];
      for (const id of a.slides || []) media.push(await slideBytes(env, id));
      const mediaIds = await xapi.uploadImages(env, login, media);
      return { state: 'staged', stage: { mediaIds, ready: true, checked: now } };
    }
    if (now < rec.at) return { ...post, stage: { ...st, checked: now } };
    const post = xPost(await readJsonKey(env, threadKey(rec.id), null), a, st.mediaIds || [], c.x);
    const send = async (parts, mode) => {
      try {
        const ids = await xapi.postPictureThread(env, login, parts, { progress: st.posted || [] });
        return { state: 'posted', url: xapi.postUrl(login, ids[0]), at: now, stage: { ...st, ...(mode ? { mode } : {}), posted: ids } };
      } catch (e) {
        // Keep the posts that did go out (and how), so a Retry carries the thread on instead of starting again.
        if (e.posted?.length) e.stageWith = { ...(mode ? { mode } : {}), posted: e.posted };
        throw e;
      }
    };
    posting();
    // A Retry of a thread that already fell back carries on the same way.
    if (st.mode === 'thread4') return send(oldThread(post), 'thread4');
    try {
      return await send([post]);
    } catch (e) {
      // X refused the post itself and nothing went out: if it was the number of pictures, the old
      // thread of 4s gets them out. (Any other refusal just fails again there, still with nothing out.)
      // A refusal for the post's length (no X Premium) would fail the same way as a thread, so it just fails.
      if (!e.posted?.length && !e.tooLong && [400, 403].includes(e.xStatus) && post.mediaIds.length > X_OLD_PER_POST) return send(oldThread(post), 'thread4');
      throw e;
    }
  }
  throw new HttpError(400, `No carousel posting for ${p}.`);
}

/**
 * The posting job: does the first step that is due (soonest slot first) and says whether more
 * are due. only: limit to one video. Each call does one step, so no call runs long.
 */
export async function runTick(env, { now = Date.now(), only = '' } = {}) {
  // First, every few minutes, pick up finished videos from Drive. A failure there never stops posting.
  // Nudge emails ride along with every run (each one is sent once; see worker-api.mjs).
  if (!only) await runNudges(env, now).catch((e) => console.error('nudges', e));
  const index = await readIndex(env);
  const live = new Set(recentIds(index, now, TICK_DAYS));
  const ids = Object.keys(index).filter((id) => index[id]?.at && (only ? id === only : live.has(id)));
  const records = {};
  for (const id of ids) records[id] = await getRecord(env, id);
  // Posts approved for the old 6 pm slot move to 11 am (24 Dec 2026). YouTube already holds a
  // staged upload with its own publish time, so that moves first; if it can't, the post keeps 6 pm.
  for (const id of ids) {
    const moved = toNewSlot(records[id], now);
    if (!moved) continue;
    const yt = moved.posts.YouTube;
    if (yt?.state === 'staged' && yt.stage?.id) {
      try { await youtube.reschedule(env, await youtube.requireLogin(env), yt.stage.id, moved.at); }
      catch (e) { console.error('move to 11 am', id, e); continue; }
    }
    await putRecord(env, id, moved);
    records[id] = moved;
  }
  const work = dueWork(Object.fromEntries(ids.map((id) => [id, 1])), records, now);
  if (!work.length) return { did: null, more: false };
  const { id, platform, step: kind } = work[0];
  const rec = records[id];
  const before = rec.posts[platform];
  // Take the step's lock first, so an overlapping run leaves it alone.
  if (kind === 'start' || kind === 'check') {
    rec.posts[platform] = { ...before, state: 'working', since: now };
    await putRecord(env, id, rec);
  }
  let after = await step(env, id, { ...rec, posts: { ...rec.posts, [platform]: before } }, platform, kind, now);
  if (after.state === 'working') after = before;
  const fresh = await getRecord(env, id);
  // Unscheduled meanwhile (only possible when nothing was mid-step): keep only what really went out.
  if (fresh.at !== rec.at && after.state !== 'posted') return { did: { id, platform, step: kind, state: 'dropped' }, more: true };
  fresh.posts[platform] = { ...after };
  await putRecord(env, id, fresh);
  const left = dueWork(Object.fromEntries(ids.map((x) => [x, 1])), { ...records, [id]: fresh }, now);
  return { did: { id, platform, step: kind, state: after.state, error: after.error || '' }, more: left.length > 0 };
}

// Three callers knock: the laptop (every 5 minutes while it is on, its WORKER_SECRET), the
// Cloudflare timer (workers/tick, every 5 minutes, VIDEO_SECRET + X-Tick-Caller: cloudflare)
// and GitHub (VIDEO_SECRET; its schedule runs only a few times a day). One at a time: the timer
// steps aside while the laptop is knocking, and GitHub steps aside while either one is.
const LAPTOP_TICK_KEY = 'tick:laptop';
const TIMER_TICK_KEY = 'tick:cloudflare';
const LAPTOP_TICK_FRESH_MS = 15 * 60 * 1000;
const isFresh = async (env, key, now) => now - (Number(await kv(env).get(key)) || 0) < LAPTOP_TICK_FRESH_MS;

/** POST /api/video-tick (no login; a shared secret instead). */
export async function tickRequest(request, env, now = Date.now()) {
  const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return json({ error: 'POST only.' }, 405);
  if (!env.VIDEO_SECRET || env.VIDEO_SECRET.length < 24) return json({ error: 'VIDEO_SECRET is not set (24 characters or more).' }, 503);
  const auth = request.headers.get('Authorization') || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const laptop = !!given && !!env.WORKER_SECRET && env.WORKER_SECRET.length >= 24 && (await sameSecret(given, env.WORKER_SECRET));
  if (!laptop && !(given && (await sameSecret(given, env.VIDEO_SECRET)))) return json({ error: 'Not allowed.' }, 401);
  try {
    const timer = !laptop && request.headers.get('X-Tick-Caller') === 'cloudflare';
    if (laptop) await kv(env).put(LAPTOP_TICK_KEY, String(now));
    else if (await isFresh(env, LAPTOP_TICK_KEY, now)) return json({ did: null, more: false, skipped: 'The laptop is running the posting job.' });
    else if (timer) await kv(env).put(TIMER_TICK_KEY, String(now));
    else if (await isFresh(env, TIMER_TICK_KEY, now)) return json({ did: null, more: false, skipped: 'The Cloudflare timer is running the posting job.' });
    return json(await runTick(env, { now }));
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error('video tick', e);
    return json({ error: 'The posting job failed.' }, 500);
  }
}

/* ─── Serving the file ─── */
/** Streams the file from Drive, with byte ranges (a video player and Instagram both ask for them). file: { drive, size, type } */
/** The only types ever served: the videos, plus a carousel's JPEG slides and PDF. */
const SERVED_TYPES = new Set([...Object.keys(VIDEO_TYPES), 'image/jpeg', 'application/pdf']);
async function serveFile(request, env, file, { download = '' } = {}) {
  const size = Number(file.size) || 0;
  const range = parseRange(request.headers.get('Range'), size);
  if (range === false) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  const headers = {
    'Content-Type': SERVED_TYPES.has(file.type) ? file.type : 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(download ? { 'Content-Disposition': `attachment; filename="${download}"` } : {}),
  };
  if (request.method === 'HEAD') return new Response(null, { headers: { ...headers, 'Content-Length': String(size) } });
  const r = await drive.read(env, await drive.requireLogin(env), file.drive, range || undefined);
  if (range) return new Response(r.body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`, 'Content-Length': String(range.length) } });
  return new Response(r.body, { headers: { ...headers, 'Content-Length': String(size) } });
}

/** GET /api/video-file?k&e&s (no login; a signed link that runs out). k is the Drive file id. */
export async function fileRequest(request, env) {
  const q = new URL(request.url).searchParams;
  if (!(await checkFileSig(env.VIDEO_SECRET, q.get('k'), q.get('e'), q.get('s')))) return new Response('This link is not valid or has run out.', { status: 403 });
  try {
    const info = await drive.fileInfo(env, await drive.requireLogin(env), q.get('k'));
    if (info.trashed) return new Response('Not found', { status: 404 });
    return await serveFile(request, env, { drive: info.id, size: info.size, type: info.mimeType });
  } catch (e) {
    if (e instanceof HttpError) return new Response(e.message, { status: e.status });
    throw e;
  }
}

/* ─── Admin routes ─── */
// Only the job (one run at a time, see video-tick.yml) sends posts, so a post can't go out twice.

const oneLine = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const longText = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);

/**
 * The posting job's per-platform captions (his call, 17 Dec 2026): Instagram and YouTube get the one-line
 * caption; X and LinkedIn get the same post: his X post, else the caption (cut only past LinkedIn's 3,000). (A carousel's X
 * words live in xthread:<id> and LinkedIn reads them there when it posts.)
 */
export const captionsFor = (video) => {
  const x = video.xPost || fitX(video.caption);
  return cleanCaptions({
    youtubeTitle: oneLine(video.title, LIMITS.youtubeTitle).replace(/[<>]/g, ''),
    youtube: String(video.caption || '').replace(/[<>]/g, ''),
    instagram: video.caption, linkedin: x, x,
  });
};

/** What the calendar shows for one video (no planning data beyond what the admin needs). */
function shape(video, work) {
  const kind = kindOf(video);
  const newest = latestDraft(work);
  const out = {
    id: video.id, kind, day: video.day, title: video.title, noteSlug: video.noteSlug, brief: video.brief || '',
    // The caption (and a video's X post) start as the ones Claude wrote with the newest cut or slides,
    // until he edits them.
    caption: video.caption || newest?.caption || '',
    xPost: kind === 'carousel' ? '' : video.xPost || newest?.xPost || '',
    word: dayWord(video, work), approved: video.approved, at: video.at || 0,
    posts: Object.fromEntries(Object.entries(video.posts || {}).map(([p, s]) => [p, { state: s.state, url: s.url || '', error: s.error || '' }])),
    // A carousel version: how many slides, how many in the Instagram cut, which slides the cut drops (from 1),
    // and how many square copies he has for his own YouTube post.
    drafts: (work.drafts || []).map((d) => (kind === 'carousel'
      ? { v: d.v, at: d.at, slides: (d.slides || []).length, ig: (d.ig || []).length, yt: (d.yt || []).length, dropped: droppedSlides(d) }
      : { v: d.v, at: d.at })),
    notYet: video.notYet || [],
  };
  // His newest script note that Claude is still rewriting with (the day says "Script" meanwhile).
  const asks = kind === 'carousel' ? [] : pendingAsks(video, work);
  if (asks.length) out.scriptAsk = asks.at(-1).note;
  // Why the laptop could not make it (shown on the day; final = it gave up).
  // Retry now pressed since the laptop's last report: /admin says it is waiting for the laptop.
  if (work.problem?.text && retriedSince(video, work)) out.retryAt = video.retryEdit;
  if (work.problem?.text && !retriedSince(video, work)) out.problem = { text: work.problem.text, final: !!work.problem.final, at: work.problem.at || 0 };
  return out;
}
/** The draft a carousel's X thread is for: the approved one, else the newest. { v, slides, x } or null */
const threadDraft = (video, work) => (video.approved ? video.approved : latestDraft(work));
/** What the admin shows of a carousel's X thread: { v, thread, by, first, open } or null. */
async function threadView(env, video, work) {
  const draft = threadDraft(video, work);
  if (!draft?.slides?.length) return null;
  const { thread, by } = threadFor(await readJsonKey(env, threadKey(video.id), null), draft);
  // first: what an empty post posts (the caption).
  const first = video.approved ? video.captions.x : fitX(video.caption || draft.caption || '');
  return { v: draft.v, thread, by, first, open: !video.approved || xWordsOpen(video.posts) };
}
const scriptOf = (video, work) => (video.scriptEdit ? { ...(work.script || {}), text: video.scriptEdit } : work.script || null);
const refuse = (e) => { if (e instanceof VideoError) throw new HttpError(409, e.message); throw e; };

async function visibleIdeas(env, index) {
  const [ideas, dismissed] = await Promise.all([readJsonKey(env, IDEAS_KEY, []), readJsonKey(env, DISMISSED_KEY, [])]);
  // The index carries each video's note, so an idea already on the calendar drops out without reading every record.
  const used = new Set(Object.values(index).map((e) => e?.noteSlug).filter(Boolean));
  const gone = new Set(Array.isArray(dismissed) ? dismissed : []);
  return (Array.isArray(ideas) ? ideas : []).filter((i) => i && !gone.has(i.key) && !used.has(i.noteSlug)).slice(0, 10);
}

/** Handles video/*, ideas/*, drive/*, youtube/* and instagram/*. Returns a Response, or null. */
export async function videoRoute(key, request, env, q, { json, readJson, page, escHtml }) {
  const now = Date.now();
  switch (key) {
    case 'GET video/calendar': {
      const index = await readIndex(env);
      const videos = [];
      for (const id of recentIds(index, now, CALENDAR_DAYS)) {
        const video = await getRecord(env, id);
        videos.push(shape(video, await getWork(env, id)));
      }
      videos.sort((a, b) => (a.day < b.day ? -1 : 1));
      return json({ today: todayIST(now), time: DEFAULT_TIME, videos, ideas: await visibleIdeas(env, index), laptopSeen: Number(await kv(env).get(SEEN_KEY)) || 0 });
    }
    case 'GET video/accounts': {
      // Everything Approve needs connected: Drive (to read the cut) and the four places it posts to.
      const conn = await connections(env);
      let d;
      try { d = await drive.loginStatus(env); } catch { d = { setup: false, connected: false }; }
      const row = (name, path, st) => ({ name, path, setup: !!st?.setup, connected: !!st?.connected, broken: !!st?.broken, as: st?.name || st?.handle || st?.username || '' });
      return json({ accounts: [row('Google Drive', 'drive', d), ...VIDEO_PLATFORMS.map((p) => row(p, p === 'X' ? 'x' : p.toLowerCase(), conn[p]))] });
    }
    case 'POST video/testmail':
      return json(await sendTestMail(env));
    case 'GET video': {
      const id = q.get('id') || '';
      const video = await requireVideo(env, id);
      const work = await getWork(env, id);
      const s = shape(video, work);
      const out = { video: s, work: { script: kindOf(video) === 'carousel' ? null : scriptOf(video, work), drafts: s.drafts }, word: s.word };
      if (kindOf(video) === 'carousel') out.x = await threadView(env, video, work);
      return json(out);
    }
    case 'GET video/file': {
      const id = q.get('id') || '';
      await requireVideo(env, id);
      const work = await getWork(env, id);
      const v = Number(q.get('v')) || latestDraft(work)?.v || 0;
      const draft = (work.drafts || []).find((d) => d.v === v);
      if (!draft || !FILE_KEY.test(draft.driveId || '')) throw new HttpError(404, 'That cut is not there yet.');
      // A carousel: ?slide=N, ?ig=N or ?yt=N (from 1) is one JPEG; otherwise the PDF.
      const pick = (list, n) => (Number.isInteger(n) && n >= 1 && Array.isArray(list) ? list[n - 1] : undefined);
      const list = q.has('slide') ? 'slides' : q.has('ig') ? 'ig' : q.has('yt') ? 'yt' : null;
      const slide = list ? pick(draft[list], Number(q.get(list === 'slides' ? 'slide' : list))) : null;
      if (slide === undefined || (slide !== null && !FILE_KEY.test(slide))) throw new HttpError(404, 'That slide is not there.');
      const info = await drive.fileInfo(env, await drive.requireLogin(env), slide || draft.driveId);
      if (info.trashed) throw new HttpError(404, 'That file was deleted from Google Drive.');
      const type = slide ? 'image/jpeg' : draft.slides ? 'application/pdf' : typeOf(info.name, info.mimeType);
      return serveFile(request, env, { drive: info.id, size: Number(info.size), type });
    }
    case 'GET video/scripts': {
      const index = await readIndex(env);
      const scripts = [];
      for (const id of recentIds(index, now, 0)) {
        const video = await getRecord(env, id);
        if (video.approved || video.day < todayIST(now)) continue;
        const work = await getWork(env, id);
        const script = scriptOf(video, work);
        const waiting = pendingAsks(video, work);
        if (!scriptReady(script) && !waiting.length) continue;
        // While Claude rewrites, the card shows the text he asked about, read only.
        const row = { id, day: video.day, title: video.title, text: waiting.length ? waiting.at(-1).base || script?.text || '' : script.text, edited: !!video.scriptEdit, final: !!video.scriptFinal, hasDraft: !!latestDraft(work) };
        const answered = Number(work.script?.askAt) || 0;
        row.asks = video.scriptAsks.map((n) => ({ note: n.note, at: n.at, done: n.at <= answered }));
        row.rewriting = waiting.length > 0;
        // The laptop could not rewrite it (shown on the card, with a note restarting it).
        if (waiting.length && work.problem?.text && Number(work.problem.at) > waiting.at(-1).at) row.problem = { text: work.problem.text, final: !!work.problem.final };
        scripts.push(row);
      }
      scripts.sort((a, b) => (a.day < b.day ? -1 : 1));
      return json({ scripts });
    }
    case 'POST video/fill': {
      const body = await readJson(request);
      const day = String(body.day || '');
      const noteSlug = oneLine(body.noteSlug, 120).toLowerCase();
      const title = oneLine(body.title, 200);
      if (!title) throw new HttpError(400, 'Which idea? It needs a title.');
      if (noteSlug && !SLUG.test(noteSlug)) throw new HttpError(400, 'That is not a note address.');
      // His angle (links + how he is thinking about it) goes with a note, or stands in for one.
      const brief = longText(body.brief, BRIEF_MAX);
      if (!noteSlug && !brief) throw new HttpError(400, 'With no note, write your angle: links and how you are thinking about it.');
      const index = await readIndex(env);
      if (!canFill(day, takenDays(index), now)) throw new HttpError(409, 'That day already has a video, or it is too close to its 11 am slot. Pick another day.');
      const id = newId();
      const kind = body.kind === 'carousel' ? 'carousel' : 'video';
      const video = { ...readRecord(null), id, kind, day, noteSlug, title, brief, created: now };
      await putRecord(env, id, video);
      return json({ video: shape(video, {}) });
    }
    case 'POST video/approve': {
      const { id, v } = await readJson(request);
      const video = await requireVideo(env, id);
      const work = await getWork(env, id);
      let next;
      try { next = approve(video, work, v, takenDays(await readIndex(env), id), now); } catch (e) { refuse(e); }
      if (!env.VIDEO_SECRET) throw new HttpError(503, 'The posting job is not set up yet: add VIDEO_SECRET in Cloudflare and GitHub (docs/notes-admin.md).');
      const kind = kindOf(next);
      // A caption (or a video's X post) he left empty goes out as the one Claude wrote with the approved version.
      const made = (work.drafts || []).find((d) => d.v === next.approved.v);
      if (!next.caption) next.caption = longText(made?.caption, 3000);
      if (!next.xPost && kind !== 'carousel') next.xPost = longText(made?.xPost, LIMITS.x);
      next.captions = captionsFor(next);
      const problems = captionProblems(next.captions, PLATFORMS[kind]);
      if (kind === 'carousel') problems.push(...threadProblems(threadFor(await readJsonKey(env, threadKey(id), null), next.approved).thread, next.captions.x));
      if (!next.caption) problems.unshift('Write the caption first.');
      if (problems.length) throw new HttpError(400, problems.join(' '));
      const conn = await connections(env);
      const off = PLATFORMS[kind].filter((p) => !conn[p]?.connected);
      if (off.length) throw new HttpError(409, `Connect ${off.join(' and ')} first.`);
      // The files must still be in Drive: they are read from there at post time.
      const login = await drive.requireLogin(env);
      const info = await drive.fileInfo(env, login, next.approved.driveId);
      if (info.trashed) throw new HttpError(409, `That ${kind === 'carousel' ? 'PDF' : 'cut'} was deleted from Google Drive. Ask Claude for a new one with Not yet.`);
      if (kind === 'carousel') {
        for (const s of new Set([...(next.approved.slides || []), ...(next.approved.ig || [])])) {
          if ((await drive.fileInfo(env, login, s)).trashed) throw new HttpError(409, 'A slide was deleted from Google Drive. Ask Claude for a new version with Not yet.');
        }
      } else if (Number(info.size) > POST_MAX_BYTES) {
        throw new HttpError(409, `That cut is ${Math.round(Number(info.size) / 1e6)} MB, too big to post (the limit is ${POST_MAX_BYTES / 1e6} MB). Ask Claude for a smaller copy with Not yet.`);
      }
      next.file = { drive: info.id, name: info.name, size: Number(info.size), type: kind === 'carousel' ? 'application/pdf' : typeOf(info.name, info.mimeType) };
      next.scheduledAt = now;
      next.posts = Object.fromEntries(PLATFORMS[kind].map((p) => [p, !conn[p]?.connected ? { state: 'skipped', error: `${p} is not connected, so it was left out.` } : { state: 'waiting' }]));
      // A video also goes to Instagram as a trial Reel (its own line, after the normal one).
      if (kind === 'video' && conn.Instagram?.connected) next.posts[IG_TRIAL] = { state: 'waiting' };
      await putRecord(env, id, next);
      return json({ video: shape(next, work) });
    }
    case 'POST video/takeback': {
      const { id } = await readJson(request);
      const video = await requireVideo(env, id);
      let next;
      try { next = takeBack(video); } catch (e) { refuse(e); }
      let note = '';
      const yt = video.posts.YouTube;
      if (yt?.state === 'staged' && yt.stage?.id) {
        try { await youtube.unschedule(env, await youtube.requireLogin(env), yt.stage.id); note = 'The YouTube upload stays on your channel as a private video with no publish time.'; }
        catch (e) { throw new HttpError(502, `Could not take back the YouTube upload (${e.message}). Nothing changed.`); }
      }
      next.file = null;
      next.scheduledAt = 0;
      await putRecord(env, id, next);
      return json({ video: shape(next, await getWork(env, id)), note });
    }
    case 'POST video/notyet': {
      const body = await readJson(request);
      const video = await requireVideo(env, body.id);
      if (video.approved) throw new HttpError(409, 'It is approved. Take it back first.');
      const note = longText(body.note, 2000);
      if (!note) throw new HttpError(400, 'Say what to fix.');
      const work = await getWork(env, body.id);
      const newest = latestDraft(work);
      // When the laptop gave up before making anything, a note (v0) is how he starts it again.
      const restart = !newest && work.problem?.final && Number(body.v) === 0;
      if (!restart && (!newest || Number(body.v) !== newest.v)) throw new HttpError(409, newest ? `A newer cut (v${newest.v}) arrived. Watch it first.` : 'There is no cut yet.');
      video.notYet = [...video.notYet, { v: newest?.v || 0, note, at: now }].slice(-20);
      await putRecord(env, body.id, video);
      return json({ video: shape(video, work) });
    }
    case 'POST video/caption': {
      const body = await readJson(request);
      const video = await requireVideo(env, body.id);
      if (video.approved) throw new HttpError(409, 'It is approved. Take it back first to change the caption.');
      if (body.caption !== undefined) video.caption = longText(body.caption, 3000);
      // A video's X and LinkedIn post (a carousel's is its X post, POST video/xthread). Over LinkedIn's 3,000 is kept; Approve says so.
      if (body.xpost !== undefined && kindOf(video) !== 'carousel') video.xPost = longText(body.xpost, LIMITS.x);
      await putRecord(env, body.id, video);
      return json({ video: shape(video, await getWork(env, body.id)) });
    }
    case 'POST video/xthread': {
      // { id, v, thread: [{ n, text }] }: kept apart from video:<id>, so it can change after Approve
      // while the posting job writes the record. Only the X words and split change; nothing re-uploads.
      const body = await readJson(request);
      const video = await requireVideo(env, body.id);
      if (kindOf(video) !== 'carousel') throw new HttpError(409, 'Only a carousel has its own X post here.');
      const work = await getWork(env, body.id);
      const draft = threadDraft(video, work);
      if (!draft?.slides?.length) throw new HttpError(409, 'There are no slides yet.');
      if (Number(body.v) !== draft.v) throw new HttpError(409, `This is for v${draft.v} now. Reload to see it.`);
      if (video.approved && !xWordsOpen(video.posts)) throw new HttpError(409, 'It has started going out on X or LinkedIn, so it can no longer change.');
      const thread = readThread(body.thread, draft.slides.length);
      if (!thread || thread.length !== 1) throw new HttpError(400, `The X post must carry all ${draft.slides.length} slides.`);
      const problems = threadProblems(thread, video.approved ? video.captions.x : fitX(video.caption || draft.caption || ''));
      if (problems.length) throw new HttpError(400, problems.join(' '));
      await kv(env).put(threadKey(video.id), JSON.stringify({ v: draft.v, thread, at: now }));
      return json({ x: await threadView(env, video, work) });
    }
    case 'POST video/script': {
      const body = await readJson(request);
      const video = await requireVideo(env, body.id);
      const work = await getWork(env, body.id);
      if (video.approved || latestDraft(work)) throw new HttpError(409, 'A cut has already been made from this script, so it can no longer change.');
      if (pendingAsks(video, work).length) throw new HttpError(409, 'Claude is rewriting this script with your note. Edit it once the new one is in.');
      video.scriptEdit = longText(body.text, 20000);
      // "Save as final": this is the script to shoot, and the laptop learns from how it differs
      // from Claude's. A plain Save after that makes it a work in progress again.
      video.scriptFinal = body.final === true;
      await putRecord(env, body.id, video);
      return json({ video: shape(video, work) });
    }
    case 'POST video/scriptnote': {
      // { id, note, text }: text = the script as it is in his box (his unsaved edits count too).
      // Claude rewrites from that text with the note; his edit is folded into the note's base, so
      // the new script replaces it. Notes sent while Claude is busy go along with the first.
      const body = await readJson(request);
      const video = await requireVideo(env, body.id);
      if (kindOf(video) === 'carousel') throw new HttpError(409, 'A carousel has no script. Use Not yet on its slides.');
      const work = await getWork(env, body.id);
      if (video.approved || latestDraft(work)) throw new HttpError(409, 'A cut has already been made from this script, so it can no longer change.');
      const note = longText(body.note, SCRIPT_NOTE_MAX);
      if (!note) throw new HttpError(400, 'Say what Claude should change.');
      const waiting = pendingAsks(video, work);
      const current = scriptOf(video, work)?.text || '';
      if (!current && !waiting.length) throw new HttpError(409, 'There is no script yet.');
      const base = waiting.length ? waiting.at(-1).base : longText(body.text, 20000) || current;
      const at = Math.max(now, ...video.scriptAsks.map((n) => n.at + 1));
      video.scriptAsks = [...video.scriptAsks, { note, at, base }].slice(-10);
      video.scriptEdit = '';
      video.scriptFinal = false;
      await putRecord(env, body.id, video);
      await kv(env).put(WAKE_KEY, String(now));
      return json({ video: shape(video, work) });
    }
    case 'POST video/move': {
      // Another day for a video that is not approved yet (the laptop moves its folder to match).
      const body = await readJson(request);
      const video = await requireVideo(env, body.id);
      if (video.approved) throw new HttpError(409, 'It is approved. Take it back first, then move it.');
      const day = String(body.day || '');
      if (day === video.day) return json({ video: shape(video, await getWork(env, video.id)) });
      if (!canFill(day, takenDays(await readIndex(env), video.id), now)) throw new HttpError(409, 'That day already has a video, or it is too close to its 11 am slot. Pick another day.');
      const next = { ...video, day };
      await putRecord(env, video.id, next);
      return json({ video: shape(next, await getWork(env, video.id)) });
    }
    case 'POST video/swap': {
      // Drag one day onto another: both checked first, then both written, then the index once.
      // from + day = the two days he saw. If either post has moved since (his other device), nothing is swapped.
      const { id, from, withId, day } = await readJson(request);
      if (id === withId) throw new HttpError(400, 'Pick two different days to swap.');
      const [a, b] = [await requireVideo(env, id), await requireVideo(env, withId)];
      if (a.day !== from || b.day !== day) throw new HttpError(409, 'The calendar had changed since you opened it, so nothing was moved. This is how it looks now.');
      let pair;
      try { pair = swapDays(a, b, now); } catch (e) { refuse(e); }
      await kv(env).put(recKey(a.id), JSON.stringify(pair[0]));
      try { await kv(env).put(recKey(b.id), JSON.stringify(pair[1])); } catch (e) {
        await kv(env).put(recKey(a.id), JSON.stringify(a)); // never two posts on one day
        throw e;
      }
      const index = await readIndex(env);
      for (const rec of pair) index[rec.id] = indexRow(rec);
      await kv(env).put(INDEX_KEY, JSON.stringify(index));
      return json({ videos: await Promise.all(pair.map(async (rec) => shape(rec, await getWork(env, rec.id)))) });
    }
    case 'POST video/footage':
    case 'POST video/footage/use': {
      const body = await readJson(request);
      const video = await requireVideo(env, body.id);
      if (kindOf(video) === 'carousel') throw new HttpError(409, 'This day is a carousel: it needs no footage.');
      if (video.approved) throw new HttpError(409, 'It is approved already.');
      const work = await getWork(env, video.id);
      const files = await drive.listVideos(env, await drive.requireLogin(env));
      let next = video;
      if (key === 'POST video/footage/use' && work.raw !== 'in') {
        const file = (files || []).find((f) => f.id === String(body.fileId || ''));
        if (!file) throw new HttpError(404, 'That file is not in Drive Raw/ any more. Look again.');
        next = { ...video, rawPick: { driveId: file.id, name: file.name, at: now } };
        await putRecord(env, video.id, next);
      }
      // The laptop is told to look now, not at its next 5-minute round.
      if (work.raw !== 'in') await kv(env).put(WAKE_KEY, String(now));
      return json({
        folder: files !== null,
        files: (files || []).slice(0, 20).map((f) => ({ ...f, match: footageMatches(f.name, video.day, video.noteSlug || ownSlug(video.title, video.id)) })),
        picked: next.rawPick, raw: work.raw === 'in', laptopSeen: Number(await kv(env).get(SEEN_KEY)) || 0,
      });
    }
    case 'POST video/retryedit': {
      const body = await readJson(request);
      const video = await requireVideo(env, body.id);
      if (kindOf(video) === 'carousel') throw new HttpError(409, 'This day is a carousel: send a note with Not yet to make it again.');
      if (video.approved) throw new HttpError(409, 'It is approved already.');
      const work = await getWork(env, video.id);
      if (work.raw !== 'in') throw new HttpError(409, 'There is no footage yet, so there is nothing to edit.');
      if (!work.problem) throw new HttpError(409, 'Nothing failed: Claude is on it.');
      const next = { ...video, retryEdit: now };
      await putRecord(env, video.id, next);
      await kv(env).put(WAKE_KEY, String(now));
      return json({ video: shape(next, work) });
    }
    case 'POST video/clear': {
      const { id } = await readJson(request);
      const video = await requireVideo(env, id);
      if (video.approved) throw new HttpError(409, 'It is approved. Take it back first.');
      await dropRecord(env, id);
      return json({ ok: true });
    }
    case 'POST video/retry': {
      const { id } = await readJson(request);
      const video = await requireVideo(env, id);
      const failed = Object.entries(video.posts).filter(([, s]) => s.state === 'failed');
      if (!video.at || !failed.length) throw new HttpError(409, 'Nothing failed here.');
      for (const [platform, post] of failed) {
        // A YouTube upload that went up but stayed private is still on the channel: don't upload twice.
        const keepYt = platform === 'YouTube' && post.stage?.id && !/deleted/.test(post.error || '');
        // A carousel thread on X that broke midway carries on from the last post that went out (the same way).
        const keepX = platform === 'X' && kindOf(video) === 'carousel' && post.stage?.posted?.length && post.stage?.mediaIds?.length;
        video.posts[platform] = keepYt ? { state: 'staged', url: post.url, stage: { id: post.stage.id }, retry: now }
          : keepX ? { state: 'staged', stage: { mediaIds: post.stage.mediaIds, posted: post.stage.posted, ready: true, ...(post.stage.mode ? { mode: post.stage.mode } : {}) }, retry: now }
          : { state: 'waiting', retry: now };
      }
      await putRecord(env, id, video);
      return json({ video: shape(video, await getWork(env, id)) });
    }
    case 'POST ideas/dismiss':
    case 'POST ideas/undo': {
      const ideaKey = oneLine((await readJson(request)).key, 200);
      if (!ideaKey) throw new HttpError(400, 'Which idea?');
      const list = new Set(await readJsonKey(env, DISMISSED_KEY, []));
      if (key === 'POST ideas/dismiss') list.add(ideaKey); else list.delete(ideaKey);
      await kv(env).put(DISMISSED_KEY, JSON.stringify([...list].slice(-500)));
      return json({ ideas: await visibleIdeas(env, await readIndex(env)) });
    }
  }
  for (const [name, mod, label] of [['drive', drive, 'Google Drive'], ['youtube', youtube, 'YouTube'], ['instagram', instagram, 'Instagram']]) {
    if (key === `GET ${name}/status`) return json(await mod.loginStatus(env));
    if (key === `GET ${name}/connect`) return new Response(null, { status: 302, headers: { Location: await mod.connectUrl(env), 'Cache-Control': 'no-store' } });
    if (key === `GET ${name}/callback`) {
      try {
        const who = await mod.finishConnect(env, q);
        const as = who.handle || (who.username ? `@${who.username}` : who.name) || 'you';
        return page(`${label} connected`, `${name === 'drive' ? 'Drafts will be read from the Drive of' : 'Posting as'} ${escHtml(as)}. You can close this tab and go back to the Videos tab.`);
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        return page(`${label} did not connect`, escHtml(e.message), e.status);
      }
    }
  }
  return null;
}

export { captionKey, allDone };
