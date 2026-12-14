import "server-only";

import * as schema from "@kss/db/schema";
import { createDb } from "@kss/shared/db";

/**
 * The shared `appdata` database (logins and sessions), from DATABASE_URL like
 * every other 2026 app. This app only reads it — apart from the session
 * expiry renewal that @kss/shared/session does — and never migrates it.
 */
export const appdataDb = createDb(schema);
