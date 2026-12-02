-- Shipment intelligence: shipping / RTO cost per order, last scan, delivery hub, RTO start, NDR checks,
-- Meta "Delivered" event, package size for rates, P&L settings and team salaries.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "ship_cost_paise" integer;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "rto_cost_paise" integer;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "ship_cost_error" text;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "ship_cost_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "scan_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "hub" text;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "rto_started_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "ndr_check" jsonb;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "rto_save" jsonb;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "meta_delivered_at" timestamptz;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_hub_idx" ON "orders" ("courier", "hub") WHERE "hub" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_phone10_idx" ON "orders" (right(regexp_replace("customer"->>'phone', '\D', '', 'g'), 10));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_pin_idx" ON "orders" (("customer"->>'pincode'));
--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "package" jsonb;
--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "pnl" jsonb;
--> statement-breakpoint
ALTER TABLE "team_members" ADD COLUMN IF NOT EXISTS "salary_paise" integer;
--> statement-breakpoint
ALTER TABLE "team_members" ADD COLUMN IF NOT EXISTS "incentive_paise" integer;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rate_quotes" (
  "key" text PRIMARY KEY,
  "paise" integer,
  "error" text,
  "at" timestamptz NOT NULL DEFAULT now()
);
