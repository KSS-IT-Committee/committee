#!/usr/bin/env node
// Which apps / images does a change touch? Single source of truth for CI, the
// preview image workflow and the auto-changelog workflow, so all three agree.
//
//   node scripts/affected-apps.mjs --all
//   node scripts/affected-apps.mjs --base origin/main --head HEAD
//   node scripts/affected-apps.mjs --files changed.txt   # one path per line
//
// Prints JSON: { all, apps, packages, targets, unaffectedTargets }. With
// --github it also writes each key to $GITHUB_OUTPUT (arrays as compact JSON,
// plus `any=true|false` for apps and `any-target=true|false`).
//
// - A file under apps/<app>/ affects that app.
// - A file under packages/<pkg>/ affects that package AND every app that lists
//   it (by package name) in its dependencies — e.g. packages/shared affects
//   the apps that depend on @kss/shared.
// - A file in a ROOT_SHARED path (root manifest/lockfile, the shared
//   Dockerfile, the workflows that build everything) affects everything.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dirname, "..");

const ROOT_SHARED = [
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

function workspaces(dir) {
  const base = join(ROOT, dir);
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((name) => existsSync(join(base, name, "package.json")))
    .sort()
    .map((name) => ({
      name,
      dir: `${dir}/${name}`,
      pkg: JSON.parse(readFileSync(join(base, name, "package.json"), "utf8")),
    }));
}

const apps = workspaces("apps");
const packages = workspaces("packages");
const appNames = apps.map((a) => a.name);
const packageNames = packages.map((p) => p.name);

// Every image the repo publishes. An app's own Dockerfile wins over the shared
// root one (apps/2026-chorus ships extra runtime files). A package publishes an
// image when its package.json has "kss": { "image", "dockerfile" }.
function appTargets(app) {
  const changelogOut =
    /--out\s+(\S+)/.exec(app.pkg.scripts?.changelog ?? "")?.[1] ?? "";
  const ownDockerfile = `${app.dir}/Dockerfile`;
  const hasOwn = existsSync(join(ROOT, ownDockerfile));
  const targets = [
    {
      id: app.name,
      app: app.name,
      image: `${app.name}/preview`,
      dockerfile: hasOwn ? ownDockerfile : "Dockerfile",
      buildArgs: hasOwn ? "" : `APP=${app.name}`,
      changelogOut,
    },
  ];
  // Extra images an app ships next to the web one: Dockerfile.<kind> builds
  // <app>/<kind> (the migrator for its own database, the video worker).
  for (const kind of ["migrator", "worker"]) {
    const dockerfile = `${app.dir}/Dockerfile.${kind}`;
    if (existsSync(join(ROOT, dockerfile))) {
      targets.push({
        id: `${app.name}-${kind}`,
        app: app.name,
        image: `${app.name}/${kind}`,
        dockerfile,
        buildArgs: "",
        changelogOut: "",
      });
    }
  }
  return targets;
}

function packageTargets(p) {
  if (!p.pkg.kss?.image) return [];
  return [
    {
      id: `pkg-${p.name}`,
      package: p.name,
      image: p.pkg.kss.image,
      dockerfile: p.pkg.kss.dockerfile ?? `${p.dir}/Dockerfile`,
      buildArgs: "",
      changelogOut: "",
    },
  ];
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

const affectedApps = new Set();
const affectedPackages = new Set();
let all = args.all;
if (!all) {
  const files = changedFiles();
  if (files === null) all = true;
  else {
    for (const file of files) {
      if (ROOT_SHARED.some((re) => re.test(file))) {
        all = true;
        break;
      }
      const app = /^apps\/([^/]+)\//.exec(file)?.[1];
      if (app && appNames.includes(app)) affectedApps.add(app);
      const pkg = /^packages\/([^/]+)\//.exec(file)?.[1];
      if (pkg && packageNames.includes(pkg)) affectedPackages.add(pkg);
    }
  }
}

if (all) {
  appNames.forEach((a) => affectedApps.add(a));
  packageNames.forEach((p) => affectedPackages.add(p));
} else {
  // Apps that depend on a changed workspace package are affected too.
  for (const p of packages) {
    if (!affectedPackages.has(p.name)) continue;
    for (const a of apps) {
      const deps = { ...a.pkg.dependencies, ...a.pkg.devDependencies };
      if (p.pkg.name in deps) affectedApps.add(a.name);
    }
  }
}

const selectedApps = appNames.filter((a) => affectedApps.has(a));
const selectedPackages = packageNames.filter((p) => affectedPackages.has(p));
const isSelected = (t) =>
  t.app ? affectedApps.has(t.app) : affectedPackages.has(t.package);
const allTargets = [
  ...apps.flatMap(appTargets),
  ...packages.flatMap(packageTargets),
];
const result = {
  all,
  apps: selectedApps,
  packages: selectedPackages,
  targets: allTargets.filter(isSelected),
  unaffectedTargets: allTargets.filter((t) => !isSelected(t)),
};

console.log(JSON.stringify(result, null, 2));

if (args.github && process.env.GITHUB_OUTPUT) {
  const lines = [
    `all=${result.all}`,
    `any=${result.apps.length > 0}`,
    `any-target=${result.targets.length > 0}`,
    `apps=${JSON.stringify(result.apps)}`,
    `packages=${JSON.stringify(result.packages)}`,
    `targets=${JSON.stringify(result.targets)}`,
    `unaffected-targets=${JSON.stringify(result.unaffectedTargets)}`,
  ];
  appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
}
