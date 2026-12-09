// node --test: the LinkedIn export parsers (the importer itself only runs by hand).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, csvDate, splitPost } from './import-linkedin.mjs';

test('parseCsv keeps quoted commas, doubled quotes and line breaks inside a field', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, ""y""\nz",2\n'), [['a', 'b'], ['x, "y"\nz', '2']]);
});

test('csvDate reads the export time as UTC and gives India time, or null', () => {
  assert.equal(csvDate('2024-03-01 10:22:11'), '2024-03-01T15:52:11+05:30');
  assert.equal(csvDate('not a date'), null);
});

test('splitPost: first line is the heading; a long first line splits at its first sentence', () => {
  assert.deepEqual(splitPost('Short heading.\nThe rest.'), { title: 'Short heading', body: 'The rest.' });
  const long = `This first sentence is the heading here. ${'and then it keeps going '.repeat(8)}`;
  const { title, body } = splitPost(long);
  assert.equal(title, 'This first sentence is the heading here');
  assert.match(body, /^and then it keeps going/);
  const runOn = 'word '.repeat(60).trim();
  const r = splitPost(runOn);
  assert.ok(r.title.length <= 120, 'clipped heading');
  assert.equal(r.body, runOn, 'full text kept in the body');
});
