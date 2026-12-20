ALTER TABLE "user" ADD COLUMN "deletion_requested_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "deletion_scheduled_for" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "deletion_reminded_at" timestamp (3) with time zone;--> statement-breakpoint
CREATE INDEX "user_deletion_scheduled_idx" ON "user" USING btree ("deletion_scheduled_for") WHERE "user"."deletion_scheduled_for" is not null;