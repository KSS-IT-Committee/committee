/**
 * Parsing and formatting for the uploader admin pages. Pure functions (no
 * database, no `server-only`) so they can be unit-tested and shared by server
 * actions and pages.
 */

export const GIB = 1024 * 1024 * 1024;

/**
 * Total converted-video storage (docs/design.md). Uploader quotas are each
 * uploader's share of it; the admin page warns when they add up to more.
 */
export const VIDEO_STORAGE_BUDGET_BYTES = 50 * GIB;

/** Largest quota the form accepts, far above anything the disk can hold. */
export const MAX_QUOTA_GIB = 1000;

/** labels.name is varchar(64). */
export const MAX_LABEL_NAME_LENGTH = 64;

/** appdata.users.username is varchar(32). */
export const MAX_USERNAME_LENGTH = 32;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** A label name from a form field: trimmed, 1–64 characters. */
export function parseLabelName(
  value: FormDataEntryValue | null,
): Parsed<string> {
  if (typeof value !== "string")
    return { ok: false, error: "ラベル名がありません" };
  const name = value.trim().replace(/\s+/g, " ");
  if (name.length === 0)
    return { ok: false, error: "ラベル名を入力してください" };
  if (name.length > MAX_LABEL_NAME_LENGTH) {
    return {
      ok: false,
      error: `ラベル名は${MAX_LABEL_NAME_LENGTH}文字以内にしてください`,
    };
  }
  return { ok: true, value: name };
}

/** A positive integer id from a form field or route segment, else null. */
export function parseId(
  value: FormDataEntryValue | string | null,
): number | null {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,9}$/.test(value))
    return null;
  const id = Number(value);
  return id <= 2_147_483_647 ? id : null;
}

/** One username from a form field: trimmed, 1–32 characters. */
export function parseUsername(
  value: FormDataEntryValue | null,
): Parsed<string> {
  if (typeof value !== "string")
    return { ok: false, error: "ユーザー名がありません" };
  const username = value.trim();
  if (username.length === 0) {
    return { ok: false, error: "ユーザー名を入力してください" };
  }
  if (username.length > MAX_USERNAME_LENGTH || /\s/.test(username)) {
    return {
      ok: false,
      error: `「${username}」はユーザー名として正しくありません`,
    };
  }
  return { ok: true, value: username };
}

/**
 * Usernames pasted into a textarea: separated by whitespace, commas or
 * Japanese commas, de-duplicated in order. Entries longer than a username can
 * be are returned in `invalid` instead.
 */
export function parseUsernameList(value: FormDataEntryValue | null): {
  usernames: string[];
  invalid: string[];
} {
  if (typeof value !== "string") return { usernames: [], invalid: [] };
  const usernames: string[] = [];
  const invalid: string[] = [];
  for (const token of value.split(/[\s,、，]+/)) {
    if (token.length === 0) continue;
    if (token.length > MAX_USERNAME_LENGTH) {
      if (!invalid.includes(token)) invalid.push(token);
    } else if (!usernames.includes(token)) {
      usernames.push(token);
    }
  }
  return { usernames, invalid };
}

/** A quota in GiB from a form field (0–1000, up to 2 decimals), as bytes. */
export function parseQuotaGib(
  value: FormDataEntryValue | null,
): Parsed<number> {
  if (typeof value !== "string" || !/^\d+(\.\d{1,2})?$/.test(value.trim())) {
    return {
      ok: false,
      error: "容量は 0〜1000 の数値（GiB、小数2桁まで）で入力してください",
    };
  }
  const gib = Number(value.trim());
  if (gib > MAX_QUOTA_GIB) {
    return {
      ok: false,
      error: `容量は ${MAX_QUOTA_GIB} GiB 以下にしてください`,
    };
  }
  return { ok: true, value: Math.round(gib * GIB) };
}

/** A file size for display: MiB under 1 GiB ("20 MiB"), GiB above. */
export function formatSize(bytes: number): string {
  if (bytes < GIB) {
    return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB`;
  }
  return formatGib(bytes);
}

/** Bytes as GiB for display: "10 GiB", "12.5 GiB", "0.01 GiB". */
export function formatGib(bytes: number): string {
  const gib = Math.round((bytes / GIB) * 100) / 100;
  return `${gib} GiB`;
}
