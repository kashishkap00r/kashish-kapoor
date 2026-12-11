# Notes admin: setup and daily use

`/notes` is the public notes section. `/admin` is the private page for writing
notes from a phone or laptop. Publishing makes one commit on `main`, and the
normal deploy builds the site, checks it and puts it live (a minute or two).

## How it fits together

- A note is a markdown file: `src/content/notes/<yyyy-mm-dd>-<slug>.md`, with
  its pictures in `public/notes/media/<slug>/`.
- The rules a note must meet live in one place, `src/lib/notes-core.mjs`. The
  admin, the publish API, the build and `npm run check` all use them, so a
  note the admin accepts can't break the deploy.
- `/admin/api/*` is one Cloudflare Pages Function
  (`functions/admin/api/[[route]].js` → `src/lib/notes-api.mjs`). It checks the
  Cloudflare Access login on every call and fails closed if anything is missing.
- Drafts stay on the device you write on (text in browser storage, photos in
  IndexedDB). The repo is public, so drafts are never committed.

## One-time setup (about 15 minutes)

### 1. GitHub token
GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token.
- Repository access: **only** `kashishkap00r/kashish-kapoor`.
- Permissions: **Contents: Read and write**, **Actions: Read**. Nothing else.
- Expiry: 1 year (put a reminder in your calendar).

### 2. Cloudflare Access (the login)
Cloudflare dashboard → Zero Trust → Access → Applications → Add → Self-hosted.
- Name: `Notes admin`. Session: 1 month.
- Destinations: `kashishkapoor.com/admin` and `kashish-kapoor.pages.dev/admin`.
- **The admin's home is `kashish-kapoor.pages.dev/admin`.** Keep the `kashishkapoor.com` and `www`
  DNS records **DNS only** (grey cloud): proxied, Cloudflare's free plan served India from Paris and
  the whole site was slow. With DNS only, Access can't run on `kashishkapoor.com`, so
  `kashishkapoor.com/admin` forwards to the Pages address (`functions/admin/_middleware.js`).
- LinkedIn and X connect back to `https://kashish-kapoor.pages.dev/admin/api/linkedin/callback`
  and `…/admin/api/x/callback`: those must be listed in each developer app's redirect/callback URLs.
- Policy: Allow → Emails → your email. Login method: one-time PIN (email code) is enough.
- After saving, copy the **Application Audience (AUD) tag**. Your team name is
  in Zero Trust → Settings → Custom pages (`<team>.cloudflareaccess.com`).

### 3. Settings on Cloudflare Pages
Workers & Pages → `kashish-kapoor` → Settings → Variables and Secrets →
Production (encrypt the token):

| Name | Value |
|---|---|
| `GITHUB_TOKEN` | the token from step 1 (encrypted) |
| `GITHUB_REPO` | `kashishkap00r/kashish-kapoor` |
| `CF_ACCESS_TEAM` | your team name (the part before `.cloudflareaccess.com`) |
| `CF_ACCESS_AUD` | the AUD tag from step 2 |
| `OWNER_EMAIL` | your email (required: only this login may publish; the admin refuses to start without it) |

Then redeploy (push anything to `main`, or re-run the latest deploy) so the
Function picks them up. Branch previews have no settings, so `/admin` on a
preview answers "not set up" and can't publish. That is on purpose.

### 4. On your phone
- **Android (Chrome):** open `kashish-kapoor.pages.dev/admin`, sign in, then menu →
  *Add to Home screen* / *Install app*. "Notes" then appears in the share menu:
  share any article to it and the link is already filled in.
- **iPhone (Safari):** open `kashish-kapoor.pages.dev/admin`, sign in, Share → *Add to
  Home Screen*. To share from other apps, make a Shortcut: *Receive URLs from
  Share Sheet* → *URL* `https://kashish-kapoor.pages.dev/admin/?url=` + *Shortcut Input*
  (URL-encoded) → *Open URLs*. Turn on "Show in Share Sheet".

## Daily use
1. Share an article to Notes (or open `/admin` and paste a link). The title,
   site and picture come in by themselves.
2. Write your take. Add a photo, a quote or topics if you like. The heading is
   suggested from your first line; change it freely.
3. **Publish.** The next screen has the LinkedIn and X versions ready: *Copy &
   open* fills the post in. After posting, paste the post links back and
   *Save links*: the note then shows "Also posted on".
4. **All notes** lists drafts on this device and every published note. Tap
   *Edit* to change one, or *Delete* it under *More options*.

## Video planner (/admin#planner)
A board for the weekly videos: ideas from your notes, a week calendar, a sheet
view, a status on every video and scripts written by Claude.

**Setup, once.** In Pages → Settings → Variables and Secrets (Production):
- `ADMIN_KV`: the KV namespace binding LinkedIn and X already use. The board,
  scripts and script guide are stored there, never in this public repo.
- `ANTHROPIC_API_KEY` (encrypted): an API key from console.anthropic.com. Without
  it the planner still works, and you type scripts in yourself.
Redeploy after adding them.

**Each week.**
1. *Shortlist* holds ideas not yet on a day. *From notes* lists every note not on
   the board: drag one in, or press *+ Shortlist*. *New idea* adds one that is
   not from a note.
2. Drag ideas onto days (on a phone, drag by the ⠿ handle), or press **Plan this
   week**: it fills Tue, Thu and Sat from the top of the shortlist and writes the
   missing scripts. Shoot day is the Saturday before the week.
3. Open a video to read or edit its script, change its status, dates and
   platforms, or remove it. *Write with Claude* writes from the note's text,
   following the *Script guide* (More → Script guide), which you can edit.
4. **Sheet** shows every video as a row: sort by any column, filter by status
   and edit cells in place.

**Statuses:** Idea → Shortlisted → Picked → Scripted → Shot → Edited → Scheduled → Posted.
Putting a video on a day makes it Picked; a script makes it Scripted; the rest
you set as the work moves.

**Import a list:** More → Import a list takes a JSON list of
`{slug, title, line, status, platforms, notes}`. Videos already on the board
(same slug) are skipped.

## If something goes wrong
- **"Not signed in" / "login ran out":** reload the page; Access asks you to sign in again. Your draft is kept.
- **"GitHub refused the token":** the token expired. Make a new one (step 1) and update `GITHUB_TOKEN`.
- **"The site build failed":** open the log link. The live site is unchanged, because the check blocks bad deploys.
- **"This note changed since you opened it":** it was edited somewhere else. Open it again from All notes.

## For developers
- `npm test`: the note rules, the planner rules and the admin API (fake GitHub, fake KV, fake Claude + real signed logins).
- `npm run build && npm run check`: the build, and the deploy check (now also checks notes and both RSS feeds).
- `npm run import:linkedin -- Shares.csv [--write]`: import past LinkedIn posts as notes.
