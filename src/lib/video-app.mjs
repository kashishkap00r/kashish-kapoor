// The "Video and posting" part of a planner video's panel: the edited file, the captions for
// each place, the time it goes out, and the Schedule button. Pressing Schedule is your yes:
// the posting job (src/lib/video-api.mjs) then sends it to each place at that time.
// Substack has no posting API, so its part is a download and a copy button.

import { VIDEO_PLATFORMS, LIMITS, MAX_VIDEO_BYTES, VIDEO_TYPES, captionKey, captionLength, captionProblems, slotAt, isTime } from './video-core.mjs';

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
/** A scheduled video can't move day until it is unscheduled (the slot is part of your yes). */
export const isScheduled = (id) => (index[id]?.at || 0) > 0;
export function videoBadge(id) {
  const v = index[id];
  if (!v) return '';
  const states = Object.values(v.posts || {});
  if (v.at && states.length && states.every((s) => s === 'posted')) return '<span class="pl-vid done" title="Posted everywhere">Posted</span>';
  if (v.at && states.includes('failed')) return '<span class="pl-vid bad" title="A post failed: open it to see why">Needs a look</span>';
  if (v.at) return `<span class="pl-vid on" title="Scheduled">${esc(v.time)}</span>`;
  return v.file ? '<span class="pl-vid" title="Edited video uploaded">Video</span>' : '';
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

/** Where the videos are kept: the Google Drive login and its folder. */
function driveChip(d) {
  const state = d.connected ? `<span class="ok">${esc(d.name ? `as ${d.name}` : 'connected')}</span>${d.folder ? ` · <a href="${esc(d.folder)}" target="_blank" rel="noopener">folder ↗</a>` : ''}`
    : !d.setup ? '<span class="hint">not set up</span>'
    : `<a href="/admin/api/drive/connect" target="_blank" rel="noopener">${d.broken ? 'Reconnect' : 'Connect'}</a>`;
  return `<span class="pv-c"><b>Google Drive</b> ${state}</span>`;
}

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
  const note = (msg, tone = '') => { const p = $('.pv-msg', el); if (p) { p.textContent = msg; p.className = `pv-msg ${tone}`; } };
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

  // Sends one piece of the file. Resolves with the server's answer.
  function sendPiece(file, offset, piece, done) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', `/admin/api/video/upload?${new URLSearchParams({ id, offset: String(offset) })}`);
      xhr.setRequestHeader('Content-Type', file.type);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) note(`Sending to your Google Drive: ${Math.round(((done + e.loaded) / file.size) * 100)}% of ${mb(file.size)}…`); };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data);
        else reject(new Error(data?.error || (xhr.status === 401 ? 'Your login ran out. Reload the page to sign in again.' : `Upload failed (${xhr.status}).`)));
      };
      xhr.onerror = () => reject(new Error('The upload stopped. Check your connection and try again.'));
      xhr.send(piece);
    });
  }

  async function upload(file) {
    if (!VIDEO_TYPES[file.type]) { note('Pick an MP4 or MOV video.', 'bad'); return; }
    if (file.size > MAX_VIDEO_BYTES) { note(`That file is ${mb(file.size)}. Export it under ${mb(MAX_VIDEO_BYTES)} (1080×1920, about 10 Mbps is plenty).`, 'bad'); return; }
    busy = 'upload';
    draw();
    note('Starting the upload to your Google Drive…');
    try {
      const start = await ctx.api('video/upload-start', { id, name: file.name, type: file.type, size: file.size });
      const chunk = start.chunk;
      let next = start.next || 0;
      for (;;) {
        const data = await sendPiece(file, next, file.slice(next, Math.min(next + chunk, file.size)), next);
        if (data.video) { busy = ''; take(data, 'In your Google Drive. Check the captions, then schedule it.'); return; }
        if (!(data.next > next)) throw new Error('Google Drive stopped taking the video. Pick the file again.');
        next = data.next;
      }
    } catch (e) {
      busy = '';
      draw();
      note(e.message, 'bad');
    }
  }

  function draw() {
    if (!el.isConnected) return;
    if (!V) { el.innerHTML = '<div class="pv"><div class="pd-sh"><span class="k">Video and posting</span></div><p class="hint">Loading…</p></div>'; return; }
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

    let why = '';
    if (!V.ready?.storage) why = 'Connect Google Drive first: it is where the videos are kept.';
    else if (!v.file) why = 'Upload the edited video first.';
    else if (!it.post) why = 'Give it a day first: drag it onto the week, or set “Goes out”.';
    else if (!where.length) why = 'Pick at least one place under Where.';
    else if (off.length) why = `Connect ${off.join(' and ')} first, or untick ${off.length === 1 ? 'it' : 'them'} under Where.`;
    else if (problems.length) why = problems[0];
    else if (dirty) why = 'Save the captions to schedule.';
    else if (!V.ready?.secret) why = 'The posting job is not set up yet (VIDEO_SECRET).';
    else if (at < Date.now() + 15 * 60e3) why = 'That time has passed or is under 15 minutes away.';

    el.innerHTML = `<div class="pv">
      <div class="pd-sh"><span class="k">Video and posting</span>${sched ? `<span class="pl-vid on">Scheduled · ${esc(when(v.at))}</span>` : ''}</div>
      <div class="pv-file">${v.file
        ? `<video controls preload="metadata" playsinline src="${fileLink}"></video>
           <div class="pv-fmeta"><b>${esc(v.file.name)}</b><span class="hint">${mb(v.file.size)} · uploaded ${esc(when(v.file.uploaded))}</span>
             <span class="btns">${sched ? '' : '<label class="pv-up alt">Replace<input type="file" accept="video/mp4,video/quicktime" hidden /></label><button type="button" class="alt" data-v="remove-file" title="Takes it off this video. The file stays in your Google Drive.">Unlink</button>'}${v.file.link ? `<a class="alt" href="${esc(v.file.link)}" target="_blank" rel="noopener">Open in Drive</a>` : ''}<a class="alt" href="${fileLink}&download=1">Download</a></span></div>`
        : `<label class="pv-drop${busy === 'upload' ? ' busy' : ''}">${busy === 'upload' ? 'Sending to Drive…' : `Drop the edited video here, or pick a file<small>MP4 or MOV, vertical 9:16, under ${mb(MAX_VIDEO_BYTES)}. It goes into your Google Drive.</small>`}<input type="file" accept="video/mp4,video/quicktime" hidden ${busy ? 'disabled' : ''} /></label>`}
      </div>

      <div class="pd-grid pv-when">
        <div><span class="k lbl">Goes out</span><span class="pv-day">${it.post ? esc(new Date(`${it.post}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })) : 'No day yet'}</span></div>
        <div><label class="k" for="pv-time">Time (India)</label><input id="pv-time" type="time" value="${esc(v.time)}" ${sched ? 'disabled' : ''} /></div>
      </div>

      <div class="pv-conn">${VIDEO_PLATFORMS.map((p) => {
        const c = conn[p] || {};
        const on = it.platforms.includes(p);
        const own = p === 'YouTube' || p === 'Instagram';
        const state = c.connected ? `<span class="ok">${esc(c.name ? `as ${c.name}` : 'connected')}</span>`
          : !c.setup ? '<span class="hint">not set up</span>'
          : own ? `<a href="/admin/api/${p.toLowerCase()}/connect" target="_blank" rel="noopener">${c.broken ? 'Reconnect' : 'Connect'}</a>`
          : '<span class="hint">connect it under Notes</span>';
        return `<span class="pv-c${on ? '' : ' off'}"><b>${p}</b> ${state}</span>`;
      }).join('')}${driveChip(V.drive || {})}<span class="pv-c"><b>Substack</b> <span class="hint">by hand: download it and copy the caption</span></span></div>

      <div class="pv-caps">
        <div class="pd-sh"><span class="k">Captions</span><span class="btns">${sched ? '' : `<button type="button" class="alt" data-v="captions" ${busy ? 'disabled' : ''}>${busy === 'video/captions' ? 'Writing…' : 'Draft from the script'}</button>`}</span></div>
        ${FIELDS.filter(([, , p]) => where.includes(p)).map(([k, label, , rows]) => {
          const val = capVal(k);
          const n = captionLength(k, val);
          const tag = rows === 1 ? `<input data-cap="${k}" id="pv-${k}" value="${esc(val)}" ${sched ? 'disabled' : ''} />` : `<textarea data-cap="${k}" id="pv-${k}" rows="${rows}" ${sched ? 'disabled' : ''}>${esc(val)}</textarea>`;
          return `<label class="k" for="pv-${k}">${label} <span class="pv-n${n > LIMITS[k] ? ' bad' : ''}" data-n="${k}">${n}/${LIMITS[k]}</span></label>${tag}`;
        }).join('') || '<p class="hint">Pick where it goes (Where, above) to write its captions.</p>'}
        <div class="pd-sh"><button type="button" class="alt" data-v="copy">Copy a caption for Substack</button>${sched ? '' : `<button type="button" data-v="save" ${busy ? 'disabled' : ''}>Save captions</button>`}</div>
      </div>

      ${sched ? `<div class="pv-posts">${Object.entries(v.posts).map(([p, s]) => `<div class="pv-post ${esc(s.state)}">
          <b>${p}</b><span>${esc(STATE_LABEL[s.state] || s.state)}${s.url ? ` · <a href="${esc(s.url)}" target="_blank" rel="noopener">open ↗</a>` : ''}</span>
          ${s.error ? `<small>${esc(s.error)}</small>` : ''}
          ${s.state === 'failed' ? `<button type="button" class="alt" data-retry="${p}">Retry</button>` : ''}
        </div>`).join('')}</div>` : ''}

      <div class="pv-go">
        ${sched
          ? `<button type="button" class="alt" data-v="unschedule" ${busy || Object.values(v.posts).some((s) => s.state === 'posted') ? 'disabled' : ''}>Unschedule</button>`
          : `<button type="button" class="pv-sched" data-v="schedule" ${why || busy ? 'disabled' : ''}>${busy === 'video/schedule' ? 'Scheduling…' : at ? `Schedule for ${esc(when(at))}` : 'Schedule'}</button>`}
        <p class="pv-msg hint">${sched ? 'Nothing goes out before its time. Unschedule takes it back while nothing has gone out.' : esc(why || `Pressing Schedule sends it to ${where.join(', ')} at that time.`)}</p>
      </div>
    </div>`;
  }

  // Events (one set, on the container)
  el.addEventListener('change', async (e) => {
    const f = e.target.closest('input[type=file]');
    if (f?.files?.[0]) { const file = f.files[0]; f.value = ''; upload(file); return; }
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
  el.addEventListener('dragover', (e) => { if ($('.pv-drop', el)) { e.preventDefault(); $('.pv-drop', el).classList.add('over'); } });
  el.addEventListener('dragleave', () => $('.pv-drop', el)?.classList.remove('over'));
  el.addEventListener('drop', (e) => {
    if (!$('.pv-drop', el)) return;
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) upload(file);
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
    } else if (v === 'remove-file') {
      if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Press again to unlink'; return; }
      await call('video/remove-file', {}, 'Unlinked.');
    } else if (v === 'schedule') {
      const it = item();
      const where = VIDEO_PLATFORMS.filter((p) => it.platforms.includes(p));
      const at = slotAt(it.post, V.video.time);
      if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = `Yes, post to ${where.join(', ')} at ${when(at)}`; note('This is your yes: it goes public at that time. Press again to confirm.'); return; }
      if (await call('video/schedule', {}, `Scheduled for ${when(at)}.`)) ctx.say?.(`“${it.title}” is scheduled for ${when(at)}.`, 'good');
    } else if (v === 'unschedule') {
      if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Press again to unschedule'; return; }
      await call('video/unschedule', {}, 'Unscheduled. Nothing went out.');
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
    el.innerHTML = `<div class="pv"><div class="pd-sh"><span class="k">Video and posting</span></div><p class="hint">${esc(e.message)}</p></div>`;
  });
  draw();
  return { redraw: draw };
}
