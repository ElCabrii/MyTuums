CREATE TABLE "native_authorization_code" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"code_challenge" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"platform" text NOT NULL,
	"device_name" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "native_authorization_code_platform" CHECK ("native_authorization_code"."platform" in ('ios', 'android', 'desktop'))
);
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "client_platform" text;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "device_name" text;--> statement-breakpoint
ALTER TABLE "native_authorization_code" ADD CONSTRAINT "native_authorization_code_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "native_authorization_code_user_idx" ON "native_authorization_code" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "native_authorization_code_expires_idx" ON "native_authorization_code" USING btree ("expires_at");