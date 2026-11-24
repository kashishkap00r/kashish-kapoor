# TODOS

## LinkedIn notes on the site — importer built, waiting on the export
- **What:** Show LinkedIn posts on /work ("Notes on LinkedIn" box, hidden until there are posts).
- **Next step:** LinkedIn → Settings & Privacy → Data privacy → Get a copy of your data → Shares.csv, then `npm run import:linkedin -- path/to/Shares.csv`. Re-run after each new export.
- **Why:** Most short-form writing lives on LinkedIn ("I would want my LinkedIn writings to also show up here").
- **Pros:** More variety; the site feels current.
- **Cons:** LinkedIn has no public feed for personal posts, so links are hand-pasted.
- **Context:** No public feed or self-serve API for personal posts (scraping gets HTTP 429; r_member_social is partner-only). Hide a post by listing its URL in sources.json → linkedin.exclude.
- **Depends on:** the redesign merged.
