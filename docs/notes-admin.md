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
- LinkedIn, X and Threads connect back to `https://kashish-kapoor.pages.dev/admin/api/linkedin/callback`,
  `…/admin/api/x/callback` and `…/admin/api/threads/callback`: those must be listed in each
  developer app's redirect/callback URLs.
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
3. **Publish.** The next screen has the LinkedIn, X and Threads versions ready:
   *Post* sends it once that platform is connected, and *Copy & open* fills it in by hand. After posting, paste the post links back and
   *Save links*: the note then shows "Also posted on".
4. **All notes** lists drafts on this device and every published note. Tap
   *Edit* to change one, or *Delete* it under *More options*.

## Threads (connect once)
Notes post to Threads through Meta's official Threads API, as one post or a
chain of replies split at `---` lines (500 characters a post, at most 5 links).
Text only for now: Threads fetches pictures from a public JPEG or PNG address,
and the site's pictures are WebP. Nothing posts until you press *Post* and say yes.

1. At developers.facebook.com → My Apps → Create app, pick the use case
   **Access the Threads API**. Under that use case's permissions, add
   `threads_basic`, `threads_content_publish` and `threads_manage_replies`
   (the last one lets a long note go up as a chain of replies).
2. In the use case's **Settings**, put
   `https://kashish-kapoor.pages.dev/admin/api/threads/callback` in *Redirect
   Callback URLs* (exactly, with no slash at the end).
3. App roles → Roles → add your Threads profile as a **Threads Tester**. Then, on
   Threads (or threads.com), go to Settings → Account → Website permissions →
   Invites, and accept. Until the app passes Meta's review, only testers can post
   through it, which is all you need.
4. Copy the **Threads app ID** and **Threads app secret** from the use case's
   Settings (not the main app ID at the top of the dashboard) into Cloudflare Pages
   as `THREADS_APP_ID` and `THREADS_APP_SECRET` (secret: encrypted), and redeploy.
5. In `/admin`, publish a note and press *Connect Threads* under the Threads box.

The login lasts 60 days and renews itself when you post in its last week. If you
don't post for two months, press *Reconnect Threads*. Threads allows 250 posts a day.

## Video planner (/admin#planner)
A board for the weekly videos: ideas from your notes, a week calendar, a sheet
view, a status on every video, and scripts drafted by several cheap models with
the best one picked by a judge.

**Setup, once.** In Pages → Settings → Variables and Secrets (Production):
- `ADMIN_KV`: the KV namespace binding LinkedIn and X already use. The board,
  scripts, drafts and settings are stored there, never in this public repo.
- `OPENROUTER_API_KEY` (encrypted): a key from openrouter.ai, with a few dollars
  of credit. The drafts are written through it. Without it the planner still
  works, and you type scripts in yourself.
- `ANTHROPIC_API_KEY` (encrypted, optional): only for Claude as the judge. It
  reads 2 or 3 short drafts per video, so it costs little. Without it the first
  draft model judges instead.
Redeploy after adding them.

**Each week.**
1. *Shortlist* holds ideas not yet on a day. *From notes* lists every note not on
   the board: drag one in, or press *+ Shortlist*. *New idea* adds one that is
   not from a note.
2. Drag ideas onto days (on a phone, drag by the ⠿ handle), or press **Plan this
   week**: it fills Tue, Thu and Sat from the top of the shortlist and writes the
   missing scripts. Shoot day is the Saturday before the week.
3. Open a video to read or edit its script, change its status, dates and
   platforms, or remove it. *Write drafts* sends the note to every draft model
   at once, then the judge picks one (see below). Every draft stays under the
   script, with its checks and scores, and *Use this one* swaps it in.
4. **Sheet** shows every video as a row: sort by any column, filter by status
   and edit cells in place.

**Statuses:** Idea → Shortlisted → Picked → Scripted → Shot → Edited → Scheduled → Posted.
Putting a video on a day makes it Picked; a script makes it Scripted; the rest
you set as the work moves.

**How scripts are written.**
1. Each draft model gets the *Script guide* (the method) plus a fixed format: a
   one-line point, a chain, a table of rows (voiceover, layout, on screen),
   what was left out, and what to check.
2. The code checks every draft: 80 to 170 words, 5 to 14 rows, the hook row on
   your face and under 22 words, no stock phrases, hashtags or emoji, and no
   number that isn't in the note. A draft that fails gets the list of problems
   and one try to fix it.
3. The drafts that pass go to the judge, which scores point, chain, hook,
   truth (counted twice), voice and visuals, picks one and says what to fix.
4. *More → Script settings* sets the draft models (OpenRouter ids, 1 to 4), the
   judge (auto, claude or an OpenRouter id) and the guide, and shows how often
   each model passes, wins and gets picked by you. Defaults: Kimi K3.1 Pro,
   GLM 5.3 and DeepSeek V4.1 Flash.

**Import a list:** More → Import a list takes a JSON list of
`{slug, title, line, status, platforms, notes}`. Videos already on the board
(same slug) are skipped.

## If something goes wrong
- **"Not signed in" / "login ran out":** reload the page; Access asks you to sign in again. Your draft is kept.
- **"GitHub refused the token":** the token expired. Make a new one (step 1) and update `GITHUB_TOKEN`.
- **"The site build failed":** open the log link. The live site is unchanged, because the check blocks bad deploys.
- **"This note changed since you opened it":** it was edited somewhere else. Open it again from All notes.

## For developers
- `npm test`: the note rules, the planner rules and the admin API (fake GitHub, fake KV, fake OpenRouter and Claude + real signed logins), and the script checks.
- `npm run build && npm run check`: the build, and the deploy check (now also checks notes and both RSS feeds).
- `npm run import:linkedin -- Shares.csv [--write]`: import past LinkedIn posts as notes.
