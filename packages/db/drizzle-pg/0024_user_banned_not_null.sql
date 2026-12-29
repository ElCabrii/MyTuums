-- drizzle-kit generated the last statement; the first two are hand-written.
--
-- "Not banned" is `false` and nothing else. Better Auth and moderation only ever write true or
-- false, so the update should find no row. One it does find was hidden from every list
-- (`not NULL` is NULL) and becomes visible: nobody banned it.
UPDATE "user" SET "banned" = false WHERE "banned" IS NULL;
--> statement-breakpoint

-- Already the default since 0000; stated again because NOT NULL relies on it.
ALTER TABLE "user" ALTER COLUMN "banned" SET DEFAULT false;
--> statement-breakpoint

ALTER TABLE "user" ALTER COLUMN "banned" SET NOT NULL;
