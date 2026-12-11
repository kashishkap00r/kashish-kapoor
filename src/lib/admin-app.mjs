// The /admin/ page's script (bundled by Astro). Screens: compose,
// published (share to LinkedIn/X), all notes and the video planner (planner-app.mjs). Drafts live on this device:
// text in localStorage, photos in IndexedDB. A draft is removed only after the
// server confirms the publish.

import { openPlanner } from './planner-app.mjs';
import {
  slugify, slugError, isoIST, ymdIST, mediaUrl, noteUrl, firstSentence, clipWords,
  xText, xLength, xThread, xFullText, splitThread, hasLink, THREAD_BREAK, threadsChain, threadsLength, THREADS_LIMIT, linkedinText, pictureOptions, pickPictures, xStatus, pdfName, MAX_PDF, KIND_LABEL, SEED_TOPICS, MAX_TOPICS, MAX_TOPIC_LEN, MAX_IMAGES, X_LIMIT,
} from './notes-core.mjs';

const $ = (s, el = document) => el.querySelector(s);
const API = '/admin/api/';
const DRAFTS = 'notes-admin:drafts';
const CURRENT = 'notes-admin:current';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const dayLabel = (iso) => new Date(iso).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });

/* ─── Photos in IndexedDB ─── */
const idb = (() => {
  let dbp;
  const open = () => (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('notes-admin', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('blobs');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('blobs', mode);
      const req = fn(t.objectStore('blobs'));
      t.oncomplete = () => res(req?.result);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    get: (k) => tx('readonly', (s) => s.get(k)),
    put: (k, v) => tx('readwrite', (s) => s.put(v, k)),
    delPrefix: (p) => tx('readwrite', (s) => s.delete(IDBKeyRange.bound(p, `${p}￿`))),
  };
})();

/* ─── Pictures: resize in the browser to WebP (JPEG where WebP can't be made, e.g. iPhone) ─── */
async function resize(blob, maxSide) {
  let src;
  try { src = await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
  catch {
    src = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('That file is not a picture this browser can read.')); i.src = URL.createObjectURL(blob); });
  }
  const sw = src.width, sh = src.height;
  let scale = Math.min(1, maxSide / Math.max(sw, sh));
  for (let tries = 0; tries < 4; tries++) {
    const w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(src, 0, 0, w, h);
    const enc = (type, q) => new Promise((r) => c.toBlob(r, type, q));
    let out = await enc('image/webp', 0.82);
    if (!out || out.type !== 'image/webp') out = await enc('image/jpeg', 0.85);
    if (out.size <= 1.9 * 1024 * 1024) return { blob: out, w, h, ext: out.type === 'image/webp' ? 'webp' : 'jpg' };
    scale *= 0.75;
  }
  throw new Error('That picture is too large even after shrinking it.');
}
const toBase64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });

/* ─── API ─── */
async function api(route, body) {
  let r;
  try {
    r = await fetch(API + route, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new Error('No connection. Your draft is safe on this device; try again when you are online.');
  }
  const type = r.headers.get('Content-Type') || '';
  const data = type.includes('json') ? await r.json().catch(() => ({})) : null;
  if (!r.ok) {
    if (r.status === 401 || (!data && r.redirected)) throw Object.assign(new Error('Your login ran out. Reload the page to sign in again (your draft is kept).'), { status: 401 });
    throw Object.assign(new Error(data?.error || `Server error ${r.status}.`), { status: r.status, data });
  }
  if (!data) throw new Error('Unexpected answer from the server. Reload and sign in again.');
  return data;
}

/* ─── State ─── */
const blank = () => ({
  id: uid(), mode: 'create', updated: Date.now(),
  url: '', linkTitle: '', linkSite: '', linkImage: null, linkW: null, linkH: null, card: null, // card: {ext,w,h} with blob in IDB
  take: '', quote: null, photos: [], doc: null, // doc: { title, size, src? } with the file in IDB until published
  title: '', titleEdited: false, topics: [],
  date: '', dateEdited: false, slug: '', slugEdited: false,
  sha: null, extra: {}, // extra: syndication/origin kept on edits
});
let S = blank();
const urls = new Map(); // idb key -> object URL for previews
let topicsKnown = [...SEED_TOPICS];
let lastPublished = null; // { slug, fm, body, sha, commit }

const drafts = () => { try { return JSON.parse(localStorage.getItem(DRAFTS) || '{}'); } catch { return {}; } };
const hasContent = (s) => !!(s.url || s.take.trim() || s.title.trim() || s.quote?.text || s.photos.length || s.doc);
let saveTimer;
function saveDraft(now = false) {
  clearTimeout(saveTimer);
  const run = () => {
    const all = drafts();
    if (hasContent(S)) { S.updated = Date.now(); all[S.id] = S; } else delete all[S.id];
    try { localStorage.setItem(DRAFTS, JSON.stringify(all)); localStorage.setItem(CURRENT, S.id); }
    catch { showError('This device is out of space for drafts. Publish or delete some drafts.'); }
  };
  if (now) run(); else saveTimer = setTimeout(run, 500);
}
async function dropDraft(id) {
  const all = drafts();
  delete all[id];
  localStorage.setItem(DRAFTS, JSON.stringify(all));
  await idb.delPrefix(`${id}/`).catch(() => {});
}

/* ─── Messages ─── */
function showError(msg, good = false) {
  const b = $('#banner');
  $('span', b).textContent = msg;
  b.classList.toggle('good', good);
  b.hidden = false;
  if (!good) b.scrollIntoView({ block: 'nearest' });
}
const hideError = () => { $('#banner').hidden = true; };

/* ─── Screens ─── */
function show(screen) {
  document.body.dataset.s = screen;
  document.querySelectorAll('[data-nav]').forEach((a) => a.toggleAttribute('aria-current', a.dataset.nav === screen));
  if (screen === 'list') renderList();
  if (screen === 'planner') openPlanner();
  window.scrollTo(0, 0);
}
function route() {
  const s = location.hash.slice(1);
  if (s === 'list') show('list');
  else if (s === 'planner') show('planner');
  else if (s === 'done' && lastPublished) show('done');
  else show('compose');
}

/* ─── Compose: fill + read the form ─── */
const F = {};
function fill() {
  F.url.value = S.url;
  F.take.value = S.take;
  F.title.value = S.title;
  F.qtext.value = S.quote?.text || '';
  F.qby.value = S.quote?.by || '';
  F.qurl.value = S.quote?.url || '';
  $('#quote').hidden = !S.quote;
  $('#add-quote').hidden = !!S.quote;
  F.date.value = (S.date || isoIST()).slice(0, 16);
  F.slug.value = S.slug;
  F.slug.readOnly = S.mode === 'update';
  $('#delete').hidden = S.mode !== 'update';
  const mode = $('#mode');
  mode.hidden = S.mode !== 'update';
  mode.textContent = S.mode === 'update' ? `Editing /notes/${S.slug}/` : '';
  $('#publish').textContent = S.mode === 'update' ? 'Save changes' : 'Publish';
  $('#url-status').textContent = '';
  renderCard(); renderPhotos(); renderDoc(); renderTopics(); suggest();
}

function suggest() {
  if (!S.titleEdited) {
    S.title = clipWords(firstSentence(S.take, 120) || S.linkTitle || (S.quote?.text ? firstSentence(S.quote.text, 120) : ''), 120);
    F.title.value = S.title;
  }
  if (S.mode === 'create' && !S.slugEdited) {
    S.slug = slugify(S.title).split('-').slice(0, 8).join('-');
    F.slug.value = S.slug;
  }
  const err = S.slug ? slugError(S.slug) : null;
  const hint = $('#slug-hint');
  hint.textContent = err || (S.slug ? noteUrl(S.slug).replace('https://', '') : '');
  hint.className = `hint ${err ? 'bad' : ''}`;
}

async function blobURL(key) {
  if (urls.has(key)) return urls.get(key);
  const b = await idb.get(key);
  if (!b) return null;
  const u = URL.createObjectURL(b);
  urls.set(key, u);
  return u;
}

async function renderCard() {
  const el = $('#card');
  if (!S.url) { el.innerHTML = ''; return; }
  const img = S.card ? await blobURL(`${S.id}/card`) : S.linkImage;
  let site = S.linkSite;
  try { site ||= new URL(S.url).hostname.replace(/^www\./, ''); } catch {}
  el.innerHTML = `<div class="acard ${img ? '' : 'noimg'}"><div><span class="dom">${esc(site)} ↗</span><span class="tt">${esc(S.linkTitle || S.url)}</span></div>${img ? `<img src="${esc(img)}" alt="">` : ''}</div>
    <details class="cardedit"><summary>Edit card</summary>
      <input data-c="title" value="${esc(S.linkTitle)}" placeholder="Title of the article" aria-label="Title of the article">
      <input data-c="site" value="${esc(S.linkSite)}" placeholder="Site name" aria-label="Site name">
      ${img ? '<button type="button" class="ghost" data-c="noimg">Remove picture</button>' : ''}
    </details>`;
  el.querySelectorAll('input[data-c]').forEach((i) => i.addEventListener('input', () => {
    if (i.dataset.c === 'title') S.linkTitle = i.value; else S.linkSite = i.value;
    $('.tt', el).textContent = S.linkTitle || S.url;
    $('.dom', el).textContent = `${S.linkSite || site} ↗`;
    suggest(); saveDraft();
  }));
  $('[data-c=noimg]', el)?.addEventListener('click', () => { S.card = null; S.linkImage = null; renderCard(); saveDraft(); });
}

async function renderPhotos() {
  const el = $('#photos');
  const items = await Promise.all(S.photos.map(async (p) => ({ p, src: p.src || (await blobURL(`${S.id}/${p.name}`)) })));
  el.innerHTML = items.map(({ p, src }, i) => `<div class="ph" data-i="${i}">
      ${src ? `<img src="${esc(src)}" alt="">` : '<span></span>'}
      <div><input data-p="alt" value="${esc(p.alt)}" placeholder="Describe it (needed, for screen readers)" aria-label="Photo ${i + 1} description">
      <input data-p="caption" value="${esc(p.caption)}" placeholder="Caption (optional)" aria-label="Photo ${i + 1} caption">
      <button type="button" class="ghost" data-p="remove">Remove photo</button></div></div>`).join('');
  el.querySelectorAll('.ph').forEach((row) => {
    const p = S.photos[Number(row.dataset.i)];
    row.querySelectorAll('input').forEach((i) => i.addEventListener('input', () => { p[i.dataset.p] = i.value; saveDraft(); }));
    $('[data-p=remove]', row).addEventListener('click', () => { S.photos = S.photos.filter((x) => x !== p); renderPhotos(); saveDraft(); });
  });
}

const sizeLabel = (b) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);
function renderDoc() {
  const el = $('#doc');
  if (!S.doc) { el.innerHTML = ''; return; }
  el.innerHTML = `<div class="docrow"><span>PDF</span><div>
      <input data-d="title" value="${esc(S.doc.title)}" placeholder="PDF title (shown on LinkedIn and the site)" aria-label="PDF title" maxlength="200">
      <small>${esc(sizeLabel(S.doc.size))} · posts to LinkedIn as a swipeable document</small>
      <button type="button" class="ghost" data-d="remove">Remove PDF</button></div></div>`;
  $('[data-d=title]', el).addEventListener('input', (e) => { S.doc.title = e.target.value; saveDraft(); });
  $('[data-d=remove]', el).addEventListener('click', () => { S.doc = null; idb.delPrefix(`${S.id}/doc`).catch(() => {}); renderDoc(); saveDraft(); });
}
async function addPdf(file) {
  if (!file) return;
  if (file.size > MAX_PDF) return showError(`That PDF is ${sizeLabel(file.size)}. The limit is 15 MB: export it smaller (e.g. "Reduce file size").`);
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  if (String.fromCharCode(...head) !== '%PDF-') return showError('That file is not a PDF.');
  try {
    await idb.put(`${S.id}/doc`, file);
    S.doc = { title: file.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim(), size: file.size };
    renderDoc(); suggest(); saveDraft();
  } catch (e) { showError(`Could not keep the PDF on this device: ${e.message}`); }
}

function renderTopics() {
  const el = $('#topics');
  const all = [...new Set([...topicsKnown, ...S.topics])];
  el.innerHTML = all.map((t) => `<button type="button" class="chip" aria-pressed="${S.topics.includes(t)}">${esc(t)}</button>`).join('')
    + '<button type="button" class="chip" data-new>+ New</button>';
  el.querySelectorAll('.chip').forEach((b) => b.addEventListener('click', () => {
    if (b.hasAttribute('data-new')) {
      const t = (prompt('New topic (one or two words)') || '').trim().replace(/\s+/g, ' ').slice(0, MAX_TOPIC_LEN);
      if (!t) return;
      const known = all.find((x) => x.toLowerCase() === t.toLowerCase()) || t;
      if (!S.topics.includes(known) && S.topics.length < MAX_TOPICS) S.topics.push(known);
    } else {
      const t = b.textContent;
      if (S.topics.includes(t)) S.topics = S.topics.filter((x) => x !== t);
      else if (S.topics.length < MAX_TOPICS) S.topics.push(t);
      else return showError(`At most ${MAX_TOPICS} topics.`);
    }
    renderTopics(); saveDraft();
  }));
}

/* ─── Link preview ─── */
let previewFor = '';
async function preview() {
  const url = S.url.trim();
  const status = $('#url-status');
  if (!url || url === previewFor) return;
  try { if (!/^https?:$/.test(new URL(url).protocol)) throw 0; } catch { status.textContent = 'That does not look like a web link.'; status.className = 'hint bad'; return; }
  previewFor = url;
  status.textContent = 'Fetching the title and picture…';
  status.className = 'hint';
  try {
    const p = await api(`preview?url=${encodeURIComponent(url)}`);
    if (S.url.trim() !== url) return;
    S.linkTitle = p.title || S.linkTitle;
    S.linkSite = p.site || S.linkSite;
    S.card = null; S.linkImage = null;
    if (p.image) {
      try {
        const r = await fetch(`${API}preview-image?url=${encodeURIComponent(p.image)}`, { cache: 'no-store' });
        if (r.ok && /^image\//.test(r.headers.get('Content-Type') || '')) {
          const img = await resize(await r.blob(), 640);
          await idb.put(`${S.id}/card`, img.blob);
          urls.delete(`${S.id}/card`);
          S.card = { ext: img.ext, w: img.w, h: img.h };
        }
      } catch { /* the card works without a picture */ }
    }
    status.textContent = `✓ Pulled the title${S.linkSite ? ', site' : ''}${S.card ? ' and picture' : ''} from the link`;
    status.className = 'hint ok';
    renderCard(); suggest(); saveDraft();
  } catch (e) {
    previewFor = '';
    status.textContent = `${e.message} You can still publish; fill the card by hand under "Edit card".`;
    status.className = 'hint bad';
    renderCard();
  }
}

/* ─── Formatting toolbar ─── */
function format(kind) {
  const t = F.take;
  const [a, b] = [t.selectionStart, t.selectionEnd];
  const v = t.value, sel = v.slice(a, b);
  const lineStart = v.lastIndexOf('\n', a - 1) + 1;
  let out, caret;
  const prefixLines = (p) => {
    const block = v.slice(lineStart, b) || '';
    const done = block.split('\n').map((l) => (l.startsWith(p) ? l : p + l)).join('\n');
    out = v.slice(0, lineStart) + done + v.slice(b); caret = lineStart + done.length;
  };
  if (kind === 'b' || kind === 'i') {
    const m = kind === 'b' ? '**' : '_';
    const inner = sel || (kind === 'b' ? 'bold' : 'italic');
    out = v.slice(0, a) + m + inner + m + v.slice(b); caret = a + m.length + inner.length + m.length;
  } else if (kind === 'a') {
    const href = (prompt('Link address (https://…)') || '').trim();
    if (!href) return;
    const label = sel || 'link';
    out = `${v.slice(0, a)}[${label}](${href})${v.slice(b)}`; caret = a + label.length + href.length + 4;
  } else prefixLines(kind === 'h' ? '## ' : kind === 'q' ? '> ' : '- ');
  t.value = out;
  t.focus();
  t.setSelectionRange(caret, caret);
  t.dispatchEvent(new Event('input'));
}

/* ─── Build the note ─── */
function buildNote() {
  const slug = S.slug;
  const fm = { title: S.title.trim(), topics: S.topics, ...S.extra };
  if (S.url.trim()) {
    fm.link = { url: S.url.trim(), title: S.linkTitle.trim(), site: S.linkSite.trim() };
    if (S.card) Object.assign(fm.link, { image: mediaUrl(slug, `card.${S.card.ext}`), w: S.card.w, h: S.card.h });
    else if (S.linkImage) Object.assign(fm.link, { image: S.linkImage, w: S.linkW, h: S.linkH });
  }
  if (S.quote?.text?.trim()) fm.quote = { text: S.quote.text.trim(), by: S.quote.by?.trim(), url: S.quote.url?.trim() };
  if (S.photos.length) fm.images = S.photos.map((p) => ({ src: p.src || mediaUrl(slug, p.name), alt: p.alt.trim(), caption: p.caption?.trim(), w: p.w, h: p.h, video: p.video }));
  if (S.doc) fm.doc = { src: mediaUrl(slug, pdfName(slug)), title: S.doc.title.trim(), size: S.doc.size };
  return { fm, body: S.take.trim() };
}

async function publish() {
  hideError();
  if (S.mode === 'create' && !S.dateEdited) S.date = isoIST();
  suggest();
  const { fm, body } = buildNote();
  if (!fm.title) return showError('Add a heading (or write a take and one is suggested).');
  if (!body && !fm.link && !fm.quote && !fm.images && !fm.doc) return showError('The note is empty. Add a link, a take, a quote, a photo or a PDF.');
  if (fm.doc && !fm.doc.title) return showError('Give the PDF a title.');
  const missingAlt = S.photos.findIndex((p) => !p.alt.trim());
  if (missingAlt >= 0) return showError(`Photo ${missingAlt + 1} needs a short description.`);
  const se = slugError(S.slug);
  if (se) { $('#more').open = true; return showError(se); }

  const btn = $('#publish');
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Publishing…';
  saveDraft(true);
  try {
    const files = [];
    if (S.card) {
      const b = await idb.get(`${S.id}/card`);
      if (!b) throw new Error('The link picture is missing on this device. Fetch the link again or remove the picture.');
      files.push({ name: `card.${S.card.ext}`, base64: await toBase64(b) });
    }
    if (S.doc && !S.doc.src) {
      const b = await idb.get(`${S.id}/doc`);
      if (!b) throw new Error('The PDF is missing on this device. Remove it and add it again.');
      files.push({ name: pdfName(S.slug), base64: await toBase64(b) });
    }
    for (const p of S.photos.filter((x) => !x.src)) {
      const b = await idb.get(`${S.id}/${p.name}`);
      if (!b) throw new Error(`Photo ${p.name} is missing on this device. Remove it and add it again.`);
      files.push({ name: p.name, base64: await toBase64(b) });
    }
    const res = await api('publish', { mode: S.mode, slug: S.slug, date: S.date, frontmatter: fm, body, files, sha: S.sha });
    lastPublished = { slug: S.slug, date: S.date, fm, body, sha: res.sha, commit: res.commit, unchanged: !!res.unchanged };
    await dropDraft(S.id);
    localStorage.removeItem(CURRENT);
    showDone();
  } catch (e) {
    showError(e.data?.errors?.length > 1 ? `${e.message} (+${e.data.errors.length - 1} more: ${e.data.errors.slice(1).join(' ')})` : e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/* ─── Published screen ─── */
let pollTimer;
let siteLive = false; // the published version is on the site (LinkedIn posting waits for it)
function setLive(state, text, href) {
  siteLive = state === 'live';
  renderLinkedIn();
  renderX();
  renderThreads();
  const el = $('#live');
  el.dataset.state = state;
  $('span', el).innerHTML = href ? `${esc(text)} · <a href="${esc(href)}" target="_blank" rel="noopener">see log</a>` : esc(text);
}
function showDone() {
  const P = lastPublished;
  const url = noteUrl(P.slug);
  const link = $('#done-url');
  link.href = url;
  link.textContent = url.replace('https://', '');
  $('#li-text').value = linkedinText({ title: P.fm.title, body: P.body, quote: P.fm.quote });
  countLi();
  loadLinkedIn();
  setupPictures(P);
  setupX(P);
  setupThreads(P);
  $('#s-li').value = P.fm.syndication?.linkedin || '';
  $('#s-x').value = P.fm.syndication?.x || '';
  $('#s-th').value = P.fm.syndication?.threads || '';
  location.hash = 'done';
  show('done');
  clearTimeout(pollTimer);
  if (P.unchanged || !P.commit) return setLive('live', 'No changes; already live');
  setLive('queued', 'Publishing… live in a minute or two');
  const started = Date.now();
  const poll = async () => {
    try {
      const s = await api(`status?sha=${P.commit}`);
      if (s.state === 'live') return setLive('live', 'Live on the site');
      if (s.state === 'failed') return setLive('failed', 'The site build failed. Nothing changed on the site', s.url);
      if (s.state === 'superseded') return setLive('live', 'Bundled into a newer publish; it goes live with that one');
      setLive('building', s.state === 'building' ? 'Building the site…' : 'Waiting for the build to start…');
    } catch { /* keep trying */ }
    if (Date.now() - started < 5 * 60 * 1000) pollTimer = setTimeout(poll, 10000);
    else setLive('failed', 'Still not live after 5 minutes. Check the build log on GitHub');
  };
  pollTimer = setTimeout(poll, 6000);
}
/* ─── LinkedIn: post straight from here (server holds the login) ─── */
let li = null; // { setup, connected, name, expiresAt }
let liBusy = false;
const LI_LIMIT = 3000;
async function loadLinkedIn() {
  try { li = await api('linkedin/status'); } catch { li = null; }
  renderLinkedIn();
  return li;
}
function countLi() {
  const n = $('#li-text').value.length;
  const el = $('#li-count');
  el.textContent = `· ${n} / ${LI_LIMIT}`;
  el.classList.toggle('over', n > LI_LIMIT);
  renderLinkedIn();
}
function renderLinkedIn() {
  const btn = $('#post-li');
  const st = $('#li-state');
  if (!btn || !lastPublished) return;
  const posted = lastPublished.fm.syndication?.linkedin;
  const connect = (word) => `<a href="${API}linkedin/connect" target="_blank" rel="noopener" data-li-connect>${word} LinkedIn ↗</a>`;
  let msg = '';
  let ready = false;
  if (posted) msg = `On LinkedIn ✓ <a href="${esc(posted)}" target="_blank" rel="noopener">See the post ↗</a>`;
  else if (liBusy) msg = 'Posting to LinkedIn…';
  else if (!li) msg = 'Checking LinkedIn…';
  else if (!li.setup) msg = 'Direct posting is not set up yet. Use Copy &amp; open.';
  else if (!li.connected) msg = `${connect(li.expiresAt ? 'Reconnect' : 'Connect')}, then come back here to post.`;
  else {
    const days = Math.max(0, Math.floor((li.expiresAt - Date.now()) / 86400000));
    msg = `Posts to your profile as ${esc(li.name || 'you')}${!siteLive ? ' once the note is live' : ''}. Login good for ${days} day${days === 1 ? '' : 's'}${days <= 7 ? ` · ${connect('Reconnect')}` : ''}.`;
    ready = siteLive && $('#li-text').value.trim().length > 0 && $('#li-text').value.length <= LI_LIMIT;
  }
  st.innerHTML = msg;
  btn.disabled = !ready || liBusy;
  btn.textContent = posted ? 'Posted' : 'Post';
}
/** A site picture as JPEG base64 (LinkedIn takes no WebP). */
async function jpegBase64(src) {
  const r = await fetch(src, { cache: 'no-store' });
  if (!r.ok) throw new Error(`Could not load the picture ${src} (${r.status}).`);
  const bmp = await createImageBitmap(await r.blob());
  const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function postLinkedIn() {
  const P = lastPublished;
  if (!P || liBusy) return;
  if (!confirm('Post this to your LinkedIn profile now? Everyone can see it.')) return;
  liBusy = true;
  renderLinkedIn();
  try {
    const pictures = [];
    for (const img of pickPictures(P.fm, pick.li, { pdf: true }).pictures) pictures.push(await jpegBase64(img.src));
    const res = await api('linkedin/post', { slug: P.slug, text: $('#li-text').value, pictures, show: pick.li });
    const fm = { ...P.fm, syndication: { ...(P.fm.syndication || {}), linkedin: res.url } };
    lastPublished = { ...P, fm, sha: res.sha ?? P.sha };
    $('#s-li').value = res.url;
    showError('Posted on LinkedIn. The note shows the link after the next build.', true);
  } catch (e) {
    if (e.data?.url) {
      lastPublished = { ...P, fm: { ...P.fm, syndication: { ...(P.fm.syndication || {}), linkedin: e.data.url } } };
      $('#s-li').value = e.data.url;
    }
    if (e.data?.linkedin === 'reconnect') li = { ...(li || {}), connected: false };
    showError(e.message);
  } finally {
    liBusy = false;
    renderLinkedIn();
  }
}

/* ─── What each post shows: the PDF, my pictures, the link preview, or nothing ─── */
const pick = { li: '', x: '' };
let xQuoting = false; // put the linked X post at the end of the first post: X shows it as a quote
const xQuote = () => (xQuoting && lastPublished ? xStatus(lastPublished.fm.link?.url) : null);
function choiceRow(el, label, options, current, onPick) {
  el.hidden = options.length < 2;
  el.innerHTML = `<span class="lbl">${label}</span>` + options.map((o) => `<button type="button" data-k="${esc(o.key)}" aria-pressed="${o.key === current}">${esc(o.label)}</button>`).join('');
  el.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => onPick(b.dataset.k)));
}
function setupPictures(P) {
  pick.li = pictureOptions(P.fm, { pdf: true })[0].key;
  // A note about an X post quotes it on X, and the quoted post is the picture.
  xQuoting = !!xStatus(P.fm.link?.url);
  pick.x = xQuoting ? 'none' : pictureOptions(P.fm)[0].key;
  renderPictures();
}
function renderPictures() {
  const P = lastPublished;
  if (!P) return;
  choiceRow($('#li-pics'), 'Picture', pictureOptions(P.fm, { pdf: true }), pick.li, (k) => { pick.li = k; renderPictures(); });
  choiceRow($('#x-pics'), 'Picture', pictureOptions(P.fm), pick.x, (k) => { pick.x = k; renderPictures(); renderX(); });
  const q = xStatus(P.fm.link?.url);
  const quote = [{ key: 'yes', label: q?.user ? `@${q.user}'s post` : 'The linked post' }, { key: 'no', label: "Don't quote" }];
  if (q) choiceRow($('#x-quote'), 'Quote', quote, xQuoting ? 'yes' : 'no', (k) => { xQuoting = k === 'yes'; renderPictures(); countX(); });
  else $('#x-quote').hidden = true;
}

/* ─── X: one post or a thread, posted from here (server holds the login) ─── */
let xs = null; // X login status
let xBusy = false;
const xDraft = { mode: 'one', one: '', thread: '' };
function setupX(P) {
  const src = { title: P.fm.title, body: P.body, quote: P.fm.quote };
  const full = xFullText(src);
  xDraft.one = xText(src);
  xDraft.thread = xThread(full).join(THREAD_BREAK);
  // Long notes start as a thread; switch to "One post" to write a 280-character version instead.
  setXMode(xLength(full) > X_LIMIT ? 'thread' : 'one');
  loadX();
}
function setXMode(mode) {
  xDraft.mode = mode;
  $('#x-text').value = xDraft[mode];
  document.querySelectorAll('[data-xm]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.xm === mode)));
  countX();
}
function xParts() {
  const parts = xDraft.mode === 'thread' ? splitThread($('#x-text').value) : [$('#x-text').value.trim()].filter(Boolean);
  const q = xQuote();
  if (q && parts.length && !parts[0].includes(q.url)) parts[0] = `${parts[0]}\n\n${q.url}`;
  return parts;
}
async function loadX() {
  try { xs = await api('x/status'); } catch { xs = null; }
  renderX();
}
function countX() {
  xDraft[xDraft.mode] = $('#x-text').value;
  const parts = xParts();
  const longest = Math.max(0, ...parts.map(xLength));
  const el = $('#x-count');
  el.textContent = xDraft.mode === 'thread' ? `· ${parts.length} post${parts.length === 1 ? '' : 's'} · longest ${longest} / ${X_LIMIT}` : `· ${longest} / ${X_LIMIT}`;
  el.classList.toggle('over', longest > X_LIMIT);
  renderX();
}
function renderX() {
  const btn = $('#post-x');
  const st = $('#x-state');
  if (!btn || !lastPublished) return;
  const posted = lastPublished.fm.syndication?.x;
  const parts = xParts();
  const connect = (word) => `<a href="${API}x/connect" target="_blank" rel="noopener">${word} X ↗</a>`;
  let msg = '';
  let ready = false;
  if (posted) msg = `On X ✓ <a href="${esc(posted)}" target="_blank" rel="noopener">See the post ↗</a>`;
  else if (xBusy) msg = 'Posting to X…';
  else if (!xs) msg = 'Checking X…';
  else if (!xs.setup) msg = 'Direct posting is not set up yet. Use Copy &amp; open.';
  else if (!xs.connected) msg = `${connect(xs.username ? 'Reconnect' : 'Connect')}, then come back here to post.`;
  else if (parts.some((p) => xLength(p) > X_LIMIT)) msg = xDraft.mode === 'thread' ? `A post is over ${X_LIMIT}. Split it with a line holding only ---.` : `Over ${X_LIMIT}: shorten it, or switch to Thread.`;
  else {
    msg = `Posts as @${esc(xs.username || 'you')}${xDraft.mode === 'thread' ? `: a thread of ${parts.length}, split where the --- lines are` : ''}${!siteLive ? ', once the note is live' : ''}.`;
    const q = xQuote();
    if (q) msg += ` Quotes ${q.user ? `@${esc(q.user)}'s` : 'the linked'} post: its link goes at the end of the first post, and X shows it as a quote. X charges $0.20 for a post with a link, instead of $0.015.${pick.x !== 'none' ? ' With a picture too, X may show the quote as a plain link.' : ''}`;
    else if (parts.some(hasLink)) msg += ' Has a link: it goes as you typed it (X shows link posts to fewer people, and charges $0.20 for it instead of $0.015).';
    ready = siteLive && parts.length > 0;
  }
  st.innerHTML = msg;
  btn.disabled = !ready || xBusy;
  btn.textContent = posted ? 'Posted' : 'Post';
}
async function postX() {
  const P = lastPublished;
  const parts = xParts();
  if (!P || xBusy || !parts.length) return;
  if (!confirm(parts.length > 1 ? `Post this thread of ${parts.length} to X now? Everyone can see it.` : 'Post this to X now? Everyone can see it.')) return;
  xBusy = true;
  renderX();
  try {
    const pictures = [];
    for (const img of pickPictures(P.fm, pick.x).pictures.slice(0, 4)) pictures.push(await jpegBase64(img.src));
    const res = await api('x/post', { slug: P.slug, parts, pictures, show: pick.x });
    lastPublished = { ...P, fm: { ...P.fm, syndication: { ...(P.fm.syndication || {}), x: res.url } }, sha: res.sha ?? P.sha };
    $('#s-x').value = res.url;
    showError(`Posted on X${res.posts > 1 ? ` (a thread of ${res.posts})` : ''}. The note shows the link after the next build.`, true);
  } catch (e) {
    if (e.data?.url) {
      lastPublished = { ...P, fm: { ...P.fm, syndication: { ...(P.fm.syndication || {}), x: e.data.url } } };
      $('#s-x').value = e.data.url;
    }
    if (e.data?.x === 'reconnect') xs = { ...(xs || {}), connected: false };
    showError(e.message);
  } finally {
    xBusy = false;
    renderX();
  }
}
/* ─── Threads: one post or a chain of replies, posted from here (server holds the login) ─── */
let ths = null; // Threads login status
let thBusy = false;
function setupThreads(P) {
  // Long notes start as a chain of posts split at "---" lines; Threads allows 500 characters a post.
  $('#th-text').value = threadsChain(xFullText({ title: P.fm.title, body: P.body, quote: P.fm.quote })).join(THREAD_BREAK);
  countThreads();
  loadThreads();
}
const thParts = () => splitThread($('#th-text').value);
async function loadThreads() {
  try { ths = await api('threads/status'); } catch { ths = null; }
  renderThreads();
}
function countThreads() {
  const parts = thParts();
  const longest = Math.max(0, ...parts.map(threadsLength));
  const el = $('#th-count');
  el.textContent = parts.length > 1 ? `· ${parts.length} posts · longest ${longest} / ${THREADS_LIMIT}` : `· ${longest} / ${THREADS_LIMIT}`;
  el.classList.toggle('over', longest > THREADS_LIMIT);
  renderThreads();
}
function renderThreads() {
  const btn = $('#post-th');
  const st = $('#th-state');
  if (!btn || !lastPublished) return;
  const posted = lastPublished.fm.syndication?.threads;
  const parts = thParts();
  const connect = (word) => `<a href="${API}threads/connect" target="_blank" rel="noopener">${word} Threads ↗</a>`;
  let msg = '';
  let ready = false;
  if (posted) msg = `On Threads ✓ <a href="${esc(posted)}" target="_blank" rel="noopener">See the post ↗</a>`;
  else if (thBusy) msg = 'Posting to Threads…';
  else if (!ths) msg = 'Checking Threads…';
  else if (!ths.setup) msg = 'Direct posting is not set up yet. Use Copy &amp; open.';
  else if (!ths.connected) msg = `${connect(ths.username ? 'Reconnect' : 'Connect')}, then come back here to post.`;
  else if (parts.some((p) => threadsLength(p) > THREADS_LIMIT)) msg = `A post is over ${THREADS_LIMIT}. Split it with a line holding only ---.`;
  else {
    const days = Math.max(0, Math.round((ths.expiresAt - Date.now()) / 86400000));
    msg = `Posts as @${esc(ths.username || 'you')}${parts.length > 1 ? `: ${parts.length} posts, each a reply to the one before` : ''}${!siteLive ? ', once the note is live' : ''}. Text only for now.${days <= 7 ? ` Login runs out in ${days} day${days === 1 ? '' : 's'} · ${connect('Reconnect')}` : ''}`;
    ready = siteLive && parts.length > 0;
  }
  st.innerHTML = msg;
  btn.disabled = !ready || thBusy;
  btn.textContent = posted ? 'Posted' : 'Post';
}
async function postThreads() {
  const P = lastPublished;
  const parts = thParts();
  if (!P || thBusy || !parts.length) return;
  if (!confirm(parts.length > 1 ? `Post these ${parts.length} posts to Threads now? Everyone can see them.` : 'Post this to Threads now? Everyone can see it.')) return;
  thBusy = true;
  renderThreads();
  try {
    const res = await api('threads/post', { slug: P.slug, parts });
    lastPublished = { ...P, fm: { ...P.fm, syndication: { ...(P.fm.syndication || {}), threads: res.url } }, sha: res.sha ?? P.sha };
    $('#s-th').value = res.url;
    showError(`Posted on Threads${res.posts > 1 ? ` (${res.posts} posts)` : ''}. The note shows the link after the next build.`, true);
  } catch (e) {
    if (e.data?.url) {
      lastPublished = { ...P, fm: { ...P.fm, syndication: { ...(P.fm.syndication || {}), threads: e.data.url } } };
      $('#s-th').value = e.data.url;
    }
    if (e.data?.threads === 'reconnect') ths = { ...(ths || {}), connected: false };
    showError(e.message);
  } finally {
    thBusy = false;
    renderThreads();
  }
}
function copyOpen(text, href) {
  navigator.clipboard?.writeText(text).catch(() => {});
  window.open(href, '_blank', 'noopener');
}
async function saveSyndication() {
  const P = lastPublished;
  const syndication = { linkedin: $('#s-li').value.trim() || undefined, x: $('#s-x').value.trim() || undefined, threads: $('#s-th').value.trim() || undefined };
  const btn = $('#s-save');
  btn.disabled = true;
  try {
    const fm = { ...P.fm, syndication };
    const res = await api('publish', { mode: 'update', slug: P.slug, date: P.date, frontmatter: fm, body: P.body, files: [], sha: P.sha });
    lastPublished = { ...P, fm, sha: res.sha, commit: res.commit, unchanged: !!res.unchanged };
    showError(res.unchanged ? 'Nothing changed.' : 'Saved. The note shows the links after the next build.', true);
    if (res.commit) showDone();
  } catch (e) {
    showError(e.message);
  } finally { btn.disabled = false; }
}

/* ─── All notes ─── */
// The list is drawn from the site's own list.json (served by Cloudflare's cache, and fetched once when the
// page opens), so it shows at once. GitHub is asked in the background for file names only, to add notes
// not live yet and drop deleted ones. Only LIST_PAGE rows are drawn at a time; search runs over the data.
const LIST_PAGE = 60;
let siteIndex = null;
let repoNotes = null; // [{ ymd, slug }] from GitHub, once this visit has fetched them
let shown = LIST_PAGE;
async function loadIndex() {
  if (siteIndex) return siteIndex;
  try {
    const r = await fetch('/notes/list.json', { cache: 'no-store' });
    siteIndex = r.ok ? await r.json() : { notes: [], topics: [] };
  } catch { siteIndex = { notes: [], topics: [] }; }
  topicsKnown = [...new Set([...SEED_TOPICS, ...(siteIndex.topics || [])])];
  return siteIndex;
}
function listRows() {
  const live = (siteIndex?.notes || []).map((n) => ({ slug: n.slug, ymd: ymdIST(n.date), title: n.title, label: `${KIND_LABEL[n.kind] || 'Note'} · ${dayLabel(n.date)}`, sort: n.date }));
  if (!repoNotes) return live;
  const inRepo = new Map(repoNotes.map((n) => [n.slug, n.ymd]));
  const known = new Set(live.map((r) => r.slug));
  const fresh = repoNotes.filter((n) => !known.has(n.slug)).map((n) => ({ slug: n.slug, ymd: n.ymd, title: n.slug, label: `${n.ymd} · not live yet`, sort: `${n.ymd}T99` }));
  return [...fresh, ...live.filter((r) => inRepo.has(r.slug)).map((r) => ({ ...r, ymd: inRepo.get(r.slug) }))].sort((x, y) => y.sort.localeCompare(x.sort));
}
function drawList() {
  const q = $('#search').value.trim().toLowerCase();
  const match = (text) => !q || text.toLowerCase().includes(q);
  const ds = Object.values(drafts()).sort((a, b) => b.updated - a.updated).filter((d) => match(`${d.title || ''} ${d.linkTitle || ''} ${d.url || ''}`));
  let html = ds.map((d) => `<div class="li"><div><span class="k dr">${d.mode === 'update' ? 'Unsaved edit' : 'Draft'} · ${dayLabel(new Date(d.updated).toISOString())}</span><h4>${esc(d.title || d.linkTitle || d.url || 'Untitled')}</h4></div><button type="button" data-draft="${esc(d.id)}">Edit</button></div>`).join('');
  if (!siteIndex) html += '<p class="empty">Loading your notes…</p>';
  else {
    const hits = listRows().filter((r) => match(`${r.title} ${r.label} ${r.slug}`));
    html += hits.slice(0, shown).map((r) => `<div class="li"><div><span class="k">${esc(r.label)}</span><h4>${esc(r.title)}</h4></div><button type="button" data-slug="${esc(r.slug)}" data-ymd="${esc(r.ymd || '')}">Edit</button></div>`).join('');
    if (!hits.length && !ds.length) html += `<p class="empty">${q ? 'No notes match.' : 'No published notes yet.'}</p>`;
    const left = hits.length - shown;
    if (left > 0) html += `<button type="button" class="more-notes" data-more>Show ${Math.min(LIST_PAGE, left)} more <span>· ${left} left</span></button>`;
  }
  $('#list').innerHTML = html;
}
async function renderList() {
  shown = LIST_PAGE;
  drawList();
  try {
    await loadIndex();
    drawList();
    repoNotes = (await api('notes')).notes;
    drawList();
  } catch (e) { showError(e.message); }
}

function loadState(s) {
  S = { ...blank(), ...s };
  previewFor = S.url;
  fill();
  location.hash = 'compose';
  show('compose');
}
function openDraft(id) {
  const d = drafts()[id];
  if (d) loadState(d);
}
async function openNote(slug, ymd = '', btn = null) {
  hideError();
  const existing = Object.values(drafts()).find((d) => d.mode === 'update' && d.slug === slug);
  if (existing && confirm('You have unsaved edits to this note on this device. Open those?')) return loadState(existing);
  try {
    if (btn) { btn.disabled = true; btn.textContent = 'Opening…'; }
    const n = await api(`note?slug=${encodeURIComponent(slug)}${ymd ? `&ymd=${encodeURIComponent(ymd)}` : ''}`);
    if (existing) await dropDraft(existing.id); // declined: the site's copy replaces it, one draft per note
    const fm = n.frontmatter;
    loadState({
      id: uid(), mode: 'update', sha: n.sha, slug, date: fm.date, dateEdited: true, slugEdited: true, titleEdited: true,
      title: fm.title || '', take: n.body || '', topics: fm.topics || [],
      url: fm.link?.url || '', linkTitle: fm.link?.title || '', linkSite: fm.link?.site || '',
      linkImage: fm.link?.image || null, linkW: fm.link?.w || null, linkH: fm.link?.h || null,
      quote: fm.quote ? { text: fm.quote.text || '', by: fm.quote.by || '', url: fm.quote.url || '' } : null,
      photos: (fm.images || []).map((i) => ({ name: i.src.split('/').pop(), src: i.src, alt: i.alt || '', caption: i.caption || '', w: i.w, h: i.h, video: i.video })),
      doc: fm.doc ? { src: fm.doc.src, title: fm.doc.title || '', size: fm.doc.size } : null,
      extra: Object.fromEntries(Object.entries(fm).filter(([k]) => ['syndication', 'origin'].includes(k))),
    });
  } catch (e) { showError(e.message); } finally { if (btn) { btn.disabled = false; btn.textContent = 'Edit'; } }
}
async function deleteNote() {
  if (!confirm(`Delete /notes/${S.slug}/ from the site? This removes the note and its pictures.`)) return;
  try {
    await api('delete', { slug: S.slug, sha: S.sha });
    await dropDraft(S.id);
    S = blank(); fill();
    showError('Deleted. It disappears from the site after the next build (a minute or two).', true);
    location.hash = 'list';
  } catch (e) { showError(e.message); }
}

/* ─── Photos added ─── */
async function addPhotos(files) {
  const used = new Set(S.photos.map((p) => parseInt(p.name, 10)));
  for (const file of files) {
    if (S.photos.length >= MAX_IMAGES) { showError(`At most ${MAX_IMAGES} photos per note.`); break; }
    try {
      const img = await resize(file, 1600);
      let n = 1;
      while (used.has(n)) n++;
      used.add(n);
      const name = `${n}.${img.ext}`;
      await idb.put(`${S.id}/${name}`, img.blob);
      urls.delete(`${S.id}/${name}`);
      S.photos.push({ name, alt: '', caption: '', w: img.w, h: img.h });
    } catch (e) { showError(e.message); }
  }
  renderPhotos(); suggest(); saveDraft();
}

/* ─── Start ─── */
export function start() {
  Object.assign(F, { url: $('#f-url'), take: $('#f-take'), title: $('#f-title'), qtext: $('#f-qtext'), qby: $('#f-qby'), qurl: $('#f-qurl'), date: $('#f-date'), slug: $('#f-slug') });

  // Restore the draft in progress, or start fresh.
  const cur = drafts()[localStorage.getItem(CURRENT) || ''];
  if (cur) S = { ...blank(), ...cur };

  // Opened from the share menu (Android) or an iOS Shortcut: /admin/?url=…&text=…&title=…
  const q = new URLSearchParams(location.search);
  if (q.has('url') || q.has('text') || q.has('title')) {
    const text = q.get('text') || '';
    const shared = q.get('url') || (/(https?:\/\/\S+)/.exec(text) || [])[1] || '';
    const rest = text.replace(shared, '').trim();
    if (hasContent(S)) saveDraft(true);
    S = blank();
    S.url = shared;
    S.linkTitle = (q.get('title') || '').trim();
    if (rest && rest !== S.linkTitle) S.take = rest;
    history.replaceState(null, '', '/admin/');
  }
  fill();
  route();
  addEventListener('hashchange', route);
  if (S.url && !S.linkSite && !S.card) preview();

  // Field events
  F.url.addEventListener('input', () => { S.url = F.url.value; saveDraft(); clearTimeout(F.url._t); F.url._t = setTimeout(preview, 800); if (!S.url) renderCard(); });
  F.url.addEventListener('change', preview);
  F.take.addEventListener('input', () => { S.take = F.take.value; suggest(); saveDraft(); });
  F.title.addEventListener('input', () => { S.title = F.title.value; S.titleEdited = !!F.title.value.trim(); suggest(); saveDraft(); });
  F.qtext.addEventListener('input', () => { S.quote.text = F.qtext.value; suggest(); saveDraft(); });
  F.qby.addEventListener('input', () => { S.quote.by = F.qby.value; saveDraft(); });
  F.qurl.addEventListener('input', () => { S.quote.url = F.qurl.value; saveDraft(); });
  F.date.addEventListener('input', () => { if (F.date.value) { S.date = `${F.date.value.slice(0, 16)}:00+05:30`; S.dateEdited = true; saveDraft(); } });
  F.slug.addEventListener('input', () => { S.slug = F.slug.value.trim().toLowerCase(); S.slugEdited = !!S.slug; suggest(); saveDraft(); });
  document.querySelectorAll('[data-fmt]').forEach((b) => b.addEventListener('click', () => format(b.dataset.fmt)));
  $('#add-quote').addEventListener('click', () => { S.quote = { text: '', by: '', url: '' }; fill(); F.qtext.focus(); });
  $('#quote-remove').addEventListener('click', () => { S.quote = null; fill(); saveDraft(); });
  $('#f-photo').addEventListener('change', (e) => { addPhotos([...e.target.files]); e.target.value = ''; });
  $('#f-pdf').addEventListener('change', (e) => { addPdf(e.target.files[0]); e.target.value = ''; });
  $('#save').addEventListener('click', () => { saveDraft(true); showError(hasContent(S) ? 'Draft saved on this device.' : 'Nothing to save yet.', true); });
  $('#publish').addEventListener('click', publish);
  $('#delete').addEventListener('click', deleteNote);
  $('#form').addEventListener('submit', (e) => e.preventDefault());
  $('#banner button').addEventListener('click', hideError);
  $('#nav-new').addEventListener('click', (e) => {
    if (document.body.dataset.s === 'compose' && hasContent(S)) {
      e.preventDefault();
      saveDraft(true);
      S = blank(); previewFor = ''; fill();
      showError('Saved your draft (find it under All notes). Starting a new note.', true);
    } else if (document.body.dataset.s === 'done') { S = blank(); previewFor = ''; fill(); }
  });
  $('#done-new').addEventListener('click', () => { S = blank(); previewFor = ''; fill(); location.hash = 'compose'; });
  $('#x-text').addEventListener('input', countX);
  $('#copy-li').addEventListener('click', () => copyOpen($('#li-text').value, `https://www.linkedin.com/feed/?shareActive=true&text=${encodeURIComponent($('#li-text').value)}`));
  $('#post-li').addEventListener('click', postLinkedIn);
  $('#li-text').addEventListener('input', countLi);
  // After connecting in the other tab, coming back here re-checks the login.
  // (Phones often skip 'focus' when switching back from another app or tab; visibility covers that.)
  const recheckLi = () => { if (document.body.dataset.s === 'done' && document.visibilityState === 'visible') { loadLinkedIn(); loadX(); } };
  window.addEventListener('focus', recheckLi);
  document.addEventListener('visibilitychange', recheckLi);
  $('#copy-x').addEventListener('click', () => { const first = xParts()[0] || ''; copyOpen(first, `https://x.com/intent/post?text=${encodeURIComponent(first)}`); });
  $('#post-x').addEventListener('click', postX);
  $('#th-text').addEventListener('input', countThreads);
  $('#copy-th').addEventListener('click', () => { const first = thParts()[0] || ''; copyOpen(first, `https://www.threads.com/intent/post?text=${encodeURIComponent(first)}`); });
  $('#post-th').addEventListener('click', postThreads);
  document.querySelectorAll('[data-xm]').forEach((b) => b.addEventListener('click', () => setXMode(b.dataset.xm)));
  $('#s-save').addEventListener('click', saveSyndication);
  $('#search').addEventListener('input', () => { shown = LIST_PAGE; drawList(); });
  // One listener for every row (rows are redrawn often; no rebinding).
  $('#list').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.more !== undefined) { shown += LIST_PAGE; drawList(); }
    else if (b.dataset.draft) openDraft(b.dataset.draft);
    else if (b.dataset.slug) openNote(b.dataset.slug, b.dataset.ymd, b);
  });

  loadIndex().then(() => renderTopics());
  api('linkedin/status').then((s) => {
    const days = s.connected ? Math.floor((s.expiresAt - Date.now()) / 86400000) : -1;
    if (!s.setup || !s.expiresAt || days >= 7) return;
    showError(days < 0 ? 'Your LinkedIn login ran out.' : `Your LinkedIn login runs out in ${days} day${days === 1 ? '' : 's'}.`, true);
    $('#banner span').insertAdjacentHTML('beforeend', ` <a href="${API}linkedin/connect" target="_blank" rel="noopener">Reconnect LinkedIn ↗</a>`);
  }).catch(() => {});
  api('me').catch((e) => showError(e.status === 500 ? e.message : `Can't reach the admin server: ${e.message}`));
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin/' }).catch(() => {});
}

