// The posting timer (see wrangler.toml). Each run asks the site's posting job to do whatever is
// due, one step per call, like .github/workflows/video-tick.yml. The site keeps one caller at a
// time (tickRequest in src/lib/video-api.mjs): this timer steps aside while the laptop is knocking.
const TICK_URL = 'https://kashish-kapoor.pages.dev/api/video-tick';
// A step can upload a whole video and hanging up cancels it, so calls are never cut short.
// No new call starts after this long, so one run is done before the next one (5 minutes later).
const START_CALLS_FOR_MS = 150 * 1000;
const MAX_CALLS = 12;

export async function knock(env, fetchFn = fetch, clock = Date.now) {
  if (!env.VIDEO_SECRET) { console.log('VIDEO_SECRET is not set; nothing to do.'); return []; }
  const started = clock();
  const said = [];
  for (let i = 0; i < MAX_CALLS && clock() - started < START_CALLS_FOR_MS; i++) {
    const r = await fetchFn(TICK_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.VIDEO_SECRET}`, 'X-Tick-Caller': 'cloudflare' },
    });
    const text = await r.text();
    said.push(text);
    console.log(r.status, text.slice(0, 300));
    if (!r.ok || !text.includes('"more":true')) break;
  }
  return said;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(knock(env));
  },
};
