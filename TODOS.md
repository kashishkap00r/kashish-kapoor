# TODOS

## LinkedIn notes on the site (parked, pick up later)
- **What:** Show selected LinkedIn posts on /work as a "Notes on LinkedIn" section.
- **Why:** Most short-form writing lives on LinkedIn ("I would want my LinkedIn writings to also show up here").
- **Status (29 Nov 2026):** Built on branch `linkedin-posts` (commit `447a476`), not merged. Build and check pass; tested with a fake export only. The section stays hidden while `src/data/linkedin.json` is empty.
- **How it works:** LinkedIn blocks scraping and its personal-posts API is partner-only, so the source is LinkedIn's data export (Settings › Data privacy › Get a copy of your data › Posts → `Shares.csv`). `npm run import:linkedin -- path/to/Shares.csv` writes `src/data/linkedin.json`.
- **To finish:**
  1. Rebase `linkedin-posts` on `main`.
  2. Export `Shares.csv` from LinkedIn and run the importer.
  3. Review the titles together; add unwanted post URLs to `sources.json` › `linkedin.exclude` and re-run.
  4. Build, check, QA screenshots, push the branch for a preview.
  5. On approval, fast-forward `main` and remove this item.
