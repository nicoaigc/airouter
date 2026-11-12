DROP INDEX "plugin_credentials_unique";--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "plugin_slot" text;--> statement-breakpoint
ALTER TABLE "plugin_credentials" ADD COLUMN "slot" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_credentials_unique" ON "plugin_credentials" USING btree ("plugin_id","provider","slot");