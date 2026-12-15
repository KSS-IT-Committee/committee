CREATE TYPE "public"."video_status" AS ENUM('uploading', 'queued', 'converting', 'ready', 'failed');--> statement-breakpoint
CREATE TABLE "video_labels" (
	"video_id" uuid NOT NULL,
	"label_id" integer NOT NULL,
	CONSTRAINT "video_labels_video_id_label_id_pk" PRIMARY KEY("video_id","label_id")
);
--> statement-breakpoint
CREATE TABLE "videos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" varchar(200) NOT NULL,
	"uploaded_by" varchar(32) NOT NULL,
	"status" "video_status" DEFAULT 'uploading' NOT NULL,
	"original_name" varchar(255) NOT NULL,
	"upload_bytes" bigint NOT NULL,
	"received_bytes" bigint DEFAULT 0 NOT NULL,
	"stored_bytes" bigint DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"uploaded_at" timestamp with time zone,
	CONSTRAINT "videos_received_within_upload" CHECK ("videos"."received_bytes" >= 0 and "videos"."received_bytes" <= "videos"."upload_bytes"),
	CONSTRAINT "videos_upload_positive" CHECK ("videos"."upload_bytes" > 0),
	CONSTRAINT "videos_stored_non_negative" CHECK ("videos"."stored_bytes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "video_labels" ADD CONSTRAINT "video_labels_video_id_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."videos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_labels" ADD CONSTRAINT "video_labels_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "public"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "video_labels_label_id_idx" ON "video_labels" USING btree ("label_id");--> statement-breakpoint
CREATE INDEX "videos_uploaded_by_idx" ON "videos" USING btree ("uploaded_by");--> statement-breakpoint
CREATE INDEX "videos_status_idx" ON "videos" USING btree ("status");