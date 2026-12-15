import "server-only";

import { users } from "@kss/db/schema";
import { asc, count, eq, inArray, sum } from "drizzle-orm";

import { labels, uploaders, userLabels } from "@/db/schema";
import { appdataDb } from "@/lib/appdata-db";
import { videoDb } from "@/lib/video-db";

/** Reads for the uploader admin pages. Writes live in app/admin/actions.ts. */

export type LabelSummary = { id: number; name: string; memberCount: number };

export async function listLabels(): Promise<LabelSummary[]> {
  return videoDb
    .select({
      id: labels.id,
      name: labels.name,
      memberCount: count(userLabels.username),
    })
    .from(labels)
    .leftJoin(userLabels, eq(userLabels.labelId, labels.id))
    .groupBy(labels.id, labels.name)
    .orderBy(asc(labels.name));
}

export async function getLabel(
  id: number,
): Promise<{ id: number; name: string } | null> {
  const [row] = await videoDb
    .select({ id: labels.id, name: labels.name })
    .from(labels)
    .where(eq(labels.id, id))
    .limit(1);
  return row ?? null;
}

export type LabelMember = {
  username: string;
  createdBy: string | null;
  createdAt: Date;
};

export async function listLabelMembers(
  labelId: number,
): Promise<LabelMember[]> {
  return videoDb
    .select({
      username: userLabels.username,
      createdBy: userLabels.createdBy,
      createdAt: userLabels.createdAt,
    })
    .from(userLabels)
    .where(eq(userLabels.labelId, labelId))
    .orderBy(asc(userLabels.username));
}

export type UploaderRow = {
  username: string;
  quotaBytes: number;
  createdBy: string | null;
  createdAt: Date;
};

export async function listUploaders(): Promise<UploaderRow[]> {
  return videoDb
    .select({
      username: uploaders.username,
      quotaBytes: uploaders.quotaBytes,
      createdBy: uploaders.createdBy,
      createdAt: uploaders.createdAt,
    })
    .from(uploaders)
    .orderBy(asc(uploaders.username));
}

/** Sum of every uploader's quota, in bytes. */
export async function totalQuotaBytes(): Promise<number> {
  const [row] = await videoDb
    .select({ total: sum(uploaders.quotaBytes) })
    .from(uploaders);
  return Number(row?.total ?? 0);
}

/**
 * Which of `usernames` exist as event-login accounts (appdata.users). There is
 * no foreign key across the two databases, so every username the admin pages
 * store goes through this first.
 */
export async function existingUsernames(
  usernames: string[],
): Promise<Set<string>> {
  if (usernames.length === 0) return new Set();
  const rows = await appdataDb
    .select({ username: users.username })
    .from(users)
    .where(inArray(users.username, usernames));
  return new Set(rows.map((row) => row.username));
}
