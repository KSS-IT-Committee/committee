// Shared by every app in the monorepo; the implementation lives in
// packages/shared. Kept as a re-export so existing `@/lib/user-category`
// imports keep working.
export * from "@kss/shared/user-category";
