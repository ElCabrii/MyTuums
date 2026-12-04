CREATE TABLE "environment_identity" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"environment" text NOT NULL,
	CONSTRAINT "environment_identity_singleton" CHECK ("environment_identity"."id"),
	CONSTRAINT "environment_identity_name" CHECK ("environment_identity"."environment" in ('preview', 'production', 'development', 'test'))
);
