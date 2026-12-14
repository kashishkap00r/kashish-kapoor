# TODOS

## Notes: owner setup and first import (Dec 2026)
- **What:** /notes and /admin are built (branch `notes`). The admin needs a one-time setup before it can publish: see `docs/notes-admin.md`.
- **Import past LinkedIn posts:** export `Shares.csv` (LinkedIn › Settings › Data privacy › Get a copy of your data › Posts), run `npm run import:linkedin -- path/to/Shares.csv` to preview, list unwanted post URLs in `src/data/sources.json` › `linkedin.exclude`, then re-run with `--write`.
- **Yearly:** the GitHub token for the admin expires after a year at most. Make a new one and update `GITHUB_TOKEN` on Cloudflare (steps in `docs/notes-admin.md`).
- **Later (phase 2):** posting to LinkedIn and X automatically. For now the admin's "Copy & open" buttons fill in each post.
- Replaces the parked "LinkedIn notes on /work" item: branch `linkedin-posts` (commit `447a476`) can be deleted once this ships; its importer now lives in `scripts/import-linkedin.mjs` and writes notes.
- **Sign-off before main:** on phones the header menu now wraps under the name (adding "notes" made one line too wide at 390px). Found by /qa on `notes`, 2026-12-09. Approve the look on the preview, or pick a tighter one.

## No 404 page (found by /qa, 2026-12-09, Medium, on main too)
- **What:** there is no `src/pages/404.astro`, so Cloudflare Pages answers any unknown address with the homepage and status 200 (`kashishkapoor.com/nope-xyz/` → 200). Search engines count these as soft 404s, and a broken link looks like it works.
- **Repro:** `curl -s -o /dev/null -w '%{http_code}' https://kashishkapoor.com/nope-xyz/` prints 200.
- **Fix:** add a small 404 page in the site's style; Pages then serves it with status 404. Teach `scripts/check-site.mjs` to require `dist/404.html`.

## NEXT: a Cloudflare timer for the 6 pm posts (agreed 2026-12-15, do after the 15 Dec post)
- **Why:** Instagram, LinkedIn and X can't be scheduled by an app, so something must publish them at the slot. Today that is the laptop timer (`video-studio/worker/content-machine-tick.timer`, every 5 min); GitHub's `*/5` schedule actually fires about twice a day, so with the laptop asleep a post goes out late or fails. Also covers the 22-28 Dec break.
- **Build:** a tiny Cloudflare Worker with a cron trigger (`*/5 * * * *`) that POSTs `/api/video-tick` with its own secret, with a long enough wait (a step can upload a whole video; hanging up early cancels it). Make the site treat it like the laptop (`tickRequest` in `src/lib/video-api.mjs`: one caller at a time, GitHub steps aside), then retire the laptop timer or keep it as a second fallback.
- **Owner step:** one `wrangler secret put` command, pasted by Kashish so the secret never passes through chat.

## Content machine v1.1 (decided in the eng review, 2026-12-13)
- **FinanceRadar ideas:** add FinanceRadar stories to the idea list next to the notes (decision D1: deferred from v1). The laptop worker builds ideas in `video-studio/worker/worker.py` (`parse_notes`); a second feed goes in there, and the site's `PUT /api/worker/ideas` already takes any idea with a key and title.
- **View counts on the calendar:** show each posted video's views per platform on its day (YouTube, Instagram, LinkedIn, X). Read them in the posting job at most once a day per video to stay inside the KV write budget (1,000 writes/day free).
- Proof numbers are NOT deferred: every number in a v1 script needs a sourced visual (`scriptReady` in `video-core.mjs`).
