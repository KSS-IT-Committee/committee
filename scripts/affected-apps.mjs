#!/usr/bin/env node
// Which apps does a change touch? Single source of truth for CI, the preview
// image workflow and the auto-changelog workflow, so all three agree.
//
//   node scripts/affected-apps.mjs --all
//   node scripts/affected-apps.mjs --base origin/main --head HEAD
//   node scripts/affected-apps.mjs --files changed.txt   # one path per line
//
// Prints JSON: { all, apps, targets, unaffectedTargets }. With --github it
// also writes each key to $GITHUB_OUTPUT (arrays as compact JSON, plus
// `any=true|false`).
//
// A file under apps/<app>/ affects that app. A file in a SHARED path (the
// shared library, the root manifest/lockfile, the shared Dockerfile, the
// workflows that build everything) affects every app.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dirname, "..");

const SHARED = [
  /^packages\//,
  /^package(-lock)?\.json$/,
  /^Dockerfile$/,
  /^\.dockerignore$/,
  /^\.prettierrc$/,
  /^\.nvmrc$/,
  /^scripts\/affected-apps\.mjs$/,
  /^\.github\/workflows\/(ci|preview-image)\.yml$/,
];

const { values: args } = parseArgs({
  options: {
    all: { type: "boolean", default: false },
    base: { type: "string" },
    head: { type: "string", default: "HEAD" },
    files: { type: "string" },
    github: { type: "boolean", default: false },
  },
});

const apps = readdirSync(join(ROOT, "apps"), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .filter((name) => existsSync(join(ROOT, "apps", name, "package.json")))
  .sort();

// Every image the repo publishes. An app's own Dockerfile wins over the shared
// root one (apps/chorus ships extra runtime files).
function targetsFor(app) {
  const pkg = JSON.parse(
    readFileSync(join(ROOT, "apps", app, "package.json"), "utf8"),
  );
  const changelogOut =
    /--out\s+(\S+)/.exec(pkg.scripts?.changelog ?? "")?.[1] ?? "";
  const ownDockerfile = `apps/${app}/Dockerfile`;
  const hasOwn = existsSync(join(ROOT, ownDockerfile));
  const targets = [
    {
      id: app,
      app,
      image: `${app}/preview`,
      dockerfile: hasOwn ? ownDockerfile : "Dockerfile",
      buildArgs: hasOwn ? "" : `APP=${app}`,
      changelogOut,
    },
  ];
  const migrator = `apps/${app}/Dockerfile.migrator`;
  if (existsSync(join(ROOT, migrator))) {
    targets.push({
      id: `${app}-migrator`,
      app,
      image: `${app}/migrator`,
      dockerfile: migrator,
      buildArgs: "",
      changelogOut: "",
    });
  }
  return targets;
}

function changedFiles() {
  if (args.files) {
    return readFileSync(args.files, "utf8").split("\n").filter(Boolean);
  }
  if (args.base) {
    const out = execFileSync(
      "git",
      ["diff", "--name-only", `${args.base}...${args.head}`],
      { cwd: ROOT, encoding: "utf8" },
    );
    return out.split("\n").filter(Boolean);
  }
  return null;
}

let affected;
let all = args.all;
if (!all) {
  const files = changedFiles();
  if (files === null) {
    all = true;
  } else {
    affected = new Set();
    for (const file of files) {
      if (SHARED.some((re) => re.test(file))) {
        all = true;
        break;
      }
      const m = /^apps\/([^/]+)\//.exec(file);
      if (m && apps.includes(m[1])) affected.add(m[1]);
    }
  }
}

const selected = all ? apps : apps.filter((a) => affected.has(a));
const allTargets = apps.flatMap(targetsFor);
const result = {
  all,
  apps: selected,
  targets: allTargets.filter((t) => selected.includes(t.app)),
  unaffectedTargets: allTargets.filter((t) => !selected.includes(t.app)),
};

console.log(JSON.stringify(result, null, 2));

if (args.github && process.env.GITHUB_OUTPUT) {
  const lines = [
    `all=${result.all}`,
    `any=${result.apps.length > 0}`,
    `apps=${JSON.stringify(result.apps)}`,
    `targets=${JSON.stringify(result.targets)}`,
    `unaffected-targets=${JSON.stringify(result.unaffectedTargets)}`,
  ];
  appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
}
