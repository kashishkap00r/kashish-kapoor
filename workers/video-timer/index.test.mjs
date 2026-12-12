import test from 'node:test';
import assert from 'node:assert/strict';
import { tick } from './index.mjs';

const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

test('video timer knocks once when nothing more is due, with the secret', async () => {
  const calls = [];
  const out = await tick({ VIDEO_SECRET: 's'.repeat(30) }, async (url, init) => { calls.push([url, init.headers.Authorization]); return reply({ did: null, more: false }); });
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /\/api\/video-tick$/);
  assert.equal(calls[0][1], `Bearer ${'s'.repeat(30)}`);
  assert.deepEqual(out, { did: null, more: false });
});

test('video timer keeps going while the site says there is more, and stops on an error', async () => {
  let n = 0;
  await tick({ VIDEO_SECRET: 'x' }, async () => reply({ more: ++n < 3 }));
  assert.equal(n, 3);
  n = 0;
  const out = await tick({ VIDEO_SECRET: 'x' }, async () => { n++; return reply({ error: 'Not allowed.', more: true }, 401); });
  assert.equal(n, 1);
  assert.equal(out.error, 'Not allowed.');
});

test('video timer does nothing without the secret', async () => {
  const out = await tick({}, async () => { throw new Error('should not knock'); });
  assert.match(out.error, /VIDEO_SECRET/);
});
