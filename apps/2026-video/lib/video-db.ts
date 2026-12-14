import "server-only";

import { createDb, type DbExecutor } from "@kss/shared/db";

import * as schema from "@/db/schema";

/**
 * This app's own `video` database (labels, uploaders, and later videos and
 * viewing logs), from VIDEO_DATABASE_URL. Its dev pool is cached under its own
 * globalThis key so it never collides with the `appdata` pool.
 */
export const videoDb = createDb(schema, {
  urlEnv: "VIDEO_DATABASE_URL",
  globalKey: "videoPgClient",
});

// Either `videoDb` or a transaction handle, so query helpers can join a
// caller's transaction.
export type VideoExecutor = DbExecutor<typeof schema>;
