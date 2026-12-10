// node --test: the LinkedIn export parsers (the importer itself only runs by hand).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, csvDate, splitPost, cleanText, trailingTags, postId, topicsFor, copyOf, plainKey, keepLineBreaks } from './import-linkedin.mjs';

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

test('cleanText undoes the full archive\'s quoted lines and turns LinkedIn bold letters into **bold**', () => {
  assert.equal(cleanText('Why?"\n""\n"If it rallies;"\n"If it falls.'), 'Why?\n\nIf it rallies;\nIf it falls.');
  assert.equal(cleanText('So:"\n"𝗟𝗶𝘀𝘁 𝗼𝗳 𝗕𝗼𝗼𝗸𝘀: (in order)'), 'So:\n**List of Books**: (in order)');
  assert.equal(cleanText('He said "go"\nNext'), 'He said "go"\nNext', 'a real quote stays');
});

test('trailingTags drops closing hashtag lines and keeps them as hints', () => {
  assert.deepEqual(trailingTags('Body #inline\n\n#investing #stockmarket\n#sip'), { text: 'Body #inline', tags: ['sip', 'investing', 'stockmarket'] });
});

test('postId matches a post in any of its address forms', () => {
  assert.equal(postId('https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A7536423777140903936'), '7536423777140903936');
  assert.equal(postId('https://www.linkedin.com/feed/update/urn:li:share:7536423777140903936/'), '7536423777140903936');
  assert.equal(postId('https://www.linkedin.com/pulse/some-article'), null);
});

test('topicsFor: up to three by what the post is about; heading and hashtags weigh more', () => {
  assert.deepEqual(topicsFor({ title: 'Repo rate hiked 50 bps', body: 'Inflation is sticky, so the MPC moved again. Markets fell.' }), ['Economy']);
  assert.deepEqual(topicsFor({ title: 'Bitcoin and gold', body: 'Bitcoin is digital gold.', tags: ['btc'] }), ['Crypto']);
  assert.ok(topicsFor({ title: 'Why I love SIPs', body: 'Mutual fund SIPs win either way.' }).includes('Money'));
  assert.ok(!topicsFor({ title: 'Branding power', body: 'Pricing power and purchasing power.' }).includes('Energy'), 'any "power" is not Energy');
  assert.deepEqual(topicsFor({ title: 'Hello', body: 'Thanks all.' }), ['Life'], 'nothing found: Life');
  assert.ok(topicsFor({ title: 'x', body: 'markets '.repeat(9) + 'banks '.repeat(9) + 'sebi '.repeat(9) + 'solar '.repeat(9) }).length <= 3);
});

test('copyOf finds a post that repeats a note already here, by heading or opening', () => {
  const notes = [{ file: 'a.md', title: plainKey('Paytm 2024 AGM was something'), start: plainKey('So, you ever wonder what is going on with Paytm these days? They have been in the headlines for a while.') }];
  assert.equal(copyOf({ title: 'Paytm 2024 AGM was something', text: 'x' }, notes).file, 'a.md');
  assert.equal(copyOf({ title: 'Other', text: 'So, you ever wonder what is going on with Paytm these days? They have been in the headlines' }, notes).file, 'a.md');
  assert.equal(copyOf({ title: 'Something new entirely here', text: 'Fresh words that are nowhere else on the site at all, honestly, none.' }, notes), null);
});

test('keepLineBreaks keeps LinkedIn single line breaks, but not before list items or blank lines', () => {
  assert.equal(keepLineBreaks('If it rallies;\nIf it falls.\n\nEither way.\n- one\n- two'), 'If it rallies;  \nIf it falls.\n\nEither way.\n- one\n- two');
});
