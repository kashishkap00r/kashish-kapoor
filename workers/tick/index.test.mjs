// node --test: the posting timer knocks with the shared secret and keeps going while more is due.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { knock } from './index.mjs';

const fakeSite = (answers) => {
  const seen = [];
  const fetchFn = async (url, init) => { seen.push({ url, init }); return new Response(answers.shift() ?? '{"did":null,"more":false}'); };
  return { seen, fetchFn };
};

test('the timer knocks until nothing more is due, with its secret and its name', async () => {
  const site = fakeSite(['{"did":{},"more":true}', '{"did":{},"more":true}', '{"did":{},"more":false}', 'never asked']);
  const said = await knock({ VIDEO_SECRET: 'v'.repeat(40) }, site.fetchFn);
  assert.equal(said.length, 3);
  assert.equal(site.seen[0].url, 'https://kashish-kapoor.pages.dev/api/video-tick');
  assert.equal(site.seen[0].init.method, 'POST');
  assert.equal(site.seen[0].init.headers.Authorization, `Bearer ${'v'.repeat(40)}`);
  assert.equal(site.seen[0].init.headers['X-Tick-Caller'], 'cloudflare');
});

test('no secret: it asks nothing; a refusal or a long run stops it', async () => {
  const none = fakeSite([]);
  assert.deepEqual(await knock({}, none.fetchFn), []);
  assert.equal(none.seen.length, 0);
  let t = 0;
  const slow = fakeSite(Array(20).fill('{"more":true}'));
  const said = await knock({ VIDEO_SECRET: 'x' }, async (u, i) => { t += 60e3; return slow.fetchFn(u, i); }, () => t);
  assert.equal(said.length, 3, 'no new call starts after 150 seconds');
});
