// node --test: the video planner's shared rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays, weekday, weekStart, weekDays, todayIST, shootDayFor, isDay, cleanItem, applyChanges, emptyBoard,
  planWeek, placeOn, unplace, importRows, atLeast, PlannerError, MAX_ITEMS,
} from './planner-core.mjs';

const item = (over = {}) => cleanItem({ id: 'abcd1', title: 'Foxconn makes AI servers now', slug: 'foxconn', status: 'Shortlisted', ...over });

test('days: Monday weeks, India time, shoot on the Saturday before', () => {
  assert.equal(weekday('2026-12-14'), 0, '14 Dec 2026 is a Monday');
  assert.equal(weekStart('2026-12-20'), '2026-12-14');
  assert.equal(weekStart('2026-12-14'), '2026-12-14');
  assert.deepEqual(weekDays('2026-12-17'), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(shootDayFor('2026-12-17'), '2026-12-12');
  assert.equal(todayIST(Date.UTC(2026, 11, 11, 19, 0)), '2026-12-12', '00:30 in India is the next day');
  assert.equal(isDay('2026-02-30'), false);
  assert.equal(isDay('2026-02-28'), true);
});

test('items are cleaned: bad ids, dates and note addresses are refused', () => {
  assert.throws(() => cleanItem({ id: 'x', title: 'a' }), PlannerError);
  assert.throws(() => cleanItem({ id: 'abcd1', title: '  ' }), /title/);
  assert.throws(() => cleanItem({ id: 'abcd1', title: 'a', post: '2026-13-01' }), /date/);
  assert.throws(() => cleanItem({ id: 'abcd1', title: 'a', slug: '../etc' }), /note address/);
  const it = cleanItem({ id: 'abcd1', title: 'A\u0000 title', status: 'Nope', platforms: ['YouTube', 'TikTok', 'YouTube'], order: 'x', notes: 'line 1\r\nline 2' });
  assert.equal(it.title, 'A title');
  assert.equal(it.status, 'Idea');
  assert.deepEqual(it.platforms, ['YouTube']);
  assert.equal(it.order, 0);
  assert.equal(it.notes, 'line 1\nline 2');
});

test('changes: upsert and remove; the client cannot claim a script exists', () => {
  let b = applyChanges(emptyBoard(), { upsert: [item({ hasScript: true })] }, 5);
  assert.equal(b.items.length, 1);
  assert.equal(b.items[0].hasScript, false);
  assert.equal(b.updated, 5);
  b.items[0].hasScript = true; // as the server would set it
  b = applyChanges(b, { upsert: [{ ...b.items[0], status: 'Picked', hasScript: false }] });
  assert.equal(b.items[0].status, 'Picked');
  assert.equal(b.items[0].hasScript, true, 'kept from the stored item');
  b = applyChanges(b, { remove: ['abcd1'] });
  assert.equal(b.items.length, 0);
  const many = Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({ id: `id${String(i).padStart(4, '0')}`, title: `v${i}` }));
  assert.throws(() => applyChanges(emptyBoard(), { upsert: many }), /at most/);
});

test('plan a week: fills Tue/Thu/Sat, Picked first, then the shortlist in order', () => {
  const items = [
    item({ id: 'aaaa1', title: 'S1', order: 1 }),
    item({ id: 'aaaa2', title: 'S2', order: 2 }),
    item({ id: 'aaaa3', title: 'P1', order: 9, status: 'Picked' }),
    item({ id: 'aaaa4', title: 'Idea', order: 0, status: 'Idea' }),
    item({ id: 'aaaa5', title: 'Done', order: 0, status: 'Posted' }),
  ];
  const out = planWeek(items, '2026-12-16');
  assert.deepEqual(out.map((i) => [i.title, i.post, i.shoot, i.status]), [
    ['P1', '2026-12-15', '2026-12-12', 'Picked'],
    ['S1', '2026-12-17', '2026-12-12', 'Picked'],
    ['S2', '2026-12-19', '2026-12-12', 'Picked'],
  ]);
});

test('plan a week: counts what is already there and never double-books a slot', () => {
  const items = [
    item({ id: 'bbbb1', title: 'Thu', post: '2026-12-17', status: 'Scripted' }),
    item({ id: 'bbbb2', title: 'S1', order: 1 }),
    item({ id: 'bbbb3', title: 'S2', order: 2 }),
  ];
  const out = planWeek(items, '2026-12-14');
  assert.deepEqual(out.map((i) => [i.title, i.post]), [['S1', '2026-12-15'], ['S2', '2026-12-19']]);
  assert.deepEqual(planWeek([...items.slice(0, 1), ...out], '2026-12-14'), [], 'a full week stays as it is');
});

test('drag and drop: onto a day picks it; back to the shortlist un-picks it', () => {
  const placed = placeOn(item(), '2026-12-17');
  assert.equal(placed.status, 'Picked');
  assert.equal(placed.shoot, '2026-12-12');
  assert.equal(placeOn({ ...placed, status: 'Shot' }, '2026-12-19').status, 'Shot', 'never moves a status back');
  assert.equal(placeOn({ ...placed, shoot: '2026-12-13' }, '2026-12-19').shoot, '2026-12-13', 'your own shoot day is kept');
  assert.equal(placeOn({ ...placed, shoot: '2026-12-13' }, '2026-12-29').shoot, '2026-12-26', 'moved weeks: new shoot day');
  const back = unplace(placed);
  assert.deepEqual([back.post, back.shoot, back.status], ['', '', 'Shortlisted']);
  assert.equal(unplace({ ...placed, status: 'Scripted' }).status, 'Scripted');
  assert.equal(atLeast('Idea', 'Picked'), 'Picked');
});

test('import: new rows only, in order, with fresh ids', () => {
  const board = { items: [item({ slug: 'foxconn' })] };
  let n = 0;
  const rows = importRows([{ slug: 'foxconn', title: 'dup' }, { slug: 'cheese', title: 'Cheese as collateral', status: 'Shortlisted' }, null, { title: 'Own idea' }], board, () => `new0${++n}`, 10);
  assert.deepEqual(rows.map((r) => [r.id, r.slug, r.title, r.order, r.status]), [
    ['new01', 'cheese', 'Cheese as collateral', 11, 'Shortlisted'],
    ['new02', '', 'Own idea', 13, 'Idea'],
  ]);
  assert.throws(() => importRows({}, board, () => 'x'), /list/);
});
