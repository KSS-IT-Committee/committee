#!/usr/bin/env node
// Make an existing event-login account an uploader (this app's admin).
// Meant for the FIRST uploader; later ones are added from the web page.
//
// Checks the account exists in `appdata` (there is no foreign key across the
// two databases), then inserts it into the `video` database's `uploaders`.
// Running it again for an existing uploader changes nothing.
//
// Needs DATABASE_URL (appdata) and VIDEO_DATABASE_URL (video), like the app.
//
//   Locally, from apps/2026-video:
//     npm run add-uploader -- <username> [--quota-gib 10]
//
//   Production: run it inside the live app container, which already has both
//   env vars and the `postgres` package. From your own checkout, the script
//   travels over ssh on stdin, so nothing has to be copied to the server:
//     ssh ubuntu@kss-it.com docker exec -i <container> \
//       node --input-type=module - <username> \
//       < apps/2026-video/scripts/add-uploader.mjs
//   <container> is video-blue or video-green, whichever is running
//   (`docker ps --filter label=app=video`), or video-pr-<N> for the preview of
//   PR #N, which writes to that preview's own databases only.
//
// Only depends on `postgres`, which next.config.ts keeps out of the bundle so
// the standalone image ships it in node_modules/.

import postgres from "postgres";

const USAGE =
  "usage: add-uploader.mjs <username> [--quota-gib <GiB>]  (default 10 GiB)";
const GIB = 1024 * 1024 * 1024;

function fail(message) {
  console.error(`add-uploader: ${message}`);
  process.exit(1);
}

// With a file, argv is [node, file, ...args]; fed on stdin it is
// [node, "-", ...args] or [node, ...args] depending on the Node version, so
// drop everything up to the script marker if there is one.
function scriptArgs() {
  const argv = process.argv.slice(1);
  const first = argv[0];
  if (first === "-" || (first && /add-uploader\.mjs$/.test(first))) {
    return argv.slice(1);
  }
  return argv;
}

function parseArgs(args) {
  let username;
  let quotaGib;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--quota-gib") {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value < 0)
        fail(`bad --quota-gib\n${USAGE}`);
      quotaGib = value;
    } else if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg.startsWith("-")) {
      fail(`unknown option ${arg}\n${USAGE}`);
    } else if (username === undefined) {
      username = arg;
    } else {
      fail(`unexpected argument ${arg}\n${USAGE}`);
    }
  }
  if (username === undefined) fail(USAGE);
  // Same limit as appdata.users.username (varchar(32)).
  if (username.length === 0 || username.length > 32) {
    fail("username must be 1–32 characters");
  }
  return {
    username,
    quotaBytes: quotaGib === undefined ? undefined : Math.round(quotaGib * GIB),
  };
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) fail(`${name} is not set`);
  return value;
}

const { username, quotaBytes } = parseArgs(scriptArgs());
const appdata = postgres(requireEnv("DATABASE_URL"), { max: 1 });
const video = postgres(requireEnv("VIDEO_DATABASE_URL"), { max: 1 });

try {
  const [account] = await appdata`
    select username from users where username = ${username}
  `;
  if (!account) {
    fail(
      `no account "${username}" in the event login (appdata.users); create it first`,
    );
  }

  // created_by stays NULL: added by hand, not by another uploader.
  const inserted =
    quotaBytes === undefined
      ? await video`
          insert into uploaders (username) values (${username})
          on conflict (username) do nothing
          returning quota_bytes
        `
      : await video`
          insert into uploaders (username, quota_bytes)
          values (${username}, ${quotaBytes})
          on conflict (username) do nothing
          returning quota_bytes
        `;

  if (inserted.length === 0) {
    const [existing] = await video`
      select quota_bytes from uploaders where username = ${username}
    `;
    console.log(
      `${username} is already an uploader (quota ${Number(existing.quota_bytes) / GIB} GiB); nothing changed`,
    );
  } else {
    console.log(
      `${username} is now an uploader (quota ${Number(inserted[0].quota_bytes) / GIB} GiB)`,
    );
  }
} finally {
  await Promise.all([appdata.end(), video.end()]);
}
