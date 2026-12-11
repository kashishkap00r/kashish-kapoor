// The video calendar's server side: the edited video and its captions for each planner video,
// the Schedule button, and the posting job that sends each video out at its time.
//
// Admin routes (behind the same login gate as the rest of /admin/api, see notes-api.mjs):
//   GET  video?id=            one video's file, captions, schedule and post states
//   GET  video/index          a short form of every video, for the calendar
//   PUT  video/upload?id=     the edited video file (raw body, up to 95 MB)
//   GET  video/file?id=       the file, to watch or download (Substack is posted by hand)
//   POST video/save           time and captions
//   POST video/captions       drafts captions from the script (OpenRouter)
//   POST video/schedule       your yes: every post of this video goes out at its slot
//   POST video/unschedule     takes it back, while nothing has gone out
//   POST video/retry          puts a failed post back in line
//   GET  youtube/*, instagram/*   connect once (LinkedIn and X use the notes' logins)
// Public routes (functions/api/*), no login:
//   POST /api/video-tick      the posting job; needs "Authorization: Bearer <VIDEO_SECRET>"
//   GET  /api/video-file      the file, on a signed link that lasts a few hours (Instagram fetches it)
//
// Env (Cloudflare Pages → Settings):
//   VIDEOS        an R2 bucket binding (private): the video files
//   ADMIN_KV      video:<id> records and video:index
//   VIDEO_SECRET  a long random string; the same value as the GitHub secret the job workflow uses
//   YouTube and Instagram: see youtube.mjs and instagram.mjs

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN, noteUrl } from './notes-core.mjs';
import { atLeast } from './planner-core.mjs';
import { readBoard, writeBoard, readSettings, callOpenRouter, scriptKey } from './planner-api.mjs';
import {
  VIDEO_PLATFORMS, VIDEO_TYPES, MAX_VIDEO_BYTES, MIN_LEAD_MS, LATE_MS, LIMITS, FILE_KEY,
  readRecord, summary, cleanCaptions, captionProblems, defaultCaptions, captionKey, isId, isTime, slotAt, ist,
  anyGoneOut, allDone, dueWork, signFile, checkFileSig, sameSecret, parseRange,
} from './video-core.mjs';
import * as linkedin from './linkedin.mjs';
import * as xapi from './x.mjs';
import * as youtube from './youtube.mjs';
import * as instagram from './instagram.mjs';

const INDEX_KEY = 'video:index';
const recKey = (id) => `video:${id}`;
const FILE_LINK_MS = 6 * 3600 * 1000;
const YT_PRIVATE_GRACE_MS = 30 * 60 * 1000;

/* ─── Storage ─── */
function kv(env) {
  if (!env.ADMIN_KV) throw new HttpError(503, 'The video calendar needs the ADMIN_KV storage binding in Cloudflare.');
  return env.ADMIN_KV;
}
function bucket(env) {
  if (!env.VIDEOS) throw new HttpError(503, 'Video storage is not set up yet: add an R2 bucket binding named VIDEOS in Cloudflare (docs/notes-admin.md).');
  return env.VIDEOS;
}
const getRecord = async (env, id) => readRecord(await kv(env).get(recKey(id)));
async function readIndex(env) {
  try { return JSON.parse((await kv(env).get(INDEX_KEY)) || '{}') || {}; } catch { return {}; }
}
async function putRecord(env, id, rec) {
  await kv(env).put(recKey(id), JSON.stringify(rec));
  const index = await readIndex(env);
  index[id] = summary(rec);
  await kv(env).put(INDEX_KEY, JSON.stringify(index));
}
async function dropRecord(env, id) {
  await kv(env).delete(recKey(id));
  const index = await readIndex(env);
  if (index[id]) { delete index[id]; await kv(env).put(INDEX_KEY, JSON.stringify(index)); }
}
async function findItem(env, id) {
  if (!isId(id)) throw new HttpError(400, 'Which video?');
  const board = await readBoard(env);
  const item = board.items.find((i) => i.id === id);
  if (!item) throw new HttpError(404, 'That video is no longer on the planner.');
  return { board, item };
}
/** Moves a planner item's status (never back past what you set, unless asked). */
async function setStatus(env, id, status, { down = false } = {}) {
  const board = await readBoard(env);
  const it = board.items.find((i) => i.id === id);
  if (!it) return;
  const next = down ? status : atLeast(it.status, status);
  if (next === it.status) return;
  it.status = next;
  it.updated = Date.now();
  board.updated = it.updated;
  await writeBoard(env, board);
}

/** A stream of the file's bytes, with the length set (Cloudflare needs it to send a body upstream). */
function sized(stream, size) {
  if (typeof FixedLengthStream === 'undefined') return stream;
  // eslint-disable-next-line no-undef
  const { readable, writable } = new FixedLengthStream(size);
  stream.pipeTo(writable).catch(() => {});
  return readable;
}
async function objectOf(env, rec, opts) {
  if (!rec.file?.key) throw new HttpError(409, 'There is no video file yet. Upload the edited video first.');
  const obj = await bucket(env).get(rec.file.key, opts);
  if (!obj) throw new HttpError(410, 'The video file is gone from storage. Upload it again.');
  return obj;
}
const reader = (env, rec, as) => async (offset, length) => {
  const obj = await objectOf(env, rec, { range: { offset, length } });
  return as === 'bytes' ? obj.arrayBuffer() : sized(obj.body, length);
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

/* ─── Captions from the script ─── */
const CAPTION_SYSTEM = `You write the captions that go out with one short vertical video by Kashish Kapoor, an Indian writer on business and finance. Kashish speaks on camera; the script below is what they say.

Return only one JSON object, with no other text:
{"youtubeTitle": "...", "youtube": "...", "instagram": "...", "linkedin": "...", "x": "..."}

Rules for every caption:
- Plain, spoken English, in Kashish's voice (first person where natural). Short sentences. No hype, no "you won't believe", no emoji.
- Only facts that are in the script or the note. Never add a number that isn't there.
- Make the point of the video clear, and give a reason to watch; don't retell the whole script.

Per platform:
- youtubeTitle: at most 70 characters. The question or claim the video answers. No hashtags, no quotes, no < or >.
- youtube: two or three sentences, then the note's link on its own line if one is given.
- instagram: two or three short paragraphs, then at most 5 relevant hashtags on the last line.
- linkedin: four to six short lines, for a professional reader; end with the note's link on its own line if one is given. No hashtags.
- x: at most 240 characters, one or two sentences. No link, no hashtags.`;

function parseCaptions(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) throw new HttpError(502, 'The caption writer did not send captions back. Try again.');
  let j;
  try { j = JSON.parse(m[0]); } catch { throw new HttpError(502, 'The caption writer sent back broken captions. Try again.'); }
  const c = cleanCaptions(j);
  if (!c.youtubeTitle || !c.instagram || !c.linkedin || !c.x) throw new HttpError(502, 'The caption writer left some captions empty. Try again.');
  return c;
}
async function draftCaptions(env, item, script) {
  const model = (await readSettings(env)).drafters[0];
  const link = item.slug ? noteUrl(item.slug) : '';
  const prompt = [`Video title: ${item.title}`, item.line ? `The video in one line: ${item.line}` : '', link ? `The note's link: ${link}` : 'There is no note link.', `The script:\n<script>\n${script || '(no script yet: work from the title and line)'}\n</script>`].filter(Boolean).join('\n\n');
  return parseCaptions(await callOpenRouter(env, { model, system: CAPTION_SYSTEM, messages: [{ role: 'user', content: prompt }] }));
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
  let posting = p === 'YouTube' && kind === 'start';
  try {
    if (p === 'YouTube') {
      const login = await youtube.requireLogin(env);
      if (kind === 'start') {
        const obj = await objectOf(env, rec);
        const up = await youtube.upload(env, login, { body: sized(obj.body, rec.file.size), size: rec.file.size, type: rec.file.type, title: c.youtubeTitle, description: c.youtube, at: rec.at }, now);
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
    if (p === 'Instagram') {
      const login = await instagram.requireLogin(env);
      if (kind === 'start') {
        if (!env.VIDEO_SECRET) throw new HttpError(503, 'Instagram needs VIDEO_SECRET in Cloudflare, to make a private link to the video.');
        const exp = now + FILE_LINK_MS;
        const link = `${ADMIN_ORIGIN}/api/video-file?${new URLSearchParams({ k: rec.file.key, e: String(exp), s: await signFile(env.VIDEO_SECRET, rec.file.key, exp) })}`;
        const container = await instagram.startReel(env, login, { videoUrl: link, caption: c.instagram });
        return { state: 'staged', stage: { container, checked: now } };
      }
      const ready = (await instagram.reelState(env, login, st.container)) === 'ready';
      if (!ready || now < rec.at) return { ...post, stage: { ...st, ready, checked: now } };
      posting = true;
      return { state: 'posted', url: await instagram.publishReel(env, login, st.container), at: now };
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

/**
 * The posting job: does the first step that is due (soonest slot first) and says whether more
 * are due. only: limit to one video. Each call does one step, so no call runs long.
 */
export async function runTick(env, { now = Date.now(), only = '' } = {}) {
  const index = await readIndex(env);
  const ids = Object.keys(index).filter((id) => index[id]?.at && (!only || id === only));
  const records = {};
  for (const id of ids) records[id] = await getRecord(env, id);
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
  if (allDone(fresh)) await setStatus(env, id, 'Posted');
  const left = dueWork(Object.fromEntries(ids.map((x) => [x, 1])), { ...records, [id]: fresh }, now);
  return { did: { id, platform, step: kind, state: after.state, error: after.error || '' }, more: left.length > 0 };
}

/** POST /api/video-tick (no login; the shared secret instead). */
export async function tickRequest(request, env) {
  const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return json({ error: 'POST only.' }, 405);
  if (!env.VIDEO_SECRET || env.VIDEO_SECRET.length < 24) return json({ error: 'VIDEO_SECRET is not set (24 characters or more).' }, 503);
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ') || !(await sameSecret(auth.slice(7), env.VIDEO_SECRET))) return json({ error: 'Not allowed.' }, 401);
  try {
    return json(await runTick(env));
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error('video tick', e);
    return json({ error: 'The posting job failed.' }, 500);
  }
}

/* ─── Serving the file ─── */
async function serveFile(request, env, key, { download = '' } = {}) {
  const head = await bucket(env).head(key);
  if (!head) return new Response('Not found', { status: 404 });
  const size = head.size;
  const range = parseRange(request.headers.get('Range'), size);
  if (range === false) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  const headers = {
    'Content-Type': head.httpMetadata?.contentType || 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(download ? { 'Content-Disposition': `attachment; filename="${download}"` } : {}),
  };
  if (request.method === 'HEAD') return new Response(null, { headers: { ...headers, 'Content-Length': String(size) } });
  const obj = await bucket(env).get(key, range ? { range } : undefined);
  if (!obj) return new Response('Not found', { status: 404 });
  if (range) return new Response(obj.body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`, 'Content-Length': String(range.length) } });
  return new Response(obj.body, { headers: { ...headers, 'Content-Length': String(size) } });
}

/** GET /api/video-file?k&e&s (no login; a signed link that runs out). */
export async function fileRequest(request, env) {
  const q = new URL(request.url).searchParams;
  if (!(await checkFileSig(env.VIDEO_SECRET, q.get('k'), q.get('e'), q.get('s')))) return new Response('This link is not valid or has run out.', { status: 403 });
  try { return await serveFile(request, env, q.get('k')); } catch (e) {
    if (e instanceof HttpError) return new Response(e.message, { status: e.status });
    throw e;
  }
}

/* ─── Admin routes ─── */
// Only the job (one run at a time, see video-tick.yml) sends posts, so a post can't go out twice.
const view = async (env, id) => ({ video: await getRecord(env, id), connections: await connections(env), limits: LIMITS, ready: { storage: !!env.VIDEOS, secret: !!env.VIDEO_SECRET } });

/** For the planner: refuse to remove a video whose posts are still to go out. */
export async function beforeRemove(env, ids) {
  for (const id of ids) {
    if (!isId(id)) continue;
    const rec = await getRecord(env, id);
    if (rec.at && !allDone(rec)) throw new HttpError(409, 'That video is scheduled. Open it and unschedule it first.');
  }
}
/** For the planner: a removed video's file and record go too. */
export async function dropVideo(env, id) {
  const rec = await getRecord(env, id);
  if (rec.file?.key && env.VIDEOS) await env.VIDEOS.delete(rec.file.key).catch(() => {});
  await dropRecord(env, id);
}

function checkUploadOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin || origin !== new URL(request.url).origin) throw new HttpError(403, 'Uploads must come from the admin page.');
}

/** Handles video/*, youtube/* and instagram/*. Returns a Response, or null. */
export async function videoRoute(key, request, env, q, { json, readJson, page, escHtml }) {
  const now = Date.now();
  switch (key) {
    case 'GET video/index':
      return json({ videos: await readIndex(env) });
    case 'GET video': {
      const id = q.get('id') || '';
      await findItem(env, id);
      return json(await view(env, id));
    }
    case 'PUT video/upload': {
      checkUploadOrigin(request);
      const id = q.get('id') || '';
      const { item } = await findItem(env, id);
      const rec = await getRecord(env, id);
      if (rec.at) throw new HttpError(409, 'This video is scheduled. Unschedule it before you change the file.');
      const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      if (!VIDEO_TYPES[type]) throw new HttpError(415, 'Upload an MP4 or MOV video.');
      const size = Number(request.headers.get('Content-Length') || 0);
      if (!size) throw new HttpError(411, 'The upload has no size. Try again.');
      if (size > MAX_VIDEO_BYTES) throw new HttpError(413, `The video is over ${Math.round(MAX_VIDEO_BYTES / 1048576)} MB. Export it smaller (1080×1920, about 10 Mbps).`);
      const name = String(q.get('name') || 'video').replace(/[^\w. -]+/g, '').slice(0, 120) || 'video';
      const fileKey = `videos/${id}/${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}.${VIDEO_TYPES[type]}`;
      const put = await bucket(env).put(fileKey, request.body, { httpMetadata: { contentType: type } });
      if (!put || put.size !== size) { await bucket(env).delete(fileKey).catch(() => {}); throw new HttpError(502, 'The upload did not arrive whole. Try again.'); }
      if (rec.file?.key) await bucket(env).delete(rec.file.key).catch(() => {});
      rec.file = { key: fileKey, name, size, type, uploaded: now };
      if (!rec.captions.youtubeTitle && !rec.captions.linkedin) rec.captions = defaultCaptions(item);
      await putRecord(env, id, rec);
      await setStatus(env, id, 'Edited');
      return json(await view(env, id));
    }
    case 'GET video/file': {
      const id = q.get('id') || '';
      await findItem(env, id);
      const rec = await getRecord(env, id);
      if (!rec.file?.key || !FILE_KEY.test(rec.file.key)) throw new HttpError(404, 'No video file yet.');
      return serveFile(request, env, rec.file.key, { download: q.get('download') ? rec.file.name.replace(/"/g, '') : '' });
    }
    case 'POST video/save': {
      const body = await readJson(request);
      const { item } = await findItem(env, body.id);
      const rec = await getRecord(env, body.id);
      if (rec.at) throw new HttpError(409, 'This video is scheduled. Unschedule it to change the time or captions.');
      if (body.time !== undefined) {
        if (!isTime(body.time)) throw new HttpError(400, 'Pick a time like 19:00.');
        rec.time = body.time;
      }
      if (body.captions) rec.captions = cleanCaptions(body.captions);
      await putRecord(env, item.id, rec);
      return json(await view(env, item.id));
    }
    case 'POST video/captions': {
      const { id } = await readJson(request);
      const { item } = await findItem(env, id);
      const rec = await getRecord(env, id);
      if (rec.at) throw new HttpError(409, 'This video is scheduled. Unschedule it to change the captions.');
      let script = '';
      try { script = JSON.parse((await kv(env).get(scriptKey(id))) || '{}').text || ''; } catch { /* no script */ }
      rec.captions = await draftCaptions(env, item, script);
      await putRecord(env, id, rec);
      return json(await view(env, id));
    }
    case 'POST video/schedule': {
      const { id } = await readJson(request);
      const { item } = await findItem(env, id);
      const rec = await getRecord(env, id);
      if (rec.at) throw new HttpError(409, 'This video is already scheduled.');
      if (!rec.file) throw new HttpError(409, 'Upload the edited video first.');
      if (!item.post) throw new HttpError(409, 'Give the video a day first: drag it onto the week, or set “Goes out”.');
      const at = slotAt(item.post, rec.time);
      if (at < now + MIN_LEAD_MS) throw new HttpError(409, `${ist(at)} India time has passed (or is under 15 minutes away). Pick a later day or time.`);
      const platforms = VIDEO_PLATFORMS.filter((p) => item.platforms.includes(p));
      if (!platforms.length) throw new HttpError(409, 'Pick at least one place for it to go (Where).');
      const problems = captionProblems(rec.captions, platforms);
      if (problems.length) throw new HttpError(400, problems.join(' '));
      if (!env.VIDEO_SECRET) throw new HttpError(503, 'The posting job is not set up yet: add VIDEO_SECRET in Cloudflare and GitHub (docs/notes-admin.md).');
      const conn = await connections(env);
      const off = platforms.filter((p) => !conn[p]?.connected);
      if (off.length) throw new HttpError(409, `Connect ${off.join(' and ')} first, or untick ${off.length === 1 ? 'it' : 'them'} under Where.`);
      rec.at = at;
      rec.scheduledAt = now;
      rec.posts = Object.fromEntries(platforms.map((p) => [p, { state: 'waiting' }]));
      await putRecord(env, id, rec);
      await setStatus(env, id, 'Scheduled');
      return json(await view(env, id));
    }
    case 'POST video/unschedule': {
      const { id } = await readJson(request);
      await findItem(env, id);
      const rec = await getRecord(env, id);
      if (!rec.at) return json(await view(env, id));
      const gone = Object.entries(rec.posts).filter(([, s]) => s.state === 'posted').map(([p]) => p);
      if (gone.length) throw new HttpError(409, `It is already out on ${gone.join(' and ')}, so it can't be unscheduled here.`);
      if (anyGoneOut(rec)) throw new HttpError(409, 'A post is being sent right now. Try again in a few minutes.');
      let note = '';
      const yt = rec.posts.YouTube;
      if (yt?.state === 'staged' && yt.stage?.id) {
        try { await youtube.unschedule(env, await youtube.requireLogin(env), yt.stage.id); note = 'The YouTube upload stays on your channel as a private video with no publish time.'; }
        catch (e) { throw new HttpError(502, `Could not take back the YouTube upload (${e.message}). Nothing changed.`); }
      }
      rec.at = 0;
      rec.posts = {};
      await putRecord(env, id, rec);
      await setStatus(env, id, 'Edited', { down: true });
      return json({ ...(await view(env, id)), note });
    }
    case 'POST video/retry': {
      const { id, platform } = await readJson(request);
      await findItem(env, id);
      const rec = await getRecord(env, id);
      const post = rec.posts[platform];
      if (!rec.at || !post) throw new HttpError(400, 'That post is not scheduled.');
      if (post.state !== 'failed') throw new HttpError(409, 'Only a failed post can be retried.');
      // A YouTube upload that went up but stayed private is still on the channel: don't upload twice.
      const keepYt = platform === 'YouTube' && post.stage?.id && !/deleted/.test(post.error || '');
      rec.posts[platform] = keepYt ? { state: 'staged', url: post.url, stage: { id: post.stage.id }, retry: now } : { state: 'waiting', retry: now };
      await putRecord(env, id, rec);
      return json(await view(env, id));
    }
    case 'POST video/remove-file': {
      const { id } = await readJson(request);
      await findItem(env, id);
      const rec = await getRecord(env, id);
      if (rec.at) throw new HttpError(409, 'This video is scheduled. Unschedule it first.');
      if (rec.file?.key) await bucket(env).delete(rec.file.key).catch(() => {});
      rec.file = null;
      await putRecord(env, id, rec);
      return json(await view(env, id));
    }
  }
  for (const [name, mod, label] of [['youtube', youtube, 'YouTube'], ['instagram', instagram, 'Instagram']]) {
    if (key === `GET ${name}/status`) return json(await mod.loginStatus(env));
    if (key === `GET ${name}/connect`) return new Response(null, { status: 302, headers: { Location: await mod.connectUrl(env), 'Cache-Control': 'no-store' } });
    if (key === `GET ${name}/callback`) {
      try {
        const who = await mod.finishConnect(env, q);
        const as = who.handle || (who.username ? `@${who.username}` : who.name) || 'you';
        return page(`${label} connected`, `Posting as ${escHtml(as)}. You can close this tab and go back to the planner.`);
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        return page(`${label} did not connect`, escHtml(e.message), e.status);
      }
    }
  }
  return null;
}

export { captionKey };
