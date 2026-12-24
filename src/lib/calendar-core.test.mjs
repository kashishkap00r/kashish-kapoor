// node --test: the calendar rules of the content machine (video-core.mjs, bottom section).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TIME, recentIds, slotAt, isDay, addDays, todayIST, canFill, nextFreeDay, latestDraft, scriptReady,
  approve, takeBack, dayWord, VideoError,
} from './video-core.mjs';

// Sun 13 Dec 2026, 12:00 India time.
const NOW = Date.parse('2026-12-13T12:00:00+05:30');
const none = new Set();

test('every day is a slot at 11 am India time', () => {
  assert.equal(DEFAULT_TIME, '11:00');
  assert.equal(new Date(slotAt('2026-12-15')).toISOString(), '2026-12-15T05:30:00.000Z');
  assert.ok(isDay('2026-12-14') && isDay('2026-12-19'), 'a Monday and a Saturday are both days');
  assert.ok(!isDay('2026-02-30') && !isDay('14-12-2026') && !isDay(''));
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(todayIST(Date.parse('2026-12-13T23:30:00+05:30')), '2026-12-13');
});

test('a day takes one video, only while its slot is at least 15 minutes away', () => {
  assert.ok(canFill('2026-12-13', none, Date.parse('2026-12-13T10:40:00+05:30')), 'today before 10:45 am');
  assert.ok(!canFill('2026-12-13', none, Date.parse('2026-12-13T10:50:00+05:30')), 'today at 10:50 am is too late');
  assert.ok(!canFill('2026-12-13', none, NOW), 'today at noon is past the slot');
  assert.ok(!canFill('2026-12-12', none, NOW), 'yesterday');
  assert.ok(!canFill('2026-12-14', new Set(['2026-12-14']), NOW), 'a filled day');
  assert.equal(nextFreeDay('2026-12-14', new Set(['2026-12-14', '2026-12-15']), NOW), '2026-12-16');
  assert.equal(nextFreeDay('2026-12-01', none, Date.parse('2026-12-13T11:30:00+05:30')), '2026-12-14', 'a past day slides to tomorrow after 11 am');
});

test('a script is ready only when every number in it has a source', () => {
  assert.ok(!scriptReady(null) && !scriptReady({ text: '  ' }));
  assert.ok(scriptReady({ text: 'No numbers here, just a take.' }));
  assert.ok(!scriptReady({ text: 'UPI did 18 billion payments.', visuals: [] }), 'a number with no visual');
  assert.ok(!scriptReady({ text: 'UPI did 18 billion payments.', visuals: [{ claim: '18 billion', source: '' }] }), 'a visual with no source');
  assert.ok(scriptReady({ text: 'UPI did 18 billion payments.', visuals: [{ claim: '18 billion', source: 'https://npci.org.in', kind: 'chart' }] }));
});

const video = { id: 'v1aa', day: '2026-12-15', title: 'MDR on UPI', approved: null, notYet: [], posts: {} };
const work = { raw: 'in', drafts: [{ v: 1, driveId: 'drive-file-v1-xxxxx', at: 1 }, { v: 2, driveId: 'drive-file-v2-xxxxx', at: 2 }] };

test('approve stores the exact draft you watched and its 11 am slot', () => {
  const a = approve(video, work, 2, none, NOW);
  assert.deepEqual(a.approved, { v: 2, driveId: 'drive-file-v2-xxxxx', at: NOW });
  assert.equal(a.day, '2026-12-15');
  assert.equal(a.at, slotAt('2026-12-15'));
});

test('approve refuses an older cut, a missing cut and a second approval', () => {
  assert.throws(() => approve(video, work, 1, none, NOW), (e) => e instanceof VideoError && /newer cut \(v2\)/.test(e.message));
  assert.throws(() => approve(video, work, 7, none, NOW), /not there any more/);
  const a = approve(video, work, 2, none, NOW);
  assert.throws(() => approve(a, work, 2, none, NOW), /Already approved/);
});

test('a late approval slides to the next free day at 11 am', () => {
  const late = Date.parse('2026-12-15T17:50:00+05:30');
  const a = approve(video, work, 2, new Set(['2026-12-16']), late);
  assert.equal(a.day, '2026-12-17', 'Tue 15 is too close, Wed 16 is taken');
  assert.equal(a.at, slotAt('2026-12-17'));
});

test('take back works only while nothing has gone out', () => {
  const a = approve(video, work, 2, none, NOW);
  const back = takeBack(a);
  assert.equal(back.approved, null);
  assert.equal(back.at, 0);
  assert.throws(() => takeBack({ ...a, posts: { YouTube: { state: 'posted' } } }), /started going out/);
  assert.throws(() => takeBack(video), /not approved/);
});

test('each day shows one word', () => {
  const sourced = { text: 'A take with 3 points.', visuals: [{ claim: '3', source: 'note' }] };
  assert.equal(dayWord(video, {}), 'script');
  assert.equal(dayWord(video, { script: sourced }), 'shoot');
  assert.equal(dayWord({ ...video, scriptEdit: 'My own words, no numbers.' }, { script: { text: '' } }), 'shoot', 'your edited script counts');
  assert.equal(dayWord(video, { script: sourced, raw: 'in' }), 'editing');
  assert.equal(dayWord(video, work), 'approve');
  assert.equal(dayWord({ ...video, notYet: [{ v: 2, note: 'Trim the start' }] }, work), 'editing', 'after Not yet, until v3 arrives');
  const a = approve(video, work, 2, none, NOW);
  assert.equal(dayWord(a, work), 'ready');
  assert.equal(dayWord({ ...a, posts: { YouTube: { state: 'posted' }, X: { state: 'posted' } } }, work), 'posted');
  assert.equal(dayWord({ ...a, posts: { YouTube: { state: 'posted' }, X: { state: 'failed' } } }, work), 'retry');
  assert.equal(latestDraft({}), null);
});

test('recentIds keeps videos from the last N days and every future one', () => {
  const now = Date.parse('2026-12-14T06:00:00Z'); // 14 Dec IST
  const index = { a: { day: '2026-11-01' }, b: { day: '2026-11-30' }, c: { day: '2026-12-14' }, d: { day: '2027-01-02' } };
  assert.deepEqual(recentIds(index, now, 14).sort(), ['b', 'c', 'd']);
  assert.deepEqual(recentIds(index, now, 0).sort(), ['c', 'd']);
  assert.deepEqual(recentIds({}, now, 14), []);
  assert.deepEqual(recentIds({ old: { at: 5 }, odd: { day: 'soon' }, ok: { day: '2026-12-20' } }, now, 14), ['ok'], 'planner-era leftovers without a day are skipped');
});
