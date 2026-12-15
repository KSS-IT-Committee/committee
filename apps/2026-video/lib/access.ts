import "server-only";

import { asc, eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { cache } from "react";

import { labels, uploaders, userLabels } from "@/db/schema";
import { getCurrentUser } from "@/lib/session";
import { videoDb } from "@/lib/video-db";

export type ViewerLabel = { id: number; name: string };

export type Viewer = {
  username: string;
  /** Uploaders are this app's admins (docs/design.md). */
  isUploader: boolean;
  /** Labels the user holds; they may watch videos sharing one of them. */
  labels: ViewerLabel[];
};

/**
 * The logged-in user with their permissions in this app, or null when not
 * logged in. Permissions come from the `video` database, never from
 * `appdata` roles. Deduplicated per request.
 */
export const getViewer = cache(async (): Promise<Viewer | null> => {
  const user = await getCurrentUser();
  if (!user) return null;

  const [uploaderRows, labelRows] = await Promise.all([
    videoDb
      .select({ username: uploaders.username })
      .from(uploaders)
      .where(eq(uploaders.username, user.username))
      .limit(1),
    videoDb
      .select({ id: labels.id, name: labels.name })
      .from(userLabels)
      .innerJoin(labels, eq(labels.id, userLabels.labelId))
      .where(eq(userLabels.username, user.username))
      .orderBy(asc(labels.name)),
  ]);

  return {
    username: user.username,
    isUploader: uploaderRows.length > 0,
    labels: labelRows,
  };
});

/**
 * Assert the caller is an uploader and return them; throws otherwise. Call it
 * at the top of every server action that changes anything — page checks only
 * gate rendering, so an action stays directly invocable without it.
 */
export async function requireUploader(): Promise<Viewer> {
  const viewer = await getViewer();
  if (!viewer?.isUploader) {
    throw new Error("この操作にはアップローダーの権限が必要です");
  }
  return viewer;
}

/**
 * For admin pages: the viewer when they are an uploader, otherwise a 404, so
 * nobody else learns the pages exist. Every admin page calls it itself;
 * layouts are not re-run on every navigation, so a layout check alone would
 * not be enough.
 */
export async function uploaderOrNotFound(): Promise<Viewer> {
  const viewer = await getViewer();
  if (!viewer?.isUploader) notFound();
  return viewer;
}
