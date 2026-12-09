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
