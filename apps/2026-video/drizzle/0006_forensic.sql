CREATE TABLE "forensic_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"requested_by" varchar(32) NOT NULL,
	"file_name" varchar(255) NOT NULL,
	"upload_bytes" bigint NOT NULL,
	"received_bytes" bigint DEFAULT 0 NOT NULL,
	"video_id" uuid,
	"status" varchar(16) DEFAULT 'uploading' NOT NULL,
	"stage" varchar(100),
	"result" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "forensic_jobs_status" CHECK ("forensic_jobs"."status" in ('uploading', 'queued', 'running', 'done', 'failed')),
	CONSTRAINT "forensic_jobs_received_within_upload" CHECK ("forensic_jobs"."received_bytes" >= 0 and "forensic_jobs"."received_bytes" <= "forensic_jobs"."upload_bytes"),
	CONSTRAINT "forensic_jobs_upload_positive" CHECK ("forensic_jobs"."upload_bytes" > 0)
);
--> statement-breakpoint
ALTER TABLE "forensic_jobs" ADD CONSTRAINT "forensic_jobs_video_id_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."videos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "forensic_jobs_created_at_idx" ON "forensic_jobs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "forensic_jobs_status_idx" ON "forensic_jobs" USING btree ("status");