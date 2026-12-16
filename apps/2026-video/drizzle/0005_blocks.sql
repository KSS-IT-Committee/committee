CREATE TABLE "alert_notifications" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"alerts" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "alerts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"username" varchar(32) NOT NULL,
	"rule" varchar(32) NOT NULL,
	"severity" varchar(8) NOT NULL,
	"summary" varchar(300) NOT NULL,
	"evidence" jsonb NOT NULL,
	"video_id" uuid,
	"video_title" varchar(200),
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" varchar(32),
	"ack_note" varchar(500),
	"notify_pending" boolean DEFAULT false NOT NULL,
	"notify_attempts" integer DEFAULT 0 NOT NULL,
	"notified_at" timestamp with time zone,
	"notified_counts" jsonb,
	CONSTRAINT "alerts_severity" CHECK ("alerts"."severity" in ('warning', 'block'))
);
--> statement-breakpoint
CREATE TABLE "viewer_blocks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"username" varchar(32) NOT NULL,
	"alert_id" bigint,
	"rule" varchar(32) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lifted_at" timestamp with time zone,
	"lifted_by" varchar(32),
	"lift_note" varchar(500)
);
--> statement-breakpoint
ALTER TABLE "piece_fetches" ADD COLUMN "reason" varchar(24);--> statement-breakpoint
ALTER TABLE "piece_fetches" ADD COLUMN "piece_start_seconds" double precision;--> statement-breakpoint
ALTER TABLE "piece_fetches" ADD COLUMN "reported_position_seconds" double precision;--> statement-breakpoint
ALTER TABLE "piece_fetches" ADD COLUMN "beat_age_seconds" double precision;--> statement-breakpoint
ALTER TABLE "piece_fetches" ADD COLUMN "beat_count" integer;--> statement-breakpoint
ALTER TABLE "viewer_blocks" ADD CONSTRAINT "viewer_blocks_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_notifications_sent_at_idx" ON "alert_notifications" USING btree ("sent_at");--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_open_username_rule_idx" ON "alerts" USING btree ("username","rule") WHERE "alerts"."acknowledged_at" is null;--> statement-breakpoint
CREATE INDEX "alerts_last_seen_at_idx" ON "alerts" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "alerts_username_idx" ON "alerts" USING btree ("username");--> statement-breakpoint
CREATE UNIQUE INDEX "viewer_blocks_active_username_idx" ON "viewer_blocks" USING btree ("username") WHERE "viewer_blocks"."lifted_at" is null;--> statement-breakpoint
CREATE INDEX "viewer_blocks_username_idx" ON "viewer_blocks" USING btree ("username");