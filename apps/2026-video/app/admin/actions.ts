"use server";

import { and, eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { labels, uploaders, userLabels } from "@/db/schema";
import { getViewer, type Viewer } from "@/lib/access";
import type { ActionState } from "@/lib/action-state";
import { existingUsernames, totalQuotaBytes } from "@/lib/admin-data";
import {
  formatGib,
  parseId,
  parseLabelName,
  parseQuotaGib,
  parseUsername,
  parseUsernameList,
  VIDEO_STORAGE_BUDGET_BYTES,
} from "@/lib/admin-input";
import { videoDb } from "@/lib/video-db";

/*
 * Uploader-only writes for the admin pages. Server actions are reachable by a
 * direct POST, not only through these pages, so every one checks the caller
 * itself (the pages' checks only gate rendering).
 */

/** Same key as USER_LOCK in lib/playback.ts and worker/alerts.ts. */
const USER_LOCK = 1;

const NOT_ALLOWED: ActionState = {
  ok: false,
  message: "この操作にはアップローダーの権限が必要です",
};

async function uploaderOrNull(): Promise<Viewer | null> {
  const viewer = await getViewer();
  return viewer?.isUploader ? viewer : null;
}

// postgres-js reports the SQLSTATE in `code`; drizzle wraps it in `cause`.
function hasPgCode(error: unknown, code: string): boolean {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === code) return true;
  }
  return false;
}

const isUniqueViolation = (error: unknown) => hasPgCode(error, "23505");
const isForeignKeyViolation = (error: unknown) => hasPgCode(error, "23503");

function refresh(): void {
  // The home page shows labels and the uploader flag too.
  revalidatePath("/", "layout");
}

/* ───────────────────────────── labels ───────────────────────────── */

export async function createLabel(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!(await uploaderOrNull())) return NOT_ALLOWED;
  const name = parseLabelName(formData.get("name"));
  if (!name.ok) return { ok: false, message: name.error };

  try {
    await videoDb.insert(labels).values({ name: name.value });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return { ok: false, message: `「${name.value}」は既にあります` };
    }
    throw error;
  }
  refresh();
  return { ok: true, message: `ラベル「${name.value}」を作成しました` };
}

export async function renameLabel(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!(await uploaderOrNull())) return NOT_ALLOWED;
  const id = parseId(formData.get("id"));
  if (id === null) return { ok: false, message: "ラベルが見つかりません" };
  const name = parseLabelName(formData.get("name"));
  if (!name.ok) return { ok: false, message: name.error };

  let updated: { id: number }[];
  try {
    updated = await videoDb
      .update(labels)
      .set({ name: name.value })
      .where(eq(labels.id, id))
      .returning({ id: labels.id });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return { ok: false, message: `「${name.value}」は既にあります` };
    }
    throw error;
  }
  if (updated.length === 0) {
    return { ok: false, message: "ラベルが見つかりません" };
  }
  refresh();
  return { ok: true, message: `名前を「${name.value}」に変更しました` };
}

/** Deletes the label; the database removes it from every holder (cascade). */
export async function deleteLabel(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!(await uploaderOrNull())) return NOT_ALLOWED;
  const id = parseId(formData.get("id"));
  if (id === null) return { ok: false, message: "ラベルが見つかりません" };

  await videoDb.delete(labels).where(eq(labels.id, id));
  refresh();
  redirect("/admin/labels");
}

/* ───────────────────────────── label members ───────────────────────────── */

export async function addLabelMembers(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const viewer = await uploaderOrNull();
  if (!viewer) return NOT_ALLOWED;
  const labelId = parseId(formData.get("labelId"));
  if (labelId === null) return { ok: false, message: "ラベルが見つかりません" };
  const { usernames, invalid } = parseUsernameList(formData.get("usernames"));
  if (usernames.length === 0 && invalid.length === 0) {
    return { ok: false, message: "ユーザー名を入力してください" };
  }
  if (usernames.length > 500) {
    return { ok: false, message: "一度に追加できるのは500人までです" };
  }

  const known = await existingUsernames(usernames);
  const toAdd = usernames.filter((username) => known.has(username));
  const unknown = [
    ...usernames.filter((username) => !known.has(username)),
    ...invalid,
  ];

  let added = 0;
  if (toAdd.length > 0) {
    const [label] = await videoDb
      .select({ id: labels.id })
      .from(labels)
      .where(eq(labels.id, labelId))
      .limit(1);
    if (!label) return { ok: false, message: "ラベルが見つかりません" };

    let inserted: { username: string }[];
    try {
      inserted = await videoDb
        .insert(userLabels)
        .values(
          toAdd.map((username) => ({
            username,
            labelId,
            createdBy: viewer.username,
          })),
        )
        .onConflictDoNothing()
        .returning({ username: userLabels.username });
    } catch (error) {
      // The label was deleted after the check above.
      if (isForeignKeyViolation(error)) {
        return { ok: false, message: "ラベルが見つかりません" };
      }
      throw error;
    }
    added = inserted.length;
    refresh();
  }

  const parts = [`${added}人を追加しました`];
  const already = toAdd.length - added;
  if (already > 0) parts.push(`${already}人は既に登録済みです`);
  if (unknown.length > 0) {
    parts.push(`見つからないユーザー: ${unknown.join(" ")}`);
  }
  return { ok: unknown.length === 0, message: parts.join("。") };
}

export async function removeLabelMember(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!(await uploaderOrNull())) return NOT_ALLOWED;
  const labelId = parseId(formData.get("labelId"));
  const username = parseUsername(formData.get("username"));
  if (labelId === null || !username.ok) {
    return { ok: false, message: "対象が見つかりません" };
  }

  await videoDb
    .delete(userLabels)
    .where(
      and(
        eq(userLabels.labelId, labelId),
        eq(userLabels.username, username.value),
      ),
    );
  refresh();
  return { ok: true, message: `${username.value} を外しました` };
}

/* ───────────────────────────── uploaders ───────────────────────────── */

async function budgetNote(): Promise<string> {
  const total = await totalQuotaBytes();
  const note = `容量の合計: ${formatGib(total)} / ${formatGib(VIDEO_STORAGE_BUDGET_BYTES)}`;
  return total > VIDEO_STORAGE_BUDGET_BYTES
    ? `${note}（上限を超えています）`
    : note;
}

export async function addUploader(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const viewer = await uploaderOrNull();
  if (!viewer) return NOT_ALLOWED;
  const username = parseUsername(formData.get("username"));
  if (!username.ok) return { ok: false, message: username.error };
  const quota = parseQuotaGib(formData.get("quotaGib"));
  if (!quota.ok) return { ok: false, message: quota.error };

  const known = await existingUsernames([username.value]);
  if (!known.has(username.value)) {
    return {
      ok: false,
      message: `「${username.value}」というアカウントはありません`,
    };
  }

  // Under the per-user lock the worker takes to block someone, so the grant
  // and a block decision happen in a defined order (uploaders are never
  // blocked automatically; worker/alerts.ts).
  const inserted = await videoDb.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(${USER_LOCK}, hashtext(${username.value}))`,
    );
    return tx
      .insert(uploaders)
      .values({
        username: username.value,
        quotaBytes: quota.value,
        createdBy: viewer.username,
      })
      .onConflictDoNothing()
      .returning({ username: uploaders.username });
  });
  if (inserted.length === 0) {
    return {
      ok: false,
      message: `${username.value} は既にアップローダーです`,
    };
  }
  refresh();
  return {
    ok: true,
    message: `${username.value} をアップローダーにしました。${await budgetNote()}`,
  };
}

export async function updateUploaderQuota(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!(await uploaderOrNull())) return NOT_ALLOWED;
  const username = parseUsername(formData.get("username"));
  if (!username.ok) return { ok: false, message: username.error };
  const quota = parseQuotaGib(formData.get("quotaGib"));
  if (!quota.ok) return { ok: false, message: quota.error };

  const updated = await videoDb
    .update(uploaders)
    .set({ quotaBytes: quota.value })
    .where(eq(uploaders.username, username.value))
    .returning({ username: uploaders.username });
  if (updated.length === 0) {
    return {
      ok: false,
      message: `${username.value} はアップローダーではありません`,
    };
  }
  refresh();
  return {
    ok: true,
    message: `${username.value} の容量を ${formatGib(quota.value)} にしました。${await budgetNote()}`,
  };
}

/**
 * Removes another uploader. Nobody can remove themselves, and the last
 * uploader can't be removed, so the app always keeps an admin. The checks and
 * the delete run in one transaction holding every uploader row, so two
 * uploaders removing each other at the same moment can't both succeed.
 */
export async function removeUploader(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const viewer = await uploaderOrNull();
  if (!viewer) return NOT_ALLOWED;
  const username = parseUsername(formData.get("username"));
  if (!username.ok) return { ok: false, message: username.error };
  if (username.value === viewer.username) {
    return { ok: false, message: "自分自身は外せません" };
  }

  const outcome = await videoDb.transaction(async (tx) => {
    const rows = await tx
      .select({ username: uploaders.username })
      .from(uploaders)
      .for("update");
    // Checked again under the lock: the caller may have been removed by
    // someone else since uploaderOrNull() ran.
    if (!rows.some((row) => row.username === viewer.username)) {
      return "notAllowed" as const;
    }
    if (!rows.some((row) => row.username === username.value)) {
      return "missing" as const;
    }
    if (rows.length <= 1) return "last" as const;
    await tx.delete(uploaders).where(eq(uploaders.username, username.value));
    return "removed" as const;
  });

  if (outcome === "notAllowed") return NOT_ALLOWED;
  if (outcome === "missing") {
    return {
      ok: false,
      message: `${username.value} はアップローダーではありません`,
    };
  }
  if (outcome === "last") {
    return { ok: false, message: "最後のアップローダーは外せません" };
  }
  refresh();
  return {
    ok: true,
    message: `${username.value} をアップローダーから外しました`,
  };
}
