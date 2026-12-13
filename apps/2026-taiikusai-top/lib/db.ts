import "server-only";

import { createDb, type DbExecutor } from "@kss/shared/db";

import * as schema from "@/db/schema";

// Lazy `appdata` client. The implementation (lazy construction, dev-pool reuse
// across HMR, `server-only`) lives in packages/shared/src/db.ts.
export const db = createDb(schema);

// Either `db` or a transaction handle, so query helpers can join a caller's
// transaction.
export type Executor = DbExecutor<typeof schema>;
