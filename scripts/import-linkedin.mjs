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
// shared link (if any) becomes the note's source card; topics come from what
// the post is about (topicsFor). Skips posts that are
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

// LinkedIn exports hashtags as {hashtag|\#|ai}, sometimes escapes characters,
// and (in the full archive) wraps every line in quotes: line"\n""\n"next.
export function cleanText(t) {
  return boldLetters((t || '').replace(/\r/g, '').replace(/"\n"/g, '\n'))
    .replace(/\{hashtag\|\\?#\|([^}]+)\}/g, '#$1')
    .replace(/\\([()[\]#*_~-])/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// LinkedIn "bold" is Unicode maths letters (𝗟𝗶𝘀𝘁). Turn them back into plain
// letters, and a run of them into **bold**.
const STYLED = /[\u{1D400}-\u{1D7FF}]/u;
export function boldLetters(text) {
  return text.replace(/[\u{1D400}-\u{1D7FF}](?:[\u{1D400}-\u{1D7FF} '’,:&()/-]*[\u{1D400}-\u{1D7FF}])?/gu,
    (run) => `**${run.normalize('NFKC')}**`)
    .replace(/\*\*([^*\n]*?)\*\*(\s*)\*\*/g, '**$1$2') // join runs split by a space
    .replace(STYLED, (c) => c.normalize('NFKC'));
}

/** Hashtag lines at the end of a post: dropped from the text, kept as hints for its topics. */
export function trailingTags(text) {
  const lines = text.split('\n');
  const tags = [];
  while (lines.length && /^\s*(#[\p{L}\p{N}_]+[\s,]*)*$/u.test(lines[lines.length - 1])) {
    tags.push(...(lines.pop().match(/#[\p{L}\p{N}_]+/gu) || []));
  }
  return { text: lines.join('\n').trim(), tags: tags.map((t) => t.slice(1).toLowerCase()) };
}

/** The number in a LinkedIn post address (share, activity or ugcPost), the same whichever form it is in. */
export function postId(url) {
  const m = /(?:share|activity|ugcPost)(?::|%3A)(\d{6,})/i.exec(String(url || ''));
  return m ? m[1] : null;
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
  return { title: first.replace(/\*\*/g, '').replace(/[.:]$/, '').trim(), body: rest };
}

// Topics from what a post is about. Each word list scores a topic; words in
// the heading count double, and the post's own hashtags count most.
const TOPIC_WORDS = {
  Markets: 'stock markets?|share markets?|markets?|nifty\w*|sensex|stocks?|shares|equit(?:y|ies)|valuations?|ipos?|trad(?:ing|ers?)|f&o|derivatives?|options|rall(?:y|ied|ies)|bull(?:s|ish)?|bear(?:s|ish)?|fiis?|diis?|p/e|market caps?|portfolios?|multibaggers?|dividends?|small ?caps?|mid ?caps?|index funds?|investors?|investing|investments?|equityresearch|stockmarket|sharemarket',
  Money: 'sips?|mutual funds?|mutualfunds|insurance|tax(?:es)?|retire(?:ment|d)?|savings?|financial planning|fixed deposits?|fds?|emergency funds?|credit cards?|emis?|financial (?:independence|freedom)|financialfreedom|salar(?:y|ies)|wealth|compounding|personal ?finance|ppf|elss|term plans?|money',
  Banking: 'banks?|banking|nbfcs?|lend(?:ing|ers?)|loans?|rbi|npas?|microfinance|mfis?|deposits?|credit|borrowers?|gold loans?',
  Economy: 'gdp|inflation|interest rates?|repo|mpc|fiscal|deficits?|rupee|econom(?:y|ic|ics|ies)|recession|monetary|union budget|budget|cpi|wpi|exports?|imports?|tariffs?',
  Policy: 'sebi|regulat\w+|government|govt|ministry|polic(?:y|ies)|laws?|pli|gst|circulars?|ban(?:ned)?|rules',
  Business: 'business(?:es)?|compan(?:y|ies)|revenues?|profit(?:s|ability|able)?|margins?|startups?|strateg(?:y|ies)|quarter(?:ly)?|earnings|brands?|ceos?|founders?|customers?|market share|unit economics|d2c|e-?commerce|zomato|swiggy|paytm|reliance|tata|adani|industry|sector',
  Energy: 'solar|power (?:sector|plants?|demand|generation|purchase)|electricity|coal|oil|crude|evs?|electric vehicles?|batter(?:y|ies)|renewables?|energy transition|clean energy|grid|wind (?:power|energy)|hydrogen|natural gas|discoms?|thermal|nuclear',
  Tech: 'ai|artificial intelligence|tech(?:nology)?|software|apps?|digital|upi|fintech|chatgpt|llms?|internet|saas|claude|gemini|coding',
  Crypto: 'bitcoin|btc|crypto\w*|blockchain|ethereum|nfts?|web3',
  Careers: 'jobs?|internships?|interns?|mba|cfa|careers?|resumes?|cv|interviews?|hiring|placements?|colleges?|campus|freshers?|cat|recruit\w*|bst',
  Books: 'books?|reading list|authors?|novels?',
  YouTube: 'youtube\\w*|subscrib\\w*|my channel|new video|10-minute finance|all things compounding',
  Health: 'health(?:wise)?|healthy|protein|diet|gym|workouts?|sleep|fitness|nutrition|weight|exercise|running|marathon|calories',
  Life: 'life|happiness|happy|habits?|productivity|mindset|motivation|failures?|discipline|parents|friends?|learning|lessons?|myself|gratitude|grateful',
  Writing: 'writing|writers?|newsletters?|blog(?:s|ging)?|content|stories|storytelling|podcasts?',
};
const TOPIC_RE = Object.fromEntries(Object.entries(TOPIC_WORDS).map(([k, v]) => [k, new RegExp(`(?<![\\w&])(?:${v})(?![\\w&])`, 'gi')]));
const count = (re, text) => (String(text).match(re) || []).length;

/** Up to 3 topics for a post: the strongest scores of 2 or more, else its single best, else Life. */
export function topicsFor({ title = '', body = '', tags = [] }) {
  const hint = tags.join(' ');
  const scores = Object.entries(TOPIC_RE)
    .map(([k, re]) => [k, count(re, body) + 2 * count(re, title) + 3 * count(re, hint)])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  const strong = scores.filter(([, n]) => n >= 2).slice(0, 3).map(([k]) => k);
  return strong.length ? strong : scores.length ? [scores[0][0]] : ['Life'];
}

const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s/;
/**
 * LinkedIn posts break lines without blank lines between them; markdown would
 * run those lines together. A line followed by more text keeps its break
 * (two trailing spaces), except before a list item, which breaks anyway.
 */
export function keepLineBreaks(md) {
  const lines = md.split('\n');
  return lines.map((l, i) => {
    const next = lines[i + 1];
    if (next === undefined || !l.trim() || !next.trim() || LIST_ITEM.test(next) || /^\s*#/.test(l)) return l;
    return l.replace(/\s*$/, '  ');
  }).join('\n');
}

/** Text reduced to lowercase letters, digits and single spaces, for matching. */
export const plainKey = (t) => String(t).toLowerCase().normalize('NFKC').replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ').trim();

/** Is this post a copy of a note already here? Same heading, or the same opening lines. */
export function copyOf(post, notes) {
  const t = plainKey(post.title);
  const start = plainKey(post.text).slice(0, 60);
  return notes.find((n) => (t.length > 15 && n.title && (n.title.includes(t) || t.includes(n.title)))
    || (start.length >= 60 && n.start.includes(start))) || null;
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
  const used = new Set(), imported = new Set(), existing = [];
  for (const f of (await readdir(dir)).filter((f) => f.endsWith('.md'))) {
    used.add(f.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/, ''));
    const { fm, body } = parseMarkdown(await readFile(join(dir, f), 'utf8'));
    existing.push({ file: f, title: plainKey(fm.title || ''), start: plainKey(body).slice(0, 400) });
    // Posted from here or imported before: match by the post's number, whatever form its address takes.
    for (const u of [fm.origin?.url, fm.syndication?.linkedin]) if (u) imported.add(postId(u) || u);
  }

  const skipped = { connections: 0, short: 0, excluded: 0, already: 0, ownSite: 0, copies: 0, invalid: 0 };
  const out = [];
  const seen = new Set(); // the full archive repeats a post once per thumbnail size
  for (const r of rows) {
    const url = (r[iLink] || '').trim();
    if (seen.has(url)) continue;
    seen.add(url);
    if (iVis >= 0 && /connection/i.test(r[iVis] || '')) { skipped.connections++; continue; }
    if (!url || exclude.includes(url)) { skipped.excluded++; continue; }
    if (imported.has(postId(url) || url)) { skipped.already++; continue; }
    const shared = iShared >= 0 ? (r[iShared] || '').trim() : '';
    // A post sharing a page of this site: that page is already here.
    if (/^https?:\/\/(?:www\.)?kashishkapoor\.com\//i.test(shared)) { skipped.ownSite++; continue; }
    const { text, tags } = trailingTags(cleanText(r[iText]));
    if (text.length < MIN_TEXT) { skipped.short++; continue; }
    const { title, body } = splitPost(text);
    const copy = copyOf({ title, text }, existing);
    if (copy) { skipped.copies++; console.log(`  same as ${copy.file}: skip "${title.slice(0, 60)}"`); continue; }
    const date = csvDate(r[iDate]);
    if (!date) { skipped.invalid++; continue; }
    let base = slugify(title).split('-').slice(0, 8).join('-') || 'linkedin-post';
    if (slugError(base)) base = `linkedin-${base}`.slice(0, 60).replace(/-$/, '');
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    const topics = topicsFor({ title, body, tags });
    const fm = { title, date, topics, origin: { site: 'linkedin', url }, ...(/^https?:\/\//.test(shared) ? { link: { url: shared } } : {}) };
    const errs = validateNote(fm, slug);
    if (errs.length) { skipped.invalid++; console.warn(`  skip ${url}: ${errs.join('; ')}`); continue; }
    used.add(slug);
    out.push({ path: join(ROOT, notePath(date, slug)), slug, title, topics, md: toMarkdown(fm, keepLineBreaks(body)) });
  }

  for (const n of out) {
    if (existsSync(n.path)) continue;
    if (write) await writeFile(n.path, n.md);
  }
  console.log(`LinkedIn → notes: ${out.length} ${write ? 'written to' : 'would be written to (add --write)'} ${NOTES_DIR}/`);
  for (const n of out.slice(0, 5)) console.log(`  /notes/${n.slug}/  ${n.title}`);
  if (out.length > 5) console.log(`  … and ${out.length - 5} more`);
  console.log(`  skipped: ${skipped.connections} connections-only, ${skipped.short} with little text, ${skipped.excluded} excluded/no link, ${skipped.already} already on the site, ${skipped.ownSite} sharing this site, ${skipped.copies} copies of notes here, ${skipped.invalid} invalid`);
  const byTopic = {};
  for (const n of out) for (const t of n.topics) byTopic[t] = (byTopic[t] || 0) + 1;
  console.log(`  topics: ${Object.entries(byTopic).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error('import-linkedin failed:', err); process.exit(1); });
}
