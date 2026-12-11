// The admin's Planner screen: a board of video ideas from your notes.
// Every video goes through four steps: Script, Shoot, Put in Drive, Schedule. The planner opens
// on This week: one card per posting day, each with one button for what comes next (scheduling
// included). Ideas, the Calendar (drag ideas onto days) and All videos (a sheet) are a click away.
//
// The board lives in Cloudflare KV through /admin/api/planner* (never in the public repo).
// Changes are shown at once and saved in order, one request at a time.

import {
  STATUSES, PLATFORMS, WEEK_SLOTS, rankOf, atLeast, weekStart, weekDays, addDays, todayIST, planWeek, placeOn, unplace, importRows, sortItems,
} from './planner-core.mjs';
import { loadVideoIndex, videoBadge, videoInfo, isScheduled, mountVideo, stepFor, stepState, tracker, stepBox, prepareSchedule, confirmSchedule, cancelSchedule, lookInDrive, slotWhen } from './video-app.mjs';
import { fileStems } from './video-core.mjs';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const API = '/admin/api/';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const dayName = (ymd, opts = { weekday: 'short', day: 'numeric', month: 'short' }) => new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts });

async function api(route, body) {
  let r;
  try {
    r = await fetch(API + route, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new Error('No connection. Try again when you are online.');
  }
  const data = (r.headers.get('Content-Type') || '').includes('json') ? await r.json().catch(() => ({})) : null;
  if (!r.ok) {
    if (r.status === 401 || (!data && r.redirected)) throw new Error('Your login ran out. Reload the page to sign in again.');
    throw Object.assign(new Error(data?.error || `Server error ${r.status}.`), { status: r.status });
  }
  if (!data) throw new Error('Unexpected answer from the server. Reload and sign in again.');
  return data;
}

/* ─── State ─── */
let B = { items: [] };            // the board
let canWrite = false;             // OPENROUTER_API_KEY is set
let settings = { drafters: [], judge: '' }; // which models write drafts, and who judges
let notes = [];                   // { slug, title, date } from the site's list.json
let week = weekStart(addDays(todayIST(), 7)); // you plan the week ahead
let view = 'simple'; // simple (This week: a card per day, one button each), week (calendar) or sheet
let side = 'short';
let sheetSort = { key: 'post', dir: 1 };
let sheetFilter = 'All';
let loaded = false;
let queue = Promise.resolve();
const writing = new Map();        // id → what the writing is up to

const byId = (id) => B.items.find((i) => i.id === id);
const onBoard = () => new Set(B.items.map((i) => i.slug).filter(Boolean));
const nextOrder = () => B.items.reduce((m, i) => Math.max(m, i.order), 0) + 1;

function say(msg, tone = '') {
  const p = $('#pl-msg');
  p.textContent = msg;
  p.className = `pl-msg ${tone}`;
}

/** Shows a change at once, then saves it; on failure reloads what the server has. */
function save(changes) {
  const local = { upsert: (changes.upsert || []).map((i) => ({ ...i })), remove: changes.remove || [] };
  const keep = new Map(B.items.map((i) => [i.id, i]));
  for (const id of local.remove) keep.delete(id);
  for (const i of local.upsert) keep.set(i.id, { ...keep.get(i.id), ...i });
  B = { ...B, items: sortItems([...keep.values()]) };
  render();
  const run = () => api('planner/items', local).then((r) => { B = r.board; render(); });
  queue = queue.then(run, run).catch((e) => { say(`Not saved: ${e.message}`, 'bad'); return load(); });
  return queue;
}

async function load() {
  try {
    const r = await api('planner');
    B = r.board;
    canWrite = r.canWrite;
    settings = { drafters: r.settings?.drafters || [], judge: r.judge || '' };
    loaded = true;
    render();
    loadVideoIndex(api).then(render);
    if (!canWrite) say('Scripts can be typed in for now. To have them drafted for you, add the OPENROUTER_API_KEY secret in Cloudflare.', '');
  } catch (e) {
    say(e.message, 'bad');
  }
}

async function loadNotes() {
  try {
    const r = await fetch('/notes/list.json', { cache: 'no-store' });
    if (r.ok) notes = ((await r.json()).notes || []).map((n) => ({ slug: n.slug, title: n.title, date: String(n.date).slice(0, 10) }));
  } catch { /* the notes tab just stays empty */ }
  renderSide();
}

/* ─── Drawing ─── */
function card(i, { inShort = false } = {}) {
  const busy = writing.has(i.id);
  return `<div class="pl-card" data-drag data-id="${esc(i.id)}" ${inShort ? `data-before="${esc(i.id)}"` : ''} tabindex="0" role="button" aria-label="${esc(i.title)}, ${esc(i.status)}">
    <span class="grip" aria-hidden="true">⠿</span>
    <span class="t">${esc(i.title)}</span>
    <span class="m">${busy ? '<span class="pl-sc busy">Writing script…</span>' : !i.post ? (i.hasScript ? '<span class="pl-sc ok">Script ready</span>' : '') : stepFor(i).done === 4 ? videoBadge(i.id) : `<span class="pl-next n-${stepFor(i).next}">${SHORT_NEXT[stepFor(i).next]}</span>`}</span>
  </div>`;
}

function renderSide() {
  const short = B.items.filter((i) => !i.post && rankOf(i.status) < rankOf('Posted'));
  $('#pl-short-n').textContent = short.length ? `(${short.length})` : '';
  $('#pl-short').innerHTML = short.length
    ? short.map((i) => card(i, { inShort: true })).join('')
    : `<p class="pl-empty">${loaded ? 'No ideas yet. Add notes from “From notes”, or type one below.' : 'Loading…'}</p>`;
  const q = ($('#pl-search').value || '').trim().toLowerCase();
  const taken = onBoard();
  const list = notes.filter((n) => !taken.has(n.slug) && (!q || n.title.toLowerCase().includes(q) || n.slug.includes(q))).slice(0, 80);
  $('#pl-notes-list').innerHTML = list.length
    ? list.map((n) => `<div class="pl-card note" data-drag data-slug="${esc(n.slug)}" tabindex="0" role="button" aria-label="Add ${esc(n.title)}">
        <span class="grip" aria-hidden="true">⠿</span><span class="t">${esc(n.title)}</span><span class="m"><span class="pl-date">${esc(dayName(n.date, { day: 'numeric', month: 'short', year: 'numeric' }))}</span><button type="button" class="pl-add" data-add="${esc(n.slug)}">+ Shortlist</button></span></div>`).join('')
    : `<p class="pl-empty">${notes.length ? 'No notes match.' : 'Loading your notes…'}</p>`;
  $$('[data-side]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.side === side)));
  $('#pl-short').hidden = side !== 'short';
  $('#pl-notes').hidden = side !== 'notes';
}

const STEP_LABELS = ['Script', 'Shoot', 'Put in Drive', 'Schedule'];
const SHORT_NEXT = { script: 'Needs a script', shoot: 'To shoot', edit: 'Waiting for the video', schedule: 'Ready to schedule' };
const btn = (label, attrs, cls = '') => `<button type="button" class="pl-mini ${cls}" ${attrs}>${esc(label)}</button>`;
const inWeek = () => B.items.filter((i) => i.post && weekStart(i.post) === week).sort((a, b) => (a.post < b.post ? -1 : a.post > b.post ? 1 : a.order - b.order));

function renderWeekNav() {
  const days = weekDays(week);
  const thisWeek = weekStart(todayIST());
  $('#pl-range').textContent = `${dayName(days[0], { day: 'numeric', month: 'short' })} – ${dayName(days[6], { day: 'numeric', month: 'short' })}${week === thisWeek ? ' · this week' : week === addDays(thisWeek, 7) ? ' · next week' : ''}`;
  const vids = inWeek();
  const toScript = vids.filter((i) => !i.hasScript).length;
  $('#pl-write').textContent = toScript ? `Write ${toScript} script${toScript === 1 ? '' : 's'}` : 'Scripts done';
  $('#pl-write').disabled = !toScript;
  $('#pl-write').hidden = !canWrite;
  $('#pl-plan').hidden = vids.length >= WEEK_SLOTS.length;
  // The four steps, with how many of this week's videos are past each one.
  const steps = vids.map(stepFor);
  const now = steps.length ? Math.min(...steps.map((s) => s.done)) : -1;
  $('#pl-weekhead').innerHTML = vids.length
    ? STEP_LABELS.map((name, k) => {
      const n = steps.filter((s) => s.done > k).length;
      return `<span class="pl-stepc${n === vids.length ? ' done' : k === now ? ' now' : ''}"><b>${n === vids.length ? '✓' : k + 1}</b>${esc(name)} <em>${n}/${vids.length}</em></span>`;
    }).join('<span class="pl-arrow" aria-hidden="true">→</span>')
    : '<span class="pl-stepc now"><b>1</b>Pick this week’s videos: drag ideas onto the days below, or press “Fill the week”.</span>';
}

/** The calendar: seven days, drag ideas and videos between them. */
function renderCalendar() {
  const days = weekDays(week);
  const today = todayIST();
  $('#pl-weekview').innerHTML = days.map((d) => {
    const here = B.items.filter((i) => i.post === d);
    const shootHere = B.items.filter((i) => i.shoot === d && stepFor(i).done < 2);
    return `<div class="pl-day${d === today ? ' today' : ''}${d < today ? ' past' : ''}" data-drop="${d}">
      <div class="pl-dh"><b>${esc(dayName(d, { weekday: 'short' }))}</b> ${esc(dayName(d, { day: 'numeric', month: 'short' }))}</div>
      ${shootHere.length ? `<div class="pl-shootday">Shoot ${shootHere.length} here</div>` : ''}
      ${here.map((i) => card(i)).join('') || '<div class="pl-slot">Drop a video here</div>'}
    </div>`;
  }).join('');
}

/** This week: one big card per posting day, each with the one thing to do next. */
const quick = new Map(); // id → { stage: 'busy' | 'confirm' | 'stop', text, info }
const picking = new Set(); // empty days showing the idea list
function ideasToPick() {
  return B.items.filter((i) => !i.post && i.status !== 'Posted')
    .sort((a, b) => rankOf(b.status) - rankOf(a.status) || a.order - b.order);
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const andList = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
function renderSimple() {
  const vids = inWeek();
  const stems = fileStems(B.items);
  const slotDays = WEEK_SLOTS.map((o) => addDays(week, o));
  const days = [...new Set([...slotDays, ...vids.map((i) => i.post)])].sort();
  const today = todayIST();
  const big = (label, attrs) => `<button type="button" class="pl-big-go" ${attrs}>${esc(label)}</button>`;
  const small = (label, attrs) => `<button type="button" class="pl-big-alt" ${attrs}>${esc(label)}</button>`;
  const head = (d, step, i) => `<div class="pl-bh"><span class="pl-bday${d === today ? ' today' : ''}">${esc(dayName(d, { weekday: 'long', day: 'numeric', month: 'short' }))}</span>${step ? `<span class="pl-bstep">${esc(step)}</span>` : ''}</div>
    ${i ? `<button type="button" class="pl-btitle" data-open="${esc(i.id)}">${esc(i.title)}</button>` : ''}`;
  const dots = (s) => `<span class="pl-dots" aria-hidden="true">${[1, 2, 3, 4].map((k) => `<i class="${stepState(k, s)}"></i>`).join('')}</span>`;

  const cardFor = (i) => {
    const s = stepFor(i);
    const id = esc(i.id);
    const v = videoInfo(i.id);
    const q = quick.get(i.id);
    const where = i.platforms.filter((p) => p !== 'Substack');
    const name = `${stems[i.id] || i.id}.mp4`;
    let step = '';
    let body = '';
    if (s.next === 'script') {
      step = 'Step 1 of 4';
      body = writing.has(i.id)
        ? `<p>${esc(writing.get(i.id))}</p>`
        : `<p>It needs a script.</p>${canWrite ? big('Write the script', `data-write="${id}"`) + small('Paste my own', `data-open="${id}" data-step="1"`) : big('Add the script', `data-open="${id}" data-step="1"`)}`;
    } else if (s.next === 'shoot') {
      step = 'Step 2 of 4';
      body = `<p>Record it${i.shoot ? ` on ${esc(dayName(i.shoot, { weekday: 'long', day: 'numeric', month: 'short' }))}` : ''}.</p>${big('I’ve shot it', `data-shot="${id}"`)}${small('Read the script', `data-open="${id}" data-step="1"`)}`;
    } else if (s.next === 'edit') {
      step = 'Step 3 of 4';
      body = `<p>Edit it, then save it in your Drive’s <b>Edited</b> folder with this name:</p>
        <code class="pl-fname">${esc(name)}</code>
        ${big('Copy the name', `data-copy="${esc(name)}"`)}
        ${q?.stage === 'busy' ? '<p class="pl-bnote">Looking in Drive…</p>' : small('I’ve saved it, check now', `data-look="${id}"`)}
        ${q?.stage === 'stop' ? `<p class="pl-bnote bad">${esc(q.text)}</p>` : '<p class="pl-bnote">The site also checks by itself every few minutes.</p>'}`;
    } else if (s.next === 'schedule') {
      step = 'Step 4 of 4';
      const slot = esc(slotWhen(i.post, v.time || '18:00'));
      if (q?.stage === 'busy') body = `<p>${esc(q.text || 'Getting it ready…')}</p>`;
      else if (q?.stage === 'confirm') {
        const c = q.info.caps;
        body = `<p>It goes out <b>${esc(q.info.when)}</b> on ${esc(andList(q.info.where))}.</p>
          <div class="pl-bcaps">${c.youtubeTitle ? `<p><span>YouTube title</span>${esc(c.youtubeTitle)}</p>` : ''}${c.x || c.instagram ? `<p><span>Caption</span>${esc(c.x || c.instagram)}</p>` : ''}</div>
          ${big('Yes, schedule it', `data-qgo="${id}"`)}
          ${small('Change the time or captions', `data-open="${id}" data-step="4"`)}${small('Not now', `data-qno="${id}"`)}`;
      } else {
        body = `<p>The video is in. It can go out <b>${slot}</b> on ${esc(andList(where))}.</p>
          ${q?.stage === 'stop' ? `<p class="pl-bnote bad">${esc(q.text)}</p>${big('Fix it', `data-open="${id}" data-step="4"`)}` : big('Schedule it', `data-qs="${id}"`)}
          ${small('Change the time or captions', `data-open="${id}" data-step="4"`)}`;
      }
    } else if (s.next === 'scheduled') {
      step = 'Scheduled';
      body = `<p class="pl-bok">✓ Goes out ${esc(slotWhen(i.post, v.time || '18:00'))}.</p>
        ${q?.stage === 'confirm' ? small('Yes, take it back', `data-qun="${id}" data-sure="1"`) + small('Keep it', `data-qno="${id}"`) : small('Unschedule', `data-qun="${id}"`)}
        ${q?.stage === 'stop' ? `<p class="pl-bnote bad">${esc(q.text)}</p>` : ''}`;
    } else if (s.next === 'posted') {
      step = 'Done';
      body = `<p class="pl-bok">✓ Posted.</p>${small('See the posts', `data-open="${id}" data-step="4"`)}`;
    } else if (s.next === 'failed') {
      step = 'Needs a look';
      body = `<p class="pl-bnote bad">One of the posts failed.</p>${big('See why', `data-open="${id}" data-step="4"`)}`;
    }
    return `<article class="pl-bcard n-${s.next}" data-drop="${esc(i.post)}">${head(i.post, step, i)}${dots(s)}${body}</article>`;
  };

  const emptyCard = (d) => {
    const ideas = ideasToPick();
    const open = picking.has(d);
    return `<article class="pl-bcard empty" data-drop="${d}">${head(d, '')}
      <p>No video for this day yet.</p>
      ${open
        ? `<div class="pl-pick">${ideas.slice(0, 6).map((i) => `<button type="button" data-place="${esc(i.id)}" data-day="${d}">${esc(i.title)}</button>`).join('') || '<p class="pl-bnote">No ideas left on your list.</p>'}
           ${small('See all ideas', 'data-plan="1"')}${small('Cancel', `data-pick="${d}"`)}</div>`
        : big('Choose a video', `data-pick="${d}"`)}
    </article>`;
  };

  const toShoot = vids.filter((i) => stepFor(i).next === 'shoot');
  $('#pl-steps').innerHTML = `
    ${toShoot.length > 1 ? `<div class="pl-bulk"><span>Shooting all ${toShoot.length} together?</span>${big(`I’ve shot all ${toShoot.length}`, 'data-shotall="1"')}</div>` : ''}
    <div class="pl-bgrid">${days.map((d) => {
      const here = vids.filter((i) => i.post === d);
      return here.length ? here.map(cardFor).join('') : emptyCard(d);
    }).join('')}</div>
    <p class="pl-bfoot"><button type="button" class="pl-big-alt" data-plan="1">Ideas, calendar and all videos →</button></p>`;
}

async function quickSchedule(id) {
  const i = byId(id);
  if (!i) return;
  quick.set(id, { stage: 'busy', text: 'Getting it ready: writing the captions if needed…' });
  render();
  try {
    const info = await prepareSchedule(api, i);
    quick.set(id, info.why ? { stage: 'stop', text: info.why } : { stage: 'confirm', info });
  } catch (e) { quick.set(id, { stage: 'stop', text: e.message }); }
  render();
}
async function quickGo(id) {
  const i = byId(id);
  quick.set(id, { stage: 'busy', text: 'Scheduling…' });
  render();
  try {
    await confirmSchedule(api, id);
    quick.delete(id);
    say(`“${i?.title}” is scheduled.`, 'good');
    load();
  } catch (e) { quick.set(id, { stage: 'stop', text: e.message }); render(); }
}
async function quickUnschedule(id, sure) {
  if (!sure) { quick.set(id, { stage: 'confirm' }); render(); return; }
  try { await cancelSchedule(api, id); quick.delete(id); say('Unscheduled. Nothing went out.', 'good'); load(); } catch (e) { quick.set(id, { stage: 'stop', text: e.message }); render(); }
}
async function quickLook(id) {
  quick.set(id, { stage: 'busy' });
  render();
  try {
    const found = await lookInDrive(api, id);
    if (found) { quick.delete(id); say('Found it in Drive. Next: schedule it.', 'good'); load(); return; }
    quick.set(id, { stage: 'stop', text: 'It isn’t in the Edited folder yet. Check the name matches exactly.' });
  } catch (e) { quick.set(id, { stage: 'stop', text: e.message }); }
  render();
}

const SHEET_COLS = [
  ['title', 'Video'], ['status', 'Status'], ['post', 'Goes out'], ['shoot', 'Shoot'], ['platforms', 'Where'], ['script', 'Script'],
];
function renderSheet() {
  const rows = B.items.filter((i) => sheetFilter === 'All' || i.status === sheetFilter);
  const val = (i, k) => (k === 'status' ? rankOf(i.status) : k === 'script' ? (i.hasScript ? 1 : 0) : k === 'platforms' ? i.platforms.length : (i[k] || (k === 'post' || k === 'shoot' ? '9999' : '')));
  rows.sort((a, b) => {
    const x = val(a, sheetSort.key); const y = val(b, sheetSort.key);
    return (x < y ? -1 : x > y ? 1 : a.order - b.order) * sheetSort.dir;
  });
  const counts = Object.fromEntries(STATUSES.map((s) => [s, B.items.filter((i) => i.status === s).length]));
  $('#pl-sheet').innerHTML = `
    <div class="pl-filters" role="group" aria-label="Show">${['All', ...STATUSES].map((s) => `<button type="button" data-filter="${s}" aria-pressed="${sheetFilter === s}">${esc(s)} <span>${s === 'All' ? B.items.length : counts[s]}</span></button>`).join('')}</div>
    <div class="pl-tablewrap"><table class="pl-table">
      <thead><tr>${SHEET_COLS.map(([k, label]) => `<th><button type="button" data-sort="${k}">${esc(label)}${sheetSort.key === k ? (sheetSort.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th>`).join('')}<th></th></tr></thead>
      <tbody>${rows.map((i) => `<tr data-row="${esc(i.id)}">
        <td><input class="cell" data-f="title" value="${esc(i.title)}" aria-label="Title" />${i.line ? `<small>${esc(i.line)}</small>` : ''}</td>
        <td><select class="cell s${rankOf(i.status)}" data-f="status" aria-label="Status">${STATUSES.map((s) => `<option${s === i.status ? ' selected' : ''}>${s}</option>`).join('')}</select></td>
        <td><input class="cell" type="date" data-f="post" value="${esc(i.post)}" aria-label="Goes out" /></td>
        <td><input class="cell" type="date" data-f="shoot" value="${esc(i.shoot)}" aria-label="Shoot day" /></td>
        <td class="pl-pf">${PLATFORMS.map((p) => `<button type="button" data-pf="${p}" aria-pressed="${i.platforms.includes(p)}" title="${p}">${p === 'Instagram' ? 'IG' : p === 'YouTube' ? 'YT' : p === 'LinkedIn' ? 'LI' : p}</button>`).join('')}</td>
        <td>${writing.has(i.id) ? '<span class="pl-sc busy">${esc(writing.get(i.id))}</span>' : i.hasScript ? '<span class="pl-sc ok">Done</span>' : `<button type="button" class="pl-mini" data-write="${esc(i.id)}">Write</button>`}</td>
        <td><button type="button" class="pl-mini" data-open="${esc(i.id)}">Open</button></td>
      </tr>`).join('') || `<tr><td colspan="7" class="pl-empty">No videos${sheetFilter === 'All' ? ' yet' : ` marked ${esc(sheetFilter)}`}.</td></tr>`}</tbody>
    </table></div>`;
}

function render() {
  if (document.body.dataset.s !== 'planner') return;
  renderSide();
  renderWeekNav();
  if (view === 'simple') renderSimple();
  if (view === 'week') renderCalendar();
  if (view === 'sheet') renderSheet();
  $$('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
  $('#pl-weekwrap').hidden = view === 'sheet';
  $('#pl-steps').hidden = view !== 'simple';
  $('.planner').classList.toggle('simple', view === 'simple');
  $('#pl-weekhead').hidden = view === 'simple';
  $('#pl-weekview').hidden = view !== 'week';
  $('#pl-sheet').hidden = view !== 'sheet';
  if (openId) fillDrawerMeta();
}

/* ─── Scripts ─── */
const shortModel = (m) => (m === 'you' ? 'you' : String(m || '').split('/').pop());
const newRun = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
function progress(id, text) {
  writing.set(id, text);
  render();
  if (openId === id) { const w = $('#pd-write'); if (w) w.textContent = text; }
}

/** Every drafter writes at once; the judge then picks one, and it becomes the script. */
async function writeScript(id) {
  if (!canWrite) { say('To have scripts drafted, add the OPENROUTER_API_KEY secret in Cloudflare Pages settings. You can type a script in the meantime.', 'bad'); return false; }
  if (writing.has(id)) return false;
  const models = settings.drafters;
  const run = newRun();
  let done = 0;
  progress(id, `Drafting 0 of ${models.length}…`);
  try {
    await queue; // the video must be saved before the server can write for it
    const results = await Promise.allSettled(models.map((model) => api('planner/draft', { id, model, run }).finally(() => progress(id, `Drafting ${++done} of ${models.length}…`))));
    const failed = results.filter((x) => x.status === 'rejected');
    if (failed.length === results.length) throw failed[0].reason;
    if (failed.length) say(`${byId(id)?.title || 'Script'}: ${failed.length} model${failed.length === 1 ? '' : 's'} failed (${failed[0].reason.message}). Judging the rest.`, 'bad');
    progress(id, 'Judging…');
    const r = await api('planner/judge', { id, run });
    B = r.board;
    if (openId === id) { $('#pd-script').value = r.script.text; showDrafts(r.drafts); }
    return true;
  } catch (e) {
    say(`${byId(id)?.title || 'Script'}: ${e.message}`, 'bad');
    return false;
  } finally {
    writing.delete(id);
    render();
  }
}

async function writeWeek() {
  const todo = B.items.filter((i) => i.post && weekStart(i.post) === week && !i.hasScript);
  let done = 0;
  for (const [k, i] of todo.entries()) {
    say(`Writing script ${k + 1} of ${todo.length}: ${i.title}`);
    if (await writeScript(i.id)) done++;
    else if (!canWrite) return;
  }
  if (todo.length) say(done === todo.length ? `Wrote ${done} script${done === 1 ? '' : 's'}. Open a video to read and edit it.` : `Wrote ${done} of ${todo.length} scripts.`, done ? 'good' : 'bad');
}

async function planThisWeek() {
  const changes = planWeek(B.items, week);
  const inWeek = B.items.filter((i) => i.post && weekStart(i.post) === week).length;
  if (!changes.length) {
    say(inWeek >= 3 ? 'This week already has its 3 videos.' : 'The shortlist is empty. Add notes to it first.', inWeek >= 3 ? '' : 'bad');
  } else {
    await save({ upsert: changes });
    say(`Planned ${changes.map((i) => `${i.title} (${dayName(i.post, { weekday: 'short' })})`).join(', ')}.`, 'good');
  }
  await writeWeek();
}

/* ─── The video panel: the four steps, one under the other; the next one is open ─── */
let openId = null;
let openSteps = new Set();
let videoPanel = null;
let videoSig = '';

/** A message at the top of the panel (and on the page behind it). */
function dsay(msg, tone = '') {
  const p = $('#pd-msg');
  if (p) { p.textContent = msg; p.className = `pd-msg ${tone}`; }
  say(msg, tone);
}

function openDrawer(id, step = 0) {
  const i = byId(id);
  if (!i) return;
  openId = id;
  const s = stepFor(i);
  openSteps = new Set([step || Math.min(s.done + 1, 4)]);
  const d = $('#pl-drawer');
  const scriptBody = `
    <div class="pd-sh"><span class="hint" id="pd-sstate"></span><span class="btns">${canWrite ? '<button type="button" id="pd-write">Write drafts</button>' : ''}<button type="button" id="pd-copy" class="alt">Copy</button></span></div>
    <textarea id="pd-script" rows="14" placeholder="Loading…"></textarea>
    <div class="pd-sh"><span></span><button type="button" id="pd-ssave">Save script</button></div>
    <div class="pd-drafts" id="pd-drafts" hidden></div>`;
  const shootBody = `
    <div class="pd-grid two"><div><label class="k" for="pd-shoot">Shoot day</label><input id="pd-shoot" type="date" data-f="shoot" /></div></div>
    <p class="hint">Record it with the week’s other videos on your shoot day, then press the button.</p>
    <div id="pd-shotbtn"></div>`;
  d.innerHTML = `<form method="dialog" class="pd" autocomplete="off">
    <header><span class="k">Video</span><button value="close" class="pl-x" aria-label="Close">×</button></header>
    <input id="pd-title" class="pd-title" data-f="title" maxlength="200" aria-label="Title" />
    <p class="hint" id="pd-note"></p>
    <div id="pd-track"></div>
    <p class="pd-msg" id="pd-msg" role="status" aria-live="polite"></p>
    ${stepBox(1, 'Script', stepState(1, s), scriptBody, openSteps.has(1))}
    ${stepBox(2, 'Shoot', stepState(2, s), shootBody, openSteps.has(2))}
    <div id="pd-video"></div>
    <details class="pd-more">
      <summary>More: notes, status, remove</summary>
      <label class="k" for="pd-line">The video in one line</label><input id="pd-line" data-f="line" maxlength="300" />
      <label class="k" for="pd-notes">Your notes for this video</label><textarea id="pd-notes" data-f="notes" rows="3" placeholder="Angle, what to show, anything the script should know"></textarea>
      <label class="k" for="pd-status">Status <small class="hint">(moves by itself as you go)</small></label><select id="pd-status" data-f="status">${STATUSES.map((x) => `<option>${x}</option>`).join('')}</select>
      <button type="button" class="danger" id="pd-remove">Remove from planner</button>
    </details>
  </form>`;
  videoSig = '';
  videoPanel = mountVideo($('#pd-video'), id, { api, item: () => byId(id), onChange: render, say: dsay, isOpen: (k) => openSteps.has(k) });
  fillDrawerMeta(true);
  $('#pd-script').value = '';
  api(`planner/script?id=${encodeURIComponent(id)}`).then((x) => {
    if (openId !== id) return;
    $('#pd-script').value = x.text || '';
    $('#pd-script').placeholder = canWrite ? 'No script yet. Paste or write one here, or press “Write drafts”.' : 'No script yet. Paste or write one here, then press Save script.';
    $('#pd-sstate').textContent = x.updated ? `Saved ${new Date(x.updated).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${x.by && x.by !== 'you' ? ` · drafted by ${shortModel(x.by)}` : ''}` : '';
    showDrafts(x.drafts);
  }).catch((e) => { $('#pd-sstate').textContent = e.message; });
  d.showModal();
}

/** Puts a step's header in line with where the video stands (its body stays as you left it). */
function markStep(box, k, s) {
  if (!box) return;
  const state = stepState(k, s);
  box.className = `pd-step ${state}`;
  $('.pd-num', box).textContent = state === 'done' ? '✓' : String(k);
  const now = $('.pd-now', box);
  if (state === 'next' && !now) $('summary', box).insertAdjacentHTML('beforeend', '<span class="pd-now">Next</span>');
  if (state !== 'next' && now) now.remove();
}

function fillDrawerMeta(all = false) {
  const i = byId(openId);
  if (!i) { $('#pl-drawer').close(); return; }
  const d = $('#pl-drawer');
  const s = stepFor(i);
  for (const el of $$('[data-f]', d)) if (all || document.activeElement !== el) el.value = i[el.dataset.f] ?? '';
  const n = notes.find((x) => x.slug === i.slug);
  $('#pd-note', d).innerHTML = i.slug ? `From the note <a href="/notes/${esc(i.slug)}/" target="_blank" rel="noopener">${esc(n?.title || i.slug)} ↗</a>` : 'Not tied to a note: the script is written from the title and your notes.';
  $('#pd-track', d).innerHTML = tracker(s);
  markStep($('[data-step="1"]', d), 1, s);
  markStep($('[data-step="2"]', d), 2, s);
  $('#pd-shotbtn', d).innerHTML = s.done < 2
    ? '<button type="button" id="pd-shot" class="go">I’ve shot it</button>'
    : `<span class="pd-shotok">Shot ✓</span>${s.done === 2 ? ' <button type="button" id="pd-unshot" class="alt">Undo</button>' : ''}`;
  const w = $('#pd-write', d);
  if (w) {
    w.disabled = writing.has(i.id);
    w.textContent = writing.get(i.id) || (i.hasScript ? 'Write again' : 'Write drafts');
  }
  // The video steps redraw only when something they show has changed, so typing isn't lost.
  const sig = JSON.stringify([i.post, i.platforms, i.status, i.hasScript, videoInfo(i.id)]);
  if (sig !== videoSig) { videoSig = sig; videoPanel?.redraw(); }
}

/** Marks videos as shot (or takes it back). */
function markShot(items, shot = true) {
  const up = items.map((i) => ({ ...i, status: shot ? atLeast(i.status, 'Shot') : i.hasScript ? 'Scripted' : 'Picked' }));
  if (up.length) save({ upsert: up });
}

/** The drafts behind the script: each model's try, its checks, the judge's scores, and a way to pick another. */
function showDrafts(rec) {
  const box = $('#pd-drafts');
  if (!box) return;
  if (!rec?.drafts?.length) { box.hidden = true; box.innerHTML = ''; return; }
  const v = rec.verdict || {};
  box.hidden = false;
  box.innerHTML = `<div class="pd-sh"><span class="k">Drafts</span><span class="hint">${v.judge ? `Judged by ${esc(shortModel(v.judge))}` : ''}</span></div>
    ${v.why ? `<p class="pd-why">${esc(v.why)}</p>` : ''}
    ${v.fixes?.length ? `<ul class="pd-fixes">${v.fixes.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
    ${rec.drafts.map((d, n) => {
      const sc = v.scores?.[n];
      const tags = [n === v.winner ? '<b class="pd-tag win">Judge’s pick</b>' : '', n === rec.chosen && n !== v.winner ? '<b class="pd-tag">Your pick</b>' : ''].join('');
      return `<details class="pd-draft${n === rec.chosen ? ' on' : ''}">
        <summary><span class="m">${esc(shortModel(d.model))}</span>${tags}
          <span class="hint">${d.words} words · ~${d.seconds}s · ${d.ok ? 'passes the checks' : `${d.problems.length} problem${d.problems.length === 1 ? '' : 's'}`}${sc ? ` · score ${sc.total}` : ''}${d.repaired ? ' · fixed once' : ''}</span></summary>
        ${d.problems.length ? `<ul class="pd-probs">${d.problems.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
        <pre>${esc(d.text)}</pre>
        ${n === rec.chosen ? '' : `<button type="button" data-use="${n}">Use this one</button>`}
      </details>`;
    }).join('')}`;
}
function drawerField(el) {
  const i = byId(openId);
  if (!i) return;
  let next = { ...i, [el.dataset.f]: el.value };
  if (el.dataset.f === 'post' && isScheduled(i.id)) { el.value = i.post; say(MOVE_LOCKED, 'bad'); return; }
  if (el.dataset.f === 'post') next = el.value ? placeOn({ ...i }, el.value) : unplace(i);
  if (el.dataset.f === 'title' && !el.value.trim()) { el.value = i.title; return; }
  save({ upsert: [next] });
}

const MOVE_LOCKED = 'That video is scheduled for its day. Open it and unschedule it before you move it.';

/* ─── Drag and drop (pointer events: mouse anywhere on a card, touch on its grip) ─── */
let drag = null;
let justDragged = false;
function dropTarget(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  const before = el.closest('#pl-short [data-before]');
  const zone = el.closest('[data-drop]');
  if (!zone) return null;
  return { zone, before: before && before.dataset.before !== drag?.id ? before : null };
}
function onDown(e) {
  const el = e.target.closest('.planner [data-drag]');
  if (!el || e.button > 0 || e.target.closest('button, input, select, a, textarea')) return;
  const touch = e.pointerType !== 'mouse';
  if (touch && !e.target.closest('.grip')) return; // on a phone the list scrolls; the grip drags
  drag = { el, id: el.dataset.id || '', slug: el.dataset.slug || '', x: e.clientX, y: e.clientY, started: false };
  if (touch) { e.preventDefault(); start(e); }
}
function start(e) {
  drag.started = true;
  const r = drag.el.getBoundingClientRect();
  const g = drag.el.cloneNode(true);
  g.classList.add('pl-ghost');
  g.style.width = `${r.width}px`;
  drag.dx = e.clientX - r.left; drag.dy = e.clientY - r.top;
  document.body.append(g);
  drag.ghost = g;
  drag.el.classList.add('pl-dragging');
  document.body.classList.add('pl-is-dragging');
  move(e);
}
function move(e) {
  if (!drag) return;
  if (!drag.started) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
    start(e);
  }
  e.preventDefault();
  drag.ghost.style.transform = `translate(${e.clientX - drag.dx}px, ${e.clientY - drag.dy}px)`;
  $$('.pl-over').forEach((z) => z.classList.remove('pl-over'));
  const t = dropTarget(e.clientX, e.clientY);
  if (t) (t.before || t.zone).classList.add('pl-over');
  // Scroll the page when dragging near its top or bottom edge.
  if (e.clientY < 60) scrollBy(0, -14); else if (e.clientY > innerHeight - 60) scrollBy(0, 14);
}
function end(e) {
  if (!drag) return;
  const d = drag;
  drag = null;
  if (!d.started) return;
  justDragged = true;
  setTimeout(() => { justDragged = false; }, 50);
  d.ghost.remove();
  d.el.classList.remove('pl-dragging');
  document.body.classList.remove('pl-is-dragging');
  $$('.pl-over').forEach((z) => z.classList.remove('pl-over'));
  const t = e.type === 'pointercancel' ? null : dropTarget(e.clientX, e.clientY);
  if (t) drop(d, t);
}
function drop(d, { zone, before }) {
  const where = zone.dataset.drop;
  let item = d.id ? byId(d.id) : null;
  if (!item && d.slug) {
    const n = notes.find((x) => x.slug === d.slug);
    if (!n || onBoard().has(d.slug)) return;
    item = { id: uid(), slug: n.slug, title: n.title, line: '', status: 'Shortlisted', post: '', shoot: '', platforms: [...PLATFORMS], notes: '', order: nextOrder(), hasScript: false };
  }
  if (!item) return;
  if (item.post !== where && isScheduled(item.id)) { say(MOVE_LOCKED, 'bad'); return; }
  if (where === 'short') {
    let next = item.post ? unplace(item) : { ...item };
    if (before) {
      const short = B.items.filter((i) => !i.post && i.id !== item.id);
      const at = short.findIndex((i) => i.id === before.dataset.before);
      const prev = short[at - 1];
      const target = short[at];
      if (target) next.order = prev ? (prev.order + target.order) / 2 : target.order - 1;
    } else if (item.post) next.order = nextOrder();
    save({ upsert: [next] });
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(where)) {
    if (item.post === where) return;
    const next = placeOn(item, where);
    save({ upsert: [next] });
    const n = B.items.filter((i) => i.post && weekStart(i.post) === weekStart(where)).length;
    if (n > 3) say(`That week now has ${n} videos (you planned 3 a week).`);
  }
}

/* ─── Import ─── */
async function importText(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { say('That is not a JSON list. Use the planner list file.', 'bad'); return; }
  const rows = Array.isArray(data) ? data : data.items || data.rows || data.videos;
  try {
    const add = importRows(rows, B, uid, nextOrder()).map((i) => ({ ...i, platforms: i.platforms.length ? i.platforms : [...PLATFORMS] }));
    if (!add.length) { say('Everything in that list is already on the planner.'); return; }
    await save({ upsert: add });
    say(`Added ${add.length} video${add.length === 1 ? '' : 's'} to the planner.`, 'good');
    $('#pl-import').close();
  } catch (e) { say(e.message, 'bad'); }
}

/* ─── Setup ─── */
let wired = false;
export function openPlanner() {
  if (!wired) wire();
  if (!loaded) { load(); loadNotes(); }
  render();
}

function fillSettings(r) {
  if (r.settings) { $('#pl-set-models').value = r.settings.drafters.join('\n'); $('#pl-set-judge').value = r.settings.judge; }
  $('#pl-set-guide').value = r.guide;
  $('#pl-set-who').textContent = `Judging now: ${r.judge === 'claude' ? 'Claude' : shortModel(r.judge)}${r.hasClaude === false && r.settings?.judge === 'claude' ? ' (needs the ANTHROPIC_API_KEY secret)' : ''}.${r.guideIsDefault ? ' The guide is the built-in one.' : ' The guide is your own.'}${r.hasOpenRouter === false ? ' Add the OPENROUTER_API_KEY secret to start drafting.' : ''}`;
  if (!r.stats) return;
  const rows = Object.entries(r.stats.models || {}).sort((a, b) => b[1].wins + b[1].picked - a[1].wins - a[1].picked);
  $('#pl-set-stats').innerHTML = rows.length
    ? `<table><thead><tr><th>Model</th><th>Drafts</th><th>Passed</th><th>Judge picked</th><th>You picked</th></tr></thead><tbody>${rows.map(([m, x]) => `<tr><td>${esc(shortModel(m))}</td><td>${x.drafts}</td><td>${x.passed}</td><td>${x.wins}</td><td>${x.picked}</td></tr>`).join('')}</tbody></table>`
    : '<p class="hint">No drafts yet. This table shows which models win as you go.</p>';
}

function wire() {
  wired = true;
  const root = $('.planner');
  document.addEventListener('pointerdown', onDown);
  document.addEventListener('pointermove', move, { passive: false });
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
  root.addEventListener('click', (e) => {
    if (justDragged) return;
    const b = e.target.closest('button');
    if (b?.dataset.add) {
      const n = notes.find((x) => x.slug === b.dataset.add);
      if (n && !onBoard().has(n.slug)) save({ upsert: [{ id: uid(), slug: n.slug, title: n.title, line: '', status: 'Shortlisted', post: '', shoot: '', platforms: [...PLATFORMS], notes: '', order: nextOrder() }] });
      return;
    }
    if (b?.dataset.side) { side = b.dataset.side; renderSide(); return; }
    if (b?.dataset.view) { view = b.dataset.view; render(); return; }
    if (b?.dataset.plan) { view = 'week'; render(); window.scrollTo?.(0, 0); return; }
    if (b?.dataset.pick) { const d = b.dataset.pick; if (picking.has(d)) picking.delete(d); else picking.add(d); render(); return; }
    if (b?.dataset.place) {
      const i = byId(b.dataset.place);
      picking.delete(b.dataset.day);
      if (i) { save({ upsert: [placeOn({ ...i, platforms: i.platforms.length ? i.platforms : [...PLATFORMS] }, b.dataset.day)] }); say(`“${i.title}” is on ${dayName(b.dataset.day, { weekday: 'long' })}.`, 'good'); }
      return;
    }
    if (b?.dataset.qs) { quickSchedule(b.dataset.qs); return; }
    if (b?.dataset.qgo) { quickGo(b.dataset.qgo); return; }
    if (b?.dataset.qno) { quick.delete(b.dataset.qno); render(); return; }
    if (b?.dataset.qun) { quickUnschedule(b.dataset.qun, !!b.dataset.sure); return; }
    if (b?.dataset.look) { quickLook(b.dataset.look); return; }
    if (b?.dataset.filter) { sheetFilter = b.dataset.filter; renderSheet(); return; }
    if (b?.dataset.sort) { sheetSort = { key: b.dataset.sort, dir: sheetSort.key === b.dataset.sort ? -sheetSort.dir : 1 }; renderSheet(); return; }
    if (b?.dataset.write) { writeScript(b.dataset.write); return; }
    if (b?.dataset.open) { openDrawer(b.dataset.open, Number(b.dataset.step) || 0); return; }
    if (b?.dataset.shot) { const i = byId(b.dataset.shot); if (i) { markShot([i]); say(`“${i.title}” is shot. Next: edit it and put it in Drive.`, 'good'); } return; }
    if (b?.dataset.shotall) { const all = inWeek().filter((i) => stepFor(i).next === 'shoot'); markShot(all); say(`Marked ${all.length} videos as shot. Next: edit them and put them in Drive.`, 'good'); return; }
    if (b?.dataset.copy) { navigator.clipboard?.writeText(b.dataset.copy).then(() => { const was = b.textContent; b.textContent = 'Copied'; setTimeout(() => { b.textContent = was; }, 1500); }, () => {}); return; }
    if (b?.dataset.pf && b.closest('tr')) {
      const i = byId(b.closest('tr').dataset.row);
      if (i) save({ upsert: [{ ...i, platforms: i.platforms.includes(b.dataset.pf) ? i.platforms.filter((p) => p !== b.dataset.pf) : [...i.platforms, b.dataset.pf] }] });
      return;
    }
    if (b) return;
    const c = e.target.closest('.pl-card[data-id]');
    if (c) openDrawer(c.dataset.id);
  });
  root.addEventListener('keydown', (e) => {
    const c = e.target.closest?.('.pl-card[data-id]');
    if (c && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openDrawer(c.dataset.id); }
  });
  // Sheet cells save when you leave them (or pick a value).
  $('#pl-sheet').addEventListener('change', (e) => {
    const el = e.target.closest('[data-f]');
    const i = el && byId(el.closest('tr')?.dataset.row);
    if (!i) return;
    const f = el.dataset.f;
    if (f === 'title' && !el.value.trim()) { el.value = i.title; return; }
    let next = { ...i, [f]: el.value };
    if (f === 'post' && isScheduled(i.id)) { el.value = i.post; say(MOVE_LOCKED, 'bad'); return; }
    if (f === 'post') next = el.value ? placeOn(i, el.value) : unplace(i);
    if (f === 'status' && el.value === 'Posted' && !i.post) next.post = todayIST();
    save({ upsert: [next] });
  });
  $('#pl-search').addEventListener('input', renderSide);
  $('#pl-prev').addEventListener('click', () => { week = addDays(week, -7); render(); });
  $('#pl-next').addEventListener('click', () => { week = addDays(week, 7); render(); });
  $('#pl-today').addEventListener('click', () => { week = weekStart(todayIST()); render(); });
  $('#pl-plan').addEventListener('click', async (e) => { e.target.disabled = true; try { await planThisWeek(); } finally { e.target.disabled = false; } });
  $('#pl-write').addEventListener('click', writeWeek);
  $('#pl-addform').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = $('#pl-new').value.trim();
    if (!t) return;
    save({ upsert: [{ id: uid(), slug: '', title: t.slice(0, 200), line: '', status: 'Shortlisted', post: '', shoot: '', platforms: [...PLATFORMS], notes: '', order: nextOrder() }] });
    $('#pl-new').value = '';
    side = 'short';
  });

  // The video panel
  const d = $('#pl-drawer');
  d.addEventListener('close', () => { openId = null; videoPanel = null; });
  // Remember which steps you opened or folded, so a redraw keeps them that way.
  d.addEventListener('toggle', (e) => { const k = Number(e.target.dataset?.step); if (k) { if (e.target.open) openSteps.add(k); else openSteps.delete(k); } }, true);
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); }); // click outside
  d.addEventListener('change', (e) => { if (e.target.matches('[data-f]')) drawerField(e.target); });
  d.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    const i = byId(openId);
    if (!b || !i) return;
    if (b.dataset.pf) {
      save({ upsert: [{ ...i, platforms: i.platforms.includes(b.dataset.pf) ? i.platforms.filter((p) => p !== b.dataset.pf) : [...i.platforms, b.dataset.pf] }] });
    } else if (b.id === 'pd-shot' || b.id === 'pd-unshot') {
      markShot([i], b.id === 'pd-shot');
      if (b.id === 'pd-shot') { openSteps.add(3); const box = $('[data-step="3"]', d); if (box) box.open = true; dsay('Shot. Next: edit it and put it in the Edited folder (step 3).', 'good'); }
    } else if (b.id === 'pd-write') {
      if ($('#pd-script').value.trim() && !b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Replace your script?'; return; }
      delete b.dataset.sure;
      if (await writeScript(i.id)) $('#pd-sstate').textContent = 'Drafted and judged just now';
    } else if (b.dataset.use) {
      const id = i.id;
      b.disabled = true;
      try {
        await queue;
        const r = await api('planner/choose', { id, index: Number(b.dataset.use) });
        B = r.board;
        if (openId === id) { $('#pd-script').value = r.script.text; $('#pd-sstate').textContent = `Using the ${shortModel(r.script.by)} draft`; showDrafts(r.drafts); }
        render();
      } catch (err) { $('#pd-sstate').textContent = err.message; b.disabled = false; }
    } else if (b.id === 'pd-ssave') {
      const id = i.id;
      b.disabled = true;
      try {
        await queue;
        const r = await api('planner/script', { id, text: $('#pd-script').value });
        B = r.board;
        if (openId === id) $('#pd-sstate').textContent = 'Saved';
        render();
      } catch (err) { $('#pd-sstate').textContent = err.message; } finally { b.disabled = false; }
    } else if (b.id === 'pd-copy') {
      navigator.clipboard?.writeText($('#pd-script').value).then(() => { $('#pd-sstate').textContent = 'Copied'; }, () => {});
    } else if (b.id === 'pd-remove') {
      if (isScheduled(i.id)) { b.textContent = 'Unschedule it first (step 4)'; return; }
      if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Press again to remove it and its script'; return; }
      d.close();
      save({ remove: [i.id] });
    }
  });

  // Import and the script guide
  $('#pl-open-import').addEventListener('click', () => { $('#pl-more').open = false; $('#pl-import').showModal(); });
  $('#pl-import-file').addEventListener('change', async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) await importText(await f.text()); });
  $('#pl-import-go').addEventListener('click', () => importText($('#pl-import-text').value));
  $('#pl-open-settings').addEventListener('click', async () => {
    $('#pl-more').open = false;
    $('#pl-settings').showModal();
    $('#pl-set-state').textContent = 'Loading…';
    try { fillSettings(await api('planner/settings')); $('#pl-set-state').textContent = ''; } catch (err) { $('#pl-set-state').textContent = err.message; }
  });
  const saveSettings = async (guide) => {
    try {
      const r = await api('planner/settings', { drafters: $('#pl-set-models').value.split(/[\s,]+/).filter(Boolean), judge: $('#pl-set-judge').value.trim() || 'auto', guide });
      settings = { drafters: r.settings.drafters, judge: r.judge };
      fillSettings(r);
      $('#pl-set-state').textContent = 'Saved. New drafts follow these settings.';
    } catch (err) { $('#pl-set-state').textContent = err.message; }
  };
  $('#pl-set-save').addEventListener('click', () => saveSettings($('#pl-set-guide').value));
  $('#pl-set-reset').addEventListener('click', () => saveSettings(''));
  $$('.pl-dialog [data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
}

