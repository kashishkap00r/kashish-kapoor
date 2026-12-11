// node --test: the video calendar's API and posting job, against fake storage and fake platforms.
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { videoRoute, runTick, tickRequest, fileRequest, beforeRemove, dropVideo } from './video-api.mjs';
import { addDays, todayIST } from './planner-core.mjs';
import { slotAt, PREP_MS, STUCK_MS } from './video-core.mjs';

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
function fakeR2() {
  const m = new Map();
  const obj = (k, range) => {
    const { data, type } = m.get(k);
    const part = range ? data.slice(range.offset, range.offset + range.length) : data;
    return { size: data.length, httpMetadata: { contentType: type }, body: new Blob([part]).stream(), arrayBuffer: async () => part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) };
  };
  return {
    m,
    put: async (k, body, o) => { const data = await bytesOf(body); m.set(k, { data, type: o?.httpMetadata?.contentType }); return { size: data.length }; },
    get: async (k, o) => (m.has(k) ? obj(k, o?.range) : null),
    head: async (k) => (m.has(k) ? { size: m.get(k).data.length, httpMetadata: { contentType: m.get(k).type } } : null),
    delete: async (k) => { m.delete(k); },
  };
}

const SECRET = 's'.repeat(40);
const FAR = Date.now() + 50 * 86400e3;
const ID = 'vid0001abc';
const DAY = addDays(todayIST(), 3);
let env;
let calls;
let platform;

function resetEnv() {
  env = {
    ADMIN_KV: fakeKV(), VIDEOS: fakeR2(), VIDEO_SECRET: SECRET,
    YOUTUBE_CLIENT_ID: 'y', YOUTUBE_CLIENT_SECRET: 'y', INSTAGRAM_APP_ID: 'i', INSTAGRAM_APP_SECRET: 'i',
    LINKEDIN_CLIENT_ID: 'l', LINKEDIN_CLIENT_SECRET: 'l', X_CLIENT_ID: 'x', X_CLIENT_SECRET: 'x', OPENROUTER_API_KEY: 'or',
  };
  const kv = env.ADMIN_KV.m;
  kv.set('planner:board', JSON.stringify({ items: [{ id: ID, slug: 'foxconn', title: 'Why Foxconn builds AI servers', line: 'The line', status: 'Shot', post: DAY, shoot: '', platforms: ['YouTube', 'Instagram', 'LinkedIn', 'X'], notes: '', order: 1 }], updated: 1 }));
  kv.set('youtube:login', JSON.stringify({ refresh: 'r', token: 'yt', expiresAt: FAR, handle: '@me' }));
  kv.set('instagram:login', JSON.stringify({ token: 'ig', id: '1789', username: 'me', expiresAt: FAR, renewedAt: Date.now() }));
  kv.set('linkedin:login', JSON.stringify({ token: 'li', person: 'urn:li:person:1', expiresAt: FAR, name: 'Me' }));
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
  // YouTube
  if (line === 'POST www.googleapis.com/upload/youtube/v3/videos') { platform.ytMeta = JSON.parse(init.body); return new Response('', { headers: { Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=1' } }); }
  if (line === 'PUT www.googleapis.com/upload/youtube/v3/videos') return res({ id: 'yt123' });
  if (line === 'GET www.googleapis.com/youtube/v3/videos') return res({ items: platform.ytGone ? [] : [{ status: { privacyStatus: platform.ytPublic ? 'public' : 'private' } }] });
  if (line === 'PUT www.googleapis.com/youtube/v3/videos') { platform.ytUnscheduled = JSON.parse(init.body); return res({}); }
  // Instagram
  if (line === 'POST graph.instagram.com/v23.0/1789/media') { platform.igBody = JSON.parse(init.body); return res({ id: 'cont1' }); }
  if (line === 'GET graph.instagram.com/v23.0/cont1') return res({ status_code: platform.igReady ? 'FINISHED' : 'IN_PROGRESS' });
  if (line === 'POST graph.instagram.com/v23.0/1789/media_publish') return res({ id: 'media9' });
  if (line === 'GET graph.instagram.com/v23.0/media9') return res({ permalink: 'https://www.instagram.com/reel/abc/' });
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
  return res({ error: `unexpected ${line}` }, 500);
}

beforeEach(() => {
  resetEnv();
  calls = [];
  platform = { streamed: [] };
  mock.method(globalThis, 'fetch', fakeFetch);
  mock.method(console, 'error', () => {});
});

const ORIGIN = 'https://kashish-kapoor.pages.dev';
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
const VIDEO = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const upload = () => api('PUT', `video/upload?id=${ID}&name=final.mp4`, VIDEO, { 'Content-Type': 'video/mp4', 'Content-Length': '10' });
const board = () => JSON.parse(env.ADMIN_KV.m.get('planner:board')).items[0];
const rec = () => JSON.parse(env.ADMIN_KV.m.get(`video:${ID}`));
const CAPS = { youtubeTitle: 'Why Foxconn builds AI servers', youtube: 'Desc', instagram: 'IG caption', linkedin: 'LI post', x: 'X post' };
async function scheduled() {
  await upload();
  await api('POST', 'video/save', { id: ID, captions: CAPS });
  const r = await api('POST', 'video/schedule', { id: ID });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return slotAt(DAY, '19:00');
}

/* ─── Upload and file ─── */
test('upload stores the file privately and marks the video Edited', async () => {
  const r = await upload();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const v = r.body.video;
  assert.match(v.file.key, /^videos\/vid0001abc\/[a-z0-9]{16}\.mp4$/);
  assert.equal(v.file.size, 10);
  assert.equal(v.captions.youtubeTitle, 'Why Foxconn builds AI servers', 'starts from the title, not empty');
  assert.equal(board().status, 'Edited');
  assert.equal(env.VIDEOS.m.size, 1);
  // Replacing removes the old file.
  await upload();
  assert.equal(env.VIDEOS.m.size, 1);
});

test('upload refuses other sites, other types, big files and unknown videos', async () => {
  assert.equal((await api('PUT', `video/upload?id=${ID}`, VIDEO, { Origin: 'https://evil.example', 'Content-Type': 'video/mp4', 'Content-Length': '10' })).status, 403);
  assert.equal((await api('PUT', `video/upload?id=${ID}`, VIDEO, { 'Content-Type': 'text/html', 'Content-Length': '10' })).status, 415);
  assert.equal((await api('PUT', `video/upload?id=${ID}`, VIDEO, { 'Content-Type': 'video/mp4', 'Content-Length': String(200 * 1048576) })).status, 413);
  assert.equal((await api('PUT', 'video/upload?id=nope1234', VIDEO, { 'Content-Type': 'video/mp4', 'Content-Length': '10' })).status, 404);
  assert.equal(env.VIDEOS.m.size, 0);
});

test('the file plays and downloads from the admin, with ranges', async () => {
  await upload();
  const r = await api('GET', `video/file?id=${ID}`, undefined, { Range: 'bytes=2-4' });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('Content-Range'), 'bytes 2-4/10');
  const d = await api('GET', `video/file?id=${ID}&download=1`);
  assert.match(d.headers.get('Content-Disposition'), /final\.mp4/);
});

test('the public file link needs a valid signature', async () => {
  await upload();
  const key = rec().file.key;
  const bad = await fileRequest(new Request(`${ORIGIN}/api/video-file?k=${encodeURIComponent(key)}&e=${Date.now() + 1e5}&s=nope`), env);
  assert.equal(bad.status, 403);
  // Instagram gets a working link when the job starts its post (tested below).
});

/* ─── Captions ─── */
test('captions are drafted from the script as JSON, and checked', async () => {
  env.ADMIN_KV.m.set(`planner:script:${ID}`, JSON.stringify({ text: 'Hook. Point. Takeaway.' }));
  mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(String(url), /openrouter\.ai/);
    const sent = JSON.parse(init.body);
    assert.match(JSON.stringify(sent.messages), /Hook\. Point\. Takeaway\./);
    return json({ choices: [{ message: { content: `Here: ${JSON.stringify({ ...CAPS, youtubeTitle: 'Drafted title' })}` } }] });
  });
  const r = await api('POST', 'video/captions', { id: ID });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.video.captions.youtubeTitle, 'Drafted title');
});

/* ─── Schedule ─── */
test('schedule needs a file, a day, captions, the connections and the secret', async () => {
  assert.match((await api('POST', 'video/schedule', { id: ID })).body.error, /Upload/);
  await upload();
  await api('POST', 'video/save', { id: ID, captions: { ...CAPS, x: '' } });
  assert.match((await api('POST', 'video/schedule', { id: ID })).body.error, /X needs a caption/);
  await api('POST', 'video/save', { id: ID, captions: CAPS });
  env.ADMIN_KV.m.delete('instagram:login');
  assert.match((await api('POST', 'video/schedule', { id: ID })).body.error, /Connect Instagram first/);
  resetEnv();
  await upload();
  await api('POST', 'video/save', { id: ID, captions: CAPS });
  delete env.VIDEO_SECRET;
  assert.match((await api('POST', 'video/schedule', { id: ID })).body.error, /VIDEO_SECRET/);
  env.VIDEO_SECRET = SECRET;
  const ok = await api('POST', 'video/schedule', { id: ID });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.video.at, slotAt(DAY, '19:00'));
  assert.deepEqual(Object.keys(ok.body.video.posts), ['YouTube', 'Instagram', 'LinkedIn', 'X']);
  assert.equal(board().status, 'Scheduled');
  // Locked while scheduled.
  assert.equal((await api('POST', 'video/save', { id: ID, time: '08:00' })).status, 409);
  assert.equal((await upload()).status, 409);
  await assert.rejects(beforeRemove(env, [ID]), /unschedule/);
  // Nothing was sent by scheduling itself.
  assert.deepEqual(calls.filter((c) => !c.includes('openrouter')), []);
});

test('a past slot cannot be scheduled', async () => {
  const items = JSON.parse(env.ADMIN_KV.m.get('planner:board'));
  items.items[0].post = addDays(todayIST(), -1);
  env.ADMIN_KV.m.set('planner:board', JSON.stringify(items));
  await upload();
  await api('POST', 'video/save', { id: ID, captions: CAPS });
  assert.match((await api('POST', 'video/schedule', { id: ID })).body.error, /has passed/);
});

/* ─── The job ─── */
async function runUntilQuiet(now) {
  const did = [];
  for (let n = 0; n < 20; n++) {
    const r = await runTick(env, { now });
    if (r.did) did.push(`${r.did.platform}:${r.did.step}:${r.did.state}`);
    if (!r.more) break;
  }
  return did;
}

test('the job: everything goes out at its time, and the video is marked Posted', async () => {
  const at = await scheduled();
  // Long before: only YouTube uploads, private with the publish time.
  let did = await runUntilQuiet(at - 5 * 3600e3);
  assert.deepEqual(did, ['YouTube:start:staged']);
  assert.equal(platform.ytMeta.status.privacyStatus, 'private');
  assert.equal(platform.ytMeta.status.publishAt, new Date(at).toISOString());
  assert.deepEqual(platform.streamed.slice(0, 2), ['PUT www.googleapis.com/upload/youtube/v3/videos', 10]);
  // 90 minutes before: the others upload; nothing is public yet.
  const prep = at - PREP_MS + 60e3;
  did = await runUntilQuiet(prep);
  assert.deepEqual(did, ['Instagram:start:staged', 'LinkedIn:start:staged', 'X:start:staged']);
  assert.match(platform.igBody.video_url, /^https:\/\/kashish-kapoor\.pages\.dev\/api\/video-file\?k=videos%2F/);
  assert.equal(platform.igBody.caption, 'IG caption');
  // The signed link Instagram got really serves the file (and only until it runs out).
  const link = new URL(platform.igBody.video_url);
  const served = await fileRequest(new Request(link), env);
  assert.equal(served.status, 200);
  assert.equal((await bytesOf(served.body)).length, 10);
  // Processing finishes, but nothing posts before the slot.
  Object.assign(platform, { igReady: true, liReady: true, xReady: true });
  did = await runUntilQuiet(prep + 60e3);
  assert.deepEqual(did, ['Instagram:check:staged', 'LinkedIn:check:staged', 'X:check:staged']);
  assert.ok(!calls.some((c) => /media_publish|rest\/posts|2\/tweets/.test(c)));
  // At the slot: each posts once.
  platform.ytPublic = true;
  did = await runUntilQuiet(at + 60e3);
  assert.deepEqual(did.sort(), ['Instagram:check:posted', 'LinkedIn:check:posted', 'X:check:posted', 'YouTube:check:posted'].sort());
  assert.equal(platform.xPost.text, 'X post');
  assert.deepEqual(platform.xPost.media, { media_ids: ['m1'] });
  assert.equal(platform.liPost.content.media.id, 'urn:li:video:7');
  const v = rec();
  assert.equal(v.posts.Instagram.url, 'https://www.instagram.com/reel/abc/');
  assert.equal(v.posts.YouTube.url, 'https://www.youtube.com/shorts/yt123');
  assert.match(v.posts.X.url, /x\.com\/me\/status\/999/);
  assert.equal(board().status, 'Posted');
  // Nothing more to do, and nothing posts twice.
  assert.deepEqual(await runUntilQuiet(at + 3600e3), []);
  assert.equal(calls.filter((c) => c === 'POST api.x.com/2/tweets').length, 1);
  // Unschedule after it went out is refused.
  assert.match((await api('POST', 'video/unschedule', { id: ID })).body.error, /already out/);
});

test('the job: YouTube kept private after its time is reported, and Retry does not upload twice', async () => {
  const at = await scheduled();
  await runTick(env, { now: at - 5 * 3600e3 });
  await runUntilQuiet(at + 40 * 60e3);
  const yt = rec().posts.YouTube;
  assert.equal(yt.state, 'failed');
  assert.match(yt.error, /private/);
  await api('POST', 'video/retry', { id: ID, platform: 'YouTube' });
  assert.equal(rec().posts.YouTube.state, 'staged');
  platform.ytPublic = true;
  await runUntilQuiet(at + 50 * 60e3);
  assert.equal(rec().posts.YouTube.state, 'posted');
  assert.equal(calls.filter((c) => c === 'PUT www.googleapis.com/upload/youtube/v3/videos').length, 1);
});

test('the job: a busy platform keeps its place; a real error fails with the reason', async () => {
  const at = await scheduled();
  platform.down = /api\.x\.com/;
  await runUntilQuiet(at - PREP_MS + 60e3);
  assert.equal(rec().posts.X.state, 'waiting');
  assert.match(rec().posts.X.error, /busy|temporar|503/i);
  platform.down = null;
  const v = rec();
  v.posts.LinkedIn = { state: 'staged', stage: { video: 'urn:li:video:7', checked: 0 } };
  env.ADMIN_KV.m.set(`video:${ID}`, JSON.stringify(v));
  mock.method(globalThis, 'fetch', async (url, init) => (String(url).includes('/rest/videos/') ? json({ status: 'PROCESSING_FAILED', processingFailureReason: 'bad codec' }) : fakeFetch(url, init)));
  await runUntilQuiet(at - PREP_MS + 5 * 60e3);
  assert.equal(rec().posts.LinkedIn.state, 'failed');
  assert.match(rec().posts.LinkedIn.error, /bad codec/);
});

test('the job: a step cut off midway fails instead of risking a double post', async () => {
  const at = await scheduled();
  const v = rec();
  v.posts.X = { state: 'working', since: at - PREP_MS };
  env.ADMIN_KV.m.set(`video:${ID}`, JSON.stringify(v));
  await runTick(env, { now: at - PREP_MS + STUCK_MS + 60e3, only: ID });
  await runUntilQuiet(at - PREP_MS + STUCK_MS + 60e3);
  assert.equal(rec().posts.X.state, 'failed');
  assert.match(rec().posts.X.error, /cut off/);
});

test('unschedule before anything goes out takes back the YouTube upload', async () => {
  const at = await scheduled();
  await runTick(env, { now: at - 5 * 3600e3 });
  const r = await api('POST', 'video/unschedule', { id: ID });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.video.at, 0);
  assert.match(r.body.note, /private video/);
  assert.equal(platform.ytUnscheduled.id, 'yt123');
  assert.equal(board().status, 'Edited');
  assert.deepEqual(await runUntilQuiet(at), []);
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

test('removing a video from the planner removes its file', async () => {
  await upload();
  await beforeRemove(env, [ID]);
  await dropVideo(env, ID);
  assert.equal(env.VIDEOS.m.size, 0);
  assert.equal(env.ADMIN_KV.m.get(`video:${ID}`), undefined);
  assert.deepEqual(JSON.parse(env.ADMIN_KV.m.get('video:index')), {});
});

test('the job: an error while posting is never retried by itself (it may have gone out)', async () => {
  const at = await scheduled();
  await runUntilQuiet(at - PREP_MS + 60e3);
  Object.assign(platform, { igReady: true, liReady: true, xReady: true, ytPublic: true });
  platform.down = /POST api\.x\.com\/2\/tweets/;
  await runUntilQuiet(at + 60e3);
  assert.equal(rec().posts.X.state, 'failed');
  assert.match(rec().posts.X.error, /in case it went out/);
  assert.equal(rec().posts.LinkedIn.state, 'posted', 'the others still go out');
  assert.equal(board().status, 'Scheduled', 'not Posted while one failed');
});
