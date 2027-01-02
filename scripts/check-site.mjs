// Post-build checks for dist/. Run with `npm run check` after `npm run build`.
// deploy.yml and sync-content.yml run it before every deploy; any failure
// blocks the deploy. No third-party dependencies.
//
// Guards (from the 2026-11-24 eng review):
//   1. No third-party resource requests (fonts, images, scripts, styles).
//      Plain <a href> links to other sites are fine; they are navigation.
//   2. Every local resource referenced by HTML/CSS exists in dist/.
//   3. Personal posts moved into Notes (2026-12-09): no /writings/ pages are
//      built, and every old /writings/<slug>/ address 301s to a note page
//      that exists.
//   4. _redirects carries the expected 301s.
//   5. Curated picks render on / and /work/.
//   6. Pages are never hidden until JavaScript runs.
//   7. Notes (2026-12-08): every note meets the shared rules in
//      src/lib/notes-core.mjs, has its page, and is in both RSS feeds;
//      /admin/ is noindex and blocked in robots.txt.
//   8. 404.html exists, so unknown addresses get a real 404, not the homepage.

import { readFile, readdir, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { parseMarkdown, parseNoteFile, validateNote } from '../src/lib/notes-core.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const errors = [];
const fail = (msg) => errors.push(msg);
const exists = (p) => access(p).then(() => true, () => false);

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

// Resource references (things the browser fetches without a click).
function resourceRefs(file, text) {
  const refs = [];
  if (file.endsWith('.html')) {
    for (const m of text.matchAll(/<(?:img|script|source|iframe|video|audio)\b[^>]*?\ssrc="([^"]+)"/gi)) refs.push(m[1]);
    for (const m of text.matchAll(/\ssrcset="([^"]+)"/gi)) for (const part of m[1].split(',')) refs.push(part.trim().split(/\s+/)[0]);
    for (const m of text.matchAll(/<link\b([^>]*)>/gi)) {
      const attrs = m[1];
      const rel = (attrs.match(/\srel="([^"]+)"/i) || [])[1] || '';
      const href = (attrs.match(/\shref="([^"]+)"/i) || [])[1];
      if (href && /\b(stylesheet|preload|icon|modulepreload|prefetch|preconnect|dns-prefetch)\b/i.test(rel)) refs.push(href);
    }
    for (const m of text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) refs.push(...cssUrls(m[1]));
    for (const m of text.matchAll(/\sstyle="([^"]*)"/gi)) refs.push(...cssUrls(m[1]));
  } else if (file.endsWith('.css')) {
    refs.push(...cssUrls(text));
  }
  return refs;
}

function cssUrls(css) {
  const out = [];
  for (const m of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) out.push(m[2]);
  for (const m of css.matchAll(/@import\s+(['"])([^'"]+)\1/gi)) out.push(m[2]);
  return out;
}

async function main() {
  if (!(await exists(DIST))) {
    console.error('dist/ not found. Run `npm run build` first.');
    process.exit(1);
  }
  const files = await walk(DIST);
  const texts = new Map();
  for (const f of files.filter((f) => /\.(html|css)$/.test(f))) texts.set(f, await readFile(f, 'utf8'));

  // 1 + 2: third-party and missing local resources.
  for (const [file, text] of texts) {
    const rel = relative(DIST, file);
    for (const ref of resourceRefs(file, text)) {
      if (/^(data:|#|about:|mailto:)/i.test(ref)) continue;
      if (/^(https?:)?\/\//i.test(ref)) {
        fail(`${rel}: third-party resource ${ref}`);
        continue;
      }
      const clean = decodeURIComponent(ref.split(/[?#]/)[0]);
      const target = clean.startsWith('/') ? join(DIST, clean) : join(dirname(file), clean);
      if (!(await exists(target))) fail(`${rel}: missing local resource ${ref}`);
    }
  }

  // 3: personal posts now live in Notes; old /writings/ addresses must land on a real note.
  if (await exists(join(DIST, 'writings'))) fail('dist/writings/ exists; personal posts live in /notes/ now');
  const movedPosts = [];
  const redirectLines = (await exists(join(DIST, '_redirects'))) ? (await readFile(join(DIST, '_redirects'), 'utf8')).split('\n') : [];
  for (const l of redirectLines) {
    const [from, to] = l.trim().split(/\s+/);
    if (!/^\/writings\/[^/]+\/$/.test(from || '')) continue;
    movedPosts.push(from);
    if (!/^\/notes\/[^/]+\/$/.test(to || '') || !(await exists(join(DIST, to, 'index.html')))) fail(`_redirects sends ${from} to ${to}, which is not a note page`);
  }
  if (movedPosts.length < 22) fail(`_redirects covers ${movedPosts.length} old /writings/<slug>/ addresses, expected all 22`);
  // 7: notes.
  const notesDir = join(ROOT, 'src/content/notes');
  const notes = [];
  for (const f of (await exists(notesDir)) ? (await readdir(notesDir)).filter((f) => f.endsWith('.md')) : []) {
    const file = parseNoteFile(f);
    if (!file) { fail(`src/content/notes/${f}: name must be <yyyy-mm-dd>-<slug>.md`); continue; }
    const { fm } = parseMarkdown(await readFile(join(notesDir, f), 'utf8'));
    for (const e of validateNote(fm, file.slug)) fail(`src/content/notes/${f}: ${e}`);
    notes.push(file.slug);
    const page = join(DIST, 'notes', file.slug, 'index.html');
    if (!(await exists(page))) { fail(`missing note page /notes/${file.slug}/`); continue; }
    // Google needs text, image or video on every posting (Search Console, 2026-12-12).
    const ld = (await readFile(page, 'utf8')).match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    let post = null;
    try { post = ld && JSON.parse(ld[1]); } catch {}
    if (!post) fail(`/notes/${file.slug}/ has no readable structured data`);
    else if (!post.text && !post.image?.length && !post.video) fail(`/notes/${file.slug}/ structured data has no text, image or video`);
  }
  const notesRss = join(DIST, 'notes', 'rss.xml');
  if (await exists(notesRss)) {
    const items = ((await readFile(notesRss, 'utf8')).match(/<item>/g) || []).length;
    if (items !== Math.min(notes.length, 50)) fail(`notes/rss.xml has ${items} items, expected ${Math.min(notes.length, 50)}`);
  } else fail('notes/rss.xml missing');
  const robots = (await exists(join(DIST, 'robots.txt'))) ? await readFile(join(DIST, 'robots.txt'), 'utf8') : '';
  if (!/^Disallow:\s*\/admin\/\s*$/m.test(robots)) fail('robots.txt must contain "Disallow: /admin/"');
  const admin = texts.get(join(DIST, 'admin', 'index.html'));
  if (admin !== undefined && !/<meta name="robots" content="noindex/.test(admin)) fail('admin/index.html must be noindex');

  const rssPath = join(DIST, 'rss.xml');
  if (await exists(rssPath)) {
    const items = ((await readFile(rssPath, 'utf8')).match(/<item>/g) || []).length;
    if (items !== notes.length) fail(`rss.xml has ${items} items, expected ${notes.length} notes`);
  } else fail('rss.xml missing');

  // 4: redirects.
  const redirectsPath = join(DIST, '_redirects');
  if (await exists(redirectsPath)) {
    const r = await readFile(redirectsPath, 'utf8');
    for (const [from, to] of [['/projects', '/work/'], ['/writings/', '/notes/topic/personal/']]) {
      const ok = r.split('\n').some((l) => { const [a, b, c] = l.trim().split(/\s+/); return a === from && b === to && c === '301'; });
      if (!ok) fail(`_redirects missing "${from} ${to} 301"`);
    }
  } else fail('_redirects missing from dist/');

  // 5: curated picks render.
  const curation = JSON.parse(await readFile(join(ROOT, 'src/data/curation.json'), 'utf8'));
  const home = texts.get(join(DIST, 'index.html')) || '';
  const work = texts.get(join(DIST, 'work', 'index.html')) || '';
  for (const u of curation.home || []) if (!home.includes(`href="${u}"`)) fail(`homepage is missing pick ${u}`);
  for (const u of curation.bestOf || []) if (!work.includes(`href="${u}"`)) fail(`/work is missing best-of pick ${u}`);

  // 6: never hide the page until JS runs.
  for (const [file, text] of texts) {
    if (/body\s*\{[^}]*opacity:\s*0/i.test(text)) fail(`${relative(DIST, file)}: body is hidden with opacity:0`);
  }

  // 8: unknown addresses must not fall back to the homepage.
  if (!(await exists(join(DIST, '404.html')))) fail('missing 404.html (Cloudflare Pages would answer unknown addresses with the homepage)');

  if (errors.length) {
    console.error(`check-site: ${errors.length} problem(s)\n  - ${errors.join('\n  - ')}`);
    process.exit(1);
  }
  console.log(`check-site: OK (${texts.size} HTML/CSS files, ${notes.length} notes (${movedPosts.length} old post addresses redirected), ${(curation.home || []).length + (curation.bestOf || []).length} picks)`);
}

main().catch((err) => {
  console.error('check-site crashed:', err);
  process.exit(1);
});
