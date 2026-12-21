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
- `/admin/videos`: every video with its status, each followed by its clips
  (切り出し); `/admin/videos/new` uploads one; `/admin/videos/<id>` changes
  its title and labels or deletes it, and for a converted video makes clips
  of it (see "Clips"). Any uploader may edit or delete any video or clip; a
  video's size counts against the uploader who uploaded it. Each video's
  and clip's page lists its last 10 playbacks (最近の視聴).
- `/admin/playbacks` (視聴記録): every playback of the last 30 days, newest
  first, 50 a page: start time, viewer, watermark code, what was played
  (marked 削除済み when gone; a clip with its source and range), sizes,
  pieces served / requests refused, last position, how it ended, device.
  Search by watermark code (exact, any case: read it off a leaked copy); it
  also finds playbacks that were served a cached piece carrying that code
  (a cached piece keeps the code of the playback that made it, and each
  request logs the code it delivered). Filter by viewer and by video (a
  video's filter includes its clips' playbacks, and works after it is
  deleted). `/admin/playbacks/<id>` shows one playback with every piece
  request it made, refusals included, 500 a page with the total.
- `/admin/uploaders`: add uploaders, change quotas, remove uploaders. Shows
  the sum of all quotas against the 50 GiB video budget and warns past it.
  Nobody can remove themselves, and the last uploader can't be removed; the
  removal re-checks both under a row lock, so two uploaders removing each
  other at once leaves one.
- `/admin/warnings` (警告; the nav shows how many are open, and the home and
  videos pages say so too): warnings and automatic blocks, newest first,
  open (未対応) / handled (対応済み) / all, filterable by viewer. Each shows
  the viewer, the rule, when, a one-line summary, the numbers behind it, the
  video, and the playbacks involved by watermark code, linking to
  `/admin/playbacks/<id>`. ブロックを解除 lifts a block, 確認済みにする
  closes a warning; both take an optional note and record who and when.
  `/admin/warnings/<id>` shows one (the Discord message links there). See
  "Warnings and blocks". A blocked viewer is marked ブロック中 wherever the
  playback records list them.
- `/admin/forensic` (流出の確認): send a leaked copy (≤ 4 GiB) and, optionally,
  which video it is; the worker finds whose playback it came from (see
  "Invisible mark"). Lists the last 30 days' checks; `/admin/forensic/<id>`
  shows one: the verdict, the video and time range, the viewers and
  playbacks scored with their confidence, linking to `/admin/playbacks/<id>`.

Usernames are checked against `appdata.users` before they are stored (there
is no foreign key across the two databases). `created_by` records which
uploader added a label holder or an uploader.

## Databases

| Env var              | Database               | Used for                                  | Migrated by                       |
| -------------------- | ---------------------- | ----------------------------------------- | --------------------------------- |
| `DATABASE_URL`       | shared `appdata`       | checking the login session (read + renew) | `packages/db` only, never here    |
| `VIDEO_DATABASE_URL` | this app's own `video` | labels, uploaders, videos, viewing logs   | this app's migrator image (below) |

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
3. The last piece turns the video `queued` for the conversion worker.

An upload nobody sent a piece to for 24 hours is deleted the next time anyone
starts one. The same sweep deletes stored files over an hour old that nothing
needs: an upload file whose video is gone, ready or failed, and a converted
folder whose video is gone (left behind if deleting a file failed). A new
upload's file is created before its row, so a row is never visible without
its file. Files live under `VIDEO_STORAGE_DIR`; with it unset, and always in
PR previews, uploading is switched off and the pages say so.

## Storage layout

Under `VIDEO_STORAGE_DIR` (`/app/files` in both containers, host
`/srv/app-files/video`), paths built only by `lib/video-layout.ts`:

```
uploads/<id>.part             upload arriving or waiting; deleted once converted
work/<id>/<quality>/          worker scratch: PLAINTEXT pieces, deleted as they
                              are encrypted; the whole work/ is wiped on start
videos/.<id>.partial/         encrypted output being written (wiped on start)
videos/<id>/<quality>/NNNNN.seg   the video: one encrypted piece per ~4 s
cache/<id>/<viewer>/<q>-<n>-<mode>.c   a viewer's watermarked piece, encrypted
forensic/<id>.part            a leaked copy sent for checking; deleted once
                              checked, or after a day if its upload is never
                              finished (a complete one waits for the worker)
```

`<quality>` is the picture's shorter side (480 / 720 / 1080). Everything is
owned by uid 1001 (app and worker), directories 0700, files 0600.

## Conversion worker (`worker/`, image `2026-video/worker`)

A long-running Node process in its own container (`Dockerfile.worker`: Node
24 + Alpine's ffmpeg, uid 1001, under `tini`). It runs the TypeScript as is
with Node's type stripping, so there is no build step: the worker and the
code it shares with the app (`lib/video-layout.ts`, `lib/video-crypto.ts`,
`lib/forensic-mark.ts`, `lib/forensic-detect.ts`, `lib/forensic-result.ts`,
`lib/play-plan.ts`, `lib/clip.ts`, `lib/play-token.ts`, `lib/format.ts`;
each listed in `Dockerfile.worker`; `lib/forensic-rules.ts` is app-only) use only erasable
TypeScript, Node built-ins and relative `.ts` imports, no `@/` alias or
`server-only`. Env: `VIDEO_DATABASE_URL`, `VIDEO_STORAGE_DIR` (default
`/app/files`), `VIDEO_MASTER_KEY`, and optionally `VIDEO_WORKER_THREADS`
(default 2; set it to the container's CPU limit), `VIDEO_CACHE_BYTES`,
`DISCORD_WEBHOOK_URL` and `VIDEO_PUBLIC_ORIGIN` (see "Warnings and
blocks"). It refuses to start without the first three or with a master key
that isn't base64 of 32 bytes.

ffmpeg sizes its thread pools from the host's cores, not the container's CPU
limit, and each thread holds frames: unpinned, a 20 s 4K60 HEVC clip peaked
at 1.5 GiB on a 16-core test host. Decoder, filters and every encoder are
therefore pinned to `VIDEO_WORKER_THREADS`, which brought that clip to
~540 MiB and roughly tripled throughput (measured with `--cpus 2`).

- **Queue:** every 5 s it claims the oldest `queued` video with
  `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED LIMIT 1)`, setting
  `converting` and counting `attempts`. One video at a time. Only one worker
  runs, so on start anything still `converting` was interrupted: it goes back
  to `queued`, and `work/` and partial output are wiped. A stop (SIGTERM, e.g.
  a redeploy) kills ffmpeg and requeues the video without counting the try.
- **Probe:** `ffprobe`; no readable file or no video stream → `failed` at
  once with a Japanese reason (no retries). Phone videos' rotation is honoured
  (sizes are measured as displayed).
- **Encode:** one `nice -n 19 ffmpeg` run decodes once and writes every size:
  480p / 720p / 1080p, skipping sizes above the source (a source under 480
  keeps its own size, rounded to even), libx264 veryfast CRF 22 with a
  bitrate cap per size (1.5 / 3 / 6 Mbit/s), High profile, yuv420p, AAC 128k
  stereo, metadata stripped. Keyframes are forced every 4 s and scene-cut
  keyframes are off, and the segment muxer cuts at those keyframes, so every
  piece is ~4 s and decodes on its own.
- **Piece format: MPEG-TS.** Each piece is a complete, self-contained file
  (no shared init segment), so step 5 can hand one piece to ffmpeg, burn the
  watermark in and send the result without touching its neighbours, and an
  encrypted piece maps 1:1 to a fetchable chunk. Timestamps run on across
  pieces, so pieces played in order line up. Playback's watermark re-encode
  emits fMP4 for the browser (see "Watching"), so the stored form stays the
  simple one. The overhead of TS over
  fMP4 (~2–5%) is accepted for that.
- **Encryption** (`lib/video-crypto.ts`): each video gets a random 32-byte
  data key, stored in `videos.wrapped_key` AES-256-GCM-encrypted with
  `VIDEO_MASTER_KEY` (additional data: the video id). Each piece is
  AES-256-GCM-encrypted with the data key and a fresh random 12-byte nonce;
  the additional data is `kss-video:segment:<id>:<quality>:<n>`, so a piece
  moved to another video, size or position fails to open. File layout:
  `nonce(12) | ciphertext | tag(16)`. Plaintext exists only in `work/<id>`,
  and each plain piece is deleted as soon as it is encrypted.
- **Result:** `videos.renditions` (jsonb) lists each size with its width,
  height, encrypted bytes and the duration of every piece, in order;
  `duration_seconds`, `stored_bytes` (encrypted bytes on disk, which is what
  the quota counts), `converted_at`. The output is written to
  `videos/.<id>.partial/`, renamed to `videos/<id>/`, and only then
  `UPDATE … SET status = 'ready' WHERE status = 'converting' RETURNING`; the
  upload is deleted after that.
- **Failures:** an error is retried (back to `queued`) up to 3 attempts, then
  `failed` with the reason. A failed video keeps nothing on disk and counts
  nothing against the quota.
- **Deleted while converting:** the worker checks every 5 s and kills
  ffmpeg if the row is gone; the final update matches nothing either way, and
  the worker deletes everything it wrote. The app's delete also removes
  `videos/<id>/` and partial output.

## Watching (step 5a)

`/` lists the videos the viewer may watch (a shared label; uploaders see
every ready video); `/watch/<id>` plays one. Uploaders also get the same
player as a preview on `/admin/videos/<id>`: it is a real playback, with
their ID burned in and logged like anyone else's.

**Where the watermark is made.** In the app container itself
(`apps/2026-video/Dockerfile`: the root recipe plus Alpine's `ffmpeg` and
`font-dejavu`), not the worker: a piece is needed within a second or two of
the request, and a queue round trip through Postgres would add to that. At
most **3 encoders** run per container (`Slots` in `lib/play-plan.ts`); a
request waits up to 20 s for one, then gets 503 and the player retries.
Each encoder is `nice -n 10`, one thread (two for 1080p), decoder pinned too.

**One piece, start to finish** (`GET /api/play/<playback>/piece?q&i&t`):

1. Refused unless `Sec-Fetch-Site: same-origin` (a missing header is refused
   too), the ticket `t` is valid, the logged-in user owns the playback, the
   playback is still open, the user may still watch the video, and the piece
   exists. Then the limits: 45 pieces a minute and 2 at once per playback.
   Last, the piece is admitted in the database: the playback must still be
   open (it may have been replaced meanwhile), and a 1080p piece needs a
   **1080p reservation** (below). Only then does any cache or encoder work
   start.
2. The per-viewer cache is checked; on a hit the cached piece is used.
3. Otherwise the stored piece is decrypted in memory (never written plain)
   and piped through one `ffmpeg`: MPEG-TS in, the moving watermark drawn,
   libx264 out (normal: veryfast CRF 23; **fast**: ultrafast CRF 28 when the
   player has less than 20 s buffered), audio copied, fMP4 out on stdout.
4. The result is written to the cache (encrypted, below) and sent encrypted
   with the playback's delivery key. Every request from a logged-in user,
   refusals included, is a row in `piece_fetches`.

**1080p reservations.** At most 2 playbacks hold one. A playback holds one
while it is open, on 1080p and seen (piece or heartbeat) within 45 s.
Starts at 1080p and switches up to 1080p check and take a reservation under
one Postgres advisory lock, so concurrent ones cannot overshoot; a start
does not count the user's own playback it is about to replace. A playback
keeps its reservation while it stays active (a paused player's heartbeats
keep it); one silent for longer has lost it, and its next 1080p piece is
admitted again (a heartbeat does not revive it). Switching down keeps the
reservation until the first smaller piece is served. With no room a start
opens at 720p with a notice, and a switch up gets 429 and the player goes
back down.

**fMP4 timing.** Each response is a self-contained fMP4 (init + one
fragment) that keeps the stored timestamps (`-copyts -avoid_negative_ts
disabled`, movflags `frag_keyframe+empty_moov+delay_moov+default_base_moof
+frag_discont+negative_cts_offsets`): `tfdt` carries the piece's real place
on the timeline, so pieces can be appended in any order (seeks) and line up.
The stored timeline starts at ~1.4 s (MPEG-TS), so the start response sends
each size's `offset` (piece 0's start, probed once per size and remembered)
and the player sets `timestampOffset = -offset`. `delay_moov` is needed for
Chrome: without it the AAC config copied out of the TS is missing from the
init segment and the append fails.

**Tickets and keys** (`lib/play-token.ts`; every key is derived from
`VIDEO_MASTER_KEY` with HMAC-SHA256 and a purpose label, nothing new to
store):

- `POST /api/play` opens a playback (`playback_sessions`) and ends the
  user's other open playbacks (`replaced`: their next request gets 409 and
  the old tab says why). A user's starts are serialized with an advisory
  lock, and a partial unique index allows one open playback per user. It returns the playback id, the delivery key, a
  ticket, and for each size its piece start times and offset.
- A **ticket** is `<expiry>.<HMAC(playback id, expiry)>`, valid 90 s. The
  player's heartbeat (`POST …/beat`, every 15 s, with position, buffered
  seconds and playing state) returns a fresh one, so a copied piece URL stops
  working within 90 s and a player that stops beating stops getting pieces.
  A heartbeat for a playback that has ended (also one replaced while it was
  in flight) gets 409 and no ticket.
- The **delivery key** is `HMAC(derived key, playback id)`: a different
  AES-256-GCM key per playback. Pieces are sent as `nonce | ciphertext | tag`
  with additional data `kss-video:delivery:<playback>:<q>:<n>`. Only the
  player's Web Worker (`components/player/piece-worker.ts`) holds the key and
  the ticket; the page gets decrypted bytes for MSE. This only stops
  off-the-shelf downloaders (as agreed): the key is in the browser.
- The **watermark** is `<login ID> <code>`, where the code is 6 random
  Crockford base32 characters per playback, stored on the playback and on
  each logged fetch. Text height is 1/30 of the picture, white at 30% with a
  30% black outline. Its position jumps every 3 s along a path seeded per
  playback (`HMAC(derived key, playback id)`), so two viewers' copies differ.

**Per-viewer cache.** `cache/<video>/<viewer>/<q>-<n>-<mode>.c`, where
`<viewer>` is an HMAC of the login ID (no usernames on disk). Each file is
AES-256-GCM with a key derived for the cache and additional data naming the
video, viewer, size, piece and mode; inside, a small header records the
watermark code burned in, which is what the log records on a cache hit. A
hit refreshes the file's time; either mode satisfies a request. The worker
(every 10 min, `worker/housekeeping.ts`) evicts least recently watched files
down to 90% of `VIDEO_CACHE_BYTES` (default 25 GB) and drops the cache of
videos that are gone or no longer ready. Deleting a video removes its cache.

**Logs.** `playback_sessions` (one row per playback: user, video, code,
size, user agent, heartbeats, last position, why it ended) and
`piece_fetches` (one row per piece request from a logged-in user: status,
why it was refused, cache hit, mode, code, bytes, time taken, and since 0005
the piece's place on the viewer's timeline, the position the player last
reported and how old that report was). The playback and video are empty
when the request named none of the user's playbacks, and size and piece
when they were missing or out of range (those get 400). The worker deletes
rows older than 30 days. Step 6 reads them for warnings and automatic
blocks; uploaders read them on `/admin/playbacks`.

The records outlive the video: deleting a video or clip keeps its playbacks
for the full 30 days (`playback_sessions.video_id` is `on delete set null`
since 0004, `piece_fetches` has no foreign keys). Each playback keeps a
snapshot taken when it starts: the video's id (`played_video_id`, no foreign
key) and title, and for a clip its source's id and title and its range. Why
a playback ended: `replaced` (the user started another), `deleted`,
`changed` (clip range), `blocked` (step 6); one with none just stopped being
heard from.

**Player** (`components/player/`). A native `<video controls>` fed by MSE.
It keeps 30 s buffered ahead, one request at a time, drops what is more than
30 s behind, follows seeks, and on a size change clears the buffer and
refetches from the playhead. Pieces are always appended whole.

**iPhone** (`lib/media-source.ts`). iPhones have no `MediaSource`, only
Apple's `ManagedMediaSource` (iOS 17.1+, in every iPhone browser): the same
API, so the same encrypted, watermarked pieces play through the same player.
Browsers with the ordinary one keep it. What differs:

- The system may drop buffered data whenever it needs the memory. The player
  notices a piece missing its middle or end and fetches it again; when data
  it had not reached yet was dropped, it halves how far ahead it buffers (30 s
  down to 12 s), so it isn't fetched over and over. A piece that doesn't fit
  is retried with the usual back-off, not at once.
- The source only opens with remote playback turned off, so there is no
  AirPlay (that would need a plain address to the video anyway).
- The system's hints about when to download (`startstreaming` /
  `endstreaming`) are not followed: they only save battery, and refilling
  from a low buffer would get the fast encoder's lower quality.
- Older iPhones are told to update. A plain HLS stream would work there, but
  it would give up the per-playback encryption.

**Previews and setup.** Playback needs `VIDEO_STORAGE_DIR` and
`VIDEO_MASTER_KEY`; PR previews get neither, so the player shows why it is
off (`playbackSetup()` in `lib/playback.ts`) instead of failing.

## Clips (切り出し, step 5b)

A whole video is often shared with a few people first, then parts of it with
the people who appear in them. A clip is a time range of a converted video,
with its own title and labels; it is not a new upload or conversion.

- Stored as a row in `videos` with three additive columns: the source video,
  start and end (seconds). Labels, listing, title edits and deletion reuse
  what videos already have. A clip uses no disk and counts nothing against
  any quota. Clips of clips are not allowed.
- Viewers with a clip's labels see it as a video of its own and can play only
  its range: the server serves only the pieces overlapping it and refuses the
  rest. Viewers of the whole video still see the whole video.
- Cuts are **exact to the second**: the per-viewer watermark step re-encodes
  each piece anyway, so it also trims the first and last piece. Nothing
  outside the range reaches a clip viewer, which matters when the boundary
  is between two people.
- **Any uploader** can create, edit and delete clips (as with videos).
  Deleting a video deletes its clips; the delete button says how many.
- Times are chosen with a preview player on the video's admin page (set
  start / end at the current position) and can be typed as `mm:ss`.

**How it is built.**

- Columns `videos.source_video_id` (cascade), `clip_start_seconds`,
  `clip_end_seconds` (migration 0004; a check keeps all three null or a
  valid range). A clip row is `ready` at once with `stored_bytes` 0 and its
  own `duration_seconds` (end − start); its upload columns copy the
  source's. The worker never sees it (never queued); the orphan sweep and
  the cache trim treat its id like any ready video's (it has no folder).
- `playableVideo` resolves a clip to its source's renditions and data key
  (`mediaId`), checked against the clip's own labels. The source must still
  be ready.
- `plannedPieces` (`lib/clip.ts`) maps the clip onto stored pieces. Middle
  pieces are served as they are. Around each cut, stored pieces within 0.5 s
  of it (`CUT_MARGIN_SECONDS`) are concatenated and encoded together: the
  segment list's times can be ~0.1 s off the real frames, and this way no
  frame at a cut is missed. The player sees only these pieces, on the clip's
  own timeline (0 to its length); asking for any other index is a 404,
  logged like other refusals.
- The cut is `trim`/`atrim` in the watermark encode, on the stored timeline
  (`offset` + the clip time, less 1 ms for timestamp rounding). With a cut
  the sound is re-encoded (AAC 128k) instead of copied; untouched pieces
  still copy it. The player sets `appendWindowEnd` a little past the length
  so nothing after the end plays (the server already cut it).
- Clip times are the times the player shows. The player counts from the
  stored sound's start, which is ~22 ms before the first picture (the AAC
  encoder's priming), for whole videos and clips alike; so a cut at 7.5 s
  starts at the frame the preview shows from 7.5 s.
- The cache is per clip (`cache/<clip>/…`), and its additional data binds
  the clip's range: after a range change, pieces cut for the old range no
  longer open (and the folder is removed).
- Changing a clip's range ends its open playbacks (`changed`: the player
  asks to reload); a title or label change does not. Times are typed and
  shown to the millisecond; a time sent back as the form showed it keeps
  the stored value (which may have a sub-millisecond part, e.g. an end at
  the source's length), so saving only the title never moves the range.
  The range is checked in whole milliseconds after the end is capped to
  the source's length: at least 1 s.
- Deleting a video ends the open playbacks of it and its clips (`deleted`,
  in the same transaction as the delete): their next request or heartbeat
  gets 409 and the player says the video was deleted. Then its files and
  every clip's cache are removed.

## Protection model

The real protection is the **per-viewer watermark**: every copy a viewer
receives carries their ID, so a leak (screen recording or extracted file) is
traceable. Everything else slows casual copying down or makes it visible.

- **Watermark:** burned into the video for each viewer (login ID + short
  session code, small, ~30% opacity), jumping to random positions every few
  seconds so cropping or masking one area does not remove it.
- **Invisible mark:** the same session code, hidden in slow brightness
  changes across the whole picture, survives covering the text, cropping,
  re-encoding and (often) filming the screen; `/admin/forensic` reads it.
  See "Invisible mark".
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
  page and in the server's existing Discord channel (warnings only). Details
  in "Warnings and blocks".
- Signed short-lived chunk URLs, `Sec-Fetch-*` checks, one playback per user,
  per-session rate limit, `Cache-Control: private, no-store`.

## Warnings and blocks (step 6)

The worker watches the viewing log and raises **warnings** (shown on
`/admin/warnings` and sent to Discord) and, for strong or repeated
patterns, **automatic blocks**: a blocked user can't watch any video until
an uploader lifts it. A wrong block of a real viewer during the festival
costs more than a late one, so every threshold is set against the worst the
real player can do (2× speed, seeking, quality changes, a background tab,
a laptop waking up), each rule warns well before it blocks, and anything a
person might plausibly do only ever warns. The watermark stays the real
protection; blocks stop naive downloading early.

**Where it runs.** In the worker (`worker/alerts.ts`), every 20 s
(`VIDEO_DETECT_MS`), over the last 30 minutes of `piece_fetches` and
`playback_sessions`, read in one snapshot. Not inline in the routes: the patterns span minutes
anyway, the app runs as two blue/green containers with their own memory
(the per-playback limiter lives in each), and one loop over the database
sees everything in one place, survives app deploys and keeps the routes
fast. The routes only log (each refusal with its reason; each request at
the time it arrived, not when its piece was ready) and enforce. Discord
messages go out on a separate timer, so a slow webhook never delays
detection.

**Rules** (`lib/alert-rules.ts`, `worker/detect.ts`, unit-tested in
`worker/detect.test.ts` with a simulation of the real player). Counts are
per user; "pieces" are ~4 s each.

| Rule (`rule`)                                                                                                                                                       | Warn                                                         | Block                                                                                 | Why it's safe for real viewers                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Faster than playback, in order (`fast-run`): the longest run of consecutive pieces of one video, fetched in order (across restarts), covering M s of video in W s   | M ≥ 240 and M ≥ 2.5 W + 60                                   | M ≥ 600, same speed, and ≥ 50% of the run's pieces fetched with no player behind them | The player keeps 30 s ahead and plays at most 2×: M ≤ 2 W + 30. The rate limit allows ~3×. A skimmer jumping past the buffer breaks the run.                                                                                                                                                                              |
| No heartbeat (`no-heartbeat`): pieces of one playback that has never sent a heartbeat                                                                               | ≥ 15 pieces, playback ≥ 45 s old                             | ≥ 30 pieces, ≥ 60 s old                                                               | The player beats every 15 s from its start; the count is taken against the heartbeats so far, so it never fires before the first one is due.                                                                                                                                                                              |
| Sparse heartbeats (`sparse-heartbeat`): heartbeats sent while the playback was fetching (the counter's growth over the requests that log it; older rows: the total) | fetching for ≥ 5 min with fewer than one heartbeat per 2 min | never                                                                                 | A throttled background tab beats once a minute.                                                                                                                                                                                                                                                                           |
| Rate limit (`rate`): refused by the 45-a-minute limit                                                                                                               | ≥ 150 in 5 min                                               | ≥ 400 in 5 min                                                                        | The player waits ≥ 1 s after each refusal: 300 in 5 min at the very most, and only by seeking nonstop.                                                                                                                                                                                                                    |
| In parallel (`parallel`): more than 2 requests at once                                                                                                              | ≥ 3 in 10 min                                                | ≥ 20 in 10 min                                                                        | The player asks one at a time.                                                                                                                                                                                                                                                                                            |
| Forged ticket (`ticket-forged`): bad signature or shape                                                                                                             | ≥ 1 in 10 min                                                | ≥ 5 in 10 min                                                                         | The player only sends the tickets it was given.                                                                                                                                                                                                                                                                           |
| Expired tickets (`ticket-expired`)                                                                                                                                  | ≥ 20 in 10 min                                               | never                                                                                 | One after sleep is normal; the player renews and goes on.                                                                                                                                                                                                                                                                 |
| Not a browser (`forbidden`): no `Sec-Fetch-Site` header at all                                                                                                      | ≥ 1 in 10 min                                                | never                                                                                 | The player can't even start without the header. Warning only, and not counted by `combined`: an old browser sent here by another site would look the same. Requests another site sends a browser here with (`Sec-Fetch-Site: cross-site`, carrying the viewer's cookie) are logged as `cross-site` and count for nothing. |
| Probing (`probing`): 400s and 404s (no such piece or playback)                                                                                                      | ≥ 5 in 10 min                                                | ≥ 30 in 10 min                                                                        | The player never sends a 400 and stops at the first 404.                                                                                                                                                                                                                                                                  |
| Restarts (`starts`): playbacks started                                                                                                                              | ≥ 20 in 10 min                                               | ≥ 60 in 10 min                                                                        | One per page load; each start resets the rate limit, which a script restarting to dodge it would need.                                                                                                                                                                                                                    |
| Devices (`devices`): different User-Agents among playbacks started                                                                                                  | ≥ 3 in 30 min                                                | ≥ 5 in 30 min                                                                         | Phone, laptop and a school PC is three; five is a shared account.                                                                                                                                                                                                                                                         |
| Several warnings (`combined`)                                                                                                                                       | —                                                            | 3 different rules warned within 30 min (`forbidden` not counted)                      | Each alone is weak; together they are not.                                                                                                                                                                                                                                                                                |

"No player behind it" (`playerless`): no heartbeat for over 45 s; none yet
on a playback over 45 s old (or one that still has none); or the piece is
more than 120 s + 2 × (seconds since the heartbeat) ahead of the position
the player last reported. A tool that fakes the heartbeat and its position
well enough gets only the `fast-run` warning; the watermark covers that.

**Recording.** One open alert per user and rule (`alerts`, partial unique
index); while the pattern goes on it is updated (numbers, last seen), and a
warning that grows into a block is raised to `block` on the same alert.
A block inserts `viewer_blocks` (one active per user) and ends the user's
open playbacks with `blocked`, in one transaction under the same per-user
advisory lock `openPlayback` takes, so no playback can start in between.
What an uploader has dealt with doesn't count again: after a lift or an
acknowledgement, only the user's log after that moment is read, so lifting
a block doesn't re-block at once on the same evidence. The user's latest
lift/acknowledgement time is read with the evidence and again under the
lock before recording; if it changed in between, the finding is dropped
(the next round reads the evidence afresh).

**Uploaders are never blocked automatically**: what would block them is
recorded as a warning (marked so). Whether someone is an uploader is read
under the per-user lock, which granting uploader rights (the admin page and
`scripts/add-uploader.mjs`) takes too, so a grant and a block decision
can't cross. They manage everything, a block must
never lock the admins out, and another uploader can remove a compromised
one. Blocks only ever affect watching: `/admin` stays reachable regardless.

**Effect.** From the next request: `POST /api/play` answers 403 `blocked`
(checked before any work and again inside `openPlayback`'s lock), and an
open playback's piece and heartbeat requests answer 409 `blocked` (it was
ended). The player shows 「不審な再生が検出されたため、現在すべての動画を
再生できません。映像配信委員会に連絡してください。」, and the home and
watch pages show the same notice instead of a player.

**Lifting and acknowledging** (`app/admin/warnings/actions.ts`, uploaders
only, under the same per-user lock): lifting sets `lifted_at/by/note` and
acknowledges the user's open alerts with it; 確認済み sets
`acknowledged_at/by/note` on a warning (a block is closed only by lifting
it). Each also logs a JSON line (`block lifted` / `alert acknowledged`).

**Discord** (`worker/notify.ts`). The worker posts to
`DISCORD_WEBHOOK_URL` (the server's existing alert channel; notifications
only, nothing is read back). Unset (PR previews, local runs): nothing is
sent, one log line says so, and due alerts are marked done so they don't
pile up. Each message: 自動ブロック or 警告, the rule, login ID, video title,
the summary, the time in Asia/Tokyo and, with `VIDEO_PUBLIC_ORIGIN` set, a
link to `/admin/warnings/<id>`. No IPs or secrets; `allowed_mentions` is
empty, link previews are off, and titles are escaped so they can't ping or
format anything.

- A block, new or raised from a warning, is sent at once. A new warning
  waits a minute first, so one that turns into a block straight away (a
  script) is one message. An alert whose main number has grown since the
  last message (`alerts.notified_counts`) is re-sent ("続いています"), at
  most every 10 min per user and rule; warnings of the same user and rule
  wait out those 10 minutes.
- At most 10 posts per 10 minutes in all, counted per post
  (`alert_notifications`, kept a day). With more due than slots left, the
  last slot goes to one summary of the rest (how many, how many users, how
  many blocks, with the list's link); with none left, everything waits.
- Each post asks Discord to confirm it stored the message (`wait=true`),
  tries 3 times with a 5 s timeout (honouring Discord's `retry_after`); an
  alert is given up after 5 failed rounds, logged. A failure never affects
  blocking: the block is committed first, and sending runs on its own
  timer. Blocks are picked before warnings. An alert raised to a block
  while its warning was being posted stays pending, so the block is still
  sent (exactly once).

**Retention.** Active blocks and open alerts stay until an uploader handles
them; handled ones (lifted blocks, acknowledged alerts) are deleted 30 days
after handling, with the logs (`worker/housekeeping` round). An alert keeps
the playback ids and codes it was raised on; the playbacks themselves go
after 30 days like all logs, and the page then says so.

## Invisible mark (forensic watermark)

The visible text can be covered, blurred or cropped away. Every per-viewer
piece therefore also carries the playback's code as an invisible pattern of
slow brightness changes over the whole picture, and `/admin/forensic` (or
the worker's command line) reads it back from a leaked copy. Code:
`lib/forensic-mark.ts` (payload and ffmpeg filter), `lib/forensic-detect.ts`
(the detector, pure and unit-tested), `worker/forensic.ts` (decoding with
ffmpeg), `worker/forensic-jobs.ts` (candidates, queue), `worker/forensic-cli.ts`.

**What is embedded.** The 6-character code (30 bits) + CRC-12 (poly 0x80F)

- 6 zero tail bits, convolutionally coded (rate 1/2, K = 7, generators
  171/133 octal) into 96 bits. Each ~4 s stored piece carries 8 of them, one
  per smooth pattern cos(πu·x)·cos(πv·y) for (u, v) = (1,0) (0,1) (1,1) (2,0)
  (0,2) (2,1) (1,2) (2,2): pattern j of stored piece n carries coded bit
  37·(8n + j) mod 96, so any 12 consecutive pieces (48 s) hold all 96. Each
  pattern's sign is also flipped by a secret bit, HMAC(deriveKey(master,
  "forensic-mark"), video, piece): without the master key nobody can tell what
  a piece carries, and an unmarked copy looks like random signs to the
  detector. Bits follow the stored piece index, not the viewer's: a clip's
  pieces carry the same bits as the source's, and a cached piece (made for an
  earlier playback of the same viewer) carries that playback's code, which
  `piece_fetches.watermark_code` records.

**How.** Inside the per-viewer encode (`pieceEncodeArgs`' `mark`), after a
clip's cut and before the visible text, so the text isn't marked and the
filter's clock is the stored one (`-copyts`):

```
split → copy shrunk to 32×18 (area: each cell's mean luma), 16-bit
      → geq: Σ ±amp·pattern_j × fade(T) × lumaWeight(cell)
      → bilinear up to the frame size, dithered to 8 bits
      → added to the luma (blend grainmerge); chroma untouched
```

- Amplitude: the sum is scaled so its strongest point is **3 luma levels**
  (each pattern ~0.5–0.9 levels).
- `lumaWeight`: half strength on black, full from level 64, fading to 0
  above 235 (no clipping in highlights).
- Fade: a raised cosine over **1 s** at each end of the piece, 0 at the
  boundaries, so pieces of different codes (cache) join without a jump and
  nothing flickers.
- Measured visibility (720p, mark alone before x264, 4 pieces incl. the
  dark scene): max |Δ| 2–4 levels, mean |Δ| 0.51–0.62, PSNR 48.7–50.6 dB,
  ~50% of pixels unchanged. The dither turns the 1-level steps that 8-bit
  rounding drew as contours in dark flat areas into fine noise; at 8×
  contrast the dark scene shows a level offset, no bands or rings.
- After the viewer's x264 (CRF 23) about 0.8 levels per pattern survive
  at full strength (0.55 in the dark scene).
- Cost: +9–15% wall time per piece (480p 669 → 769 ms, 720p 1436 → 1566 ms,
  1080p 1255 → 1368 ms per 4 s piece, this dev machine, quiet run; a busy
  rerun gave +13%). Only the 32×18 grid is computed per pixel.
- `VIDEO_FORENSIC_MARK=off` (app env) leaves it out of newly made pieces.
- Never a reason to fail a piece: if the mark can't be built (the size's
  timing unreadable) or the marked encode fails (not by timing out), the
  piece is made once more without it, logged, and not cached (the next
  request tries again).

**Detecting.** The worker (or the CLI) decodes the leak once with ffmpeg
(256 wide at 10 Hz, only the first **15 minutes**; every frame is also
shrunk to 96×54 for placing, every other one kept for measuring) and its
sound (mono 8 kHz), and each candidate video's smallest stored size and
sound, decrypted in memory:

1. _Which video and where_ (`lib/forensic-align.ts`, pure and unit-tested).
   The old placement (4×4 brightness over the whole leak, best z per
   video) put real screen recordings of a fixed-camera rehearsal at the
   wrong video and minute: a still room looks the same at every moment.
   Now:
   - **Sound first.** 16 log-spaced bands (150–3800 Hz, FFT 512, 50 Hz)
     of each video's and the leak's sound, each band's changes at unit
     spread over ±1 s (so volume, a phone's room echo and its narrow band,
     resampling and re-encoding don't matter), 10 Hz for searching.
   - **The picture's movement**, when there is no sound, it is silent, or
     the sound doesn't settle it (another soundtrack, music played twice):
     coarse features per 0.1 s (4×4 brightness, 3×3 and overall movement =
     mean |change| since 0.1 s before, log, each standardised over ±2 s, so
     a still background counts for nothing and the performers' movement
     carries it), the leak read in three framings (all of it, the centred
     80% and 62%: a player in a window, a filmed screen). The best videos
     (≤ 6) then each get the leak's geometry fitted (step 2 below, at that
     place) and are searched again on a 6×4 grid over **the video's own
     picture** (brightness and movement, the leak warped onto it): a
     tenth of a second, and a video whose picture this isn't fits nowhere
     in one stretch.
   - **Search:** 10 s windows of the leak, normalised cross-correlation
     (FFT) against every video, peaks per window as a robust z. A
     hypothesis (video, offset) is supported by a window at z ≥ 6 and
     ≥ 60% of that window's best; greedily the hypothesis most windows
     support, then the one most of the rest support, … (≤ 4 parts: a
     cut-together leak; a later part stays in a video already chosen when
     that video has it about as well); still/quiet windows between or
     next to two of one hypothesis take it. A single window needs z ≥ 12.
     Hypotheses as good on the same windows (≥ 80% of their mean z) are
     kept as **lookalikes**: the same footage in another video (a
     run-through and the song's own video, a clip's source) or a repeated
     chorus. Sound offsets are refined to 20 ms on the 50 Hz features.
   - **Choosing.** Up to 6 places from the sound (its lookalikes
     included) and, when those settle nothing, up to 6 more from the
     picture (ranked by their longest stretch and the warp's fit)
     are measured on the leak's first minute (steps 2–4) and scored
     against their candidates. The mark decides when it can: the right
     (video, time) is the one where some logged viewer's code fits far
     better than chance; at a wrong place the signs are random (another
     video or piece has other secret signs). The false-match bound counts
     every candidate of every place tried, so trying several places
     can't make a match out of chance. Without a match, the place the
     sound placed clearly, or whose movement placed ≥ 30 s in one stretch,
     and where the picture fits (below) is taken; the chosen place is then
     measured over the whole leak.
   - **Picture check** at the place: the leak's frames must be the
     original's at those moments (median robust R² ≥ 0.45), and a moving
     picture must fit them better than ±1.5 s / ±3 s away (margin ≥
     0.0005: right places measured +0.0008 on a nearly still stage,
     +0.02 filmed, +0.13–0.4 with lots of movement; a filmed gym leak at
     wrong places −0.002 to −0.008). A constant shift of ±0.2/0.4 s is
     taken when the picture prefers it (sound and picture recorded
     apart). 10 s stretches where the leak stands still while the
     original moves (a frozen frame padded in) are not measured.
   - **Confidence** (`video.placement`, shown on /admin/forensic and by
     the CLI): found by sound or by the picture's movement; _sure_ when the
     mark confirms it, or when it was placed clearly, the picture fits and
     no lookalike fits as well. Otherwise the result still names the best
     place but says it is unsure and why (another video has the same
     footage and the mark didn't decide; the picture doesn't fit; few
     clues), and lists the lookalikes.
   - Per-video features are cached in the worker (≤ 256 MB, ~3.6 kB per
     second of video, so ~19 h of video; `VIDEO_FORENSIC_INDEX_BYTES` lowers
     it, for tests) and rebuilt after a restart. A check keeps what it uses
     even if the cache drops it meanwhile.
2. _Where the picture is in the frame:_ a homography (8 parameters), from a
   coarse grid of sizes (1, 1.12, 0.9 … 0.6) and shifts (±8%), refined by
   Levenberg–Marquardt on 16 pairs of 25-frame averages at blur 4 → 2 → 1.
   Handles crops, letterboxing, a filmed screen's keystone.
3. _Per frame:_ the leak warped onto the original's 128-wide grid is fitted
   as a cubic of the original's brightness (gamma, exposure, contrast) plus
   the 8 patterns weighted like the embedder; points off by > 3σ (text,
   boxes, logos drawn over) are dropped and the frame is dropped if the fit
   explains < 50%. A filmed screen's vignetting is a gain per point,
   estimated over all frames when the leak spans ≥ 8 pieces.
4. _Per piece:_ the fade-weighted sum of each pattern's strength.
5. _Candidates:_ every playback of that video or its clips in the viewing
   log, and every viewer with the codes their pieces were actually served
   (several, when cached pieces were older). Score S = Σ chip × strength;
   the chance that random signs reach S is computed exactly (≤ 128 terms,
   else Hoeffding) and multiplied by the number of candidates
   (false-match bound: how likely an unmarked or someone else's copy fits
   this well). **Match**: ≤ 10⁻⁴, ≥ 50% of the patterns agree, and the leak
   tells the best viewer from every other plausible one (≤ 10⁻² by the same
   test on just the patterns where their codes differ; on a short excerpt
   two codes can agree on every bit seen); **possible**: ≤ 10⁻² otherwise;
   **other code**: the code decoded without candidates (soft Viterbi + CRC,
   needs all 96 bits measured, i.e. 12 pieces) fits far better than any
   candidate. That code is linked to a playback only when exactly one
   playback of this video or its clips has it. "Footage needed" is the
   shortest start of the leak that reached a match (same rule).

**Measured** (end to end: real worker image converting an 80 s 1080p test
video with a dark scene; three viewers through the real piece endpoint, one
replaying from cache, one at 480p, one a 42 s clip; leaks joined from the
pieces; 7 candidates; CLI in the worker image):

| Leak                                                          | Result                                                             | False-match bound     | Footage needed |
| ------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------- | -------------- |
| alice (cached pieces of her 1st play)                         | match alice                                                        | 9 × 10⁻²⁴             | 12 s           |
| bob at 480p / carol's clip                                    | match                                                              | 2 × 10⁻²⁷ / 10⁻²⁴     | 12 s / 11 s    |
| alice → 480p CRF 30 (re-upload)                               | match                                                              | 4 × 10⁻²⁴             | 12 s           |
| alice → 360p / crop 10% / 30 fps                              | match                                                              | 10⁻²⁰ – 10⁻²¹         | 12 s           |
| alice → black box over the text                               | match                                                              | 9 × 10⁻²²             | 12 s           |
| 28 s excerpt cut mid-piece / 15 s                             | match                                                              | 2 × 10⁻¹¹ / 3 × 10⁻¹⁰ | 13 s / 9 s     |
| 8 s excerpt                                                   | possible alice                                                     | 7 × 10⁻³              | –              |
| filmed (keystone, blur, vignette, noise, gamma drift, 30 fps) | match bob; possible alice (×2 noise seeds); none for the 42 s clip | 3 × 10⁻⁸ / 4 × 10⁻⁴   | 24 s           |
| filmed, heavy (smaller, blurrier, 480p)                       | none                                                               | –                     | –              |
| unmarked copy                                                 | none                                                               | 1                     | –              |
| bob's copy, scored against alice                              | not alice                                                          | 1                     | –              |

**Placing measured** (real footage: an OBS recording of a fixed-camera band
rehearsal and a 20-minute gym dance rehearsal; library of 9 converted videos
= 60 min: the band, its second half, its first 35 s, the gym's two halves,
a 22-minute run-through with the band in the middle and a clip of it, three
synthetic; pieces from the real piece code with the production app image's
ffmpeg 9.1; four viewers; every leak with its sound, muted, and with the
sound replaced by other music):

| Leak (true place)                                                 | With sound                                                           | Muted                                      | Other music                               | Bound (sound / muted) |
| ----------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------- | --------------------- |
| alice, OBS-like 90% + bar, 60 fps, 1:55 (band 0:00)               | band 0:00, sure, match alice                                         | same                                       | same                                      | 2 × 10⁻⁴¹ / 8 × 10⁻⁴² |
| alice, 65% in a browser window, 60 s (band 0:20)                  | band 0:20, match                                                     | band 0:20 (−0.1 s), match                  | same as muted                             | 4 × 10⁻³⁴ / 2 × 10⁻³⁴ |
| alice, 480p CRF 30, 60 s (band 0:40)                              | band 0:40, match                                                     | band 0:40 (−0.2 s), match                  | same as muted                             | 10⁻¹⁶ / 2 × 10⁻¹⁷     |
| alice, two parts cut together (band 0:10 + 1:10)                  | both parts, match                                                    | both parts, match                          | both parts, match                         | 3 × 10⁻³² / 6 × 10⁻³³ |
| bob, run-through 5:02 (also in band, band's first 35 s)           | run-through 5:02, match bob                                          | same                                       | same                                      | 2 × 10⁻¹⁹ / 2 × 10⁻¹⁹ |
| bob, a clip of the run-through (5:10)                             | run-through 5:10, match bob                                          | same                                       | same                                      | 7 × 10⁻²⁰ / 5 × 10⁻²⁰ |
| carol, gym cropped 10% (gym 1:20)                                 | gym 1:20, match                                                      | same                                       | same                                      | 4 × 10⁻³⁶ / 2 × 10⁻³⁵ |
| carol, gym filmed (keystone, blur, noise, echo; 2:20)             | gym 2:20, match                                                      | same                                       | same (also with gym sound from elsewhere) | 9 × 10⁻⁷ / 5 × 10⁻⁷   |
| dave, band 0:30, 60 s                                             | band 0:30, match dave, alice 1                                       | same                                       | same                                      | 6 × 10⁻³⁸ / 4 × 10⁻³⁸ |
| alice, synthetic (repetitive tones; 0:40)                         | by the picture, match                                                | same                                       | same                                      | 10⁻¹⁹ / 2 × 10⁻²⁰     |
| unmarked copy (band 0:30)                                         | band 0:30, unsure (also in the run-through), none                    | run-through 5:30, unsure (also band), none | –                                         | 1                     |
| the user's OBS recordings (1:55, 0–35 s), not marked for this key | band 0:00 / band's first 35 s, unsure (same footage elsewhere), none | run-through 5:00 / band 0:00, unsure, none | –                                         | 1                     |
| 8 s / 3 s excerpt                                                 | possible alice (10⁻³) / not placed                                   | not placed                                 | –                                         |                       |
| 20 s of one frozen frame                                          | –                                                                    | a wrong time, unsure, none                 | –                                         | 0.13                  |

Footage needed for a match: 8–20 s. Before this change the first row's
real counterpart was placed 16 minutes into the run-through at 65% scale.

Time and memory (2 CPUs, `taskset`, nothing cached, the 60-minute library):
a 2-minute 1080p60 leak takes **1:52 with sound** and **4:00 muted**; the
worker process peaks at ~480 MB (ffmpeg children ~100 MB each). Most of it is
indexing the library once (decoding its sound, or every video's smallest
size at 10 Hz for the picture), so it grows with the library's length
(roughly 1–2 s per minute of video for the sound, 2–3 s for the picture, at 2 CPUs) until the cache
holds it; with the cache warm, 60 s leaks took 40–80 s and 2-minute ones
2–3 min (most of it measuring up to 6 places; up to 12 when the sound settles
nothing and the picture's places are measured too). Each place tried costs
~10–20 s.

The code decoded without candidates matched on every full-length
screen-recorded leak. A check takes ~30 s for this 80 s leak (2 threads,
`nice 15`), plus ~2 s per other ready video when the video isn't given.

**Limits.**

- Placing without sound needs moving people: ≥ ~10 s of footage (one 10 s
  window; an 8 s muted excerpt isn't placed), and a leak that is all one
  frozen frame can't be placed (it is shown as unsure, never as a match).
  Muted placements are ~0.1–0.3 s off (the mark doesn't mind; the sound's
  are within 20 ms).
- Identical footage in several videos (a run-through and the song's own
  video): only the mark decides which; an unmarked copy is shown as unsure
  with the other videos listed.
- Placement on a nearly still stage leans on few moving pixels: the picture
  check's margin there is ~0.001 (wrong places measured below 0).
- A worker restart empties the feature cache: the first check after it
  indexes the whole library again (minutes per hour of video).

- Viewing logs are kept 30 days; after that nobody is a candidate (the code
  read without candidates is still shown, but no longer maps to anyone).
- Short leaks: ~10–15 s of a screen recording is enough; 8 s only gives
  "possible"; under ~2 pieces nothing.
- Filming a screen works only sometimes (measured above); heavy filming
  (small, blurry, dim) fails.
- Collusion: averaging the copies of two viewers halves each one's mark;
  splicing their pieces gives each about half the evidence. Several
  colluders with long footage can still be named, but less surely.
- Codes aren't orthogonal: an unrelated code shares ≥ 64 of 96 coded bits
  with about 1 in 600 others and fits partly. If the leaker's own playback
  is missing (log purged) such a code can look "possible"; "match" needs
  ≥ 50% agreement (true matches measured 0.67–1.0, such codes ~0.35).
- Pieces made before this feature (already in the cache) carry no mark.

**Checks** (`forensic_jobs`, migration 0006): an uploader sends the file in
8 MiB pieces to `/api/forensic/<id>` (like uploads; ≤ 4 GiB, at most 5
checks open at once, refused when the disk would keep < 40 GB free). The
worker takes the oldest queued check only when no video is waiting for
conversion, deletes the file when done (or failed; if deleting fails the
result stays and housekeeping removes the file later), requeues it on
shutdown, and puts back a check left `running` that it isn't running
(its outcome couldn't be stored). Rows are deleted after 30 days, unfinished uploads after a day,
stray files in `forensic/` after an hour. Command line, in the worker
container (same env; reads the database only):

```bash
docker cp leak.mp4 <worker>:/tmp/leak.mp4
docker exec <worker> node worker/forensic-cli.ts /tmp/leak.mp4 [--video <id>] [--json]
docker exec <worker> rm /tmp/leak.mp4
```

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
  deploys do not interrupt it and CPU/memory limits apply to it alone
  (planned: 2 CPUs, 1.5 GiB).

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

- Comments on moments in a video.
