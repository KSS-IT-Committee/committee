import "server-only";

import { createSessionApi } from "@kss/shared/session";

import { db } from "@/lib/db";

// The shared-login session core lives in packages/shared/src/session.ts; this
// file only binds it to this app's `appdata` client.
export type { SessionUser } from "@kss/shared/session";

export const {
  createSession,
  getCurrentUser,
  invalidateSession,
  validateSessionToken,
  validateSessionTokenViaDb,
} = createSessionApi(db);
