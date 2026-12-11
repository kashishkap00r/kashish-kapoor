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
// Google Drive, as far as the site sees it: the videos folder, its Edited folder, and the files
// Kashish puts in it. The site only lists and reads.
const FOLDER = 'application/vnd.google-apps.folder';
const ROOT_ID = 'rootFolder0001';
const EDITED_ID = 'editedFolder01';
function fakeDrive() {
  const files = new Map([
    [ROOT_ID, { name: 'kashishkapoor.com videos', type: FOLDER, parents: ['myDrive'], modified: 1 }],
    [EDITED_ID, { name: 'Edited', type: FOLDER, parents: [ROOT_ID], modified: 1 }],
    ['rawFolder00001', { name: 'Raw', type: FOLDER, parents: [ROOT_ID], modified: 1 }],
  ]);
  return { files, n: 0 };
}
// The few kinds of search the site sends, as Drive reads them.
function matches(f, q) {
  return q.split(' and ').every((c) => {
    let m;
    const un = (x) => x.replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    if ((m = /^name = '((?:[^'\\]|\\.)*)'$/.exec(c))) return f.name === un(m[1]);
    if ((m = /^'((?:[^'\\]|\\.)*)' in parents$/.exec(c))) return (f.parents || []).includes(un(m[1]));
    if ((m = /^mimeType = '(.*)'$/.exec(c))) return f.type === m[1];
    if ((m = /^mimeType != '(.*)'$/.exec(c))) return f.type !== m[1];
    if (c === 'trashed = false') return !f.trashed;
    throw new Error(`fake Drive can't read: ${c}`);
  });
}
async function driveFetch(d, u, method, init) {
  const res = (x, st = 200, h = {}) => new Response(JSON.stringify(x), { status: st, headers: { 'Content-Type': 'application/json', ...h } });
  const auth = (init.headers || {}).Authorization;
  if (auth !== 'Bearer dt') return res({ error: { message: 'bad token' } }, 401);
  if (method !== 'GET') return res({ error: { message: 'read-only: the site must not change Drive' } }, 403);
  const meta = (id, f) => ({ id, name: f.name, size: f.type === FOLDER ? undefined : String(f.data.length), mimeType: f.type, trashed: !!f.trashed, parents: f.parents, modifiedTime: new Date(f.modified).toISOString() });
  if (u.pathname === '/drive/v3/files') {
    const q = u.searchParams.get('q') || '';
    const found = [...d.files].filter(([, f]) => matches(f, q)).sort((a, b) => b[1].modified - a[1].modified);
    return res({ files: found.map(([id, f]) => meta(id, f)) });
  }
  const m = /^\/drive\/v3\/files\/([\w-]+)$/.exec(u.pathname);
  if (m) {
    const f = d.files.get(m[1]);
    if (!f) return res({ error: { message: 'File not found' } }, 404);
    if (u.searchParams.get('alt') !== 'media') return res(meta(m[1], f));
    const r = /bytes=(\d+)-(\d+)/.exec((init.headers || {}).Range || '');
    if (!r) return new Response(f.data, { status: 200 });
    return new Response(f.data.slice(Number(r[1]), Number(r[2]) + 1), { status: 206 });
  }
  return null;
}

const SECRET = 's'.repeat(40);
const FAR = Date.now() + 50 * 86400e3;
const ID = 'vid0001abc';
const DAY = addDays(todayIST(), 3);
let env;
let calls;
let platform;
let drive;

function resetEnv() {
  env = {
    ADMIN_KV: fakeKV(), VIDEO_SECRET: SECRET,
    YOUTUBE_CLIENT_ID: 'y', YOUTUBE_CLIENT_SECRET: 'y', INSTAGRAM_APP_ID: 'i', INSTAGRAM_APP_SECRET: 'i', INSTAGRAM_CONFIG_ID: 'cfg',
    LINKEDIN_CLIENT_ID: 'l', LINKEDIN_CLIENT_SECRET: 'l', X_CLIENT_ID: 'x', X_CLIENT_SECRET: 'x', OPENROUTER_API_KEY: 'or',
  };
  const kv = env.ADMIN_KV.m;
  kv.set('planner:board', JSON.stringify({ items: [{ id: ID, slug: 'foxconn', title: 'Why Foxconn builds AI servers', line: 'The line', status: 'Shot', post: DAY, shoot: '', platforms: ['YouTube', 'Instagram', 'LinkedIn', 'X'], notes: '', order: 1 }], updated: 1 }));
  kv.set('youtube:login', JSON.stringify({ refresh: 'r', token: 'yt', expiresAt: FAR, handle: '@me' }));
  kv.set('instagram:login', JSON.stringify({ token: 'ig', id: '1789', username: 'me', expiresAt: 0, renewedAt: Date.now() }));
  kv.set('linkedin:login', JSON.stringify({ token: 'li', person: 'urn:li:person:1', expiresAt: FAR, name: 'Me' }));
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
  if (line === 'POST graph.facebook.com/v23.0/1789/media') { platform.igBody = JSON.parse(init.body); return res({ id: 'cont1' }); }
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
let clock = Date.now() - 3600e3;
/** Kashish puts a finished video in the Edited folder. Returns its Drive id. */
function putEdited(name = 'foxconn.mp4', data = VIDEO, { type = 'video/mp4', parent = EDITED_ID } = {}) {
  const id = `1File${String(++drive.n).padStart(10, '0')}`;
  drive.files.set(id, { name, type, parents: [parent], data, modified: (clock += 1000) });
  return id;
}
const pickup = (id = ID) => api('POST', 'video/pickup', { id });
/** The usual start: the file is in the Edited folder and the site has looked. */
async function upload(data = VIDEO) {
  putEdited('foxconn.mp4', data);
  return pickup();
}
const driveFiles = () => [...drive.files.values()].filter((f) => f.type !== FOLDER);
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

/* ─── Finding the file in Drive ─── */
test('a file named after the note, in the Edited folder, is linked and the video marked Edited', async () => {
  const before = await api('GET', `video?id=${ID}`);
  assert.equal(before.body.pickup.expect, 'foxconn.mp4');
  assert.equal(before.body.video.file, null);
  const fid = putEdited('Foxconn.MP4');
  const r = await pickup();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const v = r.body.video;
  assert.equal(v.file.drive, fid);
  assert.equal(v.file.size, 10);
  assert.equal(v.file.type, 'video/mp4');
  assert.match(v.file.link, /^https:\/\/drive\.google\.com\/file\/d\/1File/);
  assert.equal(r.body.drive.connected, true);
  assert.equal(r.body.drive.folder, `https://drive.google.com/drive/folders/${EDITED_ID}`);
  assert.equal(v.captions.youtubeTitle, 'Why Foxconn builds AI servers', 'starts from the title, not empty');
  assert.equal(board().status, 'Edited');
  assert.deepEqual(JSON.parse(env.ADMIN_KV.m.get('drive:folder')), { root: ROOT_ID, edited: EDITED_ID });
  assert.ok(calls.every((c) => c.startsWith('GET ')), 'the site only reads Drive');
});

test('the newest file with the name wins; a replaced file is picked up; a removed one is unlinked', async () => {
  putEdited('foxconn.mp4');
  const newer = putEdited('foxconn.mov', VIDEO, { type: 'application/octet-stream' });
  await pickup();
  assert.equal(rec().file.drive, newer);
  assert.equal(rec().file.type, 'video/quicktime', 'type from the name when Drive has none');
  const newest = putEdited('foxconn.mp4', new Uint8Array(20));
  await pickup();
  assert.equal(rec().file.drive, newest);
  assert.equal(rec().file.size, 20);
  for (const [k, f] of drive.files) if (f.name.startsWith('foxconn')) drive.files.set(k, { ...f, trashed: true });
  const r = await pickup();
  assert.equal(r.body.video.file, null);
  assert.deepEqual(JSON.parse(env.ADMIN_KV.m.get('video:index'))[ID].file, false);
});

test('files elsewhere, other names, other types and big files are not linked', async () => {
  putEdited('foxconn.mp4', VIDEO, { parent: 'rawFolder00001' });
  putEdited('foxconn-final.mp4');
  putEdited('foxconn.txt', VIDEO, { type: 'text/plain' });
  let r = await pickup();
  assert.equal(r.body.video.file, null);
  assert.deepEqual(r.body.pickup.unmatched, ['foxconn-final.mp4']);
  putEdited('foxconn.mp4', { length: 400 * 1048576, slice: () => VIDEO });
  r = await pickup();
  assert.equal(r.body.video.file, null);
  assert.match(r.body.pickup.skipped, /over 300 MB/);
});

test('a video with no note, or sharing a note, goes by its id', async () => {
  const b = JSON.parse(env.ADMIN_KV.m.get('planner:board'));
  b.items.push({ ...b.items[0], id: 'vid0002abc', order: 2 });
  env.ADMIN_KV.m.set('planner:board', JSON.stringify(b));
  putEdited('foxconn.mp4');
  putEdited('vid0002abc.mp4');
  const r = await pickup();
  assert.equal(r.body.pickup.expect, `${ID}.mp4`);
  assert.equal(r.body.video.file, null, 'foxconn.mp4 could be either, so neither takes it');
  assert.equal((await api('GET', 'video?id=vid0002abc')).body.video.file.name, 'vid0002abc.mp4');
});

test('a scheduled video keeps its file, whatever happens in the folder', async () => {
  const at = await scheduled();
  const first = rec().file.drive;
  putEdited('foxconn.mp4', new Uint8Array(30));
  await pickup();
  assert.equal(rec().file.drive, first);
  assert.equal(rec().at, at);
});

test('the job looks in Drive every few minutes, and a Drive problem never stops it', async () => {
  putEdited('foxconn.mp4');
  await runTick(env, { now: Date.now() });
  assert.ok(rec().file, 'picked up by the job');
  putEdited('foxconn.mp4', new Uint8Array(20));
  await runTick(env, { now: Date.now() + 60e3 });
  assert.equal(rec().file.size, 10, 'not again within 4 minutes');
  await runTick(env, { now: Date.now() + 5 * 60e3 });
  assert.equal(rec().file.size, 20);
  drive.files.delete(EDITED_ID);
  const r = await runTick(env, { now: Date.now() + 10 * 60e3 });
  assert.deepEqual(r, { did: null, more: false });
  assert.match(JSON.parse(env.ADMIN_KV.m.get('drive:checked')).error, /no "Edited" folder/);
  assert.ok(rec().file, 'a failed look unlinks nothing');
  const p = await pickup();
  assert.equal(p.status, 404);
  assert.match(p.body.error, /no "Edited" folder inside "kashishkapoor\.com videos"/);
});

test('looking in Drive needs Google Drive connected', async () => {
  env.ADMIN_KV.m.delete('drive:login');
  putEdited('foxconn.mp4');
  const r = await pickup();
  assert.equal(r.body.video.file, null);
  assert.equal(r.body.ready.storage, false);
  assert.equal(r.body.drive.connected, false);
  assert.equal((await api('POST', 'video/pickup', { id: 'nope1234' })).status, 404);
});

test('the file plays and downloads from the admin, with ranges', async () => {
  await upload();
  const r = await api('GET', `video/file?id=${ID}`, undefined, { Range: 'bytes=2-4' });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('Content-Range'), 'bytes 2-4/10');
  const d = await api('GET', `video/file?id=${ID}&download=1`);
  assert.match(d.headers.get('Content-Disposition'), /foxconn\.mp4/);
});

test('the public file link needs a valid signature', async () => {
  await upload();
  const key = rec().file.drive;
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
  assert.match((await api('POST', 'video/schedule', { id: ID })).body.error, /Edited folder in Google Drive first, named foxconn\.mp4/);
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
  await assert.rejects(beforeRemove(env, [ID]), /unschedule/);
  // Nothing was sent by scheduling itself.
  assert.deepEqual(calls.filter((c) => !c.includes('openrouter') && !/\/drive\//.test(c)), []);
});

test('schedule checks the file is still in Drive', async () => {
  await upload();
  await api('POST', 'video/save', { id: ID, captions: CAPS });
  drive.files.delete(rec().file.drive);
  const r = await api('POST', 'video/schedule', { id: ID });
  assert.equal(r.status, 410);
  assert.equal(rec().at, 0);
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
  assert.match(platform.igBody.video_url, /^https:\/\/kashish-kapoor\.pages\.dev\/api\/video-file\?k=1File/);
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

test('removing a video from the planner forgets it; the file stays in Drive', async () => {
  await upload();
  await beforeRemove(env, [ID]);
  await dropVideo(env, ID);
  assert.equal(driveFiles().length, 1);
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
