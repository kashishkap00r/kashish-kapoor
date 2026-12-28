// Notes: the one set of rules for what a note is.
//
// Shared by the admin page (bundled by Astro), the publish Function
// (src/lib/notes-api.mjs), the build (src/content/config.ts + pages) and the
// deploy gate (scripts/check-site.mjs), so a note the admin accepts is a note
// the build accepts. Plain ESM, no Node or browser-only APIs, no dependencies.
//
// A note on disk:  src/content/notes/<yyyy-mm-dd>-<slug>.md
// Its pictures:    public/notes/media/<slug>/<card|1..99>.<webp|jpg>  (served at /notes/media/...)
// Its page:        /notes/<slug>/
//
// Front matter is written one `key: <JSON>` per line. YAML reads JSON values
// as-is, so Astro parses it, and parseMarkdown() below reads it back without
// a YAML library.

export const SITE = 'https://kashishkapoor.com';
// The admin lives on the Pages address: there Cloudflare Access (the Google login) always runs and India is
// served from India. kashishkapoor.com stays "DNS only" for speed (proxied, the free plan served it from
// Paris), which also means Access can't run there, so kashishkapoor.com/admin forwards here.
export const ADMIN_ORIGIN = 'https://kashish-kapoor.pages.dev';
const SITE_HOSTS = new Set(['kashishkapoor.com', 'www.kashishkapoor.com']);
/** Where a request for /admin… should go instead, or null to serve it here. */
export function adminRedirect(url) {
  const u = new URL(url);
  return SITE_HOSTS.has(u.hostname) ? `${ADMIN_ORIGIN}${u.pathname}${u.search}` : null;
}
export const NOTES_DIR = 'src/content/notes';
export const MEDIA_DIR = 'public/notes/media';
export const RESERVED_SLUGS = new Set(['kind', 'topic', 'rss', 'topics', 'page', 'media', 'admin', 'index']);
export const KINDS = ['note', 'link', 'quote', 'image', 'video'];
export const KIND_LABEL = { note: 'Note', link: 'Link', quote: 'Quote', image: 'Image', video: 'Video' };
export const KIND_PLURAL = { note: 'Notes', link: 'Links', quote: 'Quotes', image: 'Images', video: 'Videos' };
export const SEED_TOPICS = ['Markets', 'Business', 'Energy', 'Pharma', 'Policy', 'Tech', 'Life'];
export const MAX_TOPICS = 5;
export const X_LIMIT = 280; // one post of a thread, and X's limit without a subscription
/** One post on X with a subscription: Kashish has X Premium since 28 Dec 2026 (his call: notes go as one long post, not a thread). */
export const X_LONG_LIMIT = 25000;
/** The longest a set of X parts may be, post by post: one post is a long post, a thread keeps 280 a post. */
export const xPartLimit = (count) => (count > 1 ? X_LIMIT : X_LONG_LIMIT);
export const X_URL_LEN = 23; // X counts every link as 23 characters

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+){0,11}$/;
const FILE_RE = /^(card|[1-9][0-9]?)\.(webp|jpg)$/;
const PDF_RE = /^[a-z0-9][a-z0-9-]{0,89}\.pdf$/;
const NOTE_FILE_RE = /^(\d{4}-\d{2}-\d{2})-([a-z0-9-]+)\.md$/;
const IST_OFFSET_MIN = 330;
const FM_ORDER = ['title', 'date', 'topics', 'link', 'quote', 'images', 'doc', 'syndication', 'origin'];
export const MAX_IMAGES = 12;
/** One PDF per note, kept with the site (Cloudflare serves files up to 25 MB; this leaves headroom). */
export const MAX_PDF = 15 * 1024 * 1024;
export const pdfName = (slug) => `${slug}.pdf`;
export const MAX_TOPIC_LEN = 30;

/* ─── Slugs and paths ─── */

export function slugify(text) {
  const words = String(text ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim().split(/\s+/).filter(Boolean);
  let slug = words.slice(0, 12).join('-');
  while (slug.length > 80 && slug.includes('-')) slug = slug.replace(/-[^-]*$/, '');
  slug = slug.slice(0, 80).replace(/-+$/, ''); // one long word has no dash to trim at
  if (slug && !/[a-z]/.test(slug)) slug = `note-${slug}`;
  if (RESERVED_SLUGS.has(slug)) slug = `${slug}-note`;
  return slug;
}

/** Why a slug can't be used, or null when it can. */
export function slugError(slug) {
  if (typeof slug !== 'string' || !slug) return 'Web address is empty.';
  if (slug.length > 80) return 'Web address is longer than 80 characters.';
  if (!SLUG_RE.test(slug)) return 'Web address can only use a-z, 0-9 and single dashes (max 12 words).';
  if (!/[a-z]/.test(slug)) return 'Web address needs at least one letter.';
  if (RESERVED_SLUGS.has(slug)) return `"${slug}" is reserved for the notes pages.`;
  return null;
}

export const fileNameError = (name) => (FILE_RE.test(String(name)) || PDF_RE.test(String(name)) ? null : `Bad file name "${name}".`);

/** yyyy-mm-dd of an ISO date, in India time (where the notes are written). */
export function ymdIST(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return new Date(t + IST_OFFSET_MIN * 60000).toISOString().slice(0, 10);
}

/** ISO string with the +05:30 offset, e.g. 2026-12-08T09:41:00+05:30. */
export function isoIST(date = new Date()) {
  const d = new Date(date.getTime() + IST_OFFSET_MIN * 60000);
  return d.toISOString().slice(0, 19) + '+05:30';
}

export const notePath = (iso, slug) => `${NOTES_DIR}/${ymdIST(iso)}-${slug}.md`;
export const mediaPath = (slug, name) => `${MEDIA_DIR}/${slug}/${name}`;
export const mediaUrl = (slug, name) => `/notes/media/${slug}/${name}`;
export const noteUrl = (slug) => `${SITE}/notes/${slug}/`;

/** { ymd, slug } from a note file name, or null. */
export function parseNoteFile(name) {
  const m = NOTE_FILE_RE.exec(String(name).split('/').pop());
  return m ? { ymd: m[1], slug: m[2] } : null;
}

/** Astro entry id/slug ("2026-12-08-foo" or "2026-12-08-foo.md") → "foo". */
export const urlSlug = (id) => String(id).replace(/\.md$/, '').replace(/^\d{4}-\d{2}-\d{2}-/, '');

export const topicSlug = (t) => slugify(t);

/* ─── Kind ─── */

export function deriveKind(fm) {
  if (fm?.quote?.text) return 'quote';
  if (Array.isArray(fm?.images) && fm.images.length) return fm.images[0]?.video ? 'video' : 'image';
  if (fm?.link?.url) return 'link';
  return 'note';
}

/* ─── Validation ─── */

const isHttp = (u) => { try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; } };
const SYND_HOSTS = { linkedin: /(^|\.)linkedin\.com$/, x: /(^|\.)(x|twitter)\.com$/ };
const posInt = (n) => Number.isInteger(n) && n > 0 && n <= 10000;

/**
 * Every rule a note must meet. Returns a list of plain-English problems
 * (empty when the note is fine). `slug` is the note's URL slug.
 */
export function validateNote(fm, slug) {
  const errs = [];
  const se = slugError(slug);
  if (se) errs.push(se);
  if (!fm || typeof fm !== 'object') return [...errs, 'Note has no front matter.'];

  if (typeof fm.title !== 'string' || !fm.title.trim()) errs.push('Heading is empty.');
  else if (fm.title.length > 200) errs.push('Heading is longer than 200 characters.');

  if (typeof fm.date !== 'string' || Number.isNaN(Date.parse(fm.date))) errs.push('Date is missing or not a date.');

  if (fm.topics !== undefined) {
    if (!Array.isArray(fm.topics) || fm.topics.some((t) => typeof t !== 'string' || !t.trim() || t.length > MAX_TOPIC_LEN)) errs.push(`Topics must be short words (${MAX_TOPIC_LEN} characters max).`);
    else if (fm.topics.length > MAX_TOPICS) errs.push(`At most ${MAX_TOPICS} topics.`);
  }

  const checkImage = (img, label) => {
    if (typeof img?.src !== 'string') return errs.push(`${label} has no file.`);
    const prefix = `/notes/media/${slug}/`;
    if (!img.src.startsWith(prefix) || fileNameError(img.src.slice(prefix.length))) errs.push(`${label} must be uploaded with the note (no outside picture links).`);
    if (!posInt(img.w) || !posInt(img.h)) errs.push(`${label} is missing its width and height.`);
  };

  if (fm.link !== undefined) {
    if (!isHttp(fm.link?.url)) errs.push('Link must start with http:// or https://.');
    if (fm.link?.image !== undefined) checkImage({ src: fm.link.image, w: fm.link.w, h: fm.link.h }, 'Link picture');
  }
  if (fm.doc !== undefined) {
    if (fm.doc?.src !== mediaUrl(slug, pdfName(slug))) errs.push('The PDF must be uploaded with the note.');
    if (typeof fm.doc?.title !== 'string' || !fm.doc.title.trim()) errs.push('The PDF needs a title.');
    else if (fm.doc.title.length > 200) errs.push('The PDF title is longer than 200 characters.');
    if (!Number.isInteger(fm.doc?.size) || fm.doc.size <= 0 || fm.doc.size > MAX_PDF) errs.push('The PDF must be under 15 MB.');
  }
  if (fm.quote !== undefined) {
    if (typeof fm.quote?.text !== 'string' || !fm.quote.text.trim()) errs.push('Quote is empty.');
    if (fm.quote?.url !== undefined && !isHttp(fm.quote.url)) errs.push('Quote link must start with http:// or https://.');
  }
  if (fm.images !== undefined) {
    if (!Array.isArray(fm.images)) errs.push('Pictures must be a list.');
    else {
      if (fm.images.length > MAX_IMAGES) errs.push(`At most ${MAX_IMAGES} pictures.`);
      fm.images.forEach((img, i) => {
        checkImage(img, `Picture ${i + 1}`);
        if (typeof img?.alt !== 'string' || !img.alt.trim()) errs.push(`Picture ${i + 1} needs a short description (for screen readers).`);
        // A video's still frame: the picture links to the video (e.g. the LinkedIn post) behind a play button.
        if (img?.video !== undefined && !isHttp(img.video)) errs.push(`Picture ${i + 1}'s video link must start with http:// or https://.`);
      });
    }
  }
  if (fm.syndication !== undefined) {
    for (const [k, u] of Object.entries(fm.syndication || {})) {
      if (!SYND_HOSTS[k]) errs.push(`Unknown cross-post "${k}".`);
      else if (u && !(isHttp(u) && SYND_HOSTS[k].test(new URL(u).hostname))) errs.push(`${k === 'x' ? 'X' : 'LinkedIn'} link must be a ${k === 'x' ? 'x.com' : 'linkedin.com'} address.`);
    }
  }
  if (fm.origin !== undefined && !isHttp(fm.origin?.url)) errs.push('Original post link must start with http:// or https://.');
  return errs;
}

/* ─── Markdown file ─── */

/** Drop empty values so the file only holds what the note has. */
export function cleanFrontmatter(fm) {
  const out = {};
  const keep = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
  for (const [k, v] of Object.entries(fm || {})) {
    if (!FM_ORDER.includes(k)) continue; // unknown keys never reach the file
    let val = v;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      val = Object.fromEntries(Object.entries(val).filter(([, x]) => keep(x)));
    }
    if (Array.isArray(val)) val = val.map((x) => (x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([, y]) => keep(y))) : x)).filter(keep);
    if (keep(val)) out[k] = val;
  }
  return out;
}

/** JSON for an inline <script> (JSON-LD): no character in it can end the tag. */
export const jsonForScript = (value) =>
  JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * Structured data for one note's page. Google reads SocialMediaPosting as a
 * discussion-forum post, which must carry "text", "image" or "video", so
 * every note gets text (its prose, else the quote, the shared link's title or
 * the note's title) and its pictures as absolute image addresses.
 */
export function noteJsonLd({ data, body, title, url, site = SITE }) {
  const abs = (u) => (/^https?:\/\//.test(u) ? u : `${site}${u.startsWith('/') ? '' : '/'}${u}`);
  const prose = proseText(body).replace(/\s+/g, ' ').trim();
  const text = prose || data.quote?.text?.trim() || data.link?.title?.trim() || title;
  const image = [...(data.images ?? []).map((i) => i.src), ...(data.link?.image ? [data.link.image] : [])]
    .filter(Boolean).map(abs);
  const synd = Object.values(data.syndication ?? {}).filter(Boolean);
  return {
    '@context': 'https://schema.org',
    '@type': 'SocialMediaPosting',
    headline: title,
    text,
    ...(image.length ? { image: [...new Set(image)] } : {}),
    datePublished: data.date,
    url: `${site}${url}`,
    mainEntityOfPage: `${site}${url}`,
    author: { '@type': 'Person', name: 'Kashish Kapoor', url: site },
    ...(data.link ? { sharedContent: { '@type': 'WebPage', url: data.link.url, ...(data.link.title ? { headline: data.link.title } : {}) } } : {}),
    ...(synd.length ? { sameAs: synd } : {}),
  };
}

export function toMarkdown(fm, body) {
  const clean = cleanFrontmatter(fm);
  const keys = FM_ORDER.filter((k) => k in clean);
  const lines = keys.map((k) => `${k}: ${JSON.stringify(clean[k])}`);
  const text = String(body ?? '').replace(/\r\n?/g, '\n').trim();
  return `---\n${lines.join('\n')}\n---\n\n${text}\n`;
}

/** Inverse of toMarkdown(). Plain YAML scalars (unquoted strings, numbers) are read too. */
export function parseMarkdown(text) {
  const src = String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(src);
  if (!m) return { fm: {}, body: src.trim() };
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const raw = kv[2].trim();
    try { fm[kv[1]] = JSON.parse(raw); } catch { fm[kv[1]] = raw.replace(/^'(.*)'$/, '$1'); }
  }
  return { fm, body: m[2].replace(/^\n+/, '').replace(/\s+$/, '') };
}

/* ─── Plain text, for X, LinkedIn, RSS and excerpts ─── */

export function plainText(md) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let list = [];
  const flush = () => { if (list.length) { out.push(list.join(' · ')); list = []; } };
  for (let l of lines) {
    l = l
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/(\*\*|__)(.+?)\1/g, '$2')
      .replace(/(^|[^\w*])[*_](\S(?:.*?\S)?)[*_](?=[^\w*]|$)/g, '$1$2')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^#{1,6}\s+/, '');
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(l);
    if (item) { list.push(item[1].trim()); continue; }
    flush();
    const quote = /^\s*>\s?(.*)$/.exec(l);
    out.push(quote ? (quote[1].trim() ? `“${quote[1].trim()}”` : '') : l.trim());
  }
  flush();
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * The note's own words: plain text without pictures (their descriptions and
 * captions aren't the take). <br> breaks count as line breaks, so posts
 * written with <br><br> between paragraphs keep their paragraphs.
 */
export const proseText = (md) => plainText(String(md ?? '')
  .replace(/<figure[\s\S]*?<\/figure>/gi, '')
  .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/^\s*(?:[-*_]\s*){3,}$/gm, '')); // horizontal rules

export const SHORT_NOTE_WORDS = 80; // notes this short show whole in the /notes stream
export const TEASER_WORDS = 60;
const countWords = (s) => s.split(/\s+/).filter(Boolean).length;

/**
 * Opening paragraphs of a note for the /notes stream, about TEASER_WORDS
 * long; null when the note is short enough to show whole.
 */
export function teaser(md) {
  const text = proseText(md);
  if (countWords(text) <= SHORT_NOTE_WORDS) return null;
  const out = [];
  let n = 0;
  for (const p of text.split(/\n\s*\n/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    const w = countWords(p);
    if (n + w <= TEASER_WORDS) { out.push(p); n += w; continue; }
    if (n < TEASER_WORDS / 2) out.push(`${p.split(' ').slice(0, TEASER_WORDS - n).join(' ').replace(/[\s.,;:!?—-]+$/, '')}…`);
    break;
  }
  return out;
}

/** Reading time in minutes, at 230 words a minute. */
export const readMinutes = (words) => Math.max(1, Math.round(words / 230));

/** First sentence-ish of a note body, for excerpts and suggested headings. */
export function firstSentence(md, max = 90) {
  const t = plainText(md).split('\n').find((l) => l.trim()) || '';
  const s = (/^(.{12,}?[.?!])(\s|$)/.exec(t)?.[1] || t).trim();
  return clipWords(s.replace(/[.]$/, ''), max);
}

export function clipWords(s, max) {
  s = String(s ?? '').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1).replace(/\s+\S*$/, '').replace(/[\s.,;:!?—-]+$/, '');
  return `${cut || s.slice(0, max - 1)}…`;
}

/** Length as X counts it: every http(s) link is 23. */
export function xLength(text) {
  return String(text).replace(/https?:\/\/\S+/g, 'x'.repeat(X_URL_LEN)).length;
}

/** The take, minus its opening when that opening is the heading (auto-suggested headings). */
function takeAfterTitle(title, take) {
  const norm = (x) => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const t = norm(title);
  if (!t) return take;
  const first = /^(.+?[.?!:])(\s+|$)([\s\S]*)$/.exec(take) || [null, take, '', ''];
  if (norm(first[1]) === t) return first[3].trim();
  return take;
}

/**
 * The X version: one long post (X Premium, 28 Dec 2026), the whole note as LinkedIn gets it.
 * Only a note past X's 25,000 is cut, at a word, with "…".
 */
export function xText({ title, body, quote }) {
  const full = xFullText({ title, body, quote });
  return xLength(full) <= X_LONG_LIMIT ? full : clipWords(full, X_LONG_LIMIT);
}

/** The whole note as X text: heading, quote, take; never a link (X shows those less and bills them more). */
export const xFullText = ({ title, body, quote }) => linkedinText({ title, body, quote });

/**
 * The note as a thread: posts of at most 280 characters, split at paragraphs,
 * then sentences, then words. Joined with "\n\n---\n\n" for editing (splitThread reads it back).
 */
export function xThread(text) {
  const fits = (s) => xLength(s) <= X_LIMIT;
  const pieces = [];
  for (const para of String(text).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)) {
    if (fits(para)) { pieces.push(para); continue; }
    let cur = '';
    for (const sentence of para.match(/[^.!?…]+(?:[.!?…]+["”’)]*|$)\s*/g) || [para]) {
      const s = sentence.trim();
      if (!s) continue;
      if (fits(cur ? `${cur} ${s}` : s)) { cur = cur ? `${cur} ${s}` : s; continue; }
      if (cur) pieces.push(cur);
      if (fits(s)) { cur = s; continue; }
      cur = '';
      for (const w of s.split(/\s+/)) {
        if (fits(cur ? `${cur} ${w}` : w)) cur = cur ? `${cur} ${w}` : w;
        else { if (cur) pieces.push(cur); cur = w.slice(0, X_LIMIT); }
      }
    }
    if (cur) pieces.push(cur);
  }
  // Pack short neighbours back together, keeping paragraph breaks.
  const posts = [];
  for (const p of pieces) {
    const last = posts[posts.length - 1];
    if (last && fits(`${last}\n\n${p}`)) posts[posts.length - 1] = `${last}\n\n${p}`;
    else posts.push(p);
  }
  return posts;
}
export const THREAD_BREAK = '\n\n---\n\n';
export const splitThread = (text) => String(text).split(/\n[ \t]*---[ \t]*\n/).map((p) => p.trim()).filter(Boolean);
export const hasLink = (text) => /\b(?:https?:\/\/|www\.)\S/i.test(String(text));

/** The LinkedIn version: heading, the take as plain text, then the note link. */
/** The LinkedIn post: heading, quote, take. No link back to the site: LinkedIn shows posts with outside links to fewer people. */
export function linkedinText({ title, body, quote }) {
  const parts = [String(title ?? '').trim()];
  if (quote?.text) parts.push(`“${quote.text.trim()}”${quote.by ? `\n— ${quote.by.trim()}` : ''}`);
  const take = takeAfterTitle(parts[0], plainText(body));
  if (take) parts.push(take);
  return withoutLinks(parts.filter(Boolean).join('\n\n'));
}

/** The 11-character video id of a YouTube link (watch, youtu.be, shorts, embed, live), or null. */
export function youtubeId(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = u.pathname === '/watch' ? u.searchParams.get('v') : (/^\/(?:shorts|embed|live|v)\/([^/?#]+)/.exec(u.pathname) || [])[1];
  }
  return /^[\w-]{11}$/.test(id || '') ? id : null;
}

/**
 * The pictures a LinkedIn post carries: the note's photos, or for a link note
 * without photos its preview picture (the post itself never carries the link).
 * A note with a PDF posts the PDF instead (LinkedIn posts hold one kind of media).
 */
export function linkedinPictures(fm) {
  return pictureOptions(fm, { pdf: true })[0].pictures;
}

/**
 * What a cross-post can show, best first: the PDF (LinkedIn only: pdf true),
 * the note's own pictures, the link's preview picture, or nothing. The first
 * is the default; Kashish can pick another in the admin.
 */
export function pictureOptions(fm, { pdf = false } = {}) {
  const out = [];
  if (pdf && fm?.doc) out.push({ key: 'pdf', label: 'The PDF', pictures: [] });
  const n = fm?.images?.length || 0;
  if (n) out.push({ key: 'mine', label: n > 1 ? `My ${n} pictures` : 'My picture', pictures: fm.images.map((i) => ({ src: i.src, alt: i.alt || '' })) });
  if (fm?.link?.image) out.push({ key: 'preview', label: 'Link preview', pictures: [{ src: fm.link.image, alt: fm.link.title || fm.title || '' }] });
  out.push({ key: 'none', label: 'No picture', pictures: [] });
  return out;
}

/** The option called show (or the default when show is empty); null if this note has no such option. */
export function pickPictures(fm, show, opts) {
  const all = pictureOptions(fm, opts);
  return show ? all.find((o) => o.key === show) || null : all[0];
}

/**
 * A post on X (x.com or twitter.com, any of their hosts), as its x.com address:
 * at the end of a post, X shows it as a quoted post. Null for anything else.
 */
export function xStatus(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(?:www|mobile|m)\./, '');
  if (host !== 'x.com' && host !== 'twitter.com') return null;
  const m = /^\/(?:i\/web|([A-Za-z0-9_]{1,15}))\/status(?:es)?\/(\d{1,25})(?:\/|$)/.exec(u.pathname);
  if (!m) return null;
  const user = m[1] && m[1] !== 'i' ? m[1] : '';
  return { url: `https://x.com/${user || 'i/web'}/status/${m[2]}`, user, id: m[2] };
}

/** Text with every web address taken out (LinkedIn posts carry none), tidied where they stood. */
export const withoutLinks = (text) => String(text)
  .replace(/<?\b(?:https?:\/\/|www\.)[^\s<>]*[^\s<>.,;:!?)'"”’]>?/gi, '')
  .replace(/\(\s*\)|\[\s*\]/g, '')
  .replace(/[ \t]+([.,;:!?])(?=\s|$)/g, '$1') // not a smiley like :(
  .replace(/[ \t]{2,}/g, ' ')
  .replace(/[ \t]+$/gm, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim();
