// The posting job's timer, on Cloudflare instead of GitHub.
// Every 5 minutes it knocks on the site's /api/video-tick, the same as
// .github/workflows/video-tick.yml did. GitHub skipped most of its 5-minute
// runs (one run in a day), so the timer lives here now; the GitHub job stays
// for running by hand.
// Needs the Worker secret VIDEO_SECRET (the same value as in Cloudflare Pages).

const TICK = 'https://kashish-kapoor.pages.dev/api/video-tick';

export async function tick(env, fetchFn = fetch) {
  if (!env.VIDEO_SECRET) return { error: 'VIDEO_SECRET is not set.' };
  let last = null;
  for (let i = 0; i < 12; i++) {
    const r = await fetchFn(TICK, { method: 'POST', headers: { Authorization: `Bearer ${env.VIDEO_SECRET}` } });
    last = await r.json().catch(() => ({ error: `The site answered ${r.status}.` }));
    if (!r.ok || !last?.more) break;
  }
  return last;
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env).then((out) => console.log(JSON.stringify(out))));
  },
};
