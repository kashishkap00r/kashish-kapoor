// node --test: the video calendar's shared rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  slotAt, ist, captionProblems, cleanCaptions, defaultCaptions, nextStep, dueWork, parseRange, signFile, checkFileSig,
  sameSecret, summary, allDone, anyGoneOut, readRecord, stepOf, PREP_MS, STUCK_MS, LATE_MS, LIMITS,
} from './video-core.mjs';

test('slot times are India time', () => {
  assert.equal(new Date(slotAt('2026-12-15', '19:00')).toISOString(), '2026-12-15T13:30:00.000Z');
  assert.equal(ist(slotAt('2026-12-15', '07:05')), '2026-12-15 07:05');
  assert.equal(slotAt('2026-12-15', '25:00'), 0);
  assert.equal(slotAt('15-12-2026', '19:00'), 0);
});

test('captions: problems are plain sentences, per place', () => {
  const ok = cleanCaptions({ youtubeTitle: 'Why Foxconn builds AI servers', youtube: 'Desc', instagram: 'IG', linkedin: 'LI', x: 'X post' });
  assert.deepEqual(captionProblems(ok, ['YouTube', 'Instagram', 'LinkedIn', 'X']), []);
  assert.deepEqual(captionProblems({ ...ok, youtubeTitle: '' }, ['YouTube']), ['YouTube needs a title.']);
  assert.deepEqual(captionProblems({ ...ok, linkedin: '' }, ['YouTube']), [], 'only the chosen places count');
  assert.match(captionProblems({ ...ok, x: 'a'.repeat(300) }, ['X'])[0], /over 280/);
  assert.match(captionProblems({ ...ok, youtubeTitle: 'a <b>' }, ['YouTube'])[0], /< or >/);
  assert.match(captionProblems({ ...ok, instagram: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ') }, ['Instagram'])[0], /30 hashtags/);
  // Over-long text is kept, not cut, so nothing typed is lost.
  assert.equal(cleanCaptions({ youtubeTitle: 'a'.repeat(150) }).youtubeTitle.length, 150);
  assert.ok(LIMITS.youtubeTitle < 150);
  const d = defaultCaptions({ title: 'T', line: 'The line' });
  assert.equal(d.youtubeTitle, 'T');
  assert.equal(d.linkedin, 'The line');
});

test('records read safely and sum up for the calendar', () => {
  assert.deepEqual(readRecord('not json').posts, {});
  const rec = { ...readRecord(null), file: { key: 'k' }, at: 5, posts: { YouTube: { state: 'posted' }, X: { state: 'staged' } } };
  assert.deepEqual(summary(rec), { file: true, at: 5, time: '19:00', posts: { YouTube: 'posted', X: 'staged' } });
  assert.equal(allDone(rec), false);
  assert.equal(anyGoneOut(rec), true);
  assert.equal(allDone({ ...rec, posts: { YouTube: { state: 'posted' } } }), true);
});

test('the job: YouTube uploads at once, the others 90 minutes before', () => {
  const at = Date.parse('2026-12-15T13:30:00Z');
  const early = at - PREP_MS - 60e3;
  assert.equal(nextStep('YouTube', { state: 'waiting' }, at, early), 'start');
  assert.equal(nextStep('LinkedIn', { state: 'waiting' }, at, early), null);
  assert.equal(nextStep('LinkedIn', { state: 'waiting' }, at, at - PREP_MS + 1), 'start');
  // Staged: wait for processing, then post at the slot, not before.
  assert.equal(nextStep('X', { state: 'staged', stage: { checked: 0 } }, at, at - 3600e3), 'check');
  assert.equal(nextStep('X', { state: 'staged', stage: { ready: true, checked: 0 } }, at, at - 60e3), null);
  assert.equal(nextStep('X', { state: 'staged', stage: { ready: true, checked: at - 60e3 } }, at, at + 1), 'check');
  // YouTube staged: only checked after its publish time.
  assert.equal(nextStep('YouTube', { state: 'staged', stage: {} }, at, at - 1), null);
  assert.equal(nextStep('YouTube', { state: 'staged', stage: {} }, at, at + 1), 'check');
  // Throttled between checks.
  assert.equal(nextStep('X', { state: 'staged', stage: { checked: at - 10e3 } }, at, at - 5e3), null);
  assert.equal(nextStep('LinkedIn', { state: 'waiting', checked: at - 10e3 }, at, at - 5e3), null);
});

test('the job: a cut-off step fails instead of posting twice; too late stops it', () => {
  const at = Date.parse('2026-12-15T13:30:00Z');
  assert.equal(nextStep('X', { state: 'working', since: at - 60e3 }, at, at), null);
  assert.equal(nextStep('X', { state: 'working', since: at - STUCK_MS - 1 }, at, at), 'stuck');
  assert.equal(nextStep('X', { state: 'waiting' }, at, at + LATE_MS + 1), 'late');
  assert.equal(nextStep('X', { state: 'waiting', retry: at + LATE_MS }, at, at + LATE_MS + 1), 'start', 'Retry sends it now');
  assert.equal(nextStep('X', { state: 'posted' }, at, at), null);
  assert.equal(nextStep('X', { state: 'failed' }, at, at), null);
});

test('the job does the soonest slot first', () => {
  const a = Date.parse('2026-12-15T13:30:00Z');
  const b = a + 86400e3;
  const records = { b1: { at: b, posts: { YouTube: { state: 'waiting' } } }, a1: { at: a, posts: { X: { state: 'waiting' }, YouTube: { state: 'waiting' } } }, n: { at: 0, posts: {} } };
  const work = dueWork({ b1: 1, a1: 1, n: 1 }, records, a - 60e3);
  assert.deepEqual(work.map((w) => `${w.id}:${w.platform}`), ['a1:YouTube', 'a1:X', 'b1:YouTube']);
});

test('ranges', () => {
  assert.equal(parseRange(null, 100), null);
  assert.deepEqual(parseRange('bytes=0-9', 100), { offset: 0, length: 10 });
  assert.deepEqual(parseRange('bytes=90-', 100), { offset: 90, length: 10 });
  assert.deepEqual(parseRange('bytes=-10', 100), { offset: 90, length: 10 });
  assert.deepEqual(parseRange('bytes=50-500', 100), { offset: 50, length: 50 });
  assert.equal(parseRange('bytes=200-', 100), false);
});

test('signed file links: right key, not run out, not changed', async () => {
  const s = 'x'.repeat(32);
  const key = '1AbCdEfGhIjKlMnOpQ_rs-tu';
  const exp = Date.now() + 60e3;
  const sig = await signFile(s, key, exp);
  assert.equal(await checkFileSig(s, key, String(exp), sig), true);
  assert.equal(await checkFileSig(s, '1AbCdEfGhIjKlMnOpQ_rs-tZ', String(exp), sig), false);
  assert.equal(await checkFileSig(s, key, String(exp + 1), sig), false);
  assert.equal(await checkFileSig(s, key, String(Date.now() - 1), await signFile(s, key, Date.now() - 1)), false);
  assert.equal(await checkFileSig('', key, String(exp), sig), false);
  assert.equal(await checkFileSig(s, '../secret', String(exp), await signFile(s, '../secret', exp)), false);
  assert.equal(await sameSecret('abc', 'abc'), true);
  assert.equal(await sameSecret('abc', 'abd'), false);
});

test('file names: by note, else by id; newest file per name; only MP4 and MOV', async () => {
  const { fileStems, stemOf, newestByStem, typeOf } = await import('./video-core.mjs');
  assert.deepEqual(fileStems([{ id: 'a1b2', slug: 'one' }, { id: 'c3d4', slug: '' }, { id: 'e5f6', slug: 'two' }, { id: 'g7h8', slug: 'two' }]),
    { a1b2: 'one', c3d4: 'c3d4', e5f6: 'e5f6', g7h8: 'g7h8' });
  assert.equal(stemOf(' Foxconn-AI.MP4 '), 'foxconn-ai');
  assert.equal(stemOf('a.mov'), 'a');
  assert.equal(stemOf('a.mp4.txt'), '');
  assert.equal(stemOf('.mp4'), '');
  const files = [
    { id: '1aaaaaaaaaaa', name: 'x.mp4', modified: 1 },
    { id: '1bbbbbbbbbbb', name: 'X.mov', modified: 3 },
    { id: '1ccccccccccc', name: 'y.mp4', modified: 2 },
    { id: 'bad id', name: 'z.mp4', modified: 9 },
  ];
  const by = newestByStem(files);
  assert.deepEqual(Object.keys(by).sort(), ['x', 'y']);
  assert.equal(by.x.id, '1bbbbbbbbbbb');
  assert.equal(typeOf('a.MOV', ''), 'video/quicktime');
  assert.equal(typeOf('a.mov', 'video/mp4'), 'video/mp4');
});

test('stepOf says where a video stands and what comes next', () => {
  const it = (status, hasScript = false) => ({ status, hasScript });
  assert.deepEqual(stepOf(it('Picked')), { done: 0, next: 'script' });
  assert.deepEqual(stepOf(it('Scripted', true)), { done: 1, next: 'shoot' });
  assert.deepEqual(stepOf(it('Shot', true)), { done: 2, next: 'edit' });
  // The file came and went: back to waiting for it.
  assert.deepEqual(stepOf(it('Edited', true), { file: false }), { done: 2, next: 'edit' });
  assert.deepEqual(stepOf(it('Scripted', true), { file: true }), { done: 3, next: 'schedule' });
  assert.deepEqual(stepOf(it('Scheduled', true), { file: true, at: 5, posts: { YouTube: 'waiting' } }), { done: 4, next: 'scheduled' });
  assert.deepEqual(stepOf(it('Scheduled', true), { file: true, at: 5, posts: { YouTube: 'posted', X: 'failed' } }), { done: 4, next: 'failed' });
  assert.deepEqual(stepOf(it('Posted', true), { file: true, at: 5, posts: { YouTube: 'posted', X: 'posted' } }), { done: 4, next: 'posted' });
});
