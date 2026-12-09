// node --test: the admin API against a fake GitHub + fake Cloudflare Access.
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { handle, blockedHost, readPreview, _resetAccessCache } from './notes-api.mjs';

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
    if (f) return res({ path: p, sha: f.sha, content: Buffer.from(f.text ?? '', 'utf8').toString('base64') });
    const kids = [...gh.files.entries()].filter(([k]) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes('/'));
    return kids.length ? res(kids.map(([k, v]) => ({ name: k.split('/').pop(), path: k, sha: v.sha }))) : res({ message: 'Not Found' }, 404);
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
    if (web[s]) return web[s]();
    throw new Error(`unexpected fetch ${s}`);
  };
});

async function call(route, { method = 'GET', body, auth = true, headers = {} } = {}) {
  const h = new Headers({ ...headers });
  if (auth) h.set('Cf-Access-Jwt-Assertion', typeof auth === 'string' ? auth : await token());
  if (body !== undefined) { h.set('Content-Type', 'application/json'); if (!h.has('Origin')) h.set('Origin', ORIGIN); }
  const [r, qs] = route.split('?');
  const req = new Request(`${ORIGIN}/admin/api/${route}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await handle(req, ENV, r);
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

test('readPreview falls back to <title> and the host name', () => {
  assert.deepEqual(readPreview('<title> Plain  page </title>', 'https://www.example.org/x'), { url: 'https://www.example.org/x', title: 'Plain page', site: 'example.org', description: '', image: undefined });
});
