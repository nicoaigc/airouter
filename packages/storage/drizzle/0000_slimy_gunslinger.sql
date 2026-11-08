CREATE TABLE "account_api_keys" (
	"key_pk" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_pk" uuid NOT NULL,
	"secret_plain" text NOT NULL,
	"alias" text,
	"status" text DEFAULT 'active' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"fingerprint" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "accounts" (
	"account_pk" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"provider_type" text NOT NULL,
	"openai_base_url" text,
	"anthropic_base_url" text,
	"anthropic_auth_style" text,
	"anthropic_stream_protocol" text,
	"status" text DEFAULT 'active' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "alias_bindings" (
	"binding_pk" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"alias" text NOT NULL,
	"account_pk" uuid NOT NULL,
	"real_model" text NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "client_api_keys" (
	"client_key_pk" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"secret_hash" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_aliases" (
	"alias" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'active' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_catalog" (
	"catalog_pk" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_pk" uuid NOT NULL,
	"real_model" text NOT NULL,
	"display_name" text NOT NULL,
	"source" text DEFAULT 'discovered' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"meta" jsonb
);
--> statement-breakpoint
CREATE TABLE "model_catalog_sync_runs" (
	"run_pk" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_pk" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"result" text DEFAULT 'ok' NOT NULL,
	"added" integer DEFAULT 0 NOT NULL,
	"unavailable" integer DEFAULT 0 NOT NULL,
	"unchanged" integer DEFAULT 0 NOT NULL,
	"error_code" text
);
--> statement-breakpoint
CREATE TABLE "operation_traces" (
	"trace_pk" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"result" text NOT NULL,
	"at_utc" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plugin_registry" (
	"plugin_id" text PRIMARY KEY NOT NULL,
	"version" text NOT NULL,
	"permissions" jsonb NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"fingerprint" text,
	"enabled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "provider_types" (
	"type_key" text PRIMARY KEY NOT NULL,
	"strategy_type" text NOT NULL,
	"config" jsonb,
	"built_in" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_logs" (
	"trace_id" text PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"first_chunk_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"status_code" integer,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cached_tokens" integer DEFAULT 0 NOT NULL,
	"key_pk" uuid,
	"client_key_pk" uuid,
	"fallback_count" integer DEFAULT 0 NOT NULL,
	"error_source" text,
	"converter_version" text,
	"idempotency_key" text,
	"usage_mode" text DEFAULT 'native' NOT NULL,
	"plugin_id" text,
	"request_shape" jsonb
);
--> statement-breakpoint
CREATE TABLE "request_stats_minute" (
	"bucket_utc" timestamp with time zone NOT NULL,
	"model" text NOT NULL,
	"account_pk" uuid NOT NULL,
	"client_key_pk" uuid NOT NULL,
	"key_pk" uuid NOT NULL,
	"usage_mode" text DEFAULT 'native' NOT NULL,
	"requests" bigint DEFAULT 0 NOT NULL,
	"success" bigint DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cached_tokens" bigint DEFAULT 0 NOT NULL,
	"latency_sum" double precision DEFAULT 0 NOT NULL,
	"latency_count" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_api_keys" ADD CONSTRAINT "account_api_keys_account_pk_accounts_account_pk_fk" FOREIGN KEY ("account_pk") REFERENCES "public"."accounts"("account_pk") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alias_bindings" ADD CONSTRAINT "alias_bindings_alias_model_aliases_alias_fk" FOREIGN KEY ("alias") REFERENCES "public"."model_aliases"("alias") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alias_bindings" ADD CONSTRAINT "alias_bindings_account_pk_accounts_account_pk_fk" FOREIGN KEY ("account_pk") REFERENCES "public"."accounts"("account_pk") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_catalog" ADD CONSTRAINT "model_catalog_account_pk_accounts_account_pk_fk" FOREIGN KEY ("account_pk") REFERENCES "public"."accounts"("account_pk") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_catalog_sync_runs" ADD CONSTRAINT "model_catalog_sync_runs_account_pk_accounts_account_pk_fk" FOREIGN KEY ("account_pk") REFERENCES "public"."accounts"("account_pk") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_api_keys_account_idx" ON "account_api_keys" USING btree ("account_pk");--> statement-breakpoint
CREATE UNIQUE INDEX "alias_bindings_unique" ON "alias_bindings" USING btree ("alias","account_pk","real_model");--> statement-breakpoint
CREATE UNIQUE INDEX "client_api_keys_secret_hash_unique" ON "client_api_keys" USING btree ("secret_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "model_catalog_unique" ON "model_catalog" USING btree ("account_pk","real_model");--> statement-breakpoint
CREATE INDEX "model_catalog_sync_runs_started_idx" ON "model_catalog_sync_runs" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "request_logs_started_idx" ON "request_logs" USING btree ("started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "request_stats_minute_unique" ON "request_stats_minute" USING btree ("bucket_utc","model","account_pk","client_key_pk","key_pk","usage_mode");