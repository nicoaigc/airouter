CREATE TABLE "plugin_update_checks" (
	"plugin_id" text PRIMARY KEY NOT NULL,
	"verdict" text NOT NULL,
	"info" jsonb NOT NULL,
	"checked_at" timestamp with time zone NOT NULL
);
