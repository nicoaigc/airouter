CREATE TABLE "plugin_checkin_results" (
	"plugin_id" text NOT NULL,
	"account_pk" text NOT NULL,
	"day" text NOT NULL,
	"ok" boolean NOT NULL,
	"outcome" text,
	"checkin_class" text NOT NULL,
	"credit" integer,
	"message" text,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "plugin_checkin_results_plugin_id_account_pk_day_pk" PRIMARY KEY("plugin_id","account_pk","day")
);
