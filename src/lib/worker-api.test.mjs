// node --test: the laptop worker's routes, nudges and calendar feed, against an in-memory KV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerRequest, runNudges, icsRequest, sendTestMail } from './worker-api.mjs';

/* ─── Fakes ─── */
function fakeKV() {
  const m = new Map();
  const log = { puts: [] };
  return {
    m,
    log,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v, opts) => { log.puts.push({ k, v, opts }); m.set(k, v); },
    delete: async (k) => { m.delete(k); },
  };
}

const SECRET = 'worker-secret-that-is-long-enough-123';
const ICS = 'ics-key-that-is-long-enough-456789';
const NOW = Date.parse('2026-12-14T06:00:00Z'); // Monday 11:30 IST
const OWNER = 'owner@example.com';

// Nudges post to the Email Sending REST API with the global fetch; each fakeEnv swaps in a
// recorder (tests in this file run one at a time, so the latest fakeEnv owns it).
function fakeEnv(kv, extra = {}) {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/accounts\/acct-1\/email\/sending\/send$/);
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ success: true, errors: [], result: {} }), { status: 200 });
  };
  return {
    env: {
      ADMIN_KV: kv,
      WORKER_SECRET: SECRET,
      ICS_SECRET: ICS,
      OWNER_EMAIL: OWNER,
      CF_ACCOUNT_ID: 'acct-1',
      EMAIL_TOKEN: 'email-token',
      NUDGE_FROM: 'videos@example.com',
      ...extra,
    },
    sent,
  };
}

const auth = { Authorization: `Bearer ${SECRET}` };
function call(env, route, { method, body, headers = auth, now = NOW } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  return workerRequest(new Request(`https://kashish-kapoor.pages.dev/api/worker/${route}`, init), env, route, now);
}
const seed = async (kv, key, value) => kv.put(key, typeof value === 'string' ? value : JSON.stringify(value));

async function seedVideo(kv, id, over = {}) {
  const rec = {
    id, day: '2026-12-20', noteSlug: `note-${id}`, title: `Title ${id}`, caption: 'SECRET CAPTION TEXT',
    scriptEdit: '', approved: null, notYet: [], at: 0, posts: {}, created: 1,
    ...over,
  };
  await seed(kv, `video:${id}`, rec);
  const idx = JSON.parse((await kv.get('video:index')) || '{}');
  idx[id] = { day: rec.day, at: rec.at };
  await seed(kv, 'video:index', idx);
  return rec;
}
const READY = { text: 'A plain line with no numbers.', visuals: [] };

/* ─── Auth ─── */

test('no WORKER_SECRET, or one shorter than 24 characters: 503', async () => {
  const kv = fakeKV();
  const none = fakeEnv(kv, { WORKER_SECRET: undefined }).env;
  let r = await call(none, 'queue', { method: 'GET' });
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { error: 'WORKER_SECRET is not set (24 characters or more).' });
  const short = fakeEnv(kv, { WORKER_SECRET: 'too-short' }).env;
  r = await call(short, 'queue', { method: 'GET', headers: { Authorization: 'Bearer too-short' } });
  assert.equal(r.status, 503);
});

test('missing or wrong Bearer secret: 401', async () => {
  const { env } = fakeEnv(fakeKV());
  let r = await call(env, 'queue', { method: 'GET', headers: {} });
  assert.equal(r.status, 401);
  assert.deepEqual(await r.json(), { error: 'Not allowed.' });
  r = await call(env, 'queue', { method: 'GET', headers: { Authorization: 'Bearer ' + 'x'.repeat(30) } });
  assert.equal(r.status, 401);
  r = await call(env, 'queue', { method: 'GET', headers: { Authorization: SECRET } });
  assert.equal(r.status, 401, 'the scheme must be Bearer');
});

test('wrong method and unknown route are refused', async () => {
  const { env } = fakeEnv(fakeKV());
  assert.equal((await call(env, 'queue', { method: 'POST' })).status, 405);
  assert.equal((await call(env, 'nope', { method: 'GET' })).status, 404);
});

/* ─── Queue ─── */

test('queue: toScript, toEdit, fixes, dismissed and ideasWanted', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  // A: no script yet.
  await seedVideo(kv, 'aaaa1111', { day: '2026-12-20' });
  // B: script ready, raw footage in, no cut yet: to edit.
  await seedVideo(kv, 'bbbb2222', { day: '2026-12-21' });
  await seed(kv, 'work:bbbb2222', { script: { text: 'Plain.', visuals: [] }, raw: 'in', drafts: [] });
  // C: cut v1 asked to change (notYet v1): a fix only, never a plain edit (that made v2 without the note).
  await seedVideo(kv, 'cccc3333', { day: '2026-12-22', notYet: [{ v: 1, note: 'Shorter intro', at: 5 }] });
  await seed(kv, 'work:cccc3333', { script: READY, raw: 'in', drafts: [{ v: 1, driveId: 'driveFileOne01', at: 1 }] });
  // D: cut v1 with no note: nothing to do.
  await seedVideo(kv, 'dddd4444', { day: '2026-12-23' });
  await seed(kv, 'work:dddd4444', { script: READY, raw: 'in', drafts: [{ v: 1, driveId: 'driveFileTwo01', at: 1 }] });
  // E: a script edit from the admin counts as the script: not to script, not to edit (raw none).
  await seedVideo(kv, 'eeee5555', { day: '2026-12-24', scriptEdit: 'Edited by hand.' });
  // Ideas: one dismissed key on the list.
  await seed(kv, 'ideas:dismissed', ['note-x1']);
  await seed(kv, 'ideas', [{ key: 'note-a', title: 'A', noteSlug: 'note-a' }, { key: 'note-b', title: 'B', noteSlug: 'note-b' }]);

  const r = await call(env, 'queue', { method: 'GET', now: NOW });
  assert.equal(r.status, 200);
  const raw = await r.text();
  assert.ok(!raw.includes('SECRET CAPTION TEXT'), 'captions never leave the server');
  const body = JSON.parse(raw);
  assert.deepEqual(body.toScript.map((v) => v.id), ['aaaa1111']);
  assert.deepEqual(body.toEdit.map((v) => v.id), ['bbbb2222']);
  assert.equal(body.toEdit[0].script, 'Plain.');
  assert.deepEqual(body.fixes, [{ id: 'cccc3333', day: '2026-12-22', noteSlug: 'note-cccc3333', title: 'Title cccc3333', v: 1, note: 'Shorter intro' }]);
  assert.deepEqual(body.feedback, [{ id: 'cccc3333', day: '2026-12-22', noteSlug: 'note-cccc3333', title: 'Title cccc3333', v: 1, note: 'Shorter intro', at: 5 }]);
  assert.deepEqual(body.dismissed, ['note-x1']);
  assert.equal(body.ideasWanted, 8);
  assert.equal(body.time, '18:00');
  assert.ok(body.toEdit.every((v) => v.id !== 'eeee5555'));
  assert.ok(body.toScript.every((v) => v.id !== 'eeee5555'));
});

test('queue: his angle rides with the video; an idea with no note gets a folder name and ownIdea', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'aaaa1111', { day: '2026-12-20', brief: 'https://example.com/x\nMargins, not volumes.' });
  await seedVideo(kv, 'bbbb2222', { day: '2026-12-21', noteSlug: '', title: 'Why Exporters Love This (2026)!', brief: 'Only my angle.' });
  await seedVideo(kv, 'cccc3333', { day: '2026-12-22', noteSlug: '', title: '???', brief: 'Angle.' });
  const body = JSON.parse(await (await call(env, 'queue', { method: 'GET', now: NOW })).text());
  const [a, b, c] = body.toScript;
  assert.deepEqual(a, { id: 'aaaa1111', day: '2026-12-20', noteSlug: 'note-aaaa1111', title: 'Title aaaa1111', brief: 'https://example.com/x\nMargins, not volumes.' });
  assert.deepEqual(b, { id: 'bbbb2222', day: '2026-12-21', noteSlug: 'why-exporters-love-this-2026', title: 'Why Exporters Love This (2026)!', ownIdea: true, brief: 'Only my angle.' });
  assert.equal(c.noteSlug, 'idea-cccc3333');
  assert.match(c.noteSlug, /^[a-z0-9][a-z0-9-]{0,120}$/);
});

/* ─── Ideas ─── */

test('ideas: at most 10, dismissed keys dropped, each item cleaned', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seed(kv, 'ideas:dismissed', ['dismissed-key']);
  const items = [
    { key: 'dismissed-key', title: 'Gone', noteSlug: 'dismissed-key' },
    { key: 'long-title', title: `   ${'t'.repeat(400)}   `, noteSlug: 'long-title', why: 'w', flagged: true, addedAt: 9 },
    { key: '', title: 'no key', noteSlug: '' },
    { key: 'no-title', title: '   ' },
  ];
  for (let i = 0; i < 12; i++) items.push({ key: `k${i}`, title: `Idea ${i}` });
  const r = await call(env, 'ideas', { method: 'PUT', body: { ideas: items } });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { count: 10 });
  const stored = JSON.parse(kv.m.get('ideas'));
  assert.equal(stored.length, 10);
  assert.ok(stored.every((i) => i.key !== 'dismissed-key'));
  assert.equal(stored[0].key, 'long-title');
  assert.equal(stored[0].title.length, 300);
  assert.equal(stored[0].title, 't'.repeat(300));
  assert.equal(stored[0].flagged, true);
  assert.equal(stored[0].addedAt, 9);
  assert.equal(stored[1].key, 'k0');
});

test('ideas: a list is required', async () => {
  const { env } = fakeEnv(fakeKV());
  const r = await call(env, 'ideas', { method: 'PUT', body: { ideas: 'nope' } });
  assert.equal(r.status, 400);
});

/* ─── Script, raw, draft ─── */

test('script and raw are refused for an approved video, and for an unknown one', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'appr1111', { approved: { v: 1, driveId: 'driveFileOne01', at: 1 } });
  const before = kv.m.get('video:appr1111');
  let r = await call(env, 'script', { method: 'PUT', body: { id: 'appr1111', script: READY } });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /approved/);
  r = await call(env, 'raw', { method: 'POST', body: { id: 'appr1111' } });
  assert.equal(r.status, 409);
  r = await call(env, 'draft', { method: 'POST', body: { id: 'appr1111', v: 1, driveId: 'driveFileOne01' } });
  assert.equal(r.status, 409);
  assert.equal(kv.m.get('video:appr1111'), before, 'the approved record is untouched');
  assert.equal(kv.m.has('work:appr1111'), false);

  r = await call(env, 'script', { method: 'PUT', body: { id: 'nothere1', script: READY } });
  assert.equal(r.status, 404);
  r = await call(env, 'raw', { method: 'POST', body: { id: 'nothere1' } });
  assert.equal(r.status, 404);
});

test('script: written to work only, with ready following the sources rule', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'scrp1111');
  const recBefore = kv.m.get('video:scrp1111');

  let r = await call(env, 'script', { method: 'PUT', body: { id: 'scrp1111', script: { text: 'Costs rose 34% this year.', visuals: [] } } });
  assert.deepEqual(await r.json(), { ok: true, ready: false });
  r = await call(env, 'script', { method: 'PUT', body: { id: 'scrp1111', script: { text: 'Costs rose 34% this year.', visuals: [{ claim: '34%', source: 'RBI bulletin', kind: 'stat' }] } } });
  assert.deepEqual(await r.json(), { ok: true, ready: true });

  const work = JSON.parse(kv.m.get('work:scrp1111'));
  assert.equal(work.script.visuals[0].source, 'RBI bulletin');
  assert.equal(kv.m.get('video:scrp1111'), recBefore, 'the admin record is never touched');
});

test('raw: marks the footage as in', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'raww1111');
  const r = await call(env, 'raw', { method: 'POST', body: { id: 'raww1111' } });
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(JSON.parse(kv.m.get('work:raww1111')).raw, 'in');
});

test('draft: v must be the latest plus one; the Drive id must look right', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'drft1111');
  const post = (body) => call(env, 'draft', { method: 'POST', body: { id: 'drft1111', ...body } });

  let r = await post({ v: 2, driveId: 'driveFileOne01' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'The next cut is v1.');
  r = await post({ v: 1, driveId: 'bad id!' });
  assert.equal(r.status, 400);
  r = await post({ v: 0, driveId: 'driveFileOne01' });
  assert.equal(r.status, 400);

  r = await post({ v: 1, driveId: 'driveFileOne01' });
  assert.deepEqual(await r.json(), { ok: true });
  r = await post({ v: 1, driveId: 'driveFileTwo01' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'The next cut is v2.');
  r = await post({ v: 2, driveId: 'driveFileTwo01' });
  assert.deepEqual(await r.json(), { ok: true });

  const work = JSON.parse(kv.m.get('work:drft1111'));
  assert.deepEqual(work.drafts.map((d) => d.v), [1, 2]);
});

/* ─── Heartbeat ─── */

test('heartbeat: two calls 10 minutes apart write laptop:seen once', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  const t0 = NOW;
  assert.deepEqual(await (await call(env, 'heartbeat', { method: 'POST', now: t0 })).json(), { ok: true });
  assert.deepEqual(await (await call(env, 'heartbeat', { method: 'POST', now: t0 + 10 * 60e3 })).json(), { ok: true });
  const writes = kv.log.puts.filter((p) => p.k === 'laptop:seen');
  assert.equal(writes.length, 1);
  assert.equal(Number(kv.m.get('laptop:seen')), t0);
  await call(env, 'heartbeat', { method: 'POST', now: t0 + 31 * 60e3 });
  assert.equal(kv.log.puts.filter((p) => p.k === 'laptop:seen').length, 2);
});

/* ─── Nudges ─── */

test('nudges: each event is sent once across two runs', async () => {
  const kv = fakeKV();
  const { env, sent } = fakeEnv(kv);
  await seedVideo(kv, 'nudA1111', { day: '2026-12-20' });
  await seed(kv, 'work:nudA1111', { script: READY, raw: 'in', drafts: [] });
  await seedVideo(kv, 'nudB2222', { day: '2026-12-21', posts: { YouTube: { state: 'failed', error: 'quota exceeded' } } });
  await seed(kv, 'work:nudB2222', { script: READY, raw: 'in', drafts: [{ v: 1, driveId: 'driveFileOne01', at: 1 }] });
  await seed(kv, 'laptop:seen', String(NOW - 3 * 3600e3));

  const first = await runNudges(env, NOW);
  assert.deepEqual(first.sent.sort(), [
    `draft:nudB2222:1`,
    `laptop:${NOW - 3 * 3600e3}`,
    `post:nudB2222:YouTube`,
    `script:nudA1111`,
    `script:nudB2222`,
  ].sort());
  assert.equal(sent.length, 5);
  assert.equal(kv.m.get('nudge:script:nudA1111'), '1');
  const puts = kv.log.puts.filter((p) => p.k.startsWith('nudge:'));
  assert.ok(puts.every((p) => p.opts?.expirationTtl > 0), 'markers expire');

  const second = await runNudges(env, NOW + 60e3);
  assert.deepEqual(second.sent, []);
  assert.equal(sent.length, 5, 'nothing sent twice');
  assert.equal(sent[0].to, OWNER);
});

test('nudges: a new silence after the laptop comes back is a new event', async () => {
  const kv = fakeKV();
  const { env, sent } = fakeEnv(kv);
  await seedVideo(kv, 'silA1111', { day: '2026-12-20' });
  const quiet = () => sent.filter((m) => m.subject.includes('quiet')).length;
  await seed(kv, 'laptop:seen', String(NOW - 3 * 3600e3));
  await runNudges(env, NOW);
  assert.equal(quiet(), 1);
  await runNudges(env, NOW + 10 * 60e3);
  assert.equal(quiet(), 1, 'one silence, one email');
  await seed(kv, 'laptop:seen', String(NOW));
  await runNudges(env, NOW + 3 * 3600e3);
  assert.equal(quiet(), 2, 'a second silence is a new email');
  await runNudges(env, NOW + 3 * 3600e3 + 10 * 60e3);
  assert.equal(quiet(), 2);
});

test('nudges: Thursday 09:00 IST only when next week has no videos, once', async () => {
  const thursday = Date.parse('2026-12-17T09:30:00+05:30');
  assert.equal(new Date(thursday + 5.5 * 3600e3).getUTCDay(), 4, 'the test date is a Thursday');

  // Empty next week: one nudge.
  const empty = fakeKV();
  const a = fakeEnv(empty);
  assert.deepEqual((await runNudges(a.env, thursday)).sent, ['week:2026-12-21']);
  assert.deepEqual((await runNudges(a.env, thursday + 60e3)).sent, []);
  assert.equal(a.sent.length, 1);

  // A video next Wednesday: no nudge.
  const filled = fakeKV();
  const b = fakeEnv(filled);
  await seedVideo(filled, 'nextwk11', { day: '2026-12-23' });
  assert.deepEqual((await runNudges(b.env, thursday)).sent, []);

  // Before 09:00 IST: no nudge.
  const early = fakeKV();
  const c = fakeEnv(early);
  assert.deepEqual((await runNudges(c.env, Date.parse('2026-12-17T08:50:00+05:30'))).sent, []);
});

test('nudges: nothing is sent without the email settings', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv, { EMAIL_TOKEN: undefined });
  await seedVideo(kv, 'noemail11', { day: '2026-12-20' });
  await seed(kv, 'work:noemail11', { script: READY, raw: 'none', drafts: [] });
  assert.deepEqual(await runNudges(env, NOW), { sent: [] });
  assert.equal(kv.m.has('nudge:script:noemail11'), false);
});

/* ─── Calendar feed ─── */

test('ics: wrong or missing key is a 404; right key lists one event per video', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'icsA1111', { day: '2026-12-20', title: 'Tea, sugar; rates' });
  await seedVideo(kv, 'icsB2222', { day: '2026-12-21', title: 'Plain' });
  await seed(kv, 'work:icsB2222', { script: READY, raw: 'in', drafts: [] });

  const wrong = await icsRequest(new Request('https://x.test/api/worker/calendar.ics?k=nope'), env);
  assert.equal(wrong.status, 404);
  const none = await icsRequest(new Request('https://x.test/api/worker/calendar.ics'), env);
  assert.equal(none.status, 404);
  const noSecret = await icsRequest(new Request('https://x.test/api/worker/calendar.ics?k='), fakeEnv(kv, { ICS_SECRET: undefined }).env);
  assert.equal(noSecret.status, 404);

  const ok = await icsRequest(new Request(`https://x.test/api/worker/calendar.ics?k=${ICS}`), env, NOW);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('Content-Type'), /^text\/calendar/);
  const text = await ok.text();
  assert.equal((text.match(/BEGIN:VEVENT/g) || []).length, 2);
  assert.ok(text.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.ok(text.endsWith('END:VCALENDAR\r\n'));
  assert.ok(!text.replace(/\r\n/g, '').includes('\n'), 'every line ends with CRLF');
  assert.ok(text.includes('DTSTART:20261220T123000Z'), '18:00 IST is 12:30 UTC');
  assert.ok(text.includes('DTEND:20261220T124500Z'), '15 minutes later');
  assert.ok(text.includes('SUMMARY:script: Tea\\, sugar\\; rates'), 'commas and semicolons escaped');
  assert.ok(text.includes('SUMMARY:editing: Plain'), 'the second video shows its own word');
  assert.ok(text.includes('UID:icsA1111@kashishkapoor.com'));
  assert.ok(!text.includes('SECRET CAPTION TEXT'));
});

test('ics: long lines are folded at 75 octets', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'longA1111', { day: '2026-12-20', title: 'x'.repeat(200) });
  const text = await (await icsRequest(new Request(`https://x.test/?k=${ICS}`), env, NOW)).text();
  for (const l of text.split('\r\n')) assert.ok(Buffer.byteLength(l) <= 75, `line too long: ${l.length}`);
  assert.ok(text.split('\r\n').some((l) => l.startsWith(' ')), 'a continuation line exists');
});

test('nudges: a refused email is logged, not retried, and does not stop the others', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10208, message: 'recipient_plan_restricted' }] }), { status: 403 });
  await seedVideo(kv, 'refused11', { day: '2026-12-20' });
  await seed(kv, 'work:refused11', { script: READY, raw: 'none', drafts: [] });
  const orig = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  try {
    assert.deepEqual(await runNudges(env, NOW), { sent: [] });
  } finally {
    console.error = orig;
  }
  assert.equal(kv.m.has('nudge:script:refused11'), true, 'marker kept, so no email storm every 5 minutes');
  assert.match(logged.join('\n'), /recipient_plan_restricted/);
});

test('test email: sends one to the owner, names missing settings, and explains a refusal', async () => {
  const kv = fakeKV();
  const { env, sent } = fakeEnv(kv);
  assert.deepEqual(await sendTestMail(env), { to: OWNER });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, OWNER);
  assert.equal(sent[0].from, 'videos@example.com');

  await assert.rejects(sendTestMail({ ...env, EMAIL_TOKEN: '', CF_ACCOUNT_ID: '' }), (e) => e.status === 503 && /CF_ACCOUNT_ID, EMAIL_TOKEN/.test(e.message));

  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, errors: [{ message: 'recipient_plan_restricted' }] }), { status: 403 });
  await assert.rejects(sendTestMail(env), (e) => e.status === 502 && /recipient_plan_restricted.*example\.com is onboarded/.test(e.message));
});

test('queue: a script saved as final, and different from Claude\'s, is offered to learn from', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'learn111', { day: '2026-12-20', scriptEdit: 'Your bill went up.', scriptFinal: true });
  await seed(kv, 'work:learn111', { script: { text: 'Fares rose 40%.', visuals: [] }, raw: 'none', drafts: [] });
  await seedVideo(kv, 'learn222', { day: '2026-12-21', scriptEdit: 'Not final yet.' });
  await seed(kv, 'work:learn222', { script: { text: 'Claude.', visuals: [] }, raw: 'none', drafts: [] });
  await seedVideo(kv, 'learn333', { day: '2026-12-22', scriptEdit: 'Same. ', scriptFinal: true });
  await seed(kv, 'work:learn333', { script: { text: 'Same.', visuals: [] }, raw: 'none', drafts: [] });
  const body = await (await call(env, 'queue', { method: 'GET', now: NOW })).json();
  assert.deepEqual(body.learn.map((l) => l.id), ['learn111']);
  assert.equal(body.learn[0].original, 'Fares rose 40%.');
  assert.equal(body.learn[0].edited, 'Your bill went up.');
});

test('queue: once a newer cut exists, the old note is not a fix or an edit, but stays in feedback', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  // The 16 Dec case: Not yet on v1, then v2 arrived. Nothing to edit; the note is still learned from.
  await seedVideo(kv, 'fb111111', { day: '2026-12-16', notYet: [{ v: 1, note: 'Graphics feel cheap', at: 7 }] });
  await seed(kv, 'work:fb111111', { script: READY, raw: 'in', drafts: [{ v: 1, driveId: 'driveFileOne01', at: 1 }, { v: 2, driveId: 'driveFileTwo02', at: 9 }] });
  // A second video: two notes over two cuts; the newest note is on the newest cut, so it is a fix.
  await seedVideo(kv, 'fb222222', { day: '2026-12-17', notYet: [{ v: 1, note: 'Too fast', at: 3 }, { v: 2, note: 'Still too fast', at: 11 }] });
  await seed(kv, 'work:fb222222', { script: READY, raw: 'in', drafts: [{ v: 1, driveId: 'driveFileOne01', at: 1 }, { v: 2, driveId: 'driveFileTwo02', at: 9 }] });
  const body = await (await call(env, 'queue', { method: 'GET', now: NOW })).json();
  assert.deepEqual(body.toEdit, []);
  assert.deepEqual(body.fixes.map((f) => [f.id, f.v, f.note]), [['fb222222', 2, 'Still too fast']]);
  assert.deepEqual(body.feedback.map((f) => [f.id, f.v, f.note]), [
    ['fb222222', 1, 'Too fast'], ['fb111111', 1, 'Graphics feel cheap'], ['fb222222', 2, 'Still too fast'],
  ]);
});

test('queue: a long note reaches the laptop whole (up to the 2000 characters the admin allows)', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  const long = 'x'.repeat(1990);
  await seedVideo(kv, 'long1111', { day: '2026-12-18', notYet: [{ v: 1, note: long, at: 2 }] });
  await seed(kv, 'work:long1111', { script: READY, raw: 'in', drafts: [{ v: 1, driveId: 'driveFileOne01', at: 1 }] });
  const body = await (await call(env, 'queue', { method: 'GET', now: NOW })).json();
  assert.equal(body.fixes[0].note.length, 1990);
  assert.equal(body.feedback[0].note.length, 1990);
});

test('queue: notes over the admin limit are cut to it; blank notes are ignored', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'huge1111', { day: '2026-12-18', notYet: [{ v: 1, note: 'x'.repeat(2500), at: 2 }] });
  await seed(kv, 'work:huge1111', { script: READY, raw: 'in', drafts: [{ v: 1, driveId: 'driveFileOne01', at: 1 }] });
  await seedVideo(kv, 'blank111', { day: '2026-12-19', notYet: [{ v: 1, note: '   ', at: 2 }, { v: '1', note: 'bad v', at: 3 }] });
  await seed(kv, 'work:blank111', { script: READY, raw: 'in', drafts: [{ v: 1, driveId: 'driveFileOne01', at: 1 }] });
  const body = await (await call(env, 'queue', { method: 'GET', now: NOW })).json();
  assert.deepEqual(body.fixes.map((f) => [f.id, f.note.length]), [['huge1111', 2000]]);
  assert.deepEqual(body.feedback.map((f) => [f.id, f.note.length]), [['huge1111', 2000]]);
  assert.deepEqual(body.toEdit, [], 'a cut with only a blank note is waiting for approval, not for an edit');
});

test('queue: two notes on the same cut both reach the re-cut, oldest first', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'twice111', { day: '2026-12-20', notYet: [{ v: 1, note: 'Second thought', at: 9 }, { v: 1, note: 'First thought', at: 4 }] });
  await seed(kv, 'work:twice111', { script: READY, raw: 'in', drafts: [{ v: 1, driveId: 'driveFileOne01', at: 1 }] });
  const body = await (await call(env, 'queue', { method: 'GET', now: NOW })).json();
  assert.equal(body.fixes[0].note, 'First thought / Second thought');
  assert.deepEqual(body.feedback.map((f) => f.note), ['First thought', 'Second thought']);
});

/* ─── Carousels (same calendar; the laptop makes slides, not a script or a cut) ─── */
const did = (n) => `driveSlide${String(n).padStart(4, '0')}`;
const dids = (n, from = 1) => Array.from({ length: n }, (_, i) => did(from + i));

test('queue: a carousel goes to toCarousel only, never toScript or toEdit, with his angle and kind', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'car11111', { kind: 'carousel', brief: 'links + my angle', noteSlug: '' });
  await seedVideo(kv, 'vid22222', { day: '2026-12-21' });
  const q = await (await call(env, 'queue', { method: 'GET' })).json();
  assert.deepEqual(q.toScript.map((x) => x.id), ['vid22222']);
  assert.equal(q.toScript[0].kind, undefined, 'video items keep their old shape');
  assert.deepEqual(q.toEdit, []);
  assert.equal(q.toCarousel.length, 1);
  assert.equal(q.toCarousel[0].kind, 'carousel');
  assert.equal(q.toCarousel[0].brief, 'links + my angle');
  assert.equal(q.toCarousel[0].ownIdea, true);
  assert.deepEqual(q.carouselFixes, []);
});

test('carousel: v must follow, slides 7-15, Instagram cut above 10, PDF id; clears a problem note', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'car11111', { kind: 'carousel' });
  await seed(kv, 'work:car11111', { drafts: [], problem: { text: 'link blocked', final: false, at: 1 } });
  const send = (body) => call(env, 'carousel', { method: 'POST', body: { id: 'car11111', ...body } });
  assert.equal((await send({ v: 2, slides: dids(8), pdf: did(99) })).status, 409);
  assert.equal((await send({ v: 1, slides: dids(6), pdf: did(99) })).status, 400);
  assert.equal((await send({ v: 1, slides: dids(11), pdf: did(99) })).status, 400, 'needs a cut');
  assert.equal((await send({ v: 1, slides: dids(8), pdf: 'no' })).status, 400);
  const r = await send({ v: 1, slides: dids(11), ig: dids(10), pdf: did(99), caption: 'Swipe' });
  assert.equal(r.status, 200);
  const work = JSON.parse(kv.m.get('work:car11111'));
  assert.equal(work.problem, undefined, 'a new version clears the note');
  assert.deepEqual(work.drafts[0], { v: 1, driveId: did(99), slides: dids(11), ig: dids(10), igSlides: null, yt: null, x: null, caption: 'Swipe', at: NOW });
  const q = await (await call(env, 'queue', { method: 'GET' })).json();
  assert.deepEqual(q.toCarousel, [], 'made, so nothing to do until a note');
});

test('carousel and draft routes refuse the wrong kind', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'car11111', { kind: 'carousel' });
  await seedVideo(kv, 'vid22222');
  assert.equal((await call(env, 'draft', { method: 'POST', body: { id: 'car11111', v: 1, driveId: did(1) } })).status, 409);
  assert.equal((await call(env, 'carousel', { method: 'POST', body: { id: 'vid22222', v: 1, slides: dids(8), pdf: did(99) } })).status, 409);
});

test('queue: a Not yet note on a carousel is a carousel fix and a lesson tagged carousel', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'car11111', { kind: 'carousel', notYet: [{ v: 1, note: 'Fewer words on slide 3', at: 5 }] });
  await seed(kv, 'work:car11111', { drafts: [{ v: 1, driveId: did(99), slides: dids(8), ig: null, at: 1 }] });
  const q = await (await call(env, 'queue', { method: 'GET' })).json();
  assert.equal(q.carouselFixes.length, 1);
  assert.equal(q.carouselFixes[0].note, 'Fewer words on slide 3');
  assert.deepEqual(q.fixes, []);
  assert.equal(q.feedback[0].kind, 'carousel');
});

test('problem: stored, shown as stuck when final, retried after a newer note, and emailed once', async () => {
  const kv = fakeKV();
  const { env, sent } = fakeEnv(kv);
  await seedVideo(kv, 'car11111', { kind: 'carousel' });
  assert.equal((await call(env, 'problem', { method: 'POST', body: { id: 'car11111', text: '' } })).status, 400);
  assert.equal((await call(env, 'problem', { method: 'POST', body: { id: 'car11111', text: 'Could not open the link', final: true } })).status, 200);
  const work = JSON.parse(kv.m.get('work:car11111'));
  assert.equal(work.problem.text, 'Could not open the link');
  assert.equal(work.problem.final, true);
  let q = await (await call(env, 'queue', { method: 'GET' })).json();
  assert.deepEqual(q.toCarousel, [], 'gave up: not retried by itself');
  const first = await runNudges(env, NOW);
  assert.ok(first.sent.includes(`stuck:car11111:${NOW}`));
  assert.equal((await runNudges(env, NOW + 1)).sent.filter((k) => k.startsWith('stuck:')).length, 0, 'once');
  // A Not yet note after the give-up starts it again, carrying the note.
  await seedVideo(kv, 'car11111', { kind: 'carousel', notYet: [{ v: 0, note: 'Use this link instead', at: NOW + 10 }] });
  q = await (await call(env, 'queue', { method: 'GET' })).json();
  assert.equal(q.toCarousel.length, 1);
  assert.equal(q.toCarousel[0].note, 'Use this link instead');
  assert.deepEqual(q.feedback, [], 'a restart note is not feedback on a version');
  assert.ok(sent.length >= 1);
});

test('nudges: a carousel sends "ready" and never the script/shoot email', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'car11111', { kind: 'carousel' });
  await seed(kv, 'work:car11111', { script: READY, drafts: [{ v: 1, driveId: did(99), slides: dids(8), at: 1 }] });
  const r = await runNudges(env, NOW);
  assert.deepEqual(r.sent, ['draft:car11111:1']);
});

test('queue: a video the laptop gave up on is paused until a newer note, which rides along', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'vid33333', { day: '2026-12-22' });
  await seed(kv, 'work:vid33333', { script: READY, raw: 'in', drafts: [], problem: { text: 'Footage would not open', final: true, at: 100 } });
  let q = await (await call(env, 'queue', { method: 'GET' })).json();
  assert.deepEqual(q.toEdit, []);
  await seedVideo(kv, 'vid33333', { day: '2026-12-22', notYet: [{ v: 0, note: 'Try the second clip', at: 200 }] });
  q = await (await call(env, 'queue', { method: 'GET' })).json();
  assert.equal(q.toEdit.length, 1);
  assert.equal(q.toEdit[0].note, 'Try the second clip');
});

/* ─── Script notes (Scripts page): Claude rewrites the script with his note ─── */
test('queue: a script note is a script fix with his text and every unanswered note, and holds the edit', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'sfix1111', {
    day: '2026-12-20',
    scriptAsks: [{ note: 'Open on the number.', at: NOW - 2000, base: 'My hook.' }, { note: 'Shorter.', at: NOW - 1000, base: 'My hook.' }],
  });
  await seed(kv, 'work:sfix1111', { script: { text: 'Claude hook.', visuals: [] }, raw: 'in', drafts: [] });
  const body = await (await call(env, 'queue', { method: 'GET', now: NOW })).json();
  assert.equal(body.scriptFixes.length, 1);
  const f = body.scriptFixes[0];
  assert.equal(f.note, 'Open on the number. / Shorter.');
  assert.equal(f.script, 'My hook.');
  assert.equal(f.original, 'Claude hook.');
  assert.equal(f.askAt, NOW - 1000);
  assert.deepEqual(body.toEdit, [], 'footage waits for the new script');
  assert.deepEqual(body.toScript, []);
  assert.deepEqual(body.scriptFeedback.map((n) => n.note), ['Open on the number.', 'Shorter.']);
});

test('script: askAt marks the notes answered; a later script without it keeps the mark; then the edit goes on', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'sfix2222', { day: '2026-12-20', scriptAsks: [{ note: 'Shorter.', at: NOW - 1000, base: 'Old.' }] });
  await seed(kv, 'work:sfix2222', { script: { text: 'Old.', visuals: [] }, raw: 'in', drafts: [], problem: { text: 'gave up', final: true, at: NOW - 5000 } });
  let body = await (await call(env, 'queue', { method: 'GET', now: NOW })).json();
  assert.equal(body.scriptFixes.length, 1, 'a note after it gave up starts it again');
  const put = await call(env, 'script', { method: 'PUT', body: { id: 'sfix2222', askAt: NOW - 1000, script: { text: 'New and shorter.', visuals: [] } } });
  assert.equal(put.status, 200);
  const work = JSON.parse(kv.m.get('work:sfix2222'));
  assert.equal(work.script.askAt, NOW - 1000);
  assert.equal(work.problem, undefined);
  body = await (await call(env, 'queue', { method: 'GET', now: NOW })).json();
  assert.deepEqual(body.scriptFixes, []);
  assert.deepEqual(body.toEdit.map((e) => [e.id, e.script]), [['sfix2222', 'New and shorter.']]);
  assert.equal(body.scriptFeedback.length, 1, 'the lesson stays offered; the laptop keeps count');
  await call(env, 'script', { method: 'PUT', body: { id: 'sfix2222', script: { text: 'Again.', visuals: [] } } });
  assert.equal(JSON.parse(kv.m.get('work:sfix2222')).script.askAt, NOW - 1000);
});

test('nudges: a rewritten script sends one "Script rewritten" email', async () => {
  const kv = fakeKV();
  const { env, sent } = fakeEnv(kv);
  await seedVideo(kv, 'sfix3333', { day: '2026-12-20', scriptAsks: [{ note: 'Shorter.', at: NOW - 1000, base: 'Old.' }] });
  await seed(kv, 'work:sfix3333', { script: { text: 'New.', visuals: [], askAt: NOW - 1000 }, raw: 'none', drafts: [] });
  await runNudges(env, NOW);
  await runNudges(env, NOW + 1000);
  assert.equal(sent.filter((m) => /Script rewritten/.test(m.subject)).length, 1);
});

test('draft: Claude\'s caption (one line) and X post (line breaks kept) are stored with the cut; none sent, none stored', async () => {
  const kv = fakeKV();
  const { env } = fakeEnv(kv);
  await seedVideo(kv, 'capt1111');
  const post = (body) => call(env, 'draft', { method: 'POST', body: { id: 'capt1111', ...body } });
  let r = await post({ v: 1, driveId: 'driveFileOne01', caption: ' India opened\nnuclear power. ', xPost: ' 100 GW by 2047.\n\n8.8 GW today. ' });
  assert.deepEqual(await r.json(), { ok: true });
  r = await post({ v: 2, driveId: 'driveFileTwo01' });
  assert.deepEqual(await r.json(), { ok: true });
  const [d1, d2] = JSON.parse(kv.m.get('work:capt1111')).drafts;
  assert.equal(d1.caption, 'India opened nuclear power.');
  assert.equal(d1.xPost, '100 GW by 2047.\n\n8.8 GW today.');
  assert.ok(!('caption' in d2) && !('xPost' in d2), 'an older laptop sends none, and none are made up');
});
