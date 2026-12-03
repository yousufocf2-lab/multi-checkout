-- A parcel the courier marked delivered and later changed (RTO, NDR…): when, to what, and whether someone saw the alert.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivery_flip" jsonb;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_delivery_flip_idx" ON "orders" ("store_id") WHERE "delivery_flip" IS NOT NULL;
--> statement-breakpoint
-- Ones that already happened in the last 30 days: delivered once (delivery date set), something else now
UPDATE "orders" SET "delivery_flip" = jsonb_build_object('at', coalesce("ship_status_at", now()), 'to', "ship_status", 'raw', "ship_status_raw")
WHERE "delivered_at" IS NOT NULL AND "delivered_at" > now() - interval '30 days' AND "ship_status" IS NOT NULL
  AND "ship_status" NOT IN ('delivered', 'cancelled') AND "delivery_flip" IS NULL;
