// node --test: the video calendar's API and posting job, against fake storage and fake platforms.
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { videoRoute, runTick, tickRequest, fileRequest } from './video-api.mjs';
import { addDays, todayIST, slotAt, nextFreeDay, DEFAULT_TIME, PREP_MS, STUCK_MS } from './video-core.mjs';

/* ─── Fakes ─── */
function fakeKV() {
  const m = new Map();
  return { m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}
async function bytesOf(body) {
  if (body == null) return new Uint8Array();
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return new Uint8Array(await new Response(body).arrayBuffer());
}
// Google Drive, as far as the site sees it: the files the laptop uploads as drafts. The site only reads.
function fakeDrive() {
  return { files: new Map(), n: 0, raw: [] };
}
async function driveFetch(d, u, method, init) {
  const res = (x, st = 200, h = {}) => new Response(JSON.stringify(x), { status: st, headers: { 'Content-Type': 'application/json', ...h } });
  const auth = (init.headers || {}).Authorization;
  if (auth !== 'Bearer dt') return res({ error: { message: 'bad token' } }, 401);
  if (method !== 'GET') return res({ error: { message: 'read-only: the site must not change Drive' } }, 403);
  const meta = (id, f) => ({ id, name: f.name, size: String(f.size ?? f.data.length), mimeType: f.type, trashed: !!f.trashed, parents: [], modifiedTime: new Date(f.modified).toISOString() });
  if (u.pathname === '/drive/v3/files') {
    // A search for the files in his Raw folder (its id is in KV drive:rawFolder).
    const q = u.searchParams.get('q') || '';
    if (/^'RawFolder0001' in parents/.test(q)) return res({ files: (d.raw || []).map((f) => ({ mimeType: 'video/mp4', size: '5000000', createdTime: new Date().toISOString(), ...f })) });
    return res({ files: [] });
  }
  const m = /^\/drive\/v3\/files\/([\w-]+)$/.exec(u.pathname);
  if (!m) return null;
  const f = d.files.get(m[1]);
  if (!f) return res({ error: { message: 'File not found' } }, 404);
  if (u.searchParams.get('alt') !== 'media') return res(meta(m[1], f));
  const r = /bytes=(\d+)-(\d+)/.exec((init.headers || {}).Range || '');
  if (!r) return new Response(f.data, { status: 200 });
  return new Response(f.data.slice(Number(r[1]), Number(r[2]) + 1), { status: 206 });
}

const SECRET = 's'.repeat(40);
const FAR = Date.now() + 50 * 86400e3;
const ORIGIN = 'https://kashish-kapoor.pages.dev';
const TITLE = 'Why Foxconn builds AI servers';
const CAPTION = 'Foxconn now builds a fifth of the AI servers. Here is how.';
const DAY = addDays(todayIST(), 3);
const DAY2 = addDays(todayIST(), 5);
const SLOT = slotAt(DAY, DEFAULT_TIME);
const VIDEO = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
let env;
let calls;
let platform;
let drive;

function resetEnv() {
  env = {
    ADMIN_KV: fakeKV(), VIDEO_SECRET: SECRET,
    YOUTUBE_CLIENT_ID: 'y', YOUTUBE_CLIENT_SECRET: 'y', INSTAGRAM_APP_ID: 'i', INSTAGRAM_APP_SECRET: 'i', INSTAGRAM_CONFIG_ID: 'cfg',
    LINKEDIN_CLIENT_ID: 'l', LINKEDIN_CLIENT_SECRET: 'l', X_CLIENT_ID: 'x', X_CLIENT_SECRET: 'x',
  };
  const kv = env.ADMIN_KV.m;
  kv.set('youtube:login', JSON.stringify({ refresh: 'r', token: 'yt', expiresAt: FAR, handle: '@me' }));
  kv.set('instagram:login', JSON.stringify({ token: 'ig', id: '1789', username: 'me', expiresAt: 0, renewedAt: Date.now() }));
  kv.set('linkedin:login', JSON.stringify({ token: 'li', person: 'urn:li:person:1', expiresAt: FAR, name: 'Me' }));
  kv.set('drive:rawFolder', 'RawFolder0001');
  kv.set('drive:login', JSON.stringify({ refresh: 'dr', token: 'dt', expiresAt: FAR, email: 'me@example.com' }));
  kv.set('x:login', JSON.stringify({ token: 'xt', refresh: 'xr', expiresAt: FAR, username: 'me' }));
}

// The platforms, as far as the job sees them. platform.* changes what they answer.
async function fakeFetch(url, init = {}) {
  const u = new URL(url);
  const method = init.method || 'GET';
  const res = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', ...h } });
  const line = `${method} ${u.host}${u.pathname}`;
  calls.push(line);
  if (init.body && typeof init.body === 'object' && !(init.body instanceof FormData) && typeof init.body.getReader === 'function') platform.streamed.push(line, (await bytesOf(init.body)).length);
  if (platform.down?.test(line)) return res({ error: { message: 'busy' } }, 503);
  if (/^\/(upload\/)?drive\//.test(u.pathname)) { const r = await driveFetch(drive, u, method, init); if (r) return r; }
  // YouTube
  if (line === 'POST www.googleapis.com/upload/youtube/v3/videos') { platform.ytMeta = JSON.parse(init.body); return new Response('', { headers: { Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=1' } }); }
  if (line === 'PUT www.googleapis.com/upload/youtube/v3/videos') return res({ id: 'yt123' });
  if (line === 'GET www.googleapis.com/youtube/v3/videos') return res({ items: platform.ytGone ? [] : [{ status: { privacyStatus: platform.ytPublic ? 'public' : 'private' } }] });
  if (line === 'PUT www.googleapis.com/youtube/v3/videos') { platform.ytUnscheduled = JSON.parse(init.body); return res({}); }
  // Instagram
  if (line === 'POST graph.facebook.com/v23.0/1789/media') { platform.igBody = JSON.parse(init.body); (platform.igBodies ||= []).push(platform.igBody); return res({ id: 'cont1' }); }
  if (line === 'GET graph.facebook.com/v23.0/cont1') return res({ status_code: platform.igReady ? 'FINISHED' : 'IN_PROGRESS' });
  if (line === 'POST graph.facebook.com/v23.0/1789/media_publish') return res({ id: 'media9' });
  if (line === 'GET graph.facebook.com/v23.0/media9') return res({ permalink: 'https://www.instagram.com/reel/abc/' });
  // LinkedIn
  if (line === 'POST api.linkedin.com/rest/videos') {
    if (u.searchParams.get('action') === 'initializeUpload') return res({ value: { video: 'urn:li:video:7', uploadToken: 't', uploadInstructions: [{ uploadUrl: 'https://upload.linkedin.example/p1', firstByte: 0, lastByte: 5 }, { uploadUrl: 'https://upload.linkedin.example/p2', firstByte: 6, lastByte: 9 }] } });
    return res({});
  }
  if (u.host === 'upload.linkedin.example') return new Response('', { headers: { etag: `e-${u.pathname}` } });
  if (line.startsWith('GET api.linkedin.com/rest/videos/')) return res({ status: platform.liReady ? 'AVAILABLE' : 'PROCESSING' });
  if (line === 'POST api.linkedin.com/rest/posts') { platform.liPost = JSON.parse(init.body); return new Response('', { status: 201, headers: { 'x-restli-id': 'urn:li:share:55' } }); }
  // X
  if (line === 'POST api.x.com/2/media/upload/initialize') return res({ data: { id: 'm1' } });
  if (line.startsWith('POST api.x.com/2/media/upload/m1/')) return res({ data: {} });
  if (line === 'GET api.x.com/2/media/upload') return res({ data: { processing_info: { state: platform.xReady ? 'succeeded' : 'in_progress' } } });
  if (line === 'POST api.x.com/2/tweets') { platform.xPost = JSON.parse(init.body); return res({ data: { id: '999' } }); }
  // Meta's Unified login
  if (line === 'GET graph.facebook.com/v23.0/oauth/access_token') {
    platform.igExchange = Object.fromEntries(u.searchParams);
    return platform.igRefuse ? res({ error: { message: 'Invalid code' } }, 400) : res({ access_token: 'suat', token_type: 'bearer' });
  }
  if (line === 'GET graph.facebook.com/v23.0/debug_token') {
    return res({ data: { is_valid: true, expires_at: 0, scopes: platform.igScopes || ['instagram_basic', 'instagram_content_publish'],
      granular_scopes: platform.igGranular || [{ scope: 'instagram_content_publish', target_ids: platform.igTargets || ['1789'] }] } });
  }
  if (line === 'GET graph.facebook.com/v23.0/55') return res({ id: '55', instagram_business_account: { id: '1789' } });
  if (line === 'GET graph.facebook.com/v23.0/me/assigned_instagram_accounts') return res({ data: platform.igAssigned || [] });
  if (line === 'GET graph.facebook.com/v23.0/me/accounts') return res({ data: platform.igPages || [] });
  if (line === 'GET graph.facebook.com/v23.0/1789') return res({ id: '1789', username: 'kk' });
  return res({ error: `unexpected ${line}` }, 500);
}

beforeEach(() => {
  resetEnv();
  calls = [];
  platform = { streamed: [] };
  drive = fakeDrive();
  mock.method(globalThis, 'fetch', fakeFetch);
  mock.method(console, 'error', () => {});
});
afterEach(() => mock.restoreAll());

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json' } });
const readJson = async (r) => r.json();
const page = (t, x, s = 200) => new Response(`${t}: ${x}`, { status: s });
const escHtml = (s) => String(s);
async function api(method, route, body, headers = {}) {
  const [path, qs = ''] = route.split('?');
  const req = new Request(`${ORIGIN}/admin/api/${route}`, {
    method,
    headers: { Origin: ORIGIN, ...(typeof body === 'string' || body instanceof Uint8Array ? {} : body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : body instanceof Uint8Array || typeof body === 'string' ? body : JSON.stringify(body),
  });
  try {
    const r = await videoRoute(`${method} ${path}`, req, env, new URLSearchParams(qs), { json, readJson, page, escHtml });
    return { status: r.status, body: (r.headers.get('Content-Type') || '').includes('json') ? await r.json() : await r.text(), headers: r.headers };
  } catch (e) {
    return { status: e.status || 500, body: { error: e.message } };
  }
}

/* ─── Helpers: records, Drive drafts, the usual steps ─── */
const raw = (id) => JSON.parse(env.ADMIN_KV.m.get(`video:${id}`));
const putRaw = (id, rec) => env.ADMIN_KV.m.set(`video:${id}`, JSON.stringify(rec));
const index = () => JSON.parse(env.ADMIN_KV.m.get('video:index'));
const workOf = (id) => JSON.parse(env.ADMIN_KV.m.get(`work:${id}`));
const driveFiles = () => [...drive.files.values()];
// (driveFiles() counts what is in the fake Drive, drafts only.)
/** A cut the laptop made: a file in Drive, named after the video. Returns its Drive id. */
function addDraft(name = 'cut.mp4', data = VIDEO, { trashed = false } = {}) {
  const id = `1File${String(++drive.n).padStart(10, '0')}`;
  drive.files.set(id, { name, type: 'video/mp4', data, trashed, modified: Date.now() });
  return id;
}
/** The laptop's side: the work record, put straight into the fake KV. */
function setWork(id, drafts = [], extra = {}) {
  env.ADMIN_KV.m.set(`work:${id}`, JSON.stringify({ script: { text: 'Hook. Point. Takeaway.', visuals: [] }, raw: 'in', drafts, ...extra }));
}
/** Puts an idea on a day (POST video/fill) and returns its id. */
async function filled(day = DAY, title = TITLE, noteSlug = 'foxconn') {
  const r = await api('POST', 'video/fill', { day, noteSlug, title });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.video.id;
}
/** A filled video with its caption and `drafts` cuts from the laptop: ready to approve. */
async function readyVideo({ day = DAY, drafts = 1, caption = CAPTION } = {}) {
  const id = await filled(day);
  if (caption) {
    const c = await api('POST', 'video/caption', { id, caption });
    assert.equal(c.status, 200, JSON.stringify(c.body));
  }
  const list = [];
  for (let v = 1; v <= drafts; v++) list.push({ v, driveId: addDraft(`${id}-v${v}.mp4`), at: Date.now() });
  setWork(id, list);
  return id;
}
/** A video approved on its newest cut (v1 unless said), out at its 11:00 slot. */
async function approvedVideo(opts = {}) {
  const id = await readyVideo(opts);
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return id;
}
/** Runs the job until nothing more is due; returns what it did, as platform:step:state. */
async function runUntilQuiet(now) {
  const did = [];
  for (let n = 0; n < 20; n++) {
    const r = await runTick(env, { now });
    if (r.did) did.push(`${r.did.platform}:${r.did.step}:${r.did.state}`);
    if (!r.more) break;
  }
  return did;
}

/* ─── The calendar and the ideas ─── */
test('the calendar lists videos by day with their word, the ideas still to pick, and when the laptop was last seen', async () => {
  env.ADMIN_KV.m.set('ideas', JSON.stringify([
    { key: 'k-foxconn', noteSlug: 'foxconn', title: 'Foxconn', why: '', flagged: false, addedAt: 1 },
    { key: 'k-tcs', noteSlug: 'tcs', title: 'TCS', why: '', flagged: false, addedAt: 2 },
    { key: 'k-gone', noteSlug: 'gone', title: 'Gone', why: '', flagged: false, addedAt: 3 },
    { key: 'k-tata', noteSlug: 'tata', title: 'Tata', why: '', flagged: true, addedAt: 4 },
  ]));
  env.ADMIN_KV.m.set('ideas:dismissed', JSON.stringify(['k-gone']));
  env.ADMIN_KV.m.set('laptop:seen', '1700000000000');
  const later = await filled(DAY2, 'TCS later', 'tcs');
  const sooner = await filled(DAY, TITLE, 'foxconn');
  setWork(sooner, [], { raw: 'none' }); // script ready, no footage yet: 'shoot'
  const r = await api('GET', 'video/calendar');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.time, '11:00');
  assert.equal(r.body.today, todayIST());
  assert.deepEqual(r.body.videos.map((v) => v.day), [DAY, DAY2], 'sorted by day');
  assert.equal(r.body.videos[0].id, sooner);
  assert.equal(r.body.videos[0].word, 'shoot');
  assert.equal(r.body.videos[1].id, later);
  assert.equal(r.body.videos[1].word, 'script', 'no script yet');
  assert.deepEqual(r.body.ideas.map((i) => i.key), ['k-tata'], 'used notes and dismissed ideas are not offered');
  assert.equal(r.body.laptopSeen, 1700000000000);
});

test('the calendar offers at most ten ideas, and none for a note already on a day', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, noteSlug: `n${i}`, title: `Idea ${i}`, why: '', flagged: false, addedAt: i }));
  env.ADMIN_KV.m.set('ideas', JSON.stringify(many));
  await filled(DAY, TITLE, 'n0');
  const r = await api('GET', 'video/calendar');
  assert.equal(r.body.ideas.length, 10);
  assert.ok(!r.body.ideas.some((i) => i.key === 'k0'));
  assert.equal(r.body.laptopSeen, 0, 'no laptop yet');
});

test('ideas: dismiss hides one, undo brings it back in its place', async () => {
  env.ADMIN_KV.m.set('ideas', JSON.stringify([
    { key: 'a', noteSlug: 'a', title: 'A' }, { key: 'b', noteSlug: 'b', title: 'B' }, { key: 'c', noteSlug: 'c', title: 'C' },
  ]));
  let r = await api('POST', 'ideas/dismiss', { key: 'b' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.ideas.map((i) => i.key), ['a', 'c']);
  r = await api('POST', 'ideas/undo', { key: 'b' });
  assert.deepEqual(r.body.ideas.map((i) => i.key), ['a', 'b', 'c']);
  assert.equal((await api('POST', 'ideas/dismiss', { key: '  ' })).status, 400);
});

/* ─── Filling a day ─── */
test('fill puts an idea on a free day, with a record and a place in the index', async () => {
  const r = await api('POST', 'video/fill', { day: DAY, noteSlug: 'foxconn', title: TITLE });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.video.day, DAY);
  assert.equal(r.body.video.title, TITLE);
  assert.equal(r.body.video.approved, null);
  assert.equal(index()[r.body.video.id].day, DAY);
  assert.equal(raw(r.body.video.id).noteSlug, 'foxconn');
});

test('fill keeps his angle with a note, and takes an idea with no note when it has an angle', async () => {
  const angle = 'https://example.com/report\nThe story is margins, not volumes.';
  const withNote = await api('POST', 'video/fill', { day: DAY, noteSlug: 'foxconn', title: TITLE, brief: `  ${angle}  ` });
  assert.equal(withNote.status, 200, JSON.stringify(withNote.body));
  assert.equal(raw(withNote.body.video.id).brief, angle);
  assert.equal(withNote.body.video.brief, angle);
  const own = await api('POST', 'video/fill', { day: DAY2, noteSlug: '', title: 'Why exporters love this', brief: angle });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(raw(own.body.video.id).noteSlug, '');
  assert.equal(raw(own.body.video.id).brief, angle);
});

test('fill refuses an idea with no note and no angle, and caps a long angle', async () => {
  const bare = await api('POST', 'video/fill', { day: DAY, noteSlug: '', title: 'Just a title', brief: '   ' });
  assert.equal(bare.status, 400);
  assert.match(bare.body.error, /write your angle/);
  const long = await api('POST', 'video/fill', { day: DAY, noteSlug: '', title: 'Long', brief: 'y'.repeat(9000) });
  assert.equal(long.status, 200);
  assert.equal(raw(long.body.video.id).brief.length, 6000);
});

test('fill refuses a taken day, a past day, a day that is not a day, and a missing title', async () => {
  await filled(DAY);
  assert.match((await api('POST', 'video/fill', { day: DAY, noteSlug: 'tcs', title: 'TCS' })).body.error, /already has a video/);
  const past = addDays(todayIST(), -1);
  assert.equal((await api('POST', 'video/fill', { day: past, noteSlug: 'tcs', title: 'TCS' })).status, 409);
  assert.equal((await api('POST', 'video/fill', { day: '2026-13-40', noteSlug: 'tcs', title: 'TCS' })).status, 409);
  const noTitle = await api('POST', 'video/fill', { day: DAY2, noteSlug: 'tcs', title: '  ' });
  assert.equal(noTitle.status, 400);
  assert.match(noTitle.body.error, /needs a title/);
});

/* ─── Approving ─── */
test('approve stores the exact cut, the 11:00 IST slot, the captions and the file', async () => {
  const id = await readyVideo({ drafts: 2 });
  const d2 = workOf(id).drafts[1].driveId;
  const r = await api('POST', 'video/approve', { id, v: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.video.word, 'ready');
  const v = raw(id);
  assert.equal(v.approved.v, 2);
  assert.equal(v.approved.driveId, d2);
  assert.ok(Math.abs(v.approved.at - Date.now()) < 60e3, 'approved now');
  assert.equal(v.day, DAY);
  assert.equal(v.at, SLOT, '11:00 India time on its day');
  assert.equal(index()[id].at, SLOT);
  assert.equal(v.file.drive, d2);
  assert.equal(v.file.name, `${id}-v2.mp4`);
  assert.equal(v.file.type, 'video/mp4');
  assert.equal(v.captions.youtubeTitle, TITLE, 'the title is the YouTube title');
  assert.equal(v.captions.instagram, CAPTION);
  assert.ok(v.captions.x.length <= 280);
  assert.deepEqual(Object.keys(v.posts), ['YouTube', 'Instagram', 'LinkedIn', 'X', 'Instagram trial'], 'a video also goes to Instagram as a trial Reel');
  assert.deepEqual(Object.values(v.posts).map((p) => p.state), ['waiting', 'waiting', 'waiting', 'waiting', 'waiting']);
});

test('approve refuses an older cut once a newer one is there', async () => {
  const id = await readyVideo({ drafts: 2 });
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /newer cut \(v2\)/);
  assert.equal(raw(id).approved, null);
});

test('approve refuses a cut that is not there, and a video already approved', async () => {
  const id = await readyVideo({ drafts: 1 });
  assert.match((await api('POST', 'video/approve', { id, v: 9 })).body.error, /not there any more/);
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  const again = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /Already approved/);
});

test('approve refuses with no caption', async () => {
  const id = await readyVideo({ caption: '' });
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Write the caption first/);
  assert.equal(raw(id).approved, null);
});

test('approve refuses when a platform is not connected', async () => {
  const id = await readyVideo();
  env.ADMIN_KV.m.delete('instagram:login');
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /Connect Instagram first/);
  assert.equal(raw(id).approved, null);
});

test('approve refuses a cut that was deleted from Drive', async () => {
  const id = await readyVideo();
  drive.files.get(workOf(id).drafts[0].driveId).trashed = true;
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /deleted from Google Drive/);
});

test('a late approve slides to the next free day, not a day that has passed', async () => {
  const id = await readyVideo({ day: DAY });
  const yesterday = addDays(todayIST(), -1);
  putRaw(id, { ...raw(id), day: yesterday });
  env.ADMIN_KV.m.set('video:index', JSON.stringify({ ...index(), [id]: { day: yesterday, at: 0 } }));
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const expected = nextFreeDay(yesterday, new Set(), Date.now());
  assert.equal(r.body.video.day, expected);
  assert.notEqual(r.body.video.day, yesterday);
  assert.equal(raw(id).at, slotAt(expected, DEFAULT_TIME));
});

/* ─── Taking back, notes, captions, scripts, clearing, retry ─── */
test('takeback before anything goes out: a YouTube upload is taken back to private, and the day is free to approve again', async () => {
  const id = await approvedVideo();
  await runTick(env, { now: SLOT - 5 * 3600e3 });
  assert.equal(raw(id).posts.YouTube.state, 'staged');
  const r = await api('POST', 'video/takeback', { id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.note, /private video/);
  assert.equal(platform.ytUnscheduled.id, 'yt123');
  assert.equal(platform.ytUnscheduled.status.privacyStatus, 'private');
  const v = raw(id);
  assert.equal(v.approved, null);
  assert.equal(v.at, 0);
  assert.deepEqual(v.posts, {});
  assert.equal(v.file, null);
  assert.equal(r.body.video.word, 'approve', 'the cut is still there to approve again');
  assert.deepEqual(await runUntilQuiet(SLOT + 3600e3), [], 'nothing goes out after the takeback');
});

test('a cut too big to post is refused at Approve, before anything is scheduled', async () => {
  const id = await readyVideo();
  const work = JSON.parse(await env.ADMIN_KV.get(`work:${id}`));
  drive.files.get(work.drafts[0].driveId).size = 117_000_000;
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /117 MB, too big to post/);
  assert.equal(raw(id).approved, null);
});

test('a failed upload can be taken back, moved to another day and approved again', async () => {
  const id = await approvedVideo();
  const rec = raw(id);
  rec.posts.YouTube = { state: 'failed', error: 'YouTube error 413: Payload Too Large' };
  await env.ADMIN_KV.put(`video:${id}`, JSON.stringify(rec));
  assert.equal((await api('POST', 'video/move', { id, day: DAY2 })).status, 409, 'approved: take it back first');
  assert.equal((await api('POST', 'video/takeback', { id })).status, 200);
  const moved = await api('POST', 'video/move', { id, day: DAY2 });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(raw(id).day, DAY2);
  assert.equal(index()[id].day, DAY2);
  const again = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(raw(id).day, DAY2);
});

test('move refuses a taken day, a past day and a day that is not a day', async () => {
  const id = await filled(DAY);
  await filled(DAY2, 'Other', 'tcs');
  assert.match((await api('POST', 'video/move', { id, day: DAY2 })).body.error, /already has a video/);
  assert.equal((await api('POST', 'video/move', { id, day: addDays(todayIST(), -1) })).status, 409);
  assert.equal((await api('POST', 'video/move', { id, day: 'tomorrow' })).status, 409);
  assert.equal(raw(id).day, DAY);
});

test('swap: two days trade places, records and index together', async () => {
  const a = await readyVideo();
  const b = await filled(DAY2, 'Other', 'tcs');
  const before = Object.keys(index()).length;
  const r = await api('POST', 'video/swap', { id: a, from: DAY, withId: b, day: DAY2 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.videos.map((v) => [v.id, v.day]), [[a, DAY2], [b, DAY]]);
  assert.deepEqual([raw(a).day, raw(b).day], [DAY2, DAY]);
  assert.deepEqual([index()[a].day, index()[b].day], [DAY2, DAY]);
  assert.equal(index()[b].noteSlug, 'tcs', 'each keeps its own note');
  assert.equal(Object.keys(index()).length, before);
  // It is approved for its new day.
  assert.equal((await api('POST', 'video/approve', { id: a, v: 1 })).status, 200);
  assert.equal(raw(a).at, slotAt(DAY2, DEFAULT_TIME));
});

test('swap refuses an approved post, itself, an unknown one and a passed day, and moves nothing', async () => {
  const a = await approvedVideo();
  const b = await filled(DAY2, 'Other', 'tcs');
  for (const [id, from, withId, day] of [[a, DAY, b, DAY2], [b, DAY2, a, DAY]]) {
    const r = await api('POST', 'video/swap', { id, from, withId, day });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /Take it back first/);
  }
  assert.equal((await api('POST', 'video/swap', { id: b, withId: b })).status, 400);
  assert.equal((await api('POST', 'video/swap', { id: b, withId: 'ffffffffffffffff' })).status, 404);
  assert.equal((await api('POST', 'video/swap', { id: b })).status, 400);
  await api('POST', 'video/takeback', { id: a });
  const past = addDays(todayIST(), -2);
  await env.ADMIN_KV.put(`video:${a}`, JSON.stringify({ ...raw(a), day: past }));
  const r = await api('POST', 'video/swap', { id: b, from: DAY2, withId: a, day: past });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /has passed/);
  assert.deepEqual([raw(a).day, raw(b).day, index()[b].day], [past, DAY2, DAY2]);
});

test('swap from an old screen (a post moved on another device) moves nothing', async () => {
  const a = await filled(DAY);
  const b = await filled(DAY2, 'Other', 'tcs');
  const DAY3 = addDays(DAY2, 1);
  assert.equal((await api('POST', 'video/move', { id: b, day: DAY3 })).status, 200);
  const r = await api('POST', 'video/swap', { id: a, from: DAY, withId: b, day: DAY2 });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /had changed/);
  assert.deepEqual([raw(a).day, raw(b).day], [DAY, DAY3]);
  // The same swap sent twice does not undo itself.
  const twice = { id: a, from: DAY, withId: b, day: DAY3 };
  assert.equal((await api('POST', 'video/swap', twice)).status, 200);
  assert.equal((await api('POST', 'video/swap', twice)).status, 409);
  assert.deepEqual([raw(a).day, raw(b).day], [DAY3, DAY]);
});

test('swap: if the second save fails, the first is put back', async () => {
  const a = await filled(DAY);
  const b = await filled(DAY2, 'Other', 'tcs');
  const put = env.ADMIN_KV.put;
  env.ADMIN_KV.put = function (key, ...rest) { if (key === `video:${b}`) throw new Error('KV is down'); return put.call(this, key, ...rest); };
  let status = 500;
  try { status = (await api('POST', 'video/swap', { id: a, from: DAY, withId: b, day: DAY2 })).status; } catch { /* the route may throw through */ }
  env.ADMIN_KV.put = put;
  assert.ok(status >= 500);
  assert.deepEqual([raw(a).day, raw(b).day, index()[a].day], [DAY, DAY2, DAY]);
});

test('takeback is refused once a post has gone out', async () => {
  const id = await approvedVideo();
  platform.ytPublic = true;
  await runUntilQuiet(SLOT + 60e3);
  assert.equal(raw(id).posts.YouTube.state, 'posted');
  const r = await api('POST', 'video/takeback', { id });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /started going out/);
  assert.ok(raw(id).approved, 'still approved');
});

test('takeback refused for a video that is not approved', async () => {
  const id = await readyVideo();
  const r = await api('POST', 'video/takeback', { id });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /not approved/);
});

test('a fix note needs words, and the newest cut', async () => {
  const id = await readyVideo({ drafts: 2 });
  const blank = await api('POST', 'video/notyet', { id, v: 2, note: '   ' });
  assert.equal(blank.status, 400);
  assert.match(blank.body.error, /Say what to fix/);
  const older = await api('POST', 'video/notyet', { id, v: 1, note: 'Cut the intro' });
  assert.equal(older.status, 409);
  assert.match(older.body.error, /newer cut \(v2\)/);
  const ok = await api('POST', 'video/notyet', { id, v: 2, note: 'Cut the intro' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(raw(id).notYet.map((n) => [n.v, n.note]), [[2, 'Cut the intro']]);
  assert.equal(ok.body.video.word, 'editing', 'asked for a fix: back to editing');
});

test('a fix note needs a cut, and is refused once approved', async () => {
  const id = await readyVideo({ drafts: 0 });
  const none = await api('POST', 'video/notyet', { id, v: 1, note: 'Shorter' });
  assert.equal(none.status, 409);
  assert.match(none.body.error, /no cut yet/);
  const approved = await approvedVideo({ day: DAY2 });
  const r = await api('POST', 'video/notyet', { id: approved, v: 1, note: 'Shorter' });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /Take it back first/);
});

test('the caption can change until approved, then only after a takeback', async () => {
  const id = await approvedVideo();
  const refused = await api('POST', 'video/caption', { id, caption: 'New caption' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Take it back first/);
  assert.equal((await api('POST', 'video/takeback', { id })).status, 200);
  const ok = await api('POST', 'video/caption', { id, caption: 'New caption' });
  assert.equal(ok.status, 200);
  assert.equal(raw(id).caption, 'New caption');
});

test('the script can be edited until a cut exists, and not after', async () => {
  const id = await filled();
  const ok = await api('POST', 'video/script', { id, text: 'Edited hook.' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(raw(id).scriptEdit, 'Edited hook.');
  const shown = await api('GET', `video?id=${id}`);
  assert.equal(shown.body.work.script.text, 'Edited hook.');
  setWork(id, [{ v: 1, driveId: addDraft(), at: Date.now() }]);
  const late = await api('POST', 'video/script', { id, text: 'Too late' });
  assert.equal(late.status, 409);
  assert.match(late.body.error, /can no longer change/);
  assert.equal(raw(id).scriptEdit, 'Edited hook.');
});

test('a script note: Claude rewrites from the text in his box, his edit is folded in, edits wait meanwhile', async () => {
  const id = await filled();
  setWork(id, [], { script: { text: 'Claude hook.', visuals: [] }, raw: 'none' });
  await api('POST', 'video/script', { id, text: 'My edited hook.', final: true });
  const r = await api('POST', 'video/scriptnote', { id, note: 'Open on the number, not the history.', text: 'My edited hook, unsaved tweak.' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.video.word, 'script', 'the day says Claude is on the script');
  assert.equal(r.body.video.scriptAsk, 'Open on the number, not the history.');
  const rec = raw(id);
  assert.equal(rec.scriptEdit, '', 'his edit goes into the note, so the new script replaces it');
  assert.equal(rec.scriptFinal, false);
  assert.equal(rec.scriptAsks.length, 1);
  assert.equal(rec.scriptAsks[0].base, 'My edited hook, unsaved tweak.');
  assert.ok(env.ADMIN_KV.m.get('laptop:wake'), 'the laptop is woken');
  const list = (await api('GET', 'video/scripts')).body.scripts;
  assert.equal(list[0].text, 'My edited hook, unsaved tweak.', 'the card shows what he asked about');
  assert.equal(list[0].rewriting, true);
  assert.deepEqual(list[0].asks.map((n) => [n.note, n.done]), [['Open on the number, not the history.', false]]);
  const edit = await api('POST', 'video/script', { id, text: 'Racing Claude' });
  assert.equal(edit.status, 409);
  assert.match(edit.body.error, /rewriting/);
  // A second note while Claude is busy keeps the first note's text as the base.
  await api('POST', 'video/scriptnote', { id, note: 'And shorter.', text: 'ignored' });
  assert.equal(raw(id).scriptAsks[1].base, 'My edited hook, unsaved tweak.');
  assert.ok(raw(id).scriptAsks[1].at > raw(id).scriptAsks[0].at);
});

test('a script note needs words and a script, and is refused for a carousel, a cut or an approval', async () => {
  const id = await filled();
  assert.equal((await api('POST', 'video/scriptnote', { id, note: '  ' })).status, 400);
  setWork(id, [{ v: 1, driveId: addDraft(), at: Date.now() }]);
  const late = await api('POST', 'video/scriptnote', { id, note: 'Change it' });
  assert.equal(late.status, 409);
  assert.match(late.body.error, /can no longer change/);
  const car = await api('POST', 'video/fill', { day: DAY2, noteSlug: '', title: 'A carousel', brief: 'my angle', kind: 'carousel' });
  const refused = await api('POST', 'video/scriptnote', { id: car.body.video.id, note: 'Change it' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /no script/);
});

test('clear empties a day, leaves the Drive file alone, and is refused once approved', async () => {
  const id = await readyVideo();
  assert.equal(driveFiles().length, 1);
  const r = await api('POST', 'video/clear', { id });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
  assert.equal(env.ADMIN_KV.m.get(`video:${id}`), undefined);
  assert.equal(env.ADMIN_KV.m.get(`work:${id}`), undefined);
  assert.equal(index()[id], undefined);
  assert.equal((await api('GET', `video?id=${id}`)).status, 404);
  assert.equal(driveFiles().length, 1, 'the draft stays in Drive');
  const approved = await approvedVideo({ day: DAY2 });
  const refused = await api('POST', 'video/clear', { id: approved });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Take it back first/);
  assert.ok(raw(approved).approved);
});

test('retry puts back in line only the platforms that failed', async () => {
  const id = await approvedVideo();
  const v = raw(id);
  v.posts = {
    YouTube: { state: 'failed', error: 'boom' },
    Instagram: { state: 'staged', stage: { container: 'c1', checked: 0 } },
    LinkedIn: { state: 'failed', error: 'bad', stage: { video: 'urn:li:video:7' } },
    X: { state: 'posted', url: 'https://x.com/me/status/9' },
  };
  putRaw(id, v);
  const before = { ...raw(id).posts };
  const r = await api('POST', 'video/retry', { id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const after = raw(id).posts;
  assert.equal(after.YouTube.state, 'waiting');
  assert.equal(after.LinkedIn.state, 'waiting');
  assert.deepEqual(after.Instagram, before.Instagram, 'a staged post is left alone');
  assert.deepEqual(after.X, before.X, 'a posted one is left alone');
});

test('retry keeps an uploaded YouTube video on the channel (no second upload), and refuses when nothing failed', async () => {
  const id = await approvedVideo();
  const v = raw(id);
  v.posts = { ...v.posts, YouTube: { state: 'failed', error: 'YouTube kept the video private after its publish time.', stage: { id: 'yt9' } } };
  putRaw(id, v);
  const r = await api('POST', 'video/retry', { id });
  assert.equal(r.status, 200);
  assert.equal(raw(id).posts.YouTube.state, 'staged');
  assert.equal(raw(id).posts.YouTube.stage.id, 'yt9');
  const again = await api('POST', 'video/retry', { id });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /Nothing failed/);
});

/* ─── Watching a cut, and the scripts list ─── */
test('a cut plays with byte ranges; an unknown cut is not found', async () => {
  const id = await readyVideo();
  const r = await api('GET', `video/file?id=${id}&v=1`, undefined, { Range: 'bytes=2-4' });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('Content-Range'), 'bytes 2-4/10');
  assert.equal((await api('GET', `video/file?id=${id}&v=9`)).status, 404);
});

test('the scripts list holds only ready scripts that are not approved, with the laptop draft flags', async () => {
  const ready = await filled(DAY, 'Plain script', 'plain');
  setWork(ready, [], { script: { text: 'A hook with no numbers.', visuals: [] }, raw: 'none' });
  const unsourced = await filled(DAY2, 'Numbers unsourced', 'nums');
  setWork(unsourced, [], { script: { text: 'Sales grew 40%.', visuals: [{ claim: '40%', source: '', kind: 'chart' }] }, raw: 'none' });
  const approvedOne = await readyVideo({ day: addDays(todayIST(), 4) });
  await api('POST', 'video/approve', { id: approvedOne, v: 1 });
  await filled(addDays(todayIST(), 6), 'No script', 'empty');
  let r = await api('GET', 'video/scripts');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.scripts.map((s) => s.id), [ready]);
  assert.deepEqual(r.body.scripts[0], { id: ready, day: DAY, title: 'Plain script', text: 'A hook with no numbers.', edited: false, final: false, hasDraft: false, asks: [], rewriting: false });
  const edit = await api('POST', 'video/script', { id: ready, text: 'My hook.' });
  assert.equal(edit.status, 200);
  r = await api('GET', 'video/scripts');
  assert.equal(r.body.scripts[0].text, 'My hook.');
  assert.equal(r.body.scripts[0].edited, true);
  assert.equal(r.body.scripts[0].final, false);
  await api('POST', 'video/script', { id: ready, text: 'My final hook.', final: true });
  r = await api('GET', 'video/scripts');
  assert.equal(r.body.scripts[0].final, true, 'Save as final marks it');
  await api('POST', 'video/script', { id: ready, text: 'Changed my mind.' });
  r = await api('GET', 'video/scripts');
  assert.equal(r.body.scripts[0].final, false, 'a plain Save after that is a work in progress again');
});

/* ─── The job ─── */
test('the job: everything goes out at its time, and the video is marked posted', async () => {
  const id = await approvedVideo();
  const at = SLOT;
  // Before the upload window: only YouTube uploads, private with the publish time.
  let did = await runUntilQuiet(at - PREP_MS - 3600e3);
  assert.deepEqual(did, ['YouTube:start:staged']);
  assert.equal(platform.ytMeta.status.privacyStatus, 'private');
  assert.equal(platform.ytMeta.status.publishAt, new Date(at).toISOString());
  assert.deepEqual(platform.streamed.slice(0, 2), ['PUT www.googleapis.com/upload/youtube/v3/videos', 10]);
  // PREP_MS (16 h) before: the others upload; nothing is public yet.
  const prep = at - PREP_MS + 60e3;
  did = await runUntilQuiet(prep);
  assert.deepEqual(did, ['Instagram:start:staged', 'LinkedIn:start:staged', 'X:start:staged', 'Instagram trial:start:staged']);
  const [normal, trial] = platform.igBodies;
  assert.match(normal.video_url, /^https:\/\/kashish-kapoor\.pages\.dev\/api\/video-file\?k=1File/);
  assert.equal(normal.caption, CAPTION);
  assert.equal(normal.trial_params, undefined, 'the first Reel is a normal one, for his followers');
  assert.equal(normal.share_to_feed, true);
  assert.equal(trial.media_type, 'REELS');
  assert.equal(trial.caption, CAPTION, 'the trial Reel has the same caption');
  assert.match(trial.video_url, /api\/video-file\?k=1File/, 'and the same video');
  assert.deepEqual(trial.trial_params, { graduation_strategy: 'MANUAL' }, 'the trial never graduates by itself, so followers never get it twice');
  assert.equal(platform.igBodies.length, 2);
  // The signed link Instagram got really serves the file (and only until it runs out).
  const link = new URL(platform.igBody.video_url);
  const served = await fileRequest(new Request(link), env);
  assert.equal(served.status, 200);
  assert.equal((await bytesOf(served.body)).length, 10);
  // Processing finishes, but nothing posts before the slot.
  Object.assign(platform, { igReady: true, liReady: true, xReady: true });
  did = await runUntilQuiet(prep + 60e3);
  assert.deepEqual(did, ['Instagram:check:staged', 'LinkedIn:check:staged', 'X:check:staged', 'Instagram trial:check:staged']);
  assert.ok(!calls.some((c) => /media_publish|rest\/posts|2\/tweets/.test(c)));
  // At the slot: each posts once.
  platform.ytPublic = true;
  did = await runUntilQuiet(at + 60e3);
  assert.deepEqual(did.sort(), ['Instagram:check:posted', 'Instagram trial:check:posted', 'LinkedIn:check:posted', 'X:check:posted', 'YouTube:check:posted'].sort());
  assert.equal(calls.filter((c) => c === 'POST graph.facebook.com/v23.0/1789/media_publish').length, 2, 'two Instagram posts: the normal Reel and the trial');
  assert.equal(platform.xPost.text, 'Foxconn now builds a fifth of the AI servers. Here is how.');
  assert.deepEqual(platform.xPost.media, { media_ids: ['m1'] });
  assert.equal(platform.liPost.content.media.id, 'urn:li:video:7');
  const v = raw(id);
  assert.equal(v.posts.Instagram.url, 'https://www.instagram.com/reel/abc/');
  assert.equal(v.posts['Instagram trial'].state, 'posted');
  assert.equal(v.posts.YouTube.url, 'https://www.youtube.com/shorts/yt123');
  assert.match(v.posts.X.url, /x\.com\/me\/status\/999/);
  assert.equal((await api('GET', `video?id=${id}`)).body.word, 'posted');
  // Nothing more to do, and nothing posts twice.
  assert.deepEqual(await runUntilQuiet(at + 3600e3), []);
  assert.equal(calls.filter((c) => c === 'POST api.x.com/2/tweets').length, 1);
  assert.equal(calls.filter((c) => c === 'POST graph.facebook.com/v23.0/1789/media_publish').length, 2);
  // Takeback after it went out is refused.
  assert.match((await api('POST', 'video/takeback', { id })).body.error, /started going out/);
});

test('captions: Instagram and YouTube get the one line; X and LinkedIn get the same post', async () => {
  const id = await readyVideo();
  const POST = 'Foxconn builds a fifth of the world\'s AI servers now.\n\nIt used to be the iPhone company.';
  let r = await api('POST', 'video/caption', { id, xpost: POST });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.video.xPost, POST);
  assert.equal(r.body.video.caption, CAPTION, 'saving the post leaves the caption alone');
  // Over LinkedIn's 3,000 is kept (nothing lost), and Approve says so. (X takes long posts with X Premium.)
  assert.equal((await api('POST', 'video/caption', { id, xpost: 'y'.repeat(3100) })).status, 200);
  r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /LinkedIn caption is over 3000/);
  assert.doesNotMatch(r.body.error, /X caption/);
  assert.equal((await api('POST', 'video/caption', { id, xpost: POST })).status, 200);
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  Object.assign(platform, { igReady: true, liReady: true, xReady: true, ytPublic: true });
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  assert.equal(platform.xPost.text, POST);
  assert.equal(platform.liPost.commentary, POST);
  assert.equal(platform.igBody.caption, CAPTION);
  assert.equal(platform.ytMeta.snippet.description, CAPTION);
});

test('captions: with no X post of his own, X and LinkedIn both get the caption cut to fit', async () => {
  const id = await approvedVideo();
  const c = raw(id).captions;
  assert.equal(c.x, CAPTION);
  assert.equal(c.linkedin, c.x);
});

test('the job: YouTube kept private after its time is reported, and Retry does not upload twice', async () => {
  const id = await approvedVideo();
  await runTick(env, { now: SLOT - 5 * 3600e3 });
  await runUntilQuiet(SLOT + 40 * 60e3);
  const yt = raw(id).posts.YouTube;
  assert.equal(yt.state, 'failed');
  assert.match(yt.error, /private/);
  assert.equal((await api('GET', `video?id=${id}`)).body.word, 'retry');
  await api('POST', 'video/retry', { id });
  assert.equal(raw(id).posts.YouTube.state, 'staged');
  platform.ytPublic = true;
  await runUntilQuiet(SLOT + 50 * 60e3);
  assert.equal(raw(id).posts.YouTube.state, 'posted');
  assert.equal(calls.filter((c) => c === 'PUT www.googleapis.com/upload/youtube/v3/videos').length, 1);
});

test('the job: a busy platform keeps its place; a real error fails with the reason', async () => {
  const id = await approvedVideo();
  platform.down = /api\.x\.com/;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  assert.equal(raw(id).posts.X.state, 'waiting');
  assert.match(raw(id).posts.X.error, /busy|temporar|503/i);
  platform.down = null;
  const v = raw(id);
  v.posts.LinkedIn = { state: 'staged', stage: { video: 'urn:li:video:7', checked: 0 } };
  putRaw(id, v);
  mock.method(globalThis, 'fetch', async (url, init) => (String(url).includes('/rest/videos/') ? json({ status: 'PROCESSING_FAILED', processingFailureReason: 'bad codec' }) : fakeFetch(url, init)));
  await runUntilQuiet(SLOT - PREP_MS + 5 * 60e3);
  assert.equal(raw(id).posts.LinkedIn.state, 'failed');
  assert.match(raw(id).posts.LinkedIn.error, /bad codec/);
});

test('the job: a step cut off midway fails instead of risking a double post', async () => {
  const id = await approvedVideo();
  const v = raw(id);
  v.posts.X = { state: 'working', since: SLOT - PREP_MS };
  putRaw(id, v);
  const now = SLOT - PREP_MS + STUCK_MS + 60e3;
  await runTick(env, { now, only: id });
  await runUntilQuiet(now);
  assert.equal(raw(id).posts.X.state, 'failed');
  assert.match(raw(id).posts.X.error, /cut off/);
});

test('the job: an error while posting is never retried by itself (it may have gone out)', async () => {
  const id = await approvedVideo();
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  Object.assign(platform, { igReady: true, liReady: true, xReady: true, ytPublic: true });
  platform.down = /POST api\.x\.com\/2\/tweets/;
  await runUntilQuiet(SLOT + 60e3);
  assert.equal(raw(id).posts.X.state, 'failed');
  assert.match(raw(id).posts.X.error, /in case it went out/);
  assert.equal(raw(id).posts.LinkedIn.state, 'posted', 'the others still go out');
  assert.equal((await api('GET', `video?id=${id}`)).body.word, 'retry', 'the day shows Retry, not Posted');
  assert.equal(calls.filter((c) => c === 'POST api.x.com/2/tweets').length, 1, 'X was tried once');
});

test('the job endpoint needs the secret', async () => {
  const req = (auth) => new Request(`${ORIGIN}/api/video-tick`, { method: 'POST', headers: auth ? { Authorization: auth } : {} });
  assert.equal((await tickRequest(req(), env)).status, 401);
  assert.equal((await tickRequest(req('Bearer wrong'), env)).status, 401);
  assert.equal((await tickRequest(req(`Bearer ${SECRET}`), { ...env, VIDEO_SECRET: '' })).status, 503);
  const ok = await tickRequest(req(`Bearer ${SECRET}`), env);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { did: null, more: false });
  assert.equal((await tickRequest(new Request(`${ORIGIN}/api/video-tick`), env)).status, 405);
});

test('the laptop can run the job with its own secret, and GitHub steps aside while it does', async () => {
  const LAPTOP = 'w'.repeat(40);
  const e = { ...env, WORKER_SECRET: LAPTOP };
  const req = (secret) => new Request(`${ORIGIN}/api/video-tick`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } });
  const t0 = Date.now();
  const byLaptop = await tickRequest(req(LAPTOP), e, t0);
  assert.equal(byLaptop.status, 200);
  assert.deepEqual(await byLaptop.json(), { did: null, more: false });
  const byGithub = await (await tickRequest(req(SECRET), e, t0 + 5 * 60e3)).json();
  assert.match(byGithub.skipped, /laptop is running/);
  const later = await (await tickRequest(req(SECRET), e, t0 + 16 * 60e3)).json();
  assert.deepEqual(later, { did: null, more: false }, 'laptop quiet for 15 minutes: GitHub runs it');
  assert.equal((await tickRequest(req(LAPTOP), { ...env, WORKER_SECRET: '' })).status, 401, 'no laptop secret set: refused');
});

test('the Cloudflare timer runs the job; it steps aside for the laptop, and GitHub steps aside for it', async () => {
  const LAPTOP = 'w'.repeat(40);
  const e = { ...env, WORKER_SECRET: LAPTOP };
  const req = (secret, timer = false) => new Request(`${ORIGIN}/api/video-tick`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, ...(timer ? { 'X-Tick-Caller': 'cloudflare' } : {}) } });
  const t0 = Date.now();
  assert.deepEqual(await (await tickRequest(req(SECRET, true), e, t0)).json(), { did: null, more: false }, 'the timer runs it');
  assert.match((await (await tickRequest(req(SECRET), e, t0 + 5 * 60e3)).json()).skipped, /Cloudflare timer is running/, 'GitHub steps aside');
  assert.deepEqual(await (await tickRequest(req(SECRET), e, t0 + 16 * 60e3)).json(), { did: null, more: false }, 'timer quiet for 15 minutes: GitHub runs it');
  await tickRequest(req(LAPTOP), e, t0 + 20 * 60e3);
  assert.match((await (await tickRequest(req(SECRET, true), e, t0 + 25 * 60e3)).json()).skipped, /laptop is running/, 'the timer steps aside for the laptop');
  assert.equal((await tickRequest(req('wrong', true), e, t0)).status, 401, 'the header alone opens nothing');
});

test('a post approved for the old 6 pm slot moves to 11 am, YouTube publish time included', async () => {
  const id = await approvedVideo();
  const old = slotAt(DAY, '18:00');
  const rec = raw(id);
  rec.at = old;
  rec.time = '18:00';
  rec.posts.YouTube = { state: 'staged', url: 'https://www.youtube.com/shorts/yt123', stage: { id: 'yt123', checked: Date.now() } };
  env.ADMIN_KV.m.set(`video:${id}`, JSON.stringify(rec));
  const index = JSON.parse(env.ADMIN_KV.m.get('video:index'));
  index[id].at = old;
  env.ADMIN_KV.m.set('video:index', JSON.stringify(index));
  await runTick(env, { now: Date.now() });
  assert.equal(raw(id).at, SLOT, '11 am on its day');
  assert.equal(raw(id).time, '11:00');
  assert.equal(JSON.parse(env.ADMIN_KV.m.get('video:index'))[id].at, SLOT, 'the calendar index moves too');
  assert.equal(platform.ytUnscheduled.status.publishAt, new Date(SLOT).toISOString(), 'YouTube publishes at 11 am too');
  assert.equal(raw(id).posts.YouTube.state, 'staged', 'YouTube is not uploaded again');
});

test('a 6 pm post stays at 6 pm when YouTube will not move', async () => {
  const id = await approvedVideo();
  const old = slotAt(DAY, '18:00');
  const rec = raw(id);
  rec.at = old;
  rec.posts.YouTube = { state: 'staged', stage: { id: 'yt123', checked: Date.now() } };
  env.ADMIN_KV.m.set(`video:${id}`, JSON.stringify(rec));
  platform.down = /PUT www\.googleapis\.com\/youtube\/v3\/videos/;
  await runTick(env, { now: Date.now() });
  assert.equal(raw(id).at, old, 'kept at 6 pm, so YouTube and the rest still go out together');
});

test('the public file link needs a valid signature', async () => {
  const id = await approvedVideo();
  const key = raw(id).file.drive;
  const bad = await fileRequest(new Request(`${ORIGIN}/api/video-file?k=${encodeURIComponent(key)}&e=${Date.now() + 1e5}&s=nope`), env);
  assert.equal(bad.status, 403);
  // The signed link Instagram gets (and that it serves the file) is tested in the job test above.
});

/* ─── Connecting Instagram (Meta's Unified login) ─── */
test('Instagram connects through Unified login with the configuration, and the login never runs out', async () => {
  env.ADMIN_KV.m.delete('instagram:login');
  let st = await api('GET', 'instagram/status');
  assert.deepEqual(st.body, { setup: true, connected: false });
  const go = await api('GET', 'instagram/connect');
  assert.equal(go.status, 302);
  const to = new URL(go.headers.get('Location'));
  assert.equal(`${to.host}${to.pathname}`, 'www.facebook.com/v23.0/dialog/oauth');
  assert.equal(to.searchParams.get('config_id'), 'cfg');
  assert.equal(to.searchParams.get('client_id'), 'i');
  assert.equal(to.searchParams.get('redirect_uri'), `${ORIGIN}/admin/api/instagram/callback`);
  assert.equal(to.searchParams.get('scope'), null);
  const state = to.searchParams.get('state');
  const back = await api('GET', `instagram/callback?code=abc%23_&state=${state}`);
  assert.equal(back.status, 200, back.body);
  assert.match(back.body, /Posting as @kk/);
  assert.equal(platform.igExchange.code, 'abc');
  const login = JSON.parse(env.ADMIN_KV.m.get('instagram:login'));
  assert.equal(login.id, '1789');
  assert.equal(login.token, 'suat');
  assert.equal(login.expiresAt, 0);
  st = await api('GET', 'instagram/status');
  assert.equal(st.body.connected, true);
  assert.equal(st.body.name, '@kk');
  // The same sign-in can't be used twice.
  assert.equal((await api('GET', `instagram/callback?code=abc&state=${state}`)).status, 400);
});

test('Instagram connect refuses a login with no publish permission, or with no or several accounts', async () => {
  env.ADMIN_KV.m.delete('instagram:login');
  const start = async () => new URL((await api('GET', 'instagram/connect')).headers.get('Location')).searchParams.get('state');
  platform.igScopes = ['instagram_basic'];
  assert.match((await api('GET', `instagram/callback?code=a&state=${await start()}`)).body, /no permission to publish/);
  platform.igScopes = undefined;
  platform.igTargets = ['1789', '2000'];
  assert.match((await api('GET', `instagram/callback?code=a&state=${await start()}`)).body, /More than one Instagram account/);
  env.INSTAGRAM_ACCOUNT_ID = '1789';
  assert.equal((await api('GET', `instagram/callback?code=a&state=${await start()}`)).status, 200);
  delete env.INSTAGRAM_ACCOUNT_ID;
  env.ADMIN_KV.m.delete('instagram:login');
  platform.igTargets = [];
  assert.match((await api('GET', `instagram/callback?code=a&state=${await start()}`)).body, /did not say which Instagram account/);
  platform.igRefuse = true;
  assert.match((await api('GET', `instagram/callback?code=a&state=${await start()}`)).body, /Meta refused the sign-in: Invalid code/);
  assert.equal(env.ADMIN_KV.m.get('instagram:login'), undefined);
});

test('Instagram connect finds the account on another permission, the assigned accounts, a linked Page, or the Pages list', async () => {
  env.ADMIN_KV.m.delete('instagram:login');
  const start = async () => new URL((await api('GET', 'instagram/connect')).headers.get('Location')).searchParams.get('state');
  const idAfter = async () => {
    const r = await api('GET', `instagram/callback?code=a&state=${await start()}`);
    assert.equal(r.status, 200, r.body);
    const id = JSON.parse(env.ADMIN_KV.m.get('instagram:login')).id;
    env.ADMIN_KV.m.delete('instagram:login');
    return id;
  };
  platform.igGranular = [{ scope: 'instagram_content_publish' }, { scope: 'instagram_basic', target_ids: ['1789'] }];
  assert.equal(await idAfter(), '1789');
  platform.igGranular = [{ scope: 'instagram_content_publish' }, { scope: 'pages_show_list', target_ids: ['55'] }];
  assert.equal(await idAfter(), '1789');
  platform.igGranular = [{ scope: 'instagram_content_publish' }];
  platform.igAssigned = [{ id: '1789', username: 'kk' }];
  assert.equal(await idAfter(), '1789');
  platform.igAssigned = [];
  platform.igPages = [{ id: '55', instagram_business_account: { id: '1789' } }, { id: '56' }];
  assert.equal(await idAfter(), '1789');
  platform.igPages = [];
  const r = await api('GET', `instagram/callback?code=a&state=${await start()}`);
  assert.match(r.body, /these permissions: instagram_basic, instagram_content_publish\. .*INSTAGRAM_ACCOUNT_ID/);
  platform.igGranular = undefined;
});

test('Instagram is not set up without the configuration id', async () => {
  delete env.INSTAGRAM_CONFIG_ID;
  assert.deepEqual((await api('GET', 'instagram/status')).body, { setup: false, connected: false });
  assert.match((await api('GET', 'instagram/connect')).body.error, /INSTAGRAM_CONFIG_ID/);
});

test('accounts: Drive and the four places, each with its connect path, and never a token', async () => {
  const r = await api('GET', 'video/accounts');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.accounts.map((a) => [a.name, a.path]), [['Google Drive', 'drive'], ['YouTube', 'youtube'], ['Instagram', 'instagram'], ['LinkedIn', 'linkedin'], ['X', 'x']]);
  for (const a of r.body.accounts) assert.deepEqual(Object.keys(a).sort(), ['as', 'broken', 'connected', 'name', 'path', 'setup']);
  assert.doesNotMatch(JSON.stringify(r.body), /token|refresh|secret/i);
});

test('test email route: says which settings are missing instead of failing quietly', async () => {
  const r = await api('POST', 'video/testmail', {});
  assert.equal(r.status, 503);
  assert.match(r.body.error, /EMAIL_TOKEN/);
});

/* ─── Look in Drive for my footage ─── */
test('footage: finds a Raw file named for the day (day-first, the way he saves it) and wakes the laptop', async () => {
  const id = await filled();
  setWork(id, [], { raw: 'none' });
  const [y, m, d] = DAY.split('-');
  drive.raw = [{ id: 'RawFileMatch01', name: `${d}-${m}-${y}.mp4` }, { id: 'RawFileOther01', name: 'holiday.mov' }];
  const r = await api('POST', 'video/footage', { id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.folder, true);
  assert.deepEqual(r.body.files.map((f) => [f.name, f.match]), [[`${d}-${m}-${y}.mp4`, true], ['holiday.mov', false]]);
  assert.ok(Number(env.ADMIN_KV.m.get('laptop:wake')) > 0, 'the laptop is told to look now');
  assert.equal(raw(id).rawPick ?? null, null, 'looking alone picks nothing');
});

test('footage: the note slug in the name also matches; an empty Raw folder and an unset one say so', async () => {
  const id = await filled();
  setWork(id, [], { raw: 'none' });
  drive.raw = [{ id: 'RawFileSlug001', name: 'Foxconn take 2.MOV' }, { id: 'RawFileNotes01', name: 'notes.txt', mimeType: 'text/plain' }];
  let r = await api('POST', 'video/footage', { id });
  assert.deepEqual(r.body.files.map((f) => [f.name, f.match]), [['Foxconn take 2.MOV', true]], 'not-video files are left out');
  drive.raw = [];
  r = await api('POST', 'video/footage', { id });
  assert.deepEqual([r.body.folder, r.body.files], [true, []]);
  env.ADMIN_KV.m.delete('drive:rawFolder');
  r = await api('POST', 'video/footage', { id });
  assert.equal(r.body.folder, false, 'no Raw folder set: says so');
});

test('footage/use: picks a misnamed Raw file for the day; the laptop gets it in the queue', async () => {
  const id = await filled();
  setWork(id, [], { raw: 'none' });
  drive.raw = [{ id: 'RawFileIEA0001', name: 'IEA final.mp4' }];
  const bad = await api('POST', 'video/footage/use', { id, fileId: 'NotInRaw00001' });
  assert.equal(bad.status, 404);
  const r = await api('POST', 'video/footage/use', { id, fileId: 'RawFileIEA0001' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.picked.driveId, r.body.picked.name], ['RawFileIEA0001', 'IEA final.mp4']);
  assert.equal(raw(id).rawPick.driveId, 'RawFileIEA0001');
  const { workerRequest } = await import('./worker-api.mjs');
  env.WORKER_SECRET = SECRET;
  const q = await (await workerRequest(new Request(`${ORIGIN}/api/worker/queue`, { headers: { Authorization: `Bearer ${SECRET}` } }), env, 'queue')).json();
  assert.deepEqual(q.rawPicks.map((x) => [x.id, x.day, x.driveId, x.name]), [[id, DAY, 'RawFileIEA0001', 'IEA final.mp4']]);
  const w = await (await workerRequest(new Request(`${ORIGIN}/api/worker/wake`, { headers: { Authorization: `Bearer ${SECRET}` } }), env, 'wake')).json();
  assert.ok(w.at > 0);
  // Once the footage is in, the pick drops out of the queue.
  setWork(id, [], { raw: 'in' });
  const q2 = await (await workerRequest(new Request(`${ORIGIN}/api/worker/queue`, { headers: { Authorization: `Bearer ${SECRET}` } }), env, 'queue')).json();
  assert.deepEqual(q2.rawPicks, []);
});

test('footage: refused for a carousel and for an approved video', async () => {
  const c = await api('POST', 'video/fill', { day: DAY2, noteSlug: 'gold', title: 'Gold', kind: 'carousel' });
  assert.equal((await api('POST', 'video/footage', { id: c.body.video.id })).status, 409);
  const id = await readyVideo();
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  assert.equal((await api('POST', 'video/footage', { id })).status, 409);
});

test('queue: a dated file in any Raw folder goes to the laptop by its Drive id, with no button press', async () => {
  const id = await filled();
  setWork(id, [], { raw: 'none' });
  const [y, m, d] = DAY.split('-');
  drive.raw = [{ id: 'RawFileAuto001', name: `${d}-${m}-${y}.mp4` }, { id: 'RawFileOther01', name: 'holiday.mov' }];
  const { workerRequest } = await import('./worker-api.mjs');
  env.WORKER_SECRET = SECRET;
  const ask = async () => (await (await workerRequest(new Request(`${ORIGIN}/api/worker/queue`, { headers: { Authorization: `Bearer ${SECRET}` } }), env, 'queue')).json()).rawPicks;
  assert.deepEqual((await ask()).map((x) => [x.id, x.driveId]), [[id, 'RawFileAuto001']]);
  setWork(id, [], { raw: 'in' });
  assert.deepEqual(await ask(), [], 'footage in: nothing more to copy');
  setWork(id, [], { raw: 'none' });
  env.ADMIN_KV.m.delete('drive:login');
  assert.deepEqual(await ask(), [], 'Drive not connected: the queue still answers');
});

/* ─── Retry now on a failed edit ─── */
test('retryedit: after the laptop gave up, Retry now puts the edit back in the queue at once', async () => {
  const id = await filled();
  const at = Date.now() - 60_000;
  setWork(id, [], { raw: 'in', problem: { text: 'The edit of v1 failed (usage limit).', final: true, v: 1, at } });
  const { workerRequest } = await import('./worker-api.mjs');
  env.WORKER_SECRET = SECRET;
  const queue = async () => (await workerRequest(new Request(`${ORIGIN}/api/worker/queue`, { headers: { Authorization: `Bearer ${SECRET}` } }), env, 'queue')).json();
  assert.equal((await api('GET', `video?id=${id}`)).body.word, 'stuck');
  assert.deepEqual((await queue()).toEdit, [], 'gave up: nothing asked of the laptop');
  const r = await api('POST', 'video/retryedit', { id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.video.word, 'editing');
  assert.equal(r.body.video.problem, undefined, 'the old problem is not shown once retried');
  assert.ok(r.body.video.retryAt > at, 'admin shows when Retry now was pressed, until the laptop reports again');
  assert.ok(Number(env.ADMIN_KV.m.get('laptop:wake')) > at, 'the laptop is woken');
  const q = await queue();
  assert.deepEqual(q.toEdit.map((x) => [x.id, x.retryAt > at]), [[id, true]]);
  // A new failure after the retry shows again.
  setWork(id, [], { raw: 'in', problem: { text: 'Claude hit its usage limit. It tries again by itself at 8:10 pm.', final: false, v: 1, at: Date.now() + 1000 } });
  assert.match((await api('GET', `video?id=${id}`)).body.video.problem.text, /usage limit/);
});

test('retryedit: refused with no footage, with nothing failed, and for a carousel', async () => {
  const id = await filled();
  setWork(id, [], { raw: 'none', problem: { text: 'x', final: true, v: 1, at: 1 } });
  assert.equal((await api('POST', 'video/retryedit', { id })).status, 409);
  setWork(id, [], { raw: 'in' });
  assert.equal((await api('POST', 'video/retryedit', { id })).status, 409);
  const c = await api('POST', 'video/fill', { day: DAY2, noteSlug: 'gold', title: 'Gold', kind: 'carousel' });
  assert.equal((await api('POST', 'video/retryedit', { id: c.body.video.id })).status, 409);
});

/* ─── Claude's post captions with each cut (his ask, 18 Dec 2026) ─── */

const CLAUDE_LINE = 'India opened nuclear power to private companies, but who runs the plants?';
const CLAUDE_POST = 'India wants 100 GW of nuclear by 2047.\n\nIt has 8.8 GW today.';

test('captions: a video shows the caption and X post Claude wrote with its newest cut until he writes his own', async () => {
  const id = await readyVideo({ caption: '' });
  setWork(id, [{ v: 1, driveId: workOf(id).drafts[0].driveId, at: Date.now(), caption: CLAUDE_LINE, xPost: CLAUDE_POST }]);
  const shown = async () => (await api('GET', 'video/calendar')).body.videos.find((v) => v.id === id);
  let v = await shown();
  assert.equal(v.caption, CLAUDE_LINE);
  assert.equal(v.xPost, CLAUDE_POST);
  assert.equal((await api('POST', 'video/caption', { id, caption: CAPTION })).status, 200);
  v = await shown();
  assert.equal(v.caption, CAPTION, 'his own caption wins');
  assert.equal(v.xPost, CLAUDE_POST, 'the post he did not touch stays Claude\'s');
});

test('captions: approve sends Claude\'s caption and X post when he left the boxes empty', async () => {
  const id = await readyVideo({ caption: '' });
  setWork(id, [{ v: 1, driveId: workOf(id).drafts[0].driveId, at: Date.now(), caption: CLAUDE_LINE, xPost: CLAUDE_POST }]);
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const c = raw(id).captions;
  assert.equal(c.instagram, CLAUDE_LINE);
  assert.equal(c.youtube, CLAUDE_LINE);
  assert.equal(c.x, CLAUDE_POST);
  assert.equal(c.linkedin, CLAUDE_POST, 'X and LinkedIn share the post');
});

test('captions: his own caption and post beat Claude\'s at approve', async () => {
  const id = await readyVideo();
  assert.equal((await api('POST', 'video/caption', { id, xpost: 'My own post.' })).status, 200);
  setWork(id, [{ v: 1, driveId: workOf(id).drafts[0].driveId, at: Date.now(), caption: CLAUDE_LINE, xPost: CLAUDE_POST }]);
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  const c = raw(id).captions;
  assert.equal(c.instagram, CAPTION);
  assert.equal(c.x, 'My own post.');
});

test('captions: a cut with no captions from Claude still needs his caption to approve', async () => {
  const id = await readyVideo({ caption: '' });
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Write the caption first/);
});

test('the trial Reel: a failed one retries on its own and never sends the normal Reel again', async () => {
  const id = await approvedVideo();
  Object.assign(platform, { igReady: true, liReady: true, xReady: true, ytPublic: true });
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  const published = () => calls.filter((c) => c === 'POST graph.facebook.com/v23.0/1789/media_publish').length;
  assert.equal(published(), 2);
  // Say the trial failed (Instagram refused it); everything else went out.
  const rec = raw(id);
  rec.posts['Instagram trial'] = { state: 'failed', error: 'Instagram error 400' };
  env.ADMIN_KV.m.set(`video:${id}`, JSON.stringify(rec));
  const r = await api('POST', 'video/retry', { id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(raw(id).posts['Instagram trial'].state, 'waiting');
  assert.equal(raw(id).posts.Instagram.state, 'posted', 'the normal Reel stays posted');
  const did = [...await runUntilQuiet(SLOT + 120e3), ...await runUntilQuiet(SLOT + 15 * 60e3)];
  assert.deepEqual(did, ['Instagram trial:start:staged', 'Instagram trial:check:posted'], 'only the trial runs again');
  assert.equal(published(), 3, 'one more post: the trial, not the normal Reel');
  assert.equal(platform.igBodies.at(-1).trial_params.graduation_strategy, 'MANUAL');
});

