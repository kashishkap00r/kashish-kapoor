// Import past LinkedIn posts as notes, from LinkedIn's own data export.
//
// LinkedIn has no feed or self-serve API for personal posts, so the source is
// the official archive: LinkedIn → Settings & Privacy → Data privacy →
// "Get a copy of your data" → Shares.csv.
//
//   npm run import:linkedin -- path/to/Shares.csv            (preview, writes nothing)
//   npm run import:linkedin -- path/to/Shares.csv --write    (writes the notes)
//
// Each post becomes src/content/notes/<date>-<slug>.md with origin
// {site: linkedin, url}, so its page says "First posted on LinkedIn". The
// shared link (if any) becomes the note's source card. Skips posts that are
// connections-only, bare reshares with little text, URLs listed in
// src/data/sources.json → linkedin.exclude, and posts already imported
// (matched by their LinkedIn URL). Never overwrites a file. No dependencies.

import { readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { slugify, slugError, notePath, isoIST, validateNote, toMarkdown, parseMarkdown, NOTES_DIR, clipWords } from '../src/lib/notes-core.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIN_TEXT = 40;          // shorter posts are usually bare reshares
const TITLE_MAX = 120;

// RFC 4180 CSV: quoted fields, "" escapes, newlines inside quotes.
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

// LinkedIn exports hashtags as {hashtag|\#|ai} and sometimes escapes characters.
export function cleanText(t) {
  return (t || '')
    .replace(/\{hashtag\|\\?#\|([^}]+)\}/g, '#$1')
    .replace(/\\([()[\]#*_~-])/g, '$1')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Heading = the opening line (or its first sentence when long); body = the rest. */
export function splitPost(text) {
  const lines = cleanText(text).split('\n');
  const firstIdx = lines.findIndex((l) => l.trim());
  let first = (lines[firstIdx] || '').trim();
  let rest = lines.slice(firstIdx + 1).join('\n').trim();
  if (first.length > TITLE_MAX) {
    const m = /^(.{20,}?[.?!])\s+(.*)$/.exec(first);
    if (m && m[1].length <= TITLE_MAX) { first = m[1]; rest = `${m[2]}\n\n${rest}`.trim(); }
    else { rest = `${first}\n\n${rest}`.trim(); first = clipWords(first, TITLE_MAX); }
  }
  return { title: first.replace(/[.:]$/, ''), body: rest };
}

/** CSV date ("2024-03-01 10:22:11", UTC) → ISO in India time. */
export function csvDate(s) {
  const d = new Date(`${String(s).trim().replace(' ', 'T')}Z`);
  return Number.isNaN(d.valueOf()) ? null : isoIST(d);
}

async function main() {
  const [src, flag] = process.argv.slice(2);
  if (!src) {
    console.error('Usage: npm run import:linkedin -- path/to/Shares.csv [--write]');
    process.exit(1);
  }
  const write = flag === '--write';
  const rows = parseCsv((await readFile(src, 'utf8')).replace(/^﻿/, ''));
  const head = rows.shift().map((h) => h.trim().toLowerCase());
  const col = (...names) => head.findIndex((h) => names.includes(h));
  const iDate = col('date'), iLink = col('sharelink', 'share link', 'url'), iText = col('sharecommentary', 'commentary', 'text');
  const iShared = col('sharedurl', 'shared url'), iVis = col('visibility');
  if (iDate < 0 || iLink < 0 || iText < 0) {
    console.error(`Unexpected columns: ${head.join(', ')}`);
    process.exit(1);
  }

  let exclude = [];
  try { exclude = JSON.parse(await readFile(join(ROOT, 'src/data/sources.json'), 'utf8')).linkedin?.exclude ?? []; }
  catch (err) {
    // A broken sources.json must not quietly empty the "never import these" list.
    if (err.code !== 'ENOENT') throw new Error(`src/data/sources.json could not be read: ${err.message}`);
  }

  // What's already there: slugs in use and LinkedIn URLs already imported.
  const dir = join(ROOT, NOTES_DIR);
  const used = new Set(), imported = new Set();
  for (const f of (await readdir(dir)).filter((f) => f.endsWith('.md'))) {
    used.add(f.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/, ''));
    const { fm } = parseMarkdown(await readFile(join(dir, f), 'utf8'));
    if (fm.origin?.url) imported.add(fm.origin.url);
  }

  const skipped = { connections: 0, short: 0, excluded: 0, already: 0, invalid: 0 };
  const out = [];
  for (const r of rows) {
    const url = (r[iLink] || '').trim();
    if (iVis >= 0 && /connection/i.test(r[iVis] || '')) { skipped.connections++; continue; }
    if (!url || exclude.includes(url)) { skipped.excluded++; continue; }
    if (imported.has(url)) { skipped.already++; continue; }
    const text = cleanText(r[iText]);
    if (text.length < MIN_TEXT) { skipped.short++; continue; }
    const date = csvDate(r[iDate]);
    if (!date) { skipped.invalid++; continue; }
    const { title, body } = splitPost(text);
    let base = slugify(title).split('-').slice(0, 8).join('-') || 'linkedin-post';
    if (slugError(base)) base = `linkedin-${base}`.slice(0, 60).replace(/-$/, '');
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    const shared = iShared >= 0 ? (r[iShared] || '').trim() : '';
    const fm = { title, date, origin: { site: 'linkedin', url }, ...(/^https?:\/\//.test(shared) ? { link: { url: shared } } : {}) };
    const errs = validateNote(fm, slug);
    if (errs.length) { skipped.invalid++; console.warn(`  skip ${url}: ${errs.join('; ')}`); continue; }
    used.add(slug);
    out.push({ path: join(ROOT, notePath(date, slug)), slug, title, md: toMarkdown(fm, body) });
  }

  for (const n of out) {
    if (existsSync(n.path)) continue;
    if (write) await writeFile(n.path, n.md);
  }
  console.log(`LinkedIn → notes: ${out.length} ${write ? 'written to' : 'would be written to (add --write)'} ${NOTES_DIR}/`);
  for (const n of out.slice(0, 5)) console.log(`  /notes/${n.slug}/  ${n.title}`);
  if (out.length > 5) console.log(`  … and ${out.length - 5} more`);
  console.log(`  skipped: ${skipped.connections} connections-only, ${skipped.short} with little text, ${skipped.excluded} excluded/no link, ${skipped.already} already imported, ${skipped.invalid} invalid`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error('import-linkedin failed:', err); process.exit(1); });
}
