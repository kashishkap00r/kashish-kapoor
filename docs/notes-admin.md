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

## Videos (/admin#videos)
A calendar where every day is a slot for one video, out at 11 am India time
(6 pm until 24 Dec 2026). You
fill only the days you want. Claude on your laptop writes the ideas, the scripts
and the edits; the site posts. Nothing goes out until you press **Approve** on
an exact cut.

**The loop.**
1. **Fill a day.** Tap an empty future day and pick an idea (ideas come from your
   latest notes, flagged ones first). × dismisses an idea, with Undo for 6 seconds.
2. **Script.** The laptop writes it. The *Scripts* page lists every script that is
   ready, for any day, so you can shoot whenever you like. Edit a script there;
   your edit is what the laptop follows. A number in a script needs a source.
3. **Shoot.** Put the raw take in Google Drive → *Raw/*. The laptop picks it up.
4. **Watch the cut.** The laptop edits and uploads v1, v2… to Drive → *Drafts/*.
   Watch it big on the day's page. **Not yet** (type or voice-type what to change)
   sends it back; the next cut answers that note.
5. **Approve.** Two taps. That exact cut is posted at 11 am on its day to YouTube,
   Instagram, LinkedIn and X, with the one caption you wrote (the X copy is trimmed
   to fit). If the day is too close (or taken), it slides to the next free day.
   **Take back** undoes it until uploads start.

**Changing days.** Drag a day onto another and the two swap; drop it on an empty day
and it moves. On a phone, hold the day for a moment first to go up or down. The date box under *Move to
another day* does the same, and reaches other months. An approved day stays where it
is until you take it back.

**Nudges.** One email per event: a script is ready, a new cut is ready, a post
failed, the laptop has been quiet for 2 hours while work waits, and on Thursday
after 9 am if next week has nothing. The calendar is also a private feed for
your phone's calendar app: `/api/worker/calendar.ics?k=<ICS_SECRET>`.

**The laptop worker** lives in the private `video-studio` repo (`worker/`, with
its own README). It checks the site every 5 minutes with `WORKER_SECRET`.

**How each place gets it.**
- *YouTube*: uploaded as private with a publish time; YouTube makes it public at
  the slot. Google no longer keeps uploads from unaudited projects private
  (checked December 2026), so no audit is needed within the default quota.
- *Instagram, LinkedIn, X*: uploaded ahead, then posted at the slot by the posting
  job (`/api/video-tick`). Three things knock on it, one at a time: the laptop
  (every 5 minutes while it is on), the Cloudflare timer (`workers/tick`, a Worker
  with a 5-minute cron, deployed by `deploy.yml` from main, with the same
  `VIDEO_SECRET`), and GitHub (`.github/workflows/video-tick.yml`), which only
  fires every few hours and is a last fallback. So a post goes out within about
  5 minutes of its slot.
- *If a post fails*, the day says **retry** and the page says why. A post that
  failed *while posting* is never retried by itself, since it may have gone out:
  check the platform first. A post still not out 6 hours after its slot stops.

**Setup, once** (all in your own accounts):
1. **Google project (for Drive and YouTube).** In Google Cloud console: make a
   project, enable *Google Drive API* and *YouTube Data API v3*, set up the
   OAuth consent screen (External) and **publish it to In production** (in
   *Testing*, Google ends the login after 7 days; the "unverified app" warning
   only shows to you). Create an OAuth client ID of type *Web application* with
   both redirect URIs:
   `https://kashish-kapoor.pages.dev/admin/api/drive/callback` and
   `https://kashish-kapoor.pages.dev/admin/api/youtube/callback`. Add
   `YOUTUBE_CLIENT_ID` and `YOUTUBE_CLIENT_SECRET` (encrypted) in Pages; Drive
   uses the same pair.
2. **The keys.** Make long random strings (40+ characters, for example
   `openssl rand -hex 32`), one per key:
   - `VIDEO_SECRET`, the posting job's key. Add it twice with the same value:
     Pages → Settings → Variables and Secrets → Production (encrypted), and
     GitHub repo → Settings → Secrets and variables → Actions.
   - `WORKER_SECRET`, the laptop's key (24+ characters): in Pages (encrypted),
     and in `~/.config/content-machine/worker.env` on the laptop (see the
     worker's README).
   - `ICS_SECRET`, the calendar feed's key: in Pages (encrypted).
   - `ADMIN_KV`: the KV namespace binding LinkedIn and X already use. The
     calendar, scripts and cuts' Drive ids are stored there, never in this repo.
3. **YouTube** uses the Google project from step 1. Google's *Quota and
   Compliance Audits* page (checked December 2026) says uploads from projects it
   has not audited are no longer kept private, so no audit is needed for a
   handful of videos a day (the default quota allows 100 uploads a day). If a
   video still stays private after its slot, the panel says so, and you make it
   public in YouTube Studio with one click.
4. **Instagram.** The account must be a professional one (Creator or Business),
   and public. Meta apps made since late 2026 only get Meta's *Unified login*
   (the old *Instagram login* is "not available for newer apps"):
   - On developers.facebook.com create an app with the *Manage messaging &
     content on Instagram* use case.
   - In that use case → *API setup with Unified login*: *Create new
     configuration* with a **System-user access token** that never expires and
     the permissions `instagram_basic` and `instagram_content_publish`. The site finds the account you pick through the system user's assigned Instagram accounts. Copy
     its **Configuration ID**.
   - Register the redirect URL
     `https://kashish-kapoor.pages.dev/admin/api/instagram/callback` on the same page.
   - In Pages add `INSTAGRAM_APP_ID` (the App ID from App settings → Basic),
     `INSTAGRAM_APP_SECRET` (the App secret, encrypted) and
     `INSTAGRAM_CONFIG_ID` (the Configuration ID).
   - When you press Connect, pick your business portfolio and your Instagram
     account. If Meta doesn't say which account was picked, add its id as
     `INSTAGRAM_ACCOUNT_ID` and connect again.
   Instagram fetches the video from a signed link on this site that runs out
   after 6 hours.
5. **LinkedIn and X** use the logins you already connected for notes. X bills
   each post against your API credits.
6. **Nudge emails.** Pages Functions can't use Cloudflare's email binding, so
   the site calls the Email Sending REST API. Onboard a sending domain in
   Cloudflare (Email Service → Email Sending), then add in Pages:
   `CF_ACCOUNT_ID`, `EMAIL_TOKEN` (an API token allowed to send email,
   encrypted), `NUDGE_FROM` (for example `videos@` that domain) and
   `OWNER_EMAIL` (already set for the login). On the free plan it only delivers
   to verified addresses, so verify your own inbox. Without these, no emails go
   out and nothing else changes.
7. Redeploy, open Videos, and press *Connect* next to Google Drive, YouTube
   and Instagram.
8. **Google Drive** connects with the same Google account the laptop's rclone
   remote (`kkdrive`) uses, so the site can read the cuts the laptop uploads to
   *Drafts/*. Google warns that the app is unverified because it asks to read
   Drive; that's expected for your own project (*Advanced* → *Go to …*). The
   site only reads Drive (`drive.readonly`); it never changes or deletes
   anything there. Leave a cut in Drive until it is out everywhere.

## If something goes wrong
- **"Not signed in" / "login ran out":** reload the page; Access asks you to sign in again. Your draft is kept.
- **"GitHub refused the token":** the token expired. Make a new one (step 1) and update `GITHUB_TOKEN`.
- **"The site build failed":** open the log link. The live site is unchanged, because the check blocks bad deploys.
- **"This note changed since you opened it":** it was edited somewhere else. Open it again from All notes.

## For developers
- `npm test`: the note rules, the admin API (fake GitHub, fake KV + real signed logins), the calendar rules, the laptop worker's routes, nudges and calendar feed, and the posting job (fake Google Drive, YouTube, Instagram, LinkedIn and X).
- `npm run build && npm run check`: the build, and the deploy check (now also checks notes and both RSS feeds).
- `npm run import:linkedin -- Shares.csv [--write]`: import past LinkedIn posts as notes.
