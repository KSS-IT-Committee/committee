# CLAUDE.md

Monorepo for the KSS-IT-Committee web apps (the 2026 festival apps, the
committee site) and the shared `appdata` DB schema. **Read README.md first** —
it has the layout, commands, CI and deploy contract.

## Rules that are easy to break

- **One lockfile, at the root.** Never run `npm install` in a way that creates
  `apps/*/package-lock.json`. Add deps with `npm install <pkg> -w apps/<app>`;
  shared tooling goes in the root `package.json`.
- **Same version everywhere.** `next`, `react`, `react-dom`, `drizzle-orm`
  and `postgres` must have the same range in every app (Renovate groups them).
- **Shared code lives in `packages/shared`** (`@kss/shared`). Before copying a
  file from one app into another, move it there instead. The apps' old
  `lib/session-cookie.ts` / `lib/user-category.ts` are one-line re-exports,
  and their `lib/session.ts` / `lib/db.ts` / `proxy.ts` are thin wrappers
  around `@kss/shared/session` / `db` / `proxy` — edit the shared file, not
  the wrapper. (`proxy.ts` keeps its `config.matcher` inline: Next.js reads it
  statically.)
- **Docker builds run from the repo root** (`docker build --build-arg APP=<app> .`).
  The standalone output is `apps/<app>/.next/standalone/apps/<app>/server.js`.
- **Changelog entries** created after the merge are named
  `web-pr-NNNN.json` (the `NNNN-changelog.json` files came from the old repos,
  whose PR numbers overlap with this repo's).
- **`scripts/affected-apps.mjs` decides what CI builds.** An app is affected
  by its own dir and by any workspace package it lists in `dependencies`; a
  root-level path every app depends on goes in `ROOT_SHARED` there.
- **`packages/db` is the only migrator of `appdata`.** Schema changes go in
  `packages/db/db/schema.ts` + `npm run generate -w packages/db`, and must stay
  additive (several apps read the same live tables). The apps' own
  `db/schema.ts` copies never migrate. `apps/committee` has its own
  `committee` DB and is not part of this.
- Each app keeps its own `CLAUDE.md` / `AGENTS.md` / `docs/` with app-specific
  conventions; they still apply inside that app. Where they mention per-repo
  `npm ci`, `.github/workflows` or a per-app Dockerfile, this README wins.
- Git identity: never pass `-c user.name` / `-c user.email` to `git commit`.
