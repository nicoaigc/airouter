CREATE TABLE "plugin_credentials" (
	"credential_pk" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plugin_id" text NOT NULL,
	"provider" text NOT NULL,
	"access_token" text NOT NULL,
	"refresh_token" text,
	"expires_at" bigint,
	"account_id" text,
	"meta" jsonb,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_credentials_unique" ON "plugin_credentials" USING btree ("plugin_id","provider");