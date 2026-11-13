ALTER TABLE "request_logs" ADD COLUMN "account_pk" uuid;--> statement-breakpoint
ALTER TABLE "request_logs" ADD COLUMN "account_name" text;--> statement-breakpoint
ALTER TABLE "request_logs" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "request_logs" ADD COLUMN "real_model" text;