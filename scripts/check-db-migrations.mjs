#!/usr/bin/env node
// Fails when packages/db/db/schema.ts has changes that were never turned into
// a migration: runs `drizzle-kit generate` (which never connects to a DB) and
// checks that it left packages/db/drizzle/ untouched.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const dbDir = resolve(import.meta.dirname, "..", "packages", "db");
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: dbDir, encoding: "utf8", ...opts });

run("npx", ["drizzle-kit", "generate"], {
  env: { ...process.env, DATABASE_URL: "postgres://placeholder" },
  stdio: "inherit",
});
const dirty = run("git", ["status", "--porcelain", "--", "drizzle"]).trim();
if (dirty) {
  console.error(
    "db/schema.ts changed without a migration. Run `npm run generate -w packages/db` and commit drizzle/:\n" +
      dirty,
  );
  process.exit(1);
}
console.log("packages/db: migrations are in sync with db/schema.ts");
