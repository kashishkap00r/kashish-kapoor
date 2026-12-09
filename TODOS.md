# TODOS

## Notes: owner setup and first import (Dec 2026)
- **What:** /notes and /admin are built (branch `notes`). The admin needs a one-time setup before it can publish: see `docs/notes-admin.md`.
- **Import past LinkedIn posts:** export `Shares.csv` (LinkedIn › Settings › Data privacy › Get a copy of your data › Posts), run `npm run import:linkedin -- path/to/Shares.csv` to preview, list unwanted post URLs in `src/data/sources.json` › `linkedin.exclude`, then re-run with `--write`.
- **Yearly:** the GitHub token for the admin expires after a year at most. Make a new one and update `GITHUB_TOKEN` on Cloudflare (steps in `docs/notes-admin.md`).
- **Later (phase 2):** posting to LinkedIn and X automatically. For now the admin's "Copy & open" buttons fill in each post.
- Replaces the parked "LinkedIn notes on /work" item: branch `linkedin-posts` (commit `447a476`) can be deleted once this ships; its importer now lives in `scripts/import-linkedin.mjs` and writes notes.
