// The laptop worker's side of the video calendar (see the contract in the private notes).
// The laptop polls the queue, writes ideas, scripts, drafts and a heartbeat. It can never change
// a video whose cut is approved, and it never sees his captions (it sends Claude's with each cut).
//
// Worker routes (public path, no Google login; "Authorization: Bearer <WORKER_SECRET>"):
//   GET  queue            what the laptop should do next
//   PUT  ideas            the newest ideas from the site's notes (at most 10)
//   PUT  script           the script for one video (askAt: the newest script note it answers)
//   POST raw              the raw footage is in
//   POST draft            a new cut, with its Google Drive file id (+ Claude's caption and X post)
//   POST carousel         a new carousel version: slide, Instagram-cut and PDF Drive ids + caption
//   POST problem          the laptop could not make something: a plain reason (final = gave up)
//   POST heartbeat        the laptop is alive (written at most once per 30 minutes)
//   GET  wake             when he last pressed "Look in Drive now" (the laptop looks between rounds)
// Tick hook (called from the posting job): runNudges(env, now) emails the owner once per event.
// Calendar feed: icsRequest(request, env) → GET calendar.ics?k=<ICS_SECRET>.
//
// Storage: the ADMIN_KV binding. Keys: video:<id> (admin-owned), work:<id> (worker-owned),
// video:index, ideas, ideas:dismissed, laptop:seen, nudge:<event>.
// Env: WORKER_SECRET (24+ characters), ICS_SECRET, OWNER_EMAIL, and for nudge emails
// CF_ACCOUNT_ID + EMAIL_TOKEN (an API token allowed to send email) + NUDGE_FROM (an address on a
// domain onboarded to Cloudflare Email Sending). Pages Functions cannot use the send_email
// binding, so mail goes through the Email Sending REST API.

import { HttpError } from './http-error.mjs';
import * as drive from './drive.mjs';
import {
  isId, isDay, slotAt, addDays, todayIST, recentIds, latestDraft, scriptReady, dayWord, sameSecret, ist, DEFAULT_TIME,
  kindOf, readCarouselDraft, VideoError, footageMatches, pendingAsks, readRecord,
} from './video-core.mjs';

const INDEX_KEY = 'video:index';
const IDEAS_KEY = 'ideas';
const DISMISSED_KEY = 'ideas:dismissed';
const SEEN_KEY = 'laptop:seen';
const WAKE_KEY = 'laptop:wake';
const MAX_IDEAS = 10;
const SEEN_GAP_MS = 30 * 60 * 1000;
const LIVE_DAYS = 14; // videos further back than this are finished: no queue work, no nudges
const SILENT_MS = 2 * 3600 * 1000;
const NUDGE_TTL_S = 30 * 24 * 3600;
const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
const MAX_SCRIPT = 20000;
const MAX_VISUALS = 60;
const NOTE_MAX = 2000; // the admin accepts "Not yet" notes up to this length (video-api.mjs)
const BRIEF_MAX = 6000; // the owner's angle (video-core.mjs)

/* ─── Small helpers ─── */
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

/** Text with control characters removed, trimmed and capped (newlines kept). */
function text(v, max) {
  const s = String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return Array.from(s).slice(0, max).join('');
}
/** One line of text: whitespace collapsed, capped. */
function line(v, max) {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, max).join('');
}

function kv(env) {
  if (!env.ADMIN_KV) throw new HttpError(503, 'The video calendar needs the ADMIN_KV storage binding in Cloudflare.');
  return env.ADMIN_KV;
}
async function readJSON(env, key, fallback) {
  try {
    const v = JSON.parse((await kv(env).get(key)) || 'null');
    return v ?? fallback;
  } catch { return fallback; }
}
async function readBody(request) {
  try {
    const b = await request.json();
    if (b && typeof b === 'object' && !Array.isArray(b)) return b;
  } catch { /* fall through */ }
  throw new HttpError(400, 'Send a JSON object.');
}
const readIndex = async (env) => {
  const idx = await readJSON(env, INDEX_KEY, {});
  return idx && typeof idx === 'object' ? idx : {};
};
const readWork = async (env, id) => {
  const w = await readJSON(env, `work:${id}`, null);
  const out = { script: w?.script || null, raw: w?.raw === 'in' ? 'in' : 'none', drafts: Array.isArray(w?.drafts) ? w.drafts : [] };
  if (w?.problem && typeof w.problem === 'object') out.problem = w.problem;
  return out;
};
async function loadVideo(env, id) {
  const rec = await readJSON(env, `video:${id}`, null);
  return rec && typeof rec === 'object' ? rec : null;
}
async function loadVideoOr404(env, id) {
  if (!isId(id)) throw new HttpError(400, 'Bad video id.');
  const rec = await loadVideo(env, id);
  if (!rec) throw new HttpError(404, 'No such video.');
  return rec;
}
/** Every video in the index, with its record and its work record. */
async function loadAll(env, now) {
  const index = await readIndex(env);
  const out = [];
  for (const id of recentIds(index, now, LIVE_DAYS)) {
    const rec = await loadVideo(env, id);
    if (rec) out.push({ id, rec, work: await readWork(env, id) });
  }
  return out;
}

const byDay = (a, b) => String(a.day || '').localeCompare(String(b.day || ''));

/** A folder-safe name for a video that starts from his angle, not a note (the laptop names folders by it). */
export function ownSlug(title, id) {
  const s = String(title || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return s || `idea-${String(id || '').slice(0, 8)}`;
}

/** What the laptop has to do, from the loaded videos (pure). */
function queueOf(items) {
  const toScript = [];
  const toEdit = [];
  const fixes = [];
  const learn = [];
  const feedback = [];
  const toCarousel = [];
  const carouselFixes = [];
  const rawPicks = [];
  const scriptFixes = [];
  const scriptFeedback = [];
  for (const { id, rec, work } of items) {
    const kind = kindOf(rec);
    const base = { id, day: rec.day, noteSlug: rec.noteSlug || ownSlug(rec.title, id), title: rec.title };
    if (kind === 'carousel') base.kind = 'carousel'; // video items keep their old shape (no kind = video)
    else if (Number(rec.retryEdit) > 0) base.retryAt = Number(rec.retryEdit); // Retry now: the laptop resets its tries once per press
    // His angle when he picked it (links + thinking); ownIdea = no note behind it, the angle is the source.
    if (!rec.noteSlug) base.ownIdea = true;
    const brief = text(rec.brief, BRIEF_MAX);
    if (brief) base.brief = brief;
    const newest = latestDraft(work);
    const notes = (rec.notYet || []).filter((n) => n && Number.isInteger(n.v) && String(n.note || '').trim());
    // Every "Not yet" note becomes a rule in the matching skill (the laptop routes it by kind).
    // A v0 note (a restart after the laptop gave up, with nothing made yet) is not feedback on a version.
    for (const n of notes) if (n.v > 0) feedback.push({ ...base, v: n.v, note: line(n.note, NOTE_MAX), at: Number(n.at) || 0 });
    // The laptop gave up (work.problem.final): nothing more is asked of it until he sends a
    // "Not yet" note after that, which starts it again with the note (design D3).
    const gaveUpAt = work.problem?.final ? Number(work.problem.at) || 0 : -1;
    const fresh = notes.filter((n) => (Number(n.at) || 0) > gaveUpAt);
    // Retry now in /admin after it gave up starts it again too, with no note.
    const retried = (Number(rec.retryEdit) || 0) > gaveUpAt;
    // His notes on the script (Scripts page) that Claude has not answered with a new script yet.
    const asks = kind === 'carousel' ? [] : pendingAsks({ scriptAsks: readRecord(rec).scriptAsks }, work);
    const paused = gaveUpAt >= 0 && !fresh.length && !retried && !asks.some((n) => n.at > gaveUpAt);
    const retry = gaveUpAt >= 0 && fresh.length ? { note: line(fresh.map((n) => n.note).join(' / '), NOTE_MAX) } : {};
    const lastV = notes.reduce((m, n) => Math.max(m, n.v), 0);
    // The notes on the newest version, oldest first (a fix carries all of them).
    const onNewest = () => line(notes.filter((n) => n.v === lastV).sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0)).map((n) => n.note).join(' / '), NOTE_MAX);
    if (kind === 'carousel') {
      // A carousel never gets a script or a cut: the laptop makes the slides from the note and his angle.
      if (rec.approved || paused) continue;
      if (lastV && newest && lastV >= newest.v) carouselFixes.push({ ...base, v: lastV, note: onNewest() });
      else if (!newest) toCarousel.push({ ...base, ...retry });
      continue;
    }
    // A Drive Raw/ file he picked for this day: the laptop copies it in by its file id.
    if (rec.rawPick?.driveId && work.raw !== 'in' && !rec.approved) rawPicks.push({ ...base, driveId: line(rec.rawPick.driveId, 200), name: line(rec.rawPick.name, 200) });
    const script = rec.scriptEdit || work.script?.text || '';
    // Every script note becomes a rule in the video-script skill (once per note, the laptop keeps count).
    for (const n of readRecord(rec).scriptAsks) scriptFeedback.push({ ...base, note: line(n.note, NOTE_MAX), at: n.at });
    // A script note: Claude rewrites from the text he was looking at, with every note not yet answered.
    // Nothing is cut from the old script meanwhile (toEdit waits), and no fresh script is written.
    const rewrite = !rec.approved && !newest && asks.length > 0;
    if (rewrite && !paused) {
      scriptFixes.push({ ...base, note: line(asks.map((n) => n.note).join(' / '), NOTE_MAX), askAt: asks.at(-1).at, script: asks.at(-1).base || work.script?.text || '', original: work.script?.text || '' });
    }
    if (!paused && !rewrite && !rec.scriptEdit && !scriptReady(work.script)) toScript.push({ ...base, ...retry });
    // A cut with "Not yet" notes is listed under fixes only (never toEdit), so the next cut is
    // made WITH the notes; every note on that cut goes, oldest first. toEdit = footage with no cut.
    if (paused) { /* waiting for his note */ } else if (lastV && newest && lastV >= newest.v) {
      fixes.push({ ...base, v: lastV, note: onNewest() });
    } else if (work.raw === 'in' && !newest && !rewrite) toEdit.push({ ...base, script, ...retry });
    // Saved as final and different from Claude's: the laptop writes the lesson (once per version).
    const claude = work.script?.text || '';
    if (rec.scriptFinal && rec.scriptEdit && claude && rec.scriptEdit.trim() !== claude.trim()) learn.push({ ...base, original: claude, edited: rec.scriptEdit });
  }
  toScript.sort(byDay);
  toEdit.sort(byDay);
  toCarousel.sort(byDay);
  carouselFixes.sort(byDay);
  feedback.sort((a, b) => a.at - b.at);
  scriptFixes.sort(byDay);
  scriptFeedback.sort((a, b) => a.at - b.at);
  return { toScript, toEdit, fixes, learn, feedback, toCarousel, carouselFixes, rawPicks, scriptFixes, scriptFeedback };
}

/* ─── Worker routes ─── */

/**
 * Footage in his Drive Raw folder (drive.rawFolderId) whose name has the day: added to rawPicks,
 * so the laptop copies it in by its file id.
 * Only looks when a video from today on still needs footage. Drive not connected or down: none.
 */
async function rawInDrive(env, items, rawPicks, now) {
  const today = todayIST(now);
  const waiting = items.filter(({ rec, work }) => kindOf(rec) !== 'carousel' && !rec.approved && work.raw !== 'in' && String(rec.day) >= today);
  if (!waiting.length || !drive.isSetUp(env)) return;
  let files;
  try { files = await drive.listVideos(env, await drive.requireLogin(env)); } catch { return; }
  for (const { id, rec } of waiting) {
    const slug = rec.noteSlug || ownSlug(rec.title, id);
    for (const f of files || []) {
      if (!footageMatches(f.name, rec.day, slug) || rawPicks.some((p) => p.driveId === f.id)) continue;
      rawPicks.push({ id, day: rec.day, noteSlug: slug, title: rec.title, ...(rec.noteSlug ? {} : { ownIdea: true }), driveId: f.id, name: line(f.name, 200) });
    }
  }
}

async function queue(request, env, now) {
  const items = await loadAll(env, now);
  const { toScript, toEdit, fixes, learn, feedback, toCarousel, carouselFixes, rawPicks, scriptFixes, scriptFeedback } = queueOf(items);
  await rawInDrive(env, items, rawPicks, now);
  const dismissed = await readJSON(env, DISMISSED_KEY, []);
  const dismissedList = Array.isArray(dismissed) ? dismissed.map((k) => line(k, 200)) : [];
  const ideas = await readJSON(env, IDEAS_KEY, []);
  const shown = (Array.isArray(ideas) ? ideas : []).filter((i) => !dismissedList.includes(i?.key));
  return {
    now, time: DEFAULT_TIME, toScript, toEdit, fixes, learn, feedback, toCarousel, carouselFixes, rawPicks, scriptFixes, scriptFeedback,
    ideasWanted: Math.max(0, MAX_IDEAS - shown.length),
    dismissed: dismissedList,
  };
}

function cleanIdea(x) {
  const key = line(x?.key || x?.noteSlug, 200);
  const title = line(x?.title, 300);
  if (!key || !title) return null;
  return {
    key,
    noteSlug: line(x?.noteSlug || key, 200),
    title,
    why: line(x?.why, 500),
    flagged: !!x?.flagged,
    addedAt: Number(x?.addedAt) || 0,
  };
}

async function putIdeas(request, env) {
  const body = await readBody(request);
  if (!Array.isArray(body.ideas)) throw new HttpError(400, 'ideas must be a list.');
  const dismissed = new Set(await readJSON(env, DISMISSED_KEY, []));
  const seen = new Set();
  const kept = [];
  for (const raw of body.ideas) {
    if (kept.length >= MAX_IDEAS) break;
    const idea = cleanIdea(raw);
    if (!idea || dismissed.has(idea.key) || seen.has(idea.key)) continue;
    seen.add(idea.key);
    kept.push(idea);
  }
  await kv(env).put(IDEAS_KEY, JSON.stringify(kept));
  return { count: kept.length };
}

/** Refuses a write for a video that is approved (its cut is locked) or unknown. Returns the record. */
async function writable(request, env) {
  const body = await readBody(request);
  const id = String(body.id || '');
  const rec = await loadVideoOr404(env, id);
  if (rec.approved) throw new HttpError(409, 'This video is approved, so the worker can no longer change it.');
  return { body, id, rec };
}

async function putScript(request, env) {
  const { body, id } = await writable(request, env);
  const s = body.script && typeof body.script === 'object' ? body.script : {};
  const scriptText = text(s.text, MAX_SCRIPT);
  if (!scriptText) throw new HttpError(400, 'The script has no text.');
  const visuals = (Array.isArray(s.visuals) ? s.visuals : [])
    .slice(0, MAX_VISUALS)
    .map((v) => ({ claim: line(v?.claim, 500), source: line(v?.source, 500), kind: line(v?.kind, 40) }))
    .filter((v) => v.claim || v.source);
  const { problem, ...work } = await readWork(env, id); // a script arriving means it worked
  // Which of his script notes this answers; a script without it (a first script) keeps the old mark.
  const askAt = Math.max(Number(body.askAt) || 0, Number(work.script?.askAt) || 0);
  const script = { text: scriptText, visuals, ...(askAt > 0 ? { askAt } : {}) };
  await kv(env).put(`work:${id}`, JSON.stringify({ ...work, script }));
  return { ok: true, ready: scriptReady(script) };
}

async function markRaw(request, env) {
  const { id } = await writable(request, env);
  const work = await readWork(env, id);
  await kv(env).put(`work:${id}`, JSON.stringify({ ...work, raw: 'in' }));
  return { ok: true };
}

async function addDraft(request, env, now) {
  const { body, id, rec } = await writable(request, env);
  if (kindOf(rec) === 'carousel') throw new HttpError(409, 'This day is a carousel: send it to carousel, not draft.');
  const v = Number(body.v);
  if (!Number.isInteger(v) || v < 1) throw new HttpError(400, 'v must be a whole number from 1.');
  const driveId = String(body.driveId || '');
  if (!DRIVE_ID.test(driveId)) throw new HttpError(400, 'That Drive file id does not look right.');
  const work = await readWork(env, id);
  const expected = (latestDraft(work)?.v || 0) + 1;
  if (v !== expected) throw new HttpError(409, `The next cut is v${expected}.`);
  // Claude's post captions for this cut (his ask, 18 Dec 2026): the one Instagram/YouTube line and the
  // X/LinkedIn post. /admin starts from them until he writes his own; Approve uses them when he hasn't.
  const caption = line(body.caption, 3000);
  const xPost = text(body.xPost, 1000);
  const draft = { v, driveId, at: now, ...(caption && { caption }), ...(xPost && { xPost }) };
  const { problem, ...rest } = work; // a new cut clears any "could not make it" note
  await kv(env).put(`work:${id}`, JSON.stringify({ ...rest, drafts: [...work.drafts, draft] }));
  return { ok: true };
}

/** A new carousel version: { id, v, slides: [driveId], ig: [driveId] | null, pdf: driveId, caption }. */
async function addCarousel(request, env, now) {
  const { body, id, rec } = await writable(request, env);
  if (kindOf(rec) !== 'carousel') throw new HttpError(409, 'This day is a video, not a carousel.');
  const v = Number(body.v);
  if (!Number.isInteger(v) || v < 1) throw new HttpError(400, 'v must be a whole number from 1.');
  let draft;
  try { draft = readCarouselDraft(body, (x) => DRIVE_ID.test(x)); } catch (e) {
    if (e instanceof VideoError) throw new HttpError(400, e.message);
    throw e;
  }
  const work = await readWork(env, id);
  const expected = (latestDraft(work)?.v || 0) + 1;
  if (v !== expected) throw new HttpError(409, `The next version is v${expected}.`);
  const { problem, ...rest } = work;
  await kv(env).put(`work:${id}`, JSON.stringify({ ...rest, drafts: [...work.drafts, { v, ...draft, at: now }] }));
  return { ok: true };
}

/** The laptop could not make something: { id, text, final }. Shown on the day; final = it gave up. */
async function reportProblem(request, env, now) {
  const { body, id } = await writable(request, env);
  const reason = line(body.text, 300);
  if (!reason) throw new HttpError(400, 'Say what went wrong.');
  const work = await readWork(env, id);
  const problem = { text: reason, final: body.final === true, v: (latestDraft(work)?.v || 0), at: now };
  await kv(env).put(`work:${id}`, JSON.stringify({ ...work, problem }));
  return { ok: true };
}

async function heartbeat(request, env, now) {
  const seen = Number(await kv(env).get(SEEN_KEY)) || 0;
  if (now - seen > SEEN_GAP_MS) await kv(env).put(SEEN_KEY, String(now));
  return { ok: true };
}

async function wake(request, env) {
  return { at: Number(await kv(env).get(WAKE_KEY)) || 0 };
}

const ROUTES = {
  queue: { method: 'GET', run: queue },
  ideas: { method: 'PUT', run: putIdeas },
  script: { method: 'PUT', run: putScript },
  raw: { method: 'POST', run: markRaw },
  draft: { method: 'POST', run: addDraft },
  carousel: { method: 'POST', run: addCarousel },
  problem: { method: 'POST', run: reportProblem },
  heartbeat: { method: 'POST', run: heartbeat },
  wake: { method: 'GET', run: wake },
};

/** The worker routes. route is the path after /api/worker/ (e.g. 'queue'). */
export async function workerRequest(request, env, route, now = Date.now()) {
  const spec = Object.prototype.hasOwnProperty.call(ROUTES, route) ? ROUTES[route] : null;
  if (!spec) return json({ error: 'Not found.' }, 404);
  if (request.method !== spec.method) return json({ error: `${spec.method} only.` }, 405);
  if (!env.WORKER_SECRET || env.WORKER_SECRET.length < 24) return json({ error: 'WORKER_SECRET is not set (24 characters or more).' }, 503);
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ') || !(await sameSecret(auth.slice(7), env.WORKER_SECRET))) return json({ error: 'Not allowed.' }, 401);
  try {
    return json(await spec.run(request, env, now));
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error('worker route', route, e?.name || 'error');
    return json({ error: 'The worker request failed.' }, 500);
  }
}

/* ─── Tick hook: nudges by email ─── */

/**
 * Sends the owner one email per event. Each event has a nudge:<key> marker, written BEFORE the
 * send, so an event never repeats (even when the send fails). Events: scripts ready, a new cut
 * ready, a failed post, the laptop silent for 2 hours while work waits, and on Thursday from
 * 09:00 IST when next week (Mon–Sun) has no videos.
 */
export async function runNudges(env, now = Date.now()) {
  if (!env.EMAIL_TOKEN || !env.CF_ACCOUNT_ID || !env.NUDGE_FROM || !env.OWNER_EMAIL) return { sent: [] };
  const items = await loadAll(env, now);
  const { toScript, toEdit, fixes, toCarousel, carouselFixes, scriptFixes } = queueOf(items);
  const events = [];

  for (const { id, rec, work } of items) {
    const title = rec.title || rec.noteSlug || id;
    if (work.problem?.final && !rec.approved) {
      events.push({ key: `stuck:${id}:${work.problem.at}`, subject: `The laptop gave up: ${title}`, text: `It could not make ${rec.day}: ${line(work.problem.text, 300)}. Tap Not yet in /admin with another link or more of your angle, and it starts again.` });
    }
    if (kindOf(rec) === 'carousel') {
      const newest = latestDraft(work);
      if (newest && !rec.approved) events.push({ key: `draft:${id}:${newest.v}`, subject: `Carousel v${newest.v} ready: ${title}`, text: `Carousel v${newest.v} for ${rec.day} is ready. Swipe through it in /admin and approve or ask for changes.` });
      for (const [platform, st] of Object.entries(rec.posts || {})) {
        if (st?.state === 'failed') events.push({ key: `post:${id}:${platform}`, subject: `${platform} post failed: ${title}`, text: `${platform} failed for ${rec.day}: ${line(st.error, 300) || 'no reason was given'}. Retry it in /admin.` });
      }
      continue;
    }
    if (scriptReady({ text: rec.scriptEdit || work.script?.text, visuals: work.script?.visuals })) {
      events.push({ key: `script:${id}`, subject: `Script ready: ${title}`, text: `The script for ${rec.day} is ready. Look in /admin before you shoot.` });
    }
    const answered = Number(work.script?.askAt) || 0;
    if (answered && !pendingAsks({ scriptAsks: readRecord(rec).scriptAsks }, work).length && !latestDraft(work) && !rec.approved) {
      events.push({ key: `script:${id}:${answered}`, subject: `Script rewritten: ${title}`, text: `Claude rewrote the script for ${rec.day} with your note. Read it under Scripts in /admin.` });
    }
    const newest = latestDraft(work);
    if (newest && !rec.approved) {
      events.push({ key: `draft:${id}:${newest.v}`, subject: `Cut v${newest.v} ready: ${title}`, text: `Cut v${newest.v} of ${rec.day} is in Drive. Watch it in /admin and approve or ask for changes.` });
    }
    for (const [platform, st] of Object.entries(rec.posts || {})) {
      if (st?.state === 'failed') {
        events.push({ key: `post:${id}:${platform}`, subject: `${platform} post failed: ${title}`, text: `${platform} failed for ${rec.day}: ${line(st.error, 300) || 'no reason was given'}. Retry it in /admin.` });
      }
    }
  }

  const seen = Number(await kv(env).get(SEEN_KEY)) || 0;
  if (seen && now - seen > SILENT_MS && (toScript.length || toEdit.length || fixes.length || toCarousel.length || carouselFixes.length || scriptFixes.length)) {
    events.push({ key: `laptop:${seen}`, subject: 'The laptop worker has gone quiet', text: `Last seen ${ist(seen)} IST, and work is waiting for it.` });
  }

  const today = todayIST(now);
  const istNow = new Date(now + 5.5 * 3600e3);
  const minutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
  if (new Date(`${today}T00:00:00Z`).getUTCDay() === 4 && minutes >= 9 * 60) {
    const monday = addDays(today, 4);
    const week = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
    const index = await readIndex(env);
    const filled = Object.values(index).some((e) => week.includes(e?.day));
    if (!filled) {
      events.push({ key: `week:${monday}`, subject: `Next week has no videos (from ${monday})`, text: 'Nothing is filled for Monday to Sunday next week. Fill a day in /admin.' });
    }
  }

  const sent = [];
  for (const ev of events) {
    const marker = `nudge:${ev.key}`;
    if (await kv(env).get(marker)) continue;
    await kv(env).put(marker, '1', { expirationTtl: NUDGE_TTL_S });
    try {
      await sendMail(env, ev.subject, ev.text);
      sent.push(ev.key);
    } catch (e) {
      console.error('nudge mail failed', ev.key, e?.message || e);
    }
  }
  return { sent };
}

/**
 * The /admin "Send a test email" button: one email now, or a plain reason it cannot go.
 * Nudges only log a refusal (no one sees the log), so this is how the owner checks the setup.
 */
export async function sendTestMail(env) {
  const missing = ['CF_ACCOUNT_ID', 'EMAIL_TOKEN', 'NUDGE_FROM', 'OWNER_EMAIL'].filter((k) => !env[k]);
  if (missing.length) throw new HttpError(503, `Reminder emails need ${missing.join(', ')} in Cloudflare (Settings, Variables and Secrets), then a redeploy.`);
  try {
    await sendMail(env, 'Test: reminder emails work', 'This is the test from /admin. Reminders about scripts, cuts and failed posts will arrive like this.');
  } catch (e) {
    throw new HttpError(502, `${e.message}. Check that ${env.NUDGE_FROM.split('@')[1] || 'the domain'} is onboarded in Email Sending, your address is verified, and the token has Email Sending Edit.`);
  }
  return { to: env.OWNER_EMAIL };
}

/**
 * Sends one plain-text email to OWNER_EMAIL through the Cloudflare Email Sending REST API.
 * On the free Workers plan it only delivers to verified destination addresses, which the
 * owner's own address is. Throws on any refusal so the caller can log it.
 */
async function sendMail(env, subject, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/email/sending/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.EMAIL_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: env.OWNER_EMAIL, from: env.NUDGE_FROM, subject, text: body }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(`email refused (${res.status}): ${data?.errors?.[0]?.message || 'no reason given'}`);
  }
}

/* ─── Calendar feed (.ics) ─── */

const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const enc = new TextEncoder();

/** RFC 5545 line folding: at most 75 octets a line, continuation lines start with a space. */
function fold(line) {
  const out = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (bytes + b > 75) { out.push(cur); cur = ' '; bytes = 1; }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n');
}

function vevent(id, day, summary, now) {
  const start = slotAt(day);
  return [
    'BEGIN:VEVENT',
    `UID:${id}@kashishkapoor.com`,
    `DTSTAMP:${stamp(now)}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(start + 15 * 60 * 1000)}`,
    `SUMMARY:${esc(summary)}`,
    'END:VEVENT',
  ];
}

/** GET /api/worker/calendar.ics?k=<ICS_SECRET>. A wrong or missing key is a plain 404. */
export async function icsRequest(request, env, now = Date.now()) {
  if (request.method !== 'GET') return new Response('GET only.', { status: 405 });
  const key = new URL(request.url).searchParams.get('k') || '';
  if (!env.ICS_SECRET || !(await sameSecret(key, env.ICS_SECRET))) return new Response('Not found.', { status: 404 });
  const index = await readIndex(env);
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//kashishkapoor.com//content machine//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:kashishkapoor.com videos'];
  // Google Calendar re-fetches this feed every few hours: read only the recent window, like the queue.
  for (const id of recentIds(index, now, LIVE_DAYS)) {
    const rec = await loadVideo(env, id);
    if (!rec) continue;
    const day = index[id].day;
    if (!isDay(day)) continue;
    const work = await readWork(env, id);
    const word = dayWord(rec, work);
    const title = line(rec.title, 300);
    lines.push(...vevent(id, day, title ? `${word}: ${title}` : word, now));
  }
  lines.push('END:VCALENDAR');
  const body = lines.map(fold).join('\r\n') + '\r\n';
  return new Response(body, { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-store' } });
}
