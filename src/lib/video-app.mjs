// The admin's Videos tab (content machine). One calendar: every day is a slot for one video,
// out at 11:00 am India time. Home: the next job on top, the laptop line when it has gone quiet,
// the month grid, and the to-do list. A tap opens a sheet: the ideas (an empty day), or the
// watch sheet (a draft: Approve in two taps, Not yet, Take back, Retry). Scripts is its own page.
// Drag a day onto another to swap them, or onto an empty day to move it (phones: hold a moment to go up or down).
// Talks only to the admin routes in the contract (/admin/api/video/*, /admin/api/ideas/*).
// Pure calendar rules come from video-core.mjs; the server decides every refusal and sends a
// plain sentence in { error }, which is shown as it is.

import { DEFAULT_TIME, MIN_LEAD_MS, todayIST, canFill, findNotes, X_PER_POST, XLI_POST_MAX } from './video-core.mjs';
import { xLength } from './notes-core.mjs';

const API = '/admin/api/';
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const enc = encodeURIComponent;
const HOUR = 3600e3;
const pad = (n) => String(n).padStart(2, '0');
// The day's post lines: a video's trial Reel shows right under its normal Instagram Reel.
const PLATFORMS = ['YouTube', 'Instagram', 'Instagram trial', 'LinkedIn', 'X'];
const WORDS = { script: 'Script', shoot: 'Shoot', editing: 'Editing', making: 'Making', approve: 'Approve', ready: 'Ready', posted: 'Posted', retry: '! Retry', stuck: '! Stuck' };
// Carousels approved before 16 Dec 2026 still list YouTube: until the job lets it go, it says he posts it himself (watchHTML).
const STATE = { waiting: 'Waiting', working: 'Sending…', staged: 'Uploaded, goes public at the slot', posted: 'Posted', failed: 'Failed', skipped: 'Left out' };
/** A day holds a video or a carousel (swipe post): same calendar and Approve, a different output. */
const isCar = (v) => v?.kind === 'carousel';
const thing = (v) => (isCar(v) ? 'carousel' : 'video');

/* ─── API (same pattern as admin-app.mjs) ─── */
async function api(route, body) {
  let r;
  try {
    r = await fetch(API + route, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new Error('No connection. Check your connection and try again.');
  }
  const type = r.headers.get('Content-Type') || '';
  const data = type.includes('json') ? await r.json().catch(() => ({})) : null;
  if (!r.ok) {
    if (r.status === 401 || (!data && r.redirected)) throw Object.assign(new Error('Your login ran out. Reload the page to sign in again.'), { status: 401 });
    throw Object.assign(new Error(data?.error || `Server error ${r.status}.`), { status: r.status });
  }
  if (!data) throw new Error('Unexpected answer from the server. Reload and sign in again.');
  return data;
}

/* ─── Days and times (IST day strings: YYYY-MM-DD) ─── */
const noon = (ymd) => new Date(`${ymd}T12:00:00Z`);
const dayShort = (ymd) => noon(ymd).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }); // Tue 15 Dec
const dayWhen = (ymd) => noon(ymd).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric' }); // Tue 15
const dowMon = (ymd) => (noon(ymd).getUTCDay() + 6) % 7; // Monday = 0
const timeLabel = (t) => { const [h, m] = String(t || DEFAULT_TIME).split(':').map(Number); return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'am' : 'pm'}`; };
const whenLabel = (day, time) => `${dayShort(day)} · ${timeLabel(time)}`;
const slotMs = (day, time) => Date.parse(`${day}T${time || DEFAULT_TIME}:00+05:30`);
const clock = (ms) => { const d = new Date(ms + 5.5 * HOUR); return timeLabel(`${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`); };
const ymOf = (ymd) => { const [y, m] = ymd.split('-').map(Number); return { y, m }; };
const shiftYm = (ym, n) => { const d = new Date(Date.UTC(ym.y, ym.m - 1 + n, 1)); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 }; };
const monthName = (ym) => new Date(Date.UTC(ym.y, ym.m - 1, 1)).toLocaleDateString('en-GB', { timeZone: 'UTC', month: 'long', year: 'numeric' });
/** The month as rows of 7 (Mon–Sun): a day string, or null for the blank days before/after. */
function monthCells(ym) {
  const first = `${ym.y}-${pad(ym.m)}-01`;
  const days = new Date(Date.UTC(ym.y, ym.m, 0)).getUTCDate();
  const out = Array(dowMon(first)).fill(null);
  for (let d = 1; d <= days; d++) out.push(`${ym.y}-${pad(ym.m)}-${pad(d)}`);
  while (out.length % 7) out.push(null);
  return out;
}
const stateOf = (x) => (typeof x === 'string' ? x : x?.state || '');
const postsOf = (posts = {}) => PLATFORMS.filter((p) => posts[p]).map((p) => [p, typeof posts[p] === 'string' ? { state: posts[p] } : posts[p]]);
const latestOf = (d) => (d?.work?.drafts || []).reduce((a, x) => (!a || x.v > a.v ? x : a), null);

/* ─── State ─── */
let root, msgEl, quietEl, nextEl, calEl, todoEl, accEl, sheetEl, scrEl;
let undoTimer = 0;
const S = { today: '', time: DEFAULT_TIME, videos: [], ideas: [], laptopSeen: 0, loaded: false, view: null, screen: 'cal', sheet: '', day: '', err: '', undo: null, find: '', kind: 'video' };
let allNotes = null; // the site's /notes/list.json notes, fetched once when an empty day first opens
/** The open watch sheet: one video, its detail from GET video?id=, and what is being asked. */
const W = { id: '', d: null, ask: false, notyet: false, clear: false, move: false, busy: false, err: '', msg: '', footage: null };

const say = (text, bad = false) => { msgEl.textContent = text; msgEl.className = `vx-msg${bad ? ' bad' : ''}`; };
const isOn = () => document.body.classList.contains('videos-on');

/* ─── Calendar: load and draw ─── */
async function loadCal() {
  const { changes } = DG;
  try {
    const r = await api('video/calendar');
    // A day is in his hand, or was dropped since this was asked: it is old news. The next look catches up.
    if (DG.id || changes !== DG.changes) return;
    Object.assign(S, { today: r.today || todayIST(), time: r.time || DEFAULT_TIME, videos: r.videos || [], ideas: r.ideas || [], laptopSeen: Number(r.laptopSeen) || 0, loaded: true });
  } catch (e) { say(e.message, true); return; }
  drawCal();
  if (S.sheet === 'idea') paintSheet();
}

function drawCal() {
  // DR3: the laptop has been quiet for 2 h and work is waiting for it.
  const waits = S.videos.some((v) => v.word === 'script' || v.word === 'editing' || v.word === 'making');
  const quiet = waits && (!S.laptopSeen || Date.now() - S.laptopSeen > 2 * HOUR);
  quietEl.textContent = !quiet ? '' : S.laptopSeen
    ? `Your laptop was last seen at ${clock(S.laptopSeen)}. Scripts and edits will wait until it's back.`
    : "Your laptop hasn't checked in yet. Scripts and edits will wait until it's back.";
  drawNext();
  drawMonth();
  drawTodo();
}

/** DR1: the next job on top. No open job, no card (DR4: the very first week gets a start line). */
function drawNext() {
  const up = S.videos.filter((v) => v.day >= S.today).sort((a, b) => (a.day < b.day ? -1 : 1));
  const card = (title, sub, btn) => `<div class="vx-nc"><p>${title}${sub ? `<small>${sub}</small>` : ''}</p>${btn}</div>`;
  const first = (w) => up.find((v) => v.word === w);
  const approve = first('approve');
  const retry = S.videos.find((v) => v.word === 'retry');
  const shoot = first('shoot');
  let html = '';
  const stuck = S.videos.find((v) => v.word === 'stuck' && v.day >= S.today);
  if (approve) html = card(`Approve ${esc(dayShort(approve.day))}’s ${thing(approve)}`, esc(approve.title), `<button type="button" class="vx-btn" data-act="watch" data-id="${esc(approve.id)}">${isCar(approve) ? 'Look' : 'Watch'}</button>`);
  else if (stuck) html = card(`${esc(dayShort(stuck.day))}: Claude got stuck`, esc(stuck.problem?.text || stuck.title), `<button type="button" class="vx-btn" data-act="watch" data-id="${esc(stuck.id)}">Open</button>`);
  else if (retry) html = card(`${esc(dayShort(retry.day))}: a post didn’t go out`, esc(retry.title), `<button type="button" class="vx-btn" data-act="watch" data-id="${esc(retry.id)}">Open</button>`);
  else if (shoot) html = card(`Shoot ${esc(dayShort(shoot.day))}’s video`, `${esc(shoot.title)} · script ready`, `<button type="button" class="vx-btn" data-act="scripts">Scripts</button>`);
  else if (!S.videos.length) html = card('Fill your first week → tap any + below.', '', '');
  nextEl.innerHTML = html;
}

/** DR8, DR12: every day is a slot with its date and one word; past days faded; months move with ‹ ›. */
function drawMonth() {
  const cur = ymOf(S.today || todayIST());
  const ym = S.view;
  const isNow = ym.y === cur.y && ym.m === cur.m;
  const byDay = new Map(S.videos.map((v) => [v.day, v]));
  const head = `<div class="vx-mh"><h2>${esc(monthName(ym))}</h2><span class="vx-arrows">${isNow ? '' : '<button type="button" class="vx-ghost" data-act="thismonth">This month</button>'}<button type="button" data-act="prev" aria-label="Previous month">‹</button><button type="button" data-act="next" aria-label="Next month">›</button></span></div>`;
  const dows = ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d) => `<div class="vx-dow" aria-hidden="true">${d}</div>`).join('');
  const cells = monthCells(ym).map((day) => {
    if (!day) return '<span class="vx-gap" aria-hidden="true"></span>';
    const v = byDay.get(day);
    const past = day < S.today;
    const today = day === S.today;
    const word = v ? WORDS[v.word] || v.word : '+';
    const tone = !v ? 'empty' : { approve: 'yes', ready: 'ok', posted: 'ok', retry: 'fail', stuck: 'fail' }[v.word] || '';
    const tick = v?.word === 'posted' ? '<span class="tk">✓ </span>' : '';
    const aria = `${dayShort(day)}, ${v ? `${isCar(v) ? 'carousel, ' : ''}${(WORDS[v.word] || v.word).replace('! ', '')}${v.title ? `: ${v.title}` : ''}` : 'empty'}${past ? ', passed' : ''}`;
    const dot = isCar(v) ? '<span class="dot" aria-hidden="true" title="Carousel">C</span>' : '';
    return `<button type="button" class="vx-c${tone ? ` ${tone}` : ''}${past ? ' past' : ''}${today ? ' today' : ''}${canLift(v) ? ' drag' : ''}" data-act="day" data-day="${esc(day)}" aria-label="${esc(aria)}"><span class="n">${Number(day.slice(8))}${dot}</span><span class="w">${tick}${esc(word)}</span>${v ? `<span class="t">${esc(v.title)}</span>` : ''}</button>`;
  }).join('');
  const hint = S.videos.some((v) => v.day.startsWith(`${ym.y}-${pad(ym.m)}`) && canDrag(v))
    ? '<p class="vx-draghint">Drag a day onto another to swap them. To drag up or down on a phone, hold it for a moment first. Approved days are locked.</p>' : '';
  calEl.innerHTML = `${head}<div class="vx-dows">${dows}</div><div class="vx-days">${cells}</div>${hint}`;
}

/* ─── Drag and drop: a day onto another swaps them; onto an empty day, it moves ───
 * Pointer events, because the browser's own drag never starts from a finger. A mouse drags after
 * 6px. A finger drags at once going sideways, and after HOLD_MS in any direction. The days that can
 * be dragged have touch-action: none (the browser otherwise takes the touch for scrolling and cancels
 * the drag the moment the finger drifts), so a quick up or down swipe on one scrolls the page here. */
const HOLD_MS = 220;
const DRIFT = 12; // px a resting finger wanders
const DG = { id: '', from: '', over: '', x: 0, y: 0, on: false, touch: false, scroll: false, timer: 0, ghost: null, endedAt: 0, saving: false, changes: 0 };
const openDay = (day) => canFill(day, new Set());
/** Approved days stay put: that yes was for that day (Take back first). */
function canDrag(v) { return !!v && !v.approved; }
/** An approved day still lifts, only to say why it can't move (a drag that does nothing looks broken). */
const canLift = (v) => canDrag(v) || v?.word === 'ready';
const LOCKED = 'It’s approved, so it’s locked. Open it and press Take back to move it.';
/** What dropping `v` on `day` does: 'swap', 'move', or '' (not allowed). The server checks again. */
function dropKind(v, day) {
  if (!canDrag(v) || !day || day === v.day || !openDay(day)) return '';
  const there = S.videos.find((x) => x.day === day);
  if (!there) return 'move';
  return canDrag(there) && openDay(v.day) ? 'swap' : '';
}
const cellAt = (x, y) => document.elementFromPoint(x, y)?.closest('.vx-c[data-day]') || null;
const dragged = () => S.videos.find((v) => v.id === DG.id);

function dragDown(e) {
  const cell = e.target.closest?.('.vx-c.drag');
  if (!cell || !e.isPrimary || e.button !== 0 || DG.saving || DG.id) return;
  const v = S.videos.find((x) => x.day === cell.dataset.day);
  if (!canLift(v)) return;
  Object.assign(DG, { id: v.id, from: v.day, over: '', x: e.clientX, y: e.clientY, on: false, scroll: false, touch: e.pointerType !== 'mouse' });
  if (DG.touch) DG.timer = setTimeout(dragStart, HOLD_MS);
}

function dragStart() {
  clearTimeout(DG.timer);
  const v = dragged();
  if (!v) return dragEnd();
  DG.on = true;
  root.classList.add('vx-dragging');
  calEl.querySelectorAll('.vx-c[data-day]').forEach((c) => {
    c.classList.toggle('from', c.dataset.day === v.day);
    c.classList.toggle('nodrop', c.dataset.day !== v.day && !dropKind(v, c.dataset.day));
  });
  DG.ghost = document.createElement('div');
  DG.ghost.className = 'vx-ghostday';
  DG.ghost.setAttribute('aria-hidden', 'true');
  DG.ghost.innerHTML = '<b></b><span></span>';
  document.body.append(DG.ghost);
  if (DG.touch) navigator.vibrate?.(12);
  dragPaint();
}

function dragPaint() {
  const v = dragged();
  if (!v) return;
  const day = cellAt(DG.x, DG.y)?.dataset.day || '';
  const kind = dropKind(v, day);
  DG.over = kind ? day : '';
  calEl.querySelectorAll('.vx-c.over').forEach((c) => c.classList.remove('over'));
  if (kind) calEl.querySelector(`.vx-c[data-day="${day}"]`)?.classList.add('over');
  DG.ghost.firstChild.textContent = v.title;
  DG.ghost.lastChild.textContent = kind === 'swap' ? `Swap with ${dayShort(day)}` : kind === 'move' ? `Move to ${dayShort(day)}` : !canDrag(v) ? LOCKED
    : S.videos.some((x) => x.day === day && x.id !== v.id && x.approved) ? 'That day is approved, so it’s locked' : day && day !== v.day ? 'Can’t go here' : 'Drop on another day';
  // Above the finger, and never off the screen's edges.
  const { offsetWidth: w, offsetHeight: h } = DG.ghost;
  const left = Math.max(8, Math.min(DG.x - w / 2, innerWidth - w - 8));
  const above = DG.y - h - (DG.touch ? 34 : 14);
  DG.ghost.style.transform = `translate(${left}px, ${above > 8 ? above : DG.y + 28}px)`;
}

function dragMove(e) {
  if (!DG.id || !e.isPrimary) return;
  if (!DG.touch && !(e.buttons & 1)) return dragEnd(); // the mouse was let go outside the page
  const far = Math.hypot(e.clientX - DG.x, e.clientY - DG.y);
  if (!DG.on) {
    if (DG.scroll) { scrollBy(0, DG.y - e.clientY); DG.y = e.clientY; return; }
    if (far < (DG.touch ? DRIFT : 6)) return;
    if (DG.touch && Math.abs(e.clientY - DG.y) > Math.abs(e.clientX - DG.x)) { // a swipe up or down
      clearTimeout(DG.timer);
      DG.scroll = true; DG.y = e.clientY;
      return;
    }
    dragStart();
    if (!DG.on) return;
  }
  DG.x = e.clientX; DG.y = e.clientY;
  dragPaint();
}

function dragEnd() {
  clearTimeout(DG.timer);
  if (DG.on || DG.scroll) DG.endedAt = Date.now();
  DG.ghost?.remove();
  root.classList.remove('vx-dragging');
  calEl.querySelectorAll('.from, .over, .nodrop').forEach((c) => c.classList.remove('from', 'over', 'nodrop'));
  Object.assign(DG, { id: '', from: '', over: '', on: false, scroll: false, ghost: null });
}

async function dragDrop(e) {
  if (!DG.id || !e.isPrimary) return;
  const v = dragged();
  if (DG.on) { DG.x = e.clientX; DG.y = e.clientY; dragPaint(); } // the day under the drop, not the last one hovered
  const day = DG.on ? DG.over : '';
  const locked = DG.on && v && !canDrag(v);
  dragEnd();
  if (locked) say(`“${v.title}”: ${LOCKED}`, true);
  if (!v || !day) return;
  await putOnDay(v, day);
}

/** Moves a post to `day`, or swaps it with the one already there. Throws nothing: says what happened. */
async function putOnDay(v, day) {
  const there = S.videos.find((x) => x.day === day);
  const from = v.day;
  DG.saving = true; DG.changes += 1;
  say(there ? 'Swapping…' : 'Moving…');
  try {
    const r = there ? await api('video/swap', { id: v.id, from, withId: there.id, day }) : await api('video/move', { id: v.id, day });
    for (const x of r.videos || [r.video]) { const i = S.videos.findIndex((y) => y.id === x.id); if (i >= 0) S.videos[i] = x; }
    drawCal();
    say(there ? `Swapped: “${v.title}” is now ${dayShort(day)}, and “${there.title}” is ${dayShort(from)}.` : `“${v.title}” is now ${dayShort(day)}.`);
    if (S.sheet === 'watch' && (W.id === v.id || W.id === there?.id)) reloadWatch();
  } catch (e) {
    await loadCal();
    say(e.message, true);
  } finally { DG.saving = false; }
}

/** The to-do list: what needs you, then the scripts page (DR2). */
function drawTodo() {
  const t = S.today;
  const item = (when, title, sub, btn) => `<div class="vx-item"><span class="vx-when">${esc(when)}</span><p>${esc(title)}<small>${esc(sub)}</small></p>${btn}</div>`;
  const up = S.videos.filter((v) => v.day >= t).sort((a, b) => (a.day < b.day ? -1 : 1));
  const rows = [];
  for (const v of up.filter((x) => x.word === 'approve')) {
    rows.push(item(v.day === t ? 'Today' : dayWhen(v.day), `Approve ${dayShort(v.day)}${isCar(v) ? ' · carousel' : ''}`, v.title || '', `<button type="button" class="vx-btn" data-act="watch" data-id="${esc(v.id)}">${isCar(v) ? 'Look' : 'Watch'}</button>`));
  }
  for (const v of up.filter((x) => x.word === 'stuck')) {
    rows.push(item(v.day === t ? 'Today' : dayWhen(v.day), 'Claude got stuck', v.problem?.text || v.title || '', `<button type="button" class="vx-ghost" data-act="watch" data-id="${esc(v.id)}">Open</button>`));
  }
  for (const v of S.videos.filter((x) => x.word === 'retry')) {
    const failed = Object.entries(v.posts || {}).filter(([, s]) => stateOf(s) === 'failed').map(([p]) => p);
    rows.push(item(dayWhen(v.day), `${failed.join(' and ') || 'A post'} didn’t take the post`, v.title || '', `<button type="button" class="vx-ghost" data-act="watch" data-id="${esc(v.id)}">Open</button>`));
  }
  for (const v of up.filter((x) => x.word === 'shoot')) {
    rows.push(item(v.day === t ? 'Today' : dayWhen(v.day), `Shoot ${dayShort(v.day)}`, `${v.title || ''} · script ready`, '<button type="button" class="vx-ghost" data-act="scripts">Scripts</button>'));
  }
  rows.push(item('Any day', 'Scripts', 'Read and edit every ready script', '<button type="button" class="vx-ghost" data-act="scripts">Scripts</button>'));
  todoEl.innerHTML = `<h3>To fill this calendar, you</h3>${rows.join('')}`;
}

/** Accounts: Approve needs Drive and all four places connected. Connect opens Google's or the
 * platform's sign-in in a new tab; the list is read again when you come back to this one. */
async function loadAccounts() {
  let list;
  try { list = (await api('video/accounts')).accounts || []; } catch { return; }
  const off = list.filter((a) => !a.connected);
  const row = (a) => `<div class="vx-item"><span class="vx-when">${a.connected ? '✓' : a.broken ? '!' : ''}</span><p>${esc(a.name)}<small>${a.connected ? `Connected${a.as ? ` as ${esc(a.as)}` : ''}` : !a.setup ? 'Not set up in Cloudflare yet (see the setup guide)' : a.broken ? 'The login ended. Connect again.' : 'Not connected'}</small></p>${a.setup && !a.connected ? `<a class="vx-ghost" href="${API}${esc(a.path)}/connect" target="_blank" rel="noopener">Connect</a>` : ''}</div>`;
  const mail = '<div class="vx-item"><span class="vx-when"></span><p>Reminder emails<small>Script ready, cut ready, a failed post, a quiet laptop</small></p><button type="button" class="vx-ghost" data-act="testmail">Send a test</button></div>';
  accEl.innerHTML = `<h3>Accounts${off.length ? ` · ${off.length} to connect` : ''}</h3>${list.map(row).join('')}${mail}`;
}

async function testMail(el) {
  el.disabled = true;
  try {
    const r = await api('video/testmail', {});
    say(`Test email sent to ${r.to}. Check your inbox (and spam, the first time).`);
  } catch (e) {
    say(e.message, true);
  } finally {
    el.disabled = false;
  }
}

/* ─── Sheets: one place (#vx-sheet). Phones: a bottom sheet over a dim; wide screens: in place. ─── */
const sheetHead = (kicker, title) => `<div class="vx-sh"><div><p class="k">${esc(kicker)}</p><h3>${esc(title)}</h3></div><button type="button" class="vx-close" data-act="close">Close</button></div>`;

/** Redraws the open sheet, keeping what was typed in its fields (same sheet, same video). */
function paintSheet() {
  const ident = `${S.sheet}|${S.day || W.id}`;
  const same = sheetEl.dataset.ident === ident;
  const keep = {};
  if (same) sheetEl.querySelectorAll('[data-field]').forEach((t) => { keep[t.dataset.field] = t.value; });
  const html = S.sheet === 'idea' ? ideaHTML() : S.sheet === 'watch' ? watchHTML() : '';
  sheetEl.dataset.ident = ident;
  sheetEl.innerHTML = html;
  sheetEl.querySelectorAll('[data-field]').forEach((t) => {
    if (keep[t.dataset.field] !== undefined) t.value = keep[t.dataset.field];
    t.dispatchEvent(new Event('input', { bubbles: true }));
  });
  root.classList.toggle('vx-open', !!html);
}

function closeSheet() {
  S.sheet = ''; S.err = ''; S.find = ''; W.ask = false; W.notyet = false;
  clearTimeout(undoTimer); S.undo = null;
  sheetEl.innerHTML = '';
  sheetEl.dataset.ident = '';
  root.classList.remove('vx-open');
}

function onDay(day) {
  const v = S.videos.find((x) => x.day === day);
  if (v) return openWatch(v.id);
  if (day < S.today) return say('That day has passed.', true);
  S.sheet = 'idea'; S.day = day; S.err = ''; S.kind = 'video'; paintSheet(); loadNotes();
}

/* ─── The idea sheet (DR4, DR14) ─── */
function ideaHTML() {
  const n = S.ideas.length;
  const rows = S.ideas.map((i) => `<div class="vx-idea"><p class="tt">${esc(i.title)}<span class="tag">${i.flagged ? '<b>You flagged: video</b>' : ''}${i.flagged && i.why ? ' · ' : ''}${esc(i.why || '')}</span></p><button type="button" class="vx-use" data-act="use" data-k="${esc(i.key)}">Use</button><button type="button" class="vx-x" data-act="drop" data-k="${esc(i.key)}" aria-label="Drop: ${esc(i.title)}">×</button></div>`).join('');
  const undo = S.undo ? `<div class="vx-undo" role="status"><span>Dropped “${esc(S.undo.title)}”.</span><button type="button" class="vx-ghost" data-act="undo">Undo</button></div>` : '';
  const err = S.err ? `<p class="vx-err" role="alert">${esc(S.err)}</p>` : '';
  const car = S.kind === 'carousel';
  const body = n
    ? `<p class="vx-sub">Choose what goes here. ${car ? 'Claude makes the carousel' : 'Claude writes the script'} straight away.</p>${rows}${n < 10 ? '<p class="k vx-more">More ideas coming</p>' : ''}`
    : '<p class="vx-sub">Claude is picking 10 ideas from your notes. Back in a few minutes.</p>';
  // One switch on top: the same day, the same picks, a video or a carousel out of it.
  const kind = `<div class="vx-kind" role="group" aria-label="What goes on this day"><button type="button" data-act="kind" data-kind="video" aria-pressed="${!car}">Video</button><button type="button" data-act="kind" data-kind="carousel" aria-pressed="${car}">Carousel</button></div>`;
  const angle = `<div class="vx-angle"><label class="k" for="vx-angle">Your angle · optional</label><textarea id="vx-angle" class="vx-ta" data-field="angle" rows="4" placeholder="Paste a link or two, and dump how you’re thinking about this ${car ? 'carousel' : 'video'}. It goes with whatever you pick below."></textarea></div>`;
  const own = `<div class="vx-find"><label class="k" for="vx-own">Or no note: start from your angle alone</label><input id="vx-own" type="text" data-field="own" placeholder="A working title" autocomplete="off" maxlength="200"><div class="vx-row"><span class="k" id="vx-own-hint" aria-live="polite"></span><button type="button" class="vx-btn" data-act="useown" disabled>Use my angle</button></div></div>`;
  const find = `<div class="vx-find"><label class="k" for="vx-find">Or find any note</label><input id="vx-find" type="search" data-find value="${esc(S.find)}" placeholder="Type words from its title" autocomplete="off" enterkeyhint="search"><div id="vx-hits" aria-live="polite">${hitsHTML()}</div></div>`;
  return `${sheetHead('Empty day', `${dayShort(S.day)} · ${timeLabel(S.time)}`)}${err}${kind}${angle}${body}${undo}${find}${own}`;
}

/* ─── Find any note (the 10 ideas are only a start) ─── */
async function loadNotes() {
  if (allNotes) return;
  try {
    const r = await fetch('/notes/list.json', { cache: 'no-store' });
    allNotes = r.ok ? (await r.json()).notes || [] : null;
  } catch { allNotes = null; }
  drawHits();
}

const noteDate = (iso) => new Date(iso).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });

function hitsHTML() {
  if (!S.find.trim()) return '';
  if (!allNotes) return '<p class="vx-sub">Loading your notes…</p>';
  const hits = findNotes(allNotes, S.find);
  if (!hits.length) return '<p class="vx-sub">No note has those words in its title.</p>';
  const onDay = new Map(S.videos.filter((v) => v.noteSlug).map((v) => [v.noteSlug, v.day]));
  return hits.map((n) => {
    const used = onDay.get(n.slug);
    const tag = `${esc(noteDate(n.date))}${used ? ` · <b>Already on ${esc(dayShort(used))}</b>` : ''}`;
    return `<div class="vx-idea"><p class="tt">${esc(n.title)}<span class="tag">${tag}</span></p><button type="button" class="vx-use" data-act="usenote" data-slug="${esc(n.slug)}">Use</button></div>`;
  }).join('');
}

function drawHits() {
  const el = sheetEl?.querySelector('#vx-hits');
  if (el) el.innerHTML = hitsHTML();
}

async function useNote(slug) {
  const n = (allNotes || []).find((x) => x.slug === slug);
  if (n) await fillDay(n.slug, n.title);
}

async function useIdea(key) {
  const i = S.ideas.find((x) => x.key === key);
  if (i) await fillDay(i.noteSlug, i.title);
}

const fieldVal = (f) => sheetEl?.querySelector(`[data-field="${f}"]`)?.value || '';

/** "Use my angle": no note, his title and angle are the whole idea. */
async function useOwn() {
  const title = fieldVal('own').trim();
  if (title && fieldVal('angle').trim()) await fillDay('', title);
}

async function fillDay(noteSlug, title) {
  const day = S.day;
  if (!day) return;
  S.err = '';
  const brief = fieldVal('angle').trim();
  const kind = S.kind;
  try { await api('video/fill', { day, noteSlug, title, brief, kind }); }
  catch (e) { S.err = e.message; paintSheet(); return; }
  closeSheet();
  say(`${dayShort(day)} is filled. ${kind === 'carousel' ? 'Claude is making the carousel.' : 'Claude is writing its script.'}`);
  await loadCal();
}

async function dropIdea(key) {
  const i = S.ideas.find((x) => x.key === key);
  if (!i) return;
  S.err = '';
  try { const r = await api('ideas/dismiss', { key }); S.ideas = r.ideas || []; }
  catch (e) { S.err = e.message; paintSheet(); return; }
  clearTimeout(undoTimer);
  S.undo = { key, title: i.title };
  undoTimer = setTimeout(() => { S.undo = null; if (S.sheet === 'idea') paintSheet(); }, 6000);
  paintSheet();
}

async function undoIdea() {
  const key = S.undo?.key;
  if (!key) return;
  clearTimeout(undoTimer); S.undo = null;
  try { const r = await api('ideas/undo', { key }); S.ideas = r.ideas || S.ideas; }
  catch (e) { S.err = e.message; }
  paintSheet();
}

/* ─── The watch sheet: the video large, one caption, Approve in two taps, Not yet, Take back ─── */
async function openWatch(id) {
  Object.assign(W, { id, d: null, x: null, ask: false, notyet: false, clear: false, move: false, err: '', msg: '', footage: null });
  S.sheet = 'watch'; S.day = ''; S.err = '';
  paintSheet();
  await reloadWatch();
}

async function reloadWatch() {
  const id = W.id;
  try { const d = await api(`video?id=${enc(id)}`); if (id === W.id) { W.d = d; takeThread(d.x); } }
  catch (e) { if (id === W.id) W.err = e.message; }
  if (S.sheet === 'watch' && id === W.id) paintSheet();
}

/** Runs one action on the open video, then shows the fresh state and refreshes the calendar. */
async function watchAct(fn) {
  if (W.busy || !W.d) return;
  W.busy = true; W.err = ''; W.msg = '';
  paintSheet();
  try { await fn(); } catch (e) { W.err = e.message; }
  W.busy = false;
  await reloadWatch();
  loadCal();
}

function watchHTML() {
  const d = W.d;
  const flash = `${W.msg ? `<p class="vx-ok" role="status">${esc(W.msg)}</p>` : ''}${W.err ? `<p class="vx-err" role="alert">${esc(W.err)}</p>` : ''}`;
  if (!d) return `${sheetHead('Video', '')}${flash || '<p class="vx-sub">Loading…</p>'}`;
  const v = d.video || {};
  const word = d.word || v.word || '';
  const latest = latestOf(d);
  const past = (v.day || '') < S.today;
  const shown = v.approved?.v ?? latest?.v;
  const asks = (v.notYet || []).filter((n) => latest && n.v === latest.v);
  const lastAsk = asks[asks.length - 1];
  const time = v.time || S.time;
  const car = isCar(v);
  const media = !shown ? '' : car ? slidesHTML(d, shown)
    : `<video class="vx-vid" controls playsinline preload="metadata" src="${API}video/file?id=${enc(W.id)}&amp;v=${enc(shown)}"></video>`;
  // The laptop's reason it could not make this (final = it gave up until a new note).
  const problem = v.problem && ['making', 'editing', 'script', 'stuck'].includes(word)
    ? `<div class="vx-problem" role="status"><b>${esc(v.problem.text)}</b>${v.problem.final ? ` Claude gave up after 2 tries. ${v.kind === 'carousel' ? '' : 'Press Retry now, or '}send a note below with another link or more of your angle, and it starts again.` : /trying again|tries again/i.test(v.problem.text) ? '' : ' Trying again in a few minutes.'}${v.kind !== 'carousel' && word !== 'script' ? '<button type="button" class="vx-ghost vx-wide" data-act="retryedit">Retry now</button>' : ''}</div>`
    : '';
  const posts = postsOf(v.posts);
  const postList = posts.length ? `<ul class="vx-posts">${posts.map(([p, s]) => `<li class="vx-post ${esc(s.state)}"><b>${esc(p)}</b><span>${esc(car && p === 'YouTube' && s.state !== 'skipped' ? 'You post this one yourself' : STATE[s.state] || s.state)}${s.url ? ` · <a href="${esc(s.url)}" target="_blank" rel="noopener">open ↗</a>` : ''}</span>${s.error ? `<small>${esc(s.error)}</small>` : ''}${s.state === 'failed' ? '<button type="button" class="vx-alt" data-act="retry">Retry</button>' : ''}</li>`).join('')}</ul>` : '';
  // Instagram and YouTube get the one line; X and LinkedIn share one post (a carousel's is under its slides).
  const xpost = car ? '' : `<label class="k" for="vx-xp">X and LinkedIn post · the same words on both</label><textarea id="vx-xp" class="vx-ta" data-field="xp" data-orig="${esc(v.xPost || '')}" rows="${tweetRows(v.xPost)}" aria-label="The X and LinkedIn post" placeholder="Empty: posts the caption">${esc(v.xPost || '')}</textarea><div class="vx-row"><span data-xpc>${xpCount(v.xPost)}</span><button type="button" class="vx-alt" data-act="xp" data-go="xp" disabled>Save post</button></div>`;
  const caption = `<label class="k" for="vx-cap">Caption · Instagram and YouTube, one line${car ? ' (copy it for your YouTube post)' : ''}</label><textarea id="vx-cap" class="vx-ta" data-field="cap" data-orig="${esc(v.caption || '')}" rows="2" aria-label="Caption">${esc(v.caption || '')}</textarea><div class="vx-row"><span></span><button type="button" class="vx-alt" data-act="cap" data-go="cap" disabled>Save caption</button></div>${xpost}`;
  let body = '';
  if (word === 'approve') {
    // Too late for its own day (the same rule as the server's canFill): it moves to the next free day.
    const late = Date.now() > slotMs(v.day, time) - MIN_LEAD_MS;
    const where = car ? 'Instagram, LinkedIn, X (YouTube is yours to post)' : 'YouTube, Instagram, LinkedIn, X';
    const q = late
      ? `Too late for ${esc(dayShort(v.day))}. Post it on the next free day at ${esc(timeLabel(time))}, on ${where}?`
      : `Post ${esc(dayShort(v.day))} · ${esc(timeLabel(time))} on ${where}?`;
    const ask = W.ask
      ? `<div class="vx-confirm"><p>${q}</p><div class="vx-row2"><button type="button" class="vx-big" data-act="yes">Yes, post it</button><button type="button" class="vx-ghost" data-act="noask">Not now</button></div></div>`
      : '<button type="button" class="vx-big" data-act="ask">Approve</button>';
    const notyet = W.notyet
      ? '<label class="k" for="vx-note">What should Claude fix?</label><textarea id="vx-note" class="vx-ta vx-note" data-field="note" rows="5" aria-label="What to fix" placeholder="Say it, or use the keyboard’s mic."></textarea><div class="vx-row"><button type="button" class="vx-ghost" data-act="notyetcancel">Cancel</button><button type="button" class="vx-btn" data-act="notyetsend" data-go="note" disabled>Send to Claude</button></div>'
      : `<button type="button" class="vx-ghost vx-wide" data-act="notyet">Not yet: tell Claude what to ${car ? 'change' : 'fix'}</button>`;
    body = caption + threadHTML() + ask + notyet;
  } else if (word === 'ready') {
    // Uploads start early (PREP_MS) but nothing is public before the slot, so it can be taken back until then.
    body = `<p class="vx-sub">Scheduled. Goes out ${esc(whenLabel(v.day, time))}. The videos upload ahead and go public then.</p>${postList}${threadHTML()}${past ? '' : `<button type="button" class="vx-ghost vx-wide" data-act="takeback">Take back</button><p class="k">Possible until it goes out</p>`}`;
  } else if (word === 'posted') {
    body = `<p class="vx-sub">${posts.some(([, s]) => s.state === 'skipped') ? 'Posted.' : 'Posted on all four.'}</p>${postList}`;
  } else if (word === 'retry') {
    // Nothing out yet (a failed upload, say): it can still be taken back, for a new cut or day.
    const out = Object.values(v.posts || {}).some((s) => s.state === 'posted' || s.state === 'working');
    body = `<p class="vx-sub">A post didn’t go out. The others are fine.</p>${postList}${threadHTML()}${out || past ? '' : '<button type="button" class="vx-ghost vx-wide" data-act="takeback">Take back</button><p class="k">Nothing has gone out yet, so you can take it back and approve again.</p>'}`;
  } else if (word === 'shoot') {
    body = `<p class="vx-sub">Script ready. Shoot it, upload it to Google Drive’s Raw folder, then Claude takes the footage from there.</p><button type="button" class="vx-ghost vx-wide" data-act="scripts">Read the script</button><button type="button" class="vx-btn vx-wide" data-act="footage">${W.footage ? 'Look again' : 'Look in Drive for my footage'}</button>${footageHTML(v)}`;
  } else if (word === 'script') {
    body = v.scriptAsk
      ? `<p class="vx-sub">Claude is rewriting the script with your note: “${esc(v.scriptAsk)}”. It shows under Scripts when it’s ready.</p><button type="button" class="vx-ghost vx-wide" data-act="scripts">Scripts</button>`
      : '<p class="vx-sub">Claude is writing the script. It shows under Scripts when it’s ready.</p>';
  } else if (word === 'editing') {
    const retried = v.retryAt ? `<p class="vx-ok" role="status">You pressed Retry now at ${esc(clock(v.retryAt))}. Your laptop does one thing at a time, so it starts this as soon as it’s free.</p>` : '';
    body = `${retried}${lastAsk ? `<p class="vx-sub">Claude is making v${latest.v + 1} · your note: “${esc(lastAsk.note)}”</p>` : `<p class="vx-sub">Footage is in. Claude is editing the ${latest ? `next cut (v${latest.v + 1})` : 'first cut'}.</p>`}`;
  } else if (word === 'making') {
    body = lastAsk
      ? `<p class="vx-sub">Claude is making v${latest.v + 1} · your note: “${esc(lastAsk.note)}”</p>`
      : '<p class="vx-sub">Claude is making the carousel from your pick and your angle. You get an email when it’s ready.</p>';
  }
  if (word === 'stuck') {
    // Gave up: a note is how it starts again (on the newest version, or v0 when there is none).
    body = `<label class="k" for="vx-note">Another link, or more of your angle</label><textarea id="vx-note" class="vx-ta vx-note" data-field="note" rows="5" aria-label="Note for Claude"></textarea><div class="vx-row"><span></span><button type="button" class="vx-btn" data-act="notyetsend" data-go="note" disabled>Try again with this</button></div>`;
  }
  const canClear = ['script', 'shoot', 'editing', 'making', 'stuck', 'approve'].includes(word);
  const clear = !canClear ? '' : W.clear
    ? `<div class="vx-confirm"><p>Empty ${esc(dayShort(v.day))}? ${car ? 'Its slides are' : 'Its script and cuts are'} dropped from the calendar.</p><div class="vx-row2"><button type="button" class="vx-btn" data-act="clearyes">Yes, empty it</button><button type="button" class="vx-ghost" data-act="clearno">Keep it</button></div></div>`
    : '<button type="button" class="vx-ghost vx-wide" data-act="clear">Empty this day</button>';
  const angle = v.brief ? `<details class="vx-brief"><summary class="k">Your angle</summary><p>${esc(v.brief)}</p></details>` : '';
  const move = !canClear ? '' : W.move
    ? `<div class="vx-confirm"><label class="k" for="vx-moveday">Move to (a taken day swaps with this one)</label><input id="vx-moveday" type="date" data-field="moveday" min="${esc(S.today)}" value="${esc(v.day)}"><div class="vx-row2"><button type="button" class="vx-btn" data-act="moveyes">Move</button><button type="button" class="vx-ghost" data-act="moveno">Cancel</button></div></div>`
    : '<button type="button" class="vx-ghost vx-wide" data-act="move">Move to another day</button>';
  const tag = car ? ' <span class="dot">CAROUSEL</span>' : '';
  return `${sheetHead(`${dayShort(v.day)} · ${timeLabel(time)}${shown ? ` · draft v${shown}` : ''}`, v.title || '').replace('</p>', `${tag}</p>`)}${flash}<fieldset class="vx-fs" ${W.busy ? 'disabled' : ''}>${problem}${media}${body}${angle}${move}${clear}</fieldset>`;
}

/** A carousel version as swipeable strips: every slide (LinkedIn + X), the Instagram cut when there is one, then
 * the square copies he posts on YouTube himself (tap one to open it full size and save it).
 * Sized images (no layout jump), the first three load at once and the rest as you swipe. */
function slidesHTML(d, v) {
  const draft = (d.work?.drafts || []).find((x) => x.v === v) || {};
  const src = (q, i) => `${API}video/file?id=${enc(W.id)}&amp;v=${enc(v)}&amp;${q}=${i}`;
  const strip = (q, count) => `<div class="vx-strip">${Array.from({ length: count }, (_, i) => `<img src="${src(q, i + 1)}" width="216" height="270" alt="Slide ${i + 1}" decoding="async"${i > 2 ? ' loading="lazy"' : ''}>`).join('')}</div>`;
  const squares = (count) => `<div class="vx-strip sq">${Array.from({ length: count }, (_, i) => `<a href="${src('yt', i + 1)}" target="_blank" rel="noopener"><img src="${src('yt', i + 1)}" width="216" height="216" alt="Square ${i + 1}" decoding="async"${i > 2 ? ' loading="lazy"' : ''}></a>`).join('')}</div>`;
  const pdf = `<a href="${API}video/file?id=${enc(W.id)}&amp;v=${enc(v)}" target="_blank" rel="noopener">PDF ↗</a>`;
  let html = `<div class="vx-sl"><span class="k">${draft.slides || 0} slides · LinkedIn + X</span><small>${pdf} · swipe →</small></div>${strip('slide', draft.slides || 0)}`;
  if (draft.ig) {
    const drop = (draft.dropped || []).length ? `slide${draft.dropped.length > 1 ? 's' : ''} ${draft.dropped.join(', ')} dropped` : '';
    html += `<div class="vx-sl"><span class="k">Instagram cut · ${draft.ig}</span><small>${esc(drop)}</small></div>${strip('ig', draft.ig)}`;
  }
  if (draft.yt) html += `<div class="vx-sl"><span class="k">YouTube squares · ${draft.yt} · you post these</span><small>tap one to save it</small></div>${squares(draft.yt)}`;
  return html;
}

/* ─── A carousel's X post: every slide in one post (X takes 20 pictures a post), and its words (until X posts) ─── */
/** The server's post, unless he has unsaved changes to the same version. */
function takeThread(x) {
  if (!x) { W.x = null; return; }
  if (W.x?.dirty && W.x.v === x.v && x.open) { Object.assign(W.x, { first: x.first, open: x.open }); return; }
  W.x = { ...x, thread: x.thread.map((t) => ({ ...t })), dirty: false };
}
const THREAD_BY = { you: 'Your words', claude: 'Written by Claude', auto: 'The caption' };
/** Tall enough to show the whole post on a phone (about 40 characters a line). */
const tweetRows = (s) => Math.max(3, String(s || '').split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 40)), 0));
/** The X and LinkedIn post's length against LinkedIn's 3,000 (X takes long posts with X Premium). */
const postLen = (s) => Math.max(xLength(s), [...String(s || '')].length);
const postCount = (s) => (s ? `<span class="vx-cnt${postLen(s) > XLI_POST_MAX ? ' over' : ''}">${postLen(s)}/${XLI_POST_MAX}</span>` : '<span class="vx-cnt">empty</span>');
const tweetCount = (i) => postCount(W.x.thread[i].text);

/** Every slide in a row, then the one post's words. */
function threadHTML() {
  const x = W.x;
  if (!x?.thread.length) return '';
  const src = (i) => `${API}video/file?id=${enc(W.id)}&amp;v=${enc(x.v)}&amp;slide=${i}`;
  const t = x.thread[0];
  const thumbs = Array.from({ length: t.n }, (_, j) => `<img src="${src(j + 1)}" width="54" height="68" alt="Slide ${j + 1}" loading="lazy" decoding="async">`).join('');
  const box = x.open
    ? `<textarea class="vx-ta vx-tweet" data-xt="0" rows="${tweetRows(t.text)}" aria-label="The X and LinkedIn post" placeholder="Empty: posts the caption">${esc(t.text)}</textarea>`
    : `<p class="vx-tweet-ro">${esc(t.text || x.first)}</p>`;
  const note = !x.open ? 'It has started going out on X or LinkedIn, so it stays as it is.'
    : `All ${t.n} slides go in one post (X takes up to ${X_PER_POST}). LinkedIn posts the same words. You can change them until X or LinkedIn posts. Nothing else is sent again.`;
  const save = x.open ? `<div class="vx-row"><span></span><button type="button" class="vx-alt" data-act="xsave" ${x.dirty ? '' : 'disabled'}>Save post</button></div>` : '';
  return `<div class="vx-xt"><div class="vx-sl"><span class="k">X and LinkedIn post · ${t.n} slides</span><small>${esc(x.dirty ? 'Not saved yet' : THREAD_BY[x.by] || '')}</small></div><p class="k">${esc(note)}</p><div class="vx-xsplit"><div class="vx-tg">${thumbs}</div></div><div class="vx-tw"><div class="vx-twh"><b>Words</b><span class="k"></span><span data-xc="0">${x.open ? tweetCount(0) : ''}</span></div>${box}</div>${save}</div>`;
}

function threadInput(el) {
  const k = Number(el.dataset.xt);
  if (!W.x?.thread[k]) return;
  W.x.thread[k].text = el.value;
  W.x.dirty = true;
  const c = sheetEl.querySelector(`[data-xc="${k}"]`);
  if (c) c.innerHTML = tweetCount(k);
  const b = sheetEl.querySelector('[data-act="xsave"]');
  if (b) b.disabled = false;
}

const saveThreadNow = () => api('video/xthread', { id: W.id, v: W.x.v, thread: W.x.thread.map(({ n, text }) => ({ n, text })) });
async function saveThread() {
  if (!W.x?.dirty) return;
  await watchAct(async () => { await saveThreadNow(); W.x.dirty = false; W.msg = 'X and LinkedIn post saved.'; });
}

/* ─── Footage: what is in Drive Raw/ for this day, right now ─── */
const mb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
const fileLine = (f) => `<b>${esc(f.name)}</b> · ${mb(f.size)} · uploaded ${esc(f.at ? `${dayShort(new Date(f.at + 5.5 * HOUR).toISOString().slice(0, 10))}, ${clock(f.at)}` : '')}`;
const dayFirst = (ymd) => ymd.split('-').reverse().join('-'); // 2026-12-17 → 17-12-2026, the way he names files

function footageHTML(v) {
  const f = W.footage;
  if (!f) return '';
  const away = !f.laptopSeen || Date.now() - f.laptopSeen > 45 * 60e3;
  const laptop = away
    ? `<p class="k">Your laptop was last seen ${f.laptopSeen ? `at ${esc(clock(f.laptopSeen))}` : 'a while ago'}. It copies the footage in when it’s back on.</p>`
    : '<p class="k">Your laptop has been told to look now. The day turns to “editing” once it has the file (a big file takes a few minutes to copy).</p>';
  if (f.raw) return '<p class="vx-ok" role="status">The laptop already has the footage. Claude is editing.</p>';
  if (!f.folder) return '<p class="vx-err" role="alert">The site doesn’t know your Raw folder yet (it is set once, by Claude on the laptop). Ask Claude to set it.</p>';
  const name = `${dayFirst(v.day)}.mp4`;
  const found = f.files.filter((x) => x.match);
  if (found.length) return `<div class="vx-foot" role="status"><p class="vx-ok">Found it: ${found.map(fileLine).join('<br>')}</p>${laptop}</div>`;
  const picked = f.picked && f.files.find((x) => x.id === f.picked.driveId);
  if (picked) return `<div class="vx-foot" role="status"><p class="vx-ok">Using ${fileLine(picked)}</p>${laptop}</div>`;
  if (!f.files.length) {
    return `<div class="vx-foot" role="status"><p class="vx-sub">Raw is empty. A file shows here only once its upload has finished, so if it’s still uploading, wait and look again.</p><p class="k">Check it went into your Raw folder (the shared one), not another folder.</p></div>`;
  }
  const rows = f.files.map((x) => `<li><span>${fileLine(x)}</span><button type="button" class="vx-ghost" data-act="usefootage" data-file="${esc(x.id)}">Use this</button></li>`).join('');
  return `<div class="vx-foot" role="status"><p class="vx-sub">Nothing in Raw is named for ${esc(dayShort(v.day))}. Is it one of these? (Or rename it ${esc(name)} in Drive.)</p><ul class="vx-files">${rows}</ul></div>`;
}

async function lookForFootage(fileId) {
  await watchAct(async () => {
    W.footage = await api(fileId ? 'video/footage/use' : 'video/footage', fileId ? { id: W.id, fileId } : { id: W.id });
  });
}

async function approveYes() {
  const latest = latestOf(W.d);
  if (!latest) return;
  const t = sheetEl.querySelector('[data-field="cap"]');
  const typed = t && t.value !== (t.dataset.orig ?? '') ? t.value : null;
  const xp = sheetEl.querySelector('[data-field="xp"]');
  const typedX = xp && xp.value !== (xp.dataset.orig ?? '') ? xp.value : null;
  await watchAct(async () => {
    if (typed !== null || typedX !== null) await api('video/caption', { id: W.id, ...(typed !== null ? { caption: typed } : {}), ...(typedX !== null ? { xpost: typedX } : {}) });
    if (W.x?.dirty) { await saveThreadNow(); W.x.dirty = false; }
    const r = await api('video/approve', { id: W.id, v: latest.v });
    W.ask = false;
    W.msg = `Scheduled. Goes out ${whenLabel(r.video?.day || W.d.video.day, r.video?.time || W.d.video.time || S.time)}.`;
  });
}

async function saveCaption() {
  const t = sheetEl.querySelector('[data-field="cap"]');
  if (!t) return;
  const caption = t.value;
  await watchAct(async () => { await api('video/caption', { id: W.id, caption }); W.msg = 'Caption saved.'; });
}
async function saveXPost() {
  const t = sheetEl.querySelector('[data-field="xp"]');
  if (!t) return;
  const xpost = t.value;
  await watchAct(async () => { await api('video/caption', { id: W.id, xpost }); W.msg = 'X and LinkedIn post saved.'; });
}
/** A video's X and LinkedIn post length (a Reel's stays short by choice; LinkedIn's 3,000 is the limit). */
const xpCount = postCount;

async function sendNotYet() {
  const note = (sheetEl.querySelector('[data-field="note"]')?.value || '').trim();
  const latest = latestOf(W.d);
  // Stuck with nothing made yet: the note goes on v0 and starts it again.
  const v = latest?.v ?? (W.d?.word === 'stuck' ? 0 : null);
  if (!note || v === null) return;
  await watchAct(async () => {
    await api('video/notyet', { id: W.id, v, note });
    W.notyet = false;
    W.msg = v ? `Claude is making v${v + 1}. Your note is with it.` : 'Claude is starting again with your note.';
  });
}

async function clearDay() {
  if (W.busy || !W.d) return;
  const day = W.d.video?.day || '';
  W.busy = true; W.err = '';
  paintSheet();
  try { await api('video/clear', { id: W.id }); }
  catch (e) { W.busy = false; W.err = e.message; paintSheet(); return; }
  W.busy = false;
  closeSheet();
  say(`${dayShort(day)} is empty again.`);
  await loadCal();
}

async function moveDay() {
  const day = fieldVal('moveday');
  if (!day || !W.d) return;
  await watchAct(async () => {
    const there = S.videos.find((x) => x.day === day && x.id !== W.id);
    if (there) await api('video/swap', { id: W.id, from: W.d.video.day, withId: there.id, day });
    else await api('video/move', { id: W.id, day });
    W.move = false;
    W.msg = there ? `Swapped with “${there.title}”. This one is now ${dayShort(day)}.` : `Moved to ${dayShort(day)}.`;
  });
}

async function takeBack() {
  await watchAct(async () => { await api('video/takeback', { id: W.id }); W.msg = 'Taken back. It needs your yes again.'; });
}

async function retryPost() {
  await watchAct(async () => { await api('video/retry', { id: W.id }); W.msg = 'Back in line. It goes out on the job’s next run.'; });
}

/* ─── The Scripts page (DR2): every ready script, big text, editable until a draft exists ─── */
async function openScripts() {
  closeSheet();
  S.screen = 'scripts';
  root.classList.add('vx-scr');
  scrEl.innerHTML = '<div class="vx-sh"><button type="button" class="vx-ghost" data-act="back">← Calendar</button><p class="k" id="vx-scrn"></p></div><h3 class="vx-title">Scripts</h3><p class="vx-sub">Every script that is ready, in day order. Edit it yourself, or tell Claude what to change and it rewrites it. Once a draft is made from a script, it stays as written.</p><div id="vx-scrlist"><p class="vx-sub">Loading…</p></div>';
  window.scrollTo(0, 0);
  await drawScripts();
}

/** Fetches the scripts and draws the list (keeps the scroll, so a sent note doesn't jump the page). */
async function drawScripts() {
  try {
    const r = await api('video/scripts');
    const list = r.scripts || [];
    $('#vx-scrn', scrEl).textContent = `${list.length} ready`;
    $('#vx-scrlist', scrEl).innerHTML = list.length ? list.map(scriptHTML).join('') : '<p class="vx-sub">No script is ready yet. Claude writes them as days are filled.</p>';
  } catch (e) {
    say(e.message, true);
    $('#vx-scrlist', scrEl).innerHTML = '';
  }
}

function scriptHTML(s) {
  const id = esc(s.id);
  const locked = !!s.hasDraft;
  const busy = !locked && !!s.rewriting;
  const asks = s.asks || [];
  const who = busy ? 'Claude is rewriting this with your note' : s.final ? 'Final · your version' : s.edited ? 'Edited by you' : asks.some((n) => n.done) ? 'Rewritten by Claude' : 'Written by Claude';
  const buttons = busy ? '' : `<div class="vx-row"><button type="button" class="vx-ghost" data-act="script" data-id="${id}" data-go="script-${id}" disabled>Save</button><button type="button" class="vx-btn" data-act="scriptfinal" data-id="${id}" data-final="script-${id}" data-isfinal="${s.final ? 1 : 0}" ${s.final ? 'disabled' : ''}>${s.final ? 'Final ✓' : 'Save as final'}</button></div>`;
  // The talk with Claude about this script: his notes, each marked rewritten or in progress.
  const chat = asks.length
    ? `<ol class="vx-chat" aria-label="Your notes to Claude">${asks.map((n) => `<li><p>${esc(n.note)}</p><small>${esc(clock(n.at))} · ${n.done ? 'Claude rewrote it' : 'Claude is on it'}</small></li>`).join('')}</ol>`
    : '';
  const problem = busy && s.problem ? `<div class="vx-problem" role="status"><b>${esc(s.problem.text)}</b>${s.problem.final ? ' Claude gave up. Send another note and it starts again.' : ''}</div>` : '';
  const ask = locked ? '' : `<label class="k" for="vx-sn-${id}">${busy ? 'Add to your note' : 'Tell Claude what to change'}</label><textarea id="vx-sn-${id}" class="vx-ta vx-note" data-field="snote-${id}" rows="3" placeholder="Say it, or use the keyboard’s mic. Claude rewrites the script with your note${busy ? '' : ', starting from the text above (your unsaved edits too)'}."></textarea><div class="vx-row"><span></span><button type="button" class="vx-btn" data-act="scriptnote" data-id="${id}" data-go="snote-${id}" disabled>Send to Claude</button></div>`;
  return `<article class="vx-script" data-script="${id}"><h4>${esc(dayShort(s.day))} · ${esc(s.title)}</h4><p class="k" data-who="script-${id}">${who}${locked ? ' · a draft is made from this script, so it is read only' : ''}</p><textarea class="vx-body" aria-label="Script: ${esc(s.title)}" data-field="script-${id}" data-orig="${esc(s.text)}" rows="10" ${locked || busy ? 'readonly' : ''}>${esc(s.text)}</textarea>${buttons}${chat}${problem}${ask}</article>`;
}

/** A note to Claude on one script: the laptop rewrites it (from the text in the box) and learns from the note. */
async function sendScriptNote(id) {
  const n = scrEl.querySelector(`[data-field="snote-${id}"]`);
  const t = scrEl.querySelector(`[data-field="script-${id}"]`);
  const note = (n?.value || '').trim();
  if (!note) return;
  const b = scrEl.querySelector(`[data-act="scriptnote"][data-id="${id}"]`);
  if (b) b.disabled = true;
  try {
    await api('video/scriptnote', { id, note, text: t?.value || '' });
    say('Sent. Claude is rewriting the script with your note. You get an email when it’s done.');
    // Redraw only this card: the others may hold edits he has not saved yet.
    const fresh = ((await api('video/scripts')).scripts || []).find((x) => x.id === id);
    const card = scrEl.querySelector(`[data-script="${id}"]`);
    if (fresh && card) card.outerHTML = scriptHTML(fresh);
  } catch (e) { say(e.message, true); if (b) b.disabled = false; }
}

/** Save keeps it a work in progress; Save as final marks the script to shoot, and Claude then
 * learns from how your version differs from its own (once per version, on the laptop). */
async function saveScript(id, final = false) {
  const t = scrEl.querySelector(`[data-field="script-${id}"]`);
  if (!t) return;
  const text = t.value;
  try {
    await api('video/script', { id, text, final });
    t.dataset.orig = text;
    const save = scrEl.querySelector(`[data-go="script-${id}"]`);
    if (save) save.disabled = true;
    const fin = scrEl.querySelector(`[data-final="script-${id}"]`);
    if (fin) { fin.dataset.isfinal = final ? '1' : '0'; fin.disabled = final; fin.textContent = final ? 'Final ✓' : 'Save as final'; }
    const who = scrEl.querySelector(`[data-who="script-${id}"]`);
    if (who) who.textContent = final ? 'Final · your version' : 'Edited by you';
    say(final ? 'Saved as final. Claude will learn from your changes for the next script.' : 'Script saved.');
  } catch (e) { say(e.message, true); }
}

function closeScripts() {
  S.screen = 'cal';
  root.classList.remove('vx-scr');
  loadCal();
}

/* ─── Events (one listener each, on the root) ─── */
function onClick(e) {
  const el = e.target.closest('[data-act]');
  if (!el || !root.contains(el) || el.disabled) return;
  const actions = {
    prev: () => { S.view = shiftYm(S.view, -1); drawMonth(); },
    next: () => { S.view = shiftYm(S.view, 1); drawMonth(); },
    thismonth: () => { S.view = ymOf(S.today || todayIST()); drawMonth(); },
    day: () => onDay(el.dataset.day),
    watch: () => openWatch(el.dataset.id),
    close: closeSheet,
    use: () => useIdea(el.dataset.k),
    usenote: () => useNote(el.dataset.slug),
    useown: useOwn,
    kind: () => { S.kind = el.dataset.kind === 'carousel' ? 'carousel' : 'video'; paintSheet(); },
    drop: () => dropIdea(el.dataset.k),
    undo: undoIdea,
    scripts: openScripts,
    back: closeScripts,
    ask: () => { W.ask = true; paintSheet(); },
    noask: () => { W.ask = false; paintSheet(); },
    yes: approveYes,
    notyet: () => { W.notyet = true; paintSheet(); },
    notyetcancel: () => { W.notyet = false; paintSheet(); },
    notyetsend: sendNotYet,
    cap: saveCaption,
    xp: saveXPost,
    xsave: saveThread,
    takeback: takeBack,
    clear: () => { W.clear = true; paintSheet(); },
    clearno: () => { W.clear = false; paintSheet(); },
    clearyes: clearDay,
    move: () => { W.move = true; paintSheet(); },
    moveno: () => { W.move = false; paintSheet(); },
    moveyes: moveDay,
    footage: () => lookForFootage(),
    retryedit: () => watchAct(async () => { await api('video/retryedit', { id: W.id }); W.msg = 'Retrying now. Your laptop starts the edit within a minute.'; }),
    usefootage: () => lookForFootage(el.dataset.file),
    retry: retryPost,
    testmail: () => testMail(el),
    script: () => saveScript(el.dataset.id),
    scriptfinal: () => saveScript(el.dataset.id, true),
    scriptnote: () => sendScriptNote(el.dataset.id),
  };
  actions[el.dataset.act]?.();
}

/** "Use my angle" needs both a working title and the angle itself. */
function ownReady() {
  const b = sheetEl?.querySelector('[data-act="useown"]');
  if (!b) return;
  const title = fieldVal('own').trim();
  const angle = fieldVal('angle').trim();
  b.disabled = !(title && angle);
  const hint = sheetEl.querySelector('#vx-own-hint');
  if (hint) hint.textContent = title && !angle ? 'Write your angle at the top first.' : '';
}

/** Enables a Save or Send button only when its field has something new (or, for a note, anything). */
function onInput(e) {
  const t = e.target;
  if (t.dataset?.find !== undefined) { S.find = t.value; drawHits(); return; }
  if (t.dataset?.xt !== undefined) { threadInput(t); return; }
  const f = t.dataset?.field;
  if (!f) return;
  if (f === 'own' || f === 'angle') { ownReady(); return; }
  if (f === 'xp') { const c = root.querySelector('[data-xpc]'); if (c) c.innerHTML = xpCount(t.value); }
  const b = [...root.querySelectorAll('[data-go]')].find((x) => x.dataset.go === f);
  if (b) b.disabled = f === 'note' || f.startsWith('snote-') ? !t.value.trim() : t.value === (t.dataset.orig ?? '');
  const fin = root.querySelector(`[data-final="${f}"]`);
  if (fin) {
    const changed = t.value !== (t.dataset.orig ?? '');
    fin.disabled = fin.dataset.isfinal === '1' && !changed;
    fin.textContent = fin.disabled ? 'Final ✓' : 'Save as final';
  }
}

/* ─── Showing the tab: #videos in the hash ─── */
function show(on) {
  document.body.classList.toggle('videos-on', on);
  document.getElementById('nav-videos')?.toggleAttribute('aria-current', on);
  if (on) { loadCal(); loadAccounts(); }
  else { closeSheet(); S.screen = 'cal'; root.classList.remove('vx-scr'); }
}

function sync() {
  if (location.hash === '#planner') { location.hash = '#videos'; return; }
  const on = location.hash === '#videos';
  show(on);
  // admin-app.mjs marks "New" as the current screen in the same event; the Videos tab owns it while open.
  setTimeout(() => { if (on) document.getElementById('nav-new')?.removeAttribute('aria-current'); }, 0);
}

/** Mounts the Videos tab into #videos. Called once by the admin page, after admin-app's start(). */
export function startVideos() {
  root = document.getElementById('videos');
  if (!root) return;
  root.innerHTML = `
    <p class="vx-msg" id="vx-msg" role="status" aria-live="polite"></p>
    <div class="vx-grid" id="vx-grid">
      <div class="vx-area-quiet"><p class="vx-quiet" id="vx-quiet"></p></div>
      <section class="vx-next" id="vx-next" aria-label="Next job"></section>
      <section class="vx-cal" id="vx-cal" aria-label="Calendar"></section>
      <aside class="vx-side">
        <div class="vx-sheet" id="vx-sheet" role="dialog" aria-label="Video"></div>
        <section class="vx-todo" id="vx-todo" aria-label="To do"></section>
        <section class="vx-todo vx-acc" id="vx-acc" aria-label="Accounts"></section>
      </aside>
    </div>
    <section class="vx-scripts" id="vx-scripts" aria-label="Scripts"></section>
    <div class="vx-dim" data-act="close"></div>`;
  msgEl = $('#vx-msg', root); quietEl = $('#vx-quiet', root); nextEl = $('#vx-next', root);
  calEl = $('#vx-cal', root); todoEl = $('#vx-todo', root); accEl = $('#vx-acc', root); sheetEl = $('#vx-sheet', root); scrEl = $('#vx-scripts', root);
  S.view = ymOf(todayIST());
  calEl.addEventListener('pointerdown', dragDown);
  addEventListener('pointermove', dragMove);
  addEventListener('pointerup', dragDrop);
  addEventListener('pointercancel', dragEnd);
  addEventListener('blur', () => { if (DG.id && !DG.touch) dragEnd(); });
  // Once a day is lifted, the finger moves it, not the page; and a long press opens no menu.
  calEl.addEventListener('touchmove', (e) => { if (DG.on) e.preventDefault(); }, { passive: false });
  calEl.addEventListener('contextmenu', (e) => { if (DG.id && DG.touch) e.preventDefault(); });
  // The click that follows a drop must not open the day.
  root.addEventListener('click', (e) => { if (Date.now() - DG.endedAt < 300) { e.stopPropagation(); e.preventDefault(); } }, true);
  root.addEventListener('click', onClick);
  root.addEventListener('input', onInput);
  document.addEventListener('keydown', (e) => { if (e.key !== 'Escape') return; if (DG.id) dragEnd(); else if (S.sheet) closeSheet(); });
  document.getElementById('nav-videos')?.addEventListener('click', () => show(true));
  document.getElementById('nav-new')?.addEventListener('click', () => { if (isOn()) show(false); });
  addEventListener('hashchange', sync);
  // The laptop's state changes on its own: look again every minute while the tab is open.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && isOn()) loadAccounts(); });
  setInterval(() => { if (isOn() && S.screen === 'cal' && !document.hidden) loadCal(); }, 60e3);
  sync();
}
