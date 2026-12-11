// node --test: the admin API against a fake GitHub + fake Cloudflare Access.
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { handle, blockedHost, readPreview, _resetAccessCache } from './notes-api.mjs';
import { NOTE, GOOD } from './script-fixture.mjs';

const ENV = { CF_ACCESS_TEAM: 'team', CF_ACCESS_AUD: 'aud-1', GITHUB_TOKEN: 't', GITHUB_REPO: 'me/site', OWNER_EMAIL: 'me@example.com' };
const ORIGIN = 'https://kashishkapoor.com';
const b64url = (buf) => Buffer.from(buf).toString('base64url');

/* ─── Fake Access: a real RS256 key pair ─── */
const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' };
async function token(over = {}, kid = 'k1') {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'RS256', kid }));
  const p = b64url(JSON.stringify({ aud: ['aud-1'], iss: 'https://team.cloudflareaccess.com', exp: now + 600, email: 'me@example.com', ...over }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(sig)}`;
}

/* ─── Fake GitHub (in memory) ─── */
let gh;
const hash = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return `h${(h >>> 0).toString(16)}`; };
function resetGitHub() {
  gh = { files: new Map(), head: 'c0', commits: { c0: { tree: 't0' } }, trees: {}, n: 0, raceOnce: false, runs: [], calls: [], refs: [] };
}
function putFile(path, text) { gh.files.set(path, { text, sha: hash(text) }); }

async function fakeGitHub(url, init) {
  const u = new URL(url);
  const path = decodeURIComponent(u.pathname.replace('/repos/me/site', ''));
  const method = init?.method || 'GET';
  const body = init?.body ? JSON.parse(init.body) : null;
  gh.calls.push(`${method} ${path}`);
  const res = (data, status = 200) => new Response(JSON.stringify(data), { status });
  if (method === 'GET' && path === '/git/ref/heads/main') return res({ object: { sha: gh.head } });
  if (method === 'GET' && path.startsWith('/git/commits/')) return res({ tree: { sha: `tree-${path.split('/').pop()}` } });
  if (method === 'GET' && path.startsWith('/contents/')) {
    const p = path.slice('/contents/'.length);
    gh.refs.push(u.searchParams.get('ref'));
    const f = gh.files.get(p);
    if (f && init?.headers?.Accept === 'application/vnd.github.raw') return new Response(f.text ?? '');
    if (f) return res({ path: p, sha: f.sha, content: Buffer.from(f.text ?? '', 'utf8').toString('base64') });
    const kids = [...gh.files.entries()].filter(([k]) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes('/'));
    return kids.length ? res(kids.map(([k, v]) => ({ name: k.split('/').pop(), path: k, sha: v.sha }))) : res({ message: 'Not Found' }, 404);
  }
  if (method === 'GET' && path.startsWith('/git/trees/')) {
    const [ref, dir] = path.slice('/git/trees/'.length).split(/:(.*)/s);
    gh.refs.push(ref);
    const kids = [...gh.files.entries()].filter(([k]) => k.startsWith(`${dir}/`) && !k.slice(dir.length + 1).includes('/'));
    return kids.length ? res({ tree: kids.map(([k, v]) => ({ path: k.split('/').pop(), type: 'blob', sha: v.sha })), truncated: false }) : res({ message: 'Not Found' }, 404);
  }
  if (method === 'POST' && path === '/git/blobs') { const sha = `b${++gh.n}`; gh.blobs = { ...gh.blobs, [sha]: body.content }; return res({ sha }); }
  if (method === 'POST' && path === '/git/trees') { const sha = `t${++gh.n}`; gh.trees[sha] = body; return res({ sha }); }
  if (method === 'POST' && path === '/git/commits') { const sha = `c${++gh.n}`; gh.commits[sha] = body; return res({ sha }); }
  if (method === 'PATCH' && path === '/git/refs/heads/main') {
    const c = gh.commits[body.sha];
    if (gh.raceOnce) { gh.raceOnce = false; gh.head = `c${++gh.n}`; return res({ message: 'Update is not a fast forward' }, 422); }
    if (c.parents[0] !== gh.head) return res({ message: 'Update is not a fast forward' }, 422);
    for (const e of gh.trees[c.tree].tree) {
      if (e.sha === null) gh.files.delete(e.path);
      else if (e.content !== undefined) putFile(e.path, e.content);
      else gh.files.set(e.path, { text: `<binary ${e.sha}>`, sha: e.sha });
    }
    gh.head = body.sha;
    return res({ object: { sha: body.sha } });
  }
  if (method === 'GET' && path === '/actions/runs') return res({ workflow_runs: gh.runs.filter((r) => r.head_sha === u.searchParams.get('head_sha')) });
  throw new Error(`fake GitHub: unhandled ${method} ${path}`);
}

let web = {};
let certs; // what Cloudflare Access serves as its signing keys
beforeEach(() => {
  resetGitHub();
  _resetAccessCache();
  web = {};
  certs = { keys: [jwk], fetches: 0 };
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s === 'https://team.cloudflareaccess.com/cdn-cgi/access/certs') { certs.fetches++; return new Response(JSON.stringify({ keys: certs.keys })); }
    if (s.startsWith('https://api.github.com/')) return fakeGitHub(s, init);
    if (s.startsWith('https://api.x.com/')) return fakeX(s, init);
    if (s.startsWith('https://graph.threads.com/') || s.startsWith('https://graph.threads.net/')) return fakeThreads(s, init);
    if (s.startsWith('https://api.anthropic.com/')) return fakeClaude(s, init);
    if (s.startsWith('https://openrouter.ai/')) return fakeOpenRouter(s, init);
    if (s.startsWith('https://api.linkedin.com/') || s.startsWith('https://www.linkedin.com/oauth/') || s.startsWith('https://upload.linkedin.test/')) return fakeLinkedIn(s, init);
    if (web[s]) return web[s]();
    throw new Error(`unexpected fetch ${s}`);
  };
});

async function call(route, { method = 'GET', body, auth = true, headers = {}, env = ENV } = {}) {
  const h = new Headers({ ...headers });
  if (auth) h.set('Cf-Access-Jwt-Assertion', typeof auth === 'string' ? auth : await token());
  if (body !== undefined) { h.set('Content-Type', 'application/json'); if (!h.has('Origin')) h.set('Origin', ORIGIN); }
  const [r, qs] = route.split('?');
  const req = new Request(`${ORIGIN}/admin/api/${route}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await handle(req, env, r);
  const type = res.headers.get('Content-Type') || '';
  return { status: res.status, data: type.includes('json') ? await res.json() : await res.arrayBuffer(), headers: res.headers };
}

const DATE = '2026-12-08T09:41:00+05:30';
const note = (over = {}) => ({ mode: 'create', slug: 'quick-commerce', date: DATE, frontmatter: { title: 'Quick commerce' }, body: 'The moat is real estate.', ...over });
const WEBP_B64 = Buffer.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]).toString('base64');

/* ─── Login gate ─── */

test('no login, bad login, wrong app, other person: refused before anything runs', async () => {
  assert.equal((await call('notes', { auth: false })).status, 401);
  assert.equal((await call('notes', { auth: 'a.b.c' })).status, 401);
  assert.equal((await call('notes', { auth: await token({ aud: ['other'] }) })).status, 401);
  assert.equal((await call('notes', { auth: await token({ exp: 1 }) })).status, 401);
  assert.equal((await call('notes', { auth: await token({ iss: 'https://evil.cloudflareaccess.com' }) })).status, 401);
  assert.equal((await call('notes', { auth: await token({}, 'unknown-kid') })).status, 401);
  assert.equal((await call('notes', { auth: await token({ email: 'someone@else.com' }) })).status, 403);
  const forged = (await token()).replace(/\.[^.]+$/, `.${b64url(new Uint8Array(256))}`);
  assert.equal((await call('notes', { auth: forged })).status, 401);
  assert.equal(gh.calls.length, 0, 'GitHub never called');
});

test('missing settings fail closed', async () => {
  const req = new Request(`${ORIGIN}/admin/api/notes`, { headers: { 'Cf-Access-Jwt-Assertion': await token() } });
  const res = await handle(req, { ...ENV, CF_ACCESS_AUD: '' }, 'notes');
  assert.equal(res.status, 500);
  const open = await handle(req.clone(), { ...ENV, OWNER_EMAIL: undefined }, 'notes');
  assert.equal(open.status, 500, 'no owner set means nobody gets in, not everybody');
  assert.equal(gh.calls.length, 0);
});

test('keys rotate: an unknown key id refetches the certs, at most once a minute', async () => {
  mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  try {
    certs.keys = [{ ...jwk, kid: 'old' }];
    assert.equal((await call('notes', { auth: await token() })).status, 401, 'k1 not published yet');
    for (let i = 0; i < 5; i++) await call('notes', { auth: await token({}, `junk-${i}`) });
    assert.equal(certs.fetches, 1, 'junk key ids do not each cost a fetch');
    certs.keys = [jwk];
    mock.timers.tick(61_000);
    assert.equal((await call('notes')).status, 200, 'after rotation the new key is picked up');
    assert.equal(certs.fetches, 2);
  } finally { mock.timers.reset(); }
});

test('a body that is not JSON is a 400, before GitHub is touched', async () => {
  const req = new Request(`${ORIGIN}/admin/api/publish`, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': await token(), 'Content-Type': 'application/json', Origin: ORIGIN }, body: '{not json' });
  assert.equal((await handle(req, ENV, 'publish')).status, 400);
  assert.equal(gh.calls.length, 0);
});

test('GitHub refusing the token says to make a new one', async () => {
  globalThis.fetch = async (url) => String(url).includes('cloudflareaccess') ? new Response(JSON.stringify({ keys: [jwk] })) : new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
  const r = await call('notes');
  assert.equal(r.status, 502);
  assert.match(r.data.error, /GITHUB_TOKEN/);
});

test('writes must be same-origin JSON', async () => {
  assert.equal((await call('publish', { method: 'POST', body: note(), headers: { Origin: 'https://evil.com' } })).status, 403);
  const req = new Request(`${ORIGIN}/admin/api/publish`, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': await token(), 'Content-Type': 'text/plain' }, body: JSON.stringify(note()) });
  assert.equal((await handle(req, ENV, 'publish')).status, 415);
  assert.equal(gh.calls.length, 0);
});

/* ─── Publish ─── */

test('create commits the note at a path built by the server', async () => {
  const r = await call('publish', { method: 'POST', body: { ...note(), path: '../../.github/workflows/x.yml' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.path, 'src/content/notes/2026-12-08-quick-commerce.md');
  assert.ok(r.data.commit && r.data.sha);
  assert.deepEqual([...gh.files.keys()], ['src/content/notes/2026-12-08-quick-commerce.md']);
  assert.match(gh.files.get(r.data.path).text, /^---\ntitle: "Quick commerce"\ndate: "2026-12-08T09:41:00\+05:30"\n---\n\nThe moat is real estate.\n$/);
});

test('create: identical retry is 200, a different note at the same address is 409', async () => {
  await call('publish', { method: 'POST', body: note() });
  const again = await call('publish', { method: 'POST', body: note() });
  assert.equal(again.status, 200);
  assert.equal(again.data.unchanged, true);
  const clash = await call('publish', { method: 'POST', body: note({ body: 'Different take', date: '2026-12-09T10:00:00+05:30' }) });
  assert.equal(clash.status, 409);
});

test('empty optional fields from the form are dropped, not refused', async () => {
  const r = await call('publish', { method: 'POST', body: note({ frontmatter: { title: 'Q', topics: [], quote: { text: 'Words.', by: '', url: '' }, link: { url: 'https://a.com/x', title: '', site: '' } } }) });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const md = gh.files.get(r.data.path).text;
  assert.match(md, /quote: \{"text":"Words."\}/);
  assert.match(md, /link: \{"url":"https:\/\/a.com\/x"\}/);
  assert.doesNotMatch(md, /topics/);
});

test('bad input is refused before GitHub is touched', async () => {
  for (const [body, status] of [
    [note({ slug: 'kind' }), 400],
    [note({ slug: 'Bad Slug' }), 400],
    [note({ mode: 'upsert' }), 400],
    [note({ frontmatter: { title: '' } }), 422],
    [note({ frontmatter: { title: 'x', link: { url: 'javascript:alert(1)' } } }), 422],
    [note({ files: [{ name: '../evil.webp', base64: WEBP_B64 }] }), 400],
    [note({ files: [{ name: '1.webp', base64: Buffer.from('<script>').toString('base64') }] }), 400],
  ]) {
    const r = await call('publish', { method: 'POST', body });
    assert.equal(r.status, status, `${JSON.stringify(body).slice(0, 80)} → ${JSON.stringify(r.data)}`);
  }
  assert.equal(gh.calls.length, 0);
});

test('pictures are committed under the note media folder, and must be uploaded', async () => {
  const fm = { title: 'Chart', images: [{ src: '/notes/media/quick-commerce/1.webp', alt: 'A chart', w: 1600, h: 900 }] };
  const missing = await call('publish', { method: 'POST', body: note({ frontmatter: fm }) });
  assert.equal(missing.status, 400);
  const ok = await call('publish', { method: 'POST', body: note({ frontmatter: fm, files: [{ name: '1.webp', base64: WEBP_B64 }] }) });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.ok(gh.files.has('public/notes/media/quick-commerce/1.webp'));
});

test('update needs the current sha; identical content is a no-op', async () => {
  const created = await call('publish', { method: 'POST', body: note() });
  const stale = await call('publish', { method: 'POST', body: note({ mode: 'update', sha: 'old', body: 'New' }) });
  assert.equal(stale.status, 409);
  const same = await call('publish', { method: 'POST', body: note({ mode: 'update', sha: created.data.sha }) });
  assert.equal(same.status, 200);
  assert.equal(same.data.unchanged, true);
  const edited = await call('publish', { method: 'POST', body: note({ mode: 'update', sha: created.data.sha, frontmatter: { title: 'Quick commerce', syndication: { linkedin: 'https://www.linkedin.com/posts/x' } } }) });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.match(gh.files.get(edited.data.path).text, /syndication: \{"linkedin":"https:\/\/www.linkedin.com\/posts\/x"\}/);
  assert.notEqual(edited.data.sha, created.data.sha);
});

test('removing a photo takes the file off the site too', async () => {
  const two = { title: 'Chart', images: [1, 2].map((n) => ({ src: `/notes/media/quick-commerce/${n}.webp`, alt: 'A', w: 2, h: 1 })) };
  const created = await call('publish', { method: 'POST', body: note({ frontmatter: two, files: [1, 2].map((n) => ({ name: `${n}.webp`, base64: WEBP_B64 })) }) });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const one = { ...two, images: two.images.slice(0, 1) };
  const edited = await call('publish', { method: 'POST', body: note({ mode: 'update', sha: created.data.sha, frontmatter: one }) });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.ok(gh.files.has('public/notes/media/quick-commerce/1.webp'));
  assert.ok(!gh.files.has('public/notes/media/quick-commerce/2.webp'), 'removed photo deleted');
});

test('publish reads the repo at the commit it builds on', async () => {
  await call('publish', { method: 'POST', body: note() });
  const beforeCommit = gh.refs.slice(0, -1); // the last read is the written file, after the commit
  assert.ok(beforeCommit.length > 0 && beforeCommit.every((r) => r === 'c0'), JSON.stringify(gh.refs));
});

test('when the branch moves mid-publish it rebuilds once on the new head', async () => {
  gh.raceOnce = true;
  const r = await call('publish', { method: 'POST', body: note() });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(gh.calls.filter((c) => c === 'PATCH /git/refs/heads/main').length, 2);
});

test('read, list and delete a note', async () => {
  const created = await call('publish', { method: 'POST', body: note({ frontmatter: { title: 'Chart', images: [{ src: '/notes/media/quick-commerce/1.webp', alt: 'A', w: 2, h: 1 }] }, files: [{ name: '1.webp', base64: WEBP_B64 }] }) });
  const list = await call('notes');
  assert.deepEqual(list.data.notes.map((n) => n.slug), ['quick-commerce']);
  const one = await call('note?slug=quick-commerce');
  assert.equal(one.data.frontmatter.title, 'Chart');
  // With the day from the list, the note is read in one GitHub call (no folder listing).
  const ymd = list.data.notes[0].ymd;
  gh.calls = [];
  const direct = await call(`note?slug=quick-commerce&ymd=${ymd}`);
  assert.equal(direct.data.sha, created.data.sha);
  assert.deepEqual(gh.calls, [`GET /contents/src/content/notes/${ymd}-quick-commerce.md`]);
  // A wrong day still finds the note.
  assert.equal((await call('note?slug=quick-commerce&ymd=2001-01-01')).data.sha, created.data.sha);
  assert.equal(one.data.sha, created.data.sha);
  assert.equal((await call('delete', { method: 'POST', body: { slug: 'quick-commerce', sha: 'stale' } })).status, 409);
  const del = await call('delete', { method: 'POST', body: { slug: 'quick-commerce', sha: one.data.sha } });
  assert.equal(del.status, 200);
  assert.equal(gh.files.size, 0, 'note and its pictures removed');
});

/* ─── Deploy status ─── */

test('status maps GitHub runs to queued / building / live / failed / superseded', async () => {
  const sha = 'a'.repeat(40);
  assert.equal((await call(`status?sha=${sha}`)).data.state, 'queued');
  for (const [status, conclusion, want] of [['queued', null, 'queued'], ['in_progress', null, 'building'], ['completed', 'success', 'live'], ['completed', 'failure', 'failed'], ['completed', 'cancelled', 'superseded']]) {
    gh.runs = [{ id: 1, run_attempt: 1, head_sha: sha, path: '.github/workflows/deploy.yml', status, conclusion, html_url: 'u' }];
    assert.equal((await call(`status?sha=${sha}`)).data.state, want);
  }
  assert.equal((await call('status?sha=nope')).status, 400);
});

/* ─── Link previews ─── */

test('blockedHost refuses private and local addresses', () => {
  for (const h of ['localhost', 'a.localhost', 'printer.local', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '[::1]', '[fd00::1]', '[fe80::1]', '[::ffff:127.0.0.1]', '[::127.0.0.1]', '[::7f00:1]', '[64:ff9b::7f00:1]', 'localhost.', 'intranet']) {
    assert.equal(blockedHost(h), true, h);
  }
  for (const h of ['www.livemint.com', '8.8.8.8', '172.32.0.1', '[2606:4700::1]']) assert.equal(blockedHost(h), false, h);
});

test('preview reads og tags; redirects to private addresses are refused', async () => {
  web['https://news.example.com/a'] = () => new Response('<html><head><title>Fallback</title><meta property="og:title" content="Dark stores &amp; leases"><meta property="og:site_name" content="Mint"><meta property="og:image" content="/img/card.jpg"></head></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  const r = await call(`preview?url=${encodeURIComponent('https://news.example.com/a')}`);
  assert.deepEqual(r.data, { url: 'https://news.example.com/a', title: 'Dark stores & leases', site: 'Mint', description: '', image: 'https://news.example.com/img/card.jpg' });

  web['https://short.example.com/x'] = () => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data' } });
  assert.equal((await call(`preview?url=${encodeURIComponent('https://short.example.com/x')}`)).status, 400);
  assert.equal((await call(`preview?url=${encodeURIComponent('file:///etc/passwd')}`)).status, 400);

  web['https://empty.example.com/'] = () => new Response(null, { status: 204 });
  assert.equal((await call(`preview?url=${encodeURIComponent('https://empty.example.com/')}`)).status, 502, 'an empty answer is not a crash');

  web['https://big.example.com/'] = () => new Response('x'.repeat(2 * 1024 * 1024), { headers: { 'Content-Type': 'text/html' } });
  assert.equal((await call(`preview?url=${encodeURIComponent('https://big.example.com/')}`)).status, 413);
});

test('preview-image only passes real picture types, with nosniff', async () => {
  web['https://cdn.example.com/a.jpg'] = () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0]), { headers: { 'Content-Type': 'image/jpeg' } });
  web['https://cdn.example.com/a.svg'] = () => new Response('<svg onload=alert(1)>', { headers: { 'Content-Type': 'image/svg+xml' } });
  const ok = await call(`preview-image?url=${encodeURIComponent('https://cdn.example.com/a.jpg')}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal((await call(`preview-image?url=${encodeURIComponent('https://cdn.example.com/a.svg')}`)).status, 415);
});

test('a YouTube link previews through oEmbed and the HD thumbnail, falling back to the small one', async () => {
  web['https://www.youtube.com/oembed?format=json&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Do99Qovw3iK0'] = () => new Response(JSON.stringify({ title: 'My First MMA Fight!', author_name: 'Kashish Kapoor' }));
  web['https://i.ytimg.com/vi/o99Qovw3iK0/maxresdefault.jpg'] = () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { 'Content-Type': 'image/jpeg' } });
  const r = await call(`preview?url=${encodeURIComponent('https://youtu.be/o99Qovw3iK0?si=abc')}`);
  assert.deepEqual(r.data, { url: 'https://www.youtube.com/watch?v=o99Qovw3iK0', title: 'My First MMA Fight!', site: 'YouTube', description: 'Video by Kashish Kapoor', image: 'https://i.ytimg.com/vi/o99Qovw3iK0/maxresdefault.jpg' });
  web['https://i.ytimg.com/vi/o99Qovw3iK0/maxresdefault.jpg'] = () => new Response('', { status: 404 });
  const small = await call(`preview?url=${encodeURIComponent('https://www.youtube.com/shorts/o99Qovw3iK0')}`);
  assert.equal(small.data.image, 'https://i.ytimg.com/vi/o99Qovw3iK0/hqdefault.jpg');
});

test('readPreview falls back to <title> and the host name', () => {
  assert.deepEqual(readPreview('<title> Plain  page </title>', 'https://www.example.org/x'), { url: 'https://www.example.org/x', title: 'Plain page', site: 'example.org', description: '', image: undefined });
});

/* ─── LinkedIn ─── */

import { escapeCommentary, apiVersion } from './linkedin.mjs';

const kv = () => { const m = new Map(); return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; };
let lin; // what fake LinkedIn saw
function fakeLinkedIn(url, init = {}) {
  const u = new URL(url);
  const method = init.method || 'GET';
  const res = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });
  lin.calls.push(`${method} ${u.pathname}`);
  if (u.pathname === '/oauth/v2/accessToken') {
    const f = new URLSearchParams(init.body);
    lin.tokenForm = f;
    return f.get('code') === 'good' ? res({ access_token: 'li-token', expires_in: 5184000 }) : res({ error: 'invalid_grant' }, 400);
  }
  if (u.pathname === '/v2/userinfo') return res({ sub: 'abc123', name: 'Kashish Kapoor' });
  if (init.headers?.Authorization !== 'Bearer li-token') return res({ message: 'Invalid access token' }, 401);
  if (u.pathname === '/rest/images' && u.searchParams.get('action') === 'initializeUpload') {
    const n = ++lin.images;
    return res({ value: { uploadUrl: `https://upload.linkedin.test/${n}`, image: `urn:li:image:I${n}` } });
  }
  if (u.pathname === '/rest/documents' && u.searchParams.get('action') === 'initializeUpload') return res({ value: { uploadUrl: 'https://upload.linkedin.test/doc', document: 'urn:li:document:D1' } });
  if (method === 'PUT' && u.host === 'upload.linkedin.test' && u.pathname === '/doc') { (lin.docUploads ||= []).push(new TextDecoder().decode(init.body)); return new Response(null, { status: 201 }); }
  if (method === 'GET' && u.pathname.startsWith('/rest/documents/')) return res({ status: 'AVAILABLE' });
  if (method === 'PUT' && u.host === 'upload.linkedin.test') { lin.uploads.push(init.body.length); return new Response(null, { status: 201 }); }
  if (method === 'GET' && u.pathname.startsWith('/rest/images/')) return res({ status: 'AVAILABLE' });
  if (method === 'POST' && u.pathname === '/rest/posts') {
    lin.posts.push({ body: JSON.parse(init.body), version: init.headers['LinkedIn-Version'] });
    if (lin.failPost) return res({ message: 'boom' }, 500);
    return new Response(null, { status: 201, headers: { 'x-restli-id': `urn:li:share:${lin.posts.length}` } });
  }
  throw new Error(`fake LinkedIn: unhandled ${method} ${url}`);
}
const LI = () => ({ ...ENV, LINKEDIN_CLIENT_ID: 'cid', LINKEDIN_CLIENT_SECRET: 'secret', ADMIN_KV: kv() });
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64');
async function connected(env) {
  const go = await call('linkedin/connect', { env });
  const state = new URL(go.headers.get('Location')).searchParams.get('state');
  return call(`linkedin/callback?code=good&state=${state}`, { env });
}
beforeEach(() => { lin = { calls: [], posts: [], images: 0, uploads: [] }; });

test('LinkedIn status says what is missing; nothing is set up by default', async () => {
  assert.deepEqual((await call('linkedin/status')).data, { setup: false, connected: false });
  const env = LI();
  assert.deepEqual((await call('linkedin/status', { env })).data, { setup: true, connected: false });
  assert.equal((await call('linkedin/connect')).status, 503);
});

test('connect: the sign-in must start here (state) and ends with a stored login', async () => {
  const env = LI();
  const go = await call('linkedin/connect', { env });
  assert.equal(go.status, 302);
  const to = new URL(go.headers.get('Location'));
  assert.equal(to.origin + to.pathname, 'https://www.linkedin.com/oauth/v2/authorization');
  assert.equal(to.searchParams.get('scope'), 'openid profile w_member_social');
  assert.equal(to.searchParams.get('redirect_uri'), 'https://kashish-kapoor.pages.dev/admin/api/linkedin/callback');
  const forged = await call('linkedin/callback?code=good&state=made-up', { env });
  assert.equal(forged.status, 400);
  assert.equal(lin.calls.length, 0, 'a forged state never reaches LinkedIn');
  const ok = await call(`linkedin/callback?code=good&state=${to.searchParams.get('state')}`, { env });
  assert.equal(ok.status, 200);
  assert.match(new TextDecoder().decode(ok.data), /Posting as Kashish Kapoor/);
  assert.equal(lin.tokenForm.get('client_secret'), 'secret');
  const st = (await call('linkedin/status', { env })).data;
  assert.equal(st.connected, true);
  assert.equal(st.name, 'Kashish Kapoor');
  assert.ok(st.expiresAt > Date.now() + 59 * 86400000);
  assert.equal('token' in st, false, 'the login itself never goes to the browser');
  const again = await call(`linkedin/callback?code=good&state=${to.searchParams.get('state')}`, { env });
  assert.equal(again.status, 400, 'a state works once');
});

test('the LinkedIn routes sit behind the same login gate', async () => {
  const env = LI();
  assert.equal((await call('linkedin/status', { env, auth: false })).status, 401);
  assert.equal((await call('linkedin/connect', { env, auth: false })).status, 401);
  assert.equal((await call('linkedin/post', { env, method: 'POST', body: { slug: 'x', text: 'hi' }, auth: false })).status, 401);
});

test('post: pictures go up as images, then the link is saved on the note, once', async () => {
  const env = LI();
  await connected(env);
  await call('publish', { method: 'POST', env, body: note({ frontmatter: { title: 'Chart', images: [{ src: '/notes/media/quick-commerce/1.webp', alt: 'Bar chart', w: 2, h: 1 }, { src: '/notes/media/quick-commerce/2.webp', alt: 'Map', w: 2, h: 1 }] }, files: [{ name: '1.webp', base64: WEBP_B64 }, { name: '2.webp', base64: WEBP_B64 }] }) });
  const text = 'Quick commerce (part 1): #moats @ 10 mins';
  const r = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text, pictures: [JPEG_B64, JPEG_B64] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.url, 'https://www.linkedin.com/feed/update/urn:li:share:1/');
  const sent = lin.posts[0].body;
  assert.equal(sent.author, 'urn:li:person:abc123');
  assert.equal(sent.visibility, 'PUBLIC');
  assert.equal(sent.commentary, 'Quick commerce \\(part 1\\): \\#moats \\@ 10 mins');
  assert.deepEqual(sent.content.multiImage.images, [{ id: 'urn:li:image:I1', altText: 'Bar chart' }, { id: 'urn:li:image:I2', altText: 'Map' }]);
  assert.match(lin.posts[0].version, /^\d{6}$/);
  const saved = [...gh.files.entries()].find(([k]) => k.endsWith('-quick-commerce.md'))[1].text;
  assert.match(saved, /\nsyndication: \{"linkedin":"https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:share:1\/"\}/);
  const twice = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text, pictures: [JPEG_B64, JPEG_B64] } });
  assert.equal(twice.status, 409);
  assert.equal(twice.data.url, r.data.url);
  assert.equal(lin.posts.length, 1, 'never posted twice');
});

test('post: a link note posts its preview picture as an image, never the link', async () => {
  const env = LI();
  await connected(env);
  await call('publish', { method: 'POST', env, body: note({ frontmatter: { title: 'Gold auctions', link: { url: 'https://the-ken.com/story/gold/', title: 'Gold is not leaving vaults', site: 'The Ken', image: '/notes/media/quick-commerce/card.webp', w: 640, h: 398 } }, files: [{ name: 'card.webp', base64: WEBP_B64 }] }) });
  assert.equal((await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'My take.' } })).status, 400, 'the picture must come along');
  const r = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'My take.', pictures: [JPEG_B64] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const sent = lin.posts[0].body;
  assert.deepEqual(sent.content, { media: { id: 'urn:li:image:I1', altText: 'Gold is not leaving vaults' } });
  assert.doesNotMatch(JSON.stringify(sent), /the-ken\.com|kashishkapoor\.com/);
});

const PDF_B64 = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');
const pdfNote = (over = {}) => note({ frontmatter: { title: 'Deck', doc: { src: '/notes/media/quick-commerce/quick-commerce.pdf', title: 'Quick commerce deck', size: 40 }, ...over }, files: [{ name: 'quick-commerce.pdf', base64: PDF_B64 }] });

test('a PDF is committed with the note; fakes, wrong names and missing files are refused', async () => {
  const ok = await call('publish', { method: 'POST', body: pdfNote() });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.ok(gh.files.has('public/notes/media/quick-commerce/quick-commerce.pdf'));
  resetGitHub();
  const fake = await call('publish', { method: 'POST', body: { ...pdfNote(), files: [{ name: 'quick-commerce.pdf', base64: WEBP_B64 }] } });
  assert.equal(fake.status, 400);
  const missing = await call('publish', { method: 'POST', body: { ...pdfNote(), files: [] } });
  assert.equal(missing.status, 400);
  const elsewhere = await call('publish', { method: 'POST', body: pdfNote({ doc: { src: '/notes/media/quick-commerce/other.pdf', title: 'X', size: 40 } }) });
  assert.equal(elsewhere.status, 422);
  const huge = await call('publish', { method: 'POST', body: pdfNote({ doc: { src: '/notes/media/quick-commerce/quick-commerce.pdf', title: 'X', size: 16 * 1024 * 1024 } }) });
  assert.equal(huge.status, 422);
});

test('post: a note with a PDF goes up as a LinkedIn document, read from the repo; its photos stay off', async () => {
  const env = LI();
  await connected(env);
  await call('publish', { method: 'POST', env, body: { ...pdfNote({ images: [{ src: '/notes/media/quick-commerce/1.webp', alt: 'A', w: 2, h: 1 }] }), files: [{ name: 'quick-commerce.pdf', base64: PDF_B64 }, { name: '1.webp', base64: WEBP_B64 }] } });
  gh.files.set('public/notes/media/quick-commerce/quick-commerce.pdf', { text: '%PDF-1.7 bytes', sha: 'pdf1' });
  const r = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'My deck.' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(lin.posts[0].body.content, { media: { id: 'urn:li:document:D1', title: 'Quick commerce deck' } });
  assert.equal(lin.docUploads[0], '%PDF-1.7 bytes');
  assert.equal(lin.images, 0);
});

test('post: Kashish can pick his picture over the PDF, or nothing; an option the note lacks is refused', async () => {
  const env = LI();
  await connected(env);
  await call('publish', { method: 'POST', env, body: { ...pdfNote({ images: [{ src: '/notes/media/quick-commerce/1.webp', alt: 'A', w: 2, h: 1 }] }), files: [{ name: 'quick-commerce.pdf', base64: PDF_B64 }, { name: '1.webp', base64: WEBP_B64 }] } });
  assert.equal((await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'Hi.', show: 'preview' } })).status, 400, 'no link preview on this note');
  assert.equal((await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'Hi.', show: 'mine' } })).status, 400, 'the picture must come along');
  const r = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'Hi.', show: 'mine', pictures: [JPEG_B64] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(lin.images, 1);
  assert.equal(lin.docUploads, undefined, 'no PDF when Kashish picked his picture');
});

test('post: a note without pictures is plain text, with no link card (links cost reach)', async () => {
  const env = LI();
  await connected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const r = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'The moat is real estate.' } });
  assert.equal(r.status, 200);
  assert.equal(lin.posts[0].body.content, undefined);
  assert.doesNotMatch(lin.posts[0].body.commentary, /kashishkapoor\.com/);
});

test('post: a link Kashish typed into the LinkedIn box goes up as written', async () => {
  const env = LI();
  await connected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const r = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'Read it: https://example.com/a_b' } });
  assert.equal(r.status, 200);
  assert.equal(lin.posts[0].body.commentary, 'Read it: https://example.com/a\\_b');
});

test('post: if saving the link fails after posting, a retry saves it without posting again', async () => {
  const env = LI();
  await connected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const realFetch = globalThis.fetch;
  let broke = false;
  globalThis.fetch = async (url, init) => {
    if (!broke && String(url).includes('/git/ref/heads/main') && lin.posts.length) { broke = true; return new Response(JSON.stringify({ message: 'down' }), { status: 500 }); }
    return realFetch(url, init);
  };
  const first = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'hi' } });
  globalThis.fetch = realFetch;
  assert.equal(first.status, 503);
  const retry = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'hi' } });
  assert.equal(retry.status, 200);
  assert.equal(lin.posts.length, 1);
  assert.equal(retry.data.url, 'https://www.linkedin.com/feed/update/urn:li:share:1/');
});

test('post: refused before LinkedIn when not connected, too long, wrong pictures or not a JPEG', async () => {
  const env = LI();
  await call('publish', { method: 'POST', env, body: note({ frontmatter: { title: 'Chart', images: [{ src: '/notes/media/quick-commerce/1.webp', alt: 'A', w: 2, h: 1 }] }, files: [{ name: '1.webp', base64: WEBP_B64 }] }) });
  const notYet = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'hi', pictures: [JPEG_B64] } });
  assert.equal(notYet.status, 409);
  assert.equal(notYet.data.linkedin, 'reconnect');
  await connected(env);
  const bad = async (body) => (await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'hi', pictures: [JPEG_B64], ...body } })).status;
  assert.equal(await bad({ text: 'x'.repeat(3001) }), 400);
  assert.equal(await bad({ text: '  ' }), 400);
  assert.equal(await bad({ pictures: [] }), 400);
  assert.equal(await bad({ pictures: [WEBP_B64] }), 400);
  assert.equal(await bad({ slug: '../etc' }), 400);
  assert.equal(await bad({ slug: 'no-such-note' }), 404);
  assert.equal(lin.posts.length, 0);
});

test('an expired or revoked LinkedIn login asks to reconnect', async () => {
  const env = LI();
  await connected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const login = JSON.parse(env.ADMIN_KV.m.get('linkedin:login'));
  env.ADMIN_KV.m.set('linkedin:login', JSON.stringify({ ...login, token: 'revoked' }));
  const r = await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'hi' } });
  assert.equal(r.status, 409);
  assert.equal(r.data.linkedin, 'reconnect');
  env.ADMIN_KV.m.set('linkedin:login', JSON.stringify({ ...login, expiresAt: Date.now() - 1 }));
  assert.equal((await call('linkedin/status', { env })).data.connected, false);
  assert.equal((await call('linkedin/post', { env, method: 'POST', body: { slug: 'quick-commerce', text: 'hi' } })).data.linkedin, 'reconnect');
});

test('LinkedIn text escaping and API version', () => {
  assert.equal(escapeCommentary('a_b *c* [d](e) {f} <g> ~h | i \\ j'), 'a\\_b \\*c\\* \\[d\\]\\(e\\) \\{f\\} \\<g\\> \\~h \\| i \\\\ j');
  assert.equal(escapeCommentary('Plain words, “quotes” and 10%.'), 'Plain words, “quotes” and 10%.');
  assert.equal(apiVersion({}, new Date('2026-12-09T00:00:00Z')), '202610');
  assert.equal(apiVersion({}, new Date('2026-01-15T00:00:00Z')), '202511');
  assert.equal(apiVersion({ LINKEDIN_VERSION: '202608' }), '202608');
});

/* ─── X ─── */

let xf; // what fake X saw
beforeEach(() => { xf = { tweets: [], media: 0, tokenForms: [], failAt: -1, n: 100 }; });
async function fakeX(url, init = {}) {
  const u = new URL(url);
  const method = init.method || 'GET';
  const res = (data, status = 200) => new Response(JSON.stringify(data), { status });
  if (u.pathname === '/2/oauth2/token') {
    const f = new URLSearchParams(init.body);
    xf.tokenForms.push(f);
    assert.equal(init.headers.Authorization, `Basic ${btoa('xid:xsecret')}`);
    if (f.get('grant_type') === 'authorization_code') return f.get('code') === 'good' && f.get('code_verifier') ? res({ access_token: 'x-token', refresh_token: 'r1', expires_in: 7200 }) : res({ error: 'invalid_request' }, 400);
    if (f.get('grant_type') === 'refresh_token') return f.get('refresh_token') === 'r1' ? res({ access_token: 'x-token', refresh_token: 'r2', expires_in: 7200 }) : res({ error: 'invalid_grant' }, 400);
  }
  if (init.headers?.Authorization !== 'Bearer x-token') return res({ title: 'Unauthorized' }, 401);
  if (u.pathname === '/2/users/me') return res({ data: { id: '42', username: 'kashishkap00r', name: 'Kashish Kapoor' } });
  if (method === 'POST' && u.pathname === '/2/media/upload') { assert.ok(init.body instanceof FormData); return res({ data: { id: `m${++xf.media}` } }); }
  if (method === 'POST' && u.pathname === '/2/tweets') {
    const body = JSON.parse(init.body);
    if (xf.tweets.length === xf.failAt) { xf.failAt = -1; return res({ title: 'Service Unavailable' }, 503); }
    if (xf.credits === 0) return res({ title: 'Payment Required' }, 402);
    xf.tweets.push(body);
    return res({ data: { id: String(++xf.n), text: body.text } }, 201);
  }
  throw new Error(`fake X: unhandled ${method} ${url}`);
}
const XE = () => ({ ...ENV, X_CLIENT_ID: 'xid', X_CLIENT_SECRET: 'xsecret', ADMIN_KV: kv() });
async function xConnected(env) {
  const go = await call('x/connect', { env });
  const to = new URL(go.headers.get('Location'));
  return { to, done: await call(`x/callback?code=good&state=${to.searchParams.get('state')}`, { env }) };
}

test('X connect: PKCE + state from here; the login is stored, never shown', async () => {
  const env = XE();
  assert.deepEqual((await call('x/status', { env })).data, { setup: true, connected: false });
  const { to, done } = await xConnected(env);
  assert.equal(to.origin + to.pathname, 'https://x.com/i/oauth2/authorize');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  assert.match(to.searchParams.get('scope'), /tweet\.write.*media\.write.*offline\.access/);
  assert.equal(to.searchParams.get('redirect_uri'), 'https://kashish-kapoor.pages.dev/admin/api/x/callback');
  assert.equal(done.status, 200);
  assert.match(new TextDecoder().decode(done.data), /Posting as @kashishkap00r/);
  const st = (await call('x/status', { env })).data;
  assert.deepEqual(st, { setup: true, connected: true, name: 'Kashish Kapoor', username: 'kashishkap00r' });
  assert.equal((await call('x/callback?code=good&state=forged', { env })).status, 400);
  assert.equal((await call('x/status', { env, auth: false })).status, 401);
});

test('X thread: pictures on the first post, replies chained, link saved on the note', async () => {
  const env = XE();
  await xConnected(env);
  await call('publish', { method: 'POST', env, body: note({ frontmatter: { title: 'Chart', images: [1, 2, 3, 4, 5].map((n) => ({ src: `/notes/media/quick-commerce/${n}.webp`, alt: `P${n}`, w: 2, h: 1 })) }, files: [1, 2, 3, 4, 5].map((n) => ({ name: `${n}.webp`, base64: WEBP_B64 })) }) });
  const r = await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['One.', 'Two.', 'Three.'], pictures: [JPEG_B64, JPEG_B64, JPEG_B64, JPEG_B64] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.url, 'https://x.com/kashishkap00r/status/101');
  assert.equal(r.data.posts, 3);
  assert.deepEqual(xf.tweets[0], { text: 'One.', media: { media_ids: ['m1', 'm2', 'm3', 'm4'] } });
  assert.deepEqual(xf.tweets[1], { text: 'Two.', reply: { in_reply_to_tweet_id: '101' } });
  assert.deepEqual(xf.tweets[2], { text: 'Three.', reply: { in_reply_to_tweet_id: '102' } });
  const saved = [...gh.files.entries()].find(([k]) => k.endsWith('-quick-commerce.md'))[1].text;
  assert.match(saved, /"x":"https:\/\/x\.com\/kashishkap00r\/status\/101"/);
  const again = await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['One.'], pictures: [] } });
  assert.equal(again.status, 409);
  assert.equal(xf.tweets.length, 3);
});

test('X thread that breaks halfway carries on from where it stopped', async () => {
  const env = XE();
  await xConnected(env);
  await call('publish', { method: 'POST', env, body: note() });
  xf.failAt = 1;
  const first = await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['A.', 'B.', 'C.'] } });
  assert.equal(first.status, 502);
  assert.equal(xf.tweets.length, 1);
  const retry = await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['A.', 'B.', 'C.'] } });
  assert.equal(retry.status, 200);
  assert.deepEqual(xf.tweets.map((t) => t.text), ['A.', 'B.', 'C.']);
  assert.equal(xf.tweets[1].reply.in_reply_to_tweet_id, '101');
});

test('X posts a link Kashish typed in himself, as written', async () => {
  const env = XE();
  await xConnected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const res = await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['Worth a read: https://example.com/a_b'] } });
  assert.equal(res.status, 200);
  assert.equal(xf.tweets[0].text, 'Worth a read: https://example.com/a_b');
});

test('X: the link preview instead of my picture, or no picture, as picked', async () => {
  const env = XE();
  await xConnected(env);
  await call('publish', { method: 'POST', env, body: { ...note({ frontmatter: { title: 'Q', link: { url: 'https://example.com/s', title: 'S', image: '/notes/media/quick-commerce/card.webp', w: 2, h: 1 }, images: [{ src: '/notes/media/quick-commerce/1.webp', alt: 'A', w: 2, h: 1 }] } }), files: [{ name: '1.webp', base64: WEBP_B64 }, { name: 'card.webp', base64: WEBP_B64 }] } });
  const pdf = await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['A.'], show: 'pdf' } });
  assert.equal(pdf.status, 400, JSON.stringify(pdf.data));
  const r = await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['A.'], show: 'none' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(xf.media, 0);
  assert.equal(xf.tweets[0].media, undefined);
});

test('X: a quoted post goes at the end of the first post, as written', async () => {
  const env = XE();
  await xConnected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const text = 'My take.\n\nhttps://x.com/_RituSingh/status/2130652370262794692';
  assert.equal((await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: [text, 'More.'] } })).status, 200);
  assert.equal(xf.tweets[0].text, text);
  assert.equal(xf.tweets[1].text, 'More.');
});

test('X refuses posts over 280 and bad pictures before posting anything', async () => {
  const env = XE();
  await xConnected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const bad = async (body) => (await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['ok'], ...body } }));
  assert.equal((await bad({ parts: ['x'.repeat(281)] })).status, 400);
  assert.equal((await bad({ parts: [] })).status, 400);
  assert.equal((await bad({ parts: Array(26).fill('a') })).status, 400);
  assert.equal((await bad({ pictures: [JPEG_B64] })).status, 400, 'a note with no pictures takes none');
  assert.equal(xf.tweets.length, 0);
});

test('X renews an expired login with the refresh token (which rotates); credits running out says so', async () => {
  const env = XE();
  await xConnected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const login = JSON.parse(env.ADMIN_KV.m.get('x:login'));
  env.ADMIN_KV.m.set('x:login', JSON.stringify({ ...login, expiresAt: Date.now() - 1 }));
  xf.credits = 0;
  const broke = await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['hi'] } });
  assert.equal(broke.status, 402);
  assert.match(broke.data.error, /credits ran out/);
  assert.equal(JSON.parse(env.ADMIN_KV.m.get('x:login')).refresh, 'r2', 'the new refresh token is kept');
  env.ADMIN_KV.m.set('x:login', JSON.stringify({ ...login, refresh: 'dead', expiresAt: Date.now() - 1 }));
  const gone = await call('x/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['hi'] } });
  assert.equal(gone.status, 409);
  assert.equal(gone.data.x, 'reconnect');
});

/* ─── Threads ─── */

let thf; // what fake Threads saw
beforeEach(() => { thf = { made: [], published: [], refreshes: 0, failAt: -1, n: 900, status: 'FINISHED' }; });
async function fakeThreads(url, init = {}) {
  const u = new URL(url);
  const method = init.method || 'GET';
  const res = (data, status = 200) => new Response(JSON.stringify(data), { status });
  const q = method === 'GET' ? u.searchParams : new URLSearchParams(init.body);
  if (u.origin === 'https://graph.threads.com' && u.pathname === '/oauth/access_token') {
    assert.equal(q.get('client_secret'), 'thsecret');
    assert.equal(q.get('redirect_uri'), 'https://kashish-kapoor.pages.dev/admin/api/threads/callback');
    return q.get('code') === 'good' ? res({ access_token: 'short', user_id: 17841400000000001 }) : res({ error: { message: 'Invalid code', code: 100 } }, 400);
  }
  if (u.origin === 'https://graph.threads.net' && u.pathname === '/access_token') {
    assert.equal(q.get('grant_type'), 'th_exchange_token');
    return q.get('access_token') === 'short' ? res({ access_token: 'th-token', token_type: 'bearer', expires_in: 5183944 }) : res({ error: { message: 'bad', code: 190 } }, 400);
  }
  if (u.origin === 'https://graph.threads.net' && u.pathname === '/refresh_access_token') {
    thf.refreshes++;
    return res({ access_token: 'th-token', token_type: 'bearer', expires_in: 5183944 });
  }
  if (q.get('access_token') !== 'th-token') return res({ error: { message: 'Invalid OAuth access token', code: 190 } }, 401);
  if (u.pathname === '/v1.0/me') return res({ id: '17841400000000001', username: 'kashishkap00r', name: 'Kashish Kapoor' });
  if (method === 'POST' && u.pathname === '/v1.0/17841400000000001/threads') {
    thf.made.push(Object.fromEntries(q));
    return res({ id: `c${thf.made.length}` });
  }
  if (method === 'POST' && u.pathname === '/v1.0/17841400000000001/threads_publish') {
    if (thf.published.length === thf.failAt) { thf.failAt = -1; return res({ error: { message: 'Service temporarily unavailable', code: 2 } }, 500); }
    thf.published.push(q.get('creation_id'));
    return res({ id: String(++thf.n) });
  }
  if (method === 'GET' && /^\/v1\.0\/c\d+$/.test(u.pathname)) return res({ id: u.pathname.slice(6), status: thf.status });
  if (method === 'GET' && /^\/v1\.0\/9\d\d$/.test(u.pathname)) return res({ id: u.pathname.slice(6), permalink: `https://www.threads.com/@kashishkap00r/post/P${u.pathname.slice(6)}` });
  throw new Error(`fake Threads: unhandled ${method} ${url}`);
}
const THE = () => ({ ...ENV, THREADS_APP_ID: 'thid', THREADS_APP_SECRET: 'thsecret', ADMIN_KV: kv(), THREADS_WAIT: { tries: 2, wait: 0 } });
async function threadsConnected(env) {
  const go = await call('threads/connect', { env });
  const to = new URL(go.headers.get('Location'));
  return { to, done: await call(`threads/callback?code=good&state=${to.searchParams.get('state')}`, { env }) };
}

test('Threads connect: state from here, a 60-day login stored, never shown', async () => {
  const env = THE();
  assert.deepEqual((await call('threads/status', { env })).data, { setup: true, connected: false });
  assert.deepEqual((await call('threads/status', { env: { ...ENV, ADMIN_KV: kv() } })).data, { setup: false, connected: false });
  const { to, done } = await threadsConnected(env);
  assert.equal(to.origin + to.pathname, 'https://threads.com/oauth/authorize');
  assert.equal(to.searchParams.get('scope'), 'threads_basic,threads_content_publish,threads_manage_replies');
  assert.equal(to.searchParams.get('client_id'), 'thid');
  assert.equal(done.status, 200);
  assert.match(new TextDecoder().decode(done.data), /Posting as @kashishkap00r.*60 days/);
  const st = (await call('threads/status', { env })).data;
  assert.equal(st.connected, true);
  assert.equal(st.username, 'kashishkap00r');
  assert.equal(st.token, undefined);
  assert.equal(JSON.parse(env.ADMIN_KV.m.get('threads:login')).id, '17841400000000001', 'the id is kept as text, not a rounded number');
  assert.equal((await call('threads/callback?code=good&state=forged', { env })).status, 400);
  assert.equal((await call('threads/status', { env, auth: false })).status, 401);
});

test('Threads chain: each post a reply to the one before, link saved on the note', async () => {
  const env = THE();
  await threadsConnected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const r = await call('threads/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['One.', 'Two.', 'Three.'] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.url, 'https://www.threads.com/@kashishkap00r/post/P901');
  assert.equal(r.data.posts, 3);
  assert.deepEqual(thf.made.map((m) => [m.media_type, m.text, m.reply_to_id]), [['TEXT', 'One.', undefined], ['TEXT', 'Two.', '901'], ['TEXT', 'Three.', '902']]);
  assert.deepEqual(thf.published, ['c1', 'c2', 'c3']);
  const saved = [...gh.files.entries()].find(([k]) => k.endsWith('-quick-commerce.md'))[1].text;
  assert.match(saved, /"threads":"https:\/\/www\.threads\.com\/@kashishkap00r\/post\/P901"/);
  const again = await call('threads/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['One.'] } });
  assert.equal(again.status, 409);
  assert.equal(thf.made.length, 3);
});

test('Threads chain that breaks halfway carries on from where it stopped', async () => {
  const env = THE();
  await threadsConnected(env);
  await call('publish', { method: 'POST', env, body: note() });
  thf.failAt = 1;
  const first = await call('threads/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['A.', 'B.', 'C.'] } });
  assert.equal(first.status, 502);
  assert.equal(thf.published.length, 1);
  const retry = await call('threads/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['A.', 'B.', 'C.'] } });
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
  assert.equal(thf.published.length, 3);
  assert.equal(thf.made.filter((m) => m.text === 'A.').length, 1, 'the first post is not made twice');
  assert.equal(thf.made.at(-1).reply_to_id, '902');
});

test('Threads refuses long posts, too many links and empty chains before posting anything', async () => {
  const env = THE();
  await threadsConnected(env);
  await call('publish', { method: 'POST', env, body: note() });
  const bad = async (parts) => (await call('threads/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts } })).status;
  assert.equal(await bad(['é'.repeat(501)]), 400);
  assert.equal(await bad([]), 400);
  assert.equal(await bad(Array(26).fill('a')), 400);
  assert.equal(await bad([Array(6).fill('https://e.com/a').join(' ')]), 400);
  assert.equal(await bad(['ok', 'é'.repeat(500)]), 200, '500 characters fits');
});

test('Threads: a post stuck preparing stops with nothing published; renewal near the end; an expired login asks to reconnect', async () => {
  const env = THE();
  await threadsConnected(env);
  await call('publish', { method: 'POST', env, body: note() });
  thf.status = 'IN_PROGRESS';
  const slow = await call('threads/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['hi'] } });
  assert.equal(slow.status, 504);
  assert.equal(thf.published.length, 0);
  thf.status = 'FINISHED';
  const login = JSON.parse(env.ADMIN_KV.m.get('threads:login'));
  env.ADMIN_KV.m.set('threads:login', JSON.stringify({ ...login, expiresAt: Date.now() + 3 * 86400000, renewedAt: Date.now() - 2 * 86400000 }));
  assert.equal((await call('threads/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['hi'] } })).status, 200);
  assert.equal(thf.refreshes, 1);
  assert.ok(JSON.parse(env.ADMIN_KV.m.get('threads:login')).expiresAt > Date.now() + 50 * 86400000);
  env.ADMIN_KV.m.set('threads:login', JSON.stringify({ ...login, expiresAt: Date.now() - 1 }));
  const gone = await call('threads/post', { env, method: 'POST', body: { slug: 'quick-commerce', parts: ['hi'] } });
  assert.equal(gone.status, 409);
  assert.equal(gone.data.threads, 'reconnect');
});

/* ─── Video planner ─── */

let claude;
async function fakeClaude(url, init) {
  const body = JSON.parse(init.body);
  claude.calls.push({ url, body, headers: new Headers(init.headers) });
  if (claude.status) return new Response(JSON.stringify({ type: 'error', error: { type: 'x', message: 'no' } }), { status: claude.status, headers: { 'content-type': 'application/json' } });
  return new Response(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: body.model,
    content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: claude.reply }],
    stop_reason: claude.stop || 'end_turn', stop_details: null, usage: { input_tokens: 10, output_tokens: 20 },
  }), { headers: { 'content-type': 'application/json' } });
}
let router;
async function fakeOpenRouter(url, init) {
  const body = JSON.parse(init.body);
  router.calls.push({ url, body, headers: new Headers(init.headers) });
  const status = typeof router.status === 'function' ? router.status(body) : router.status;
  if (status) return new Response(JSON.stringify({ error: { message: 'nope' } }), { status });
  const content = typeof router.reply === 'function' ? router.reply(body, router.calls.length) : router.reply;
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), { headers: { 'content-type': 'application/json' } });
}
beforeEach(() => {
  claude = { calls: [], reply: '{"scores":[],"winner":1}', status: 0, stop: '' };
  router = { calls: [], reply: GOOD, status: 0 };
});
const PE = (over = {}) => ({ ...ENV, ADMIN_KV: kv(), ...over });
const vid = (over = {}) => ({ id: 'vid01', title: 'Foxconn makes AI servers', slug: 'quick-commerce', status: 'Shortlisted', ...over });

test('planner: needs a login and the KV binding; starts empty', async () => {
  assert.equal((await call('planner', { auth: false, env: PE() })).status, 401);
  assert.equal((await call('planner')).status, 503, 'no ADMIN_KV');
  const r = await call('planner', { env: PE() });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.board.items, []);
  assert.equal(r.data.canWrite, false);
  assert.equal((await call('planner/nope', { env: PE() })).status, 404);
});

test('planner: saves changes in private storage, never in the repo', async () => {
  const env = PE();
  const r = await call('planner/items', { method: 'POST', env, body: { upsert: [vid()] } });
  assert.equal(r.status, 200);
  assert.equal(r.data.board.items[0].title, 'Foxconn makes AI servers');
  assert.equal(JSON.parse(env.ADMIN_KV.m.get('planner:board')).items.length, 1);
  assert.ok(!gh.calls.some((c) => c.startsWith('POST') || c.startsWith('PATCH') || c.startsWith('PUT')), 'nothing written to GitHub');
  const bad = await call('planner/items', { method: 'POST', env, body: { upsert: [vid({ post: 'tomorrow' })] } });
  assert.equal(bad.status, 400);
  const cross = await call('planner/items', { method: 'POST', env, body: { upsert: [vid()] }, headers: { Origin: 'https://evil.example' } });
  assert.equal(cross.status, 403);
  await call('planner/script', { method: 'POST', env, body: { id: 'vid01', text: 'my script' } });
  assert.ok(env.ADMIN_KV.m.has('planner:script:vid01'));
  const gone = await call('planner/items', { method: 'POST', env, body: { remove: ['vid01'] } });
  assert.deepEqual(gone.data.board.items, []);
  assert.ok(!env.ADMIN_KV.m.has('planner:script:vid01'), 'its script goes too');
});

test('planner: a script you type marks the video; clearing it unmarks it', async () => {
  const env = PE();
  await call('planner/items', { method: 'POST', env, body: { upsert: [vid()] } });
  let r = await call('planner/script', { method: 'POST', env, body: { id: 'vid01', text: 'Line one' } });
  assert.equal(r.data.board.items[0].hasScript, true);
  assert.equal(r.data.board.items[0].status, 'Shortlisted', 'typing a script does not change the status');
  assert.equal((await call('planner/script?id=vid01', { env })).data.text, 'Line one');
  r = await call('planner/script', { method: 'POST', env, body: { id: 'vid01', text: '  ' } });
  assert.equal(r.data.board.items[0].hasScript, false);
  assert.equal((await call('planner/script?id=nope1', { env })).status, 404);
});

const KIMI = 'moonshotai/kimi-k3.1-pro';
const GLM = 'z-ai/glm-5.3';
const DS = 'deepseek/deepseek-v4.1-flash';
const RE = (over = {}) => PE({ OPENROUTER_API_KEY: 'or-test', ...over });
async function withNote(env, over = {}) {
  putFile('src/content/notes/2026-12-08-quick-commerce.md', `---\ntitle: "Foxconn"\ndate: 2026-12-08T09:41:00+05:30\n---\n${NOTE}\n`);
  await call('planner/items', { method: 'POST', env, body: { upsert: [vid(over)] } });
}
const draft = (env, model, run = 'run0001') => call('planner/draft', { method: 'POST', env, body: { id: 'vid01', model, run } });
const draftKeys = (env) => [...env.ADMIN_KV.m.keys()].filter((k) => k.startsWith('planner:draft:'));

test('planner: a draft goes to OpenRouter with the note and the format, and passes the checks', async () => {
  const env = RE();
  assert.equal((await call('planner', { env })).data.canWrite, true);
  await withNote(env, { notes: 'Keep it under a minute' });
  const r = await draft(env, KIMI);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.draft.ok, true, r.data.draft.problems?.join('; '));
  assert.equal(r.data.draft.repaired, false);
  assert.equal(r.data.draft.text, undefined, 'the text stays on the server until judged');
  assert.equal(router.calls.length, 1);
  const sent = router.calls[0];
  assert.equal(sent.headers.get('authorization'), 'Bearer or-test');
  assert.equal(sent.body.model, KIMI);
  assert.deepEqual(sent.body.reasoning, { effort: 'medium', exclude: true });
  assert.equal(sent.body.messages[0].role, 'system');
  assert.match(sent.body.messages[0].content, /one limited point/);
  assert.match(sent.body.messages[0].content, /Row 1 is Face/);
  assert.match(sent.body.messages[1].content, /AI server revenue rose 170%/);
  assert.match(sent.body.messages[1].content, /Keep it under a minute/);
  assert.equal(draftKeys(env).length, 1);
  assert.equal(JSON.parse(env.ADMIN_KV.m.get(draftKeys(env)[0])).run, 'run0001');
  const stats = JSON.parse(env.ADMIN_KV.m.get('planner:stats'));
  assert.deepEqual(stats.models[KIMI], { drafts: 1, passed: 1, wins: 0, picked: 0 });
});

test('planner: a draft that breaks the rules gets one repair pass', async () => {
  const env = RE();
  await withNote(env);
  router.reply = (body, n) => (n === 1 ? GOOD.replace('rose 170%', 'rose 250%') : GOOD);
  const r = await draft(env, GLM);
  assert.equal(r.data.draft.ok, true);
  assert.equal(r.data.draft.repaired, true);
  assert.equal(router.calls.length, 2);
  const fix = router.calls[1].body.messages;
  assert.equal(fix.at(-2).role, 'assistant');
  assert.match(fix.at(-1).content, /not in the note: 250/);
  // When the repair is worse, the first version stays.
  router.calls = [];
  router.reply = (body, n) => (n === 1 ? GOOD.replace('rose 170%', 'rose 250%') : 'Sorry, I cannot.');
  const worse = await draft(env, GLM);
  assert.equal(worse.data.draft.ok, false);
  assert.equal(worse.data.draft.repaired, false);
  assert.equal(worse.data.draft.problems.length, 1);
});

test('planner: drafting explains what is missing or what went wrong', async () => {
  const env = PE();
  await withNote(env);
  let r = await draft(env, KIMI);
  assert.equal(r.status, 503);
  assert.match(r.data.error, /OPENROUTER_API_KEY/);
  env.OPENROUTER_API_KEY = 'or-test';
  assert.equal((await draft(env, 'openai/gpt-9')).status, 400, 'only your chosen models');
  assert.equal((await draft(env, KIMI, 'x')).status, 400, 'needs a run id');
  router.status = 402;
  r = await draft(env, KIMI);
  assert.equal(r.status, 402);
  assert.match(r.data.error, /credit/);
  router.status = 401;
  assert.match((await draft(env, KIMI)).data.error, /refused the API key/);
  router.status = 0;
  router.reply = '';
  assert.equal((await draft(env, KIMI)).status, 502, 'empty answer');
  assert.equal(draftKeys(env).length, 0, 'nothing stored on failure');
});

test('planner: Claude judges the drafts that pass, and the winner becomes the script', async () => {
  const env = RE({ ANTHROPIC_API_KEY: 'sk-test' });
  await withNote(env);
  router.reply = (body) => (body.model === DS ? 'Here is a script about Foxconn.' : body.model === GLM ? GOOD.replace('The lesson is simple.', 'The lesson, put simply.') : GOOD);
  await draft(env, KIMI, 'oldrun1'); // an older run is overwritten by the current one
  for (const m of [KIMI, GLM, DS]) assert.equal((await draft(env, m)).status, 200);
  claude.reply = '{"scores":[{"draft":1,"point":7,"chain":7,"hook":7,"truth":8,"voice":7,"visuals":7},{"draft":2,"point":8,"chain":8,"hook":9,"truth":9,"voice":8,"visuals":8}],"winner":2,"why":"Sharper hook.","fixes":["Cut row 5"]}';
  const r = await call('planner/judge', { method: 'POST', env, body: { id: 'vid01', run: 'run0001' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.script.by, GLM);
  assert.match(r.data.script.text, /put simply/);
  assert.equal(r.data.board.items[0].status, 'Scripted');
  assert.equal(r.data.drafts.drafts.length, 3);
  assert.equal(r.data.drafts.chosen, 1);
  assert.equal(r.data.drafts.verdict.judge, 'claude-opus-5-5');
  assert.equal(r.data.drafts.verdict.scores[2], null, 'the failing draft was not judged');
  assert.equal(claude.calls.length, 1);
  const sent = claude.calls[0];
  assert.equal(sent.headers.get('authorization'), 'Bearer sk-test');
  assert.match(sent.body.messages[0].content, /<draft n="2">/);
  assert.doesNotMatch(sent.body.messages[0].content, /<draft n="3">/);
  assert.match(sent.body.messages[0].content, /AI server revenue rose 170%/);
  assert.equal(JSON.parse(env.ADMIN_KV.m.get('planner:stats')).models[GLM].wins, 1);
  assert.equal((await call('planner/script?id=vid01', { env })).data.drafts.chosen, 1);
});

test('planner: without Claude an OpenRouter model judges; one passing draft needs no judge', async () => {
  const env = RE();
  await withNote(env);
  for (const m of [KIMI, GLM]) await draft(env, m);
  router.reply = '```json\n{"scores":[{"draft":1,"truth":9},{"draft":2,"truth":3}],"winner":1,"why":"Truer."}\n```';
  let r = await call('planner/judge', { method: 'POST', env, body: { id: 'vid01', run: 'run0001' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.script.by, KIMI);
  assert.equal(r.data.drafts.verdict.judge, KIMI, 'the first drafter judges by default');
  assert.equal(claude.calls.length, 0);
  router.reply = 'not json';
  assert.equal((await call('planner/judge', { method: 'POST', env, body: { id: 'vid01', run: 'run0001' } })).status, 502);
  // A new run where only one draft passes.
  router.reply = (body) => (body.model === GLM ? 'Nope.' : GOOD);
  router.calls = [];
  for (const m of [KIMI, GLM]) await draft(env, m, 'run0002');
  r = await call('planner/judge', { method: 'POST', env, body: { id: 'vid01', run: 'run0002' } });
  assert.equal(r.data.script.by, KIMI);
  assert.equal(router.calls.length, 3, 'two drafts and one repair, no judge call');
  assert.equal((await call('planner/judge', { method: 'POST', env, body: { id: 'vid01', run: 'run0009' } })).status, 400, 'no drafts in that run');
});

test('planner: you can pick another draft, and it counts', async () => {
  const env = RE();
  await withNote(env);
  for (const m of [KIMI, GLM]) await draft(env, m);
  router.reply = '{"scores":[],"winner":1}';
  await call('planner/judge', { method: 'POST', env, body: { id: 'vid01', run: 'run0001' } });
  const r = await call('planner/choose', { method: 'POST', env, body: { id: 'vid01', index: 1 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.script.by, GLM);
  assert.equal(r.data.drafts.chosen, 1);
  assert.equal(JSON.parse(env.ADMIN_KV.m.get('planner:stats')).models[GLM].picked, 1);
  assert.equal((await call('planner/choose', { method: 'POST', env, body: { id: 'vid01', index: 5 } })).status, 400);
  // Removing the video clears its drafts too.
  await call('planner/items', { method: 'POST', env, body: { remove: ['vid01'] } });
  assert.ok(![...env.ADMIN_KV.m.keys()].some((k) => k.startsWith('planner:draft')), 'drafts gone');
});

test('planner: script settings pick the models, the judge and the guide', async () => {
  const env = RE();
  let r = await call('planner/settings', { env });
  assert.deepEqual(r.data.settings.drafters, [KIMI, GLM, DS]);
  assert.equal(r.data.judge, KIMI);
  assert.equal(r.data.hasClaude, false);
  assert.equal(r.data.guideIsDefault, true);
  assert.equal((await call('planner/settings', { method: 'POST', env, body: { drafters: [] } })).status, 400);
  assert.equal((await call('planner/settings', { method: 'POST', env, body: { drafters: ['not a model'] } })).status, 400);
  assert.equal((await call('planner/settings', { method: 'POST', env, body: { drafters: [GLM], judge: 'whoever' } })).status, 400);
  r = await call('planner/settings', { method: 'POST', env, body: { drafters: [GLM, DS], judge: 'claude', guide: 'My method.' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.judge, 'claude');
  assert.equal(r.data.guide, 'My method.');
  assert.equal((await call('planner/settings', { env })).data.guideIsDefault, false);
  await withNote(env);
  assert.equal((await draft(env, KIMI)).status, 400, 'Kimi is no longer a drafter');
  r = await call('planner/settings', { method: 'POST', env, body: { drafters: [GLM], judge: 'auto', guide: '' } });
  assert.equal(r.data.guideIsDefault, true);
});
