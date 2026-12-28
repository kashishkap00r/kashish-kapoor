// node --test: carousels through the video calendar's API and posting job, against fake storage and
// fake platforms. Same calendar and Approve as videos; only the output differs.
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { videoRoute, runTick, fileRequest, xPost, oldThread } from './video-api.mjs';
import { addDays, todayIST, slotAt, DEFAULT_TIME, PREP_MS } from './video-core.mjs';

/* ─── Fakes ─── */
function fakeKV() {
  const m = new Map();
  return { m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}
const FAR = Date.now() + 50 * 86400e3;
const ORIGIN = 'https://kashish-kapoor.pages.dev';
const DAY = addDays(todayIST(), 3);
const SLOT = slotAt(DAY, DEFAULT_TIME);
const CLAUDE_CAPTION = 'Monsoon decides who repays a microloan. Swipe.';
let env, calls, platform, files, n;

function resetEnv() {
  env = {
    ADMIN_KV: fakeKV(), VIDEO_SECRET: 's'.repeat(40),
    YOUTUBE_CLIENT_ID: 'y', YOUTUBE_CLIENT_SECRET: 'y', INSTAGRAM_APP_ID: 'i', INSTAGRAM_APP_SECRET: 'i', INSTAGRAM_CONFIG_ID: 'cfg',
    LINKEDIN_CLIENT_ID: 'l', LINKEDIN_CLIENT_SECRET: 'l', X_CLIENT_ID: 'x', X_CLIENT_SECRET: 'x',
  };
  const kv = env.ADMIN_KV.m;
  kv.set('youtube:login', JSON.stringify({ refresh: 'r', token: 'yt', expiresAt: FAR, handle: '@me', channelId: 'UC1' }));
  kv.set('instagram:login', JSON.stringify({ token: 'ig', id: '1789', username: 'me', expiresAt: 0, renewedAt: Date.now() }));
  kv.set('linkedin:login', JSON.stringify({ token: 'li', person: 'urn:li:person:1', expiresAt: FAR, name: 'Me' }));
  kv.set('drive:login', JSON.stringify({ refresh: 'dr', token: 'dt', expiresAt: FAR, email: 'me@example.com' }));
  kv.set('x:login', JSON.stringify({ token: 'xt', refresh: 'xr', expiresAt: FAR, username: 'me' }));
}

async function fakeFetch(url, init = {}) {
  const u = new URL(url);
  const method = init.method || 'GET';
  const res = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', ...h } });
  const line = `${method} ${u.host}${u.pathname}`;
  calls.push(line);
  // Google Drive (read-only for the site)
  const d = /^\/drive\/v3\/files\/([\w-]+)$/.exec(u.pathname);
  if (d) {
    const f = files.get(d[1]);
    if (!f) return res({ error: { message: 'File not found' } }, 404);
    if (u.searchParams.get('alt') === 'media') return new Response(f.data);
    return res({ id: d[1], name: f.name, size: String(f.data.length), mimeType: f.type, trashed: !!f.trashed, parents: [] });
  }
  // Instagram
  if (line === 'POST graph.facebook.com/v23.0/1789/media') { const b = JSON.parse(init.body); platform.igMedia.push(b); return res({ id: b.media_type === 'CAROUSEL' ? 'car1' : `child${platform.igMedia.length}` }); }
  if (line === 'GET graph.facebook.com/v23.0/car1') return res({ status_code: platform.igReady ? 'FINISHED' : 'IN_PROGRESS' });
  if (line === 'POST graph.facebook.com/v23.0/1789/media_publish') return res({ id: 'media9' });
  if (line === 'GET graph.facebook.com/v23.0/media9') return res({ permalink: 'https://www.instagram.com/p/abc/' });
  // LinkedIn
  if (line === 'POST api.linkedin.com/rest/documents') return res({ value: { uploadUrl: 'https://upload.linkedin.example/doc', document: 'urn:li:document:3' } });
  if (u.host === 'upload.linkedin.example') return new Response('');
  if (line.startsWith('GET api.linkedin.com/rest/documents/')) return res({ status: 'AVAILABLE' });
  if (line === 'POST api.linkedin.com/rest/posts') { platform.liPost = JSON.parse(init.body); return new Response('', { status: 201, headers: { 'x-restli-id': 'urn:li:share:55' } }); }
  // X
  if (line === 'POST api.x.com/2/media/upload') return res({ data: { id: `xm${++n}` } });
  if (line === 'POST api.x.com/2/tweets') {
    if (platform.xBreakAt && platform.tweets.length + 1 === platform.xBreakAt) { platform.xBreakAt = 0; return res({ title: 'Service Unavailable' }, 503); }
    // An X that still takes only 4 pictures a post (as before 12 Nov 2026).
    if (platform.xMax4 && JSON.parse(init.body).media?.media_ids?.length > 4) return res({ detail: 'Your media IDs are invalid.' }, 400);
    if (platform.xShort && JSON.parse(init.body).text?.length > 280) return res({ detail: 'Your Tweet text is too long.' }, 403);
    platform.tweets.push(JSON.parse(init.body));
    return res({ data: { id: `t${platform.tweets.length}` } });
  }
  return res({ error: `unexpected ${line}` }, 500);
}

beforeEach(() => {
  resetEnv();
  calls = [];
  platform = { igMedia: [], tweets: [] };
  files = new Map();
  n = 0;
  mock.method(globalThis, 'fetch', fakeFetch);
  mock.method(console, 'error', () => {});
});
afterEach(() => mock.restoreAll());

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json' } });
async function api(method, route, body) {
  const [path, qs = ''] = route.split('?');
  const req = new Request(`${ORIGIN}/admin/api/${route}`, {
    method, headers: { Origin: ORIGIN, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  try {
    const r = await videoRoute(`${method} ${path}`, req, env, new URLSearchParams(qs), { json, readJson: (x) => x.json(), page: (t, x, s = 200) => new Response(`${t}: ${x}`, { status: s }), escHtml: String });
    return { status: r.status, body: (r.headers.get('Content-Type') || '').includes('json') ? await r.json() : await r.text(), headers: r.headers };
  } catch (e) {
    return { status: e.status || 500, body: { error: e.message } };
  }
}
const raw = (id) => JSON.parse(env.ADMIN_KV.m.get(`video:${id}`));
function addFile(name, type, data = new Uint8Array([1, 2, 3])) {
  const id = `1File${String(files.size + 1).padStart(10, '0')}`;
  files.set(id, { name, type, data });
  return id;
}
/** A carousel on DAY with one version from the laptop: `slides` JPEGs (+ an Instagram cut above 10) and a PDF. */
async function carousel({ slides = 11, square = false, x = null } = {}) {
  const r = await api('POST', 'video/fill', { day: DAY, noteSlug: '', title: 'Monsoon and microloans', brief: 'https://example.com/report and my angle', kind: 'carousel' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const id = r.body.video.id;
  const s = Array.from({ length: slides }, (_, i) => addFile(`${String(i + 1).padStart(2, '0')}.jpg`, 'image/jpeg'));
  const ig = slides > 10 ? s.filter((_, i) => i !== 8) : null; // slide 9 dropped for Instagram
  const pdf = addFile('carousel.pdf', 'application/pdf', new Uint8Array([37, 80, 68, 70]));
  const yt = square ? (ig || s).map((_, i) => addFile(`sq-${String(i + 1).padStart(2, '0')}.jpg`, 'image/jpeg', new Uint8Array([83, 81, i]))) : null;
  env.ADMIN_KV.m.set(`work:${id}`, JSON.stringify({ drafts: [{ v: 1, driveId: pdf, slides: s, ig, yt, x, caption: CLAUDE_CAPTION, at: 1 }] }));
  return { id, slides: s, ig, yt, pdf };
}
async function runUntilQuiet(now) {
  const did = [];
  for (let i = 0; i < 30; i++) {
    const r = await runTick(env, { now });
    if (r.did) did.push(`${r.did.platform}:${r.did.step}:${r.did.state}`);
    if (!r.more) break;
  }
  return did;
}

/* ─── The day ─── */
test('fill makes a carousel day; the card shows Claude\'s caption, the slide counts, and no script', async () => {
  const { id } = await carousel();
  assert.equal(raw(id).kind, 'carousel');
  const r = await api('GET', `video?id=${id}`);
  assert.equal(r.body.video.kind, 'carousel');
  assert.equal(r.body.video.caption, CLAUDE_CAPTION);
  assert.equal(r.body.word, 'approve');
  assert.deepEqual(r.body.work.drafts, [{ v: 1, at: 1, slides: 11, ig: 10, yt: 0, dropped: [9] }]);
  assert.equal(r.body.work.script, null);
  // A plain fill (no kind) is still a video.
  const v = await api('POST', 'video/fill', { day: addDays(DAY, 1), noteSlug: 'foxconn', title: 'Foxconn' });
  assert.equal(raw(v.body.video.id).kind, 'video');
});

test('the laptop\'s problem note shows on the card', async () => {
  const { id } = await carousel();
  const w = JSON.parse(env.ADMIN_KV.m.get(`work:${id}`));
  env.ADMIN_KV.m.set(`work:${id}`, JSON.stringify({ drafts: [], problem: { text: 'Could not open the link', final: true, at: 5 } }));
  const r = await api('GET', `video?id=${id}`);
  assert.deepEqual(r.body.video.problem, { text: 'Could not open the link', final: true, at: 5 });
  assert.equal(r.body.word, 'stuck');
  assert.ok(w);
});

test('slides and the PDF are served with their own types; a slide that is not there is not found', async () => {
  const { id } = await carousel();
  let r = await api('GET', `video/file?id=${id}&v=1&slide=3`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff');
  r = await api('GET', `video/file?id=${id}&v=1&ig=10`);
  assert.equal(r.headers.get('Content-Type'), 'image/jpeg');
  r = await api('GET', `video/file?id=${id}&v=1`);
  assert.equal(r.headers.get('Content-Type'), 'application/pdf');
  for (const q of ['slide=12', 'ig=11', 'slide=0', 'slide=x']) assert.equal((await api('GET', `video/file?id=${id}&v=1&${q}`)).status, 404, q);
});

/* ─── Approve ─── */
test('approve takes Claude\'s caption when he wrote none, needs no YouTube title, and keeps the slides', async () => {
  const { id, slides, ig, pdf } = await carousel();
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const v = raw(id);
  assert.equal(v.caption, CLAUDE_CAPTION);
  assert.deepEqual(v.approved.slides, slides);
  assert.deepEqual(v.approved.ig, ig);
  assert.equal(v.file.drive, pdf);
  assert.equal(v.file.type, 'application/pdf');
  // YouTube is his to post by hand: a carousel only ever waits on Instagram, LinkedIn and X.
  assert.deepEqual(Object.keys(v.posts), ['Instagram', 'LinkedIn', 'X']);
  assert.deepEqual(Object.values(v.posts).map((p) => p.state), ['waiting', 'waiting', 'waiting']);
});

test('approve: YouTube not connected does not matter; Instagram, LinkedIn or X not connected refuses', async () => {
  env.ADMIN_KV.m.delete('youtube:login');
  const { id } = await carousel();
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(raw(id).posts.YouTube, undefined);
  await api('POST', 'video/takeback', { id });
  env.ADMIN_KV.m.delete('x:login');
  const r2 = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r2.status, 409);
  assert.match(r2.body.error, /Connect X/);
});

test('approve refuses when a slide was deleted from Drive', async () => {
  const { id, slides } = await carousel();
  files.get(slides[4]).trashed = true;
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /slide was deleted/);
});

/* ─── The posting job ─── */
test('the job: uploads before the slot, posts everywhere at the slot, once each', async () => {
  const { id } = await carousel();
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  // Before the upload window: nothing to do.
  let did = await runUntilQuiet(SLOT - PREP_MS - 3600e3);
  assert.deepEqual(did, []);
  // Inside the upload window (PREP_MS before): Instagram gets the 10-slide cut, LinkedIn the PDF, X all 11 slides.
  did = await runUntilQuiet(SLOT - PREP_MS + 60e3);
  assert.deepEqual(did, ['Instagram:start:staged', 'LinkedIn:start:staged', 'X:start:staged']);
  const children = platform.igMedia.filter((b) => b.is_carousel_item);
  assert.equal(children.length, 10);
  assert.equal(platform.igMedia.at(-1).media_type, 'CAROUSEL');
  assert.equal(platform.igMedia.at(-1).caption, CLAUDE_CAPTION);
  assert.equal(platform.igMedia.at(-1).children.split(',').length, 10);
  assert.equal(calls.filter((c) => c === 'POST api.x.com/2/media/upload').length, 11);
  // The signed link Instagram got serves a JPEG.
  const served = await fileRequest(new Request(children[0].image_url), env);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('Content-Type'), 'image/jpeg');
  // Nothing public before the slot.
  platform.igReady = true;
  did = await runUntilQuiet(SLOT - 60e3);
  assert.ok(!calls.some((c) => /media_publish|rest\/posts|2\/tweets|youtube/.test(c)));
  // At the slot: each posts once.
  did = await runUntilQuiet(SLOT + 60e3);
  assert.deepEqual(did.sort(), ['Instagram:check:posted', 'LinkedIn:check:posted', 'X:check:posted']);
  // X: ONE post with all 11 slides and the caption (X takes 20 pictures a post).
  assert.deepEqual(platform.tweets.map((t) => t.media.media_ids.length), [11]);
  assert.equal(platform.tweets[0].text, CLAUDE_CAPTION);
  assert.equal(platform.tweets[0].reply, undefined);
  // LinkedIn: the PDF as a document post, with the X post's words. YouTube: nothing, ever.
  assert.equal(platform.liPost.content.media.id, 'urn:li:document:3');
  assert.equal(platform.liPost.commentary, platform.tweets[0].text);
  assert.ok(!calls.some((c) => c.includes('youtube')), 'nothing sent to YouTube');
  assert.equal((await api('GET', `video?id=${id}`)).body.word, 'posted');
  assert.deepEqual(await runUntilQuiet(SLOT + 3600e3), []);
});

test('the square copies are kept for his own YouTube post: shown and served, never posted', async () => {
  const { id, yt } = await carousel({ square: true });
  assert.deepEqual((await api('GET', `video?id=${id}`)).body.work.drafts[0].yt, 10);
  let r = await api('GET', `video/file?id=${id}&v=1&yt=1`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'image/jpeg');
  for (const q of ['yt=11', 'yt=0']) assert.equal((await api('GET', `video/file?id=${id}&v=1&${q}`)).status, 404, q);
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  assert.deepEqual(raw(id).approved.yt, yt);
  platform.igReady = true;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  assert.ok(!calls.some((c) => c.includes('youtube')), 'nothing sent to YouTube');
  // Instagram still got the 4:5 cut, never a square.
  assert.equal(platform.igMedia.filter((b) => b.is_carousel_item).length, 10);
  assert.ok(!platform.igMedia.some((b) => yt.some((q) => String(b.image_url || '').includes(q))));
  assert.equal((await api('GET', `video?id=${id}`)).body.word, 'posted');
});

test('a square deleted from Drive does not stop Approve (nothing posts it)', async () => {
  const { id, yt } = await carousel({ square: true });
  files.get(yt[2]).trashed = true;
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('the job: a carousel approved before the change, still waiting on YouTube, lets it go without sending anything', async () => {
  const { id } = await carousel({ slides: 8 });
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  const old = raw(id);
  old.posts = { YouTube: { state: 'waiting' }, ...old.posts };
  env.ADMIN_KV.m.set(`video:${id}`, JSON.stringify(old));
  platform.igReady = true;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  const v = raw(id);
  assert.equal(v.posts.YouTube.state, 'skipped');
  assert.match(v.posts.YouTube.error, /yourself/);
  assert.ok(!calls.some((c) => c.includes('youtube')), 'nothing sent to YouTube');
  assert.equal(platform.igMedia.filter((b) => b.is_carousel_item).length, 8, '10 or fewer slides: all of them go to Instagram');
  assert.deepEqual(platform.tweets.map((t) => t.media.media_ids.length), [8]);
  assert.equal((await api('GET', `video?id=${id}`)).body.word, 'posted');
});

test('the job: if X refuses 11 pictures in one post, the carousel goes as the old thread of 4s', async () => {
  const { id } = await carousel();
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  platform.igReady = true;
  platform.xMax4 = true;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  const v = raw(id);
  assert.equal(v.posts.X.state, 'posted');
  assert.equal(v.posts.X.stage.mode, 'thread4');
  assert.deepEqual(platform.tweets.map((t) => [t.text, t.media.media_ids.length]), [[CLAUDE_CAPTION, 4], ['2/3', 4], ['3/3', 3]]);
  assert.equal(platform.tweets[1].reply.in_reply_to_tweet_id, 't1');
  assert.equal(calls.filter((c) => c === 'POST api.x.com/2/media/upload').length, 11, 'no second upload');
});

test('the job: a long X post X turns down (no X Premium) fails with the reason, and no thread of 4s goes out', async () => {
  const { id } = await carousel({ x: [{ n: 11, text: 'Long words. '.repeat(60).trim() }] });
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  platform.igReady = true;
  platform.xShort = true;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  const v = raw(id);
  assert.equal(v.posts.X.state, 'failed');
  assert.match(v.posts.X.error, /Long posts need X Premium/);
  assert.equal(platform.tweets.length, 0);
});

test('the job: a fallback thread that breaks midway fails, and Retry carries it on without reposting', async () => {
  const { id } = await carousel();
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  platform.igReady = true;
  platform.xMax4 = true;
  platform.xBreakAt = 2;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  let v = raw(id);
  assert.equal(v.posts.X.state, 'failed');
  assert.equal(platform.tweets.length, 1);
  assert.equal((await api('GET', `video?id=${id}`)).body.word, 'retry');
  assert.equal((await api('POST', 'video/retry', { id })).status, 200);
  assert.equal(raw(id).posts.X.state, 'staged');
  await runUntilQuiet(SLOT + 120e3);
  v = raw(id);
  assert.equal(v.posts.X.state, 'posted');
  assert.equal(platform.tweets.length, 3, 'the first post went out once');
  assert.equal(platform.tweets[1].reply.in_reply_to_tweet_id, 't1');
  assert.equal(calls.filter((c) => c === 'POST api.x.com/2/media/upload').length, 11, 'no second upload');
});

test('the job: X down for the one post fails with nothing out, and Retry sends the one post', async () => {
  const { id } = await carousel();
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  platform.igReady = true;
  platform.xBreakAt = 1;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  assert.equal(raw(id).posts.X.state, 'failed');
  assert.equal(platform.tweets.length, 0, 'a 503 is not a picture refusal: no fallback thread');
  assert.equal((await api('POST', 'video/retry', { id })).status, 200);
  // Nothing went out, so Retry starts over: upload, then post on the next run.
  await runUntilQuiet(SLOT + 120e3);
  await runUntilQuiet(SLOT + 240e3);
  assert.equal(raw(id).posts.X.state, 'posted');
  assert.deepEqual(platform.tweets.map((t) => t.media.media_ids.length), [11]);
});

test('oldThread splits one post into tweets of 4, the words on the first', () => {
  const post = { text: 'cap', mediaIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] };
  assert.deepEqual(oldThread(post).map((t) => [t.text, t.mediaIds.length]), [['cap', 4], ['2/3', 4], ['3/3', 1]]);
  assert.deepEqual(oldThread({ text: 'c', mediaIds: [1, 2, 3, 4] }).map((t) => t.mediaIds.length), [4]);
});

test('Not yet with no draft is refused, unless the laptop gave up: then a v0 note restarts it', async () => {
  const { id } = await carousel();
  env.ADMIN_KV.m.set(`work:${id}`, JSON.stringify({ drafts: [] }));
  assert.equal((await api('POST', 'video/notyet', { id, v: 0, note: 'Use this link' })).status, 409);
  env.ADMIN_KV.m.set(`work:${id}`, JSON.stringify({ drafts: [], problem: { text: 'Link blocked', final: true, at: 1 } }));
  const r = await api('POST', 'video/notyet', { id, v: 0, note: 'Use this link' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(raw(id).notYet.map((n) => [n.v, n.note]), [[0, 'Use this link']]);
});

/* ─── The X post: every slide, his words, until X posts ─── */
const CLAUDE_X = [{ n: 11, text: 'Microlenders fixed their bad loans. A weak monsoon could undo it.' }];
const tweetsOut = () => platform.tweets.map((t) => [t.text, t.media.media_ids.length]);

test('Claude\'s X post shows on the card and goes out as written: every slide, its words', async () => {
  const { id } = await carousel({ x: CLAUDE_X });
  const r = await api('GET', `video?id=${id}`);
  assert.deepEqual(r.body.x, { v: 1, thread: CLAUDE_X, by: 'claude', first: CLAUDE_CAPTION, open: true });
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  platform.igReady = true;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  assert.deepEqual(tweetsOut(), [[CLAUDE_X[0].text, 11]]);
});

test('an older thread from Claude goes out as one post with its first tweet\'s words', async () => {
  const old = [{ n: 3, text: 'The hook.' }, { n: 4, text: 'Why.' }, { n: 4, text: 'Watch.' }];
  const { id } = await carousel({ x: old });
  assert.deepEqual((await api('GET', `video?id=${id}`)).body.x.thread, [{ n: 11, text: 'The hook.' }]);
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  platform.igReady = true;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  await runUntilQuiet(SLOT + 60e3);
  assert.deepEqual(tweetsOut(), [['The hook.', 11]]);
});

test('his words before Approve: checked, and kept for this version only', async () => {
  const { id } = await carousel({ x: CLAUDE_X });
  const mine = [{ n: 11, text: 'My own words.' }];
  let r = await api('POST', 'video/xthread', { id, v: 1, thread: mine });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.x.by, 'you');
  assert.deepEqual((await api('GET', `video?id=${id}`)).body.x.thread, mine);
  // Refusals: a post that misses slides, a thread, over LinkedIn's 3,000, an old version. A long post is fine (X Premium).
  assert.equal((await api('POST', 'video/xthread', { id, v: 1, thread: [{ n: 11, text: 'x'.repeat(1500) }] })).status, 200);
  r = await api('POST', 'video/xthread', { id, v: 1, thread: [{ n: 8, text: 'a' }] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /carry all 11 slides/);
  assert.equal((await api('POST', 'video/xthread', { id, v: 1, thread: [{ n: 4, text: '' }, { n: 4, text: '' }, { n: 3, text: '' }] })).status, 400);
  r = await api('POST', 'video/xthread', { id, v: 1, thread: [{ n: 11, text: 'x'.repeat(3001) }] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /over 3,000 characters \(LinkedIn's limit\)/);
  assert.equal((await api('POST', 'video/xthread', { id, v: 2, thread: mine })).status, 409);
  assert.equal((await api('POST', 'video/xthread', { id, v: 1, thread: mine })).status, 200);
  assert.deepEqual((await api('GET', `video?id=${id}`)).body.x.thread, mine, 'a refused save changes nothing');
  // A new version from the laptop: his v1 words no longer count; Claude's v2 post shows.
  const work = JSON.parse(env.ADMIN_KV.m.get(`work:${id}`));
  const v2 = { ...work.drafts[0], v: 2, x: [{ n: 11, text: 'v2 words' }] };
  env.ADMIN_KV.m.set(`work:${id}`, JSON.stringify({ drafts: [...work.drafts, v2] }));
  r = await api('GET', `video?id=${id}`);
  assert.equal(r.body.x.v, 2);
  assert.equal(r.body.x.by, 'claude');
});

test('approve refuses an X and LinkedIn post over LinkedIn\'s 3,000', async () => {
  const { id } = await carousel({ x: [{ n: 11, text: 'y'.repeat(3001) }] });
  const r = await api('POST', 'video/approve', { id, v: 1 });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /The X and LinkedIn post is over 3,000/);
});
test('approve takes a long X and LinkedIn post (X Premium)', async () => {
  const { id } = await carousel({ x: [{ n: 11, text: 'y '.repeat(700).trim() }] });
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
});

test('after Approve the words can change until X posts; nothing is uploaded again', async () => {
  const { id } = await carousel({ x: CLAUDE_X });
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  platform.igReady = true;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  assert.equal(raw(id).posts.X.state, 'staged');
  const uploads = calls.filter((c) => c === 'POST api.x.com/2/media/upload').length;
  assert.equal(uploads, 11);
  let r = await api('POST', 'video/xthread', { id, v: 1, thread: [{ n: 11, text: 'Changed after Approve.' }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.x.open, true);
  // The record the posting job writes is untouched: the words live in their own key.
  assert.equal(raw(id).posts.X.state, 'staged');
  await runUntilQuiet(SLOT + 60e3);
  assert.equal(calls.filter((c) => c === 'POST api.x.com/2/media/upload').length, uploads, 'no new uploads');
  assert.deepEqual(tweetsOut(), [['Changed after Approve.', 11]]);
  assert.equal(platform.liPost.commentary, 'Changed after Approve.', 'LinkedIn posts the same words as X');
  // Out on X: it stays as it is.
  r = await api('GET', `video?id=${id}`);
  assert.equal(r.body.x.open, false);
  r = await api('POST', 'video/xthread', { id, v: 1, thread: CLAUDE_X });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /started going out on X/);
});

test('the X words go to LinkedIn too, so they stop changing once LinkedIn has posted', async () => {
  const { id } = await carousel({ x: CLAUDE_X });
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  const rec = raw(id);
  rec.posts.LinkedIn = { state: 'posted', url: 'https://linkedin.example/p', at: SLOT };
  env.ADMIN_KV.m.set(`video:${id}`, JSON.stringify(rec));
  assert.equal((await api('GET', `video?id=${id}`)).body.x.open, false);
  const r = await api('POST', 'video/xthread', { id, v: 1, thread: [{ n: 11, text: 'Too late.' }] });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /X or LinkedIn/);
});

test('emptying a carousel day drops his X words too; a video has none', async () => {
  const { id } = await carousel({ x: CLAUDE_X });
  assert.equal((await api('POST', 'video/xthread', { id, v: 1, thread: CLAUDE_X })).status, 200);
  assert.ok(env.ADMIN_KV.m.has(`xthread:${id}`));
  assert.equal((await api('POST', 'video/clear', { id })).status, 200);
  assert.ok(!env.ADMIN_KV.m.has(`xthread:${id}`));
  const v = await api('POST', 'video/fill', { day: addDays(DAY, 1), noteSlug: '', title: 'A video', brief: 'angle' });
  assert.equal((await api('POST', 'video/xthread', { id: v.body.video.id, v: 1, thread: CLAUDE_X })).status, 409);
  assert.equal((await api('GET', `video?id=${v.body.video.id}`)).body.x, undefined);
});

test('xPost: every picture in one post, with his words, else Claude\'s, else the caption', () => {
  const ids = Array.from({ length: 11 }, (_, i) => `m${i + 1}`);
  const a = { v: 1, slides: ids, x: CLAUDE_X };
  assert.deepEqual(xPost(null, a, ids, 'cap'), { text: CLAUDE_X[0].text, mediaIds: ids });
  assert.deepEqual(xPost({ v: 1, thread: [{ n: 11, text: 'mine' }] }, a, ids, 'cap').text, 'mine');
  assert.deepEqual(xPost(null, { ...a, x: null }, ids, 'cap').text, 'cap');
});

test('an Instagram cut drawn as its own files: the card still says which slide it drops', async () => {
  const { id, slides, pdf } = await carousel();
  const own = Array.from({ length: 10 }, (_, i) => addFile(`ig-${i + 1}.jpg`, 'image/jpeg'));
  env.ADMIN_KV.m.set(`work:${id}`, JSON.stringify({ drafts: [{ v: 1, driveId: pdf, slides, ig: own, igSlides: [1, 2, 3, 4, 5, 6, 7, 8, 10, 11], caption: CLAUDE_CAPTION, at: 1 }] }));
  assert.deepEqual((await api('GET', `video?id=${id}`)).body.work.drafts[0].dropped, [9]);
  assert.equal((await api('POST', 'video/approve', { id, v: 1 })).status, 200);
  platform.igReady = true;
  await runUntilQuiet(SLOT - PREP_MS + 60e3);
  // Instagram fetches its own drawings, not the 4:5 slides.
  const items = platform.igMedia.filter((b) => b.is_carousel_item).map((b) => b.image_url);
  assert.equal(items.length, 10);
  assert.ok(items.every((u) => own.some((o) => u.includes(o))));
});
