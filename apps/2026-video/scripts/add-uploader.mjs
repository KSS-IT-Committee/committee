#!/usr/bin/env node
// Make an existing event-login account an uploader (this app's admin).
// Meant for the FIRST uploader; later ones are added from the web page.
//
// Checks the account exists in `appdata` (there is no foreign key across the
// two databases), then inserts it into the `video` database's `uploaders`.
// Running it again for an existing uploader changes nothing.
//
// From your own checkout (repo root or apps/2026-video):
//
//   node apps/2026-video/scripts/add-uploader.mjs <username> [--quota-gib 10]
//       production: finds the live video container (video-blue/-green) over
//       ssh and runs itself inside it
//   ... --preview <N>
//       the preview of PR #N instead (container video-pr-<N>); writes only to
//       that preview's own databases
//   ... --ssh <user@host>
//       another server (default ubuntu@kss-it.com, or $KSS_SSH)
//
// With DATABASE_URL (appdata) and VIDEO_DATABASE_URL (video) both set, it
// talks to those databases directly instead: that is how it runs inside the
// container, and how to use it against local databases.
//
// Remotely, the script travels over ssh on stdin (nothing is copied to the
// server) and runs in the app container, which already has both env vars and
// the `postgres` package (next.config.ts keeps it out of the bundle so the
// standalone image ships it in node_modules/).

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const USAGE = [
  "usage: add-uploader.mjs <username> [--quota-gib <GiB>] [--preview <N>] [--ssh <user@host>]",
  "  --quota-gib  storage quota (default 10 GiB)",
  "  --preview    the preview of PR #N instead of production",
  "  --ssh        server to use (default ubuntu@kss-it.com, or $KSS_SSH)",
].join("\n");
const DEFAULT_SSH = "ubuntu@kss-it.com";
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
  let preview;
  let ssh;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--quota-gib") {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value < 0)
        fail(`bad --quota-gib\n${USAGE}`);
      quotaGib = value;
    } else if (arg === "--preview") {
      preview = args[++i];
      if (!/^[1-9][0-9]*$/.test(preview ?? "")) {
        fail(`--preview needs a PR number\n${USAGE}`);
      }
    } else if (arg === "--ssh") {
      ssh = args[++i];
      if (!ssh || ssh.startsWith("-")) fail(`--ssh needs user@host\n${USAGE}`);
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
    quotaGib,
    quotaBytes: quotaGib === undefined ? undefined : Math.round(quotaGib * GIB),
    preview,
    ssh,
  };
}

// Quote one argument for the remote shell that ssh hands its command to.
function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function ssh(target, remoteArgs, options = {}) {
  const result = spawnSync("ssh", [target, remoteArgs.join(" ")], {
    encoding: "utf8",
    ...options,
  });
  if (result.error) fail(`could not run ssh: ${result.error.message}`);
  return result;
}

// Run this same script inside the video container on the server.
function runRemotely({ username, quotaGib, preview, ssh: sshArg }) {
  const target = sshArg ?? process.env.KSS_SSH ?? DEFAULT_SSH;

  let container;
  if (preview) {
    container = `video-pr-${preview}`;
    const found = ssh(target, [
      "docker ps --filter",
      shellQuote(`name=^${container}$`),
      "--format",
      shellQuote("{{.Names}}"),
    ]);
    if (found.status !== 0)
      fail(`docker ps failed on ${target}: ${found.stderr.trim()}`);
    if (found.stdout.trim() !== container) {
      fail(
        `no running ${container} on ${target}: is PR #${preview}'s preview up?`,
      );
    }
  } else {
    const found = ssh(target, [
      "docker ps --filter label=app=video --filter label=kind=main --format",
      shellQuote("{{.Names}}"),
    ]);
    if (found.status !== 0)
      fail(`docker ps failed on ${target}: ${found.stderr.trim()}`);
    const names = found.stdout.split("\n").filter(Boolean);
    // During a blue/green swap both can run for a few seconds; they share the
    // same databases, so either one will do.
    container = names[0];
    if (!container) fail(`no running video container on ${target}`);
  }

  console.error(`add-uploader: running in ${container} on ${target}`);
  const forwarded = [username];
  if (quotaGib !== undefined) forwarded.push("--quota-gib", String(quotaGib));
  const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const result = ssh(
    target,
    [
      "docker exec -i",
      shellQuote(container),
      "node --input-type=module -",
      ...forwarded.map(shellQuote),
    ],
    { input: source, stdio: ["pipe", "inherit", "inherit"] },
  );
  process.exit(result.status ?? 1);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) fail(`${name} is not set`);
  return value;
}

const options = parseArgs(scriptArgs());
const { username, quotaBytes } = options;

const hasDatabases =
  Boolean(process.env.DATABASE_URL) && Boolean(process.env.VIDEO_DATABASE_URL);
if (!hasDatabases || options.preview || options.ssh) {
  if (process.env.DATABASE_URL || process.env.VIDEO_DATABASE_URL) {
    if (!options.preview && !options.ssh) {
      fail(
        "set both DATABASE_URL and VIDEO_DATABASE_URL, or neither (to use the server)",
      );
    }
  }
  runRemotely(options);
}

// Imported only here: on your own machine the remote path needs no packages.
const { default: postgres } = await import("postgres");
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

  // created_by stays NULL: added by hand, not by another uploader. Under the
  // per-user lock the worker takes to block someone (worker/alerts.ts), so
  // the grant and a block decision happen in a defined order.
  const inserted = await video.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(1, hashtext(${username}))`;
    return quotaBytes === undefined
      ? tx`
          insert into uploaders (username) values (${username})
          on conflict (username) do nothing
          returning quota_bytes
        `
      : tx`
          insert into uploaders (username, quota_bytes)
          values (${username}, ${quotaBytes})
          on conflict (username) do nothing
          returning quota_bytes
        `;
  });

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
