// Import LinkedIn posts from LinkedIn's own data export.
//
// LinkedIn has no public feed or self-serve API for personal posts, so the
// source is the official archive: LinkedIn → Settings & Privacy → Data privacy
// → "Get a copy of your data" → Shares.csv (date, post link, post text,
// shared link, media, visibility).
//
//   npm run import:linkedin -- path/to/Shares.csv
//
// Writes src/data/linkedin.json (newest first) with only what /work shows:
// date, link, a title (first line) and a short excerpt. Skips posts that
// are connections-only, pure reshares with no text, and any URL listed in
// src/data/sources.json → linkedin.exclude. Re-run whenever you export again.
// No third-party dependencies.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src/data/linkedin.json');
const MIN_TEXT = 40;          // shorter posts are usually bare reshares
const TITLE_MAX = 120;
const EXCERPT_MAX = 240;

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
    .trim();
}

const clip = (s, n) => (s.length <= n ? s : s.slice(0, n).replace(/\s+\S*$/, '').replace(/[\s.,;:!?-]+$/, '') + '…');

export function toPost(text, date, url) {
  const lines = cleanText(text).split('\n').map((l) => l.trim()).filter(Boolean);
  let first = lines[0] || '';
  let rest = lines.slice(1);
  // A long opening line: use its first sentence as the title, the remainder as excerpt.
  if (first.length > TITLE_MAX) {
    const m = first.match(/^(.{20,}?[.?!])\s+(.*)$/);
    if (m && m[1].length <= TITLE_MAX) { rest = [m[2], ...rest]; first = m[1]; }
  }
  const title = clip(first, TITLE_MAX);
  const excerpt = clip(rest.join(' ').replace(/\s+/g, ' '), EXCERPT_MAX);
  return { date, url, title, excerpt };
}

async function main() {
  const src = process.argv[2];
  if (!src) {
    console.error('Usage: npm run import:linkedin -- path/to/Shares.csv');
    process.exit(1);
  }
  const rows = parseCsv((await readFile(src, 'utf8')).replace(/^﻿/, ''));
  const head = rows.shift().map((h) => h.trim().toLowerCase());
  const col = (...names) => head.findIndex((h) => names.includes(h));
  const iDate = col('date'), iLink = col('sharelink', 'share link', 'url'), iText = col('sharecommentary', 'commentary', 'text');
  const iVis = col('visibility');
  if (iDate < 0 || iLink < 0 || iText < 0) {
    console.error(`Unexpected columns: ${head.join(', ')}`);
    process.exit(1);
  }

  let exclude = [];
  try { exclude = JSON.parse(await readFile(join(ROOT, 'src/data/sources.json'), 'utf8')).linkedin?.exclude ?? []; } catch {}

  const tally = {};
  const out = [];
  let short = 0, privateOnes = 0, excluded = 0;
  for (const r of rows) {
    const vis = iVis >= 0 ? (r[iVis] || '').trim() : '';
    tally[vis || '(none)'] = (tally[vis || '(none)'] || 0) + 1;
    if (/connection/i.test(vis)) { privateOnes++; continue; }
    const url = (r[iLink] || '').trim();
    if (!url || exclude.includes(url)) { excluded++; continue; }
    const text = cleanText(r[iText]);
    if (text.length < MIN_TEXT) { short++; continue; }
    const d = new Date((r[iDate] || '').trim().replace(' ', 'T') + 'Z');
    if (isNaN(d)) continue;
    out.push(toPost(text, d.toISOString(), url));
  }
  out.sort((a, b) => b.date.localeCompare(a.date));
  await writeFile(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`LinkedIn: ${out.length} posts → src/data/linkedin.json`);
  console.log(`  skipped: ${privateOnes} connections-only, ${short} with little or no text, ${excluded} excluded/no link`);
  console.log(`  visibility values seen: ${JSON.stringify(tally)}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error('import-linkedin failed:', err); process.exit(1); });
}
