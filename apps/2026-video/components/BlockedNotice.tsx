import { BLOCKED_TEXT } from "@/lib/alert-rules";

/** The home and watch pages' notice for a blocked viewer (step 6). */
export function BlockedNotice() {
  return (
    <p
      role="alert"
      className="rounded border border-red-500 px-3 py-2 text-red-700 dark:text-red-400"
    >
      {BLOCKED_TEXT}
    </p>
  );
}
