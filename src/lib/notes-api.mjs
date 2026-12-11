// The admin's private API, served by functions/admin/api/[[route]].js at /admin/api/*.
//
// Every request passes one gate first (checkAccess): a valid Cloudflare Access
// login token for the owner. Writes also need a same-origin JSON request.
// Then it publishes notes as commits on GitHub (one commit per action); the
// normal deploy workflow builds and checks the site from there.
//
// Env (Cloudflare Pages → Settings → Variables):
//   CF_ACCESS_TEAM   team name, as in <team>.cloudflareaccess.com
//   CF_ACCESS_AUD    the Access application's AUD tag
//   OWNER_EMAIL      the one login allowed to use the admin (required)
//   GITHUB_TOKEN     fine-grained token, this repo only: Contents read/write, Actions read
//   GITHUB_REPO      e.g. kashishkap00r/kashish-kapoor
//   GITHUB_BRANCH    optional, default main
//   LinkedIn posting: see src/lib/linkedin.mjs (LINKEDIN_CLIENT_ID/SECRET, ADMIN_KV)
//   Video planner: see src/lib/planner-api.mjs (ADMIN_KV; ANTHROPIC_API_KEY for script writing)
//
// Server rules: paths are built here from the slug and date, never taken
// from the request; every note passes validateNote() before any commit.

import {
  NOTES_DIR, MEDIA_DIR, slugError, fileNameError, notePath, parseNoteFile,
  validateNote, toMarkdown, parseMarkdown, mediaUrl, cleanFrontmatter, MAX_IMAGES, pickPictures, youtubeId, MAX_PDF,
  xLength, X_LIMIT, noteUrl,
} from './notes-core.mjs';
import { HttpError } from './http-error.mjs';
import * as linkedin from './linkedin.mjs';
import * as xapi from './x.mjs';
import * as threads from './threads.mjs';
import { plannerRoute } from './planner-api.mjs';

export { HttpError };

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });

/* ─── Login gate: Cloudflare Access JWT ─── */

const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

let jwksCache = { team: '', at: 0, keys: [] };
async function accessKeys(team, refresh = false) {
  const age = jwksCache.team === team ? Date.now() - jwksCache.at : Infinity;
  // Unknown key ids force a refetch (keys rotate), at most once a minute so
  // junk tokens can't turn every request into a call to Cloudflare Access.
  if (age < (refresh ? 60 * 1000 : 10 * 60 * 1000)) return jwksCache.keys;
  const r = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
  if (!r.ok) throw new HttpError(503, 'Could not reach Cloudflare Access to check the login.');
  jwksCache = { team, at: Date.now(), keys: (await r.json()).keys || [] };
  return jwksCache.keys;
}
export const _resetAccessCache = () => { jwksCache = { team: '', at: 0, keys: [] }; };

/** Returns the login's email, or throws 401/500. Fails closed. */
export async function checkAccess(request, env) {
  if (!env.CF_ACCESS_TEAM || !env.CF_ACCESS_AUD || !env.OWNER_EMAIL || !env.GITHUB_TOKEN || !env.GITHUB_REPO) {
    throw new HttpError(500, 'The admin is not set up yet (missing settings on Cloudflare).');
  }
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) throw new HttpError(401, 'Not signed in. Reload the page to sign in again.');
  const parts = token.split('.');
  if (parts.length !== 3) throw new HttpError(401, 'Login token is malformed.');
  let header, payload;
  try { header = b64urlJson(parts[0]); payload = b64urlJson(parts[1]); } catch { throw new HttpError(401, 'Login token is malformed.'); }
  if (header.alg !== 'RS256') throw new HttpError(401, 'Login token uses an unexpected signature.');
  let jwk = (await accessKeys(env.CF_ACCESS_TEAM)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await accessKeys(env.CF_ACCESS_TEAM, true)).find((k) => k.kid === header.kid); // keys rotate
  if (!jwk) throw new HttpError(401, 'Login token was signed by an unknown key.');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new HttpError(401, 'Login token signature is not valid.');
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.CF_ACCESS_AUD)) throw new HttpError(401, 'Login token is for a different app.');
  if (payload.iss !== `https://${env.CF_ACCESS_TEAM}.cloudflareaccess.com`) throw new HttpError(401, 'Login token has the wrong issuer.');
  if (typeof payload.exp !== 'number' || payload.exp < now - 30) throw new HttpError(401, 'Login expired. Reload the page to sign in again.');
  if (typeof payload.nbf === 'number' && payload.nbf > now + 30) throw new HttpError(401, 'Login token is not valid yet.');
  if (String(payload.email || '').toLowerCase() !== env.OWNER_EMAIL.trim().toLowerCase()) {
    throw new HttpError(403, 'This login is not allowed to use the admin.');
  }
  return payload.email || '';
}

/** Writes must come from the admin page itself (blocks cross-site form posts). */
function checkSameOrigin(request) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) throw new HttpError(403, 'Request came from another site.');
  if (!/^application\/json\b/i.test(request.headers.get('Content-Type') || '')) throw new HttpError(415, 'Send JSON.');
}

/* ─── Guarded fetch for link previews ─── */

const BLOCKED_HOST = /(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/i;
export function blockedHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!h || BLOCKED_HOST.test(h) || !h.includes('.') && !h.includes(':')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (h.includes(':')) {
    // ::/96 (loopback, v4-compatible), NAT64, unique-local and link-local: never a public site.
    if (h.startsWith('::') && !h.startsWith('::ffff:') || /^64:ff9b:/.test(h) || /^f[cd]/.test(h) || /^fe[89ab]/.test(h)) return true;
    const mapped = /^::ffff:(.+)$/.exec(h);
    if (mapped) return mapped[1].includes('.') ? blockedHost(mapped[1]) : true;
  }
  return false;
}

/**
 * Fetch an outside page or picture for a preview. http(s) only, no private
 * addresses, at most 3 redirects (each checked again), 8 s, size cap.
 * Cloudflare also refuses Worker subrequests to private networks.
 */
export async function guardedFetch(raw, { maxBytes, accept }) {
  let url;
  for (let hop = 0; hop <= 3; hop++) {
    try { url = new URL(raw, url); } catch { throw new HttpError(400, 'That is not a web address.'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'Only http and https links can be previewed.');
    if (url.username || url.password) throw new HttpError(400, 'Links with a login in them cannot be previewed.');
    if (blockedHost(url.hostname)) throw new HttpError(400, 'That address is private, so it cannot be previewed.');
    const r = await fetch(url.href, {
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0 (compatible; kashishkapoor.com link preview)' },
    });
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      raw = r.headers.get('Location');
      if (!raw) throw new HttpError(502, 'The site sent a broken redirect.');
      continue;
    }
    if (!r.ok) throw new HttpError(502, `The site answered ${r.status}.`);
    const declared = Number(r.headers.get('Content-Length') || 0);
    if (declared > maxBytes) throw new HttpError(413, 'That page is too large to preview.');
    if (!r.body) throw new HttpError(502, 'The site sent an empty answer.');
    const reader = r.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new HttpError(413, 'That page is too large to preview.'); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
    return { url: url.href, type: (r.headers.get('Content-Type') || '').toLowerCase(), bytes };
  }
  throw new HttpError(502, 'Too many redirects.');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
  return ENTITIES[e.toLowerCase()] ?? m;
});

/** Title, site name and picture of a page, from its og/twitter tags. */
export function readPreview(html, pageUrl) {
  const head = html.slice(0, 300000);
  const meta = {};
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const key = (/\b(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag) || [])[1]?.toLowerCase();
    const content = (/\bcontent\s*=\s*"([^"]*)"/i.exec(tag) || /\bcontent\s*=\s*'([^']*)'/i.exec(tag) || [])[1];
    if (key && content !== undefined && !(key in meta)) meta[key] = decodeEntities(content).trim();
  }
  const titleTag = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head) || [])[1] || '').replace(/\s+/g, ' ').trim();
  const img = meta['og:image:secure_url'] || meta['og:image'] || meta['twitter:image'] || meta['twitter:image:src'];
  let image;
  try { image = img ? new URL(img, pageUrl).href : undefined; } catch { image = undefined; }
  if (image && !/^https?:/.test(image)) image = undefined;
  return {
    url: meta['og:url'] && /^https?:\/\//.test(meta['og:url']) ? meta['og:url'] : pageUrl,
    title: (meta['og:title'] || meta['twitter:title'] || titleTag || '').slice(0, 300),
    site: (meta['og:site_name'] || new URL(pageUrl).hostname.replace(/^www\./, '')).slice(0, 80),
    description: (meta['og:description'] || meta.description || '').slice(0, 500),
    image,
  };
}

/**
 * YouTube answers page fetches with a consent/bot page (no title, no picture),
 * so its links use YouTube's public oEmbed lookup and thumbnail addresses.
 */
export async function youtubePreview(id) {
  const url = `https://www.youtube.com/watch?v=${id}`;
  let title = '';
  let author = '';
  try {
    const r = await guardedFetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, { maxBytes: 64 * 1024, accept: 'application/json' });
    const d = JSON.parse(new TextDecoder().decode(r.bytes));
    title = String(d.title || '');
    author = String(d.author_name || '');
  } catch { /* private or removed video: keep the link, no title */ }
  // The 1280×720 thumbnail exists for most videos; older or small ones only have the 480×360 one.
  let image = `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`;
  try { await guardedFetch(image, { maxBytes: 5 * 1024 * 1024, accept: 'image/jpeg' }); } catch { image = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`; }
  return { url, title: title.slice(0, 300), site: 'YouTube', description: author ? `Video by ${author}`.slice(0, 500) : '', image };
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

/* ─── GitHub ─── */

function github(env) {
  const base = `https://api.github.com/repos/${env.GITHUB_REPO}`;
  const branch = env.GITHUB_BRANCH || 'main';
  async function call(method, path, body, okStatuses = []) {
    const r = await fetch(base + path, {
      method,
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'kashishkapoor-notes-admin',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.ok || okStatuses.includes(r.status)) return { status: r.status, data: r.status === 204 ? null : await r.json().catch(() => null) };
    const msg = (await r.json().catch(() => ({}))).message || r.statusText;
    if (r.status === 401) throw new HttpError(502, 'GitHub refused the token (expired or revoked?). Make a new one and update GITHUB_TOKEN.');
    if (r.status === 403 || r.status === 429) throw new HttpError(503, `GitHub said no: ${msg}. Try again in a minute.`);
    throw new HttpError(r.status >= 500 ? 503 : 502, `GitHub error ${r.status}: ${msg}`, { github: r.status, path });
  }
  const enc = encodeURIComponent;
  return {
    branch,
    call,
    async head() {
      const ref = (await call('GET', `/git/ref/heads/${enc(branch)}`)).data;
      const commit = (await call('GET', `/git/commits/${ref.object.sha}`)).data;
      return { sha: ref.object.sha, tree: commit.tree.sha };
    },
    /** Directory listing ([] if the folder doesn't exist yet). */
    async list(dir, ref = branch) {
      const r = await call('GET', `/contents/${dir.split('/').map(enc).join('/')}?ref=${enc(ref)}`, null, [404]);
      return r.status === 404 || !Array.isArray(r.data) ? [] : r.data;
    },
    /** File names in a folder, from git's tree ([] if the folder doesn't exist yet). Much lighter than
     *  list(): names and shas only, and no 1,000-file cap (the notes folder is past 800). */
    async names(dir, ref = branch) {
      const r = await call('GET', `/git/trees/${enc(ref)}:${dir.split('/').map(enc).join('/')}`, null, [404]);
      if (r.status === 404 || !Array.isArray(r.data?.tree)) return [];
      return r.data.tree.filter((e) => e.type === 'blob').map((e) => ({ name: e.path, path: `${dir}/${e.path}`, sha: e.sha }));
    },
    async file(path, ref = branch) {
      const r = await call('GET', `/contents/${path.split('/').map(enc).join('/')}?ref=${enc(ref)}`, null, [404]);
      if (r.status === 404) return null;
      const bin = atob(r.data.content.replace(/\n/g, ''));
      return { path: r.data.path, sha: r.data.sha, text: new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))) };
    },
    /** A file's raw bytes (for files too big to read as text, like a PDF). */
    async raw(path, ref = branch) {
      const r = await fetch(`${base}/contents/${path.split('/').map(enc).join('/')}?ref=${enc(ref)}`, {
        headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github.raw', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'kashishkapoor-notes-admin' },
      });
      if (!r.ok) throw new HttpError(r.status === 404 ? 404 : 502, `Could not read ${path} from GitHub (${r.status}).`);
      return new Uint8Array(await r.arrayBuffer());
    },
    async blob(content, encoding) {
      return (await call('POST', '/git/blobs', { content, encoding })).data.sha;
    },
    /** One commit on the branch with these tree entries. false when the branch moved (retry). */
    async commit(head, entries, message) {
      const tree = (await call('POST', '/git/trees', { base_tree: head.tree, tree: entries })).data.sha;
      const commit = (await call('POST', '/git/commits', { message, tree, parents: [head.sha] })).data.sha;
      const r = await call('PATCH', `/git/refs/heads/${enc(branch)}`, { sha: commit, force: false }, [409, 422]);
      return r.status === 200 ? commit : false;
    },
  };
}

/** The note file for a slug, from the notes folder listing. */
async function findNote(gh, slug, ref) {
  return (await gh.names(NOTES_DIR, ref)).find((f) => parseNoteFile(f.name)?.slug === slug) || null;
}

/* ─── Publish ─── */

const WEBP = (b) => b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
const JPEG = (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const MAX_FILE = 2 * 1024 * 1024;

function checkFiles(files) {
  if (!Array.isArray(files)) throw new HttpError(400, 'files must be a list.');
  if (files.length > MAX_IMAGES + 2) throw new HttpError(400, `Too many files (${MAX_IMAGES} pictures, a link picture and a PDF at most).`);
  const seen = new Set();
  return files.map((f) => {
    const err = fileNameError(f?.name);
    if (err) throw new HttpError(400, err);
    if (seen.has(f.name)) throw new HttpError(400, `Picture ${f.name} is sent twice.`);
    seen.add(f.name);
    if (f.name.endsWith('.pdf')) {
      // Check the start and the size without decoding 15 MB into memory twice.
      const b64 = String(f.base64 || '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64.slice(-8)) || !b64.startsWith('JVBERi0')) throw new HttpError(400, `${f.name} is not a real PDF file.`); // "%PDF-"
      const size = Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
      if (size > MAX_PDF) throw new HttpError(400, 'The PDF must be under 15 MB.');
      return { name: f.name, base64: b64 };
    }
    let bytes;
    try { bytes = Uint8Array.from(atob(String(f.base64 || '')), (c) => c.charCodeAt(0)); } catch { throw new HttpError(400, `Picture ${f.name} is not valid base64.`); }
    if (!bytes.length || bytes.length > MAX_FILE) throw new HttpError(400, `Picture ${f.name} must be under 2 MB.`);
    const ok = f.name.endsWith('.webp') ? WEBP(bytes) : JPEG(bytes);
    if (!ok) throw new HttpError(400, `Picture ${f.name} is not a real ${f.name.endsWith('.webp') ? 'WebP' : 'JPEG'} file.`);
    return { name: f.name, base64: f.base64 };
  });
}

/** Picture file names a note's front matter points at. */
function referencedMedia(fm, slug) {
  const prefix = mediaUrl(slug, '');
  return [fm.link?.image, fm.doc?.src, ...(fm.images || []).map((i) => i?.src)]
    .filter((s) => typeof s === 'string' && s.startsWith(prefix))
    .map((s) => s.slice(prefix.length));
}

export async function publish(env, input) {
  const { mode, slug, date, frontmatter, body = '', sha } = input || {};
  if (mode !== 'create' && mode !== 'update') throw new HttpError(400, 'mode must be create or update.');
  const se = slugError(slug);
  if (se) throw new HttpError(400, se);
  if (typeof date !== 'string' || Number.isNaN(Date.parse(date))) throw new HttpError(400, 'date is missing or not a date.');
  if (typeof body !== 'string' || body.length > 20000) throw new HttpError(400, 'The take is longer than 20,000 characters.');
  if (!frontmatter || typeof frontmatter !== 'object') throw new HttpError(400, 'frontmatter is missing.');
  const files = checkFiles(input.files ?? []);
  const fm = cleanFrontmatter({ ...frontmatter, date }); // empty fields mean "not set"
  const errors = validateNote(fm, slug);
  if (errors.length) throw new HttpError(422, errors[0], { errors });
  const markdown = toMarkdown(fm, body);

  const gh = github(env);
  const wanted = referencedMedia(fm, slug);
  for (let attempt = 0; attempt < 2; attempt++) {
    // Every read is pinned to this commit, and the commit is built on it: if
    // anything lands in between, the non-force ref update refuses and we retry.
    const head = await gh.head();
    const existing = await findNote(gh, slug, head.sha);
    let path;
    let stale = [];
    const have = new Set(files.map((f) => f.name));
    if (mode === 'create') {
      path = notePath(date, slug);
      if (existing) {
        const cur = await gh.file(existing.path, head.sha);
        if (existing.path === path && cur?.text === markdown) return { status: 200, commit: null, path, sha: existing.sha, unchanged: true };
        throw new HttpError(409, `A note at /notes/${slug}/ already exists. Change the web address.`);
      }
    } else {
      if (!existing) throw new HttpError(404, 'That note no longer exists.');
      if (existing.sha !== sha) throw new HttpError(409, 'This note changed since you opened it. Reload it, then edit again.');
      path = existing.path;
      const media = await gh.list(`${MEDIA_DIR}/${slug}`, head.sha);
      // Pictures the note no longer uses (a removed photo, a replaced link card) come off the site too.
      stale = media.filter((f) => !wanted.includes(f.name) && !files.some((x) => x.name === f.name));
      if (!files.length && !stale.length) {
        const cur = await gh.file(path, head.sha);
        if (cur?.text === markdown) return { status: 200, commit: null, path, sha: existing.sha, unchanged: true };
      }
      for (const f of media) have.add(f.name);
    }
    const missing = wanted.filter((n) => !have.has(n));
    if (missing.length) throw new HttpError(400, `Picture ${missing[0]} was not uploaded with the note.`);

    const entries = [{ path, mode: '100644', type: 'blob', content: markdown }];
    for (const f of stale) entries.push({ path: f.path, mode: '100644', type: 'blob', sha: null });
    for (const f of files) entries.push({ path: `${MEDIA_DIR}/${slug}/${f.name}`, mode: '100644', type: 'blob', sha: await gh.blob(f.base64, 'base64') });
    const verb = mode === 'create' ? 'Add' : 'Edit';
    const commit = await gh.commit(head, entries, `${verb} note: ${String(fm.title).slice(0, 72)}`);
    if (commit) {
      const written = await gh.file(path);
      return { status: 200, commit, path, sha: written?.sha ?? null };
    }
  }
  throw new HttpError(503, 'The site changed while publishing. Try again.');
}

export async function removeNote(env, { slug, sha } = {}) {
  const se = slugError(slug);
  if (se) throw new HttpError(400, se);
  const gh = github(env);
  for (let attempt = 0; attempt < 2; attempt++) {
    const head = await gh.head(); // reads pinned to this commit, as in publish()
    const existing = await findNote(gh, slug, head.sha);
    if (!existing) throw new HttpError(404, 'That note no longer exists.');
    if (existing.sha !== sha) throw new HttpError(409, 'This note changed since you opened it. Reload, then delete again.');
    const media = await gh.list(`${MEDIA_DIR}/${slug}`, head.sha);
    const entries = [existing.path, ...media.map((f) => f.path)].map((path) => ({ path, mode: '100644', type: 'blob', sha: null }));
    const commit = await gh.commit(head, entries, `Delete note: ${slug}`);
    if (commit) return { commit };
  }
  throw new HttpError(503, 'The site changed while deleting. Try again.');
}

/* ─── Deploy status ─── */

const DEPLOY_WORKFLOW = '.github/workflows/deploy.yml';
export async function deployStatus(env, sha) {
  if (!/^[0-9a-f]{40}$/.test(sha || '')) throw new HttpError(400, 'sha must be a commit id.');
  const gh = github(env);
  const runs = ((await gh.call('GET', `/actions/runs?head_sha=${sha}&per_page=20`)).data?.workflow_runs || [])
    .filter((r) => r.path === DEPLOY_WORKFLOW || r.name === 'Deploy to Cloudflare Pages');
  if (!runs.length) return { state: 'queued' };
  const run = runs.sort((a, b) => b.run_attempt - a.run_attempt || b.id - a.id)[0];
  const state = run.status !== 'completed'
    ? (run.status === 'in_progress' ? 'building' : 'queued')
    : run.conclusion === 'success' ? 'live'
    : run.conclusion === 'cancelled' || run.conclusion === 'skipped' ? 'superseded'
    : 'failed';
  return { state, url: run.html_url };
}

/* ─── LinkedIn ─── */

const MAX_LI_PICTURE = 5 * 1024 * 1024;

/**
 * Post a published note to LinkedIn, then save the post's link on the note.
 * show: which of pictureOptions(note) to post ('pdf', 'mine', 'preview',
 * 'none'; empty means the first). pictures: that option's pictures as JPEG
 * base64, in order (the browser converts them: LinkedIn takes no WebP).
 * A note posts at most once.
 */
export async function shareOnLinkedIn(env, { slug, text, pictures = [], show = '' } = {}) {
  const se = slugError(slug);
  if (se) throw new HttpError(400, se);
  if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'The LinkedIn post is empty.');
  if (text.length > linkedin.POST_LIMIT) throw new HttpError(400, `LinkedIn posts stop at ${linkedin.POST_LIMIT} characters; this one is ${text.length}.`);
  if (!Array.isArray(pictures)) throw new HttpError(400, 'pictures must be a list.');
  const login = await linkedin.requireLogin(env);

  const gh = github(env);
  const found = await findNote(gh, slug);
  const file = found && (await gh.file(found.path));
  if (!file) throw new HttpError(404, 'That note no longer exists.');
  const { fm, body } = parseMarkdown(file.text);
  if (fm.syndication?.linkedin) throw new HttpError(409, 'This note is already on LinkedIn.', { url: fm.syndication.linkedin });

  let url = await env.ADMIN_KV.get(linkedin.postedKey(slug));
  if (!url) {
    const opt = chosen(fm, show, { pdf: true });
    const pics = jpegs(pictures, opt.pictures);
    // A PDF goes up as a LinkedIn document (a swipeable carousel); it is read from the repo, not resent.
    const document = opt.key === 'pdf' ? { bytes: await gh.raw(`public${fm.doc.src}`), title: fm.doc.title } : null;
    // No link card to the site: LinkedIn shows posts with outside links to fewer people.
    url = await linkedin.createPost(env, login, { text, pictures: pics, document });
    // Mark it before anything else can fail: a retry then only saves the link.
    await env.ADMIN_KV.put(linkedin.postedKey(slug), url);
  }
  const res = await publish(env, {
    mode: 'update', slug, date: fm.date, body, files: [], sha: found.sha,
    frontmatter: { ...fm, syndication: { ...(fm.syndication || {}), linkedin: url } },
  });
  return { url, commit: res.commit, sha: res.sha, unchanged: !!res.unchanged };
}

/** The picture option Kashish picked (show), or the note's default; 400 if the note has no such option. */
function chosen(fm, show, opts) {
  if (show != null && typeof show !== 'string') throw new HttpError(400, 'show must be a word.');
  const opt = pickPictures(fm, show, opts);
  if (!opt) throw new HttpError(400, 'This note has no such picture to show. Reload and try again.');
  return opt;
}

/** JPEG pictures from the browser, checked. */
function jpegs(pictures, want) {
  if (!Array.isArray(pictures)) throw new HttpError(400, 'pictures must be a list.');
  if (pictures.length !== want.length) throw new HttpError(400, `The note has ${want.length} picture(s) but ${pictures.length} came with the post. Reload and try again.`);
  return pictures.map((b64, i) => {
    let bytes;
    try { bytes = Uint8Array.from(atob(String(b64 || '')), (c) => c.charCodeAt(0)); } catch { bytes = new Uint8Array(); }
    if (!JPEG(bytes) || bytes.length > MAX_LI_PICTURE) throw new HttpError(400, `Picture ${i + 1} is not a JPEG under 5 MB.`);
    return { bytes, alt: want[i]?.alt };
  });
}

/**
 * Post a published note to X as one post or a thread (parts), pictures on the
 * first post, then save the first post's link on the note. A retry carries on
 * from the last post that went up, so nothing is posted twice.
 */
export async function shareOnX(env, { slug, parts, pictures = [], show = '' } = {}) {
  const se = slugError(slug);
  if (se) throw new HttpError(400, se);
  if (!Array.isArray(parts) || !parts.length || parts.some((p) => typeof p !== 'string' || !p.trim())) throw new HttpError(400, 'The X post is empty.');
  if (parts.length > 25) throw new HttpError(400, 'That thread is over 25 posts. Shorten it, or post one summary instead.');
  const long = parts.findIndex((p) => xLength(p) > X_LIMIT);
  if (long >= 0) throw new HttpError(400, `Post ${long + 1} is ${xLength(parts[long])} characters; X stops at ${X_LIMIT}.`);
  const login = await xapi.requireLogin(env);

  const gh = github(env);
  const found = await findNote(gh, slug);
  const file = found && (await gh.file(found.path));
  if (!file) throw new HttpError(404, 'That note no longer exists.');
  const { fm, body } = parseMarkdown(file.text);
  if (fm.syndication?.x) throw new HttpError(409, 'This note is already on X.', { url: fm.syndication.x });

  const key = xapi.progressKey(slug);
  let progress = [];
  try { progress = JSON.parse((await env.ADMIN_KV.get(key)) || '[]'); } catch { progress = []; }
  const pics = progress.length ? [] : jpegs(pictures, chosen(fm, show).pictures.slice(0, xapi.MAX_X_PICTURES));
  const ids = await xapi.postThread(env, login, { parts, pictures: pics }, { progress, save: (done) => env.ADMIN_KV.put(key, JSON.stringify(done)) });
  const url = xapi.postUrl(login, ids[0]);
  const res = await publish(env, {
    mode: 'update', slug, date: fm.date, body, files: [], sha: found.sha,
    frontmatter: { ...fm, syndication: { ...(fm.syndication || {}), x: url } },
  });
  return { url, posts: ids.length, commit: res.commit, sha: res.sha, unchanged: !!res.unchanged };
}

/**
 * Post a published note to Threads as one post or a chain of replies (parts),
 * then save the first post's link on the note. A retry carries on from the
 * last post that went up, so nothing is posted twice. Text only for now.
 */
export async function shareOnThreads(env, { slug, parts } = {}) {
  const se = slugError(slug);
  if (se) throw new HttpError(400, se);
  if (!Array.isArray(parts) || !parts.length || parts.some((p) => typeof p !== 'string' || !p.trim())) throw new HttpError(400, 'The Threads post is empty.');
  if (parts.length > 25) throw new HttpError(400, 'That chain is over 25 posts. Shorten it, or post one summary instead.');
  const long = parts.findIndex((p) => threads.threadsLength(p) > threads.THREADS_LIMIT);
  if (long >= 0) throw new HttpError(400, `Post ${long + 1} is ${threads.threadsLength(parts[long])} characters; Threads stops at ${threads.THREADS_LIMIT}.`);
  const links = parts.findIndex((p) => (p.match(/https?:\/\//g) || []).length > 5);
  if (links >= 0) throw new HttpError(400, `Post ${links + 1} has more than 5 links; Threads allows 5.`);
  const login = await threads.requireLogin(env);

  const gh = github(env);
  const found = await findNote(gh, slug);
  const file = found && (await gh.file(found.path));
  if (!file) throw new HttpError(404, 'That note no longer exists.');
  const { fm, body } = parseMarkdown(file.text);
  if (fm.syndication?.threads) throw new HttpError(409, 'This note is already on Threads.', { url: fm.syndication.threads });

  const key = threads.progressKey(slug);
  let progress = [];
  try { progress = JSON.parse((await env.ADMIN_KV.get(key)) || '[]'); } catch { progress = []; }
  const ids = await threads.postChain(env, login, { parts }, { progress, save: (done) => env.ADMIN_KV.put(key, JSON.stringify(done)), wait: env.THREADS_WAIT });
  const url = await threads.postUrl(login, ids[0]);
  const res = await publish(env, {
    mode: 'update', slug, date: fm.date, body, files: [], sha: found.sha,
    frontmatter: { ...fm, syndication: { ...(fm.syndication || {}), threads: url } },
  });
  return { url, posts: ids.length, commit: res.commit, sha: res.sha, unchanged: !!res.unchanged };
}

const page = (title, text, status = 200) => new Response(
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>`
  + `<body style="font:17px/1.5 system-ui,sans-serif;max-width:32em;margin:15vh auto;padding:0 20px"><h1 style="font-size:22px">${title}</h1><p>${text}</p><p><a href="/admin/">Back to the admin</a></p>`,
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } },
);
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/* ─── Router ─── */

export async function handle(request, env, route) {
  try {
    await checkAccess(request, env);
    const url = new URL(request.url);
    const q = url.searchParams;
    const gh = () => github(env);
    const key = `${request.method} ${route}`;
    if (request.method !== 'GET') checkSameOrigin(request);

    if (route === 'planner' || route.startsWith('planner/')) {
      const readNote = async (slug) => {
        if (slugError(slug)) return null;
        const g = gh();
        const f = await findNote(g, slug);
        const file = f && (await g.file(f.path));
        if (!file) return null;
        const { fm, body } = parseMarkdown(file.text);
        return { title: fm.title || slug, body, url: noteUrl(slug) };
      };
      const res = await plannerRoute(key, request, env, q, { readNote }, { json, readJson });
      if (res) return res;
    }

    switch (key) {
      case 'GET me':
        return json({ ok: true });
      case 'GET preview': {
        const yt = youtubeId(q.get('url') || '');
        if (yt) return json(await youtubePreview(yt));
        const page = await guardedFetch(q.get('url') || '', { maxBytes: 1.5 * 1024 * 1024, accept: 'text/html,application/xhtml+xml' });
        if (!/html|xml/.test(page.type)) return json({ url: page.url, title: '', site: new URL(page.url).hostname.replace(/^www\./, '') });
        return json(readPreview(new TextDecoder().decode(page.bytes), page.url));
      }
      case 'GET preview-image': {
        const img = await guardedFetch(q.get('url') || '', { maxBytes: 5 * 1024 * 1024, accept: IMAGE_TYPES.join(',') });
        const type = img.type.split(';')[0].trim();
        if (!IMAGE_TYPES.includes(type)) throw new HttpError(415, 'That link is not a picture.');
        return new Response(img.bytes, { headers: { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" } });
      }
      case 'GET notes': {
        // Names only: the admin draws its list from the site's list.json and uses this to add notes not live yet.
        const files = (await gh().names(NOTES_DIR)).map((f) => parseNoteFile(f.name)).filter((f) => f?.slug);
        return json({ notes: files.map(({ ymd, slug }) => ({ ymd, slug })).sort((a, b) => b.ymd.localeCompare(a.ymd) || b.slug.localeCompare(a.slug)) });
      }
      case 'GET note': {
        const slug = q.get('slug') || '';
        if (slugError(slug)) throw new HttpError(400, slugError(slug));
        const g = gh();
        // The list knows the note's day, so read its file straight away; only look it up if it moved.
        const ymd = q.get('ymd') || '';
        let file = /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? await g.file(`${NOTES_DIR}/${ymd}-${slug}.md`) : null;
        if (!file) { const f = await findNote(g, slug); file = f && (await g.file(f.path)); }
        if (!file) throw new HttpError(404, 'That note no longer exists.');
        const { fm, body } = parseMarkdown(file.text);
        return json({ path: file.path, sha: file.sha, markdown: file.text, frontmatter: fm, body });
      }
      case 'GET status':
        return json(await deployStatus(env, q.get('sha')));
      case 'POST publish': {
        const { status, ...rest } = await publish(env, await readJson(request));
        return json(rest, status);
      }
      case 'POST delete':
        return json(await removeNote(env, await readJson(request)));
      case 'GET linkedin/status':
        return json(await linkedin.loginStatus(env));
      case 'GET linkedin/connect':
        return new Response(null, { status: 302, headers: { Location: await linkedin.connectUrl(env), 'Cache-Control': 'no-store' } });
      case 'GET linkedin/callback':
        try {
          const who = await linkedin.finishConnect(env, q);
          const days = Math.round((who.expiresAt - Date.now()) / 86400000);
          return page('LinkedIn connected', `Posting as ${escHtml(who.name || 'you')}. The login lasts ${days} days; the admin reminds you before it runs out. You can close this tab.`);
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          return page('LinkedIn did not connect', escHtml(e.message), e.status);
        }
      case 'POST linkedin/post':
        return json(await shareOnLinkedIn(env, await readJson(request)));
      case 'GET x/status':
        return json(await xapi.loginStatus(env));
      case 'GET x/connect':
        return new Response(null, { status: 302, headers: { Location: await xapi.connectUrl(env), 'Cache-Control': 'no-store' } });
      case 'GET x/callback':
        try {
          const who = await xapi.finishConnect(env, q);
          return page('X connected', `Posting as @${escHtml(who.username || 'you')}. The login renews itself. You can close this tab.`);
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          return page('X did not connect', escHtml(e.message), e.status);
        }
      case 'POST x/post':
        return json(await shareOnX(env, await readJson(request)));
      case 'GET threads/status':
        return json(await threads.loginStatus(env));
      case 'GET threads/connect':
        return new Response(null, { status: 302, headers: { Location: await threads.connectUrl(env), 'Cache-Control': 'no-store' } });
      case 'GET threads/callback':
        try {
          const who = await threads.finishConnect(env, q);
          const days = Math.round((who.expiresAt - Date.now()) / 86400000);
          return page('Threads connected', `Posting as @${escHtml(who.username || 'you')}. The login lasts ${days} days and renews itself when you post. You can close this tab.`);
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          return page('Threads did not connect', escHtml(e.message), e.status);
        }
      case 'POST threads/post':
        return json(await shareOnThreads(env, await readJson(request)));
      default:
        throw new HttpError(404, 'No such admin action.');
    }
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message, ...(err.extra || {}) }, err.status);
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return json({ error: 'The site took too long to answer.' }, 504);
    console.error('admin api error', err);
    return json({ error: 'Something went wrong on the server.' }, 500);
  }
}

async function readJson(request) {
  const text = await request.text();
  // 13 pictures at the 2 MB cap are ~35 MB as base64 text; leave room for the note itself.
  if (text.length > 40 * 1024 * 1024) throw new HttpError(413, 'Too much data in one publish.');
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'Request is not valid JSON.'); }
}
