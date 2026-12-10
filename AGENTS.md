# AGENTS.md

Monorepo for the KSS-IT-Committee 2026 web apps. **Read README.md first** —
it has the layout, commands, CI and deploy contract.

## Rules that are easy to break

- **One lockfile, at the root.** Never run `npm install` in a way that creates
  `apps/*/package-lock.json`. Add deps with `npm install <pkg> -w apps/<app>`;
  shared tooling goes in the root `package.json`.
- **Same version everywhere.** `next`, `react`, `react-dom`, `drizzle-orm`
  and `postgres` must have the same range in every app (Renovate groups them).
- **Shared code lives in `packages/shared`** (`@kss/shared`). Before copying a
  file from one app into another, move it there instead. The apps' old
  `lib/session-cookie.ts` / `lib/user-category.ts` are one-line re-exports —
  edit the shared file, not the re-export.
- **Docker builds run from the repo root** (`docker build --build-arg APP=<app> .`).
  The standalone output is `apps/<app>/.next/standalone/apps/<app>/server.js`.
- **Changelog entries** created after the merge are named
  `web-pr-NNNN.json` (the `NNNN-changelog.json` files came from the old repos,
  whose PR numbers overlap with this repo's).
- **`scripts/affected-apps.mjs` decides what CI builds.** If you add a new
  shared path (something every app depends on), add it to `SHARED` there.
- Each app keeps its own `CLAUDE.md` / `AGENTS.md` / `docs/` with app-specific
  conventions; they still apply inside that app. Where they mention per-repo
  `npm ci`, `.github/workflows` or a per-app Dockerfile, this README wins.
- Git identity: never pass `-c user.name` / `-c user.email` to `git commit`.
