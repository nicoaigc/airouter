ALTER TABLE "request_logs" ADD COLUMN "is_success" boolean;--> statement-breakpoint
CREATE INDEX "request_logs_success_idx" ON "request_logs" USING btree ("started_at","is_success");