<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.

<!-- END:nextjs-agent-rules -->

# 2026-video

Private video sharing for 映像配信委員会 (issue #6), served at
`video.kss-it.com`. Viewers sign in with the shared event login
(`kss_auth` cookie on `kss-it.com`, login page on 2026-event-week-top at
`login.kss-it.com`); who may watch what is decided
by this app's own `video` database, not by `appdata` roles.

Read `docs/design.md` before changing anything: it records the agreed
security model (per-viewer watermark, encrypted chunk storage, chunk logs and
automatic blocks) and the encoding numbers measured on the production VPS.
Changing one of those trade-offs needs the owner's sign-off, not just a
code review.
