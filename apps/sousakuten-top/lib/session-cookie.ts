// The session-cookie contract is shared by every app in the monorepo; the
// implementation lives in packages/shared. Kept as a re-export so existing
// `@/lib/session-cookie` imports keep working.
export * from "@kss/shared/session-cookie";
