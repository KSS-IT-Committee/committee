import "server-only";

import { createSessionApi } from "@kss/shared/session";

import { appdataDb } from "@/lib/appdata-db";

// The shared-login session core lives in packages/shared/src/session.ts; this
// file only binds it to the `appdata` client. The video app never creates or
// ends sessions itself — login and logout happen on the shared /login page.
export type { SessionUser } from "@kss/shared/session";

export const { getCurrentUser } = createSessionApi(appdataDb);
