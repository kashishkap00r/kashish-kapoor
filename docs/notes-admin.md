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

## Video calendar and posting (inside the planner)
Open a video in the planner: under the script is **Video and posting**. Put
the edited video in your Google Drive (below), check the captions, pick the
time, and press **Schedule** (twice: the second press is your yes). At that
time it goes out to the places ticked under *Where*. Nothing is posted before
you press Schedule, and **Unschedule** takes it back while nothing has gone out.

- **The file**: edit on your laptop, then put the finished video in Google
  Drive, in the folder *kashishkapoor.com videos* → *Edited*, named after the
  planner video: the note's address plus `.mp4` or `.mov` (for example
  `foxconn-ai-servers.mp4`). The panel shows the exact name it waits for; a
  video with no note, or one that shares its note with another video, goes by
  its id instead. MP4 or MOV, vertical 9:16, under 300 MB (1080×1920 at about
  10 Mbps is plenty). Never into this repo.
- **Picking it up**: the posting job looks in the Edited folder every few
  minutes and links each file to its video by name (the newest one if there
  are several), and **Look in Drive now** looks at once. To swap the video, put
  the new file there with the same name. Taking a file out of the folder
  unlinks it. A scheduled video keeps the file it was scheduled with: to change
  it, unschedule first. Posting reads the video from Drive, so leave it there
  until it is out everywhere. The site only reads Drive (Google's
  `drive.readonly` access); it never changes or deletes anything there.
- **Captions**: one per place (YouTube title and description, Instagram,
  LinkedIn, X), with live counts. *Draft from the script* writes them with the
  first draft model; read them before you schedule.
- **When**: the video's *Goes out* day, at the time you set (India time,
  default 19:00). A scheduled video can't be dragged to another day until you
  unschedule it.
- **How each place gets it**:
  - *YouTube*: uploaded right away as private with a publish time; YouTube
    makes it public at the slot itself.
  - *Instagram, LinkedIn, X*: uploaded 90 minutes before, so processing is
    done, then posted at the slot by the posting job.
  - *Substack*: has no posting API. Download the video and copy a caption.
- **The posting job** runs every 5 minutes: a small Cloudflare Worker
  (`workers/video-timer`, deployed with the site from main) knocks on
  `/api/video-tick`. GitHub's own timer skipped most runs, so
  `.github/workflows/video-tick.yml` is now only for running the job by hand.
  The Worker gets `VIDEO_SECRET` from the GitHub secret, and the
  `CLOUDFLARE_API_TOKEN` needs the *Workers Scripts: Edit* permission.
- **If a post fails**, the panel says why and offers **Retry**. A post that
  failed *while posting* is never retried by itself, since it may have gone out:
  check the platform first. A post still not out 6 hours after its slot stops.
  When everything is out, the video's status becomes *Posted*.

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
2. **The job's key.** Make a long random string (40+ characters, for example
   `openssl rand -hex 32`). Add it twice with the same value:
   - Pages → Settings → Variables and Secrets → Production: `VIDEO_SECRET` (encrypted).
   - GitHub repo → Settings → Secrets and variables → Actions → New repository
     secret: `VIDEO_SECRET`.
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
6. Redeploy, open a video, and press *Connect* next to Google Drive, YouTube
   and Instagram.
7. **Google Drive** connects with the Google account that holds the
   *kashishkapoor.com videos* folder (your separate account), not your
   main one: on Google's screen, pick that account. Google warns that the app
   is unverified because it asks to read Drive; that's expected for your own
   project (*Advanced* → *Go to …*). The folder needs an *Edited* folder
   inside it. If you'd rather keep the videos in another account's Drive,
   share the *kashishkapoor.com videos* folder with the connected account (it
   only needs to view), and it is found the same way. If you rename or move
   the folder, the site finds it again by name.

## If something goes wrong
- **"Not signed in" / "login ran out":** reload the page; Access asks you to sign in again. Your draft is kept.
- **"GitHub refused the token":** the token expired. Make a new one (step 1) and update `GITHUB_TOKEN`.
- **"The site build failed":** open the log link. The live site is unchanged, because the check blocks bad deploys.
- **"This note changed since you opened it":** it was edited somewhere else. Open it again from All notes.

## For developers
- `npm test`: the note rules, the planner rules, the admin API (fake GitHub, fake KV, fake OpenRouter and Claude + real signed logins), the script checks, and the video calendar and posting job (fake Google Drive, YouTube, Instagram, LinkedIn and X).
- `npm run build && npm run check`: the build, and the deploy check (now also checks notes and both RSS feeds).
- `npm run import:linkedin -- Shares.csv [--write]`: import past LinkedIn posts as notes.
