ALTER TABLE "videos" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "conversion_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "converted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "duration_seconds" double precision;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "renditions" jsonb;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "wrapped_key" text;