import "server-only";

import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

/**
 * Lazy Drizzle client shared by the monorepo's Postgres apps. Each app wraps
 * it in a one-line `lib/db.ts` that passes its own schema:
 *
 *   export const db = createDb(schema);
 *
 * Why it is written this way:
 * - `import "server-only"` — importing it from a client component is a build
 *   error.
 * - The URL is read lazily, on the first property access, so importing the
 *   module without using it doesn't crash on a missing env var (e.g. during
 *   `next build`). A failed access does not memoize: once the variable is set,
 *   a later access builds the client.
 * - Outside production the pool is stashed on `globalThis[globalKey]`, so HMR
 *   reloads reuse it instead of leaking connections.
 */

export type Db<TSchema extends Record<string, unknown>> =
  PostgresJsDatabase<TSchema>;

/**
 * A Drizzle executor: either the shared `db` or a transaction handle yielded by
 * `db.transaction(...)`. Query helpers accept this (defaulting to `db`) so a
 * caller can compose several writes into one atomic transaction.
 */
export type DbExecutor<TSchema extends Record<string, unknown>> =
  Db<TSchema> | Parameters<Parameters<Db<TSchema>["transaction"]>[0]>[0];

export type CreateDbOptions = {
  /** Env var holding the connection URL. Default `DATABASE_URL`. */
  urlEnv?: string;
  /** globalThis key the dev pool is cached under. Default `pgClient`. */
  globalKey?: string;
  /** Pool size. Default 10. */
  max?: number;
};

export function createDb<TSchema extends Record<string, unknown>>(
  schema: TSchema,
  {
    urlEnv = "DATABASE_URL",
    globalKey = "pgClient",
    max = 10,
  }: CreateDbOptions = {},
): Db<TSchema> {
  const store = globalThis as Record<string, unknown>;
  let instance: Db<TSchema> | undefined;

  function getDb(): Db<TSchema> {
    if (instance) return instance;
    const url = process.env[urlEnv];
    if (!url) throw new Error(`${urlEnv} is not set`);
    const client =
      (store[globalKey] as ReturnType<typeof postgres> | undefined) ??
      postgres(url, { max });
    if (process.env.NODE_ENV !== "production") store[globalKey] = client;
    instance = drizzle(client, { schema });
    return instance;
  }

  return new Proxy({} as Db<TSchema>, {
    get: (_target, prop) => {
      const target = getDb();
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
