CREATE TABLE "piece_fetches" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"session_id" uuid,
	"username" varchar(32) NOT NULL,
	"video_id" uuid,
	"quality" smallint,
	"piece_index" integer,
	"status" smallint NOT NULL,
	"cache_hit" boolean,
	"mode" varchar(8),
	"watermark_code" varchar(8),
	"bytes" integer,
	"took_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "playback_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"username" varchar(32) NOT NULL,
	"video_id" uuid NOT NULL,
	"code" varchar(8) NOT NULL,
	"quality" smallint NOT NULL,
	"user_agent" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" varchar(16),
	"heartbeats" integer DEFAULT 0 NOT NULL,
	"last_heartbeat_at" timestamp with time zone,
	"position_seconds" double precision,
	"buffered_seconds" double precision,
	"playing" boolean
);
--> statement-breakpoint
ALTER TABLE "playback_sessions" ADD CONSTRAINT "playback_sessions_video_id_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."videos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "piece_fetches_created_at_idx" ON "piece_fetches" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "piece_fetches_username_created_at_idx" ON "piece_fetches" USING btree ("username","created_at");--> statement-breakpoint
CREATE INDEX "piece_fetches_session_id_idx" ON "piece_fetches" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "playback_sessions_username_idx" ON "playback_sessions" USING btree ("username");--> statement-breakpoint
CREATE INDEX "playback_sessions_created_at_idx" ON "playback_sessions" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "playback_sessions_open_username_idx" ON "playback_sessions" USING btree ("username") WHERE "playback_sessions"."ended_at" is null;