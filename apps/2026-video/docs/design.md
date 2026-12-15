# 2026-video design

Agreed with the owner while planning issue #6 (December 2026). This is the
contract the code follows; change it here first.

## Who can do what

- **Login:** the shared event login: the `kss_auth` cookie on `kss-it.com`,
  login page on `login.kss-it.com/login`. Served at `video.kss-it.com`.
  The app never shows its own login form.
- **Viewers:** a logged-in user may watch a video when they share at least
  one **label** with it. Labels live in this app's own `video` database; one
  user can hold several labels. Users without a label see nothing.
- **Uploaders** (the admins): upload and delete videos, manage labels and who
  holds them, set quotas, read the viewing logs, and lift automatic blocks.
  The first uploader is added with `scripts/add-uploader.mjs` (below); after
  that, uploaders are managed from the web page.

## Admin pages (`/admin`)

Uploaders only; everyone else, logged in or not, gets a 404 so the pages'
existence isn't revealed. Every page checks this itself (`uploaderOrNotFound`)
and every server action in `app/admin/actions.ts` checks again, since actions
can be POSTed directly.

- `/admin/labels`: create labels, with how many users hold each.
- `/admin/labels/<id>`: add users by pasting usernames (spaces, newlines or
  commas; unknown ones are listed back and the rest still added), remove
  users, rename, delete (removes the label from everyone holding it).
- `/admin/videos`: every video with its status; `/admin/videos/new` uploads
  one; `/admin/videos/<id>` changes its title and labels or deletes it. Any
  uploader may edit or delete any video; its size counts against the
  uploader who uploaded it.
- `/admin/uploaders`: add uploaders, change quotas, remove uploaders. Shows
  the sum of all quotas against the 50 GiB video budget and warns past it.
  Nobody can remove themselves, and the last uploader can't be removed; the
  removal re-checks both under a row lock, so two uploaders removing each
  other at once leaves one.

Usernames are checked against `appdata.users` before they are stored (there
is no foreign key across the two databases). `created_by` records which
uploader added a label holder or an uploader.

## Databases

| Env var              | Database               | Used for                                  | Migrated by                       |
| -------------------- | ---------------------- | ----------------------------------------- | --------------------------------- |
| `DATABASE_URL`       | shared `appdata`       | checking the login session (read + renew) | `packages/db` only, never here    |
| `VIDEO_DATABASE_URL` | this app's own `video` | labels, uploaders (later videos, logs, …) | this app's migrator image (below) |

- Deploys: `Dockerfile.migrator` builds `2026-video/migrator`. The server
  (2026-server-ansible, `extra_dbs`) runs it against production on every
  deploy before the new container starts, and gives each PR preview its own
  empty `video` database built by that PR's migrator, so tables a PR adds
  exist in its preview. Migrations must stay additive: the old container
  runs on the new schema until the swap.
- Schema: `db/schema.ts`; migrations: `drizzle/`. After changing the schema,
  `VIDEO_DATABASE_URL=postgres://placeholder npm run db:generate -- --name <what>`.
- Usernames are `appdata.users.username`. There is no foreign key across the
  two databases, so the app checks a username exists in `appdata` before
  storing it.
- Permissions come only from the `video` database (`lib/access.ts`), never
  from `appdata` roles.

**First uploader**, once the account exists in the event login, with
`scripts/add-uploader.mjs`. It checks the account exists in `appdata`, then
adds it to `uploaders` (running it again changes nothing):

```bash
# from your checkout; finds the live container over ssh and runs there
node apps/2026-video/scripts/add-uploader.mjs <username> [--quota-gib 10]
# the preview of PR #N instead (only touches that preview's databases)
node apps/2026-video/scripts/add-uploader.mjs <username> --preview <N>
```

With no database env vars set, the script asks `ubuntu@kss-it.com` (or
`--ssh <user@host>`, or `$KSS_SSH`) for the running container (`video-blue` /
`video-green`, or `video-pr-<N>`), then sends itself over ssh on stdin and
runs inside it. With both `DATABASE_URL` and `VIDEO_DATABASE_URL` set it uses
those databases directly instead, which is how it runs in the container and
how to use it locally. A preview's `appdata` copy has every real username
(passwords removed), and login there goes through production, so use your
real account.

For that to work in the container, `next.config.ts` keeps `postgres` out of
the bundle (`serverExternalPackages`) so the image ships it in `node_modules/`.

**Running locally:** set both URLs (e.g. two databases on one local
Postgres), run `npm run migrate -w packages/db` against `appdata` and
`npm run db:migrate` here against `video`. Set `LOCAL_DEV_USER=<username>`
with `NODE_ENV=development` to skip the shared login.

## Uploads

The browser sends a file in 8 MiB pieces (nginx accepts 25 MiB per request):

1. `startUpload` (server action) checks the quota, the pending budget and free
   disk under one Postgres advisory lock, so two uploads started at once can't
   share the same room, then creates the `videos` row (`uploading`) and an
   empty `uploads/<id>.part`.
2. `PUT /api/uploads/<id>?offset=N` writes one piece. Pieces must arrive in
   order: a wrong offset gets 409 with the server's `receivedBytes`, which is
   also how the page resumes after a dropped connection (same tab only). Only
   the uploader who started it may send; others get 404. The proxy skips this
   path, since Next buffers a request body in memory for the proxy.
3. The last piece turns the video `queued` for the worker (step 4b).

An upload nobody sent a piece to for 24 hours is deleted the next time anyone
starts one, and so is any upload file over an hour old with no `videos` row
(left behind if deleting a file failed). A new upload's file is created
before its row, so a row is never visible without its file. Files live under `VIDEO_STORAGE_DIR`; with it unset, and always in
PR previews, uploading is switched off and the pages say so.

## Protection model

The real protection is the **per-viewer watermark**: every copy a viewer
receives carries their ID, so a leak (screen recording or extracted file) is
traceable. Everything else slows casual copying down or makes it visible.

- **Watermark:** burned into the video for each viewer (login ID + short
  session code, small, ~30% opacity), jumping to random positions every few
  seconds so cropping or masking one area does not remove it.
- **Encoding on demand:** chunks of a few seconds are watermarked only when a
  viewer requests them, then **cached per viewer and video**.
- **Encryption at rest:** converted videos and the per-viewer cache are both
  stored encrypted **per chunk** (seekable). A plain cache would let anyone
  who can read the disk leak footage that frames an innocent viewer.
- **Delivery:** chunks travel encrypted with short-lived per-session keys and
  are decrypted in a Web Worker. This only deters off-the-shelf downloaders;
  it is not DRM. No code obfuscation.
- **Logs:** every chunk fetch is logged per user and kept **30 days**.
- **Automatic blocks:** a suspicious pattern (fetching near the rate limit,
  everything in order with no player activity, several sessions at once,
  chunks with no player heartbeat) blocks the user from every video at once.
  Only an uploader can lift a block. Each block raises a warning on the admin
  page and in the server's existing Discord channel (warnings only).
- Signed short-lived chunk URLs, `Sec-Fetch-*` checks, one playback per user,
  per-session rate limit, `Cache-Control: private, no-store`.

## Encoding (measured on the production VPS, 4 vCPU / 3.8 GiB)

| Step              | Settings                                                 | Measured                             |
| ----------------- | -------------------------------------------------------- | ------------------------------------ |
| Upload conversion | libx264 veryfast CRF 22 → 480p / 720p / 1080p, `nice 19` | 4.22× (all cores, 1080p HEVC → 720p) |
| Watermark, normal | libx264 veryfast CRF 23, `nice 10`                       | 2.72× / core, ~0.8 Mbps              |
| Watermark, busy   | libx264 ultrafast CRF 28 (when viewer buffer < ~20 s)    | 5.71× / core, ~1.6 Mbps              |

- At most 3 watermark encoders and 1 upload conversion at a time; 1080p is
  limited to 2 concurrent viewers. Up to 10 concurrent viewers expected.
- Viewers choose 480p / 720p (default) / 1080p; no automatic switching.
- The original upload is deleted after conversion.
- Encoding runs in a separate worker container (queue in Postgres), so app
  deploys do not interrupt it and CPU/memory limits apply to it alone.

## Storage budget (first numbers, to be revisited)

The 196 GB disk had ~29 GB in use after pruning old Docker images, and the
server's health check warns on Discord at 85%. Superseded images pile up
again between prunes, so the budget leaves room for that.

- Converted videos: 50 GiB in total, split between uploaders as quotas
  (10 GiB each by default; editable on `/admin/uploaders`).
- Per-viewer cache: 25 GB, least recently watched evicted first.
- Uploads waiting for conversion: 15 GB, which is also the largest upload.
- Uploads are refused when the disk has less than 40 GB free.
- A video counts at its upload size while converting, then at its real
  converted size.
- Videos are not backed up; the master key lives in the ansible vault.

## Not yet

- iPhone support (needs `ManagedMediaSource`, iOS 17.1+) — planned later.
- Comments on moments in a video.
