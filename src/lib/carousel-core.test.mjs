// node --test: carousel rules in video-core.mjs (same calendar as videos; only the output differs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readRecord, kindOf, readCarouselDraft, shortSlides, approve, PLATFORMS, dayWord, allDone, captionProblems, cleanCaptions, VideoError,
  SLIDES_MIN, SLIDES_MAX, IG_MAX, droppedSlides, readThread, defaultThread, threadFor, threadTexts, threadProblems, threadOpen, xWordsOpen, fitX,
} from './video-core.mjs';

const NOW = Date.parse('2026-12-13T12:00:00+05:30');
const ok = (s) => /^[A-Za-z0-9_-]{10,200}$/.test(s);
const id = (n) => `drive-slide-${String(n).padStart(3, '0')}`;
const ids = (n, from = 1) => Array.from({ length: n }, (_, i) => id(from + i));

test('kind defaults to video and survives a round trip', () => {
  assert.equal(readRecord(null).kind, 'video');
  assert.equal(readRecord({ id: 'a' }).kind, 'video');
  assert.equal(readRecord({ id: 'a', kind: 'nonsense' }).kind, 'video');
  const r = readRecord(JSON.stringify({ id: 'a', kind: 'carousel', brief: 'my angle' }));
  assert.equal(r.kind, 'carousel');
  assert.equal(r.brief, 'my angle');
  assert.equal(kindOf(r), 'carousel');
});

test('a carousel draft has 7 to 15 slides, a PDF, and an Instagram cut only above 10', () => {
  const d = readCarouselDraft({ slides: ids(7), pdf: id(900), caption: ' hi ' }, ok);
  assert.deepEqual(d, { driveId: id(900), slides: ids(7), ig: null, igSlides: null, yt: null, x: null, caption: 'hi' });
  assert.throws(() => readCarouselDraft({ slides: ids(SLIDES_MIN - 1), pdf: id(900) }, ok), VideoError);
  assert.throws(() => readCarouselDraft({ slides: ids(SLIDES_MAX + 1), pdf: id(900) }, ok), VideoError);
  assert.throws(() => readCarouselDraft({ slides: ids(8), pdf: 'bad id!' }, ok), /PDF/);
  assert.throws(() => readCarouselDraft({ slides: [...ids(7), 'x'], pdf: id(900) }, ok), /bad Google Drive id/);
  // 11 slides need a cut of 2-10; 10 slides must not send one.
  assert.throws(() => readCarouselDraft({ slides: ids(11), pdf: id(900) }, ok), /Instagram cut/);
  assert.throws(() => readCarouselDraft({ slides: ids(11), ig: ids(IG_MAX + 1), pdf: id(900) }, ok), /Instagram cut/);
  assert.equal(readCarouselDraft({ slides: ids(11), ig: ids(10), pdf: id(900) }, ok).ig.length, 10);
  assert.throws(() => readCarouselDraft({ slides: ids(10), ig: ids(9), pdf: id(900) }, ok), /only for more than/);
  assert.equal(readCarouselDraft({ slides: ids(10), ig: [], pdf: id(900) }, ok).ig, null);
});

test('a carousel draft may carry 2 to 10 square copies for YouTube', () => {
  assert.deepEqual(readCarouselDraft({ slides: ids(11), ig: ids(10), yt: ids(10, 50), pdf: id(900) }, ok).yt, ids(10, 50));
  assert.equal(readCarouselDraft({ slides: ids(8), yt: [], pdf: id(900) }, ok).yt, null);
  assert.throws(() => readCarouselDraft({ slides: ids(8), yt: ids(11, 50), pdf: id(900) }, ok), /square YouTube copies/);
  assert.throws(() => readCarouselDraft({ slides: ids(8), yt: [id(50)], pdf: id(900) }, ok), /square YouTube copies/);
  assert.throws(() => readCarouselDraft({ slides: ids(8), yt: [id(50), 'bad id!'], pdf: id(900) }, ok), /square YouTube slide/);
});

test('a carousel posts to Instagram, LinkedIn and X only (he posts the squares on YouTube by hand)', () => {
  assert.deepEqual(PLATFORMS.carousel, ['Instagram', 'LinkedIn', 'X']);
  assert.deepEqual(PLATFORMS.video, ['YouTube', 'Instagram', 'LinkedIn', 'X']);
});

test('approving a carousel keeps its slides and Instagram cut', () => {
  const video = readRecord({ id: 'c1', kind: 'carousel', day: '2026-12-15' });
  const work = { drafts: [{ v: 1, driveId: id(900), slides: ids(11), ig: ids(10), at: 1 }] };
  const next = approve(video, work, 1, new Set(), NOW);
  assert.deepEqual(next.approved.slides, ids(11));
  assert.deepEqual(shortSlides(next.approved), ids(10));
  assert.deepEqual(shortSlides({ slides: ids(8), ig: null }), ids(8));
  assert.equal(next.approved.yt, null);
  const sq = approve(video, { drafts: [{ v: 1, driveId: id(900), slides: ids(11), ig: ids(10), yt: ids(10, 50), at: 1 }] }, 1, new Set(), NOW);
  assert.deepEqual(sq.approved.yt, ids(10, 50));
  // A video's approval stays exactly as before (no slide fields).
  const v = approve(readRecord({ id: 'v1', day: '2026-12-15' }), { drafts: [{ v: 1, driveId: id(900) }] }, 1, new Set(), NOW);
  assert.deepEqual(Object.keys(v.approved).sort(), ['at', 'driveId', 'v']);
});

test('a carousel day reads making -> approve -> ready -> posted, and stuck when the laptop gives up', () => {
  const c = readRecord({ id: 'c1', kind: 'carousel', day: '2026-12-15' });
  assert.equal(dayWord(c, {}), 'making');
  assert.equal(dayWord(c, { problem: { text: 'link blocked', final: false } }), 'making');
  assert.equal(dayWord(c, { problem: { text: 'link blocked', final: true } }), 'stuck');
  const work = { drafts: [{ v: 1, driveId: id(900) }] };
  assert.equal(dayWord(c, work), 'approve');
  assert.equal(dayWord({ ...c, notYet: [{ v: 1, note: 'shorter' }] }, work), 'making');
  const posts = { YouTube: { state: 'skipped' }, Instagram: { state: 'posted' }, LinkedIn: { state: 'posted' }, X: { state: 'posted' } };
  assert.equal(dayWord({ ...c, approved: { v: 1 }, posts: { ...posts, X: { state: 'staged' } } }, work), 'ready');
  assert.equal(dayWord({ ...c, approved: { v: 1 }, posts }, work), 'posted', 'skipped YouTube still counts as done');
  assert.ok(allDone({ at: 1, posts }));
  // A video that the laptop gave up on says stuck too; otherwise its words are unchanged.
  assert.equal(dayWord(readRecord({ id: 'v' }), { problem: { final: true } }), 'stuck');
  assert.equal(dayWord(readRecord({ id: 'v' }), {}), 'script');
});

test('a carousel needs no YouTube title; a video does', () => {
  const c = cleanCaptions({ youtubeTitle: '', youtube: 'text', instagram: 'a', linkedin: 'a', x: 'a' });
  assert.deepEqual(captionProblems(c, PLATFORMS.carousel), []);
  assert.ok(captionProblems(c, PLATFORMS.video).includes('YouTube needs a title.'));
});

/* ─── X threads ─── */
const tw = (...ns) => ns.map((n, i) => ({ n, text: `tweet ${i + 1}` }));

test('a thread covers every slide in order, 1 to 20 slides a tweet; anything else is no thread', () => {
  assert.deepEqual(readThread(tw(3, 4, 4), 11), tw(3, 4, 4));
  assert.deepEqual(readThread([{ n: 1, text: '  hi\r\n ' }, ...tw(4, 3, 3)], 11)[0], { n: 1, text: 'hi' });
  assert.equal(readThread(tw(4, 4, 4), 11), null, 'more slides than there are');
  assert.equal(readThread(tw(4, 4, 2), 11), null, 'fewer slides than there are');
  assert.deepEqual(readThread(tw(11), 11), tw(11), 'X takes 20 pictures a post: every slide in one');
  assert.equal(readThread(tw(21), 21), null, 'but not 21');
  assert.equal(readThread(tw(0, 4, 4, 3), 11), null);
  assert.deepEqual(readThread([{ n: '4', text: 'a' }, ...tw(4, 3)], 11)[0], { n: 4, text: 'a' }, 'a number sent as text still counts');
  assert.equal(readThread([{ n: 2.5, text: 'a' }, ...tw(4, 4.5)], 11), null);
  assert.equal(readThread('nope', 11), null);
  assert.equal(readThread([], 11), null);
  assert.deepEqual(defaultThread(11), [{ n: 11, text: '' }]);
  assert.deepEqual(defaultThread(8), [{ n: 8, text: '' }]);
});

test('the laptop\'s thread rides on the draft; a bad one is dropped, never a refusal', () => {
  const base = { slides: ids(11), ig: ids(10), pdf: id(900), caption: 'hi' };
  assert.deepEqual(readCarouselDraft({ ...base, x: tw(4, 4, 3) }, ok).x, tw(4, 4, 3));
  assert.equal(readCarouselDraft({ ...base, x: tw(4, 4, 4) }, ok).x, null);
  assert.equal(readCarouselDraft(base, ok).x, null);
  const work = { drafts: [{ v: 1, driveId: id(900), slides: ids(11), ig: ids(10), x: tw(3, 4, 4), at: 1 }] };
  assert.deepEqual(approve(readRecord({ id: 'c1', kind: 'carousel', day: '2026-12-15' }), work, 1, new Set(), NOW).approved.x, tw(3, 4, 4));
});

test('whose X post: his saved one for this version, else Claude\'s, else the caption; always one post', () => {
  const draft = { v: 2, slides: ids(11), x: tw(11) };
  const mine = { v: 2, thread: [{ n: 11, text: 'mine' }] };
  assert.deepEqual(threadFor(mine, draft), { thread: [{ n: 11, text: 'mine' }], by: 'you' });
  assert.deepEqual(threadFor({ ...mine, v: 1 }, draft), { thread: tw(11), by: 'claude' }, 'his v1 words are not for v2');
  // An older thread (saved or Claude's) goes out as one post with its first tweet's words.
  assert.deepEqual(threadFor({ v: 2, thread: tw(2, 4, 4, 1) }, draft), { thread: [{ n: 11, text: 'tweet 1' }], by: 'you' });
  assert.deepEqual(threadFor(null, { ...draft, x: tw(3, 4, 4) }), { thread: [{ n: 11, text: 'tweet 1' }], by: 'claude' });
  assert.deepEqual(threadFor({ v: 2, thread: tw(4, 4) }, draft).by, 'claude', 'a saved split that no longer fits is ignored');
  assert.deepEqual(threadFor(null, { ...draft, x: null }), { thread: defaultThread(11), by: 'auto' });
  assert.deepEqual(threadFor(null, null).thread, []);
});

test('an empty tweet posts the caption (first) or its number; over 280 is a problem', () => {
  const t = [{ n: 4, text: '' }, { n: 4, text: 'Second' }, { n: 3, text: '' }];
  assert.deepEqual(threadTexts(t, 'Caption'), ['Caption', 'Second', '3/3']);
  assert.deepEqual(threadProblems(t, 'Caption'), []);
  assert.deepEqual(threadProblems([{ n: 4, text: 'x'.repeat(281) }, { n: 4, text: '' }, { n: 3, text: 'y'.repeat(300) }], 'c'), ['Tweet 1 on X is over 280 characters.', 'Tweet 3 on X is over 280 characters.']);
  // X counts a link as 23 characters, whatever its length.
  assert.deepEqual(threadProblems([{ n: 11, text: `${'a'.repeat(250)} https://example.com/${'p'.repeat(80)}` }], 'c'), []);
  assert.equal(fitX('Short.'), 'Short.');
});

test('the thread can change until any of it is sending or out on X', () => {
  assert.equal(threadOpen(undefined), true);
  assert.equal(threadOpen({ state: 'waiting' }), true);
  assert.equal(threadOpen({ state: 'staged', stage: { mediaIds: ['m1'], ready: true } }), true);
  assert.equal(threadOpen({ state: 'failed', error: 'upload broke' }), true);
  assert.equal(threadOpen({ state: 'working' }), false);
  assert.equal(threadOpen({ state: 'posted' }), false);
  assert.equal(threadOpen({ state: 'failed', stage: { posted: ['t1'] } }), false, 'half a thread is out');
  assert.equal(threadOpen({ state: 'skipped' }), false);
  // The words go to LinkedIn too: open only while neither X nor LinkedIn has gone out.
  assert.equal(xWordsOpen({ X: { state: 'staged' }, LinkedIn: { state: 'staged' } }), true);
  assert.equal(xWordsOpen({}), true);
  assert.equal(xWordsOpen({ X: { state: 'staged' }, LinkedIn: { state: 'posted' } }), false);
  assert.equal(xWordsOpen({ X: { state: 'posted' }, LinkedIn: { state: 'staged' } }), false);
});

/* ─── The Instagram cut drawn as its own files ─── */
test('the Instagram cut may be its own drawings: igSlides says which slides they are', () => {
  const keep = [1, 2, 3, 4, 5, 6, 7, 8, 10, 11];
  const own = ids(10, 70); // renumbered copies, not the slides themselves
  const d = readCarouselDraft({ slides: ids(11), ig: own, igSlides: keep, pdf: id(900), caption: 'hi' }, ok);
  assert.deepEqual(d.igSlides, keep);
  assert.deepEqual(droppedSlides({ slides: d.slides, ig: d.ig, igSlides: d.igSlides }), [9]);
  // Bad lists are left out (never a refusal): wrong length, out of order, past the end, repeats.
  for (const bad of [keep.slice(1), [2, 1, 3, 4, 5, 6, 7, 8, 10, 11], [1, 2, 3, 4, 5, 6, 7, 8, 10, 12], [1, 1, 3, 4, 5, 6, 7, 8, 10, 11], 'x']) {
    assert.equal(readCarouselDraft({ slides: ids(11), ig: own, igSlides: bad, pdf: id(900), caption: 'hi' }, ok).igSlides, null);
  }
  // An older draft (the cut reuses the slides): dropped is worked out from the ids, as before.
  assert.deepEqual(droppedSlides({ slides: ids(11), ig: ids(11).filter((_, i) => i !== 8) }), [9]);
  assert.deepEqual(droppedSlides({ slides: ids(8), ig: null }), []);
});
