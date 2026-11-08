CREATE TABLE "quota_reservations" (
	"reservation_pk" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key_pk" uuid NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"reserved" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "quota_reservations_unique" ON "quota_reservations" USING btree ("key_pk","window_start");