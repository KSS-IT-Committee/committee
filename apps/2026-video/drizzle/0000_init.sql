CREATE TABLE "labels" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "labels_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "uploaders" (
	"username" varchar(32) PRIMARY KEY NOT NULL,
	"quota_bytes" bigint DEFAULT 10737418240 NOT NULL,
	"created_by" varchar(32),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uploaders_quota_non_negative" CHECK ("uploaders"."quota_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "user_labels" (
	"username" varchar(32) NOT NULL,
	"label_id" integer NOT NULL,
	"created_by" varchar(32),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_labels_username_label_id_pk" PRIMARY KEY("username","label_id")
);
--> statement-breakpoint
ALTER TABLE "user_labels" ADD CONSTRAINT "user_labels_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "public"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_labels_label_id_idx" ON "user_labels" USING btree ("label_id");