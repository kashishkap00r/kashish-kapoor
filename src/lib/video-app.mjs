// Steps 3 and 4 of a planner video's panel: the edited file (picked up from the Edited folder in
// Google Drive, by its name), then the day, time, places and captions, and the Schedule button.
// Pressing Schedule (twice) is your yes: the posting job (src/lib/video-api.mjs) then sends it to
// each place at that time. Substack has no posting API, so its part is a download and a copy button.
// Also the step tracker the planner shows on each video.

import { VIDEO_PLATFORMS, LIMITS, MAX_VIDEO_BYTES, STEPS, captionLength, captionProblems, slotAt, isTime, stepOf } from './video-core.mjs';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const when = (ms) => new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const mb = (n) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

/* ─── The calendar's view of every video (dots on the cards) ─── */
let index = {};
export async function loadVideoIndex(api) {
  try { index = (await api('video/index')).videos || {}; } catch { /* storage not set up yet: no dots */ }
  return index;
}
/** The short form of one video ({ file, at, time, posts }), or {}. */
export const videoInfo = (id) => index[id] || {};
/** A scheduled video can't move day until it is unscheduled (the slot is part of your yes). */
export const isScheduled = (id) => (index[id]?.at || 0) > 0;
export function videoBadge(id) {
  const v = index[id];
  if (!v) return '';
  const states = Object.values(v.posts || {});
  if (v.at && states.length && states.every((s) => s === 'posted')) return '<span class="pl-vid done" title="Posted everywhere">Posted</span>';
  if (v.at && states.includes('failed')) return '<span class="pl-vid bad" title="A post failed: open it to see why">Needs a look</span>';
  if (v.at) return `<span class="pl-vid on" title="Scheduled">${esc(v.time)}</span>`;
  return v.file ? '<span class="pl-vid" title="Edited video found in Drive">Video</span>' : '';
}


/* ─── Steps (the planner's row tracker and the panel's sections) ─── */
/** Where a planner video stands: { done: 0..4, next }. */
export const stepFor = (item) => stepOf(item, index[item.id]);
/** 'done', 'next' or 'later' for step k (1..4). */
export const stepState = (k, s) => (s.done >= k ? 'done' : s.done === k - 1 ? 'next' : 'later');
/** Four labelled dots: done, the one that comes next, and the rest. */
export function tracker(s) {
  return `<span class="pl-track" aria-label="${s.done} of 4 steps done">${STEPS.map((name, k) => `<span class="${stepState(k + 1, s)}">${name}</span>`).join('')}</span>`;
}
/** One numbered step of the video panel; it folds away when done. */
export function stepBox(k, title, state, body, open) {
  return `<details class="pd-step ${state}" data-step="${k}" ${open ? 'open' : ''}>
    <summary><span class="pd-num">${state === 'done' ? '✓' : k}</span><b>${esc(title)}</b>${state === 'next' ? '<span class="pd-now">Next</span>' : ''}</summary>
    <div class="pd-body">${body}</div>
  </details>`;
}

/* ─── The panel ─── */
const FIELDS = [
  // [caption key, label, platform, rows]
  ['youtubeTitle', 'YouTube title', 'YouTube', 1],
  ['youtube', 'YouTube description', 'YouTube', 3],
  ['instagram', 'Instagram caption', 'Instagram', 4],
  ['linkedin', 'LinkedIn post', 'LinkedIn', 4],
  ['x', 'X post', 'X', 2],
];
const STATE_LABEL = { waiting: 'Waiting', working: 'Sending…', staged: 'Uploaded, goes public at the slot', posted: 'Posted', failed: 'Failed' };

/**
 * Draws the video part into el for one planner item, and keeps it up to date.
 * ctx: { api, item: () => current planner item, onChange: (index) => void, say: (msg, tone) => void }
 */
export function mountVideo(el, id, ctx) {
  let V = null;           // { video, connections, drive, limits, ready }
  let busy = '';
  let dirty = false;
  const item = () => ctx.item();

  const setIndex = () => {
    if (!V) return;
    const v = V.video;
    index[id] = { file: !!v.file, at: v.at, time: v.time, posts: Object.fromEntries(Object.entries(v.posts).map(([p, s]) => [p, s.state])) };
    ctx.onChange?.();
  };
  // Messages show under the Schedule button; when step 4 is folded away, at the top of the panel instead.
  const note = (msg, tone = '') => {
    const p = $('.pv-msg', el);
    if (p) { p.textContent = msg; p.className = `pv-msg ${tone}`; }
    if (msg && !p?.closest('details')?.open) ctx.say?.(msg, tone);
  };
  const take = (r, msg = '', tone = 'good') => { V = r; dirty = false; setIndex(); draw(); if (msg) note(msg, tone); if (r.note) note(`${msg} ${r.note}`.trim(), tone); };

  async function call(route, body, msg) {
    busy = route;
    draw();
    try { take(await ctx.api(route, { id, ...body }), msg); } catch (e) { busy = ''; draw(); note(e.message, 'bad'); return false; }
    busy = '';
    draw();
    return true;
  }

  function captions() {
    const c = { ...V.video.captions };
    for (const t of $$('[data-cap]', el)) c[t.dataset.cap] = t.value;
    return c;
  }

  function draw() {
    if (!el.isConnected) return;
    if (!V) { el.innerHTML = '<p class="hint pd-loading">Loading the video…</p>'; return; }
    const it = item();
    if (!it) return;
    const v = V.video;
    const conn = V.connections || {};
    const where = VIDEO_PLATFORMS.filter((p) => it.platforms.includes(p));
    const sched = v.at > 0;
    const keep = Object.fromEntries($$('[data-cap]', el).map((t) => [t.dataset.cap, t.value]));
    const capVal = (k) => (dirty && k in keep ? keep[k] : v.captions[k] || '');
    const at = it.post && isTime(v.time) ? slotAt(it.post, v.time) : 0;
    const problems = captionProblems({ ...v.captions, ...(dirty ? keep : {}) }, where);
    const off = where.filter((p) => !conn[p]?.connected);
    const fileLink = `/admin/api/video/file?id=${encodeURIComponent(id)}`;
    const s = stepOf(it, index[id]);
    const expect = V.pickup?.expect || 'the edited video';
    const d = V.drive || {};

    let why = '';
    if (!V.ready?.storage) why = 'Connect Google Drive first (step 3): it is where the site finds the video.';
    else if (!v.file) why = `Waiting for the edited video: put ${expect} in the Edited folder (step 3).`;
    else if (!it.post) why = 'Pick the day it goes out.';
    else if (!where.length) why = 'Pick at least one place for it to go.';
    else if (off.length) why = `Connect ${off.join(' and ')} first, or switch ${off.length === 1 ? 'it' : 'them'} off above.`;
    else if (problems.length) why = problems[0];
    else if (dirty) why = 'Save the captions first.';
    else if (!V.ready?.secret) why = 'The posting job is not set up yet (VIDEO_SECRET).';
    else if (at < Date.now() + 15 * 60e3) why = 'That time has passed or is under 15 minutes away. Pick a later day or time.';

    const look = `<button type="button" class="alt" data-v="pickup" ${busy ? 'disabled' : ''}>${busy === 'video/pickup' ? 'Looking…' : 'Look in Drive now'}</button>`;
    const fileStep = v.file
      ? `<video controls preload="metadata" playsinline src="${fileLink}"></video>
         <div class="pv-fmeta"><b>${esc(v.file.name)}</b><span class="hint">${mb(v.file.size)} · found in the Edited folder${v.file.modified ? `, saved ${esc(when(v.file.modified))}` : ''}. To swap it, put a new file there with the same name.</span>
           <span class="btns">${sched ? '' : look.replace('Look in Drive now', 'Look again')}${v.file.link ? `<a class="alt" href="${esc(v.file.link)}" target="_blank" rel="noopener">Open in Drive</a>` : ''}<a class="alt" href="${fileLink}&download=1">Download</a></span></div>`
      : !V.ready?.storage
        ? `<div class="pv-drop">The site finds the edited video in your Google Drive. ${d.setup ? `<a href="/admin/api/drive/connect" target="_blank" rel="noopener">${d.broken ? 'Reconnect' : 'Connect'} Google Drive</a>` : 'Google Drive is not set up yet.'}</div>`
        : `<div class="pv-drop">
            <span>Put your edited video in the <b>Edited</b> folder${d.name ? ` of ${esc(d.name)}’s Drive` : ' in Google Drive'}, named</span>
            <span class="pv-name"><code>${esc(expect)}</code><button type="button" class="alt" data-v="copyname">Copy name</button></span>
            <small>MP4 or MOV, vertical 9:16, under ${mb(MAX_VIDEO_BYTES)}. The site checks the folder every few minutes and picks it up by that name.${V.pickup?.at ? ` Last checked ${esc(when(V.pickup.at))}.` : ''}</small>
            ${V.pickup?.error ? `<small class="bad">${esc(V.pickup.error)}</small>` : ''}
            ${V.pickup?.skipped ? `<small class="bad">${esc(V.pickup.skipped)}</small>` : ''}
            ${V.pickup?.unmatched?.length ? `<small>In the folder but not named after a video: ${esc(V.pickup.unmatched.slice(0, 5).join(', '))}${V.pickup.unmatched.length > 5 ? '…' : ''}</small>` : ''}
            <span class="btns">${d.folder ? `<a class="alt" href="${esc(d.folder)}" target="_blank" rel="noopener">Open the Edited folder</a>` : ''}${look}</span>
          </div>`;

    const places = VIDEO_PLATFORMS.map((p) => {
      const c = conn[p] || {};
      const on = it.platforms.includes(p);
      return `<button type="button" class="chip pv-pf" data-pf="${p}" aria-pressed="${on}" ${sched ? 'disabled' : ''}>${p}${on ? ` <small class="${c.connected ? 'ok' : 'bad'}">${c.connected ? '✓' : 'not connected'}</small>` : ''}</button>`;
    }).join('');
    const connect = off.map((p) => {
      const c = conn[p] || {};
      const own = p === 'YouTube' || p === 'Instagram';
      return `<small>${p}: ${!c.setup ? 'not set up yet' : own ? `<a href="/admin/api/${p.toLowerCase()}/connect" target="_blank" rel="noopener">${c.broken ? 'reconnect' : 'connect'} ↗</a>` : 'connect it from a note (Notes tab)'}</small>`;
    }).join('');

    const scheduleStep = `
      <div class="pd-grid pv-when">
        <div><label class="k" for="pv-day">Day</label><input id="pv-day" type="date" data-f="post" value="${esc(it.post)}" ${sched ? 'disabled' : ''} /></div>
        <div><label class="k" for="pv-time">Time (India)</label><input id="pv-time" type="time" value="${esc(v.time)}" ${sched ? 'disabled' : ''} /></div>
      </div>
      <span class="k lbl">Goes to</span>
      <div class="row pv-places">${places}</div>
      ${connect ? `<div class="pv-connect">${connect}</div>` : ''}
      <small class="hint">Substack has no way to post automatically: download the video in step 3 and post it there by hand.</small>
      <div class="pv-caps">
        <div class="pd-sh"><span class="k">Captions</span><span class="btns">${sched ? '' : `<button type="button" class="alt" data-v="captions" ${busy ? 'disabled' : ''}>${busy === 'video/captions' ? 'Writing…' : 'Draft from the script'}</button>`}</span></div>
        ${FIELDS.filter(([, , p]) => where.includes(p)).map(([k, label, , rows]) => {
          const val = capVal(k);
          const n = captionLength(k, val);
          const tag = rows === 1 ? `<input data-cap="${k}" id="pv-${k}" value="${esc(val)}" ${sched ? 'disabled' : ''} />` : `<textarea data-cap="${k}" id="pv-${k}" rows="${rows}" ${sched ? 'disabled' : ''}>${esc(val)}</textarea>`;
          return `<label class="k" for="pv-${k}">${label} <span class="pv-n${n > LIMITS[k] ? ' bad' : ''}" data-n="${k}">${n}/${LIMITS[k]}</span></label>${tag}`;
        }).join('') || '<p class="hint">Pick where it goes to write its captions.</p>'}
        <div class="pd-sh"><button type="button" class="alt" data-v="copy">Copy a caption for Substack</button>${sched ? '' : `<button type="button" data-v="save" ${busy ? 'disabled' : ''}>Save captions</button>`}</div>
      </div>
      ${sched ? `<div class="pv-posts">${Object.entries(v.posts).map(([p, st]) => `<div class="pv-post ${esc(st.state)}">
          <b>${p}</b><span>${esc(STATE_LABEL[st.state] || st.state)}${st.url ? ` · <a href="${esc(st.url)}" target="_blank" rel="noopener">open ↗</a>` : ''}</span>
          ${st.error ? `<small>${esc(st.error)}</small>` : ''}
          ${st.state === 'failed' ? `<button type="button" class="alt" data-retry="${p}">Retry</button>` : ''}
        </div>`).join('')}</div>` : ''}
      <div class="pv-go">
        ${sched
          ? `<button type="button" class="alt" data-v="unschedule" ${busy || Object.values(v.posts).some((x) => x.state === 'posted') ? 'disabled' : ''}>Unschedule</button>`
          : `<button type="button" class="pv-sched" data-v="schedule" ${why || busy ? 'disabled' : ''}>${busy === 'video/schedule' ? 'Scheduling…' : at ? `Schedule for ${esc(when(at))}` : 'Schedule'}</button>`}
        <p class="pv-msg hint">${sched ? `Goes out ${esc(when(v.at))}. Nothing goes out before then, and Unschedule takes it back while nothing has gone out.` : esc(why || `Pressing Schedule (twice) posts it to ${where.join(', ')} at that time.`)}</p>
      </div>`;

    const open = (k) => ctx.isOpen?.(k) ?? true;
    el.innerHTML = `<div class="pv">${stepBox(3, 'Put the edited video in Drive', stepState(3, s), fileStep, open(3))
      }${stepBox(4, sched ? (s.next === 'posted' ? 'Posted' : 'Scheduled') : 'Captions and schedule', stepState(4, s), scheduleStep, open(4))}</div>`;
  }

  // Events (one set, on the container)
  el.addEventListener('change', async (e) => {
    if (e.target.id === 'pv-time' && isTime(e.target.value)) await call('video/save', { time: e.target.value, ...(dirty ? { captions: captions() } : {}) }, 'Time saved.');
  });
  el.addEventListener('input', (e) => {
    const t = e.target.closest('[data-cap]');
    if (!t) return;
    dirty = true;
    const n = captionLength(t.dataset.cap, t.value);
    const c = $(`[data-n="${t.dataset.cap}"]`, el);
    if (c) { c.textContent = `${n}/${LIMITS[t.dataset.cap]}`; c.classList.toggle('bad', n > LIMITS[t.dataset.cap]); }
    const s = $('[data-v="schedule"]', el);
    if (s) { s.disabled = true; note('Save the captions to schedule.'); }
  });
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || !V) return;
    const v = b.dataset.v;
    if (b.dataset.retry) { await call('video/retry', { platform: b.dataset.retry }, `${b.dataset.retry} is back in line. It goes out on the job's next run.`); return; }
    if (v === 'save') await call('video/save', { captions: captions() }, 'Captions saved.');
    else if (v === 'captions') {
      if (dirty && !b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Replace your edits?'; return; }
      await call('video/captions', {}, 'Drafted from the script. Read them before you schedule.');
    } else if (v === 'pickup') {
      const had = V.video.file?.drive || '';
      if (await call('video/pickup', {}, '')) {
        const f = V.video.file;
        ctx.say?.(!f ? `No ${V.pickup?.expect || 'file'} in the Edited folder yet.` : f.drive !== had ? 'Found it in Drive. Next: check the captions and schedule it (step 4).' : 'Still the same file.', f ? 'good' : '');
      }
    } else if (v === 'schedule') {
      const it = item();
      const where = VIDEO_PLATFORMS.filter((p) => it.platforms.includes(p));
      const at = slotAt(it.post, V.video.time);
      if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = `Yes, post to ${where.join(', ')} at ${when(at)}`; note('This is your yes: it goes public at that time. Press again to confirm.'); return; }
      if (await call('video/schedule', {}, `Scheduled for ${when(at)}.`)) ctx.say?.(`“${it.title}” is scheduled for ${when(at)}.`, 'good');
    } else if (v === 'unschedule') {
      if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Press again to unschedule'; return; }
      await call('video/unschedule', {}, 'Unscheduled. Nothing went out.');
    } else if (v === 'copyname') {
      navigator.clipboard?.writeText(V.pickup?.expect || '').then(() => { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy name'; }, 1500); }, () => {});
    } else if (v === 'copy') {
      const c = captions();
      navigator.clipboard?.writeText(c.linkedin || c.instagram || c.youtube || '').then(() => note('Copied. Download the video and post both on Substack.'), () => {});
    }
  });

  // Coming back from connecting YouTube or Instagram in another tab: show the new state.
  const refresh = () => {
    if (!el.isConnected) { window.removeEventListener('focus', refresh); return; }
    if (!busy && !dirty) ctx.api(`video?id=${encodeURIComponent(id)}`).then((r) => { if (!busy && !dirty) { V = r; setIndex(); draw(); } }).catch(() => {});
  };
  window.addEventListener('focus', refresh);

  ctx.api(`video?id=${encodeURIComponent(id)}`).then((r) => { V = r; setIndex(); draw(); }).catch((e) => {
    el.innerHTML = `<p class="hint pd-loading">${esc(e.message)}</p>`;
  });
  draw();
  return { redraw: draw };
}

/* ─── Quick schedule (the This week cards) ─── */
const keep = (r) => { const v = r.video; index[r.id] = { file: !!v.file, at: v.at, time: v.time, posts: Object.fromEntries(Object.entries(v.posts).map(([p, s]) => [p, s.state])) }; return r; };
/**
 * Gets one video ready to schedule from its card: drafts the captions if none are written yet,
 * then says what pressing Yes would do. Returns { at, where, caps, why } (why: what stops it).
 */
export async function prepareSchedule(api, item) {
  let r = await api(`video?id=${encodeURIComponent(item.id)}`);
  const where = VIDEO_PLATFORMS.filter((p) => item.platforms.includes(p));
  const caps = () => r.video.captions;
  const empty = (k) => !String(caps()[k] || '').trim();
  if (r.video.file && where.length && FIELDS.some(([k, , p]) => where.includes(p) && empty(k))) {
    r = await api('video/captions', { id: item.id });
  }
  keep({ ...r, id: item.id });
  const conn = r.connections || {};
  const off = where.filter((p) => !conn[p]?.connected);
  const at = item.post && isTime(r.video.time) ? slotAt(item.post, r.video.time) : 0;
  const problems = captionProblems(caps(), where);
  let why = '';
  if (!r.video.file) why = 'The edited video isn’t in Drive yet.';
  else if (!where.length) why = 'Pick at least one place for it to go.';
  else if (off.length) why = `${off.join(' and ')} ${off.length === 1 ? 'isn’t' : 'aren’t'} connected.`;
  else if (problems.length) why = problems[0];
  else if (!r.ready?.secret) why = 'The posting job is not set up yet (VIDEO_SECRET).';
  else if (at < Date.now() + 15 * 60e3) why = 'That day has passed. Pick a later day or time.';
  return { at, when: at ? when(at) : '', where, caps: caps(), why };
}
/** Pressing Yes on a card: the video goes out at its slot. */
export async function confirmSchedule(api, id) { keep({ ...(await api('video/schedule', { id })), id }); }
export async function cancelSchedule(api, id) { keep({ ...(await api('video/unschedule', { id })), id }); }
/** Asks the site to look in the Edited folder now. True when this video's file is there. */
export async function lookInDrive(api, id) { const r = keep({ ...(await api('video/pickup', { id })), id }); return !!r.video.file; }
export const slotWhen = (ymd, time) => when(slotAt(ymd, time));
