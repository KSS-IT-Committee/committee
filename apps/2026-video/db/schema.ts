import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  serial,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";

/**
 * Schema of this app's own `video` database. It is NOT `appdata`: logins and
 * sessions stay in `appdata` (read through @kss/shared/session), while who may
 * upload and who may watch what lives here.
 *
 * Usernames are the shared login's `appdata.users.username` (varchar(32)).
 * There is no foreign key across the two databases, so the app checks that a
 * username exists in `appdata` before storing it.
 */

// 10 GiB, the default per-uploader quota (docs/design.md).
export const DEFAULT_UPLOADER_QUOTA_BYTES = 10 * 1024 * 1024 * 1024;

/**
 * Labels group viewers. A viewer may watch a video when they hold at least one
 * of the video's labels.
 */
export const labels = pgTable("labels", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 64 }).notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/** Which labels a user holds. One user can hold several labels. */
export const userLabels = pgTable(
  "user_labels",
  {
    username: varchar("username", { length: 32 }).notNull(),
    labelId: integer("label_id")
      .notNull()
      .references(() => labels.id, { onDelete: "cascade" }),
    // Uploader who granted the label; null for rows inserted by hand.
    createdBy: varchar("created_by", { length: 32 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.username, table.labelId] }),
    index("user_labels_label_id_idx").on(table.labelId),
  ],
);

/**
 * Uploaders are this app's admins: they upload and delete videos, manage
 * labels, read the viewing logs and lift automatic blocks. The first one is
 * inserted by hand with SQL (see docs/design.md).
 */
export const uploaders = pgTable(
  "uploaders",
  {
    username: varchar("username", { length: 32 }).primaryKey(),
    quotaBytes: bigint("quota_bytes", { mode: "number" })
      .notNull()
      .default(DEFAULT_UPLOADER_QUOTA_BYTES),
    // Uploader who added this one; null for the first, inserted by hand.
    createdBy: varchar("created_by", { length: 32 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check("uploaders_quota_non_negative", sql`${table.quotaBytes} >= 0`),
  ],
);
