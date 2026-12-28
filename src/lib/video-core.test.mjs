// node --test: the video calendar's shared rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  slotAt, ist, toNewSlot, DEFAULT_TIME, OLD_TIME, captionProblems, cleanCaptions, nextStep, dueWork, parseRange, signFile, checkFileSig,
  sameSecret, summary, allDone, anyGoneOut, readRecord, findNotes, PREP_MS, STUCK_MS, LATE_MS, LIMITS, IG_TRIAL,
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
  assert.deepEqual(captionProblems({ ...ok, x: 'a'.repeat(300) }, ['X']), [], 'X takes long posts (X Premium)');
  assert.match(captionProblems({ ...ok, x: 'a'.repeat(25001) }, ['X'])[0], /over 25000/);
  assert.match(captionProblems({ ...ok, youtubeTitle: 'a <b>' }, ['YouTube'])[0], /< or >/);
  assert.match(captionProblems({ ...ok, instagram: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ') }, ['Instagram'])[0], /30 hashtags/);
  // Over-long text is kept, not cut, so nothing typed is lost.
  assert.equal(cleanCaptions({ youtubeTitle: 'a'.repeat(150) }).youtubeTitle.length, 150);
  assert.ok(LIMITS.youtubeTitle < 150);
});

test('records read safely and sum up for the calendar', () => {
  assert.deepEqual(readRecord('not json').posts, {});
  const rec = { ...readRecord(null), file: { key: 'k' }, at: 5, posts: { YouTube: { state: 'posted' }, X: { state: 'staged' } } };
  assert.deepEqual(summary(rec), { file: true, at: 5, time: '11:00', posts: { YouTube: 'posted', X: 'staged' } }); // every day at 11 am (his call, 24 Dec 2026)
  assert.equal(allDone(rec), false);
  assert.equal(anyGoneOut(rec), true);
  assert.equal(allDone({ ...rec, posts: { YouTube: { state: 'posted' } } }), true);
});

test('the job: YouTube uploads at once, the others PREP_MS (16 h) before', () => {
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

test('file types: only MP4 and MOV, by the type Drive gives or else the name', async () => {
  const { typeOf } = await import('./video-core.mjs');
  assert.equal(typeOf('a.MOV', ''), 'video/quicktime');
  assert.equal(typeOf('a.mov', 'video/mp4'), 'video/mp4');
  assert.equal(typeOf('a.webm', ''), 'video/mp4');
});

test('find any note: every word, title or address, newest first, at most the limit', () => {
  const notes = [
    { slug: 'india-assembler', title: 'Can India be an assembler of better things?', date: '2026-12-10T09:00:00+05:30' },
    { slug: 'old-assembly-lines', title: 'Assembly lines in India, 2019', date: '2019-03-01T09:00:00+05:30' },
    { slug: 'mfi-recovery', title: 'MFI sector recovery', date: '2026-12-12T09:00:00+05:30' },
    { slug: 'no-title' },
  ];
  assert.deepEqual(findNotes(notes, 'india assem').map((n) => n.slug), ['india-assembler', 'old-assembly-lines']);
  assert.deepEqual(findNotes(notes, 'MFI').map((n) => n.slug), ['mfi-recovery']);
  assert.deepEqual(findNotes(notes, 'recovery').map((n) => n.slug), ['mfi-recovery']); // address words count too
  assert.deepEqual(findNotes(notes, '   '), []);
  assert.deepEqual(findNotes(notes, 'india', 1).map((n) => n.slug), ['india-assembler']);
  assert.deepEqual(findNotes(null, 'india'), []);
  assert.deepEqual(findNotes(notes, 'zebra'), []);
});

test('the job runs a video\'s trial Reel after its normal one, and a carousel never has one', () => {
  const at = slotAt('2026-12-21', '18:00');
  const waiting = { state: 'waiting' };
  const records = {
    vid: { at, posts: { YouTube: { state: 'posted' }, [IG_TRIAL]: waiting, Instagram: waiting, LinkedIn: waiting, X: waiting } },
    car: { at, kind: 'carousel', posts: { Instagram: waiting, LinkedIn: waiting, X: waiting } },
  };
  const work = dueWork({ vid: 1, car: 1 }, records, at - 60e3);
  const vid = work.filter((w) => w.id === 'vid').map((w) => w.platform);
  assert.deepEqual(vid, ['Instagram', 'LinkedIn', 'X', IG_TRIAL], 'the trial goes last, after the normal Reel');
  assert.ok(!work.some((w) => w.id === 'car' && w.platform === IG_TRIAL));
  assert.equal(IG_TRIAL, 'Instagram trial');
});


test('a post approved for 6 pm moves to 11 am only while nothing has gone out and 11 am is still ahead', () => {
  const day = '2026-12-28';
  const rec = { ...readRecord(null), day, approved: { v: 1 }, at: slotAt(day, OLD_TIME), time: OLD_TIME, posts: { YouTube: { state: 'waiting' }, X: { state: 'staged' } } };
  const early = Date.parse('2026-12-27T20:00:00+05:30');
  assert.equal(DEFAULT_TIME, '11:00');
  const moved = toNewSlot(rec, early);
  assert.equal(moved.at, slotAt(day, '11:00'));
  assert.equal(moved.time, '11:00');
  assert.deepEqual(moved.posts, rec.posts, 'no post is touched');
  assert.equal(toNewSlot(rec, Date.parse('2026-12-28T10:50:00+05:30')), null, 'under 15 minutes to 11 am: stays at 6 pm');
  assert.equal(toNewSlot(rec, Date.parse('2026-12-28T13:00:00+05:30')), null, 'past 11 am: stays at 6 pm, never sent at once');
  assert.equal(toNewSlot({ ...rec, posts: { ...rec.posts, LinkedIn: { state: 'posted' } } }, early), null, 'something is out');
  assert.equal(toNewSlot({ ...rec, posts: { LinkedIn: { state: 'working' } } }, early), null, 'something is mid-step');
  assert.equal(toNewSlot({ ...rec, at: slotAt(day, '11:00') }, early), null, 'already at 11 am');
  assert.equal(toNewSlot({ ...rec, at: 0 }, early), null, 'not scheduled');
  assert.equal(readRecord(JSON.stringify(rec)).time, '18:00', 'a 6 pm post still says 6 pm');
  assert.equal(readRecord(JSON.stringify({ ...rec, at: 0 })).time, '11:00', 'an unscheduled day shows the 11 am slot');
});
