// node --test: the rules every note must meet (shared by admin, publish and check-site).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  slugify, slugError, fileNameError, ymdIST, notePath, parseNoteFile, urlSlug,
  adminRedirect, deriveKind, validateNote, toMarkdown, parseMarkdown, plainText, firstSentence,
  xText, xLength, xThread, xPartLimit, splitThread, hasLink, THREAD_BREAK, linkedinText, linkedinPictures, pictureOptions, pickPictures, xStatus, withoutLinks, youtubeId, cleanFrontmatter, jsonForScript,
  proseText, teaser, readMinutes, SHORT_NOTE_WORDS, TEASER_WORDS, noteJsonLd,
} from './notes-core.mjs';

const good = (over = {}) => ({ title: 'Quick commerce is a real estate story', date: '2026-12-08T09:41:00+05:30', ...over });

test('slugify makes readable, safe web addresses', () => {
  for (const [input, want] of [
    ['Quick commerce is quietly becoming a real estate business', 'quick-commerce-is-quietly-becoming-a-real-estate-business'],
    ['F&O losses: a product problem?', 'f-and-o-losses-a-product-problem'],
    ['Café crème', 'cafe-creme'],
    ['2026', 'note-2026'],
    ['Topic', 'topic-note'],
    ['one two three four five six seven eight nine ten eleven twelve thirteen', 'one-two-three-four-five-six-seven-eight-nine-ten-eleven-twelve'],
    ['   ', ''],
  ]) assert.equal(slugify(input), want, input);
});

test('slugError refuses addresses that clash with the notes pages', () => {
  assert.equal(slugError('quick-commerce'), null);
  for (const bad of ['', '2', '2026', 'kind', 'topic', 'rss', 'Bad', 'a--b', '-a', 'a_b', 'x'.repeat(81)]) {
    assert.ok(slugError(bad), `expected "${bad}" to be refused`);
  }
});

test('picture names are limited to card and numbered files', () => {
  for (const ok of ['card.webp', 'card.jpg', '1.webp', '12.jpg']) assert.equal(fileNameError(ok), null, ok);
  for (const bad of ['0.webp', '100.webp', 'card.png', '../x.webp', 'a.webp', '1.webp.js']) assert.ok(fileNameError(bad), bad);
});

test('dates and paths use India time', () => {
  assert.equal(ymdIST('2026-12-08T23:30:00Z'), '2026-12-09');
  assert.equal(ymdIST('2026-12-08T09:41:00+05:30'), '2026-12-08');
  assert.equal(ymdIST('nope'), null);
  assert.equal(notePath('2026-12-08T09:41:00+05:30', 'abc'), 'src/content/notes/2026-12-08-abc.md');
  assert.deepEqual(parseNoteFile('src/content/notes/2026-12-08-abc-def.md'), { ymd: '2026-12-08', slug: 'abc-def' });
  assert.equal(parseNoteFile('README.md'), null);
  assert.equal(urlSlug('2026-12-08-abc-def'), 'abc-def');
});

test('kind is derived: quote > image > link > note', () => {
  const img = [{ src: '/notes/media/a/1.webp', w: 1, h: 1, alt: 'x' }];
  assert.equal(deriveKind({}), 'note');
  assert.equal(deriveKind({ link: { url: 'https://a.com' } }), 'link');
  assert.equal(deriveKind({ link: { url: 'https://a.com' }, images: img }), 'image');
  assert.equal(deriveKind({ link: { url: 'https://a.com' }, images: img, quote: { text: 'q' } }), 'quote');
  assert.equal(deriveKind({ quote: { text: '' } }), 'note');
  assert.equal(deriveKind({ images: [{ ...img[0], video: 'https://www.linkedin.com/feed/update/1' }] }), 'video');
});

test('validateNote accepts a full note and names every problem', () => {
  const slug = 'quick-commerce';
  assert.deepEqual(validateNote(good({
    topics: ['Business'],
    link: { url: 'https://www.livemint.com/x', title: 'T', site: 'Mint', image: '/notes/media/quick-commerce/card.webp', w: 640, h: 336 },
    quote: { text: 'Words.', by: 'Someone' },
    images: [{ src: '/notes/media/quick-commerce/1.webp', w: 1600, h: 900, alt: 'A chart' }],
    syndication: { linkedin: 'https://www.linkedin.com/posts/abc', x: 'https://x.com/k/status/1' },
  }), slug), []);

  const cases = [
    [{ title: '' }, /Heading is empty/],
    [{ title: 'x'.repeat(201) }, /longer than 200/],
    [{ date: 'yesterday' }, /Date/],
    [{ topics: ['a', 'b', 'c', 'd', 'e', 'f'] }, /At most 5 topics/],
    [{ link: { url: 'javascript:alert(1)' } }, /Link must start/],
    [{ link: { url: 'https://a.com', image: 'https://evil.com/x.jpg', w: 1, h: 1 } }, /no outside picture links/],
    [{ link: { url: 'https://a.com', image: '/notes/media/other-note/card.webp', w: 1, h: 1 } }, /no outside picture links/],
    [{ images: [{ src: '/notes/media/quick-commerce/1.webp', alt: 'x' }] }, /width and height/],
    [{ images: [{ src: '/notes/media/quick-commerce/1.webp', w: 10, h: 10 }] }, /short description/],
    [{ quote: { text: ' ' } }, /Quote is empty/],
    [{ syndication: { linkedin: 'https://evil.com/p' } }, /linkedin\.com address/],
    [{ syndication: { x: 'https://twitter.com.evil.io/p' } }, /x\.com address/],
    [{ origin: { url: 'ftp://x' } }, /Original post link/],
  ];
  for (const [over, re] of cases) {
    const errs = validateNote(good(over), slug);
    assert.ok(errs.some((e) => re.test(e)), `${JSON.stringify(over)} → ${JSON.stringify(errs)}`);
  }
  assert.ok(validateNote(good(), 'kind').length, 'reserved slug refused');
  assert.ok(validateNote(null, slug).length);
});

test('markdown round-trips through toMarkdown/parseMarkdown', () => {
  const fm = good({ topics: ['Markets', 'Policy'], link: { url: 'https://a.com/?q="x"', title: 'He said: "no"', site: '' }, syndication: {} });
  const body = 'First line.\n\n> a quote\n\n- one\n- two';
  const md = toMarkdown(fm, body);
  assert.match(md, /^---\ntitle: "Quick commerce/);
  assert.doesNotMatch(md, /syndication/, 'empty objects dropped');
  assert.doesNotMatch(md, /"site"/, 'empty strings dropped');
  const back = parseMarkdown(md);
  assert.deepEqual(back.fm, { title: fm.title, date: fm.date, topics: fm.topics, link: { url: fm.link.url, title: fm.link.title } });
  assert.equal(back.body, body);
  assert.deepEqual(parseMarkdown('---\ntitle: Plain words\ncount: 3\n---\nbody').fm, { title: 'Plain words', count: 3 });
  assert.deepEqual(parseMarkdown('no front matter'), { fm: {}, body: 'no front matter' });
});

test('plainText strips markdown for X, LinkedIn and RSS', () => {
  assert.equal(
    plainText('## Head\n\nRead **this** and _that_ at [Mint](https://mint.com).\n\n- one\n- two\n\n> quoted'),
    'Head\n\nRead this and that at Mint.\n\none · two\n\n“quoted”',
  );
  assert.equal(firstSentence('The moat is real estate. More words here.'), 'The moat is real estate');
});

test('xText: the whole note as one long post (X Premium), never a link', () => {
  assert.equal(xText({ title: 'Show me the incentive', body: 'Came back to this.' }), 'Show me the incentive\n\nCame back to this.');
  const long = xText({ title: 'A heading', body: 'word '.repeat(80) });
  assert.equal(long, `A heading\n\n${'word '.repeat(80).trim()}`, 'past 280 it stays whole');
  const huge = xText({ title: 'A heading', body: 'word '.repeat(6000) });
  assert.ok(xLength(huge) <= 25000 && huge.endsWith('…'));
  assert.equal(xPartLimit(1), 25000);
  assert.equal(xPartLimit(3), 280);
  assert.equal(xText({ title: 'T', body: 'See https://example.com/x now.' }), 'T\n\nSee now.');
  assert.equal(xLength(`a https://example.com/${'x'.repeat(200)}`), 2 + 23);
});

test('xThread splits at paragraphs, then sentences, then words; every post fits; splitThread reads it back', () => {
  const para = (n) => `Sentence ${n} has a handful of plain words in it.`;
  const text = [Array.from({ length: 4 }, (_, i) => para(i)).join(' '), Array.from({ length: 9 }, (_, i) => para(i + 10)).join(' '), 'Short end.'].join('\n\n');
  const posts = xThread(text);
  assert.ok(posts.length >= 3, `${posts.length} posts`);
  for (const p of posts) assert.ok(xLength(p) <= 280, `post of ${xLength(p)}`);
  assert.equal(posts.join(' ').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '), 'no words lost or reordered');
  assert.ok(posts.every((p) => /[.…]$/.test(p)), 'long paragraphs break at sentence ends');
  assert.deepEqual(xThread('Tiny.\n\nAlso tiny.'), ['Tiny.\n\nAlso tiny.'], 'short paragraphs share a post');
  const oneWord = xThread('x'.repeat(600));
  assert.ok(oneWord.every((p) => p.length <= 280));
  assert.deepEqual(splitThread(posts.join(THREAD_BREAK)), posts);
  assert.deepEqual(splitThread('a\n---\nb\n\n  ---  \n\nc'), ['a', 'b', 'c']);
});

test('hasLink spots web addresses', () => {
  assert.equal(hasLink('see https://x.com/a'), true);
  assert.equal(hasLink('www.example.com'), true);
  assert.equal(hasLink('no links, 1.5% and e.g. this'), false);
});

test('a heading taken from the first line is not repeated in X or LinkedIn text', () => {
  const body = 'Astro keeps shipping. The model is just files.';
  assert.equal(xText({ title: 'Astro keeps shipping', body }), 'Astro keeps shipping\n\nThe model is just files.');
  assert.equal(linkedinText({ title: 'Astro keeps shipping', body }), 'Astro keeps shipping\n\nThe model is just files.');
  assert.equal(linkedinText({ title: 'Other heading', body }), `Other heading\n\n${body}`);
});

test('youtubeId reads every common YouTube link shape, and nothing else', () => {
  for (const u of ['https://www.youtube.com/watch?v=o99Qovw3iK0', 'https://youtu.be/o99Qovw3iK0?t=5', 'https://m.youtube.com/watch?v=o99Qovw3iK0&feature=share', 'https://www.youtube.com/shorts/o99Qovw3iK0', 'https://www.youtube.com/embed/o99Qovw3iK0', 'https://youtube.com/live/o99Qovw3iK0?si=x']) {
    assert.equal(youtubeId(u), 'o99Qovw3iK0', u);
  }
  for (const u of ['https://www.youtube.com/@kashish', 'https://example.com/watch?v=o99Qovw3iK0', 'https://youtube.com.evil.com/watch?v=o99Qovw3iK0', 'not a url', 'https://youtu.be/short']) {
    assert.equal(youtubeId(u), null, u);
  }
});

test('linkedinPictures: photos first, else a link note\'s preview picture, else none', () => {
  assert.deepEqual(linkedinPictures({ images: [{ src: '/a.webp', alt: 'A' }], link: { url: 'https://x.com', image: '/card.webp' } }), [{ src: '/a.webp', alt: 'A' }]);
  assert.deepEqual(linkedinPictures({ title: 'T', link: { url: 'https://x.com', title: 'Story', image: '/card.webp' } }), [{ src: '/card.webp', alt: 'Story' }]);
  assert.deepEqual(linkedinPictures({ title: 'T', link: { url: 'https://x.com' } }), []);
  assert.deepEqual(linkedinPictures({ title: 'T' }), []);
});

test('linkedinText never carries a web address, not even one typed into the take', () => {
  assert.equal(
    linkedinText({ title: 'T', body: 'Read [this piece](https://the-ken.com/x) now. See https://example.com/a?b=1, www.foo.com and <https://bar.com>.\n\nhttps://youtu.be/abc\n\nEnd (https://x.com/y).' }),
    'T\n\nRead this piece now. See, and.\n\nEnd.',
  );
  assert.equal(linkedinText({ title: 'Fees are 1.5% at www.bank.com.', body: '' }), 'Fees are 1.5% at.');
});

test('linkedinText puts heading, quote and take in order, with no link back (it costs reach)', () => {
  assert.equal(
    linkedinText({ title: 'Show me the incentive', quote: { text: 'Show me the incentive.', by: 'Charlie Munger' }, body: 'My **take**.', url: 'https://k.com/notes/a/' }),
    'Show me the incentive\n\n“Show me the incentive.”\n— Charlie Munger\n\nMy take.',
  );
});

test('slugify ends on one very long word, and stays a valid address', () => {
  const s = slugify('a'.repeat(90));
  assert.equal(s.length, 80);
  assert.equal(slugError(s), null);
  assert.equal(slugError(slugify(`word ${'b'.repeat(120)} more`)), null);
});

test('unknown front-matter keys never reach the file', () => {
  assert.deepEqual(Object.keys(cleanFrontmatter({ title: 'T', 'x\ny': 1, draft: true })), ['title']);
  assert.doesNotMatch(toMarkdown({ title: 'T', date: '2026-12-08', 'evil\nkey': 'v' }, 'b'), /evil/);
});

test('jsonForScript cannot end a script tag and still parses to the same value', () => {
  const v = { headline: 'a</script><img src=x>&\u2028' };
  const out = jsonForScript(v);
  assert.doesNotMatch(out, /[<>&\u2028]/);
  assert.deepEqual(JSON.parse(out), v);
});

test('proseText leaves picture descriptions out', () => {
  assert.equal(proseText('![A banana held like a gun](/notes/media/a/1.webp)\n\nGrowth can **hurt**.'), 'Growth can hurt.');
});

test('teaser: short notes show whole, longer ones open with about 60 words', () => {
  const para = (n, w = 'word') => Array(n).fill(w).join(' ');
  assert.equal(teaser(para(SHORT_NOTE_WORDS)), null);
  assert.notEqual(teaser(para(SHORT_NOTE_WORDS + 1)), null);
  const long = `![cover](/notes/media/a/1.webp)\n\n${para(41, 'one')}\n\n${para(9, 'two')}\n\n${para(40, 'three')}\n\n${para(400)}`;
  const t = teaser(long);
  assert.equal(t.length, 2); // stops before the paragraph that would pass 60 words
  assert.match(t[0], /^one/);
  assert.ok(t.join(' ').split(' ').length <= TEASER_WORDS);
  // one huge first paragraph is cut mid-way with an ellipsis
  const huge = teaser(para(500));
  assert.equal(huge.length, 1);
  assert.equal(huge[0].split(' ').length, TEASER_WORDS);
  assert.match(huge[0], /…$/);
});

test('readMinutes rounds at 230 words a minute, at least 1', () => {
  assert.equal(readMinutes(10), 1);
  assert.equal(readMinutes(903), 4);
});

test('proseText keeps <br><br> paragraphs and drops figures', () => {
  const md = 'First part.<br><br>Second part.\n\n---\n\n* * *\n\n<figure><img src="/a.jpg"><figcaption>A caption</figcaption></figure>';
  assert.equal(proseText(md), 'First part.\n\nSecond part.');
});

test('pictureOptions: the PDF (LinkedIn only), my pictures, the link preview, then none; first is the default', () => {
  const fm = { title: 'T', doc: { src: '/d.pdf' }, images: [{ src: '/1.webp' }, { src: '/2.webp' }], link: { url: 'https://a.com', title: 'S', image: '/card.webp' } };
  assert.deepEqual(pictureOptions(fm, { pdf: true }).map((o) => o.key), ['pdf', 'mine', 'preview', 'none']);
  assert.deepEqual(pictureOptions(fm).map((o) => o.label), ['My 2 pictures', 'Link preview', 'No picture']);
  assert.deepEqual(pickPictures(fm, 'preview').pictures, [{ src: '/card.webp', alt: 'S' }]);
  assert.equal(pickPictures(fm, '').key, 'mine');
  assert.equal(pickPictures({ title: 'T' }, 'mine'), null);
  assert.equal(pickPictures({ title: 'T' }, '').key, 'none');
});

test('xStatus: an X post from x.com or twitter.com, as its x.com address; anything else is null', () => {
  assert.deepEqual(xStatus('https://twitter.com/_RituSingh/status/2130652370262794692?s=20'), { url: 'https://x.com/_RituSingh/status/2130652370262794692', user: '_RituSingh', id: '2130652370262794692' });
  assert.equal(xStatus('https://mobile.twitter.com/a/statuses/12/photo/1').url, 'https://x.com/a/status/12');
  assert.equal(xStatus('https://www.x.com/Jack/status/20').url, 'https://x.com/Jack/status/20');
  assert.equal(xStatus('https://x.com/i/web/status/99').user, '');
  assert.equal(xStatus('https://x.com/jack'), null);
  assert.equal(xStatus('https://notx.com/a/status/1'), null);
  assert.equal(xStatus('not a link'), null);
});

test('withoutLinks keeps a smiley, while tidying the gap a link leaves', () => {
  assert.equal(withoutLinks('That might reverse :('), 'That might reverse :(');
  assert.equal(withoutLinks('Read https://a.com/x .'), 'Read.');
});

test('a picture can be a video still that links to the video, and the link survives the file round trip', () => {
  const slug = 'copper';
  const still = { src: '/notes/media/copper/1.webp', w: 1280, h: 720, alt: 'Still from the video', video: 'https://www.linkedin.com/feed/update/urn:li:ugcPost:1' };
  assert.deepEqual(validateNote(good({ images: [still] }), slug), []);
  assert.match(validateNote(good({ images: [{ ...still, video: 'javascript:alert(1)' }] }), slug).join(' '), /video link must start with http/);
  const back = parseMarkdown(toMarkdown(good({ images: [still] }), 'Body')).fm;
  assert.equal(back.images[0].video, still.video);
});

test('adminRedirect: kashishkapoor.com/admin… goes to the Pages address, keeping path and query; elsewhere it stays', () => {
  assert.equal(adminRedirect('https://kashishkapoor.com/admin/?url=https%3A%2F%2Fa.com'), 'https://kashish-kapoor.pages.dev/admin/?url=https%3A%2F%2Fa.com');
  assert.equal(adminRedirect('https://www.kashishkapoor.com/admin/api/linkedin/callback?code=1&state=2'), 'https://kashish-kapoor.pages.dev/admin/api/linkedin/callback?code=1&state=2');
  assert.equal(adminRedirect('https://kashish-kapoor.pages.dev/admin/'), null);
  assert.equal(adminRedirect('http://127.0.0.1:4322/admin/'), null);
});

test('noteJsonLd always gives Google text, and pictures as absolute image addresses', () => {
  const base = { title: 'T', url: '/notes/t/' };
  const prose = noteJsonLd({ ...base, data: good(), body: 'Some **real** words.\n\nMore.' });
  assert.equal(prose.text, 'Some real words. More.');
  assert.equal(prose.image, undefined);
  const empty = noteJsonLd({ ...base, data: good({
    link: { url: 'https://example.com/a', title: 'Shared page', image: '/notes/media/t/card.webp' },
    images: [{ src: '/notes/media/t/1.webp', w: 1, h: 1 }],
  }), body: '\n\n' });
  assert.equal(empty.text, 'Shared page');
  assert.deepEqual(empty.image, ['https://kashishkapoor.com/notes/media/t/1.webp', 'https://kashishkapoor.com/notes/media/t/card.webp']);
  assert.equal(noteJsonLd({ ...base, data: good({ quote: { text: 'A quote' } }), body: '' }).text, 'A quote');
  assert.equal(noteJsonLd({ ...base, data: good(), body: '' }).text, 'T');
});
