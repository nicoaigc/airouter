UPDATE "plugin_registry" SET "plugin_id" = 'modelscope' WHERE "plugin_id" = 'msmoli';
--> statement-breakpoint
UPDATE "plugin_credentials" SET "plugin_id" = 'modelscope', "provider" = 'modelscope' WHERE "plugin_id" = 'msmoli' AND "provider" = 'msmoli';
--> statement-breakpoint
UPDATE "accounts" SET "provider_type" = 'plugin:modelscope', "plugin_provider" = 'modelscope' WHERE "provider_type" = 'plugin:msmoli' AND "plugin_provider" = 'msmoli';
--> statement-breakpoint
UPDATE "plugin_checkin_results" SET "plugin_id" = 'modelscope' WHERE "plugin_id" = 'msmoli';
--> statement-breakpoint
UPDATE "plugin_update_checks" SET "plugin_id" = 'modelscope' WHERE "plugin_id" = 'msmoli';
--> statement-breakpoint
UPDATE "request_logs" SET "plugin_id" = 'modelscope' WHERE "plugin_id" = 'msmoli';
--> statement-breakpoint
UPDATE "provider_types" SET "type_key" = 'plugin:modelscope' WHERE "type_key" = 'plugin:msmoli';
