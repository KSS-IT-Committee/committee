ALTER TABLE "playback_sessions" DROP CONSTRAINT "playback_sessions_video_id_videos_id_fk";
--> statement-breakpoint
ALTER TABLE "playback_sessions" ALTER COLUMN "video_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "playback_sessions" ADD COLUMN "played_video_id" uuid;--> statement-breakpoint
ALTER TABLE "playback_sessions" ADD COLUMN "video_title" varchar(200);--> statement-breakpoint
ALTER TABLE "playback_sessions" ADD COLUMN "source_video_id" uuid;--> statement-breakpoint
ALTER TABLE "playback_sessions" ADD COLUMN "source_title" varchar(200);--> statement-breakpoint
ALTER TABLE "playback_sessions" ADD COLUMN "clip_start_seconds" double precision;--> statement-breakpoint
ALTER TABLE "playback_sessions" ADD COLUMN "clip_end_seconds" double precision;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "source_video_id" uuid;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "clip_start_seconds" double precision;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "clip_end_seconds" double precision;--> statement-breakpoint
ALTER TABLE "playback_sessions" ADD CONSTRAINT "playback_sessions_video_id_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."videos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_source_video_id_videos_id_fk" FOREIGN KEY ("source_video_id") REFERENCES "public"."videos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "piece_fetches_watermark_code_idx" ON "piece_fetches" USING btree ("watermark_code");--> statement-breakpoint
CREATE INDEX "playback_sessions_code_idx" ON "playback_sessions" USING btree ("code");--> statement-breakpoint
CREATE INDEX "playback_sessions_video_id_idx" ON "playback_sessions" USING btree ("video_id");--> statement-breakpoint
CREATE INDEX "playback_sessions_played_video_id_idx" ON "playback_sessions" USING btree ("played_video_id");--> statement-breakpoint
CREATE INDEX "playback_sessions_source_video_id_idx" ON "playback_sessions" USING btree ("source_video_id");--> statement-breakpoint
CREATE INDEX "videos_source_video_id_idx" ON "videos" USING btree ("source_video_id");--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_clip_range" CHECK (("videos"."source_video_id" is null and "videos"."clip_start_seconds" is null and "videos"."clip_end_seconds" is null)
        or ("videos"."source_video_id" is not null and "videos"."clip_start_seconds" is not null and "videos"."clip_end_seconds" is not null
          and "videos"."clip_start_seconds" >= 0 and "videos"."clip_end_seconds" > "videos"."clip_start_seconds"));