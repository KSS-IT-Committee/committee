import type { Config } from "drizzle-kit";

// Migrations for this app's own `video` database only. `appdata` is migrated
// by packages/db and never from here.
export default {
  schema: "./db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  get dbCredentials() {
    const url = process.env.VIDEO_DATABASE_URL;
    if (!url) throw new Error("VIDEO_DATABASE_URL is not set");
    return { url };
  },
} satisfies Config;
