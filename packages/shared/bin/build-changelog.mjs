#!/usr/bin/env node
// kss-build-changelog — shared by every app in the monorepo.
//
// Resolves a per-file add-date via `git log --diff-filter=A` for each
// content/changelog/*.json entry of the app it is run in (the current working
// directory — `npm run changelog -w apps/<app>` runs it there), then emits a
// single JSON artifact the app's /changelog page reads.
//
// Usage: kss-build-changelog --out lib/changelog.generated.json
//                            [--src content/changelog]
//
// Runs OUTSIDE the Docker build (where .git is absent); inside Docker this
// script keeps the previously-generated artifact untouched.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    out: { type: "string" },
    src: { type: "string", default: "content/changelog" },
  },
});
if (!args.out) {
  console.error("usage: kss-build-changelog --out <file> [--src <dir>]");
  process.exit(2);
}

const appRoot = process.cwd();
const SOURCE_DIR = resolve(appRoot, args.src);
const OUT_FILE = resolve(appRoot, args.out);

// Merge commits that imported a whole repository into the monorepo carry this
// trailer (see the monorepo README). Every file of the imported app was
// "added" on main's first-parent line by that merge, so for those we look
// inside the imported history instead (its own main line = second parent).
const IMPORT_TRAILER = "Monorepo-Import:";

const log = (msg) => console.log(`[changelog] ${msg}`);

function git(argv) {
  return execFileSync("git", argv, {
    cwd: appRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

// .git sits at the monorepo root, not in the app directory, so ask git
// instead of looking for a .git folder next to package.json.
function hasGit() {
  try {
    return git(["rev-parse", "--is-inside-work-tree"]) === "true";
  } catch {
    return false;
  }
}

function isImportMerge(commit) {
  try {
    return git(["log", "-1", "--format=%B", commit]).includes(IMPORT_TRAILER);
  } catch {
    return false;
  }
}

function gitLogFirstAdd(ref, relPath, depth = 0) {
  try {
    const out = git([
      "log",
      "--first-parent",
      "--diff-filter=A",
      // Tab-separated so a single split is unambiguous; %H is the full SHA,
      // %aI the ISO author date.
      "--format=%H%x09%aI",
      ref,
      "--",
      relPath,
    ]);
    if (!out) return null;
    // --first-parent walks only the ref's main lineage, skipping into merged
    // branches; the oldest such commit that adds the file is what we want.
    const lines = out.split("\n");
    const last = lines[lines.length - 1];
    const [commit, addedAt] = last.split("\t");
    if (!commit || !addedAt) return null;
    if (depth < 3 && isImportMerge(commit)) {
      return (
        gitLogFirstAdd(`${commit}^2`, relPath, depth + 1) ?? {
          commit,
          addedAt,
        }
      );
    }
    return { commit, addedAt };
  } catch {
    return null;
  }
}

function gitAddedInfo(relPath) {
  // Prefer origin/main so we report the merge-to-main commit even when
  // running on a side branch (local dev, PR previews after a back-merge from
  // main). Fall back to local `main`, then HEAD — the last covers the case
  // where the entry isn't on main yet (pre-merge PR builds), giving the
  // contributor's first commit on the feature branch.
  for (const ref of ["origin/main", "main", "HEAD"]) {
    const info = gitLogFirstAdd(ref, relPath);
    if (info) return info;
  }
  return null;
}

function writeArtifact(entries) {
  mkdirSync(dirname(OUT_FILE), { recursive: true });
  writeFileSync(OUT_FILE, JSON.stringify(entries, null, 2) + "\n");
}

if (!existsSync(SOURCE_DIR)) {
  if (existsSync(OUT_FILE)) {
    log(`no sources at ${SOURCE_DIR}; keeping existing artifact`);
  } else {
    writeArtifact([]);
    log(`no sources at ${SOURCE_DIR}; wrote empty artifact`);
  }
  process.exit(0);
}

const gitAvailable = hasGit();
if (!gitAvailable && existsSync(OUT_FILE)) {
  log("no .git available (likely inside Docker); keeping existing artifact");
  process.exit(0);
}

const files = readdirSync(SOURCE_DIR)
  .filter((f) => f.endsWith(".json"))
  .sort();

const entries = files.map((file) => {
  const fullPath = resolve(SOURCE_DIR, file);
  const data = JSON.parse(readFileSync(fullPath, "utf8"));
  if (typeof data.title !== "string" || typeof data.description !== "string") {
    throw new Error(`[changelog] ${file}: missing title or description`);
  }
  const slug = file.replace(/\.json$/, "");
  // Path relative to the app directory; git resolves it against cwd.
  const rel = `${args.src.replace(/\/$/, "")}/${file}`;
  const info = gitAvailable ? gitAddedInfo(rel) : null;
  // Uncommitted (new entry on a feature branch before merge) or no git
  // history available — fall back to mtime so dev previews still order sanely;
  // the commit hash stays null and the page hides the link.
  const addedAt = info?.addedAt ?? statSync(fullPath).mtime.toISOString();
  const commit = info?.commit ?? null;
  return {
    slug,
    title: data.title,
    description: data.description,
    credits: Array.isArray(data.credits) ? data.credits : [],
    addedAt,
    commit,
  };
});

entries.sort((a, b) => {
  if (a.addedAt === b.addedAt) return a.slug.localeCompare(b.slug);
  return a.addedAt < b.addedAt ? 1 : -1;
});
writeArtifact(entries);
log(
  `wrote ${entries.length} entr${entries.length === 1 ? "y" : "ies"} to ${OUT_FILE}`,
);
