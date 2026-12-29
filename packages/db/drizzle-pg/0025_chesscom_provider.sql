ALTER TABLE "gaming_link_attempt" DROP CONSTRAINT "gaming_link_attempt_provider";--> statement-breakpoint
ALTER TABLE "user_gaming_account" DROP CONSTRAINT "user_gaming_account_provider";--> statement-breakpoint
ALTER TABLE "gaming_link_attempt" ADD CONSTRAINT "gaming_link_attempt_provider" CHECK ("gaming_link_attempt"."provider" in ('steam', 'riot', 'chesscom'));--> statement-breakpoint
ALTER TABLE "user_gaming_account" ADD CONSTRAINT "user_gaming_account_provider" CHECK ("user_gaming_account"."provider" in ('steam', 'riot', 'chesscom'));